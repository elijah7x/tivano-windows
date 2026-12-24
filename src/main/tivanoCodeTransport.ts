// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-89: OpenAI Chat, OpenAI Responses and Anthropic Messages wire transports.
// Ported from Tivano for macOS v3.4.0
// (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Services/Providers/TivanoCode/WireTransport.swift
//   Tivano/Services/Providers/TivanoCode/OpenAIChatTransport.swift
//   Tivano/Services/Providers/TivanoCode/OpenAIResponsesTransport.swift
//   Tivano/Services/Providers/TivanoCode/AnthropicMessagesTransport.swift
//   Tivano/Services/Providers/TivanoCode/MessageTransformer.swift
// Network access remains in main; tests inject fake transports/fetchers and
// never contact real providers. OpenCode Claude auth routing follows
// TivanoCodePiModels.swift @ v3.5.1.

import type { TivanoCodeEndpoint, TivanoCodeModelSpec } from "../shared/tivanoCode";

export interface AgentToolCall {
  id: string;
  name: string;
  argumentsJSON: string;
}

export interface AgentToolResult {
  callID: string;
  name: string;
  output: string;
  isError?: boolean;
}

export interface AgentMessage {
  id: string;
  role: "user" | "assistant" | "tool";
  content: string;
  thinking?: string;
  /** Anthropic signature or OpenAI Responses encrypted reasoning payload used
   *  only when replaying to the same wire family. */
  thinkingSignature?: string;
  thinkingRedactedData?: string;
  toolCalls?: AgentToolCall[];
  toolResults?: AgentToolResult[];
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
}

export interface WireToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface WireRequest {
  endpoint: TivanoCodeEndpoint;
  apiKey: string;
  model: TivanoCodeModelSpec;
  systemPrompt: string;
  messages: AgentMessage[];
  tools: WireToolDefinition[];
  effort?: string;
  signal?: AbortSignal;
}

export type WireStreamEvent =
  | { type: "text"; delta: string }
  | { type: "thinking"; delta: string }
  | { type: "thinkingSignature"; signature: string }
  | { type: "redactedThinking"; data: string }
  | { type: "toolCall"; call: AgentToolCall }
  | { type: "usage"; usage: { inputTokens?: number; outputTokens?: number; totalTokens?: number } }
  | { type: "completed"; stopReason?: string };

export class TivanoCodeWireError extends Error {
  constructor(
    readonly kind: "auth" | "rate-limited" | "overloaded" | "context-length" | "http" | "transport",
    message: string,
    readonly statusCode?: number,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "TivanoCodeWireError";
  }
}

export interface TivanoCodeFetchResponse {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  body?: { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }> } } | null;
  text(): Promise<string>;
}

export type TivanoCodeFetch = (url: string, init: {
  method: string;
  headers: Record<string, string>;
  body: string;
  signal?: AbortSignal;
}) => Promise<TivanoCodeFetchResponse>;

function urlJoin(baseURL: string, suffix: string, terminal?: string): string {
  const normalized = baseURL.trim().replace(/\/+$/u, "");
  if (terminal && normalized.endsWith(terminal)) return normalized;
  return normalized + suffix;
}

function openAIChatURL(baseURL: string): string {
  return urlJoin(baseURL, "/chat/completions", "/chat/completions");
}
function openAIResponsesURL(baseURL: string): string {
  return urlJoin(baseURL, "/responses", "/responses");
}
function anthropicMessagesURL(baseURL: string): string {
  const normalized = baseURL.trim().replace(/\/+$/u, "");
  if (normalized.endsWith("/v1/messages")) return normalized;
  return normalized.endsWith("/v1") ? `${normalized}/messages` : `${normalized}/v1/messages`;
}

type MaxTokensField = "maxTokens" | "maxCompletionTokens" | "omit";
type ThinkingFormat = "none" | "openAIReasoningEffort" | "openRouterReasoning" | "deepseek" | "zai" | "anthropic";
type ReasoningReplay = "none" | "reasoningContent" | "reasoning" | "anthropicSignature" | "openAIEncrypted";

interface WireCompat {
  maxTokensField: MaxTokensField;
  systemRole: "system" | "developer";
  supportsStreamUsage: boolean;
  thinkingFormat: ThinkingFormat;
  reasoningReplay: ReasoningReplay;
  supportsToolStream: boolean;
  supportsPromptCache: boolean;
  requiresStrictToolOrdering: boolean;
  supportsParallelToolCalls: boolean;
  useBearerAuth: boolean;
}

function baseCompat(): WireCompat {
  return {
    maxTokensField: "maxTokens",
    systemRole: "system",
    supportsStreamUsage: true,
    thinkingFormat: "openAIReasoningEffort",
    reasoningReplay: "none",
    supportsToolStream: false,
    supportsPromptCache: true,
    requiresStrictToolOrdering: false,
    supportsParallelToolCalls: true,
    useBearerAuth: false,
  };
}

function bareModelID(modelID: string): string {
  const lower = modelID.trim().toLowerCase();
  const slash = lower.lastIndexOf("/");
  return slash >= 0 ? lower.slice(slash + 1) : lower;
}

/** Frozen per-preset WireCompat plus BYOKCatalog.inferredProtocolOverride.
 *  Compat is transport behavior rather than user-editable endpoint state, so
 *  it stays main-owned and derived from the frozen preset/protocol. */
function effectiveWire(
  endpoint: TivanoCodeEndpoint,
  model: TivanoCodeModelSpec,
): { protocol: TivanoCodeEndpoint["wireProtocol"]; compat: WireCompat } {
  const compat = baseCompat();
  const preset = endpoint.presetKind ?? "";
  if (endpoint.wireProtocol === "anthropic-messages") {
    compat.supportsPromptCache = true;
    compat.thinkingFormat = "anthropic";
    compat.reasoningReplay = "anthropicSignature";
  } else if (endpoint.wireProtocol === "openai-responses") {
    compat.thinkingFormat = "openAIReasoningEffort";
    compat.reasoningReplay = "openAIEncrypted";
  }

  switch (preset) {
    case "deepseek":
      compat.thinkingFormat = "deepseek";
      compat.reasoningReplay = "reasoningContent";
      break;
    case "meta":
    case "xai":
      compat.thinkingFormat = "openAIReasoningEffort";
      compat.reasoningReplay = "openAIEncrypted";
      break;
    case "zai":
    case "zaiStandard":
      compat.thinkingFormat = "zai";
      compat.reasoningReplay = "reasoningContent";
      compat.supportsToolStream = true;
      break;
    case "anthropic":
    case "kimiCode":
    case "minimax":
      compat.supportsPromptCache = true;
      compat.thinkingFormat = "anthropic";
      compat.reasoningReplay = "anthropicSignature";
      break;
    case "openai":
      compat.maxTokensField = "maxCompletionTokens";
      compat.thinkingFormat = "openAIReasoningEffort";
      compat.reasoningReplay = "none";
      break;
    case "openrouter":
      compat.thinkingFormat = "openRouterReasoning";
      compat.reasoningReplay = "reasoning";
      break;
    case "ollama":
    case "ollamaCloud":
      compat.thinkingFormat = "openAIReasoningEffort";
      compat.reasoningReplay = "reasoning";
      break;
    case "moonshot":
    case "qwen":
    case "qwenCoding":
    case "opencodeGo":
    case "opencodeZen":
    case "commandCode":
      compat.thinkingFormat = "openAIReasoningEffort";
      compat.reasoningReplay = "reasoningContent";
      break;
    default:
      break;
  }

  const routes = preset === "opencodeGo" || preset === "opencodeZen" || preset === "commandCode";
  if (routes) {
    const base = bareModelID(model.id);
    if (base.includes("claude")) {
      const routed = baseCompat();
      routed.supportsPromptCache = true;
      routed.thinkingFormat = "anthropic";
      routed.reasoningReplay = "anthropicSignature";
      // v3.5.1 TivanoCodePiModels.modelConfig: OpenCode's Anthropic route
      // requires x-api-key; Command Code is the bearer-auth exception.
      routed.useBearerAuth = preset === "commandCode";
      return { protocol: "anthropic-messages", compat: routed };
    }
    if ((preset === "opencodeZen" || preset === "commandCode") && (
      base.startsWith("gpt-5") || base.includes("codex") ||
      base === "o1" || base.startsWith("o1-") ||
      base === "o3" || base.startsWith("o3-") ||
      base === "o4" || base.startsWith("o4-")
    )) {
      const routed = baseCompat();
      routed.maxTokensField = "maxCompletionTokens";
      routed.thinkingFormat = "openAIReasoningEffort";
      routed.reasoningReplay = "openAIEncrypted";
      return { protocol: "openai-responses", compat: routed };
    }
  }
  return { protocol: endpoint.wireProtocol, compat };
}

function validToolID(id: string, protocol: TivanoCodeEndpoint["wireProtocol"]): boolean {
  if (!id) return false;
  if (protocol === "anthropic-messages") return id.length <= 64 && /^[A-Za-z0-9_-]+$/u.test(id);
  return id.length <= 40 && /^[\x21-\x7e]+$/u.test(id);
}

function normalizedToolIDs(
  messages: AgentMessage[],
  protocol: TivanoCodeEndpoint["wireProtocol"],
): AgentMessage[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const message of messages) {
    for (const id of [
      ...(message.toolCalls ?? []).map((call) => call.id),
      ...(message.toolResults ?? []).map((result) => result.callID),
    ]) {
      if (!seen.has(id)) { seen.add(id); ids.push(id); }
    }
  }
  if (ids.every((id) => validToolID(id, protocol))) return messages;

  const maxLength = protocol === "anthropic-messages" ? 64 : 40;
  const fallback = protocol === "anthropic-messages" ? "toolu" : "call";
  const used = new Set<string>();
  const mapping = new Map<string, string>();
  for (const id of ids.filter((row) => validToolID(row, protocol))) {
    mapping.set(id, id);
    used.add(id);
  }
  let counter = 1;
  for (const id of ids) {
    if (mapping.has(id)) continue;
    const ascii = id.replace(/[^A-Za-z0-9_-]/gu, "_").replace(/^_+|_+$/gu, "") || fallback;
    const base = ascii.slice(0, maxLength);
    let candidate = validToolID(base, protocol) && !used.has(base) ? base : "";
    while (!candidate) {
      const suffix = `_${counter++}`;
      const attempt = `${base.slice(0, Math.max(1, maxLength - suffix.length))}${suffix}`;
      if (validToolID(attempt, protocol) && !used.has(attempt)) candidate = attempt;
    }
    mapping.set(id, candidate);
    used.add(candidate);
  }
  return messages.map((message) => ({
    ...message,
    ...(message.toolCalls ? { toolCalls: message.toolCalls.map((call) => ({ ...call, id: mapping.get(call.id) ?? call.id })) } : {}),
    ...(message.toolResults ? { toolResults: message.toolResults.map((result) => ({ ...result, callID: mapping.get(result.callID) ?? result.callID })) } : {}),
  }));
}

/** Frozen MessageTransformer tool-chain repair: interrupted assistant calls
 *  receive synthetic error results and orphan results are dropped before IDs
 *  are normalized for the destination protocol. */
function transformMessagesForWire(
  input: AgentMessage[],
  protocol: TivanoCodeEndpoint["wireProtocol"],
): AgentMessage[] {
  const repaired: AgentMessage[] = [];
  let pending: { id: string; name: string }[] = [];
  const flushPending = () => {
    if (pending.length === 0) return;
    repaired.push({
      id: `interrupted-${repaired.length}`,
      role: "tool",
      content: "",
      toolResults: pending.map((call) => ({
        callID: call.id,
        name: call.name,
        output: "[Interrupted before tool completed]",
        isError: true,
      })),
    });
    pending = [];
  };

  for (const message of input) {
    if (message.role === "tool") {
      if (pending.length === 0) continue;
      const kept = (message.toolResults ?? []).filter((result) => {
        const index = pending.findIndex((call) => call.id === result.callID);
        if (index < 0) return false;
        pending.splice(index, 1);
        return true;
      });
      if (kept.length > 0) repaired.push({ ...message, toolResults: kept });
      continue;
    }
    flushPending();
    repaired.push(message);
    if (message.role === "assistant") {
      pending.push(...(message.toolCalls ?? []).map((call) => ({ id: call.id, name: call.name })));
    }
  }
  flushPending();
  return normalizedToolIDs(repaired, protocol).filter((message) => (
    message.content.length > 0 || (message.thinking?.length ?? 0) > 0 ||
    (message.toolCalls?.length ?? 0) > 0 || (message.toolResults?.length ?? 0) > 0
  ));
}

function openAIMessages(messages: AgentMessage[], compat: WireCompat): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const message of messages) {
    if (message.role === "tool") {
      for (const result of message.toolResults ?? []) {
        out.push({ role: "tool", tool_call_id: result.callID, content: result.output });
      }
      continue;
    }
    if (message.role === "user") {
      out.push({ role: "user", content: message.content });
      continue;
    }
    const row: Record<string, unknown> = { role: "assistant", content: message.content || "" };
    const thinking = message.thinking ?? "";
    if (compat.reasoningReplay === "reasoningContent") row.reasoning_content = thinking;
    if (compat.reasoningReplay === "reasoning" && (thinking || message.toolCalls?.length)) row.reasoning = thinking;
    if (message.toolCalls?.length) {
      row.tool_calls = message.toolCalls.map((call) => ({
        id: call.id,
        type: "function",
        function: { name: call.name, arguments: call.argumentsJSON },
      }));
    }
    out.push(row);
  }
  return out;
}

function openAITools(tools: WireToolDefinition[]): Record<string, unknown>[] {
  return tools.map((tool) => ({
    type: "function",
    function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
  }));
}

function responsesInput(messages: AgentMessage[], compat: WireCompat): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const seenReasoningIDs = new Set<string>();
  const seenMessageIDs = new Set<string>();
  let fallbackMessage = 1;
  for (const message of messages) {
    if (message.role === "tool") {
      for (const result of message.toolResults ?? []) {
        out.push({ type: "function_call_output", call_id: result.callID, output: result.output });
      }
      continue;
    }
    if (message.role === "user") {
      if (message.content) out.push({ type: "message", role: "user", content: [{ type: "input_text", text: message.content }] });
      continue;
    }

    const reasoningItems: Record<string, unknown>[] = [];
    if (compat.reasoningReplay === "openAIEncrypted" && message.thinkingRedactedData) {
      try {
        const parsed = JSON.parse(message.thinkingRedactedData) as Record<string, unknown>;
        const encrypted = typeof parsed.encrypted_content === "string" ? parsed.encrypted_content : "";
        if (parsed.type === "reasoning" && encrypted) {
          const id = typeof parsed.id === "string" ? parsed.id : "";
          if (!id || !seenReasoningIDs.has(id)) {
            if (!Array.isArray(parsed.summary)) parsed.summary = [];
            reasoningItems.push(parsed);
            if (id) seenReasoningIDs.add(id);
          }
        }
      } catch {
        // Opaque replay data that is no longer parseable is simply omitted.
      }
    }

    const followItems: Record<string, unknown>[] = [];
    if (message.content) {
      const compact = message.id.replace(/-/gu, "").toLowerCase().replace(/[^a-z0-9]/gu, "").slice(0, 48);
      let msgID = `msg_${compact || `fallback${fallbackMessage}`}`;
      while (seenMessageIDs.has(msgID)) msgID = `msg_fallback${fallbackMessage++}`;
      seenMessageIDs.add(msgID);
      followItems.push({
        type: "message",
        id: msgID,
        role: "assistant",
        status: "completed",
        ...(message.toolCalls?.length ? { phase: "commentary" } : {}),
        content: [{ type: "output_text", text: message.content, annotations: [] }],
      });
    }
    for (const call of message.toolCalls ?? []) {
      followItems.push({ type: "function_call", call_id: call.id, name: call.name, arguments: call.argumentsJSON });
    }
    if (followItems.length > 0) out.push(...reasoningItems, ...followItems);
  }
  return out;
}

function responsesTools(tools: WireToolDefinition[]): Record<string, unknown>[] {
  return tools.map((tool) => ({
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema,
    strict: false,
  }));
}

type ClaudeGeneration = "adaptive47Plus" | "adaptive46" | "legacyBudget";

function classifyClaudeModel(modelID: string): { generation: ClaudeGeneration; forbidsAssistantPrefill: boolean; offMode: "alwaysOnAdaptiveLow" | "betweenToolsLow" | "disabled" } {
  const lower = modelID.trim().toLowerCase();
  const is47Or5x = lower.includes("4-7") || lower.includes("4.7") ||
    lower.includes("4-8") || lower.includes("4.8") ||
    lower.includes("sonnet-5") || lower.includes("opus-5") || lower.includes("haiku-5") ||
    lower.includes("fable-5") || lower.includes("mythos-5");
  if (is47Or5x) {
    if (lower.includes("opus-5-5") || lower.includes("opus-5.5") || lower.includes("fable-5") || lower.includes("mythos-5"))
      return { generation: "adaptive47Plus", forbidsAssistantPrefill: true, offMode: "alwaysOnAdaptiveLow" };
    if (lower.includes("sonnet-5-5") || lower.includes("sonnet-5.5"))
      return { generation: "adaptive47Plus", forbidsAssistantPrefill: true, offMode: "betweenToolsLow" };
    return { generation: "adaptive47Plus", forbidsAssistantPrefill: true, offMode: "disabled" };
  }
  if (lower.includes("4-6") || lower.includes("4.6"))
    return { generation: "adaptive46", forbidsAssistantPrefill: true, offMode: "disabled" };
  return { generation: "legacyBudget", forbidsAssistantPrefill: false, offMode: "disabled" };
}

function anthropicMessages(messages: AgentMessage[], modelID: string): Record<string, unknown>[] {
  const rows: { role: "user" | "assistant"; content: Record<string, unknown>[] }[] = [];
  const append = (role: "user" | "assistant", blocks: Record<string, unknown>[]) => {
    if (blocks.length === 0) return;
    const last = rows[rows.length - 1];
    if (last?.role === role) {
      last.content.push(...blocks);
      if (role === "user") {
        const toolResults = last.content.filter((block) => block.type === "tool_result");
        const others = last.content.filter((block) => block.type !== "tool_result");
        last.content = [...toolResults, ...others];
      }
    } else {
      rows.push({ role, content: [...blocks] });
    }
  };

  for (const message of messages) {
    if (message.role === "tool") {
      append("user", (message.toolResults ?? []).map((result) => ({
        type: "tool_result",
        tool_use_id: result.callID,
        content: result.output,
        ...(result.isError ? { is_error: true } : {}),
      })));
      continue;
    }
    if (message.role === "user") {
      append("user", message.content ? [{ type: "text", text: message.content }] : []);
      continue;
    }
    const blocks: Record<string, unknown>[] = [];
    if (message.thinkingRedactedData) {
      blocks.push({ type: "redacted_thinking", data: message.thinkingRedactedData });
    } else if (message.thinkingSignature) {
      blocks.push({ type: "thinking", thinking: message.thinking ?? "", signature: message.thinkingSignature });
    } else if (message.thinking) {
      blocks.push({ type: "text", text: `<thinking>\n${message.thinking}\n</thinking>` });
    }
    if (message.content) blocks.push({ type: "text", text: message.content });
    for (const call of message.toolCalls ?? []) {
      let input: unknown = {};
      try { input = JSON.parse(call.argumentsJSON); } catch { input = {}; }
      blocks.push({ type: "tool_use", id: call.id, name: call.name, input });
    }
    append("assistant", blocks);
  }

  if (classifyClaudeModel(modelID).forbidsAssistantPrefill) {
    while (rows[rows.length - 1]?.role === "assistant") rows.pop();
  }
  return rows.map((row) => ({ role: row.role, content: row.content }));
}

function anthropicTools(tools: WireToolDefinition[]): Record<string, unknown>[] {
  return tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.inputSchema }));
}

function extractErrorMessage(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as unknown;
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    for (const row of rows) {
      if (typeof row !== "object" || row === null) continue;
      const rec = row as Record<string, unknown>;
      const err = typeof rec.error === "object" && rec.error !== null ? rec.error as Record<string, unknown> : rec;
      const message = err.message;
      if (typeof message === "string" && message.trim()) return message.trim().slice(0, 800);
    }
  } catch {
    // fall through to bounded raw text
  }
  return raw.trim().replace(/\s+/gu, " ").slice(0, 800) || "The endpoint returned an error.";
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(120_000, seconds * 1000);
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.min(120_000, Math.max(0, at - Date.now())) : undefined;
}

async function throwForStatus(response: TivanoCodeFetchResponse): Promise<void> {
  if (response.ok) return;
  const raw = (await response.text()).slice(0, 16_384);
  const lower = raw.toLowerCase();
  const retryAfter = parseRetryAfter(response.headers.get("retry-after"));
  const message = extractErrorMessage(raw);
  if (response.status === 401 || response.status === 403)
    throw new TivanoCodeWireError("auth", message, response.status, retryAfter);
  if (/context|token|maximum.*length|too long/u.test(lower) && response.status !== 429)
    throw new TivanoCodeWireError("context-length", message, response.status, retryAfter);
  if (response.status === 429)
    throw new TivanoCodeWireError("rate-limited", message, response.status, retryAfter);
  if (response.status === 529 || /overloaded|capacity/u.test(lower))
    throw new TivanoCodeWireError("overloaded", message, response.status, retryAfter);
  throw new TivanoCodeWireError("http", `HTTP ${response.status}: ${message}`, response.status, retryAfter);
}

function streamFailure(json: Record<string, unknown>, raw: string): TivanoCodeWireError | null {
  const container = typeof json.error === "object" && json.error !== null ? json.error as Record<string, unknown> : null;
  if (!container && json.type !== "response.failed") return null;
  const err = container ?? json;
  const message = typeof err.message === "string" && err.message.trim() ? err.message.trim() : extractErrorMessage(raw);
  const code = typeof err.code === "number" ? err.code : typeof err.status === "number" ? err.status : undefined;
  const codeText = `${typeof err.code === "string" ? err.code : ""} ${typeof err.type === "string" ? err.type : ""}`.toLowerCase();
  const lower = `${message} ${codeText}`.toLowerCase();
  if (code === 401 || code === 403 || /authentication|invalid_api_key|unauthorized|permission/.test(codeText))
    return new TivanoCodeWireError("auth", message, code === 403 ? 403 : 401);
  if (/context|token|maximum.*length|too long/u.test(lower) && code !== 429)
    return new TivanoCodeWireError("context-length", message, code);
  if (code === 429 || /rate_limit|resource_exhausted/.test(lower))
    return new TivanoCodeWireError("rate-limited", message, code ?? 429);
  if (code === 529 || code === 503 || /overloaded|capacity|unavailable/.test(lower))
    return new TivanoCodeWireError("overloaded", message, code ?? 529);
  return new TivanoCodeWireError("http", message, code ?? 200);
}

async function* sseEvents(response: TivanoCodeFetchResponse): AsyncGenerator<{ event: string; data: string }> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let event = "";
  let dataLines: string[] = [];
  const flush = function* (): Generator<{ event: string; data: string }> {
    if (dataLines.length === 0) { event = ""; return; }
    const data = dataLines.join("\n");
    const ev = event || "message";
    event = "";
    dataLines = [];
    yield { event: ev, data };
  };
  for (;;) {
    let chunk: { done: boolean; value?: Uint8Array };
    try {
      chunk = await reader.read();
    } catch (error) {
      throw new TivanoCodeWireError("transport", (error as Error)?.message ?? String(error));
    }
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    buffer = buffer.replace(/\r\n/gu, "\n");
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (Buffer.byteLength(line, "utf8") > 16 * 1024 * 1024) throw new TivanoCodeWireError("http", "The server sent a stream line larger than 16 MB.", 200);
      if (line === "") {
        for (const item of flush()) yield item;
      } else if (line.startsWith("event:")) {
        event = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).replace(/^ /u, ""));
      }
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) {
    const line = buffer.trim();
    if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /u, ""));
  }
  for (const item of flush()) yield item;
}

function requiresMaxCompletionTokens(modelID: string): boolean {
  const bare = bareModelID(modelID);
  return bare.startsWith("o1") || bare.startsWith("o3") || bare.startsWith("o4") || bare.startsWith("gpt-5") || bare.startsWith("gpt-6");
}

function isOpenAIModelID(modelID: string): boolean {
  const bare = bareModelID(modelID);
  return bare.startsWith("gpt-") || bare.startsWith("o1") || bare.startsWith("o3") || bare.startsWith("o4") || bare.startsWith("codex-");
}

function openAINoneEffortSupported(modelID: string): boolean {
  const bare = bareModelID(modelID);
  return bare.startsWith("gpt-5.2") || bare.startsWith("gpt-5.4") || bare.startsWith("gpt-6-sol") || bare.startsWith("gpt-6-luna") || bare.startsWith("gpt-6.1-terra");
}

function openAIReasoningEffort(effort?: string): string | null {
  if (!effort) return null;
  if (["minimal", "low", "medium", "high", "xhigh", "max"].includes(effort)) return effort;
  if (effort === "extra-high") return "xhigh";
  return null;
}

function applyOpenAIThinking(payload: Record<string, unknown>, model: TivanoCodeModelSpec, compat: WireCompat, effort?: string): void {
  const normalized = effort?.trim().toLowerCase();
  const isExplicitOff = normalized === "off" || normalized === "none";
  const bare = bareModelID(model.id);
  if (compat.thinkingFormat === "none" || compat.thinkingFormat === "anthropic") return;
  if (compat.thinkingFormat === "openAIReasoningEffort") {
    if (normalized === "none" && (model.reasoningEfforts ?? []).includes("none") && (!isOpenAIModelID(model.id) || openAINoneEffortSupported(model.id))) {
      payload.reasoning_effort = "none";
      return;
    }
    if (isExplicitOff) return;
    let mapped = openAIReasoningEffort(normalized);
    if (!mapped) return;
    if (mapped === "max" && isOpenAIModelID(model.id) && !bare.startsWith("gpt-6.3-astra")) mapped = "xhigh";
    payload.reasoning_effort = mapped;
    return;
  }
  if (compat.thinkingFormat === "openRouterReasoning") {
    if (isExplicitOff) {
      const mandatory = bare.includes("opus-5-5") || bare.includes("opus-5.5") || bare.includes("fable-5") || bare.includes("mythos-5") ||
        bare.includes("gemini-4") || bare.includes("glm-5.3") || bare.includes("glm-5.4") || bare.includes("gpt-6-astra") ||
        bare.includes("gpt-6.3-astra") || bare.startsWith("o1") || bare.startsWith("o3") || bare.startsWith("o4") ||
        bare.startsWith("gpt-6.1-sol") || bare.startsWith("gpt-6.2");
      if (!mandatory) payload.reasoning = { effort: "none" };
      return;
    }
    let mapped = openAIReasoningEffort(normalized);
    if (!mapped) return;
    if (mapped === "max" && isOpenAIModelID(model.id) && !bare.startsWith("gpt-6.3-astra")) mapped = "xhigh";
    payload.reasoning = { effort: mapped };
    return;
  }
  if (compat.thinkingFormat === "deepseek") {
    if (isExplicitOff) {
      payload.thinking = { type: "disabled" };
      return;
    }
    payload.thinking = { type: "enabled" };
    if (normalized === "minimal" || normalized === "low") payload.reasoning_effort = "low";
    else if (normalized === "medium" || normalized === "high") payload.reasoning_effort = "high";
    else if (normalized === "xhigh" || normalized === "extra-high" || normalized === "max") payload.reasoning_effort = "max";
    return;
  }
  if (compat.thinkingFormat === "zai") {
    if (isExplicitOff) {
      const glm = /^glm-(\d+)(?:\.|-|$)/u.exec(bare);
      if (!glm || Number(glm[1]) < 5) payload.thinking = { type: "disabled" };
      return;
    }
    payload.thinking = { type: "enabled", clear_thinking: false };
    if (normalized === "minimal" || normalized === "low") payload.reasoning_effort = "low";
    else if (normalized === "medium" || normalized === "high") payload.reasoning_effort = "high";
    else if (normalized === "xhigh" || normalized === "extra-high" || normalized === "max") payload.reasoning_effort = "max";
  }
}

function usesAdaptiveAnthropicThinking(modelID: string): boolean {
  let normalized = bareModelID(modelID);
  const claude = normalized.indexOf("claude");
  if (claude < 0) return false;
  normalized = normalized.slice(claude + "claude".length);
  const tokens = normalized.split(/[-_:@]/u).filter(Boolean);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.includes(".")) {
      const [majorText = "", minorText = ""] = token.split(".", 2);
      const major = /^\d{1,2}$/u.test(majorText) ? Number(majorText) : NaN;
      const minor = /^\d{1,2}$/u.test(minorText) ? Number(minorText) : NaN;
      if (Number.isFinite(major) && Number.isFinite(minor)) return major >= 5 || (major === 4 && minor >= 7);
    } else if (/^\d{1,2}$/u.test(token)) {
      const major = Number(token);
      const next = index + 1 < tokens.length && /^\d{1,2}$/u.test(tokens[index + 1]!) ? Number(tokens[index + 1]) : 0;
      return major >= 5 || (major === 4 && next >= 7);
    }
  }
  return false;
}

function adaptiveAnthropicEffort(effort: string): string {
  if (effort === "minimal" || effort === "low") return "low";
  if (effort === "high") return "high";
  if (effort === "xhigh" || effort === "extra-high") return "xhigh";
  if (effort === "max") return "max";
  return "medium";
}

function applyAnthropicThinking(payload: Record<string, unknown>, modelID: string, effort: string | undefined, maxTokens: number): void {
  const raw = effort?.trim().toLowerCase();
  if (!raw) return;
  const isOff = raw === "off" || raw === "none";
  const classified = classifyClaudeModel(modelID);
  const adaptive = usesAdaptiveAnthropicThinking(modelID) || classified.generation === "adaptive47Plus";
  if (adaptive) {
    if (isOff) {
      if (classified.generation === "adaptive47Plus" && classified.offMode !== "disabled") {
        payload.thinking = { type: classified.offMode === "betweenToolsLow" ? "between_tools" : "adaptive" };
        payload.output_config = { effort: "low" };
      }
      return;
    }
    payload.thinking = { type: "adaptive" };
    payload.output_config = { effort: adaptiveAnthropicEffort(raw) };
    return;
  }
  if (isOff || maxTokens <= 1024) return;
  const desired = raw === "minimal" ? 1024 : raw === "low" ? 2048 : raw === "high" ? 16_384 : (raw === "xhigh" || raw === "extra-high" || raw === "max") ? 32_768 : 8192;
  payload.thinking = { type: "enabled", budget_tokens: Math.max(1024, Math.min(desired, maxTokens - 1)) };
}

function headersFor(
  endpoint: TivanoCodeEndpoint,
  apiKey: string,
  protocol: TivanoCodeEndpoint["wireProtocol"],
  compat: WireCompat,
): Record<string, string> {
  const extra = endpoint.extraHeaders ?? {};
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: protocol === "openai-chat" ? "application/json" : "text/event-stream",
    "user-agent": "Tivano-Windows/3.4.0",
    ...extra,
  };
  const key = apiKey.trim();
  const hasAuthorization = Object.keys(extra).some((name) => name.toLowerCase() === "authorization");
  if (protocol === "anthropic-messages") {
    headers["anthropic-version"] = "2023-06-01";
    if (key && !hasAuthorization) {
      if (compat.useBearerAuth) headers.authorization = `Bearer ${key}`;
      else headers["x-api-key"] = key;
    }
  } else if (key && !hasAuthorization) {
    headers.authorization = `Bearer ${key}`;
  }
  return headers;
}

function bodyFor(
  request: WireRequest,
  protocol: TivanoCodeEndpoint["wireProtocol"],
  compat: WireCompat,
): string {
  const effort = (request.effort ?? request.model.defaultEffort)?.trim().toLowerCase();
  const messages = transformMessagesForWire(request.messages, protocol);

  if (protocol === "anthropic-messages") {
    const maxTokens = request.model.maxOutputTokens > 0 ? request.model.maxOutputTokens : 8192;
    const wireMessages = anthropicMessages(messages, request.model.id);
    const ephemeral = { type: "ephemeral" };
    if (compat.supportsPromptCache && wireMessages.length >= 2) {
      for (let messageIndex = wireMessages.length - 2; messageIndex >= 0; messageIndex -= 1) {
        const content = wireMessages[messageIndex]?.content as Record<string, unknown>[] | undefined;
        let blockIndex = -1;
        for (let index = (content?.length ?? 0) - 1; index >= 0; index -= 1) {
          const block = content?.[index];
          if (block && block.type !== "thinking" && block.type !== "redacted_thinking") {
            blockIndex = index;
            break;
          }
        }
        if (content && blockIndex >= 0) {
          content[blockIndex] = { ...content[blockIndex], cache_control: ephemeral };
          break;
        }
      }
    }
    const tools = anthropicTools(request.tools);
    if (compat.supportsPromptCache && tools.length > 0) tools[tools.length - 1] = { ...tools[tools.length - 1], cache_control: ephemeral };
    const payload: Record<string, unknown> = {
      model: request.model.id,
      max_tokens: maxTokens,
      stream: true,
      messages: wireMessages,
      ...(request.systemPrompt.trim()
        ? {
            system: compat.supportsPromptCache
              ? [{ type: "text", text: request.systemPrompt, cache_control: ephemeral }]
              : request.systemPrompt,
          }
        : {}),
      ...(tools.length > 0 ? { tools } : {}),
    };
    if (compat.thinkingFormat === "anthropic") applyAnthropicThinking(payload, request.model.id, effort, maxTokens);
    return JSON.stringify(payload);
  }

  if (protocol === "openai-responses") {
    const input = responsesInput(messages, compat);
    const payload: Record<string, unknown> = {
      model: request.model.id,
      input,
      stream: true,
      store: false,
      ...(request.systemPrompt.trim() ? { instructions: request.systemPrompt } : {}),
    };
    if (compat.reasoningReplay === "openAIEncrypted" || compat.thinkingFormat === "openAIReasoningEffort") {
      payload.include = ["reasoning.encrypted_content"];
    }
    if (compat.thinkingFormat === "openAIReasoningEffort") {
      const reasoning: Record<string, unknown> = { summary: "auto" };
      const isExplicitOff = effort === "off" || effort === "none";
      const sendsExplicitNone = effort === "none" && (request.model.reasoningEfforts ?? []).includes("none") &&
        (!isOpenAIModelID(request.model.id) || openAINoneEffortSupported(request.model.id));
      if (sendsExplicitNone) reasoning.effort = "none";
      else if (effort && !isExplicitOff) {
        let mapped = effort === "extra-high" ? "xhigh" : effort;
        const metaHost = /(^|\.)meta\.ai$/iu.test(new URL(request.endpoint.baseURL).hostname);
        if (mapped === "max" && !metaHost && isOpenAIModelID(request.model.id) && !bareModelID(request.model.id).startsWith("gpt-6.3-astra")) mapped = "xhigh";
        reasoning.effort = mapped;
      }
      payload.reasoning = reasoning;
    }
    if (request.tools.length > 0) {
      payload.tools = responsesTools(request.tools);
      payload.tool_choice = "auto";
      if (!compat.supportsParallelToolCalls) payload.parallel_tool_calls = false;
    }
    if (compat.maxTokensField !== "omit" && request.model.maxOutputTokens > 0) {
      const maxOutput = request.model.maxOutputTokens;
      if (request.model.contextWindow > maxOutput) {
        const payloadBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
        const estimatedInputTokens = Math.ceil(payloadBytes / 4);
        payload.max_output_tokens = Math.max(16, Math.min(maxOutput, request.model.contextWindow - estimatedInputTokens - 256));
      } else {
        payload.max_output_tokens = maxOutput;
      }
    }
    return JSON.stringify(payload);
  }

  const payload: Record<string, unknown> = {
    model: request.model.id,
    messages: [
      ...(request.systemPrompt.trim() ? [{ role: compat.systemRole, content: request.systemPrompt }] : []),
      ...openAIMessages(messages, compat),
    ],
    stream: true,
  };
  if (compat.maxTokensField !== "omit" && request.model.maxOutputTokens > 0) {
    const field = compat.maxTokensField === "maxCompletionTokens" || requiresMaxCompletionTokens(request.model.id)
      ? "max_completion_tokens"
      : "max_tokens";
    payload[field] = request.model.maxOutputTokens;
  }
  if (compat.supportsStreamUsage) payload.stream_options = { include_usage: true };
  applyOpenAIThinking(payload, request.model, compat, effort);
  if (request.tools.length > 0) {
    payload.tools = openAITools(request.tools);
    payload.tool_choice = "auto";
    if (compat.supportsToolStream) payload.tool_stream = true;
    if (!compat.supportsParallelToolCalls) payload.parallel_tool_calls = false;
  }
  return JSON.stringify(payload);
}

/** Stream one request. The parser accepts the standard SSE dialects of all
 *  three frozen protocols and emits provider-neutral events for AgentLoop. */
export async function* streamTivanoCode(
  request: WireRequest,
  fetchImpl: TivanoCodeFetch = fetch as unknown as TivanoCodeFetch,
): AsyncGenerator<WireStreamEvent> {
  const wire = effectiveWire(request.endpoint, request.model);
  const protocol = wire.protocol;
  const compat = wire.compat;
  const url =
    protocol === "anthropic-messages"
      ? anthropicMessagesURL(request.endpoint.baseURL)
      : protocol === "openai-responses"
        ? openAIResponsesURL(request.endpoint.baseURL)
        : openAIChatURL(request.endpoint.baseURL);
  let response: TivanoCodeFetchResponse;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: headersFor(request.endpoint, request.apiKey, protocol, compat),
      body: bodyFor(request, protocol, compat),
      ...(request.signal ? { signal: request.signal } : {}),
    });
  } catch (error) {
    if (request.signal?.aborted) return;
    throw new TivanoCodeWireError("transport", (error as Error)?.message ?? String(error));
  }
  await throwForStatus(response);

  const toolAccumulators = new Map<string, { id: string; name: string; argumentsJSON: string; initialJSON?: string; emitted: boolean }>();
  const ensureTool = (key: string, id: string, name: string) => {
    let row = toolAccumulators.get(key);
    if (!row) {
      row = { id, name, argumentsJSON: "", emitted: false };
      toolAccumulators.set(key, row);
    }
    if (id) row.id = id;
    if (name) row.name = name;
    return row;
  };
  const finishTool = function* (row: { id: string; name: string; argumentsJSON: string; initialJSON?: string; emitted: boolean }): Generator<WireStreamEvent> {
    if (!row.emitted && row.id && row.name) {
      row.emitted = true;
      const argumentsJSON = row.argumentsJSON || row.initialJSON || "{}";
      try {
        const parsed = JSON.parse(argumentsJSON) as unknown;
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not object");
      } catch {
        throw new TivanoCodeWireError("http", `The response stream ended with truncated or invalid tool call arguments for ${row.name}.`, 200);
      }
      yield { type: "toolCall", call: { id: row.id, name: row.name, argumentsJSON } };
    }
  };

  const anthropicTerminal = { stopReason: "", completed: false };
  let sawOpenAIDone = false;
  let sawOpenAICompleted = false;
  let sawResponsesTerminal = false;
  for await (const part of sseEvents(response)) {
    if (request.signal?.aborted) return;
    if (part.data.trim() === "[DONE]") {
      if (protocol === "openai-chat") {
        sawOpenAIDone = true;
        break;
      }
      continue;
    }
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(part.data) as Record<string, unknown>;
    } catch {
      continue;
    }
    const failure = streamFailure(json, part.data);
    if (failure) throw failure;
    if (protocol === "openai-chat") {
      const usage = json.usage as Record<string, unknown> | undefined;
      if (usage) {
        yield { type: "usage", usage: {
          ...(typeof usage.prompt_tokens === "number" ? { inputTokens: usage.prompt_tokens } : {}),
          ...(typeof usage.completion_tokens === "number" ? { outputTokens: usage.completion_tokens } : {}),
          ...(typeof usage.total_tokens === "number" ? { totalTokens: usage.total_tokens } : {}),
        } };
      }
      const choices = Array.isArray(json.choices) ? json.choices as Record<string, unknown>[] : [];
      for (const choice of choices) {
        const delta = (choice.delta ?? choice.message ?? {}) as Record<string, unknown>;
        if (typeof delta.content === "string" && delta.content) yield { type: "text", delta: delta.content };
        const reasoningDelta = typeof delta.reasoning_content === "string" ? delta.reasoning_content : typeof delta.reasoning === "string" ? delta.reasoning : "";
        if (reasoningDelta) yield { type: "thinking", delta: reasoningDelta };
        const toolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls as Record<string, unknown>[] : [];
        for (const [index, raw] of toolCalls.entries()) {
          const fn = typeof raw.function === "object" && raw.function !== null ? raw.function as Record<string, unknown> : {};
          const key = String(typeof raw.index === "number" ? raw.index : index);
          const row = ensureTool(key, typeof raw.id === "string" ? raw.id : "", typeof fn.name === "string" ? fn.name : "");
          if (typeof fn.arguments === "string") row.argumentsJSON += fn.arguments;
        }
        if (typeof choice.finish_reason === "string" && choice.finish_reason) {
          for (const row of toolAccumulators.values()) yield* finishTool(row);
          sawOpenAICompleted = true;
          yield { type: "completed", stopReason: choice.finish_reason };
        }
      }
      continue;
    }
    if (protocol === "openai-responses") {
      const type = typeof json.type === "string" ? json.type : part.event;
      if (type === "response.output_text.delta" || type === "output_text.delta") {
        if (typeof json.delta === "string") yield { type: "text", delta: json.delta };
      } else if (type === "response.reasoning_summary_part.added" || type === "reasoning_summary_part.added") {
        if (typeof json.summary_index === "number" && json.summary_index > 0) yield { type: "thinking", delta: "\n\n" };
      } else if (["response.reasoning_summary_text.delta", "reasoning_summary_text.delta", "response.reasoning_text.delta", "reasoning_text.delta"].includes(type)) {
        if (typeof json.delta === "string") yield { type: "thinking", delta: json.delta };
      } else if (type === "response.output_item.added" || type === "output_item.added") {
        const item = typeof json.item === "object" && json.item !== null ? json.item as Record<string, unknown> : {};
        if (item.type === "function_call") {
          const key = String(item.id ?? item.call_id ?? json.output_index ?? "");
          const row = ensureTool(key, String(item.call_id ?? item.id ?? ""), String(item.name ?? ""));
          if (typeof item.arguments === "string") row.argumentsJSON = item.arguments;
        }
      } else if (type === "response.function_call_arguments.delta" || type === "function_call_arguments.delta") {
        const key = String(json.item_id ?? json.output_index ?? "");
        const row = ensureTool(key, "", "");
        if (typeof json.delta === "string") row.argumentsJSON += json.delta;
      } else if (type === "response.function_call_arguments.done" || type === "function_call_arguments.done") {
        const key = String(json.item_id ?? json.output_index ?? "");
        const row = ensureTool(key, "", typeof json.name === "string" ? json.name : "");
        if (typeof json.arguments === "string") row.argumentsJSON = json.arguments;
      } else if (type === "response.output_item.done" || type === "output_item.done") {
        const item = typeof json.item === "object" && json.item !== null ? json.item as Record<string, unknown> : {};
        if (item.type === "reasoning" && typeof item.encrypted_content === "string" && item.encrypted_content) {
          const replay: Record<string, unknown> = {
            type: "reasoning",
            summary: Array.isArray(item.summary) ? item.summary : [],
            encrypted_content: item.encrypted_content,
            ...(typeof item.id === "string" && item.id ? { id: item.id } : {}),
          };
          yield { type: "redactedThinking", data: JSON.stringify(replay) };
        } else if (item.type === "function_call") {
          const key = String(item.id ?? item.call_id ?? json.output_index ?? "");
          const tracked = toolAccumulators.get(key);
          const id = String(item.call_id ?? tracked?.id ?? item.id ?? "");
          const name = String(item.name ?? tracked?.name ?? "");
          const argumentsJSON = typeof item.arguments === "string" && item.arguments
            ? item.arguments
            : tracked?.argumentsJSON || "{}";
          try {
            const parsed = JSON.parse(argumentsJSON) as unknown;
            if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not object");
          } catch {
            throw new TivanoCodeWireError("http", `The response stream ended with truncated or invalid tool call arguments for ${name}.`, 200);
          }
          if (id && name) yield { type: "toolCall", call: { id, name, argumentsJSON } };
          if (tracked) tracked.emitted = true;
        }
      } else if (type === "response.completed" || type === "response.incomplete" || type === "response.failed") {
        sawResponsesTerminal = true;
        const responseObject = typeof json.response === "object" && json.response !== null ? json.response as Record<string, unknown> : {};
        const usage = responseObject.usage as Record<string, unknown> | undefined;
        if (usage) {
          yield { type: "usage", usage: {
            ...(typeof usage.input_tokens === "number" ? { inputTokens: usage.input_tokens } : {}),
            ...(typeof usage.output_tokens === "number" ? { outputTokens: usage.output_tokens } : {}),
            ...(typeof usage.total_tokens === "number" ? { totalTokens: usage.total_tokens } : {}),
          } };
        }
        const incomplete = typeof responseObject.incomplete_details === "object" && responseObject.incomplete_details !== null
          ? responseObject.incomplete_details as Record<string, unknown>
          : {};
        const reason = typeof incomplete.reason === "string" && incomplete.reason === "max_output_tokens" ? "length" : responseObject.status;
        yield { type: "completed", ...(typeof reason === "string" ? { stopReason: reason } : {}) };
      }
      continue;
    }

    const type = typeof json.type === "string" ? json.type : part.event;
    if (type === "content_block_start") {
      const block = typeof json.content_block === "object" && json.content_block !== null ? json.content_block as Record<string, unknown> : {};
      if (block.type === "text" && typeof block.text === "string" && block.text) yield { type: "text", delta: block.text };
      if (block.type === "thinking") {
        if (typeof block.thinking === "string" && block.thinking) yield { type: "thinking", delta: block.thinking };
        if (typeof block.signature === "string" && block.signature) yield { type: "thinkingSignature", signature: block.signature };
      }
      if (block.type === "redacted_thinking" && typeof block.data === "string" && block.data) yield { type: "redactedThinking", data: block.data };
      if (block.type === "tool_use") {
        const key = String(json.index ?? block.id ?? "");
        const row = ensureTool(key, String(block.id ?? ""), String(block.name ?? ""));
        if (typeof block.input === "object" && block.input !== null && Object.keys(block.input as Record<string, unknown>).length > 0) {
          row.initialJSON = JSON.stringify(block.input);
        }
      }
    } else if (type === "content_block_delta") {
      const delta = typeof json.delta === "object" && json.delta !== null ? json.delta as Record<string, unknown> : {};
      if (delta.type === "text_delta" && typeof delta.text === "string") yield { type: "text", delta: delta.text };
      if (delta.type === "thinking_delta" && typeof delta.thinking === "string") yield { type: "thinking", delta: delta.thinking };
      if (delta.type === "signature_delta" && typeof delta.signature === "string") yield { type: "thinkingSignature", signature: delta.signature };
      if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
        const row = ensureTool(String(json.index ?? ""), "", "");
        row.argumentsJSON += delta.partial_json;
      }
    } else if (type === "content_block_stop") {
      const row = toolAccumulators.get(String(json.index ?? ""));
      if (row) yield* finishTool(row);
    } else if (type === "message_delta") {
      const usage = json.usage as Record<string, unknown> | undefined;
      if (usage) {
        yield { type: "usage", usage: {
          ...(typeof usage.input_tokens === "number" ? { inputTokens: usage.input_tokens } : {}),
          ...(typeof usage.output_tokens === "number" ? { outputTokens: usage.output_tokens } : {}),
        } };
      }
      const delta = typeof json.delta === "object" && json.delta !== null ? json.delta as Record<string, unknown> : {};
      if (typeof delta.stop_reason === "string") anthropicTerminal.stopReason = delta.stop_reason;
    } else if (type === "message_stop") {
      for (const row of toolAccumulators.values()) yield* finishTool(row);
      if (!anthropicTerminal.completed) {
        anthropicTerminal.completed = true;
        yield { type: "completed", stopReason: anthropicTerminal.stopReason || "end_turn" };
      }
    } else if (type === "message_start") {
      const msg = typeof json.message === "object" && json.message !== null ? json.message as Record<string, unknown> : {};
      const usage = msg.usage as Record<string, unknown> | undefined;
      if (usage && typeof usage.input_tokens === "number") yield { type: "usage", usage: { inputTokens: usage.input_tokens } };
    } else if (type === "error") {
      throw new TivanoCodeWireError("transport", extractErrorMessage(part.data));
    }
  }
  if (protocol === "openai-chat" && !sawOpenAIDone) {
    throw new TivanoCodeWireError("http", "The response stream ended prematurely before [DONE].", 200);
  }
  if (protocol === "openai-responses" && !sawResponsesTerminal) {
    throw new TivanoCodeWireError("http", "The response stream ended prematurely before a terminal response event.", 200);
  }
  if (protocol === "anthropic-messages" && !anthropicTerminal.completed) {
    throw new TivanoCodeWireError("http", "The Anthropic event stream ended prematurely before message_stop.", 200);
  }
  for (const row of toolAccumulators.values()) yield* finishTool(row);
  if (protocol === "openai-chat" && !sawOpenAICompleted) {
    yield { type: "completed" };
  }
}

export interface DiscoveredTivanoCodeModel {
  id: string;
  displayName?: string;
  contextWindow?: number;
  reasoningEfforts?: string[];
}

function openAIModelsURL(baseURL: string): string {
  let normalized = baseURL.trim().replace(/\/+$/u, "");
  if (normalized.endsWith("/chat/completions")) normalized = normalized.slice(0, -"/chat/completions".length);
  if (normalized.endsWith("/responses")) normalized = normalized.slice(0, -"/responses".length);
  return normalized.endsWith("/models") ? normalized : `${normalized}/models`;
}

function anthropicModelsURL(baseURL: string): string {
  let normalized = baseURL.trim().replace(/\/+$/u, "");
  if (normalized.endsWith("/v1/messages")) normalized = normalized.slice(0, -"/messages".length);
  if (normalized.endsWith("/v1/models")) return normalized;
  return normalized.endsWith("/v1") ? `${normalized}/models` : `${normalized}/v1/models`;
}

function modelRows(parsed: unknown, anthropic: boolean): Record<string, unknown>[] {
  if (Array.isArray(parsed)) return parsed.filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null);
  if (typeof parsed !== "object" || parsed === null) return [];
  const rec = parsed as Record<string, unknown>;
  const rows = anthropic ? rec.data : (rec.data ?? rec.models);
  return Array.isArray(rows) ? rows.filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null) : [];
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

/** Frozen transport.listModels. Discovery is a bounded GET in main and never
 *  fabricates a catalog when the endpoint cannot enumerate models. */
export async function listTivanoCodeModels(
  endpoint: TivanoCodeEndpoint,
  apiKey: string,
  fetchImpl: TivanoCodeFetch = fetch as unknown as TivanoCodeFetch,
): Promise<DiscoveredTivanoCodeModel[]> {
  const url = endpoint.wireProtocol === "anthropic-messages"
    ? anthropicModelsURL(endpoint.baseURL)
    : openAIModelsURL(endpoint.baseURL);
  const discoveryWire = effectiveWire(endpoint, { id: "", name: "", contextWindow: 0, maxOutputTokens: 0 });
  const headers = headersFor(endpoint, apiKey, endpoint.wireProtocol, discoveryWire.compat);
  headers.accept = "application/json";
  let response: TivanoCodeFetchResponse;
  try {
    response = await fetchImpl(url, { method: "GET", headers, body: "" });
  } catch (error) {
    throw new TivanoCodeWireError("transport", (error as Error)?.message ?? String(error));
  }
  await throwForStatus(response);
  let parsed: unknown;
  try {
    parsed = JSON.parse(await response.text());
  } catch {
    return [];
  }
  const seen = new Set<string>();
  const out: DiscoveredTivanoCodeModel[] = [];
  for (const row of modelRows(parsed, endpoint.wireProtocol === "anthropic-messages")) {
    const id = typeof row.id === "string" && row.id ? row.id : typeof row.name === "string" ? row.name : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const limit = typeof row.limit === "object" && row.limit !== null ? row.limit as Record<string, unknown> : {};
    const contextWindow = positiveInt(row.context_length)
      ?? positiveInt(row.context_window)
      ?? positiveInt(row.max_context_length)
      ?? positiveInt(row.max_model_len)
      ?? positiveInt(row.max_input_tokens)
      ?? positiveInt(limit.context);
    const efforts = Array.isArray(row.reasoning_efforts)
      ? row.reasoning_efforts.filter((value): value is string => typeof value === "string" && !!value.trim()).slice(0, 12)
      : undefined;
    out.push({
      id: id.slice(0, 200),
      ...(typeof row.display_name === "string" && row.display_name.trim() ? { displayName: row.display_name.slice(0, 200) } : typeof row.name === "string" && row.name !== id ? { displayName: row.name.slice(0, 200) } : {}),
      ...(contextWindow ? { contextWindow: Math.min(4_000_000, contextWindow) } : {}),
      ...(efforts?.length ? { reasoningEfforts: efforts } : {}),
    });
  }
  return out.slice(0, 256);
}

/** Error classification used by retry logic and user-facing failure mapping. */
export function tivanoCodeErrorIsTransient(error: unknown): boolean {
  return error instanceof TivanoCodeWireError && (
    error.kind === "rate-limited" || error.kind === "overloaded" || error.kind === "transport" ||
    (error.kind === "http" && typeof error.statusCode === "number" && [429, 500, 502, 503, 504, 529].includes(error.statusCode))
  );
}

/** Mid-stream AgentLoop retries are narrower than connection-establishment
 *  retries: only an actual transport loss restarts an already emitting round. */
export function tivanoCodeErrorIsTransport(error: unknown): boolean {
  return error instanceof TivanoCodeWireError && error.kind === "transport";
}
