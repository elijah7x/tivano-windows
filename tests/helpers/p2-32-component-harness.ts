// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-06.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app

/**
 * P2-32 shallow component harness. The test bundles this file with a small
 * React hook stub because the repository has no DOM test renderer. Component
 * bodies still execute their real production wiring, and the shown-timeline
 * probes drive the real ClientStore instance bundled here rather than a mock.
 */
import { appActivity } from "../../src/renderer/appActivity";
import { clientStore } from "../../src/renderer/client";
import { ChatView } from "../../src/renderer/components/ChatView";
import { ChimeraCastingCard } from "../../src/renderer/components/ChimeraCastingCard";
import { NewThreadPrompt } from "../../src/renderer/components/NewThreadPrompt";
import { TimelineMinimap } from "../../src/renderer/components/TimelineMinimap";
import { HelperPanel } from "../../src/renderer/components/HelperPanel";
import { HydraPanel } from "../../src/renderer/components/HydraPanel";
import { ToolboxPanel } from "../../src/renderer/components/ToolboxPanel";
import { SettledMarkdown } from "../../src/renderer/markdown";
import {
  clearMdCoordCache,
  mdCoordCacheSize,
  mdCoordMapFor,
} from "../../src/renderer/markdownCoordinatorCache";
import type { ChatThread, Snapshot } from "../../src/shared/types";

type CapturedEffect = {
  fn: () => unknown;
  deps?: unknown;
};

type ReducerRecord = {
  reducer: unknown;
  initial: unknown;
  calls: number;
  dispatch: () => void;
};

type CaptureState = {
  __p32Effects?: CapturedEffect[];
  __p32Reducers?: ReducerRecord[];
};

function capturedEffects(): CapturedEffect[] {
  const g = globalThis as CaptureState;
  if (!g.__p32Effects) g.__p32Effects = [];
  return g.__p32Effects;
}

function reset(): void {
  capturedEffects().length = 0;
  const g = globalThis as CaptureState;
  if (g.__p32Reducers) g.__p32Reducers.length = 0;
}

function runShownEffects(): () => void {
  const cleanups: Array<() => void> = [];
  for (const effect of capturedEffects()) {
    if (!effect.fn.toString().includes("noteTimelineShown")) continue;
    const cleanup = effect.fn();
    if (typeof cleanup === "function") cleanups.push(cleanup as () => void);
  }
  return () => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  };
}

function thread(id: string, extra?: Partial<ChatThread>): ChatThread {
  return {
    id,
    projectId: null,
    title: id,
    createdAt: 1,
    updatedAt: 1,
    sessionGrants: [],
    messages: [],
    turn: null,
    ...extra,
  } as ChatThread;
}

function streamingThread(id: string, content = "first\n\nstable\n\ntail"): ChatThread {
  const turnId = `u-${id}`;
  return thread(id, {
    messages: [{
      id: "m1",
      role: "assistant",
      content,
      status: "streaming",
      ts: 1,
      turnId,
    }],
    turn: {
      id: turnId,
      threadId: id,
      status: "running",
      seq: 0,
      startedAt: 1,
      assistantMessageId: "m1",
    },
  } as Partial<ChatThread>);
}

function chatProps(th: ChatThread): Parameters<typeof ChatView>[0] {
  return {
    thread: th,
    threads: [th],
    projects: [],
    project: null,
    providerLabel: "Mock",
    mode: "mock",
    settings: { theme: "breeze", language: "en", alwaysAllow: [] },
  } as Parameters<typeof ChatView>[0];
}

export function renderChatShown(threadId = "t-main", active = true): () => void {
  reset();
  const th = thread(threadId);
  ChatView({ ...chatProps(th), active });
  return runShownEffects();
}

export function renderHelperShown(threadId = "t-help", active = true): () => void {
  reset();
  const th = thread(threadId);
  HelperPanel({
    thread: th,
    parentTitle: "parent",
    readOnly: false,
    active,
    onDock: () => {},
    onClose: () => {},
  });
  return runShownEffects();
}

export function renderHydraShown(headIds: string[]): () => void {
  reset();
  const lead = thread("t-lead");
  const heads = headIds.map((id, i) =>
    thread(id, {
      hydraHead: {
        leadId: lead.id,
        headIndex: i,
        status: "running",
        spawnedAt: i + 1,
        task: id,
      },
    } as Partial<ChatThread>),
  );
  HydraPanel({ thread: lead, threads: [lead, ...heads], readOnly: false });
  return runShownEffects();
}

function hydrateStreaming(targetId: string): void {
  const active = streamingThread("t-active");
  const target = streamingThread(targetId);
  const snap = {
    projects: [],
    threads: [active, target],
    settings: { theme: "breeze", language: "en", alwaysAllow: [] },
    selectedThreadId: active.id,
    info: {
      appVersion: "t",
      baselineTag: "v3.0.0",
      baselineCommit: "15e03374f077343e500e8e5e3574c8c598162171",
      dataRoot: "/tmp",
      providerId: "mock",
      providerLabel: "Mock",
      mock: true,
      mode: "mock",
      realCli: { status: "not-configured" },
      home: "/tmp",
      worktreesDir: "/tmp/worktrees",
    },
    rev: 1,
    tokenActivity: {},
  } as Snapshot;
  clientStore.hydrate(snap, clientStore.beginHydration());
}

function shownCount(threadId: string): number {
  const internals = clientStore as unknown as {
    shownThreads?: Map<string, number>;
  };
  return internals.shownThreads?.get(threadId) ?? 0;
}

/** Drive a real store backlog, then run the component's real shown effect.
 *  The immediate publish is observable behavior, not a mocked method call. */
export function probeShownCatchup(
  surface: "chat" | "helper" | "hydra",
  threadId: string,
): {
  beforeShow: number;
  afterShow: number;
  shownWhileMounted: number;
  shownAfterCleanup: number;
} {
  hydrateStreaming(threadId);
  let notifications = 0;
  const unsubscribe = clientStore.subscribe(() => {
    notifications += 1;
  });
  clientStore.onBridgeEvent({
    type: "turn-chunk",
    threadId,
    turnId: `u-${threadId}`,
    seq: 1,
    delta: "x",
    rev: 2,
  });
  const beforeShow = notifications;
  const cleanup = surface === "chat"
    ? renderChatShown(threadId)
    : surface === "helper"
      ? renderHelperShown(threadId)
      : renderHydraShown([threadId]);
  const afterShow = notifications;
  const shownWhileMounted = shownCount(threadId);
  cleanup();
  const shownAfterCleanup = shownCount(threadId);
  unsubscribe();
  return { beforeShow, afterShow, shownWhileMounted, shownAfterCleanup };
}

/** Hidden retained columns must not count as shown; activating them must
 *  register through the same production effect. */
export function probeColumnActiveGate(
  surface: "chat" | "helper",
  threadId: string,
): {
  hiddenShown: number;
  activeShown: number;
  afterCleanup: number;
} {
  hydrateStreaming(threadId);
  if (surface === "chat") renderChatShown(threadId, false);
  else renderHelperShown(threadId, false);
  const hiddenShown = shownCount(threadId);
  const cleanup = surface === "chat"
    ? renderChatShown(threadId, true)
    : renderHelperShown(threadId, true);
  const activeShown = shownCount(threadId);
  cleanup();
  return { hiddenShown, activeShown, afterCleanup: shownCount(threadId) };
}

function collectElements(
  node: unknown,
  predicate: (element: { type?: unknown; props?: Record<string, unknown> }) => boolean,
  out: Array<{ type?: unknown; props?: Record<string, unknown> }>,
): void {
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, predicate, out);
    return;
  }
  if (!node || typeof node !== "object") return;
  const element = node as {
    type?: unknown;
    props?: Record<string, unknown> & { children?: unknown };
  };
  if (predicate(element)) out.push(element);
  collectElements(element.props?.children, predicate, out);
}

function classIncludes(element: { props?: Record<string, unknown> }, token: string): boolean {
  return String(element.props?.className ?? "").split(/\s+/).includes(token);
}

/** Shared More-controls and Toolbox state must belong to the active column
 *  only; hidden retained columns cannot render or activate those popovers. */
export function probeHiddenSharedChrome(threadId = "t-hidden-chrome"): {
  hiddenMoreMenus: number;
  hiddenToolboxPops: number;
  hiddenMoreDisabled: boolean;
  hiddenToolboxDisabled: boolean;
} {
  reset();
  const th = thread(threadId);
  const tree = ChatView({
    ...chatProps(th),
    active: false,
    topControlsExpanded: true,
    placement: { dock: null, toolboxOpen: true, toolboxTab: "outputs", prefersDocked: true },
    onPlacement: () => {},
    onSetTopControlsExpanded: () => {},
  });
  const placement = { dock: null, toolboxOpen: true, toolboxTab: "outputs", prefersDocked: true } as const;
  const g = globalThis as Record<string, unknown>;
  const hadWindow = Object.prototype.hasOwnProperty.call(g, "window");
  const oldWindow = g.window;
  g.window = {
    tivano: {
      platform: "win32",
      invoke: () => Promise.resolve({}),
      onEvent: () => () => {},
    },
  };
  let toolboxTree: unknown;
  try {
    toolboxTree = ToolboxPanel({
      thread: th,
      active: false,
      placement,
      onPlacement: () => {},
      refreshKey: "0",
    });
  } finally {
    if (hadWindow) g.window = oldWindow;
    else delete g.window;
  }
  const moreMenus: Array<{ props?: Record<string, unknown> }> = [];
  const toolboxPops: Array<{ props?: Record<string, unknown> }> = [];
  const moreButtons: Array<{ props?: Record<string, unknown> }> = [];
  const toolboxButtons: Array<{ props?: Record<string, unknown> }> = [];
  collectElements(tree, (el) => classIncludes(el, "more-controls-menu"), moreMenus);
  collectElements(toolboxTree, (el) => classIncludes(el, "toolbox-pop"), toolboxPops);
  collectElements(tree, (el) => classIncludes(el, "more-controls-btn"), moreButtons);
  collectElements(toolboxTree, (el) => classIncludes(el, "toolbox-btn"), toolboxButtons);
  return {
    hiddenMoreMenus: moreMenus.length,
    hiddenToolboxPops: toolboxPops.length,
    hiddenMoreDisabled: moreButtons.length === 1 && moreButtons[0]?.props?.disabled === true,
    hiddenToolboxDisabled: toolboxButtons.length === 1 && toolboxButtons[0]?.props?.disabled === true,
  };
}

function collectSettledMarkdown(node: unknown, out: string[]): void {
  if (Array.isArray(node)) {
    for (const child of node) collectSettledMarkdown(child, out);
    return;
  }
  if (!node || typeof node !== "object") return;
  const element = node as {
    type?: unknown;
    props?: { children?: unknown; source?: unknown };
  };
  if (element.type === SettledMarkdown && typeof element.props?.source === "string") {
    out.push(element.props.source);
  }
  collectSettledMarkdown(element.props?.children, out);
}

/** Verify that real chat/helper component trees route settled Markdown
 *  through the memoized production component rather than invoking the whole
 *  renderer inline on every parent render. */
export function probeSettledMarkdownUse(
  surface: "chat" | "helper",
  threadId: string,
  content: string,
): { sources: string[] } {
  reset();
  const done = thread(threadId, {
    messages: [{
      id: "m-settled",
      role: "assistant",
      content,
      status: "done",
      ts: 1,
    }],
  } as Partial<ChatThread>);
  const tree = surface === "chat"
    ? ChatView(chatProps(done))
    : HelperPanel({
        thread: done,
        parentTitle: "parent",
        readOnly: false,
        onDock: () => {},
        onClose: () => {},
      });
  const sources: string[] = [];
  collectSettledMarkdown(tree, sources);
  return { sources };
}

/** Render the same streaming ChatView twice through the production cache
 *  wiring and report whether the second mount received the same coordinator. */
export function probeChatCoordinatorReuse(threadId = "t-main"): {
  firstPresent: boolean;
  sameMap: boolean;
  sameCoordinator: boolean;
} {
  reset();
  clearMdCoordCache();
  const th = streamingThread(threadId);
  const props = chatProps(th);
  ChatView(props);
  const firstMap = mdCoordMapFor(threadId);
  const first = firstMap.get("m1");
  ChatView(props);
  const secondMap = mdCoordMapFor(threadId);
  const second = secondMap.get("m1");
  return {
    firstPresent: first !== undefined,
    sameMap: firstMap === secondMap,
    sameCoordinator: first !== undefined && first === second,
  };
}

/** Drive the exact post-parse callback stored in the production coordinator.
 *  A large first tail takes the deferred-parse path; hidden retained columns
 *  must leave that landing unpublished until the stream's normal publication
 *  cadence, while the active column still repaints immediately. */
export function probeHiddenMarkdownLandedGate(threadId = "t-md-gate"): {
  hiddenCallbackPresent: boolean;
  hiddenDispatchCalls: number;
  activeCallbackPresent: boolean;
  activeDispatchCalls: number;
} {
  const content = `stable\n\n${"tail ".repeat(1100)}`;
  const run = (active: boolean): { callbackPresent: boolean; dispatchCalls: number } => {
    reset();
    clearMdCoordCache();
    const id = `${threadId}-${active ? "active" : "hidden"}`;
    const th = streamingThread(id, content);
    ChatView({ ...chatProps(th), active });
    const coord = mdCoordMapFor(id).get("m1") as
      | ({ onLanded?: () => void } & object)
      | undefined;
    const mdBump = ((globalThis as CaptureState).__p32Reducers ?? []).find(
      (record) => record.initial === 0,
    );
    coord?.onLanded?.();
    return {
      callbackPresent: typeof coord?.onLanded === "function",
      dispatchCalls: mdBump?.calls ?? -1,
    };
  };
  const hidden = run(false);
  const active = run(true);
  return {
    hiddenCallbackPresent: hidden.callbackPresent,
    hiddenDispatchCalls: hidden.dispatchCalls,
    activeCallbackPresent: active.callbackPresent,
    activeDispatchCalls: active.dispatchCalls,
  };
}

type BridgeProbe = {
  invokeCount: number;
  eventCount: number;
  cleanupIsFunction: boolean;
};

/** Run the real checkpoint effect captured from a real ChatView body under a
 *  minimal bridge. The hidden path must return before any IPC registration;
 *  the active path must load once and subscribe once. */
export function probeCheckpointEffectGate(threadId = "t-ckpt-gate"): {
  hidden: BridgeProbe;
  active: BridgeProbe;
} {
  const run = (active: boolean): BridgeProbe => {
    reset();
    const th = thread(threadId);
    ChatView({ ...chatProps(th), active });
    const effect = capturedEffects().find((candidate) =>
      candidate.fn.toString().includes("checkpoints-changed") &&
      candidate.fn.toString().includes("checkpoints:list"));
    if (!effect) throw new Error("checkpoint effect was not captured");
    const g = globalThis as Record<string, unknown>;
    const hadWindow = Object.prototype.hasOwnProperty.call(g, "window");
    const oldWindow = g.window;
    let invokeCount = 0;
    let eventCount = 0;
    g.window = {
      tivano: {
        platform: "win32",
        invoke: () => {
          invokeCount += 1;
          return Promise.resolve([]);
        },
        onEvent: () => {
          eventCount += 1;
          return () => {};
        },
      },
    };
    let cleanup: unknown;
    try {
      cleanup = effect.fn();
    } finally {
      if (hadWindow) g.window = oldWindow;
      else delete g.window;
    }
    return {
      invokeCount,
      eventCount,
      cleanupIsFunction: typeof cleanup === "function",
    };
  };
  return { hidden: run(false), active: run(true) };
}

/** Hidden retained columns pass inert state into their interactive children
 *  and do not create the active-column minimap at all. */
export function probeInteractiveActiveProps(threadId = "t-interactive-gate"): {
  hiddenNewThreadActive: unknown;
  hiddenChimeraActive: unknown;
  hiddenMinimapCount: number;
  activeNewThreadActive: unknown;
  activeChimeraActive: unknown;
  activeMinimapCount: number;
} {
  const casting = {
    batchId: "batch-1",
    rows: [{ id: "row-1", role: "implementer", task: "synthetic task" }],
  };
  const render = (active: boolean) => {
    reset();
    const th = thread(threadId, { chimeraCasting: casting } as Partial<ChatThread>);
    return ChatView({ ...chatProps(th), active });
  };
  const collectByType = (tree: unknown, type: unknown) => {
    const out: Array<{ props?: Record<string, unknown> }> = [];
    collectElements(tree, (el) => el.type === type, out);
    return out;
  };
  const hiddenTree = render(false);
  const activeTree = render(true);
  const hiddenPrompt = collectByType(hiddenTree, NewThreadPrompt);
  const hiddenChimera = collectByType(hiddenTree, ChimeraCastingCard);
  const hiddenMinimap = collectByType(hiddenTree, TimelineMinimap);
  const activePrompt = collectByType(activeTree, NewThreadPrompt);
  const activeChimera = collectByType(activeTree, ChimeraCastingCard);
  const activeMinimap = collectByType(activeTree, TimelineMinimap);
  return {
    hiddenNewThreadActive: hiddenPrompt[0]?.props?.active,
    hiddenChimeraActive: hiddenChimera[0]?.props?.active,
    hiddenMinimapCount: hiddenMinimap.length,
    activeNewThreadActive: activePrompt[0]?.props?.active,
    activeChimeraActive: activeChimera[0]?.props?.active,
    activeMinimapCount: activeMinimap.length,
  };
}

/** Run ChatView's memory-pressure effect registration, emit the real app-
 *  level pressure signal, and report the production cache state afterwards. */
export function probeChatMemoryPressure(threadId = "t-pressure"): {
  effectFound: boolean;
  hadCoordinator: boolean;
  coordinatorDisposed: boolean;
  mapSize: number;
  cacheSize: number;
} {
  reset();
  clearMdCoordCache();
  const th = streamingThread(threadId);
  ChatView(chatProps(th));
  const map = mdCoordMapFor(threadId);
  const coord = map.get("m1");
  const effect = capturedEffects().find((candidate) =>
    candidate.fn.toString().includes("subscribeMemoryPressure"));
  if (!effect) {
    return {
      effectFound: false,
      hadCoordinator: coord !== undefined,
      coordinatorDisposed: coord?.isDisposed ?? false,
      mapSize: map.size,
      cacheSize: mdCoordCacheSize(),
    };
  }
  const cleanup = effect.fn();
  appActivity.emitMemoryPressure(true);
  if (typeof cleanup === "function") cleanup();
  return {
    effectFound: true,
    hadCoordinator: coord !== undefined,
    coordinatorDisposed: coord?.isDisposed ?? false,
    mapSize: map.size,
    cacheSize: mdCoordCacheSize(),
  };
}
