// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-12.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// canChangeThreadAffiliation in Tivano/App/AppModel.swift (v3.4.0): an
// unstarted lead chat may change location; helpers, chats with descendants,
// worktree creation in flight, branched chats, and live/started chats may
// not. Windows keeps Hydra heads in a separate hydraHead field rather than
// parentThreadId, so this port rejects that same head role explicitly.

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
    thread.continuation !== undefined ||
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
