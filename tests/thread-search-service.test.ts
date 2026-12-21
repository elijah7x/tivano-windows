// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-16.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Main-process thread search: released persisted histories remain searchable,
// thread events refresh the index, and archived/deleted threads leave scope.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "../src/main/engine";
import { MockProvider } from "../src/main/mockProvider";
import { Store } from "../src/main/store";
import type { Message } from "../src/shared/types";

const roots: string[] = [];

function makeEngine(): { root: string; store: Store; engine: Engine } {
  const root = mkdtempSync(join(tmpdir(), "tivano-search-"));
  roots.push(root);
  const store = new Store(root);
  store.open();
  return { root, store, engine: new Engine(store, new MockProvider({ tickMs: 1 }), root, "test") };
}

function note(content: string, kind?: Message["kind"]): Message {
  return {
    id: randomUUID(),
    role: kind === undefined ? "user" : "system",
    content,
    status: "done",
    ts: Date.now(),
    ...(kind === undefined ? {} : { kind }),
  };
}

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe("main thread search", () => {
  it("reads released persisted history without rehydrating the snapshot", () => {
    const { store, engine } = makeEngine();
    try {
      const thread = engine.createThread(null, "ordinary");
      store.update(() => {
        thread.messages.push(note("released nebula body"));
      });
      expect(store.releaseThreadHistory(thread.id)).toBe(true);
      expect(store.isThreadHistoryReleased(thread.id)).toBe(true);
      expect(thread.messages).toHaveLength(0);

      engine.flushSearchIndex();
      const result = engine.searchThreads("nebula", 10);
      expect(result.orderedIDs).toContain(thread.id);
      expect(result.snippets?.[thread.id]).toContain("released nebula body");
      expect(store.isThreadHistoryReleased(thread.id)).toBe(true);
      expect(thread.messages).toHaveLength(0);
    } finally {
      engine.shutdown();
      store.close();
    }
  });

  it("excludes streaming/reasoning/todo/notice bodies while indexing plans and tools", () => {
    const { store, engine } = makeEngine();
    try {
      const thread = engine.createThread(null, "ordinary");
      store.update(() => {
        thread.messages.push(
          note("hiddenplan", "plan"),
          note("hiddentool", "tool"),
          note("hiddenreason", "reasoning"),
          note("hiddentodos", "todos"),
          note("hiddennotice", "notice"),
        );
      });
      engine.flushSearchIndex();
      expect(engine.searchThreads("hiddenplan", 10).orderedIDs).toContain(thread.id);
      expect(engine.searchThreads("hiddentool", 10).orderedIDs).toContain(thread.id);
      for (const query of ["hiddenreason", "hiddentodos", "hiddennotice"]) {
        expect(engine.searchThreads(query, 10).orderedIDs).not.toContain(thread.id);
      }
    } finally {
      engine.shutdown();
      store.close();
    }
  });

  it("honors an explicit sidebar scope while keeping the caller's result cap meaningful", () => {
    const { engine, store } = makeEngine();
    try {
      const inScope = engine.createThread(null, "in scope");
      const outOfScope = engine.createThread(null, "out of scope");
      store.update(() => {
        inScope.messages.push(note("scopednebula in the visible sidebar"));
        outOfScope.messages.push(note("scopednebula outside the sidebar"));
      });

      engine.flushSearchIndex();
      const scoped = engine.searchThreads("scopednebula", 1, false, [inScope.id]);
      expect(scoped.orderedIDs).toEqual([inScope.id]);
      expect(engine.searchThreads("scopednebula", 10, false, []).orderedIDs).toEqual([]);
    } finally {
      engine.shutdown();
      store.close();
    }
  });

  it("refreshes on thread events and removes archived or deleted threads from scope", () => {
    const { engine, store } = makeEngine();
    try {
      const thread = engine.createThread(null, "plain title");
      engine.flushSearchIndex();
      expect(engine.searchThreads("renamedtarget", 10).orderedIDs).not.toContain(thread.id);

      engine.renameThread(thread.id, "renamedtarget");
      engine.flushSearchIndex();
      expect(engine.searchThreads("renamedtarget", 10).orderedIDs).toContain(thread.id);

      engine.archiveThread(thread.id);
      engine.flushSearchIndex();
      expect(engine.searchThreads("renamedtarget", 10).orderedIDs).not.toContain(thread.id);
      expect(engine.searchThreads("renamedtarget", 10, true).orderedIDs).toContain(thread.id);

      engine.unarchiveThread(thread.id);
      engine.flushSearchIndex();
      expect(engine.searchThreads("renamedtarget", 10).orderedIDs).toContain(thread.id);

      engine.deleteThread(thread.id);
      engine.flushSearchIndex();
      expect(engine.searchThreads("renamedtarget", 10).orderedIDs).not.toContain(thread.id);
      expect(engine.searchThreads("renamedtarget", 10, true).orderedIDs).not.toContain(thread.id);
    } finally {
      engine.shutdown();
      store.close();
    }
  });

  it("extracts snippets newest-first and skips streaming assistant content", () => {
    const { engine, store } = makeEngine();
    try {
      const thread = engine.createThread(null, "plain");
      const older = note("needle in the oldest user turn");
      const streaming = {
        ...note("needle in a streaming assistant turn"),
        role: "assistant" as const,
        status: "streaming" as const,
      };
      const settled = {
        ...note("needle in the newest settled answer"),
        role: "assistant" as const,
      };
      store.update(() => {
        thread.messages.push(older, streaming, settled);
      });
      engine.flushSearchIndex();

      const snippet = engine.searchThreadSnippet(thread.id, "needle");
      expect(snippet).toContain("newest settled answer");
      expect(snippet).not.toContain("streaming assistant");

      // Frozen behavior: a title-only match yields no body snippet.
      expect(engine.searchThreadSnippet(thread.id, "plain")).toBeNull();
      expect(engine.searchThreadSnippet(thread.id, "   ")).toBeNull();
    } finally {
      engine.shutdown();
      store.close();
    }
  });

  it("bounds prefetched snippets by snippetLimit while keeping all matches", () => {
    const { engine, store } = makeEngine();
    try {
      const first = engine.createThread(null, "one");
      const second = engine.createThread(null, "two");
      store.update(() => {
        first.messages.push(note("sharedneedle body one"));
        second.messages.push(note("sharedneedle body two"));
      });
      engine.flushSearchIndex();

      const unbounded = engine.searchThreads("sharedneedle", 10, false, undefined, 10);
      expect(unbounded.orderedIDs).toHaveLength(2);
      expect(Object.keys(unbounded.snippets ?? {})).toHaveLength(2);

      const capped = engine.searchThreads("sharedneedle", 10, false, undefined, 1);
      expect(capped.orderedIDs).toHaveLength(2);
      expect(Object.keys(capped.snippets ?? {})).toHaveLength(1);

      const none = engine.searchThreads("sharedneedle", 10, false, undefined, 0);
      expect(none.orderedIDs).toHaveLength(2);
      expect(none.snippets ?? {}).toEqual({});
    } finally {
      engine.shutdown();
      store.close();
    }
  });

  it("publishes monotonic thread-search-indexed revisions as the index catches up", () => {
    const { engine, store } = makeEngine();
    try {
      const revisions: number[] = [];
      const off = engine.onEvent((event) => {
        if (event.type === "thread-search-indexed") revisions.push(event.revision);
      });
      const thread = engine.createThread(null, "revwatch");
      store.update(() => {
        thread.messages.push(note("revwatched body"));
      });
      engine.flushSearchIndex();
      off();

      expect(revisions.length).toBeGreaterThan(0);
      for (let i = 1; i < revisions.length; i += 1) {
        expect(revisions[i]!).toBeGreaterThan(revisions[i - 1]!);
      }
    } finally {
      engine.shutdown();
      store.close();
    }
  });

  it("invalidates cached snippets when the thread changes", () => {
    const { engine, store } = makeEngine();
    try {
      const thread = engine.createThread(null, "plain");
      store.update(() => {
        thread.messages.push(note("firstsnippetbody version one"));
      });
      engine.flushSearchIndex();
      expect(engine.searchThreadSnippet(thread.id, "firstsnippetbody")).toContain("version one");

      store.update(() => {
        thread.messages.length = 0;
        thread.messages.push(note("firstsnippetbody version two"));
      });
      // A raw store mutation emits no engine event; the next engine-visible
      // mutation is what dirties the row — mirror that with a rename no-op.
      engine.renameThread(thread.id, "plain");
      engine.flushSearchIndex();
      expect(engine.searchThreadSnippet(thread.id, "firstsnippetbody")).toContain("version two");
    } finally {
      engine.shutdown();
      store.close();
    }
  });
});
