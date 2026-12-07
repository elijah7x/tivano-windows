// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-07.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-66 readable file-mention rows: filename plus parent-folder detail,
// compressed as one row and middle-truncated like the frozen composer.

import { useLayoutEffect, useRef, useState } from "react";
import {
  fileMentionRowLayout,
  middleTruncateText,
} from "../../shared/fileMention";

let measureCanvas: HTMLCanvasElement | null = null;

function fontFor(el: HTMLElement): string {
  const win = el.ownerDocument.defaultView;
  if (!win) return "";
  const s = win.getComputedStyle(el);
  return (
    s.font ||
    `${s.fontStyle} ${s.fontVariant} ${s.fontWeight} ${s.fontSize} ${s.fontFamily}`
  );
}

function measureWithFont(text: string, font: string): number {
  const doc = typeof document === "undefined" ? null : document;
  if (!doc || typeof doc.createElement !== "function") return text.length * 7;
  measureCanvas ??= doc.createElement("canvas");
  const ctx = measureCanvas.getContext("2d");
  if (!ctx) return text.length * 7;
  ctx.font = font;
  return ctx.measureText(text).width;
}

interface RowLayoutState {
  readonly titleText: string;
  readonly detailText: string;
  readonly titleMaxWidth: number | null;
  readonly detailMaxWidth: number | null;
}

export function FileMentionRowText({
  title,
  detail,
}: {
  readonly title: string;
  readonly detail: string;
}) {
  const rootRef = useRef<HTMLSpanElement | null>(null);
  const titleRef = useRef<HTMLSpanElement | null>(null);
  const detailRef = useRef<HTMLSpanElement | null>(null);
  const [layout, setLayout] = useState<RowLayoutState>({
    titleText: title,
    detailText: detail,
    titleMaxWidth: null,
    detailMaxWidth: null,
  });

  useLayoutEffect(() => {
    let cancelled = false;
    let observer: ResizeObserver | null = null;

    const update = () => {
      const root = rootRef.current;
      const titleEl = titleRef.current;
      if (!root || !titleEl || cancelled) return;
      const rowWidth = root.clientWidth;
      if (rowWidth <= 0) return;
      const spacing = detail === "" ? 0 : 12;
      const titleFont = fontFor(titleEl);
      const detailEl = detailRef.current;
      const detailFont = detailEl ? fontFor(detailEl) : titleFont;
      const titleMeasure = (value: string) => measureWithFont(value, titleFont);
      const detailMeasure = (value: string) => measureWithFont(value, detailFont);
      const titleWidth = titleMeasure(title);
      const detailWidth = detail === "" ? 0 : detailMeasure(detail);
      const budget = fileMentionRowLayout(titleWidth, detailWidth, rowWidth, spacing);
      const next: RowLayoutState = {
        titleText: budget.fits
          ? title
          : middleTruncateText(title, budget.titleMaxWidth, titleMeasure),
        detailText:
          detail === "" || budget.fits
            ? detail
            : middleTruncateText(detail, budget.detailMaxWidth, detailMeasure),
        titleMaxWidth: budget.fits ? null : Math.max(0, budget.titleMaxWidth),
        detailMaxWidth: budget.fits ? null : Math.max(0, budget.detailMaxWidth),
      };
      setLayout((previous) =>
        previous.titleText === next.titleText &&
        previous.detailText === next.detailText &&
        previous.titleMaxWidth === next.titleMaxWidth &&
        previous.detailMaxWidth === next.detailMaxWidth
          ? previous
          : next,
      );
    };

    update();
    const root = rootRef.current;
    if (root && typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(update);
      observer.observe(root);
    }
    const fonts = root?.ownerDocument.fonts;
    if (fonts) {
      fonts.ready.then(() => {
        if (!cancelled) update();
      }).catch(() => undefined);
    }
    return () => {
      cancelled = true;
      observer?.disconnect();
    };
  }, [title, detail]);

  return (
    <span className="suggest-file-text" ref={rootRef}>
      <span
        className={"suggest-name" + " suggest-middle"}
        ref={titleRef}
        style={
          layout.titleMaxWidth === null
            ? undefined
            : { maxWidth: `${layout.titleMaxWidth}px` }
        }
      >
        {layout.titleText}
      </span>
      {detail !== "" ? (
        <span
          className={"suggest-detail" + " suggest-middle"}
          ref={detailRef}
          style={
            layout.detailMaxWidth === null
              ? undefined
              : { maxWidth: `${layout.detailMaxWidth}px` }
          }
        >
          {layout.detailText}
        </span>
      ) : null}
    </span>
  );
}
