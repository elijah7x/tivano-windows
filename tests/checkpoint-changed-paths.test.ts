// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-04.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-41 shell outputs: CheckpointService.changedWorktreePaths compares the
// stored before/after manifests of ONE turn — no git, no live worktree.
// A shell-created file is the no-base-entry case and must surface; an
// unchanged, deleted or foreign-pair path must not.

import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CheckpointService } from "../src/main/checkpointService";
import { CheckpointStore, type CheckpointManifest, type ManifestEntry } from "../src/main/checkpointStore";

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "ckpt-changed-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

function fileEntry(path: string, content: string): ManifestEntry {
  return {
    path,
    worktree: { kind: "file", sha256: sha(content), size: content.length, exec: false },
    index: [],
  };
}

function manifest(
  checkpointId: string,
  phase: "before" | "after",
  entries: ManifestEntry[],
  over: Partial<CheckpointManifest> = {},
): CheckpointManifest {
  return {
    version: 1,
    checkpointId,
    projectId: "pr-1",
    threadId: "th-1",
    turnId: "tu-1",
    phase,
    createdAt: phase === "before" ? 1 : 2,
    grantDir: "/tmp/ws",
    worktree: "/tmp/ws",
    objectFormat: "sha1",
    headOid: null,
    branch: null,
    pathCount: entries.length,
    totalBytes: entries.reduce(
      (n, e) => n + (e.worktree.kind === "file" ? e.worktree.size : 0),
      0,
    ),
    limitations: [],
    entries,
    ...over,
  };
}

function rig() {
  const dataRoot = tmp();
  const store = new CheckpointStore(join(dataRoot, "checkpoints"));
  const service = new CheckpointService({
    paths: null,
    projects: () => [],
    threads: () => [],
    mutable: () => true,
    dataRoot,
  });
  return { store, service };
}

function publishPair(
  store: CheckpointStore,
  baseEntries: ManifestEntry[],
  endEntries: ManifestEntry[],
): { baseId: string; endId: string } {
  const baseId = randomUUID();
  const endId = randomUUID();
  store.publishManifest(manifest(baseId, "before", baseEntries));
  store.publishManifest(manifest(endId, "after", endEntries));
  return { baseId, endId };
}

const call = (service: CheckpointService, baseId: string, endId: string) =>
  service.changedWorktreePaths("pr-1", "th-1", "tu-1", baseId, endId);

describe("CheckpointService.changedWorktreePaths", () => {
  it("surfaces a shell-created file that has no base entry at all", () => {
    const { store, service } = rig();
    const { baseId, endId } = publishPair(
      store,
      [fileEntry("src/existing.ts", "same")],
      [fileEntry("src/existing.ts", "same"), fileEntry("out/generated.md", "shell output")],
    );
    expect(call(service, baseId, endId)).toEqual(["out/generated.md"]);
  });

  it("surfaces content changes but not unchanged or deleted paths", () => {
    const { store, service } = rig();
    const { baseId, endId } = publishPair(
      store,
      [
        fileEntry("keep.ts", "same"),
        fileEntry("report.pdf", "before bytes"),
        fileEntry("removed.md", "gone"),
      ],
      [
        fileEntry("keep.ts", "same"),
        fileEntry("report.pdf", "after bytes differ"),
        { path: "removed.md", worktree: { kind: "absent" }, index: [] },
      ],
    );
    expect(call(service, baseId, endId)).toEqual(["report.pdf"]);
  });

  it("surfaces a path explicitly absent at base and present at end", () => {
    const { store, service } = rig();
    const { baseId, endId } = publishPair(
      store,
      [{ path: "notes/new.txt", worktree: { kind: "absent" }, index: [] }],
      [fileEntry("notes/new.txt", "created")],
    );
    expect(call(service, baseId, endId)).toEqual(["notes/new.txt"]);
  });

  it("refuses foreign or mismatched checkpoint pairs", () => {
    const { store, service } = rig();
    const { baseId, endId } = publishPair(store, [], [fileEntry("a.md", "x")]);
    expect(
      service.changedWorktreePaths("pr-OTHER", "th-1", "tu-1", baseId, endId),
    ).toEqual([]);
    expect(
      service.changedWorktreePaths("pr-1", "th-1", "tu-OTHER", baseId, endId),
    ).toEqual([]);
    // Reversed phases are not a before/after pair.
    expect(call(service, endId, baseId)).toEqual([]);
    // Unknown or corrupt ids never throw — an empty list is the honest answer.
    expect(call(service, randomUUID(), endId)).toEqual([]);
  });
});
