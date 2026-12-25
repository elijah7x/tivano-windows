// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-03.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-42 synthetic coverage: fixed forge argv, credential-free child env,
// duplicate-request recovery, spawn-failure honesty/fallback, and the pure
// Toolbox action gates. No real forge, credential, or network is touched.

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "../src/main/engine";
import {
  boundedForgePath,
  existingRequestUrl,
  firstHttpsUrl,
  forgeUserChildEnv,
  pullRequestCreateCommand,
  resolveForgeExecutable,
  utf8ByteLength,
} from "../src/main/forgeRequest";
import type { GitRunResult, GitRunner } from "../src/main/gitExec";
import { GitService } from "../src/main/gitService";
import { MockProvider } from "../src/main/mockProvider";
import { ProjectRuntimePaths } from "../src/main/projectRuntimePaths";
import { Store } from "../src/main/store";
import { toolboxGitGate, toolboxGitStateKey } from "../src/renderer/components/ToolboxGit";
import type { GitSnapshot } from "../src/shared/types";

const dirs: string[] = [];
const stores: Store[] = [];
const services: GitService[] = [];
const engines: Engine[] = [];

afterEach(async () => {
  for (const s of services.splice(0)) await s.dispose();
  for (const e of engines.splice(0)) e.shutdown();
  for (const st of stores.splice(0)) st.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function gitResult(over: Partial<GitRunResult>): GitRunResult {
  return {
    code: 0,
    signal: null,
    stdout: "",
    stderr: "",
    timedOut: false,
    overflowed: false,
    cancelled: false,
    ...over,
  };
}

type RunHandler = (args: readonly string[], opts: { cwd?: string | undefined; env: Record<string, string> }) => GitRunResult;

function fakeRunner(
  handler: RunHandler,
  calls: { args: readonly string[]; cwd: string | undefined; env: Record<string, string> }[],
): GitRunner {
  return {
    run: (args, opts) => {
      calls.push({ args: [...args], cwd: opts.cwd, env: opts.env });
      return { done: Promise.resolve(handler(args, opts)), cancel: () => {}, pid: 1234 };
    },
    active: () => new Set(),
  };
}

function rig(opts: {
  remoteUrl?: string;
  forge: (bin: string, args: readonly string[]) => GitRunResult;
  platform?: NodeJS.Platform;
  upstream?: boolean;
  upstreamRemote?: string;
  ahead?: string;
}) {
  const dataRoot = tmp("p142-data-");
  const repo = tmp("p142-repo-");
  const binDir = tmp("p142-bin-");
  for (const name of ["gh.exe", "glab.exe", "tea.exe"]) writeFileSync(join(binDir, name), "fixture");
  const store = new Store(dataRoot);
  store.open();
  stores.push(store);
  const paths = new ProjectRuntimePaths([], join(dataRoot, "grants.json"), dataRoot);
  const engine = new Engine(store, new MockProvider({ tickMs: 1 }), dataRoot, "0.0.0-test", paths);
  engines.push(engine);
  const { project } = engine.openUserDirectory(repo);
  const gitCalls: { args: readonly string[]; cwd: string | undefined; env: Record<string, string> }[] = [];
  const forgeCalls: { bin: string; args: readonly string[]; cwd: string | undefined; env: Record<string, string> }[] = [];
  const gitRunner = fakeRunner((args) => {
    if (args.join(" ") === "rev-parse --abbrev-ref HEAD") return gitResult({ stdout: "feature\n" });
    if (args.join(" ") === "config --get branch.feature.remote")
      return opts.upstream === false
        ? gitResult({ code: 1, stderr: "" })
        : gitResult({ stdout: `${opts.upstreamRemote ?? "origin"}\n` });
    if (args.join(" ") === "rev-parse --verify --quiet @{upstream}")
      return opts.upstream === false
        ? gitResult({ code: 128, stderr: "fatal: no upstream configured" })
        : gitResult({ stdout: `${"1".repeat(40)}\n` });
    if (args.join(" ") === "rev-list --count @{upstream}..HEAD")
      return gitResult({ stdout: `${opts.ahead ?? "0"}\n` });
    if (args.join(" ") === "remote get-url origin")
      return opts.remoteUrl
        ? gitResult({ stdout: opts.remoteUrl + "\n" })
        : gitResult({ code: 2, stderr: "fatal: no such remote" });
    if (args.join(" ") === "log -1 --format=%B")
      return gitResult({ stdout: "Ship the Toolbox\n\nDetailed body\n" });
    return gitResult({});
  }, gitCalls);
  const forgeUnproven: string[] = [];
  const forgeFactoryBins: string[] = [];
  const git = new GitService({
    paths,
    projects: () => engine.snapshot().projects,
    mutable: () => true,
    emit: () => {},
    dataRoot,
    platform: opts.platform ?? "win32",
    runner: gitRunner,
    forgeRunner: (bin) => {
      forgeFactoryBins.push(bin);
      return {
        run: (args, runOpts) => {
          forgeCalls.push({ bin, args: [...args], cwd: runOpts.cwd, env: runOpts.env });
          return { done: Promise.resolve(opts.forge(bin, args)), cancel: () => {}, pid: 4321 };
        },
        active: () => new Set(),
        unprovenCleanups: () => forgeUnproven,
      };
    },
    forgeEnv: () => ({ PATH: binDir, HOME: "fixture-home", GH_PROMPT_DISABLED: "1" }),
  });
  services.push(git);
  return { git, projectId: project.id, dataRoot, repo, gitCalls, forgeCalls, forgeUnproven, forgeFactoryBins, binDir };
}

function snap(over: Partial<GitSnapshot> = {}): GitSnapshot {
  return {
    snapshotId: "s",
    projectId: "p",
    capturedAt: 1,
    kind: "ready",
    branch: { name: "feature", detached: false, unborn: false, upstream: "origin/feature", ahead: 0, behind: 0 },
    entries: [],
    remoteUrl: "https://github.com/acme/app.git",
    limitations: [],
    ...over,
  };
}

describe("P1-42 pure forge helpers", () => {
  it("builds fixed GitHub/GitLab/Gitea argv without a shell", () => {
    expect(pullRequestCreateCommand("git@github.com:acme/app.git", "Title\nrest", "Body")).toEqual({
      kind: "github",
      bin: "gh",
      args: ["pr", "create", "--title", "Title", "--body", "Body"],
    });
    expect(pullRequestCreateCommand("https://gitlab.example.com/a/b.git", "T", "")).toEqual({
      kind: "gitlab",
      bin: "glab",
      args: ["mr", "create", "--title", "T", "--description", "Opened from Tivano.", "--yes"],
    });
    expect(pullRequestCreateCommand("https://git.example.com/a/b.git", "T", "B").bin).toBe("tea");
  });

  it("extracts only emitted https URLs and reconstructs an existing GitLab request", () => {
    expect(firstHttpsUrl("done: https://github.com/a/b/pull/7.")).toBe("https://github.com/a/b/pull/7");
    expect(existingRequestUrl("merge request !42 already exists", "git@gitlab.example.com:group/sub/app.git")).toBe(
      "https://gitlab.example.com/group/sub/app/-/merge_requests/42",
    );
    expect(existingRequestUrl("merge request !43 already exists", "ssh://git@gitlab.example.com:2222/group/app.git")).toBe(
      "https://gitlab.example.com:2222/group/app/-/merge_requests/43",
    );
    expect(existingRequestUrl("no duplicate here", "git@gitlab.example.com:group/app.git")).toBeUndefined();
  });

  it("resolves forge executables only from absolute non-cwd PATH entries", () => {
    const winFiles = new Set(["C:\\tools\\gh.exe"]);
    const isWinFile = (p: string) => winFiles.has(p);
    expect(resolveForgeExecutable("gh", ".;relative;C:\\tools;C:\\empty", "win32", isWinFile)).toBe("C:\\tools\\gh.exe");
    expect(resolveForgeExecutable("gh", "C:\\empty", "win32", isWinFile)).toBeUndefined();
    const posixFiles = new Set(["/usr/local/bin/gh"]);
    expect(resolveForgeExecutable("gh", ".:/relative-missing:/usr/local/bin", "linux", (p) => posixFiles.has(p))).toBe("/usr/local/bin/gh");
  });

  it("builds a minimal non-prompting CLI environment without forwarding tokens", () => {
    const env = forgeUserChildEnv("C:\\fixture", {
      PATH: "ignored-when-explicit",
      HOME: "home",
      USERPROFILE: "profile",
      GH_TOKEN: "secret",
      GITHUB_TOKEN: "secret",
      GLAB_TOKEN: "secret",
      TEA_TOKEN: "secret",
    }, { platform: "win32" });
    expect(env.PATH).toBe("C:\\fixture");
    expect(env.HOME).toBe("home");
    expect(env.GH_PROMPT_DISABLED).toBe("1");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(JSON.stringify(env)).not.toContain("secret");
    expect(env.GH_TOKEN).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
  });

  it("bounds forge argv and PATH at the Windows helper UTF-8 limits", () => {
    const title = "更".repeat(900);
    const body = `head\n${"body text ".repeat(240)}`;
    const command = pullRequestCreateCommand("git@github.com:acme/app.git", title, body);
    for (const arg of command.args) expect(utf8ByteLength(arg)).toBeLessThanOrEqual(2048);
    expect(command.args[3]).toMatch(/…$/u);
    expect(command.args[5]).toMatch(/…$/u);
    expect(command.args.join("")).not.toContain("�");

    const longEntry = `C:\\${"long-path-entry\\".repeat(220)}`;
    const bounded = boundedForgePath(`"C:\\tools";${longEntry};C:\\git\\cmd`, "win32", ["C:\\tools\\gh.exe", "C:\\git\\cmd\\git.exe"]);
    expect(bounded.startsWith("C:\\tools;C:\\git\\cmd")).toBe(true);
    expect(utf8ByteLength(bounded)).toBeLessThanOrEqual(4096);
    const winFiles = new Set(["C:\\tools\\gh.exe"]);
    expect(resolveForgeExecutable("gh", '"C:\\tools"', "win32", (p) => winFiles.has(p))).toBe("C:\\tools\\gh.exe");
  });
});

describe("P1-42 GitService refresh tracking", () => {
  it("carries the current branch tracking config into the controlled status view", async () => {
    const dataRoot = tmp("p142-data-");
    const repo = tmp("p142-repo-");
    const gitDir = join(repo, ".git");
    const gitExe = join(dataRoot, "git.exe");
    writeFileSync(gitExe, "fixture");
    const oid = "1".repeat(40);
    mkdirSync(join(gitDir, "refs", "heads"), { recursive: true });
    mkdirSync(join(gitDir, "refs", "remotes", "origin"), { recursive: true });
    mkdirSync(join(gitDir, "objects", "info"), { recursive: true });
    mkdirSync(join(gitDir, "objects", "pack"), { recursive: true });
    writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/feature\n");
    writeFileSync(join(gitDir, "refs", "heads", "feature"), `${oid}\n`);
    writeFileSync(join(gitDir, "refs", "remotes", "origin", "feature"), `${oid}\n`);

    const store = new Store(dataRoot);
    store.open();
    stores.push(store);
    const paths = new ProjectRuntimePaths([], join(dataRoot, "grants.json"), dataRoot);
    const engine = new Engine(store, new MockProvider({ tickMs: 1 }), dataRoot, "0.0.0-test", paths);
    engines.push(engine);
    const { project } = engine.openUserDirectory(repo);
    const worktree = join(dataRoot, "worktrees", project.id, "thread-worktree");
    mkdirSync(worktree, { recursive: true });
    const physicalWorktree = realpathSync(worktree);
    let sawTrackingConfig = false;
    const gitCalls: { args: readonly string[]; cwd: string | undefined; env: Record<string, string> }[] = [];
    const runner = fakeRunner((args) => {
      const line = args.join(" ");
      if (line.includes("rev-parse --path-format=absolute"))
        return gitResult({ stdout: [gitDir, gitDir, worktree, "sha1", "false", join(gitDir, "index"), join(gitDir, "objects"), join(gitDir, "HEAD")].join("\n") + "\n" });
      if (line.includes("symbolic-ref -q HEAD")) return gitResult({ stdout: "refs/heads/feature\n" });
      if (line.includes("rev-parse --verify -q HEAD")) return gitResult({ stdout: `${oid}\n` });
      if (line.includes("config --get-regexp"))
        return gitResult({ stdout: "branch.feature.remote origin\nbranch.feature.merge refs/heads/feature\nremote.origin.fetch +refs/heads/*:refs/remotes/origin/*\n" });
      if (line.includes("status --porcelain=v2")) {
        const viewDir = args.find((x) => x.startsWith("--git-dir="))!.slice("--git-dir=".length);
        const cfg = readFileSync(join(viewDir, "config"), "utf8");
        sawTrackingConfig = cfg.includes('[branch "feature"]') &&
          cfg.includes('remote = "origin"') &&
          cfg.includes('merge = "refs/heads/feature"') &&
          cfg.includes('fetch = "+refs/heads/*:refs/remotes/origin/*"');
        const upstream = sawTrackingConfig ? `# branch.upstream origin/feature\0# branch.ab +2 -1\0` : "";
        return gitResult({ stdout: `# branch.oid ${oid}\0# branch.head feature\0${upstream}` });
      }
      if (line === "remote get-url origin") return gitResult({ stdout: "git@github.com:acme/app.git\n" });
      return gitResult({});
    }, gitCalls);
    const git = new GitService({
      paths,
      projects: () => engine.snapshot().projects,
      mutable: () => true,
      emit: () => {},
      dataRoot,
      gitExe,
      platform: "win32",
      runner,
    });
    services.push(git);

    const snapshot = await git.refresh(project.id, worktree, "thread-1");
    expect(snapshot).toMatchObject({ kind: "ready", threadId: "thread-1" });
    const statusCall = gitCalls.find((c) => c.args.includes("status"));
    expect(statusCall?.args).toContain(`--work-tree=${physicalWorktree}`);
    const remoteCall = gitCalls.find((c) => c.args.join(" ") === "remote get-url origin");
    expect(remoteCall?.cwd).toBe(physicalWorktree);
    expect(sawTrackingConfig).toBe(true);
    expect(snapshot.branch).toMatchObject({ name: "feature", upstream: "origin/feature", ahead: 2, behind: 1 });
  });
});

describe("P1-42 GitService pull-request creation", () => {
  it("runs working-change and pull-request Git children in the verified thread worktree", async () => {
    const r = rig({
      remoteUrl: "git@github.com:acme/app.git",
      forge: () => gitResult({ stdout: "https://github.com/acme/app/pull/13\n" }),
    });
    const worktree = join(r.dataRoot, "worktrees", r.projectId, "thread-worktree");
    mkdirSync(worktree, { recursive: true });
    const physical = realpathSync(worktree);

    await expect(r.git.workingChanges(r.projectId, worktree)).resolves.toMatchObject({ kind: "ok" });
    await expect(r.git.createPullRequest(r.projectId, worktree)).resolves.toEqual({
      kind: "created",
      url: "https://github.com/acme/app/pull/13",
    });
    expect(r.gitCalls.length).toBeGreaterThan(0);
    expect(r.gitCalls.every((c) => c.cwd === physical)).toBe(true);
    expect(r.forgeCalls).toHaveLength(1);
    expect(r.forgeCalls[0]!.cwd).toBe(physical);
  });

  it("uses the latest commit title/body, fixed gh argv, injected user env, and only the emitted URL", async () => {
    const r = rig({
      remoteUrl: "git@github.com:acme/app.git",
      forge: () => gitResult({ stdout: "https://github.com/acme/app/pull/9\n" }),
    });
    const res = await r.git.createPullRequest(r.projectId);
    expect(res).toEqual({ kind: "created", url: "https://github.com/acme/app/pull/9" });
    expect(r.forgeCalls).toHaveLength(1);
    expect(r.forgeCalls[0]!.bin).toBe(join(r.binDir, "gh.exe"));
    expect(r.forgeCalls[0]!.args).toEqual([
      "pr", "create", "--title", "Ship the Toolbox", "--body", "Detailed body",
    ]);
    expect(r.forgeCalls[0]!.env).toEqual({ PATH: r.binDir, HOME: "fixture-home", GH_PROMPT_DISABLED: "1" });
  });

  it("recovers an already-existing GitLab merge request from the CLI failure text", async () => {
    const r = rig({
      remoteUrl: "https://gitlab.example.com/group/sub/app.git",
      forge: () => gitResult({ code: 1, stderr: "error: merge request !42 already exists" }),
    });
    await expect(r.git.createPullRequest(r.projectId)).resolves.toEqual({
      kind: "created",
      url: "https://gitlab.example.com/group/sub/app/-/merge_requests/42",
    });
    expect(r.forgeCalls[0]!.bin).toBe(join(r.binDir, "glab.exe"));
    expect(r.forgeCalls[0]!.args).toContain("--yes");
  });

  it("resolves the literal gh.exe from safe PATH entries instead of a cwd/bare binary", async () => {
    const r = rig({
      remoteUrl: "git@github.com:acme/app.git",
      forge: () => gitResult({ stdout: "https://github.com/acme/app/pull/10\n" }),
    });
    await expect(r.git.createPullRequest(r.projectId)).resolves.toEqual({
      kind: "created",
      url: "https://github.com/acme/app/pull/10",
    });
    expect(r.forgeCalls.map((c) => c.bin)).toEqual([join(r.binDir, "gh.exe")]);
    expect(r.forgeCalls[0]!.bin).not.toBe("gh");
  });

  it("does not collapse a permission spawn failure into a missing-binary result", async () => {
    const r = rig({
      remoteUrl: "git@github.com:acme/app.git",
      forge: () => gitResult({ code: null, spawnError: "spawn gh EACCES" }),
    });
    const res = await r.git.createPullRequest(r.projectId);
    expect(res.kind).toBe("unavailable");
    if (res.kind !== "unavailable") return;
    expect(res.reason).toContain("EACCES");
    expect(res.reason).not.toBe("gh-not-found");
    expect(r.forgeCalls).toHaveLength(1);
  });

  it("keeps forge runner cleanup state stable and refuses later launches after unproven cleanup", async () => {
    const r = rig({
      remoteUrl: "git@github.com:acme/app.git",
      forge: () => gitResult({ stdout: "https://github.com/acme/app/pull/11\n" }),
    });
    await expect(r.git.createPullRequest(r.projectId)).resolves.toEqual({
      kind: "created",
      url: "https://github.com/acme/app/pull/11",
    });
    const bin = join(r.binDir, "gh.exe");
    expect(r.forgeFactoryBins).toEqual([bin]);
    r.forgeUnproven.push("job-helper exited 4 — tree cleanup unproven");
    const res = await r.git.createPullRequest(r.projectId);
    expect(res).toEqual({ kind: "unavailable", reason: "forge-cleanup-unproven" });
    expect(r.forgeFactoryBins).toEqual([bin]);
    expect(r.forgeCalls).toHaveLength(1);
    const disposal = await r.git.dispose();
    expect(disposal.problems.join("\n")).toContain("forge: job-helper exited 4");
  });

  it("refuses a branch tracking any remote other than origin before a forge child starts", async () => {
    const r = rig({
      remoteUrl: "git@github.com:acme/app.git",
      upstreamRemote: "upstream",
      forge: () => gitResult({ stdout: "https://github.com/acme/app/pull/12\n" }),
    });
    const res = await r.git.createPullRequest(r.projectId);
    expect(res).toEqual({ kind: "unavailable", reason: "upstream-not-origin" });
    expect(r.forgeCalls).toHaveLength(0);
  });

  it("refuses unpublished or ahead branches in main before any forge child can push", async () => {
    for (const over of [{ upstream: false }, { ahead: "2" }] as const) {
      const r = rig({ remoteUrl: "git@github.com:a/b.git", forge: () => gitResult({}), ...over });
      const res = await r.git.createPullRequest(r.projectId);
      expect(res.kind).toBe("unavailable");
      if (res.kind === "unavailable")
        expect(res.reason).toBe(over.upstream === false ? "branch-not-pushed" : "unpushed-commits");
      expect(r.forgeCalls).toHaveLength(0);
    }
  });

  it("reports no-origin, timeout, overflow, and URL-less success distinctly", async () => {
    const noOrigin = rig({ forge: () => gitResult({}) });
    const noOriginRes = await noOrigin.git.createPullRequest(noOrigin.projectId);
    expect(noOriginRes).toEqual({ kind: "unavailable", reason: "no-origin-remote" });
    expect(noOrigin.forgeCalls).toHaveLength(0);

    const timed = rig({ remoteUrl: "git@github.com:a/b.git", forge: () => gitResult({ code: null, timedOut: true }) });
    const timedRes = await timed.git.createPullRequest(timed.projectId);
    expect(timedRes).toEqual({ kind: "unavailable", reason: "timeout" });

    const overflow = rig({ remoteUrl: "git@github.com:a/b.git", forge: () => gitResult({ overflowed: true }) });
    const overflowRes = await overflow.git.createPullRequest(overflow.projectId);
    expect(overflowRes).toEqual({ kind: "unavailable", reason: "pull-request-output-too-large" });

    const noUrl = rig({ remoteUrl: "git@github.com:a/b.git", forge: () => gitResult({ stdout: "created\n" }) });
    await expect(noUrl.git.createPullRequest(noUrl.projectId)).resolves.toEqual({ kind: "created" });
  });

  it("uses tea fixed argv for a non-GitHub/GitLab remote", async () => {
    const r = rig({
      remoteUrl: "https://git.example.com/acme/app.git",
      forge: () => gitResult({ stdout: "https://git.example.com/acme/app/pulls/3\n" }),
    });
    await expect(r.git.createPullRequest(r.projectId)).resolves.toEqual({
      kind: "created",
      url: "https://git.example.com/acme/app/pulls/3",
    });
    expect(r.forgeCalls[0]!.bin).toBe(join(r.binDir, "tea.exe"));
    expect(r.forgeCalls[0]!.args).toEqual([
      "pulls", "create", "--title", "Ship the Toolbox", "--description", "Detailed body",
    ]);
  });
});

describe("P1-42 Toolbox action gates", () => {
  it("treats thread execution scope as a transport detail instead of blocking worktree chats", () => {
    expect(toolboxGitGate(null, {}).blocked).toBe("Loading");
    const gate = toolboxGitGate(snap(), {});
    expect(gate.blocked).toBeUndefined();
    expect(gate.pullRequest.enabled).toBe(true);
    expect(toolboxGitStateKey(null)).toBe("loading");
    expect(toolboxGitStateKey(snap({ kind: "not-repository" }))).toBe("not-repository");
    expect(toolboxGitStateKey(snap({ kind: "unavailable", reason: "no-git" }))).toBe("no-git");
  });

  it("enables commit only with working changes and creates requests only for a pushed upstream head", () => {
    const clean = toolboxGitGate(snap(), {});
    expect(clean.commit).toEqual({ enabled: false, reason: "No changes to commit" });
    expect(clean.pullRequest.enabled).toBe(true);

    const dirtyAhead = toolboxGitGate(
      snap({ entries: [{ id: "e", path: "a.ts", kind: "modified", staged: ".", unstaged: "M", unmerged: false, untracked: false, canDiffStaged: false, canDiffWorktree: true }],
        branch: { name: "feature", detached: false, unborn: false, upstream: "origin/feature", ahead: 2 } }),
      {},
    );
    expect(dirtyAhead.commit.enabled).toBe(true);
    expect(dirtyAhead.push.enabled).toBe(true);
    expect(dirtyAhead.pullRequest).toEqual({ enabled: false, reason: "Push your commits first" });

    const nonOrigin = toolboxGitGate(
      snap({ branch: { name: "feature", detached: false, unborn: false, upstream: "upstream/feature", ahead: 0 } }),
      {},
    );
    expect(nonOrigin.pullRequest).toEqual({ enabled: false, reason: "Track the origin remote first" });

    const readOnly = toolboxGitGate(snap(), { readOnly: true });
    expect(readOnly.blocked).toBe("This window is read-only");
  });
});
