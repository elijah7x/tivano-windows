// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-39 Workspace "auto" (frozen prepareWorkspaceForFirstTurn): the
// default mode edits the project folder while idle; a first send into a
// checkout another chat already claims binds a fresh app-owned worktree
// before the provider starts. Non-Git folders stay local; a checkout
// that cannot host a worktree fails with the frozen wait note.

import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "../src/main/engine";
import type {
  GitRunHandle,
  GitRunResult,
  GitRunner,
} from "../src/main/gitExec";
import { GitService } from "../src/main/gitService";
import { MockProvider } from "../src/main/mockProvider";
import type { ProviderAdapter, TurnContext } from "../src/main/provider";
import { ProjectRuntimePaths } from "../src/main/projectRuntimePaths";
import { Store } from "../src/main/store";
import type { AppEvent } from "../src/shared/ipc";

const GIT = process.platform === "win32" ? "git.exe" : "/usr/bin/git";
const haveGit = (() => {
  try {
    execFileSync(GIT, ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
// win32 GitService deliberately refuses direct Git without an injected
// contained runner ("git-containment"): the real-git probe suite is
// POSIX coverage; the stubbed engine cases still run everywhere.
const haveDirectGit = haveGit && process.platform !== "win32";

const stores: Store[] = [];
const services: GitService[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const s of services.splice(0)) await s.dispose();
  for (const st of stores.splice(0)) st.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return realpathSync(d);
}

const UNAVAILABLE_NOTE =
  "Another chat is active in this repository, and a separate Git worktree isn't available right now. Wait for it to finish, then send again.";

/** A NON-mock adapter: records the TurnContext each turn starts with and
 *  finishes instantly, so tests can assert WHERE the turn ran.
 *  `errorOnce` fails the FIRST start with that message — the engine's
 *  own error path parses a limit signal out of it like any provider's. */
function execProvider(
  seen: TurnContext[],
  opts?: { hold?: boolean; errorOnce?: string },
): ProviderAdapter {
  let failed = false;
  return {
    descriptor: { id: "exec-stub", label: "Exec Stub", mode: "codex", synthetic: true },
    start(ctx, cb) {
      seen.push(ctx);
      if (opts?.errorOnce !== undefined && !failed) {
        failed = true;
        setTimeout(() => cb.onError(opts.errorOnce!), 1);
      } else if (!opts?.hold) setTimeout(() => cb.onDone(), 1);
      return { cancel() {}, resume() {} };
    },
    dispose: () => Promise.resolve({ children: [], orphanedPending: 0 }),
  };
}

/** A stub GitService slice: eligibility answer + a worktreeAdd that
 *  makes a real dir under <dataRoot>/worktrees/<projectId>/ so the
 *  binding survives dirLive/verifyExec. */
function fakeWorktrees(
  dataRoot: string,
  eligibility: "eligible" | "nonGit" | "unavailable",
  removed?: Array<{ projectId: string; directory: string }>,
): Pick<
  GitService,
  | "worktreeCheck"
  | "worktreeAdd"
  | "worktreeRemove"
  | "branches"
  | "switchBranch"
  | "createBranch"
  | "renameBranch"
  | "hydraCapture"
  | "hydraCopyAdd"
  | "hydraEndTree"
  | "hydraLand"
  | "hydraCopyRemove"
  | "hydraCopyPreserve"
  | "worktreeStatus"
  | "hydraReviewDiff"
  | "hydraBackupDiff"
  | "autoWorktreeEligibility"
> {
  const fail = { kind: "unavailable" as const, reason: "stub" };
  return {
    autoWorktreeEligibility: async () => eligibility,
    worktreeCheck: async (_p, name) => ({ kind: "ok" as const, name }),
    worktreeAdd: async (projectId) => {
      const parent = join(dataRoot, "worktrees", projectId);
      mkdirSync(parent, { recursive: true });
      const dir = mkdtempSync(join(parent, "wt-auto-"));
      writeFileSync(join(dir, "a.txt"), "one\n");
      return { kind: "created" as const, directory: realpathSync(dir), branch: "auto" };
    },
    worktreeRemove: async (projectId, directory) => {
      removed?.push({ projectId, directory });
      return { kind: "removed" as const };
    },
    branches: async () => fail,
    switchBranch: async () => fail,
    createBranch: async () => fail,
    renameBranch: async () => fail,
    hydraCapture: async () => ({
      kind: "captured" as const,
      tree: "0000000000000000000000000000000000000000",
      commit: "1111111111111111111111111111111111111111",
    }),
    hydraCopyAdd: async (projectId, slug) => {
      const parent = join(dataRoot, "worktrees", projectId);
      mkdirSync(parent, { recursive: true });
      const dir = mkdtempSync(join(parent, `head-${slug}-`));
      writeFileSync(join(dir, "a.txt"), "one\n");
      return { kind: "created" as const, directory: realpathSync(dir), branch: "hydra" };
    },
    hydraEndTree: async () => ({ kind: "ok" as const, tree: "2222222222222222222222222222222222222222" }),
    hydraLand: async () => ({ kind: "landed" as const, files: [], conflicts: [] }),
    hydraCopyPreserve: async () => ({ kind: "preserved" as const, patchPath: join(dataRoot, "hydra-patches", "synthetic.patch") }),
    worktreeStatus: async () => ({ kind: "ok" as const, changedFiles: 0 }),
    hydraCopyRemove: async (projectId, directory) => {
      removed?.push({ projectId, directory });
      return { kind: "removed" as const };
    },
    hydraReviewDiff: async () => fail,
    hydraBackupDiff: async () => fail,
  };
}

function rig(
  eligibility: "eligible" | "nonGit" | "unavailable",
  seen: TurnContext[],
  providerOpts?: { hold?: boolean; errorOnce?: string },
  providerOverride?: ProviderAdapter,
  removedWorktrees?: Array<{ projectId: string; directory: string }>,
) {
  const repoDir = tmp("wtauto-repo-");
  // A plain folder suffices — the eligibility answer is stubbed; git is
  // only invoked by a real GitService, which this suite never attaches.
  writeFileSync(join(repoDir, "a.txt"), "one\n");
  const dataRoot = tmp("wtauto-data-");
  const store = new Store(dataRoot);
  store.open();
  stores.push(store);
  const paths = new ProjectRuntimePaths([], join(dataRoot, "grants.json"), dataRoot);
  const provider = providerOverride ?? execProvider(seen, providerOpts);
  const engine = new Engine(store, provider, dataRoot, "0.0.0-test", paths);
  const { project } = engine.openUserDirectory(repoDir);
  const worktrees = fakeWorktrees(dataRoot, eligibility, removedWorktrees);
  engine.attachWorktrees(worktrees);
  return { engine, projectId: project.id, repoDir, dataRoot, worktrees };
}

async function waitFor(cond: () => boolean, ms = 9_000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 15));
  }
}

const thread = (engine: Engine, id: string) =>
  engine.snapshot().threads.find((t) => t.id === id)!;
const turnStatus = (engine: Engine, id: string) => thread(engine, id).turn?.status;

describe("P1-39 workspace auto mode", () => {
  it("backfills hasStartedTurn for threads written before the flag existed", async () => {
    const dataRoot = tmp("wtauto-data-");
    const ts = 1_000_000;
    // A legacy monolith doc (no turnStorage): history inline, the flag
    // absent — the exact shape an upgraded pre-P1-39 store presents.
    writeFileSync(
      join(dataRoot, "store.json"),
      JSON.stringify({
        schemaVersion: 1,
        projects: [
          { id: "p1", name: "p1", createdAt: ts, expanded: true },
        ],
        threads: [
          {
            id: "t-old",
            projectId: "p1",
            title: "old chat",
            createdAt: ts,
            updatedAt: ts,
            sessionGrants: [],
            messages: [
              { id: "m1", role: "user", content: "hi", status: "done", ts },
            ],
            turn: null,
          },
          {
            id: "t-blank",
            projectId: "p1",
            title: "blank",
            createdAt: ts,
            updatedAt: ts,
            sessionGrants: [],
            messages: [],
            turn: null,
          },
          {
            // This build's gate-failed first send: explicit false, a
            // persisted errored turn — must NOT be backfilled or the
            // resend writes into the still-busy checkout.
            id: "t-failed",
            projectId: "p1",
            title: "failed first send",
            createdAt: ts,
            updatedAt: ts,
            sessionGrants: [],
            hasStartedTurn: false,
            messages: [
              { id: "m2", role: "user", content: "try", status: "done", ts },
              {
                id: "m3",
                role: "assistant",
                content: "",
                status: "error",
                ts,
                turnId: "u1",
              },
            ],
            turn: {
              id: "u1",
              threadId: "t-failed",
              status: "error",
              seq: 1,
              startedAt: ts,
              endedAt: ts,
              error: "wait for it",
              assistantMessageId: "m3",
            },
          },
        ],
        settings: { theme: "dark", language: "en", alwaysAllow: [] },
        ui: { selectedThreadId: "t-old" },
      }),
    );
    const store = new Store(dataRoot);
    stores.push(store);
    store.open();
    const t = store.state.threads.find((x) => x.id === "t-old")!;
    expect(t.hasStartedTurn).toBe(true);
    // A thread with NO history is not backfilled — it is still on its
    // first turn and the auto gate must stay armed for it.
    expect(store.state.threads.find((x) => x.id === "t-blank")!.hasStartedTurn).not.toBe(true);
    // The explicit-false gate-failed thread keeps its flag across the
    // reload — the backfill only touches ABSENT fields.
    expect(store.state.threads.find((x) => x.id === "t-failed")!.hasStartedTurn).toBe(false);
  });

  it("first send into a busy checkout binds a fresh worktree before the turn starts", async () => {
    const seen: TurnContext[] = [];
    const r = rig("eligible", seen, { hold: true });
    // Thread A holds the checkout: its turn stays running.
    const a = r.engine.createThread(r.projectId);
    r.engine.sendTurn(a.id, "work in the checkout");
    expect(turnStatus(r.engine, a.id)).toBe("running");

    const b = r.engine.createThread(r.projectId);
    r.engine.sendTurn(b.id, "second chat, same repo");
    // The bind is async — the turn runs the moment it lands.
    await waitFor(() => thread(r.engine, b.id).worktreeDir !== undefined);
    await waitFor(() => seen.length === 2);
    const bound = thread(r.engine, b.id).worktreeDir!;
    expect(bound.startsWith(join(r.dataRoot, "worktrees"))).toBe(true);
    // The second turn executes in the worktree, never the shared checkout.
    expect(seen[1]!.workspace?.directory).toBe(bound);
    expect(seen[0]!.workspace?.directory).toBe(r.repoDir);
  });

  it("deleting a thread also deletes its helper descendants in frozen order", () => {
    const seen: TurnContext[] = [];
    const r = rig("eligible", seen);
    const parent = r.engine.createThread(r.projectId);
    const helper = r.engine.createThread(r.projectId, "helper");
    helper.parentThreadId = parent.id;
    const nested = r.engine.createThread(r.projectId, "nested");
    nested.parentThreadId = helper.id;

    r.engine.deleteThread(parent.id);
    const remaining = new Set(r.engine.snapshot().threads.map((t) => t.id));
    expect(remaining.has(parent.id)).toBe(false);
    expect(remaining.has(helper.id)).toBe(false);
    expect(remaining.has(nested.id)).toBe(false);
  });

  it("plain thread deletion preserves a normal worktree; the explicit destructive choice removes it", async () => {
    const seen: TurnContext[] = [];
    const removed: Array<{ projectId: string; directory: string }> = [];
    const r = rig("eligible", seen, undefined, undefined, removed);

    const plain = r.engine.createThread(r.projectId);
    expect((await r.engine.createThreadWorktree(plain.id)).kind).toBe("created");
    const plainDir = thread(r.engine, plain.id).worktreeDir!;
    r.engine.deleteThread(plain.id);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(removed).toEqual([]);

    const explicit = r.engine.createThread(r.projectId);
    expect((await r.engine.createThreadWorktree(explicit.id)).kind).toBe("created");
    const explicitDir = thread(r.engine, explicit.id).worktreeDir!;
    r.engine.deleteThread(explicit.id, { removeWorktree: true });
    await waitFor(() => removed.length === 1);
    expect(removed[0]).toEqual({ projectId: r.projectId, directory: explicitDir });
    expect(explicitDir).not.toBe(plainDir);
  });

  it("project deletion removes helper descendants outside the project", () => {
    const seen: TurnContext[] = [];
    const r = rig("eligible", seen);
    const parent = r.engine.createThread(r.projectId);
    const other = r.engine.createProject("other");
    const helper = r.engine.createThread(other.id);
    helper.parentThreadId = parent.id;

    r.engine.deleteProject(r.projectId);
    const remainingThreads = new Set(r.engine.snapshot().threads.map((t) => t.id));
    expect(remainingThreads.has(parent.id)).toBe(false);
    expect(remainingThreads.has(helper.id)).toBe(false);
    expect(r.engine.snapshot().projects.map((p) => p.id)).toEqual([other.id]);
  });

  it("deleting a lead deletes hydra heads and removes only owned hydra copies", async () => {
    const seen: TurnContext[] = [];
    const removed: Array<{ projectId: string; directory: string }> = [];
    const r = rig("eligible", seen, undefined, undefined, removed);
    const lead = r.engine.createThread(r.projectId);
    const owned = r.engine.createThread(r.projectId);
    const ownedDir = join(r.dataRoot, "owned-head-copy");
    mkdirSync(ownedDir, { recursive: true });
    writeFileSync(join(ownedDir, "owned.txt"), "copy\n");
    owned.hydraHead = {
      leadId: lead.id,
      headIndex: 0,
      name: "owned",
      task: "copy",
      batchId: owned.id,
      status: "running",
      spawnedAt: Date.now(),
      baseTree: "0".repeat(40),
    };
    owned.worktreeDir = ownedDir;
    const shared = r.engine.createThread(r.projectId);
    const sharedDir = join(r.dataRoot, "shared-head-checkout");
    mkdirSync(sharedDir, { recursive: true });
    writeFileSync(join(sharedDir, "shared.txt"), "shared\n");
    shared.hydraHead = {
      leadId: lead.id,
      headIndex: 1,
      name: "shared",
      task: "share",
      batchId: shared.id,
      status: "running",
      spawnedAt: Date.now(),
    };
    shared.worktreeDir = sharedDir;

    const deleted = r.engine.deleteThread(lead.id);
    expect(deleted).toEqual(expect.arrayContaining([lead.id, owned.id, shared.id]));
    const remaining = new Set(r.engine.snapshot().threads.map((t) => t.id));
    expect(remaining.has(lead.id)).toBe(false);
    expect(remaining.has(owned.id)).toBe(false);
    expect(remaining.has(shared.id)).toBe(false);
    await waitFor(() => removed.some((x) => x.directory === ownedDir));
    expect(removed.some((x) => x.directory === sharedDir)).toBe(false);
  });

  it("preserves unfinished hydra work before force-removing its owned copy", async () => {
    const seen: TurnContext[] = [];
    const removed: Array<{ projectId: string; directory: string }> = [];
    const r = rig("eligible", seen, undefined, undefined, removed);
    const lead = r.engine.createThread(r.projectId);
    const head = r.engine.createThread(r.projectId);
    const copyDir = join(r.dataRoot, "unfinished-head-copy");
    mkdirSync(copyDir, { recursive: true });
    writeFileSync(join(copyDir, "work.txt"), "unfinished\n");
    head.hydraHead = {
      leadId: lead.id,
      headIndex: 0,
      name: "hank",
      task: "copy",
      batchId: head.id,
      status: "running",
      spawnedAt: Date.now(),
      baseTree: "0".repeat(40),
    };
    head.worktreeDir = copyDir;
    const patchPath = join(r.dataRoot, "hydra-patches", "hank-unlanded.patch");
    const order: string[] = [];
    r.worktrees.hydraCopyPreserve = async () => {
      order.push("preserve");
      return { kind: "preserved" as const, patchPath };
    };
    r.worktrees.hydraCopyRemove = async (projectId, directory) => {
      order.push("remove");
      removed.push({ projectId, directory });
      return { kind: "removed" as const };
    };

    r.engine.deleteThread(head.id);
    await waitFor(() => order.includes("remove"));
    expect(order).toEqual(["preserve", "remove"]);
    expect(removed[0]).toEqual({ projectId: r.projectId, directory: copyDir });
    await waitFor(() =>
      thread(r.engine, lead.id).messages.some((m) =>
        m.content.includes("was kept as a recovery patch") && m.content.includes(patchPath),
      ),
    );
  });

  it("keeps the copy and surfaces a visible failure when hydra patch preservation fails", async () => {
    const seen: TurnContext[] = [];
    const removed: Array<{ projectId: string; directory: string }> = [];
    const r = rig("eligible", seen, undefined, undefined, removed);
    const lead = r.engine.createThread(r.projectId);
    const head = r.engine.createThread(r.projectId);
    const copyDir = join(r.dataRoot, "unpreserved-head-copy");
    mkdirSync(copyDir, { recursive: true });
    writeFileSync(join(copyDir, "work.txt"), "unfinished\n");
    head.hydraHead = {
      leadId: lead.id,
      headIndex: 0,
      name: "hank",
      task: "copy",
      batchId: head.id,
      status: "running",
      spawnedAt: Date.now(),
      baseTree: "0".repeat(40),
    };
    head.worktreeDir = copyDir;
    r.worktrees.hydraCopyPreserve = async () => ({
      kind: "unavailable" as const,
      reason: "synthetic preservation failure",
    });
    const events: AppEvent[] = [];
    const off = r.engine.onEvent((e) => events.push(e));

    r.engine.deleteThread(head.id);
    await waitFor(() => events.some((e) => e.type === "worktree-removal-failed"));
    const failure = events.find((e) => e.type === "worktree-removal-failed");
    expect(failure?.type).toBe("worktree-removal-failed");
    if (failure?.type === "worktree-removal-failed") {
      expect(failure.threadId).toBe(head.id);
      expect(failure.reason).toBe(
        "The sub-agent's unfinished work could not be preserved. Its copy was kept so you can retry.",
      );
    }
    expect(removed).toEqual([]);
    off();
  });

  it("never removes a dirty explicitly deleted worktree and surfaces the frozen notice", async () => {
    const seen: TurnContext[] = [];
    const r = rig("eligible", seen);
    const chat = r.engine.createThread(r.projectId);
    expect((await r.engine.createThreadWorktree(chat.id)).kind).toBe("created");
    r.worktrees.worktreeStatus = async () => ({ kind: "ok" as const, changedFiles: 1 });
    let removeCalls = 0;
    r.worktrees.worktreeRemove = async () => {
      removeCalls += 1;
      return { kind: "removed" as const };
    };
    const events: AppEvent[] = [];
    const off = r.engine.onEvent((e) => events.push(e));

    r.engine.deleteThread(chat.id, { removeWorktree: true });
    await waitFor(() => events.some((e) => e.type === "worktree-removal-failed"));
    expect(removeCalls).toBe(0);
    const failure = events.find((e) => e.type === "worktree-removal-failed");
    if (failure?.type === "worktree-removal-failed") {
      expect(failure.reason).toBe(
        "The worktree has changes or could not be inspected. Its files were kept.",
      );
    }
    off();
  });

  it("never removes an uninspectable explicitly deleted worktree", async () => {
    const seen: TurnContext[] = [];
    const r = rig("eligible", seen);
    const chat = r.engine.createThread(r.projectId);
    expect((await r.engine.createThreadWorktree(chat.id)).kind).toBe("created");
    r.worktrees.worktreeStatus = async () => ({
      kind: "unavailable" as const,
      reason: "synthetic inspection failure",
    });
    let removeCalls = 0;
    r.worktrees.worktreeRemove = async () => {
      removeCalls += 1;
      return { kind: "removed" as const };
    };
    const events: AppEvent[] = [];
    const off = r.engine.onEvent((e) => events.push(e));

    r.engine.deleteThread(chat.id, { removeWorktree: true });
    await waitFor(() => events.some((e) => e.type === "worktree-removal-failed"));
    expect(removeCalls).toBe(0);
    off();
  });


  it("keeps a hydra copy when its end state cannot be inspected during landing", async () => {
    const seen: TurnContext[] = [];
    const r = rig("eligible", seen);
    const lead = r.engine.createThread(r.projectId);
    const head = r.engine.createThread(r.projectId);
    const copyDir = join(r.dataRoot, "uninspectable-landing-copy");
    mkdirSync(copyDir, { recursive: true });
    writeFileSync(join(copyDir, "work.txt"), "unfinished\n");
    head.hydraHead = {
      leadId: lead.id,
      headIndex: 0,
      name: "hank",
      task: "copy",
      batchId: head.id,
      status: "completed",
      spawnedAt: Date.now(),
      baseTree: "0".repeat(40),
      landingCheckout: r.repoDir,
      landingPending: true,
    };
    head.worktreeDir = copyDir;
    r.worktrees.hydraEndTree = async () => ({
      kind: "unavailable" as const,
      reason: "synthetic inspection failure",
    });
    let forceRemoveCalls = 0;
    r.worktrees.hydraCopyRemove = async () => {
      forceRemoveCalls += 1;
      return { kind: "removed" as const };
    };

    await (r.engine as unknown as { doLandHead(id: string): Promise<void> }).doLandHead(head.id);
    expect(forceRemoveCalls).toBe(0);
    expect(head.hydraHead.copyKept).toBe(true);
    expect(head.worktreeDir).toBe(copyDir);
  });

  // #103 (audit follow-up on #98): the busy check also counts the
  // parked states the frozen isUsingWorkspace lists — a limit wait that
  // auto-continues and a queued follow-up both still own the folder.
  it("a limit-waiting chat still holds the checkout", async () => {
    const seen: TurnContext[] = [];
    const r = rig("eligible", seen, {
      errorOnce: `usage limit reached|${Math.floor(Date.now() / 1000) + 600}`,
    });
    r.engine.setSettings({ autoContinueAfterLimit: true });
    const a = r.engine.createThread(r.projectId);
    r.engine.sendTurn(a.id, "hit the usage limit");
    await waitFor(() => turnStatus(r.engine, a.id) === "error");
    // A parks in limitWaits — no running turn, yet the checkout is not free.
    const b = r.engine.createThread(r.projectId);
    r.engine.sendTurn(b.id, "second chat, same repo");
    await waitFor(() => thread(r.engine, b.id).worktreeDir !== undefined);
    await waitFor(() => seen.length === 2);
    expect(seen[1]!.workspace?.directory).toBe(thread(r.engine, b.id).worktreeDir);
    expect(seen[0]!.workspace?.directory).toBe(r.repoDir);
  });

  it("a user send ends the limit wait and frees the checkout", async () => {
    const seen: TurnContext[] = [];
    const r = rig("eligible", seen, {
      errorOnce: `usage limit reached|${Math.floor(Date.now() / 1000) + 600}`,
    });
    r.engine.setSettings({ autoContinueAfterLimit: true });
    const a = r.engine.createThread(r.projectId);
    r.engine.sendTurn(a.id, "hit the usage limit");
    await waitFor(() => turnStatus(r.engine, a.id) === "error");
    expect((r.engine.snapshot().limitResumesAt ?? {})[a.id]).not.toBeUndefined();

    // Frozen AutoContinue.turnOpened: the user's own send supersedes
    // the wait at once, so after that turn finishes the checkout is idle.
    r.engine.sendTurn(a.id, "never mind, continue now");
    expect(r.engine.snapshot().limitResumesAt ?? {}).toEqual({});
    await waitFor(() => turnStatus(r.engine, a.id) === "done");
    const b = r.engine.createThread(r.projectId);
    r.engine.sendTurn(b.id, "second chat, same repo");
    await waitFor(() => seen.length === 3);
    expect(thread(r.engine, b.id).worktreeDir).toBeUndefined();
    expect(seen[2]!.workspace?.directory).toBe(r.repoDir);
  });

  it("turning auto-continue off ends the limit wait and frees the checkout", async () => {
    const seen: TurnContext[] = [];
    const r = rig("eligible", seen, {
      errorOnce: `usage limit reached|${Math.floor(Date.now() / 1000) + 600}`,
    });
    r.engine.setSettings({ autoContinueAfterLimit: true });
    const a = r.engine.createThread(r.projectId);
    r.engine.sendTurn(a.id, "hit the usage limit");
    await waitFor(() => turnStatus(r.engine, a.id) === "error");
    expect((r.engine.snapshot().limitResumesAt ?? {})[a.id]).not.toBeUndefined();

    r.engine.setSettings({ autoContinueAfterLimit: false });
    expect(r.engine.snapshot().limitResumesAt ?? {}).toEqual({});
    const b = r.engine.createThread(r.projectId);
    r.engine.sendTurn(b.id, "second chat, same repo");
    await waitFor(() => seen.length === 2);
    expect(thread(r.engine, b.id).worktreeDir).toBeUndefined();
    expect(seen[1]!.workspace?.directory).toBe(r.repoDir);
  });

  it("a lead whose isolated head is still at work holds the checkout", async () => {
    const seen: TurnContext[] = [];
    const mock = new MockProvider({ tickMs: 1 });
    const recordingMock: ProviderAdapter = {
      descriptor: mock.descriptor,
      start: (ctx, cb) => {
        seen.push(ctx);
        return mock.start(ctx, cb);
      },
      dispose: () => mock.dispose(),
    };
    const r = rig("eligible", seen, undefined, recordingMock);
    // The workspace-auto eligibility answer is stubbed, but Hydra probes
    // the folder itself before deciding whether a head can be isolated.
    // A minimal .git/HEAD is enough here because every Git operation the
    // head copy would need is stubbed below; no real Git command runs.
    mkdirSync(join(r.repoDir, ".git"));
    writeFileSync(join(r.repoDir, ".git", "HEAD"), "ref: refs/heads/main\n");
    const lead = r.engine.createThread(r.projectId);
    r.engine.sendTurn(lead.id, "go [mock:hydra-wait-files]");
    const headOfLead = () =>
      r.engine.snapshot().threads.find((t) => t.hydraHead?.leadId === lead.id);

    await waitFor(() => {
      const h = headOfLead();
      return h?.worktreeDir !== undefined && h.turn?.status === "waiting-approval";
    });
    await waitFor(() => turnStatus(r.engine, lead.id) === "done");
    const h = headOfLead()!;
    // The head's own row is worktree-bound, so the probe cannot see its
    // live turn directly; only the lead-bound Hydra state can keep the
    // checkout claimed. No report is pending yet.
    expect(h.hydraHead!.status).toBe("running");
    expect(r.engine.hydraLeadBusy(lead.id)).toBe(true);

    const b = r.engine.createThread(r.projectId);
    r.engine.sendTurn(b.id, "second chat, same repo");
    await waitFor(() => thread(r.engine, b.id).worktreeDir !== undefined);
    await waitFor(() =>
      seen.some((c) => c.prompt.includes("second chat, same repo")),
    );
    const second = seen.find((c) => c.prompt.includes("second chat, same repo"))!;
    expect(second.workspace?.directory).toBe(thread(r.engine, b.id).worktreeDir);
  });

  it("a queued follow-up still holds the checkout", async () => {
    const seen: TurnContext[] = [];
    const r = rig("eligible", seen, { hold: true });
    const a = r.engine.createThread(r.projectId);
    r.engine.sendTurn(a.id, "running work");
    await waitFor(() => turnStatus(r.engine, a.id) === "running");
    r.engine.enqueueFollowUp(a.id, "queued behind");
    r.engine.cancelTurn(a.id);
    await waitFor(() => turnStatus(r.engine, a.id) === "cancelled");
    // A stopped turn never drains the queue — the parked send still
    // belongs to this folder.
    expect(thread(r.engine, a.id).followUps?.length ?? 0).toBeGreaterThan(0);
    const b = r.engine.createThread(r.projectId);
    r.engine.sendTurn(b.id, "second chat, same repo");
    await waitFor(() => thread(r.engine, b.id).worktreeDir !== undefined);
    await waitFor(() => seen.length === 2);
    expect(seen[1]!.workspace?.directory).toBe(thread(r.engine, b.id).worktreeDir);
    expect(seen[0]!.workspace?.directory).toBe(r.repoDir);
  });

  it("an idle checkout stays local even in auto mode", async () => {
    const seen: TurnContext[] = [];
    const r = rig("eligible", seen);
    const th = r.engine.createThread(r.projectId);
    r.engine.sendTurn(th.id, "all alone");
    await waitFor(() => turnStatus(r.engine, th.id) === "done");
    expect(thread(r.engine, th.id).worktreeDir).toBeUndefined();
    expect(seen[0]!.workspace?.directory).toBe(r.repoDir);
  });

  it("a non-Git folder stays local even when the checkout is busy", async () => {
    const seen: TurnContext[] = [];
    const r = rig("nonGit", seen, { hold: true });
    const a = r.engine.createThread(r.projectId);
    r.engine.sendTurn(a.id, "holder");
    const b = r.engine.createThread(r.projectId);
    r.engine.sendTurn(b.id, "still local");
    await waitFor(() => seen.length === 2);
    expect(thread(r.engine, b.id).worktreeDir).toBeUndefined();
    expect(seen[1]!.workspace?.directory).toBe(r.repoDir);
  });

  it("a busy checkout that cannot host a worktree retains the send with the frozen note", async () => {
    const seen: TurnContext[] = [];
    const r = rig("unavailable", seen, { hold: true });
    const unsent: string[] = [];
    r.engine.onEvent((e) => {
      if (e.type === "turn-unsent" && e.threadId) unsent.push(e.text);
    });
    const a = r.engine.createThread(r.projectId);
    r.engine.sendTurn(a.id, "holder");
    const b = r.engine.createThread(r.projectId);
    r.engine.sendTurn(b.id, "no room");
    // Frozen retainUnsentMessage: no failed-turn scar — the bubble pair
    // and turn record roll back, the note lands as a notice row, and
    // the text returns to the composer.
    await waitFor(() => unsent.length === 1);
    const t = thread(r.engine, b.id);
    expect(unsent[0]).toBe("no room");
    expect(t.worktreeDir).toBeUndefined();
    expect(t.turn).toBeNull();
    const notice = t.messages.at(-1)!;
    expect(notice.kind).toBe("notice");
    expect(notice.content).toBe(UNAVAILABLE_NOTE);
    // The provider never started the retained send.
    expect(seen.length).toBe(1);
  });

  it("a gate-retained first send re-arms the busy check on resend", async () => {
    const seen: TurnContext[] = [];
    const r = rig("unavailable", seen, { hold: true });
    const unsent: string[] = [];
    r.engine.onEvent((e) => {
      if (e.type === "turn-unsent") unsent.push(e.text);
    });
    const a = r.engine.createThread(r.projectId);
    r.engine.sendTurn(a.id, "holder");
    const b = r.engine.createThread(r.projectId);
    r.engine.sendTurn(b.id, "no room");
    await waitFor(() => unsent.length === 1);
    const t = thread(r.engine, b.id);
    expect(t.turn).toBeNull();
    expect(t.hasStartedTurn).not.toBe(true);
    // Resend while the checkout is still busy: the gate fires AGAIN —
    // never a silent local write into the claimed folder.
    r.engine.sendTurn(b.id, "try again");
    await waitFor(() => unsent.length === 2);
    expect(unsent[1]).toBe("try again");
    expect(thread(r.engine, b.id).turn).toBeNull();
    expect(seen.length).toBe(1);
  });

  it("explicit local and worktree modes are unaffected by a busy checkout", async () => {
    const seen: TurnContext[] = [];
    const r = rig("eligible", seen, { hold: true });
    const a = r.engine.createThread(r.projectId);
    r.engine.sendTurn(a.id, "holder");
    r.engine.setSettings({ defaultWorkspaceMode: "local" });
    const b = r.engine.createThread(r.projectId);
    r.engine.sendTurn(b.id, "local mode stays local");
    await waitFor(() => seen.length === 2);
    expect(thread(r.engine, b.id).worktreeDir).toBeUndefined();
    expect(seen[1]!.workspace?.directory).toBe(r.repoDir);
  });
});

function realGit(dir: string, args: string[]): string {
  return execFileSync(GIT, args, {
    cwd: dir,
    env: {
      PATH: process.platform === "win32" ? process.env.PATH : "/usr/bin:/bin",
      HOME: dir,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
    encoding: "utf8",
  });
}

function mkRepo(): string {
  const dir = tmp("wtauto-real-");
  realGit(dir, ["init", "-b", "main"]);
  realGit(dir, ["config", "user.email", "test@example.com"]);
  realGit(dir, ["config", "user.name", "Test"]);
  writeFileSync(join(dir, "a.txt"), "one\n");
  realGit(dir, ["add", "."]);
  realGit(dir, ["commit", "-m", "init"]);
  return dir;
}

function realGitService(repoDir: string) {
  const dataRoot = tmp("wtauto-gdata-");
  const store = new Store(dataRoot);
  store.open();
  stores.push(store);
  const paths = new ProjectRuntimePaths([], join(dataRoot, "grants.json"), dataRoot);
  const engine = new Engine(store, { descriptor: { id: "m", label: "M", mode: "mock", synthetic: true }, start() { throw new Error("never"); }, dispose: () => Promise.resolve({ children: [], orphanedPending: 0 }) } as ProviderAdapter, dataRoot, "0.0.0-test", paths);
  const { project } = engine.openUserDirectory(repoDir);
  const git = new GitService({
    paths,
    projects: () => engine.snapshot().projects,
    mutable: () => true,
    emit: () => {},
    dataRoot,
  });
  services.push(git);
  return { git, projectId: project.id };
}

describe.skipIf(!haveDirectGit)("autoWorktreeEligibility — real git probe", () => {
  it("a plain folder answers nonGit so the send stays local", async () => {
    const dir = tmp("wtauto-plain-");
    const r = realGitService(dir);
    expect(await r.git.autoWorktreeEligibility(r.projectId)).toBe("nonGit");
  });

  it("a repo root with commits and no operation answers eligible", async () => {
    const r = realGitService(mkRepo());
    expect(await r.git.autoWorktreeEligibility(r.projectId)).toBe("eligible");
  });

  it("an empty repo without commits answers unavailable", async () => {
    const dir = tmp("wtauto-empty-");
    realGit(dir, ["init", "-b", "main"]);
    const r = realGitService(dir);
    expect(await r.git.autoWorktreeEligibility(r.projectId)).toBe("unavailable");
  });

  it("a project inside a repo's subdirectory answers unavailable (root mismatch)", async () => {
    const repo = mkRepo();
    const sub = join(repo, "sub");
    mkdirSync(sub);
    const r = realGitService(sub);
    expect(await r.git.autoWorktreeEligibility(r.projectId)).toBe("unavailable");
  });

  it("a repo mid-merge answers unavailable (frozen op-in-progress)", async () => {
    const repo = mkRepo();
    writeFileSync(join(repo, ".git", "MERGE_HEAD"), realGit(repo, ["rev-parse", "HEAD"]));
    const r = realGitService(repo);
    expect(await r.git.autoWorktreeEligibility(r.projectId)).toBe("unavailable");
  });
});

// #104 (audit follow-up on #98): the win32 eligibility path never ran in
// any test — the POSIX-gated probe above skips this suite's host. A
// production-shaped containment refusal plus canned-runner probe runs
// cover it instead.
describe("autoWorktreeEligibility — win32 simulation", () => {
  const gitResult = (over: Partial<GitRunResult>): GitRunResult => ({
    code: 0,
    signal: null,
    stdout: "",
    stderr: "",
    timedOut: false,
    overflowed: false,
    cancelled: false,
    ...over,
  });
  const INSIDE_ARGS = ["rev-parse", "--is-inside-work-tree"] as const;
  const ROOT_ARGS = ["rev-parse", "--path-format=absolute", "--show-toplevel"] as const;
  const HEAD_ARGS = ["rev-parse", "--verify", "--quiet", "HEAD"] as const;
  const GIT_DIR_ARGS = ["rev-parse", "--path-format=absolute", "--git-dir"] as const;
  const PROBE_ARGS = [INSIDE_ARGS, ROOT_ARGS, HEAD_ARGS, GIT_DIR_ARGS] as const;
  const sameArgs = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && a.every((x, i) => x === b[i]);
  const handle = (result: GitRunResult): GitRunHandle =>
    ({
      done: Promise.resolve(result),
      cancel() {},
      pid: 1,
    }) as GitRunHandle;

  function winRig(
    repoDir: string,
    runner?: GitRunner,
    opts: { unavailableReason?: string } = {},
  ) {
    const dataRoot = tmp("wtauto-wdata-");
    const store = new Store(dataRoot);
    store.open();
    stores.push(store);
    const paths = new ProjectRuntimePaths([], join(dataRoot, "grants.json"), dataRoot);
    const engine = new Engine(
      store,
      {
        descriptor: { id: "m", label: "M", mode: "mock", synthetic: true },
        start() {
          throw new Error("never");
        },
        dispose: () => Promise.resolve({ children: [], orphanedPending: 0 }),
      } as ProviderAdapter,
      dataRoot,
      "0.0.0-test",
      paths,
    );
    const { project } = engine.openUserDirectory(repoDir);
    const git = new GitService({
      paths,
      projects: () => engine.snapshot().projects,
      mutable: () => true,
      emit: () => {},
      dataRoot,
      gitExe: GIT,
      platform: "win32",
      ...(runner ? { runner } : {}),
      ...(opts.unavailableReason !== undefined
        ? { unavailableReason: opts.unavailableReason }
        : {}),
    });
    services.push(git);
    return { git, projectId: project.id };
  }

  type ProbeOutcome = "eligible" | "nonGit" | "rootMismatch" | "noCommits" | "opInProgress";

  function probeRunner(repoDir: string, outcome: ProbeOutcome) {
    const gitDir = join(repoDir, ".git");
    if (outcome !== "nonGit") mkdirSync(gitDir, { recursive: true });
    if (outcome === "opInProgress")
      writeFileSync(join(gitDir, "MERGE_HEAD"), "synthetic-head\n");
    const mismatchRoot = outcome === "rootMismatch" ? tmp("wtauto-wroot-") : "";
    const calls: string[][] = [];
    const runner: GitRunner = {
      run: (args) => {
        calls.push([...args]);
        let result: GitRunResult;
        if (sameArgs(args, INSIDE_ARGS)) {
          result =
            outcome === "nonGit"
              ? gitResult({ code: 128, stderr: "fatal: not a git repository\n" })
              : gitResult({ stdout: "true\n" });
        } else if (sameArgs(args, ROOT_ARGS)) {
          result = gitResult({
            stdout: (outcome === "rootMismatch" ? mismatchRoot : repoDir) + "\n",
          });
        } else if (sameArgs(args, HEAD_ARGS)) {
          result =
            outcome === "noCommits"
              ? gitResult({ code: 128, stderr: "fatal: Needed a single revision\n" })
              : gitResult({ stdout: "0123456789abcdef0123456789abcdef01234567\n" });
        } else if (sameArgs(args, GIT_DIR_ARGS)) {
          result = gitResult({ stdout: gitDir + "\n" });
        } else {
          throw new Error("unexpected probe argv: " + args.join(" "));
        }
        return handle(result);
      },
      active: () => new Set(),
    };
    return { calls, runner };
  }

  async function expectProbeOutcome(
    outcome: Exclude<ProbeOutcome, "eligible">,
    want: "nonGit" | "unavailable",
    argvCount: number,
  ) {
    const dir = tmp("wtauto-w" + outcome.toLowerCase() + "-");
    const probe = probeRunner(dir, outcome);
    const r = winRig(dir, probe.runner);
    expect(await r.git.autoWorktreeEligibility(r.projectId)).toBe(want);
    expect(probe.calls).toEqual(PROBE_ARGS.slice(0, argvCount).map((args) => [...args]));
  }

  it("win32 production containment refuses before any spawn", async () => {
    const dir = tmp("wtauto-wplain-");
    let reached = false;
    const runner: GitRunner = {
      run: () => {
        reached = true;
        throw new Error("runner must never be reached");
      },
      active: () => new Set(),
    };
    // The production bootstrap shape: win32 carries the pinned
    // git-containment reason, and any runner present is never reached.
    const r = winRig(dir, runner, { unavailableReason: "git-containment" });
    expect(await r.git.autoWorktreeEligibility(r.projectId)).toBe("unavailable");
    expect(reached).toBe(false);
  });

  it("win32 with an injected runner runs the probe's exact git sequence in order", async () => {
    const dir = tmp("wtauto-wrepo-");
    const probe = probeRunner(dir, "eligible");
    const r = winRig(dir, probe.runner);
    expect(await r.git.autoWorktreeEligibility(r.projectId)).toBe("eligible");
    expect(probe.calls).toEqual(PROBE_ARGS.map((args) => [...args]));
  });

  it("win32 canned runner covers the nonGit outcome", async () => {
    await expectProbeOutcome("nonGit", "nonGit", 1);
  });

  it("win32 canned runner covers the root-mismatch outcome", async () => {
    await expectProbeOutcome("rootMismatch", "unavailable", 2);
  });

  it("win32 canned runner covers the no-commits outcome", async () => {
    await expectProbeOutcome("noCommits", "unavailable", 3);
  });

  it("win32 canned runner covers the operation-in-progress outcome", async () => {
    await expectProbeOutcome("opInProgress", "unavailable", 4);
  });

  it("hydraBackupDiff runs bounded git diff --no-index with the frozen argv", async () => {
    const dir = tmp("wtauto-wdiff-");
    const before = join(dir, "before.txt");
    const after = join(dir, "after.txt");
    const calls: { args: string[]; maxBytes: number }[] = [];
    const runner: GitRunner = {
      run: (args, opts) => {
        calls.push({ args: [...args], maxBytes: opts.maxBytes });
        return handle(gitResult({ code: 1, stdout: "diff-output\n" }));
      },
      active: () => new Set(),
    };
    const r = winRig(dir, runner);
    expect(await r.git.hydraBackupDiff(r.projectId, before, after)).toEqual({
      kind: "ok",
      output: "diff-output\n",
      hitCap: false,
    });
    expect(calls).toEqual([
      {
        args: ["diff", "--no-index", "--no-ext-diff", "--", before, after],
        maxBytes: 80_000,
      },
    ]);
  });

  it("hydraBackupDiff runs projectless because no cwd grant applies to the no-index pair", async () => {
    const dir = tmp("wtauto-wdiffless-");
    const before = join(dir, "before.txt");
    const after = join(dir, "after.txt");
    const calls: string[][] = [];
    const runner: GitRunner = {
      run: (args) => {
        calls.push([...args]);
        return handle(gitResult({ code: 1, stdout: "projectless-diff\n" }));
      },
      active: () => new Set(),
    };
    const r = winRig(dir, runner);
    expect(await r.git.hydraBackupDiff(undefined, before, after)).toEqual({
      kind: "ok",
      output: "projectless-diff\n",
      hitCap: false,
    });
    expect(calls).toEqual([
      ["diff", "--no-index", "--no-ext-diff", "--", before, after],
    ]);
  });

  it("hydraBackupDiff keeps an overflowed partial diff as capped output", async () => {
    const dir = tmp("wtauto-wdiffcap-");
    const runner: GitRunner = {
      run: () =>
        handle(
          gitResult({ code: null, stdout: "partial-diff\n", overflowed: true }),
        ),
      active: () => new Set(),
    };
    const r = winRig(dir, runner);
    expect(await r.git.hydraBackupDiff(r.projectId, join(dir, "a"), join(dir, "b"))).toEqual({
      kind: "ok",
      output: "partial-diff\n",
      hitCap: true,
    });
  });
});
