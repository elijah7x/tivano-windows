// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Frozen SettingsNavigation.openArchivedChatsSearch/consumePendingArchiveSearchQuery
// (Tivano v3.4.0, tag v3.4.0: Tivano/App/Views/Settings/SettingsView.swift).
// The command palette's "Show all archived matches" row hands its query to the
// archived-chats search inside Settings; the handoff is consumed exactly once.

let pendingQuery: string | null = null;
let archiveSearchRevision = 0;
let pendingOpenAllArchivedRevision = 0;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of [...listeners]) listener();
}

/** Tiny external-store bridge for the frozen archiveSearchRevision. Settings
 *  can already be open on the storage page when the palette hands off a new
 *  query, so the revision — not only mounting — must wake the archive page. */
export function subscribeArchiveSearchNavigation(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function archiveSearchNavigationRevision(): number {
  return archiveSearchRevision;
}

/** Frozen openArchivedChatsSearch: remember the query, advance the revision,
 *  and request the full archived-chats list for exactly that revision. */
export function handoffArchivedChatsSearch(query: string): void {
  pendingQuery = query;
  archiveSearchRevision += 1;
  if (archiveSearchRevision === 0) archiveSearchRevision = 1;
  pendingOpenAllArchivedRevision = archiveSearchRevision;
  notifyListeners();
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

/** Non-destructive read for the full-archive route initializer. */
export function peekPendingOpenAllArchived(): boolean {
  return pendingOpenAllArchivedRevision !== 0 && pendingOpenAllArchivedRevision === archiveSearchRevision;
}

/** Frozen consumePendingOpenAllArchived: only the exact navigation revision
 *  that carried a palette query may open the full archive automatically. */
export function consumePendingOpenAllArchived(): boolean {
  if (!peekPendingOpenAllArchived()) return false;
  pendingOpenAllArchivedRevision = 0;
  return true;
}

/** Frozen clearPendingArchiveSearch: dismissing Settings or leaving the
 *  archive drops both halves of an unconsumed handoff. */
export function clearPendingArchiveSearch(): void {
  pendingQuery = null;
  pendingOpenAllArchivedRevision = 0;
}
