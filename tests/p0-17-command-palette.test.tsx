// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-18.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-17 command palette parity: frozen surface metrics, action rows with
// icons and Windows shortcut labels, project rows, and empty-query ordering.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { defaultSettings } from "../src/main/store";
import { CommandPalette } from "../src/renderer/components/CommandPalette";
import type { ChatThread, Project, Snapshot } from "../src/shared/types";

function thread(id: string, title: string, projectId: string | null, updatedAt: number): ChatThread {
  return { id, projectId, title, createdAt: updatedAt, updatedAt, messages: [], turn: null, sessionGrants: [] };
}

function snapshot(): Snapshot {
  const project: Project = { id: "p1", name: "Alpha", createdAt: 1, expanded: true, directory: "C:\\alpha" };
  return {
    projects: [project],
    threads: [
      thread("t1", "First chat", "p1", 30),
      thread("t2", "Second chat", null, 20),
      { ...thread("t3", "Archived chat", "p1", 10), isArchived: true },
    ],
    selectedThreadId: "t1",
    settings: defaultSettings(),
    info: {
      appVersion: "test", baselineTag: "v3.4.0", baselineCommit: "test", dataRoot: "test",
      providerId: "mock", providerLabel: "Mock", mock: true, mode: "mock",
      realCli: { status: "not-configured" }, home: "test-home", worktreesDir: "test-worktrees",
    },
    rev: 0,
    tokenActivity: {},
  };
}

function renderPalette() {
  const globals = globalThis as { window?: unknown };
  const oldWindow = globals.window;
  globals.window = { tivano: { platform: "win32" } };
  try {
    return renderToStaticMarkup(createElement(CommandPalette, {
      snapshot: snapshot(),
      selectedThreadId: "t1",
      onClose: () => {},
      onToggleDock: () => {},
      onToggleChanges: () => {},
      onArchiveThread: () => {},
      onOpenSettings: () => {},
    }));
  } finally {
    if (oldWindow === undefined) delete globals.window;
    else globals.window = oldWindow;
  }
}

describe("P0-17 command palette", () => {
  it("renders recent chats before the frozen action family with icons and Windows chords", () => {
    const html = renderPalette();
    expect(html.indexOf("First chat")).toBeLessThan(html.indexOf("New thread"));
    expect(html).toContain("New thread in worktree");
    expect(html).toContain("Add project");
    expect(html).toContain("Toggle terminal");
    expect(html).toContain("Toggle changes");
    expect(html).toContain("Archive thread");
    expect(html).toContain("Settings");
    for (const chord of ["Ctrl+N", "Ctrl+Shift+N", "Ctrl+O", "Ctrl+J", "Ctrl+D", "Ctrl+Shift+Delete", "Ctrl+,"]) {
      expect(html).toContain(chord);
    }
    expect(html).toContain("<svg");
    expect(html).toContain("Search threads, projects and actions");
  });

  it("pins the frozen 600/24/72 surface, veil, row metrics and 16 percent accent selection", () => {
    const css = readFileSync(join(process.cwd(), "src", "renderer", "styles.css"), "utf8");
    expect(css).toMatch(/\.palette\s*\{[^}]*width:\s*600px[^}]*border-radius:\s*24px/s);
    expect(css).toMatch(/\.palette-backdrop\s*\{[^}]*padding-top:\s*72px/s);
    expect(css).toContain("background: rgba(0, 0, 0, 0.24);");
    expect(css).toContain("background: rgba(0, 0, 0, 0.08);");
    expect(css).toMatch(/\.palette-row\s*\{[^}]*padding:\s*8px 12px[^}]*border-radius:\s*12px/s);
    expect(css).toMatch(/\.palette-row\.sel\s*\{[^}]*var\(--accent\) 16%/s);
  });
});
