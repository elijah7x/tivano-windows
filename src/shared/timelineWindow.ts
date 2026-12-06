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

/** The mounted window anchored by item identity rather than by a fixed
 * suffix. Once `startKey` points at an item, appending rows at the end keeps
 * that same first row mounted; a missing key falls back to the newest tail so
 * rewound or regrouped history cannot strand the window. */
export function timelineAnchoredSlice<T>(
  items: readonly T[],
  visible: number,
  startKey: string | null,
  keyOf: (item: T) => string,
): { shown: T[]; hidden: number; startIndex: number; startKey: string | null } {
  const tailStart = Math.max(0, items.length - Math.max(0, visible));
  let startIndex = tailStart;
  if (startKey !== null) {
    const anchored = items.findIndex((item) => keyOf(item) === startKey);
    if (anchored >= 0) startIndex = anchored;
  }
  if (startIndex >= items.length) startIndex = tailStart;
  const first = items[startIndex];
  return {
    shown: items.slice(startIndex),
    hidden: startIndex,
    startIndex,
    startKey: first === undefined ? null : keyOf(first),
  };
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
 * pin. Content growth, layout settling and programmatic snaps never do.
 * `delta` is the reader residual after measured programmatic writes (including
 * a collapse clamp) have been subtracted, so a shrink clamp itself never
 * reaches this predicate. `preProgrammaticDistanceFromBottom` preserves how
 * far the reader had moved away from the end before a coalesced snap wrote
 * the scrollport back to it. */
export function scrollFollowRelease(
  distanceFromBottom: number,
  delta: number,
  userScrolling: boolean,
  unexplainedUp = false,
  preProgrammaticDistanceFromBottom = 0,
): boolean {
  const releaseDistance = Math.max(distanceFromBottom, preProgrammaticDistanceFromBottom);
  return (userScrolling || unexplainedUp) &&
    releaseDistance > 0.5 &&
    delta < -0.1;
}

/** True when the writes applied since the previous scroll event account
 * for the whole raw movement. Once their measured delta is subtracted, any
 * nonzero residual is reader/layout movement and must not stay suppressed
 * merely because streaming keeps snapping. */
export function scrollWriteExplained(
  readerDelta: number,
  pendingWrites: number,
): boolean {
  return pendingWrites > 0 && Math.abs(readerDelta) <= 0.1;
}

/** The scrollTop change produced when a document shrink clamps an offset
 * past the new maximum. Recording that measured clamp lets the reader-delta
 * accounting separate window collapse from a genuine upward scroll. */
export function scrollShrinkClampDelta(args: {
  previousTop: number;
  previousHeight: number;
  nextHeight: number;
  viewportHeight: number;
}): number {
  const { previousTop, previousHeight, nextHeight, viewportHeight } = args;
  if (nextHeight >= previousHeight) return 0;
  const nextMaximumTop = Math.max(0, nextHeight - viewportHeight);
  return Math.min(previousTop, nextMaximumTop) - previousTop;
}

/** Residual upward movement counts as scrollbar/keyboard input only when it
 * is not already explained by a deliberate input event, a settling
 * programmatic scroll, or a document shrink clamping scrollTop. Those cases
 * are layout/scroll machinery, not reader intent. */
export function scrollUnexplainedUp(args: {
  delta: number;
  userScrolling: boolean;
  programmatic: boolean;
  heightShrank: boolean;
}): boolean {
  return args.delta < -0.1 &&
    !args.userScrolling &&
    !args.programmatic &&
    !args.heightShrank;
}

/** Keys Chromium uses for scrollport navigation when the timeline itself has
 * focus. Marking them as reader input keeps keyboard scrolling distinct from
 * layout clamping without treating every unexplained layout move as input. */
export function isTimelineScrollKey(key: string): boolean {
  return key === "PageUp" ||
    key === "PageDown" ||
    key === "ArrowUp" ||
    key === "ArrowDown" ||
    key === "Home" ||
    key === "End" ||
    key === " ";
}

/** Distance from the end just before the reader residual in the current
 * scroll event, measured against the current document height. Bottom growth
 * while unpinned does not emit a DOM scroll event, so the previous event's
 * distance can be stale; `distanceFromBottom + readerDelta` reconstructs the
 * pre-move distance without depending on that stale record. */
export function scrollPreReaderDistanceFromBottom(
  distanceFromBottom: number,
  readerDelta: number,
): number {
  return Math.max(0, distanceFromBottom + readerDelta);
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
