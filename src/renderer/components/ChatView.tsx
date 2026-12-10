// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-11.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Ports v3.2.2 Tivano/App/Views/Chat/TimelineRows.swift,
// Tivano/App/Views/Chat/ThreadTimeline.swift, and the timeline spacing of
// Tivano/UI/Theme/TypeScale.swift.
// Chat area: header with the labelled mock badge, message timeline with
// streaming/approval/error/interruption states, and the composer.

import { createElement, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import type { AppInfo, ChatThread, CheckpointRecordView, CodexInfo, Message, Project, Settings, ThreadBranchOrigin, Turn } from "../../shared/types";
import { rectToAnchor, type AnchorRect } from "../../shared/popoverAnchor";
import { anchoredPopoverStyle, useAnchoredPopover } from "../useAnchoredPopover";
import { INTERRUPTED_MARKER } from "../../shared/types";
import { AttachChip } from "./AttachChip";
import { ToolMsgRow, WorkingIndicator } from "./WorkingIndicator";
import { LanguageContext, useT } from "../locale";
import { translateError, translateNotice } from "../i18n";
import {
  invalidateMarkdownCache,
  prewarmMarkdown,
  renderMarkdown,
  StreamingMarkdownCoordinator,
  type MarkdownLabels,
} from "../markdown";
import { appActivity, subscribeMemoryPressure, useAppPaused, useInView } from "../appActivity";
import { visibleThreads } from "../../shared/threadOrder";
import { api, callApi, clientStore } from "../client";
import {
  applyChromeFitLevel,
  chromeFitClassName,
  firstFittingChromeFitLevel,
  headerControlsOverlapCaption,
  readCaptionMetrics,
  subscribeCaptionGeometryChange,
  type ChromeFitLevel,
} from "../chromeFit";
import { ApprovalCard } from "./ApprovalCard";
import { QuestionCard } from "./QuestionCard";
import { ChimeraCastingCard } from "./ChimeraCastingCard";
import { CheckpointPreviewDialog } from "./CheckpointPreviewDialog";
import { WorktreeDialog } from "./WorktreeDialog";
import { BranchMenu } from "./BranchMenu";
import { HydraMark } from "./HydraMark";
import { HydraPanel } from "./HydraPanel";
import { HelperPanel } from "./HelperPanel";
import { OpenInItems } from "./OpenInMenu";
import { ScriptsDialog } from "./ScriptsDialog";
import { Composer } from "./Composer";
import { TimelineMinimap } from "./TimelineMinimap";
import { ThreadChangesTab } from "./ThreadChangesTab";
import { ToolboxPanel } from "./ToolboxPanel";
import {
  INITIAL_PLACEMENT,
  placementReducer,
  terminalShown,
  type PlacementAction,
  type TerminalPlacement,
} from "../terminalPlacement";
import { HydraBriefPill } from "./HydraBriefPill";
import { MiniSpinner, WorkingSpinner } from "./SpinnerCells";
import { HydraDelegationCard } from "./HydraDelegationCard";
import { HydraReportRow } from "./HydraReportRow";
import { watchSelectionResidue } from "../selectionRepaint";
import {
  ownedMessageSelectionText,
  watchStreamingSelection,
  watchTextCursorHygiene,
} from "../textSelection";
import { auditAndHealTimeline } from "../replyPaintHeal";
import { MessagePopover } from "./MessagePopover";
import { NewThreadPrompt } from "./NewThreadPrompt";
import { NoThreadView, WelcomeView } from "./WelcomeView";
import type { SettingsPageId } from "./SettingsModal";
import type { MessagePopoverState } from "./MessagePopover";
import { peelQuotes, quoteExcerpt } from "../../shared/replyQuote";
import { hydraPanelLayout } from "../../shared/hydra";
import {
  helperPopDockedLayout,
  helperPopLayout,
  helperPopReserve,
  visibleHelperPopPanels,
  type HelperPopCorner,
  type HelperPopPlacement,
} from "../../shared/helperPopLayout";
import {
  groupMessages,
  partitionGroup,
  formatDuration,
  type TimelineItem,
  type TurnGroup,
} from "../messageGroups";

import {
  TIMELINE_WINDOW,
  isTimelineScrollKey,
  timelineAnchoredSlice,
  timelineGrownOpen,
  timelineJumpWindow,
  timelinePagedBack,
  scrollFollowRelease,
  scrollFollowRepin,
  scrollPreReaderDistanceFromBottom,
  scrollReaderDelta,
  scrollShrinkClampDelta,
  scrollUnexplainedUp,
  scrollWriteExplained,
  shouldPageHistory,
  timelinePrependTargetScrollTop,
} from "../../shared/timelineWindow";

function childElements(el: HTMLElement): HTMLElement[] {
  if (el.children) return Array.from(el.children) as HTMLElement[];
  return Array.from(el.childNodes ?? []).filter(
    (node): node is HTMLElement => node.nodeType === 1,
  ) as HTMLElement[];
}

/** v3.2.2 TimelineRows.swift UserBubble — the outgoing bubble's exact
 * rounded-three-corners path, including the four-point tail that curls back
 * under its bottom-right edge. DOM border-radius cannot draw the concave
 * underside, so the row measures its box and draws the frozen path in SVG. */
function userBubblePath(width: number, height: number): string {
  const r = 18;
  const tail = 4;
  const left = 0;
  const top = 0;
  const bottom = height;
  const edge = width - tail;
  return [
    "M " + (left + r) + " " + top,
    "L " + (edge - r) + " " + top,
    "A " + r + " " + r + " 0 0 1 " + edge + " " + (top + r),
    "L " + edge + " " + (bottom - 11),
    "C " + edge + " " + (bottom - 1) + " " + (edge + tail) + " " + bottom + " " + (edge + tail) + " " + bottom,
    "C " + edge + " " + (bottom + 0.5) + " " + (edge - 4) + " " + (bottom - 1) + " " + (edge - 7) + " " + (bottom - 4),
    "C " + (edge - 12) + " " + bottom + " " + (edge - 16) + " " + bottom + " " + (edge - 21) + " " + bottom,
    "L " + (left + r) + " " + bottom,
    "A " + r + " " + r + " 0 0 1 " + left + " " + (bottom - r),
    "L " + left + " " + (top + r),
    "A " + r + " " + r + " 0 0 1 " + (left + r) + " " + top,
    "Z",
  ].join(" ");
}

function UserBubbleSurface({ children }: { children: React.ReactNode }): React.JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => {
      const rect = el.getBoundingClientRect();
      setSize((prev) =>
        prev && Math.abs(prev.width - rect.width) < 0.5 && Math.abs(prev.height - rect.height) < 0.5
          ? prev
          : { width: rect.width, height: rect.height },
      );
    };
    read();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", read);
      return () => window.removeEventListener("resize", read);
    }
    const observer = new ResizeObserver(read);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const width = size?.width ?? 0;
  const height = size?.height ?? 0;
  const path = width >= 40 && height >= 24 ? userBubblePath(width, height) : null;
  return (
    <div ref={ref} className="user-bubble">
      {path && (
        <svg
          className="user-bubble-shape"
          viewBox={"0 0 " + width + " " + height}
          preserveAspectRatio="none"
          aria-hidden="true"
        >
          <path d={path} />
        </svg>
      )}
      <div className="msg-body user-bubble-body">{children}</div>
    </div>
  );
}

/** v3.2.2 UserMessageRow.promptPreview: first eight lines, then at most
 * 600 characters, cut back to whitespace and ended with one ellipsis. */
function userPromptPreview(text: string): string {
  const firstLines = text.split("\n").slice(0, 8).join("\n");
  let preview = firstLines.slice(0, 600);
  if (preview.length < firstLines.length) {
    let boundary = -1;
    for (let i = preview.length - 1; i >= 0; i--) {
      if (/\s/u.test(preview[i]!)) {
        boundary = i;
        break;
      }
    }
    if (boundary >= 0) preview = preview.slice(0, boundary);
  }
  if (preview !== text) preview = preview.trim() + "…";
  return preview;
}

/** F20: the row a limit-waiting thread shows — honest countdown target,
 *  cancel, and hand-off to a new chat (frozen AutoContinue controls). */
function LimitWaitRow({ threadId, resumeAt }: { threadId: string; resumeAt: number }): React.JSX.Element {
  const t = useT();
  const rowRef = useRef<HTMLDivElement>(null);
  const appPaused = useAppPaused();
  const inView = useInView(rowRef);
  const paused = appPaused || !inView;
  const [, forceTick] = useState(0);
  useEffect(() => {
    if (paused) return;
    forceTick((x) => x + 1);
    const id = window.setInterval(() => forceTick((x) => x + 1), 1000);
    return () => window.clearInterval(id);
  }, [paused]);
  const seconds = Math.max(0, Math.round((resumeAt - Date.now()) / 1000));
  const when = new Date(resumeAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return (
    <div ref={rowRef} className="limit-wait" role="status">
      <span className="limit-wait-text">
        {t("Usage limit reached — continuing at")} {translateNotice(t, when)}
        {seconds > 0 ? ` (${seconds}s)` : ""}
      </span>
      <button
        type="button"
        onClick={() => {
          void callApi("limit:cancel", { threadId }).catch(() => {});
        }}
      >
        {t("Cancel wait")}
      </button>
      <button
        type="button"
        data-selects-thread="true"
        onClick={() => {
          void callApi("limit:handoff", { threadId })
            .then((r) => {
              const made = r as { threadId: string; text: string };
              clientStore.setDraft(made.threadId, made.text);
              return callApi("threads:select", { id: made.threadId });
            })
            .catch(() => {});
        }}
      >
        {t("Hand off to a new chat")}
      </button>
    </div>
  );
}

function statusLabel(t: (k: string) => string, m: Message): string | null {
  switch (m.status) {
    case "interrupted":
      return t("Interrupted");
    case "cancelled":
      return t("Turn cancelled");
    case "denied":
      return t("Turn denied");
    case "error":
      return t("Turn failed");
    default:
      return null;
  }
}

/** F22: the delegation card rendered in place of a fenced hydra block
 *  (frozen HydraDelegationBlock) — injected so markdown stays pure. */
const delegationCard = (body: string, sent: boolean): React.ReactNode =>
  createElement(HydraDelegationCard, { body, sent });

/** P2-40 "One per sub-agent": automatic panels for running heads after
 *  the first. The layer measures the chat pane and keeps the pure layout
 *  outside the header and composer; panels themselves stay pointer-active
 *  while the layer lets the timeline behind it receive the other events. */
function AutoPopPanels(props: {
  heads: ChatThread[];
  parentTitle: string;
  readOnly: boolean;
  settings?: Settings | undefined;
  popHeld: ReadonlySet<string>;
  onHold: (id: string) => void;
  onReserve: (
    reserve: { left: number; right: number },
    occupiedSides: { left: boolean; right: boolean },
  ) => void;
}): React.JSX.Element | null {
  const layerRef = useRef<HTMLDivElement | null>(null);
  const [metrics, setMetrics] = useState({
    width: 0,
    height: 0,
    chromeTop: 0,
    composerBottom: 0,
  });
  const [manualSides, setManualSides] = useState<Record<string, "left" | "right">>({});
  const [manualCorners, setManualCorners] = useState<Record<string, HelperPopCorner>>({});
  const updateManualSide = useCallback(
    (id: string, dock: { side: "left" | "right"; px: number } | null) => {
      setManualSides((prev) => {
        if (!dock) {
          if (!(id in prev)) return prev;
          const next = { ...prev };
          delete next[id];
          return next;
        }
        if (prev[id] === dock.side) return prev;
        return { ...prev, [id]: dock.side };
      });
    },
    [],
  );
  const updateManualCorner = useCallback(
    (id: string, corner: HelperPopCorner | null) => {
      setManualCorners((prev) => {
        if (!corner) {
          if (!(id in prev)) return prev;
          const next = { ...prev };
          delete next[id];
          return next;
        }
        if (prev[id] === corner) return prev;
        return { ...prev, [id]: corner };
      });
    },
    [],
  );

  useEffect(() => {
    const chat = layerRef.current?.parentElement;
    if (!chat) return;
    const read = () => {
      const header = chat.querySelector<HTMLElement>(":scope > .chat-head");
      const team = chat.querySelector<HTMLElement>(":scope > .hydra-panel:not(.floating)");
      const timeline = chat.querySelector<HTMLElement>(":scope > .timeline-wrap");
      const composer = chat.querySelector<HTMLElement>(":scope > .composer");
      const chatRect = chat.getBoundingClientRect();
      const timelineRect = timeline?.getBoundingClientRect();
      // Measure the timeline's real top so intermittent chrome (banners
      // and helper strips) stays inside the safe area instead of requiring
      // every such row to be enumerated here.
      const measuredChromeTop = timelineRect
        ? Math.max(0, timelineRect.top - chatRect.top)
        : 0;
      const next = {
        width: chat.clientWidth,
        height: chat.clientHeight,
        chromeTop: timelineRect
          ? measuredChromeTop
          : (header?.offsetHeight ?? 0) + (team?.offsetHeight ?? 0),
        composerBottom: composer?.offsetHeight ?? 0,
      };
      setMetrics((prev) =>
        prev.width === next.width &&
        prev.height === next.height &&
        prev.chromeTop === next.chromeTop &&
        prev.composerBottom === next.composerBottom
          ? prev
          : next,
      );
    };
    const ro =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(read);
    const observe = () => {
      ro?.disconnect();
      ro?.observe(chat);
      const header = chat.querySelector<HTMLElement>(":scope > .chat-head");
      const team = chat.querySelector<HTMLElement>(":scope > .hydra-panel:not(.floating)");
      const timeline = chat.querySelector<HTMLElement>(":scope > .timeline-wrap");
      const composer = chat.querySelector<HTMLElement>(":scope > .composer");
      if (header) ro?.observe(header);
      if (team) ro?.observe(team);
      if (timeline) ro?.observe(timeline);
      if (composer) ro?.observe(composer);
      read();
    };
    const mo =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver(() => observe());
    observe();
    mo?.observe(chat, { childList: true });
    window.addEventListener("resize", read);
    return () => {
      mo?.disconnect();
      ro?.disconnect();
      window.removeEventListener("resize", read);
    };
  }, []);

  const runningHeads = useMemo(
    () =>
      props.heads.filter(
        (h) => h.hydraHead?.status === "running" && !h.isArchived,
      ),
    [props.heads],
  );
  const layout = useMemo(
    () =>
      helperPopLayout({
        paneWidth: metrics.width,
        paneHeight: metrics.height,
        chromeTop: metrics.chromeTop,
        composerBottom: metrics.composerBottom,
        runningHeads: runningHeads.length,
        preferredSize: props.settings?.helperPanelSize,
      }),
    [metrics, runningHeads.length, props.settings?.helperPanelSize],
  );
  // The layout keeps every running head's slot stable while one pop is
  // held closed, but only visible panels take room from the column. Once
  // a drag overrides a side, that real side — not the automatic slot —
  // owns the reservation.
  const visiblePanels = useMemo(
    () =>
      visibleHelperPopPanels({
        headIds: runningHeads.slice(1).map((h) => h.id),
        automaticPlacements: layout.placements,
        heldIds: props.popHeld,
        manualCorners,
        manualSides,
        panelWidth: layout.panelWidth,
        mode: layout.mode,
      }),
    [runningHeads, props.popHeld, layout, manualSides, manualCorners],
  );
  // Narrow panes cannot afford panels on both sides. A lone dragged pop
  // may keep the side the user chose, but once several pops would split
  // across the chat they collapse back onto the automatic trailing-side
  // column instead of reserving two gutters and crushing the composer.
  const narrowLockSide = useMemo((): "left" | "right" | undefined => {
    if (layout.fitsBothSides || visiblePanels.length <= 1) return undefined;
    const sides = new Set(visiblePanels.map((p) => p.side));
    return sides.size === 1 ? visiblePanels[0]!.side : "right";
  }, [layout.fitsBothSides, visiblePanels]);
  const occupiedSides = useMemo((): { left: boolean; right: boolean } => {
    const sides = { left: false, right: false };
    for (const panel of visiblePanels) {
      sides[narrowLockSide ?? panel.side] = true;
    }
    return sides;
  }, [visiblePanels, narrowLockSide]);
  // Manual docking changes the corner set after the pure automatic layout has
  // already run. Once any panel has been dropped manually, re-slot the whole
  // visible set across each occupied side. This keeps a dragged panel from
  // exactly covering another panel's title strip, drag handle, or controls.
  const coordinatedLayout = useMemo(() => {
    if (!visiblePanels.some(({ id }) => manualCorners[id])) return null;
    const panels = visiblePanels.map(({ id, placement }) => {
      const baseCorner = manualCorners[id] ?? placement.corner;
      const baseSide = baseCorner === "tl" || baseCorner === "bl" ? "left" : "right";
      const effectiveSide = narrowLockSide ?? baseSide;
      const vertical = baseCorner === "tl" || baseCorner === "tr" ? "t" : "b";
      return {
        id,
        corner: `${vertical}${effectiveSide === "left" ? "l" : "r"}` as HelperPopCorner,
      };
    });
    return helperPopDockedLayout({
      paneWidth: metrics.width,
      paneHeight: metrics.height,
      chromeTop: metrics.chromeTop,
      composerBottom: metrics.composerBottom,
      preferredSize: props.settings?.helperPanelSize,
      panels,
    });
  }, [
    visiblePanels,
    manualCorners,
    narrowLockSide,
    metrics,
    props.settings?.helperPanelSize,
  ]);
  const coordinatedById = useMemo(
    () => new Map(coordinatedLayout?.placements.map((p) => [p.id, p]) ?? []),
    [coordinatedLayout],
  );
  const visiblePlacements = useMemo(
    () =>
      visiblePanels.map(({ placement, side }): HelperPopPlacement => {
        const effectiveSide = narrowLockSide ?? side;
        return {
          ...placement,
          corner: effectiveSide === "left" ? "tl" : "tr",
        };
      }),
    [visiblePanels, narrowLockSide],
  );
  const reserve = useMemo(
    () =>
      helperPopReserve(
        visiblePlacements,
        layout.panelWidth,
        layout.sitsBesideComposer,
      ),
    [visiblePlacements, layout.panelWidth, layout.sitsBesideComposer],
  );
  useEffect(() => {
    props.onReserve(reserve, occupiedSides);
  }, [props.onReserve, reserve, occupiedSides]);
  useEffect(
    () => () =>
      props.onReserve({ left: 0, right: 0 }, { left: false, right: false }),
    [props.onReserve],
  );
  return (
    <div
      ref={layerRef}
      className="helper-pop-layer"
      style={metrics.width > 0 ? undefined : { visibility: "hidden" }}
    >
      {runningHeads.slice(1).map((h, i) => {
        if (props.popHeld.has(h.id)) return null;
        const automaticPlacement = layout.placements[i];
        // Vertical space is a finite automatic-pop budget. Heads beyond the
        // reachable slot capacity stay available in the team panel instead of
        // stacking over another pop's controls — unless the user docked the
        // panel by hand, in which case the coordinated layout compacts it
        // instead of letting it vanish on a vertical resize.
        if (metrics.width > 0 && !automaticPlacement && !manualCorners[h.id]) return null;
        const placement = coordinatedById.get(h.id) ?? automaticPlacement;
        return (
          <HelperPanel
            key={h.id}
            thread={h}
            parentTitle={props.parentTitle}
            readOnly={props.readOnly}
            settings={props.settings}
            size={props.settings?.helperPanelSize}
            initialCorner={placement?.corner ?? "tr"}
            cascadeIndex={placement?.cascadeIndex ?? i}
            placement={metrics.width > 0 ? placement : undefined}
            chromeTop={metrics.chromeTop}
            composerBottom={metrics.composerBottom}
            overlay
            lockSide={narrowLockSide}
            onDock={(dock) => updateManualSide(h.id, dock)}
            onUserDockCorner={(corner) => updateManualCorner(h.id, corner)}
            onClose={() => {
              updateManualCorner(h.id, null);
              props.onHold(h.id);
            }}
          />
        );
      })}
    </div>
  );
}

export type HydraPanelEvent =
  | "toggle"
  | "pill"
  | "dismiss"
  | "auto-open"
  | "disable-auto-open"
  | "thread-change";

export interface HydraPanelState {
  hidden: boolean;
  focusSeq: number;
}

/**
 * Computes the next sub-agent panel visibility and toggle-focus sequence.
 * Any hide, dismiss, auto-open, or thread-switch clears `focusSeq` to 0 so
 * remounting on a subsequent head spawn never replays a stale toggle focus
 * and steals focus from the composer.
 */
export function nextHydraPanelState(
  prev: HydraPanelState,
  event: HydraPanelEvent,
  autoOpensPanels: boolean,
): HydraPanelState {
  switch (event) {
    case "toggle": {
      const hidden = !prev.hidden;
      return { hidden, focusSeq: hidden ? 0 : prev.focusSeq + 1 };
    }
    case "pill":
      return { hidden: false, focusSeq: prev.focusSeq + 1 };
    case "dismiss":
    case "disable-auto-open":
      return { hidden: true, focusSeq: 0 };
    case "auto-open":
      return { hidden: false, focusSeq: 0 };
    case "thread-change":
      return { hidden: !autoOpensPanels, focusSeq: 0 };
  }
}

type TimelineScrollAnchor =
  | { kind: "bottom"; bottom: number }
  | { kind: "row"; id: string; documentTop: number; bottom: number };

/** Identity used for the mounted window's first block. The first row id is
 * stable even when an older untagged user row is later folded into its turn
 * group, so an append cannot silently evict the row the reader is on. */
function timelineItemKey(item: TimelineItem): string {
  return item.kind === "turn"
    ? item.messages[0]?.id ?? item.turnId
    : item.message.id;
}

function captureTimelineScrollAnchor(el: HTMLDivElement): TimelineScrollAnchor {
  const bottom = el.scrollHeight - el.scrollTop;
  const viewportTop = el.getBoundingClientRect().top;
  for (const row of el.querySelectorAll<HTMLElement>("[data-mid]")) {
    const rect = row.getBoundingClientRect();
    if (rect.bottom > viewportTop + 4 && row.dataset.mid) {
      return {
        kind: "row",
        id: row.dataset.mid,
        documentTop: rect.top - viewportTop + el.scrollTop,
        bottom,
      };
    }
  }
  return { kind: "bottom", bottom };
}

export function ChatView(props: {
  thread: ChatThread | null;
  /** F22: every thread — the Hydra panel resolves a lead's heads and a
   *  head's lead from it (heads never enter the sidebar). */
  threads?: ChatThread[];
  /** The thread's project — presence enables project-scoped actions
   *  (F12 scripts). */
  project?: Project | null;
  /** Every project — the new-thread prompt lists them for the
   *  affiliation switch (frozen NewThreadPrompt). */
  projects?: Project[];
  providerLabel: string;
  mode: "mock" | "synthetic-stdio" | "codex";
  codex?: CodexInfo;
  info?: Pick<AppInfo, "mode" | "providerId" | "providerLabel" | "codex"> | undefined;
  settingsOpen?: boolean | undefined;
  readOnly?: boolean;
  /** F15: the thread's working directory when provably available. */
  directory?: string | null;
  /** Which dock panel is open — terminal and Git share one slot. */
  dock?: "terminal" | "git" | null;
  onToggleDock?: (name: "terminal" | "git") => void;
  /** P1-43: shared Toolbox/terminal placement, owned by the shell so the
   *  bottom dock and the Toolbox's Terminal tab never show it twice. */
  placement?: TerminalPlacement;
  onPlacement?: (action: PlacementAction) => void;
  /** P2-53: toggled by Cmd/Ctrl+D or Command Palette to open the top-bar changes popover. */
  changesToggleSeq?: number;
  /** P2-53: collapsed tray sidebar can be reopened from the top bar. */
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
  /** F20: scheduled auto-resume for a usage-limit wait, epoch ms. */
  limitResumeAt?: number;
  /** F01: snapshot settings — showReasoning gates the thinking blocks,
   *  showsWorkingCard picks the live working indicator's card/line
   *  form (frozen Conversation defaults). */
  settings?: Settings;
  /** P2-51: whether the chat header's More controls (…) are expanded; owned
   *  by the shell so switching chats keeps the expanded state. */
  topControlsExpanded?: boolean;
  onSetTopControlsExpanded?: (
    next: boolean | ((prev: boolean) => boolean),
  ) => void;
  /** Hydra intro's "Set up in Settings" & WelcomeView's Manage — the modal lives on the shell. */
  onOpenSettings?: ((page?: SettingsPageId) => void) | undefined;
}): React.JSX.Element {
  const t = useT();
  const lang = useContext(LanguageContext);
  const endRef = useRef<HTMLDivElement>(null);
  const chatRef = useRef<HTMLElement | null>(null);
  const [narrowChrome, setNarrowChrome] = useState(false);
  const [chromeFitLevel, setChromeFitLevel] = useState<ChromeFitLevel>(0);
  const chromeFitLevelRef = useRef<ChromeFitLevel>(0);
  // F03: scroll container for the conversation-outline rail.
  const timelineRef = useRef<HTMLDivElement>(null);
  const { thread } = props;

  useLayoutEffect(() => {
    const el = chatRef.current;
    if (!el) return;
    const read = () => {
      const next = el.clientWidth <= 760;
      setNarrowChrome((prev) => (prev === next ? prev : next));
    };
    read();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(read);
    ro?.observe(el);
    window.addEventListener("resize", read);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", read);
    };
  }, []);

  useLayoutEffect(() => {
    const root = chatRef.current;
    if (!root) return;
    let measuring = false;
    let settleTimer: ReturnType<typeof setTimeout> | null = null;
    const measure = () => {
      if (measuring) return;
      const header = childElements(root).find((el) =>
        el.classList.contains("chat-head"),
      ) as HTMLElement | undefined;
      if (!header) return;
      measuring = true;
      try {
        const caption = readCaptionMetrics(window);
        const chosen = firstFittingChromeFitLevel((level) => {
          applyChromeFitLevel(root, level);
          return !headerControlsOverlapCaption(header, caption);
        });
        applyChromeFitLevel(root, chosen);
        if (chromeFitLevelRef.current !== chosen) {
          chromeFitLevelRef.current = chosen;
          setChromeFitLevel(chosen);
        }
      } finally {
        measuring = false;
      }
    };
    const scheduleMeasure = () => {
      measure();
      if (settleTimer !== null) clearTimeout(settleTimer);
      settleTimer = setTimeout(() => {
        settleTimer = null;
        measure();
      }, 90);
    };
    const header = childElements(root).find((el) =>
      el.classList.contains("chat-head"),
    ) as HTMLElement | undefined;
    scheduleMeasure();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(scheduleMeasure);
    ro?.observe(root);
    if (header) {
      ro?.observe(header);
      const topControls = header.querySelector(".chat-top-controls");
      if (topControls) ro?.observe(topControls);
      for (const child of childElements(header)) {
        if (child.classList.contains("badge")) ro?.observe(child);
      }
    }
    const currentHeader = () =>
      childElements(root).find((el) => el.classList.contains("chat-head")) as
        | HTMLElement
        | undefined;
    const mo =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver((mutations) => {
            const relevant = mutations.some((mutation) => {
              if (mutation.target === root && mutation.type === "attributes") return false;
              if (mutation.target === root && mutation.type === "childList") return true;
              return currentHeader()?.contains(mutation.target) === true;
            });
            if (relevant) scheduleMeasure();
          });
    mo?.observe(root, {
      attributes: true,
      characterData: true,
      childList: true,
      subtree: true,
    });
    window.addEventListener("resize", scheduleMeasure);
    const unsubscribeCaptionGeometry = subscribeCaptionGeometryChange(window, scheduleMeasure);
    return () => {
      if (settleTimer !== null) clearTimeout(settleTimer);
      ro?.disconnect();
      mo?.disconnect();
      window.removeEventListener("resize", scheduleMeasure);
      unsubscribeCaptionGeometry();
    };
  }, [thread?.id]);

  // Per-turn checkpoint records — fetched by ledger identity, refetched
  // on "checkpoints-changed". A generation guard keeps late responses
  // from overwriting another thread's selection.
  const [ckpts, setCkpts] = useState<CheckpointRecordView[]>([]);
  const [previewTurn, setPreviewTurn] = useState<string | null>(null);
  const [worktreeOpen, setWorktreeOpen] = useState(false);
  const [localPlacement, localPlace] = useReducer(placementReducer, INITIAL_PLACEMENT);
  const [scriptsOpen, setScriptsOpen] = useState(false);
  const [localMoreOpen, setLocalMoreOpen] = useState(false);
  const moreOpen = props.topControlsExpanded ?? localMoreOpen;
  const setMoreOpen = (next: boolean | ((prev: boolean) => boolean)) => {
    if (props.onSetTopControlsExpanded) props.onSetTopControlsExpanded(next);
    else setLocalMoreOpen(next);
  };
  const moreRef = useRef<HTMLDivElement>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const [moreAnchor, setMoreAnchor] = useState<AnchorRect | null>(null);
  const [msgMenu, setMsgMenu] = useState<MessagePopoverState | null>(null);
  const ckptGen = useRef(0);
  const threadId = thread?.id ?? null;
  const { popRef: moreMenuRef, position: moreMenuPos } = useAnchoredPopover<HTMLDivElement>({
    open: moreOpen && thread !== null,
    targetKey: moreOpen ? "more-controls" : null,
    initialAnchor: moreAnchor,
    anchorRef: moreBtnRef,
    estimatedSize: { width: 210, height: 200 },
    preferredSide: "bottom",
    align: "end",
    constrainSideHeight: true,
    gap: 4,
    layoutKey: `${threadId ?? ""}:${!!props.project}:${!!thread?.worktreeDir}`,
  });
  // P1-26 (frozen TimelineWindow): the rendered tail — opens on firstPaint,
  // grows to initial a beat later, pages back while the reader scrolls up,
  // and collapses to initial when the live tail outgrows eagerLimit. Once the
  // resting window exists its start is anchored by row identity (frozen
  // windowStartID): appending a new row must not evict the oldest mounted row.
  const [timelineVisible, setTimelineVisible] = useState<number>(
    TIMELINE_WINDOW.firstPaint,
  );
  const [timelineWindowStartId, setTimelineWindowStartId] = useState<string | null>(null);
  // A thread switch resets the window during render so the old thread's
  // tail never over-mounts on the new one.
  const [windowThreadId, setWindowThreadId] = useState(threadId);
  if (windowThreadId !== threadId) {
    setWindowThreadId(threadId);
    setTimelineVisible(TIMELINE_WINDOW.firstPaint);
    setTimelineWindowStartId(null);
  }
  const timelineAnchorRef = useRef<TimelineScrollAnchor | null>(null);
  const timelineJumpRef = useRef<string | null>(null);
  const timelineLastPageRef = useRef(0);
  const timelineVisibleRef = useRef(timelineVisible);
  /** P2-30 frozen follow state: pinned until a genuine upward reader move
   *  releases it; wheel/touch/pointer input marks what counts as genuine. */
  const timelineFollowingRef = useRef(true);
  const timelineInteractRef = useRef(false);
  const timelineWheelUntilRef = useRef(0);
  const timelineProgrammaticDeltaRef = useRef(0);
  const timelineProgrammaticWritesRef = useRef(0);
  const timelinePreProgrammaticDistRef = useRef(0);
  const timelineCollapseRef = useRef<{ top: number; height: number; clientHeight: number } | null>(null);
  const timelineLastScrollRef = useRef<{ top: number; height: number } | null>(null);
  const timelineWindowModelRef = useRef<{ items: TimelineItem[]; startIndex: number }>({
    items: [],
    startIndex: 0,
  });
  const timelineWaitRef = useRef<string | null>(null);
  const waitKey =
    thread?.turn?.question?.status === "pending"
      ? `${thread.turn.id}:${thread.turn.question.providerKey}`
      : null;
  const timelineItems = useMemo(
    () => (thread ? groupMessages(thread.messages) : []),
    [thread?.messages, thread],
  );
  const {
    shown: windowedItems,
    hidden: windowedHidden,
    startIndex: windowedStartIndex,
  } = useMemo(
    () => timelineAnchoredSlice(
      timelineItems,
      timelineVisible,
      timelineWindowStartId,
      timelineItemKey,
    ),
    [timelineItems, timelineVisible, timelineWindowStartId],
  );
  useLayoutEffect(() => {
    timelineWindowModelRef.current = { items: timelineItems, startIndex: windowedStartIndex };
  }, [timelineItems, windowedStartIndex]);
  const collapseTimelineWindowIfNeeded = useCallback(() => {
    const { items, startIndex } = timelineWindowModelRef.current;
    if (items.length === 0 || items.length - startIndex <= TIMELINE_WINDOW.eagerLimit) return;
    const el = timelineRef.current;
    if (el) {
      timelineCollapseRef.current = {
        top: el.scrollTop,
        height: el.scrollHeight,
        clientHeight: el.clientHeight,
      };
    }
    const tailStart = Math.max(0, items.length - TIMELINE_WINDOW.initial);
    const first = items[tailStart];
    if (first) setTimelineWindowStartId(timelineItemKey(first));
    setTimelineVisible(TIMELINE_WINDOW.initial);
  }, []);
  const noteTimelineProgrammaticScroll = useCallback((delta: number) => {
    if (Math.abs(delta) <= 0.01) return;
    timelineProgrammaticDeltaRef.current += delta;
    timelineProgrammaticWritesRef.current += 1;
  }, []);
  const setTimelineProgrammaticTop = useCallback(
    (el: HTMLDivElement, top: number) => {
      const before = el.scrollTop;
      const beforeDist = el.scrollHeight - before - el.clientHeight;
      if (beforeDist > timelinePreProgrammaticDistRef.current) {
        timelinePreProgrammaticDistRef.current = beforeDist;
      }
      el.scrollTop = top;
      noteTimelineProgrammaticScroll(el.scrollTop - before);
    },
    [noteTimelineProgrammaticScroll],
  );
  const snapTimelineToEnd = useCallback(() => {
    const el = timelineRef.current;
    if (!el) return;
    setTimelineProgrammaticTop(el, Math.max(0, el.scrollHeight - el.clientHeight));
  }, [setTimelineProgrammaticTop]);
  const mdLabels = useMemo<MarkdownLabels>(
    () => ({
      copy: t("Copy"),
      copied: t("Copied"),
      renderDelegation: delegationCard,
    }),
    [t],
  );
  const liveTurnId = thread?.turn?.id;
  const liveTurnActive = thread?.turn?.status === "running" || thread?.turn?.status === "waiting-approval";
  const foldedTurnMeta = useMemo(() => {
    const map = new Map<
      TurnGroup,
      {
        steps: Message[];
        stepIds: Set<string>;
        stateLabel: string;
      }
    >();
    for (const item of windowedItems) {
      // v3.2.2 TurnFinishedBlock: every finished turn carries the quiet
      // worked line, even when there were no tool steps to disclose. Only
      // the live turn stays open while its WorkingIndicator owns the tail.
      if (item.kind !== "turn" || (item.turnId === liveTurnId && liveTurnActive)) continue;
      const { steps, open } = partitionGroup(item);
      const stepIds = new Set(steps.map((m) => m.id));
      // v3.2.2 TurnFinishedBlock.Derived: a blank assistant row (possible
      // when a turn failed mid-stream) is not conversation and does not
      // decide the turn's outcome wording.
      const conversation = open.filter(
        (m) => m.role !== "assistant" || m.content.trim() !== "",
      );
      let status: Message["status"] | undefined;
      for (let i = conversation.length - 1; i >= 0; i--) {
        if (conversation[i]!.role === "assistant") {
          status = conversation[i]!.status;
          break;
        }
      }
      const first = item.messages[0]!;
      const last = item.messages[item.messages.length - 1]!;
      const dur = formatDuration(first.ts, last.ts, lang);
      const stateLabel =
        status === "error" ? t("Failed after %@", dur)
        : status === "cancelled" || status === "denied" || status === "interrupted"
          ? t("Stopped after %@", dur)
          : t("Worked for %@", dur);
      map.set(item, { steps, stepIds, stateLabel });
    }
    return map;
  }, [windowedItems, liveTurnId, liveTurnActive, lang, t]);
  const [expandedTurns, setExpandedTurns] = useState<Record<string, boolean>>({});
  const [expandedPrompts, setExpandedPrompts] = useState<Record<string, boolean>>({});
  const [healEpochs, setHealEpochs] = useState<Record<string, number>>({});
  const healAttemptsRef = useRef(new Map<string, { sig: string; count: number }>());
  const healScrollRef = useRef<{ scrollTop: number; wasAtBottom: boolean } | null>(null);
  const healTimersRef = useRef<{
    raf?: number | undefined;
    watch1?: number | undefined;
    watch2?: number | undefined;
  }>({});
  const appPaused = useAppPaused();
  const wasPausedRef = useRef(appPaused);

  useEffect(() => {
    setCkpts([]);
    setPreviewTurn(null);
    if (!threadId) return;
    const g = ++ckptGen.current;
    const refetch = () => {
      const mine = g;
      callApi("checkpoints:list", { threadId })
        .then((r) => {
          if (mine === ckptGen.current && Array.isArray(r))
            setCkpts(r as CheckpointRecordView[]);
        })
        .catch(() => {});
    };
    refetch();
    return api().onEvent((e) => {
      if (e.type === "checkpoints-changed" && e.threadId === threadId) refetch();
    });
  }, [threadId]);

  useEffect(() => {
    // Opening another thread starts pinned to its live tail again.
    timelineFollowingRef.current = true;
    timelineInteractRef.current = false;
    timelineLastScrollRef.current = null;
    timelineProgrammaticDeltaRef.current = 0;
    timelineProgrammaticWritesRef.current = 0;
    timelinePreProgrammaticDistRef.current = 0;
    timelineCollapseRef.current = null;
    const t = window.setTimeout(() => {
      // The open grow prepends too — hold the bottom spot through the
      // same measured shift as a scroll-back page rather than trusting
      // Chromium's scroll anchoring. A no-op grow (the reader already
      // paged past initial) must not leave a stale anchor that the next
      // window change would apply.
      const el = timelineRef.current;
      if (el && timelineVisibleRef.current < TIMELINE_WINDOW.initial)
        timelineAnchorRef.current = {
          kind: "bottom",
          bottom: el.scrollHeight - el.scrollTop,
        };
      setTimelineVisible((v) => timelineGrownOpen(v));
    }, 40);
    return () => window.clearTimeout(t);
  }, [threadId]);

  // Seed the resting window start only after the first-paint slice has grown.
  // Seeding earlier would pin the intentionally tiny cold slice in place and
  // prevent the open expansion itself from prepending the resting rows.
  useEffect(() => {
    if (!threadId || timelineWindowStartId !== null || timelineItems.length === 0) return;
    if (
      timelineVisible < TIMELINE_WINDOW.initial &&
      timelineItems.length > TIMELINE_WINDOW.firstPaint
    ) {
      return;
    }
    const start = Math.max(0, timelineItems.length - timelineVisible);
    const first = timelineItems[start];
    if (first) setTimelineWindowStartId(timelineItemKey(first));
  }, [threadId, timelineItems, timelineVisible, timelineWindowStartId]);

  // P2-30: an accepted attended send fetches even a paged-back reader.
  // Queued follow-ups and engine-injected turns deliberately do not emit
  // this signal — only the user's own send does.
  useEffect(() => {
    if (!threadId) return;
    return clientStore.onAttendedSend((sentThreadId) => {
      if (sentThreadId !== threadId) return;
      timelineFollowingRef.current = true;
      // Main may have emitted the new-turn events before the accepting IPC
      // resolved. Snap now as well as on later growth so an attended send
      // never waits for first text to fetch the reader.
      if (!timelineInteractRef.current) snapTimelineToEnd();
    });
  }, [threadId, snapTimelineToEnd]);

  // P2-30: a newly-outstanding question re-pins (the turn waits on the
  // reader); approvals never do — frozen ThreadTimeline lastEntryID behavior.
  useEffect(() => {
    const prev = timelineWaitRef.current;
    timelineWaitRef.current = waitKey;
    if (waitKey !== null && waitKey !== prev) timelineFollowingRef.current = true;
  }, [waitKey]);

  // P2-34: clearing a selection inside the timeline forces one full
  // repaint — fractional line boxes strand a thin line under the first
  // selected line otherwise (frozen LinkParagraphView needsDisplay on
  // had→cleared).
  useEffect(() => {
    const el = timelineRef.current;
    if (!el) return;
    return watchSelectionResidue(el);
    // The timeline element only exists while a thread is open — the
    // watcher must rebind when it mounts again (archived/deleted thread,
    // first launch with no selection).
  }, [thread != null]);

  // P2-45: pointer hygiene is hit-tested rather than inherited — hand on
  // links, I-beam only over settled selectable glyphs, arrow in gaps,
  // whitespace and UI chrome. The watcher also recomputes after streaming
  // mutations, scrolls and popover openings so cursor state cannot stick.
  useEffect(() => {
    const el = timelineRef.current;
    if (!el) return;
    return watchTextCursorHygiene(el);
  }, [thread != null]);

  // Streaming rows are non-selectable. Reconcile on every selection change
  // and streaming mutation, not only when the streaming-id key first appears:
  // a reader can start a valid settled-reply drag after streaming has begun
  // and then cross the live row. The watcher stays scoped to this timeline.
  useEffect(() => {
    const el = timelineRef.current;
    if (!el) return;
    return watchStreamingSelection(el);
  }, [thread != null]);

  const endTimelineInteraction = useCallback(() => {
    if (!timelineInteractRef.current) return;
    timelineInteractRef.current = false;
    // A pin that was armed while the press held takes effect when the
    // press ends; it never interrupts the held scroll itself.
    if (timelineFollowingRef.current) {
      snapTimelineToEnd();
      collapseTimelineWindowIfNeeded();
    }
  }, [snapTimelineToEnd, collapseTimelineWindowIfNeeded]);
  useEffect(() => {
    const end = () => endTimelineInteraction();
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
    return () => {
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
    };
    // The handler reads refs only; binding it once keeps releases outside
    // the scrollport from leaving the timeline permanently "held".
  }, [endTimelineInteraction]);

  useEffect(() => {
    const el = timelineRef.current;
    if (!el) return;
    // P2-30: growth lands at the end only while the follow pin is armed
    // and the reader is not actively holding/clicking the timeline. Snap
    // to the scrollport's true bottom — not the sentinel's top edge —
    // so bottom padding never leaves a false unread gap.
    if (timelineFollowingRef.current && !timelineInteractRef.current) {
      snapTimelineToEnd();
    }
    // Following the live tail past the eager limit collapses the window
    // (frozen): a reader who paged back keeps what they loaded only while
    // nothing new pins them to the end. The collapse re-anchors the start at
    // the newest initial-sized tail instead of dropping rows by count alone.
    if (timelineFollowingRef.current && !timelineInteractRef.current) {
      collapseTimelineWindowIfNeeded();
    }
  }, [threadId, thread?.messages.length, thread?.turn?.seq, thread?.turn?.status, waitKey, snapTimelineToEnd, collapseTimelineWindowIfNeeded]);

  // A page landing prepends rows: hold the reader's spot by measuring the
  // document growth and shifting scrollTop by the same amount (frozen
  // HistoryAnchorMath's synchronous shift — pre-paint, so the prepend
  // never flickers). A minimap jump waiting on a mount scrolls the same
  // step — the target exists by then.
  useLayoutEffect(() => {
    timelineVisibleRef.current = timelineVisible;
    const el = timelineRef.current;
    const anchor = timelineAnchorRef.current;
    if (el && anchor !== null) {
      timelineAnchorRef.current = null;
      let top = el.scrollHeight - anchor.bottom;
      if (anchor.kind === "row") {
        const row = el.querySelector<HTMLElement>(`[data-mid="${anchor.id}"]`);
        if (row) {
          const documentTop =
            row.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
          top = timelinePrependTargetScrollTop(el.scrollTop, anchor.documentTop, documentTop);
        }
      }
      setTimelineProgrammaticTop(el, top);
    }
    const jumpId = timelineJumpRef.current;
    if (el && jumpId !== null) {
      timelineJumpRef.current = null;
      const row = el.querySelector<HTMLElement>(`[data-mid="${jumpId}"]`);
      if (row) {
        const before = el.scrollTop;
        row.scrollIntoView({ block: "start" });
        noteTimelineProgrammaticScroll(el.scrollTop - before);
      }
    }
    const collapse = timelineCollapseRef.current;
    if (el && collapse !== null) {
      timelineCollapseRef.current = null;
      // Collapsing the live-tail window unmounts rows above the viewport.
      // When Chromium clamps the offset to the new maximum, that movement is
      // a measured consequence of the collapse — not an upward reader scroll.
      const clampDelta = scrollShrinkClampDelta({
        previousTop: collapse.top,
        previousHeight: collapse.height,
        nextHeight: el.scrollHeight,
        viewportHeight: collapse.clientHeight,
      });
      noteTimelineProgrammaticScroll(clampDelta);
    }
  }, [timelineVisible, timelineWindowStartId, noteTimelineProgrammaticScroll]);

  const pageEarlier = () => {
    const el = timelineRef.current;
    if (!el || windowedHidden === 0) return;
    timelineLastPageRef.current = Date.now();
    timelineAnchorRef.current = captureTimelineScrollAnchor(el);
    // Page backward from the anchored start actually on screen, not from a
    // suffix count that may have grown since the reader left the live tail.
    const currentWindowSize = timelineItems.length - windowedStartIndex;
    const nextVisible = timelinePagedBack(currentWindowSize, timelineItems.length);
    const targetStart = Math.max(0, timelineItems.length - nextVisible);
    const first = timelineItems[targetStart];
    if (first) setTimelineWindowStartId(timelineItemKey(first));
    setTimelineVisible(nextVisible);
  };

  // F22: the lead's resolved heads for the mark and the panel (frozen
  // HydraButton.panelHeads). Runtime-only panel visibility — a new head
  // auto-shows it (frozen AppModel+Hydra spawn parity).
  const heads = useMemo(
    () =>
      (props.threads ?? [])
        .filter((x) => x.hydraHead?.leadId === threadId && !x.isArchived)
        .slice()
        .sort((a, b) => a.hydraHead!.spawnedAt - b.hydraHead!.spawnedAt),
    [props.threads, threadId],
  );
  // Frozen ThreadRuntime init: isHydraPanelHidden = !hydraAutoOpensPanels
  // — under Off a fresh thread starts with the panel hidden (the working
  // pill shows instead); Single/Independent open it.
  const [panelState, setPanelState] = useState<HydraPanelState>(() => ({
    hidden: props.settings?.hydraAutoOpensPanels === false,
    focusSeq: 0,
  }));
  const hydraPanelHidden = panelState.hidden;
  const panelFocusSeq = panelState.focusSeq;
  const hydraMarkBtnRef = useRef<HTMLButtonElement>(null);
  const headCount = useRef(0);
  // Frozen HelpersWorkingRow.hidden: this chat's children at work that
  // no visible panel shows — heads while THEIR panel is hidden (Off, or
  // dismissed mid-run under Single/Independent), plain helpers while
  // isInPanel is false (Off, or closed while working). Newest first.
  const hiddenWorking = useMemo(
    () =>
      (props.threads ?? [])
        .filter(
          (x) => x.parentThreadId === threadId || x.hydraHead?.leadId === threadId,
        )
        .filter((h) => {
          if (h.isArchived) return false;
          const running =
            h.hydraHead?.status === "running" ||
            (h.turn !== null &&
              ["running", "waiting-approval", "stopping"].includes(h.turn.status));
          if (!running) return false;
          return h.hydraHead ? hydraPanelHidden : h.isInPanel !== true;
        })
        .sort((a, b) => b.createdAt - a.createdAt),
    [props.threads, threadId, hydraPanelHidden],
  );
  // Frozen agentControls: under Off a plain helper working outside its
  // panel also gets a small top-bar capsule that re-opens the panel.
  const offTopHelper =
    hydraPanelLayout(props.settings ?? {}) === "off"
      ? hiddenWorking.find((h) => !h.hydraHead)
      : undefined;
  // A84 (frozen StreamVeil): per-message veil bookkeeping — how much text
  // the latest flush added and the EMA of flush gaps that paces the fade.
  const veilRef = useRef(
    new Map<
      string,
      {
        len: number;
        ema: number | null;
        at: number;
        veil: { chars: number; ms: number } | null;
        veilUntil: number;
      }
    >(),
  );
  // P1-29/P1-31-follow-up (frozen StreamingParseCoordinator): per-message
  // incremental parse — stable leading blocks are reused element-for-
  // element and just the tail re-renders per chunk; a tail past the sync
  // bound parses deferred and paints the last landed result meanwhile,
  // so a giant open block never stalls a render.
  const mdCoordRef = useRef(new Map<string, StreamingMarkdownCoordinator>());
  const [, mdBump] = useReducer((x: number) => x + 1, 0);
  const mdCoordFor = (id: string): StreamingMarkdownCoordinator => {
    let c = mdCoordRef.current.get(id);
    if (!c) {
      c = new StreamingMarkdownCoordinator(() => mdBump());
      mdCoordRef.current.set(id, c);
    }
    return c;
  };
  useEffect(() => {
    setPanelState((s) =>
      nextHydraPanelState(
        s,
        "thread-change",
        props.settings?.hydraAutoOpensPanels !== false,
      ),
    );
    // Seed with THIS thread's count — resetting to 0 would count the
    // existing heads as "new" and reopen a panel the user dismissed
    // when switching between same-count threads (frozen parity: only
    // a genuinely new head opens the panel).
    headCount.current = heads.length;
    setPopHeld(new Set());
    veilRef.current.clear();
    mdCoordRef.current.forEach((c) => c.dispose());
    mdCoordRef.current.clear();
    healAttemptsRef.current.clear();
    healScrollRef.current = null;
    setHealEpochs({});
  }, [threadId]);
  // Frozen AppModel: turning the layout Off hides any open panel —
  // turning it On only allows future auto-opens, nothing re-opens on
  // the flip itself.
  useEffect(() => {
    if (props.settings?.hydraAutoOpensPanels === false) {
      setPanelState((s) => nextHydraPanelState(s, "disable-auto-open", false));
    }
  }, [props.settings?.hydraAutoOpensPanels]);
  useEffect(() => {
    if (!moreOpen) return;
    const down = (e: MouseEvent): void => {
      const target = e.target as Element | null;
      if (
        target &&
        (moreRef.current?.contains(target) ||
          target.closest(".sidebar") ||
          target.closest("[data-selects-thread]"))
      ) {
        return;
      }
      setMoreOpen(false);
    };
    const key = (e: KeyboardEvent): void => {
      if (e.key === "Escape") setMoreOpen(false);
    };
    window.addEventListener("mousedown", down);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("mousedown", down);
      window.removeEventListener("keydown", key);
    };
  }, [moreOpen]);
  useEffect(() => {
    return subscribeMemoryPressure(() => {
      veilRef.current.clear();
      mdCoordRef.current.forEach((c) => c.dispose());
      mdCoordRef.current.clear();
    });
  }, []);
  const threadsRef = useRef(props.threads);
  const projectsRef = useRef(props.projects);
  threadsRef.current = props.threads;
  projectsRef.current = props.projects;
  const prewarmedRef = useRef<string>("");
  useEffect(() => {
    const threads = threadsRef.current;
    const projects = projectsRef.current;
    if (!threadId || !threads || !projects) return;
    const timer = window.setTimeout(() => {
      if (appActivity.paused) return;
      const curThreads = threadsRef.current;
      const curProjects = projectsRef.current;
      if (!curThreads || !curProjects) return;
      const order = visibleThreads(
        curProjects.filter((p) => !p.isShelved),
        curThreads.filter((x) => !x.isInPanel || !x.parentThreadId),
      );
      const idx = order.findIndex((x) => x.id === threadId);
      if (idx < 0) return;
      const neighbor = order[idx + 1] ?? order[idx - 1];
      if (!neighbor || neighbor.messages.length === 0) return;
      const key = `${threadId}|${neighbor.id}|${neighbor.updatedAt}`;
      if (prewarmedRef.current === key) return;
      prewarmedRef.current = key;
      const labels: MarkdownLabels = {
        copy: t("Copy"),
        copied: t("Copied"),
        renderDelegation: delegationCard,
      };
      const sources = neighbor.messages
        .slice(-TIMELINE_WINDOW.initial)
        .filter((m) => m.role === "assistant" && m.status !== "streaming")
        .map((m) =>
          m.content.replaceAll(
            `*${INTERRUPTED_MARKER}*`,
            `*[${t("interrupted by restart — not resumed")}]*`,
          ),
        );
      prewarmMarkdown(sources, labels);
    }, 60);
    return () => window.clearTimeout(timer);
  }, [threadId, props.threads?.length, props.projects?.length, t]);
  // P2-40: panels open on their own only under the Single/Independent
  // layouts (frozen hydraAutoOpensPanels); Off shows the working pill.
  // Only a new head count may auto-open — the layout flip alone never
  // re-opens a dismissed panel (frozen ThreadRuntime parity).
  useEffect(() => {
    if (heads.length > headCount.current && props.settings?.hydraAutoOpensPanels !== false) {
      setPanelState((s) => nextHydraPanelState(s, "auto-open", true));
    }
    headCount.current = heads.length;
  }, [heads.length]);

  // P2-40 "One per sub-agent" (frozen hydraAutoPopsHeads +
  // hydraAutoPopHeld): under Independent with the panels allowed to
  // open, every head after the first pops its own floating panel.
  // Dismissing one holds it closed until the team panel is dismissed;
  // the head stays reachable in the team panel.
  const [popHeld, setPopHeld] = useState<ReadonlySet<string>>(new Set());
  const popsOn = hydraPanelLayout(props.settings ?? {}) === "independent";
  // Frozen PanelReserve: while automatic pops sit beside the column,
  // the timeline and composer leave their side room instead of sliding
  // underneath them. The measured pop layer owns the value because the
  // reserve depends on the live pane width.
  const [popReserve, setPopReserve] = useState({
    left: 0,
    right: 0,
    ownsLeft: false,
    ownsRight: false,
  });
  const updatePopReserve = useCallback(
    (
      next: { left: number; right: number },
      occupiedSides: { left: boolean; right: boolean },
    ) =>
      setPopReserve((prev) => {
        const value = {
          left: next.left,
          right: next.right,
          ownsLeft: occupiedSides.left,
          ownsRight: occupiedSides.right,
        };
        return prev.left === value.left &&
          prev.right === value.right &&
          prev.ownsLeft === value.ownsLeft &&
          prev.ownsRight === value.ownsRight
          ? prev
          : value;
      }),
    [],
  );

  // P2-69 blank-reply watchdog & repaint healing: detect terminal assistant
  // replies that remain blank or unpainted after sub-agent dispatch,
  // Worked-for folds, or window/visibility restores, and heal them via
  // composited repaint or bounded remount without losing scroll position.
  const threadRef = useRef(thread);
  const mdLabelsRef = useRef(mdLabels);
  const tRef = useRef(t);
  threadRef.current = thread;
  mdLabelsRef.current = mdLabels;
  tRef.current = t;

  const foldedTurnKey = useMemo(
    () => Array.from(foldedTurnMeta.keys()).map((g) => g.turnId).join(","),
    [foldedTurnMeta],
  );
  let terminalAssistantsKey = "";
  for (const item of windowedItems) {
    if (item.kind === "lone") {
      const m = item.message;
      if (m.role === "assistant" && m.status !== "streaming") {
        terminalAssistantsKey += `${m.id}:${m.status}:${m.content.length}|`;
      }
    } else {
      for (const m of item.messages) {
        if (m.role === "assistant" && m.status !== "streaming") {
          terminalAssistantsKey += `${m.id}:${m.status}:${m.content.length}|`;
        }
      }
    }
  }
  const headsLayoutKey = `${heads.length}:${heads.filter((h) => h.hydraHead?.status === "running").length}:${hydraPanelHidden ? 1 : 0}:${popsOn ? 1 : 0}`;

  const runReplyHealRef = useRef<(repaintVisible: boolean) => void>(() => {});
  runReplyHealRef.current = (repaintVisible: boolean) => {
    const el = timelineRef.current;
    if (!el) return;
    const curThread = threadRef.current;
    const curLabels = mdLabelsRef.current;
    const tr = tRef.current;
    auditAndHealTimeline(el, {
      repaintVisible,
      canHeal: (messageId, sourceLen, status) => {
        const sig = `${status}:${sourceLen}`;
        const prev = healAttemptsRef.current.get(messageId);
        const count = prev && prev.sig === sig ? prev.count : 0;
        return count < 2;
      },
      onHeal: (messageIds) => {
        const dist = el.scrollHeight - el.clientHeight - el.scrollTop;
        healScrollRef.current = {
          scrollTop: el.scrollTop,
          wasAtBottom: dist <= 2,
        };
        const articles = el.querySelectorAll<HTMLElement>(
          "article.msg.assistant[data-mid]",
        );
        for (const id of messageIds) {
          const msg = curThread?.messages.find((x) => x.id === id);
          if (msg) {
            const displaySource = msg.content.includes(INTERRUPTED_MARKER)
              ? msg.content.replaceAll(
                  `*${INTERRUPTED_MARKER}*`,
                  `*[${tr("interrupted by restart — not resumed")}]*`,
                )
              : msg.content;
            invalidateMarkdownCache(displaySource, curLabels);
          }
          let articleEl: HTMLElement | null = null;
          for (let i = 0; i < articles.length; i++) {
            if (articles[i]!.dataset.mid === id) {
              articleEl = articles[i]!;
              break;
            }
          }
          const bodyEl = articleEl?.querySelector<HTMLElement>(".msg-body");
          const sourceLen = Number(
            bodyEl?.dataset?.mdSourceLen ?? String(msg?.content.trim().length ?? 0),
          );
          const status = articleEl?.dataset?.msgStatus ?? msg?.status ?? "";
          const sig = `${status}:${sourceLen}`;
          const prev = healAttemptsRef.current.get(id);
          const nextCount = (prev && prev.sig === sig ? prev.count : 0) + 1;
          healAttemptsRef.current.set(id, { sig, count: nextCount });
        }
        setHealEpochs((prev) => {
          const next = { ...prev };
          for (const id of messageIds) next[id] = (next[id] ?? 0) + 1;
          return next;
        });
      },
    });
  };

  const scheduleReplyHealRef = useRef<
    (repaintVisible: boolean, armWatchdog: boolean) => void
  >(() => {});
  scheduleReplyHealRef.current = (repaintVisible: boolean, armWatchdog: boolean) => {
    const tm = healTimersRef.current;
    if (tm.raf !== undefined) window.cancelAnimationFrame(tm.raf);
    tm.raf = window.requestAnimationFrame(() => {
      tm.raf = undefined;
      runReplyHealRef.current(repaintVisible);
    });
    if (armWatchdog) {
      if (tm.watch1 !== undefined) window.clearTimeout(tm.watch1);
      if (tm.watch2 !== undefined) window.clearTimeout(tm.watch2);
      tm.watch1 = window.setTimeout(() => {
        tm.watch1 = undefined;
        runReplyHealRef.current(false);
      }, 300);
      tm.watch2 = window.setTimeout(() => {
        tm.watch2 = undefined;
        runReplyHealRef.current(false);
      }, 900);
    }
  };

  useLayoutEffect(() => {
    const saved = healScrollRef.current;
    const el = timelineRef.current;
    if (!saved || !el) return;
    healScrollRef.current = null;
    if (saved.wasAtBottom) {
      setTimelineProgrammaticTop(el, Math.max(0, el.scrollHeight - el.clientHeight));
    } else {
      setTimelineProgrammaticTop(el, saved.scrollTop);
    }
    auditAndHealTimeline(el, { repaintVisible: true });
  }, [healEpochs]);

  useEffect(() => {
    if (!threadId) return;
    scheduleReplyHealRef.current(true, true);
  }, [threadId, terminalAssistantsKey, headsLayoutKey, foldedTurnKey, timelineVisible]);

  useEffect(() => {
    const wasPaused = wasPausedRef.current;
    wasPausedRef.current = appPaused;
    if (wasPaused && !appPaused && threadId) {
      scheduleReplyHealRef.current(true, true);
    }
  }, [appPaused, threadId]);

  useEffect(() => {
    const el = timelineRef.current;
    if (!el) return;
    let lastW = el.clientWidth;
    let lastH = el.clientHeight;
    const onToggle = () => scheduleReplyHealRef.current(true, true);
    const onFocus = () => scheduleReplyHealRef.current(true, true);
    const onVisibility = () => {
      if (document.visibilityState !== "hidden") {
        scheduleReplyHealRef.current(true, true);
      }
    };
    el.addEventListener("toggle", onToggle, true);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    const ro =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            const w = el.clientWidth;
            const h = el.clientHeight;
            if (w <= 0 || h <= 0) return;
            if (w !== lastW || h !== lastH) {
              lastW = w;
              lastH = h;
              scheduleReplyHealRef.current(true, true);
            }
          });
    ro?.observe(el);
    return () => {
      el.removeEventListener("toggle", onToggle, true);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
      ro?.disconnect();
      const tm = healTimersRef.current;
      if (tm.raf !== undefined) {
        window.cancelAnimationFrame(tm.raf);
        tm.raf = undefined;
      }
      if (tm.watch1 !== undefined) {
        window.clearTimeout(tm.watch1);
        tm.watch1 = undefined;
      }
      if (tm.watch2 !== undefined) {
        window.clearTimeout(tm.watch2);
        tm.watch2 = undefined;
      }
    };
  }, [thread != null, threadId]);

  const chatClassName = `chat${narrowChrome ? " chrome-narrow" : ""}${chromeFitClassName(chromeFitLevel)}`;

  if (!thread) {
    const isFirstLaunch =
      (props.projects?.length ?? 0) === 0 && (props.threads?.length ?? 0) === 0;
    const welcomeInfo = props.info ?? {
      mode: props.mode,
      providerId: props.mode,
      providerLabel: props.providerLabel,
      ...(props.codex ? { codex: props.codex } : {}),
    };
    return (
      <main ref={chatRef} className={chatClassName}>
        {props.sidebarCollapsed && props.onToggleSidebar && (
          <header className="chat-head chat-head-empty">
            <button
              type="button"
              className="head-action sidebar-reopen"
              title={t("Toggle sidebar")}
              aria-label={t("Toggle sidebar")}
              onClick={props.onToggleSidebar}
            >
              ☰
            </button>
          </header>
        )}
        {isFirstLaunch ? (
          <WelcomeView
            info={welcomeInfo}
            readOnly={props.readOnly === true}
            settingsOpen={props.settingsOpen}
            onOpenSettings={props.onOpenSettings}
          />
        ) : (
          <NoThreadView
            readOnly={props.readOnly === true}
            settings={props.settings}
          />
        )}
      </main>
    );
  }

  const turn = thread.turn;
  const waiting = turn?.status === "waiting-approval";
  // P1-35: frozen continuableTurnID — the Continue affordance shows on a
  // failed or stopped last turn of an ordinary thread. Heads continue
  // from the Hydra panel; codex without a provider binding has no
  // session to resume; the engine re-checks the gate on turns:continue.
  const continuable =
    thread.isArchived !== true &&
    !thread.hydraHead &&
    !!turn &&
    (turn.status === "error" ||
      turn.status === "cancelled" ||
      turn.status === "denied" ||
      turn.status === "interrupted") &&
    (props.mode !== "codex" || thread.providerThread !== undefined);
  const hadInterrupted = thread.messages.some((m) => m.status === "interrupted");
  const syntheticStdio = props.mode === "synthetic-stdio";
  const codex = props.mode === "codex" ? props.codex : undefined;
  const badgeText = syntheticStdio
    ? t("Synthetic stdio")
    : codex
      ? codex.state === "fixture"
        ? t("Codex fixture")
        : t("Codex")
      : t("Mock Provider");
  const badgeTitle = syntheticStdio
    ? t("Controlled local child process — no real model, tools or network")
    : codex
      ? codex.state === "fixture"
        ? t("Offline Codex protocol fixture — deterministic, no real CLI or model")
        : codex.state === "unconfigured"
          ? t("Codex app-server is not configured")
          : t("Codex app-server — real launch not yet verified")
      : t("Synthetic provider — no real model, tools or commands");

  const hasDirectory = props.directory !== undefined && props.directory !== null;
  const placement = props.placement ?? localPlacement;
  const onPlacement = props.onPlacement ?? localPlace;
  const terminalActive = terminalShown(placement);

  return (
    <main ref={chatRef} className={chatClassName}>
      <header className="chat-head">
        {props.sidebarCollapsed && props.onToggleSidebar && (
          <button
            type="button"
            className="head-action sidebar-reopen"
            title={t("Toggle sidebar")}
            aria-label={t("Toggle sidebar")}
            onClick={props.onToggleSidebar}
          >
            ☰
          </button>
        )}
        <h1>{thread.title}</h1>
        <span className="badge mock chat-status-badge" title={badgeTitle}>
          {badgeText}
        </span>
        {turn && (turn.status === "running" || waiting) && (
          <span className="badge">
            {waiting ? t("Waiting for approval") : `${t("Working")}`}
            {!waiting && <span className="dots" aria-hidden="true" />}
          </span>
        )}
        <div className="chat-head-drag-space" aria-hidden="true" />
        <div className="chat-top-controls">
          <HydraMark
            thread={thread}
            heads={heads}
            settings={props.settings}
            buttonRef={hydraMarkBtnRef}
            readOnly={props.readOnly === true}
            panelHidden={hydraPanelHidden}
            onTogglePanel={() =>
              setPanelState((s) =>
                nextHydraPanelState(
                  s,
                  "toggle",
                  props.settings?.hydraAutoOpensPanels !== false,
                ),
              )
            }
            {...(props.onOpenSettings ? { onOpenSettings: props.onOpenSettings } : {})}
          />
          {offTopHelper && (
            <div className="chrome-capsule chat-helper-capsule">
              <button
                type="button"
                className="helper-working-btn"
                title={t("Show the sub-agent panel")}
                aria-label={t("Show the sub-agent panel")}
                aria-valuetext={t("Sub-agent working")}
                disabled={props.readOnly === true}
                onClick={() =>
                  void callApi("threads:show-helper", { id: offTopHelper.id }).catch(() => {})
                }
              >
                <span className="helper-working-glyph" aria-hidden="true">
                  <span />
                  <span />
                </span>
                <MiniSpinner />
              </button>
            </div>
          )}
          {hasDirectory && thread.projectId !== null && (
            <BranchMenu
              threadId={thread.id}
              worktree={thread.worktreeDir !== undefined}
              directory={props.directory}
              running={turn?.status === "running" || turn?.status === "waiting-approval"}
              readOnly={props.readOnly === true}
              onWorktree={() => setWorktreeOpen(true)}
            />
          )}
          {props.onToggleDock && (
            <div className="chrome-capsule terminal-dock-capsule">
              <button
                className={`term-toggle ${terminalActive ? "on" : ""}`}
                data-terminal-toggle="true"
                onClick={() => props.onToggleDock!("terminal")}
                aria-pressed={terminalActive}
                title={t("Terminal")}
              >
                {t("Terminal")}
              </button>
              <button
                className={`term-toggle ${props.dock === "git" ? "on" : ""}`}
                onClick={() => props.onToggleDock!("git")}
                aria-pressed={props.dock === "git"}
                title={t("Git")}
              >
                {t("Git")}
              </button>
            </div>
          )}
          <ThreadChangesTab threadId={thread.id} toggleSeq={props.changesToggleSeq} />
          <div className="openin more-controls" ref={moreRef}>
            <button
              ref={moreBtnRef}
              type="button"
              className={`head-action more-controls-btn${moreOpen ? " active" : ""}`}
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              aria-label={t("More controls")}
              title={t("More controls")}
              disabled={props.readOnly === true}
              onClick={(e) => {
                if (!moreOpen) {
                  setMoreAnchor(rectToAnchor(e.currentTarget.getBoundingClientRect()));
                }
                setMoreOpen((o) => !o);
              }}
            >
              ⋯
            </button>
            {moreOpen && (
              <div
                ref={moreMenuRef}
                className="openin-menu more-controls-menu"
                role="menu"
                aria-label={t("More controls")}
                style={anchoredPopoverStyle(moreMenuPos)}
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMoreOpen(false);
                    void callApi("threads:forward", { threadId: thread.id }).catch(() => {});
                  }}
                >
                  {t("Forward to new thread")}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMoreOpen(false);
                    setWorktreeOpen(true);
                  }}
                >
                  {thread.worktreeDir ? `⎇ ${t("Thread worktree")}` : t("Thread worktree")}
                </button>
                {props.project && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMoreOpen(false);
                      setScriptsOpen(true);
                    }}
                  >
                    ▶ {t("Scripts")}
                  </button>
                )}
                <div className="openin-divider" aria-hidden="true" />
                <OpenInItems
                  threadId={thread.id}
                  hasDirectory={hasDirectory}
                  open={moreOpen}
                  onClose={() => setMoreOpen(false)}
                  itemProps={{ "data-openin-item": "true" }}
                />
              </div>
            )}
          </div>
          <ToolboxPanel
            thread={thread}
            placement={placement}
            onPlacement={onPlacement}
            refreshKey={`${thread.messages.length}:${turn?.id ?? ""}:${turn?.status ?? ""}`}
            readOnly={props.readOnly === true}
            git={
              hasDirectory && thread.projectId
                ? {
                    projectId: thread.projectId,
                    worktree: thread.worktreeDir !== undefined,
                    running: turn?.status === "running" || turn?.status === "waiting-approval",
                  }
                : undefined
            }
          />
        </div>
      </header>
      {thread && props.threads && (!hydraPanelHidden || !!thread.hydraHead) && (
        <HydraPanel
          thread={thread}
          threads={props.threads}
          readOnly={props.readOnly === true}
          focusSeq={panelFocusSeq}
          onDismiss={() => {
            // Frozen dismissHydraHeads: dismissing the team panel releases
            // every automatic-pop hold, so the held heads pop again when
            // the team panel returns.
            setPopHeld(new Set());
            setPanelState((s) =>
              nextHydraPanelState(
                s,
                "dismiss",
                props.settings?.hydraAutoOpensPanels !== false,
              ),
            );
            requestAnimationFrame(() =>
              hydraMarkBtnRef.current?.focus({ preventScroll: true }),
            );
          }}
        />
      )}
      {thread && !thread.hydraHead && popsOn && !hydraPanelHidden && (
        <AutoPopPanels
          heads={heads}
          parentTitle={thread.title}
          readOnly={!!props.readOnly}
          settings={props.settings}
          popHeld={popHeld}
          onHold={(id) => setPopHeld((s) => new Set(s).add(id))}
          onReserve={updatePopReserve}
        />
      )}
      {props.readOnly && (
        <div className="banner error" role="alert">
          {t(
            "Closing failed earlier — the app is read-only and no new turns can start. Retry closing from the system menu.",
          )}
        </div>
      )}
      {hadInterrupted && (
        <div className="banner" role="status">
          {t("This thread had an interrupted turn. It was not resumed automatically.")}
        </div>
      )}
      {turn?.status === "error" && (
        <div className="banner error" role="alert">
          {t("Error")}: {turn.error ? translateError(t, turn.error) : null}
        </div>
      )}
      <div
        className={`timeline-wrap${popReserve.ownsLeft ? " pop-reserve-left" : ""}`}
        style={{
          paddingLeft: popReserve.left || undefined,
          paddingRight: popReserve.right || undefined,
        }}
      >
      <div
        className="timeline"
        role="log"
        aria-live="polite"
        ref={timelineRef}
        data-chat-id={thread.id}
        tabIndex={0}
        onKeyDown={(ev) => {
          if (isTimelineScrollKey(ev.key)) {
            timelineWheelUntilRef.current = performance.now() + 650;
          }
        }}
        onWheel={() => {
          timelineWheelUntilRef.current = performance.now() + 650;
        }}
        onTouchStart={() => {
          timelineWheelUntilRef.current = performance.now() + 900;
        }}
        onTouchMove={() => {
          timelineWheelUntilRef.current = performance.now() + 900;
        }}
        onTouchEnd={() => {
          timelineWheelUntilRef.current = performance.now() + 450;
        }}
        onTouchCancel={() => {
          timelineWheelUntilRef.current = 0;
        }}
        onPointerDown={() => {
          timelineInteractRef.current = true;
          timelineWheelUntilRef.current = performance.now() + 650;
        }}
        onPointerUp={endTimelineInteraction}
        onPointerCancel={endTimelineInteraction}
        onPointerLeave={(ev) => {
          if (ev.buttons === 0) endTimelineInteraction();
        }}
        onScroll={() => {
          const el = timelineRef.current;
          if (!el) return;
          const now = performance.now();
          const scrollTop = el.scrollTop;
          const scrollHeight = el.scrollHeight;
          const dist = scrollHeight - scrollTop - el.clientHeight;
          const prev = timelineLastScrollRef.current;
          // Bottom growth does not move scrollTop by itself. Subtract the
          // movement our own snaps/restores applied since the last scroll
          // event so a coalesced event still exposes the reader's part. The
          // pre-write distance is kept separately: a wheel-up that is
          // coalesced with the follow snap otherwise gets evaluated only at
          // the post-snap bottom and can never release the pin.
          const programmaticDelta = timelineProgrammaticDeltaRef.current;
          const pendingProgrammaticWrites = timelineProgrammaticWritesRef.current;
          const preProgrammaticDist = timelinePreProgrammaticDistRef.current;
          timelineProgrammaticDeltaRef.current = 0;
          timelineProgrammaticWritesRef.current = 0;
          timelinePreProgrammaticDistRef.current = 0;
          const delta = prev ? scrollReaderDelta(scrollTop, prev.top, programmaticDelta) : 0;
          const user = now < timelineWheelUntilRef.current || timelineInteractRef.current;
          // Writes are acknowledged by the movement they actually applied,
          // never by a time window. If a scrollbar drag coalesces with a
          // streaming snap, the residual after subtracting that snap remains
          // visible here as reader movement instead of being suppressed for
          // as long as streaming keeps snapping.
          const writeExplained = scrollWriteExplained(delta, pendingProgrammaticWrites);
          const heightShrank = prev !== null && scrollHeight < prev.height;
          // Scrollbar movement can still lack a usable input event, but a
          // residual is reader input only when neither the measured write
          // nor a document shrink clamp explains it. Keyboard scrolling is
          // explicit input through onKeyDown instead.
          const unexplainedUp = scrollUnexplainedUp({
            delta,
            userScrolling: user,
            programmatic: writeExplained,
            heightShrank,
          });
          timelineLastScrollRef.current = { top: scrollTop, height: scrollHeight };
          // A genuine wheel/touch/pointer/keyboard scroll wins even while a
          // programmatic snap is settling; a measured shrink clamp never does.
          if (scrollFollowRelease(dist, delta, user, unexplainedUp, preProgrammaticDist)) {
            timelineFollowingRef.current = false;
          }
          const preReaderDist = scrollPreReaderDistanceFromBottom(dist, delta);
          if (delta > 0.1 && scrollFollowRepin(dist, preReaderDist)) {
            timelineFollowingRef.current = true;
          }
          // P1-26/P2-30: page one chunk inside the top screenful, never
          // chained by one gesture; hard-top landings bypass the cooldown,
          // and the pill remains the fallback when no scroll event fires. A
          // measured programmatic landing does not chain another page, but
          // real input exposed in the residual still does.
          if (
            !heightShrank &&
            (!writeExplained || user || unexplainedUp) &&
            shouldPageHistory({
              scrollTop,
              viewportHeight: el.clientHeight,
              delta,
              hidden: windowedHidden,
              lastPageAt: timelineLastPageRef.current,
              now: Date.now(),
            })
          ) {
            pageEarlier();
          }
        }}
      >
        {windowedHidden > 0 && (
          <button type="button" className="history-pill" onClick={pageEarlier}>
            {t("Show %lld earlier messages", String(windowedHidden))}
          </button>
        )}
        {thread.messages.length === 0 && !thread.branchOrigin && (
          <NewThreadPrompt
            thread={thread}
            project={props.project ?? null}
            projects={props.projects ?? []}
          />
        )}
        {(() => {
          // A84 (frozen StreamVeil): the tail that just flushed dissolves
          // in once; the fade length follows an EMA of the gaps between
          // flushes, clamped 120–400ms. Settled text never animates.
          const veilFor = (m: Message): { chars: number; ms: number } | null => {
            if (m.status !== "streaming") {
              veilRef.current.delete(m.id);
              return null;
            }
            const now = performance.now();
            const rec = veilRef.current.get(m.id);
            const chars = m.content.length - (rec?.len ?? 0);
            const gap = rec ? now - rec.at : null;
            const ema =
              rec && chars > 0 && gap !== null
                ? rec.ema == null
                  ? gap
                  : rec.ema * 0.7 + gap * 0.3
                : (rec?.ema ?? null);
            if (chars <= 0) {
              // Frozen dissolve-in-once: within the fade window the same
              // veil stays mounted so the animation completes; settled
              // text (window past) renders plainly even mid-stream.
              if (rec?.veil && now < rec.veilUntil) return rec.veil;
              return null;
            }
            const ms = Math.min(400, Math.max(120, (ema ?? 80) * 3));
            const veil = { chars, ms };
            veilRef.current.set(m.id, {
              len: m.content.length,
              ema,
              at: now,
              veil,
              veilUntil: now + ms,
            });
            return veil;
          };
          // P1-29: while a message streams, render through the incremental
          // parse; once it settles the state drops and the plain whole
          // render produces the identical final tree.
          const mdFor = (
            m: Message,
            source: string,
            labels: MarkdownLabels | undefined,
            veil: { chars: number; ms: number } | null,
          ): React.ReactNode => {
            if (m.status !== "streaming") {
              const c = mdCoordRef.current.get(m.id);
              if (c) {
                c.dispose();
                mdCoordRef.current.delete(m.id);
              }
              return renderMarkdown(source, labels);
            }
            return mdCoordFor(m.id).parse(source, labels, veil);
          };
          const renderMessage = (m: Message): React.JSX.Element | null => {
          const ck = m.role === "assistant" && m.turnId
            ? ckpts.find((r) => r.turnId === m.turnId)
            : undefined;
          if (m.kind === "reasoning") {
            // Frozen TimelineGroup.build: thinking NEVER renders as a row
            // of its own — it only lives behind the running indicator's
            // chevron while the turn is live (and showReasoning is on).
            return null;
          }
          if (m.kind === "plan") {
            return (
              <details
                key={m.id}
                className={`msg plan-block ${m.status}`}
                open
              >
                <summary>
                  {t("Plan")}
                  {m.status === "streaming" && (
                    <span className="plan-spin">
                      <WorkingSpinner cellSize={3} />
                    </span>
                  )}
                </summary>
                <div className="msg-body plan-body">
                  {mdFor(m, m.content, mdLabels, veilFor(m))}
                </div>
              </details>
            );
          }
          if (m.kind === "todos") {
            const steps = m.steps ?? [];
            const doneCount = steps.filter((st) => st.status === "done").length;
            return (
              <div key={m.id} className="msg todo-block" role="status">
                <div className="todo-head">
                  {t("Steps")} {doneCount}/{steps.length}
                </div>
                <ul className="todo-list">
                  {steps.map((st, i) => (
                    <li key={i} className={`todo-step s-${st.status}`}>
                      <span className="todo-mark" aria-hidden="true">
                        {st.status === "done" ? "✓" : st.status === "active" ? "▸" : "○"}
                      </span>
                      {st.text}
                    </li>
                  ))}
                </ul>
              </div>
            );
          }
          if (m.kind === "notice") {
            // Frozen NoticeRow: level glyph + tinted pill for warning/error,
            // plain inline text for info.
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
          if (m.kind === "tool" && m.tool) {
            // Frozen: while the turn runs its tool entries fold into the
            // working indicator's chevron — never rows of their own.
            if (turn?.status === "running" && m.turnId === turn.id) return null;
            return <ToolMsgRow key={m.id} m={m} />;
          }
          // F04 / P2-51 (v3.0.0 MessagePopoverMenu): right-click opens the
          // message's context menu at the pointer — single Copy (for a
          // selection) or Copy all (whole message as Markdown), plus Add
          // to reply on replies or rewind rows on user prompts.
          const openMsgMenu = (e: React.MouseEvent) => {
            if (m.role !== "assistant" && m.role !== "user") return;
            if (m.hydraBrief === true || m.hydraHeads !== undefined) return;
            const el = e.target as HTMLElement;
            if (el.closest("a[data-md-link]")) return;
            // Streaming prose is not copyable yet. Suppress the message
            // popover entirely here rather than exposing Copy/Copy all on
            // a partial body through the context menu.
            if (m.status === "streaming") return;
            e.preventDefault();
            const article = el.closest("article.msg");
            const sel = window.getSelection();
            // A drag may validly span several replies in the document. It
            // is still not THIS reply's owned selection: quoting or Copy
            // must never borrow neighbouring words, so cross-reply drags
            // fall back to the whole message exactly like frozen
            // SelectionCopy's owner check.
            const selection = sel ? ownedMessageSelectionText(sel, article) : null;
            const canBranch =
              m.turnId !== undefined &&
              props.readOnly !== true &&
              turn?.status !== "running" &&
              turn?.status !== "waiting-approval";
            setMsgMenu({
              text: m.content,
              selection: selection === "" ? null : selection,
              role: m.role,
              threadId: thread.id,
              messageId: m.id,
              canBranch,
              // F09: rewind rows only show for messages that belong to
              // a turn (system notes in this list carry no turnId).
              ...(m.turnId !== undefined ? { turnId: m.turnId } : {}),
              x: e.clientX,
              y: e.clientY,
            });
          };
          const peeled = m.role === "user" ? peelQuotes(m.content) : null;
          const displaySource =
            m.role === "assistant"
              ? m.content.includes(INTERRUPTED_MARKER)
                ? m.content.replaceAll(
                    `*${INTERRUPTED_MARKER}*`,
                    `*[${t("interrupted by restart — not resumed")}]*`,
                  )
                : m.content
              : "";
          const healEpoch = healEpochs[m.id] ?? 0;
          const isPlainUser =
            m.role === "user" && m.hydraBrief !== true && m.hydraHeads === undefined;
          const editTarget = m.role === "user" ? clientStore.editTarget(thread.id) : undefined;
          const isEditing = editTarget?.messageId === m.id;
          const canEditMessage =
            isPlainUser && m.turnId !== undefined && props.readOnly !== true;
          const userBody = isPlainUser ? (peeled?.body ?? m.content) : "";
          const userPreview = isPlainUser ? userPromptPreview(userBody) : "";
          const promptExpanded = expandedPrompts[m.id] === true;
          const shownUserBody = promptExpanded ? userBody : userPreview;
          return (
            <article
              key={m.id}
              data-mid={m.id}
              {...(m.role === "assistant" ? { "data-msg-status": m.status } : {})}
              className={`msg ${m.role} ${m.status}${m.role === "user" ? (isPlainUser ? " plain-user" : " composite-user") : ""}`}
              onContextMenu={openMsgMenu}
            >
              {m.role === "assistant" ? (
                <div
                  key={healEpoch > 0 ? `body-h${healEpoch}` : "body"}
                  className="msg-body"
                  data-md-source-len={String(displaySource.trim().length)}
                  {...(healEpoch > 0 ? { "data-heal-epoch": String(healEpoch) } : {})}
                >
                  {mdFor(m, displaySource, mdLabels, veilFor(m))}
                </div>
              ) : m.hydraBrief === true ? (
                // Frozen HydraBriefRow: the lead's brief arrives on the
                // head's thread as a pill — the markdown lives in its
                // popover, not in a raw user bubble.
                <div className="msg-body">
                  <HydraBriefPill
                    thread={thread}
                    {...(m.turnId !== undefined ? { turnId: m.turnId } : {})}
                    content={m.content}
                  />
                </div>
              ) : m.hydraHeads !== undefined ? (
                // Frozen HydraReportRow: a heads' report batch is a pill
                // on the user's side — the digest lives in its popover,
                // not in a raw-text bubble.
                <div className="msg-body">
                  <HydraReportRow heads={m.hydraHeads} content={m.content} />
                </div>
              ) : isPlainUser ? (
                <div className="user-message-stack">
                  {m.attachments && m.attachments.length > 0 && (
                    <span className="msg-attach">
                      {m.attachments.map((a) => (
                        <AttachChip
                          key={a.id}
                          threadId={thread.id}
                          id={a.id}
                          name={a.name}
                          size={a.size}
                          ro
                        />
                      ))}
                    </span>
                  )}
                  {(peeled?.quotes ?? []).length > 0 && (
                    <span className="user-quote-chips">
                      {(peeled?.quotes ?? []).map((q) => (
                        <span className="quote-chip ro" key={q.id} title={q.text}>
                          <span className="quote-chip-text">{quoteExcerpt(q.text)}</span>
                        </span>
                      ))}
                    </span>
                  )}
                  {shownUserBody !== "" && (
                    <UserBubbleSurface>{shownUserBody}</UserBubbleSurface>
                  )}
                  {userPreview !== userBody && (
                    <button
                      type="button"
                      className="prompt-show-more"
                      onClick={() => {
                        setExpandedPrompts((prev) => ({ ...prev, [m.id]: !promptExpanded }));
                      }}
                    >
                      {t(promptExpanded ? "Show less" : "Show more")}
                    </button>
                  )}
                  <div className="msg-hover-line user-hover-line">
                    {canEditMessage && (
                      <button
                        type="button"
                        className={`msg-edit${isEditing ? " editing" : ""}`}
                        title={t("Edit message")}
                        aria-label={t("Edit message")}
                        onClick={() => {
                          if (isEditing) clientStore.clearEditTarget(thread.id);
                          else clientStore.beginEdit(thread.id, m.turnId!, m.id, m.content);
                        }}
                      >
                        ✎
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <div className="msg-body">
                  {m.role === "system"
                    ? translateNotice(t, peeled?.body ?? m.content)
                    : (peeled?.body ?? m.content)}
                </div>
              )}
              {m.role === "user" && !isPlainUser && m.attachments && m.attachments.length > 0 && (
                <span className="msg-attach">
                  {m.attachments.map((a) => (
                    <AttachChip
                      key={a.id}
                      threadId={thread.id}
                      id={a.id}
                      name={a.name}
                      size={a.size}
                      ro
                    />
                  ))}
                </span>
              )}
              {m.role !== "user" && statusLabel(t, m) && (
                <span className="status-line">{statusLabel(t, m)}</span>
              )}
              {ck && (
                <div className={`ckpt-card s-${ck.status}`} role="status">
                  <span className="ckpt-state">
                    {ck.status === "complete"
                      ? t("Checkpoint captured")
                      : ck.status === "capturing"
                        ? t("Capturing checkpoint…")
                        : ck.status === "invalidated"
                          ? t("Checkpoint invalidated")
                          : t("Checkpoint unavailable")}
                  </span>
                  {ck.reason && <span className="ckpt-reason">{ck.reason}</span>}
                  {ck.touchedPaths.length > 0 && (
                    <span className="ckpt-paths">
                      {t("Files")}: {ck.touchedPaths.slice(0, 5).join(", ")}
                      {ck.touchedPaths.length > 5 ? ` +${ck.touchedPaths.length - 5}` : ""}
                    </span>
                  )}
                  {ck.status === "complete" && !ck.stale && (
                    <button
                      className="ckpt-preview-btn"
                      onClick={() => setPreviewTurn(ck.turnId)}
                    >
                      {t("Preview restore")}
                    </button>
                  )}
                  {ck.status === "complete" && ck.stale && (
                    <span className="ckpt-reason">{t("workspace changed — preview unavailable")}</span>
                  )}
                </div>
              )}
            </article>
          );
          };

          // F03 (frozen TurnFinishedBlock, bounded): messages cluster into
          // turn groups by turnId. The LIVE turn (thread.turn — running or
          // its last completed state) renders flat as before; earlier turns
          // keep user/assistant/system rows open while their work steps
          // fold into one "Worked for %@" details block. Undo/paging/
          // chronological toggles stay out of this cut.
          // P1-26: only the newest `timelineVisible` items mount; the rest
          // page in on scroll-back (frozen TimelineWindow). The windowed
          // slice comes from the memoized items above.
          const renderTurnSteps = (g: TurnGroup): React.ReactNode => {
            const meta = foldedTurnMeta.get(g);
            if (!meta)
              return g.messages.map(renderMessage);
            const { steps, stepIds, stateLabel } = meta;
            // v3.2.2 TurnFinishedBlock: the user prompt(s) lead the turn;
            // the quiet worked line follows them, then a hairline, the opened
            // steps card, and finally the plain reply. The disclosure carries
            // no step count or activity bar — the steps themselves are the
            // only thing it opens.
            const expanded = expandedTurns[g.turnId] === true;
            const userRows = g.messages.filter((m) => m.role === "user");
            const openRows = g.messages.filter(
              (m) =>
                m.role !== "user" &&
                !stepIds.has(m.id) &&
                (m.role !== "assistant" || m.content.trim() !== ""),
            );
            const stepsShown = expanded && steps.length > 0;
            return (
              <div key={`turn-${g.turnId}`} className="turn-finished-block" data-turn-id={g.turnId}>
                {userRows.map(renderMessage)}
                <div className="turn-worked-row">
                  <button
                    type="button"
                    className="turn-steps"
                    aria-expanded={expanded}
                    title={t(expanded ? "Hide this turn's steps" : "Show this turn's steps")}
                    aria-label={t(expanded ? "Hide this turn's steps" : "Show this turn's steps")}
                    onClick={() => {
                      setExpandedTurns((prev) => ({ ...prev, [g.turnId]: !expanded }));
                    }}
                  >
                    <span className="turn-steps-label">{stateLabel}</span>
                    <span className={`turn-steps-chevron${expanded ? " open" : ""}`} aria-hidden="true">›</span>
                  </button>
                </div>
                {(openRows.length > 0 || stepsShown) && <div className="turn-hairline" aria-hidden="true" />}
                {stepsShown && (
                  <div className="turn-steps-body">{steps.map(renderMessage)}</div>
                )}
                {openRows.length > 0 && (
                  <div className="turn-open-rows">{openRows.map(renderMessage)}</div>
                )}
              </div>
            );
          };
          // P1-44: the provenance row sits under the copied history, or at the
          // top when empty or rewound past the copied anchor.
          const origin = thread.branchOrigin;
          const originRow = origin ? (
            <BranchOriginRow
              key="branch-origin"
              origin={origin}
              sourceExists={(props.threads ?? []).some((x) => x.id === origin.sourceThreadId)}
            />
          ) : null;
          const anchor = origin?.lastCopiedMessageId;
          let placedOrigin = false;
          const rows = windowedItems.flatMap((item: TimelineItem) => {
            const row =
              item.kind === "lone" ? renderMessage(item.message) : renderTurnSteps(item);
            const anchored =
              originRow !== null &&
              anchor !== undefined &&
              (item.kind === "lone"
                ? item.message.id === anchor
                : item.messages.some((m) => m.id === anchor));
            if (anchored && row !== null) {
              placedOrigin = true;
              return [row, originRow];
            }
            return [row];
          });
          const anchorInHiddenWindow =
            anchor !== undefined &&
            windowedHidden > 0 &&
            thread.messages.some((m) => m.id === anchor);
          return originRow && !placedOrigin && !anchorInHiddenWindow
            ? [originRow, ...rows]
            : rows;
        })()}
        {/* F03: frozen WorkingIndicator — the live working line at the
            timeline's tail while the turn runs. showsWorkingCard picks
            the card carrying the turn's progress bar; off renders the
            plain one-line badge (both share the header's live badge). */}
        {turn?.status === "running" && (
          <WorkingIndicator
            thread={thread}
            turn={turn}
            showsCard={props.settings?.showsWorkingCard !== false}
            showReasoning={props.settings?.showReasoning === true}
          />
        )}
        {turn?.approval && <ApprovalCard threadId={thread.id} approval={turn.approval} />}
        {turn?.question && <QuestionCard threadId={thread.id} question={turn.question} />}
        {thread.chimeraCasting && thread.chimeraCasting.rows.length > 0 && (
          <ChimeraCastingCard
            threadId={thread.id}
            casting={thread.chimeraCasting}
            mode={props.mode}
            readOnly={props.readOnly}
          />
        )}
        {props.limitResumeAt !== undefined && (
          <LimitWaitRow threadId={thread.id} resumeAt={props.limitResumeAt} />
        )}
        {/* P1-35: frozen Continue button on a failed or stopped turn —
            resumes the same provider session via turns:continue. */}
        {continuable && (
          <div className="continue-row">
            <button
              className="continue-btn"
              disabled={props.readOnly === true}
              onClick={() =>
                void callApi("turns:continue", { threadId: thread.id })
                  .then(() => clientStore.markAttendedSend(thread.id))
                  .catch(() => {})
              }
            >
              {t("Continue")}
            </button>
          </div>
        )}
        {/* P2-40/F25 (frozen HelpersWorkingRow): helpers at work with
            no panel showing end the timeline as a pill — tapping opens
            the hidden head panel or re-panels the folded helper. */}
        {hiddenWorking.length > 0 &&
          (() => {
            const first = hiddenWorking[0]!;
            return (
              <button
                type="button"
                className="hydra-working-pill"
                title={t("Show the panel")}
                onClick={() => {
                  if (first.hydraHead) {
                    setPanelState((s) =>
                      nextHydraPanelState(
                        s,
                        "pill",
                        props.settings?.hydraAutoOpensPanels !== false,
                      ),
                    );
                  } else
                    void callApi("threads:show-helper", { id: first.id }).catch(
                      () => {},
                    );
                }}
              >
                {hiddenWorking.length === 1
                  ? t("%@ is working", first.hydraHead?.name ?? first.title)
                  : t("%d sub-agents working", String(hiddenWorking.length))}
              </button>
            );
          })()}
        <div ref={endRef} />
      </div>
      {/* v3.2.2 TimelineMinimap — one tick per turn (or standalone user
          row) on the timeline's leading edge, shown when at least two exist. */}
      <TimelineMinimap
        items={timelineItems}
        scrollRef={timelineRef}
        onProgrammaticScroll={noteTimelineProgrammaticScroll}
        onJumpToMessage={(id) => {
          const idx = timelineItems.findIndex((it) =>
            it.kind === "lone"
              ? it.message.id === id
              : it.messages.some((m) => m.id === id),
          );
          if (idx < 0) return;
          // A jump is deliberate navigation: it never counts as the
          // upward reader scroll that releases follow. Landing in the
          // newest timeline block re-pins; older blocks release it
          // (frozen ThreadTimeline.jump).
          timelineFollowingRef.current = idx === timelineItems.length - 1;
          // Only when the target sits above the window does the row need
          // mounting first — stash the pending jump so the layout effect
          // scrolls once it lands. An already-mounted target scrolls in
          // the minimap's own querySelector right after this returns;
          // marking it pending here would leave a stale jump that fires
          // on the next unrelated window change.
          const need = timelineJumpWindow(timelineItems.length, idx);
          if (idx < windowedStartIndex) {
            timelineJumpRef.current = id;
            const first = timelineItems[idx];
            if (first) setTimelineWindowStartId(timelineItemKey(first));
            setTimelineVisible((v) => Math.max(v, need));
          }
        }}
      />
      </div>
      <Composer
        key={thread.id}
        thread={thread}
        mode={props.mode}
        readOnly={!!props.readOnly}
        style={{
          paddingLeft: popReserve.left ? `${popReserve.left}px` : undefined,
          paddingRight: popReserve.right ? `${popReserve.right}px` : undefined,
        }}
      />
      {msgMenu && (
        <MessagePopover
          key={`${msgMenu.messageId}:${msgMenu.x}:${msgMenu.y}`}
          state={msgMenu}
          onClose={() => setMsgMenu(null)}
        />
      )}
      {previewTurn && (
        <CheckpointPreviewDialog
          threadId={thread.id}
          turnId={previewTurn}
          onClose={() => setPreviewTurn(null)}
        />
      )}
      {worktreeOpen && <WorktreeDialog thread={thread} onClose={() => setWorktreeOpen(false)} />}
      {scriptsOpen && props.project && (
        <ScriptsDialog
          thread={thread}
          project={props.project}
          onClose={() => setScriptsOpen(false)}
          onRan={() => onPlacement({ type: "showTerminal" })}
        />
      )}
    </main>
  );
}

/** P1-44 provenance line under a branch's copied history (v3.0.26
 *  ThreadTimeline branch divider): opens the original chat while it
 *  still exists. */
function BranchOriginRow(props: { origin: ThreadBranchOrigin; sourceExists: boolean }) {
  const t = useT();
  return (
    <div className="branch-origin-row" role="note">
      <span className="branch-origin-line" aria-hidden="true" />
      <span className="branch-origin-label">
        {t("Branched from %@", props.origin.sourceTitle)}
      </span>
      {props.sourceExists && (
        <button
          type="button"
          className="branch-origin-open"
          data-selects-thread="true"
          onClick={() =>
            void callApi("threads:select", { id: props.origin.sourceThreadId }).catch(
              () => {},
            )
          }
        >
          {t("Open original chat")}
        </button>
      )}
      <span className="branch-origin-line" aria-hidden="true" />
    </div>
  );
}
