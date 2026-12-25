// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-21.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-40/P0-20 component coverage (frozen floating_panel_checks and the
// v3.4.0 panel scene): the three panel layouts render their frozen surfaces —
// Single docks the floating team panel, Independent pops later running heads
// into the same trailing column, Off hides the panel and ends the timeline
// with a working pill. HelpersWorkingRow parity: plain helpers and dismissed
// panels surface the same pill.

import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";

// SSR has no DOM — the bridge stub keeps components that read
// api().platform during render (OpenInMenu) honest under node.
(globalThis as { window?: unknown }).window = {
  tivano: {
    platform: "win32",
    invoke: () => Promise.resolve({ editors: [] }),
    onEvent: () => () => {},
  },
  matchMedia: () => ({ matches: true }),
  addEventListener: () => {},
  removeEventListener: () => {},
};
(globalThis as { document?: unknown }).document = {
  documentElement: { dataset: {} },
  hasFocus: () => true,
  visibilityState: "visible",
  addEventListener: () => {},
  removeEventListener: () => {},
};
import { ChatView } from "../src/renderer/components/ChatView";
import { HelperPanel } from "../src/renderer/components/HelperPanel";
import { HydraMark } from "../src/renderer/components/HydraMark";
import { HydraSection, PairEditor } from "../src/renderer/components/HydraSection";
import { defaultSettings } from "../src/main/store";
import { newHydraPair } from "../src/shared/hydra";
import type { ChatThread, Settings } from "../src/shared/types";

const lead = (over: Partial<ChatThread> = {}): ChatThread =>
  ({
    id: "lead",
    projectId: null,
    title: "Lead chat",
    createdAt: 0,
    updatedAt: 0,
    messages: [],
    turn: null,
    sessionGrants: [],
    ...over,
  }) as ChatThread;

let seq = 0;
const head = (status: "running" | "completed" | "stopped" | "failed"): ChatThread =>
  ({
    id: `head-${++seq}`,
    projectId: null,
    title: `Head ${seq}`,
    createdAt: seq,
    updatedAt: seq,
    messages: [],
    turn:
      status === "running"
        ? ({ status: "running" } as ChatThread["turn"])
        : null,
    sessionGrants: [],
    hydraHead: {
      leadId: "lead",
      headIndex: seq,
      name: `Walter ${seq}`,
      task: "work",
      batchId: "b",
      status,
      spawnedAt: seq,
    },
  }) as ChatThread;

const helper = (over: Partial<ChatThread> = {}): ChatThread =>
  ({
    id: `helper-${++seq}`,
    projectId: null,
    title: `Helper ${seq}`,
    createdAt: 100 + seq,
    updatedAt: 100 + seq,
    messages: [],
    turn: { status: "running" } as ChatThread["turn"],
    sessionGrants: [],
    parentThreadId: "lead",
    ...over,
  }) as ChatThread;

const view = (settings: Partial<Settings>, threads: ChatThread[], t: ChatThread) =>
  renderToStaticMarkup(
    createElement(ChatView, {
      thread: t,
      threads,
      providerLabel: "Mock",
      mode: "mock",
      settings: settings as Settings,
    }),
  );

describe("P2-40 floating panel layouts", () => {
  it("Off hides the team panel and shows the working pill for running heads", () => {
    const t = lead();
    const html = view(
      { hydraAutoOpensPanels: false, hydraAutoPopsHeads: false },
      [t, head("running"), head("running")],
      t,
    );
    expect(html).not.toContain('class="hydra-panel');
    expect(html).toContain("hydra-working-pill");
    expect(html).toContain("2 sub-agents working");
  });

  it("Single docks the team panel and pops nothing", () => {
    const t = lead();
    const html = view(
      { hydraAutoOpensPanels: true, hydraAutoPopsHeads: false },
      [t, head("running"), head("running")],
      t,
    );
    expect(html).toContain('class="hydra-float-panel');
    expect(html).toContain('data-panel-key="hydra"');
    expect(html).not.toContain('data-popped="true"');
    expect(html).not.toContain("hydra-working-pill");
  });

  it("Independent pops only later RUNNING heads — finished heads never pop", () => {
    const t = lead();
    const html = view(
      { hydraAutoOpensPanels: true, hydraAutoPopsHeads: true },
      [t, head("running"), head("running"), head("completed")],
      t,
    );
    expect(html).toContain('class="hydra-float-panel');
    // Two running heads mean the second pops; the finished head is ignored.
    const pops = html.match(/data-popped="true"/g) ?? [];
    expect(pops).toHaveLength(1);
    expect(html).toContain('data-panel-key="popped:');
  });

  it("a lone running head never pops just because finished heads exist", () => {
    for (const order of [
      ["running", "completed"],
      ["completed", "running"],
    ] as const) {
      const t = lead();
      const html = view(
        { hydraAutoOpensPanels: true, hydraAutoPopsHeads: true },
        [t, ...order.map((status) => head(status))],
        t,
      );
      expect(html).not.toContain('data-popped="true"');
    }
  });

  it("three running heads produce two independent pops", () => {
    const t = lead();
    const html = view(
      { hydraAutoOpensPanels: true, hydraAutoPopsHeads: true },
      [t, head("running"), head("running"), head("running")],
      t,
    );
    expect(html.match(/data-popped="true"/g) ?? []).toHaveLength(2);
  });

  it("Off covers a plain helper running outside any panel", () => {
    const t = lead();
    const html = view(
      { hydraAutoOpensPanels: false, hydraAutoPopsHeads: false },
      [t, helper({ title: "Walter" })],
      t,
    );
    expect(html).toContain("hydra-working-pill");
    expect(html).toContain("Walter is working");
  });

  it("a folded helper (closeHelper mid-run) still shows the pill under Single", () => {
    const t = lead();
    const html = view(
      { hydraAutoOpensPanels: true, hydraAutoPopsHeads: false },
      [t, helper({ title: "Folded", isInPanel: false })],
      t,
    );
    expect(html).toContain("hydra-working-pill");
    expect(html).toContain("Folded is working");
  });

  it("a paneled helper does not surface the pill", () => {
    const t = lead();
    const html = view(
      { hydraAutoOpensPanels: true, hydraAutoPopsHeads: false },
      [t, helper({ isInPanel: true })],
      t,
    );
    expect(html).not.toContain("hydra-working-pill");
  });
});

describe("P2-40 top-bar indicator", () => {
  it("offers Show the panel while the panel is hidden", () => {
    const t = lead();
    const html = renderToStaticMarkup(
      createElement(HydraMark, {
        thread: t,
        heads: [head("running")],
        panelHidden: true,
        onTogglePanel: () => {},
      }),
    );
    expect(html).toContain("hydra-mark");
    expect(html).toContain("Show the panel");
  });
});

describe("P2-40 panel chrome (close never stops work)", () => {
  const panel = (thread: ChatThread) =>
    renderToStaticMarkup(
      createElement(HelperPanel, {
        thread,
        parentTitle: "Lead chat",
        readOnly: false,
        onDock: () => {},
        onClose: () => {},
      }),
    );

  it("a hydra head reads Sub-agent · parent and closes with Dismiss", () => {
    const html = panel(head("running"));
    expect(html).toContain("Sub-agent · Lead chat");
    expect(html).toContain('aria-label="Dismiss"');
    expect(html).not.toContain("Move to sidebar");
    // A working head still gets its own stop — Dismiss is separate.
    expect(html).toContain("helper-stop");
  });

  it("a plain helper reads Helper for parent and closes into the sidebar", () => {
    const html = panel(helper({ title: "H" }));
    expect(html).toContain("Helper for Lead chat");
    expect(html).toContain('aria-label="Move to sidebar"');
    expect(html).not.toContain("Dismiss");
  });
});

describe("P0-08 sub-agent settings terminology", () => {
  it("uses frozen sub-agent and combo labels on the Hydra settings surface", () => {
    const html = renderToStaticMarkup(
      createElement(HydraSection, { settings: defaultSettings() }),
    );
    expect(html).not.toContain("Same-model sub-agents");
    expect(html).toContain("Preset sub-agents");
    expect(html).toContain("No combos yet");
    expect(html).toContain("Suggested combos");
    expect(html).toContain("Add combo");
    expect(html).toContain("Execution &amp; panels");
    expect(html).toContain("Concurrent sub-agents");
    expect(html).toContain("When sub-agents finish");
    expect(html).not.toContain("Sub-agent mode");
    expect(html).not.toContain("Send queued follow-ups to sub-agents");
    expect(html).not.toContain("Prefer sub-agents for messages");
    expect(html).not.toContain("Floating panel layout");
    expect(html).not.toContain("Preset pairs");
    expect(html).not.toContain("Heads at once per chat");
  });
});

describe("v3.4 combo editor", () => {
  it("edits the combo purpose, lead/sub-agent models and concurrency tier without exposing withdrawn profiles", () => {
    const pair = {
      ...newHydraPair("mock"),
      workerProvider: "other",
      workerModel: "o-fast",
      headProfiles: [
        { id: "h1", name: "quick", provider: "other", model: "o-fast", effort: "high" },
      ],
    };
    const html = renderToStaticMarkup(
      createElement(PairEditor, {
        pair,
        providers: [
          {
            id: "mock",
            label: "Mock",
            ready: true,
            models: [{ id: "m1", name: "Mock One", efforts: ["low", "high"] }],
          },
          {
            id: "other",
            label: "Other",
            ready: true,
            models: [{ id: "o-fast", name: "Other Fast", efforts: ["low", "high"] }],
          },
        ],
        onChange: () => {},
      }),
    );
    expect(html).not.toContain("What the sub-agents are good at");
    expect(html).not.toContain("The lead is told this");
    expect(html).toContain('aria-label="Sub-agents provider"');
    expect(html).toContain('aria-label="Sub-agents model"');
    expect(html).toContain('aria-label="Sub-agents effort"');
    expect(html).toContain('aria-label="Concurrent sub-agents"');
    expect(html).toContain("Chat&#x27;s model");
    expect(html).toContain("Chat&#x27;s effort");
    expect(html).toContain("Automatic");
    expect(html).toContain("Other Fast");
    expect(html).not.toContain("Sub-agent profiles");
    expect(html).not.toContain("Save combo");
    expect(html).not.toContain('aria-label="Profile model"');
  });
});
