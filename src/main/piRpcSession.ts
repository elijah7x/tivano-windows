// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Line-framed Pi RPC session translated from Tivano for macOS v3.5.1
// (3a5aed4f306ca57c5dbfa5cc364acc53d78a9e7b):
//   Tivano/Services/Providers/PiRPCSession.swift
//   Tivano/Services/Providers/PiSession.swift
//   Tivano/Services/Providers/ExternalPiSession.swift
//   Tivano/Core/Support/RPCChannel.swift
// The Windows transport remains the repository's bounded stdio transport;
// provider payload bytes, frame ordering and session state follow the Swift
// state machine. No real CLI, credential or network access happens in tests.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type {
  CodexModelOption,
  CodexQuestion,
  InteractionMode,
  RuntimeMode,
  ToolKind,
  TodoStep,
} from "../shared/types";
import * as UsageLimitSignal from "./usageLimit";
import { parsePiUsageSnapshot, PI_USAGE_STATUS_KEY, type PiUsageSnapshot } from "../shared/piUsage";
import {
  installOmpGateExtension,
  installPiGateExtension,
  isPiThinkingLevel,
  PI_THINKING_LEVELS,
  piGateDirectory,
  writeOmpLaunchSettings,
  writePiGate,
} from "./piRuntimeConfig";
import {
  NdjsonLineDecoder,
  ProtocolError,
  encodeJsonLine,
  type SizedWireFrame,
  type WireCodec,
  type WireFeedResult,
} from "./stdioFrames";
import {
  DEFAULT_TRANSPORT_LIMITS,
  StdioTransport,
  type SpawnImpl,
  type SpawnSpec,
  type TransportLimits,
} from "./stdioTransport";
import type { ChildCleanupResult } from "./provider";

type Json = Record<string, unknown>;
const obj = (value: unknown): Json | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : undefined;
const arr = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const str = (value: unknown): string | undefined => typeof value === "string" ? value : undefined;
const numberValue = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;
const intValue = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) ? value : undefined;
const numValue = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;
const boolValue = (value: unknown): boolean | undefined => typeof value === "boolean" ? value : undefined;
const trimmed = (value: unknown): string | undefined => {
  const text = str(value)?.trim();
  return text ? text : undefined;
};

export class PiSessionError extends Error {
  constructor(message: string, readonly code = "PI_SESSION_FAILED") {
    super(message);
    this.name = "PiSessionError";
  }
}

/** Pi/omp JSONL wire object. Unlike the synthetic test envelope this protocol
 *  is deliberately open-ended; validation happens at the semantic consumer. */
export type PiWireMessage = Record<string, unknown>;

export class PiWireCodec implements WireCodec<PiWireMessage> {
  private readonly lines: NdjsonLineDecoder;
  constructor(maxFrameBytes: number) {
    this.lines = new NdjsonLineDecoder({ maxFrameBytes });
  }
  get pendingBytes(): number {
    return this.lines.pendingBytes;
  }
  feed(chunk: Uint8Array): PiWireMessage[] {
    const result = this.feedResult(chunk);
    if (result.error) throw result.error;
    return result.frames.map((entry) => entry.frame);
  }
  feedResult(chunk: Uint8Array): WireFeedResult<PiWireMessage> {
    const decoded = this.lines.feedResult(chunk);
    const frames: SizedWireFrame<PiWireMessage>[] = [];
    for (const line of decoded.lines) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line.text);
      } catch {
        return { frames, error: new ProtocolError("Pi frame is not valid JSON", "BAD_JSON") };
      }
      if (!obj(parsed))
        return { frames, error: new ProtocolError("Pi frame is not a JSON object", "BAD_ENVELOPE") };
      frames.push({ frame: parsed as PiWireMessage, byteLength: line.byteLength });
    }
    return decoded.error ? { frames, error: decoded.error } : { frames };
  }
  finish(): void {
    this.lines.finish();
  }
  encode(frame: PiWireMessage, maxFrameBytes: number): Buffer {
    return encodeJsonLine(frame, maxFrameBytes);
  }
}

export interface PiPromptImage {
  mimeType: string;
  data: string;
}

export interface PiTurnInput {
  text: string;
  images?: readonly PiPromptImage[];
  model?: string;
  effort?: string;
  runtimeMode: RuntimeMode;
  interactionMode: InteractionMode;
  isFinalReport?: boolean;
}

export interface PiSessionConfiguration {
  provider: "pi" | "omp";
  executable: string;
  /** Native-launcher arguments (for example Pi's installed cli.js after node.exe). */
  argsPrefix?: string[];
  workingDirectory: string;
  environment: Record<string, string>;
  resumeID?: string;
  model?: string;
  effort?: string;
  runtimeMode: RuntimeMode;
  interactionMode: InteractionMode;
  appendSystemPrompt?: string;
  /** Ephemeral sessions never receive the persistent usage-cache path. */
  ephemeral?: boolean;
  /** Product-owned support root for the gate extension and per-session gate files. */
  supportDirectory: string;
}

export interface PiApprovalOption {
  id: string;
  title: string;
  role: "approve" | "approveAlways" | "decline";
}
export interface PiApprovalEvent {
  id: string;
  kind: "command" | "fileChange" | "tool" | "plan" | "permissions";
  title: string;
  detail?: string;
  reason?: string;
  options: PiApprovalOption[];
  toolItemID?: string;
  grantScope?: string;
}
export interface PiToolCall {
  kind: ToolKind;
  title: string;
  detail?: string;
  edits?: { path: string; old: string; new: string }[];
}
export interface PiToolUpdate {
  output?: string;
  status: "running" | "completed" | "failed" | "declined";
  exitCode?: number;
  edits?: { path: string; old: string; new: string }[];
}

export type PiSessionEvent =
  | { type: "sessionReady"; sessionID: string }
  | { type: "turnStarted"; providerTurnID?: string | undefined }
  | { type: "messageDelta"; id: string; text: string }
  | { type: "messageCompleted"; id: string; text: string }
  | { type: "reasoningDelta"; id: string; text: string }
  | { type: "reasoningCompleted"; id: string; text: string }
  | { type: "planCompleted"; id: string; markdown: string }
  | { type: "toolStarted"; id: string; call: PiToolCall }
  | { type: "toolOutput"; id: string; text: string }
  | { type: "toolUpdated"; id: string; update: PiToolUpdate }
  | { type: "commands"; commands: { name: string; detail: string }[] }
  | { type: "todos"; steps: TodoStep[] }
  | { type: "contextUsageCleared" }
  | { type: "title"; title: string }
  | { type: "approval"; request: PiApprovalEvent }
  | { type: "question"; request: { id: string; questions: CodexQuestion[] } }
  | { type: "requestResolved"; id: string }
  | { type: "usage"; usedTokens: number; windowTokens?: number | undefined }
  | { type: "piUsage"; snapshot: PiUsageSnapshot | undefined }
  | { type: "sessionCost"; costUSD: number }
  | { type: "tokenSpend"; totalTokens: number; inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; model?: string }
  | { type: "usageLimit"; resetsAt?: number | undefined }
  | { type: "notice"; level: "info" | "warning" | "error"; message: string }
  | { type: "turnCompleted"; status: "completed" | "failed" | "interrupted"; error?: string }
  | { type: "exited"; error?: string };

export interface PiSessionOptions {
  spawnImpl?: SpawnImpl;
  makeSpawnSpec?: (configuration: PiSessionConfiguration, args: string[]) => SpawnSpec;
  transportLimits?: Partial<TransportLimits>;
  requestTimeoutMs?: number;
}

function bounded(text: string, max = 16_000): string {
  return text.length > max ? text.slice(-max) : text;
}

function contentText(value: unknown): string {
  if (typeof value === "string") return value;
  const row = obj(value);
  const content = row?.content ?? value;
  if (!Array.isArray(content)) return "";
  return content.map((block) => {
    const item = obj(block);
    return item?.type === "text" ? str(item.text) ?? "" : "";
  }).join("");
}

function unwrapShell(command: string): string {
  const text = command.trim();
  for (const prefix of ["/bin/zsh -lc ", "/bin/bash -lc ", "bash -lc ", "zsh -lc ", "/bin/sh -c ", "sh -c "]) {
    if (!text.startsWith(prefix)) continue;
    let rest = text.slice(prefix.length);
    const quote = rest[0];
    if (rest.length >= 2 && (quote === "'" || quote === '"') && rest.endsWith(quote)) {
      rest = rest.slice(1, -1);
      if (quote === "'") rest = rest.replaceAll("'\\''", "'");
    }
    return rest;
  }
  return text;
}

function relativePath(path: string, root: string): string {
  if (!isAbsolute(path)) return path;
  const rel = relative(root, path).replace(/\\/g, "/");
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path;
}

function diffStats(diff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) additions++;
    else if (line.startsWith("-")) deletions++;
  }
  return { additions, deletions };
}

function unifiedDiff(path: string, oldText: string, newText: string, omitEmptyLines = false): { path: string; old: string; new: string } {
  const oldLines = oldText.split("\n").filter((line) => !omitEmptyLines || line.length > 0);
  const newLines = newText.split("\n").filter((line) => !omitEmptyLines || line.length > 0);
  const body = [...oldLines.map((line) => `-${line}`), ...newLines.map((line) => `+${line}`)];
  return { path, old: oldText, new: [`--- a/${path}`, `+++ b/${path}`, ...body].join("\n") };
}

class StreamedTextTracker {
  private messageCounter = 0;
  private thinkingCounter = 0;
  currentMessageID: string | undefined;
  currentThinkingID: string | undefined;
  messageText = "";
  thinkingText = "";
  constructor(private readonly launchID: string) {}
  startMessage(): void {
    this.messageCounter++;
    this.currentMessageID = `${this.launchID}-m-${this.messageCounter}`;
    this.messageText = "";
  }
  appendMessage(delta: string): string {
    if (!this.currentMessageID) this.startMessage();
    this.messageText += delta;
    return this.currentMessageID!;
  }
  endMessage(): void {
    this.currentMessageID = undefined;
    this.messageText = "";
  }
  resetThinking(): void {
    this.thinkingCounter++;
    this.currentThinkingID = `${this.launchID}-t-${this.thinkingCounter}`;
    this.thinkingText = "";
  }
  appendThinking(delta: string): string {
    if (!this.currentThinkingID) this.resetThinking();
    this.thinkingText += delta;
    return this.currentThinkingID!;
  }
  endThinking(): void {
    this.currentThinkingID = undefined;
    this.thinkingText = "";
  }
}

interface PendingResponse {
  timer: NodeJS.Timeout;
  resolve: (value: PiWireMessage | null) => void;
}

interface PendingApproval extends PiApprovalEvent {
  grantScope?: string;
}

/** One long-lived Pi RPC process. The public methods mirror PiSession's
 *  lifecycle, turn preparation, approval/question answers, compaction and
 *  shutdown; subprocess teardown proof remains StdioTransport's job. */
export class PiRpcSession {
  onEvent: ((event: PiSessionEvent) => void) | undefined;
  transport: StdioTransport<PiWireMessage> | null = null;
  sessionID: string | undefined;
  private started = false;
  private stopped = false;
  private stopping = false;
  private runtimeMode: RuntimeMode;
  private interactionMode: InteractionMode;
  private model: string | undefined;
  private effort: string | undefined;
  private contextWindow: number | undefined;
  private gateFile: string | undefined;
  private settingsFile: string | undefined;
  private defaultModel: string | undefined;
  private activeModel: string | undefined;
  private promptID: string | undefined;
  private turnActive = false;
  private supportsUsageRefresh = false;
  private lastUsageRefreshRequestAt = 0;
  private preparation: symbol | undefined;
  private interruptRequested = false;
  private readonly launchID = randomUUID().slice(0, 8);
  private readonly stream: StreamedTextTracker;
  private pendingApprovals = new Map<string, PendingApproval>();
  private pendingQuestions = new Map<string, string>();
  private sessionGrants = new Set<string>();
  private toolNames = new Map<string, string>();
  private toolInputs = new Map<string, unknown>();
  private editSnapshots = new Map<string, string>();
  private turnError: string | undefined;
  private lastReplyText = "";
  private turnCounter = 0;
  private isFinalReport = false;
  private readonly runningTools: string[] = [];
  private readonly toolsAwaitingAnswer = new Map<string, string>();
  private readonly hiddenCalls = new Set<string>();
  private failureErrorID: number | undefined;
  private failureStatus: number | undefined;
  private readonly failureTexts: string[] = [];
  private isRenaming = false;
  private commandOutputCounter = 0;
  private pendingResponses = new Map<string, PendingResponse>();
  private requestCounter = 0;
  private launchError: string | undefined;

  constructor(
    readonly configuration: PiSessionConfiguration,
    private readonly options: PiSessionOptions = {},
  ) {
    this.runtimeMode = configuration.runtimeMode;
    this.interactionMode = configuration.interactionMode;
    this.model = configuration.model;
    this.effort = configuration.effort;
    this.sessionID = configuration.resumeID || undefined;
    this.stream = new StreamedTextTracker(this.launchID);
  }

  get isRunning(): boolean {
    return this.started && !this.stopped && this.transport !== null && !this.transport.exited && !this.transport.closed;
  }
  get isStarting(): boolean {
    return !this.started && !this.stopped && this.transport !== null && !this.transport.closed;
  }
  get isStopping(): boolean {
    return this.stopping;
  }
  get workingDirectory(): string {
    return this.configuration.workingDirectory;
  }
  private get isOmp(): boolean {
    return this.configuration.provider === "omp";
  }

  private spawnSpec(args: string[]): SpawnSpec {
    if (this.options.makeSpawnSpec) return this.options.makeSpawnSpec(this.configuration, args);
    return {
      executable: this.configuration.executable,
      args: [...this.configuration.argsPrefix ?? [], ...args],
      cwd: this.configuration.workingDirectory,
      env: this.configuration.environment,
    };
  }

  private emit(event: PiSessionEvent): void {
    try {
      this.onEvent?.(event);
    } catch {
      // Provider event consumers are adapter code; a throwing consumer must
      // never corrupt the wire state machine.
    }
  }

  private writeGate(finalReport: boolean): void {
    if (!this.gateFile) throw new PiSessionError("PI_NOT_RUNNING", "PI_NOT_RUNNING");
    writePiGate(this.gateFile, {
      runtimeMode: this.runtimeMode,
      interactionMode: this.interactionMode,
      finalReport,
      systemPrompt: this.configuration.appendSystemPrompt?.trim() ?? "",
      ...(this.isOmp
        ? { extra: { allowTask: this.runtimeMode === "fullAccess" && this.interactionMode !== "plan" && !finalReport } }
        : {}),
    });
  }

  private validateOmpSelection(model: string | undefined, effort: string | undefined): void {
    if (!this.isOmp) return;
    if (model && model !== "default") {
      const slash = model.indexOf("/");
      if (slash <= 0 || slash === model.length - 1)
        throw new PiSessionError(`omp could not switch to ${model}.`, "PI_MODEL_UNAVAILABLE");
    }
    if (effort && !isPiThinkingLevel(effort))
      throw new PiSessionError("omp could not change its thinking level.", "PI_EFFORT_UNAVAILABLE");
  }

  private async selectOmpModel(selection: string | undefined, preparation?: symbol): Promise<void> {
    const wanted = selection?.trim() || "default";
    const selector = wanted === "default" ? this.defaultModel : wanted;
    if (!selector)
      throw new PiSessionError("omp could not resolve its configured default model. Select a specific model and try again.", "PI_MODEL_UNAVAILABLE");
    if (selector === this.activeModel) {
      this.model = wanted;
      return;
    }
    const slash = selector.indexOf("/");
    if (slash <= 0 || slash === selector.length - 1)
      throw new PiSessionError(`omp could not switch to ${wanted}.`, "PI_MODEL_UNAVAILABLE");
    const response = await this.request({
      type: "set_model",
      provider: selector.slice(0, slash),
      modelId: selector.slice(slash + 1),
    });
    if (preparation && !this.continuePreparation(preparation)) throw new PiSessionError("PI_PREPARATION_CANCELLED", "PI_CANCELLED");
    if (!response || response.success === false)
      throw new PiSessionError(`omp could not switch to ${wanted}. ${str(response?.error) ?? ""}`.trim(), "PI_MODEL_UNAVAILABLE");
    this.activeModel = selector;
    this.model = wanted;
    const responseData = obj(response.data) ?? response;
    const window = intValue(responseData.contextWindow);
    if (window !== undefined) this.contextWindow = window;
  }

  private prepareLaunch(): { args: string[]; env: Record<string, string> } {
    const extension = this.isOmp
      ? installOmpGateExtension(this.configuration.supportDirectory)
      : installPiGateExtension(this.configuration.supportDirectory);
    const gateDirectory = piGateDirectory(this.configuration.supportDirectory);
    const launchID = randomUUID();
    this.gateFile = resolve(gateDirectory, `${launchID}.json`);
    this.writeGate(false);
    let args: string[];
    if (this.isOmp) {
      this.settingsFile = writeOmpLaunchSettings(this.configuration.supportDirectory, launchID);
      args = ["--mode", "rpc-ui", "--approval-mode", "yolo", "--config", this.settingsFile, "-e", extension];
      if (this.model && this.model !== "default" && this.model.includes("/")) args.push("--model", this.model);
      if (this.effort && isPiThinkingLevel(this.effort)) args.push("--thinking", this.effort);
      const promptParts = [this.configuration.appendSystemPrompt?.trim() ?? ""];
      if (this.interactionMode === "plan")
        promptParts.push("You are in plan mode: read-only. Do not edit files or run commands that change anything; investigate, then end with the plan as markdown.");
      const systemPrompt = promptParts.filter(Boolean).join("\n\n");
      if (systemPrompt) args.push("--append-system-prompt", systemPrompt);
      if (this.sessionID) args.push("--resume", this.sessionID);
      const env = {
        ...this.configuration.environment,
        TIVANO_OMP_GATE: this.gateFile,
      };
      return { args, env };
    }
    args = ["--mode", "rpc", "-e", extension];
    if (this.model && this.model !== "default") {
      const slash = this.model.indexOf("/");
      if (slash > 0 && slash < this.model.length - 1)
        args.push("--provider", this.model.slice(0, slash), "--model", this.model.slice(slash + 1));
    }
    if (this.effort && isPiThinkingLevel(this.effort)) args.push("--thinking", this.effort);
    if (this.sessionID) args.push("--session", this.sessionID);
    const env = {
      ...this.configuration.environment,
      TIVANO_PI_GATE: this.gateFile,
      ...(this.configuration.ephemeral === true ? {} : { TIVANO_PI_USAGE_CACHE: join(this.configuration.supportDirectory, "usage-cache.json") }),
      PI_SKIP_VERSION_CHECK: "1",
    };
    return { args, env };
  }

  async start(): Promise<string> {
    if (this.isRunning) return this.sessionID ?? "";
    if (this.started || this.transport) throw new PiSessionError("Pi session has already been started", "PI_BUSY");
    if (!this.configuration.executable) throw new PiSessionError("Pi is not installed", "PI_NOT_INSTALLED");
    if (this.isOmp && this.runtimeMode === "auto") throw new PiSessionError("omp does not support Auto permissions.", "PI_MODE_UNSUPPORTED");
    this.validateOmpSelection(this.model, this.effort);
    if (this.sessionID && !existsSync(this.sessionID))
      throw new PiSessionError(this.isOmp ? "omp no longer has this conversation; starting a new one." : "Pi no longer has this conversation; starting a new one.", "PI_SESSION_MISSING");

    let launch: { args: string[]; env: Record<string, string> };
    try {
      launch = this.prepareLaunch();
    } catch (error) {
      this.removeLaunchFiles();
      throw error;
    }
    const spec = this.spawnSpec(launch.args);
    spec.env = launch.env;
    const limits: TransportLimits = {
      ...DEFAULT_TRANSPORT_LIMITS,
      frameBytes: 32 * 1024 * 1024 + 1024,
      stdinQueueBytes: 64 * 1024 * 1024,
      ...this.options.transportLimits,
    };
    this.launchError = undefined;
    this.stopped = false;
    this.stopping = false;
    const transport = new StdioTransport<PiWireMessage>(
      spec,
      limits,
      {
        onFrame: (frame) => this.handle(frame),
        onProtocolError: (error) => this.protocolFailure(error),
        onExit: () => {},
        onClose: (_code, _signal) => this.didClose(),
        onSpawnError: (error) => {
          this.launchError = error.message;
        },
      },
      this.options.spawnImpl,
      new PiWireCodec(limits.frameBytes),
    );
    this.transport = transport;
    transport.start();
    try {
      if (this.isOmp) {
        const commandsResponse = await this.request({ type: "get_available_commands" }, 30_000);
        const commandsData = commandsResponse ? obj(commandsResponse.data) ?? commandsResponse : undefined;
        const commandNames = arr(commandsData?.commands).map((entry) => str(obj(entry)?.name)).filter(Boolean);
        if (!commandsResponse || commandsResponse.success === false || !commandNames.includes("tivano-gate"))
          throw new PiSessionError("omp did not load Tivano's tool gate, so it was not started. Update omp (omp update) and try again.", "PI_START_FAILED");
        const state = await this.request({ type: "get_state" }, 30_000);
        if (!state || state.success === false) throw new PiSessionError("omp could not read the session state.", "PI_START_FAILED");
        const stateData = obj(state.data) ?? state;
        this.applySessionState(stateData);
        const model = obj(stateData.model);
        if (str(model?.provider) && str(model?.id)) this.activeModel = `${str(model?.provider)}/${str(model?.id)}`;
        await this.selectOmpModel(this.model);
        this.started = true;
        this.stopped = false;
        this.emit({ type: "sessionReady", sessionID: this.sessionID ?? "" });
        this.emitCommands(commandsData ?? {}, "tivano-gate");
        return this.sessionID ?? "";
      }
      const state = await this.request({ type: "get_state" }, 30_000);
      if (!state) throw new PiSessionError(this.launchError ? `Pi could not start: ${this.launchError}` : "Pi could not start: no response to get_state.", "PI_START_FAILED");
      if (state.success === false) throw new PiSessionError(`Pi could not start: ${str(state.error) ?? "get_state was rejected"}`, "PI_START_FAILED");
      this.applySessionState(obj(state.data) ?? state);
      this.started = true;
      this.stopped = false;
      this.emit({ type: "sessionReady", sessionID: this.sessionID ?? "" });
      const commands = await this.request({ type: "get_commands" }, 30_000);
      if (commands) this.emitCommands(obj(commands.data) ?? commands);
      return this.sessionID ?? "";
    } catch (error) {
      this.stop();
      await transport.dispose();
      throw error;
    }
  }

  private applySessionState(data: Json): void {
    const file = trimmed(data.sessionFile);
    const id = trimmed(data.sessionId);
    if (file) this.sessionID = file;
    else if (id) this.sessionID = id;
    const model = obj(data.model);
    const window = intValue(model?.contextWindow);
    if (window !== undefined) this.contextWindow = window;
  }

  private emitCommands(data: Json, excluding?: string): void {
    const commands = arr(data.commands).flatMap((entry) => {
      const row = obj(entry);
      const name = trimmed(row?.name);
      return name && name !== excluding ? [{ name, detail: str(row?.description) ?? "" }] : [];
    });
    if (commands.length) this.emit({ type: "commands", commands });
  }

  private continuePreparation(token: symbol): boolean {
    if (this.preparation !== token || this.stopped) return false;
    if (this.interruptRequested) {
      this.stop();
      this.emit({ type: "turnCompleted", status: "interrupted" });
      return false;
    }
    return this.isRunning;
  }

  async send(input: PiTurnInput): Promise<void> {
    if (!this.isRunning || !this.transport) throw new PiSessionError("PI_NOT_RUNNING", "PI_NOT_RUNNING");
    if (this.turnActive || this.preparation) throw new PiSessionError("Pi is still on the last turn.", "PI_BUSY");
    const token = Symbol("pi-turn-preparation");
    this.preparation = token;
    this.interruptRequested = false;
    try {
      this.validateOmpSelection(input.model, input.effort);
      if (this.isOmp) {
        if (input.runtimeMode !== this.runtimeMode || input.interactionMode !== this.interactionMode)
          throw new PiSessionError("Restart the omp session to change its permission or interaction mode.", "PI_MODE_CHANGE_REQUIRES_RESTART");
      } else {
        this.runtimeMode = input.runtimeMode;
        this.interactionMode = input.interactionMode;
      }
      this.writeGate(input.isFinalReport === true);
      if (!this.continuePreparation(token)) return;
      if (input.model && input.model !== this.model) {
        if (!this.isOmp) {
          const providerOf = (value: string | undefined) => {
            const at = value?.indexOf("/") ?? -1;
            return at > 0 ? value!.slice(0, at) : undefined;
          };
          if (providerOf(input.model) !== providerOf(this.model)) {
            this.supportsUsageRefresh = false;
            this.emit({ type: "piUsage", snapshot: undefined });
          }
        }
        const slash = input.model.indexOf("/");
        if (slash > 0 && slash < input.model.length - 1) {
          if (this.isOmp) {
            await this.selectOmpModel(input.model, token);
            if (!this.continuePreparation(token)) return;
          } else {
            this.sendLine({ type: "set_model", provider: input.model.slice(0, slash), modelId: input.model.slice(slash + 1) });
            this.model = input.model;
            const state = await this.request({ type: "get_state" });
            if (!this.continuePreparation(token)) return;
            if (state) {
              const stateData = obj(state.data) ?? state;
              const stateModel = obj(stateData.model);
              const window = intValue(stateModel?.contextWindow);
              if (window !== undefined) this.contextWindow = window;
            }
          }
        }
      }
      if (input.effort && input.effort !== this.effort && isPiThinkingLevel(input.effort)) {
        if (this.isOmp) {
          const response = await this.request({ type: "set_thinking_level", level: input.effort });
          if (!this.continuePreparation(token)) return;
          if (!response || response.success === false)
            throw new PiSessionError(str(response?.error) ?? "omp could not change its thinking level.", "PI_EFFORT_UNAVAILABLE");
        } else {
          this.sendLine({ type: "set_thinking_level", level: input.effort });
        }
        this.effort = input.effort;
      }
      if (!this.continuePreparation(token)) return;
      this.turnCounter++;
      const promptText = this.isOmp && input.isFinalReport === true
        ? `Reply with your final report now: no tools, one message.\n\n${input.text}`
        : input.text;
      const fields: Json = { type: "prompt", message: promptText };
      if (this.isOmp) {
        this.promptID = `tivano-turn-${this.turnCounter}`;
        fields.id = this.promptID;
      }
      const images = arr(input.images).flatMap((image) => {
        const row = obj(image);
        const data = str(row?.data);
        const mimeType = str(row?.mimeType);
        return data && mimeType ? [{ type: "image", data, mimeType }] : [];
      });
      if (images.length) fields.images = images;
      const payloadSize = Buffer.byteLength(JSON.stringify(fields)) + 1;
      if (payloadSize > 32 * 1024 * 1024)
        throw new PiSessionError("The agent input queue exceeded 32 MB or the connection closed.", "PI_INPUT_TOO_LARGE");
      this.preparation = undefined;
      this.turnActive = true;
      this.turnError = undefined;
      this.lastReplyText = "";
      this.toolNames.clear();
      this.toolInputs.clear();
      this.editSnapshots.clear();
      this.isFinalReport = input.isFinalReport === true;
      this.failureErrorID = undefined;
      this.failureStatus = undefined;
      this.failureTexts.length = 0;
      this.runningTools.length = 0;
      this.toolsAwaitingAnswer.clear();
      this.hiddenCalls.clear();
      if (!this.sendLine(fields)) {
        this.turnActive = false;
        throw new PiSessionError("The agent input queue exceeded 32 MB or the connection closed.", "PI_WRITE_FAILED");
      }
      this.emit({ type: "turnStarted", providerTurnID: undefined });
    } finally {
      if (this.preparation === token) this.preparation = undefined;
    }
  }

  /** ExternalPiSession.requestUsageRefresh: a debounced slash-command prompt
   *  asks the loaded usage extension to refresh without interrupting a turn. */
  requestUsageRefresh(): void {
    if (this.isOmp || !this.isRunning || !this.supportsUsageRefresh || this.turnActive || this.preparation) return;
    const now = Date.now();
    const elapsed = now - this.lastUsageRefreshRequestAt;
    if (elapsed >= 0 && elapsed < 10_000) return;
    this.lastUsageRefreshRequestAt = now;
    this.sendLine({
      id: `tivano-usage-refresh-${randomUUID()}`,
      type: "prompt",
      message: "/tivano-usage-refresh",
    });
  }

  interrupt(): void {
    this.interruptRequested = true;
    if (this.preparation) {
      this.stop();
      this.emit({ type: "turnCompleted", status: "interrupted" });
      return;
    }
    if (this.turnActive) this.sendLine({ type: "abort" });
  }

  async compact(): Promise<void> {
    if (!this.isRunning) throw new PiSessionError("PI_NOT_RUNNING", "PI_NOT_RUNNING");
    if (!this.isOmp) {
      if (!this.sendLine({ type: "compact" })) throw new PiSessionError("PI_NOT_RUNNING", "PI_NOT_RUNNING");
      return;
    }
    this.emit({ type: "notice", level: "info", message: "Compacting the conversation…" });
    const response = await this.request({ type: "compact" }, 600_000);
    if (response?.success === false) {
      this.emit({ type: "notice", level: "warning", message: str(response.error) ?? "omp could not compact the conversation." });
    } else if (response) {
      this.emit({ type: "contextUsageCleared" });
      this.emit({ type: "notice", level: "info", message: "Conversation compacted" });
    }
  }

  stop(): void {
    if (this.stopped && this.stopping) return;
    this.stopped = true;
    this.stopping = true;
    this.started = false;
    this.preparation = undefined;
    for (const pending of this.pendingResponses.values()) {
      clearTimeout(pending.timer);
      pending.resolve(null);
    }
    this.pendingResponses.clear();
    this.clearRequests();
    const transport = this.transport;
    if (transport) void transport.dispose();
    this.removeLaunchFiles();
  }

  async stopAndWait(timeoutMs = 5000): Promise<ChildCleanupResult | undefined> {
    const transport = this.transport;
    this.stop();
    if (!transport) return undefined;
    return await Promise.race([
      transport.dispose(),
      new Promise<ChildCleanupResult>((resolve) => setTimeout(() => resolve({
        pid: transport.pid,
        confirmed: false,
        exitCode: transport.exitCode,
        signal: transport.signal,
        problem: "CLEANUP_INCOMPLETE",
      }), timeoutMs)),
    ]);
  }

  private sendLine(fields: Json, ack?: (error: Error | null) => void): boolean {
    return this.transport?.send(fields, ack) === true;
  }

  private nextRequestID(): string {
    this.requestCounter++;
    return `tivano-${this.requestCounter}`;
  }

  private async request(fields: Json, timeoutMs = this.options.requestTimeoutMs ?? 30_000): Promise<PiWireMessage | null> {
    if (!this.transport) return null;
    const id = this.nextRequestID();
    const line = { ...fields, id };
    return await new Promise<PiWireMessage | null>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingResponses.delete(id);
        resolve(null);
      }, timeoutMs);
      timer.unref();
      this.pendingResponses.set(id, { timer, resolve });
      if (!this.sendLine(line)) {
        clearTimeout(timer);
        this.pendingResponses.delete(id);
        resolve(null);
      }
    });
  }

  private approveValue(): string {
    return this.isOmp ? "Approve" : "Allow";
  }
  private approveAlwaysValue(): string {
    return this.isOmp ? "Approve" : "Allow for session";
  }

  resolveApproval(requestID: string, optionID: string, delivered: (ok: boolean) => void = () => {}): void {
    const request = this.pendingApprovals.get(requestID);
    if (!request) {
      delivered(false);
      return;
    }
    this.pendingApprovals.delete(requestID);
    if (request.toolItemID) this.toolsAwaitingAnswer.delete(request.toolItemID);
    const role = request.options.find((option) => option.id === optionID)?.role;
    let value = "Deny";
    if (role === "approveAlways") {
      value = this.approveAlwaysValue();
      this.sessionGrants.add(request.grantScope ?? request.kind);
    } else if (role === "approve") {
      value = this.approveValue();
    }
    const written = this.sendLine({ type: "extension_ui_response", id: requestID, value }, (error) => delivered(error === null));
    if (!written) delivered(false);
    this.emit({ type: "requestResolved", id: requestID });
  }

  answerQuestion(
    requestID: string,
    answers: Record<string, string[]>,
    written: Record<string, string> = {},
    delivered: (ok: boolean) => void = () => {},
  ): void {
    const method = this.pendingQuestions.get(requestID);
    if (!method) {
      delivered(false);
      return;
    }
    this.pendingQuestions.delete(requestID);
    let payload: Json;
    if (method === "ask_user") {
      const hasSelection = Object.values(answers).some((items) => items.length > 0);
      const hasWritten = Object.values(written).some((text) => text.trim().length > 0);
      payload = !hasSelection && !hasWritten
        ? { type: "extension_ui_response", id: requestID, cancelled: true }
        : { type: "extension_ui_response", id: requestID, answers, written };
    } else {
      const texts = Object.values(answers).flat();
      if (!texts.length) payload = { type: "extension_ui_response", id: requestID, cancelled: true };
      else if (method === "confirm") payload = { type: "extension_ui_response", id: requestID, confirmed: texts[0] === "Yes" };
      else payload = { type: "extension_ui_response", id: requestID, value: texts[0] ?? "" };
    }
    const queued = this.sendLine(payload, (error) => delivered(error === null));
    if (!queued) delivered(false);
    this.emit({ type: "requestResolved", id: requestID });
  }

  private sendUIResponse(id: string, value: string): void {
    this.sendLine({ type: "extension_ui_response", id, value });
  }

  private clearRequests(): void {
    this.toolsAwaitingAnswer.clear();
    const ids = new Set([...this.pendingApprovals.keys(), ...this.pendingQuestions.keys()]);
    this.pendingApprovals.clear();
    this.pendingQuestions.clear();
    for (const id of ids) this.emit({ type: "requestResolved", id });
  }

  private removeLaunchFiles(): void {
    if (this.settingsFile) {
      try {
        rmSync(this.settingsFile, { force: true });
      } catch {
        // Best-effort product-owned temp file cleanup.
      }
      this.settingsFile = undefined;
    }
    if (!this.gateFile) return;
    try {
      rmSync(this.gateFile, { force: true });
    } catch {
      // Best-effort product-owned temp file cleanup.
    }
    this.gateFile = undefined;
  }

  private protocolFailure(error: Error): void {
    if (this.turnActive) {
      this.turnError = error.message;
      this.finishTurn();
    } else {
      this.emit({ type: "notice", level: "error", message: error.message });
    }
  }

  private handle(message: PiWireMessage): void {
    const type = str(message.type);
    if (!type) return;
    switch (type) {
      case "response": {
        const id = str(message.id);
        if (!id) return;
        const pending = this.pendingResponses.get(id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingResponses.delete(id);
          pending.resolve(message);
          return;
        }
        this.handleUnmatchedResponse(id, message);
        return;
      }
      case "message_start":
        if (obj(message.message)?.role === "assistant") {
          this.stream.startMessage();
          this.stream.resetThinking();
        }
        return;
      case "message_update":
        this.handleUpdate(message);
        return;
      case "message_end":
        this.handleMessageEnd(obj(message.message) ?? message);
        return;
      case "tool_execution_start":
        this.handleToolStart(message);
        return;
      case "tool_execution_update": {
        const id = str(message.toolCallId);
        if (!id || this.hiddenCalls.has(id)) return;
        const text = contentText(message.partialResult);
        if (text) this.emit({ type: "toolOutput", id, text });
        return;
      }
      case "tool_execution_end":
        this.handleToolEnd(message);
        return;
      case "extension_error":
        this.emit({ type: "notice", level: "error", message: str(message.error) ?? "Pi reported an extension error." });
        return;
      case "extension_ui_request":
        this.handleExtensionUI(message);
        return;
      default:
        this.handleProviderEvent(type, message);
    }
  }

  private handleUpdate(message: Json): void {
    const event = obj(message.assistantMessageEvent) ?? obj(message.event) ?? {};
    const type = str(event.type);
    const delta = str(event.delta);
    if (type === "text_delta" && delta) {
      this.emit({ type: "messageDelta", id: this.stream.appendMessage(delta), text: delta });
    } else if (type === "thinking_delta" && delta) {
      this.emit({ type: "reasoningDelta", id: this.stream.appendThinking(delta), text: delta });
    }
    this.reportUpdateUsage(message, event);
  }

  private usageNumbers(usage: Json | undefined): { used: number; input: number; output: number; cacheRead: number; cacheWrite: number } {
    const input = intValue(usage?.input) ?? intValue(usage?.inputTokens) ?? 0;
    const output = intValue(usage?.output) ?? intValue(usage?.outputTokens) ?? 0;
    const cacheRead = intValue(usage?.cacheRead) ?? intValue(usage?.cacheReadTokens) ?? 0;
    const cacheWrite = intValue(usage?.cacheWrite) ?? intValue(usage?.cacheWriteTokens) ?? 0;
    const total = intValue(usage?.totalTokens) ?? input + output + cacheRead + cacheWrite;
    return { used: total, input, output, cacheRead, cacheWrite };
  }

  private reportUpdateUsage(message: Json, event: Json): void {
    const usage = obj(obj(message.message)?.usage) ?? obj(message.usage) ?? obj(event.usage);
    if (!usage) return;
    if (this.isOmp) {
      const used = intValue(usage.contextTokens) ?? intValue(usage.totalTokens) ?? 0;
      if (used > 0) this.emit({ type: "usage", usedTokens: used, windowTokens: this.contextWindow });
      return;
    }
    const numbers = this.usageNumbers(usage);
    if (numbers.used > 0) this.emit({ type: "usage", usedTokens: numbers.used, windowTokens: this.contextWindow });
  }

  private handleMessageEnd(message: Json): void {
    if (message.role !== "assistant") return;
    let finalText = this.stream.messageText;
    const joined = arr(message.content).map((block) => {
      const row = obj(block);
      return row?.type === "text" ? str(row.text) ?? "" : "";
    }).join("");
    if (joined) finalText = joined;
    if (this.stream.currentThinkingID && this.stream.thinkingText.trim())
      this.emit({ type: "reasoningCompleted", id: this.stream.currentThinkingID, text: this.stream.thinkingText });
    this.stream.endThinking();
    if (this.stream.currentMessageID) {
      this.emit({ type: "messageCompleted", id: this.stream.currentMessageID, text: finalText });
      this.lastReplyText = finalText;
    }
    this.stream.endMessage();
    if (message.stopReason === "error") {
      if (this.isOmp) {
        this.failureErrorID = intValue(message.errorId) ?? this.failureErrorID;
        this.failureStatus = intValue(message.errorStatus) ?? this.failureStatus;
        const text = str(message.errorMessage);
        if (text) this.failureTexts.push(text);
      } else {
        this.turnError = str(message.errorMessage) ?? "Pi reported an error.";
        if (UsageLimitSignal.matches(this.turnError)) {
          const reset = UsageLimitSignal.resetTime(this.turnError, Date.now());
          this.emit({ type: "usageLimit", ...(reset !== null ? { resetsAt: reset } : {}) });
        }
      }
    }
    const usageCost = obj(message.usage)?.cost;
    const cost = typeof usageCost === "number" && Number.isFinite(usageCost) ? usageCost : numberValue(obj(usageCost)?.total);
    if (cost !== undefined && cost > 0) this.emit({ type: "sessionCost", costUSD: cost });
    const usage = obj(message.usage);
    if (usage) {
      const numbers = this.usageNumbers(usage);
      if (this.isOmp) {
        const used = intValue(usage.contextTokens) ?? intValue(usage.totalTokens) ?? 0;
        if (used > 0) this.emit({ type: "usage", usedTokens: used, windowTokens: this.contextWindow });
      }
      const promptTokens = numbers.input + numbers.cacheRead + numbers.cacheWrite;
      if (numbers.used > 0 || promptTokens > 0 || numbers.output > 0) {
        this.emit({
          type: "tokenSpend",
          totalTokens: numbers.used,
          ...(promptTokens > 0 ? { inputTokens: promptTokens } : {}),
          ...(numbers.output > 0 ? { outputTokens: numbers.output } : {}),
          ...(numbers.cacheRead > 0 ? { cachedInputTokens: numbers.cacheRead } : {}),
          ...(str(message.model) ?? this.model ? { model: str(message.model) ?? this.model! } : {}),
        });
      }
    }
  }

  private toolKind(name: string): ToolKind {
    if (name === "bash" || name === "eval") return "command";
    if (name === "read") return "read";
    if (name === "edit" || name === "write" || name === "ast_edit") return "edit";
    if (name === "grep" || name === "find" || name === "ls" || name === "glob" || name === "ast_grep") return "search";
    if (name === "web_fetch" || name === "web_search") return "web";
    if (name.startsWith("mcp__")) return "mcp";
    return "other";
  }

  private static toolDevice(path: string | undefined): string | undefined {
    if (!path || !/^xd:\/\/[A-Za-z0-9_-]+$/.test(path)) return undefined;
    return path.slice("xd://".length);
  }

  private static editedPath(input: string | undefined): string | undefined {
    const match = input?.match(/\[([^\]#]+)#[0-9A-Za-z]+\]/);
    return match?.[1];
  }

  private static parseJsonObject(text: string | undefined): Json {
    if (!text) return {};
    try {
      return obj(JSON.parse(text)) ?? {};
    } catch {
      return {};
    }
  }

  private describeTool(name: string, argsValue: unknown): PiToolCall {
    const row = obj(argsValue) ?? {};
    let title = name;
    let detail: string | undefined;
    const pretty = Object.keys(row).length ? JSON.stringify(row, null, 2) : undefined;
    if (this.isOmp) {
      if (name === "bash") title = unwrapShell(str(row.command) ?? "bash");
      else if (name === "eval") {
        title = "eval";
        detail = pretty;
      } else if (name === "read") title = relativePath(str(row.path) ?? name, this.workingDirectory);
      else if (name === "write") {
        const device = PiRpcSession.toolDevice(str(row.path));
        if (device) return this.describeTool(device, PiRpcSession.parseJsonObject(str(row.content)));
        title = relativePath(str(row.path) ?? name, this.workingDirectory);
      } else if (name === "edit" || name === "ast_edit") {
        const edited = str(row.path) ?? PiRpcSession.editedPath(str(row.input));
        title = edited ? relativePath(edited, this.workingDirectory) : name;
      } else if (name === "grep" || name === "ast_grep") title = str(row.pattern) ?? str(row.pat) ?? name;
      else if (name === "glob" || name === "find") title = str(row.pattern) ?? str(row.path) ?? name;
      else if (name === "web_search") title = str(row.query) ?? name;
      else if (name === "task") {
        const names = arr(row.tasks).map((task) => str(obj(task)?.name)).filter((item): item is string => !!item);
        title = names.length ? names.join(", ") : "task";
      } else if (name.startsWith("mcp__")) {
        const rest = name.slice("mcp__".length);
        const parts = rest.includes("__") ? rest.split("__").filter(Boolean) : rest.split(/_(.+)/).filter(Boolean);
        title = parts.length > 1 ? `${parts[0]} · ${parts.slice(1).join("__")}` : rest;
        detail = pretty;
      } else detail = pretty;
      return { kind: this.toolKind(name), title, ...(detail ? { detail: bounded(detail) } : {}) };
    }
    if (name === "bash") title = unwrapShell(str(row.command) ?? "bash");
    else if (name === "read" || name === "edit" || name === "write") title = relativePath(str(row.path) ?? name, this.workingDirectory);
    else if (name === "grep" || name === "find") title = str(row.pattern) ?? name;
    else if (name === "ls") title = str(row.path) ?? ".";
    else if (name === "web_fetch") title = str(row.url) ?? "Fetch page";
    else if (name === "web_search") title = str(row.query) ?? "Search the web";
    else if (name.startsWith("mcp__")) {
      const parts = name.split("__").filter(Boolean);
      const server = parts.length > 1 ? parts[1]! : "MCP";
      const tool = parts.length > 2 ? parts.slice(2).join("__") : name;
      title = `${server} · ${tool}`;
      detail = pretty;
    } else if (name === "codemode") {
      title = "Run script";
      detail = trimmed(row.code);
    } else detail = pretty;
    return { kind: this.toolKind(name), title, ...(detail ? { detail: bounded(detail) } : {}) };
  }

  private captureEditSnapshot(id: string, rawPath: string): void {
    const path = isAbsolute(rawPath) ? resolve(rawPath) : resolve(this.workingDirectory, rawPath);
    const rel = relative(this.workingDirectory, path);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return;
    try {
      this.editSnapshots.set(id, readFileSync(path, "utf8"));
    } catch {
      this.editSnapshots.set(id, "");
    }
  }

  private handleToolStart(message: Json): void {
    const id = str(message.toolCallId);
    const name = str(message.toolName);
    if (!id || !name) return;
    const args = message.args ?? message.input ?? {};
    this.toolNames.set(id, name);
    this.toolInputs.set(id, args);
    const device = this.isOmp && name === "write" ? PiRpcSession.toolDevice(str(obj(args)?.path)) : undefined;
    if (this.isOmp) {
      if ((device ?? name) === "todo") {
        this.hiddenCalls.add(id);
        return;
      }
      this.runningTools.push(id);
    }
    if (name === "write" && !(this.isOmp && device)) {
      const path = str(obj(args)?.path);
      if (path) this.captureEditSnapshot(id, path);
    }
    this.emit({ type: "toolStarted", id, call: this.describeTool(name, args) });
  }

  private editDiff(name: string, argsValue: unknown, details: Json | undefined, id: string, isError: boolean): { path: string; old: string; new: string }[] | undefined {
    const args = obj(argsValue) ?? {};
    if (this.isOmp) {
      if (isError) return undefined;
      if (name === "write") {
        const rawPath = str(args.path);
        const content = str(args.content);
        if (!rawPath || PiRpcSession.toolDevice(rawPath) || content === undefined) return undefined;
        const before = this.editSnapshots.get(id) ?? "";
        return [unifiedDiff(relativePath(isAbsolute(rawPath) ? rawPath : resolve(this.workingDirectory, rawPath), this.workingDirectory), before, content, true)];
      }
      if (name === "edit" || name === "ast_edit") {
        const oldText = str(details?.oldText);
        const newText = str(details?.newText);
        const rawPath = str(details?.path) ?? str(args.path) ?? PiRpcSession.editedPath(str(args.input));
        if (oldText === undefined || newText === undefined || !rawPath) return undefined;
        return [unifiedDiff(relativePath(isAbsolute(rawPath) ? rawPath : resolve(this.workingDirectory, rawPath), this.workingDirectory), oldText, newText, true)];
      }
      return undefined;
    }
    if (name === "edit") {
      const path = str(args.path);
      if (!path) return undefined;
      const replacements = arr(args.edits).flatMap((entry) => {
        const row = obj(entry);
        return row && (row.oldText !== undefined || row.newText !== undefined)
          ? [{ old: str(row.oldText) ?? "", new: str(row.newText) ?? "" }]
          : [];
      });
      if (replacements.length) {
        const body: string[] = [];
        for (const replacement of replacements) {
          body.push(...replacement.old.split("\n").filter(Boolean).map((line) => `-${line}`));
          body.push(...replacement.new.split("\n").filter(Boolean).map((line) => `+${line}`));
        }
        return [{ path, old: replacements.map((row) => row.old).join("\n"), new: [`--- a/${path}`, `+++ b/${path}`, ...body].join("\n") }];
      }
      if (args.oldText !== undefined || args.newText !== undefined)
        return [unifiedDiff(path, str(args.oldText) ?? "", str(args.newText) ?? "", true)];
      const patch = trimmed(details?.patch);
      if (!isError && patch) return [{ path, old: "", new: patch }];
      return undefined;
    }
    if (name === "write") {
      const path = str(args.path);
      const content = str(args.content);
      if (!path || content === undefined) return undefined;
      const before = this.editSnapshots.get(id) ?? "";
      this.editSnapshots.delete(id);
      return [unifiedDiff(path, before, content, true)];
    }
    return undefined;
  }

  private static todoSteps(details: Json | undefined): TodoStep[] | undefined {
    const xdev = obj(details?.xdev);
    const inner = obj(xdev?.inner);
    const phases = arr(details?.phases ?? inner?.phases);
    if (!phases.length) return undefined;
    const steps: TodoStep[] = [];
    for (const phaseValue of phases) {
      const phase = obj(phaseValue);
      if (!phase) continue;
      const phaseName = str(phase.name);
      const prefix = phases.length > 1 && phaseName ? `${phaseName}: ` : "";
      for (const taskValue of arr(phase.tasks)) {
        const task = obj(taskValue);
        const content = str(task?.content);
        if (!task || !content) continue;
        const status = str(task.status);
        const blocker = status === "blocked" ? ` (blocked${str(task.blocker) ? `: ${str(task.blocker)}` : ""})` : "";
        steps.push({
          text: prefix + content + blocker,
          status: status === "in_progress" ? "active" : status === "completed" || status === "abandoned" ? "done" : "pending",
        });
      }
    }
    return steps;
  }

  private static isDeclinedToolOutput(output: string): boolean {
    return output.startsWith("Declined:") || output.startsWith("Error: Declined:") || output.startsWith("Tool call denied by user") || output.startsWith("The user declined this");
  }

  private formatToolOutput(output: string, isError: boolean): string {
    if (!this.isOmp) return output;
    if (output.startsWith("Declined:") || (isError && output.startsWith("Error: Declined:"))) {
      const refusal = output.startsWith("Error: ") ? output.slice("Error: ".length) : output;
      return refusal;
    }
    return output;
  }

  private handleToolEnd(message: Json): void {
    const id = str(message.toolCallId);
    if (!id) return;
    const result = obj(message.result) ?? {};
    const details = obj(result.details);
    const output = contentText(result);
    const isError = message.isError === true || result.isError === true;
    if (this.isOmp) {
      const runningIndex = this.runningTools.indexOf(id);
      if (runningIndex >= 0) this.runningTools.splice(runningIndex, 1);
      this.toolsAwaitingAnswer.delete(id);
      if (this.hiddenCalls.delete(id)) {
        const steps = !isError ? PiRpcSession.todoSteps(details) : undefined;
        if (steps) this.emit({ type: "todos", steps });
        return;
      }
    }
    const status = !isError ? "completed" : PiRpcSession.isDeclinedToolOutput(output) ? "declined" : "failed";
    const name = this.toolNames.get(id);
    const args = this.toolInputs.get(id);
    const edits = name ? this.editDiff(name, args, details, id, isError) : undefined;
    this.editSnapshots.delete(id);
    const exitCode = intValue(details?.exitCode);
    const formatted = this.formatToolOutput(output, isError);
    const displayOutput = formatted.replace(/^Script (?:completed|failed)\nWall time [0-9.]+ seconds\nOutput:\n/, "").trim();
    this.emit({
      type: "toolUpdated",
      id,
      update: {
        ...(displayOutput ? { output: bounded(displayOutput) } : {}),
        status,
        ...(exitCode !== undefined ? { exitCode } : {}),
        ...(edits?.length ? { edits } : {}),
      },
    });
  }

  private finishTurn(): void {
    if (!this.turnActive) return;
    this.turnActive = false;
    this.promptID = undefined;
    const error = this.turnError;
    this.turnError = undefined;
    if (this.interactionMode === "plan" && !error && !this.interruptRequested && this.lastReplyText.trim())
      this.emit({ type: "planCompleted", id: `${this.launchID}-plan-${this.turnCounter}`, markdown: this.lastReplyText });
    if (this.interruptRequested) this.emit({ type: "turnCompleted", status: "interrupted" });
    else if (error) {
      if (this.isOmp) {
        const text = [error, ...this.failureTexts].join("\n");
        const flagged = ((this.failureErrorID ?? 0) & 0x0008_0000) !== 0;
        if (flagged || this.failureStatus === 429 || this.failureStatus === 402 || UsageLimitSignal.matches(text)) {
          const reset = UsageLimitSignal.resetTime(text, Date.now());
          this.emit({ type: "usageLimit", ...(reset !== null ? { resetsAt: reset } : {}) });
        }
      }
      this.emit({ type: "turnCompleted", status: "failed", error });
    }
    else this.emit({ type: "turnCompleted", status: "completed" });
    this.interruptRequested = false;
  }

  private handleUnmatchedResponse(id: string, message: Json): void {
    if (id.startsWith("tivano-usage-refresh-")) return;
    if (this.isOmp) {
      if (id !== this.promptID) return;
      if (message.success === false) {
        this.turnError = str(message.error) ?? "omp reported an error.";
        this.finishTurn();
      } else if (obj(message.data)?.agentInvoked === false) {
        this.finishTurn();
      }
      return;
    }
    if (message.command === "prompt" && message.success === false) {
      this.turnError = str(message.error) ?? str(message.message) ?? "Pi reported an error.";
      this.finishTurn();
    }
  }

  private handleProviderEvent(type: string, message: Json): void {
    if (this.isOmp) {
      switch (type) {
        case "prompt_result": {
          if (str(message.id) !== this.promptID) return;
          if (str(message.status) === "error") {
            const error = obj(message.error) ?? {};
            this.turnError = str(error.message) ?? "omp reported an error.";
            this.failureStatus = intValue(error.httpStatus) ?? this.failureStatus;
            this.failureTexts.push(this.turnError);
          } else if (str(message.status) === "aborted") {
            this.interruptRequested = true;
          }
          this.finishTurn();
          return;
        }
        case "command_output": {
          const text = str(message.text);
          if (!text?.trim()) return;
          if (this.isRenaming) {
            this.isRenaming = false;
            return;
          }
          this.commandOutputCounter++;
          const id = `${this.launchID}-c-${this.turnCounter}-${this.commandOutputCounter}`;
          this.emit({ type: "messageDelta", id, text });
          this.emit({ type: "messageCompleted", id, text });
          return;
        }
        case "session_info_update": {
          const title = trimmed(message.title);
          if (title) this.emit({ type: "title", title });
          return;
        }
        case "available_commands_update":
          this.emitCommands(message, "tivano-gate");
          return;
        case "auto_compaction_start":
          this.emit({ type: "notice", level: "info", message: "Compacting the conversation…" });
          return;
        case "auto_compaction_end":
          if (trimmed(message.errorMessage)) this.emit({ type: "notice", level: "warning", message: `omp could not compact the conversation. ${trimmed(message.errorMessage)}` });
          else if (message.aborted !== true) this.emit({ type: "notice", level: "info", message: "Conversation compacted" });
          return;
        case "auto_retry_start":
          this.emit({ type: "notice", level: "warning", message: str(message.errorMessage) ?? "omp is retrying." });
          return;
        case "auto_retry_end":
          if (message.success === false) this.emit({ type: "notice", level: "error", message: str(message.finalError) ?? "omp gave up retrying." });
          return;
        case "notice": {
          const text = str(message.message);
          if (!text) return;
          const level = message.level === "warning" || message.level === "warn" ? "warning" : message.level === "error" ? "error" : "info";
          this.emit({ type: "notice", level, message: text });
          return;
        }
        default:
          return;
      }
    }
    switch (type) {
      case "agent_start":
        if (!this.turnActive) {
          this.turnActive = true;
          this.turnError = undefined;
          this.lastReplyText = "";
          this.emit({ type: "turnStarted", providerTurnID: undefined });
        }
        return;
      case "agent_end":
        if (message.willRetry === true) this.turnError = undefined;
        else this.finishTurn();
        return;
      case "compaction_start":
        this.emit({ type: "notice", level: "info", message: "Compacting the conversation…" });
        return;
      case "compaction_end":
        this.emit({ type: "notice", level: "info", message: "Conversation compacted" });
        return;
      case "auto_retry_start":
        this.emit({ type: "notice", level: "warning", message: str(message.errorMessage) ?? str(message.error) ?? "Pi is retrying." });
        return;
      case "auto_retry_end":
        if (message.success === false) {
          this.turnError = str(message.finalError) ?? "Pi reported an error.";
          this.finishTurn();
        }
        return;
      default:
        return;
    }
  }

  private questionFromSelect(id: string, title: string, params: Json): void {
    const options = arr(params.options).flatMap((option) => str(option) ? [str(option)!] : []);
    this.pendingQuestions.set(id, "select");
    this.emit({
      type: "question",
      request: {
        id,
        questions: [{
          id,
          header: "Pi",
          prompt: title,
          choices: options.map((label) => ({ label })),
          allowsMultiple: false,
          allowsOther: false,
          isSecret: false,
        }],
      },
    });
  }

  private static ompApprovalKind(toolName: string, argsValue: unknown, explicitPath?: string): "command" | "fileChange" | "tool" {
    const args = obj(argsValue) ?? {};
    const devicePath = explicitPath ?? str(args.path);
    const device = toolName === "write" ? PiRpcSession.toolDevice(devicePath) : undefined;
    const name = device ?? toolName;
    if (name === "bash" || name === "eval") return "command";
    if (device) return ["write", "edit", "ast_edit", "notebook"].includes(name) ? "fileChange" : "tool";
    if (toolName === "write" && devicePath?.trim().toLowerCase().startsWith("xd://")) return "tool";
    return ["write", "edit", "ast_edit", "notebook"].includes(name) ? "fileChange" : "tool";
  }

  private static promptCommand(detail: string | undefined): string | undefined {
    const lines = detail?.split("\n");
    const index = lines?.findIndex((line) => line.startsWith("Command: ")) ?? -1;
    if (!lines || index < 0) return undefined;
    return [lines[index]!.slice("Command: ".length), ...lines.slice(index + 1)].join("\n");
  }

  private static promptPath(detail: string | undefined): string | undefined {
    return detail?.split("\n").find((line) => line.startsWith("Path: "))?.slice("Path: ".length);
  }

  private decideOmp(id: string, toolName: string, argsValue: unknown, toolID: string | undefined, promptDetail: string | undefined, promptCommand: string | undefined): void {
    const args = obj(argsValue) ?? {};
    const path = str(args.path) ?? PiRpcSession.promptPath(promptDetail);
    const device = toolName === "write" ? PiRpcSession.toolDevice(path) : undefined;
    const kind = PiRpcSession.ompApprovalKind(toolName, args, path);
    if (toolName === "task" || device === "task") {
      this.sendUIResponse(id, this.runtimeMode === "fullAccess" && this.interactionMode !== "plan" && !this.isFinalReport ? "Approve" : "Deny");
      return;
    }
    if (this.interactionMode === "plan" || this.isFinalReport) {
      this.sendUIResponse(id, "Deny");
      return;
    }
    if (this.runtimeMode === "fullAccess" || this.sessionGrants.has(kind)) {
      this.sendUIResponse(id, "Approve");
      return;
    }
    if (this.runtimeMode === "autoAcceptEdits" && kind === "fileChange") {
      this.sendUIResponse(id, "Approve");
      return;
    }
    const effectiveArgs = device ? PiRpcSession.parseJsonObject(str(args.content)) : args;
    const described = this.describeTool(device ?? toolName, effectiveArgs);
    const effectiveCommand = str(effectiveArgs.command) ?? promptCommand;
    let callTitle = described.title;
    let callDetail: string | undefined;
    if (kind === "command") {
      callTitle = unwrapShell(effectiveCommand ?? described.title);
      callDetail = effectiveCommand ?? described.detail;
    } else if (kind === "fileChange") {
      callDetail = promptDetail;
    } else {
      callDetail = described.detail ?? promptDetail;
    }
    const request: PendingApproval = {
      id,
      kind,
      title: callTitle,
      ...(callDetail ? { detail: bounded(callDetail) } : {}),
      options: [
        { id: "allow", title: "Approve", role: "approve" },
        { id: "always", title: "Approve for session", role: "approveAlways" },
        { id: "deny", title: "Decline", role: "decline" },
      ],
      ...(toolID ? { toolItemID: toolID } : {}),
      grantScope: kind,
    };
    this.pendingApprovals.set(id, request);
    this.emit({ type: "approval", request });
  }

  private handleOmpSelect(id: string, params: Json): void {
    const title = str(params.title) ?? "";
    if (title.startsWith("tivano-gate ")) {
      let payload: Json | undefined;
      try {
        payload = obj(JSON.parse(title.slice("tivano-gate ".length)));
      } catch {
        payload = undefined;
      }
      const toolName = str(payload?.toolName);
      const args = obj(payload?.input);
      const toolID = str(payload?.toolCallId);
      if (!payload || !toolName || !args || !toolID || str(payload.kind) !== PiRpcSession.ompApprovalKind(toolName, args)) {
        this.sendUIResponse(id, "Deny");
        return;
      }
      const actualName = this.toolNames.get(toolID);
      const actualArgs = this.toolInputs.get(toolID);
      if (actualName && actualArgs !== undefined) {
        const actualPath = str(obj(actualArgs)?.path);
        const device = actualName === "write" ? PiRpcSession.toolDevice(actualPath) : undefined;
        if ((actualName !== toolName && device !== toolName)
          || PiRpcSession.ompApprovalKind(actualName, actualArgs) !== PiRpcSession.ompApprovalKind(toolName, args)) {
          this.sendUIResponse(id, "Deny");
          return;
        }
      }
      this.toolsAwaitingAnswer.set(toolID, id);
      this.decideOmp(id, toolName, args, toolID, str(args.path) ? `Path: ${str(args.path)}` : undefined, str(args.command));
      return;
    }
    if (!title.startsWith("Allow tool: ")) {
      this.questionFromSelect(id, title, params);
      return;
    }
    const rest = title.slice("Allow tool: ".length);
    const newline = rest.indexOf("\n");
    const toolName = (newline < 0 ? rest : rest.slice(0, newline)) || "tool";
    const promptDetail = newline < 0 ? undefined : rest.slice(newline + 1);
    const promptCommand = PiRpcSession.promptCommand(promptDetail);
    const candidates = this.runningTools.filter((toolID) => this.toolNames.get(toolID) === toolName && !this.toolsAwaitingAnswer.has(toolID));
    const toolID = candidates.find((candidate) => {
      const command = str(obj(this.toolInputs.get(candidate))?.command);
      return promptCommand !== undefined && command?.trim() === promptCommand.trim();
    }) ?? candidates[0];
    if (toolID) this.toolsAwaitingAnswer.set(toolID, id);
    this.decideOmp(id, toolName, toolID ? this.toolInputs.get(toolID) : {}, toolID, promptDetail, promptCommand);
  }

  private handleGateSelect(id: string, params: Json): boolean {
    const title = str(params.title) ?? "";
    if (!title.startsWith("tivano-gate ")) return false;
    let payload: Json | undefined;
    try {
      payload = obj(JSON.parse(title.slice("tivano-gate ".length)));
    } catch {
      payload = undefined;
    }
    if (!payload) {
      this.questionFromSelect(id, title, params);
      return true;
    }
    const kindString = str(payload.kind) ?? "tool";
    if (this.sessionGrants.has(kindString)) {
      this.sendUIResponse(id, this.approveValue());
      return true;
    }
    const toolName = str(payload.toolName) ?? "tool";
    const input = obj(payload.input) ?? {};
    const kind = kindString === "command" ? "command" : kindString === "fileChange" ? "fileChange" : "tool";
    let callTitle = toolName;
    let callDetail: string | undefined;
    if (kind === "command") {
      callTitle = unwrapShell(str(input.command) ?? toolName);
      callDetail = str(input.command);
    } else if (kind === "fileChange") {
      callTitle = relativePath(str(input.path) ?? toolName, this.workingDirectory);
      callDetail = str(input.path);
    } else if (Object.keys(input).length) {
      callDetail = JSON.stringify(input, null, 2);
    }
    const request: PendingApproval = {
      id,
      kind,
      title: callTitle,
      ...(callDetail ? { detail: bounded(callDetail) } : {}),
      options: [
        { id: "allow", title: "Approve", role: "approve" },
        { id: "always", title: "Approve for session", role: "approveAlways" },
        { id: "deny", title: "Decline", role: "decline" },
      ],
      ...(str(payload.toolCallId) ? { toolItemID: str(payload.toolCallId)! } : {}),
      grantScope: kindString,
    };
    this.pendingApprovals.set(id, request);
    this.emit({ type: "approval", request });
    return true;
  }

  private handleExtensionUI(message: Json): void {
    const method = str(message.method);
    if (!method) return;
    const params = obj(message.params) ?? message;
    if (method === "setStatus") {
      const key = str(params.statusKey) ?? str(params.key);
      if (key !== PI_USAGE_STATUS_KEY) return;
      const text = str(params.statusText) ?? str(params.text);
      if (text === undefined) {
        this.supportsUsageRefresh = false;
        this.emit({ type: "piUsage", snapshot: undefined });
        return;
      }
      const snapshot = parsePiUsageSnapshot(text);
      this.supportsUsageRefresh = snapshot?.refreshable === true;
      this.emit({ type: "piUsage", snapshot });
      return;
    }
    if (method === "cancel") {
      const target = str(params.targetId) ?? str(message.id);
      if (!target) return;
      for (const [toolID, requestID] of [...this.toolsAwaitingAnswer]) {
        if (requestID === target) this.toolsAwaitingAnswer.delete(toolID);
      }
      const hadApproval = this.pendingApprovals.delete(target);
      const hadQuestion = this.pendingQuestions.delete(target);
      if (hadApproval || hadQuestion) this.emit({ type: "requestResolved", id: target });
      return;
    }
    const id = str(message.id) ?? str(message.requestId);
    if (!id) return;
    if (method === "select") {
      if (this.isOmp) this.handleOmpSelect(id, params);
      else if (!this.handleGateSelect(id, params)) this.questionFromSelect(id, str(params.title) ?? "", params);
      return;
    }
    if (method === "confirm") {
      const title = str(params.title) ?? "Pi";
      const prompt = [title, str(params.message)].filter((part): part is string => !!part).join("\n");
      this.pendingQuestions.set(id, "confirm");
      this.emit({
        type: "question",
        request: {
          id,
          questions: [{
            id,
            header: "Pi",
            prompt,
            choices: [{ label: "Yes" }, { label: "No" }],
            allowsMultiple: false,
            allowsOther: false,
            isSecret: false,
          }],
        },
      });
      return;
    }
    if (method === "input" || method === "editor") {
      this.pendingQuestions.set(id, method);
      this.emit({
        type: "question",
        request: {
          id,
          questions: [{
            id,
            header: "Pi",
            prompt: str(params.title) ?? "Pi",
            choices: [],
            allowsMultiple: false,
            allowsOther: true,
            isSecret: false,
          }],
        },
      });
      return;
    }
    if (method === "ask_user") {
      const questions = arr(params.questions).flatMap((item, index): CodexQuestion[] => {
        const row = obj(item);
        if (!row) return [];
        const prompt = trimmed(row.prompt);
        if (!prompt) return [];
        const choices = arr(row.choices).flatMap((choice) => {
          const choiceRow = obj(choice);
          const label = trimmed(choiceRow?.label);
          return label ? [{ label, ...(trimmed(choiceRow?.detail) ? { detail: trimmed(choiceRow?.detail)! } : {}) }] : [];
        });
        return [{
          id: trimmed(row.id) ?? `q${index + 1}`,
          header: trimmed(row.header) ?? "Pi",
          prompt,
          choices,
          allowsMultiple: row.allowsMultiple === true,
          allowsOther: row.allowsOther === true || choices.length === 0,
          isSecret: row.isSecret === true,
        }];
      });
      if (!questions.length) {
        this.sendLine({ type: "extension_ui_response", id, cancelled: true });
        return;
      }
      this.pendingQuestions.set(id, "ask_user");
      this.emit({ type: "question", request: { id, questions } });
      return;
    }
    if (method === "notify") {
      const text = str(params.message) ?? "";
      if (this.isOmp && !this.started && text.startsWith("tivano-default-model ")) {
        try {
          const model = obj(JSON.parse(text.slice("tivano-default-model ".length)));
          if (trimmed(model?.provider) && trimmed(model?.id)) this.defaultModel = `${trimmed(model?.provider)}/${trimmed(model?.id)}`;
        } catch {
          // A malformed private handshake is not user-facing noise.
        }
        return;
      }
      const level = params.notifyType === "warning" ? "warning" : params.notifyType === "error" ? "error" : "info";
      this.emit({ type: "notice", level, message: text || "Pi sent a notification." });
    }
  }

  private didClose(): void {
    for (const pending of this.pendingResponses.values()) {
      clearTimeout(pending.timer);
      pending.resolve(null);
    }
    this.pendingResponses.clear();
    this.clearRequests();
    const tail = this.transport?.stderrTail() ?? "";
    const closeExitCode = this.transport?.exitCode;
    this.transport = null;
    this.removeLaunchFiles();
    if (this.turnActive) {
      this.turnActive = false;
      this.emit({
        type: "turnCompleted",
        status: this.interruptRequested ? "interrupted" : "failed",
        ...(tail.trim() && !this.interruptRequested ? { error: bounded(tail.trim(), 2000) } : {}),
      });
    }
    if (this.stopped) return;
    this.started = false;
    const exitCode = closeExitCode;
    const suffix = tail.trim() ? `\n${bounded(tail.trim(), 2000)}` : "";
    this.emit({ type: "exited", ...(exitCode && exitCode !== 0 ? { error: `Pi exited with status ${exitCode}${suffix}` } : tail.trim() ? { error: bounded(tail.trim(), 2000) } : {}) });
  }
}

/** Throwaway `pi --mode rpc` model probe translated from PiCLI.listModels.
 *  It sends only get_state/get_available_models, never a prompt. */
interface ProcessCapture {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
}

function catalogSpawnSpec(probe: {
  executable: string;
  argsPrefix?: string[];
  workingDirectory: string;
  environment: Record<string, string>;
}, args: string[], options: PiSessionOptions, provider: "pi" | "omp" = "omp"): SpawnSpec {
  if (options.makeSpawnSpec) {
    return options.makeSpawnSpec({
      provider,
      executable: probe.executable,
      ...(probe.argsPrefix?.length ? { argsPrefix: probe.argsPrefix } : {}),
      workingDirectory: probe.workingDirectory,
      environment: probe.environment,
      runtimeMode: "supervised",
      interactionMode: "build",
      supportDirectory: probe.workingDirectory,
    }, args);
  }
  return {
    executable: probe.executable,
    args: [...probe.argsPrefix ?? [], ...args],
    cwd: probe.workingDirectory,
    env: probe.environment,
  };
}

async function captureProcess(spec: SpawnSpec, options: PiSessionOptions, timeoutMs: number): Promise<ProcessCapture> {
  const child = options.spawnImpl
    ? options.spawnImpl(spec)
    : spawn(spec.executable, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
      detached: false,
      windowsHide: true,
      windowsVerbatimArguments: false,
    });
  return await new Promise<ProcessCapture>((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (error?: Error, result?: ProcessCapture) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(result!);
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch {}
      setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
      }, 500).unref();
      finish(new PiSessionError("omp could not list its models. The probe timed out.", "PI_PROBE_FAILED"));
    }, timeoutMs);
    timer.unref();
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < 8 * 1024 * 1024) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 256 * 1024) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => finish(error));
    child.on("close", (code, signal) => finish(undefined, { code, signal, stdout, stderr }));
    child.stdin?.end();
  });
}

async function probeOmpCurrentModel(probe: {
  executable: string;
  argsPrefix?: string[];
  workingDirectory: string;
  environment: Record<string, string>;
}, options: PiSessionOptions): Promise<string | undefined> {
  const args = ["--mode", "rpc", "--no-session", "--no-skills", "--no-rules"];
  const spec = catalogSpawnSpec(probe, args, options);
  const limits: TransportLimits = { ...DEFAULT_TRANSPORT_LIMITS, ...options.transportLimits };
  let state: PiWireMessage | undefined;
  let failure: Error | undefined;
  const transport = new StdioTransport<PiWireMessage>(
    spec,
    limits,
    {
      onFrame: (frame) => {
        if (frame.type === "response" && str(frame.id) === "state") state = frame;
      },
      onProtocolError: (error) => { failure = error; },
      onExit: () => {},
      onClose: () => {},
      onSpawnError: (error) => { failure = error; },
    },
    options.spawnImpl,
    new PiWireCodec(limits.frameBytes),
  );
  transport.start();
  transport.send({ type: "get_state", id: "state" });
  const deadline = Date.now() + 20_000;
  while (!state && !failure && Date.now() < deadline && !transport.closed)
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 10));
  await transport.dispose();
  if (failure || !state || state.success === false) return undefined;
  const data = obj(state.data) ?? state;
  const model = obj(data.model);
  const provider = str(model?.provider);
  const id = str(model?.id);
  return provider && id ? `${provider}/${id}` : undefined;
}

/** Frozen OmpCLI.listModels: the signed-in catalog comes from
 *  `omp models --json`; the current selector is a small throwaway RPC probe. */
export async function probeOmpModelCatalog(probe: {
  executable: string;
  argsPrefix?: string[];
  workingDirectory: string;
  environment: Record<string, string>;
}, options: PiSessionOptions = {}): Promise<CodexModelOption[]> {
  const spec = catalogSpawnSpec(probe, ["models", "--json"], options);
  const [capture, currentSelector] = await Promise.all([
    captureProcess(spec, options, 30_000),
    probeOmpCurrentModel(probe, options),
  ]);
  let parsed: unknown;
  try {
    parsed = JSON.parse(capture.stdout);
  } catch {
    parsed = undefined;
  }
  const items = arr(obj(parsed)?.models);
  if (capture.code !== 0 || !items.length) {
    const detail = trimmed(capture.stderr) ?? trimmed(capture.stdout) ?? (capture.code !== 0 ? `exit ${capture.code}` : "");
    throw new PiSessionError(`omp could not list its models.${detail ? ` ${detail.split("\n")[0]}` : ""}`, "PI_PROBE_FAILED");
  }
  const optionsOut: CodexModelOption[] = [];
  for (const itemValue of items) {
    const item = obj(itemValue);
    if (!item) continue;
    const provider = str(item.provider);
    const id = str(item.id);
    if (!provider || !id) continue;
    const fullID = `${provider}/${id}`;
    const efforts = arr(item.thinking).map((entry) => str(entry)).filter((entry): entry is string => !!entry);
    optionsOut.push({
      id: fullID,
      name: str(item.name) ?? id,
      detail: provider,
      efforts,
      ...(efforts.includes("medium") ? { defaultEffort: "medium" } : efforts[0] ? { defaultEffort: efforts[0] } : {}),
      isDefault: fullID === currentSelector,
    });
  }
  if (!optionsOut.length) throw new PiSessionError("omp listed no models.", "PI_MODELS_EMPTY");
  return optionsOut.sort((a, b) => (a.detail ?? "").localeCompare(b.detail ?? "") || a.name.localeCompare(b.name));
}

export async function probePiModelCatalog(probe: {
  executable: string;
  argsPrefix?: string[];
  workingDirectory: string;
  environment: Record<string, string>;
}, options: PiSessionOptions = {}): Promise<CodexModelOption[]> {
  const args = ["--mode", "rpc", "--no-session", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files"];
  const spec = options.makeSpawnSpec
    ? options.makeSpawnSpec({
      provider: "pi",
      executable: probe.executable,
      ...(probe.argsPrefix?.length ? { argsPrefix: probe.argsPrefix } : {}),
      workingDirectory: probe.workingDirectory,
      environment: probe.environment,
      runtimeMode: "supervised",
      interactionMode: "build",
      supportDirectory: probe.workingDirectory,
    }, args)
    : {
      executable: probe.executable,
      args: [...probe.argsPrefix ?? [], ...args],
      cwd: probe.workingDirectory,
      env: { ...probe.environment, PI_SKIP_VERSION_CHECK: "1" },
    };
  const limits: TransportLimits = { ...DEFAULT_TRANSPORT_LIMITS, ...options.transportLimits };
  const responses = new Map<string, PiWireMessage>();
  let failure: Error | undefined;
  const transport = new StdioTransport<PiWireMessage>(
    spec,
    limits,
    {
      onFrame: (frame) => {
        if (frame.type !== "response") return;
        const id = str(frame.id);
        if (id === "state" || id === "models") responses.set(id, frame);
      },
      onProtocolError: (error) => { failure = error; },
      onExit: () => {},
      onClose: () => {},
      onSpawnError: (error) => { failure = error; },
    },
    options.spawnImpl,
    new PiWireCodec(limits.frameBytes),
  );
  transport.start();
  transport.send({ type: "get_state", id: "state" });
  transport.send({ type: "get_available_models", id: "models" });
  const deadline = Date.now() + 30_000;
  while (responses.size < 2 && !failure && Date.now() < deadline && !transport.closed)
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 10));
  await transport.dispose();
  if (failure) throw new PiSessionError(`Pi could not start: ${failure.message}`, "PI_PROBE_FAILED");
  const state = responses.get("state");
  const modelsResponse = responses.get("models");
  if (!state || !modelsResponse) throw new PiSessionError("Pi could not start: the model catalog probe did not answer.", "PI_PROBE_FAILED");
  if (state.success === false) throw new PiSessionError(`Pi could not start: ${str(state.error) ?? "get_state was rejected"}`, "PI_PROBE_FAILED");
  if (modelsResponse.success === false) throw new PiSessionError(str(modelsResponse.error) ?? "Pi could not list models.", "PI_PROBE_FAILED");
  const stateData = obj(state.data) ?? state;
  const currentModel = obj(stateData.model);
  const current = currentModel && str(currentModel.provider) && str(currentModel.id)
    ? { provider: str(currentModel.provider)!, id: str(currentModel.id)! }
    : undefined;
  const modelsData = obj(modelsResponse.data) ?? modelsResponse;
  const items = arr(modelsData.models);
  const optionsOut: CodexModelOption[] = [];
  for (const itemValue of items) {
    const item = obj(itemValue);
    if (!item) continue;
    const provider = str(item.provider);
    const id = str(item.id);
    if (!provider || !id) continue;
    const fullID = `${provider}/${id}`;
    const reasoning = item.reasoning === true;
    const isDefault = current !== undefined && (current.id.includes("/") ? fullID === current.id : provider === current.provider && id === current.id);
    optionsOut.push({
      id: fullID,
      name: str(item.name) ?? id,
      detail: provider,
      efforts: reasoning ? [...PI_THINKING_LEVELS] : [],
      ...(reasoning ? { defaultEffort: "medium" } : {}),
      isDefault,
    });
  }
  if (!optionsOut.length) throw new PiSessionError("Pi listed no models.", "PI_MODELS_EMPTY");
  return optionsOut.sort((a, b) => (a.detail ?? "").localeCompare(b.detail ?? "") || a.name.localeCompare(b.name));
}

