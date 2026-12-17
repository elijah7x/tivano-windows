// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-11.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Legacy turn identity shared by rewind/branch and the timeline.

import type { Message } from "./types";

/**
 * Pre-A22 stores did not persist `turnId` on user rows. Such a row is the
 * prompt of the first tagged turn row it directly precedes; an untagged
 * non-user row breaks that adjacency, exactly as the frozen timeline
 * grouping does. The returned map is keyed by message id and contains only
 * legacy untagged user rows whose owning turn can be inferred.
 */
export function inferredLegacyUserTurnIds(messages: readonly Message[]): Map<string, string> {
  const inferred = new Map<string, string>();
  let pendingUsers: Message[] = [];
  for (const m of messages) {
    if (m.turnId !== undefined) {
      for (const u of pendingUsers) inferred.set(u.id, m.turnId);
      pendingUsers = [];
    } else if (m.role === "user") {
      pendingUsers.push(m);
    } else {
      pendingUsers = [];
    }
  }
  return inferred;
}

/** Canonical turn identity for a message, including the legacy inference. */
export function effectiveMessageTurnId(
  m: Message,
  inferred: ReadonlyMap<string, string>,
): string | undefined {
  return m.turnId ?? (m.role === "user" ? inferred.get(m.id) : undefined);
}

