// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-18.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Source: Tivano/App/Views/Chat/ChatView.swift and
// Tivano/App/Views/Chat/SubagentPanel.swift (Tivano for macOS v3.4.0).
// The measured floating-panel scene: one trailing-side column with the team
// panel at the bottom by default, manually popped heads above it, vertical
// capacity, drag reorder, and the composer/timeline reserve.

import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  hydraColumnLayout,
  hydraRightColumnIndex,
  hydraRightColumnOrigin,
  orderHydraColumn,
  reorderHydraColumn,
  type HydraColumnPanelKey,
} from "../../shared/hydraColumnLayout";
import type { ChatThread, Settings } from "../../shared/types";
import { HydraFloatingPanel } from "./HydraFloatingPanel";

type Metrics = {
  width: number;
  height: number;
  chromeTop: number;
  composerBottom: number;
};

const sameKeys = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((value, index) => value === b[index]);

const FALLBACK_METRICS: Metrics = {
  width: 1200,
  height: 960,
  chromeTop: 72,
  composerBottom: 96,
};

const sameMetrics = (a: Metrics, b: Metrics): boolean =>
  a.width === b.width &&
  a.height === b.height &&
  a.chromeTop === b.chromeTop &&
  a.composerBottom === b.composerBottom;

export function HydraFloatingPanels(props: {
  threadId: string;
  heads: ChatThread[];
  mode: "mock" | "synthetic-stdio" | "codex" | "claude" | "acp" | "tivano-code";
  settings?: Settings | undefined;
  readOnly?: boolean | undefined;
  focusSeq?: number | undefined;
  onDismissTeam: () => void;
  onReserve: (
    reserve: { left: number; right: number },
    occupiedSides: { left: boolean; right: boolean },
  ) => void;
}): React.JSX.Element | null {
  const layerRef = useRef<HTMLDivElement | null>(null);
  // SSR and the first browser frame use a roomy fallback scene; the resize
  // observer immediately replaces it with the real chat measurements. The ref
  // guard is important: observer callbacks may repeat for the same dimensions,
  // and even a same-value state setter inside that notification can feed a
  // render/observer cycle in embedded browser tests.
  const metricsRef = useRef<Metrics>(FALLBACK_METRICS);
  const [metrics, setMetrics] = useState<Metrics>(FALLBACK_METRICS);
  const [selectedHeadId, setSelectedHeadId] = useState<string | null>(null);
  const [poppedIds, setPoppedIds] = useState<string[]>([]);
  const [autoHeldIds, setAutoHeldIds] = useState<ReadonlySet<string>>(new Set());
  const [stackOrder, setStackOrder] = useState<HydraColumnPanelKey[]>([]);
  const [finishExpiryTick, setFinishExpiryTick] = useState(0);
  const autoPops = props.settings?.hydraAutoPopsHeads === true;

  // Frozen finishHydraHead/HydraPanel.finishHold: a finished head keeps
  // its stage while the two-second wave plays, then leaves the panel a
  // fraction later. The store remains the source of truth; this derived
  // roster expiry only mirrors that presentation lifecycle.
  useEffect(() => {
    const now = Date.now();
    let nextAt: number | null = null;
    for (const head of props.heads) {
      const info = head.hydraHead;
      if (!info || info.status === "running" || info.finishedAt === undefined || info.finishedAt === null) continue;
      const expiresAt = info.finishedAt + 2200;
      if (expiresAt > now && (nextAt === null || expiresAt < nextAt)) nextAt = expiresAt;
    }
    if (nextAt === null) return undefined;
    const timer = window.setTimeout(() => setFinishExpiryTick((tick) => tick + 1), nextAt - now + 20);
    return () => window.clearTimeout(timer);
  }, [props.heads, finishExpiryTick]);

  const panelHeads = useMemo(() => {
    const now = Date.now();
    return props.heads.filter((head) => {
      const info = head.hydraHead;
      if (!info || info.status === "running" || info.finishedAt === undefined || info.finishedAt === null) return true;
      return now - info.finishedAt < 2200;
    });
  }, [props.heads, finishExpiryTick]);

  useEffect(() => {
    setSelectedHeadId(null);
    setPoppedIds([]);
    setAutoHeldIds(new Set());
    setStackOrder([]);
  }, [props.threadId]);

  // Frozen finishHydraHead/clearFinishedHydraHeads cleanup: once a head
  // leaves the panel roster it also leaves the selection, pop-out roster,
  // and column stack. If that same head is later steered back into the
  // panel it returns through the team card rather than a stale pop-out.
  useEffect(() => {
    const live = new Set(props.heads.map((head) => head.id));
    setSelectedHeadId((id) => (id !== null && !live.has(id) ? null : id));
    setPoppedIds((ids) => {
      const next = ids.filter((id) => live.has(id));
      return next.length === ids.length ? ids : next;
    });
    setAutoHeldIds((ids) => {
      const next = new Set([...ids].filter((id) => live.has(id)));
      return next.size === ids.size ? ids : next;
    });
    setStackOrder((order) => {
      const next = order.filter((key) => key === "hydra" || live.has(key.slice("popped:".length)));
      return sameKeys(next, order) ? order : next;
    });
  }, [props.heads]);

  // P2-40 compatibility mapped onto the frozen v3.4.0 column: the legacy
  // Independent preference automatically pops running heads after the first,
  // while vertical capacity still decides how many cards are visible. This is
  // derived rather than effect-driven so the first render already has the
  // same arrangement as the frozen panel scene.
  const effectivePoppedIds = useMemo(() => {
    if (!autoPops) return poppedIds;
    const next = [...poppedIds];
    for (const head of panelHeads.filter((item) => item.hydraHead?.status === "running").slice(1)) {
      if (!autoHeldIds.has(head.id) && !next.includes(head.id)) {
        next.push(head.id);
      }
    }
    return next;
  }, [autoPops, poppedIds, panelHeads, autoHeldIds]);

  useEffect(() => {
    const chat = layerRef.current?.parentElement;
    if (!chat) return;
    const read = (): void => {
      const header = chat.querySelector<HTMLElement>(":scope > .chat-head");
      const team = chat.querySelector<HTMLElement>(":scope > .hydra-panel:not(.floating)");
      const timeline = chat.querySelector<HTMLElement>(":scope > .timeline-wrap");
      const composer = chat.querySelector<HTMLElement>(":scope > .composer");
      const chatRect = chat.getBoundingClientRect();
      const timelineRect = timeline?.getBoundingClientRect();
      // Measure the timeline's real top so intermittent chrome (banners and
      // helper strips) stays inside the safe area instead of requiring every
      // such row to be enumerated here.
      const measuredChromeTop = timelineRect
        ? Math.max(0, timelineRect.top - chatRect.top)
        : 0;
      const headerHeight = header?.offsetHeight ?? 0;
      const next = {
        width: chat.clientWidth,
        height: chat.clientHeight,
        chromeTop: timelineRect
          ? Math.max(headerHeight, measuredChromeTop)
          : headerHeight + (team?.offsetHeight ?? 0),
        composerBottom: composer?.offsetHeight ?? 0,
      };
      // A zero measurement means the embedded/test browser has not laid the
      // chat out yet (or the window is genuinely invisible). Keep the useful
      // fallback geometry rather than collapsing the cards to their minimum.
      if (next.width <= 0 || next.height <= 0) return;
      if (sameMetrics(metricsRef.current, next)) return;
      metricsRef.current = next;
      setMetrics(next);
    };
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(read);
    const observe = (): void => {
      ro?.disconnect();
      ro?.observe(chat);
      for (const selector of [
        ":scope > .chat-head",
        ":scope > .hydra-panel:not(.floating)",
        ":scope > .timeline-wrap",
        ":scope > .composer",
      ]) {
        const el = chat.querySelector<HTMLElement>(selector);
        if (el) ro?.observe(el);
      }
      read();
    };
    const mo =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver(() => observe());
    observe();
    mo?.observe(chat, { childList: true });
    window.addEventListener("resize", read);
    return () => {
      mo?.disconnect();
      ro?.disconnect();
      window.removeEventListener("resize", read);
    };
  }, []);

  const compact = props.settings?.hydraShowsHeadDetails !== true;
  const scene = useMemo(() => {
    const single = hydraColumnLayout({
      paneWidth: metrics.width,
      paneHeight: metrics.height,
      chromeTop: metrics.chromeTop,
      composerAreaHeight: metrics.composerBottom,
      preferredSize: props.settings?.helperPanelSize,
      compact,
      stackDepth: 1,
    });
    const maxColumnPanels = single.maxColumnPanels;
    const byId = new Map(panelHeads.map((head) => [head.id, head]));
    const candidates: ChatThread[] = [];
    const maxPopped = Math.max(0, panelHeads.length - 1);
    const seen = new Set<string>();
    for (const id of effectivePoppedIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      const head = byId.get(id);
      if (!head) continue;
      candidates.push(head);
      if (candidates.length === maxPopped) break;
    }
    const baseCount = panelHeads.length > 0 ? 1 : 0;
    const poppedBudget = baseCount > 0 ? Math.max(0, maxColumnPanels - baseCount) : 0;
    const visiblePopped = candidates.slice(0, poppedBudget);
    const visiblePoppedIds = new Set(visiblePopped.map((head) => head.id));
    const remainingHeads = panelHeads.filter((head) => !visiblePoppedIds.has(head.id));
    const defaultColumn: HydraColumnPanelKey[] = [];
    if (baseCount > 0) defaultColumn.push("hydra");
    for (const head of visiblePopped) defaultColumn.push(`popped:${head.id}`);
    const orderedAll = orderHydraColumn(defaultColumn, stackOrder);
    const orderedColumn = orderedAll.slice(0, maxColumnPanels);
    const layout = hydraColumnLayout({
      paneWidth: metrics.width,
      paneHeight: metrics.height,
      chromeTop: metrics.chromeTop,
      composerAreaHeight: metrics.composerBottom,
      preferredSize: props.settings?.helperPanelSize,
      compact,
      stackDepth: Math.max(1, orderedColumn.length),
    });
    const totalPanels = orderedColumn.length;
    return {
      layout,
      maxColumnPanels,
      visiblePopped,
      remainingHeads,
      orderedColumn,
      totalPanels,
      canPopOutMore:
        orderedColumn.includes("hydra") &&
        remainingHeads.length > 1 &&
        totalPanels < maxColumnPanels,
      reserve: {
        left: 0,
        right: totalPanels > 0 ? layout.composerReserve : 0,
      },
    };
  }, [metrics, panelHeads, props.settings?.helperPanelSize, compact, effectivePoppedIds, stackOrder]);

  useEffect(() => {
    props.onReserve(scene.reserve, {
      left: false,
      right: scene.totalPanels > 0,
    });
  }, [props.onReserve, scene.reserve.left, scene.reserve.right, scene.totalPanels]);
  useEffect(
    () => () => props.onReserve({ left: 0, right: 0 }, { left: false, right: false }),
    [props.onReserve],
  );

  const reorderAt = useCallback(
    (key: HydraColumnPanelKey, position: { x: number; y: number }): void => {
      if (scene.orderedColumn.length <= 1) return;
      const target = hydraRightColumnIndex({
        layout: scene.layout,
        paneHeight: metrics.height,
        composerAreaHeight: metrics.composerBottom,
        originY: position.y,
        count: scene.orderedColumn.length,
      });
      setStackOrder((prev) => {
        const current = orderHydraColumn(scene.orderedColumn, prev);
        const next = reorderHydraColumn(current, key, target);
        return sameKeys(current, next) && sameKeys(prev, next) ? prev : next;
      });
    },
    [scene.orderedColumn, scene.layout, metrics.height, metrics.composerBottom],
  );

  const dismissTeam = useCallback(() => {
    setSelectedHeadId(null);
    setPoppedIds([]);
    setAutoHeldIds(new Set());
    setStackOrder((order) => order.filter((key) => !key.startsWith("popped:")));
    props.onDismissTeam();
  }, [props.onDismissTeam]);

  const placements = useMemo(
    () =>
      new Map(
        scene.orderedColumn.map((key, index) => [
          key,
          {
            ...hydraRightColumnOrigin({
              layout: scene.layout,
              paneWidth: metrics.width,
              paneHeight: metrics.height,
              chromeTop: metrics.chromeTop,
              composerAreaHeight: metrics.composerBottom,
              indexFromBottom: index,
              trailingReserve: scene.reserve.right,
            }),
            width: scene.layout.panelWidth,
            height: scene.layout.panelHeight,
            zIndex: 30 + index,
          },
        ]),
      ),
    [scene.orderedColumn, scene.layout, scene.reserve.right, metrics],
  );

  if (panelHeads.length === 0) return null;
  const poppedByKey = new Map(scene.visiblePopped.map((head) => [`popped:${head.id}`, head]));
  return (
    <div
      ref={layerRef}
      className="hydra-floating-layer"
    >
      {scene.orderedColumn.map((key) => {
        const placement = placements.get(key);
        if (!placement) return null;
        if (key === "hydra") {
          return (
            <HydraFloatingPanel
              key="hydra"
              heads={scene.remainingHeads}
              selectedHeadId={selectedHeadId}
              onSelectHead={setSelectedHeadId}
              canPopOut={scene.canPopOutMore}
              onPopOut={(id) => {
                if (!scene.canPopOutMore || poppedIds.includes(id)) return;
                setPoppedIds((ids) => [...ids, id]);
                if (selectedHeadId === id) setSelectedHeadId(null);
              }}
              onDismiss={dismissTeam}
              readOnly={props.readOnly}
              mode={props.mode}
              settings={props.settings}
              placement={placement}
              panelKey="hydra"
              focusSeq={props.focusSeq}
              onDragMove={reorderAt}
              onDragEnd={reorderAt}
            />
          );
        }
        const head = poppedByKey.get(key);
        if (!head) return null;
        return (
          <HydraFloatingPanel
            key={key}
            heads={[head]}
            isPoppedOut
            onDismiss={() => {
              setPoppedIds((ids) => ids.filter((id) => id !== head.id));
              if (autoPops) setAutoHeldIds((ids) => new Set(ids).add(head.id));
              setStackOrder((order) => order.filter((item) => item !== key));
              setSelectedHeadId(head.id);
            }}
            readOnly={props.readOnly}
            mode={props.mode}
            settings={props.settings}
            placement={placement}
            panelKey={key as HydraColumnPanelKey}
            onDragMove={reorderAt}
            onDragEnd={reorderAt}
          />
        );
      })}
    </div>
  );
}
