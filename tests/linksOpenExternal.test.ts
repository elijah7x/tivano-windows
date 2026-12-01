// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-11-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-31: the links:open-external handler itself — an existing passive
// local file reaches the recorded openPath seam, a source/script file
// takes the non-executing reveal route, a missing path (and a resolved
// web target that is not http) gets the quiet beep, and nothing else opens.

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, raw: unknown) => unknown>(),
  beep: vi.fn(),
  openPath: vi.fn((_path: string) => Promise.resolve("")),
  showItemInFolder: vi.fn(),
  openExternal: vi.fn((_url: string) => Promise.resolve()),
}));

vi.mock("electron", () => ({
  clipboard: { writeText: vi.fn(), readText: vi.fn(() => "") },
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, raw: unknown) => unknown) =>
      mocks.handlers.set(channel, fn),
    removeHandler: vi.fn(),
  },
  shell: {
    beep: mocks.beep,
    openPath: mocks.openPath,
    showItemInFolder: mocks.showItemInFolder,
    openExternal: mocks.openExternal,
  },
}));

import { registerIpc } from "../src/main/ipc";
import type { Engine } from "../src/main/engine";

const ALLOWED = "file:///C:/tivano/index.html";
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tivano-links-"));
  tempDirs.push(dir);
  return dir;
}

const event = {
  sender: { isDestroyed: () => false },
  senderFrame: { url: ALLOWED },
};

function register(
  logDir: string,
  withLog = true,
  threadExecutionDirectory: (id: string) => string | null = () => null,
) {
  const externalLog = join(logDir, "external-open.log");
  const engine = {
    threadExecutionDirectory,
    onEvent: () => () => {},
  } as unknown as Engine;
  registerIpc({
    engine,
    allowedUrl: ALLOWED,
    broadcast: () => {},
    externalLog: withLog ? externalLog : undefined,
  });
  return {
    externalLog,
    invoke: (url: string, threadId?: string) =>
      mocks.handlers.get("links:open-external")!(
        event,
        threadId === undefined ? { url } : { url, threadId },
      ),
  };
}

describe("links:open-external handler (P2-31)", () => {
  beforeEach(() => {
    mocks.beep.mockClear();
    mocks.openPath.mockClear();
    mocks.showItemInFolder.mockClear();
    mocks.openExternal.mockClear();
  });

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("an existing local file records the openPath seam instead of opening", async () => {
    const dir = makeTempDir();
    const target = join(dir, "note.txt");
    writeFileSync(target, "hi");
    const { externalLog, invoke } = register(dir);
    await invoke(target);
    // The armed seam stands in for the real open (no real app launches),
    // so shell.openPath must not fire and nothing beeps.
    expect(mocks.openPath).not.toHaveBeenCalled();
    expect(mocks.beep).not.toHaveBeenCalled();
    const seam = readFileSync(externalLog, "utf8").trim();
    expect(JSON.parse(seam)).toMatchObject({ action: "openPath", target });
  });

  it("without the seam an existing local file reaches shell.openPath", async () => {
    const dir = makeTempDir();
    const target = join(dir, "note.txt");
    writeFileSync(target, "hi");
    const { invoke } = register(dir, false);
    await invoke(target);
    expect(mocks.openPath).toHaveBeenCalledWith(target);
    expect(mocks.beep).not.toHaveBeenCalled();
  });

  it("an interpreter file is revealed, never opened through its association", async () => {
    const dir = makeTempDir();
    const target = join(dir, "script.py");
    writeFileSync(target, "print('synthetic')");
    const { invoke } = register(dir, false);
    await invoke(target);
    expect(mocks.showItemInFolder).toHaveBeenCalledWith(target);
    expect(mocks.openPath).not.toHaveBeenCalled();
    expect(mocks.openExternal).not.toHaveBeenCalled();
    expect(mocks.beep).not.toHaveBeenCalled();
  });

  it("a missing path beeps and opens nothing", async () => {
    const dir = makeTempDir();
    const { invoke } = register(dir);
    await invoke(join(dir, "does-not-exist.txt"));
    expect(mocks.beep).toHaveBeenCalledTimes(1);
    expect(mocks.openPath).not.toHaveBeenCalled();
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  it("a bare missing name resolves to a non-http web target — beep, no throw", async () => {
    const dir = makeTempDir();
    const { invoke } = register(dir);
    await expect(invoke("DefinitelyMissing.ts:12")).resolves.toBeUndefined();
    expect(mocks.beep).toHaveBeenCalledTimes(1);
    expect(mocks.openPath).not.toHaveBeenCalled();
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  it("a relative name resolves against the owning thread's execution directory", async () => {
    const dir = makeTempDir();
    const base = join(dir, "proj");
    mkdirSync(base, { recursive: true });
    const target = join(base, "note.txt");
    writeFileSync(target, "hi");
    const tid = "11111111-2222-4333-8444-555555555555";
    const { invoke } = register(dir, false, (id) =>
      id === tid ? base : null,
    );
    await invoke("note.txt", tid);
    expect(mocks.openPath).toHaveBeenCalledWith(target);
    expect(mocks.beep).not.toHaveBeenCalled();
  });

  it("an unknown thread's relative name beeps — the lookup failure is quiet", async () => {
    const dir = makeTempDir();
    const { invoke } = register(dir, false, () => {
      throw new Error("unknown thread");
    });
    await expect(
      invoke("note.txt", "99999999-8888-4777-8666-555555555555"),
    ).resolves.toBeUndefined();
    expect(mocks.beep).toHaveBeenCalledTimes(1);
    expect(mocks.openPath).not.toHaveBeenCalled();
  });

  it("a UNC share never reaches shell.openPath — it beeps", async () => {
    const dir = makeTempDir();
    const { invoke } = register(dir, false);
    await invoke("\\\\nas\\share\\y.md");
    expect(mocks.beep).toHaveBeenCalledTimes(1);
    expect(mocks.openPath).not.toHaveBeenCalled();
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  it("an executable local target never reaches shell.openPath — it beeps", async () => {
    const dir = makeTempDir();
    const target = join(dir, "run.exe");
    writeFileSync(target, "MZ");
    const { invoke } = register(dir, false);
    await invoke(target);
    expect(mocks.beep).toHaveBeenCalledTimes(1);
    expect(mocks.openPath).not.toHaveBeenCalled();
  });

  it("a failed shell.openPath beeps quietly", async () => {
    const dir = makeTempDir();
    const target = join(dir, "note.txt");
    writeFileSync(target, "hi");
    mocks.openPath.mockResolvedValueOnce("Access denied");
    const { invoke } = register(dir, false);
    await invoke(target);
    expect(mocks.openPath).toHaveBeenCalledWith(target);
    expect(mocks.beep).toHaveBeenCalledTimes(1);
  });
});
