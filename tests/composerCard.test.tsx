// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-18.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-12 composer card structure: one rounded card, the fused
// model/effort/sub-agent chip bottom-left, permissions + @ + usage ring
// + round send/stop bottom-right, no native dropdown strip, no textual
// send/queue buttons (frozen ComposerView.swift @ v3.4.0).

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { Composer } from "../src/renderer/components/Composer";
import { LanguageContext } from "../src/renderer/locale";
import { clientStore } from "../src/renderer/client";
import { defaultSettings } from "../src/main/store";
import type { ChatThread, LanguageId, Settings, Snapshot } from "../src/shared/types";

const prevSnapshot = clientStore.snapshot;
const prevWindow = (globalThis as { window?: unknown }).window;
(globalThis as { window?: unknown }).window = {
  tivano: {
    platform: "win32",
    invoke: async () => ({}),
    onEvent: () => () => {},
  },
};
afterEach(() => {
  clientStore.snapshot = prevSnapshot;
  clientStore.setDraft("t-1", "");
});

function seed(language: LanguageId = "en"): void {
  const settings: Settings = { ...defaultSettings(), language };
  clientStore.snapshot = {
    projects: [],
    threads: [],
    selectedThreadId: null,
    activeTurns: {},
    settings,
    info: { mode: "codex", supportsCompact: true },
  } as unknown as Snapshot;
}

function makeThread(over: Partial<ChatThread> = {}): ChatThread {
  return {
    id: "t-1",
    projectId: null,
    title: "Chat",
    createdAt: 1,
    updatedAt: 1,
    messages: [],
    turn: null,
    sessionGrants: [],
    ...over,
  } as ChatThread;
}

function render(thread: ChatThread, lang: LanguageId = "en"): string {
  seed(lang);
  return renderToStaticMarkup(
    createElement(
      LanguageContext.Provider,
      { value: lang },
      createElement(Composer, { thread, mode: "codex" }),
    ),
  );
}

describe("Composer (P0-12 one rounded card)", () => {
  it("renders the card layout with the fused chip left and round send right", () => {
    const html = render(makeThread());
    // One card column; no strip of native dropdowns above the field.
    expect(html).toContain("composer-card");
    expect(html).toContain("composer-controls");
    expect(html).not.toContain("<select");
    expect(html).not.toContain("imode-toggle");
    expect(html).not.toContain("queue-btn");
    // Bottom-left: the fused model · effort · sub-agent chip.
    expect(html).toContain("model-effort-chip");
    expect(html).toContain("me-provider");
    expect(html).toContain("me-effort");
    // Bottom-right: permissions chip, @ trigger, round send button.
    expect(html).toContain("runtime-mode-chip");
    expect(html).toContain("ctx-add-btn");
    expect(html).toContain("send-btn");
    expect(html).not.toContain(">Send<");
    // The placeholder names the provider.
    expect(html).toContain("Ask Codex to build, fix or explain");
  });

  it("shows the running stop state inside the round button", () => {
    const html = render(
      makeThread({ turn: { status: "running" } as ChatThread["turn"] }),
    );
    expect(html).toContain('aria-label="Stop"');
    expect(html).toContain("work-dots");
  });

  it("the plan placeholder shows plan mode is on", () => {
    const html = render(makeThread({ interactionMode: "plan" }));
    expect(html).toContain("Describe what you want to plan");
  });

  it("localizes the zh-Hans placeholder and controls", () => {
    const html = render(makeThread(), "zh-Hans");
    expect(html).toContain("向 Codex 提出构建、修复或解释的需求");
    expect(html).toContain("添加上下文、文件和命令");
  });
});
