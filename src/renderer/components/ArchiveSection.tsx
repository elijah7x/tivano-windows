// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-10-30.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F02 archive management: bounded port of the frozen
// `ArchiveSettingsPage` + `ArchiveFilter` — search, project scope and
// chat-type pickers, grouped rows with Restore/Delete per row, and a
// Delete-all that deletes exactly the set the filter shows. Thread
// deletes honour settings.confirmBeforeDeleting (frozen default on);
// the confirmation itself is the sidebar's two-tap armed pattern, the
// honest Electron equivalent of the frozen confirmationDialog.

import { Fragment, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { ChatThread, Project, Settings } from "../../shared/types";
import type { ThreadSearchResult } from "../../shared/threadSearchIndex";
import { useT } from "../locale";
import { threadDisplayTitle } from "../threadTitle";
import { api, tryCall } from "../client";
import { useThreadSearchIndexRevision } from "./useThreadSearchIndexRevision";
import {
  archiveSearchNavigationRevision,
  consumePendingArchiveSearchQuery,
  peekPendingArchiveSearchQuery,
  subscribeArchiveSearchNavigation,
} from "../archivedSearchNavigation";
import {
  ChromeButton,
  ChromeCard,
  ChromeRow,
  ChromeRowDivider,
  ChromeSelect,
  ChromeTextInput,
} from "./ChromeControls";

type ChatType = "all" | "heads" | "chats";
/** Frozen ArchiveFilter.ProjectScope: all | a known project | none. */
type ProjectScope = "all" | "none" | string;

type Translate = (key: string, ...vars: string[]) => string;

/** Frozen ArchiveFormatting.title: a Hydra head is named by persona/task;
 *  ordinary chats use their display title. */
export function archiveThreadTitle(thread: ChatThread, t: Translate): string {
  if (thread.hydraHead && thread.hydraHead.task.trim()) {
    return `${thread.hydraHead.name} · ${thread.hydraHead.task.trim()}`;
  }
  return threadDisplayTitle(thread.title, t);
}

function foldedSearchText(text: string): string {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

/** Frozen ArchiveFilter.matchesSearch: case/diacritic-insensitive display
 *  title, Hydra persona and Hydra task. Body hits are unioned by the caller
 *  from the main-owned search index. */
export function archiveMetadataMatches(thread: ChatThread, query: string, t: Translate): boolean {
  const needle = foldedSearchText(query.trim());
  if (!needle) return true;
  return [threadDisplayTitle(thread.title, t), thread.hydraHead?.name ?? "", thread.hydraHead?.task ?? ""]
    .some((candidate) => foldedSearchText(candidate).includes(needle));
}

export function archiveDateTime(timestamp: number): string {
  return new Date(timestamp).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

/** Debounced archived-scope full-text search. Title-only rows remain visible
 *  before the index settles (the frozen quick finder behaves the same way);
 *  body matches join only when the result belongs to the current query. */
export function useArchiveBodySearch(
  archived: readonly ChatThread[],
  query: string,
  debounceMs = 200,
  snippetLimit = 10,
): { result: ThreadSearchResult; isReady: boolean } {
  const trimmed = query.trim();
  const [result, setResult] = useState<ThreadSearchResult>({ orderedIDs: [], totalCount: 0 });
  const [settledQuery, setSettledQuery] = useState("");
  const indexRevision = useThreadSearchIndexRevision();
  const scopeKey = useMemo(() => archived.map((thread) => thread.id).join("\0"), [archived]);
  useEffect(() => {
    if (!trimmed) {
      setResult({ orderedIDs: [], totalCount: 0 });
      setSettledQuery("");
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      const ids = scopeKey ? scopeKey.split("\0") : [];
      void api()
        .invoke("threads:search", {
          query: trimmed,
          limit: Math.max(ids.length, 1),
          includeArchived: true,
          scopeIDs: ids,
          snippetLimit,
        })
        .then((value) => {
          if (cancelled) return;
          setResult(value as ThreadSearchResult);
          setSettledQuery(trimmed);
        })
        .catch(() => {
          if (cancelled) return;
          setResult({ orderedIDs: [], totalCount: 0 });
          setSettledQuery(trimmed);
        });
    }, debounceMs);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [scopeKey, trimmed, debounceMs, snippetLimit, indexRevision]);
  return { result, isReady: trimmed !== "" && settledQuery === trimmed };
}

function ArchiveSnippet(props: { threadId: string; query: string }) {
  const trimmed = props.query.trim();
  const indexRevision = useThreadSearchIndexRevision();
  const [loaded, setLoaded] = useState<{ query: string; snippet: string | null }>({ query: "", snippet: null });
  useEffect(() => {
    if (!trimmed) {
      setLoaded({ query: "", snippet: null });
      return;
    }
    let cancelled = false;
    void api()
      .invoke("threads:search-snippet", { threadId: props.threadId, query: trimmed })
      .then((value) => {
        if (cancelled) return;
        const snippet = (value as { snippet?: unknown }).snippet;
        setLoaded({ query: trimmed, snippet: typeof snippet === "string" && snippet.trim() ? snippet : null });
      })
      .catch(() => {
        if (!cancelled) setLoaded({ query: trimmed, snippet: null });
      });
    return () => {
      cancelled = true;
    };
  }, [props.threadId, trimmed, indexRevision]);
  const snippet = trimmed && loaded.query === trimmed ? loaded.snippet : null;
  if (!snippet) return null;
  return <span className="storage-snippet">{snippet}</span>;
}

export function ArchiveSection(props: {
  threads: ChatThread[];
  projects: Project[];
  settings: Settings;
}): React.JSX.Element {
  const t = useT();
  // Frozen consumePendingArchiveSearchQuery: the palette's "Show all archived
  // matches" handoff seeds this search exactly once per navigation. The peek
  // keeps the initializer pure under StrictMode replay; the revision effect
  // performs the destructive consume, including when Settings was already open.
  const navigationRevision = useSyncExternalStore(
    subscribeArchiveSearchNavigation,
    archiveSearchNavigationRevision,
    archiveSearchNavigationRevision,
  );
  const [query, setQuery] = useState(() => peekPendingArchiveSearchQuery() ?? "");
  useEffect(() => {
    const pending = consumePendingArchiveSearchQuery();
    if (pending !== null) setQuery((current) => (current === pending ? current : pending));
  }, [navigationRevision]);
  const [chatType, setChatType] = useState<ChatType>("all");
  const [project, setProject] = useState<ProjectScope>("all");
  const [armedId, setArmedId] = useState<string | null>(null);
  const [armedAll, setArmedAll] = useState(false);
  const confirmDelete = props.settings.confirmBeforeDeleting !== false;

  const archived = useMemo(
    () =>
      props.threads
        .filter((th) => th.isArchived)
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [props.threads],
  );

  // Frozen ArchiveFilter.projects(in:from:) — only projects that actually
  // appear in the archive, sorted by name.
  const known = useMemo(() => {
    const ids = new Set(
      archived.map((th) => th.projectId).filter((id): id is string => !!id),
    );
    return props.projects
      .filter((p) => ids.has(p.id))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [archived, props.projects]);

  const knownIds = useMemo(() => new Set(known.map((p) => p.id)), [known]);
  const scopeOf = (th: ChatThread): ProjectScope =>
    th.projectId && knownIds.has(th.projectId) ? th.projectId : "none";

  const search = query.trim();
  const { result: bodyResult, isReady: bodyReady } = useArchiveBodySearch(archived, query, 200, 0);
  const bodyMatchedIDs = useMemo(
    () => new Set(search && bodyReady ? bodyResult.orderedIDs : []),
    [search, bodyReady, bodyResult.orderedIDs],
  );
  const isActive = search !== "" || chatType !== "all" || project !== "all";
  const visible = useMemo(
    () =>
      archived.filter((th) => {
        const isHead = !!th.hydraHead;
        if (chatType !== "all" && (chatType === "heads") !== isHead) return false;
        if (project !== "all" && scopeOf(th) !== project) return false;
        if (search && !archiveMetadataMatches(th, search, t) && !bodyMatchedIDs.has(th.id)) return false;
        return true;
      }),
    [archived, chatType, project, search, bodyMatchedIDs, knownIds, t],
  );

  const groups = useMemo(() => {
    const by = new Map<ProjectScope, ChatThread[]>();
    for (const th of visible) {
      const s = scopeOf(th);
      const arr = by.get(s) ?? [];
      arr.push(th);
      by.set(s, arr);
    }
    const ordered: { scope: ProjectScope; title: string; rows: ChatThread[] }[] = [];
    for (const p of known) {
      const rows = by.get(p.id);
      if (rows?.length) ordered.push({ scope: p.id, title: p.name, rows });
    }
    const none = by.get("none");
    if (none?.length) ordered.push({ scope: "none", title: t("No project"), rows: none });
    return ordered;
  }, [visible, known, knownIds, t]);

  const deleteAllLabel = isActive
    ? t("Delete matching chats (%lld)").replace("%lld", String(visible.length))
    : t("Delete all archived chats (%lld)").replace("%lld", String(visible.length));

  return (
    <div className="archive-section" data-testid="archive-section">
      <div className="archive-chrome">
        <ChromeTextInput
          type="search"
          className="archive-search"
          placeholder={t("Search archived chats")}
          aria-label={t("Search archived chats")}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <ChromeButton
          destructive
          className="archive-delete-all"
          disabled={visible.length === 0}
          data-armed={armedAll ? "true" : "false"}
          onClick={() => {
            if (!armedAll) {
              setArmedAll(true);
              return;
            }
            setArmedAll(false);
            tryCall("threads:delete-archived", { ids: visible.map((th) => th.id) });
          }}
          onBlur={() => setArmedAll(false)}
        >
          {armedAll
            ? isActive
              ? t("Delete matching archived chats?")
              : t("Delete all archived threads?")
            : deleteAllLabel}
        </ChromeButton>
      </div>
      <div className="archive-filters" role="group">
        <ChromeSelect
          className="archive-picker"
          aria-label={t("Chat type")}
          value={chatType}
          onChange={(e) => setChatType(e.target.value as ChatType)}
        >
          <option value="all">{t("All chats")}</option>
          <option value="heads">{t("Sub-agents")}</option>
          <option value="chats">{t("Chats")}</option>
        </ChromeSelect>
        <ChromeSelect
          className="archive-picker"
          aria-label={t("Project")}
          value={project}
          onChange={(e) => setProject(e.target.value)}
        >
          <option value="all">{t("All projects")}</option>
          {known.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
          <option value="none">{t("No project")}</option>
        </ChromeSelect>
      </div>
      {groups.length === 0 && <p className="archive-empty">{t("No matching chats")}</p>}
      {groups.map((g) => (
        <ChromeCard className="archive-group" key={g.scope} data-scope={g.scope === "none" ? "none" : "project"}>
          <div className="archive-group-head">
            <span className="archive-group-title">{g.title}</span>
            <span className="archive-group-count">
              {t("%lld chats").replace("%lld", String(g.rows.length))}
            </span>
          </div>
          {g.rows.map((th, rowIndex) => (
            <Fragment key={th.id}>
            {rowIndex > 0 && <ChromeRowDivider />}
            <ChromeRow
              className="archive-row"
              title={<span className="archive-row-title" title={archiveThreadTitle(th, t)}>{archiveThreadTitle(th, t)}</span>}
              detail={
                <>
                  <span>
                    {archiveDateTime(th.updatedAt)}
                  </span>
                  {bodyReady && bodyMatchedIDs.has(th.id) && <ArchiveSnippet threadId={th.id} query={search} />}
                </>
              }
              control={<>
              {armedId === th.id ? (
                <ChromeButton destructive
                  className="icon-btn danger-arm"
                  autoFocus
                  onBlur={() => setArmedId(null)}
                  onClick={() => {
                    setArmedId(null);
                    tryCall("threads:delete", { id: th.id });
                  }}
                >
                  {t("Delete")}?
                </ChromeButton>
              ) : (
                <span className="row-actions">
                  <ChromeButton iconOnly
                    className="icon-btn"
                    title={t("Restore thread")}
                    aria-label={`${t("Restore thread")}: ${archiveThreadTitle(th, t)}`}
                    onClick={() => tryCall("threads:unarchive", { id: th.id })}
                  >
                    ↺
                  </ChromeButton>
                  <ChromeButton iconOnly
                    className="icon-btn"
                    title={t("Delete thread")}
                    aria-label={`${t("Delete thread")}: ${archiveThreadTitle(th, t)}`}
                    onClick={() =>
                      confirmDelete ? setArmedId(th.id) : tryCall("threads:delete", { id: th.id })
                    }
                  >
                    ×
                  </ChromeButton>
                </span>
              )}
              </>}
            />
            </Fragment>
          ))}
        </ChromeCard>
      ))}
    </div>
  );
}
