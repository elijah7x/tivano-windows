// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-19.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-25: pure Settings > Providers model. The provider registry, ordering,
// names, groups, routes, install/sign-in commands and retired-provider ids are
// translated from Tivano for macOS v3.4.0
// (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Core/Models/Provider.swift
//   Tivano/Services/Providers/ProviderRegistry.swift
//   Tivano/App/Views/Settings/SettingsView.swift
// Windows runtime detection is intentionally narrower than the macOS registry:
// providers without a Windows adapter remain visible and explain that support
// is not wired yet instead of being hidden.

import type { AppInfo, CodexSetupState } from "./types";

export type ProviderListStatus = "ready" | "attention" | "notInstalled";

export const PROVIDER_STATUS_TITLE: Record<ProviderListStatus, string> = {
  ready: "Ready",
  attention: "Needs attention",
  notInstalled: "Not installed",
};

export type ProviderGroupId = "agentCLI" | "tivanoCode" | "offline";

export const PROVIDER_GROUP_TITLE: Record<ProviderGroupId, string> = {
  agentCLI: "Agent CLIs",
  tivanoCode: "Tivano Code",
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
  runtimeState?: string | undefined;
  savedEffect?: CodexSetupState["savedEffect"] | undefined;
  accounts: ProviderAccountEntry[];
  agentName?: string | undefined;
  accountLabel?: string | undefined;
  executableName?: string | undefined;
  loginCommand?: string | undefined;
  installCommand?: string | undefined;
  installUrl?: string | undefined;
  supportsSignIn?: boolean | undefined;
  acceptsAPIKey?: boolean | undefined;
  windowsSupported: boolean;
  unsupportedReason?: string | undefined;
  signedOut?: boolean | undefined;
  checking?: boolean | undefined;
  auth?: "unknown" | "signedOut" | "signedIn" | undefined;
  authMessage?: string | undefined;
}

interface ProviderSpec {
  id: string;
  name: string;
  agentName: string;
  accountLabel: string;
  executableName: string;
  loginCommand: string;
  installCommand?: string | undefined;
  installUrl: string;
  supportsSignIn: boolean;
  acceptsAPIKey?: boolean | undefined;
}

const AGENT_PROVIDER_SPECS: readonly ProviderSpec[] = [
  {
    id: "antigravity",
    name: "Antigravity",
    agentName: "Antigravity CLI",
    accountLabel: "Google account or API key",
    executableName: "agy",
    loginCommand: "agy",
    installCommand: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
    installUrl: "https://antigravity.google/docs/cli/overview",
    supportsSignIn: true,
  },
  {
    id: "claude",
    name: "Claude Code",
    agentName: "Claude Code CLI",
    accountLabel: "Claude plan or API key",
    executableName: "claude",
    loginCommand: "claude auth login",
    installCommand: "curl -fsSL https://claude.ai/install.sh | bash",
    installUrl: "https://claude.com/product/claude-code",
    supportsSignIn: true,
  },
  {
    id: "codex",
    name: "Codex",
    agentName: "Codex CLI",
    accountLabel: "ChatGPT plan or API key",
    executableName: "codex",
    loginCommand: "codex login",
    installCommand: "curl -fsSL https://chatgpt.com/codex/install.sh | sh",
    installUrl: "https://developers.openai.com/codex/cli",
    supportsSignIn: true,
  },
  {
    id: "commandcode",
    name: "Command Code",
    agentName: "Command Code CLI",
    accountLabel: "Subscription or credits",
    executableName: "cmd",
    loginCommand: "cmd login",
    installCommand: "npm install -g command-code",
    installUrl: "https://commandcode.ai/docs/quickstart",
    supportsSignIn: true,
    acceptsAPIKey: true,
  },
  {
    id: "copilot",
    name: "Copilot",
    agentName: "Copilot CLI",
    accountLabel: "Copilot plan or API key",
    executableName: "copilot",
    loginCommand: "copilot login",
    installCommand: "npm install -g @github/copilot",
    installUrl: "https://github.com/github/copilot-cli",
    supportsSignIn: true,
  },
  {
    id: "dsh",
    name: "DeepSeek Harness",
    agentName: "dsh CLI",
    accountLabel: "API key",
    executableName: "dsh",
    loginCommand: "",
    installUrl: "https://www.deepseek.com/en/harness/",
    supportsSignIn: true,
  },
  {
    id: "devin",
    name: "Devin",
    agentName: "Devin CLI",
    accountLabel: "Devin account",
    executableName: "devin",
    loginCommand: "devin auth login",
    installCommand: "irm https://static.devin.ai/cli/setup.ps1 | iex",
    installUrl: "https://cli.devin.ai",
    supportsSignIn: true,
  },
  {
    id: "grok",
    name: "Grok Build",
    agentName: "Grok Build CLI",
    accountLabel: "Grok, Cursor or X plan, or API key",
    executableName: "grok",
    loginCommand: "grok login",
    installCommand: "irm https://x.ai/cli/unified/install.ps1 | iex",
    installUrl: "https://docs.grok.com/build/agents-window/help/getting-started/install",
    supportsSignIn: true,
  },
  {
    id: "kimi",
    name: "Kimi Code",
    agentName: "Kimi Code CLI",
    accountLabel: "Kimi membership or API key",
    executableName: "kimi",
    loginCommand: "kimi login",
    installCommand: "irm https://code.kimi.com/kimi-code/install.ps1 | iex",
    installUrl: "https://www.kimi.com/code/docs/en/kimi-code-cli/",
    supportsSignIn: true,
  },
  {
    id: "minimaxCode",
    name: "MiniMax Code",
    agentName: "MiniMax Code CLI",
    accountLabel: "Token Plan or API key",
    executableName: "mcode",
    loginCommand: "mcode login",
    installUrl: "https://code.minimax.io/docs/cli/quick-start",
    supportsSignIn: true,
  },
  {
    id: "omp",
    name: "omp",
    agentName: "omp CLI",
    accountLabel: "Set up in omp",
    executableName: "omp",
    loginCommand: "omp login",
    installUrl: "https://omp.sh",
    supportsSignIn: true,
  },
  {
    id: "opencode",
    name: "OpenCode",
    agentName: "OpenCode CLI",
    accountLabel: "Set up in OpenCode",
    executableName: "opencode",
    loginCommand: "opencode auth login",
    installCommand: "curl -fsSL https://opencode.ai/install | bash",
    installUrl: "https://opencode.ai",
    supportsSignIn: true,
  },
  {
    id: "pi",
    name: "Pi",
    agentName: "Pi CLI",
    accountLabel: "Set up in Pi",
    executableName: "pi",
    loginCommand: "pi",
    installCommand: "curl -fsSL https://pi.dev/install.sh | sh",
    installUrl: "https://pi.dev/docs/latest",
    supportsSignIn: true,
  },
  {
    id: "zcode",
    name: "ZCode",
    agentName: "ZCode CLI",
    accountLabel: "GLM Coding Plan",
    executableName: "zcode",
    loginCommand: "",
    installUrl: "https://zcode.z.ai",
    supportsSignIn: false,
  },
];

const TIVANO_CODE_SPEC = {
  id: "tivanoCode",
  name: "Tivano Code",
  agentName: "Tivano Code",
  accountLabel: "API keys",
  executableName: "",
  loginCommand: "",
  installUrl: "https://openrouter.ai/keys",
  supportsSignIn: false,
} satisfies ProviderSpec;

/** ProviderKind.alphabetical at v3.4.0: display-name order, not raw-value order. */
export const MAC_PROVIDER_IDS = [
  ...AGENT_PROVIDER_SPECS.map((p) => p.id),
  TIVANO_CODE_SPEC.id,
] as const;

/** Stored ids retired by v3.4.0 and the provider each one now means. */
export const RETIRED_PROVIDER_IDS: Record<string, string> = {
  opencodeGo: "opencode",
  cursor: "grok",
  deepseek: "tivanoCode",
  meta: "tivanoCode",
  zai: "tivanoCode",
};

function specEntry(spec: ProviderSpec, group: ProviderGroupId): ProviderEntry {
  return {
    id: spec.id,
    name: spec.name,
    route: `${spec.agentName} · ${spec.accountLabel}`,
    group,
    status: "notInstalled",
    executable: null,
    accounts: [],
    agentName: spec.agentName,
    accountLabel: spec.accountLabel,
    executableName: spec.executableName,
    loginCommand: spec.loginCommand,
    installCommand: spec.installCommand,
    installUrl: spec.installUrl,
    supportsSignIn: spec.supportsSignIn,
    acceptsAPIKey: spec.acceptsAPIKey,
    windowsSupported: false,
    unsupportedReason:
      "Tivano for Windows cannot run this provider yet. The card stays visible for macOS parity; its adapter is not wired on Windows yet.",
  };
}

function codexEntry(info: AppInfo, setup: CodexSetupState | null): ProviderEntry {
  const spec = AGENT_PROVIDER_SPECS.find((p) => p.id === "codex")!;
  const runtime = setup ? setup.runtime : (info.codex ?? null);
  const state = runtime?.state ?? (setup?.savedExecutable ? "configured-unverified" : "unconfigured");
  const fixture = runtime?.state === "fixture" || setup?.effectiveSource === "fixture";
  const savedBlocked = Boolean(setup?.savedExecutable && setup.savedEffect === "blocked");
  const savedPending = Boolean(setup?.savedExecutable && setup.savedEffect === "pending-restart");
  const setupProblem = Boolean(setup?.savedInvalidReason) || savedBlocked || savedPending;
  const signedIn = fixture || runtime?.auth === "signedIn";
  const signedOut = !fixture && runtime?.auth === "signedOut";
  const checking = Boolean(!fixture && runtime?.authChecking);
  const status: ProviderListStatus =
    state === "unsupported"
      ? "attention"
      : state === "unconfigured" && !runtime?.reason && !setupProblem
        ? "notInstalled"
        : runtime?.reason || setupProblem || signedOut || (!fixture && runtime?.auth !== "signedIn" && !checking)
          ? "attention"
          : signedIn
            ? "ready"
            : "attention";
  const reason = runtime?.reason ?? setup?.savedInvalidReason ?? (savedBlocked ? setup?.savedBlockReason : undefined);
  const version = runtime?.cliVersion && runtime.cliVersion !== "unknown" ? runtime.cliVersion : undefined;
  return {
    id: spec.id,
    name: fixture ? "Codex (offline fixture)" : spec.name,
    route: fixture
      ? "Offline Codex protocol fixture — deterministic, no real CLI or model"
      : `${spec.agentName} · ${spec.accountLabel}`,
    group: "agentCLI",
    status,
    reason,
    version,
    executable: setup?.effectiveExecutable ?? runtime?.executable ?? setup?.savedExecutable ?? null,
    runtimeState: state,
    savedEffect: setup?.savedEffect,
    accounts:
      state === "unconfigured" && !setup?.savedExecutable
        ? []
        : [
          {
            id: "codex-home",
            title: runtime?.auth === "signedIn" ? "Signed in through Codex CLI" : "Default account",
            detail: runtime?.authMessage ?? runtime?.codexHomeId,
            active: true,
          },
        ],
    agentName: spec.agentName,
    accountLabel: spec.accountLabel,
    executableName: spec.executableName,
    loginCommand: spec.loginCommand,
    installCommand: spec.installCommand,
    installUrl: spec.installUrl,
    supportsSignIn: spec.supportsSignIn,
    windowsSupported: true,
    signedOut,
    checking,
    ...(runtime?.auth ? { auth: runtime.auth } : {}),
    ...(runtime?.authMessage ? { authMessage: runtime.authMessage } : {}),
  };
}

function claudeEntry(info: AppInfo): ProviderEntry {
  const spec = AGENT_PROVIDER_SPECS.find((p) => p.id === "claude")!;
  const base = specEntry(spec, "agentCLI");
  const offered = info.providerOptions?.find((option) => option.id === "claude");
  if (!offered) return base;
  const state = offered.runtimeState ?? (offered.ready ? "real" : "unconfigured");
  return {
    ...base,
    status: state === "unconfigured"
      ? "notInstalled"
      : state === "unsupported"
        ? "attention"
        : offered.ready ? "ready" : "attention",
    ...(offered.unavailableReason ? { reason: offered.unavailableReason } : {}),
    ...(offered.version ? { version: offered.version } : {}),
    runtimeState: state,
    accounts: [],
    windowsSupported: true,
    unsupportedReason: undefined,
    checking: false,
  };
}

function copilotEntry(info: AppInfo): ProviderEntry {
  const spec = AGENT_PROVIDER_SPECS.find((p) => p.id === "copilot")!;
  const runtime = info.copilot ?? null;
  const state = runtime?.state ?? "unconfigured";
  const signedIn = runtime?.auth === "signedIn";
  const signedOut = runtime?.auth === "signedOut";
  const checking = runtime?.authChecking === true;
  const status: ProviderListStatus =
    state === "unconfigured"
      ? "notInstalled"
      : state === "unsupported" || runtime?.reason || signedOut || (!signedIn && !checking)
        ? "attention"
        : signedIn
          ? "ready"
          : "attention";
  return {
    id: spec.id,
    name: spec.name,
    route: `${spec.agentName} · ${spec.accountLabel}`,
    group: "agentCLI",
    status,
    reason: runtime?.reason,
    version: runtime?.cliVersion && runtime.cliVersion !== "unknown" ? runtime.cliVersion : undefined,
    executable: runtime?.executable ?? null,
    runtimeState: state,
    accounts:
      state === "unconfigured"
        ? []
        : [
          {
            id: "copilot-cli",
            title: signedIn ? "Signed in through Copilot CLI" : "Default account",
            detail: runtime?.authMessage,
            active: true,
          },
        ],
    agentName: spec.agentName,
    accountLabel: spec.accountLabel,
    executableName: spec.executableName,
    loginCommand: spec.loginCommand,
    installCommand: spec.installCommand,
    installUrl: spec.installUrl,
    supportsSignIn: spec.supportsSignIn,
    // The Copilot adapter is wired on Windows; an unconfigured card is
    // "Not installed" guidance, never the unsupported-provider fallback.
    windowsSupported: true,
    signedOut,
    checking,
    ...(runtime?.auth ? { auth: runtime.auth } : {}),
    ...(runtime?.authMessage ? { authMessage: runtime.authMessage } : {}),
  };
}

function acpCliEntry(info: AppInfo, id: "commandcode" | "minimaxCode" | "dsh"): ProviderEntry {
  const spec = AGENT_PROVIDER_SPECS.find((p) => p.id === id)!;
  const entry = specEntry(spec, "agentCLI");
  const option = info.providerOptions?.find((row) => row.id === id);
  if (!option) return entry;
  entry.windowsSupported = true;
  delete entry.unsupportedReason;
  entry.status = option.ready ? "ready" : "attention";
  entry.reason = option.ready
    ? undefined
    : option.unavailableReason ?? `${spec.name} is installed, but its Windows process containment is unavailable.`;
  entry.version = option.version;
  entry.runtimeState = option.runtimeState ?? (option.ready ? "real" : "unsupported");
  entry.accounts = [{ id: `${id}-cli`, title: "Default account", active: true }];
  return entry;
}

function grokEntry(info: AppInfo): ProviderEntry {
  const spec = AGENT_PROVIDER_SPECS.find((p) => p.id === "grok")!;
  const runtime = info.grok ?? null;
  const state = runtime?.state ?? "unconfigured";
  const signedIn = runtime?.auth === "signedIn";
  const signedOut = runtime?.auth === "signedOut";
  const checking = runtime?.authChecking === true;
  const status: ProviderListStatus =
    state === "unconfigured"
      ? "notInstalled"
      : state === "unsupported" || runtime?.reason || signedOut || (!signedIn && !checking)
        ? "attention"
        : signedIn
          ? "ready"
          : "attention";
  return {
    id: spec.id,
    name: spec.name,
    route: `${spec.agentName} · ${spec.accountLabel}`,
    group: "agentCLI",
    status,
    reason: runtime?.reason,
    version: runtime?.cliVersion && runtime.cliVersion !== "unknown" ? runtime.cliVersion : undefined,
    executable: runtime?.executable ?? null,
    runtimeState: state,
    accounts:
      state === "unconfigured"
        ? []
        : [
          {
            id: "grok-cli",
            title: signedIn ? "Signed in through Grok Build CLI" : "Default account",
            detail: runtime?.authMessage,
            active: true,
          },
        ],
    agentName: spec.agentName,
    accountLabel: spec.accountLabel,
    executableName: spec.executableName,
    loginCommand: spec.loginCommand,
    installCommand: spec.installCommand,
    installUrl: spec.installUrl,
    supportsSignIn: spec.supportsSignIn,
    windowsSupported: true,
    signedOut,
    checking,
    ...(runtime?.auth ? { auth: runtime.auth } : {}),
    ...(runtime?.authMessage ? { authMessage: runtime.authMessage } : {}),
  };
}

function devinEntry(info: AppInfo): ProviderEntry {
  const spec = AGENT_PROVIDER_SPECS.find((p) => p.id === "devin")!;
  const runtime = info.devin ?? null;
  const state = runtime?.state ?? "unconfigured";
  const signedIn = runtime?.auth === "signedIn";
  const signedOut = runtime?.auth === "signedOut";
  const checking = runtime?.authChecking === true;
  const status: ProviderListStatus =
    state === "unconfigured"
      ? "notInstalled"
      : state === "unsupported" || runtime?.reason || signedOut || (!signedIn && !checking)
        ? "attention"
        : signedIn
          ? "ready"
          : "attention";
  return {
    id: spec.id,
    name: spec.name,
    route: `${spec.agentName} · ${spec.accountLabel}`,
    group: "agentCLI",
    status,
    reason: runtime?.reason,
    version: runtime?.cliVersion && runtime.cliVersion !== "unknown" ? runtime.cliVersion : undefined,
    executable: runtime?.executable ?? null,
    runtimeState: state,
    accounts:
      state === "unconfigured"
        ? []
        : [
          {
            id: "devin-cli",
            title: signedIn ? "Signed in through Devin CLI" : "Default account",
            detail: runtime?.authMessage,
            active: true,
          },
        ],
    agentName: spec.agentName,
    accountLabel: spec.accountLabel,
    executableName: spec.executableName,
    loginCommand: spec.loginCommand,
    installCommand: spec.installCommand,
    installUrl: spec.installUrl,
    supportsSignIn: spec.supportsSignIn,
    windowsSupported: true,
    signedOut,
    checking,
    ...(runtime?.auth ? { auth: runtime.auth } : {}),
    ...(runtime?.authMessage ? { authMessage: runtime.authMessage } : {}),
  };
}

function kimiEntry(info: AppInfo): ProviderEntry {
  const spec = AGENT_PROVIDER_SPECS.find((p) => p.id === "kimi")!;
  const entry = specEntry(spec, "agentCLI");
  const option = info.providerOptions?.find((row) => row.id === "kimi");
  if (!option) return entry;
  entry.windowsSupported = true;
  delete entry.unsupportedReason;
  entry.status = option.ready ? "ready" : "attention";
  entry.reason = option.ready ? undefined : "Kimi Code is installed, but its Windows process containment is unavailable.";
  entry.accounts = [{ id: "kimi-cli", title: "Default account", active: true }];
  return entry;
}

function zcodeEntry(info: AppInfo): ProviderEntry {
  const spec = AGENT_PROVIDER_SPECS.find((p) => p.id === "zcode")!;
  const entry = specEntry(spec, "agentCLI");
  const option = info.providerOptions?.find((row) => row.id === "zcode");
  if (!option) return entry;
  entry.windowsSupported = true;
  delete entry.unsupportedReason;
  entry.status = option.ready && !option.unavailableReason ? "ready" : "attention";
  entry.reason = option.unavailableReason ?? (option.ready ? undefined : "ZCode needs your GLM Coding Plan key. Add it in Settings › Provider management › Z.ai.");
  entry.version = option.version;
  entry.runtimeState = option.runtimeState ?? "real";
  entry.accounts = option.ready
    ? [{ id: "zcode-zai", title: "GLM Coding Plan", active: true }]
    : [];
  return entry;
}

export function providerEntries(info: AppInfo, setup: CodexSetupState | null): ProviderEntry[] {
  const entries: ProviderEntry[] = AGENT_PROVIDER_SPECS.map((spec) =>
    spec.id === "codex"
      ? codexEntry(info, setup)
      : spec.id === "claude"
        ? claudeEntry(info)
        : spec.id === "grok"
          ? grokEntry(info)
          : spec.id === "devin"
            ? devinEntry(info)
            : spec.id === "kimi"
              ? kimiEntry(info)
              : spec.id === "copilot"
                ? copilotEntry(info)
                : spec.id === "zcode"
                  ? zcodeEntry(info)
                  : spec.id === "commandcode" || spec.id === "minimaxCode" || spec.id === "dsh"
                    ? acpCliEntry(info, spec.id)
                    : specEntry(spec, "agentCLI"),
  );
  const tivanoCode = specEntry(TIVANO_CODE_SPEC, "tivanoCode");
  const tivanoCodeOption = info.providerOptions?.find((option) => option.id === "tivanoCode");
  if (tivanoCodeOption) {
    tivanoCode.windowsSupported = true;
    delete tivanoCode.unsupportedReason;
    tivanoCode.status = tivanoCodeOption.ready ? "ready" : "attention";
    tivanoCode.reason = tivanoCodeOption.ready
      ? undefined
      : "No API key is configured. Add one in Settings › Provider management › Tivano Code.";
    tivanoCode.accounts = tivanoCodeOption.ready
      ? [{ id: "tivano-code-keys", title: "API key configured", active: true }]
      : [];
  }
  entries.push(tivanoCode);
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
      windowsSupported: true,
    });
  }
  return entries;
}

export function normalizeHiddenProviderIds(hidden: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (const stored of hidden ?? []) {
    const id = RETIRED_PROVIDER_IDS[stored] ?? stored;
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

export function visibleProviders(
  entries: readonly ProviderEntry[],
  hidden: readonly string[] | undefined,
): ProviderEntry[] {
  const set = new Set(normalizeHiddenProviderIds(hidden));
  return entries.filter((e) => !set.has(e.id));
}

export function toggleHiddenProvider(hidden: readonly string[] | undefined, id: string): string[] {
  const list = normalizeHiddenProviderIds(hidden);
  return list.includes(id) ? list.filter((x) => x !== id) : [...list, id];
}

export function groupProviders(
  entries: readonly ProviderEntry[],
): { group: ProviderGroupId; entries: ProviderEntry[] }[] {
  const order: ProviderGroupId[] = ["agentCLI", "tivanoCode", "offline"];
  const out: { group: ProviderGroupId; entries: ProviderEntry[] }[] = [];
  for (const group of order) {
    const grouped = entries.filter((e) => e.group === group);
    if (grouped.length) out.push({ group, entries: grouped });
  }
  return out;
}
