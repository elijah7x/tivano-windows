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
  clipboardWrite: vi.fn(),
}));

vi.mock("electron", () => ({
  clipboard: { writeText: mocks.clipboardWrite, readText: vi.fn(() => "") },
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
import { Engine } from "../src/main/engine";
import { MockProvider } from "../src/main/mockProvider";
import { ProjectRuntimePaths } from "../src/main/projectRuntimePaths";
import { Store } from "../src/main/store";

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
    invoke: (url: string, threadId?: string, action?: "open" | "reveal" | "copy-path") =>
      mocks.handlers.get("links:open-external")!(
        event,
        {
          url,
          ...(threadId === undefined ? {} : { threadId }),
          ...(action === undefined ? {} : { action }),
        },
      ),
  };
}

describe("links:open-external handler (P2-31)", () => {
  beforeEach(() => {
    mocks.beep.mockClear();
    mocks.openPath.mockClear();
    mocks.showItemInFolder.mockClear();
    mocks.openExternal.mockClear();
    mocks.clipboardWrite.mockClear();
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

  it("an explicit open action uses the same passive-open route", async () => {
    const dir = makeTempDir();
    const target = join(dir, "note.txt");
    writeFileSync(target, "hi");
    const { invoke } = register(dir, false);
    await invoke(target, undefined, "open");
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

  it("an interpreter file records the reveal seam when armed", async () => {
    const dir = makeTempDir();
    const target = join(dir, "script.py");
    writeFileSync(target, "print('synthetic')");
    const { externalLog, invoke } = register(dir, true);
    await invoke(target);
    expect(mocks.showItemInFolder).not.toHaveBeenCalled();
    expect(mocks.openPath).not.toHaveBeenCalled();
    const seam = readFileSync(externalLog, "utf8").trim();
    expect(JSON.parse(seam)).toMatchObject({ action: "showItemInFolder", target });
  });

  it("links:resolve classifies an existing local file without exposing its path", async () => {
    const dir = makeTempDir();
    const target = join(dir, "note.txt");
    writeFileSync(target, "hi");
    register(dir);
    const result = await mocks.handlers.get("links:resolve")!(event, { url: target }) as { kind?: string; path?: string };
    expect(result).toEqual({ kind: "file" });
    expect(result.path).toBeUndefined();
  });

  it("links:resolve resolves relative paths and quietly classifies missing, UNC and web input", async () => {
    const dir = makeTempDir();
    const base = join(dir, "proj");
    mkdirSync(base, { recursive: true });
    writeFileSync(join(base, "note.txt"), "hi");
    writeFileSync(join(base, "run.exe"), "synthetic");
    mkdirSync(join(base, "folder"));
    const tid = "11111111-2222-4333-8444-555555555555";
    register(dir, true, (id) => (id === tid ? base : null));
    const resolveLink = (url: string, threadId?: string) =>
      mocks.handlers.get("links:resolve")!(
        event,
        threadId === undefined ? { url } : { url, threadId },
      ) as Promise<{ kind: string }> | { kind: string };
    expect(resolveLink("note.txt:12", tid)).toEqual({ kind: "file" });
    expect(resolveLink("folder", tid)).toEqual({ kind: "file" });
    expect(resolveLink("run.exe", tid)).toEqual({ kind: "missing" });
    expect(resolveLink("missing.txt", tid)).toEqual({ kind: "missing" });
    expect(resolveLink("\\\\nas\\share\\note.txt", tid)).toEqual({ kind: "missing" });
    expect(resolveLink("https://example.com/note.txt", tid)).toEqual({ kind: "web" });
  });
  it("the reveal action uses Explorer's passive reveal route for an existing file", async () => {
    const dir = makeTempDir();
    const target = join(dir, "note.txt");
    writeFileSync(target, "hi");
    const { invoke } = register(dir, false);
    await invoke(target, undefined, "reveal");
    expect(mocks.showItemInFolder).toHaveBeenCalledWith(target);
    expect(mocks.openPath).not.toHaveBeenCalled();
    expect(mocks.openExternal).not.toHaveBeenCalled();
    expect(mocks.beep).not.toHaveBeenCalled();
  });

  it("the reveal action records the external-open seam when armed", async () => {
    const dir = makeTempDir();
    const target = join(dir, "note.txt");
    writeFileSync(target, "hi");
    const { externalLog, invoke } = register(dir, true);
    await invoke(target, undefined, "reveal");
    expect(mocks.showItemInFolder).not.toHaveBeenCalled();
    const seam = readFileSync(externalLog, "utf8").trim();
    expect(JSON.parse(seam)).toMatchObject({ action: "showItemInFolder", target });
  });

  it("copy-path writes the resolved canonical file path to the clipboard", async () => {
    const dir = makeTempDir();
    const target = join(dir, "note.txt");
    writeFileSync(target, "hi");
    const { invoke } = register(dir, false);
    await invoke(target, undefined, "copy-path");
    expect(mocks.clipboardWrite).toHaveBeenCalledWith(target);
    expect(mocks.openPath).not.toHaveBeenCalled();
    expect(mocks.showItemInFolder).not.toHaveBeenCalled();
    expect(mocks.openExternal).not.toHaveBeenCalled();
    expect(mocks.beep).not.toHaveBeenCalled();
  });

  it("copy-path resolves a relative line link against the owning thread before copying", async () => {
    const dir = makeTempDir();
    const base = join(dir, "proj");
    mkdirSync(base, { recursive: true });
    const target = join(base, "note.txt");
    writeFileSync(target, "hi");
    const tid = "11111111-2222-4333-8444-555555555555";
    const { invoke } = register(dir, false, (id) =>
      id === tid ? base : null,
    );
    await invoke("note.txt:12", tid, "copy-path");
    expect(mocks.clipboardWrite).toHaveBeenCalledWith(target);
    expect(mocks.beep).not.toHaveBeenCalled();
  });
  it("copy-path and reveal beep for missing, web and refused UNC targets", async () => {
    const dir = makeTempDir();
    const { invoke } = register(dir, false);
    for (const action of ["copy-path", "reveal"] as const) {
      await invoke(join(dir, "missing.txt"), undefined, action);
      await invoke("https://example.com/note.txt", undefined, action);
      await invoke("\\\\nas\\share\\note.txt", undefined, action);
    }
    expect(mocks.beep).toHaveBeenCalledTimes(6);
    expect(mocks.clipboardWrite).not.toHaveBeenCalled();
    expect(mocks.showItemInFolder).not.toHaveBeenCalled();
    expect(mocks.openPath).not.toHaveBeenCalled();
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });
  it("an http link records the openExternal seam when armed", async () => {
    const dir = makeTempDir();
    const { externalLog, invoke } = register(dir, true);
    await invoke("https://example.com/docs?q=1#part");
    expect(mocks.openExternal).not.toHaveBeenCalled();
    const seam = readFileSync(externalLog, "utf8").trim();
    expect(JSON.parse(seam)).toMatchObject({
      action: "openExternal",
      target: "https://example.com/docs?q=1#part",
    });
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

  it("a fragment on a relative file opens the file, while a fragment-only link beeps", async () => {
    const dir = makeTempDir();
    const base = join(dir, "proj");
    mkdirSync(base, { recursive: true });
    const target = join(base, "out", "report.pdf");
    mkdirSync(join(base, "out"), { recursive: true });
    writeFileSync(target, "synthetic pdf");
    const tid = "11111111-2222-4333-8444-555555555555";
    const { invoke } = register(dir, false, (id) =>
      id === tid ? base : null,
    );
    await invoke("out/report.pdf#page=2", tid);
    expect(mocks.openPath).toHaveBeenCalledWith(target);
    expect(mocks.beep).not.toHaveBeenCalled();

    mocks.openPath.mockClear();
    await invoke("#page=2", tid);
    expect(mocks.beep).toHaveBeenCalledTimes(1);
    expect(mocks.openPath).not.toHaveBeenCalled();
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });

  it("a standalone thread resolves a relative link in its real task workspace", async () => {
    const root = makeTempDir();
    const store = new Store(root);
    store.open();
    const paths = new ProjectRuntimePaths([], undefined, root);
    const engine = new Engine(store, new MockProvider({ tickMs: 1 }), root, "0.0.0-test", paths);
    const thread = engine.createThread(null, "links");
    const workspace = paths.ensureTaskWorkspace(thread.id).directory;
    mkdirSync(join(workspace, "out"), { recursive: true });
    const target = join(workspace, "out", "report.pdf");
    writeFileSync(target, "synthetic pdf");
    const externalLog = join(root, "external-open.log");
    registerIpc({
      engine,
      allowedUrl: ALLOWED,
      broadcast: () => {},
      externalLog,
    });

    await mocks.handlers.get("links:open-external")!(event, {
      url: "out/report.pdf",
      threadId: thread.id,
    });
    expect(mocks.openPath).not.toHaveBeenCalled();
    expect(mocks.beep).not.toHaveBeenCalled();
    const seam = readFileSync(externalLog, "utf8").trim();
    expect(JSON.parse(seam)).toMatchObject({ action: "openPath", target });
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
