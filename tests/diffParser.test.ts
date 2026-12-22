// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-85 DiffParser.swift port: CRLF line display, hunk identity/counting,
// binary/rename metadata, deferral, and checkpoint line-ending counting.

import { describe, expect, it } from "vitest";
import { diffPatchCounts, parseDiff, parseDiffHunks, stripDiffCarriageReturns } from "../src/shared/diffParser";
import { unifiedDiff } from "../src/shared/checkpointDiff";

describe("parseDiff (v3.4.0 DiffParser.swift)", () => {
  it("strips one CR before LF in hunk rows while keeping line numbers and counts", () => {
    const patch = [
      "diff --git a/src/a.txt b/src/a.txt",
      "--- a/src/a.txt",
      "+++ b/src/a.txt",
      "@@ -2,3 +2,3 @@",
      " alpha",
      "-beta",
      "+bravo",
      " omega",
      "",
    ].join("\r\n");
    const file = parseDiff(patch)[0]!;
    expect(file.path).toBe("src/a.txt");
    expect(file.hunks).toHaveLength(1);
    expect(file.hunks[0]!.lines.map((line) => [line.kind, line.text, line.oldNumber, line.newNumber])).toEqual([
      ["context", "alpha", 2, 2],
      ["deletion", "beta", 3, undefined],
      ["addition", "bravo", undefined, 3],
      ["context", "omega", 4, 4],
    ]);
    for (const hunk of file.hunks) {
      expect(hunk.header).not.toContain("\r");
      for (const line of hunk.lines) expect(line.text).not.toContain("\r");
    }
    expect(file.additions).toBe(1);
    expect(file.deletions).toBe(1);
  });

  it("stripDiffCarriageReturns removes only CR bytes that precede LF", () => {
    expect(stripDiffCarriageReturns("a\r\nb\nc\r")).toBe("a\nb\nc\r");
  });


  it("accepts mixed LF and CRLF input without stray carriage returns", () => {
    const patch = "diff --git a/f b/f\n--- a/f\r\n+++ b/f\n@@ -1 +1 @@\r\n-old\r\n+new\n";
    const file = parseDiff(patch)[0]!;
    expect(file.hunks[0]!.lines.map((line) => line.text)).toEqual(["old", "new"]);
    expect(file.hunks[0]!.lines.map((line) => line.kind)).toEqual(["deletion", "addition"]);
  });

  it("counts only hunk content, never file metadata or patch headers", () => {
    const patch = [
      "--- a/f.txt",
      "+++ b/f.txt",
      "@@ -1,2 +1,3 @@",
      "-minus",
      "+plus",
      "+plus again",
      " context",
      "",
    ].join("\n");
    expect(diffPatchCounts(patch, "f.txt")).toEqual({ additions: 2, deletions: 1 });
    const parsed = parseDiffHunks(patch, "f.txt");
    expect(parsed.additions).toBe(2);
    expect(parsed.deletions).toBe(1);
  });

  it("parses additions, deletions, renames, binary files and no-newline notes", () => {
    const patch = [
      "diff --git a/new.txt b/new.txt",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/new.txt",
      "@@ -0,0 +1 @@",
      "+created",
      "\\ No newline at end of file",
      "diff --git a/old.txt b/old.txt",
      "deleted file mode 100644",
      "--- a/old.txt",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-removed",
      "diff --git a/before name.txt b/after name.txt",
      "similarity index 90%",
      "rename from before name.txt",
      "rename to after name.txt",
      "diff --git a/blob.bin b/blob.bin",
      "Binary files a/blob.bin and b/blob.bin differ",
      "",
    ].join("\n");
    const files = parseDiff(patch);
    expect(files.map((file) => [file.path, file.change])).toEqual([
      ["new.txt", "added"],
      ["old.txt", "deleted"],
      ["after name.txt", "renamed"],
      ["blob.bin", "modified"],
    ]);
    expect(files[0]!.hunks[0]!.lines.at(-1)).toMatchObject({ kind: "note", text: "No newline at end of file" });
    expect(files[2]!.oldPath).toBe("before name.txt");
    expect(files[3]!.isBinary).toBe(true);
  });

  it("defers oversized hunks but keeps the file patch and line count honest", () => {
    const rows = Array.from({ length: 20_002 }, (_, index) => `+row-${index}`);
    const patch = `diff --git a/big.txt b/big.txt\n@@ -0,0 +1,20002 @@\n${rows.join("\n")}\n`;
    const file = parseDiff(patch)[0]!;
    expect(file.hunks).toEqual([]);
    expect(file.deferredPatch).toContain("diff --git a/big.txt");
    expect(file.deferredLineCount).toBeGreaterThan(20_000);
  });
});

describe("checkpoint unifiedDiff line-ending parity", () => {
  it("a real edit in a consistently CRLF file is one edit, not a whole-file replacement", () => {
    const patch = unifiedDiff("alpha\r\nbeta\r\nomega\r\n", "alpha\r\nbravo\r\nomega\r\n", "f.txt");
    expect(patch).toContain("-beta\r");
    expect(patch).toContain("+bravo\r");
    expect(diffPatchCounts(patch, "f.txt")).toEqual({ additions: 1, deletions: 1 });
    const parsed = parseDiffHunks(patch, "f.txt");
    expect(parsed.hunks[0]!.lines.map((line) => line.text)).not.toContain("beta\r");
    for (const hunk of parsed.hunks) {
      for (const line of hunk.lines) expect(line.text).not.toContain("\r");
    }
  });

  it("consistent LF and mixed newline files also keep unchanged lines out of the counts", () => {
    for (const [before, after, path] of [
      ["alpha\nbeta\nomega\n", "alpha\nbravo\nomega\n", "lf.txt"],
      ["alpha\r\nbeta\nomega\r\n", "alpha\r\nbravo\nomega\r\n", "mixed.txt"],
    ] as const) {
      const patch = unifiedDiff(before, after, path);
      expect(diffPatchCounts(patch, path)).toEqual({ additions: 1, deletions: 1 });
      const parsed = parseDiffHunks(patch, path);
      expect(parsed.hunks[0]!.lines.some((line) => line.kind === "addition" && line.text === "bravo")).toBe(true);
    }
  });

  it("a lone trailing carriage return remains content rather than a line ending", () => {
    const patch = unifiedDiff("alpha\r", "alpha", "cr.txt");
    expect(patch).not.toBe("");
    expect(patch).toContain("-alpha\r");
  });
});
