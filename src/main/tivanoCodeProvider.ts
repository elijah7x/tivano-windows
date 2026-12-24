// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-59: Tivano Code provider on the shared Pi runtime, translated from
// Tivano for macOS v3.5.1 (3a5aed4f306ca57c5dbfa5cc364acc53d78a9e7b):
//   Tivano/Services/Providers/TivanoCode/TivanoCodeSession.swift
//   Tivano/Services/Providers/TivanoCode/TivanoCodePiModels.swift
// The agent loop, tools, compaction, retry and provider wire behavior live in
// runtime/tivano-code; this adapter owns endpoints, sessions and UI events.

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CodexModelOption, ProviderThreadBinding } from "../shared/types";
import { splitTivanoCodeModelId, tivanoCodeFullModelId, type TivanoCodeEndpoint, type TivanoCodeModelSpec } from "../shared/tivanoCode";
import type { AdapterDisposeResult, ProviderAdapter, ProviderCallbacks, ProviderDescriptor, ProviderTurnHandle, TurnContext } from "./provider";
import { fallbackTivanoCodeModel } from "./tivanoCodeCatalog";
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

function thinkingMap(model: TivanoCodeModelSpec): Partial<Record<ThinkingLevel, string | null>> | undefined {
  const efforts = new Set(model.reasoningEfforts ?? []);
  if (efforts.size === 0) return undefined;
  const map: Partial<Record<ThinkingLevel, string | null>> = {};
  for (const level of PI_LEVELS) {
    if (efforts.has(level)) map[level] = level;
    else if (level === "xhigh" && efforts.has("max")) map[level] = null;
    else if (level === "minimal" && efforts.has("low")) map[level] = "low";
    else map[level] = null;
  }
  return map;
}

function modelConfig(endpoint: TivanoCodeEndpoint, model: TivanoCodeModelSpec): ModelConfig {
  const api = endpoint.wireProtocol === "anthropic-messages" ? "anthropic-messages" : endpoint.wireProtocol === "openai-responses" ? "openai-responses" : "openai-completions";
  const headers: Record<string, string> = { "User-Agent": "Tivano/3.5.1 Windows", ...(endpoint.extraHeaders ?? {}) };
  if ((endpoint.presetKind === "opencodeGo" || endpoint.presetKind === "opencodeZen") && !Object.keys(headers).some((k) => k.toLowerCase() === "x-opencode-session")) headers["x-opencode-session"] = randomUUID();
  const bare = model.id.toLowerCase();
  const routesClaude = (endpoint.presetKind === "opencodeGo" || endpoint.presetKind === "opencodeZen" || endpoint.presetKind === "commandCode") && bare.includes("claude");
  const routedApi = routesClaude ? "anthropic-messages" : api;
  return {
    provider: `tivano-${endpoint.id}`,
    api: routedApi,
    baseUrl: endpoint.baseURL,
    headers,
    authHeader: endpoint.auth.kind !== "none",
    omitMaxTokens: endpoint.presetKind === "openrouter" ? true : null,
    wire: {
      ...(routedApi === "anthropic-messages" && endpoint.auth.kind !== "none" ? { bearerOnly: endpoint.presetKind === "opencodeGo" || endpoint.presetKind === "opencodeZen" || endpoint.presetKind === "commandCode" } : {}),
      ...(endpoint.presetKind === "anthropic" || endpoint.presetKind === "kimiCode" || endpoint.presetKind === "minimax" ? { stripMessageExtras: true } : {}),
    },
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
  if (!selected) return null;
  return PI_LEVELS.includes(selected as ThinkingLevel) ? selected as ThinkingLevel : "medium";
}

function sessionFileFor(dir: string, sessionID: string): string {
  return join(dir, `${sessionID.replace(/[^a-z0-9-]/giu, "").slice(0, 120)}.jsonl`);
}

interface SessionEntry {
  sessionID: string;
  channel: TivanoCodeRuntimeChannel;
  detach: () => void;
  current?: ActiveTurn;
  opening?: Promise<void>;
}

interface ActiveTurn {
  cancelled: boolean;
  terminal: boolean;
  ctx: TurnContext;
  cb: ProviderCallbacks;
  seq: number;
  reasoning: Map<string, string>;
  tools: Map<string, { kind: "command" | "read" | "search" | "edit" | "mcp" | "web" | "agent" | "other"; title?: string }>;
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

  endSession(localThreadId: string): void {
    const entry = this.sessions.get(localThreadId);
    if (!entry) return;
    if (entry.current) entry.current.cancelled = true;
    entry.channel.send({ type: "abort", id: `abort-${randomUUID()}` });
    entry.channel.close();
    entry.detach();
    this.sessions.delete(localThreadId);
  }

  async dispose(): Promise<AdapterDisposeResult> {
    for (const id of [...this.sessions.keys()]) this.endSession(id);
    this.host.shutdown();
    return { children: [], orphanedPending: 0 };
  }

  private legacySeed(threadId: string): { role: "user" | "assistant"; text: string }[] {
    const file = join(this.options.dataRoot, "tivano-code", "transcripts", `${threadId.replace(/[^a-z0-9-]/giu, "").slice(0, 80) || "thread"}.json`);
    if (!existsSync(file)) return [];
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as { messages?: { role?: unknown; content?: unknown }[] };
      const rows = (raw.messages ?? []).flatMap((m) => {
        const role = m.role === "user" ? "user" as const : m.role === "assistant" ? "assistant" as const : null;
        const text = typeof m.content === "string" ? m.content.trim() : "";
        return role && text ? [{ role, text }] : [];
      });
      const out: { role: "user" | "assistant"; text: string }[] = [];
      let total = 0;
      for (const row of rows.slice(-40)) {
        if (total + row.text.length > 60_000) break;
        total += row.text.length;
        out.push(row);
      }
      return out;
    } catch { return []; }
  }

  private async entryFor(ctx: TurnContext, resolved: { endpoint: TivanoCodeEndpoint; key: string | null; model: TivanoCodeModelSpec }): Promise<SessionEntry> {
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
      model: modelConfig(resolved.endpoint, resolved.model), apiKey: resolved.key,
      thinkingLevel: endpointThinkingLevel(resolved.model, ctx.effort),
      gate: {
        runtimeMode: ctx.runtimeMode ?? "supervised", interactionMode: ctx.interactionMode ?? "build",
        finalReport: false, systemPrompt: ctx.appendSystemPrompt?.trim() ?? "",
      },
      mcpTools: this.options.mcpTools?.() ?? [], hydra: null,
      additionalDirectories: ctx.additionalDirectories ?? [], readOnlyFiles: [], deniesShell: ctx.deniesShell === true,
      seedMessages: resume ? [] : this.legacySeed(ctx.threadId),
    };
    entry.opening = channel.request(open, 30_000).then((response) => {
      if (response.success !== true) throw new Error(str(response.error) ?? "The Tivano Code runtime could not open the session.");
    });
    await entry.opening;
    if (!resume && this.options.bindThread) {
      await this.options.bindThread(ctx.threadId, {
        providerId: "tivanoCode", codexThreadId: sessionID, cwd: ctx.workspace!.directory,
        codexHomeId: "tivano-code-runtime", schemaPin: "tivano-code-runtime/1", cliVersion: "1.10.0", savedAt: Date.now(),
      });
    }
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
      const usage = obj(obj(line.message)?.usage) ?? obj(line.usage);
      const input = num(usage?.inputTokens) ?? num(usage?.input_tokens) ?? num(usage?.totalTokens) ?? num(usage?.total_tokens);
      if (input !== undefined) {
        const total = num(usage?.totalTokens) ?? num(usage?.total_tokens) ?? input;
        turn.cb.onUsage?.({ usedTokens: input, sessionTotalTokens: total });
      }
      return;
    }
    if (type === "tool_execution_start") {
      const id = str(line.toolCallId) ?? str(line.id) ?? randomUUID();
      const name = str(line.toolName) ?? str(line.name) ?? "tool";
      const input = obj(line.input) ?? {};
      const path = str(input.path) ?? str(input.filePath) ?? str(input.command) ?? str(input.pattern) ?? name;
      if (name !== "todo" && name !== "ask_user") {
        const kind = this.toolKind(name);
        turn.tools.set(id, { kind, title: bounded(path, 240) });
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
      if (!meta) return;
      const result = obj(line.result);
      const isError = line.isError === true || result?.isError === true;
      const text = this.contentText(line.result) || this.contentText(line.output) || str(line.error) || "";
      turn.cb.onToolActivity?.({ itemId: id, kind: meta.kind, ...(meta.title ? { title: meta.title } : {}), status: isError ? "failed" : "completed", ...(text ? { detail: bounded(text) } : {}) });
      const details = obj(line.details) ?? obj(result?.details);
      const patch = str(details?.patch) ?? str(details?.diff);
      if (patch) {
        const paths = [...patch.matchAll(/^--- a\/(.+)$/gm)].map((m) => m[1]).filter((v): v is string => typeof v === "string");
        if (paths.length) {
          turn.cb.onFileChanges?.(paths);
          turn.cb.onToolActivity?.({ itemId: id, kind: meta.kind, ...(meta.title ? { title: meta.title } : {}), status: isError ? "failed" : "completed", paths });
        }
      }
      turn.tools.delete(id);
      return;
    }
    if (type === "compaction_start") { turn.cb.onNotice?.("Compacting the conversation…", "info"); return; }
    if (type === "compaction_end") { turn.cb.onNotice?.("Conversation compacted", "info"); return; }
    if (type === "auto_retry_start") { turn.cb.onNotice?.(bounded(str(line.errorMessage) ?? str(line.error) ?? "Tivano Code is retrying."), "warning"); return; }
    if (type === "agent_end") {
      if (line.willRetry === true) return;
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
    const usage = obj(line.usage);
    const input = num(usage?.inputTokens) ?? num(usage?.input_tokens);
    if (input !== undefined) turn.cb.onUsage?.({ usedTokens: input });
  }

  private handleUIRequest(entry: SessionEntry, turn: ActiveTurn, line: Json): void {
    const id = str(line.id); if (!id) return;
    const method = str(line.method) ?? "";
    if (method === "ask_user") {
      const questions = arr(line.questions).map((q, index) => {
        const row = obj(q) ?? {};
        return {
          id: str(row.id) ?? `q${index + 1}`, header: str(row.header) ?? "Question", prompt: str(row.prompt) ?? "",
          choices: arr(row.choices).map((choice) => ({ id: str(obj(choice)?.label) ?? "", label: str(obj(choice)?.label) ?? "", description: str(obj(choice)?.detail) ?? "" })).filter((o) => o.id),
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
    if (title.startsWith(prefix)) {
      try {
        const payload = JSON.parse(title.slice(prefix.length)) as Json;
        title = str(payload.title) ?? str(payload.toolName) ?? str(payload.kind) ?? "Allow this action?";
        detail = bounded(JSON.stringify(payload.input ?? payload), 4000);
      } catch { /* keep title */ }
    }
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
    const resolved = this.resolveModel(ctx.model);
    if (!resolved) throw new Error("No API key is configured. Add one in Settings › Provider management › Tivano Code.");
    const turn: ActiveTurn = { cancelled: false, terminal: false, ctx, cb: callbacks, seq: 0, reasoning: new Map(), tools: new Map() };
    let entry: SessionEntry | undefined;
    queueMicrotask(() => void (async () => {
      try {
        entry = await this.entryFor(ctx, resolved);
        entry.current = turn;
        callbacks.onModelReport?.(tivanoCodeFullModelId(resolved.endpoint.id, resolved.model.id), ctx.effort ?? resolved.model.defaultEffort ?? null);
        const images = ctx.images?.slice(0, resolved.model.supportsVision ? 8 : 0).map((image) => ({ type: "image" as const, mimeType: image.mimeType, data: readFileSync(image.path).toString("base64") }));
        const response = await entry.channel.request({ type: "prompt", message: ctx.prompt, ...(images?.length ? { images } : {}) }, 30_000);
        if (response.success !== true) throw new Error(str(response.error) ?? "Tivano Code could not start the turn.");
      } catch (error) {
        this.finish(turn, turn.cancelled ? "interrupted" : "failed", (error as Error).message);
      } finally {
        if (entry?.current === turn && turn.terminal) delete entry.current;
      }
    })());
    return {
      cancel: () => {
        turn.cancelled = true;
        entry?.channel.send({ type: "abort", id: `abort-${randomUUID()}` });
      },
      resume: (approved, optionId, providerKey) => {
        if (!providerKey || !entry) return;
        const value = approved ? (optionId ?? "Allow") : "Deny";
        entry.channel.send({ type: "extension_ui_response", id: providerKey, value });
        callbacks.onApprovalAnswerWritten?.(providerKey);
      },
      decline: (optionId, providerKey) => {
        if (!providerKey || !entry) return;
        entry.channel.send({ type: "extension_ui_response", id: providerKey, value: optionId || "Deny" });
        callbacks.onApprovalAnswerWritten?.(providerKey);
      },
      answer: (providerKey, answers) => {
        if (!entry) return;
        entry.channel.send({ type: "extension_ui_response", id: providerKey, answers, written: {} });
        callbacks.onQuestionAnswered?.(providerKey);
      },
    };
  }

  async compact(localThreadId: string): Promise<void> {
    const entry = this.sessions.get(localThreadId);
    if (!entry) throw new Error("Nothing to compact yet.");
    const response = await entry.channel.request({ type: "compact" }, 120_000);
    if (response.success !== true) throw new Error(str(response.error) ?? "Tivano Code could not compact the conversation.");
  }

  async rollback(localThreadId: string, targetTurnId: string): Promise<string | null> {
    const entry = this.sessions.get(localThreadId);
    if (!entry) throw new Error("The selected message has no live Tivano Code session, so its history cannot be safely reverted.");
    const response = await entry.channel.request({ type: "branch", entryId: targetTurnId }, 30_000);
    if (response.success !== true) throw new Error(str(response.error) ?? "Tivano Code could not rewind the conversation.");
    return localThreadId;
  }
}
