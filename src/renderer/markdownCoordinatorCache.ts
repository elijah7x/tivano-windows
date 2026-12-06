// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-06.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app

/**
 * P2-32 (frozen MarkdownView streaming-cache reuse): streaming parse
 * coordinators live per thread, not per component mount. Switching back to
 * a running chat therefore resumes its incremental parse state instead of
 * rebuilding the whole timeline.
 *
 * The cache is deliberately small: the visible chat plus a handful of
 * recently visited threads. A mounted retained column pins its map with a
 * reference count, so LRU eviction never disposes parse state from underneath
 * that column. Evicted-but-pinned maps stay registered, which keeps thread
 * removal and memory pressure able to dispose every coordinator they own.
 */
import { StreamingMarkdownCoordinator } from "./markdown";

export type MdCoordMap = Map<string, StreamingMarkdownCoordinator>;

export const MD_COORD_CACHE_MAX = 4;

type CacheEntry = {
  map: MdCoordMap;
  refs: number;
};

/** `cache` is the LRU owner. `entries` additionally tracks pinned maps after
 *  LRU eviction; without that second registry an evicted mounted column could
 *  keep allocating coordinators in a map no lifecycle hook could reach. */
const cache = new Map<string, CacheEntry>();
const entries = new Map<string, CacheEntry>();

function disposeMap(map: MdCoordMap): void {
  for (const coord of map.values()) coord.dispose();
  map.clear();
}

function disposeEntry(entry: CacheEntry): void {
  disposeMap(entry.map);
}

function ensureEntry(threadId: string, preferredMap?: MdCoordMap): CacheEntry {
  const hit = entries.get(threadId);
  if (hit) return hit;
  const entry: CacheEntry = { map: preferredMap ?? new Map(), refs: 0 };
  entries.set(threadId, entry);
  return entry;
}

function cacheEntry(threadId: string, entry: CacheEntry): void {
  if (!cache.has(threadId)) cache.set(threadId, entry);
}

export function mdCoordMapFor(threadId: string): MdCoordMap {
  const entry = ensureEntry(threadId);
  cacheEntry(threadId, entry);
  return entry.map;
}

/** Pin a mounted component's map for as long as that component can still
 *  render with it. The map object is passed back so an effect remount after
 *  an eviction/release pair cannot accidentally re-create a detached shell. */
export function retainMdCoordThread(threadId: string, map?: MdCoordMap): void {
  const entry = ensureEntry(threadId, map);
  entry.refs += 1;
  cacheEntry(threadId, entry);
}

/** Release one mounted component. If the map is no longer registered (for
 *  example the thread itself was dropped first), dispose the stale shell the
 *  component still holds instead of letting future coordinators orphan. */
export function releaseMdCoordThread(threadId: string, map?: MdCoordMap): void {
  const entry = entries.get(threadId);
  if (!entry || (map && entry.map !== map)) {
    if (map) disposeMap(map);
    return;
  }
  entry.refs = Math.max(0, entry.refs - 1);
  if (entry.refs === 0 && !cache.has(threadId)) {
    disposeEntry(entry);
    entries.delete(threadId);
  }
}

/** Mark a thread's coordinator map as used by a committed visible component,
 *  then evict only the least-recently-used overflow. Pinned maps leave the
 *  LRU but stay registered and undisposed; touching them later reinserts the
 *  same map instead of orphaning it. */
export function touchMdCoordThread(threadId: string): void {
  const entry = ensureEntry(threadId);
  if (cache.has(threadId)) cache.delete(threadId);
  cache.set(threadId, entry);
  while (cache.size > MD_COORD_CACHE_MAX) {
    const oldest = cache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    const evicted = cache.get(oldest);
    cache.delete(oldest);
    if (evicted && evicted.refs <= 0) {
      disposeEntry(evicted);
      entries.delete(oldest);
    }
  }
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

/** Drop one removed thread immediately instead of letting its parse state
 *  wait for LRU eviction. This intentionally includes pinned maps: removal
 *  wins over column retention, and the component release path tolerates the
 *  already-unregistered map. */
export function dropMdCoordThread(threadId: string): void {
  const entry = entries.get(threadId);
  if (!entry) return;
  cache.delete(threadId);
  entries.delete(threadId);
  disposeEntry(entry);
}

/** Test hook: dispose everything and empty both registries. */
export function clearMdCoordCache(): void {
  for (const entry of entries.values()) disposeEntry(entry);
  entries.clear();
  cache.clear();
}

/** Memory-pressure hook: drop coordinator state but keep the thread map
 *  shells alive so mounted components' memoized map identities stay valid.
 *  Iterating `entries` (not just the LRU) also reaches pinned maps that were
 *  evicted while their columns remained mounted. */
export function clearMdCoordCacheForMemoryPressure(): void {
  for (const entry of entries.values()) disposeEntry(entry);
}

/** Test hook: current LRU cache size. */
export function mdCoordCacheSize(): number {
  return cache.size;
}
