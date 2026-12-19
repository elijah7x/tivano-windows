// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-11-28.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Shared React hook for stable button-anchored popovers. Captures the initial
// anchor and layout pass before paint and repositions only for real anchor
// movement, viewport resize, or size/constraint changes >= 0.5px.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type React from "react";
import { createPortal } from "react-dom";
import {
  anchorPopover,
  rectToAnchor,
  samePopoverPosition,
  stepAnchoredPopover,
  type AnchorRect,
  type AnchoredPopoverPosition,
  type PopoverAlign,
  type PopoverSide,
  type PopoverSize,
  type StablePopoverState,
  type ViewportBounds,
} from "../shared/popoverAnchor";

export function readViewportBounds(): ViewportBounds {
  if (
    typeof window === "undefined" ||
    typeof window.innerWidth !== "number" ||
    typeof window.innerHeight !== "number" ||
    !Number.isFinite(window.innerWidth) ||
    !Number.isFinite(window.innerHeight) ||
    window.innerWidth <= 0 ||
    window.innerHeight <= 0
  ) {
    return { width: 1280, height: 800 };
  }
  return { width: window.innerWidth, height: window.innerHeight };
}

export function anchoredPopoverStyle(
  pos: AnchoredPopoverPosition | null,
  extra?: React.CSSProperties,
): React.CSSProperties | undefined {
  if (!pos) return extra;
  return {
    ...extra,
    position: "fixed",
    left: pos.left,
    top: pos.top,
    right: "auto",
    bottom: "auto",
    maxWidth: pos.maxWidth,
    maxHeight: pos.maxHeight,
    transform: "none",
  };
}

export function anchoredPopoverPortal(children: React.ReactNode): React.ReactNode {
  if (typeof document === "undefined") return children;
  return createPortal(children, document.body);
}

export interface UseAnchoredPopoverOptions {
  open: boolean;
  /** Distinct target identity (e.g. threadId or trigger source). Changing this
   *  resets the captured anchor state for a fresh layout pass. */
  targetKey?: string | number | null | undefined;
  /** Initial anchor rect captured synchronously on open, or pointer point. */
  initialAnchor?: AnchorRect | null | undefined;
  /** Optional trigger element ref; used to read live bounds when getAnchorRect is omitted. */
  anchorRef?: React.RefObject<HTMLElement | null> | undefined;
  /** Live anchor reader. Returning null signals the anchor disappeared. */
  getAnchorRect?: (() => AnchorRect | null) | undefined;
  /** Estimated size for the pre-measurement fallback pass. */
  estimatedSize: PopoverSize;
  preferredSide: PopoverSide;
  align?: PopoverAlign | undefined;
  constrainSideHeight?: boolean | undefined;
  gap?: number | undefined;
  margin?: number | undefined;
  /** Per-surface width ceiling in px; combined with the viewport ceiling. */
  maxWidth?: number | undefined;
  /** Per-surface height ceiling in px; combined with the viewport ceiling. */
  maxHeight?: number | undefined;
  /** Scroll container whose scroll can move the anchor element. */
  scrollContainer?: HTMLElement | null | undefined;
  /** Called if getAnchorRect returns null while open. */
  onAnchorLost?: (() => void) | undefined;
  /** Content/layout token (e.g. expanded state, row count) that re-checks
   *  measured size synchronously in useLayoutEffect. */
  layoutKey?: unknown;
}

export function useAnchoredPopover<T extends HTMLElement = HTMLDivElement>(
  options: UseAnchoredPopoverOptions,
): {
  popRef: React.RefObject<T | null>;
  position: AnchoredPopoverPosition | null;
  syncPosition: () => void;
} {
  const popRef = useRef<T | null>(null);
  const stableRef = useRef<StablePopoverState | null>(null);
  const targetKeyRef = useRef<string | number | null | undefined>(undefined);
  const optsRef = useRef(options);

  useLayoutEffect(() => {
    // Commit-phase ref sync avoids render-time ref mutations under concurrent rendering
    // while keeping syncPosition identity stable for ResizeObserver/scroll listeners.
    optsRef.current = options;
  });

  const [posState, setPosState] = useState<{
    targetKey: string | number | null | undefined;
    position: AnchoredPopoverPosition;
  } | null>(null);

  const syncPosition = useCallback((): void => {
    const cur = optsRef.current;
    if (!cur.open) return;
    const el = popRef.current;
    if (!el) return;
    if (cur.targetKey !== targetKeyRef.current) {
      stableRef.current = null;
      targetKeyRef.current = cur.targetKey;
    }
    const liveAnchor = cur.getAnchorRect?.();
    if (liveAnchor === null) {
      cur.onAnchorLost?.();
      return;
    }
    let anchor = liveAnchor;
    if (anchor === undefined && cur.anchorRef?.current) {
      const triggerEl = cur.anchorRef.current;
      if (triggerEl.isConnected) {
        const tr = triggerEl.getBoundingClientRect();
        if (tr.width > 0 && tr.height > 0) anchor = rectToAnchor(tr);
      }
    }
    anchor = anchor ?? cur.initialAnchor ?? undefined;
    if (!anchor) return;
    const rect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
    const popoverSize: PopoverSize =
      rect && rect.width > 0 && rect.height > 0
        ? { width: rect.width, height: rect.height }
        : cur.estimatedSize;
    const nextState = stepAnchoredPopover(stableRef.current, {
      anchor,
      popover: popoverSize,
      viewport: readViewportBounds(),
      preferredSide: cur.preferredSide,
      align: cur.align,
      constrainSideHeight: cur.constrainSideHeight,
      gap: cur.gap,
      margin: cur.margin,
      maxWidth: cur.maxWidth,
      maxHeight: cur.maxHeight,
    });
    if (nextState === stableRef.current) return;
    stableRef.current = nextState;
    const key = cur.targetKey;
    setPosState((prev) =>
      prev && prev.targetKey === key && samePopoverPosition(prev.position, nextState.position)
        ? prev
        : { targetKey: key, position: nextState.position },
    );
  }, []);

  useLayoutEffect(() => {
    if (!options.open) {
      stableRef.current = null;
      targetKeyRef.current = undefined;
      if (posState !== null) setPosState(null);
      return;
    }
    if (options.targetKey !== targetKeyRef.current) {
      stableRef.current = null;
      targetKeyRef.current = options.targetKey;
    }
    syncPosition();
  });

  useEffect(() => {
    if (!options.open) return;
    let alive = true;
    const onSync = (): void => {
      if (alive) syncPosition();
    };

    const el = popRef.current;
    const observer =
      el && typeof ResizeObserver !== "undefined" ? new ResizeObserver(onSync) : null;
    if (el && observer) observer.observe(el);

    window.addEventListener("resize", onSync);
    const scroller = options.scrollContainer;
    scroller?.addEventListener("scroll", onSync, { passive: true });

    let frame: number | null = null;
    let fallbackTimer: ReturnType<typeof setInterval> | null = null;
    if (typeof window.requestAnimationFrame === "function") {
      const trackAnchor = (): void => {
        if (!alive) return;
        syncPosition();
        frame = window.requestAnimationFrame(trackAnchor);
      };
      frame = window.requestAnimationFrame(trackAnchor);
    } else {
      fallbackTimer = setInterval(onSync, 100);
    }

    if (typeof document !== "undefined" && document.fonts?.ready) {
      void document.fonts.ready.then(onSync);
    }

    return () => {
      alive = false;
      observer?.disconnect();
      window.removeEventListener("resize", onSync);
      scroller?.removeEventListener("scroll", onSync);
      if (frame !== null && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(frame);
      }
      if (fallbackTimer !== null) clearInterval(fallbackTimer);
    };
  }, [options.open, options.scrollContainer, options.targetKey, syncPosition]);

  const matchedPos =
    posState !== null && posState.targetKey === options.targetKey ? posState.position : null;

  const activePos =
    !options.open
      ? null
      : matchedPos ??
        (options.initialAnchor
          ? anchorPopover({
              anchor: options.initialAnchor,
              popover: options.estimatedSize,
              viewport: readViewportBounds(),
              preferredSide: options.preferredSide,
              align: options.align,
              constrainSideHeight: options.constrainSideHeight,
              gap: options.gap,
              margin: options.margin,
              maxWidth: options.maxWidth,
              maxHeight: options.maxHeight,
            })
          : null);

  return { popRef, position: activePos, syncPosition };
}
