// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-18.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Caret geometry for token-anchored composer popovers, translated from
// ComposerTextView.suggestionAnchorRect/caretRect @ v3.4.0. The mirror
// carries the FULL textarea text with a zero-width marker inserted at the
// caret: measuring only the prefix misplaces soft-wrapped lines when the
// caret sits inside a word or before a wrap opportunity.

import type { AnchorRect } from "../shared/popoverAnchor";

const COPY_STYLES = [
  "boxSizing",
  "width",
  "paddingTop",
  "paddingRight",
  "paddingBottom",
  "paddingLeft",
  "borderTopWidth",
  "borderRightWidth",
  "borderBottomWidth",
  "borderLeftWidth",
  "fontFamily",
  "fontSize",
  "fontWeight",
  "fontStyle",
  "fontVariant",
  "lineHeight",
  "letterSpacing",
  "textTransform",
  "textIndent",
  "tabSize",
] as const;

/** Viewport rectangle of the textarea caret. Returns null when the element
 *  is gone or has no measurable layout. The marker is copied back into the
 *  full text so line breaking is the same wrapping the user sees. */
export function textareaCaretAnchor(
  textarea: HTMLTextAreaElement,
  caret: number,
): AnchorRect | null {
  if (!textarea.isConnected || typeof textarea.getBoundingClientRect !== "function") return null;
  const box = textarea.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0) return null;

  const doc = textarea.ownerDocument;
  const win = doc.defaultView;
  if (!win) return null;
  const style = win.getComputedStyle(textarea);
  const mirror = doc.createElement("div");
  mirror.setAttribute("aria-hidden", "true");
  mirror.style.position = "fixed";
  mirror.style.left = `${box.left}px`;
  mirror.style.top = `${box.top}px`;
  mirror.style.height = "auto";
  mirror.style.maxHeight = "none";
  mirror.style.overflow = "visible";
  mirror.style.visibility = "hidden";
  mirror.style.pointerEvents = "none";
  mirror.style.whiteSpace = "pre-wrap";
  mirror.style.overflowWrap = "break-word";
  mirror.style.wordBreak = style.wordBreak;
  mirror.style.direction = style.direction;
  for (const key of COPY_STYLES) {
    mirror.style[key] = style[key];
  }
  // Pin the outer width to the measured rectangle — the closest equivalent
  // of NSTextView's firstRect(forCharacterRange:).
  mirror.style.width = `${box.width}px`;

  const value = textarea.value;
  const at = Math.max(0, Math.min(caret, value.length));
  mirror.appendChild(doc.createTextNode(value.slice(0, at)));
  const marker = doc.createElement("span");
  // A zero-width space keeps the marker out of the wrapping decision while
  // still giving it a layout rectangle at the exact insertion point.
  marker.textContent = "\u200b";
  mirror.appendChild(marker);
  mirror.appendChild(doc.createTextNode(value.slice(at)));
  doc.body.appendChild(mirror);

  try {
    const outer = mirror.getBoundingClientRect();
    const mark = marker.getBoundingClientRect();
    const lineHeight = Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize) * 1.2 || 18;
    const width = Math.max(1, mark.width);
    const height = Math.max(18, Math.min(lineHeight, box.height));
    const localX = mark.left - outer.left - textarea.scrollLeft;
    const localY = mark.top - outer.top - textarea.scrollTop;
    const left = Math.min(
      Math.max(box.left + localX, box.left),
      Math.max(box.left, box.right - width),
    );
    const top = Math.min(
      Math.max(box.top + localY, box.top),
      Math.max(box.top, box.bottom - height),
    );
    return {
      left,
      right: left + width,
      top,
      bottom: top + height,
      width,
      height,
    };
  } finally {
    mirror.remove();
  }
}
