// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// ACP capability flags and launch spacing ported from Tivano for macOS v3.4.0
// (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Services/Providers/ACPCapabilities.swift
//   Tivano/Services/Providers/ACPSession+CommandCode.swift (mode/version constants)

import type { InteractionMode, ProviderKind, RuntimeMode } from "../shared/types";

/** Maps Tivano's runtime and interaction modes onto an ACP agent's session mode IDs. */
export interface AcpSessionModeMap {
  plan: string;
  supervised: string;
  autoAcceptEdits: string;
  autoAcceptEditsWithoutShell: string;
  auto: string;
  fullAccess: string;
  missingModeMessage: string;
}

export function acpSessionModeID(
  map: AcpSessionModeMap,
  runtimeMode: RuntimeMode,
  interaction: InteractionMode,
  deniesShell: boolean,
): string {
  if (interaction === "plan") return map.plan;
  switch (runtimeMode) {
    case "supervised": return map.supervised;
    case "autoAcceptEdits": return deniesShell ? map.autoAcceptEditsWithoutShell : map.autoAcceptEdits;
    case "auto": return map.auto;
    case "fullAccess": return map.fullAccess;
  }
}

/** Minimum `major.minor.patch` CLI version required for a provider's ACP subcommand. */
export interface AcpMinimumVersion {
  major: number;
  minor: number;
  patch: number;
  message: string;
}

/** Per-provider ACP protocol capabilities and quirks shared across providers. */
export interface AcpCapabilities {
  usesParameterizedModels: boolean;
  usesStrictJSONRPC: boolean;
  suppressesAutoAuthenticate: boolean;
  resumesViaSessionResume: boolean;
  prefersSessionResume: boolean;
  usesExactModelIDs: boolean;
  usesSessionModes: boolean;
  supportsFormElicitation: boolean;
  requiresAdvertisedImages: boolean;
  rejectsFinalReport: boolean;
  sessionModeMap?: AcpSessionModeMap;
  autoApprovesReadOnlyShell: boolean;
  reportsTurnUsage: boolean;
  emitsUsageLimitErrors: boolean;
  minimumVersion?: AcpMinimumVersion;
  unauthenticatedMessage?: string;
  lostSessionErrorCode?: string;
  declinedFormElicitationMessage: string;
  launchSpacingMs: number;
}

function capabilities(init: Partial<AcpCapabilities> = {}): AcpCapabilities {
  return {
    usesParameterizedModels: false,
    usesStrictJSONRPC: false,
    suppressesAutoAuthenticate: false,
    resumesViaSessionResume: false,
    prefersSessionResume: false,
    usesExactModelIDs: false,
    usesSessionModes: true,
    supportsFormElicitation: false,
    requiresAdvertisedImages: false,
    rejectsFinalReport: false,
    autoApprovesReadOnlyShell: false,
    reportsTurnUsage: false,
    emitsUsageLimitErrors: false,
    declinedFormElicitationMessage:
      "Kimi Code asked a question in a form Tivano cannot display. The request was declined.",
    launchSpacingMs: 0,
    ...init,
  };
}

export const COMMAND_CODE_ACP_MODE_MAP: AcpSessionModeMap = {
  plan: "plan",
  supervised: "default",
  autoAcceptEdits: "auto-accept",
  autoAcceptEditsWithoutShell: "default",
  auto: "auto-accept",
  fullAccess: "bypass",
  missingModeMessage:
    "Command Code did not advertise the requested permission mode. No prompt was sent.",
};

export const COMMAND_CODE_ACP_MINIMUM_VERSION: AcpMinimumVersion = {
  major: 1,
  minor: 74,
  patch: 0,
  message: "Command Code needs cmd 1.74.0 or later for Tivano chats. Update Command Code and try again.",
};

export const COMMAND_CODE_ACP_UNAUTHENTICATED_MESSAGE =
  "Command Code is not signed in. Run `cmd login` in Terminal, or add a Studio API key in Settings › Provider management › Command Code.";

/** ProviderKind.acpCapabilities at v3.4.0. */
export function acpCapabilitiesFor(provider: ProviderKind): AcpCapabilities {
  switch (provider) {
    case "opencode":
      // OpenCode uses a local SQLite store that can fail with
      // "database is locked" when simultaneous starts race it.
      return capabilities({ launchSpacingMs: 1500 });
    case "grok":
      return capabilities({
        suppressesAutoAuthenticate: true,
        requiresAdvertisedImages: true,
        lostSessionErrorCode: "FS_NOT_FOUND",
      });
    case "dsh":
      return capabilities({
        resumesViaSessionResume: true,
        usesExactModelIDs: true,
        usesSessionModes: false,
      });
    case "antigravity":
      return capabilities({
        resumesViaSessionResume: true,
        supportsFormElicitation: true,
        declinedFormElicitationMessage:
          "Antigravity asked a question in a form Tivano cannot display. The request was declined.",
      });
    case "kimi":
      return capabilities({
        supportsFormElicitation: true,
        declinedFormElicitationMessage:
          "Kimi Code asked a question in a form Tivano cannot display. The request was declined.",
      });
    case "minimaxCode":
      return capabilities({
        usesStrictJSONRPC: true,
        prefersSessionResume: true,
        usesExactModelIDs: true,
        supportsFormElicitation: true,
        requiresAdvertisedImages: true,
        rejectsFinalReport: true,
        declinedFormElicitationMessage:
          "MiniMax Code asked a question in a form Tivano cannot display. The request was declined.",
      });
    case "commandcode":
      return capabilities({
        prefersSessionResume: true,
        usesExactModelIDs: true,
        requiresAdvertisedImages: true,
        rejectsFinalReport: true,
        sessionModeMap: COMMAND_CODE_ACP_MODE_MAP,
        autoApprovesReadOnlyShell: true,
        reportsTurnUsage: true,
        emitsUsageLimitErrors: true,
        minimumVersion: COMMAND_CODE_ACP_MINIMUM_VERSION,
        unauthenticatedMessage: COMMAND_CODE_ACP_UNAUTHENTICATED_MESSAGE,
      });
    default:
      return capabilities();
  }
}

/**
 * Spaces out starts of ACP agent processes that share a local store. A lone
 * start never waits; a batch starts one every spacing interval. The Swift
 * implementation is an actor with a monotonically advancing next slot; this
 * promise chain is the same serialization boundary in TypeScript.
 */
class AcpLaunchGate {
  private nextSlot = 0;
  private chain: Promise<void> = Promise.resolve();
  constructor(private readonly spacingMs: number) {}

  wait(): Promise<void> {
    const run = this.chain.then(async () => {
      const now = Date.now();
      const slot = Math.max(now, this.nextSlot);
      this.nextSlot = slot + this.spacingMs;
      const delay = slot - now;
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    });
    this.chain = run.catch(() => {});
    return run;
  }
}

const launchGates = new Map<ProviderKind, AcpLaunchGate>();

export async function waitForAcpLaunchGate(provider: ProviderKind, overrideSpacingMs?: number): Promise<void> {
  const spacingMs = overrideSpacingMs ?? acpCapabilitiesFor(provider).launchSpacingMs;
  if (spacingMs <= 0) return;
  let gate = launchGates.get(provider);
  if (!gate) {
    gate = new AcpLaunchGate(spacingMs);
    launchGates.set(provider, gate);
  }
  await gate.wait();
}

export function resetAcpLaunchGatesForTesting(): void {
  launchGates.clear();
}
