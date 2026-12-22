// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F25 helper panels (frozen closeSubagent/showSubagentPanel): existing
// helper records can still fold into the sidebar while work continues and
// reopen beside their parent. The retired merge-link handoff no longer
// creates these threads; these fixtures model records already in a store.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "../src/main/engine";
import { MockProvider } from "../src/main/mockProvider";
import { Store } from "../src/main/store";
import type { ChatThread } from "../src/shared/types";

const roots: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "tivano-helper-"));
  roots.push(d);
  return d;
}
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

async function waitFor(cond: () => boolean, ms = 9_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 15));
  }
}

function make(tickMs = 1) {
  const root = tmp();
  const store = new Store(root);
  store.open();
  const engine = new Engine(store, new MockProvider({ tickMs }), root, "0.0.0-test");
  return { store, engine, root };
}

const thread = (engine: Engine, id: string) =>
  engine.snapshot().threads.find((t) => t.id === id);
const turn = (engine: Engine, id: string) => thread(engine, id)?.turn;

/** A stored pre-removal helper record. Creation is deliberately manual here:
 *  production no longer exposes a spawn operation, but existing stores can
 *  still contain these threads and their panel behavior remains supported. */
function legacyHelper(engine: Engine, parent: ChatThread, title = "Helper"): ChatThread {
  const helper = engine.createThread(parent.projectId, title);
  helper.parentThreadId = parent.id;
  helper.isInPanel = engine.snapshot().settings.hydraAutoOpensPanels !== false;
  engine.selectThread(parent.id);
  return helper;
}

describe("F25 existing helper panels (frozen closeSubagent/showSubagentPanel)", () => {
  it("close folds a running helper to the sidebar without cancelling its turn", async () => {
    const { engine } = make();
    const parent = engine.createThread(null, "parent");
    const helper = legacyHelper(engine, parent);
    engine.sendTurn(helper.id, "merge it [mock:approval]");
    await waitFor(() => turn(engine, helper.id)?.status === "waiting-approval");
    const approvalId = turn(engine, helper.id)!.approval!.id;

    engine.closeHelper(helper.id);
    const h = thread(engine, helper.id)!;
    expect(h.isInPanel).toBe(false);
    expect(turn(engine, helper.id)?.status).toBe("waiting-approval");
    engine.resolveApproval(helper.id, approvalId, "once");
    await waitFor(() => turn(engine, helper.id)?.status === "done");
    expect(thread(engine, helper.id)).toBeTruthy();
  });

  it("P2-40 Off flip folds an open helper without cancelling its turn", async () => {
    const { engine } = make();
    const parent = engine.createThread(null, "parent");
    const helper = legacyHelper(engine, parent);
    engine.sendTurn(helper.id, "merge it [mock:approval]");
    await waitFor(() => turn(engine, helper.id)?.status === "waiting-approval");
    const approvalId = turn(engine, helper.id)!.approval!.id;
    expect(thread(engine, helper.id)!.isInPanel).toBe(true);

    engine.setSettings({ hydraAutoOpensPanels: false });

    expect(thread(engine, helper.id)!.isInPanel).toBe(false);
    expect(turn(engine, helper.id)?.status).toBe("waiting-approval");
    engine.resolveApproval(helper.id, approvalId, "once");
    await waitFor(() => turn(engine, helper.id)?.status === "done");
  });

  it("does not mark a helper unread while its open panel is on screen", async () => {
    const { engine } = make();
    const parent = engine.createThread(null, "parent");
    const helper = legacyHelper(engine, parent);
    engine.sendTurn(helper.id, "answer directly");
    await waitFor(() => turn(engine, helper.id)?.status === "done");

    expect(thread(engine, helper.id)?.isInPanel).toBe(true);
    expect(engine.snapshot().selectedThreadId).toBe(parent.id);
    expect(thread(engine, helper.id)?.hasUnread).toBeFalsy();
  });

  it("showing a helper panel spends its unread mark", async () => {
    const { engine } = make();
    const parent = engine.createThread(null, "parent");
    const helper = legacyHelper(engine, parent);
    engine.sendTurn(helper.id, "answer directly");
    engine.closeHelper(helper.id);
    await waitFor(() => turn(engine, helper.id)?.status === "done");
    expect(thread(engine, helper.id)?.hasUnread).toBe(true);

    engine.showHelper(helper.id);
    expect(thread(engine, helper.id)?.isInPanel).toBe(true);
    expect(thread(engine, helper.id)?.hasUnread).toBe(false);
    expect(thread(engine, helper.id)?.unreadStatus).toBeUndefined();
  });

  it("showing the panel refuses an ordinary thread instead of turning it into a helper", () => {
    const { engine } = make();
    const ordinary = engine.createThread(null, "ordinary");

    expect(() => engine.showHelper(ordinary.id)).toThrow("thread is not a helper");
    expect(thread(engine, ordinary.id)?.isInPanel).toBeFalsy();
  });

  it("closing an already folded helper is a no-op that keeps its parent link", () => {
    const { engine } = make();
    const parent = engine.createThread(null, "parent");
    const helper = legacyHelper(engine, parent);
    engine.closeHelper(helper.id);
    const folded = thread(engine, helper.id)!;
    expect(folded.isInPanel).toBe(false);
    const updatedAt = folded.updatedAt;

    engine.closeHelper(helper.id);

    expect(thread(engine, helper.id)?.isInPanel).toBe(false);
    expect(thread(engine, helper.id)?.updatedAt).toBe(updatedAt);
    expect(thread(engine, helper.id)?.parentThreadId).toBe(parent.id);
  });

  it("showing a legacy helper selects its parent chat", () => {
    const { engine } = make();
    const parent = engine.createThread(null, "parent");
    const helper = legacyHelper(engine, parent);
    const other = engine.createThread(null, "other");
    engine.selectThread(other.id);

    engine.showHelper(helper.id);

    expect(engine.snapshot().selectedThreadId).toBe(parent.id);
    expect(thread(engine, helper.id)?.isInPanel).toBe(true);
  });

  it("showing one legacy helper folds its sibling panel without cancelling work", async () => {
    const { engine } = make();
    const parent = engine.createThread(null, "parent");
    const first = legacyHelper(engine, parent, "first");
    const second = legacyHelper(engine, parent, "second");
    engine.sendTurn(first.id, "merge it [mock:approval]");
    await waitFor(() => turn(engine, first.id)?.status === "waiting-approval");
    const approvalId = turn(engine, first.id)!.approval!.id;

    engine.showHelper(second.id);

    expect(thread(engine, first.id)?.isInPanel).toBe(false);
    expect(thread(engine, second.id)?.isInPanel).toBe(true);
    expect(turn(engine, first.id)?.status).toBe("waiting-approval");
    engine.resolveApproval(first.id, approvalId, "once");
    await waitFor(() => turn(engine, first.id)?.status === "done");
  });
});

describe("F25 floating panel size (frozen AppSettings.panelSize)", () => {
  it("helperPanelSize persists through a restart, clamped to sane bounds", () => {
    const { store, engine, root } = make();
    engine.setSettings({ helperPanelSize: { width: 480.6, height: 424.2 } });
    expect(engine.snapshot().settings.helperPanelSize).toEqual({
      width: 481,
      height: 424,
    });
    // Out-of-range drags clamp instead of corrupting the panel.
    engine.setSettings({ helperPanelSize: { width: 50, height: 99999 } });
    expect(engine.snapshot().settings.helperPanelSize).toEqual({
      width: 200,
      height: 4000,
    });
    engine.setSettings({ helperPanelSize: { width: 480, height: 424 } });
    store.close();

    const store2 = new Store(root);
    store2.open();
    const e2 = new Engine(store2, new MockProvider({ tickMs: 1 }), root, "0.0.0-test");
    expect(e2.snapshot().settings.helperPanelSize).toEqual({
      width: 480,
      height: 424,
    });
    store2.close();
  });
});
