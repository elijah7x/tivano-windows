// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-11-29.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-69 unit & component regressions: blank-reply audit, paint healing,
// bounded retry gating, cache invalidation, overlapping repaint coalescing,
// and terminal reply rendering after sub-agent dispatch and Worked-for folds.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultSettings } from "../src/main/store";
import { clientStore } from "../src/renderer/client";
import { ChatView } from "../src/renderer/components/ChatView";
import { LanguageContext } from "../src/renderer/locale";
import { invalidateMarkdownCache, renderMarkdown } from "../src/renderer/markdown";
import { auditAndHealTimeline, auditReplyElement, parseCssAlpha } from "../src/renderer/replyPaintHeal";
import { repaintNextFrame } from "../src/renderer/selectionRepaint";
import type { AppInfo, ChatThread, LanguageId, Settings, Snapshot } from "../src/shared/types";

interface RectBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

interface MockStyle {
  display: string;
  visibility: string;
  opacity: string;
  color: string;
  overflowY: string;
  transform: string;
}

function makeMockNode(opts: {
  dataset?: Record<string, string>;
  rect?: RectBox;
  clientWidth?: number;
  clientHeight?: number;
  scrollHeight?: number;
  textContent?: string;
  style?: Partial<MockStyle> | undefined;
  selectors?: Record<string, unknown>;
  contentNodes?: MockNode[];
  parentElement?: MockNode | null;
}) {
  const writes: string[] = [];
  const style: MockStyle = {
    display: "block",
    visibility: "visible",
    opacity: "1",
    color: "rgb(230, 230, 230)",
    overflowY: "visible",
    transform: "",
    ...opts.style,
  };
  const styleProxy = new Proxy(style, {
    set(target, prop, value) {
      if (prop === "transform") writes.push(String(value));
      (target as unknown as Record<string | symbol, unknown>)[prop] = value;
      return true;
    },
  });
  const rect = opts.rect ?? {
    left: 0,
    right: 600,
    top: 0,
    bottom: 120,
    width: 600,
    height: 120,
  };
  const node: MockNode = {
    dataset: opts.dataset ?? {},
    clientWidth: opts.clientWidth ?? rect.width,
    clientHeight: opts.clientHeight ?? rect.height,
    scrollHeight: opts.scrollHeight ?? rect.height,
    textContent: opts.textContent ?? "",
    style: styleProxy,
    writes,
    parentElement: opts.parentElement ?? null,
    ownerDocument: null as unknown as Document,
    getBoundingClientRect: () => rect,
    querySelector: (sel: string) => {
      const map = opts.selectors ?? {};
      if (sel in map) return map[sel] ?? null;
      return null;
    },
    querySelectorAll: (sel: string) => {
      if (sel.startsWith("p,")) return opts.contentNodes ?? [];
      if (sel.startsWith("article.msg.assistant")) {
        const list = opts.selectors?.__articles;
        return Array.isArray(list) ? list : [];
      }
      return [];
    },
  };
  return node;
}

type MockNode = {
  dataset: Record<string, string>;
  clientWidth: number;
  clientHeight: number;
  scrollHeight: number;
  textContent: string;
  style: MockStyle;
  writes: string[];
  parentElement: MockNode | null;
  ownerDocument: Document;
  getBoundingClientRect: () => RectBox;
  querySelector: (sel: string) => unknown;
  querySelectorAll: (sel: string) => unknown[];
};

function makeTimelineHarness(articlesConfig: Array<{
  id: string;
  status: string;
  sourceLen: number;
  articleRect?: RectBox;
  bodyRect?: RectBox;
  bodyClientHeight?: number;
  bodyScrollHeight?: number;
  bodyText?: string;
  bodyStyle?: Partial<MockStyle>;
  articleStyle?: Partial<MockStyle>;
  hasVeil?: boolean;
  hasVisualBlock?: boolean;
  contentNodes?: Array<{ text: string; style?: Partial<MockStyle> }>;
}>, docHidden = false) {
  const frames: Array<() => void> = [];
  const win = {
    requestAnimationFrame: (fn: () => void) => frames.push(fn),
    getComputedStyle: (el: MockNode) => el.style,
  } as unknown as Window;
  const doc = {
    defaultView: win,
    visibilityState: docHidden ? "hidden" : "visible",
  } as unknown as Document;

  const timeline = makeMockNode({
    rect: { left: 0, right: 800, top: 0, bottom: 600, width: 800, height: 600 },
    clientWidth: 800,
    clientHeight: 600,
  });
  timeline.ownerDocument = doc;

  const articles: MockNode[] = [];
  const bodies = new Map<string, MockNode>();

  for (const cfg of articlesConfig) {
    const articleRect = cfg.articleRect ?? {
      left: 20,
      right: 620,
      top: 40,
      bottom: 180,
      width: 600,
      height: 140,
    };
    const article = makeMockNode({
      dataset: { mid: cfg.id, msgStatus: cfg.status },
      rect: articleRect,
      style: cfg.articleStyle,
      parentElement: timeline,
    });
    article.ownerDocument = doc;

    const contentNodes = (cfg.contentNodes ?? []).map((cn) => {
      const child = makeMockNode({ textContent: cn.text, style: cn.style, parentElement: null });
      child.ownerDocument = doc;
      return child;
    });

    const bodyRect = cfg.bodyRect ?? {
      left: articleRect.left + 14,
      right: articleRect.right - 14,
      top: articleRect.top + 10,
      bottom: articleRect.bottom - 10,
      width: Math.max(0, articleRect.width - 28),
      height: Math.max(0, articleRect.height - 20),
    };
    const body = makeMockNode({
      dataset: { mdSourceLen: String(cfg.sourceLen) },
      rect: bodyRect,
      clientWidth: bodyRect.width,
      clientHeight: cfg.bodyClientHeight ?? bodyRect.height,
      scrollHeight: cfg.bodyScrollHeight ?? bodyRect.height,
      textContent: cfg.bodyText ?? "Finished reply text.",
      style: cfg.bodyStyle,
      parentElement: article,
      contentNodes,
      selectors: {
        ".md-veil": cfg.hasVeil ? {} : null,
        "img, input, hr, svg, .hydra-delegation, .md-preblock, .md-table-wrap":
          cfg.hasVisualBlock ? {} : null,
      },
    });
    body.ownerDocument = doc;

    const origQuery = article.querySelector;
    article.querySelector = (sel: string) => {
      if (sel === ".msg-body, .md") return body;
      return origQuery(sel);
    };
    articles.push(article);
    bodies.set(cfg.id, body);
  }

  timeline.querySelectorAll = (sel: string) => {
    if (sel.startsWith("article.msg.assistant")) return articles;
    return [];
  };

  return {
    timeline: timeline as unknown as HTMLElement,
    articles,
    bodies,
    paintFrame: () => frames.splice(0).forEach((fn) => fn()),
  };
}

describe("P2-69 blank-reply audit and paint healing", () => {
  it("parses CSS alpha accurately across legacy, CSS4, and transparent forms", () => {
    expect(parseCssAlpha("transparent")).toBe(0);
    expect(parseCssAlpha("rgba(255, 255, 255, 0)")).toBe(0);
    expect(parseCssAlpha("rgba(255, 255, 255, 0.03)")).toBeCloseTo(0.03);
    expect(parseCssAlpha("rgba(255, 255, 255, 0.75)")).toBeCloseTo(0.75);
    expect(parseCssAlpha("rgb(200 200 200 / 0%)")).toBe(0);
    expect(parseCssAlpha("rgb(200 200 200 / 90%)")).toBeCloseTo(0.9);
    expect(parseCssAlpha("rgb(200, 200, 200)")).toBe(1);
  });

  it("ignores streaming or empty-source messages and accepts healthy/dimmed terminal replies", () => {
    const h = makeTimelineHarness([
      { id: "m-stream", status: "streaming", sourceLen: 120, bodyText: "" },
      { id: "m-empty", status: "done", sourceLen: 0, bodyText: "" },
      {
        id: "m-interrupted",
        status: "interrupted",
        sourceLen: 60,
        articleStyle: { opacity: "0.75" },
      },
      {
        id: "m-visual",
        status: "done",
        sourceLen: 48,
        bodyText: "",
        hasVisualBlock: true,
      },
      {
        id: "m-offscreen",
        status: "done",
        sourceLen: 80,
        articleRect: { left: 20, right: 620, top: -300, bottom: -160, width: 600, height: 140 },
      },
    ]);

    const healed: string[] = [];
    const summary = auditAndHealTimeline(h.timeline, {
      repaintVisible: true,
      onHeal: (ids) => healed.push(...ids),
    });

    expect(summary.inspected).toBe(3);
    expect(summary.visible).toBe(2);
    expect(summary.anomalies).toEqual([]);
    expect(healed).toEqual([]);
    expect(summary.repainted).toEqual(["m-interrupted", "m-visual"]);

    // Repaint promotes for exactly one painted frame and demotes cleanly.
    h.paintFrame();
    expect(h.bodies.get("m-interrupted")!.writes).toEqual(["translateZ(0)"]);
    expect(h.bodies.get("m-offscreen")!.writes).toEqual([]);
    h.paintFrame();
    expect(h.bodies.get("m-interrupted")!.writes).toEqual(["translateZ(0)", ""]);
  });

  it("detects and heals correctly-sized blank (zero_box), empty_dom, clipped_overflow, stuck_veil, ancestor_hidden, and transparent_text", () => {
    const h = makeTimelineHarness([
      {
        id: "m-zero",
        status: "done",
        sourceLen: 140,
        // Article keeps full 140px height, body collapsed to 0 (correctly sized blank).
        bodyRect: { left: 34, right: 606, top: 50, bottom: 50, width: 572, height: 0 },
      },
      {
        id: "m-empty-dom",
        status: "done",
        sourceLen: 120,
        bodyText: "   ",
      },
      {
        id: "m-clipped",
        status: "done",
        sourceLen: 200,
        bodyClientHeight: 20,
        bodyScrollHeight: 160,
        bodyStyle: { overflowY: "hidden" },
      },
      {
        id: "m-veil",
        status: "done",
        sourceLen: 90,
        hasVeil: true,
      },
      {
        id: "m-hidden-anc",
        status: "done",
        sourceLen: 90,
        articleStyle: { opacity: "0" },
      },
      {
        id: "m-trans-child",
        status: "done",
        sourceLen: 90,
        contentNodes: [{ text: "invisible paragraph", style: { color: "rgba(0, 0, 0, 0)" } }],
      },
    ]);

    const healed: string[] = [];
    const summary = auditAndHealTimeline(h.timeline, {
      repaintVisible: false,
      onHeal: (ids) => healed.push(...ids),
    });

    expect(summary.anomalies.map((a) => [a.messageId, a.issues])).toEqual([
      ["m-zero", ["zero_box"]],
      ["m-empty-dom", ["empty_dom"]],
      ["m-clipped", ["clipped_overflow"]],
      ["m-veil", ["stuck_veil"]],
      ["m-hidden-anc", ["ancestor_hidden"]],
      ["m-trans-child", ["transparent_text"]],
    ]);
    expect(healed).toEqual([
      "m-zero",
      "m-empty-dom",
      "m-clipped",
      "m-veil",
      "m-hidden-anc",
      "m-trans-child",
    ]);

    h.paintFrame();
    expect(h.bodies.get("m-zero")!.writes).toEqual(["translateZ(0)"]);
    h.paintFrame();
    expect(h.bodies.get("m-zero")!.writes).toEqual(["translateZ(0)", ""]);
  });

  it("gates healing when document is hidden and enforces bounded heal retries", () => {
    const hidden = makeTimelineHarness(
      [{ id: "m-1", status: "done", sourceLen: 50, bodyText: "" }],
      true,
    );
    expect(auditReplyElement(hidden.articles[0] as unknown as HTMLElement, hidden.timeline)).toBeNull();

    const h = makeTimelineHarness([
      { id: "m-1", status: "done", sourceLen: 50, bodyText: "" },
    ]);
    const attempts = new Map<string, number>();
    const healed: string[] = [];
    for (let i = 0; i < 4; i++) {
      auditAndHealTimeline(h.timeline, {
        canHeal: (id) => (attempts.get(id) ?? 0) < 2,
        onHeal: (ids) => {
          for (const id of ids) {
            attempts.set(id, (attempts.get(id) ?? 0) + 1);
            healed.push(id);
          }
        },
      });
    }
    expect(healed).toEqual(["m-1", "m-1"]);
    expect(attempts.get("m-1")).toBe(2);
  });

  it("coalesces overlapping repaintNextFrame calls without leaving transform stuck", () => {
    const h = makeTimelineHarness([{ id: "m-1", status: "done", sourceLen: 50 }]);
    const el = h.bodies.get("m-1")!;
    const domEl = el as unknown as HTMLElement;
    repaintNextFrame(domEl);
    h.paintFrame(); // promotes gen=1 -> translateZ(0)
    repaintNextFrame(domEl); // overlapping second call -> gen=2
    h.paintFrame(); // old gen=1 demote skipped, gen=2 promotes
    expect(el.writes).toEqual(["translateZ(0)", "translateZ(0)"]);
    h.paintFrame(); // gen=2 demotes cleanly
    expect(el.writes).toEqual(["translateZ(0)", "translateZ(0)", ""]);
  });

  it("invalidates cached markdown nodes on heal without breaking normal caching", () => {
    const labels = { copy: "Copy", copied: "Copied" };
    const src = "Finished reply under Worked-for.";
    const a = renderMarkdown(src, labels);
    const b = renderMarkdown(src, labels);
    expect(a).toBe(b);
    invalidateMarkdownCache(src, labels);
    const c = renderMarkdown(src, labels);
    expect(c).not.toBe(a);
  });
});

describe("P2-69 ChatView terminal reply surface after sub-agent work & Worked-for fold", () => {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevDocument = (globalThis as { document?: unknown }).document;
  const prevSnapshot = clientStore.snapshot;

  beforeEach(() => {
    (globalThis as { window?: unknown }).window = {
      tivano: {
        platform: "win32",
        invoke: () => Promise.resolve({ editors: [] }),
        onEvent: () => () => {},
      },
      matchMedia: () => ({ matches: true }),
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    (globalThis as { document?: unknown }).document = {
      documentElement: { dataset: {} },
      hasFocus: () => true,
      visibilityState: "visible",
      addEventListener: () => {},
      removeEventListener: () => {},
    };
  });

  afterEach(() => {
    clientStore.snapshot = prevSnapshot;
    if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = prevWindow;
    if (prevDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else (globalThis as { document?: unknown }).document = prevDocument;
  });

  it("marks terminal replies with status and source length under Worked-for and hydra-sent cards without md-veil", () => {
    const reply1 =
      "Investigated sub-agent output.\n\n```hydra-sent\n" +
      JSON.stringify([{ name: "Hank", task: "Inspect layout", prompt: "Inspect layout" }]) +
      "\n```";
    const thread: ChatThread = {
      id: "lead-p269",
      projectId: null,
      title: "Lead thread",
      createdAt: 1,
      updatedAt: 5000,
      turn: {
        id: "t2",
        threadId: "lead-p269",
        assistantMessageId: "a2",
        status: "done",
        seq: 1,
        startedAt: 4000,
        endedAt: 5000,
      },
      sessionGrants: [],
      hydraEnabled: true,
      messages: [
        { id: "u1", role: "user", content: "Dispatch heads", status: "done", ts: 1000, turnId: "t1" },
        {
          id: "tool1",
          role: "system",
          kind: "tool",
          tool: { kind: "read", title: "Read file", state: "completed" },
          content: "",
          status: "done",
          ts: 1500,
          turnId: "t1",
        },
        { id: "a1", role: "assistant", content: reply1, status: "done", ts: 3000, turnId: "t1" },
        { id: "u2", role: "user", content: "Next question", status: "done", ts: 4000, turnId: "t2" },
        { id: "a2", role: "assistant", content: "Final answer under follow-up.", status: "done", ts: 5000, turnId: "t2" },
      ],
    };
    const info: AppInfo = {
      appVersion: "0.0.0-test",
      baselineTag: "v3.0.26",
      baselineCommit: "0000000",
      dataRoot: "C:\\synthetic\\data",
      providerId: "mock",
      providerLabel: "Mock",
      mock: true,
      mode: "mock",
      realCli: { status: "not-configured" },
      home: "C:\\synthetic\\home",
      worktreesDir: "C:\\synthetic\\worktrees",
    };
    const settings: Settings = { ...defaultSettings(), hydraEnabled: true, hasSeenHydraIntro: true };
    const snap: Snapshot = {
      rev: 1,
      info,
      projects: [],
      threads: [thread],
      selectedThreadId: thread.id,
      settings,
      recentCommands: {},
      tokenActivity: { todayTokens: 0, weekTokens: 0 },
    };
    clientStore.snapshot = snap;

    const html = renderToStaticMarkup(
      createElement(
        LanguageContext.Provider,
        { value: "en" as LanguageId },
        createElement(ChatView, {
          thread,
          threads: [thread],
          projects: [],
          providerLabel: "Mock",
          mode: "mock",
          info,
          settings,
        }),
      ),
    );

    expect(html).toContain('class="turn-steps"');
    expect(html).toContain("Worked for 2s");
    expect(html).toContain('data-mid="a1"');
    expect(html).toContain('data-msg-status="done"');
    expect(html).toContain(`data-md-source-len="${reply1.trim().length}"`);
    expect(html).toContain("hydra-delegation sent");
    expect(html).toContain("Investigated sub-agent output.");
    expect(html).not.toContain("md-veil");
  });
});
