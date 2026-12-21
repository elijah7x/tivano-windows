// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-21.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Storage page contracts and pure helpers. Ported from Tivano for macOS
// v3.4.0 (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Services/Store/StorageUsage.swift
//   Tivano/Core/Support/RuntimeStorageUsage.swift
//   Tivano/App/WorktreeReviewPrompt.swift

/** Frozen Storage.buildFolderNames — the ONLY dependency/build directory
 *  names the cleanup may delete, and only after Git still ignores them. */
export const STORAGE_BUILD_FOLDER_NAMES = [
  "node_modules",
  "build",
  "build.noindex",
  ".build",
  "DerivedData",
  "dist",
  "target",
  ".next",
  ".nuxt",
  ".turbo",
  ".parcel-cache",
  ".svelte-kit",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".gradle",
  "Pods",
  ".dart_tool",
] as const;

export const STORAGE_BUILD_FOLDER_NAME_SET: ReadonlySet<string> = new Set(
  STORAGE_BUILD_FOLDER_NAMES,
);

export interface RuntimeStorageUsage {
  totalBytes: number;
  cleanableBytes: number;
}

export interface StorageWorktreeUsage {
  path: string;
  name: string;
  size: number;
  /** Absolute paths of ignored build/dependency folders found by Git. */
  buildFiles: string[];
  buildFilesSize: number;
  /** Null/undefined when Git could not inspect the folder. */
  changedFiles?: number | undefined;
  /** A `.git` checkout marker exists. Absent means a leftover folder. */
  isRegistered: boolean;
  branch?: string | undefined;
  lastCommitAt?: number | undefined;
  /** The app project id encoded by this build's managed worktree layout. */
  projectId?: string | undefined;
}

export interface StorageUsage {
  measuredAt: number;
  chats: number;
  /** Per-thread byte counts keyed by thread id (Windows store counterpart). */
  chatSizes: Record<string, number>;
  attachments: number;
  patches: number;
  worktrees: StorageWorktreeUsage[];
  worktreesTotal: number;
  diagnostics: RuntimeStorageUsage;
  updates: RuntimeStorageUsage;
  /** Preserved corrupt/quarantined store entries, display names only. */
  unreadableChats: string[];
}

/** Windows adaptation of byteCountFormatter(.file): decimal units, one
 *  fractional digit only when it carries information. */
export function formatStorageBytes(bytes: number): string {
  const sign = bytes < 0 ? "-" : "";
  let value = Math.abs(bytes);
  const units = ["bytes", "KB", "MB", "GB", "TB"];
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  if (unit === 0) return `${sign}${Math.round(value)} ${value === 1 ? "byte" : "bytes"}`;
  const rounded = value >= 100 ? Math.round(value).toString() : value.toFixed(value >= 10 ? 1 : 2).replace(/\.0+$|(\.\d*?)0+$/u, "$1");
  return `${sign}${rounded} ${units[unit]}`;
}

/** True for a renderer/file-supplied path that can block or escape through
 *  network-name resolution. Main must refuse these before any synchronous
 *  filesystem touch; lexical comparison alone is safe. */
export function isStorageNetworkPath(path: string): boolean {
  return path.startsWith("\\\\") || path.startsWith("//") || /^file:/iu.test(path);
}

/** Case-insensitive Windows path identity used for display-time ownership
 *  comparisons. It is lexical only; main performs the authoritative realpath
 *  check before deletion. */
export function normalizeStoragePath(path: string): string {
  return path.replace(/[\\/]+/gu, "\\").replace(/\\+$/u, "").toLowerCase();
}

export function storagePathInside(path: string, root: string): boolean {
  const p = normalizeStoragePath(path);
  const r = normalizeStoragePath(root);
  return p === r || p.startsWith(r + "\\");
}

export interface StorageReviewThreadRow {
  title: string;
  projectName?: string | undefined;
  isArchived: boolean;
  updatedAt: number;
}

export interface StorageReviewWorktreeRow extends StorageWorktreeUsage {
  users: StorageReviewThreadRow[];
  idle: boolean;
}

function tableCell(value: string): string {
  return value.replace(/\|/gu, "/").replace(/\r\n/gu, " ").replace(/[\r\n]/gu, " ");
}

function relativeActivity(timestamp: number | undefined, now: number): string {
  if (!timestamp) return "-";
  const delta = Math.max(0, now - timestamp);
  const minutes = Math.floor(delta / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

/** Frozen WorktreeReviewPrompt inventory + read-only instructions. The
 *  prompt intentionally stays English because it is provider input, not UI
 *  chrome; user-visible buttons around it are localized separately. */
export function buildWorktreeReviewPrompt(input: {
  rows: StorageReviewWorktreeRow[];
  worktreesFolder: string;
  now?: number | undefined;
}): string {
  const now = input.now ?? Date.now();
  const sorted = input.rows
    .slice()
    .sort((a, b) => Number(b.idle) - Number(a.idle) || b.size - a.size);
  const entries = sorted.map((worktree) => {
    const preferred = worktree.users
      .slice()
      .sort((a, b) => Number(a.isArchived) - Number(b.isArchived) || b.updatedAt - a.updatedAt)[0];
    const active = worktree.isRegistered && worktree.users.some((u) => !u.isArchived);
    const chatState = !worktree.isRegistered
      ? "Not a worktree"
      : active
        ? "Active"
        : worktree.users.length > 0
          ? "Archived"
          : "None";
    const lastActivity = Math.max(
      preferred?.updatedAt ?? 0,
      worktree.lastCommitAt ?? 0,
    );
    const cells = [
      worktree.name,
      preferred?.projectName ?? "-",
      worktree.branch || "-",
      preferred?.title ?? "-",
      chatState,
      relativeActivity(lastActivity || undefined, now),
      worktree.changedFiles === undefined ? "?" : String(worktree.changedFiles),
      `${formatStorageBytes(worktree.size)} (${formatStorageBytes(worktree.buildFilesSize)})`,
    ].map(tableCell);
    return { line: `| ${cells.join(" | ")} |`, active };
  });
  let omittedCount = 0;
  let shown = entries;
  if (entries.length > 60) {
    shown = entries.filter((entry) => !entry.active);
    omittedCount = entries.length - shown.length;
  }
  let inventory = [
    "| Worktree | Project | Branch | Chat | Chat state | Last activity | Uncommitted | Size (build output) |",
    "|---|---|---|---|---|---|---|---|",
    ...shown.map((entry) => entry.line),
  ].join("\n");
  if (omittedCount > 0) {
    inventory += `\n\n${omittedCount} worktrees used by active chats are left out.`;
  }
  const timestamp = new Date(now).toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
  });
  return `## Goal
Help me tidy up Tivano's Git worktrees: tell me which ones are safe to delete, which ones to keep, and which ones need my attention first. Inspect only. Do not delete or change anything.

## Background
Each worktree is a separate copy of a project that a Tivano chat works in. Deleting a worktree folder keeps its branch and commits in the repository.
Worktrees folder: ${input.worktreesFolder}

## Inventory from Tivano (${timestamp})
${inventory}

## Check each worktree (read-only Git commands are fine)
1. Is its branch already merged into the project's default branch or dev? (git merge-base --is-ancestor)
2. Does it have commits that are neither pushed nor merged? (git log <default>..<branch>)
3. What are its uncommitted changes and untracked files? (git status --short)
4. Does it hold ignored files that are not build output, such as .env or a local database?

## Output
Three groups, each a table with Worktree, Reason and Evidence (a short summary of the command output):
- Safe to delete: no active chat uses it, no uncommitted changes, and its commits are merged or it has none of its own.
- Handle first: unmerged commits or uncommitted changes. Say what to do first.
- Keep: an active chat uses it, or it changed in the last 7 days.
End with how much space the safe group frees. I will delete those myself in Settings › Storage; you may list the matching commands for me to review.

## Do not
Do not run git worktree remove, rm, git reset, git clean, git checkout or git push, and do not modify any file. When unsure, put it under Handle first and say why.`;
}
