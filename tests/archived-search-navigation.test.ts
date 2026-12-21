// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Frozen SettingsNavigation archived-search handoff: the palette's fold row
// seeds the archive search exactly once; later plain visits start empty.

import { describe, expect, it } from "vitest";
import {
  consumePendingArchiveSearchQuery,
  handoffArchivedChatsSearch,
  peekPendingArchiveSearchQuery,
} from "../src/renderer/archivedSearchNavigation";

describe("archived search navigation handoff", () => {
  it("peeks without consuming and consumes exactly once", () => {
    consumePendingArchiveSearchQuery();
    handoffArchivedChatsSearch("nebula");

    expect(peekPendingArchiveSearchQuery()).toBe("nebula");
    // StrictMode replay safety: repeated peeks stay stable.
    expect(peekPendingArchiveSearchQuery()).toBe("nebula");

    expect(consumePendingArchiveSearchQuery()).toBe("nebula");
    expect(peekPendingArchiveSearchQuery()).toBeNull();
    expect(consumePendingArchiveSearchQuery()).toBeNull();
  });

  it("a newer handoff replaces an unconsumed older one", () => {
    consumePendingArchiveSearchQuery();
    handoffArchivedChatsSearch("first");
    handoffArchivedChatsSearch("second");
    expect(consumePendingArchiveSearchQuery()).toBe("second");
    expect(consumePendingArchiveSearchQuery()).toBeNull();
  });
});
