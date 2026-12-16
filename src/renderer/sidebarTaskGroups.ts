// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-16.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Ported from Tivano v3.2.2 (tag v3.2.2):
//   Tivano/App/Views/Sidebar/SidebarView.swift (tasksActivityGroups)
//   Tivano/Core/Models/Library.swift (orderedByActivity)
// The Windows thread record does not yet persist the frozen per-day
// activityOrder stamp; the existing manual sortOrder is its local counterpart,
// with the same updatedAt-descending fallback inside each group.

import type { ChatThread } from "../shared/types";

export interface SidebarTaskDayGroup {
  key: string;
  dayStart: number;
  threads: ChatThread[];
}

export interface SidebarTaskGroups {
  pinned: ChatThread[];
  dayGroups: SidebarTaskDayGroup[];
}

const startOfDay = (time: number): number => {
  const d = new Date(time);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

const byActivity = (a: ChatThread, b: ChatThread): number => {
  // orderedByActivity's Windows counterpart: the existing manual sortOrder
  // is the activity-order stamp this build has; unplaced threads lead, then
  // activity recency breaks ties exactly like the frozen fallback.
  const left = a.sortOrder;
  const right = b.sortOrder;
  if (left !== undefined && right !== undefined && left !== right) return left - right;
  if (left === undefined && right !== undefined) return -1;
  if (left !== undefined && right === undefined) return 1;
  return b.updatedAt - a.updatedAt;
};

/** Frozen SidebarView.tasksActivityGroups: pinned tasks lead in their own
 *  section, then unpinned tasks are split into consecutive local-day groups
 *  after sorting by activity. */
export function sidebarTaskGroups(tasks: readonly ChatThread[]): SidebarTaskGroups {
  const pinned = tasks.filter((thread) => thread.isPinned).slice().sort(byActivity);
  const unpinned = tasks.filter((thread) => !thread.isPinned).slice().sort(byActivity);
  const dayGroups: SidebarTaskDayGroup[] = [];
  for (const thread of unpinned) {
    const dayStart = startOfDay(thread.updatedAt);
    const key = String(dayStart);
    const last = dayGroups[dayGroups.length - 1];
    if (last && last.key === key) last.threads.push(thread);
    else dayGroups.push({ key, dayStart, threads: [thread] });
  }
  return { pinned, dayGroups };
}

export type SidebarTaskDayTitle =
  | { kind: "today" }
  | { kind: "yesterday" }
  | { kind: "weekday"; dayStart: number }
  | { kind: "date"; dayStart: number };

/** Frozen activityGroupTitle classification: Today, Yesterday, the weekday
 *  inside the current week, otherwise the date. */
export function sidebarTaskDayTitle(dayStart: number, now = Date.now()): SidebarTaskDayTitle {
  const today = startOfDay(now);
  const yesterday = today - 24 * 60 * 60 * 1000;
  if (dayStart === today) return { kind: "today" };
  if (dayStart === yesterday) return { kind: "yesterday" };
  const day = new Date(dayStart);
  const current = new Date(today);
  const startOfWeek = new Date(current);
  const weekday = (startOfWeek.getDay() + 6) % 7;
  startOfWeek.setDate(startOfWeek.getDate() - weekday);
  startOfWeek.setHours(0, 0, 0, 0);
  if (day >= startOfWeek && day < current) return { kind: "weekday", dayStart };
  return { kind: "date", dayStart };
}
