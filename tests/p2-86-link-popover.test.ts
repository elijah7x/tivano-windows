// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-86 regression: pull-request links keep only the ordinary web-link rows;
// the retired merge handoff has no renderer row or IPC spawn channel.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LinkPopover } from "../src/renderer/components/LinkPopover";
import { REQUEST_CHANNELS } from "../src/shared/ipc";

function renderPopover(url: string): string {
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
        x: 100,
        y: 100,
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
});
