// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-59 offline coverage for the shared-runtime adapter. The channel is a
// synthetic in-memory peer; no provider network, real credential or child
// process is involved.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TivanoCodeProvider } from "../src/main/tivanoCodeProvider";
import type { TivanoCodeRuntimeChannel, TivanoCodeRuntimeHost } from "../src/main/tivanoCodeRuntimeHost";
import { TivanoCodeStore, type TivanoCodeProtector } from "../src/main/tivanoCodeStore";
import type { TivanoCodeEndpoint } from "../src/shared/tivanoCode";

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
  constructor(readonly sessionID: string, private readonly failPrompt = false) {}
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
        this.emit(this.failPrompt ? { type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "synthetic model failure" } } : { type: "message_end", message: { role: "assistant", usage: { inputTokens: 8, totalTokens: 12 } } });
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

function fixture(failPrompt = false) {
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
      const channel = new FakeChannel(sessionID, failPrompt);
      channels.push(channel);
      return channel as unknown as TivanoCodeRuntimeChannel;
    },
    shutdown: () => {},
  } as unknown as TivanoCodeRuntimeHost;
  const provider = new TivanoCodeProvider({ store, dataRoot: root, runtimeHost: host });
  return { root, workspace, store, provider, channels };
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

async function runTurn(provider: TivanoCodeProvider, workspace: string, model?: string, effort?: string): Promise<{ error: string; done: boolean }> {
  let error = "";
  let done = false;
  await new Promise<void>((resolve) => {
    provider.start(turnContext(workspace, model, effort), {
      onChunk: () => {},
      onApproval: () => {},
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

    await expect(provider.rollbackRemoving("thread-1", ["remove me", "remove me too"], 1)).resolves.toBe(channel.sessionID);
    const types = channel.requests.map((row) => row.type);
    expect(types).toContain("get_branch_messages");
    const branches = channel.requests.filter((row) => row.type === "branch");
    expect(branches.at(-1)?.entryId).toBe("entry-one");
  });

  it("fails the visible turn with terminal assistant error details instead of swallowing them", async () => {
    const { provider, workspace } = fixture(true);
    const result = await runTurn(provider, workspace);
    expect(result.done).toBe(false);
    expect(result.error).toContain("synthetic model failure");
  });});


