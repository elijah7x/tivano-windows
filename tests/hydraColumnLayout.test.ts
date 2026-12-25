// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-18.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Source: Tivano/App/Views/Chat/SubagentPanel.swift and
// Tivano/App/Views/Chat/ChatView.swift (Tivano for macOS v3.4.0).

import { describe, expect, it } from "vitest";
import {
  hydraColumnLayout,
  hydraRightColumnIndex,
  hydraRightColumnOrigin,
  orderHydraColumn,
  reorderHydraColumn,
} from "../src/shared/hydraColumnLayout";

const input = {
  paneWidth: 1200,
  paneHeight: 900,
  chromeTop: 40,
  composerAreaHeight: 100,
};

describe("v3.4.0 floating panel column geometry", () => {
  it("fits the frozen compact card and reserves its trailing column beside the composer", () => {
    const layout = hydraColumnLayout({ ...input, compact: true, stackDepth: 1 });
    expect(layout.panelWidth).toBe(400);
    expect(layout.panelHeight).toBe(280);
    expect(layout.sitsBesideComposer).toBe(true);
    expect(layout.composerReserve).toBe(412);
    expect(layout.maxColumnPanels).toBe(2);
  });

  it("uses the compact unit for vertical capacity and the live-step minimum otherwise", () => {
    const compact = hydraColumnLayout({ ...input, compact: true, stackDepth: 1 });
    const live = hydraColumnLayout({ ...input, compact: false, stackDepth: 1 });
    expect(compact.maxColumnPanels).toBe(2);
    expect(live.maxColumnPanels).toBe(3);
    expect(live.panelHeight).toBe(540);
  });

  it("shares vertical room across the actual stack depth", () => {
    const layout = hydraColumnLayout({ ...input, compact: true, stackDepth: 3 });
    expect(layout.panelHeight).toBe(274);
  });

  it("docks the bottom card beside the centered composer and stacks upward", () => {
    const layout = hydraColumnLayout({ ...input, compact: true, stackDepth: 2 });
    const bottom = hydraRightColumnOrigin({
      ...input,
      layout,
      indexFromBottom: 0,
      trailingReserve: layout.composerReserve,
    });
    const upper = hydraRightColumnOrigin({
      ...input,
      layout,
      indexFromBottom: 1,
      trailingReserve: layout.composerReserve,
    });
    expect(bottom).toEqual({ x: 780, y: 606 });
    expect(upper).toEqual({ x: 780, y: 314 });
  });

  it("moves into the trailing corner above the composer when the pane is narrow", () => {
    const narrowInput = { ...input, paneWidth: 700 };
    const layout = hydraColumnLayout({ ...narrowInput, compact: true, stackDepth: 1 });
    expect(layout.sitsBesideComposer).toBe(false);
    expect(layout.composerReserve).toBe(0);
    expect(
      hydraRightColumnOrigin({
        ...narrowInput,
        layout,
        indexFromBottom: 0,
      }),
    ).toEqual({ x: 280, y: 508 });
  });

  it("rounds a dragged origin to the nearest bottom-up column index", () => {
    const layout = hydraColumnLayout({ ...input, compact: true, stackDepth: 2 });
    expect(
      hydraRightColumnIndex({
        layout,
        paneHeight: input.paneHeight,
        composerAreaHeight: input.composerAreaHeight,
        originY: 606,
        count: 2,
      }),
    ).toBe(0);
    expect(
      hydraRightColumnIndex({
        layout,
        paneHeight: input.paneHeight,
        composerAreaHeight: input.composerAreaHeight,
        originY: 314,
        count: 2,
      }),
    ).toBe(1);
  });

  it("keeps the team panel at the bottom until explicit stack order reorders it", () => {
    const fallback = orderHydraColumn(["hydra", "popped:a", "popped:b"], []);
    expect(fallback).toEqual(["hydra", "popped:a", "popped:b"]);
    const reordered = reorderHydraColumn(fallback, "hydra", 2);
    expect(reordered).toEqual(["popped:a", "popped:b", "hydra"]);
    expect(orderHydraColumn(["hydra", "popped:a", "popped:b"], reordered)).toEqual(reordered);
  });
});
