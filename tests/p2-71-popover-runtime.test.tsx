// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-05.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DOMImplementation } from "@xmldom/xmldom";
import { describe, expect, it, vi } from "vitest";
import { defaultSettings } from "../src/main/store";
import { clientStore, type TivanoApi } from "../src/renderer/client";
import { CURRENT_FOCUS_WINDOW_MS, Sidebar } from "../src/renderer/components/Sidebar";
import { LanguageContext } from "../src/renderer/locale";
import { anchoredPopoverStyle, useAnchoredPopover } from "../src/renderer/useAnchoredPopover";
import type { AnchorRect } from "../src/shared/popoverAnchor";
import type { ChatThread, Snapshot } from "../src/shared/types";

type Listener = (event: unknown) => void;

type DomHarness = {
  document: Document;
  runAnimationFrames: (count?: number, stepMs?: number) => void;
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

function descendants(root: Node): Element[] {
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
  walk(root);
  return out;
}

function datasetFor(el: Element): Record<string, string> {
  const out: Record<string, string> = {};
  const attrs = (el as unknown as { attributes?: ArrayLike<{ name: string; value: string }> }).attributes;
  if (!attrs) return out;
  for (let i = 0; i < attrs.length; i++) {
    const attr = attrs[i];
    if (!attr?.name.startsWith("data-")) continue;
    const key = attr.name.slice(5).replace(/-([a-z])/g, (_all, ch: string) => ch.toUpperCase());
    out[key] = attr.value;
  }
  return out;
}

function patchElement(el: Element, doc: Document): void {
  const target = el as unknown as Record<string, unknown>;
  if (target.__p271RuntimePatched === true) return;
  setRuntimeProp(el, "__p271RuntimePatched", true);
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
  setRuntimeProp(el, "getBoundingClientRect", () => rect(0, 0, 0, 0));
  setRuntimeProp(el, "scrollIntoView", () => {});
  setRuntimeProp(el, "focus", () => {
    setRuntimeProp(doc, "activeElement", el);
  });
  setRuntimeProp(el, "blur", () => {
    if ((doc as unknown as { activeElement?: Element | null }).activeElement === el) {
      setRuntimeProp(doc, "activeElement", null);
    }
  });
  setRuntimeProp(el, "setSelectionRange", () => {});
  const style: Record<string, unknown> = {};
  setRuntimeProp(style, "setProperty", (name: string, value: string) => {
    style[name] = value;
  });
  setRuntimeProp(style, "removeProperty", (name: string) => {
    delete style[name];
    return "";
  });
  setRuntimeProp(el, "style", style);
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
}

function installMountedDom(): DomHarness {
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
  let frameTime = 0;
  let nextFrameId = 1;
  const frameCallbacks = new Map<number, FrameRequestCallback>();
  const requestFrame = (fn: FrameRequestCallback): number => {
    const id = nextFrameId;
    nextFrameId += 1;
    frameCallbacks.set(id, fn);
    return id;
  };
  const cancelFrame = (id: number): void => {
    frameCallbacks.delete(id);
  };
  const invoke: TivanoApi["invoke"] = async () => ({});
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
    requestAnimationFrame: requestFrame,
    cancelAnimationFrame: cancelFrame,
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
  globals.requestAnimationFrame = requestFrame;
  globals.cancelAnimationFrame = cancelFrame;
  globals.ResizeObserver = TestResizeObserver;
  return {
    document: doc,
    runAnimationFrames: (count = 1, stepMs = 20) => {
      for (let i = 0; i < count; i++) {
        frameTime += stepMs;
        const pending = Array.from(frameCallbacks.values());
        frameCallbacks.clear();
        for (const fn of pending) fn(frameTime);
      }
    },
    cleanup: () => {
      frameCallbacks.clear();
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

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  } as DOMRect;
}

function setRect(el: Element, left: number, top: number, width: number, height: number): void {
  setRuntimeProp(el, "getBoundingClientRect", () => rect(left, top, width, height));
}

function setZeroRect(el: Element): void {
  setRect(el, 0, 0, 0, 0);
}

function stylePx(el: Element, key: "left" | "top"): number {
  const style = (el as unknown as { style?: Record<string, unknown> }).style ?? {};
  const value = style[key];
  if (typeof value === "number") return value;
  const parsed = Number.parseFloat(String(value ?? ""));
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

function patchMenuRectFromStyle(menu: Element, width = 190, height = 210): void {
  setRuntimeProp(menu, "getBoundingClientRect", () => {
    const left = stylePx(menu, "left");
    const top = stylePx(menu, "top");
    return rect(left, top, width, height);
  });
}

function elementsByClass(root: Node, name: string): Element[] {
  return descendants(root).filter((el) => classNames(el).includes(name));
}

function elementByClass(root: Node, name: string): Element {
  const hit = elementsByClass(root, name)[0];
  if (!hit) throw new Error(`no element with class ${name}`);
  return hit;
}

function reactProps(el: Element): Record<string, unknown> {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  if (!key) throw new Error("React props missing on mounted element");
  return Reflect.get(el, key) as Record<string, unknown>;
}

async function click(el: Element): Promise<void> {
  await act(async () => {
    const onClick = reactProps(el).onClick as ((event: object) => void) | undefined;
    onClick?.({
      currentTarget: el,
      target: el,
      preventDefault: () => {},
      stopPropagation: () => {},
    });
  });
}

function makeThread(id: string, title: string): ChatThread {
  return {
    id,
    projectId: null,
    title,
    createdAt: 1000,
    updatedAt: 1000,
    messages: [],
    turn: null,
    sessionGrants: [],
  } as ChatThread;
}

function makeSnapshot(threads: ChatThread[]): Snapshot {
  return {
    rev: 1,
    projects: [],
    threads,
    selectedThreadId: threads[0]?.id ?? null,
    activeTurns: {},
    // This DOM has no canvas for the porthole.
    settings: { ...defaultSettings(), language: "en", weatherWindowMode: "off" },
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
    tokenActivity: {},
  } as unknown as Snapshot;
}

async function unmount(root: Root, dom: DomHarness): Promise<void> {
  await act(async () => {
    root.unmount();
  });
  dom.cleanup();
}

function HookProbe(props: { readAnchor: () => AnchorRect }): React.JSX.Element {
  const { popRef, position } = useAnchoredPopover<HTMLDivElement>({
    open: true,
    targetKey: "hook-idle",
    getAnchorRect: props.readAnchor,
    estimatedSize: { width: 200, height: 150 },
    preferredSide: "bottom",
    align: "start",
    gap: 4,
  });
  return createElement("div", {
    ref: popRef,
    className: "hook-pop",
    style: anchoredPopoverStyle(position),
  });
}

type OpenSidebarMenu = {
  dom: DomHarness;
  root: Root;
  container: Element;
  row: Element;
  button: Element;
  threadList: Element;
  menu: Element;
};

async function mountSidebarWithOpenMenu(opts: { hasWorktree?: boolean } = {}): Promise<OpenSidebarMenu> {
  const dom = installMountedDom();
  const container = dom.document.createElement("div");
  dom.document.body.appendChild(container);
  const root = createRoot(container);
  const thread = makeThread("thr-runtime", "Runtime popover thread");
  if (opts.hasWorktree === true) thread.worktreeDir = "C:\\synthetic\\data\\worktrees\\thr-runtime";
  const snapshot = makeSnapshot([thread]);
  await act(async () => {
    root.render(
      createElement(
        LanguageContext.Provider,
        { value: "en" },
        createElement(Sidebar, {
          snapshot,
          onOpenSettings: () => {},
          onOpenPalette: () => {},
        }),
      ),
    );
  });

  const row = descendants(container).find((el) => el.getAttribute("data-thread-id") === thread.id);
  if (!row) throw new Error("thread row missing");
  const threadList = elementByClass(container, "thread-list");
  const button = descendants(row).find((el) => el.getAttribute("title") === "Thread actions");
  if (!button) throw new Error("thread actions button missing");

  setRect(threadList, 0, 60, 270, 440);
  setRect(row, 8, 100, 252, 32);
  setRect(button, 220, 104, 24, 24);
  (button as HTMLButtonElement).focus();
  await click(button);

  const menu = elementsByClass(dom.document.body, "row-menu")[0];
  if (!menu) throw new Error("thread menu did not open");
  patchMenuRectFromStyle(menu);
  expect(Number.isFinite(stylePx(menu, "left"))).toBe(true);
  expect(Number.isFinite(stylePx(menu, "top"))).toBe(true);
  return { dom, root, container, row, button, threadList, menu };
}

type OpenSidebarProjectMenu = {
  dom: DomHarness;
  root: Root;
  container: Element;
  row: Element;
  button: Element;
  threadList: Element;
  menu: Element;
};

async function mountSidebarWithOpenProjectMenu(opts: { rowTop?: number; buttonTop?: number; listHeight?: number } = {}): Promise<OpenSidebarProjectMenu> {
  const dom = installMountedDom();
  const container = dom.document.createElement("div");
  dom.document.body.appendChild(container);
  const root = createRoot(container);
  const snapshot = makeSnapshot([]);
  snapshot.projects = [
    { id: "proj-runtime", name: "Runtime project", createdAt: 1000, expanded: true } as Snapshot["projects"][number],
  ];
  await act(async () => {
    root.render(
      createElement(
        LanguageContext.Provider,
        { value: "en" },
        createElement(Sidebar, {
          snapshot,
          onOpenSettings: () => {},
          onOpenPalette: () => {},
        }),
      ),
    );
  });

  const row = descendants(container).find((el) => el.getAttribute("data-project-id") === "proj-runtime");
  if (!row) throw new Error("project row missing");
  const threadList = elementByClass(container, "thread-list");
  const button = descendants(row).find((el) => el.getAttribute("title") === "Project actions");
  if (!button) throw new Error("project actions button missing");
  const rowTop = opts.rowTop ?? 100;
  const buttonTop = opts.buttonTop ?? rowTop + 4;

  setRect(threadList, 0, 60, 270, opts.listHeight ?? 440);
  setRect(row, 8, rowTop, 252, 32);
  setRect(button, 220, buttonTop, 24, 24);
  (button as HTMLButtonElement).focus();
  await click(button);

  const menu = elementsByClass(dom.document.body, "project-menu")[0];
  if (!menu) throw new Error("project menu did not open");
  patchMenuRectFromStyle(menu, 190, 216);
  expect(Number.isFinite(stylePx(menu, "left"))).toBe(true);
  expect(Number.isFinite(stylePx(menu, "top"))).toBe(true);
  return { dom, root, container, row, button, threadList, menu };
}

describe("P2-71 runtime anchored-popover coverage", () => {
  it("exercises useAnchoredPopover through animation-frame idle time rather than only the pure placement function", async () => {
    const dom = installMountedDom();
    const container = dom.document.createElement("div");
    dom.document.body.appendChild(container);
    const root = createRoot(container);
    let anchor: AnchorRect = { left: 100, right: 140, top: 80, bottom: 104, width: 40, height: 24 };
    let anchorReads = 0;
    const readAnchor = (): AnchorRect => {
      anchorReads += 1;
      return anchor;
    };
    try {
      await act(async () => {
        root.render(createElement(HookProbe, { readAnchor }));
      });
      const pop = elementByClass(container, "hook-pop");
      expect(stylePx(pop, "left")).toBe(100);
      expect(stylePx(pop, "top")).toBe(108);
      expect(anchorReads).toBeGreaterThan(0);

      anchor = { ...anchor, left: 100.2, right: 140.2, top: 80.2, bottom: 104.2 };
      const readsBeforeIdle = anchorReads;
      await act(async () => {
        dom.runAnimationFrames(8, 20);
      });
      expect(anchorReads - readsBeforeIdle).toBeGreaterThanOrEqual(8);
      expect(stylePx(pop, "left")).toBe(100);
      expect(stylePx(pop, "top")).toBe(108);

      anchor = { ...anchor, top: 92.2, bottom: 116.2 };
      await act(async () => {
        dom.runAnimationFrames(1, 20);
      });
      expect(stylePx(pop, "top")).toBe(120);
    } finally {
      await unmount(root, dom);
    }
  });

  it("keeps the open thread menu rect unchanged when focus leaves the row action strip", async () => {
    const mounted = await mountSidebarWithOpenMenu();
    try {
      const before = (mounted.menu as HTMLElement).getBoundingClientRect();
      expect(before.width).toBe(190);
      expect(before.height).toBe(210);

      const focusTarget = descendants(mounted.container).find(
        (el) => (el.getAttribute("class") ?? "").includes("sidebar-section-add"),
      );
      if (!focusTarget) throw new Error("section add button missing");
      (mounted.button as HTMLButtonElement).blur();
      (focusTarget as HTMLInputElement).focus();
      setZeroRect(mounted.button);
      await act(async () => {
        mounted.dom.runAnimationFrames(4, 20);
      });

      const after = (mounted.menu as HTMLElement).getBoundingClientRect();
      expect(elementsByClass(mounted.dom.document.body, "row-menu")).toHaveLength(1);
      expect((mounted.dom.document as unknown as { activeElement?: Element | null }).activeElement).toBe(
        focusTarget,
      );
      expect(after.left).toBe(before.left);
      expect(after.top).toBe(before.top);
      expect(after.right).toBe(before.right);
      expect(after.bottom).toBe(before.bottom);
    } finally {
      await unmount(mounted.root, mounted.dom);
    }
  });

  it("closes the open thread menu when its row scrolls out of the thread list", async () => {
    const mounted = await mountSidebarWithOpenMenu();
    try {
      (mounted.button as HTMLButtonElement).blur();
      (mounted.threadList as HTMLElement).focus();
      setZeroRect(mounted.button);
      (mounted.threadList as HTMLElement).scrollTop = 80;
      setRect(mounted.row, 8, 20, 252, 32);
      await act(async () => {
        mounted.dom.runAnimationFrames(3, 20);
      });
      expect(elementsByClass(mounted.dom.document.body, "row-menu")).toHaveLength(0);
    } finally {
      await unmount(mounted.root, mounted.dom);
    }
  });

  it("flips the project menu upward inside the viewport for a bottom row", async () => {
    const mounted = await mountSidebarWithOpenProjectMenu({ rowTop: 736, buttonTop: 740, listHeight: 720 });
    try {
      const left = stylePx(mounted.menu, "left");
      const top = stylePx(mounted.menu, "top");
      expect(left).toBeGreaterThanOrEqual(8);
      expect(left + 190).toBeLessThanOrEqual(1280 - 8);
      expect(top).toBeGreaterThanOrEqual(8);
      expect(top + 216).toBeLessThanOrEqual(800 - 8);
      expect(top + 216).toBeLessThanOrEqual(740);
    } finally {
      await unmount(mounted.root, mounted.dom);
    }
  });

  it("keeps the project menu anchored to its row when the hover action strip hides", async () => {
    const mounted = await mountSidebarWithOpenProjectMenu();
    try {
      const before = (mounted.menu as HTMLElement).getBoundingClientRect();
      (mounted.button as HTMLButtonElement).blur();
      (mounted.threadList as HTMLElement).focus();
      setZeroRect(mounted.button);
      setRect(mounted.row, 8, 140, 252, 32);
      await act(async () => {
        mounted.dom.runAnimationFrames(3, 20);
      });

      const after = (mounted.menu as HTMLElement).getBoundingClientRect();
      expect(elementsByClass(mounted.dom.document.body, "project-menu")).toHaveLength(1);
      expect(after.top).toBe(before.top + 40);
      expect(after.left).toBe(before.left);
    } finally {
      await unmount(mounted.root, mounted.dom);
    }
  });

  it("closes the open project menu when its row scrolls out of the thread list", async () => {
    const mounted = await mountSidebarWithOpenProjectMenu();
    try {
      (mounted.button as HTMLButtonElement).blur();
      (mounted.threadList as HTMLElement).focus();
      setZeroRect(mounted.button);
      (mounted.threadList as HTMLElement).scrollTop = 80;
      setRect(mounted.row, 8, 20, 252, 32);
      await act(async () => {
        mounted.dom.runAnimationFrames(3, 20);
      });
      expect(elementsByClass(mounted.dom.document.body, "project-menu")).toHaveLength(0);
    } finally {
      await unmount(mounted.root, mounted.dom);
    }
  });

  it("shows the dedicated no-results state only when search has no visible row", async () => {
    const dom = installMountedDom();
    const container = dom.document.createElement("div");
    dom.document.body.appendChild(container);
    const root = createRoot(container);
    const projectThread = { ...makeThread("thr-project", "Project thread"), projectId: "proj-zeta" };
    const snapshot = makeSnapshot([makeThread("thr-search", "Alpha thread"), projectThread]);
    snapshot.settings = { ...snapshot.settings, sidebarActivityView: true };
    snapshot.projects = [
      { id: "proj-zeta", name: "Zeta project", createdAt: 1000, expanded: true } as Snapshot["projects"][number],
      { id: "proj-zeta-empty", name: "Zeta empty", createdAt: 1001, expanded: true } as Snapshot["projects"][number],
    ];
    try {
      await act(async () => {
        root.render(
          createElement(
            LanguageContext.Provider,
            { value: "en" },
            createElement(Sidebar, {
              snapshot,
              inPopover: true,
              onOpenSettings: () => {},
              onOpenPalette: () => {},
              onDismiss: () => {},
            }),
          ),
        );
      });
      const input = descendants(container).find(
        (el) => (el as unknown as { tagName?: string }).tagName?.toLowerCase() === "input",
      );
      if (!input) throw new Error("search input missing");
      const changeInput = async (value: string): Promise<void> => {
        await act(async () => {
          const onChange = reactProps(input).onChange as ((event: object) => void) | undefined;
          onChange?.({ target: { value } });
        });
      };

      await changeInput("no matching row");
      expect(elementsByClass(container, "sidebar-no-results")).toHaveLength(1);
      expect(container.textContent).toContain("No results");
      expect(container.textContent).toContain("Try a thread title or a project name.");

      await changeInput("alpha");
      expect(elementsByClass(container, "sidebar-no-results")).toHaveLength(0);
      expect(container.textContent).toContain("Alpha thread");
      expect(container.textContent).not.toContain("Nothing active in the last 24 hours");

      await changeInput("zeta");
      expect(elementsByClass(container, "sidebar-no-results")).toHaveLength(0);
      expect(container.textContent).toContain("Zeta project");
      expect(container.textContent).not.toContain("Zeta empty");

      await changeInput("zeta empty");
      expect(elementsByClass(container, "sidebar-no-results")).toHaveLength(1);
      expect(container.textContent).toContain("No results");
    } finally {
      await unmount(root, dom);
    }
  });

  it("cancels the current-focus wake while inactive and refreshes expired rows on activation", async () => {
    const dom = installMountedDom();
    const container = dom.document.createElement("div");
    dom.document.body.appendChild(container);
    const root = createRoot(container);
    const startedAt = Date.now();
    const expiry = startedAt + 1000;
    const expiring = {
      ...makeThread("thr-focus-expiring", "Focus expiring"),
      createdAt: startedAt - CURRENT_FOCUS_WINDOW_MS,
      updatedAt: startedAt - CURRENT_FOCUS_WINDOW_MS + 1000,
    };
    const snapshot = makeSnapshot([expiring]);
    snapshot.selectedThreadId = null;
    snapshot.settings = { ...snapshot.settings, sidebarActivityView: true };
    const testWindow = globalThis.window as unknown as {
      setTimeout: (fn: () => void, ms?: number) => number;
      clearTimeout: (id: number) => void;
      addEventListener: (type: string, fn: (event: unknown) => void) => void;
    };
    const listeners = new Map<string, Array<(event: unknown) => void>>();
    const timers = new Map<number, { fn: () => void; ms: number }>();
    let nextTimer = 1;
    testWindow.addEventListener = (type, fn) => {
      listeners.set(type, [...(listeners.get(type) ?? []), fn]);
    };
    testWindow.setTimeout = (fn, ms = 0) => {
      const id = nextTimer;
      nextTimer += 1;
      timers.set(id, { fn, ms });
      return id;
    };
    testWindow.clearTimeout = (id) => {
      timers.delete(id);
    };
    const fire = async (type: string): Promise<void> => {
      await act(async () => {
        for (const fn of listeners.get(type) ?? []) fn({});
      });
    };
    try {
      await act(async () => {
        root.render(
          createElement(
            LanguageContext.Provider,
            { value: "en" },
            createElement(Sidebar, {
              snapshot,
              onOpenSettings: () => {},
              onOpenPalette: () => {},
            }),
          ),
        );
      });
      expect(container.textContent).toContain("Focus expiring");
      const wakeDelays = Array.from(timers.values()).map((timer) => timer.ms);
      expect(wakeDelays).toHaveLength(1);
      expect(wakeDelays[0]).toBeGreaterThan(1200);
      expect(wakeDelays[0]).toBeLessThanOrEqual(1250);

      await fire("blur");
      expect(timers.size).toBe(0);
      await fire("focus");
      const resumedWakeDelays = Array.from(timers.values()).map((timer) => timer.ms);
      expect(resumedWakeDelays).toHaveLength(1);
      expect(resumedWakeDelays[0]).toBeGreaterThan(1200);
      expect(resumedWakeDelays[0]).toBeLessThanOrEqual(1250);

      await fire("blur");
      const dateNow = vi.spyOn(Date, "now").mockReturnValue(expiry + 1);
      try {
        await fire("focus");
      } finally {
        dateNow.mockRestore();
      }
      expect(container.textContent).not.toContain("Focus expiring");
      expect(container.textContent).toContain("Nothing active in the last 24 hours");
      expect(timers.size).toBe(0);
    } finally {
      await unmount(root, dom);
    }
  });

  it("uses the frozen search capsule, includes shelved projects, and clears before dismissal", async () => {
    const dom = installMountedDom();
    const container = dom.document.createElement("div");
    dom.document.body.appendChild(container);
    const root = createRoot(container);
    const shelvedThread = { ...makeThread("thr-shelved-hit", "Shelved needle"), projectId: "proj-shelved" };
    const snapshot = makeSnapshot([shelvedThread]);
    snapshot.selectedThreadId = null;
    snapshot.projects = [
      {
        id: "proj-shelved",
        name: "Shelved Work",
        createdAt: 999,
        expanded: true,
        isShelved: true,
      } as Snapshot["projects"][number],
    ];
    try {
      await act(async () => {
        root.render(
          createElement(
            LanguageContext.Provider,
            { value: "en" },
            createElement(Sidebar, {
              snapshot,
              inPopover: true,
              onOpenSettings: () => {},
              onOpenPalette: () => {},
              onDismiss: () => {},
            }),
          ),
        );
      });
      expect(container.textContent).not.toContain("Shelved needle");
      const threadList = elementByClass(container, "thread-list");
      const shelfWrap = elementByClass(container, "shelf-wrap");
      expect(isAncestorOf(threadList, shelfWrap)).toBe(false);
      expect(elementsByClass(container, "popover-search")).toHaveLength(1);
      expect(elementsByClass(container, "popover-search-icon")).toHaveLength(1);
      const input = descendants(container).find(
        (el) => (el as unknown as { tagName?: string }).tagName?.toLowerCase() === "input",
      );
      if (!input) throw new Error("search input missing");
      const changeInput = async (value: string): Promise<void> => {
        await act(async () => {
          const onChange = reactProps(input).onChange as ((event: object) => void) | undefined;
          onChange?.({ target: { value } });
        });
      };

      await changeInput("needle");
      expect(container.textContent).toContain("Shelved Work");
      expect(container.textContent).toContain("Shelved needle");
      const clear = elementByClass(container, "popover-search-clear");
      expect(clear.getAttribute("aria-label")).toBe("Clear search");
      await click(clear);
      expect(container.textContent).not.toContain("Shelved needle");
      expect(elementsByClass(container, "popover-search-clear")).toHaveLength(0);

      await changeInput("needle");
      await act(async () => {
        const onKeyDown = reactProps(input).onKeyDown as ((event: object) => void) | undefined;
        onKeyDown?.({ key: "Escape", preventDefault: () => {}, stopPropagation: () => {} });
      });
      expect(elementsByClass(container, "popover-search-clear")).toHaveLength(0);
      expect(container.textContent).not.toContain("Shelved needle");
    } finally {
      await unmount(root, dom);
    }
  });

  it("walks flattened popover search results with the arrow keys", async () => {
    const dom = installMountedDom();
    const container = dom.document.createElement("div");
    dom.document.body.appendChild(container);
    const root = createRoot(container);
    const projectThread = { ...makeThread("thr-project-arrow", "Arrow project hit"), projectId: "proj-arrow" };
    const taskThread = makeThread("thr-task-arrow", "Arrow task hit");
    const snapshot = makeSnapshot([projectThread, taskThread]);
    snapshot.selectedThreadId = null;
    snapshot.projects = [
      { id: "proj-arrow", name: "Arrow project", createdAt: 999, expanded: true } as Snapshot["projects"][number],
    ];
    const apiHolder = (globalThis.window as { tivano: TivanoApi }).tivano;
    const calls: Array<{ channel: Parameters<TivanoApi["invoke"]>[0]; payload: unknown }> = [];
    apiHolder.invoke = async (channel, payload) => {
      calls.push({ channel, payload });
      return {};
    };
    let dismissed = 0;
    try {
      await act(async () => {
        root.render(
          createElement(
            LanguageContext.Provider,
            { value: "en" },
            createElement(Sidebar, {
              snapshot,
              inPopover: true,
              onOpenSettings: () => {},
              onOpenPalette: () => {},
              onDismiss: () => { dismissed += 1; },
            }),
          ),
        );
      });
      const input = descendants(container).find(
        (el) => (el as unknown as { tagName?: string }).tagName?.toLowerCase() === "input",
      );
      if (!input) throw new Error("search input missing");
      await act(async () => {
        const onChange = reactProps(input).onChange as ((event: object) => void) | undefined;
        onChange?.({ target: { value: "arrow" } });
      });
      const firstRow = descendants(container).find((el) => el.getAttribute("data-thread-id"));
      if (!firstRow) throw new Error("search result row missing");
      await act(async () => {
        const onKeyDown = reactProps(input).onKeyDown as ((event: object) => void) | undefined;
        onKeyDown?.({ key: "ArrowDown", preventDefault: () => {}, stopPropagation: () => {} });
      });
      expect(calls).toContainEqual({
        channel: "threads:select",
        payload: { id: firstRow.getAttribute("data-thread-id") },
      });
      expect(dismissed).toBe(1);
    } finally {
      await unmount(root, dom);
    }
  });

  it("submits the first visible search result in project-then-task order", async () => {
    const dom = installMountedDom();
    const container = dom.document.createElement("div");
    dom.document.body.appendChild(container);
    const root = createRoot(container);
    const projectThread = { ...makeThread("thr-project-hit", "Project hit"), projectId: "proj-hit" };
    const taskThread = makeThread("thr-task-hit", "Task hit");
    const snapshot = makeSnapshot([taskThread, projectThread]);
    snapshot.projects = [
      { id: "proj-hit", name: "Hit project", createdAt: 999, expanded: true } as Snapshot["projects"][number],
    ];
    const apiHolder = (globalThis.window as { tivano: TivanoApi }).tivano;
    const calls: Array<{ channel: Parameters<TivanoApi["invoke"]>[0]; payload: unknown }> = [];
    apiHolder.invoke = async (channel, payload) => {
      calls.push({ channel, payload });
      return {};
    };
    try {
      await act(async () => {
        root.render(
          createElement(
            LanguageContext.Provider,
            { value: "en" },
            createElement(Sidebar, {
              snapshot,
              inPopover: true,
              onOpenSettings: () => {},
              onOpenPalette: () => {},
              onDismiss: () => {},
            }),
          ),
        );
      });
      const input = descendants(container).find(
        (el) => (el as unknown as { tagName?: string }).tagName?.toLowerCase() === "input",
      );
      if (!input) throw new Error("search input missing");
      await act(async () => {
        const onChange = reactProps(input).onChange as ((event: object) => void) | undefined;
        onChange?.({ target: { value: "hit" } });
      });
      await act(async () => {
        const onKeyDown = reactProps(input).onKeyDown as ((event: object) => void) | undefined;
        onKeyDown?.({ key: "Enter" });
      });
      expect(calls).toContainEqual({
        channel: "threads:select",
        payload: { id: "thr-project-hit" },
      });
    } finally {
      await unmount(root, dom);
    }
  });

  it("replaces the normal list with frozen project-then-tasks search order", async () => {
    const dom = installMountedDom();
    const container = dom.document.createElement("div");
    dom.document.body.appendChild(container);
    const root = createRoot(container);
    const topA = { ...makeThread("thr-top-a", "Top A"), projectId: "proj-order", createdAt: 1000, updatedAt: 1000 };
    const topB = { ...makeThread("thr-top-b", "Top B"), projectId: "proj-order", createdAt: 2000, updatedAt: 2000 };
    const helperA = {
      ...makeThread("thr-helper-a", "Helper A"),
      projectId: "proj-order",
      parentThreadId: topA.id,
      createdAt: 3000,
      updatedAt: 3000,
    };
    const pinnedTask = { ...makeThread("thr-pinned-order", "needle pinned"), isPinned: true, createdAt: 500, updatedAt: 500 };
    const attentionTask = {
      ...makeThread("thr-attention-order", "needle attention"),
      createdAt: 4000,
      updatedAt: 4000,
      turn: {
        id: "turn-attention-order",
        threadId: "thr-attention-order",
        status: "waiting-approval",
        seq: 0,
        startedAt: 4000,
        assistantMessageId: "assistant-attention-order",
      } as ChatThread["turn"],
    };
    const snapshot = makeSnapshot([topA, helperA, topB, attentionTask, pinnedTask]);
    snapshot.selectedThreadId = null;
    snapshot.projects = [
      { id: "proj-order", name: "needle project", createdAt: 999, expanded: true } as Snapshot["projects"][number],
    ];
    try {
      await act(async () => {
        root.render(
          createElement(
            LanguageContext.Provider,
            { value: "en" },
            createElement(Sidebar, {
              snapshot,
              inPopover: true,
              onOpenSettings: () => {},
              onOpenPalette: () => {},
              onDismiss: () => {},
            }),
          ),
        );
      });
      const input = descendants(container).find(
        (el) => (el as unknown as { tagName?: string }).tagName?.toLowerCase() === "input",
      );
      if (!input) throw new Error("search input missing");
      await act(async () => {
        const onChange = reactProps(input).onChange as ((event: object) => void) | undefined;
        onChange?.({ target: { value: "needle" } });
      });

      expect(descendants(container).filter((el) => el.getAttribute("data-section") === "projects")).toHaveLength(0);
      expect(descendants(container).filter((el) => el.getAttribute("data-section") === "tasks")).toHaveLength(1);
      expect(elementsByClass(container, "attention-group")).toHaveLength(0);
      expect(descendants(container).filter((el) => el.getAttribute("data-task-group") === "pinned")).toHaveLength(0);
      const rowOrder = descendants(container)
        .filter((el) => el.getAttribute("data-thread-id"))
        .map((el) => el.getAttribute("data-thread-id"));
      expect(rowOrder).toEqual([
        "thr-top-b",
        "thr-top-a",
        "thr-helper-a",
        "thr-pinned-order",
        "thr-attention-order",
      ]);
    } finally {
      await unmount(root, dom);
    }
  });

  it("debounces popover body search and sends the exact sidebar scope", async () => {
    const dom = installMountedDom();
    const container = dom.document.createElement("div");
    dom.document.body.appendChild(container);
    const root = createRoot(container);
    const projectThread = { ...makeThread("thr-body-project", "Body project"), projectId: "proj-body" };
    const taskThread = makeThread("thr-body-task", "Body task");
    const archivedThread = { ...makeThread("thr-body-archived", "Body archived"), isArchived: true };
    const snapshot = makeSnapshot([projectThread, taskThread, archivedThread]);
    snapshot.selectedThreadId = null;
    snapshot.projects = [
      { id: "proj-body", name: "Body project", createdAt: 999, expanded: true } as Snapshot["projects"][number],
    ];
    const apiHolder = (globalThis.window as { tivano: TivanoApi }).tivano;
    const calls: Array<{ channel: Parameters<TivanoApi["invoke"]>[0]; payload: unknown }> = [];
    apiHolder.invoke = async (channel, payload) => {
      calls.push({ channel, payload });
      return { orderedIDs: [] };
    };
    try {
      await act(async () => {
        root.render(
          createElement(
            LanguageContext.Provider,
            { value: "en" },
            createElement(Sidebar, {
              snapshot,
              inPopover: true,
              onOpenSettings: () => {},
              onOpenPalette: () => {},
              onDismiss: () => {},
            }),
          ),
        );
      });
      const input = descendants(container).find(
        (el) => (el as unknown as { tagName?: string }).tagName?.toLowerCase() === "input",
      );
      if (!input) throw new Error("search input missing");
      const changeInput = async (value: string): Promise<void> => {
        await act(async () => {
          const onChange = reactProps(input).onChange as ((event: object) => void) | undefined;
          onChange?.({ target: { value } });
        });
      };
      const wait = async (ms: number): Promise<void> => {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, ms));
        });
      };

      await changeInput("bodyterm");
      await wait(45);
      expect(calls.filter((call) => call.channel === "threads:search")).toHaveLength(0);
      await changeInput("bodyterm final");
      await wait(45);
      expect(calls.filter((call) => call.channel === "threads:search")).toHaveLength(0);
      await wait(75);
      const searchCalls = calls.filter((call) => call.channel === "threads:search");
      expect(searchCalls).toHaveLength(1);
      expect(searchCalls[0]?.payload).toMatchObject({
        query: "bodyterm final",
        limit: 2,
      });
      const scopeIDs = (searchCalls[0]?.payload as { scopeIDs?: string[] }).scopeIDs ?? [];
      expect(scopeIDs.slice().sort()).toEqual(["thr-body-project", "thr-body-task"].sort());
      expect(scopeIDs).not.toContain("thr-body-archived");
    } finally {
      await unmount(root, dom);
    }
  });

  it("creates the header new thread with current affiliation and the main-side location default", async () => {
    const dom = installMountedDom();
    const container = dom.document.createElement("div");
    dom.document.body.appendChild(container);
    const root = createRoot(container);
    const projectThread = { ...makeThread("thr-current", "Current project thread"), projectId: "proj-current" };
    const snapshot = makeSnapshot([projectThread]);
    snapshot.projects = [
      { id: "proj-current", name: "Current project", createdAt: 1000, expanded: true } as Snapshot["projects"][number],
    ];
    const apiHolder = (globalThis.window as { tivano: TivanoApi }).tivano;
    const calls: Array<{ channel: Parameters<TivanoApi["invoke"]>[0]; payload: unknown }> = [];
    apiHolder.invoke = async (channel, payload) => {
      calls.push({ channel, payload });
      return { id: "created-thread" };
    };
    try {
      await act(async () => {
        root.render(
          createElement(
            LanguageContext.Provider,
            { value: "en" },
            createElement(Sidebar, {
              snapshot,
              onOpenSettings: () => {},
              onOpenPalette: () => {},
            }),
          ),
        );
      });
      const button = descendants(container).find(
        (el) => el.getAttribute("title") === "New thread" && classNames(el).includes("sidebar-header-btn"),
      );
      if (!button) throw new Error("header new-thread button missing");
      await click(button);
      expect(calls).toContainEqual({
        channel: "threads:create",
        payload: { projectId: "proj-current", locationDefault: true },
      });
    } finally {
      await unmount(root, dom);
    }
  });

  it("does not show the empty tasks state when only attention rows are present", async () => {
    const dom = installMountedDom();
    const container = dom.document.createElement("div");
    dom.document.body.appendChild(container);
    const root = createRoot(container);
    const attentionThread = {
      ...makeThread("thr-attention", "Attention thread"),
      chimeraCasting: {
        batchId: "batch-1",
        rows: [{ id: "row-1", role: "implementer", task: "synthetic task" }],
      },
    };
    const snapshot = makeSnapshot([attentionThread]);
    try {
      await act(async () => {
        root.render(
          createElement(
            LanguageContext.Provider,
            { value: "en" },
            createElement(Sidebar, {
              snapshot,
              onOpenSettings: () => {},
              onOpenPalette: () => {},
            }),
          ),
        );
      });
      expect(container.textContent).toContain("Needs attention");
      expect(container.textContent).toContain("Attention thread");
      expect(container.textContent).not.toContain("No tasks yet");
    } finally {
      await unmount(root, dom);
    }
  });

  it("keeps the fresh thread and shows the macOS alert when explicit worktree creation is unavailable", async () => {
    const dom = installMountedDom();
    const container = dom.document.createElement("div");
    dom.document.body.appendChild(container);
    const root = createRoot(container);
    const snapshot = makeSnapshot([]);
    snapshot.projects = [
      { id: "proj-worktree", name: "Worktree project", createdAt: 1000, expanded: true } as Snapshot["projects"][number],
    ];
    const apiHolder = (globalThis.window as { tivano: TivanoApi }).tivano;
    const calls: Array<{ channel: Parameters<TivanoApi["invoke"]>[0]; payload: unknown }> = [];
    apiHolder.invoke = async (channel, payload) => {
      calls.push({ channel, payload });
      if (channel === "threads:create") return { id: "created-thread" };
      if (channel === "threads:create-worktree") return { kind: "unavailable", reason: "git-repository-with-commit-required" };
      return {};
    };
    try {
      await act(async () => {
        root.render(
          createElement(
            LanguageContext.Provider,
            { value: "en" },
            createElement(Sidebar, {
              snapshot,
              onOpenSettings: () => {},
              onOpenPalette: () => {},
            }),
          ),
        );
      });
      const projectActions = descendants(container).find(
        (el) => el.getAttribute("title") === "Project actions",
      );
      if (!projectActions) throw new Error("project actions button missing");
      const worktreeRow = descendants(container).find((el) => el.getAttribute("data-project-id") === "proj-worktree");
      const worktreeList = elementByClass(container, "thread-list");
      if (!worktreeRow || !worktreeList) throw new Error("project row or thread list missing");
      setRect(worktreeList, 0, 60, 270, 440);
      setRect(worktreeRow, 8, 100, 252, 32);
      setRect(projectActions, 220, 104, 24, 24);
      await click(projectActions);
      const worktreeItem = descendants(dom.document.body).find(
        (el) => el.textContent === "New thread in worktree",
      );
      if (!worktreeItem) throw new Error("worktree menu item missing");
      await click(worktreeItem);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(calls).toContainEqual({
        channel: "threads:create",
        payload: { projectId: "proj-worktree", applyWorkspaceDefault: false },
      });
      expect(calls).toContainEqual({
        channel: "threads:create-worktree",
        payload: { threadId: "created-thread" },
      });
      expect(calls.some((call) => call.channel === "threads:delete")).toBe(false);
      expect(clientStore.lastError).toBe(
        "Worktree unavailable: New worktrees need a git repository with at least one commit.",
      );
    } finally {
      clientStore.clearError();
      await unmount(root, dom);
    }
  });

  it("renders the frozen project-menu order with grouped sections and icons", async () => {
    const mounted = await mountSidebarWithOpenProjectMenu();
    try {
      const items = descendants(mounted.menu).filter((el) => el.getAttribute("role") === "menuitem");
      expect(items.map((el) => el.getAttribute("data-menu-action"))).toEqual([
        "new", "worktree", "reveal", "icon", "shelve", "remove",
      ]);
      expect(elementsByClass(mounted.menu, "chrome-popover-divider")).toHaveLength(2);
      expect(elementsByClass(mounted.menu, "row-action-icon")).toHaveLength(items.length);
      expect(items.map((el) => el.textContent)).toEqual([
        "New thread",
        "New thread in worktree",
        "Reveal in File Explorer",
        "Change icon…",
        "Shelve project",
        "Remove project",
      ]);
    } finally {
      await unmount(mounted.root, mounted.dom);
    }
  });

  it("renders the frozen thread-menu order with dividers, icons, and arrow-key focus movement", async () => {
    const mounted = await mountSidebarWithOpenMenu();
    try {
      const items = descendants(mounted.menu).filter((el) => el.getAttribute("role") === "menuitem");
      expect(items.map((el) => el.getAttribute("data-menu-action"))).toEqual([
        "rename", "pin", "forward", "archive", "delete",
      ]);
      expect(elementsByClass(mounted.menu, "chrome-popover-divider")).toHaveLength(1);
      expect(elementsByClass(mounted.menu, "row-action-icon")).toHaveLength(items.length);

      await act(async () => {
        mounted.dom.runAnimationFrames(1, 20);
      });
      expect((mounted.dom.document as unknown as { activeElement?: Element | null }).activeElement === items[0]).toBe(true);
      const keydown = reactProps(mounted.menu).onKeyDown as ((event: object) => void) | undefined;
      expect(keydown).toBeTypeOf("function");
      keydown?.({ key: "ArrowDown", currentTarget: mounted.menu, preventDefault: () => {} });
      expect((mounted.dom.document as unknown as { activeElement?: Element | null }).activeElement === items[1]).toBe(true);
      keydown?.({ key: "End", currentTarget: mounted.menu, preventDefault: () => {} });
      expect((mounted.dom.document as unknown as { activeElement?: Element | null }).activeElement === items[4]).toBe(true);
    } finally {
      await unmount(mounted.root, mounted.dom);
    }
  });

  it("asks beside the row before deleting and sends the explicit worktree removal choice", async () => {
    const mounted = await mountSidebarWithOpenMenu({ hasWorktree: true });
    const apiHolder = (globalThis.window as { tivano: TivanoApi }).tivano;
    const calls: Array<{ channel: Parameters<TivanoApi["invoke"]>[0]; payload: unknown }> = [];
    apiHolder.invoke = async (channel, payload) => {
      calls.push({ channel, payload });
      return {};
    };
    try {
      const openDeletePopover = async (): Promise<Element> => {
        const deleteItem = descendants(mounted.dom.document.body).find(
          (el) => el.getAttribute("data-menu-action") === "delete",
        );
        if (!deleteItem) throw new Error("delete menu item missing");
        await click(deleteItem);
        const pop = elementsByClass(mounted.dom.document.body, "thread-delete-pop")[0];
        if (!pop) throw new Error("thread delete popover missing");
        return pop;
      };

      const firstPop = await openDeletePopover();
      expect(firstPop.textContent).toContain("Delete this thread?");
      expect(firstPop.textContent).toContain("Files in your project stay as they are.");
      expect(firstPop.textContent).toContain("Delete thread and worktree");
      const plainDelete = descendants(firstPop).find((el) => el.textContent === "Delete thread");
      if (!plainDelete) throw new Error("plain delete button missing");
      await click(plainDelete);
      expect(calls).toContainEqual({
        channel: "threads:delete",
        payload: { id: "thr-runtime", removeWorktree: false },
      });
      expect(elementsByClass(mounted.dom.document.body, "thread-delete-pop")).toHaveLength(0);

      await click(mounted.button);
      const secondPop = await openDeletePopover();
      const worktreeDelete = descendants(secondPop).find((el) => el.textContent === "Delete thread and worktree");
      if (!worktreeDelete) throw new Error("worktree delete button missing");
      await click(worktreeDelete);
      expect(calls).toContainEqual({
        channel: "threads:delete",
        payload: { id: "thr-runtime", removeWorktree: true },
      });
    } finally {
      await unmount(mounted.root, mounted.dom);
    }
  });

  it("keeps shelved project menus and removal anchored outside the thread list rect", async () => {
    const dom = installMountedDom();
    const container = dom.document.createElement("div");
    dom.document.body.appendChild(container);
    const root = createRoot(container);
    const snapshot = makeSnapshot([]);
    snapshot.projects = [
      {
        id: "proj-shelf",
        name: "Shelved synthetic project",
        createdAt: 1000,
        expanded: true,
        isShelved: true,
      } as Snapshot["projects"][number],
    ];
    const apiHolder = (globalThis.window as { tivano: TivanoApi }).tivano;
    const calls: Array<{ channel: Parameters<TivanoApi["invoke"]>[0]; payload: unknown }> = [];
    apiHolder.invoke = async (channel, payload) => {
      calls.push({ channel, payload });
      return {};
    };
    try {
      await act(async () => {
        root.render(
          createElement(
            LanguageContext.Provider,
            { value: "en" },
            createElement(Sidebar, {
              snapshot,
              onOpenSettings: () => {},
              onOpenPalette: () => {},
            }),
          ),
        );
      });
      const shelfToggle = elementByClass(container, "shelf-toggle");
      await click(shelfToggle);
      const row = descendants(container).find((el) => el.getAttribute("data-project-id") === "proj-shelf");
      const threadList = elementByClass(container, "thread-list");
      const shelfPop = elementByClass(container, "shelf-pop");
      if (!row || !threadList || !shelfPop) throw new Error("shelved project row, shelf popover, or thread list missing");
      setRect(threadList, 0, 60, 270, 440);
      setRect(shelfPop, 0, 508, 270, 150);
      setRect(row, 8, 520, 252, 32);
      const menuButton = descendants(row).find((el) => el.getAttribute("title") === "Project actions");
      if (!menuButton) throw new Error("shelved project actions button missing");
      setRect(menuButton, 228, 524, 24, 24);

      const onContextMenu = reactProps(row).onContextMenu as ((event: object) => void) | undefined;
      expect(onContextMenu).toBeTypeOf("function");
      await act(async () => {
        onContextMenu?.({
          currentTarget: row,
          target: row,
          clientX: 180,
          clientY: 532,
          preventDefault: () => {},
          stopPropagation: () => {},
        });
      });
      const menu = elementsByClass(dom.document.body, "project-menu")[0];
      if (!menu) throw new Error("shelved project menu did not open");
      const labels = descendants(menu)
        .filter((el) => el.getAttribute("role") === "menuitem")
        .map((el) => el.textContent);
      expect(labels).toEqual([
        "New thread",
        "New thread in worktree",
        "Reveal in File Explorer",
        "Change icon…",
        "Unshelve project",
        "Remove project",
      ]);

      const removeItem = descendants(menu).find((el) => el.getAttribute("data-menu-action") === "remove");
      if (!removeItem) throw new Error("shelved remove item missing");
      await click(removeItem);
      const confirmation = elementsByClass(dom.document.body, "proj-delete-pop")[0];
      if (!confirmation) throw new Error("shelved removal confirmation missing");
      expect(confirmation.textContent).toContain("Remove this project?");
      const cancelRemove = descendants(confirmation).find((el) => el.textContent === "Cancel");
      if (!cancelRemove) throw new Error("remove cancellation button missing");
      await click(cancelRemove);
      expect(elementsByClass(dom.document.body, "proj-delete-pop")).toHaveLength(0);

      await click(menuButton);
      const ellipsisMenu = elementsByClass(dom.document.body, "project-menu")[0];
      if (!ellipsisMenu) throw new Error("shelved project ellipsis menu did not stay open");
      const ellipsisRemoveItem = descendants(ellipsisMenu).find((el) => el.getAttribute("data-menu-action") === "remove");
      if (!ellipsisRemoveItem) throw new Error("shelved ellipsis remove item missing");
      await click(ellipsisRemoveItem);
      const ellipsisConfirmation = elementsByClass(dom.document.body, "proj-delete-pop")[0];
      if (!ellipsisConfirmation) throw new Error("shelved ellipsis removal confirmation missing");
      expect(ellipsisConfirmation.textContent).toContain("Remove this project?");
      const confirmRemove = descendants(ellipsisConfirmation).find((el) => el.textContent === "Remove project");
      if (!confirmRemove) throw new Error("remove confirmation button missing");
      await click(confirmRemove);
      expect(calls).toContainEqual({
        channel: "projects:delete",
        payload: { id: "proj-shelf" },
      });
    } finally {
      await unmount(root, dom);
    }
  });

  it("keeps a shelf thread delete confirmation open outside the thread list rect", async () => {
    const dom = installMountedDom();
    const container = dom.document.createElement("div");
    dom.document.body.appendChild(container);
    const root = createRoot(container);
    const shelfThread = { ...makeThread("thr-shelf-row", "Shelf thread"), projectId: "proj-shelf" };
    const snapshot = makeSnapshot([shelfThread]);
    snapshot.projects = [
      {
        id: "proj-shelf",
        name: "Shelved synthetic project",
        createdAt: 1000,
        expanded: true,
        isShelved: true,
      } as Snapshot["projects"][number],
    ];
    const apiHolder = (globalThis.window as { tivano: TivanoApi }).tivano;
    const calls: Array<{ channel: Parameters<TivanoApi["invoke"]>[0]; payload: unknown }> = [];
    apiHolder.invoke = async (channel, payload) => {
      calls.push({ channel, payload });
      return {};
    };
    try {
      await act(async () => {
        root.render(
          createElement(
            LanguageContext.Provider,
            { value: "en" },
            createElement(Sidebar, {
              snapshot,
              onOpenSettings: () => {},
              onOpenPalette: () => {},
            }),
          ),
        );
      });
      await click(elementByClass(container, "shelf-toggle"));
      const row = descendants(container).find((el) => el.getAttribute("data-thread-id") === "thr-shelf-row");
      const threadList = elementByClass(container, "thread-list");
      const shelfPop = elementByClass(container, "shelf-pop");
      if (!row) throw new Error("shelf thread row missing");
      setRect(threadList, 0, 60, 270, 440);
      setRect(shelfPop, 0, 508, 270, 150);
      setRect(row, 8, 558, 252, 32);
      const menuButton = descendants(row).find((el) => el.getAttribute("title") === "Thread actions");
      if (!menuButton) throw new Error("shelf thread actions button missing");
      setRect(menuButton, 228, 562, 24, 24);

      await click(menuButton);
      const menu = elementsByClass(dom.document.body, "row-menu")[0];
      if (!menu) throw new Error("shelf thread menu did not stay open");
      const deleteItem = descendants(menu).find((el) => el.getAttribute("data-menu-action") === "delete");
      if (!deleteItem) throw new Error("shelf thread delete item missing");
      await click(deleteItem);
      const confirmation = elementsByClass(dom.document.body, "thread-delete-pop")[0];
      if (!confirmation) throw new Error("shelf thread delete confirmation missing");
      expect(confirmation.textContent).toContain("Delete this thread?");
      const plainDelete = descendants(confirmation).find((el) => el.textContent === "Delete thread");
      if (!plainDelete) throw new Error("plain shelf thread delete button missing");
      await click(plainDelete);
      expect(calls).toContainEqual({
        channel: "threads:delete",
        payload: { id: "thr-shelf-row", removeWorktree: false },
      });
    } finally {
      await unmount(root, dom);
    }
  });
});
