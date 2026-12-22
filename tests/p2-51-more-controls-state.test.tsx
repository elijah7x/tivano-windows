// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-03.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app

import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DOMImplementation } from "@xmldom/xmldom";
import { describe, expect, it } from "vitest";
import { defaultSettings } from "../src/main/store";
import type { TivanoApi } from "../src/renderer/client";
import { ChatView } from "../src/renderer/components/ChatView";
import { CommandPalette } from "../src/renderer/components/CommandPalette";
import { LanguageContext } from "../src/renderer/locale";
import type { ChatThread, Settings, Snapshot } from "../src/shared/types";

type Listener = (event: unknown) => void;

type DomHarness = {
  document: Document;
  fireWindowEvent: (type: string, event: unknown) => void;
  fireDocumentEvent: (type: string, event: unknown) => void;
  cleanup: () => void;
};

function setRuntimeProp(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, configurable: true });
}

function setRuntimeGetter(target: object, key: string, get: () => unknown): void {
  Object.defineProperty(target, key, { get, configurable: true });
}

function classNames(el: Element): string[] {
  return (el.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
}

function matchesSimpleSelector(el: Element, selector: string): boolean {
  let rest = selector.trim();
  if (!rest || rest.includes(" ") || rest.includes(":not(") || rest.startsWith(":scope")) return false;
  const tag = /^[a-zA-Z][\w-]*/.exec(rest)?.[0];
  if (tag) {
    if ((el as unknown as { tagName?: string }).tagName?.toLowerCase() !== tag.toLowerCase()) return false;
    rest = rest.slice(tag.length);
  }
  if (rest === "") return true;
  const token = /^(\.[\w-]+|\[[^\]]+\])/;
  while (rest.length > 0) {
    const m = token.exec(rest);
    if (!m) return false;
    const part = m[1]!;
    if (part.startsWith(".")) {
      if (!classNames(el).includes(part.slice(1))) return false;
    } else {
      const inner = part.slice(1, -1);
      const eq = inner.indexOf("=");
      const name = eq < 0 ? inner : inner.slice(0, eq);
      if (!el.hasAttribute(name)) return false;
      if (eq >= 0) {
        const expected = inner.slice(eq + 1).replace(/^['"]|['"]$/g, "");
        if (el.getAttribute(name) !== expected) return false;
      }
    }
    rest = rest.slice(part.length);
  }
  return true;
}

function matchesSelector(el: Element, selector: string): boolean {
  return selector.split(",").some((part) => matchesSimpleSelector(el, part));
}

function isAncestorOf(root: Node, node: Node | null): boolean {
  for (let cur = node; cur; cur = cur.parentNode) {
    if (cur === root) return true;
  }
  return false;
}

function descendants(el: Element): Element[] {
  const out: Element[] = [];
  const walk = (node: Node): void => {
    if (!node.childNodes) return;
    for (let i = 0; i < node.childNodes.length; i++) {
      const child = node.childNodes[i];
      if (!child) continue;
      if (child.nodeType === 1) out.push(child as Element);
      walk(child);
    }
  };
  walk(el);
  return out;
}

function datasetFor(el: Element): Record<string, string> {
  const out: Record<string, string> = {};
  const attrs = (el as unknown as { attributes?: ArrayLike<{ name: string; value: string }> }).attributes;
  if (!attrs) return out;
  for (let i = 0; i < attrs.length; i++) {
    const attr = attrs[i];
    if (!attr?.name.startsWith("data-")) continue;
    const key = attr.name
      .slice(5)
      .replace(/-([a-z])/g, (_all, ch: string) => ch.toUpperCase());
    out[key] = attr.value;
  }
  return out;
}

function patchElement(el: Element, doc: Document): void {
  const target = el as unknown as Record<string, unknown>;
  if (target.__moreControlsPatched === true) return;
  setRuntimeProp(el, "__moreControlsPatched", true);
  setRuntimeProp(el, "addEventListener", () => {});
  setRuntimeProp(el, "removeEventListener", () => {});
  setRuntimeProp(el, "dispatchEvent", () => true);
  setRuntimeProp(el, "contains", (node: Node | null) => isAncestorOf(el, node));
  setRuntimeProp(el, "matches", (selector: string) => matchesSelector(el, selector));
  setRuntimeProp(el, "closest", (selector: string) => {
    for (let cur: Node | null = el; cur; cur = cur.parentNode) {
      if (cur.nodeType === 1 && matchesSelector(cur as Element, selector)) return cur as Element;
    }
    return null;
  });
  setRuntimeProp(el, "querySelector", (selector: string) =>
    descendants(el).find((x) => matchesSelector(x, selector)) ?? null,
  );
  setRuntimeProp(el, "querySelectorAll", (selector: string) =>
    descendants(el).filter((x) => matchesSelector(x, selector)),
  );
  setRuntimeGetter(el, "parentElement", () => {
    const parent = el.parentNode;
    return parent && parent.nodeType === 1 ? parent : null;
  });
  setRuntimeGetter(el, "isConnected", () => isAncestorOf(doc, el));
  setRuntimeGetter(el, "dataset", () => datasetFor(el));
  setRuntimeProp(el, "getBoundingClientRect", () => ({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: 0,
    bottom: 0,
    width: 0,
    height: 0,
    toJSON: () => ({}),
  }));
  setRuntimeProp(el, "scrollIntoView", () => {});
  setRuntimeProp(el, "focus", () => {
    setRuntimeProp(doc, "activeElement", el);
  });
  setRuntimeProp(el, "blur", () => {
    setRuntimeProp(doc, "activeElement", null);
  });
  setRuntimeProp(el, "setSelectionRange", () => {});
  setRuntimeProp(el, "style", {
    setProperty(name: string, value: string) {
      (this as Record<string, string>)[name] = value;
    },
    removeProperty(name: string) {
      delete (this as Record<string, unknown>)[name];
      return "";
    },
  });
  setRuntimeProp(el, "classList", {
    contains: (name: string) => classNames(el).includes(name),
    add: (name: string) => {
      const names = new Set(classNames(el));
      names.add(name);
      el.setAttribute("class", Array.from(names).join(" "));
    },
    remove: (name: string) => {
      el.setAttribute("class", classNames(el).filter((x) => x !== name).join(" "));
    },
    toggle: (name: string) => {
      const names = new Set(classNames(el));
      const on = !names.has(name);
      if (on) names.add(name);
      else names.delete(name);
      el.setAttribute("class", Array.from(names).join(" "));
      return on;
    },
  });
  for (const key of ["clientWidth", "clientHeight", "scrollWidth", "scrollHeight", "offsetWidth", "offsetHeight"]) {
    setRuntimeProp(el, key, 0);
  }
  setRuntimeProp(el, "scrollTop", 0);
  setRuntimeProp(el, "scrollLeft", 0);
  if ((el as unknown as { tagName?: string }).tagName?.toLowerCase() === "select") {
    setRuntimeGetter(el, "options", () => {
      const out: Element[] = [];
      for (let i = 0; i < el.childNodes.length; i++) {
        const child = el.childNodes[i];
        if (child && child.nodeType === 1 && (child as unknown as { tagName?: string }).tagName?.toLowerCase() === "option") {
          out.push(child as Element);
        }
      }
      return out;
    });
  }
}

function installMountedDom(invoke: TivanoApi["invoke"]): DomHarness {
  const globals = globalThis as {
    window?: unknown;
    document?: unknown;
    IS_REACT_ACT_ENVIRONMENT?: boolean;
    requestAnimationFrame?: unknown;
    cancelAnimationFrame?: unknown;
    ResizeObserver?: unknown;
  };
  const previousWindow = globals.window;
  const previousDocument = globals.document;
  const previousAct = globals.IS_REACT_ACT_ENVIRONMENT;
  const previousRaf = globals.requestAnimationFrame;
  const previousCancelRaf = globals.cancelAnimationFrame;
  const previousResizeObserver = globals.ResizeObserver;
  const doc = new DOMImplementation().createDocument(null, "html", null) as Document;
  patchElement(doc.documentElement, doc);
  const originalCreateTextNode = doc.createTextNode.bind(doc);
  setRuntimeProp(doc, "createTextNode", (data: string) => {
    const node = originalCreateTextNode(data) as unknown as { data: string };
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
  setRuntimeProp(doc, "createElement", (name: string) => {
    const el = originalCreateElement(name);
    patchElement(el, doc);
    return el;
  });
  const originalCreateElementNS = doc.createElementNS.bind(doc);
  setRuntimeProp(doc, "createElementNS", (ns: string | null, name: string) => {
    const el = originalCreateElementNS(ns, name);
    patchElement(el, doc);
    return el;
  });
  const head = doc.createElement("head");
  const body = doc.createElement("body");
  doc.documentElement.appendChild(head);
  doc.documentElement.appendChild(body);
  setRuntimeProp(doc, "head", head);
  setRuntimeProp(doc, "body", body);
  setRuntimeProp(doc, "activeElement", null);
  setRuntimeProp(doc, "visibilityState", "visible");
  setRuntimeProp(doc, "hasFocus", () => true);
  setRuntimeProp(doc, "getSelection", () => ({ isCollapsed: true, anchorNode: null, focusNode: null }));
  const documentListeners = new Map<string, Set<Listener>>();
  setRuntimeProp(doc, "addEventListener", (type: string, fn: Listener) => {
    const set = documentListeners.get(type) ?? new Set<Listener>();
    set.add(fn);
    documentListeners.set(type, set);
  });
  setRuntimeProp(doc, "removeEventListener", (type: string, fn: Listener) => {
    documentListeners.get(type)?.delete(fn);
  });
  setRuntimeProp(doc, "dispatchEvent", () => true);
  function HTMLIFrameElement(): void {}
  class TestResizeObserver {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  const windowListeners = new Map<string, Set<Listener>>();
  const raf = (fn: FrameRequestCallback): number =>
    setTimeout(() => fn(performance.now()), 0) as unknown as number;
  const cancelRaf = (id: number): void => clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
  const testWindow = {
    document: doc,
    innerWidth: 1280,
    innerHeight: 800,
    HTMLIFrameElement,
    ResizeObserver: TestResizeObserver,
    addEventListener: (type: string, fn: Listener) => {
      const set = windowListeners.get(type) ?? new Set<Listener>();
      set.add(fn);
      windowListeners.set(type, set);
    },
    removeEventListener: (type: string, fn: Listener) => {
      windowListeners.get(type)?.delete(fn);
    },
    dispatchEvent: () => true,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: raf,
    cancelAnimationFrame: cancelRaf,
    matchMedia: () => ({
      matches: false,
      media: "",
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
    }),
    getSelection: () => ({ isCollapsed: true, anchorNode: null, focusNode: null }),
    tivano: {
      platform: "win32",
      invoke,
      onEvent: () => () => {},
    } satisfies TivanoApi,
  };
  setRuntimeProp(doc, "defaultView", testWindow);
  globals.window = testWindow;
  globals.document = doc;
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  globals.requestAnimationFrame = raf;
  globals.cancelAnimationFrame = cancelRaf;
  globals.ResizeObserver = TestResizeObserver;
  return {
    document: doc,
    fireWindowEvent: (type, event) => {
      for (const fn of Array.from(windowListeners.get(type) ?? [])) fn(event);
    },
    fireDocumentEvent: (type, event) => {
      for (const fn of Array.from(documentListeners.get(type) ?? [])) fn(event);
    },
    cleanup: () => {
      if (previousWindow === undefined) delete globals.window;
      else globals.window = previousWindow;
      if (previousDocument === undefined) delete globals.document;
      else globals.document = previousDocument;
      if (previousAct === undefined) delete globals.IS_REACT_ACT_ENVIRONMENT;
      else globals.IS_REACT_ACT_ENVIRONMENT = previousAct;
      if (previousRaf === undefined) delete globals.requestAnimationFrame;
      else globals.requestAnimationFrame = previousRaf;
      if (previousCancelRaf === undefined) delete globals.cancelAnimationFrame;
      else globals.cancelAnimationFrame = previousCancelRaf;
      if (previousResizeObserver === undefined) delete globals.ResizeObserver;
      else globals.ResizeObserver = previousResizeObserver;
    },
  };
}

function makeThread(id: string, title: string, updatedAt: number): ChatThread {
  return {
    id,
    projectId: null,
    title,
    createdAt: updatedAt,
    updatedAt,
    messages: [],
    turn: null,
    sessionGrants: [],
  } as ChatThread;
}

function makeSnapshot(threads: ChatThread[], selectedThreadId: string, settings: Settings): Snapshot {
  return {
    rev: 1,
    projects: [],
    threads,
    selectedThreadId,
    activeTurns: {},
    settings,
    info: {
      appVersion: "0.3.0",
      baselineTag: "v3.0.26",
      baselineCommit: "23ac46c6f2e922d62b1a388f3ead7c42260e2dd4",
      dataRoot: "C:\\synthetic\\data",
      providerId: "mock",
      providerLabel: "Mock",
      mock: true,
      mode: "mock",
      realCli: { status: "not-configured" },
      home: "C:\\synthetic\\home",
      worktreesDir: "C:\\synthetic\\data\\worktrees",
    },
  } as unknown as Snapshot;
}

function elementsByClass(root: Element, name: string): Element[] {
  return descendants(root).filter((el) => classNames(el).includes(name));
}

function reactProps(el: Element): Record<string, (event: object) => void> {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  if (!key) throw new Error("React props missing on mounted element");
  return Reflect.get(el, key) as Record<string, (event: object) => void>;
}

async function click(el: Element): Promise<void> {
  await act(async () => {
    reactProps(el).onClick?.({
      currentTarget: el,
      target: el,
      preventDefault: () => {},
      stopPropagation: () => {},
    });
  });
}

type SelectRef = { current: (id: string) => void };

function MoreControlsShell(props: {
  threads: ChatThread[];
  initialId: string;
  settings: Settings;
  palette: boolean;
  selectRef: SelectRef;
}): React.JSX.Element {
  const [selectedId, setSelectedId] = useState(props.initialId);
  const [paletteOpen, setPaletteOpen] = useState(props.palette);
  props.selectRef.current = setSelectedId;
  const selected = props.threads.find((x) => x.id === selectedId) ?? props.threads[0]!;
  const snapshot = makeSnapshot(props.threads, selectedId, props.settings);
  return createElement(
    LanguageContext.Provider,
    { value: "en" },
    createElement(ChatView, {
      thread: selected,
      threads: props.threads,
      project: null,
      projects: [],
      directory: null,
      providerLabel: "Mock",
      mode: "mock",
      dock: null,
      onToggleDock: () => {},
      settings: props.settings,
    }),
    paletteOpen
      ? createElement(CommandPalette, {
          snapshot,
          selectedThreadId: selectedId,
          onClose: () => setPaletteOpen(false),
          onToggleDock: () => {},
          onToggleChanges: () => {},
          onArchiveThread: () => {},
          onOpenSettings: () => {},
        })
      : null,
  );
}

async function mountShell(opts: { palette: boolean; hydra: boolean }): Promise<{
  container: Element;
  root: Root;
  dom: DomHarness;
  threads: ChatThread[];
}> {
  const settings = {
    ...defaultSettings(),
    language: "en",
    hasSeenHydraIntro: true,
  } as Settings;
  const lead = makeThread("lead", "Lead chat", 1);
  const other = makeThread("other", "Other chat", 3);
  const head = makeThread("head", "Scout head", 2);
  if (opts.hydra) {
    head.hydraHead = {
      leadId: lead.id,
      headIndex: 0,
      name: "Scout",
      task: "Inspect synthetic state",
      batchId: "batch-1",
      status: "running",
      spawnedAt: 2,
    };
  }
  const threads = opts.hydra ? [lead, head] : [lead, other];
  const selectRef: SelectRef = { current: () => {} };
  const invoke: TivanoApi["invoke"] = async (channel, payload) => {
    if (channel === "threads:select") {
      selectRef.current((payload as { id: string }).id);
      return {};
    }
    if (channel === "openin:editors") return { editors: [] };
    if (channel === "checkpoints:list") return [];
    if (channel === "checkpoints:changes") return null;
    if (channel === "models:list") return { state: "unavailable", reason: "synthetic" };
    return {};
  };
  const dom = installMountedDom(invoke);
  const container = dom.document.createElement("div");
  dom.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      createElement(MoreControlsShell, {
        threads,
        initialId: lead.id,
        settings,
        palette: opts.palette,
        selectRef,
      }),
    );
  });
  return { container, root, dom, threads };
}

async function unmount(root: Root, dom: DomHarness): Promise<void> {
  await act(async () => {
    root.unmount();
  });
  dom.cleanup();
}

describe("P0-09 chat chrome thread-switch behavior", () => {
  it("keeps the lean header when a command-palette thread row switches chats", async () => {
    const mounted = await mountShell({ palette: true, hydra: false });
    try {
      const item = elementsByClass(mounted.container, "palette-item").find((el) =>
        el.textContent?.includes("Other chat"),
      );
      expect(item).toBeDefined();
      expect(item?.getAttribute("data-selects-thread")).toBe("true");
      await act(async () => {
        mounted.dom.fireWindowEvent("mousedown", { target: item });
      });
      await click(item!);
      await act(async () => Promise.resolve());
      const html = mounted.container.toString();
      expect(html).toContain("Other chat");
      expect(html).toContain("chat-title-btn");
      expect(html).not.toContain("more-controls-menu");
      expect(html).not.toContain("more-controls-btn");
    } finally {
      await unmount(mounted.root, mounted.dom);
    }
  });

  it("shows the sub-agent button only on a chat that has sub-agents", async () => {
    const mounted = await mountShell({ palette: false, hydra: true });
    try {
      expect(mounted.container.toString()).toContain("hydra-mark-root");
      const rowButton = elementsByClass(mounted.container, "hydra-open")[0];
      expect(rowButton).toBeDefined();
      expect(rowButton?.getAttribute("data-selects-thread")).toBe("true");
      await act(async () => {
        mounted.dom.fireWindowEvent("mousedown", { target: rowButton });
      });
      await click(rowButton!);
      await act(async () => Promise.resolve());
      const html = mounted.container.toString();
      expect(html).toContain("Scout head");
      expect(html).not.toContain("hydra-mark-root");
      expect(html).not.toContain("more-controls-menu");
      expect(html).not.toContain("more-controls-btn");
    } finally {
      await unmount(mounted.root, mounted.dom);
    }
  });

  it("opens the title menu and closes it on an unrelated outside mouse down", async () => {
    const mounted = await mountShell({ palette: false, hydra: false });
    try {
      const title = elementsByClass(mounted.container, "chat-title-btn")[0];
      expect(title).toBeDefined();
      await click(title!);
      expect(mounted.container.toString()).toContain("chat-title-menu");
      expect(mounted.container.toString()).toContain("Copy title");
      expect(mounted.container.toString()).toContain("Rename…");

      const outside = mounted.dom.document.createElement("div");
      mounted.dom.document.body.appendChild(outside);
      await act(async () => {
        mounted.dom.fireDocumentEvent("mousedown", { target: outside });
      });
      const html = mounted.container.toString();
      expect(html).not.toContain("chat-title-menu");
      expect(html).not.toContain("more-controls-menu");
    } finally {
      await unmount(mounted.root, mounted.dom);
    }
  });
});
