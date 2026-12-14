// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-13.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-21 chat mention matching, translated from Tivano macOS v3.2.2
// Tivano/App/Views/Composer/ComposerContextPopover.swift (matchingThreads).

import type { ChatThread, Project } from "./types";

export interface QuickChatThreadMatch {
  thread: ChatThread;
  detail: string;
}

export interface QuickChatMatchLabels {
  standalone: string;
  running: string;
  oneTurn: string;
  manyTurns: (count: number) => string;
  newThread: string;
}

const STANDALONE_SEARCH_KEYWORDS = [
  "standalone",
  "standalone chat",
  "standalone chats",
  "独立对话",
  "独立会话",
  "项目外",
  "项目外对话",
];

const NEW_THREAD_TITLE = "New thread";
const RECENT_PREFERRED_WINDOW_MS = 12 * 60 * 60 * 1000;

function displayTitle(thread: ChatThread, labels: QuickChatMatchLabels): string {
  return thread.title === NEW_THREAD_TITLE ? labels.newThread : thread.title;
}

export function isReferenceableQuickChatThread(thread: ChatThread, excludingThreadId?: string | null): boolean {
  if (thread.id === excludingThreadId || thread.isInPanel === true || thread.hydraHead) return false;
  const trimmedTitle = thread.title.trim();
  // ChatThread.lastStatus does not exist as a separate persisted field in
  // the Windows store. A user message or a turn record is the same evidence
  // that the abandoned first-send state is no longer a sterile untitled row.
  const hasLifecycleEvidence = thread.turn !== null || thread.messages.some((m) => m.role === "user");
  if (
    thread.hasStartedTurn !== true &&
    (trimmedTitle.length === 0 || (thread.title === NEW_THREAD_TITLE && !hasLifecycleEvidence))
  )
    return false;
  return true;
}

function matchesStandaloneKeyword(needle: string, localizedStandalone: string): boolean {
  const keywords = [...STANDALONE_SEARCH_KEYWORDS, localizedStandalone.toLowerCase()];
  if (keywords.includes(needle)) return true;
  const ascii = Array.from(needle).every((ch) => (ch.codePointAt(0) ?? 0) <= 0x7f);
  const minPrefixLength = ascii ? 4 : 2;
  if (Array.from(needle).length < minPrefixLength) return false;
  return keywords.some((keyword) => keyword.startsWith(needle));
}

function finishedTurnCount(thread: ChatThread): number {
  const turnIds = new Set<string>();
  let assistantMessages = 0;
  for (const message of thread.messages) {
    if (message.role !== "assistant") continue;
    assistantMessages += 1;
    if (message.turnId) turnIds.add(message.turnId);
  }
  if (turnIds.size > 0) return turnIds.size;
  return assistantMessages;
}

function compareThreads(
  lhs: ChatThread,
  rhs: ChatThread,
  isRecentPreferred: (thread: ChatThread) => boolean,
): number {
  if (lhs.updatedAt !== rhs.updatedAt) return rhs.updatedAt - lhs.updatedAt;
  const lhsPreferred = isRecentPreferred(lhs);
  const rhsPreferred = isRecentPreferred(rhs);
  if (lhsPreferred !== rhsPreferred) return lhsPreferred ? -1 : 1;
  return lhs.id < rhs.id ? -1 : lhs.id > rhs.id ? 1 : 0;
}

function cleanedSnippet(text: string, needle: string): string | null {
  const lower = text.toLowerCase();
  const at = lower.indexOf(needle);
  if (at < 0) return null;
  const start = Math.max(0, at - 48);
  const end = Math.min(text.length, at + needle.length + 96);
  const collapsed = text
    .slice(start, end)
    .replace(/[\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!collapsed) return null;
  return `${start > 0 ? "…" : ""}${collapsed}${end < text.length ? "…" : ""}`;
}

function contentSnippet(thread: ChatThread, needle: string): string | null {
  for (const message of thread.messages) {
    if (!message.content) continue;
    const snippet = cleanedSnippet(message.content, needle);
    if (snippet) return snippet;
  }
  return null;
}

/** Frozen ComposerContextPopover.matchingThreads. `preferredProjectId` is the
 *  Quick Chat/new-thread preview affiliation; `limit` is the menu's chat-row
 *  budget. Windows keeps message content in the thread snapshot rather than a
 *  separate FTS index, so content hits are ordered by the same recency tie
 *  breakers while preserving the frozen title/category/content quotas. */
export function matchingQuickChatThreads(opts: {
  query: string;
  threads: readonly ChatThread[];
  projects: readonly Project[];
  excludingThreadId?: string | null;
  preferredProjectId?: string | null;
  limit?: number;
  labels: QuickChatMatchLabels;
  now?: number;
}): QuickChatThreadMatch[] {
  const limit = opts.limit ?? 10;
  if (limit <= 0) return [];
  const candidates = opts.threads.filter((thread) =>
    isReferenceableQuickChatThread(thread, opts.excludingThreadId ?? null),
  );
  if (candidates.length === 0) return [];

  const projectsById = new Map(opts.projects.map((project) => [project.id, project]));
  const now = opts.now ?? Date.now();
  const baseDetail = (thread: ChatThread): string => {
    const parts: string[] = [];
    if (thread.projectId) {
      const projectName = projectsById.get(thread.projectId)?.name;
      if (projectName) parts.push(projectName);
    } else {
      parts.push(opts.labels.standalone);
    }
    const isRunning = thread.turn?.status === "running" || thread.turn?.status === "waiting-approval";
    if (isRunning) parts.push(opts.labels.running);
    else {
      const turns = finishedTurnCount(thread);
      if (turns > 0) parts.push(turns === 1 ? opts.labels.oneTurn : opts.labels.manyTurns(turns));
    }
    return parts.join(" · ");
  };

  const preferredProjectId = opts.preferredProjectId ?? null;
  const isRecentPreferred = (thread: ChatThread): boolean =>
    !!preferredProjectId &&
    thread.projectId === preferredProjectId &&
    now - thread.updatedAt <= RECENT_PREFERRED_WINDOW_MS;
  const byRecency = (lhs: ChatThread, rhs: ChatThread) => compareThreads(lhs, rhs, isRecentPreferred);

  const trimmedQuery = opts.query.trim();
  if (!trimmedQuery) {
    const sorted = [...candidates].sort(byRecency);
    if (preferredProjectId && limit >= 2) {
      const totalPreferred = sorted.filter((thread) => thread.projectId === preferredProjectId).length;
      const totalExternal = sorted.length - totalPreferred;
      if (totalPreferred > 0 && totalExternal > 0) {
        const preferredQuota = Math.min(totalPreferred, Math.max(1, Math.floor(limit / 4)));
        const externalQuota = Math.min(totalExternal, Math.max(1, Math.floor(limit / 4)));
        const maxNonPreferred = Math.max(0, limit - preferredQuota);
        const maxPreferred = Math.max(0, limit - externalQuota);
        const selected: ChatThread[] = [];
        let preferredCount = 0;
        let nonPreferredCount = 0;
        for (const thread of sorted) {
          if (selected.length >= limit) break;
          if (thread.projectId === preferredProjectId) {
            if (preferredCount >= maxPreferred) continue;
            selected.push(thread);
            preferredCount += 1;
          } else {
            if (nonPreferredCount >= maxNonPreferred) continue;
            selected.push(thread);
            nonPreferredCount += 1;
          }
        }
        return selected.map((thread) => ({ thread, detail: baseDetail(thread) }));
      }
    }
    return sorted.slice(0, limit).map((thread) => ({ thread, detail: baseDetail(thread) }));
  }

  const needle = trimmedQuery.toLowerCase();
  const isStandaloneQuery = matchesStandaloneKeyword(needle, opts.labels.standalone);
  const metadataMatches: { thread: ChatThread; score: number; matchedTitle: boolean }[] = [];
  for (const thread of candidates) {
    const display = displayTitle(thread, opts.labels).toLowerCase();
    const raw = thread.title.toLowerCase();
    const projectName = thread.projectId
      ? (projectsById.get(thread.projectId)?.name.toLowerCase() ?? "")
      : "";
    if (display.startsWith(needle) || raw.startsWith(needle)) {
      metadataMatches.push({ thread, score: 0, matchedTitle: true });
    } else if (display.includes(needle) || raw.includes(needle)) {
      metadataMatches.push({ thread, score: 1, matchedTitle: true });
    } else if (!thread.projectId && isStandaloneQuery) {
      metadataMatches.push({ thread, score: 1, matchedTitle: false });
    } else if (projectName && projectName.startsWith(needle)) {
      metadataMatches.push({ thread, score: 1, matchedTitle: false });
    } else if (projectName && projectName.includes(needle)) {
      metadataMatches.push({ thread, score: 2, matchedTitle: false });
    }
  }
  metadataMatches.sort((lhs, rhs) => {
    if (lhs.score !== rhs.score) return lhs.score - rhs.score;
    return compareThreads(lhs.thread, rhs.thread, isRecentPreferred);
  });

  const contentHits = new Map<string, string>();
  const orderedContentIds: string[] = [];
  for (const thread of [...candidates].sort(byRecency)) {
    if (orderedContentIds.length >= limit) break;
    const snippet = contentSnippet(thread, needle);
    if (!snippet) continue;
    contentHits.set(thread.id, snippet);
    orderedContentIds.push(thread.id);
  }

  const results: QuickChatThreadMatch[] = [];
  const seen = new Set<string>();
  const titleMatches = metadataMatches.filter((entry) => entry.matchedTitle);
  const categoryMatches = metadataMatches.filter((entry) => !entry.matchedTitle);
  const detailFor = (thread: ChatThread): string => contentHits.get(thread.id) ?? baseDetail(thread);

  for (const entry of titleMatches) {
    if (results.length >= limit) break;
    if (seen.has(entry.thread.id)) continue;
    seen.add(entry.thread.id);
    results.push({ thread: entry.thread, detail: baseDetail(entry.thread) });
  }

  const contentOnlyFtsCount = orderedContentIds.filter(
    (id) => !seen.has(id) && !categoryMatches.some((entry) => entry.thread.id === id),
  ).length;
  const remainingAfterTitles = Math.max(0, limit - results.length);
  const reservedForContent = Math.min(contentOnlyFtsCount, Math.max(1, Math.floor((remainingAfterTitles + 1) / 2)));
  const categoryBudget = Math.max(0, remainingAfterTitles - reservedForContent);

  let addedCategoryCount = 0;
  const deferredCategoryMatches: typeof categoryMatches = [];
  for (const entry of categoryMatches) {
    if (addedCategoryCount < categoryBudget) {
      if (results.length >= limit || seen.has(entry.thread.id)) continue;
      seen.add(entry.thread.id);
      results.push({ thread: entry.thread, detail: detailFor(entry.thread) });
      addedCategoryCount += 1;
    } else {
      deferredCategoryMatches.push(entry);
    }
  }

  for (const threadId of orderedContentIds) {
    if (results.length >= limit) break;
    if (seen.has(threadId)) continue;
    const thread = candidates.find((candidate) => candidate.id === threadId);
    if (!thread) continue;
    seen.add(threadId);
    results.push({ thread, detail: detailFor(thread) });
  }

  for (const entry of deferredCategoryMatches) {
    if (results.length >= limit) break;
    if (seen.has(entry.thread.id)) continue;
    seen.add(entry.thread.id);
    results.push({ thread: entry.thread, detail: detailFor(entry.thread) });
  }

  return results;
}

/** Frozen ComposerContextPopover overview top-up. The first unfiltered search
 * runs over every referenceable thread; when it misses one of the three scope
 * families, the popover performs a separate unfiltered scoped search and
 * appends those hits rather than leaving the family out of the overview. */
export function topUpQuickChatOverviewThreads(opts: {
  threads: readonly ChatThread[];
  projects: readonly Project[];
  excludingThreadId?: string | null;
  preferredProjectId?: string | null;
  limit?: number;
  topUpLimit?: number;
  labels: QuickChatMatchLabels;
  now?: number;
  otherProjectIds?: readonly string[];
}): QuickChatThreadMatch[] {
  const limit = opts.limit ?? 40;
  const topUpLimit = opts.topUpLimit ?? 1;
  const base = {
    query: "",
    threads: opts.threads,
    projects: opts.projects,
    excludingThreadId: opts.excludingThreadId ?? null,
    preferredProjectId: opts.preferredProjectId ?? null,
    labels: opts.labels,
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  };
  const matched = matchingQuickChatThreads({ ...base, limit });
  const seen = new Set(matched.map((hit) => hit.thread.id));
  const preferredProjectId = opts.preferredProjectId ?? null;
  const appendScoped = (scopeThreads: readonly ChatThread[]) => {
    if (scopeThreads.length === 0) return;
    const hits = matchingQuickChatThreads({
      ...base,
      threads: scopeThreads,
      limit: topUpLimit,
    });
    for (const hit of hits) {
      if (seen.has(hit.thread.id)) continue;
      seen.add(hit.thread.id);
      matched.push(hit);
    }
  };

  if (preferredProjectId && !matched.some((hit) => hit.thread.projectId === preferredProjectId)) {
    appendScoped(opts.threads.filter((thread) => thread.projectId === preferredProjectId));
  }
  if (!matched.some((hit) => !hit.thread.projectId)) {
    appendScoped(opts.threads.filter((thread) => !thread.projectId));
  }
  if (!matched.some((hit) => !!hit.thread.projectId && hit.thread.projectId !== preferredProjectId)) {
    const latest = new Map<string, number>();
    for (const thread of opts.threads) {
      if (!thread.projectId || thread.projectId === preferredProjectId) continue;
      latest.set(thread.projectId, Math.max(latest.get(thread.projectId) ?? 0, thread.updatedAt));
    }
    const projectName = (id: string) => opts.projects.find((project) => project.id === id)?.name ?? "";
    const ordered = opts.otherProjectIds?.filter((id) => id !== preferredProjectId)
      ?? [...latest.entries()]
        .sort((a, b) => (b[1] - a[1]) || projectName(a[0]).localeCompare(projectName(b[0]), undefined, { sensitivity: "base" }))
        .map(([id]) => id);
    for (const projectId of ordered) {
      appendScoped(opts.threads.filter((thread) => thread.projectId === projectId));
      if (matched.some((hit) => !!hit.thread.projectId && hit.thread.projectId !== preferredProjectId)) break;
    }
  }
  return matched;
}

export function isPreferredProjectQuickChatThread(thread: ChatThread, preferredProjectId?: string | null): boolean {
  return !!preferredProjectId && thread.projectId === preferredProjectId;
}

/** Frozen ComposerContextPopover.balancedOverviewThreads. A null Quick Chat
 * affiliation is standalone, not a project id, so only a non-null preferred id
 * can seed the current-project family. */
export function balanceQuickChatOverviewThreads(
  entries: readonly QuickChatThreadMatch[],
  preferredProjectId?: string | null,
): QuickChatThreadMatch[] {
  if (entries.length === 0) return [];
  const picked: QuickChatThreadMatch[] = [];
  const seen = new Set<string>();
  const pushFirst = (pred: (hit: QuickChatThreadMatch) => boolean) => {
    const hit = entries.find((entry) => !seen.has(entry.thread.id) && pred(entry));
    if (!hit) return;
    seen.add(hit.thread.id);
    picked.push(hit);
  };

  if (preferredProjectId) pushFirst((hit) => isPreferredProjectQuickChatThread(hit.thread, preferredProjectId));
  pushFirst((hit) => !!hit.thread.projectId && hit.thread.projectId !== preferredProjectId);
  pushFirst((hit) => !hit.thread.projectId);
  for (const hit of entries) {
    if (picked.length >= 3) break;
    if (!seen.has(hit.thread.id)) {
      seen.add(hit.thread.id);
      picked.push(hit);
    }
  }
  return picked.sort((a, b) => {
    if (a.thread.updatedAt !== b.thread.updatedAt) return b.thread.updatedAt - a.thread.updatedAt;
    return a.thread.id < b.thread.id ? -1 : a.thread.id > b.thread.id ? 1 : 0;
  });
}
