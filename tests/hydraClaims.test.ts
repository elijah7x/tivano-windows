// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-53: pure HydraFileClaims coverage — exact and ancestor overlaps,
// Windows case/separator folding, invalid paths, continuation inheritance
// and checkout-relative normalization. Synthetic paths only.

import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { evaluateHydraFileClaims } from "../src/main/hydraClaims";

const checkout = process.cwd();

describe("P1-53 Hydra file claims", () => {
  it("an exact path collision names the narrower path and both holders", () => {
    const verdict = evaluateHydraFileClaims(
      [{ name: "Second", checkout, files: ["claimed.txt"], filesGiven: true }],
      [{
        headId: "h1",
        name: "First",
        checkout,
        files: ["claimed.txt"],
        state: "running",
      }],
    );
    expect(verdict.invalidPaths).toEqual([]);
    expect(verdict.conflicts).toHaveLength(1);
    expect(verdict.conflicts[0]!.path.replace(/\\/g, "/")).toMatch(/\/claimed\.txt$/);
    expect(verdict.conflicts[0]!.holders.map((h) => h.name)).toEqual(["First", "Second"]);
  });

  it("a folder and nested file collide across case and slash spelling on Windows", () => {
    const verdict = evaluateHydraFileClaims(
      [{ name: "Nested", checkout, files: ["src\\thing.txt"], filesGiven: true }],
      [{
        headId: "h1",
        name: "Folder",
        checkout,
        files: ["SRC"],
        state: "running",
      }],
    );
    if (process.platform === "win32") {
      expect(verdict.conflicts).toHaveLength(1);
      expect(verdict.conflicts[0]!.path.replace(/\\/g, "/")).toMatch(/\/src\/thing\.txt$/i);
      expect(verdict.conflicts[0]!.holders.map((h) => h.name)).toEqual(["Folder", "Nested"]);
    } else {
      expect(verdict.conflicts).toEqual([]);
    }
  });

  it("finished heads release claims while running and queued heads hold them", () => {
    for (const state of ["completed", "failed", "stopped"] as const) {
      const verdict = evaluateHydraFileClaims(
        [{ name: "New", checkout, files: ["claimed.txt"], filesGiven: true }],
        [{ headId: "old", name: "Old", checkout, files: ["claimed.txt"], state }],
      );
      expect(verdict.conflicts).toEqual([]);
    }
    for (const state of ["running", "queued"] as const) {
      const verdict = evaluateHydraFileClaims(
        [{ name: "New", checkout, files: ["claimed.txt"], filesGiven: true }],
        [{ headId: "old", name: "Old", checkout, files: ["claimed.txt"], state }],
      );
      expect(verdict.conflicts).toHaveLength(1);
    }
  });

  it("a continuation inherits files and never conflicts with the head it continues", () => {
    const verdict = evaluateHydraFileClaims(
      [{ name: "Hank", continueHeadId: "h1", files: [], filesGiven: false }],
      [{
        headId: "h1",
        name: "Hank",
        checkout,
        files: ["src/a.txt"],
        state: "completed",
      }],
    );
    expect(verdict.invalidPaths).toEqual([]);
    expect(verdict.conflicts).toEqual([]);
    expect(verdict.resolvedFiles).toEqual([["src/a.txt"]]);
  });

  it("escaping paths are invalid and admitted absolute paths normalize checkout-relative", () => {
    const absolute = join(checkout, "src", "thing.txt");
    const verdict = evaluateHydraFileClaims(
      [
        { name: "Absolute", checkout, files: [absolute], filesGiven: true },
        { name: "Escape", checkout, files: ["../outside.txt"], filesGiven: true },
      ],
      [],
    );
    expect(verdict.resolvedFiles[0]).toEqual(["src/thing.txt"]);
    expect(verdict.invalidPaths).toEqual(["Escape: ../outside.txt"]);
  });

  it.skipIf(process.platform !== "win32")("a UNC claim is invalid outside a local checkout", () => {
    const unc = "\\\\server\\share\\thing.txt";
    const verdict = evaluateHydraFileClaims(
      [{ name: "Remote", checkout, files: [unc], filesGiven: true }],
      [],
    );
    expect(verdict.invalidPaths).toEqual([`Remote: ${unc}`]);
    expect(verdict.conflicts).toEqual([]);
  });
});

