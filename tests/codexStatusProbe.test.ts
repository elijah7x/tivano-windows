// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-55: synthetic Codex installation probe tests — no real CLI, credentials,
// network or user home is touched.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  parseCodexLoginStatus,
  parseCodexVersion,
  probeCodexInstallation,
  probePayloadExitCode,
  probeTransportFailure,
  type ProbeProcessResult,
} from "../src/main/codexStatusProbe";
import { resolveCodexRuntime } from "../src/main/codexRuntimeConfig";
import { codexCliResultFromProbe } from "../src/main/codexAccountRuntime";

const dirs: string[] = [];
function freshRoot(): string {
  const d = mkdtempSync(join(tmpdir(), "tivano-codexprobe-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function result(text: string, payloadCode = 0): ProbeProcessResult {
  return {
    code: 1024 + payloadCode,
    stdout: text,
    stderr: "",
    timedOut: false,
  };
}

describe("codex status probe parsing", () => {
  it("parses versions from ordinary and decorated output", () => {
    expect(parseCodexVersion("codex 0.164.0\n")).toBe("0.164.0");
    expect(parseCodexVersion("noise\nOpenAI Codex CLI 0.164.0-alpha.1\n")).toBe("0.164.0-alpha.1");
    expect(parseCodexVersion("no version")).toBeNull();
  });

  it("decodes the job-helper run exit channel", () => {
    expect(probePayloadExitCode(1024)).toBe(0);
    expect(probePayloadExitCode(1025)).toBe(1);
    expect(probePayloadExitCode(2)).toBe(2);
    expect(probePayloadExitCode(null)).toBeNull();
  });

  it("follows the frozen login-status signed-in rule", () => {
    expect(parseCodexLoginStatus(result("Logged in using ChatGPT\n")).auth).toBe("signedIn");
    expect(parseCodexLoginStatus(result("API key configured - synthetic\n")).auth).toBe("signedIn");
    expect(parseCodexLoginStatus(result("Not logged in\n", 1)).auth).toBe("signedOut");
    expect(parseCodexLoginStatus({ code: null, stdout: "", stderr: "", timedOut: true }).auth).toBe("unknown");
  });
});

describe("probeCodexInstallation", () => {
  const attested = {
    supported: true as const,
    platform: "win32" as const,
    mechanism: "windows-job-object" as const,
    helperPath: "D:\pkg\resources\job-helper\tivano-job-helper.exe",
    helperVersion: "1.1.0",
    runCapable: true,
  };

  function realConfig() {
    const d = freshRoot();
    const exe = join(d, "codex.exe");
    writeFileSync(exe, "MZ");
    return resolveCodexRuntime(
      { TIVANO_CODEX_EXECUTABLE: exe, PATH: "", CODEX_HOME: join(d, "home") },
      freshRoot(),
      { platform: "win32", treeCapability: attested },
    );
  }

  it("runs version then login-status probes and reports ready signed-in state", async () => {
    const calls: string[][] = [];
    const status = await probeCodexInstallation(realConfig(), async (_exe, args) => {
      calls.push([...args]);
      return args[0] === "--version"
        ? result("codex 0.164.0\n")
        : result("Logged in using ChatGPT\n");
    });
    expect(calls).toEqual([["--version"], ["login", "status"]]);
    expect(status).toMatchObject({
      state: "ready",
      version: "0.164.0",
      auth: "signedIn",
    });
  });

  it("keeps sign-out honest rather than treating installation as readiness", async () => {
    const status = await probeCodexInstallation(realConfig(), async (_exe, args) =>
      args[0] === "--version" ? result("codex 0.164.0\n") : result("Not logged in\n", 1),
    );
    expect(status.state).toBe("ready");
    expect(status.auth).toBe("signedOut");
    expect(status.authMessage).toContain("Not logged in");
  });

  it("treats raw helper exits and timeouts as unknown transport failures", async () => {
    expect(probeTransportFailure({ code: 2, stdout: "", stderr: "bad spec", timedOut: false })).toContain("exit 2");
    expect(probeTransportFailure({ code: null, stdout: "", stderr: "", timedOut: true })).toContain("timed out");
    expect(probeTransportFailure(result("", 0))).toBeNull();

    const helperFailure = await probeCodexInstallation(realConfig(), async () => ({
      code: 2,
      stdout: "",
      stderr: "invalid request",
      timedOut: false,
    }));
    expect(helperFailure.state).toBe("unsupported");
    expect(helperFailure.auth).toBe("unknown");
    expect(helperFailure.reason).toContain("exit 2");

    const timeout = await probeCodexInstallation(realConfig(), async () => ({
      code: null,
      stdout: "",
      stderr: "",
      timedOut: true,
    }));
    expect(timeout.state).toBe("unsupported");
    expect(timeout.auth).toBe("unknown");
  });

  it("does not accept a version printed by a failing payload", async () => {
    const status = await probeCodexInstallation(realConfig(), async (_exe, args) =>
      args[0] === "--version" ? result("codex 0.164.0\n", 1) : result("Logged in using ChatGPT\n"),
    );
    expect(status.version).toBe("unknown");
    expect(status.auth).toBe("signedIn");
    expect(status.state).toBe("ready");
  });

  it("never probes when the tree capability or --run contract is unavailable", async () => {
    const cfg = realConfig();
    cfg.treeCapability = { ...attested, runCapable: false };
    let called = false;
    const status = await probeCodexInstallation(cfg, async () => {
      called = true;
      return result("");
    });
    expect(called).toBe(false);
    expect(status.state).toBe("unsupported");
    expect(status.reason).toContain("--run");
  });
});

describe("Codex account CLI --run translation", () => {
  it("decodes payload exits while raw helper exits stay transport failures", () => {
    expect(codexCliResultFromProbe(result("Logged in using ChatGPT\n"))).toMatchObject({
      code: 0,
      stdout: "Logged in using ChatGPT\n",
    });
    expect(codexCliResultFromProbe(result("Not logged in\n", 1)).code).toBe(1);

    const helperFailure = codexCliResultFromProbe({
      code: 0,
      stdout: "",
      stderr: "invalid request",
      timedOut: false,
    });
    expect(helperFailure.code).toBe(0);
    expect(helperFailure.error).toContain("job-helper --run failed");

    const timeout = codexCliResultFromProbe({ code: null, stdout: "", stderr: "", timedOut: true });
    expect(timeout.timedOut).toBe(true);
    expect(timeout.error).toContain("timed out");
  });
});
