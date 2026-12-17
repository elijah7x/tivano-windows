// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-03.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F13 git actions menu (frozen GitActionsMenu): Commit… / Push / Create
// pull request / Open repository, gated on the LIVE snapshot — never on
// assumptions. Pull-request creation uses the same explicit forge CLI IPC as
// the Toolbox action.

import { useEffect, useMemo, useRef, useState } from "react";
import type { GitPullRequestResult, GitPushResult, GitSnapshot } from "../../shared/types";
import { callApi } from "../client";
import { useT } from "../locale";
import { CommitDialog } from "./CommitDialog";
import { toolboxGitGate } from "./ToolboxGit";
import { anchoredPopoverStyle, useAnchoredPopover } from "../useAnchoredPopover";
import { PopoverItem, PopoverMenu, PopoverNote } from "./ChromeControls";

export function GitActionsMenu(props: {
  projectId: string;
  threadId?: string;
  snap: GitSnapshot | null;
  readOnly?: boolean;
  /** Refresh the panel snapshot after a mutation (frozen git.refresh). */
  onChanged: () => void;
}): React.JSX.Element {
  const t = useT();
  const scopePayload = useMemo(
    () => ({
      projectId: props.projectId,
      ...(props.threadId !== undefined ? { threadId: props.threadId } : {}),
    }),
    [props.projectId, props.threadId],
  );
  const [open, setOpen] = useState(false);
  const [sheet, setSheet] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  // Outside click / Escape dismiss the menu — same convention as dialogs.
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

  const ready = props.snap?.kind === "ready";
  const changed = ready ? (props.snap?.entries.length ?? 0) : 0;
  const branch =
    ready && props.snap?.branch && !props.snap.branch.detached
      ? (props.snap.branch.name ?? undefined)
      : undefined;
  // Frozen `Open repository` only appears when remoteURL parses as a URL —
  // the external-open channel only accepts http(s), so ssh-style remotes
  // hide the item the same way frozen hides unparseable ones.
  const remoteUrl = ready ? props.snap?.remoteUrl : undefined;
  const remoteHttp = remoteUrl && /^https?:\/\//i.test(remoteUrl) ? remoteUrl : null;
  const pullRequestGate = props.snap
    ? toolboxGitGate(props.snap, { readOnly: props.readOnly === true }).pullRequest
    : { enabled: false as const, reason: "Git is not available for this project" };
  const { popRef: menuRef, position: menuPos } = useAnchoredPopover<HTMLDivElement>({
    open,
    targetKey: open ? props.projectId : null,
    anchorRef: buttonRef,
    estimatedSize: { width: 230, height: 190 },
    preferredSide: "bottom",
    align: "end",
    constrainSideHeight: true,
    gap: 4,
    layoutKey: `${changed}:${branch ?? ""}:${remoteHttp ?? ""}:${busy}:${note?.text ?? ""}`,
  });

  const push = (): void => {
    setBusy(true);
    setNote(null);
    callApi("git:push", scopePayload)
      .then((r) => {
        const res = r as GitPushResult;
        if (res.kind === "pushed") {
          setNote({ kind: "ok", text: t("Pushed") });
          props.onChanged();
        } else setNote({ kind: "err", text: `${t("Push failed")}: ${res.reason}` });
      })
      .catch((e) =>
        setNote({
          kind: "err",
          text: `${t("Push failed")}: ${e instanceof Error ? e.message : String(e)}`,
        }),
      )
      .finally(() => setBusy(false));
  };

  const createPullRequest = (): void => {
    setBusy(true);
    setNote(null);
    void (async () => {
      try {
        const res = (await callApi("git:create-pull-request", scopePayload)) as GitPullRequestResult;
        if (res.kind !== "created") {
          setNote({ kind: "err", text: `${t("Couldn't create the pull request")}: ${res.reason}` });
          return;
        }
        props.onChanged();
        if (res.url) {
          try {
            await callApi("links:open-external", { url: res.url });
            setOpen(false);
          } catch (e) {
            setNote({
              kind: "err",
              text: `${t("Couldn't open the pull request page")}: ${e instanceof Error ? e.message : String(e)}`,
            });
          }
        } else setNote({ kind: "ok", text: t("Pull request created") });
      } catch (e) {
        setNote({
          kind: "err",
          text: `${t("Couldn't create the pull request")}: ${e instanceof Error ? e.message : String(e)}`,
        });
      } finally {
        setBusy(false);
      }
    })();
  };

  return (
    <div className="git-actions" ref={rootRef}>
      <button
        ref={buttonRef}
        className="git-menu-btn"
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        title={
          changed === 0
            ? t("Commit, push and open pull requests")
            : t("%d changed files", String(changed))
        }
        disabled={props.readOnly === true || !ready}
        onClick={() => {
          setNote(null);
          setOpen((o) => !o);
        }}
      >
        ⎇ ▾
      </button>
      {open && (
        <PopoverMenu
          ref={menuRef}
          className="git-menu"
          role="menu"
          style={anchoredPopoverStyle(menuPos)}
        >
          <PopoverItem
            role="menuitem"
            disabled={changed === 0}
            title={t("Commit…")}
            onClick={() => {
              setOpen(false);
              setSheet(true);
            }}
          />
          <PopoverItem role="menuitem" disabled={!branch || busy} title={busy ? `${t("Pushing")}…` : t("Push")} onClick={push} />
          <PopoverItem
            role="menuitem"
            disabled={!pullRequestGate.enabled || busy}
            title={busy ? `${t("Create pull request")}…` : t("Create pull request")}
            tooltip={pullRequestGate.enabled ? undefined : t(pullRequestGate.reason)}
            onClick={createPullRequest}
          />
          {remoteHttp && (
            <PopoverItem
              role="menuitem"
              title={t("Open repository")}
              onClick={() => {
                setOpen(false);
                void callApi("links:open-external", { url: remoteHttp }).catch(() => {});
              }}
            />
          )}
          {note && (
            <p className={`git-menu-note ${note.kind}`} role={note.kind === "err" ? "alert" : "status"}>
              {note.text}
            </p>
          )}
        </PopoverMenu>
      )}
      {sheet && (
        <CommitDialog
          projectId={props.projectId}
          threadId={props.threadId}
          snap={props.snap}
          onClose={() => setSheet(false)}
          onCommitted={props.onChanged}
        />
      )}
    </div>
  );
}
