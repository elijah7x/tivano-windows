// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Copilot catalog/account/quota probes translated from Tivano for macOS
// v3.5.1:
//   Tivano/Services/Providers/CopilotSession.swift
//     (listModels, authentication/authStatus, readPlanLimits)
// A probe is a short headless SDK connection through the same controlled
// stdio boundary as a turn. It asks the CLI for account facts; Tivano never
// opens Copilot or GitHub credential files itself.

import { tmpdir } from "node:os";
import type { CodexModelOption } from "../shared/types";
import { planName, type PlanLimits, type PlanLimitWindow } from "../shared/planLimits";
import type { SpawnSpec } from "./stdioTransport";
import type { ChildCleanupResult } from "./provider";
import type { AcpJsonRpc } from "./acpProtocol";
import {
  jobHelperProbeRunner,
  probePayloadExitCode,
  stripAnsi,
  type ProbeProcessResult,
  type ProbeRunner,
} from "./codexStatusProbe";
import { JOB_HELPER_RUN_EXIT_BASE, makeJobHelperSpawnImpl } from "./providerProcessLifecycle";
import type { CopilotRuntimeConfig } from "./copilotRuntimeConfig";
import {
  connectCopilot,
  copilotAuthenticationFromResult,
  copilotModelsFromList,
  type CopilotSessionOptions,
} from "./copilotSession";

const obj = (v: unknown): Record<string, unknown> | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
const num = (v: unknown): number | undefined => typeof v === "number" && Number.isFinite(v) ? v : undefined;
const str = (v: unknown): string | undefined => typeof v === "string" ? v : undefined;
const bool = (v: unknown): boolean | undefined => typeof v === "boolean" ? v : undefined;

async function withProbe<T>(
  spec: SpawnSpec,
  options: CopilotSessionOptions,
  read: (connection: AcpJsonRpc) => Promise<T>,
): Promise<{ value: T; cleanup: ChildCleanupResult }> {
  let rpc: AcpJsonRpc | undefined;
  const linked = await connectCopilot(spec, {
    onNotification: () => {},
    onServerRequest: (id, method) => {
      rpc?.respondError(id, -32601, `Copilot probe does not answer ${method}.`);
    },
    onClosed: () => {},
    onFatal: () => {},
  }, options);
  rpc = linked.connection;
  try {
    return { value: await read(linked.connection), cleanup: await linked.transport.dispose() };
  } catch (error) {
    await linked.transport.dispose().catch(() => ({ pid: undefined, confirmed: false, exitCode: null, signal: null }));
    throw error;
  }
}

export type CopilotAuthState = "unknown" | "signedOut" | "signedIn";

export interface CopilotInstallationStatus {
  state: "notInstalled" | "unsupported" | "ready";
  executable: string | null;
  version: string;
  auth: CopilotAuthState;
  authMessage?: string;
  checkedAt: number;
  reason?: string;
}

function copilotTransportFailure(result: ProbeProcessResult): string | null {
  if (result.timedOut) return "Copilot CLI probe timed out.";
  if (result.spawnError) return result.spawnError;
  if (result.code !== null && result.code < JOB_HELPER_RUN_EXIT_BASE)
    return `job-helper --run failed before payload evidence could be trusted (exit ${result.code})`;
  return null;
}

/** Bounded `--version` evidence; no install or credential path is exposed. */
export function parseCopilotVersion(text: string): string | null {
  const clean = stripAnsi(text);
  const match = /\b(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(clean);
  return match?.[1] ?? null;
}

function copilotProbeSpec(
  config: Pick<CopilotRuntimeConfig, "executable" | "env">,
  mcpArguments: readonly string[] = [],
): SpawnSpec | null {
  if (!config.executable) return null;
  return {
    executable: config.executable,
    args: [
      "--headless",
      "--stdio",
      "--no-auto-update",
      "--log-level",
      "error",
      ...mcpArguments,
    ],
    cwd: tmpdir(),
    env: config.env,
  };
}

function defaultCopilotProbeSessionOptions(config: CopilotRuntimeConfig): CopilotSessionOptions {
  const cap = config.treeCapability;
  return cap.supported && cap.helperPath
    ? { spawnImpl: makeJobHelperSpawnImpl(cap.helperPath) }
    : {};
}

/** Frozen ProviderRegistry.refresh(.copilot): version evidence first, then
 *  CopilotSession.authentication over one short SDK connection. A version
 *  transport failure makes installation support unknown/unsupported; an auth
 *  failure only leaves auth unknown because signed-out must come from the
 *  CLI's explicit missing/null authInfo result. */
export async function probeCopilotInstallation(
  config: CopilotRuntimeConfig,
  runner: ProbeRunner = jobHelperProbeRunner(config),
  probe: { sessionOptions?: CopilotSessionOptions; mcpArguments?: string[]; spawnSpec?: SpawnSpec } = {},
): Promise<CopilotInstallationStatus> {
  const checkedAt = Date.now();
  if (config.mode !== "real" || !config.executable) {
    return {
      state: "notInstalled",
      executable: null,
      version: "unknown",
      auth: "unknown",
      checkedAt,
      ...(config.realUnavailableReason ? { reason: config.realUnavailableReason } : {}),
    };
  }
  if (!config.treeCapability.supported) {
    return {
      state: "unsupported",
      executable: config.executable,
      version: "unknown",
      auth: "unknown",
      checkedAt,
      ...((config.realUnavailableReason ?? config.treeCapability.reason)
        ? { reason: (config.realUnavailableReason ?? config.treeCapability.reason)! }
        : {}),
    };
  }
  if (config.treeCapability.runCapable !== true) {
    return {
      state: "unsupported",
      executable: config.executable,
      version: "unknown",
      auth: "unknown",
      checkedAt,
      reason: "PROCESS_TREE_UNSUPPORTED: attested job-helper does not advertise --run probes",
    };
  }

  const versionResult = await runner(config.executable, ["--version"], config.env, 20_000);
  const versionTransport = copilotTransportFailure(versionResult);
  const versionPayloadCode = probePayloadExitCode(versionResult.code);
  const version = !versionTransport && versionPayloadCode === 0
    ? parseCopilotVersion(versionResult.stdout + versionResult.stderr)
    : null;
  const versionProblem = versionTransport ?? (version ? null : "Copilot CLI version could not be read.");
  let auth: CopilotAuthState = "unknown";
  let authMessage: string | undefined;
  if (version) {
    const spec = probe.spawnSpec ?? copilotProbeSpec(config, probe.mcpArguments ?? []);
    if (spec) {
      const status = await probeCopilotAuthentication(spec, probe.sessionOptions ?? defaultCopilotProbeSessionOptions(config));
      auth = status.auth;
      authMessage = status.message;
    }
  } else {
    authMessage = versionProblem ?? "Copilot CLI version could not be read.";
  }
  return {
    state: versionProblem ? "unsupported" : "ready",
    executable: config.executable,
    version: version ?? "unknown",
    auth,
    ...(authMessage ? { authMessage } : {}),
    checkedAt,
    ...(versionProblem ? { reason: versionProblem } : {}),
  };
}

/** Frozen CopilotSession.listModels. */
export async function probeCopilotModels(
  spec: SpawnSpec,
  options: CopilotSessionOptions = {},
): Promise<{ models: CodexModelOption[]; cleanup: ChildCleanupResult }> {
  const result = await withProbe(spec, options, async (connection) =>
    copilotModelsFromList(await connection.request("models.list", {}, { timeoutMs: 45_000 })));
  return { models: result.value, cleanup: result.cleanup };
}

/** Frozen CopilotSession.authentication. Transport failure is unknown; the
 *  CLI's missing/null authInfo is signed-out evidence. */
export async function probeCopilotAuthentication(
  spec: SpawnSpec,
  options: CopilotSessionOptions = {},
): Promise<{ auth: "unknown" | "signedOut" | "signedIn"; message?: string; cleanup: ChildCleanupResult }> {
  try {
    const result = await withProbe(spec, options, async (connection) =>
      copilotAuthenticationFromResult(await connection.request("account.getCurrentAuth", {}, { timeoutMs: 45_000 })));
    return { ...result.value, cleanup: result.cleanup };
  } catch (error) {
    return {
      auth: "unknown",
      cleanup: { pid: undefined, confirmed: false, exitCode: null, signal: null },
      ...(error instanceof Error && error.message ? { message: error.message } : {}),
    };
  }
}

function parseResetDate(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const time = Date.parse(text.length === 10 ? `${text}T00:00:00Z` : text);
  return Number.isFinite(time) ? time : undefined;
}

/** Frozen readPlanLimits quotaSnapshots translation. `percent` remains the
 *  consumed percentage used by every Tivano display path. */
export function copilotPlanLimitsFromQuota(quotaResult: unknown, authResult?: unknown): PlanLimits | null {
  const quota = obj(quotaResult);
  const snapshots = obj(quota?.quotaSnapshots) ?? {};
  const titles: Array<[string, string]> = [
    ["premium_interactions", "Premium requests"],
    ["chat", "Chat messages"],
    ["completions", "Code completions"],
  ];
  const windows: PlanLimitWindow[] = [];
  for (const [key, title] of titles) {
    const snapshot = obj(snapshots[key]);
    if (!snapshot || bool(snapshot.isUnlimitedEntitlement) === true) continue;
    const entitlement = num(snapshot.entitlementRequests);
    if (entitlement === undefined || entitlement <= 0) continue;
    const remaining = num(snapshot.remainingPercentage);
    const usedRequests = num(snapshot.usedRequests) ?? 0;
    const percent = remaining !== undefined
      ? Math.max(0, Math.min(100, 100 - remaining))
      : Math.min(100, usedRequests / entitlement * 100);
    const resetsAt = parseResetDate(str(snapshot.resetDate));
    windows.push({
      id: key,
      title,
      percent,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
      kind: "quota",
    });
  }
  if (!windows.length) return null;
  const plan = str(obj(obj(obj(authResult)?.authInfo)?.copilotUser)?.copilot_plan);
  const translated = planName(plan);
  return {
    ...(translated ? { planName: `Copilot ${translated}` } : {}),
    windows,
  };
}

/** Frozen CopilotSession.readPlanLimits: quota and auth are read over one
 *  short probe connection; no window means null rather than a fabricated card. */
export async function probeCopilotPlanLimits(
  spec: SpawnSpec,
  options: CopilotSessionOptions = {},
): Promise<{ limits: PlanLimits | null; cleanup: ChildCleanupResult }> {
  const result = await withProbe(spec, options, async (connection) => {
    const quota = await connection.request("account.getQuota", {}, { timeoutMs: 45_000 });
    let auth: unknown;
    try {
      auth = await connection.request("account.getCurrentAuth", {}, { timeoutMs: 45_000 });
    } catch {
      auth = undefined;
    }
    return copilotPlanLimitsFromQuota(quota, auth);
  });
  return { limits: result.value, cleanup: result.cleanup };
}
