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
  ".md-copy",
  ".status-line",
  ".hydra-brief-pill",
  ".hydra-report-pill",
  ".hb-pop-head",
  ".hr-pop-head",
  ".hr-card-head",
  ".hr-intro",
  ".hr-landing",
  ".hr-flags",
  ".md-delegation",
  ".hydra-delegation",
  ".quote-chip",
  ".ckpt-card",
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

/** The content container of a normal chat row. Controls and the status line
 *  live outside it; quote chips and markdown stay inside. Most rows keep the
 *  body as a direct child. The measured v3.2.2 user bubble needs one shape
 *  wrapper for its SVG tail, so that row's nested body is the explicit second
 *  shape of the same ownership boundary. */
export function messageBody(article: Element): Element | null {
  for (const child of Array.from(article.children)) {
    if (child.classList.contains("msg-body")) return child;
  }
  if (!article.classList.contains("plain-user")) return null;
  for (const stack of Array.from(article.children)) {
    if (!stack.classList.contains("user-message-stack")) continue;
    for (const bubble of Array.from(stack.children)) {
      if (!bubble.classList.contains("user-bubble")) continue;
      for (const child of Array.from(bubble.children)) {
        if (child.classList.contains("msg-body")) return child;
      }
    }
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

/** Streaming prose is intentionally not selectable. When a row enters the
 *  streaming state underneath an existing drag, drop that stale selection in
 *  any live chat timeline (main or helper) instead of leaving a ghost range
 *  anchored in content the reader cannot copy or own. */
export function clearSelectionTouchingStreaming(
  root: Element,
  sel:
    | (Pick<Selection, "isCollapsed" | "anchorNode" | "focusNode"> & {
        removeAllRanges(): void;
        rangeCount?: number;
        getRangeAt?: (index: number) => Range;
      })
    | null,
): boolean {
  if (!sel || sel.isCollapsed || !sel.anchorNode || !sel.focusNode) return false;
  const touchesStreaming = Array.from(root.querySelectorAll(".msg.streaming")).some((row) => {
    if (typeof sel.getRangeAt === "function" && (sel.rangeCount ?? 0) > 0) {
      for (let i = 0; i < (sel.rangeCount ?? 0); i++) {
        try {
          if (sel.getRangeAt(i).intersectsNode(row)) return true;
        } catch {
          continue;
        }
      }
    }
    return row.contains(sel.anchorNode) || row.contains(sel.focusNode);
  });
  if (touchesStreaming) sel.removeAllRanges();
  return touchesStreaming;
}

/** Reconcile live selections against streaming rows whenever the selection
 *  or the streaming DOM changes. Depending only on a React streaming-id key
 *  misses the common case where streaming has already begun and the reader
 *  then drags a range across it; selectionchange catches that drag, while
 *  mutations catch streaming rows appearing or changing underneath it. The
 *  observer is scoped to this timeline so the main and helper timelines do
 *  not clear or redraw each other's state. */
export function watchStreamingSelection(root: HTMLElement): () => void {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  let frame: number | null = null;
  let disposed = false;

  const clear = (): void => {
    frame = null;
    if (disposed) return;
    clearSelectionTouchingStreaming(root, win?.getSelection() ?? null);
  };
  const schedule = (): void => {
    if (disposed || frame !== null) return;
    if (win) frame = win.requestAnimationFrame(clear);
    else clear();
  };

  doc.addEventListener("selectionchange", schedule);
  const Observer = win?.MutationObserver ?? globalThis.MutationObserver;
  const observer = Observer
    ? new Observer(() => {
        schedule();
      })
    : null;
  observer?.observe(root, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["class"],
  });
  schedule();

  return () => {
    disposed = true;
    observer?.disconnect();
    doc.removeEventListener("selectionchange", schedule);
    if (frame !== null && win) win.cancelAnimationFrame(frame);
  };
}

/** Programmatic and keyboard activation must follow the same streaming rule
 *  as pointer activation, regardless of whether the row element is rendered
 *  as an article in the main timeline or in the floating helper timeline. */
export function isStreamingMessageCopyControl(button: Element): boolean {
  return button.closest(".msg.streaming") != null;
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

function pointInsideRect(x: number, y: number, rect: DOMRect): boolean {
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

/** Whether the point is inside the used text run, including the spaces
 *  between words but excluding leading/trailing empty space. Chromium line
 *  boxes have no direct line-fragment API, so the closest bounded hit test is
 *  the text node's own used range: its client rectangles follow the wrapped
 *  line fragments instead of the paragraph padding or inter-line gaps. */
export function pointHitsTextGlyph(
  doc: Document,
  node: Node,
  x: number,
  y: number,
): boolean {
  if (node.nodeType !== 3) return false;
  const text = node.nodeValue ?? "";
  if (text.length === 0) return false;
  let start = 0;
  while (start < text.length && /\s/.test(text[start]!)) start++;
  let end = text.length;
  while (end > start && /\s/.test(text[end - 1]!)) end--;
  if (start >= end) return false;
  const range = doc.createRange();
  try {
    range.setStart(node, start);
    range.setEnd(node, end);
  } catch {
    range.detach();
    return false;
  }
  for (const rect of Array.from(range.getClientRects())) {
    if (pointInsideRect(x, y, rect)) {
      range.detach();
      return true;
    }
  }
  range.detach();
  return false;
}

function selectableArticle(article: Element | null): boolean {
  // Every settled row that puts prose inside .msg-body follows the same
  // contract: normal assistant/user replies, system notes, and expanded plan
  // bodies. Rows without .msg-body (notices and tool chrome) never reach the
  // glyph hit-test because cursorKindAtPoint requires that container.
  return !!article && article.classList.contains("msg") && !article.classList.contains("streaming");
}

/** Resolve the pointer cursor for one viewport point. Hit-testing exact
 *  glyphs keeps the I-beam off margins, line gaps and whitespace; explicit
 *  UI chrome keeps its own cursor. */
export function cursorKindAtPoint(
  doc: Document,
  x: number,
  y: number,
  root?: Element,
): TextCursorKind {
  const target = doc.elementFromPoint(x, y);
  if (!target || (root && !root.contains(target))) return "default";
  const article = target.closest(".msg");
  const body = target.closest(".msg-body");
  if (!article || !selectableArticle(article) || !body || !article.contains(body)) return "default";
  const link = target.closest("a[href]");
  if (link && body.contains(link)) return "link";
  if (target.closest(MESSAGE_CHROME_SELECTOR)) return "default";
  const caret = caretPositionAt(doc, x, y);
  if (!caret || !body.contains(caret.node) || insideMessageChrome(caret.node)) {
    return "default";
  }
  return pointHitsTextGlyph(doc, caret.node, x, y) ? "text" : "default";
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
    apply(hasPoint ? cursorKindAtPoint(doc, lastX, lastY, root) : "default");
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
  const onDocumentPointerLeave = (e: PointerEvent): void => {
    // pointerleave does not bubble, but a capture listener on the document
    // element still sees every descendant's leave event while crossing nested
    // inline nodes. Only the document element's own leave means the pointer
    // really left the page.
    if (e.target === doc.documentElement && e.relatedTarget == null) reset();
  };

  apply("default");
  doc.addEventListener("pointermove", onPointer, true);
  doc.addEventListener("pointerdown", onPointer, true);
  doc.addEventListener("pointerup", onPointer, true);
  doc.documentElement.addEventListener("pointerleave", onDocumentPointerLeave, true);
  win?.addEventListener("blur", reset);
  root.addEventListener("scroll", onScroll, { passive: true, capture: true });
  root.addEventListener("contextmenu", onMenu, true);

  const Observer = win?.MutationObserver ?? globalThis.MutationObserver;
  const observer = Observer
    ? new Observer(() => {
        if (hasPoint) schedule();
      })
    : null;
  observer?.observe(doc.body ?? root, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["class", "style", "hidden", "open"],
  });

  return () => {
    disposed = true;
    observer?.disconnect();
    doc.removeEventListener("pointermove", onPointer, true);
    doc.removeEventListener("pointerdown", onPointer, true);
    doc.removeEventListener("pointerup", onPointer, true);
    doc.documentElement.removeEventListener("pointerleave", onDocumentPointerLeave, true);
    win?.removeEventListener("blur", reset);
    root.removeEventListener("scroll", onScroll, true);
    root.removeEventListener("contextmenu", onMenu, true);
    if (frame !== null && win) win.cancelAnimationFrame(frame);
    appliedKind = null;
    root.style.cursor = "";
  };
}
