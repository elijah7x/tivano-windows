// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-10-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Isolated persistence: a single JSON document under a configurable data
// root, written atomically, guarded by an exclusive lock file. P2-82 ports
// the hot/cold library split and unreadable-history holds from Tivano for
// macOS v3.4.0 (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Services/Store/LibraryPartitionStore.swift
//   Tivano/Services/Store/Storage.swift
//   Tivano/App/Runtime/ThreadRuntime+HistoryGuard.swift
// Write
// ownership is explicit: a Store that failed open() — or never opened —
// never writes and never releases another instance's lock. Corrupt input is
// preserved aside only when the backup itself succeeds; a store written by
// a newer schema fails closed instead of being silently wiped.

import {
  copyFileSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  readdirSync,
  renameSync,
  lstatSync,
  writeFileSync,
  existsSync,
  realpathSync,
  unlinkSync,
  rmSync,
} from "node:fs";
import { resolve, join, dirname, basename, relative, isAbsolute, posix, win32 } from "node:path";
import { randomUUID } from "node:crypto";
import { SCHEMA_VERSION, type Settings, type StoreFile } from "../shared/types";
import {
  CorruptStoreError,
  NewerStoreError,
  checkThreadIntegrity,
  validateColdStoreHead,
  validateStoreHead,
  validateTurnSegment,
} from "./storeDoc";

export const STORE_FILENAME = "store.json";
export const COLD_STORE_FILENAME = "store-cold.json";
export const LOCK_FILENAME = "store.lock";
export const TURNS_DIRNAME = "turns";

export interface StoreLoadResult {
  data: StoreFile;
  /** Present when corrupt store data or orphaned turn segments were preserved aside. */
  recoveredFrom?: string;
  /** Present when turn segments were preserved aside during recovery. */
  recoveredSegmentsFrom?: string;
  /** F30: honest segment hydration report — a missing/corrupt turn file
   *  never silently rewrites itself. */
  segments?: { missing: string[]; skipped: string[]; migrated: boolean };
}

interface SegmentPreservation {
  evidencePath?: string;
  rollback: () => void;
}

export function emptyStore(): StoreFile {
  return {
    schemaVersion: SCHEMA_VERSION,
    projects: [],
    threads: [],
    settings: defaultSettings(),
    ui: { selectedThreadId: null },
  };
}

export function defaultSettings(): Settings {
  return { theme: "system", appearanceMode: "system", language: "system", alwaysAllow: [], controlLeftAlpha: true };
}

/** Canonicalize the data root and refuse anything that is not a real directory. */
export function resolveDataRoot(input: string): string {
  const abs = resolve(input);
  mkdirSync(abs, { recursive: true });
  const stat = lstatSync(abs);
  if (stat.isSymbolicLink())
    throw new Error(`data root must not be a symlink: ${abs}`);
  if (!stat.isDirectory())
    throw new Error(`data root is not a directory: ${abs}`);
  return realpathSync(abs);
}

/**
 * Platform-correct containment check. `p` selects the path semantics
 * (posix or win32) so the rule can be exercised for both without a Windows
 * machine — this validates the *semantics*, not real Windows behaviour.
 * Inside means: resolved target equals the root or is a descendant. Only
 * a whole `..` path component escapes — names like `..notes` stay legal;
 * same-prefix siblings ("/root-evil", "C:\iso2"), different drive letters
 * and UNC paths are all rejected.
 */
export function isInsideRoot(
  root: string,
  candidate: string,
  p: typeof posix | typeof win32 = process.platform === "win32" ? win32 : posix,
): boolean {
  const base = p.resolve(root);
  const target = p.resolve(base, candidate);
  const rel = p.relative(base, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel));
}

interface LockContent {
  pid?: unknown;
  at?: unknown;
  token?: unknown;
}

const GUARD_ATTEMPTS = 5;
const GUARD_BASE_DELAY_MS = 8;

export class StoreLock {
  private held = false;
  /** Unique per-instance marker written inside our own lock file. */
  private readonly token = randomUUID();
  /**
   * Critical-section directory: `store.lock.guard`. Every mutation of the
   * lock file — create, stale reclaim, release unlink — happens only while
   * this process holds the guard, so two contenders can never interleave
   * mid-operation. mkdir is atomic; whoever created it owns it.
   */
  private readonly guardPath: string;

  constructor(private readonly path: string) {
    this.guardPath = `${path}.guard`;
  }

  isHeld(): boolean {
    return this.held;
  }

  private pause(ms: number): void {
    // Synchronous bounded wait for guard contention — the critical section
    // is microseconds long, so a few short retries cover hand-off.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  }

  /**
   * Run `fn` inside the mkdir guard. Returns "busy" when another
   * participant keeps the guard beyond bounded retries — we never delete
   * a guard we did not create (KNOWN LIMITATION: a process crashing while
   * holding the guard leaves `store.lock.guard/` behind; that is the
   * documented manual-recovery case — refuse rather than steal).
   * Real fs errors propagate; contention alone returns "busy".
   */
  private withGuard<T>(fn: () => T): T | "busy" {
    for (let attempt = 0; attempt < GUARD_ATTEMPTS; attempt++) {
      let acquired = false;
      try {
        mkdirSync(this.guardPath);
        acquired = true;
        writeFileSync(
          join(this.guardPath, "owner"),
          JSON.stringify({ pid: process.pid, token: this.token, at: Date.now() }),
        );
      } catch (e) {
        if (acquired) {
          // The owner-file write failed: remove only the guard dir we just
          // created, then surface the real error.
          try {
            rmSync(this.guardPath, { recursive: true, force: true });
          } catch {
            /* best effort */
          }
          throw e;
        }
        const code = (e as NodeJS.ErrnoException).code;
        if (code !== "EEXIST") throw e; // real fs error, not contention
        this.pause(GUARD_BASE_DELAY_MS + Math.floor(Math.random() * GUARD_BASE_DELAY_MS));
        continue;
      }
      try {
        return fn();
      } finally {
        try {
          rmSync(this.guardPath, { recursive: true, force: true });
        } catch {
          /* stale guard stays for manual recovery — never force-delete */
        }
      }
    }
    return "busy";
  }

  /**
   * Exclusive-create lock. All work runs inside the mkdir guard: a lock
   * whose recorded owner provably died (ESRCH) is unlinked and recreated
   * atomically with respect to every other protocol participant. EPERM,
   * malformed or unreadable locks are treated as live: we fail rather than
   * steal.
   */
  acquire(): boolean {
    const result = this.withGuard(() => {
      if (this.tryCreateLocked()) return true;
      const info = this.readLock();
      if (!info || this.ownerState(info.pid) !== "dead") return false;
      try {
        unlinkSync(this.path);
      } catch {
        return false;
      }
      return this.tryCreateLocked();
    });
    return result === true;
  }

  private tryCreateLocked(): boolean {
    let fd: number;
    try {
      fd = openSync(this.path, "wx");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw e; // EPERM and friends are real errors, not contention
    }
    try {
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), token: this.token }));
    } catch (e) {
      // Under the guard this file is provably ours — remove it so it can
      // never masquerade as a foreign lock, then surface the real error.
      try {
        unlinkSync(this.path);
      } catch {
        /* best effort */
      }
      throw e;
    } finally {
      closeSync(fd);
    }
    this.held = true;
    return true;
  }

  private readLock(): LockContent | null {
    try {
      const v: unknown = JSON.parse(readFileSync(this.path, "utf8"));
      if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
      return v as LockContent;
    } catch {
      return null; // cannot inspect: assume alive rather than steal
    }
  }

  /**
   * Only ESRCH proves the owner is gone. kill() succeeding or EPERM means
   * something lives there; invalid pids and unreadable files are unknown —
   * all conservative failures.
   */
  private ownerState(pid: unknown): "alive" | "dead" | "unknown" {
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0 || pid > 4194304)
      return "unknown";
    if (pid === process.pid) return "alive";
    try {
      process.kill(pid, 0);
      return "alive";
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ESRCH" ? "dead" : "unknown";
    }
  }

  /**
   * Release only inside the guard and only while the file still carries
   * OUR token — a lock that changed hands is not ours to delete. When the
   * guard is contended or release fails, retain ownership and let the
   * caller retry; a failed close must not disable subsequent saves.
   */
  release(): void {
    if (!this.held) return;
    const result = this.withGuard(() => {
      const current = this.readLock();
      if (current && current.token === this.token) {
        try {
          unlinkSync(this.path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      return true;
    });
    if (result === "busy") throw new Error("store lock guard is busy; retry closing the store");
    this.held = false;
  }
}

/**
 * Resolve every component of `p` that physically exists (following links
 * at any depth) and append the not-yet-existing tail lexically. A dangling
 * final link resolves only as far as its parent, so callers must still
 * lstat the lexical path to refuse it.
 */
function deepestExistingRealpath(p: string): string {
  const tail: string[] = [];
  let cur = p;
  for (;;) {
    try {
      return join(realpathSync(cur), ...tail.reverse());
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return p; // reached a filesystem root — give up
      tail.push(basename(cur));
      cur = parent;
    }
  }
}

/**
 * `candidate` must stay inside `root` both lexically AND after resolving
 * the deepest physically-existing path (intermediate symlink/junction
 * escapes rejected). A dangling symlink at the tail — whose target does
 * not exist yet — resolves nowhere and is refused outright. Scope note:
 * this guards the fixed files this Store writes inside its authorized
 * root; it is not a general anti-TOCTOU primitive against a malicious
 * same-uid process swapping directories concurrently.
 */
export function isPathInsideRoot(root: string, candidate: string): boolean {
  const realRoot = realpathSync(root);
  const lexical = resolve(realRoot, candidate);
  if (!isInsideRoot(realRoot, lexical)) return false;
  if (!isInsideRoot(realRoot, deepestExistingRealpath(lexical))) return false;
  try {
    if (lstatSync(lexical).isSymbolicLink()) return false;
  } catch {
    /* does not exist — fine */
  }
  return true;
}

export class Store {
  readonly root: string;
  readonly file: string;
  readonly coldFile: string;
  private lock: StoreLock;
  private data: StoreFile = emptyStore();
  private writeTimer: NodeJS.Timeout | null = null;
  /** F30: last-serialized segment bytes per thread — unchanged segments
   *  skip their write; a corrupt segment never gets one so it can't be
   *  silently replaced. */
  private segmentCache = new Map<string, string>();
  /** Segments that failed to load — never written or swept by us. */
  private readonly protectedSegments = new Set<string>();
  /** P2-63: thread ids whose in-memory history was released under memory
   *  pressure while their on-disk turns/<id>.json remains intact. */
  private readonly releasedSegments = new Set<string>();
  /** True only after open() fully succeeded — the only state that may write. */
  private opened = false;
  private closed = false;
  private existedOnOpen = false;
  recoveredFrom?: string;
  /** Set when turn segments were preserved aside during recovery. */
  recoveredSegmentsFrom?: string;
  /** F30: the last open()'s segment hydration report — missing/corrupt
   *  turn files are surfaced honestly, never silently rewritten. */
  segmentReport: { missing: string[]; skipped: string[]; migrated: boolean } | undefined;
  /** P2-82: highest hot/cold write generation seen on disk. */
  private partitionGeneration = 0;
  /** Once true, the cold partition is part of the library even when it
   *  currently has zero archived rows; a missing cold file is corruption,
   *  not proof that every archived chat was deleted. */
  private coldPartitionEstablished = false;
  private hotPartitionCache: string | undefined;
  private coldPartitionCache: string | undefined;
  /** Effective last persisted partition per thread, used only to order
   *  destination-before-source writes when a chat crosses the split. */
  private readonly partitionLocation = new Map<string, "hot" | "cold">();
  /** Whether the one-time readable pre-split copy has already been made. */
  private archiveSplitCopyDone = false;
  /** True only when the hot file loaded at open still carried archived rows
   *  before any cold file existed — the upgrade migration this build must
   *  perform once. A first archive in a fresh install is not an upgrade. */
  private archiveSplitMigrationPending = false;
  /** Set when the last flush failed; the lock and the original file survive. */
  lastWriteError: string | undefined;

  constructor(root: string) {
    this.root = resolveDataRoot(root);
    this.file = join(this.root, STORE_FILENAME);
    this.coldFile = join(this.root, COLD_STORE_FILENAME);
    this.lock = new StoreLock(join(this.root, LOCK_FILENAME));
  }

  /**
   * Acquire the single-writer lock, then load the document. Anything that
   * fails after the lock is acquired releases exactly the lock we took.
   */
  open(): StoreLoadResult {
    if (this.opened || this.closed) throw new Error("store.open() may only be called once");
    if (!this.lock.acquire())
      throw new Error(
        `another instance holds the lock for ${this.root}; refusing to share the data root`,
      );
    try {
      if (!isPathInsideRoot(this.root, STORE_FILENAME))
        throw new Error(`refusing to read store through a link: ${this.file}`);
      if (!existsSync(this.file)) {
        this.existedOnOpen = false;
        if (existsSync(this.coldFile)) {
          this.lock.release();
          this.closed = true;
          throw new Error(
            `store head is missing while ${COLD_STORE_FILENAME} still exists; refusing to start clean and detach archived chats`,
          );
        }
        // A crash or failed recovery can leave live turn segments without a
        // head. Preserve them before the first empty flush, whose orphan
        // sweep would otherwise delete every sweep-eligible segment silently.
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        let preservation: SegmentPreservation;
        try {
          preservation = this.preserveSegmentsAside(stamp);
        } catch (segBackupErr) {
          this.lock.release();
          this.closed = true;
          throw new Error(
            `store head is missing and turn segments could not be preserved aside (${(segBackupErr as Error).message}); ` +
              `refusing to start clean and lose conversation history`,
          );
        }
        if (preservation.evidencePath) {
          this.recoveredFrom = preservation.evidencePath;
          this.recoveredSegmentsFrom = preservation.evidencePath;
        }
        this.data = emptyStore();
        this.opened = true;
        return {
          data: this.data,
          ...(preservation.evidencePath
            ? {
                recoveredFrom: preservation.evidencePath,
                recoveredSegmentsFrom: preservation.evidencePath,
              }
            : {}),
        };
      }
      const hotBytes = readFileSync(this.file);
      const parsed: unknown = JSON.parse(hotBytes.toString("utf8"));
      const hotHead = validateStoreHead(parsed);
      const hotExpectsColdPartition = hotHead.hasColdPartition === true;
      if (!existsSync(this.coldFile) && hotExpectsColdPartition) {
        throw new Error(
          `cold store is missing although ${STORE_FILENAME} records an established archive partition; refusing to treat archived chats as deleted`,
        );
      }
      let coldHead: ReturnType<typeof validateColdStoreHead> | null = null;
      if (existsSync(this.coldFile)) {
        if (!isPathInsideRoot(this.root, COLD_STORE_FILENAME))
          throw new Error(`refusing to read cold store through a link: ${this.coldFile}`);
        // A damaged cold index is fail-closed here rather than "recovered"
        // by dropping its rows: without those rows the orphan sweep could not
        // prove which turn segments still belong to archived chats.
        try {
          coldHead = validateColdStoreHead(JSON.parse(readFileSync(this.coldFile, "utf8")));
        } catch (coldErr) {
          throw new Error(
            `cold store could not be read safely (${(coldErr as Error).message}); original data is unchanged`,
          );
        }
      }
      const hotGeneration = hotHead.writeGeneration ?? 0;
      const coldGeneration = coldHead?.writeGeneration ?? 0;
      this.partitionGeneration = Math.max(hotGeneration, coldGeneration);
      this.coldPartitionEstablished = coldHead !== null || hotExpectsColdPartition;
      this.archiveSplitCopyDone = coldHead !== null;
      this.archiveSplitMigrationPending =
        coldHead === null && hotHead.threads.some((t) => t.isArchived === true);
      if (this.archiveSplitMigrationPending) {
        // A crash after copying the legacy head but before the first cold
        // write must not pile up a new pre-split copy on every retry. The
        // copies are byte-for-byte copies by contract, so an identical one
        // already satisfies the migration's safety copy.
        for (const f of readdirSync(this.root)) {
          if (!f.startsWith("store-before-archive-split-") || !f.endsWith(".json")) continue;
          try {
            if (readFileSync(join(this.root, f)).equals(hotBytes)) {
              this.archiveSplitCopyDone = true;
              break;
            }
          } catch {
            /* an unreadable candidate is not proof the legacy head was copied */
          }
        }
      }
      let mergedThreads = hotHead.threads;
      if (coldHead) {
        // P2-82 frozen LibraryPartitionStore recovery: a crash can leave a
        // thread in both files. The higher write generation is the newer
        // destination; equal generations are identical completed writes, so
        // the hot row is harmless. Cold-only rows are appended after hot
        // rows, preserving each file's own order inside the merged library.
        const coldById = new Map(coldHead.threads.map((t) => [t.id, t] as const));
        const hotIds = new Set(hotHead.threads.map((t) => t.id));
        mergedThreads = hotHead.threads.map((hotThread) => {
          const coldThread = coldById.get(hotThread.id);
          if (coldThread && coldGeneration > hotGeneration) {
            this.partitionLocation.set(hotThread.id, "cold");
            return coldThread;
          }
          this.partitionLocation.set(hotThread.id, "hot");
          return hotThread;
        });
        for (const coldThread of coldHead.threads) {
          if (hotIds.has(coldThread.id)) continue;
          this.partitionLocation.set(coldThread.id, "cold");
          mergedThreads.push(coldThread);
        }
      } else {
        for (const t of hotHead.threads) this.partitionLocation.set(t.id, "hot");
      }
      const mergedThreadIds = new Set(mergedThreads.map((t) => t.id));
      if (hotHead.ui.selectedThreadId !== null && !mergedThreadIds.has(hotHead.ui.selectedThreadId))
        throw new CorruptStoreError(`ui.selectedThreadId points at unknown thread`);
      // Partition generations and the cold-partition marker are write-path
      // metadata, not library state. They stay out of the in-memory document
      // so ordinary feature code can never edit or persist them accidentally.
      const {
        writeGeneration: _hotWriteGeneration,
        hasColdPartition: _hotHasColdPartition,
        ...hotLibrary
      } = hotHead;
      const head = { ...hotLibrary, threads: mergedThreads };
      const segments = { missing: [] as string[], skipped: [] as string[], migrated: false };
      if (head.turnStorage === "segments") {
        // F30: hydrate each thread's history from its own turn file. A
        // missing or corrupt segment empties that thread's history — it
        // never stalls the library and never silently rewrites itself
        // (skipped ids are protected until a real turn writes again).
        for (const t of head.threads) {
          const seg = this.loadTurnSegment(t.id);
          if (seg === "missing") {
            t.messages = [];
            t.turn = null;
            segments.missing.push(t.id);
          } else if (seg === "skipped") {
            t.messages = [];
            t.turn = null;
            segments.skipped.push(t.id);
            this.protectedSegments.add(t.id);
          } else {
            t.messages = seg.messages;
            t.turn = seg.turn;
          }
        }
      } else {
        // Legacy monolith — inline fields hydrate; the next flush writes
        // the segmented form (frozen fromPrevious migration).
        for (const t of head.threads) {
          t.messages ??= [];
          t.turn ??= null;
        }
        segments.migrated = head.threads.some(
          (t) => (t.messages?.length ?? 0) > 0 || t.turn != null,
        );
      }
      // P1-39 migration: the flag did not exist in older stores. A thread
      // with any prior history already started — without the backfill an
      // upgraded chat's next send would bind a worktree mid-conversation,
      // moving it to a HEAD tree lacking its uncommitted checkout edits.
      // ABSENT only: this build writes explicit false at createThread, so
      // a gate-failed first send (turn persisted, provider never ran)
      // keeps false across restarts and stays armed.
      for (const t of head.threads) {
        if (
          t.hasStartedTurn === undefined &&
          (t.turn != null || (t.messages?.some((m) => m.role === "user") ?? false))
        )
          t.hasStartedTurn = true;
        if (t.activityAt === undefined) t.activityAt = t.updatedAt;
      }
      this.data = head as StoreFile;
      this.segmentReport = segments;

      // Prime partition dirty caches when the indexes on disk are already a
      // clean split. Without this, the first save after every restart would
      // rewrite the cold index even when only an active chat changed —
      // exactly the write amplification the upstream partition exists to
      // avoid. Duplicates, wrong-partition rows, legacy monoliths and marker
      // migrations deliberately stay dirty so the next flush reconciles them.
      const hotDiskIds = new Set(hotHead.threads.map((t) => t.id));
      const hasDuplicatePartitionRows =
        coldHead !== null && coldHead.threads.some((t) => hotDiskIds.has(t.id));
      const rowsInExpectedPartitions =
        hotHead.threads.every((t) => t.isArchived !== true) &&
        (coldHead?.threads.every((t) => t.isArchived === true) ?? true);
      const markerMatchesPartition = (hotHead.hasColdPartition === true) === (coldHead !== null);
      if (
        head.turnStorage === "segments" &&
        !this.archiveSplitMigrationPending &&
        !hasDuplicatePartitionRows &&
        rowsInExpectedPartitions &&
        markerMatchesPartition
      ) {
        const stripForCache = (t: StoreFile["threads"][number]) => {
          const {
            messages: _messages,
            turn: _turn,
            chimeraCasting: _chimeraCasting,
            piUsage: _piUsage,
            piSessionTokens: _piSessionTokens,
            piSessionCostUSD: _piSessionCostUSD,
            ...rest
          } = t;
          return rest;
        };
        const rows = this.data.threads.map(stripForCache);
        const hotCacheRows = rows.filter((t) => t.isArchived !== true);
        const coldCacheRows = rows.filter((t) => t.isArchived === true);
        this.hotPartitionCache = JSON.stringify({
          ...this.data,
          turnStorage: "segments" as const,
          writeGeneration: 0,
          hasColdPartition: coldHead !== null,
          threads: hotCacheRows,
        });
        this.coldPartitionCache = JSON.stringify({
          schemaVersion: this.data.schemaVersion,
          threads: coldCacheRows,
          writeGeneration: 0,
        });
      }
      this.existedOnOpen = true;
      this.opened = true;
      return {
        data: this.data,
        ...(segments.missing.length || segments.skipped.length || segments.migrated
          ? { segments }
          : {}),
      };
    } catch (err) {
      if (err instanceof NewerStoreError) {
        this.lock.release();
        this.closed = true;
        throw err;
      }
      // Corrupt or unreadable document: preserve the original bytes, then
      // start clean. If the preservation itself fails we fail CLOSED — the
      // original file stays byte-identical and nothing is ever overwritten.
      if (err instanceof CorruptStoreError || err instanceof SyntaxError) {
        if (existsSync(this.coldFile)) {
          this.lock.release();
          this.closed = true;
          throw new Error(
            `corrupt store head beside ${COLD_STORE_FILENAME}; refusing to recover one partition without the other`,
          );
        }
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const backup = join(this.root, `store.corrupt-${stamp}.json`);
        // Preserve turn segments before moving the corrupt head aside. If the
        // head rename then fails or the process dies mid-recovery, the head
        // and its segments still belong together; a later missing-head open
        // must never be able to sweep them silently.
        let preservation: SegmentPreservation;
        try {
          preservation = this.preserveSegmentsAside(stamp);
        } catch (segBackupErr) {
          this.lock.release();
          this.closed = true;
          throw new Error(
            `corrupt store turn segments could not be preserved aside (${(segBackupErr as Error).message}); ` +
              `refusing to start clean and lose conversation history`,
          );
        }
        try {
          renameSync(this.file, backup);
        } catch (backupErr) {
          let rollbackNote = "";
          try {
            preservation.rollback();
          } catch (rollbackErr) {
            rollbackNote = `; turn segments could not be restored (${(rollbackErr as Error).message})`;
          }
          this.lock.release();
          this.closed = true;
          throw new Error(
            `corrupt store could not be preserved aside (${(backupErr as Error).message}); ` +
              `refusing to start clean and lose the evidence${rollbackNote}`,
          );
        }
        this.recoveredFrom = backup;
        if (preservation.evidencePath) this.recoveredSegmentsFrom = preservation.evidencePath;
        this.data = emptyStore();
        this.opened = true;
        return {
          data: this.data,
          recoveredFrom: backup,
          ...(preservation.evidencePath
            ? { recoveredSegmentsFrom: preservation.evidencePath }
            : {}),
        };
      }
      // Lock checks, symlink refusal, I/O failures: release our lock, stay closed.
      this.lock.release();
      this.closed = true;
      throw err;
    }
  }

  /**
   * Preserve sweep-eligible turn segments before recovery starts clean, so a
   * subsequent atomicWrite() orphan sweep against an empty head never deletes
   * conversation history. The fast path moves turns/ aside as one directory;
   * the rollback closure restores every moved segment when corrupt-head
   * recovery cannot move the head afterward. Throws if any live segment
   * cannot be durably backed up so open() fails closed.
   */
  private preserveSegmentsAside(stamp: string): SegmentPreservation {
    const noopRollback = () => {};
    const turnsDir = join(this.root, TURNS_DIRNAME);
    if (!existsSync(turnsDir)) return { rollback: noopRollback };
    const stat = lstatSync(turnsDir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`turns path is not a physical directory: ${turnsDir}`);
    }
    const entries = readdirSync(turnsDir);
    const sweepEligibleEntries = entries.filter((f) => f.endsWith(".json") && !f.includes(".corrupt-"));
    if (sweepEligibleEntries.length === 0) return { rollback: noopRollback };
    let turnsBackup = join(this.root, `${TURNS_DIRNAME}.corrupt-${stamp}`);
    if (existsSync(turnsBackup)) {
      turnsBackup = join(this.root, `${TURNS_DIRNAME}.corrupt-${stamp}-${randomUUID().slice(0, 8)}`);
    }
    try {
      renameSync(turnsDir, turnsBackup);
      return {
        evidencePath: turnsBackup,
        rollback: () => {
          renameSync(turnsBackup, turnsDir);
        },
      };
    } catch {
      // Directory rename failed (e.g., an open handle on Windows); move or
      // copy each sweep-eligible segment into a durable turns.corrupt-*
      // backup directory instead. Copied stubborn files keep their original
      // in place, but the preserved bytes are already outside the sweep.
    }

    mkdirSync(turnsBackup, { recursive: true, mode: 0o700 });
    const rollbackOps: Array<() => void> = [];
    try {
      for (const f of sweepEligibleEntries) {
        const src = join(turnsDir, f);
        const dest = join(turnsBackup, f);
        try {
          renameSync(src, dest);
          const original = src;
          const preserved = dest;
          rollbackOps.unshift(() => {
            renameSync(preserved, original);
          });
        } catch {
          copyFileSync(src, dest);
        }
      }
    } catch (err) {
      for (const rollback of rollbackOps) {
        try {
          rollback();
        } catch {
          /* preserve the original failure; any unmoved backup evidence stays on disk */
        }
      }
      throw err;
    }

    return {
      evidencePath: turnsBackup,
      rollback: () => {
        const failures: string[] = [];
        for (const rollback of rollbackOps) {
          try {
            rollback();
          } catch (err) {
            failures.push((err as Error).message);
          }
        }
        if (failures.length) throw new Error(failures.join("; "));
      },
    };
  }

  get state(): StoreFile {
    return this.data;
  }

  /** Whether this instance currently owns the file (lock held + opened). */
  get ownsWrites(): boolean {
    return this.opened && !this.closed && this.lock.isHeld();
  }

  /** Whether an existing valid store file was loaded on open() (false on fresh install or corrupt recovery). */
  get hadStoreFileOnOpen(): boolean {
    return this.existedOnOpen;
  }

  /** Mutate in memory and schedule an atomic flush — no-ops once closed. */
  update(mutate: (data: StoreFile) => void): void {
    if (!this.ownsWrites) return;
    mutate(this.data);
    this.scheduleFlush();
  }

  flushNow(): void {
    if (this.writeTimer) {
      clearTimeout(this.writeTimer);
      this.writeTimer = null;
    }
    if (!this.ownsWrites) return;
    try {
      this.atomicWrite();
      this.lastWriteError = undefined;
    } catch (err) {
      // The lock stays held and the original file is untouched by a failed
      // rename — the caller decides whether to retry or surface it.
      this.lastWriteError = (err as Error).message;
      throw err;
    }
  }

  /** P2-63: whether this thread's message history is currently released from RAM. */
  isThreadHistoryReleased(id: string): boolean {
    return this.releasedSegments.has(id);
  }

  /** P2-82: live chats whose history files are still protected as unreadable.
   *  Unlike the open-time report this follows manual repair and deletion. */
  unreadableHistoryThreadIds(): string[] {
    const live = new Set(this.data.threads.map((t) => t.id));
    return [...this.protectedSegments].filter((id) => live.has(id));
  }

  /** P2-63: read a thread's persisted messages without loading a released
   *  thread back into RAM (used by read-only local-control projections). */
  readThreadMessages(id: string): StoreFile["threads"][number]["messages"] {
    const t = this.data.threads.find((x) => x.id === id);
    if (!t) return [];
    if (!this.releasedSegments.has(id)) return t.messages;
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(id)) return [];
    const rel = join(TURNS_DIRNAME, `${id}.json`);
    if (!isPathInsideRoot(this.root, rel)) return [];
    const p = join(this.root, rel);
    if (!existsSync(p)) return [];
    try {
      const seg = validateTurnSegment(JSON.parse(readFileSync(p, "utf8")));
      if (seg.threadId !== id || seg.schemaVersion > SCHEMA_VERSION) return [];
      return seg.messages;
    } catch {
      return [];
    }
  }

  /**
   * P2-63: persist any uncached messages to turns/<id>.json, then drop the
   * thread's in-memory messages and segmentCache string so memory pressure
   * frees hidden chats without losing history.
   */
  releaseThreadHistory(id: string): boolean {
    if (!this.ownsWrites) return false;
    if (this.releasedSegments.has(id) || this.protectedSegments.has(id)) return false;
    const t = this.data.threads.find((x) => x.id === id);
    if (!t || !/^[A-Za-z0-9_-]{1,120}$/.test(t.id)) return false;
    const rel = join(TURNS_DIRNAME, `${t.id}.json`);
    if (!isPathInsideRoot(this.root, rel)) return false;
    const turnsDir = join(this.root, TURNS_DIRNAME);
    const segPath = join(this.root, rel);
    const body = JSON.stringify(
      {
        schemaVersion: SCHEMA_VERSION,
        threadId: t.id,
        messages: t.messages,
        turn: t.turn,
      },
      null,
      2,
    );
    if (this.segmentCache.get(t.id) !== body || !existsSync(segPath)) {
      mkdirSync(turnsDir, { recursive: true, mode: 0o700 });
      const tmp = join(turnsDir, `.seg-${process.pid}-${randomUUID()}.tmp`);
      try {
        writeFileSync(tmp, body);
        renameSync(tmp, segPath);
      } catch (err) {
        try {
          rmSync(tmp, { force: true });
        } catch {
          /* best-effort */
        }
        throw err;
      }
    }
    this.segmentCache.delete(t.id);
    t.messages = [];
    this.releasedSegments.add(t.id);
    return true;
  }

  /**
   * P2-63: reload a previously released thread's messages from turns/<id>.json.
   */
  reloadThreadHistory(id: string): boolean {
    if (!this.releasedSegments.has(id)) return false;
    const t = this.data.threads.find((x) => x.id === id);
    if (!t) {
      this.releasedSegments.delete(id);
      return false;
    }
    const seg = this.loadTurnSegment(id);
    this.releasedSegments.delete(id);
    if (seg === "missing") {
      t.messages = [];
      t.turn = null;
      return false;
    }
    if (seg === "skipped") {
      t.messages = [];
      t.turn = null;
      this.protectedSegments.add(id);
      return false;
    }
    t.messages = seg.messages;
    if (t.turn === null) t.turn = seg.turn;
    return true;
  }

  private scheduleFlush(): void {
    if (this.writeTimer) return;
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null;
      // A late timer firing during/after close must never write.
      if (!this.ownsWrites) return;
      try {
        this.atomicWrite();
        this.lastWriteError = undefined;
      } catch (err) {
        this.lastWriteError = (err as Error).message;
        console.error(`[store] flush failed, lock and original file retained: ${this.lastWriteError}`);
      }
    }, 80);
  }

  /**
   * F30: read one turns/<id>.json — validate shape AND the thread-local
   * integrity rules; a bad segment is quarantined (renamed aside, bytes
   * preserved) and reported skipped so the library still opens with that
   * thread's history honestly empty rather than fabricated or fatal.
   */
  private loadTurnSegment(id: string):
    | { messages: StoreFile["threads"][number]["messages"]; turn: StoreFile["threads"][number]["turn"] }
    | "missing"
    | "skipped" {
    // Turn file names derive from thread ids — refuse anything that
    // could leave the directory (we minted UUIDs; a tampered head could
    // name a traversal).
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(id)) return "skipped";
    const rel = join(TURNS_DIRNAME, `${id}.json`);
    if (!isPathInsideRoot(this.root, rel)) return "skipped";
    const p = join(this.root, rel);
    if (!existsSync(p)) return "missing";
    try {
      const raw = readFileSync(p, "utf8");
      const seg = validateTurnSegment(JSON.parse(raw));
      if (seg.threadId !== id)
        throw new CorruptStoreError(`segment for ${seg.threadId} filed under ${id}`);
      if (seg.schemaVersion > SCHEMA_VERSION)
        throw new CorruptStoreError(
          `turn segment schema ${seg.schemaVersion} is newer than ${SCHEMA_VERSION}`,
        );
      checkThreadIntegrity({ id, messages: seg.messages, turn: seg.turn });
      this.segmentCache.set(id, raw);
      return { messages: seg.messages, turn: seg.turn };
    } catch {
      // P2-82 frozen unreadable-history rule: the damaged file remains
      // byte-for-byte where the user can repair or move it. The protected
      // id stops every later save from replacing it silently; deletion
      // moves it to turns/Unreadable instead of destroying the evidence.
      return "skipped";
    }
  }

  /**
   * F30 segmented flush (frozen ThreadSave semantics, bounded):
   *   1. write each DIRTY segment atomically (tmp + rename, cache-dirty)
   *   2. write the hot/cold heads — segments on disk never lag a head that
   *      references them; a crash mid-flush leaves either the old head with
   *      its old segments or the new head with its new segments
   *   3. only after those heads succeed, move unreadable deletion evidence
   *      aside and sweep orphaned readable segments. Sweeping earlier could
   *      pair the old head with missing history; leaving an orphan for one
   *      more flush is safe, losing history is not.
   * A failed segment write aborts before either head is touched.
   */
  private atomicWrite(): void {
    if (!isPathInsideRoot(this.root, STORE_FILENAME))
      throw new Error(`refusing to write store through a link: ${this.file}`);
    const turnsDir = join(this.root, TURNS_DIRNAME);
    if (!isPathInsideRoot(this.root, TURNS_DIRNAME))
      throw new Error(`refusing to write turn segments through a link: ${turnsDir}`);
    mkdirSync(turnsDir, { recursive: true, mode: 0o700 });
    if (!isPathInsideRoot(this.root, TURNS_DIRNAME))
      throw new Error(`refusing to write turn segments through a link: ${turnsDir}`);
    const live = new Set(this.data.threads.map((t) => t.id));

    // P2-82: a protected segment stays untouched while it is unreadable.
    // Before every flush, re-read it exactly once through the normal loader:
    // a repaired file rejoins the in-memory history, a file moved aside by
    // the user releases the hold so saving can resume, and a still-damaged
    // file remains byte-identical.
    for (const id of [...this.protectedSegments]) {
      const t = this.data.threads.find((x) => x.id === id);
      if (!t) continue;
      const rel = join(TURNS_DIRNAME, `${id}.json`);
      if (!/^[A-Za-z0-9_-]{1,120}$/.test(id) || !isPathInsideRoot(this.root, rel)) continue;
      const segPath = join(this.root, rel);
      if (!existsSync(segPath)) {
        this.protectedSegments.delete(id);
        continue;
      }
      const seg = this.loadTurnSegment(id);
      if (seg !== "missing" && seg !== "skipped") {
        // Anything typed while the file was unreadable is still live only in
        // memory. Merge those rows after the recovered persisted history by
        // id instead of discarding them; the warning row remains as honest
        // evidence that the gap happened.
        const recovered = [...seg.messages];
        const recoveredIds = new Set(recovered.map((m) => m.id));
        for (const m of t.messages) {
          if (!recoveredIds.has(m.id)) recovered.push(m);
        }
        t.messages = recovered;
        t.turn = t.turn ?? seg.turn;
        this.protectedSegments.delete(id);
      } else if (seg === "missing") {
        this.protectedSegments.delete(id);
      }
    }

    for (const t of this.data.threads) {
      if (this.protectedSegments.has(t.id) || this.releasedSegments.has(t.id)) continue;
      if (!/^[A-Za-z0-9_-]{1,120}$/.test(t.id)) continue;
      const body = JSON.stringify(
        {
          schemaVersion: SCHEMA_VERSION,
          threadId: t.id,
          messages: t.messages,
          turn: t.turn,
        },
        null,
        2,
      );
      if (this.segmentCache.get(t.id) === body) continue;
      const tmp = join(turnsDir, `.seg-${process.pid}-${randomUUID()}.tmp`);
      try {
        writeFileSync(tmp, body);
        renameSync(tmp, join(turnsDir, `${t.id}.json`));
        this.segmentCache.set(t.id, body);
      } catch (err) {
        try {
          rmSync(tmp, { force: true });
        } catch {
          /* best-effort */
        }
        throw err;
      }
    }
    for (const id of [...this.releasedSegments]) {
      if (!live.has(id)) this.releasedSegments.delete(id);
    }

    const stripRuntime = (t: StoreFile["threads"][number]) => {
      const {
        messages: _messages,
        turn: _turn,
        chimeraCasting: _chimeraCasting,
        piUsage: _piUsage,
        piSessionTokens: _piSessionTokens,
        piSessionCostUSD: _piSessionCostUSD,
        ...rest
      } = t;
      return rest;
    };
    const headRows = this.data.threads.map(stripRuntime);
    const hotRows = headRows.filter((t) => t.isArchived !== true);
    const coldRows = headRows.filter((t) => t.isArchived === true);

    // Compare partition content without the generation. The generation is a
    // crash-recovery version, not user data; bumping it for an unchanged
    // partition would make every routine save write the cold file again.
    const movingToCold = coldRows.some((t) => this.partitionLocation.get(t.id) === "hot");
    const movingToHot = hotRows.some((t) => this.partitionLocation.get(t.id) === "cold");
    const hasColdPartition =
      this.coldPartitionEstablished ||
      existsSync(this.coldFile) ||
      coldRows.length > 0 ||
      movingToCold ||
      movingToHot;
    const hotDoc = (writeGeneration: number) => ({
      ...this.data,
      turnStorage: "segments" as const,
      writeGeneration,
      hasColdPartition,
      threads: hotRows,
    });
    const coldDoc = (writeGeneration: number, rows: typeof coldRows = coldRows) => ({
      schemaVersion: this.data.schemaVersion,
      threads: rows,
      writeGeneration,
    });
    const hotComparable = JSON.stringify(hotDoc(0));
    const coldComparable = JSON.stringify(coldDoc(0));
    const coldShouldExist = hasColdPartition;
    const hotDirty = this.hotPartitionCache !== hotComparable || !existsSync(this.file);
    const coldDirty =
      coldShouldExist && (this.coldPartitionCache !== coldComparable || !existsSync(this.coldFile));
    // Moving archived rows out of the legacy hot file happens once. Before
    // the first split write, keep a readable byte copy of the complete old
    // store beside it; if the copy cannot be made, no partition is touched.
    if (
      this.archiveSplitMigrationPending &&
      coldDirty &&
      coldRows.length > 0 &&
      !existsSync(this.coldFile) &&
      !this.archiveSplitCopyDone
    ) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      let backup = join(this.root, `store-before-archive-split-${stamp}.json`);
      if (existsSync(backup))
        backup = join(this.root, `store-before-archive-split-${stamp}-${randomUUID().slice(0, 8)}.json`);
      if (!isPathInsideRoot(this.root, backup))
        throw new Error(`refusing to write archive split backup through a link: ${backup}`);
      const tmp = join(this.root, `.split-backup-${process.pid}-${randomUUID()}.tmp`);
      try {
        copyFileSync(this.file, tmp);
        renameSync(tmp, backup);
      } catch (err) {
        try {
          rmSync(tmp, { force: true });
        } catch {
          /* best-effort cleanup */
        }
        throw err;
      }
      this.archiveSplitCopyDone = true;
    }

    const writeOne = (target: string, prefix: string, body: string): void => {
      const tmp = join(this.root, `.${prefix}-${process.pid}-${randomUUID()}.tmp`);
      try {
        writeFileSync(tmp, body);
        renameSync(tmp, target);
      } catch (err) {
        try {
          rmSync(tmp, { force: true });
        } catch {
          /* best-effort cleanup */
        }
        throw err;
      }
    };
    if (!isPathInsideRoot(this.root, STORE_FILENAME))
      throw new Error(`refusing to write store through a link: ${this.file}`);
    if (coldShouldExist && !isPathInsideRoot(this.root, COLD_STORE_FILENAME))
      throw new Error(`refusing to write cold store through a link: ${this.coldFile}`);

    const writeCold = (rows: typeof coldRows = coldRows, final = true): void => {
      if (!coldDirty) return;
      const body = JSON.stringify(coldDoc(++this.partitionGeneration, rows), null, 2);
      writeOne(this.coldFile, "store-cold", body);
      if (!final) return;
      this.coldPartitionCache = coldComparable;
      this.coldPartitionEstablished = true;
      for (const t of coldRows) this.partitionLocation.set(t.id, "cold");
    };
    const writeHot = (): void => {
      if (!hotDirty) return;
      const body = JSON.stringify(hotDoc(++this.partitionGeneration), null, 2);
      writeOne(this.file, "store", body);
      this.hotPartitionCache = hotComparable;
      for (const t of hotRows) this.partitionLocation.set(t.id, "hot");
    };

    // Destination before source. A simultaneous archive+unarchive first
    // writes a transitional cold index containing every cold row plus the
    // rows moving hot (the upstream LibraryPartitionStore ordering). Only
    // then may the hot index drop its outbound rows; the final cold write
    // removes the transitional duplicates. A crash at any point therefore
    // leaves every thread in at least one index, and the newer generation
    // settles which copy wins after the next open.
    if (movingToCold && movingToHot) {
      const transitionalRows = [
        ...coldRows,
        ...hotRows.filter((t) => this.partitionLocation.get(t.id) === "cold"),
      ];
      writeCold(transitionalRows, false);
      writeHot();
      writeCold();
    } else if (movingToCold) {
      writeCold();
      writeHot();
    } else if (movingToHot) {
      writeHot();
      writeCold();
    } else {
      writeCold();
      writeHot();
    }
    this.archiveSplitMigrationPending = false;

    // Deletion maintenance happens only after every head write succeeded.
    // Sweeping first could leave the previous head pointing at a segment the
    // same crash just removed; leaving an orphan for one more flush is safe,
    // losing history is not. Unreadable bytes are still never disposable:
    // deleting their chat moves them into turns/Unreadable, and even an
    // orphaned damaged file is set aside rather than silently unlinked.
    const moveUnreadableAside = (id: string, src: string): boolean => {
      if (!/^[A-Za-z0-9_-]{1,120}$/.test(id)) return false;
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const folderRel = join(TURNS_DIRNAME, "Unreadable", `${id} ${stamp}`);
      if (!isPathInsideRoot(this.root, folderRel)) return false;
      const folder = join(this.root, folderRel);
      try {
        mkdirSync(folder, { recursive: true, mode: 0o700 });
        renameSync(src, join(folder, `${id}.json`));
        return true;
      } catch {
        return false;
      }
    };

    for (const id of [...this.protectedSegments]) {
      if (live.has(id)) continue;
      const src = join(turnsDir, `${id}.json`);
      if (!existsSync(src)) {
        this.protectedSegments.delete(id);
        continue;
      }
      if (moveUnreadableAside(id, src)) this.protectedSegments.delete(id);
    }

    try {
      for (const f of readdirSync(turnsDir)) {
        if (!f.endsWith(".json") || f.includes(".corrupt-")) continue;
        const id = f.slice(0, -".json".length);
        if (live.has(id) || this.protectedSegments.has(id)) continue;
        const src = join(turnsDir, f);
        const rel = join(TURNS_DIRNAME, f);
        const validName = /^[A-Za-z0-9_-]{1,120}$/.test(id) && isPathInsideRoot(this.root, rel);
        const seg = validName ? this.loadTurnSegment(id) : "skipped";
        if (seg === "missing") continue;
        if (seg === "skipped") {
          // A corrupt orphan is evidence too. If the set-aside cannot complete
          // it stays exactly where it is; deletion is never the fallback.
          moveUnreadableAside(id, src);
          continue;
        }
        try {
          unlinkSync(src);
        } catch {
          /* leave a stubborn readable orphan for a later flush */
        }
      }
    } catch {
      /* unreadable turns dir — the successful head writes above remain intact */
    }
  }

  /**
   * Final flush then release. A failed flush keeps the lock, the pending
   * in-memory state and write ownership, and THROWS — the caller retries
   * close() after the fault clears. Only after a successful write does the
   * store mark itself closed and let the lock go; a second call is a no-op.
   */
  close(): void {
    if (this.closed) return;
    if (this.writeTimer) {
      clearTimeout(this.writeTimer);
      this.writeTimer = null;
    }
    if (this.opened && this.lock.isHeld()) {
      try {
        this.atomicWrite();
        this.lastWriteError = undefined;
      } catch (err) {
        this.lastWriteError = (err as Error).message;
        throw err;
      }
    }
    this.lock.release();
    this.closed = true;
  }
}
