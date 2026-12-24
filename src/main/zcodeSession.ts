// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Line-framed ZCode Protocol session translated from Tivano for macOS v3.5.1
// (3a5aed4f306ca57c5dbfa5cc364acc53d78a9e7b):
//   Tivano/Services/Providers/ZCodeSession.swift
//   Tivano/Core/Support/JSONRPC.swift
//   Tivano/Core/Support/StdioProcess.swift
// The Windows transport is the repository's bounded stdio transport; wire
// payloads, request ordering, permissions, questions, streaming and usage
// accounting follow the Swift state machine. Tests use a synthetic peer only.

import { existsSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import type { CodexQuestion, InteractionMode, RuntimeMode } from "../shared/types";
import type {
  PiApprovalEvent,
  PiSessionEvent,
  PiToolCall,
  PiToolUpdate,
  PiWireMessage,
} from "./piRpcSession";
import {
  NdjsonLineDecoder,
  ProtocolError,
  encodeJsonLine,
  type SizedWireFrame,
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
import {
  buildZCodeEnvironment,
  zcodeAccountProviderID,
  zcodeBuiltinConfigFile,
  zcodeBuiltinRevision,
  zcodeModels,
  zcodeRuntimePreferences,
  ZCODE_DEFAULT_EFFORT,
  ZCODE_EFFORTS,
  type ZCodeLaunch,
  type ZCodeRegion,
} from "./zcodeRuntimeConfig";

type Json = Record<string, unknown>;
const obj = (value: unknown): Json | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : undefined;
const arr = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const str = (value: unknown): string | undefined => typeof value === "string" ? value : undefined;
const intValue = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) ? value : undefined;
const boolValue = (value: unknown): boolean | undefined => typeof value === "boolean" ? value : undefined;
const bounded = (text: string, max = 16_000): string => text.length > max ? text.slice(-max) : text;

export class ZCodeWireCodec {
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
        return { frames, error: new ProtocolError("ZCode frame is not valid JSON", "BAD_JSON") };
      }
      if (!obj(parsed))
        return { frames, error: new ProtocolError("ZCode frame is not a JSON object", "BAD_ENVELOPE") };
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

export class ZCodeSessionError extends Error {
  constructor(message: string, readonly code = "ZCODE_SESSION_FAILED") {
    super(message);
    this.name = "ZCodeSessionError";
  }
}

export interface ZCodeTurnInput {
  text: string;
  model?: string;
  effort?: string;
  runtimeMode: RuntimeMode;
  interactionMode: InteractionMode;
}

export interface ZCodeSessionConfiguration {
  launch: ZCodeLaunch;
  apiKey?: string | null;
  workingDirectory: string;
  environment: Record<string, string>;
  resumeID?: string;
  model?: string;
  effort?: string;
  runtimeMode: RuntimeMode;
  interactionMode: InteractionMode;
  region?: ZCodeRegion;
  modelCatalog?: readonly { id: string }[];
}

export interface ZCodeSessionOptions {
  spawnImpl?: SpawnImpl;
  makeSpawnSpec?: (configuration: ZCodeSessionConfiguration, args: string[]) => SpawnSpec;
  transportLimits?: Partial<TransportLimits>;
  requestTimeoutMs?: number;
  runtimePreferences?: () => Record<string, unknown>;
}

type PendingRequest =
  | { kind: "permission"; id: string | number; payloads: Record<string, unknown> }
  | { kind: "question"; id: string | number; questions: CodexQuestion[] };

function relativePath(path: string, root: string): string {
  if (!isAbsolute(path)) return path;
  const rel = relative(root, path).replace(/\\/g, "/");
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path;
}

function unwrapShell(command: string): string {
  const text = command.trim();
  for (const prefix of ["/bin/zsh -lc ", "/bin/bash -lc ", "bash -lc ", "zsh -lc ", "/bin/sh -c ", "sh -c "]) {
    if (!text.startsWith(prefix)) continue;
    let rest = text.slice(prefix.length);
    const quote = rest[0];
    if (rest.length >= 2 && (quote === "'" || quote === '"') && rest.endsWith(quote)) rest = rest.slice(1, -1);
    return rest;
  }
  return text;
}

function textBlocks(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.map((block) => {
    const row = obj(block);
    return row?.type === "text" ? str(row.text) ?? "" : typeof block === "string" ? block : "";
  }).join("");
}

function modeFor(runtime: RuntimeMode, interaction: InteractionMode): string {
  if (interaction === "plan") return "plan";
  switch (runtime) {
    case "supervised": return "build";
    case "autoAcceptEdits": return "edit";
    case "auto": return "guarded";
    case "fullAccess": return "yolo";
  }
}

function idKey(id: unknown): string {
  return typeof id === "number" ? String(id) : str(id) ?? "";
}

/** ZCode's newline-delimited JSON-RPC session. One instance owns one child;
 *  durable resume ids belong to the provider adapter/store, not this class. */
export class ZCodeSession {
  onEvent: ((event: PiSessionEvent) => void) | undefined;
  transport: StdioTransport<PiWireMessage> | undefined;
  sessionID: string | undefined;

  private nextID = 1;
  private pendingResponses = new Map<string, {
    resolve: (value: PiWireMessage | null) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }>();
  private pendingRequests = new Map<string, PendingRequest>();
  private connectionClosed = false;
  private stopping = false;
  private starting = false;
  private closePromise: Promise<ChildCleanupResult> | null = null;
  private turnID: string | undefined;
  private completedTurns = new Set<string>();
  private activeModel: string | undefined;
  private appliedMode: string | undefined;
  private message: { id: string; text: string } | undefined;
  private reasoning: { id: string; text: string } | undefined;
  private turnUsage = { input: 0, output: 0, cached: 0 };
  private startedTools = new Set<string>();
  private launchError: string | undefined;

  constructor(
    readonly configuration: ZCodeSessionConfiguration,
    private readonly options: ZCodeSessionOptions = {},
  ) {}

  get isRunning(): boolean {
    return !!this.transport && !this.transport.closed && !this.connectionClosed;
  }
  get isStarting(): boolean { return this.starting; }
  get isStopping(): boolean { return this.stopping; }
  get workingDirectory(): string { return this.configuration.workingDirectory; }
  private get providerID(): string { return zcodeAccountProviderID(this.configuration.region ?? "global"); }

  private emit(event: PiSessionEvent): void {
    try { this.onEvent?.(event); } catch { /* provider callbacks are isolated by the adapter */ }
  }

  private spawnSpec(args: string[]): SpawnSpec {
    if (this.options.makeSpawnSpec) return this.options.makeSpawnSpec(this.configuration, args);
    return {
      executable: this.configuration.launch.runtime,
      args,
      cwd: this.configuration.workingDirectory,
      env: buildZCodeEnvironment(this.configuration.launch, this.configuration.environment),
    };
  }

  async start(): Promise<string> {
    if (this.sessionID && this.isRunning) return this.sessionID;
    if (this.transport) throw new ZCodeSessionError("ZCode session has already been started", "ZCODE_BUSY");
    const { launch } = this.configuration;
    if (!existsSync(launch.entry) || !existsSync(launch.runtime))
      throw new ZCodeSessionError("ZCode is not installed. Install the ZCode app, then refresh in Settings › Provider management.", "ZCODE_NOT_INSTALLED");
    const builtinFile = zcodeBuiltinConfigFile(launch);
    const revision = zcodeBuiltinRevision(builtinFile);
    if (!revision) throw new ZCodeSessionError("ZCode's bundled provider configuration could not be read.", "ZCODE_CONFIG_UNAVAILABLE");
    const args = [launch.entry, "app-server", "--stdio"];
    const spec = this.spawnSpec(args);
    if (builtinFile) spec.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = builtinFile;
    const limits: TransportLimits = {
      ...DEFAULT_TRANSPORT_LIMITS,
      frameBytes: 16 * 1024 * 1024 + 1024,
      stdinQueueBytes: 32 * 1024 * 1024,
      ...this.options.transportLimits,
    };
    this.starting = true;
    this.stopping = false;
    this.connectionClosed = false;
    const transport = new StdioTransport<PiWireMessage>(spec, limits, {
      onFrame: (frame) => this.handle(frame),
      onProtocolError: (error) => this.protocolFailure(error),
      onExit: () => {},
      onClose: () => this.didClose(),
      onSpawnError: (error) => { this.launchError = error.message; },
    }, this.options.spawnImpl, new ZCodeWireCodec(limits.frameBytes));
    this.transport = transport;
    transport.start();
    try {
      const account = await this.request("provider/updateAccountConfig", {
        revision: "tivano-1",
        basedOnZCodeBuiltinRevision: revision,
        providers: { [this.providerID]: { access: { type: "zhipu-account", entitled: true } } },
        states: { [this.providerID]: { availability: "available", entitled: true, current: true } },
      });
      if (str(account?.status) !== "received")
        throw new ZCodeSessionError("ZCode did not accept the account configuration.", "ZCODE_ACCOUNT_REJECTED");
      const mode = modeFor(this.configuration.runtimeMode, this.configuration.interactionMode);
      const result = this.configuration.resumeID
        ? await this.request("session/resume", { sessionId: this.configuration.resumeID })
        : await this.request("session/create", {
            workspace: { workspacePath: this.workingDirectory, workspaceKey: this.workingDirectory },
            model: this.selection(this.configuration.model, this.configuration.effort),
            mode,
            persistence: "deferred",
          });
      const id = str(obj(result?.session)?.sessionId);
      if (!id || (this.configuration.resumeID && this.configuration.resumeID !== id))
        throw new ZCodeSessionError("ZCode did not return the requested session.", "ZCODE_SESSION_REJECTED");
      this.sessionID = id;
      await this.setMode(mode);
      await this.request("session/subscribe", { sessionId: id, deliveryKind: "desktop-continuous" });
      this.emit({ type: "sessionReady", sessionID: id });
      return id;
    } catch (error) {
      this.stop();
      await transport.dispose().catch(() => undefined);
      throw error;
    } finally {
      this.starting = false;
    }
  }

  private selection(model: string | undefined, effort: string | undefined): Json {
    const configured = model
      ?? this.configuration.model
      ?? this.configuration.modelCatalog?.[0]?.id
      ?? zcodeModels(zcodeBuiltinConfigFile(this.configuration.launch), this.configuration.region ?? "global")[0]?.id
      ?? "GLM-5.3";
    this.activeModel = configured;
    const level = effort && (ZCODE_EFFORTS as readonly string[]).includes(effort) ? effort : ZCODE_DEFAULT_EFFORT;
    return { providerId: this.providerID, modelId: configured, options: { reasoningLevel: level } };
  }

  private async setMode(mode: string): Promise<void> {
    if (!this.sessionID) throw new ZCodeSessionError("ZCODE_NOT_RUNNING", "ZCODE_NOT_RUNNING");
    await this.request("session/setMode", { sessionId: this.sessionID, mode });
    this.appliedMode = mode;
  }

  async send(input: ZCodeTurnInput): Promise<void> {
    if (this.stopping || !this.sessionID || !this.isRunning) throw new ZCodeSessionError("ZCODE_NOT_RUNNING", "ZCODE_NOT_RUNNING");
    const mode = modeFor(input.runtimeMode, input.interactionMode);
    if (this.appliedMode !== mode) await this.setMode(mode);
    const result = await this.request("session/send", {
      sessionId: this.sessionID,
      content: input.text,
      modelSelection: this.selection(input.model, input.effort),
    });
    if (result?.accepted !== true) throw new ZCodeSessionError("ZCode did not accept the message.", "ZCODE_SEND_REJECTED");
  }

  private request(method: string, params: unknown, timeoutMs = this.options.requestTimeoutMs ?? 90_000): Promise<Json | null> {
    const transport = this.transport;
    if (!transport || this.connectionClosed || transport.closed)
      return Promise.reject(new ZCodeSessionError("ZCODE_NOT_RUNNING", "ZCODE_NOT_RUNNING"));
    const numeric = this.nextID++;
    const key = String(numeric);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingResponses.delete(key);
        reject(new ZCodeSessionError(`ZCode timed out during ${method}.`, "ZCODE_TIMEOUT"));
      }, timeoutMs);
      timer.unref();
      this.pendingResponses.set(key, { resolve: resolve as (value: PiWireMessage | null) => void, reject, timer });
      if (!transport.send({ id: numeric, method, params })) {
        clearTimeout(timer);
        this.pendingResponses.delete(key);
        reject(new ZCodeSessionError("The agent input queue is full or the connection closed.", "ZCODE_WRITE_FAILED"));
      }
    });
  }

  private settlePendingResponses(error?: Error): void {
    for (const pending of this.pendingResponses.values()) {
      clearTimeout(pending.timer);
      if (error) pending.reject(error);
      else pending.resolve(null);
    }
    this.pendingResponses.clear();
  }

  interrupt(): void {
    if (!this.sessionID) return;
    void this.request("session/stop", { sessionId: this.sessionID }, 10_000).catch(() => null);
  }

  async compact(): Promise<void> {
    if (!this.sessionID || !this.isRunning) throw new ZCodeSessionError("ZCODE_NOT_RUNNING", "ZCODE_NOT_RUNNING");
    await this.request("session/compact", { sessionId: this.sessionID }, 120_000);
  }

  stop(): void {
    if (this.stopping) return;
    this.stopping = true;
    this.settlePendingResponses();
    this.resolvePendingRequests();
    const transport = this.transport;
    if (!transport) return;
    this.closePromise = (async () => {
      if (!transport.closed && this.sessionID)
        await this.request("session/close", { sessionId: this.sessionID }, 2_000).catch(() => null);
      return await transport.dispose();
    })();
  }

  async stopAndWait(timeoutMs = 5000): Promise<ChildCleanupResult | undefined> {
    const transport = this.transport;
    this.stop();
    if (!transport) return undefined;
    return await Promise.race([
      this.closePromise ?? transport.dispose(),
      new Promise<ChildCleanupResult>((resolve) => setTimeout(() => resolve({
        pid: transport.pid,
        confirmed: false,
        exitCode: transport.exitCode,
        signal: transport.signal,
        problem: "CLEANUP_INCOMPLETE",
      }), timeoutMs)),
    ]);
  }

  private respond(id: unknown, result: unknown, ack?: (error: Error | null) => void): boolean {
    const value = typeof id === "number" || typeof id === "string" ? id : 0;
    return this.transport?.send({ id: value, result }, ack) === true;
  }

  private respondError(id: unknown, code: number, message: string): void {
    const value = typeof id === "number" || typeof id === "string" ? id : 0;
    this.transport?.send({ id: value, error: { code, message } });
  }

  resolveApproval(requestID: string, optionID: string, delivered: (ok: boolean) => void = () => {}): void {
    const pending = this.pendingRequests.get(requestID);
    if (!pending || pending.kind !== "permission" || !(optionID in pending.payloads)) {
      delivered(false);
      return;
    }
    const ok = this.respond(pending.id, pending.payloads[optionID], (error) => {
      const succeeded = !error;
      if (succeeded && this.pendingRequests.delete(requestID)) this.emit({ type: "requestResolved", id: requestID });
      delivered(succeeded);
    });
    if (!ok) delivered(false);
  }

  answerQuestion(requestID: string, answers: Record<string, string[]>, _opts: Record<string, never> = {}, delivered: (ok: boolean) => void = () => {}): void {
    const pending = this.pendingRequests.get(requestID);
    if (!pending || pending.kind !== "question") {
      delivered(false);
      return;
    }
    const content: Record<string, string> = {};
    for (const question of pending.questions) {
      const values = (answers[question.id] ?? []).map((value) => value.trim()).filter(Boolean);
      if (values.length) content[question.prompt] = values.join(", ");
    }
    const result = Object.keys(content).length === 0
      ? { action: "decline" }
      : { action: "accept", content: { answers: content } };
    const ok = this.respond(pending.id, result, (error) => {
      const succeeded = !error;
      if (succeeded && this.pendingRequests.delete(requestID)) this.emit({ type: "requestResolved", id: requestID });
      delivered(succeeded);
    });
    if (!ok) delivered(false);
  }

  private handle(message: PiWireMessage): void {
    if (typeof message.method === "string") {
      if ("id" in message) this.handleRequest(message.id, message.method, obj(message.params) ?? {});
      else this.handleNotification(message.method, obj(message.params) ?? {});
      return;
    }
    if (!("id" in message)) return;
    const key = idKey(message.id);
    let pendingKey = key;
    let pending = this.pendingResponses.get(key);
    if (!pending && message.id === null && this.pendingResponses.size === 1) {
      pendingKey = [...this.pendingResponses.keys()][0]!;
      pending = this.pendingResponses.get(pendingKey);
    }
    if (!pending) return;
    this.pendingResponses.delete(pendingKey);
    clearTimeout(pending.timer);
    const error = obj(message.error);
    if (error) pending.reject(new ZCodeSessionError(str(error.message) ?? "ZCode reported an error.", "ZCODE_RPC_ERROR"));
    else pending.resolve((obj(message.result) ?? message.result ?? null) as PiWireMessage | null);
  }

  private handleRequest(rawID: unknown, method: string, params: Json): void {
    const key = idKey(rawID);
    if (method === "session/requestRuntimePreferences") {
      this.respond(rawID, this.options.runtimePreferences?.() ?? zcodeRuntimePreferences());
      return;
    }
    if (method === "interaction/requestProviderRuntimeHeaders") {
      const keyText = this.configuration.apiKey?.trim();
      this.respond(rawID, keyText
        ? { headersApplied: true, requestAuth: { apiKey: keyText } }
        : { headersApplied: false, errorMessage: "ZCode needs your GLM Coding Plan key. Add it in Settings › Provider management › Z.ai." });
      return;
    }
    if (method === "interaction/requestPermission") {
      const name = str(params.toolName) ?? "Tool";
      const payloads: Record<string, unknown> = {};
      const options = arr(params.options).flatMap((value) => {
        const row = obj(value);
        const optionID = str(row?.optionId);
        if (!optionID || row?.response === undefined) return [];
        payloads[optionID] = row.response;
        return [{
          id: optionID,
          title: str(row.name) ?? optionID,
          role: str(row.kind) === "allow_once" ? "approve" as const : "decline" as const,
        }];
      });
      this.pendingRequests.set(key, { kind: "permission", id: rawID as string | number, payloads });
      const input = obj(params.input);
      const path = str(input?.file_path);
      const reasonText = str(params.reason);
      const toolCallID = str(params.toolCallId);
      const kind = name === "Bash" ? "command" : ["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(name) ? "fileChange" : "tool";
      const request: PiApprovalEvent = {
        id: key,
        kind,
        title: str(input?.command) ?? (path ? relativePath(path, this.workingDirectory) : name),
        ...(reasonText ? { reason: reasonText } : {}),
        options,
        ...(toolCallID ? { toolItemID: toolCallID } : {}),
      };
      this.emit({ type: "approval", request });
      return;
    }
    if (method === "interaction/requestUserInput") {
      let questions = arr(params.questions).flatMap((value, index): CodexQuestion[] => {
        const row = obj(value);
        const prompt = str(row?.question);
        if (!prompt) return [];
        return [{
          id: String(index), header: str(row!.header) ?? "", prompt,
          choices: arr(row!.options).flatMap((option) => {
            const choice = obj(option); const label = str(choice?.label);
            const detail = str(choice?.description);
            return label ? [{ label, ...(detail ? { detail } : {}) }] : [];
          }),
          allowsMultiple: boolValue(row!.multiSelect) === true,
          allowsOther: true, isSecret: false,
        }];
      });
      if (!questions.length && str(params.prompt))
        questions = [{ id: "0", header: "", prompt: str(params.prompt)!, choices: [], allowsMultiple: false, allowsOther: true, isSecret: false }];
      if (!questions.length) { this.respond(rawID, { action: "decline" }); return; }
      this.pendingRequests.set(key, { kind: "question", id: rawID as string | number, questions });
      this.emit({ type: "question", request: { id: key, questions } });
      return;
    }
    this.respondError(rawID, -32601, "Method not found");
  }

  private handleNotification(method: string, params: Json): void {
    const session = str(params.sessionId);
    if (session && this.sessionID && session !== this.sessionID) return;
    if (method === "v4/telemetry/event") {
      const id = str(params.turnId); const status = str(params.status);
      if (str(params.kind) === "turn.terminal" && id && id === this.turnID && status && status !== "success")
        this.finishTurn(id, ["cancelled", "interrupted"].includes(status) ? "interrupted" : "failed", str(params.errorMessage));
      return;
    }
    if (method !== "session/event") return;
    const payload = obj(params.payload) ?? {}; const type = str(params.type); const id = str(params.turnId);
    if (type === "session.titleUpdated") {
      if (str(payload.source) === "generated" && str(payload.title)) this.emit({ type: "title", title: str(payload.title)! });
      return;
    }
    if (type === "turn.started" && id && !this.completedTurns.has(id) && this.turnID !== id) {
      this.turnID = id; this.turnUsage = { input: 0, output: 0, cached: 0 };
      this.emit({ type: "turnStarted", providerTurnID: id });
    }
    if (id && this.completedTurns.has(id)) return;
    if (id && this.turnID && id !== this.turnID) return;
    const earlyError = obj(payload.error);
    if (type !== "tool.updated" && type !== "turn.completed" && earlyError && id && id === this.turnID) {
      this.finishTurn(id, "failed", str(earlyError.message) ?? "ZCode reported an error."); return;
    }
    if (type === "model.streaming") this.handleStreaming(payload);
    else if (type === "tool.updated") this.handleToolResult(payload);
    else if (type === "session.updated") {
      if (payload.hookEventName !== undefined || str(payload.querySource) !== "main_turn") return;
      const usage = obj(payload.usage); const input = intValue(usage?.inputTokens); const output = intValue(usage?.outputTokens);
      if (input === undefined || output === undefined) return;
      this.turnUsage.input += input; this.turnUsage.output += output; this.turnUsage.cached += intValue(usage?.cacheReadTokens) ?? 0;
      this.emit({ type: "usage", usedTokens: input + output, ...(intValue(payload.contextWindow) !== undefined ? { windowTokens: intValue(payload.contextWindow) } : {}) });
    } else if (type === "turn.completed") {
      if (!id || id !== this.turnID) return;
      this.finishMessage(); this.finishReasoning();
      const usage = obj(payload.usage); const input = intValue(usage?.inputTokens); const output = intValue(usage?.outputTokens);
      if (input !== undefined && output !== undefined) this.turnUsage = { input, output, cached: intValue(usage?.cacheReadTokens) ?? 0 };
      const resultType = str(payload.resultType); const errorObject = obj(payload.error);
      const errorText = str(errorObject?.message) ?? str(payload.error) ?? str(payload.errorMessage);
      if (resultType === "cancelled") this.finishTurn(id, "interrupted");
      else if (resultType?.startsWith("error_") || errorObject) this.finishTurn(id, "failed", errorText ?? "ZCode reported an error.");
      else this.finishTurn(id, "completed");
    }
  }

  private handleStreaming(payload: Json): void {
    const kind = str(payload.kind);
    if (kind === "text_delta" || kind === "reasoning_delta") {
      const id = str(payload.assistantMessageId); const delta = str(payload.delta);
      if (!id || delta === undefined) return;
      if (this.message && this.message.id !== id) this.finishMessage();
      if (this.reasoning && this.reasoning.id !== id) this.finishReasoning();
      if (kind === "text_delta") {
        this.message ??= { id, text: "" }; this.message.text += delta;
        this.emit({ type: "messageDelta", id, text: delta });
      } else {
        this.reasoning ??= { id, text: "" }; this.reasoning.text += delta;
        this.emit({ type: "reasoningDelta", id: `${id}:reasoning`, text: delta });
      }
      return;
    }
    if (kind !== "tool_call") return;
    const id = str(payload.toolCallId); if (!id) return;
    const name = str(payload.toolName) ?? "Tool"; const input = obj(payload.input) ?? {};
    const path = str(input.file_path); const rel = path ? relativePath(path, this.workingDirectory) : undefined;
    let call: PiToolCall;
    if (name === "Bash") call = { kind: "command", title: str(input.command) ? unwrapShell(str(input.command)!) : name };
    else if (["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(name)) call = { kind: "edit", title: rel ?? name };
    else if (name === "Read") call = { kind: "read", title: rel ?? name };
    else if (name === "Grep" || name === "Glob") call = { kind: "search", title: str(input.pattern) ?? name, ...(rel ? { detail: rel } : {}) };
    else if (name === "Agent" || name === "Task") call = { kind: "agent", title: str(input.description) ?? "Subagent", ...(str(input.subagent_type) ? { detail: str(input.subagent_type)! } : {}) };
    else call = { kind: "other", title: name, ...(Object.keys(input).length ? { detail: bounded(JSON.stringify(input)) } : {}) };
    this.startedTools.add(id); this.emit({ type: "toolStarted", id, call });
  }

  private handleToolResult(payload: Json): void {
    if (str(payload.kind) !== "result") return;
    const id = str(payload.toolCallId); const result = obj(payload.result);
    if (!id || !result) return;
    if (str(payload.source) === "subagent" && !this.startedTools.has(id)) return;
    const update: PiToolUpdate = { output: textBlocks(result.content), status: result.success === true ? "completed" : "failed" };
    const display = obj(result.display); const hunks = arr(display?.structuredPatch);
    const displayPath = str(display?.filePath);
    if (str(display?.kind) === "file_diff" && displayPath && hunks.length) {
      const lines = hunks.flatMap((hunk) => arr(obj(hunk)?.lines).map(str).filter((line): line is string => !!line));
      if (lines.length) update.edits = [{ path: relativePath(displayPath, this.workingDirectory), old: "", new: lines.join("\n") }];
    }
    this.emit({ type: "toolUpdated", id, update });
  }

  private finishMessage(): void {
    const message = this.message; if (!message) return;
    this.message = undefined; this.emit({ type: "messageCompleted", id: message.id, text: message.text });
  }
  private finishReasoning(): void {
    const reasoning = this.reasoning; if (!reasoning) return;
    this.reasoning = undefined; this.emit({ type: "reasoningCompleted", id: `${reasoning.id}:reasoning`, text: reasoning.text });
  }
  private finishTurn(id: string, status: "completed" | "failed" | "interrupted", error?: string): void {
    if (this.completedTurns.has(id)) return;
    this.completedTurns.add(id); this.finishMessage(); this.finishReasoning();
    if (this.turnID === id) this.turnID = undefined;
    if (this.turnUsage.input + this.turnUsage.output > 0)
      this.emit({ type: "tokenSpend", totalTokens: this.turnUsage.input + this.turnUsage.output, inputTokens: this.turnUsage.input, outputTokens: this.turnUsage.output, cachedInputTokens: this.turnUsage.cached, ...(this.activeModel ? { model: this.activeModel } : {}) });
    this.turnUsage = { input: 0, output: 0, cached: 0 };
    this.resolvePendingRequests();
    this.emit({ type: "turnCompleted", status, ...(error ? { error } : {}) });
  }

  private resolvePendingRequests(): void {
    const ids = [...this.pendingRequests.keys()];
    this.pendingRequests.clear();
    for (const id of ids) this.emit({ type: "requestResolved", id });
  }

  private protocolFailure(error: Error): void {
    this.settlePendingResponses(error);
    if (this.turnID) this.finishTurn(this.turnID, "failed", error.message);
    else this.emit({ type: "notice", level: "error", message: error.message });
    this.resolvePendingRequests();
  }

  private didClose(): void {
    if (this.connectionClosed) return;
    this.connectionClosed = true;
    const stderrTail = this.transport?.stderrTail() ?? "";
    const tail = stderrTail.trim() ? stderrTail : this.launchError ?? "";
    this.settlePendingResponses(new ZCodeSessionError(tail || "The agent process exited.", "ZCODE_CLOSED"));
    if (this.turnID)
      this.finishTurn(this.turnID, this.stopping ? "interrupted" : "failed", this.stopping ? undefined : (tail || "The agent process exited."));
    this.resolvePendingRequests();
    if (!this.stopping) this.emit({ type: "exited", ...(tail ? { error: tail } : {}) });
  }
}
