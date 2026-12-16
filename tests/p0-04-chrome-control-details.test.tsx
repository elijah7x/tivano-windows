// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-16.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Focused P0-04 audit regression tests for Popovers.swift keyboard focus,
// native-help-tag timing, and PopoverItem middle truncation.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { DOMImplementation } from "@xmldom/xmldom";
import { describe, expect, it } from "vitest";
import { ChromeSelect, PopoverItem } from "../src/renderer/components/ChromeControls";
import { TruncatedText, truncateTextToWidth } from "../src/renderer/textTruncation";

type GlobalDomSlots = {
  window?: unknown;
  document?: unknown;
  IS_REACT_ACT_ENVIRONMENT?: boolean;
  requestAnimationFrame?: unknown;
  cancelAnimationFrame?: unknown;
};

function setRuntimeProp(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    configurable: true,
  });
}

function patchEventTarget(target: object): void {
  setRuntimeProp(target, "addEventListener", () => {});
  setRuntimeProp(target, "removeEventListener", () => {});
  setRuntimeProp(target, "dispatchEvent", () => true);
}

function descendants(root: Node): Element[] {
  const out: Element[] = [];
  const walk = (node: Node): void => {
    if (!node.childNodes) return;
    for (let index = 0; index < node.childNodes.length; index += 1) {
      const child = node.childNodes[index];
      if (!child) continue;
      if (child.nodeType === 1) out.push(child as Element);
      walk(child);
    }
  };
  walk(root);
  return out;
}

function elementsByClass(root: Node, name: string): Element[] {
  return descendants(root).filter((el) =>
    (el.getAttribute("class") ?? "").split(/\s+/).includes(name),
  );
}

function elementByClass(root: Node, name: string): Element {
  const hit = elementsByClass(root, name)[0];
  if (!hit) throw new Error(`no element with class ${name}`);
  return hit;
}

function querySelectAll(root: Element, selector: string): Element[] {
  const all = descendants(root);
  if (selector === "[data-select-index]") {
    return all.filter((el) => el.hasAttribute("data-select-index"));
  }
  const indexed = /^\[data-select-index="([^"]+)"\]$/.exec(selector);
  if (indexed) {
    return all.filter((el) => el.getAttribute("data-select-index") === indexed[1]);
  }
  return [];
}

function reactProps(el: Element): Record<string, unknown> {
  const key = Object.keys(el).find((name) => name.startsWith("__reactProps$"));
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

async function keydown(el: Element, key: string): Promise<void> {
  await act(async () => {
    const onKeyDown = reactProps(el).onKeyDown as ((event: object) => void) | undefined;
    onKeyDown?.({
      key,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      preventDefault: () => {},
      stopPropagation: () => {},
    });
  });
}

function installSelectDom(): {
  document: Document;
  activeElement: () => Element | null;
  cleanup: () => void;
} {
  const globals = globalThis as GlobalDomSlots;
  const previousWindow = globals.window;
  const previousDocument = globals.document;
  const previousActEnvironment = globals.IS_REACT_ACT_ENVIRONMENT;
  const previousRaf = globals.requestAnimationFrame;
  const previousCancelRaf = globals.cancelAnimationFrame;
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
    const el = originalCreateElement(tag) as Element;
    patchEventTarget(el);
    setRuntimeProp(el, "contains", (node: Node | null) => {
      for (let current: Node | null = node; current; current = current.parentNode) {
        if (current === el) return true;
      }
      return false;
    });
    setRuntimeProp(el, "getBoundingClientRect", () => ({
      x: 40,
      y: 20,
      left: 40,
      top: 20,
      right: 180,
      bottom: 48,
      width: 140,
      height: 28,
      toJSON: () => ({}),
    }));
    setRuntimeProp(el, "closest", (selector: string) => {
      if (selector !== "[data-chrome-select-boundary]") return null;
      for (let current: Node | null = el; current; current = current.parentNode) {
        if (current.nodeType === 1 && (current as Element).hasAttribute("data-chrome-select-boundary")) {
          return current as Element;
        }
      }
      return null;
    });
    setRuntimeProp(el, "querySelector", (selector: string) => querySelectAll(el, selector)[0] ?? null);
    setRuntimeProp(el, "querySelectorAll", (selector: string) => querySelectAll(el, selector));
    let disabled = false;
    Object.defineProperty(el, "disabled", {
      configurable: true,
      get: () => disabled || el.hasAttribute("disabled"),
      set: (value: boolean) => {
        disabled = Boolean(value);
        if (disabled) el.setAttribute("disabled", "");
        else el.removeAttribute("disabled");
      },
    });
    const style: Record<string, unknown> = {};
    setRuntimeProp(style, "setProperty", (name: string, value: string) => {
      style[name] = value;
    });
    setRuntimeProp(style, "removeProperty", (name: string) => {
      delete style[name];
      return "";
    });
    setRuntimeProp(el, "style", style);
    setRuntimeProp(el, "focus", () => {
      activeElement = el;
    });
    setRuntimeProp(el, "blur", () => {
      if (activeElement === el) activeElement = null;
    });
    // Layout and canvas measurement stand-ins, so width-aware truncation can
    // be exercised in this DOM: every element is 100px wide and every
    // measured character is 8px wide.
    setRuntimeProp(el, "clientWidth", 100);
    if (tag === "canvas") {
      setRuntimeProp(el, "getContext", () => ({
        font: "",
        measureText: (value: string) => ({ width: Array.from(value).length * 8 }),
      }));
    }
    return el;
  });
  const head = doc.createElement("head");
  const body = doc.createElement("body");
  doc.documentElement.appendChild(head);
  doc.documentElement.appendChild(body);
  setRuntimeProp(doc, "head", head);
  setRuntimeProp(doc, "body", body);
  Object.defineProperty(doc, "activeElement", {
    configurable: true,
    get: () => activeElement,
  });
  patchEventTarget(doc);
  function HTMLIFrameElement(): void {}
  let nextFrameId = 1;
  const frames = new Map<number, FrameRequestCallback>();
  const raf = (fn: FrameRequestCallback): number => {
    const id = nextFrameId;
    nextFrameId += 1;
    frames.set(id, fn);
    return id;
  };
  const cancelRaf = (id: number): void => {
    frames.delete(id);
  };
  const testWindow = {
    document: doc,
    innerWidth: 1280,
    innerHeight: 800,
    HTMLIFrameElement,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: raf,
    cancelAnimationFrame: cancelRaf,
    getComputedStyle: () => ({
      fontStyle: "normal",
      fontWeight: "400",
      fontSize: "13px",
      fontFamily: "sans-serif",
    }),
  };
  setRuntimeProp(doc, "defaultView", testWindow);
  globals.document = doc;
  globals.window = testWindow;
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  globals.requestAnimationFrame = raf;
  globals.cancelAnimationFrame = cancelRaf;
  return {
    document: doc,
    activeElement: () => activeElement,
    cleanup: () => {
      if (previousWindow === undefined) delete globals.window;
      else globals.window = previousWindow;
      if (previousDocument === undefined) delete globals.document;
      else globals.document = previousDocument;
      if (previousActEnvironment === undefined) delete globals.IS_REACT_ACT_ENVIRONMENT;
      else globals.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
      if (previousRaf === undefined) delete globals.requestAnimationFrame;
      else globals.requestAnimationFrame = previousRaf;
      if (previousCancelRaf === undefined) delete globals.cancelAnimationFrame;
      else globals.cancelAnimationFrame = previousCancelRaf;
    },
  };
}

async function mountSelect(): Promise<{
  dom: ReturnType<typeof installSelectDom>;
  root: Root;
  menu: Element;
  trigger: Element;
}> {
  const dom = installSelectDom();
  const container = dom.document.createElement("div");
  dom.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(
      ChromeSelect,
      { value: "alpha", "aria-label": "Choice", onChange: () => {} },
      createElement("option", { value: "blocked", disabled: true }, "Blocked"),
      createElement(
        "optgroup",
        { label: "Grouped" },
        createElement("option", { value: "alpha" }, "Alpha"),
        createElement("option", { value: "beta" }, "Beta"),
      ),
      createElement("option", { value: "omega" }, "Omega"),
    ));
  });
  const trigger = elementByClass(container, "chrome-select-trigger");
  await click(trigger);
  return {
    dom,
    root,
    menu: elementByClass(dom.document.body, "chrome-select-popover"),
    trigger,
  };
}

function activeValue(activeElement: () => Element | null): string | null {
  return activeElement()?.getAttribute("data-select-value") ?? null;
}

describe("P0-04 chrome control audit details", () => {
  it("delays hover tooltips while keeping keyboard-focus tooltips immediate", () => {
    const css = readFileSync(join(process.cwd(), "src", "renderer", "styles.css"), "utf8");
    expect(css).toMatch(/\.chrome-tooltip-host:hover \.chrome-tooltip\{[^}]*opacity:\s*1[^}]*transition-delay:\s*1\.5s/s);
    expect(css).toMatch(/\.chrome-tooltip-host:focus-within \.chrome-tooltip\{[^}]*opacity:\s*1[^}]*transition-delay:\s*0s/s);
  });

  it("keeps both ends of long popover labels with middle truncation", () => {
    const measure = (value: string): number => Array.from(value).length;
    expect(truncateTextToWidth("abcdefghijklmnop", 9, "test-font", "middle", measure)).toBe("abcd…mnop");
    expect(truncateTextToWidth("short", 9, "test-font", "middle", measure)).toBe("short");

    const html = renderToStaticMarkup(createElement(PopoverItem, { title: "Long row label" }));
    expect(html).toContain("chrome-popover-text-measured");

    const css = readFileSync(join(process.cwd(), "src", "renderer", "styles.css"), "utf8");
    expect(css).toMatch(/\.chrome-popover-text-measured\{[^}]*text-overflow:\s*clip/s);
    expect(css).not.toMatch(/\.chrome-select-option-label\{[^}]*text-overflow:\s*ellipsis/s);
  });

  it("keeps the full label accessible only while truncation is active", async () => {
    const dom = installSelectDom();
    const container = dom.document.createElement("div");
    dom.document.body.appendChild(container);
    const root = createRoot(container);
    try {
      const longLabel = "a quite long label that cannot fit";
      await act(async () => {
        root.render(createElement(TruncatedText, { text: longLabel, mode: "middle", className: "test-truncated" }));
      });
      const outer = elementByClass(container, "test-truncated");
      const hidden = elementsByClass(outer, "text-truncation-a11y");
      expect(hidden).toHaveLength(1);
      expect(hidden[0]?.textContent).toBe(longLabel);
      const visible = descendants(outer).find((el) => el.getAttribute("aria-hidden") === "true");
      expect(visible).toBeTruthy();
      expect(visible?.textContent ?? "").toContain("…");
      expect(visible?.textContent ?? "").not.toBe(longLabel);

      await act(async () => {
        root.render(createElement(TruncatedText, { text: "short", mode: "middle", className: "test-truncated" }));
      });
      const plain = elementByClass(container, "test-truncated");
      expect(plain.textContent).toBe("short");
      expect(descendants(plain)).toHaveLength(0);

      const css = readFileSync(join(process.cwd(), "src", "renderer", "styles.css"), "utf8");
      expect(css).toMatch(/\.text-truncation-a11y\{[^}]*position:\s*absolute[^}]*clip-path:\s*inset\(50%\)/s);
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.cleanup();
    }
  });

  it("middle-truncates popover rows whose title is one element around plain text", async () => {
    const dom = installSelectDom();
    const container = dom.document.createElement("div");
    dom.document.body.appendChild(container);
    const root = createRoot(container);
    try {
      const branchName = "feature/a-very-long-branch-name-that-overflows";
      await act(async () => {
        root.render(createElement(PopoverItem, {
          title: createElement("span", { className: "branch-name" }, branchName),
        }));
      });
      const measured = elementByClass(container, "chrome-popover-text-measured");
      expect((measured.getAttribute("class") ?? "").split(/\s+/)).toContain("branch-name");
      const hidden = elementsByClass(measured, "text-truncation-a11y");
      expect(hidden).toHaveLength(1);
      expect(hidden[0]?.textContent).toBe(branchName);
      const visible = descendants(measured).find((el) => el.getAttribute("aria-hidden") === "true");
      expect(visible?.textContent ?? "").toContain("…");
      expect(visible?.textContent ?? "").not.toBe(branchName);
      const visibleText = visible?.textContent ?? "";
      expect(visibleText.startsWith(branchName.slice(0, 4))).toBe(true);
      expect(visibleText.endsWith(branchName.slice(-4))).toBe(true);
      expect(visibleText.length).toBeLessThan(branchName.length);
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.cleanup();
    }
  });

  it("keeps nested-markup popover titles on the unmeasured fallback", async () => {
    const html = renderToStaticMarkup(createElement(PopoverItem, {
      title: createElement("span", null, "plain ", createElement("b", null, "bold")),
    }));
    expect(html).not.toContain("chrome-popover-text-measured");
    expect(html).toContain("<b>bold</b>");
  });

  it("starts arrows at the first or last enabled option and wraps past disabled rows", async () => {
    const { dom, root, menu, trigger } = await mountSelect();
    try {
      expect(activeValue(dom.activeElement)).toBeNull();

      await keydown(trigger, "ArrowDown");
      expect(activeValue(dom.activeElement)).toBe("alpha");

      await keydown(menu, "ArrowDown");
      expect(activeValue(dom.activeElement)).toBe("beta");

      (dom.activeElement() as HTMLElement | null)?.blur();
      await keydown(trigger, "ArrowUp");
      expect(activeValue(dom.activeElement)).toBe("omega");

      await keydown(menu, "ArrowDown");
      expect(activeValue(dom.activeElement)).toBe("alpha");

      await keydown(menu, "ArrowUp");
      expect(activeValue(dom.activeElement)).toBe("omega");
    } finally {
      await act(async () => {
        root.unmount();
      });
      dom.cleanup();
    }
  });
});
