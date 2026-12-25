// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-18.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Sidebar: project groups and thread rows in the macOS v3.4.0 floating tray.
// Ported from Tivano for macOS v3.4.0: Tivano/App/Views/Sidebar/SidebarView.swift,
// SidebarPorthole.swift, ShelfPopover.swift, FocusExpiryScheduler.swift,
// ThreadActions/ProjectContextActions, Tivano/UI/Chrome/Popovers.swift, and
// SidebarTrayModifier in Tivano/UI/Chrome/Chrome.swift. The Settings tray
// navigation is ported from SettingsSidebar, SettingsBackRow and
// SettingsPageList in Tivano/App/Views/Settings/SettingsView.swift.
// Electron has no window.prompt/confirm, so rename/create use inline fields;
// thread and project deletion open anchored confirmation popovers.

import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ChatThread, OpenDirectoryResult, Snapshot, WorktreeResult } from "../../shared/types";
import {
  isAnchorVisibleInContainer,
  pointToAnchor,
  rectToAnchor,
  sameAnchorRect,
  type AnchorRect,
} from "../../shared/popoverAnchor";
import { anchoredPopoverStyle, useAnchoredPopover } from "../useAnchoredPopover";
import { useMinuteNow } from "../minuteClock";
import { personaAt } from "../../shared/hydraDelegation";
import { compareThreads, compareThreadsByActivity, sameActivityGroup } from "../../shared/threadOrder";
import { useT } from "../locale";
import { threadDisplayTitle } from "../threadTitle";
import { sidebarTaskGroups } from "../sidebarTaskGroups";
import { api, callApi, clientStore, tryCall, type WeatherFlashStatus } from "../client";
import { ProjectIconPicker } from "./ProjectIconPicker";
import { DeleteThreadPopover } from "./DeleteThreadPopover";
import { RowGlyph, type RowGlyphName } from "./RowGlyphs";
import { HydraHeadAvatar, HushwoodAsset } from "./BrandIcons";
import { RemoveProjectPopover } from "./RemoveProjectPopover";
import { MiniSpinner } from "./SpinnerCells";
import { ThreadCueCard, threadCuePresentation } from "./ThreadCue";
import { SidebarPorthole } from "./SidebarPorthole";
import {
  resolveWeatherWindowMode,
  threadNeedsAnswer,
  threadNeedsApproval,
  threadNeedsAttention,
} from "../../shared/skylight";
import { worktreeCreateExceptionMessage, worktreeCreateFailureMessage } from "../worktreeError";
import { PopoverDivider, PopoverItem, PopoverMenu, ChromeTextInput } from "./ChromeControls";
import { SETTINGS_PAGES, type SettingsPageId } from "./SettingsModal";
import { useThreadSearchIndexRevision } from "./useThreadSearchIndexRevision";

/** P2-34 (frozen SidebarView RowActionsButton): a thread row's hover strip
 *  keeps the immediate affordances but never a bare archive button — archive
 *  and delete live in the row menu so a stray click cannot archive. */
export type ThreadRowHoverAction = "reveal" | "pin" | "rename" | "menu" | "delete";
export const THREAD_ROW_HOVER_ACTIONS: readonly ThreadRowHoverAction[] = ["menu"];

export type ThreadRowMenuAction = "rename" | "pin" | "forward" | "reveal" | "archive" | "delete";

/** Frozen ThreadActions.make/makeContextMenu order: Rename, Pin (a helper
 *  keeps its place under its parent, so no pin item), Forward, Reveal
 *  worktree when one exists, then the destructive pair. */
export function threadRowMenuItems(opts: {
  isHelper: boolean;
  hasWorktree: boolean;
}): ThreadRowMenuAction[] {
  const items: ThreadRowMenuAction[] = ["rename"];
  if (!opts.isHelper) items.push("pin");
  items.push("forward");
  if (opts.hasWorktree) items.push("reveal");
  items.push("archive", "delete");
  return items;
}

function menuKeyDown(e: React.KeyboardEvent<HTMLElement>): void {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
  const items = Array.from(
    e.currentTarget.querySelectorAll<HTMLButtonElement>('.chrome-popover-item'),
  ).filter((item) => !item.disabled);
  if (items.length === 0) return;
  e.preventDefault();
  const idx = items.indexOf(document.activeElement as HTMLButtonElement);
  const next =
    e.key === "Home" ? 0 :
    e.key === "End" ? items.length - 1 :
    e.key === "ArrowDown" ? (idx < 0 ? 0 : (idx + 1) % items.length) :
    (idx < 0 ? items.length - 1 : (idx - 1 + items.length) % items.length);
  items[next]?.focus();
}

function popoverClipContainer(rowEl: HTMLElement | null, threadListEl: HTMLElement | null): HTMLElement | null {
  if (!rowEl) return threadListEl;
  const shelfPop = rowEl.closest(".shelf-pop") as HTMLElement | null;
  if (shelfPop) return shelfPop;
  if (threadListEl?.contains(rowEl)) return threadListEl;
  return (rowEl.closest(".sidebar") as HTMLElement | null) ?? threadListEl;
}

function popoverScrollContainer(rowEl: HTMLElement | null, threadListEl: HTMLElement | null): HTMLElement | null {
  if (!rowEl) return threadListEl;
  const shelfPop = rowEl.closest(".shelf-pop") as HTMLElement | null;
  if (shelfPop) return shelfPop;
  return threadListEl?.contains(rowEl) ? threadListEl : null;
}

function anchorVisibleForRow(anchor: AnchorRect, rowEl: HTMLElement | null, threadListEl: HTMLElement | null): boolean {
  const container = popoverClipContainer(rowEl, threadListEl);
  if (!container) return true;
  return isAnchorVisibleInContainer(anchor, rectToAnchor(container.getBoundingClientRect()));
}

function readRowAnchor(rowEl: HTMLElement | null, threadListEl: HTMLElement | null): { anchor: AnchorRect; visible: boolean } | null {
  if (!rowEl) return null;
  const anchor = rectToAnchor(rowEl.getBoundingClientRect());
  return { anchor, visible: anchorVisibleForRow(anchor, rowEl, threadListEl) };
}

export const CURRENT_FOCUS_WINDOW_MS = 24 * 60 * 60 * 1000;

export function currentFocusSelection(
  threads: readonly ChatThread[],
  now: number,
  retainedIds: ReadonlySet<string> = new Set(),
): { items: ChatThread[]; nextExpiry: number | null } {
  let earliestExpiringUpdatedAt: number | null = null;
  const items = threads
    .filter((th) => {
      if (th.isArchived || th.parentThreadId || th.isInPanel || th.hydraHead) return false;
      const retained = retainedIds.has(th.id);
      if (!retained && now - th.updatedAt > CURRENT_FOCUS_WINDOW_MS) return false;
      if (!retained && (earliestExpiringUpdatedAt === null || th.updatedAt < earliestExpiringUpdatedAt)) {
        earliestExpiringUpdatedAt = th.updatedAt;
      }
      return true;
    })
    .sort((a, b) =>
      b.updatedAt - a.updatedAt ||
      b.createdAt - a.createdAt ||
      a.id.localeCompare(b.id));
  return {
    items,
    nextExpiry: earliestExpiringUpdatedAt === null ? null : earliestExpiringUpdatedAt + CURRENT_FOCUS_WINDOW_MS,
  };
}

function statusDot(t: ChatThread): string {
  if (threadNeedsApproval(t)) return "waiting-approval";
  if (threadNeedsAnswer(t)) return "question";
  const s = t.turn?.status;
  if (!s || s === "done" || s === "cancelled" || s === "denied") return "idle";
  if ((s === "error" || s === "interrupted") && !t.hasUnread) return "idle";
  return s;
}

/** Frozen ThreadStatusMark: a running turn wears the 2×3 perimeter
 *  spinner, not a static dot (SidebarView's MiniSpinner call site).
 *  Pending approvals, questions, and adaptive model-assignment waits
 *  surface their static attention dots. */
function statusMark(
  t: ChatThread,
  translate: (k: string, ...vars: string[]) => string,
): React.JSX.Element | null {
  const s = statusDot(t);
  if (s === "running") return <MiniSpinner />;
  if (s === "waiting-approval") {
    const label = translate("Awaiting approval");
    return <span className="dot waiting-approval" title={label} aria-label={label} />;
  }
  if (s === "question") {
    const label = translate("Awaiting your answer");
    return <span className="dot question" title={label} aria-label={label} />;
  }
  if (s === "idle") return null;
  return <span className={`dot ${s}`} aria-hidden="true" />;
}

function chatTitle(
  th: ChatThread,
  translate: (k: string, ...vars: string[]) => string,
): string {
  return threadDisplayTitle(th.title, translate);
}

export function relativeTime(
  updatedAt: number,
  translate: (k: string, ...vars: string[]) => string,
  now = Date.now(),
): string {
  const seconds = Math.max(0, Math.floor((now - updatedAt) / 1000));
  if (seconds < 60) return translate("now");
  if (seconds < 3600) return translate("%lldm", String(Math.floor(seconds / 60)));
  if (seconds < 86400) return translate("%lldh", String(Math.floor(seconds / 3600)));
  if (seconds < 604800) return translate("%lldd", String(Math.floor(seconds / 86400)));
  return new Date(updatedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** Frozen RelativeTimeLabel/SidebarTagLabel: the minute clock re-renders this
 *  trailing label alone, while the row around it stays untouched. A focus tag
 *  measures its drawn width (capped by CSS at the baseline 76pt) and reserves
 *  only that width plus the reference clearance in its row. */
function RowTimeLabel(props: { updatedAt: number; focusTag: string | null }): React.JSX.Element {
  const translate = useT();
  const now = useMinuteNow();
  const text = relativeTime(props.updatedAt, translate, now);
  const labelRef = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    if (!props.focusTag) return;
    const el = labelRef.current;
    if (!el || typeof el.getBoundingClientRect !== "function") return;
    const row = el.closest(".thread-row") as HTMLElement | null;
    if (!row?.style) return;
    const measure = () => {
      const width = el.getBoundingClientRect().width;
      if (width <= 0) return;
      row.style.setProperty("--row-resting-clearance", `${Math.max(width + 12, 32)}px`);
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(el);
    return () => {
      observer?.disconnect();
      row.style.removeProperty("--row-resting-clearance");
    };
  }, [props.focusTag]);

  return (
    <span
      ref={labelRef}
      className={props.focusTag ? "row-time row-tag" : "row-time"}
      aria-hidden="true"
      title={props.focusTag ? `${props.focusTag} · ${text}` : undefined}
    >
      {props.focusTag ?? text}
    </span>
  );
}

export function SidebarGlyph(props: { name: "new-thread" | "focus" | "search" | "sidebar" | "threads" }): React.JSX.Element {
  const common = { width: 17, height: 17, viewBox: "0 0 17 17", fill: "none", stroke: "currentColor", strokeWidth: 1.35, strokeLinecap: "round" as const, strokeLinejoin: "round" as const, "aria-hidden": true };
  if (props.name === "new-thread") return <svg {...common}><path d="M4.1 8.9V4.2c0-.7.5-1.2 1.2-1.2h6.4c.7 0 1.2.5 1.2 1.2v6.2" /><path d="M4.1 11.2c0 .7.5 1.2 1.2 1.2h3.1" /><path d="m8.2 12.5 4.2-4.2c.4-.4 1-.4 1.4 0s.4 1 0 1.4l-4.2 4.2-2 .6Z" /></svg>;
  if (props.name === "focus") return <svg {...common}><circle cx="8.5" cy="8.5" r="5.4" /><circle cx="8.5" cy="8.5" r="1.7" fill="currentColor" stroke="none" /></svg>;
  if (props.name === "search") return <svg {...common}><circle cx="7.4" cy="7.4" r="4.4" /><path d="m10.8 10.8 3.2 3.2" /></svg>;
  if (props.name === "sidebar") return <svg {...common}><rect x="2.4" y="3.1" width="12.2" height="10.8" rx="2" /><path d="M7.1 3.6v9.8" /></svg>;
  return <svg {...common}><circle cx="3.7" cy="4.6" r=".8" fill="currentColor" stroke="none" /><circle cx="3.7" cy="8.5" r=".8" fill="currentColor" stroke="none" /><circle cx="3.7" cy="12.4" r=".8" fill="currentColor" stroke="none" /><path d="M6.5 4.6h7" /><path d="M6.5 8.5h7" /><path d="M6.5 12.4h7" /></svg>;
}

/** Sculpted swallowtail wedge from SettingsBackMark: no horizontal shaft. */
function SettingsBackMark(): React.JSX.Element {
  return (
    <svg className="settings-back-mark" viewBox="0 0 7.8 9" aria-hidden="true" focusable="false">
      <path
        d="M0.25 4.5 L7.55 0.25 L4.85 4.5 L7.55 8.75 Z"
        fill="currentColor"
        stroke="currentColor"
        strokeWidth="0.7"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Frozen SettingsSidebar content: traffic-light spacer, the 主界面 back row,
 *  then an icon-less page list with the leading tick scale. */
export function SettingsSidebarContent(props: {
  page: SettingsPageId;
  onBack: () => void;
  onSelectPage: (page: SettingsPageId) => void;
}): React.JSX.Element {
  const t = useT();
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);
  return (
    <div className="settings-sidebar-content">
      <div className="settings-traffic-spacer" aria-hidden="true" />
      <button
        type="button"
        className="settings-back-row"
        title={t("Back to your threads")}
        aria-label={t("Back to your threads")}
        onClick={props.onBack}
      >
        <span className="settings-back-mark-box"><SettingsBackMark /></span>
        <span className="settings-back-title">{t("Home")}</span>
      </button>
      <div className="settings-page-list" role="tablist" aria-orientation="vertical" aria-label={t("Settings pages")}>
        {SETTINGS_PAGES.map((item, idx) => {
          const distance = hoveredIndex === null ? null : Math.abs(hoveredIndex - idx);
          const selected = props.page === item.id;
          return (
            <button
              key={item.id}
              id={`settings-tab-${item.id}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`settings-panel-${item.id}`}
              tabIndex={selected ? 0 : -1}
              data-settings-page={item.id}
              data-hover-distance={distance ?? ""}
              className={`settings-page-row${selected ? " selected" : ""}${distance === 0 ? " hovered" : ""}${distance === 1 ? " neighbor" : ""}`}
              onClick={() => props.onSelectPage(item.id)}
              onMouseEnter={() => setHoveredIndex(idx)}
              onMouseLeave={() => setHoveredIndex((cur) => (cur === idx ? null : cur))}
              onFocus={() => setHoveredIndex(idx)}
              onBlur={() => setHoveredIndex((cur) => (cur === idx ? null : cur))}
              onKeyDown={(e) => {
                let nextIdx: number | null = null;
                if (e.key === "ArrowDown") nextIdx = (idx + 1) % SETTINGS_PAGES.length;
                else if (e.key === "ArrowUp") nextIdx = (idx - 1 + SETTINGS_PAGES.length) % SETTINGS_PAGES.length;
                else if (e.key === "Home") nextIdx = 0;
                else if (e.key === "End") nextIdx = SETTINGS_PAGES.length - 1;
                if (nextIdx === null) return;
                e.preventDefault();
                const nextPage = SETTINGS_PAGES[nextIdx]!;
                props.onSelectPage(nextPage.id);
                e.currentTarget.parentElement
                  ?.querySelector<HTMLButtonElement>(`#settings-tab-${nextPage.id}`)
                  ?.focus();
              }}
            >
              <span className="settings-row-tick" aria-hidden="true" />
              {item.id === "hushwood" && (
                <span className="settings-hushwood-seal" aria-hidden="true">
                  <HushwoodAsset name="brandSeal" size={16} />
                </span>
              )}
              <span className="settings-page-title">{t(item.label)}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function SettingsTray(props: {
  page: SettingsPageId;
  className?: string | undefined;
  onBack: () => void;
  onSelectPage: (page: SettingsPageId) => void;
}): React.JSX.Element {
  const t = useT();
  return (
    <nav className={`sidebar sidebar-tray settings-mode${props.className ? ` ${props.className}` : ""}`} aria-label={t("Settings")}>
      <SettingsSidebarContent
        page={props.page}
        onBack={props.onBack}
        onSelectPage={props.onSelectPage}
      />
    </nav>
  );
}

/** Frozen HeadCardsRow: one nested card under a lead, with persona tiles for
 *  its sub-agents and a twelve-tile cap behind the chevron. */
function SidebarHeadCards(props: {
  heads: ChatThread[];
  selectedId?: string | null | undefined;
  onOpen: (id: string) => void;
  onContextMenu: (head: ChatThread, x: number, y: number) => void;
}): React.JSX.Element {
  const t = useT();
  const [showsAll, setShowsAll] = useState(false);
  const capped = props.heads.length > 12;
  const visible = showsAll ? props.heads : props.heads.slice(0, 12);
  return (
    <div className="sidebar-head-cards" data-head-count={props.heads.length}>
      <span className="sidebar-head-card-connector" aria-hidden="true" />
      <div className="sidebar-head-card-grid">
        {visible.map((head) => {
          const info = head.hydraHead!;
          const persona = personaAt(info.headIndex);
          const tint = `#${persona.hex.toString(16).padStart(6, "0")}`;
          const label = `${info.name}, ${info.task || t("Waiting for a task")}`;
          return (
            <button
              key={head.id}
              type="button"
              data-thread-id={head.id}
              className={`sidebar-head-avatar hydra-row ${info.status}${props.selectedId === head.id ? " selected" : ""}${head.turn?.approval?.status === "pending" ? " waiting-approval" : ""}${head.turn?.question?.status === "pending" ? " waiting-question" : ""}`}
              title={label}
              aria-label={label}
              onClick={(event) => {
                event.stopPropagation();
                props.onOpen(head.id);
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                event.stopPropagation();
                props.onContextMenu(head, event.clientX, event.clientY);
              }}
            >
              <span className="sidebar-head-persona hydra-avatar-wrap" style={{ color: tint }} aria-hidden="true">
                <HydraHeadAvatar headIndex={info.headIndex} size={16} />
              </span>
              {info.status === "running" && <MiniSpinner />}
              {(info.status === "failed" || info.status === "stopped") && <span className="sidebar-head-status-mark" aria-hidden="true">!</span>}
            </button>
          );
        })}
        {capped && (
          <button
            type="button"
            className="sidebar-head-more"
            title={showsAll ? t("Show fewer sub-agents") : t("Show all %d sub-agents", String(props.heads.length))}
            aria-label={showsAll ? t("Show fewer sub-agents") : t("Show all %d sub-agents", String(props.heads.length))}
            aria-expanded={showsAll}
            onClick={() => setShowsAll((value) => !value)}
          >
            {showsAll ? "⌃" : "⌄"}
          </button>
        )}
      </div>
    </div>
  );
}

export function Sidebar(props: {
  snapshot: Snapshot;
  finishFlashes?: Readonly<Record<string, WeatherFlashStatus>> | undefined;
  limitResumesAt?: Readonly<Record<string, number>> | undefined;
  settingsOpen?: boolean | undefined;
  /** The sidebar's edge is being dragged. */
  isDragging?: boolean | undefined;
  /** Kept mounted but visually covered while Settings uses the same tray slot. */
  hiddenForSettings?: boolean | undefined;
  inPopover?: boolean | undefined;
  onOpenSettings: () => void;
  onOpenPalette: () => void;
  onToggleSidebar?: (() => void) | undefined;
  onDismiss?: (() => void) | undefined;
}): React.JSX.Element {
  const t = useT();
  const [search, setSearch] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState("");
  const [armedDeleteId, setArmedDeleteId] = useState<string | null>(null);
  const [openingFolder, setOpeningFolder] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const { snapshot } = props;
  const selectedThread = snapshot.threads.find((th) => th.id === snapshot.selectedThreadId) ?? null;
  const currentAffiliationProjectId = selectedThread?.projectId ?? null;
  const focusOnly = snapshot.settings.sidebarActivityView === true;
  const projectsCollapsed = snapshot.settings.sidebarProjectsCollapsed === true;
  const tasksCollapsed = snapshot.settings.sidebarTasksCollapsed === true;
  // F01/F02 drag state: a thread row reorders inside its affiliation or
  // drops onto a project header to change affiliation; a project row
  // reorders the project list itself. Disabled while searching.
  const [drag, setDrag] = useState<{ kind: "thread" | "project"; id: string } | null>(null);
  const [cuePeek, setCuePeek] = useState<{ threadId: string; left: number; top: number } | null>(null);
  const cuePeekTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [dropHint, setDropHint] = useState<{ id: string; after: boolean } | null>(null);
  const [projectHint, setProjectHint] = useState<{ id: string; mode: "before" | "after" | "into" } | null>(null);
  // F01: the project-icon popover, anchored at the clicked mark button.
  const [iconPop, setIconPop] = useState<{ projectId: string; x: number; y: number } | null>(null);
  // P2-78/P0-18: destructive confirmation popovers anchored beside their rows.
  const [pendingProjectDelete, setPendingProjectDelete] = useState<{
    projectId: string;
    anchor: AnchorRect;
  } | null>(null);
  const [pendingThreadDelete, setPendingThreadDelete] = useState<{
    threadId: string;
    anchor: AnchorRect;
    triggerEl: HTMLElement | null;
  } | null>(null);
  const threadListRef = useRef<HTMLDivElement>(null);
  const projectRowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const threadRowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const projectDeleteBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  // v2.2.x: the shelf popover + inline shelf rename (v2.2.22).
  const [shelfOpen, setShelfOpen] = useState(false);
  const [shelfRename, setShelfRename] = useState<string | null>(null);
  const qRaw = search.trim();
  const q = qRaw.toLowerCase();
  const [, setFocusRefreshTick] = useState(0);
  // P2-34 / P2-71: the thread-row ⋯/context menu (frozen RowActionsButton +
  // contextMenu). Captures anchor + optional trigger element so React
  // re-renders, async layout settling, and constrained viewports never jump.
  const [projectMenu, setProjectMenu] = useState<{
    projectId: string;
    anchor: AnchorRect;
    alignEnd: boolean;
    triggerEl: HTMLElement | null;
    rowEl: HTMLElement | null;
    rowTopAtOpen: number;
  } | null>(null);
  const [threadMenu, setThreadMenu] = useState<{
    th: ChatThread;
    anchor: AnchorRect;
    alignEnd: boolean;
    triggerEl: HTMLElement | null;
    rowEl: HTMLElement | null;
    rowTopAtOpen: number;
  } | null>(null);
  const openProjectMenu = (
    project: Snapshot["projects"][number],
    triggerEl: HTMLElement | null,
    rowEl: HTMLElement | null,
    point: { x: number; y: number } | null = null,
  ): void => {
    const triggerRect = triggerEl?.getBoundingClientRect();
    const rowRect = rowEl?.getBoundingClientRect();
    const anchor = point
      ? pointToAnchor(point.x, point.y)
      : triggerRect
        ? rectToAnchor(triggerRect)
        : rowRect
          ? rectToAnchor(rowRect)
          : pointToAnchor(18, 80);
    setProjectMenu((m) => (!point && triggerEl && m?.projectId === project.id ? null : {
      projectId: project.id,
      anchor,
      alignEnd: triggerEl !== null,
      triggerEl,
      rowEl,
      rowTopAtOpen: rowRect?.top ?? triggerRect?.top ?? anchor.top,
    }));
  };
  const getThreadMenuAnchor = useCallback((): AnchorRect | null => {
    if (!threadMenu) return null;
    if (!threadMenu.triggerEl) return threadMenu.anchor;
    if (!threadMenu.triggerEl.isConnected) return null;
    const btnRect = threadMenu.triggerEl.getBoundingClientRect();
    const listEl = threadListRef.current;
    if (btnRect.width > 0 && btnRect.height > 0) {
      const anchor = rectToAnchor(btnRect);
      if (!anchorVisibleForRow(anchor, threadMenu.triggerEl, listEl)) {
        return null;
      }
      return anchor;
    }
    // .row-actions switches to display:none once hover/focus leaves the row;
    // preserve the horizontal button anchor and track the visible owning row.
    const rowEl = threadMenu.rowEl;
    if (!rowEl || !rowEl.isConnected) return null;
    const rowRect = rowEl.getBoundingClientRect();
    if (rowRect.width <= 0 || rowRect.height <= 0) return null;
    if (!anchorVisibleForRow(rectToAnchor(rowRect), rowEl, listEl)) {
      return null;
    }
    const dy = rowRect.top - threadMenu.rowTopAtOpen;
    if (Math.abs(dy) < 0.5) return threadMenu.anchor;
    return {
      ...threadMenu.anchor,
      top: threadMenu.anchor.top + dy,
      bottom: threadMenu.anchor.bottom + dy,
    };
  }, [threadMenu]);
  const closeThreadMenu = useCallback(() => setThreadMenu(null), []);
  const { popRef: threadMenuRef, position: threadMenuPos } = useAnchoredPopover<HTMLDivElement>({
    open: threadMenu !== null,
    targetKey: threadMenu
      ? `${threadMenu.th.id}:${threadMenu.anchor.left}:${threadMenu.anchor.top}:${threadMenu.alignEnd}`
      : null,
    initialAnchor: threadMenu?.anchor ?? null,
    getAnchorRect: getThreadMenuAnchor,
    estimatedSize: { width: 190, height: 210 },
    preferredSide: "bottom",
    align: threadMenu?.alignEnd ? "end" : "start",
    constrainSideHeight: true,
    gap: threadMenu?.triggerEl ? 4 : 0,
    scrollContainer: popoverScrollContainer(threadMenu?.rowEl ?? threadMenu?.triggerEl ?? null, threadListRef.current),
    onAnchorLost: closeThreadMenu,
    layoutKey: threadMenu ? `${threadMenu.th.id}:${!!threadMenu.th.worktreeDir}:${!!threadMenu.th.parentThreadId}` : null,
  });
  const getProjectMenuAnchor = useCallback((): AnchorRect | null => {
    if (!projectMenu) return null;
    const listEl = threadListRef.current;
    if (projectMenu.triggerEl) {
      if (!projectMenu.triggerEl.isConnected) return null;
      const btnRect = projectMenu.triggerEl.getBoundingClientRect();
      if (btnRect.width > 0 && btnRect.height > 0) {
        const anchor = rectToAnchor(btnRect);
        if (!anchorVisibleForRow(anchor, projectMenu.triggerEl, listEl)) return null;
        return anchor;
      }
    }
    // Project hover actions also collapse to display:none when focus leaves
    // the row. Keep the menu tied to the visible project row in that case,
    // shifting the captured point/trigger anchor by the row's vertical motion.
    const rowEl = projectMenu.rowEl;
    if (!rowEl || !rowEl.isConnected) return null;
    const rowRect = rowEl.getBoundingClientRect();
    if (rowRect.width <= 0 || rowRect.height <= 0) return null;
    if (!anchorVisibleForRow(rectToAnchor(rowRect), rowEl, listEl)) return null;
    const dy = rowRect.top - projectMenu.rowTopAtOpen;
    if (Math.abs(dy) < 0.5) return projectMenu.anchor;
    return {
      ...projectMenu.anchor,
      top: projectMenu.anchor.top + dy,
      bottom: projectMenu.anchor.bottom + dy,
    };
  }, [projectMenu]);
  const closeProjectMenu = useCallback(() => setProjectMenu(null), []);
  const { popRef: projectMenuRef, position: projectMenuPos } = useAnchoredPopover<HTMLDivElement>({
    open: projectMenu !== null,
    targetKey: projectMenu
      ? `${projectMenu.projectId}:${projectMenu.anchor.left}:${projectMenu.anchor.top}:${projectMenu.alignEnd}`
      : null,
    initialAnchor: projectMenu?.anchor ?? null,
    getAnchorRect: getProjectMenuAnchor,
    estimatedSize: { width: 190, height: 216 },
    preferredSide: "bottom",
    align: projectMenu?.alignEnd ? "end" : "start",
    constrainSideHeight: true,
    gap: projectMenu?.triggerEl ? 4 : 0,
    scrollContainer: popoverScrollContainer(projectMenu?.rowEl ?? projectMenu?.triggerEl ?? null, threadListRef.current),
    onAnchorLost: closeProjectMenu,
    layoutKey: projectMenu?.projectId ?? null,
  });
  useEffect(() => {
    if (!threadMenu) return;
    const down = (e: MouseEvent): void => {
      if (!threadMenuRef.current?.contains(e.target as Node)) setThreadMenu(null);
    };
    const key = (e: KeyboardEvent): void => {
      if (e.key === "Escape") setThreadMenu(null);
    };
    window.addEventListener("mousedown", down);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("mousedown", down);
      window.removeEventListener("keydown", key);
    };
  }, [threadMenu, threadMenuRef]);
  useEffect(() => {
    if (!projectMenu) return;
    const down = (e: MouseEvent): void => {
      if (!projectMenuRef.current?.contains(e.target as Node)) setProjectMenu(null);
    };
    const key = (e: KeyboardEvent): void => { if (e.key === "Escape") setProjectMenu(null); };
    const blur = (): void => setProjectMenu(null);
    window.addEventListener("mousedown", down);
    window.addEventListener("keydown", key);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("mousedown", down);
      window.removeEventListener("keydown", key);
      window.removeEventListener("blur", blur);
    };
  }, [projectMenu, projectMenuRef]);
  // Native menu behavior: keyboard focus starts on the first enabled item,
  // then arrows cycle through the same visible order.
  useLayoutEffect(() => {
    if (!threadMenu) return;
    threadMenuRef.current?.querySelector<HTMLButtonElement>('.chrome-popover-item')?.focus();
  }, [threadMenu?.th.id, threadMenuRef]);
  useLayoutEffect(() => {
    if (!projectMenu) return;
    projectMenuRef.current?.querySelector<HTMLButtonElement>('.chrome-popover-item')?.focus();
  }, [projectMenu?.projectId, projectMenuRef]);
  const openProjectIconPicker = (projectId: string): void => {
    const r = projectRowRefs.current.get(projectId)?.getBoundingClientRect();
    setIconPop({ projectId, x: r ? r.left + 10 : 18, y: r ? r.bottom : 80 });
  };
  const newWorktreeThread = (projectId: string): void => {
    void (async () => {
      try {
        const created = (await api().invoke("threads:create", { projectId, applyWorkspaceDefault: false })) as { id: string };
        const res = (await api().invoke("threads:create-worktree", { threadId: created.id })) as WorktreeResult;
        if (res.kind === "unavailable") {
          clientStore.reportError(worktreeCreateFailureMessage(res.reason, t));
        }
      } catch (e) {
        clientStore.reportError(worktreeCreateExceptionMessage(e, t));
      }
    })();
  };
  type ProjectMenuAction = "new" | "worktree" | "reveal" | "icon" | "shelve" | "remove";
  const projectMenuItems: readonly ProjectMenuAction[] = ["new", "worktree", "reveal", "icon", "shelve", "remove"];
  const projectMenuLabel = (a: ProjectMenuAction, shelved: boolean): string => {
    if (a === "new") return t("New thread");
    if (a === "worktree") return t("New thread in worktree");
    if (a === "reveal") return fileManagerReveal;
    if (a === "icon") return t("Change icon…");
    if (a === "shelve") return shelved ? t("Unshelve project") : t("Shelve project");
    return t("Remove project");
  };
  const projectMenuGlyph = (a: ProjectMenuAction, shelved: boolean): RowGlyphName => {
    if (a === "new") return "new-thread";
    if (a === "worktree") return "worktree";
    if (a === "reveal") return "folder";
    if (a === "icon") return "icon";
    if (a === "shelve") return shelved ? "unshelve" : "shelve";
    return "trash";
  };
  const rowMenuGlyph = (a: ThreadRowMenuAction, th: ChatThread): RowGlyphName => {
    if (a === "rename") return "rename";
    if (a === "pin") return th.isPinned ? "unpin" : "pin";
    if (a === "forward") return "forward";
    if (a === "reveal") return "folder";
    if (a === "archive") return "archive";
    return "trash";
  };
  const runProjectMenuAction = (a: ProjectMenuAction, projectId: string): void => {
    const project = snapshot.projects.find((p) => p.id === projectId);
    if (!project) return;
    if (a === "new") tryCall("threads:create", { projectId });
    if (a === "worktree") newWorktreeThread(projectId);
    if (a === "reveal") tryCall("openin:reveal", { projectId });
    if (a === "icon") openProjectIconPicker(projectId);
    if (a === "shelve") tryCall("projects:set-shelved", { id: projectId, shelved: !project.isShelved });
    if (a === "remove") {
      const rowEl = projectRowRefs.current.get(projectId);
      if (rowEl) setPendingProjectDelete({ projectId, anchor: rectToAnchor(rowEl.getBoundingClientRect()) });
    }
  };

  // F15: frozen "Reveal in Finder" — the platform's file manager name.
  const fileManagerReveal =
    api().platform === "win32" ? t("Reveal in File Explorer") : t("Reveal in Finder");
  const worktreeReveal =
    api().platform === "win32"
      ? t("Reveal worktree in File Explorer")
      : t("Reveal worktree in Finder");
  // F02/P0-18: frozen confirmBeforeDeleting. Main-thread deletion asks in
  // the row popover; the compact archived list keeps its historical arm.
  const confirmDelete = snapshot.settings.confirmBeforeDeleting !== false;
  const requestDelete = (id: string, th?: ChatThread, triggerEl: HTMLElement | null = null) => {
    if (!confirmDelete) {
      tryCall("threads:delete", { id });
      return;
    }
    const rowEl = th ? threadRowRefs.current.get(id) : undefined;
    const rowAnchor = rowEl ? readRowAnchor(rowEl, threadListRef.current) : null;
    if (th && rowEl && rowAnchor?.visible) {
      setPendingThreadDelete({
        threadId: id,
        anchor: rowAnchor.anchor,
        triggerEl,
      });
      return;
    }
    setArmedDeleteId(id);
  };

  const rowMenuLabel = (a: ThreadRowMenuAction, th: ChatThread): string => {
    switch (a) {
      case "rename":
        return t("Rename");
      case "pin":
        return th.isPinned ? t("Unpin") : t("Pin");
      case "forward":
        return t("Forward to new thread");
      case "reveal":
        return worktreeReveal;
      case "archive":
        return t("Archive");
      case "delete":
        return t("Delete…");
    }
  };
  const runRowMenuAction = (a: ThreadRowMenuAction, th: ChatThread): void => {
    switch (a) {
      case "rename":
        setRenameText(th.title);
        setRenamingId(th.id);
        break;
      case "pin":
        tryCall("threads:set-pinned", { threadId: th.id, pinned: !th.isPinned });
        break;
      case "forward":
        tryCall("threads:forward", { threadId: th.id });
        break;
      case "reveal":
        tryCall("openin:reveal", { threadId: th.id });
        break;
      case "archive":
        tryCall("threads:archive", { id: th.id });
        break;
      case "delete":
        requestDelete(
          th.id,
          th,
          threadRowRefs.current.get(th.id)?.querySelector<HTMLButtonElement>(".row-actions .icon-btn") ?? null,
        );
        break;
    }
  };

  const rowActionButton = (a: ThreadRowHoverAction, th: ChatThread): React.JSX.Element | null => {
    switch (a) {
      case "reveal":
        if (!th.worktreeDir) return null;
        return (
          <button
            key={a}
            className="icon-btn"
            title={worktreeReveal}
            aria-label={`${worktreeReveal}: ${chatTitle(th, t)}`}
            onClick={(e) => {
              e.stopPropagation();
              tryCall("openin:reveal", { threadId: th.id });
            }}
          >
            ⎇
          </button>
        );
      case "pin":
        return (
          <button
            key={a}
            className="icon-btn"
            title={th.isPinned ? t("Unpin thread") : t("Pin thread")}
            aria-label={`${th.isPinned ? t("Unpin thread") : t("Pin thread")}: ${chatTitle(th, t)}`}
            onClick={(e) => {
              e.stopPropagation();
              tryCall("threads:set-pinned", { threadId: th.id, pinned: !th.isPinned });
            }}
          >
            📌
          </button>
        );
      case "rename":
        return (
          <button
            key={a}
            className="icon-btn"
            title={t("Rename thread")}
            aria-label={`${t("Rename thread")}: ${chatTitle(th, t)}`}
            onClick={(e) => {
              e.stopPropagation();
              setRenameText(th.title);
              setRenamingId(th.id);
            }}
          >
            ✎
          </button>
        );
      case "menu":
        return (
          <button
            key={a}
            className="icon-btn"
            title={t("Thread actions")}
            aria-label={`${t("Thread actions")}: ${chatTitle(th, t)}`}
            onClick={(e) => {
              e.stopPropagation();
              const btn = e.currentTarget;
              const rowEl = btn.closest<HTMLElement>(".row");
              setThreadMenu({
                th,
                anchor: rectToAnchor(btn.getBoundingClientRect()),
                alignEnd: true,
                triggerEl: btn,
                rowEl,
                rowTopAtOpen: rowEl ? rowEl.getBoundingClientRect().top : 0,
              });
            }}
          >
            ⋯
          </button>
        );
      case "delete":
        return (
          <button
            key={a}
            className="icon-btn"
            title={t("Delete thread")}
            aria-label={`${t("Delete thread")}: ${chatTitle(th, t)}`}
            onClick={(e) => {
              e.stopPropagation();
              requestDelete(th.id);
            }}
          >
            ×
          </button>
        );
    }
  };

  const visibleThreads = snapshot.threads;
  const hydraChildren = useMemo(() => {
    const byLead = new Map<string, ChatThread[]>();
    for (const th of visibleThreads) {
      if (!th.hydraHead || th.isArchived) continue;
      byLead.set(th.hydraHead.leadId, [...(byLead.get(th.hydraHead.leadId) ?? []), th]);
    }
    for (const children of byLead.values()) {
      children.sort((a, b) => {
        const aRunning = a.hydraHead?.status === "running";
        const bRunning = b.hydraHead?.status === "running";
        if (aRunning !== bRunning) return aRunning ? -1 : 1;
        return b.createdAt - a.createdAt;
      });
    }
    return byLead;
  }, [visibleThreads]);
  const retainedFocusIds = useMemo(() => {
    const ids = new Set<string>(snapshot.activeTaskThreadIds ?? []);
    for (const id of snapshot.attentionThreadIds ?? []) ids.add(id);
    for (const id of snapshot.parentsWithRunningHeads ?? []) ids.add(id);
    if (renamingId) ids.add(renamingId);
    if (armedDeleteId) ids.add(armedDeleteId);
    return ids;
  }, [
    snapshot.activeTaskThreadIds,
    snapshot.attentionThreadIds,
    snapshot.parentsWithRunningHeads,
    renamingId,
    armedDeleteId,
  ]);
  const focusSelection: { items: ChatThread[]; nextExpiry: number | null } = focusOnly
    ? currentFocusSelection(snapshot.threads, Date.now(), retainedFocusIds)
    : { items: [], nextExpiry: null };
  const focusThreads = focusSelection.items;

  useEffect(() => {
    if (!focusOnly || focusSelection.nextExpiry === null) return;
    if (typeof window === "undefined" || typeof window.setTimeout !== "function") return;
    const expiry = focusSelection.nextExpiry;
    let timer: number | null = null;
    const clearWake = (): void => {
      if (timer === null) return;
      window.clearTimeout(timer);
      timer = null;
    };
    const refresh = (): void => setFocusRefreshTick((n) => n + 1);
    const armWake = (): void => {
      clearWake();
      timer = window.setTimeout(() => {
        timer = null;
        if (Date.now() > expiry) refresh();
        else armWake();
      }, Math.max(expiry - Date.now(), 0) + 250);
    };
    const isActive = (): boolean => {
      const doc = window.document;
      if (doc?.visibilityState === "hidden") return false;
      return typeof doc?.hasFocus !== "function" || doc.hasFocus();
    };
    const resume = (): void => {
      if (!isActive()) return;
      if (Date.now() > expiry) refresh();
      else armWake();
    };
    const onVisibility = (): void => {
      if (window.document?.visibilityState === "hidden") clearWake();
      else resume();
    };
    if (isActive()) armWake();
    window.addEventListener?.("blur", clearWake);
    window.addEventListener?.("focus", resume);
    window.document?.addEventListener?.("visibilitychange", onVisibility);
    return () => {
      clearWake();
      window.removeEventListener?.("blur", clearWake);
      window.removeEventListener?.("focus", resume);
      window.document?.removeEventListener?.("visibilitychange", onVisibility);
    };
  }, [focusOnly, focusSelection.nextExpiry]);

  // Frozen SidebarView popover search: fast title/project matching stays
  // synchronous, while the body index answer arrives after a 100 ms debounce.
  // Main owns the index because memory pressure can release snapshot histories.
  const searchPlacement = useMemo(() => {
    const helpers = new Map<string, ChatThread[]>();
    for (const th of snapshot.threads) {
      if (th.isArchived || !th.parentThreadId) continue;
      // Frozen helpersByParent: ordinary helpers leave the list while their
      // panel is open, but Hydra heads still count even inside the lead's panel.
      if (th.isInPanel && !th.hydraHead) continue;
      helpers.set(th.parentThreadId, [...(helpers.get(th.parentThreadId) ?? []), th]);
    }
    for (const children of helpers.values()) children.sort((a, b) => b.createdAt - a.createdAt);
    const topLevelIn = (projectId: string | null): ChatThread[] => {
      const source = snapshot.threads.filter((th) => th.projectId === projectId);
      const shown = source.filter((th) =>
        !th.isArchived &&
        !th.isInPanel &&
        !th.hydraHead &&
        (projectId !== null || !th.parentThreadId));
      const shownIDs = new Set(shown.map((th) => th.id));
      return shown
        .filter((th) => (th.parentThreadId ? !shownIDs.has(th.parentThreadId) : true))
        .slice()
        .sort(compareThreads);
    };
    return { helpers, topLevelIn };
  }, [snapshot.threads]);
  const searchScopeIDs = useMemo(() => {
    const ids = new Set<string>();
    const addWithHelpers = (th: ChatThread): void => {
      ids.add(th.id);
      for (const child of searchPlacement.helpers.get(th.id) ?? []) ids.add(child.id);
    };
    for (const project of snapshot.projects) {
      for (const th of searchPlacement.topLevelIn(project.id)) addWithHelpers(th);
    }
    for (const th of searchPlacement.topLevelIn(null)) addWithHelpers(th);
    return ids;
  }, [snapshot.projects, searchPlacement]);
  const [bodyMatchedIDs, setBodyMatchedIDs] = useState<ReadonlySet<string>>(() => new Set());
  const searchIndexRevision = useThreadSearchIndexRevision();
  const searchRequestRef = useRef(0);
  useEffect(() => {
    if (!props.inPopover || q === "") {
      searchRequestRef.current += 1;
      setBodyMatchedIDs((old) => (old.size === 0 ? old : new Set()));
      return;
    }
    if (typeof window === "undefined" || typeof window.setTimeout !== "function") return;
    const request = ++searchRequestRef.current;
    const timer = window.setTimeout(() => {
      void api()
        .invoke("threads:search", {
          query: qRaw,
          limit: Math.max(searchScopeIDs.size, 1),
          scopeIDs: [...searchScopeIDs],
          snippetLimit: 0,
        })
        .then((result) => {
          if (searchRequestRef.current !== request) return;
          const ids = (result as { orderedIDs?: unknown }).orderedIDs;
          setBodyMatchedIDs(
            new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []),
          );
        })
        .catch(() => {
          if (searchRequestRef.current === request) setBodyMatchedIDs(new Set());
        });
    }, 100);
    return () => {
      window.clearTimeout(timer);
      if (searchRequestRef.current === request) searchRequestRef.current += 1;
    };
  }, [props.inPopover, q, qRaw, searchScopeIDs, searchIndexRevision]);

  const groups = useMemo(() => {
    const byProject = new Map<string, ChatThread[]>();
    for (const p of snapshot.projects) byProject.set(p.id, []);
    const ungrouped: ChatThread[] = [];
    const archived: ChatThread[] = [];
    for (const th of visibleThreads) {
      // Archived threads never appear in the main groups or search hits;
      // they only live in the Archived section at the bottom.
      if (th.isArchived) {
        archived.push(th);
        continue;
      }
      // F22: Hydra heads surface in the lead's head panel, never here.
      if (th.hydraHead) continue;
      // F25: a helper lives in its panel while it is open — only a
      // CLOSED helper drops to the sidebar, nested under its parent
      // (frozen isInPanel → smaller row under the spawning chat).
      if (th.isInPanel && th.parentThreadId) continue;
      if (th.projectId && byProject.has(th.projectId)) byProject.get(th.projectId)!.push(th);
      else if (!th.projectId) ungrouped.push(th);
    }
    archived.sort((a, b) => b.updatedAt - a.updatedAt);
    const matchThread = (th: ChatThread) =>
      !q || chatTitle(th, t).toLowerCase().includes(q) || bodyMatchedIDs.has(th.id);
    // F01/F02 frozen order: pinned first, then manual sortOrder, threads
    // never reordered stay on top, newest createdAt last.
    const frozenOrder = (xs: ChatThread[]) => xs.slice().sort(compareThreads);
    // F25: closed helpers ride nested directly under their parent row
    // (frozen SidebarHero); an orphaned helper keeps its slot as an
    // ordinary row. While searching, helpers stand alone like any match.
    const nestHelpers = (xs: ChatThread[]): ChatThread[] => {
      if (q !== "") return xs;
      const ids = new Set(xs.map((x) => x.id));
      const byParent = new Map<string, ChatThread[]>();
      const mains: ChatThread[] = [];
      for (const th of xs) {
        if (th.parentThreadId && ids.has(th.parentThreadId))
          byParent.set(th.parentThreadId, [...(byParent.get(th.parentThreadId) ?? []), th]);
        else mains.push(th);
      }
      // Frozen AppModel.helpers(of:): helper rows are newest-first and do
      // not participate in the parent's manual activity ordering.
      for (const children of byParent.values()) children.sort((a, b) => b.createdAt - a.createdAt);
      return mains.flatMap((th) => [th, ...(byParent.get(th.id) ?? [])]);
    };
    // v2.2.x frozen shelving: shelved projects leave the unfiltered list
    // for the shelf row. Frozen search still walks every project, so a
    // shelved project and its matching threads appear while a query is
    // active; finding a thread never unshelves it.
    const shelfProjects = snapshot.projects.filter((p) => p.isShelved);
    const shelfIds = new Set(shelfProjects.map((p) => p.id));
    const shelfHasUnread = snapshot.threads.some(
      (th) =>
        !th.isArchived &&
        th.hasUnread &&
        th.projectId !== null &&
        shelfIds.has(th.projectId),
    );
    // Frozen SidebarView.activityItems: the attention section is part of
    // the Tasks activity list only. Project threads stay inside their
    // project rows; their leading status mark carries the same state.
    const activeNonShelved = ungrouped;
    const attentionMainIds = new Set(
      activeNonShelved
        // Frozen SidebarView.activityItems reads attention only from the
        // top-level standaloneTasks list; a needy helper stays nested under
        // its parent instead of becoming a standalone attention row.
        .filter((th) => !th.parentThreadId && threadNeedsAttention(th))
        .map((th) => th.id),
    );
    const movedHelperIds = new Set(
      q === ""
        ? activeNonShelved
            .filter((th) => th.parentThreadId && attentionMainIds.has(th.parentThreadId))
            .map((th) => th.id)
        : [],
    );
    const inAttentionSection = (th: ChatThread) =>
      attentionMainIds.has(th.id) || movedHelperIds.has(th.id);
    const matchingProjectIds = new Set(
      q
        ? snapshot.projects
            .filter((p) => !p.isShelved && p.name.toLowerCase().includes(q))
            .map((p) => p.id)
        : [],
    );
    const attention = nestHelpers(
      activeNonShelved
        .filter(
          (th) =>
            inAttentionSection(th) &&
            (matchThread(th) || (th.projectId !== null && matchingProjectIds.has(th.projectId))),
        )
        .slice()
        .sort(compareThreadsByActivity),
    );
    return {
      // A group stays visible while searching when the project name matches
      // (showing all its threads) or when any child thread matches.
      projects: snapshot.projects
        .filter((p) => !p.isShelved)
        .map((p) => {
          const kids = (byProject.get(p.id) ?? []).filter((th) => !inAttentionSection(th));
          const nameMatch = !q || p.name.toLowerCase().includes(q);
          const threads = nestHelpers(
            frozenOrder(nameMatch ? kids : kids.filter(matchThread)),
          );
          return { project: p, threads, visible: !q || threads.length > 0 };
        })
        .filter((g) => g.visible),
      // Shelf popover contents: shelved projects with their live threads
      // (browse without unshelving — frozen 2.2.6 shelf panel).
      shelf: shelfProjects.map((p) => ({
        project: p,
        threads: nestHelpers(frozenOrder(byProject.get(p.id) ?? [])),
      })),
      shelfHasUnread,
      attention,
      ungrouped: (() => {
        const candidates = frozenOrder(ungrouped.filter((th) => !inAttentionSection(th)));
        const ids = new Set(candidates.map((th) => th.id));
        const byParent = new Map<string, ChatThread[]>();
        const mains: ChatThread[] = [];
        for (const th of candidates) {
          if (th.parentThreadId && ids.has(th.parentThreadId)) {
            byParent.set(th.parentThreadId, [...(byParent.get(th.parentThreadId) ?? []), th]);
          } else {
            mains.push(th);
          }
        }
        for (const children of byParent.values()) children.sort((a, b) => b.createdAt - a.createdAt);
        return mains.flatMap((th) => {
          const children = byParent.get(th.id) ?? [];
          if (matchThread(th)) return [th, ...children];
          const matchingChildren = children.filter(matchThread);
          return matchingChildren.length > 0 ? [th, ...matchingChildren] : [];
        });
      })(),
      archived,
    };
  }, [snapshot.projects, snapshot.threads, visibleThreads, q, bodyMatchedIDs, t]);

  // Frozen SidebarView.searchResults: search replaces the ordinary list with
  // project results in project order, then one Tasks result. Top-level rows use
  // the affiliation order; each is followed by its newest-first helpers. A
  // project-name hit keeps every row in that project, while a helper hit in
  // Tasks reveals its parent so the row never hangs without context.
  const searchResults = useMemo(() => {
    type Result = { project: Snapshot["projects"][number] | null; threads: ChatThread[]; count: number };
    if (q === "") return [] as Result[];
    const { helpers, topLevelIn } = searchPlacement;
    const matchesThread = (th: ChatThread) =>
      chatTitle(th, t).toLowerCase().includes(q) || bodyMatchedIDs.has(th.id);
    const results: Result[] = [];
    for (const project of snapshot.projects) {
      const topLevel = topLevelIn(project.id);
      const all = topLevel.flatMap((th) => [th, ...(helpers.get(th.id) ?? [])]);
      const threads = project.name.toLowerCase().includes(q)
        ? all
        : all.filter(matchesThread);
      if (threads.length > 0) results.push({ project, threads, count: topLevel.length });
    }
    const tasks = topLevelIn(null);
    const matchesSection = "tasks".includes(q) || t("Tasks").toLowerCase().includes(q);
    const taskRows = tasks.flatMap((th) => {
      const own = helpers.get(th.id) ?? [];
      if (matchesSection || matchesThread(th)) return [th, ...own];
      const children = own.filter(matchesThread);
      return children.length > 0 ? [th, ...children] : [];
    });
    if (taskRows.length > 0) results.push({ project: null, threads: taskRows, count: tasks.length });
    return results;
  }, [snapshot.projects, searchPlacement, q, bodyMatchedIDs, t]);

  // Frozen activity-layout Tasks sections: attention first, then Pinned,
  // then Today/Yesterday/weekday/date groups. Helpers remain attached to the
  // parent row inside whichever group the parent occupies.
  const taskSections = useMemo(() => {
    if (q !== "") return { pinned: [] as ChatThread[], dayGroups: [] as { key: string; dayStart: number; threads: ChatThread[] }[] };
    const ids = new Set(groups.ungrouped.map((th) => th.id));
    const byParent = new Map<string, ChatThread[]>();
    const mains: ChatThread[] = [];
    for (const th of groups.ungrouped) {
      if (th.parentThreadId && ids.has(th.parentThreadId)) {
        byParent.set(th.parentThreadId, [...(byParent.get(th.parentThreadId) ?? []), th]);
      } else {
        mains.push(th);
      }
    }
    const expand = (rows: ChatThread[]) =>
      rows.flatMap((th) => [th, ...(byParent.get(th.id) ?? [])]);
    const grouped = sidebarTaskGroups(mains);
    return {
      pinned: expand(grouped.pinned),
      dayGroups: grouped.dayGroups.map((group) => ({
        ...group,
        threads: expand(group.threads),
      })),
    };
  }, [groups.ungrouped, q]);

  const searchResultThreads = q === "" ? [] : searchResults.flatMap((result) => result.threads);
  const searchResultCount = searchResultThreads.length;
  const searchHasNoResults = q !== "" && searchResultCount === 0;
  const moveSearchSelection = (offset: number): void => {
    if (q === "" || searchResultThreads.length === 0) return;
    const current = searchResultThreads.findIndex((th) => th.id === snapshot.selectedThreadId);
    const next = current < 0
      ? (offset < 0 ? searchResultThreads.length - 1 : 0)
      : Math.min(Math.max(current + offset, 0), searchResultThreads.length - 1);
    const thread = searchResultThreads[next];
    if (thread) select(thread.id);
  };

  const pendingProjectId = pendingProjectDelete?.projectId ?? null;
  const pendingProject = useMemo(
    () =>
      pendingProjectId
        ? (snapshot.projects.find((p) => p.id === pendingProjectId) ?? null)
        : null,
    [snapshot.projects, pendingProjectId],
  );
  const pendingProjectThreadCount = useMemo(() => {
    if (!pendingProject) return 0;
    const removed = new Set(
      snapshot.threads.filter((th) => th.projectId === pendingProject.id).map((th) => th.id),
    );
    let changed = true;
    while (changed) {
      changed = false;
      for (const th of snapshot.threads) {
        if (removed.has(th.id)) continue;
        const parentId = th.parentThreadId ?? th.hydraHead?.leadId;
        if (parentId !== undefined && removed.has(parentId)) {
          removed.add(th.id);
          changed = true;
        }
      }
    }
    return removed.size;
  }, [snapshot.threads, pendingProject]);

  const readProjectAnchor = useCallback(
    (projectId: string): { anchor: AnchorRect; visible: boolean } | null => {
      const rowEl = projectRowRefs.current.get(projectId);
      return readRowAnchor(rowEl ?? null, threadListRef.current);
    },
    [],
  );

  const getPendingTriggerEl = useCallback(
    () => (pendingProjectId ? (projectDeleteBtnRefs.current.get(pendingProjectId) ?? null) : null),
    [pendingProjectId],
  );

  const getPendingAnchorRect = useCallback(
    () => (pendingProjectId ? readProjectAnchor(pendingProjectId) : null),
    [pendingProjectId, readProjectAnchor],
  );

  const cancelProjectDelete = useCallback(
    (restoreFocus: boolean): void => {
      const targetId = pendingProjectId;
      setPendingProjectDelete(null);
      if (restoreFocus && targetId) {
        requestAnimationFrame(() => {
          projectDeleteBtnRefs.current.get(targetId)?.focus();
        });
      }
    },
    [pendingProjectId],
  );

  const confirmProjectDelete = useCallback((): void => {
    if (!pendingProject) return;
    const id = pendingProject.id;
    const projectIds = groups.projects.map((g) => g.project.id);
    const idx = projectIds.indexOf(id);
    const adjacentId =
      idx >= 0
        ? (projectIds[idx + 1] ?? projectIds[idx - 1])
        : projectIds.find((pid) => pid !== id);
    setPendingProjectDelete(null);
    tryCall("projects:delete", { id });
    requestAnimationFrame(() => {
      if (adjacentId) {
        const nextBtn = projectDeleteBtnRefs.current.get(adjacentId);
        if (nextBtn) {
          nextBtn.focus();
          return;
        }
      }
      threadListRef.current?.focus();
    });
  }, [pendingProject, groups.projects]);

  useEffect(() => {
    if (pendingProjectDelete && (!pendingProject || snapshot.readOnly === true)) {
      setPendingProjectDelete(null);
    }
  }, [pendingProjectDelete, pendingProject, snapshot.readOnly]);

  // Re-sync anchor coordinates if project collapse/expand, search, or sibling
  // updates shift the selected row's position while the popover is open.
  useLayoutEffect(() => {
    if (!pendingProjectId || !pendingProject) return;
    const next = readProjectAnchor(pendingProjectId);
    if (!next || !next.visible) {
      setPendingProjectDelete(null);
      return;
    }
    setPendingProjectDelete((prev) => {
      if (!prev || prev.projectId !== pendingProjectId) return prev;
      return sameAnchorRect(prev.anchor, next.anchor)
        ? prev
        : { projectId: pendingProjectId, anchor: next.anchor };
    });
  }, [pendingProjectId, pendingProject, groups.projects, q, readProjectAnchor]);

  const pendingThreadId = pendingThreadDelete?.threadId ?? null;
  const pendingThread = useMemo(
    () => (pendingThreadId ? (snapshot.threads.find((th) => th.id === pendingThreadId) ?? null) : null),
    [snapshot.threads, pendingThreadId],
  );
  const readThreadAnchor = useCallback(
    (threadId: string): { anchor: AnchorRect; visible: boolean } | null => {
      const rowEl = threadRowRefs.current.get(threadId);
      return readRowAnchor(rowEl ?? null, threadListRef.current);
    },
    [],
  );
  const getPendingThreadAnchorRect = useCallback(
    () => (pendingThreadId ? readThreadAnchor(pendingThreadId) : null),
    [pendingThreadId, readThreadAnchor],
  );
  const cancelThreadDelete = useCallback(
    (restoreFocus: boolean): void => {
      const trigger = pendingThreadDelete?.triggerEl ?? null;
      setPendingThreadDelete(null);
      if (restoreFocus) requestAnimationFrame(() => trigger?.focus());
    },
    [pendingThreadDelete],
  );
  const confirmThreadDelete = useCallback(
    (removeWorktree: boolean): void => {
      if (!pendingThreadId) return;
      const id = pendingThreadId;
      setPendingThreadDelete(null);
      tryCall("threads:delete", { id, removeWorktree });
    },
    [pendingThreadId],
  );
  useEffect(() => {
    if (pendingThreadDelete && (!pendingThread || snapshot.readOnly === true)) {
      setPendingThreadDelete(null);
    }
  }, [pendingThreadDelete, pendingThread, snapshot.readOnly]);
  useLayoutEffect(() => {
    if (!pendingThreadId || !pendingThread) return;
    const next = readThreadAnchor(pendingThreadId);
    if (!next || !next.visible) {
      setPendingThreadDelete(null);
      return;
    }
    setPendingThreadDelete((prev) => {
      if (!prev || prev.threadId !== pendingThreadId) return prev;
      return sameAnchorRect(prev.anchor, next.anchor)
        ? prev
        : { ...prev, anchor: next.anchor };
    });
  }, [pendingThreadId, pendingThread, groups, q, readThreadAnchor]);

  const select = (id: string) => {
    tryCall("threads:select", { id });
    if (props.inPopover && !shelfOpen) props.onDismiss?.();
  };

  const clearDrag = () => {
    setDrag(null);
    setDropHint(null);
    setProjectHint(null);
  };

  // Frozen moveThread: same affiliation → reorder at the drop half;
  // different affiliation → gated move first, then land at the drop half.
  const dropOnThread = (e: React.DragEvent<HTMLDivElement>, target: ChatThread) => {
    e.preventDefault();
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    const after = e.clientY > rect.top + rect.height / 2;
    const active = drag;
    clearDrag();
    if (!active || active.kind !== "thread" || active.id === target.id) return;
    const moving = snapshot.threads.find((x) => x.id === active.id);
    if (!moving) return;
    if (moving.projectId === target.projectId) {
      tryCall("threads:reorder", { id: moving.id, targetId: target.id, placeAfter: after });
      return;
    }
    callApi("threads:move-affiliation", { id: moving.id, projectId: target.projectId })
      .then((r) => {
        if ((r as { moved: boolean }).moved)
          tryCall("threads:reorder", { id: moving.id, targetId: target.id, placeAfter: after });
        else clientStore.reportError(t("Could not change thread location"));
      })
      .catch(() => {
        /* callApi already surfaced the banner */
      });
  };

  const dropOnProject = (e: React.DragEvent<HTMLDivElement>, projectId: string) => {
    e.preventDefault();
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    const after = e.clientY > rect.top + rect.height / 2;
    const active = drag;
    clearDrag();
    if (!active) return;
    if (active.kind === "thread") {
      const moving = snapshot.threads.find((x) => x.id === active.id);
      if (!moving || moving.projectId === projectId) return;
      callApi("threads:move-affiliation", { id: moving.id, projectId })
        .then((r) => {
          if (!(r as { moved: boolean }).moved)
            clientStore.reportError(t("Could not change thread location"));
        })
        .catch(() => {
          /* callApi already surfaced the banner */
        });
      return;
    }
    if (active.id !== projectId)
      tryCall("projects:reorder", { id: active.id, targetId: projectId, placeAfter: after });
  };

  const dropOnUngrouped = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    const active = drag;
    clearDrag();
    if (!active || active.kind !== "thread") return;
    const moving = snapshot.threads.find((x) => x.id === active.id);
    if (!moving || moving.projectId === null) return;
    callApi("threads:move-affiliation", { id: moving.id, projectId: null })
      .then((r) => {
        if (!(r as { moved: boolean }).moved)
          clientStore.reportError(t("Could not change thread location"));
      })
      .catch(() => {
        /* callApi already surfaced the banner */
      });
  };

  // Ask main for the directory chooser — the empty payload is deliberate:
  // the renderer can never name a path. The result only tells us which
  // projects main created/bound; partial failures surface in the banner.
  const openFolder = () => {
    setOpeningFolder(true);
    callApi("projects:open-directory", {})
      .then((r) => {
        const res = r as OpenDirectoryResult;
        if (res.errors?.length) clientStore.reportError(res.errors.join("\n"));
      })
      .catch(() => {
        /* callApi already surfaced the banner */
      })
      .finally(() => setOpeningFolder(false));
  };

  const submitRename = (id: string) => {
    const title = renameText.trim();
    if (title) tryCall("threads:rename", { id, title });
    setRenamingId(null);
  };

  /** Frozen SidebarCuePeekModifier: a normal row hover arms a 360 ms,
   *  click-through preview. Dragging, menus, helpers and disabled cues never
   *  peek; leaving or selecting the row interrupts the pending preview. */
  const cancelCuePeek = useCallback(() => {
    if (cuePeekTimer.current) clearTimeout(cuePeekTimer.current);
    cuePeekTimer.current = null;
    setCuePeek(null);
  }, []);

  useEffect(() => cancelCuePeek, [cancelCuePeek]);

  const beginCuePeek = useCallback((th: ChatThread, rowEl: HTMLElement) => {
    if (cuePeekTimer.current) clearTimeout(cuePeekTimer.current);
    cuePeekTimer.current = null;
    setCuePeek((current) => (current?.threadId === th.id ? null : current));
    if (
      snapshot.settings.threadCuesEnabled !== true ||
      th.parentThreadId !== undefined ||
      th.hydraHead !== undefined ||
      th.isArchived ||
      drag !== null ||
      threadMenu !== null
    ) return;
    // Frozen warmThreadCue runs concurrently with the 360 ms hover delay;
    // a released history usually lands before the card is first shown.
    tryCall("threads:warm-cue", { threadId: th.id });
    cuePeekTimer.current = setTimeout(() => {
      cuePeekTimer.current = null;
      const latest = snapshot.threads.find((thread) => thread.id === th.id) ?? th;
      const presentation = threadCuePresentation(latest, snapshot.threadCueStates?.[th.id], t);
      if (!presentation.hasSidebarPreview || !rowEl.isConnected) return;
      const rect = rowEl.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const width = 336;
      const gap = 10;
      const left = rect.right + gap + width <= window.innerWidth - 8
        ? rect.right + gap
        : Math.max(8, rect.left - width - gap);
      const top = Math.min(
        Math.max(8, rect.top + rect.height / 2 - 72),
        Math.max(8, window.innerHeight - 180),
      );
      setCuePeek({ threadId: th.id, left, top });
    }, 360);
  }, [drag, snapshot.threads, snapshot.settings.threadCuesEnabled, snapshot.threadCueStates, t, threadMenu]);

  const threadRow = (th: ChatThread) => {
    const focusTag = focusOnly && !props.inPopover
      ? (th.projectId ? (snapshot.projects.find((p) => p.id === th.projectId)?.name ?? t("Task")) : t("Task"))
      : null;
    const mark = statusMark(th, t);
    const leadingMark = mark ?? (th.hasUnread ? (
      <span
        className={`unread-mark ${th.unreadStatus ?? "done"}`}
        title={th.unreadStatus === "error" ? t("Finished with an error") : th.unreadStatus === "interrupted" ? t("Interrupted") : t("Finished")}
        aria-label={th.unreadStatus === "error" ? t("Unread: finished with an error") : th.unreadStatus === "interrupted" ? t("Unread: interrupted") : t("Unread: finished")}
      />
    ) : null);
    return (
      <div
        key={th.id}
        ref={(el) => {
          if (el) threadRowRefs.current.set(th.id, el);
          else threadRowRefs.current.delete(th.id);
        }}
        data-thread-id={th.id}
        className={`row thread-row${focusTag ? " has-tag" : ""}${th.parentThreadId || th.hydraHead ? " helper-row" : ""}${th.hydraHead ? " hydra-row" : ""}${snapshot.selectedThreadId === th.id ? " selected" : ""}${th.isPinned ? " pinned" : ""}${drag?.kind === "thread" && drag.id === th.id ? " dragging" : ""}${dropHint?.id === th.id ? (dropHint.after ? " drop-after" : " drop-before") : ""}`}
        role="button"
        tabIndex={0}
        onClick={() => {
          cancelCuePeek();
          select(th.id);
        }}
        onMouseEnter={(e) => beginCuePeek(th, e.currentTarget)}
        onMouseLeave={() => cancelCuePeek()}
        onKeyDown={(e) => {
          if (e.key === "Enter" && e.target === e.currentTarget) select(th.id);
        }}
        title={chatTitle(th, t)}
        draggable={q === "" && !focusOnly}
        onDragStart={(e) => {
          if (focusOnly) {
            e.preventDefault();
            return;
          }
          e.dataTransfer.setData("text/plain", th.id);
          e.dataTransfer.effectAllowed = "move";
          setDrag({ kind: "thread", id: th.id });
        }}
        onDragEnd={clearDrag}
        onDragOver={(e) => {
          if (!drag || focusOnly) return;
          const moving = drag.kind === "thread" ? snapshot.threads.find((x) => x.id === drag.id) : undefined;
          // Frozen sameTaskGroup refuses the swap before the neighbour moves:
          // attention/pinned/local-day boundaries never show a drop hint.
          if (
            moving &&
            moving.projectId === null &&
            th.projectId === null &&
            moving.id !== th.id &&
            !sameActivityGroup(moving, th)
          ) {
            setDropHint(null);
            setProjectHint(null);
            return;
          }
          e.preventDefault();
          e.stopPropagation();
          const rect = e.currentTarget.getBoundingClientRect();
          setDropHint({ id: th.id, after: e.clientY > rect.top + rect.height / 2 });
          setProjectHint(null);
        }}
        onDrop={(e) => { if (!focusOnly) dropOnThread(e, th); }}
        onContextMenu={(e) => {
          e.preventDefault();
          e.stopPropagation();
          const rowEl = e.currentTarget;
          setThreadMenu({
            th,
            anchor: pointToAnchor(e.clientX, e.clientY),
            alignEnd: false,
            triggerEl: null,
            rowEl,
            rowTopAtOpen: rowEl.getBoundingClientRect().top,
          });
        }}
      >
        <span className="row-leading" aria-hidden={leadingMark ? undefined : true}>{leadingMark}</span>
        {renamingId === th.id ? (
          <ChromeTextInput
            className="inline-edit"
            aria-label={t("Rename thread")}
            autoFocus
            value={renameText}
            onChange={(e) => setRenameText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") submitRename(th.id);
              if (e.key === "Escape") setRenamingId(null);
            }}
            onBlur={() => setRenamingId(null)}
            onClick={(e) => e.stopPropagation()}
          />
        ) : (
          <span className="title">{chatTitle(th, t)}</span>
        )}
        {th.isPinned && <span className="pin-mark" aria-hidden="true">📌</span>}
        {armedDeleteId === th.id ? (
          <button
            className="icon-btn danger-arm"
            onClick={(e) => {
              e.stopPropagation();
              setArmedDeleteId(null);
              tryCall("threads:delete", { id: th.id });
            }}
            onBlur={() => setArmedDeleteId(null)}
            autoFocus
          >
            {t("Delete")}?
          </button>
        ) : (
          <>
            <RowTimeLabel updatedAt={th.updatedAt} focusTag={focusTag} />
            <span className="row-actions">{THREAD_ROW_HOVER_ACTIONS.map((a) => rowActionButton(a, th))}</span>
          </>
        )}
      </div>
    );
  };

  const threadRowWithHeads = (th: ChatThread) => {
    const heads = focusOnly ? [] : (hydraChildren.get(th.id) ?? []);
    if (heads.length === 0) return threadRow(th);
    return (
      <Fragment key={th.id}>
        {threadRow(th)}
        <SidebarHeadCards
          heads={heads}
          selectedId={snapshot.selectedThreadId}
          onOpen={select}
          onContextMenu={(head, x, y) =>
            setThreadMenu({ th: head, anchor: pointToAnchor(x, y), alignEnd: false, triggerEl: null, rowEl: null, rowTopAtOpen: 0 })
          }
        />
      </Fragment>
    );
  };

  return (
    <nav className={`sidebar sidebar-tray${props.hiddenForSettings ? " settings-hidden" : ""}`} aria-label={t("Thread list")}>
      {!props.inPopover && props.onToggleSidebar && (
        <div className="sidebar-window-controls">
          <span className="grow" />
          <button type="button" className="sidebar-header-btn sidebar-toggle-btn" title={t("Toggle sidebar")} aria-label={t("Toggle sidebar")} onClick={props.onToggleSidebar}>
            <SidebarGlyph name="sidebar" />
          </button>
        </div>
      )}
      {!props.inPopover &&
        (snapshot.settings.themeStyle ?? "liquidGlass") !== "create" &&
        resolveWeatherWindowMode(snapshot.settings) === "porthole" && (
        <SidebarPorthole
          threads={snapshot.threads}
          projects={snapshot.projects}
          finishFlashes={props.finishFlashes}
          limitResumesAt={props.limitResumesAt ?? snapshot.limitResumesAt}
          activeTaskThreadIds={snapshot.activeTaskThreadIds}
          settingsOpen={props.settingsOpen}
          isDragging={props.isDragging}
          revision={snapshot.rev}
        />
      )}
      {props.inPopover ? (
        <div className="search popover-search">
          <span className="popover-search-icon" aria-hidden="true"><SidebarGlyph name="search" /></span>
          <ChromeTextInput
            ref={searchInputRef}
            type="search"
            className="popover-search-input"
            placeholder={t("Search threads")}
            aria-label={t("Search threads")}
            autoFocus
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && search !== "") {
                e.preventDefault();
                e.stopPropagation();
                setSearch("");
                return;
              }
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                e.stopPropagation();
                moveSearchSelection(e.key === "ArrowDown" ? 1 : -1);
                return;
              }
              if (e.key !== "Enter") return;
              const first = searchResultThreads[0];
              if (first) select(first.id);
            }}
          />
          {search !== "" && (
            <button
              type="button"
              className="popover-search-clear"
              title={t("Clear search")}
              aria-label={t("Clear search")}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setSearch("");
                searchInputRef.current?.focus({ preventScroll: true });
              }}
            >
              ×
            </button>
          )}
        </div>
      ) : (
        <div className="sidebar-head">
          <span className="grow">{t("Thread list")}</span>
          <button type="button" className="sidebar-header-btn" title={t("New thread")} aria-label={t("New thread")} onClick={() => tryCall("threads:create", { projectId: currentAffiliationProjectId, locationDefault: true })}><SidebarGlyph name="new-thread" /></button>
          <button type="button" className={`sidebar-header-btn prominent${focusOnly ? " active" : ""}`} title={focusOnly ? t("Show all threads") : t("Focus on last 24 hours")} aria-label={focusOnly ? t("Show all threads") : t("Focus on last 24 hours")} aria-pressed={focusOnly} aria-valuetext={focusOnly ? t("On") : t("Off")} onClick={() => tryCall("settings:set", { sidebarActivityView: !focusOnly })}><SidebarGlyph name="focus" /></button>
          <button type="button" className="sidebar-header-btn" title={t("Search threads")} aria-label={t("Search threads")} onClick={props.onOpenPalette}><SidebarGlyph name="search" /></button>
        </div>
      )}
      <div className="thread-list" role="list" ref={threadListRef} tabIndex={-1}>
        {searchHasNoResults ? (
          <div className="sidebar-no-results">
            <div className="sidebar-no-results-title">{t("No results")}</div>
            <div className="sidebar-no-results-detail">{t("Try a thread title or a project name.")}</div>
          </div>
        ) : q !== "" ? (
          <>
            {searchResults.map((result, index) => result.project ? (
              <div key={result.project!.id} className={`search-project-group${index > 0 ? " search-project-gap" : ""}`}>
                <div
                  ref={(el) => {
                    if (el) projectRowRefs.current.set(result.project!.id, el);
                    else projectRowRefs.current.delete(result.project!.id);
                  }}
                  data-project-id={result.project!.id}
                  className="group-row search-project-row"
                  onContextMenu={(e) => {
                    e.preventDefault();
                    const rowRect = e.currentTarget.getBoundingClientRect();
                    setProjectMenu({
                      projectId: result.project!.id,
                      anchor: pointToAnchor(e.clientX, e.clientY),
                      alignEnd: false,
                      triggerEl: null,
                      rowEl: e.currentTarget,
                      rowTopAtOpen: rowRect.top,
                    });
                  }}
                >
                  <button
                    type="button"
                    className="proj-icon"
                    title={t("Choose this project's icon")}
                    aria-label={`${t("Project icon")}: ${result.project!.name}`}
                    disabled={snapshot.readOnly === true}
                    onClick={(e) => {
                      e.stopPropagation();
                      openProjectIconPicker(result.project!.id);
                    }}
                  >
                    {result.project!.icon ?? (
                      <svg className="project-folder-glyph" width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
                        <path d="M1.8 3.6c0-.8.6-1.3 1.4-1.3h3l1.4 1.7h5c.8 0 1.4.6 1.4 1.3v6.2c0 .8-.6 1.3-1.4 1.3H3.2c-.8 0-1.4-.5-1.4-1.3Z" fill="currentColor"/>
                      </svg>
                    )}
                  </button>
                  <button
                    type="button"
                    className="group-name"
                    title={result.project!.name}
                    onClick={(e) => e.preventDefault()}
                  >
                    <span className="title">{result.project!.name}</span>
                  </button>
                  {(result.project!.isShelved || !result.project!.expanded) && result.count > 0 && <span className="project-count">{result.count}</span>}
                  <span className="project-row-actions">
                    <button
                      ref={(el) => {
                        if (el) projectDeleteBtnRefs.current.set(result.project!.id, el);
                        else projectDeleteBtnRefs.current.delete(result.project!.id);
                      }}
                      type="button"
                      className={`icon-btn project-menu-btn${projectMenu?.projectId === result.project!.id ? " active" : ""}`}
                      title={t("Project actions")}
                      aria-label={`${t("Project actions")}: ${result.project!.name}`}
                      aria-haspopup="menu"
                      aria-expanded={projectMenu?.projectId === result.project!.id}
                      onMouseDown={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        const triggerEl = e.currentTarget;
                        const r = triggerEl.getBoundingClientRect();
                        const rowEl = projectRowRefs.current.get(result.project!.id) ?? null;
                        const rowTopAtOpen = rowEl?.getBoundingClientRect().top ?? r.top;
                        setProjectMenu((m) => m?.projectId === result.project!.id ? null : {
                          projectId: result.project!.id,
                          anchor: rectToAnchor(r),
                          alignEnd: true,
                          triggerEl,
                          rowEl,
                          rowTopAtOpen,
                        });
                      }}
                    >
                      ⋯
                    </button>
                    <button
                      type="button"
                      className="icon-btn group-add"
                      title={t("New thread in %@", result.project!.name)}
                      aria-label={t("New thread in %@", result.project!.name)}
                      onClick={(e) => {
                        e.stopPropagation();
                        tryCall("threads:create", { projectId: result.project!.id });
                      }}
                    >
                      ＋
                    </button>
                  </span>
                </div>
                {result.threads.map(threadRowWithHeads)}
              </div>
            ) : (
              <div key="search-tasks" className={`search-tasks-result${index === 0 ? " first" : ""}`}>
                <div className="sidebar-section-row" data-section="tasks">
                  <button type="button" className="sidebar-section-title" aria-expanded={!tasksCollapsed} onClick={() => tryCall("settings:set", { sidebarTasksCollapsed: !tasksCollapsed })}>
                    <span>{t("Tasks")}</span><span className={`section-chevron${tasksCollapsed ? " closed" : ""}`} aria-hidden="true">›</span>
                  </button>
                  <button type="button" className="sidebar-section-add" title={t("New task")} aria-label={t("New task")} onClick={() => tryCall("threads:create", { projectId: null })}>＋</button>
                </div>
                {!tasksCollapsed && result.threads.map(threadRowWithHeads)}
              </div>
            ))}
          </>
        ) : focusOnly ? (
          <>
            <div className="sidebar-section-row" data-section="current-focus">
              <div className="sidebar-section-title sidebar-section-static">{t("Current focus")}</div>
            </div>
            {focusThreads.length === 0 && <div className="sidebar-empty">{t("Nothing active in the last 24 hours")}</div>}
            {focusThreads.map(threadRowWithHeads)}
          </>
        ) : (
          <>
        <div className="sidebar-section-row" data-section="projects">
          <button type="button" className="sidebar-section-title" aria-expanded={!projectsCollapsed} onClick={() => tryCall("settings:set", { sidebarProjectsCollapsed: !projectsCollapsed })}>
            <span>{t("Projects")}</span><span className={`section-chevron${projectsCollapsed ? " closed" : ""}`} aria-hidden="true">›</span>
          </button>
          <button type="button" className="sidebar-section-add" title={t("Add project")} aria-label={t("Add project")} aria-busy={openingFolder || undefined} disabled={openingFolder || snapshot.readOnly === true} onClick={openFolder}>＋</button>
        </div>
        {q === "" && !projectsCollapsed && groups.projects.length === 0 && groups.shelf.length === 0 && <div className="sidebar-empty">{t("No projects yet")}</div>}
        {(!projectsCollapsed || q !== "") && groups.projects.map(({ project, threads }) => (
          <div key={project.id}>
            <div
              ref={(el) => {
                if (el) projectRowRefs.current.set(project.id, el);
                else projectRowRefs.current.delete(project.id);
              }}
              data-project-id={project.id}
              className={`group-row${
                projectHint?.id === project.id
                  ? projectHint.mode === "into"
                    ? " drop-into"
                    : projectHint.mode === "after"
                      ? " drop-after"
                      : " drop-before"
                  : ""
              }${drag?.kind === "project" && drag.id === project.id ? " dragging" : ""}`}
              draggable={q === ""}
              onDragStart={(e) => {
                e.dataTransfer.setData("text/plain", project.id);
                e.dataTransfer.effectAllowed = "move";
                setDrag({ kind: "project", id: project.id });
              }}
              onDragEnd={clearDrag}
              onDragOver={(e) => {
                if (!drag) return;
                e.preventDefault();
                const rect = e.currentTarget.getBoundingClientRect();
                const after = e.clientY > rect.top + rect.height / 2;
                setProjectHint({
                  id: project.id,
                  mode: drag.kind === "thread" ? "into" : after ? "after" : "before",
                });
                setDropHint(null);
              }}
              onDragLeave={() => setProjectHint((h) => (h?.id === project.id ? null : h))}
              onDrop={(e) => dropOnProject(e, project.id)}
              onContextMenu={(e) => {
                e.preventDefault();
                const rowRect = e.currentTarget.getBoundingClientRect();
                setProjectMenu({
                  projectId: project.id,
                  anchor: pointToAnchor(e.clientX, e.clientY),
                  alignEnd: false,
                  triggerEl: null,
                  rowEl: e.currentTarget,
                  rowTopAtOpen: rowRect.top,
                });
              }}
            >
              <button
                className="proj-icon"
                title={t("Choose this project's icon")}
                aria-label={`${t("Project icon")}: ${project.name}`}
                disabled={snapshot.readOnly === true}
                onClick={(e) => {
                  e.stopPropagation();
                  openProjectIconPicker(project.id);
                }}
              >
                {project.icon ?? (
                  <svg className="project-folder-glyph" width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M1.8 3.6c0-.8.6-1.3 1.4-1.3h3l1.4 1.7h5c.8 0 1.4.6 1.4 1.3v6.2c0 .8-.6 1.3-1.4 1.3H3.2c-.8 0-1.4-.5-1.4-1.3Z" fill="currentColor"/>
                  </svg>
                )}
              </button>
              <button
                className="group-name"
                title={project.name}
                onClick={() =>
                  tryCall("projects:toggle", {
                    id: project.id,
                    expanded: !project.expanded,
                  })
                }
              >
                <span className="title">{project.name}</span>
              </button>
              {!project.expanded && threads.length > 0 && <span className="project-count">{threads.length}</span>}
              <span className="project-row-actions">
                <button
                  ref={(el) => {
                    if (el) projectDeleteBtnRefs.current.set(project.id, el);
                    else projectDeleteBtnRefs.current.delete(project.id);
                  }}
                  type="button"
                  className={`icon-btn project-menu-btn${projectMenu?.projectId === project.id ? " active" : ""}`}
                  title={t("Project actions")}
                  aria-label={`${t("Project actions")}: ${project.name}`}
                  aria-haspopup="menu"
                  aria-expanded={projectMenu?.projectId === project.id}
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                    const triggerEl = e.currentTarget;
                    const r = triggerEl.getBoundingClientRect();
                    const rowEl = projectRowRefs.current.get(project.id) ?? null;
                    const rowTopAtOpen = rowEl?.getBoundingClientRect().top ?? r.top;
                    setProjectMenu((m) => m?.projectId === project.id ? null : {
                      projectId: project.id,
                      anchor: rectToAnchor(r),
                      alignEnd: true,
                      triggerEl,
                      rowEl,
                      rowTopAtOpen,
                    });
                  }}
                >
                  ⋯
                </button>
                <button
                  className="icon-btn group-add"
                  title={t("New thread in %@", project.name)}
                  aria-label={t("New thread in %@", project.name)}
                  onClick={(e) => {
                    e.stopPropagation();
                    tryCall("threads:create", { projectId: project.id });
                  }}
                >
                  ＋
                </button>
              </span>
            </div>
            {/* While searching, matching child rows show regardless of the
                saved collapsed state; the stored expanded flag is never
                mutated by the filter. */}
            {(project.expanded || q !== "") && threads.map(threadRowWithHeads)}
            {project.expanded && threads.length === 0 && !q && (
              <div className="group-empty">{t("No threads yet")}</div>
            )}
          </div>
        ))}
        <div className="sidebar-section-row" data-section="tasks">
          <button type="button" className="sidebar-section-title" aria-expanded={!tasksCollapsed} onClick={() => tryCall("settings:set", { sidebarTasksCollapsed: !tasksCollapsed })}>
            <span>{t("Tasks")}</span><span className={`section-chevron${tasksCollapsed ? " closed" : ""}`} aria-hidden="true">›</span>
          </button>
          <button type="button" className="sidebar-section-add" title={t("New task")} aria-label={t("New task")} onClick={() => tryCall("threads:create", { projectId: null })}>＋</button>
        </div>
        {q === "" && !tasksCollapsed && groups.ungrouped.length === 0 && groups.attention.length === 0 && <div className="sidebar-empty">{t("No tasks yet")}</div>}
        {(!tasksCollapsed || q !== "") && (
        <>
        {groups.attention.length > 0 && (
          <div className="attention-group" role="group" aria-label={t("Needs attention")}>
            <div className="sidebar-section-header">{t("Needs attention")}</div>
            {groups.attention.map(threadRowWithHeads)}
          </div>
        )}
        <div
          className={`ungrouped-zone${projectHint?.id === "__ungrouped__" ? " drop-into" : ""}`}
          onDragOver={(e) => {
            // Only a thread coming FROM a project can drop here to become
            // standalone — same-affiliation drags are handled on the rows.
            if (drag?.kind !== "thread") return;
            const moving = snapshot.threads.find((x) => x.id === drag.id);
            if (!moving || moving.projectId === null) return;
            e.preventDefault();
            setProjectHint({ id: "__ungrouped__", mode: "into" });
            setDropHint(null);
          }}
          onDragLeave={() => setProjectHint((h) => (h?.id === "__ungrouped__" ? null : h))}
          onDrop={dropOnUngrouped}
        >
          {q !== ""
            ? groups.ungrouped.map(threadRowWithHeads)
            : (
              <>
                {taskSections.pinned.length > 0 && (
                  <div className="task-activity-group" data-task-group="pinned" role="group" aria-label={t("Pinned")}>
                    <div className="sidebar-section-header">{t("Pinned")}</div>
                    {taskSections.pinned.map(threadRowWithHeads)}
                  </div>
                )}
                {taskSections.dayGroups.map((group) => (
                  <div className="task-activity-group" data-task-group={group.key} key={group.key}>
                    {group.threads.map(threadRowWithHeads)}
                  </div>
                ))}
              </>
            )}
        </div>
        </>
        )}
          </>
        )}
      </div>
      {groups.archived.length > 0 && !props.inPopover && (
        <div className="archived-block">
          <button
            className="archived-toggle"
            onClick={() => setShowArchived((v) => !v)}
            aria-expanded={showArchived}
          >
            <span className="chevron">{showArchived ? "▾" : "▸"}</span>
            <span className="title">
              {t("Archived")} ({groups.archived.length})
            </span>
          </button>
          {showArchived &&
            groups.archived.map((th) => (
              <div key={th.id} className="row archived" title={chatTitle(th, t)}>
                {statusMark(th, t)}
                <span className="title">{chatTitle(th, t)}</span>
                {armedDeleteId === th.id ? (
                  <button
                    className="icon-btn danger-arm"
                    autoFocus
                    onBlur={() => setArmedDeleteId(null)}
                    onClick={() => {
                      setArmedDeleteId(null);
                      tryCall("threads:delete", { id: th.id });
                    }}
                  >
                    {t("Delete")}?
                  </button>
                ) : (
                  <span className="row-actions">
                    <button
                      className="icon-btn"
                      title={t("Restore thread")}
                      aria-label={`${t("Restore thread")}: ${chatTitle(th, t)}`}
                      onClick={() => tryCall("threads:unarchive", { id: th.id })}
                    >
                      ↺
                    </button>
                    <button
                      className="icon-btn"
                      title={t("Delete thread")}
                      aria-label={`${t("Delete thread")}: ${chatTitle(th, t)}`}
                      onClick={() => requestDelete(th.id)}
                    >
                      ×
                    </button>
                  </span>
                )}
              </div>
            ))}
        </div>
      )}
        {/* v2.2.x frozen shelf row — sits below the thread list as the footer,
            opens the shelf popover (browse without unshelving), carries
            an unread dot and a custom name (v2.2.22). */}
        {groups.shelf.length > 0 && (
          <div className="shelf-wrap">
            <div
              className="group-row shelf-row"
              onContextMenu={(e) => {
                e.preventDefault();
                setShelfRename(
                  snapshot.settings.shelvedGroupName ?? t("Shelved projects"),
                );
              }}
            >
              <button
                className="group-name shelf-toggle"
                aria-expanded={shelfOpen}
                onClick={() => setShelfOpen((v) => !v)}
              >
                <span className="chevron">{shelfOpen ? "▾" : "▸"}</span>
                <span className="shelf-icon" aria-hidden="true">▤</span>
                <span className="title">
                  {snapshot.settings.shelvedGroupName ?? t("Shelved projects")} (
                  {groups.shelf.length})
                </span>
                {groups.shelfHasUnread && <span className="shelf-unread" aria-label={t("Unread")} />}
              </button>
            </div>
            {shelfRename !== null && (
              <div className="shelf-rename">
                <ChromeTextInput
                  autoFocus
                  aria-label={t("Rename shelf")}
                  value={shelfRename}
                  onChange={(e) => setShelfRename(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      tryCall("settings:set", {
                        shelvedGroupName: shelfRename.trim() || null,
                      });
                      setShelfRename(null);
                    }
                    if (e.key === "Escape") setShelfRename(null);
                  }}
                  onBlur={() => {
                    tryCall("settings:set", {
                      shelvedGroupName: shelfRename.trim() || null,
                    });
                    setShelfRename(null);
                  }}
                />
              </div>
            )}
            {shelfOpen && (
              <div className="shelf-pop">
                {groups.shelf.map(({ project, threads }) => (
                  <div key={project.id} className="shelf-proj">
                    <div
                      className="shelf-proj-head"
                      data-project-id={project.id}
                      ref={(el) => {
                        if (el) projectRowRefs.current.set(project.id, el);
                        else projectRowRefs.current.delete(project.id);
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        const rowEl = e.currentTarget;
                        openProjectMenu(project, null, rowEl, { x: e.clientX, y: e.clientY });
                      }}
                    >
                      <span className="shelf-proj-icon" aria-hidden="true">
                        {project.icon ?? (
                  <svg className="project-folder-glyph" width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
                    <path d="M1.8 3.6c0-.8.6-1.3 1.4-1.3h3l1.4 1.7h5c.8 0 1.4.6 1.4 1.3v6.2c0 .8-.6 1.3-1.4 1.3H3.2c-.8 0-1.4-.5-1.4-1.3Z" fill="currentColor"/>
                  </svg>
                )}
                      </span>
                      <span className="shelf-proj-name" title={project.name}>
                        {project.name}
                      </span>
                      <span className={`project-row-actions shelf-project-actions${projectMenu?.projectId === project.id ? " menu-open" : ""}`}>
                        <button
                          type="button"
                          className="icon-btn"
                          title={t("Unshelve project")}
                          aria-label={`${t("Unshelve project")}: ${project.name}`}
                          disabled={snapshot.readOnly === true}
                          onClick={() =>
                            tryCall("projects:set-shelved", { id: project.id, shelved: false })
                          }
                        >
                          ⇧
                        </button>
                        <button
                          ref={(el) => {
                            if (el) projectDeleteBtnRefs.current.set(project.id, el);
                            else projectDeleteBtnRefs.current.delete(project.id);
                          }}
                          type="button"
                          className={`icon-btn project-menu-btn${projectMenu?.projectId === project.id ? " active" : ""}`}
                          title={t("Project actions")}
                          aria-label={`${t("Project actions")}: ${project.name}`}
                          aria-haspopup="menu"
                          aria-expanded={projectMenu?.projectId === project.id}
                          disabled={snapshot.readOnly === true}
                          onClick={(e) => {
                            e.stopPropagation();
                            const rowEl = e.currentTarget.closest(".shelf-proj-head") as HTMLElement | null;
                            openProjectMenu(project, e.currentTarget, rowEl);
                          }}
                        >
                          ⋯
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          title={t("New thread")}
                          aria-label={`${t("New thread")}: ${project.name}`}
                          disabled={snapshot.readOnly === true}
                          onClick={() => tryCall("threads:create", { projectId: project.id })}
                        >
                          ＋
                        </button>
                      </span>
                    </div>
                    {threads.length === 0 && (
                      <div className="shelf-empty">{t("No shelved projects")}</div>
                    )}
                    {threads.map(threadRowWithHeads)}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      {iconPop &&
        (() => {
          const project = snapshot.projects.find((p) => p.id === iconPop.projectId);
          if (!project) return null;
          return (
            <ProjectIconPicker
              icon={project.icon}
              anchor={iconPop}
              onPick={(icon) => {
                setIconPop(null);
                tryCall("projects:set-icon", { id: project.id, icon });
              }}
              onClose={() => setIconPop(null)}
            />
          );
        })()}
      {threadMenu &&
        // The sidebar and chat stack share z-index 1, so a fixed menu inside
        // nav paints under the chat pane on right-click; portal it to the
        // app root like the frozen native context menu (always on top).
        createPortal(
        <PopoverMenu
          ref={threadMenuRef}
          className="row-menu"
          role="menu"
          style={anchoredPopoverStyle(threadMenuPos)}
          onKeyDown={menuKeyDown}
        >
          {threadRowMenuItems({
            isHelper: !!threadMenu.th.parentThreadId,
            hasWorktree: !!threadMenu.th.worktreeDir,
          }).map((a) => (
            <Fragment key={a}>
              {a === "archive" && <PopoverDivider />}
              <PopoverItem
                destructive={a === "delete"}
                role="menuitem"
                className={a === "delete" ? "danger" : ""}
                data-menu-action={a}
                leading={<RowGlyph name={rowMenuGlyph(a, threadMenu.th)} />}
                title={rowMenuLabel(a, threadMenu.th)}
                onClick={() => {
                  const th = threadMenu.th;
                  setThreadMenu(null);
                  runRowMenuAction(a, th);
                }}
              />
            </Fragment>
          ))}
        </PopoverMenu>,
        document.body,
      )}
      {projectMenu &&
        (() => {
          const project = snapshot.projects.find((p) => p.id === projectMenu.projectId);
          if (!project) return null;
          return createPortal(
            <PopoverMenu
              ref={projectMenuRef}
              className="row-menu project-menu"
              role="menu"
              style={anchoredPopoverStyle(projectMenuPos, { zIndex: 1000 })}
              onMouseDown={(e) => e.stopPropagation()}
              onKeyDown={menuKeyDown}
            >
              {projectMenuItems.map((a) => (
                <Fragment key={a}>
                  {(a === "reveal" || a === "remove") && <PopoverDivider />}
                  <PopoverItem
                    destructive={a === "remove"}
                    role="menuitem"
                    className={a === "remove" ? "danger" : ""}
                    data-menu-action={a}
                    leading={<RowGlyph name={projectMenuGlyph(a, project.isShelved === true)} />}
                    title={projectMenuLabel(a, project.isShelved === true)}
                    onClick={() => {
                      const id = project.id;
                      setProjectMenu(null);
                      runProjectMenuAction(a, id);
                    }}
                  />
                </Fragment>
              ))}
            </PopoverMenu>,
            document.body,
          );
        })()}
      {cuePeek && (() => {
        const peekThread = snapshot.threads.find((thread) => thread.id === cuePeek.threadId);
        if (!peekThread) return null;
        const presentation = threadCuePresentation(
          peekThread,
          snapshot.threadCueStates?.[peekThread.id],
          t,
        );
        if (!presentation.hasSidebarPreview) return null;
        const card = (
          <div
            className="thread-cue-peek"
            style={{ left: cuePeek.left, top: cuePeek.top }}
            aria-hidden="true"
          >
            <ThreadCueCard
              title={chatTitle(peekThread, t)}
              presentation={presentation}
              interactive={false}
            />
          </div>
        );
        return typeof document !== "undefined" && document.body
          ? createPortal(card, document.body)
          : card;
      })()}
      {pendingThread &&
        pendingThreadDelete &&
        (() => {
          const pop = (
            <DeleteThreadPopover
              threadId={pendingThread.id}
              threadTitle={chatTitle(pendingThread, t)}
              hasWorktree={
                pendingThread.worktreeDir !== undefined &&
                ((pendingThread.parentThreadId === undefined && pendingThread.hydraHead === undefined) ||
                  pendingThread.hydraHead?.baseTree !== undefined)
              }
              anchor={pendingThreadDelete.anchor}
              getAnchorRect={getPendingThreadAnchorRect}
              scrollContainer={popoverScrollContainer(threadRowRefs.current.get(pendingThread.id) ?? null, threadListRef.current)}
              readOnly={snapshot.readOnly === true}
              onDelete={confirmThreadDelete}
              onCancel={cancelThreadDelete}
            />
          );
          return typeof document !== "undefined" && document.body
            ? createPortal(pop, document.body)
            : pop;
        })()}
      {pendingProject &&
        pendingProjectDelete &&
        (() => {
          const pop = (
            <RemoveProjectPopover
              projectId={pendingProject.id}
              projectName={pendingProject.name}
              threadCount={pendingProjectThreadCount}
              anchor={pendingProjectDelete.anchor}
              getAnchorRect={getPendingAnchorRect}
              scrollContainer={popoverScrollContainer(projectRowRefs.current.get(pendingProject.id) ?? null, threadListRef.current)}
              getTriggerEl={getPendingTriggerEl}
              readOnly={snapshot.readOnly === true}
              onRemove={confirmProjectDelete}
              onCancel={cancelProjectDelete}
            />
          );
          return typeof document !== "undefined" && document.body
            ? createPortal(pop, document.body)
            : pop;
        })()}
    </nav>
  );
}
