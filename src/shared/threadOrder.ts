// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-10-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F01/F02 affiliation ordering — frozen AppModel.threads(in:) sort:
// pinned first, then sortOrder ascending, threads never reordered (nil
// sortOrder) stay on top, newest createdAt last. The v3.2.2 activity
// ordering below translates ChatThread.orderedByActivity from Library.swift
// and AppModel.sidebarThreads from AppModel.swift.

import { threadNeedsAttention } from "./skylight";
import type { ChatThread, Project } from "./types";

export function startOfLocalDay(time: number): number {
  const d = new Date(time);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function sameLocalDay(a: number, b: number): boolean {
  const left = new Date(a);
  const right = new Date(b);
  return (
    left.getFullYear() === right.getFullYear() &&
    left.getMonth() === right.getMonth() &&
    left.getDate() === right.getDate()
  );
}

export function activityTimestamp(thread: ChatThread): number {
  return thread.activityAt ?? thread.updatedAt;
}

function validActivityOrder(thread: ChatThread): number | undefined {
  if (thread.activityOrder === undefined || thread.activityOrderDay === undefined) return undefined;
  return sameLocalDay(thread.activityOrderDay, activityTimestamp(thread)) ? thread.activityOrder : undefined;
}

/** Frozen ChatThread.orderedByActivity: a manual place counts only on the
 *  day it was taken; unplaced threads lead, then activity recency breaks ties. */
export function compareThreadsByActivity(a: ChatThread, b: ChatThread): number {
  const left = validActivityOrder(a);
  const right = validActivityOrder(b);
  if (left !== undefined && right !== undefined && left !== right) return left - right;
  if (left === undefined && right !== undefined) return -1;
  if (left !== undefined && right === undefined) return 1;
  return activityTimestamp(b) - activityTimestamp(a);
}


/** Frozen isStandaloneListCandidate plus the activity layout's top-level
 *  helper exclusion. Project threads use sortOrder instead. */
export function isActivityListCandidate(thread: ChatThread): boolean {
  return (
    thread.projectId === null &&
    !thread.isArchived &&
    !thread.isInPanel &&
    !thread.hydraHead &&
    !thread.parentThreadId
  );
}

/** Frozen SidebarView.sameTaskGroup: attention rows form one reorder group,
 *  pinned rows another, and unpinned rows reorder only inside their local day. */
export function sameActivityGroup(moving: ChatThread, target: ChatThread): boolean {
  if (!isActivityListCandidate(moving) || !isActivityListCandidate(target)) return false;
  const movingAttention = threadNeedsAttention(moving);
  if (movingAttention !== threadNeedsAttention(target)) return false;
  if (movingAttention) return true;
  if (!!moving.isPinned !== !!target.isPinned) return false;
  return moving.isPinned === true || sameLocalDay(activityTimestamp(moving), activityTimestamp(target));
}

export function compareThreads(a: ChatThread, b: ChatThread): number {
  if (!!a.isPinned !== !!b.isPinned) return a.isPinned ? -1 : 1;
  const l = a.sortOrder;
  const r = b.sortOrder;
  if (l !== undefined && r !== undefined && l !== r) return l - r;
  if (l === undefined && r !== undefined) return -1;
  if (l !== undefined && r === undefined) return 1;
  return b.createdAt - a.createdAt;
}

/** The sidebar-visible order for one affiliation: non-archived threads
 *  sorted by the frozen comparator. */
export function threadsInAffiliation(
  threads: readonly ChatThread[],
  projectId: string | null,
): ChatThread[] {
  return threads
    // F22: Hydra heads stay out of the sidebar/palette — they surface
    // in the lead's head panel instead (frozen parity).
    .filter((t) => t.projectId === projectId && !t.isArchived && !t.hydraHead)
    .slice()
    .sort(compareThreads);
}

function sidebarCandidate(thread: ChatThread): boolean {
  return (
    !thread.isArchived &&
    !thread.hydraHead &&
    thread.isInPanel !== true
  );
}

interface HelperLayout {
  childIds: Set<string>;
  byParent: Map<string, ChatThread[]>;
}

/** Closed helpers ride directly under their parent, newest-first. Orphaned
 *  helpers keep the ordinary row the Windows sidebar already gives them. */
function helperLayout(threads: readonly ChatThread[]): HelperLayout {
  const visibleIds = new Set(threads.map((thread) => thread.id));
  const childIds = new Set<string>();
  const byParent = new Map<string, ChatThread[]>();
  for (const thread of threads) {
    if (!thread.parentThreadId || !visibleIds.has(thread.parentThreadId)) continue;
    childIds.add(thread.id);
    byParent.set(thread.parentThreadId, [...(byParent.get(thread.parentThreadId) ?? []), thread]);
  }
  for (const children of byParent.values()) children.sort((a, b) => b.createdAt - a.createdAt);
  return { childIds, byParent };
}

function expandWithHelpers(rows: readonly ChatThread[], layout: HelperLayout): ChatThread[] {
  return rows.flatMap((thread) => [thread, ...(layout.byParent.get(thread.id) ?? [])]);
}

function projectSidebarRows(
  threads: readonly ChatThread[],
  projectId: string,
  layout: HelperLayout,
): ChatThread[] {
  const rows = threads
    .filter((thread) => thread.projectId === projectId && !layout.childIds.has(thread.id))
    .slice()
    .sort(compareThreads);
  return expandWithHelpers(rows, layout);
}

/** Frozen AppModel.sidebarThreads task partition: attention rows, pinned
 *  rows, then local-day groups in descending day order, each using
 *  orderedByActivity. Helpers are not standalone rows; they follow parents. */
function activitySidebarRows(
  threads: readonly ChatThread[],
  layout: HelperLayout,
): ChatThread[] {
  const mains = threads.filter(
    (thread) => thread.projectId === null && !layout.childIds.has(thread.id),
  );
  const attention = mains
    .filter((thread) => !thread.parentThreadId && threadNeedsAttention(thread))
    .slice()
    .sort(compareThreadsByActivity);
  const attentionIds = new Set(attention.map((thread) => thread.id));
  const rest = mains.filter((thread) => !attentionIds.has(thread.id));
  const pinned = rest.filter((thread) => thread.isPinned).slice().sort(compareThreadsByActivity);
  const byDay = new Map<number, ChatThread[]>();
  for (const thread of rest.filter((row) => !row.isPinned)) {
    const day = startOfLocalDay(activityTimestamp(thread));
    byDay.set(day, [...(byDay.get(day) ?? []), thread]);
  }
  const days = [...byDay.keys()].sort((a, b) => b - a);
  const ordered = [
    ...attention,
    ...pinned,
    ...days.flatMap((day) => byDay.get(day)!.slice().sort(compareThreadsByActivity)),
  ];
  return expandWithHelpers(ordered, layout);
}

/** The sidebar's full visible order (no search filter): expanded unshelved
 *  projects in project order, then the Tasks activity layout — what
 *  previous/next thread shortcuts, numeric selection, archive/delete
 *  neighbor choice, and markdown prewarming walk (frozen AppModel.sidebarThreads). */
export function visibleThreads(
  projects: readonly Project[],
  threads: readonly ChatThread[],
): ChatThread[] {
  const candidates = threads.filter(sidebarCandidate);
  const layout = helperLayout(candidates);
  const out: ChatThread[] = [];
  for (const p of projects) {
    if (!p.expanded || p.isShelved) continue;
    out.push(...projectSidebarRows(candidates, p.id, layout));
  }
  out.push(...activitySidebarRows(candidates, layout));
  return out;
}
