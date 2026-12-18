// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-16.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Main-owned thread search indexing. Ported from Tivano v3.2.2 (tag v3.2.2):
//   Tivano/Services/Store/ThreadSearchIndex.swift
// The frozen service writes weighted FTS columns on a background queue. The
// Windows counterpart keeps the memory-resident inverted index in main because
// memory pressure can release message history from the renderer snapshot.

import type { AppEvent } from "../shared/ipc";
import { searchSnippet, ThreadSearchIndex, type ThreadSearchResult } from "../shared/threadSearchIndex";
import type { ChatThread, Message } from "../shared/types";
import type { Store } from "./store";

const BACKFILL_BATCH_SIZE = 25;
const BACKFILL_BATCH_PAUSE_MS = 15;
const UPDATE_DEBOUNCE_MS = 400;
const INITIAL_BACKFILL_DELAY_MS = 3000;

export class ThreadSearchService {
  private index: ThreadSearchIndex | null = null;
  private projectsKey: string | null = null;
  private readonly dirty = new Set<string>();
  private readonly indexed = new Set<string>();
  private backfillTimer: NodeJS.Timeout | null = null;
  private consecutiveFailures = 0;

  constructor(private readonly store: Store) {
    this.schedule(INITIAL_BACKFILL_DELAY_MS);
  }

  /** Dirty the affected row as store events arrive. Project-name changes are
   *  covered by the metadata key checked before every batch/search. */
  noteEvent(event: AppEvent): void {
    if (event.type === "thread-added" || event.type === "thread-updated") {
      this.dirty.add(event.thread.id);
      this.schedule(UPDATE_DEBOUNCE_MS);
    } else if (event.type === "thread-removed") {
      this.dirty.add(event.threadId);
      this.schedule(UPDATE_DEBOUNCE_MS);
    }
  }

  shutdown(): void {
    if (this.backfillTimer) {
      clearTimeout(this.backfillTimer);
      this.backfillTimer = null;
    }
  }

  /** Body-aware sidebar search over the persisted library. Indexing is
   *  best-effort: a transient store/segment fault must never make the sidebar
   *  search IPC fail or take the main process down. */
  search(query: string, limit = 50, includeArchived = false, requestedScopeIDs?: readonly string[]): ThreadSearchResult {
    let index = this.ensureIndex();
    try {
      index = this.sync();
      this.consecutiveFailures = 0;
    } catch (err) {
      this.noteFailure(err);
    }
    const scope = requestedScopeIDs === undefined ? this.scopeIDs(includeArchived) : new Set(requestedScopeIDs);
    const result = index.search(query, scope, Math.max(0, limit));
    const snippets: Record<string, string> = {};
    for (const threadID of result.orderedIDs) {
      const snippet = this.snippetForThread(threadID, query);
      if (snippet) snippets[threadID] = snippet;
    }
    if (Object.keys(snippets).length > 0) result.snippets = snippets;
    return result;
  }

  /** Frozen newest-first snippet extraction over the same bounded content
   *  kinds that populate the FTS columns. */
  private snippetForThread(threadID: string, query: string): string | null {
    const thread = this.store.state.threads.find((candidate) => candidate.id === threadID);
    if (!thread) return null;
    const indexed = this.threadForIndex(thread);
    const candidates: string[] = [];
    for (let i = indexed.messages.length - 1; i >= 0; i -= 1) {
      const message = indexed.messages[i]!;
      if (message.status === "streaming") continue;
      if (message.role === "user") candidates.push(message.content);
      else if (message.role === "assistant" && message.kind === undefined) {
        candidates.push(message.content);
      } else if (message.kind === "plan") {
        candidates.push(message.content);
      } else if (message.kind === "tool" && message.tool) {
        candidates.push(message.tool.title ?? "");
        if (message.tool.detail) candidates.push(message.tool.detail);
        candidates.push(...(message.tool.paths ?? []));
      }
      for (const text of candidates.splice(0)) {
        const found = searchSnippet(text, query);
        if (found) return found;
      }
    }
    return null;
  }

  private metadataKey(): string {
    return JSON.stringify(
      this.store.state.projects
        .slice()
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((project) => [project.id, project.name]),
    );
  }

  private ensureIndex(): ThreadSearchIndex {
    const key = this.metadataKey();
    if (!this.index || this.projectsKey !== key) {
      this.index = new ThreadSearchIndex([], this.store.state.projects);
      this.projectsKey = key;
      this.indexed.clear();
      this.dirty.clear();
    }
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

  private removeThread(threadId: string): void {
    this.index?.removeThread(threadId);
    this.indexed.delete(threadId);
    this.dirty.delete(threadId);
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

  /** Bring the index current on demand. Missing rows are the initial library
   *  backfill; dirty rows are ordinary thread mutations. */
  private sync(): ThreadSearchIndex {
    const index = this.ensureIndex();
    const byId = new Map(this.store.state.threads.map((thread) => [thread.id, thread]));
    for (const threadId of [...this.indexed]) {
      if (!byId.has(threadId)) this.removeThread(threadId);
    }
    for (const threadId of [...this.dirty]) {
      const thread = byId.get(threadId);
      if (thread) this.indexThread(thread);
      else this.removeThread(threadId);
    }
    for (const thread of this.store.state.threads) {
      if (!this.indexed.has(thread.id)) this.indexThread(thread);
    }
    return index;
  }

  private schedule(delayMs: number): void {
    if (this.backfillTimer) return;
    this.backfillTimer = setTimeout(() => {
      this.backfillTimer = null;
      try {
        this.step();
        this.consecutiveFailures = 0;
      } catch (err) {
        this.noteFailure(err);
        // Stop a persistently unavailable store after bounded backoff; the next
        // thread event or explicit search retries instead of keeping a timer alive.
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
      console.warn('[thread-search] indexing deferred:', (err as Error)?.message ?? String(err));
    }
  }

  /** Frozen backfillBatchSize/backfillBatchPauseMilliseconds: index at most
   *  25 threads, then yield for 15 ms so a large library never monopolizes
   *  the main process. Dirty rows lead; missing rows are newest-first. */
  private step(): void {
    this.ensureIndex();
    const byId = new Map(this.store.state.threads.map((thread) => [thread.id, thread]));
    for (const threadId of [...this.indexed]) {
      if (!byId.has(threadId)) this.removeThread(threadId);
    }
    let count = 0;
    for (const threadId of [...this.dirty]) {
      if (count >= BACKFILL_BATCH_SIZE) break;
      const thread = byId.get(threadId);
      if (thread) {
        this.indexThread(thread);
        count += 1;
      } else {
        this.removeThread(threadId);
      }
    }
    const missing = this.store.state.threads
      .filter((thread) => !this.indexed.has(thread.id))
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    for (const thread of missing) {
      if (count >= BACKFILL_BATCH_SIZE) break;
      this.indexThread(thread);
      count += 1;
    }
    if (
      this.dirty.size > 0 ||
      this.store.state.threads.some((thread) => !this.indexed.has(thread.id))
    ) {
      this.schedule(BACKFILL_BATCH_PAUSE_MS);
    }
  }
}
