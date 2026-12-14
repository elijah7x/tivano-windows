// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-14.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Quick Chat recent-download row matching, pinned to frozen
// ComposerContextPopover.matchingDownloads.

import { describe, expect, it } from "vitest";
import { matchingQuickChatDownloads, quickChatFilesEmptyLabel } from "../src/shared/quickChatDownloads";
import type { DownloadItem } from "../src/shared/types";

function item(id: string, name: string): DownloadItem {
  return { id, name, size: 128, isImage: false, mtime: 1 };
}

describe("quick chat recent-download rows", () => {
  const rows = [item("1", "alpha-notes.txt"), item("2", "Beta Archive.zip"), item("3", "notes-final.pdf")];

  it("keeps the service order when the search needle is empty", () => {
    expect(matchingQuickChatDownloads(rows, "", false).map((row) => row.id)).toEqual(["1", "2", "3"]);
    expect(matchingQuickChatDownloads(rows, "   ", false).map((row) => row.id)).toEqual(["1", "2", "3"]);
  });

  it("filters by a case-insensitive name needle without reordering matches", () => {
    expect(matchingQuickChatDownloads(rows, "NOTES", false).map((row) => row.id)).toEqual(["1", "3"]);
    expect(matchingQuickChatDownloads(rows, "archive", false).map((row) => row.id)).toEqual(["2"]);
    expect(matchingQuickChatDownloads(rows, "missing", false)).toEqual([]);
  });

  it("limits the overview tab to the first matching download", () => {
    expect(matchingQuickChatDownloads(rows, "", true).map((row) => row.id)).toEqual(["1"]);
    expect(matchingQuickChatDownloads(rows, "notes", true).map((row) => row.id)).toEqual(["1"]);
  });

  it("uses empty wording that matches whether downloads are listed", () => {
    expect(quickChatFilesEmptyLabel(true)).toBe("No workspace files or recent downloads");
    expect(quickChatFilesEmptyLabel(false)).toBe("No workspace files");
  });
});
