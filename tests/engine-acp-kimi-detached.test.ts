// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-91 detached-turn regression tests for the v3.4.0 slices of
// Tivano/Services/Providers/ACPSession+Kimi.swift and
// Tivano/App/Runtime/ThreadRuntime.swift. The peer is the offline synthetic
// fixture: no real CLI, credentials, network or provider data is touched.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { AcpProvider } from "../src/main/acpProvider";
import type { AcpSessionOptions } from "../src/main/acpSession";
import { Store } from "../src/main/store";
import { Engine } from "../src/main/engine";
import { composeProviderAdapters } from "../src/main/providerRegistry";
import { ProjectRuntimePaths } from "../src/main/projectRuntimePaths";

const fixture = fileURLToPath(new URL("./fixtures/acp-opencode.mjs", import.meta.url));
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
function systemEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  if (process.platform === "win32")
    for (const key of ["SystemRoot", "SystemDrive", "windir"])
      if (process.env[key]) env[key] = process.env[key]!;
  return env;
}
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function waitFor<T>(read: () => T | undefined, timeoutMs = 7000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting for detached Kimi turn");
    await sleep(10);
  }
}
function sessionOptions(): AcpSessionOptions {
  return {
    makeSpawnSpec(configuration, args) {
      return {
        executable: configuration.executable,
        args: [fixture, ...args],
        cwd: configuration.workingDirectory,
        env: configuration.environment,
      };
    },
  };
}

interface Rig {
  adapter: AcpProvider;
  engine: Engine;
  store: Store;
  threadId: string;
  backgroundUpdates: string[][];
  thread(): NonNullable<ReturnType<Store["state"]["threads"]["find"]>>;
}

function rig(): Rig {
  const root = tmp("tivano-kimi-detached-root-");
  const wsRoot = tmp("tivano-kimi-detached-ws-");
  const workspace = join(wsRoot, "project");
  const kimiHome = join(wsRoot, "kimi-home");
  const logPath = join(wsRoot, "fake-peer.jsonl");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(kimiHome, { recursive: true });

  const store = new Store(root);
  store.open();
  const paths = new ProjectRuntimePaths([wsRoot], join(root, "grants.json"), root);
  let engine!: Engine;
  const adapter = new AcpProvider({
    provider: "kimi",
    label: "Kimi Code",
    synthetic: true,
    executable: process.execPath,
    clientVersion: "kimi-detached-test",
    environment: {
      ...systemEnv(),
      ACP_FAKE_LOG: logPath,
      ACP_FAKE_PROVIDER: "kimi",
      KIMI_CODE_HOME: kimiHome,
    },
    makeConfiguration: () => ({ launchSpacingMs: 0 }),
    sessionOptions: sessionOptions(),
    lookupBinding: (threadId) => engine.lookupProviderThread(threadId),
    bindThread: (threadId, binding) => engine.bindProviderThread(threadId, binding),
    openDetachedTurn: (threadId) => engine.openDetachedProviderTurn(threadId),
    onBackgroundTasks: (threadId, descriptions) => engine.onProviderBackgroundTasks(threadId, descriptions),
    onSessionExited: (threadId, error, replacementTurnId) => engine.onProviderSessionExited(threadId, error, replacementTurnId),
  });
  const registry = composeProviderAdapters("kimi", [{ id: "kimi", adapter }]);
  engine = new Engine(store, registry, root, "0.0.0-test", paths);
  const { project } = engine.openUserDirectory(workspace);
  const thread = engine.createThread(project.id, "kimi detached", { provider: "kimi" });

  const backgroundUpdates: string[][] = [];
  const originalBackgrounds = engine.onProviderBackgroundTasks.bind(engine);
  engine.onProviderBackgroundTasks = (threadId, descriptions) => {
    backgroundUpdates.push([...descriptions]);
    originalBackgrounds(threadId, descriptions);
  };

  return {
    adapter,
    engine,
    store,
    threadId: thread.id,
    backgroundUpdates,
    thread() {
      const found = store.state.threads.find((candidate) => candidate.id === thread.id);
      if (!found) throw new Error("thread missing");
      return found;
    },
  };
}

describe("engine × Kimi detached ACP turns", () => {
  it("opens a user-visible background turn for an idle continuation and keeps later prompts ordered behind it", async () => {
    const r = rig();
    try {
      const first = r.engine.sendTurn(r.threadId, "kimi-idle-continuation");
      await waitFor(() => {
        const turn = r.thread().turn;
        return turn?.id === first.id && turn.status === "done" ? turn : undefined;
      });

      const detached = await waitFor(() => {
        const turn = r.thread().turn;
        return turn && turn.id !== first.id && turn.status === "running" ? turn : undefined;
      });
      expect(detached.providerTurnId).toBe("2");
      expect(r.thread().messages.some((message) => message.role === "user" && message.turnId === detached.id)).toBe(false);
      expect(r.thread().messages.some((message) =>
        message.kind === "notice" &&
        message.turnId === detached.id &&
        message.content === "Kimi Code picked the work back up after a background task finished."
      )).toBe(true);
      expect(r.backgroundUpdates).toContainEqual([]);
      expect(() => r.engine.sendTurn(r.threadId, "user text while detached work runs")).toThrow(/already running/);
      r.engine.enqueueFollowUp(r.threadId, "basic after detached");
      expect(r.thread().followUps?.map((item) => item.text)).toEqual(["basic after detached"]);

      await waitFor(() => detached.status === "done" ? detached : undefined);
      const detachedMessages = r.thread().messages.filter((message) => message.turnId === detached.id);
      expect(detachedMessages.filter((message) => message.role === "assistant").map((message) => message.content).join(""))
        .toContain("idle detached reply");
      expect(detachedMessages.filter((message) => message.kind === "reasoning").map((message) => message.content).join(""))
        .toContain("idle detached thinking");
      expect(detachedMessages.some((message) => message.kind === "tool" && message.tool?.kind === "read" && message.tool.state === "completed"))
        .toBe(true);

      const followUp = await waitFor(() => {
        const user = r.thread().messages.find((message) =>
          message.role === "user" && message.content === "basic after detached" && message.turnId !== undefined);
        const turn = r.thread().turn;
        if (!user || !turn) return undefined;
        return turn.id === user.turnId && turn.status === "done" ? turn : undefined;
      });
      expect(r.thread().followUps ?? []).toEqual([]);
      expect(r.thread().messages.filter((message) => message.turnId === followUp!.id && message.role === "assistant")
        .map((message) => message.content).join("")).toContain("Hello world");
    } finally {
      r.engine.shutdown();
      await r.adapter.dispose();
      r.store.close();
    }
  }, 20000);

  it("cancels an idle detached turn, clears its background tasks, and resumes on a fresh session", async () => {
    const r = rig();
    try {
      const first = r.engine.sendTurn(r.threadId, "kimi-idle-cancel");
      await waitFor(() => {
        const turn = r.thread().turn;
        return turn?.id === first.id && turn.status === "done" ? turn : undefined;
      });
      const detached = await waitFor(() => {
        const turn = r.thread().turn;
        return turn && turn.id !== first.id && turn.status === "running" ? turn : undefined;
      });
      await waitFor(() =>
        r.backgroundUpdates.some((update) => update.includes("detached background command")) ? true : undefined);

      r.engine.cancelTurn(r.threadId);
      expect(detached.status).toBe("cancelled");
      expect(r.thread().turn?.id).toBe(detached.id);
      expect(r.thread().turn?.status).toBe("cancelled");
      expect(r.adapter.hasSession(r.threadId)).toBe(false);

      // The next send replaces the stopping session before its close tail can
      // arrive. That replacement still owns the old session's task ledger: the
      // empty update must not be lost with the now-foreign close event.
      const next = r.engine.sendTurn(r.threadId, "basic after cancel");
      await waitFor(() => r.backgroundUpdates.at(-1)?.length === 0 ? true : undefined);
      await waitFor(() => next.status === "done" ? next : undefined);
      expect(r.thread().messages.filter((message) => message.turnId === next.id && message.role === "assistant")
        .map((message) => message.content).join("")).toContain("Hello world");
    } finally {
      r.engine.shutdown();
      await r.adapter.dispose();
      r.store.close();
    }
  }, 20000);

  it("fails an idle detached turn and reports its background tasks stopped when the session exits", async () => {
    const r = rig();
    try {
      const first = r.engine.sendTurn(r.threadId, "kimi-idle-exit");
      await waitFor(() => {
        const turn = r.thread().turn;
        return turn?.id === first.id && turn.status === "done" ? turn : undefined;
      });
      const detached = await waitFor(() => {
        const turn = r.thread().turn;
        return turn && turn.id !== first.id && turn.status === "running" ? turn : undefined;
      });
      await waitFor(() =>
        r.backgroundUpdates.some((update) => update.includes("detached background command")) ? true : undefined);

      await waitFor(() => detached.status === "error" ? detached : undefined);
      await waitFor(() => r.backgroundUpdates.at(-1)?.length === 0 ? true : undefined);
      expect(r.thread().messages.some((message) =>
        message.kind === "notice" &&
        message.noticeLevel === "error" &&
        message.content === "Kimi Code exited while background tasks were still running: detached background command. They were stopped."
      )).toBe(true);
    } finally {
      r.engine.shutdown();
      await r.adapter.dispose();
      r.store.close();
    }
  }, 20000);
});
