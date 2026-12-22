// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-18.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Ported from Tivano v3.4.0 (tag v3.4.0):
//   Tivano/App/Views/Palette/CommandPalette.swift
//   Tivano/Core/Support/SearchTokenizer.swift
// The frozen palette is a 600px top search surface: recent chats first when
// empty; while typing, matching actions, body-aware chat hits, project-create
// rows, archived hits and a bounded archived fold. SF Symbols become inline
// DOM/SVG glyphs on Windows and shortcut labels use Ctrl-first chords.

import { useEffect, useMemo, useRef, useState } from "react";
import type { ChatThread, Project, Snapshot } from "../../shared/types";
import { chordLabel, effectiveChord, type ShortcutCommandId } from "../../shared/shortcuts";
import { callApi } from "../client";
import { useT } from "../locale";
import { threadDisplayTitle } from "../threadTitle";
import { ChromeTextInput } from "./ChromeControls";
import { archiveMetadataMatches } from "./ArchiveSection";
import { useThreadSearchIndexRevision } from "./useThreadSearchIndexRevision";
import { handoffArchivedChatsSearch } from "../archivedSearchNavigation";
import type { SettingsPageId } from "./SettingsModal";

type IconKind =
  | "search"
  | "chat"
  | "plus-chat"
  | "folder"
  | "folder-plus"
  | "branch"
  | "terminal"
  | "changes"
  | "archive"
  | "settings";

interface Item {
  id: string;
  title: string;
  subtitle?: string | undefined;
  kind: "action" | "thread" | "project" | "archived" | "archive-fold";
  icon: IconKind;
  projectIcon?: string | undefined;
  shortcut?: string | undefined;
  run: () => void;
}

const CAP = 12;
const EMPTY_SEARCH = { query: "", orderedIDs: [] as string[], snippets: {} as Record<string, string> };
const norm = (s: string) => s.trim().toLowerCase();

function Icon(props: { kind: IconKind; projectIcon?: string | undefined }) {
  if (props.projectIcon) return <span className="palette-project-icon">{props.projectIcon}</span>;
  const paths: Record<IconKind, string> = {
    search: "M7 2.8a4.2 4.2 0 1 0 0 8.4 4.2 4.2 0 0 0 0-8.4Zm3.3 7.5 3 3",
    chat: "M3.2 4.2c0-1 .8-1.8 1.8-1.8h6c1 0 1.8.8 1.8 1.8v4c0 1-.8 1.8-1.8 1.8H7.2l-3 2.5v-2.2c-.6-.3-1-.9-1-1.6v-4.5Z",
    "plus-chat": "M3.2 4.2c0-1 .8-1.8 1.8-1.8h6c1 0 1.8.8 1.8 1.8v4c0 1-.8 1.8-1.8 1.8H7.2l-3 2.5v-2.2c-.6-.3-1-.9-1-1.6v-4.5ZM8 5v3M6.5 6.5h3",
    folder: "M2.2 4.3c0-.7.6-1.3 1.3-1.3h2.5l1.2 1.4h6.1c.4 0 .7.3.7.7v6.3c0 .7-.6 1.3-1.3 1.3H3.5c-.7 0-1.3-.6-1.3-1.3V4.3Z",
    "folder-plus": "M2.2 4.3c0-.7.6-1.3 1.3-1.3h2.5l1.2 1.4h6.1c.4 0 .7.3.7.7v6.3c0 .7-.6 1.3-1.3 1.3H3.5c-.7 0-1.3-.6-1.3-1.3V4.3ZM8 6.2v4M6 8.2h4",
    branch: "M4 2.7a1.3 1.3 0 1 0 .1 2.6A1.3 1.3 0 0 0 4 2.7Zm0 8a1.3 1.3 0 1 0 .1 2.6 1.3 1.3 0 0 0-.1-2.6Zm8-7a1.3 1.3 0 1 0 .1 2.6 1.3 1.3 0 0 0-.1-2.6ZM4 5.3v5.4m8-4.4c0 3-3.1 3.7-5.2 4.1",
    terminal: "M3.2 3h9.6c.7 0 1.2.5 1.2 1.2v7.6c0 .7-.5 1.2-1.2 1.2H3.2c-.7 0-1.2-.5-1.2-1.2V4.2c0-.7.5-1.2 1.2-1.2Zm1.6 3 2 2-2 2m3.4 0h3",
    changes: "M5 3v10M2.7 5.3 5 3l2.3 2.3M11 13V3m-2.3 7.7L11 13l2.3-2.3",
    archive: "M2.7 3h10.6c.4 0 .7.3.7.7v2.1H2V4c0-.4.3-.7.7-.7ZM3.5 5.8v5.7c0 .7.6 1.3 1.3 1.3h6.4c.7 0 1.3-.6 1.3-1.3V5.8M6.4 8h3.2",
    settings: "M8 6.2A1.8 1.8 0 1 0 8 9.8 1.8 1.8 0 0 0 8 6.2Zm0-4v1.6m0 8.4v1.6M2.2 8h1.6m8.4 0h1.6M3.9 3.9 5 5m6 6 1.1 1.1M12.1 3.9 11 5M5 11l-1.1 1.1",
  };
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d={paths[props.kind]} stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function CommandPalette(props: {
  snapshot: Snapshot;
  selectedThreadId: string | null;
  onClose: () => void;
  onToggleDock: (name: "terminal" | "git") => void;
  onToggleChanges?: () => void;
  onArchiveThread: (id: string) => void;
  onOpenSettings: (page?: SettingsPageId) => void;
}): React.JSX.Element {
  const t = useT();
  const { snapshot, selectedThreadId } = props;
  const [query, setQuery] = useState("");
  const [selection, setSelection] = useState(0);
  const [activeSearch, setActiveSearch] = useState(EMPTY_SEARCH);
  const [archivedSearch, setArchivedSearch] = useState(EMPTY_SEARCH);
  const inputRef = useRef<HTMLInputElement>(null);
  const searchIndexRevision = useThreadSearchIndexRevision();

  useEffect(() => {
    inputRef.current?.focus();
  }, []);
  useEffect(() => setSelection(0), [query]);

  const selected = snapshot.threads.find((x) => x.id === selectedThreadId) ?? null;
  const projectsById = useMemo(() => new Map(snapshot.projects.map((p) => [p.id, p])), [snapshot.projects]);
  const activeCandidates = useMemo(
    () =>
      snapshot.threads
        .filter((th) => !th.isArchived && !th.isInPanel && !th.hydraHead)
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [snapshot.threads],
  );
  const archivedCandidates = useMemo(
    () =>
      snapshot.threads
        .filter((th) => th.isArchived && !th.isInPanel && !th.hydraHead)
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [snapshot.threads],
  );
  const activeCandidatesById = useMemo(
    () => new Map(activeCandidates.map((th) => [th.id, th])),
    [activeCandidates],
  );
  const archivedCandidatesById = useMemo(
    () => new Map(archivedCandidates.map((th) => [th.id, th])),
    [archivedCandidates],
  );
  const allArchivedThreads = useMemo(
    () => snapshot.threads.filter((th) => th.isArchived),
    [snapshot.threads],
  );

  const queryText = query.trim();
  const needle = norm(query);
  useEffect(() => {
    if (!queryText) {
      setActiveSearch(EMPTY_SEARCH);
      setArchivedSearch(EMPTY_SEARCH);
      return;
    }
    const activeScope = activeCandidates.map((th) => th.id);
    const archivedScope = allArchivedThreads.map((th) => th.id);
    if (activeScope.length === 0 && archivedScope.length === 0) {
      setActiveSearch({ ...EMPTY_SEARCH, query: queryText });
      setArchivedSearch({ ...EMPTY_SEARCH, query: queryText });
      return;
    }
    let alive = true;
    const timer = setTimeout(() => {
      const read = (res: unknown): Omit<typeof EMPTY_SEARCH, "query"> => {
        const typed = res as { orderedIDs?: string[]; snippets?: Record<string, string> };
        return {
          orderedIDs: Array.isArray(typed.orderedIDs) ? typed.orderedIDs : [],
          snippets: typed.snippets ?? {},
        };
      };
      void Promise.all([
        activeScope.length
          ? callApi("threads:search", {
              query: queryText,
              limit: CAP,
              scopeIDs: activeScope,
              snippetLimit: 10,
            })
          : Promise.resolve(null),
        archivedScope.length
          ? callApi("threads:search", {
              query: queryText,
              limit: Math.max(archivedScope.length, 1),
              scopeIDs: archivedScope,
              snippetLimit: 4,
            })
          : Promise.resolve(null),
      ])
        .then(([active, archived]) => {
          if (!alive) return;
          setActiveSearch({ ...(active ? read(active) : EMPTY_SEARCH), query: queryText });
          setArchivedSearch({ ...(archived ? read(archived) : EMPTY_SEARCH), query: queryText });
        })
        .catch(() => {
          if (!alive) return;
          setActiveSearch({ ...EMPTY_SEARCH, query: queryText });
          setArchivedSearch({ ...EMPTY_SEARCH, query: queryText });
        });
    }, 80);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [queryText, activeCandidates, allArchivedThreads, searchIndexRevision]);

  const shortcut = (id: ShortcutCommandId): string | undefined => {
    const isDarwin = window.tivano?.platform === "darwin";
    const chord = effectiveChord(id, snapshot.settings.shortcuts, isDarwin);
    return chord ? chordLabel(chord, isDarwin) : undefined;
  };

  const selectThread = (id: string) => void callApi("threads:select", { id });
  const createInProject = (project: Project) => {
    void callApi("threads:create", { projectId: project.id }).then((res) => {
      selectThread((res as { id: string }).id);
    });
  };

  const items = useMemo<Item[]>(() => {
    const actions: Item[] = [
      {
        id: "new-thread", kind: "action", icon: "plus-chat", title: t("New thread"), shortcut: shortcut("newThread"),
        run: () => {
          void callApi("threads:create", { projectId: selected?.projectId ?? null, locationDefault: true })
            .then((res) => selectThread((res as { id: string }).id));
        },
      },
      {
        id: "add-project", kind: "action", icon: "folder-plus", title: t("Add project"), shortcut: shortcut("addProject"),
        run: () => void callApi("projects:open-directory", {}),
      },
    ];
    if (selected?.projectId) {
      actions.splice(1, 0, {
        id: "new-worktree", kind: "action", icon: "branch", title: t("New thread in worktree"), shortcut: shortcut("newWorktreeThread"),
        run: () => {
          void callApi("threads:create", {
            projectId: selected.projectId,
            applyWorkspaceDefault: false,
          }).then((res) => {
            const tid = (res as { id: string }).id;
            void callApi("threads:select", { id: tid })
              .then(() => callApi("threads:create-worktree", { threadId: tid }));
          });
        },
      });
    }
    if (selected) {
      actions.push(
        {
          id: "terminal", kind: "action", icon: "terminal", title: t("Toggle terminal"), shortcut: shortcut("toggleTerminal"),
          run: () => props.onToggleDock("terminal"),
        },
        {
          id: "changes", kind: "action", icon: "changes", title: t("Toggle changes"), shortcut: shortcut("toggleChanges"),
          run: () => (props.onToggleChanges ? props.onToggleChanges() : props.onToggleDock("git")),
        },
      );
      if (!selected.isArchived) {
        actions.push({
          id: "archive-thread", kind: "action", icon: "archive", title: t("Archive thread"), shortcut: shortcut("archiveThreadDirect"),
          run: () => props.onArchiveThread(selected.id),
        });
      }
    }
    actions.push({
      id: "settings", kind: "action", icon: "settings", title: t("Settings"), shortcut: shortcut("openSettings"),
      run: () => props.onOpenSettings(),
    });

    const effectiveActiveSearch = activeSearch.query === queryText ? activeSearch : EMPTY_SEARCH;
    const effectiveArchivedSearch = archivedSearch.query === queryText ? archivedSearch : EMPTY_SEARCH;

    // Frozen row subtitles: archived rows always carry their snippet when one
    // was prefetched; active rows only carry a snippet when the body — not
    // the title — put them in the result set.
    const threadRow = (th: ChatThread, archived = false, withSnippet = true): Item => {
      const project = th.projectId ? projectsById.get(th.projectId) : undefined;
      const projectName = project?.name;
      const snippet = withSnippet
        ? (archived ? effectiveArchivedSearch.snippets : effectiveActiveSearch.snippets)[th.id]?.trim()
        : undefined;
      const base = projectName ?? t("Task");
      return {
        id: `${archived ? "archived" : "thread"}-${th.id}`,
        kind: archived ? "archived" : "thread",
        icon: archived ? "archive" : "chat",
        title: threadDisplayTitle(th.title, t),
        subtitle: archived
          ? snippet
            ? `${t("Archived")} · ${snippet}`
            : projectName
              ? `${t("Archived")} · ${projectName}`
              : t("Archived")
          : snippet && projectName
            ? `${projectName} · ${snippet}`
            : snippet || base,
        shortcut: undefined,
        run: () => {
          if (archived) void callApi("threads:unarchive", { id: th.id }).then(() => selectThread(th.id));
          else selectThread(th.id);
        },
      };
    };

    if (!needle) {
      return [
        ...activeCandidates.slice(0, 6).map((th) => threadRow(th)),
        ...actions,
      ].slice(0, CAP);
    }

    const matchingActions = actions.filter((a) => a.title.toLowerCase().includes(needle));
    const projects = snapshot.projects
      .filter((project) => project.name.toLowerCase().includes(needle))
      .slice(0, CAP)
      .map((project) => ({
        id: `project-${project.id}`,
        kind: "project" as const,
        icon: "folder" as const,
        projectIcon: project.icon,
        title: t("New thread in %@", project.name),
        subtitle: project.directory,
        run: () => createInProject(project),
      }));

    const titleActive = activeCandidates.filter((th) => threadDisplayTitle(th.title, t).toLowerCase().includes(needle));
    const seenActive = new Set(titleActive.map((th) => th.id));
    const activeRows = titleActive.map((th) => threadRow(th, false, false));
    for (const id of effectiveActiveSearch.orderedIDs) {
      const th = activeCandidatesById.get(id);
      if (!th || !seenActive.add(id)) continue;
      activeRows.push(threadRow(th));
    }
    const activeLimit = projects.length ? 10 : CAP;
    const limitedActiveRows = activeRows.slice(0, activeLimit);
    const primary = [...matchingActions, ...limitedActiveRows, ...projects];

    const titleArchived = archivedCandidates.filter((th) => threadDisplayTitle(th.title, t).toLowerCase().includes(needle));
    const seenArchived = new Set(titleArchived.map((th) => th.id));
    const matchedArchived = [...titleArchived];
    for (const id of effectiveArchivedSearch.orderedIDs) {
      const th = archivedCandidatesById.get(id);
      if (!th || !seenArchived.add(id)) continue;
      matchedArchived.push(th);
    }

    const allMatchedArchivedIDs = new Set(effectiveArchivedSearch.orderedIDs);
    for (const id of seenArchived) allMatchedArchivedIDs.add(id);
    for (const thread of allArchivedThreads) {
      if (archiveMetadataMatches(thread, queryText, t)) allMatchedArchivedIDs.add(thread.id);
    }
    const totalArchivedMatches = allMatchedArchivedIDs.size;

    const maxDirectArchived = 3;
    const maxArchivedAreaWhenCrowded = 3;
    const candidateDirectCount = Math.min(matchedArchived.length, maxDirectArchived);
    const desiredArchivedRows =
      totalArchivedMatches === 0
        ? 0
        : totalArchivedMatches > candidateDirectCount
          ? candidateDirectCount + 1
          : candidateDirectCount;
    const archivedBudget =
      primary.length + desiredArchivedRows <= CAP
        ? desiredArchivedRows
        : Math.min(desiredArchivedRows, maxArchivedAreaWhenCrowded);
    const shownPrimary = primary.slice(0, CAP - archivedBudget);
    const remainingForArchived = CAP - shownPrimary.length;

    let shownArchivedThreads: ChatThread[] = [];
    let needsFoldRow = false;
    if (totalArchivedMatches > 0 && remainingForArchived > 0) {
      if (totalArchivedMatches <= Math.min(matchedArchived.length, Math.min(maxDirectArchived, remainingForArchived))) {
        shownArchivedThreads = matchedArchived.slice(0, totalArchivedMatches);
      } else {
        const directLimit = Math.min(maxDirectArchived, Math.max(0, remainingForArchived - 1));
        shownArchivedThreads = matchedArchived.slice(0, directLimit);
        needsFoldRow = totalArchivedMatches > shownArchivedThreads.length;
      }
    }

    const rows: Item[] = [
      ...shownPrimary,
      ...shownArchivedThreads.map((th) => threadRow(th, true)),
    ];
    if (needsFoldRow) {
      rows.push({
        id: "show-all-archived-matches",
        kind: "archive-fold",
        icon: "archive",
        title: t("Show all %@ archived matches", String(totalArchivedMatches)),
        run: () => {
          handoffArchivedChatsSearch(queryText);
          props.onOpenSettings("storage");
        },
      });
    }
    return rows;
  }, [
    activeCandidates,
    activeCandidatesById,
    activeSearch,
    archivedCandidates,
    archivedCandidatesById,
    archivedSearch,
    allArchivedThreads,
    needle,
    projectsById,
    props,
    queryText,
    selected,
    snapshot.projects,
    t,
  ]);

  const run = () => {
    const item = items[selection];
    if (!item) return;
    props.onClose();
    item.run();
  };

  return (
    <div className="palette-backdrop" onClick={props.onClose} role="presentation">
      <div className="palette" role="dialog" aria-label={t("Command palette")} onClick={(e) => e.stopPropagation()}>
        <div className="palette-input">
          <span className="palette-input-icon"><Icon kind="search" /></span>
          <ChromeTextInput
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("Search threads, projects and actions")}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setSelection((s) => Math.min(items.length - 1, s + 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setSelection((s) => Math.max(0, s - 1));
              } else if (e.key === "Enter") {
                e.preventDefault();
                run();
              } else if (e.key === "Escape") {
                e.preventDefault();
                props.onClose();
              }
            }}
          />
        </div>
        {items.length === 0 ? (
          <div className="palette-empty">{t("Nothing matches “%@”", query)}</div>
        ) : (
          <div className="palette-list">
            {items.map((item, index) => (
              <div
                key={item.id}
                className={`palette-row palette-item ${index === selection ? "sel" : ""}`}
                data-selects-thread={item.kind === "thread" || item.kind === "project" || item.kind === "archived" ? "true" : undefined}
                onMouseEnter={() => setSelection(index)}
                onClick={() => {
                  setSelection(index);
                  props.onClose();
                  item.run();
                }}
              >
                <span className="palette-icon"><Icon kind={item.icon} projectIcon={item.projectIcon} /></span>
                <span className="palette-main">
                  <span className="palette-title">{item.title}</span>
                  {item.subtitle ? <span className="palette-subtitle">{item.subtitle}</span> : null}
                </span>
                {item.shortcut ? <kbd className="palette-shortcut">{item.shortcut}</kbd> : null}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
