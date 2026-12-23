// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// GitHub Copilot provider session translated from Tivano for macOS v3.5.1:
//   Tivano/Services/Providers/CopilotSession.swift
//   Tivano/Core/Support/JSONRPC.swift
//   Tivano/Core/Support/StdioFramer.swift
// One `copilot --headless --stdio` process per thread, Content-Length framed.
// Sessions are created/resumed under Tivano's own id, turns arrive as
// session.event notifications, permissions are answered through
// session.permissions.handlePendingPermissionRequest, and userInput/request
// plus exitPlanMode.request are answered in place.

import { randomUUID } from "node:crypto";
import { isAbsolute, relative } from "node:path";
import type {
  CodexModelOption,
  CodexQuestion,
  InteractionMode,
  RuntimeMode,
  TodoStep,
  ToolKind,
} from "../shared/types";
import type { AcpApprovalEvent, AcpApprovalOption, AcpToolCall, AcpToolUpdate } from "./acpSession";
import {
  AcpJsonRpc,
  acpRpcIdWire,
  type AcpRpcId,
  type AcpWireMessage,
} from "./acpProtocol";
import { COPILOT_FRAME_BYTES, copilotWireCodec } from "./copilotProtocol";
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
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const bool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);
const trimmed = (v: unknown): string | undefined => {
  const s = str(v)?.trim();
  return s ? s : undefined;
};
const compactString = (v: unknown): string => {
  if (v === null || v === undefined) return "null";
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
};
const singleLine = (text: string): string => text.replace(/\s+/g, " ").trim();

export class CopilotSessionError extends Error {
  constructor(message: string, readonly code = "COPILOT_SESSION_FAILED") {
    super(message);
    this.name = "CopilotSessionError";
  }
}

export interface CopilotPromptImage {
  path: string;
  mimeType: string;
  name?: string;
}

export interface CopilotTurnInput {
  text: string;
  images?: readonly CopilotPromptImage[];
  model?: string;
  effort?: string;
  runtimeMode: RuntimeMode;
  interactionMode: InteractionMode;
}

export interface CopilotSessionConfiguration {
  executable: string;
  workingDirectory: string;
  environment: Record<string, string>;
  resumeID?: string;
  model?: string;
  effort?: string;
  runtimeMode: RuntimeMode;
  interactionMode: InteractionMode;
  /** Frozen Hydra delegation policy. Its presence means Tivano owns every
   *  head, so Copilot's own `task` tool is excluded. */
  hydraPolicy?: string;
  appendSystemPrompt?: string;
  deniesShell?: boolean;
  /** Main-owned MCP launch arguments. Probe sessions pass the disable list. */
  mcpArguments?: string[];
  clientVersion?: string;
}

export interface CopilotAgentSpawn {
  id: string;
  toolUseID?: string;
  description: string;
  prompt?: string;
  model?: string;
}

export type CopilotApprovalEvent = AcpApprovalEvent & { reason?: string | undefined };

export type CopilotSessionEvent =
  | { type: "turnStarted"; providerTurnID?: string | undefined }
  | { type: "messageDelta"; id: string; text: string }
  | { type: "messageCompleted"; id: string; text: string }
  | { type: "reasoningDelta"; id: string; text: string }
  | { type: "reasoningCompleted"; id: string; text: string }
  | { type: "toolStarted"; id: string; call: AcpToolCall }
  | { type: "toolUpdated"; id: string; update: AcpToolUpdate }
  | { type: "toolOutput"; id: string; text: string }
  | { type: "todos"; steps: TodoStep[] }
  | { type: "commands"; commands: { name: string; detail: string }[] }
  | { type: "approval"; request: CopilotApprovalEvent }
  | { type: "question"; request: { id: string; questions: CodexQuestion[] } }
  | { type: "planCompleted"; id: string; markdown: string }
  | { type: "requestResolved"; id: string }
  | { type: "modeChanged"; interaction: InteractionMode }
  | { type: "title"; title: string }
  | { type: "usage"; usedTokens: number; windowTokens?: number | undefined }
  | { type: "tokenSpend"; totalTokens: number; inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; model?: string; agentID?: string }
  | { type: "notice"; level: "info" | "warning" | "error"; message: string }
  | { type: "agentEvent"; agentID: string; event: CopilotSessionEvent }
  | { type: "agentStarted"; agent: CopilotAgentSpawn }
  | { type: "agentFinished"; agentID: string; status: "completed" | "failed" | "interrupted"; summary?: string | undefined }
  | { type: "turnCompleted"; status: "completed" | "failed" | "interrupted"; error?: string }
  | { type: "exited"; error?: string };

type PendingRequest =
  | { kind: "permission"; request: Json; toolCallID?: string | undefined }
  | { kind: "question"; id: AcpRpcId; choices: string[] }
  | { kind: "planExit"; id: AcpRpcId };

export interface CopilotSessionOptions {
  spawnImpl?: SpawnImpl;
  transportLimits?: TransportLimits;
  handshakeTimeoutMs?: number;
  makeSpawnSpec?: (configuration: CopilotSessionConfiguration, args: string[]) => SpawnSpec;
}

function rpcKey(id: AcpRpcId): string {
  return id.kind === "int" ? String(id.value) : id.value;
}

function relativePath(path: string, base: string): string {
  if (!isAbsolute(path)) return path;
  const rel = relative(base, path).replace(/\\/g, "/");
  return rel && !rel.startsWith("..") ? rel : path;
}

function unwrapShell(command: string): string {
  const text = command.trim();
  const match = /^(?:powershell(?:\.exe)?|pwsh(?:\.exe)?|cmd(?:\.exe)?)\s+(?:\/c\s+|-(?:NoProfile\s+)?-?Command\s+)([\s\S]+)$/i.exec(text);
  return (match?.[1] ?? text).replace(/^['"]|['"]$/g, "");
}

function diffStats(diff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) additions++;
    else if (line.startsWith("-")) deletions++;
  }
  return { additions, deletions };
}

function humanize(name: string): string {
  const words = name.replace(/[-_]/g, " ");
  return words ? words[0]!.toUpperCase() + words.slice(1) : name;
}

function lineRange(value: unknown): string | undefined {
  const range = arr(value).map(int).filter((n): n is number => n !== undefined);
  if (range.length !== 2) return undefined;
  return range[1]! < 0 ? `from line ${range[0]}` : `lines ${range[0]}–${range[1]}`;
}

/** The files an apply_patch envelope touches: its Update/Add/Delete headers. */
export function copilotPatchPaths(patch: string): string[] {
  const paths: string[] = [];
  const seen = new Set<string>();
  for (const line of patch.split(/\r?\n/)) {
    for (const prefix of ["*** Update File: ", "*** Add File: ", "*** Delete File: "]) {
      if (!line.startsWith(prefix)) continue;
      const path = line.slice(prefix.length).trim();
      if (path && !seen.has(path)) {
        seen.add(path);
        paths.push(path);
      }
    }
  }
  return paths;
}

/** `update_todo` markdown checklist: [x] done, [] pending, anything else active. */
export function copilotTodos(markdown: string): TodoStep[] {
  const out: TodoStep[] = [];
  for (const raw of markdown.split(/\r?\n/)) {
    const match = /^(?:[-*+]|\d+[.)])\s*\[(.?)\]\s*(.+)$/.exec(raw.trim());
    if (!match) continue;
    const mark = (match[1] ?? "").toLowerCase();
    out.push({
      text: match[2] ?? "",
      status: mark === "x" ? "done" : mark === "" || mark === " " ? "pending" : "active",
    });
  }
  return out;
}

function hashText(text: string): number {
  let hash = 5381;
  const trimmedText = text.trim();
  for (let i = 0; i < trimmedText.length; i++) hash = ((hash << 5) + hash + trimmedText.charCodeAt(i)) | 0;
  return hash;
}

function lastLines(text: string): string | undefined {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.length ? lines.slice(-4).join("\n") : undefined;
}

/** Frozen CopilotSession.sessionApproval(for:). */
export function copilotSessionApproval(request: Json): Json | null {
  let approval: Json;
  switch (str(request.kind)) {
    case "shell": {
      if (bool(request.canOfferSessionApproval) !== true) return null;
      const identifiers = arr(request.commands).flatMap((command) => str(obj(command)?.identifier) ?? []);
      if (!identifiers.length) return null;
      approval = { kind: "commands", commandIdentifiers: identifiers };
      break;
    }
    case "write":
      if (bool(request.canOfferSessionApproval) !== true) return null;
      approval = { kind: "write" };
      break;
    case "read":
      approval = { kind: "read" };
      break;
    case "url": {
      const raw = str(request.url);
      if (!raw) return null;
      let host = "";
      try {
        host = new URL(raw).hostname;
      } catch {
        return null;
      }
      if (!host) return null;
      return { kind: "approve-for-session", domain: host };
    }
    case "mcp": {
      const serverName = str(request.serverName);
      if (!serverName) return null;
      approval = { kind: "mcp", serverName };
      const toolName = str(request.toolName);
      if (toolName) approval.toolName = toolName;
      break;
    }
    case "custom-tool": {
      const toolName = str(request.toolName);
      if (!toolName) return null;
      approval = { kind: "custom-tool", toolName };
      break;
    }
    case "memory":
      approval = { kind: "memory" };
      break;
    default:
      return null;
  }
  return { kind: "approve-for-session", approval };
}

/** Frozen CopilotSession.errorMessage: preserve the CLI's message and add
 *  the sign-in remediation when its status/remediation names the account. */
export function copilotErrorMessage(data: Json): string {
  let message = str(data.message) ?? "Copilot reported an error.";
  const marker = "GenericFailure, ";
  const at = message.indexOf(marker);
  if (at >= 0) {
    try {
      const parsed = obj(JSON.parse(message.slice(at + marker.length)));
      const status = int(parsed?.status);
      const body = str(parsed?.body)?.trim();
      if (status !== undefined && body) message = `HTTP ${status}: ${body}`;
    } catch {
      // Keep the original CLI text when its embedded diagnostic is not JSON.
    }
  }
  if (
    int(data.statusCode) === 403 ||
    str(data.remediation) === "sign_in" ||
    /not authorized to use this Copilot feature/i.test(message)
  ) {
    message += " Check that your GitHub account has Copilot access, or sign in again with `copilot login`.";
  }
  return message;
}

interface CopilotConnection {
  transport: StdioTransport<AcpWireMessage>;
  connection: AcpJsonRpc;
}

interface ConnectHooks {
  onNotification(method: string, params: unknown): void;
  onServerRequest(id: AcpRpcId, method: string, params: unknown): void;
  onClosed(reason: string): void;
  onFatal(error: Error): void;
}

function makeCopilotConnection(
  spec: SpawnSpec,
  hooks: ConnectHooks,
  options: { spawnImpl?: SpawnImpl; transportLimits?: TransportLimits } = {},
): CopilotConnection {
  const limits: TransportLimits = {
    ...DEFAULT_TRANSPORT_LIMITS,
    ...(options.transportLimits ?? {}),
    frameBytes: options.transportLimits?.frameBytes ?? COPILOT_FRAME_BYTES,
  };
  let connection!: AcpJsonRpc;
  const transport = new StdioTransport<AcpWireMessage>(
    spec,
    limits,
    {
      onFrame: (frame) => connection.onFrame(frame),
      onProtocolError: (err) => hooks.onFatal(err),
      onExit: () => {},
      onClose: () => {
        const tail = transport.stderrTail().trim() || "The agent process exited.";
        connection.markClosed(tail);
      },
      onSpawnError: (err) => hooks.onFatal(err),
    },
    options.spawnImpl,
    copilotWireCodec(limits.frameBytes, false),
  );
  connection = new AcpJsonRpc(transport, {
    onServerRequest: hooks.onServerRequest,
    onNotification: hooks.onNotification,
    onClosed: hooks.onClosed,
    onFatal: hooks.onFatal,
  });
  return { transport, connection };
}

/** Connect and verify the SDK protocol with `ping`. Owns cleanup when the
 *  handshake fails, exactly like CopilotSession.connect in the macOS source. */
export async function connectCopilot(
  spec: SpawnSpec,
  hooks: ConnectHooks,
  options: { spawnImpl?: SpawnImpl; transportLimits?: TransportLimits; handshakeTimeoutMs?: number } = {},
): Promise<CopilotConnection> {
  let suppressClose = true;
  const owned = makeCopilotConnection(spec, {
    onNotification: hooks.onNotification,
    onServerRequest: hooks.onServerRequest,
    onClosed: (reason) => {
      if (!suppressClose) hooks.onClosed(reason);
    },
    onFatal: hooks.onFatal,
  }, options);
  owned.transport.start();
  try {
    const pong = obj(await owned.connection.request("ping", { message: "tivano" }, { timeoutMs: options.handshakeTimeoutMs ?? 45_000 }));
    if (int(pong?.protocolVersion) === undefined)
      throw new CopilotSessionError("This `copilot` does not speak the SDK protocol. Update it with `copilot update`.");
    suppressClose = false;
    return owned;
  } catch (error) {
    suppressClose = true;
    await owned.transport.dispose();
    throw error;
  }
}

/** Copilot's own slash commands Tivano answers with its native controls. */
const COPILOT_OWN_COMMANDS = new Set(["allow-all", "yolo", "permissions", "model", "models", "plan", "session", "sessions", "cwd", "cd"]);
const HIDDEN_TOOLS = new Set(["ask_user", "exit_plan_mode", "update_todo", "task_complete", "report_intent"]);

export function copilotSlashCommand(text: string): { name: string; input: string } | null {
  const match = /^\/([A-Za-z][\w-]*)(?:\s+([\s\S]*))?$/.exec(text.trim());
  return match ? { name: match[1] ?? "", input: (match[2] ?? "").trim() } : null;
}

export class CopilotSession {
  onEvent?: (event: CopilotSessionEvent) => void;
  transport: StdioTransport<AcpWireMessage> | undefined;
  connection: AcpJsonRpc | undefined;
  sessionID: string | undefined;
  isStarting = false;
  isReady = false;
  isStopping = false;
  runtimeMode: RuntimeMode;
  private interactionMode: InteractionMode = "build";
  private interactionModeIsConfirmed = true;
  private permissionMode: string | undefined = "manual";
  private model: string | undefined;
  private effort: string | undefined;
  private pendingRequests = new Map<string, PendingRequest>();
  private readonly launchID = randomUUID().replace(/-/g, "").slice(0, 8).toUpperCase();
  private planSequence = 0;
  private turnActive = false;
  private sendSerial = 0;
  private activeSendSerial: number | undefined;
  private preparing = false;
  private turnError: string | undefined;
  private interruptRequested = false;
  private toolNames = new Map<string, string>();
  private declinedTools = new Set<string>();
  private streamedMessages = new Set<string>();
  private shownReasoning = new Set<number>();
  private commandNames = new Set<string>();
  private taskBriefs = new Map<string, { description: string; prompt?: string | undefined }>();
  private closePromise: Promise<ChildCleanupResult> | undefined;

  constructor(
    readonly configuration: CopilotSessionConfiguration,
    private readonly options: CopilotSessionOptions = {},
  ) {
    this.runtimeMode = configuration.runtimeMode;
    this.interactionMode = configuration.interactionMode;
    this.model = configuration.model;
    this.effort = configuration.effort;
  }

  get isRunning(): boolean {
    return !!this.connection && !this.isStopping && !this.connection.isClosed;
  }
  private get workingDirectory(): string {
    return this.configuration.workingDirectory;
  }

  launchArguments(): string[] {
    return [
      "--headless",
      "--stdio",
      "--no-auto-update",
      "--log-level",
      "error",
      ...(this.configuration.mcpArguments ?? []),
    ];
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

  async start(): Promise<string> {
    if (this.isReady && this.isRunning && this.sessionID) return this.sessionID;
    if (this.isStarting || this.connection || this.isStopping)
      throw new CopilotSessionError("Copilot session is not running", "COPILOT_NOT_RUNNING");
    this.isStarting = true;
    try {
      const linked = await connectCopilot(this.spawnSpec(this.launchArguments()), {
        onNotification: (method, params) => this.handleNotification(method, params),
        onServerRequest: (id, method, params) => this.handleRequest(id, method, params),
        onClosed: (reason) => this.handleClose(reason),
        onFatal: (error) => this.protocolFailure(error),
      }, this.options);
      this.transport = linked.transport;
      this.connection = linked.connection;

      const id = this.configuration.resumeID ?? randomUUID().toLowerCase();
      const params: Json = { ...this.sessionParameters(), sessionId: id };
      await this.deadlineRequest(this.configuration.resumeID ? "session.resume" : "session.create", params);
      this.sessionID = id;
      // A resumed session returns interactive/manual; apply both modes either way.
      await this.applyModes(this.configuration.runtimeMode, this.configuration.interactionMode);
      this.loadCommands();
      if (!this.isRunning) throw new CopilotSessionError("Copilot session is not running", "COPILOT_NOT_RUNNING");
      this.isReady = true;
      return id;
    } catch (error) {
      if (this.transport) await this.disposeTransport();
      this.transport = undefined;
      this.connection = undefined;
      this.sessionID = undefined;
      throw error;
    } finally {
      this.isStarting = false;
    }
  }

  /** Frozen session.create/resume parameters. Hydra and shell denial alter
   *  systemMessage/excludedTools before the first prompt can run. */
  sessionParameters(): Json {
    const params: Json = {
      clientName: "tivano",
      workingDirectory: this.workingDirectory,
      streaming: true,
      requestPermission: true,
      requestUserInput: true,
      requestExitPlanMode: true,
      includeSubAgentStreamingEvents: false,
      isExperimentalMode: this.configuration.runtimeMode === "auto",
    };
    if (this.model) params.model = this.model;
    if (this.effort) params.reasoningEffort = this.effort;
    const systemParts: string[] = [];
    const excluded: string[] = [];
    if (this.configuration.hydraPolicy) {
      systemParts.push(this.configuration.hydraPolicy);
      excluded.push("task");
    }
    const extra = this.configuration.appendSystemPrompt?.trim();
    if (extra) systemParts.push(extra);
    if (this.configuration.deniesShell) {
      for (const tool of ["bash", "powershell", "shell", "read_bash", "write_bash", "stop_bash", "list_bash", "task"])
        if (!excluded.includes(tool)) excluded.push(tool);
    }
    if (systemParts.length)
      params.systemMessage = { mode: "append", content: systemParts.join("\n\n") };
    if (excluded.length) params.excludedTools = excluded;
    return params;
  }

  private async deadlineRequest(method: string, params: unknown = undefined, seconds = 45): Promise<unknown> {
    if (!this.connection) throw new CopilotSessionError("Copilot session is not running", "COPILOT_NOT_RUNNING");
    return this.connection.request(method, params, { timeoutMs: seconds * 1000 });
  }

  async send(input: CopilotTurnInput): Promise<void> {
    if (!this.isRunning || this.turnActive || this.preparing)
      throw new CopilotSessionError("Copilot session is not running", "COPILOT_NOT_RUNNING");
    const serial = ++this.sendSerial;
    this.activeSendSerial = serial;
    this.preparing = true;
    this.interruptRequested = false;
    try {
      await this.applyModes(input.runtimeMode, input.interactionMode);
      if (this.activeSendSerial !== serial || this.isStopping || this.interruptRequested) return;
      await this.applySelection(input.model, input.effort);
      if (this.activeSendSerial !== serial || this.isStopping || this.interruptRequested) return;
      this.preparing = false;
      this.beginTurn();
      const command = copilotSlashCommand(input.text);
      if (command && this.commandNames.has(command.name)) await this.invokeCommand(command.name, command.input, input.images ?? []);
      else await this.sendPrompt(input.text, input.images ?? []);
    } catch (error) {
      if (this.activeSendSerial === serial && !this.isStopping && !this.interruptRequested) {
        this.turnActive = false;
        throw error;
      }
    } finally {
      if (this.activeSendSerial === serial) {
        this.preparing = false;
        this.activeSendSerial = undefined;
      }
    }
  }

  private beginTurn(): void {
    this.turnActive = true;
    this.turnError = undefined;
    this.interruptRequested = false;
    this.shownReasoning.clear();
    this.streamedMessages.clear();
    this.emit({ type: "turnStarted", providerTurnID: undefined });
  }

  private async sendPrompt(text: string, images: readonly CopilotPromptImage[]): Promise<void> {
    if (this.isStopping || this.interruptRequested) throw new CopilotSessionError("Copilot turn was interrupted", "COPILOT_INTERRUPTED");
    if (!this.connection || !this.sessionID) throw new CopilotSessionError("Copilot session is not running", "COPILOT_NOT_RUNNING");
    const params: Json = { sessionId: this.sessionID, prompt: text };
    const attachments = images
      .filter((image) => image.mimeType.startsWith("image/"))
      .map((image) => ({
        type: "file",
        path: image.path,
        displayName: image.name ?? image.path.split(/[\\/]/).pop() ?? "image",
        mimeType: image.mimeType,
      }));
    if (attachments.length) params.attachments = attachments;
    // The response lands when the turn does; it deliberately has no deadline.
    await this.connection.request("session.send", params, { timeoutMs: null });
  }

  private async invokeCommand(name: string, input: string, images: readonly CopilotPromptImage[]): Promise<void> {
    const serial = this.activeSendSerial;
    if (!this.connection || !this.sessionID) throw new CopilotSessionError("Copilot session is not running", "COPILOT_NOT_RUNNING");
    const result = obj(await this.deadlineRequest("session.commands.invoke", {
      sessionId: this.sessionID,
      name,
      input,
    })) ?? {};
    if (this.activeSendSerial !== serial || !this.turnActive || this.isStopping) return;
    if (this.interruptRequested) {
      this.finishTurn(true);
      return;
    }
    const mode = str(result.mode);
    if (mode) {
      this.interactionMode = mode === "plan" ? "plan" : "build";
      this.emit({ type: "modeChanged", interaction: this.interactionMode });
    }
    switch (str(result.kind)) {
      case "agent-prompt":
        await this.sendPrompt(str(result.prompt) ?? input, images);
        return;
      case "text":
      case "completed": {
        const text = (str(result.text) ?? str(result.message) ?? "").replace(/\x1b\[[0-9;]*m/g, "");
        if (text.trim()) {
          const body = bool(result.markdown) === true ? text : `\`\`\`\n${text}\n\`\`\``;
          this.emit({ type: "messageCompleted", id: `command-${randomUUID()}`, text: body });
        }
        this.finishTurn(false);
        return;
      }
      default:
        this.emit({ type: "notice", level: "warning", message: `/${name} opens a dialog that only Copilot's own terminal UI can show.` });
        this.finishTurn(false);
    }
  }

  async interrupt(): Promise<void> {
    if (this.preparing) {
      this.stop();
      this.emit({ type: "turnCompleted", status: "interrupted" });
      return;
    }
    if (!this.turnActive || !this.connection || !this.sessionID) return;
    this.interruptRequested = true;
    const serial = this.activeSendSerial;
    this.cancelPendingRequests();
    try {
      await this.deadlineRequest("session.abort", { sessionId: this.sessionID, reason: "user_initiated" }, 5);
    } catch {
      if (this.activeSendSerial === serial) void this.disposeTransport();
    }
  }

  async compact(): Promise<void> {
    if (!this.sessionID) throw new CopilotSessionError("Copilot session is not running", "COPILOT_NOT_RUNNING");
    await this.deadlineRequest("session.history.compact", { sessionId: this.sessionID, trigger: "manual" });
  }

  /** Drops recent turns from Copilot's own history; files remain checkpoint-owned. */
  async rollback(turns: number): Promise<void> {
    if (!this.sessionID || turns <= 0) return;
    const listed = obj(await this.deadlineRequest("session.history.listRewindPoints", { sessionId: this.sessionID })) ?? {};
    const points = arr(listed.points).map(obj).filter((point): point is Json => !!point);
    const point = points.length >= turns ? points[points.length - turns] : undefined;
    const eventId = str(point?.eventId);
    if (!eventId) throw new CopilotSessionError("Copilot has no rewind point for that turn.");
    const result = obj(await this.deadlineRequest("session.history.rewind", {
      sessionId: this.sessionID,
      eventId,
      mode: "conversation",
    })) ?? {};
    if (str(result.outcome) !== "success")
      throw new CopilotSessionError(str(result.error) ?? "Copilot could not rewind the conversation.");
  }

  resolveApproval(requestID: string, optionID: string, onWritten?: (ok: boolean) => void): void {
    const pending = this.pendingRequests.get(requestID);
    if (!pending) return;
    this.pendingRequests.delete(requestID);
    if (pending.kind === "permission") {
      let decision: Json;
      if (optionID === "allow") decision = { kind: "approve-once", approvedInteractively: true };
      else if (optionID === "always") decision = copilotSessionApproval(pending.request) ?? { kind: "approve-once", approvedInteractively: true };
      else {
        decision = { kind: "reject", feedback: "The user declined this action." };
        if (pending.toolCallID) {
          this.declinedTools.add(pending.toolCallID);
          this.emit({ type: "toolUpdated", id: pending.toolCallID, update: { status: "declined" } });
        }
      }
      this.respondPermission(requestID, decision, onWritten);
    } else if (pending.kind === "question") {
      const ok = this.connection?.respond(pending.id, { answer: "", wasFreeform: true }, (err) => onWritten?.(!err)) ?? false;
      if (!ok) onWritten?.(false);
    } else {
      if (optionID === "allow") {
        const ok = this.connection?.respond(pending.id, { approved: true, selectedAction: "interactive" }, (err) => onWritten?.(!err)) ?? false;
        if (!ok) onWritten?.(false);
        this.emit({ type: "modeChanged", interaction: "build" });
      } else {
        const ok = this.connection?.respond(pending.id, {
          approved: false,
          feedback: "The user wants to keep planning. Wait for their feedback before changing anything.",
        }, (err) => onWritten?.(!err)) ?? false;
        if (!ok) onWritten?.(false);
      }
    }
    this.emit({ type: "requestResolved", id: requestID });
  }

  answerQuestion(requestID: string, answers: Record<string, string[]>, onWritten?: (ok: boolean) => void): void {
    const pending = this.pendingRequests.get(requestID);
    if (!pending || pending.kind !== "question") return;
    this.pendingRequests.delete(requestID);
    const answer = Object.values(answers)[0]?.join(", ") ?? "";
    const result = { answer, wasFreeform: !pending.choices.includes(answer) };
    const ok = this.connection?.respond(pending.id, result, (err) => onWritten?.(!err)) ?? false;
    if (!ok) onWritten?.(false);
    this.emit({ type: "requestResolved", id: requestID });
  }

  stop(): void {
    this.activeSendSerial = undefined;
    this.preparing = false;
    this.isStopping = true;
    if (!this.connection || this.connection.isClosed) return;
    const connection = this.connection;
    void (async () => {
      try {
        await connection.request("runtime.shutdown", undefined, { timeoutMs: 5000 });
      } catch {
        // Close below is the documented backstop.
      }
      await this.disposeTransport();
    })();
    const fallback = setTimeout(() => void this.disposeTransport(), 3000);
    fallback.unref();
  }

  async stopAndWait(timeoutMs = 5000): Promise<ChildCleanupResult | undefined> {
    this.stop();
    return Promise.race([
      this.disposeTransport(),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), timeoutMs)),
    ]);
  }

  private async applyModes(runtime: RuntimeMode, interaction: InteractionMode): Promise<void> {
    if (!this.connection || this.connection.isClosed || !this.sessionID)
      throw new CopilotSessionError("Copilot session is not running", "COPILOT_NOT_RUNNING");
    const wanted = copilotPermissionModeName(runtime);
    if (wanted !== this.permissionMode) {
      this.permissionMode = undefined;
      const result = obj(await this.deadlineRequest("session.permissions.setMode", {
        sessionId: this.sessionID,
        mode: wanted,
        source: "rpc",
      })) ?? {};
      const confirmed = str(result.mode);
      if (!confirmed || !["manual", "assisted", "allow-all"].includes(confirmed))
        throw new CopilotSessionError("Copilot did not confirm the requested permission mode.");
      this.permissionMode = confirmed;
      if (!(confirmed === wanted || (wanted === "assisted" && confirmed === "manual")))
        throw new CopilotSessionError("Copilot did not confirm the requested permission mode.");
    }
    this.runtimeMode = runtime;
    if (interaction !== this.interactionMode || !this.interactionModeIsConfirmed) {
      this.interactionModeIsConfirmed = false;
      await this.deadlineRequest("session.mode.set", {
        sessionId: this.sessionID,
        mode: interaction === "plan" ? "plan" : "interactive",
      });
      this.interactionMode = interaction;
      this.interactionModeIsConfirmed = true;
    }
  }

  private async applySelection(model?: string, effort?: string): Promise<void> {
    if (!this.sessionID) return;
    if (model && model !== this.model) {
      const params: Json = { sessionId: this.sessionID, modelId: model };
      if (effort) params.reasoningEffort = effort;
      try {
        await this.deadlineRequest("session.model.switchTo", params);
        this.model = model;
        if (effort) this.effort = effort;
      } catch {
        // Model/effort selection is best-effort in the frozen session.
      }
    }
    if (effort && effort !== this.effort) {
      try {
        await this.deadlineRequest("session.model.setReasoningEffort", {
          sessionId: this.sessionID,
          reasoningEffort: effort,
        });
        this.effort = effort;
      } catch {
        // See above.
      }
    }
  }

  private loadCommands(): void {
    if (!this.sessionID) return;
    void (async () => {
      try {
        const result = obj(await this.deadlineRequest("session.commands.list", { sessionId: this.sessionID })) ?? {};
        const names = new Set<string>();
        const commands: { name: string; detail: string }[] = [];
        for (const entryValue of arr(result.commands)) {
          const entry = obj(entryValue);
          const name = str(entry?.name);
          if (!name || COPILOT_OWN_COMMANDS.has(name)) continue;
          names.add(name);
          for (const alias of arr(entry?.aliases)) {
            const text = str(alias);
            if (text) names.add(text);
          }
          commands.push({ name, detail: str(entry?.description) ?? "" });
        }
        this.commandNames = names;
        if (commands.length) this.emit({ type: "commands", commands });
      } catch {
        // Slash-command discovery is optional; prompts still run without it.
      }
    })();
  }

  private emit(event: CopilotSessionEvent): void {
    this.onEvent?.(event);
  }

  private handleNotification(method: string, paramsValue: unknown): void {
    if (method !== "session.event") return;
    const params = obj(paramsValue);
    const event = obj(params?.event);
    const type = str(event?.type);
    if (!event || !type) return;
    const eventSession = str(params?.sessionId);
    if (eventSession && this.sessionID && eventSession !== this.sessionID) return;
    const agentID = str(event.agentId);
    const hydraOn = this.configuration.hydraPolicy !== undefined;
    if (agentID && !hydraOn && type !== "assistant.usage" && (type.startsWith("assistant.") || type.startsWith("tool."))) return;
    const sink = (out: CopilotSessionEvent): void => {
      if (agentID) this.emit({ type: "agentEvent", agentID, event: out });
      else this.emit(out);
    };
    const data = obj(event.data) ?? {};
    switch (type) {
      case "assistant.turn_start":
        if (agentID) sink({ type: "turnStarted", providerTurnID: str(data.turnId) });
        else if (!this.turnActive) {
          this.turnActive = true;
          this.emit({ type: "turnStarted", providerTurnID: str(data.turnId) });
        }
        break;
      case "assistant.message_delta": {
        const id = str(data.messageId);
        const delta = str(data.deltaContent);
        if (id && delta !== undefined) {
          this.streamedMessages.add(id);
          sink({ type: "messageDelta", id, text: delta });
        }
        break;
      }
      case "assistant.message":
        this.handleMessage(data, sink);
        break;
      case "assistant.reasoning_delta": {
        const id = str(data.reasoningId);
        const delta = str(data.deltaContent);
        if (id && delta !== undefined) sink({ type: "reasoningDelta", id, text: delta });
        break;
      }
      case "assistant.reasoning": {
        const id = str(data.reasoningId);
        if (id) {
          const text = str(data.content) ?? "";
          this.shownReasoning.add(hashText(text));
          sink({ type: "reasoningCompleted", id, text });
        }
        break;
      }
      case "assistant.usage": {
        const inputTokens = int(data.inputTokens) ?? 0;
        const outputTokens = int(data.outputTokens) ?? 0;
        const spend = inputTokens + outputTokens;
        if (spend > 0)
          this.emit({
            type: "tokenSpend",
            totalTokens: spend,
            inputTokens,
            outputTokens,
            ...(int(data.cacheReadTokens) !== undefined ? { cachedInputTokens: int(data.cacheReadTokens)! } : {}),
            ...(str(data.model) ?? this.model ? { model: str(data.model) ?? this.model! } : {}),
            ...(agentID ? { agentID } : {}),
          });
        break;
      }
      case "session.usage_info": {
        const used = int(data.currentTokens);
        if (used !== undefined)
          this.emit({ type: "usage", usedTokens: used, ...(int(data.tokenLimit) !== undefined ? { windowTokens: int(data.tokenLimit)! } : {}) });
        break;
      }
      case "tool.execution_start": {
        const id = str(data.toolCallId);
        const name = str(data.toolName);
        if (id && name)
          this.toolRequested(id, name, data.arguments, str(data.mcpServerName), str(data.mcpToolName), sink);
        break;
      }
      case "tool.execution_partial_result": {
        const id = str(data.toolCallId);
        const output = str(data.partialOutput);
        if (id && output !== undefined) sink({ type: "toolOutput", id, text: output });
        break;
      }
      case "tool.execution_progress": {
        const id = str(data.toolCallId);
        const message = str(data.progressMessage);
        if (id && message) sink({ type: "toolUpdated", id, update: { detail: message } });
        break;
      }
      case "tool.execution_complete":
        this.handleToolResult(data, sink);
        break;
      case "subagent.started": {
        if (!agentID || !hydraOn) break;
        const toolUseID = str(data.toolCallId);
        const brief = toolUseID ? this.taskBriefs.get(toolUseID) : undefined;
        if (toolUseID) this.taskBriefs.delete(toolUseID);
        this.emit({
          type: "agentStarted",
          agent: {
            id: agentID,
            ...(toolUseID ? { toolUseID } : {}),
            description: brief?.description ?? str(data.agentDisplayName) ?? str(data.agentName) ?? "Subagent",
            ...(brief?.prompt ? { prompt: brief.prompt } : {}),
            ...(str(data.model) ? { model: str(data.model)! } : {}),
          },
        });
        break;
      }
      case "subagent.completed":
        if (agentID && hydraOn) this.emit({ type: "agentFinished", agentID, status: bool(data.cancelled) === true ? "interrupted" : "completed" });
        break;
      case "subagent.failed":
        if (agentID && hydraOn) this.emit({ type: "agentFinished", agentID, status: "failed", ...(str(data.error) ? { summary: str(data.error)! } : {}) });
        break;
      case "permission.requested":
        this.handlePermission(data);
        break;
      case "permission.completed": {
        const requestID = str(data.requestId);
        if (requestID && this.pendingRequests.delete(requestID)) this.emit({ type: "requestResolved", id: requestID });
        break;
      }
      case "session.mode_changed":
        switch (str(data.newMode)) {
          case "plan":
            this.interactionMode = "plan";
            this.emit({ type: "modeChanged", interaction: "plan" });
            break;
          case "interactive":
          case "autopilot":
            this.interactionMode = "build";
            this.emit({ type: "modeChanged", interaction: "build" });
            break;
        }
        break;
      case "session.title_changed": {
        const title = str(data.title);
        if (title) this.emit({ type: "title", title });
        break;
      }
      case "session.error": {
        const message = copilotErrorMessage(data);
        if (this.turnActive) this.turnError = message;
        else this.emit({ type: "notice", level: "error", message });
        break;
      }
      case "session.warning": {
        const message = str(data.message);
        if (message) this.emit({ type: "notice", level: "warning", message });
        break;
      }
      case "session.compaction_complete":
        if (bool(data.success) === true) this.emit({ type: "notice", level: "info", message: "Context compacted." });
        else if (str(data.error)) this.emit({ type: "notice", level: "warning", message: str(data.error)! });
        break;
      case "session.idle":
        this.finishTurn(bool(data.aborted) === true);
        break;
      case "session.shutdown":
        if (str(data.errorReason) && str(data.shutdownType) === "error")
          this.emit({ type: "notice", level: "error", message: str(data.errorReason)! });
        break;
    }
  }

  private handleMessage(data: Json, sink: (event: CopilotSessionEvent) => void): void {
    const id = str(data.messageId);
    if (!id) return;
    const reasoning = str(data.reasoningText);
    if (reasoning?.trim()) {
      const key = hashText(reasoning);
      if (!this.shownReasoning.has(key)) {
        this.shownReasoning.add(key);
        sink({ type: "reasoningCompleted", id: `${id}-reasoning`, text: reasoning });
      }
    }
    const content = str(data.content) ?? "";
    if (content || this.streamedMessages.has(id)) sink({ type: "messageCompleted", id, text: content });
    for (const requestValue of arr(data.toolRequests)) {
      const request = obj(requestValue);
      const callID = str(request?.toolCallId);
      const name = str(request?.name);
      if (callID && name)
        this.toolRequested(callID, name, request?.arguments, str(request?.mcpServerName), str(request?.mcpToolName), sink);
    }
  }

  private toolRequested(
    id: string,
    name: string,
    argumentsValue: unknown,
    server: string | undefined,
    mcpTool: string | undefined,
    sink: (event: CopilotSessionEvent) => void,
  ): void {
    if (this.toolNames.has(id)) return;
    this.toolNames.set(id, name);
    const args = obj(argumentsValue) ?? {};
    if (name === "update_todo") {
      sink({ type: "todos", steps: copilotTodos(str(args.todos) ?? "") });
      return;
    }
    if (name === "task")
      this.taskBriefs.set(id, {
        description: str(args.description) ?? str(args.name) ?? "Subagent",
        ...(str(args.prompt) ?? str(args.task) ? { prompt: str(args.prompt) ?? str(args.task) } : {}),
      });
    const call = this.toolCall(name, args, server, mcpTool, argumentsValue);
    if (!call) return;
    sink({ type: "toolStarted", id, call });
    if (call.edits?.length) sink({ type: "toolUpdated", id, update: { edits: call.edits } });
  }

  private handleToolResult(data: Json, sink: (event: CopilotSessionEvent) => void): void {
    const id = str(data.toolCallId);
    if (!id) return;
    const name = this.toolNames.get(id) ?? "";
    if (HIDDEN_TOOLS.has(name)) return;
    const succeeded = bool(data.success) ?? true;
    const update: AcpToolUpdate = {};
    const errorMessage = str(obj(data.error)?.message);
    const result = obj(data.result);
    if (errorMessage && !succeeded) update.output = errorMessage;
    else if (result) {
      const output = str(result.detailedContent) ?? str(result.content);
      if (output !== undefined) update.output = output;
    }
    update.status = succeeded ? "completed" : this.declinedTools.has(id) ? "declined" : "failed";
    sink({ type: "toolUpdated", id, update });
  }

  private finishTurn(aborted: boolean): void {
    if (!this.turnActive) return;
    this.turnActive = false;
    this.toolNames.clear();
    this.declinedTools.clear();
    this.taskBriefs.clear();
    this.shownReasoning.clear();
    this.cancelPendingRequests();
    const error = this.turnError;
    this.turnError = undefined;
    if (aborted || this.interruptRequested) this.emit({ type: "turnCompleted", status: "interrupted" });
    else if (error) this.emit({ type: "turnCompleted", status: "failed", error });
    else this.emit({ type: "turnCompleted", status: "completed" });
    this.interruptRequested = false;
  }

  private handleRequest(id: AcpRpcId, method: string, paramsValue: unknown): void {
    const params = obj(paramsValue) ?? {};
    switch (method) {
      case "userInput.request": {
        const choices = arr(params.choices).flatMap((choice) => str(choice) ?? []);
        const key = `question-${rpcKey(id)}`;
        this.pendingRequests.set(key, { kind: "question", id, choices });
        this.emit({
          type: "question",
          request: {
            id: key,
            questions: [{
              id: "answer",
              header: "",
              prompt: str(params.question) ?? "",
              choices: choices.map((label) => ({ label })),
              allowsMultiple: false,
              allowsOther: bool(params.allowFreeform) ?? true,
              isSecret: false,
            }],
          },
        });
        break;
      }
      case "exitPlanMode.request": {
        this.planSequence += 1;
        const key = `plan-${this.launchID}-${this.planSequence}-${rpcKey(id)}`;
        this.pendingRequests.set(key, { kind: "planExit", id });
        const plan = trimmed(params.planContent) ?? str(params.summary) ?? "";
        this.emit({ type: "planCompleted", id: key, markdown: plan });
        this.emit({
          type: "approval",
          request: {
            id: key,
            kind: "plan",
            title: "Implement this plan",
            options: [
              { id: "allow", title: "Implement plan", role: "approve" },
              { id: "deny", title: "Keep planning", role: "decline" },
            ],
            toolItemID: key,
          },
        });
        break;
      }
      case "autoModeSwitch.request":
        this.connection?.respond(id, { response: "no" });
        break;
      default:
        this.connection?.respondError(id, -32601, `Tivano does not support ${method}.`);
    }
  }

  private handlePermission(data: Json): void {
    const requestID = str(data.requestId);
    const request = obj(data.permissionRequest);
    if (!requestID || !request || bool(data.resolvedByHook) === true) return;
    const toolCallID = str(request.toolCallId);
    const automatic = this.automaticDecision(request, obj(data.promptRequest));
    if (automatic) {
      this.respondPermission(requestID, automatic);
      return;
    }
    this.pendingRequests.set(requestID, { kind: "permission", request, ...(toolCallID ? { toolCallID } : {}) });
    if (str(request.kind) === "write" && toolCallID) {
      const diff = str(request.diff);
      if (diff) {
        const path = relativePath(str(request.resolvedPath) ?? str(request.fileName) ?? "", this.workingDirectory);
        const stats = diffStats(diff);
        this.emit({ type: "toolUpdated", id: toolCallID, update: { edits: [{ path, old: "", new: diff }] } });
        void stats;
      }
    }
    const options: AcpApprovalOption[] = [{ id: "allow", title: "Approve", role: "approve" }];
    if (copilotSessionApproval(request)) options.push({ id: "always", title: "Approve for session", role: "approve" as const });
    options.push({ id: "deny", title: "Decline", role: "decline" as const });
    const approval = this.describePermission(request);
    approval.id = requestID;
    approval.options = options;
    if (toolCallID) approval.toolItemID = toolCallID;
    const judged = str(obj(obj(data.promptRequest)?.assistedApproval)?.reason);
    if (!approval.reason && judged) approval.reason = judged;
    this.emit({ type: "approval", request: approval });
  }

  private automaticDecision(request: Json, prompt?: Json): Json | null {
    const kind = str(request.kind) ?? "";
    const approve = { kind: "approve-once" };
    switch (this.runtimeMode) {
      case "fullAccess":
        return approve;
      case "autoAcceptEdits":
        return kind === "write" || kind === "read" ? approve : null;
      case "auto": {
        if (kind === "write" || kind === "read") return approve;
        const recommendation = str(obj(prompt?.assistedApproval)?.recommendation) ?? str(obj(request.assistedApproval)?.recommendation);
        return recommendation === "approve" ? approve : null;
      }
      case "supervised":
        return null;
    }
  }

  private describePermission(request: Json): CopilotApprovalEvent {
    const intention = trimmed(request.intention);
    const base = (partial: Omit<CopilotApprovalEvent, "id" | "options">): CopilotApprovalEvent => ({
      id: "",
      options: [],
      ...partial,
    });
    switch (str(request.kind)) {
      case "shell": {
        const command = unwrapShell(str(request.fullCommandText) ?? "Command");
        const details: string[] = [];
        const directory = str(request.resolvedWorkingDirectory);
        if (directory && directory !== this.workingDirectory) details.push(relativePath(directory, this.workingDirectory));
        if (bool(request.requestSandboxBypass) === true)
          details.push(str(request.requestSandboxBypassReason) ?? "Runs outside the sandbox.");
        return base({
          kind: "command",
          title: command,
          ...(details.length ? { detail: details.join(" · ") } : {}),
          ...(intention ? { reason: intention } : {}),
        });
      }
      case "write": {
        const path = str(request.resolvedPath) ?? str(request.fileName) ?? "file";
        return base({ kind: "fileChange", title: relativePath(path, this.workingDirectory), ...(intention ? { reason: intention } : {}) });
      }
      case "read": {
        const path = str(request.resolvedPath) ?? str(request.path) ?? "a file";
        return base({ kind: "tool", title: `Read ${relativePath(path, this.workingDirectory)}`, ...(intention ? { reason: intention } : {}) });
      }
      case "url": {
        const url = str(request.url) ?? "a URL";
        const redirected = str(request.redirectedFrom);
        return base({
          kind: "tool",
          title: `Fetch ${url}`,
          ...(redirected ? { detail: `Redirected from ${redirected}` } : {}),
          ...(intention ? { reason: intention } : {}),
        });
      }
      case "mcp": {
        const server = str(request.serverName) ?? "MCP";
        const tool = str(request.toolTitle) ?? str(request.toolName) ?? "tool";
        const args = "args" in request ? compactString(request.args) : "";
        return base({ kind: "tool", title: `${server} · ${tool}`, ...(args && args !== "null" ? { detail: args } : {}) });
      }
      case "memory": {
        const fact = str(request.fact) ?? "something about this project";
        return base({ kind: "tool", title: `Remember: ${fact}`, ...(str(request.reason) ? { reason: str(request.reason)! } : {}) });
      }
      case "custom-tool":
        return base({ kind: "tool", title: str(request.toolName) ?? "Tool", ...(str(request.toolDescription) ? { detail: str(request.toolDescription)! } : {}) });
      case "hook": {
        const tool = str(request.toolName) ?? "Tool";
        const message = str(request.hookMessage);
        return base({ kind: "tool", title: message ?? tool, ...(message ? { detail: tool } : {}) });
      }
      case "extension-management":
        return base({ kind: "tool", title: `${humanize(str(request.operation) ?? "manage")} ${str(request.extensionName) ?? "an extension"}` });
      default:
        return base({ kind: "tool", title: humanize(str(request.kind) ?? "action"), ...(intention ? { reason: intention } : {}) });
    }
  }

  private respondPermission(requestID: string, decision: Json, onWritten?: (ok: boolean) => void): void {
    if (!this.connection || !this.sessionID) {
      onWritten?.(false);
      return;
    }
    this.connection.request("session.permissions.handlePendingPermissionRequest", {
      sessionId: this.sessionID,
      requestId: requestID,
      result: decision,
    }, { timeoutMs: 45_000 }).then(() => onWritten?.(true), () => onWritten?.(false));
  }

  private cancelPendingRequests(): void {
    const waiting = [...this.pendingRequests];
    this.pendingRequests.clear();
    for (const [key, pending] of waiting) {
      if (pending.kind === "permission")
        this.respondPermission(key, { kind: "cancelled", reason: "The user stopped the turn." });
      else if (pending.kind === "question")
        this.connection?.respondError(pending.id, -32800, "The user stopped the turn.");
      else
        this.connection?.respond(pending.id, { approved: false, feedback: "The user stopped the turn." });
      this.emit({ type: "requestResolved", id: key });
    }
  }

  private handleClose(tail: string): void {
    const keys = [...this.pendingRequests.keys()];
    this.pendingRequests.clear();
    for (const key of keys) this.emit({ type: "requestResolved", id: key });
    this.turnActive = false;
    if (!this.isStopping) this.emit({ type: "exited", ...(lastLines(tail) ? { error: lastLines(tail)! } : {}) });
  }

  private protocolFailure(error: Error): void {
    this.connection?.failAllPending(error.message);
    if (!this.isStopping) {
      // Frozen CopilotSession bridge: a wire/protocol failure strands the
      // live turn permanently. Without a recorded error finishTurn would
      // report success for a conversation the peer can never complete.
      if (this.turnActive) {
        this.turnError ??= error.message;
        this.finishTurn(false);
      }
      this.emit({ type: "exited", error: error.message });
    }
    void this.disposeTransport();
  }

  private disposeTransport(): Promise<ChildCleanupResult> {
    if (!this.transport) return Promise.resolve({ pid: undefined, confirmed: true, exitCode: null, signal: null });
    this.closePromise ??= this.transport.dispose().finally(() => {
      this.connection?.markClosed("Copilot session stopped");
      this.closePromise = undefined;
    });
    return this.closePromise;
  }

  private toolCall(name: string, args: Json, server: string | undefined, mcpTool: string | undefined, rawArguments: unknown = args): AcpToolCall | null {
    if (server) {
      const tool = mcpTool ?? name;
      return { kind: "mcp", title: `${server} · ${tool}`, ...(argumentsHasValue(rawArguments) ? { detail: compactString(rawArguments) } : {}) };
    }
    const path = (key: string): string | undefined => {
      const value = str(args[key]);
      return value ? relativePath(value, this.workingDirectory) : undefined;
    };
    if (HIDDEN_TOOLS.has(name)) return null;
    switch (name) {
      case "bash":
      case "powershell":
        return { kind: "command", title: str(args.command) ?? "Shell command", ...(str(args.description) ? { detail: str(args.description)! } : {}) };
      case "read_bash":
      case "write_bash":
      case "stop_bash":
      case "list_bash":
        return { kind: "command", title: humanize(name), ...(str(args.shellId) ? { detail: str(args.shellId)! } : {}) };
      case "view":
        return { kind: "read", title: path("path") ?? "Read file", ...(lineRange(args.view_range) ? { detail: lineRange(args.view_range)! } : {}) };
      case "create": {
        const file = path("path");
        return { kind: "edit", title: file ?? "Create file", ...(file ? { edits: [{ path: file, old: "", new: str(args.file_text) ?? "" }] } : {}) };
      }
      case "edit": {
        const file = path("path");
        return { kind: "edit", title: file ?? "Edit file", ...(file ? { edits: [{ path: file, old: str(args.old_str) ?? "", new: str(args.new_str) ?? "" }] } : {}) };
      }
      case "str_replace_editor": {
        const command = str(args.command);
        const file = path("path");
        if (command === "view")
          return { kind: "read", title: file ?? "Read file", ...(lineRange(args.view_range) ? { detail: lineRange(args.view_range)! } : {}) };
        if (command === "create")
          return { kind: "edit", title: file ?? "Create file", ...(file ? { edits: [{ path: file, old: "", new: str(args.file_text) ?? "" }] } : {}) };
        if (command === "insert")
          return { kind: "edit", title: file ?? "Edit file", ...(file ? { edits: [{ path: file, old: "", new: str(args.new_str) ?? "" }] } : {}) };
        return { kind: "edit", title: file ?? "Edit file", ...(file ? { edits: [{ path: file, old: str(args.old_str) ?? "", new: str(args.new_str) ?? "" }] } : {}) };
      }
      case "apply_patch": {
        const patch = str(rawArguments) ?? str(args.input) ?? str(args.patch) ?? "";
        const paths = copilotPatchPaths(patch).map((file) => relativePath(file, this.workingDirectory));
        return {
          kind: "edit",
          title: paths.length === 1 ? paths[0]! : `Edit ${paths.length} files`,
          edits: paths.map((file) => ({ path: file, old: "", new: "" })),
        };
      }
      case "grep": {
        const paths = arr(args.paths).flatMap((value) => str(value) ?? []).map((file) => relativePath(file, this.workingDirectory));
        return { kind: "search", title: str(args.pattern) ?? "Search", ...(paths.length ? { detail: paths.join(", ") } : {}) };
      }
      case "glob": {
        const paths = arr(args.paths).flatMap((value) => str(value) ?? []).map((file) => relativePath(file, this.workingDirectory));
        return { kind: "search", title: str(args.pattern) ?? "Find files", ...(paths.length ? { detail: paths.join(", ") } : {}) };
      }
      case "web_fetch":
        return { kind: "web", title: str(args.url) ?? "Fetch page" };
      case "web_search":
        return { kind: "web", title: str(args.query) ?? "Search the web" };
      case "task": {
        const detail = [str(args.name), str(args.agent_type)].filter((value): value is string => !!value).join(" · ");
        return { kind: "agent", title: str(args.description) ?? "Subagent", ...(detail ? { detail } : {}) };
      }
      case "read_agent":
      case "write_agent":
      case "list_agents":
        const detail = str(args.agent_id) ?? str(args.message);
        return { kind: "agent", title: humanize(name), ...(detail ? { detail } : {}) };
      case "skill":
        return { kind: "other", title: `Skill · ${str(args.skill) ?? ""}` };
      case "sql":
        return { kind: "other", title: str(args.description) ?? "SQL query", ...(str(args.query) ? { detail: str(args.query)! } : {}) };
      case "create_pull_request":
        return { kind: "other", title: str(args.title) ?? "Create pull request" };
      default:
        return { kind: "other", title: humanize(name), ...(argumentsHasValue(rawArguments) ? { detail: singleLine(compactString(rawArguments)) } : {}) };
    }
  }
}

function argumentsHasValue(args: unknown): boolean {
  return args !== null && args !== undefined;
}

export function copilotPermissionModeName(mode: RuntimeMode): string {
  switch (mode) {
    case "supervised":
    case "autoAcceptEdits":
      return "manual";
    case "auto":
      return "assisted";
    case "fullAccess":
      return "allow-all";
  }
}

/** `models.list` row translation, including the automatic row and Copilot's
 *  billing/policy detail. Used by provider probes and unit tests. */
export function copilotModelsFromList(result: unknown): CodexModelOption[] {
  const root = obj(result);
  const models: CodexModelOption[] = [{
    id: "auto",
    name: "Auto",
    detail: "Copilot picks the model for each request",
    efforts: [],
    isDefault: true,
  }];
  for (const rowValue of arr(root?.models)) {
    const row = obj(rowValue);
    const id = str(row?.id);
    if (!id || str(obj(row?.policy)?.state) === "disabled") continue;
    const details: string[] = [];
    const multiplier = num(obj(row?.billing)?.multiplier);
    if (multiplier !== undefined) {
      const amount = Number.isInteger(multiplier) ? String(Math.trunc(multiplier)) : String(multiplier);
      details.push(`${amount}× premium requests`);
    }
    if (str(obj(row?.policy)?.state) === "unconfigured") details.push("Enable it in your GitHub Copilot settings first");
    models.push({
      id,
      name: str(row?.name) ?? id,
      ...(details.length ? { detail: details.join(" · ") } : {}),
      efforts: arr(row?.supportedReasoningEfforts).flatMap((effort) => str(effort) ?? []),
      ...(str(row?.defaultReasoningEffort) ? { defaultEffort: str(row?.defaultReasoningEffort)! } : {}),
      isDefault: false,
    });
  }
  return models;
}

/** `account.getCurrentAuth` translation. no_access is signed-out evidence;
 *  credentials themselves never cross this boundary. */
export function copilotAuthenticationFromResult(result: unknown): {
  auth: "unknown" | "signedOut" | "signedIn";
  message?: string;
} {
  const authInfo = obj(obj(result)?.authInfo);
  if (!authInfo) return { auth: "signedOut" };
  const account = str(authInfo.login);
  if (str(obj(authInfo.copilotUser)?.access_type_sku) === "no_access") {
    return { auth: "signedOut", message: `Signed in as ${account ?? "GitHub"} · no Copilot access` };
  }
  return { auth: "signedIn", ...(account ? { message: account } : {}) };
}
