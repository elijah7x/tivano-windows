// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-06.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app

/**
 * P2-32 (frozen MarkdownView streaming-cache reuse): streaming parse
 * coordinators live per thread, not per component mount. Switching back to
 * a running chat therefore resumes its incremental parse state instead of
 * rebuilding the whole timeline.
 *
 * The cache is deliberately small: the visible chat plus a handful of
 * recently visited threads. Evicted coordinators are disposed so their
 * deferred parses cannot publish into a stale mount.
 */
import {
  StreamingMarkdownCoordinator,
  type MarkdownLabels,
} from "./markdown";

export type MdCoordMap = Map<string, StreamingMarkdownCoordinator>;

export const MD_COORD_CACHE_MAX = 4;

/** LRU: keys are reinserted on every hit so the most recent survivor is
 *  always the selected/open thread rather than insertion-order noise. */
const cache = new Map<string, MdCoordMap>();

export function mdCoordMapFor(threadId: string): MdCoordMap {
  const hit = cache.get(threadId);
  if (hit) {
    cache.delete(threadId);
    cache.set(threadId, hit);
    return hit;
  }
  const map: MdCoordMap = new Map();
  cache.set(threadId, map);
  while (cache.size > MD_COORD_CACHE_MAX) {
    const oldest = cache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    const evicted = cache.get(oldest);
    cache.delete(oldest);
    if (evicted) for (const coord of evicted.values()) coord.dispose();
  }
  return map;
}

/** Fetch or create the coordinator for one message, re-binding the landed
 *  callback on every mount. A disposed survivor (evicted while a stale map
 *  object was still referenced) is replaced rather than silently dead. */
export function mdCoordEntry(
  map: MdCoordMap,
  messageId: string,
  onLanded: () => void,
): StreamingMarkdownCoordinator {
  let coord = map.get(messageId);
  if (coord?.isDisposed) {
    map.delete(messageId);
    coord = undefined;
  }
  if (!coord) {
    coord = new StreamingMarkdownCoordinator(onLanded);
    map.set(messageId, coord);
  } else {
    coord.setOnLanded(onLanded);
  }
  return coord;
}

/** Test hook: dispose everything and empty the cache. */
export function clearMdCoordCache(): void {
  for (const map of cache.values()) {
    for (const coord of map.values()) coord.dispose();
    map.clear();
  }
  cache.clear();
}

/** Memory-pressure hook: drop coordinator state but keep the thread map
 *  shells alive so mounted components' memoized map identities stay valid. */
export function clearMdCoordCacheForMemoryPressure(): void {
  for (const map of cache.values()) {
    for (const coord of map.values()) coord.dispose();
    map.clear();
  }
}

/** Test hook: current cache size. */
export function mdCoordCacheSize(): number {
  return cache.size;
}

export type { MarkdownLabels };
