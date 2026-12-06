// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-06.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app

/**
 * P2-32 shallow component harness. The test bundles this file with a tiny
 * React hook stub: invoking a component captures its effects without needing
 * a browser DOM. The assertions run only the shown-timeline effects, while
 * the component bodies still execute their real wiring decisions.
 */
import { clientStore } from "../../src/renderer/client";
import { ChatView } from "../../src/renderer/components/ChatView";
import { HelperPanel } from "../../src/renderer/components/HelperPanel";
import { HydraPanel } from "../../src/renderer/components/HydraPanel";
import type { ChatThread } from "../../src/shared/types";

type CapturedEffect = {
  fn: () => unknown;
  deps?: unknown;
};

type CaptureState = {
  __p32Effects?: CapturedEffect[];
};

export const shownCalls: string[] = [];

clientStore.noteTimelineShown = (threadId: string, shown: boolean) => {
  shownCalls.push(`${shown ? "+" : "-"}${threadId}`);
};

function capturedEffects(): CapturedEffect[] {
  const g = globalThis as CaptureState;
  if (!g.__p32Effects) g.__p32Effects = [];
  return g.__p32Effects;
}

function reset(): void {
  capturedEffects().length = 0;
  shownCalls.length = 0;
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

export function renderChatShown(threadId = "t-main"): () => void {
  reset();
  const th = thread(threadId);
  ChatView({
    thread: th,
    threads: [th],
    projects: [],
    project: null,
    providerLabel: "Mock",
    mode: "mock",
    settings: { theme: "breeze", language: "en", alwaysAllow: [] },
  } as Parameters<typeof ChatView>[0]);
  return runShownEffects();
}

export function renderHelperShown(threadId = "t-help"): () => void {
  reset();
  const th = thread(threadId);
  HelperPanel({
    thread: th,
    parentTitle: "parent",
    readOnly: false,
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
