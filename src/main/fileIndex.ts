// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-11-14.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F05 @-mention file index — bounded port of the frozen FileIndex:
// a git repository lists `ls-files --cached --others --exclude-standard`
// (60k cap); anything else enumerates the tree (hidden files skipped,
// the frozen skip-directories and 16-level bound, 20k cap). Listings
// cache per directory for 60s and the index keeps at most two — the
// frozen RecentCache contract.

import { readdirSync, statSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { join, relative, resolve as pathResolve, isAbsolute } from "node:path";
import {
  compileMentionIndex,
  normalizeMentionCandidate,
  scoreMentionIndex,
  type MentionIndex,
} from "../shared/fileMention";

export interface FileIndexDeps {
  /** `git rev-parse --is-inside-work-tree` inside the directory —
   *  bounded, env-controlled; a failure is "not a repo", never a guess. */
  isRepo(directory: string): Promise<boolean>;
  /** `git ls-files --cached --others --exclude-standard -z` inside the
   *  directory, already NUL-split into relative paths. */
  gitFiles(directory: string): Promise<string[]>;
  now?: () => number;
  /** Listing freshness in ms, default FRESH_MS (the frozen 60s). The
   *  e2e injects a shorter window so the refresh trigger is observable
   *  without a real minute; production never sets it. */
  freshMs?: number;
}

const GIT_CAP = 60_000;
const WALK_CAP = 20_000;
const MAX_DEPTH = 16;
const FRESH_MS = 60_000;
const MAX_INDEXES = 2;
/** Frozen FileIndex.enumerate skip set — vendored/generated trees a
 *  mention never wants. */
const SKIP_DIRS = new Set([
  "node_modules",
  "build",
  "dist",
  ".build",
  "DerivedData",
  "Pods",
  "target",
]);

function enumerate(directory: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_DEPTH || out.length >= WALK_CAP) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // unreadable directory contributes nothing, never fails
    }
    for (const e of entries) {
      if (out.length >= WALK_CAP) return;
      if (e.name.startsWith(".")) continue; // skipsHiddenFiles
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        walk(full, depth + 1);
      } else if (e.isFile()) {
        // POSIX-style relative paths — identical to ls-files output,
        // and what @-mentions insert on either platform.
        out.push(relative(directory, full).split("\\").join("/"));
      }
    }
  };
  walk(directory, 0);
  return out;
}

async function enumerateAsync(directory: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH || out.length >= WALK_CAP) return;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // unreadable directory contributes nothing, never fails
    }
    for (const e of entries) {
      if (out.length >= WALK_CAP) return;
      if (e.name.startsWith(".")) continue; // skipsHiddenFiles
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        await walk(full, depth + 1);
      } else if (e.isFile()) {
        // POSIX-style relative paths — identical to ls-files output,
        // and what @-mentions insert on either platform.
        out.push(relative(directory, full).split("\\").join("/"));
      }
    }
  };
  await walk(directory, 0);
  return out;
}

export class FileIndexService {
  private readonly cache = new Map<
    string,
    { paths: string[]; mentionIndex: MentionIndex; builtAt: number }
  >();

  constructor(private readonly deps: FileIndexDeps) {}

  private async getEntry(directory: string): Promise<{
    paths: string[];
    mentionIndex: MentionIndex;
    builtAt: number;
  }> {
    const now = (this.deps.now ?? Date.now)();
    const freshMs = this.deps.freshMs ?? FRESH_MS;
    const cached = this.cache.get(directory);
    if (cached && now - cached.builtAt < freshMs) return cached;
    const paths = await this.build(directory);
    const entry = {
      paths,
      mentionIndex: compileMentionIndex(paths),
      builtAt: now,
    };
    this.cache.delete(directory); // refresh LRU position
    this.cache.set(directory, entry);
    while (this.cache.size > MAX_INDEXES) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
    return entry;
  }

  /** The searchable paths for a directory — the cached index while it is
   *  fresh (the frozen port serves a stale index only while a rebuild is
   *  already running; this bounded version rebuilds inline instead). */
  async list(directory: string): Promise<string[]> {
    return (await this.getEntry(directory)).paths;
  }

  /** Score `query` against the directory's cached pre-compiled
   *  MentionIndex without re-lowercasing or re-encoding every keystroke. */
  async search(directory: string, query: string, limit = 8): Promise<string[]> {
    const entry = await this.getEntry(directory);
    return scoreMentionIndex(entry.mentionIndex, query, limit);
  }

  private async build(directory: string): Promise<string[]> {
    try {
      if (await this.deps.isRepo(directory)) {
        const files = await this.deps.gitFiles(directory);
        if (files.length > 0) return files.slice(0, GIT_CAP);
      }
    } catch {
      // A failed git read falls back to the walk, like the frozen
      // `try? await output(...)` yielding enumerate().
    }
    return enumerateAsync(directory);
  }

  /** Test seam: the paths a directory would list without touching the
   *  cache (enumerate is pure fs and cheap at the caps). */
  static enumerate(directory: string): string[] {
    return enumerate(directory);
  }

  /** A directory that no longer exists lists nothing — the caller
   *  resolves the thread's directory first, but a mid-flight removal
   *  still degrades honestly. */
  static exists(directory: string): boolean {
    try {
      return statSync(directory).isDirectory();
    } catch {
      return false;
    }
  }

  static async existsAsync(directory: string): Promise<boolean> {
    try {
      return (await stat(directory)).isDirectory();
    } catch {
      return false;
    }
  }

  /** Safely resolve a relative mention candidate inside `directory`.
   *  Rejects absolute paths, drive-letter/UNC paths, NUL bytes, and any
   *  `..` traversal that would escape `directory`. Accepts an explicit
   *  `pathImpl` (`path.win32` / `path.posix`) for cross-platform tests. */
  static resolveSafeRelativePath(
    directory: string,
    candidate: string,
    pathImpl: {
      resolve(...paths: string[]): string;
      relative(from: string, to: string): string;
      isAbsolute(path: string): boolean;
    } = {
      resolve: pathResolve,
      relative,
      isAbsolute,
    },
  ): string | null {
    const normalized = normalizeMentionCandidate(candidate);
    if (normalized === null) return null;
    const root = pathImpl.resolve(directory);
    const full = pathImpl.resolve(root, ...normalized.split("/"));
    const rel = pathImpl.relative(root, full);
    if (!rel || rel === "." || rel === ".." || rel.startsWith("..\\") || rel.startsWith("../")) {
      return null;
    }
    if (pathImpl.isAbsolute(rel)) return null;
    return full;
  }

  /** Resolve a bounded list of candidate relative paths against `directory`,
   *  returning `{ [candidate]: isDirectory }` only for paths that exist inside
   *  the workspace. */
  static async resolvePaths(
    directory: string,
    candidates: readonly string[],
  ): Promise<Record<string, boolean>> {
    const out: Record<string, boolean> = {};
    const seen = new Set<string>();
    for (const candidate of candidates) {
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      const full = FileIndexService.resolveSafeRelativePath(directory, candidate);
      if (full === null) continue;
      try {
        const st = await stat(full);
        if (st.isFile() || st.isDirectory()) {
          out[candidate] = st.isDirectory();
        }
      } catch {
        // Missing or unreadable path stays unresolved.
      }
    }
    return out;
  }
}
