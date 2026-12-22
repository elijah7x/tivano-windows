// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-01.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-42: new chats and Quick chat start from a sub-agent preset — its
// lead model and sub-agents; a deleted preset falls back to (and resets
// the default to) Last selection; an unavailable preset uses Last
// selection until it returns.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const ipcHandlers = new Map<string, (event: unknown, raw: unknown) => unknown>();
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, raw: unknown) => unknown) => {
      ipcHandlers.set(channel, fn);
    },
    removeHandler: (channel: string) => {
      ipcHandlers.delete(channel);
    },
  },
  shell: { openExternal: async () => {}, openPath: async () => "", showItemInFolder: () => {} },
  clipboard: { writeText: () => {} },
}));
import { Engine } from "../src/main/engine";
import { registerIpc } from "../src/main/ipc";
import { ClientStore } from "../src/renderer/client";
import { MockProvider } from "../src/main/mockProvider";
import { ProjectRuntimePaths } from "../src/main/projectRuntimePaths";
import type { GitService } from "../src/main/gitService";
import { Store } from "../src/main/store";
import { newHydraPair } from "../src/shared/hydra";
import { encodeThreadMentionToken, extractThreadMentions } from "../src/shared/fileMention";
import { requestValidators } from "../src/shared/ipc";
import type { AppEvent } from "../src/shared/ipc";
import {
  newChatPresetChoices,
  newChatPresetStatus,
  newChatPresetTitle,
  newChatProviderAvailable,
  prunedNewChatDefault,
  resolveNewChatPreset,
} from "../src/shared/newChatDefault";

const roots: string[] = [];
afterEach(() => {
  ipcHandlers.clear();
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function make(provider = new MockProvider({ tickMs: 1 })) {
  const root = mkdtempSync(join(tmpdir(), "tivano-p242-"));
  roots.push(root);
  const store = new Store(root);
  store.open();
  const engine = new Engine(store, provider, root, "0.0.0-test");
  return { store, engine, root };
}

function fakeQuickWorktrees(dataRoot: string): Pick<
  GitService,
  | "worktreeCheck"
  | "worktreeAdd"
  | "worktreeRemove"
  | "branches"
  | "switchBranch"
  | "createBranch"
  | "renameBranch"
  | "hydraCapture"
  | "hydraCopyAdd"
  | "hydraEndTree"
  | "hydraLand"
  | "hydraCopyRemove"
  | "hydraReviewDiff"
  | "autoWorktreeEligibility"
> {
  const fail = { kind: "unavailable" as const, reason: "stub" };
  return {
    autoWorktreeEligibility: async () => "eligible",
    worktreeCheck: async (_projectId, name) => ({ kind: "ok" as const, name }),
    worktreeAdd: async (projectId) => {
      const parent = join(dataRoot, "worktrees", projectId);
      mkdirSync(parent, { recursive: true });
      const dir = mkdtempSync(join(parent, "wt-quick-"));
      writeFileSync(join(dir, "synthetic.txt"), "one\n");
      return { kind: "created" as const, directory: realpathSync(dir), branch: "quick" };
    },
    worktreeRemove: async () => fail,
    branches: async () => fail,
    switchBranch: async () => fail,
    createBranch: async () => fail,
    renameBranch: async () => fail,
    hydraCapture: async () => ({ kind: "captured" as const, tree: "0".repeat(40), commit: "1".repeat(40) }),
    hydraCopyAdd: async () => fail,
    hydraEndTree: async () => ({ kind: "ok" as const, tree: "2".repeat(40) }),
    hydraLand: async () => ({ kind: "landed" as const, files: [], conflicts: [] }),
    hydraCopyRemove: async () => ({ kind: "removed" as const }),
    hydraReviewDiff: async () => fail,
  };
}

const preset = () => ({
  ...newHydraPair("codex"),
  name: "Synthetic team",
  orchestratorModel: "mock-lead",
  orchestratorEffort: "high",
});

describe("P2-42 new-chat preset helpers", () => {
  const ctx = { hydraOn: true, providerId: "codex" };

  it("resolves only a saved preset on the running provider with Hydra on", () => {
    const p = preset();
    const other = { ...newHydraPair("other-provider"), name: "Elsewhere" };
    expect(resolveNewChatPreset(p.id, [p, other], ctx)).toBe(p);
    expect(resolveNewChatPreset(undefined, [p], ctx)).toBeUndefined();
    expect(resolveNewChatPreset("gone", [p], ctx)).toBeUndefined();
    expect(resolveNewChatPreset(other.id, [p, other], ctx)).toBeUndefined();
    expect(resolveNewChatPreset(p.id, [p], { ...ctx, hydraOn: false })).toBeUndefined();
    expect(newChatPresetChoices([p, other], ctx)).toEqual([p]);
    expect(newChatPresetChoices([p], { ...ctx, hydraOn: false })).toEqual([]);
  });

  it("reports Last selection, active and unavailable", () => {
    const p = preset();
    expect(newChatPresetStatus(undefined, [p], ctx)).toBe("last");
    expect(newChatPresetStatus(p.id, [p], ctx)).toBe("active");
    expect(newChatPresetStatus(p.id, [p], { ...ctx, providerId: "other-provider" })).toBe("unavailable");
    expect(newChatPresetStatus("gone", [p], ctx)).toBe("unavailable");
  });

  it("prunes only a deleted preset", () => {
    const p = preset();
    expect(prunedNewChatDefault(p.id, [p])).toBe(p.id);
    expect(prunedNewChatDefault(p.id, [])).toBeUndefined();
    expect(prunedNewChatDefault(undefined, [p])).toBeUndefined();
  });

  it("titles a preset by name, else by its models", () => {
    const any = (prov: string) => `Any ${prov} model`;
    const self = (lead: string) => `${lead} + itself`;
    expect(newChatPresetTitle(preset(), any, self)).toBe("Synthetic team");
    const unnamed = { ...preset(), name: undefined };
    expect(newChatPresetTitle(unnamed, any, self)).toContain("mock-lead");
  });
});

describe("P2-42 engine: new chats start from the default preset", () => {
  it("seeds a user-made new chat with the preset's lead model and sub-agents", () => {
    const { engine, store } = make();
    const p = preset();
    engine.setSettings({ hydraPairs: [p], subagentModeDefault: "same" });
    engine.setSettings({ newThreadDefaultPairId: p.id });
    const t = engine.createThread(null, "new", { newChatDefault: true });
    expect(t.hydraEnabled).toBe(true);
    expect(t.hydraPairId).toBe(p.id);
    expect(t.subagentMode).toBe("preset");
    expect(t.codexModel).toBe("mock-lead");
    expect(t.codexEffort).toBe("high");
    // Internal creates (helpers, imports) keep their own seeding.
    const plain = engine.createThread(null, "plain");
    expect(plain.hydraPairId).toBeUndefined();
    expect(plain.codexModel).toBeUndefined();
    store.close();
  });

  it("uses Last selection when no preset is chosen", () => {
    const { engine, store } = make();
    const p = preset();
    engine.setSettings({ hydraPairs: [p], lastHydraPairId: p.id });
    const t = engine.createThread(null, "new", { newChatDefault: true });
    expect(t.hydraPairId).toBe(p.id);
    expect(t.codexModel).toBeUndefined();
    store.close();
  });

  it("checks Last-selection pair availability before inheriting it", () => {
    const { engine, store } = make();
    const p = preset();
    engine.setSettings({ hydraPairs: [p], lastHydraPairId: p.id });
    expect(engine.createThread(null, "new", { newChatDefault: true }).hydraPairId).toBe(p.id);

    engine.setSettings({ hydraEnabled: false });
    expect(engine.createThread(null, "new", { newChatDefault: true }).hydraPairId).toBeUndefined();

    engine.setSettings({
      hydraEnabled: true,
      hydraPairs: [{ ...p, provider: "other-provider" }],
    });
    expect(engine.createThread(null, "new", { newChatDefault: true }).hydraPairId).toBeUndefined();

    engine.setSettings({ hydraPairs: [p] });
    expect(engine.createThread(null, "new", { newChatDefault: true }).hydraPairId).toBe(p.id);
    store.close();
  });

  it("a deleted preset resets the default to Last selection", () => {
    const { engine, store, root } = make();
    const p = preset();
    engine.setSettings({
      hydraPairs: [p],
      newThreadDefaultPairId: p.id,
      lastHydraPairId: p.id,
      lastNewChatPairId: p.id,
    });
    expect(engine.snapshot().settings.newThreadDefaultPairId).toBe(p.id);
    engine.setSettings({ hydraPairs: [] });
    expect(engine.snapshot().settings.newThreadDefaultPairId).toBeUndefined();
    expect(engine.snapshot().settings.lastHydraPairId).toBeUndefined();
    expect(engine.snapshot().settings.lastNewChatPairId).toBeUndefined();
    const t = engine.createThread(null, "new", { newChatDefault: true });
    expect(t.hydraPairId).toBeUndefined();
    expect(t.codexModel).toBeUndefined();
    // An unknown id is never stored.
    engine.setSettings({ newThreadDefaultPairId: "synthetic-missing" });
    expect(engine.snapshot().settings.newThreadDefaultPairId).toBeUndefined();
    store.close();
    const reopened = new Store(root);
    reopened.open();
    expect(reopened.state.settings.newThreadDefaultPairId).toBeUndefined();
    reopened.close();
  });

  it("an unavailable preset uses Last selection until it returns", () => {
    const { engine, store } = make();
    const p = { ...preset(), provider: "other-provider" };
    engine.setSettings({ hydraPairs: [p], newThreadDefaultPairId: p.id });
    const off = engine.createThread(null, "new", { newChatDefault: true });
    expect(off.hydraPairId).toBeUndefined();
    expect(off.codexModel).toBeUndefined();
    // The choice is kept, not cleared, while unavailable.
    expect(engine.snapshot().settings.newThreadDefaultPairId).toBe(p.id);
    engine.setSettings({ hydraPairs: [{ ...p, provider: "codex" }] });
    const back = engine.createThread(null, "new", { newChatDefault: true });
    expect(back.hydraPairId).toBe(p.id);
    expect(back.codexModel).toBe("mock-lead");
    // Hydra switched off also falls back.
    engine.setSettings({ hydraEnabled: false });
    const noHydra = engine.createThread(null, "new", { newChatDefault: true });
    expect(noHydra.hydraPairId).toBeUndefined();
    store.close();
  });

  it("persists the default across a reopen", () => {
    const { engine, store, root } = make();
    const p = preset();
    engine.setSettings({ hydraPairs: [p], newThreadDefaultPairId: p.id });
    store.close();
    const reopened = new Store(root);
    reopened.open();
    expect(reopened.state.settings.newThreadDefaultPairId).toBe(p.id);
    reopened.close();
    void engine;
  });
});

describe("P2-42 Quick chat: picks a preset or a plain model", () => {
  it("a picked preset wins over the default; a picked model skips it", () => {
    const { engine, store } = make();
    const a = preset();
    const b = { ...preset(), name: "Second team", orchestratorModel: "mock-other" };
    engine.setSettings({ hydraPairs: [a, b], newThreadDefaultPairId: a.id });
    const picked = engine.createThread(null, undefined, {
      newChatDefault: true,
      presetPairId: b.id,
    });
    expect(picked.hydraPairId).toBe(b.id);
    expect(picked.codexModel).toBe("mock-other");
    const model = engine.createThread(null, undefined, {
      newChatDefault: true,
      presetPairId: null,
    });
    expect(model.codexModel).toBeUndefined();
    expect(model.subagentMode).not.toBe("preset");
    const deleted = engine.createThread(null, undefined, {
      newChatDefault: true,
      presetPairId: "synthetic-deleted",
    });
    expect(deleted.hydraPairId).toBeUndefined();
    store.close();
  });

  it("an unresolvable picked preset falls back to Last selection", () => {
    const { engine, store } = make();
    const fallback = preset();
    const savedDefault = {
      ...preset(),
      name: "Saved default team",
      orchestratorModel: "mock-default",
    };
    const elsewhere = {
      ...preset(),
      name: "Elsewhere team",
      provider: "other-provider",
    };
    engine.setSettings({
      hydraEnabled: true,
      hydraPairs: [fallback, savedDefault, elsewhere],
      newThreadDefaultPairId: savedDefault.id,
      lastHydraPairId: fallback.id,
    });

    const deleted = engine.createThread(null, undefined, {
      newChatDefault: true,
      presetPairId: "synthetic-deleted",
    });
    expect(deleted.hydraPairId).toBe(fallback.id);
    expect(deleted.hydraPairId).not.toBe(savedDefault.id);

    const unavailable = engine.createThread(null, undefined, {
      newChatDefault: true,
      presetPairId: elsewhere.id,
    });
    expect(unavailable.hydraPairId).toBe(fallback.id);
    expect(unavailable.hydraPairId).not.toBe(savedDefault.id);

    const noPreset = engine.createThread(null, undefined, {
      newChatDefault: true,
      presetPairId: null,
    });
    expect(noPreset.hydraPairId).toBeUndefined();

    const plain = engine.createThread(null, undefined, {
      newChatDefault: true,
      presetPairId: null,
      quickModelId: "mock-plain",
    });
    expect(plain.hydraPairId).toBeUndefined();
    expect(plain.codexModel).toBe("mock-plain");
    store.close();
  });

  it("the IPC schemas accept the new fields", () => {
    expect(() =>
      requestValidators["quick:send"]({
        text: "hi",
        openApp: false,
        model: null,
        pairId: "p-1",
        plan: true,
        attachments: [{ name: "note.txt", data: new Uint8Array([1, 2, 3]) }],
        downloadIds: ["1:0:abc"],
      }),
    ).not.toThrow();
    expect(() =>
      requestValidators["quick:send"]({
        text: "hi",
        openApp: false,
        downloadIds: Array.from({ length: 9 }, (_, i) => `dl-${i}`),
      }),
    ).toThrow();
    expect(() =>
      requestValidators["quick:send"]({
        text: "hi",
        openApp: false,
        downloadIds: ["x".repeat(61)],
      }),
    ).toThrow();
    expect(() =>
      requestValidators["quick:send"]({ text: "", openApp: false }),
    ).not.toThrow();
    expect(() =>
      requestValidators["quick:resize"]({ height: 180 }),
    ).not.toThrow();
    expect(() =>
      requestValidators["quick:resize"]({ height: 760 }),
    ).not.toThrow();
    expect(() =>
      requestValidators["quick:resize"]({ height: 761 }),
    ).toThrow();
    expect(() =>
      requestValidators["quick:picker"]({ open: true }),
    ).not.toThrow();
    expect(() =>
      requestValidators["quick:expand"]({ text: "hi", model: "gpt-plain", pairId: null, downloadIds: ["1:0:abc"] }),
    ).not.toThrow();
    expect(() =>
      requestValidators["quick:expand"]({ text: "hi", downloadIds: [""] }),
    ).toThrow();
    expect(() =>
      requestValidators["settings:set"]({ newThreadDefaultPairId: null }),
    ).not.toThrow();
  });
});


describe("P0-21 quick chat thread references", () => {
  it("thread mention tokens rewrite into the frozen model-readable form", () => {
    const id = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const token = encodeThreadMentionToken(id, "A [test]\nchat");
    expect(token).toBe(`@[A (test) chat](tivano://thread/${id})`);
    const extracted = extractThreadMentions(`compare ${token} please`);
    expect(extracted.mentions).toEqual([{ threadId: id, title: "A (test) chat" }]);
    expect(extracted.rewrittenText).toBe("compare 「A (test) chat」(thread: aaaaaaaa) please");
  });

  it("sendTurn resolves a referenced chat into the provider prompt", () => {
    const provider = new MockProvider({ tickMs: 1 });
    const prompts: string[] = [];
    const start = provider.start.bind(provider);
    vi.spyOn(provider, "start").mockImplementation((ctx, cb) => {
      prompts.push(ctx.prompt);
      return start(ctx, cb);
    });
    const { engine, store } = make(provider);
    try {
      const target = engine.createThread(null, "synthetic target");
      engine.sendTurn(target.id, "the target chat says the release gate is green");
      const source = engine.createThread(null, "synthetic source");
      const token = encodeThreadMentionToken(target.id, "Release target");
      engine.sendTurn(source.id, `use ${token} as context`);
      expect(prompts).toHaveLength(2);
      const wire = prompts[1]!;
      expect(wire).toContain("<referenced_threads>");
      expect(wire).toContain(`<referenced_thread id="${target.id}"`);
      expect(wire).toContain("User: the target chat says the release gate is green");
      expect(wire).toContain(`「Release target」(thread: ${target.id.slice(0, 8)}) as context`);
      expect(wire).not.toContain("tivano://thread/");
      const user = engine.snapshot().threads.find((t) => t.id === source.id)?.messages.find((m) => m.role === "user");
      expect(user?.content).toContain("tivano://thread/");
    } finally {
      engine.shutdown();
      store.close();
    }
  });
});

describe("P2-42 quick:send and Codex availability", () => {
  it("routes quick:toggle to the main-owned panel toggle", async () => {
    const { engine, store } = make();
    let toggles = 0;
    const unreg = registerIpc({
      engine,
      allowedUrl: "file:///app/index.html",
      broadcast: () => {},
      quick: {
        show: () => {},
        hide: () => {},
        toggle: () => {
          toggles += 1;
        },
        expand: () => {},
        isVisible: () => false,
      },
      focusWindow: () => {},
    });
    const event = {
      sender: { isDestroyed: () => false },
      senderFrame: { url: "file:///app/index.html" },
    };
    try {
      await ipcHandlers.get("quick:toggle")!(event, {});
      expect(toggles).toBe(1);
    } finally {
      unreg();
      engine.shutdown();
      store.close();
    }
  });

  it("keeps Quick chat no-preset/plain sends non-preset while automatic follows the saved default", async () => {
    const { engine, store } = make();
    const pair = preset();
    engine.setSettings({
      hydraEnabled: true,
      hydraPairs: [pair],
      newThreadDefaultPairId: pair.id,
      lastHydraPairId: pair.id,
      lastNewChatPairId: pair.id,
    });
    const unreg = registerIpc({
      engine,
      allowedUrl: "file:///app/index.html",
      broadcast: () => {},
      quick: { show: () => {}, hide: () => {}, expand: () => {}, isVisible: () => true },
      focusWindow: () => {},
    });
    const event = {
      sender: { isDestroyed: () => false },
      senderFrame: { url: "file:///app/index.html" },
    };
    try {
      await ipcHandlers.get("quick:send")!(event, {
        text: "synthetic plain model",
        openApp: false,
        model: "gpt-plain",
        pairId: null,
      });
      await ipcHandlers.get("quick:send")!(event, {
        text: "synthetic automatic",
        openApp: false,
      });
      await ipcHandlers.get("quick:send")!(event, {
        text: "synthetic no preset",
        openApp: false,
        model: null,
        pairId: null,
      });
      await ipcHandlers.get("quick:send")!(event, {
        text: "synthetic explicit preset",
        openApp: false,
        model: null,
        pairId: pair.id,
      });
      const threads = engine.snapshot().threads;
      expect(threads).toHaveLength(4);
      expect(threads[0]!.codexModel).toBe("gpt-plain");
      expect(threads[0]!.hydraPairId).toBeUndefined();
      expect(threads[0]!.subagentMode).toBeUndefined();
      expect(threads[1]!.hydraPairId).toBe(pair.id);
      expect(threads[1]!.subagentMode).toBe("preset");
      expect(threads[2]!.hydraPairId).toBeUndefined();
      expect(threads[2]!.subagentMode).toBeUndefined();
      expect(threads[3]!.hydraPairId).toBe(pair.id);
      expect(threads[3]!.subagentMode).toBe("preset");
      expect(engine.snapshot().settings.lastHydraPairId).toBe(pair.id);
      expect(engine.snapshot().settings.lastNewChatPairId).toBe(pair.id);
    } finally {
      unreg();
      engine.shutdown();
      store.close();
    }
  });

  it("seeds the picked model in the first thread event and expands into that new chat", async () => {
    const { engine, store } = make();
    const pair = preset();
    engine.setSettings({
      hydraEnabled: true,
      hydraPairs: [pair],
      newThreadDefaultPairId: pair.id,
      lastHydraPairId: pair.id,
      lastNewChatPairId: pair.id,
    });
    const events: AppEvent[] = [];
    const order: string[] = [];
    const offEvents = engine.onEvent((e) => {
      events.push(e);
      if (e.type === "thread-added") order.push(`added:${e.thread.codexModel ?? "none"}`);
    });
    let expanded = "";
    const unreg = registerIpc({
      engine,
      allowedUrl: "file:///app/index.html",
      broadcast: () => {},
      quick: {
        show: () => {},
        hide: () => {},
        expand: (text) => {
          expanded = text;
          order.push("expand");
        },
        isVisible: () => true,
      },
      focusWindow: () => {},
    });
    const event = {
      sender: { isDestroyed: () => false },
      senderFrame: { url: "file:///app/index.html" },
    };
    try {
      await ipcHandlers.get("quick:send")!(event, {
        text: "synthetic explicit send",
        openApp: false,
        model: "gpt-first-event",
        pairId: null,
      });
      const sent = events.find((e): e is Extract<AppEvent, { type: "thread-added" }> => e.type === "thread-added");
      expect(sent?.thread.codexModel).toBe("gpt-first-event");
      expect(sent?.thread.hydraPairId).toBeUndefined();
      expect(sent?.thread.subagentMode).not.toBe("preset");

      await ipcHandlers.get("quick:expand")!(event, {
        text: "synthetic expand draft",
        model: "gpt-expanded",
        pairId: null,
      });
      expect(expanded).toBe("synthetic expand draft");
      const expandedThread = engine.snapshot().threads.find((t) => t.codexModel === "gpt-expanded");
      expect(expandedThread).toBeDefined();
      expect(expandedThread?.hydraPairId).toBeUndefined();
      expect(order).toContain("added:gpt-expanded");
      expect(order.indexOf("added:gpt-expanded")).toBeLessThan(order.indexOf("expand"));
    } finally {
      offEvents();
      unreg();
      engine.shutdown();
      store.close();
    }
  });

  it("P0-21 quick send carries plan mode and attachment bytes into the new chat", async () => {
    const { engine, store } = make();
    let stagedFiles: { name: string; size: number }[] = [];
    let pickerOpen: boolean | null = null;
    const unreg = registerIpc({
      engine,
      allowedUrl: "file:///app/index.html",
      broadcast: () => {},
      quick: {
        show: () => {},
        hide: () => {},
        expand: () => {},
        isVisible: () => true,
        setFilePickerOpen: (open) => {
          pickerOpen = open;
        },
      },
      attachments: {
        pick: async () => ({ attached: [], dropped: 0, canceled: true }),
        addBlobs: async (threadId, files) => {
          stagedFiles = files.map((f) => ({ name: f.name, size: f.data.byteLength }));
          return engine.addAttachments(
            threadId,
            files.map((f, i) => ({
              id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
              name: f.name,
              size: f.data.byteLength,
              path: `synthetic-library/${f.name}`,
            })),
          );
        },
        addPaths: async () => ({ attached: [], dropped: 0 }),
        read: () => undefined,
        remove: () => {},
      },
    });
    const event = {
      sender: { isDestroyed: () => false },
      senderFrame: { url: "file:///app/index.html" },
    };
    try {
      await ipcHandlers.get("quick:picker")!(event, { open: true });
      expect(pickerOpen).toBe(true);
      await ipcHandlers.get("quick:send")!(event, {
        text: "",
        openApp: false,
        plan: true,
        attachments: [{ name: "quick-note.txt", data: new Uint8Array([104, 105]) }],
      });
      const thread = engine.snapshot().threads[0];
      expect(thread).toBeDefined();
      expect(thread?.interactionMode).toBe("plan");
      expect(stagedFiles).toEqual([{ name: "quick-note.txt", size: 2 }]);
      const user = thread?.messages.find((m) => m.role === "user");
      expect(user?.attachments).toEqual([
        { id: "00000000-0000-4000-8000-000000000001", name: "quick-note.txt", size: 2 },
      ]);
    } finally {
      unreg();
      engine.shutdown();
      store.close();
    }
  });

  it("opens the full chat with its notice and restored draft when a quick turn cannot start", async () => {
    const provider = new MockProvider({ tickMs: 1 });
    Object.defineProperty(provider, "descriptor", {
      value: { ...provider.descriptor, mode: "codex" },
    });
    const { engine, store } = make(provider);
    const prior = engine.createThread(null, "prior chat");
    engine.selectThread(prior.id);
    let hidden = false;
    let focusCount = 0;
    const removed: string[] = [];
    const events: AppEvent[] = [];
    const offEvents = engine.onEvent((e) => events.push(e));
    const unreg = registerIpc({
      engine,
      allowedUrl: "file:///app/index.html",
      broadcast: () => {},
      quick: {
        show: () => {},
        hide: () => {
          hidden = true;
        },
        expand: () => {},
        isVisible: () => true,
      },
      focusWindow: () => {
        focusCount += 1;
      },
      attachments: {
        pick: async () => ({ attached: [], dropped: 0, canceled: true }),
        addBlobs: async (threadId, files) =>
          engine.addAttachments(
            threadId,
            files.map((f, i) => ({
              id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
              name: f.name,
              size: f.data.byteLength,
              path: `synthetic-library/${f.name}`,
            })),
          ),
        addPaths: async () => ({ attached: [], dropped: 0 }),
        read: () => undefined,
        remove: (threadId, id) => {
          removed.push(id);
          engine.removeAttachment(threadId, id);
        },
      },
    });
    const event = {
      sender: { isDestroyed: () => false },
      senderFrame: { url: "file:///app/index.html" },
    };
    try {
      const result = (await ipcHandlers.get("quick:send")!(event, {
        text: "synthetic unstarted send",
        openApp: false,
        attachments: [{ name: "quick-note.txt", data: new Uint8Array([104, 105]) }],
      })) as { threadId: string };
      const thread = engine.snapshot().threads.find((t) => t.id === result.threadId);
      expect(thread).toBeDefined();
      expect(thread?.messages.some((m) => m.role === "user")).toBe(false);
      expect(thread?.messages.some((m) => m.kind === "notice")).toBe(true);
      expect(engine.snapshot().selectedThreadId).toBe(thread?.id);
      expect(hidden).toBe(true);
      expect(focusCount).toBe(1);
      expect(removed).toEqual([]);
      expect(events.some((e) =>
        e.type === "turn-unsent" &&
        e.threadId === thread?.id &&
        e.text === "synthetic unstarted send" &&
        e.attachments?.some((a) => a.name === "quick-note.txt") === true,
      )).toBe(true);
    } finally {
      offEvents();
      unreg();
      engine.shutdown();
      store.close();
    }
  });

  it("resolves quick download ids in main only after the thread exists", async () => {
    const { engine, store } = make();
    const pathCalls: { threadId: string; paths: string[] }[] = [];
    const resolveCalls: string[] = [];
    const downloadPath = join(tmpdir(), "synthetic-quick-download.txt");
    let expandedAttachments: { id: string; name: string; size: number }[] | undefined;
    let expandKeepPanelOpen: boolean | undefined;
    let quickHideCount = 0;
    const focusCalls: ({ preserveQuickPanel?: boolean } | undefined)[] = [];
    const unreg = registerIpc({
      engine,
      allowedUrl: "file:///app/index.html",
      broadcast: () => {},
      quick: {
        show: () => {},
        hide: () => {
          quickHideCount += 1;
        },
        expand: (_text, attachments, _threadId, _command, opts) => {
          expandedAttachments = attachments;
          expandKeepPanelOpen = opts?.keepPanelOpen === true;
        },
        isVisible: () => true,
      },
      focusWindow: (opts) => {
        focusCalls.push(opts);
      },
      attachments: {
        pick: async () => ({ attached: [], dropped: 0, canceled: true }),
        addBlobs: async () => ({ attached: [], dropped: 0 }),
        addPaths: async (threadId, paths) => {
          pathCalls.push({ threadId, paths: [...paths] });
          return engine.addAttachments(
            threadId,
            paths.map((path, i) => ({
              id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
              name: "quick-download.txt",
              size: 7,
              path,
            })),
          );
        },
        read: () => undefined,
        remove: () => {},
      },
      downloads: {
        list: async () => [],
        resolve: (id) => {
          resolveCalls.push(id);
          return id === "dl-good" ? downloadPath : null;
        },
        reveal: async () => {},
      },
    });
    const event = {
      sender: { isDestroyed: () => false },
      senderFrame: { url: "file:///app/index.html" },
    };
    try {
      const sendResult = await ipcHandlers.get("quick:send")!(event, {
        text: "with download",
        openApp: true,
        downloadIds: ["dl-good", "dl-missing"],
      });
      expect(sendResult).toMatchObject({
        sent: true,
        failedDownloadIds: ["dl-missing"],
        leftOutDownloads: 1,
      });
      expect(quickHideCount).toBe(0);
      expect(focusCalls).toEqual([{ preserveQuickPanel: true }]);
      const sentThread = engine.snapshot().threads[0];
      expect(sentThread).toBeDefined();
      expect(resolveCalls).toEqual(["dl-good", "dl-missing"]);
      expect(pathCalls).toEqual([
        { threadId: sentThread!.id, paths: [downloadPath] },
      ]);
      expect(sentThread?.messages.find((m) => m.role === "user")?.attachments).toEqual([
        { id: "00000000-0000-4000-8000-000000000001", name: "quick-download.txt", size: 7 },
      ]);

      const expandResult = await ipcHandlers.get("quick:expand")!(event, {
        text: "expand with download",
        downloadIds: ["dl-good"],
      });
      expect(expandResult).toMatchObject({ failedDownloadIds: [], leftOutDownloads: 0 });
      expect(expandKeepPanelOpen).toBe(false);
      const expandThread = engine.snapshot().threads.find((t) => t.id !== sentThread!.id);
      expect(pathCalls[1]).toEqual({
        threadId: expandThread!.id,
        paths: [downloadPath],
      });
      expect(expandedAttachments).toEqual([
        { id: "00000000-0000-4000-8000-000000000001", name: "quick-download.txt", size: 7 },
      ]);

      const failedExpand = await ipcHandlers.get("quick:expand")!(event, {
        text: "expand missing download",
        downloadIds: ["dl-missing"],
      });
      expect(failedExpand).toMatchObject({
        failedDownloadIds: ["dl-missing"],
        leftOutDownloads: 1,
      });
      expect(expandKeepPanelOpen).toBe(true);
    } finally {
      unreg();
      engine.shutdown();
      store.close();
    }
  });

  it("removes the unused thread when every quick download is left out", async () => {
    const { engine, store } = make();
    const prior = engine.createThread(null);
    let quickHideCount = 0;
    let expandCalls = 0;
    const expandedTexts: string[] = [];
    const pathCalls: string[][] = [];
    const unreg = registerIpc({
      engine,
      allowedUrl: "file:///app/index.html",
      broadcast: () => {},
      quick: {
        show: () => {},
        hide: () => {
          quickHideCount += 1;
        },
        expand: (text) => {
          expandCalls += 1;
          expandedTexts.push(text);
        },
        isVisible: () => true,
      },
      attachments: {
        pick: async () => ({ attached: [], dropped: 0, canceled: true }),
        addBlobs: async () => ({ attached: [], dropped: 0 }),
        addPaths: async (_threadId, paths) => {
          pathCalls.push([...paths]);
          return { attached: [], dropped: 0 };
        },
        read: () => undefined,
        remove: () => {},
      },
      downloads: {
        list: async () => [],
        resolve: () => null,
        reveal: async () => {},
      },
    });
    const event = {
      sender: { isDestroyed: () => false },
      senderFrame: { url: "file:///app/index.html" },
    };
    try {
      const result = await ipcHandlers.get("quick:send")!(event, {
        text: "",
        openApp: false,
        downloadIds: ["dl-stale"],
      });
      expect(result).toMatchObject({
        threadId: null,
        sent: false,
        failedDownloadIds: ["dl-stale"],
        leftOutDownloads: 1,
      });
      expect(engine.snapshot().threads.map((t) => t.id)).toEqual([prior.id]);
      expect(engine.snapshot().selectedThreadId).toBe(prior.id);
      expect(pathCalls).toEqual([]);
      expect(quickHideCount).toBe(0);

      const expandResult = await ipcHandlers.get("quick:expand")!(event, {
        text: "",
        downloadIds: ["dl-stale"],
      });
      expect(expandResult).toMatchObject({
        threadId: null,
        sent: false,
        failedDownloadIds: ["dl-stale"],
        leftOutDownloads: 1,
      });
      expect(engine.snapshot().threads.map((t) => t.id)).toEqual([prior.id]);
      expect(engine.snapshot().selectedThreadId).toBe(prior.id);
      expect(expandCalls).toBe(0);
      expect(quickHideCount).toBe(0);

      const emptyExpand = (await ipcHandlers.get("quick:expand")!(event, {
        text: "",
      })) as { threadId: string | null };
      expect(emptyExpand).toMatchObject({
        sent: true,
        failedDownloadIds: [],
        leftOutDownloads: 0,
      });
      expect(emptyExpand.threadId).toBeTruthy();
      expect(expandCalls).toBe(1);
      expect(engine.snapshot().threads.some((t) => t.id === emptyExpand.threadId)).toBe(true);
      expect(engine.snapshot().selectedThreadId).toBe(emptyExpand.threadId);

      const planExpand = (await ipcHandlers.get("quick:expand")!(event, {
        text: "",
        plan: true,
      })) as { threadId: string | null };
      expect(planExpand).toMatchObject({
        sent: true,
        failedDownloadIds: [],
        leftOutDownloads: 0,
      });
      expect(planExpand.threadId).toBeTruthy();
      expect(expandCalls).toBe(2);
      expect(expandedTexts).toEqual(["", ""]);
      expect(engine.snapshot().threads.some((t) => t.id === planExpand.threadId)).toBe(true);
      expect(
        engine.snapshot().threads.find((t) => t.id === planExpand.threadId)?.interactionMode,
      ).toBe("plan");
    } finally {
      unreg();
      engine.shutdown();
      store.close();
    }
  });

  it("waits for the workspace-default worktree before a quick send starts", async () => {
    const root = mkdtempSync(join(tmpdir(), "tivano-p021-workspace-"));
    roots.push(root);
    const repoDir = join(root, "repo");
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, "synthetic.txt"), "one\n");
    const store = new Store(root);
    store.open();
    const paths = new ProjectRuntimePaths([], join(root, "grants.json"), root);
    const provider = new MockProvider({ tickMs: 1 });
    const workspaces: (string | undefined)[] = [];
    const start = provider.start.bind(provider);
    vi.spyOn(provider, "start").mockImplementation((ctx, cb) => {
      workspaces.push(ctx.workspace?.directory);
      return start(ctx, cb);
    });
    const engine = new Engine(store, provider, root, "0.0.0-test", paths);
    const { project } = engine.openUserDirectory(realpathSync(repoDir));
    engine.attachWorktrees(fakeQuickWorktrees(root));
    engine.setSettings({ defaultWorkspaceMode: "worktree" });
    engine.selectThread(engine.createThread(project.id).id);
    const expansions: { text: string; threadId?: string; hadWorktree: boolean; command?: string }[] = [];
    const unreg = registerIpc({
      engine,
      allowedUrl: "file:///app/index.html",
      broadcast: () => {},
      quick: {
        show: () => {},
        hide: () => {},
        expand: (text, _attachments, threadId, command) => {
          expansions.push({
            text,
            ...(threadId ? { threadId } : {}),
            hadWorktree: !!engine.snapshot().threads.find((t) => t.id === threadId)?.worktreeDir,
            ...(command ? { command: command.name } : {}),
          });
        },
        isVisible: () => true,
      },
      focusWindow: () => {},
    });
    const event = {
      sender: { isDestroyed: () => false },
      senderFrame: { url: "file:///app/index.html" },
    };
    // Exercise the real renderer-side handoff: quick send returns while
    // preparation is in flight, the draft rides quick-draft, and the
    // composer sends it only once the binding lands untouched.
    const client = new ClientStore(async (channel, payload) => {
      await Promise.resolve();
      const handler = ipcHandlers.get(channel);
      if (!handler) throw new Error(`missing test handler ${channel}`);
      return handler(event, payload);
    });
    client.hydrate(engine.snapshot(), client.beginHydration());
    const offEvents = engine.onEvent((e) => client.onBridgeEvent(e));
    try {
      await ipcHandlers.get("quick:send")!(event, {
        text: "synthetic worktree send",
        openApp: false,
      });
      let thread: import("../src/shared/types").ChatThread | undefined;
      for (let i = 0; i < 100; i += 1) {
        thread = engine.snapshot().threads.find((t) =>
          t.messages.some((m) => m.content === "synthetic worktree send"));
        if (thread) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(thread?.projectId).toBe(project.id);
      expect(thread?.worktreeDir).toBeDefined();
      expect(workspaces[0]).toBe(thread?.worktreeDir);
      expect(workspaces[0]).not.toBe(realpathSync(repoDir));

      // Frozen expand is deliberately different: the full chat comes
      // forward immediately while its default worktree continues preparing.
      await ipcHandlers.get("quick:expand")!(event, {
        text: "expand without waiting",
        command: {
          name: "compact",
          detail: "Summarize the conversation to free up context",
          isBuiltIn: true,
        },
      });
      expect(expansions).toHaveLength(1);
      expect(expansions[0]).toMatchObject({
        text: "expand without waiting",
        hadWorktree: false,
        command: "compact",
      });
      expect(expansions[0]?.threadId).toBeTruthy();
    } finally {
      offEvents();
      unreg();
      engine.shutdown();
      store.close();
    }
  });

  it("treats unconfigured, unsupported, or unknown Codex as unavailable for presets", () => {
    expect(newChatProviderAvailable("mock", undefined)).toBe(true);
    expect(newChatProviderAvailable("codex", { state: "fixture" })).toBe(true);
    expect(newChatProviderAvailable("codex", { state: "configured-unverified" })).toBe(false);
    expect(newChatProviderAvailable("codex", { state: "configured-unverified", auth: "unknown" })).toBe(false);
    expect(newChatProviderAvailable("codex", { state: "configured-unverified", auth: "signedOut" })).toBe(false);
    expect(newChatProviderAvailable("codex", { state: "configured-unverified", auth: "signedIn" })).toBe(true);
    expect(newChatProviderAvailable("codex", { state: "unsupported" })).toBe(false);
    expect(newChatProviderAvailable("codex", { state: "unconfigured" })).toBe(false);
    expect(newChatProviderAvailable("codex", undefined)).toBe(false);

    for (const state of ["unconfigured", "unsupported"] as const) {
      const provider = new MockProvider({ tickMs: 1 });
      Object.defineProperty(provider, "descriptor", {
        value: { ...provider.descriptor, mode: "codex" },
      });
      const { engine, store } = make(provider);
      engine.codexInfo = { state, protocolPin: "test", cliVersion: "unknown" };
      const pair = { ...newHydraPair("codex"), name: "Codex synthetic team" };
      engine.setSettings({
        hydraEnabled: true,
        hydraPairs: [pair],
        newThreadDefaultPairId: pair.id,
        lastHydraPairId: pair.id,
      });
      const thread = engine.createThread(null, undefined, { newChatDefault: true });
      expect(thread.hydraPairId, state).toBeUndefined();
      engine.shutdown();
      store.close();
    }
  });
});
