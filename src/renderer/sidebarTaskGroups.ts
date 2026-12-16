// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-16.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Ported from Tivano v3.2.2 (tag v3.2.2):
//   Tivano/App/Views/Sidebar/SidebarView.swift (activityGroups)
//   Tivano/Core/Models/Library.swift (ChatThread.orderedByActivity)

import { activityTimestamp, compareThreadsByActivity, startOfLocalDay } from "../shared/threadOrder";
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

/** Frozen SidebarView.activityGroups: pinned tasks lead in their own section;
 *  unpinned tasks are first grouped by activity-day descending local day, and
 *  only the rows inside each resulting group use the frozen per-day activity
 *  order. v3.2.2 uses the day title only as a merge key and renders no row
 *  header for these groups. */
export function sidebarTaskGroups(tasks: readonly ChatThread[]): SidebarTaskGroups {
  const pinned = tasks.filter((thread) => thread.isPinned).slice().sort(compareThreadsByActivity);
  const unpinned = tasks.filter((thread) => !thread.isPinned).slice().sort((a, b) => activityTimestamp(b) - activityTimestamp(a));
  const dayGroups: SidebarTaskDayGroup[] = [];
  for (const thread of unpinned) {
    const dayStart = startOfLocalDay(activityTimestamp(thread));
    const key = String(dayStart);
    const last = dayGroups[dayGroups.length - 1];
    if (last && last.key === key) last.threads.push(thread);
    else dayGroups.push({ key, dayStart, threads: [thread] });
  }
  for (const group of dayGroups) group.threads.sort(compareThreadsByActivity);
  return { pinned, dayGroups };
}
