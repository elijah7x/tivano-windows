// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-10-30.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F01/F02 affiliation ordering tests (frozen parity):
// moveThread reorders inside one affiliation and inherits the target's
// pin; moveThreadToProject gates on never-started threads and clears the
// provider binding; moveProject reorders the project array; nil
// sortOrder stays on top; everything persists across a store reopen.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Store } from "../src/main/store";
import { Engine } from "../src/main/engine";
import { MockProvider } from "../src/main/mockProvider";
import { threadsInAffiliation, visibleThreads } from "../src/shared/threadOrder";
import type { ChatThread, Project } from "../src/shared/types";

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "tivano-threadmove-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function make(root = tmp()) {
  const store = new Store(root);
  store.open();
  const engine = new Engine(store, new MockProvider({ tickMs: 1 }), root, "0.0.0-test");
  return { store, engine };
}
const order = (engine: Engine, projectId: string | null): string[] =>
  threadsInAffiliation(engine.snapshot().threads, projectId).map((t) => t.id);
const threadOf = (engine: Engine, id: string): ChatThread =>
  engine.snapshot().threads.find((t) => t.id === id)!;
const tick = () => new Promise((r) => setTimeout(r, 2));
const staggerThreadTimes = (engine: Engine, store: Store, ids: string[]): void => {
  const noon = new Date();
  noon.setHours(12, 0, 0, 0);
  const base = noon.getTime() - ids.length * 1000;
  store.update(() => {
    ids.forEach((id, index) => {
      const th = threadOf(engine, id);
      const stamp = base + index * 1000;
      th.createdAt = stamp;
      th.updatedAt = stamp;
      th.activityAt = stamp;
    });
  });
};

describe("F01/F02 thread ordering + affiliation moves", () => {
  it("reorders inside an affiliation and renumbers the whole section", async () => {
    const { engine, store } = make();
    const p = engine.createProject("proj");
    const a = engine.createThread(p.id, "a");
    await tick();
    const b = engine.createThread(p.id, "b");
    await tick();
    const c = engine.createThread(p.id, "c");
    // New threads (nil sortOrder) lead the section, newest first.
    expect(order(engine, p.id)).toEqual([c.id, b.id, a.id]);
    // Drop c below b: [b, c, a].
    expect(engine.moveThread(c.id, b.id, true)).toBe(true);
    expect(order(engine, p.id)).toEqual([b.id, c.id, a.id]);
    expect(order(engine, p.id).map((id) => threadOf(engine, id).sortOrder)).toEqual([0, 1, 2]);
    // A fresh thread still leads — it has no sortOrder yet.
    const d = engine.createThread(p.id, "d");
    expect(order(engine, p.id)).toEqual([d.id, b.id, c.id, a.id]);
    store.close();
  });

  it("standalone activity moves preserve pin state and stay inside the pinned group", async () => {
    const { engine, store } = make();
    const a = engine.createThread(null, "a");
    engine.setThreadPinned(a.id, true);
    const c = engine.createThread(null, "c");
    engine.setThreadPinned(c.id, true);
    staggerThreadTimes(engine, store, [a.id, c.id]);
    // Both rows are pinned, so c may settle below a; unlike a project move,
    // the v3.2.2 activity move never uses the target's pin state.
    expect(engine.moveThread(c.id, a.id, true)).toBe(true);
    expect(threadOf(engine, c.id).isPinned).toBe(true);
    expect(threadOf(engine, a.id).activityOrder).toBe(0);
    expect(threadOf(engine, c.id).activityOrder).toBe(1);
    await tick();
    // A pinned row and an unpinned row belong to different activity groups.
    const b = engine.createThread(null, "b");
    await tick();
    expect(engine.moveThread(c.id, b.id, true)).toBe(false);
    expect(threadOf(engine, c.id).isPinned).toBe(true);
    expect(threadOf(engine, b.id).isPinned ?? false).toBe(false);
    store.close();
  });

  it("pin and rename metadata edits preserve the thread activity timestamp", async () => {
    const { engine, store } = make();
    const a = engine.createThread(null, "before");
    const staleActivity = Date.now() - 3 * 24 * 60 * 60 * 1000;
    store.update(() => {
      const th = threadOf(engine, a.id);
      th.activityAt = staleActivity;
      th.updatedAt = staleActivity;
    });
    engine.setThreadPinned(a.id, true);
    engine.renameThread(a.id, "after");
    const changed = threadOf(engine, a.id);
    expect(changed.activityAt).toBe(staleActivity);
    expect(changed.updatedAt).toBeGreaterThan(staleActivity);
    store.close();
  });

  it("starting a turn advances the thread activity timestamp", async () => {
    const { engine, store } = make();
    const a = engine.createThread(null, "active");
    const staleActivity = Date.now() - 3 * 24 * 60 * 60 * 1000;
    store.update(() => {
      const th = threadOf(engine, a.id);
      th.activityAt = staleActivity;
      th.updatedAt = staleActivity;
    });
    engine.sendTurn(a.id, "hello");
    expect(threadOf(engine, a.id).activityAt).toBeGreaterThan(staleActivity);
    await new Promise((r) => setTimeout(r, 30));
    store.close();
  });

  it("deleting the selected thread selects the next then previous visible neighbor", () => {
    const { engine, store } = make();
    const a = engine.createThread(null, "a");
    const b = engine.createThread(null, "b");
    const c = engine.createThread(null, "c");
    staggerThreadTimes(engine, store, [a.id, b.id, c.id]);
    const selectedEvents: Array<string | null> = [];
    const off = engine.onEvent((event) => {
      if (event.type === "thread-selected") selectedEvents.push(event.threadId);
    });

    engine.selectThread(b.id);
    engine.deleteThread(b.id);
    expect(engine.snapshot().selectedThreadId).toBe(a.id);

    engine.deleteThread(a.id);
    expect(engine.snapshot().selectedThreadId).toBe(c.id);

    engine.deleteThread(c.id);
    expect(engine.snapshot().selectedThreadId).toBeNull();
    off();
    expect(selectedEvents).toEqual([b.id, a.id, c.id, null]);
    store.close();
  });

  it("emits every reordered activity peer so renderers do not keep stale order", async () => {
    const { engine, store } = make();
    const a = engine.createThread(null, "a");
    const b = engine.createThread(null, "b");
    const c = engine.createThread(null, "c");
    staggerThreadTimes(engine, store, [a.id, b.id, c.id]);
    const seen: string[] = [];
    const off = engine.onEvent((event) => {
      if (event.type === "thread-updated") seen.push(event.thread.id);
    });
    expect(engine.moveThread(c.id, a.id, true)).toBe(true);
    off();
    expect(seen).toEqual([b.id, a.id, c.id]);
    expect(threadOf(engine, b.id).activityOrder).toBe(0);
    expect(threadOf(engine, a.id).activityOrder).toBe(1);
    expect(threadOf(engine, c.id).activityOrder).toBe(2);
    store.close();
  });

  it("emits every reordered project peer so renderers do not keep stale order", async () => {
    const { engine, store } = make();
    const p = engine.createProject("proj");
    const a = engine.createThread(p.id, "a");
    const b = engine.createThread(p.id, "b");
    const c = engine.createThread(p.id, "c");
    staggerThreadTimes(engine, store, [a.id, b.id, c.id]);
    const seen: string[] = [];
    const off = engine.onEvent((event) => {
      if (event.type === "thread-updated") seen.push(event.thread.id);
    });
    expect(engine.moveThread(c.id, b.id, true)).toBe(true);
    off();
    expect(seen).toEqual([b.id, c.id, a.id]);
    store.close();
  });

  it("refuses reorder across affiliations, unknown targets, and self", () => {
    const { engine, store } = make();
    const p = engine.createProject("proj");
    const inP = engine.createThread(p.id, "in-p");
    const solo = engine.createThread(null, "solo");
    expect(engine.moveThread(solo.id, inP.id, true)).toBe(false);
    expect(engine.moveThread(solo.id, solo.id, true)).toBe(false);
    expect(order(engine, null)).toEqual([solo.id]);
    store.close();
  });

  it("a no-op drop returns false and rewrites nothing", async () => {
    const { engine, store } = make();
    const a = engine.createThread(null, "a");
    await tick();
    const b = engine.createThread(null, "b");
    // Order is [b, a]; dropping b ABOVE a keeps it — a true no-op.
    expect(engine.moveThread(b.id, a.id, false)).toBe(false);
    expect(threadOf(engine, a.id).sortOrder).toBeUndefined();
    expect(threadOf(engine, b.id).sortOrder).toBeUndefined();
    store.close();
  });

  it("refuses unpinned activity moves across different activity days", async () => {
    const { engine, store } = make();
    const a = engine.createThread(null, "older");
    await tick();
    const b = engine.createThread(null, "newer");
    const now = new Date();
    now.setHours(12, 0, 0, 0);
    const yesterday = new Date(now);
    yesterday.setDate(yesterday.getDate() - 1);
    store.update(() => {
      threadOf(engine, a.id).updatedAt = yesterday.getTime();
      threadOf(engine, a.id).activityAt = yesterday.getTime();
      threadOf(engine, b.id).updatedAt = now.getTime();
      threadOf(engine, b.id).activityAt = now.getTime();
    });
    expect(engine.moveThread(b.id, a.id, true)).toBe(false);
    expect(threadOf(engine, a.id).activityOrder).toBeUndefined();
    expect(threadOf(engine, b.id).activityOrder).toBeUndefined();
    store.close();
  });

  it("moves a never-started thread to a project: gate passes, binding cleared", () => {
    const { engine, store } = make();
    const p = engine.createProject("proj");
    engine.toggleProject(p.id, false);
    const th = engine.createThread(null, "clean");
    // Give it a provider binding — applyThreadAffiliation must clear it.
    store.update(() => {
      threadOf(engine, th.id).providerThread = {
        providerId: "codex",
        codexThreadId: "codex-xyz",
        cwd: "/tmp/x",
        codexHomeId: "home",
        schemaPin: "pin",
        cliVersion: "0.0",
        savedAt: Date.now(),
      };
    });
    expect(engine.moveThreadToProject(th.id, p.id)).toBe(true);
    const moved = threadOf(engine, th.id);
    expect(moved.projectId).toBe(p.id);
    expect(moved.providerThread).toBeUndefined();
    expect(moved.sortOrder).toBeUndefined();
    // Target project expands (frozen applyThreadAffiliation).
    expect(engine.snapshot().projects.find((x) => x.id === p.id)!.expanded).toBe(true);
    // Nil sortOrder → top of the destination section.
    expect(order(engine, p.id)[0]).toBe(th.id);
    store.close();
  });

  it("emits project-updated when the destination expands for a move", () => {
    const { engine, store } = make();
    const p = engine.createProject("proj");
    engine.toggleProject(p.id, false);
    const th = engine.createThread(null, "clean");
    const events: string[] = [];
    const off = engine.onEvent((e) => {
      if (e.type === "project-updated" && e.project.id === p.id) events.push(e.type);
    });
    expect(engine.moveThreadToProject(th.id, p.id)).toBe(true);
    off();
    expect(events).toContain("project-updated");
    store.close();
  });

  it("does not emit project-updated when the destination was already expanded", () => {
    const { engine, store } = make();
    const p = engine.createProject("proj");
    const th = engine.createThread(null, "clean");
    const events: string[] = [];
    const off = engine.onEvent((e) => {
      if (e.type === "project-updated" && e.project.id === p.id) events.push(e.type);
    });
    expect(engine.moveThreadToProject(th.id, p.id)).toBe(true);
    off();
    expect(events).toEqual([]);
    store.close();
  });

  it("moves a never-started thread to standalone", () => {
    const { engine, store } = make();
    const p = engine.createProject("proj");
    const th = engine.createThread(p.id, "clean");
    expect(engine.moveThreadToProject(th.id, null)).toBe(true);
    expect(threadOf(engine, th.id).projectId).toBeNull();
    expect(order(engine, null)[0]).toBe(th.id);
    store.close();
  });

  it("refuses to move a thread that has started, is archived, or is waiting", async () => {
    const { engine, store } = make();
    const p = engine.createProject("proj");
    const started = engine.createThread(null, "started");
    engine.sendTurn(started.id, "hello");
    await new Promise((r) => setTimeout(r, 30));
    expect(engine.moveThreadToProject(started.id, p.id)).toBe(false);
    const archived = engine.createThread(null, "arch");
    engine.archiveThread(archived.id);
    expect(engine.moveThreadToProject(archived.id, p.id)).toBe(false);
    // Moving to the same affiliation is a no-op true (frozen parity).
    const clean = engine.createThread(p.id, "same");
    expect(engine.moveThreadToProject(clean.id, p.id)).toBe(true);
    store.close();
  });

  it("project-layout reorders keep the frozen target pin inheritance", () => {
    const { engine, store } = make();
    const p = engine.createProject("proj");
    const pinnedTarget = engine.createThread(p.id, "pinned-target");
    engine.setThreadPinned(pinnedTarget.id, true);
    const moving = engine.createThread(p.id, "moving");
    expect(threadOf(engine, moving.id).isPinned).not.toBe(true);
    expect(engine.moveThread(moving.id, pinnedTarget.id, false)).toBe(true);
    expect(threadOf(engine, moving.id).isPinned).toBe(true);

    const plainTarget = engine.createThread(p.id, "plain-target");
    expect(engine.moveThread(moving.id, plainTarget.id, true)).toBe(true);
    expect(threadOf(engine, moving.id).isPinned).not.toBe(true);
    store.close();
  });

  it("reorders projects by rewriting the array order", () => {
    const { engine, store } = make();
    const a = engine.createProject("a");
    const b = engine.createProject("b");
    const c = engine.createProject("c");
    expect(engine.snapshot().projects.map((p) => p.id)).toEqual([a.id, b.id, c.id]);
    expect(engine.moveProject(c.id, a.id, false)).toBe(true);
    expect(engine.snapshot().projects.map((p) => p.id)).toEqual([c.id, a.id, b.id]);
    expect(engine.moveProject(c.id, c.id, true)).toBe(false);
    store.close();
  });

  it("ordering and affiliation changes survive a store reopen", async () => {
    const root = tmp();
    const { engine, store } = make(root);
    const p = engine.createProject("proj");
    const a = engine.createThread(p.id, "a");
    const b = engine.createThread(p.id, "b");
    staggerThreadTimes(engine, store, [b.id, a.id]);
    expect(engine.moveThread(a.id, b.id, true)).toBe(true);
    const solo = engine.createThread(null, "solo");
    expect(engine.moveThreadToProject(solo.id, p.id)).toBe(true);
    const q = engine.createProject("q");
    expect(engine.moveProject(q.id, p.id, false)).toBe(true);
    const activityA = engine.createThread(null, "activity-a");
    const activityB = engine.createThread(null, "activity-b");
    engine.setThreadPinned(activityA.id, true);
    engine.setThreadPinned(activityB.id, true);
    staggerThreadTimes(engine, store, [activityA.id, activityB.id]);
    expect(engine.moveThread(activityB.id, activityA.id, true)).toBe(true);
    store.close();
    const store2 = new Store(root);
    store2.open();
    const engine2 = new Engine(store2, new MockProvider({ tickMs: 1 }), root, "0.0.0-test");
    expect(order(engine2, p.id)).toEqual([solo.id, b.id, a.id]);
    expect(engine2.snapshot().projects.map((x) => x.id)).toEqual([q.id, p.id]);
    expect(threadOf(engine2, activityA.id).activityOrder).toBe(0);
    expect(threadOf(engine2, activityB.id).activityOrder).toBe(1);
    expect(threadOf(engine2, activityB.id).activityOrderDay).toBeTypeOf("number");
    expect(
      visibleThreads([], engine2.snapshot().threads)
        .filter((th) => th.id === activityA.id || th.id === activityB.id)
        .map((th) => th.id),
    ).toEqual([activityA.id, activityB.id]);
    store2.close();
  });
});

describe("sidebar visible navigation order", () => {
  const navThread = (
    id: string,
    updatedAt: number,
    extra: Partial<ChatThread> = {},
  ): ChatThread => ({
    id,
    projectId: null,
    title: id,
    createdAt: updatedAt,
    updatedAt,
    messages: [],
    turn: null,
    sessionGrants: [],
    ...extra,
  });
  const project = (id: string, expanded: boolean): Project => ({
    id,
    name: id,
    createdAt: 1,
    expanded,
  });

  it("walks expanded projects, then attention, pinned, helpers, and descending day groups", () => {
    const now = new Date();
    now.setHours(15, 0, 0, 0);
    const today = now.getTime();
    const yesterday = today - 24 * 60 * 60 * 1000;
    const expanded = project("expanded-project", true);
    const collapsed = project("collapsed-project", false);
    const projectMain = navThread("project-main", today - 1000, { projectId: expanded.id });
    const projectHelper = navThread("project-helper", today, {
      projectId: expanded.id,
      parentThreadId: projectMain.id,
    });
    const collapsedThread = navThread("collapsed-thread", today, { projectId: collapsed.id });
    const attention = navThread("attention-task", yesterday, {
      chimeraCasting: { batchId: "batch", rows: [{ id: "row", role: "reviewer", task: "review" }] },
    });
    const pinned = navThread("pinned-task", yesterday, { isPinned: true });
    const pinnedHelper = navThread("pinned-helper", today, { parentThreadId: pinned.id });
    const ordinaryToday = navThread("ordinary-today", today);
    const ordinaryYesterday = navThread("ordinary-yesterday", yesterday);

    const order = visibleThreads(
      [expanded, collapsed],
      [
        ordinaryYesterday,
        pinnedHelper,
        ordinaryToday,
        pinned,
        attention,
        collapsedThread,
        projectHelper,
        projectMain,
      ],
    ).map((th) => th.id);

    expect(order).toEqual([
      "project-main",
      "project-helper",
      "attention-task",
      "pinned-task",
      "pinned-helper",
      "ordinary-today",
      "ordinary-yesterday",
    ]);
    expect(order).not.toContain("collapsed-thread");
  });
});
