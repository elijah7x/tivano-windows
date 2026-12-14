// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-15.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Quick Chat global-shortcut state: quick:state carries the typed reason for
// a failed registration so the settings UI can distinguish an unmappable
// physical key from a valid chord another application already owns.

import { mkdtempSync, rmSync } from "node:fs";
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
import { registerIpc, type IpcOptions } from "../src/main/ipc";
import { MockProvider } from "../src/main/mockProvider";
import { Store } from "../src/main/store";
import type { QuickShortcutFailure } from "../src/shared/shortcuts";

const dirs: string[] = [];
const stores: Store[] = [];

afterEach(() => {
  ipcHandlers.clear();
  for (const s of stores.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface QuickState {
  visible: boolean;
  shortcutFailed: boolean;
  shortcutFailure: QuickShortcutFailure | null;
  shortcutRegistered: boolean;
}

function rig(failure: QuickShortcutFailure | null, legacyOnly = false) {
  const root = mkdtempSync(join(tmpdir(), "tivano-quick-state-"));
  dirs.push(root);
  const store = new Store(root);
  store.open();
  stores.push(store);
  const engine = new Engine(store, new MockProvider({ tickMs: 1 }), root, "0.0.0-test");
  const quick: NonNullable<IpcOptions["quick"]> = {
    show: () => {},
    hide: () => {},
    expand: () => {},
    isVisible: () => false,
    shortcutFailed: () => failure !== null,
    shortcutRegistered: () => failure === null,
    ...(legacyOnly ? {} : { shortcutFailure: () => failure }),
  };
  const allowedUrl = "file:///C:/app/index.html";
  const unreg = registerIpc({ engine, allowedUrl, broadcast: () => {}, quick });
  const event = {
    sender: { isDestroyed: () => false },
    senderFrame: { url: allowedUrl },
  };
  const state = async () =>
    (await ipcHandlers.get("quick:state")!(event, {})) as QuickState;
  return { state, unreg };
}

describe("quick:state global shortcut failure reporting", () => {
  it("reports an OS registration conflict as unavailable", async () => {
    const r = rig("unavailable");
    try {
      expect(await r.state()).toEqual({
        visible: false,
        shortcutFailed: true,
        shortcutFailure: "unavailable",
        shortcutRegistered: false,
      });
    } finally {
      r.unreg();
    }
  });

  it("reports a chord with no truthful accelerator as unmappable", async () => {
    const r = rig("unmappable");
    try {
      expect(await r.state()).toEqual({
        visible: false,
        shortcutFailed: true,
        shortcutFailure: "unmappable",
        shortcutRegistered: false,
      });
    } finally {
      r.unreg();
    }
  });

  it("keeps the legacy boolean meaningful when only it is supplied", async () => {
    const r = rig("unavailable", true);
    try {
      expect((await r.state()).shortcutFailure).toBe("unavailable");
    } finally {
      r.unreg();
    }
  });

  it("reports a live registration with no failure", async () => {
    const r = rig(null);
    try {
      expect(await r.state()).toEqual({
        visible: false,
        shortcutFailed: false,
        shortcutFailure: null,
        shortcutRegistered: true,
      });
    } finally {
      r.unreg();
    }
  });
});
