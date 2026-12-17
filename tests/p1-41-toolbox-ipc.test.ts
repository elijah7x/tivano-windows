// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-11-28.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-41 Toolbox outputs IPC: standalone task-workspace collection, structured
// multi-file edit capture independent of checkpoints, opaque open/reveal ids.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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

import { CodexAppServerProvider } from "../src/main/codexAppServerProvider";
import { resolveCodexHome, type CodexRuntimeConfig } from "../src/main/codexRuntimeConfig";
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
  async function waitFor(cond: () => boolean, ms = 12000): Promise<void> {
    const start = Date.now();
    while (!cond()) {
      if (Date.now() - start > ms) throw new Error("waitFor timed out");
      await new Promise((r) => setTimeout(r, 15));
    }
  }

  it("lists, opens and reveals structured multi-file edit outputs in a standalone task workspace", async () => {
    const root = freshRoot();
    const store = new Store(root);
    store.open();
    const paths = new ProjectRuntimePaths([], undefined, root);
    const engine = new Engine(store, new MockProvider({ tickMs: 1 }), root, "0.0.0-test", paths);
    const allowedUrl = "file:///app/index.html";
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

      // Deleting the owner invalidates even its newest ids; a deleted-thread
      // row can never become a confused-deputy shell open primitive.
      ipcHandlers.get("threads:delete")!(event, { id: thread.id });
      await expect(
        Promise.resolve().then(() => ipcHandlers.get("artifacts:open")!(event, { threadId: thread.id, id: relisted[0]!.id })),
      ).rejects.toThrow("no longer available");
    } finally {
      unreg();
      engine.shutdown();
      store.close();
    }
  });

  it("persists real Codex fileChange paths and lists them as Toolbox artifacts", async () => {
    const root = freshRoot();
    const store = new Store(root);
    store.open();
    const { codexHome, codexHomeId } = resolveCodexHome(root);
    const fixture = fileURLToPath(new URL("./fixtures/codex-app-server.mjs", import.meta.url));
    const config: CodexRuntimeConfig = {
      mode: "fixture",
      configuredFrom: "fixture",
      fixtureScript: fixture,
      fixtureNode: process.execPath,
      codexHome,
      codexHomeId,
      args: [],
      env: { CODEX_HOME: codexHome },
      treeCapability: { supported: false, platform: process.platform, reason: "fixture" },
    };
    const paths = new ProjectRuntimePaths([], join(root, "grants.json"), root);
    let engine!: Engine;
    const provider = new CodexAppServerProvider({
      config,
      lookupBinding: (threadId) => engine.lookupProviderThread(threadId),
      bindThread: (threadId, binding) => engine.bindProviderThread(threadId, binding),
      onThreadNotice: (threadId, text, level) => engine.onThreadNotice(threadId, text, level),
    });
    engine = new Engine(store, provider, root, "0.0.0-test", paths);
    const allowedUrl = "file:///app/index.html";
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
      const thread = engine.createThread(null, "codex-file-change-artifacts");
      engine.sendTurn(thread.id, "ckptfile-hold");
      await waitFor(() => {
        const current = engine.snapshot().threads.find((t) => t.id === thread.id);
        const edit = current?.messages.find((m) => m.kind === "tool" && m.tool?.kind === "edit");
        return edit?.tool?.state === "running" && edit.tool.paths?.includes("fixture-checkpoint.txt") === true;
      });
      const started = engine.snapshot().threads.find((t) => t.id === thread.id)!;
      const startedEdit = started.messages.find((m) => m.kind === "tool" && m.tool?.kind === "edit")!;
      expect(startedEdit.tool?.paths).toEqual(["fixture-checkpoint.txt"]);
      expect(startedEdit.tool?.state).toBe("running");

      await waitFor(() => {
        const current = engine.snapshot().threads.find((t) => t.id === thread.id);
        return current?.turn?.status === "done";
      });

      const settled = engine.snapshot().threads.find((t) => t.id === thread.id)!;
      const edits = settled.messages.filter((m) => m.kind === "tool" && m.tool?.kind === "edit");
      expect(edits).toHaveLength(1);
      expect(edits[0]!.tool?.paths).toEqual(["fixture-checkpoint.txt"]);
      expect(edits[0]!.tool?.state).toBe("completed");
      store.flushNow();
      const persistedSegment = readFileSync(join(root, "turns", `${thread.id}.json`), "utf8");
      expect(persistedSegment).toContain("fixture-checkpoint.txt");

      const workspace = engine.threadExecutionDirectory(thread.id)!;
      expect(workspace).not.toBeNull();
      expect(readFileSync(join(workspace, "fixture-checkpoint.txt"), "utf8")).toContain("checkpoint fixture");

      const list = (await ipcHandlers.get("artifacts:list")!(event, { threadId: thread.id })) as ThreadArtifactItem[];
      expect(list).toHaveLength(1);
      expect(list[0]).toEqual(expect.objectContaining({
        name: "fixture-checkpoint.txt",
        kind: "document",
        mentionPath: "fixture-checkpoint.txt",
      }));
      expect(JSON.stringify(list[0]).includes(workspace)).toBe(false);
    } finally {
      unreg();
      engine.shutdown();
      await provider.dispose();
      store.close();
    }
  });

  it("excludes the thread's user attachment copies even when the assistant quotes them", async () => {
    const root = freshRoot();
    const store = new Store(root);
    store.open();
    const paths = new ProjectRuntimePaths([], undefined, root);
    const engine = new Engine(store, new MockProvider({ tickMs: 1 }), root, "0.0.0-test", paths);
    const allowedUrl = "file:///app/index.html";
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
      const thread = engine.createThread(null, "attachments-not-outputs");
      const workspace = paths.ensureTaskWorkspace(thread.id).directory;
      mkdirSync(join(workspace, "out"));
      writeFileSync(join(workspace, "out", "shell-generated.md"), "# synthetic shell output");

      // The sent user message carries display-only attachment descriptors; the
      // library copy lives under <dataRoot>/attachments/<id>/<name>. The
      // assistant's reply quotes that copy path because the prompt carried it.
      const attachDir = join(root, "attachments", "att-1");
      mkdirSync(attachDir, { recursive: true });
      const attachPath = join(attachDir, "input.pdf");
      writeFileSync(attachPath, "synthetic attachment bytes");
      store.update((d) => {
        d.threads.find((t) => t.id === thread.id)?.messages.push(
          {
            id: "m-user",
            role: "user",
            content: "Summarize the attached spec.",
            status: "done",
            ts: Date.now(),
            turnId: "turn-1",
            attachments: [{ id: "att-1", name: "input.pdf", size: 27 }],
          },
          {
            id: "m-assistant",
            role: "assistant",
            content: `Read \`${attachPath}\` and wrote \`out/shell-generated.md\`.`,
            status: "done",
            ts: Date.now(),
            turnId: "turn-1",
          },
        );
      });

      // P2-63 memory pressure may release this timeline from RAM. Toolbox
      // reads must use the persisted segment rather than silently becoming
      // empty (which would also drop the attachment exclusion).
      store.flushNow();
      expect(store.releaseThreadHistory(thread.id)).toBe(true);
      expect(store.isThreadHistoryReleased(thread.id)).toBe(true);

      const list = (await ipcHandlers.get("artifacts:list")!(event, { threadId: thread.id })) as ThreadArtifactItem[];
      // The real output lists; the quoted attachment copy does not.
      expect(list.map((i) => i.name)).toEqual(["shell-generated.md"]);
      expect(engine.threadAttachmentPaths(thread.id)).toEqual([attachPath]);
      expect(store.isThreadHistoryReleased(thread.id)).toBe(true);

      // Control: the same assistant quote on a thread whose user message did
      // NOT carry the attachment surfaces the copy — the exclusion, not the
      // extraction, is what keeps a real attachment out of the outputs.
      const control = engine.createThread(null, "control");
      store.update((d) => {
        d.threads.find((t) => t.id === control.id)?.messages.push({
          id: "m-control",
          role: "assistant",
          content: `Read \`${attachPath}\` and wrote the summary.`,
          status: "done",
          ts: Date.now(),
          turnId: "turn-1",
        });
      });
      const controlList = (await ipcHandlers.get("artifacts:list")!(event, { threadId: control.id })) as ThreadArtifactItem[];
      expect(controlList.map((i) => i.name)).toContain("input.pdf");
    } finally {
      unreg();
      engine.shutdown();
      store.close();
    }
  });
});

describe("P0-09 scoped Git IPC", () => {
  it("keeps project-folder threads project-scoped and binds worktree threads to their execution directory", async () => {
    const root = freshRoot();
    const store = new Store(root);
    store.open();
    const paths = new ProjectRuntimePaths([], undefined, root);
    const engine = new Engine(store, new MockProvider({ tickMs: 1 }), root, "0.0.0-test", paths);
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    const { project } = engine.openUserDirectory(repo);
    const thread = engine.createThread(project.id, "scoped-git");
    const calls: { projectId: string; cwd: string | undefined; threadId: string | undefined }[] = [];
    const gitStub = {
      refresh: async (projectId: string, cwd?: string, threadId?: string) => {
        calls.push({ projectId, cwd, threadId });
        return {
          snapshotId: "",
          projectId,
          ...(threadId !== undefined ? { threadId } : {}),
          capturedAt: 0,
          kind: "unavailable",
          entries: [],
          limitations: [],
          reason: "synthetic",
        };
      },
    };
    const allowedUrl = "file:///app/index.html";
    const unreg = registerIpc({
      engine,
      allowedUrl,
      broadcast: () => {},
      git: gitStub as never,
    });
    const event = {
      sender: { isDestroyed: () => false },
      senderFrame: { url: allowedUrl },
    };

    try {
      await ipcHandlers.get("git:refresh")!(event, { projectId: project.id, threadId: thread.id });
      expect(calls).toEqual([{ projectId: project.id, cwd: undefined, threadId: undefined }]);

      const worktree = join(root, "worktrees", project.id, "wt-scoped");
      mkdirSync(worktree, { recursive: true });
      store.update((d) => {
        const live = d.threads.find((candidate) => candidate.id === thread.id);
        if (live) live.worktreeDir = worktree;
      });
      await ipcHandlers.get("git:refresh")!(event, { projectId: project.id, threadId: thread.id });
      expect(calls[1]).toEqual({ projectId: project.id, cwd: worktree, threadId: thread.id });
    } finally {
      unreg();
      engine.shutdown();
      store.close();
    }
  });
});
