// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-04.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-41 mounted Toolbox panel coverage: opening the floating outputs panel,
// refresh-key and checkpoints-changed reloads, stale-response discard, and
// outside-click / Escape dismissal.

import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { DOMImplementation } from "@xmldom/xmldom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const clientMock = vi.hoisted(() => ({
  callApi: vi.fn(),
  listeners: [] as Array<(event: unknown) => void>,
}));

vi.mock("../src/renderer/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/renderer/client")>();
  return {
    ...actual,
    api: () => ({
      platform: "win32",
      invoke: clientMock.callApi,
      onEvent: (listener: (event: unknown) => void) => {
        clientMock.listeners.push(listener);
        return () => {
          const index = clientMock.listeners.indexOf(listener);
          if (index >= 0) clientMock.listeners.splice(index, 1);
        };
      },
    }),
    callApi: (...args: unknown[]) => clientMock.callApi(...args),
  };
});

import type { ChatThread } from "../src/shared/types";
import type { ThreadArtifactItem } from "../src/shared/threadArtifacts";
import { ToolboxPanel } from "../src/renderer/components/ToolboxPanel";
import { LanguageContext } from "../src/renderer/locale";
import { INITIAL_PLACEMENT, type PlacementAction, type TerminalPlacement } from "../src/renderer/terminalPlacement";

const thread = { id: "thread-synthetic-panel", title: "Synthetic", projectId: null } as unknown as ChatThread;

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
  };
  setRuntimeProp(doc, "defaultView", testWindow);
  globals.document = doc;
  globals.window = testWindow;
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  return {
    document: doc,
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

function reactProps(el: Element): unknown {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  return key ? Reflect.get(el, key) : undefined;
}

function click(el: Element): void {
  const props = reactProps(el);
  if (props && typeof props === "object" && "onClick" in props)
    (props as { onClick?: () => void }).onClick?.();
}

const openOutputs: TerminalPlacement = {
  ...INITIAL_PLACEMENT,
  toolboxOpen: true,
  toolboxTab: "outputs",
};
const pinnedOutputs: TerminalPlacement = { ...openOutputs, toolboxPinned: true };

function artifact(name: string): ThreadArtifactItem {
  return {
    id: `artifact-${name}`,
    name,
    displayPath: name,
    mentionPath: name,
    kind: "document",
  };
}

function tree(
  refreshKey: string,
  onPlacement: (action: PlacementAction) => void,
  placement: TerminalPlacement = openOutputs,
  readOnly = false,
  onGeneralChanges?: () => void,
): ReactElement {
  return createElement(
    LanguageContext.Provider,
    { value: "en" },
    createElement(ToolboxPanel, {
      thread,
      refreshKey,
      placement,
      onPlacement,
      readOnly,
      onGeneralChanges,
    }),
  );
}

function artifactListCalls(): number {
  return clientMock.callApi.mock.calls.filter((call) => call[0] === "artifacts:list").length;
}

beforeEach(() => {
  clientMock.callApi.mockReset();
  clientMock.listeners.length = 0;
  clientMock.callApi.mockImplementation((channel: string) => {
    if (channel === "artifacts:list") return Promise.resolve([]);
    return Promise.resolve(null);
  });
});

describe("P1-41 mounted Toolbox outputs panel", () => {
  it("loads outputs when opened and refreshes for refreshKey and checkpoints-changed", async () => {
    const dom = installMountedDom();
    try {
      clientMock.callApi.mockImplementation((channel: string) => {
        if (channel === "artifacts:list") return Promise.resolve([artifact("report.pdf")]);
        return Promise.resolve(null);
      });
      const container = patchMountContainer(dom.document.createElement("div"));
      dom.document.body.appendChild(container);
      const root = createRoot(container);
      const actions: string[] = [];

      await act(async () => {
        root.render(tree("0", (action) => actions.push(action.type), INITIAL_PLACEMENT));
      });
      expect(artifactListCalls()).toBe(0);
      const toolboxButton = Array.from(container.getElementsByTagName("button"))[0]!;
      await act(async () => {
        click(toolboxButton);
      });
      expect(actions).toContain("toggleToolbox");

      await act(async () => {
        root.render(tree("0", (action) => actions.push(action.type), openOutputs));
      });
      expect(container.textContent ?? "").toContain("report.pdf");
      expect(artifactListCalls()).toBe(1);
      expect(actions).toContain("threadSwitched");

      await act(async () => {
        root.render(tree("1", (action) => actions.push(action.type)));
      });
      expect(artifactListCalls()).toBe(2);

      await act(async () => {
        for (const listener of [...clientMock.listeners]) {
          listener({ type: "checkpoints-changed", threadId: thread.id });
        }
      });
      expect(artifactListCalls()).toBe(3);
      expect(container.textContent ?? "").toContain("report.pdf");

      await act(async () => {
        root.unmount();
      });
    } finally {
      dom.cleanup();
    }
  });

  it("discards a stale artifacts:list response superseded by a newer refresh", async () => {
    const dom = installMountedDom();
    try {
      const pending: Array<(items: ThreadArtifactItem[]) => void> = [];
      clientMock.callApi.mockImplementation((channel: string) => {
        if (channel === "artifacts:list") {
          return new Promise<ThreadArtifactItem[]>((resolve) => pending.push(resolve));
        }
        return Promise.resolve(null);
      });
      const container = patchMountContainer(dom.document.createElement("div"));
      dom.document.body.appendChild(container);
      const root = createRoot(container);

      await act(async () => {
        root.render(tree("0", () => {}));
      });
      expect(pending).toHaveLength(1);
      await act(async () => {
        root.render(tree("1", () => {}));
      });
      expect(pending).toHaveLength(2);

      await act(async () => {
        pending[0]!([artifact("stale.pdf")]);
      });
      expect(container.textContent ?? "").not.toContain("stale.pdf");

      await act(async () => {
        pending[1]!([artifact("current.pdf")]);
      });
      expect(container.textContent ?? "").toContain("current.pdf");
      expect(container.textContent ?? "").not.toContain("stale.pdf");

      await act(async () => {
        root.unmount();
      });
    } finally {
      dom.cleanup();
    }
  });

  it("closes the floating outputs panel for outside clicks and Escape", async () => {
    const dom = installMountedDom();
    try {
      const container = patchMountContainer(dom.document.createElement("div"));
      dom.document.body.appendChild(container);
      const root = createRoot(container);
      const actions: string[] = [];
      await act(async () => {
        root.render(tree("0", (action) => actions.push(action.type)));
      });
      const closeCount = () => actions.filter((a) => a === "closeToolbox").length;

      const inside = container.firstChild as Element;
      setRuntimeProp(inside, "closest", () => null);
      dom.fireDocument("mousedown", { target: inside });
      expect(closeCount()).toBe(0);

      const outside = dom.document.createElement("button");
      setRuntimeProp(outside, "closest", () => null);
      dom.fireDocument("mousedown", { target: outside });
      expect(closeCount()).toBe(1);

      dom.fireDocument("keydown", { key: "Escape", target: { closest: () => null } });
      expect(closeCount()).toBe(2);

      await act(async () => {
        root.unmount();
      });
    } finally {
      dom.cleanup();
    }
  });

  it("keeps a pinned toolbox open for outside clicks and reports pin state", async () => {
    const dom = installMountedDom();
    try {
      const container = patchMountContainer(dom.document.createElement("div"));
      dom.document.body.appendChild(container);
      const root = createRoot(container);
      const actions: string[] = [];
      await act(async () => {
        root.render(tree("0", (action) => actions.push(action.type), pinnedOutputs));
      });

      const pin = Array.from(container.getElementsByTagName("button")).find((b) => b.getAttribute("aria-label") === "Keep toolbox open");
      expect(pin).toBeDefined();
      expect(pin?.getAttribute("aria-pressed")).toBe("true");
      const outside = dom.document.createElement("button");
      setRuntimeProp(outside, "closest", () => null);
      dom.fireDocument("mousedown", { target: outside });
      expect(actions).not.toContain("closeToolbox");

      await act(async () => {
        click(pin!);
      });
      expect(actions).toContain("toggleToolboxPin");
      await act(async () => {
        root.unmount();
      });
    } finally {
      dom.cleanup();
    }
  });

  it("clears turn-focused changes when the toolbox reopens or reselects Changes generally", async () => {
    const dom = installMountedDom();
    try {
      const container = patchMountContainer(dom.document.createElement("div"));
      dom.document.body.appendChild(container);
      const root = createRoot(container);
      let generalCalls = 0;
      const onGeneral = () => { generalCalls += 1; };
      const closedChanges: TerminalPlacement = { ...INITIAL_PLACEMENT, toolboxTab: "changes" };
      const openChanges: TerminalPlacement = { ...closedChanges, toolboxOpen: true };

      await act(async () => {
        root.render(tree("0", () => {}, closedChanges, false, onGeneral));
      });
      const toolboxButton = Array.from(container.getElementsByTagName("button"))[0]!;
      await act(async () => {
        click(toolboxButton);
      });
      expect(generalCalls).toBe(1);

      await act(async () => {
        root.render(tree("0", () => {}, openChanges, false, onGeneral));
      });
      const tabByName = (name: string) =>
        Array.from(container.getElementsByTagName("button")).find((b) => b.getAttribute("data-tab") === name);
      await act(async () => {
        click(tabByName("outputs")!);
      });
      expect(generalCalls).toBe(1);

      await act(async () => {
        root.render(tree("0", () => {}, openOutputs, false, onGeneral));
      });
      await act(async () => {
        click(tabByName("changes")!);
      });
      expect(generalCalls).toBe(2);

      await act(async () => {
        root.unmount();
      });
    } finally {
      dom.cleanup();
    }
  });

  it("opens read-only outputs for inspection without composer-reference mutation", async () => {
    const dom = installMountedDom();
    try {
      clientMock.callApi.mockImplementation((channel: string) => {
        if (channel === "artifacts:list") return Promise.resolve([artifact("readonly.pdf")]);
        return Promise.resolve(null);
      });
      const container = patchMountContainer(dom.document.createElement("div"));
      dom.document.body.appendChild(container);
      const root = createRoot(container);

      await act(async () => {
        root.render(tree("0", () => {}, openOutputs, true));
      });
      expect(container.textContent ?? "").toContain("readonly.pdf");
      const buttons = Array.from(container.getElementsByTagName("button"));
      const toolboxButton = buttons.find((b) => b.getAttribute("aria-label") === "Toolbox");
      expect(toolboxButton).toBeDefined();
      expect((reactProps(toolboxButton!) as { disabled?: boolean } | undefined)?.disabled).not.toBe(true);
      expect(buttons.filter((b) => b.getAttribute("aria-label") === "Reference in chat")).toHaveLength(0);
      expect(buttons.filter((b) => b.getAttribute("aria-label") === "Reveal in File Explorer")).toHaveLength(1);

      await act(async () => {
        root.unmount();
      });
    } finally {
      dom.cleanup();
    }
  });
});
