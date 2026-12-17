// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-17.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Ports v3.4.0 Tivano/App/Views/Chat/TimelineRows.swift (TurnFileCard)
// and the FileChangeSummary shape used by ThreadRuntime.parsedDiff.

import { useEffect, useRef, useState } from "react";
import type { CheckpointChangeSummary, CheckpointFileChange } from "../../shared/types";
import { api, callApi } from "../client";
import { useT } from "../locale";

function DiffStatLabel(props: { additions: number; deletions: number }): React.JSX.Element {
  return (
    <span className="diff-stat" aria-label={`+${props.additions} −${props.deletions}`}>
      <span className="tc-add">+{props.additions}</span>
      <span className="tc-del">−{props.deletions}</span>
    </span>
  );
}

export function turnFileTitle(count: number, t: (key: string, ...vars: string[]) => string): string {
  return count === 1 ? t("Edited 1 file") : t("Edited %d files", String(count));
}

export function turnFilesOverflowLabel(count: number, t: (key: string, ...vars: string[]) => string): string {
  return count === 13 ? t("and 1 more file") : t("and %d more files", String(count - 12));
}

function fileStat(file: CheckpointFileChange, t: (key: string, ...vars: string[]) => string): React.JSX.Element {
  if (file.binary) return <span className="turn-file-binary">{t("Binary")}</span>;
  return <DiffStatLabel additions={file.additions} deletions={file.deletions} />;
}

/** Frozen TurnFileCard: the finished turn's edited-file summary is a
 *  small pill, its file list opens in a popover, and round undo/review
 *  buttons follow the text instead of stretching to the column edge. */
export function TurnFileCard(props: {
  threadId: string;
  turnId: string;
  canUndo: boolean;
  onRevert?: (() => void) | undefined;
  onReview: () => void;
  /** Windows security adaptation while in-place checkpoint restore is
   *  disabled: the read-only restore analysis remains reachable inside
   *  the files popover, not as another pill button. */
  onPreview?: (() => void) | undefined;
}): React.JSX.Element | null {
  const t = useT();
  const [changes, setChanges] = useState<CheckpointChangeSummary | null>(null);
  const [filesOpen, setFilesOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [filesPos, setFilesPos] = useState<{ left: number; top: number } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const titleButtonRef = useRef<HTMLButtonElement>(null);
  const gen = useRef(0);

  useEffect(() => {
    let cancelled = false;
    ++gen.current;
    setChanges(null);
    setFilesOpen(false);
    setConfirmOpen(false);
    const refetch = () => {
      const g = ++gen.current;
      void callApi("checkpoints:turn-changes", { threadId: props.threadId, turnId: props.turnId })
        .then((r) => {
          if (cancelled || g !== gen.current) return;
          const summary = (r as CheckpointChangeSummary | null) ?? null;
          setChanges(summary && summary.files.length > 0 ? summary : null);
        })
        .catch(() => {
          if (!cancelled && g === gen.current) setChanges(null);
        });
    };
    refetch();
    const unsubscribe = api().onEvent((e) => {
      if (e.type === "checkpoints-changed" && e.threadId === props.threadId) refetch();
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [props.threadId, props.turnId]);

  useEffect(() => {
    if (!filesOpen && !confirmOpen) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setFilesOpen(false);
        setConfirmOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setFilesOpen(false);
        setConfirmOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [filesOpen, confirmOpen]);

  if (!changes || changes.files.length === 0) return null;
  const files = changes.files;
  const title = turnFileTitle(files.length, t);
  const openFiles = () => {
    if (!filesOpen) {
      const rect = titleButtonRef.current?.getBoundingClientRect();
      if (rect) {
        const width = 360;
        setFilesPos({
          left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
          top: rect.bottom + 6,
        });
      }
    }
    setFilesOpen((open) => !open);
  };

  return (
    <div className="turn-file-card" ref={rootRef} data-turn-id={props.turnId}>
      <button
        type="button"
        ref={titleButtonRef}
        className="turn-file-title"
        aria-expanded={filesOpen}
        title={t("Show the files this turn changed")}
        aria-label={t("Show the files this turn changed")}
        onClick={openFiles}
      >
        <span className="turn-file-edit-glyph" aria-hidden="true">✎</span>
        <span className="turn-file-label">{title}</span>
        <DiffStatLabel additions={changes.additions} deletions={changes.deletions} />
        <span className={`turn-file-chevron${filesOpen ? " open" : ""}`} aria-hidden="true">›</span>
      </button>
      <span className="turn-file-gap" aria-hidden="true" />
      {props.canUndo && props.onRevert && (
        <button
          type="button"
          className="turn-file-round"
          title={t("Revert from this turn")}
          aria-label={t("Revert from this turn")}
          onClick={() => {
            setFilesOpen(false);
            setConfirmOpen(true);
          }}
        >
          ↺
        </button>
      )}
      <button
        type="button"
        className="turn-file-round"
        title={t("Show this turn's changes")}
        aria-label={t("Show this turn's changes")}
        onClick={props.onReview}
      >
        ±
      </button>
      {filesOpen && filesPos && (
        <div
          className="turn-files-pop"
          role="dialog"
          aria-label={title}
          style={{ left: filesPos.left, top: filesPos.top }}
        >
          {files.slice(0, 12).map((file) => (
            <div className="turn-file-row" key={file.path}>
              <code className="turn-file-path" title={file.path}>{file.path}</code>
              <span className="turn-file-row-stats">{fileStat(file, t)}</span>
            </div>
          ))}
          {files.length > 12 && (
            <div className="turn-file-overflow">
              {turnFilesOverflowLabel(files.length, t)}
            </div>
          )}
          {props.onPreview && (
            <div className="turn-file-pop-footer">
              <button
                type="button"
                className="ckpt-preview-btn"
                onClick={() => {
                  setFilesOpen(false);
                  props.onPreview?.();
                }}
              >
                {t("Preview restore")}
              </button>
            </div>
          )}
        </div>
      )}
      {confirmOpen && (
        <div className="turn-revert-pop" role="alertdialog" aria-label={t("Revert from this turn")}>
          <div className="turn-revert-title">{t("Revert this turn and everything after it?")}</div>
          <div className="turn-revert-copy">
            {t("Files go back to how they were before this turn, and this turn and anything after it leave the conversation.")}
          </div>
          <div className="turn-revert-actions">
            <button type="button" className="chrome-button" onClick={() => setConfirmOpen(false)}>
              {t("Cancel")}
            </button>
            <button
              type="button"
              className="chrome-button primary"
              onClick={() => {
                setConfirmOpen(false);
                props.onRevert?.();
              }}
            >
              {t("Revert")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
