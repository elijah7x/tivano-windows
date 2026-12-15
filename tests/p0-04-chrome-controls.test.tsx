// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-10.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-04: one shared chrome-control family (macOS v3.2.2 Chrome.swift,
// ChromePillButton.swift and ChromeSegmentedPicker.swift). These tests pin
// the platform-neutral replacement for native select elements and the
// frozen 28/24 px control metrics.

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ChromeSegmentedPicker, ChromeSelect } from "../src/renderer/components/ChromeControls";
import { LanguageContext } from "../src/renderer/locale";

const rendererDir = join(process.cwd(), "src", "renderer");

function tsxFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) return tsxFiles(file);
    return entry.name.endsWith(".tsx") ? [file] : [];
  });
}

describe("P0-04 shared chrome controls", () => {
  it("keeps native select elements out of the renderer component layer", () => {
    const offenders: string[] = [];
    for (const file of tsxFiles(rendererDir)) {
      const source = readFileSync(file, "utf8");
      if (/<select\b/.test(source)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  it("renders ChromeSelect as a button plus portal-ready listbox chrome, never a select", () => {
    const html = renderToStaticMarkup(
      createElement(
        LanguageContext.Provider,
        { value: "en" },
        createElement(
          ChromeSelect,
          {
            value: "high",
            "aria-label": "Effort",
            onChange: () => {},
          },
          createElement("option", { value: "" }, "Default"),
          createElement("option", { value: "high" }, "High effort"),
        ),
      ),
    );
    expect(html).not.toContain("<select");
    expect(html).toContain("chrome-select-trigger");
    expect(html).toContain('role="combobox"');
    expect(html).toContain("High effort");
  });

  it("renders segmented choices inside one capsule with the frozen 28px strip metrics", () => {
    const html = renderToStaticMarkup(
      createElement(ChromeSegmentedPicker<string>, {
        value: "auto",
        ariaLabel: "Appearance",
        options: [
          { value: "light", label: "Light" },
          { value: "auto", label: "Auto" },
        ],
        onChange: () => {},
      }),
    );
    expect(html).toContain("chrome-segmented");
    expect(html).toContain('aria-pressed="true"');

    const css = readFileSync(join(process.cwd(), "src", "renderer", "styles.css"), "utf8");
    expect(css).toMatch(/\.chrome-segmented\s*\{[^}]*height:\s*28px/s);
    expect(css).toMatch(/\.chrome-segment\s*\{[^}]*height:\s*22px/s);
  });

  it("pins the frozen regular/compact pill sizes and control accents", () => {
    const css = readFileSync(join(process.cwd(), "src", "renderer", "styles.css"), "utf8");
    expect(css).toMatch(/button\s*\{[^}]*min-height:\s*28px/s);
    expect(css).toMatch(/\.chrome-btn-compact\s*\{[^}]*min-height:\s*24px[^}]*height:\s*24px/s);
    expect(css).toMatch(/input\[type="checkbox"\],[\s\S]*?input\[type="radio"\][\s\S]*?accent-color:\s*var\(--accent\)/);
    expect(css).toMatch(/input\[type="range"\][\s\S]*?accent-color:\s*var\(--accent\)/);
  });

  it("keeps destructive popover rows red at rest", () => {
    const css = readFileSync(join(process.cwd(), "src", "renderer", "styles.css"), "utf8");
    expect(css).toMatch(/\.chrome-popover-item\.destructive\s*\{[^}]*color:\s*var\(--danger\)/s);
  });

  it("keeps prominent pills medium weight and white on the accent over legacy primary rules", () => {
    const css = readFileSync(join(process.cwd(), "src", "renderer", "styles.css"), "utf8");
    expect(css).toMatch(/button\.chrome-btn\.chrome-btn-prominent\s*\{[^}]*background:\s*var\(--accent\)[^}]*color:\s*#fff[^}]*font-weight:\s*500/s);
    expect(css).toMatch(/button\.chrome-btn\.chrome-btn-prominent:hover:not\(:disabled\)\s*\{[^}]*background:\s*var\(--accent\)/s);
  });
});
