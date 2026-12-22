// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-21.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-30 storage measurement and cleanup. Ported from Tivano for macOS
// v3.4.0 (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Services/Store/StorageUsage.swift
//   Tivano/Core/Support/RuntimeStorageUsage.swift
//   Tivano/Core/Support/HangWatchdog.swift
//   Tivano/App/AppUpdater.swift
//   Tivano/App/AppModel+Storage.swift
// The Windows store is consolidated (store.json + turns/<thread>.json)
// rather than one folder per chat; the measurement below is the faithful
// counterpart for that layout. Deletion stays confined to app-owned storage
// and re-proves Git ignore/index state immediately before removing files.

import { promises as fsp, existsSync, realpathSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { shell } from "electron";
import type { ChatThread, Project } from "../shared/types";
import {
  buildWorktreeReviewPrompt,
  isStorageNetworkPath,
  normalizeStoragePath,
  storagePathInside,
  type RuntimeStorageUsage,
  type StorageReviewWorktreeRow,
  type StorageUsage,
  type StorageWorktreeUsage,
} from "../shared/storage";
import { COLD_STORE_FILENAME, TURNS_DIRNAME, STORE_FILENAME } from "./store";

interface StorageGitOps {
  storageWorktreeInspect(
    projectId: string,
    cwd: string,
  ): Promise<
    | {
        kind: "ok";
        changedFiles: number;
        branch?: string | undefined;
        lastCommitAt?: number | undefined;
        buildFiles: string[];
      }
    | { kind: "unavailable"; reason: string }
  >;
  storageBuildFileDeletable(projectId: string, cwd: string, target: string): Promise<boolean>;
  worktreeRemove(projectId: string, directory: string): Promise<
    | { kind: "created" }
    | { kind: "removed" }
    | { kind: "unavailable"; reason: string }
  >;
}

export interface StorageServiceDeps {
  dataRoot: string;
  threads: () => readonly ChatThread[];
  projects: () => readonly Project[];
  git?: StorageGitOps | undefined;
  /** Store-reported turn segment ids whose bytes stayed protected in place. */
  unreadableChats?: (() => readonly string[]) | undefined;
  /** Test seam for shell.trashItem. */
  trashItem?: ((path: string) => Promise<void>) | undefined;
}

const toCanonical = (path: string): string => {
  // Renderer-, store- or model-carried paths are untrusted: never perform
  // synchronous filesystem resolution on a UNC or file URL. Lexical
  // normalization is enough for the containment proof to reject them.
  if (isStorageNetworkPath(path)) return normalizeStoragePath(path);
  try {
    return normalizeStoragePath(realpathSync(path));
  } catch {
    return normalizeStoragePath(resolve(path));
  }
};

const insideCanonical = (path: string, root: string): boolean => {
  const p = toCanonical(path);
  const r = toCanonical(root);
  return p === r || p.startsWith(r + "\\");
};

async function measurePath(path: string): Promise<number> {
  let st;
  try {
    st = await fsp.lstat(path);
  } catch {
    return 0;
  }
  if (st.isFile()) return st.size;
  // Never follow a link while measuring: a junction must not borrow bytes
  // from outside app-owned storage or turn deletion into an escape.
  if (!st.isDirectory()) return 0;
  let entries;
  try {
    entries = await fsp.readdir(path, { withFileTypes: true });
  } catch {
    return 0;
  }
  let total = 0;
  for (const entry of entries) total += await measurePath(join(path, entry.name));
  return total;
}

async function measurePathSkipping(path: string, skipped: ReadonlySet<string>): Promise<number> {
  let st;
  try {
    st = await fsp.lstat(path);
  } catch {
    return 0;
  }
  if (st.isFile()) return st.size;
  if (!st.isDirectory()) return 0;
  if (skipped.has(toCanonical(path))) return 0;
  let entries;
  try {
    entries = await fsp.readdir(path, { withFileTypes: true });
  } catch {
    return 0;
  }
  let total = 0;
  for (const entry of entries) total += await measurePathSkipping(join(path, entry.name), skipped);
  return total;
}

function completedHangReportName(name: string): boolean {
  // Frozen HangWatchdog.completedReports: only a closed hang-<ISO>.txt report
  // is a candidate. Current logs, temporary .hang files, and arbitrary files
  // in the directory are never touched.
  return /^hang-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:\.\d{3})?Z\.txt$/u.test(name);
}

async function hangReports(root: string): Promise<{ path: string; size: number; mtime: number; name: string }[]> {
  let entries;
  try {
    entries = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: { path: string; size: number; mtime: number; name: string }[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !completedHangReportName(entry.name)) continue;
    const path = join(root, entry.name);
    try {
      const st = await fsp.lstat(path);
      if (!st.isFile()) continue;
      out.push({ path, size: st.size, mtime: st.mtimeMs, name: entry.name });
    } catch {
      /* unreadable reports are preserved, not measured as delete candidates */
    }
  }
  return out.sort((a, b) => a.mtime === b.mtime ? b.name.localeCompare(a.name) : b.mtime - a.mtime);
}

function runtimeUsage(files: { path: string; size: number; mtime: number }[]): RuntimeStorageUsage {
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  if (files.length <= 1) return { totalBytes, cleanableBytes: 0 };
  const newest = Math.max(...files.map((file) => file.mtime));
  const cleanableBytes = files
    .filter((file) => file.mtime !== newest)
    .reduce((sum, file) => sum + file.size, 0);
  return { totalBytes, cleanableBytes };
}

const UPDATE_CLEANUP_JOB = /^\.cleanup-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** Frozen AppUpdater's unconditionally resumable cleanup-job residue. The
 *  Windows updater does not yet have the signed version-folder state machine,
 *  so those folders are intentionally not judged or deleted here; only an
 *  already quarantined cleanup job is eligible. */
async function updateCleanupJobs(root: string): Promise<string[]> {
  let entries;
  try {
    entries = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && UPDATE_CLEANUP_JOB.test(entry.name))
    .map((entry) => join(root, entry.name));
}

async function updateUsage(root: string): Promise<RuntimeStorageUsage> {
  let totalBytes = 0;
  for (const job of await updateCleanupJobs(root)) totalBytes += await measurePath(job);
  return { totalBytes, cleanableBytes: totalBytes };
}

export class StorageService {
  readonly worktreesRoot: string;
  private readonly attachmentsRoot: string;
  private readonly patchesRoot: string;
  private readonly diagnosticsRoot: string;
  private readonly updatesRoot: string;

  constructor(private readonly deps: StorageServiceDeps) {
    this.worktreesRoot = join(deps.dataRoot, "worktrees");
    this.attachmentsRoot = join(deps.dataRoot, "attachments");
    this.patchesRoot = join(deps.dataRoot, "hydra-patches");
    this.diagnosticsRoot = join(deps.dataRoot, "diagnostics");
    this.updatesRoot = join(deps.dataRoot, "updates");
  }

  /** Frozen Storage.measureUsage, adapted to the Windows segmented store.
   *  The whole walk is on demand only; nothing here mutates state. */
  async measureUsage(): Promise<StorageUsage> {
    const storePath = join(this.deps.dataRoot, STORE_FILENAME);
    const coldStorePath = join(this.deps.dataRoot, COLD_STORE_FILENAME);
    const turnsRoot = join(this.deps.dataRoot, TURNS_DIRNAME);
    const chatSizes: Record<string, number> = {};
    const unreadableChats: string[] = [];
    const quarantinedTurnIds = new Set<string>();
    let chats = (await measurePath(storePath)) + (await measurePath(coldStorePath));
    let entries: import("node:fs").Dirent[] = [];
    try {
      entries = await fsp.readdir(turnsRoot, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      const path = join(turnsRoot, entry.name);
      const size = await measurePath(path);
      chats += size;
      if (!entry.isFile()) continue;
      const match = entry.name.match(/^([A-Za-z0-9_-]{1,120})\.json$/u);
      if (match) chatSizes[match[1]!] = (chatSizes[match[1]!] ?? 0) + size;
      if (/\.corrupt-[^/\\]+\.json$/u.test(entry.name) || entry.name.includes(".corrupt-")) {
        unreadableChats.push(entry.name);
        const corruptMatch = entry.name.match(/^([A-Za-z0-9_-]{1,120})\.corrupt-[^/\\]+\.json$/u);
        if (corruptMatch) quarantinedTurnIds.add(corruptMatch[1]!);
      }
    }
    try {
      // Deletion evidence lives one level below turns/Unreadable/<id stamp>/.
      // It is already included in the recursive chat byte total above; list
      // each preserved file here as evidence without ever making it a cleanup
      // candidate. Links are not followed or listed as files.
      const unreadableRoot = join(turnsRoot, "Unreadable");
      for (const folder of await fsp.readdir(unreadableRoot, { withFileTypes: true })) {
        if (!folder.isDirectory()) continue;
        const folderPath = join(unreadableRoot, folder.name);
        for (const evidence of await fsp.readdir(folderPath, { withFileTypes: true })) {
          if (!evidence.isFile()) continue;
          unreadableChats.push(`Unreadable/${folder.name}/${evidence.name}`);
          const match = evidence.name.match(/^([A-Za-z0-9_-]{1,120})\.json$/u);
          if (match) {
            chatSizes[match[1]!] =
              (chatSizes[match[1]!] ?? 0) + (await measurePath(join(folderPath, evidence.name)));
          }
        }
      }
    } catch {
      /* no deletion-evidence root */
    }
    try {
      for (const entry of await fsp.readdir(this.deps.dataRoot, { withFileTypes: true })) {
        // Windows Store recovery names are store.corrupt-<stamp>.json and
        // turns.corrupt-<stamp>/ (store.ts), the segmented counterpart of
        // the frozen Unreadable quarantine. They count as chat bytes and
        // are listed, never treated as cleanup candidates.
        const isStoreBackup = entry.isFile() && /^store\.corrupt-.+\.json$/u.test(entry.name);
        const isTurnsBackup = entry.isDirectory() && entry.name.startsWith(`${TURNS_DIRNAME}.corrupt-`);
        if (isStoreBackup || isTurnsBackup) {
          unreadableChats.push(entry.name);
          chats += await measurePath(join(this.deps.dataRoot, entry.name));
        } else if (entry.isFile() && entry.name.startsWith("store-before-archive-split-")) {
          // The one-time readable pre-split copy is chat data too, but it is
          // not unreadable evidence and is not listed as such.
          chats += await measurePath(join(this.deps.dataRoot, entry.name));
        }
      }
    } catch {
      /* absent data roots still measure as zero */
    }
    for (const skipped of this.deps.unreadableChats?.() ?? []) {
      const id = skipped.replace(/\.json$/u, "");
      if (!quarantinedTurnIds.has(id)) unreadableChats.push(`${id}.json`);
    }

    const worktrees = await this.measureWorktrees();
    const diagnostics = runtimeUsage(await hangReports(this.diagnosticsRoot));
    const updates = await updateUsage(this.updatesRoot);
    return {
      measuredAt: Date.now(),
      chats,
      chatSizes,
      attachments: await measurePath(this.attachmentsRoot),
      patches: await measurePath(this.patchesRoot),
      worktrees,
      worktreesTotal: worktrees.reduce((sum, worktree) => sum + worktree.size, 0),
      diagnostics,
      updates,
      unreadableChats: [...new Set(unreadableChats)].sort(),
    };
  }

  /** Collect current-layout worktrees at <root>/<projectId>/<leaf>. A
   *  direct child with a `.git` marker is also admitted for forward
   *  compatibility, but project grouping folders themselves never count. */
  private async worktreeFolders(): Promise<{ path: string; projectId?: string }[]> {
    const out: { path: string; projectId?: string }[] = [];
    let rootEntries: import("node:fs").Dirent[] = [];
    try {
      rootEntries = await fsp.readdir(this.worktreesRoot, { withFileTypes: true });
    } catch {
      return [];
    }
    for (const projectEntry of rootEntries) {
      if (!projectEntry.isDirectory()) continue;
      const projectPath = join(this.worktreesRoot, projectEntry.name);
      if (existsSync(join(projectPath, ".git"))) {
        out.push({ path: projectPath });
        continue;
      }
      let children: import("node:fs").Dirent[] = [];
      try {
        children = await fsp.readdir(projectPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const child of children) {
        if (!child.isDirectory()) continue;
        out.push({ path: join(projectPath, child.name), projectId: projectEntry.name });
      }
    }
    return out;
  }

  private async measureWorktrees(): Promise<StorageWorktreeUsage[]> {
    const folders = await this.worktreeFolders();
    const measured: StorageWorktreeUsage[] = [];
    // Frozen concurrency is four; sequential measurement is deliberately
    // conservative here because each Git inspection already passes through
    // the shared service semaphore.
    for (const folder of folders) {
      measured.push(await this.measureWorktree(folder.path, folder.projectId));
    }
    return measured.sort((a, b) => b.size - a.size || a.path.localeCompare(b.path));
  }

  async measureWorktree(path: string, projectId?: string): Promise<StorageWorktreeUsage> {
    const physical = resolve(path);
    const inferredProjectId = projectId ?? basename(resolve(physical, ".."));
    const isRegistered = existsSync(join(physical, ".git"));
    let changedFiles: number | undefined;
    let branch: string | undefined;
    let lastCommitAt: number | undefined;
    let buildFiles: string[] = [];
    if (isRegistered && this.deps.git && inferredProjectId) {
      const inspected = await this.deps.git.storageWorktreeInspect(inferredProjectId, physical);
      if (inspected.kind === "ok") {
        changedFiles = inspected.changedFiles;
        branch = inspected.branch;
        lastCommitAt = inspected.lastCommitAt;
        buildFiles = inspected.buildFiles.filter((file) => insideCanonical(file, physical));
      }
    }
    const buildSet = new Set(buildFiles.map(toCanonical));
    let buildFilesSize = 0;
    for (const file of buildFiles) buildFilesSize += await measurePath(file);
    const walked = await measurePathSkipping(physical, buildSet);
    return {
      path: physical,
      name: basename(physical),
      size: walked + buildFilesSize,
      buildFiles,
      buildFilesSize,
      ...(changedFiles !== undefined ? { changedFiles } : {}),
      isRegistered,
      ...(branch ? { branch } : {}),
      ...(lastCommitAt !== undefined ? { lastCommitAt } : {}),
      ...(inferredProjectId ? { projectId: inferredProjectId } : {}),
    };
  }

  threadsUsing(worktreePath: string): ChatThread[] {
    const target = toCanonical(worktreePath);
    return this.deps.threads().filter((thread) =>
      [thread.worktreeDir, thread.hydraHead?.targetCheckout].some((value) => {
        if (!value) return false;
        const candidate = toCanonical(value);
        return candidate === target || candidate.startsWith(target + "\\");
      }),
    );
  }

  private projectUses(worktreePath: string): boolean {
    const target = toCanonical(worktreePath);
    return this.deps.projects().some((project) => {
      if (!project.directory) return false;
      const candidate = toCanonical(project.directory);
      return candidate === target || candidate.startsWith(target + "\\");
    });
  }

  isIdle(worktree: StorageWorktreeUsage): boolean {
    return this.threadsUsing(worktree.path).every((thread) => thread.isArchived === true) &&
      !this.projectUses(worktree.path);
  }

  canRemove(worktree: StorageWorktreeUsage): boolean {
    if (this.threadsUsing(worktree.path).length > 0 || this.projectUses(worktree.path)) return false;
    return worktree.isRegistered ? worktree.changedFiles === 0 : true;
  }

  /** Frozen removeBuildFiles: re-measure, re-check every target immediately
   *  before deletion, and skip rather than delete on any failed proof. */
  async removeBuildFiles(path: string): Promise<{ freedBytes: number; skipped: number }> {
    if (!insideCanonical(path, this.worktreesRoot)) throw new Error("worktree-outside-root");
    const measured = await this.measureWorktree(path);
    if (!measured.isRegistered || !measured.projectId || !this.deps.git) {
      return { freedBytes: 0, skipped: measured.buildFiles.length };
    }
    let freedBytes = 0;
    let skipped = 0;
    for (const target of measured.buildFiles) {
      const size = await measurePath(target);
      const deletable = insideCanonical(target, measured.path) &&
        await this.deps.git.storageBuildFileDeletable(measured.projectId, measured.path, target);
      if (!deletable) {
        skipped += 1;
        continue;
      }
      try {
        await fsp.rm(target, { recursive: true, force: false });
        freedBytes += size;
      } catch {
        skipped += 1;
      }
    }
    return { freedBytes, skipped };
  }

  /** Frozen AppModel.removeUnusedWorktree. Registered copies go through
   *  `git worktree remove` (never force); unknown leftover folders move to
   *  the OS recycle bin because their content is not Git-known. */
  async removeUnusedWorktree(path: string): Promise<{ removed: boolean; reason?: string }> {
    if (!insideCanonical(path, this.worktreesRoot)) return { removed: false, reason: "worktree-outside-root" };
    const target = toCanonical(path);
    const row = (await this.worktreeFolders()).find((folder) => toCanonical(folder.path) === target);
    if (!row) return { removed: false, reason: "worktree-not-enumerated" };
    const measured = await this.measureWorktree(row.path, row.projectId);
    if (!this.canRemove(measured)) return { removed: false, reason: "worktree-in-use-or-dirty" };
    if (measured.isRegistered) {
      if (!measured.projectId || !this.deps.git) return { removed: false, reason: "git-unavailable" };
      const result = await this.deps.git.worktreeRemove(measured.projectId, measured.path);
      if (result.kind !== "removed") {
        return {
          removed: false,
          reason: result.kind === "unavailable" ? result.reason : "worktree-not-removed",
        };
      }
      return { removed: true };
    }
    try {
      await (this.deps.trashItem ?? ((target) => shell.trashItem(target)))(measured.path);
      return { removed: true };
    } catch (error) {
      return { removed: false, reason: (error as Error).message };
    }
  }

  /** Frozen HangWatchdog.clearDiagnostics: every completed report except
   *  the newest may go; current logs and non-report files are not candidates. */
  async clearDiagnostics(): Promise<{ freedBytes: number }> {
    const files = await hangReports(this.diagnosticsRoot);
    if (files.length <= 1) return { freedBytes: 0 };
    const newest = Math.max(...files.map((file) => file.mtime));
    let freedBytes = 0;
    for (const file of files.filter((candidate) => candidate.mtime !== newest)) {
      try {
        await fsp.rm(file.path, { force: false });
        freedBytes += file.size;
      } catch {
        /* a report that cannot be removed is preserved and simply not counted */
      }
    }
    return { freedBytes };
  }

  /** Remove only already-quarantined updater cleanup jobs. Versioned staged
   *  installs and rollback evidence stay protected until the Windows updater
   *  grows the frozen signature/identity state machine. */
  async clearUpdates(): Promise<{ freedBytes: number }> {
    let freedBytes = 0;
    for (const job of await updateCleanupJobs(this.updatesRoot)) {
      const size = await measurePath(job);
      try {
        await fsp.rm(job, { recursive: true, force: false });
        freedBytes += size;
      } catch {
        /* incomplete cleanup residue is preserved for a later run */
      }
    }
    return { freedBytes };
  }

  /** Build the frozen read-only inventory prompt in main. Renderer-supplied
   *  text never crosses into thread creation; this stays a fixed template
   *  parameterized only by measured state. */
  async worktreeReviewPrompt(): Promise<string> {
    const usage = await this.measureUsage();
    const projectsById = new Map(this.deps.projects().map((project) => [project.id, project.name]));
    const rows: StorageReviewWorktreeRow[] = usage.worktrees.map((worktree) => {
      const users = this.threadsUsing(worktree.path).map((thread) => ({
        title: thread.title,
        projectName: thread.projectId ? projectsById.get(thread.projectId) : undefined,
        isArchived: thread.isArchived === true,
        updatedAt: thread.updatedAt,
      }));
      return { ...worktree, users, idle: this.isIdle(worktree) };
    });
    return buildWorktreeReviewPrompt({ rows, worktreesFolder: this.worktreesRoot });
  }
}
