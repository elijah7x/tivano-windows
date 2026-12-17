// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-17.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-45 component/unit coverage: cross-reply selections stay document-valid
// but are not owned by one reply's menu; streaming rows expose no copy
// affordance; pointer hit-testing resolves hand/text/arrow intentionally.

import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

// Stub window/document for SSR renders of ChatView.
if (typeof (globalThis as { window?: unknown }).window === "undefined") {
  (globalThis as { window?: unknown }).window = {
    innerWidth: 1280,
    innerHeight: 800,
    tivano: {
      platform: "win32",
      invoke: () => Promise.resolve({ editors: [] }),
      onEvent: () => () => {},
    },
    matchMedia: () => ({ matches: true }),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}
if (typeof (globalThis as { document?: unknown }).document === "undefined") {
  (globalThis as { document?: unknown }).document = {
    documentElement: { dataset: {} },
    hasFocus: () => true,
    visibilityState: "visible",
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}

import { ChatView } from "../src/renderer/components/ChatView";
import { HelperPanel } from "../src/renderer/components/HelperPanel";
import { LanguageContext } from "../src/renderer/locale";
import {
  clearSelectionTouchingStreaming,
  cursorKindAtPoint,
  isStreamingMessageCopyControl,
  messageBody,
  ownedMessageSelectionText,
  watchStreamingSelection,
  watchTextCursorHygiene,
} from "../src/renderer/textSelection";
import type { ChatThread, Project, Settings } from "../src/shared/types";

class FakeText {
  readonly nodeType = 3;
  parentElement: FakeElement | null = null;
  constructor(public nodeValue: string) {}
}

class FakeElement {
  readonly nodeType = 1;
  readonly children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  private readonly classes: Set<string>;
  private readonly attrs = new Map<string, string>();

  constructor(
    readonly tagName: string,
    classes: readonly string[] = [],
  ) {
    this.classes = new Set(classes);
    this.tagName = tagName.toUpperCase();
  }

  get classList() {
    return { contains: (name: string) => this.classes.has(name) };
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  appendChild<T extends FakeElement | FakeText>(child: T): T {
    if (child instanceof FakeElement) this.children.push(child);
    child.parentElement = this;
    return child;
  }

  matches(selector: string): boolean {
    const s = selector.trim();
    const tag = this.tagName.toLowerCase();
    if (s === "article.msg") return tag === "article" && this.classes.has("msg");
    if (s === "a[href]") return tag === "a" && this.attrs.has("href");
    if (s === "[contenteditable='true']") return this.attrs.get("contenteditable") === "true";
    if (s.startsWith(".")) return s.slice(1).split(".").every((name) => this.classes.has(name));
    const taggedClass = /^([a-z][a-z0-9]*)\.([a-z0-9-]+(?:\.[a-z0-9-]+)*)$/i.exec(s);
    if (taggedClass) {
      return (
        tag === taggedClass[1]!.toLowerCase() &&
        taggedClass[2]!.split(".").every((name) => this.classes.has(name))
      );
    }
    return tag === s;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (el: FakeElement): void => {
      for (const child of el.children) {
        if (child.matches(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  closest(selector: string): FakeElement | null {
    const selectors = selector.split(",").map((s) => s.trim());
    let cur: FakeElement | null = this;
    while (cur) {
      if (selectors.some((s) => cur!.matches(s))) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  contains(node: unknown): boolean {
    let cur: FakeElement | FakeText | null = node as FakeElement | FakeText | null;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }
}

function messageFixture(status = "done") {
  const article = new FakeElement("article", ["msg", "assistant", status]);
  const body = new FakeElement("div", ["msg-body"]);
  const p = new FakeElement("p");
  const text = new FakeText("hello world");
  article.appendChild(body);
  body.appendChild(p);
  p.appendChild(text);
  return { article, body, p, text };
}

function rect(left: number, top: number, right: number, bottom: number): DOMRect {
  return {
    x: left,
    y: top,
    width: right - left,
    height: bottom - top,
    left,
    top,
    right,
    bottom,
    toJSON: () => ({}),
  } as DOMRect;
}

class FakeRange {
  private startNode: FakeText | null = null;
  private endNode: FakeText | null = null;
  private startOffset = 0;
  private endOffset = 0;

  setStart(node: FakeText, offset: number): void {
    this.startNode = node;
    this.startOffset = offset;
  }

  setEnd(node: FakeText, offset: number): void {
    this.endNode = node;
    this.endOffset = offset;
  }

  getClientRects(): DOMRect[] {
    if (!this.startNode || this.startNode !== this.endNode) return [];
    return [rect(this.startOffset * 5, 0, this.endOffset * 5, 12)];
  }

  detach(): void {}
}

function cursorDocument(
  target: FakeElement,
  caretNode: FakeText | null,
  caretOffset: number,
): Document {
  return {
    elementFromPoint: () => target,
    caretRangeFromPoint: () =>
      caretNode
        ? { startContainer: caretNode, startOffset: caretOffset }
        : null,
    createRange: () => new FakeRange(),
  } as unknown as Document;
}

type FakeEventHandler = (event: unknown) => void;

class FakeEventTarget {
  private readonly listeners = new Map<string, FakeEventHandler[]>();

  addEventListener(type: string, listener: FakeEventHandler): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, listener: FakeEventHandler): void {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((fn) => fn !== listener));
  }

  dispatch(type: string, event: unknown): void {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }

  listenerCount(type: string): number {
    return (this.listeners.get(type) ?? []).length;
  }
}

class FakeMutationObserver {
  static instances: FakeMutationObserver[] = [];
  observedTarget: unknown = null;
  private disconnected = false;

  constructor(private readonly callback: () => void) {
    FakeMutationObserver.instances.push(this);
  }

  observe(target: unknown): void {
    this.observedTarget = target;
  }

  disconnect(): void {
    this.disconnected = true;
  }

  trigger(): void {
    if (!this.disconnected) this.callback();
  }
}

class FakeWindow extends FakeEventTarget {
  readonly MutationObserver = FakeMutationObserver;
  selection: unknown = null;
  private nextFrame = 1;
  private readonly frames = new Map<number, () => void>();

  requestAnimationFrame(callback: () => void): number {
    const id = this.nextFrame++;
    this.frames.set(id, callback);
    return id;
  }

  cancelAnimationFrame(id: number): void {
    this.frames.delete(id);
  }

  getSelection(): unknown {
    return this.selection;
  }

  runNextFrame(): void {
    const next = this.frames.entries().next().value as [number, () => void] | undefined;
    if (!next) return;
    this.frames.delete(next[0]);
    next[1]();
  }
}

class FakeDocument extends FakeEventTarget {
  readonly documentElement = new FakeEventTarget();
  readonly body = new FakeElement("body");
  readonly defaultView = new FakeWindow();

  constructor(
    public target: FakeElement,
    public caretNode: FakeText | null,
    public caretOffset: number,
  ) {
    super();
  }

  elementFromPoint(): FakeElement {
    return this.target;
  }

  caretRangeFromPoint(): { startContainer: FakeText; startOffset: number } | null {
    return this.caretNode ? { startContainer: this.caretNode, startOffset: this.caretOffset } : null;
  }

  createRange(): FakeRange {
    return new FakeRange();
  }
}

class FakeWatcherRoot extends FakeEventTarget {
  readonly style = { cursor: "" };
  readonly parentElement: FakeElement | null = null;
  private readonly childNodes: Array<FakeElement | FakeText> = [];
  constructor(readonly ownerDocument: FakeDocument) {
    super();
  }

  matches(): boolean {
    return false;
  }

  appendChild<T extends FakeElement | FakeText>(child: T): T {
    this.childNodes.push(child);
    child.parentElement = this as unknown as FakeElement;
    return child;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (node: FakeElement | FakeText): void => {
      if (!(node instanceof FakeElement)) return;
      if (node.matches(selector)) out.push(node);
      for (const child of node.children) walk(child);
    };
    for (const child of this.childNodes) walk(child);
    return out;
  }

  contains(node: unknown): boolean {
    let cur: FakeElement | FakeText | null = node as FakeElement | FakeText | null;
    while (cur) {
      if ((cur as unknown) === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }
}

function watcherFixture() {
  FakeMutationObserver.instances = [];
  const message = messageFixture();
  const doc = new FakeDocument(message.p, message.text, 1);
  const root = new FakeWatcherRoot(doc);
  root.appendChild(message.article);
  return { doc, message, root, win: doc.defaultView };
}

function pointerEvent(
  x: number,
  y: number,
  target: unknown = null,
  relatedTarget: unknown = null,
): PointerEvent {
  return { clientX: x, clientY: y, target, relatedTarget } as PointerEvent;
}

describe("P2-45 message selection ownership", () => {
  it("accepts a selection whose endpoints are inside the same reply body", () => {
    const { article, text } = messageFixture();
    const sel = {
      isCollapsed: false,
      anchorNode: text as unknown as Node,
      focusNode: text as unknown as Node,
      toString: () => "hello",
    };
    expect(ownedMessageSelectionText(sel, article as unknown as Element)).toBe("hello");
  });

  it("rejects a valid cross-reply selection as unowned instead of borrowing words", () => {
    const first = messageFixture();
    const second = messageFixture();
    const sel = {
      isCollapsed: false,
      anchorNode: first.text as unknown as Node,
      focusNode: second.text as unknown as Node,
      toString: () => "hello world goodbye",
    };
    expect(ownedMessageSelectionText(sel, first.article as unknown as Element)).toBeNull();
    expect(ownedMessageSelectionText(sel, second.article as unknown as Element)).toBeNull();
  });

  it("rejects selections anchored in copy/code chrome rather than reply prose", () => {
    const { article, body, text } = messageFixture();
    const head = new FakeElement("div", ["md-pre-head"]);
    const headText = new FakeText("ts");
    body.appendChild(head);
    head.appendChild(headText);
    const sel = {
      isCollapsed: false,
      anchorNode: headText as unknown as Node,
      focusNode: text as unknown as Node,
      toString: () => "ts hello",
    };
    expect(ownedMessageSelectionText(sel, article as unknown as Element)).toBeNull();
  });

  it("finds the direct message body as the owned content container", () => {
    const { article, body } = messageFixture();
    expect(messageBody(article as unknown as Element)).toBe(body as unknown as Element);
  });

  it("owns a selection inside the measured plain-user bubble body", () => {
    const article = new FakeElement("article", ["msg", "user", "done", "plain-user"]);
    const stack = new FakeElement("div", ["user-message-stack"]);
    const bubble = new FakeElement("div", ["user-bubble"]);
    const body = new FakeElement("div", ["msg-body", "user-bubble-body"]);
    const text = new FakeText("plain prompt");
    article.appendChild(stack);
    stack.appendChild(bubble);
    bubble.appendChild(body);
    body.appendChild(text);

    expect(messageBody(article as unknown as Element)).toBe(body as unknown as Element);
    const sel = {
      isCollapsed: false,
      anchorNode: text as unknown as Node,
      focusNode: text as unknown as Node,
      toString: () => "plain",
    };
    expect(ownedMessageSelectionText(sel, article as unknown as Element)).toBe("plain");
  });
});

describe("P2-45 streaming selection and copy guards", () => {
  it("clears a selection whose endpoint is inside a streaming row", () => {
    const timeline = new FakeElement("div", ["timeline"]);
    const streaming = messageFixture("streaming");
    timeline.appendChild(streaming.article);
    let removals = 0;
    const sel = {
      isCollapsed: false,
      anchorNode: streaming.text as unknown as Node,
      focusNode: streaming.text as unknown as Node,
      removeAllRanges: () => {
        removals++;
      },
    };
    expect(clearSelectionTouchingStreaming(timeline as unknown as Element, sel)).toBe(true);
    expect(removals).toBe(1);
  });

  it("clears a range that crosses streaming prose even when both endpoints are outside it", () => {
    const timeline = new FakeElement("div", ["timeline"]);
    const streaming = messageFixture("streaming");
    timeline.appendChild(streaming.article);
    const outsideAnchor = new FakeText("before");
    const outsideFocus = new FakeText("after");
    let removals = 0;
    const sel = {
      isCollapsed: false,
      anchorNode: outsideAnchor as unknown as Node,
      focusNode: outsideFocus as unknown as Node,
      rangeCount: 1,
      getRangeAt: () =>
        ({ intersectsNode: (node: Node) => (node as unknown) === streaming.article }) as unknown as Range,
      removeAllRanges: () => {
        removals++;
      },
    };
    expect(clearSelectionTouchingStreaming(timeline as unknown as Element, sel)).toBe(true);
    expect(removals).toBe(1);
  });

  it("keeps a settled-reply selection that does not touch streaming prose", () => {
    const timeline = new FakeElement("div", ["timeline"]);
    const streaming = messageFixture("streaming");
    const settled = messageFixture("done");
    timeline.appendChild(streaming.article);
    timeline.appendChild(settled.article);
    let removals = 0;
    const sel = {
      isCollapsed: false,
      anchorNode: settled.text as unknown as Node,
      focusNode: settled.text as unknown as Node,
      removeAllRanges: () => {
        removals++;
      },
    };
    expect(clearSelectionTouchingStreaming(timeline as unknown as Element, sel)).toBe(false);
    expect(removals).toBe(0);
  });

  it("clears selections created after streaming already started on selection changes and mutations", () => {
    FakeMutationObserver.instances = [];
    const streaming = messageFixture("streaming");
    const doc = new FakeDocument(streaming.p, streaming.text, 1);
    const root = new FakeWatcherRoot(doc);
    root.appendChild(streaming.article);
    const win = doc.defaultView;
    let removals = 0;
    const makeSelection = () => {
      const sel = {
        isCollapsed: false,
        anchorNode: streaming.text as unknown as Node,
        focusNode: streaming.text as unknown as Node,
        removeAllRanges: () => {
          removals++;
          sel.isCollapsed = true;
        },
      };
      return sel;
    };
    win.selection = null;
    const stop = watchStreamingSelection(root as unknown as HTMLElement);
    win.runNextFrame();
    expect(removals).toBe(0);

    win.selection = makeSelection();
    doc.dispatch("selectionchange", {});
    win.runNextFrame();
    expect(removals).toBe(1);

    win.selection = makeSelection();
    FakeMutationObserver.instances[0]?.trigger();
    win.runNextFrame();
    expect(removals).toBe(2);

    stop();
    expect(doc.listenerCount("selectionchange")).toBe(0);
  });

  it("blocks code-copy controls inside any streaming message row", () => {
    const streaming = messageFixture("streaming");
    const settled = messageFixture("done");
    const streamingButton = new FakeElement("button", ["md-copy"]);
    const settledButton = new FakeElement("button", ["md-copy"]);
    streaming.body.appendChild(streamingButton);
    settled.body.appendChild(settledButton);
    expect(isStreamingMessageCopyControl(streamingButton as unknown as Element)).toBe(true);
    expect(isStreamingMessageCopyControl(settledButton as unknown as Element)).toBe(false);
  });
});

describe("P2-45 cursor hit-testing", () => {
  it("resolves text over a settled reply glyph", () => {
    const { p, text } = messageFixture();
    const doc = cursorDocument(p, text, 1);
    expect(cursorKindAtPoint(doc, 4, 6)).toBe("text");
  });

  it("keeps the text cursor across an inter-word space", () => {
    const { p, text } = messageFixture();
    const doc = cursorDocument(p, text, 6);
    expect(cursorKindAtPoint(doc, 27, 6)).toBe("text");
  });

  it("resolves arrow over trailing whitespace even when the caret lands there", () => {
    const { p, text } = messageFixture();
    text.nodeValue = "hello ";
    const doc = cursorDocument(p, text, 6);
    expect(cursorKindAtPoint(doc, 27, 6)).toBe("default");
  });

  it("resolves arrow over leading whitespace before the first word", () => {
    const { p, text } = messageFixture();
    text.nodeValue = "  hello";
    const doc = cursorDocument(p, text, 1);
    expect(cursorKindAtPoint(doc, 4, 6)).toBe("default");
    expect(cursorKindAtPoint(doc, 12, 6)).toBe("text");
  });

  it("resolves arrow beside the glyph rather than anywhere in the line box", () => {
    const { p, text } = messageFixture();
    text.nodeValue = "hi";
    const doc = cursorDocument(p, text, 1);
    expect(cursorKindAtPoint(doc, 12, 6)).toBe("default");
  });

  it("resolves arrow over streaming prose", () => {
    const { p, text } = messageFixture("streaming");
    const doc = cursorDocument(p, text, 1);
    expect(cursorKindAtPoint(doc, 4, 6)).toBe("default");
  });

  it("resolves hand over a link inside a settled reply", () => {
    const { article, body } = messageFixture();
    const a = new FakeElement("a");
    a.setAttribute("href", "https://example.com");
    const linkText = new FakeText("link");
    body.appendChild(a);
    a.appendChild(linkText);
    const doc = cursorDocument(a, linkText, 1);
    void article;
    expect(cursorKindAtPoint(doc, 4, 6)).toBe("link");
  });

  it("resolves arrow over buttons and non-message chrome", () => {
    const { body, text } = messageFixture();
    const button = new FakeElement("button");
    body.appendChild(button);
    const doc = cursorDocument(button, text, 1);
    expect(cursorKindAtPoint(doc, 4, 6)).toBe("default");

    const panel = new FakeElement("div", ["helper-panel"]);
    const outsideDoc = cursorDocument(panel, text, 1);
    expect(cursorKindAtPoint(outsideDoc, 4, 6)).toBe("default");
  });

  it("resolves arrow over popover chrome and embedded cards, but text over opened report prose", () => {
    for (const className of [
      "hydra-brief-pill",
      "hydra-report-pill",
      "hb-pop-head",
      "hr-pop-head",
      "hr-card-head",
      "hr-intro",
      "hr-landing",
      "hr-flags",
      "md-delegation",
      "hydra-delegation",
      "quote-chip",
      "ckpt-card",
    ]) {
      const { body } = messageFixture();
      const card = new FakeElement("div", [className]);
      const cardText = new FakeText("synthetic card");
      body.appendChild(card);
      card.appendChild(cardText);
      const doc = cursorDocument(card, cardText, 1);
      expect(cursorKindAtPoint(doc, 4, 6)).toBe("default");
    }

    for (const className of ["hb-pop-body", "hr-body"]) {
      const { body } = messageFixture();
      const prose = new FakeElement("div", [className]);
      const reportText = new FakeText("synthetic report");
      body.appendChild(prose);
      prose.appendChild(reportText);
      const doc = cursorDocument(prose, reportText, 1);
      expect(cursorKindAtPoint(doc, 4, 6)).toBe("text");
    }
  });

  it("resolves text over settled plan and system prose inside msg-body", () => {
    for (const roleClass of ["plan-block", "system"]) {
      const article = new FakeElement("article", ["msg", roleClass, "done"]);
      const body = new FakeElement("div", ["msg-body"]);
      const p = new FakeElement("p");
      const text = new FakeText("settled synthetic prose");
      article.appendChild(body);
      body.appendChild(p);
      p.appendChild(text);
      const doc = cursorDocument(p, text, 1);
      expect(cursorKindAtPoint(doc, 4, 6)).toBe("text");
    }
  });
});

describe("P2-45 live cursor hygiene watcher", () => {
  it("starts at arrow, hit-tests pointer movement, and ignores descendant pointerleave events", () => {
    const { doc, message, root, win } = watcherFixture();
    const stop = watchTextCursorHygiene(root as unknown as HTMLElement);
    expect(root.style.cursor).toBe("default");

    doc.dispatch("pointermove", pointerEvent(4, 6));
    win.runNextFrame();
    expect(root.style.cursor).toBe("text");
    expect(FakeMutationObserver.instances[0]?.observedTarget).toBe(doc.body);

    doc.documentElement.dispatch(
      "pointerleave",
      pointerEvent(4, 6, message.p, message.body),
    );
    expect(root.style.cursor).toBe("text");

    doc.documentElement.dispatch(
      "pointerleave",
      pointerEvent(4, 6, doc.documentElement, null),
    );
    expect(root.style.cursor).toBe("default");

    stop();
    expect(root.style.cursor).toBe("");
    expect(doc.listenerCount("pointermove")).toBe(0);
  });

  it("recomputes after mutations and scrolling, then resets on context menus and blur", () => {
    const { doc, message, root, win } = watcherFixture();
    const stop = watchTextCursorHygiene(root as unknown as HTMLElement);
    const outside = new FakeElement("div", ["helper-panel"]);

    doc.dispatch("pointermove", pointerEvent(4, 6));
    win.runNextFrame();
    expect(root.style.cursor).toBe("text");

    doc.target = outside;
    FakeMutationObserver.instances[0]?.trigger();
    win.runNextFrame();
    expect(root.style.cursor).toBe("default");

    doc.target = message.p;
    doc.dispatch("pointermove", pointerEvent(4, 6));
    win.runNextFrame();
    expect(root.style.cursor).toBe("text");
    doc.target = outside;
    root.dispatch("scroll", {});
    win.runNextFrame();
    expect(root.style.cursor).toBe("default");

    doc.target = message.p;
    doc.dispatch("pointermove", pointerEvent(4, 6));
    win.runNextFrame();
    expect(root.style.cursor).toBe("text");
    root.dispatch("contextmenu", {});
    expect(root.style.cursor).toBe("default");

    doc.dispatch("pointermove", pointerEvent(4, 6));
    win.runNextFrame();
    expect(root.style.cursor).toBe("text");
    win.dispatch("blur", {});
    expect(root.style.cursor).toBe("default");

    stop();
  });

  it("scopes concurrent main and helper watchers to their own timeline roots", () => {
    FakeMutationObserver.instances = [];
    const mainMessage = messageFixture();
    const helperMessage = messageFixture();
    const doc = new FakeDocument(helperMessage.p, helperMessage.text, 1);
    const mainRoot = new FakeWatcherRoot(doc);
    const helperRoot = new FakeWatcherRoot(doc);
    mainRoot.appendChild(mainMessage.article);
    helperRoot.appendChild(helperMessage.article);
    const stopMain = watchTextCursorHygiene(mainRoot as unknown as HTMLElement);
    const stopHelper = watchTextCursorHygiene(helperRoot as unknown as HTMLElement);

    doc.dispatch("pointermove", pointerEvent(4, 6));
    doc.defaultView.runNextFrame();
    doc.defaultView.runNextFrame();

    expect(mainRoot.style.cursor).toBe("default");
    expect(helperRoot.style.cursor).toBe("text");

    stopMain();
    stopHelper();
  });
});

function makeThread(id: string, status: "streaming" | "done"): ChatThread {
  return {
    id,
    projectId: "proj-1",
    title: "Selection chat",
    createdAt: 1,
    updatedAt: 1,
    messages: [
      {
        id: `${id}-m1`,
        role: "assistant",
        content: "settled **synthetic** reply",
        status,
        ts: 1,
      },
    ],
    turn: null,
    sessionGrants: [],
  } as ChatThread;
}

function makePlanThread(id: string, status: "streaming" | "done"): ChatThread {
  return {
    id,
    projectId: "proj-1",
    title: "Selection chat",
    createdAt: 1,
    updatedAt: 1,
    messages: [
      {
        id: `${id}-plan`,
        role: "system",
        kind: "plan",
        content: "streaming **synthetic** plan",
        status,
        ts: 1,
      },
    ],
    turn: null,
    sessionGrants: [],
  } as ChatThread;
}

const sampleProject: Project = {
  id: "proj-1",
  name: "Demo",
  createdAt: 1,
  expanded: true,
  scripts: [],
};

function renderChat(thread: ChatThread): string {
  const settings = { theme: "breeze", language: "en", alwaysAllow: [] } as Settings;
  return renderToStaticMarkup(
    createElement(
      LanguageContext.Provider,
      { value: "en" },
      createElement(ChatView, {
        thread,
        threads: [thread],
        project: sampleProject,
        projects: [sampleProject],
        directory: "C:/synthetic",
        providerLabel: "Mock",
        mode: "mock",
        dock: null,
        onToggleDock: () => {},
        settings,
      }),
    ),
  );
}

function makeMultiReplyThread(id: string): ChatThread {
  return {
    id,
    projectId: "proj-1",
    title: "Selection chat",
    createdAt: 1,
    updatedAt: 1,
    messages: [
      {
        id: `${id}-u1`,
        role: "user",
        content: "synthetic prompt",
        status: "done",
        ts: 1,
        turnId: "turn-1",
      },
      {
        id: `${id}-a1`,
        role: "assistant",
        content: "first synthetic reply",
        status: "done",
        ts: 2,
        turnId: "turn-1",
      },
      {
        id: `${id}-a2`,
        role: "assistant",
        content: "second synthetic reply",
        status: "done",
        ts: 3,
        turnId: "turn-1",
      },
    ],
    turn: null,
    sessionGrants: [],
  } as ChatThread;
}

function renderHelper(thread: ChatThread): string {
  return renderToStaticMarkup(
    createElement(
      LanguageContext.Provider,
      { value: "en" },
      createElement(HelperPanel, {
        thread,
        parentTitle: "Parent chat",
        readOnly: false,
        onDock: () => {},
        onClose: () => {},
      }),
    ),
  );
}

describe("P2-45 message copy component state", () => {
  it("keeps whole-message copy off the streaming row chrome", () => {
    const html = renderChat(makeThread("stream-chat", "streaming"));
    expect(html).toContain("msg assistant streaming");
    expect(html).not.toContain("msg-copy");
  });

  it("keeps whole-message copy in the context menu once the reply is settled", () => {
    const html = renderChat(makeThread("done-chat", "done"));
    expect(html).toContain("msg assistant done");
    expect(html).not.toContain("msg-copy");
  });

  it("renders multi-reply ChatView turns as separate owned message bodies", () => {
    const html = renderChat(makeMultiReplyThread("multi-chat"));
    expect((html.match(/<article[^>]*class="msg assistant done"/g) ?? []).length).toBe(2);
    expect((html.match(/class="[^"]*\bmsg-body\b/g) ?? []).length).toBeGreaterThanOrEqual(3);
  });

  it("renders the plain prompt in the measured bubble structure owned by messageBody", () => {
    const html = renderChat(makeMultiReplyThread("plain-user-structure"));
    expect(html).toMatch(/<article[^>]*class="msg user done plain-user"/);
    expect(html).toContain('class="user-message-stack"');
    expect(html).toContain('class="user-bubble"');
    expect(html).toContain('class="msg-body user-bubble-body"');
  });

  it("renders HelperPanel replies with the same article and msg-body selection contract", () => {
    const html = renderHelper(makeThread("helper-stream", "streaming"));
    expect(html).toMatch(/<article[^>]*class="msg assistant streaming"/);
    expect(html).toContain('class="msg-body"');
    expect(html).toContain('class="md"');
  });

  it("wraps HelperPanel system prose in the same selectable msg-body boundary", () => {
    const thread = makeThread("helper-system", "done");
    thread.messages = [{
      id: "helper-system-m1",
      role: "system",
      content: "synthetic system note",
      status: "done",
      ts: 1,
    }];
    const html = renderHelper(thread);
    expect(html).toMatch(/<article[^>]*class="msg system done"/);
    expect(html).toContain('class="msg-body"');
  });

  it("places streaming plan markdown inside the shared msg-body selection boundary", () => {
    const html = renderChat(makePlanThread("plan-stream", "streaming"));
    expect(html).toMatch(/<details[^>]*class="msg plan-block streaming"/);
    expect(html).toContain('class="msg-body plan-body"');
  });
});

describe("P2-45 production cursor and streaming rules", () => {
  it("gives chrome and controls an explicit arrow while editable text and links keep their native cursors", () => {
    const css = readFileSync("src/renderer/styles.css", "utf8");
    expect(css).toMatch(/body\s*\{[^}]*cursor:\s*default/s);
    expect(css).toMatch(/button\s*\{[^}]*cursor:\s*default/s);
    expect(css).toMatch(/input,\s*\n?textarea\s*\{[^}]*cursor:\s*default/s);
    expect(css).toMatch(/textarea,\s*\n?input:not\(\[type\]\),[\s\S]*?input\[type="week"\]\s*\{[^}]*cursor:\s*text/s);
    expect(css).not.toMatch(/input,\s*\n?textarea\s*\{[^}]*cursor:\s*text/s);
    expect(css).toMatch(/\[contenteditable="true"\]\s*\{[^}]*cursor:\s*text/s);
    expect(css).toMatch(/a\[href\]\s*\{[^}]*cursor:\s*pointer/s);
    const controlCursorBlock = css.match(/button,[\s\S]*?\[role="radio"\]\s*\{[^}]*cursor:\s*default !important;\s*\}/)?.[0] ?? "";
    expect(controlCursorBlock).not.toBe("");
    expect(controlCursorBlock).toContain("label");
    expect(controlCursorBlock).not.toContain('input:not([type])');
  });

  it("makes streaming bodies and embedded chrome non-selectable without hiding opened report prose", () => {
    const css = readFileSync("src/renderer/styles.css", "utf8");
    expect(css).toMatch(/\.msg\.streaming \.msg-body\s*\{[^}]*user-select:\s*none/s);
    expect(css).toMatch(/\.ckpt-card,\s*\n\.ckpt-card \*\s*\{[^}]*user-select:\s*none/s);
    expect(css).toMatch(/\.msg\.streaming \.md-copy\s*\{[^}]*visibility:\s*hidden/s);
    const chromeBlock = css.match(/\.turn-worked-row,[\s\S]*?user-select:\s*none;\s*\}/)?.[0] ?? "";
    for (const selector of [
      ".msg .hydra-brief-pill",
      ".msg .hydra-report-pill",
      ".msg .hb-pop-head",
      ".msg .hr-pop-head",
      ".msg .hr-card-head",
      ".msg .hr-intro",
      ".msg .hr-landing",
      ".msg .hr-flags",
      ".msg .md-delegation",
      ".msg .hydra-delegation",
      ".msg .quote-chip",
    ]) {
      expect(chromeBlock).toContain(selector);
    }
    expect(chromeBlock).not.toContain(".msg .hydra-brief *");
    expect(chromeBlock).not.toContain(".msg .hydra-report *");
    expect(css).toMatch(/\.msg \.hb-pop-body,[\s\S]*?\.msg \.hydra-report-pop \.hr-body\s*\{[^}]*user-select:\s*text/s);
    expect(css).toMatch(/\.msg\.streaming \.hb-pop-body,[\s\S]*?\.msg\.streaming \.hydra-report-pop \.hr-body\s*\{[^}]*user-select:\s*none/s);
  });

  it("keeps non-markdown copy buttons visible and copying their explicit text", () => {
    const css = readFileSync("src/renderer/styles.css", "utf8");
    const copyBlock = css.match(/^\.md-copy\s*\{[^}]*\}/ms)?.[0] ?? "";
    expect(copyBlock).toContain("opacity: 1");
    expect(css).toMatch(/\.md-preblock \.md-copy\s*\{[^}]*opacity:\s*0/s);
    expect(css).toMatch(/\.md-preblock:hover \.md-copy,[\s\S]*?opacity:\s*1/s);

    const app = readFileSync("src/renderer/app.tsx", "utf8");
    const brief = readFileSync("src/renderer/components/HydraBriefPill.tsx", "utf8");
    expect(app).toContain('btn.getAttribute("data-copy-text")');
    expect(brief).toContain("data-copy-text={props.content}");
    expect(brief).toContain('className="md-copy-svg"');
    expect(brief).not.toContain(">{t(\"Copy\")}</button>");
  });

  it("wires the shared streaming copy guard and live timeline watchers into production components", () => {
    const app = readFileSync("src/renderer/app.tsx", "utf8");
    const chat = readFileSync("src/renderer/components/ChatView.tsx", "utf8");
    const helper = readFileSync("src/renderer/components/HelperPanel.tsx", "utf8");
    const selection = readFileSync("src/renderer/textSelection.ts", "utf8");
    expect(app).toContain("isStreamingMessageCopyControl(btn)");
    expect(chat).toContain("watchStreamingSelection(el)");
    expect(chat).toContain('if (m.status === "streaming") return;');
    expect(helper).toContain("watchTextCursorHygiene(el)");
    expect(helper).toContain("watchStreamingSelection(el)");
    expect(selection).toContain("cursorKindAtPoint(doc, lastX, lastY, root)");
  });
});
