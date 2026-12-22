// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-84 port: translated from Tivano macOS v3.4.0
// (commit 13d5b6355dba04b3bdf15579fd2918e0666885bb)
// Tivano/Services/MCP/MCPHTTPSessionRecovery.swift.
// Streamable-HTTP session state, shared initialization, exact-session
// invalidation, and the frozen single retry after HTTP 404 on a request
// carrying Mcp-Session-Id.

export class McpHttpSessionExpiredError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`MCP HTTP session expired (HTTP ${status})`);
    this.name = "McpHttpSessionExpiredError";
    this.status = status;
  }
}

export class McpHttpSessionCancelledError extends Error {
  constructor() {
    super("MCP HTTP session was cancelled");
    this.name = "McpHttpSessionCancelledError";
  }
}

type SessionInitialize = () => Promise<string | null>;
type SessionSend<Reply> = (sessionID: string | null) => Promise<Reply>;

/**
 * TypeScript counterpart of actor MCPHTTPSessionRecovery. The actor hop is
 * unnecessary on Node's single JavaScript thread; the state transitions are
 * kept serialized and generation-checked exactly like the Swift original.
 */
export class McpHttpSessionRecovery {
  private initialized = false;
  private sessionID: string | null = null;
  private generation = 0;
  private stopped = false;
  private initialization: Promise<string | null> | null = null;

  /** Per MCP Streamable HTTP, 404 while carrying Mcp-Session-Id means the
   *  server dropped the session before dispatching the request. */
  static isSessionExpired(status: number, sessionID: string | null | undefined): boolean {
    return status === 404 && sessionID != null;
  }

  get currentGeneration(): number {
    return this.generation;
  }

  get currentSessionID(): string | null {
    return this.initialized ? this.sessionID : null;
  }

  stop(): void {
    this.stopped = true;
    this.generation += 1;
    this.initialization = null;
    this.initialized = false;
    this.sessionID = null;
  }

  async ensureSession(initialize: SessionInitialize): Promise<string | null> {
    if (this.stopped) throw new McpHttpSessionCancelledError();
    if (this.initialized) return this.sessionID;
    const epoch = this.generation;
    if (!this.initialization) {
      this.initialization = this.runInitialize(epoch, initialize);
    }
    const session = await this.initialization;
    if (this.stopped || this.generation !== epoch) throw new McpHttpSessionCancelledError();
    return session;
  }

  private async runInitialize(
    epoch: number,
    initialize: SessionInitialize,
  ): Promise<string | null> {
    try {
      if (this.stopped || this.generation !== epoch) throw new McpHttpSessionCancelledError();
      const session = await initialize();
      if (this.stopped || this.generation !== epoch) throw new McpHttpSessionCancelledError();
      this.sessionID = session;
      this.initialized = true;
      if (this.generation === epoch) this.initialization = null;
      return session;
    } catch (error) {
      if (this.generation === epoch) {
        this.initialized = false;
        this.sessionID = null;
        this.initialization = null;
      }
      throw error;
    }
  }

  /** Drops the cached session only when it is still the session that failed. */
  invalidateIfCurrent(failedSession: string): void {
    if (!this.initialized || this.sessionID !== failedSession) return;
    this.initialized = false;
    this.sessionID = null;
  }

  /** Runs one HTTP RPC with the frozen single re-initialization retry after
   *  an expired-session 404. Concurrent callers share one initialization;
   *  invalidating a session never clears a newer replacement session. */
  async perform<Reply>(
    initialize: SessionInitialize,
    send: SessionSend<Reply>,
    mapExpiredStatus: (status: number) => Error,
  ): Promise<Reply> {
    let retried = false;
    for (;;) {
      const session = await this.ensureSession(initialize);
      if (this.stopped) throw new McpHttpSessionCancelledError();
      const epoch = this.generation;
      try {
        const reply = await send(session);
        if (this.stopped || this.generation !== epoch) throw new McpHttpSessionCancelledError();
        return reply;
      } catch (error) {
        if (!(error instanceof McpHttpSessionExpiredError)) throw error;
        if (this.stopped || this.generation !== epoch) throw new McpHttpSessionCancelledError();
        if (retried || session == null) throw mapExpiredStatus(error.status);
        retried = true;
        this.invalidateIfCurrent(session);
      }
    }
  }
}
