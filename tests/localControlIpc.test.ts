// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-04.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F33 local control IPC surface: control:status never answers from an
// optimistic in-flight bind flag, and control:retry turns a real async
// bind failure back into a working socket/pipe endpoint for the CLI.

import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { promisify } from "node:util";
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
import { LocalControlService } from "../src/main/localControl";
import { MockProvider } from "../src/main/mockProvider";
import { Store } from "../src/main/store";
import type { LocalControlStatus } from "../src/shared/types";

const exec = promisify(execFile);
const CLI = join(__dirname, "..", "cli", "tivano.mjs");
const dirs: string[] = [];
const services: LocalControlService[] = [];

function freshRoot(): string {
  const d = mkdtempSync(join(tmpdir(), "tivano-lc-ipc-"));
  dirs.push(d);
  return d;
}

afterEach(() => {
  ipcHandlers.clear();
  for (const s of services) s.dispose();
  services.length = 0;
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function rig() {
  const root = freshRoot();
  const store = new Store(root);
  store.open();
  const engine = new Engine(store, new MockProvider({ tickMs: 1 }), root, "0.0.0-test");
  const svc = new LocalControlService(engine, root, "dev");
  services.push(svc);
  const allowedUrl = "file:///C:/app/index.html";
  const unreg = registerIpc({
    engine,
    allowedUrl,
    broadcast: () => {},
    localControl: svc,
  });
  const event = {
    sender: { isDestroyed: () => false },
    senderFrame: { url: allowedUrl },
  };
  const invoke = async (channel: "control:status" | "control:retry") =>
    (await ipcHandlers.get(channel)!(event, {})) as LocalControlStatus;
  return { root, store, engine, svc, unreg, invoke };
}

/** Hold the endpoint so the service bind fails asynchronously on win32 and
 *  synchronously at directory creation on POSIX; the release callback makes
 *  a later retry possible on both transports. */
async function holdEndpoint(root: string, endpoint: string): Promise<() => Promise<void>> {
  if (process.platform === "win32") {
    const blocker = createServer(() => {});
    await new Promise<void>((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen({ path: endpoint, exclusive: true }, () => resolve());
    });
    return () =>
      new Promise<void>((resolve) => {
        blocker.close(() => resolve());
      });
  }
  const controlPath = join(root, "control");
  writeFileSync(controlPath, "not-a-dir");
  return async () => {
    rmSync(controlPath, { force: true });
  };
}

describe("local control status/retry IPC", () => {
  it("control:status waits for the bind to settle before answering", async () => {
    const { engine, svc, unreg, invoke } = rig();
    try {
      engine.setSettings({ externalControlEnabled: true });
      const pendingBind = svc.refreshListening();
      const status = await invoke("control:status");
      await pendingBind;
      expect(status).toEqual({ enabled: true, listening: true, failure: null });
      expect(svc.status()).toEqual({ enabled: true, listening: true, failure: null });
    } finally {
      unreg();
    }
  });

  it("control:retry reports an async bind failure honestly, then restores CLI connectivity", async () => {
    const { root, engine, svc, unreg, invoke } = rig();
    const release = await holdEndpoint(root, svc.endpoint);
    let released = false;
    try {
      engine.setSettings({ externalControlEnabled: true });
      await svc.refreshListening();
      expect(svc.listening).toBe(false);
      expect(svc.listenFailure).toBeTruthy();

      const failedStatus = await invoke("control:status");
      expect(failedStatus).toEqual({
        enabled: true,
        listening: false,
        failure: svc.listenFailure ?? null,
      });
      await expect(svc.handleExternal("info", {}, "local")).rejects.toMatchObject({
        code: "disabled",
      });

      const stillBlocked = await invoke("control:retry");
      expect(stillBlocked.enabled).toBe(true);
      expect(stillBlocked.listening).toBe(false);
      expect(stillBlocked.failure).toBeTruthy();

      await release();
      released = true;
      const retried = await invoke("control:retry");
      expect(retried).toEqual({ enabled: true, listening: true, failure: null });

      const { stdout } = await exec(process.execPath, [CLI, "info"], {
        env: { ...process.env, TIVANO_CONTROL_SOCKET: svc.endpoint },
        timeout: 15_000,
      });
      const info = JSON.parse(stdout) as { info?: { instance?: string; edition?: string } };
      expect(info.info?.instance).toBe(svc.instance);
      expect(info.info?.edition).toBe("dev");
    } finally {
      if (!released) await release().catch(() => {});
      unreg();
    }
  });
});
