// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-03.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-41/P0-16 Toolbox (v3.4.0 Tivano/App/Views/Chat/UtilityChestPanel.swift):
// a top-bar button opening a fixed-size floating panel over the chat — it never resizes the
// timeline — that lists the documents, webpages, images and videos this
// chat produced. Rows open in the default app, reveal in the system file
// manager, or reference the file in the composer with @. Main resolves every
// row id; the renderer never names a path to open.
// P1-43: a Terminal tab hosts the thread's terminal sessions unless the
// terminal is docked at the bottom of the chat (TerminalPanel.swift).

import { useEffect, useMemo, useRef, useState } from "react";
import type { ChatThread } from "../../shared/types";
import { ARTIFACT_KINDS, type ArtifactKind, type ThreadArtifactItem } from "../../shared/threadArtifacts";
import { api, callApi, clientStore } from "../client";
import { useT } from "../locale";
import { translateError } from "../i18n";
import { anchoredPopoverStyle, useAnchoredPopover } from "../useAnchoredPopover";
import type { PlacementAction, TerminalPlacement, ToolboxTab } from "../terminalPlacement";
import { TerminalPanel } from "./TerminalPanel";
import { ThreadChangesEmbedded } from "./ThreadChangesTab";
import { ToolboxGit } from "./ToolboxGit";
import { BranchMenu } from "./BranchMenu";
import { OpenInItems } from "./OpenInMenu";
import { PopoverDivider, PopoverItem, PopoverMenu } from "./ChromeControls";

type T = (k: string, ...vars: string[]) => string;

export type ToolboxState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; items: ThreadArtifactItem[] };

const KIND_LABEL: Record<ArtifactKind, string> = {
  document: "Documents",
  webpage: "Webpages",
  image: "Images",
  video: "Videos",
};
const KIND_GLYPH: Record<ArtifactKind, string> = {
  document: "📄",
  webpage: "🌐",
  image: "🖼",
  video: "🎞",
};

/** Append `@path ` to a draft, separated from existing text by one space. */
export function appendMention(draft: string, mentionPath: string): string {
  const sep = draft === "" || /\s$/.test(draft) ? "" : " ";
  return `${draft}${sep}@${mentionPath} `;
}

function fmtSize(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

export function artifactSubtitle(t: T, item: ThreadArtifactItem): string {
  const parts = [item.displayPath];
  if (item.turnIndex !== undefined) parts.push(t("Turn %d", String(item.turnIndex + 1)));
  if (item.size !== undefined) parts.push(fmtSize(item.size));
  return parts.join(" · ");
}

export function ToolboxOutputs(props: {
  t: T;
  state: ToolboxState;
  filter: ArtifactKind | null;
  revealLabel: string;
  actionError?: string | undefined;
  onFilter(kind: ArtifactKind | null): void;
  readOnly?: boolean | undefined;
  onOpen(item: ThreadArtifactItem): void;
  onReveal(item: ThreadArtifactItem): void;
  onReference(item: ThreadArtifactItem): void;
}): React.JSX.Element {
  const { t, state, filter } = props;
  const items = state.kind === "ready" ? state.items : [];
  const shown = filter === null ? items : items.filter((i) => i.kind === filter);
  const count = (k: ArtifactKind | null) => (k === null ? items.length : items.filter((i) => i.kind === k).length);
  const pill = (k: ArtifactKind | null) => (
    <button
      key={k ?? "all"}
      type="button"
      className={`toolbox-filter${filter === k ? " on" : ""}`}
      aria-pressed={filter === k}
      onClick={() => props.onFilter(k)}
    >
      {t(k === null ? "All" : KIND_LABEL[k])}
      {count(k) > 0 && (
        <>
          {" "}
          <span className="toolbox-count">{count(k)}</span>
        </>
      )}
    </button>
  );
  return (
    <div className="toolbox-outputs">
      <div className="toolbox-filters" role="toolbar">
        {pill(null)}
        {ARTIFACT_KINDS.map(pill)}
      </div>
      {props.actionError && (
        <div className="toolbox-error" role="alert">
          {props.actionError}
        </div>
      )}
      {state.kind === "loading" && <div className="toolbox-empty">{t("Loading")}</div>}
      {state.kind === "error" && (
        <div className="toolbox-empty" role="alert">
          <strong>{t("Couldn't load outputs")}</strong>
          <span>{state.message}</span>
        </div>
      )}
      {state.kind === "ready" && shown.length === 0 && (
        <div className="toolbox-empty">
          <strong>{t("No outputs yet")}</strong>
          <span>{t("Documents, webpages, images and videos created in this chat appear here.")}</span>
        </div>
      )}
      {shown.length > 0 && (
        <ul className="toolbox-list">
          {shown.map((item) => (
            <li key={item.id} className="toolbox-row" data-kind={item.kind}>
              <button type="button" className="toolbox-open" title={item.displayPath} onClick={() => props.onOpen(item)}>
                <span className="toolbox-glyph" aria-hidden="true">
                  {KIND_GLYPH[item.kind]}
                </span>
                <span className="toolbox-text">
                  <span className="toolbox-name">{item.name}</span>
                  <span className="toolbox-sub">{artifactSubtitle(t, item)}</span>
                </span>
              </button>
              {item.mentionPath !== undefined && props.readOnly !== true && (
                <button
                  type="button"
                  className="head-action toolbox-action"
                  title={t("Reference in chat")}
                  aria-label={t("Reference in chat")}
                  onClick={() => props.onReference(item)}
                >
                  @
                </button>
              )}
              <button
                type="button"
                className="head-action toolbox-action"
                title={props.revealLabel}
                aria-label={props.revealLabel}
                onClick={() => props.onReveal(item)}
              >
                ↗
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The Terminal tab's stand-in while the terminal is docked at the bottom
 *  of the chat — one live terminal view at a time. */
export function ToolboxTerminalDocked(props: {
  t: T;
  onMoveToToolbox(): void;
  onHide(): void;
}): React.JSX.Element {
  const { t } = props;
  return (
    <div className="toolbox-empty toolbox-term-docked" role="status">
      <span className="toolbox-glyph" aria-hidden="true">
        ⌨
      </span>
      <span>{t("Terminal is docked at the bottom of this chat")}</span>
      <div className="toolbox-term-actions">
        <button type="button" className="term-btn primary" onClick={props.onMoveToToolbox}>
          {t("Move to toolbox")}
        </button>
        <button type="button" className="term-btn" onClick={props.onHide}>
          {t("Hide terminal")}
        </button>
      </div>
    </div>
  );
}

function ToolboxWorkspaceMenu(props: {
  threadId: string;
  hasDirectory: boolean;
  readOnly?: boolean | undefined;
  onOpenScripts?: (() => void) | undefined;
  onOpenWorktree?: (() => void) | undefined;
}): React.JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const { popRef: menuRef, position: menuPos } = useAnchoredPopover<HTMLDivElement>({
    open,
    targetKey: open ? props.threadId : null,
    anchorRef: buttonRef,
    estimatedSize: { width: 220, height: 260 },
    preferredSide: "bottom",
    align: "end",
    constrainSideHeight: true,
    gap: 4,
    layoutKey: `${props.threadId}:${props.hasDirectory}:${!!props.onOpenScripts}:${!!props.onOpenWorktree}`,
  });

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent): void => {
      const target = event.target as Node | null;
      if (!target) return;
      if (buttonRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, menuRef]);
  return (
    <div className="toolbox-actions">
      <button
        type="button"
        ref={buttonRef}
        className={`head-action toolbox-actions-btn${open ? " active" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t("Workspace actions")}
        title={t("Workspace actions")}
        disabled={props.readOnly === true}
        onClick={() => setOpen((value) => !value)}
      >
        ⋯
      </button>
      {open && (
        <PopoverMenu
          ref={menuRef}
          className="toolbox-actions-menu"
          role="menu"
          aria-label={t("Workspace actions")}
          style={anchoredPopoverStyle(menuPos)}
        >
          <PopoverItem
            role="menuitem"
            title={t("Forward to new thread")}
            leading={<span aria-hidden="true">↪</span>}
            onClick={() => {
              setOpen(false);
              void callApi("threads:forward", { threadId: props.threadId }).catch(() => {});
            }}
          />
          {props.onOpenWorktree && (
            <PopoverItem
              role="menuitem"
              title={t("Thread worktree")}
              leading={<span aria-hidden="true">◫</span>}
              onClick={() => {
                setOpen(false);
                props.onOpenWorktree?.();
              }}
            />
          )}
          <PopoverDivider />
          <OpenInItems
            threadId={props.threadId}
            hasDirectory={props.hasDirectory}
            open={open}
            onClose={() => setOpen(false)}
            itemProps={{ "data-openin-item": "true" }}
          />
          {props.onOpenScripts && (
            <>
              <PopoverDivider />
              <PopoverItem
                role="menuitem"
                title={"▶ " + t("Scripts")}
                onClick={() => {
                  setOpen(false);
                  props.onOpenScripts?.();
                }}
              />
            </>
          )}
        </PopoverMenu>
      )}
    </div>
  );
}

export function ToolboxPanel(props: {
  thread: ChatThread;
  /** Changes whenever the timeline grows or a turn settles. */
  refreshKey: string;
  readOnly?: boolean;
  /** P1-42: live Git context; main resolves the thread execution directory. */
  git?: { projectId: string; running: boolean; threadScoped: boolean } | undefined;
  placement: TerminalPlacement;
  onPlacement(action: PlacementAction): void;
  /** The branch/worktree control lives inside Changes · Git in the frozen
   *  UtilityChest rather than in the chat header. */
  branch?: {
    directory?: string | null | undefined;
    worktree: boolean;
    running: boolean;
    onWorktree?: (() => void) | undefined;
    onBranchesChanged?: (() => void) | undefined;
  } | undefined;
  hasDirectory?: boolean | undefined;
  onOpenScripts?: (() => void) | undefined;
  /** Frozen DiffInspector selection — absent means the whole thread. */
  changesFocusTurnId?: string | undefined;
  /** Frozen openGeneralChanges(): opening or selecting Changes without a
   *  turn-review request clears the focused per-turn selection. */
  onGeneralChanges?: (() => void) | undefined;
}): React.JSX.Element {
  const t = useT();
  const threadId = props.thread.id;
  const emptyChat =
    Array.isArray(props.thread.messages) &&
    props.thread.messages.length === 0 &&
    !props.thread.turn &&
    !props.thread.providerThread;
  const { placement, onPlacement } = props;
  const open = placement.toolboxOpen;
  const tab = placement.toolboxTab;
  const [state, setState] = useState<ToolboxState>({ kind: "loading" });
  const [filter, setFilter] = useState<ArtifactKind | null>(null);
  const [actionError, setActionError] = useState<string | undefined>();
  const [changeStats, setChangeStats] = useState<{ additions: number; deletions: number } | null>(null);
  const turnNumbers = useMemo(() => {
    // Frozen DiffInspector labels use the turn's index in the whole chat,
    // not its rank among only the turns that touched files.
    const ordered: string[] = [];
    const seen = new Set<string>();
    for (const message of props.thread.messages ?? []) {
      if (!message.turnId || seen.has(message.turnId)) continue;
      seen.add(message.turnId);
      ordered.push(message.turnId);
    }
    if (props.thread.turn?.id && !seen.has(props.thread.turn.id)) ordered.push(props.thread.turn.id);
    return Object.fromEntries(ordered.map((id, index) => [id, index + 1])) as Record<string, number>;
  }, [props.thread.messages, props.thread.turn?.id]);
  const rootRef = useRef<HTMLDivElement>(null);
  const gen = useRef(0);
  const statsGen = useRef(0);
  const tRef = useRef(t);
  const placeRef = useRef(onPlacement);

  useEffect(() => {
    tRef.current = t;
    placeRef.current = onPlacement;
  });

  useEffect(() => {
    placeRef.current({ type: "threadSwitched" });
    setFilter(null);
    setState({ kind: "loading" });
  }, [threadId]);

  const outputsShown = open && tab === "outputs";
  useEffect(() => {
    if (!outputsShown) return;
    const load = () => {
      const g = ++gen.current;
      callApi("artifacts:list", { threadId })
        .then((r) => {
          if (g === gen.current) setState({ kind: "ready", items: r as ThreadArtifactItem[] });
        })
        .catch((e: unknown) => {
          if (g === gen.current)
            setState({ kind: "error", message: translateError(tRef.current, e instanceof Error ? e.message : String(e)) });
        });
    };
    load();
    const detach = api().onEvent((e) => {
      if (e.type === "checkpoints-changed" && e.threadId === threadId) load();
    });
    return () => {
      gen.current += 1;
      detach();
    };
  }, [outputsShown, threadId, props.refreshKey]);

  // Frozen ChestTabButton: the Changes · Git segment itself carries the
  // whole-thread +/− capsule when changes exist.
  useEffect(() => {
    if (props.thread.worktreeDir !== undefined) {
      setChangeStats(null);
      return;
    }
    const loadStats = () => {
      const mine = ++statsGen.current;
      callApi("checkpoints:changes", { threadId })
        .then((r) => {
          if (mine !== statsGen.current) return;
          const summary = r as { files?: unknown[]; additions: number; deletions: number } | null;
          setChangeStats(summary && (summary.files?.length ?? 0) > 0 ? { additions: summary.additions, deletions: summary.deletions } : null);
        })
        .catch(() => {
          if (mine === statsGen.current) setChangeStats(null);
        });
    };
    loadStats();
    const detach = api().onEvent((e) => {
      if (e.type === "checkpoints-changed" && e.threadId === threadId) loadStats();
    });
    return () => {
      statsGen.current += 1;
      detach();
    };
  }, [threadId, props.refreshKey, props.thread.worktreeDir]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      // v3.4.0 isChestPinned: the transparent outside-click dismisser exists
      // only while the chest is unpinned.
      if (placement.toolboxPinned) return;
      const target = e.target as Element | null;
      if (rootRef.current && target && !rootRef.current.contains(target)) {
        // The Terminal capsule routes through toggleTerminal itself.
        if (target.closest?.("[data-terminal-toggle]")) return;
        placeRef.current({ type: "closeToolbox" });
      }
    };
    const onKey = (e: KeyboardEvent) => {
      // Escape inside the hosted terminal belongs to the shell.
      if (e.key !== "Escape" || (e.target as Element | null)?.closest?.(".term-body")) return;
      placeRef.current({ type: "closeToolbox" });
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, placement.toolboxPinned]);

  const act = (channel: "artifacts:open" | "artifacts:reveal", item: ThreadArtifactItem) => {
    setActionError(undefined);
    callApi(channel, { threadId, id: item.id }).catch((e: unknown) =>
      setActionError(translateError(t, e instanceof Error ? e.message : String(e))),
    );
  };
  const revealLabel = api().platform === "win32" ? t("Reveal in File Explorer") : t("Reveal in Finder");
  const tabButton = (id: ToolboxTab, label: string) => (
    <button
      type="button"
      role="tab"
      className={`toolbox-tab${tab === id ? " on" : ""}`}
      data-tab={id}
      aria-selected={tab === id}
      onClick={() => {
        if (id === "changes" && tab !== "changes") props.onGeneralChanges?.();
        onPlacement({ type: "selectTab", tab: id });
      }}
    >
      {t(label)}
      {id === "changes" && changeStats && (
        <span className="toolbox-tab-stats" aria-hidden="true">
          <span className="tc-add">+{changeStats.additions}</span>
          <span className="tc-del">−{changeStats.deletions}</span>
        </span>
      )}
    </button>
  );

  return (
    <div className="toolbox" ref={rootRef}>
      <button
        type="button"
        className={`head-action toolbox-btn${open ? " active" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t("Toolbox")}
        title={t("Toolbox")}
        onClick={() => {
          setActionError(undefined);
          if (!open && tab === "changes") props.onGeneralChanges?.();
          onPlacement({ type: "toggleToolbox" });
        }}
      >
        ▦
      </button>
      {open && (
        <div className="toolbox-pop" role="dialog" aria-label={t("Toolbox")}>
          <div className="toolbox-head">
            <div className="toolbox-tabs" role="tablist">
              {tabButton("outputs", "Outputs")}
              {tabButton("changes", "Changes · Git")}
              {tabButton("terminal", "Terminal")}
            </div>
            <div className="toolbox-head-actions">
              <ToolboxWorkspaceMenu
                  threadId={threadId}
                  hasDirectory={props.hasDirectory === true}
                  readOnly={props.readOnly === true}
                  {...(props.onOpenScripts ? { onOpenScripts: props.onOpenScripts } : {})}
                  {...(props.branch?.onWorktree ? { onOpenWorktree: props.branch.onWorktree } : {})}
                />
              <button
                type="button"
                className={`head-action toolbox-pin${placement.toolboxPinned ? " active" : ""}`}
                title={t(placement.toolboxPinned ? "Keep toolbox open" : "Close toolbox when clicking outside")}
                aria-label={t(placement.toolboxPinned ? "Keep toolbox open" : "Close toolbox when clicking outside")}
                aria-pressed={placement.toolboxPinned}
                onClick={() => onPlacement({ type: "toggleToolboxPin" })}
              >
                <svg viewBox="0 0 14 14" width="13" height="13" aria-hidden="true" focusable="false">
                  <path
                    d="M5.1 1.8h3.8l-.35 4.1 1.65 1.55v.9H7.55v3.35l-.55 1.1-.55-1.1V8.35H3.8v-.9L5.45 5.9z"
                    fill={placement.toolboxPinned ? "currentColor" : "none"}
                    stroke="currentColor"
                    strokeWidth="1.15"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
              <button
                type="button"
                className="head-action"
                title={t("Close toolbox")}
                aria-label={t("Close toolbox")}
                onClick={() => onPlacement({ type: "closeToolbox" })}
              >
                ×
              </button>
            </div>
          </div>
          {tab === "outputs" && (
            <ToolboxOutputs
              t={t}
              state={state}
              filter={filter}
              revealLabel={revealLabel}
              actionError={actionError}
              readOnly={props.readOnly === true}
              onFilter={setFilter}
              onOpen={(item) => act("artifacts:open", item)}
              onReveal={(item) => act("artifacts:reveal", item)}
              onReference={(item) => {
                if (item.mentionPath === undefined) return;
                clientStore.setDraft(threadId, appendMention(clientStore.draft(threadId), item.mentionPath));
              }}
            />
          )}
          {tab === "changes" && (
            <div className="toolbox-changes-view">
              <div className="toolbox-thread-changes">
                <ThreadChangesEmbedded
                  threadId={threadId}
                  unavailable={props.thread.worktreeDir !== undefined}
                  focusTurnId={props.changesFocusTurnId}
                  turnNumbers={turnNumbers}
                />
              </div>
              {props.git ? (
                <ToolboxGit
                  projectId={props.git.projectId}
                  threadId={threadId}
                  threadScoped={props.git.threadScoped}
                  readOnly={props.readOnly === true}
                  running={props.git.running}
                  refreshKey={props.refreshKey}
                  branchControls={props.branch ? (
                    <BranchMenu
                      threadId={threadId}
                      worktree={props.branch.worktree}
                      directory={props.branch.directory}
                      running={props.branch.running}
                      empty={emptyChat}
                      readOnly={props.readOnly === true}
                      {...(props.branch.onWorktree ? { onWorktree: props.branch.onWorktree } : {})}
                      {...(props.branch.onBranchesChanged ? { onChanged: props.branch.onBranchesChanged } : {})}
                    />
                  ) : undefined}
                />
              ) : (
                <div className="toolbox-git-note" role="status">
                  {t("Git is not available for this project")}
                </div>
              )}
            </div>
          )}
          {tab === "terminal" &&
            (placement.dock === "terminal" ? (
              <ToolboxTerminalDocked
                t={t}
                onMoveToToolbox={() => onPlacement({ type: "moveToToolbox" })}
                onHide={() => onPlacement({ type: "hideDocked" })}
              />
            ) : (
              <TerminalPanel
                thread={props.thread}
                readOnly={props.readOnly === true}
                height={0}
                embedded
                onHide={() => onPlacement({ type: "closeToolbox" })}
                onDockToBottom={() => onPlacement({ type: "dockToBottom" })}
              />
            ))}
        </div>
      )}
    </div>
  );
}
