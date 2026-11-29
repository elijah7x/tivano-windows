// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-11-29.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-69 blank-reply audit and repaint healing (port of frozen
// BlankWatch / TextDisplayAudit / LinkTextView.reconcileDisplay):
// detects terminal assistant replies whose markdown surface is laid out
// yet blank or unpainted (empty DOM, zero-height body, clipped overflow,
// stuck streaming veil, hidden ancestor, or transparent text) after
// sub-agent dispatch, Worked-for folds, or window/visibility transitions,
// and heals them via composited repaint or bounded remount without
// losing scroll position or causing flicker.

import { repaintNextFrame } from "./selectionRepaint";

export type ReplyPaintIssue =
  | "empty_dom"
  | "zero_box"
  | "clipped_overflow"
  | "outside_host"
  | "ancestor_hidden"
  | "transparent_text"
  | "stuck_veil";

export interface ReplyAuditResult {
  messageId: string;
  status: string;
  issues: ReplyPaintIssue[];
  visible: boolean;
}

export interface TimelineHealSummary {
  inspected: number;
  visible: number;
  repainted: string[];
  healed: string[];
  anomalies: ReplyAuditResult[];
}

export interface TimelineHealOptions {
  /** Also force a single-frame composited repaint on healthy visible
   *  terminal replies (used immediately after high-risk layout shifts
   *  like sub-agent dispatch, Worked-for folds, or window restore). */
  repaintVisible?: boolean;
  /** Gate per-message remount healing (e.g. bounded retry cap). */
  canHeal?: (messageId: string, sourceLen: number, status: string) => boolean;
  /** Called with message IDs that still need a React remount / cache invalidation. */
  onHeal?: (messageIds: string[], anomalies: ReplyAuditResult[]) => void;
}

const MIN_VISIBLE_ALPHA = 0.05;
const MAX_ANCESTOR_WALK = 32;
const MAX_INSPECTED_CONTENT_NODES = 64;
const VISUAL_BLOCK_SELECTOR =
  "img, input, hr, svg, .hydra-delegation, .md-preblock, .md-table-wrap";
const CONTENT_CHILD_SELECTOR =
  "p, h1, h2, h3, h4, h5, h6, li, blockquote, pre, code, td, th, .hydra-delegation";

function parseOpacity(raw: string | undefined): number {
  if (!raw) return 1;
  const n = Number(raw);
  return Number.isFinite(n) ? n : 1;
}

/** Parse alpha [0..1] from computed CSS colors (`transparent`, `rgb()`, `rgba()`, `color(... / a)`). */
export function parseCssAlpha(color: string | undefined): number {
  if (!color) return 1;
  const trimmed = color.trim().toLowerCase();
  if (!trimmed) return 1;
  if (trimmed === "transparent") return 0;

  // CSS Color 4 slash syntax: `rgb(r g b / 0.5)` or `color(srgb ... / 50%)`
  const slashIdx = trimmed.lastIndexOf("/");
  if (slashIdx >= 0) {
    const closeIdx = trimmed.indexOf(")", slashIdx);
    const rawAlpha = (closeIdx >= 0 ? trimmed.slice(slashIdx + 1, closeIdx) : trimmed.slice(slashIdx + 1)).trim();
    if (rawAlpha.endsWith("%")) {
      const pct = Number(rawAlpha.slice(0, -1));
      return Number.isFinite(pct) ? Math.max(0, Math.min(1, pct / 100)) : 1;
    }
    const val = Number(rawAlpha);
    return Number.isFinite(val) ? Math.max(0, Math.min(1, val)) : 1;
  }

  // Legacy comma syntax: `rgba(r, g, b, a)`
  if (trimmed.startsWith("rgba(") && trimmed.endsWith(")")) {
    const parts = trimmed.slice(5, -1).split(",");
    if (parts.length >= 4) {
      const rawAlpha = parts[3]!.trim();
      const val = rawAlpha.endsWith("%")
        ? Number(rawAlpha.slice(0, -1)) / 100
        : Number(rawAlpha);
      return Number.isFinite(val) ? Math.max(0, Math.min(1, val)) : 1;
    }
  }

  return 1;
}

function rectsIntersect(
  a: { left: number; right: number; top: number; bottom: number; width: number; height: number },
  b: { left: number; right: number; top: number; bottom: number; width: number; height: number },
): boolean {
  if (a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) return false;
  return a.right > b.left && a.left < b.right && a.bottom > b.top && a.top < b.bottom;
}

/**
 * Audit a single terminal assistant reply article inside a timeline container.
 * Returns `null` when preconditions fail (still streaming, empty source,
 * hidden document, or unlaid-out timeline).
 */
export function auditReplyElement(
  article: HTMLElement,
  timeline: HTMLElement,
): ReplyAuditResult | null {
  const messageId = article.dataset?.mid ?? "";
  const status = article.dataset?.msgStatus ?? "";
  if (!messageId || !status || status === "streaming") return null;

  const doc = timeline.ownerDocument;
  const win = doc?.defaultView;
  if (!win || doc.visibilityState === "hidden") return null;
  if (timeline.clientWidth <= 0 || timeline.clientHeight <= 0) return null;

  const articleStyle = win.getComputedStyle(article);
  if (articleStyle.display === "none") return null;

  const body = article.querySelector<HTMLElement>(".msg-body, .md");
  const rawLen = body?.dataset?.mdSourceLen ?? article.dataset?.mdSourceLen ?? "0";
  const sourceLen = Number(rawLen);
  if (!Number.isFinite(sourceLen) || sourceLen <= 0) return null;

  const timelineRect = timeline.getBoundingClientRect();
  const articleRect = article.getBoundingClientRect();
  const visible = rectsIntersect(articleRect, timelineRect);

  if (!body) {
    return { messageId, status, issues: ["empty_dom"], visible };
  }

  const issues: ReplyPaintIssue[] = [];
  const text = (body.textContent ?? "").trim();
  const hasVisualBlock = body.querySelector(VISUAL_BLOCK_SELECTOR) !== null;
  if (text.length === 0 && !hasVisualBlock) {
    issues.push("empty_dom");
  }

  const bodyRect = body.getBoundingClientRect();
  if (bodyRect.width <= 0.5 || bodyRect.height <= 0.5) {
    issues.push("zero_box");
  }

  const bodyStyle = win.getComputedStyle(body);
  const overflowY = bodyStyle.overflowY;
  if (
    (body.clientHeight <= 0.5 && body.scrollHeight > 1) ||
    ((overflowY === "hidden" || overflowY === "clip") &&
      body.scrollHeight > body.clientHeight + 2)
  ) {
    issues.push("clipped_overflow");
  }

  if (
    articleRect.width > 0.5 &&
    articleRect.height > 0.5 &&
    bodyRect.width > 0.5 &&
    bodyRect.height > 0.5 &&
    !rectsIntersect(bodyRect, articleRect)
  ) {
    issues.push("outside_host");
  }

  if (body.querySelector(".md-veil") !== null) {
    issues.push("stuck_veil");
  }

  let cur: HTMLElement | null = body;
  let steps = 0;
  while (cur && steps < MAX_ANCESTOR_WALK) {
    const st = win.getComputedStyle(cur);
    if (
      st.display === "none" ||
      st.visibility !== "visible" ||
      parseOpacity(st.opacity) < MIN_VISIBLE_ALPHA
    ) {
      issues.push("ancestor_hidden");
      break;
    }
    if (cur === timeline) break;
    cur = cur.parentElement;
    steps++;
  }

  if (parseCssAlpha(bodyStyle.color) < MIN_VISIBLE_ALPHA) {
    issues.push("transparent_text");
  } else if (text.length > 0) {
    const children = body.querySelectorAll<HTMLElement>(CONTENT_CHILD_SELECTOR);
    const limit = Math.min(children.length, MAX_INSPECTED_CONTENT_NODES);
    for (let i = 0; i < limit; i++) {
      const child = children[i]!;
      if (!(child.textContent ?? "").trim()) continue;
      const cs = win.getComputedStyle(child);
      if (cs.display === "none") continue;
      if (
        cs.visibility !== "visible" ||
        parseOpacity(cs.opacity) < MIN_VISIBLE_ALPHA ||
        parseCssAlpha(cs.color) < MIN_VISIBLE_ALPHA
      ) {
        issues.push("transparent_text");
        break;
      }
    }
  }

  return { messageId, status, issues, visible };
}

/**
 * Inspect mounted terminal assistant replies in `timeline`, force a compositor
 * repaint on visible/affected surfaces, and invoke `onHeal` for any message
 * with structural, veil, or opacity/visibility defects.
 */
export function auditAndHealTimeline(
  timeline: HTMLElement,
  opts: TimelineHealOptions = {},
): TimelineHealSummary {
  const articles = timeline.querySelectorAll<HTMLElement>(
    "article.msg.assistant[data-mid]",
  );
  const anomalies: ReplyAuditResult[] = [];
  const repainted: string[] = [];
  const toHeal: string[] = [];
  let inspected = 0;
  let visibleCount = 0;

  for (let i = 0; i < articles.length; i++) {
    const article = articles[i]!;
    const res = auditReplyElement(article, timeline);
    if (!res) continue;
    inspected++;
    if (res.visible) visibleCount++;
    const body = article.querySelector<HTMLElement>(".msg-body, .md");

    if (res.issues.length > 0) {
      anomalies.push(res);
      if (body) repaintNextFrame(body);
      if (res.visible) repainted.push(res.messageId);
      const sourceLen = Number(
        body?.dataset?.mdSourceLen ?? article.dataset?.mdSourceLen ?? "0",
      );
      if (!opts.canHeal || opts.canHeal(res.messageId, sourceLen, res.status)) {
        toHeal.push(res.messageId);
      }
    } else if (opts.repaintVisible && res.visible && body) {
      repaintNextFrame(body);
      repainted.push(res.messageId);
    }
  }

  if (toHeal.length > 0 && opts.onHeal) {
    opts.onHeal(toHeal, anomalies);
  }

  return {
    inspected,
    visible: visibleCount,
    repainted,
    healed: toHeal,
    anomalies,
  };
}
