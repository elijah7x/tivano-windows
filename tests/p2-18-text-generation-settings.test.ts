// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-04.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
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
import type { CodexModelOption } from "../src/shared/types";

const CATALOG: CodexModelOption[] = [
  {
    id: "gpt-5.4",
    name: "GPT-5.4",
    efforts: ["low", "medium", "high", "xhigh"],
    defaultEffort: "high",
    isDefault: true,
  },
  {
    id: "gpt-5.4-mini",
    name: "GPT-5.4 Mini",
    efforts: ["low", "medium", "high"],
    defaultEffort: "medium",
    isDefault: false,
  },
];

const dirs: string[] = [];
const services: LocalControlService[] = [];
const unregister: Array<() => void> = [];

afterEach(() => {
  while (unregister.length) unregister.pop()!();
  ipcHandlers.clear();
  for (const svc of services) svc.dispose();
  services.length = 0;
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function rig(catalog: CodexModelOption[] | null | (() => Promise<CodexModelOption[] | null>)) {
  const root = mkdtempSync(join(tmpdir(), "tivano-p218-settings-"));
  dirs.push(root);
  const store = new Store(root);
  store.open();
  const provider = new MockProvider({ tickMs: 1 });
  Object.defineProperty(provider, "descriptor", {
    value: { id: "codex", label: "Codex (offline fixture)", mode: "codex", synthetic: true },
  });
  Object.defineProperty(provider, "modelCatalog", {
    value: typeof catalog === "function" ? catalog : async () => catalog,
  });
  const engine = new Engine(store, provider, root, "0.0.0-test");
  const svc = new LocalControlService(engine, root, "dev");
  services.push(svc);
  const allowedUrl = "file:///app/index.html";
  const unreg = registerIpc({ engine, allowedUrl, broadcast: () => {} });
  unregister.push(unreg);
  const event = {
    sender: { isDestroyed: () => false },
    senderFrame: { url: allowedUrl },
  };
  const invokeSettings = async (payload: Record<string, unknown>) =>
    await ipcHandlers.get("settings:set")!(event, payload);
  const control = (method: string, params: Record<string, unknown>) =>
    (
      svc as unknown as {
        dispatch: (m: string, p: Record<string, unknown>) => Promise<Record<string, unknown>>;
      }
    ).dispatch(method, params);
  return { engine, store, svc, invokeSettings, control };
}

const ticket = (svc: LocalControlService) => `${svc.instance}/${randomUUID()}/${Date.now()}`;

describe("P2-18 text-generation settings validation", () => {
  it("settings:set preserves a catalog-valid effort and drops stale or invalidated efforts", async () => {
    const { engine, store, invokeSettings } = rig(CATALOG);
    try {
      await invokeSettings({
        textGeneration: "codex",
        textGenerationModelID: "gpt-5.4-mini",
        textGenerationEffort: "high",
      });
      expect(engine.snapshot().settings.textGenerationEffort).toBe("high");

      await invokeSettings({ textGenerationEffort: "xhigh" });
      expect(engine.snapshot().settings.textGenerationModelID).toBe("gpt-5.4-mini");
      expect(engine.snapshot().settings.textGenerationEffort).toBeUndefined();

      await invokeSettings({
        textGeneration: "codex",
        textGenerationModelID: "gpt-5.4",
        textGenerationEffort: "xhigh",
      });
      expect(engine.snapshot().settings.textGenerationEffort).toBe("xhigh");

      await invokeSettings({ textGenerationModelID: "gpt-5.4-mini" });
      expect(engine.snapshot().settings.textGenerationModelID).toBe("gpt-5.4-mini");
      expect(engine.snapshot().settings.textGenerationEffort).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it("settings:set drops efforts for unknown models and unavailable catalogs", async () => {
    const unknownModel = rig(CATALOG);
    try {
      await unknownModel.invokeSettings({
        textGeneration: "codex",
        textGenerationModelID: "missing-model",
        textGenerationEffort: "high",
      });
      expect(unknownModel.engine.snapshot().settings.textGenerationModelID).toBe("missing-model");
      expect(unknownModel.engine.snapshot().settings.textGenerationEffort).toBeUndefined();
    } finally {
      unknownModel.store.close();
    }

    const unavailable = rig(null);
    try {
      await unavailable.invokeSettings({
        textGeneration: "codex",
        textGenerationModelID: "gpt-5.4-mini",
        textGenerationEffort: "high",
      });
      expect(unavailable.engine.snapshot().settings.textGenerationModelID).toBe("gpt-5.4-mini");
      expect(unavailable.engine.snapshot().settings.textGenerationEffort).toBeUndefined();
    } finally {
      unavailable.store.close();
    }
  });

  it("serializes text-generation IPC writes before validating the effective pair", async () => {
    const { engine, store, invokeSettings } = rig(CATALOG);
    try {
      await Promise.all([
        invokeSettings({ textGeneration: "codex", textGenerationModelID: "gpt-5.4" }),
        invokeSettings({ textGenerationEffort: "xhigh" }),
      ]);
      expect(engine.snapshot().settings.textGenerationModelID).toBe("gpt-5.4");
      expect(engine.snapshot().settings.textGenerationEffort).toBe("xhigh");
    } finally {
      store.close();
    }
  });

  it.each(["off", "automatic"] as const)(
    "serializes a %s write behind in-flight codex validation",
    async (choice) => {
      let releaseCatalog!: (models: CodexModelOption[]) => void;
      let catalogCalls = 0;
      const catalogGate = new Promise<CodexModelOption[]>((resolve) => {
        releaseCatalog = resolve;
      });
      const { engine, store, invokeSettings } = rig(() => {
        catalogCalls++;
        return catalogGate;
      });
      try {
        const codexWrite = invokeSettings({
          textGeneration: "codex",
          textGenerationModelID: "gpt-5.4-mini",
          textGenerationEffort: "high",
        });
        await vi.waitFor(() => expect(catalogCalls).toBe(1));
        const choiceWrite = invokeSettings({ textGeneration: choice });
        releaseCatalog(CATALOG);
        await Promise.all([codexWrite, choiceWrite]);
        expect(engine.snapshot().settings.textGeneration).toBe(choice);
      } finally {
        store.close();
      }
    },
  );

  it("local control preserves a valid effort and clears a stale one when re-saving codex", async () => {
    const { engine, store, svc, control } = rig(CATALOG);
    try {
      engine.setSettings({
        textGenerationModelID: "gpt-5.4",
        textGenerationEffort: "xhigh",
      });
      await control("settingsSet", {
        ticket: ticket(svc),
        key: "textGeneration",
        textGeneration: "codex",
      });
      expect(engine.snapshot().settings.textGenerationEffort).toBe("xhigh");

      engine.setSettings({ textGenerationModelID: "gpt-5.4-mini" });
      await control("settingsSet", {
        ticket: ticket(svc),
        key: "textGeneration",
        textGeneration: "codex",
      });
      expect(engine.snapshot().settings.textGenerationModelID).toBe("gpt-5.4-mini");
      expect(engine.snapshot().settings.textGenerationEffort).toBeUndefined();
    } finally {
      store.close();
    }
  });
});
