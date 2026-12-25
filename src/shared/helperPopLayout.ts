// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-11-26.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app

export type HelperPopCorner = "tl" | "tr" | "bl" | "br";

export type HelperPopPlacement = {
  x: number;
  y: number;
  width: number;
  height: number;
  corner: HelperPopCorner;
  cascadeIndex: number;
  zIndex: number;
  mode: "wide" | "narrow";
};

export type HelperPopLayoutInput = {
  paneWidth: number;
  paneHeight: number;
  /** Height of the chat chrome above the timeline. */
  chromeTop?: number | undefined;
  /** Height of the composer area below the timeline. */
  composerBottom?: number | undefined;
  /** Running heads in the team; the first keeps the team panel. */
  runningHeads: number;
  preferredSize?: { width: number; height: number } | undefined;
};

export type HelperPopDockedPanel = {
  id: string;
  corner: HelperPopCorner;
};

export type HelperPopDockedLayoutInput = Omit<
  HelperPopLayoutInput,
  "runningHeads"
> & {
  /** Visible floating panels in stable head order, after manual corner and
   *  narrow-side overrides have been applied by the caller. */
  panels: ReadonlyArray<HelperPopDockedPanel>;
};

export type HelperPopDockedPlacement = HelperPopPlacement & {
  id: string;
};

export const HELPER_PANEL_WIDTH = 400;
export const HELPER_PANEL_MIN_WIDTH = 300;
export const HELPER_PANEL_MIN_HEIGHT = 220;
export const HELPER_PANEL_DEFAULT_HEIGHT_FLOOR = 440;
export const HELPER_PANEL_DEFAULT_HEIGHT_CEILING = 600;
export const HELPER_PANEL_DEFAULT_HEIGHT_FRACTION = 0.6;
export const HELPER_PANEL_GAP = 12;

/** v3.5.12 SubagentPanelLayout.defaultHeight(forPaneHeight:): detailed
 *  sub-agent panels default to 60% of pane height clamped to 440..600 so
 *  the opening brief stays clear of the floating strip. */
export function defaultDetailedPanelHeight(paneHeight: number): number {
  return Math.min(
    HELPER_PANEL_DEFAULT_HEIGHT_CEILING,
    Math.max(HELPER_PANEL_DEFAULT_HEIGHT_FLOOR, paneHeight * HELPER_PANEL_DEFAULT_HEIGHT_FRACTION),
  );
}
export const HELPER_PANEL_SIDE_MARGIN = 20;
export const HELPER_PANEL_INSET = 8;
/** The narrowest chat column worth typing in; below it a panel sits
 *  above the composer instead of taking horizontal room (frozen
 *  SubagentPanelLayout.minComposerWidth). */
export const HELPER_PANEL_MIN_COMPOSER_WIDTH = 360;
/** Vertical offset that keeps a covered panel's title strip and close
 *  button outside the next panel in a narrow cascade.
 *  Matches the measured 52px helper-head strip with slack. */
export const HELPER_POP_TITLE_STEP = 56;

const clamp = (n: number, lo: number, hi: number): number =>
  Math.min(Math.max(n, lo), Math.max(lo, hi));

function withVerticalPopPaintOrder<T extends HelperPopPlacement>(placements: T[]): T[] {
  const order = placements.map((placement, index) => ({ placement, index }));
  order.sort((a, b) => a.placement.y - b.placement.y || a.index - b.index);
  const out = placements.slice();
  order.forEach((entry, rank) => {
    out[entry.index] = { ...entry.placement, zIndex: 5 + rank };
  });
  return out;
}

/** Number of panels that can share one vertical side column while every
 *  title strip remains outside the next panel. A side with too little room
 *  for even one minimum-height panel has no automatic pop slots. */
const verticalPopSlots = (usableHeight: number): number => {
  if (usableHeight < HELPER_PANEL_MIN_HEIGHT) return 0;
  return Math.max(
    1,
    Math.floor((usableHeight - HELPER_PANEL_MIN_HEIGHT) / HELPER_POP_TITLE_STEP) + 1,
  );
};

/** The one panel-sizing rule shared by the floating helper and the
 *  automatic-pop layout (frozen SubagentPanelLayout.panelSize). */
export function helperPanelSizeForPane(
  paneWidth: number,
  paneHeight: number,
  preferredSize?: { width: number; height: number } | undefined,
): { width: number; height: number } {
  const width = Math.min(
    Math.max(preferredSize?.width ?? HELPER_PANEL_WIDTH, HELPER_PANEL_MIN_WIDTH),
    Math.max(HELPER_PANEL_MIN_WIDTH, paneWidth - 2 * HELPER_PANEL_SIDE_MARGIN),
  );
  const idealH =
    preferredSize?.height ?? defaultDetailedPanelHeight(paneHeight);
  const height = Math.min(
    Math.max(idealH, HELPER_PANEL_MIN_HEIGHT),
    Math.max(HELPER_PANEL_MIN_HEIGHT, paneHeight - 2 * HELPER_PANEL_INSET),
  );
  return { width, height };
}

/** Horizontal reserve for a set of visible pop placements. Windows keeps
 *  automatic pops on the pane's edge rather than recomputing them from
 *  the centred composer column, so the reserve includes that edge margin
 *  as well as the frozen panel+gap room. */
export function helperPopReserve(
  placements: ReadonlyArray<Pick<HelperPopPlacement, "corner">>,
  panelWidth: number,
  sitsBesideComposer: boolean,
): { left: number; right: number } {
  const sideRoom = sitsBesideComposer
    ? panelWidth + HELPER_PANEL_GAP + HELPER_PANEL_SIDE_MARGIN
    : 0;
  const hasLeft = placements.some((p) => p.corner === "tl" || p.corner === "bl");
  const hasRight = placements.some((p) => p.corner === "tr" || p.corner === "br");
  return {
    left: hasLeft ? sideRoom : 0,
    right: hasRight ? sideRoom : 0,
  };
}

/** Visible floating-pop set. Automatic pops beyond the vertical capacity
 *  budget stay available in the team panel, but a panel the user docked by
 *  hand belongs to them rather than to that budget: it survives a vertical
 *  resize that removes its automatic slot so the coordinated docked layout
 *  can compact it instead of letting it vanish. The synthesized fallback
 *  placement only carries the docked corner forward; rendering always
 *  prefers the coordinated placement for such a panel. */
export function visibleHelperPopPanels(input: {
  /** Running head ids after the first, in stable spawn order. */
  headIds: ReadonlyArray<string>;
  /** Automatic slots from helperPopLayout, indexed like headIds. */
  automaticPlacements: ReadonlyArray<HelperPopPlacement | undefined>;
  heldIds: ReadonlySet<string>;
  manualCorners: Readonly<Record<string, HelperPopCorner | undefined>>;
  manualSides: Readonly<Record<string, "left" | "right" | undefined>>;
  panelWidth: number;
  mode: "wide" | "narrow";
}): Array<{ id: string; placement: HelperPopPlacement; side: "left" | "right" }> {
  const out: Array<{ id: string; placement: HelperPopPlacement; side: "left" | "right" }> = [];
  input.headIds.forEach((id, i) => {
    const placement = input.automaticPlacements[i];
    const manualCorner = input.manualCorners[id];
    if (input.heldIds.has(id) || (!placement && !manualCorner)) return;
    const corner = manualCorner ?? placement?.corner ?? "tr";
    const side = corner === "tl" || corner === "bl" ? "left" : "right";
    out.push({
      id,
      placement: placement ?? {
        x: 0,
        y: 0,
        width: input.panelWidth,
        height: HELPER_PANEL_MIN_HEIGHT,
        corner,
        cascadeIndex: i,
        zIndex: 5,
        mode: input.mode,
      },
      side: manualCorner ? side : input.manualSides[id] ?? side,
    });
  });
  return out;
}

/** Pure automatic-pop placement. Coordinates are relative to the whole
 *  chat pane, with the header and composer heights excluded up front.
 *  Wide panes use both side columns and divide vertical room instead of
 *  letting top and bottom panels collide; narrow panes use one cascade
 *  whose title-strip step keeps every panel's close button reachable.
 *  This bounded safe-area/cascade rule intentionally replaces the frozen
 *  kept-corner/natural-capacity fill order rather than reproducing it. */
export function helperPopLayout(input: HelperPopLayoutInput): {
  placements: HelperPopPlacement[];
  mode: "wide" | "narrow";
  safe: { x: number; y: number; width: number; height: number };
  /** Horizontal room the timeline and composer leave for docked pops
   *  while one can still sit beside a usable composer (frozen
   *  PanelReserve/composerReserve). */
  reserve: { left: number; right: number };
  panelWidth: number;
  sitsBesideComposer: boolean;
  fitsBothSides: boolean;
} {
  const chromeTop = Math.max(0, input.chromeTop ?? 0);
  const composerBottom = Math.max(0, input.composerBottom ?? 0);
  const paneWidth = Math.max(0, input.paneWidth);
  const paneHeight = Math.max(0, input.paneHeight);
  const safe = {
    x: 0,
    y: chromeTop,
    width: paneWidth,
    height: Math.max(0, paneHeight - chromeTop - composerBottom),
  };
  const popCount = Math.max(0, Math.floor(input.runningHeads) - 1);
  const base = helperPanelSizeForPane(safe.width, safe.height, input.preferredSize);
  const sitsBesideComposer =
    safe.width - 2 * HELPER_PANEL_SIDE_MARGIN - base.width - HELPER_PANEL_GAP >=
    HELPER_PANEL_MIN_COMPOSER_WIDTH;
  const fitsBothSides =
    safe.width - 2 * HELPER_PANEL_SIDE_MARGIN - 2 * (base.width + HELPER_PANEL_GAP) >=
    HELPER_PANEL_MIN_COMPOSER_WIDTH;
  const wide = fitsBothSides;
  const finish = (
    placements: HelperPopPlacement[],
    mode: "wide" | "narrow",
  ) => {
    return {
      placements: withVerticalPopPaintOrder(placements),
      mode,
      safe,
      reserve: helperPopReserve(placements, base.width, sitsBesideComposer),
      panelWidth: base.width,
      sitsBesideComposer,
      fitsBothSides,
    };
  };
  const placements: HelperPopPlacement[] = [];
  if (popCount === 0 || safe.width <= 0 || safe.height <= 0) {
    return finish(placements, wide ? "wide" : "narrow");
  }

  if (wide) {
    const usableHeight = Math.max(0, safe.height - 2 * HELPER_PANEL_INSET);
    const heightFor = (count: number): number => {
      const rows = Math.max(1, Math.ceil(Math.min(count, 4) / 2));
      const sharedHeight = (usableHeight - (rows - 1) * HELPER_PANEL_GAP) / rows;
      return Math.max(
        HELPER_PANEL_MIN_HEIGHT,
        Math.min(base.height, sharedHeight),
      );
    };
    // Capacity is exact rather than a fixed maximum: taller panels leave less
    // cascade travel, so count down until the widest side's top-to-top spacing
    // keeps every title strip outside the next panel.
    let visiblePopCount = 0;
    let height = HELPER_PANEL_MIN_HEIGHT;
    if (usableHeight >= HELPER_PANEL_MIN_HEIGHT) {
      for (let candidate = popCount; candidate >= 1; candidate -= 1) {
        const candidateHeight = heightFor(candidate);
        const sideCount = Math.ceil(candidate / 2);
        const travel = usableHeight - candidateHeight;
        const titleStep = sideCount > 1 ? travel / (sideCount - 1) : Number.POSITIVE_INFINITY;
        if (titleStep >= HELPER_POP_TITLE_STEP) {
          visiblePopCount = candidate;
          height = candidateHeight;
          break;
        }
      }
    }
    const corners: HelperPopCorner[] = ["tr", "tl", "br", "bl"];
    const rightCount = Math.ceil(visiblePopCount / 2);
    const leftCount = Math.floor(visiblePopCount / 2);
    const cascadeTop = HELPER_PANEL_INSET;
    const cascadeBottom = Math.max(
      cascadeTop,
      safe.height - HELPER_PANEL_INSET - height,
    );
    const cascadeY = (sideIndex: number, sideCount: number): number => {
      if (sideCount <= 1) return cascadeTop;
      return cascadeTop + ((cascadeBottom - cascadeTop) / (sideCount - 1)) * sideIndex;
    };
    for (let i = 0; i < visiblePopCount; i += 1) {
      const corner = corners[i % corners.length]!;
      const round = Math.floor(i / corners.length);
      const left = corner === "tl" || corner === "bl";
      // Wide panes reserve the whole side column. Panels on each side
      // cascade downward in creation order, using the available height
      // instead of stepping inward over the conversation. Because every
      // later panel starts below the previous title strip when space
      // permits, overlapping cascade bodies never cover a close button.
      const x = left
        ? HELPER_PANEL_SIDE_MARGIN
        : safe.width - HELPER_PANEL_SIDE_MARGIN - base.width;
      const sideIndex = Math.floor(i / 2);
      const y = cascadeY(sideIndex, left ? leftCount : rightCount);
      placements.push({
        x: safe.x + clamp(x, HELPER_PANEL_INSET, safe.width - base.width - HELPER_PANEL_INSET),
        y: safe.y + clamp(y, HELPER_PANEL_INSET, safe.height - height - HELPER_PANEL_INSET),
        width: base.width,
        height,
        corner,
        cascadeIndex: round,
        zIndex: 5,
        mode: "wide",
      });
    }
    return finish(placements, "wide");
  }

  const usableHeight = Math.max(0, safe.height - 2 * HELPER_PANEL_INSET);
  const visiblePopCount = Math.min(popCount, verticalPopSlots(usableHeight));
  const cascadeFitHeight =
    usableHeight - (visiblePopCount - 1) * HELPER_POP_TITLE_STEP;
  const maxHeight = Math.max(HELPER_PANEL_MIN_HEIGHT, usableHeight);
  const height = clamp(
    Math.min(base.height, cascadeFitHeight),
    Math.min(HELPER_PANEL_MIN_HEIGHT, maxHeight),
    maxHeight,
  );
  const spareY = Math.max(0, usableHeight - height);
  const stepY =
    visiblePopCount > 1 ? Math.min(HELPER_POP_TITLE_STEP, spareY / (visiblePopCount - 1)) : 0;
  const xMax = safe.width - HELPER_PANEL_SIDE_MARGIN - base.width;
  const xMin = HELPER_PANEL_SIDE_MARGIN;
  const spareX = Math.max(0, xMax - xMin);
  // When one side fits beside the composer, keep the cascade inside that
  // reserved column. Only an overlaying too-narrow pane uses horizontal
  // separation as a last resort for reachability.
  const stepX =
    sitsBesideComposer || visiblePopCount <= 1
      ? 0
      : Math.min(28, spareX / (visiblePopCount - 1));
  for (let i = 0; i < visiblePopCount; i += 1) {
    placements.push({
      x: safe.x + clamp(xMax - stepX * i, xMin, xMax),
      y: safe.y + clamp(HELPER_PANEL_INSET + stepY * i, HELPER_PANEL_INSET, safe.height - height - HELPER_PANEL_INSET),
      width: base.width,
      height,
      corner: "tr",
      cascadeIndex: i,
      zIndex: 5,
      mode: "narrow",
    });
  }
  return finish(placements, "narrow");
}

/** Coordinated placement for visible floating panels after any one of them
 *  has been manually docked. Automatic placement can leave two panels in the
 *  same corner once a drag changes that corner; this re-slots every panel on
 *  a side across the safe vertical column so no panel can paint exactly over
 *  another panel's title strip and controls. Top-corner panels take slots
 *  counting down from the chrome side and bottom-corner panels take slots
 *  counting up from the composer side, in stable head order. */
export function helperPopDockedLayout(input: HelperPopDockedLayoutInput): {
  placements: HelperPopDockedPlacement[];
  mode: "wide" | "narrow";
  safe: { x: number; y: number; width: number; height: number };
  reserve: { left: number; right: number };
  panelWidth: number;
  sitsBesideComposer: boolean;
  fitsBothSides: boolean;
} {
  const chromeTop = Math.max(0, input.chromeTop ?? 0);
  const composerBottom = Math.max(0, input.composerBottom ?? 0);
  const paneWidth = Math.max(0, input.paneWidth);
  const paneHeight = Math.max(0, input.paneHeight);
  const safe = {
    x: 0,
    y: chromeTop,
    width: paneWidth,
    height: Math.max(0, paneHeight - chromeTop - composerBottom),
  };
  const base = helperPanelSizeForPane(safe.width, safe.height, input.preferredSize);
  const sitsBesideComposer =
    safe.width - 2 * HELPER_PANEL_SIDE_MARGIN - base.width - HELPER_PANEL_GAP >=
    HELPER_PANEL_MIN_COMPOSER_WIDTH;
  const fitsBothSides =
    safe.width - 2 * HELPER_PANEL_SIDE_MARGIN - 2 * (base.width + HELPER_PANEL_GAP) >=
    HELPER_PANEL_MIN_COMPOSER_WIDTH;
  const wide = fitsBothSides;
  const entries = input.panels.map((panel, index) => ({ ...panel, index }));
  const sideOf = (corner: HelperPopCorner): "left" | "right" =>
    corner === "tl" || corner === "bl" ? "left" : "right";
  const isTop = (corner: HelperPopCorner): boolean => corner === "tl" || corner === "tr";
  const leftCount = entries.filter((entry) => sideOf(entry.corner) === "left").length;
  const rightCount = entries.length - leftCount;
  const maxSideCount = Math.max(1, leftCount, rightCount);
  const usableHeight = Math.max(0, safe.height - 2 * HELPER_PANEL_INSET);
  const sharedHeight =
    (usableHeight - (maxSideCount - 1) * HELPER_PANEL_GAP) / maxSideCount;
  // Manual gathering cannot be solved by dropping a pop the user is looking
  // at. Compact these panels down to one title-strip height before letting
  // their controls disappear under the next panel; automatic pops use the
  // slotted capacity above instead of becoming this small by themselves.
  const maxHeight = Math.max(1, usableHeight);
  const compactMinHeight = Math.min(HELPER_POP_TITLE_STEP, maxHeight);
  const height = clamp(
    Math.min(base.height, sharedHeight),
    compactMinHeight,
    maxHeight,
  );
  const minY = safe.y + HELPER_PANEL_INSET;
  const maxY = safe.y + safe.height - HELPER_PANEL_INSET - height;
  const placementsByIndex: Array<HelperPopDockedPlacement | undefined> = new Array(
    entries.length,
  );

  for (const side of ["left", "right"] as const) {
    const sideEntries = entries.filter((entry) => sideOf(entry.corner) === side);
    const count = sideEntries.length;
    if (count === 0) continue;
    const slotByIndex = new Map<number, number>();
    sideEntries
      .filter((entry) => isTop(entry.corner))
      .forEach((entry, position) => slotByIndex.set(entry.index, position));
    sideEntries
      .filter((entry) => !isTop(entry.corner))
      .forEach((entry, position) =>
        slotByIndex.set(entry.index, count - 1 - position),
      );
    const stepY = count > 1 ? Math.max(0, (maxY - minY) / (count - 1)) : 0;
    const x = side === "left"
      ? HELPER_PANEL_SIDE_MARGIN
      : safe.width - HELPER_PANEL_SIDE_MARGIN - base.width;
    for (const entry of sideEntries) {
      const slot = slotByIndex.get(entry.index) ?? 0;
      const preferredY = count === 1
        ? (isTop(entry.corner) ? minY : maxY)
        : minY + slot * stepY;
      placementsByIndex[entry.index] = {
        id: entry.id,
        x: safe.x + clamp(x, HELPER_PANEL_INSET, safe.width - base.width - HELPER_PANEL_INSET),
        y: clamp(preferredY, minY, maxY),
        width: base.width,
        height,
        corner: entry.corner,
        cascadeIndex: slot,
        zIndex: 5,
        mode: wide ? "wide" : "narrow",
      };
    }
  }

  const placements = placementsByIndex.filter(
    (placement): placement is HelperPopDockedPlacement => placement !== undefined,
  );
  return {
    placements: withVerticalPopPaintOrder(placements),
    mode: wide ? "wide" : "narrow",
    safe,
    reserve: helperPopReserve(placements, base.width, sitsBesideComposer),
    panelWidth: base.width,
    sitsBesideComposer,
    fitsBothSides,
  };
}
