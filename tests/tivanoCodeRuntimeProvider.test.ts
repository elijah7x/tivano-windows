// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-59 offline coverage for the shared-runtime adapter. The channel is a
// synthetic in-memory peer; no provider network, real credential or child
// process is involved.

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TivanoCodeProvider } from "../src/main/tivanoCodeProvider";
import type { TivanoCodeRuntimeChannel, TivanoCodeRuntimeHost } from "../src/main/tivanoCodeRuntimeHost";
import { TivanoCodeStore, type TivanoCodeProtector } from "../src/main/tivanoCodeStore";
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
  decryptString: (encrypted) => encrypted.toString("utf8").slice("dpapi-test:".length),
};

type Json = Record<string, unknown>;
class FakeChannel {
  readonly isClosed = false;
  readonly requests: Json[] = [];
  readonly sent: Json[] = [];
  private listeners = new Set<(message: Json) => void>();
  private closeListeners = new Set<(status: number) => void>();
  constructor(readonly sessionID: string, private readonly failPrompt = false, private readonly openGate?: Promise<void>, private readonly promptEvents: Json[] = []) {}
  onMessage(listener: (message: Json) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  onClose(listener: (status: number) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }
  emit(message: Json): void {
    for (const listener of [...this.listeners]) listener(message);
  }
  send(message: Json): boolean {
    this.sent.push(message);
    return true;
  }
  close(): void {
    for (const listener of [...this.closeListeners]) listener(0);
  }
  async request(command: Json): Promise<Json> {
    this.requests.push(command);
    if (command.type === "open_session" && this.openGate) await this.openGate;
    if (command.type === "get_branch_messages") {
      return { success: true, data: { messages: [
        { entryId: "entry-one", text: "first prompt" },
        { entryId: "entry-two", text: "remove me" },
        { entryId: "entry-three", text: "remove me too" },
      ] } };
    }
    if (command.type === "branch") return { success: true, data: { cancelled: false } };
    if (command.type === "prompt") {
      queueMicrotask(() => {
        this.emit({ type: "user_entry", entryId: "entry-live" });
        for (const event of this.promptEvents) this.emit(event);
        this.emit(this.failPrompt ? { type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "synthetic model failure" } } : { type: "message_end", message: { role: "assistant", usage: { input: 8, output: 4, totalTokens: 12 } } });
        this.emit({ type: "agent_end" });
      });
    }
    return { success: true, data: {} };
  }
}

function endpointFixture(): TivanoCodeEndpoint {
  return {
    id: "opencode-zen",
    name: "OpenCode Zen",
    presetKind: "opencodeZen",
    baseURL: "https://opencode.ai/zen/v1",
    wireProtocol: "openai-chat",
    auth: { kind: "dpapi" },
    isEnabled: true,
    autoDiscoverModels: false,
    models: [
      { id: "claude-sonnet-4-6", name: "Claude Sonnet", contextWindow: 200_000, maxOutputTokens: 64_000, supportsVision: true, reasoningEfforts: ["low", "medium", "high"], defaultEffort: "high", isDefault: true },
      { id: "gpt-5.4", name: "GPT", contextWindow: 400_000, maxOutputTokens: 128_000, supportsVision: true, reasoningEfforts: ["low", "medium", "high"], defaultEffort: "medium" },
    ],
  };
}

function fixture(failPrompt = false, openGate?: Promise<void>, promptEvents: Json[] = []) {
  const root = tmp("tivano-code-runtime-test-");
  const workspace = tmp("tivano-code-runtime-workspace-");
  writeFileSync(join(workspace, "note.txt"), "synthetic", "utf8");
  const store = new TivanoCodeStore(root, protector, {});
  store.upsert(endpointFixture());
  store.setKey("opencode-zen", "synthetic-key");
  const channels: FakeChannel[] = [];
  const host = {
    storageDirectory: join(root, "tivano-code"),
    agentDirectory: join(root, "tivano-code", "pi-agent"),
    sessionDirectory: join(root, "tivano-code", "pi-sessions"),
    openChannel: async (sessionID: string) => {
      const channel = new FakeChannel(sessionID, failPrompt, openGate, promptEvents);
      channels.push(channel);
      return channel as unknown as TivanoCodeRuntimeChannel;
    },
    shutdown: () => {},
  } as unknown as TivanoCodeRuntimeHost;
  const bindings = new Map<string, ProviderThreadBinding>();
  const providerOptions = {
    store,
    dataRoot: root,
    runtimeHost: host,
    lookupBinding: (threadId: string) => bindings.get(threadId),
    bindThread: async (threadId: string, binding: ProviderThreadBinding) => { bindings.set(threadId, binding); },
  };
  const provider = new TivanoCodeProvider(providerOptions);
  return { root, workspace, store, provider, providerOptions, bindings, channels };
}

function turnContext(workspace: string, model?: string, effort?: string) {
  return {
    prompt: "synthetic prompt",
    threadId: "thread-1",
    turnId: `turn-${Math.random()}`,
    providerId: "tivanoCode" as const,
    workspace: { projectId: "project-1", directory: workspace },
    runtimeMode: "fullAccess" as const,
    interactionMode: "build" as const,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}

async function runTurn(provider: TivanoCodeProvider, workspace: string, model?: string, effort?: string, onFileChanges?: (paths: readonly string[]) => void): Promise<{ error: string; done: boolean }> {
  let error = "";
  let done = false;
  await new Promise<void>((resolve) => {
    provider.start(turnContext(workspace, model, effort), {
      onChunk: () => {},
      onApproval: () => {},
      ...(onFileChanges ? { onFileChanges } : {}),
      onDone: () => { done = true; resolve(); },
      onError: (message) => { error = message; resolve(); },
    });
  });
  return { error, done };
}

describe("P1-59 shared runtime provider adapter", () => {
  it("opens an isolated session, routes OpenCode Claude through x-api-key auth, and refreshes mutable state before prompting", async () => {
    const { provider, workspace, channels } = fixture();
    const first = await runTurn(provider, workspace);
    expect(first).toEqual({ error: "", done: true });
    const channel = channels[0]!;
    const open = channel.requests.find((row) => row.type === "open_session")!;
    expect(open.session).toMatch(/^pi-/u);
    expect(open.apiKey).toBe("synthetic-key");
    expect(open.sessionFile).toContain("pi-sessions");
    const model = open.model as Json;
    expect(model.provider).toBe("tivano-opencode-zen");
    expect(model.api).toBe("anthropic-messages");
    expect(model.baseUrl).toBe("https://opencode.ai/zen");
    expect(model.authHeader).toBe(false);
    expect((model.wire as Json).bearerOnly).toBeUndefined();
    expect((model.headers as Record<string, string>)["x-opencode-session"]).toBe(open.session);
    expect((model.model as Json).thinkingLevelMap).toMatchObject({ off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: null });
    const order = channel.requests.map((row) => row.type);
    expect(order.indexOf("set_gate")).toBeGreaterThan(order.indexOf("open_session"));
    expect(order.indexOf("set_gate")).toBeLessThan(order.indexOf("prompt"));

    const second = await runTurn(provider, workspace, "opencode-zen/gpt-5.4");
    expect(second).toEqual({ error: "", done: true });
    const setModel = channel.requests.find((row) => row.type === "set_model")!;
    expect(setModel).toBeDefined();
    expect((setModel.model as Json).api).toBe("openai-completions");
    expect(setModel.apiKey).toBe("synthetic-key");
  });

  it("uses Pi entry ids for direct rewind and get_branch_messages fallback for legacy prompts", async () => {
    const { provider, workspace, channels } = fixture();
    expect((await runTurn(provider, workspace)).done).toBe(true);
    const channel = channels[0]!;
    await expect(provider.rollback("thread-1", "entry-two")).resolves.toBe(channel.sessionID);
    expect(channel.requests.find((row) => row.type === "branch")?.entryId).toBe("entry-two");

    const second = fixture();
    expect((await runTurn(second.provider, second.workspace)).done).toBe(true);
    const fallbackChannel = second.channels[0]!;
    await expect(second.provider.rollbackRemoving("thread-1", ["remove me", "remove me too"], 1, undefined)).resolves.toBe(fallbackChannel.sessionID);
    const types = fallbackChannel.requests.map((row) => row.type);
    expect(types).toContain("get_branch_messages");
    const branches = fallbackChannel.requests.filter((row) => row.type === "branch");
    expect(branches.at(-1)?.entryId).toBe("entry-two");
    expect(second.provider.hasSession("thread-1")).toBe(false);
  });

  it("reopens a persisted Pi session for rewind after restart and releases it again", async () => {
    const { provider, providerOptions, workspace, bindings, channels } = fixture();
    expect((await runTurn(provider, workspace)).done).toBe(true);
    const binding = bindings.get("thread-1");
    expect(binding?.codexThreadId).toMatch(/^pi-/u);
    await provider.dispose();
    expect(provider.hasSession("thread-1")).toBe(false);

    const restarted = new TivanoCodeProvider(providerOptions);
    await expect(restarted.rollback("thread-1", "entry-two", { workspace: { projectId: "project-1", directory: workspace } })).resolves.toBe(binding!.codexThreadId);
    expect(channels).toHaveLength(2);
    const reopened = channels[1]!.requests.find((row) => row.type === "open_session")!;
    expect(reopened.session).toBe(binding!.codexThreadId);
    expect(restarted.hasSession("thread-1")).toBe(false);
  });

  it("reopens a persisted Pi session for legacy prompt fallback rewind", async () => {
    const { provider, providerOptions, workspace, bindings, channels } = fixture();
    expect((await runTurn(provider, workspace)).done).toBe(true);
    const binding = bindings.get("thread-1")!;
    await provider.dispose();
    expect(provider.hasSession("thread-1")).toBe(false);

    const restarted = new TivanoCodeProvider(providerOptions);
    await expect(restarted.rollbackRemoving(
      "thread-1",
      ["remove me", "remove me too"],
      1,
      undefined,
      { workspace: { projectId: "project-1", directory: workspace } },
    )).resolves.toBe(binding.codexThreadId);
    expect(channels).toHaveLength(2);
    expect(channels[1]!.requests.find((row) => row.type === "open_session")?.session).toBe(binding.codexThreadId);
    expect(channels[1]!.requests.filter((row) => row.type === "branch").at(-1)?.entryId).toBe("entry-two");
    expect(restarted.hasSession("thread-1")).toBe(false);
  });

  it("returns null for a rewind before the first prompt and deletes the Pi session file", async () => {
    const { provider, root, workspace, bindings, channels } = fixture();
    expect((await runTurn(provider, workspace)).done).toBe(true);
    const binding = bindings.get("thread-1")!;
    const sessionDir = join(root, "tivano-code", "pi-sessions");
    mkdirSync(sessionDir, { recursive: true });
    const sessionFile = join(sessionDir, `${binding.codexThreadId}.jsonl`);
    writeFileSync(sessionFile, "synthetic pi session", "utf8");
    expect(existsSync(sessionFile)).toBe(true);

    await expect(provider.rollback("thread-1", "entry-one")).resolves.toBeNull();
    expect(existsSync(sessionFile)).toBe(false);
    expect(provider.hasSession("thread-1")).toBe(false);
    expect(channels[0]!.requests.filter((row) => row.type === "branch").at(-1)?.entryId).toBe("entry-one");
  });

  it("rewinds a pre-Pi legacy turn after reopening its seeded migration session", async () => {
    const { provider, root, workspace, bindings, channels } = fixture();
    const transcriptDir = join(root, "tivano-code", "transcripts");
    mkdirSync(transcriptDir, { recursive: true });
    writeFileSync(join(transcriptDir, "thread-1.json"), JSON.stringify({ messages: [
      { id: "legacy-1", role: "user", content: "first prompt" },
      { id: "legacy-a1", role: "assistant", content: "first answer" },
      { id: "legacy-2", role: "user", content: "remove me" },
      { id: "legacy-a2", role: "assistant", content: "second answer" },
      { id: "legacy-3", role: "user", content: "remove me too" },
    ] }), "utf8");

    const rewound = await provider.rollback("thread-1", "legacy-2", { workspace: { projectId: "project-1", directory: workspace } });
    expect(rewound).toMatch(/^pi-/u);
    const channel = channels[0]!;
    const open = channel.requests.find((row) => row.type === "open_session")!;
    expect(open.session).toBe(rewound);
    expect(open.seedMessages).toEqual([
      { role: "user", text: "first prompt" },
      { role: "assistant", text: "first answer" },
      { role: "user", text: "remove me" },
      { role: "assistant", text: "second answer" },
      { role: "user", text: "remove me too" },
    ]);
    expect(channel.requests.filter((row) => row.type === "branch").at(-1)?.entryId).toBe("entry-two");
    expect(bindings.get("thread-1")?.codexThreadId).toBe(rewound);
    expect(provider.hasSession("thread-1")).toBe(false);
  });

  it("rewinding the first pre-Pi prompt clears stored data without opening the runtime", async () => {
    const { provider, root, channels } = fixture();
    const transcriptDir = join(root, "tivano-code", "transcripts");
    mkdirSync(transcriptDir, { recursive: true });
    const legacyFile = join(transcriptDir, "thread-1.json");
    writeFileSync(legacyFile, JSON.stringify({ messages: [
      { id: "legacy-1", role: "user", content: "first prompt" },
      { id: "legacy-a1", role: "assistant", content: "first answer" },
    ] }), "utf8");

    await expect(provider.rollback("thread-1", "legacy-1")).resolves.toBeNull();
    expect(channels).toHaveLength(0);
    expect(existsSync(legacyFile)).toBe(false);
  });

  it("deletes persisted runtime and legacy transcript files when the thread session ends without a live channel", async () => {
    const { provider, providerOptions, root, workspace, bindings } = fixture();
    expect((await runTurn(provider, workspace)).done).toBe(true);
    const binding = bindings.get("thread-1")!;
    const sessionDir = join(root, "tivano-code", "pi-sessions");
    const transcriptDir = join(root, "tivano-code", "transcripts");
    mkdirSync(sessionDir, { recursive: true });
    mkdirSync(transcriptDir, { recursive: true });
    const sessionFile = join(sessionDir, `${binding.codexThreadId}.jsonl`);
    const legacyFile = join(transcriptDir, "thread-1.json");
    writeFileSync(sessionFile, "synthetic pi session", "utf8");
    writeFileSync(legacyFile, JSON.stringify({ messages: [] }), "utf8");
    await provider.dispose();
    expect(existsSync(sessionFile)).toBe(true);
    expect(existsSync(legacyFile)).toBe(true);

    const restarted = new TivanoCodeProvider(providerOptions);
    restarted.endSession("thread-1");
    expect(existsSync(sessionFile)).toBe(true);
    restarted.deleteSessionData("thread-1");
    expect(existsSync(sessionFile)).toBe(false);
    expect(existsSync(legacyFile)).toBe(false);
  });

  it("sends compact on the live session channel", async () => {
    const { provider, workspace, channels } = fixture();
    const result = await runTurn(provider, workspace);
    expect(result).toEqual({ error: "", done: true });
    await expect(provider.compact("thread-1")).resolves.toBeUndefined();
    expect(channels[0]!.requests.some((row) => row.type === "compact")).toBe(true);
    await provider.dispose();
  });

  it("finishes a cancellation while the runtime session is still opening", async () => {
    let releaseOpen!: () => void;
    const openGate = new Promise<void>((resolve) => { releaseOpen = resolve; });
    const { provider, workspace, channels } = fixture(false, openGate);
    let interrupted = false;
    let error = "";
    let handle: ReturnType<TivanoCodeProvider["start"]> | undefined;
    const terminal = new Promise<void>((resolve) => {
      handle = provider.start(turnContext(workspace), {
        onChunk: () => {},
        onApproval: () => {},
        onDone: () => resolve(),
        onError: (message) => { error = message; resolve(); },
        onInterrupted: () => { interrupted = true; resolve(); },
      });
    });
    for (let index = 0; index < 20 && !channels[0]?.requests.some((row) => row.type === "open_session"); index += 1)
      await new Promise((resolve) => setTimeout(resolve, 0));
    expect(channels[0]?.requests.some((row) => row.type === "open_session")).toBe(true);
    handle!.cancel();
    await terminal;
    expect(interrupted).toBe(true);
    expect(error).toBe("");
    releaseOpen();
    for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    expect(channels[0]!.requests.some((row) => row.type === "prompt")).toBe(false);
    await provider.dispose();
  });

  it("attributes edit and write tool paths even when Pi results carry no git patch headers", async () => {
    const promptEvents: Json[] = [
      { type: "tool_execution_start", toolCallId: "edit-1", toolName: "edit", args: { path: "src/edited.ts", edits: [{ op: "replace", pos: "1#AA", lines: ["new"] }] } },
      { type: "tool_execution_end", toolCallId: "edit-1", result: { content: [{ type: "text", text: "edited" }] }, details: { patch: "--- src/edited.ts\n+++ src/edited.ts\n@@ -1 +1 @@\n-old\n+new" } },
      { type: "tool_execution_start", toolCallId: "write-1", toolName: "write", args: { path: "src/written.ts", content: "synthetic" } },
      { type: "tool_execution_end", toolCallId: "write-1", result: { content: [{ type: "text", text: "written" }] } },
      { type: "tool_execution_start", toolCallId: "write-2", toolName: "write", args: { path: "src/declined.ts", content: "synthetic" } },
      { type: "tool_execution_end", toolCallId: "write-2", result: { content: [{ type: "text", text: "declined" }] }, isError: true },
    ];
    const { provider, workspace } = fixture(false, undefined, promptEvents);
    const changes: string[][] = [];
    const result = await runTurn(provider, workspace, undefined, undefined, (paths) => changes.push([...paths]));
    expect(result).toEqual({ error: "", done: true });
    expect(changes).toEqual([["src/edited.ts"], ["src/written.ts"]]);
  });

  it("fails the visible turn with terminal assistant error details instead of swallowing them", async () => {
    const { provider, workspace } = fixture(true);
    const result = await runTurn(provider, workspace);
    expect(result.done).toBe(false);
    expect(result.error).toContain("synthetic model failure");
  });

  it("round-trips ask_user choices plus written input and projects todo updates as a live checklist", async () => {
    const promptEvents: Json[] = [
      { type: "extension_ui_request", id: "ask-1", method: "ask_user", questions: [{ id: "q1", header: "Choose", prompt: "Pick one", choices: [{ label: "Yes", detail: "affirmative" }], allowsMultiple: false, allowsOther: true, isSecret: false }] },
      { type: "tool_execution_start", toolCallId: "todo-1", toolName: "todo", args: { items: [] } },
      { type: "tool_execution_end", toolCallId: "todo-1", result: { content: [{ type: "text", text: "Todo list" }], details: { items: [
        { text: "inspect", status: "done" },
        { text: "implement", status: "in_progress" },
        { text: "verify", status: "pending" },
      ] } } },
    ];
    const { provider, workspace, channels } = fixture(false, undefined, promptEvents);
    let question: { providerKey: string; questions: { choices: { label: string; detail?: string }[] }[] } | undefined;
    let todos: readonly { text: string; status: string }[] = [];
    let handle: ReturnType<TivanoCodeProvider["start"]>;
    const finished = new Promise<void>((resolve) => {
      handle = provider.start(turnContext(workspace), {
        onChunk: () => {},
        onApproval: () => {},
        onQuestion: (request) => { question = request; },
        onTodos: (next) => { todos = next; },
        onDone: () => resolve(),
        onError: () => resolve(),
      });
    });
    await finished;
    handle!.answer?.("ask-1", { q1: ["Yes"] }, { q1: "written note" });
    handle!.answer?.("ask-1", {}, {});
    expect(question?.providerKey).toBe("ask-1");
    expect(question?.questions[0]?.choices).toEqual([{ label: "Yes", detail: "affirmative" }]);
    expect(todos).toEqual([
      { text: "inspect", status: "done" },
      { text: "implement", status: "active" },
      { text: "verify", status: "pending" },
    ]);
    const sent = channels[0]!.sent.filter((row) => row.type === "extension_ui_response");
    expect(sent[0]).toMatchObject({ id: "ask-1", answers: { q1: ["Yes"] }, written: { q1: "written note" } });
    expect(sent[1]).toMatchObject({ id: "ask-1", cancelled: true });
    await provider.dispose();
  });
});


