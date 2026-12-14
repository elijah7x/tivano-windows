// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-13.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-21 quick-chat mention matching — frozen ComposerContextPopover
// matchingThreads ordering, filtering, details and project quota.

import { describe, expect, it } from "vitest";
import { balanceQuickChatOverviewThreads, isPreferredProjectQuickChatThread, matchingQuickChatThreads, topUpQuickChatOverviewThreads } from "../src/shared/quickChatMatching";
import type { ChatThread, Project } from "../src/shared/types";

const labels = {
  standalone: "Standalone",
  running: "Running",
  oneTurn: "1 turn",
  manyTurns: (count: number) => `${count} turns`,
  newThread: "New thread",
};

let stamp = 0;
const msg = (
  role: "user" | "assistant",
  content: string,
  turnId?: string,
): ChatThread["messages"][number] => ({
  id: `m${++stamp}`,
  role,
  content,
  status: "done",
  ts: 1_700_000_000_000 + stamp,
  ...(turnId ? { turnId } : {}),
});

function thread(
  id: string,
  title: string,
  projectId: string | null,
  updatedAt: number,
  extra: Partial<ChatThread> = {},
): ChatThread {
  return {
    id,
    projectId,
    title,
    createdAt: updatedAt - 1000,
    updatedAt,
    messages: [msg("user", `${title} prompt`), msg("assistant", `${title} reply`, `turn-${id}`)],
    turn: null,
    sessionGrants: [],
    hasStartedTurn: true,
    ...extra,
  };
}

const project = (id: string, name: string): Project => ({
  id,
  name,
  createdAt: 1,
  expanded: true,
});

function match(threads: ChatThread[], query = "", opts: Record<string, unknown> = {}) {
  return matchingQuickChatThreads({
    query,
    threads,
    projects: [project("p1", "Nebula Notes"), project("p2", "Orbit")],
    preferredProjectId: "p1",
    limit: 10,
    labels,
    now: 10_000_000,
    ...opts,
  });
}

describe("frozen quick-chat thread matching", () => {
  it("excludes hydra heads, panel helpers and sterile never-started untitled rows", () => {
    const good = thread("good", "Useful chat", "p1", 9_000_000);
    const rows = match([
      good,
      thread("head", "Subagent", "p1", 9_900_000, {
        hydraHead: {
          leadId: "lead",
          headIndex: 0,
          name: "A",
          task: "inspect",
          batchId: "batch",
          status: "running",
          spawnedAt: 1,
        },
      }),
      thread("panel", "Helper", "p1", 9_800_000, { isInPanel: true, parentThreadId: "parent" }),
      thread("sterile", "New thread", "p1", 9_700_000, {
        hasStartedTurn: false,
        messages: [],
        turn: null,
      }),
    ]);
    expect(rows.map((row) => row.thread.id)).toEqual(["good"]);
  });

  it("keeps a failed first send that has lifecycle evidence", () => {
    const failed = thread("failed", "New thread", null, 9_000_000, {
      hasStartedTurn: false,
      messages: [msg("user", "a prompt that never reached the provider")],
      turn: null,
    });
    expect(match([failed]).map((row) => row.thread.id)).toEqual(["failed"]);
  });

  it("adds project or standalone plus running or completed-turn detail", () => {
    const running = thread("run", "Active", null, 9_500_000, {
      turn: { id: "t", threadId: "run", status: "running", seq: 1, startedAt: 1, assistantMessageId: "m-run" },
    });
    const done = thread("done", "Finished", "p1", 9_000_000);
    const rows = match([running, done]);
    expect(rows.find((row) => row.thread.id === "run")?.detail).toBe("Standalone · Running");
    expect(rows.find((row) => row.thread.id === "done")?.detail).toBe("Nebula Notes · 1 turn");
  });

  it("matches project names and the standalone keyword even when titles do not match", () => {
    const inProject = thread("proj", "Alpha", "p1", 9_500_000);
    const alone = thread("alone", "Beta", null, 9_400_000);
    expect(match([inProject], "nebula").map((row) => row.thread.id)).toEqual(["proj"]);
    expect(match([alone], "stand").map((row) => row.thread.id)).toEqual(["alone"]);
    expect(match([alone], "独立").map((row) => row.thread.id)).toEqual(["alone"]);
  });

  it("orders title prefix before title contains before project contains", () => {
    const rows = match(
      [
        thread("project", "Other", "p2", 9_900_000),
        thread("contains", "The orbit plan", null, 9_800_000),
        thread("prefix", "Orbit first", null, 9_700_000),
      ],
      "orbit",
    );
    expect(rows.map((row) => row.thread.id)).toEqual(["prefix", "contains", "project"]);
  });

  it("reserves part of a mixed result page for content-only matches", () => {
    const contentOnly = thread("content", "Unrelated", null, 9_900_000, {
      messages: [msg("user", "please inspect the hidden comet renderer")],
    });
    const rows = match(
      [
        thread("title", "Comet title", null, 9_800_000),
        thread("category", "Other", "p1", 9_700_000),
        contentOnly,
      ],
      "comet",
      { limit: 2, preferredProjectId: "p1" },
    );
    expect(rows.map((row) => row.thread.id)).toEqual(["title", "content"]);
    expect(rows[1]?.detail).toContain("hidden comet renderer");
  });

  it("applies the frozen preferred-project quota to an empty query", () => {
    const threads = [
      thread("x1", "External 1", null, 9_900_000),
      thread("x2", "External 2", null, 9_800_000),
      thread("x3", "External 3", null, 9_700_000),
      thread("x4", "External 4", null, 9_600_000),
      thread("p1a", "Preferred 1", "p1", 9_500_000),
      thread("p1b", "Preferred 2", "p1", 9_400_000),
    ];
    const rows = match(threads, "", { limit: 4 });
    expect(rows.filter((row) => row.thread.projectId === "p1").length).toBe(1);
    expect(rows.filter((row) => row.thread.projectId !== "p1").length).toBe(3);
  });

  it("tops up an unfiltered overview with the missing current project", () => {
    const threads = [
      thread("other", "Other project", "p2", 9_900_000),
      thread("current", "Current project", "p1", 9_700_000),
    ];
    const rows = topUpQuickChatOverviewThreads({
      threads,
      projects: [project("p1", "Nebula Notes"), project("p2", "Orbit")],
      preferredProjectId: "p1",
      limit: 1,
      topUpLimit: 1,
      labels,
      now: 10_000_000,
    });
    expect(rows.map((row) => row.thread.id)).toEqual(["other", "current"]);
  });

  it("tops up standalone and other-project families after scoped searches", () => {
    const threads = [
      thread("current", "Current project", "p1", 9_900_000),
      thread("other", "Other project", "p2", 9_800_000),
      thread("alone", "Standalone", null, 9_700_000),
    ];
    const rows = topUpQuickChatOverviewThreads({
      threads,
      projects: [project("p1", "Nebula Notes"), project("p2", "Orbit")],
      preferredProjectId: "p1",
      limit: 1,
      topUpLimit: 1,
      labels,
      now: 10_000_000,
    });
    expect(rows.map((row) => row.thread.id)).toEqual(["current", "alone", "other"]);
  });

  it("does not treat standalone rows as current-project rows for a null affiliation", () => {
    expect(isPreferredProjectQuickChatThread(thread("alone-direct", "Standalone", null, 9_900_000), null)).toBe(false);
    const entries = [
      { thread: thread("alone-new", "Standalone newest", null, 9_900_000), detail: "Standalone" },
      { thread: thread("alone-old", "Standalone older", null, 9_800_000), detail: "Standalone" },
      { thread: thread("other", "Other project", "p2", 9_700_000), detail: "Orbit" },
    ];
    const rows = balanceQuickChatOverviewThreads(entries, null);
    expect(rows.map((row) => row.thread.id)).toEqual(["alone-new", "alone-old", "other"]);
    expect(rows.filter((row) => row.thread.projectId === null).length).toBe(2);
  });

  it("balances current, other-project and standalone families when a project affiliation exists", () => {
    const entries = [
      { thread: thread("other", "Other project", "p2", 9_900_000), detail: "Orbit" },
      { thread: thread("alone", "Standalone", null, 9_800_000), detail: "Standalone" },
      { thread: thread("current", "Current project", "p1", 9_700_000), detail: "Nebula Notes" },
    ];
    const rows = balanceQuickChatOverviewThreads(entries, "p1");
    expect(rows.map((row) => row.thread.id)).toEqual(["other", "alone", "current"]);
    expect(new Set(rows.map((row) => row.thread.id))).toEqual(new Set(["other", "alone", "current"]));
  });
});
