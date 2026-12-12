// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-12.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// canChangeThreadAffiliation in Tivano/App/AppModel.swift (v3.2.2): an
// unstarted lead chat may change location; helpers, Hydra/sub-agent heads,
// chats with descendants, branched or otherwise live/started chats may not.

import type { ChatThread } from "./types";

/** Shared frozen affiliation gate. `hasUserMessages` is injectable because
 *  the engine can read a lazy thread document while the renderer only has
 *  the loaded snapshot messages. */
export function canChangeThreadAffiliation(
  thread: ChatThread,
  threads: readonly ChatThread[],
  hasUserMessages = thread.messages.some((m) => m.role === "user"),
  worktreeCreationInFlight = false,
): boolean {
  if (
    thread.isArchived ||
    thread.parentThreadId !== undefined ||
    thread.hydraHead !== undefined ||
    thread.branchOrigin !== undefined ||
    thread.turn !== null ||
    thread.hasStartedTurn === true ||
    hasUserMessages ||
    worktreeCreationInFlight
  )
    return false;
  return !threads.some(
    (other) =>
      other.id !== thread.id &&
      (other.parentThreadId === thread.id || other.hydraHead?.leadId === thread.id),
  );
}
