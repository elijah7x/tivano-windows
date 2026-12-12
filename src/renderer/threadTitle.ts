// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-12.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// ChatThread.displayTitle in Tivano/Core/Models/Library.swift (v3.2.2): the
// stored untitled sentinel localizes for display only; renames and persistence
// keep the raw title.

export const UNTITLED_THREAD_TITLE = "New thread";

export function threadDisplayTitle(
  title: string,
  t: (key: string, ...vars: string[]) => string,
): string {
  return title === UNTITLED_THREAD_TITLE ? t(UNTITLED_THREAD_TITLE) : title;
}
