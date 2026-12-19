// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-16.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Regression coverage for the frozen sidebar Tasks activity grouping,
// body-aware popover search indexing, and helper-row metrics.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { defaultSettings } from "../src/main/store";
import { clientStore } from "../src/renderer/client";
import { CURRENT_FOCUS_WINDOW_MS, Sidebar, currentFocusSelection } from "../src/renderer/components/Sidebar";
import { sidebarTaskGroups } from "../src/renderer/sidebarTaskGroups";
import { indexTokens, queryClauses, ThreadSearchIndex } from "../src/shared/threadSearchIndex";
import type { ChatThread, Message, Snapshot } from "../src/shared/types";

const DAY = 24 * 60 * 60 * 1000;
const at = (time: number, hour: number) => {
  const d = new Date(time);
  d.setHours(hour, 0, 0, 0);
  return d.getTime();
};

function thread(id: string, updatedAt: number, extra: Partial<ChatThread> = {}): ChatThread {
  return {
    id,
    projectId: null,
    title: id,
    createdAt: updatedAt,
    updatedAt,
    messages: [],
    turn: null,
    sessionGrants: [],
    ...extra,
  };
}

function message(id: string, role: Message["role"], content: string, extra: Partial<Message> = {}): Message {
  return {
    id,
    role,
    content,
    status: "done",
    ts: 1,
    ...extra,
  };
}

describe("sidebar Tasks activity grouping", () => {
  it("places pinned tasks first and splits unpinned tasks into consecutive day groups", () => {
    const now = new Date();
    now.setHours(15, 0, 0, 0);
    const today = now.getTime();
    const yesterday = today - DAY;
    const older = today - 8 * DAY;
    const groups = sidebarTaskGroups([
      thread("old", at(older, 10)),
      thread("pinned-old", at(older, 12), { isPinned: true }),
      thread("today-early", at(today, 8)),
      thread("yesterday", at(yesterday, 11)),
      thread("today-late", at(today, 14)),
      thread("pinned-today", at(today, 13), { isPinned: true }),
    ]);

    expect(groups.pinned.map((th) => th.id)).toEqual(["pinned-today", "pinned-old"]);
    expect(groups.dayGroups.map((group) => group.threads.map((th) => th.id))).toEqual([
      ["today-late", "today-early"],
      ["yesterday"],
      ["old"],
    ]);
  });


  it("uses a same-day manual activity order and ignores it after the activity day changes", () => {
    const now = new Date();
    now.setHours(15, 0, 0, 0);
    const today = now.getTime();
    const todayStart = at(today, 0);
    const yesterdayStart = at(today - DAY, 0);
    const second = thread("manual-second", at(today, 9), {
      activityOrder: 1,
      activityOrderDay: todayStart,
    });
    const first = thread("manual-first", at(today, 8), {
      activityOrder: 0,
      activityOrderDay: todayStart,
    });
    const unplaced = thread("unplaced", at(today, 7));
    const stale = thread("stale-order", at(today, 10), {
      activityOrder: 0,
      activityOrderDay: yesterdayStart,
    });
    const groups = sidebarTaskGroups([second, first, unplaced, stale]);
    // Nil placement leads, newest-first; valid manual places then keep their
    // order. The stale stamp counts as nil because its day no longer matches.
    expect(groups.dayGroups[0]?.threads.map((th) => th.id)).toEqual([
      "stale-order",
      "unplaced",
      "manual-first",
      "manual-second",
    ]);
  });

  it("uses the activity timestamp, not metadata-only updatedAt mutations, for day grouping", () => {
    const now = new Date();
    now.setHours(15, 0, 0, 0);
    const today = now.getTime();
    const yesterday = today - DAY;
    const yesterdayStart = at(yesterday, 0);
    const first = thread("metadata-edit-first", at(today, 9), {
      activityAt: at(yesterday, 13),
      activityOrder: 0,
      activityOrderDay: yesterdayStart,
    });
    const second = thread("metadata-edit-second", at(today, 10), {
      activityAt: at(yesterday, 14),
      activityOrder: 1,
      activityOrderDay: yesterdayStart,
    });
    const ordinaryYesterday = thread("ordinary-yesterday", at(yesterday, 12), {
      activityAt: at(yesterday, 12),
    });
    const groups = sidebarTaskGroups([second, ordinaryYesterday, first]);

    expect(groups.dayGroups.map((group) => group.dayStart)).toEqual([yesterdayStart]);
    expect(groups.dayGroups[0]?.threads.map((th) => th.id)).toEqual([
      "ordinary-yesterday",
      "metadata-edit-first",
      "metadata-edit-second",
    ]);
  });

  it("renders the grouped Tasks sections and keeps helpers under their parent", () => {
    const now = new Date();
    now.setHours(15, 0, 0, 0);
    const today = now.getTime();
    const yesterday = today - DAY;
    const parent = thread("parent-task", at(yesterday, 10), { title: "Parent task" });
    const helper = thread("helper-task", at(today, 14), {
      title: "Helper task",
      parentThreadId: parent.id,
    });
    const hydraOne = thread("hydra-one", at(today, 13), {
      title: "Draft the outline",
      hydraHead: {
        leadId: parent.id,
        headIndex: 0,
        name: "Hank",
        task: "Draft the outline",
        batchId: "batch",
        status: "running",
        spawnedAt: at(today, 13),
      },
    });
    const hydraTwo = thread("hydra-two", at(today, 13) + 1, {
      title: "Verify the numbers",
      hydraHead: {
        leadId: parent.id,
        headIndex: 1,
        name: "Walter",
        task: "Verify the numbers",
        batchId: "batch",
        status: "running",
        spawnedAt: at(today, 13) + 1,
      },
    });
    const hydraThree = thread("hydra-three", at(today, 12) + 1, {
      title: "Review the draft",
      hydraHead: {
        leadId: parent.id,
        headIndex: 2,
        name: "Gus",
        task: "Review the draft",
        batchId: "batch",
        status: "completed",
        spawnedAt: at(today, 12) + 1,
      },
    });
    const pinned = thread("pinned-task", at(yesterday, 9), { title: "Pinned task", isPinned: true });
    const ordinary = thread("ordinary-task", at(today, 12), { title: "Ordinary task" });
    const snapshot: Snapshot = {
      projects: [],
      threads: [parent, helper, hydraOne, hydraTwo, hydraThree, pinned, ordinary],
      selectedThreadId: null,
      settings: defaultSettings(),
      info: {
        appVersion: "test",
        baselineTag: "v3.2.2",
        baselineCommit: "test",
        dataRoot: "test",
        providerId: "mock",
        providerLabel: "Mock",
        mock: true,
        mode: "mock",
        realCli: { status: "not-configured" },
        home: "test-home",
        worktreesDir: "test-worktrees",
      },
      rev: 0,
      tokenActivity: {},
    };
    clientStore.snapshot = snapshot;
    const globalWindow = globalThis as { window?: unknown };
    const previousWindow = globalWindow.window;
    globalWindow.window = {
      tivano: { platform: "win32", invoke: async () => ({}), onEvent: () => () => {} },
    };

    let html = "";
    try {
      html = renderToStaticMarkup(
        createElement(Sidebar, {
          snapshot,
          onOpenSettings: () => {},
          onOpenPalette: () => {},
        }),
      );
    } finally {
      if (previousWindow === undefined) delete globalWindow.window;
      else globalWindow.window = previousWindow;
    }
    expect(html).toContain('data-task-group="pinned"');
    expect(html).toContain("Pinned");
    // Frozen SidebarView emits headers for Needs attention and Pinned only;
    // day groups are ordering/reorder scopes, not visible section headers.
    expect(html).not.toContain("Today");
    expect(html).not.toContain("Yesterday");
    expect(html.indexOf("Pinned task")).toBeLessThan(html.indexOf("Ordinary task"));
    expect(html.indexOf("Parent task")).toBeLessThan(html.indexOf("Verify the numbers"));
    expect(html.indexOf("Verify the numbers")).toBeLessThan(html.indexOf("Draft the outline"));
    expect(html.indexOf("Draft the outline")).toBeLessThan(html.indexOf("Review the draft"));
    expect(html.indexOf("Review the draft")).toBeLessThan(html.indexOf("Helper task"));
    expect(html).toContain("helper-row");
    expect(html).toContain("hydra-row");
    expect(html).toContain("hydra-row completed");
  });

});

describe("current focus selection", () => {
  it("excludes archived, helper, in-panel, and Hydra-head entries", () => {
    const now = 100 * DAY;
    const live = thread("live", now - 1000);
    const rows = [
      live,
      thread("archived", now - 500, { isArchived: true }),
      thread("helper", now - 500, { parentThreadId: "live" }),
      thread("panel", now - 500, { isInPanel: true }),
      thread("hydra", now - 500, {
        hydraHead: {
          leadId: "live",
          headIndex: 0,
          name: "Head",
          task: "work",
          batchId: "batch",
          status: "running",
          spawnedAt: now - 500,
        },
      }),
    ];

    expect(currentFocusSelection(rows, now).items.map((th) => th.id)).toEqual(["live"]);
  });

  it("retains active rows past 24 hours without using them as the next expiry", () => {
    const now = 100 * DAY;
    const retainedOld = thread("retained-old", now - CURRENT_FOCUS_WINDOW_MS - 5000);
    const older = thread("older", now - 2000, { createdAt: now - 2000 });
    const newer = thread("newer", now - 1000, { createdAt: now - 1000 });
    const selection = currentFocusSelection([retainedOld, newer, older], now, new Set([retainedOld.id]));

    expect(selection.items.map((th) => th.id)).toEqual(["newer", "older", "retained-old"]);
    expect(selection.nextExpiry).toBe(older.updatedAt + CURRENT_FOCUS_WINDOW_MS);
    expect(currentFocusSelection([retainedOld], now).items).toEqual([]);
  });

  it("breaks update ties by newest creation and then ascending UUID string", () => {
    const now = 100 * DAY;
    const updatedAt = now - 1000;
    const createdAt = now - 2000;
    const rows = [
      thread("b-same", updatedAt, { createdAt }),
      thread("a-same", updatedAt, { createdAt }),
      thread("z-newer-created", updatedAt, { createdAt: createdAt + 1 }),
    ];

    expect(currentFocusSelection(rows, now).items.map((th) => th.id)).toEqual([
      "z-newer-created",
      "a-same",
      "b-same",
    ]);
  });
});

describe("thread body search index", () => {
  it("matches user, assistant, plan, and tool body text rather than only titles", () => {
    const bodyHit = thread("body-hit", 10, {
      title: "Unrelated title",
      messages: [
        message("u1", "user", "Please inspect the quicksilver regression."),
        message("a1", "assistant", "The quicksilver failure is in the tray."),
      ],
    });
    const toolHit = thread("tool-hit", 9, {
      title: "Another title",
      messages: [
        message("t1", "system", "", {
          kind: "tool",
          tool: { kind: "search", title: "search", detail: "found quicksilver in Sidebar", paths: [], state: "completed" },
        }),
      ],
    });
    const planHit = thread("plan-hit", 8, {
      title: "Plan title",
      messages: [
        message("p1", "system", "Plan: inspect quicksilver next", { kind: "plan" }),
      ],
    });
    const noHit = thread("no-hit", 7, {
      title: "Nothing relevant",
      messages: [message("a2", "assistant", "ordinary response")],
    });
    const index = new ThreadSearchIndex([bodyHit, toolHit, planHit, noHit], []);

    const result = index.search("quicksilver", undefined, 10);
    expect(new Set(result.orderedIDs)).toEqual(new Set(["body-hit", "tool-hit", "plan-hit"]));
    expect(result.totalCount).toBe(3);
    expect(index.search("tray regression").orderedIDs).toEqual(["body-hit"]);
  });

  it("keeps streaming, reasoning, todo, and notice content out of the searchable columns", () => {
    const th = thread("x", 1, {
      messages: [
        message("streaming", "assistant", "needle-stream", { status: "streaming" }),
        message("reasoning", "system", "needle-reasoning", { kind: "reasoning" }),
        message("todos", "system", "needle-todos", { kind: "todos" }),
        message("notice", "system", "needle-notice", { kind: "notice" }),
      ],
    });
    const index = new ThreadSearchIndex([th], []);
    expect(index.search("needle").orderedIDs).toEqual([]);
  });

  it("uses frozen CJK bigrams plus folded camel/alphanumeric prefix clauses", () => {
    expect(indexTokens("修复SidebarTray2026问题")).toContain("修复");
    expect(indexTokens("修复SidebarTray2026问题")).toContain("sidebar");
    expect(indexTokens("修复SidebarTray2026问题")).toContain("tray");
    expect(queryClauses("SidebarTray")).toEqual([
      { term: "sidebar", prefix: true },
      { term: "tray", prefix: true },
    ]);
    // Diacritics fold, but compatibility forms are not folded beyond the
    // frozen case/diacritic-insensitive contract.
    expect(indexTokens("Café")).toContain("cafe");
    expect(indexTokens("ﬁsh")).not.toContain("fish");
  });
});

describe("sidebar helper-row metrics", () => {
  it("uses the frozen 24px helper row rather than the standard 28px row", () => {
    const css = readFileSync(resolve(__dirname, "../src/renderer/styles.css"), "utf8");
    const standard = /\.row\s*\{[^}]*height:\s*28px/s.exec(css);
    const helperBlocks = [...css.matchAll(/\.row\.helper-row\s*\{([^}]*)\}/g)].map((m) => m[1]);
    expect(standard).not.toBeNull();
    expect(helperBlocks.length).toBeGreaterThan(0);
    expect(helperBlocks.at(-1)).toContain("height: 24px");
    expect(helperBlocks.at(-1)).toContain("min-height: 24px");
  });
});
