// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-03.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Ports v3.4.0 Tivano/App/Views/Composer/ThreadChangesTab.swift and
// Tivano/App/Views/Diff/DiffInspector.swift. Whole-thread
// changes capsule & popover: sits in the lean top bar as +/− numbers and opens the
// changes panel right below them on click or Cmd/Ctrl+D, instead of over
// the composer. The embedded mode reuses the same live checkpoint list inside
// the fixed Toolbox Changes · Git tab.

import { useEffect, useRef, useState } from "react";
import type { CheckpointDiffView, CheckpointRecordView } from "../../shared/types";
import { api } from "../client";
import { useT } from "../locale";

type Summary = {
  files: {
    path: string;
    additions: number;
    deletions: number;
    binary: boolean;
    reason?: string;
  }[];
  additions: number;
  deletions: number;
};

type DiffState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; view: CheckpointDiffView };

type SummaryState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; summary: Summary | null };

function splitFilePath(path: string): { directory: string; name: string } {
  const normalized = path.replace(/\\/g, "/");
  const slash = normalized.lastIndexOf("/");
  if (slash < 0) return { directory: "", name: normalized };
  return { directory: normalized.slice(0, slash + 1), name: normalized.slice(slash + 1) };
}

function changeKind(file: Summary["files"][number]): "added" | "deleted" | "modified" {
  if (!file.binary && file.deletions === 0 && file.additions > 0) return "added";
  if (!file.binary && file.additions === 0 && file.deletions > 0) return "deleted";
  return "modified";
}

/** Render the unified patch with frozen DiffLinesView-style old/new line
 *  number gutters. File metadata lines are not content rows. */
function DiffLines(props: { patch: string }): React.JSX.Element {
  let oldLine = 0;
  let newLine = 0;
  const rows: React.JSX.Element[] = [];
  const lines = props.patch.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (
      line.startsWith("diff --git") ||
      line.startsWith("index ") ||
      line.startsWith("---") ||
      line.startsWith("+++") ||
      line === ""
    ) continue;
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      rows.push(
        <div key={i} className="tc-diff-row hn">
          <span className="tc-diff-num" />
          <span className="tc-diff-num" />
          <span className="tc-diff-marker" />
          <span className="tc-diff-text">{line}</span>
        </div>,
      );
      continue;
    }
    const addition = line.startsWith("+");
    const deletion = line.startsWith("-");
    const oldShown = addition ? "" : String(oldLine);
    const newShown = deletion ? "" : String(newLine);
    rows.push(
      <div key={i} className={`tc-diff-row ${addition ? "pl" : deletion ? "mi" : "ctx"}`}>
        <span className="tc-diff-num">{oldShown}</span>
        <span className="tc-diff-num">{newShown}</span>
        <span className="tc-diff-marker">{addition ? "+" : deletion ? "−" : ""}</span>
        <span className="tc-diff-text">{line.slice(1) || " "}</span>
      </div>,
    );
    if (addition) newLine += 1;
    else if (deletion) oldLine += 1;
    else {
      oldLine += 1;
      newLine += 1;
    }
  }
  return <pre className="git-patch ckpt-diff">{rows}</pre>;
}

export function ThreadChangesTab(props: {
  threadId: string;
  toggleSeq?: number | undefined;
  embedded?: boolean | undefined;
  /** P1-42: checkpoint capture is intentionally absent for worktree chats. */
  unavailable?: boolean | undefined;
  /** Frozen showDiff(turn:): when set, this inspector reads exactly one
   *  turn's checkpoint pair instead of the whole-thread range. */
  focusTurnId?: string | undefined;
  /** One-based numbers in the thread's full turn order. Checkpoint rows only
   *  exist for changed turns, so numbering them directly would close the gaps
   *  that the frozen Turn %lld labels preserve. */
  turnNumbers?: Readonly<Record<string, number>> | undefined;
}): React.JSX.Element | null {
  const t = useT();
  const [summaryState, setSummaryState] = useState<SummaryState>({ kind: "loading" });
  const [open, setOpen] = useState(false);
  const [diffs, setDiffs] = useState<Record<string, DiffState>>({});
  const [records, setRecords] = useState<CheckpointRecordView[]>([]);
  const [selectedTurnId, setSelectedTurnId] = useState<string | undefined>(props.focusTurnId);
  const [turnMenuOpen, setTurnMenuOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const gen = useRef(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const lastToggleSeq = useRef(props.toggleSeq ?? 0);
  const initializedSelection = useRef<string | null>(null);
  const { threadId } = props;
  const focusTurnId = props.focusTurnId;
  const unavailable = props.unavailable === true;

  useEffect(() => {
    // Frozen openGeneralChanges(): clearing the external focus returns the
    // inspector to the whole-thread range; a new turn focus selects it.
    setSelectedTurnId(focusTurnId);
  }, [focusTurnId]);
  const effectiveTurnId = selectedTurnId;

  useEffect(() => {
    setSummaryState({ kind: "loading" });
    setOpen(false);
    setDiffs({});
    setTurnMenuOpen(false);
    setMoreOpen(false);
    const g = ++gen.current;
    if (unavailable) return;
    const refetch = () => {
      const mine = g;
      api().invoke(
        effectiveTurnId ? "checkpoints:turn-changes" : "checkpoints:changes",
        effectiveTurnId ? { threadId, turnId: effectiveTurnId } : { threadId },
      )
        .then((r) => {
          if (mine === gen.current) setSummaryState({ kind: "ready", summary: (r as Summary | null) ?? null });
        })
        .catch((e) => {
          if (mine === gen.current)
            setSummaryState({ kind: "error", message: e instanceof Error ? e.message : String(e) });
        });
      api().invoke("checkpoints:list", { threadId })
        .then((r) => {
          if (mine === gen.current) setRecords((r as CheckpointRecordView[]) ?? []);
        })
        .catch(() => {
          if (mine === gen.current) setRecords([]);
        });
    };
    refetch();
    return api().onEvent((e) => {
      if (e.type === "checkpoints-changed" && e.threadId === threadId) refetch();
    });
  }, [threadId, effectiveTurnId, unavailable]);

  useEffect(() => {
    const seq = props.toggleSeq ?? 0;
    if (seq !== lastToggleSeq.current) {
      lastToggleSeq.current = seq;
      setOpen((o) => !o);
    }
  }, [props.toggleSeq]);

  // Outside-click and Escape close the popover, same as the other chat popovers.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  useEffect(() => {
    if (!turnMenuOpen && !moreOpen) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setTurnMenuOpen(false);
        setMoreOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setTurnMenuOpen(false);
        setMoreOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [turnMenuOpen, moreOpen]);

  const summary = summaryState.kind === "ready" ? summaryState.summary : null;
  const hasFiles = !!summary && summary.files.length > 0;

  // Frozen DiffInspector.load(): cards arrive expanded by default; once a
  // large selection has more than six files only the first card starts open.
  useEffect(() => {
    if (!props.embedded || summaryState.kind !== "ready" || !summary || summary.files.length === 0) return;
    const key = `${threadId}:${effectiveTurnId ?? "all"}`;
    if (initializedSelection.current === key) return;
    initializedSelection.current = key;
    const initiallyOpen = summary.files.length <= 6 ? summary.files : summary.files.slice(0, 1);
    for (const file of initiallyOpen) loadDiff(file.path);
  }, [props.embedded, summaryState, summary, threadId, effectiveTurnId]);

  if (!props.embedded && !hasFiles && !open) return null;

  function loadDiff(path: string): void {
    const g = gen.current;
    setDiffs((d) => ({ ...d, [path]: { kind: "loading" } }));
    api().invoke(
      effectiveTurnId ? "checkpoints:diff" : "checkpoints:changes-diff",
      effectiveTurnId ? { threadId, turnId: effectiveTurnId, path } : { threadId, path },
    )
      .then((r) => {
        if (g !== gen.current) return;
        setDiffs((d) => ({ ...d, [path]: { kind: "ready", view: r as CheckpointDiffView } }));
      })
      .catch((e) => {
        if (g !== gen.current) return;
        setDiffs((d) => ({
          ...d,
          [path]: { kind: "error", message: e instanceof Error ? e.message : String(e) },
        }));
      });
  }

  const toggleDiff = (path: string): void => {
    if (diffs[path]) {
      setDiffs((d) => {
        const n = { ...d };
        delete n[path];
        return n;
      });
      return;
    }
    loadDiff(path);
  };

  const diffBody = (d: DiffState): React.JSX.Element => {
    if (d.kind === "loading") return <p className="ckpt-note">{t("Loading diff…")}</p>;
    if (d.kind === "error")
      return (
        <p className="ckpt-note error" role="alert">
          {t("Diff unavailable")}: {d.message}
        </p>
      );
    const v = d.view;
    if (v.kind === "unavailable")
      return (
        <p className="ckpt-note" role="status">
          {t("Diff unavailable")}: {v.reason}
        </p>
      );
    if (v.kind === "empty")
      return <p className="ckpt-note">{t("No recorded change for this file.")}</p>;
    if (v.kind === "binary")
      return <p className="ckpt-note">{t("Binary file — no text diff")}</p>;
    if (v.kind === "oversized")
      return <p className="ckpt-note">{t("Diff is too large to display")}</p>;
    if (v.kind !== "text") return <></>;
    return <DiffLines patch={v.patch} />;
  };

  const fileCountLabel = summary
    ? summary.files.length === 1
      ? t("1 file")
      : t("%@ files", String(summary.files.length))
    : null;
  const buttonAria = summary
    ? summary.files.length === 1
      ? t(
          "1 file changed, %@ lines added, %@ lines removed",
          String(summary.additions),
          String(summary.deletions),
        )
      : t(
          "%@ files changed, %@ lines added, %@ lines removed",
          String(summary.files.length),
          String(summary.additions),
          String(summary.deletions),
        )
    : t("Show this thread's changes");

  const changedTurns = records
    .filter((record) => record.touchedPaths.length > 0)
    .sort((a, b) => a.createdAt - b.createdAt)
    .filter((record, index, all) => all.findIndex((x) => x.turnId === record.turnId) === index);
  const checkpointTurnNumber = new Map(changedTurns.map((record, index) => [record.turnId, index + 1]));
  const turnNumberFor = (turnId: string): number =>
    props.turnNumbers?.[turnId] ?? checkpointTurnNumber.get(turnId) ?? 1;
  const chooseTurn = (turnId: string | undefined): void => {
    setTurnMenuOpen(false);
    setDiffs({});
    setSelectedTurnId(turnId);
  };
  const expandAll = (): void => {
    setMoreOpen(false);
    for (const file of summary?.files ?? []) {
      if (!diffs[file.path]) loadDiff(file.path);
    }
  };
  const collapseAll = (): void => {
    setMoreOpen(false);
    setDiffs({});
  };

  if (props.embedded) {
    const selectedTurnNumber = effectiveTurnId ? turnNumberFor(effectiveTurnId) : undefined;
    const selectionLabel = selectedTurnNumber ? t("Turn %d", String(selectedTurnNumber)) : t("All changes");
    const embeddedControls = !unavailable && (
      <div className="tc-inspector-head">
        <span className="tc-turn-picker-label">
          <button
            type="button"
            className="tc-turn-picker"
            aria-label={t("Choose which changes to show")}
            title={t("Choose which changes to show")}
            aria-haspopup="menu"
            aria-expanded={turnMenuOpen}
            onClick={() => {
              setMoreOpen(false);
              setTurnMenuOpen((value) => !value);
            }}
          >
            {selectionLabel} <span aria-hidden="true">⌄</span>
          </button>
          {turnMenuOpen && (
            <span className="tc-more-menu tc-turn-menu" role="menu" aria-label={t("Choose which changes to show")}>
              <button type="button" role="menuitemradio" aria-checked={effectiveTurnId === undefined} onClick={() => chooseTurn(undefined)}>
                {effectiveTurnId === undefined ? "✓ " : ""}{t("All changes")}
              </button>
              {changedTurns.map((record) => {
                const label = t("Turn %d", String(turnNumberFor(record.turnId)));
                return (
                  <button
                    key={record.turnId}
                    type="button"
                    role="menuitemradio"
                    aria-checked={effectiveTurnId === record.turnId}
                    onClick={() => chooseTurn(record.turnId)}
                  >
                    {effectiveTurnId === record.turnId ? "✓ " : ""}{label}
                  </button>
                );
              })}
            </span>
          )}
        </span>
        <span className="tc-head-spacer" />
        {hasFiles && summary && (
          <span className="tc-pop-meta">
            <span className="tc-count">{fileCountLabel}</span>
            <span className="tc-add">+{summary.additions}</span>
            <span className="tc-del">−{summary.deletions}</span>
          </span>
        )}
        <span className="tc-more">
          <button
            type="button"
            className="icon-btn tc-more-btn"
            aria-label={t("More")}
            title={t("More")}
            aria-expanded={moreOpen}
            onClick={() => {
              setTurnMenuOpen(false);
              setMoreOpen((value) => !value);
            }}
          >
            ⋯
          </button>
          {moreOpen && (
            <span className="tc-more-menu" role="menu">
              <button type="button" role="menuitem" onClick={expandAll}>
                {t("Expand all")}
              </button>
              <button type="button" role="menuitem" onClick={collapseAll}>
                {t("Collapse all")}
              </button>
            </span>
          )}
        </span>
      </div>
    );
    return (
      <div className="thread-changes-embedded" ref={rootRef}>
        {embeddedControls}
        {unavailable ? (
          <div className="tc-empty" role="status">
            <div className="tc-empty-title">{t("Checkpoint changes are not captured for worktree chats")}</div>
            <div className="tc-empty-detail">
              {t("Turns execute there instead of the project directory. Checkpoints are skipped while a worktree is bound.")}
            </div>
          </div>
        ) : summaryState.kind === "loading" ? (
          <div className="tc-empty" role="status">
            <div className="tc-empty-title">{t("Loading")}</div>
          </div>
        ) : summaryState.kind === "error" ? (
          <div className="tc-empty" role="alert">
            <div className="tc-empty-title">{t("Couldn't load changes")}</div>
            <div className="tc-empty-detail">{summaryState.message}</div>
          </div>
        ) : !hasFiles || !summary ? (
          <div className="tc-empty">
            <div className="tc-empty-title">{t("No changes yet")}</div>
            <div className="tc-empty-detail">
              {t("Files the agent changes appear here after each turn.")}
            </div>
          </div>
        ) : (
          <ul className="tc-files tc-file-cards">
            {summary.files.map((f) => {
              const parts = splitFilePath(f.path);
              const kind = changeKind(f);
              return (
                <li key={f.path} className="tc-file tc-file-card">
                  <button
                    type="button"
                    className="tc-file-row"
                    data-testid="thread-change-file-row"
                    title={f.path}
                    aria-expanded={!!diffs[f.path]}
                    onClick={() => toggleDiff(f.path)}
                  >
                    <span className={`tc-chevron${diffs[f.path] ? " open" : ""}`} aria-hidden="true">›</span>
                    <span className={`tc-status-dot ${kind}`} aria-hidden="true" />
                    <span className="tc-file-path-label">
                      <span className="tc-file-dir">{parts.directory}</span>
                      <strong className="tc-file-name">{parts.name}</strong>
                    </span>
                    {f.reason ? (
                      <span className="tc-bin">
                        {t("diff n/a")}: {f.reason}
                      </span>
                    ) : f.binary ? (
                      <span className="tc-bin">{t("binary")}</span>
                    ) : (
                      <>
                        <span className="tc-add">+{f.additions}</span>
                        <span className="tc-del">−{f.deletions}</span>
                      </>
                    )}
                  </button>
                  {diffs[f.path] && <div className="ckpt-diff-wrap">{diffBody(diffs[f.path]!)}</div>}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    );
  }

  return (
    <div className={`thread-changes in-topbar${open ? " popover-open" : ""}`} ref={rootRef}>
      {hasFiles && summary && (
        <button
          type="button"
          className={`thread-changes-tab${open ? " active" : ""}`}
          aria-expanded={open}
          aria-label={buttonAria}
          title={t("Show this thread's changes")}
          onClick={() => setOpen((o) => !o)}
        >
          <span className="tc-add">+{summary.additions}</span>
          <span className="tc-del">−{summary.deletions}</span>
        </button>
      )}
      {open && (
        <div
          className="thread-changes-pop"
          data-anchor="topbar"
          role="dialog"
          aria-label={t("Thread changes")}
        >
          <div className="tc-pop-head">
            <span className="tc-pop-title">{t("Changes in this thread")}</span>
            {hasFiles && summary && (
              <span className="tc-pop-meta">
                <span className="tc-count">{fileCountLabel}</span>
                <span className="tc-add">+{summary.additions}</span>
                <span className="tc-del">−{summary.deletions}</span>
              </span>
            )}
            <button
              type="button"
              className="icon-btn tc-pop-close"
              aria-label={t("Hide changes")}
              title={t("Hide changes")}
              onClick={() => setOpen(false)}
            >
              ×
            </button>
          </div>
          {summaryState.kind === "loading" ? (
            <div className="tc-empty" role="status">
              <div className="tc-empty-title">{t("Loading")}</div>
            </div>
          ) : summaryState.kind === "error" ? (
            <div className="tc-empty" role="alert">
              <div className="tc-empty-title">{t("Couldn't load changes")}</div>
              <div className="tc-empty-detail">{summaryState.message}</div>
            </div>
          ) : !hasFiles || !summary ? (
            <div className="tc-empty">
              <div className="tc-empty-title">{t("No changes yet")}</div>
              <div className="tc-empty-detail">
                {t("Files the agent changes appear here after each turn.")}
              </div>
            </div>
          ) : (
            <ul className="tc-files">
              {summary.files.map((f) => (
                <li key={f.path} className="tc-file">
                  <button
                    type="button"
                    className="tc-file-row"
                    data-testid="thread-change-file-row"
                    aria-expanded={!!diffs[f.path]}
                    onClick={() => toggleDiff(f.path)}
                  >
                    <code className="ckpt-path">{f.path}</code>
                    {f.reason ? (
                      <span className="tc-bin">
                        {t("diff n/a")}: {f.reason}
                      </span>
                    ) : f.binary ? (
                      <span className="tc-bin">{t("binary")}</span>
                    ) : (
                      <>
                        <span className="tc-add">+{f.additions}</span>
                        <span className="tc-del">−{f.deletions}</span>
                      </>
                    )}
                  </button>
                  {diffs[f.path] && <div className="ckpt-diff-wrap">{diffBody(diffs[f.path]!)}</div>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

/** Toolbox-embedded checkpoint list (the Changes half of Changes · Git). */
export function ThreadChangesEmbedded(props: {
  threadId: string;
  unavailable?: boolean | undefined;
  focusTurnId?: string | undefined;
  turnNumbers?: Readonly<Record<string, number>> | undefined;
}): React.JSX.Element | null {
  return (
    <ThreadChangesTab
      threadId={props.threadId}
      embedded
      unavailable={props.unavailable === true}
      focusTurnId={props.focusTurnId}
      turnNumbers={props.turnNumbers}
    />
  );
}
