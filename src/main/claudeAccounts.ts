// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Claude account ownership, verified sign-in and plan-limit reads, translated
// from Tivano for macOS v3.4.0 (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Services/Providers/ProviderAccounts.swift
//   Tivano/Services/Providers/ProviderRegistry.swift (Claude auth probe)
//   Tivano/Services/Providers/PlanLimits.swift (Claude usage reader)
// The manager is main-only. Renderer input names account ids; executable
// paths, credential paths, account homes, environments and tokens never cross
// IPC. Claude owns token refresh; Tivano only launches the official CLI in an
// isolated config directory and validates the resulting identity.

import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type {
  ClaudeAccountIdentity,
  ClaudeAccountsSnapshot,
  ProviderAccount,
  ProviderAccountAuth,
  ProviderAccountBookData,
  ProviderAccountState,
  ProviderAccountSwitchMode,
} from "../shared/providerAccounts";
import { claudeAccountIdentityMatches, providerAccountIsDefault } from "../shared/providerAccounts";
import {
  claudePlanName,
  classifyPlanLimits,
  parseClaudeUsage,
  planLimitsFailure,
  type PlanLimits,
} from "../shared/planLimits";
import { externalAccountFingerprintKey } from "./externalAccountFingerprint";
import { ProviderAccountStore } from "./providerAccountStore";

const REFRESH_THROTTLE_MS = 300_000;
const DEFAULT_EXHAUSTION_MS = 6 * 3_600_000;
const MAX_EXHAUSTION_MS = 8 * 86_400_000;
const IDENTITY_REUSE_MS = 300_000;
const USAGE_UNAVAILABLE = "Claude usage is temporarily unavailable. Use Claude normally to let the official CLI refresh its login, then check usage again.";

export interface ClaudeCliResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string | undefined;
  timedOut?: boolean | undefined;
}

export interface ClaudeUsageResponse {
  status: number;
  body: string;
}

export interface ClaudeAccountsOptions {
  store: ProviderAccountStore;
  defaultHome: string;
  /** main-owned runner for the already validated native claude.exe. */
  runCli?: ((args: readonly string[], home: string, timeoutMs: number, cwd?: string) => Promise<ClaudeCliResult>) | undefined;
  /** test seam for the network request; production supplies the bounded OAuth request. */
  fetchUsage?: ((accessToken: string, version?: string | undefined) => Promise<ClaudeUsageResponse>) | undefined;
  /** main-owned environment used for probes. It is only inspected for auth overrides. */
  environmentForHome?: ((home: string, isDefault: boolean) => Record<string, string>) | undefined;
  captureEnabled?: boolean | undefined;
  now?: (() => number) | undefined;
}

function cloneBook(book: ProviderAccountBookData): ProviderAccountBookData {
  return {
    accounts: book.accounts.map((account) => ({ ...account, ...(account.claudeIdentity ? { claudeIdentity: { ...account.claudeIdentity } } : {}) })),
    active: { ...book.active },
    switchModes: { ...book.switchModes },
  };
}

function cloneState(state: ProviderAccountState | undefined): ProviderAccountState {
  return {
    isChecking: state?.isChecking === true,
    isSigningIn: state?.isSigningIn === true,
    ...(state?.auth ? { auth: state.auth } : {}),
    ...(state?.limits ? { limits: state.limits } : {}),
    ...(state?.fetchedAt !== undefined ? { fetchedAt: state.fetchedAt } : {}),
    ...(state?.exhaustedUntil !== undefined ? { exhaustedUntil: state.exhaustedUntil } : {}),
    ...(state?.problem ? { problem: state.problem } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clean(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function comparablePath(path: string): string {
  return resolve(path).replace(/[\\/]+/g, "/").replace(/\/+$/, "").toLowerCase();
}

const ABSOLUTE_PATH_PATTERN = /(?:[A-Za-z]:[\\/]|\\\\|\/\/)[^\s"'`<>|]+/g;

function redactPaths(text: string): string {
  return text
    .replace(ABSOLUTE_PATH_PATTERN, "[account data]")
    .replace(/\.credentials\.json/gi, "[credential]")
    .replace(/\.claude\.json/gi, "[profile]");
}

function publicAccount(account: ProviderAccount) {
  const { home: _home, ...safe } = account;
  return { ...safe, isDefault: providerAccountIsDefault(account) };
}

function requiresActivation(account: ProviderAccount): boolean {
  return account.provider === "claude" && account.claudeImportPending === true;
}

function requiresCleanup(account: ProviderAccount): boolean {
  return account.provider === "claude" && account.claudeCleanupRequired === true;
}

function authOverrideKey(key: string, value: string, environment: Record<string, string>): boolean {
  if (!value) return false;
  if (["CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR", "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST"].includes(key)) {
    return value !== environment[key];
  }
  return [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_CUSTOM_HEADERS",
    "_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL",
    "CLAUDE_CODE_SESSION_ACCESS_TOKEN",
    "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
    "CLAUDE_CODE_WEBSOCKET_AUTH_FILE_DESCRIPTOR",
  ].includes(key) || key.startsWith("CLAUDE_CODE_OAUTH") || key.startsWith("CLAUDE_CODE_USE_");
}

function readJsonObject(file: string): Record<string, unknown> | null {
  try {
    const st = statSync(file);
    if (!st.isFile() || st.size > 1024 * 1024) return null;
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Frozen rejectClaudeAuthenticationOverrides translated to filesystem JSON.
 *  A malformed or conflicting settings file is a fail-closed conflict. */
export function claudeSettingsConflict(
  home: string,
  directory: string,
  environment: Record<string, string>,
  exists: (path: string) => boolean = existsSync,
): boolean {
  for (const [key, value] of Object.entries(environment)) {
    if (authOverrideKey(key, value, environment)) return true;
  }
  const files = new Set<string>([join(home, "settings.json")]);
  let current = resolve(directory);
  for (;;) {
    files.add(join(current, ".claude", "settings.json"));
    files.add(join(current, ".claude", "settings.local.json"));
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const managedRoot = process.env.ProgramData
    ? join(process.env.ProgramData, "ClaudeCode")
    : join("C:\\ProgramData", "ClaudeCode");
  files.add(join(managedRoot, "managed-settings.json"));
  for (const file of files) {
    if (!exists(file)) continue;
    const root = readJsonObject(file);
    if (!root) return true;
    if (["apiKeyHelper", "proxyAuthHelper", "awsCredentialExport", "awsAuthRefresh", "gcpAuthRefresh"].some((key) => clean(root[key]))) return true;
    const method = clean(root.forceLoginMethod);
    if (method && method !== "claudeai") return true;
    if (isRecord(root.env)) {
      for (const [key, raw] of Object.entries(root.env)) {
        if (typeof raw === "string" && authOverrideKey(key, raw, environment)) return true;
      }
    }
  }
  return false;
}

/** ProviderAccounts for Claude. Automatic failover is deliberately absent:
 *  upstream supports it only for Codex. Manual selection is durable and every
 *  sign-in is bound to the verified account+organization identity. */
export class ClaudeAccountsManager {
  private book: ProviderAccountBookData;
  private states = new Map<string, ProviderAccountState>();
  private readers = new Map<string, number>();
  private processes = new Map<string, number>();
  private exclusive = new Set<string>();
  private readTail: Promise<void> = Promise.resolve();
  private identityCache = new Map<string, { home: string; identity: ClaudeAccountIdentity; verifiedAt: number }>();
  private identityProbes = new Map<string, Promise<ClaudeAccountIdentity>>();
  private limitNotedAt = new Map<string, number>();
  private listeners = new Set<(snapshot: ClaudeAccountsSnapshot) => void>();
  private readonly now: () => number;

  constructor(private readonly opts: ClaudeAccountsOptions) {
    this.now = opts.now ?? Date.now;
    this.book = cloneBook(opts.store.load());
    this.ensureDefaultAccount();
  }

  private ensureDefaultAccount(): void {
    if (!this.book.accounts.some((account) => account.provider === "claude" && providerAccountIsDefault(account))) {
      this.commitMutation((book) => {
        book.accounts.unshift({ id: randomUUID(), provider: "claude", addedAt: this.now() });
      });
    }
  }

  /** Reload the shared multi-provider book immediately before writing. This
   *  keeps Codex rows written by its independently owned manager instead of
   *  overwriting them with this manager's stale in-memory copy. */
  private commitMutation(mutate: (book: ProviderAccountBookData) => void): boolean {
    const next = cloneBook(this.opts.store.load());
    mutate(next);
    const ok = this.opts.store.save(next);
    if (ok) {
      this.book = cloneBook(next);
      this.emit();
    }
    return ok;
  }

  private emit(): void {
    const snapshot = this.snapshot();
    for (const listener of [...this.listeners]) listener(snapshot);
  }

  onDidChange(listener: (snapshot: ClaudeAccountsSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  accounts(): ProviderAccount[] {
    const rows = this.book.accounts.filter((account) => account.provider === "claude");
    return [
      ...rows.filter((account) => providerAccountIsDefault(account)),
      ...rows.filter((account) => !providerAccountIsDefault(account)),
    ].map((account) => ({ ...account, ...(account.claudeIdentity ? { claudeIdentity: { ...account.claudeIdentity } } : {}) }));
  }

  account(id: string): ProviderAccount | undefined {
    const row = this.book.accounts.find((account) => account.provider === "claude" && account.id === id);
    return row ? { ...row, ...(row.claudeIdentity ? { claudeIdentity: { ...row.claudeIdentity } } : {}) } : undefined;
  }

  activeAccount(): ProviderAccount | undefined {
    // v3.5.1 external-account ownership: the CLI-owned default login is the
    // only live account; legacy managed rows are never selected.
    return this.accounts().find((account) => providerAccountIsDefault(account)) ?? this.accounts()[0];
  }

  homeFor(account: ProviderAccount): string {
    return account.home ?? this.opts.defaultHome;
  }

  activeHome(): string {
    const active = this.activeAccount();
    return active ? this.homeFor(active) : this.opts.defaultHome;
  }

  accountForHome(home: string): ProviderAccount | undefined {
    const wanted = comparablePath(home);
    return this.accounts().find((account) => comparablePath(this.homeFor(account)) === wanted);
  }

  switchMode(): ProviderAccountSwitchMode {
    return "manual";
  }

  setSwitchMode(mode: ProviderAccountSwitchMode): void {
    if (mode !== "manual") return;
    this.commitMutation((book) => { book.switchModes.claude = "manual"; });
  }

  use(id: string): void {
    // Account selection is retired: only the external CLI default account can
    // be active. Accepting the default id keeps older renderers harmless.
    const account = this.account(id);
    if (!account || !providerAccountIsDefault(account)) return;
    void this.refreshAccount(id, true).catch(() => {});
  }

  rename(id: string, name: string): void {
    const trimmed = name.trim();
    this.commitMutation((book) => {
      const index = book.accounts.findIndex((account) => account.provider === "claude" && account.id === id);
      if (index >= 0) book.accounts[index] = { ...book.accounts[index]!, ...(trimmed ? { name: trimmed } : { name: undefined }) };
    });
  }

  title(account: ProviderAccount): string {
    return account.name ?? account.email ?? (providerAccountIsDefault(account) ? "Default account" : "New account");
  }

  snapshot(): ClaudeAccountsSnapshot {
    // v3.5.1 exposes only the live external CLI account.
    const rows = this.accounts().filter((account) => providerAccountIsDefault(account));
    const active = this.activeAccount();
    const states: Record<string, ProviderAccountState> = {};
    for (const account of rows) {
      const state = this.states.get(account.id);
      if (state) states[account.id] = cloneState(state);
    }
    return {
      accounts: rows.map(publicAccount),
      ...(active ? { activeAccountId: active.id } : {}),
      switchMode: "manual",
      states,
      importCandidates: [],
      updatedAt: this.now(),
    };
  }

  isBusy(id: string): boolean {
    return (this.readers.get(id) ?? 0) > 0 || (this.processes.get(id) ?? 0) > 0 || this.exclusive.has(id);
  }

  /** Provider sessions call these around real CLI work. They are the shared
   *  sign-out/removal lock; no executable or process detail crosses IPC. */
  beginProcess(id: string): boolean {
    const account = this.account(id);
    if (!account || this.captureBlocked() || requiresActivation(account) || requiresCleanup(account) || this.exclusive.has(id)) return false;
    this.processes.set(id, (this.processes.get(id) ?? 0) + 1);
    return true;
  }

  endProcess(id: string): void {
    const count = this.processes.get(id) ?? 0;
    if (count <= 1) this.processes.delete(id);
    else this.processes.set(id, count - 1);
  }

  /** Frozen beginClaudeCredentialRead: credential reads are serialized and
   *  refused for activating/cleanup accounts or while sign-in/cleanup owns it. */
  async beginCredentialRead(id: string): Promise<boolean> {
    const account = this.account(id);
    if (!account || requiresActivation(account) || requiresCleanup(account) || this.exclusive.has(id)) return false;
    const previous = this.readTail;
    let release!: () => void;
    this.readTail = previous.then(() => new Promise<void>((resolve) => { release = resolve; }));
    await previous;
    if (!this.account(id) || this.exclusive.has(id)) {
      release();
      return false;
    }
    this.readers.set(id, (this.readers.get(id) ?? 0) + 1);
    this.readReleases.push(release);
    return true;
  }

  private readReleases: Array<() => void> = [];

  endCredentialRead(id: string): void {
    const count = this.readers.get(id) ?? 0;
    if (count <= 1) this.readers.delete(id);
    else this.readers.set(id, count - 1);
    const release = this.readReleases.shift();
    release?.();
  }

  private environment(home: string, isDefault: boolean): Record<string, string> {
    return this.opts.environmentForHome?.(home, isDefault) ?? {};
  }

  private async runCli(args: readonly string[], home: string, timeoutMs: number, cwd?: string): Promise<ClaudeCliResult> {
    if (!this.opts.runCli) throw new Error("Claude Code was not found on your PATH.");
    return this.opts.runCli(args, home, timeoutMs, cwd);
  }

  private captureBlocked(): boolean {
    return this.opts.captureEnabled === true || process.env.TIVANO_CAPTURE_RUN === "1";
  }

  /** Frozen probeClaudeIdentity: CLI auth status must agree with bounded
   *  `.claude.json` metadata. Account+organization are authoritative; email
   *  is the final consistency check. Results are reused for five minutes. */
  async probeIdentity(account: ProviderAccount, directory?: string): Promise<ClaudeAccountIdentity> {
    if (this.captureBlocked()) throw new Error("Claude sign-in is unavailable while captures are running.");
    const home = this.homeFor(account);
    const isDefault = providerAccountIsDefault(account);
    const environment = this.environment(home, isDefault);
    const probeDirectory = directory ?? home;
    if (claudeSettingsConflict(home, probeDirectory, environment)) {
      throw new Error("Claude authentication settings conflict with this chat's account. Remove the API key, helper, or provider override before continuing.");
    }
    const cached = this.identityCache.get(account.id);
    if (cached && comparablePath(cached.home) === comparablePath(home) && this.now() - cached.verifiedAt < IDENTITY_REUSE_MS) {
      const metadata = this.opts.store.claudeIdentity(home, isDefault);
      if (metadata
        && metadata.accountUuid === cached.identity.accountID
        && metadata.organizationUuid === cached.identity.organizationID
        && typeof metadata.emailAddress === "string"
        && metadata.emailAddress.toLowerCase() === cached.identity.email.toLowerCase()) return cached.identity;
    }
    const pending = this.identityProbes.get(account.id);
    if (pending) return pending;
    const probe = (async (): Promise<ClaudeAccountIdentity> => {
      let result: ClaudeCliResult;
      try {
        result = await this.runCli(["--setting-sources", "user,project,local", "auth", "status"], home, 20_000, probeDirectory);
      } catch {
        throw new Error("Claude account identity could not be verified. Check your connection and sign-in, then try again. No message was sent.");
      }
      if (result.code !== 0) throw new Error("Sign in with a Claude subscription account.");
      let status: unknown;
      try { status = JSON.parse(result.stdout); } catch { throw new Error("Sign in with a Claude subscription account."); }
      if (!isRecord(status) || status.loggedIn !== true || status.authMethod !== "claude.ai") {
        throw new Error("Sign in with a Claude subscription account.");
      }
      if (clean(status.configDirectory) && comparablePath(clean(status.configDirectory)!) !== comparablePath(home)) {
        throw new Error("Claude authentication settings conflict with this chat's account. Remove the API key, helper, or provider override before continuing.");
      }
      const metadata = this.opts.store.claudeIdentity(home, isDefault);
      const accountID = clean(metadata?.accountUuid);
      const organizationID = clean(metadata?.organizationUuid);
      const email = clean(status.email);
      if (!accountID || !organizationID || !email) throw new Error("Claude did not provide a verifiable account and organization identity. No message was sent.");
      const metadataEmail = clean(metadata?.emailAddress);
      if (clean(status.orgId) !== organizationID || !metadataEmail || metadataEmail.toLowerCase() !== email.toLowerCase()) {
        throw new Error("The Claude account or organization changed. Restore the original login to continue this chat.");
      }
      return { accountID, organizationID, email };
    })();
    this.identityProbes.set(account.id, probe);
    try {
      const identity = await probe;
      this.identityCache.set(account.id, { home, identity, verifiedAt: this.now() });
      return identity;
    } finally {
      if (this.identityProbes.get(account.id) === probe) this.identityProbes.delete(account.id);
    }
  }

  /** Frozen ThreadRuntime/ClaudeSession account proof for a launch or user
   *  write. Managed accounts are probed through the official CLI and bound to
   *  account+organization before use; the CLI-owned default account remains
   *  deliberately unbound. */
  async validateAccountForLaunch(
    id: string,
    expected?: ClaudeAccountIdentity | undefined,
    directory?: string,
  ): Promise<ClaudeAccountIdentity | undefined> {
    const account = this.account(id);
    if (!account || account.provider !== "claude") {
      throw new Error("This chat's Claude account is unavailable. Restore the account to continue.");
    }
    if (requiresActivation(account) || requiresCleanup(account)) {
      throw new Error("Sign in again to this Claude account before using it. Accounts awaiting cleanup must be removed.");
    }
    if (providerAccountIsDefault(account)) return account.claudeIdentity;
    const acquired = await this.beginCredentialRead(id);
    if (!acquired) {
      throw new Error("The Claude account operation failed. Try again or sign in with Claude.");
    }
    try {
      const actual = await this.probeIdentity(account, directory);
      const stored = account.claudeIdentity;
      for (const candidate of [expected, stored]) {
        if (candidate && !claudeAccountIdentityMatches(candidate, actual)) {
          throw new Error("The Claude account or organization changed. Restore the original login to continue this chat.");
        }
      }
      if (!stored) {
        const ok = this.commitMutation((book) => {
          const index = book.accounts.findIndex((row) => row.provider === "claude" && row.id === id);
          if (index >= 0) book.accounts[index] = { ...book.accounts[index]!, claudeIdentity: actual };
        });
        if (!ok) throw new Error("Tivano could not save the account.");
      }
      return actual;
    } finally {
      this.endCredentialRead(id);
    }
  }

  /** Add a managed account row before sign-in. The durable row starts with
   *  both Claude safety flags; a failed first activation removes the row. */
  async addAccount(name?: string): Promise<string | undefined> {
    if (this.captureBlocked()) return "Claude sign-in is unavailable while captures are running.";
    const id = randomUUID();
    let home: string;
    try {
      home = this.opts.store.makeClaudeHome(id);
    } catch {
      return "Tivano could not create the account data directory.";
    }
    const ok = this.commitMutation((book) => {
      book.accounts.push({
        id,
        provider: "claude",
        home,
        ...(name?.trim() ? { name: name.trim() } : {}),
        claudeImportPending: true,
        claudeCleanupRequired: true,
        addedAt: this.now(),
      });
    });
    if (!ok) {
      this.opts.store.removeClaudeHome(home);
      return "Tivano could not save the account.";
    }
    const error = await this.signIn(id, true);
    if (error) {
      const account = this.account(id);
      if (account && requiresActivation(account) && requiresCleanup(account)) await this.remove(id, true);
    }
    return error;
  }

  /** Frozen signInManagedClaude. The CLI performs the interactive/attended
   *  login itself in the account's isolated config directory; Tivano validates
   *  only identity, duplicates and settings safety afterwards. */
  async signIn(id: string, isNewAccount = false, expectedIdentities: readonly ClaudeAccountIdentity[] = []): Promise<string | undefined> {
    const account = this.account(id);
    if (!account) return "The account no longer exists.";
    if (this.captureBlocked()) return "Claude sign-in is unavailable while captures are running.";
    if (this.isBusy(id)) return "This account is busy. Wait for its sessions and account checks to finish.";
    if (!isNewAccount && requiresCleanup(account) && requiresActivation(account)) {
      return "This Claude account needs local cleanup. Remove it and try again.";
    }
    const expected = [...expectedIdentities];
    if (account.claudeIdentity) expected.push(account.claudeIdentity);
    if (account.accountID && account.organizationID) {
      expected.push({ accountID: account.accountID, organizationID: account.organizationID, email: account.email ?? "" });
    }
    if (expected.length > 0 && expected.some((identity) => !claudeAccountIdentityMatches(expected[0]!, identity))) {
      return "The Claude account or organization changed. Restore the original login to continue this chat.";
    }
    this.exclusive.add(id);
    this.identityCache.delete(id);
    this.setState(id, { isSigningIn: true });
    try {
      if (!account.home) return "The default Claude account is signed in by the official Claude CLI. Run `claude auth login` in a terminal, then check again.";
      const home = account.home;
      const login = await this.runCli(["auth", "login"], home, 300_000);
      if (login.code !== 0) throw new Error("Claude sign-in failed. Try signing in again.");
      const identity = await this.probeIdentity(account);
      if (!expected.every((candidate) => claudeAccountIdentityMatches(candidate, identity))) {
        if (!isNewAccount) {
          this.commitMutation((book) => {
            const index = book.accounts.findIndex((row) => row.provider === "claude" && row.id === id);
            if (index >= 0) book.accounts[index] = { ...book.accounts[index]!, claudeImportPending: false, claudeCleanupRequired: true };
          });
        }
        throw new Error("The Claude account or organization changed. Restore the original login to continue this chat.");
      }
      const duplicate = this.accounts().some((other) => {
        if (other.id === id || other.provider !== "claude" || providerAccountIsDefault(other)) return false;
        if (other.claudeIdentity) return claudeAccountIdentityMatches(other.claudeIdentity, identity);
        return other.accountID === identity.accountID && other.organizationID === identity.organizationID;
      });
      if (duplicate) throw new Error("This Claude account is already added.");
      const metadata = this.opts.store.claudeIdentity(home, false);
      const organizationName = clean(metadata?.organizationName);
      const ok = this.commitMutation((book) => {
        const index = book.accounts.findIndex((row) => row.provider === "claude" && row.id === id);
        if (index < 0) return;
        book.accounts[index] = {
          ...book.accounts[index]!,
          claudeIdentity: identity,
          email: identity.email,
          accountID: identity.accountID,
          organizationID: identity.organizationID,
          ...(organizationName ? { organizationName } : {}),
          claudeImportPending: false,
          claudeCleanupRequired: false,
        };
      });
      if (!ok) throw new Error("Tivano could not save the account.");
      this.setState(id, { auth: { kind: "signedIn", email: identity.email }, problem: undefined });
      return undefined;
    } catch (error) {
      const message = redactPaths(error instanceof Error ? error.message : String(error));
      this.setState(id, { problem: message });
      return message;
    } finally {
      this.exclusive.delete(id);
      this.setState(id, { isSigningIn: false });
      this.identityCache.delete(id);
    }
  }

  /** Frozen cleanupClaudeAccount. The book row is removed only after the
   *  CLI logout and credential/home removal have been attempted; selection is
   *  cleared in the same commit when the active account disappears. */
  async remove(id: string, forceRemoveLocal = false): Promise<string | undefined> {
    const account = this.account(id);
    if (!account || !account.home) return undefined;
    if (this.captureBlocked()) return "Claude sign-out is unavailable while captures are running.";
    if (!forceRemoveLocal && this.isBusy(id)) return "This account is busy. Wait for its sessions and account checks to finish.";
    this.exclusive.add(id);
    try {
      if (!forceRemoveLocal) {
        this.commitMutation((book) => {
          const index = book.accounts.findIndex((row) => row.provider === "claude" && row.id === id);
          if (index >= 0) book.accounts[index] = { ...book.accounts[index]!, claudeCleanupRequired: true };
        });
      }
      try { await this.runCli(["auth", "logout"], account.home, 20_000); } catch { /* local cleanup still proceeds */ }
      try {
        if (!forceRemoveLocal) this.opts.store.removeClaudeCredentials(account.home);
        else {
          try { this.opts.store.removeClaudeCredentials(account.home); } catch { /* forced cleanup continues */ }
        }
        this.opts.store.removeClaudeHome(account.home);
      } catch (error) {
        return redactPaths(error instanceof Error ? error.message : String(error));
      }
      const ok = this.commitMutation((book) => {
        book.accounts = book.accounts.filter((row) => row.id !== id);
        if (book.active.claude === id) delete book.active.claude;
      });
      if (!ok) return "Tivano could not save the account list.";
      this.states.delete(id);
      this.identityCache.delete(id);
      return undefined;
    } finally {
      this.exclusive.delete(id);
    }
  }

  noteLimit(id: string, until?: number | undefined): void {
    if (!this.account(id)) return;
    const proposed = until ?? this.now() + DEFAULT_EXHAUSTION_MS;
    const capped = Math.min(proposed, this.now() + MAX_EXHAUSTION_MS);
    this.limitNotedAt.set(id, this.now());
    this.setState(id, { exhaustedUntil: capped });
  }

  isExhausted(id: string): boolean {
    const until = this.states.get(id)?.exhaustedUntil;
    return until !== undefined && until > this.now();
  }

  receiveLimits(id: string, limits: PlanLimits, startedAt = 0): void {
    if (!this.account(id) || limits.problem || limits.windows.length === 0) return;
    const exhausted = limits.windows.filter((window) => window.kind === "quota" && !window.id.includes("extra") && window.percent >= 100);
    if (exhausted.length === 0) {
      if (startedAt > (this.limitNotedAt.get(id) ?? 0)) {
        const state = cloneState(this.states.get(id));
        delete state.exhaustedUntil;
        this.states.set(id, { ...state, limits, fetchedAt: this.now() });
        this.emit();
      } else {
        this.setState(id, { limits });
      }
    } else {
      this.setState(id, { limits });
      this.noteLimit(id, Math.max(...exhausted.map((window) => window.resetsAt ?? 0)) || undefined);
    }
  }

  /** Frozen readClaudeUsageEndpoint. Token refresh belongs to normal Claude
   *  sessions / the official CLI; an expired token is reported unavailable,
   *  never refreshed or substituted by Tivano. */
  async readPlanLimits(account: ProviderAccount): Promise<PlanLimits> {
    const acquired = await this.beginCredentialRead(account.id);
    if (!acquired) return planLimitsFailure(USAGE_UNAVAILABLE, "unavailable");
    try {
      return await this.readPlanLimitsLocked(account);
    } finally {
      this.endCredentialRead(account.id);
    }
  }

  private async readPlanLimitsLocked(account: ProviderAccount): Promise<PlanLimits> {
    if (this.captureBlocked()) return planLimitsFailure(USAGE_UNAVAILABLE, "unavailable");
    if (requiresActivation(account) || requiresCleanup(account)) return planLimitsFailure(USAGE_UNAVAILABLE, "unavailable");
    const home = this.homeFor(account);
    try {
      const credentials = this.opts.store.readClaudeCredentials(home);
      if (!credentials) return planLimitsFailure("Claude credentials could not be read. Check this account's sign-in and Windows credential file access.", "unavailable");
      if (credentials.expiresAt !== undefined && credentials.expiresAt <= this.now()) return planLimitsFailure(USAGE_UNAVAILABLE, "unavailable");
      if (!this.opts.fetchUsage) return planLimitsFailure(USAGE_UNAVAILABLE, "unavailable");
      let version: string | undefined;
      try {
        const versionResult = await this.runCli(["--version"], home, 10_000);
        version = (versionResult.stdout.match(/\b\d+\.\d+\.\d+\b/) ?? [])[0];
      } catch { version = undefined; }
      const response = await this.opts.fetchUsage(credentials.accessToken, version);
      if (response.status === 401) return planLimitsFailure(USAGE_UNAVAILABLE, "unavailable");
      if (response.status !== 200) {
        let detail = `HTTP ${response.status}`;
        try {
          const parsed: unknown = JSON.parse(response.body);
          if (isRecord(parsed) && isRecord(parsed.error) && clean(parsed.error.message)) detail = clean(parsed.error.message)!;
        } catch { /* retain status detail */ }
        return planLimitsFailure(`Claude usage request failed (HTTP ${response.status}): ${detail}`, "unavailable");
      }
      let parsed: unknown;
      try { parsed = JSON.parse(response.body); } catch {
        return planLimitsFailure("Claude returned an invalid usage response.");
      }
      const plan = claudePlanName(credentials.subscriptionType, credentials.rateLimitTier);
      const limits = parseClaudeUsage(parsed, plan);
      return classifyPlanLimits(limits ?? planLimitsFailure("The provider reported no usage windows for this account.", "noWindows"));
    } catch (error) {
      return planLimitsFailure(redactPaths(error instanceof Error ? error.message : String(error)), "unavailable");
    }
  }

  async refreshAccount(id: string, force = false): Promise<void> {
    const account = this.account(id);
    if (!account) return;
    const state = this.states.get(id);
    if (!force && state?.fetchedAt !== undefined && this.now() - state.fetchedAt < REFRESH_THROTTLE_MS) return;
    const startedAt = this.now();
    const home = this.homeFor(account);
    const accountKeyAtStart = externalAccountFingerprintKey("claude", home);
    const canRead = await this.beginCredentialRead(id);
    if (!canRead) return;
    this.setState(id, { isChecking: true });
    try {
      let auth: ProviderAccountAuth = { kind: "signedOut" };
      let problem: string | undefined;
      let identity: ClaudeAccountIdentity | undefined;
      try {
        identity = await this.probeIdentity(account);
        auth = { kind: "signedIn", email: identity.email };
      } catch (error) {
        problem = redactPaths(error instanceof Error ? error.message : String(error));
        const credentials = this.opts.store.readClaudeCredentials(this.homeFor(account));
        if (credentials) auth = { kind: "unknown" };
      }
      const limits = await this.readPlanLimitsLocked(account);
      if (externalAccountFingerprintKey("claude", home) !== accountKeyAtStart) return;
      const current = cloneState(this.states.get(id));
      this.states.set(id, {
        ...current,
        auth,
        ...(limits ? { limits } : {}),
        fetchedAt: this.now(),
        isChecking: false,
        ...(problem ? { problem } : {}),
      });
      if (!problem) {
        const cleared = cloneState(this.states.get(id));
        delete cleared.problem;
        this.states.set(id, cleared);
      }
      this.emit();
      if (identity && limits.windows.length > 0 && !limits.problem) this.receiveLimits(id, limits, startedAt);
    } finally {
      this.setState(id, { isChecking: false });
      this.endCredentialRead(id);
    }
  }

  async refreshAll(force = false): Promise<void> {
    const active = this.activeAccount();
    if (active) await this.refreshAccount(active.id, force);
  }

  private setState(id: string, patch: Partial<ProviderAccountState>): void {
    const current = cloneState(this.states.get(id));
    const next = { ...current, ...patch };
    if (patch.problem === undefined && Object.prototype.hasOwnProperty.call(patch, "problem")) delete next.problem;
    this.states.set(id, next);
    this.emit();
  }
}
