// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-04.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
  const allowedUrl = "file:///C:/app/index.html";
  const externalLog = join(root, "external-open.log");
  const unreg = registerIpc({ engine, allowedUrl, broadcast: () => {}, externalLog });
  const event = { sender: { isDestroyed: () => false }, senderFrame: { url: allowedUrl } };
  return { root, store, paths, engine, externalLog, unreg, event };
}

describe("P2-50 standalone task workspace directory actions", () => {
  it("threadDirectory stays empty before execution, then resolves the live owner workspace", () => {
    const { root, store, paths, engine } = makeHarness();
    try {
      const thread = engine.createThread(null, "Just chat");
      expect(engine.threadDirectory(thread.id)).toBeNull();
      expect(existsSync(join(root, "task-workspaces"))).toBe(false);
      const workspace = paths.ensureTaskWorkspace(thread.id).directory;
      expect(engine.threadDirectory(thread.id)).toBe(workspace);
      expect(engine.threadExecutionDirectory(thread.id)).toBe(workspace);

      const helper = engine.spawnHelper(thread.id, "Helper", "answer directly");
      expect(engine.threadDirectory(helper.id)).toBe(workspace);
      expect(engine.threadExecutionDirectory(helper.id)).toBe(workspace);
    } finally {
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
