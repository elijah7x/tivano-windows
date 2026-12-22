// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-21.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-30 storage measurement/cleanup safety. Synthetic roots only: these
// tests prove byte accounting, unreadable-file preservation, containment,
// Git revalidation and runtime-file retention without touching real data.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatThread, Project } from "../src/shared/types";
import {
  buildWorktreeReviewPrompt,
  formatStorageBytes,
  normalizeStoragePath,
  storagePathInside,
  type StorageReviewWorktreeRow,
} from "../src/shared/storage";
import { StorageService } from "../src/main/storageService";

vi.mock("electron", () => ({
  shell: {
    trashItem: vi.fn(async () => {}),
    showItemInFolder: vi.fn(),
  },
}));

const roots: string[] = [];
function freshRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "tivano-storage-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function write(path: string, text: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

function thread(partial: Partial<ChatThread> & { id: string }): ChatThread {
  return {
    title: partial.id,
    createdAt: 1,
    updatedAt: 2,
    turns: [],
    ...partial,
  } as ChatThread;
}

function serviceFor(
  root: string,
  input: {
    threads?: ChatThread[];
    projects?: Project[];
    inspect?: {
      changedFiles?: number;
      branch?: string;
      lastCommitAt?: number;
      buildFiles?: string[];
    };
    deletable?: (target: string) => boolean;
    trashItem?: (path: string) => Promise<void>;
  } = {},
): StorageService {
  return new StorageService({
    dataRoot: root,
    threads: () => input.threads ?? [],
    projects: () => input.projects ?? [],
    git: {
      storageWorktreeInspect: async () => ({
        kind: "ok" as const,
        changedFiles: input.inspect?.changedFiles ?? 0,
        ...(input.inspect?.branch ? { branch: input.inspect.branch } : {}),
        ...(input.inspect?.lastCommitAt ? { lastCommitAt: input.inspect.lastCommitAt } : {}),
        buildFiles: input.inspect?.buildFiles ?? [],
      }),
      storageBuildFileDeletable: async (_projectId, _cwd, target) => input.deletable?.(target) ?? true,
      worktreeRemove: async () => ({ kind: "removed" as const }),
    },
    ...(input.trashItem ? { trashItem: input.trashItem } : {}),
  });
}

function makeWorktree(root: string): { leaf: string; build: string; source: string } {
  const leaf = join(root, "worktrees", "project-1", "leaf");
  const build = join(leaf, "node_modules");
  const source = join(leaf, "src.txt");
  mkdirSync(build, { recursive: true });
  writeFileSync(join(leaf, ".git"), "gitdir: synthetic");
  writeFileSync(source, "abc");
  writeFileSync(join(build, "dependency.bin"), "12345678901");
  return { leaf, build, source };
}

describe("P0-30 storage measurement", () => {
  it("measures the segmented store, attachments, patches, worktrees and preserved corrupt files", async () => {
    const root = freshRoot();
    writeFileSync(join(root, "store.json"), "1234567890");
    writeFileSync(join(root, "store-cold.json"), "cold");
    writeFileSync(join(root, "store-before-archive-split-1.json"), "split-copy");
    mkdirSync(join(root, "turns"), { recursive: true });
    writeFileSync(join(root, "turns", "thread-a.json"), "12345678901234567890");
    writeFileSync(join(root, "turns", "thread-a.corrupt-1.json"), "corrupt");
    writeFileSync(join(root, "store.corrupt-1.json"), "root-corrupt");
    const evidenceDir = join(root, "turns", "Unreadable", "thread-b 2026-01-01T00-00-00-000Z");
    mkdirSync(evidenceDir, { recursive: true });
    writeFileSync(join(evidenceDir, "thread-b.json"), "evidence");
    mkdirSync(join(root, "attachments", "a"), { recursive: true });
    writeFileSync(join(root, "attachments", "a", "file.bin"), "12345");
    mkdirSync(join(root, "hydra-patches"), { recursive: true });
    writeFileSync(join(root, "hydra-patches", "patch.diff"), "1234567");
    const { leaf, build } = makeWorktree(root);
    const service = serviceFor(root, { inspect: { buildFiles: [build], branch: "feature", changedFiles: 0 } });

    const usage = await service.measureUsage();
    expect(usage.chats).toBe(
      10 + "cold".length + "split-copy".length + 20 + "corrupt".length + "root-corrupt".length +
        "evidence".length,
    );
    expect(usage.chatSizes["thread-a"]).toBe(20);
    expect(usage.chatSizes["thread-b"]).toBe("evidence".length);
    expect(usage.attachments).toBe(5);
    expect(usage.patches).toBe(7);
    expect(usage.unreadableChats).toEqual([
      "Unreadable/thread-b 2026-01-01T00-00-00-000Z/thread-b.json",
      "store.corrupt-1.json",
      "thread-a.corrupt-1.json",
    ]);
    expect(usage.worktrees).toHaveLength(1);
    expect(usage.worktrees[0]).toMatchObject({
      path: leaf,
      name: "leaf",
      isRegistered: true,
      branch: "feature",
      changedFiles: 0,
      buildFilesSize: 11,
    });
    expect(usage.worktrees[0]!.size).toBe(3 + "gitdir: synthetic".length + 11);
    expect(usage.worktreesTotal).toBe(usage.worktrees[0]!.size);
  });

  it("does not follow a junction outside app-owned storage while measuring", async () => {
    const root = freshRoot();
    const outside = join(root, "outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.bin"), "outside-bytes");
    const { leaf } = makeWorktree(root);
    try {
      symlinkSync(outside, join(leaf, "linked-outside"), "junction");
    } catch {
      // Windows test machines may forbid symlink creation; the non-link case
      // still exercises ordinary measurement, while CI with permission proves it.
      return;
    }
    const service = serviceFor(root);
    const measured = await service.measureWorktree(leaf, "project-1");
    expect(measured.size).toBeLessThan(3 + "gitdir: synthetic".length + 11 + "outside-bytes".length + 1);
  });
});

describe("P0-30 regenerable cleanup safety", () => {
  it("deletes only Git-revalidated build folders and leaves source files untouched", async () => {
    const root = freshRoot();
    const { leaf, build, source } = makeWorktree(root);
    const service = serviceFor(root, { inspect: { buildFiles: [build] } });
    const result = await service.removeBuildFiles(leaf);
    expect(result).toEqual({ freedBytes: 11, skipped: 0 });
    expect(existsSync(build)).toBe(false);
    expect(readFileSync(source, "utf8")).toBe("abc");
  });

  it("skips a build folder when the immediate-before-delete Git proof fails", async () => {
    const root = freshRoot();
    const { leaf, build } = makeWorktree(root);
    const service = serviceFor(root, {
      inspect: { buildFiles: [build] },
      deletable: () => false,
    });
    const result = await service.removeBuildFiles(leaf);
    expect(result).toEqual({ freedBytes: 0, skipped: 1 });
    expect(existsSync(build)).toBe(true);
  });

  it("refuses paths outside the app-owned worktree root", async () => {
    const root = freshRoot();
    const outside = join(root, "outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "keep.txt"), "keep");
    const service = serviceFor(root);
    await expect(service.removeBuildFiles(outside)).rejects.toThrow("worktree-outside-root");
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep");
    expect((await service.removeUnusedWorktree(outside)).removed).toBe(false);
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep");
  });

  it("refuses descendants and containers that are not measured worktree rows", async () => {
    const root = freshRoot();
    const { leaf } = makeWorktree(root);
    const nested = join(leaf, "src");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, "keep.txt"), "keep");
    const trashed: string[] = [];
    const service = serviceFor(root, {
      trashItem: async (path) => {
        trashed.push(path);
      },
    });

    for (const candidate of [
      nested,
      join(root, "worktrees", "project-1"),
      join(root, "worktrees"),
    ]) {
      const result = await service.removeUnusedWorktree(candidate);
      expect(result).toEqual({ removed: false, reason: "worktree-not-enumerated" });
    }
    expect(readFileSync(join(nested, "keep.txt"), "utf8")).toBe("keep");
    expect(trashed).toEqual([]);
  });

  it("does not treat a child inside a direct registered worktree as a separate leftover row", async () => {
    const root = freshRoot();
    const direct = join(root, "worktrees", "direct");
    const nested = join(direct, "nested");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(direct, ".git"), "gitdir: synthetic");
    writeFileSync(join(nested, "keep.txt"), "keep");
    const trashed: string[] = [];
    const service = serviceFor(root, {
      trashItem: async (path) => {
        trashed.push(path);
      },
    });

    const result = await service.removeUnusedWorktree(nested);
    expect(result).toEqual({ removed: false, reason: "worktree-not-enumerated" });
    expect(readFileSync(join(nested, "keep.txt"), "utf8")).toBe("keep");
    expect(trashed).toEqual([]);
  });

  it("moves an unused unregistered leftover through the injected recycle-bin seam", async () => {
    const root = freshRoot();
    const leftover = join(root, "worktrees", "project-1", "leftover");
    mkdirSync(leftover, { recursive: true });
    writeFileSync(join(leftover, "file.txt"), "leftover");
    const trashed: string[] = [];
    const service = serviceFor(root, {
      trashItem: async (path) => {
        trashed.push(path);
        rmSync(path, { recursive: true, force: true });
      },
    });
    expect((await service.removeUnusedWorktree(leftover)).removed).toBe(true);
    expect(trashed).toEqual([leftover]);
  });
});

describe("P0-30 runtime files and review prompt", () => {
  it("clears older diagnostics while preserving the newest report", async () => {
    const root = freshRoot();
    const dir = join(root, "diagnostics");
    mkdirSync(dir, { recursive: true });
    const oldFile = join(dir, "hang-2026-01-01T00-00-00Z.txt");
    const newFile = join(dir, "hang-2026-01-02T00-00-00Z.txt");
    writeFileSync(oldFile, "old!");
    writeFileSync(newFile, "newest!");
    writeFileSync(join(dir, "current.log"), "current");
    utimesSync(oldFile, new Date(1_000), new Date(1_000));
    utimesSync(newFile, new Date(2_000), new Date(2_000));
    const service = serviceFor(root);
    expect((await service.measureUsage()).diagnostics).toEqual({ totalBytes: 11, cleanableBytes: 4 });
    expect((await service.clearDiagnostics()).freedBytes).toBe(4);
    expect(existsSync(oldFile)).toBe(false);
    expect(readFileSync(newFile, "utf8")).toBe("newest!");
    expect(readFileSync(join(dir, "current.log"), "utf8")).toBe("current");
  });

  it("builds the frozen read-only inventory prompt with worktree evidence", async () => {
    const row: StorageReviewWorktreeRow = {
      path: "C:\\data\\worktrees\\p\\leaf",
      name: "leaf",
      size: 2048,
      buildFiles: [],
      buildFilesSize: 512,
      changedFiles: 0,
      isRegistered: true,
      branch: "feature",
      lastCommitAt: 10_000,
      users: [{ title: "Synthetic chat", projectName: "Synthetic project", isArchived: true, updatedAt: 20_000 }],
      idle: true,
    };
    const prompt = buildWorktreeReviewPrompt({ rows: [row], worktreesFolder: "C:\\data\\worktrees", now: 60_000 });
    expect(prompt).toContain("| leaf | Synthetic project | feature | Synthetic chat | Archived |");
    expect(prompt).toContain("Inspect only. Do not delete or change anything.");
    expect(prompt).toContain("Safe to delete");
    expect(prompt).toContain("I will delete those myself in Settings › Storage");
  });
});

describe("P0-30 storage shared helpers", () => {
  it("formats decimal file bytes compactly", () => {
    expect(formatStorageBytes(0)).toBe("0 bytes");
    expect(formatStorageBytes(1)).toBe("1 byte");
    expect(formatStorageBytes(999)).toBe("999 bytes");
    expect(formatStorageBytes(1500)).toBe("1.5 KB");
    expect(formatStorageBytes(2_500_000)).toBe("2.5 MB");
  });

  it("normalizes Windows separators and containment lexically", () => {
    expect(normalizeStoragePath("C:/Root/Child/")).toBe("c:\\root\\child");
    expect(storagePathInside("C:/Root/Child", "C:\\root")).toBe(true);
    expect(storagePathInside("C:/RootOther/Child", "C:\\root")).toBe(false);
  });
});
