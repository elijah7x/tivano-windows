// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-16.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Width-aware text truncation. Ported from Tivano for macOS v3.2.2
// (7e5e17bdc440ac8c472460ab5e3b37bdb37d4660):
//   Tivano/UI/Chrome/Popovers.swift (.truncationMode(.middle) row titles)
// SwiftUI truncates text layout by measured width; the Windows counterpart
// measures with a canvas context so the middle-removed copy fits the same
// one-line box instead of relying on the tail-only CSS text-overflow.

import { useLayoutEffect, useRef, useState } from "react";

export type TextTruncationMode = "middle" | "tail";

let measureCanvas: HTMLCanvasElement | null = null;

function textMeasureContext(): CanvasRenderingContext2D | null {
  if (typeof document === "undefined") return null;
  if (!measureCanvas) measureCanvas = document.createElement("canvas") as HTMLCanvasElement;
  if (typeof measureCanvas.getContext !== "function") return null;
  return measureCanvas.getContext("2d");
}

export function fontForText(element: HTMLElement): string {
  const view = element.ownerDocument.defaultView;
  if (!view || typeof view.getComputedStyle !== "function") return "";
  const style = view.getComputedStyle(element);
  return `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
}

export function measureTextWidth(text: string, font: string): number {
  if (!text || !font) return 0;
  const context = textMeasureContext();
  if (!context) return 0;
  context.font = font;
  return context.measureText(text).width;
}

/** Width-aware one-line truncation. `middle` is SwiftUI's `.middle` Windows
 *  counterpart: it keeps the beginning and end visible and removes the middle. */
export function truncateTextToWidth(
  text: string,
  width: number,
  font: string,
  mode: TextTruncationMode,
  measure: (value: string) => number = (value) => measureTextWidth(value, font),
): string {
  if (!text) return "";
  if (width <= 0) return "";
  if (measure(text) <= width) return text;
  const ellipsis = "…";
  if (measure(ellipsis) > width) return "";
  const chars = Array.from(text);
  let low = 1;
  let high = Math.max(0, chars.length - 1);
  let best = "";
  while (low <= high) {
    const count = Math.floor((low + high + 1) / 2);
    const headCount = mode === "middle" ? Math.ceil(count / 2) : count;
    const tailCount = mode === "middle" ? Math.floor(count / 2) : 0;
    const candidate =
      chars.slice(0, headCount).join("") +
      ellipsis +
      (tailCount > 0 ? chars.slice(chars.length - tailCount).join("") : "");
    if (measure(candidate) <= width) {
      best = candidate;
      low = count + 1;
    } else {
      high = count - 1;
    }
  }
  return best || ellipsis;
}

export function TruncatedText(props: {
  text: string;
  mode: TextTruncationMode;
  className?: string | undefined;
  /** Shrink-to-fit popovers use their largest measured allocation; otherwise
   *  truncating the text would shrink the row and trigger further truncation. */
  stableWidth?: boolean | undefined;
}): React.JSX.Element {
  const ref = useRef<HTMLSpanElement>(null);
  const stableWidthRef = useRef(0);
  const [rendered, setRendered] = useState(props.text);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    if (!props.stableWidth) stableWidthRef.current = 0;
    const update = () => {
      const measuredWidth = element.clientWidth;
      if (props.stableWidth && measuredWidth > stableWidthRef.current) {
        stableWidthRef.current = measuredWidth;
      }
      const width = props.stableWidth ? stableWidthRef.current : measuredWidth;
      const font = width > 0 ? fontForText(element) : "";
      const next = width > 0 && font && measureTextWidth(props.text, font) > 0
        ? truncateTextToWidth(props.text, width, font, props.mode)
        : props.text;
      setRendered((current) => (current === next ? current : next));
    };
    update();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(update) : null;
    if (observer) observer.observe(element);
    return () => observer?.disconnect();
  }, [props.text, props.mode, props.stableWidth]);
  // SwiftUI truncation is purely visual: the full string stays in the
  // accessibility tree. Whenever the visible copy is truncated, the Windows
  // counterpart hides it from assistive technology and adds one visually
  // hidden copy of the complete text, so the announced label never loses its
  // middle. Untruncated text renders plainly, with no duplicate content.
  if (rendered === props.text) {
    return <span ref={ref} className={props.className}>{rendered}</span>;
  }
  return (
    <span ref={ref} className={props.className}>
      <span aria-hidden="true">{rendered}</span>
      <span className="text-truncation-a11y">{props.text}</span>
    </span>
  );
}
