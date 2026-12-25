// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-18.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Source: Tivano/App/Views/Chat/HydraPanel.swift,
// Tivano/App/Views/Chat/SubagentPanel.swift and
// Tivano/App/Views/Chat/HydraProgressBar.swift (Tivano for macOS v3.4.0).
// The lead's team as one floating glass panel: the head count and roster at
// the strip's left, the selected head live on stage, its own composer below,
// and pop-out/put-back controls at the strip's right. A popped-out panel is
// the same view with exactly one head and no count capsule.

import type React from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { personaAt } from "../../shared/hydraDelegation";
import { pointToAnchor } from "../../shared/popoverAnchor";
import type { HydraColumnPanelKey } from "../../shared/hydraColumnLayout";
import {
  HELPER_PANEL_MIN_HEIGHT,
  HELPER_PANEL_MIN_WIDTH,
  HELPER_PANEL_SIDE_MARGIN,
} from "../../shared/helperPopLayout";
import type { ChatThread, Settings } from "../../shared/types";
import { formatElapsed } from "../../shared/workingWords";
import { callApi, tryCall } from "../client";
import { anchoredPopoverStyle, useAnchoredPopover } from "../useAnchoredPopover";
import { useT } from "../locale";
import { Composer } from "./Composer";
import { PopoverDivider, PopoverItem, PopoverMenu, PopoverSectionHeader } from "./ChromeControls";
import { HydraHeadCompact, HydraHeadTimeline, hydraHeadShortStatus, hydraHeadWaitingKind } from "./HydraHeadStage";
import { hydraContinueEligible, hydraPanelDragBegun } from "./HydraPanel";
import { ChipProviderGlyph } from "./ModelPicker";
import { HydraHeadAvatar } from "./BrandIcons";
import { EnterChatMark } from "./EnterChatMark";
import { MiniSpinner } from "./SpinnerCells";
import { WorkingElapsedTime } from "./WorkingIndicator";

const hex = (n: number): string => `#${n.toString(16).padStart(6, "0")}`;
const FINISH_HOLD_MS = 2000;

type Point = { x: number; y: number };
type Size = { width: number; height: number };

function naturalStageHead(
  heads: ChatThread[],
  selectedHeadId: string | null | undefined,
  isPoppedOut: boolean,
): ChatThread | undefined {
  if (isPoppedOut) return heads[0];
  if (selectedHeadId) {
    const picked = heads.find((head) => head.id === selectedHeadId);
    if (picked) return picked;
  }
  return [...heads].reverse().find((head) => head.hydraHead?.status === "running") ?? heads[heads.length - 1];
}

function waitingCount(heads: ChatThread[]): number {
  return heads.filter((head) => hydraHeadWaitingKind(head) !== null).length;
}

function shortWaitLabel(kind: "approval" | "question", t: (s: string) => string): string {
  return kind === "approval" ? t("Awaiting approval") : t("Awaiting your answer");
}

/** Frozen HydraElapsedTime in the strip: live while running, fixed at finish. */
function HeadElapsed({ head }: { head: ChatThread }): React.JSX.Element | null {
  const info = head.hydraHead;
  if (!info) return null;
  if (info.status === "running") {
    return <WorkingElapsedTime startedAt={info.spawnedAt} paused={false} />;
  }
  if (info.finishedAt === undefined || info.finishedAt === null) return null;
  return (
    <span className="work-elapsed">
      {formatElapsed(Math.max(0, info.finishedAt - info.spawnedAt))}
    </span>
  );
}

function personaDot(head: ChatThread, size = 16): React.JSX.Element {
  const headIndex = head.hydraHead?.headIndex ?? 0;
  const persona = personaAt(headIndex);
  return (
    <span
      className="hydra-dot hydra-persona-dot hydra-avatar-wrap"
      style={{ color: hex(persona.hex), width: size, height: size }}
      aria-hidden="true"
    >
      <HydraHeadAvatar headIndex={headIndex} size={size} />
    </span>
  );
}

function PanelProviderGlyph({ provider }: { provider: ChatThread["provider"] }): React.JSX.Element {
  return <ChipProviderGlyph size={12} provider={provider ?? "codex"} />;
}

export function HydraFloatingPanel(props: {
  heads: ChatThread[];
  isPoppedOut?: boolean | undefined;
  selectedHeadId?: string | null | undefined;
  onSelectHead?: ((id: string) => void) | undefined;
  canPopOut?: boolean | undefined;
  onPopOut?: ((id: string) => void) | undefined;
  /** Team: dismiss while work continues. Popped out: put the head back. */
  onDismiss: () => void;
  readOnly?: boolean | undefined;
  mode?: "mock" | "synthetic-stdio" | "codex" | "claude" | "acp" | "tivano-code" | undefined;
  settings?: Settings | undefined;
  placement: Point & Size & { zIndex?: number | undefined };
  panelKey: HydraColumnPanelKey;
  focusSeq?: number | undefined;
  onDragMove?: ((key: HydraColumnPanelKey, position: Point) => void) | undefined;
  onDragEnd?: ((key: HydraColumnPanelKey, position: Point) => void) | undefined;
}): React.JSX.Element | null {
  const t = useT();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const countButtonRef = useRef<HTMLButtonElement | null>(null);
  const [held, setHeld] = useState<Point | null>(null);
  const [liveSize, setLiveSize] = useState<Size | null>(null);
  const [headsMenu, setHeadsMenu] = useState<Point | null>(null);
  const [panelMenu, setPanelMenu] = useState<Point | null>(null);
  const headsPopover = useAnchoredPopover<HTMLDivElement>({
    open: headsMenu !== null,
    targetKey: headsMenu === null ? null : `${props.panelKey}:heads`,
    anchorRef: countButtonRef,
    estimatedSize: { width: 320, height: 280 },
    preferredSide: "bottom",
    align: "start",
    constrainSideHeight: true,
    gap: 6,
    maxWidth: 380,
    maxHeight: 520,
  });
  const panelPopover = useAnchoredPopover<HTMLDivElement>({
    open: panelMenu !== null,
    targetKey: panelMenu === null ? null : `${props.panelKey}:panel`,
    initialAnchor: panelMenu ? pointToAnchor(panelMenu.x, panelMenu.y) : null,
    estimatedSize: { width: 250, height: 220 },
    preferredSide: "trailing",
    align: "start",
    constrainSideHeight: true,
    gap: 4,
    maxWidth: 360,
    maxHeight: 460,
  });
  const [hold, setHold] = useState<{ id: string; seq: number } | null>(null);
  const lastStage = useRef<{ id?: string | undefined; status?: string | undefined }>({});
  const isPoppedOut = props.isPoppedOut === true;
  const natural = naturalStageHead(props.heads, props.selectedHeadId, isPoppedOut);

  // Frozen StageHold: a head that finishes while on stage keeps the stage for
  // two seconds while its wave crosses the panel.
  useEffect(() => {
    const prev = lastStage.current;
    const next = { id: natural?.id, status: natural?.hydraHead?.status };
    if (
      next.id &&
      prev.id === next.id &&
      prev.status === "running" &&
      next.status !== "running"
    ) {
      setHold({ id: next.id, seq: Date.now() });
      const timer = window.setTimeout(() => setHold(null), FINISH_HOLD_MS);
      lastStage.current = next;
      return () => window.clearTimeout(timer);
    }
    lastStage.current = next;
    return undefined;
  }, [natural?.id, natural?.hydraHead?.status]);
  const heldStage = hold ? props.heads.find((head) => head.id === hold.id) : undefined;
  const selected = heldStage ?? natural;

  useEffect(() => {
    if ((props.focusSeq ?? 0) > 0) rootRef.current?.focus({ preventScroll: true });
  }, [props.focusSeq]);

  useEffect(() => {
    if (!headsMenu && !panelMenu) return;
    const close = (event: MouseEvent) => {
      if (!(event.target as HTMLElement).closest(".hydra-heads-menu, .hydra-count-capsule")) {
        setHeadsMenu(null);
      }
      if (!(event.target as HTMLElement).closest(".hydra-panel-menu")) {
        setPanelMenu(null);
      }
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setHeadsMenu(null);
        setPanelMenu(null);
      }
    };
    document.addEventListener("mousedown", close, true);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("mousedown", close, true);
      document.removeEventListener("keydown", key, true);
    };
  }, [headsMenu, panelMenu]);

  const size: Size = liveSize ?? {
    width: props.placement.width,
    height: props.placement.height,
  };
  // The trailing/bottom dock corner is the anchor: pulling the free left or
  // top edge grows the panel leftwards and upwards (frozen PanelResize).
  const anchorDX = props.placement.width - size.width;
  const anchorDY = props.placement.height - size.height;
  const pos = {
    x: (held?.x ?? props.placement.x) + anchorDX,
    y: (held?.y ?? props.placement.y) + anchorDY,
  };

  const clampInPane = (origin: Point, w = size.width, h = size.height): Point => {
    const pane = rootRef.current?.offsetParent as HTMLElement | null;
    if (!pane) return origin;
    return {
      x: Math.min(Math.max(origin.x, 8), Math.max(8, pane.clientWidth - w - 8)),
      y: Math.min(Math.max(origin.y, 8), Math.max(8, pane.clientHeight - h - 8)),
    };
  };

  const dragStart = (event: React.PointerEvent): void => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement;
    if (target.closest("button, input, textarea, select, a, [role='menu'], .hydra-heads-menu")) return;
    const pane = rootRef.current?.offsetParent as HTMLElement | null;
    if (!pane) return;
    const start = { x: pos.x, y: pos.y };
    const startClient = { x: event.clientX, y: event.clientY };
    let moved = false;
    let latest = start;
    const move = (ev: PointerEvent): void => {
      if (!moved && !hydraPanelDragBegun(ev.clientX - startClient.x, ev.clientY - startClient.y)) return;
      moved = true;
      latest = clampInPane({
        x: start.x + ev.clientX - startClient.x,
        y: start.y + ev.clientY - startClient.y,
      });
      setHeld(latest);
      props.onDragMove?.(props.panelKey, latest);
    };
    const up = (ev: PointerEvent): void => {
      if (moved) {
        latest = clampInPane({
          x: start.x + ev.clientX - startClient.x,
          y: start.y + ev.clientY - startClient.y,
        });
        props.onDragEnd?.(props.panelKey, latest);
      }
      setHeld(null);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const resizeStart = (axes: { width?: boolean; height?: boolean }) => (event: React.PointerEvent): void => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const pane = rootRef.current?.offsetParent as HTMLElement | null;
    const start = { ...size };
    const startClient = { x: event.clientX, y: event.clientY };
    const fit = (next: Size): Size => ({
      width: Math.round(Math.min(
        Math.max(next.width, HELPER_PANEL_MIN_WIDTH),
        Math.max(HELPER_PANEL_MIN_WIDTH, (pane?.clientWidth ?? next.width) - 2 * HELPER_PANEL_SIDE_MARGIN),
      )),
      height: Math.round(Math.min(
        Math.max(next.height, HELPER_PANEL_MIN_HEIGHT),
        Math.max(HELPER_PANEL_MIN_HEIGHT, (pane?.clientHeight ?? next.height) - 80),
      )),
    });
    const measure = (ev: PointerEvent): Size => fit({
      width: axes.width ? start.width - (ev.clientX - startClient.x) : start.width,
      height: axes.height ? start.height - (ev.clientY - startClient.y) : start.height,
    });
    const move = (ev: PointerEvent): void => setLiveSize(measure(ev));
    const up = (ev: PointerEvent): void => {
      const fitted = measure(ev);
      setLiveSize(null);
      tryCall("settings:set", { helperPanelSize: fitted });
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  if (!selected?.hydraHead) return null;
  const info = selected.hydraHead;
  const waiting = hydraHeadWaitingKind(selected);
  const runningCount = props.heads.filter((head) => head.hydraHead?.status === "running").length;
  const finishedCount = props.heads.filter((head) => head.hydraHead && head.hydraHead.status !== "running").length;
  const waits = waitingCount(props.heads);
  const activeLabel = props.heads.length === 1
    ? t("1 sub-agent")
    : t("%d sub-agents", String(props.heads.length));
  const countLabel = waits > 0
    ? waits === 1
      ? t("%@, 1 waiting", activeLabel)
      : t("%@, %d waiting", activeLabel, String(waits))
    : activeLabel;
  const openChat = (id: string): void => {
    void callApi("threads:select", { id }).catch(() => {});
  };
  const openHeadsMenu = (): void => {
    if (headsMenu) {
      setHeadsMenu(null);
      return;
    }
    const rect = countButtonRef.current?.getBoundingClientRect();
    setHeadsMenu({
      x: rect?.left ?? window.innerWidth - 320,
      y: (rect?.bottom ?? 80) + 6,
    });
  };
  const popTitle = props.canPopOut === false
    ? t("Not enough vertical space for another panel")
    : t("Pop %@ out into its own panel", info.name);
  const useLiveSteps = props.settings?.hydraShowsHeadDetails === true;
  const finishSweep = hold && heldStage ? heldStage : null;
  const continueOk = hydraContinueEligible(info, selected);

  return (
    <div
      ref={rootRef}
      className={`hydra-float-panel${held ? " held" : ""}${liveSize ? " resizing" : ""}`}
      role="complementary"
      aria-label={isPoppedOut ? t("Sub-agent") : t("Sub-agents")}
      tabIndex={-1}
      style={{
        left: pos.x,
        top: pos.y,
        width: size.width,
        height: size.height,
        zIndex: held ? 1000 : props.placement.zIndex,
      }}
      data-panel-key={props.panelKey}
      data-popped={isPoppedOut ? "true" : "false"}
      onKeyDown={(event) => {
        if (event.key === "Escape" && !headsMenu && !panelMenu) {
          event.preventDefault();
          event.stopPropagation();
          props.onDismiss();
        }
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        setHeadsMenu(null);
        setPanelMenu({ x: event.clientX, y: event.clientY });
      }}
    >
      <div className="hydra-float-strip" onPointerDown={dragStart} title={t("Drag to move")}>
        {!isPoppedOut && (
          <button
            ref={countButtonRef}
            type="button"
            className="hydra-count-capsule"
            title={countLabel}
            aria-label={countLabel}
            aria-expanded={headsMenu !== null}
            onClick={openHeadsMenu}
          >
            <span className="hydra-team-spokes" aria-hidden="true">
              <span />
              <span />
              <span />
            </span>
            <span className="hydra-count-number">{props.heads.length}</span>
            {waits > 0 && <span className="hydra-count-waiting">+{waits}</span>}
            {runningCount > 0 && <MiniSpinner />}
            <span className="hydra-chevron" aria-hidden="true">⌄</span>
          </button>
        )}
        <button
          type="button"
          className="hydra-stage-capsule hydra-open"
          title={t("Open %@'s chat", info.name)}
          aria-label={waiting ? `${info.name}, ${shortWaitLabel(waiting, t)}` : t("Open %@'s chat", info.name)}
          data-selects-thread="true"
          onClick={() => openChat(selected.id)}
        >
          {personaDot(selected)}
          <span className="hydra-stage-name">{info.name}</span>
          <span
            className="hydra-provider-mark"
            title={selected.provider ?? "codex"}
            aria-label={selected.provider ?? "codex"}
          >
            <PanelProviderGlyph provider={selected.provider} />
          </span>
          {useLiveSteps && (
            waiting ? (
              <span className={`hydra-stage-waiting ${waiting}`}>{shortWaitLabel(waiting, t)}</span>
            ) : (
              <HeadElapsed head={selected} />
            )
          )}
          <span className="hydra-chevron right" aria-hidden="true">›</span>
        </button>
        <span className="hydra-strip-dragspace" aria-hidden="true" />
        <span className="hydra-strip-actions">
          {isPoppedOut ? (
            <button
              type="button"
              className="hydra-circle-action"
              title={t("Put %@ back in the team panel", info.name)}
              aria-label={t("Put %@ back in the team panel", info.name)}
              onClick={props.onDismiss}
            >
              ↙
            </button>
          ) : (
            <>
              {props.heads.length > 1 && props.onPopOut && (
                <button
                  type="button"
                  className="hydra-circle-action"
                  title={popTitle}
                  aria-label={popTitle}
                  disabled={props.canPopOut === false || props.readOnly === true}
                  onClick={() => props.onPopOut?.(selected.id)}
                >
                  ↗
                </button>
              )}
              <button
                type="button"
                className="hydra-circle-action"
                title={t("Dismiss the panel; sub-agents keep working")}
                aria-label={t("Dismiss the panel; sub-agents keep working")}
                onClick={props.onDismiss}
              >
                ×
              </button>
            </>
          )}
        </span>
      </div>
      <div
        className="hydra-float-stage"
        onPointerDown={useLiveSteps ? undefined : dragStart}
      >
        {useLiveSteps ? (
          <HydraHeadTimeline thread={selected} settings={props.settings} className="hydra-float-timeline" />
        ) : (
          <HydraHeadCompact thread={selected} />
        )}
      </div>
      <div className="hydra-float-composer">
        <Composer key={selected.id} thread={selected} mode={props.mode} readOnly={props.readOnly === true} />
      </div>
      {finishSweep && (
        <span
          className="sweep-dots hydra-finish-sweep"
          style={{ "--sweep-tint": hex(personaAt(finishSweep.hydraHead!.headIndex).hex) } as React.CSSProperties}
          aria-hidden="true"
        />
      )}
      {/* Frozen PanelResizeGrips for a bottomTrailing dock: the free left and
          top edges, plus their corner; double-clicking resets is bounded out
          because the Windows settings channel currently stores only explicit
          sizes. */}
      <span className="hydra-resize-edge left" role="separator" aria-label={t("Drag to resize")} title={t("Drag to resize")} onPointerDown={resizeStart({ width: true })} />
      <span className="hydra-resize-edge top" role="separator" aria-label={t("Drag to resize")} title={t("Drag to resize")} onPointerDown={resizeStart({ height: true })} />
      <span className="hydra-resize-corner" role="separator" aria-label={t("Drag to resize")} title={t("Drag to resize")} onPointerDown={resizeStart({ width: true, height: true })} />
      {panelMenu && createPortal(
        <PopoverMenu
          ref={panelPopover.popRef}
          className="hydra-panel-menu"
          scrolls={false}
          role="menu"
          aria-label={info.name}
          style={anchoredPopoverStyle(panelPopover.position, { zIndex: 1250 })}
        >
          <PopoverItem
            title={t("Open %@'s chat", info.name)}
            role="menuitem"
            onClick={() => {
              openChat(selected.id);
              setPanelMenu(null);
            }}
          />
          {!props.readOnly && continueOk && (
            <PopoverItem
              title={t("Continue sub-agent")}
              role="menuitem"
              onClick={() => {
                void callApi("hydra:continue", { threadId: selected.id }).catch(() => {});
                setPanelMenu(null);
              }}
            />
          )}
          {!props.readOnly && info.status === "running" && (
            <PopoverItem
              title={t("Stop %@", info.name)}
              role="menuitem"
              className="hydra-stop"
              onClick={() => {
                void callApi("hydra:stop", { threadId: selected.id }).catch(() => {});
                setPanelMenu(null);
              }}
            />
          )}
          <PopoverDivider />
          {isPoppedOut ? (
            <PopoverItem
              title={t("Put %@ back in the team panel", info.name)}
              role="menuitem"
              onClick={() => {
                props.onDismiss();
                setPanelMenu(null);
              }}
            />
          ) : (
            <>
              {props.heads.length > 1 && props.onPopOut && (
                <PopoverItem
                  title={t("Pop %@ out into its own panel", info.name)}
                  role="menuitem"
                  disabled={props.canPopOut === false || props.readOnly === true}
                  onClick={() => {
                    props.onPopOut?.(selected.id);
                    setPanelMenu(null);
                  }}
                />
              )}
              <PopoverItem
                title={t("Dismiss the panel; sub-agents keep working")}
                role="menuitem"
                onClick={() => {
                  props.onDismiss();
                  setPanelMenu(null);
                }}
              />
            </>
          )}
        </PopoverMenu>,
        document.body,
      )}
      {headsMenu && !isPoppedOut && createPortal(
        <PopoverMenu
          ref={headsPopover.popRef}
          className="hydra-heads-menu"
          scrolls={false}
          role="menu"
          aria-label={countLabel}
          style={anchoredPopoverStyle(headsPopover.position, { zIndex: 1200 })}
        >
          <PopoverSectionHeader
            title={(() => {
              const header = runningCount === 0
                ? t("Sub-agents")
                : runningCount === 1
                  ? t("1 sub-agent working")
                  : t("%d sub-agents working", String(runningCount));
              return waits > 0
                ? waits === 1
                  ? t("%@, 1 waiting", header)
                  : t("%@, %d waiting", header, String(waits))
                : header;
            })()}
          />
          {props.heads.map((head) => {
            const headInfo = head.hydraHead!;
            const headWait = hydraHeadWaitingKind(head);
            const selectedRow = head.id === selected.id;
            return (
              <div key={head.id} className={`hydra-head-menu-row${selectedRow ? " on-stage" : ""}`}>
                <button
                  type="button"
                  className="hydra-head-menu-select"
                  onClick={() => {
                    props.onSelectHead?.(head.id);
                    setHeadsMenu(null);
                  }}
                >
                  {personaDot(head, 22)}
                  <span className="hydra-head-menu-text">
                    <span className="hydra-head-menu-title">
                      <span className="hydra-head-menu-name">{headInfo.name}</span>
                      <span className={`hydra-head-menu-status ${headInfo.status}`}>
                        {headWait ? shortWaitLabel(headWait, t) : hydraHeadShortStatus(head, t)}
                      </span>
                    </span>
                    <span className="hydra-head-menu-task">{headInfo.task || t("Waiting for a task")}</span>
                  </span>
                </button>
                <button
                  type="button"
                  className="hydra-head-menu-open"
                  title={t("Open %@'s chat", headInfo.name)}
                  aria-label={t("Open %@'s chat", headInfo.name)}
                  onClick={() => {
                    openChat(head.id);
                    setHeadsMenu(null);
                  }}
                >
                  <EnterChatMark size={12} />
                </button>
                {headInfo.status === "running" && (
                  <button
                    type="button"
                    className="hydra-head-menu-stop hydra-stop"
                    title={t("Stop %@", headInfo.name)}
                    aria-label={t("Stop %@", headInfo.name)}
                    disabled={props.readOnly === true}
                    onClick={() => {
                      void callApi("hydra:stop", { threadId: head.id }).catch(() => {});
                      setHeadsMenu(null);
                    }}
                  >
                    ■
                  </button>
                )}
              </div>
            );
          })}
          {(runningCount > 1 || finishedCount > 0) && <PopoverDivider />}
          {runningCount > 1 && (
            <PopoverItem
              title={t("Stop all sub-agents")}
              role="menuitem"
              disabled={props.readOnly === true}
              onClick={() => {
                for (const head of props.heads) {
                  if (head.hydraHead?.status === "running") {
                    void callApi("hydra:stop", { threadId: head.id }).catch(() => {});
                  }
                }
                setHeadsMenu(null);
              }}
            />
          )}
          {finishedCount > 0 && (
            <PopoverItem
              title={t("Clear finished sub-agents")}
              role="menuitem"
              className="hydra-clear-finished"
              disabled={props.readOnly === true}
              onClick={() => {
                void callApi("hydra:clear-finished", { threadId: info.leadId }).catch(() => {});
                setHeadsMenu(null);
              }}
            />
          )}
        </PopoverMenu>,
        document.body,
      )}
    </div>
  );
}
