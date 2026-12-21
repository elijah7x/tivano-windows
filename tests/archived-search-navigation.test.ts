// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Frozen SettingsNavigation archived-search handoff: the palette's fold row
// seeds the archive search exactly once; later plain visits start empty.

import { beforeEach, describe, expect, it } from "vitest";
import {
  archiveSearchNavigationRevision,
  clearPendingArchiveSearch,
  consumePendingArchiveSearchQuery,
  consumePendingOpenAllArchived,
  handoffArchivedChatsSearch,
  peekPendingArchiveSearchQuery,
  peekPendingOpenAllArchived,
} from "../src/renderer/archivedSearchNavigation";

beforeEach(() => {
  clearPendingArchiveSearch();
});

describe("archived search navigation handoff", () => {
  it("peeks without consuming and consumes exactly once", () => {
    handoffArchivedChatsSearch("nebula");

    expect(peekPendingArchiveSearchQuery()).toBe("nebula");
    // StrictMode replay safety: repeated peeks stay stable.
    expect(peekPendingArchiveSearchQuery()).toBe("nebula");

    expect(consumePendingArchiveSearchQuery()).toBe("nebula");
    expect(peekPendingArchiveSearchQuery()).toBeNull();
    expect(consumePendingArchiveSearchQuery()).toBeNull();
  });

  it("a newer handoff replaces an unconsumed older one", () => {
    handoffArchivedChatsSearch("first");
    handoffArchivedChatsSearch("second");
    expect(consumePendingArchiveSearchQuery()).toBe("second");
    expect(consumePendingArchiveSearchQuery()).toBeNull();
  });

  it("carries one exact full-archive revision and clears it with the handoff", () => {
    const before = archiveSearchNavigationRevision();
    expect(peekPendingOpenAllArchived()).toBe(false);

    handoffArchivedChatsSearch("nebula");
    expect(archiveSearchNavigationRevision()).toBeGreaterThan(before);
    expect(peekPendingOpenAllArchived()).toBe(true);
    expect(consumePendingOpenAllArchived()).toBe(true);
    expect(consumePendingOpenAllArchived()).toBe(false);

    handoffArchivedChatsSearch("stale");
    clearPendingArchiveSearch();
    expect(peekPendingArchiveSearchQuery()).toBeNull();
    expect(peekPendingOpenAllArchived()).toBe(false);
    expect(consumePendingOpenAllArchived()).toBe(false);
  });
});
