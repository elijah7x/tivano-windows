// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-18.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-14 access popover: frozen PermissionMenu rows and provider permission
// fallback (ComposerView.swift, Provider.swift, Library.swift @ v3.4.0).

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "../src/main/engine";
import { MockProvider } from "../src/main/mockProvider";
import type {
  ProviderAdapter,
  ProviderCallbacks,
  ProviderTurnHandle,
  TurnContext,
} from "../src/main/provider";
import { Store, emptyStore } from "../src/main/store";
import { validateStoreFile } from "../src/main/storeDoc";
import {
  RUNTIME_MODE_SYMBOL,
  RUNTIME_MODES,
  RuntimeModeMenuContent,
  RuntimeModePicker,
} from "../src/renderer/components/RuntimeModePicker";
import { LanguageContext } from "../src/renderer/locale";
import {
  runtimeModesForProvider,
  supportedRuntimeMode,
  type ChatThread,
  type LanguageId,
  type RuntimeMode,
} from "../src/shared/types";

const dirs: string[] = [];
function freshRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "tivano-p014-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function renderInLang(lang: LanguageId, node: React.ReactElement): string {
  return renderToStaticMarkup(
    createElement(LanguageContext.Provider, { value: lang }, node),
  );
}

function makeThread(over: Partial<ChatThread> = {}): ChatThread {
  return {
    id: "t-p014",
    projectId: null,
    provider: "codex",
    title: "Permissions",
    createdAt: 1,
    updatedAt: 1,
    messages: [],
    turn: null,
    sessionGrants: [],
    runtimeMode: "supervised",
    ...over,
  } as ChatThread;
}

function menuHtml(provider: string, mode: RuntimeMode, lang: LanguageId = "en"): string {
  return renderInLang(
    lang,
    createElement(RuntimeModeMenuContent, {
      provider,
      mode,
      onChoose: () => {},
    }),
  );
}

class CaptureProvider implements ProviderAdapter {
  readonly descriptor = {
    id: "capture",
    label: "Capture Provider (synthetic)",
    mode: "mock" as const,
    synthetic: true as const,
  };
  readonly contexts: TurnContext[] = [];

  start(context: TurnContext, _callbacks: ProviderCallbacks): ProviderTurnHandle {
    this.contexts.push(context);
    return { cancel: () => {}, resume: () => {} };
  }

  async dispose(): Promise<{ children: []; orphanedPending: number }> {
    return { children: [], orphanedPending: 0 };
  }
}

describe("P0-14 permission mode matrix", () => {
  it("keeps the frozen four-mode order and provider support matrix", () => {
    expect(RUNTIME_MODES).toEqual([
      "supervised",
      "autoAcceptEdits",
      "auto",
      "fullAccess",
    ]);
    expect(runtimeModesForProvider("codex")).toEqual(RUNTIME_MODES);
    expect(runtimeModesForProvider("omp")).toEqual([
      "supervised",
      "autoAcceptEdits",
      "fullAccess",
    ]);
    expect(runtimeModesForProvider("dsh")).toEqual([
      "autoAcceptEdits",
      "fullAccess",
    ]);
    expect(supportedRuntimeMode("omp", "auto")).toBe("autoAcceptEdits");
    expect(supportedRuntimeMode("dsh", "supervised")).toBe("autoAcceptEdits");
    expect(supportedRuntimeMode("dsh", "fullAccess")).toBe("fullAccess");
    expect(supportedRuntimeMode("claude", "auto")).toBe("auto");
  });

  it("renders one row per frozen level with its icon, title, explanation and one active check", () => {
    const html = menuHtml("codex", "autoAcceptEdits");
    expect(html).toContain("Permissions");
    expect((html.match(/role="menuitemradio"/g) ?? []).length).toBe(4);
    expect((html.match(/aria-checked="true"/g) ?? []).length).toBe(1);

    for (const mode of RUNTIME_MODES) {
      expect(html).toContain(`data-icon="${RUNTIME_MODE_SYMBOL[mode]}"`);
    }
    const iconPositions = RUNTIME_MODES.map((mode) =>
      html.indexOf(`data-icon="${RUNTIME_MODE_SYMBOL[mode]}"`),
    );
    expect(iconPositions.every((pos) => pos >= 0)).toBe(true);
    expect([...iconPositions].sort((a, b) => a - b)).toEqual(iconPositions);
    expect(html).toContain("Supervised");
    expect(html).toContain("Auto-accept edits");
    expect(html).toContain("Full access");
    // Frozen PermissionMenu rows carry only the title, symbol and checkmark;
    // the one-line explanations live in the composer chip's help text.
    expect(html).not.toContain("Asks before commands and file changes");
    expect(html).not.toContain("Edits files freely, asks before other actions");
    expect(html).not.toContain("reviewer approves routine actions");
    expect(html).not.toContain("Runs commands and edits without asking");
  });

  it("filters rows the provider does not support", () => {
    const omp = menuHtml("omp", "supervised");
    expect((omp.match(/role="menuitemradio"/g) ?? []).length).toBe(3);
    expect(omp).not.toContain('data-icon="wand.and.sparkles"');

    const dsh = menuHtml("dsh", "fullAccess");
    expect((dsh.match(/role="menuitemradio"/g) ?? []).length).toBe(2);
    expect(dsh).toContain('data-icon="pencil.line"');
    expect(dsh).toContain('data-icon="exclamationmark.shield"');
    expect(dsh).not.toContain('data-icon="hand.raised"');
    expect(dsh).not.toContain('data-icon="wand.and.sparkles"');
  });

  it("shows the provider-supported fallback on the composer chip", () => {
    const html = renderInLang(
      "en",
      createElement(RuntimeModePicker, {
        thread: makeThread({ provider: "dsh", runtimeMode: "auto" }),
        readOnly: false,
      }),
    );
    expect(html).toContain('data-runtime-mode="autoAcceptEdits"');
    expect(html).toContain('data-icon="pencil.line"');
    expect(html).toContain("Auto-accept edits");
    expect(html).not.toContain('data-icon="wand.and.sparkles"');
  });

  it("keeps the frozen explanation in the composer chip help text", () => {
    const html = renderInLang(
      "en",
      createElement(RuntimeModePicker, {
        thread: makeThread({ runtimeMode: "supervised" }),
        readOnly: false,
      }),
    );
    expect(html).toContain("Supervised · Asks before commands and file changes");
  });

  it("uses the frozen zh-Hans permission titles and explanations", () => {
    const html = menuHtml("codex", "supervised", "zh-Hans");
    expect(html).toContain("需确认");
    expect(html).toContain("自动接受编辑");
    expect(html).toContain("自动");
    expect(html).toContain("完全访问");

    const summaries: Record<RuntimeMode, string> = {
      supervised: "执行命令和修改文件前先征求确认",
      autoAcceptEdits: "直接编辑文件，执行其他操作前先征求确认",
      auto: "由服务商的审核机制批准常规操作",
      fullAccess: "执行命令和编辑文件时无需确认",
    };
    for (const mode of RUNTIME_MODES) {
      const chip = renderInLang(
        "zh-Hans",
        createElement(RuntimeModePicker, {
          thread: makeThread({ runtimeMode: mode }),
          readOnly: false,
        }),
      );
      expect(chip).toContain(summaries[mode]);
    }
  });
});

describe("P0-14 engine persistence and fallback", () => {
  it("seeds new chats from Settings, stores the choice per chat, and clamps unsupported modes", () => {
    const root = freshRoot();
    const store = new Store(root);
    store.open();
    const engine = new Engine(store, new MockProvider({ tickMs: 1 }), root, "0.0.0-test");

    engine.setSettings({ defaultRuntimeMode: "supervised" });
    const seeded = engine.createThread(null, "seeded");
    expect(seeded.provider).toBe("codex");
    expect(seeded.runtimeMode).toBe("supervised");

    seeded.provider = "dsh";
    engine.setRuntimeMode(seeded.id, "auto");
    let persisted = engine.snapshot().threads.find((t) => t.id === seeded.id)!;
    expect(persisted.runtimeMode).toBe("autoAcceptEdits");

    engine.setRuntimeMode(seeded.id, "fullAccess");
    persisted = engine.snapshot().threads.find((t) => t.id === seeded.id)!;
    expect(persisted.runtimeMode).toBe("fullAccess");

    store.flushNow();
    store.close();
    const reopened = new Store(root);
    reopened.open();
    const reloaded = reopened.state.threads.find((t) => t.id === seeded.id)!;
    expect(reloaded.provider).toBe("dsh");
    expect(reloaded.runtimeMode).toBe("fullAccess");
    reopened.close();
  });

  it("decodes a missing or unreadable stored mode as supervised", () => {
    for (const runtimeMode of [undefined, "not-a-mode", 7]) {
      const doc = emptyStore();
      const thread = makeThread({ runtimeMode: runtimeMode as never });
      if (runtimeMode === undefined) delete thread.runtimeMode;
      doc.threads = [thread];
      const decoded = validateStoreFile(JSON.parse(JSON.stringify(doc)));
      expect(decoded.threads[0]!.runtimeMode).toBe("supervised");
    }
  });

  it("normalizes an unsupported stored mode when the store loads", () => {
    const root = freshRoot();
    const store = new Store(root);
    store.open();
    const engine = new Engine(store, new MockProvider({ tickMs: 1 }), root, "0.0.0-test");
    const thread = engine.createThread(null, "legacy");
    thread.provider = "omp";
    thread.runtimeMode = "auto";
    engine.setThreadPinned(thread.id, true); // force a store update after the synthetic legacy mutation
    store.flushNow();
    store.close();

    const reopened = new Store(root);
    reopened.open();
    const reloaded = reopened.state.threads.find((t) => t.id === thread.id)!;
    expect(reloaded.provider).toBe("omp");
    expect(reloaded.runtimeMode).toBe("autoAcceptEdits");
    reopened.close();
  });

  it("sends the provider-supported mode on the next turn without retargeting a running one", () => {
    const root = freshRoot();
    const store = new Store(root);
    store.open();
    const provider = new CaptureProvider();
    const engine = new Engine(store, provider, root, "0.0.0-test");
    const thread = engine.createThread(null, "turn lane");
    thread.provider = "dsh";
    thread.runtimeMode = "auto";

    engine.sendTurn(thread.id, "synthetic permission check");
    expect(provider.contexts).toHaveLength(1);
    expect(provider.contexts[0]!.runtimeMode).toBe("autoAcceptEdits");

    engine.setRuntimeMode(thread.id, "fullAccess");
    expect(provider.contexts[0]!.runtimeMode).toBe("autoAcceptEdits");
    engine.shutdown();
    store.close();
  });
});
