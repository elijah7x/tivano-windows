// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-06.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-26 timeline paging: frozen TimelineWindow sizes (3/12/10/96), tail
// slicing, the open grow, scroll-back paging and the follow collapse.

import { describe, expect, it } from "vitest";
import {
  TIMELINE_WINDOW,
  isTimelineScrollKey,
  timelineAnchoredSlice,
  timelineFollowReset,
  timelineGrownOpen,
  timelineJumpWindow,
  timelinePagedBack,
  timelineSlice,
  scrollFollowRelease,
  scrollFollowRepin,
  scrollPreReaderDistanceFromBottom,
  scrollReaderDelta,
  scrollShrinkClampDelta,
  scrollUnexplainedUp,
  scrollWriteExplained,
  shouldPageHistory,
  timelinePrependTargetScrollTop,
} from "../src/shared/timelineWindow";

describe("timelineWindow", () => {
  it("carries frozen's sizes: firstPaint 3, initial 12, page 10, eagerLimit 96", () => {
    expect(TIMELINE_WINDOW).toEqual({
      firstPaint: 3,
      initial: 12,
      page: 10,
      eagerLimit: 96,
    });
  });

  it("slices the tail and counts what stays unrendered", () => {
    const items = Array.from({ length: 30 }, (_, i) => i);
    expect(timelineSlice(items, 12)).toEqual({
      shown: items.slice(18),
      hidden: 18,
    });
    expect(timelineSlice(items, 3).shown).toEqual([27, 28, 29]);
    // A window past the total shows everything and hides nothing.
    expect(timelineSlice(items, 40)).toEqual({ shown: items, hidden: 0 });
    expect(timelineSlice([], 12)).toEqual({ shown: [], hidden: 0 });
  });

  it("anchors the mounted window start by identity when rows append", () => {
    const keyOf = (item: number) => `row-${item}`;
    const items = Array.from({ length: 30 }, (_, i) => i);
    const initial = timelineAnchoredSlice(items, 12, "row-18", keyOf);
    expect(initial.shown[0]).toBe(18);
    expect(initial.hidden).toBe(18);

    // Appending a row must not evict row 18 from the front of the mounted
    // window just because the fixed suffix count stayed unchanged.
    const appended = timelineAnchoredSlice([...items, 30], 12, "row-18", keyOf);
    expect(appended.shown[0]).toBe(18);
    expect(appended.hidden).toBe(18);
    expect(appended.shown).toHaveLength(13);
    expect(appended.startKey).toBe("row-18");
  });

  it("falls back to the newest tail when an anchored row disappears", () => {
    const keyOf = (item: number) => `row-${item}`;
    const items = Array.from({ length: 30 }, (_, i) => i);
    const missing = timelineAnchoredSlice(items, 12, "row-not-present", keyOf);
    expect(missing.startIndex).toBe(18);
    expect(missing.shown).toEqual(items.slice(18));
    expect(timelineAnchoredSlice([], 12, null, keyOf)).toEqual({
      shown: [],
      hidden: 0,
      startIndex: 0,
      startKey: null,
    });
  });

  it("grows firstPaint to initial a beat after open", () => {
    expect(timelineGrownOpen(TIMELINE_WINDOW.firstPaint)).toBe(
      TIMELINE_WINDOW.initial,
    );
    // A reader who already paged back keeps the larger window.
    expect(timelineGrownOpen(20)).toBe(20);
  });

  it("pages back one page at a time, clamped at the thread head", () => {
    expect(timelinePagedBack(12, 100)).toBe(22);
    expect(timelinePagedBack(22, 100)).toBe(32);
    expect(timelinePagedBack(92, 100)).toBe(100);
    expect(timelinePagedBack(8, 4)).toBe(4);
  });

  it("grows the window to mount a jump target's row", () => {
    // Minimap ticks list every block; a jump to the oldest item of a
    // 40-item thread needs the whole tail mounted.
    expect(timelineJumpWindow(40, 0)).toBe(40);
    // The newest item is already inside any nonzero window.
    expect(timelineJumpWindow(40, 39)).toBe(1);
    // Middle of history mounts the tail reaching back to it.
    expect(timelineJumpWindow(40, 10)).toBe(30);
    expect(timelineJumpWindow(0, 0)).toBe(0);
  });

  it("collapses a window past eagerLimit only while following the end", () => {
    // 12 pages back from a 100-item thread: 12 + 10*9 = 102 > 96.
    expect(timelineFollowReset(102, true)).toBe(TIMELINE_WINDOW.initial);
    expect(timelineFollowReset(102, false)).toBe(102);
    // At the limit exactly, the window holds.
    expect(timelineFollowReset(96, true)).toBe(96);
    expect(timelineFollowReset(12, true)).toBe(12);
  });
});

describe("scroll-follow release contract", () => {
  it("releases only on genuine upward user scrolling away from the end", () => {
    expect(scrollFollowRelease(40, -12, true)).toBe(true);
    // No upward motion: content growth, layout settling and snaps stay pinned.
    expect(scrollFollowRelease(40, 0, true)).toBe(false);
    expect(scrollFollowRelease(40, 12, true)).toBe(false);
    // Upward motion without a reader gesture is not a release.
    expect(scrollFollowRelease(40, -12, false)).toBe(false);
    // Still pinned at the end: tiny upward jitter must not disengage.
    expect(scrollFollowRelease(0.4, -12, true)).toBe(false);
    // Scrollbar/keyboard movement no wheel/touch event explains still counts.
    expect(scrollFollowRelease(40, -12, false, true)).toBe(true);
  });

  it("separates reader movement from a coalesced programmatic snap", () => {
    // A 650px snap and a 50px upward wheel landing in one coalesced
    // scroll event still expose the reader's -50px part.
    expect(scrollReaderDelta(1600, 1000, 650)).toBe(-50);
    // The same snap plus a deliberate downward wheel exposes re-pin travel.
    expect(scrollReaderDelta(1700, 1000, 650)).toBe(50);
    // Content growth alone contributes no reader movement.
    expect(scrollReaderDelta(1000, 1000, 0)).toBe(0);
  });

  it("uses the pre-snap distance for a deterministic single-input coalesced release", () => {
    // One upward wheel moves the reader 50px away from the end, then a
    // streaming snap returns the scrollport before the coalesced scroll
    // event is evaluated. The post-snap distance is zero, but the pre-snap
    // distance proves the reader had left the bottom.
    const readerDelta = scrollReaderDelta(1600, 1000, 650);
    expect(readerDelta).toBe(-50);
    expect(scrollFollowRelease(0, readerDelta, true, false, 50)).toBe(true);
    // Without that preserved pre-snap position the same coalesced event
    // would incorrectly keep the pin armed.
    expect(scrollFollowRelease(0, readerDelta, true)).toBe(false);
  });

  it("measures an eager-limit collapse clamp separately from reader movement", () => {
    const clamp = scrollShrinkClampDelta({
      previousTop: 5900,
      previousHeight: 10000,
      nextHeight: 6200,
      viewportHeight: 600,
    });
    expect(clamp).toBe(-300);

    // Clamp-only motion disappears once the measured clamp is subtracted,
    // so it cannot release follow or arm history paging as unexplained input.
    const clampOnlyResidual = scrollReaderDelta(5600, 5900, clamp);
    expect(clampOnlyResidual).toBe(0);
    expect(scrollWriteExplained(clampOnlyResidual, 1)).toBe(true);
    expect(scrollFollowRelease(50, clampOnlyResidual, false)).toBe(false);

    // A wheel/scrollbar movement coalesced with that same collapse remains as
    // a negative residual and still releases follow.
    const readerResidual = scrollReaderDelta(5550, 5900, clamp);
    expect(readerResidual).toBe(-50);
    expect(scrollWriteExplained(readerResidual, 1)).toBe(false);
    expect(scrollFollowRelease(50, readerResidual, true)).toBe(true);
  });

  it("computes no collapse clamp when the old offset still fits or height grows", () => {
    expect(scrollShrinkClampDelta({
      previousTop: 5000,
      previousHeight: 10000,
      nextHeight: 6200,
      viewportHeight: 600,
    })).toBe(0);
    expect(scrollShrinkClampDelta({
      previousTop: 5900,
      previousHeight: 6200,
      nextHeight: 10000,
      viewportHeight: 600,
    })).toBe(0);
    expect(scrollWriteExplained(0, 0)).toBe(false);
  });

  it("does not treat programmatic settling or shrink clamping as unexplained reader input", () => {
    const base = {
      delta: -20,
      userScrolling: false,
      programmatic: false,
      heightShrank: false,
    };
    // A true residual can still be a scrollbar move whose input event was
    // not delivered to the timeline.
    expect(scrollUnexplainedUp(base)).toBe(true);
    expect(scrollUnexplainedUp({ ...base, programmatic: true })).toBe(false);
    expect(scrollUnexplainedUp({ ...base, heightShrank: true })).toBe(false);
    expect(scrollUnexplainedUp({ ...base, userScrolling: true })).toBe(false);
    expect(scrollUnexplainedUp({ ...base, delta: 20 })).toBe(false);
  });

  it("recognizes the keyboard keys that scroll a focused timeline", () => {
    expect(isTimelineScrollKey("PageUp")).toBe(true);
    expect(isTimelineScrollKey("ArrowDown")).toBe(true);
    expect(isTimelineScrollKey("Home")).toBe(true);
    expect(isTimelineScrollKey("a")).toBe(false);
    expect(isTimelineScrollKey("Enter")).toBe(false);
  });

  it("re-pins only while moving down into the frozen 8px band", () => {
    expect(scrollFollowRepin(8, 20)).toBe(true);
    expect(scrollFollowRepin(4, 20)).toBe(true);
    expect(scrollFollowRepin(8.1, 20)).toBe(false);
    // Moving away from the end never re-pins.
    expect(scrollFollowRepin(8, 4)).toBe(false);
  });

  it("measures the pre-move bottom distance against the current document height", () => {
    // Streaming growth while unpinned emits no scroll event, so a jump back
    // to the end can be the first event since the reader was at dist 0. The
    // 140px downward residual reconstructs the actual pre-move distance.
    const repinPrevious = scrollPreReaderDistanceFromBottom(0, 140);
    expect(repinPrevious).toBe(140);
    expect(scrollFollowRepin(0, repinPrevious)).toBe(true);

    // After a small upward release to dist 4, another 20px of streaming
    // growth makes the pre-move distance 24 when scrolling back down 18px
    // into the band at dist 6.
    const bandPrevious = scrollPreReaderDistanceFromBottom(6, 18);
    expect(bandPrevious).toBe(24);
    expect(scrollFollowRepin(6, bandPrevious)).toBe(true);

    // Distances cannot be negative even when a coalesced upward residual is
    // evaluated after a snap has already returned the scrollport to the end.
    expect(scrollPreReaderDistanceFromBottom(0, -50)).toBe(0);
  });

  it("preserves reader movement that arrives while a prepend is pending", () => {
    // The anchor row moves down by 600 document units when the page mounts.
    // If the reader wheel-scrolls 120px farther down before that commit,
    // restoration adds only the document growth to the commit-time position.
    expect(timelinePrependTargetScrollTop(1120, 2000, 2600)).toBe(1720);
    // Upward pre-commit movement is likewise preserved rather than undone.
    expect(timelinePrependTargetScrollTop(960, 2000, 2600)).toBe(1560);
    // No movement collapses to the ordinary measured prepend shift.
    expect(timelinePrependTargetScrollTop(1000, 2000, 2600)).toBe(1600);
    expect(timelinePrependTargetScrollTop(100, 500, 450)).toBe(50);
  });

  it("pages once per gesture inside the top screenful, with a hard-top exception", () => {
    const base = {
      scrollTop: 100,
      viewportHeight: 600,
      delta: -30,
      hidden: 20,
      lastPageAt: 1000,
      now: 1600,
    };
    expect(shouldPageHistory(base)).toBe(true);
    // Cooldown blocks chained paging from one gesture outside hard-top.
    expect(shouldPageHistory({ ...base, now: 1200 })).toBe(false);
    // At exact top the cooldown does not strand the reader.
    expect(shouldPageHistory({ ...base, scrollTop: 0, now: 1200 })).toBe(true);
    // No hidden history, downward motion, or outside the top screenful: no page.
    expect(shouldPageHistory({ ...base, hidden: 0 })).toBe(false);
    expect(shouldPageHistory({ ...base, delta: 30, scrollTop: 100 })).toBe(false);
    expect(shouldPageHistory({ ...base, scrollTop: 600 })).toBe(false);
  });
});
