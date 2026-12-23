// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// MiniMax Code ACP quirks ported from Tivano for macOS v3.4.0
// (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Services/Providers/ACPSession+MiniMax.swift

import { mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined;
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

export const MINIMAX_INVALID_ACP_RESULT = "MiniMax Code returned an invalid ACP result.";
export const MINIMAX_MISSING_PERMISSION =
  "MiniMax Code did not advertise the requested permission mode. No prompt was sent.";
export const MINIMAX_UNCONFIRMED_PERMISSION =
  "MiniMax Code did not confirm the requested permission mode. No prompt was sent.";
export const MINIMAX_MISSING_MODEL =
  "MiniMax Code did not advertise the requested model. Refresh its models and choose one again.";
export const MINIMAX_MISSING_EFFORT = "MiniMax Code did not advertise the requested reasoning effort.";
export const MINIMAX_MISSING_MODE = "MiniMax Code did not advertise the requested interaction mode.";
export const MINIMAX_EMPTY_VARIANT_REJECTION =
  "This MiniMax Code version rejected the model variant. Choose a thinking variant, or update MiniMax Code.";
export const MINIMAX_AUTHENTICATION_REQUIRED =
  "MiniMax Code requires authentication for its selected route. Check the MiniMax Code authentication status in Settings.";
export const MINIMAX_CLOSE_MESSAGE =
  "MiniMax Code exited before completing the operation. Check the CLI diagnostics for details.";

export interface MiniMaxAcpState {
  agentVersion?: string | undefined;
  permissionConfigID?: string | undefined;
  permissionValues: Set<string>;
  permissionIsProcessScoped: boolean;
  currentPermission?: string | undefined;
  effortValues: Set<string>;
  hasEmptyVariantBug: boolean;
  modelConfigID?: string | undefined;
  appliesPermission: boolean;
  permissionGuarded: boolean;
  checkedLegacyPermissionRestore: boolean;
  restorePromise?: Promise<void> | undefined;
}

export function makeMiniMaxAcpState(): MiniMaxAcpState {
  return {
    permissionValues: new Set(),
    permissionIsProcessScoped: false,
    effortValues: new Set(),
    hasEmptyVariantBug: false,
    appliesPermission: false,
    permissionGuarded: false,
    checkedLegacyPermissionRestore: false,
  };
}

/** Numeric `major.minor.patch` prefix comparison; suffixes `-pre` and `+build`
 *  are ignored exactly as in the frozen Swift helper. */
export function miniMaxVersionAtLeast(version: string | undefined, major: number, minor: number, patch: number): boolean {
  const trimmedVersion = version?.trim();
  if (!trimmedVersion) return false;
  const parts = trimmedVersion.split(".");
  if (parts.length < 3 || !/^\d+$/.test(parts[0]!) || !/^\d+$/.test(parts[1]!)) return false;
  const patchMatch = /^(\d+)([-+].*)?$/.exec(parts[2]!);
  if (!patchMatch) return false;
  const parsed = [Number(parts[0]), Number(parts[1]), Number(patchMatch[1])];
  const wanted = [major, minor, patch];
  for (let index = 0; index < 3; index++) {
    if (parsed[index]! > wanted[index]!) return true;
    if (parsed[index]! < wanted[index]!) return false;
  }
  return true;
}

/** Frozen probeTokenPlanModelVariants parsing. `mcode provider list --json`
 *  emits one JSON snapshot; the upstream workaround is enabled solely by its
 *  top-level `minimaxModelSource` marker. */
export function miniMaxTokenPlanSnapshot(stdout: string): boolean {
  try {
    return str(obj(JSON.parse(stdout))?.minimaxModelSource) === "token_plan";
  } catch {
    return false;
  }
}

export function validateMiniMaxHandshake(initialized: unknown, state: MiniMaxAcpState): void {
  const root = obj(initialized);
  if (!root || root.protocolVersion !== 1 || str(obj(root.agentInfo)?.name) !== "minimax-code")
    throw new Error("MiniMax Code returned an unsupported ACP handshake.");
  state.agentVersion = str(obj(root.agentInfo)?.version);
  state.hasEmptyVariantBug = false;
}

export function resetMiniMaxConfigOptions(state: MiniMaxAcpState): void {
  state.permissionConfigID = undefined;
  state.modelConfigID = undefined;
  state.permissionValues = new Set();
  state.permissionIsProcessScoped = false;
  state.currentPermission = undefined;
  state.effortValues = new Set();
}

export function shouldSkipMiniMaxConfigOption(option: unknown): boolean {
  return str(obj(option)?.type) !== "select";
}

export function applyMiniMaxPermissionOption(
  state: MiniMaxAcpState,
  option: unknown,
  id: string,
  values: unknown[],
  current: string | undefined,
): boolean {
  if (id !== "permissionMode") return false;
  state.permissionConfigID = id;
  state.permissionValues = new Set(values.flatMap((value) => str(obj(value)?.value) ?? []));
  state.permissionIsProcessScoped = str(obj(obj(option)?._meta)?.["minimax-code/scope"]) === "process";
  state.currentPermission = current;
  return true;
}

export function shouldSkipMiniMaxModelOption(state: MiniMaxAcpState, rawID: string, currentModel: string | undefined): boolean {
  return state.hasEmptyVariantBug && rawID.endsWith(":v:") && rawID !== currentModel;
}

export function applyMiniMaxEffortOption(
  state: MiniMaxAcpState,
  scale: string[],
  current: string | undefined,
): string[] {
  if (!scale.length) return [];
  state.effortValues = new Set(scale);
  return scale;
}

export function miniMaxPermissionMode(runtimeMode: string): string {
  if (runtimeMode === "auto") return "auto";
  if (runtimeMode === "fullAccess") return "bypassPermissions";
  return "default";
}

export function validateMiniMaxModelSelection(state: MiniMaxAcpState, modelConfigID: string | undefined, models: readonly { id: string }[], model: string, currentModel: string | undefined): void {
  if (state.hasEmptyVariantBug && model.endsWith(":v:") && model !== currentModel)
    throw new Error(MINIMAX_EMPTY_VARIANT_REJECTION);
  if (!modelConfigID || !models.some((row) => row.id === model)) throw new Error(MINIMAX_MISSING_MODEL);
}

export function validateMiniMaxEffortSelection(state: MiniMaxAcpState, effortConfigID: string | undefined, effort: string | undefined): void {
  if (!effort) return;
  if (!effortConfigID || !state.effortValues.has(effort)) throw new Error(MINIMAX_MISSING_EFFORT);
}

export function validateMiniMaxModeSelection(availableModeIDs: ReadonlySet<string>, wantedMode: string | undefined): void {
  if (!wantedMode || !availableModeIDs.has(wantedMode)) throw new Error(MINIMAX_MISSING_MODE);
}

export function validateMiniMaxConfigResult(result: unknown): void {
  if (!Array.isArray(obj(result)?.configOptions)) throw new Error(MINIMAX_INVALID_ACP_RESULT);
}

export function confirmMiniMaxExactValue(actual: string | undefined, expected: string): void {
  if (actual !== expected) throw new Error(MINIMAX_INVALID_ACP_RESULT);
}

/** mcode wraps arbitrary exceptions in error.data.details. That text is not
 *  user-safe evidence; classify only the known stable causes into fixed text. */
export function miniMaxFailure(error: { message: string; code?: number; data?: unknown; localCloseKind?: string; exitStatus?: number | null }, operation: string): string {
  if (error.localCloseKind) {
    if (error.localCloseKind === "invalidJSON" || error.localCloseKind === "invalidEnvelope")
      return `MiniMax Code wrote unexpected output on its ACP stream during ${operation}. Check for shell startup output or update MiniMax Code.`;
    if (error.localCloseKind === "outputBacklog")
      return `MiniMax Code exceeded the ACP output buffer during ${operation}.`;
    if (error.localCloseKind === "exited" && typeof error.exitStatus === "number" && error.exitStatus !== 0)
      return `MiniMax Code exited unexpectedly during ${operation} (exit status ${error.exitStatus}). Check the CLI diagnostics for details.`;
    return `MiniMax Code exited before completing ${operation}. Check the CLI diagnostics for details.`;
  }
  const data = obj(error.data);
  const evidence = [
    error.message,
    str(data?.details),
    str(data?.message),
    str(data?.code),
  ].filter((value): value is string => !!value).join("\n").toLowerCase();
  let reason: string;
  if (error.code === -32000 && /authentication required/i.test(error.message)) reason = MINIMAX_AUTHENTICATION_REQUIRED;
  else if (evidence.includes("auth.login_required")) reason = MINIMAX_AUTHENTICATION_REQUIRED;
  else if (str(data?.details) === "Invalid model reasoning") reason = MINIMAX_EMPTY_VARIANT_REJECTION;
  else if (["econnrefused", "enotfound", "fetch failed", "etimedout"].some((mark) => evidence.includes(mark)))
    reason = "MiniMax Code could not reach its service. Check the CLI network and proxy settings.";
  else
    reason = "MiniMax Code could not complete this operation. This error does not establish that you are signed out. Check the CLI diagnostics for details.";
  return `MiniMax Code failed during ${operation} (ACP ${error.code ?? -1}). ${reason}`;
}

/** Frozen emitMiniMaxTokenSpend: MiniMax reports per-turn input, output and
 *  thought tokens; `cachedReadTokens` is retained as cached input evidence but
 *  is not part of the fallback total. */
export function miniMaxTokenSpend(usage: unknown): {
  totalTokens: number;
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  cachedInputTokens?: number | undefined;
} | undefined {
  const root = obj(usage);
  if (!root) return undefined;
  const integer = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : undefined;
  const inputTokens = integer(root.inputTokens);
  const outputTokens = integer(root.outputTokens);
  const thoughtTokens = integer(root.thoughtTokens);
  const cachedInputTokens = integer(root.cachedReadTokens);
  const reportedTotal = integer(root.totalTokens) ?? 0;
  const totalTokens = reportedTotal > 0
    ? reportedTotal
    : (inputTokens ?? 0) + (outputTokens ?? 0) + (thoughtTokens ?? 0);
  if (totalTokens <= 0) return undefined;
  return {
    totalTokens,
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
  };
}

/** MiniMax carries tool.output directly in rawOutput; unlike structured ACP
 *  stdout dictionaries, a scalar or object rawOutput is itself the output. */
export function miniMaxRawToolOutput(raw: unknown): string | undefined {
  if (typeof raw === "string") return raw;
  if (raw === undefined || raw === null) return undefined;
  try {
    return JSON.stringify(raw);
  } catch {
    return undefined;
  }
}

/** Windows counterpart of MiniMaxPermissionGuard. The original mode is kept in
 *  a tiny product-owned JSON record so a crashed process still owes restoration;
 *  no CLI configuration or credential content is ever read. */
export class MiniMaxPermissionGuard {
  private static live = new Set<object>();
  private static memoryOriginal: string | undefined;

  static recordedOriginal(stateDirectory?: string): string | undefined {
    if (!stateDirectory) return this.memoryOriginal;
    try {
      const parsed = JSON.parse(readFileSync(this.file(stateDirectory), "utf8")) as unknown;
      return str(obj(parsed)?.originalPermissionMode);
    } catch {
      return undefined;
    }
  }

  static begin(session: object, reported: string | undefined, stateDirectory?: string): void {
    if (!this.recordedOriginal(stateDirectory) && reported) this.writeOriginal(reported, stateDirectory);
    this.live.add(session);
  }

  static end(session: object, stateDirectory?: string): string | undefined {
    this.live.delete(session);
    return this.live.size === 0 ? this.recordedOriginal(stateDirectory) : undefined;
  }

  static clear(stateDirectory?: string): void {
    this.memoryOriginal = undefined;
    if (!stateDirectory) return;
    try { rmSync(this.file(stateDirectory), { force: true }); } catch {}
  }

  private static writeOriginal(value: string, stateDirectory?: string): void {
    if (!stateDirectory) {
      this.memoryOriginal ??= value;
      return;
    }
    try {
      mkdirSync(stateDirectory, { recursive: true });
      writeFileSync(this.file(stateDirectory), `${JSON.stringify({ originalPermissionMode: value })}\n`, "utf8");
    } catch {
      this.memoryOriginal ??= value;
    }
  }

  private static file(stateDirectory: string): string {
    return join(stateDirectory, "minimax-permission-guard.json");
  }
}
