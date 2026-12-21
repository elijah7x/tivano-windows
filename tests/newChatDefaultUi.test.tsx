// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-16.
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
import { TURN_TEXT_LIMIT } from "../src/shared/types";
import type { AppInfo, ChatThread, Project, Settings, Snapshot } from "../src/shared/types";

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
  activeElement: () => Element | null;
  fireFocus: () => void;
  fireEvent: (event: unknown) => void;
  cleanup: () => void;
} {
  const globals = globalThis as GlobalDomSlots;
  const previousWindow = globals.window;
  const previousDocument = globals.document;
  const previousActEnvironment = globals.IS_REACT_ACT_ENVIRONMENT;
  const doc = new DOMImplementation().createDocument(null, "html", null) as Document;
  let activeElement: Element | null = null;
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
    setRuntimeProp(el, "style", { setProperty: () => {}, removeProperty: () => {} });
    setRuntimeProp(el, "focus", () => {
      activeElement = el;
    });
    setRuntimeProp(el, "blur", () => {
      if (activeElement === el) activeElement = null;
    });
    setRuntimeProp(el, "setSelectionRange", (start: number, end: number) => {
      setRuntimeProp(el, "selectionStart", start);
      setRuntimeProp(el, "selectionEnd", end);
    });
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
    activeElement: () => activeElement,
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

function reactProps(el: Element): Record<string, unknown> {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  return key ? (Reflect.get(el, key) as Record<string, unknown>) : {};
}

function setTextareaValue(el: Element, value: string): void {
  setRuntimeProp(el, "value", value);
  setRuntimeProp(el, "selectionStart", value.length);
  const onChange = reactProps(el).onChange as ((event: object) => void) | undefined;
  onChange?.({ target: el, currentTarget: el });
}

function typeIntoFocusedElement(dom: { activeElement: () => Element | null }, text: string): void {
  const el = dom.activeElement();
  if (!el) throw new Error("no focused element for typing");
  for (const key of text) {
    keydownElement(el, key);
    const currentValue = Reflect.get(el, "value");
    const current = typeof currentValue === "string" ? currentValue : "";
    const rawStart = Reflect.get(el, "selectionStart");
    const rawEnd = Reflect.get(el, "selectionEnd");
    const start = typeof rawStart === "number" ? rawStart : current.length;
    const end = typeof rawEnd === "number" ? rawEnd : start;
    const next = current.slice(0, start) + key + current.slice(end);
    const caret = start + key.length;
    setRuntimeProp(el, "value", next);
    setRuntimeProp(el, "selectionStart", caret);
    setRuntimeProp(el, "selectionEnd", caret);
    const onChange = reactProps(el).onChange as ((event: object) => void) | undefined;
    onChange?.({ target: el, currentTarget: el });
  }
}

function buttonByAria(container: Element, label: string): Element {
  const button = Array.from(container.getElementsByTagName("button")).find(
    (el) => el.getAttribute("aria-label") === label,
  );
  if (!button) throw new Error(`missing button ${label}`);
  return button;
}

function focusElement(el: Element): void {
  const focus = Reflect.get(el, "focus") as (() => void) | undefined;
  focus?.();
}

function clickElement(el: Element): void {
  const onClick = reactProps(el).onClick as ((event: object) => void) | undefined;
  onClick?.({});
}

function mouseDownElement(el: Element): void {
  const onMouseDown = reactProps(el).onMouseDown as ((event: object) => void) | undefined;
  onMouseDown?.({ button: 0, preventDefault: () => {} });
}

function keydownElement(el: Element, key: string): void {
  const onKeyDown = reactProps(el).onKeyDown as ((event: object) => void) | undefined;
  onKeyDown?.({
    key,
    target: el,
    currentTarget: el,
    nativeEvent: { isComposing: false },
    preventDefault: () => {},
  });
}

function setInputValue(el: Element, value: string): void {
  setRuntimeProp(el, "value", value);
  const onChange = reactProps(el).onChange as ((event: object) => void) | undefined;
  onChange?.({ target: el, currentTarget: el });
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

function quickCatalogSnapshot(settings: Settings, info: AppInfo): Snapshot {
  const project: Project = {
    id: "11111111-1111-4111-8111-111111111111",
    name: "Synthetic project",
    createdAt: 1,
    expanded: true,
    directory: "C:\\synthetic\\project",
  };
  const thread: ChatThread = {
    id: "22222222-2222-4222-8222-222222222222",
    projectId: project.id,
    title: "Synthetic chat",
    createdAt: 1,
    updatedAt: 2,
    messages: [],
    turn: null,
    sessionGrants: [],
  };
  return {
    projects: [project],
    threads: [thread],
    selectedThreadId: null,
    settings,
    info,
    rev: 0,
    tokenActivity: {},
  };
}

describe("P2-42 preset picker UI", () => {
  it("Quick chat keeps automatic Last selection non-preset while presets remain in the cycle", async () => {
    const pair = { ...newHydraPair("mock"), name: "Synthetic team" };
    const settings: Settings = {
      ...defaultSettings(),
      language: "en",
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
    const settings: Settings = { ...defaultSettings(), language: "en", hydraEnabled: true };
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

  it("P0-21 resizes Quick chat when provider slash rows arrive after the menu opens", async () => {
    const settings: Settings = { ...defaultSettings(), language: "en", hydraEnabled: true };
    const info = { ...syntheticInfo("codex", "fixture"), supportsCompact: true as const };
    const project = {
      id: "11111111-1111-4111-8111-111111111111",
      name: "Synthetic project",
      createdAt: 1,
      expanded: true,
      directory: "C:\\synthetic\\project",
    };
    const thread = {
      id: "22222222-2222-4222-8222-222222222222",
      projectId: project.id,
      title: "Synthetic chat",
      createdAt: 1,
      updatedAt: 2,
      messages: [],
      turn: null,
      sessionGrants: [],
    };
    const snapshot = {
      projects: [project],
      threads: [thread],
      selectedThreadId: null,
      activeTurns: {},
      settings,
      info,
      rev: 0,
      tokenActivity: {},
    } as unknown as Snapshot;
    let slashCalls = 0;
    let resizeCalls = 0;
    let resolveSlash: ((value: { commands: Array<{ name: string; detail: string; isBuiltIn: boolean }> }) => void) | undefined;
    const slashResult = new Promise<{ commands: Array<{ name: string; detail: string; isBuiltIn: boolean }> }>((resolve) => {
      resolveSlash = resolve;
    });
    const dom = installQuickDom(async (channel) => {
      if (channel === "models:list") return { state: "pending", reason: "synthetic pending" };
      if (channel === "state:get") return snapshot;
      if (channel === "app:info") return info;
      if (channel === "quick:resize") {
        resizeCalls += 1;
        return undefined;
      }
      if (channel === "slash:list") {
        slashCalls += 1;
        return slashResult;
      }
      throw new Error(`unexpected IPC channel ${channel}`);
    });
    try {
      const container = patchMountContainer(dom.document.createElement("div"));
      dom.document.body.appendChild(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(createElement(QuickChat));
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(slashCalls).toBeGreaterThan(0);

      const textarea = container.getElementsByTagName("textarea")[0]!;
      await act(async () => {
        setTextareaValue(textarea, "/");
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(container.textContent ?? "").toContain("Commands · Recently used first");
      const beforeProviderRows = resizeCalls;

      await act(async () => {
        resolveSlash?.({
          commands: [{ name: "review-pr", detail: "Review a pull request", isBuiltIn: false }],
        });
        await Promise.resolve();
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(container.textContent ?? "").toContain("/review-pr");
      expect(resizeCalls).toBeGreaterThan(beforeProviderRows);
      await act(async () => {
        root.unmount();
      });
    } finally {
      dom.cleanup();
    }
  });

  it("P0-21 moves Quick chat slash selection to a hovered row", async () => {
    const settings: Settings = { ...defaultSettings(), language: "en", hydraEnabled: true };
    const info = { ...syntheticInfo("codex", "fixture"), supportsCompact: true as const };
    const project = {
      id: "11111111-1111-4111-8111-111111111111",
      name: "Synthetic project",
      createdAt: 1,
      expanded: true,
      directory: "C:\\synthetic\\project",
    };
    const thread = {
      id: "22222222-2222-4222-8222-222222222222",
      projectId: project.id,
      title: "Synthetic chat",
      createdAt: 1,
      updatedAt: 2,
      messages: [],
      turn: null,
      sessionGrants: [],
    };
    const snapshot = {
      projects: [project],
      threads: [thread],
      selectedThreadId: null,
      activeTurns: {},
      settings,
      info,
      rev: 0,
      tokenActivity: {},
    } as unknown as Snapshot;
    const dom = installQuickDom(async (channel) => {
      if (channel === "models:list") return { state: "pending", reason: "synthetic pending" };
      if (channel === "state:get") return snapshot;
      if (channel === "app:info") return info;
      if (channel === "quick:resize") return undefined;
      if (channel === "slash:list") {
        return { commands: [{ name: "review-pr", detail: "Review a pull request", isBuiltIn: false }] };
      }
      throw new Error(`unexpected IPC channel ${channel}`);
    });
    try {
      const container = patchMountContainer(dom.document.createElement("div"));
      dom.document.body.appendChild(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(createElement(QuickChat));
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      const textarea = container.getElementsByTagName("textarea")[0]!;
      await act(async () => {
        setTextareaValue(textarea, "/");
      });
      let options: Element[] = [];
      for (let attempt = 0; attempt < 10; attempt++) {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
        });
        options = Array.from(container.getElementsByTagName("button")).filter(
          (el) => el.getAttribute("role") === "option",
        );
        if (options.length === 3) break;
      }
      expect(options).toHaveLength(3);
      expect(options[0]?.getAttribute("aria-selected")).toBe("true");
      expect(options.filter((el) => el.getAttribute("aria-selected") === "true")).toHaveLength(1);

      await act(async () => {
        const onMouseEnter = reactProps(options[1]!).onMouseEnter as ((event: object) => void) | undefined;
        expect(typeof onMouseEnter).toBe("function");
        onMouseEnter?.({});
        await Promise.resolve();
      });

      const after = Array.from(container.getElementsByTagName("button")).filter(
        (el) => el.getAttribute("role") === "option",
      );
      expect(after[1]?.getAttribute("aria-selected")).toBe("true");
      expect(after[0]?.getAttribute("aria-selected")).toBe("false");
      expect(after.filter((el) => el.getAttribute("aria-selected") === "true")).toHaveLength(1);
      await act(async () => {
        root.unmount();
      });
    } finally {
      dom.cleanup();
    }
  });

  it("P0-21 refreshes, coalesces, and retries provider commands in the Quick chat skills chest", async () => {
    const settings: Settings = { ...defaultSettings(), language: "en", hydraEnabled: true };
    const info = { ...syntheticInfo("codex", "fixture"), supportsCompact: true as const };
    const snapshot = quickCatalogSnapshot(settings, info);
    type SlashListResult = {
      commands?: Array<{ name: string; detail: string; isBuiltIn: boolean }>;
      error?: string;
    };
    const slashPayloads: Array<{ projectId?: string; force?: boolean }> = [];
    const pendingSlash: Array<(value: SlashListResult) => void> = [];
    const dom = installQuickDom(async (channel, payload) => {
      if (channel === "models:list") return { state: "pending", reason: "synthetic pending" };
      if (channel === "state:get") return snapshot;
      if (channel === "app:info") return info;
      if (channel === "quick:resize") return undefined;
      if (channel === "mention:search") return { paths: [] };
      if (channel === "downloads:list") return [];
      if (channel === "slash:list") {
        slashPayloads.push(payload as { projectId?: string; force?: boolean });
        return new Promise<SlashListResult>((resolve) => {
          pendingSlash.push(resolve);
        });
      }
      throw new Error(`unexpected IPC channel ${channel}`);
    });
    const flush = async (ms = 10) => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, ms));
      });
    };
    try {
      const container = patchMountContainer(dom.document.createElement("div"));
      dom.document.body.appendChild(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(createElement(QuickChat));
      });
      await flush();
      expect(slashPayloads).toHaveLength(1);
      expect(slashPayloads[0]).toMatchObject({
        projectId: snapshot.projects[0]?.id,
        force: false,
      });

      await act(async () => {
        pendingSlash[0]!({ commands: [], error: "catalog offline" });
        await Promise.resolve();
      });
      await flush();

      const addContext = buttonByAria(container, "Add files, chats, or skills");
      await act(async () => {
        clickElement(addContext);
        await Promise.resolve();
      });
      await flush();
      expect(slashPayloads).toHaveLength(2);
      expect(slashPayloads[1]).toMatchObject({ force: false });

      const skillsTab = Array.from(container.getElementsByTagName("button")).find(
        (el) => el.getAttribute("role") === "tab" && el.textContent === "Skills",
      );
      expect(skillsTab).toBeTruthy();
      await act(async () => {
        mouseDownElement(skillsTab!);
        await Promise.resolve();
      });
      await flush();
      expect(slashPayloads).toHaveLength(2);

      await act(async () => {
        clickElement(addContext);
        await Promise.resolve();
      });
      await flush();
      const textarea = container.getElementsByTagName("textarea")[0]!;
      await act(async () => {
        setTextareaValue(textarea, "/");
      });
      await flush();
      expect(slashPayloads).toHaveLength(2);

      await act(async () => {
        pendingSlash[1]!({ commands: [], error: "catalog offline" });
        await Promise.resolve();
      });
      await flush();
      expect(container.textContent ?? "").toContain("catalog offline");
      expect(container.textContent ?? "").toContain("Retry loading commands");

      const retry = Array.from(container.getElementsByTagName("button")).find(
        (el) => (el.getAttribute("class") ?? "").includes("quick-command-retry"),
      );
      expect(retry).toBeTruthy();
      await act(async () => {
        mouseDownElement(retry!);
        await Promise.resolve();
      });
      await flush();
      expect(slashPayloads).toHaveLength(3);
      expect(slashPayloads[2]).toMatchObject({ force: true });

      await act(async () => {
        pendingSlash[2]!({
          commands: [{ name: "review-pr", detail: "Review a pull request", isBuiltIn: false }],
        });
        await Promise.resolve();
      });
      await flush();
      expect(container.textContent ?? "").toContain("/review-pr");
      expect(container.textContent ?? "").not.toContain("catalog offline");
      await act(async () => {
        root.unmount();
      });
    } finally {
      dom.cleanup();
    }
  });

  it("P0-21 renders provider command detail verbatim and matches Swift built-in detail surfaces", async () => {
    const settings: Settings = { ...defaultSettings(), hydraEnabled: true, language: "zh-Hans" };
    const info = syntheticInfo("codex", "fixture");
    const snapshot = quickCatalogSnapshot(settings, info);
    const dom = installQuickDom(async (channel) => {
      if (channel === "models:list") return { state: "pending", reason: "synthetic pending" };
      if (channel === "state:get") return snapshot;
      if (channel === "app:info") return info;
      if (channel === "quick:resize") return undefined;
      if (channel === "mention:search") return { paths: [] };
      if (channel === "downloads:list") return [];
      if (channel === "slash:list") {
        return { commands: [{ name: "send-pr", detail: "Send", isBuiltIn: false }] };
      }
      throw new Error(`unexpected IPC channel ${channel}`);
    });
    const flush = async (ms = 10) => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, ms));
      });
    };
    try {
      const container = patchMountContainer(dom.document.createElement("div"));
      dom.document.body.appendChild(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(createElement(QuickChat));
      });
      await flush();

      const textarea = container.getElementsByTagName("textarea")[0]!;
      await act(async () => {
        setTextareaValue(textarea, "/");
      });
      await flush();
      expect(container.textContent ?? "").toContain("/send-pr");
      expect(container.textContent ?? "").toContain("Send");
      expect(container.textContent ?? "").toContain("Turn plan mode on or off");
      expect(container.textContent ?? "").not.toContain("开启或关闭计划模式");

      const providerOption = Array.from(container.getElementsByTagName("button")).find(
        (el) => el.getAttribute("role") === "option" && (el.textContent ?? "").includes("/send-pr"),
      );
      expect(providerOption).toBeTruthy();
      await act(async () => {
        mouseDownElement(providerOption!);
        await Promise.resolve();
      });
      await flush();
      const chip = Array.from(container.getElementsByTagName("button")).find(
        (el) => (el.getAttribute("class") ?? "").includes("quick-chip") && (el.textContent ?? "").includes("/send-pr"),
      );
      expect(chip).toBeTruthy();
      expect(chip!.getAttribute("title")).toBe("Send");

      const addContext = buttonByAria(container, "添加文件、对话或技能");
      await act(async () => {
        clickElement(addContext);
        await Promise.resolve();
      });
      await flush();
      const tabs = Array.from(container.getElementsByTagName("button")).filter(
        (el) => el.getAttribute("role") === "tab",
      );
      expect(tabs).toHaveLength(4);
      await act(async () => {
        mouseDownElement(tabs[3]!);
        await Promise.resolve();
      });
      await flush();
      expect(container.textContent ?? "").toContain("/send-pr");
      expect(container.textContent ?? "").toContain("Send");
      expect(container.textContent ?? "").toContain("开启或关闭计划模式");
      expect(container.textContent ?? "").not.toContain("发送");
      await act(async () => {
        root.unmount();
      });
    } finally {
      dom.cleanup();
    }
  });

  it("shows a visible limit notice and keeps an over-limit Quick chat draft", async () => {
    const settings: Settings = { ...defaultSettings(), language: "en", hydraEnabled: true };
    const snapshot = {
      projects: [],
      threads: [],
      selectedThreadId: null,
      activeTurns: {},
      settings,
    } as unknown as Snapshot;
    let sendCalls = 0;
    const dom = installQuickDom(async (channel) => {
      if (channel === "models:list") return { state: "pending", reason: "synthetic pending" };
      if (channel === "state:get") return snapshot;
      if (channel === "app:info") return syntheticInfo("mock");
      if (channel === "quick:resize") return undefined;
      if (channel === "quick:send") {
        sendCalls += 1;
        return { threadId: "00000000-0000-4000-8000-000000000099" };
      }
      throw new Error(`unexpected IPC channel ${channel}`);
    });
    try {
      const container = patchMountContainer(dom.document.createElement("div"));
      dom.document.body.appendChild(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(createElement(QuickChat));
      });
      const textarea = container.getElementsByTagName("textarea")[0]!;
      const overLimit = "x".repeat(TURN_TEXT_LIMIT + 1);
      await act(async () => {
        setTextareaValue(textarea, overLimit);
      });
      const sendButton = buttonByAria(container, "Send");
      focusElement(sendButton);
      expect(dom.activeElement()).toBe(sendButton);
      await act(async () => {
        const onClick = reactProps(sendButton).onClick as ((event: object) => void) | undefined;
        onClick?.({});
        await Promise.resolve();
      });
      expect(sendCalls).toBe(0);
      expect(container.textContent ?? "").toContain(
        `Messages are limited to ${TURN_TEXT_LIMIT} characters. Shorten the draft and try again.`,
      );
      expect(dom.activeElement()).toBe(textarea);
      expect(reactProps(container.getElementsByTagName("textarea")[0]!).value).toBe(overLimit);
      await act(async () => {
        root.unmount();
      });
    } finally {
      dom.cleanup();
    }
  });

  it("shows localized failure notices and keeps Quick chat drafts when send or expand fails", async () => {
    const settings: Settings = { ...defaultSettings(), language: "en", hydraEnabled: true };
    const snapshot = {
      projects: [],
      threads: [],
      selectedThreadId: null,
      activeTurns: {},
      settings,
    } as unknown as Snapshot;
    let sendCalls = 0;
    let expandCalls = 0;
    let hideCalls = 0;
    const dom = installQuickDom(async (channel) => {
      if (channel === "models:list") return { state: "pending", reason: "synthetic pending" };
      if (channel === "state:get") return snapshot;
      if (channel === "app:info") return syntheticInfo("mock");
      if (channel === "quick:resize") return undefined;
      if (channel === "quick:hide") {
        hideCalls += 1;
        return undefined;
      }
      if (channel === "quick:send") {
        sendCalls += 1;
        throw new Error("synthetic send failure");
      }
      if (channel === "quick:expand") {
        expandCalls += 1;
        throw new Error("synthetic expand failure");
      }
      throw new Error(`unexpected IPC channel ${channel}`);
    });
    try {
      const container = patchMountContainer(dom.document.createElement("div"));
      dom.document.body.appendChild(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(createElement(QuickChat));
      });
      const textarea = container.getElementsByTagName("textarea")[0]!;
      await act(async () => {
        setTextareaValue(textarea, "keep this draft");
      });
      const sendButton = buttonByAria(container, "Send");
      focusElement(sendButton);
      expect(dom.activeElement()).toBe(sendButton);
      await act(async () => {
        const onClick = reactProps(sendButton).onClick as ((event: object) => void) | undefined;
        onClick?.({});
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(sendCalls).toBe(1);
      expect(container.textContent ?? "").toContain("Quick chat could not send. Your draft is still here.");
      expect(dom.activeElement()).toBe(textarea);
      await act(async () => {
        typeIntoFocusedElement(dom, "!");
      });
      expect(reactProps(container.getElementsByTagName("textarea")[0]!).value).toBe("keep this draft!");

      const openButton = buttonByAria(container, "Open in Tivano");
      focusElement(openButton);
      expect(dom.activeElement()).toBe(openButton);
      await act(async () => {
        const onClick = reactProps(openButton).onClick as ((event: object) => void) | undefined;
        onClick?.({ detail: 0 });
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(expandCalls).toBe(1);
      expect(container.textContent ?? "").toContain("Quick chat could not open in Tivano. Your draft is still here.");
      expect(dom.activeElement()).toBe(textarea);
      expect(reactProps(container.getElementsByTagName("textarea")[0]!).value).toBe("keep this draft!");
      await act(async () => {
        keydownElement(textarea, "Escape");
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(hideCalls).toBe(1);
      await act(async () => {
        root.unmount();
      });
    } finally {
      dom.cleanup();
    }
  });

  it("restores the caret after removing a context-row token through requestAnimationFrame", async () => {
    const settings: Settings = { ...defaultSettings(), language: "en", hydraEnabled: true };
    const info = syntheticInfo("mock");
    const snapshot = quickCatalogSnapshot(settings, info);
    const filePath = "src/alpha.ts";
    const frames: FrameRequestCallback[] = [];
    const globals = globalThis as typeof globalThis & {
      requestAnimationFrame?: unknown;
      cancelAnimationFrame?: unknown;
    };
    const previousRaf = globals.requestAnimationFrame;
    const previousCancelRaf = globals.cancelAnimationFrame;
    setRuntimeProp(globalThis, "requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    });
    setRuntimeProp(globalThis, "cancelAnimationFrame", () => {});
    const dom = installQuickDom(async (channel) => {
      if (channel === "models:list") return { state: "pending", reason: "synthetic pending" };
      if (channel === "state:get") return snapshot;
      if (channel === "app:info") return info;
      if (channel === "quick:resize") return undefined;
      if (channel === "mention:search") return { paths: [filePath] };
      if (channel === "downloads:list") return [];
      if (channel === "slash:list") return { commands: [] };
      throw new Error(`unexpected IPC channel ${channel}`);
    });
    const flushFrames = async () => {
      for (let round = 0; round < 12 && frames.length > 0; round += 1) {
        const batch = frames.splice(0);
        await act(async () => {
          for (const callback of batch) callback(0);
          await Promise.resolve();
        });
      }
    };
    const settle = async () => {
      for (let round = 0; round < 3; round += 1) {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
        await flushFrames();
      }
    };
    let container!: Element;
    let root: ReturnType<typeof createRoot> | undefined;
    const fileRow = () =>
      Array.from(container.getElementsByTagName("button")).find((el) => el.getAttribute("title") === filePath);
    try {
      container = patchMountContainer(dom.document.createElement("div"));
      dom.document.body.appendChild(container);
      root = createRoot(container);
      await act(async () => {
        root?.render(createElement(QuickChat));
      });
      await settle();
      const textarea = container.getElementsByTagName("textarea")[0]!;
      expect(textarea).toBeTruthy();
      expect(dom.activeElement()).toBe(textarea);

      await act(async () => {
        typeIntoFocusedElement(dom, "before ");
      });
      expect(reactProps(textarea).value).toBe("before ");

      await act(async () => {
        clickElement(buttonByAria(container, "Add files, chats, or skills"));
        await Promise.resolve();
      });
      let insertRow: Element | undefined;
      for (let attempt = 0; attempt < 8 && !insertRow; attempt += 1) {
        await settle();
        insertRow = fileRow();
      }
      expect(insertRow).toBeTruthy();
      await act(async () => {
        mouseDownElement(insertRow!);
        await Promise.resolve();
      });
      await settle();
      expect(reactProps(textarea).value).toBe("before @src/alpha.ts ");

      const removeRow = fileRow();
      expect(removeRow).toBeTruthy();
      await act(async () => {
        mouseDownElement(removeRow!);
        await Promise.resolve();
      });
      await settle();
      expect(reactProps(textarea).value).toBe("before ");
      expect(Reflect.get(textarea, "selectionStart")).toBe("before ".length);
      expect(Reflect.get(textarea, "selectionEnd")).toBe("before ".length);
      expect(dom.activeElement()).toBe(textarea);
      await act(async () => {
        root?.unmount();
      });
      root = undefined;
    } finally {
      if (root) {
        await act(async () => {
          root?.unmount();
        });
      }
      if (previousRaf === undefined) {
        delete globals.requestAnimationFrame;
      } else {
        setRuntimeProp(globalThis, "requestAnimationFrame", previousRaf);
      }
      if (previousCancelRaf === undefined) {
        delete globals.cancelAnimationFrame;
      } else {
        setRuntimeProp(globalThis, "cancelAnimationFrame", previousCancelRaf);
      }
      dom.cleanup();
    }
  });

  it("restores Quick chat editor focus when failed download sends keep the panel open", async () => {
    const settings: Settings = { ...defaultSettings(), language: "en", hydraEnabled: true };
    const snapshot = {
      projects: [],
      threads: [],
      selectedThreadId: null,
      activeTurns: {},
      settings,
      info: syntheticInfo("mock"),
      rev: 0,
    } as unknown as Snapshot;
    const download = { id: "dl-synthetic", name: "report.pdf", size: 42, isImage: false, mtime: 1 };
    const sendPayloads: { downloadIds?: string[]; text?: string }[] = [];
    const dom = installQuickDom(async (channel, payload) => {
      if (channel === "models:list") return { state: "pending", reason: "synthetic pending" };
      if (channel === "state:get") return snapshot;
      if (channel === "app:info") return syntheticInfo("mock");
      if (channel === "quick:resize") return undefined;
      if (channel === "quick:picker") return undefined;
      if (channel === "downloads:list") return [download];
      if (channel === "quick:send") {
        sendPayloads.push(payload as { downloadIds?: string[]; text?: string });
        const handedOff = sendPayloads.length > 1;
        return {
          threadId: handedOff ? "thread-synthetic" : null,
          sent: handedOff,
          failedDownloadIds: [download.id],
          leftOutDownloads: 1,
        };
      }
      throw new Error(`unexpected IPC channel ${channel}`);
    });
    try {
      const container = patchMountContainer(dom.document.createElement("div"));
      dom.document.body.appendChild(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(createElement(QuickChat));
      });
      const textarea = container.getElementsByTagName("textarea")[0]!;
      expect(dom.activeElement()).toBe(textarea);

      await act(async () => {
        clickElement(buttonByAria(container, "Add files, chats, or skills"));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      const downloadRow = Array.from(container.getElementsByTagName("button")).find(
        (el) => el.getAttribute("title") === download.name,
      );
      if (!downloadRow) throw new Error("missing synthetic download row");
      await act(async () => {
        const onMouseDown = reactProps(downloadRow).onMouseDown as ((event: object) => void) | undefined;
        onMouseDown?.({ preventDefault: () => {} });
        await Promise.resolve();
      });

      const sendButton = buttonByAria(container, "Send");
      focusElement(sendButton);
      expect(dom.activeElement()).toBe(sendButton);
      await act(async () => {
        clickElement(sendButton);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(sendPayloads[0]?.downloadIds).toEqual([download.id]);
      expect(dom.activeElement()).toBe(textarea);
      await act(async () => {
        typeIntoFocusedElement(dom, "x");
      });
      expect(reactProps(textarea).value).toBe("x");
      expect(
        Array.from(container.getElementsByTagName("span")).some(
          (el) => el.getAttribute("title") === download.name && (el.getAttribute("class") ?? "").includes("failed"),
        ),
      ).toBe(true);

      focusElement(sendButton);
      expect(dom.activeElement()).toBe(sendButton);
      await act(async () => {
        clickElement(sendButton);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(sendPayloads).toHaveLength(2);
      expect(sendPayloads[1]?.downloadIds).toEqual([download.id]);
      expect(sendPayloads[1]?.text).toBe("x");
      expect(dom.activeElement()).toBe(textarea);
      expect(
        Array.from(container.getElementsByTagName("span")).some(
          (el) => el.getAttribute("title") === download.name && (el.getAttribute("class") ?? "").includes("failed"),
        ),
      ).toBe(true);

      await act(async () => {
        typeIntoFocusedElement(dom, "y");
      });
      expect(reactProps(textarea).value).toBe("y");
      await act(async () => {
        keydownElement(textarea, "Enter");
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(sendPayloads).toHaveLength(3);
      expect(sendPayloads[2]?.downloadIds).toEqual([download.id]);
      expect(sendPayloads[2]?.text).toBe("y");
      expect(dom.activeElement()).toBe(textarea);
      await act(async () => {
        typeIntoFocusedElement(dom, "z");
      });
      expect(reactProps(textarea).value).toBe("z");
      await act(async () => {
        root.unmount();
      });
    } finally {
      dom.cleanup();
    }
  });

  it("restores Quick chat editor focus after panel actions so Escape and typing still work", async () => {
    const settings: Settings = { ...defaultSettings(), language: "en", hydraEnabled: true };
    const snapshot = {
      projects: [],
      threads: [],
      selectedThreadId: null,
      activeTurns: {},
      settings,
      info: syntheticInfo("mock"),
      rev: 0,
    } as unknown as Snapshot;
    const globalSlots = globalThis as typeof globalThis & { FileReader?: unknown };
    const previousFileReader = globalSlots.FileReader;
    class SyntheticFileReader {
      result: string | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL(): void {
        this.result = "data:image/png;base64,AAAA";
        setTimeout(() => this.onload?.(), 0);
      }
    }
    setRuntimeProp(globalThis, "FileReader", SyntheticFileReader);
    const dom = installQuickDom(async (channel) => {
      if (channel === "models:list") return { state: "pending", reason: "synthetic pending" };
      if (channel === "state:get") return snapshot;
      if (channel === "app:info") return syntheticInfo("mock");
      if (channel === "quick:resize") return undefined;
      if (channel === "quick:picker") return undefined;
      if (channel === "downloads:list") return [];
      throw new Error(`unexpected IPC channel ${channel}`);
    });
    try {
      const container = patchMountContainer(dom.document.createElement("div"));
      dom.document.body.appendChild(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(createElement(QuickChat));
      });
      const textarea = container.getElementsByTagName("textarea")[0]!;
      expect(dom.activeElement()).toBe(textarea);

      await act(async () => {
        setTextareaValue(textarea, "/plan");
      });
      await act(async () => {
        keydownElement(textarea, "Enter");
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      const planChip = Array.from(container.getElementsByTagName("button")).find(
        (el) => (el.getAttribute("class") ?? "").includes("quick-chip"),
      );
      if (!planChip) throw new Error("missing plan chip");
      focusElement(planChip);
      expect(dom.activeElement()).toBe(planChip);
      await act(async () => {
        clickElement(planChip);
      });
      expect(dom.activeElement()).toBe(textarea);
      await act(async () => {
        setTextareaValue(textarea, "");
        typeIntoFocusedElement(dom, "after plan");
      });
      expect(reactProps(textarea).value).toBe("after plan");

      const fileInput = Array.from(container.getElementsByTagName("input")).find(
        (el) => (el.getAttribute("class") ?? "").includes("quick-file-input"),
      );
      if (!fileInput) throw new Error("missing quick file input");
      const image = new File(["synthetic pixel"], "pixel.png", { type: "image/png" });
      await act(async () => {
        const onChange = reactProps(fileInput).onChange as ((event: object) => void) | undefined;
        onChange?.({ target: { files: [image], value: "" } });
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      const thumbnail = buttonByAria(container, "pixel.png");
      focusElement(thumbnail);
      expect(dom.activeElement()).toBe(thumbnail);
      await act(async () => {
        clickElement(thumbnail);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(dom.activeElement()).toBe(textarea);
      await act(async () => {
        setTextareaValue(textarea, "");
        typeIntoFocusedElement(dom, "after thumbnail");
      });
      expect(reactProps(textarea).value).toBe("after thumbnail");
      const closePreview = buttonByAria(container, "Close");
      focusElement(closePreview);
      expect(dom.activeElement()).toBe(closePreview);
      await act(async () => {
        clickElement(closePreview);
      });
      expect(dom.activeElement()).toBe(textarea);
      await act(async () => {
        setTextareaValue(textarea, "");
        typeIntoFocusedElement(dom, "after preview");
      });
      expect(reactProps(textarea).value).toBe("after preview");

      const addContext = buttonByAria(container, "Add files, chats, or skills");
      focusElement(addContext);
      await act(async () => {
        clickElement(addContext);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(dom.activeElement()).toBe(textarea);
      const search = Array.from(container.getElementsByTagName("input")).find(
        (el) => el.getAttribute("aria-label") === "Search files, chats, or skills…",
      );
      if (!search) throw new Error("missing context search");
      focusElement(search);
      expect(dom.activeElement()).toBe(search);
      await act(async () => {
        setInputValue(search, "alpha");
      });
      await act(async () => {
        keydownElement(search, "Escape");
      });
      expect(dom.activeElement()).toBe(textarea);
      const stillOpenSearch = Array.from(container.getElementsByTagName("input")).find(
        (el) => el.getAttribute("aria-label") === "Search files, chats, or skills…",
      );
      if (!stillOpenSearch) throw new Error("context search closed before its query was cleared");
      await act(async () => {
        keydownElement(textarea, "Escape");
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(dom.activeElement()).toBe(textarea);
      expect(
        Array.from(container.getElementsByTagName("input")).some(
          (el) => el.getAttribute("aria-label") === "Search files, chats, or skills…",
        ),
      ).toBe(false);
      await act(async () => {
        setTextareaValue(textarea, "");
        typeIntoFocusedElement(dom, "after context");
      });
      expect(reactProps(textarea).value).toBe("after context");
      await act(async () => {
        root.unmount();
      });
    } finally {
      dom.cleanup();
      if (previousFileReader === undefined) delete globalSlots.FileReader;
      else globalSlots.FileReader = previousFileReader;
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
      language: "en",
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

  it("Settings > Conversation renders the frozen rows in order and dims composer predictions when generation is off", () => {
    const settings: Settings = {
      ...defaultSettings(),
      textGeneration: "off",
    };
    const html = renderToStaticMarkup(
      createElement(
        LanguageContext.Provider,
        { value: "en" },
        createElement(SettingsModal, {
          settings,
          info: syntheticInfo("codex", "fixture"),
          threads: [],
          projects: [],
          tokenActivity: {},
          initialPage: "conversation",
          onClose: () => {},
        }),
      ),
    );
    for (const text of [
      "New thread defaults",
      "Workspace",
      "Conversation interface",
      "Show thinking",
      "Working line",
      "Chime when a turn finishes",
      "Composer predictions",
      "Thread cues",
      "Recent downloads",
      "Compact replies",
      "Continue after the usage limit resets",
      "Prevent sleep while tasks are running",
      "Thread list",
      "Thread titles",
      "Confirm before deleting threads",
      "Auto-shelve projects",
      "Quick chat",
    ]) {
      expect(html).toContain(text);
    }
    expect(html.indexOf("New thread defaults")).toBeLessThan(html.indexOf("Conversation interface"));
    expect(html.indexOf("Conversation interface")).toBeLessThan(html.indexOf("Thread list"));
    expect(html.indexOf("Thread list")).toBeLessThan(html.indexOf("Quick chat"));
    expect(html.indexOf("Show thinking")).toBeLessThan(html.indexOf("Working line"));
    expect(html.indexOf("Working line")).toBeLessThan(html.indexOf("Chime when a turn finishes"));
    expect(html.indexOf("Composer predictions")).toBeLessThan(html.indexOf("Thread cues"));
    expect(html.indexOf("Thread cues")).toBeLessThan(html.indexOf("Recent downloads"));
    expect(html.indexOf("Recent downloads")).toBeLessThan(html.indexOf("Compact replies"));
    expect(html).toContain("Turn on a background model in Settings › Model selection to use composer predictions.");
    expect(html).toContain("settings-row-dimmed");
    expect(html).toMatch(/aria-label="Composer predictions"[^>]*disabled=""/);
    expect(html).toContain("Turn on a background model in Settings › Model selection to use thread cues.");
    expect(html).toMatch(/aria-label="Thread cues"[^>]*disabled=""/);
    expect(html).toContain("title=\"A soft chime, whether or not the thread is in view\"");
    expect(html).not.toContain("Token activity");
    expect(html).not.toContain("Codex realtime voice");
  });

  it("Settings > Conversation writes the preserved thinking, working-line and downloads keys", async () => {
    const writes: unknown[] = [];
    const settings: Settings = {
      ...defaultSettings(),
      language: "en",
    };
    const dom = installQuickDom(async (channel, payload) => {
      if (channel === "settings:set") {
        writes.push(payload);
        return undefined;
      }
      if (channel === "quick:state") return { shortcutFailed: false };
      if (channel === "codex:setup-state") return { mutable: false, chooserBusy: false };
      if (channel === "control:status") return { enabled: false, listening: false, failure: null };
      if (channel === "cli:status") return { state: "unavailable" };
      throw new Error(`unexpected IPC channel ${channel}`);
    });
    try {
      const container = patchMountContainer(dom.document.createElement("div"));
      dom.document.body.appendChild(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(createElement(
          LanguageContext.Provider,
          { value: "en" },
          createElement(SettingsModal, {
            settings,
            info: syntheticInfo("codex", "fixture"),
            threads: [],
            projects: [],
            tokenActivity: {},
            initialPage: "conversation",
            onClose: () => {},
          }),
        ));
      });
      await act(async () => {
        clickElement(buttonByAria(container, "Show thinking"));
        clickElement(buttonByAria(container, "Recent downloads"));
        const lineTile = Array.from(container.getElementsByTagName("button")).find(
          (el) => el.getAttribute("title") === "Line",
        );
        if (!lineTile) throw new Error("missing Working line Line tile");
        clickElement(lineTile);
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(writes).toContainEqual({ showReasoning: true });
      expect(writes).toContainEqual({ recentDownloadsPicker: false });
      expect(writes).toContainEqual({ showsWorkingCard: false });
      await act(async () => {
        root.unmount();
      });
    } finally {
      dom.cleanup();
    }
  });
});
