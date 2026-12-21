// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-11-21.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-08 heads in non-Git folders (frozen routeHydraHead slice): an
// absolute-path "project" resolves to a working folder — created when
// its parent exists, refused on system roots, file paths and repos
// Tivano cannot read — a non-Git folder is changed in place (no copy,
// no merge) and joins the sidebar.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "../src/main/engine";
import type { GitService } from "../src/main/gitService";
import {
  copyHydraOwnedFiles,
  hydraBackupReport,
  hydraCanonical,
  hydraFileListing,
  hydraOwnedDirectory,
  hydraOwnedPathIsSafe,
  hydraOwnershipPath,
} from "../src/main/hydraBackup";
import { MockProvider } from "../src/main/mockProvider";
import type { ProviderAdapter, TurnContext } from "../src/main/provider";
import { ProjectRuntimePaths } from "../src/main/projectRuntimePaths";
import { Store } from "../src/main/store";
import { delegatedHeadPrompt, personaAt } from "../src/shared/hydraDelegation";
import {
  hydraBackupMessageFor,
  hydraBackupMessageKeys,
  translateHydraBackupMessage,
} from "../src/shared/hydraBackupMessages";

const roots: string[] = [];
function tmp(prefix = "tivano-nongit-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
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

/** The mock fixture script wrapped in a non-mock descriptor: the engine
 *  exercises its real-provider workspace gate while the adapter still
 *  emits the deterministic Hydra delegation fixtures. */
function nonMockFixtureProvider(tickMs: number, seen: TurnContext[]): ProviderAdapter {
  const inner = new MockProvider({ tickMs });
  return {
    descriptor: {
      id: "nonmock-fixture",
      label: "Non-mock fixture",
      mode: "codex",
      synthetic: true,
    },
    start(ctx, cb) {
      seen.push(ctx);
      return inner.start(ctx, cb);
    },
    dispose: () => inner.dispose(),
  };
}

function rig(tickMs = 1, provider?: ProviderAdapter) {
  const dataRoot = tmp("tivano-nongit-data-");
  const store = new Store(dataRoot);
  store.open();
  const paths = new ProjectRuntimePaths(
    [],
    join(dataRoot, "grants.json"),
    dataRoot,
  );
  const engine = new Engine(
    store,
    provider ?? new MockProvider({ tickMs }),
    dataRoot,
    "0.0.0-test",
    paths,
  );
  engine.setSettings({ language: "en" });
  const leadDir = tmp("tivano-lead-");
  const { project } = engine.openUserDirectory(leadDir);
  return { engine, paths, projectId: project.id, dataRoot };
}

type WorktreeSlice = Pick<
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
  | "hydraCopyPatch"
  | "hydraCopyRemove"
  | "hydraReviewDiff"
  | "hydraBackupDiff"
  | "autoWorktreeEligibility"
>;

/** Worktree seam double: enough of GitService for the engine's isolated-head
 *  path, without depending on direct Git availability on the host. */
function hydraWorktreeDouble(dataRoot: string): WorktreeSlice {
  const fail = { kind: "unavailable" as const, reason: "unused in this suite" };
  return {
    worktreeCheck: async (_p, name) => ({ kind: "ok" as const, name }),
    worktreeAdd: async () => fail,
    worktreeRemove: async () => fail,
    branches: async () => fail,
    switchBranch: async () => fail,
    createBranch: async () => fail,
    renameBranch: async () => fail,
    autoWorktreeEligibility: async () => "unavailable",
    hydraCapture: async () => ({
      kind: "captured" as const,
      tree: "0".repeat(40),
      commit: "1".repeat(40),
    }),
    hydraCopyAdd: async (projectId, slug) => {
      const parent = join(dataRoot, "worktrees", projectId);
      mkdirSync(parent, { recursive: true });
      const dir = mkdtempSync(join(parent, `head-${slug}-`));
      return { kind: "created" as const, directory: realpathSync(dir), branch: "" };
    },
    hydraEndTree: async () => fail,
    hydraLand: async () => fail,
    hydraCopyPatch: async () => ({ kind: "ok" as const, endTree: "0".repeat(40) }),
    hydraCopyRemove: async () => fail,
    hydraReviewDiff: async () => fail,
    hydraBackupDiff: async () => fail,
  };
}

const heads = (engine: Engine, leadId: string) =>
  engine
    .snapshot()
    .threads.filter((t) => t.hydraHead?.leadId === leadId)
    .sort((a, b) => a.hydraHead!.spawnedAt - b.hydraHead!.spawnedAt);

const notices = (engine: Engine, leadId: string) =>
  engine
    .snapshot()
    .threads.find((t) => t.id === leadId)!
    .messages.filter((m) => m.kind === "notice")
    .map((m) => m.content);

describe("P1-08 heads in non-Git folders (frozen routeHydraHead)", () => {
  it("a non-Git folder is routed, joins the sidebar and is worked in place", async () => {
    const { engine } = rig();
    const folder = join(tmp("tivano-target-"), "plain-folder");
    mkdirSync(folder, { recursive: true });
    const canonical = realpathSync(folder);
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, `do it [mock:hydra-path]${folder}`);
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    const info = head.hydraHead!;
    expect(info.isNonGitCheckout).toBe(true);
    expect(info.targetCheckout).toBe(canonical);
    expect(head.worktreeDir).toBeUndefined();
    // The routed folder joined the sidebar as a bound project.
    const project = engine
      .snapshot()
      .projects.find((p) => p.directory === canonical);
    expect(project).toBeDefined();
    expect(head.projectId).toBe(project!.id);
    // The brief carries the shared-folder rule, not the copy wording.
    await waitFor(() => info.status === "completed");
    const brief = head.messages.find(
      (m) => m.role === "user" && m.content.includes("not a Git repository"),
    );
    expect(brief).toBeDefined();
    // In-place work means no copy fields anywhere.
    expect(info.baseTree).toBeUndefined();
    expect(info.landingCheckout).toBeUndefined();
  });

  it("a missing folder is created when its parent exists", async () => {
    const { engine } = rig();
    const parent = tmp("tivano-parent-");
    const folder = join(parent, "made-here");
    expect(existsSync(folder)).toBe(false);
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, `do it [mock:hydra-path]${folder}`);
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    await waitFor(() => head.hydraHead!.status !== "running");
    expect(head.hydraHead!.status).toBe("completed");
    expect(existsSync(folder)).toBe(true);
    expect(head.hydraHead!.isNonGitCheckout).toBe(true);
  });

  it.skipIf(process.platform !== "win32")("system folders are refused", async () => {
    const { engine } = rig();
    const sys = process.env.SystemRoot ?? "C:\\Windows";
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, `do it [mock:hydra-path]${sys}`);
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    await waitFor(() => head.hydraHead!.status !== "running");
    expect(head.hydraHead!.status).toBe("failed");
    expect(head.hydraHead!.summary).toContain("is a system folder");
    expect(
      notices(engine, lead.id).some((n) => n.includes("is a system folder")),
    ).toBe(true);
  });

  it("a folder containing a protected root is refused", async () => {
    const { engine, dataRoot } = rig();
    // Frozen hydraPathTouchesProtectedRoot is bidirectional: the data
    // root's parent would let a head write next to Tivano's own state.
    const ancestor = dirname(dataRoot);
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, `do it [mock:hydra-path]${ancestor}`);
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    await waitFor(() => head.hydraHead!.status !== "running");
    expect(head.hydraHead!.status).toBe("failed");
    expect(head.hydraHead!.summary).toContain("is a system folder");
  });

  it.skipIf(process.platform !== "win32")(
    "an 8.3 short-name alias of a protected root is refused",
    async () => {
      const { engine } = rig();
      // 8.3 names exist only where the volume keeps them — probe the
      // canonical expansion before asserting a refusal.
      let probe: string | null = null;
      try {
        probe = realpathSync.native("C:\\PROGRA~1");
      } catch {
        probe = null;
      }
      if (!probe || !/program files/i.test(probe)) return;
      const lead = engine.createThread(null, "lead");
      engine.sendTurn(lead.id, "do it [mock:hydra-path]C:\\PROGRA~1");
      await waitFor(() => heads(engine, lead.id).length === 1);
      const head = heads(engine, lead.id)[0]!;
      await waitFor(() => head.hydraHead!.status !== "running");
      expect(head.hydraHead!.status).toBe("failed");
      expect(head.hydraHead!.summary).toContain("is a system folder");
    },
  );


  it("a leading ~ expands to the home folder before routing, and a read-only home head starts", async () => {
    const { engine } = rig();
    // The expanded route must behave exactly like spelling the home
    // folder out — an unexpanded ~ would fail "no project named". P2-05:
    // the fixture's empty "files" list is a read-only head, so home is a
    // valid in-place route rather than a system-folder refusal.
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "do it [mock:hydra-path]~");
    const lead2 = engine.createThread(null, "lead2");
    engine.sendTurn(lead2.id, `do it [mock:hydra-path]${homedir()}`);
    await waitFor(() => heads(engine, lead.id).length === 1);
    await waitFor(() => heads(engine, lead2.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    const twin = heads(engine, lead2.id)[0]!;
    await waitFor(() => head.hydraHead!.status !== "running");
    await waitFor(() => twin.hydraHead!.status !== "running");
    expect(head.hydraHead!.status).toBe("completed");
    expect(head.hydraHead!.status).toBe(twin.hydraHead!.status);
    expect(head.hydraHead!.summary ?? "").not.toContain("system folder");
    expect(head.hydraHead!.summary ?? "").not.toContain("no project named");
    expect(head.hydraHead!.targetCheckout).toBe(
      twin.hydraHead!.targetCheckout,
    );
    // The exact home route must not become a named sidebar project: a
    // later delegation to that name would otherwise bypass routeHydraHead.
    expect(
      engine.snapshot().projects.some(
        (p) => p.directory === head.hydraHead!.targetCheckout,
      ),
    ).toBe(false);

    // Missing parent under ~ also preserves the typed ~/... reference.
    const lead3 = engine.createThread(null, "lead3");
    const typedMissing = "~/tivano-missing-parent-test/kid";
    engine.sendTurn(lead3.id, `do it [mock:hydra-path]${typedMissing}`);
    await waitFor(() => heads(engine, lead3.id).length === 1);
    const head3 = heads(engine, lead3.id)[0]!;
    await waitFor(() => head3.hydraHead!.status !== "running");
    expect(head3.hydraHead!.status).toBe("failed");
    expect(head3.hydraHead!.summary).toContain(`Sub-agents: ${typedMissing} is not a folder`);
    expect(head3.hydraHead!.summary).not.toContain(homedir());
  });

  it("a positive tilde-rooted route under the home folder expands and routes", async () => {
    const { engine } = rig();
    const folder = mkdtempSync(join(homedir(), "tivano-tilde-route-"));
    roots.push(folder);
    const leaf = folder.replace(/\\/g, "/").split("/").pop()!;
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, `do it [mock:hydra-path]~/${leaf}`);
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    await waitFor(() => head.hydraHead!.status !== "running");
    expect(head.hydraHead!.status).toBe("completed");
    expect(head.hydraHead!.targetCheckout).toBe(realpathSync(folder));
  });

  it("a quoted path with a space routes whole", async () => {
    const { engine } = rig();
    const folder = join(tmp("tivano-space-"), "with space");
    mkdirSync(folder, { recursive: true });
    const canonical = realpathSync(folder);
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, `do it [mock:hydra-path]"${folder}"`);
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    await waitFor(() => head.hydraHead!.status !== "running");
    expect(head.hydraHead!.status).toBe("completed");
    expect(head.hydraHead!.targetCheckout).toBe(canonical);
  });

  it.skipIf(process.platform !== "win32")("a namespace-prefixed system folder is refused too", async () => {
    const { engine } = rig();
    const sys = process.env.SystemRoot ?? "C:\\Windows";
    const escaped = join(sys, "made-here");
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, `do it [mock:hydra-path]\\\\?\\${escaped}`);
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    await waitFor(() => head.hydraHead!.status !== "running");
    expect(head.hydraHead!.status).toBe("failed");
    expect(head.hydraHead!.summary).toContain("is a system folder");
    expect(existsSync(escaped)).toBe(false);
  });

  it.skipIf(process.platform !== "win32")("a device path that strips to a relative name is refused", async () => {
    const { engine } = rig();
    // \\.\PhysicalDrive0 loses its prefix and must not reach mkdirSync
    // as a CWD-relative name.
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "do it [mock:hydra-path]\\\\.\\PhysicalDrive0");
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    await waitFor(() => head.hydraHead!.status !== "running");
    expect(head.hydraHead!.status).toBe("failed");
    expect(head.hydraHead!.summary).toContain("is not a folder");
    expect(existsSync("PhysicalDrive0")).toBe(false);
  });

  it("a missing leaf under a junction into a protected root is refused", async (ctx) => {
    const { engine, dataRoot } = rig();
    const base = tmp("tivano-junction-");
    const junction = join(base, "junc");
    try {
      symlinkSync(dataRoot, junction, "junction");
    } catch {
      ctx.skip("host cannot create junctions");
    }
    const leaf = join(junction, "newleaf");
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, `do it [mock:hydra-path]${leaf}`);
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    await waitFor(() => head.hydraHead!.status !== "running");
    expect(head.hydraHead!.status).toBe("failed");
    expect(head.hydraHead!.summary).toContain("is a system folder");
    // The unresolved form pointed into the data root — nothing created.
    expect(existsSync(join(dataRoot, "newleaf"))).toBe(false);
  });

  it("a file path and a missing parent are refused", async () => {
    const { engine } = rig();
    const parent = tmp("tivano-file-");
    const file = join(parent, "plain.txt");
    writeFileSync(file, "x");
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, `do it [mock:hydra-path]${file}`);
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    await waitFor(() => head.hydraHead!.status !== "running");
    expect(head.hydraHead!.status).toBe("failed");
    expect(head.hydraHead!.summary).toContain("is not a folder");

    const lead2 = engine.createThread(null, "lead2");
    const gone = join(parent, "no-such-parent", "kid");
    engine.sendTurn(lead2.id, `do it [mock:hydra-path]${gone}`);
    await waitFor(() => heads(engine, lead2.id).length === 1);
    const head2 = heads(engine, lead2.id)[0]!;
    await waitFor(() => head2.hydraHead!.status !== "running");
    expect(head2.hydraHead!.status).toBe("failed");
    expect(head2.hydraHead!.summary).toContain("is not a folder");
    expect(existsSync(gone)).toBe(false);
  });

  it("a repo Tivano cannot read is refused, a readable one is not", async () => {
    const { engine } = rig();
    // .git dir exists but holds no HEAD — a broken checkout, not a folder.
    const broken = join(tmp("tivano-broken-"), "repo");
    mkdirSync(join(broken, ".git"), { recursive: true });
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, `do it [mock:hydra-path]${broken}`);
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    await waitFor(() => head.hydraHead!.status !== "running");
    expect(head.hydraHead!.status).toBe("failed");
    expect(head.hydraHead!.summary).toContain("not a Git checkout");

    // A readable .git marks a Git checkout — the head is not non-Git.
    const repo = join(tmp("tivano-repo-"), "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
    const lead2 = engine.createThread(null, "lead2");
    engine.sendTurn(lead2.id, `do it [mock:hydra-path]${repo}`);
    await waitFor(() => heads(engine, lead2.id).length === 1);
    const head2 = heads(engine, lead2.id)[0]!;
    await waitFor(() => head2.hydraHead!.status !== "running");
    expect(head2.hydraHead!.status).toBe("completed");
    expect(head2.hydraHead!.isNonGitCheckout).toBe(false);
    expect(head2.hydraHead!.targetCheckout).toBe(realpathSync(repo));
    // The routed repo joins the sidebar as a bound project — the head's
    // execution dir resolves through it on every provider path.
    const norm = (p: string) => p.replace(/[\\/]+$/, "").toLowerCase();
    const bound = engine
      .snapshot()
      .projects.find(
        (p) =>
          p.directory !== undefined &&
          norm(p.directory) === norm(realpathSync(repo)),
      );
    expect(bound).toBeDefined();
    expect(head2.projectId).toBe(bound!.id);
  });

  it("a routed subdir of a repo binds the checkout at the repo top", async () => {
    const { engine } = rig();
    // Frozen: checkout = rev-parse --show-toplevel — a named folder
    // inside a repo routes the head's checkout to the repo root, so the
    // copy and the landing cover the whole checkout, not the subdir.
    const repo = join(tmp("tivano-top-"), "repo");
    const sub = join(repo, "sub");
    mkdirSync(join(repo, ".git"), { recursive: true });
    writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
    mkdirSync(sub, { recursive: true });
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, `do it [mock:hydra-path-files]${sub}|copy.txt`);
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    await waitFor(() => head.hydraHead!.status !== "running");
    expect(head.hydraHead!.status).toBe("completed");
    expect(head.hydraHead!.isNonGitCheckout).toBe(false);
    expect(head.hydraHead!.targetCheckout).toBe(realpathSync(repo));
    const norm = (p: string) => p.replace(/[\\/]+$/, "").toLowerCase();
    const bound = engine
      .snapshot()
      .projects.find(
        (p) =>
          p.directory !== undefined &&
          norm(p.directory) === norm(realpathSync(repo)),
      );
    expect(bound).toBeDefined();
    expect(head.projectId).toBe(bound!.id);
    // Audit follow-up #127: the routed head's report names where it
    // worked — the repo top it was routed to.
    await waitFor(() =>
      engine
        .snapshot()
        .threads.find((t) => t.id === lead.id)!
        .messages.some((m) => m.content.includes("Hydra reports:")),
    );
    const report = engine
      .snapshot()
      .threads.find((t) => t.id === lead.id)!
      .messages.find((m) => m.content.includes("Hydra reports:"))!;
    expect(report.content).toContain(`Worked in ${realpathSync(repo)}`);
  });

  it("a routed Git head uses an isolated copy when worktrees are attached", async () => {
    const { engine, dataRoot } = rig();
    engine.attachWorktrees(hydraWorktreeDouble(dataRoot));
    engine.setSettings({ hydraIsolateHeads: true });
    const repo = join(tmp("tivano-routed-copy-"), "repo");
    const sub = join(repo, "sub");
    mkdirSync(join(repo, ".git"), { recursive: true });
    writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
    mkdirSync(sub, { recursive: true });
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, `do it [mock:hydra-path-files]${sub}|copy.txt`);
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    await waitFor(() => head.worktreeDir !== undefined);
    await waitFor(() => head.hydraHead!.status !== "running");
    expect(head.hydraHead!.status).toBe("completed");
    expect(head.hydraHead!.isNonGitCheckout).toBe(false);
    expect(head.hydraHead!.baseTree).toBe("0".repeat(40));
    expect(head.hydraHead!.landingCheckout).toBe(realpathSync(repo));
    expect(head.worktreeDir!.replace(/\\/g, "/")).toContain("/worktrees/");
  });

  it("clearing finished heads removes them from the panel and releases their copies", async () => {
    const { engine, dataRoot } = rig();
    const worktrees = hydraWorktreeDouble(dataRoot);
    worktrees.hydraCopyRemove = async (_projectId, directory) => {
      rmSync(directory, { recursive: true, force: true });
      return { kind: "removed" as const };
    };
    engine.attachWorktrees(worktrees);
    engine.setSettings({ hydraIsolateHeads: true });
    const repo = join(tmp("tivano-clear-copy-"), "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, `do it [mock:hydra-path-files]${repo}|copy.txt`);
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    await waitFor(() => head.worktreeDir !== undefined && head.hydraHead!.baseTree !== undefined);
    engine.stopHydraHead(head.id);
    await waitFor(() => head.hydraHead!.status === "stopped");
    const copy = head.worktreeDir!;
    expect(head.isInPanel).toBe(true);
    expect(existsSync(copy)).toBe(true);

    engine.clearFinishedHydraHeads(lead.id);
    expect(head.isInPanel).toBe(false);
    await waitFor(() => head.worktreeDir === undefined);
    expect(existsSync(copy)).toBe(false);
    expect(head.hydraHead!.baseTree).toBeUndefined();
    expect(head.hydraHead!.copyKept).toBe(false);
    // Frozen parity: clearing is not deletion — the finished head remains
    // in the store, where the sidebar nests it under its lead.
    expect(head.isArchived).not.toBe(true);
    expect(heads(engine, lead.id)).toHaveLength(1);
  });

  it("a routed folder whose repo top is protected is still refused", async () => {
    const { engine, dataRoot } = rig();
    // The named folder sits inside the exempt task-workspaces tree, but
    // the enclosing repo's top is the data root itself — the head's
    // checkout would land there, so the refusal must follow the root.
    const ws = join(dataRoot, "worktrees", "repo", "sub");
    mkdirSync(ws, { recursive: true });
    mkdirSync(join(dataRoot, ".git"), { recursive: true });
    writeFileSync(join(dataRoot, ".git", "HEAD"), "ref: refs/heads/main\n");
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, `do it [mock:hydra-path]${ws}`);
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    await waitFor(() => head.hydraHead!.status !== "running");
    expect(head.hydraHead!.status).toBe("failed");
    expect(head.hydraHead!.summary).toContain("system folder");
  });

  it("a repo inside the app's task-workspaces tree remains routable", async () => {
    const { engine, dataRoot } = rig();
    const repo = join(dataRoot, "task-workspaces", "owner", "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });
    writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, `do it [mock:hydra-path-files]${repo}|copy.txt`);
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    await waitFor(() => head.hydraHead!.status !== "running");
    expect(head.hydraHead!.status).toBe("completed");
    expect(head.hydraHead!.isNonGitCheckout).toBe(false);
  });

  it("Tivano edition roots under the OS app-data folder are protected when dataRoot is overridden", async () => {
    const { engine } = rig();
    const fakeAppData = tmp("tivano-appdata-");
    const target = join(fakeAppData, "Tivano Windows Dev", "state");
    mkdirSync(target, { recursive: true });
    const prev = process.env.APPDATA;
    process.env.APPDATA = fakeAppData;
    try {
      const lead = engine.createThread(null, "lead");
      engine.sendTurn(lead.id, `do it [mock:hydra-path]${target}`);
      await waitFor(() => heads(engine, lead.id).length === 1);
      const head = heads(engine, lead.id)[0]!;
      await waitFor(() => head.hydraHead!.status !== "running");
      expect(head.hydraHead!.status).toBe("failed");
      expect(head.hydraHead!.summary).toContain("system folder");
    } finally {
      if (prev === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = prev;
    }
  });

  it("a repo rooted at the home folder is refused", async () => {
    const { engine } = rig();
    // A Git repo rooted at the profile root: the head's checkout would
    // be the whole home tree, and there is no per-file narrowing on a
    // checkout — the owned-files exemption must never apply here.
    const fakeHome = tmp("tivano-home-");
    mkdirSync(join(fakeHome, ".git"), { recursive: true });
    writeFileSync(join(fakeHome, ".git", "HEAD"), "ref: refs/heads/main\n");
    const sub = join(fakeHome, "sub");
    mkdirSync(sub);
    const prevProfile = process.env.USERPROFILE;
    const prevHome = process.env.HOME;
    process.env.USERPROFILE = fakeHome;
    process.env.HOME = fakeHome;
    try {
      const lead = engine.createThread(null, "lead");
      engine.sendTurn(lead.id, `do it [mock:hydra-path-files]${sub}|copy.txt`);
      await waitFor(() => heads(engine, lead.id).length === 1);
      const head = heads(engine, lead.id)[0]!;
      await waitFor(() => head.hydraHead!.status !== "running");
      expect(head.hydraHead!.status).toBe("failed");
      expect(head.hydraHead!.summary).toContain("system folder");
      // Naming ~ itself (the repo top) refuses the same way.
      const lead2 = engine.createThread(null, "lead2");
      engine.sendTurn(lead2.id, "do it [mock:hydra-path]~");
      await waitFor(() => heads(engine, lead2.id).length === 1);
      const head2 = heads(engine, lead2.id)[0]!;
      await waitFor(() => head2.hydraHead!.status !== "running");
      expect(head2.hydraHead!.status).toBe("failed");
      expect(head2.hydraHead!.summary).toContain("system folder");
    } finally {
      if (prevProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevProfile;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
    }
  });

  it("a name that is no sidebar project and no path is still refused", async () => {
    const { engine } = rig();
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, `do it [mock:hydra-path]not-a-path`);
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    await waitFor(() => head.hydraHead!.status !== "running");
    expect(head.hydraHead!.status).toBe("failed");
    expect(head.hydraHead!.summary).toContain("no project named");
  });

  it("the head brief carries the shared-folder rule and the owned-file list", () => {
    const prompt = delegatedHeadPrompt(
      personaAt(0),
      { task: "t", prompt: "p", files: ["sub/a.txt", "b.txt"] },
      "D:\\plain",
      undefined,
      true,
    );
    expect(prompt).toContain("not a Git repository");
    expect(prompt).toContain("change files in place");
    expect(prompt).toContain("report under Unfinished");
    expect(prompt).toContain("- sub/a.txt");
    expect(prompt).toContain("- b.txt");
    expect(prompt).toContain("Change only files you own: stop before changing any other file");
    const readOnly = delegatedHeadPrompt(
      personaAt(0),
      { task: "t", prompt: "p", files: [] },
      "D:\\plain",
      undefined,
      true,
    );
    expect(readOnly).toContain("You change no files");
    const gitPrompt = delegatedHeadPrompt(
      personaAt(0),
      { task: "t", prompt: "p", files: ["a.txt"] },
      "D:\\repo",
    );
    expect(gitPrompt).not.toContain("not a Git repository");
    const copyPrompt = delegatedHeadPrompt(
      personaAt(0),
      { task: "t", prompt: "p", files: ["sub/a.txt"] },
      "D:\\copy",
      undefined,
      false,
      "D:\\home",
      "D:\\home\\repo",
    );
    expect(copyPrompt).toContain("Your copy at D:\\copy corresponds to D:\\home\\repo");
    expect(copyPrompt).toContain("resolve each listed path against D:\\home");
    expect(copyPrompt).toContain("use its path relative to D:\\home\\repo inside your copy");
  });

  it.skipIf(process.platform !== "win32")("different-case path route to an existing non-Git project preserves its grant and available status", async () => {
    const { engine, paths } = rig();
    const folder = join(tmp("tivano-case-"), "MixedCaseFolder");
    mkdirSync(folder, { recursive: true });
    const { project } = engine.openUserDirectory(folder);
    const storedDir = project.directory!;
    const flipped = storedDir.replace(/[A-Za-z]/g, (c) =>
      c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase(),
    );
    expect(flipped).not.toBe(storedDir);

    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, `do it [mock:hydra-path]${flipped}`);
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    await waitFor(() => head.hydraHead!.status !== "running");

    expect(head.hydraHead!.status).toBe("completed");
    expect(head.projectId).toBe(project.id);
    expect(head.hydraHead!.targetCheckout).toBe(storedDir);
    expect(paths.lookup(project.id)?.directory).toBe(storedDir);
    const updated = engine.snapshot().projects.find((p) => p.id === project.id)!;
    expect(updated.directoryStatus).toBe("available");
    expect(engine.threadDirectory(head.id)).toBe(storedDir);
    // No duplicate sidebar project was created.
    expect(engine.snapshot().projects.filter((p) => p.id === project.id)).toHaveLength(1);
    expect(engine.snapshot().projects).toHaveLength(2);
  });

  it.skipIf(process.platform !== "win32")("different-case subfolder route to an existing Git project preserves grant and availability", async () => {
    const { engine, paths } = rig();
    const repo = join(tmp("tivano-case-repo-"), "CaseRepo");
    const sub = join(repo, "SubDir");
    mkdirSync(join(repo, ".git"), { recursive: true });
    writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
    mkdirSync(sub, { recursive: true });
    const { project } = engine.openUserDirectory(repo);
    const storedDir = project.directory!;
    const flippedSub = sub.replace(/[A-Za-z]/g, (c) =>
      c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase(),
    );

    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, `do it [mock:hydra-path]${flippedSub}`);
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    await waitFor(() => head.hydraHead!.status !== "running");

    expect(head.hydraHead!.status).toBe("completed");
    expect(head.hydraHead!.isNonGitCheckout).toBe(false);
    expect(head.projectId).toBe(project.id);
    expect(head.hydraHead!.targetCheckout).toBe(storedDir);
    expect(paths.lookup(project.id)?.directory).toBe(storedDir);
    expect(
      engine.snapshot().projects.find((p) => p.id === project.id)?.directoryStatus,
    ).toBe("available");
    expect(engine.threadDirectory(head.id)).toBe(storedDir);
  });

  it.skipIf(process.platform !== "win32")("re-attaching a listed project whose grant was lost preserves stored directory case", async () => {
    const { engine, paths } = rig();
    const folder = join(tmp("tivano-reattach-"), "StoredCase");
    mkdirSync(folder, { recursive: true });
    const { project } = engine.openUserDirectory(folder);
    const storedDir = project.directory!;
    paths.revoke(project.id);
    expect(
      engine.snapshot().projects.find((p) => p.id === project.id)?.directoryStatus,
    ).toBe("unavailable");

    const flipped = storedDir.replace(/[A-Za-z]/g, (c) =>
      c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase(),
    );
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, `do it [mock:hydra-path]${flipped}`);
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    await waitFor(() => head.hydraHead!.status !== "running");

    expect(head.hydraHead!.status).toBe("completed");
    expect(head.projectId).toBe(project.id);
    expect(paths.lookup(project.id)?.directory).toBe(storedDir);
    expect(
      engine.snapshot().projects.find((p) => p.id === project.id)?.directoryStatus,
    ).toBe("available");
  });
});

// P2-05 (frozen owned-files contract): every new-head entry carries a
// "files" array — [] for a read-only head — and no two entries of one
// block claim the same path. A non-Git head's owned files are backed
// up before its brief, then the report diffs them against what the
// head left. Home narrows to the deepest common existing folder of
// the owned paths; owned paths never reach a protected root.
describe("P2-05 owned-files contract (frozen v2)", () => {
  // A refused delegation reaches the lead as a queued follow-up turn
  // (frozen refusal-turn), not a notice — search both the queue and
  // the messages the follow-up turn already consumed.
  const refusals = (engine: Engine, leadId: string) => {
    const t = engine.snapshot().threads.find((x) => x.id === leadId)!;
    return [
      ...(t.followUps ?? []).map((f) => f.text),
      ...t.messages.map((m) => m.content),
    ];
  };

  it("an entry with no files array is refused and no head goes out", async () => {
    const { engine } = rig();
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, "do it [mock:hydra-nofiles]");
    await waitFor(() =>
      refusals(engine, lead.id).some((n) =>
        n.includes('its entry has no "files" array'),
      ),
    );
    expect(heads(engine, lead.id)).toHaveLength(0);
  }, 20_000);

  it("two entries claiming the same path refuse the later one", async () => {
    const { engine, projectId } = rig();
    // The lead's own checkout is the ownership base when an entry names
    // no project — bind it so the claim resolves at all.
    const lead = engine.createThread(projectId, "lead");
    engine.sendTurn(lead.id, "do it [mock:hydra-overlap]");
    await waitFor(() =>
      refusals(engine, lead.id).some((n) =>
        n.includes("claims the same path"),
      ),
    );
    // The first claimant went out; the second was refused with both
    // task names listed (frozen overlap listing).
    expect(heads(engine, lead.id)).toHaveLength(1);
    const refusal = refusals(engine, lead.id).find((n) =>
      n.includes("claims the same path"),
    )!;
    expect(refusal).toContain("Hank");
    expect(refusal).toContain("Second claim");
    expect(refusal).toContain("claimed.txt");
  }, 20_000);

  it("a folder and a nested file collide across case and slash spelling", async () => {
    const { engine, projectId } = rig();
    const lead = engine.createThread(projectId, "lead");
    engine.sendTurn(lead.id, "do it [mock:hydra-overlap-dir]");
    await waitFor(() =>
      refusals(engine, lead.id).some((n) =>
        n.includes("claims the same path"),
      ),
    );
    expect(heads(engine, lead.id)).toHaveLength(1);
    const refusal = refusals(engine, lead.id).find((n) =>
      n.includes("claims the same path"),
    )!;
    expect(refusal).toContain("Hank");
    expect(refusal).toContain("Nested claim");
    expect(refusal).toContain("thing.txt");
  }, 20_000);

  it("an admitted absolute path is normalized back to checkout-relative form", async () => {
    const { engine, projectId } = rig();
    const lead = engine.createThread(projectId, "lead");
    engine.sendTurn(lead.id, "do it [mock:hydra-absolute]");
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    expect(head.hydraHead!.files).toEqual(["absolute-owned.txt"]);
    await waitFor(() => head.hydraHead!.status !== "running");
    expect(head.hydraHead!.status).toBe("completed");
  }, 20_000);

  it("a non-Git head's owned files are backed up before it starts, then diffed on report", async () => {
    const { engine, dataRoot } = rig();
    const folder = tmp("tivano-owned-");
    mkdirSync(join(folder, "sub"), { recursive: true });
    writeFileSync(join(folder, "sub", "a.txt"), "before\n");
    // The head owns the folder `sub`; the mock writes `sub/b.txt`
    // inside it — an owned-path-new file the report counts as added.
    const stub = fakeWorktreesStub();
    engine.attachWorktrees(stub as never);
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(
      lead.id,
      `do it [mock:hydra-path-files]${folder}|sub|sub/b.txt`,
    );
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    const info = head.hydraHead!;
    await waitFor(() => info.status !== "running");
    expect(info.status).toBe("completed");
    expect(info.isNonGitCheckout).toBe(true);
    // The backup copied the owned dir's contents before the brief.
    const backup = info.backupPath!;
    expect(backup).toBeDefined();
    expect(backup.startsWith(join(dataRoot, "hydra-backups"))).toBe(true);
    expect(readFileSync(join(backup, "sub", "a.txt"), "utf8")).toBe("before\n");
    const norm = (p: string) => p.replace(/[\\/]+/g, "\\").toLowerCase();
    expect((info.backedUpFiles ?? []).map(norm)).toContain(
      norm("sub\\a.txt"),
    );
    // The report carries the frozen footer and the added count, and the
    // stubbed diff ran at least once.
    await waitFor(() =>
      (info.summary ?? "").includes("worked in place in"),
    );
    expect(info.summary).toContain("worked in place in");
    expect(info.summary).toContain("the originals are at");
    expect(info.summary).toMatch(/Added: [1-9]/);
    expect(stub.diffs.length).toBeGreaterThan(0);
    // The real write landed in the owned folder, not anywhere else.
    expect(existsSync(join(folder, "sub", "b.txt"))).toBe(true);
  }, 20_000);

  it("a zh-Hans backup report keeps one localized location line", async () => {
    const { engine } = rig();
    engine.setSettings({ language: "zh-Hans" });
    const folder = tmp("tivano-owned-zh-");
    mkdirSync(join(folder, "sub"), { recursive: true });
    writeFileSync(join(folder, "sub", "a.txt"), "before\n");
    engine.attachWorktrees(fakeWorktreesStub() as never);
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(
      lead.id,
      `do it [mock:hydra-path-files]${folder}|sub|sub/b.txt`,
    );
    await waitFor(() => heads(engine, lead.id).length === 1);
    const info = heads(engine, lead.id)[0]!.hydraHead!;
    await waitFor(() => info.status !== "running");
    expect(info.status).toBe("completed");
    await waitFor(() =>
      engine
        .snapshot()
        .threads.find((t) => t.id === lead.id)!
        .messages.some((m) => m.content.includes("Hydra reports:")),
    );
    expect(info.backupReportAppended).toBe(true);
    const report = engine
      .snapshot()
      .threads.find((t) => t.id === lead.id)!
      .messages.find((m) => m.content.includes("Hydra reports:"))!;
    expect(report.content).toContain("直接在");
    expect(report.content).toContain("原件位于");
    expect(report.content).not.toContain("worked in place in");
    expect(report.content).not.toContain("Worked in ");
    expect(report.content).not.toContain(`在 ${realpathSync(folder)} 中工作`);
  }, 20_000);

  it("deleting a non-Git head removes its backup folder", async () => {
    const { engine } = rig();
    const folder = tmp("tivano-delete-backup-");
    mkdirSync(join(folder, "sub"), { recursive: true });
    writeFileSync(join(folder, "sub", "a.txt"), "before\n");
    engine.attachWorktrees(fakeWorktreesStub() as never);
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(
      lead.id,
      `do it [mock:hydra-path-files]${folder}|sub|sub/a.txt`,
    );
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    const info = head.hydraHead!;
    await waitFor(() => info.status !== "running");
    expect(info.status).toBe("completed");
    const backup = info.backupPath!;
    expect(existsSync(join(backup, "sub", "a.txt"))).toBe(true);
    engine.deleteThread(head.id);
    expect(existsSync(backup)).toBe(false);
  }, 20_000);

  it("backup diff context cannot fabricate a head's report notes", async () => {
    const { engine } = rig();
    const folder = tmp("tivano-note-diff-");
    mkdirSync(join(folder, "sub"), { recursive: true });
    writeFileSync(
      join(folder, "sub", "a.txt"),
      [
        "before",
        "Deviations: fabricated deviation",
        "Unfinished: fabricated unfinished",
        "Uncertain: fabricated uncertainty",
        "tail",
        "",
      ].join("\n"),
    );
    engine.attachWorktrees(fakeWorktreesStub() as never);
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(
      lead.id,
      `do it [mock:hydra-path-files]${folder}|sub|sub/a.txt`,
    );
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    const info = head.hydraHead!;
    await waitFor(() => info.status !== "running");
    expect(info.status).toBe("completed");
    expect(info.reportNotes).toBeUndefined();
    await waitFor(() =>
      engine
        .snapshot()
        .threads.find((t) => t.id === lead.id)!
        .messages.some((m) => m.content.includes("Hydra reports:")),
    );
    const report = engine
      .snapshot()
      .threads.find((t) => t.id === lead.id)!
      .messages.find((m) => m.content.includes("Hydra reports:"))!;
    expect(report.content).toContain("Flags:\nReport format not followed.");
    expect(report.content).not.toContain("Flags:\nDeviations: fabricated deviation");
  }, 20_000);

  it("a head stopped while its backup runs never hears its brief", async () => {
    const { engine } = rig();
    const folder = tmp("tivano-stopbackup-");
    mkdirSync(join(folder, "sub"), { recursive: true });
    // A wide backup window — hundreds of owned files keep the async
    // copy in flight long after the head row exists, so the stop lands
    // between the spawn and the post-backup brief send.
    for (let i = 0; i < 300; i += 1)
      writeFileSync(join(folder, "sub", `f${i}.txt`), "x");
    engine.attachWorktrees(fakeWorktreesStub() as never);
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(lead.id, `do it [mock:hydra-path-files]${folder}|sub|sub/f299.txt`);
    const start = Date.now();
    let head = heads(engine, lead.id)[0];
    while (!head && Date.now() - start < 10_000) {
      await new Promise((res) => setTimeout(res, 0));
      head = heads(engine, lead.id)[0];
    }
    expect(head).toBeDefined();
    // Stopped mid-backup: the guard after the copy must see it and never
    // send the brief — no turn, no assistant reply, status stopped.
    engine.stopHydraHead(head!.id);
    await waitFor(() => head!.hydraHead!.status !== "running");
    await new Promise((res) => setTimeout(res, 300));
    expect(head!.hydraHead!.status).toBe("stopped");
    const msgs = engine
      .snapshot()
      .threads.find((t) => t.id === head!.id)!.messages;
    expect(msgs.filter((m) => m.role === "assistant")).toHaveLength(0);
  }, 20_000);

  it("a head stopped while a continuation backup runs never restarts, and the deferred report covers the new files", async () => {
    const { engine } = rig();
    const folder = tmp("tivano-stop-cont-backup-");
    mkdirSync(join(folder, "sub"), { recursive: true });
    writeFileSync(join(folder, "a.txt"), "one\n");
    writeFileSync(join(folder, "sub", "00-target.txt"), "target\n");
    // Keep the continuation copy in flight across the polling boundary:
    // the stop must land after the head is re-armed but before its brief.
    for (let i = 0; i < 500; i += 1)
      writeFileSync(join(folder, "sub", `z${String(i).padStart(3, "0")}.txt`), "x");
    const stub = fakeWorktreesStub();
    engine.attachWorktrees(stub as never);
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(
      lead.id,
      `do it [mock:hydra-path-files]${folder}|a.txt [mock:hydra-continue-files]sub`,
    );
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    const info = head.hydraHead!;
    await waitFor(() => info.status !== "running");
    expect(info.status).toBe("completed");
    const assistantCount = () =>
      engine
        .snapshot()
        .threads.find((t) => t.id === head.id)!
        .messages.filter((m) => m.role === "assistant").length;
    expect(assistantCount()).toBe(1);
    // The report-turn continue re-arms Hank and starts copying the newly
    // owned directory before the rework brief can be sent.
    await waitFor(() => info.status === "running", 15_000);
    engine.stopHydraHead(head.id);
    expect(info.status).toBe("stopped");
    await waitFor(
      () => (info.summary ?? "").includes("worked in place in"),
      15_000,
    );
    // No old brief restarted the stopped head. The report still waited
    // for the interrupted backup bookkeeping, so even the newly listed
    // directory's first file is diffed rather than silently absent.
    expect(assistantCount()).toBe(1);
    const norm = (p: string) => p.replace(/[\\/]+/g, "\\").toLowerCase();
    expect(
      stub.diffs.some(([before]) =>
        norm(before).endsWith(norm("sub\\00-target.txt")),
      ),
    ).toBe(true);
    expect(info.backupOwnedPaths).toContain("sub");
  }, 20_000);

  it("an unrouted in-place head's report also carries the diff and backup path", async () => {
    // The mainline case the audit flagged: heads spawned into the
    // lead's own project (a plain folder) — backed up, but without
    // targetCheckout their report carried no diff or location.
    const { engine, projectId } = rig();
    const leadDir = engine
      .snapshot()
      .projects.find((p) => p.id === projectId)!.directory!;
    writeFileSync(join(leadDir, "hydra-alpha.txt"), "before\n");
    writeFileSync(join(leadDir, "hydra-beta.txt"), "before\n");
    const stub = fakeWorktreesStub();
    engine.attachWorktrees(stub as never);
    const lead = engine.createThread(projectId, "lead");
    engine.sendTurn(lead.id, "do it [mock:hydra-touch]");
    await waitFor(() => heads(engine, lead.id).length === 2);
    const info = heads(engine, lead.id)[0]!.hydraHead!;
    await waitFor(() => info.status !== "running");
    expect(info.isNonGitCheckout).toBe(true);
    expect(info.backupPath).toBeDefined();
    // Frozen records targetCheckout for every head before the backup —
    // the report's diff, counts and footer land for unrouted heads too.
    await waitFor(() =>
      (info.summary ?? "").includes("worked in place in"),
    );
    expect(info.summary).toContain("the originals are at");
    expect(info.summary).toMatch(/Added: \d+; removed: \d+/);
    expect(stub.diffs.length).toBeGreaterThan(0);
  }, 20_000);

  it("a steer during a deferred backup diff invalidates the stale report and clears old notes", async () => {
    const { engine } = rig();
    const folder = tmp("tivano-steer-backup-race-");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "a.txt"), "one\n");
    const stub = fakeWorktreesStub();
    let diffCalls = 0;
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    stub.hydraBackupDiff = async (project, before, after) => {
      diffCalls += 1;
      stub.diffProjects.push(project);
      stub.diffs.push([before, after]);
      if (diffCalls === 2) {
        await secondGate;
        return {
          kind: "ok" as const,
          output: "STALE-BACKUP-DIFF-2",
          hitCap: false,
        };
      }
      return {
        kind: "ok" as const,
        output: `BACKUP-DIFF-${diffCalls}`,
        hitCap: false,
      };
    };
    engine.attachWorktrees(stub as never);
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(
      lead.id,
      `do it [mock:hydra-path-files]${folder}|a.txt [mock:report-unfinished b.txt]`,
    );
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    const info = head.hydraHead!;
    await waitFor(() => info.status !== "running");
    expect(info.status).toBe("completed");
    await waitFor(() => (info.reportNotes?.unfinished ?? "").includes("b.txt"));
    expect(info.reportNotes?.unfinished).toContain("b.txt");

    // A user steer re-arms the same head as a fresh report generation: the
    // parsed Unfinished flag from the report it leaves behind cannot follow it.
    engine.sendTurn(head.id, "take over the first rework");
    expect(info.status).toBe("running");
    expect(info.reportNotes).toBeUndefined();
    await waitFor(() => info.status !== "running");
    expect(info.status).toBe("completed");
    await waitFor(() => diffCalls === 2);
    expect(info.landingPending).toBe(true);

    // Steer again while that second report's diff is still awaiting. The
    // fresh run owns the head now; the blocked diff may finish only as inert work.
    engine.sendTurn(head.id, "take over the second rework");
    expect(info.status).toBe("running");
    expect(info.reportNotes).toBeUndefined();
    expect(info.landingPending).toBeUndefined();
    await waitFor(() => info.status !== "running");
    expect(info.status).toBe("completed");
    await waitFor(() => diffCalls >= 3);
    await waitFor(() => (info.summary ?? "").includes("BACKUP-DIFF-3"));

    releaseSecond();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(info.summary ?? "").toContain("BACKUP-DIFF-3");
    expect(info.summary ?? "").not.toContain("STALE-BACKUP-DIFF-2");
    expect((info.summary ?? "").match(/worked in place in/g) ?? []).toHaveLength(1);
    expect(info.reportNotes).toBeUndefined();
    expect(info.backupReportAppended).toBe(true);
    expect(info.landingPending).toBeUndefined();
  }, 20_000);

  it("a continuation keeps the same backup folder and re-arms the same head", async () => {
    const { engine } = rig();
    const folder = tmp("tivano-owned-cont-");
    mkdirSync(join(folder, "sub"), { recursive: true });
    writeFileSync(join(folder, "sub", "a.txt"), "one\n");
    engine.attachWorktrees(fakeWorktreesStub() as never);
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(
      lead.id,
      `do it [mock:hydra-path-files]${folder}|sub|sub/a.txt [mock:hydra-continue]`,
    );
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    const info = head.hydraHead!;
    await waitFor(() => info.status !== "running");
    const backup1 = info.backupPath!;
    expect(backup1).toBeDefined();
    // The lead's reply to the batch report emits {"continue":"Hank"}
    // — same request, so the SAME head is re-armed and runs again.
    await waitFor(() => info.status === "running", 15_000);
    await waitFor(() => info.status !== "running", 15_000);
    // The backup folder survives a continuation in place.
    expect(info.backupPath).toBe(backup1);
  }, 20_000);

  it("a continue carrying files admits against the head's base on a checkout-less lead", async () => {
    const { engine } = rig();
    const folder = tmp("tivano-cont-files-");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "a.txt"), "one\n");
    writeFileSync(join(folder, "b.txt"), "two\n");
    engine.attachWorktrees(fakeWorktreesStub() as never);
    // No projectId — the lead has NO checkout. The continue's files
    // must admit against Hank's targetCheckout, not the lead's.
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(
      lead.id,
      `do it [mock:hydra-path-files]${folder}|a.txt [mock:hydra-continue-files]b.txt`,
    );
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    const info = head.hydraHead!;
    await waitFor(() => info.status !== "running");
    // The report-turn continue carries files:["b.txt"]. A lead-checkout
    // admission would refuse every file as unresolvable; the head-base
    // admission re-arms Hank and backs the new file up.
    await waitFor(() => info.status === "running", 15_000);
    await waitFor(() => info.status !== "running", 15_000);
    expect(info.status).toBe("completed");
    expect(info.files).toEqual(["b.txt"]);
    expect(info.backupOwnedPaths).toContain("b.txt");
  }, 20_000);

  it("a head asking for an unlisted file is sent back with that file backed up first", async () => {
    const { engine } = rig();
    const folder = tmp("tivano-ask-file-");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "a.txt"), "one\n");
    writeFileSync(join(folder, "b.txt"), "two\n");
    engine.attachWorktrees(fakeWorktreesStub() as never);
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(
      lead.id,
      `do it [mock:hydra-path-files]${folder}|a.txt [mock:report-unfinished b.txt] [mock:hydra-continue-files]b.txt`,
    );
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    const info = head.hydraHead!;
    await waitFor(() => info.status !== "running");
    expect(info.status).toBe("completed");
    // The head's own report lines, parsed before the backup diff joins the
    // summary, are what tell the lead which unlisted file it needs. The
    // deferred backup report fills them before the lead can answer.
    await waitFor(() => (info.reportNotes?.unfinished ?? "").includes("b.txt"));
    expect(info.reportNotes?.unfinished).toContain("b.txt");
    const backup = info.backupPath!;
    expect(existsSync(join(backup, "b.txt"))).toBe(false);
    // The lead's continuation names b.txt; Hank re-arms only after the
    // original b.txt has joined the same backup folder.
    await waitFor(() => info.status === "running", 15_000);
    await waitFor(() => info.status !== "running", 15_000);
    expect(info.status).toBe("completed");
    expect(info.files).toEqual(["b.txt"]);
    expect(info.backupOwnedPaths).toEqual(expect.arrayContaining(["a.txt", "b.txt"]));
    expect(readFileSync(join(backup, "b.txt"), "utf8")).toBe("two\n");
    expect(readFileSync(join(folder, "b.txt"), "utf8")).toContain("mock touch");
  }, 20_000);

  it("a home-routed head narrows to the deepest common folder of its files", async () => {
    const { engine } = rig();
    let homeLeaf: string;
    try {
      homeLeaf = mkdtempSync(join(homedir(), "tivano-nongit-home-"));
    } catch {
      return; // Cannot stage under this host's home — nothing to prove.
    }
    roots.push(homeLeaf);
    const sub = join(homeLeaf, "deep", "deeper");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, "f.txt"), "x\n");
    const rel = (p: string) =>
      p.slice(homedir().length).replace(/^[\\/]+/, "").replace(/\\/g, "/");
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(
      lead.id,
      `do it [mock:hydra-path-files]${homedir()}|${rel(join(homeLeaf, "deep", "deeper", "f.txt"))}`,
    );
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    const info = head.hydraHead!;
    await waitFor(() => info.status !== "running");
    expect(info.status).toBe("completed");
    // filesBase keeps home; the actual checkout narrowed to the file's
    // own folder (the deepest common EXISTING directory of the list).
    const home = realpathSync(homedir());
    expect(realpathSync(info.filesBase!)).toBe(home);
    expect(realpathSync(info.targetCheckout!)).toBe(realpathSync(sub));
    // The brief names the non-Git rule for a shared in-place folder.
    const brief = head.messages.find(
      (m) => m.role === "user" && m.content.includes("not a Git repository"),
    );
    expect(brief).toBeDefined();
  }, 20_000);

  it("an exact-home head without a project binding runs in home and diffs without a project grant", async () => {
    const seen: TurnContext[] = [];
    const { engine, projectId } = rig(1, nonMockFixtureProvider(1, seen));
    // A direct child of home keeps the route exactly at home (no deepest
    // owned subfolder to narrow into), so routeHydraHead deliberately
    // creates no sidebar project or registered grant for it.
    const fileName = `tivano-nongit-direct-${process.pid}-${Date.now()}.txt`;
    const filePath = join(homedir(), fileName);
    try {
      writeFileSync(filePath, "before\n", { flag: "wx" });
    } catch {
      return; // Cannot stage under this host's home — nothing to prove.
    }
    roots.push(filePath);
    const stub = fakeWorktreesStub();
    engine.attachWorktrees(stub as never);
    const lead = engine.createThread(projectId, "lead");
    engine.sendTurn(
      lead.id,
      `do it [mock:hydra-path-files]${homedir()}|${fileName}`,
    );
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    const info = head.hydraHead!;
    await waitFor(() => info.status !== "running");
    expect(info.status).toBe("completed");
    expect(realpathSync(info.targetCheckout!)).toBe(realpathSync(homedir()));
    expect(info.homeCheckout).toBe(true);
    expect(head.projectId).toBeNull();
    const ctx = seen.find((c) => c.threadId === head.id);
    expect(ctx).toBeDefined();
    expect(realpathSync(ctx!.workspace!.directory)).toBe(realpathSync(homedir()));
    // The report diff is cwd-less: even with no project id at all, the
    // backup pair reaches the diff runner instead of failing the grant gate.
    await waitFor(() => (info.summary ?? "").includes("worked in place in"));
    expect(stub.diffProjects.length).toBeGreaterThan(0);
    expect(stub.diffProjects.every((p) => p === undefined)).toBe(true);
    expect(stub.diffs.length).toBeGreaterThan(0);
    expect(readFileSync(filePath, "utf8")).toContain("mock touch");
  }, 20_000);

  it("an owned path outside the home folder is refused", async () => {
    const { engine } = rig();
    const lead = engine.createThread(null, "lead");
    engine.sendTurn(
      lead.id,
      `do it [mock:hydra-path-files]${homedir()}|../outside-home.txt`,
    );
    await waitFor(() =>
      refusals(engine, lead.id).some((n) =>
        n.includes("outside their target checkout"),
      ),
    );
    expect(heads(engine, lead.id)).toHaveLength(0);
    expect(
      refusals(engine, lead.id).find((n) =>
        n.includes("outside their target checkout"),
      ),
    ).toContain("../outside-home.txt");
  }, 20_000);

  it("an owned path inside a protected folder is refused", async () => {
    const { engine } = rig();
    const lead = engine.createThread(null, "lead");
    // .tivano under home is a protected root — an owned path inside it
    // refuses the head before anything is routed or copied.
    engine.sendTurn(
      lead.id,
      `do it [mock:hydra-path-files]${homedir()}|.tivano/seed.txt`,
    );
    await waitFor(() => heads(engine, lead.id).length === 1);
    const head = heads(engine, lead.id)[0]!;
    const info = head.hydraHead!;
    await waitFor(() => info.status !== "running");
    expect(info.status).toBe("failed");
    expect(info.summary).toContain("system folder");
  }, 20_000);

  it("a continue entry for an earlier-request head converts to a fresh owned head", async () => {
    const { engine } = rig();
    const folder = tmp("tivano-earlier-");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "a.txt"), "one\n");
    engine.attachWorktrees(fakeWorktreesStub() as never);
    const lead = engine.createThread(null, "lead");
    // Turn 1: Hank owns a.txt in the non-Git folder (files recorded).
    engine.sendTurn(
      lead.id,
      `do it [mock:hydra-path-files]${folder}|a.txt`,
    );
    await waitFor(() => heads(engine, lead.id).length === 1);
    const hank = heads(engine, lead.id)[0]!;
    await waitFor(() => hank.hydraHead!.status !== "running");
    expect(hank.hydraHead!.name).toBe("Hank");
    // Turn 2 (new request generation): a fresh plain head goes out —
    // when ITS report lands, the latched continue of "Hank" must take
    // the earlier-request conversion: a NEW head with the recorded
    // files, not a re-arm of the earlier request's Hank. The lead must
    // be fully idle first: the batch report rides a follow-up turn of
    // its own, so wait for that turn to consume it and drain.
    const other = tmp("tivano-other-");
    mkdirSync(other, { recursive: true });
    await waitFor(() => {
      const t = engine.snapshot().threads.find((x) => x.id === lead.id)!;
      return (
        t.messages.some((m) => m.content.includes("Hydra reports:")) &&
        t.turn?.status !== "running" &&
        (t.followUps ?? []).length === 0
      );
    }, 15_000);
    engine.sendTurn(
      lead.id,
      `again [mock:hydra-continue] [mock:hydra-path]${other}`,
    );
    await waitFor(() => heads(engine, lead.id).length >= 3, 15_000);
    const all = heads(engine, lead.id);
    const fresh = all[2]!.hydraHead!;
    await waitFor(() => fresh.status !== "running", 15_000);
    expect(fresh.name).not.toBe("Hank");
    expect(fresh.status).toBe("completed");
    expect(fresh.files).toEqual(["a.txt"]);
    // The fresh head works in the earlier head's checkout and hears
    // the frozen earlier-head brief.
    expect(realpathSync(fresh.targetCheckout!)).toBe(realpathSync(folder));
    const brief = all[2]!.messages.find(
      (m) =>
        m.role === "user" &&
        m.content.includes("worked on this part in an earlier request"),
    );
    expect(brief).toBeDefined();
    expect(brief!.content).toContain("Hank");
  }, 20_000);
});

// P2-05 unit surface — the port of AppModel+HydraBackup.swift: path
// canonicalization, the owned-path safety check, the deepest common
// owned directory, the pre-brief copy and the bounded report.
describe("P2-05 hydraBackup module (frozen AppModel+HydraBackup)", () => {
  it("hydraCanonical strips NT namespace prefixes and realpaths the existing prefix", () => {
    const base = tmp("tivano-canon-");
    const leaf = join(base, "missing", "leaf");
    const canon = hydraCanonical(leaf);
    expect(canon).toBe(join(realpathSync(base), "missing", "leaf"));
    if (process.platform === "win32") {
      expect(hydraCanonical(`\\\\?\\${base}`)).toBe(realpathSync(base));
      expect(hydraCanonical(`\\\\.\\${base}`)).toBe(realpathSync(base));
      expect(hydraCanonical("\\\\?\\UNC\\server\\share\\x")).toBe(
        "\\\\server\\share\\x",
      );
    }
  });

  it("hydraOwnedPathIsSafe refuses absolute and escaping paths", () => {
    const base = tmp("tivano-safe-");
    expect(hydraOwnedPathIsSafe("a.txt", base)).toBe(true);
    expect(hydraOwnedPathIsSafe("sub/dir/b.txt", base)).toBe(true);
    expect(hydraOwnedPathIsSafe(".", base)).toBe(true);
    expect(hydraOwnedPathIsSafe("..", base)).toBe(false);
    expect(hydraOwnedPathIsSafe("../sib.txt", base)).toBe(false);
    expect(hydraOwnedPathIsSafe(join(base, "abs.txt"), base)).toBe(false);
    if (process.platform === "win32") {
      expect(hydraOwnedPathIsSafe("C:\\abs.txt", base)).toBe(false);
      // A link that resolves outside the base is unsafe even though
      // its lexical path stays inside.
      const link = join(base, "link");
      const outside = tmp("tivano-outside-");
      try {
        symlinkSync(outside, link, "junction");
      } catch {
        /* host cannot make junctions — nothing to prove here */
      }
      if (existsSync(link)) expect(hydraOwnedPathIsSafe("link", base)).toBe(false);
    }
  });

  it("hydraOwnedDirectory folds to the deepest common existing folder", () => {
    const base = tmp("tivano-own-");
    mkdirSync(join(base, "a", "b"), { recursive: true });
    writeFileSync(join(base, "a", "b", "f.txt"), "x");
    mkdirSync(join(base, "a", "c"), { recursive: true });
    // Existing leaf dirs: common = their shared parent.
    expect(hydraOwnedDirectory(["a/b", "a/c"], base)).toBe(
      hydraCanonical(join(base, "a")),
    );
    // A missing leaf climbs to the deepest EXISTING ancestor (a/b), and
    // the file path itself never counts as a directory.
    expect(hydraOwnedDirectory(["a/b/f.txt", "a/c/gone.txt"], base)).toBe(
      hydraCanonical(join(base, "a")),
    );
    expect(hydraOwnedDirectory(["a/b"], base)).toBe(
      hydraCanonical(join(base, "a", "b")),
    );
    expect(hydraOwnedDirectory([], base)).toBeUndefined();
  });

  it("hydraOwnershipPath resolves lexically and refuses outsiders", () => {
    const base = tmp("tivano-ownpath-");
    const ok = hydraOwnershipPath("a/b.txt", base);
    expect(ok).toBe(hydraOwnershipPath("a\\b.txt", base));
    expect(hydraOwnershipPath(".", base)).toBeDefined();
    expect(hydraOwnershipPath("", base)).toBeUndefined();
    expect(hydraOwnershipPath("../sib", base)).toBeUndefined();
    // An absolute file under the checkout claims lexically; one
    // outside refuses — v2OwnershipPath never realpaths.
    expect(hydraOwnershipPath(join(base, "in.txt"), base)).toBeDefined();
    expect(hydraOwnershipPath("\\\\outside\\other", base)).toBeUndefined();
  });

  it("copyHydraOwnedFiles copies files, recurses dirs, marks missing new, skips the unsafe", async () => {
    const base = tmp("tivano-copy-");
    mkdirSync(join(base, "dir"), { recursive: true });
    writeFileSync(join(base, "dir", "one.txt"), "1\n");
    writeFileSync(join(base, "top.txt"), "t\n");
    const folder = join(tmp("tivano-backup-"), "head");
    const r = await copyHydraOwnedFiles(
      ["dir", "top.txt", "missing.txt", "../escape.txt"],
      base,
      folder,
    );
    const norm = (p: string) => p.replace(/[\\/]+/g, "\\").toLowerCase();
    expect(r.copied.map(norm)).toEqual(
      expect.arrayContaining([norm("dir\\one.txt"), norm("top.txt")]),
    );
    expect(r.added.map(norm)).toEqual([norm("missing.txt")]);
    expect(r.skipped.map(norm)).toEqual([norm("..\\escape.txt")]);
    expect(readFileSync(join(folder, "dir", "one.txt"), "utf8")).toBe("1\n");
    expect(readFileSync(join(folder, "top.txt"), "utf8")).toBe("t\n");
    // The backup root itself can never be swallowed by an owned folder.
    const inner = await copyHydraOwnedFiles(
      [".."],
      join(folder, "x"),
      join(folder, "x", "y"),
    );
    expect(inner.copied).toHaveLength(0);
  });

  it("hydraBackupReport diffs owned files: changed, added, removed, skipped, footer", async () => {
    const base = tmp("tivano-report-");
    const backup = join(tmp("tivano-rback-"), "h");
    mkdirSync(join(backup, "sub"), { recursive: true });
    // Before-state in the backup; after-state in the live base.
    writeFileSync(join(backup, "same.txt"), "a\n");
    writeFileSync(join(base, "same.txt"), "a\n");
    writeFileSync(join(backup, "changed.txt"), "old\n");
    writeFileSync(join(base, "changed.txt"), "new\n");
    writeFileSync(join(backup, "gone.txt"), "was here\n");
    mkdirSync(join(base, "sub"), { recursive: true });
    writeFileSync(join(base, "sub", "fresh.txt"), "added\n");
    const empty = join(tmp("tivano-empty-"), "e");
    writeFileSync(empty, "");
    const diffs: [string, string][] = [];
    const report = await hydraBackupReport(
      {
        backupPath: backup,
        targetCheckout: base,
        backupOwnedPaths: ["same.txt", "changed.txt", "gone.txt", "sub"],
        backedUpFiles: ["same.txt", "changed.txt", "gone.txt"],
        newFiles: ["sub"],
        notBackedUpFiles: ["big.bin"],
        personaName: "Ada",
      },
      async (before, after) => {
        diffs.push([before, after]);
        return {
          output: `diff ${before} -> ${after}`,
          hitCap: false,
        };
      },
      empty,
    );
    expect(report).toBeDefined();
    expect(report).toContain("Added: 1; removed: 1.");
    expect(report).toContain("Ada worked in place in");
    expect(report).toContain(`the originals are at ${backup}`);
    expect(report).toContain("Not backed up (size, unsupported path or copy failure): big.bin");
    // changed, gone and the new sub/fresh.txt each got a diff run —
    // the same file emits no output but still ran.
    expect(diffs).toHaveLength(4);
    expect(diffs.some(([b]) => b === empty)).toBe(true); // added file's null side
    // A failed diff lands as a line, not a lost file.
    const failed = await hydraBackupReport(
      {
        backupPath: backup,
        targetCheckout: base,
        backupOwnedPaths: ["changed.txt"],
        backedUpFiles: ["changed.txt"],
        personaName: "Bo",
      },
      async () => ({ failed: "Git is unavailable" }),
      empty,
    );
    expect(failed).toContain("Could not diff changed.txt: Git is unavailable");
    expect(failed).toContain("Added: 0; removed: 0.");
    // Truncation: output past the report cap marks the report.
    const huge = "x".repeat(25_000);
    const trunc = await hydraBackupReport(
      {
        backupPath: backup,
        targetCheckout: base,
        backupOwnedPaths: ["changed.txt"],
        backedUpFiles: ["changed.txt"],
        personaName: "Kai",
      },
      async () => ({ output: huge }),
      empty,
    );
    expect(trunc).toContain("[Diff truncated at 20,000 characters.]");
    expect(trunc!.length).toBeLessThan(30_000);
  });

  it("hydraFileListing renders its overflow suffix in the active language", () => {
    const files = Array.from({ length: 8 }, (_, i) => `file-${i}.txt`);
    const rendered = hydraFileListing(files, 3, 4000, (key, vars) =>
      translateHydraBackupMessage("zh-Hans", key, vars),
    );
    expect(rendered).toContain("以及另外 5 个");
    expect(rendered).not.toContain("and 5 more");
    expect(
      translateHydraBackupMessage(
        "zh-Hans",
        "Diff budget reached before %lld more file(s): %@",
        ["5", rendered],
      ),
    ).toContain("差异预算在还有 5 个文件未比较时用完");
  });

  it("hydraBackupReport renders its catalog strings in the active language", async () => {
    const base = tmp("tivano-report-lang-");
    const backup = join(tmp("tivano-report-lang-back-"), "h");
    mkdirSync(backup, { recursive: true });
    const empty = join(tmp("tivano-report-lang-empty-"), "e");
    writeFileSync(empty, "");
    const report = await hydraBackupReport(
      {
        backupPath: backup,
        targetCheckout: base,
        backupOwnedPaths: [],
        backedUpFiles: [],
        personaName: "Ada",
      },
      async () => ({ output: "" }),
      empty,
      (key, vars) => translateHydraBackupMessage("zh-Hans", key, vars),
    );
    expect(report).toContain("已备份文件和新列出的文件都没有变化。");
    expect(report).toContain("新增：0；删除：0。");
    expect(report).toContain("直接在");
    expect(report).toContain("原件位于");
    expect(report).not.toContain("worked in place in");
    for (const lang of ["zh-Hant", "ja", "ko", "fr"] as const) {
      for (const key of hydraBackupMessageKeys()) {
        const localized = hydraBackupMessageFor(lang, key);
        expect(localized, `${lang} missing ${key}`).toBeTruthy();
        expect(localized, `${lang} untranslated ${key}`).not.toBe(key);
      }
    }
  });
});

/** A worktrees stub whose only live method is `hydraBackupDiff` — the
 *  non-Git report path's diff; everything else fails unavailable like
 *  the other suites' stubs. */
function fakeWorktreesStub() {
  const fail = { kind: "unavailable" as const, reason: "stub" };
  const diffs: [string, string][] = [];
  const diffProjects: (string | undefined)[] = [];
  return {
    diffs,
    diffProjects,
    autoWorktreeEligibility: async () => "nonGit" as const,
    worktreeCheck: async (_p: string, name: string) => ({ kind: "ok" as const, name }),
    worktreeAdd: async () => fail,
    worktreeRemove: async () => fail,
    branches: async () => fail,
    switchBranch: async () => fail,
    createBranch: async () => fail,
    renameBranch: async () => fail,
    hydraCapture: async () => fail,
    hydraCopyAdd: async () => fail,
    hydraEndTree: async () => fail,
    hydraLand: async () => fail,
    hydraCopyPatch: async () => ({ kind: "ok" as const, endTree: "0".repeat(40) }),
    hydraCopyRemove: async () => fail,
    hydraReviewDiff: async () => fail,
    hydraBackupDiff: async (_p: string | undefined, before: string, after: string) => {
      diffProjects.push(_p);
      diffs.push([before, after]);
      const left = existsSync(before) ? readFileSync(before, "utf8") : "";
      const right = existsSync(after) ? readFileSync(after, "utf8") : "";
      return {
        kind: "ok" as const,
        output: left === right ? "" : `stub diff ${before} -> ${after}\n-${left}+${right}`,
        hitCap: false,
      };
    },
  };
}
