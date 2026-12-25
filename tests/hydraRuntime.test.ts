// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-21.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F22 Hydra runtime — engine slice (frozen delegation loop): streamed
// delegation spawns rostered heads, heads report back as a batched
// message once the batch settles and the lead is idle, a stopped head
// reports honestly, refusals land in the lead's queue, and an
// interrupted lead turn never claims heads it didn't send.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "../src/main/engine";
import { MockProvider } from "../src/main/mockProvider";
import { ProjectRuntimePaths } from "../src/main/projectRuntimePaths";
import type { ProviderAdapter, ProviderCallbacks } from "../src/main/provider";
import { Store } from "../src/main/store";
import { visibleThreads } from "../src/shared/threadOrder";

const roots: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "tivano-hydra-"));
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

function make(tickMs = 1, workspaceGrants = false) {
  const root = tmp();
  const store = new Store(root);
  store.open();
  const paths = workspaceGrants
    ? new ProjectRuntimePaths([], join(root, "grants.json"), root)
    : undefined;
  const engine = new Engine(store, new MockProvider({ tickMs }), root, "0.0.0-test", paths);
  return { store, engine, root };
}

const thread = (engine: Engine, id: string) =>
  engine.snapshot().threads.find((t) => t.id === id)!;
const heads = (engine: Engine, leadId: string) =>
  engine
    .snapshot()
    .threads.filter((t) => t.hydraHead?.leadId === leadId)
    .sort((a, b) => a.hydraHead!.spawnedAt - b.hydraHead!.spawnedAt);

async function exerciseHydraOffQueue(mode: "global" | "thread") {
  const { engine, store } = make();
  engine.setSettings({ hydraMaxHeads: 1 });
  const lead = engine.createThread(null, "lead");

  // Cap 1: one real head occupies the only slot and parks on approval.
  engine.sendTurn(lead.id, "go [mock:hydra-wait]");
  await waitFor(
    () =>
      thread(engine, lead.id).turn?.status === "done" &&
      heads(engine, lead.id).length === 1 &&
      heads(engine, lead.id)[0]!.turn?.status === "waiting-approval",
  );

  // A later lead turn creates a separate batch whose only delegation is
  // cap-held. This is the stranded-queue shape the adaptive switch audit
  // found: the earlier head belongs to a different batch and will settle
  // after Hydra is off.
  engine.sendTurn(lead.id, "again [mock:hydra-waitq]");
  const e = engine as any;
  await waitFor(
    () =>
      (e.hydraWaiting.get(lead.id)?.length ?? 0) === 1 &&
      thread(engine, lead.id).turn?.status === "done",
  );
  const queuedBatch = e.hydraWaiting.get(lead.id)![0]!.batchId as string;
  expect(e.hydraBatchRequest.has(queuedBatch)).toBe(true);
  expect(e.hydraBatchGen.has(queuedBatch)).toBe(true);
  expect(e.hydraBatchJob.has(queuedBatch)).toBe(true);
  const job = () =>
    thread(engine, lead.id).hydraJobs?.find((j) => j.id === queuedBatch);
  expect(job()).toMatchObject({ isOpen: true });

  if (mode === "global") {
    engine.setSettings({ hydraEnabled: false });
  } else {
    engine.setThreadHydra(lead.id, false);
  }

  // The queue and the queue-only batch's bookkeeping disappear together;
  // the synthetic job settles instead of remaining open forever.
  expect(e.hydraWaiting.get(lead.id) ?? []).toHaveLength(0);
  expect(e.hydraBatchRequest.has(queuedBatch)).toBe(false);
  expect(e.hydraBatchGen.has(queuedBatch)).toBe(false);
  expect(e.hydraBatchJob.has(queuedBatch)).toBe(false);
  expect(job()).toMatchObject({
    isOpen: false,
    ending: "stopped",
    merge: "nothing",
  });

  // The earlier head is real work, not queue bookkeeping: it can finish,
  // its report flushes, and afterwards the adaptive switch is free.
  engine.stopHydraHead(heads(engine, lead.id)[0]!.id);
  await waitFor(() =>
    thread(engine, lead.id).messages.some((m) =>
      m.content.includes("Hydra reports:"),
    ),
  );
  await waitFor(() => thread(engine, lead.id).turn?.status === "done");
  expect(() => engine.setSubagentMode(lead.id, "adaptive")).not.toThrow();
  expect(thread(engine, lead.id).subagentMode).toBe("adaptive");
  store.close();
}

describe("F22 Hydra runtime (frozen delegation slice)", () => {
  it("a delegation block spawns rostered heads; their reports land batched", async () => {
    const { engine, store } = make();
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "split this up [mock:hydra]");
    await waitFor(() => heads(engine, lead.id).length === 2);

    const team = heads(engine, lead.id);
    expect(team.map((h) => h.hydraHead!.name)).toEqual(["Hank", "Walter"]);
    // tickMs=1 heads can already be finished by first observation.
    expect(
      team.every((h) =>
        ["running", "completed"].includes(h.hydraHead!.status),
      ),
    ).toBe(true);
    // Heads live in the panel, never the sidebar order.
    expect(
      visibleThreads([], engine.snapshot().threads).some((t) => t.hydraHead),
    ).toBe(false);
    expect(lead.hydraSpawnCount).toBe(2);

    await waitFor(() =>
      heads(engine, lead.id).every((h) => h.hydraHead!.status === "completed"),
    );
    // The batch's reports arrive together as one lead turn.
    await waitFor(() =>
      thread(engine, lead.id).messages.some(
        (m) => m.role === "user" && m.content.includes("Hydra reports:"),
      ),
    );
    const report = thread(engine, lead.id).messages.find((m) =>
      m.content.includes("Hydra reports:"),
    )!;
    expect(report.content).toContain("Hank");
    expect(report.content).toContain("Walter");
    expect(report.content).toContain("are there already");
    await waitFor(() => thread(engine, lead.id).turn?.status === "done");
    store.close();
  });

  it("steering a finished head runs it again and reports fresh (frozen steer)", async () => {
    const { engine, store } = make();
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "split this up [mock:hydra]");
    await waitFor(() =>
      heads(engine, lead.id).every((h) => h.hydraHead!.status === "completed"),
    );
    await waitFor(() =>
      thread(engine, lead.id).messages.some((m) =>
        m.content.includes("Hydra reports:"),
      ),
    );
    const hank = heads(engine, lead.id).find(
      (h) => h.hydraHead!.name === "Hank",
    )!;
    const firstBatch = hank.hydraHead!.batchId;

    engine.sendTurn(hank.id, "keep going on it");
    // The steer marks the head at work again and re-times it.
    expect(hank.hydraHead!.status).toBe("running");
    expect(hank.hydraHead!.batchId).toBe(`steer-${hank.turn!.id}`);
    await waitFor(() => hank.hydraHead!.status === "completed");
    expect(hank.hydraHead!.batchId).not.toBe(firstBatch);

    // Its report reaches the lead as a fresh, solo-batch message.
    await waitFor(
      () =>
        thread(engine, lead.id).messages.filter((m) =>
          m.content.includes("Hydra reports:"),
        ).length === 2,
    );
    const second = thread(engine, lead.id)
      .messages.filter((m) => m.content.includes("Hydra reports:"))
      .at(-1)!;
    expect(second.content).toContain("Hank");
    expect(second.content).not.toContain("Walter");
    await waitFor(() => thread(engine, lead.id).turn?.status === "done");
    store.close();
  });

  it("steering while a head still runs queues through the normal follow-up path", async () => {
    const { engine, store } = make(400); // slow: the head stays running
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "go [mock:hydra]");
    await waitFor(
      () =>
        heads(engine, lead.id).length === 2 &&
        heads(engine, lead.id).every((h) => h.turn?.status === "running"),
    );
    const hank = heads(engine, lead.id)[0]!;
    // Busy: sendTurn throws — the frozen steering queue is the follow-up
    // path, which the composer drains when the turn ends.
    expect(() => engine.sendTurn(hank.id, "and one more thing")).toThrow();
    engine.enqueueFollowUp(hank.id, "and one more thing");
    // The queued steer goes out as its own turn once the running one ends.
    await waitFor(
      () =>
        hank.messages.some(
          (m) => m.role === "user" && m.content === "and one more thing",
        ),
      15_000,
    );
    store.close();
  }, 20_000);

  it("a second delegation turn wears the next roster names", async () => {
    const { engine, store } = make();
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "go [mock:hydra]");
    await waitFor(() => heads(engine, lead.id).length === 2);
    await waitFor(() => thread(engine, lead.id).turn?.status === "done");
    // report turn lands and finishes
    await waitFor(() =>
      thread(engine, lead.id).messages.some((m) => m.content.includes("Hydra reports:")),
    );
    await waitFor(() => thread(engine, lead.id).turn?.status === "done");
    engine.sendTurn(lead.id, "again [mock:hydra]");
    await waitFor(() => heads(engine, lead.id).length === 4);
    const names = heads(engine, lead.id).map((h) => h.hydraHead!.name);
    expect(names.slice(2)).toEqual(["Ada", "Otto"]);
    await waitFor(() => thread(engine, lead.id).turn?.status === "done", 15_000);
    store.close();
  });

  it("stopHydraHead turns a held head into an honest stopped report", async () => {
    const { engine, store } = make();
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "go [mock:hydra-wait]");
    await waitFor(
      () =>
        heads(engine, lead.id).length === 1 &&
        heads(engine, lead.id)[0]!.turn?.status === "waiting-approval",
    );
    const head = heads(engine, lead.id)[0]!;
    engine.stopHydraHead(head.id);
    await waitFor(() => head.hydraHead!.status === "stopped");
    await waitFor(() =>
      thread(engine, lead.id).messages.some((m) =>
        m.content.includes("Hydra reports:"),
      ),
    );
    const report = thread(engine, lead.id).messages.find((m) =>
      m.content.includes("Hydra reports:"),
    )!;
    expect(report.content).toContain("stopped by the user");
    store.close();
  });

  it("a head parked on an approval is noted to the lead and returns to work", async () => {
    const { engine, store } = make();
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "go [mock:hydra-wait]");
    await waitFor(
      () =>
        heads(engine, lead.id).length === 1 &&
        heads(engine, lead.id)[0]!.turn?.status === "waiting-approval",
    );
    const head = heads(engine, lead.id)[0]!;
    // Waiting is a turn state — the head record stays running so the
    // panel can read the pending reason off the turn (frozen).
    expect(head.hydraHead!.status).toBe("running");
    await waitFor(() =>
      thread(engine, lead.id).messages.some((m) =>
        m.content.includes("is waiting for your answer"),
      ),
    );
    const note = thread(engine, lead.id).messages.find((m) =>
      m.content.includes("is waiting for your answer"),
    )!;
    expect(note.kind).toBe("notice");
    expect(note.hydraHeadId).toBe(head.id);
    expect(note.content).toContain(
      "Hank is waiting for your answer. Click to reply.",
    );
    engine.resolveApproval(head.id, head.turn!.approval!.id, "once");
    await waitFor(() => head.hydraHead!.status === "completed");
    store.close();
  });

  it("a head parked on a question is noted and resumes when answered", async () => {
    const { engine, store } = make();
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "go [mock:hydra-waitq]");
    await waitFor(
      () =>
        heads(engine, lead.id).length === 1 &&
        heads(engine, lead.id)[0]!.turn?.question?.status === "pending",
    );
    const head = heads(engine, lead.id)[0]!;
    expect(head.turn?.status).toBe("running");
    expect(head.hydraHead!.status).toBe("running");
    await waitFor(() =>
      thread(engine, lead.id).messages.some((m) =>
        m.content.includes("is waiting for your answer"),
      ),
    );
    engine.answerQuestion(head.id, "mock-q-1", { q1: ["continue"] });
    await waitFor(() => head.hydraHead!.status === "completed");
    store.close();
  });

  it("Hydra off refuses the delegation into the lead's queue", async () => {
    const { engine, store } = make();
    engine.setSettings({ hydraEnabled: false });
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "go [mock:hydra]");
    await waitFor(() => thread(engine, lead.id).turn?.status === "done");
    expect(heads(engine, lead.id)).toHaveLength(0);
    await waitFor(() =>
      thread(engine, lead.id).messages.some((m) =>
        m.content.includes("Hydra did not send the head"),
      ),
    );
    store.close();
  });

  it("an interrupted lead turn strips the block and notes unsent heads", async () => {
    const { engine, store } = make(50); // slow enough to cancel mid-block
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "go [mock:hydra]");
    await waitFor(() => heads(engine, lead.id).length === 1);
    engine.cancelTurn(lead.id);
    await waitFor(
      () => thread(engine, lead.id).turn?.status === "cancelled",
    );
    const msg = thread(engine, lead.id).messages.find(
      (m) => m.role === "assistant",
    )!;
    expect(msg.content).not.toContain("```hydra");
    expect(msg.content).toContain("never went out");
    await waitFor(
      () => heads(engine, lead.id)[0]!.hydraHead!.status === "completed",
    );
    store.close();
  });

  it("stopHydraHead rejects a non-head thread", () => {
    const { engine, store } = make();
    const lead = engine.createThread(null, "lead");
    expect(() => engine.stopHydraHead(lead.id)).toThrow("not a hydra head");
    store.close();
  });

  it("head metadata survives a store round-trip", async () => {
    const { engine, store, root } = make();
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "go [mock:hydra]");
    await waitFor(() => heads(engine, lead.id).length === 2);
    store.close();

    const store2 = new Store(root);
    store2.open();
    const reloaded = store2.state.threads.find((t) => t.hydraHead);
    expect(reloaded?.hydraHead?.name).toBe("Hank");
    expect(reloaded?.hydraHead?.batchId).toBeTruthy();
    store2.close();
  });
});

// ---------------------------------------------------------------------------
// A58 — F22 pair binding: the stored pair's tier/provider now
// participates in dispatch; over-cap delegations queue (frozen
// hydraWaiting) instead of refusing; a finished turn marks its block
// hydra-sent; the lead's policy rides its turns.

import { newHydraPair, newHeadProfile } from "../src/shared/hydra";

describe("A58 pair binding (frozen hydraLaunch slice)", () => {
  it("a page cap paces extra delegations through the waiting queue", async () => {
    const { engine, store } = make();
    engine.setSettings({ hydraMaxHeads: 1 });
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "go [mock:hydra-waitmany]");
    // Cap 1: the held head is out; parts two+three wait in hydraWaiting.
    await waitFor(
      () =>
        heads(engine, lead.id).length === 1 &&
        heads(engine, lead.id)[0]!.turn?.status === "waiting-approval",
    );
    expect(heads(engine, lead.id)).toHaveLength(1);
    // Stopping the held head drains one waiting entry, which finishes
    // and drains the next — all three land as one batch report.
    engine.stopHydraHead(heads(engine, lead.id)[0]!.id);
    await waitFor(() => heads(engine, lead.id).length === 3);
    await waitFor(() =>
      heads(engine, lead.id).every((h) =>
        ["completed", "stopped"].includes(h.hydraHead!.status),
      ),
    );
    await waitFor(() =>
      thread(engine, lead.id).messages.some((m) =>
        m.content.includes("Hydra reports:"),
      ),
    );
    const report = thread(engine, lead.id).messages.find((m) =>
      m.content.includes("Hydra reports:"),
    )!;
    expect(report.content).toContain("Part two");
    expect(report.content).toContain("Part three");
    store.close();
  });

  it("an uncapped launch admits more than the retired eight-head synthetic ceiling", async () => {
    const { engine, store } = make();
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "go [mock:hydra-waitmany:10]");
    await waitFor(() => heads(engine, lead.id).length === 10);
    expect(heads(engine, lead.id)).toHaveLength(10);
    engine.stopHydraHead(heads(engine, lead.id)[0]!.id);
    await waitFor(() =>
      heads(engine, lead.id).every((h) =>
        ["completed", "stopped"].includes(h.hydraHead!.status),
      ),
    );
    store.close();
  }, 15000);

  it("a pair's conservative tier applies even without a page cap", async () => {
    const { engine, store } = make();
    const pair = { ...newHydraPair("mock"), concurrencyTier: "conservative" as const };
    engine.setSettings({ hydraPairs: [pair], lastHydraPairId: pair.id });
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "go [mock:hydra-waitmany:5]");
    await waitFor(
      () =>
        heads(engine, lead.id).length === 4 &&
        heads(engine, lead.id)[0]!.turn?.status === "waiting-approval",
    );
    // The pair's tier-derived cap is honoured: four run, one queues.
    expect(heads(engine, lead.id)).toHaveLength(4);
    engine.stopHydraHead(heads(engine, lead.id)[0]!.id);
    await waitFor(() => heads(engine, lead.id).length === 5);
    store.close();
  }, 15000);

  // #102 (audit follow-up on #95): the adaptive lock also counts the
  // cap-held waiting queue — frozen canSwitchChimeraMode requires
  // hydraWaitingCount == 0, not just no running/pending heads.
  it("the adaptive mode switch refuses while delegations wait under the cap", async () => {
    const { engine, store } = make();
    engine.setSettings({ hydraMaxHeads: 1 });
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "go [mock:hydra-waitmany]");
    await waitFor(
      () =>
        heads(engine, lead.id).length === 1 &&
        heads(engine, lead.id)[0]!.turn?.status === "waiting-approval",
    );
    // Two delegations sit in hydraWaiting AND the held head keeps the
    // lead busy — the combined guard refuses either way.
    expect(() => engine.setSubagentMode(lead.id, "adaptive")).toThrow(
      /switch modes/,
    );
    // Non-adaptive switches stay free (frozen: only the adaptive edge
    // is locked).
    expect(() => engine.setSubagentMode(lead.id, "same")).not.toThrow();
    store.close();
  });

  // The queued-cap scenario above always has the held head busy too, so
  // it cannot prove the queue term alone refuses. A public flow can still
  // strand the queue: deleting the occupying head removes the head thread
  // without synthesizing a finish report, while the later turn's cap-held
  // delegation remains queued. With no head or pending report left,
  // hydraLeadBusy is false, so only the waiting-queue clause can throw.
  it("the waiting queue alone locks the adaptive switch", async () => {
    const { engine, store } = make();
    engine.setSettings({ hydraMaxHeads: 1 });
    const lead = engine.createThread(null, "lead");
    const internal = engine as unknown as {
      hydraWaiting: Map<string, unknown[]>;
      hydraPendingReports: Map<string, unknown[]>;
    };

    engine.sendTurn(lead.id, "go [mock:hydra-wait]");
    await waitFor(
      () =>
        thread(engine, lead.id).turn?.status === "done" &&
        heads(engine, lead.id).length === 1 &&
        heads(engine, lead.id)[0]!.turn?.status === "waiting-approval",
    );
    engine.sendTurn(lead.id, "again [mock:hydra-waitq]");
    await waitFor(
      () =>
        thread(engine, lead.id).turn?.status === "done" &&
        (internal.hydraWaiting.get(lead.id)?.length ?? 0) === 1,
    );

    engine.deleteThread(heads(engine, lead.id)[0]!.id);

    // Controls: the queue was reached publicly and nothing else is at
    // work — no head remains and no finish report was synthesized.
    expect(heads(engine, lead.id)).toHaveLength(0);
    expect(internal.hydraWaiting.get(lead.id) ?? []).toHaveLength(1);
    expect(internal.hydraPendingReports.get(lead.id) ?? []).toHaveLength(0);
    expect(() => engine.setSubagentMode(lead.id, "adaptive")).toThrow(
      /switch modes/,
    );
    expect(() => engine.setSubagentMode(lead.id, "same")).not.toThrow();
    store.close();
  });

  it("app-wide Hydra off clears a later turn's cap-held batch bookkeeping and frees the adaptive switch", async () => {
    await exerciseHydraOffQueue("global");
  });

  it("per-chat Hydra off clears a later turn's cap-held batch bookkeeping and frees the adaptive switch", async () => {
    await exerciseHydraOffQueue("thread");
  });

  it("leaving adaptive also refuses while delegations wait", async () => {
    const { engine, store } = make();
    engine.setSettings({ hydraMaxHeads: 1, chimeraAutoDispatch: true });
    const lead = engine.createThread(null, "lead");
    engine.setSubagentMode(lead.id, "adaptive");
    engine.sendTurn(lead.id, "go [mock:hydra-waitmany]");
    await waitFor(
      () =>
        heads(engine, lead.id).length === 1 &&
        heads(engine, lead.id)[0]!.turn?.status === "waiting-approval",
    );
    expect(() => engine.setSubagentMode(lead.id, "same")).toThrow(
      /switch modes/,
    );
    store.close();
  });

  it("withdrawn pair profiles do not route heads away from the shared worker fields", async () => {
    const { engine, store } = make();
    const profile = {
      ...newHeadProfile("deep"),
      model: "fixture-deep",
      effort: "high",
    };
    const pair = {
      ...newHydraPair("mock"),
      workerModel: "shared-worker",
      workerEffort: "low",
      headProfiles: [profile],
    };
    engine.setSettings({ hydraPairs: [pair], lastHydraPairId: pair.id });
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "go [mock:hydra-profile]");
    await waitFor(() => heads(engine, lead.id).length === 2);
    for (const head of heads(engine, lead.id)) {
      expect(head!.hydraHead!.profile).toBeUndefined();
      expect(head!.title).not.toContain("· deep");
      expect(head!.codexModel).toBe("shared-worker");
      expect(head!.codexEffort).toBe("low");
    }
    await waitFor(() => thread(engine, lead.id).turn?.status === "done");
    store.close();
  });

  it("a saved foreign-provider profile stays inert as well", async () => {
    const { engine, store } = make();
    const profile = {
      ...newHeadProfile("deep"),
      provider: "other-provider",
      model: "fixture-deep",
    };
    const pair = { ...newHydraPair("mock"), headProfiles: [profile] };
    engine.setSettings({ hydraPairs: [pair], lastHydraPairId: pair.id });
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "go [mock:hydra-profile]");
    await waitFor(() => heads(engine, lead.id).length === 2);
    const [first] = heads(engine, lead.id);
    // v3.4 withdraws profile routing entirely: no profile mark or model.
    expect(first!.hydraHead!.profile).toBeUndefined();
    expect(first!.codexModel).toBeUndefined();
    await waitFor(() => thread(engine, lead.id).turn?.status === "done");
    store.close();
  });

  it("the same-model effort tempering setting lowers heads to the working rung", async () => {
    const { engine, store } = make();
    const internal = engine as any;
    internal.provider.cachedModelCatalog = () => [
      { id: "fixture-model", name: "Fixture", efforts: ["low", "medium", "high"], isDefault: true },
    ];
    const lead = engine.createThread(null, "lead");
    engine.setThreadModel(lead.id, "fixture-model", "high");
    engine.sendTurn(lead.id, "go [mock:hydra]");
    await waitFor(() => heads(engine, lead.id).length === 2);
    expect(heads(engine, lead.id).every((h) => h.codexEffort === "medium")).toBe(true);

    engine.setSettings({ hydraTempersHeadEffort: false });
    const leadUntempered = engine.createThread(null, "leadUntempered");
    engine.setThreadModel(leadUntempered.id, "fixture-model", "high");
    engine.sendTurn(leadUntempered.id, "go [mock:hydra]");
    await waitFor(() => heads(engine, leadUntempered.id).length === 2);
    expect(heads(engine, leadUntempered.id).every((h) => h.codexEffort === "high")).toBe(true);
    store.close();
  });

  it("a pair effort outside the worker model's catalog scale is dropped", async () => {
    const { engine, store } = make();
    const internal = engine as any;
    internal.provider.cachedModelCatalog = () => [
      { id: "fixture-model", name: "Fixture", efforts: ["low", "medium", "high"], isDefault: true },
    ];
    const pair = {
      ...newHydraPair("mock"),
      workerModel: "fixture-model",
      workerEffort: "xhigh",
    };
    engine.setSettings({ hydraPairs: [pair], lastHydraPairId: pair.id });
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "go [mock:hydra]");
    await waitFor(() => heads(engine, lead.id).length === 2);
    expect(heads(engine, lead.id).every((h) => h.codexModel === "fixture-model")).toBe(true);
    expect(heads(engine, lead.id).every((h) => h.codexEffort === undefined)).toBe(true);
    store.close();
  });

  it("a pair sending heads elsewhere keeps them local and says so once", async () => {
    const { engine, store } = make();
    const pair = {
      ...newHydraPair("mock"),
      workerProvider: "other-provider",
      workerModel: "foreign-model",
    };
    engine.setSettings({ hydraPairs: [pair], lastHydraPairId: pair.id });
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "go [mock:hydra]");
    await waitFor(() => heads(engine, lead.id).length === 2);
    // The foreign worker model was never honoured — heads keep the
    // chat's own (none seeded).
    expect(heads(engine, lead.id).every((h) => h.codexModel === undefined)).toBe(
      true,
    );
    const notes = thread(engine, lead.id).messages.filter((m) =>
      m.content.includes("is not installed on this PC"),
    );
    expect(notes).toHaveLength(1);
    expect(notes[0]!.content).toContain("other-provider");
    store.close();
  });

  it("a pair stored for another provider binds nothing", async () => {
    const { engine, store } = make();
    const pair = { ...newHydraPair("other-provider"), concurrencyTier: "conservative" as const };
    engine.setSettings({ hydraPairs: [pair], lastHydraPairId: pair.id });
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "go [mock:hydra]");
    // The pair's tier would bound the heads if it applied — it does not.
    await waitFor(() => heads(engine, lead.id).length === 2);
    store.close();
  });

  it("a completed lead turn marks its block hydra-sent", async () => {
    const { engine, store } = make();
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "go [mock:hydra]");
    await waitFor(() => thread(engine, lead.id).turn?.status === "done");
    const msg = thread(engine, lead.id).messages.find(
      (m) => m.role === "assistant",
    )!;
    expect(msg.content).toContain("```hydra-sent");
    expect(msg.content).not.toMatch(/```hydra[ \t]*\n/);
    store.close();
  });

  it("the lead policy reaches the provider on a Hydra-on user turn", async () => {
    const { engine, store } = make();
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "hello");
    await waitFor(() => thread(engine, lead.id).turn?.status === "done");
    // The mock echoes the bounded tail of the wire prompt — the
    // policy's own tail proves the preamble was delivered.
    const reply = thread(engine, lead.id).messages.find(
      (m) => m.role === "assistant",
    )!;
    expect(reply.content).toContain("settled or fixed yourself");
    // Hydra off — no policy.
    engine.setSettings({ hydraEnabled: false });
    const lead2 = engine.createThread(null, "lead2");
    engine.sendTurn(lead2.id, "hello");
    await waitFor(() => thread(engine, lead2.id).turn?.status === "done");
    const reply2 = thread(engine, lead2.id).messages.find(
      (m) => m.role === "assistant",
    )!;
    expect(reply2.content).not.toContain("settled or fixed yourself");
    store.close();
  });
});

// ---------------------------------------------------------------------------
// P1-19 (2.2.12 parity): a head that cannot start ends failed — never
// running without a turn, never with its watchdog armed — and its
// explanation reaches the lead even while the lead is idle (frozen
// failHydraRoute + hydraHeadFinished's immediate flush). A routing
// error shows once, not again with each later message.

describe("P1-19 failed spawns (frozen failHydraRoute)", () => {
  it("an unroutable head ends failed; the routing note shows once", async () => {
    const { engine, store } = make();
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "go [mock:hydra-badroute]");
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    await waitFor(() => head.hydraHead!.status === "failed");
    // Failed at spawn: it never held a turn and no watchdog stays armed.
    expect(head.turn).toBeNull();
    expect(head.hydraHead!.summary).toContain("no project named ghost-proj");
    expect(
      (engine as unknown as { hydraWatchdogs: Map<string, unknown> })
        .hydraWatchdogs.has(head.id),
    ).toBe(false);
    // The routing error lands once on the lead's timeline…
    const notes = () =>
      thread(engine, lead.id).messages.filter(
        (m) =>
          m.kind === "notice" && m.content.includes("no project named ghost-proj"),
      );
    await waitFor(() => notes().length === 1);
    // …and inside the head's report, delivered once the lead is idle.
    await waitFor(() =>
      thread(engine, lead.id).messages.some((m) =>
        m.content.includes("Hydra reports:"),
      ),
    );
    const report = thread(engine, lead.id).messages.find((m) =>
      m.content.includes("Hydra reports:"),
    )!;
    expect(report.content).toContain("no project named ghost-proj");
    await waitFor(() => thread(engine, lead.id).turn?.status === "done");
    // A later lead turn must not re-show the routing error.
    engine.sendTurn(lead.id, "thanks");
    await waitFor(() => thread(engine, lead.id).turn?.status === "done");
    expect(notes()).toHaveLength(1);
    store.close();
  });

  it("a queued head that cannot start still flushes its report to an idle lead", async () => {
    const { engine, store } = make();
    engine.setSettings({ hydraMaxHeads: 1 });
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "go [mock:hydra-waitroute]");
    // Cap 1: the held head is out; the unroutable entry waits in
    // hydraWaiting until the slot frees.
    await waitFor(
      () =>
        heads(engine, lead.id).length === 1 &&
        heads(engine, lead.id)[0]!.turn?.status === "waiting-approval",
    );
    await waitFor(() => thread(engine, lead.id).turn?.status === "done");
    // Stopping the held head frees the slot — the queued delegation
    // spawns while the lead is idle and fails at once; both reports
    // flush anyway rather than staying queued.
    engine.stopHydraHead(heads(engine, lead.id)[0]!.id);
    await waitFor(() => heads(engine, lead.id).length === 2);
    await waitFor(() =>
      heads(engine, lead.id).every((h) =>
        ["stopped", "failed"].includes(h.hydraHead!.status),
      ),
    );
    const failed = heads(engine, lead.id).find(
      (h) => h.hydraHead!.status === "failed",
    )!;
    expect(failed.turn).toBeNull();
    expect(failed.hydraHead!.summary).toContain("no project named ghost-proj");
    await waitFor(() =>
      thread(engine, lead.id).messages.some((m) =>
        m.content.includes("Hydra reports:"),
      ),
    );
    const report = thread(engine, lead.id).messages.find((m) =>
      m.content.includes("Hydra reports:"),
    )!;
    expect(report.content).toContain("no project named ghost-proj");
    expect(report.content).toContain("Hold for approval");
    store.close();
  });
});

// ---------------------------------------------------------------------------
// P1-21 (2.0.22/2.2.12 parity): a head that failed with a non-transient
// error before it said anything or ran a tool is a startup failure — the
// report gives ONE cause per provider, with the error shown once. A
// transient error never produces provider-broken wording.

describe("P1-21 startup failures (frozen startupFailure + per-provider cause)", () => {
  it("quiet-fail heads with a sibling done read as likely temporary", async () => {
    const { engine, store } = make();
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "go [mock:hydra-failstart]");
    await waitFor(() => heads(engine, lead.id).length === 3);
    await waitFor(() =>
      heads(engine, lead.id).every((h) =>
        ["completed", "failed"].includes(h.hydraHead!.status),
      ),
    );
    await waitFor(() =>
      thread(engine, lead.id).messages.some((m) =>
        m.content.includes("Hydra reports:"),
      ),
    );
    const report = thread(engine, lead.id).messages.find((m) =>
      m.content.includes("Hydra reports:"),
    )!;
    // Two heads failed the same way before any work: the error shows
    // once, the second names the first, and a completed sibling on the
    // same provider makes the cause read as likely temporary.
    expect(report.content).toContain("Same startup failure as Hank.");
    expect(report.content).toContain("likely temporary");
    expect(report.content).not.toContain("environment (its install");
    expect(report.content).not.toContain(
      "do it yourself or send it out again",
    );
    store.close();
  });

  it("a batch that all failed at start reads as the provider's environment", async () => {
    const { engine, store } = make();
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "go [mock:hydra-failall]");
    await waitFor(() => heads(engine, lead.id).length === 2);
    await waitFor(() =>
      heads(engine, lead.id).every(
        (h) => h.hydraHead!.status === "failed",
      ),
    );
    await waitFor(() =>
      thread(engine, lead.id).messages.some((m) =>
        m.content.includes("Hydra reports:"),
      ),
    );
    const report = thread(engine, lead.id).messages.find((m) =>
      m.content.includes("Hydra reports:"),
    )!;
    expect(report.content).toContain("Same startup failure as Hank.");
    expect(report.content).toContain("before doing any work");
    expect(report.content).toContain(
      "environment (its install, sign-in, configuration or MCP servers)",
    );
    expect(report.content).toContain("Do their parts yourself");
    expect(report.content).not.toContain("likely temporary");
    expect(report.content).not.toContain(
      "do it yourself or send it out again",
    );
    store.close();
  });

  it("a transient quiet-fail keeps the generic take-over wording", async () => {
    const { engine, store } = make();
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "go [mock:hydra-failtransient]");
    await waitFor(() => heads(engine, lead.id).length === 2);
    await waitFor(() =>
      heads(engine, lead.id).every((h) =>
        ["completed", "failed"].includes(h.hydraHead!.status),
      ),
    );
    await waitFor(() =>
      thread(engine, lead.id).messages.some((m) =>
        m.content.includes("Hydra reports:"),
      ),
    );
    const report = thread(engine, lead.id).messages.find((m) =>
      m.content.includes("Hydra reports:"),
    )!;
    expect(report.content).toContain(
      "do it yourself or send it out again",
    );
    expect(report.content).not.toContain("before doing any work");
    store.close();
  });
});

// ---------------------------------------------------------------------------
// P1-53 (v3.4.0 parity): background commands hold an otherwise finished
// Hydra job open, the frozen 30-minute cap wraps it with the commands named,
// and a quick resend retires the hold cleanly instead of producing a second
// stale job report.
describe("P1-53 Hydra background commands", () => {
  const reportText = (engine: Engine, leadId: string) =>
    thread(engine, leadId)
      .messages.filter((m) => m.content.includes("Hydra reports:"))
      .map((m) => m.content)
      .join("\n");

  it("a background command that finishes before the head report does not hold the job", async () => {
    const { engine, store } = make();
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "watch [mock:hydra-background]");
    await waitFor(() => reportText(engine, lead.id).includes("Short watcher"));
    expect(reportText(engine, lead.id)).not.toContain("wrapped up while background tasks are still running");
    expect(thread(engine, lead.id).hydraJobs?.every((j) => !j.isOpen)).toBe(true);
    store.close();
  });

  it("a still-running background command wraps at the hold deadline and is listed", async () => {
    const old = process.env.TIVANO_HYDRA_BACKGROUND_HOLD_MS;
    process.env.TIVANO_HYDRA_BACKGROUND_HOLD_MS = "500";
    try {
      const { engine, store } = make();
      const lead = engine.createThread(null, "lead");
      engine.sendTurn(lead.id, "watch [mock:hydra-lead-background-hold]");
      await waitFor(() =>
        heads(engine, lead.id).length === 1 &&
        heads(engine, lead.id).every((h) => h.hydraHead!.status === "completed") &&
        thread(engine, lead.id).turn?.status === "done",
      );
      expect(reportText(engine, lead.id)).toBe("");
      engine.clearFinishedHydraHeads(lead.id);
      expect(heads(engine, lead.id)[0]!.isInPanel).toBe(false);
      await waitFor(() => reportText(engine, lead.id).includes("wrapped up while background tasks are still running"));
      expect(reportText(engine, lead.id)).toContain("Start-Sleep 60 (synthetic background command)");
      expect(thread(engine, lead.id).hydraJobs?.every((j) => !j.isOpen)).toBe(true);
      store.close();
    } finally {
      if (old === undefined) delete process.env.TIVANO_HYDRA_BACKGROUND_HOLD_MS;
      else process.env.TIVANO_HYDRA_BACKGROUND_HOLD_MS = old;
    }
  }, 15_000);

  it("stopping a head releases its background hold and settles one honest report", async () => {
    const { engine, store } = make();
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "watch [mock:hydra-background-hold]");
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    await waitFor(
      () =>
        ((engine as unknown as { hydraBackgroundTasks: Map<string, string[]> })
          .hydraBackgroundTasks.get(head.id)?.length ?? 0) === 1,
    );
    engine.stopHydraHead(head.id);
    await waitFor(() => reportText(engine, lead.id).includes("Long watcher"));
    expect(reportText(engine, lead.id)).toContain("stopped by the user");
    expect(reportText(engine, lead.id)).toContain(
      "[Tivano] Background commands this sub-agent left running were stopped when it finished: Start-Sleep 60 (synthetic background command). Their results are missing; rerun them if they matter.",
    );
    expect(reportText(engine, lead.id)).not.toContain("wrapped up while background tasks are still running");
    expect(
      thread(engine, head.id).messages.some(
        (m) =>
          m.kind === "notice" &&
          m.noticeLevel === "error" &&
          m.content === "Stopped background tasks with the session: Start-Sleep 60 (synthetic background command).",
      ),
    ).toBe(true);
    expect(thread(engine, lead.id).hydraJobs?.every((j) => !j.isOpen)).toBe(true);
    store.close();
  }, 15_000);

  it("a completed head reports the background commands its ending session cut off", async () => {
    const { engine, store } = make();
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "watch [mock:hydra-background-hold]");
    await waitFor(() => reportText(engine, lead.id).includes("Long watcher"));
    expect(reportText(engine, lead.id)).toContain(
      "[Tivano] Background commands this sub-agent left running were stopped when it finished: Start-Sleep 60 (synthetic background command). Their results are missing; rerun them if they matter.",
    );
    expect(reportText(engine, lead.id)).not.toContain("wrapped up while background tasks are still running");
    const head = heads(engine, lead.id)[0]!;
    expect(
      thread(engine, head.id).messages.some(
        (m) =>
          m.kind === "notice" &&
          m.noticeLevel === "error" &&
          m.content === "Stopped background tasks with the session: Start-Sleep 60 (synthetic background command).",
      ),
    ).toBe(true);
    expect(thread(engine, lead.id).hydraJobs?.every((j) => !j.isOpen)).toBe(true);
    store.close();
  }, 15_000);

  it("reverting a held job retires its pending report before the hold can fire", async () => {
    const old = process.env.TIVANO_HYDRA_BACKGROUND_HOLD_MS;
    process.env.TIVANO_HYDRA_BACKGROUND_HOLD_MS = "80";
    try {
      const { engine, store } = make();
      const lead = engine.createThread(null, "lead");
      const firstTurn = engine.sendTurn(lead.id, "watch [mock:hydra-lead-background-hold]");
      await waitFor(() =>
        heads(engine, lead.id).length === 1 &&
        heads(engine, lead.id).every((h) => h.hydraHead!.status === "completed") &&
        thread(engine, lead.id).turn?.status === "done",
      );
      expect(reportText(engine, lead.id)).toBe("");
      await engine.revertTurn(lead.id, firstTurn.id);
      await new Promise((resolve) => setTimeout(resolve, 140));
      expect(reportText(engine, lead.id)).toBe("");
      expect(thread(engine, lead.id).hydraJobs?.every((j) => !j.isOpen)).toBe(true);
      store.close();
    } finally {
      if (old === undefined) delete process.env.TIVANO_HYDRA_BACKGROUND_HOLD_MS;
      else process.env.TIVANO_HYDRA_BACKGROUND_HOLD_MS = old;
    }
  }, 15_000);

  it("a quick resend retires the held job cleanly with one report and no stale footer", async () => {
    const old = process.env.TIVANO_HYDRA_BACKGROUND_HOLD_MS;
    process.env.TIVANO_HYDRA_BACKGROUND_HOLD_MS = "5000";
    try {
      const { engine, store } = make();
      const lead = engine.createThread(null, "lead");
      const firstTurn = engine.sendTurn(lead.id, "watch [mock:hydra-lead-background-hold]");
      await waitFor(() =>
        heads(engine, lead.id).length === 1 &&
        heads(engine, lead.id).every((h) => h.hydraHead!.status === "completed") &&
        thread(engine, lead.id).turn?.status === "done",
      );
      expect(reportText(engine, lead.id)).toBe("");
      await engine.resendTurn(lead.id, firstTurn.id, "split again [mock:hydra]");
      await waitFor(() => reportText(engine, lead.id).includes("Draft the outline"));
      expect(reportText(engine, lead.id)).not.toContain("wrapped up while background tasks are still running");
      expect(reportText(engine, lead.id)).not.toContain("Long watcher");
      expect(thread(engine, lead.id).messages.filter((m) => m.content.includes("Hydra reports:"))).toHaveLength(1);
      expect(thread(engine, lead.id).hydraJobs?.every((j) => !j.isOpen)).toBe(true);
      store.close();
    } finally {
      if (old === undefined) delete process.env.TIVANO_HYDRA_BACKGROUND_HOLD_MS;
      else process.env.TIVANO_HYDRA_BACKGROUND_HOLD_MS = old;
    }
  }, 15_000);
});

// ---------------------------------------------------------------------------
// P1-36 (v3.0.0 parity): sub-agent modes + the delegation budget —
// twenty rounds per request, three consecutive no-progress rounds,
// queued-heads note on the lead's wire prompt, and an authored message
// at most four refunded all-empty batches, and an authored message
// (never a report/refusal turn) restarting the count.

const budget = (engine: Engine) =>
  engine as unknown as {
    hydraRounds: Map<string, number>;
    hydraRefunds: Map<string, number>;
    hydraBudgetGen: Map<string, number>;
  };

describe("P1-36 sub-agent modes and the delegation budget", () => {
  it("stops delegating after 3 consecutive rounds without file changes or lead progress", { timeout: 20000 }, async () => {
    const { engine, store } = make();
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "split [mock:hydra-loop]");
    await waitFor(() =>
      thread(engine, lead.id).messages.some(
        (m) =>
          m.role === "user" &&
          m.content.includes("3 rounds in a row with no file changes or lead progress"),
      ),
    );
    await waitFor(() =>
      thread(engine, lead.id).messages.some(
        (m) =>
          m.role === "assistant" &&
          m.content.includes("Fixed reply from the **Mock Provider**"),
      ),
    );
    expect(heads(engine, lead.id)).toHaveLength(3);
    expect(budget(engine).hydraRounds.get(lead.id)).toBe(3);
    expect(budget(engine).hydraBudgetGen.get(lead.id)).toBe(1);
    store.close();
  });

  it("lead build progress resets the consecutive idle-round count once", { timeout: 20000 }, async () => {
    const { engine, store } = make();
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "split [mock:hydra-loop-lead-build]");
    await waitFor(() =>
      thread(engine, lead.id).messages.some(
        (m) =>
          m.role === "user" &&
          m.content.includes("3 rounds in a row with no file changes or lead progress"),
      ),
    );
    // Round 1 idles, the first report turn's build resets the count, and
    // rounds 2–4 then accumulate the three consecutive idle outcomes.
    expect(heads(engine, lead.id)).toHaveLength(4);
    expect(budget(engine).hydraRounds.get(lead.id)).toBe(4);
    store.close();
  });

  it("the 20-round budget refuses the 21st delegation round when every round makes progress", { timeout: 30000 }, async () => {
    const { engine, store } = make(1, true);
    const { project } = engine.openUserDirectory(tmp());
    const lead = engine.createThread(project.id, "lead");
    engine.sendTurn(lead.id, "split [mock:hydra-loop-touch]");
    await waitFor(() =>
      thread(engine, lead.id).messages.some(
        (m) =>
          m.role === "user" &&
          m.content.includes("used all 20 of its rounds of heads"),
      ),
    );
    await waitFor(() =>
      thread(engine, lead.id).messages.some(
        (m) =>
          m.role === "assistant" &&
          m.content.includes("Fixed reply from the **Mock Provider**"),
      ),
    );
    expect(heads(engine, lead.id)).toHaveLength(20);
    expect(budget(engine).hydraRounds.get(lead.id)).toBe(20);
    expect(budget(engine).hydraBudgetGen.get(lead.id)).toBe(1);
    store.close();
  });

  it("all-empty batches refund their round — at most four times a request", { timeout: 30000 }, async () => {
    const { engine, store } = make();
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "split [mock:hydra-loop-fail]");
    await waitFor(() =>
      thread(engine, lead.id).messages.some(
        (m) =>
          m.role === "user" &&
          m.content.includes("3 rounds in a row with no file changes or lead progress"),
      ),
    );
    // The first four rounds come back, so they never start the idle
    // streak. Once the refund tap closes, the next three empty rounds
    // stay charged and stop delegation after seven heads total.
    expect(heads(engine, lead.id)).toHaveLength(7);
    expect(budget(engine).hydraRounds.get(lead.id)).toBe(3);
    expect(budget(engine).hydraRefunds.get(lead.id)).toBe(4);
    store.close();
  });

  it("all-empty rounds count toward the idle stop once the refund cap is spent", { timeout: 20000 }, async () => {
    const { engine, store } = make();
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "split [mock:hydra-loop-fail]");
    budget(engine).hydraRefunds.set(lead.id, 4);
    await waitFor(() =>
      thread(engine, lead.id).messages.some(
        (m) =>
          m.role === "user" &&
          m.content.includes("3 rounds in a row with no file changes or lead progress"),
      ),
    );
    expect(heads(engine, lead.id)).toHaveLength(3);
    expect(budget(engine).hydraRounds.get(lead.id)).toBe(3);
    expect(budget(engine).hydraRefunds.get(lead.id)).toBe(4);
    store.close();
  });

  it("a batch that did something is never refunded", { timeout: 15000 }, async () => {
    const { engine, store } = make();
    const lead = engine.createThread(null, "lead");
    // Two quiet-fail heads plus one that completes: the batch is not
    // all-empty, so no round comes back.
    engine.sendTurn(lead.id, "split [mock:hydra-failstart]");
    await waitFor(() =>
      thread(engine, lead.id).messages.some((m) =>
        m.content.includes("Hydra reports:"),
      ),
    );
    await waitFor(() => thread(engine, lead.id).turn?.status === "done");
    expect(budget(engine).hydraRefunds.get(lead.id) ?? 0).toBe(0);
    expect(budget(engine).hydraRounds.get(lead.id)).toBe(1);
    store.close();
  });

  it("a block whose entries never went out cancels its round without using a refund", async () => {
    const { engine, store } = make();
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "do it [mock:hydra-nofiles]");
    await waitFor(() => thread(engine, lead.id).turn?.status === "done");
    expect(budget(engine).hydraRounds.get(lead.id) ?? 0).toBe(0);
    expect(budget(engine).hydraRefunds.get(lead.id) ?? 0).toBe(0);
    store.close();
  });

  it("the report-turn prompt sees the refunded round", async () => {
    const { engine, store } = make();
    const lead = engine.createThread(null, "lead");
    const e = engine as any;
    // A lead that spent its 20th round on an all-fail batch: the refund
    // lands BEFORE the report turn's prompt is built, so the lead is
    // told it may delegate again, not "no more heads".
    budget(engine).hydraRounds.set(lead.id, 20);
    e.hydraBudgetGen.set(lead.id, 1);
    e.hydraBatchGen.set("b1", 1);
    e.hydraPendingReports.set(lead.id, [
      {
        headIndex: 0,
        task: "probe",
        status: "failed",
        text: "boom",
        batchId: "b1",
        copyPath: "c:/scratch/b1",
      },
    ]);
    e.flushHydraReports(lead.id);
    await waitFor(() => thread(engine, lead.id).turn?.status === "done");
    const reply = thread(engine, lead.id)
      .messages.filter((m) => m.role === "assistant")
      .at(-1)!.content;
    expect(reply).toContain("send heads out again for exactly that");
    expect(reply).not.toContain("Send out no more heads");
    expect(budget(engine).hydraRounds.get(lead.id)).toBe(19);
    store.close();
  });

  it("an authored message restarts the budget", async () => {
    const { engine, store } = make();
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "split [mock:hydra]");
    await waitFor(() =>
      heads(engine, lead.id).every((h) => h.hydraHead!.status === "completed"),
    );
    // The report turn is non-authored: the spent round stays charged.
    await waitFor(() => thread(engine, lead.id).turn?.status === "done");
    expect(budget(engine).hydraRounds.get(lead.id)).toBe(1);
    engine.sendTurn(lead.id, "next request");
    expect(budget(engine).hydraRounds.get(lead.id) ?? 0).toBe(0);
    expect(budget(engine).hydraBudgetGen.get(lead.id)).toBe(2);
    store.close();
  });

  it("cap-held delegations announce themselves on the lead's next prompt", async () => {
    const { engine, store } = make();
    engine.setSettings({ hydraMaxHeads: 1 });
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "go [mock:hydra-waitmany]");
    await waitFor(
      () =>
        heads(engine, lead.id).length === 1 &&
        heads(engine, lead.id)[0]!.turn?.status === "waiting-approval",
    );
    await waitFor(() => thread(engine, lead.id).turn?.status === "done");
    // Two delegations wait under cap 1 — the chat receives one in-timeline
    // limit notice announcing the queued tasks, and the next lead prompt
    // opens with the frozen queued-heads note.
    const notices = thread(engine, lead.id).messages.filter(
      (m) =>
        m.kind === "notice" &&
        m.content.includes("Queued 2 sub-agent tasks"),
    );
    expect(notices).toHaveLength(1);
    expect(notices[0]!.content).toContain("up to 1 run in parallel");
    expect(notices[0]!.content).toContain("per Settings › Sub-agent Modes");
    engine.sendTurn(lead.id, "keep going");
    await waitFor(() =>
      thread(engine, lead.id).messages.some(
        (m) =>
          m.role === "assistant" &&
          m.content.includes("queued, not lost"),
      ),
    );
    const reply = thread(engine, lead.id).messages.find(
      (m) => m.role === "assistant" && m.content.includes("queued, not lost"),
    )!;
    expect(reply.content).toContain("2 of your tasks are queued");
    expect(reply.content).toContain("the cap allows 1 head at once");
    store.close();
  });

  it("Same-model default skips lastHydraPairId on new chats and deleteThread/mismatch clean budget maps", async () => {
    const { engine, store } = make();
    const pair = { ...newHydraPair("mock"), concurrencyTier: "conservative" as const };
    engine.setSettings({
      hydraPairs: [pair],
      lastHydraPairId: pair.id,
      subagentModeDefault: "same",
    });
    const lead = engine.createThread(null, "lead");
    expect(lead.subagentMode).toBe("same");
    expect(lead.hydraPairId).toBeUndefined();
    // Switching a Same-model chat to Preset later does not resurrect the old pair.
    engine.setSubagentMode(lead.id, "preset");
    expect(thread(engine, lead.id).hydraPairId).toBeUndefined();

    // Stale-generation batch entries are deleted on flush, and deleteThread
    // drops all per-thread budget maps.
    const e = engine as any;
    budget(engine).hydraRounds.set(lead.id, 2);
    budget(engine).hydraRounds.set(`${lead.id}:turn-1`, 1);
    budget(engine).hydraRefunds.set(lead.id, 1);
    budget(engine).hydraBudgetGen.set(lead.id, 2);
    e.hydraBatchGen.set("stale-batch", 1);
    e.hydraPendingReports.set(lead.id, [
      {
        headIndex: 0,
        task: "probe",
        status: "failed",
        text: "boom",
        batchId: "stale-batch",
        copyPath: join(tmp(), "stale"),
      },
    ]);
    e.flushHydraReports(lead.id);
    expect(e.hydraBatchGen.has("stale-batch")).toBe(false);
    expect(budget(engine).hydraRounds.get(lead.id)).toBe(2);

    e.hydraQueueNoted.add(`${lead.id}:b-q`);
    engine.deleteThread(lead.id);
    expect(budget(engine).hydraRounds.has(lead.id)).toBe(false);
    expect(budget(engine).hydraRounds.has(`${lead.id}:turn-1`)).toBe(false);
    expect(budget(engine).hydraRefunds.has(lead.id)).toBe(false);
    expect(budget(engine).hydraBudgetGen.has(lead.id)).toBe(false);
    expect(e.hydraQueueNoted.has(`${lead.id}:b-q`)).toBe(false);
    store.close();
  });

  it("Same-model ignores the saved pair's tier; Preset honours it", async () => {
    const { engine, store } = make();
    const pair = { ...newHydraPair("mock"), concurrencyTier: "conservative" as const };
    engine.setSettings({ hydraPairs: [pair], lastHydraPairId: pair.id });
    // Derived Preset: the chat inherits the last pair — the conservative
    // tier admits four and holds the fifth delegation back.
    const lead = engine.createThread(null, "lead");
    expect(lead.subagentMode).toBeUndefined();
    engine.sendTurn(lead.id, "go [mock:hydra-waitmany:5]");
    await waitFor(
      () =>
        heads(engine, lead.id).length === 4 &&
        heads(engine, lead.id)[0]!.turn?.status === "waiting-approval",
      20_000,
    );
    expect(heads(engine, lead.id)).toHaveLength(4);
    // Same-model: the pair's tier no longer applies — all five go out.
    const lead2 = engine.createThread(null, "lead2");
    engine.setSubagentMode(lead2.id, "same");
    expect(thread(engine, lead2.id).subagentMode).toBe("same");
    engine.sendTurn(lead2.id, "go [mock:hydra-waitmany:5]");
    await waitFor(() => heads(engine, lead2.id).length === 5, 20_000);
    store.close();
  }, 30_000);

  it("adaptive mode ignores a saved combo because roles own model routing", async () => {
    const { engine, store } = make();
    const pair = {
      ...newHydraPair("mock"),
      workerModel: "pair-worker",
      workerEffort: "low",
    };
    engine.setSettings({ chimeraAutoDispatch: true, hydraPairs: [pair], lastHydraPairId: pair.id });
    const lead = engine.createThread(null, "adaptivePairLead");
    expect(thread(engine, lead.id).hydraPairId).toBe(pair.id);
    engine.setSubagentMode(lead.id, "adaptive");
    engine.sendTurn(lead.id, "go [mock:hydra]");
    await waitFor(() => heads(engine, lead.id).length === 2);
    expect(heads(engine, lead.id).every((h) => h.codexModel === undefined)).toBe(true);
    expect(heads(engine, lead.id).every((h) => h.codexEffort === undefined)).toBe(true);
    await waitFor(() => thread(engine, lead.id).turn?.status === "done");
    store.close();
  });

  it("the adaptive mode's role instruction reaches the provider", async () => {
    const { engine, store } = make();
    const lead = engine.createThread(null, "lead");
    engine.setSubagentMode(lead.id, "adaptive");
    expect(engine.snapshot().settings.subagentModeDefault).toBe("adaptive");
    engine.sendTurn(lead.id, "hello");
    await waitFor(() => thread(engine, lead.id).turn?.status === "done");
    const reply = thread(engine, lead.id).messages.find(
      (m) => m.role === "assistant",
    )!;
    expect(reply.content).toContain('job title in "role"');
    store.close();
  });

  it("a `role` entry lands as the head's task (frozen Chimera field)", async () => {
    const { engine, store } = make();
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "go [mock:hydra-role]");
    await waitFor(() => heads(engine, lead.id).length === 1);
    expect(heads(engine, lead.id)[0]!.hydraHead!.task).toBe("Outline it");
    store.close();
  });
});

// ---------------------------------------------------------------------------
// P1-37 (v3.4.0 parity): adaptive sub-agent identities — the eight core built-ins
// plus custom presets numbered in the policy, "identity" entries resolving
// to a preset prompt + model pick, and the auto-dispatch note.

describe("P1-37 adaptive sub-agent identities", () => {
  it("the adaptive policy lists identities and the auto-dispatch note", async () => {
    const { engine, store } = make();
    const lead = engine.createThread(null, "lead");
    engine.setSubagentMode(lead.id, "adaptive");
    engine.setSettings({ chimeraAutoDispatch: true });
    engine.sendTurn(lead.id, "hello");
    await waitFor(() => thread(engine, lead.id).turn?.status === "done");
    const reply = thread(engine, lead.id).messages.find(
      (m) => m.role === "assistant",
    )!;
    expect(reply.content).toContain("sub-agent identities");
    expect(reply.content).toContain("1. Scout:");
    expect(reply.content).toContain("2. Writer:");
    expect(reply.content).toContain('"identity"');
    expect(reply.content).toContain("Heads go out at once");
    expect(reply.content).toContain("replaces any Hydra delegation rules");
    store.close();
  });

  it("an identity entry sends the preset prompt and its model pick", async () => {
    const { engine, store } = make();
    engine.setSettings({
      chimeraAutoDispatch: true,
      chimeraPresets: [
        {
          id: "c1",
          name: "Deep",
          specialty: "You dig deep for roots.",
          pick: { model: "deep-model" },
          enabled: true,
        },
      ],
    });
    const lead = engine.createThread(null, "lead");
    engine.setSubagentMode(lead.id, "adaptive");
    engine.sendTurn(lead.id, "go [mock:hydra-identity]");
    await waitFor(() => heads(engine, lead.id).length === 2);
    const first = heads(engine, lead.id)[0]!;
    // identity 1 -> the custom preset: its prompt rides the brief and
    // its pick supplies the head model; the unnumbered head follows
    // the lead (no pick).
    const brief = first.messages.find((m) => m.role === "user")!.content;
    expect(brief).toContain("You dig deep for roots.");
    expect(first.codexModel).toBe("deep-model");
    expect(first.hydraHead!.task).toBe("Scout");
    expect(heads(engine, lead.id)[1]!.codexModel).not.toBe("deep-model");
    store.close();
  });

  it("identity numbers skip disabled presets (frozen usable numbering)", async () => {
    const { engine, store } = make();
    engine.setSettings({
      chimeraAutoDispatch: true,
      chimeraPresets: [
        { id: "b-scout", builtin: "scout", enabled: false },
        { id: "b-builder", builtin: "builder" },
      ],
    });
    const lead = engine.createThread(null, "lead");
    engine.setSubagentMode(lead.id, "adaptive");
    engine.sendTurn(lead.id, "go [mock:hydra-identity]");
    await waitFor(() => heads(engine, lead.id).length === 2);
    const brief = heads(engine, lead.id)[0]!.messages.find(
      (m) => m.role === "user",
    )!.content;
    expect(brief).toContain("You implement a clearly specified feature");
    expect(brief).not.toContain("You explore the codebase fast");
    store.close();
  });
});

describe("P2-62 Hydra finish-signal & unread suppression (frozen AppModel.turnFinished)", () => {
  it("suppresses chime, notify, and unread on Hydra heads and on the lead until all heads finish", async () => {
    const { engine, store } = make();
    const signals: {
      threadId: string;
      status: string;
      chime: boolean;
      notify: string | null;
      silent: boolean;
    }[] = [];
    engine.onEvent((e) => {
      if (e.type === "finish-signal") signals.push(e);
    });
    engine.setSettings({ hydraMaxHeads: 1 });
    const watcher = engine.createThread(null, "watcher");
    const lead = engine.createThread(null, "lead");
    engine.selectThread(watcher.id);

    engine.sendTurn(lead.id, "go [mock:hydra-waitmany]");
    await waitFor(
      () =>
        thread(engine, lead.id).turn?.status === "done" &&
        heads(engine, lead.id).length === 1 &&
        heads(engine, lead.id)[0]!.turn?.status === "waiting-approval",
    );

    // Lead finished dispatching while a head is running + two are queued:
    // no chime, no notification, and no unread mark yet.
    const leadDispatchSignals = signals.filter((s) => s.threadId === lead.id);
    expect(leadDispatchSignals.length).toBeGreaterThanOrEqual(1);
    expect(leadDispatchSignals[0]).toMatchObject({
      status: "done",
      chime: false,
      notify: null,
      silent: false,
    });
    expect(thread(engine, lead.id).hasUnread).toBeFalsy();

    // Stop the held head so the queued heads run and finish, flushing the report turn.
    engine.stopHydraHead(heads(engine, lead.id)[0]!.id);
    await waitFor(() => heads(engine, lead.id).length === 3);
    await waitFor(() =>
      thread(engine, lead.id).messages.some((m) =>
        m.content.includes("Hydra reports:"),
      ),
    );
    await waitFor(() => thread(engine, lead.id).turn?.status === "done");

    // None of the Hydra head threads ever emitted a finish-signal or marked unread.
    const headIds = new Set(heads(engine, lead.id).map((h) => h.id));
    expect(signals.filter((s) => headIds.has(s.threadId))).toEqual([]);
    for (const h of heads(engine, lead.id)) {
      expect(h.hasUnread).toBeFalsy();
    }

    // Once the report turn completes with no heads left out, the lead chimes,
    // notifies, and marks unread (since watcher is selected).
    const leadFinalSignal = signals.filter((s) => s.threadId === lead.id).at(-1);
    expect(leadFinalSignal).toMatchObject({
      status: "done",
      chime: true,
      notify: "done",
      silent: true,
    });
    expect(thread(engine, lead.id).hasUnread).toBe(true);
    store.close();
  });

  it("drops unlaunchable hydraWaiting entries when Hydra is turned off so future lead turns still signal", async () => {
    const { engine, store } = make();
    const signals: {
      threadId: string;
      status: string;
      chime: boolean;
      notify: string | null;
      silent: boolean;
    }[] = [];
    engine.onEvent((e) => {
      if (e.type === "finish-signal") signals.push(e);
    });
    engine.setSettings({ hydraMaxHeads: 1 });
    const watcher = engine.createThread(null, "watcher");
    const lead = engine.createThread(null, "lead");
    engine.selectThread(watcher.id);

    engine.sendTurn(lead.id, "go [mock:hydra-waitmany]");
    await waitFor(
      () =>
        thread(engine, lead.id).turn?.status === "done" &&
        heads(engine, lead.id).length === 1 &&
        heads(engine, lead.id)[0]!.turn?.status === "waiting-approval",
    );

    // Disable Hydra globally while two delegations sit in hydraWaiting.
    // They share the held head's batch, so that batch's bookkeeping must
    // survive the queue drop and settle only when the real head reports.
    const e = engine as any;
    const mixedBatch = e.hydraWaiting.get(lead.id)![0]!.batchId as string;
    expect(e.hydraBatchRequest.has(mixedBatch)).toBe(true);
    expect(e.hydraBatchGen.has(mixedBatch)).toBe(true);
    engine.setSettings({ hydraEnabled: false });
    expect(e.hydraWaiting.get(lead.id) ?? []).toHaveLength(0);
    expect(e.hydraBatchRequest.has(mixedBatch)).toBe(true);
    expect(e.hydraBatchGen.has(mixedBatch)).toBe(true);
    engine.stopHydraHead(heads(engine, lead.id)[0]!.id);

    await waitFor(() =>
      thread(engine, lead.id).messages.some((m) =>
        m.content.includes("Hydra reports:"),
      ),
    );
    await waitFor(() => thread(engine, lead.id).turn?.status === "done");
    expect(heads(engine, lead.id)).toHaveLength(1);
    expect(e.hydraBatchRequest.has(mixedBatch)).toBe(false);
    expect(e.hydraBatchGen.has(mixedBatch)).toBe(false);
    expect(thread(engine, lead.id).hydraJobs?.find((j) => j.id === mixedBatch)).toMatchObject({
      isOpen: false,
      ending: "stopped",
      merge: "nothing",
    });

    const afterReport = signals.filter((s) => s.threadId === lead.id).at(-1);
    expect(afterReport).toMatchObject({
      status: "done",
      chime: true,
      notify: "done",
      silent: true,
    });
    expect(thread(engine, lead.id).hasUnread).toBe(true);

    // A later turn on the lead also signals normally instead of remaining wedged.
    const countBefore = signals.filter((s) => s.threadId === lead.id).length;
    engine.sendTurn(lead.id, "ordinary follow-up");
    await waitFor(
      () => signals.filter((s) => s.threadId === lead.id).length > countBefore,
    );
    expect(signals.filter((s) => s.threadId === lead.id).at(-1)).toMatchObject({
      status: "done",
      chime: true,
      notify: "done",
      silent: true,
    });
    store.close();
  });

  it("clears persisted landingPending and stale running heads on startup recovery so future lead turns signal", async () => {
    const { engine, store, root } = make();
    const watcher = engine.createThread(null, "watcher");
    const lead = engine.createThread(null, "lead");
    const head = engine.createThread(null, "head-mid-landing");
    const runningHead = engine.createThread(null, "head-mid-run");
    const now = Date.now();
    store.update((d) => {
      const landingThread = d.threads.find((t) => t.id === head.id)!;
      landingThread.worktreeDir = join(root, "head-copy");
      landingThread.messages = [
        {
          id: "m-done",
          role: "assistant",
          content: "Landed work",
          ts: now - 500,
          turnId: "t-done",
          status: "done",
        },
      ];
      landingThread.turn = {
        id: "t-done",
        threadId: head.id,
        seq: 1,
        assistantMessageId: "m-done",
        status: "done",
        startedAt: now - 500,
        endedAt: now - 100,
      };
      landingThread.hydraHead = {
        leadId: lead.id,
        headIndex: 1,
        name: "Hank",
        task: "land changes",
        batchId: "b-recover",
        status: "completed",
        spawnedAt: now - 500,
        finishedAt: now - 100,
        landingPending: true,
      };
      const interruptedThread = d.threads.find((t) => t.id === runningHead.id)!;
      interruptedThread.messages = [
        {
          id: "m-run",
          role: "assistant",
          content: "Working",
          ts: now - 400,
          turnId: "t-run",
          status: "streaming",
        },
      ];
      interruptedThread.turn = {
        id: "t-run",
        threadId: runningHead.id,
        seq: 1,
        assistantMessageId: "m-run",
        status: "running",
        startedAt: now - 400,
      };
      interruptedThread.hydraHead = {
        leadId: lead.id,
        headIndex: 2,
        name: "Walter",
        task: "still running",
        batchId: "b-recover",
        status: "running",
        spawnedAt: now - 400,
      };
    });
    store.close();

    const store2 = new Store(root);
    store2.open();
    const engine2 = new Engine(store2, new MockProvider({ tickMs: 1 }), root, "0.0.0-test");
    expect(engine2.hydraLeadBusy(lead.id)).toBe(true);

    const recovered = engine2.recoverInFlight();
    expect(recovered).toContain(head.id);
    expect(recovered).toContain(runningHead.id);

    const recoveredLandingHead = thread(engine2, head.id);
    expect(recoveredLandingHead.turn?.status).toBe("done");
    expect(recoveredLandingHead.hasUnread).toBeFalsy();
    expect(recoveredLandingHead.hydraHead?.landingPending).toBeUndefined();
    expect(recoveredLandingHead.hydraHead?.landing).toEqual({
      files: [],
      conflicts: [],
      error: "the app closed before the landing finished",
    });
    expect(recoveredLandingHead.hydraHead?.copyKept).toBe(true);

    const recoveredRunningHead = thread(engine2, runningHead.id);
    expect(recoveredRunningHead.turn?.status).toBe("interrupted");
    expect(recoveredRunningHead.hydraHead?.status).toBe("stopped");
    expect(recoveredRunningHead.hasUnread).toBeFalsy();

    expect(engine2.hydraLeadBusy(lead.id)).toBe(false);

    // #177: the lead owns the interrupted result when restart recovery
    // stops one of its heads — unread, interrupted, and told which head.
    const recoveredLead = thread(engine2, lead.id);
    expect(recoveredLead.hasUnread).toBe(true);
    expect(recoveredLead.unreadStatus).toBe("interrupted");
    const recoveryNote = recoveredLead.messages.find(
      (m) => m.role === "system" && m.content.includes("Walter"),
    );
    expect(recoveryNote?.content).toContain("Restart stopped");
    expect(recoveryNote?.content).toContain("Walter");

    const signals: {
      threadId: string;
      status: string;
      chime: boolean;
      notify: string | null;
      silent: boolean;
    }[] = [];
    engine2.onEvent((e) => {
      if (e.type === "finish-signal") signals.push(e);
    });
    engine2.selectThread(watcher.id);
    engine2.sendTurn(lead.id, "after restart");
    await waitFor(() => signals.some((s) => s.threadId === lead.id));

    expect(signals.filter((s) => s.threadId === lead.id).at(-1)).toMatchObject({
      status: "done",
      chime: true,
      notify: "done",
      silent: true,
    });
    expect(thread(engine2, lead.id).hasUnread).toBe(true);
    store2.close();
  });

  it("marks the lead when a normal shutdown stops running heads before reopen", () => {
    const { engine, store, root } = make();
    const lead = engine.createThread(null, "lead");
    const firstHead = engine.createThread(null, "head-one");
    const secondHead = engine.createThread(null, "head-two");
    const alreadyStopped = engine.createThread(null, "head-stopped");
    const now = Date.now();
    store.update((d) => {
      const running = (id: string, headIndex: number, name: string) => {
        const head = d.threads.find((t) => t.id === id)!;
        head.messages = [
          {
            id: `m-run-${headIndex}`,
            role: "assistant",
            content: "Working",
            ts: now - 400,
            turnId: `t-run-${headIndex}`,
            status: "streaming",
          },
        ];
        head.turn = {
          id: `t-run-${headIndex}`,
          threadId: id,
          seq: 1,
          assistantMessageId: `m-run-${headIndex}`,
          status: "running",
          startedAt: now - 400,
        };
        head.hydraHead = {
          leadId: lead.id,
          headIndex,
          name,
          task: "still running",
          batchId: "b-shutdown",
          status: "running",
          spawnedAt: now - 400,
        };
      };
      running(firstHead.id, 1, "Hank");
      running(secondHead.id, 2, "Walter");
      const stopped = d.threads.find((t) => t.id === alreadyStopped.id)!;
      stopped.hydraHead = {
        leadId: lead.id,
        headIndex: 3,
        name: "Ivy",
        task: "already stopped",
        batchId: "b-shutdown",
        status: "stopped",
        spawnedAt: now - 500,
        finishedAt: now - 100,
      };
    });

    engine.shutdown();

    const shutdownLead = thread(engine, lead.id);
    expect(shutdownLead.hasUnread).toBe(true);
    expect(shutdownLead.unreadStatus).toBe("interrupted");
    const shutdownNotes = shutdownLead.messages.filter(
      (m) => m.role === "system" && m.content.includes("Restart stopped"),
    );
    expect(shutdownNotes).toHaveLength(1);
    expect(shutdownNotes[0]?.content).toContain("sub-agents Hank, Walter");
    expect(shutdownNotes[0]?.content).not.toContain("Ivy");
    expect(shutdownNotes[0]?.noticeLevel).toBe("warning");
    expect(thread(engine, firstHead.id).hydraHead?.status).toBe("stopped");
    expect(thread(engine, secondHead.id).hydraHead?.status).toBe("stopped");
    store.close();

    const store2 = new Store(root);
    store2.open();
    const engine2 = new Engine(store2, new MockProvider({ tickMs: 1 }), root, "0.0.0-test");
    const persistedLead = thread(engine2, lead.id);
    expect(persistedLead.hasUnread).toBe(true);
    expect(persistedLead.unreadStatus).toBe("interrupted");
    expect(
      persistedLead.messages.filter(
        (m) => m.role === "system" && m.content.includes("Restart stopped"),
      ),
    ).toHaveLength(1);

    expect(engine2.recoverInFlight()).toEqual([]);
    expect(
      thread(engine2, lead.id).messages.filter(
        (m) => m.role === "system" && m.content.includes("Restart stopped"),
      ),
    ).toHaveLength(1);
    store2.close();
  });
});

describe("P2-76 model-assignment waits as attention", () => {
  it("holds adaptive delegations in chimeraCasting, fires attention signals, and suppresses premature finish-signal", async () => {
    const { engine, store } = make();
    const events: string[] = [];
    const attentionStates: boolean[] = [];
    const finishSignals: Array<{ threadId: string; chime: boolean; notify: string | null }> = [];
    const attentionSignals: string[] = [];
    engine.attachAttentionHook((active) => attentionStates.push(active));
    engine.onEvent((ev) => {
      events.push(ev.type);
      if (ev.type === "finish-signal") {
        finishSignals.push({ threadId: ev.threadId, chime: ev.chime, notify: ev.notify });
      }
      if (ev.type === "attention-signal") attentionSignals.push(ev.threadId);
    });

    const lead = engine.createThread(null, "lead");
    engine.selectThread(lead.id);
    engine.setSubagentMode(lead.id, "adaptive");
    engine.setSettings({ chimeraAutoDispatch: false });

    engine.sendTurn(lead.id, "cast [mock:hydra-identity]");
    await waitFor(
      () =>
        (thread(engine, lead.id).chimeraCasting?.rows.length ?? 0) === 2 &&
        thread(engine, lead.id).turn?.status === "done",
    );

    expect(heads(engine, lead.id)).toHaveLength(0);
    expect(thread(engine, lead.id).chimeraCasting?.rows.map((r) => r.task)).toEqual([
      "Scout",
      "No pick",
    ]);
    expect(attentionSignals.filter((id) => id === lead.id)).toHaveLength(1);
    expect(attentionStates.at(-1)).toBe(true);
    expect(
      finishSignals.filter((f) => f.threadId === lead.id && (f.chime || f.notify !== null)),
    ).toHaveLength(0);
    expect(thread(engine, lead.id).hasUnread).toBeFalsy();
    // Leaving adaptive is also blocked while delegations wait on model assignment.
    expect(() => engine.setSubagentMode(lead.id, "same")).toThrow(/switch modes/);

    // Confirming with one pick and one skip starts only the chosen head,
    // emits a skipped-role notice, and clears the casting attention state.
    const rows = thread(engine, lead.id).chimeraCasting!.rows;
    engine.confirmChimeraCasting(lead.id, {
      [rows[0]!.id]: { model: "custom-scout", effort: "high" },
      [rows[1]!.id]: null,
    });
    expect(thread(engine, lead.id).chimeraCasting).toBeUndefined();
    expect(attentionStates.at(-1)).toBe(false);
    expect(
      thread(engine, lead.id).messages.some(
        (m) => m.role === "system" && m.content.includes("Skipped sub-agent roles:"),
      ),
    ).toBe(true);

    await waitFor(
      () =>
        heads(engine, lead.id).length === 1 &&
        thread(engine, lead.id).messages.some(
          (m) => m.role === "user" && m.content.includes("Hydra reports:"),
        ) &&
        thread(engine, lead.id).turn?.status === "done",
    );
    expect(heads(engine, lead.id)[0]!.codexModel).toBe("custom-scout");
    expect((heads(engine, lead.id)[0] as { codexEffort?: string }).codexEffort).toBe("high");
    store.close();
  });

  it("handles Send none, multi-thread attention tracking, and interaction with pending questions", async () => {
    const { engine, store } = make();
    const attentionStates: boolean[] = [];
    engine.attachAttentionHook((active) => attentionStates.push(active));

    const leadA = engine.createThread(null, "lead-a");
    const leadB = engine.createThread(null, "lead-b");
    const qThread = engine.createThread(null, "q-thread");
    engine.setSubagentMode(leadA.id, "adaptive");
    engine.setSubagentMode(leadB.id, "adaptive");
    engine.setSettings({ chimeraAutoDispatch: false });

    engine.sendTurn(leadA.id, "cast a [mock:hydra-identity]");
    engine.sendTurn(leadB.id, "cast b [mock:hydra-identity]");
    engine.sendTurn(qThread.id, "ask [mock:question]");
    await waitFor(
      () =>
        (thread(engine, leadA.id).chimeraCasting?.rows.length ?? 0) === 2 &&
        (thread(engine, leadB.id).chimeraCasting?.rows.length ?? 0) === 2 &&
        thread(engine, qThread.id).turn?.question?.status === "pending",
    );
    expect(attentionStates.at(-1)).toBe(true);

    // Send none skips every role on leadA; attention stays active for leadB + qThread.
    engine.confirmChimeraCasting(leadA.id, {});
    await waitFor(() => !thread(engine, leadA.id).chimeraCasting);
    expect(heads(engine, leadA.id)).toHaveLength(0);
    expect(
      thread(engine, leadA.id).messages.some(
        (m) => m.role === "system" && m.content.includes("Skipped sub-agent roles:"),
      ),
    ).toBe(true);
    expect(attentionStates.at(-1)).toBe(true);

    // Confirming leadB still leaves attention active because qThread has a pending question.
    const rowsB = thread(engine, leadB.id).chimeraCasting!.rows;
    engine.confirmChimeraCasting(leadB.id, {
      [rowsB[0]!.id]: {},
      [rowsB[1]!.id]: null,
    });
    expect(attentionStates.at(-1)).toBe(true);

    // Clearing the pending question on qThread finally drops attention to false.
    const qReq = thread(engine, qThread.id).turn!.question!;
    const firstQ = qReq.questions[0]!;
    engine.answerQuestion(qThread.id, qReq.providerKey, {
      [firstQ.id]: [firstQ.choices[0]?.label ?? "ok"],
    });
    await waitFor(
      () =>
        thread(engine, leadB.id).turn?.status === "done" &&
        thread(engine, qThread.id).turn?.status === "done" &&
        heads(engine, leadB.id).length === 1,
    );
    expect(attentionStates.at(-1)).toBe(false);
    store.close();
  });

  it("clears model-assignment waits on Hydra off, archive, delete, and shutdown/recovery", async () => {
    const { engine, store, root } = make();
    const attentionStates: boolean[] = [];
    engine.attachAttentionHook((active) => attentionStates.push(active));
    engine.setSettings({ chimeraAutoDispatch: false });

    const tOff = engine.createThread(null, "off");
    const tArch = engine.createThread(null, "arch");
    const tDel = engine.createThread(null, "del");
    const tBoot = engine.createThread(null, "boot");
    for (const id of [tOff.id, tArch.id, tDel.id, tBoot.id]) {
      engine.setSubagentMode(id, "adaptive");
      engine.sendTurn(id, "cast [mock:hydra-identity]");
    }
    await waitFor(
      () =>
        (thread(engine, tOff.id).chimeraCasting?.rows.length ?? 0) === 2 &&
        (thread(engine, tArch.id).chimeraCasting?.rows.length ?? 0) === 2 &&
        (thread(engine, tDel.id).chimeraCasting?.rows.length ?? 0) === 2 &&
        (thread(engine, tBoot.id).chimeraCasting?.rows.length ?? 0) === 2,
    );
    expect(attentionStates.at(-1)).toBe(true);

    engine.setThreadHydra(tOff.id, false);
    expect(thread(engine, tOff.id).chimeraCasting).toBeUndefined();

    engine.archiveThread(tArch.id);
    expect(thread(engine, tArch.id).chimeraCasting).toBeUndefined();

    engine.deleteThread(tDel.id);
    expect(engine.snapshot().threads.some((t) => t.id === tDel.id)).toBe(false);
    expect(attentionStates.at(-1)).toBe(true);

    await engine.shutdown();
    store.close();

    // Restart: chimeraCasting was runtime-only so recovered store has no stale wait.
    const store2 = new Store(root);
    store2.open();
    const engine2 = new Engine(store2, new MockProvider({ tickMs: 1 }), root, "0.0.0-test");
    engine2.recoverInFlight();
    expect(thread(engine2, tBoot.id).chimeraCasting).toBeUndefined();
    store2.close();
  });

  it("clears pending chimeraCasting on cancelTurn (non-done endTurn) and user-authored sendTurn", async () => {
    const { engine, store } = make();
    const attentionStates: boolean[] = [];
    engine.attachAttentionHook((active) => attentionStates.push(active));
    engine.setSettings({ chimeraAutoDispatch: false });

    // 1. User-authored sendTurn clears an existing chimeraCasting wait and its queued batch.
    const leadUser = engine.createThread(null, "lead-user");
    engine.setSubagentMode(leadUser.id, "adaptive");
    engine.sendTurn(leadUser.id, "cast [mock:hydra-identity]");
    await waitFor(
      () =>
        (thread(engine, leadUser.id).chimeraCasting?.rows.length ?? 0) === 2 &&
        thread(engine, leadUser.id).turn?.status === "done",
    );
    expect(attentionStates.at(-1)).toBe(true);

    engine.sendTurn(leadUser.id, "follow up directly");
    expect(thread(engine, leadUser.id).chimeraCasting).toBeUndefined();
    expect(attentionStates.at(-1)).toBe(false);
    await waitFor(() => thread(engine, leadUser.id).turn?.status === "done");
    expect(heads(engine, leadUser.id)).toHaveLength(0);
    expect(
      (thread(engine, leadUser.id).hydraJobs ?? []).every((j) => !j.isOpen),
    ).toBe(true);

    // 2. cancelTurn (non-done endTurn) clears chimeraCasting added mid-turn.
    const leadCancel = engine.createThread(null, "lead-cancel");
    engine.setSubagentMode(leadCancel.id, "adaptive");
    let sawMidTurnCasting = false;
    const unsub = engine.onEvent((ev) => {
      if (
        !sawMidTurnCasting &&
        ev.type === "thread-updated" &&
        ev.thread.id === leadCancel.id &&
        (ev.thread.chimeraCasting?.rows.length ?? 0) >= 1 &&
        ev.thread.turn?.status === "running"
      ) {
        sawMidTurnCasting = true;
        expect(attentionStates.at(-1)).toBe(true);
        engine.cancelTurn(leadCancel.id);
      }
    });
    engine.sendTurn(leadCancel.id, "cast [mock:hydra-identity]");
    await waitFor(
      () => sawMidTurnCasting && thread(engine, leadCancel.id).turn?.status === "cancelled",
    );
    unsub();
    expect(thread(engine, leadCancel.id).chimeraCasting).toBeUndefined();
    expect(attentionStates.at(-1)).toBe(false);
    expect(heads(engine, leadCancel.id)).toHaveLength(0);
    expect(() => engine.setSubagentMode(leadCancel.id, "same")).not.toThrow();
    store.close();
  });

  it("clears attention hook immediately when resolveApproval approves a pending approval", async () => {
    const { engine, store } = make();
    const t = engine.createThread(null, "approval-hook");
    const hookTransitions: string[] = [];
    engine.attachAttentionHook((active) => {
      hookTransitions.push(`${active}:${thread(engine, t.id).turn?.status ?? "none"}`);
    });

    engine.sendTurn(t.id, "do action [mock:approval]");
    await waitFor(
      () =>
        thread(engine, t.id).turn?.status === "waiting-approval" &&
        thread(engine, t.id).turn?.approval?.status === "pending",
    );
    expect(hookTransitions).toContain("true:waiting-approval");

    const approval = thread(engine, t.id).turn!.approval!;
    const allowOpt = approval.options.find((o) => o.role === "approve")!;
    engine.resolveApproval(t.id, approval.id, allowOpt.id);
    expect(hookTransitions).toContain("false:running");

    await waitFor(() => thread(engine, t.id).turn?.status === "done");
    store.close();
  });

  it("clears attention hook immediately when Codex onApprovalAnswerWritten commits an approval", async () => {
    const root = tmp();
    const store = new Store(root);
    store.open();
    let activeCallbacks: ProviderCallbacks | null = null;
    const codexStub: ProviderAdapter = {
      descriptor: { id: "codex-stub", label: "Codex Stub", mode: "codex", synthetic: true },
      start(_ctx, callbacks) {
        activeCallbacks = callbacks;
        queueMicrotask(() => {
          callbacks.onApproval({
            providerKey: "req-1",
            kind: "command",
            headline: "Allow this command?",
            title: "Run check",
            detail: "echo ok",
            symbol: "terminal",
            options: [
              { id: "allow", title: "Allow", role: "approve", scope: "once" },
              { id: "deny", title: "Deny", role: "deny", scope: "none" },
            ],
          });
        });
        return {
          cancel() {},
          resume(approved) {
            if (approved) {
              callbacks.onApprovalAnswerWritten?.("req-1");
            }
          },
        };
      },
      dispose: () => Promise.resolve({ children: [], orphanedPending: 0 }),
    };

    const paths = new ProjectRuntimePaths([], join(root, "grants.json"), root);
    const engine = new Engine(store, codexStub, root, "0.0.0-test", paths);
    const t = engine.createThread(null, "codex-approval-hook");
    const hookTransitions: string[] = [];
    engine.attachAttentionHook((active) => {
      hookTransitions.push(`${active}:${thread(engine, t.id).turn?.status ?? "none"}`);
    });

    engine.sendTurn(t.id, "run check");
    await waitFor(
      () =>
        thread(engine, t.id).turn?.status === "waiting-approval" &&
        thread(engine, t.id).turn?.approval?.status === "pending",
    );
    expect(hookTransitions).toContain("true:waiting-approval");

    const approval = thread(engine, t.id).turn!.approval!;
    engine.resolveApproval(t.id, approval.id, "allow");
    expect(hookTransitions).toContain("false:running");

    activeCallbacks!.onDone();
    await waitFor(() => thread(engine, t.id).turn?.status === "done");
    store.close();
  });

  it("holds queued follow-ups while chimeraCasting is open and drains after confirmation", async () => {
    const { engine, store } = make(2);
    const attentionStates: boolean[] = [];
    engine.attachAttentionHook((active) => attentionStates.push(active));
    engine.setSettings({ chimeraAutoDispatch: false });

    const lead = engine.createThread(null, "queued-follow-up");
    engine.setSubagentMode(lead.id, "adaptive");

    let queuedAfterCasting = false;
    const stopCastingWatch = engine.onEvent((ev) => {
      if (
        queuedAfterCasting ||
        ev.type !== "thread-updated" ||
        ev.thread.id !== lead.id ||
        (ev.thread.chimeraCasting?.rows.length ?? 0) === 0
      )
        return;
      queuedAfterCasting = true;
      engine.enqueueFollowUp(lead.id, "queued after casting");
    });
    engine.sendTurn(lead.id, "cast [mock:hydra-identity]");
    try {
      await waitFor(() => queuedAfterCasting);
    } finally {
      stopCastingWatch();
    }

    await waitFor(() => thread(engine, lead.id).turn?.status === "done");
    expect(thread(engine, lead.id).chimeraCasting?.rows).toHaveLength(2);
    expect(thread(engine, lead.id).followUps?.map((f) => f.text)).toEqual([
      "queued after casting",
    ]);
    expect(attentionStates.at(-1)).toBe(true);
    expect(heads(engine, lead.id)).toHaveLength(0);

    // Enqueueing another follow-up while idle-waiting on casting must also wait.
    engine.enqueueFollowUp(lead.id, "second queued");
    expect(thread(engine, lead.id).chimeraCasting?.rows).toHaveLength(2);
    expect(thread(engine, lead.id).followUps?.map((f) => f.text)).toEqual([
      "queued after casting",
      "second queued",
    ]);

    const rows = thread(engine, lead.id).chimeraCasting!.rows;
    engine.confirmChimeraCasting(lead.id, {
      [rows[0]!.id]: {},
      [rows[1]!.id]: {},
    });
    expect(thread(engine, lead.id).chimeraCasting).toBeUndefined();
    expect(attentionStates.at(-1)).toBe(false);

    await waitFor(
      () =>
        heads(engine, lead.id).length === 2 &&
        thread(engine, lead.id).messages.some(
          (m) => m.role === "user" && m.content === "queued after casting",
        ),
    );
    await waitFor(
      () =>
        thread(engine, lead.id).turn?.status === "done" &&
        (thread(engine, lead.id).followUps?.length ?? 0) === 0 &&
        thread(engine, lead.id).messages.some(
          (m) => m.role === "user" && m.content === "second queued",
        ),
    );
    store.close();
  });

  it("clears chimeraCasting, hydraWaiting, and attention hook on revertTurn and deleteProject", async () => {
    const { engine, store } = make();
    const attentionStates: boolean[] = [];
    engine.attachAttentionHook((active) => attentionStates.push(active));
    engine.setSettings({ chimeraAutoDispatch: false });

    // 1. revertTurn past a casting turn clears pending casting and queued heads.
    const leadRevert = engine.createThread(null, "lead-revert");
    engine.setSubagentMode(leadRevert.id, "adaptive");
    engine.sendTurn(leadRevert.id, "first turn");
    await waitFor(() => thread(engine, leadRevert.id).turn?.status === "done");

    engine.sendTurn(leadRevert.id, "cast [mock:hydra-identity]");
    await waitFor(
      () =>
        (thread(engine, leadRevert.id).chimeraCasting?.rows.length ?? 0) === 2 &&
        thread(engine, leadRevert.id).turn?.status === "done",
    );
    const castTurnId = thread(engine, leadRevert.id).turn!.id;
    expect(attentionStates.at(-1)).toBe(true);

    await engine.revertTurn(leadRevert.id, castTurnId);
    expect(thread(engine, leadRevert.id).chimeraCasting).toBeUndefined();
    expect(attentionStates.at(-1)).toBe(false);
    expect((engine as any).hydraWaiting.get(leadRevert.id)).toBeUndefined();
    expect(
      (thread(engine, leadRevert.id).hydraJobs ?? []).every((j) => !j.isOpen),
    ).toBe(true);
    expect(heads(engine, leadRevert.id)).toHaveLength(0);

    // 2. deleteProject cleans up waiting thread state and clears attention hook.
    const proj = engine.createProject("Proj");
    const leadProj = engine.createThread(proj.id, "proj-lead");
    engine.setSubagentMode(leadProj.id, "adaptive");
    engine.sendTurn(leadProj.id, "cast [mock:hydra-identity]");
    await waitFor(
      () =>
        (thread(engine, leadProj.id).chimeraCasting?.rows.length ?? 0) === 2 &&
        thread(engine, leadProj.id).turn?.status === "done",
    );
    expect(attentionStates.at(-1)).toBe(true);

    engine.deleteProject(proj.id);
    expect(attentionStates.at(-1)).toBe(false);
    expect((engine as any).hydraWaiting.get(leadProj.id)).toBeUndefined();
    store.close();
  });

  it("drops cancelled casting delegation block without claiming heads went out", async () => {
    const { engine, store } = make(2);
    engine.setSettings({ chimeraAutoDispatch: false });

    const lead = engine.createThread(null, "cancel-msg");
    engine.setSubagentMode(lead.id, "adaptive");
    let sawMidTurn = false;
    const unsub = engine.onEvent((ev) => {
      if (
        !sawMidTurn &&
        ev.type === "thread-updated" &&
        ev.thread.id === lead.id &&
        (ev.thread.chimeraCasting?.rows.length ?? 0) >= 1 &&
        ev.thread.turn?.status === "running"
      ) {
        sawMidTurn = true;
        engine.cancelTurn(lead.id);
      }
    });
    engine.sendTurn(lead.id, "cast [mock:hydra-identity]");
    await waitFor(() => sawMidTurn && thread(engine, lead.id).turn?.status === "cancelled");
    unsub();

    const assistantText = thread(engine, lead.id)
      .messages.filter((m) => m.role === "assistant")
      .map((m) => m.content)
      .join("\n");
    expect(assistantText).toContain("Hydra dropped the pending sub-agent block");
    expect(assistantText).not.toContain("Hydra sent");
    store.close();
  });
});
