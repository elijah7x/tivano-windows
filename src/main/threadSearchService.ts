// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Main-owned thread search indexing. Ported from Tivano v3.4.0 (tag v3.4.0):
//   Tivano/Services/Store/ThreadSearchIndex.swift
//   Tivano/Core/Support/SearchTokenizer.swift
// The frozen service writes weighted FTS columns on a background queue. The
// Windows counterpart keeps the memory-resident inverted index in main because
// memory pressure can release message history from the renderer snapshot.

import type { AppEvent } from "../shared/ipc";
import {
  searchSnippet,
  ThreadSearchIndex,
  utf8Prefix,
  type ThreadSearchResult,
} from "../shared/threadSearchIndex";
import type { ChatThread } from "../shared/types";
import type { Store } from "./store";

const BACKFILL_BATCH_SIZE = 25;
const BACKFILL_BATCH_PAUSE_MS = 15;
const UPDATE_DEBOUNCE_MS = 400;
const INITIAL_BACKFILL_DELAY_MS = 3000;
const SNIPPET_CACHE_LIMIT = 256;
const USER_ITEM_LIMIT_BYTES = 64 * 1024;
const HYDRA_USER_ITEM_LIMIT_BYTES = 8 * 1024;
const ASSISTANT_ITEM_LIMIT_BYTES = 64 * 1024;
const PLAN_ITEM_LIMIT_BYTES = 32 * 1024;
const TOOL_DETAIL_LIMIT_BYTES = 512;

export class ThreadSearchService {
  private index: ThreadSearchIndex | null = null;
  private readonly dirty = new Set<string>();
  private readonly indexed = new Set<string>();
  private readonly snippetCache = new Map<string, string | null>();
  private backfillTimer: NodeJS.Timeout | null = null;
  private consecutiveFailures = 0;
  private revisionValue = 0;
  private closed = false;

  constructor(
    private readonly store: Store,
    private readonly didUpdate: (revision: number) => void = () => {},
  ) {
    this.schedule(INITIAL_BACKFILL_DELAY_MS);
  }

  /** Dirty the affected row as store events arrive. Removal is synchronous in
   *  the frozen service too: a deleted chat must never keep matching while its
   *  write-queue removal catches up. */
  noteEvent(event: AppEvent): void {
    if (this.closed) return;
    if (event.type === "thread-added" || event.type === "thread-updated") {
      this.invalidateSnippets(event.thread.id);
      this.dirty.add(event.thread.id);
      this.schedule(UPDATE_DEBOUNCE_MS);
      return;
    }
    if (event.type === "thread-removed") {
      this.dirty.delete(event.threadId);
      this.invalidateSnippets(event.threadId);
      if (this.removeThread(event.threadId)) this.publishUpdate();
      return;
    }
    if (
      event.type === "project-added" ||
      event.type === "project-updated" ||
      event.type === "project-removed"
    ) {
      this.index?.updateProjects(this.store.state.projects);
      for (const thread of this.store.state.threads) {
        if (
          (event.type !== "project-removed" && thread.projectId === event.project.id) ||
          (event.type === "project-removed" && thread.projectId === event.projectId)
        ) {
          this.dirty.add(thread.id);
        }
      }
      this.schedule(UPDATE_DEBOUNCE_MS);
    }
  }

  shutdown(): void {
    this.closed = true;
    if (this.backfillTimer) {
      clearTimeout(this.backfillTimer);
      this.backfillTimer = null;
    }
  }

  /** Body-aware sidebar/archive/palette search over the persisted library.
   *  Unlike the earlier Windows scaffold this never synchronously backfills a
   *  large library on the keystroke path: it reads the index as it currently
   *  stands and the background batch notifications refresh open searches. */
  search(
    query: string,
    limit = 50,
    includeArchived = false,
    requestedScopeIDs?: readonly string[],
    snippetLimit = 10,
  ): ThreadSearchResult {
    const index = this.ensureIndex();
    const scope = requestedScopeIDs === undefined ? this.scopeIDs(includeArchived) : new Set(requestedScopeIDs);
    const result = index.search(query, scope, Math.max(0, limit));
    const snippets: Record<string, string> = {};
    for (const threadID of result.orderedIDs.slice(0, Math.max(0, snippetLimit))) {
      const snippet = this.snippet(threadID, query);
      if (snippet) snippets[threadID] = snippet;
    }
    if (Object.keys(snippets).length > 0) result.snippets = snippets;
    return result;
  }

  /** Frozen `snippet(for:matching:)`: newest-first extraction with a small
   *  normalized-query cache, invalidated whenever the thread is dirtied. */
  snippet(threadID: string, query: string): string | null {
    const trimmed = query.trim();
    if (!trimmed) return null;
    const key = `${threadID}\0${normalizeSnippetQuery(trimmed)}`;
    if (this.snippetCache.has(key)) {
      const cached = this.snippetCache.get(key) ?? null;
      // Refresh the LRU position without treating a cached miss as absence.
      this.snippetCache.delete(key);
      this.snippetCache.set(key, cached);
      return cached;
    }
    const found = this.extractSnippet(threadID, trimmed);
    this.snippetCache.delete(key);
    this.snippetCache.set(key, found);
    while (this.snippetCache.size > SNIPPET_CACHE_LIMIT) {
      const oldest = this.snippetCache.keys().next().value;
      if (oldest === undefined) break;
      this.snippetCache.delete(oldest);
    }
    return found;
  }

  /** Verification hook used by the deterministic unit suite. Production
   *  searches intentionally do not call this: indexing remains backgrounded. */
  flushPending(): void {
    for (let guard = 0; guard < 4096 && this.hasPendingWork(); guard += 1) {
      this.step();
    }
  }

  get revision(): number {
    return this.revisionValue;
  }

  private publishUpdate(): void {
    if (this.closed) return;
    this.revisionValue += 1;
    try {
      this.didUpdate(this.revisionValue);
    } catch {
      // Index freshness is best-effort; a listener fault must never break main.
    }
  }

  private invalidateSnippets(threadID: string): void {
    const prefix = `${threadID}\0`;
    for (const key of [...this.snippetCache.keys()]) {
      if (key.startsWith(prefix)) this.snippetCache.delete(key);
    }
  }

  /** Frozen newest-first snippet extraction over the same bounded content
   *  kinds that populate the FTS columns. Released histories are read from
   *  their persisted segments rather than rehydrated into the live library. */
  private extractSnippet(threadID: string, query: string): string | null {
    const thread = this.store.state.threads.find((candidate) => candidate.id === threadID);
    if (!thread) return null;
    const indexed = this.threadForIndex(thread);
    for (let i = indexed.messages.length - 1; i >= 0; i -= 1) {
      const message = indexed.messages[i]!;
      const candidates: string[] = [];
      if (message.kind === "reasoning" || message.kind === "todos" || message.kind === "notice") {
        continue;
      }
      if (message.kind === "tool") {
        candidates.push(message.tool?.title ?? message.content);
        if (message.tool?.detail) candidates.push(utf8Prefix(message.tool.detail, TOOL_DETAIL_LIMIT_BYTES));
        candidates.push(...(message.tool?.paths ?? []).filter((path) => path.length > 0));
      } else if (message.kind === "plan") {
        candidates.push(utf8Prefix(message.content, PLAN_ITEM_LIMIT_BYTES));
      } else if (message.role === "user") {
        const cap = message.hydraHeads || message.hydraBrief ? HYDRA_USER_ITEM_LIMIT_BYTES : USER_ITEM_LIMIT_BYTES;
        candidates.push(utf8Prefix(message.content, cap));
      } else if (message.role === "assistant" && message.status !== "streaming") {
        candidates.push(utf8Prefix(message.content, ASSISTANT_ITEM_LIMIT_BYTES));
      }
      for (const text of candidates) {
        const found = searchSnippet(text, query);
        if (found) return found;
      }
    }
    return null;
  }

  private ensureIndex(): ThreadSearchIndex {
    if (!this.index) this.index = new ThreadSearchIndex([], this.store.state.projects);
    else this.index.updateProjects(this.store.state.projects);
    return this.index;
  }

  /** Read released histories straight from their turn segments instead of
   *  rehydrating them into the live library. */
  private threadForIndex(thread: ChatThread): ChatThread {
    if (!this.store.isThreadHistoryReleased(thread.id)) return thread;
    return { ...thread, messages: this.store.readThreadMessages(thread.id) };
  }

  private indexThread(thread: ChatThread): void {
    const index = this.ensureIndex();
    index.upsertThread(this.threadForIndex(thread));
    this.indexed.add(thread.id);
    this.dirty.delete(thread.id);
  }

  private removeThread(threadId: string): boolean {
    const hadRow = this.indexed.has(threadId);
    this.index?.removeThread(threadId);
    this.indexed.delete(threadId);
    this.dirty.delete(threadId);
    return hadRow;
  }

  /** Frozen SidebarView popover scope: ordinary unarchived project threads,
   *  standalone tasks, and their closed helpers. Open-panel helpers and
   *  Hydra heads stay out of the sidebar result set. */
  private scopeIDs(includeArchived = false): Set<string> {
    const ids = new Set<string>();
    for (const thread of this.store.state.threads) {
      if ((!includeArchived && thread.isArchived) || thread.hydraHead) continue;
      if (thread.isInPanel && thread.parentThreadId) continue;
      ids.add(thread.id);
    }
    return ids;
  }

  private hasPendingWork(): boolean {
    if (this.dirty.size > 0) return true;
    const indexed = this.indexed;
    return this.store.state.threads.some((thread) => !indexed.has(thread.id));
  }

  private schedule(delayMs: number): void {
    if (this.closed || this.backfillTimer) return;
    this.backfillTimer = setTimeout(() => {
      this.backfillTimer = null;
      try {
        this.step();
        this.consecutiveFailures = 0;
      } catch (err) {
        this.noteFailure(err);
        // Stop a persistently unavailable store after bounded backoff; the next
        // thread event retries instead of keeping a timer alive.
        if (this.consecutiveFailures < 8) {
          this.schedule(Math.min(30_000, UPDATE_DEBOUNCE_MS * 2 ** this.consecutiveFailures));
        }
      }
    }, delayMs);
    this.backfillTimer.unref?.();
  }

  private noteFailure(err: unknown): void {
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures === 1) {
      console.warn("[thread-search] indexing deferred:", (err as Error)?.message ?? String(err));
    }
  }

  /** Frozen backfillBatchSize/backfillBatchPauseMilliseconds: index at most
   *  25 threads, then yield for 15 ms so a large library never monopolizes
   *  the main process. Dirty rows lead; missing rows are newest-first. */
  private step(): void {
    this.ensureIndex();
    const byId = new Map(this.store.state.threads.map((thread) => [thread.id, thread]));
    let changed = false;
    for (const threadId of [...this.indexed]) {
      if (!byId.has(threadId)) changed = this.removeThread(threadId) || changed;
    }
    let count = 0;
    for (const threadId of [...this.dirty]) {
      if (count >= BACKFILL_BATCH_SIZE) break;
      const thread = byId.get(threadId);
      if (thread) this.indexThread(thread);
      else this.removeThread(threadId);
      count += 1;
      changed = true;
    }
    const missing = this.store.state.threads
      .filter((thread) => !this.indexed.has(thread.id))
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    for (const thread of missing) {
      if (count >= BACKFILL_BATCH_SIZE) break;
      this.indexThread(thread);
      count += 1;
      changed = true;
    }
    if (changed) this.publishUpdate();
    if (this.hasPendingWork()) this.schedule(BACKFILL_BATCH_PAUSE_MS);
  }
}

function normalizeSnippetQuery(query: string): string {
  return query.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}
