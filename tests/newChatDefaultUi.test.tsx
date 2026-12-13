// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-01.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-42 UI coverage: Quick chat's automatic chip honestly previews the
// usable saved preset, refreshes when the persistent window is refocused,
// and Settings > Conversation exposes the preset default picker.

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { DOMImplementation } from "@xmldom/xmldom";
import { afterEach, describe, expect, it } from "vitest";
import { defaultSettings } from "../src/main/store";
import { QuickChat } from "../src/renderer/components/QuickChat";
import { SettingsModal } from "../src/renderer/components/SettingsModal";
import { LanguageContext } from "../src/renderer/locale";
import { newHydraPair } from "../src/shared/hydra";
import type { AppInfo, Settings, Snapshot } from "../src/shared/types";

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

function installQuickDom(invoke: (channel: string, payload: unknown) => Promise<unknown>): {
  document: Document;
  fireFocus: () => void;
  fireEvent: (event: unknown) => void;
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
    setRuntimeProp(el, "focus", () => {});
    setRuntimeProp(el, "blur", () => {});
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
  patchEventTarget(doc);
  const listeners = new Map<string, Array<() => void>>();
  const eventListeners: Array<(event: unknown) => void> = [];
  const testWindow = {
    document: doc,
    HTMLIFrameElement: function HTMLIFrameElement(): void {},
    addEventListener: (type: string, fn: () => void) => {
      listeners.set(type, [...(listeners.get(type) ?? []), fn]);
    },
    removeEventListener: (type: string, fn: () => void) => {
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
    fireFocus: () => {
      for (const fn of listeners.get("focus") ?? []) fn();
    },
    fireEvent: (event: unknown) => {
      for (const fn of [...eventListeners]) fn(event);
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

function patchMountContainer(container: Element): Element {
  patchEventTarget(container);
  return container;
}

function syntheticInfo(mode: "mock" | "codex", codexState?: "fixture" | "unconfigured" | "unsupported"): AppInfo {
  return {
    appVersion: "0.1.0",
    baselineTag: "v3.0.26",
    baselineCommit: "23ac46c6f2e922d62b1a388f3ead7c42260e2dd4",
    dataRoot: "C:\\synthetic\\data",
    providerId: mode,
    providerLabel: mode,
    mock: true,
    mode,
    realCli: { status: "not-configured" },
    home: "C:\\synthetic\\home",
    worktreesDir: "C:\\synthetic\\data\\worktrees",
    ...(codexState ? { codex: { state: codexState, protocolPin: "test", cliVersion: "unknown" } } : {}),
  } as AppInfo;
}

describe("P2-42 preset picker UI", () => {
  it("Quick chat keeps automatic Last selection non-preset while presets remain in the cycle", async () => {
    const pair = { ...newHydraPair("mock"), name: "Synthetic team" };
    const settings: Settings = {
      ...defaultSettings(),
      hydraEnabled: true,
      hydraPairs: [pair],
      newThreadDefaultPairId: pair.id,
    };
    const snapshot = { projects: [], threads: [], selectedThreadId: null, activeTurns: {}, settings } as unknown as Snapshot;
    const dom = installQuickDom(async (channel) => {
      if (channel === "models:list") return { state: "pending", reason: "synthetic pending" };
      if (channel === "state:get") return snapshot;
      if (channel === "app:info") return syntheticInfo("mock");
      throw new Error(`unexpected IPC channel ${channel}`);
    });
    try {
      const container = patchMountContainer(dom.document.createElement("div"));
      dom.document.body.appendChild(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(createElement(QuickChat));
      });
      expect(container.toString()).toContain("Default: Synthetic team");
      expect(container.toString()).toContain('data-quick-choice-count="3"');
      expect(container.toString()).toContain('data-quick-preset-count="1"');
      expect(container.toString()).not.toContain('class="quick-model"></button>');

      settings.hydraPairs = [];
      await act(async () => {
        dom.fireFocus();
        await Promise.resolve();
      });
      expect(container.toString()).toContain("Last selection");
      expect(container.toString()).toContain('data-quick-choice-count="2"');
      expect(container.toString()).toContain('data-quick-preset-count="0"');
      expect(container.toString()).not.toContain("Synthetic team");
      await act(async () => {
        root.unmount();
      });
    } finally {
      dom.cleanup();
    }
  });

  it("P0-21 renders the frozen quick-chat card composition", async () => {
    const settings: Settings = { ...defaultSettings(), hydraEnabled: true };
    const snapshot = {
      projects: [],
      threads: [],
      selectedThreadId: null,
      activeTurns: {},
      settings,
    } as unknown as Snapshot;
    const dom = installQuickDom(async (channel) => {
      if (channel === "models:list") return { state: "pending", reason: "synthetic pending" };
      if (channel === "state:get") return snapshot;
      if (channel === "app:info") return syntheticInfo("mock");
      if (channel === "quick:resize") return undefined;
      throw new Error(`unexpected IPC channel ${channel}`);
    });
    try {
      const container = patchMountContainer(dom.document.createElement("div"));
      dom.document.body.appendChild(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(createElement(QuickChat));
      });
      const html = container.toString();
      expect(html).toContain('class="quick-stage"');
      expect(html).toContain('class="quick-root"');
      expect(html).toContain('class="quick-input"');
      expect(html).toContain("Ask anything, or hand the agent a task…");
      expect(html).toContain('class="quick-actions"');
      expect(html).toContain('aria-label="Add files, chats, or skills"');
      expect(html).toContain('aria-label="Open in Tivano"');
      expect(html).toContain('class="quick-send"');
      expect(html).toContain('class="quick-file-input"');
      await act(async () => {
        root.unmount();
      });
    } finally {
      dom.cleanup();
    }
  });

  it("P0-21 Quick chat follows a settings-language change", async () => {
    const settings: Settings = { ...defaultSettings(), language: "zh-Hans" };
    const snapshot = {
      projects: [],
      threads: [],
      selectedThreadId: null,
      activeTurns: {},
      settings,
    } as unknown as Snapshot;
    const dom = installQuickDom(async (channel) => {
      if (channel === "models:list") return { state: "pending", reason: "synthetic pending" };
      if (channel === "state:get") return snapshot;
      if (channel === "app:info") return syntheticInfo("mock");
      if (channel === "quick:resize") return undefined;
      throw new Error(`unexpected IPC channel ${channel}`);
    });
    try {
      const container = patchMountContainer(dom.document.createElement("div"));
      dom.document.body.appendChild(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(createElement(QuickChat));
      });
      expect(container.toString()).toContain("问点什么，或交给智能体一项任务…");
      settings.language = "en";
      await act(async () => {
        dom.fireEvent({ type: "settings-changed", settings });
        await Promise.resolve();
      });
      expect(container.toString()).toContain("Ask anything, or hand the agent a task…");
      await act(async () => {
        root.unmount();
      });
    } finally {
      dom.cleanup();
    }
  });

  it("Settings > Conversation lists a usable preset and marks an unavailable Codex preset honestly", () => {
    const pair = { ...newHydraPair("codex"), name: "Codex team" };
    const settings: Settings = {
      ...defaultSettings(),
      hydraEnabled: true,
      hydraPairs: [pair],
      newThreadDefaultPairId: pair.id,
    };
    const html = renderToStaticMarkup(
      createElement(
        LanguageContext.Provider,
        { value: "en" },
        createElement(SettingsModal, {
          settings,
          info: syntheticInfo("codex", "unconfigured"),
          threads: [],
          projects: [],
          tokenActivity: {},
          initialPage: "conversation",
          onClose: () => {},
        }),
      ),
    );
    expect(html).toContain("Default model");
    expect(html).toContain("Last selection");
    expect(html).toContain("The selected pairing is unavailable. New chats will use Last selection.");
  });
});
