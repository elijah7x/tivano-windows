// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-89 coverage for the Tivano Code catalog, DPAPI endpoint store, three
// wire transports, bounded workspace tools and a complete fake-peer turn.
// All keys, providers and network peers in this file are synthetic.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  deepSeekEndpoint,
  mergeDiscoveredTivanoCodeModels,
  normalizeTivanoCodeBaseURL,
  tivanoCodeEndpointTemplates,
} from "../src/main/tivanoCodeCatalog";
import { TivanoCodeStore, type TivanoCodeProtector } from "../src/main/tivanoCodeStore";
import {
  listTivanoCodeModels,
  streamTivanoCode,
  TivanoCodeWireError,
  type TivanoCodeFetch,
  type TivanoCodeFetchResponse,
  type WireStreamEvent,
} from "../src/main/tivanoCodeTransport";
import { TivanoCodeTools } from "../src/main/tivanoCodeTools";
import { TivanoCodeProvider } from "../src/main/tivanoCodeProvider";
import type { TivanoCodeRuntimeChannel, TivanoCodeRuntimeHost } from "../src/main/tivanoCodeRuntimeHost";
import type { TivanoCodeEndpoint } from "../src/shared/tivanoCode";
import type { ProviderThreadBinding } from "../src/shared/types";

const roots: string[] = [];
function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

const protector: TivanoCodeProtector = {
  isEncryptionAvailable: () => true,
  encryptString: (plainText) => Buffer.from(`dpapi-test:${plainText}`, "utf8"),
  decryptString: (encrypted) => {
    const value = encrypted.toString("utf8");
    if (!value.startsWith("dpapi-test:")) throw new Error("bad test blob");
    return value.slice("dpapi-test:".length);
  },
};

function sseResponse(sse: string, status = 200, headers: Record<string, string> = {}): TivanoCodeFetchResponse {
  const bytes = new TextEncoder().encode(sse);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    body: {
      getReader: () => {
        let sent = false;
        return {
          read: async () => sent ? { done: true } : (sent = true, { done: false, value: bytes }),
        };
      },
    },
    text: async () => sse,
  };
}

async function collect(promise: AsyncGenerator<WireStreamEvent>): Promise<WireStreamEvent[]> {
  const rows: WireStreamEvent[] = [];
  for await (const row of promise) rows.push(row);
  return rows;
}

function endpointFor(protocol: TivanoCodeEndpoint["wireProtocol"], baseURL = "https://provider.invalid/v1"): TivanoCodeEndpoint {
  return {
    id: "synthetic",
    name: "Synthetic",
    baseURL,
    wireProtocol: protocol,
    auth: { kind: "dpapi" },
    models: [],
    isEnabled: true,
    autoDiscoverModels: false,
  };
}

describe("P2-89 Tivano Code catalog and durable endpoint store", () => {
  it("freezes the v3.4.0 built-ins and exposes the complete starter-template family", () => {
    const deepseek = deepSeekEndpoint();
    expect(deepseek.baseURL).toBe("https://api.deepseek.com");
    expect(deepseek.wireProtocol).toBe("openai-chat");
    expect(deepseek.models.map((m) => m.id)).toEqual(["deepseek-v4-pro", "deepseek-flash"]);

    const templates = tivanoCodeEndpointTemplates();
    expect(templates.map((endpoint) => endpoint.id)).toEqual([
      "anthropic",
      "openai",
      "gemini",
      "xai",
      "deepseek",
      "meta",
      "zai-api",
      "moonshot",
      "kimi-code",
      "minimax",
      "qwen",
      "qwen-coding",
      "opencode-go",
      "opencode-zen",
      "commandcode-goat",
      "ollama-cloud",
      "openrouter",
      "ollama",
    ]);
    expect(templates.every((endpoint) => !endpoint.isEnabled)).toBe(true);
    expect(templates.find((endpoint) => endpoint.id === "xai")?.wireProtocol).toBe("openai-responses");
    expect(templates.find((endpoint) => endpoint.id === "gemini")?.models[0]?.id).toBe("gemini-2.5-pro");
    expect(templates.find((endpoint) => endpoint.id === "kimi-code")?.wireProtocol).toBe("anthropic-messages");
    expect(templates.find((endpoint) => endpoint.id === "ollama")?.auth.kind).toBe("none");
  });

  it("normalizes endpoint URLs exactly within the Windows network boundary", () => {
    expect(normalizeTivanoCodeBaseURL(" https://example.com/v1/ ")).toBe("https://example.com/v1");
    expect(normalizeTivanoCodeBaseURL("http://127.0.0.1:11434/v1")).toBe("http://127.0.0.1:11434/v1");
    expect(() => normalizeTivanoCodeBaseURL("http://example.com/v1")).toThrow(/HTTPS/);
    expect(() => normalizeTivanoCodeBaseURL("not a url")).toThrow(/invalid/);
  });

  it("seeds built-ins, encrypts keys, redacts public state and preserves keys across endpoint edits", () => {
    const root = tmp("tivano-code-store-");
    const store = new TivanoCodeStore(root, protector, {});
    expect(store.list().map((endpoint) => endpoint.id)).toEqual(["deepseek", "meta", "zai"]);
    expect(store.publicList().every((endpoint) => endpoint.keyConfigured === false)).toBe(true);

    store.setKey("deepseek", "synthetic-key");
    const durable = store.get("deepseek");
    expect(durable?.encryptedKey).toBeTruthy();
    expect(durable?.encryptedKey).not.toContain("synthetic-key");
    expect(JSON.stringify(store.state())).not.toContain("synthetic-key");
    expect(store.publicList().find((endpoint) => endpoint.id === "deepseek")?.keyConfigured).toBe(true);

    const edited = store.get("deepseek");
    expect(edited).toBeTruthy();
    if (!edited) return;
    delete edited.encryptedKey;
    edited.name = "DeepSeek edited";
    store.upsert(edited);
    expect(store.resolveKey(store.get("deepseek")!)).toBe("synthetic-key");

    const reloaded = new TivanoCodeStore(root, protector, {});
    expect(reloaded.resolveKey(reloaded.get("deepseek")!)).toBe("synthetic-key");
    const disk = JSON.parse(readFileSync(join(root, "tivano-code", "endpoints.json"), "utf8")) as { endpoints: unknown[] };
    expect(disk.endpoints.every((row) => !JSON.stringify(row).includes("synthetic-key"))).toBe(true);
  });

  it("uses environment authentication by variable name without copying the value into endpoint state", () => {
    const root = tmp("tivano-code-env-");
    const store = new TivanoCodeStore(root, protector, { SYNTHETIC_TIVANO_KEY: "env-secret" });
    const endpoint = {
      ...deepSeekEndpoint(),
      id: "env-endpoint",
      auth: { kind: "env" as const, variable: "SYNTHETIC_TIVANO_KEY" },
    };
    store.upsert(endpoint);
    const pub = store.publicList().find((row) => row.id === "env-endpoint");
    expect(pub?.keyConfigured).toBe(true);
    expect(JSON.stringify(pub)).not.toContain("env-secret");
    expect(store.resolveKey(store.get("env-endpoint")!)).toBe("env-secret");
  });
});

describe("P2-89 wire transports", () => {
  it("posts the OpenAI Chat shape and parses streamed text, reasoning, tools and usage", async () => {
    const calls: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
    const fetchImpl: TivanoCodeFetch = async (url, init) => {
      calls.push({ url, headers: init.headers, body: JSON.parse(init.body) as Record<string, unknown> });
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"hel","reasoning_content":"why"}}]}',
        '',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call-1","function":{"name":"read_file","arguments":"{\\"path\\":\\"a"}}]}}]}',
        '',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":".txt\\"}"}}]}}]}',
        '',
        'data: {"choices":[{"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":10,"completion_tokens":4,"total_tokens":14}}',
        '',
        'data: [DONE]',
        '',
      ].join("\n"));
    };
    const endpoint = endpointFor("openai-chat", "https://chat.invalid/v1");
    const events = await collect(streamTivanoCode({
      endpoint,
      apiKey: "synthetic-key",
      model: { id: "model-x", name: "Model X", contextWindow: 1000, maxOutputTokens: 100, defaultEffort: "high" },
      systemPrompt: "system",
      messages: [{ id: "u1", role: "user", content: "hello" }],
      tools: [{ name: "read_file", description: "read", inputSchema: { type: "object" } }],
    }, fetchImpl));
    expect(calls[0]?.url).toBe("https://chat.invalid/v1/chat/completions");
    expect(calls[0]?.headers.authorization).toBe("Bearer synthetic-key");
    expect(calls[0]?.body.model).toBe("model-x");
    expect(calls[0]?.body.reasoning_effort).toBe("high");
    expect(events.filter((event) => event.type === "text").map((event) => event.type === "text" ? event.delta : "")).toEqual(["hel"]);
    expect(events.find((event) => event.type === "toolCall")).toEqual({
      type: "toolCall",
      call: { id: "call-1", name: "read_file", argumentsJSON: '{"path":"a.txt"}' },
    });
    expect(events.find((event) => event.type === "usage")).toEqual({
      type: "usage",
      usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 },
    });
  });

  it("posts the Responses shape and parses function-call output items", async () => {
    const calls: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
    const fetchImpl: TivanoCodeFetch = async (url, init) => {
      calls.push({ url, headers: init.headers, body: JSON.parse(init.body) as Record<string, unknown> });
      return sseResponse([
        'data: {"type":"response.output_text.delta","delta":"answer"}',
        '',
        'data: {"type":"response.output_item.done","item":{"type":"function_call","call_id":"fc1","name":"list_files","arguments":"{\\"path\\":\\".\\"}"}}',
        '',
        'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":8,"output_tokens":2,"total_tokens":10}}}',
        '',
      ].join("\n"));
    };
    const endpoint = endpointFor("openai-responses", "https://responses.invalid/v1/responses");
    const events = await collect(streamTivanoCode({
      endpoint,
      apiKey: "synthetic-key",
      model: { id: "responses-model", name: "Responses", contextWindow: 1000, maxOutputTokens: 100 },
      systemPrompt: "system",
      messages: [{ id: "u1", role: "user", content: "hello" }],
      tools: [],
    }, fetchImpl));
    expect(calls[0]?.url).toBe("https://responses.invalid/v1/responses");
    expect(calls[0]?.headers.accept).toBe("text/event-stream");
    expect(calls[0]?.body.instructions).toBe("system");
    expect(calls[0]?.body.input).toEqual([{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] }]);
    expect(events.some((event) => event.type === "toolCall" && event.call.id === "fc1")).toBe(true);
    expect(events.some((event) => event.type === "completed" && event.stopReason === "completed")).toBe(true);
  });

  it("posts the Anthropic shape and parses text, tool-use JSON fragments and usage", async () => {
    const calls: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
    const fetchImpl: TivanoCodeFetch = async (url, init) => {
      calls.push({ url, headers: init.headers, body: JSON.parse(init.body) as Record<string, unknown> });
      return sseResponse([
        'data: {"type":"message_start","message":{"usage":{"input_tokens":12}}}',
        '',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}',
        '',
        'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"search_text"}}',
        '',
        'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"pattern\\":\\"x\\"}"}}',
        '',
        'data: {"type":"content_block_stop","index":1}',
        '',
        'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":5}}',
        '',
        'data: {"type":"message_stop"}',
        '',
      ].join("\n"));
    };
    const endpoint = endpointFor("anthropic-messages", "https://anthropic.invalid");
    const events = await collect(streamTivanoCode({
      endpoint,
      apiKey: "synthetic-key",
      model: { id: "claude-test", name: "Claude Test", contextWindow: 1000, maxOutputTokens: 100 },
      systemPrompt: "system",
      messages: [{ id: "u1", role: "user", content: "hello" }],
      tools: [],
    }, fetchImpl));
    expect(calls[0]?.url).toBe("https://anthropic.invalid/v1/messages");
    expect(calls[0]?.headers["x-api-key"]).toBe("synthetic-key");
    expect(calls[0]?.headers["anthropic-version"]).toBe("2023-06-01");
    expect(calls[0]?.body.system).toEqual([{ type: "text", text: "system", cache_control: { type: "ephemeral" } }]);
    expect(events.some((event) => event.type === "text" && event.delta === "hi")).toBe(true);
    expect(events.find((event) => event.type === "toolCall")).toEqual({
      type: "toolCall",
      call: { id: "toolu_1", name: "search_text", argumentsJSON: '{"pattern":"x"}' },
    });
    expect(events.some((event) => event.type === "usage" && event.usage.inputTokens === 12)).toBe(true);
  });

  it("uses x-api-key for OpenCode Claude routes and bearer auth only for Command Code", async () => {
    const terminalSse = [
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}',
      '',
      'data: {"type":"message_stop"}',
      '',
    ].join("\n");
    const headersFor = async (presetKind: string): Promise<Record<string, string>> => {
      const calls: Record<string, string>[] = [];
      const endpoint = {
        ...endpointFor("openai-chat", "https://opencode.ai/zen/v1"),
        presetKind,
      };
      await collect(streamTivanoCode({
        endpoint,
        apiKey: "synthetic-key",
        model: { id: "claude-sonnet-5", name: "Claude", contextWindow: 1000, maxOutputTokens: 100 },
        systemPrompt: "system",
        messages: [{ id: "u1", role: "user", content: "hello" }],
        tools: [],
      }, async (_url, init) => {
        calls.push(init.headers);
        return sseResponse(terminalSse);
      }));
      return calls[0]!;
    };

    const openCode = await headersFor("opencodeZen");
    expect(openCode["x-api-key"]).toBe("synthetic-key");
    expect(openCode.authorization).toBeUndefined();
    const commandCode = await headersFor("commandCode");
    expect(commandCode.authorization).toBe("Bearer synthetic-key");
    expect(commandCode["x-api-key"]).toBeUndefined();
  });

  it("discovers models through the protocol-correct GET URL and merges without dropping custom rows", async () => {
    const calls: { url: string; method: string; authorization: string | undefined }[] = [];
    const endpoint = endpointFor("openai-chat", "https://chat.invalid/v1/chat/completions");
    const rows = await listTivanoCodeModels(endpoint, "synthetic-key", async (url, init) => {
      calls.push({ url, method: init.method, authorization: init.headers.authorization });
      return sseResponse(JSON.stringify({ data: [
        { id: "deepseek-v4-pro", display_name: "V4 Pro", context_length: 256000, reasoning_efforts: ["low", "high"] },
        { id: "deepseek-v4-pro" },
        { id: "unmapped-future-model" },
      ] }));
    });
    expect(calls).toEqual([{ url: "https://chat.invalid/v1/models", method: "GET", authorization: "Bearer synthetic-key" }]);
    expect(rows.map((row) => row.id)).toEqual(["deepseek-v4-pro", "unmapped-future-model"]);

    const preset = deepSeekEndpoint();
    preset.models.push({ id: "my-custom", name: "Mine", contextWindow: 128000, maxOutputTokens: 1000, isCustom: true });
    const merged = mergeDiscoveredTivanoCodeModels(preset, rows);
    expect(merged.map((row) => row.id)).toEqual(["deepseek-v4-pro", "my-custom"]);
    expect(merged[0]?.contextWindow).toBe(256000);
    expect(merged[0]?.reasoningEfforts).toEqual(["low", "high"]);
  });

  it("classifies authentication, rate-limit and context failures without exposing raw payloads", async () => {
    const request = {
      endpoint: endpointFor("openai-chat"),
      apiKey: "synthetic-key",
      model: { id: "model-x", name: "Model X", contextWindow: 1000, maxOutputTokens: 100 },
      systemPrompt: "system",
      messages: [],
      tools: [],
    };
    const auth = streamTivanoCode(request, async () => sseResponse('{"error":{"message":"bad key"}}', 401));
    await expect(collect(auth)).rejects.toMatchObject({ kind: "auth", statusCode: 401 });
    const limited = streamTivanoCode(request, async () => sseResponse("slow down", 429, { "retry-after": "2" }));
    await expect(collect(limited)).rejects.toMatchObject({ kind: "rate-limited", retryAfterMs: 2000 });
    const context = streamTivanoCode(request, async () => sseResponse("maximum context length exceeded", 400));
    await expect(collect(context)).rejects.toMatchObject({ kind: "context-length" });
    expect(new TivanoCodeWireError("transport", "x").name).toBe("TivanoCodeWireError");
  });

  it("rejects truncated streams that end before the protocol terminal event", async () => {
    const base = {
      apiKey: "synthetic-key",
      model: { id: "model-x", name: "Model X", contextWindow: 1000, maxOutputTokens: 100 },
      systemPrompt: "system",
      messages: [],
      tools: [],
    };
    const chat = streamTivanoCode({ ...base, endpoint: endpointFor("openai-chat") }, async () => sseResponse('data: {"choices":[{"delta":{"content":"cut"}}]}'));
    await expect(collect(chat)).rejects.toMatchObject({ kind: "http", statusCode: 200, message: expect.stringContaining("before [DONE]") });
    const responses = streamTivanoCode({ ...base, endpoint: endpointFor("openai-responses") }, async () => sseResponse('data: {"type":"response.output_text.delta","delta":"cut"}'));
    await expect(collect(responses)).rejects.toMatchObject({ kind: "http", statusCode: 200, message: expect.stringContaining("terminal response event") });
    const anthropic = streamTivanoCode({ ...base, endpoint: endpointFor("anthropic-messages") }, async () => sseResponse('data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"cut"}}'));
    await expect(collect(anthropic)).rejects.toMatchObject({ kind: "http", statusCode: 200, message: expect.stringContaining("before message_stop") });
  });
});


type RuntimeJson = Record<string, unknown>;
class RuntimeFakeChannel {
  readonly isClosed = false;
  readonly requests: RuntimeJson[] = [];
  readonly sent: RuntimeJson[] = [];
  private readonly listeners = new Set<(message: RuntimeJson) => void>();
  private readonly closeListeners = new Set<(status: number) => void>();
  constructor(readonly sessionID: string, private readonly script: (channel: RuntimeFakeChannel) => void) {}
  onMessage(listener: (message: RuntimeJson) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  onClose(listener: (status: number) => void): () => void { this.closeListeners.add(listener); return () => this.closeListeners.delete(listener); }
  emit(message: RuntimeJson): void { for (const listener of [...this.listeners]) listener(message); }
  send(message: RuntimeJson): boolean { this.sent.push(message); return true; }
  close(): void { for (const listener of [...this.closeListeners]) listener(0); }
  async request(command: RuntimeJson): Promise<RuntimeJson> {
    this.requests.push(command);
    if (command.type === "get_branch_messages") return { success: true, data: { messages: [
      { entryId: "entry-root", text: "earlier prompt" },
      { entryId: "entry-live", text: "synthetic prompt" },
    ] } };
    if (command.type === "prompt") queueMicrotask(() => this.script(this));
    return { success: true, data: {} };
  }
}

function sharedRuntimeFixture(root: string, workspace: string, script: (channel: RuntimeFakeChannel) => void) {
  const store = new TivanoCodeStore(root, protector, {});
  store.upsert({
    ...endpointFor("openai-chat"),
    id: "runtime-endpoint",
    models: [{ id: "runtime-model", name: "Runtime Model", contextWindow: 128_000, maxOutputTokens: 4096, isDefault: true }],
  });
  store.setKey("runtime-endpoint", "synthetic-key");
  const channels: RuntimeFakeChannel[] = [];
  const host = {
    storageDirectory: join(root, "tivano-code"),
    agentDirectory: join(root, "tivano-code", "pi-agent"),
    sessionDirectory: join(root, "tivano-code", "pi-sessions"),
    openChannel: async (sessionID: string) => {
      const channel = new RuntimeFakeChannel(sessionID, script);
      channels.push(channel);
      return channel as unknown as TivanoCodeRuntimeChannel;
    },
    shutdown: () => {},
  } as unknown as TivanoCodeRuntimeHost;
  const bindings = new Map<string, ProviderThreadBinding>();
  const provider = new TivanoCodeProvider({
    store,
    dataRoot: root,
    runtimeHost: host,
    lookupBinding: (threadId) => bindings.get(threadId),
    bindThread: async (threadId, binding) => { bindings.set(threadId, binding); },
  });
  return { provider, workspace, channels, bindings };
}

function runSharedRuntimeTurn(provider: TivanoCodeProvider, workspace: string): Promise<{
  done: boolean; error: string; interrupted: boolean; chunks: string[]; notices: string[];
  tools: { kind: string; status: string; title?: string; detail?: string }[];
  usage: { usedTokens: number; sessionTotalTokens?: number }[];
}> {
  const chunks: string[] = [];
  const notices: string[] = [];
  const tools: { kind: string; status: string; title?: string; detail?: string }[] = [];
  const usage: { usedTokens: number; sessionTotalTokens?: number }[] = [];
  return new Promise((resolve) => {
    provider.start({
      prompt: "synthetic prompt",
      threadId: "thread-1",
      turnId: "turn-1",
      providerId: "tivanoCode",
      workspace: { projectId: "project-1", directory: workspace },
      runtimeMode: "fullAccess",
      model: "runtime-endpoint/runtime-model",
    }, {
      onChunk: (_seq, delta) => chunks.push(delta),
      onApproval: () => {},
      onDone: () => resolve({ done: true, error: "", interrupted: false, chunks, notices, tools, usage }),
      onError: (error) => resolve({ done: false, error, interrupted: false, chunks, notices, tools, usage }),
      onInterrupted: () => resolve({ done: false, error: "", interrupted: true, chunks, notices, tools, usage }),
      onNotice: (message) => notices.push(message),
      onToolActivity: (activity) => tools.push({ kind: activity.kind, status: activity.status, ...(activity.title ? { title: activity.title } : {}), ...(activity.detail ? { detail: activity.detail } : {}) }),
      onUsage: (row) => usage.push(row),
    });
  });
}

describe("P2-89 bounded tools and provider round trip", () => {
  it("keeps file tools inside authorized roots and reports exact edit failures", async () => {
    const workspace = tmp("tivano-code-tools-");
    writeFileSync(join(workspace, "note.txt"), "alpha beta", "utf8");
    const activity: string[] = [];
    const tools = new TivanoCodeTools({
      workspaceDir: workspace,
      runtimeMode: "fullAccess",
      approve: async () => true,
      activity: (row) => activity.push(`${row.kind}:${row.status}`),
      fileChanges: () => {},
      isCancelled: () => false,
    });
    const read = await tools.execute("read_file", '{"path":"note.txt"}', "call-read");
    expect(read.output).toContain("alpha beta");
    const outside = await tools.execute("read_file", '{"path":"../outside.txt"}', "call-outside");
    expect(outside.isError).toBe(true);
    expect(outside.output).toContain("outside the authorized workspace");
    const missingEdit = await tools.execute("edit_file", '{"path":"note.txt","old_string":"missing","new_string":"x"}', "call-edit");
    expect(missingEdit.output).toContain("exact text was not found");
    expect(activity.some((row) => row.startsWith("read:completed"))).toBe(true);
  });

  it("runs a complete shared-runtime fake-peer turn with real Pi event vocabulary", async () => {
    const root = tmp("tivano-code-provider-data-");
    const workspace = tmp("tivano-code-provider-ws-");
    writeFileSync(join(workspace, "note.txt"), "workspace note", "utf8");
    const { provider, channels } = sharedRuntimeFixture(root, workspace, (channel) => {
      channel.emit({ type: "user_entry", entryId: "entry-live" });
      channel.emit({ type: "tool_execution_start", toolCallId: "call-read", toolName: "read", args: { path: "note.txt" } });
      channel.emit({ type: "tool_execution_end", toolCallId: "call-read", result: { content: [{ type: "text", text: "workspace note" }] } });
      channel.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Finished using the note." } });
      channel.emit({ type: "message_end", message: { role: "assistant", usage: { input: 11, output: 5, cacheRead: 2, cacheWrite: 1, totalTokens: 19 } } });
      channel.emit({ type: "agent_end" });
    });

    const result = await runSharedRuntimeTurn(provider, workspace);
    expect(result.error).toBe("");
    expect(result.done).toBe(true);
    expect(result.chunks.join("")).toBe("Finished using the note.");
    expect(result.tools).toContainEqual({ kind: "read", status: "started", title: "note.txt", detail: '{"path":"note.txt"}' });
    expect(result.tools.some((row) => row.kind === "read" && row.status === "completed" && row.detail?.includes("workspace note"))).toBe(true);
    expect(result.usage.at(-1)).toEqual({ usedTokens: 19, sessionTotalTokens: 19 });
    const channel = channels[0]!;
    const open = channel.requests.find((row) => row.type === "open_session");
    expect(open?.apiKey).toBe("synthetic-key");
    expect(provider.hasSession("thread-1")).toBe(true);

    await expect(provider.rollback("thread-1", "missing-turn")).rejects.toThrow(/no Tivano Code turn ID/);
    await expect(provider.rollback("thread-1", "entry-live")).resolves.toBe(channel.sessionID);
    expect(provider.hasSession("thread-1")).toBe(false);
    await provider.dispose();
  });

  it("surfaces runtime context compaction and retry events before a recovered answer", async () => {
    const root = tmp("tivano-code-context-data-");
    const workspace = tmp("tivano-code-context-ws-");
    const { provider } = sharedRuntimeFixture(root, workspace, (channel) => {
      channel.emit({ type: "auto_retry_start", errorMessage: "maximum context length exceeded" });
      channel.emit({ type: "compaction_start" });
      channel.emit({ type: "compaction_end" });
      channel.emit({ type: "auto_retry_end", success: true });
      channel.emit({ type: "user_entry", entryId: "entry-live" });
      channel.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "recovered answer" } });
      channel.emit({ type: "message_end", message: { role: "assistant", usage: { input: 7, output: 3, totalTokens: 10 } } });
      channel.emit({ type: "agent_end" });
    });

    const result = await runSharedRuntimeTurn(provider, workspace);
    expect(result.error).toBe("");
    expect(result.done).toBe(true);
    expect(result.chunks.join("")).toBe("recovered answer");
    expect(result.notices).toContain("maximum context length exceeded");
    expect(result.notices).toContain("Compacting the conversation…");
    expect(result.notices).toContain("Conversation compacted");
    expect(result.usage.at(-1)).toEqual({ usedTokens: 10, sessionTotalTokens: 10 });
    await provider.dispose();
  });

});
