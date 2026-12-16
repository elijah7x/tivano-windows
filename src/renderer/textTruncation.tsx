// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-16.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app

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
  return <span ref={ref} className={props.className}>{rendered}</span>;
}
