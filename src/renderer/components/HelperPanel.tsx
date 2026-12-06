// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-06.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F25 helper panel — frozen SubagentPanel/PlacedPanel bounded port: a
// small floating panel over the chat pane with the helper's own
// timeline + composer. The head strip is the drag handle: drag
// anywhere in the pane (clamped inside), release snaps to the nearest
// dock corner with the frozen 56px slack; a corner on a side reserves
// that width from the chat column only while the pane is wide enough
// to type in (frozen sitsBesideComposer), otherwise the panel just
// overlays a top corner. The bottom-right grip resizes it; the fitted
// size persists in settings (frozen AppSettings.panelSize). One panel
// at a time — helpers are per-parent and only the selected parent's
// shows, so the frozen stack depth is honestly 1.

import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { ChatThread, Message, Settings } from "../../shared/types";
import { useT } from "../locale";
import { SettledMarkdown, type MarkdownLabels } from "../markdown";
import {
  mdCoordEntry,
  mdCoordMapFor,
  releaseMdCoordThread,
  retainMdCoordThread,
  touchMdCoordThread,
} from "../markdownCoordinatorCache";
import { clientStore, tryCall } from "../client";
import { watchSelectionResidue } from "../selectionRepaint";
import { translateNotice } from "../i18n";
import { ApprovalCard } from "./ApprovalCard";
import { QuestionCard } from "./QuestionCard";
import { ToolMsgRow, WorkingIndicator } from "./WorkingIndicator";
import { hydraPanelDragBegun } from "./HydraPanel";
import {
  HELPER_PANEL_GAP,
  HELPER_PANEL_INSET,
  HELPER_PANEL_MIN_COMPOSER_WIDTH,
  HELPER_PANEL_MIN_HEIGHT,
  HELPER_PANEL_MIN_WIDTH,
  HELPER_PANEL_SIDE_MARGIN,
  HELPER_POP_TITLE_STEP,
  helperPanelSizeForPane,
  type HelperPopPlacement,
} from "../../shared/helperPopLayout";

// Frozen SubagentPanelLayout constants.
const MIN_W = HELPER_PANEL_MIN_WIDTH;
const MIN_H = HELPER_PANEL_MIN_HEIGHT;
const GAP = HELPER_PANEL_GAP;
const SIDE_MARGIN = HELPER_PANEL_SIDE_MARGIN;
const SLACK = 56;
const MIN_COMPOSER_W = HELPER_PANEL_MIN_COMPOSER_WIDTH;
const INSET = HELPER_PANEL_INSET;

export type Corner = "tl" | "tr" | "bl" | "br";
const sideOf = (c: Corner): "left" | "right" => (c === "tl" || c === "bl" ? "left" : "right");
const isTop = (c: Corner): boolean => c === "tl" || c === "tr";

export function HelperPanel(props: {
  thread: ChatThread;
  parentTitle: string;
  readOnly: boolean;
  /** Snapshot settings — showReasoning/showsWorkingCard reach the
   *  shared WorkingIndicator (frozen ThreadTimeline parity). */
  settings?: Settings | undefined;
  /** settings.helperPanelSize — the user's dragged size, if any. */
  size?: { width: number; height: number } | undefined;
  /** Docked placement while the chat column must keep clear of it:
   *  the panel's side and the width it needs (panel + frozen gap);
   *  null = the panel merely overlays a corner. */
  onDock: (dock: { side: "left" | "right"; px: number } | null) => void;
  onClose: () => void;
  /** P2-40 "One per sub-agent": an auto-popped panel seeds a spread
   *  corner instead of stacking on "tr" — and cascadeIndex nudges
   *  repeats of that corner toward the pane's middle so each panel
   *  stays reachable. */
  initialCorner?: Corner | undefined;
  cascadeIndex?: number | undefined;
  /** Pure auto-pop placement for this panel while it has not been
   *  dragged manually. Coordinates share this panel's offsetParent. */
  placement?: HelperPopPlacement | undefined;
  /** Overlay-safe vertical chrome measurements in the layer's coordinates. */
  chromeTop?: number | undefined;
  composerBottom?: number | undefined;
  /** Auto-popped panels overlay the pane like the frozen floats. Their
   *  automatic side room is owned by the pop layer; after a manual drag
   *  they report the side they actually occupy back to that layer. */
  overlay?: boolean;
  /** Automatic pops in a one-sided pane stay in their reserved column;
   *  a drag may choose top/bottom but cannot snap across the chat. */
  lockSide?: "left" | "right" | undefined;
  /** Automatic-pop layers coordinate same-side slots. The panel reports the
   *  corner chosen when the user drops it (and null when it unmounts) so the
   *  layer can re-slot every panel instead of letting one hide another. */
  onUserDockCorner?: ((corner: Corner | null) => void) | undefined;
  /** P2-32: false while the owning chat column is retained hidden behind
   *  another thread. */
  active?: boolean | undefined;
}): React.JSX.Element {
  const t = useT();
  const { thread, parentTitle, readOnly, onClose } = props;
  const [draft, setDraft] = useState("");
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [pane, setPane] = useState({ w: 0, h: 0 });
  const [corner, setCorner] = useState<Corner>(props.initialCorner ?? "tr");
  const [held, setHeld] = useState<{ x: number; y: number } | null>(null);
  const [sizeDrag, setSizeDrag] = useState<{ w: number; h: number } | null>(null);
  const [userDocked, setUserDocked] = useState(false);
  const userDockCornerRef = useRef(props.onUserDockCorner);
  // P2-32: helper timelines use the same per-thread incremental parse
  // coordinators as the main chat. A streaming helper no longer reparses
  // its whole reply for every visible 90 ms flush, and the state survives
  // panel close/reopen while the thread remains in the small cache.
  const mdMap = useMemo(() => mdCoordMapFor(thread.id), [thread.id]);
  const [, mdBump] = useReducer((x: number) => x + 1, 0);
  const mdCoordFor = (id: string) => mdCoordEntry(mdMap, id, () => mdBump());
  useEffect(() => {
    retainMdCoordThread(thread.id, mdMap);
    return () => releaseMdCoordThread(thread.id, mdMap);
  }, [thread.id, mdMap]);
  const mdLabels: MarkdownLabels = {
    copy: t("Copy"),
    copied: t("Copied"),
  };

  // P2-32: a mounted helper panel is visible alongside its parent only when
  // that parent column itself is active. Hidden retained columns leave helper
  // streams on the shared one-second off-screen cadence.
  useEffect(() => {
    if (props.active === false) return;
    touchMdCoordThread(thread.id);
    clientStore.noteTimelineShown(thread.id, true);
    return () => clientStore.noteTimelineShown(thread.id, false);
  }, [thread.id, props.active]);

  useEffect(() => {
    userDockCornerRef.current = props.onUserDockCorner;
  });
  useEffect(() => {
    if (userDocked) userDockCornerRef.current?.(corner);
  }, [corner, userDocked]);

  const placementCorner = props.placement?.corner;
  useEffect(() => {
    if (!userDocked && placementCorner) setCorner(placementCorner);
  }, [placementCorner, userDocked]);

  // A narrow one-sided lock is display-only. Keep `corner` as the user's
  // chosen dock so widening the pane can restore that choice instead of
  // mistaking the temporary locked corner for a new manual drag.
  const displayCorner: Corner =
    props.lockSide && sideOf(corner) !== props.lockSide
      ? (`${isTop(corner) ? "t" : "b"}${props.lockSide === "left" ? "l" : "r"}` as Corner)
      : corner;

  const busy =
    thread.turn?.status === "running" ||
    thread.turn?.status === "waiting-approval";

  // Measure the pane the panel floats inside (its offsetParent).
  useEffect(() => {
    const paneEl = rootRef.current?.offsetParent as HTMLElement | null;
    if (!paneEl) return;
    const read = () => setPane({ w: paneEl.clientWidth, h: paneEl.clientHeight });
    read();
    const ro = new ResizeObserver(read);
    ro.observe(paneEl);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const el = timelineRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [thread.messages.length, thread.turn?.seq]);

  // P2-34: same selection-residue repaint as the main timeline.
  useEffect(() => {
    const el = timelineRef.current;
    if (!el) return;
    return watchSelectionResidue(el);
  }, []);

  const fitted = helperPanelSizeForPane(pane.w, pane.h, props.size);
  const safeTop = props.overlay === true ? (props.chromeTop ?? 0) + INSET : INSET;
  const safeBottom = props.overlay === true ? (props.composerBottom ?? 0) + INSET : INSET;
  const maxLiveHeight = Math.max(MIN_H, pane.h - safeTop - safeBottom);
  const w = sizeDrag
    ? Math.min(Math.max(sizeDrag.w, MIN_W), Math.max(MIN_W, pane.w - 2 * SIDE_MARGIN))
    : (props.placement?.width ?? fitted.width);
  const h = sizeDrag
    ? Math.min(Math.max(sizeDrag.h, MIN_H), maxLiveHeight)
    : (props.placement?.height ?? fitted.height);
  const beside = pane.w - 2 * SIDE_MARGIN - w - GAP >= MIN_COMPOSER_W;

  // Docked origins: beside the chat column at pane corners when wide;
  // an overlay too narrow still uses the measured corner above the composer.
  const docked = (c: Corner): { x: number; y: number } => ({
    x: sideOf(c) === "left" ? SIDE_MARGIN : pane.w - SIDE_MARGIN - w,
    y: isTop(c) || (!beside && props.overlay !== true)
      ? safeTop
      : pane.h - safeBottom - h,
  });
  const clamped = (o: { x: number; y: number }) => ({
    x: Math.min(Math.max(o.x, INSET), Math.max(INSET, pane.w - w - INSET)),
    y: Math.min(Math.max(o.y, safeTop), Math.max(safeTop, pane.h - safeBottom - h)),
  });
  /** Nearest dock corner with the frozen slack hysteresis. */
  const dockCorner = (origin: { x: number; y: number }): Corner => {
    const cx = origin.x + w / 2;
    const cy = origin.y + h / 2;
    const mx = pane.w / 2;
    const tops = docked("tl").y;
    const bots = docked("bl").y;
    const my = (tops + bots + h) / 2;
    const freeSide =
      cx - mx < -SLACK ? "left" : cx - mx >= SLACK ? "right" : sideOf(displayCorner);
    const side = props.lockSide ?? freeSide;
    const top =
      cy - my < -SLACK ? true : cy - my >= SLACK ? false : isTop(displayCorner);
    return ((top ? "t" : "b") + (side === "left" ? "l" : "r")) as Corner;
  };

  // The chat column reserves a manually docked helper's room on its
  // docked side while the pane leaves a box worth typing in. Automatic
  // pops normally let their layer calculate that room from the pure
  // placement, but once one is dragged it reports the corner side the
  // user actually chose so the reservation can move with it.
  const dock: { side: "left" | "right"; px: number } | null =
    beside && (props.overlay === true ? userDocked : !held)
      ? { side: sideOf(displayCorner), px: w + GAP + (props.overlay === true ? SIDE_MARGIN : 0) }
      : null;
  useEffect(() => {
    props.onDock(dock);
    return () => props.onDock(null);
  }, [dock === null ? null : `${dock.side}:${dock.px}`]);

  // Auto-popped panels follow the layer's coordinated placement both before
  // and after a drag; `held` alone owns the in-progress pointer position.
  // The non-overlay fallback still cascades repeated corners, using the title
  // strip height so a lower panel never covers the previous panel's controls.
  const cascade = (props.cascadeIndex ?? 0) * HELPER_POP_TITLE_STEP;
  const cascadeX = props.overlay === true ? 0 : sideOf(displayCorner) === "right" ? -cascade : cascade;
  const auto = props.overlay === true ? props.placement : undefined;
  const pos = held
    ? clamped(held)
    : auto
      ? clamped({ x: auto.x, y: auto.y })
      : clamped({
          x: docked(displayCorner).x + cascadeX,
          y: docked(displayCorner).y + (isTop(displayCorner) ? cascade : -cascade),
        });

  const dragStart = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest("button")) return;
    const paneEl = rootRef.current?.offsetParent as HTMLElement | null;
    if (!paneEl) return;
    const rect = paneEl.getBoundingClientRect();
    const dx = e.clientX - rect.left - pos.x;
    const dy = e.clientY - rect.top - pos.y;
    let moved = false;
    const move = (ev: PointerEvent) => {
      if (hydraPanelDragBegun(ev.clientX - e.clientX, ev.clientY - e.clientY)) moved = true;
      if (moved) setHeld({ x: ev.clientX - rect.left - dx, y: ev.clientY - rect.top - dy });
    };
    const up = (ev: PointerEvent) => {
      const o = { x: ev.clientX - rect.left - dx, y: ev.clientY - rect.top - dy };
      setHeld(null);
      if (moved) {
        const nextCorner = dockCorner(clamped(o));
        setCorner(nextCorner);
        setUserDocked(true);
        userDockCornerRef.current?.(nextCorner);
      }
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const gripStart = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const sw = w;
    const sh = h;
    const sx = e.clientX;
    const sy = e.clientY;
    const move = (ev: PointerEvent) =>
      setSizeDrag({ w: sw + ev.clientX - sx, h: sh + ev.clientY - sy });
    const up = (ev: PointerEvent) => {
      const fitted = {
        width: Math.round(Math.min(Math.max(sw + ev.clientX - sx, MIN_W), Math.max(MIN_W, pane.w - 2 * SIDE_MARGIN))),
        height: Math.round(Math.min(Math.max(sh + ev.clientY - sy, MIN_H), maxLiveHeight)),
      };
      setSizeDrag(null);
      tryCall("settings:set", { helperPanelSize: fitted });
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const send = () => {
    const text = draft.trim();
    if (!text || readOnly) return;
    setDraft("");
    // Frozen parity: a prompt into a busy helper queues behind its turn.
    tryCall(busy ? "followUps:enqueue" : "turns:send", {
      threadId: thread.id,
      text,
    });
  };

  const mdFor = (m: Message): React.ReactNode => {
    if (m.status !== "streaming") {
      const coord = mdMap.get(m.id);
      if (coord) {
        coord.dispose();
        mdMap.delete(m.id);
      }
      return <SettledMarkdown source={m.content} labels={mdLabels} />;
    }
    return mdCoordFor(m.id).parse(m.content, mdLabels, null);
  };

  const renderMessage = (m: Message): React.JSX.Element | null => {
    if (m.role === "system")
      return (
        <div key={m.id} className="msg system">
          {translateNotice(t, m.content)}
        </div>
      );
    // Frozen TimelineGroup.build: thinking never renders as a row — it
    // only lives behind the running indicator's chevron below.
    if (m.kind === "reasoning") return null;
    if (m.kind === "tool" && m.tool) {
      // Frozen: running tools fold into the indicator's chevron.
      if (thread.turn?.status === "running" && m.turnId === thread.turn.id)
        return null;
      return <ToolMsgRow key={m.id} m={m} />;
    }
    if (m.kind === "notice") {
      const lv = m.noticeLevel ?? "info";
      return (
        <div key={m.id} className={`msg notice-row lv-${lv}`}>
          <span className="notice-glyph" aria-hidden="true">
            {lv === "error" ? "⛔" : lv === "warning" ? "⚠" : "ⓘ"}
          </span>
          <span className="notice-text">{translateNotice(t, m.content)}</span>
        </div>
      );
    }
    return (
      <div key={m.id} className={`msg ${m.role} ${m.status}`}>
        {m.role === "assistant" ? (
          <div className="md">
            {mdFor(m)}
          </div>
        ) : (
          m.content
        )}
        {m.status === "streaming" && <span className="dots" aria-hidden="true" />}
      </div>
    );
  };

  return (
    <div
      ref={rootRef}
      className={`helper-panel float${held ? " held" : ""}`}
      role="complementary"
      aria-label={t("Helper")}
      style={{
        left: pos.x,
        top: pos.y,
        width: w,
        height: h,
        zIndex: held ? 1000 : props.placement?.zIndex,
      }}
      data-corner={displayCorner}
      data-dock-side={dock?.side ?? ""}
    >
      <div
        className="helper-head"
        onPointerDown={dragStart}
        title={t("Drag to move")}
      >
        <div className="helper-head-text">
          <span className="helper-title">{thread.title}</span>
          <span className="helper-sub">
            {thread.hydraHead
              ? `${t("Sub-agent")} · ${parentTitle}`
              : `${t("Helper for")} ${parentTitle}`}
          </span>
        </div>
        {busy && (
          <button
            type="button"
            className="helper-stop"
            title={t("Stop turn")}
            onClick={() => tryCall("turns:cancel", { threadId: thread.id })}
          >
            ■
          </button>
        )}
        <button
          type="button"
          className="helper-close"
          title={thread.hydraHead ? t("Dismiss") : t("Move to sidebar")}
          aria-label={thread.hydraHead ? t("Dismiss") : t("Move to sidebar")}
          onClick={onClose}
        >
          ×
        </button>
      </div>
      <div className="helper-timeline" ref={timelineRef} role="log" aria-live="polite" data-chat-id={thread.id}>
        {thread.messages.map(renderMessage)}
        {thread.turn?.status === "running" && (
          <WorkingIndicator
            thread={thread}
            turn={thread.turn}
            showsCard={props.settings?.showsWorkingCard !== false}
            showReasoning={props.settings?.showReasoning === true}
          />
        )}
        {thread.turn?.approval && (
          <ApprovalCard threadId={thread.id} approval={thread.turn.approval} />
        )}
        {thread.turn?.question && (
          <QuestionCard threadId={thread.id} question={thread.turn.question} />
        )}
      </div>
      {(thread.followUps?.length ?? 0) > 0 && (
        <div className="helper-queue">
          {t("Queued")} ({thread.followUps!.length}): {thread.followUps![0]!.text}
        </div>
      )}
      <div className="helper-composer">
        <textarea
          value={draft}
          rows={2}
          disabled={readOnly}
          placeholder={busy ? t("Queue a message…") : t("Message the helper…")}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              send();
            }
          }}
        />
        <button type="button" disabled={readOnly || !draft.trim()} onClick={send}>
          {busy ? t("Queue") : t("Send")}
        </button>
      </div>
      <div
        className="helper-grip"
        role="separator"
        aria-label={t("Resize panel")}
        title={t("Resize panel")}
        onPointerDown={gripStart}
      />
    </div>
  );
}
