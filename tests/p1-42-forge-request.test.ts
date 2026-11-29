// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-11-29.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Synthetic P1-42 forge CLI command and failure parsing fixtures.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "../src/main/engine";
import {
  existingRequestUrl,
  firstHttpsUrl,
  forgeUserChildEnv,
  pullRequestCreateCommand,
} from "../src/main/forgeRequest";
import type { GitRunResult, GitRunner } from "../src/main/gitExec";
import { GitService } from "../src/main/gitService";
import { MockProvider } from "../src/main/mockProvider";
import { ProjectRuntimePaths } from "../src/main/projectRuntimePaths";
import { Store } from "../src/main/store";

describe("P1-42 forge CLI request creation", () => {
  it("builds fixed gh, glab and tea argv without a shell", () => {
    expect(pullRequestCreateCommand("git@github.com:o/r.git", "Title\nrest", "Body")).toEqual({
      kind: "github",
      bin: "gh",
      args: ["pr", "create", "--title", "Title", "--body", "Body"],
    });
    expect(pullRequestCreateCommand("git@gitlab.com:o/r.git", "T", "")).toEqual({
      kind: "gitlab",
      bin: "glab",
      args: ["mr", "create", "--title", "T", "--description", "Opened from Tivano.", "--yes"],
    });
    expect(pullRequestCreateCommand("git@git.example.test:o/r.git", "T", "B").bin).toBe("tea");
  });

  it("parses created and already-existing request URLs without inventing one", () => {
    expect(firstHttpsUrl("created: https://github.com/o/r/pull/12\n")).toBe(
      "https://github.com/o/r/pull/12",
    );
    expect(
      existingRequestUrl("a merge request already exists: https://gitlab.com/o/r/-/merge_requests/3", "git@gitlab.com:o/r.git"),
    ).toBe("https://gitlab.com/o/r/-/merge_requests/3");
    expect(existingRequestUrl("merge request !4 already exists", "git@gitlab.com:o/r.git")).toBe(
      "https://gitlab.com/o/r/-/merge_requests/4",
    );
    expect(existingRequestUrl("authentication failed", "git@github.com:o/r.git")).toBeUndefined();
  });

  it("passes config locations but no credential variable to the CLI child", () => {
    const env = forgeUserChildEnv("bin", {
      PATH: "system-bin",
      HOME: "C:/Users/synthetic",
      APPDATA: "C:/Users/synthetic/AppData/Roaming",
      GITHUB_TOKEN: "synthetic-token-must-not-cross",
    });
    expect(env.HOME).toBe("C:/Users/synthetic");
    expect(env.GH_PROMPT_DISABLED).toBe("1");
    expect(Object.keys(env)).not.toContain("GITHUB_TOKEN");
    expect(JSON.stringify(env)).not.toContain("synthetic-token");
  });
});

const dirs: string[] = [];
const stores: Store[] = [];
const services: GitService[] = [];

afterEach(async () => {
  for (const s of services.splice(0)) await s.dispose();
  for (const st of stores.splice(0)) st.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function result(over: Partial<GitRunResult>): GitRunResult {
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

function handle(r: GitRunResult) {
  return { done: Promise.resolve(r), cancel: () => {}, pid: 1 };
}

function serviceRig(repoDir: string, gitRunner: GitRunner, forgeRunner: (bin: string) => GitRunner) {
  const dataRoot = tmp("p142-data-");
  const store = new Store(dataRoot);
  store.open();
  stores.push(store);
  const paths = new ProjectRuntimePaths([], join(dataRoot, "grants.json"), dataRoot);
  const engine = new Engine(store, new MockProvider({ tickMs: 1 }), dataRoot, "0.0.0-test", paths);
  const project = engine.createProject("p");
  paths.registerUser(project.id, repoDir);
  const service = new GitService({
    paths,
    projects: () => engine.snapshot().projects,
    mutable: () => true,
    emit: () => {},
    dataRoot,
    runner: gitRunner,
    forgeRunner,
    forgeEnv: () => ({ PATH: "synthetic-bin", GH_PROMPT_DISABLED: "1" }),
  });
  services.push(service);
  return { service, projectId: project.id };
}

describe("P1-42 GitService pull request creation", () => {
  it("uses the last commit subject and body in the fixed forge argv", async () => {
    const repoDir = tmp("p142-repo-");
    const forgeCalls: { bin: string; args: readonly string[] }[] = [];
    const gitRunner: GitRunner = {
      run: (args) => {
        const key = args.join(" ");
        if (key === "remote get-url origin") return handle(result({ stdout: "git@github.com:o/r.git\n" }));
        if (key === "log -1 --format=%B") return handle(result({ stdout: "Synthetic subject\n\nSynthetic body\n" }));
        return handle(result({ code: 1, stderr: `unexpected git argv: ${key}` }));
      },
      active: () => new Set(),
    };
    const forge = (bin: string): GitRunner => ({
      run: (args) => {
        forgeCalls.push({ bin, args: [...args] });
        return handle(result({ stdout: "https://github.com/o/r/pull/7\n" }));
      },
      active: () => new Set(),
    });
    const r = serviceRig(repoDir, gitRunner, forge);
    const created = await r.service.createPullRequest(r.projectId);
    expect(created).toEqual({ kind: "created", url: "https://github.com/o/r/pull/7" });
    expect(forgeCalls).toEqual([
      { bin: "gh", args: ["pr", "create", "--title", "Synthetic subject", "--body", "Synthetic body"] },
    ]);
  });

  it("reports a missing forge CLI distinctly from a forge failure", async () => {
    const repoDir = tmp("p142-repo-");
    const gitRunner: GitRunner = {
      run: (args) =>
        handle(
          result(
            args.join(" ") === "remote get-url origin"
              ? { stdout: "git@github.com:o/r.git\n" }
              : args.join(" ") === "log -1 --format=%B"
                ? { code: 1 }
                : { code: 1 },
          ),
        ),
      active: () => new Set(),
    };
    const forge = (): GitRunner => ({
      run: () => handle(result({ code: null, spawnError: "ENOENT" })),
      active: () => new Set(),
    });
    const r = serviceRig(repoDir, gitRunner, forge);
    const created = await r.service.createPullRequest(r.projectId);
    expect(created).toEqual({ kind: "unavailable", reason: "gh-not-found" });
  });
});
