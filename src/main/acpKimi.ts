// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Kimi Code ACP behavior ported from Tivano for macOS v3.4.0
// (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Services/Providers/ACPSession+Kimi.swift

import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { InteractionMode, RuntimeMode } from "../shared/types";
import type { AcpSessionEvent } from "./acpSession";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined;
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const int = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isInteger(v) ? v : undefined;
const bool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);
const trimmed = (v: unknown): string | undefined => {
  const value = str(v)?.trim();
  return value ? value : undefined;
};
const compactJSON = (value: unknown): string => {
  try { return JSON.stringify(value ?? null); } catch { return String(value); }
};

export const kimiLoginRequiredMessage = "Sign in to Kimi Code with `kimi login`, then try again.";
export const kimiMissingModeMessage = "Kimi Code did not advertise the requested permission or interaction mode. Choose a supported mode and try again.";
export const kimiEmptyTurnMessage = "Kimi Code ended the turn without a reply. This usually means a usage limit, an expired membership or a network error. Run `kimi` in a terminal to see the cause.";
const kimiBackgroundCommandFallback = "a background command";
const kimiAuthErrorCodes = new Set([
  "provider.auth_error", "auth.login_required", "auth.token_missing",
  "auth.token_unauthorized", "auth.provisioning_required", "auth.model_not_resolved",
]);
const kimiFileToolNames = new Set(["Read", "Write", "Edit", "Glob", "Grep"]);

export function resolveKimiWantedMode(input: {
  runtimeMode: RuntimeMode;
  interaction: InteractionMode;
  defaultMode?: string | undefined;
  availableModeIDs: ReadonlySet<string>;
}): string | undefined {
  const wantedMode = input.interaction === "plan"
    ? input.defaultMode
    : input.runtimeMode === "supervised" || input.runtimeMode === "autoAcceptEdits"
      ? "default"
      : input.runtimeMode === "auto" ? "auto" : "yolo";
  if (!wantedMode || !input.availableModeIDs.has(wantedMode)) throw new Error(kimiMissingModeMessage);
  return wantedMode;
}

export function isKimiPermissionQuestion(toolCall: Json, options: Json[]): boolean {
  return str(toolCall.title) === "AskUserQuestion"
    || options.some((option) => str(option.optionId)?.startsWith("q0_") === true);
}
export function isKimiPermissionPlan(options: Json[]): boolean {
  return options.some((option) => str(option.optionId)?.startsWith("plan_") === true);
}
export function makeKimiPermissionQuestion(input: {
  key: string;
  title: string;
  detail?: string | undefined;
  options: Json[];
}): { request: { id: string; questions: [{ id: "q0"; header: string; prompt: string; choices: { label: string }[]; allowsMultiple: false; allowsOther: false; isSecret: false }] }; optionIDs: Record<string, string> } | undefined {
  const choices: { label: string }[] = [];
  const optionIDs: Record<string, string> = {};
  for (const option of input.options) {
    if (str(option.kind) !== "allow_once") continue;
    const optionID = str(option.optionId);
    const label = str(option.name);
    if (!optionID || !label) continue;
    choices.push({ label });
    optionIDs[label] = optionID;
  }
  if (!choices.length || new Set(choices.map((choice) => choice.label)).size !== choices.length) return undefined;
  return {
    request: {
      id: input.key,
      questions: [{
        id: "q0", header: input.title, prompt: input.detail ?? input.title,
        choices, allowsMultiple: false, allowsOther: false, isSecret: false,
      }],
    },
    optionIDs,
  };
}

function kimiToolKind(name: string): string {
  switch (name) {
    case "Read": case "Glob": case "Grep": return "read";
    case "Write": case "Edit": return "edit";
    case "Bash": case "Terminal": return "execute";
    case "WebFetch": case "WebSearch": return "fetch";
    case "Think": return "think";
    default: return "other";
  }
}
function kimiToolLocations(name: string, args: unknown, display: unknown): unknown[] | undefined {
  const candidates: string[] = [];
  const shown = obj(display);
  const shownPath = str(shown?.path);
  if (shown && ["diff", "file_io"].includes(str(shown.kind) ?? "") && isAbsoluteLike(shownPath)) candidates.push(shownPath!);
  const argumentsObject = obj(args);
  if (kimiFileToolNames.has(name)) {
    for (const key of ["file_path", "path"]) {
      const path = str(argumentsObject?.[key]);
      if (isAbsoluteLike(path)) { candidates.push(path!); break; }
    }
  }
  return candidates.length ? [{ path: candidates[0] }] : undefined;
}
function isAbsoluteLike(path: string | undefined): boolean {
  return !!path && (path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path));
}
function kimiDisplayContent(display: unknown): Json | undefined {
  const row = obj(display);
  const kind = str(row?.kind);
  if (!row || !kind) return undefined;
  if (["diff", "file_io"].includes(kind)) {
    const path = str(row.path), before = str(row.before), after = str(row.after);
    if (path && before !== undefined && after !== undefined)
      return { type: "diff", path, oldText: before, newText: after };
  }
  if (kind === "plan_review") {
    const plan = trimmed(row.plan);
    if (!plan) return undefined;
    const path = str(row.path);
    return { type: "content", content: { type: "text", text: path ? `Plan saved to: ${path}\n\n${plan}` : plan } };
  }
  return undefined;
}
function kimiToolOutputText(output: unknown): string {
  if (output === undefined || output === null) return "";
  if (typeof output === "string") return output;
  if (Array.isArray(output)) {
    const joined = output.flatMap((block) => str(obj(block)?.text) ?? []).join("\n");
    if (joined) return joined;
  }
  return compactJSON(output);
}
function kimiIntTurnID(value: unknown): number | undefined {
  const direct = int(value);
  if (direct !== undefined) return direct;
  const text = str(value);
  return text && /^-?\d+$/.test(text) ? Number(text) : undefined;
}
function kimiTurnKey(value: unknown): string | undefined {
  const text = str(value);
  if (text) return text;
  const number = int(value);
  return number !== undefined ? String(number) : undefined;
}

export interface KimiWireBatch {
  lines: string[];
  byteCount: number;
  hasMore: boolean;
}

/** Windows polling counterpart of the frozen dispatch-source Kimi wire tailer. */
export class KimiWireTailer {
  static readonly maxBatchBytes = 1_048_576;
  static readonly maxBatchLines = 2_000;
  private static readonly activePollMs = 80;
  private static readonly idlePollMs = 1000;
  private static readonly readChunkSize = 65_536;
  private static readonly maxRemainderBytes = 8 * 1_048_576;
  private timer: NodeJS.Timeout | undefined;
  private active = false;
  private closed = false;
  private refreshPromise: Promise<void> | undefined;
  private firstOpen = true;
  private handle: fs.FileHandle | undefined;
  private handlePath: string | undefined;
  private handleIdentity: string | undefined;
  private offset = 0;
  private remainder: AllowSharedBuffer = Buffer.alloc(0);
  private pendingLines: string[] = [];
  private pendingBytes = 0;
  private resolvedDirectory: string | undefined;
  private indexedDirectory: string | undefined;
  private pendingIndexedDirectory: string | undefined;
  private lastIndexStamp = "";
  private lastSessionsScan = 0;
  private scannedDirectory: string | undefined;

  constructor(private readonly input: { kimiHome: string; sessionID: string; skipExistingOnFirstOpen?: boolean; onAvailable: () => void }) {
    this.schedule();
  }

  setActive(active: boolean): void {
    if (this.closed || this.active === active) return;
    this.active = active;
    if (this.timer) clearTimeout(this.timer);
    this.schedule();
    void this.refresh();
  }

  async takeLines(): Promise<KimiWireBatch> {
    await this.refresh();
    const lines = this.pendingLines;
    const byteCount = this.pendingBytes;
    this.pendingLines = [];
    this.pendingBytes = 0;
    return { lines, byteCount, hasMore: await this.hasUnreadData() };
  }

  async hasSessionDirectory(): Promise<boolean> {
    return !!(await this.resolveSessionDirectory());
  }

  async shutDown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.pendingLines = [];
    this.pendingBytes = 0;
    this.remainder = Buffer.alloc(0);
    const handle = this.handle;
    this.handle = undefined;
    if (handle) await handle.close().catch(() => {});
  }

  private schedule(): void {
    if (this.closed) return;
    this.timer = setTimeout(() => {
      void this.refresh().finally(() => this.schedule());
    }, this.active ? KimiWireTailer.activePollMs : KimiWireTailer.idlePollMs);
    this.timer.unref();
  }
  private refresh(): Promise<void> {
    this.refreshPromise ??= this.readAvailable().catch(() => {}).finally(() => {
      this.refreshPromise = undefined;
    });
    return this.refreshPromise;
  }

  private async resolveSessionDirectory(): Promise<string | undefined> {
    if (this.resolvedDirectory && await isDirectory(this.resolvedDirectory)) return this.resolvedDirectory;
    const sessions = join(this.input.kimiHome, "sessions");
    const direct = join(sessions, this.input.sessionID);
    if (await isDirectory(direct)) {
      this.resolvedDirectory = direct;
      return direct;
    }
    if (this.pendingIndexedDirectory && await isDirectory(this.pendingIndexedDirectory)) {
      this.resolvedDirectory = this.pendingIndexedDirectory;
      this.pendingIndexedDirectory = undefined;
      return this.resolvedDirectory;
    }
    const indexed = await this.indexedSessionDirectory();
    if (indexed) return indexed;
    if (Date.now() - this.lastSessionsScan < 1000) return this.scannedDirectory;
    this.lastSessionsScan = Date.now();
    this.scannedDirectory = await this.scanSessionsDirectory(sessions);
    if (this.scannedDirectory) this.resolvedDirectory = this.scannedDirectory;
    return this.scannedDirectory;
  }

  private async indexedSessionDirectory(): Promise<string | undefined> {
    const indexPath = join(this.input.kimiHome, "session_index.jsonl");
    let stat;
    try { stat = await fs.stat(indexPath); } catch { return undefined; }
    const stamp = `${stat.mtimeMs}:${stat.size}`;
    if (this.indexedDirectory && stamp === this.lastIndexStamp) return this.indexedDirectory;
    let text = "";
    try { text = await fs.readFile(indexPath, "utf8"); } catch { return undefined; }
    this.lastIndexStamp = stamp;
    for (const line of text.split(/\r?\n/).filter(Boolean).reverse()) {
      if (!line.includes(this.input.sessionID)) continue;
      try {
        const row = obj(JSON.parse(line));
        if (str(row?.sessionId) !== this.input.sessionID) continue;
        const value = str(row?.sessionDir);
        if (!value) continue;
        if (await isDirectory(value)) {
          this.indexedDirectory = value;
          this.resolvedDirectory = value;
          this.pendingIndexedDirectory = undefined;
          return value;
        }
        this.pendingIndexedDirectory = value;
      } catch {}
    }
    return undefined;
  }

  private async scanSessionsDirectory(sessions: string): Promise<string | undefined> {
    let entries;
    try { entries = await fs.readdir(sessions, { withFileTypes: true }); } catch { return undefined; }
    for (const bucket of entries) {
      if (!bucket.isDirectory() || bucket.name.startsWith(".")) continue;
      const candidate = join(sessions, bucket.name, this.input.sessionID);
      if (await isDirectory(candidate)) return candidate;
    }
    return undefined;
  }

  private async readAvailable(): Promise<void> {
    if (this.closed) return;
    const directory = await this.resolveSessionDirectory();
    if (!directory) return;
    const path = join(directory, "agents", "main", "wire.jsonl");
    let stat;
    try { stat = await fs.stat(path); } catch { return; }
    const identity = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
    if (!this.handle || this.handlePath !== path || this.handleIdentity !== identity || stat.size < this.offset) {
      const old = this.handle;
      this.handle = undefined;
      if (old) await old.close().catch(() => {});
      this.handle = await fs.open(path, "r");
      this.handlePath = path;
      this.handleIdentity = identity;
      this.offset = this.input.skipExistingOnFirstOpen && this.firstOpen ? stat.size : 0;
      this.firstOpen = false;
      this.remainder = Buffer.alloc(0);
    }
    if (this.pendingLines.length >= KimiWireTailer.maxBatchLines || this.pendingBytes >= KimiWireTailer.maxBatchBytes) return;
    const length = Math.min(stat.size - this.offset, KimiWireTailer.readChunkSize);
    if (length <= 0) return;
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await this.handle.read(buffer, 0, length, this.offset);
    if (bytesRead <= 0) return;
    this.offset += bytesRead;
    const data = Buffer.concat([this.remainder, buffer.subarray(0, bytesRead)]);
    const added = this.consume(data);
    if (added) this.input.onAvailable();
  }

  /** Extract complete lines inside the frozen batch limits. When a limit is
   *  hit, unconsumed bytes are rewound so the next batch rereads exactly the
   *  same wire bytes instead of dropping or splitting already complete lines. */
  private consume(data: Buffer): number {
    let cursor = 0;
    let hitLimit = false;
    let added = 0;
    for (;;) {
      const newline = data.indexOf(0x0a, cursor);
      if (newline < 0) break;
      const nextCursor = newline + 1;
      const rawLineBytes = nextCursor - cursor;
      let lineBuffer = data.subarray(cursor, newline);
      if (lineBuffer.length && lineBuffer[lineBuffer.length - 1] === 0x0d) lineBuffer = lineBuffer.subarray(0, lineBuffer.length - 1);
      const line = lineBuffer.toString("utf8");
      if (!line.trim()) {
        cursor = nextCursor;
        continue;
      }
      if (this.pendingLines.length > 0
        && (this.pendingLines.length >= KimiWireTailer.maxBatchLines
          || this.pendingBytes + rawLineBytes > KimiWireTailer.maxBatchBytes)) {
        hitLimit = true;
        break;
      }
      this.pendingLines.push(line);
      this.pendingBytes += rawLineBytes;
      added++;
      cursor = nextCursor;
      if (this.pendingLines.length >= KimiWireTailer.maxBatchLines || this.pendingBytes >= KimiWireTailer.maxBatchBytes) {
        hitLimit = true;
        break;
      }
    }
    this.remainder = data.subarray(cursor);
    if (hitLimit) {
      this.offset = this.offset >= this.remainder.length ? this.offset - this.remainder.length : 0;
      this.remainder = Buffer.alloc(0);
    } else if (this.remainder.length > KimiWireTailer.maxRemainderBytes) {
      this.remainder = Buffer.alloc(0);
    }
    return added;
  }

  private async hasUnreadData(): Promise<boolean> {
    if (this.pendingLines.length) return true;
    if (!this.handlePath) return false;
    try { return (await fs.stat(this.handlePath)).size > this.offset; } catch { return false; }
  }
}
async function isDirectory(path: string): Promise<boolean> {
  try { return (await fs.stat(path)).isDirectory(); } catch { return false; }
}

export function kimiHomeDirectory(environment: Record<string, string>): string {
  const custom = trimmed(environment.KIMI_CODE_HOME);
  if (custom) return custom;
  const userHome = trimmed(environment.HOME) ?? trimmed(environment.USERPROFILE) ?? homedir();
  return join(userHome, ".kimi-code");
}

interface KimiHost {
  configuration: { provider: string; resumeID?: string | undefined; environment: Record<string, string> };
  isStopping: boolean;
  promptActive: boolean;
  promptPreparing: boolean;
  promptGeneration: string | undefined;
  cancelRequested: boolean;
  promptProducedOutput: boolean;
  messageID: string | undefined;
  thoughtID: string | undefined;
  sessionID: string | undefined;
  eventQueue: { drainCurrent(): Promise<void> };
  onEvent?: ((event: AcpSessionEvent) => void) | undefined;
  enqueueKimiEvent(operation: () => void | Promise<void>): void;
  handleNotification(method: string, params: unknown): Promise<void>;
  finishKimiPrompt(stopReason?: string, error?: Error, generation?: string): void;
  stop(): void;
}

export class KimiAcpBridge {
  private tailer: KimiWireTailer | undefined;
  private tailerActive = false;
  private wireObserved = false;
  private activeTasks: Array<{ id: string; description: string }> = [];
  private canAttachNormalTurn = false;
  private uncommittedUserPrompts = 0;
  private activeWireTurnID: number | undefined;
  private stdioTurnIDs = new Set<string>();
  private detachedTurnIDs = new Set<string>();
  private detachedToolTurns = new Map<string, string>();
  private detachedToolLocations = new Map<string, unknown>();
  private awaitingDetachedTurn = false;
  private suppressEmptyTurnFailure = false;
  private lastContinuation: string | undefined;
  private lastTurnReason: string | undefined;
  private lastTurnStopReason: string | undefined;
  private lastTurnErrorCode: string | undefined;
  private lastTurnError: string | undefined;
  private staleUncommittedTask: NodeJS.Timeout | undefined;
  private wireFlushTask: Promise<void> | undefined;
  private wireFlushNeeded = false;

  constructor(private readonly session: KimiHost) {}

  get suppressesEmptyTurnFailure(): boolean { return this.suppressEmptyTurnFailure; }

  startWireTailer(sessionID: string): void {
    if (this.tailer) void this.tailer.shutDown();
    this.tailerActive = false;
    this.tailer = new KimiWireTailer({
      kimiHome: kimiHomeDirectory(this.session.configuration.environment),
      sessionID,
      skipExistingOnFirstOpen: this.session.configuration.resumeID !== undefined,
      onAvailable: () => {
        this.wireFlushNeeded = true;
        void this.flushWire();
      },
    });
    this.updateWireTailerActivity();
  }

  updateWireTailerActivity(): void {
    if (!this.tailer) { this.tailerActive = false; return; }
    const active = this.session.promptActive || this.activeTasks.length > 0 || this.awaitingDetachedTurn || this.activeWireTurnID !== undefined;
    if (active === this.tailerActive) return;
    this.tailerActive = active;
    this.tailer.setActive(active);
  }

  pruneDetachedToolStateIfIdle(): void {
    if (this.detachedTurnIDs.size || this.session.promptActive) return;
    this.detachedToolTurns.clear();
    this.detachedToolLocations.clear();
  }

  beginPrompt(): void {
    this.clearStaleTask();
    this.setAwaitingDetachedTurn(false);
    this.suppressEmptyTurnFailure = false;
    this.lastTurnReason = undefined;
    this.lastTurnStopReason = undefined;
    this.lastTurnErrorCode = undefined;
    this.lastTurnError = undefined;
    this.uncommittedUserPrompts += 1;
    if (this.activeWireTurnID === undefined && this.lastContinuation !== "turn") this.canAttachNormalTurn = true;
  }
  notePromptError(): void {
    this.canAttachNormalTurn = false;
    this.uncommittedUserPrompts = Math.max(0, this.uncommittedUserPrompts - 1);
  }
  interruptDetachedTurn(generation?: string): boolean {
    if (!this.awaitingDetachedTurn) return false;
    this.session.finishKimiPrompt("cancelled", undefined, generation);
    this.session.stop();
    return true;
  }

  async shutDownWire(clearBackgroundTasks: boolean): Promise<void> {
    this.clearStaleTask();
    this.wireFlushNeeded = false;
    const tailer = this.tailer;
    this.tailer = undefined;
    this.tailerActive = false;
    // The Swift tailer shuts down synchronously inside shutDownKimiWire and all
    // state clears in the same linear sequence. File-handle close is async in
    // Node, so start the close here but clear state in Swift's order before
    // awaiting it.
    const shutdown = tailer?.shutDown();
    this.awaitingDetachedTurn = false;
    this.canAttachNormalTurn = false;
    this.uncommittedUserPrompts = 0;
    this.activeWireTurnID = undefined;
    this.stdioTurnIDs.clear();
    this.detachedTurnIDs.clear();
    this.detachedToolTurns.clear();
    this.detachedToolLocations.clear();
    if (this.activeTasks.length) {
      this.activeTasks = [];
      if (clearBackgroundTasks) this.session.onEvent?.({ type: "backgroundTasks", descriptions: [] });
    }
    if (shutdown) await shutdown;
  }
  shutDownStartFailure(): void {
    const tailer = this.tailer;
    this.tailer = undefined;
    if (tailer) void tailer.shutDown();
  }
  resetTurnTracking(): void {
    this.clearStaleTask();
    this.awaitingDetachedTurn = false;
    this.suppressEmptyTurnFailure = false;
    this.lastTurnReason = undefined;
    this.lastTurnStopReason = undefined;
    this.lastTurnErrorCode = undefined;
    this.lastTurnError = undefined;
    this.pruneDetachedToolStateIfIdle();
    this.updateWireTailerActivity();
  }

  turnFailureOutcome(): string | undefined {
    if (this.lastTurnReason === "blocked" || this.lastTurnErrorCode === "provider.filtered")
      return "The agent declined this request.";
    if (this.lastTurnReason !== "failed") return undefined;
    if (this.lastTurnErrorCode && kimiAuthErrorCodes.has(this.lastTurnErrorCode)) return kimiLoginRequiredMessage;
    return this.emptyOrFailedTurnMessage();
  }
  emptyOrFailedTurnMessage(): string {
    const detail = trimmed(this.lastTurnError);
    return detail ? `${kimiEmptyTurnMessage}\n${detail}` : kimiEmptyTurnMessage;
  }

  private async flushWire(): Promise<void> {
    this.wireFlushNeeded = true;
    if (this.wireFlushTask) { await this.wireFlushTask; return; }
    const task = (async () => {
      try {
        while (this.wireFlushNeeded && !this.session.isStopping && this.tailer) {
          this.wireFlushNeeded = false;
          const tailer = this.tailer;
          while (!this.session.isStopping && this.tailer === tailer) {
            const batch = await tailer.takeLines();
            if (batch.lines.length) {
              for (const line of batch.lines) this.session.enqueueKimiEvent(() => this.handleWireLine(line));
              await this.session.eventQueue.drainCurrent();
            }
            if (!batch.hasMore) break;
          }
        }
      } finally {
        this.wireFlushTask = undefined;
        this.wireFlushNeeded = false;
      }
    })();
    this.wireFlushTask = task;
    await task;
  }

  async deferPromptCompletion(stopReason: string | undefined, generation: string): Promise<boolean> {
    if (!this.session.promptActive || this.session.promptGeneration !== generation || this.session.isStopping || this.session.cancelRequested || stopReason === "cancelled") {
      this.canAttachNormalTurn = false;
      this.uncommittedUserPrompts = 0;
      return false;
    }
    await this.flushWire();
    if (!this.session.promptProducedOutput && this.activeWireTurnID === undefined
      && this.lastContinuation !== "turn" && stopReason !== "prompt_only" && this.lastTurnStopReason !== "prompt_only"
      && this.uncommittedUserPrompts > 0 && this.tailer && await this.tailer.hasSessionDirectory()) {
      for (let index = 0; index < 3; index++) {
        await sleep(50);
        if (!this.session.promptActive || this.session.promptGeneration !== generation || this.session.isStopping || this.session.cancelRequested) return false;
        await this.flushWire();
        if (this.activeWireTurnID !== undefined || this.lastContinuation === "turn" || this.lastTurnStopReason === "prompt_only" || this.lastTurnReason !== undefined) break;
      }
    }
    const awaitingChain = this.activeWireTurnID !== undefined
      || this.lastContinuation === "turn"
      || (this.wireObserved && (stopReason === "prompt_only" || this.lastTurnStopReason === "prompt_only"));
    if (awaitingChain) {
      if (!this.session.promptProducedOutput) this.canAttachNormalTurn = false;
      this.setAwaitingDetachedTurn(true);
      return true;
    }
    if (!this.wireObserved && stopReason === "prompt_only") this.suppressEmptyTurnFailure = true;
    this.canAttachNormalTurn = false;
    this.uncommittedUserPrompts = 0;
    return false;
  }

  private async handleWireLine(line: string): Promise<void> {
    if (this.session.isStopping) return;
    let record: Json | undefined;
    try { record = obj(JSON.parse(line)); } catch { return; }
    const type = str(record?.type);
    if (!record || !type) return;
    this.wireObserved = true;
    const agentID = str(record.agentId);
    if (agentID !== undefined && agentID !== "main") return;
    if (type === "task.started") {
      const info = obj(record.info);
      const taskID = str(info?.taskId);
      if (!taskID) return;
      const description = trimmed(info?.description) ?? kimiBackgroundCommandFallback;
      const existing = this.activeTasks.find((task) => task.id === taskID);
      if (existing) existing.description = description;
      else this.activeTasks.push({ id: taskID, description });
      this.updateWireTailerActivity();
      this.emitBackgroundTasks();
      return;
    }
    if (type === "task.terminated") {
      const taskID = str(obj(record.info)?.taskId);
      if (!taskID) return;
      const count = this.activeTasks.length;
      this.activeTasks = this.activeTasks.filter((task) => task.id !== taskID);
      if (this.activeTasks.length !== count) {
        this.updateWireTailerActivity();
        this.emitBackgroundTasks();
      }
      return;
    }
    if (type === "turn.prompt") {
      const turnID = kimiIntTurnID(record.turnId);
      if (turnID === undefined) return;
      this.clearStaleTask();
      const trigger = str(record.trigger) ?? "normal";
      this.activeWireTurnID = turnID;
      this.updateWireTailerActivity();
      this.lastContinuation = undefined;
      this.lastTurnReason = undefined;
      this.lastTurnStopReason = undefined;
      this.lastTurnErrorCode = undefined;
      this.lastTurnError = undefined;
      if (trigger === "normal") this.uncommittedUserPrompts = Math.max(0, this.uncommittedUserPrompts - 1);
      const key = String(turnID);
      if (trigger === "normal" && this.canAttachNormalTurn) {
        this.canAttachNormalTurn = false;
        this.stdioTurnIDs.add(key);
      } else {
        this.canAttachNormalTurn = false;
        this.detachedTurnIDs.add(key);
        this.session.messageID = undefined;
        this.session.thoughtID = undefined;
        if (!this.session.promptActive && !this.session.isStopping) {
          const generation = randomUUID();
          this.session.promptGeneration = generation;
          this.session.promptActive = true;
          this.session.promptPreparing = false;
          this.session.cancelRequested = false;
          this.setAwaitingDetachedTurn(true);
          this.suppressEmptyTurnFailure = false;
          this.session.promptProducedOutput = false;
          this.session.onEvent?.({ type: "turnStarted", providerTurnID: key });
        }
      }
      return;
    }
    if (type === "context.append_loop_event") {
      const event = obj(record.event);
      const eventType = str(event?.type);
      if (event && eventType) await this.handleDetachedLoopEvent(eventType, event);
      return;
    }
    if (type === "turn.ended") {
      const turnID = kimiIntTurnID(record.turnId);
      if (turnID === undefined || this.activeWireTurnID === turnID) {
        this.activeWireTurnID = undefined;
        this.updateWireTailerActivity();
      }
      this.lastTurnReason = str(record.reason);
      this.lastTurnStopReason = str(record.stopReason);
      this.lastContinuation = str(record.continuation);
      this.lastTurnErrorCode = str(obj(record.error)?.code);
      this.lastTurnError = str(obj(record.error)?.message);
      if (turnID !== undefined) {
        this.stdioTurnIDs.delete(String(turnID));
        this.detachedTurnIDs.delete(String(turnID));
      }
      this.settleDetachedTurnIfIdle();
      this.pruneDetachedToolStateIfIdle();
    }
  }

  private settleDetachedTurnIfIdle(): void {
    if (!this.awaitingDetachedTurn || !this.session.promptActive || this.session.isStopping || !this.session.promptGeneration) return;
    if (this.activeWireTurnID !== undefined || this.lastContinuation === "turn" || this.lastTurnStopReason === "prompt_only") return;
    const generation = this.session.promptGeneration;
    if (this.uncommittedUserPrompts > 0) {
      this.clearStaleTask();
      this.staleUncommittedTask = setTimeout(() => {
        void (async () => {
          await this.flushWire();
          if (!this.awaitingDetachedTurn || !this.session.promptActive || this.session.promptGeneration !== generation
            || this.session.isStopping || this.activeWireTurnID !== undefined
            || this.lastContinuation === "turn" || this.lastTurnStopReason === "prompt_only") return;
          this.uncommittedUserPrompts = 0;
          this.completeDetachedChain(generation);
        })();
      }, 250);
      this.staleUncommittedTask.unref();
      return;
    }
    this.completeDetachedChain(generation);
  }

  private completeDetachedChain(generation: string): void {
    if (!this.awaitingDetachedTurn || !this.session.promptActive || this.session.promptGeneration !== generation || this.session.isStopping) return;
    this.setAwaitingDetachedTurn(false);
    if (this.session.cancelRequested || this.lastTurnReason === "cancelled")
      this.session.finishKimiPrompt("cancelled", undefined, generation);
    else
      this.session.finishKimiPrompt("end_turn", undefined, generation);
  }

  private async handleDetachedLoopEvent(eventType: string, event: Json): Promise<void> {
    if (eventType === "step.begin") {
      const turnKey = kimiTurnKey(event.turnId);
      if (!turnKey || !this.detachedTurnIDs.has(turnKey)) return;
      this.session.messageID = undefined;
      this.session.thoughtID = undefined;
      return;
    }
    if (eventType === "content.part") {
      const turnKey = kimiTurnKey(event.turnId);
      const sessionID = this.session.sessionID;
      const part = obj(event.part);
      const partType = str(part?.type);
      if (!turnKey || !this.detachedTurnIDs.has(turnKey) || !sessionID || !part || !partType) return;
      if (partType === "text") {
        const text = str(part.text);
        if (!text) return;
        await this.session.handleNotification("session/update", {
          sessionId: sessionID,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
        });
      } else if (partType === "think") {
        if (bool(part.hidden) === true) return;
        const text = str(part.think);
        if (!text) return;
        await this.session.handleNotification("session/update", {
          sessionId: sessionID,
          update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } },
        });
      }
      return;
    }
    if (eventType === "tool.call") {
      const turnKey = kimiTurnKey(event.turnId);
      const rawID = str(event.toolCallId);
      const sessionID = this.session.sessionID;
      if (!turnKey || !this.detachedTurnIDs.has(turnKey) || !rawID || !sessionID) return;
      const acpID = `${turnKey}:${rawID}`;
      this.detachedToolTurns.set(rawID, turnKey);
      const name = str(event.name) ?? "tool";
      const title = trimmed(event.description) ?? name;
      const args = event.args ?? {};
      const display = event.display;
      const locations = kimiToolLocations(name, args, display);
      if (locations) this.detachedToolLocations.set(rawID, locations);
      const content: unknown[] = [];
      const shown = kimiDisplayContent(display);
      if (shown) content.push(shown);
      content.push({ type: "content", content: { type: "text", text: compactJSON(args) } });
      const update: Json = {
        sessionUpdate: "tool_call", toolCallId: acpID, title,
        kind: kimiToolKind(name), status: "in_progress", rawInput: args, content,
      };
      if (locations) update.locations = locations;
      await this.session.handleNotification("session/update", { sessionId: sessionID, update });
      return;
    }
    if (eventType === "tool.result") {
      const rawID = str(event.toolCallId);
      const sessionID = this.session.sessionID;
      if (!rawID || !sessionID) return;
      const turnKey = this.detachedToolTurns.get(rawID);
      if (!turnKey) return;
      this.detachedToolTurns.delete(rawID);
      const locations = this.detachedToolLocations.get(rawID);
      this.detachedToolLocations.delete(rawID);
      const payload = obj(event.result) ?? event;
      const isError = bool(payload.isError) === true;
      const output = kimiToolOutputText(payload.output);
      const update: Json = {
        sessionUpdate: "tool_call_update", toolCallId: `${turnKey}:${rawID}`,
        status: isError ? "failed" : "completed",
        content: output ? [{ type: "content", content: { type: "text", text: output } }] : [],
      };
      if (payload.output !== undefined && payload.output !== null) update.rawOutput = payload.output;
      if (locations) update.locations = locations;
      await this.session.handleNotification("session/update", { sessionId: sessionID, update });
    }
  }

  private emitBackgroundTasks(): void {
    this.session.onEvent?.({ type: "backgroundTasks", descriptions: this.activeTasks.map((task) => task.description) });
  }
  private setAwaitingDetachedTurn(value: boolean): void {
    this.awaitingDetachedTurn = value;
    this.updateWireTailerActivity();
  }
  private clearStaleTask(): void {
    if (this.staleUncommittedTask) clearTimeout(this.staleUncommittedTask);
    this.staleUncommittedTask = undefined;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
