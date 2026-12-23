// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Shared Agent Client Protocol session ported from Tivano for macOS v3.4.0
// (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Services/Providers/ACPSession.swift
//   Tivano/Core/Support/JSONRPC.swift (SessionEventQueue)
//   Tivano/Services/Providers/ACPQuestionForm.swift
// Vendor differences enter through ACPCapabilities or acpVendors.ts; this
// shared state machine carries no provider-specific branches.

import { spawn } from "node:child_process";
import { isAbsolute, relative, resolve } from "node:path";
import type {
  CodexModelOption,
  CodexQuestion,
  InteractionMode,
  ProviderKind,
  RuntimeMode,
  TodoStep,
  ToolKind,
} from "../shared/types";
import {
  acpCapabilitiesFor,
  acpSessionModeID,
  waitForAcpLaunchGate,
  type AcpCapabilities,
} from "./acpCapabilities";
import { parseAcpQuestionForm, acpQuestionFormResponse, type AcpQuestionForm } from "./acpQuestionForm";
import {
  KimiAcpBridge,
  isKimiPermissionPlan,
  isKimiPermissionQuestion,
  kimiLoginRequiredMessage,
  makeKimiPermissionQuestion,
  resolveKimiWantedMode,
} from "./acpKimi";
import {
  commandCodeUsageLimitFailure,
  isCommandCodeUnauthenticated,
  isUnsupportedCommandCodeAcpSubcommand,
  lastTextLines,
  parseCommandCodeAgentVersion,
} from "./acpCommandCode";
import {
  dshBashExitCode,
  dshFailure,
  dshModelsFromConfig,
  dshPermissionMode,
  flattenDshModelRows,
  dshUserProfilePatch,
  isDshBridgeDisposed,
  prepareDshReportGuardPatch,
  resolveDshModelID,
} from "./acpDeepSeek";
import {
  MiniMaxPermissionGuard,
  applyMiniMaxEffortOption,
  applyMiniMaxPermissionOption,
  confirmMiniMaxExactValue,
  makeMiniMaxAcpState,
  miniMaxFailure,
  miniMaxPermissionMode,
  miniMaxRawToolOutput,
  miniMaxTokenPlanSnapshot,
  miniMaxTokenSpend,
  miniMaxVersionAtLeast,
  resetMiniMaxConfigOptions,
  shouldSkipMiniMaxConfigOption,
  shouldSkipMiniMaxModelOption,
  validateMiniMaxConfigResult,
  validateMiniMaxEffortSelection,
  validateMiniMaxHandshake,
  validateMiniMaxModeSelection,
  validateMiniMaxModelSelection,
  MINIMAX_CLOSE_MESSAGE,
  MINIMAX_EMPTY_VARIANT_REJECTION,
  MINIMAX_INVALID_ACP_RESULT,
  MINIMAX_UNCONFIRMED_PERMISSION,
  MINIMAX_MISSING_PERMISSION,
} from "./acpMiniMax";
import { acpModelProviderID, collapseAcpModelVariants, namesAcpModelVariants, orderedAcpEfforts } from "./acpModelFamilies";
import { ANTIGRAVITY_SEED, collapseAntigravityModels, normalizeAntigravityModel } from "./antigravitySupport";
import {
  AcpJsonRpc,
  AcpRpcError,
  acpRpcIdKey,
  acpWireCodec,
  type AcpRpcId,
  type AcpWireMessage,
} from "./acpProtocol";
import { acpLaunchArguments, acpProviderAgentName, acpProviderDisplayName, shellReadOnlyApprovalAllows } from "./acpVendors";
import {
  DEFAULT_TRANSPORT_LIMITS,
  StdioTransport,
  type SpawnImpl,
  type SpawnSpec,
  type TransportLimits,
} from "./stdioTransport";
import type { ChildCleanupResult } from "./provider";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined;
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const int = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isInteger(v) ? v : undefined;
const bool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);
const trimmed = (v: unknown): string | undefined => {
  const s = str(v)?.trim();
  return s ? s : undefined;
};

export class AcpSessionError extends Error {
  constructor(message: string, readonly code = "ACP_SESSION_FAILED") {
    super(message);
    this.name = "AcpSessionError";
  }
}
export class AcpSessionLostError extends Error {
  constructor(readonly underlying: AcpRpcError) {
    super(underlying.message);
    this.name = "AcpSessionLostError";
  }
}

export interface AcpPromptImage {
  mimeType: string;
  /** Base64 image bytes, already loaded by the caller. */
  data: string;
}

export interface AcpTurnInput {
  text: string;
  images?: readonly AcpPromptImage[];
  model?: string;
  effort?: string;
  fastMode?: boolean;
  runtimeMode: RuntimeMode;
  interactionMode: InteractionMode;
  isFinalReport?: boolean;
}

export interface AcpSessionConfiguration {
  provider: ProviderKind;
  executable: string;
  workingDirectory: string;
  environment: Record<string, string>;
  resumeID?: string;
  model?: string;
  effort?: string;
  fastMode?: boolean;
  /** Frozen ProviderSession.modelCatalog: the provider registry's last known
   *  variant families, seeded before the agent's own session catalog arrives. */
  modelCatalog?: CodexModelOption[];
  runtimeMode: RuntimeMode;
  interactionMode: InteractionMode;
  deniesShell?: boolean;
  additionalDirectories?: string[];
  mcpServers?: unknown[];
  clientVersion?: string;
  launchSpacingMs?: number;
  /** Product-owned state root used only for Tivano's own vendor guard records;
   *  provider configuration and credentials remain inside the provider CLI. */
  stateDirectory?: string;
  /** Frozen ProviderSession.dshFinalReport: this session exists only for a guarded final report. */
  dshFinalReport?: boolean;
}

export interface AcpApprovalOption {
  id: string;
  title: string;
  role: "approve" | "approveAlways" | "decline";
}
export interface AcpApprovalEvent {
  id: string;
  kind: "command" | "fileChange" | "tool" | "plan";
  title: string;
  detail?: string;
  reason?: string;
  options: AcpApprovalOption[];
  toolItemID?: string;
}
export interface AcpToolCall {
  kind: ToolKind;
  title: string;
  detail?: string;
  edits?: { path: string; old: string; new: string }[];
  status?: "running" | "completed" | "failed";
}
export interface AcpToolUpdate {
  kind?: ToolKind;
  title?: string;
  detail?: string;
  edits?: { path: string; old: string; new: string }[];
  status?: "running" | "completed" | "failed" | "declined";
  output?: string;
  exitCode?: number;
  images?: unknown[];
}
export type AcpSessionEvent =
  | { type: "turnStarted"; providerTurnID?: string | undefined }
  | { type: "messageDelta"; id: string; text: string }
  | { type: "reasoningDelta"; id: string; text: string }
  | { type: "toolStarted"; id: string; call: AcpToolCall }
  | { type: "toolUpdated"; id: string; update: AcpToolUpdate }
  | { type: "todos"; steps: TodoStep[] }
  | { type: "commands"; commands: { name: string; detail: string }[] }
  | { type: "approval"; request: AcpApprovalEvent }
  | { type: "question"; request: { id: string; questions: CodexQuestion[] } }
  | { type: "requestResolved"; id: string }
  | { type: "models"; models: CodexModelOption[]; current?: string | undefined }
  | { type: "modeChanged"; interaction: InteractionMode }
  | { type: "title"; title: string }
  | { type: "usage"; usedTokens: number; windowTokens: number }
  | { type: "tokenSpend"; totalTokens: number; inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; model?: string }
  | { type: "usageLimit"; resetsAt?: number | undefined }
  | { type: "notice"; level: "info" | "warning" | "error"; message: string }
  | { type: "backgroundTasks"; descriptions: string[] }
  | { type: "turnCompleted"; status: "completed" | "failed" | "interrupted"; error?: string }
  | { type: "exited"; error?: string };

/** Serializes incoming protocol operations in arrival order. */
class SessionEventQueue {
  private tail: Promise<void> = Promise.resolve();
  private cancelled = false;
  enqueue(operation: () => void | Promise<void>): void {
    if (this.cancelled) return;
    this.tail = this.tail.then(operation).catch(() => {});
  }
  async drainCurrent(): Promise<void> {
    await this.tail;
  }
  cancel(): void {
    this.cancelled = true;
  }
}

function baseModelID(id: string): string {
  const bracket = id.indexOf("[");
  return bracket < 0 ? id : id.slice(0, bracket);
}
function sameModel(lhs: string | undefined, rhs: string | undefined): boolean {
  return !!lhs && !!rhs && baseModelID(lhs) === baseModelID(rhs);
}
function flattenValues(values: unknown[]): Json[] {
  return values.flatMap((value) => {
    const nested = obj(value)?.options;
    return Array.isArray(nested) ? flattenValues(nested) : [value as Json];
  }).filter((value): value is Json => !!obj(value));
}
function boolValue(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  const s = str(value)?.toLowerCase();
  return s === "true" ? true : s === "false" ? false : undefined;
}
/** Todo items across provider shapes. Unknown statuses stay pending. */
export function parseAcpTodoItems(value: unknown): TodoStep[] {
  return arr(value).flatMap((item) => {
    const row = obj(item);
    const text =
      (typeof item === "string" ? item : undefined) ??
      trimmed(row?.content) ?? trimmed(row?.text) ?? trimmed(row?.step) ??
      trimmed(row?.title) ?? trimmed(row?.task) ?? trimmed(row?.description);
    if (!text) return [];
    const rawStatus = str(row?.status)?.toLowerCase();
    const status =
      rawStatus === "completed" || rawStatus === "complete" || rawStatus === "done"
        ? "done"
        : rawStatus === "in_progress" || rawStatus === "inprogress" || rawStatus === "in-progress" || rawStatus === "active"
          ? "active"
          : "pending";
    return [{ text, status }];
  });
}

function cleanTitle(title: unknown): string {
  return (str(title) ?? "").replace(/^[` \n]+|[` \n]+$/g, "");
}
function explicitKind(raw: unknown): ToolKind {
  switch (raw) {
    case "read": return "read";
    case "edit":
    case "delete":
    case "move": return "edit";
    case "search": return "search";
    case "execute": return "command";
    case "fetch": return "web";
    default: return "other";
  }
}
function inferredToolKind(title: unknown): ToolKind {
  const raw = cleanTitle(title).toLowerCase();
  if (!raw) return "other";
  if (["web_fetch", "webfetch", "web_search", "websearch", "search_web", "fetch", "fetch_url", "read_url_content", "fetch_page", "browse"].includes(raw)) return "web";
  if (["bash", "shell", "run_code", "run_command", "run_terminal_cmd", "shell_command", "monitor_command", "execute_command", "terminal", "powershell", "run command", "shell command"].includes(raw)) return "command";
  if (["read", "read_file", "read_image", "view_file", "view", "cat", "open_file", "read file", "view file"].includes(raw)) return "read";
  if (["write", "edit", "write_file", "edit_file", "write_to_file", "create_file", "replace_file_content", "multiedit", "multi_edit", "patch", "apply_patch", "str_replace_editor", "delete_file", "remove_file", "move_file", "rename_file", "edit file", "write file", "create file", "apply file changes"].includes(raw)) return "edit";
  if (["glob", "grep", "search", "find", "find_by_name", "find_files", "grep_search", "ripgrep", "codebase_search", "file_search", "search_files", "search_text", "list", "ls", "list_dir", "list_directory", "list_files", "read_directory", "find files", "list files", "list directory"].includes(raw)) return "search";
  if (/^(web search|web fetch|fetch|fetching|fetched|browse|browsing|browsed)\b/.test(raw)) return "web";
  if (/^(run command|running command|run shell|execute command|executing command)\b/.test(raw)) return "command";
  if (/^(read|reading|view|viewing)\b/.test(raw)) return "read";
  if (/^(edit|editing|write|writing|create|creating|replace in|patch|patching|modify|modifying)\b/.test(raw)) return "edit";
  if (/^(search for|searching for|searched for|find files|finding files|list files|listing files|listed files|list directory|listing directory|listed directory|grep|glob)\b/.test(raw)) return "search";
  return "other";
}
const subjectPhrases = [
  "searched web for ", "search web for ", "searching web for ", "searched the web for ", "search the web for ",
  "searched for ", "searching for ", "search for ", "reading file ", "read file ", "listed directory ",
  "listing directory ", "list directory ", "listed files in ", "list files in ", "listing files in ",
];
const subjectVerbs = new Set([
  "read", "reading", "viewed", "viewing", "view", "fetched", "fetching", "fetch", "browsed", "browsing",
  "searched", "searching", "search", "grep", "glob", "listed", "listing", "list", "wrote", "writing",
  "write", "edited", "editing", "edit", "modified", "modifying", "modify", "updated", "updating", "update",
  "created", "creating", "create", "deleted", "deleting", "delete", "ran", "running", "run", "executed",
  "executing", "execute", "called", "calling", "call", "opened", "opening", "open",
]);
const bareToolNames = new Set([
  "read", "write", "edit", "multiedit", "patch", "bash", "shell", "list", "ls", "glob", "grep", "search",
  "webfetch", "websearch", "fetch", "todowrite", "todoread", "task", "tool", "apply_patch", "read_file",
  "write_file", "edit_file", "list_files", "search_files", "run_command", "run_terminal_cmd", "web_search",
  "web_fetch", "codebase_search", "file_search", "grep_search", "list_dir", "view_file", "replace_file_content",
  "read_image", "run_code", "todo_write", "shell_command", "monitor_command", "read_directory",
]);
function isBareToolName(title: string): boolean {
  return bareToolNames.has(title.toLowerCase());
}
function subjectFromTitle(title: unknown, kind: ToolKind): string {
  let text = cleanTitle(title);
  if (!text || isBareToolName(text)) return "";
  const lowered = text.toLowerCase();
  let stripped = false;
  if (["read", "edit", "search", "web"].includes(kind)) {
    for (const phrase of subjectPhrases) {
      if (!lowered.startsWith(phrase)) continue;
      text = text.slice(phrase.length);
      stripped = true;
      break;
    }
    if (!stripped) {
      const head = lowered.split(/\s+/, 1)[0] ?? "";
      if (subjectVerbs.has(head)) {
        const rest = text.slice(head.length).trim();
        if (rest) text = rest;
      }
    }
  }
  text = text.trim();
  for (const [open, close] of [["'", "'"], ["\"", "\""], ["“", "”"], ["`", "`"]] as const)
    if (text.length >= 2 && text.startsWith(open) && text.endsWith(close)) text = text.slice(1, -1);
  return text;
}
function toolStatus(raw: unknown): "running" | "completed" | "failed" {
  return raw === "completed" ? "completed" : raw === "failed" ? "failed" : "running";
}
function fallbackTitle(kind: ToolKind): string {
  switch (kind) {
    case "command": return "Run command";
    case "read": return "Read file";
    case "edit": return "Edit file";
    case "search": return "Search";
    case "web": return "Fetch";
    case "agent": return "Agent";
    default: return "Tool";
  }
}
function relativePath(path: string, base: string): string {
  if (!isAbsolute(path)) return path;
  const rel = relative(base, path).replace(/\\/g, "/");
  return rel && !rel.startsWith("..") ? rel : path;
}
function firstStringIn(value: unknown, keys: readonly string[]): string | undefined {
  const row = obj(value);
  for (const key of keys) {
    const text = trimmed(row?.[key]);
    if (text) return text;
  }
  return undefined;
}

interface PendingPermissionOptions {
  validIDs: Set<string>;
  rejectOnceID?: string;
  rejectAlwaysID?: string;
}
interface PendingQuestion {
  rpcID: AcpRpcId;
  form: AcpQuestionForm | null;
  permissionOptions: Record<string, string>;
}

export interface AcpSessionHooks {
  onEvent(event: AcpSessionEvent): void;
}

export interface AcpSessionOptions {
  spawnImpl?: SpawnImpl;
  transportLimits?: TransportLimits;
  makeSpawnSpec?: (configuration: AcpSessionConfiguration, args: string[]) => SpawnSpec;
}

/**
 * One shared ACP session. It owns the child process, the JSON-RPC connection,
 * start/resume, model/mode selection, prompt streaming, interaction requests
 * and teardown. The event queue preserves wire order before turn completion.
 */
export class AcpSession {
  onEvent?: (event: AcpSessionEvent) => void;
  readonly capabilities: AcpCapabilities;
  readonly kimi: KimiAcpBridge | undefined;
  readonly eventQueue = new SessionEventQueue();
  transport: StdioTransport<AcpWireMessage> | undefined;
  connection: AcpJsonRpc | undefined;
  sessionID: string | undefined;
  expectedSessionID: string | undefined;
  isStarting = false;
  isReady = false;
  isStopping = false;
  authMethods: string[] = [];
  canLoadSessions = false;
  canResumeSessions = false;
  acceptsImages = false;
  supportsHTTPMCP = false;
  isReplaying = false;
  runtimeMode: RuntimeMode;
  messageID: string | undefined;
  thoughtID: string | undefined;
  promptProducedOutput = false;
  counter = 0;
  pendingPermissions = new Map<string, AcpRpcId>();
  pendingPermissionOptions = new Map<string, PendingPermissionOptions>();
  pendingQuestions = new Map<string, PendingQuestion>();
  toolKinds = new Map<string, ToolKind>();
  toolInputs = new Map<string, { title: string; rawInput: unknown }>();
  promptActive = false;
  promptPreparing = false;
  promptGeneration: string | undefined;
  cancelRequested = false;
  cancelDeadline: NodeJS.Timeout | undefined;
  todoToolCallIDs = new Set<string>();
  models: CodexModelOption[] = [];
  modelConfigID: string | undefined;
  modeConfigID: string | undefined;
  effortConfigID: string | undefined;
  fastConfigID: string | undefined;
  fastConfigIsBoolean = false;
  hasModeAPI = false;
  availableModeIDs = new Set<string>();
  planMode: string | undefined;
  buildMode: string | undefined;
  currentMode: string | undefined;
  appliedSessionMode = false;
  currentModel: string | undefined;
  currentEffort: string | undefined;
  currentFast: boolean | undefined;
  readonly miniMaxState = makeMiniMaxAcpState();
  initialDshModel: string | undefined;
  dshReportGuardReady = false;
  private holdsClose = false;
  private heldCloseTail: string | undefined;
  private closePromise: Promise<ChildCleanupResult> | undefined;

  constructor(
    readonly configuration: AcpSessionConfiguration,
    private readonly options: AcpSessionOptions = {},
  ) {
    this.capabilities = acpCapabilitiesFor(configuration.provider);
    this.runtimeMode = configuration.runtimeMode;
    this.models = configuration.modelCatalog?.map((model) => ({
      ...model,
      efforts: [...model.efforts],
      ...(model.variants ? { variants: model.variants.map((variant) => ({ ...variant })) } : {}),
    })) ?? [];
    this.kimi = configuration.provider === "kimi" ? new KimiAcpBridge(this) : undefined;
  }

  get isRunning(): boolean {
    return !!this.connection && !this.isStopping && !this.connection.isClosed;
  }
  get workingDirectory(): string {
    return this.configuration.workingDirectory;
  }

  private spawnSpec(args: string[]): SpawnSpec {
    if (this.options.makeSpawnSpec) return this.options.makeSpawnSpec(this.configuration, args);
    return {
      executable: this.configuration.executable,
      args,
      cwd: this.configuration.workingDirectory,
      env: this.configuration.environment,
    };
  }

  /** Runs the provider CLI itself (not the ACP session) with a bounded wait.
   *  This is used only for MiniMax's documented `provider list --json` probe;
   *  test spawn-spec wrappers receive the same arguments without touching a
   *  real provider or credentials. */
  private runProviderCommand(args: string[], timeoutMs = 20000): Promise<{ stdout: string; stderr: string }> {
    const spec = this.spawnSpec(args);
    return new Promise((resolvePromise, rejectPromise) => {
      const child = this.options.spawnImpl
        ? this.options.spawnImpl(spec)
        : spawn(spec.executable, spec.args, {
          cwd: spec.cwd,
          env: spec.env,
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
      let stdout = "";
      let stderr = "";
      let settled = false;
      const finish = (error?: Error, code?: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) rejectPromise(error);
        else if (code !== 0) rejectPromise(new Error("MiniMax Code provider list failed."));
        else resolvePromise({ stdout, stderr });
      };
      const timer = setTimeout(() => {
        child.kill();
        finish(new Error("MiniMax Code provider list timed out."));
      }, timeoutMs);
      timer.unref();
      child.stdout?.on("data", (chunk) => { stdout += String(chunk); });
      child.stderr?.on("data", (chunk) => { stderr += String(chunk); });
      child.once("error", (error) => finish(error));
      child.once("close", (code) => finish(undefined, code));
    });
  }

  /** Frozen 0.6.12 Token Plan workaround: inspect the provider-list snapshot
   *  once; any probe failure conservatively leaves model variants untouched. */
  private async detectMiniMaxEmptyVariant(): Promise<void> {
    if (this.configuration.provider !== "minimaxCode" || this.miniMaxState.agentVersion !== "0.6.12") return;
    try {
      const result = await this.runProviderCommand(["provider", "list", "--json"]);
      this.miniMaxState.hasEmptyVariantBug = miniMaxTokenPlanSnapshot(result.stdout);
    } catch {
      this.miniMaxState.hasEmptyVariantBug = false;
    }
  }

  async start(applyingSelection = true): Promise<string> {
    if (this.isReady && !this.isStopping && this.connection && !this.connection.isClosed && this.sessionID)
      return this.sessionID;
    if (this.isStarting || this.connection || this.isStopping) throw new AcpSessionError("ACP session is not running", "ACP_NOT_RUNNING");
    this.isStarting = true;
    this.miniMaxState.appliesPermission = applyingSelection;
    let started = false;
    try {
      if (this.configuration.provider === "dsh" && applyingSelection)
        this.configuration.environment = {
          ...this.configuration.environment,
          DSH_PERMISSION_MODE: dshPermissionMode(this.configuration.runtimeMode),
        };
      const args = acpLaunchArguments({
        provider: this.configuration.provider,
        runtimeMode: this.configuration.runtimeMode,
        interactionMode: this.configuration.interactionMode,
        workingDirectory: this.workingDirectory,
        additionalDirectories: this.configuration.additionalDirectories ?? [],
        deniesShell: this.configuration.deniesShell === true,
      });
      if (this.configuration.provider === "dsh") {
        const profilePatch = dshUserProfilePatch(this.configuration.environment);
        if (profilePatch) args.splice(2, 0, "--patch", profilePatch);
        if (this.configuration.dshFinalReport && this.configuration.stateDirectory) {
          args.push("--patch", prepareDshReportGuardPatch(this.configuration.stateDirectory));
          // Readiness belongs to the process being spawned, never to an earlier
          // session that happened to load the same patch file.
          this.dshReportGuardReady = false;
        }
      }
      await waitForAcpLaunchGate(this.configuration.provider, this.configuration.launchSpacingMs);
      const limits = this.options.transportLimits ?? DEFAULT_TRANSPORT_LIMITS;
      const transport = new StdioTransport<AcpWireMessage>(
        this.spawnSpec(args),
        limits,
        {
          onFrame: (frame) => this.connection?.onFrame(frame),
          onProtocolError: (err) => this.protocolFailure(err),
          onExit: () => {},
          onClose: () => this.enqueueEvent(() => this.handleClose(this.transport?.stderrTail() ?? "")),
          onSpawnError: (err) => this.protocolFailure(err),
        },
        this.options.spawnImpl,
        acpWireCodec(limits.frameBytes, this.capabilities.usesStrictJSONRPC),
      );
      const connection = new AcpJsonRpc(transport, {
        onServerRequest: (id, method, params) => this.enqueueEvent(() => this.handleRequest(id, method, params)),
        onNotification: (method, params) => this.enqueueEvent(() => this.handleNotification(method, params)),
        onClosed: () => {},
        onFatal: () => {},
      });
      this.transport = transport;
      this.connection = connection;
      transport.start();
      started = true;

      const initialized = obj(await this.deadlineRequest("initialize", {
        protocolVersion: 1,
        clientCapabilities: this.clientCapabilities(),
        clientInfo: { name: "tivano", title: "Tivano", version: this.configuration.clientVersion ?? "unknown" },
      })) ?? {};
      if (this.configuration.provider === "minimaxCode") {
        validateMiniMaxHandshake(initialized, this.miniMaxState);
        await this.detectMiniMaxEmptyVariant();
      }
      const agentCaps = obj(initialized.agentCapabilities) ?? {};
      this.canLoadSessions = bool(agentCaps.loadSession) === true;
      const resumeCap = obj(agentCaps.sessionCapabilities)?.resume;
      this.canResumeSessions = resumeCap !== undefined && resumeCap !== null && bool(resumeCap) !== false;
      this.supportsHTTPMCP = bool(obj(agentCaps.mcpCapabilities)?.http) === true;
      this.acceptsImages = bool(obj(agentCaps.promptCapabilities)?.image) === true;
      this.authMethods = arr(initialized.authMethods).flatMap((m) => str(obj(m)?.id) ?? []);
      const metaModels = obj(obj(initialized._meta)?.modelState);
      if (metaModels) this.applyModels(metaModels);
      this.validateMinimumAgentVersion(initialized);

      let session: unknown;
      try {
        session = await this.openSession();
      } catch (error) {
        if (!(error instanceof AcpRpcError) || !/auth/i.test(error.message) || this.authMethods.length === 0
          || (this.configuration.provider === "dsh" && this.configuration.resumeID))
          throw error;
        if (this.configuration.provider === "kimi") throw new AcpSessionError(kimiLoginRequiredMessage);
        if (this.capabilities.suppressesAutoAuthenticate)
          throw new AcpSessionError(`Sign in to ${acpProviderDisplayName(this.configuration.provider)} in Settings › Provider management, then try again.`);
        await this.deadlineRequest("authenticate", { methodId: this.authMethods[0] });
        session = await this.openSession();
      }
      this.applySessionState(obj(session) ?? {});
      if (this.configuration.provider === "minimaxCode") await this.applyMiniMaxPermissions();
      if (applyingSelection) {
        await this.applySelection({
          model: this.configuration.model,
          effort: this.configuration.effort,
          fastMode: this.configuration.fastMode === true,
          interaction: this.configuration.interactionMode,
        });
      }
      if (!this.sessionID) throw new AcpSessionError(`${acpProviderDisplayName(this.configuration.provider)} did not start a session.`);
      if (this.configuration.provider === "kimi" && applyingSelection) this.kimi?.startWireTailer(this.sessionID);
      if (this.isStopping || connection.isClosed) throw new AcpSessionError("ACP session is not running", "ACP_NOT_RUNNING");
      this.isReady = true;
      return this.sessionID;
    } catch (error) {
      this.kimi?.shutDownStartFailure();
      const mapped = this.mapCapabilityStartError(error as Error, this.transport?.stderrTail() ?? "");
      this.eventQueue.cancel();
      if (started) await this.disposeTransport();
      this.transport = undefined;
      this.connection = undefined;
      this.sessionID = undefined;
      this.expectedSessionID = undefined;
      throw mapped ?? error;
    } finally {
      this.isStarting = false;
    }
  }

  private clientCapabilities(): Json {
    const capabilities: Json = { fs: { readTextFile: false, writeTextFile: false }, terminal: false };
    if (this.capabilities.usesParameterizedModels) capabilities._meta = { parameterizedModelPicker: true };
    if (this.capabilities.supportsFormElicitation) capabilities.elicitation = { form: {} };
    return capabilities;
  }

  private validateMinimumAgentVersion(initialized: Json): void {
    const minimum = this.capabilities.minimumVersion;
    if (!minimum) return;
    const raw = trimmed(obj(initialized.agentInfo)?.version);
    if (!raw) return;
    const version = parseCommandCodeAgentVersion(raw);
    if (!version) return;
    const required = [minimum.major, minimum.minor, minimum.patch];
    for (let i = 0; i < 3; i++) {
      if (version[i]! > required[i]!) return;
      if (version[i]! < required[i]!) throw new AcpSessionError(minimum.message);
    }
  }

  async deadlineRequest(method: string, params: unknown): Promise<unknown> {
    if (!this.connection) throw new AcpSessionError("ACP session is not running", "ACP_NOT_RUNNING");
    const startup = ["initialize", "authenticate", "session/new", "session/resume"].includes(method);
    const timeoutMs = this.configuration.provider === "antigravity" && startup ? 90_000 : 45_000;
    try {
      return await this.connection.request(method, params, { timeoutMs });
    } catch (error) {
      if (error instanceof AcpRpcError && this.configuration.provider === "minimaxCode")
        throw new AcpSessionError(miniMaxFailure(error, method));
      if (this.configuration.provider === "dsh" && error instanceof Error && isDshBridgeDisposed(error)) this.stop();
      if (error instanceof AcpRpcError && this.configuration.provider === "dsh")
        throw new AcpSessionError(dshFailure(error));
      if (
        error instanceof AcpRpcError
        && this.capabilities.unauthenticatedMessage
        && error.code === -32000
        && (this.configuration.provider === "commandcode" ? isCommandCodeUnauthenticated(error) : /auth/i.test(error.message))
      )
        throw new AcpSessionError(this.capabilities.unauthenticatedMessage);
      throw error;
    }
  }

  private mapCapabilityStartError(error: Error, tail: string): Error | undefined {
    const evidence = [error.message, tail].map((text) => text.trim()).filter(Boolean).join("\n");
    if (this.capabilities.minimumVersion && isUnsupportedCommandCodeAcpSubcommand(evidence))
      return new AcpSessionError(this.capabilities.minimumVersion.message);
    if (
      this.capabilities.unauthenticatedMessage
      && error instanceof AcpRpcError
      && !error.isLocalClose
      && error.code === -32000
      && (this.configuration.provider === "commandcode" ? isCommandCodeUnauthenticated(error) : /auth/i.test(error.message))
    ) return new AcpSessionError(this.capabilities.unauthenticatedMessage);
    if ((this.capabilities.minimumVersion || this.capabilities.unauthenticatedMessage) && error instanceof AcpRpcError && error.isLocalClose) {
      const lines = lastTextLines(tail);
      if (lines) return new AcpSessionError(lines);
    }
    return undefined;
  }

  private async openSession(): Promise<unknown> {
    const base: Json = { cwd: this.workingDirectory, mcpServers: this.configuration.mcpServers ?? [] };
    const resumeID = this.configuration.resumeID;
    if (!resumeID) {
      const result = await this.deadlineRequest("session/new", base);
      this.sessionID = str(obj(result)?.sessionId);
      return result;
    }
    this.expectedSessionID = resumeID;
    const params = { ...base, sessionId: resumeID };
    try {
      if (this.capabilities.resumesViaSessionResume || (this.capabilities.prefersSessionResume && this.canResumeSessions)) {
        if (!this.canResumeSessions) throw new AcpSessionError("This ACP agent cannot resume the original session.");
        const result = await this.deadlineRequest("session/resume", params);
        this.sessionID = str(obj(result)?.sessionId) ?? resumeID;
        return result;
      }
      if (!this.canLoadSessions) throw new AcpSessionError("This ACP agent cannot resume the original session.");
      this.isReplaying = true;
      try {
        const result = await this.deadlineRequest("session/load", params);
        this.sessionID = resumeID;
        return result;
      } catch (error) {
        const lostCode = this.capabilities.lostSessionErrorCode;
        if (error instanceof AcpRpcError && lostCode && str(obj(error.data)?.code) === lostCode)
          throw new AcpSessionLostError(error);
        throw error;
      } finally {
        this.isReplaying = false;
      }
    } finally {
      this.expectedSessionID = undefined;
    }
  }

  private applySessionState(state: Json): void {
    const modes = obj(state.modes);
    if (this.capabilities.usesSessionModes && modes) {
      this.hasModeAPI = true;
      this.currentMode = str(modes.currentModeId);
      this.resolveModes(arr(modes.availableModes).flatMap((m) => str(obj(m)?.id) ?? []));
    }
    const modelState = obj(state.models);
    if (modelState) this.applyModels(modelState);
    const options = arr(state.configOptions).map(obj).filter((v): v is Json => !!v);
    if (options.length) this.applyConfigOptions(options);
  }

  private resolveModes(ids: string[]): void {
    this.availableModeIDs = new Set(ids);
    this.planMode = ids.find((id) => id === "plan");
    this.buildMode = ids.find((id) => ["agent", "build", "code", "default"].includes(id))
      ?? ids.find((id) => id !== "plan" && id !== "ask");
  }

  private applyModels(state: Json): void {
    const currentRaw = str(state.currentModelId);
    const current = currentRaw ? (this.capabilities.usesExactModelIDs ? currentRaw : baseModelID(currentRaw)) : undefined;
    if (current) this.currentModel = current;
    const list = arr(state.availableModels).flatMap((entryValue) => {
      const entry = obj(entryValue);
      const rawID = str(entry?.modelId);
      if (!entry || !rawID) return [];
      const id = this.capabilities.usesParameterizedModels ? baseModelID(rawID) : rawID;
      const efforts = arr(obj(entry._meta)?.reasoningEfforts).map(obj).filter((v): v is Json => !!v);
      const defaultEffort = str(efforts.find((effort) => bool(effort.default) === true)?.value);
      return [{
        id,
        name: str(entry.name) ?? id,
        ...(str(entry.description) ? { detail: str(entry.description)! } : {}),
        efforts: orderedAcpEfforts(efforts.flatMap((effort) => str(effort.value) ?? [])),
        ...(defaultEffort ? { defaultEffort } : {}),
        isDefault: id === current,
      } satisfies CodexModelOption];
    });
    if (!list.length) return;
    this.models = this.configuration.provider === "antigravity" ? collapseAntigravityModels(list) : namesAcpModelVariants(this.configuration.provider) ? collapseAcpModelVariants(list) : list;
    this.emit({ type: "models", models: this.models, ...(this.currentModel ? { current: this.currentModel } : {}) });
  }

  applyConfigOptions(options: Json[]): void {
    let efforts: string[] = [];
    let hasFast = false;
    const previousModels = this.models;
    if (this.configuration.provider === "minimaxCode") {
      resetMiniMaxConfigOptions(this.miniMaxState);
      this.modelConfigID = undefined;
      this.currentModel = undefined;
      this.currentEffort = undefined;
      this.models = [];
    }
    this.effortConfigID = undefined;
    this.fastConfigID = undefined;
    this.fastConfigIsBoolean = false;
    this.currentFast = undefined;
    for (const option of options) {
      const id = str(option.id);
      if (!id) continue;
      if (this.configuration.provider === "minimaxCode" && shouldSkipMiniMaxConfigOption(option)) continue;
      const values = flattenValues(arr(option.options));
      const current = str(option.currentValue);
      const category = id === "model" || id === "reasoning_effort" ? id : str(option.category) ?? id;
      if (
        this.configuration.provider === "minimaxCode"
        && category === "_permission"
        && applyMiniMaxPermissionOption(this.miniMaxState, option, id, values, current)
      ) continue;
      if (category === "model") {
        this.modelConfigID = id;
        if (current) this.currentModel = this.capabilities.usesParameterizedModels ? baseModelID(current) : current;
        const knownByID = new Map(previousModels.map((model) => [this.capabilities.usesExactModelIDs ? model.id : baseModelID(model.id), model]));
        let list = values.flatMap((value) => {
          const rawID = str(value.value);
          if (!rawID) return [];
          if (this.configuration.provider === "minimaxCode" && shouldSkipMiniMaxModelOption(this.miniMaxState, rawID, this.currentModel)) return [];
          const valueID = this.capabilities.usesParameterizedModels ? baseModelID(rawID) : rawID;
          const known = knownByID.get(this.capabilities.usesExactModelIDs ? valueID : baseModelID(valueID));
          return [{
            id: valueID,
            name: str(value.name) ?? valueID,
            ...(str(value.description) ? { detail: str(value.description)! } : {}),
            efforts: known?.efforts ?? [],
            ...(known?.defaultEffort ? { defaultEffort: known.defaultEffort } : {}),
            isDefault: valueID === this.currentModel,
            ...(known?.fastTier ? { fastTier: known.fastTier } : {}),
          } satisfies CodexModelOption];
        });
        if (this.configuration.provider === "dsh") {
          const grouped = dshModelsFromConfig(
            flattenDshModelRows(arr(option.options)),
            current,
            this.configuration.environment,
            knownByID,
            this.initialDshModel,
          );
          this.initialDshModel = grouped.initialDshModel;
          list = grouped.models;
        }
        if (list.length) this.models = this.configuration.provider === "antigravity" ? collapseAntigravityModels(list) : namesAcpModelVariants(this.configuration.provider) ? collapseAcpModelVariants(list) : list;
      } else if (category === "mode" && this.capabilities.usesSessionModes) {
        this.modeConfigID = id;
        this.currentMode = current ?? this.currentMode;
        this.resolveModes(values.flatMap((value) => str(value.value) ?? []));
      } else if (["thought_level", "effort", "reasoning_effort"].includes(category)) {
        const scale = values.flatMap((value) => str(value.value) ?? []);
        if (this.configuration.provider === "minimaxCode") {
          const miniMaxScale = applyMiniMaxEffortOption(this.miniMaxState, scale, current);
          if (miniMaxScale.length) {
            this.effortConfigID = id;
            this.currentEffort = current && scale.includes(current) ? current : undefined;
            efforts = miniMaxScale;
          }
          continue;
        }
        const known = new Set(["off", "none", "low", "medium", "high", "xhigh", "max", "extra-high"]);
        if (!scale.some((v) => known.has(v.toLowerCase()))) continue;
        this.effortConfigID = id;
        this.currentEffort = current;
        efforts = id === "reasoning_effort" ? scale : orderedAcpEfforts(scale);
      } else if (category === "model_config" && id === "fast") {
        this.fastConfigID = id;
        this.fastConfigIsBoolean = str(option.type) === "boolean";
        this.currentFast = boolValue(option.currentValue);
        hasFast = true;
      }
    }
    this.models = this.models.map((model) => {
      const isCurrent = this.sameSelectedModel(model.id, this.currentModel);
      const next: CodexModelOption = {
        ...model,
        ...(isCurrent && efforts.length ? { efforts, defaultEffort: this.currentEffort ?? model.defaultEffort } : {}),
      };
      // Frozen ACPSession.applyConfigOptions: a row of variants takes Fast
      // from its variants, not from a separate config option.
      if (isCurrent && !next.variants?.length) {
        if (hasFast) next.fastTier = "true";
        else delete next.fastTier;
      }
      return next;
    });
    if (this.models.length || this.configuration.provider === "minimaxCode") this.emit({ type: "models", models: this.models, ...(this.currentModel ? { current: this.currentModel } : {}) });
  }

  sameSelectedModel(lhs: string | undefined, rhs: string | undefined): boolean {
    return this.capabilities.usesExactModelIDs ? lhs !== undefined && lhs === rhs : sameModel(lhs, rhs);
  }

  private providerIDFor(model: string, effort?: string, fastMode = false): string {
    if (this.configuration.provider === "antigravity") {
      const catalog = [...this.models, ...ANTIGRAVITY_SEED.filter((seed) => !this.models.some((row) => row.id === seed.id))];
      return normalizeAntigravityModel(model, effort, catalog).model ?? model;
    }
    if (this.configuration.provider === "minimaxCode") return model;
    if (this.configuration.provider === "dsh") return resolveDshModelID(model, this.models);
    if (this.capabilities.usesParameterizedModels) return baseModelID(model);
    const family = this.models.find((row) => row.id === model);
    if (family) return acpModelProviderID(family, effort, fastMode);
    const containing = this.models.find((row) => row.variants?.some((variant) => variant.id === model));
    const variant = containing?.variants?.find((row) => row.id === model);
    if (!containing || !variant) return model;
    if (!effort && !fastMode) return model;
    return acpModelProviderID(containing, effort ?? variant.effort, fastMode);
  }

  private reconcileLegacyMiniMaxPermissionGuard(): void {
    if (this.miniMaxState.checkedLegacyPermissionRestore) return;
    this.miniMaxState.checkedLegacyPermissionRestore = true;
    const original = MiniMaxPermissionGuard.recordedOriginal(this.configuration.stateDirectory);
    const reported = this.miniMaxState.currentPermission;
    if (!original || !reported) return;
    if (reported === original) {
      MiniMaxPermissionGuard.clear(this.configuration.stateDirectory);
      return;
    }
    this.emit({
      type: "notice",
      level: "warning",
      message: `An earlier MiniMax Code session left the CLI's saved permission mode as ${reported} instead of ${original}. MiniMax Code 0.7.7+ keeps ACP permission changes per-process, so restore your preferred mode in terminal mcode.`,
    });
  }

  private async applyMiniMaxPermissions(): Promise<void> {
    // Catalog and effort probes never send prompts and must not touch the persisted mode.
    if (!this.miniMaxState.appliesPermission) return;
    const wanted = miniMaxPermissionMode(this.runtimeMode);
    const id = this.miniMaxState.permissionConfigID;
    if (!id || !this.miniMaxState.permissionValues.has(wanted)) throw new AcpSessionError(MINIMAX_MISSING_PERMISSION);
    if (miniMaxVersionAtLeast(this.miniMaxState.agentVersion, 0, 7, 7) && this.miniMaxState.permissionIsProcessScoped) {
      this.reconcileLegacyMiniMaxPermissionGuard();
      if (this.miniMaxState.currentPermission !== wanted) await this.setConfigOption(id, wanted);
    } else {
      if (!this.miniMaxState.permissionGuarded) {
        this.miniMaxState.permissionGuarded = true;
        MiniMaxPermissionGuard.begin(this, this.miniMaxState.currentPermission, this.configuration.stateDirectory);
      }
      // Pre-0.7.7 writes the user's persisted mode, so only write when needed or
      // when an earlier interrupted session still owes the file the wanted value.
      const original = MiniMaxPermissionGuard.recordedOriginal(this.configuration.stateDirectory);
      if (this.miniMaxState.currentPermission !== wanted || (original !== undefined && original !== this.miniMaxState.currentPermission))
        await this.setConfigOption(id, wanted);
    }
    if (this.miniMaxState.currentPermission !== wanted) throw new AcpSessionError(MINIMAX_UNCONFIRMED_PERMISSION);
  }

  private stopMiniMaxPermissionGuard(): boolean {
    if (this.miniMaxState.permissionGuarded) {
      this.miniMaxState.permissionGuarded = false;
      const original = MiniMaxPermissionGuard.end(this, this.configuration.stateDirectory);
      if (original === this.miniMaxState.currentPermission) {
        MiniMaxPermissionGuard.clear(this.configuration.stateDirectory);
      } else if (original && this.connection && !this.connection.isClosed) {
        this.miniMaxState.restorePromise = (async () => {
          try {
            await this.restoreMiniMaxPermission(original);
          } finally {
            await this.disposeTransport();
          }
        })();
      }
    }
    return this.miniMaxState.restorePromise !== undefined;
  }

  private async restoreMiniMaxPermission(original: string): Promise<void> {
    const id = this.miniMaxState.permissionConfigID;
    if (!id || !this.miniMaxState.permissionValues.has(original)) return;
    try {
      await Promise.race([
        this.setConfigOption(id, original),
        new Promise((_, reject) => setTimeout(() => reject(new Error("MiniMax permission restore timed out")), 2000)),
      ]);
      MiniMaxPermissionGuard.clear(this.configuration.stateDirectory);
    } catch {
      // A failed write keeps the product-owned restore record for the next session.
    }
  }

  private async applySelection(input: { model?: string | undefined; effort?: string | undefined; fastMode: boolean; interaction: InteractionMode; generation?: string | undefined }): Promise<void> {
    this.checkSelectionActive(input.generation);
    if (!this.connection || !this.sessionID) throw new AcpSessionError("ACP session is not running", "ACP_NOT_RUNNING");
    if (this.configuration.provider === "minimaxCode") await this.applyMiniMaxPermissions();
    if (input.model) {
      if (this.configuration.provider === "minimaxCode")
        validateMiniMaxModelSelection(this.miniMaxState, this.modelConfigID, this.models, input.model, this.currentModel);
      const wireID = this.providerIDFor(input.model, input.effort, input.fastMode);
      if (!this.sameSelectedModel(wireID, this.currentModel)) {
        if (this.modelConfigID) await this.setConfigOption(this.modelConfigID, wireID);
        else await this.deadlineRequest("session/set_model", { sessionId: this.sessionID, modelId: wireID });
        this.checkSelectionActive(input.generation);
        if (this.configuration.provider === "minimaxCode") confirmMiniMaxExactValue(this.currentModel, wireID);
        this.currentModel = wireID;
      }
    }
    if (this.configuration.provider === "minimaxCode") validateMiniMaxEffortSelection(this.miniMaxState, this.effortConfigID, input.effort);
    if (input.effort && this.effortConfigID && input.effort !== this.currentEffort) {
      await this.setConfigOption(this.effortConfigID, input.effort);
      this.checkSelectionActive(input.generation);
      if (this.configuration.provider === "minimaxCode") confirmMiniMaxExactValue(this.currentEffort, input.effort);
      this.currentEffort = input.effort;
    }
    if (this.fastConfigID && this.currentFast !== input.fastMode) {
      await this.setBooleanConfigOption(this.fastConfigID, input.fastMode);
      this.checkSelectionActive(input.generation);
      this.currentFast = input.fastMode;
    }
    if (!this.capabilities.usesSessionModes) return;
    if (await this.applyMappedSessionMode(input.interaction, input.generation)) return;
    const wantedMode = this.configuration.provider === "kimi"
      ? resolveKimiWantedMode({
        runtimeMode: this.runtimeMode,
        interaction: input.interaction,
        defaultMode: input.interaction === "plan" ? this.planMode : this.buildMode,
        availableModeIDs: this.availableModeIDs,
      })
      : input.interaction === "plan" ? this.planMode : this.buildMode;
    if (wantedMode && wantedMode !== this.currentMode) {
      if (this.configuration.provider === "minimaxCode") validateMiniMaxModeSelection(this.availableModeIDs, wantedMode);
      if (this.modeConfigID) await this.setConfigOption(this.modeConfigID, wantedMode);
      else if (this.hasModeAPI) await this.deadlineRequest("session/set_mode", { sessionId: this.sessionID, modeId: wantedMode });
      this.checkSelectionActive(input.generation);
      this.currentMode = wantedMode;
    }
  }

  private async applyMappedSessionMode(interaction: InteractionMode, generation?: string): Promise<boolean> {
    const modeMap = this.capabilities.sessionModeMap;
    if (!modeMap) return false;
    if (!this.connection || !this.sessionID) throw new AcpSessionError("ACP session is not running", "ACP_NOT_RUNNING");
    const wanted = acpSessionModeID(modeMap, this.runtimeMode, interaction, this.configuration.deniesShell === true);
    if (!this.availableModeIDs.has(wanted) || (!this.modeConfigID && !this.hasModeAPI))
      throw new AcpSessionError(modeMap.missingModeMessage);
    if (!this.appliedSessionMode || wanted !== this.currentMode) {
      if (this.modeConfigID) await this.setConfigOption(this.modeConfigID, wanted);
      else await this.deadlineRequest("session/set_mode", { sessionId: this.sessionID, modeId: wanted });
      this.checkSelectionActive(generation);
      this.appliedSessionMode = true;
      this.currentMode = wanted;
    }
    return true;
  }

  checkSelectionActive(generation?: string): void {
    if (this.isStopping || (generation !== undefined && this.promptGeneration !== generation))
      throw new AcpSessionError("ACP selection was cancelled", "ACP_CANCELLED");
  }

  async setConfigOption(configID: string, value: string): Promise<void> {
    if (!this.sessionID) throw new AcpSessionError("ACP session is not running", "ACP_NOT_RUNNING");
    const result = await this.deadlineRequest("session/set_config_option", { sessionId: this.sessionID, configId: configID, value });
    if (this.configuration.provider === "minimaxCode") validateMiniMaxConfigResult(result);
    const options = arr(obj(result)?.configOptions).map(obj).filter((v): v is Json => !!v);
    if (options.length) this.applyConfigOptions(options);
  }

  /** Frozen ACPSession.probeModelEfforts for providers whose effort scale is
   *  reported only for the current model. The catalog probe session is
   *  disposable, walks rows without a scale, restores the original selection,
   *  and never sends a prompt. */
  async probeModelEfforts(): Promise<void> {
    if (!this.modelConfigID || namesAcpModelVariants(this.configuration.provider)) return;
    const original = this.configuration.provider === "dsh"
      ? (this.models.find((model) => model.isDefault)?.id ?? this.currentModel)
      : this.currentModel;
    if (!original) return;
    for (const model of this.models) {
      if (model.efforts.length) continue;
      try {
        await this.setConfigOption(this.modelConfigID, model.id);
        this.currentModel = model.id;
      } catch {
        // The scale walk refines a list already reported: a switch the agent
        // rejects or times out loses one model's levels, never the list.
      }
    }
    if (!this.sameSelectedModel(original, this.currentModel)) {
      try {
        await this.setConfigOption(this.modelConfigID, original);
        this.currentModel = original;
      } catch {
        // The probe session is discarded right after; keep the catalog rows.
      }
    }
    if (this.configuration.provider !== "dsh") {
      this.models = this.models.map((model) => ({
        ...model,
        isDefault: this.sameSelectedModel(model.id, original),
      }));
    }
    this.emit({ type: "models", models: this.models, ...(this.currentModel ? { current: this.currentModel } : {}) });
  }

  /** Frozen probeModels + probeMiniMaxModelEfforts. Catalog probe sessions are
   *  disposable: each model is selected only to make MiniMax report that
   *  model's reasoning-effort scale, and no prompt is ever sent. */
  async probeMiniMaxModelEfforts(): Promise<CodexModelOption[]> {
    if (this.configuration.provider !== "minimaxCode") return this.models;
    const original = this.currentModel;
    if (!original) return this.models;
    const discovered = this.models.map((model) => ({
      ...model,
      efforts: [...model.efforts],
      ...(model.variants ? { variants: model.variants.map((variant) => ({ ...variant })) } : {}),
    }));
    const { resumeID: _probeResumeID, ...probeBaseConfiguration } = this.configuration;
    const copyEfforts = (target: CodexModelOption, rows: readonly CodexModelOption[]) => {
      const row = rows.find((candidate) => candidate.id === target.id);
      if (!row) return;
      target.efforts = [...row.efforts];
      if (row.defaultEffort) target.defaultEffort = row.defaultEffort;
      else delete target.defaultEffort;
    };

    const probesInPlace = miniMaxVersionAtLeast(this.miniMaxState.agentVersion, 0, 7, 10) && !!this.modelConfigID;
    if (probesInPlace && this.modelConfigID) {
      for (const target of discovered) {
        if (target.id === original) continue;
        try {
          await this.setConfigOption(this.modelConfigID, target.id);
          if (this.currentModel !== target.id) throw new AcpSessionError(MINIMAX_INVALID_ACP_RESULT);
          copyEfforts(target, this.models);
        } catch {
          // Per-model probing is best-effort exactly as upstream; a rejected or
          // unavailable variant keeps the effort scale already advertised for it.
        }
      }
      for (const target of discovered) target.isDefault = target.id === original;
    } else if (this.modelConfigID) {
      for (const target of discovered) {
        if (target.id === original) continue;
        const probe = new AcpSession({ ...probeBaseConfiguration }, this.options);
        try {
          await probe.start(false);
          if (!probe.modelConfigID) throw new AcpSessionError(MINIMAX_INVALID_ACP_RESULT);
          await probe.setConfigOption(probe.modelConfigID, target.id);
          if (probe.currentModel !== target.id) throw new AcpSessionError(MINIMAX_INVALID_ACP_RESULT);
          copyEfforts(target, probe.models);
        } catch {
          // Keep the provider-advertised row when its probe cannot be sampled.
        } finally {
          await probe.stopAndWait(3000).catch(() => undefined);
        }
      }
    }

    this.models = discovered;
    this.emit({ type: "models", models: this.models, ...(this.currentModel ? { current: this.currentModel } : {}) });
    return this.models.map((model) => ({ ...model, efforts: [...model.efforts] }));
  }

  private async setBooleanConfigOption(configID: string, value: boolean): Promise<void> {
    if (!this.sessionID) throw new AcpSessionError("ACP session is not running", "ACP_NOT_RUNNING");
    const params: Json = { sessionId: this.sessionID, configId: configID, value };
    if (this.fastConfigIsBoolean) params.type = "boolean";
    else params.value = value ? "true" : "false";
    const result = await this.deadlineRequest("session/set_config_option", params);
    const options = arr(obj(result)?.configOptions).map(obj).filter((v): v is Json => !!v);
    if (options.length) this.applyConfigOptions(options);
  }

  /** Starts a prompt. The protocol reply and finish event arrive asynchronously. */
  async send(input: AcpTurnInput): Promise<void> {
    if (this.capabilities.rejectsFinalReport && input.isFinalReport)
      throw new AcpSessionError(`Tool-free reporting is not enabled for ${acpProviderAgentName(this.configuration.provider)} in Tivano.`);
    if (this.configuration.provider === "dsh" && (input.isFinalReport || this.configuration.dshFinalReport)
      && !(input.isFinalReport && this.configuration.dshFinalReport && this.dshReportGuardReady))
      throw new AcpSessionError("DeepSeek Harness could not enable tool-free reporting. Update DeepSeek Harness and try again.");
    if (!this.isReady || this.isStopping || !this.connection || this.connection.isClosed || !this.sessionID)
      throw new AcpSessionError("ACP session is not running", "ACP_NOT_RUNNING");
    if (this.promptActive) throw new AcpSessionError("ACP session already has an active turn", "ACP_NOT_RUNNING");
    if (this.capabilities.requiresAdvertisedImages && input.images?.length && !this.acceptsImages)
      throw new AcpSessionError(`This version of ${acpProviderAgentName(this.configuration.provider)} does not accept images. Update ${acpProviderAgentName(this.configuration.provider)} to send images.`);
    const generation = `${Date.now()}-${++this.counter}`;
    this.promptGeneration = generation;
    this.promptActive = true;
    this.promptPreparing = true;
    this.cancelRequested = false;
    this.runtimeMode = input.runtimeMode;
    try {
      await this.applySelection({
        ...(input.model ? { model: input.model } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
        fastMode: input.fastMode === true,
        interaction: input.interactionMode,
        generation,
      });
    } catch (error) {
      if (this.promptGeneration === generation) {
        this.promptActive = false;
        this.promptPreparing = false;
        this.promptGeneration = undefined;
      }
      throw error;
    }
    if (!this.continuePromptPreparation(generation)) return;
    const prompt: Json[] = [{ type: "text", text: input.text }];
    for (const image of input.images ?? []) prompt.push({ type: "image", mimeType: image.mimeType, data: image.data });
    this.messageID = undefined;
    this.thoughtID = undefined;
    this.promptProducedOutput = false;
    this.promptPreparing = false;
    this.kimi?.beginPrompt();
    this.kimi?.updateWireTailerActivity();
    this.emit({ type: "turnStarted" });
    const connection = this.connection;
    const sessionID = this.sessionID;
    void (async () => {
      try {
        if (this.promptGeneration !== generation || !this.promptActive || this.isStopping) return;
        if (this.cancelRequested) {
          this.finishPrompt("cancelled", undefined, generation);
          return;
        }
        const result = await connection.request("session/prompt", { sessionId: sessionID, prompt }, { timeoutMs: null });
        await this.eventQueue.drainCurrent();
        if (this.kimi && await this.kimi.deferPromptCompletion(str(obj(result)?.stopReason), generation)) return;
        this.finishPrompt(str(obj(result)?.stopReason), undefined, generation, obj(result)?.usage);
      } catch (error) {
        this.holdsClose = true;
        await this.eventQueue.drainCurrent();
        this.holdsClose = false;
        this.kimi?.notePromptError();
        this.finishPrompt(undefined, error as Error, generation);
        if (this.heldCloseTail !== undefined) {
          const tail = this.heldCloseTail;
          this.heldCloseTail = undefined;
          this.handleClose(tail);
        }
      }
    })();
  }

  private continuePromptPreparation(generation: string): boolean {
    if (this.promptGeneration !== generation || !this.promptActive || this.isStopping) return false;
    if (this.cancelRequested) {
      this.stop();
      this.emit({ type: "turnCompleted", status: "interrupted" });
      return false;
    }
    return true;
  }

  async interrupt(): Promise<void> {
    if (!this.promptActive || !this.connection || !this.sessionID) return;
    this.cancelRequested = true;
    if (this.promptPreparing) {
      this.stop();
      this.emit({ type: "turnCompleted", status: "interrupted" });
      return;
    }
    const generation = this.promptGeneration;
    for (const [key, id] of this.pendingPermissions) {
      this.connection.respond(id, { outcome: { outcome: "cancelled" } });
      this.emit({ type: "requestResolved", id: key });
    }
    this.pendingPermissions.clear();
    this.cancelQuestions();
    this.connection.notify("session/cancel", { sessionId: this.sessionID });
    if (this.kimi?.interruptDetachedTurn(generation)) return;
    if (this.cancelDeadline) clearTimeout(this.cancelDeadline);
    this.cancelDeadline = setTimeout(() => {
      if (this.promptGeneration === generation && this.promptActive && this.cancelRequested)
        void this.disposeTransport();
    }, 5000);
    this.cancelDeadline.unref();
  }

  resolveApproval(requestID: string, optionID: string, delivered: (ok: boolean) => void = () => {}): void {
    if (this.isStopping || !this.connection || this.connection.isClosed) return delivered(false);
    const id = this.pendingPermissions.get(requestID);
    if (!id) return delivered(false);
    const advertised = this.pendingPermissionOptions.get(requestID) ?? { validIDs: new Set<string>() };
    const outcome = this.permissionOutcome(optionID, advertised);
    if (!outcome) return delivered(false);
    this.connection.respond(id, outcome, (err) => {
      const succeeded = !err;
      if (succeeded && this.pendingPermissions.delete(requestID)) {
        this.pendingPermissionOptions.delete(requestID);
        this.emit({ type: "requestResolved", id: requestID });
      }
      delivered(succeeded);
    });
  }

  private isDeclineSentinel(optionID: string): boolean {
    return ["decline", "deny", "cancel", "reject", "reject_once"].includes(optionID.toLowerCase());
  }
  private permissionOutcome(optionID: string, advertised: PendingPermissionOptions): Json | null {
    if (advertised.validIDs.has(optionID)) return { outcome: { outcome: "selected", optionId: optionID } };
    if (!this.isDeclineSentinel(optionID)) return null;
    const rejectID = advertised.rejectOnceID ?? advertised.rejectAlwaysID;
    return rejectID
      ? { outcome: { outcome: "selected", optionId: rejectID } }
      : { outcome: { outcome: "cancelled" } };
  }

  answerQuestion(
    requestID: string,
    answers: Record<string, string[]>,
    written: Record<string, string> = {},
    delivered: (ok: boolean) => void = () => {},
  ): void {
    if (this.isStopping || !this.connection || this.connection.isClosed) return delivered(false);
    const pending = this.pendingQuestions.get(requestID);
    if (!pending) return delivered(false);
    let response: Json;
    const emptyAnswers = Object.values(answers).every((v) => v.length === 0) && Object.values(written).every((v) => !v.trim());
    if (emptyAnswers) response = pending.form ? { action: "cancel" } : { outcome: { outcome: "cancelled" } };
    else if (pending.form) {
      const accepted = acpQuestionFormResponse(pending.form, answers, written);
      if (!accepted) return delivered(false);
      response = accepted;
    } else {
      const selected = answers.q0?.[0];
      const optionID = selected ? pending.permissionOptions[selected] : undefined;
      if (!optionID) return delivered(false);
      response = { outcome: { outcome: "selected", optionId: optionID } };
    }
    this.connection.respond(pending.rpcID, response, (err) => {
      const succeeded = !err;
      if (succeeded && this.pendingQuestions.delete(requestID)) this.emit({ type: "requestResolved", id: requestID });
      delivered(succeeded);
    });
  }

  private cancelQuestions(): void {
    if (!this.connection) return;
    for (const [key, pending] of this.pendingQuestions) {
      const response = pending.form ? { action: "cancel" } : { outcome: { outcome: "cancelled" } };
      this.connection.respond(pending.rpcID, response);
      this.emit({ type: "requestResolved", id: key });
    }
    this.pendingQuestions.clear();
  }

  stop(): void {
    this.isStopping = true;
    this.promptGeneration = undefined;
    this.promptActive = false;
    this.promptPreparing = false;
    this.kimi?.updateWireTailerActivity();
    void this.kimi?.shutDownWire(true);
    if (this.cancelDeadline) clearTimeout(this.cancelDeadline);
    this.cancelDeadline = undefined;
    this.eventQueue.cancel();
    if (this.configuration.provider === "minimaxCode" && this.stopMiniMaxPermissionGuard()) {
      void this.miniMaxState.restorePromise?.catch(() => undefined);
    } else {
      void this.disposeTransport();
    }
  }

  async stopAndWait(timeoutMs = 5000): Promise<ChildCleanupResult | undefined> {
    this.stop();
    // A pre-0.7.7 MiniMax restore must finish while that CLI still answers;
    // closing the transport first would destroy the only connection able to
    // write the user's original mode back.
    if (this.configuration.provider === "minimaxCode" && this.miniMaxState.restorePromise) {
      await this.miniMaxState.restorePromise.catch(() => undefined);
      this.miniMaxState.restorePromise = undefined;
    }
    const cleanup = await Promise.race([
      this.disposeTransport(),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), timeoutMs)),
    ]);
    await this.eventQueue.drainCurrent();
    return cleanup;
  }

  private disposeTransport(): Promise<ChildCleanupResult> {
    if (!this.transport) return Promise.resolve({ pid: undefined, confirmed: true, exitCode: null, signal: null });
    this.closePromise ??= this.transport.dispose().finally(() => {
      this.connection?.markClosed("ACP session stopped");
      this.closePromise = undefined;
    });
    return this.closePromise;
  }

  private protocolFailure(error: Error): void {
    if (this.configuration.provider === "dsh" && isDshBridgeDisposed(error)) this.stop();
    this.connection?.failAllPending(error.message);
    if (!this.isStopping) this.enqueueEvent(() => {
      if (this.promptActive) this.finishPrompt(undefined, error);
      this.emit({ type: "exited", error: error.message });
    });
    void this.disposeTransport();
  }

  private acceptsSession(params: unknown): boolean {
    if (this.isStopping) return false;
    const expected = this.sessionID ?? this.expectedSessionID;
    return !!expected && str(obj(params)?.sessionId) === expected;
  }

  private enqueueEvent(operation: () => void | Promise<void>): void {
    this.eventQueue.enqueue(operation);
  }
  enqueueKimiEvent(operation: () => void | Promise<void>): void {
    this.enqueueEvent(operation);
  }
  finishKimiPrompt(stopReason?: string, error?: Error, generation?: string): void {
    this.finishPrompt(stopReason, error, generation);
  }
  private emit(event: AcpSessionEvent): void {
    this.onEvent?.(event);
  }

  async handleNotification(method: string, params: unknown): Promise<void> {
    if (method === "tivano/report_guard_ready" && this.configuration.provider === "dsh"
      && this.configuration.dshFinalReport && !this.isStopping && obj(params)?.version === 1) {
      this.dshReportGuardReady = true;
      return;
    }
    if (method !== "session/update" || !this.acceptsSession(params) || this.isReplaying) return;
    const update = obj(obj(params)?.update);
    if (!update) return;
    switch (str(update.sessionUpdate)) {
      case "agent_message_chunk": {
        const content = obj(update.content);
        if (str(content?.type) === "image") {
          this.promptProducedOutput = true;
          this.messageID = undefined;
          this.thoughtID = undefined;
          this.emit({ type: "toolUpdated", id: this.nextID("image"), update: { title: "Image", status: "completed", images: [content], kind: "other" } });
          return;
        }
        const text = str(content?.text);
        if (text === undefined) return;
        if (text) this.promptProducedOutput = true;
        this.thoughtID = undefined;
        const id = str(update.messageId) ? `message-${str(update.messageId)}` : this.messageID ?? this.nextID("message");
        this.messageID = id;
        this.emit({ type: "messageDelta", id, text });
        return;
      }
      case "agent_thought_chunk": {
        const text = str(obj(update.content)?.text);
        if (text === undefined) return;
        if (text) this.promptProducedOutput = true;
        const id = this.thoughtID ?? this.nextID("thought");
        this.thoughtID = id;
        this.emit({ type: "reasoningDelta", id, text });
        return;
      }
      case "tool_call": {
        const id = str(update.toolCallId);
        if (!id) return;
        this.promptProducedOutput = true;
        this.messageID = undefined;
        this.thoughtID = undefined;
        const merged = this.mergeToolDetails(update);
        if (this.isTodoCall(merged)) {
          this.todoToolCallIDs.add(id);
          const steps = this.todoSteps(merged);
          if (steps.length) this.emit({ type: "todos", steps });
          return;
        }
        const call = this.makeToolCall(merged);
        this.toolKinds.set(id, call.kind);
        this.emit({ type: "toolStarted", id, call });
        const initial = this.makeToolUpdate(merged);
        if (initial.output !== undefined || initial.status !== undefined || initial.images !== undefined)
          this.emit({ type: "toolUpdated", id, update: initial });
        return;
      }
      case "tool_call_update": {
        const id = str(update.toolCallId);
        if (!id) return;
        this.promptProducedOutput = true;
        const merged = this.mergeToolDetails(update);
        if (this.todoToolCallIDs.has(id) || this.isTodoCall(merged)) {
          this.todoToolCallIDs.add(id);
          const steps = this.todoSteps(merged);
          if (steps.length) this.emit({ type: "todos", steps });
          return;
        }
        this.emit({ type: "toolUpdated", id, update: this.makeToolUpdate(merged) });
        return;
      }
      case "plan":
        this.emit({ type: "todos", steps: parseAcpTodoItems(update.entries) });
        return;
      case "available_commands_update":
        this.emit({
          type: "commands",
          commands: arr(update.availableCommands).flatMap((value) => {
            const row = obj(value);
            const name = str(row?.name);
            return name && row ? [{ name, detail: str(row.description) ?? "" }] : [];
          }),
        });
        return;
      case "current_mode_update": {
        const previous = this.currentMode;
        this.currentMode = str(update.currentModeId);
        if (this.planMode && previous !== this.currentMode)
          this.emit({ type: "modeChanged", interaction: this.currentMode === this.planMode ? "plan" : "build" });
        return;
      }
      case "config_option_update": {
        const previousMode = this.currentMode;
        const options = arr(update.configOptions).map(obj).filter((v): v is Json => !!v);
        if (options.length) this.applyConfigOptions(options);
        if (this.planMode && previousMode !== this.currentMode)
          this.emit({ type: "modeChanged", interaction: this.currentMode === this.planMode ? "plan" : "build" });
        return;
      }
      case "session_info_update": {
        const title = trimmed(update.title);
        if (title) this.emit({ type: "title", title });
        return;
      }
      case "usage_update": {
        const used = int(update.used);
        const size = int(update.size);
        if (used !== undefined && used >= 0 && size !== undefined && size > 0)
          this.emit({ type: "usage", usedTokens: used, windowTokens: size });
        return;
      }
      default:
        return;
    }
  }

  handleRequest(id: AcpRpcId, method: string, params: unknown): void {
    const key = acpRpcIdKey(id);
    if (method === "elicitation/create" && this.capabilities.supportsFormElicitation) {
      if (this.isStopping || !this.sessionID || (obj(params)?.sessionId !== undefined && !this.acceptsSession(params))) {
        this.connection?.respond(id, { action: "cancel" });
        return;
      }
      const form = parseAcpQuestionForm(params);
      if (!form) {
        this.emit({ type: "notice", level: "warning", message: this.capabilities.declinedFormElicitationMessage });
        this.connection?.respondError(id, -32602, "Unsupported question form");
        return;
      }
      this.pendingQuestions.set(key, { rpcID: id, form, permissionOptions: {} });
      this.emit({ type: "question", request: { id: key, questions: form.questions } });
      return;
    }
    if (method !== "session/request_permission") {
      this.connection?.respondError(id, -32601, "Method not found");
      return;
    }
    if (!this.acceptsSession(params) || this.isReplaying) {
      this.connection?.respond(id, { outcome: { outcome: "cancelled" } });
      return;
    }
    const options = arr(obj(params)?.options).map(obj).filter((v): v is Json => !!v);
    const toolCall = this.mergeToolDetails(obj(obj(params)?.toolCall) ?? {});
    const call = this.makeToolCall(toolCall);
    const isQuestion = this.configuration.provider === "kimi" && isKimiPermissionQuestion(toolCall, options);
    const isPlan = this.configuration.provider === "kimi" && isKimiPermissionPlan(options);
    if (isQuestion) {
      const parsed = makeKimiPermissionQuestion({
        key,
        title: call.title,
        detail: call.detail ?? this.permissionDetail(toolCall),
        options,
      });
      if (parsed) {
        this.pendingQuestions.set(key, { rpcID: id, form: null, permissionOptions: parsed.optionIDs });
        this.emit({ type: "question", request: parsed.request });
        return;
      }
    }
    const automatic = !isPlan && !isQuestion ? this.automaticOption(call.kind, toolCall, options) : undefined;
    if (automatic) {
      this.connection?.respond(id, { outcome: { outcome: "selected", optionId: automatic } });
      return;
    }
    const otherOptions: AcpApprovalOption[] = [];
    const rejectOnceOptions: AcpApprovalOption[] = [];
    const rejectAlwaysOptions: AcpApprovalOption[] = [];
    const validIDs = new Set<string>();
    let rejectOnceID: string | undefined;
    let rejectAlwaysID: string | undefined;
    for (const option of options) {
      const optionID = str(option.optionId);
      if (!optionID) continue;
      validIDs.add(optionID);
      const title = str(option.name) ?? optionID;
      switch (str(option.kind)) {
        case "allow_always": otherOptions.push({ id: optionID, title, role: "approveAlways" }); break;
        case "reject_once":
          rejectOnceID ??= optionID;
          rejectOnceOptions.push({ id: optionID, title, role: "decline" });
          break;
        case "reject_always":
          rejectAlwaysID ??= optionID;
          rejectAlwaysOptions.push({ id: optionID, title, role: "decline" });
          break;
        default: otherOptions.push({ id: optionID, title, role: "approve" });
      }
    }
    this.pendingPermissions.set(key, id);
    this.pendingPermissionOptions.set(key, {
      validIDs,
      ...(rejectOnceID ? { rejectOnceID } : {}),
      ...(rejectAlwaysID ? { rejectAlwaysID } : {}),
    });
    const kind = isPlan ? "plan" : call.kind === "command" ? "command" : call.kind === "edit" ? "fileChange" : "tool";
    this.emit({
      type: "approval",
      request: {
        id: key,
        kind,
        title: call.title,
        ...(call.detail || this.permissionDetail(toolCall) ? { detail: call.detail ?? this.permissionDetail(toolCall)! } : {}),
        options: [...otherOptions, ...rejectOnceOptions, ...rejectAlwaysOptions],
        ...(str(toolCall.toolCallId) ? { toolItemID: str(toolCall.toolCallId)! } : {}),
      },
    });
  }

  private permissionDetail(toolCall: Json): string | undefined {
    const text = arr(toolCall.content).flatMap((block) => str(obj(obj(block)?.content)?.text) ?? []).join("\n");
    return text || undefined;
  }

  private static permissionPathKeys = [
    "filePath", "file_path", "path", "file", "notebook_path", "target_file", "targetFile",
    "directory", "dir", "root", "cwd", "search_path", "searchPath", "target_dir", "targetDir",
    "AbsolutePath", "SearchPath", "TargetFile", "DirectoryPath",
  ];
  private toolCallPaths(toolCall: Json | undefined): string[] {
    if (!toolCall) return [];
    const paths: string[] = [];
    for (const location of arr(toolCall.locations)) {
      const path = trimmed(obj(location)?.path);
      if (path) paths.push(path);
    }
    const rawInput = obj(toolCall.rawInput);
    if (rawInput) for (const key of AcpSession.permissionPathKeys) {
      const path = trimmed(rawInput[key]);
      if (path) paths.push(path);
    }
    return paths;
  }
  private canonicalPath(rawPath: string): string {
    return resolve(this.workingDirectory, rawPath.trim());
  }
  private areToolPathsAllowed(toolCall: Json | undefined): boolean {
    const paths = this.toolCallPaths(toolCall);
    if (!paths.length) return true;
    const roots = [this.workingDirectory, ...(this.configuration.additionalDirectories ?? [])]
      .filter(Boolean)
      .map((root) => resolve(root));
    if (!roots.length) return false;
    return paths.every((raw) => {
      const target = this.canonicalPath(raw);
      return roots.some((root) => {
        const rel = relative(root, target);
        return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
      });
    });
  }

  private automaticOption(kind: ToolKind, toolCall: Json | undefined, options: Json[]): string | undefined {
    if (this.configuration.deniesShell && kind === "command") return undefined;
    let automatic = false;
    if (this.runtimeMode === "fullAccess") automatic = true;
    else if (this.runtimeMode === "autoAcceptEdits")
      automatic = ["edit", "read", "search"].includes(kind) && this.areToolPathsAllowed(toolCall);
    else if (this.runtimeMode === "auto" && this.capabilities.autoApprovesReadOnlyShell) {
      if (kind === "command") {
        const command = str(obj(toolCall?.rawInput)?.command);
        if (!command || !shellReadOnlyApprovalAllows(command)) return undefined;
        return options.find((o) => str(o.kind) === "allow_once") ? str(options.find((o) => str(o.kind) === "allow_once")!.optionId) : undefined;
      }
      automatic = ["edit", "read", "search"].includes(kind) && this.areToolPathsAllowed(toolCall);
    }
    if (!automatic) return undefined;
    const allow = options.find((o) => str(o.kind) === "allow_once") ?? options.find((o) => str(o.kind) === "allow_always");
    return allow ? str(allow.optionId) : undefined;
  }

  private finishPrompt(stopReason?: string, error?: Error, generation?: string, usage?: unknown): void {
    if (!this.promptActive || (generation !== undefined && this.promptGeneration !== generation)) return;
    this.promptActive = false;
    this.promptPreparing = false;
    const suppressKimiEmpty = this.kimi?.suppressesEmptyTurnFailure === true;
    const kimiFailureOutcome = this.kimi?.turnFailureOutcome();
    this.kimi?.resetTurnTracking();
    this.kimi?.updateWireTailerActivity();
    this.kimi?.pruneDetachedToolStateIfIdle();
    this.promptGeneration = undefined;
    if (this.cancelDeadline) clearTimeout(this.cancelDeadline);
    this.cancelDeadline = undefined;
    this.todoToolCallIDs.clear();
    this.toolKinds.clear();
    this.toolInputs.clear();
    if (this.connection && !this.connection.isClosed) {
      this.cancelQuestions();
      for (const [, id] of this.pendingPermissions)
        this.connection.respond(id, { outcome: { outcome: "cancelled" } });
    }
    const resolved = [...this.pendingPermissions.keys(), ...this.pendingQuestions.keys()];
    this.pendingPermissions.clear();
    this.pendingPermissionOptions.clear();
    this.pendingQuestions.clear();
    for (const key of resolved) this.emit({ type: "requestResolved", id: key });
    const usageObject = obj(usage);
    if (this.configuration.provider === "minimaxCode" && usageObject) {
      const spend = miniMaxTokenSpend(usageObject);
      if (spend) this.emit({
        type: "tokenSpend",
        totalTokens: spend.totalTokens,
        ...(spend.inputTokens !== undefined ? { inputTokens: spend.inputTokens } : {}),
        ...(spend.outputTokens !== undefined ? { outputTokens: spend.outputTokens } : {}),
        ...(spend.cachedInputTokens !== undefined ? { cachedInputTokens: spend.cachedInputTokens } : {}),
        ...(this.currentModel ? { model: this.currentModel } : {}),
      });
    } else if (this.capabilities.reportsTurnUsage && usageObject) {
      const inputTokens = int(usageObject.inputTokens);
      const outputTokens = int(usageObject.outputTokens);
      const cachedRead = int(usageObject.cachedReadTokens);
      const cachedWrite = int(usageObject.cachedWriteTokens);
      const reported = int(usageObject.totalTokens) ?? 0;
      const total = reported > 0
        ? reported
        : (inputTokens ?? 0) + (outputTokens ?? 0) + (cachedRead ?? 0) + (cachedWrite ?? 0);
      if (total > 0) this.emit({
        type: "tokenSpend",
        totalTokens: total,
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(cachedRead !== undefined ? { cachedInputTokens: cachedRead } : {}),
        ...(this.currentModel ? { model: this.currentModel } : {}),
      });
    }
    if (this.cancelRequested || stopReason === "cancelled") this.emit({ type: "turnCompleted", status: "interrupted" });
    else if (error) this.emit({ type: "turnCompleted", status: "failed", error: this.promptErrorText(error) });
    else if (stopReason === "refusal") this.emit({ type: "turnCompleted", status: "failed", error: "The agent declined this request." });
    else if (this.configuration.provider === "kimi" && kimiFailureOutcome)
      this.emit({ type: "turnCompleted", status: "failed", error: kimiFailureOutcome });
    else if (this.configuration.provider === "kimi" && !this.promptProducedOutput && !suppressKimiEmpty)
      this.emit({ type: "turnCompleted", status: "failed", error: this.kimi!.emptyOrFailedTurnMessage() });
    else if (this.configuration.provider === "minimaxCode" && stopReason !== "end_turn") {
      this.emit({
        type: "turnCompleted",
        status: "failed",
        error: stopReason === "max_tokens" || stopReason === "max_turn_requests"
          ? "MiniMax Code stopped at a limit before completing the turn."
          : "MiniMax Code returned an invalid ACP result.",
      });
    } else this.emit({ type: "turnCompleted", status: "completed" });
    if (this.configuration.provider === "dsh" && error && isDshBridgeDisposed(error)) this.stop();
    if (this.configuration.provider === "minimaxCode" && (this.cancelRequested || error || stopReason !== "end_turn")) this.stop();
    this.cancelRequested = false;
  }

  private promptErrorText(error: Error): string {
    if (this.configuration.provider === "kimi" && error instanceof AcpRpcError && error.code === -32000 && /auth/i.test(error.message))
      return kimiLoginRequiredMessage;
    if (this.configuration.provider === "minimaxCode" && error instanceof AcpRpcError)
      return miniMaxFailure(error, "session/prompt");
    if (this.configuration.provider === "dsh") return dshFailure(error);
    if (error instanceof AcpRpcError && this.capabilities.unauthenticatedMessage && error.code === -32000
      && (this.configuration.provider === "commandcode" ? isCommandCodeUnauthenticated(error) : /auth/i.test(error.message)))
      return this.capabilities.unauthenticatedMessage;
    if (error instanceof AcpRpcError && this.capabilities.emitsUsageLimitErrors) {
      const limit = commandCodeUsageLimitFailure(error);
      if (limit) {
        this.emit({ type: "usageLimit", ...(limit.resetsAt !== undefined ? { resetsAt: limit.resetsAt } : {}) });
        return limit.message;
      }
    }
    return error.message;
  }

  private handleMiniMaxClose(): boolean {
    if (this.configuration.provider !== "minimaxCode") return false;
    this.connection?.markClosed(MINIMAX_CLOSE_MESSAGE);
    if (this.miniMaxState.permissionGuarded) {
      this.miniMaxState.permissionGuarded = false;
      MiniMaxPermissionGuard.end(this, this.configuration.stateDirectory);
    }
    if (this.isStarting || this.isStopping) return true;
    if (this.promptActive) this.finishPrompt(undefined, new AcpSessionError(MINIMAX_CLOSE_MESSAGE));
    else this.emit({ type: "exited", error: MINIMAX_CLOSE_MESSAGE });
    return true;
  }

  private handleClose(tail: string): void {
    if (this.holdsClose) {
      this.heldCloseTail = tail;
      return;
    }
    if (this.handleMiniMaxClose()) return;
    const lines = lastTextLines(tail);
    this.connection?.markClosed(lines ?? "The agent process exited.");
    if (this.configuration.provider === "kimi") void this.kimi?.shutDownWire(false);
    if (this.promptActive)
      this.finishPrompt(undefined, new AcpSessionError(lines ?? "The agent exited."));
    if (!this.isStopping) this.emit({ type: "exited", ...(lines ? { error: lines } : {}) });
  }

  private nextID(prefix: string): string {
    this.counter += 1;
    return `${prefix}-${this.counter}-${Math.random().toString(16).slice(2, 10)}`;
  }

  private isTodoTitle(title: string): boolean {
    const text = title.trim().toLowerCase();
    if (["todo", "todos", "todowrite", "todo_write", "todo write", "write todos"].includes(text)) return true;
    for (const suffix of [" todos", " todo"]) {
      if (!text.endsWith(suffix)) continue;
      const count = text.slice(0, -suffix.length).trim();
      if (count && /^\d+$/.test(count)) return true;
    }
    return false;
  }
  private isTodoCall(update: Json): boolean {
    if (obj(update.rawInput)?.todos !== undefined) return true;
    const title = str(update.title);
    return title ? this.isTodoTitle(title) : false;
  }
  private todoSteps(update: Json): TodoStep[] {
    let steps = parseAcpTodoItems(obj(update.rawInput)?.todos);
    if (steps.length) return steps;
    steps = parseAcpTodoItems(obj(update.rawOutput)?.todos);
    if (steps.length) return steps;
    for (const blockValue of arr(update.content)) {
      const block = obj(blockValue);
      if (str(block?.type) !== "content") continue;
      const text = str(obj(block?.content)?.text);
      if (!text) continue;
      try {
        const parsed = JSON.parse(text) as unknown;
        steps = parseAcpTodoItems(obj(parsed)?.todos ?? parsed);
        if (steps.length) return steps;
      } catch {}
    }
    const raw = obj(update.rawOutput);
    if (raw) for (const key of ["output", "stdout", "text"]) {
      const text = str(raw[key]);
      if (!text) continue;
      try {
        const parsed = JSON.parse(text) as unknown;
        steps = parseAcpTodoItems(obj(parsed)?.todos ?? parsed);
        if (steps.length) return steps;
      } catch {}
    }
    return [];
  }

  private diffs(content: unknown): { path: string; old: string; new: string }[] {
    return arr(content).flatMap((blockValue) => {
      const block = obj(blockValue);
      if (str(block?.type) !== "diff" || !str(block?.path)) return [];
      return [{
        path: relativePath(str(block?.path)!, this.workingDirectory),
        old: str(block?.oldText) ?? "",
        new: str(block?.newText) ?? "",
      }];
    });
  }

  private makeToolCall(updateValue: Json): AcpToolCall {
    const kind = this.toolKind(updateValue);
    const raw = obj(updateValue.rawInput) ?? {};
    const locationPath = str(obj(arr(updateValue.locations)[0])?.path);
    const location = locationPath ? relativePath(locationPath, this.workingDirectory) : undefined;
    const pathKeys = ["filePath", "file_path", "path", "file", "notebook_path", "target_file", "targetFile"];
    const rawPath = firstStringIn(raw, pathKeys);
    const path = rawPath ? relativePath(rawPath, this.workingDirectory) : location;
    const title = subjectFromTitle(updateValue.title, kind);
    let callTitle = title;
    let detail: string | undefined;
    switch (kind) {
      case "command": callTitle = str(raw.command) ?? title; break;
      case "read":
      case "edit": callTitle = path ?? title; break;
      case "search": {
        const pattern = firstStringIn(raw, ["pattern", "query", "glob", "regex", "search"]);
        callTitle = pattern ?? (title || (path ?? ""));
        if ((pattern || title) && path && path !== this.workingDirectory && path !== callTitle) detail = path;
        break;
      }
      case "web": callTitle = firstStringIn(raw, ["url", "query", "prompt"]) ?? title; break;
      default:
        callTitle = title;
        if (path && path !== this.workingDirectory && path !== callTitle) detail = path;
    }
    if (!callTitle) callTitle = path ?? fallbackTitle(kind);
    const edits = this.diffs(updateValue.content);
    return {
      kind,
      title: callTitle,
      ...(detail ? { detail } : {}),
      ...(edits.length ? { edits } : {}),
      ...(updateValue.status ? { status: toolStatus(updateValue.status) } : {}),
    };
  }

  private makeToolUpdate(updateValue: Json): AcpToolUpdate {
    const kind = this.toolKind(updateValue);
    const result: AcpToolUpdate = { kind };
    const title = subjectFromTitle(updateValue.title, kind);
    if (title && !isBareToolName(title) && !Object.values(["run command", "read file", "edit file", "write file", "search", "fetch", "tool", "agent", "file", "files"]).includes(title.toLowerCase()))
      result.title = title;
    const command = str(obj(updateValue.rawInput)?.command);
    if (command) result.title = command;
    if ((kind === "read" || kind === "edit") && result.title === undefined) {
      const path = str(obj(arr(updateValue.locations)[0])?.path);
      if (path) {
        const rel = relativePath(path, this.workingDirectory);
        if (rel !== this.workingDirectory) result.title = rel;
      }
    }
    if (updateValue.status !== undefined) result.status = toolStatus(updateValue.status);
    const edits = this.diffs(updateValue.content);
    if (edits.length) result.edits = edits;
    let output = arr(updateValue.content).flatMap((blockValue) => {
      const block = obj(blockValue);
      const type = str(block?.type);
      if (type === "content") return str(obj(block?.content)?.text) ?? [];
      if (type === "text") return str(block?.text) ?? [];
      return [];
    }).join("\n");
    const raw = obj(updateValue.rawOutput);
    if (this.configuration.provider === "minimaxCode") {
      const rawOutput = miniMaxRawToolOutput(updateValue.rawOutput);
      if (!output && rawOutput) output = rawOutput;
    }
    if (raw) {
      if (!output) output = [str(raw.stdout), str(raw.stderr), str(raw.output)].filter((v): v is string => !!v).join("\n");
      const exitCode = int(raw.exitCode) ?? int(obj(raw.metadata)?.exit);
      if (exitCode !== undefined) result.exitCode = exitCode;
    }
    if (this.configuration.provider === "dsh" && result.exitCode === undefined) {
      const exitCode = dshBashExitCode(str(updateValue.title), str(updateValue.status), output);
      if (exitCode !== undefined) result.exitCode = exitCode;
    }
    if (output && output !== "(no output)") result.output = output;
    if (result.exitCode !== undefined && result.exitCode !== 0 && result.status === "completed") result.status = "failed";
    return result;
  }

  private mergeToolDetails(updateValue: Json): Json {
    const id = str(updateValue.toolCallId);
    if (!id) return updateValue;
    const merged: Json = { ...updateValue };
    const known = this.toolInputs.get(id);
    if (!str(merged.title) && known) merged.title = known.title;
    const incoming = obj(merged.rawInput);
    if (incoming && obj(known?.rawInput)) merged.rawInput = { ...obj(known!.rawInput), ...incoming };
    else if (!merged.rawInput) merged.rawInput = known?.rawInput;
    this.toolKinds.set(id, this.toolKind(merged));
    this.toolInputs.set(id, { title: str(merged.title) ?? "", rawInput: merged.rawInput });
    return merged;
  }

  private toolKind(updateValue: Json): ToolKind {
    const explicit = explicitKind(updateValue.kind);
    if (explicit !== "other") return explicit;
    const id = str(updateValue.toolCallId);
    const cached = id ? this.toolKinds.get(id) : undefined;
    if (cached && cached !== "other") return cached;
    const inferred = inferredToolKind(updateValue.title ?? (id ? this.toolInputs.get(id)?.title : undefined));
    if (inferred !== "other") return inferred;
    return inferredToolKind(updateValue.name);
  }
}
