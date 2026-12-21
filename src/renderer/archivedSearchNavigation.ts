// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Frozen SettingsNavigation.openArchivedChatsSearch/consumePendingArchiveSearchQuery
// (Tivano v3.4.0, tag v3.4.0: Tivano/App/Views/Settings/SettingsView.swift).
// The command palette's "Show all archived matches" row hands its query to the
// archived-chats search inside Settings; the handoff is consumed exactly once.

let pendingQuery: string | null = null;

export function handoffArchivedChatsSearch(query: string): void {
  pendingQuery = query;
}

/** Non-destructive read for a mounting archive view. Render initializers must
 *  stay pure under StrictMode replay; the mounted view clears the handoff in
 *  an effect instead. */
export function peekPendingArchiveSearchQuery(): string | null {
  return pendingQuery;
}

/** Frozen consumePendingArchiveSearchQuery: read-once semantics — a later
 *  plain visit to the archive must not resurrect an old palette query. */
export function consumePendingArchiveSearchQuery(): string | null {
  const query = pendingQuery;
  pendingQuery = null;
  return query;
}
