// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-06.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-45 component/unit coverage: cross-reply selections stay document-valid
// but are not owned by one reply's menu; streaming rows expose no copy
// affordance; pointer hit-testing resolves hand/text/arrow intentionally.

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
import { LanguageContext } from "../src/renderer/locale";
import {
  cursorKindAtPoint,
  messageBody,
  ownedMessageSelectionText,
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
    if (s.startsWith(".")) return this.classes.has(s.slice(1));
    const taggedClass = /^([a-z][a-z0-9]*)\.([a-z0-9-]+)$/i.exec(s);
    if (taggedClass) return tag === taggedClass[1]!.toLowerCase() && this.classes.has(taggedClass[2]!);
    return tag === s;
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

function cursorDocument(
  target: FakeElement,
  caretNode: FakeText | null,
  caretOffset: number,
  glyphRect: DOMRect,
): Document {
  return {
    elementFromPoint: () => target,
    caretRangeFromPoint: () =>
      caretNode
        ? { startContainer: caretNode, startOffset: caretOffset }
        : null,
    createRange: () => ({
      setStart: () => {},
      setEnd: () => {},
      getClientRects: () => [glyphRect],
      detach: () => {},
    }),
  } as unknown as Document;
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

  it("finds only the direct message body as the owned content container", () => {
    const { article, body } = messageFixture();
    expect(messageBody(article as unknown as Element)).toBe(body as unknown as Element);
  });
});

describe("P2-45 cursor hit-testing", () => {
  it("resolves text over a settled reply glyph", () => {
    const { p, text } = messageFixture();
    const doc = cursorDocument(p, text, 1, rect(0, 0, 8, 12));
    expect(cursorKindAtPoint(doc, 4, 6)).toBe("text");
  });

  it("resolves arrow over whitespace even when the caret lands there", () => {
    const { p, text } = messageFixture();
    text.nodeValue = "hello ";
    const doc = cursorDocument(p, text, 6, rect(0, 0, 8, 12));
    expect(cursorKindAtPoint(doc, 4, 6)).toBe("default");
  });

  it("resolves arrow beside the glyph rather than anywhere in the line box", () => {
    const { p, text } = messageFixture();
    const doc = cursorDocument(p, text, 1, rect(0, 0, 3, 12));
    expect(cursorKindAtPoint(doc, 8, 6)).toBe("default");
  });

  it("resolves arrow over streaming prose", () => {
    const { p, text } = messageFixture("streaming");
    const doc = cursorDocument(p, text, 1, rect(0, 0, 8, 12));
    expect(cursorKindAtPoint(doc, 4, 6)).toBe("default");
  });

  it("resolves hand over a link inside a settled reply", () => {
    const { article, body } = messageFixture();
    const a = new FakeElement("a");
    a.setAttribute("href", "https://example.com");
    const linkText = new FakeText("link");
    body.appendChild(a);
    a.appendChild(linkText);
    const doc = cursorDocument(a, linkText, 1, rect(0, 0, 8, 12));
    void article;
    expect(cursorKindAtPoint(doc, 4, 6)).toBe("link");
  });

  it("resolves arrow over buttons and non-message chrome", () => {
    const { body, text } = messageFixture();
    const button = new FakeElement("button");
    body.appendChild(button);
    const doc = cursorDocument(button, text, 1, rect(0, 0, 8, 12));
    expect(cursorKindAtPoint(doc, 4, 6)).toBe("default");

    const panel = new FakeElement("div", ["helper-panel"]);
    const outsideDoc = cursorDocument(panel, text, 1, rect(0, 0, 8, 12));
    expect(cursorKindAtPoint(outsideDoc, 4, 6)).toBe("default");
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

describe("P2-45 streaming copy affordance component state", () => {
  it("omits the whole-message copy button while a reply streams", () => {
    const html = renderChat(makeThread("stream-chat", "streaming"));
    expect(html).toContain("msg assistant streaming");
    expect(html).not.toContain("msg-copy");
  });

  it("restores the whole-message copy button once the reply is settled", () => {
    const html = renderChat(makeThread("done-chat", "done"));
    expect(html).toContain("msg assistant done");
    expect(html).toContain("msg-copy");
  });
});
