// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-59: Tivano Code provider on the shared Pi runtime, translated from
// Tivano for macOS v3.5.1 (3a5aed4f306ca57c5dbfa5cc364acc53d78a9e7b):
//   Tivano/Services/Providers/TivanoCode/TivanoCodeSession.swift
//   Tivano/Services/Providers/TivanoCode/TivanoCodePiModels.swift
// The agent loop, tools, compaction, retry and provider wire behavior live in
// runtime/tivano-code; this adapter owns endpoints, sessions and UI events.

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, copyFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CodexModelOption, ProviderThreadBinding } from "../shared/types";
import { splitTivanoCodeModelId, tivanoCodeFullModelId, type TivanoCodeEndpoint, type TivanoCodeModelSpec } from "../shared/tivanoCode";
import type { AdapterDisposeResult, ProviderAdapter, ProviderCallbacks, ProviderDescriptor, ProviderTurnHandle, TextGenerationOptions, TurnContext } from "./provider";
import { buildCommitMessagePrompt, buildRefreshedTitlePrompt, buildThreadTitlePrompt, extractRefreshedTitle, extractTitle } from "../shared/textGen";
import { fallbackTivanoCodeModel } from "./tivanoCodeCatalog";
import { streamTivanoCode, type TivanoCodeFetch } from "./tivanoCodeTransport";
import type { TivanoCodeStore } from "./tivanoCodeStore";
import { TivanoCodeRuntimeHost, type TivanoCodeRuntimeChannel } from "./tivanoCodeRuntimeHost";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined => typeof v === "object" && v !== null && !Array.isArray(v) ? v as Json : undefined;
const str = (v: unknown): string | undefined => typeof v === "string" ? v : undefined;
const arr = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
const num = (v: unknown): number | undefined => typeof v === "number" && Number.isFinite(v) ? v : undefined;
const bounded = (v: string, max = 6000): string => v.length <= max ? v : v.slice(-max);

type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
const PI_LEVELS: ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

interface ModelConfig {
  provider: string;
  api: "openai-completions" | "openai-responses" | "anthropic-messages" | "google-generative-ai";
  baseUrl: string;
  headers?: Record<string, string> | null;
  authHeader?: boolean | null;
  compat?: Record<string, unknown> | null;
  omitMaxTokens?: boolean | null;
  wire?: Record<string, unknown> | null;
  model: {
    id: string; name: string; reasoning: boolean; input: ("text" | "image")[];
    contextWindow: number; maxTokens: number; thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>> | undefined;
  };
}

function effortForLevel(level: ThinkingLevel, efforts: Set<string>): string | null {
  if (efforts.has(level)) return level;
  if (level === "xhigh" && efforts.has("extra-high")) return "xhigh";
  if (level === "off") return efforts.has("none") ? "none" : efforts.has("disabled") ? "disabled" : null;
  return null;
}

function thinkingMap(model: TivanoCodeModelSpec): Partial<Record<ThinkingLevel, string | null>> | undefined {
  const efforts = new Set(model.reasoningEfforts ?? []);
  if (efforts.size === 0) return undefined;
  const map: Partial<Record<ThinkingLevel, string | null>> = {};
  for (const level of PI_LEVELS) map[level] = effortForLevel(level, efforts);
  return map;
}

function sdkBaseURL(raw: string, api: string): string {
  let url = raw.trim().replace(/\/+$/u, "");
  if (api === "openai-completions" && url.endsWith("/chat/completions")) url = url.slice(0, -"/chat/completions".length);
  if (api === "openai-responses" && url.endsWith("/responses")) url = url.slice(0, -"/responses".length);
  if (api === "anthropic-messages") {
    if (url.endsWith("/messages")) url = url.slice(0, -"/messages".length);
    if (url.endsWith("/v1")) url = url.slice(0, -"/v1".length);
  }
  return url;
}

function headerValue(headers: Record<string, string>, wanted: string): string | undefined {
  const key = Object.keys(headers).find((name) => name.toLowerCase() === wanted.toLowerCase());
  return key ? headers[key] : undefined;
}

function isOpenCodeHost(raw: string): boolean {
  try { return new URL(raw).hostname.toLowerCase() === "opencode.ai" || new URL(raw).hostname.toLowerCase().endsWith(".opencode.ai"); }
  catch { return raw.includes("opencode.ai"); }
}

function modelConfig(endpoint: TivanoCodeEndpoint, model: TivanoCodeModelSpec, sessionID?: string): ModelConfig {
  const api = endpoint.wireProtocol === "anthropic-messages" ? "anthropic-messages" : endpoint.wireProtocol === "openai-responses" ? "openai-responses" : "openai-completions";
  const headers: Record<string, string> = { "User-Agent": "Tivano/3.5.1 Windows", ...(endpoint.extraHeaders ?? {}) };
  if ((endpoint.presetKind === "opencodeGo" || endpoint.presetKind === "opencodeZen") && !headerValue(headers, "x-opencode-session")) headers["x-opencode-session"] = sessionID ?? randomUUID();
  const bare = model.id.toLowerCase();
  const routesClaude = (endpoint.presetKind === "opencodeGo" || endpoint.presetKind === "opencodeZen" || endpoint.presetKind === "commandCode") && bare.includes("claude");
  const routedApi = routesClaude ? "anthropic-messages" : api;
  const openCode = (endpoint.presetKind === "opencodeGo" || endpoint.presetKind === "opencodeZen") || isOpenCodeHost(endpoint.baseURL);
  // v3.5.1 TivanoCodePiModels.modelConfig: OpenCode's Anthropic route requires
  // x-api-key and rejects Bearer-only auth. Command Code is the only preset whose
  // saved compat asks for bearer auth; ordinary Anthropic Messages uses x-api-key.
  const useBearer = endpoint.presetKind === "commandCode";
  const ownsAuthorization = headerValue(headers, "authorization") !== undefined;
  const gateway = routedApi === "anthropic-messages" && !/^https:\/\/api\.anthropic\.com(?:\/|$)/iu.test(endpoint.baseURL);
  const reasoning = (model.reasoningEfforts ?? []).length > 0;
  const adaptive = routedApi === "anthropic-messages" && /(?:sonnet|opus|haiku)-(?:4[-.]?[78]|5)|fable-5|mythos-5/iu.test(bare);
  const wire: Record<string, unknown> = {};
  if (routedApi === "anthropic-messages") {
    if ((useBearer || ownsAuthorization) && !openCode) wire.bearerOnly = true;
    if (gateway) wire.stripMessageExtras = true;
    if (reasoning) {
      wire.reasoningOff = adaptive ? "adaptive" : "omit";
      if (!adaptive) wire.thinkingBudgets = { minimal: 1024, low: 2048, medium: 8192, high: 16384, xhigh: 32768, max: 32768 };
    }
  }
  return {
    provider: `tivano-${endpoint.id}`,
    api: routedApi,
    baseUrl: sdkBaseURL(endpoint.baseURL, routedApi),
    headers,
    authHeader: useBearer && !ownsAuthorization,
    omitMaxTokens: endpoint.presetKind === "openrouter" ? true : null,
    wire,
    model: {
      id: model.id,
      name: model.name || model.id,
      reasoning: (model.reasoningEfforts ?? []).length > 0,
      input: model.supportsVision ? ["text", "image"] : ["text"],
      contextWindow: model.contextWindow,
      maxTokens: model.maxOutputTokens,
      ...(thinkingMap(model) ? { thinkingLevelMap: thinkingMap(model) } : {}),
    },
  };
}

function endpointThinkingLevel(model: TivanoCodeModelSpec, effort?: string): ThinkingLevel | null {
  const selected = effort ?? model.defaultEffort;
  if (!selected || !(model.reasoningEfforts ?? []).includes(selected)) return null;
  if (selected === "none" || selected === "disabled") return "off";
  if (selected === "extra-high") return "xhigh";
  return PI_LEVELS.includes(selected as ThinkingLevel) ? selected as ThinkingLevel : null;
}

function sessionFileFor(dir: string, sessionID: string): string {
  return join(dir, `${sessionID.replace(/[^a-z0-9-]/giu, "").slice(0, 120)}.jsonl`);
}

function isPiSessionID(sessionID: string): boolean {
  return /^pi-[a-z0-9-]+$/iu.test(sessionID);
}

function legacyTranscriptFileFor(dataRoot: string, threadId: string): string {
  return join(dataRoot, "tivano-code", "transcripts", `${threadId.replace(/[^a-z0-9-]/giu, "").slice(0, 80) || "thread"}.json`);
}

interface SessionEntry {
  sessionID: string;
  channel: TivanoCodeRuntimeChannel;
  detach: () => void;
  current?: ActiveTurn;
  opening?: Promise<void>;
  modelKey?: string;
  effort?: string | null;
  sessionGrants?: Set<string>;
}

interface ActiveTurn {
  cancelled: boolean;
  terminal: boolean;
  ctx: TurnContext;
  cb: ProviderCallbacks;
  seq: number;
  reasoning: Map<string, string>;
  tools: Map<string, { kind: "command" | "read" | "search" | "edit" | "mcp" | "web" | "agent" | "other"; title?: string; fileChangePath?: string }>;
  hiddenTools: Map<string, string>;
  activeGrantScopes?: Map<string, string>;
  prompted: boolean;
  error?: string;
}

export interface TivanoCodeProviderOptions {
  store: TivanoCodeStore;
  dataRoot: string;
  runtimeHost?: TivanoCodeRuntimeHost;
  lookupBinding?: (localThreadId: string) => ProviderThreadBinding | undefined;
  bindThread?: (localThreadId: string, binding: ProviderThreadBinding) => Promise<void>;
  mcpTools?: () => { name: string; description: string; inputSchema: Record<string, unknown> }[];
  environment?: Record<string, string>;
  /** Legacy discovery hook accepted for test construction compatibility; endpoint discovery remains store-owned. */
  fetchImpl?: any;
  sleep?: any;
}

export class TivanoCodeProvider implements ProviderAdapter {
  readonly descriptor: ProviderDescriptor = { id: "tivano-code", label: "Tivano Code", mode: "tivano-code", synthetic: false, acceptsImages: true, compact: true };
  private readonly host: TivanoCodeRuntimeHost;
  private readonly sessions = new Map<string, SessionEntry>();

  constructor(private readonly options: TivanoCodeProviderOptions) {
    this.host = options.runtimeHost ?? new TivanoCodeRuntimeHost({ dataRoot: options.dataRoot, ...(options.environment ? { environment: options.environment } : {}) });
  }

  isAvailable(): boolean {
    return this.options.store.list().some((endpoint) => endpoint.isEnabled && !!endpoint.baseURL && this.options.store.endpointReady(endpoint) && endpoint.models.length > 0);
  }

  private readyEndpoints(): { endpoint: TivanoCodeEndpoint; key: string | null }[] {
    return this.options.store.list().flatMap((endpoint) => {
      if (!endpoint.isEnabled || !endpoint.baseURL) return [];
      const key = this.options.store.resolveKey(endpoint);
      if (key === null && endpoint.auth.kind !== "none") return [];
      return [{ endpoint, key }];
    });
  }

  private resolveModel(modelId?: string): { endpoint: TivanoCodeEndpoint; key: string | null; model: TivanoCodeModelSpec } | null {
    const ready = this.readyEndpoints();
    if (modelId) {
      const split = splitTivanoCodeModelId(modelId);
      if (split) {
        const row = ready.find(({ endpoint }) => endpoint.id === split.endpointId);
        if (row) return { ...row, model: row.endpoint.models.find((m) => m.id === split.modelId) ?? { ...fallbackTivanoCodeModel(split.modelId), isCustom: true } };
      }
      for (const row of ready) {
        const model = row.endpoint.models.find((m) => m.id === modelId || tivanoCodeFullModelId(row.endpoint.id, m.id) === modelId);
        if (model) return { ...row, model };
      }
    }
    const first = ready.find(({ endpoint }) => endpoint.models.length > 0);
    if (!first) return null;
    const model = first.endpoint.models.find((m) => m.isDefault) ?? first.endpoint.models[0];
    return model ? { ...first, model } : null;
  }

  modelCatalog(): Promise<CodexModelOption[] | null> { return Promise.resolve(this.cachedModelCatalog()); }
  agentModelCatalog(): Promise<CodexModelOption[] | null> { return this.modelCatalog(); }
  cachedModelCatalog(): CodexModelOption[] | null {
    const rows = this.readyEndpoints().flatMap(({ endpoint }) => endpoint.models.map((model) => ({
      id: tivanoCodeFullModelId(endpoint.id, model.id), name: `${endpoint.name} · ${model.name}`,
      ...(model.detail ? { detail: model.detail } : {}), efforts: [...(model.reasoningEfforts ?? [])],
      ...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}), isDefault: model.isDefault === true,
    })));
    return rows.length ? rows : null;
  }

  hasSession(localThreadId: string): boolean { return this.sessions.has(localThreadId); }

  private deleteStoredConversation(localThreadId: string, sessionID?: string, binding?: ProviderThreadBinding): void {
    const ids = new Set<string>();
    const add = (candidate: string | undefined) => {
      if (candidate && isPiSessionID(candidate)) ids.add(candidate);
    };
    add(sessionID);
    const persisted = binding ?? this.options.lookupBinding?.(localThreadId);
    if (persisted?.providerId === "tivanoCode") add(persisted.codexThreadId);
    for (const id of ids) {
      try { rmSync(sessionFileFor(this.host.sessionDirectory, id), { force: true }); } catch {}
    }
    try { rmSync(legacyTranscriptFileFor(this.options.dataRoot, localThreadId), { force: true }); } catch {}
  }

  private closeSession(localThreadId: string, entry: SessionEntry, deleteData: boolean): void {
    if (entry.current) entry.current.cancelled = true;
    try { entry.channel.send({ type: "abort", id: `abort-${randomUUID()}` }); } catch {}
    entry.channel.close();
    entry.detach();
    if (this.sessions.get(localThreadId) === entry) this.sessions.delete(localThreadId);
    if (deleteData) this.deleteStoredConversation(localThreadId, entry.sessionID);
  }

  endSession(localThreadId: string): void {
    const entry = this.sessions.get(localThreadId);
    if (entry) this.closeSession(localThreadId, entry, false);
  }

  deleteSessionData(localThreadId: string, binding?: ProviderThreadBinding): void {
    const entry = this.sessions.get(localThreadId);
    if (entry) this.closeSession(localThreadId, entry, true);
    else this.deleteStoredConversation(localThreadId, undefined, binding);
  }

  async dispose(): Promise<AdapterDisposeResult> {
    for (const [id, entry] of [...this.sessions.entries()]) this.closeSession(id, entry, false);
    this.host.shutdown();
    return { children: [], orphanedPending: 0 };
  }

  private legacyTranscriptMessages(threadId: string): { id?: string; role: "user" | "assistant"; text: string }[] {
    const file = legacyTranscriptFileFor(this.options.dataRoot, threadId);
    if (!existsSync(file)) return [];
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as { messages?: { id?: unknown; role?: unknown; content?: unknown }[] };
      return (raw.messages ?? []).flatMap((m) => {
        const role = m.role === "user" ? "user" as const : m.role === "assistant" ? "assistant" as const : null;
        const text = typeof m.content === "string" ? m.content.trim() : "";
        const id = typeof m.id === "string" ? m.id : undefined;
        return role && text ? [{ ...(id ? { id } : {}), role, text }] : [];
      });
    } catch { return []; }
  }

  private legacySeed(threadId: string): { role: "user" | "assistant"; text: string }[] {
    const rows = this.legacyTranscriptMessages(threadId);
    const out: { role: "user" | "assistant"; text: string }[] = [];
    let total = 0;
    for (const row of rows.slice(-40)) {
      if (total + row.text.length > 60_000) break;
      total += row.text.length;
      out.push({ role: row.role, text: row.text });
    }
    return out;
  }

  private async bindSession(threadId: string, sessionID: string, cwd: string): Promise<void> {
    if (!this.options.bindThread) return;
    await this.options.bindThread(threadId, {
      providerId: "tivanoCode", codexThreadId: sessionID, cwd,
      codexHomeId: "tivano-code-runtime", schemaPin: "tivano-code-runtime/1", cliVersion: "1.10.0", savedAt: Date.now(),
    });
  }

  private async entryFor(ctx: TurnContext, resolved: { endpoint: TivanoCodeEndpoint; key: string | null; model: TivanoCodeModelSpec }, options: { bind?: boolean } = {}): Promise<SessionEntry> {
    const existing = this.sessions.get(ctx.threadId);
    if (existing && !existing.channel.isClosed) return existing;
    const persisted = this.options.lookupBinding?.(ctx.threadId);
    const resume = persisted?.providerId === "tivanoCode" && persisted.codexThreadId.startsWith("pi-") ? persisted.codexThreadId : undefined;
    const sessionID = resume ?? `pi-${randomUUID()}`;
    mkdirSync(this.host.sessionDirectory, { recursive: true });
    const sessionFile = sessionFileFor(this.host.sessionDirectory, sessionID);
    if (resume) {
      const storedFile = sessionFileFor(this.host.sessionDirectory, resume);
      if (storedFile !== sessionFile && existsSync(storedFile)) {
        mkdirSync(dirname(sessionFile), { recursive: true });
        copyFileSync(storedFile, sessionFile);
      }
    }
    const channel = await this.host.openChannel(sessionID, this.options.environment ?? {});
    const entry: SessionEntry = { sessionID, channel, detach: () => undefined };
    const detach = channel.onMessage((line) => this.route(entry, line));
    const detachClose = channel.onClose((status) => {
      const current = entry.current;
      if (current && !current.terminal) this.finish(current, "failed", status === 0 ? "The Tivano Code runtime stopped." : "The Tivano Code runtime crashed.");
      if (this.sessions.get(ctx.threadId) === entry) this.sessions.delete(ctx.threadId);
    });
    entry.detach = () => { detach(); detachClose(); };
    this.sessions.set(ctx.threadId, entry);
    const open = {
      type: "open_session", session: sessionID, cwd: ctx.workspace!.directory, sessionFile,
      model: modelConfig(resolved.endpoint, resolved.model, sessionID), apiKey: resolved.key,
      thinkingLevel: endpointThinkingLevel(resolved.model, ctx.effort),
      gate: {
        runtimeMode: ctx.runtimeMode ?? "supervised", interactionMode: ctx.interactionMode ?? "build",
        finalReport: false, systemPrompt: ctx.appendSystemPrompt?.trim() ?? "",
      },
      mcpTools: this.options.mcpTools?.() ?? [], hydra: null,
      additionalDirectories: ctx.additionalDirectories ?? [], readOnlyFiles: [], deniesShell: ctx.deniesShell === true,
      seedMessages: this.legacySeed(ctx.threadId),
    };
    entry.modelKey = tivanoCodeFullModelId(resolved.endpoint.id, resolved.model.id);
    entry.effort = ctx.effort ?? resolved.model.defaultEffort ?? null;
    entry.opening = channel.request(open, 30_000).then((response) => {
      if (response.success !== true) throw new Error(str(response.error) ?? "The Tivano Code runtime could not open the session.");
    });
    try {
      await entry.opening;
    } catch (error) {
      if (this.sessions.get(ctx.threadId) === entry) this.sessions.delete(ctx.threadId);
      entry.detach();
      channel.close();
      throw error;
    }
    if (!resume && options.bind !== false) await this.bindSession(ctx.threadId, sessionID, ctx.workspace!.directory);
    return entry;
  }

  private contentText(value: unknown): string {
    if (typeof value === "string") return value;
    const row = obj(value);
    const content = row?.content ?? value;
    if (!Array.isArray(content)) return "";
    return content.map((block) => {
      const item = obj(block);
      return item?.type === "text" || item?.type === "output_text" ? str(item.text) ?? "" : "";
    }).join("");
  }

  private toolKind(name: string): "command" | "read" | "search" | "edit" | "mcp" | "web" | "agent" | "other" {
    if (name === "bash" || name === "codemode") return "command";
    if (name === "read") return "read";
    if (name === "grep" || name === "find" || name === "ls") return "search";
    if (name === "edit" || name === "write") return "edit";
    if (name.startsWith("mcp__") || name === "mcp_call" || name === "mcp_search") return "mcp";
    if (name.startsWith("web_")) return "web";
    return "other";
  }

  private route(entry: SessionEntry, line: Json): void {
    const turn = entry.current;
    if (!turn || turn.terminal) return;
    const type = str(line.type) ?? "";
    if (type === "response") return;
    if (type === "user_entry") {
      const id = str(line.entryId);
      turn.cb.onTurnStarted?.(id ?? turn.ctx.turnId);
      return;
    }
    if (type === "extension_ui_request") return this.handleUIRequest(entry, turn, line);
    if (type === "extension_error" || type === "runtime_error") {
      turn.cb.onNotice?.(bounded(str(line.error) ?? str(line.message) ?? "The Tivano Code runtime reported an error."), "error");
      return;
    }
    if (type === "message_update") return this.handleMessageUpdate(turn, line);
    if (type === "message_end") {
      const message = obj(line.message) ?? line;
      const stopReason = str(message.stopReason) ?? str(message.stop_reason);
      if (stopReason === "error") {
        const messageError = str(message.errorMessage) ?? str(message.error) ?? str(line.errorMessage) ?? str(line.error);
        if (messageError) turn.error = bounded(messageError);
      }
      const usage = obj(message.usage) ?? obj(line.usage);
      const input = num(usage?.input) ?? num(usage?.inputTokens) ?? num(usage?.input_tokens);
      const output = num(usage?.output) ?? num(usage?.outputTokens) ?? num(usage?.output_tokens);
      const cacheRead = num(usage?.cacheRead) ?? num(usage?.cacheReadTokens);
      const cacheWrite = num(usage?.cacheWrite) ?? num(usage?.cacheWriteTokens);
      const promptTokens = (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
      const total = num(usage?.totalTokens) ?? num(usage?.total_tokens) ?? (promptTokens + (output ?? 0));
      if (total > 0) turn.cb.onUsage?.({ usedTokens: total, sessionTotalTokens: total });
      return;
    }
    if (type === "tool_execution_start") {
      const id = str(line.toolCallId) ?? str(line.id) ?? randomUUID();
      const name = str(line.toolName) ?? str(line.name) ?? "tool";
      const input = obj(line.args) ?? obj(line.input) ?? {};
      const path = str(input.path) ?? str(input.filePath) ?? str(input.command) ?? str(input.pattern) ?? name;
      if (name === "todo" || name === "ask_user") {
        turn.hiddenTools.set(id, name);
      } else {
        const kind = this.toolKind(name);
        const fileChangePath = kind === "edit" ? str(input.path) ?? str(input.filePath) : undefined;
        turn.tools.set(id, { kind, title: bounded(path, 240), ...(fileChangePath ? { fileChangePath } : {}) });
        turn.cb.onToolActivity?.({ itemId: id, kind, title: bounded(path, 240), status: "started", detail: bounded(JSON.stringify(input), 1000) });
      }
      return;
    }
    if (type === "tool_execution_update") {
      const id = str(line.toolCallId) ?? str(line.id) ?? "";
      const meta = turn.tools.get(id);
      const text = this.contentText(line.partialResult);
      if (meta && text) turn.cb.onToolActivity?.({ itemId: id, kind: meta.kind, ...(meta.title ? { title: meta.title } : {}), status: "started", detail: bounded(text) });
      return;
    }
    if (type === "tool_execution_end") {
      const id = str(line.toolCallId) ?? str(line.id) ?? "";
      const meta = turn.tools.get(id);
      const result = obj(line.result);
      const isError = line.isError === true || result?.isError === true;
      const details = obj(line.details) ?? obj(result?.details);
      const hiddenName = turn.hiddenTools.get(id);
      if (hiddenName) {
        turn.hiddenTools.delete(id);
        if (hiddenName === "todo" && !isError) {
          const steps = arr(details?.items).flatMap((item) => {
            const row = obj(item);
            const text = str(row?.text);
            if (!text) return [];
            const status = str(row?.status);
            return [{ text, status: status === "in_progress" ? "active" as const : status === "done" ? "done" as const : "pending" as const }];
          }).slice(0, 50);
          turn.cb.onTodos?.(steps);
        }
        return;
      }
      if (!meta) return;
      const text = this.contentText(line.result) || this.contentText(line.output) || str(line.error) || "";
      turn.cb.onToolActivity?.({ itemId: id, kind: meta.kind, ...(meta.title ? { title: meta.title } : {}), status: isError ? "failed" : "completed", ...(text ? { detail: bounded(text) } : {}) });
      const patch = str(details?.patch) ?? str(details?.diff);
      const patchPaths = patch ? [...patch.matchAll(/^--- a\/(.+)$/gm)].map((m) => m[1]).filter((v): v is string => typeof v === "string") : [];
      const paths = !isError && meta.fileChangePath ? [meta.fileChangePath] : patchPaths;
      if (paths.length) {
        turn.cb.onFileChanges?.(paths);
        turn.cb.onToolActivity?.({ itemId: id, kind: meta.kind, ...(meta.title ? { title: meta.title } : {}), status: isError ? "failed" : "completed", paths });
      }
      turn.tools.delete(id);
      return;
    }
    if (type === "compaction_start") { turn.cb.onNotice?.("Compacting the conversation…", "info"); return; }
    if (type === "compaction_end") { turn.cb.onNotice?.("Conversation compacted", "info"); return; }
    if (type === "auto_retry_start") { turn.cb.onNotice?.(bounded(str(line.errorMessage) ?? str(line.error) ?? "Tivano Code is retrying."), "warning"); return; }
    if (type === "auto_retry_end" && line.success === false) {
      const finalError = bounded(str(line.finalError) ?? str(line.errorMessage) ?? str(line.error) ?? "The model request failed after retries.");
      this.finish(turn, "failed", finalError);
      return;
    }
    if (type === "agent_end") {
      if (line.willRetry === true) { delete turn.error; return; }
      const error = str(line.error) ?? turn.error;
      this.finish(turn, error ? "failed" : turn.cancelled ? "interrupted" : "completed", error);
    }
  }

  private handleMessageUpdate(turn: ActiveTurn, line: Json): void {
    const event = obj(line.assistantMessageEvent) ?? {};
    const type = str(event.type) ?? "";
    const delta = str(event.delta) ?? str(obj(event.delta)?.text) ?? "";
    if ((type === "text_delta" || type === "text") && delta) turn.cb.onChunk(++turn.seq, delta);
    else if ((type === "thinking_delta" || type === "reasoning_delta") && delta) {
      const id = str(event.id) ?? `thinking-${turn.ctx.turnId}`;
      turn.reasoning.set(id, (turn.reasoning.get(id) ?? "") + delta);
      turn.cb.onReasoning?.({ itemId: id, delta });
    }
  }

  private handleUIRequest(entry: SessionEntry, turn: ActiveTurn, line: Json): void {
    const id = str(line.id); if (!id) return;
    const method = str(line.method) ?? "";
    if (method === "ask_user") {
      const questions = arr(line.questions).map((q, index) => {
        const row = obj(q) ?? {};
        return {
          id: str(row.id) ?? `q${index + 1}`, header: str(row.header) ?? "Question", prompt: str(row.prompt) ?? "",
          choices: arr(row.choices).map((choice) => ({ label: str(obj(choice)?.label) ?? "", ...(str(obj(choice)?.detail) ? { detail: str(obj(choice)?.detail)! } : {}) })).filter((o) => o.label),
          allowsMultiple: row.allowsMultiple === true, allowsOther: row.allowsOther === true, isSecret: row.isSecret === true,
        };
      });
      turn.cb.onQuestion?.({ providerKey: id, questions });
      return;
    }
    if (method !== "select" && method !== "confirm") return;
    let title = str(line.title) ?? "Allow this action?";
    let detail = str(line.message) ?? "";
    const prefix = "tivano-gate ";
    let grantScope = "tool";
    if (title.startsWith(prefix)) {
      try {
        const payload = JSON.parse(title.slice(prefix.length)) as Json;
        grantScope = str(payload.kind) ?? "tool";
        entry.sessionGrants ??= new Set<string>();
        if (entry.sessionGrants.has(grantScope)) {
          entry.channel.send({ type: "extension_ui_response", id, value: "Allow" });
          return;
        }
        title = str(payload.title) ?? str(payload.toolName) ?? grantScope ?? "Allow this action?";
        detail = bounded(JSON.stringify(payload.input ?? payload), 4000);
      } catch { /* keep title */ }
    }
    turn.activeGrantScopes ??= new Map<string, string>();
    turn.activeGrantScopes.set(id, grantScope);
    turn.cb.onApproval({
      kind: /command|bash|shell/iu.test(title + detail) ? "command" : "action", headline: "Allow this action?", title,
      ...(detail ? { detail } : {}), symbol: "shield", providerKey: id,
      options: [
        { id: "Allow", title: "Approve", role: "approve", scope: "once" },
        { id: "Allow for session", title: "Approve for session", role: "approve", scope: "session" },
        { id: "Deny", title: "Decline", role: "deny", scope: "none" },
      ],
    });
  }

  private finish(turn: ActiveTurn, status: "completed" | "failed" | "interrupted", error?: string): void {
    if (turn.terminal) return;
    turn.terminal = true;
    for (const [itemId, finalText] of turn.reasoning) turn.cb.onReasoning?.({ itemId, done: true, finalText });
    if (status === "completed") turn.cb.onDone();
    else if (status === "interrupted") turn.cb.onInterrupted?.();
    else turn.cb.onError(error ?? "The agent turn failed.");
  }

  start(ctx: TurnContext, callbacks: ProviderCallbacks): ProviderTurnHandle {
    if (!ctx.workspace) throw new Error("WORKSPACE_NOT_CONFIGURED: Tivano Code requires an authorized workspace");
    const busy = this.sessions.get(ctx.threadId)?.current;
    if (busy && !busy.terminal) throw new Error("Tivano Code is still on the last turn.");
    const resolved = this.resolveModel(ctx.model);
    if (!resolved) throw new Error("No API key is configured. Add one in Settings › Provider management › Tivano Code.");
    const turn: ActiveTurn = { cancelled: false, terminal: false, prompted: false, ctx, cb: callbacks, seq: 0, reasoning: new Map(), tools: new Map(), hiddenTools: new Map() };
    let entry: SessionEntry | undefined;
    queueMicrotask(() => void (async () => {
      try {
        entry = await this.entryFor(ctx, resolved);
        if (turn.cancelled || turn.terminal) {
          entry.channel.send({ type: "abort", id: `abort-${randomUUID()}` });
          this.finish(turn, "interrupted");
          return;
        }
        if (entry.current && !entry.current.terminal) throw new Error("Tivano Code is still on the last turn.");
        entry.current = turn;
        callbacks.onModelReport?.(tivanoCodeFullModelId(resolved.endpoint.id, resolved.model.id), ctx.effort ?? resolved.model.defaultEffort ?? null);
        // Every live turn refreshes the mutable gate before prompting; the runtime
        // treats set_gate as session state and open_session only supplies its initial value.
        const gateResponse = await entry.channel.request({ type: "set_gate", gate: {
          runtimeMode: ctx.runtimeMode ?? "supervised", interactionMode: ctx.interactionMode ?? "build",
          finalReport: false, systemPrompt: ctx.appendSystemPrompt?.trim() ?? "",
        } }, 30_000);
        if (gateResponse.success !== true) throw new Error(str(gateResponse.error) ?? "Tivano Code could not update the session gate.");
        if (turn.cancelled || turn.terminal) {
          entry.channel.send({ type: "abort", id: `abort-${randomUUID()}` });
          this.finish(turn, "interrupted");
          return;
        }
        const modelKey = tivanoCodeFullModelId(resolved.endpoint.id, resolved.model.id);
        const effort = ctx.effort ?? resolved.model.defaultEffort ?? null;
        if (entry.modelKey !== modelKey) {
          const modelResponse = await entry.channel.request({ type: "set_model", model: modelConfig(resolved.endpoint, resolved.model, entry.sessionID), apiKey: resolved.key, thinkingLevel: endpointThinkingLevel(resolved.model, effort ?? undefined) }, 30_000);
          if (modelResponse.success !== true) throw new Error(str(modelResponse.error) ?? "Tivano Code could not switch the model.");
          entry.modelKey = modelKey;
          entry.effort = effort;
        } else if ((entry.effort ?? null) !== effort) {
          const level = endpointThinkingLevel(resolved.model, effort ?? undefined);
          if (level) {
            const levelResponse = await entry.channel.request({ type: "set_thinking_level", level }, 30_000);
            if (levelResponse.success !== true) throw new Error(str(levelResponse.error) ?? "Tivano Code could not switch the thinking level.");
          }
          entry.effort = effort;
        }
        if (turn.cancelled || turn.terminal) {
          entry.channel.send({ type: "abort", id: `abort-${randomUUID()}` });
          this.finish(turn, "interrupted");
          return;
        }
        const images = ctx.images?.slice(0, resolved.model.supportsVision ? 8 : 0).map((image) => ({ type: "image" as const, mimeType: image.mimeType, data: readFileSync(image.path).toString("base64") }));
        const response = await entry.channel.request({ type: "prompt", message: ctx.prompt, ...(images?.length ? { images } : {}) }, 30_000);
        if (response.success !== true) throw new Error(str(response.error) ?? "Tivano Code could not start the turn.");
        turn.prompted = true;
      } catch (error) {
        this.finish(turn, turn.cancelled ? "interrupted" : "failed", (error as Error).message);
      } finally {
        if (entry?.current === turn && turn.terminal) delete entry.current;
      }
    })());
    return {
      cancel: () => {
        if (turn.terminal) return;
        turn.cancelled = true;
        entry?.channel.send({ type: "abort", id: `abort-${randomUUID()}` });
        if (!turn.prompted) this.finish(turn, "interrupted");
      },
      resume: (approved, optionId, providerKey) => {
        if (!providerKey || !entry) return;
        const value = approved ? (optionId ?? "Allow") : "Deny";
        if (approved && value === "Allow for session") {
          entry.sessionGrants ??= new Set<string>();
          entry.sessionGrants.add(turn.activeGrantScopes?.get(providerKey) ?? "tool");
        }
        entry.channel.send({ type: "extension_ui_response", id: providerKey, value });
        callbacks.onApprovalAnswerWritten?.(providerKey);
      },
      decline: (optionId, providerKey) => {
        if (!providerKey || !entry) return;
        entry.channel.send({ type: "extension_ui_response", id: providerKey, value: optionId || "Deny" });
        callbacks.onApprovalAnswerWritten?.(providerKey);
      },
      answer: (providerKey, answers, written = {}) => {
        if (!entry) return;
        const hasSelection = Object.values(answers).some((items) => items.length > 0);
        const hasWritten = Object.values(written).some((text) => text.trim().length > 0);
        const queued = entry.channel.send(!hasSelection && !hasWritten
          ? { type: "extension_ui_response", id: providerKey, cancelled: true }
          : { type: "extension_ui_response", id: providerKey, answers, written });
        if (queued) callbacks.onQuestionAnswered?.(providerKey);
      },
    };
  }

  async generateTitle(message: string, options?: TextGenerationOptions): Promise<string | null> {
    const prompt = options?.refresh
      ? buildRefreshedTitlePrompt(options.refresh.currentTitle, options.refresh.context)
      : buildThreadTitlePrompt(message);
    const raw = await this.generatePlainText(prompt, options);
    if (!raw) return null;
    return options?.refresh ? extractRefreshedTitle(options.refresh.currentTitle, raw) : extractTitle(raw);
  }

  async generateCommitMessage(summary: string, patch: string, instructions: string, options?: TextGenerationOptions): Promise<string | null> {
    const raw = await this.generatePlainText(buildCommitMessagePrompt(summary, patch, instructions), options);
    const cleaned = raw?.replace(/```/g, "").trim();
    return cleaned || null;
  }

  private async generatePlainText(prompt: string, options?: TextGenerationOptions): Promise<string | null> {
    const resolved = this.resolveModel(options?.model);
    if (!resolved) return null;
    let text = "";
    try {
      for await (const event of streamTivanoCode({
        endpoint: resolved.endpoint,
        apiKey: resolved.key ?? "",
        model: resolved.model,
        systemPrompt: "You are Tivano Code. Answer only the requested text.",
        messages: [{ id: randomUUID(), role: "user", content: prompt }],
        tools: [],
        ...(options?.effort ? { effort: options.effort } : {}),
      }, (this.options.fetchImpl ?? fetch) as TivanoCodeFetch)) {
        if (event.type === "text") text += event.delta;
      }
    } catch {
      return null;
    }
    return text.trim() || null;
  }

  async compact(localThreadId: string): Promise<void> {
    const entry = this.sessions.get(localThreadId);
    if (!entry) throw new Error("Nothing to compact yet.");
    const response = await entry.channel.request({ type: "compact" }, 120_000);
    if (response.success !== true) throw new Error(str(response.error) ?? "Tivano Code could not compact the conversation.");
  }

  private async branchMessages(entry: SessionEntry): Promise<{ entryId: string; text: string }[]> {
    const response = await entry.channel.request({ type: "get_branch_messages" }, 30_000);
    if (response.success !== true) throw new Error(str(response.error) ?? "Tivano Code could not inspect the conversation branch.");
    return arr(obj(response.data)?.messages).flatMap((row) => {
      const item = obj(row);
      const entryId = str(item?.entryId);
      return entryId ? [{ entryId, text: str(item?.text) ?? "" }] : [];
    });
  }

  private async rollbackEntry(
    localThreadId: string,
    opts: {
      workspace?: { projectId: string; directory: string };
      runtimeMode?: import("../shared/types").RuntimeMode;
      model?: string;
      hydraPolicy?: string;
    },
  ): Promise<{ entry: SessionEntry; opened: boolean; fresh: boolean; workspaceDirectory?: string }> {
    const live = this.sessions.get(localThreadId);
    if (live && !live.channel.isClosed) return { entry: live, opened: false, fresh: false };
    if (!opts.workspace) throw new Error("WORKSPACE_NOT_CONFIGURED: Tivano Code requires an authorized workspace");
    const resolved = this.resolveModel(opts.model);
    if (!resolved) throw new Error("No API key is configured. Add one in Settings › Provider management › Tivano Code.");
    const persisted = this.options.lookupBinding?.(localThreadId);
    const fresh = !(persisted?.providerId === "tivanoCode" && persisted.codexThreadId.startsWith("pi-"));
    const ctx: TurnContext = {
      prompt: "", threadId: localThreadId, turnId: `rollback-${randomUUID()}`, providerId: "tivanoCode",
      workspace: opts.workspace,
      ...(opts.runtimeMode ? { runtimeMode: opts.runtimeMode } : {}),
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.hydraPolicy ? { hydraPolicy: opts.hydraPolicy } : {}),
    };
    const entry = await this.entryFor(ctx, resolved, { bind: false });
    return { entry, opened: true, fresh, workspaceDirectory: opts.workspace.directory };
  }

  private async finishBranch(
    localThreadId: string,
    prepared: { entry: SessionEntry; opened: boolean; fresh: boolean; workspaceDirectory?: string },
    targetEntryID: string,
    removesFirstPrompt: boolean,
  ): Promise<string | null> {
    const entry = prepared.entry;
    const response = await entry.channel.request({ type: "branch", entryId: targetEntryID }, 30_000);
    if (response.success !== true || obj(response.data)?.cancelled === true) {
      throw new Error(str(response.error) ?? "Tivano Code could not rewind the conversation.");
    }
    if (removesFirstPrompt) {
      this.closeSession(localThreadId, entry, true);
      return null;
    }
    this.closeSession(localThreadId, entry, false);
    if (prepared.fresh && prepared.workspaceDirectory) await this.bindSession(localThreadId, entry.sessionID, prepared.workspaceDirectory);
    return entry.sessionID;
  }

  private legacyRollbackInput(localThreadId: string, targetTurnId: string): { prompts: string[]; keptCount: number } | null {
    const users = this.legacyTranscriptMessages(localThreadId).filter((row) => row.role === "user");
    const index = users.findIndex((row) => row.id === targetTurnId);
    if (index < 0) return null;
    return { prompts: users.slice(index).map((row) => row.text), keptCount: index };
  }

  async rollback(
    localThreadId: string,
    targetTurnId: string,
    opts: {
      workspace?: { projectId: string; directory: string };
      runtimeMode?: import("../shared/types").RuntimeMode;
      model?: string;
      hydraPolicy?: string;
    } = {},
  ): Promise<string | null> {
    const legacyTarget = this.legacyRollbackInput(localThreadId, targetTurnId);
    if (legacyTarget?.keptCount === 0) {
      this.deleteSessionData(localThreadId);
      return null;
    }
    const prepared = await this.rollbackEntry(localThreadId, opts);
    try {
      const rows = await this.branchMessages(prepared.entry);
      const directIndex = rows.findIndex((row) => row.entryId === targetTurnId);
      if (directIndex >= 0) return await this.finishBranch(localThreadId, prepared, targetTurnId, directIndex === 0);
      if (!legacyTarget) throw new Error("The selected message has no Tivano Code turn ID, so its history cannot be safely reverted.");
      return await this.rollbackRemovingPrepared(prepared, localThreadId, legacyTarget.prompts, legacyTarget.keptCount);
    } catch (error) {
      if (prepared.opened && this.sessions.get(localThreadId) === prepared.entry) this.closeSession(localThreadId, prepared.entry, false);
      throw error;
    }
  }

  private async rollbackRemovingPrepared(
    prepared: { entry: SessionEntry; opened: boolean; fresh: boolean; workspaceDirectory?: string },
    localThreadId: string,
    promptsInput: string[],
    keptCount = 0,
    beforeEntryID?: string,
  ): Promise<string | null> {
    const entry = prepared.entry;
    if (entry.current && !entry.current.terminal) throw new Error("Tivano Code cannot rewind while busy or without a removed prompt.");
    const prompts = promptsInput.map((prompt) => prompt.trim());
    if (prompts.length === 0) throw new Error("Tivano Code cannot rewind while busy or without a removed prompt.");
    const messages = await this.branchMessages(entry);
    const minStart = Math.max(0, keptCount);
    let maxStartExclusive = messages.length;
    const boundID = beforeEntryID?.trim();
    if (boundID) {
      const bound = messages.findIndex((row) => row.entryId === boundID);
      if (bound < 0 || bound <= minStart) throw new Error("Tivano Code has no message matching the one to rewind to. The conversation was kept.");
      maxStartExclusive = bound;
    }
    const expected = messages.length - prompts.length;
    if (expected < minStart || messages.length <= minStart) {
      throw new Error("Tivano Code holds fewer messages than the conversation shows, so the point to rewind to is unclear. The conversation was kept.");
    }
    const promptMatchRank = (message: string, prompt: string): number | null => {
      if (!prompt) return 0;
      const trimmedMessage = message.trim();
      if (trimmedMessage === prompt || trimmedMessage.includes(prompt)) return 2;
      const probe = prompt.slice(0, 40);
      if (prompt.length > 40 && trimmedMessage.includes(probe)) return 1;
      return null;
    };
    const evaluateCandidate = (start: number): { fullSuffix: boolean; score: number; distance: number } | null => {
      if (start < minStart || start >= maxStartExclusive || start >= messages.length || Math.abs(start - expected) > 3) return null;
      const firstRank = promptMatchRank(messages[start]!.text, prompts[0]!);
      if (firstRank === null) return null;
      let totalScore = firstRank;
      let fullSuffix = start + prompts.length <= messages.length;
      if (fullSuffix) {
        for (let offset = 1; offset < prompts.length; offset += 1) {
          const rank = promptMatchRank(messages[start + offset]!.text, prompts[offset]!);
          if (rank === null) { fullSuffix = false; break; }
          totalScore += rank;
        }
      }
      if (!fullSuffix && prompts.length > 1) {
        let searchFrom = start + 1;
        for (let offset = 1; offset < prompts.length; offset += 1) {
          const nextPrompt = prompts[offset]!;
          if (!nextPrompt) continue;
          let matched = -1;
          for (let index = searchFrom; index < messages.length; index += 1) {
            const rank = promptMatchRank(messages[index]!.text, nextPrompt);
            if (rank !== null) { matched = index; totalScore += rank; break; }
          }
          if (matched >= 0) searchFrom = matched + 1;
          else if (start + offset < messages.length) return null;
        }
      }
      return { fullSuffix, score: totalScore, distance: Math.abs(start - expected) };
    };
    const candidates = messages.flatMap((_, index) => {
      const evaluation = evaluateCandidate(index);
      return evaluation ? [{ index, ...evaluation }] : [];
    }).sort((lhs, rhs) => {
      if (lhs.fullSuffix !== rhs.fullSuffix) return lhs.fullSuffix ? -1 : 1;
      if (lhs.score !== rhs.score) return rhs.score - lhs.score;
      return lhs.distance - rhs.distance;
    });
    const best = candidates[0];
    const tied = candidates[1] && best && candidates[1].fullSuffix === best.fullSuffix && candidates[1].score === best.score && candidates[1].distance === best.distance;
    if (!best || tied) throw new Error("Tivano Code has no message matching the one to rewind to. The conversation was kept.");
    return this.finishBranch(localThreadId, prepared, messages[best.index]!.entryId, best.index === 0);
  }

  async rollbackRemoving(
    localThreadId: string,
    prompts: string[],
    keptCount: number,
    beforeEntryID: string | undefined,
    opts: {
      workspace?: { projectId: string; directory: string };
      runtimeMode?: import("../shared/types").RuntimeMode;
      model?: string;
      hydraPolicy?: string;
    } = {},
  ): Promise<string | null> {
    const prepared = await this.rollbackEntry(localThreadId, opts);
    try {
      return await this.rollbackRemovingPrepared(prepared, localThreadId, prompts, keptCount, beforeEntryID);
    } catch (error) {
      if (prepared.opened && this.sessions.get(localThreadId) === prepared.entry) this.closeSession(localThreadId, prepared.entry, false);
      throw error;
    }
  }
}
