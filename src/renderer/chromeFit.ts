// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-08.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Chrome-fit measurement for the Windows counterpart of
// Tivano/UI/Chrome/WindowChrome.swift at macOS tag v3.2.2.

export const CHROME_FIT_MAX_LEVEL = 4;

export type ChromeFitLevel = 0 | 1 | 2 | 3 | 4;

export type ChromeFitRect = {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
};

export type ChromeCaptionMetrics = {
  x: number;
  width: number;
  height: number;
};

export function chromeFitClassName(level: ChromeFitLevel): string {
  return level === 0 ? "" : ` chrome-fit-${level}`;
}

export function applyChromeFitLevel(root: HTMLElement, level: ChromeFitLevel): void {
  for (let i = 1; i <= CHROME_FIT_MAX_LEVEL; i++) {
    if (i === level) root.classList.add(`chrome-fit-${i}`);
    else root.classList.remove(`chrome-fit-${i}`);
  }
}

export function firstFittingChromeFitLevel(
  fits: (level: ChromeFitLevel) => boolean,
): ChromeFitLevel {
  for (let level = 0; level <= CHROME_FIT_MAX_LEVEL; level++) {
    if (fits(level as ChromeFitLevel)) return level as ChromeFitLevel;
  }
  return CHROME_FIT_MAX_LEVEL as ChromeFitLevel;
}

export function rectCrossesCaption(
  rect: ChromeFitRect,
  caption: ChromeCaptionMetrics,
): boolean {
  if (rect.width <= 0 || rect.height <= 0) return false;
  if (rect.bottom <= 0 || rect.top >= caption.height) return false;
  return rect.right > caption.x + 0.5 && rect.left < caption.x + caption.width - 0.5;
}

export function anyRectCrossesCaption(
  rects: readonly ChromeFitRect[],
  caption: ChromeCaptionMetrics,
): boolean {
  return rects.some((rect) => rectCrossesCaption(rect, caption));
}

export function readCaptionMetrics(win: Window): ChromeCaptionMetrics {
  const fallback = { x: win.innerWidth, width: 0, height: 44 };
  const doc = win.document;
  if (!doc?.body || typeof doc.createElement !== "function") return fallback;
  const probe = doc.createElement("div");
  probe.style.cssText =
    "position:fixed;left:env(titlebar-area-x,0px);top:0;width:env(titlebar-area-width,100vw);height:env(titlebar-area-height,0px);visibility:hidden;pointer-events:none";
  doc.body.appendChild(probe);
  try {
    const rect = probe.getBoundingClientRect();
    const measuredX = rect.width > 0 && Number.isFinite(rect.right) && rect.right > 0;
    const x = measuredX ? rect.right : fallback.x;
    return {
      x,
      width: Math.max(0, win.innerWidth - x),
      height: rect.height > 0 ? rect.height : fallback.height,
    };
  } finally {
    if (probe.parentNode) probe.parentNode.removeChild(probe);
    else probe.remove?.();
  }
}

export function subscribeCaptionGeometryChange(win: Window, listener: () => void): () => void {
  const nav = win.navigator as (Navigator & { windowControlsOverlay?: unknown }) | undefined;
  if (!nav || typeof nav !== "object") return () => {};
  const overlayValue = nav.windowControlsOverlay;
  if (!overlayValue || typeof overlayValue !== "object") return () => {};
  const overlay = overlayValue as EventTarget;
  if (typeof overlay.addEventListener !== "function" || typeof overlay.removeEventListener !== "function") {
    return () => {};
  }
  overlay.addEventListener("geometrychange", listener);
  return () => overlay.removeEventListener("geometrychange", listener);
}

const popoverSelector =
  "[role='menu'], [role='dialog'], .openin-menu, .toolbox-pop, .hydra-mark-pop";

export function headerControlRects(header: HTMLElement): ChromeFitRect[] {
  const rows: ChromeFitRect[] = [];
  for (const el of Array.from(header.querySelectorAll<HTMLElement>("button, .badge"))) {
    if (el.closest(popoverSelector)) continue;
    const rect = el.getBoundingClientRect();
    rows.push({
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height,
    });
  }
  return rows;
}

export function headerControlsOverlapCaption(
  header: HTMLElement,
  caption: ChromeCaptionMetrics,
): boolean {
  return anyRectCrossesCaption(headerControlRects(header), caption);
}
