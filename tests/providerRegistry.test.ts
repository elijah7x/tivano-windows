// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// ProviderRegistry/ThreadRuntime per-chat ownership: independent adapters
// are routed by the thread's stored provider and can hold live turns side by
// side. All providers here are synthetic in-process test doubles.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Engine, EngineError } from "../src/main/engine";
import { Store } from "../src/main/store";
import { composeProviderAdapters } from "../src/main/providerRegistry";
import type {
  ProviderAdapter,
  ProviderCallbacks,
  ProviderTurnHandle,
  TurnContext,
} from "../src/main/provider";
import type { CodexModelOption } from "../src/shared/types";

const dirs: string[] = [];
function freshRoot(): string {
  const d = mkdtempSync(join(tmpdir(), "tivano-provider-registry-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

class RecordingAdapter implements ProviderAdapter {
  readonly starts: TurnContext[] = [];
  readonly ended: string[] = [];
  readonly descriptor: ProviderAdapter["descriptor"];

  constructor(
    id: string,
    label: string,
    mode: ProviderAdapter["descriptor"]["mode"] = "mock",
    compact = false,
  ) {
    this.descriptor = { id, label, mode, synthetic: true, ...(compact ? { compact: true } : {}) };
  }

  start(context: TurnContext, _callbacks: ProviderCallbacks): ProviderTurnHandle {
    this.starts.push(context);
    return {
      cancel: () => {},
      resume: () => {},
    };
  }

  endSession(localThreadId: string): void {
    this.ended.push(localThreadId);
  }

  hasSession(localThreadId: string): boolean {
    return this.starts.some((start) => start.threadId === localThreadId);
  }

  async dispose() {
    return { children: [], orphanedPending: 0 };
  }
}

class CatalogRecordingAdapter extends RecordingAdapter {
  readonly catalogCalls: string[] = [];

  constructor(
    id: string,
    label: string,
    mode: ProviderAdapter["descriptor"]["mode"],
    private readonly models: CodexModelOption[],
  ) {
    super(id, label, mode);
  }

  async modelCatalog() {
    this.catalogCalls.push("modelCatalog");
    return this.models;
  }
}

function makeEngine(root: string, adapter: ProviderAdapter): { store: Store; engine: Engine } {
  const store = new Store(root);
  store.open();
  const engine = new Engine(store, adapter, root, "0.0.0-test");
  return { store, engine };
}

describe("composeProviderAdapters", () => {
  it("stores each chat's provider and runs different providers side by side", () => {
    const root = freshRoot();
    const codex = new RecordingAdapter("codex-fixture", "Codex fixture");
    const claude = new RecordingAdapter("claude-fixture", "Claude fixture");
    const registry = composeProviderAdapters("codex", [
      { id: "codex", adapter: codex, label: "Codex fixture" },
      { id: "claude", adapter: claude, label: "Claude fixture" },
    ]);
    const { store, engine } = makeEngine(root, registry);

    const first = engine.createThread(null, "first", { provider: "codex" });
    const second = engine.createThread(null, "second", { provider: "claude" });
    expect(first.provider).toBe("codex");
    expect(second.provider).toBe("claude");

    engine.sendTurn(first.id, "run on codex");
    engine.sendTurn(second.id, "run on claude");

    expect(codex.starts).toHaveLength(1);
    expect(claude.starts).toHaveLength(1);
    expect(codex.starts[0]).toMatchObject({
      threadId: first.id,
      providerId: "codex",
    });
    expect(codex.starts[0]?.prompt).toContain("run on codex");
    expect(claude.starts[0]).toMatchObject({
      threadId: second.id,
      providerId: "claude",
    });
    expect(claude.starts[0]?.prompt).toContain("run on claude");
    const threads = engine.snapshot().threads;
    expect(threads.find((t) => t.id === first.id)?.turn?.status).toBe("running");
    expect(threads.find((t) => t.id === second.id)?.turn?.status).toBe("running");

    engine.shutdown();
    store.close();
  });

  it("persists provider identity across store reopen", () => {
    const root = freshRoot();
    const codex = new RecordingAdapter("codex-fixture", "Codex fixture");
    const claude = new RecordingAdapter("claude-fixture", "Claude fixture");
    const registry = composeProviderAdapters("codex", [
      { id: "codex", adapter: codex },
      { id: "claude", adapter: claude },
    ]);
    const { store, engine } = makeEngine(root, registry);
    const thread = engine.createThread(null, "provider", { provider: "claude" });
    store.flushNow();
    store.close();

    const reopened = new Store(root);
    reopened.open();
    expect(reopened.state.threads.find((t) => t.id === thread.id)?.provider).toBe("claude");
    reopened.close();
  });

  it("fails closed for an unregistered provider instead of substituting the default", () => {
    const root = freshRoot();
    const codex = new RecordingAdapter("codex-fixture", "Codex fixture");
    const registry = composeProviderAdapters("codex", [
      { id: "codex", adapter: codex },
    ]);
    const { store, engine } = makeEngine(root, registry);
    expect(() => engine.createThread(null, "bad", { provider: "claude" })).toThrow(EngineError);
    expect(codex.starts).toHaveLength(0);
    store.close();
  });

  it("allows a pre-start provider switch and locks the provider once a turn started", () => {
    const root = freshRoot();
    const codex = new RecordingAdapter("codex-fixture", "Codex fixture");
    const claude = new RecordingAdapter("claude-fixture", "Claude fixture");
    const registry = composeProviderAdapters("codex", [
      { id: "codex", adapter: codex },
      { id: "claude", adapter: claude },
    ]);
    const { store, engine } = makeEngine(root, registry);
    const thread = engine.createThread(null, "switch", { provider: "codex" });

    engine.setThreadModel(thread.id, null, null, null, undefined, true, "claude");
    expect(engine.snapshot().threads.find((t) => t.id === thread.id)?.provider).toBe("claude");
    engine.sendTurn(thread.id, "start after switching");
    expect(claude.starts).toHaveLength(1);
    expect(codex.starts).toHaveLength(0);
    expect(() =>
      engine.setThreadModel(thread.id, null, null, null, undefined, true, "codex"),
    ).toThrow(/provider is locked/);

    engine.shutdown();
    store.close();
  });

  it("resolves models:list against the requested provider rather than the Codex catalog", async () => {
    const root = freshRoot();
    const codex = new CatalogRecordingAdapter("codex-fixture", "Codex fixture", "codex", [
      { id: "codex-synthetic", name: "Codex Synthetic", efforts: ["low"], isDefault: true },
    ]);
    const opencode = new CatalogRecordingAdapter("opencode-fixture", "OpenCode fixture", "acp", [
      { id: "opencode/synthetic-large", name: "OpenCode Synthetic Large", efforts: ["medium"], isDefault: true },
    ]);
    const registry = composeProviderAdapters("codex", [
      { id: "codex", adapter: codex },
      { id: "opencode", adapter: opencode },
    ]);
    const { store, engine } = makeEngine(root, registry);

    const openCatalog = await engine.codexModels("opencode");
    expect(openCatalog).toMatchObject({
      state: "ready",
      models: [{ id: "opencode/synthetic-large" }],
    });
    expect(opencode.catalogCalls).toHaveLength(1);
    expect(codex.catalogCalls).toHaveLength(0);

    const codexCatalog = await engine.codexModels("codex");
    expect(codexCatalog).toMatchObject({
      state: "ready",
      models: [{ id: "codex-synthetic" }],
    });
    expect(codex.catalogCalls).toHaveLength(1);
    engine.shutdown();
    store.close();
  });

  it("reports compaction as a per-provider capability in provider options", () => {
    const codex = new RecordingAdapter("codex-fixture", "Codex fixture", "codex", true);
    const zcode = new RecordingAdapter("zcode-fixture", "ZCode fixture");
    const registry = composeProviderAdapters("codex", [
      { id: "codex", adapter: codex },
      { id: "zcode", adapter: zcode },
    ]);
    const options = registry.providerOptions();
    expect(options.find((option) => option.id === "codex")?.supportsCompact).toBe(true);
    expect(options.find((option) => option.id === "zcode")?.supportsCompact).toBeUndefined();
  });

  it("routes session cleanup to the adapter that owns the thread", () => {
    const root = freshRoot();
    const codex = new RecordingAdapter("codex-fixture", "Codex fixture");
    const claude = new RecordingAdapter("claude-fixture", "Claude fixture");
    const registry = composeProviderAdapters("codex", [
      { id: "codex", adapter: codex },
      { id: "claude", adapter: claude },
    ]);
    const first: TurnContext = { prompt: "one", threadId: "thread-one", turnId: "turn-one", providerId: "codex" };
    const second: TurnContext = { prompt: "two", threadId: "thread-two", turnId: "turn-two", providerId: "claude" };
    const callbacks: ProviderCallbacks = {
      onChunk: () => {},
      onApproval: () => {},
      onDone: () => {},
      onError: () => {},
    };
    registry.start(first, callbacks);
    registry.start(second, callbacks);
    registry.endSession?.("thread-two");
    expect(claude.ended).toEqual(["thread-two"]);
    expect(codex.ended).toEqual([]);
  });
});
