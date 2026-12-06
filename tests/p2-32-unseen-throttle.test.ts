// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-06.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-32: off-screen stream notification pacing, immediate catch-up when a
// chat is shown again, per-thread streaming-markdown cache reuse, and the
// component wiring that reports visible timelines.

import { performance } from "node:perf_hooks";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClientStore, OFFSCREEN_FLUSH_MS } from "../src/renderer/client";
import {
  clearMdCoordCache,
  clearMdCoordCacheForMemoryPressure,
  MD_COORD_CACHE_MAX,
  mdCoordCacheSize,
  mdCoordEntry,
  mdCoordMapFor,
} from "../src/renderer/markdownCoordinatorCache";
import { StreamingMarkdownCoordinator } from "../src/renderer/markdown";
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
exports.useReducer = (_reducer, initial) => [initial, () => {}];
exports.useRef = (initial) => ({ current: initial });
exports.useMemo = (fn) => fn();
exports.useCallback = (fn) => fn;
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
  renderChatShown(threadId?: string): () => void;
  renderHelperShown(threadId?: string): () => void;
  renderHydraShown(headIds: string[]): () => void;
  shownCalls: string[];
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
});

describe("P2-32 streaming markdown coordinator cache", () => {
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
    for (const id of ["t-a", "t-b", "t-c", "t-d"]) maps.set(id, mdCoordMapFor(id));
    const evictedCoord = mdCoordEntry(maps.get("t-b")!, "m", () => {});
    // Refresh t-a, then insert a fifth thread: t-b is now the oldest entry.
    expect(mdCoordMapFor("t-a")).toBe(maps.get("t-a"));
    mdCoordMapFor("t-e");
    expect(mdCoordCacheSize()).toBe(MD_COORD_CACHE_MAX);
    expect(evictedCoord.isDisposed).toBe(true);
    expect(mdCoordMapFor("t-a")).toBe(maps.get("t-a"));
    expect(mdCoordMapFor("t-c")).toBe(maps.get("t-c"));
    expect(mdCoordMapFor("t-b")).not.toBe(maps.get("t-b"));
  });

  it("keeps a long link paragraph's stable leading nodes reused across appended stream chunks", () => {
    const longLinkParagraph =
      "Leading [reference](https://example.com/reference) " +
      "with https://example.com/a-very-long-link-path?x=1 and prose words ".repeat(80) +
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

describe("P2-32 component shown-timeline wiring", () => {
  it("ChatView marks its mounted timeline shown and unmarks it on cleanup", () => {
    const cleanup = harness.renderChatShown("t-main");
    expect(harness.shownCalls).toEqual(["+t-main"]);
    cleanup();
    expect(harness.shownCalls).toEqual(["+t-main", "-t-main"]);
  });

  it("HelperPanel marks its helper timeline shown while mounted", () => {
    const cleanup = harness.renderHelperShown("t-help");
    expect(harness.shownCalls).toEqual(["+t-help"]);
    cleanup();
    expect(harness.shownCalls).toEqual(["+t-help", "-t-help"]);
  });

  it("HydraPanel marks every visible head timeline shown while mounted", () => {
    const cleanup = harness.renderHydraShown(["t-head-a", "t-head-b"]);
    expect(harness.shownCalls).toEqual(["+t-head-a", "+t-head-b"]);
    cleanup();
    expect(harness.shownCalls).toEqual(["+t-head-a", "+t-head-b", "-t-head-a", "-t-head-b"]);
  });
});
