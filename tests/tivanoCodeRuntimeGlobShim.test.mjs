// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app

import { describe, expect, it } from "vitest";
import { pathMatcher } from "../runtime/tivano-code/src/search";

describe("P1-59 runtime glob shim", () => {
  it("matches Bun-style glob patterns without Bun.Glob", () => {
    expect(pathMatcher("**/*.ts")("src/main.ts")).toBe(true);
    expect(pathMatcher("**/*.ts")("src/nested/provider.test.ts")).toBe(true);
    expect(pathMatcher("*.ts")("src/nested/provider.test.ts")).toBe(true);
    expect(pathMatcher("src/*.ts")("src/main.ts")).toBe(true);
    expect(pathMatcher("src/*.ts")("src/nested/main.ts")).toBe(false);
    expect(pathMatcher("src/????.ts")("src/main.ts")).toBe(true);
    expect(pathMatcher("*.TS", true)("src/main.ts")).toBe(true);
    expect(pathMatcher("**/*.ts")("src/main.js")).toBe(false);
  });
});
