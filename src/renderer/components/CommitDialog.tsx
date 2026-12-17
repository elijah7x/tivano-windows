// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-03.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F13 commit sheet (frozen CommitSheet): shows `status --short`, edits a
// commit message, can draft one through the configured text engine, and
// commits `add -A` + `commit -F` with an optional `push -u origin HEAD`.
// Generation is an explicit IPC the engine refuses when text generation
// is off or no adapter supports it — the draft is only ever a draft.

import { useEffect, useMemo, useRef, useState } from "react";
import type {
  GitCommitMessageResult,
  GitCommitResult,
  GitSnapshot,
  GitWorkingChanges,
} from "../../shared/types";
import { callApi } from "../client";
import { useT } from "../locale";
import {
  ChromeCheckbox,
} from "./ChromeControls";

export function CommitDialog(props: {
  projectId: string;
  threadId?: string | undefined;
  /** P1-42: embed the same commit flow inside the Toolbox without a modal veil. */
  inline?: boolean;
  snap: GitSnapshot | null;
  onClose: () => void;
  /** Refresh the panel snapshot after a mutation (frozen git.refresh). */
  onCommitted: () => void;
}): React.JSX.Element {
  const t = useT();
  const scopePayload = useMemo(
    () => ({
      projectId: props.projectId,
      ...(props.threadId !== undefined ? { threadId: props.threadId } : {}),
    }),
    [props.projectId, props.threadId],
  );
  const [summary, setSummary] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [message, setMessageState] = useState("");
  const messageRef = useRef("");
  const generationSeq = useRef(0);
  const [generating, setGenerating] = useState(false);
  const [genCapable, setGenCapable] = useState(true);
  const [pushAfter, setPushAfter] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dead = useRef(false);
  const setMessage = (value: string): void => {
    messageRef.current = value;
    setMessageState(value);
  };

  const branch =
    props.snap?.kind === "ready" && props.snap.branch && !props.snap.branch.detached
      ? (props.snap.branch.name ?? undefined)
      : undefined;

  const generate = (automatic: boolean): void => {
    const request = ++generationSeq.current;
    setGenerating(true);
    callApi("git:commit-message", scopePayload)
      .then((r) => {
        if (dead.current || request !== generationSeq.current) return;
        const res = r as GitCommitMessageResult;
        if (res.kind === "ok") {
          if (!automatic || messageRef.current.trim() === "") setMessage(res.message);
        } else if (res.reason === "no-engine" || res.reason === "text-generation-off")
          setGenCapable(false);
        else setError(res.reason);
      })
      .catch((e) => {
        if (!dead.current && request === generationSeq.current) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!dead.current && request === generationSeq.current) setGenerating(false);
      });
  };

  // Frozen .task: load the working changes, then auto-draft when the
  // message is still empty — the engine's own gate decides whether a
  // provider can actually be asked.
  useEffect(() => {
    dead.current = false;
    callApi("git:working-changes", scopePayload)
      .then((r) => {
        if (dead.current) return;
        const res = r as GitWorkingChanges;
        if (res.kind === "ok") {
          setSummary(res.summary);
          generate(true);
        } else setLoadError(res.reason);
      })
      .catch((e) => {
        if (!dead.current) setLoadError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      dead.current = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.projectId, scopePayload]);

  const commit = (): void => {
    setCommitting(true);
    setError(null);
    callApi("git:commit", {
      ...scopePayload,
      message: message.trim(),
      pushAfter: pushAfter && !!branch,
    })
      .then((r) => {
        if (dead.current) return;
        const res = r as GitCommitResult;
        if (res.kind === "unavailable") {
          // Frozen stays open on failure — the error is surfaced, not hidden.
          setError(res.reason);
          return;
        }
        props.onCommitted();
        if (res.pushError) {
          // Committed but push failed — report the push part honestly and
          // keep the sheet open like the frozen AppAlert does.
          setError(`${t("Push failed")}: ${res.pushError}`);
        } else props.onClose();
      })
      .catch((e) => {
        if (!dead.current) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!dead.current) setCommitting(false);
      });
  };

  return (
    <div
      className={props.inline ? "toolbox-commit-inline" : "modal-veil"}
      role="presentation"
      onClick={(e) => !props.inline && e.target === e.currentTarget && props.onClose()}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        if (props.inline) e.stopPropagation();
        props.onClose();
      }}
    >
      <div
        className={props.inline ? "toolbox-commit-box" : "modal commit-dialog"}
        role={props.inline ? undefined : "dialog"}
        aria-modal={props.inline ? undefined : true}
        aria-label={t("Commit changes")}
      >
        <h2>{t("Commit changes")}</h2>
        {summary === null && !loadError && (
          <p className="ckpt-note dots">{t("Loading")}</p>
        )}
        {loadError && (
          <p className="ckpt-note error" role="alert">
            {loadError}
          </p>
        )}
        {summary !== null && (
          <pre className="commit-summary" aria-label={t("Changes")}>
            {summary || t("No changes to commit")}
          </pre>
        )}
        <div className="commit-editor">
          <textarea
            className="wt-input commit-message"
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder={generating ? t("Writing a message…") : t("Commit message")}
            disabled={committing}
            aria-label={t("Commit message")}
            spellCheck={false}
          />
        </div>
        {error && (
          <p className="ckpt-note error" role="alert">
            {error}
          </p>
        )}
        <div className="commit-actions">
          <button
            className="commit-generate"
            disabled={generating || committing || !genCapable}
            title={
              genCapable
                ? t("Write a commit message from these changes")
                : t("Turn on text generation in Settings > Source control")
            }
            onClick={() => generate(false)}
          >
            {generating ? <span className="dots" aria-hidden="true" /> : "✦ "}
            {t("Write for me")}
          </button>
          <label className="commit-push" title={t("Push after committing")}>
            <ChromeCheckbox
              type="checkbox"
              checked={pushAfter}
              disabled={!branch || committing}
              onChange={(e) => setPushAfter(e.target.checked)}
            />
            {t("Push after committing")}
          </label>
          <span className="grow" />
          <button onClick={props.onClose} disabled={committing}>
            {t("Cancel")}
          </button>
          <button
            className="primary"
            disabled={!message.trim() || committing || summary === null}
            title={
              !message.trim()
                ? t("Enter a commit message")
                : summary === null
                  ? t("Wait for the changes summary")
                  : undefined
            }
            onClick={commit}
          >
            {committing ? t("Committing") : t("Commit")}
          </button>
        </div>
      </div>
    </div>
  );
}
