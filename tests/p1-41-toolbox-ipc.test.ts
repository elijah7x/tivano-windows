// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-11-28.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-41 Toolbox outputs IPC: standalone task-workspace collection, structured
// multi-file edit capture independent of checkpoints, opaque open/reveal ids.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const ipcHandlers = new Map<string, (event: unknown, raw: unknown) => unknown>();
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
  clipboard: { writeText: () => {} },
}));

import { Engine } from "../src/main/engine";
import { registerIpc } from "../src/main/ipc";
import { MockProvider } from "../src/main/mockProvider";
import { ProjectRuntimePaths } from "../src/main/projectRuntimePaths";
import { Store } from "../src/main/store";
import type { ThreadArtifactItem } from "../src/shared/threadArtifacts";

const dirs: string[] = [];
function freshRoot(): string {
  const d = mkdtempSync(join(tmpdir(), "tivano-p141-ipc-"));
  dirs.push(d);
  return d;
}

afterEach(() => {
  ipcHandlers.clear();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("P1-41 artifact IPC", () => {
  it("lists, opens and reveals structured multi-file edit outputs in a standalone task workspace", async () => {
    const root = freshRoot();
    const store = new Store(root);
    store.open();
    const paths = new ProjectRuntimePaths([], undefined, root);
    const engine = new Engine(store, new MockProvider({ tickMs: 1 }), root, "0.0.0-test", paths);
    const allowedUrl = "file:///C:/app/index.html";
    const externalLog = join(root, "external-open.log");
    const unreg = registerIpc({
      engine,
      allowedUrl,
      broadcast: () => {},
      externalLog,
    });
    const event = {
      sender: { isDestroyed: () => false },
      senderFrame: { url: allowedUrl },
    };

    try {
      const thread = engine.createThread(null, "artifacts");
      expect(engine.threadExecutionDirectory(thread.id)).toBeNull();
      const workspace = paths.ensureTaskWorkspace(thread.id).directory;
      expect(engine.threadExecutionDirectory(thread.id)).toBe(workspace);
      mkdirSync(join(workspace, "out"));
      mkdirSync(join(workspace, "site"));
      writeFileSync(join(workspace, "out", "report.pdf"), "synthetic pdf");
      writeFileSync(join(workspace, "site", "index.html"), "<title>synthetic</title>");

      // A persisted multi-file Codex edit row has no literal path title: its
      // structured paths are the artifact source even when no checkpoint exists.
      store.update((d) => {
        d.threads.find((t) => t.id === thread.id)?.messages.push({
          id: "m-edit",
          role: "system",
          kind: "tool",
          content: "Edit 2 files — completed",
          status: "done",
          ts: Date.now(),
          turnId: "turn-1",
          tool: {
            kind: "edit",
            titleKey: "Edit %@ files",
            titleParams: [2],
            paths: ["out/report.pdf", "site/index.html"],
            state: "completed",
          },
        });
      });

      const list = (await ipcHandlers.get("artifacts:list")!(event, { threadId: thread.id })) as ThreadArtifactItem[];
      expect(list.map((i) => i.mentionPath)).toEqual(["site/index.html", "out/report.pdf"]);
      expect(list.every((i) => JSON.stringify(i).includes(workspace) === false)).toBe(true);

      await ipcHandlers.get("artifacts:open")!(event, { threadId: thread.id, id: list[0]!.id });
      await ipcHandlers.get("artifacts:reveal")!(event, { threadId: thread.id, id: list[1]!.id });
      const records = readFileSync(externalLog, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { action: string; target: string });
      expect(records).toEqual([
        { action: "openPath", target: join(workspace, "site", "index.html") },
        { action: "showItemInFolder", target: join(workspace, "out", "report.pdf") },
      ]);

      // A new listing invalidates the old opaque id instead of retaining a path.
      const relisted = (await ipcHandlers.get("artifacts:list")!(event, { threadId: thread.id })) as ThreadArtifactItem[];
      expect(relisted).toHaveLength(2);
      await expect(
        Promise.resolve().then(() => ipcHandlers.get("artifacts:open")!(event, { threadId: thread.id, id: list[0]!.id })),
      ).rejects.toThrow("no longer available");
    } finally {
      unreg();
      engine.shutdown();
      store.close();
    }
  });
});
