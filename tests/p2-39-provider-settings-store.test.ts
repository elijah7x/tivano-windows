// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-19.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-25/P2-39 persistence tests for Settings > Providers visibility and switches.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "../src/main/engine";
import { MockProvider } from "../src/main/mockProvider";
import { Store, emptyStore } from "../src/main/store";
import { validateStoreFile } from "../src/main/storeDoc";

const dirs: string[] = [];
function fresh(): string {
  const d = mkdtempSync(join(tmpdir(), "tivano-p2-39-settings-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("P2-39 provider settings persistence", () => {
  it("store schema accepts the new optional keys and rejects malformed shapes", () => {
    const doc = emptyStore();
    const good = {
      ...doc,
      settings: {
        ...doc.settings,
        hiddenProviders: ["codex", "mock"],
        checksCLIUpdates: true,
        showsProviderUsage: true,
        showsProviderBinaryPaths: false,
      },
    };
    expect(validateStoreFile(good).settings.hiddenProviders).toEqual(["codex", "mock"]);
    expect(validateStoreFile(good).settings.checksCLIUpdates).toBe(true);
    expect(validateStoreFile(good).settings.showsProviderUsage).toBe(true);
    for (const bad of [["codex", 3], "", null]) {
      expect(() => validateStoreFile({ ...doc, settings: { ...doc.settings, hiddenProviders: bad } })).toThrow();
    }
  });

  it("engine dedupes hidden ids, persists switches, and omits an empty hidden list", () => {
    const root = fresh();
    const store = new Store(root);
    store.open();
    const engine = new Engine(store, new MockProvider({ tickMs: 1 }), root, "0.0.0-test");
    engine.setSettings({
      hiddenProviders: ["codex", "mock", "codex"],
      checksCLIUpdates: true,
      showsProviderUsage: false,
      showsProviderBinaryPaths: true,
    });
    store.flushNow();
    const written = JSON.parse(readFileSync(join(root, "store.json"), "utf8")) as {
      settings: { hiddenProviders?: string[]; checksCLIUpdates?: boolean; showsProviderUsage?: boolean; showsProviderBinaryPaths?: boolean };
    };
    expect(written.settings.hiddenProviders).toEqual(["codex", "mock"]);
    expect(written.settings.checksCLIUpdates).toBe(true);
    expect(written.settings.showsProviderUsage).toBe(false);
    expect(written.settings.showsProviderBinaryPaths).toBe(true);
    engine.setSettings({ hiddenProviders: [] });
    store.flushNow();
    const cleared = JSON.parse(readFileSync(join(root, "store.json"), "utf8")) as {
      settings: { hiddenProviders?: string[] };
    };
    expect(cleared.settings.hiddenProviders).toBeUndefined();
    store.close();
  });
});
