// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-07.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
//
// An undefined custom property fails silently: the border disappears, muted text
// turns full strength, or a fallback written for one appearance shows in both.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(__dirname, "../src/renderer");
const css = readFileSync(join(root, "styles.css"), "utf8");
const scripts = readdirSync(root, { recursive: true, encoding: "utf8" })
  .filter((file) => /\.tsx?$/.test(file))
  .map((file) => readFileSync(join(root, file), "utf8"))
  .join("\n");

const names = (source: string, pattern: RegExp): Set<string> =>
  new Set([...source.matchAll(pattern)].map((match) => match[1]!));

describe("style tokens", () => {
  it("defines every custom property the renderer uses", () => {
    const inCss = names(css, /(--[\w-]+)\s*:/g);
    const inScripts = names(scripts, /["'`](--[\w-]+)["'`]/g);
    const used = names(css + scripts, /var\((--[\w-]+)/g);
    expect(used.size).toBeGreaterThan(20);
    expect([...used].filter((name) => !inCss.has(name) && !inScripts.has(name))).toEqual([]);
  });

  it("keeps white overlays, which vanish in the light appearance, to the dark theme tokens", () => {
    const rules = css.slice(css.indexOf("* {\n  box-sizing"));
    expect(rules.match(/(?:background|border)[^;]*rgba\(255, ?255, ?255/g) ?? []).toEqual([]);
  });
});
