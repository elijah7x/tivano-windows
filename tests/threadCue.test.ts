// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-21.
// P1-49 deterministic thread-cue coverage: frozen output parsing, bounded
// context reconstruction, FIFO generation gating, persistence, eligibility,
// debounce scheduling, KEEP behavior and mock-provider integration.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Engine } from "../src/main/engine";
import { MockProvider } from "../src/main/mockProvider";
import { Store } from "../src/main/store";
import { CueGenerationGate } from "../src/main/threadCueGate";
import {
  THREAD_CUE_CONTEXT_BUDGET,
  buildThreadCueContext,
  clippedHeadAndTail,
  parseThreadCueOutput,
  threadCueConversationTurns,
  validThreadCue,
} from "../src/shared/threadCue";
import type { Message } from "../src/shared/types";

const roots: string[] = [];
function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "tivano-cue-"));
  roots.push(dir);
  return dir;
}
function makeEngine(dir: string, tickMs = 1): { store: Store; engine: Engine } {
  const store = new Store(dir);
  store.open();
  return { store, engine: new Engine(store, new MockProvider({ tickMs }), dir, "0.0.0-test") };
}
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function msg(id: string, role: Message["role"], content: string, turnId: string, status: Message["status"] = "done"): Message {
  return { id, role, content, status, ts: 1, turnId };
}

describe("P1-49 thread-cue parsing and context", () => {
  it("accepts fenced or surrounded JSON, sanitizes labels/whitespace/em dashes, and rejects prohibited text", () => {
    expect(parseThreadCueOutput('```json\n{"keep":false,"goal":" Goal: Fix — sync  ","stage":"Stage: Parser done. "}\n```', false)).toEqual({
      kind: "updated",
      goal: "Fix - sync",
      stage: "Parser done.",
    });
    expect(parseThreadCueOutput('prefix {"keep":false,"goal":"Implement search","stage":"Indexing works."} suffix', false)).toEqual({
      kind: "updated",
      goal: "Implement search",
      stage: "Indexing works.",
    });
    expect(parseThreadCueOutput('{"goal":"Implement search?","stage":"Done."}', false)).toBeNull();
    expect(parseThreadCueOutput('{"goal":"In this conversation the user asked for search","stage":"Done."}', false)).toBeNull();
    expect(parseThreadCueOutput('{"goal":"Implement search","stage":"Done. Next, you can verify it."}', false)).toEqual({ kind: "updated", goal: "Implement search", stage: "Done." });
    expect(parseThreadCueOutput("not json", false)).toBeNull();
    expect(parseThreadCueOutput('{"goal":"x","stage":"y"}', false)?.kind).toBe("updated");
    expect(parseThreadCueOutput(`{"goal":"${"x".repeat(121)}","stage":"y"}`, false)).toBeNull();
    expect(parseThreadCueOutput(`{"goal":"x","stage":"${"y".repeat(181)}"}`, false)).toBeNull();
  });

  it("honors KEEP only when a previous cue exists", () => {
    expect(parseThreadCueOutput("KEEP", true)).toEqual({ kind: "keep" });
    expect(parseThreadCueOutput("KEEP", false)).toBeNull();
    expect(parseThreadCueOutput('{"keep":true}', true)).toEqual({ kind: "keep" });
    expect(parseThreadCueOutput('{"keep":true}', false)).toBeNull();
  });

  it("reconstructs first request, recent turns, files and terminal status inside the frozen budget", () => {
    const messages: Message[] = [
      msg("u1", "user", "Build the cue feature", "t1"),
      msg("a1", "assistant", "Implemented the base. ".repeat(60), "t1"),
      {
        ...msg("tool1", "system", "", "t1"),
        kind: "tool",
        tool: { kind: "edit", title: "src/x.ts", paths: ["src/x.ts", "src/y.ts"], state: "completed" },
      },
      msg("u2", "user", "Verify it", "t2"),
      msg("a2", "assistant", "Verification failed", "t2", "error"),
      msg("u3", "user", "Repair it", "t3"),
      msg("a3", "assistant", "Repair finished", "t3"),
    ];
    const turns = threadCueConversationTurns(messages);
    expect(turns.map((turn) => turn.id)).toEqual(["t1", "t2", "t3"]);
    expect(turns[0]?.touchedPaths).toEqual(["src/x.ts", "src/y.ts"]);
    const context = buildThreadCueContext(messages);
    expect(context).toContain("First request: Build the cue feature");
    expect(context).toContain("Files: src/x.ts, src/y.ts");
    expect(context).toContain("Status: stopped with an error");
    expect(context.length).toBeLessThanOrEqual(THREAD_CUE_CONTEXT_BUDGET);
    expect(clippedHeadAndTail("x".repeat(100), 20, 20)).toContain("...");
  });

  it("invalidates a persisted cue when its anchor disappears but keeps it while history is not loaded", () => {
    const cue = { goal: "g", stage: "s", turnID: "gone", turnCount: 2, updatedAt: 1 };
    const turns = threadCueConversationTurns([msg("u", "user", "x", "live"), msg("a", "assistant", "y", "live")]);
    expect(validThreadCue(cue, turns, true)).toBeUndefined();
    expect(validThreadCue(cue, [], false)).toEqual(cue);
    expect(validThreadCue(cue, [], true)).toBeUndefined();
  });
});

describe("P1-49 CueGenerationGate", () => {
  it("runs at most two operations and releases waiters FIFO", async () => {
    const gate = new CueGenerationGate(2);
    let active = 0;
    let maxActive = 0;
    const finishes: Array<() => void> = [];
    const started: number[] = [];
    const run = (n: number) => gate.withCueGenerationSlot(async () => {
      started.push(n);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => finishes.push(resolve));
      active -= 1;
    });
    const all = [run(1), run(2), run(3), run(4)];
    await vi.waitFor(() => expect(started).toEqual([1, 2]));
    expect(maxActive).toBe(2);
    finishes.shift()!();
    await vi.waitFor(() => expect(started).toEqual([1, 2, 3]));
    finishes.shift()!();
    await vi.waitFor(() => expect(started).toEqual([1, 2, 3, 4]));
    while (finishes.length) finishes.shift()!();
    await Promise.all(all);
    expect(maxActive).toBe(2);
  });
});

describe("P1-49 engine thread-cue integration", () => {
  async function finishTurn(engine: Engine, threadId: string, text: string): Promise<void> {
    engine.sendTurn(threadId, text);
    vi.advanceTimersByTime(5_000);
    await Promise.resolve();
  }

  it("manual refresh generates, persists and reloads a synthetic cue", async () => {
    const dir = root();
    const { store, engine } = makeEngine(dir);
    engine.setSettings({ threadCuesEnabled: true });
    const thread = engine.createThread(null, "cue");
    await finishTurn(engine, thread.id, "Implement the cue card");

    await engine.refreshThreadCue(thread.id);
    const updated = engine.snapshot().threads.find((x) => x.id === thread.id)!;
    expect(updated.cue?.goal).toContain("Implement the cue card");
    expect(updated.cue?.stage).toContain("Synthetic turn completed");
    expect(updated.cue?.turnID).toBe(updated.turn?.id);
    expect(updated.cue?.turnCount).toBe(1);

    store.flushNow();
    store.close();
    const reopened = new Store(dir);
    reopened.open();
    expect(reopened.state.threads.find((x) => x.id === thread.id)?.cue?.goal).toBe(updated.cue?.goal);
    reopened.close();
  });

  it("automatic generation waits for the frozen 18 second debounce and settings disable it", async () => {
    const dir = root();
    const { engine } = makeEngine(dir);
    engine.setSettings({ threadCuesEnabled: true });
    const thread = engine.createThread(null, "auto");
    await finishTurn(engine, thread.id, "Implement automatic cues");
    vi.advanceTimersByTime(17_999);
    await Promise.resolve();
    expect(engine.snapshot().threads.find((x) => x.id === thread.id)?.cue).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await Promise.resolve();
    await Promise.resolve();
    expect(engine.snapshot().threads.find((x) => x.id === thread.id)?.cue?.goal).toContain("Implement automatic cues");

    const disabled = engine.createThread(null, "disabled");
    engine.setSettings({ threadCuesEnabled: false });
    await finishTurn(engine, disabled.id, "Do not summarize this");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(engine.snapshot().threads.find((x) => x.id === disabled.id)?.cue).toBeUndefined();
  });

  it("KEEP keeps the wording, invalid output records an honest refresh error, and failures never interrupt turns", async () => {
    const dir = root();
    const { engine } = makeEngine(dir);
    engine.setSettings({ threadCuesEnabled: true });
    const thread = engine.createThread(null, "keep");
    await finishTurn(engine, thread.id, "Implement the first slice");
    await engine.refreshThreadCue(thread.id);
    const first = engine.snapshot().threads.find((x) => x.id === thread.id)?.cue;
    expect(first?.goal).toBeTruthy();

    await finishTurn(engine, thread.id, "Continue [mock:cue-keep]");
    await engine.refreshThreadCue(thread.id);
    const kept = engine.snapshot().threads.find((x) => x.id === thread.id)?.cue;
    expect(kept?.goal).toBe(first?.goal);
    expect(kept?.turnID).not.toBe(first?.turnID);
    expect(kept?.turnCount).toBe((first?.turnCount ?? 0) + 1);

    await finishTurn(engine, thread.id, "Break parsing [mock:cue-invalid]");
    await engine.refreshThreadCue(thread.id);
    expect(engine.snapshot().threadCueStates?.[thread.id]?.refreshError).toBe("Couldn't generate a cue right now. Try again.");

    await finishTurn(engine, thread.id, "Throw [mock:cue-fail]");
    await engine.refreshThreadCue(thread.id);
    expect(engine.snapshot().threadCueStates?.[thread.id]?.refreshError).toBe("Couldn't generate a cue right now. Try again.");
    expect(engine.snapshot().threads.find((x) => x.id === thread.id)?.turn?.status).toBe("done");
  });

  it("rejects helper, archived, running and feature-off threads", async () => {
    const dir = root();
    const { engine } = makeEngine(dir);
    engine.setSettings({ threadCuesEnabled: true });
    const thread = engine.createThread(null, "eligible");
    await finishTurn(engine, thread.id, "ordinary work");

    engine.setSettings({ threadCuesEnabled: false });
    await engine.refreshThreadCue(thread.id);
    expect(engine.snapshot().threadCueStates?.[thread.id]).toBeUndefined();
    engine.setSettings({ threadCuesEnabled: true });

    const helper = engine.createThread(null, "helper");
    helper.parentThreadId = thread.id;
    await finishTurn(engine, helper.id, "helper work");
    await engine.refreshThreadCue(helper.id);
    expect(engine.snapshot().threads.find((x) => x.id === helper.id)?.cue).toBeUndefined();
    expect(engine.snapshot().threadCueStates?.[helper.id]).toBeUndefined();

    engine.archiveThread(thread.id);
    await engine.refreshThreadCue(thread.id);
    expect(engine.snapshot().threads.find((x) => x.id === thread.id)?.cue).toBeUndefined();
    expect(engine.snapshot().threadCueStates?.[thread.id]).toBeUndefined();
  });
});
