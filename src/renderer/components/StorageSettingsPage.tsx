// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-21.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-30 Settings › Storage. Ported from Tivano for macOS v3.4.0
// (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/App/Views/Settings/StorageSettingsSections.swift
//   Tivano/App/Views/Settings/StorageArchivedChats.swift
//   Tivano/App/AppModel+Storage.swift
//   Tivano/App/WorktreeReviewPrompt.swift
// SwiftUI disclosure rows, popovers and confirmation dialogs translate to
// the Windows chrome kit's DOM rows, anchored-style panels and two-tap
// destructive controls. Measurements and every destructive filesystem
// decision remain main-owned behind storage:* IPC.

import { Fragment, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { ChatThread, Project, Settings } from "../../shared/types";
import {
  formatStorageBytes,
  normalizeStoragePath,
  storagePathInside,
  type RuntimeStorageUsage,
  type StorageUsage,
  type StorageWorktreeUsage,
} from "../../shared/storage";
import { api, tryCall } from "../client";
import {
  archiveSearchNavigationRevision,
  consumePendingOpenAllArchived,
  peekPendingOpenAllArchived,
  subscribeArchiveSearchNavigation,
} from "../archivedSearchNavigation";
import { useT } from "../locale";
import {
  ArchiveSection,
  archiveDateTime,
  archiveMetadataMatches,
  archiveThreadTitle,
  useArchiveBodySearch,
} from "./ArchiveSection";
import {
  ChromeButton,
  ChromeCard,
  ChromeRow,
  ChromeRowDivider,
  ChromeSection,
  ChromeSwitch,
  ChromeTextInput,
} from "./ChromeControls";

type Translate = (key: string, ...params: string[]) => string;

function usesWorktree(thread: ChatThread, worktreePath: string): boolean {
  const target = normalizeStoragePath(worktreePath);
  return [thread.worktreeDir, thread.hydraHead?.targetCheckout].some((value) => {
    if (!value) return false;
    const candidate = normalizeStoragePath(value);
    return candidate === target || candidate.startsWith(target + "\\");
  });
}

function projectUsesWorktree(project: Project, worktreePath: string): boolean {
  if (!project.directory) return false;
  const candidate = normalizeStoragePath(project.directory);
  const target = normalizeStoragePath(worktreePath);
  return candidate === target || candidate.startsWith(target + "\\");
}

interface WorktreeRowModel {
  worktree: StorageWorktreeUsage;
  users: ChatThread[];
  detail: string;
  canRemove: boolean;
  reason?: string | undefined;
  idle: boolean;
}

function worktreeRows(
  worktrees: readonly StorageWorktreeUsage[],
  threads: readonly ChatThread[],
  projects: readonly Project[],
  t: Translate,
): WorktreeRowModel[] {
  return worktrees.map((worktree) => {
    const users = threads.filter((thread) => usesWorktree(thread, worktree.path));
    const usedByProject = projects.some((project) => projectUsesWorktree(project, worktree.path));
    const idle = users.every((thread) => thread.isArchived === true) && !usedByProject;
    const canRemove = users.length === 0 && !usedByProject &&
      (worktree.isRegistered ? worktree.changedFiles === 0 : true);
    const preferred = users.find((thread) => !thread.parentThreadId && !thread.hydraHead) ?? users[0];
    const parts: string[] = [];
    if (preferred) {
      parts.push(
        preferred.isArchived
          ? t("Used by archived chat “%@”", archiveThreadTitle(preferred, t))
          : t("Used by chat “%@”", archiveThreadTitle(preferred, t)),
      );
    } else {
      parts.push(t(worktree.isRegistered ? "Not used by any chat" : "Leftover folder, not a worktree"));
    }
    parts.push(
      worktree.buildFilesSize > 0
        ? t("%@ (%@ build files)", formatStorageBytes(worktree.size), formatStorageBytes(worktree.buildFilesSize))
        : formatStorageBytes(worktree.size),
    );
    if ((worktree.changedFiles ?? 0) > 0) {
      parts.push(t("%lld uncommitted changes", String(worktree.changedFiles ?? 0)));
    }
    if (worktree.branch) parts.push(worktree.branch);
    let reason: string | undefined;
    if (!canRemove) {
      if (users.length > 0) {
        reason = t("A chat still uses it, archived ones included. Deleting that chat lets you remove its worktree.");
      } else if ((worktree.changedFiles ?? 0) > 0) {
        reason = t("It has uncommitted changes. Commit or discard them first.");
      } else {
        reason = t("It is in use by a project.");
      }
    }
    return { worktree, users, detail: parts.join(" · "), canRemove, reason, idle };
  });
}

function ArchiveRow(props: {
  thread: ChatThread;
  projectsById: ReadonlyMap<string, string>;
  snippet?: string | undefined;
  confirmDelete: boolean;
  onDeleted?: (() => void) | undefined;
}): React.JSX.Element {
  const t = useT();
  const [armed, setArmed] = useState(false);
  const thread = props.thread;
  const title = archiveThreadTitle(thread, t);
  const projectName = thread.projectId ? props.projectsById.get(thread.projectId) : undefined;
  const detail = `${projectName ?? t("No project")} · ${archiveDateTime(thread.updatedAt)}`;
  return (
    <ChromeRow
      className="archive-row storage-archive-row"
      title={<span className="archive-row-title" title={title}>{title}</span>}
      detail={
        <>
          <span>{detail}</span>
          {props.snippet && <span className="storage-snippet">{props.snippet}</span>}
        </>
      }
      control={armed ? (
        <ChromeButton
          destructive
          className="icon-btn danger-arm"
          autoFocus
          onBlur={() => setArmed(false)}
          onClick={() => {
            setArmed(false);
            tryCall("threads:delete", { id: thread.id });
            props.onDeleted?.();
          }}
        >
          {t("Delete")}?
        </ChromeButton>
      ) : (
        <span className="row-actions">
          <ChromeButton
            iconOnly
            className="icon-btn"
            title={t("Restore thread")}
            aria-label={`${t("Restore thread")}: ${title}`}
            onClick={() => tryCall("threads:unarchive", { id: thread.id })}
          >
            ↺
          </ChromeButton>
          <ChromeButton
            iconOnly
            className="icon-btn"
            title={t("Delete thread")}
            aria-label={`${t("Delete thread")}: ${title}`}
            onClick={() => {
              if (props.confirmDelete) setArmed(true);
              else {
                tryCall("threads:delete", { id: thread.id });
                props.onDeleted?.();
              }
            }}
          >
            ×
          </ChromeButton>
        </span>
      )}
    />
  );
}

function FindChatSection(props: {
  threads: ChatThread[];
  projects: Project[];
  settings: Settings;
  onShowAll: () => void;
}): React.JSX.Element {
  const t = useT();
  const [query, setQuery] = useState("");
  const archived = useMemo(
    () => props.threads
      .filter((thread) => thread.isArchived === true)
      .sort((a, b) => b.updatedAt - a.updatedAt),
    [props.threads],
  );
  const projectsById = useMemo(
    () => new Map(props.projects.map((project) => [project.id, project.name])),
    [props.projects],
  );
  const trimmed = query.trim();
  const { result, isReady } = useArchiveBodySearch(archived, query, 180, 12);
  const selection = useMemo(() => {
    if (!trimmed) {
      return { shown: archived.slice(0, 5), totalCount: archived.length };
    }
    const seen = new Set<string>();
    const matches: ChatThread[] = [];
    for (const thread of archived) {
      if (archiveMetadataMatches(thread, trimmed, t) && !seen.has(thread.id)) {
        seen.add(thread.id);
        matches.push(thread);
      }
    }
    if (isReady) {
      const byId = new Map(archived.map((thread) => [thread.id, thread]));
      for (const id of result.orderedIDs) {
        const thread = byId.get(id);
        if (thread && !seen.has(id)) {
          seen.add(id);
          matches.push(thread);
        }
      }
    }
    return { shown: matches.slice(0, 8), totalCount: matches.length };
  }, [archived, trimmed, result.orderedIDs, isReady, t]);
  return (
    <ChromeSection title={t("Find a chat")} className="storage-find-chat">
      {archived.length === 0 ? (
        <p className="storage-note">
          {t("Chats you archive leave the sidebar and wait here. Nothing is archived yet.")}
        </p>
      ) : (
        <>
          <ChromeTextInput
            type="search"
            className="archive-search storage-search"
            placeholder={t("Search archived chats")}
            aria-label={t("Search archived chats")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {selection.shown.length === 0 ? (
            <p className="archive-empty">{t("No matching chats")}</p>
          ) : (
            <ChromeCard>
              {selection.shown.map((thread, index) => (
                <Fragment key={thread.id}>
                  {index > 0 && <ChromeRowDivider />}
                  <ArchiveRow
                    thread={thread}
                    projectsById={projectsById}
                    snippet={isReady ? result.snippets?.[thread.id] : undefined}
                    confirmDelete={props.settings.confirmBeforeDeleting !== false}
                  />
                </Fragment>
              ))}
              {(selection.totalCount > selection.shown.length || (!trimmed && selection.totalCount > 0)) && (
                <>
                  <ChromeRowDivider />
                  <button type="button" className="storage-row-button" onClick={props.onShowAll}>
                    <ChromeRow
                      title={t(
                        trimmed ? "Show all %lld matches" : "Show all %lld archived chats",
                        String(selection.totalCount),
                      )}
                      control={<span className="storage-chevron">›</span>}
                    />
                  </button>
                </>
              )}
            </ChromeCard>
          )}
        </>
      )}
    </ChromeSection>
  );
}

function CleanOption(props: {
  title: string;
  detail: string;
  bytes: number;
  checked: boolean;
  onChange: (next: boolean) => void;
}): React.JSX.Element {
  return (
    <div className="storage-clean-option">
      <div className="storage-clean-copy">
        <div className="storage-clean-title">{props.title}</div>
        <div className="storage-clean-detail">{props.detail}</div>
      </div>
      <span className="storage-bytes">{formatStorageBytes(props.bytes)}</span>
      <ChromeSwitch checked={props.checked} onChange={props.onChange} aria-label={props.title} />
    </div>
  );
}

function OverviewSection(props: {
  usage: StorageUsage | null;
  rows: WorktreeRowModel[];
  refresh: () => void;
  cleaned: () => void;
}): React.JSX.Element {
  const t = useT();
  const [showingCleanPopover, setShowingCleanPopover] = useState(false);
  const [includeIdleWorktrees, setIncludeIdleWorktrees] = useState(true);
  const [includeUpdates, setIncludeUpdates] = useState(true);
  const [includeDiagnostics, setIncludeDiagnostics] = useState(true);
  const [includeActiveWorktrees, setIncludeActiveWorktrees] = useState(false);
  const [isCleaning, setIsCleaning] = useState(false);
  const [cleanupError, setCleanupError] = useState<string | null>(null);
  const [cleanupNotice, setCleanupNotice] = useState<string | null>(null);
  const measuring = props.usage === null;
  const usage = props.usage;
  const metrics = useMemo(() => {
    const withBuild = props.rows.filter((row) => row.worktree.buildFilesSize > 0);
    const idleBuildBytes = withBuild.filter((row) => row.idle).reduce((sum, row) => sum + row.worktree.buildFilesSize, 0);
    const activeBuildBytes = withBuild.filter((row) => !row.idle).reduce((sum, row) => sum + row.worktree.buildFilesSize, 0);
    const cleanableUpdatesBytes = usage?.updates.cleanableBytes ?? 0;
    const cleanableDiagnosticsBytes = usage?.diagnostics.cleanableBytes ?? 0;
    const parts = [
      { title: t("Chats and attachments"), bytes: usage ? usage.chats + usage.attachments : 0, color: "var(--accent-blue, #4f8cff)" },
      { title: t("Worktrees"), bytes: Math.max(0, (usage?.worktreesTotal ?? 0) - idleBuildBytes), color: "var(--success, #34c759)" },
      { title: t("Safe to clean up"), bytes: idleBuildBytes + cleanableDiagnosticsBytes + cleanableUpdatesBytes, color: "var(--accent)" },
    ];
    if ((usage?.patches ?? 0) > 0) {
      parts.push({ title: t("Worktree recovery patches"), bytes: usage?.patches ?? 0, color: "var(--text-2)" });
    }
    const keptDiagnostics = (usage?.diagnostics.totalBytes ?? 0) - cleanableDiagnosticsBytes;
    if (keptDiagnostics > 0) parts.push({ title: t("Diagnostic files"), bytes: keptDiagnostics, color: "var(--text-2)" });
    const keptUpdates = (usage?.updates.totalBytes ?? 0) - cleanableUpdatesBytes;
    if (keptUpdates > 0) parts.push({ title: t("Update files"), bytes: keptUpdates, color: "var(--text-2)" });
    return {
      withBuild,
      idleWorktreeCount: withBuild.filter((row) => row.idle).length,
      idleBuildBytes,
      activeBuildBytes,
      cleanableUpdatesBytes,
      cleanableDiagnosticsBytes,
      defaultCleanableBytes: idleBuildBytes + cleanableUpdatesBytes + cleanableDiagnosticsBytes,
      parts,
      totalBytes: parts.reduce((sum, part) => sum + part.bytes, 0),
    };
  }, [props.rows, usage, t]);
  const selectedBytes =
    (includeIdleWorktrees ? metrics.idleBuildBytes : 0) +
    (includeUpdates ? metrics.cleanableUpdatesBytes : 0) +
    (includeDiagnostics ? metrics.cleanableDiagnosticsBytes : 0) +
    (includeActiveWorktrees ? metrics.activeBuildBytes : 0);
  const cleanTitle = isCleaning
    ? t("Cleaning up…")
    : metrics.defaultCleanableBytes > 0
      ? t("Free up %@…", formatStorageBytes(metrics.defaultCleanableBytes))
      : metrics.activeBuildBytes > 0
        ? t("Free up %@…", formatStorageBytes(metrics.activeBuildBytes))
        : t("Nothing to clean up");
  const barParts = metrics.parts.filter((part) => part.bytes > 0);
  const barTotal = Math.max(1, barParts.reduce((sum, part) => sum + part.bytes, 0));

  const startCleanup = (): void => {
    if (!usage) return;
    const selectedRows = metrics.withBuild.filter((row) => row.idle ? includeIdleWorktrees : includeActiveWorktrees);
    setShowingCleanPopover(false);
    setIsCleaning(true);
    setCleanupError(null);
    void api()
      .invoke("storage:clean", {
        worktreePaths: selectedRows.map((row) => row.worktree.path),
        diagnostics: includeDiagnostics && metrics.cleanableDiagnosticsBytes > 0,
        updates: includeUpdates && metrics.cleanableUpdatesBytes > 0,
      })
      .then((value) => {
        const result = value as { freedBytes: number; failures: string[] };
        if (result.failures.length > 0) {
          setCleanupError(t("Cleanup did not finish. Some files may already have been removed. %@", result.failures.join(" ")));
        } else if (result.freedBytes > 0) {
          setCleanupNotice(t("Freed %@.", formatStorageBytes(result.freedBytes)));
        }
      })
      .catch((error) => {
        setCleanupError(t("Cleanup did not finish. Some files may already have been removed. %@", (error as Error).message));
      })
      .finally(() => {
        setIsCleaning(false);
        props.cleaned();
      });
  };

  return (
    <ChromeSection title={t("On this PC")} className="storage-overview">
      <ChromeCard>
        <div className="storage-overview-main">
          <div className="storage-overview-head">
            <div>
              <div className="storage-total">{measuring ? t("Measuring…") : formatStorageBytes(metrics.totalBytes)}</div>
              <div className="storage-subtitle">{t("Tivano data")}</div>
            </div>
            <span className="storage-spacer" />
            {(measuring || isCleaning) && <span className="storage-spinner" aria-label={t("Measuring…")} />}
            <ChromeButton onClick={props.refresh} disabled={measuring || isCleaning}>{t("Refresh")}</ChromeButton>
          </div>
          <div className="storage-bar" aria-hidden="true">
            {barParts.map((part) => (
              <span
                key={part.title}
                style={{ width: `${Math.max(1.5, (part.bytes / barTotal) * 100)}%`, background: part.color }}
              />
            ))}
          </div>
          <div className="storage-legend">
            {metrics.parts.map((part) => (
              <div className="storage-legend-item" key={part.title}>
                <span className="storage-legend-title"><i style={{ background: part.color }} />{part.title}</span>
                <span className="storage-legend-bytes">{usage ? formatStorageBytes(part.bytes) : "—"}</span>
              </div>
            ))}
          </div>
        </div>
        <ChromeRowDivider />
        <div className="storage-clean-row-wrap">
          <div className="storage-shield" aria-hidden="true">✓</div>
          <div className="storage-clean-copy">
            <div className="storage-clean-title">{t("Clean up regenerable files")}</div>
            <div className="storage-clean-detail">
              {t("Old diagnostic reports, obsolete update files, and dependencies and build output in idle worktrees. Chats, code and uncommitted changes are never touched.")}
            </div>
          </div>
          <ChromeButton
            prominent
            disabled={measuring || isCleaning || metrics.defaultCleanableBytes + metrics.activeBuildBytes === 0}
            onClick={() => {
              setIncludeIdleWorktrees(true);
              setIncludeUpdates(true);
              setIncludeDiagnostics(true);
              setIncludeActiveWorktrees(false);
              setShowingCleanPopover((value) => !value);
            }}
          >
            {cleanTitle}
          </ChromeButton>
          {showingCleanPopover && (
            <div className="storage-popover storage-clean-popover" role="dialog" aria-label={t("Clean up regenerable files")}>
              <div className="storage-popover-title">{t("Free up %@", formatStorageBytes(selectedBytes))}</div>
              <div className="storage-clean-detail">{t("These files come back on their own when needed.")}</div>
              {metrics.idleBuildBytes > 0 && (
                <CleanOption
                  title={t("Dependencies and build output in idle worktrees")}
                  detail={t("%lld worktrees · node_modules, DerivedData, .venv and similar. The next install or build brings them back.", String(metrics.idleWorktreeCount))}
                  bytes={metrics.idleBuildBytes}
                  checked={includeIdleWorktrees}
                  onChange={setIncludeIdleWorktrees}
                />
              )}
              {metrics.cleanableUpdatesBytes > 0 && (
                <CleanOption
                  title={t("Obsolete update files")}
                  detail={t("Keeps pending installations and rollback files.")}
                  bytes={metrics.cleanableUpdatesBytes}
                  checked={includeUpdates}
                  onChange={setIncludeUpdates}
                />
              )}
              {metrics.cleanableDiagnosticsBytes > 0 && (
                <CleanOption
                  title={t("Old diagnostic reports")}
                  detail={t("Keeps the latest hang report and current logs.")}
                  bytes={metrics.cleanableDiagnosticsBytes}
                  checked={includeDiagnostics}
                  onChange={setIncludeDiagnostics}
                />
              )}
              {metrics.activeBuildBytes > 0 && (
                <CleanOption
                  title={t("Build output in worktrees chats are using")}
                  detail={t("Off by default: an active chat may need it soon.")}
                  bytes={metrics.activeBuildBytes}
                  checked={includeActiveWorktrees}
                  onChange={setIncludeActiveWorktrees}
                />
              )}
              <div className="storage-never-delete">
                {t("Never deleted: chats, attachments, code and uncommitted changes in worktrees, branches and commits, recovery patches.")}
              </div>
              <div className="storage-popover-actions">
                <ChromeButton onClick={() => setShowingCleanPopover(false)}>{t("Cancel")}</ChromeButton>
                <ChromeButton prominent disabled={selectedBytes === 0} onClick={startCleanup}>{t("Clean up")}</ChromeButton>
              </div>
            </div>
          )}
        </div>
        {cleanupError && <p className="storage-error">{cleanupError}</p>}
        {!cleanupError && cleanupNotice && <p className="storage-success">{cleanupNotice}</p>}
      </ChromeCard>
    </ChromeSection>
  );
}

function FreeSpaceControl(props: {
  row: WorktreeRowModel;
  busy: boolean;
  onCleanBuild: () => void;
  onRemove: () => void;
}): React.JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  if (!props.row.worktree.isRegistered && !props.row.canRemove) return <></>;
  return (
    <span className="storage-free-space">
      <ChromeButton disabled={props.busy} onClick={() => setOpen((value) => !value)}>
        {props.busy ? t("Cleaning up…") : t("Free up space…")}
      </ChromeButton>
      {open && (
        <span className="storage-popover storage-mini-menu" role="menu">
          {props.row.worktree.buildFilesSize > 0 && (
            <>
              <button type="button" onClick={() => { setOpen(false); props.onCleanBuild(); }}>
                <span>{t("Delete build files")}</span>
                <span>{formatStorageBytes(props.row.worktree.buildFilesSize)}</span>
              </button>
              <span className="storage-menu-note">
                {t("Deletes node_modules and other dependency and build folders. Your code and changes stay; the next install or build brings them back.")}
              </span>
            </>
          )}
          <button
            type="button"
            className="destructive"
            disabled={!props.row.canRemove}
            onClick={() => { setOpen(false); props.onRemove(); }}
          >
            <span>{t("Delete worktree")}</span>
            <span>{formatStorageBytes(props.row.worktree.size)}</span>
          </button>
          <span className="storage-menu-note">
            {props.row.reason ?? t("Deletes this whole copy. Its branch and commits stay in the repository.")}
          </span>
        </span>
      )}
    </span>
  );
}

function WorktreesSection(props: {
  usage: StorageUsage | null;
  rows: WorktreeRowModel[];
  worktreesDir: string;
  changed: () => void;
}): React.JSX.Element {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [pendingRemoval, setPendingRemoval] = useState<WorktreeRowModel | null>(null);
  const [copied, setCopied] = useState(false);
  const usage = props.usage;
  const worktrees = usage?.worktrees ?? [];
  const idleCount = usage ? props.rows.filter((row) => row.idle).length : undefined;
  const uncommittedCount = usage ? worktrees.filter((worktree) => (worktree.changedFiles ?? 0) > 0).length : undefined;
  const setBusyPath = (path: string, on: boolean): void => {
    setBusy((current) => {
      const next = new Set(current);
      if (on) next.add(path);
      else next.delete(path);
      return next;
    });
  };
  const runCleanBuild = (row: WorktreeRowModel): void => {
    setBusyPath(row.worktree.path, true);
    void api()
      .invoke("storage:clean-build", { path: row.worktree.path })
      .finally(() => {
        setBusyPath(row.worktree.path, false);
        props.changed();
      });
  };
  const removeWorktree = (row: WorktreeRowModel): void => {
    setPendingRemoval(null);
    setBusyPath(row.worktree.path, true);
    void api()
      .invoke("storage:remove-worktree", { path: row.worktree.path })
      .finally(() => {
        setBusyPath(row.worktree.path, false);
        props.changed();
      });
  };
  const copyPrompt = (): void => {
    void api()
      .invoke("storage:review-prompt", {})
      .then(async (value) => {
        await navigator.clipboard.writeText((value as { prompt: string }).prompt);
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => {});
  };
  const metric = (key: string, value: number | undefined): React.JSX.Element => {
    const template = t(key, "@@number@@").split("@@number@@");
    return (
      <div className="storage-worktree-metric">
        {template[0]}
        <strong>{value ?? "—"}</strong>
        {template[1] ?? ""}
      </div>
    );
  };
  return (
    <ChromeSection title={t("Worktrees")} className="storage-worktrees">
      <ChromeCard>
        <div className="storage-worktree-summary">
          <div>
            {metric("%lld worktrees", usage?.worktrees.length)}
            <div className="storage-subtitle">{usage ? formatStorageBytes(usage.worktreesTotal) : "—"}</div>
          </div>
          {metric("%lld not used by an active chat", idleCount)}
          {metric("%lld with uncommitted changes", uncommittedCount)}
        </div>
        <ChromeRowDivider />
        <ChromeRow
          title={t("Not sure which to delete? Let an agent review them")}
          detail={t("Opens a new chat with a prompt and a list of these %lld worktrees already written. Read it, then send it yourself. It only inspects and deletes nothing.", String(worktrees.length))}
          control={
            <>
              <ChromeButton disabled={worktrees.length === 0} onClick={copyPrompt}>
                {copied ? t("Copied") : t("Copy prompt")}
              </ChromeButton>
              <ChromeButton prominent disabled={worktrees.length === 0} onClick={() => tryCall("storage:start-review", {})}>
                {t("Start review chat")}
              </ChromeButton>
            </>
          }
        />
        <ChromeRowDivider />
        <button
          type="button"
          className="storage-row-button"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          <ChromeRow title={t("Show each worktree")} control={<span className={`storage-chevron${expanded ? " expanded" : ""}`}>›</span>} />
        </button>
        {expanded && (
          <>
            <ChromeRowDivider />
            <ChromeRow
              title={t("Worktrees")}
              detail={props.worktreesDir}
              control={<ChromeButton onClick={() => tryCall("worktrees:reveal", {})}>{t("Reveal")}</ChromeButton>}
            />
            {props.rows.map((row) => (
              <Fragment key={row.worktree.path}>
                <ChromeRowDivider />
                <ChromeRow
                  className="storage-worktree-row"
                  title={row.worktree.name}
                  detail={row.detail}
                  control={
                    busy.has(row.worktree.path) ? (
                      <span className="storage-spinner" aria-label={t("Cleaning up…")} />
                    ) : (row.worktree.buildFilesSize > 0 || row.canRemove) ? (
                      <FreeSpaceControl
                        row={row}
                        busy={busy.has(row.worktree.path)}
                        onCleanBuild={() => runCleanBuild(row)}
                        onRemove={() => setPendingRemoval(row)}
                      />
                    ) : undefined
                  }
                />
              </Fragment>
            ))}
          </>
        )}
      </ChromeCard>
      {pendingRemoval && (
        <div className="storage-confirm" role="alertdialog" aria-label={t("Delete the worktree \"%@\"?", pendingRemoval.worktree.name)}>
          <div className="storage-confirm-title">{t("Delete the worktree \"%@\"?", pendingRemoval.worktree.name)}</div>
          <div className="storage-clean-detail">
            {pendingRemoval.worktree.isRegistered
              ? t("The whole folder is deleted. Its branch and commits stay in the repository.")
              : t("Git no longer knows this folder, so it is moved to the Recycle Bin.")}
          </div>
          <div className="storage-popover-actions">
            <ChromeButton onClick={() => setPendingRemoval(null)}>{t("Cancel")}</ChromeButton>
            <ChromeButton destructive onClick={() => removeWorktree(pendingRemoval)}>
              {t("Delete worktree (%@)", formatStorageBytes(pendingRemoval.worktree.size))}
            </ChromeButton>
          </div>
        </div>
      )}
    </ChromeSection>
  );
}

function RuntimeRow(props: {
  kind: "diagnostics" | "updates";
  usage: RuntimeStorageUsage | undefined;
  measuring: boolean;
  changed: () => void;
}): React.JSX.Element {
  const t = useT();
  const [confirming, setConfirming] = useState(false);
  const [clearing, setClearing] = useState(false);
  const title = t(props.kind === "diagnostics" ? "Diagnostic files" : "Update files");
  const protection = t(props.kind === "diagnostics"
    ? "Keeps the latest hang report and current logs."
    : "Keeps pending installations and rollback files.");
  const usage = props.usage;
  const detailLines = [protection];
  if (clearing) detailLines.push(t("Cleaning up…"));
  else if (props.measuring) detailLines.push(t("Measuring…"));
  else if (usage) {
    detailLines.push(t("Total: %@ · Cleanable: %@", formatStorageBytes(usage.totalBytes), formatStorageBytes(usage.cleanableBytes)));
    if (usage.totalBytes === 0) detailLines.push(t("No files found."));
    else if (usage.cleanableBytes === 0) detailLines.push(t("Nothing to clean up."));
  } else {
    detailLines.push(t("Measurement unavailable. Not included in the measured total."));
  }
  return (
    <>
      <ChromeRow
        title={title}
        detail={<span className="storage-multiline">{detailLines.join("\n")}</span>}
        control={
          <>
            {(props.measuring || clearing) && <span className="storage-spinner" aria-label={t("Cleaning up…")} />}
            <ChromeButton
              disabled={props.measuring || clearing || (usage?.cleanableBytes ?? 0) === 0}
              aria-label={t(props.kind === "diagnostics" ? "Clean up diagnostic files" : "Clean up update files")}
              onClick={() => setConfirming(true)}
            >
              {t("Clean up…")}
            </ChromeButton>
          </>
        }
      />
      {confirming && (
        <div className="storage-confirm" role="alertdialog" aria-label={t(props.kind === "diagnostics" ? "Clean up diagnostic files?" : "Clean up update files?")}>
          <div className="storage-confirm-title">{t(props.kind === "diagnostics" ? "Clean up diagnostic files?" : "Clean up update files?")}</div>
          <div className="storage-clean-detail">
            {t(props.kind === "diagnostics"
              ? "Deletes only eligible older diagnostic reports and rotated logs. Keeps the latest hang report and current logs. Chats, attachments, worktrees and recovery data are not removed."
              : "Deletes only obsolete update files that are no longer in use. Keeps files used by downloads, pending installations and rollback. Chats, attachments, worktrees and recovery data are not removed.")}
          </div>
          <div className="storage-popover-actions">
            <ChromeButton onClick={() => setConfirming(false)}>{t("Cancel")}</ChromeButton>
            <ChromeButton destructive onClick={() => {
              setConfirming(false);
              setClearing(true);
              void api()
                .invoke("storage:clear-runtime", { kind: props.kind })
                .finally(() => {
                  setClearing(false);
                  props.changed();
                });
            }}>
              {t("Clean up")}
            </ChromeButton>
          </div>
        </div>
      )}
    </>
  );
}

function AdvancedSection(props: {
  usage: StorageUsage | null;
  changed: () => void;
}): React.JSX.Element {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  return (
    <ChromeSection title={t("Advanced")} className="storage-advanced">
      <ChromeCard>
        <button type="button" className="storage-row-button" aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
          <ChromeRow title={t("Diagnostics and update files")} control={<span className={`storage-chevron${expanded ? " expanded" : ""}`}>›</span>} />
        </button>
        {expanded && (
          <>
            <ChromeRowDivider />
            <RuntimeRow kind="diagnostics" usage={props.usage?.diagnostics} measuring={props.usage === null} changed={props.changed} />
            <ChromeRowDivider />
            <RuntimeRow kind="updates" usage={props.usage?.updates} measuring={props.usage === null} changed={props.changed} />
          </>
        )}
      </ChromeCard>
    </ChromeSection>
  );
}

export function StorageSettingsPage(props: {
  threads: ChatThread[];
  projects: Project[];
  settings: Settings;
  worktreesDir: string;
}): React.JSX.Element {
  const t = useT();
  const [usage, setUsage] = useState<StorageUsage | null>(null);
  const [generation, setGeneration] = useState(0);
  const archiveNavigationRevision = useSyncExternalStore(
    subscribeArchiveSearchNavigation,
    archiveSearchNavigationRevision,
    archiveSearchNavigationRevision,
  );
  // Frozen consumePendingOpenAllArchived: the palette fold row opens the full
  // archive route for its exact revision, even when Settings already shows Storage.
  const [showingAllArchived, setShowingAllArchived] = useState(() => peekPendingOpenAllArchived());
  useEffect(() => {
    if (consumePendingOpenAllArchived()) setShowingAllArchived(true);
  }, [archiveNavigationRevision]);
  const refresh = useCallback(() => {
    setUsage(null);
    let cancelled = false;
    void api()
      .invoke("storage:measure", {})
      .then((value) => {
        if (!cancelled) setUsage(value as StorageUsage);
      })
      .catch(() => {
        if (!cancelled) {
          setUsage({
            measuredAt: Date.now(),
            chats: 0,
            chatSizes: {},
            attachments: 0,
            patches: 0,
            worktrees: [],
            worktreesTotal: 0,
            diagnostics: { totalBytes: 0, cleanableBytes: 0 },
            updates: { totalBytes: 0, cleanableBytes: 0 },
            unreadableChats: [],
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);
  useEffect(() => refresh(), [generation, refresh]);
  const cleaned = useCallback(() => setGeneration((value) => value + 1), []);
  const rows = useMemo(
    () => worktreeRows(usage?.worktrees ?? [], props.threads, props.projects, t),
    [usage, props.threads, props.projects, t],
  );
  if (showingAllArchived) {
    return (
      <div className="storage-page storage-archive-page">
        <button type="button" className="storage-back" onClick={() => { setShowingAllArchived(false); cleaned(); }}>
          ‹ {t("Storage")}
        </button>
        <h3>{t("Archived chats")}</h3>
        <ArchiveSection threads={props.threads} projects={props.projects} settings={props.settings} />
      </div>
    );
  }
  return (
    <div className="storage-page">
      <OverviewSection usage={usage} rows={rows} refresh={() => setGeneration((value) => value + 1)} cleaned={cleaned} />
      <FindChatSection threads={props.threads} projects={props.projects} settings={props.settings} onShowAll={() => setShowingAllArchived(true)} />
      {usage?.unreadableChats.length ? (
        <ChromeSection title={t("Unreadable chats")} className="storage-unreadable">
          <ChromeCard>
            <ChromeRow
              title={t("%lld preserved chat files", String(usage.unreadableChats.length))}
              detail={t("Unreadable chat files are kept, not deleted. They are quarantined beside the store so a maintainer can inspect them.")}
            />
            {usage.unreadableChats.map((file) => (
              <ChromeRow key={file} title={file} detail={t("Kept for inspection")} />
            ))}
          </ChromeCard>
        </ChromeSection>
      ) : null}
      <WorktreesSection usage={usage} rows={rows} worktreesDir={props.worktreesDir} changed={cleaned} />
      <AdvancedSection usage={usage} changed={cleaned} />
    </div>
  );
}
