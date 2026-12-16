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
import { Sidebar } from "../src/renderer/components/Sidebar";
import { sidebarTaskDayTitle, sidebarTaskGroups } from "../src/renderer/sidebarTaskGroups";
import { indexTokens, queryClauses, ThreadSearchIndex } from "../src/renderer/threadSearchIndex";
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
    const pinned = thread("pinned-task", at(yesterday, 9), { title: "Pinned task", isPinned: true });
    const ordinary = thread("ordinary-task", at(today, 12), { title: "Ordinary task" });
    const snapshot = {
      projects: [],
      threads: [parent, helper, pinned, ordinary],
      selectedThreadId: null,
      activeTurns: {},
      settings: defaultSettings(),
    } as unknown as Snapshot;
    clientStore.snapshot = snapshot;
    (globalThis as { window?: unknown }).window = {
      tivano: { platform: "win32", invoke: async () => ({}), onEvent: () => () => {} },
    };

    const html = renderToStaticMarkup(
      createElement(Sidebar, {
        snapshot,
        onOpenSettings: () => {},
        onOpenPalette: () => {},
      }),
    );
    expect(html).toContain('data-task-group="pinned"');
    expect(html).toContain("Pinned");
    expect(html).toContain("Today");
    expect(html).toContain("Yesterday");
    expect(html.indexOf("Pinned task")).toBeLessThan(html.indexOf("Ordinary task"));
    expect(html.indexOf("Parent task")).toBeLessThan(html.indexOf("Helper task"));
    expect(html).toContain("helper-row");
  });

  it("classifies Today, Yesterday, same-week weekday, and older date headers", () => {
    const wednesday = new Date(2026, 11, 16, 15, 0, 0, 0).getTime();
    const start = (time: number) => {
      const d = new Date(time);
      d.setHours(0, 0, 0, 0);
      return d.getTime();
    };
    expect(sidebarTaskDayTitle(start(wednesday), wednesday).kind).toBe("today");
    expect(sidebarTaskDayTitle(start(wednesday - DAY), wednesday).kind).toBe("yesterday");
    expect(sidebarTaskDayTitle(start(wednesday - 2 * DAY), wednesday).kind).toBe("weekday");
    expect(sidebarTaskDayTitle(start(wednesday - 10 * DAY), wednesday).kind).toBe("date");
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
    const noHit = thread("no-hit", 8, {
      title: "Nothing relevant",
      messages: [message("a2", "assistant", "ordinary response")],
    });
    const index = new ThreadSearchIndex([bodyHit, toolHit, noHit], []);

    const result = index.search("quicksilver", undefined, 10);
    expect(result.orderedIDs).toEqual(["body-hit", "tool-hit"]);
    expect(result.totalCount).toBe(2);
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
