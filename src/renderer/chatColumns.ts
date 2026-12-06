// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-06.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-32 retained chat-column ordering, mirroring the bounded hidden column
// retention in the frozen macOS ThreadColumns owner.

import type { ChatThread } from "../shared/types";

/** Hidden columns retained behind the shown one (frozen keptLimit). */
export const CHAT_COLUMNS_KEPT = 8;

/** Move `threadId` to the shown/most-recent slot, unique and bounded. */
export function nextChatColumnOrder(
  order: readonly string[],
  threadId: string,
  limit = CHAT_COLUMNS_KEPT + 1,
): string[] {
  return [threadId, ...order.filter((id) => id !== threadId)].slice(0, limit);
}

/** Frozen memory-pressure policy: critical drops every hidden column;
 *  ordinary pressure keeps at most two hidden columns behind the shown one. */
export function memoryPressureChatColumnOrder(
  order: readonly string[],
  critical: boolean,
): string[] {
  return order.slice(0, critical ? 1 : 3);
}

/** Resolve the active plus retained hidden columns. Deleted threads always
 *  drop out; archived threads may remain only while they are the active
 *  selection (the archive flow itself is responsible for leaving them). */
export function retainedChatColumns(
  threads: readonly ChatThread[],
  selectedThreadId: string | null,
  order: readonly string[],
  limit = CHAT_COLUMNS_KEPT + 1,
): ChatThread[] {
  if (!selectedThreadId || !threads.some((thread) => thread.id === selectedThreadId)) return [];
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  return [selectedThreadId, ...order.filter((id) => id !== selectedThreadId)]
    .map((id) => byId.get(id))
    .filter((thread): thread is ChatThread =>
      thread !== undefined && (thread.id === selectedThreadId || thread.isArchived !== true),
    )
    .slice(0, limit);
}
