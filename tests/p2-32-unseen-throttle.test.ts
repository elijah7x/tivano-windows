// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-06.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-32: off-screen stream notification pacing, immediate catch-up when a
// chat is shown again, per-thread streaming-markdown cache reuse, and the
// component wiring that reports visible timelines.

import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClientStore, OFFSCREEN_FLUSH_MS, PANEL_FLUSH_MS } from "../src/renderer/client";
import {
  EMPTY_CHAT_COLUMN_ORDER,
  chatColumnStreamRenderSeq,
  memoryPressureChatColumnOrder,
  nextChatColumnOrder,
  pruneChatColumnOrder,
  retainedChatColumns,
} from "../src/renderer/chatColumns";
import {
  clearMdCoordCache,
  clearMdCoordCacheForMemoryPressure,
  dropMdCoordThread,
  MD_COORD_CACHE_MAX,
  mdCoordCacheSize,
  mdCoordEntry,
  mdCoordMapFor,
  releaseMdCoordThread,
  retainMdCoordThread,
  touchMdCoordThread,
} from "../src/renderer/markdownCoordinatorCache";
import {
  renderMarkdown,
  settledMarkdownPropsEqual,
  StreamingMarkdownCoordinator,
} from "../src/renderer/markdown";
import { changesToggleTransition } from "../src/renderer/components/ThreadChangesTab";
import { chatViewPropsEqual } from "../src/renderer/components/ChatView";
// @ts-expect-error plain .mjs module — tested source of truth for e2e chat selector scoping.
import { visibleChatSelector, wrapChatPage } from "../scripts/chatColumnScope.mjs";
import type { ChatThread, Snapshot } from "../src/shared/types";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

const reactStub = `
const capture = () => {
  if (!globalThis.__p32Effects) globalThis.__p32Effects = [];
  return globalThis.__p32Effects;
};
exports.useEffect = (fn, deps) => capture().push({ fn, deps });
exports.useLayoutEffect = exports.useEffect;
exports.useState = (initial) => [typeof initial === "function" ? initial() : initial, () => {}];
exports.useReducer = (reducer, initial) => {
  if (!globalThis.__p32Reducers) globalThis.__p32Reducers = [];
  const record = { reducer, initial, calls: 0, dispatch: null };
  record.dispatch = () => { record.calls += 1; };
  globalThis.__p32Reducers.push(record);
  return [initial, record.dispatch];
};
exports.useRef = (initial) => ({ current: initial });
exports.useMemo = (fn) => fn();
exports.useCallback = (fn) => fn;
exports.memo = (fn) => fn;
exports.useSyncExternalStore = (_subscribe, getSnapshot) => getSnapshot();
exports.useContext = (context) => context && context.defaultValue;
exports.createContext = (defaultValue) => ({ defaultValue, Provider: { $$typeof: "provider" }, Consumer: { $$typeof: "consumer" } });
exports.createElement = (type, props, ...children) => ({ type, props: { ...(props || {}), children } });
exports.Fragment = Symbol.for("p32.fragment");
exports.StrictMode = Symbol.for("p32.strict");
exports.isValidElement = (value) => !!value && typeof value === "object" && "type" in value && "props" in value;
exports.default = exports;
`;

const jsxStub = `
exports.jsx = (type, props) => ({ type, props });
exports.jsxs = exports.jsx;
exports.Fragment = Symbol.for("p32.fragment");
`;


const xtermStub = `
class Terminal {
  constructor() { this.options = {}; this.cols = 80; this.rows = 24; }
  loadAddon() {}
  open() {}
  write(_data, cb) { if (cb) cb(); }
  dispose() {}
  clear() {}
  reset() {}
  onData() { return { dispose() {} }; }
  onResize() { return { dispose() {} }; }
}
class FitAddon { fit() {} }
exports.Terminal = Terminal;
exports.FitAddon = FitAddon;
`;

const harnessBundle = (await build({
  entryPoints: [join(root, "tests/helpers/p2-32-component-harness.ts")],
  bundle: true,
  format: "cjs",
  platform: "node",
  write: false,
  logLevel: "silent",
  plugins: [{
    name: "p2-32-react-shallow-stub",
    setup(build) {
      build.onResolve({ filter: new RegExp("^@xterm/(?:xterm|addon-fit)$") }, (args) => ({
        path: args.path,
        namespace: "p2-32-xterm",
      }));
      build.onLoad({ filter: /.*/, namespace: "p2-32-xterm" }, () => ({
        contents: xtermStub,
        loader: "js",
      }));
      build.onResolve({ filter: /^react(?:\/jsx-runtime)?$/ }, (args) => ({
        path: args.path,
        namespace: "p2-32-react",
      }));
      build.onLoad({ filter: /.*/, namespace: "p2-32-react" }, (args) => ({
        contents: args.path === "react/jsx-runtime" ? jsxStub : reactStub,
        loader: "js",
      }));
    },
  }],
})).outputFiles[0]!.text;

type HarnessExports = {
  probeShownCatchup(surface: "chat" | "helper" | "hydra", threadId: string): {
    beforeShow: number;
    afterShow: number;
    shownWhileMounted: number;
    shownAfterCleanup: number;
  };
  probeChatCoordinatorReuse(threadId?: string): {
    firstPresent: boolean;
    sameMap: boolean;
    sameCoordinator: boolean;
  };
  probeHiddenMarkdownLandedGate(threadId?: string): {
    hiddenCallbackPresent: boolean;
    hiddenDispatchCalls: number;
    activeCallbackPresent: boolean;
    activeDispatchCalls: number;
  };
  probeChatMemoryPressure(threadId?: string): {
    effectFound: boolean;
    hadCoordinator: boolean;
    coordinatorDisposed: boolean;
    mapSize: number;
    cacheSize: number;
  };
  probeColumnActiveGate(surface: "chat" | "helper", threadId: string): {
    hiddenShown: number;
    activeShown: number;
    afterCleanup: number;
  };
  probeSettledMarkdownUse(surface: "chat" | "helper", threadId: string, content: string): {
    sources: string[];
  };
  probeHiddenSharedChrome(threadId?: string): {
    hiddenMoreMenus: number;
    hiddenToolboxPops: number;
    hiddenMoreDisabled: boolean;
    hiddenToolboxDisabled: boolean;
  };
  probeCheckpointEffectGate(threadId?: string): {
    hidden: { invokeCount: number; eventCount: number; cleanupIsFunction: boolean };
    active: { invokeCount: number; eventCount: number; cleanupIsFunction: boolean };
  };
  probeInteractiveActiveProps(threadId?: string): {
    hiddenNewThreadActive: unknown;
    hiddenChimeraActive: unknown;
    hiddenMinimapCount: number;
    activeNewThreadActive: unknown;
    activeChimeraActive: unknown;
    activeMinimapCount: number;
  };
};

const sandbox = {
  module: { exports: {} as Record<string, unknown> },
  exports: {},
  console,
  performance,
  URL,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  queueMicrotask,
  TextEncoder,
  TextDecoder,
  crypto,
};
runInNewContext(harnessBundle, sandbox, { timeout: 5000 });
const harness = sandbox.module.exports as unknown as HarnessExports;

function makeSnap(rev: number, threads: ChatThread[], selectedThreadId: string | null): Snapshot {
  return {
    projects: [],
    threads,
    settings: { theme: "breeze", language: "en", alwaysAllow: [] },
    selectedThreadId,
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
    rev,
    tokenActivity: {},
  };
}

function streamingThread(id: string, turnId: string, msgId: string): ChatThread {
  return {
    id,
    projectId: null,
    title: id,
    createdAt: 1,
    updatedAt: 1,
    sessionGrants: [],
    messages: [{
      id: msgId,
      role: "assistant",
      content: "",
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
      assistantMessageId: msgId,
    },
  };
}

function chunk(threadId: string, turnId: string, seq: number, delta: string, rev: number) {
  return { type: "turn-chunk" as const, threadId, turnId, seq, delta, rev };
}

function countLinkAnchors(node: unknown): number {
  if (Array.isArray(node)) return node.reduce((n, child) => n + countLinkAnchors(child), 0);
  if (!node || typeof node !== "object") return 0;
  const element = node as {
    type?: unknown;
    props?: { children?: unknown };
  };
  return (element.type === "a" ? 1 : 0) + countLinkAnchors(element.props?.children);
}

afterEach(() => {
  vi.useRealTimers();
  clearMdCoordCache();
});

describe("P2-32 ClientStore unseen-stream pacing", () => {
  it("coalesces 200 off-screen chunks to one one-second publish, keeps a shown panel at 90ms, and catches up immediately", () => {
    vi.useFakeTimers();
    const active = streamingThread("t-active", "u-active", "m-active");
    const offscreen = streamingThread("t-off", "u-off", "m-off");
    const panel = streamingThread("t-panel", "u-panel", "m-panel");
    const store = new ClientStore(async () => ({}));
    store.hydrate(makeSnap(1, [active, offscreen, panel], "t-active"), store.beginHydration());
    let notifications = 0;
    store.subscribe(() => {
      notifications += 1;
    });

    let rev = 1;
    for (let i = 1; i <= 200; i++) {
      store.onBridgeEvent(chunk("t-off", "u-off", i, "x", ++rev));
    }
    expect(store.thread("t-off")!.messages[0]!.content).toHaveLength(200);
    expect(notifications).toBe(0);
    vi.advanceTimersByTime(OFFSCREEN_FLUSH_MS);
    expect(notifications).toBe(1);

    // A mounted helper/Hydra panel is visible, so it keeps the P2-63 panel
    // cadence rather than dropping to the off-screen one.
    store.noteTimelineShown("t-panel", true);
    for (let i = 1; i <= 20; i++) {
      store.onBridgeEvent(chunk("t-panel", "u-panel", i, "p", ++rev));
    }
    expect(notifications).toBe(1);
    vi.advanceTimersByTime(90);
    expect(notifications).toBe(2);

    // New off-screen backlog flushes the moment the timeline becomes shown;
    // switching back never waits for the next one-second tick.
    for (let i = 201; i <= 220; i++) {
      store.onBridgeEvent(chunk("t-off", "u-off", i, "y", ++rev));
    }
    expect(notifications).toBe(2);
    store.noteTimelineShown("t-off", true);
    expect(notifications).toBe(3);

    // Hiding it again returns future chunks to the one-second cadence.
    store.noteTimelineShown("t-off", false);
    store.onBridgeEvent(chunk("t-off", "u-off", 221, "z", ++rev));
    expect(notifications).toBe(3);
    vi.advanceTimersByTime(OFFSCREEN_FLUSH_MS);
    expect(notifications).toBe(4);
  });

  it("flushes only the newly shown thread's off-screen backlog", () => {
    vi.useFakeTimers();
    const active = streamingThread("t-active-targeted", "u-active-targeted", "m-active-targeted");
    const shownNext = streamingThread("t-shown-targeted", "u-shown-targeted", "m-shown-targeted");
    const stillHidden = streamingThread("t-hidden-targeted", "u-hidden-targeted", "m-hidden-targeted");
    const store = new ClientStore(async () => ({}));
    store.hydrate(makeSnap(1, [active, shownNext, stillHidden], active.id), store.beginHydration());
    let notifications = 0;
    store.subscribe(() => {
      notifications += 1;
    });

    store.onBridgeEvent(chunk(shownNext.id, "u-shown-targeted", 1, "shown", 2));
    store.onBridgeEvent(chunk(stillHidden.id, "u-hidden-targeted", 1, "hidden", 3));
    expect(notifications).toBe(0);

    store.noteTimelineShown(shownNext.id, true);
    expect(notifications).toBe(1);
    expect(store.threadRenderSeq(shownNext.id)).toBe(1);
    expect(store.threadRenderSeq(stillHidden.id)).toBe(0);

    vi.advanceTimersByTime(OFFSCREEN_FLUSH_MS);
    expect(notifications).toBe(2);
    expect(store.threadRenderSeq(stillHidden.id)).toBe(1);
  });

  it("does not expose hidden stream mutations through an unrelated visible publish", () => {
    vi.useFakeTimers();
    const active = streamingThread("t-active-vis", "u-active-vis", "m-active-vis");
    const offscreen = streamingThread("t-off-vis", "u-off-vis", "m-off-vis");
    const store = new ClientStore(async () => ({}));
    store.hydrate(makeSnap(1, [active, offscreen], active.id), store.beginHydration());
    let notifications = 0;
    store.subscribe(() => {
      notifications += 1;
    });

    store.onBridgeEvent(chunk(offscreen.id, "u-off-vis", 1, "hidden", 2));
    expect(notifications).toBe(0);
    expect(store.threadRenderSeq(offscreen.id)).toBe(0);

    // The visible chat may publish every chunk. That publish updates the
    // shell, but the hidden column's controlled render input must remain
    // unchanged until its own one-second publication.
    store.onBridgeEvent(chunk(active.id, "u-active-vis", 1, "visible", 3));
    expect(notifications).toBe(1);
    expect(store.threadRenderSeq(active.id)).toBe(1);
    expect(store.threadRenderSeq(offscreen.id)).toBe(0);

    vi.advanceTimersByTime(OFFSCREEN_FLUSH_MS);
    expect(notifications).toBe(2);
    expect(store.threadRenderSeq(offscreen.id)).toBe(1);
  });

  it("coalesces running full-thread activity updates for off-screen threads", () => {
    vi.useFakeTimers();
    const active = streamingThread("t-active-full", "u-active-full", "m-active-full");
    const offscreen = streamingThread("t-off-full", "u-off-full", "m-off-full");
    const store = new ClientStore(async () => ({}));
    store.hydrate(makeSnap(1, [active, offscreen], active.id), store.beginHydration());
    let notifications = 0;
    store.subscribe(() => {
      notifications += 1;
    });

    // Reasoning/tool/plan/usage activity is carried by thread-updated rather
    // than turn-chunk on the real Codex path. Off-screen running threads use
    // the same one-second publication surface as text chunks.
    for (let rev = 2; rev <= 12; rev++) {
      store.onBridgeEvent({
        type: "thread-updated",
        thread: { ...offscreen, updatedAt: rev },
        rev,
      });
    }
    expect(notifications).toBe(0);
    expect(store.threadRenderSeq(offscreen.id)).toBe(0);
    vi.advanceTimersByTime(OFFSCREEN_FLUSH_MS);
    expect(notifications).toBe(1);
    expect(store.threadRenderSeq(offscreen.id)).toBe(1);
    expect(store.thread(offscreen.id)!.updatedAt).toBe(12);
  });

  it("does not stack a second renderer deferral on main-paced chunks", () => {
    vi.useFakeTimers();
    const active = streamingThread("t-active-paced", "u-active-paced", "m-active-paced");
    const offscreen = streamingThread("t-off-paced", "u-off-paced", "m-off-paced");
    const panel = streamingThread("t-panel-paced", "u-panel-paced", "m-panel-paced");
    const store = new ClientStore(async () => ({}));
    store.hydrate(makeSnap(1, [active, offscreen, panel], active.id), store.beginHydration());
    let notifications = 0;
    store.subscribe(() => {
      notifications += 1;
    });

    // Main already held this off-screen flush for one second: publishing it
    // immediately keeps the end-to-end cadence at one second instead of two.
    store.onBridgeEvent({
      ...chunk(offscreen.id, "u-off-paced", 1, "", 2),
      content: "one second",
      paceMs: OFFSCREEN_FLUSH_MS,
    });
    expect(notifications).toBe(1);

    // A raw rapid delta still proves the renderer fallback exists for any
    // future unpaced bridge.
    store.onBridgeEvent(chunk(offscreen.id, "u-off-paced", 2, "raw", 3));
    expect(notifications).toBe(1);
    vi.advanceTimersByTime(OFFSCREEN_FLUSH_MS);
    expect(notifications).toBe(2);

    // Visible panels use the same rule at 90 ms: main-paced panel events
    // publish on arrival; only unpaced bursts take the renderer fallback.
    store.noteTimelineShown(panel.id, true);
    store.onBridgeEvent({
      ...chunk(panel.id, "u-panel-paced", 1, "", 4),
      content: "panel paced",
      paceMs: PANEL_FLUSH_MS,
    });
    expect(notifications).toBe(3);
    store.onBridgeEvent(chunk(panel.id, "u-panel-paced", 2, "raw", 5));
    expect(notifications).toBe(3);
    vi.advanceTimersByTime(PANEL_FLUSH_MS);
    expect(notifications).toBe(4);
  });

  it("flushes an off-screen backlog with an immediate non-chunk event without a stale timer republish", () => {
    vi.useFakeTimers();
    const active = streamingThread("t-active-status", "u-active-status", "m-active-status");
    const offscreen = streamingThread("t-off-status", "u-off-status", "m-off-status");
    const store = new ClientStore(async () => ({}));
    store.hydrate(makeSnap(1, [active, offscreen], active.id), store.beginHydration());
    let notifications = 0;
    store.subscribe(() => {
      notifications += 1;
    });

    store.onBridgeEvent(chunk(offscreen.id, "u-off-status", 1, "backlog", 2));
    store.onBridgeEvent(chunk(offscreen.id, "u-off-status", 2, " more", 3));
    expect(notifications).toBe(0);

    store.onBridgeEvent({
      type: "turn-status",
      threadId: offscreen.id,
      turnId: "u-off-status",
      status: "done",
      rev: 4,
    });
    expect(notifications).toBe(1);
    expect(store.thread(offscreen.id)!.messages[0]!.content).toBe("backlog more");

    vi.advanceTimersByTime(OFFSCREEN_FLUSH_MS * 2);
    expect(notifications).toBe(1);
  });
});

describe("P2-32 streaming markdown coordinator cache", () => {
  it("gates deferred parse landing repaints to the active column", () => {
    const probe = harness.probeHiddenMarkdownLandedGate();
    expect(probe.hiddenCallbackPresent).toBe(true);
    expect(probe.activeCallbackPresent).toBe(true);
    expect(probe.hiddenDispatchCalls).toBe(0);
    expect(probe.activeDispatchCalls).toBe(1);
  });

  it("reuses a thread's coordinator across remounts and replaces disposed state after memory pressure", () => {
    clearMdCoordCache();
    const firstMap = mdCoordMapFor("t-a");
    expect(mdCoordMapFor("t-a")).toBe(firstMap);
    let landed = 0;
    const first = mdCoordEntry(firstMap, "m1", () => landed++);
    expect(mdCoordEntry(firstMap, "m1", () => landed++)).toBe(first);

    // Memory pressure empties parse state but keeps the mounted map shell,
    // so a remounted ChatView does not lose its memoized map identity.
    clearMdCoordCacheForMemoryPressure();
    expect(mdCoordMapFor("t-a")).toBe(firstMap);
    expect(firstMap.size).toBe(0);
    const replacement = mdCoordEntry(firstMap, "m1", () => landed++);
    expect(replacement).not.toBe(first);
    expect(first.isDisposed).toBe(true);
  });

  it("evicts only the least-recently-used thread beyond the small cache cap", () => {
    clearMdCoordCache();
    const maps = new Map<string, Map<string, StreamingMarkdownCoordinator>>();
    for (const id of ["t-a", "t-b", "t-c", "t-d"]) {
      maps.set(id, mdCoordMapFor(id));
      touchMdCoordThread(id);
    }
    const evictedCoord = mdCoordEntry(maps.get("t-b")!, "m", () => {});
    // Refresh t-a, then commit a fifth thread: t-b is now the oldest entry.
    expect(mdCoordMapFor("t-a")).toBe(maps.get("t-a"));
    touchMdCoordThread("t-a");
    mdCoordMapFor("t-e");
    touchMdCoordThread("t-e");
    expect(mdCoordCacheSize()).toBe(MD_COORD_CACHE_MAX);
    expect(evictedCoord.isDisposed).toBe(true);
    expect(mdCoordMapFor("t-a")).toBe(maps.get("t-a"));
    expect(mdCoordMapFor("t-c")).toBe(maps.get("t-c"));
    expect(mdCoordMapFor("t-b")).not.toBe(maps.get("t-b"));
  });

  it("keeps an evicted mounted map registered through StrictMode effect replay, memory pressure, thread drop and release", () => {
    clearMdCoordCache();
    const strictMap = mdCoordMapFor("t-strict");
    // React StrictMode replays mount effects as retain -> release -> retain;
    // the net single live reference must survive the replay without dropping
    // the map or double-freeing it on the final cleanup.
    retainMdCoordThread("t-strict", strictMap);
    releaseMdCoordThread("t-strict", strictMap);
    retainMdCoordThread("t-strict", strictMap);
    touchMdCoordThread("t-strict");
    let coord = mdCoordEntry(strictMap, "m1", () => {});

    // Four newer threads push the still-mounted column out of the small LRU.
    for (const id of ["t-b", "t-c", "t-d", "t-e"]) {
      mdCoordMapFor(id);
      touchMdCoordThread(id);
    }
    expect(mdCoordCacheSize()).toBe(MD_COORD_CACHE_MAX);
    expect(coord.isDisposed).toBe(false);

    // Memory pressure reaches even pinned maps no longer present in the LRU,
    // but keeps the mounted map shell and thread registration alive.
    clearMdCoordCacheForMemoryPressure();
    expect(coord.isDisposed).toBe(true);
    expect(strictMap.size).toBe(0);
    coord = mdCoordEntry(strictMap, "m1", () => {});
    expect(coord.isDisposed).toBe(false);

    // Thread removal wins over retention and disposes the live replacement;
    // the later component cleanup tolerates the already-unregistered shell.
    dropMdCoordThread("t-strict");
    expect(coord.isDisposed).toBe(true);
    releaseMdCoordThread("t-strict", strictMap);
    expect(mdCoordMapFor("t-strict")).not.toBe(strictMap);
  });

  it("disposes an evicted pinned map when its final mounted column releases it", () => {
    clearMdCoordCache();
    const hiddenMap = mdCoordMapFor("t-hidden");
    retainMdCoordThread("t-hidden", hiddenMap);
    touchMdCoordThread("t-hidden");
    const coord = mdCoordEntry(hiddenMap, "m1", () => {});
    for (const id of ["t-b", "t-c", "t-d", "t-e"]) {
      mdCoordMapFor(id);
      touchMdCoordThread(id);
    }
    // The hidden map is outside the LRU but pinned, so eviction itself is not
    // disposal. Releasing its last mounted column is the ownership boundary.
    expect(coord.isDisposed).toBe(false);
    releaseMdCoordThread("t-hidden", hiddenMap);
    expect(coord.isDisposed).toBe(true);
    expect(mdCoordMapFor("t-hidden")).not.toBe(hiddenMap);
  });

  it("keeps a long link paragraph's stable leading nodes reused across appended stream chunks", () => {
    const longLinkParagraph =
      "Leading [reference](https://example.com/reference) " +
      "with [long link](https://example.com/a-very-long-link-path?x=1) and prose words ".repeat(80) +
      "\n\n";
    let text = longLinkParagraph + "second finalized paragraph\n\ntail";
    const coord = new StreamingMarkdownCoordinator(() => {}, (fn) => fn());
    const firstNodes = coord.parse(text, undefined, null)!;
    expect(firstNodes.length).toBeGreaterThan(1);
    const timings: number[] = [];
    let nodes = firstNodes;
    for (let i = 0; i < 24; i++) {
      text += ` chunk-${i}`;
      const started = performance.now();
      nodes = coord.parse(text, undefined, null)!;
      timings.push(performance.now() - started);
      // The finalized long-link paragraph is element-identical; only the
      // open tail is parsed again for each appended chunk.
      expect(nodes[0]).toBe(firstNodes[0]);
    }
    const maxMs = Math.max(...timings);
    const totalMs = timings.reduce((a, b) => a + b, 0);
    console.log(`P2-32_METRICS ${JSON.stringify({
      linkParagraphChars: longLinkParagraph.length,
      appendedChunks: 24,
      totalParseMs: Number(totalMs.toFixed(3)),
      maxParseMs: Number(maxMs.toFixed(3)),
      stableLeadingNodeReused: nodes[0] === firstNodes[0],
    })}`);
  });
});

describe("P2-32 settled long-link rendering", () => {
  it("keeps a finished long-link paragraph anchored, cached and memo-gated across repeat conversation renders", () => {
    const longLinkParagraph =
      "Leading prose [long link](https://example.com/a-very-long-link-path?x=1) with trailing words ".repeat(80);
    const source = `${longLinkParagraph}\n\nsettled following paragraph`;
    const labels = { copy: "Copy", copied: "Copied" };
    const first = renderMarkdown(source, labels);
    const anchors = countLinkAnchors(first);
    expect(anchors).toBe(80);

    const timings: number[] = [];
    for (let i = 0; i < 60; i++) {
      const started = performance.now();
      const again = renderMarkdown(source, { copy: "Copy", copied: "Copied" });
      timings.push(performance.now() - started);
      // The settled cache returns the identical node array, and the memo
      // gate below keeps even that lookup/reconciliation off unrelated
      // conversation renders once the component is mounted.
      expect(again).toBe(first);
    }
    expect(settledMarkdownPropsEqual(
      { source, labels },
      { source, labels: { copy: "Copy", copied: "Copied" } },
    )).toBe(true);
    expect(settledMarkdownPropsEqual(
      { source, labels },
      { source: `${source} `, labels },
    )).toBe(false);
    expect(settledMarkdownPropsEqual(
      { source, labels },
      { source, labels: { copy: "Copy", copied: "Different" } },
    )).toBe(false);

    const maxMs = Math.max(...timings);
    const totalMs = timings.reduce((a, b) => a + b, 0);
    console.log(`P2-32_METRICS ${JSON.stringify({
      settledLinkParagraphChars: longLinkParagraph.length,
      settledAnchors: anchors,
      repeatConversationRenders: timings.length,
      totalSettledLookupMs: Number(totalMs.toFixed(3)),
      maxSettledLookupMs: Number(maxMs.toFixed(3)),
      settledNodeArrayReused: true,
      memoGate: true,
    })}`);
  });
});

describe("P2-32 retained chat columns", () => {
  it("keeps mount order stable across reselection, bounds retention by recent use, drops removed or archived hidden columns, and shrinks under memory pressure", () => {
    let state = EMPTY_CHAT_COLUMN_ORDER;
    state = nextChatColumnOrder(state, "t-a");
    state = nextChatColumnOrder(state, "t-b");
    state = nextChatColumnOrder(state, "t-c");
    expect(state.order).toEqual(["t-a", "t-b", "t-c"]);
    state = nextChatColumnOrder(state, "t-b");
    // Chromium resets a scrollable subtree's layout state when React moves it
    // among siblings. Reselection must therefore update only LRU eviction
    // order, never the DOM/mount order.
    expect(state.order).toEqual(["t-a", "t-b", "t-c"]);
    expect(state.recent).toEqual(["t-b", "t-c", "t-a"]);
    for (let i = 0; i < 20; i++) state = nextChatColumnOrder(state, `t-extra-${i}`);
    expect(state.order).toHaveLength(9);
    expect(state.recent[0]).toBe("t-extra-19");
    expect(new Set(state.order).size).toBe(state.order.length);

    const threads = [
      streamingThread("t-active", "u-a", "m-a"),
      streamingThread("t-hidden", "u-h", "m-h"),
      { ...streamingThread("t-archived", "u-ar", "m-ar"), isArchived: true },
    ];
    const retained = retainedChatColumns(threads, "t-active", {
      order: ["t-active", "t-hidden", "t-archived", "t-deleted"],
      recent: ["t-active", "t-hidden", "t-archived", "t-deleted"],
    });
    expect(retained.map((thread) => thread.id)).toEqual(["t-active", "t-hidden"]);

    const pressure = {
      order: ["a", "b", "c", "d"],
      recent: ["d", "c", "b", "a"],
    };
    expect(memoryPressureChatColumnOrder(pressure, false).order).toEqual(["b", "c", "d"]);
    expect(memoryPressureChatColumnOrder(pressure, true).order).toEqual(["d"]);

    const fullIds = Array.from({ length: 9 }, (_, i) => `t-full-${i}`);
    const fullThreads = [...fullIds, "t-new-active"].map((id) =>
      streamingThread(id, `u-${id}`, `m-${id}`),
    );
    const firstPaint = retainedChatColumns(fullThreads, "t-new-active", {
      order: fullIds,
      recent: [...fullIds].reverse(),
    });
    expect(firstPaint.some((thread) => thread.id === "t-new-active")).toBe(true);
    expect(firstPaint).toHaveLength(9);
  });

  it("prunes deleted and inactive archived columns before they can evict live columns", () => {
    const live = streamingThread("live", "u-live", "m-live");
    const archived = { ...streamingThread("archived", "u-archived", "m-archived"), isArchived: true };
    const state = {
      order: ["dead-1", "archived", "live", "dead-2"],
      recent: ["live", "dead-2", "archived", "dead-1"],
    };
    expect(pruneChatColumnOrder(state, [live, archived], "live")).toEqual({
      order: ["live"],
      recent: ["live"],
    });
    expect(pruneChatColumnOrder(state, [live, archived], "archived").order).toEqual([
      "archived",
      "live",
    ]);
  });

  it("swallows changes-toggle transitions consumed by a hidden retained column without replaying them on reactivation", () => {
    expect(changesToggleTransition(1, 2, true)).toEqual({ lastSeq: 2, toggle: true });

    const hiddenConsumption = changesToggleTransition(1, 2, false);
    expect(hiddenConsumption).toEqual({ lastSeq: 2, toggle: false });
    expect(changesToggleTransition(hiddenConsumption.lastSeq, 2, true)).toEqual({
      lastSeq: 2,
      toggle: false,
    });
    expect(changesToggleTransition(hiddenConsumption.lastSeq, 3, true)).toEqual({
      lastSeq: 3,
      toggle: true,
    });

    const appSource = readFileSync(join(root, "src/renderer/app.tsx"), "utf8");
    expect(appSource).toContain("changesToggleSeq={changesToggleSeq}");
    expect(appSource).not.toContain("changesToggleSeq={active ? changesToggleSeq : 0}");
    expect(readFileSync(join(root, "src/renderer/components/ChatView.tsx"), "utf8")).toContain(
      "toggleSeq={props.changesToggleSeq} active={columnActive}",
    );
  });
});

describe("P2-32 E2E visible-column selector scoping", () => {
  it("wraps chat-owned Playwright selectors and every standalone suite launch", () => {
    expect(visibleChatSelector(".timeline")).toBe(".timeline:visible");
    expect(visibleChatSelector(".sidebar")).toBe(".sidebar");
    expect(visibleChatSelector(".timeline, .composer textarea")).toBe(
      ".timeline:visible, .composer textarea:visible",
    );

    const calls: string[] = [];
    const locator = {
      locator(selector: string) {
        calls.push(`nested:${selector}`);
        return { selector };
      },
    };
    const page = {
      locator(selector: string) {
        calls.push(`page:${selector}`);
        return locator;
      },
      waitForSelector(selector: string, options?: { state?: string }) {
        calls.push(`wait:${selector}:${options?.state ?? "default"}`);
        return Promise.resolve(null);
      },
    };
    const wrapped = wrapChatPage(page);
    wrapped.locator(".timeline").locator(".msg");
    void wrapped.waitForSelector(".composer textarea");
    void wrapped.waitForSelector(".composer textarea", { state: "detached" });
    expect(calls).toEqual([
      "page:.timeline:visible",
      "nested:.msg:visible",
      "wait:.composer textarea:visible:default",
      "wait:.composer textarea:detached",
    ]);

    const e2eSource = readFileSync(join(root, "scripts/e2e.mjs"), "utf8");
    expect(e2eSource).toContain('import { wrapChatElectronApp } from "./chatColumnScope.mjs";');
    expect(
      (e2eSource.match(/app: wrapChatElectronApp\(app\)/g) ?? []).length,
    ).toBeGreaterThanOrEqual(2);
    for (const file of [
      "offHelperInteractionChecks.mjs",
      "p253ChromeChecks.mjs",
      "p269ReplyHealChecks.mjs",
      "p279ChimeraChecks.mjs",
      "scrollFollowChecks.mjs",
      "toolboxPanelChecks.mjs",
      "welcomeChecks.mjs",
    ]) {
      const source = readFileSync(join(root, "scripts", file), "utf8");
      expect(source, file).toContain("./chatColumnScope.mjs");
      expect(source, file).toContain("app: wrapChatElectronApp(app)");
    }
    expect(readFileSync(join(root, "scripts/p253ChromeChecks.mjs"), "utf8")).toContain(
      '.chat[data-column-active="true"]',
    );
    expect(readFileSync(join(root, "scripts/scrollFollowChecks.mjs"), "utf8")).toContain(
      '.chat[data-column-active="true"] .history-pill',
    );
  });
});

describe("P2-32 component shown-timeline wiring", () => {
  it.each([
    ["chat", "t-main"],
    ["helper", "t-help"],
  ] as const)("%s flushes a real off-screen backlog immediately when mounted and unmarks on cleanup", (surface, threadId) => {
    const probe = harness.probeShownCatchup(surface, threadId);
    expect(probe.beforeShow).toBe(0);
    expect(probe.afterShow).toBe(1);
    expect(probe.shownWhileMounted).toBe(1);
    expect(probe.shownAfterCleanup).toBe(0);
  });

  it("Hydra status rows do not mark their heads' full timelines shown", () => {
    const probe = harness.probeShownCatchup("hydra", "t-head-status-only");
    expect(probe.beforeShow).toBe(0);
    expect(probe.afterShow).toBe(0);
    expect(probe.shownWhileMounted).toBe(0);
    expect(probe.shownAfterCleanup).toBe(0);
  });

  it.each([
    ["chat", "t-column-chat"],
    ["helper", "t-column-helper"],
  ] as const)("%s hidden retained column stays unshown and activation registers exactly once", (surface, threadId) => {
    expect(harness.probeColumnActiveGate(surface, threadId)).toEqual({
      hiddenShown: 0,
      activeShown: 1,
      afterCleanup: 0,
    });
  });

  it.each([
    ["chat", "t-settled-chat"],
    ["helper", "t-settled-helper"],
  ] as const)("%s routes settled long-link markdown through the memoized production component", (surface, threadId) => {
    const content = "Prose [long link](https://example.com/a-very-long-link-path?x=1) tail";
    const probe = harness.probeSettledMarkdownUse(surface, threadId, content);
    expect(probe.sources).toContain(content);
  });

  it("hidden retained columns suppress shared More-controls and Toolbox popovers", () => {
    expect(harness.probeHiddenSharedChrome("t-hidden-chrome")).toEqual({
      hiddenMoreMenus: 0,
      hiddenToolboxPops: 0,
      hiddenMoreDisabled: true,
      hiddenToolboxDisabled: true,
    });
  });

  it("includes dependent helper and Hydra sequences in active-column invalidation only", () => {
    const parent = streamingThread("t-parent-render", "u-parent", "m-parent");
    const helper: ChatThread = {
      ...streamingThread("t-helper-render", "u-helper", "m-helper"),
      parentThreadId: parent.id,
    };
    const head = {
      ...streamingThread("t-head-render", "u-head", "m-head"),
      hydraHead: {
        leadId: parent.id,
        headIndex: 0,
        name: "Relay",
        task: "stream child updates",
        batchId: "batch-render",
        status: "running",
      },
    } as ChatThread;
    const unrelated = streamingThread("t-unrelated-render", "u-unrelated", "m-unrelated");
    const threads = [parent, helper, head, unrelated];
    const seqs = new Map([
      [parent.id, 3],
      [helper.id, 5],
      [head.id, 7],
      [unrelated.id, 11],
    ]);
    const seqFor = (id: string) => seqs.get(id) ?? 0;

    expect(chatColumnStreamRenderSeq(threads, parent.id, seqFor, true)).toBe(15);
    expect(chatColumnStreamRenderSeq(threads, parent.id, seqFor, true, (id) => id !== helper.id)).toBe(10);
    expect(chatColumnStreamRenderSeq(threads, parent.id, seqFor, false)).toBe(3);

    const hiddenBefore = chatColumnStreamRenderSeq(threads, parent.id, seqFor, false);
    const activeBefore = chatColumnStreamRenderSeq(threads, parent.id, seqFor, true);
    seqs.set(head.id, 8);
    expect(chatColumnStreamRenderSeq(threads, parent.id, seqFor, false)).toBe(hiddenBefore);
    expect(chatColumnStreamRenderSeq(threads, parent.id, seqFor, true)).toBeGreaterThan(activeBefore);
    const afterHeadAdvance = chatColumnStreamRenderSeq(threads, parent.id, seqFor, true);
    seqs.set(unrelated.id, 12);
    expect(chatColumnStreamRenderSeq(threads, parent.id, seqFor, true)).toBe(afterHeadAdvance);

    // Exercise the real ClientStore publication path for the same shapes of
    // events a nested panel receives: stream chunks, approval-carrying full
    // thread updates, and turn-status changes. The active column input moves
    // for the direct child while the hidden-column input stays parent-only.
    vi.useFakeTimers();
    const backgroundHelper: ChatThread = {
      ...streamingThread("t-background-helper-render", "u-background-helper", "m-background-helper"),
      parentThreadId: parent.id,
    };
    const store = new ClientStore(async () => ({}));
    store.hydrate(
      makeSnap(1, [parent, helper, head, backgroundHelper], parent.id),
      store.beginHydration(),
    );
    store.noteTimelineShown(head.id, true);
    store.noteTimelineShown(helper.id, true);
    const columnSeq = (includeDependentPanels: boolean) => chatColumnStreamRenderSeq(
      store.snapshot!.threads,
      parent.id,
      (id) => store.threadRenderSeq(id),
      includeDependentPanels,
      (id) => store.timelineShown(id),
    );
    const streamBase = columnSeq(true);
    const hiddenBase = columnSeq(false);
    store.onBridgeEvent(chunk(head.id, "u-head", 1, "stream", 2));
    expect(columnSeq(true)).toBe(streamBase);
    vi.advanceTimersByTime(PANEL_FLUSH_MS);
    const afterStream = columnSeq(true);
    expect(afterStream).toBeGreaterThan(streamBase);
    expect(columnSeq(false)).toBe(hiddenBase);

    const approvalThread = store.thread(helper.id)!;
    store.onBridgeEvent({
      type: "thread-updated",
      thread: {
        ...approvalThread,
        updatedAt: 3,
        turn: { ...approvalThread.turn!, status: "waiting-approval" as const },
      },
      rev: 3,
    });
    expect(columnSeq(true)).toBe(afterStream);
    vi.advanceTimersByTime(PANEL_FLUSH_MS);
    const afterApproval = columnSeq(true);
    expect(afterApproval).toBeGreaterThan(afterStream);

    store.onBridgeEvent({
      type: "turn-status",
      threadId: head.id,
      turnId: "u-head",
      status: "waiting-approval",
      rev: 4,
    });
    expect(columnSeq(true)).toBeGreaterThan(afterApproval);
    expect(columnSeq(false)).toBe(hiddenBase);

    const beforeBackgroundStatus = columnSeq(true);
    store.onBridgeEvent({
      type: "turn-status",
      threadId: backgroundHelper.id,
      turnId: "u-background-helper",
      status: "waiting-approval",
      rev: 5,
    });
    expect(store.threadRenderSeq(backgroundHelper.id)).toBeGreaterThan(0);
    expect(columnSeq(true)).toBe(beforeBackgroundStatus);

    const appSource = readFileSync(join(root, "src/renderer/app.tsx"), "utf8");
    expect(appSource).toContain("streamRenderSeq={chatColumnStreamRenderSeq(");
    expect(appSource).toContain("(id) => store.threadRenderSeq(id)");
    expect(appSource).toContain("(id) => store.timelineShown(id)");
  });

  it("memoized hidden columns ignore in-place thread mutations until their own publication sequence", () => {
    type Props = Parameters<typeof chatViewPropsEqual>[0];
    const original = streamingThread("t-memo", "u-memo", "m-memo");
    const replacement: ChatThread = { ...original, updatedAt: 99 };
    const base: Props = {
      thread: original,
      threads: [original],
      providerLabel: "Mock",
      mode: "mock",
      active: false,
      streamRenderSeq: 4,
    };

    // Hidden columns may receive a replaced thread-updated object or share an
    // in-place-mutated graph. Neither is a visible change until this thread's
    // own sequence advances.
    expect(chatViewPropsEqual(base, {
      ...base,
      thread: replacement,
      threads: [replacement],
    })).toBe(true);
    expect(chatViewPropsEqual(base, { ...base, streamRenderSeq: 5 })).toBe(false);
    expect(chatViewPropsEqual(base, { ...base, active: true })).toBe(false);

    const activeProps: Props = { ...base, active: true };
    expect(chatViewPropsEqual(activeProps, {
      ...activeProps,
      thread: replacement,
      threads: [replacement],
    })).toBe(false);
  });

  it("executes checkpoint listener wiring only for active columns", () => {
    expect(harness.probeCheckpointEffectGate("t-ckpt-gate")).toEqual({
      hidden: { invokeCount: 0, eventCount: 0, cleanupIsFunction: false },
      active: { invokeCount: 1, eventCount: 1, cleanupIsFunction: true },
    });
  });

  it("passes inactive state into retained interactive children and omits the hidden minimap", () => {
    expect(harness.probeInteractiveActiveProps("t-interactive-gate")).toEqual({
      hiddenNewThreadActive: false,
      hiddenChimeraActive: false,
      hiddenMinimapCount: 0,
      activeNewThreadActive: true,
      activeChimeraActive: true,
      activeMinimapCount: 1,
    });
  });

  it("keeps Hydra auto-panels and checkpoint change listeners active-column-only", () => {
    const chatSource = readFileSync(join(root, "src/renderer/components/ChatView.tsx"), "utf8");
    expect(chatSource).toContain(
      "{columnActive && thread && !thread.hydraHead && popsOn && !hydraPanelHidden && (",
    );
    expect(chatSource).toContain("active={columnActive}");
    expect(chatSource).toContain("if (!threadId || !columnActive) return;");
    expect(chatSource).toContain("}, [threadId, columnActive]);");
    expect(chatSource).toContain("if (!columnActive) return;");
    expect(chatSource).toContain("const el = timelineRef.current;");
    const changesSource = readFileSync(
      join(root, "src/renderer/components/ThreadChangesTab.tsx"),
      "utf8",
    );
    expect(changesSource).toContain("if (unavailable || !active) return;");
    expect(changesSource).toContain("if (!active) setOpen(false);");
    const workingSource = readFileSync(
      join(root, "src/renderer/components/WorkingIndicator.tsx"),
      "utf8",
    );
    expect(workingSource).toContain("columnActive");
  });

  it("ChatView reuses the same streaming markdown coordinator across a remount", () => {
    expect(harness.probeChatCoordinatorReuse("t-main")).toEqual({
      firstPresent: true,
      sameMap: true,
      sameCoordinator: true,
    });
  });

  it("ChatView memory-pressure wiring disposes and clears the thread's coordinator state", () => {
    const probe = harness.probeChatMemoryPressure("t-pressure");
    expect(probe.effectFound).toBe(true);
    expect(probe.hadCoordinator).toBe(true);
    expect(probe.coordinatorDisposed).toBe(true);
    expect(probe.mapSize).toBe(0);
    expect(probe.cacheSize).toBeGreaterThan(0);
  });
});
