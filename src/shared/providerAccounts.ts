// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Provider-account models shared across the IPC boundary, translated from
// Tivano for macOS v3.4.0 (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Core/Models/ProviderAccount.swift
//   Tivano/Services/Providers/ProviderAccounts.swift
// The concrete provider slice currently implemented on Windows is Codex;
// the shapes keep the upstream provider-generic names so Claude can use the
// same book when its Windows adapter lands.

import type { PlanLimits } from "./planLimits";

export type ProviderAccountProvider = "codex";
export type ProviderAccountSwitchMode = "manual" | "automatic";

export interface ProviderAccount {
  id: string;
  provider: ProviderAccountProvider;
  /** Isolated account home; undefined means the provider's default home. */
  home?: string | undefined;
  name?: string | undefined;
  email?: string | undefined;
  plan?: string | undefined;
  accountID?: string | undefined;
  organizationID?: string | undefined;
  organizationName?: string | undefined;
  /** Epoch milliseconds. */
  addedAt: number;
}

export function providerAccountIsDefault(account: Pick<ProviderAccount, "home">): boolean {
  return account.home == null;
}

export function providerAccountTitle(account: ProviderAccount): string {
  return account.name ?? account.email ?? (providerAccountIsDefault(account) ? "Default account" : "New account");
}

/** Renderer-safe account DTO: the isolated CODEX_HOME stays main-owned.
 *  `isDefault` preserves the one semantic fact the UI needs without turning
 *  the home itself into a renderer-visible value. */
export type ProviderAccountView = Omit<ProviderAccount, "home"> & { isDefault: boolean };

export function providerAccountViewTitle(account: Pick<ProviderAccountView, "name" | "email" | "isDefault">): string {
  return account.name ?? account.email ?? (account.isDefault ? "Default account" : "New account");
}

export type ProviderAccountAuth =
  | { kind: "signedIn"; email?: string | undefined }
  | { kind: "signedOut" }
  | { kind: "unknown" };

export interface ProviderAccountState {
  auth?: ProviderAccountAuth | undefined;
  limits?: PlanLimits | undefined;
  /** Epoch milliseconds when auth/limits were last read. */
  fetchedAt?: number | undefined;
  isChecking: boolean;
  isSigningIn: boolean;
  /** Epoch milliseconds until which this account is known to be exhausted. */
  exhaustedUntil?: number | undefined;
  problem?: string | undefined;
}

export interface ProviderAccountBookData {
  accounts: ProviderAccount[];
  /** provider raw value → active account id */
  active: Record<string, string>;
  /** provider raw value → manual/automatic */
  switchModes: Record<string, ProviderAccountSwitchMode>;
}

/** Renderer-safe import candidate. The source auth.json path is intentionally
 *  absent: main owns it while importing and IPC names only the opaque id. */
export interface CodexImportCandidateView {
  id: string;
  source: string;
  label?: string | undefined;
  identity: {
    email?: string | undefined;
    accountID?: string | undefined;
    userID?: string | undefined;
    plan?: string | undefined;
  };
}

export interface CodexAccountsSnapshot {
  accounts: ProviderAccountView[];
  activeAccountId?: string | undefined;
  switchMode: ProviderAccountSwitchMode;
  states: Record<string, ProviderAccountState>;
  importCandidates: CodexImportCandidateView[];
  /** Milliseconds since epoch when this snapshot was produced. */
  updatedAt: number;
}

export function emptyProviderAccountBook(): ProviderAccountBookData {
  return { accounts: [], active: {}, switchModes: {} };
}

export function normalizeProviderAccountState(value: unknown): ProviderAccountState {
  const raw = typeof value === "object" && value !== null ? value as Partial<ProviderAccountState> : {};
  return {
    auth: raw.auth,
    limits: raw.limits,
    fetchedAt: typeof raw.fetchedAt === "number" && Number.isFinite(raw.fetchedAt) ? raw.fetchedAt : undefined,
    isChecking: raw.isChecking === true,
    isSigningIn: raw.isSigningIn === true,
    exhaustedUntil: typeof raw.exhaustedUntil === "number" && Number.isFinite(raw.exhaustedUntil) ? raw.exhaustedUntil : undefined,
    problem: typeof raw.problem === "string" && raw.problem ? raw.problem : undefined,
  };
}

/** Frozen AccountSupport.windowSummary for quota/credit rows. */
export function accountWindowSummary(window: {
  title: string;
  kind: "quota" | "credits";
  percent?: number;
  creditsRemaining?: number | undefined;
}, remainingText: (fractionWindow: { percent: number }) => string): string {
  if (window.kind === "credits") return `${window.title} · ${window.creditsRemaining ?? 0} remaining`;
  return `${window.title} · ${remainingText({ percent: window.percent ?? 0 })}`;
}
