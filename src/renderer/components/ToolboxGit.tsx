// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-03.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-42/P0-16 inline Git actions for the Toolbox Changes tab, ported from
// v3.4.0 Tivano/App/Views/Chat/UtilityChestPanel.swift. Every mutation is an
// explicit click; unavailable states are named instead of hidden. The forge
// CLI runs in main and Tivano never reads credentials.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { GitPullRequestResult, GitPushResult, GitSnapshot } from "../../shared/types";
import { api, callApi } from "../client";
import { useT } from "../locale";
import { CommitDialog } from "./CommitDialog";

type T = (k: string, ...vars: string[]) => string;
type Action = { enabled: true } | { enabled: false; reason: string };
export interface ToolboxGitGate { blocked?: string; commit: Action; push: Action; pullRequest: Action }

/** The inline request action is intentionally tied to origin because the
 *  explicit Push action pushes `-u origin HEAD`; another upstream must not be
 *  silently reinterpreted as the request target. */
export function isOriginUpstream(upstream: string | undefined): boolean {
  return /^(?:refs\/remotes\/)?origin\//.test(upstream ?? "");
}

const offAll = (reason: string): ToolboxGitGate => ({
  blocked: reason,
  commit: { enabled: false, reason },
  push: { enabled: false, reason },
  pullRequest: { enabled: false, reason },
});

/** Pure action gate, exported for synthetic coverage. Reasons are catalog keys. */
export function toolboxGitGate(
  snap: GitSnapshot | null,
  opts: { readOnly?: boolean; running?: boolean },
): ToolboxGitGate {
  if (!snap) return offAll("Loading");
  if (snap.kind !== "ready") return offAll(toolboxGitUnavailableLabel(snap));
  if (opts.readOnly) return offAll("This window is read-only");
  if (opts.running) return offAll("Wait for the reply to finish");
  const b = snap.branch;
  const branch = b && !b.detached && !b.unborn ? b.name : undefined;
  const branchReason = b?.unborn ? "Commit the initial commit first" : "Switch to a branch first";
  const commit: Action = snap.entries.length ? { enabled: true } : { enabled: false, reason: "No changes to commit" };
  let push: Action;
  if (!branch) push = { enabled: false, reason: branchReason };
  else if (!snap.remoteUrl) push = { enabled: false, reason: "Add an origin remote first" };
  else if (b?.upstream && (b.ahead ?? 0) === 0) push = { enabled: false, reason: "Nothing to push" };
  else push = { enabled: true };
  // This focused slice creates a request for the branch as it exists on the
  // remote. It never silently pushes first: unpushed state is an explicit
  // disabled reason and the separate Push action remains the user's choice.
  let pullRequest: Action;
  if (!branch) pullRequest = { enabled: false, reason: branchReason };
  else if (!snap.remoteUrl) pullRequest = { enabled: false, reason: "Add an origin remote first" };
  else if (!b?.upstream) pullRequest = { enabled: false, reason: "Push this branch first" };
  else if (!isOriginUpstream(b.upstream)) pullRequest = { enabled: false, reason: "Track the origin remote first" };
  else if ((b.ahead ?? 0) > 0) pullRequest = { enabled: false, reason: "Push your commits first" };
  else pullRequest = { enabled: true };
  return { commit, push, pullRequest };
}

const reasonTitle = (t: T, a: Action): string | undefined => (a.enabled ? undefined : t(a.reason));

/** Honest unavailable state. The terminal "not a repository" kind is more
 *  precise than the generic project-level fallback and already has frozen
 *  localized wording. */
export function toolboxGitUnavailableLabel(snap: GitSnapshot): string {
  if (snap.kind === "not-repository") return "Not a Git repository";
  if (snap.reason === "no-git") return "Git executable not found";
  return "Git is not available for this project";
}

export function toolboxGitStateKey(snap: GitSnapshot | null): string {
  if (!snap) return "loading";
  if (snap.kind === "not-repository") return "not-repository";
  if (snap.reason === "no-git") return "no-git";
  return snap.kind;
}

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function ToolboxGit(props: {
  projectId: string;
  threadId: string;
  /** True when the thread executes in an isolated worktree/copy rather than
   *  sharing the project checkout's Git scope. */
  threadScoped: boolean;
  readOnly?: boolean;
  running?: boolean;
  refreshKey?: string | number | undefined;
  branchControls?: React.ReactNode | undefined;
}): React.JSX.Element {
  const t = useT();
  const { projectId, threadId } = props;
  const scopePayload = useMemo(() => ({ projectId, threadId }), [projectId, threadId]);
  const [snap, setSnap] = useState<GitSnapshot | null>(null);
  const [busy, setBusy] = useState<"push" | "pr" | null>(null);
  const [commitOpen, setCommitOpen] = useState(false);
  const [note, setNote] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const gen = useRef(0);
  const refreshSeq = useRef(0);
  const lastRefreshKey = useRef(props.refreshKey);
  const unavailable = useCallback((): GitSnapshot => ({
    projectId, threadId, snapshotId: "", capturedAt: 0, kind: "unavailable", entries: [], limitations: [], reason: "request-failed",
  }), [projectId, threadId]);
  const refresh = useCallback((): void => {
    const g = gen.current;
    const request = ++refreshSeq.current;
    void callApi("git:refresh", scopePayload)
      .then((r) => { if (g === gen.current && request === refreshSeq.current) setSnap(r as GitSnapshot); })
      .catch(() => { if (g === gen.current && request === refreshSeq.current) setSnap(unavailable()); });
  }, [scopePayload, unavailable]);

  useEffect(() => {
    const g = ++gen.current;
    refreshSeq.current += 1;
    setSnap(null); setBusy(null); setCommitOpen(false); setNote(null);
    const detach = api().onEvent((e) => {
      if (
        e.type === "git-snapshot" &&
        e.snapshot.projectId === projectId &&
        e.snapshot.threadId === (props.threadScoped ? threadId : undefined) &&
        g === gen.current
      ) {
        // Events are ordered ahead of any already-pending refresh response.
        // Invalidate that response so stale IPC cannot overwrite this newer
        // snapshot; the response for the refresh that produced this event is
        // redundant because the event carries the same snapshot.
        refreshSeq.current += 1;
        setSnap(e.snapshot);
      }
    });
    refresh();
    return () => { detach(); gen.current++; refreshSeq.current += 1; };
  }, [projectId, threadId, props.threadScoped, refresh]);
  useEffect(() => {
    if (lastRefreshKey.current === props.refreshKey) return;
    lastRefreshKey.current = props.refreshKey;
    refresh();
  }, [props.refreshKey, refresh]);

  const finishAction = (g: number): void => {
    if (g !== gen.current) return;
    refresh();
    setBusy(null);
  };
  const runPush = (): void => {
    const g = gen.current;
    setBusy("push"); setNote(null);
    void callApi("git:push", scopePayload)
      .then((r) => {
        if (g !== gen.current) return;
        const res = r as GitPushResult;
        setNote(res.kind === "pushed" ? { kind: "ok", text: t("Pushed") } : { kind: "err", text: `${t("Push failed")}: ${res.reason}` });
      })
      .catch((e) => { if (g === gen.current) setNote({ kind: "err", text: `${t("Push failed")}: ${errorText(e)}` }); })
      .finally(() => finishAction(g));
  };
  const createPullRequest = (): void => {
    const g = gen.current;
    setBusy("pr"); setNote(null);
    void (async () => {
      try {
        const res = (await callApi("git:create-pull-request", scopePayload)) as GitPullRequestResult;
        if (g !== gen.current) return;
        if (res.kind !== "created") {
          setNote({ kind: "err", text: `${t("Couldn't create the pull request")}: ${res.reason}` });
          return;
        }
        if (res.url) {
          try {
            await callApi("links:open-external", { url: res.url });
          } catch (e) {
            if (g === gen.current)
              setNote({ kind: "err", text: `${t("Couldn't open the pull request page")}: ${errorText(e)}` });
            return;
          }
          if (g === gen.current) setNote({ kind: "ok", text: t("Opened the pull request page") });
        } else if (g === gen.current) setNote({ kind: "ok", text: t("Pull request created") });
      } catch (e) {
        if (g === gen.current) setNote({ kind: "err", text: `${t("Couldn't create the pull request")}: ${errorText(e)}` });
      } finally {
        finishAction(g);
      }
    })();
  };

  const gate = toolboxGitGate(snap, { readOnly: props.readOnly === true, running: props.running === true });
  const ready = snap?.kind === "ready" ? snap : null;
  const remoteUrl = ready?.remoteUrl;
  const ahead = ready?.branch?.ahead ?? 0;
  const branch = ready?.branch && !ready.branch.detached ? ready.branch.name : undefined;
  const status = !snap ? t("Loading")
    : snap.kind !== "ready" ? t(toolboxGitUnavailableLabel(snap))
    : snap.entries.length === 0 ? t("Clean working tree")
    : snap.entries.length === 1 ? t("1 changed file") : t("%d changed files", String(snap.entries.length));
  const actionButton = (
    key: "commit" | "push" | "pullRequest",
    label: string,
    busyLabel: string | null,
    onClick: () => void,
  ) => {
    const busyDisabled = busy !== null;
    const commitOpenDisabled = key !== "commit" && commitOpen;
    const interactionTitle = busyDisabled
      ? t("Wait for the current Git action to finish")
      : commitOpenDisabled
        ? t("Finish or cancel the commit first")
        : undefined;
    return (
      <button
        type="button"
        className="toolbox-git-btn"
        data-action={key}
        disabled={!gate[key].enabled || busyDisabled || commitOpenDisabled}
        title={reasonTitle(t, gate[key]) ?? interactionTitle}
        onClick={onClick}
      >
        {busyLabel ?? label}
      </button>
    );
  };

  return (
    <section className="toolbox-git" aria-label={t("Git actions")}>
      {props.branchControls && <div className="toolbox-git-branch-controls">{props.branchControls}</div>}
      <div className="toolbox-git-row toolbox-git-action-row">
        <span className="toolbox-git-state" data-git-state={toolboxGitStateKey(snap)} title={branch ?? undefined}>{status}</span>
        <span className="tc-head-spacer" />
        {actionButton("commit", t("Commit…"), null, () => { setNote(null); setCommitOpen((v) => !v); })}
        {actionButton("push", ahead > 0 ? `${t("Push")} ↑${ahead}` : t("Push"), busy === "push" ? `${t("Pushing")}…` : null, runPush)}
        {actionButton("pullRequest", t("Create PR"), busy === "pr" ? `${t("Create PR")}…` : null, createPullRequest)}
        {remoteUrl?.startsWith("http") && (
          <button
            type="button"
            className="toolbox-git-btn toolbox-git-repo"
            title={t("Open repository")}
            aria-label={t("Open repository")}
            onClick={() => void callApi("links:open-external", { url: remoteUrl }).catch(() => {})}
          >
            ↗
          </button>
        )}
      </div>
      {gate.blocked && gate.blocked !== "Loading" && t(gate.blocked) !== status && (
        <p className="toolbox-git-note" role="status">{t(gate.blocked)}</p>
      )}
      {note && (
        <p className={`toolbox-git-note ${note.kind}`} role={note.kind === "err" ? "alert" : "status"}>{note.text}</p>
      )}
      {commitOpen && (
        <CommitDialog inline projectId={projectId} threadId={threadId} snap={snap} onClose={() => setCommitOpen(false)} onCommitted={refresh} />
      )}
    </section>
  );
}
