// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-16.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Ported from Tivano v3.2.2 (tag v3.2.2):
//   Tivano/App/Views/Sidebar/SidebarView.swift (activityGroups, dayTitle)
//   Tivano/Core/Models/Library.swift (ChatThread.orderedByActivity)

import { compareThreadsByActivity, startOfLocalDay } from "../shared/threadOrder";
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

const DAY_MS = 24 * 60 * 60 * 1000;

/** Calendar-day difference without DST-shaped 23/25 hour days. */
function calendarDayDiff(fromDayStart: number, toDayStart: number): number {
  const from = new Date(fromDayStart);
  const to = new Date(toDayStart);
  const fromUtc = Date.UTC(from.getFullYear(), from.getMonth(), from.getDate());
  const toUtc = Date.UTC(to.getFullYear(), to.getMonth(), to.getDate());
  return Math.round((toUtc - fromUtc) / DAY_MS);
}

/** Frozen SidebarView.activityGroups: pinned tasks lead in their own section;
 *  unpinned tasks are first grouped by updatedAt-descending day, and only the
 *  rows inside each resulting group use the frozen per-day activity order. */
export function sidebarTaskGroups(tasks: readonly ChatThread[]): SidebarTaskGroups {
  const pinned = tasks.filter((thread) => thread.isPinned).slice().sort(compareThreadsByActivity);
  const unpinned = tasks.filter((thread) => !thread.isPinned).slice().sort((a, b) => b.updatedAt - a.updatedAt);
  const dayGroups: SidebarTaskDayGroup[] = [];
  for (const thread of unpinned) {
    const dayStart = startOfLocalDay(thread.updatedAt);
    const key = String(dayStart);
    const last = dayGroups[dayGroups.length - 1];
    if (last && last.key === key) last.threads.push(thread);
    else dayGroups.push({ key, dayStart, threads: [thread] });
  }
  for (const group of dayGroups) group.threads.sort(compareThreadsByActivity);
  return { pinned, dayGroups };
}

export type SidebarTaskDayTitle =
  | { kind: "today" }
  | { kind: "yesterday" }
  | { kind: "weekday"; dayStart: number }
  | { kind: "date"; dayStart: number; includeYear: boolean };

/** Frozen activityGroupTitle classification: Today, Yesterday, the weekday
 *  for any row less than seven calendar days old, month+day in the current
 *  year, otherwise month+day+year. */
export function sidebarTaskDayTitle(dayStart: number, now = Date.now()): SidebarTaskDayTitle {
  const today = startOfLocalDay(now);
  const days = calendarDayDiff(dayStart, today);
  if (days === 0) return { kind: "today" };
  if (days === 1) return { kind: "yesterday" };
  if (days < 7) return { kind: "weekday", dayStart };
  const includeYear = new Date(dayStart).getFullYear() !== new Date(now).getFullYear();
  return { kind: "date", dayStart, includeYear };
}
