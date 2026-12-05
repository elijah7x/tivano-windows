// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-11-26.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app

import { describe, expect, it } from "vitest";
import {
  HELPER_PANEL_GAP,
  HELPER_PANEL_INSET,
  HELPER_PANEL_SIDE_MARGIN,
  HELPER_POP_TITLE_STEP,
  helperPopDockedLayout,
  helperPopLayout,
  visibleHelperPopPanels,
  type HelperPopCorner,
  type HelperPopPlacement,
} from "../src/shared/helperPopLayout";

const CHROME_TOP = 48;
const COMPOSER_BOTTOM = 124;

const layout = (paneWidth: number, paneHeight: number, runningHeads: number) =>
  helperPopLayout({
    paneWidth,
    paneHeight,
    chromeTop: CHROME_TOP,
    composerBottom: COMPOSER_BOTTOM,
    runningHeads,
  });

const overlaps = (a: HelperPopPlacement, b: HelperPopPlacement): boolean =>
  a.x < b.x + b.width &&
  b.x < a.x + a.width &&
  a.y < b.y + b.height &&
  b.y < a.y + a.height;

const expectInsideSafeArea = (
  p: HelperPopPlacement,
  paneWidth: number,
  paneHeight: number,
) => {
  expect(p.x).toBeGreaterThanOrEqual(HELPER_PANEL_INSET);
  expect(p.y).toBeGreaterThanOrEqual(CHROME_TOP + HELPER_PANEL_INSET);
  expect(p.x + p.width).toBeLessThanOrEqual(paneWidth - HELPER_PANEL_INSET);
  expect(p.y + p.height).toBeLessThanOrEqual(
    paneHeight - COMPOSER_BOTTOM - HELPER_PANEL_INSET,
  );
};

describe("helperPopLayout automatic independent panels", () => {
  it("pops nothing until a second running head exists", () => {
    expect(layout(1300, 720, 0).placements).toHaveLength(0);
    expect(layout(1300, 720, 1).placements).toHaveLength(0);
  });

  for (const runningHeads of [2, 3, 4, 5]) {
    it(`keeps ${runningHeads - 1} pop(s) inside a wide pane without overlaps`, () => {
      const paneWidth = 1300;
      const paneHeight = 720;
      const out = layout(paneWidth, paneHeight, runningHeads);
      expect(out.mode).toBe("wide");
      expect(out.placements).toHaveLength(runningHeads - 1);
      for (const p of out.placements) expectInsideSafeArea(p, paneWidth, paneHeight);
      for (const [i, a] of out.placements.entries()) {
        for (const b of out.placements.slice(i + 1)) {
          expect(overlaps(a, b)).toBe(false);
        }
      }
    });

    it(`gives ${runningHeads - 1} narrow-pane pop(s) distinct reachable positions`, () => {
      const paneWidth = 700;
      const paneHeight = 720;
      const out = layout(paneWidth, paneHeight, runningHeads);
      expect(out.mode).toBe("narrow");
      expect(out.placements).toHaveLength(runningHeads - 1);
      for (const p of out.placements) expectInsideSafeArea(p, paneWidth, paneHeight);
      expect(new Set(out.placements.map((p) => `${p.x}:${p.y}`)).size).toBe(
        out.placements.length,
      );
      for (let i = 1; i < out.placements.length; i += 1) {
        expect(out.placements[i]!.y - out.placements[i - 1]!.y).toBeGreaterThanOrEqual(
          HELPER_POP_TITLE_STEP,
        );
      }
    });
  }

  it("starts below header plus docked team-panel chrome", () => {
    const teamChromeTop = CHROME_TOP + 35;
    const out = helperPopLayout({
      paneWidth: 1300,
      paneHeight: 720,
      chromeTop: teamChromeTop,
      composerBottom: COMPOSER_BOTTOM,
      runningHeads: 3,
    });
    expect(out.placements).toHaveLength(2);
    for (const p of out.placements) {
      expect(p.y).toBeGreaterThanOrEqual(teamChromeTop + HELPER_PANEL_INSET);
    }
  });

  it("reserves only the occupied sides in a wide pane", () => {
    const one = layout(1300, 720, 2);
    const room = one.panelWidth + HELPER_PANEL_GAP + HELPER_PANEL_SIDE_MARGIN;
    expect(one.reserve).toEqual({ left: 0, right: room });

    const two = layout(1300, 720, 3);
    expect(two.reserve).toEqual({ left: room, right: room });
  });

  it("keeps a one-sided cascade beside the composer when only one side fits", () => {
    const out = layout(1100, 720, 3);
    const room = out.panelWidth + HELPER_PANEL_GAP + HELPER_PANEL_SIDE_MARGIN;
    expect(out.mode).toBe("narrow");
    expect(out.sitsBesideComposer).toBe(true);
    expect(out.fitsBothSides).toBe(false);
    expect(out.placements.map((p) => p.corner)).toEqual(["tr", "tr"]);
    expect(new Set(out.placements.map((p) => p.x)).size).toBe(1);
    expect(out.reserve).toEqual({ left: 0, right: room });
  });

  it("does not squeeze the composer below its usable width", () => {
    const out = layout(700, 720, 3);
    expect(out.mode).toBe("narrow");
    expect(out.sitsBesideComposer).toBe(false);
    expect(out.reserve).toEqual({ left: 0, right: 0 });
  });

  it("uses the frozen corner order in a wide pane", () => {
    const out = layout(1300, 720, 5);
    expect(out.placements.map((p) => p.corner)).toEqual(["tr", "tl", "br", "bl"]);
  });

  it("keeps repeated wide-cascade title strips outside the next panel", () => {
    const paneWidth = 1300;
    const paneHeight = 720;
    const out = layout(paneWidth, paneHeight, 8);
    expect(out.mode).toBe("wide");
    expect(out.placements).toHaveLength(7);
    for (const p of out.placements) expectInsideSafeArea(p, paneWidth, paneHeight);
    for (const corner of ["tr", "tl", "br"] as const) {
      const repeats = out.placements.filter((p) => p.corner === corner);
      expect(repeats).toHaveLength(2);
      expect(repeats[1]!.x).toBe(repeats[0]!.x);
      expect(repeats[1]!.y - repeats[0]!.y).toBeGreaterThanOrEqual(
        HELPER_POP_TITLE_STEP,
      );
    }
    for (const side of ["r", "l"] as const) {
      const sequence = out.placements.filter((p) => p.corner.includes(side));
      for (let i = 1; i < sequence.length; i += 1) {
        expect(sequence[i]!.y - sequence[i - 1]!.y).toBeGreaterThanOrEqual(
          HELPER_POP_TITLE_STEP,
        );
      }
    }
  });

  it("re-slots panels dragged onto an occupied wide-mode side", () => {
    const paneWidth = 1300;
    const paneHeight = 720;
    const out = helperPopDockedLayout({
      paneWidth,
      paneHeight,
      chromeTop: CHROME_TOP,
      composerBottom: COMPOSER_BOTTOM,
      panels: [
        { id: "dragged", corner: "tl" },
        { id: "automatic", corner: "tl" },
      ],
    });
    expect(out.mode).toBe("wide");
    expect(out.placements.map((p) => p.id)).toEqual(["dragged", "automatic"]);
    for (const p of out.placements) expectInsideSafeArea(p, paneWidth, paneHeight);
    expect(out.placements[0]!.x).toBe(out.placements[1]!.x);
    expect(Math.abs(out.placements[1]!.y - out.placements[0]!.y)).toBeGreaterThanOrEqual(
      HELPER_POP_TITLE_STEP,
    );
  });

  it("keeps same-side narrow-mode manual panels vertically reachable", () => {
    const paneWidth = 700;
    const paneHeight = 720;
    const out = helperPopDockedLayout({
      paneWidth,
      paneHeight,
      chromeTop: CHROME_TOP,
      composerBottom: COMPOSER_BOTTOM,
      panels: [
        { id: "dragged", corner: "tr" },
        { id: "automatic", corner: "tr" },
      ],
    });
    expect(out.mode).toBe("narrow");
    expect(out.placements).toHaveLength(2);
    for (const p of out.placements) expectInsideSafeArea(p, paneWidth, paneHeight);
    expect(Math.abs(out.placements[1]!.y - out.placements[0]!.y)).toBeGreaterThanOrEqual(
      HELPER_POP_TITLE_STEP,
    );
  });

  it("spreads a maximum team across each wide side without hiding title strips", () => {
    const paneWidth = 1300;
    const paneHeight = 720;
    const corners: HelperPopCorner[] = ["tr", "tl", "br", "bl", "tr", "br", "tl"];
    const out = helperPopDockedLayout({
      paneWidth,
      paneHeight,
      chromeTop: CHROME_TOP,
      composerBottom: COMPOSER_BOTTOM,
      panels: corners.map((corner, index) => ({ id: `h${index}`, corner })),
    });
    expect(out.mode).toBe("wide");
    expect(out.placements).toHaveLength(7);
    for (const p of out.placements) expectInsideSafeArea(p, paneWidth, paneHeight);
    for (const side of ["l", "r"] as const) {
      const sequence = out.placements
        .filter((p) => p.corner.includes(side))
        .sort((a, b) => a.y - b.y);
      for (let i = 1; i < sequence.length; i += 1) {
        expect(sequence[i]!.y - sequence[i - 1]!.y).toBeGreaterThanOrEqual(
          HELPER_POP_TITLE_STEP,
        );
      }
    }
  });

  it("caps a maximum team to reachable wide slots in a short supported window", () => {
    const paneWidth = 1300;
    const paneHeight = 560;
    const out = layout(paneWidth, paneHeight, 8);
    expect(out.mode).toBe("wide");
    expect(out.placements.length).toBeLessThan(7);
    expect(out.placements.length).toBeGreaterThan(0);
    for (const p of out.placements) expectInsideSafeArea(p, paneWidth, paneHeight);
    for (const side of ["l", "r"] as const) {
      const sequence = out.placements
        .filter((p) => p.corner.includes(side))
        .sort((a, b) => a.y - b.y);
      for (let i = 1; i < sequence.length; i += 1) {
        expect(sequence[i]!.y - sequence[i - 1]!.y).toBeGreaterThanOrEqual(
          HELPER_POP_TITLE_STEP,
        );
      }
    }
  });

  it("caps a narrow cascade to reachable slots in a short supported window", () => {
    const paneWidth = 700;
    const paneHeight = 560;
    const out = layout(paneWidth, paneHeight, 8);
    expect(out.mode).toBe("narrow");
    expect(out.placements.length).toBeLessThan(7);
    expect(out.placements.length).toBeGreaterThan(0);
    for (const p of out.placements) expectInsideSafeArea(p, paneWidth, paneHeight);
    for (let i = 1; i < out.placements.length; i += 1) {
      expect(out.placements[i]!.y - out.placements[i - 1]!.y).toBeGreaterThanOrEqual(
        HELPER_POP_TITLE_STEP,
      );
    }
  });

  it("accounts for taller wide panels when capping an oversized team", () => {
    const paneWidth = 1300;
    const paneHeight = 688;
    const out = layout(paneWidth, paneHeight, 13);
    expect(out.mode).toBe("wide");
    expect(out.placements.length).toBeLessThan(12);
    for (const p of out.placements) expectInsideSafeArea(p, paneWidth, paneHeight);
    for (const side of ["l", "r"] as const) {
      const sequence = out.placements
        .filter((p) => p.corner.includes(side))
        .sort((a, b) => a.y - b.y);
      for (let i = 1; i < sequence.length; i += 1) {
        expect(sequence[i]!.y - sequence[i - 1]!.y).toBeGreaterThanOrEqual(
          HELPER_POP_TITLE_STEP,
        );
      }
    }
  });

  it("compacts manually gathered panels before hiding their title strips", () => {
    const paneWidth = 1300;
    const paneHeight = 560;
    const out = helperPopDockedLayout({
      paneWidth,
      paneHeight,
      chromeTop: CHROME_TOP,
      composerBottom: COMPOSER_BOTTOM,
      panels: Array.from({ length: 6 }, (_, index) => ({
        id: `h${index}`,
        corner: "tr" as const,
      })),
    });
    expect(out.mode).toBe("wide");
    expect(out.placements).toHaveLength(6);
    const sequence = [...out.placements].sort((a, b) => a.y - b.y);
    for (const p of sequence) expectInsideSafeArea(p, paneWidth, paneHeight);
    for (let i = 1; i < sequence.length; i += 1) {
      expect(sequence[i]!.y - sequence[i - 1]!.y).toBeGreaterThanOrEqual(
        HELPER_POP_TITLE_STEP,
      );
    }
  });

  it("divides same-side manual room before letting panels overlap", () => {
    const out = helperPopDockedLayout({
      paneWidth: 1300,
      paneHeight: 720,
      chromeTop: CHROME_TOP,
      composerBottom: COMPOSER_BOTTOM,
      panels: [
        { id: "bottom", corner: "br" },
        { id: "top", corner: "br" },
      ],
    });
    const bottom = out.placements.find((p) => p.id === "bottom")!;
    const top = out.placements.find((p) => p.id === "top")!;
    expect(bottom.y).toBeGreaterThan(top.y);
    expect(overlaps(bottom, top)).toBe(false);
    expect(top.y + top.height + HELPER_PANEL_GAP).toBeLessThanOrEqual(bottom.y + 0.5);
  });

  it("paints a lower overlapped panel above the upper panel", () => {
    const out = helperPopDockedLayout({
      paneWidth: 1300,
      paneHeight: 280,
      chromeTop: CHROME_TOP,
      composerBottom: COMPOSER_BOTTOM,
      panels: [
        { id: "bottom", corner: "br" },
        { id: "top", corner: "br" },
      ],
    });
    const bottom = out.placements.find((p) => p.id === "bottom")!;
    const top = out.placements.find((p) => p.id === "top")!;
    expect(bottom.y).toBeGreaterThan(top.y);
    expect(overlaps(bottom, top)).toBe(true);
    expect(bottom.zIndex).toBeGreaterThan(top.zIndex);
  });
});

describe("visibleHelperPopPanels vertical resize survival", () => {
  it("keeps a manually docked pop when resize removes its automatic slot", () => {
    // Tall pane: both pops own automatic slots.
    const tall = layout(1300, 720, 3);
    expect(tall.placements).toHaveLength(2);
    // Vertically shrunk pane: the automatic capacity budget is empty.
    const short = layout(1300, 340, 3);
    expect(short.placements).toHaveLength(0);
    const visible = visibleHelperPopPanels({
      headIds: ["h1", "h2"],
      automaticPlacements: short.placements,
      heldIds: new Set<string>(),
      manualCorners: { h2: "br" },
      manualSides: {},
      panelWidth: short.panelWidth,
      mode: short.mode,
    });
    // The untouched automatic pop stays in the team panel while the docked
    // one survives for the coordinated layout to compact.
    expect(visible.map((p) => p.id)).toEqual(["h2"]);
    const docked = helperPopDockedLayout({
      paneWidth: 1300,
      paneHeight: 340,
      chromeTop: CHROME_TOP,
      composerBottom: COMPOSER_BOTTOM,
      panels: visible.map((p) => ({ id: p.id, corner: "br" as const })),
    });
    expect(docked.placements).toHaveLength(1);
    expectInsideSafeArea(docked.placements[0]!, 1300, 340);
  });

  it("derives a slotless docked pop's side from its manual corner", () => {
    const visible = visibleHelperPopPanels({
      headIds: ["h1"],
      automaticPlacements: [undefined],
      heldIds: new Set<string>(),
      manualCorners: { h1: "bl" },
      manualSides: {},
      panelWidth: 400,
      mode: "wide",
    });
    expect(visible).toHaveLength(1);
    expect(visible[0]!.side).toBe("left");
    expect(visible[0]!.placement.corner).toBe("bl");
  });

  it("still drops slotless automatic pops and held panels", () => {
    const visible = visibleHelperPopPanels({
      headIds: ["h1", "h2", "h3"],
      automaticPlacements: [undefined, undefined, undefined],
      heldIds: new Set(["h3"]),
      manualCorners: { h2: "tr", h3: "tr" },
      manualSides: {},
      panelWidth: 400,
      mode: "narrow",
    });
    expect(visible.map((p) => p.id)).toEqual(["h2"]);
  });

  it("keeps the automatic slot side when the pop was never docked", () => {
    const tall = layout(1300, 720, 3);
    const visible = visibleHelperPopPanels({
      headIds: ["h1", "h2"],
      automaticPlacements: tall.placements,
      heldIds: new Set<string>(),
      manualCorners: {},
      manualSides: {},
      panelWidth: tall.panelWidth,
      mode: tall.mode,
    });
    expect(visible).toHaveLength(2);
    expect(visible[0]!.side).toBe("right");
    expect(visible[1]!.side).toBe("left");
    expect(visible[0]!.placement).toBe(tall.placements[0]);
  });
});
