// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Claude Code stream-json wire helpers, translated from Tivano for macOS v3.4.0
// (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Services/Providers/ClaudeSession.swift
//   Tivano/Services/Providers/ProviderSession.swift
// The adapter owns process/session lifetime; this file stays pure and
// independently testable: JSON typing, model/command catalogs, mode names,
// tool presentation, usage accounting and the vendor NDJSON codec.

import {
  NdjsonLineDecoder,
  ProtocolError,
  encodeJsonLine,
  type FrameDecoderLimits,
  type SizedWireFrame,
  type WireCodec,
  type WireFeedResult,
} from "./stdioFrames";
import type { CodexModelOption, InteractionMode, RuntimeMode, TodoStep } from "../shared/types";
import type { ProviderSlashCommand, ToolActivity } from "./provider";

export type ClaudeJson = null | boolean | number | string | ClaudeJson[] | { [key: string]: ClaudeJson };
export type ClaudeObject = { [key: string]: ClaudeJson };
export type ClaudeMessage = ClaudeObject;

export function isClaudeObject(value: unknown): value is ClaudeObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function objectAt(value: unknown, key: string): ClaudeObject | undefined {
  if (!isClaudeObject(value)) return undefined;
  const child = value[key];
  return isClaudeObject(child) ? child : undefined;
}

export function arrayAt(value: unknown, key: string): ClaudeJson[] {
  if (!isClaudeObject(value) || !Array.isArray(value[key])) return [];
  return value[key] as ClaudeJson[];
}

export function stringAt(value: unknown, key: string): string | undefined {
  if (!isClaudeObject(value)) return undefined;
  const child = value[key];
  return typeof child === "string" ? child : undefined;
}

export function numberAt(value: unknown, key: string): number | undefined {
  if (!isClaudeObject(value)) return undefined;
  const child = value[key];
  return typeof child === "number" && Number.isFinite(child) ? child : undefined;
}

export function boolAt(value: unknown, key: string): boolean | undefined {
  if (!isClaudeObject(value)) return undefined;
  const child = value[key];
  return typeof child === "boolean" ? child : undefined;
}

function asObject(value: unknown): ClaudeObject {
  return isClaudeObject(value) ? value : {};
}

/** Claude stream-json is ordinary NDJSON: every line is a JSON object whose
 *  shape is selected by its `type`; there is no envelope version or request
 *  schema beyond the vendor protocol itself. */
export class ClaudeWireCodec implements WireCodec<ClaudeMessage> {
  private readonly lines: NdjsonLineDecoder;

  constructor(limits: FrameDecoderLimits) {
    this.lines = new NdjsonLineDecoder(limits);
  }

  get pendingBytes(): number {
    return this.lines.pendingBytes;
  }

  feed(chunk: Uint8Array): ClaudeMessage[] {
    const result = this.feedResult(chunk);
    if (result.error) throw result.error;
    return result.frames.map((entry) => entry.frame);
  }

  feedResult(chunk: Uint8Array): WireFeedResult<ClaudeMessage> {
    const decoded = this.lines.feedResult(chunk);
    const frames: SizedWireFrame<ClaudeMessage>[] = [];
    for (const line of decoded.lines) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line.text);
      } catch {
        return { frames, error: new ProtocolError("frame is not valid JSON", "BAD_JSON") };
      }
      if (!isClaudeObject(parsed)) {
        return { frames, error: new ProtocolError("frame is not an object", "BAD_ENVELOPE") };
      }
      frames.push({ frame: parsed, byteLength: line.byteLength });
    }
    return decoded.error ? { frames, error: decoded.error } : { frames };
  }

  finish(): void {
    this.lines.finish();
  }

  encode(frame: ClaudeMessage, maxFrameBytes: number): Buffer {
    return encodeJsonLine(frame, maxFrameBytes);
  }
}

export function claudeWireCodec(limits: FrameDecoderLimits): WireCodec<ClaudeMessage> {
  return new ClaudeWireCodec(limits);
}

/** Frozen ClaudeSession.modeName. */
export function claudePermissionMode(runtime: RuntimeMode | undefined, interaction: InteractionMode | undefined): string {
  if (interaction === "plan") return "plan";
  switch (runtime ?? "autoAcceptEdits") {
    case "supervised": return "default";
    case "auto": return "auto";
    case "fullAccess": return "bypassPermissions";
    case "autoAcceptEdits":
    default: return "acceptEdits";
  }
}

/** Frozen ProviderRegistry.claudeSeed. The live session catalog replaces or
 *  extends it only after initialize reports the account's real models. */
export const CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export const CLAUDE_MODEL_SEED: CodexModelOption[] = [
  { id: "default", name: "Default", detail: "Claude Code's recommended model", efforts: [...CLAUDE_EFFORTS], isDefault: true, fastTier: "fast" },
  { id: "opus", name: "Opus", efforts: [...CLAUDE_EFFORTS], isDefault: false, fastTier: "fast" },
  { id: "claude-fable-5-2[1m]", name: "Fable 5.2", detail: "Fable 5.2 · Most capable for your hardest and longest-running tasks", efforts: [...CLAUDE_EFFORTS], isDefault: false },
  { id: "claude-fable-5-1[1m]", name: "Fable 5.1", detail: "Fable 5.1 · Most capable for your hardest and longest-running tasks", efforts: [...CLAUDE_EFFORTS], isDefault: false },
  { id: "sonnet", name: "Sonnet", efforts: [...CLAUDE_EFFORTS], isDefault: false },
  { id: "haiku", name: "Haiku", efforts: [...CLAUDE_EFFORTS], isDefault: false, fastTier: "fast" },
];

/** Frozen ClaudeSession.models(in:). */
export function claudeModelsInInitialize(initialization: unknown): CodexModelOption[] {
  return arrayAt(initialization, "models").flatMap((entry) => {
    const value = stringAt(entry, "value");
    if (!value) return [];
    const detail = stringAt(entry, "description");
    return [{
      id: value,
      name: stringAt(entry, "displayName") ?? value,
      ...(detail ? { detail } : {}),
      efforts: arrayAt(entry, "supportedEffortLevels").filter((x): x is string => typeof x === "string"),
      isDefault: value === "default",
      ...(boolAt(entry, "supportsFastMode") === true ? { fastTier: "fast" } : {}),
    }];
  });
}

/** Frozen SlashCommand.claudeCommands: initialization commands are command
 *  names/descriptions; user/project commands carry their markdown path when
 *  the CLI reports one. */
export function claudeCommandsInInitialize(initialization: unknown): ProviderSlashCommand[] {
  const out: ProviderSlashCommand[] = [];
  const seen = new Set<string>();
  for (const entry of arrayAt(initialization, "commands")) {
    const name = stringAt(entry, "name") ?? (typeof entry === "string" ? entry : undefined);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const detail = stringAt(entry, "description") ?? stringAt(entry, "detail") ?? "Claude Code command";
    const path = stringAt(entry, "path") ?? stringAt(entry, "filePath");
    out.push({
      name,
      detail,
      isBuiltIn: !path,
      ...(path ? { skillPath: path } : {}),
    });
  }
  return out;
}

function bounded(text: string | undefined, max = 16_000): string | undefined {
  if (!text) return undefined;
  return text.length > max ? text.slice(0, max) : text;
}

function compactJson(value: unknown, max = 4000): string | undefined {
  try {
    const text = JSON.stringify(value);
    return text && text !== "{}" ? bounded(text, max) : undefined;
  } catch {
    return undefined;
  }
}

function relativeToolPath(path: string, cwd: string): string {
  const norm = (value: string) => value.replace(/\\/g, "/");
  const p = norm(path);
  const root = norm(cwd).replace(/\/+$/, "");
  if (process.platform === "win32") {
    const lower = p.toLowerCase();
    const base = root.toLowerCase();
    if (lower === base) return ".";
    if (lower.startsWith(base + "/")) return p.slice(root.length + 1);
  } else if (p === root) return ".";
  else if (p.startsWith(root + "/")) return p.slice(root.length + 1);
  return path;
}

function inputPath(input: unknown, key: string, cwd: string): string | undefined {
  const value = stringAt(input, key);
  return value ? relativeToolPath(value, cwd) : undefined;
}

export interface ClaudeToolPresentation {
  kind: ToolActivity["kind"];
  title: string;
  detail?: string | undefined;
  edits?: { path: string; old: string; new: string }[];
}

/** Frozen ClaudeSession.toolCall(name:input:withEdits:). Titles stay in the
 *  vendor's vocabulary; renderer localization folds the fixed titles. */
export function claudeToolPresentation(
  name: string,
  inputValue: unknown,
  cwd: string,
  withEdits = true,
): ClaudeToolPresentation | null {
  const input = asObject(inputValue);
  const path = (key: string) => inputPath(input, key, cwd);
  switch (name) {
    case "TodoWrite":
    case "AskUserQuestion":
    case "ExitPlanMode":
    case "EnterPlanMode":
    case "ToolSearch":
      return null;
    case "Bash":
      return { kind: "command", title: stringAt(input, "command") ?? "Shell command", ...(stringAt(input, "description") ? { detail: stringAt(input, "description") } : {}) };
    case "BashOutput":
    case "KillShell":
    case "KillBash":
    case "Monitor":
    case "TaskOutput":
    case "TaskStop":
      return { kind: "command", title: name };
    case "Read":
      return { kind: "read", title: path("file_path") ?? "Read file" };
    case "Write": {
      const file = path("file_path");
      const out: ClaudeToolPresentation = { kind: "edit", title: file ?? "Write file" };
      if (withEdits && file && typeof input.content === "string")
        out.edits = [{ path: file, old: "", new: input.content }];
      return out;
    }
    case "Edit":
    case "MultiEdit": {
      const file = path("file_path");
      const out: ClaudeToolPresentation = { kind: "edit", title: file ?? "Edit file" };
      if (withEdits && file) {
        if (name === "Edit") {
          out.edits = [{ path: file, old: stringAt(input, "old_string") ?? "", new: stringAt(input, "new_string") ?? "" }];
        } else {
          out.edits = arrayAt(input, "edits").map((edit) => ({
            path: file,
            old: stringAt(edit, "old_string") ?? "",
            new: stringAt(edit, "new_string") ?? "",
          }));
        }
      }
      return out;
    }
    case "NotebookEdit":
      return { kind: "edit", title: path("notebook_path") ?? "Edit notebook" };
    case "Glob":
      return { kind: "search", title: stringAt(input, "pattern") ?? "Find files", ...(path("path") ? { detail: path("path") } : {}) };
    case "Grep":
      return { kind: "search", title: stringAt(input, "pattern") ?? "Search", ...(path("path") ? { detail: path("path") } : {}) };
    case "LS":
      return { kind: "search", title: path("path") ?? "List files" };
    case "WebFetch":
      return { kind: "web", title: stringAt(input, "url") ?? "Fetch page" };
    case "WebSearch":
      return { kind: "web", title: stringAt(input, "query") ?? "Search the web" };
    case "Task":
    case "Agent":
      return { kind: "agent", title: stringAt(input, "description") ?? "Subagent", ...(stringAt(input, "subagent_type") ? { detail: stringAt(input, "subagent_type") } : {}) };
    case "Skill":
      return { kind: "other", title: `Skill · ${stringAt(input, "skill") ?? stringAt(input, "command") ?? ""}` };
    default:
      if (name.startsWith("mcp__")) {
        const parts = name.split("__").filter(Boolean);
        const server = parts.length > 1 ? parts[1]! : "MCP";
        const tool = parts.length > 2 ? parts.slice(2).join("__") : name;
        return { kind: "mcp", title: `${server} · ${tool}`, ...(compactJson(input) ? { detail: compactJson(input) } : {}) };
      }
      return { kind: "other", title: name };
  }
}

/** Frozen ACPSession.parseTodoItems as reused by ClaudeSession. */
export function claudeTodoSteps(input: unknown): TodoStep[] {
  return arrayAt(input, "todos").flatMap((todo) => {
    const text = stringAt(todo, "content") ?? stringAt(todo, "text") ?? stringAt(todo, "activeForm");
    if (!text) return [];
    const raw = stringAt(todo, "status");
    const status: TodoStep["status"] = raw === "completed" ? "done" : raw === "in_progress" ? "active" : "pending";
    return [{ text: bounded(text, 500) ?? "", status }];
  }).slice(0, 50);
}

function usageTokens(value: unknown): number {
  return (numberAt(value, "input_tokens") ?? 0)
    + (numberAt(value, "cache_read_input_tokens") ?? 0)
    + (numberAt(value, "cache_creation_input_tokens") ?? 0)
    + (numberAt(value, "output_tokens") ?? 0);
}

/** Frozen ClaudeSession.turnSpend. */
export function claudeTurnSpend(message: unknown): number {
  const usage = objectAt(message, "usage");
  if (!usage) return 0;
  const iterations = arrayAt(usage, "iterations");
  if (iterations.length) return iterations.reduce<number>((sum, entry) => sum + usageTokens(entry), 0);
  return usageTokens(usage);
}

export interface ClaudeTurnSpendEvent {
  totalTokens: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  model?: string;
}

/** Frozen ClaudeSession.turnSpendEvent: iteration totals are summed, while
 *  per-part input/output is only reported for a single usage object. */
export function claudeTurnSpendEvent(message: unknown, model?: string): ClaudeTurnSpendEvent | null {
  const usage = objectAt(message, "usage");
  if (!usage) return null;
  const total = claudeTurnSpend(message);
  if (total <= 0) return null;
  const iterations = arrayAt(usage, "iterations");
  if (iterations.length) return { totalTokens: total, ...(model ? { model } : {}) };
  const cached = numberAt(usage, "cache_read_input_tokens");
  const inputBase = numberAt(usage, "input_tokens");
  const outputTokens = numberAt(usage, "output_tokens");
  return {
    totalTokens: total,
    ...(inputBase !== undefined ? { inputTokens: inputBase + (cached ?? 0) + (numberAt(usage, "cache_creation_input_tokens") ?? 0) } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cached !== undefined ? { cachedInputTokens: cached } : {}),
    ...(model ? { model } : {}),
  };
}

/** Frozen ClaudeSession.contextUsage. */
export function claudeContextUsage(report: unknown): { usedTokens: number; windowTokens: number } | null {
  const used = numberAt(report, "totalTokens");
  const window = numberAt(report, "maxTokens");
  if (used === undefined || used < 0 || window === undefined || window <= 0) return null;
  return { usedTokens: used, windowTokens: window };
}

/** Frozen ClaudeSession.sessionScoped. */
export function claudeSessionScopedPermission(suggestion: unknown): ClaudeJson {
  if (!isClaudeObject(suggestion)) return suggestion as ClaudeJson;
  return { ...suggestion, destination: "session" };
}

/** Compact exact argv form required by Claude Code 2.1.333+ and accepted by
 *  older versions (frozen disallowedToolsArguments). */
export function claudeDisallowedToolsArguments(tools: readonly string[]): string[] {
  return tools.length ? ["--disallowedTools", tools.join(",")] : [];
}
