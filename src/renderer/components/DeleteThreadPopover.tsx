// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-18.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-18 (frozen Tivano for macOS v3.4.0 SidebarView.deletePopover /
// AppModel.delete(_:removeWorktree:)): thread deletion asks beside the row,
// preserving the source checkout unless the explicit worktree choice is used.

import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import {
  anchorPopover,
  sameAnchorRect,
  type AnchorRect,
  type PopoverSize,
  type ViewportBounds,
} from "../../shared/popoverAnchor";
import { useT } from "../locale";
import { PopoverDivider, PopoverItem, PopoverMenu } from "./ChromeControls";

const DEFAULT_POPOVER_SIZE: PopoverSize = { width: 292, height: 176 };
const VIEWPORT_MARGIN = 8;
const ANCHOR_GAP = 8;

function readViewport(): ViewportBounds {
  if (typeof window === "undefined") return { width: 1280, height: 800 };
  return { width: window.innerWidth, height: window.innerHeight };
}

export interface DeleteThreadPopoverProps {
  threadId: string;
  threadTitle: string;
  hasWorktree: boolean;
  anchor: AnchorRect;
  getAnchorRect?: (() => { anchor: AnchorRect; visible: boolean } | null) | undefined;
  scrollContainer?: HTMLElement | null | undefined;
  readOnly?: boolean | undefined;
  onDelete: (removeWorktree: boolean) => void;
  onCancel: (restoreFocus: boolean) => void;
}

export function DeleteThreadPopover(
  props: DeleteThreadPopoverProps,
): React.JSX.Element {
  const t = useT();
  const titleId = useId();
  const descId = useId();
  const popRef = useRef<HTMLDivElement>(null);
  const deleteBtnRef = useRef<HTMLButtonElement>(null);
  const worktreeBtnRef = useRef<HTMLButtonElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const [liveAnchor, setLiveAnchor] = useState<AnchorRect>(props.anchor);
  const [measuredSize, setMeasuredSize] = useState<PopoverSize | null>(null);
  const [viewport, setViewport] = useState<ViewportBounds>(readViewport);

  useEffect(() => {
    setLiveAnchor(props.anchor);
  }, [props.threadId, props.anchor]);

  useLayoutEffect(() => {
    const el = popRef.current;
    if (!el) return;
    const measure = (): void => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return;
      setMeasuredSize((prev) =>
        prev &&
        Math.abs(prev.width - r.width) < 0.5 &&
        Math.abs(prev.height - r.height) < 0.5
          ? prev
          : { width: r.width, height: r.height },
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [props.threadId, props.hasWorktree, liveAnchor, viewport]);

  // Cancel is the safe initial focus, as in the frozen confirmation popover.
  useEffect(() => {
    cancelBtnRef.current?.focus();
  }, [props.threadId]);

  useEffect(() => {
    const sync = (): void => {
      const vp = readViewport();
      setViewport((prev) =>
        prev.width === vp.width && prev.height === vp.height ? prev : vp,
      );
      const next = props.getAnchorRect?.();
      if (next === undefined) return;
      if (!next || !next.visible) {
        props.onCancel(false);
        return;
      }
      setLiveAnchor((prev) => (sameAnchorRect(prev, next.anchor) ? prev : next.anchor));
    };
    const scroller = props.scrollContainer;
    scroller?.addEventListener("scroll", sync, { passive: true });
    window.addEventListener("resize", sync);
    return () => {
      scroller?.removeEventListener("scroll", sync);
      window.removeEventListener("resize", sync);
    };
  }, [props.scrollContainer, props.getAnchorRect, props.onCancel]);

  useEffect(() => {
    const onDown = (e: MouseEvent): void => {
      const target = e.target as Node | null;
      if (!target || popRef.current?.contains(target)) return;
      props.onCancel(false);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        props.onCancel(true);
        return;
      }
      if (e.key !== "Tab" || !popRef.current) return;
      const focusable = [deleteBtnRef.current, worktreeBtnRef.current, cancelBtnRef.current]
        .filter((b): b is HTMLButtonElement => !!b && !b.disabled);
      if (focusable.length === 0) return;
      const idx = focusable.indexOf(document.activeElement as HTMLButtonElement);
      e.preventDefault();
      const nextIdx = e.shiftKey
        ? (idx <= 0 ? focusable.length - 1 : idx - 1)
        : (idx === -1 || idx >= focusable.length - 1 ? 0 : idx + 1);
      focusable[nextIdx]!.focus();
    };
    const onBlur = (): void => props.onCancel(false);
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [props.onCancel]);

  const pos = anchorPopover({
    anchor: liveAnchor,
    popover: measuredSize ?? DEFAULT_POPOVER_SIZE,
    viewport,
    preferredSide: "trailing",
    gap: ANCHOR_GAP,
    margin: VIEWPORT_MARGIN,
  });
  const note = t(
    "Deleting “%@” removes it and its sub-agents permanently. Files in the project stay untouched.",
    props.threadTitle,
  );

  return (
    <PopoverMenu
      ref={popRef}
      id="thread-delete-popover"
      className="thread-delete-pop"
      role="alertdialog"
      aria-modal="false"
      aria-labelledby={titleId}
      aria-describedby={descId}
      data-thread-id={props.threadId}
      data-side={pos.side}
      style={{
        left: pos.left,
        top: pos.top,
        maxWidth: pos.maxWidth,
        maxHeight: pos.maxHeight,
      }}
    >
      <div id={titleId} className="thread-delete-title">
        {t("Delete this thread?")}
      </div>
      <div id={descId} className="thread-delete-note">
        {note}
      </div>
      <PopoverDivider />
      <PopoverItem
        ref={deleteBtnRef}
        className="thread-delete-btn"
        destructive
        disabled={props.readOnly === true}
        title={t("Delete thread")}
        onClick={() => props.onDelete(false)}
      />
      {props.hasWorktree && (
        <PopoverItem
          ref={worktreeBtnRef}
          className="thread-delete-btn"
          destructive
          disabled={props.readOnly === true}
          title={t("Delete thread and worktree")}
          onClick={() => props.onDelete(true)}
        />
      )}
      <PopoverItem
        ref={cancelBtnRef}
        className="thread-delete-btn"
        title={t("Cancel")}
        onClick={() => props.onCancel(true)}
      />
    </PopoverMenu>
  );
}
