// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Codex account ownership, sign-in orchestration and plan-limit refresh,
// translated from Tivano for macOS v3.4.0
// (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Services/Providers/ProviderAccounts.swift
//   Tivano/Services/Providers/ProviderAccountStore.swift
//   Tivano/Services/Providers/ProviderRegistry.swift (Codex auth probe)
// The manager is main-only. Renderer input names account ids; executable paths,
// credential paths and environment construction never cross IPC.

import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type {
  CodexAccountsSnapshot,
  ProviderAccount,
  ProviderAccountAuth,
  ProviderAccountBookData,
  ProviderAccountState,
  ProviderAccountSwitchMode,
} from "../shared/providerAccounts";
import { providerAccountIsDefault } from "../shared/providerAccounts";
import {
  codexPlainProblem,
  isCodexAuthenticationProblem,
  parseCodexRateLimits,
  planLimitsFailure,
  type PlanLimits,
} from "../shared/planLimits";
import { externalAccountFingerprintKey } from "./externalAccountFingerprint";
import {
  ProviderAccountStore,
  type CodexImportCandidate,
  type CodexIdentity,
} from "./providerAccountStore";

const REFRESH_THROTTLE_MS = 300_000;
const DEFAULT_EXHAUSTION_MS = 6 * 3_600_000;
const MAX_EXHAUSTION_MS = 8 * 86_400_000;
export const MAX_CODEX_ACCOUNT_SWITCHES_PER_PROMPT = 8;

export interface CodexCliResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string | undefined;
  timedOut?: boolean | undefined;
}

export interface CodexAccountProbe {
  authStatus(home: string): Promise<ProviderAccountAuth>;
  readPlanLimits(home: string): Promise<PlanLimits>;
}

export interface CodexAccountsOptions {
  store: ProviderAccountStore;
  defaultHome: string;
  probe?: CodexAccountProbe | undefined;
  runCli?: ((args: readonly string[], home: string, timeoutMs: number) => Promise<CodexCliResult>) | undefined;
  now?: (() => number) | undefined;
}

function cloneBook(book: ProviderAccountBookData): ProviderAccountBookData {
  return {
    accounts: book.accounts.map((account) => ({ ...account })),
    active: { ...book.active },
    switchModes: { ...book.switchModes },
  };
}

function stateDefaults(state: ProviderAccountState | undefined): ProviderAccountState {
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

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").trim();
}

function sameIdentity(lhs: CodexIdentity, rhs: CodexIdentity): boolean {
  // One email can sign in to several workspaces; only fall back to it without account ids.
  if (lhs.accountID && rhs.accountID) {
    return lhs.accountID === rhs.accountID && (!lhs.userID || !rhs.userID || lhs.userID === rhs.userID);
  }
  if (!lhs.email) return false;
  return lhs.email.toLowerCase() === rhs.email?.toLowerCase();
}

function comparableHome(path: string): string {
  return resolve(path).replace(/[\\/]+/g, "/").replace(/\/+$/, "").toLowerCase();
}

const ABSOLUTE_PATH_PATTERN = /(?:[A-Za-z]:[\\/]|\\\\|\/\/)[^\s"'`<>|]+/g;

/** Account-state text is renderer-visible. CLI and spawn errors can mention
 *  the attested executable or a credential home, so absolute paths are redacted
 *  before a snapshot crosses IPC; main keeps no less information it needs. */
function redactAccountPaths(text: string, homes: readonly string[]): string {
  let redacted = text;
  for (const home of homes) {
    if (home.length > 3) redacted = redacted.split(home).join("[account data]");
  }
  return redacted
    .replace(ABSOLUTE_PATH_PATTERN, "[account data]")
    .replace(/auth\.json(?:\.[A-Za-z0-9-]+)?/gi, "[credential]");
}

function publicAccount(account: ProviderAccount) {
  const { home: _home, ...safe } = account;
  return { ...safe, isDefault: providerAccountIsDefault(account) };
}

function publicImportCandidate(candidate: CodexImportCandidate) {
  const { authPath: _authPath, ...safe } = candidate;
  return { ...safe, identity: { ...candidate.identity } };
}

/** ProviderAccounts for Codex. The object is synchronous for book mutations
 *  and async for CLI/app-server probes; every mutation is committed to disk
 *  before credential deletion, matching upstream's failure ordering. */
export class CodexAccountsManager {
  private book: ProviderAccountBookData;
  private states = new Map<string, ProviderAccountState>();
  private generations = new Map<string, string>();
  private limitNotedAt = new Map<string, number>();
  private removing = new Set<string>();
  private listeners = new Set<(snapshot: CodexAccountsSnapshot) => void>();
  private candidates: CodexImportCandidate[] | null = null;
  private readonly now: () => number;

  constructor(private readonly opts: CodexAccountsOptions) {
    this.now = opts.now ?? Date.now;
    this.book = cloneBook(opts.store.load());
    this.ensureDefaultAccount();
  }

  private ensureDefaultAccount(): void {
    if (!this.book.accounts.some((account) => account.provider === "codex" && providerAccountIsDefault(account))) {
      this.book.accounts.unshift({
        id: randomUUID(),
        provider: "codex",
        addedAt: this.now(),
      });
      this.persist();
    }
  }

  private saveMerged(book: ProviderAccountBookData): ProviderAccountBookData | null {
    // ProviderAccountStore is one shared multi-provider book. Claude writes
    // through its own manager after this one has loaded, so every Codex write
    // first reloads the disk state and preserves rows/keys Codex does not own.
    const disk = this.opts.store.load();
    const merged: ProviderAccountBookData = {
      accounts: [
        ...book.accounts.filter((account) => account.provider === "codex"),
        ...disk.accounts.filter((account) => account.provider !== "codex"),
      ],
      active: { ...disk.active },
      switchModes: { ...disk.switchModes },
    };
    if (book.active.codex) merged.active.codex = book.active.codex;
    else delete merged.active.codex;
    if (book.switchModes.codex) merged.switchModes.codex = book.switchModes.codex;
    else delete merged.switchModes.codex;
    return this.opts.store.save(merged) ? merged : null;
  }

  private persist(): boolean {
    const merged = this.saveMerged(this.book);
    if (!merged) return false;
    this.book = cloneBook(merged);
    this.emit();
    return true;
  }

  private emit(): void {
    const snapshot = this.snapshot();
    for (const listener of [...this.listeners]) listener(snapshot);
  }

  onDidChange(listener: (snapshot: CodexAccountsSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  accounts(): ProviderAccount[] {
    const list = this.book.accounts.filter((account) => account.provider === "codex");
    return [
      ...list.filter((account) => providerAccountIsDefault(account)),
      ...list.filter((account) => !providerAccountIsDefault(account)),
    ].map((account) => ({ ...account }));
  }

  account(id: string): ProviderAccount | undefined {
    const account = this.book.accounts.find((candidate) => candidate.id === id && candidate.provider === "codex");
    return account ? { ...account } : undefined;
  }

  activeAccount(): ProviderAccount | undefined {
    // v3.5.1 external-account ownership: the CLI-owned default login is the
    // only live account. Legacy managed rows remain readable in old stores
    // but are never selected as launch or usage state.
    return this.accounts().find((account) => providerAccountIsDefault(account)) ?? this.accounts()[0];
  }

  switchMode(): ProviderAccountSwitchMode {
    return "manual";
  }

  setSwitchMode(mode: ProviderAccountSwitchMode): void {
    if (mode !== "manual") return;
    if (this.book.switchModes.codex !== "manual") {
      this.book.switchModes.codex = "manual";
      this.persist();
    }
  }

  use(id: string): void {
    // Account selection is retired: only the external CLI default account can
    // be active. Accepting the default id keeps older renderers harmless.
    const account = this.book.accounts.find((candidate) => candidate.id === id && candidate.provider === "codex");
    if (!account || !providerAccountIsDefault(account)) return;
    void this.refreshAccount(account.id, true);
  }

  rename(id: string, name: string): void {
    const index = this.book.accounts.findIndex((candidate) => candidate.id === id && candidate.provider === "codex");
    if (index < 0) return;
    const trimmed = name.trim();
    this.book.accounts[index] = {
      ...this.book.accounts[index]!,
      name: trimmed ? trimmed : undefined,
    };
    this.persist();
  }

  homeFor(account: ProviderAccount): string {
    return account.home ?? this.opts.defaultHome;
  }

  private redactForRenderer(text: string): string {
    return redactAccountPaths(text, [this.opts.defaultHome, ...this.accounts().map((account) => this.homeFor(account))]);
  }

  /** Redact a main-process failure before returning it as account-operation feedback. */
  redactRendererError(error: unknown): string {
    return this.redactForRenderer(error instanceof Error ? error.message : String(error));
  }

  activeHome(): string {
    const active = this.activeAccount();
    return active ? this.homeFor(active) : this.opts.defaultHome;
  }

  accountForHome(home: string | undefined): ProviderAccount | undefined {
    if (!home) return undefined;
    const wanted = comparableHome(home);
    return this.accounts().find((account) => comparableHome(this.homeFor(account)) === wanted);
  }

  title(account: ProviderAccount): string {
    return account.name ?? account.email ?? (providerAccountIsDefault(account) ? "Default account" : "New account");
  }

  launchAccount(): ProviderAccount | undefined {
    return this.activeAccount();
  }

  async addAccount(): Promise<string | null> {
    const id = randomUUID();
    try {
      const home = this.opts.store.makeHome(id, this.opts.defaultHome);
      const account: ProviderAccount = { id, provider: "codex", home, addedAt: this.now() };
      this.book.accounts.push(account);
      if (!this.persist()) return "Tivano could not save the account.";
      const error = await this.signIn(id);
      if (error) {
        await this.discard(id, false);
        return error;
      }
      return null;
    } catch (error) {
      return this.redactForRenderer(error instanceof Error ? error.message : String(error));
    }
  }

  async signIn(id: string): Promise<string | null> {
    const account = this.book.accounts.find((candidate) => candidate.id === id && candidate.provider === "codex");
    if (!account || this.removing.has(id)) return null;
    const state = stateDefaults(this.states.get(id));
    if (state.isSigningIn) return null;
    if (!this.opts.runCli) return "Codex CLI not found.";
    this.generations.set(id, randomUUID());
    state.isSigningIn = true;
    state.problem = undefined;
    this.states.set(id, state);
    this.emit();
    try {
      const result = await this.opts.runCli(["login"], this.homeFor(account), 300_000);
      const output = stripAnsi(`${result.stdout}\n${result.stderr}`);
      if (result.error || result.timedOut || result.code !== 0) {
        const message = result.error ?? (result.timedOut ? "Codex sign-in timed out." : output || "Codex sign-in failed. Try signing in again.");
        const safeMessage = this.redactForRenderer(message);
        state.isSigningIn = false;
        state.problem = safeMessage;
        this.states.set(id, state);
        this.emit();
        return safeMessage;
      }
      state.isSigningIn = false;
      this.states.set(id, state);
      this.emit();
      await this.refreshAccount(id, true);
      return null;
    } catch (error) {
      const message = this.redactForRenderer(error instanceof Error ? error.message : String(error));
      const current = stateDefaults(this.states.get(id));
      current.isSigningIn = false;
      current.problem = message;
      this.states.set(id, current);
      this.emit();
      return message;
    }
  }

  async remove(id: string): Promise<string | null> {
    const account = this.book.accounts.find((candidate) => candidate.id === id && candidate.provider === "codex");
    if (!account || providerAccountIsDefault(account)) return null;
    if (this.states.get(id)?.isSigningIn === true) return null;
    this.removing.add(id);
    try {
      await this.discard(id, true);
      return null;
    } finally {
      this.removing.delete(id);
    }
  }

  /** The book is saved before signing out or deleting the home, so a failed
   *  save leaves the account signed in and intact (frozen ordering). */
  private async discard(id: string, signingOut: boolean): Promise<void> {
    const account = this.book.accounts.find((candidate) => candidate.id === id && candidate.provider === "codex");
    if (!account) return;
    const wasActive = this.activeAccount()?.id === id;
    const updated = cloneBook(this.book);
    updated.accounts = updated.accounts.filter((candidate) => candidate.id !== id);
    if (updated.active.codex === id) delete updated.active.codex;
    const merged = this.saveMerged(updated);
    if (!merged) return;
    this.book = cloneBook(merged);
    this.generations.delete(id);
    this.states.delete(id);
    this.limitNotedAt.delete(id);
    if (wasActive) {
      const fallback = this.accounts()[0];
      if (fallback) this.book.active.codex = fallback.id;
    }
    this.persist();
    if (signingOut && this.opts.runCli) {
      try {
        await this.opts.runCli(["logout"], this.homeFor(account), 20_000);
      } catch {
        /* logout failure must not resurrect the deleted account */
      }
    }
    if (account.home) this.opts.store.removeHome(account.home);
  }

  async refreshAll(force: boolean): Promise<void> {
    const active = this.activeAccount();
    if (active) await this.refreshAccount(active.id, force);
  }

  async refreshAccount(id: string, force: boolean): Promise<PlanLimits | null> {
    const account = this.book.accounts.find((candidate) => candidate.id === id && candidate.provider === "codex");
    if (!account || this.removing.has(id) || !this.opts.probe) return null;
    const existing = stateDefaults(this.states.get(id));
    if (!force && existing.fetchedAt !== undefined && this.now() - existing.fetchedAt < REFRESH_THROTTLE_MS) {
      return existing.limits ?? null;
    }
    if (existing.isSigningIn) return null;
    const generation = randomUUID();
    const startedAt = this.now();
    this.generations.set(id, generation);
    existing.isChecking = true;
    this.states.set(id, existing);
    this.emit();

    const home = this.homeFor(account);
    const accountKeyAtStart = externalAccountFingerprintKey("codex", home);
    let auth = await this.opts.probe.authStatus(home);
    let limits: PlanLimits;
    let problem: string | undefined;
    try {
      limits = await this.opts.probe.readPlanLimits(home);
      problem = limits.problem;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      limits = planLimitsFailure(codexPlainProblem(message), isCodexAuthenticationProblem(message) ? "authentication" : undefined);
      problem = limits.problem;
    }
    if (this.generations.get(id) !== generation || !this.book.accounts.some((candidate) => candidate.id === id)) return null;
    // Frozen syncExternalAccount: a sign-in change during the read invalidates
    // the result; stale numbers from the prior CLI account are never published.
    if (externalAccountFingerprintKey("codex", home) !== accountKeyAtStart) return null;
    if (limits.problemKind === "authentication" || isCodexAuthenticationProblem(problem)) auth = { kind: "signedOut" };
    const next = stateDefaults(this.states.get(id));
    next.auth = auth;
    next.limits = limits;
    next.problem = problem;
    next.fetchedAt = this.now();
    next.isChecking = false;
    this.states.set(id, next);
    this.updateIdentity(account);
    this.receiveLimits(limits, id, startedAt);
    this.emit();
    return limits;
  }

  private updateIdentity(account: ProviderAccount): void {
    const index = this.book.accounts.findIndex((candidate) => candidate.id === account.id);
    if (index < 0) return;
    const identity = this.opts.store.codexIdentity(this.homeFor(account));
    if (!identity) return;
    const current = this.book.accounts[index]!;
    const next = {
      ...current,
      email: identity.email,
      accountID: identity.accountID,
      plan: identity.plan,
    };
    if (current.email !== next.email || current.accountID !== next.accountID || current.plan !== next.plan) {
      this.book.accounts[index] = next;
      this.persist();
    }
  }

  importCandidates(): CodexImportCandidate[] {
    if (this.candidates) return this.candidates.map((candidate) => ({ ...candidate, identity: { ...candidate.identity } }));
    const existing = this.accounts()
      .map((account) => this.opts.store.codexIdentity(this.homeFor(account)))
      .filter((identity): identity is CodexIdentity => identity !== null);
    this.candidates = this.opts.store
      .codexImportCandidates(this.opts.defaultHome)
      .filter((candidate) => !existing.some((identity) => sameIdentity(identity, candidate.identity)));
    return this.importCandidates();
  }

  async importAccounts(candidates: readonly { id: string }[]): Promise<void> {
    const available = this.importCandidates();
    for (const requested of candidates.slice(0, 20)) {
      const candidate = available.find((entry) => entry.id === requested.id);
      if (!candidate) continue;
      let created: ProviderAccount | null = null;
      try {
        const id = randomUUID();
        const home = this.opts.store.makeHome(id, this.opts.defaultHome);
        created = { id, provider: "codex", home, name: candidate.label, addedAt: this.now() };
        this.opts.store.importCodexCredential(candidate, home);
        this.book.accounts.push(created);
        this.updateIdentity(created);
        this.persist();
      } catch {
        if (created?.home) this.opts.store.removeHome(created.home);
      }
    }
    this.candidates = null;
    await this.refreshAll(true);
    this.emit();
  }

  noteLimit(accountID: string, until?: number): void {
    if (!this.book.accounts.some((account) => account.id === accountID)) return;
    const now = this.now();
    const requested = until !== undefined && Number.isFinite(until) ? until : now + DEFAULT_EXHAUSTION_MS;
    const capped = Math.min(requested, now + MAX_EXHAUSTION_MS);
    const state = stateDefaults(this.states.get(accountID));
    state.exhaustedUntil = capped;
    this.states.set(accountID, state);
    this.limitNotedAt.set(accountID, now);
    this.emit();
  }

  isExhausted(accountID: string): boolean {
    const until = this.states.get(accountID)?.exhaustedUntil;
    return until !== undefined && until > this.now();
  }

  /** Frozen receiveLimits: fresh non-problem reads clear a stop only when the
   *  read began after the stop was noted; full quota windows set one. */
  receiveLimits(limits: PlanLimits, accountID: string, startedAt = 0): void {
    if (limits.problem || limits.windows.length === 0) return;
    const state = stateDefaults(this.states.get(accountID));
    state.limits = limits;
    this.states.set(accountID, state);
    const exhausted = limits.windows.filter((window) => window.kind === "quota" && !window.id.includes("extra") && window.percent >= 100);
    if (exhausted.length === 0) {
      if (startedAt > (this.limitNotedAt.get(accountID) ?? 0)) {
        delete state.exhaustedUntil;
        this.states.set(accountID, state);
      }
    } else {
      const reset = exhausted.map((window) => window.resetsAt).filter((value): value is number => value !== undefined).sort((a, b) => b - a)[0];
      this.noteLimit(accountID, reset);
    }
    this.emit();
  }

  private usablePeak(accountID: string): number | null {
    const state = this.states.get(accountID);
    if (!state || state.auth?.kind !== "signedIn" || this.isExhausted(accountID)) return null;
    const percents = (state.limits?.windows ?? [])
      .filter((window) => window.kind === "quota" && !window.id.includes("extra"))
      .map((window) => window.resetsAt !== undefined && window.resetsAt <= this.now() ? 0 : window.percent);
    if (!percents.every((percent) => percent < 100)) return null;
    return percents.length ? Math.max(...percents) : Number.POSITIVE_INFINITY;
  }

  isUsable(accountID: string): boolean {
    return this.usablePeak(accountID) !== null;
  }

  /** Frozen nextAccount: the usable account with the lowest peak usage;
   *  ordering is the stable tie-breaker. */
  nextAccount(currentID: string): ProviderAccount | null {
    const candidates = this.accounts().flatMap((account, index) => {
      if (account.id === currentID) return [];
      const peak = this.usablePeak(account.id);
      return peak === null ? [] : [{ account, peak, index }];
    });
    candidates.sort((a, b) => (a.peak === b.peak ? a.index - b.index : a.peak - b.peak));
    return candidates[0]?.account ?? null;
  }

  earliestRecovery(): { account: ProviderAccount; date: number } | null {
    const rows = this.accounts().flatMap((account) => {
      const state = this.states.get(account.id);
      if (state?.auth?.kind !== "signedIn" || state.exhaustedUntil === undefined) return [];
      return [{ account, date: state.exhaustedUntil }];
    });
    rows.sort((a, b) => a.date - b.date);
    return rows[0] ?? null;
  }

  snapshot(): CodexAccountsSnapshot {
    // v3.5.1 exposes only the live external CLI account. Legacy managed rows
    // may remain in old stores, but they are not accounts the product owns.
    const visibleAccounts = this.accounts().filter((account) => providerAccountIsDefault(account));
    const visibleIds = new Set(visibleAccounts.map((account) => account.id));
    const states: Record<string, ProviderAccountState> = {};
    const homes = [this.opts.defaultHome, ...this.accounts().map((account) => this.homeFor(account))];
    for (const [id, state] of this.states) {
      if (!visibleIds.has(id)) continue;
      const safe = stateDefaults(state);
      if (safe.problem) safe.problem = redactAccountPaths(safe.problem, homes);
      if (safe.limits?.problem) {
        safe.limits = { ...safe.limits, problem: redactAccountPaths(safe.limits.problem, homes) };
      }
      states[id] = safe;
    }
    return {
      accounts: visibleAccounts.map(publicAccount),
      activeAccountId: this.activeAccount()?.id,
      switchMode: this.switchMode(),
      states,
      importCandidates: [],
      updatedAt: this.now(),
    };
  }
}
