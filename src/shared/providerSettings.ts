// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-02.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-19 / P2-39: pure Settings > Providers model — the providers this
// Windows build knows, their status dots, routes, executables and accounts.

import type { AppInfo, CodexSetupState } from "./types";

export type ProviderListStatus = "ready" | "attention" | "notInstalled";

export const PROVIDER_STATUS_TITLE: Record<ProviderListStatus, string> = {
  ready: "Ready",
  attention: "Needs attention",
  notInstalled: "Not installed",
};

export type ProviderGroupId = "agentCLI" | "offline";

export const PROVIDER_GROUP_TITLE: Record<ProviderGroupId, string> = {
  agentCLI: "Agent CLIs",
  offline: "Offline providers",
};

export interface ProviderAccountEntry {
  id: string;
  title: string;
  detail?: string | undefined;
  active: boolean;
}

export interface ProviderEntry {
  id: string;
  name: string;
  route: string;
  group: ProviderGroupId;
  status: ProviderListStatus;
  reason?: string | undefined;
  version?: string | undefined;
  executable: string | null;
  runtimeState?: string | undefined; savedEffect?: CodexSetupState["savedEffect"] | undefined;
  accounts: ProviderAccountEntry[];
}

function codexEntry(info: AppInfo, setup: CodexSetupState | null): ProviderEntry {
  const runtime = setup ? setup.runtime : (info.codex ?? null);
  const state = runtime?.state ?? (setup?.savedExecutable ? "configured-unverified" : "unconfigured");
  const fixture = runtime?.state === "fixture" || setup?.effectiveSource === "fixture";
  const savedBlocked = Boolean(setup?.savedExecutable && setup.savedEffect === "blocked");
  const savedPending = Boolean(setup?.savedExecutable && setup.savedEffect === "pending-restart");
  const setupProblem = Boolean(setup?.savedInvalidReason) || savedBlocked || savedPending;
  const status: ProviderListStatus =
    state === "unsupported" || state === "configured-unverified" || runtime?.reason || setupProblem
      ? "attention"
      : fixture
        ? "ready"
        : "notInstalled";
  const reason = runtime?.reason ?? setup?.savedInvalidReason ?? (savedBlocked ? setup?.savedBlockReason : undefined);
  const version = runtime?.cliVersion && runtime.cliVersion !== "unknown" ? runtime.cliVersion : undefined;
  return {
    id: "codex",
    name: fixture ? "Codex (offline fixture)" : "Codex",
    route: fixture ? "Offline Codex protocol fixture — deterministic, no real CLI or model" : "Codex CLI",
    group: "agentCLI",
    status,
    reason,
    version,
    executable: setup?.effectiveExecutable ?? runtime?.executable ?? setup?.savedExecutable ?? null,
    runtimeState: state, savedEffect: setup?.savedEffect,
    accounts:
      state === "unconfigured" && !setup?.savedExecutable
        ? []
        : [{ id: "codex-home", title: "Default account", detail: runtime?.codexHomeId, active: true }],
  };
}

export function providerEntries(info: AppInfo, setup: CodexSetupState | null): ProviderEntry[] {
  const entries = [codexEntry(info, setup)];
  if (info.mode !== "codex" && info.providerId !== "codex") {
    entries.push({
      id: info.providerId,
      name: info.providerLabel,
      route: info.mode === "mock" ? "Offline synthetic provider" : "Synthetic stdio runtime",
      group: "offline",
      status: "ready",
      version: info.syntheticRuntime?.version,
      executable: info.syntheticRuntime?.executable ?? null,
      accounts: [{ id: `${info.providerId}-local`, title: "Default account", active: true }],
    });
  }
  return entries;
}

export function visibleProviders(
  entries: readonly ProviderEntry[],
  hidden: readonly string[] | undefined,
): ProviderEntry[] {
  const set = new Set(hidden ?? []);
  return entries.filter((e) => !set.has(e.id));
}

export function toggleHiddenProvider(hidden: readonly string[] | undefined, id: string): string[] {
  const list = hidden ?? [];
  return list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
}

export function groupProviders(
  entries: readonly ProviderEntry[],
): { group: ProviderGroupId; entries: ProviderEntry[] }[] {
  const out: { group: ProviderGroupId; entries: ProviderEntry[] }[] = [];
  for (const e of entries) {
    const g = out.find((x) => x.group === e.group);
    if (g) g.entries.push(e);
    else out.push({ group: e.group, entries: [e] });
  }
  return out;
}
