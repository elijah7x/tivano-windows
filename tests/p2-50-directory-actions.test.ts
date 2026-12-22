// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app

import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const ipcHandlers = new Map<string, (event: unknown, raw: unknown) => unknown>();
const clipboardWrites: string[] = [];
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, raw: unknown) => unknown) => {
      ipcHandlers.set(channel, fn);
    },
    removeHandler: (channel: string) => {
      ipcHandlers.delete(channel);
    },
  },
  shell: { openExternal: async () => {}, openPath: async () => "", showItemInFolder: () => {} },
  clipboard: { writeText: (text: string) => clipboardWrites.push(text) },
}));

vi.mock("../src/main/openIn", () => ({
  installedEditors: () => [{ id: "test-editor", name: "Test Editor" }],
  editorName: (id: string) => {
    if (id !== "test-editor") throw new Error(`editor is not available: ${id}`);
    return "Test Editor";
  },
  openWithEditor: () => "Test Editor",
}));

import { Engine } from "../src/main/engine";
import { registerIpc } from "../src/main/ipc";
import { MockProvider } from "../src/main/mockProvider";
import { ProjectRuntimePaths } from "../src/main/projectRuntimePaths";
import { Store } from "../src/main/store";
import { TerminalService } from "../src/main/terminalService";
import type { AppEvent } from "../src/shared/ipc";

const dirs: string[] = [];
function freshRoot(): string {
  const d = mkdtempSync(join(tmpdir(), "tivano-p250-actions-"));
  dirs.push(d);
  return d;
}

afterEach(() => {
  ipcHandlers.clear();
  clipboardWrites.length = 0;
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeHarness() {
  const root = freshRoot();
  const store = new Store(root);
  store.open();
  const paths = new ProjectRuntimePaths([], undefined, root);
  const engine = new Engine(store, new MockProvider({ tickMs: 1 }), root, "0.0.0-test", paths);
  const emitted: AppEvent[] = [];
  const terminals = new TerminalService({
    paths,
    threads: () => engine.snapshot().threads,
    mutable: () => true,
    emit: (e) => emitted.push(e),
    spawnHost: () => ({ post: () => {}, kill: () => {}, onMessage: () => {}, onExit: () => {} }),
    isolatedHomeRoot: join(root, "term-home"),
    platform: "darwin",
  });
  const allowedUrl = "file:///C:/app/index.html";
  const externalLog = join(root, "external-open.log");
  const unreg = registerIpc({ engine, allowedUrl, broadcast: () => {}, externalLog, terminals });
  const event = { sender: { isDestroyed: () => false }, senderFrame: { url: allowedUrl } };
  return { root, store, paths, engine, externalLog, unreg, event, emitted };
}

describe("P2-50 standalone task workspace directory actions", () => {
  it("threadDirectory stays empty before execution, then resolves the live owner workspace", () => {
    const { root, store, paths, engine } = makeHarness();
    try {
      const thread = engine.createThread(null, "Just chat");
      expect(engine.threadDirectory(thread.id)).toBeNull();
      expect(engine.snapshot().threadDirectories?.[thread.id]).toBeNull();
      expect(existsSync(join(root, "task-workspaces"))).toBe(false);
      const workspace = paths.ensureTaskWorkspace(thread.id).directory;
      expect(engine.threadDirectory(thread.id)).toBe(workspace);
      expect(engine.threadExecutionDirectory(thread.id)).toBe(workspace);
      expect(engine.snapshot().threadDirectories?.[thread.id]).toBe(workspace);

      const helper = engine.createThread(null, "Helper");
      helper.parentThreadId = thread.id;
      expect(engine.threadDirectory(helper.id)).toBe(workspace);
      expect(engine.threadExecutionDirectory(helper.id)).toBe(workspace);
      expect(engine.snapshot().threadDirectories?.[helper.id]).toBe(workspace);
    } finally {
      engine.shutdown();
      store.close();
    }
  });

  it("terminal:create provisions the standalone workspace through IPC", async () => {
    const { root, store, engine, unreg, event, emitted } = makeHarness();
    try {
      const thread = engine.createThread(null, "Just chat");
      expect(existsSync(join(root, "task-workspaces"))).toBe(false);
      const created = (await ipcHandlers.get("terminals:create")!(event, {
        threadId: thread.id,
        cols: 100,
        rows: 30,
      })) as { terminal?: { cwd?: string } };
      const workspace = realpathSync(join(root, "task-workspaces", thread.id));
      expect(created.terminal?.cwd).toBe(workspace);
      expect(existsSync(workspace)).toBe(true);
      expect(emitted).toContainEqual(expect.objectContaining({
        type: "thread-directory",
        threadId: thread.id,
        directory: workspace,
      }));
    } finally {
      unreg();
      engine.shutdown();
      store.close();
    }
  });

  it("publishes live standalone directories when archive or helper panel selection changes", () => {
    const { store, paths, engine } = makeHarness();
    const events: AppEvent[] = [];
    const off = engine.onEvent((e) => events.push(e));
    try {
      const first = engine.createThread(null, "First chat");
      const second = engine.createThread(null, "Second chat");
      const workspace = paths.ensureTaskWorkspace(first.id).directory;
      engine.archiveThread(second.id);
      expect(events).toContainEqual(expect.objectContaining({
        type: "thread-directory",
        threadId: first.id,
        directory: workspace,
      }));

      const helper = engine.createThread(null, "Helper");
      helper.parentThreadId = first.id;
      helper.isInPanel = true;
      engine.selectThread(first.id);
      engine.closeHelper(helper.id);
      events.length = 0;
      engine.showHelper(helper.id);
      expect(events).toContainEqual(expect.objectContaining({
        type: "thread-directory",
        threadId: first.id,
        directory: workspace,
      }));
      expect(events).toContainEqual(expect.objectContaining({
        type: "thread-directory",
        threadId: helper.id,
        directory: workspace,
      }));
    } finally {
      off();
      engine.shutdown();
      store.close();
    }
  });

  it("folder reveal/copy and Open in resolve the standalone workspace through IPC", async () => {
    const { store, paths, engine, externalLog, unreg, event } = makeHarness();
    try {
      const thread = engine.createThread(null, "Just chat");
      const workspace = paths.ensureTaskWorkspace(thread.id).directory;

      const revealed = (await ipcHandlers.get("folder:reveal")!(event, { threadId: thread.id })) as { path: string };
      expect(revealed.path).toBe(workspace);
      const copied = (await ipcHandlers.get("folder:copy")!(event, { threadId: thread.id })) as { path: string };
      expect(copied.path).toBe(workspace);
      expect(clipboardWrites).toEqual([workspace]);
      const opened = (await ipcHandlers.get("openin:open")!(event, {
        threadId: thread.id,
        editorId: "test-editor",
      })) as { path: string; editor: string };
      expect(opened).toEqual({ path: workspace, editor: "Test Editor" });

      const records = readFileSync(externalLog, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { action: string; target: string; detail?: string });
      expect(records).toEqual([
        { action: "openPath", target: workspace },
        { action: "openWithEditor", target: workspace, detail: "test-editor" },
      ]);
    } finally {
      unreg();
      engine.shutdown();
      store.close();
    }
  });
});
