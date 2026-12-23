// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-89: Tivano Code provider adapter, transcript state, agent loop and
// context compaction. Ported from Tivano for macOS v3.4.0
// (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Services/Providers/TivanoCode/TivanoCodeSession.swift
//   Tivano/Services/Providers/TivanoCode/AgentLoop.swift
//   Tivano/Services/Providers/TivanoCode/AgentMessage.swift
//   Tivano/Services/Providers/TivanoCode/ContextCompactor.swift
//   Tivano/Services/Providers/TivanoCode/ThreadTranscriptStore.swift
//   Tivano/Services/Providers/TivanoCode/TivanoCodeTools.swift
// The provider is real network-backed code. It never falls back to a fake
// provider; tests inject the wire/fetch seams and use synthetic keys only.

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CodexModelOption } from "../shared/types";
import {
  buildCommitMessagePrompt,
  buildNextPromptRequest,
  buildRefreshedTitlePrompt,
  buildThreadTitlePrompt,
  extractRefreshedTitle,
} from "../shared/textGen";
import { splitTivanoCodeModelId, tivanoCodeFullModelId, type TivanoCodeEndpoint, type TivanoCodeModelSpec } from "../shared/tivanoCode";
import type {
  AdapterDisposeResult,
  ProviderAdapter,
  ProviderCallbacks,
  ProviderDescriptor,
  ProviderTurnHandle,
  TextGenerationOptions,
  TurnContext,
} from "./provider";
import { fallbackTivanoCodeModel } from "./tivanoCodeCatalog";
import type { TivanoCodeStore } from "./tivanoCodeStore";
import { TivanoCodeTools } from "./tivanoCodeTools";
import {
  streamTivanoCode,
  tivanoCodeErrorIsTransient,
  tivanoCodeErrorIsTransport,
  TivanoCodeWireError,
  type AgentMessage,
  type AgentToolCall,
  type TivanoCodeFetch,
  type WireStreamEvent,
} from "./tivanoCodeTransport";

interface TivanoCodeSessionState {
  messages: AgentMessage[];
  compactionSummary?: string;
  compactedBeforeId?: string;
}

interface ActiveTurn {
  cancel(): void;
  resume(approved: boolean, optionId?: string): void;
}

const MAX_ROUNDS_PER_TURN = 200;
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000];
const RECENT_KEEP_TOKENS = 20_000;

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(Buffer.byteLength(text, "utf8") / 4));
}

function estimateMessageTokens(message: AgentMessage): number {
  let total = estimateTokens(message.content ?? "") + 8;
  if (message.thinking) total += estimateTokens(message.thinking);
  if (message.thinkingRedactedData) total += estimateTokens(message.thinkingRedactedData);
  for (const call of message.toolCalls ?? []) total += estimateTokens(call.name) + estimateTokens(call.argumentsJSON) + 16;
  for (const result of message.toolResults ?? []) total += estimateTokens(result.name) + estimateTokens(result.output) + 16;
  return total;
}

function estimateMessagesTokens(messages: readonly AgentMessage[], systemPrompt: string, compactionSummary?: string): number {
  return messages.reduce((sum, message) => sum + estimateMessageTokens(message), estimateTokens(systemPrompt) + (compactionSummary ? estimateTokens(compactionSummary) + 64 : 0));
}

function reserveTokens(contextWindow: number): number {
  return contextWindow > 0 ? Math.min(20_000, Math.floor(contextWindow / 5)) : 0;
}

function utf8Head(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  return Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8").replace(/[\uFFFD]+$/u, "");
}

function singleLinePreview(text: string, limit: number): string {
  return text.replace(/\s+/gu, " ").trim().slice(0, limit);
}

const SOFT_MASK_MARKER = "[Tool output omitted for context budget:";
const SOFT_MASK_MIN_BYTES = 240;
const SOFT_MASK_KEEP_RECENT_TOOL_RESULTS = 8;

/** Frozen wire-only soft masking: durable transcript output stays intact,
 *  while all but the newest eight large tool results are replaced in this
 *  request copy once occupancy reaches 65% of the context window. */
function applySoftMasking(
  messages: readonly AgentMessage[],
  estimatedTokens: number,
  contextWindow: number,
  force = false,
): AgentMessage[] {
  if (!(force || (contextWindow > 0 && estimatedTokens >= contextWindow * 0.65))) return [...messages];
  const locations: { messageIndex: number; resultIndex: number }[] = [];
  messages.forEach((message, messageIndex) => {
    (message.toolResults ?? []).forEach((_result, resultIndex) => locations.push({ messageIndex, resultIndex }));
  });
  if (locations.length <= SOFT_MASK_KEEP_RECENT_TOOL_RESULTS) return [...messages];
  const maskTargets = new Set(locations.slice(0, -SOFT_MASK_KEEP_RECENT_TOOL_RESULTS).map((location) => `${location.messageIndex}:${location.resultIndex}`));
  return messages.map((message, messageIndex) => {
    if (!message.toolResults?.length) return { ...message };
    let changed = false;
    const toolResults = message.toolResults.map((result, resultIndex) => {
      if (!maskTargets.has(`${messageIndex}:${resultIndex}`)) return result;
      if (Buffer.byteLength(result.output, "utf8") <= SOFT_MASK_MIN_BYTES || result.output.includes(SOFT_MASK_MARKER)) return result;
      const preview = singleLinePreview(result.output, 120);
      changed = true;
      return {
        ...result,
        output: `${SOFT_MASK_MARKER} ${result.name}, ${Buffer.byteLength(result.output, "utf8")} bytes. Re-run the tool if you need the full output.${preview ? ` Preview: ${preview}` : ""}]`,
      };
    });
    return changed ? { ...message, toolResults } : { ...message };
  });
}

function serializeMessageForSummary(message: AgentMessage): string | null {
  const role = message.role === "user" ? "USER" : message.role === "assistant" ? "ASSISTANT" : "TOOL";
  const lines: string[] = [];
  const text = message.content.trim();
  if (text) lines.push(utf8Head(text, 2_400));
  for (const call of message.toolCalls ?? []) lines.push(`call ${call.name}(${utf8Head(call.argumentsJSON, 400)})`);
  for (const result of message.toolResults ?? []) lines.push(`${result.isError ? "result(error)" : "result"} ${result.name}: ${utf8Head(result.output, 800)}`);
  if (lines.length === 0) return null;
  return `[${role}]\n${lines.join("\n")}`;
}

function summarizerChunks(messages: readonly AgentMessage[], maxBytes = 42_000): AgentMessage[][] {
  const chunks: AgentMessage[][] = [];
  let current: AgentMessage[] = [];
  let currentBytes = 0;
  for (const message of messages) {
    const size = Buffer.byteLength(serializeMessageForSummary(message) ?? "", "utf8");
    if (current.length > 0 && currentBytes + size + 2 > maxBytes) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(message);
    currentBytes += size + 2;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function deterministicFallbackSummary(previousSummary: string | undefined, messages: readonly AgentMessage[]): string {
  const lines = messages.map((message) => {
    const text = singleLinePreview(message.content, 240);
    const tools = (message.toolCalls ?? []).map((call) => `called ${call.name}`).join("; ");
    const results = (message.toolResults ?? []).map((result) => `${result.isError ? "failed" : "ran"} ${result.name}`).join("; ");
    const detail = [text, tools, results].filter(Boolean).join("; ");
    return detail ? `${message.role}: ${detail}` : "";
  }).filter(Boolean).slice(-100);
  return `${previousSummary ? `${previousSummary}\n\n` : ""}Earlier conversation compacted locally. Important points:\n${lines.join("\n")}`.slice(0, 60_000);
}

function dayString(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function shellQuotePath(path: string): string {
  return path.replace(/\s+/gu, " ").trim();
}

function systemPrompt(args: {
  endpoint: TivanoCodeEndpoint;
  model: TivanoCodeModelSpec;
  workspaceDir: string;
  runtimeMode?: TurnContext["runtimeMode"];
  interactionMode?: TurnContext["interactionMode"];
  additionalDirectories?: readonly string[];
  deniesShell?: boolean;
  appendSystemPrompt?: string;
  compactReplies?: boolean;
}): string {
  const workingDirectory = shellQuotePath(args.workspaceDir);
  const modeLine =
    args.interactionMode === "plan"
      ? "You are in PLAN mode: research the project, then write a clear step-by-step plan. Do not edit files, run commands that change anything, or invoke mutating MCP tools; reads, lists and searches are fine."
      : args.runtimeMode === "supervised"
        ? "You are in BUILD mode with supervised permissions: use tools freely but the user approves each one in Tivano."
        : args.runtimeMode === "fullAccess"
          ? args.deniesShell
            ? "You are in BUILD mode: read and edit files freely; shell commands are disabled in this session."
            : "You are in BUILD mode with full access: use tools freely without asking."
          : args.deniesShell
            ? "You are in BUILD mode: read and edit files freely; shell commands are disabled in this session."
            : "You are in BUILD mode: read and edit files freely; the user approves shell commands and MCP calls in Tivano.";
  const extraDirs = (args.additionalDirectories ?? []).filter(Boolean);
  const pathRule = extraDirs.length
    ? `- Keep file paths inside ${workingDirectory} or the additional allowed directories (${extraDirs.join(", ")}) and never touch paths outside them.`
    : "- Keep file paths relative to the project root and never touch paths outside it.";
  const rules = [
    "- Prefer the provided tools over asking the user to run things. Read files before editing them.",
    pathRule,
    "- Report the result and material limitations when the task is complete.",
    "- Never hard-wrap prose at a fixed column: write each paragraph of a reply as one unbroken line, however long, so a copied reply keeps its full line length wherever it is pasted. Lines inside a fenced code block keep their own breaks.",
    "- If a tool result shows the user declined an action, do not retry it: ask how to proceed.",
    `- Today's date is ${dayString()}.`,
  ];
  const parts = [
    `You are Tivano Code (${args.endpoint.name} / ${args.model.name}), working inside ${workingDirectory} on Windows.`,
    modeLine,
    `Rules:\n${rules.join("\n")}`,
  ];
  if (args.compactReplies) parts.push("Keep ordinary replies short, direct and outcome-focused.");
  if (args.appendSystemPrompt?.trim()) parts.push(args.appendSystemPrompt.trim());
  return parts.join("\n\n");
}

function validStoredMessage(raw: unknown): AgentMessage | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const role = rec.role;
  if ((role !== "user" && role !== "assistant" && role !== "tool") || typeof rec.content !== "string") return null;
  const message: AgentMessage = {
    id: typeof rec.id === "string" && rec.id ? rec.id.slice(0, 80) : randomUUID(),
    role,
    content: rec.content.slice(0, 400_000),
    ...(typeof rec.thinking === "string" ? { thinking: rec.thinking.slice(0, 200_000) } : {}),
    ...(typeof rec.thinkingSignature === "string" ? { thinkingSignature: rec.thinkingSignature.slice(0, 100_000) } : {}),
    ...(typeof rec.thinkingRedactedData === "string" ? { thinkingRedactedData: rec.thinkingRedactedData.slice(0, 200_000) } : {}),
  };
  if (Array.isArray(rec.toolCalls)) {
    message.toolCalls = rec.toolCalls.flatMap((row) => {
      if (typeof row !== "object" || row === null) return [];
      const call = row as Record<string, unknown>;
      if (typeof call.id !== "string" || typeof call.name !== "string" || typeof call.argumentsJSON !== "string") return [];
      return [{ id: call.id.slice(0, 120), name: call.name.slice(0, 120), argumentsJSON: call.argumentsJSON.slice(0, 200_000) }];
    });
  }
  if (Array.isArray(rec.toolResults)) {
    message.toolResults = rec.toolResults.flatMap((row) => {
      if (typeof row !== "object" || row === null) return [];
      const result = row as Record<string, unknown>;
      if (typeof result.callID !== "string" || typeof result.name !== "string" || typeof result.output !== "string") return [];
      return [{ callID: result.callID.slice(0, 120), name: result.name.slice(0, 120), output: result.output.slice(0, 400_000), ...(result.isError === true ? { isError: true } : {}) }];
    });
  }
  return message;
}

/** Small durable transcript store mirroring ThreadTranscriptStore's purpose:
 *  provider-neutral messages survive app restarts while wire-only masking
 *  remains ephemeral. Files stay under the app data root and carry no keys. */
class TivanoTranscriptStore {
  constructor(private readonly directory: string) {}

  private file(threadId: string): string {
    return join(this.directory, `${threadId.replace(/[^a-z0-9-]/giu, "").slice(0, 80) || "thread"}.json`);
  }

  load(threadId: string): TivanoCodeSessionState {
    try {
      const raw = JSON.parse(readFileSync(this.file(threadId), "utf8")) as unknown;
      if (typeof raw !== "object" || raw === null || !Array.isArray((raw as Record<string, unknown>).messages)) return { messages: [] };
      const rec = raw as Record<string, unknown>;
      return {
        messages: (rec.messages as unknown[]).map(validStoredMessage).filter((m): m is AgentMessage => m !== null).slice(-400),
        ...(typeof rec.compactionSummary === "string" ? { compactionSummary: rec.compactionSummary.slice(0, 80_000) } : {}),
        ...(typeof rec.compactedBeforeId === "string" ? { compactedBeforeId: rec.compactedBeforeId.slice(0, 80) } : {}),
      };
    } catch {
      return { messages: [] };
    }
  }

  save(threadId: string, state: TivanoCodeSessionState): void {
    try {
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      const file = this.file(threadId);
      const tmp = `${file}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify({
        version: 1,
        messages: state.messages.slice(-400),
        ...(state.compactionSummary ? { compactionSummary: state.compactionSummary } : {}),
        ...(state.compactedBeforeId ? { compactedBeforeId: state.compactedBeforeId } : {}),
      }), { encoding: "utf8", mode: 0o600 });
      renameSync(tmp, file);
    } catch {
      // Transcript persistence must not fail a provider turn; the live
      // in-memory state remains authoritative for this process.
    }
  }

  remove(threadId: string): void {
    try {
      const file = this.file(threadId);
      if (readFileSync(file)) writeFileSync(file, JSON.stringify({ version: 1, messages: [] }), "utf8");
    } catch {
      // absent or unreadable transcript is already ended
    }
  }
}

export interface TivanoCodeProviderOptions {
  store: TivanoCodeStore;
  dataRoot: string;
  fetchImpl?: TivanoCodeFetch;
  sleep?: (ms: number) => Promise<void>;
}

export class TivanoCodeProvider implements ProviderAdapter {
  readonly descriptor: ProviderDescriptor = {
    id: "tivano-code",
    label: "Tivano Code",
    mode: "tivano-code",
    synthetic: false,
    compact: true,
  };

  private readonly transcripts: TivanoTranscriptStore;
  private readonly sessions = new Map<string, TivanoCodeSessionState>();
  private readonly active = new Map<string, ActiveTurn>();
  private readonly fetchImpl: TivanoCodeFetch | undefined;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: TivanoCodeProviderOptions) {
    this.transcripts = new TivanoTranscriptStore(join(options.dataRoot, "tivano-code", "transcripts"));
    this.fetchImpl = options.fetchImpl;
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  isAvailable(): boolean {
    return this.options.store.list().some((endpoint) => endpoint.isEnabled && !!endpoint.baseURL && this.options.store.endpointReady(endpoint) && endpoint.models.length > 0);
  }

  private readyEndpoints(): { endpoint: TivanoCodeEndpoint; key: string }[] {
    return this.options.store.list().flatMap((endpoint) => {
      if (!endpoint.isEnabled || !endpoint.baseURL) return [];
      const key = this.options.store.resolveKey(endpoint);
      if (key === null) return [];
      return [{ endpoint, key }];
    });
  }

  private resolveModel(modelId?: string): { endpoint: TivanoCodeEndpoint; key: string; model: TivanoCodeModelSpec } | null {
    const ready = this.readyEndpoints();
    if (modelId) {
      const split = splitTivanoCodeModelId(modelId);
      if (split) {
        const row = ready.find(({ endpoint }) => endpoint.id === split.endpointId);
        if (row) {
          const model = row.endpoint.models.find((m) => m.id === split.modelId) ?? { ...fallbackTivanoCodeModel(split.modelId), isCustom: true };
          return { ...row, model };
        }
      }
      for (const row of ready) {
        const model = row.endpoint.models.find((m) => m.id === modelId || tivanoCodeFullModelId(row.endpoint.id, m.id) === modelId);
        if (model) return { ...row, model };
      }
    }
    const first = ready.find(({ endpoint }) => endpoint.models.length > 0);
    if (!first) return null;
    const defaultModel = first.endpoint.models.find((m) => m.isDefault) ?? first.endpoint.models[0];
    if (!defaultModel) return null;
    return { ...first, model: defaultModel };
  }

  modelCatalog(): Promise<CodexModelOption[] | null> {
    const rows: CodexModelOption[] = [];
    for (const { endpoint } of this.readyEndpoints()) {
      for (const model of endpoint.models) {
        rows.push({
          id: tivanoCodeFullModelId(endpoint.id, model.id),
          name: `${endpoint.name} · ${model.name}`,
          ...(model.detail ? { detail: model.detail } : {}),
          efforts: [...(model.reasoningEfforts ?? [])],
          ...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}),
          isDefault: model.isDefault === true && endpoint.isEnabled,
        });
      }
    }
    return Promise.resolve(rows.length > 0 ? rows : null);
  }

  cachedModelCatalog(): CodexModelOption[] | null {
    const rows = this.readyEndpoints().flatMap(({ endpoint }) => endpoint.models.map((model) => ({
      id: tivanoCodeFullModelId(endpoint.id, model.id),
      name: `${endpoint.name} · ${model.name}`,
      ...(model.detail ? { detail: model.detail } : {}),
      efforts: [...(model.reasoningEfforts ?? [])],
      ...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}),
      isDefault: model.isDefault === true,
    })));
    return rows.length > 0 ? rows : null;
  }

  agentModelCatalog(): Promise<CodexModelOption[] | null> {
    return this.modelCatalog();
  }

  private session(threadId: string): TivanoCodeSessionState {
    let state = this.sessions.get(threadId);
    if (!state) {
      state = this.transcripts.load(threadId);
      this.sessions.set(threadId, state);
    }
    return state;
  }

  private saveSession(threadId: string): void {
    const state = this.sessions.get(threadId);
    if (state) this.transcripts.save(threadId, state);
  }

  hasSession(localThreadId: string): boolean {
    return this.sessions.has(localThreadId) || this.transcripts.load(localThreadId).messages.length > 0;
  }

  endSession(localThreadId: string): void {
    this.active.get(localThreadId)?.cancel();
    this.sessions.delete(localThreadId);
    this.transcripts.remove(localThreadId);
  }

  private activeTail(state: TivanoCodeSessionState): AgentMessage[] {
    if (!state.compactedBeforeId) return state.messages;
    const index = state.messages.findIndex((message) => message.id === state.compactedBeforeId);
    return index >= 0 ? state.messages.slice(index) : state.messages;
  }

  private activeMessages(state: TivanoCodeSessionState): AgentMessage[] {
    const tail = this.activeTail(state);
    if (!state.compactionSummary || !state.compactedBeforeId) return tail;
    return [{
      id: "compaction-summary",
      role: "user",
      content: `[Earlier conversation summary]\n\n${state.compactionSummary}`,
    }, ...tail];
  }

  /** Frozen cut selection: keep about 20k recent tokens, snap the first kept
   *  message to a user boundary, and never split an assistant/tool pair. */
  private findCompactionCut(active: readonly AgentMessage[], contextWindow: number): number | undefined {
    if (active.length < 2) return undefined;
    const candidates = active.map((message, index) => ({ message, index })).filter(({ message, index }) => index > 0 && message.role === "user").map(({ index }) => index);
    if (candidates.length === 0) return undefined;
    const targetKeep = contextWindow > 0 ? Math.min(RECENT_KEEP_TOKENS, Math.max(4_000, Math.floor(contextWindow / 4))) : RECENT_KEEP_TOKENS;
    let keptTokens = 0;
    let targetIndex = active.length - 1;
    for (let index = active.length - 1; index >= 0; index -= 1) {
      keptTokens += estimateMessageTokens(active[index]!);
      targetIndex = index;
      if (keptTokens >= targetKeep) break;
    }
    const maxKeptBudget = contextWindow > 0 ? Math.max(4_000, contextWindow - reserveTokens(contextWindow)) : Number.MAX_SAFE_INTEGER;
    const earlierOrEqual = [...candidates].reverse().find((index) => index <= targetIndex);
    if (earlierOrEqual !== undefined) {
      const tailTokens = active.slice(earlierOrEqual).reduce((sum, message) => sum + estimateMessageTokens(message), 0);
      if (tailTokens <= maxKeptBudget) return earlierOrEqual;
    }
    return candidates.find((index) => index > targetIndex) ?? candidates[candidates.length - 1];
  }

  private async summarizeChunk(
    chunk: readonly AgentMessage[],
    previousSummary: string | undefined,
    resolved: { endpoint: TivanoCodeEndpoint; key: string; model: TivanoCodeModelSpec },
    signal: AbortSignal,
  ): Promise<string> {
    const serialized = `${previousSummary?.trim() ? `[PREVIOUS SUMMARY]\n${previousSummary.trim()}\n\n` : ""}${chunk.map(serializeMessageForSummary).filter(Boolean).join("\n\n")}`;
    const systemPrompt = "You are summarizing an earlier section of a coding session so the agent can continue seamlessly.\nWrite a concise, factual Markdown summary covering:\n1. Goal and user requirements\n2. Completed work and modified files (exact paths)\n3. Key decisions, constraints, and discoveries\n4. Open issues, errors, or remaining work\nKeep exact file paths, symbol names, commands, and error details. Do not invent facts or call tools.";
    let output = "";
    const summaryModel = { ...resolved.model, maxOutputTokens: Math.min(2_048, Math.max(512, resolved.model.maxOutputTokens)) };
    for await (const event of streamTivanoCode({
      endpoint: resolved.endpoint,
      apiKey: resolved.key,
      model: summaryModel,
      systemPrompt,
      messages: [{ id: randomUUID(), role: "user", content: `Summarize the conversation segment below:\n\n${serialized}` }],
      tools: [],
      signal,
    }, this.fetchImpl)) {
      if (signal.aborted) throw new Error("cancelled");
      if (event.type === "text") output += event.delta;
    }
    return output.trim();
  }

  private async compactStateIfNeeded(
    threadId: string,
    state: TivanoCodeSessionState,
    resolved: { endpoint: TivanoCodeEndpoint; key: string; model: TivanoCodeModelSpec },
    system: string,
    signal: AbortSignal,
    force = false,
  ): Promise<void> {
    const active = this.activeTail(state);
    const estimated = estimateMessagesTokens(this.activeMessages(state), system);
    const threshold = Math.max(1, resolved.model.contextWindow - reserveTokens(resolved.model.contextWindow));
    if (!force && estimated <= threshold) return;
    const cut = this.findCompactionCut(active, resolved.model.contextWindow);
    if (cut === undefined) return;
    const toSummarize = active.slice(0, cut);
    const firstKept = active[cut];
    if (!firstKept || toSummarize.length === 0) return;
    let runningSummary = state.compactionSummary;
    for (const chunk of summarizerChunks(toSummarize)) {
      if (signal.aborted) return;
      try {
        const generated = await this.summarizeChunk(chunk, runningSummary, resolved, signal);
        runningSummary = generated || deterministicFallbackSummary(runningSummary, chunk);
      } catch (error) {
        if (signal.aborted) return;
        runningSummary = deterministicFallbackSummary(runningSummary, chunk);
      }
    }
    state.compactionSummary = (runningSummary?.trim() || deterministicFallbackSummary(state.compactionSummary, toSummarize)).slice(0, 60_000);
    state.compactedBeforeId = firstKept.id;
    this.saveSession(threadId);
  }

  async compact(localThreadId: string): Promise<void> {
    const state = this.session(localThreadId);
    const resolved = this.resolveModel();
    if (!resolved || state.messages.length === 0) throw new Error("Nothing to compact yet.");
    const active = this.activeTail(state);
    const cut = this.findCompactionCut(active, resolved.model.contextWindow);
    if (cut === undefined) throw new Error("Nothing to compact yet.");
    const toSummarize = active.slice(0, cut);
    const firstKept = active[cut];
    if (!firstKept || toSummarize.length === 0) throw new Error("Nothing to compact yet.");
    const signal = new AbortController().signal;
    let runningSummary = state.compactionSummary;
    for (const chunk of summarizerChunks(toSummarize)) {
      try {
        const generated = await this.summarizeChunk(chunk, runningSummary, resolved, signal);
        runningSummary = generated || deterministicFallbackSummary(runningSummary, chunk);
      } catch {
        runningSummary = deterministicFallbackSummary(runningSummary, chunk);
      }
    }
    state.compactionSummary = (runningSummary?.trim() || deterministicFallbackSummary(state.compactionSummary, toSummarize)).slice(0, 60_000);
    state.compactedBeforeId = firstKept.id;
    this.saveSession(localThreadId);
  }

  async rollback(localThreadId: string, targetTurnId: string): Promise<string | null> {
    const state = this.session(localThreadId);
    // Tivano Code's durable transcript uses the admitted local turn id on its
    // user message. Rewinding removes that turn and everything after it; an
    // unknown id must fail closed rather than deleting the whole transcript.
    const index = state.messages.findIndex((message) => message.id === targetTurnId);
    if (index < 0) throw new Error("The selected message has no Tivano Code turn ID, so its history cannot be safely reverted.");
    state.messages = state.messages.slice(0, index);
    delete state.compactionSummary;
    delete state.compactedBeforeId;
    this.saveSession(localThreadId);
    return Promise.resolve(localThreadId);
  }

  start(context: TurnContext, callbacks: ProviderCallbacks): ProviderTurnHandle {
    const abort = new AbortController();
    let cancelled = false;
    let approveAllRemaining = false;
    let approvalResolve: ((approved: boolean) => void) | null = null;
    const activeTurn: ActiveTurn = {
      cancel: () => {
        cancelled = true;
        abort.abort();
        approvalResolve?.(false);
      },
      resume: (approved, optionId) => {
        if (approved && optionId === "always") approveAllRemaining = true;
        const resolve = approvalResolve;
        approvalResolve = null;
        resolve?.(approved);
      },
    };
    this.active.set(context.threadId, activeTurn);

    const run = async () => {
      try {
        await this.runTurn(context, callbacks, abort.signal, async (kind, title, detail) => {
          if (cancelled) return false;
          if (approveAllRemaining) return true;
          const providerKey = `tivano-code-${context.turnId}-${randomUUID()}`;
          const approvedPromise = new Promise<boolean>((resolve) => {
            approvalResolve = resolve;
          });
          callbacks.onApproval({
            kind: kind === "command" ? "command" : "action",
            headline: "Allow this action?",
            title,
            ...(detail ? { detail } : {}),
            symbol: kind === "command" ? "terminal" : "doc",
            providerKey,
            options: [
              { id: "allow", title: "Approve", role: "approve", scope: "once" },
              { id: "always", title: "Approve for turn", role: "approve", scope: "turn" },
              { id: "decline", title: "Decline", role: "deny", scope: "none" },
            ],
          });
          return approvedPromise;
        });
        if (!cancelled) callbacks.onDone();
      } catch (error) {
        if (cancelled || abort.signal.aborted) {
          if (!cancelled) callbacks.onInterrupted?.();
        } else {
          callbacks.onError(this.userFacingError(error));
        }
      } finally {
        if (this.active.get(context.threadId) === activeTurn) this.active.delete(context.threadId);
      }
    };
    queueMicrotask(() => void run());

    return {
      cancel: () => activeTurn.cancel(),
      resume: (approved, optionId) => activeTurn.resume(approved, optionId),
    };
  }

  private async runTurn(
    context: TurnContext,
    callbacks: ProviderCallbacks,
    signal: AbortSignal,
    approve: (kind: "command" | "edit" | "read" | "search", title: string, detail?: string) => Promise<boolean>,
  ): Promise<void> {
    const workspace = context.workspace;
    if (!workspace) throw new Error("WORKSPACE_NOT_CONFIGURED: Tivano Code requires an authorized workspace");
    const resolved = this.resolveModel(context.model);
    if (!resolved) {
      throw new Error("No API key is configured. Add one in Settings › Provider management › Tivano Code.");
    }
    const state = this.session(context.threadId);
    const system = systemPrompt({
      endpoint: resolved.endpoint,
      model: resolved.model,
      workspaceDir: workspace.directory,
      ...(context.runtimeMode ? { runtimeMode: context.runtimeMode } : {}),
      ...(context.interactionMode ? { interactionMode: context.interactionMode } : {}),
      ...(context.additionalDirectories ? { additionalDirectories: context.additionalDirectories } : {}),
      ...(context.deniesShell ? { deniesShell: true } : {}),
      ...(context.appendSystemPrompt ? { appendSystemPrompt: context.appendSystemPrompt } : {}),
      ...(context.compactReplies === true ? { compactReplies: true } : {}),
    });
    state.messages.push({ id: context.turnId, role: "user", content: context.prompt });
    this.saveSession(context.threadId);
    callbacks.onTurnStarted?.(context.turnId);
    callbacks.onModelReport?.(tivanoCodeFullModelId(resolved.endpoint.id, resolved.model.id), context.effort ?? resolved.model.defaultEffort ?? null);

    const tools = new TivanoCodeTools({
      workspaceDir: workspace.directory,
      ...(context.additionalDirectories ? { additionalDirectories: context.additionalDirectories } : {}),
      ...(context.deniesShell ? { deniesShell: true } : {}),
      ...(context.runtimeMode ? { runtimeMode: context.runtimeMode } : {}),
      ...(context.interactionMode ? { interactionMode: context.interactionMode } : {}),
      approve,
      activity: (activity) => callbacks.onToolActivity?.(activity),
      fileChanges: (paths) => callbacks.onFileChanges?.(paths),
      isCancelled: () => signal.aborted,
      signal,
    });
    const definitions = context.interactionMode === "plan"
      ? TivanoCodeTools.definitions().filter((tool) => tool.name === "read_file" || tool.name === "list_files" || tool.name === "search_text")
      : TivanoCodeTools.definitions();

    let finalText = "";
    let outputSeq = 0;
    for (let roundNumber = 0; roundNumber < MAX_ROUNDS_PER_TURN; roundNumber++) {
      if (signal.aborted) return;
      await this.compactStateIfNeeded(context.threadId, state, resolved, system, signal);
      const buildRequestMessages = (forceMask = false) => {
        const activeForWire = this.activeMessages(state);
        const estimatedForWire = estimateMessagesTokens(activeForWire, system);
        return applySoftMasking(activeForWire, estimatedForWire, resolved.model.contextWindow, forceMask);
      };
      let requestMessages = buildRequestMessages();
      let roundText = "";
      let roundThinking = "";
      let roundThinkingSignature: string | undefined;
      let roundThinkingRedactedData: string | undefined;
      const roundCalls: AgentToolCall[] = [];
      let usage: AgentMessage["usage"];
      let completed = false;
      let roundHadWireEvents = false;
      let roundHadVisibleOutput = false;
      const streamRound = async (): Promise<void> => {
        // A retry restarts the wire request wholesale; partial deltas from the
        // failed attempt must not duplicate into the replayed assistant turn.
        roundText = "";
        roundThinking = "";
        roundThinkingSignature = undefined;
        roundThinkingRedactedData = undefined;
        roundCalls.length = 0;
        usage = undefined;
        completed = false;
        roundHadWireEvents = false;
        roundHadVisibleOutput = false;
        for await (const event of streamTivanoCode({
          endpoint: resolved.endpoint,
          apiKey: resolved.key,
          model: resolved.model,
          systemPrompt: system,
          messages: requestMessages,
          tools: definitions,
          ...(context.effort ? { effort: context.effort } : {}),
          signal,
        }, this.fetchImpl) as AsyncGenerator<WireStreamEvent>) {
          if (signal.aborted) return;
          roundHadWireEvents = true;
          if (event.type === "text") {
            roundText += event.delta;
            roundHadVisibleOutput = true;
            callbacks.onChunk(++outputSeq, event.delta);
          } else if (event.type === "thinking") {
            roundThinking += event.delta;
            roundHadVisibleOutput = true;
            callbacks.onReasoning?.({ itemId: `thinking-${context.turnId}`, delta: event.delta });
          } else if (event.type === "thinkingSignature") {
            roundThinkingSignature = `${roundThinkingSignature ?? ""}${event.signature}`;
          } else if (event.type === "redactedThinking") {
            roundThinkingRedactedData = event.data;
          } else if (event.type === "toolCall") {
            roundCalls.push(event.call);
          } else if (event.type === "usage") {
            usage = { ...(usage ?? {}), ...event.usage };
            const input = event.usage.inputTokens ?? event.usage.totalTokens;
            if (input) callbacks.onUsage?.({ usedTokens: input, windowTokens: resolved.model.contextWindow, ...(event.usage.totalTokens ? { sessionTotalTokens: event.usage.totalTokens } : {}) });
          } else if (event.type === "completed") {
            completed = true;
          }
        }
      };
      let contextRecoveryAttempted = false;
      for (;;) {
        try {
          await this.streamWithRetries(
            streamRound,
            signal,
            () => roundHadWireEvents,
            () => roundHadVisibleOutput,
            (hadVisibleOutput) => {
              callbacks.onNotice?.(`${resolved.endpoint.name} lost the connection while answering. That reply was cut off, and this response is restarting.`, "warning");
              if (hadVisibleOutput) callbacks.onMessageText?.(++outputSeq, finalText);
            },
          );
          break;
        } catch (error) {
          if (signal.aborted || !(error instanceof TivanoCodeWireError) || error.kind !== "context-length" || contextRecoveryAttempted) throw error;
          contextRecoveryAttempted = true;
          const previousCompactionId = state.compactedBeforeId;
          const previousSummary = state.compactionSummary;
          const previousMaskedEstimate = estimateMessagesTokens(requestMessages, system);
          if (roundHadVisibleOutput) callbacks.onMessageText?.(++outputSeq, finalText);
          await this.compactStateIfNeeded(context.threadId, state, resolved, system, signal, true);
          const compactionChanged = state.compactedBeforeId !== previousCompactionId || state.compactionSummary !== previousSummary;
          requestMessages = buildRequestMessages(true);
          const maskedEstimate = estimateMessagesTokens(requestMessages, system);
          if (compactionChanged) {
            callbacks.onNotice?.("Context compacted automatically after hitting the context limit.", "info");
          } else if (maskedEstimate < previousMaskedEstimate) {
            callbacks.onNotice?.("Older tool outputs were condensed to fit the context window.", "info");
          } else {
            throw error;
          }
        }
      }
      if (signal.aborted) return;
      if (roundThinking) callbacks.onReasoning?.({ itemId: `thinking-${context.turnId}`, done: true, finalText: roundThinking });
      const assistant: AgentMessage = {
        id: randomUUID(),
        role: "assistant",
        content: roundText,
        ...(roundThinking ? { thinking: roundThinking } : {}),
        ...(roundThinkingSignature ? { thinkingSignature: roundThinkingSignature } : {}),
        ...(roundThinkingRedactedData ? { thinkingRedactedData: roundThinkingRedactedData } : {}),
        ...(roundCalls.length ? { toolCalls: roundCalls } : {}),
        ...(usage ? { usage } : {}),
      };
      state.messages.push(assistant);
      finalText = roundText || finalText;
      if (roundCalls.length === 0) {
        if (!completed && !roundText) throw new Error("The provider stopped before finishing.");
        this.saveSession(context.threadId);
        return;
      }
      const executeOne = async (call: AgentToolCall) => {
        const result = await tools.execute(call.name, call.argumentsJSON, call.id);
        return { callID: call.id, name: call.name, output: result.output, ...(result.isError ? { isError: true } : {}) };
      };
      const readOnly = (call: AgentToolCall) => call.name === "read_file" || call.name === "list_files" || call.name === "search_text";
      const batchableRead = (call: AgentToolCall) => readOnly(call) && !tools.approvalRequiredForTool(call.name);
      const results: Awaited<ReturnType<typeof executeOne>>[] = [];
      // Frozen AgentLoop batching: consecutive approval-free read-only calls
      // run concurrently (at most four in flight) while every mutating,
      // unknown, or approval-bearing call is a serial barrier. Result order
      // still follows the model's call order exactly.
      let callIndex = 0;
      while (callIndex < roundCalls.length) {
        if (signal.aborted) return;
        const call = roundCalls[callIndex]!;
        if (!batchableRead(call)) {
          results.push(await executeOne(call));
          callIndex += 1;
          continue;
        }
        let end = callIndex;
        while (end < roundCalls.length && batchableRead(roundCalls[end]!)) end += 1;
        for (let batchStart = callIndex; batchStart < end; batchStart += 4) {
          if (signal.aborted) return;
          results.push(...await Promise.all(roundCalls.slice(batchStart, Math.min(end, batchStart + 4)).map(executeOne)));
        }
        callIndex = end;
      }
      if (signal.aborted) return;
      state.messages.push({ id: randomUUID(), role: "tool", content: "", toolResults: results });
      this.saveSession(context.threadId);
    }
    throw new Error("Tivano Code reached its round safety limit before the model finished.");
  }

  private async streamWithRetries(
    operation: () => Promise<void>,
    signal: AbortSignal,
    hadWireEvents: () => boolean,
    hadVisibleOutput: () => boolean,
    onMidstreamRestart: (hadVisibleOutput: boolean) => void,
  ): Promise<void> {
    let preStreamAttempt = 0;
    let midStreamAttempt = 0;
    for (;;) {
      try {
        await operation();
        return;
      } catch (error) {
        if (signal.aborted) throw error;
        const wire = error as TivanoCodeWireError;
        if (!hadWireEvents()) {
          // Frozen RetryPolicy: connection establishment and non-2xx status
          // retry 429/500/502/503/504/529, overload and transient transport
          // up to three times before the first SSE item is consumed.
          if (!tivanoCodeErrorIsTransient(error) || preStreamAttempt >= RETRY_DELAYS_MS.length) throw error;
          await this.sleep(Math.min(30_000, wire.retryAfterMs ?? RETRY_DELAYS_MS[preStreamAttempt] ?? 4_000));
          preStreamAttempt += 1;
          continue;
        }
        // Frozen AgentLoop mid-stream recovery is deliberately narrower: a
        // transport loss may restart twice, while protocol/rate-limit errors
        // after output remain fatal. The owning UI message is reset before
        // the replacement stream begins so no duplicated prose can persist.
        if (!tivanoCodeErrorIsTransport(error) || midStreamAttempt >= 2) throw error;
        onMidstreamRestart(hadVisibleOutput());
        await this.sleep(RETRY_DELAYS_MS[midStreamAttempt] ?? 2_000);
        midStreamAttempt += 1;
      }
    }
  }

  private userFacingError(error: unknown): string {
    if (error instanceof TivanoCodeWireError) {
      if (error.kind === "auth") return `The endpoint rejected the API key. ${error.message}`;
      if (error.kind === "rate-limited") return `The endpoint is rate-limited right now. ${error.message}`;
      if (error.kind === "context-length") return "The conversation no longer fits the model's context window. Start a new thread or compact first.";
      if (error.kind === "overloaded") return "The endpoint is overloaded right now. Send the message again in a moment.";
      if (error.kind === "http") return error.message;
    }
    return (error as Error)?.message ?? String(error);
  }

  async generateTitle(message: string, options?: TextGenerationOptions): Promise<string | null> {
    const prompt = options?.refresh
      ? buildRefreshedTitlePrompt(options.refresh.currentTitle, options.refresh.context)
      : buildThreadTitlePrompt(message);
    const raw = await this.generatePlainText(prompt, options);
    if (!raw) return null;
    return options?.refresh ? extractRefreshedTitle(options.refresh.currentTitle, raw) : raw;
  }

  generateCommitMessage(summary: string, patch: string, instructions: string, options?: TextGenerationOptions): Promise<string | null> {
    return this.generatePlainText(buildCommitMessagePrompt(summary, patch, instructions), options);
  }

  generateNextPrompt(context: string, options?: TextGenerationOptions): Promise<string | null> {
    return this.generatePlainText(buildNextPromptRequest(context), options);
  }

  generateThreadCue(title: string, previous: { goal: string; stage: string } | null, context: string, options?: TextGenerationOptions): Promise<string | null> {
    const keepInstruction = previous
      ? "If the recent conversation has not materially changed the overall goal or the current stage compared to the previous cue, reply with {\"keep\": true}.\nOtherwise reply with {\"keep\": false, \"goal\": \"...\", \"stage\": \"...\"}."
      : "Reply with {\"keep\": false, \"goal\": \"...\", \"stage\": \"...\"}.";
    const previousBlock = previous ? `\n\nPrevious cue:\nGoal: ${previous.goal}\nStage: ${previous.stage}` : "";
    const titleBlock = title.trim() ? `\nThread title:\n${title.trim()}\n` : "";
    const prompt = [
      "Summarize the current state of this conversation as a brief, objective cue so the user can tell at a glance what the thread is doing and where it stands.",
      "Reply with JSON only.",
      keepInstruction,
      "Strict rules:",
      "(a) Write in the user's primary language from the conversation (Simplified Chinese for Chinese conversations, English for English). Keep code symbols, file names, branch names, and product names verbatim.",
      "(b) \"goal\": one short, objective sentence explaining what this thread is working on overall (at most 80 Chinese characters or 120 characters). If the overall direction has not changed, keep the wording stable with the previous goal.",
      "(c) \"stage\": one or two objective sentences stating what stage the work currently stands at, what has been completed, or what specific fork or blocker it is stopped on (at most 120 Chinese characters or 180 characters).",
      "(d) Never include next-step suggestions or guidance (such as \"建议…\", \"你可以…\", \"下一步…\", \"Next, you can…\", \"Consider…\"). Never include conversation meta-state filler (such as \"等待你回复\", \"等待用户确认\", \"在这条对话中\", \"用户询问了\", \"Waiting for your reply\", \"Let me know\", \"In this conversation\"). No bold text, no newlines, no em dashes, and never end with a question mark.",
      `${titleBlock}${previousBlock}`,
      "Conversation:",
      context.slice(0, 8_000),
    ].join("\n");
    return this.generatePlainText(prompt, options);
  }

  generateHydraReview(prompt: string): Promise<string | null> {
    return this.generatePlainText(prompt);
  }

  private async generatePlainText(prompt: string, options?: TextGenerationOptions): Promise<string | null> {
    const resolved = this.resolveModel(options?.model);
    if (!resolved) return null;
    let text = "";
    try {
      for await (const event of streamTivanoCode({
        endpoint: resolved.endpoint,
        apiKey: resolved.key,
        model: resolved.model,
        systemPrompt: "You are Tivano Code. Answer only the requested text.",
        messages: [{ id: randomUUID(), role: "user", content: prompt }],
        tools: [],
        ...(options?.effort ? { effort: options.effort } : {}),
      }, this.fetchImpl)) {
        if (event.type === "text") text += event.delta;
      }
      return text.trim() || null;
    } catch {
      return null;
    }
  }

  async dispose(): Promise<AdapterDisposeResult> {
    for (const turn of this.active.values()) turn.cancel();
    this.active.clear();
    return { children: [], orphanedPending: 0 };
  }
}