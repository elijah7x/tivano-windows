// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-01.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-43 Toolbox terminal and persistent branch control: the placement
// state machine (v3.0.26 toggleTerminal / dockTerminalToBottom /
// moveTerminalToChest), the Toolbox Terminal tab, the docked terminal's
// move-to-Toolbox control and the branch capsule label.

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { DOMImplementation } from "@xmldom/xmldom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const clientMock = vi.hoisted(() => ({
  callApi: vi.fn(),
  tryCall: vi.fn(),
}));

vi.mock("../src/renderer/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/renderer/client")>();
  return {
    ...actual,
    api: () => ({ platform: "win32", invoke: clientMock.callApi, onEvent: () => () => {} }),
    callApi: (...args: unknown[]) => clientMock.callApi(...args),
    tryCall: (...args: unknown[]) => clientMock.tryCall(...args),
  };
});
vi.mock("@xterm/xterm", () => ({ Terminal: class {} }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class {} }));

import type { ChatThread, TerminalInfo } from "../src/shared/types";
import { defaultSettings } from "../src/main/store";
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
import { BranchMenu, branchButtonLabel } from "../src/renderer/components/BranchMenu";
import { ChatView } from "../src/renderer/components/ChatView";
import { setThreadTerminals } from "../src/renderer/terminalRegistry";
import { LanguageContext } from "../src/renderer/locale";
import { TRANSLATED_LANGUAGES, translate } from "../src/renderer/i18n";

const run = (actions: PlacementAction[], from: TerminalPlacement = INITIAL_PLACEMENT) =>
  actions.reduce(placementReducer, from);

const thread = { id: "thread-synthetic-1", title: "Synthetic", projectId: null } as unknown as ChatThread;

type DomGlobals = {
  window?: unknown;
  document?: unknown;
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};
type DomListener = (event: any) => void;

function setRuntimeProp(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, configurable: true });
}

function captureEventTarget(target: object): Map<string, DomListener[]> {
  const listeners = new Map<string, DomListener[]>();
  setRuntimeProp(target, "addEventListener", (type: string, fn: DomListener) => {
    const list = listeners.get(type) ?? [];
    if (!list.includes(fn)) list.push(fn);
    listeners.set(type, list);
  });
  setRuntimeProp(target, "removeEventListener", (type: string, fn: DomListener) => {
    listeners.set(type, (listeners.get(type) ?? []).filter((f) => f !== fn));
  });
  setRuntimeProp(target, "dispatchEvent", () => true);
  return listeners;
}

function patchEventTarget(target: object): void {
  setRuntimeProp(target, "addEventListener", () => {});
  setRuntimeProp(target, "removeEventListener", () => {});
  setRuntimeProp(target, "dispatchEvent", () => true);
}

/** Minimal xmldom mount harness (no browser-DOM dependency) with capturable
 * document listeners for the Toolbox panel's global dismiss behavior. */
function installMountedDom(): {
  document: Document;
  documentListeners: Map<string, DomListener[]>;
  fireDocument(type: string, event: any): void;
  cleanup(): void;
} {
  const globals = globalThis as DomGlobals;
  const previousWindow = globals.window;
  const previousDocument = globals.document;
  const previousActEnvironment = globals.IS_REACT_ACT_ENVIRONMENT;
  const doc = new DOMImplementation().createDocument(null, "html", null) as Document;
  const originalCreateElement = doc.createElement.bind(doc);
  setRuntimeProp(doc, "createElement", (tagName: string) => {
    const el = originalCreateElement(tagName);
    setRuntimeProp(el, "contains", function (node: Node | null): boolean {
      let cur: Node | null = node;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentNode;
      }
      return false;
    });
    return el;
  });
  const originalCreateTextNode = doc.createTextNode.bind(doc);
  setRuntimeProp(doc, "createTextNode", (data: string) => {
    const node = originalCreateTextNode(data);
    Object.defineProperty(node, "nodeValue", {
      configurable: true,
      get: () => node.data,
      set: (value: string) => {
        node.data = String(value);
      },
    });
    return node;
  });
  const head = doc.createElement("head");
  const body = doc.createElement("body");
  doc.documentElement.appendChild(head);
  doc.documentElement.appendChild(body);
  setRuntimeProp(doc, "head", head);
  setRuntimeProp(doc, "body", body);
  setRuntimeProp(doc, "hasFocus", () => true);
  const documentListeners = captureEventTarget(doc);
  function HTMLIFrameElement(): void {}
  const testWindow = {
    document: doc,
    HTMLIFrameElement,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    setTimeout,
    clearTimeout,
    tivano: {
      platform: "win32",
      invoke: clientMock.callApi,
      onEvent: () => () => {},
    },
  };
  setRuntimeProp(doc, "defaultView", testWindow);
  globals.document = doc;
  globals.window = testWindow;
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  return {
    document: doc,
    documentListeners,
    fireDocument(type: string, event: any): void {
      for (const fn of documentListeners.get(type) ?? []) fn(event);
    },
    cleanup(): void {
      if (previousWindow === undefined) delete globals.window;
      else globals.window = previousWindow;
      if (previousDocument === undefined) delete globals.document;
      else globals.document = previousDocument;
      if (previousActEnvironment === undefined) delete globals.IS_REACT_ACT_ENVIRONMENT;
      else globals.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
    },
  };
}

function patchMountContainer(container: Element): Element {
  patchEventTarget(container);
  return container;
}

beforeEach(() => {
  clientMock.callApi.mockReset();
  clientMock.tryCall.mockReset();
  clientMock.callApi.mockImplementation((channel: string) => {
    if (channel === "terminals:list") return Promise.resolve([]);
    if (channel === "artifacts:list") return Promise.resolve([]);
    return Promise.resolve(null);
  });
});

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

  it("opens Changes · Git from the branch tag action and toggles it closed like the frozen chest", () => {
    const open = run([{ type: "toggleToolboxTab", tab: "changes" }]);
    expect(open).toMatchObject({ toolboxOpen: true, toolboxTab: "changes" });
    expect(run([{ type: "toggleToolboxTab", tab: "changes" }], open).toolboxOpen).toBe(false);
    const pinned = run([{ type: "toggleToolboxPin" }], open);
    expect(run([{ type: "toggleToolboxTab", tab: "changes" }], pinned)).toBe(pinned);
    const otherTab = run([{ type: "toggleToolbox" }, { type: "selectTab", tab: "terminal" }]);
    expect(run([{ type: "toggleToolboxTab", tab: "changes" }], otherTab)).toMatchObject({
      toolboxOpen: true,
      toolboxTab: "changes",
    });
  });

  it("closes only an unpinned Toolbox on thread switch and keeps its selected tab", () => {
    const s = run([{ type: "moveToToolbox" }, { type: "threadSwitched" }]);
    expect(s).toMatchObject({ toolboxOpen: false, toolboxTab: "terminal", prefersDocked: false });
    const pinned = run([{ type: "moveToToolbox" }, { type: "toggleToolboxPin" }]);
    expect(run([{ type: "threadSwitched" }], pinned)).toBe(pinned);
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
    expect(branchButtonLabel(t, { loaded: true, detached: false, current: undefined, unavailable: "branches-failed" })).toBe(
      translate("zh-Hans", "Not a Git repository"),
    );
    expect(branchButtonLabel(t, { loaded: true, detached: false, current: undefined, unavailable: "git-missing" })).toBe(
      translate("zh-Hans", "Git is unavailable"),
    );
    expect(branchButtonLabel(t, { loaded: true, detached: false, current: "feature/synthetic" })).toBe("feature/synthetic");
  });
});

function branchMenuTree(overrides: Partial<React.ComponentProps<typeof BranchMenu>> = {}): React.ReactElement {
  return createElement(
    LanguageContext.Provider,
    { value: "en" },
    createElement(BranchMenu, {
      threadId: thread.id,
      worktree: false,
      directory: "C:\\synthetic\\repo",
      running: false,
      ...overrides,
    }),
  );
}

describe("P1-43 mounted BranchMenu", () => {
  it("refreshes branch rows when the worktree binding or project directory changes", async () => {
    clientMock.callApi.mockImplementation((channel: string) => {
      if (channel === "git:branches") {
        return Promise.resolve({
          kind: "ready",
          branches: [{ name: "main", isCurrent: true }],
          detached: false,
        });
      }
      return Promise.resolve(null);
    });
    const dom = installMountedDom();
    try {
      const container = patchMountContainer(dom.document.createElement("div"));
      dom.document.body.appendChild(container);
      const root = createRoot(container);
      const branchCalls = () => clientMock.callApi.mock.calls.filter(([channel]) => channel === "git:branches").length;

      await act(async () => {
        root.render(branchMenuTree());
      });
      expect(container.toString()).toContain("main");
      expect(branchCalls()).toBe(1);

      await act(async () => {
        root.render(branchMenuTree({ worktree: true }));
      });
      expect(branchCalls()).toBe(2);

      await act(async () => {
        root.render(branchMenuTree({ worktree: true, directory: "C:\\synthetic\\other-project" }));
      });
      expect(branchCalls()).toBe(3);

      await act(async () => {
        root.unmount();
      });
    } finally {
      dom.cleanup();
    }
  });

  it("drops a stale branch-list response after the thread switches", async () => {
    const pending: Array<(value: unknown) => void> = [];
    clientMock.callApi.mockImplementation((channel: string) => {
      if (channel === "git:branches") return new Promise((resolve) => pending.push(resolve));
      return Promise.resolve(null);
    });
    const dom = installMountedDom();
    try {
      const container = patchMountContainer(dom.document.createElement("div"));
      dom.document.body.appendChild(container);
      const root = createRoot(container);

      await act(async () => {
        root.render(branchMenuTree({ threadId: "thread-synthetic-a" }));
      });
      await act(async () => {
        root.render(branchMenuTree({ threadId: "thread-synthetic-b" }));
      });
      expect(pending).toHaveLength(2);

      await act(async () => {
        pending[0]?.({
          kind: "ready",
          branches: [{ name: "stale-branch", isCurrent: true }],
          detached: false,
        });
        await Promise.resolve();
      });
      expect(container.toString()).not.toContain("stale-branch");

      await act(async () => {
        pending[1]?.({
          kind: "ready",
          branches: [{ name: "current-branch", isCurrent: true }],
          detached: false,
        });
        await Promise.resolve();
      });
      expect(container.toString()).toContain("current-branch");

      await act(async () => {
        root.unmount();
      });
    } finally {
      dom.cleanup();
    }
  });

  it("shows an honest non-Git/unavailable state instead of Detached", async () => {
    clientMock.callApi.mockImplementation((channel: string) => {
      if (channel === "git:branches") return Promise.resolve({ kind: "unavailable", reason: "branches-failed" });
      return Promise.resolve(null);
    });
    const dom = installMountedDom();
    try {
      const container = patchMountContainer(dom.document.createElement("div"));
      dom.document.body.appendChild(container);
      const root = createRoot(container);

      await act(async () => {
        root.render(branchMenuTree());
      });
      const html = container.toString();
      expect(html).toContain("Not a Git repository");
      expect(html).not.toContain("Detached");

      await act(async () => {
        root.unmount();
      });
    } finally {
      dom.cleanup();
    }
  });
});

describe("P1-43 ChatView terminal toggle", () => {
  it("hosts the terminal in the Toolbox without a legacy top-bar capsule", () => {
    const chatThread: ChatThread = {
      id: "thread-synthetic-chat",
      title: "Synthetic chat",
      projectId: null,
      createdAt: 1000,
      updatedAt: 2000,
      messages: [],
      turn: null,
      sessionGrants: [],
    };
    const placement = run([{ type: "moveToToolbox" }]);
    const html = render(
      "en",
      createElement(ChatView, {
        thread: chatThread,
        threads: [chatThread],
        project: null,
        projects: [],
        providerLabel: "Mock Provider",
        mode: "mock",
        directory: "C:\\synthetic\\repo",
        dock: null,
        onToggleDock: () => {},
        placement,
        onPlacement: () => {},
        settings: defaultSettings(),
      }),
    );
    expect(html).not.toContain("term-toggle");
    expect(html).not.toContain("terminal-dock-capsule");
    expect(html).toContain("term-panel term-embedded");
    expect(html).toMatch(/class="toolbox-tab on"[^>]*aria-selected="true"[^>]*>Terminal<\/button>/);
  });
});

describe("P1-43 mounted Toolbox interactions", () => {
  it("honors the terminal-toggle outside-click guard, Escape-in-terminal suppression, and thread switches", async () => {
    const dom = installMountedDom();
    const actions: string[] = [];
    try {
      const container = patchMountContainer(dom.document.createElement("div"));
      dom.document.body.appendChild(container);
      const root = createRoot(container);
      const openTerminal = run([
        { type: "toggleTerminal" },
        { type: "toggleToolbox" },
        { type: "selectTab", tab: "terminal" },
      ]);
      const tree = (id: string): React.ReactElement =>
        createElement(
          LanguageContext.Provider,
          { value: "en" },
          createElement(ToolboxPanel, {
            thread: { ...thread, id } as ChatThread,
            refreshKey: "0",
            placement: openTerminal,
            onPlacement: (action) => actions.push(action.type),
          }),
        );
      const closeCount = () => actions.filter((a) => a === "closeToolbox").length;
      const switchCount = () => actions.filter((a) => a === "threadSwitched").length;

      await act(async () => {
        root.render(tree("thread-synthetic-toolbox-a"));
      });
      expect(switchCount()).toBe(1);
      expect(dom.documentListeners.get("mousedown")?.length).toBeGreaterThan(0);

      const toggleTarget = dom.document.createElement("button");
      setRuntimeProp(toggleTarget, "closest", (selector: string) =>
        selector === "[data-terminal-toggle]" ? toggleTarget : null,
      );
      dom.fireDocument("mousedown", { target: toggleTarget });
      expect(closeCount()).toBe(0);

      const outside = dom.document.createElement("button");
      setRuntimeProp(outside, "closest", () => null);
      dom.fireDocument("mousedown", { target: outside });
      expect(closeCount()).toBe(1);

      dom.fireDocument("keydown", {
        key: "Escape",
        target: { closest: (selector: string) => (selector === ".term-body" ? {} : null) },
      });
      expect(closeCount()).toBe(1);
      dom.fireDocument("keydown", { key: "Escape", target: { closest: () => null } });
      expect(closeCount()).toBe(2);

      await act(async () => {
        root.render(tree("thread-synthetic-toolbox-b"));
      });
      expect(switchCount()).toBe(2);

      await act(async () => {
        root.unmount();
      });
    } finally {
      dom.cleanup();
    }
  });
});

describe("P1-43 terminal honest states", () => {
  const terminalThread = (id: string): ChatThread => ({ ...thread, id }) as ChatThread;
  const terminalInfo = (id: string, state: TerminalInfo["state"], reason: string): TerminalInfo => ({
    id,
    threadId: id,
    title: "Terminal 1",
    state,
    incarnation: 1,
    cwd: "C:\\synthetic\\repo",
    reason,
  });

  it("renders error and unavailable overlays in the embedded terminal", () => {
    const errorThread = terminalThread("thread-synthetic-terminal-error");
    const errorInfo = { ...terminalInfo("terminal-synthetic-error", "error", "host-error:synthetic failure"), threadId: errorThread.id };
    setThreadTerminals(errorThread.id, [errorInfo]);
    try {
      const html = render(
        "en",
        createElement(TerminalPanel, {
          thread: errorThread,
          readOnly: false,
          height: 0,
          embedded: true,
          onHide: () => {},
          onDockToBottom: () => {},
        }),
      );
      expect(html).toContain("Terminal error");
      expect(html).toContain("synthetic failure");
    } finally {
      setThreadTerminals(errorThread.id, []);
    }

    const unavailableThread = terminalThread("thread-synthetic-terminal-unavailable");
    const unavailableInfo = {
      ...terminalInfo("terminal-synthetic-unavailable", "unavailable", "platform"),
      threadId: unavailableThread.id,
    };
    setThreadTerminals(unavailableThread.id, [unavailableInfo]);
    try {
      const html = render(
        "en",
        createElement(TerminalPanel, {
          thread: unavailableThread,
          readOnly: false,
          height: 0,
          embedded: true,
          onHide: () => {},
          onDockToBottom: () => {},
        }),
      );
      expect(html).toContain("The terminal isn&#x27;t available on this platform yet");
    } finally {
      setThreadTerminals(unavailableThread.id, []);
    }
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
