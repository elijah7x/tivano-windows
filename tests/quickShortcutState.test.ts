// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-21.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Quick-chat registration state: quick:state preserves the typed reason
// (unavailable vs unmappable) while retaining the boolean compatibility
// field used by the settings surface.

import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, raw: unknown) => unknown>(),
}));

vi.mock("electron", () => ({
  clipboard: { writeText: vi.fn(), readText: vi.fn(() => "") },
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, raw: unknown) => unknown) =>
      mocks.handlers.set(channel, fn),
    removeHandler: vi.fn(),
  },
  shell: { beep: vi.fn(), openPath: vi.fn(), showItemInFolder: vi.fn(), openExternal: vi.fn() },
}));

import { registerIpc } from "../src/main/ipc";
import type { Engine } from "../src/main/engine";

const ALLOWED = "file:///C:/tivano/index.html";
const event = {
  sender: { isDestroyed: () => false },
  senderFrame: { url: ALLOWED },
};

function invokeState(quick: {
  shortcutFailed?: () => boolean;
  shortcutFailure?: () => "unavailable" | "unmappable" | null;
}): unknown {
  const engine = {
    whenReady: () => Promise.resolve(),
    onEvent: () => () => {},
  } as unknown as Engine;
  registerIpc({
    engine,
    allowedUrl: ALLOWED,
    broadcast: () => {},
    quick: {
      show: () => {},
      hide: () => {},
      expand: () => {},
      isVisible: () => false,
      ...quick,
    },
  });
  return mocks.handlers.get("quick:state")!(event, {});
}

describe("quick:state shortcut failure detail", () => {
  it("passes the typed unmappable reason through to the renderer", () => {
    expect(invokeState({
      shortcutFailed: () => true,
      shortcutFailure: () => "unmappable",
    })).toEqual({ visible: false, shortcutFailed: true, shortcutFailure: "unmappable" });
  });

  it("passes the typed unavailable reason through to the renderer", () => {
    expect(invokeState({
      shortcutFailed: () => true,
      shortcutFailure: () => "unavailable",
    })).toEqual({ visible: false, shortcutFailed: true, shortcutFailure: "unavailable" });
  });

  it("keeps boolean-only test doubles compatible as unavailable", () => {
    expect(invokeState({ shortcutFailed: () => true })).toEqual({
      visible: false,
      shortcutFailed: true,
      shortcutFailure: "unavailable",
    });
    expect(invokeState({ shortcutFailed: () => false })).toEqual({
      visible: false,
      shortcutFailed: false,
      shortcutFailure: null,
    });
  });
});
