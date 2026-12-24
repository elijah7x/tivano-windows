// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-59: offline contract checks for the pure TypeScript Node shims in the
// shared upstream runtime. Values are synthetic and never leave the process.

import { describe, expect, it } from "vitest";
import { computeLineHash, computeLineHash32, formatHashLine } from "../runtime/tivano-code/src/hashline";

describe("P1-59 runtime Node shims", () => {
  it("implements deterministic xxHash32-compatible line hashes without Bun", () => {
    expect(computeLineHash32(1, "a")).toBe(0x550d7456);
    expect(computeLineHash32(1, "abc")).toBe(0x32d153ff);
    expect(computeLineHash32(1, "const answer = 42;")).toBe(computeLineHash32(99, "const answer = 42;"));
    expect(computeLineHash32(1, "")).not.toBe(computeLineHash32(2, ""));
    expect(computeLineHash(1, "hello")).toMatch(/^[ZPMQVRWSNKTXJBYH]{2}$/u);
    expect(formatHashLine(7, "hello")).toMatch(/^7#[ZPMQVRWSNKTXJBYH]{2}\| hello$/u);
  });
});

