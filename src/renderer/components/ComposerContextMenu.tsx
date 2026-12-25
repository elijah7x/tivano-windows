// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-18.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-15 unified composer context picker, translated from Tivano macOS
// v3.4.0 Tivano/App/Views/Composer/ComposerContextPopover.swift. The same
// component backs the full composer and floating sub-agent composers; the
// quick-chat window keeps its panel-specific sizing but shares the same
// structure, wording and matching helpers.

import { useEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from "react";
import { FileText, Folder, Image as ImageIcon, MessageSquare, Sparkles, Terminal } from "lucide-react";
import type { ChatThread, DownloadItem, Snapshot } from "../../shared/types";
import {
  builtinSlashCommands,
  slashSuggestions,
  type SlashCommand,
} from "../../shared/slashCommands";
import { fileMentionLastPathComponent as baseName, fileMentionTokens, parentDirectory, threadMentionTokens } from "../../shared/fileMention";
import {
  balanceQuickChatOverviewThreads,
  isPreferredProjectQuickChatThread,
  isReferenceableQuickChatThread,
  matchingQuickChatThreads,
  topUpQuickChatOverviewThreads,
} from "../../shared/quickChatMatching";
import {
  matchingQuickChatDownloads,
  quickChatFilesEmptyLabel,
} from "../../shared/quickChatDownloads";
import { api } from "../client";
import { useT } from "../locale";
import { threadDisplayTitle } from "../threadTitle";
import { TruncatedText } from "../textTruncation";

type ContextTab = "all" | "files" | "chats" | "skills";
type ContextScope = "all" | "currentProject" | "standalone" | `project:${string}`;

function fmtSize(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

function parentName(path: string): string {
  return parentDirectory(path);
}

function slashDetailText(
  row: { detail: string; isBuiltIn: boolean },
  t: (key: string, ...vars: string[]) => string,
): string {
  return row.isBuiltIn ? t(row.detail) : row.detail;
}

function fileMentionedInText(text: string, rawPath: string): boolean {
  const path = rawPath.replace(/\/$/, "");
  return fileMentionTokens(text, (candidate) => (candidate === path ? false : null)).length > 0;
}

/** The frozen chest: one searchable surface for files, chats, skills and
 *  recent attachments. Data loading stays main-owned through the narrow
 *  mention/downloads/slash IPC channels; all rows are synthetic-safe display
 *  descriptors and never expose local paths beyond the mention token itself. */
export function ComposerContextMenu(props: {
  snapshot: Snapshot | null;
  /** Excluded from chat results and used for workspace file search. */
  currentThreadId?: string | null | undefined;
  /** Preferred affiliation for scope ordering and the current-project chip. */
  preferredProjectId?: string | null | undefined;
  /** A project search target for not-yet-created quick threads. */
  searchProjectId?: string | null | undefined;
  draftText: string;
  attachedNames: readonly string[];
  activeCommandName?: string | undefined;
  isPlanMode: boolean;
  providerCommands: readonly SlashCommand[];
  providerCommandError?: string | null | undefined;
  onRetryCommands?: (() => void) | undefined;
  onClose: () => void;
  onChooseFiles: () => void;
  onToggleFileMention: (path: string) => void;
  onToggleThreadMention: (thread: ChatThread) => void;
  onSelectCommand: (command: SlashCommand | undefined) => void;
  onTogglePlanMode: () => void;
  onAttachDownload: (item: DownloadItem) => void;
  onFocusEditor?: (() => void) | undefined;
  className?: string | undefined;
  style?: CSSProperties | undefined;
  menuRef?: RefObject<HTMLDivElement | null> | undefined;
}): React.JSX.Element {
  const t = useT();
  const [tab, setTab] = useState<ContextTab>("all");
  const [scope, setScope] = useState<ContextScope>("all");
  const [query, setQuery] = useState("");
  const [files, setFiles] = useState<string[]>([]);
  const [filesLoading, setFilesLoading] = useState(true);
  const [filesLoaded, setFilesLoaded] = useState(false);
  const [downloads, setDownloads] = useState<DownloadItem[]>([]);
  const [downloadsLoading, setDownloadsLoading] = useState(true);
  const [downloadsLoaded, setDownloadsLoaded] = useState(false);
  const fileSeq = useRef(0);
  const downloadSeq = useRef(0);
  const searchRef = useRef<HTMLInputElement>(null);
  const needle = query.trim();
  const preferredProjectId = props.preferredProjectId ?? props.searchProjectId ?? null;
  const searchThreadId = props.currentThreadId ?? null;
  const searchProjectId = props.searchProjectId ?? (searchThreadId ? null : preferredProjectId);

  useEffect(() => {
    if (tab === "chats" || tab === "skills") return;
    if (!searchThreadId && !searchProjectId) {
      setFiles([]);
      setFilesLoading(false);
      setFilesLoaded(true);
      return;
    }
    const seq = ++fileSeq.current;
    setFilesLoading(true);
    void api()
      .invoke("mention:search", {
        ...(searchThreadId ? { threadId: searchThreadId } : {}),
        ...(!searchThreadId && searchProjectId ? { projectId: searchProjectId } : {}),
        query: needle,
        limit: tab === "all" ? 12 : 24,
      })
      .then((r) => {
        if (seq !== fileSeq.current) return;
        setFiles((r as { paths: string[] }).paths);
        setFilesLoading(false);
        setFilesLoaded(true);
      })
      .catch(() => {
        if (seq !== fileSeq.current) return;
        setFiles([]);
        setFilesLoading(false);
        setFilesLoaded(true);
      });
  }, [tab, needle, searchThreadId, searchProjectId]);

  useEffect(() => {
    if (tab === "chats" || tab === "skills") {
      setDownloadsLoading(false);
      return;
    }
    if (props.snapshot?.settings.recentDownloadsPicker === false) {
      setDownloads([]);
      setDownloadsLoading(false);
      setDownloadsLoaded(false);
      return;
    }
    if (downloadsLoaded) {
      setDownloadsLoading(false);
      return;
    }
    const seq = ++downloadSeq.current;
    setDownloadsLoading(true);
    void api()
      .invoke("downloads:list", {})
      .then((items) => {
        if (seq !== downloadSeq.current) return;
        setDownloads(items as DownloadItem[]);
        setDownloadsLoading(false);
        setDownloadsLoaded(true);
      })
      .catch(() => {
        if (seq !== downloadSeq.current) return;
        setDownloads([]);
        setDownloadsLoading(false);
        setDownloadsLoaded(true);
      });
  }, [tab, downloadsLoaded, props.snapshot?.settings.recentDownloadsPicker]);

  const scopes = useMemo(() => {
    const rows: { id: ContextScope; title: string }[] = [
      { id: "all", title: t("All chats") },
    ];
    if (preferredProjectId) rows.push({ id: "currentProject", title: t("Current project") });
    const snapshot = props.snapshot;
    if (!snapshot) return rows;
    const referenceable = snapshot.threads.filter((thread) =>
      isReferenceableQuickChatThread(thread, props.currentThreadId ?? null),
    );
    if (referenceable.some((thread) => !thread.projectId)) {
      rows.push({ id: "standalone", title: t("Standalone") });
    }
    const latest = new Map<string, number>();
    for (const thread of referenceable) {
      if (!thread.projectId || thread.projectId === preferredProjectId) continue;
      latest.set(thread.projectId, Math.max(latest.get(thread.projectId) ?? 0, thread.updatedAt));
    }
    for (const [projectId] of [...latest.entries()].sort((a, b) => {
      if (a[1] !== b[1]) return b[1] - a[1];
      const an = snapshot.projects.find((project) => project.id === a[0])?.name ?? "";
      const bn = snapshot.projects.find((project) => project.id === b[0])?.name ?? "";
      return an.localeCompare(bn, undefined, { sensitivity: "base" });
    })) {
      const name = snapshot.projects.find((project) => project.id === projectId)?.name;
      if (name) rows.push({ id: `project:${projectId}`, title: name });
    }
    return rows;
  }, [props.snapshot, props.currentThreadId, preferredProjectId, t]);

  const activeScope: ContextScope = scopes.some((row) => row.id === scope) ? scope : "all";

  const threadMatches = useMemo(() => {
    const snapshot = props.snapshot;
    if (!snapshot || tab === "files" || tab === "skills") return [];
    let threads = snapshot.threads;
    if (tab === "chats") {
      if (activeScope === "currentProject") {
        threads = threads.filter((thread) =>
          isPreferredProjectQuickChatThread(thread, preferredProjectId),
        );
      } else if (activeScope === "standalone") {
        threads = threads.filter((thread) => !thread.projectId);
      } else if (activeScope.startsWith("project:")) {
        const projectId = activeScope.slice("project:".length);
        threads = threads.filter((thread) => thread.projectId === projectId);
      }
    }
    const unfiltered = needle.length === 0 && (tab === "all" || activeScope === "all");
    const labels = {
      standalone: t("Standalone"),
      running: t("Running"),
      oneTurn: t("1 turn"),
      manyTurns: (count: number) => t("%d turns", String(count)),
      newThread: t("New thread"),
    };
    if (unfiltered) {
      return topUpQuickChatOverviewThreads({
        threads,
        projects: snapshot.projects,
        excludingThreadId: props.currentThreadId ?? null,
        preferredProjectId,
        limit: 40,
        topUpLimit: tab === "chats" ? 6 : 1,
        labels,
        otherProjectIds: scopes.flatMap((row) =>
          row.id.startsWith("project:") ? [row.id.slice("project:".length)] : [],
        ),
      });
    }
    return matchingQuickChatThreads({
      query: needle,
      threads,
      projects: snapshot.projects,
      excludingThreadId: props.currentThreadId ?? null,
      preferredProjectId,
      limit: tab === "chats" ? 24 : 12,
      labels,
    });
  }, [props.snapshot, props.currentThreadId, tab, activeScope, needle, preferredProjectId, scopes, t]);

  const overview = tab === "all" && needle.length === 0;
  const shownThreads = useMemo(() => {
    if (!overview) return threadMatches;
    return balanceQuickChatOverviewThreads(threadMatches, preferredProjectId);
  }, [overview, threadMatches, preferredProjectId]);

  const shownFiles = useMemo(() => {
    if (tab === "chats" || tab === "skills") return [];
    return overview ? files.slice(0, 2) : files;
  }, [tab, overview, files]);

  const shownDownloads = useMemo(() => {
    if (tab === "chats" || tab === "skills") return [];
    if (props.snapshot?.settings.recentDownloadsPicker === false) return [];
    return matchingQuickChatDownloads(downloads, needle, overview);
  }, [tab, downloads, needle, overview, props.snapshot?.settings.recentDownloadsPicker]);

  const skills = useMemo(() => {
    if (tab === "files" || tab === "chats") return [] as SlashCommand[];
    const lower = needle.toLowerCase();
    const rows: SlashCommand[] = [];
    const planCommand = builtinSlashCommands(false).find((row) => row.name === "plan");
    if (
      planCommand &&
      (!lower || "plan".includes(lower) || t(planCommand.detail).toLowerCase().includes(lower))
    )
      rows.push(planCommand);
    const mode = props.snapshot?.info.mode ?? "mock";
    // Frozen resolvedSkills: the chest owns the single built-in plan row,
    // compact is not a chest row, and provider detail text is searchable.
    const providerRows = props.providerCommands.filter((row) => row.name !== "compact" && row.name !== "plan");
    const matched = slashSuggestions(providerRows, needle, props.snapshot?.recentCommands?.[mode] ?? []);
    if (lower) {
      const already = new Set(matched.map((row) => row.name));
      matched.push(...providerRows.filter((row) =>
        !already.has(row.name) && row.detail.toLowerCase().includes(lower),
      ));
    }
    rows.push(...matched);
    return overview ? rows.slice(0, 2) : rows;
  }, [tab, needle, overview, props.snapshot, props.providerCommands, t]);

  const mentionedThreadIds = useMemo(
    () => new Set(threadMentionTokens(props.draftText).map((token) => token.threadId)),
    [props.draftText],
  );
  const attachedNames = useMemo(() => new Set(props.attachedNames), [props.attachedNames]);
  const groupedChats = tab === "chats" && activeScope === "all" && needle.length === 0;
  const hasAny = shownThreads.length > 0 || shownFiles.length > 0 || shownDownloads.length > 0 || skills.length > 0 || !!props.providerCommandError;
  const loading = tab === "files" && !hasAny && (filesLoading || downloadsLoading);

  const closeToEditor = () => {
    props.onClose();
    props.onFocusEditor?.();
  };

  const renderThread = (hit: (typeof threadMatches)[number]) => {
    const projectName = hit.thread.projectId
      ? props.snapshot?.projects.find((project) => project.id === hit.thread.projectId)?.name
      : t("Standalone");
    let detail = hit.detail;
    if (projectName) {
      if (detail === projectName) detail = "";
      else if (detail.startsWith(`${projectName} · `)) detail = detail.slice(projectName.length + 3);
    }
    const selected = mentionedThreadIds.has(hit.thread.id.toLowerCase());
    const running = hit.thread.turn?.status === "running" || hit.thread.turn?.status === "waiting-approval";
    return (
      <button
        key={`chat:${hit.thread.id}`}
        type="button"
        className={`quick-context-row ctx-row-thread${selected ? " selected" : ""}`}
        onMouseDown={(event) => {
          event.preventDefault();
          props.onToggleThreadMention(hit.thread);
          props.onFocusEditor?.();
        }}
      >
        <span className="quick-context-thread-icon" aria-hidden="true">
          <span className="quick-context-row-icon"><MessageSquare size={14} strokeWidth={1.7} /></span>
          {running && <span className="quick-context-running-dot" />}
        </span>
        <span className="quick-context-row-main">
          <span className="quick-context-row-title">
            {threadDisplayTitle(hit.thread.title, t) || t("Untitled")}
          </span>
          {detail && <span className="quick-context-row-detail">{detail}</span>}
        </span>
        {projectName && (
          <span className="quick-context-badge">
            <span className="quick-context-badge-icon" aria-hidden="true">
              {hit.thread.projectId ? <Folder size={11} strokeWidth={1.8} /> : <Sparkles size={11} strokeWidth={1.8} />}
            </span>
            {projectName}
          </span>
        )}
        {selected && <span className="quick-check">✓</span>}
      </button>
    );
  };

  const renderFile = (path: string) => {
    const selected = fileMentionedInText(props.draftText, path);
    return (
      <button
        key={`file:${path}`}
        type="button"
        className={`quick-context-row suggest-row${selected ? " selected" : ""}`}
        title={path}
        onMouseDown={(event) => {
          event.preventDefault();
          props.onToggleFileMention(path);
          props.onFocusEditor?.();
        }}
      >
        <span className="quick-context-row-icon" aria-hidden="true">
          {path.endsWith("/") ? <Folder size={14} strokeWidth={1.7} /> : <FileText size={14} strokeWidth={1.7} />}
        </span>
        <span className="quick-context-row-main">
          <TruncatedText className="quick-context-row-title quick-context-row-file-text suggest-name" text={baseName(path)} mode="middle" />
          {parentName(path) && (
            <TruncatedText className="quick-context-row-detail quick-context-row-file-text suggest-detail" text={parentName(path)} mode="middle" />
          )}
        </span>
        {!selected && <span className="quick-context-file-hint" aria-hidden="true">@</span>}
        {selected && <span className="quick-check">✓</span>}
      </button>
    );
  };

  const renderDownload = (item: DownloadItem) => {
    const selected = attachedNames.has(item.name);
    const label = t("Recent download");
    return (
      <button
        key={`download:${item.id}`}
        type="button"
        className={`quick-context-row suggest-row dl-row${selected ? " selected" : ""}`}
        title={item.name}
        onMouseDown={(event) => {
          event.preventDefault();
          props.onAttachDownload(item);
          closeToEditor();
        }}
      >
        <span className="quick-context-row-icon dl-icon" aria-hidden="true">
          {item.isImage ? <ImageIcon size={14} strokeWidth={1.7} /> : <FileText size={14} strokeWidth={1.7} />}
        </span>
        <span className="quick-context-row-main">
          <TruncatedText className="quick-context-row-title quick-context-row-file-text suggest-name" text={item.name} mode="middle" />
          <span className="quick-context-row-detail suggest-detail dl-size">
            {item.size > 0 ? `${label} · ${fmtSize(item.size)}` : label}
          </span>
        </span>
        {selected && <span className="quick-check">✓</span>}
      </button>
    );
  };

  const renderSkill = (row: SlashCommand) => {
    const selected = row.name === "plan"
      ? props.isPlanMode || props.activeCommandName === "plan"
      : props.activeCommandName === row.name;
    return (
      <button
        key={`skill:${row.name}`}
        type="button"
        className={`quick-context-row skill ctx-row-${row.name === "plan" ? "plan" : "command"}${selected ? " selected" : ""}`}
        onMouseDown={(event) => {
          event.preventDefault();
          if (row.name === "plan") {
            props.onTogglePlanMode();
            closeToEditor();
          } else if (props.activeCommandName === row.name) {
            // Frozen chest toggle: clicking the active command peels its
            // chip off and keeps the chest open for another choice.
            props.onSelectCommand(undefined);
            props.onFocusEditor?.();
          } else {
            props.onSelectCommand(row);
            closeToEditor();
          }
        }}
      >
        <span className="quick-context-row-icon" aria-hidden="true">
          {row.isBuiltIn ? <Terminal size={13} strokeWidth={1.8} /> : <Sparkles size={13} strokeWidth={1.8} />}
        </span>
        <span className="quick-context-row-main">
          <span className="quick-context-row-title">/{row.name}</span>
          <span className="quick-context-row-detail">{slashDetailText(row, t)}</span>
        </span>
        {selected && <span className="quick-check">✓</span>}
      </button>
    );
  };

  const renderThreadSection = (title: string, entries: typeof threadMatches) => {
    if (entries.length === 0) return null;
    return (
      <div className="quick-context-section" key={`section:${title}`}>
        <div className="quick-context-section-label">{title}</div>
        {entries.map(renderThread)}
      </div>
    );
  };

  return (
    <div
      ref={props.menuRef}
      className={`quick-context-menu ctx-add-menu dl-menu${props.className ? ` ${props.className}` : ""}`}
      role="dialog"
      aria-label={t("Add files, chats, or skills")}
      style={props.style}
      onMouseDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        closeToEditor();
      }}
    >
      <div className="quick-context-top">
        <div className="quick-context-tabs" role="tablist">
          {(["all", "files", "chats", "skills"] as ContextTab[]).map((row) => (
            <button
              key={row}
              type="button"
              role="tab"
              aria-selected={tab === row}
              className={tab === row ? "on" : ""}
              onMouseDown={(event) => {
                event.preventDefault();
                setTab(row);
              }}
            >
              {row === "all" ? t("All") : row === "files" ? t("Files") : row === "chats" ? t("Chats") : t("Skills")}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="quick-context-choose ctx-row-choose dl-row"
          onMouseDown={(event) => {
            event.preventDefault();
            props.onChooseFiles();
            closeToEditor();
          }}
        >
          <span className="quick-context-choose-icon" aria-hidden="true"><Folder size={13} strokeWidth={1.8} /></span>
          <span className="suggest-name">{t("Choose files…")}</span>
        </button>
      </div>
      <div className="quick-context-search">
        <span aria-hidden="true">⌕</span>
        <input
          ref={searchRef}
          value={query}
          placeholder={t("Search files, chats, or skills…")}
          aria-label={t("Search files, chats, or skills…")}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              if (query) setQuery("");
              else closeToEditor();
            }
          }}
        />
        {query && (
          <button
            type="button"
            aria-label={t("Clear search")}
            onMouseDown={(event) => {
              event.preventDefault();
              setQuery("");
              searchRef.current?.focus();
            }}
          >
            ×
          </button>
        )}
      </div>
      {tab === "chats" && scopes.length > 1 && (
        <div className="quick-context-scopes">
          {scopes.map((row) => (
            <button
              key={row.id}
              type="button"
              className={activeScope === row.id ? "on" : ""}
              onMouseDown={(event) => {
                event.preventDefault();
                setScope(row.id);
              }}
            >
              {row.id === "standalone" && <span className="quick-context-scope-icon" aria-hidden="true"><Sparkles size={11} strokeWidth={1.8} /></span>}
              {row.id.startsWith("project:") && <span className="quick-context-scope-icon" aria-hidden="true"><Folder size={11} strokeWidth={1.8} /></span>}
              {row.title}
            </button>
          ))}
        </div>
      )}
      <div className="quick-context-list">
        {loading && (
          <div className="quick-context-loading dl-loading" aria-label={t("Loading")}>
            <span className="quick-context-spinner" aria-hidden="true" />
          </div>
        )}
        {!loading && !hasAny && (
          <div className="quick-context-empty">
            {needle
              ? t("No matching items")
              : tab === "files"
                ? t(quickChatFilesEmptyLabel())
                : tab === "chats"
                  ? t("No other chats yet")
                  : tab === "skills"
                    ? t("No skills available")
                    : t("No files, chats, or skills available")}
          </div>
        )}
        {shownThreads.length > 0 && groupedChats ? (
          <>
            {renderThreadSection(
              t("Current project"),
              shownThreads.filter((hit) => isPreferredProjectQuickChatThread(hit.thread, preferredProjectId)),
            )}
            {renderThreadSection(
              t("Other projects"),
              shownThreads.filter((hit) => !!hit.thread.projectId && hit.thread.projectId !== preferredProjectId),
            )}
            {renderThreadSection(
              t("Standalone chats"),
              shownThreads.filter((hit) => !hit.thread.projectId),
            )}
          </>
        ) : shownThreads.length > 0 ? (
          renderThreadSection(
            overview
              ? t("Recent chats")
              : tab === "chats" && needle.length === 0 && activeScope !== "all"
                ? scopes.find((row) => row.id === activeScope)?.title ?? t("Chats")
                : t("Chats"),
            shownThreads,
          )
        ) : null}
        {(shownFiles.length > 0 || shownDownloads.length > 0) && (
          <div className="quick-context-section">
            <div className="quick-context-section-label suggest-head">{t("Files & attachments")}</div>
            {shownFiles.map(renderFile)}
            {shownDownloads.map(renderDownload)}
          </div>
        )}
        {(skills.length > 0 || props.providerCommandError) && (
          <div className="quick-context-section">
            <div className="quick-context-section-label">{t("Skills")}</div>
            {props.providerCommandError && (
              <>
                <div className="quick-command-error">{props.providerCommandError}</div>
                {props.onRetryCommands && (
                  <button
                    type="button"
                    className="quick-command-retry"
                    onMouseDown={(event) => {
                      event.preventDefault();
                      props.onRetryCommands?.();
                    }}
                  >
                    <span className="quick-suggest-icon" aria-hidden="true">↻</span>
                    <span>{t("Retry loading commands")}</span>
                  </button>
                )}
              </>
            )}
            {skills.map(renderSkill)}
          </div>
        )}
      </div>
      <span className="quick-context-arrow" aria-hidden="true" />
    </div>
  );
}


