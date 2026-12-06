// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-11-28.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F22: Hydra head strip — frozen HydraPanel parity, bounded. A lead
// thread lists its heads (roster colour, name, task, status); a head
// thread shows a banner with a way back to its lead. Heads never appear
// in the sidebar — this strip is their only surface. "Stop" routes
// through hydra:stop so the report honestly reads "stopped".
// P1-31: the strip's middle room drags it free of its dock (a press that
// never moved 2px stays a click), the head's name opens its chat, and a
// right-click anywhere on the panel opens the frozen panel menu.

import type React from "react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { personaAt } from "../../shared/hydraDelegation";
import type { HydraReview } from "../../shared/hydraReview";
import type { ChatThread } from "../../shared/types";
import { callApi, clientStore } from "../client";
import { useT } from "../locale";
import { HydraStaveBar } from "./HydraStaveBar";
import { MiniSpinner } from "./SpinnerCells";
import { CheckmarkSealIcon } from "./StatusIcons";

const hex = (n: number): string => `#${n.toString(16).padStart(6, "0")}`;

// P1-31 pure helpers — the drag slop, the clamp that keeps a floated
// panel grabbable on screen, the Continue gate shared by the row button
// and the context menu, and the frozen menu's row list.

/** Frozen PanelDragHandle slop: a press must travel 2px on EITHER axis
 *  to be a drag (`abs(w) >= slop || abs(h) >= slop`). */
export const HYDRA_PANEL_DRAG_SLOP = 2;

export function hydraPanelDragBegun(dx: number, dy: number): boolean {
  const s = HYDRA_PANEL_DRAG_SLOP;
  return Math.abs(dx) >= s || Math.abs(dy) >= s;
}

/** Keep a floated panel reachable: the top edge never leaves the
 *  viewport; on the remaining edges min(80, panel side) must stay
 *  inside so there is always a piece to grab. */
export function hydraPanelClamp(
  x: number,
  y: number,
  w: number,
  h: number,
  vw: number,
  vh: number,
): { x: number; y: number } {
  const minVisX = Math.min(80, w);
  const minVisY = Math.min(80, h);
  return {
    x: Math.min(Math.max(x, minVisX - w), Math.max(minVisX - w, vw - minVisX)),
    y: Math.min(Math.max(y, 0), Math.max(0, vh - minVisY)),
  };
}

/** Frozen continueFailedHydraHead gate, bounded: a failed or stopped
 *  head with its own copy continues; a shared-checkout head keeps no
 *  Continue. Upstream also waits out releasing copies and open jobs —
 *  the port tracks neither, so its gate is the visible two. */
export function hydraContinueEligible(
  info: NonNullable<ChatThread["hydraHead"]>,
  head: Pick<ChatThread, "worktreeDir">,
): boolean {
  return (
    (info.status === "stopped" || info.status === "failed") &&
    info.baseTree !== undefined &&
    head.worktreeDir !== undefined
  );
}

export type HydraPanelMenuItem =
  | "open"
  | "continue"
  | "stop"
  | "sep"
  | "dock"
  | "dismiss";

/** Frozen panelMenu order, port-adapted: the head's chat first, then
 *  its Continue/Stop under their gates, a divider only when head rows
 *  precede it, then the panel rows — Dock back when floating, and
 *  Dismiss when the host can hide the panel. Upstream's per-head
 *  pop-out rows have no port window to map to. */
export function hydraPanelMenuItems(opts: {
  hasHead: boolean;
  running: boolean;
  continueOk: boolean;
  floating: boolean;
  readOnly: boolean;
  hasDismiss: boolean;
}): HydraPanelMenuItem[] {
  const rows: HydraPanelMenuItem[] = [];
  if (opts.hasHead) rows.push("open");
  if (!opts.readOnly) {
    if (opts.continueOk) rows.push("continue");
    if (opts.running) rows.push("stop");
  }
  const panelRows: HydraPanelMenuItem[] = [];
  if (opts.floating) panelRows.push("dock");
  if (opts.hasDismiss) panelRows.push("dismiss");
  if (rows.length && panelRows.length) rows.push("sep");
  return [...rows, ...panelRows];
}

function statusLabel(
  status: "running" | "completed" | "stopped" | "failed",
  stopReason: "stalled" | undefined,
  t: (s: string) => string,
): string {
  switch (status) {
    case "running":
      return t("Working");
    case "completed":
      return t("Done");
    case "stopped":
      return stopReason === "stalled" ? t("Stalled") : t("Stopped");
    case "failed":
      return t("Failed");
  }
}

/** Frozen hydraWaitingStatus: a running head parked on the user shows
 *  the pending reason instead of "working" (approval beats question). */
function waitingLabel(
  head: ChatThread,
  t: (s: string) => string,
): string | null {
  if (head.hydraHead?.status !== "running") return null;
  if (head.turn?.approval?.status === "pending") return t("Awaiting approval");
  if (head.turn?.question?.status === "pending") return t("Awaiting your answer");
  return null;
}

/** F22 isolation: where an isolated head's work went — one honest word. */
function landingLabel(
  info: NonNullable<ChatThread["hydraHead"]>,
  t: (s: string) => string,
): string | null {
  if (info.landingPending === true) return t("Landing…");
  const l = info.landing;
  if (l) {
    if (l.files.length === 0 && !l.patchPath && !l.error) return t("changed nothing");
    if (l.patchPath) return t("patch kept");
    if (l.error && !l.files.length) return t("landing failed");
    if (l.conflicts.length) return `${t("landed")} · ${t("conflicts")}: ${l.conflicts.length}`;
    if (l.files.length) return `${t("landed")} ${l.files.length === 1 ? t("1 file") : `${l.files.length} ${t("files")}`}`;
  }
  if (info.copyKept === true) return t("copy kept");
  if (info.baseTree !== undefined && info.status === "running") return t("own copy");
  return null;
}

/** P1-38 frozen folding review card: one row naming the reviewer, the
 *  accepted/rejected counts, diff size and duration; it expands in place
 *  to each finding. */
export function HydraReviewCard(props: { review: HydraReview }): React.JSX.Element {
  const t = useT();
  const r = props.review;
  const parts: string[] = [];
  if (r.findingCount === 0) parts.push(t("No findings"));
  else parts.push(r.findingCount === 1 ? t("1 finding") : `${r.findingCount} ${t("findings")}`);
  if (r.accepted !== undefined) parts.push(`${r.accepted} ${t("accepted")}`);
  if (r.rejected !== undefined) parts.push(`${r.rejected} ${t("rejected")}`);
  parts.push(
    r.diffBytes >= 1024 ? `${Math.round(r.diffBytes / 1024)} KB ${t("diff")}` : `${r.diffBytes} B ${t("diff")}`,
  );
  parts.push(`${Math.max(1, Math.round(r.durationMs / 1000))} s`);
  const lines = r.findings
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^[\s\-*>#_]*Finding\s*\d/i.test(l));
  return (
    <details className="hydra-review">
      <summary>
        <span className="hydra-review-title">
          <CheckmarkSealIcon label={t("Independent review")} />
          {t("Independent review by %@", r.reviewer)}
        </span>
        <span className="hydra-review-meta">{parts.join(" · ")}</span>
      </summary>
      {lines.length ? (
        <ol className="hydra-review-findings">
          {lines.map((l, i) => (
            <li key={i}>{l.replace(/^[\s\-*>#_]*Finding\s*\d+\s*[:：]\s*/i, "")}</li>
          ))}
        </ol>
      ) : (
        <p className="codex-note">{t("The reviewer found no problems in this job's changes.")}</p>
      )}
    </details>
  );
}

export function HydraPanel(props: {
  thread: ChatThread;
  /** Every thread — heads are filtered out of the sidebar but live in
   *  the store; this strip is how they are reached. */
  threads: ChatThread[];
  readOnly?: boolean;
  /** Incremented when the user opens the panel from a toggle button so
   *  keyboard focus moves into the panel without stealing focus on auto-open. */
  focusSeq?: number | undefined;
  /** P1-31: the frozen Dismiss menu row — hides the docked panel while
   *  the heads keep working (ChatView owns the flag). */
  onDismiss?: () => void;
}): React.JSX.Element | null {
  const t = useT();
  const { thread } = props;
  // P1-31: null = docked in the chat column; set = floating at a
  // viewport point the drag carried it to (w/h keep its box + dock space).
  const [floatPos, setFloatPos] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; head: ChatThread | null } | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{
    px: number;
    py: number;
    ox: number;
    oy: number;
    w: number;
    moved: boolean;
  } | null>(null);
  const ownHead = thread.hydraHead;
  const heads = useMemo(
    () =>
      props.threads
        .filter((x) => x.hydraHead?.leadId === thread.id && !x.isArchived)
        .slice()
        .sort((a, b) => a.hydraHead!.spawnedAt - b.hydraHead!.spawnedAt),
    [props.threads, thread.id],
  );
  const lead = useMemo(
    () =>
      ownHead
        ? (props.threads.find((x) => x.id === ownHead.leadId) ?? null)
        : null,
    [props.threads, ownHead],
  );

  // P2-32: while the strip is mounted its heads are visible alongside the
  // lead chat, so their stream keeps the panel cadence rather than falling
  // into off-screen mode.
  const shownHeadKey = heads.map((h) => h.id).join("\0");
  useEffect(() => {
    const ids = shownHeadKey ? shownHeadKey.split("\0") : [];
    for (const id of ids) clientStore.noteTimelineShown(id, true);
    return () => {
      for (const id of ids) clientStore.noteTimelineShown(id, false);
    };
  }, [shownHeadKey]);

  // Frozen DotFieldSweep: when a head leaves "running", one wave of its
  // persona colour flows through the panel once. The prev-status map
  // keeps a restored panel (heads already done at mount) from firing.
  const prevStatus = useRef(new Map<string, string>());
  const [sweep, setSweep] = useState<{ id: string; tint: string } | null>(null);
  useEffect(() => {
    const prev = prevStatus.current;
    const done = heads.find(
      (h) =>
        prev.get(h.id) === "running" && h.hydraHead!.status !== "running",
    );
    for (const h of heads) prev.set(h.id, h.hydraHead!.status);
    if (!done) return;
    const persona = personaAt(done.hydraHead!.headIndex);
    setSweep({ id: done.id, tint: hex(persona.hex) });
    const timer = setTimeout(() => setSweep(null), 1200);
    return () => clearTimeout(timer);
  }, [heads]);

  // P1-31: the context menu is transient like the frozen popover —
  // Escape, an outside press, or a real scroll gesture closes it.
  useEffect(() => {
    if (!menu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setMenu(null);
      }
    };
    const onDown = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest(".hydra-menu")) setMenu(null);
    };
    const onScroll = () => setMenu(null);
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("wheel", onScroll, true);
    document.addEventListener("touchmove", onScroll, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("wheel", onScroll, true);
      document.removeEventListener("touchmove", onScroll, true);
    };
  }, [menu]);

  // P1-31: while floating, heads or review cards can still grow the
  // panel — keep the dock spacer at the panel's live height so a
  // re-dock never shifts the chat.
  const reviews = useMemo(() => thread.hydraReviews ?? [], [thread.hydraReviews]);
  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!floatPos || !el) return;
    const h = el.offsetHeight;
    if (h !== floatPos.h) setFloatPos((p) => (p ? { ...p, h } : p));
  }, [floatPos, heads, reviews]);

  // After the menu mounts, pull it back inside the viewport if its real
  // size (long localized labels) overflows an edge, and focus the first
  // row so arrow keys work immediately like a native context menu.
  const menuRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = menuRef.current;
    if (!menu || !el) return;
    const r = el.getBoundingClientRect();
    const overX = r.right - window.innerWidth;
    if (overX > 0) el.style.left = `${Math.max(8, menu.x - overX - 8)}px`;
    const overY = r.bottom - window.innerHeight;
    if (overY > 0) el.style.top = `${Math.max(8, menu.y - overY - 8)}px`;
    el.querySelector<HTMLElement>(".suggest-row")?.focus();
  }, [menu]);

  // A floated position and open menu belong to the thread they were
  // created on; a thread switch starts docked with no menu.
  const lastThreadRef = useRef(thread.id);
  const lastFocusSeq = useRef(0);
  if (lastThreadRef.current !== thread.id) {
    lastThreadRef.current = thread.id;
    lastFocusSeq.current = 0;
    setFloatPos(null);
    setMenu(null);
  }
  useEffect(() => {
    const seq = props.focusSeq ?? 0;
    if (seq > lastFocusSeq.current) {
      lastFocusSeq.current = seq;
      panelRef.current?.focus({ preventScroll: true });
    }
  }, [props.focusSeq]);

  // Re-clamp on window resize so a floated panel cannot be stranded
  // off-screen by the viewport shrinking under it.
  const floating = floatPos !== null;
  useEffect(() => {
    if (!floating) return;
    const onResize = () =>
      setFloatPos((p) =>
        p
          ? {
              ...p,
              ...hydraPanelClamp(
                p.x,
                p.y,
                p.w,
                p.h,
                window.innerWidth,
                window.innerHeight,
              ),
            }
          : p,
      );
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [floating]);

  if (ownHead) {
    const persona = personaAt(ownHead.headIndex);
    const waiting = waitingLabel(thread, t);
    return (
      <div className="hydra-strip" role="note">
        <span className="hydra-dot" style={{ background: hex(persona.hex) }} />
        <span className="hydra-strip-text">
          {t("A Hydra head working for the lead")} — {ownHead.name}
          {waiting && ` · ${waiting}`}
        </span>
        {lead && (
          <button
            className="hydra-back"
            data-selects-thread="true"
            onClick={() =>
              void callApi("threads:select", { id: lead.id }).catch(() => {})
            }
          >
            {t("Back to lead")}
          </button>
        )}
      </div>
    );
  }
  if (!heads.length && !reviews.length) {
    // A heads-empty gap unmounts the strip; a head spawning later must
    // reopen docked, not floating at a stale position with an old menu.
    if (floatPos !== null || menu !== null) {
      setFloatPos(null);
      setMenu(null);
    }
    return null;
  }

  const waitingCount = heads.filter((h) => waitingLabel(h, t) !== null).length;

  // P1-31: the drag surfaces — the title capsule and the middle room —
  // share one pointer tracker. A press records the strip's box; past the
  // 2px slop it floats and follows the pointer, clamped to the window.
  const onDragDown = (e: React.PointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    const rect = panelRef.current?.getBoundingClientRect();
    if (!rect) return;
    dragRef.current = {
      px: e.clientX,
      py: e.clientY,
      ox: rect.left,
      oy: rect.top,
      w: rect.width,
      moved: false,
    };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Stale pointerId (pointer already released) — move/up still apply.
    }
  };
  const onDragMove = (e: React.PointerEvent<HTMLElement>) => {
    const d = dragRef.current;
    if (!d) return;
    const dx = e.clientX - d.px;
    const dy = e.clientY - d.py;
    if (!d.moved && !hydraPanelDragBegun(dx, dy)) return;
    if (!d.moved) setMenu(null); // a drag starts: drop any open menu
    d.moved = true;
    const h = panelRef.current?.offsetHeight ?? 40;
    const c = hydraPanelClamp(
      d.ox + dx,
      d.oy + dy,
      d.w,
      h,
      window.innerWidth,
      window.innerHeight,
    );
    setFloatPos({ ...c, w: d.w, h });
  };
  const onDragUp = () => {
    dragRef.current = null;
  };
  const dragProps = {
    onPointerDown: onDragDown,
    onPointerMove: onDragMove,
    onPointerUp: onDragUp,
    onPointerCancel: onDragUp,
    // A double-click on a drag surface docks a floating panel.
    onDoubleClick: () => {
      setFloatPos(null);
      setMenu(null);
    },
    title: t("Drag to move"),
  };

  // The menu's head is re-resolved live: a head that finished between
  // the right-click and the click re-checks its own status instead of
  // firing a stale Stop.
  const menuHead = menu?.head
    ? (props.threads.find((x) => x.id === menu.head!.id) ?? menu.head)
    : null;
  const menuRows = menu
    ? hydraPanelMenuItems({
        hasHead: menuHead !== null,
        running: menuHead?.hydraHead?.status === "running",
        continueOk:
          menuHead !== null &&
          menuHead.hydraHead !== undefined &&
          hydraContinueEligible(menuHead.hydraHead, menuHead),
        floating: floatPos !== null,
        readOnly: props.readOnly === true,
        hasDismiss: props.onDismiss !== undefined,
      })
    : [];
  const menuHeadName = menuHead?.hydraHead?.name ?? t("this sub-agent");
  const runMenu = (item: HydraPanelMenuItem) => {
    const head = menuHead;
    setMenu(null);
    if (item === "open" && head)
      void callApi("threads:select", { id: head.id }).catch(() => {});
    else if (item === "continue" && head)
      void callApi("hydra:continue", { threadId: head.id }).catch(() => {});
    else if (item === "stop" && head)
      void callApi("hydra:stop", { threadId: head.id }).catch(() => {});
    else if (item === "dock") setFloatPos(null);
    else if (item === "dismiss") props.onDismiss?.();
  };
  const menuLabel = (item: HydraPanelMenuItem): string => {
    switch (item) {
      case "open":
        return t("Open %@'s chat", menuHeadName);
      case "continue":
        return t("Continue sub-agent");
      case "stop":
        return t("Stop %@", menuHeadName);
      case "dock":
        return t("Dock the panel");
      case "dismiss":
        return t("Dismiss the panel; sub-agents keep working");
      default:
        return "";
    }
  };
  return (
    <>
      {/* A detached panel leaves its dock's space behind so the chat
          does not jump when it lifts. */}
      {floatPos && <div aria-hidden="true" style={{ height: floatPos.h }} />}
      <div
        ref={panelRef}
        className={`hydra-panel${floatPos ? " floating" : ""}`}
        tabIndex={-1}
      style={
        floatPos
          ? { position: "fixed", left: floatPos.x, top: floatPos.y, width: floatPos.w, zIndex: 60 }
          : undefined
      }
      aria-label={t("Heads")}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !menu && props.onDismiss) {
          e.preventDefault();
          e.stopPropagation();
          props.onDismiss();
        }
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        const el = e.target as HTMLElement;
        const li = el.closest<HTMLElement>("li[data-head]");
        const head = li?.dataset.head
          ? (heads.find((h) => h.id === li.dataset.head) ?? null)
          : // Right-click off a head row targets the panel itself — the
            // menu shows only panel actions, never a misattributed head.
            null;
        setMenu({ x: e.clientX, y: e.clientY, head });
      }}
    >
      <span className="hydra-title hydra-drag-surface" {...dragProps}>
        {t("Heads")} · {heads.length}
        {waitingCount > 0 && ` · ${waitingCount} ${t("waiting")}`}
      </span>
      <ul>
        {heads.map((h) => {
          const info = h.hydraHead!;
          const persona = personaAt(info.headIndex);
          const land = landingLabel(info, t);
          const waiting = waitingLabel(h, t);
          return (
            <li key={h.id} data-head={h.id} className={`hydra-row ${info.status}`}>
              <button
                className="hydra-open"
                data-selects-thread="true"
                title={info.task}
                onClick={() =>
                  void callApi("threads:select", { id: h.id }).catch(() => {})
                }
              >
                <span
                  className="hydra-dot"
                  style={{ background: hex(persona.hex) }}
                />
                <span className="hydra-name">{info.name}</span>
                <span className="hydra-task">{info.task}</span>
                {land && <span className="hydra-land">{land}</span>}
                <span className={`hydra-status ${info.status}`}>
                  {waiting ?? statusLabel(info.status, info.stopReason, t)}
                  {info.status === "running" && <MiniSpinner />}
                </span>
              </button>
              <HydraStaveBar
                messages={h.messages}
                tint={hex(persona.hex)}
                status={info.status}
                height={14}
              />
              {info.status === "running" && (
                <button
                  className="hydra-stop"
                  title={t("Stop this head")}
                  aria-label={`${t("Stop")} ${info.name}`}
                  disabled={props.readOnly === true}
                  onClick={() =>
                    void callApi("hydra:stop", { threadId: h.id }).catch(() => {})
                  }
                >
                  {t("Stop")}
                </button>
              )}
              {/* P1-35: frozen continueFailedHydraHead — a failed or
                  stopped head with its own copy continues in its own
                  session; a shared-checkout head keeps no Continue. */}
              {hydraContinueEligible(info, h) && (
                  <button
                    className="hydra-continue"
                    title={t("Continue this head in its own session")}
                    aria-label={`${t("Continue")} ${info.name}`}
                    disabled={props.readOnly === true}
                    onClick={() =>
                      void callApi("hydra:continue", { threadId: h.id }).catch(
                        () => {},
                      )
                    }
                  >
                    {t("Continue")}
                  </button>
                )}
            </li>
          );
        })}
      </ul>
      {/* P1-31: the strip's middle room is the drag handle — upstream's
          PanelDragHandle on the empty strip room. */}
      <span className="hydra-drag hydra-drag-surface" {...dragProps} />
      {reviews.slice(-3).map((r) => (
        <HydraReviewCard key={r.id} review={r} />
      ))}
      {sweep && (
        <span
          className="sweep-dots"
          style={{ "--sweep-tint": sweep.tint } as React.CSSProperties}
          aria-hidden="true"
        />
      )}
      {menu && menuRows.length > 0 && (
        <div
          ref={menuRef}
          className="link-pop hydra-menu"
          role="menu"
          aria-label={t("Heads")}
          style={{
            left: Math.min(menu.x, Math.max(8, window.innerWidth - 240)),
            top: Math.min(menu.y, Math.max(8, window.innerHeight - 160)),
          }}
          onKeyDown={(e) => {
            if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
            e.preventDefault();
            const rows = Array.from(
              menuRef.current?.querySelectorAll<HTMLElement>(".suggest-row") ??
                [],
            );
            if (!rows.length) return;
            const idx = rows.indexOf(document.activeElement as HTMLElement);
            const next =
              idx < 0
                ? rows[e.key === "ArrowDown" ? 0 : rows.length - 1]
                : rows[
                    (idx + (e.key === "ArrowDown" ? 1 : rows.length - 1)) %
                      rows.length
                  ];
            next?.focus();
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            // A right-click inside the open menu must not bubble to the
            // panel's own handler and re-open it retargeted.
            e.stopPropagation();
          }}
        >
          {menuRows.map((item) =>
            item === "sep" ? (
              <div key="sep" className="hydra-menu-sep" role="separator" />
            ) : (
              <button
                key={item}
                role="menuitem"
                className="suggest-row msg-row"
                data-selects-thread={item === "open" ? "true" : undefined}
                onClick={() => runMenu(item)}
              >
                <span className="suggest-name">{menuLabel(item)}</span>
              </button>
            ),
          )}
        </div>
      )}
      </div>
    </>
  );
}
