// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-14.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Quick Chat handoff focus policy, pinned so a failed download notice is not
// hidden by the programmatic main-window focus.

import { describe, expect, it } from "vitest";
import { presentMainWindowForQuickHandoff } from "../src/main/mainWindowFocus";

function makeMainWindow(minimized: boolean) {
  const calls: string[] = [];
  return {
    calls,
    isDestroyed: () => false,
    isMinimized: () => minimized,
    restore: () => {
      calls.push("restore");
      minimized = false;
    },
    show: () => calls.push("show"),
    showInactive: () => calls.push("showInactive"),
    moveTop: () => calls.push("moveTop"),
    focus: () => calls.push("focus"),
  };
}

function makeQuickWindow(visible: boolean) {
  const calls: string[] = [];
  return {
    calls,
    isDestroyed: () => false,
    isVisible: () => visible,
    focus: () => calls.push("focus"),
  };
}

describe("presentMainWindowForQuickHandoff", () => {
  it("shows and focuses the main window for an ordinary handoff", () => {
    const main = makeMainWindow(true);
    const quick = makeQuickWindow(true);
    presentMainWindowForQuickHandoff(main, quick, false);
    expect(main.calls).toEqual(["restore", "show", "focus"]);
    expect(quick.calls).toEqual([]);
  });

  it("shows the main window inactive when a failed download keeps Quick Chat open", () => {
    const main = makeMainWindow(true);
    const quick = makeQuickWindow(true);
    presentMainWindowForQuickHandoff(main, quick, true);
    expect(main.calls).toEqual(["showInactive", "moveTop"]);
    expect(quick.calls).toEqual(["focus"]);
  });

  it("uses the ordinary focused handoff when the quick panel is already hidden", () => {
    const main = makeMainWindow(false);
    const quick = makeQuickWindow(false);
    presentMainWindowForQuickHandoff(main, quick, true);
    expect(main.calls).toEqual(["show", "focus"]);
    expect(quick.calls).toEqual([]);
  });
});
