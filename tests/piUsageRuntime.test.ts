// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-25.
// Pi usage runtime ownership tests. Synthetic state only; no real credential,
// account or provider data is touched.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "../src/main/engine";
import { MockProvider } from "../src/main/mockProvider";
import { Store } from "../src/main/store";
import type { PiUsageSnapshot } from "../src/shared/piUsage";

const roots: string[] = [];
function fresh(): string {
  const root = mkdtempSync(join(tmpdir(), "tivano-pi-usage-runtime-"));
  roots.push(root);
  return root;
}
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function snapshot(percent: number): PiUsageSnapshot {
  return {
    providerID: "synthetic",
    providerName: "Synthetic Pi",
    windows: [{ id: "5h", title: "5-hour limit", percent }],
    refreshable: true,
  };
}

describe("Pi usage runtime ownership", () => {
  it("accepts session-level usage outside a turn, keeps it out of persistence, and clears it when the session exits", () => {
    const root = fresh();
    const store = new Store(root);
    store.open();
    const engine = new Engine(store, new MockProvider({ tickMs: 1 }), root, "0.0.0-test");
    const thread = engine.createThread(null, "pi usage");
    store.update((doc) => {
      doc.threads.find((row) => row.id === thread.id)!.provider = "pi";
    });

    engine.onPiUsageSnapshot(thread.id, snapshot(40));
    expect(engine.snapshot().threads.find((row) => row.id === thread.id)?.piUsage?.windows[0]?.percent).toBe(40);
    store.update((doc) => {
      const row = doc.threads.find((candidate) => candidate.id === thread.id)!;
      row.piSessionTokens = 135;
      row.piSessionCostUSD = 0.0125;
    });
    store.flushNow();
    const persisted = JSON.parse(readFileSync(join(root, "store.json"), "utf8")) as {
      threads: Array<Record<string, unknown>>;
    };
    const persistedThread = persisted.threads.find((row) => row.id === thread.id)!;
    expect(persistedThread.piUsage).toBeUndefined();
    expect(persistedThread.piSessionTokens).toBeUndefined();
    expect(persistedThread.piSessionCostUSD).toBeUndefined();

    engine.onProviderSessionExited(thread.id);
    const cleared = engine.snapshot().threads.find((row) => row.id === thread.id)!;
    expect(cleared.piUsage).toBeUndefined();
    expect(cleared.piSessionTokens).toBeUndefined();
    expect(cleared.piSessionCostUSD).toBeUndefined();
    store.close();

    const reopened = new Store(root);
    reopened.open();
    const reloaded = reopened.state.threads.find((row) => row.id === thread.id)!;
    expect(reloaded.piUsage).toBeUndefined();
    expect(reloaded.piSessionTokens).toBeUndefined();
    expect(reloaded.piSessionCostUSD).toBeUndefined();
    reopened.close();
  });
});
