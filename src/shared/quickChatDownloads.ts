// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-14.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Quick Chat download rows, translated from Tivano macOS v3.2.2
// Tivano/App/Views/Composer/ComposerContextPopover.swift: matchingDownloads
// keeps the service order, filters names by the search needle, and shows only
// the first download on the overview tab.

import type { DownloadItem } from "./types";

export function matchingQuickChatDownloads(
  items: readonly DownloadItem[],
  query: string,
  overview: boolean,
): DownloadItem[] {
  const needle = query.trim().toLowerCase();
  const filtered = needle.length === 0
    ? [...items]
    : items.filter((item) => item.name.toLowerCase().includes(needle));
  return overview ? filtered.slice(0, 1) : filtered;
}

export function quickChatFilesEmptyLabel(recentDownloadsEnabled: boolean): string {
  return recentDownloadsEnabled
    ? "No workspace files or recent downloads"
    : "No workspace files";
}
