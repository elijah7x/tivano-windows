// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-11-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-46 (frozen previews .1/.32): reply tables wrap long cells so only a
// genuinely too-wide table scrolls, and the spacing around turns, lines,
// lists, quote bars, table dividers and code scales with font size (em).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(__dirname, "../src/renderer/styles.css"), "utf8");

describe("P2-46 table fit", () => {
  it("keeps every table inside a horizontal scroll wrap", () => {
    expect(css).toContain(".msg .md-table-wrap");
    expect(css).toContain("overflow-x: auto;");
  });
  it("lets long cells wrap instead of stretching the table", () => {
    expect(css).toContain("overflow-wrap: anywhere;");
  });
});

describe("P2-46 spacing rhythm", () => {
  it("spaces blocks in em units that scale with font size", () => {
    expect(css).toMatch(/\.msg p \{\r?\n  margin: 0\.55em 0;/);
    expect(css).toMatch(/\.msg ul,\r?\n\.msg ol \{\r?\n  margin: 0\.45em 0;/);
    expect(css).toContain("padding: 0.4em 0.65em;");
    expect(css).toContain("padding: 0.7em 0.85em;");
  });
  it("balances nested lists and gives turns more room", () => {
    expect(css).toContain(".msg li ul,");
    expect(css).toMatch(/\.timeline \{[^}]*gap: 14px;/s);
  });
  it("keeps task rows flush by cancelling exactly the list indent", () => {
    const indent = css.match(/\.msg ul,\r?\n\.msg ol \{[^}]*padding-left: ([\d.]+em);/s);
    const pull = css.match(/\.msg li\.md-task \{[^}]*margin-left: -([\d.]+em);/s);
    expect(indent).not.toBeNull();
    expect(pull).not.toBeNull();
    expect(pull![1]).toBe(indent![1]);
  });
});

describe("P2-70 list continuation and marker alignment", () => {
  it("uses outside markers and widens ordered lists for multi-digit markers", () => {
    expect(css).toContain("list-style-position: outside;");
    expect(css).toContain("ol.md-list[data-digits]");
    expect(css).toContain("padding-left: calc(1.5em + (var(--md-ol-digits, 1) - 1) * 0.65em);");
    expect(css).toContain("ol.md-list[data-digits] > li.md-task");
  });

  it("lays out task items as a two-column grid so wrapped lines align with item text", () => {
    expect(css).toMatch(/li\.md-task \{[^}]*display: grid;[^}]*grid-template-columns: auto minmax\(0, 1fr\);/s);
    expect(css).toMatch(/\.md-li-body \{[^}]*min-width: 0;[^}]*overflow-wrap: anywhere;/s);
  });
});
