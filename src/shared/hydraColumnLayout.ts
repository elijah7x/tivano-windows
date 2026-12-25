// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-18.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Source: Tivano/App/Views/Chat/SubagentPanel.swift and
// Tivano/App/Views/Chat/ChatView.swift (Tivano for macOS v3.4.0).
// Pure geometry for the v3.4.0 single trailing-side floating-panel column:
// width/height fitting, composer reserve, bottom-up right-column origins,
// vertical reorder index, and the frozen panel-stack ordering rule.

import {
  defaultDetailedPanelHeight,
  HELPER_PANEL_GAP,
  HELPER_PANEL_MIN_COMPOSER_WIDTH,
  HELPER_PANEL_MIN_HEIGHT,
  HELPER_PANEL_MIN_WIDTH,
  HELPER_PANEL_SIDE_MARGIN,
  HELPER_PANEL_WIDTH,
} from "./helperPopLayout";

export const HYDRA_PANEL_BOTTOM_MARGIN = 14;
export const HYDRA_PANEL_COMPOSER_MAX_WIDTH = 820;
export const HYDRA_PANEL_COMPACT_HEIGHT = 280;

export type HydraColumnPanelId =
  | { kind: "hydra" }
  | { kind: "subagent" }
  | { kind: "popped"; id: string };

export type HydraColumnPanelKey = "hydra" | "subagent" | `popped:${string}`;

export function hydraColumnPanelKey(id: HydraColumnPanelId): HydraColumnPanelKey {
  return id.kind === "popped" ? `popped:${id.id}` : id.kind;
}

export function hydraColumnPanelIdFromKey(key: HydraColumnPanelKey): HydraColumnPanelId {
  if (key === "hydra") return { kind: "hydra" };
  if (key === "subagent") return { kind: "subagent" };
  return { kind: "popped", id: key.slice("popped:".length) };
}

export type HydraColumnLayoutInput = {
  paneWidth: number;
  paneHeight: number;
  /** Measured chrome height above the conversation surface. */
  chromeTop: number;
  /** The whole composer area, including its own bottom inset. */
  composerAreaHeight: number;
  /** settings.panelSize (the port's helperPanelSize), if the user resized one. */
  preferredSize?: { width: number; height: number } | undefined;
  /** Progress-bar mode uses the frozen compact ideal height and capacity unit. */
  compact: boolean;
  /** Panels sharing the column. */
  stackDepth: number;
};

export type HydraColumnLayout = {
  panelWidth: number;
  panelHeight: number;
  panelSize: { width: number; height: number };
  sitsBesideComposer: boolean;
  composerReserve: number;
  verticalRoom: number;
  maxColumnPanels: number;
};

const clamp = (n: number, lo: number, hi: number): number =>
  Math.min(Math.max(n, lo), Math.max(lo, hi));

/** Frozen SubagentPanelLayout. Width and height are deliberately independent:
 *  the compact progress card ignores the dragged height but never the dragged
 *  width, while live-step panels honor both. */
export function hydraColumnLayout(input: HydraColumnLayoutInput): HydraColumnLayout {
  const paneWidth = Math.max(0, input.paneWidth);
  const paneHeight = Math.max(0, input.paneHeight);
  const chromeTop = Math.max(0, input.chromeTop);
  const composerAreaHeight = Math.max(0, input.composerAreaHeight);
  const panelWidth = Math.min(
    Math.max(input.preferredSize?.width ?? HELPER_PANEL_WIDTH, HELPER_PANEL_MIN_WIDTH),
    Math.max(HELPER_PANEL_MIN_WIDTH, paneWidth - 2 * HELPER_PANEL_SIDE_MARGIN),
  );
  const sitsBesideComposer =
    paneWidth - 2 * HELPER_PANEL_SIDE_MARGIN - panelWidth - HELPER_PANEL_GAP >=
    HELPER_PANEL_MIN_COMPOSER_WIDTH;
  const below = sitsBesideComposer
    ? HYDRA_PANEL_BOTTOM_MARGIN
    : composerAreaHeight + HELPER_PANEL_GAP;
  const verticalRoom = paneHeight - chromeTop - below;
  const unit =
    (input.compact ? HYDRA_PANEL_COMPACT_HEIGHT : HELPER_PANEL_MIN_HEIGHT) +
    HELPER_PANEL_GAP;
  const maxColumnPanels = Math.max(
    1,
    Math.floor((verticalRoom + HELPER_PANEL_GAP) / unit),
  );
  const depth = Math.max(1, Math.floor(input.stackDepth));
  const share = (verticalRoom - (depth - 1) * HELPER_PANEL_GAP) / depth;
  const ideal = input.compact
    ? HYDRA_PANEL_COMPACT_HEIGHT
    : (input.preferredSize?.height ?? defaultDetailedPanelHeight(paneHeight));
  const panelHeight = Math.max(HELPER_PANEL_MIN_HEIGHT, Math.min(ideal, share));
  return {
    panelWidth,
    panelHeight,
    panelSize: { width: panelWidth, height: panelHeight },
    sitsBesideComposer,
    composerReserve: sitsBesideComposer ? panelWidth + HELPER_PANEL_GAP : 0,
    verticalRoom,
    maxColumnPanels,
  };
}

/** Frozen dockedOrigin(.bottomTrailing): beside a centered composer when the
 *  pane is wide, otherwise at the pane's trailing edge above the composer. The
 *  trailing reserve participates in centering exactly as PanelReserve does. */
export function hydraRightColumnX(
  layout: Pick<HydraColumnLayout, "panelWidth" | "sitsBesideComposer">,
  paneWidth: number,
  trailingReserve: number,
): number {
  if (layout.sitsBesideComposer) {
    const row = Math.max(0, paneWidth - trailingReserve);
    const composerWidth = Math.min(
      HYDRA_PANEL_COMPOSER_MAX_WIDTH,
      row - 2 * HELPER_PANEL_SIDE_MARGIN,
    );
    const composerLeft = (row - composerWidth) / 2;
    return composerLeft + composerWidth + HELPER_PANEL_GAP;
  }
  return paneWidth - HELPER_PANEL_SIDE_MARGIN - layout.panelWidth;
}

/** Frozen rightColumnOrigin(indexFromBottom:). Index 0 is the bottom panel;
 *  increasing indices move upward by one panel height plus the frozen gap. */
export function hydraRightColumnOrigin(input: {
  layout: HydraColumnLayout;
  paneWidth: number;
  paneHeight: number;
  chromeTop: number;
  composerAreaHeight: number;
  indexFromBottom: number;
  trailingReserve?: number | undefined;
}): { x: number; y: number } {
  const trailingReserve = input.trailingReserve ?? input.layout.composerReserve;
  const bottomY =
    input.paneHeight -
    (input.layout.sitsBesideComposer
      ? HYDRA_PANEL_BOTTOM_MARGIN
      : Math.max(0, input.composerAreaHeight) + HELPER_PANEL_GAP) -
    input.layout.panelHeight;
  const y = Math.max(
    Math.max(0, input.chromeTop),
    bottomY - Math.max(0, input.indexFromBottom) * (input.layout.panelHeight + HELPER_PANEL_GAP),
  );
  return {
    x: hydraRightColumnX(input.layout, input.paneWidth, trailingReserve),
    y,
  };
}

/** Frozen rightColumnIndex(at:count:) — nearest bottom-up slot for a dragged
 *  panel origin, clamped into the visible column. */
export function hydraRightColumnIndex(input: {
  layout: HydraColumnLayout;
  paneHeight: number;
  composerAreaHeight: number;
  originY: number;
  count: number;
}): number {
  const count = Math.max(1, Math.floor(input.count));
  if (count <= 1) return 0;
  const bottomY =
    input.paneHeight -
    (input.layout.sitsBesideComposer
      ? HYDRA_PANEL_BOTTOM_MARGIN
      : Math.max(0, input.composerAreaHeight) + HELPER_PANEL_GAP) -
    input.layout.panelHeight;
  const step = input.layout.panelHeight + HELPER_PANEL_GAP;
  if (step <= 0) return 0;
  return clamp(Math.round((bottomY - input.originY) / step), 0, count - 1);
}

/** Frozen PanelScene.orderColumn. The team panel defaults to the bottom when
 *  the user has not ordered it yet; explicit stack order then wins, with any
 *  new panel appended in its default order. Keys are bottom-to-top. */
export function orderHydraColumn<T extends string>(
  defaultColumn: ReadonlyArray<T>,
  stackOrder: ReadonlyArray<T>,
): T[] {
  if (stackOrder.length === 0 || defaultColumn.length <= 1) return [...defaultColumn];
  const active = new Set(defaultColumn);
  const seen = new Set<T>();
  const ordered: T[] = [];
  if (active.has("hydra" as T) && !stackOrder.includes("hydra" as T)) {
    ordered.push("hydra" as T);
    seen.add("hydra" as T);
  }
  for (const id of stackOrder) {
    if (active.has(id) && !seen.has(id)) {
      ordered.push(id);
      seen.add(id);
    }
  }
  for (const id of defaultColumn) {
    if (!seen.has(id)) {
      ordered.push(id);
      seen.add(id);
    }
  }
  return ordered;
}

/** Move one bottom-to-top column key to a target slot, frozen reorder(). */
export function reorderHydraColumn<T extends string>(
  orderedColumn: ReadonlyArray<T>,
  id: T,
  targetIndex: number,
): T[] {
  const currentIndex = orderedColumn.indexOf(id);
  if (currentIndex < 0) return [...orderedColumn];
  const target = clamp(Math.round(targetIndex), 0, orderedColumn.length - 1);
  if (target === currentIndex) return [...orderedColumn];
  const next = [...orderedColumn];
  next.splice(currentIndex, 1);
  next.splice(target, 0, id);
  return next;
}
