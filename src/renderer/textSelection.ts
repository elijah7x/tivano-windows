// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-06.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-45 selection ownership + pointer-cursor hygiene. Chromium already has
// one document selection, so a drag may legitimately cross separate reply
// nodes; the message menu must still treat only a wholly message-owned
// selection as that reply's selection. Cursor state follows the frozen
// LinkHover rule: hand on links, I-beam over selectable glyphs, arrow in
// whitespace, gaps and UI chrome — and never a stale I-beam after the
// content under a stationary pointer rerenders.

export type TextCursorKind = "default" | "text" | "link";

const MESSAGE_CHROME_SELECTOR = [
  "button",
  "input",
  "textarea",
  "select",
  "summary",
  "label",
  "[contenteditable='true']",
  ".md-pre-head",
  ".msg-copy",
  ".md-copy",
  ".status-line",
].join(",");

interface CaretPosition {
  node: Node;
  offset: number;
}

type CaretDocument = Document & {
  caretRangeFromPoint?: (x: number, y: number) => Range | null;
};

function elementForNode(node: Node | null): Element | null {
  if (!node) return null;
  if (node.nodeType === 1) return node as Element;
  return node.parentElement;
}

function insideMessageChrome(node: Node | null): boolean {
  return elementForNode(node)?.closest(MESSAGE_CHROME_SELECTOR) != null;
}

/** The direct content container of a normal chat row. Controls and the
 *  status line live outside it; quote chips and markdown stay inside. */
export function messageBody(article: Element): Element | null {
  for (const child of Array.from(article.children)) {
    if (child.classList.contains("msg-body")) return child;
  }
  return null;
}

/** A selection counts for a reply's Copy/Add-to-reply menu only when both
 *  endpoints live inside that reply's own content container. A valid
 *  document selection that crosses replies is deliberately NOT cut down or
 *  cleared — native copy still copies the whole drag — but it is not owned
 *  by either reply, so the menu falls back to that reply's full Markdown. */
export function ownedMessageSelectionText(
  sel: Pick<Selection, "isCollapsed" | "anchorNode" | "focusNode"> & { toString(): string },
  article: Element | null,
): string | null {
  if (!article || sel.isCollapsed || !sel.anchorNode || !sel.focusNode) return null;
  const body = messageBody(article);
  if (!body) return null;
  if (!body.contains(sel.anchorNode) || !body.contains(sel.focusNode)) return null;
  if (insideMessageChrome(sel.anchorNode) || insideMessageChrome(sel.focusNode)) return null;
  const text = sel.toString();
  return text.length > 0 ? text : null;
}

function caretPositionAt(doc: Document, x: number, y: number): CaretPosition | null {
  const d = doc as CaretDocument;
  if (typeof d.caretRangeFromPoint === "function") {
    const range = d.caretRangeFromPoint(x, y);
    return range ? { node: range.startContainer, offset: range.startOffset } : null;
  }
  if (typeof doc.caretPositionFromPoint === "function") {
    const position = doc.caretPositionFromPoint(x, y);
    return position ? { node: position.offsetNode, offset: position.offset } : null;
  }
  return null;
}

function charWidthAt(text: string, pos: number): number {
  const c = text.charCodeAt(pos);
  if (c >= 0xd800 && c <= 0xdbff && pos + 1 < text.length) {
    const next = text.charCodeAt(pos + 1);
    if (next >= 0xdc00 && next <= 0xdfff) return 2;
  }
  return 1;
}

function pointInsideRect(x: number, y: number, rect: DOMRect): boolean {
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

/** Whether the point is over a real non-whitespace glyph, not merely over
 *  the paragraph/line box. The caret hit-test uses the character before or
 *  after the caret because either side may be the glyph actually under the
 *  pointer. */
export function pointHitsTextGlyph(
  doc: Document,
  node: Node,
  offset: number,
  x: number,
  y: number,
): boolean {
  if (node.nodeType !== 3) return false;
  const text = node.nodeValue ?? "";
  if (text.length === 0) return false;
  const candidates = new Set<number>();
  if (offset >= 0 && offset < text.length) candidates.add(offset);
  if (offset > 0 && offset <= text.length) candidates.add(offset - 1);
  for (const index of candidates) {
    const ch = text[index]!;
    if (/\s/.test(ch)) continue;
    const range = doc.createRange();
    const end = Math.min(text.length, index + charWidthAt(text, index));
    try {
      range.setStart(node, index);
      range.setEnd(node, end);
    } catch {
      continue;
    }
    for (const rect of Array.from(range.getClientRects())) {
      if (pointInsideRect(x, y, rect)) {
        range.detach();
        return true;
      }
    }
    range.detach();
  }
  return false;
}

function selectableArticle(article: Element | null): boolean {
  return (
    !!article &&
    article.classList.contains("msg") &&
    (article.classList.contains("assistant") || article.classList.contains("user")) &&
    !article.classList.contains("streaming")
  );
}

/** Resolve the pointer cursor for one viewport point. Hit-testing exact
 *  glyphs keeps the I-beam off margins, line gaps and whitespace; explicit
 *  UI chrome keeps its own cursor. */
export function cursorKindAtPoint(doc: Document, x: number, y: number): TextCursorKind {
  const target = doc.elementFromPoint(x, y);
  if (!target) return "default";
  const article = target.closest("article.msg");
  const body = target.closest(".msg-body");
  if (!selectableArticle(article) || !body) return "default";
  const link = target.closest("a[href]");
  if (link && body.contains(link)) return "link";
  if (target.closest(MESSAGE_CHROME_SELECTOR)) return "default";
  const caret = caretPositionAt(doc, x, y);
  if (!caret || !body.contains(caret.node) || insideMessageChrome(caret.node)) {
    return "default";
  }
  return pointHitsTextGlyph(doc, caret.node, caret.offset, x, y) ? "text" : "default";
}

/** Watches the live timeline/document and applies the resolved cursor on
 *  the timeline root. Repaints, scrolling, streaming mutations, overlays
 *  and pointer leaves all recompute or reset it, so no I-beam can stick
 *  after the text under a stationary pointer changes or disappears. Scoping
 *  the style to the timeline keeps the composer, sidebar, menus and top
 *  chrome on their own native cursor rules. */
export function watchTextCursorHygiene(root: HTMLElement): () => void {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  let hasPoint = false;
  let lastX = 0;
  let lastY = 0;
  let frame: number | null = null;
  let disposed = false;
  let appliedKind: TextCursorKind | null = null;

  const apply = (kind: TextCursorKind): void => {
    if (appliedKind === kind) return;
    appliedKind = kind;
    // Explicit default matters inside the timeline: Chromium's inherited
    // `auto` may still resolve to an I-beam over whitespace in a text line.
    root.style.cursor = kind === "link" ? "pointer" : kind === "text" ? "text" : "default";
  };
  const update = (): void => {
    frame = null;
    if (disposed) return;
    apply(hasPoint ? cursorKindAtPoint(doc, lastX, lastY) : "default");
  };
  const schedule = (): void => {
    if (disposed || frame !== null) return;
    if (win) frame = win.requestAnimationFrame(update);
    else update();
  };
  const onPointer = (e: PointerEvent): void => {
    lastX = e.clientX;
    lastY = e.clientY;
    hasPoint = true;
    schedule();
  };
  const reset = (): void => {
    hasPoint = false;
    if (frame !== null && win) {
      win.cancelAnimationFrame(frame);
      frame = null;
    }
    apply("default");
  };
  const onScroll = (): void => schedule();
  const onMenu = (): void => reset();

  doc.addEventListener("pointermove", onPointer, true);
  doc.addEventListener("pointerdown", onPointer, true);
  doc.addEventListener("pointerup", onPointer, true);
  doc.documentElement.addEventListener("pointerleave", reset, true);
  win?.addEventListener("blur", reset);
  root.addEventListener("scroll", onScroll, { passive: true });
  root.addEventListener("contextmenu", onMenu, true);

  const Observer = win?.MutationObserver ?? globalThis.MutationObserver;
  const observer = Observer
    ? new Observer(() => {
        if (hasPoint) schedule();
      })
    : null;
  if (observer && doc.body) {
    observer.observe(doc.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["class", "style", "hidden", "open"],
    });
  }

  return () => {
    disposed = true;
    observer?.disconnect();
    doc.removeEventListener("pointermove", onPointer, true);
    doc.removeEventListener("pointerdown", onPointer, true);
    doc.removeEventListener("pointerup", onPointer, true);
    doc.documentElement.removeEventListener("pointerleave", reset, true);
    win?.removeEventListener("blur", reset);
    root.removeEventListener("scroll", onScroll);
    root.removeEventListener("contextmenu", onMenu, true);
    if (frame !== null && win) win.cancelAnimationFrame(frame);
    appliedKind = null;
    root.style.cursor = "";
  };
}
