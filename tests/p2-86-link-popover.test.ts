// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-86 regression: pull-request links keep only the ordinary web-link rows;
// the retired merge handoff has no renderer row or IPC spawn channel.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LinkPopover } from "../src/renderer/components/LinkPopover";
import { catalogKeys, TRANSLATED_LANGUAGES } from "../src/renderer/i18n";
import { REQUEST_CHANNELS } from "../src/shared/ipc";

function renderPopover(url: string, x = 100, y = 100): string {
  Object.defineProperty(globalThis, "window", {
    value: {
      innerWidth: 1200,
      innerHeight: 800,
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    writable: true,
    configurable: true,
  });
  Object.defineProperty(globalThis, "document", {
    value: { addEventListener: () => {}, removeEventListener: () => {} },
    writable: true,
    configurable: true,
  });
  return renderToStaticMarkup(
    createElement(LinkPopover, {
      state: {
        href: url,
        x,
        y,
        chatId: "3f6b7c90-1a2b-4c3d-8e9f-a1b2c3d4e5f6",
      },
      onClose: () => {},
    }),
  );
}

describe("P2-86 retired pull-request merge action", () => {
  it("renders only Open Link and Copy link for a pull request", () => {
    const html = renderPopover("https://github.com/example/project/pull/95");
    expect(html).toContain("Open Link");
    expect(html).toContain("Copy link");
    expect(html).not.toContain("Merge #95");
    expect(html).not.toContain("Merge !95");
  });

  it("exposes no helper-spawn IPC channel for the retired handoff", () => {
    expect(REQUEST_CHANNELS).not.toContain("threads:spawn-helper");
  });

  it("uses the same ordinary rows for a plain web link", () => {
    const html = renderPopover("https://example.com/docs");
    expect(html).toContain("Open Link");
    expect(html).toContain("Copy link");
    expect(html).not.toContain("Merge");
  });

  it("does not revive a merge row for a GitLab merge-request link", () => {
    const html = renderPopover("https://gitlab.com/example/project/-/merge_requests/42");
    expect(html).toContain("Open Link");
    expect(html).toContain("Copy link");
    expect(html).not.toContain("Merge !42");
  });

  it("renders exactly two menu items in the frozen order", () => {
    const html = renderPopover("https://github.com/example/project/pull/95");
    expect(html.match(/role="menuitem"/g)).toHaveLength(2);
    const openAt = html.indexOf("Open Link");
    const copyAt = html.indexOf("Copy link");
    expect(openAt).toBeGreaterThanOrEqual(0);
    expect(copyAt).toBeGreaterThan(openAt);
  });

  it("keeps the transient menu metadata and shared row structure", () => {
    const html = renderPopover("https://github.com/example/project/pull/95");
    expect(html).toContain('role="menu"');
    expect(html).toContain('aria-label="Link"');
    expect(html.match(/class="chrome-popover-item suggest-row"/g)).toHaveLength(2);
  });

  it("clamps the popover inside the viewport", () => {
    const html = renderPopover("https://github.com/example/project/pull/95", 5000, 5000);
    expect(html).toContain("left:1000px");
    expect(html).toContain("top:704px");
  });

  it("keeps the retired Merge row text out of every translated catalog", () => {
    for (const lang of TRANSLATED_LANGUAGES) {
      expect(catalogKeys(lang)).not.toContain("Merge %@");
    }
  });
});
