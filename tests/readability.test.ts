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
  it("scales block, quote and table spacing with the content size", () => {
    expect(css).toContain("margin-top: calc(var(--fs-content-size) * 1.3);");
    expect(css).toContain("padding: 2px 0 2px calc(var(--fs-content-size) * 0.75);");
    expect(css).toContain("padding: calc(var(--fs-content-size) * 0.8) calc(var(--fs-content-size) * 0.95);");
  });
  it("balances nested lists and gives turns more room", () => {
    expect(css).toContain(".msg li ul,");
    expect(css).toMatch(/\.timeline-column \{[^}]*gap: 24px;/s);
  });
  it("keeps task rows flush by cancelling exactly the list indent", () => {
    const indent = "calc(var(--fs-content-size) * 1.67)";
    const pull = "calc(var(--fs-content-size) * -1.67)";
    expect(css).toContain(`padding-left: ${indent};`);
    expect(css).toContain(`margin-left: ${pull};`);
  });
});

describe("P2-70 list continuation and marker alignment", () => {
  it("uses outside markers and widens ordered lists for multi-digit markers", () => {
    expect(css).toContain("list-style-position: outside;");
    expect(css).toContain("ol.md-list[data-digits]");
    expect(css).toContain("(var(--md-ol-digits, 1) - 1) * var(--fs-content-size) * 0.65");
    expect(css).toContain("ol.md-list[data-digits] > li.md-task");
  });

  it("lays out task items as a two-column grid so wrapped lines align with item text", () => {
    expect(css).toMatch(/li\.md-task \{[^}]*display: grid;[^}]*grid-template-columns: auto minmax\(0, 1fr\);/s);
    expect(css).toMatch(/\.md-li-body \{[^}]*min-width: 0;[^}]*overflow-wrap: anywhere;/s);
  });
});
