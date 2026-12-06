// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-06.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-32 retained chat-column ordering, mirroring the bounded hidden column
// retention in the frozen macOS ThreadColumns owner.

import type { ChatThread } from "../shared/types";

/** Hidden columns retained behind the shown one (frozen keptLimit). */
export const CHAT_COLUMNS_KEPT = 8;

/**
 * `order` is DOM/mount order. It deliberately does not change when an old
 * column is selected again: moving a scrollable subtree in the DOM can reset
 * its scroll position in Chromium. `recent` is the separate least-recently
 * used eviction order (most recent first), like the frozen owner's order.
 */
export interface ChatColumnOrderState {
  order: string[];
  recent: string[];
}

export const EMPTY_CHAT_COLUMN_ORDER: ChatColumnOrderState = {
  order: [],
  recent: [],
};

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

/** Record one selection, appending only genuinely new columns to the stable
 *  mount order and evicting the least-recently-used hidden overflow. */
export function nextChatColumnOrder(
  state: ChatColumnOrderState,
  threadId: string,
  limit = CHAT_COLUMNS_KEPT + 1,
): ChatColumnOrderState {
  const order = state.order.includes(threadId)
    ? [...state.order]
    : [...state.order, threadId];
  let recent = [threadId, ...state.recent.filter((id) => id !== threadId)];
  while (order.length > limit) {
    let victim: string | undefined;
    for (let i = recent.length - 1; i >= 0; i--) {
      const id = recent[i]!;
      if (id !== threadId && order.includes(id)) {
        victim = id;
        break;
      }
    }
    victim ??= order.find((id) => id !== threadId);
    if (victim === undefined) break;
    const at = order.indexOf(victim);
    order.splice(at, 1);
    recent = recent.filter((id) => id !== victim);
  }
  if (sameIds(order, state.order) && sameIds(recent, state.recent)) return state;
  return { order, recent };
}

/** Remove ids whose threads no longer exist, plus archived threads that are
 *  not the active selection. Without this pruning dead ids can occupy the
 *  recent list and cause a later overflow eviction to drop a live column. */
export function pruneChatColumnOrder(
  state: ChatColumnOrderState,
  threads: readonly ChatThread[],
  selectedThreadId: string | null,
): ChatColumnOrderState {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const keep = (id: string): boolean => {
    const thread = byId.get(id);
    return thread !== undefined && (id === selectedThreadId || thread.isArchived !== true);
  };
  const order = state.order.filter(keep);
  const recent = state.recent.filter(keep);
  if (sameIds(order, state.order) && sameIds(recent, state.recent)) return state;
  return { order, recent };
}

/** Frozen memory-pressure policy: critical pressure drops every hidden
 *  column; ordinary pressure keeps at most two hidden columns. The survivors
 *  keep their existing DOM order. */
export function memoryPressureChatColumnOrder(
  state: ChatColumnOrderState,
  critical: boolean,
): ChatColumnOrderState {
  const keep = new Set(state.recent.slice(0, critical ? 1 : 3));
  const order = state.order.filter((id) => keep.has(id));
  const recent = state.recent.filter((id) => keep.has(id));
  if (sameIds(order, state.order) && sameIds(recent, state.recent)) return state;
  return { order, recent };
}

/** Resolve active plus retained hidden columns in stable mount order.
 *  Deleted threads always drop out; archived threads may remain only while
 *  they are the active selection. A just-selected id is ordered through the
 *  same bounded transition before the first active paint. */
export function retainedChatColumns(
  threads: readonly ChatThread[],
  selectedThreadId: string | null,
  state: ChatColumnOrderState,
  limit = CHAT_COLUMNS_KEPT + 1,
): ChatThread[] {
  if (!selectedThreadId || !threads.some((thread) => thread.id === selectedThreadId))
    return [];
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  // A just-selected new id reaches this render before the ordering effect
  // commits it. Apply the same pure bounded ordering transition here so the
  // active column can never be sliced off the end of a full retained set.
  const effective = state.order.includes(selectedThreadId)
    ? state
    : nextChatColumnOrder(state, selectedThreadId, limit);
  return effective.order
    .map((id) => byId.get(id))
    .filter((thread): thread is ChatThread =>
      thread !== undefined && (thread.id === selectedThreadId || thread.isArchived !== true),
    )
    .slice(0, limit);
}

/** Render-sequence input for one retained column. The selected column also
 *  listens to its direct helper and Hydra-head children because their panels
 *  live inside that column while their thread objects mutate independently.
 *  Hidden columns deliberately ignore those dependent sequences: their panels
 *  are inactive or unmounted, and activation itself repaints with the latest
 *  graph. Structural child additions/removals also replace the active shell's
 *  threads array, while the sum carries later in-place child publications. */
export function chatColumnStreamRenderSeq(
  threads: readonly ChatThread[],
  threadId: string,
  renderSeq: (threadId: string) => number,
  includeDependentPanels: boolean,
  dependentVisible: (threadId: string) => boolean = () => true,
): number {
  let seq = renderSeq(threadId);
  if (!includeDependentPanels) return seq;
  for (const thread of threads) {
    if (thread.id === threadId || thread.isArchived === true) continue;
    if (
      (thread.parentThreadId === threadId || thread.hydraHead?.leadId === threadId) &&
      dependentVisible(thread.id)
    )
      seq += renderSeq(thread.id);
  }
  return seq;
}
