// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-16.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Issue #530 audit coverage: the main window's frozen quick-chat chord is
// dispatched through the window keydown listener and reaches quick:toggle
// only while Quick chat is enabled.

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { DOMImplementation } from "@xmldom/xmldom";
import { describe, expect, it, vi } from "vitest";
import { defaultSettings } from "../src/main/store";
import type { Snapshot } from "../src/shared/types";

vi.mock("../src/renderer/terminalRegistry", () => ({
  ensureTerminalBridge: () => {},
  setCodeFontOffset: () => {},
}));
vi.mock("../src/renderer/components/Sidebar", () => ({
  Sidebar: () => null,
  SidebarGlyph: () => null,
}));
vi.mock("../src/renderer/components/ChatView", () => ({ ChatView: () => null }));
vi.mock("../src/renderer/components/CommandPalette", () => ({ CommandPalette: () => null }));
vi.mock("../src/renderer/components/SettingsModal", () => ({ SettingsModal: () => null }));
vi.mock("../src/renderer/components/LinkPopover", () => ({ LinkPopover: () => null }));
vi.mock("../src/renderer/components/HelperPanel", () => ({ HelperPanel: () => null }));
vi.mock("../src/renderer/components/TerminalPanel", () => ({ TerminalPanel: () => null }));
vi.mock("../src/renderer/components/GitPanel", () => ({ GitPanel: () => null }));
vi.mock("../src/renderer/components/GlobalWeatherLayer", () => ({ GlobalWeatherLayer: () => null }));

type GlobalDomSlots = {
  window?: unknown;
  document?: unknown;
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};

function setRuntimeProp(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, configurable: true });
}

function patchEventTarget(target: object): void {
  setRuntimeProp(target, "addEventListener", () => {});
  setRuntimeProp(target, "removeEventListener", () => {});
  setRuntimeProp(target, "dispatchEvent", () => true);
}

function installAppDom(invoke: (channel: string, payload: unknown) => Promise<unknown>): {
  document: Document;
  fireKey: (event: unknown) => void;
  cleanup: () => void;
} {
  const globals = globalThis as GlobalDomSlots;
  const previousWindow = globals.window;
  const previousDocument = globals.document;
  const previousActEnvironment = globals.IS_REACT_ACT_ENVIRONMENT;
  const doc = new DOMImplementation().createDocument(null, "html", null) as Document;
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
  const originalCreateElement = doc.createElement.bind(doc);
  setRuntimeProp(doc, "createElement", (tag: string) => {
    const el = originalCreateElement(tag);
    patchEventTarget(el);
    return el;
  });
  const head = doc.createElement("head");
  const body = doc.createElement("body");
  setRuntimeProp(doc.documentElement, "dataset", {});
  setRuntimeProp(doc.documentElement, "style", { setProperty: () => {} });
  doc.documentElement.appendChild(head);
  doc.documentElement.appendChild(body);
  setRuntimeProp(doc, "head", head);
  setRuntimeProp(doc, "body", body);
  setRuntimeProp(doc, "hasFocus", () => true);
  patchEventTarget(doc);
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const eventListeners: Array<(event: unknown) => void> = [];
  const testWindow = {
    document: doc,
    HTMLIFrameElement: function HTMLIFrameElement(): void {},
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      listeners.set(type, [...(listeners.get(type) ?? []), fn]);
    },
    removeEventListener: (type: string, fn: (event: unknown) => void) => {
      listeners.set(type, (listeners.get(type) ?? []).filter((f) => f !== fn));
    },
    dispatchEvent: () => true,
    setTimeout,
    clearTimeout,
    tivano: {
      platform: "win32",
      invoke,
      onEvent: (fn: (event: unknown) => void) => {
        eventListeners.push(fn);
        return () => {
          const idx = eventListeners.indexOf(fn);
          if (idx >= 0) eventListeners.splice(idx, 1);
        };
      },
    },
  };
  setRuntimeProp(doc, "defaultView", testWindow);
  globals.document = doc;
  globals.window = testWindow;
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  return {
    document: doc,
    fireKey: (event: unknown) => {
      for (const fn of [...(listeners.get("keydown") ?? [])]) fn(event);
    },
    cleanup: () => {
      if (previousWindow === undefined) delete globals.window;
      else globals.window = previousWindow;
      if (previousDocument === undefined) delete globals.document;
      else globals.document = previousDocument;
      if (previousActEnvironment === undefined) delete globals.IS_REACT_ACT_ENVIRONMENT;
      else globals.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
    },
  };
}

function snapshotWithQuickChat(enabled: boolean): Snapshot {
  return {
    projects: [],
    threads: [],
    selectedThreadId: null,
    settings: {
      ...defaultSettings(),
      quickChatEnabled: enabled,
    },
    info: {
      appVersion: "0.0.0-test",
      providerId: "mock",
      providerLabel: "mock",
      mock: true,
      mode: "mock",
    },
    rev: 0,
    tokenActivity: {},
  } as unknown as Snapshot;
}

function quickChordEvent(): { event: KeyboardEvent; prevented: () => boolean } {
  let prevented = false;
  const event = {
    code: "Space",
    ctrlKey: true,
    altKey: false,
    shiftKey: true,
    metaKey: false,
    repeat: false,
    preventDefault: () => {
      prevented = true;
    },
    get defaultPrevented() {
      return prevented;
    },
  } as KeyboardEvent;
  return { event, prevented: () => prevented };
}

async function mountApp(enabled: boolean): Promise<{
  invocations: string[];
  fireKey: (event: unknown) => void;
  unmount: () => Promise<void>;
  cleanup: () => void;
}> {
  const invocations: string[] = [];
  const never = new Promise<unknown>(() => {});
  const dom = installAppDom(async (channel) => {
    invocations.push(channel);
    if (channel === "state:get") return never;
    return undefined;
  });
  const { clientStore } = await import("../src/renderer/client");
  const { App } = await import("../src/renderer/app");
  clientStore.beginHydration();
  clientStore.snapshot = null;
  clientStore.lastError = null;
  clientStore.view = { snapshot: null, lastError: null, weatherFlashes: {} };
  const container = dom.document.createElement("div");
  patchEventTarget(container);
  dom.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(App));
  });
  clientStore.view = { snapshot: snapshotWithQuickChat(enabled), lastError: null, weatherFlashes: {} };
  invocations.length = 0;
  return {
    invocations,
    fireKey: dom.fireKey,
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
    },
    cleanup: dom.cleanup,
  };
}

describe("main-window Quick chat shortcut dispatch", () => {
  it("dispatches the frozen Windows Ctrl+Shift+Space chord to quick:toggle while enabled", async () => {
    const mounted = await mountApp(true);
    try {
      const press = quickChordEvent();
      await act(async () => {
        mounted.fireKey(press.event);
        await Promise.resolve();
      });
      expect(mounted.invocations).toContain("quick:toggle");
      expect(press.prevented()).toBe(true);
    } finally {
      await mounted.unmount();
      mounted.cleanup();
    }
  });

  it("swallows the chord without a quick:toggle action while Quick chat is disabled", async () => {
    const mounted = await mountApp(false);
    try {
      const press = quickChordEvent();
      await act(async () => {
        mounted.fireKey(press.event);
        await Promise.resolve();
      });
      expect(mounted.invocations).not.toContain("quick:toggle");
      expect(press.prevented()).toBe(true);
    } finally {
      await mounted.unmount();
      mounted.cleanup();
    }
  });
});
