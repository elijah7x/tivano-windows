// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-06.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-26 (frozen TimelineWindow): chat history pages — the window opens on
// a handful of blocks for the first paint, grows to its resting size a
// beat later, then pages back as the reader scrolls up, and collapses
// while the tail is followed past the eager limit.

export const TIMELINE_WINDOW = {
  /** The blocks built before the first frame lands. */
  firstPaint: 3,
  /** The resting window once the thread is open. */
  initial: 12,
  /** A page of history per scroll-back. */
  page: 10,
  /** Following the end past this many blocks drops the window to initial. */
  eagerLimit: 96,
} as const;

/** The tail `visible` items of `items` plus how many stay unrendered —
 *  the window always keeps the newest end, so scroll-back never moves
 *  the bottom anchor. */
export function timelineSlice<T>(
  items: readonly T[],
  visible: number,
): { shown: T[]; hidden: number } {
  const hidden = Math.max(0, items.length - Math.max(0, visible));
  return { shown: items.slice(hidden), hidden };
}

/** The window size after the open paint: firstPaint → initial, unless the
 *  reader already paged back further. */
export function timelineGrownOpen(visible: number): number {
  return Math.max(visible, TIMELINE_WINDOW.initial);
}

/** The window size after a scroll-back page — `page` more, clamped at the
 *  thread's total so the final partial page still lands exactly at the head. */
export function timelinePagedBack(visible: number, total: number): number {
  return Math.min(visible + TIMELINE_WINDOW.page, Math.max(0, total));
}

/** The window size that mounts item `idx`: the tail reaching back to it,
 *  so a minimap jump can find its row (minimap ticks list every block,
 *  mounted or not). */
export function timelineJumpWindow(total: number, idx: number): number {
  return Math.max(0, total - idx);
}

/** Frozen eagerLimit: while the reader follows the end (live tail), a
 *  window grown past the limit collapses back to initial; a reader who
 *  paged up keeps what they loaded. */
export function timelineFollowReset(
  visible: number,
  following: boolean,
): number {
  return following && visible > TIMELINE_WINDOW.eagerLimit
    ? TIMELINE_WINDOW.initial
    : visible;
}

/** Scroll target after a prepend, measured as document growth rather than
 * a stale viewport offset. `currentScrollTop` is read at commit time, so
 * wheel/touch movement that arrived while the prepend was pending remains
 * instead of being undone by the restoration. */
export function timelinePrependTargetScrollTop(
  currentScrollTop: number,
  beforeDocumentTop: number,
  afterDocumentTop: number,
): number {
  return Math.max(0, currentScrollTop + afterDocumentTop - beforeDocumentTop);
}

/** Reader movement inside one scroll event: raw scrollTop movement minus
 * the displacement the timeline itself applied programmatically. Bottom
 * appends do not move scrollTop on their own, so this stays meaningful
 * even when streaming growth changed scrollHeight since the previous event. */
export function scrollReaderDelta(
  scrollTop: number,
  previousTop: number,
  programmaticDelta: number,
): number {
  return scrollTop - previousTop - programmaticDelta;
}

/** Frozen `shouldUnfollow`: only a genuine upward reader move — or an
 * upward scrollbar/keyboard move no input event explains — releases the
 * pin. Content growth, layout settling and programmatic snaps never do. */
export function scrollFollowRelease(
  distanceFromBottom: number,
  delta: number,
  userScrolling: boolean,
  unexplainedUp = false,
): boolean {
  return (userScrolling || unexplainedUp) &&
    distanceFromBottom > 0.5 &&
    delta < -0.1;
}

/** Frozen 8px re-pin band: scrolling down into it re-arms follow. */
export function scrollFollowRepin(
  distanceFromBottom: number,
  previousDistance: number,
): boolean {
  return distanceFromBottom < previousDistance && distanceFromBottom <= 8;
}

/** Frozen one-page-per-scroll-gesture history trigger. Exact-top landings
 * bypass the cooldown so hard-top arrivals still load when wheel input
 * keeps producing scroll events; the top pill covers the no-event case. */
export function shouldPageHistory(args: {
  scrollTop: number;
  viewportHeight: number;
  delta: number;
  hidden: number;
  lastPageAt: number;
  now: number;
}): boolean {
  const { scrollTop, viewportHeight, delta, hidden, lastPageAt, now } = args;
  if (hidden <= 0 || scrollTop >= viewportHeight) return false;
  if (!(delta < -0.1 || scrollTop <= 0)) return false;
  return scrollTop <= 0 || now - lastPageAt >= 450;
}
