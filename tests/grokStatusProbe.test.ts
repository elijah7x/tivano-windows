// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Offline Grok installation-probe tests. The runner is synthetic; no CLI,
// credential, account, network, or host configuration is touched.

import { describe, expect, it } from "vitest";
import { JOB_HELPER_RUN_EXIT_BASE } from "../src/main/providerProcessLifecycle";
import { parseGrokWhoami, probeGrokInstallation, type GrokRuntimeConfig } from "../src/main/grokStatusProbe";
import type { ProbeProcessResult } from "../src/main/codexStatusProbe";

function result(stdout: string, code = 0, stderr = ""): ProbeProcessResult {
  return { code: JOB_HELPER_RUN_EXIT_BASE + code, stdout, stderr, timedOut: false };
}
function config(): GrokRuntimeConfig {
  return {
    mode: "real",
    executable: "C:\synthetic\grok.exe",
    env: { PATH: "C:\synthetic" },
    treeCapability: {
      supported: true,
      platform: "win32",
      mechanism: "windows-job-object",
      helperPath: "C:\synthetic\tivano-job-helper.exe",
      runCapable: true,
    },
  };
}

describe("parseGrokWhoami", () => {
  it("parses signed-in JSON and keeps only the bounded account label", () => {
    expect(parseGrokWhoami(result(JSON.stringify({
      status: "authenticated",
      isAuthenticated: true,
      userInfo: { email: "synthetic-user@example.test", userId: "synthetic-id" },
    })))).toEqual({
      auth: "signedIn",
      message: "synthetic-user@example.test",
    });
  });

  it("parses legacy account and signed-out text without treating other output as evidence", () => {
    expect(parseGrokWhoami(result("Logged in as synthetic-user@example.test\n"))).toEqual({
      auth: "signedIn",
      message: "synthetic-user@example.test",
    });
    expect(parseGrokWhoami(result("Not logged in\n", 1)).auth).toBe("signedOut");
    expect(parseGrokWhoami(result("authentication required\n", 1)).auth).toBe("unknown");
  });

  it("keeps transport failures unknown rather than fabricating a signed-out verdict", () => {
    expect(parseGrokWhoami({ code: null, stdout: "", stderr: "", timedOut: true })).toEqual({
      auth: "unknown",
      message: "Grok sign-in check timed out.",
    });
  });
});

describe("probeGrokInstallation", () => {
  it("runs exactly the bounded --version and whoami --format json payload probes and reports a ready installation", async () => {
    const calls: string[][] = [];
    const status = await probeGrokInstallation(config(), async (_exe, args) => {
      calls.push([...args]);
      return args[0] === "--version"
        ? result("grok 2.0.6 (synthetic) [unified]\n")
        : result(JSON.stringify({ isAuthenticated: true, userInfo: { email: "synthetic-user@example.test" } }));
    });
    expect(calls).toEqual([["--version"], ["whoami", "--format", "json"]]);
    expect(status).toMatchObject({
      state: "ready",
      executable: "C:\synthetic\grok.exe",
      version: "2.0.6",
      auth: "signedIn",
      authMessage: "synthetic-user@example.test",
    });
  });

  it("reports signed out while keeping the installation ready when whoami has payload evidence", async () => {
    const status = await probeGrokInstallation(config(), async (_exe, args) =>
      args[0] === "--version" ? result("grok 2.0.6\n") : result(JSON.stringify({ isAuthenticated: false, message: "Not logged in" }), 1),
    );
    expect(status).toMatchObject({ state: "ready", auth: "signedOut", version: "2.0.6" });
  });

  it("keeps missing version evidence unsupported and unknown instead of calling the installation ready", async () => {
    const status = await probeGrokInstallation(config(), async () => result("not a version\n", 1));
    expect(status).toMatchObject({ state: "unsupported", auth: "unknown", version: "unknown" });
    expect(status.reason).toContain("version could not be read");
  });

  it("keeps legacy 1.x authentication unknown instead of reading credential files", async () => {
    const calls: string[][] = [];
    const status = await probeGrokInstallation(config(), async (_exe, args) => {
      calls.push([...args]);
      return result("grok 1.0.92\n");
    });
    expect(calls).toEqual([["--version"]]);
    expect(status).toMatchObject({ state: "ready", auth: "unknown", version: "1.0.92" });
    expect(status.authMessage).toContain("1.x");
  });

  it("honors an XAI API key when unified whoami says signed out", async () => {
    const keyed = config();
    keyed.env = { ...keyed.env, XAI_API_KEY: "synthetic-key" };
    const status = await probeGrokInstallation(keyed, async (_exe, args) =>
      args[0] === "--version" ? result("grok 2.0.6\n") : result(JSON.stringify({ isAuthenticated: false }), 1),
    );
    expect(status).toMatchObject({ auth: "signedIn", authMessage: "API key" });
  });

  it("marks helper transport failure unsupported instead of trusting payload-shaped output", async () => {
    const status = await probeGrokInstallation(config(), async () => ({
      code: 1,
      stdout: "Not logged in\n",
      stderr: "",
      timedOut: false,
    }));
    expect(status.state).toBe("unsupported");
    expect(status.auth).toBe("unknown");
    expect(status.reason).toContain("job-helper --run failed");
  });

  it("honestly reports absent executables and helpers that cannot run probes", async () => {
    const absentConfig = config();
    delete absentConfig.executable;
    const absent = await probeGrokInstallation({ ...absentConfig, mode: "unconfigured" });
    expect(absent.state).toBe("notInstalled");
    const noRun = await probeGrokInstallation({
      ...config(),
      treeCapability: { ...config().treeCapability, runCapable: false },
    });
    expect(noRun).toMatchObject({ state: "unsupported", auth: "unknown" });
    expect(noRun.reason).toContain("does not advertise --run");
  });
});
