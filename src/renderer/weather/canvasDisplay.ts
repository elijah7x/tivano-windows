// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-07.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
//
// What AppKit tells an NSView and Chromium tells nobody unless asked: the
// canvas's size in points and device pixels, and the effective appearance.

import type { Size } from "./coreAnimation";
import type { PortholeAppearance } from "./portholeWeatherView";

/**
 * Keeps the backing store at exactly one pixel per device pixel, also at 125%
 * and 150% scaling and when the window moves to another display. `onChange` runs
 * before the frame is painted, so drawing in it never shows a cleared canvas.
 */
export function observeCanvasSize(
  canvas: HTMLCanvasElement,
  onChange: (size: Size, scale: number) => void,
): () => void {
  const observer = new ResizeObserver((entries) => {
    const entry = entries[entries.length - 1];
    const points = entry?.contentBoxSize[0];
    const pixels = entry?.devicePixelContentBoxSize[0];
    if (!points || !pixels) return;
    if (canvas.width !== pixels.inlineSize) canvas.width = pixels.inlineSize;
    if (canvas.height !== pixels.blockSize) canvas.height = pixels.blockSize;
    const size = { width: points.inlineSize, height: points.blockSize };
    onChange(size, size.width > 0 ? pixels.inlineSize / size.width : 1);
  });
  observer.observe(canvas, { box: "device-pixel-content-box" });
  return () => observer.disconnect();
}

export function isDarkAppearance(): boolean {
  return document.documentElement.dataset.appearance === "dark";
}

/** Reports the appearance now and whenever it changes. */
export function observeAppearance(onChange: (appearance: PortholeAppearance) => void): () => void {
  const contrast = window.matchMedia("(prefers-contrast: more)");
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const report = (): void =>
    onChange({
      isDark: isDarkAppearance(),
      isHighContrast: contrast.matches,
      reduceMotion: motion.matches,
    });
  const observer = new MutationObserver(report);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-appearance"],
  });
  contrast.addEventListener("change", report);
  motion.addEventListener("change", report);
  report();
  return () => {
    observer.disconnect();
    contrast.removeEventListener("change", report);
    motion.removeEventListener("change", report);
  };
}
