// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-11-01.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F11 BranchMenu (v3.4.0 UtilityChestPanel.swift): the button wears the
// current branch (or "Detached"); the popover lists up to 25 local
// branches for switching, then New branch…, and — for worktree-bound
// threads only — Rename branch…. Naming and confirmations are inline
// (Electron has no window.prompt/alert). Switching a project folder and
// renaming a pushed branch ask first, matching the frozen confirms. All
// ops run in main against the thread's resolved execution directory —
// the renderer never names a path.
// P1-43/P0-16: the control lives in the Toolbox Changes · Git card and
// resets across thread and project switches without carrying one thread's
// branch rows, open menu or naming draft into another; worktree threads
// wear the worktree glyph and the menu reaches the thread worktree dialog.

import { useEffect, useRef, useState } from "react";
import type { BranchListResult, BranchOpResult, GitBranchRow, WorktreeResult } from "../../shared/types";
import { callApi } from "../client";
import { useT } from "../locale";
import { translateError } from "../i18n";
import { anchoredPopoverStyle, useAnchoredPopover } from "../useAnchoredPopover";
import {
  ChromeButton,
  ChromeTextInput,
  PopoverDivider,
  PopoverItem,
  PopoverMenu,
  PopoverNote,
  PopoverSectionHeader,
} from "./ChromeControls";

type Naming = "none" | "create" | "rename";

/** Frozen rejection messages, keyed by the service's reason codes. */
function rejectionText(t: (k: string) => string, reason: string): string {
  switch (reason) {
    case "branch-name-too-long":
      return t("Branch names can be up to %lld characters.").replace("%lld", "60");
    case "branch-name-chars":
      return t("Branch names can use letters, numbers and - _ . / only.");
    case "branch-name-invalid":
      return t("That is not a valid branch name.");
    case "branch-name-exists":
      return t("A branch with that name already exists.");
    case "branch-name-op-in-progress":
      return t("Finish or abort the merge, rebase or cherry-pick in progress, then rename the branch.");
    default:
      return reason;
  }
}

/** Honest compact label for a branch list that could not be read. */
export function branchUnavailableLabel(t: (k: string) => string, reason: string): string {
  if (reason === "branches-failed" || reason === "not-repository") return t("Not a Git repository");
  return t("Git is unavailable");
}

/** The header button's branch text: "…" until the first list lands. */
export function branchButtonLabel(
  t: (k: string) => string,
  s: { loaded: boolean; detached: boolean; current: string | undefined; unavailable?: string | null },
): string {
  if (!s.loaded) return "…";
  if (s.unavailable) return branchUnavailableLabel(t, s.unavailable);
  return s.detached ? t("Detached") : (s.current ?? "…");
}

export function BranchMenu(props: {
  threadId: string;
  /** worktree-bound thread → the frozen Rename row appears. */
  worktree: boolean;
  /** Resolved execution directory; project moves refresh the rows even when
   *  the thread id itself is unchanged. */
  directory?: string | null | undefined;
  /** A live turn freezes switch/create (frozen `!runtime.isRunning`). */
  running: boolean;
  /** Frozen `runtime.turns.isEmpty`: an empty project-folder chat may choose
   *  a new worktree instead of moving the shared checkout. */
  empty?: boolean;
  readOnly?: boolean;
  /** Opens the thread worktree dialog. */
  onWorktree?: () => void;
  /** Notifies surrounding chrome after a successful branch mutation. */
  onChanged?: () => void;
}): React.JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState<GitBranchRow[]>([]);
  const [detached, setDetached] = useState(false);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [naming, setNaming] = useState<Naming>("none");
  const [nameText, setNameText] = useState("");
  const [pushed, setPushed] = useState<{ name: string; upstream: string } | null>(null);
  const [pendingSwitch, setPendingSwitch] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const { popRef: menuRef, position: menuPos } = useAnchoredPopover<HTMLDivElement>({
    open,
    targetKey: open ? `${props.threadId}:${props.directory ?? ""}` : null,
    anchorRef: buttonRef,
    estimatedSize: { width: 240, height: 320 },
    preferredSide: "bottom",
    align: "end",
    constrainSideHeight: true,
    gap: 4,
    layoutKey: `${rows.length}:${loaded}:${unavailable ?? ""}:${naming}:${pushed?.name ?? ""}:${pendingSwitch ?? ""}:${note ?? ""}`,
  });
  const threadRef = useRef(props.threadId);
  threadRef.current = props.threadId;

  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent): void => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const key = (e: KeyboardEvent): void => {
      if (e.key === "Escape") setOpen(false);
    };
    const blur = (): void => setOpen(false);
    window.addEventListener("mousedown", down);
    window.addEventListener("keydown", key);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("mousedown", down);
      window.removeEventListener("keydown", key);
      window.removeEventListener("blur", blur);
    };
  }, [open]);

  // Branch rows are fetched on mount (the button wears the current name)
  // and again on each open — like the frozen live git refresh.
  const refresh = (): void => {
    const threadId = props.threadId;
    callApi("git:branches", { threadId })
      .then((r) => {
        if (threadRef.current !== threadId) return;
        const res = r as BranchListResult;
        if (res.kind === "ready") {
          setRows(res.branches);
          setDetached(res.detached);
          setUnavailable(null);
        } else {
          setRows([]);
          setDetached(false);
          setUnavailable(res.reason);
        }
        setLoaded(true);
      })
      .catch(() => {
        if (threadRef.current !== threadId) return;
        setRows([]);
        setDetached(false);
        setUnavailable("ipc-failed");
        setLoaded(true);
      });
  };
  useEffect(() => {
    setOpen(false);
    setNaming("none");
    setPushed(null);
    setPendingSwitch(null);
    setNote(null);
    setRows([]);
    setDetached(false);
    setUnavailable(null);
    setLoaded(false);
    refresh();
  }, [props.threadId, props.worktree, props.directory]);
  useEffect(() => {
    if (open) refresh();
  }, [open]);

  const current = rows.find((b) => b.isCurrent)?.name;
  const label = branchButtonLabel(t, { loaded, detached, current, unavailable });

  const fail = (title: string, res: BranchOpResult): void => {
    if (res.kind === "rejected") {
      // Frozen: an empty/unchanged name closes quietly, no alert.
      setNote(res.reason === "" ? null : rejectionText(t, res.reason));
    } else if (res.kind === "unavailable") {
      setNote(`${title}: ${translateError(t, res.reason)}`);
    }
  };

  const doSwitch = (name: string, confirmedProjectSwitch: boolean): void => {
    setNote(null);
    const threadId = props.threadId;
    callApi("git:switch-branch", { threadId, name, confirmedProjectSwitch })
      .then((r) => {
        if (threadRef.current !== threadId) return;
        const res = r as BranchOpResult;
        if (res.kind === "ok") {
          setOpen(false);
          setPendingSwitch(null);
          refresh();
          props.onChanged?.();
        } else fail(t("Could not switch branch"), res);
      })
      .catch((e) => {
        if (threadRef.current !== threadId) return;
        setNote(`${t("Could not switch branch")}: ${translateError(t, e instanceof Error ? e.message : String(e))}`);
      });
  };

  const doCreate = (): void => {
    setNote(null);
    const threadId = props.threadId;
    callApi("git:create-branch", { threadId, name: nameText, confirmedProjectSwitch: !props.worktree })
      .then((r) => {
        if (threadRef.current !== threadId) return;
        const res = r as BranchOpResult;
        if (res.kind === "ok") {
          setOpen(false);
          setNaming("none");
          refresh();
          props.onChanged?.();
        } else fail(t("Could not create branch"), res);
      })
      .catch((e) => {
        if (threadRef.current !== threadId) return;
        setNote(`${t("Could not create branch")}: ${translateError(t, e instanceof Error ? e.message : String(e))}`);
      });
  };

  const doCreateWorktree = (): void => {
    setNote(null);
    const threadId = props.threadId;
    const normalized = nameText.trim().replace(/\s+/g, "-");
    const branch = normalized === "" ? undefined : normalized;
    callApi("threads:create-worktree", { threadId, branch })
      .then((r) => {
        if (threadRef.current !== threadId) return;
        const res = r as WorktreeResult;
        if (res.kind === "created") {
          setOpen(false);
          setNaming("none");
          refresh();
          props.onChanged?.();
        } else {
          const reason = res.kind === "unavailable" ? res.reason : "worktree-unavailable";
          const detail = reason === "branch-exists"
            ? rejectionText(t, "branch-name-exists")
            : reason.startsWith("branch-name-")
              ? rejectionText(t, reason)
              : translateError(t, reason);
          setNote(`${t("Could not create a worktree")}: ${detail}`);
        }
      })
      .catch((e) => {
        if (threadRef.current !== threadId) return;
        setNote(`${t("Could not create a worktree")}: ${translateError(t, e instanceof Error ? e.message : String(e))}`);
      });
  };

  const doRename = (confirmedPushed: boolean, name: string): void => {
    setNote(null);
    const threadId = props.threadId;
    callApi("git:rename-branch", { threadId, name, confirmedPushed })
      .then((r) => {
        if (threadRef.current !== threadId) return;
        const res = r as BranchOpResult;
        if (res.kind === "ok") {
          setOpen(false);
          setNaming("none");
          setPushed(null);
          refresh();
          props.onChanged?.();
        } else if (res.kind === "pushed") {
          setPushed({ name: res.name, upstream: res.upstream });
        } else fail(t("Could not rename branch"), res);
      })
      .catch((e) => {
        if (threadRef.current !== threadId) return;
        setNote(`${t("Could not rename branch")}: ${translateError(t, e instanceof Error ? e.message : String(e))}`);
      });
  };

  const projectCreate = naming === "create" && !props.worktree;

  return (
    <div className="openin branch-menu" ref={rootRef}>
      <button
        ref={buttonRef}
        className="openin-btn branch-btn"
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        title={t("Branch")}
        aria-label={t("Branch")}
        data-worktree={props.worktree ? "true" : undefined}
        disabled={props.readOnly === true}
        onClick={() => {
          setNote(null);
          setNaming("none");
          setPushed(null);
          setPendingSwitch(null);
          setOpen((o) => !o);
        }}
      >
        {props.worktree ? "◫" : "⎇"} {label} ▾
      </button>
      {open && (
        <PopoverMenu
          ref={menuRef}
          className="openin-menu branch-menu-pop"
          role="menu"
          aria-label={t("Branch")}
          style={anchoredPopoverStyle(menuPos)}
        >
          <PopoverSectionHeader className="openin-section" title={t("Switch branch")} />
          {!loaded && <PopoverItem role="menuitem" disabled title="…" />}
          {loaded && unavailable !== null && (
            <PopoverItem role="menuitem" disabled title={branchUnavailableLabel(t, unavailable)} />
          )}
          {rows.slice(0, 25).map((b) => (
            <PopoverItem
              key={b.name}
              role="menuitem"
              className="branch-row"
              checked={b.isCurrent}
              title={<span className="branch-name">{b.name}</span>}
              tooltip={props.running ? t("Wait for the reply to finish") : b.isCurrent ? t("Current branch") : undefined}
              disabled={b.isCurrent || props.running}
              onClick={() => {
                if (props.worktree) doSwitch(b.name, false);
                else {
                  setNaming("none");
                  setPushed(null);
                  setNote(null);
                  setPendingSwitch(b.name);
                }
              }}
            />
          ))}
          <PopoverDivider />
          {naming === "none" && pushed === null && pendingSwitch === null && (
            <>
              <PopoverItem
                role="menuitem"
                disabled={props.running || unavailable !== null}
                title={t("New branch…")}
                tooltip={
                  props.running
                    ? t("Wait for the reply to finish")
                    : unavailable !== null
                      ? branchUnavailableLabel(t, unavailable)
                      : undefined
                }
                onClick={() => {
                  setNameText("");
                  setNaming("create");
                }}
              />
              {props.worktree && current !== undefined && (
                <PopoverItem
                  role="menuitem"
                  title={t("Rename branch…")}
                  onClick={() => {
                    setNameText(current);
                    setNaming("rename");
                  }}
                />
              )}
              {props.worktree && (
                <PopoverItem
                  role="menuitem"
                  title={t("Show in File Explorer")}
                  onClick={() => {
                    setOpen(false);
                    void callApi("folder:reveal", { threadId: props.threadId }).catch(() => {});
                  }}
                />
              )}
              {props.onWorktree && (
                <PopoverItem
                  role="menuitem"
                  className="branch-worktree"
                  title={props.worktree ? "◫ " + t("Thread worktree") : t("Thread worktree")}
                  onClick={() => {
                    setOpen(false);
                    props.onWorktree?.();
                  }}
                />
              )}
            </>
          )}
          {naming !== "none" && pushed === null && pendingSwitch === null && (
            <div className="branch-naming">
              <PopoverSectionHeader
                className="openin-section"
                title={naming === "create" ? t("New branch") : t("Rename branch")}
              />
              {projectCreate && (
                <div className="branch-pushed-detail">
                  {t(
                    "This chat works in the project folder itself. Creating a branch here moves the folder to it; a worktree keeps the folder where it is.",
                  )}
                </div>
              )}
              <ChromeTextInput
                className="branch-input"
                type="text"
                autoFocus
                value={nameText}
                placeholder={t("Branch name")}
                aria-label={t("Branch name")}
                onChange={(e) => setNameText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") naming === "create" ? doCreate() : doRename(false, nameText);
                }}
              />
              <div className="branch-naming-actions">
                {projectCreate && props.empty === true && (
                  <ChromeButton role="menuitem" onClick={doCreateWorktree}>
                    {t("New worktree")}
                  </ChromeButton>
                )}
                <ChromeButton
                  role="menuitem"
                  prominent
                  className="primary"
                  onClick={() => (naming === "create" ? doCreate() : doRename(false, nameText))}
                >
                  {naming === "create" ? (projectCreate ? t("Create here") : t("Create")) : t("Rename")}
                </ChromeButton>
                <ChromeButton role="menuitem" onClick={() => setNaming("none")}>
                  {t("Cancel")}
                </ChromeButton>
              </div>
            </div>
          )}
          {pendingSwitch !== null && (
            <div className="branch-naming branch-project-switch">
              <PopoverSectionHeader className="openin-section" title={t("Switch the project folder?")} />
              <div className="branch-pushed-detail">
                {t(
                  "This chat works in the project folder itself. Switching it moves the folder to another branch, and new chats and worktrees will start from that branch. To work on another branch without moving the folder, create a worktree instead.",
                )}
              </div>
              <div className="branch-naming-actions">
                <ChromeButton
                  role="menuitem"
                  prominent
                  className="primary"
                  onClick={() => doSwitch(pendingSwitch, true)}
                >
                  {t("Switch")}
                </ChromeButton>
                <ChromeButton role="menuitem" onClick={() => setPendingSwitch(null)}>
                  {t("Cancel")}
                </ChromeButton>
              </div>
            </div>
          )}
          {pushed !== null && (
            <div className="branch-naming">
              <PopoverSectionHeader className="openin-section" title={t("Rename a pushed branch?")} />
              <div className="branch-pushed-detail">
                {t(
                  "This branch is pushed as %@. Only the local name changes: the remote branch and any pull request keep the old name, and pushing may need its upstream set again.",
                ).replace("%@", pushed.upstream)}
              </div>
              <div className="branch-naming-actions">
                <ChromeButton
                  role="menuitem"
                  prominent
                  className="primary"
                  onClick={() => doRename(true, pushed.name)}
                >
                  {t("Rename")}
                </ChromeButton>
                <ChromeButton role="menuitem" onClick={() => setPushed(null)}>
                  {t("Cancel")}
                </ChromeButton>
              </div>
            </div>
          )}
          {note && <PopoverNote className="openin-note" role="alert">{note}</PopoverNote>}
        </PopoverMenu>
      )}
    </div>
  );
}
