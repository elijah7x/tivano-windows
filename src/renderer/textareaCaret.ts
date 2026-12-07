// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-07.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-66 textarea caret measurement used to anchor the @-mention menu at
// the active token while accounting for wrapping, padding, and scrolling.

export interface TextareaCaretRect {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

const COPY_PROPS = [
  "boxSizing", "fontFamily", "fontSize", "fontWeight", "fontStyle", "fontVariant",
  "fontStretch", "letterSpacing", "lineHeight", "textTransform", "textIndent",
  "paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "borderTopWidth",
  "borderRightWidth", "borderBottomWidth", "borderLeftWidth", "direction", "tabSize",
] as const;

function pixels(value: string): number {
  const n = Number.parseFloat(value);
  return Number.isFinite(n) ? n : 0;
}

export function textareaCaretRect(
  textarea: HTMLTextAreaElement,
  index: number,
): TextareaCaretRect | null {
  const doc = textarea.ownerDocument;
  const win = doc.defaultView;
  if (!win) return null;
  const rect = textarea.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;

  const style = win.getComputedStyle(textarea);
  const mirror = doc.createElement("div");
  mirror.setAttribute("aria-hidden", "true");
  for (const prop of COPY_PROPS) {
    mirror.style[prop] = style[prop];
  }
  mirror.style.position = "absolute";
  mirror.style.left = "0px";
  mirror.style.top = "0px";
  mirror.style.visibility = "hidden";
  mirror.style.pointerEvents = "none";
  mirror.style.overflow = "visible";
  mirror.style.whiteSpace = "pre-wrap";
  mirror.style.overflowWrap = "break-word";
  mirror.style.height = "auto";

  const borderWidth =
    pixels(style.borderLeftWidth) + pixels(style.borderRightWidth);
  mirror.style.width = `${Math.max(1, textarea.clientWidth + borderWidth)}px`;
  mirror.textContent = textarea.value.slice(
    0,
    Math.max(0, Math.min(index, textarea.value.length)),
  );
  const marker = doc.createElement("span");
  marker.textContent = "\u200b";
  mirror.appendChild(marker);
  doc.body.appendChild(mirror);

  try {
    const mirrorRect = mirror.getBoundingClientRect();
    const markerRect = marker.getBoundingClientRect();
    const fontSize = pixels(style.fontSize) || 14;
    const lineHeight = pixels(style.lineHeight) || fontSize * 1.35;
    const borderLeft = pixels(style.borderLeftWidth);
    const borderTop = pixels(style.borderTopWidth);
    const borderRight = pixels(style.borderRightWidth);
    const borderBottom = pixels(style.borderBottomWidth);

    const visibleLeft = rect.left + borderLeft;
    const visibleRight = Math.max(visibleLeft + 1, rect.right - borderRight);
    const visibleTop = rect.top + borderTop;
    const caretHeight = Math.max(18, lineHeight);
    const visibleBottom = Math.max(visibleTop + caretHeight, rect.bottom - borderBottom);

    const rawLeft =
      rect.left + markerRect.left - mirrorRect.left - textarea.scrollLeft;
    const rawTop =
      rect.top + markerRect.top - mirrorRect.top - textarea.scrollTop;
    const left = Math.min(Math.max(rawLeft, visibleLeft), visibleRight - 1);
    const top = Math.min(
      Math.max(rawTop, visibleTop),
      visibleBottom - caretHeight,
    );
    return {
      left,
      right: left + 1,
      top,
      bottom: top + caretHeight,
      width: 1,
      height: caretHeight,
    };
  } finally {
    mirror.remove();
  }
}
