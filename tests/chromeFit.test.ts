// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-08.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  anyRectCrossesCaption,
  chromeFitClassName,
  firstFittingChromeFitLevel,
  readCaptionMetrics,
  rectCrossesCaption,
  subscribeCaptionGeometryChange,
} from "../src/renderer/chromeFit";

const caption = { x: 700, width: 138, height: 44 };
const rect = (left: number, right: number, top = 8, bottom = 34) => ({
  left,
  right,
  top,
  bottom,
  width: right - left,
  height: bottom - top,
});

describe("window chrome fit geometry", () => {
  it("detects only controls whose boxes enter the caption band", () => {
    expect(rectCrossesCaption(rect(650, 699), caption)).toBe(false);
    expect(rectCrossesCaption(rect(650, 701), caption)).toBe(true);
    expect(rectCrossesCaption(rect(701, 760), caption)).toBe(true);
    expect(rectCrossesCaption(rect(650, 760, 44, 70), caption)).toBe(false);
    expect(anyRectCrossesCaption([rect(100, 180), rect(650, 690)], caption)).toBe(false);
    expect(anyRectCrossesCaption([rect(100, 180), rect(650, 705)], caption)).toBe(true);
  });

  it("chooses the first compression level that fits", () => {
    expect(firstFittingChromeFitLevel(() => true)).toBe(0);
    expect(firstFittingChromeFitLevel((level) => level >= 2)).toBe(2);
    expect(firstFittingChromeFitLevel(() => false)).toBe(4);
    expect(chromeFitClassName(0)).toBe("");
    expect(chromeFitClassName(3)).toBe(" chrome-fit-3");
  });

  it("treats an unmeasurable caption probe as no overlay", () => {
    const probe = {
      style: { cssText: "" },
      parentNode: null,
      remove() {},
      getBoundingClientRect: () => ({
        left: 0,
        right: 0,
        top: 0,
        bottom: 0,
        width: 0,
        height: 0,
      }),
    };
    const win = {
      innerWidth: 800,
      document: {
        body: { appendChild() {} },
        createElement: () => probe,
      },
    } as unknown as Window;

    expect(readCaptionMetrics(win)).toEqual({ x: 800, width: 0, height: 44 });
  });

  it("subscribes to caption overlay geometry changes when available", () => {
    const calls: string[] = [];
    const listeners: Array<() => void> = [];
    const overlay = {
      addEventListener(type: string, callback: EventListenerOrEventListenerObject | null) {
        calls.push(`add:${type}`);
        if (typeof callback === "function") listeners.push(callback as () => void);
      },
      removeEventListener(type: string, callback: EventListenerOrEventListenerObject | null) {
        calls.push(`remove:${type}`);
        expect(callback).toBe(listeners[0]);
      },
    };
    const win = {
      navigator: { windowControlsOverlay: overlay },
    } as unknown as Window;
    let measured = 0;

    const unsubscribe = subscribeCaptionGeometryChange(win, () => {
      measured += 1;
    });

    expect(calls).toEqual(["add:geometrychange"]);
    expect(listeners).toHaveLength(1);
    listeners[0]?.();
    expect(measured).toBe(1);
    unsubscribe();
    expect(calls).toEqual(["add:geometrychange", "remove:geometrychange"]);
  });

  it("ignores missing or non-event caption overlay objects", () => {
    const wins = [
      {} as unknown as Window,
      ...[undefined, {}, null].map(
        (windowControlsOverlay) => ({ navigator: { windowControlsOverlay } }) as unknown as Window,
      ),
    ];
    for (const win of wins) {
      const unsubscribe = subscribeCaptionGeometryChange(win, () => {});
      expect(() => unsubscribe()).not.toThrow();
    }
  });

  it("uses the caption overlay event rather than the window:chrome IPC channel as a DOM event", () => {
    const component = readFileSync(
      join(__dirname, "..", "src", "renderer", "components", "ChatView.tsx"),
      "utf8",
    );
    expect(component).toContain("subscribeCaptionGeometryChange(window, scheduleMeasure)");
    expect(component).not.toContain('addEventListener("window:chrome"');
    expect(component).not.toContain('removeEventListener("window:chrome"');
  });

  it("keeps the stylesheet's compression ladder cumulative and bounded", () => {
    const css = readFileSync(join(__dirname, "..", "src", "renderer", "styles.css"), "utf8");
    expect(css).toContain(".chat-top-controls .branch-menu");
    expect(css).toContain(".chat-top-controls .branch-btn");
    const branchButton = css.match(/\.chat-top-controls \.branch-btn\s*\{[^}]+\}/)?.[0] ?? "";
    expect(branchButton).toContain("flex: 1 1 auto");
    expect(branchButton).toContain("min-width: 0");
    expect(branchButton).toContain("max-width: 220px");
    expect(css).toContain(".chat:is(.chrome-fit-1, .chrome-fit-2, .chrome-fit-3, .chrome-fit-4)");
    expect(css).toContain(".chat:is(.chrome-fit-2, .chrome-fit-3, .chrome-fit-4)");
    expect(css).toContain(".chat:is(.chrome-fit-3, .chrome-fit-4) .chat-head > .badge");
    expect(css).toContain(".chat.chrome-fit-4 .chat-top-controls .hydra-mark-root");
  });

  it("keeps the global error banner below the Windows caption band", () => {
    const css = readFileSync(join(__dirname, "..", "src", "renderer", "styles.css"), "utf8");
    const rule = css.match(/\.app-error\s*\{[^}]+\}/)?.[0] ?? "";
    expect(rule).toContain("position: fixed");
    expect(rule).toContain("top: calc(var(--caption-h) + 8px)");
    expect(rule).toContain("z-index: 60");
    expect(rule).not.toContain("top: 12px");

    // The invariant is deliberately vertical: even when the banner's right
    // edge is horizontally below the native caption rectangle, its entire box
    // starts below caption.height, so neither it nor its dismiss button can
    // intersect the caption strip at any width or scale.
    const bannerTop = 44 + 8;
    const bannerHeight = 32;
    const box = rect(20, 980, bannerTop, bannerTop + bannerHeight);
    for (const width of [860, 1000, 1280, 1920]) {
      for (const scale of [1, 1.25, 1.5, 2]) {
        const cap = { x: width - 138 * scale, width: 138 * scale, height: 44 };
        expect(rectCrossesCaption(box, cap)).toBe(false);
      }
    }
  });

  it("hides only the changes capsule in compressed chrome while its popover stays caption-clear", () => {
    const css = readFileSync(join(__dirname, "..", "src", "renderer", "styles.css"), "utf8");
    const component = readFileSync(
      join(__dirname, "..", "src", "renderer", "components", "ThreadChangesTab.tsx"),
      "utf8",
    );
    const normalizedCss = css.replace(/\s+/g, " ");
    const ruleBody = (selector: string): string => {
      const start = normalizedCss.indexOf(selector.replace(/\s+/g, " "));
      expect(start).toBeGreaterThanOrEqual(0);
      const open = normalizedCss.indexOf("{", start);
      const close = normalizedCss.indexOf("}", open);
      expect(open).toBeGreaterThan(start);
      expect(close).toBeGreaterThan(open);
      return normalizedCss.slice(open + 1, close);
    };

    expect(component).toContain('open ? " popover-open" : ""');

    const narrowClosed = ruleBody(
      ".chat.chrome-narrow .chat-top-controls .terminal-dock-capsule, .chat.chrome-narrow .chat-top-controls .thread-changes:not(.popover-open)",
    );
    expect(narrowClosed).toContain("display: none");
    const fitClosed = ruleBody(
      ".chat:is(.chrome-fit-2, .chrome-fit-3, .chrome-fit-4) .chat-top-controls .terminal-dock-capsule, .chat:is(.chrome-fit-2, .chrome-fit-3, .chrome-fit-4) .chat-top-controls .thread-changes:not(.popover-open)",
    );
    expect(fitClosed).toContain("display: none");
    expect(ruleBody(".chat.chrome-narrow .chat-top-controls .thread-changes-tab")).toContain(
      "display: none",
    );
    expect(
      ruleBody(
        ".chat:is(.chrome-fit-2, .chrome-fit-3, .chrome-fit-4) .chat-top-controls .thread-changes-tab",
      ),
    ).toContain("display: none");

    const openRoot = ruleBody(
      ".chat.chrome-narrow .chat-top-controls .thread-changes.popover-open, .chat:is(.chrome-fit-2, .chrome-fit-3, .chrome-fit-4) .chat-top-controls .thread-changes.popover-open",
    );
    expect(openRoot).toContain("position: absolute");

    const openPopover = ruleBody(
      '.chat.chrome-narrow .chat-top-controls .thread-changes.popover-open .thread-changes-pop[data-anchor="topbar"], .chat:is(.chrome-fit-2, .chrome-fit-3, .chrome-fit-4) .chat-top-controls .thread-changes.popover-open .thread-changes-pop[data-anchor="topbar"]',
    );
    expect(openPopover).toContain("position: fixed");
    expect(openPopover).toContain("top: calc(var(--caption-h) + 6px)");
    expect(openPopover).toContain("right: calc(16px + var(--caption-w))");
    expect(css).not.toMatch(
      /\.chat\.chrome-narrow \.chat-top-controls \.thread-changes\s*\{[^}]*display:\s*none/s,
    );
  });
});
