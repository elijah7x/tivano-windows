// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-14.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Untitled-thread sentinel translated from Tivano macOS v3.2.2
// Tivano/Core/Models/Library.swift (ChatThread.displayTitle): the stored
// value stays the frozen English key, while visible surfaces render it
// through the active locale.

export const UNTITLED_THREAD_TITLE = "New thread";

export function displayThreadTitle(title: string, t: (key: string) => string): string {
  return title === UNTITLED_THREAD_TITLE ? t(UNTITLED_THREAD_TITLE) : title;
}
