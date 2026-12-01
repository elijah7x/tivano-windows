// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-01.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-43 Toolbox terminal and persistent branch control: the placement
// state machine (v3.0.26 toggleTerminal / dockTerminalToBottom /
// moveTerminalToChest), the Toolbox Terminal tab, the docked terminal's
// move-to-Toolbox control and the branch capsule label.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/renderer/client", () => ({
  api: () => ({ platform: "win32", onEvent: () => () => {} }),
  callApi: () => new Promise(() => {}),
  clientStore: { draft: () => "", setDraft: () => {} },
}));
vi.mock("@xterm/xterm", () => ({ Terminal: class {} }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class {} }));

import type { ChatThread } from "../src/shared/types";
import {
  INITIAL_PLACEMENT,
  placementReducer,
  terminalInToolbox,
  terminalShown,
  type PlacementAction,
  type TerminalPlacement,
} from "../src/renderer/terminalPlacement";
import { ToolboxPanel, ToolboxTerminalDocked } from "../src/renderer/components/ToolboxPanel";
import { TerminalPanel } from "../src/renderer/components/TerminalPanel";
import { branchButtonLabel } from "../src/renderer/components/BranchMenu";
import { LanguageContext } from "../src/renderer/locale";
import { TRANSLATED_LANGUAGES, translate } from "../src/renderer/i18n";

const run = (actions: PlacementAction[], from: TerminalPlacement = INITIAL_PLACEMENT) =>
  actions.reduce(placementReducer, from);

const thread = { id: "thread-synthetic-1", title: "Synthetic", projectId: null } as unknown as ChatThread;

const NEW_KEYS = [
  "Terminal is docked at the bottom of this chat",
  "Move to toolbox",
  "Hide terminal",
  "Dock terminal to bottom",
  "Move terminal to toolbox",
];

describe("P1-43 terminal placement", () => {
  it("keeps the docked drawer as the first-run toggle target", () => {
    const s = run([{ type: "toggleTerminal" }]);
    expect(s.dock).toBe("terminal");
    expect(s.toolboxOpen).toBe(false);
    expect(run([{ type: "toggleTerminal" }], s).dock).toBeNull();
  });

  it("moves the terminal into the Toolbox and remembers that preference", () => {
    let s = run([{ type: "toggleTerminal" }, { type: "moveToToolbox" }]);
    expect(s).toMatchObject({ dock: null, toolboxOpen: true, toolboxTab: "terminal", prefersDocked: false });
    expect(terminalInToolbox(s)).toBe(true);
    s = run([{ type: "toggleTerminal" }], s);
    expect(s.toolboxOpen).toBe(false);
    expect(terminalShown(s)).toBe(false);
    s = run([{ type: "toggleTerminal" }], s);
    expect(s).toMatchObject({ dock: null, toolboxOpen: true, toolboxTab: "terminal" });
  });

  it("switches an open Toolbox to the Terminal tab instead of closing it", () => {
    const s = run([{ type: "toggleToolbox" }, { type: "toggleTerminal" }]);
    expect(s).toMatchObject({ toolboxOpen: true, toolboxTab: "terminal", dock: null });
    expect(terminalInToolbox(s)).toBe(true);
    const moved = run([{ type: "moveToToolbox" }, { type: "selectTab", tab: "outputs" }, { type: "toggleTerminal" }]);
    expect(moved).toMatchObject({ toolboxOpen: true, toolboxTab: "terminal", dock: null });
  });

  it("docks to the bottom, closing the Toolbox, and never shows two terminals", () => {
    const s = run([{ type: "moveToToolbox" }, { type: "dockToBottom" }]);
    expect(s).toMatchObject({ dock: "terminal", toolboxOpen: false, prefersDocked: true });
    const both = run([{ type: "toggleToolbox" }, { type: "selectTab", tab: "terminal" }], s);
    expect(both.dock).toBe("terminal");
    expect(terminalInToolbox(both)).toBe(false);
    expect(run([{ type: "hideDocked" }], both).dock).toBeNull();
  });

  it("shares the bottom slot with Git without losing the Toolbox terminal", () => {
    let s = run([{ type: "toggleTerminal" }, { type: "toggleGit" }]);
    expect(s.dock).toBe("git");
    s = run([{ type: "moveToToolbox" }], s);
    expect(s.dock).toBe("git");
    expect(terminalInToolbox(s)).toBe(true);
    expect(run([{ type: "hideDocked" }], s)).toBe(s);
  });

  it("showTerminal reveals a hidden terminal at its preferred place only", () => {
    expect(run([{ type: "showTerminal" }]).dock).toBe("terminal");
    const inBox = run([{ type: "moveToToolbox" }, { type: "closeToolbox" }, { type: "showTerminal" }]);
    expect(terminalInToolbox(inBox)).toBe(true);
    expect(run([{ type: "showTerminal" }], inBox)).toBe(inBox);
  });

  it("closes the Toolbox on thread switch and keeps the placement preference", () => {
    const s = run([{ type: "moveToToolbox" }, { type: "threadSwitched" }]);
    expect(s).toMatchObject({ toolboxOpen: false, toolboxTab: "outputs", prefersDocked: false });
    expect(run([{ type: "threadSwitched" }])).toBe(INITIAL_PLACEMENT);
  });
});

function render(lang: "en" | "zh-Hans", node: React.ReactElement): string {
  return renderToStaticMarkup(createElement(LanguageContext.Provider, { value: lang }, node));
}

describe("P1-43 Toolbox Terminal tab", () => {
  const panel = (placement: TerminalPlacement, lang: "en" | "zh-Hans" = "en") =>
    render(lang, createElement(ToolboxPanel, { thread, refreshKey: "0", placement, onPlacement: () => {} }));

  it("renders Outputs and Terminal tabs when open", () => {
    const html = panel(run([{ type: "toggleToolbox" }]));
    expect(html).toContain('role="tablist"');
    expect(html).toMatch(/aria-selected="true"[^>]*>Outputs</);
    expect(html).toContain(">Terminal<");
    expect(panel(INITIAL_PLACEMENT)).not.toContain("toolbox-pop");
  });

  it("hosts the terminal panel in the Terminal tab", () => {
    const html = panel(run([{ type: "moveToToolbox" }]));
    expect(html).toContain("term-panel term-embedded");
    expect(html).toContain('aria-label="Dock terminal to bottom"');
    expect(html).not.toContain("term-resize");
    expect(html).not.toContain('aria-label="Hide terminal panel"');
  });

  it("shows the docked stand-in instead of a second terminal", () => {
    const s = run([{ type: "toggleTerminal" }, { type: "toggleToolbox" }, { type: "selectTab", tab: "terminal" }]);
    const html = panel(s);
    expect(html).toContain("Terminal is docked at the bottom of this chat");
    expect(html).not.toContain("term-panel");
    const zh = panel(s, "zh-Hans");
    expect(zh).toContain("终端当前停靠在对话底部");
    expect(zh).toContain("移回百宝箱");
    expect(zh).toContain("隐藏终端");
  });

  it("wires the stand-in buttons to move and hide", () => {
    const calls: string[] = [];
    const el = ToolboxTerminalDocked({
      t: (k: string) => k,
      onMoveToToolbox: () => calls.push("move"),
      onHide: () => calls.push("hide"),
    });
    type Clickable = { props: { onClick(): void } };
    const kids = (el.props as { children: { props: { children: Clickable[] } }[] }).children;
    kids[2]!.props.children.forEach((b) => b.props.onClick());
    expect(calls).toEqual(["move", "hide"]);
  });

  it("gives the docked drawer a move-to-Toolbox control", () => {
    const html = render(
      "en",
      createElement(TerminalPanel, {
        thread,
        readOnly: false,
        height: 260,
        onHide: () => {},
        onMoveToToolbox: () => {},
      }),
    );
    expect(html).toContain('aria-label="Move terminal to toolbox"');
    expect(html).toContain("term-resize");
    expect(html).toContain("height:260px");
  });
});

describe("P1-43 branch capsule", () => {
  const t = (k: string) => translate("zh-Hans", k);
  it("labels loading, detached and named branches", () => {
    expect(branchButtonLabel(t, { loaded: false, detached: false, current: "main" })).toBe("…");
    expect(branchButtonLabel(t, { loaded: true, detached: true, current: undefined })).toBe(translate("zh-Hans", "Detached"));
    expect(branchButtonLabel(t, { loaded: true, detached: false, current: "feature/synthetic" })).toBe("feature/synthetic");
  });
});

describe("P1-43 strings", () => {
  it("translates every new key in every catalog", () => {
    for (const lang of TRANSLATED_LANGUAGES) {
      for (const k of NEW_KEYS) expect(translate(lang, k), `${lang}: ${k}`).not.toBe(k);
    }
    expect(translate("zh-Hans", "Dock terminal to bottom")).toBe("将终端停靠到底部栏");
    expect(translate("zh-Hans", "Move terminal to toolbox")).toBe("将终端移回百宝箱");
  });
});
