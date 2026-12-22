// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-84 port: translated from Tivano macOS v3.4.0
// (commit 13d5b6355dba04b3bdf15579fd2918e0666885bb)
// Tivano/Services/MCP/MCPOAuth.swift — the access-token refresh flight,
// generation, exact-stored-credential commit, and sign-out state machine.
// Browser discovery/PKCE registration remains outside this bounded slice;
// this module is the credential race primitive those flows use.

export type McpOAuthErrorCode =
  | "tokenFailed"
  | "signedOut"
  | "network";

export class McpOAuthError extends Error {
  readonly code: McpOAuthErrorCode;

  constructor(code: McpOAuthErrorCode, message: string) {
    super(message);
    this.name = "McpOAuthError";
    this.code = code;
  }
}

export interface McpOAuthCredentialStore {
  read(serverID: string, field: string): string | null | undefined;
  write(value: string, serverID: string, field: string): void;
  delete(serverID: string, field: string): void;
}

export type McpOAuthTokenEndpoint = (
  url: string,
  fields: Array<readonly [string, string]>,
) => Promise<{ data: string; statusCode: number }>;

interface RefreshFlight {
  id: number;
  expectedStored: string;
  task: Promise<string>;
}

interface StoredSession {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_at?: unknown;
  token_endpoint?: unknown;
  client_id?: unknown;
  client_secret?: unknown;
  resource?: unknown;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function parseStored(raw: string): StoredSession | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as StoredSession) : null;
  } catch {
    return null;
  }
}

function sortedJsonObject(entries: Record<string, string | number>): string {
  const out: Record<string, string | number> = {};
  for (const key of Object.keys(entries).sort()) out[key] = entries[key]!;
  return JSON.stringify(out);
}

function encodedSession(args: {
  accessToken: string;
  refreshToken?: string | null;
  expiresIn?: number | null;
  tokenEndpoint: string;
  clientID: string;
  clientSecret?: string | null;
  resource?: string | null;
}): string {
  const entries: Record<string, string | number> = {
    access_token: args.accessToken,
    token_endpoint: args.tokenEndpoint,
    client_id: args.clientID,
  };
  if (args.refreshToken) entries.refresh_token = args.refreshToken;
  if (typeof args.expiresIn === "number" && Number.isFinite(args.expiresIn)) {
    entries.expires_at = Date.now() / 1000 + args.expiresIn;
  }
  if (args.clientSecret) entries.client_secret = args.clientSecret;
  if (args.resource) entries.resource = args.resource;
  return sortedJsonObject(entries);
}

function oauthErrorMessage(data: string): string | null {
  try {
    const parsed = JSON.parse(data) as { error_description?: unknown; error?: unknown };
    if (typeof parsed.error_description === "string" && parsed.error_description) {
      return parsed.error_description;
    }
    if (typeof parsed.error === "string" && parsed.error) return parsed.error;
  } catch {
    /* a non-JSON error body has no detail worth surfacing */
  }
  return null;
}

async function defaultTokenEndpoint(
  url: string,
  fields: Array<readonly [string, string]>,
): Promise<{ data: string; statusCode: number }> {
  const body = new URLSearchParams();
  for (const [key, value] of fields) body.append(key, value);
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: body.toString(),
    signal: AbortSignal.timeout(30_000),
  });
  return { data: await response.text(), statusCode: response.status };
}

/** In-memory credential store used by tests and non-persistent callers. The
 *  production Windows credential-store binding is deliberately not invented
 *  here; wiring it to Electron safeStorage is a separate platform slice. */
export function memoryMcpOAuthCredentialStore(): McpOAuthCredentialStore & {
  entries: Map<string, string>;
} {
  const entries = new Map<string, string>();
  const key = (serverID: string, field: string) => `${serverID}\0${field}`;
  return {
    entries,
    read: (serverID, field) => entries.get(key(serverID, field)),
    write: (value, serverID, field) => {
      entries.set(key(serverID, field), value);
    },
    delete: (serverID, field) => {
      entries.delete(key(serverID, field));
    },
  };
}

/**
 * Credential-generation sign-out semantics from MCPOAuth. A refresh result may
 * commit only when both the server generation and the exact stored credential
 * string are unchanged; a sign-out landing while the network call is in flight
 * therefore stays signed out even if that call later succeeds.
 */
export class McpOAuthSession {
  private generations = new Map<string, number>();
  private refreshes = new Map<string, RefreshFlight>();
  private nextFlightID = 0;

  constructor(
    private credentialStore: McpOAuthCredentialStore,
    private tokenEndpoint: McpOAuthTokenEndpoint = defaultTokenEndpoint,
  ) {}

  configureForTesting(
    credentialStore: McpOAuthCredentialStore,
    tokenEndpoint: McpOAuthTokenEndpoint = defaultTokenEndpoint,
  ): void {
    this.credentialStore = credentialStore;
    this.tokenEndpoint = tokenEndpoint;
    this.generations.clear();
    this.refreshes.clear();
    this.nextFlightID = 0;
  }

  private generation(serverID: string): number {
    return this.generations.get(serverID) ?? 0;
  }

  private refreshKey(serverID: string, generation: number): string {
    return `${serverID}\0${generation}`;
  }

  private removeRefreshes(serverID: string): void {
    for (const key of [...this.refreshes.keys()]) {
      if (key.startsWith(`${serverID}\0`)) this.refreshes.delete(key);
    }
  }

  isSignedIn(serverID: string): boolean {
    return this.credentialStore.read(serverID, "oauth") != null;
  }

  signOut(serverID: string): void {
    this.generations.set(serverID, this.generation(serverID) + 1);
    this.removeRefreshes(serverID);
    this.credentialStore.delete(serverID, "oauth");
    this.credentialStore.delete(serverID, "oauth-client");
  }

  /** Session write performed after the browser authorization-code exchange.
   *  It bumps the credential generation and invalidates any older refresh. */
  storeSession(args: {
    serverID: string;
    accessToken: string;
    refreshToken?: string | null;
    expiresIn?: number | null;
    tokenEndpoint: string;
    clientID: string;
    clientSecret?: string | null;
    resource?: string | null;
  }): void {
    const encoded = encodedSession(args);
    this.generations.set(args.serverID, this.generation(args.serverID) + 1);
    this.removeRefreshes(args.serverID);
    this.credentialStore.write(encoded, args.serverID, "oauth");
  }

  async accessToken(serverID: string): Promise<string> {
    const stored = this.credentialStore.read(serverID, "oauth");
    const json = typeof stored === "string" ? parseStored(stored) : null;
    const accessToken = json ? asString(json.access_token) : null;
    if (!stored || !json || !accessToken) {
      throw new McpOAuthError("signedOut", "You're signed out. Sign in again to continue.");
    }

    const expiresAt = typeof json.expires_at === "number" ? json.expires_at : null;
    const needsRefresh = expiresAt !== null && Date.now() / 1000 >= expiresAt - 90;
    if (!needsRefresh) return accessToken;

    const refreshToken = asString(json.refresh_token);
    if (!refreshToken) {
      throw new McpOAuthError("signedOut", "You're signed out. Sign in again to continue.");
    }

    const generation = this.generation(serverID);
    const key = this.refreshKey(serverID, generation);
    const existing = this.refreshes.get(key);
    if (existing?.expectedStored === stored) return existing.task;

    this.nextFlightID += 1
    this.nextFlightID += 1;
    const flightID = this.nextFlightID;
    const task = this.performRefresh({
      serverID,
      expectedGeneration: generation,
      expectedStored: stored,
      flightID,
      stored: json,
      refreshToken,
    }).finally(() => {
      const flight = this.refreshes.get(key);
      if (flight?.id === flightID) this.refreshes.delete(key);
    });
    // The promise is always returned to a caller, but attaching this noop also
    // prevents a late sign-out race from surfacing as an unhandled rejection
    // when every waiter has already been detached by its own cancellation path.
    void task.catch(() => {});
    this.refreshes.set(key, { id: flightID, expectedStored: stored, task });
    return task;
  }

  private async performRefresh(args: {
    serverID: string;
    expectedGeneration: number;
    expectedStored: string;
    flightID: number;
    stored: StoredSession;
    refreshToken: string;
  }): Promise<string> {
    const tokenEndpoint = asString(args.stored.token_endpoint);
    const clientID = asString(args.stored.client_id);
    if (!tokenEndpoint || !clientID) {
      throw new McpOAuthError("signedOut", "You're signed out. Sign in again to continue.");
    }
    const fields: Array<readonly [string, string]> = [
      ["grant_type", "refresh_token"],
      ["refresh_token", args.refreshToken],
      ["client_id", clientID],
    ];
    const clientSecret = asString(args.stored.client_secret);
    if (clientSecret) fields.push(["client_secret", clientSecret]);
    const resource = asString(args.stored.resource);
    if (resource) fields.push(["resource", resource]);

    let data: string;
    let statusCode: number;
    try {
      ({ data, statusCode } = await this.tokenEndpoint(tokenEndpoint, fields));
    } catch (error) {
      throw new McpOAuthError("network", (error as Error)?.message ?? String(error));
    }
    let json: (StoredSession & { expires_in?: unknown }) | null = null;
    try {
      json = JSON.parse(data) as StoredSession & { expires_in?: unknown };
    } catch {
      json = null;
    }
    const accessToken = json ? asString(json.access_token) : null;
    if (statusCode < 200 || statusCode >= 300 || !accessToken) {
      throw new McpOAuthError(
        "tokenFailed",
        oauthErrorMessage(data) ?? "The sign-in expired.",
      );
    }

    const expiresIn = json && typeof json.expires_in === "number" ? json.expires_in : null;
    const updated = encodedSession({
      accessToken,
      refreshToken: asString(json?.refresh_token) ?? args.refreshToken,
      expiresIn,
      tokenEndpoint,
      clientID,
      clientSecret,
      resource,
    });

    const key = this.refreshKey(args.serverID, args.expectedGeneration);
    const flight = this.refreshes.get(key);
    if (flight?.id === args.flightID) this.refreshes.delete(key);
    const committed =
      this.generation(args.serverID) === args.expectedGeneration &&
      this.credentialStore.read(args.serverID, "oauth") === args.expectedStored;
    if (!committed) {
      throw new McpOAuthError("signedOut", "You're signed out. Sign in again to continue.");
    }
    this.credentialStore.write(updated, args.serverID, "oauth");
    return accessToken;
  }
}
