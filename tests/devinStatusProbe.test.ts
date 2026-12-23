// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Offline Devin installation-probe tests. The runner is synthetic; no CLI,
// credential, account, network, or host configuration is touched.

import { describe, expect, it } from "vitest";
import { JOB_HELPER_RUN_EXIT_BASE } from "../src/main/providerProcessLifecycle";
import {
  parseDevinAuthStatus,
  parseDevinVersion,
  probeDevinInstallation,
  type DevinRuntimeConfig,
} from "../src/main/devinStatusProbe";
import type { ProbeProcessResult } from "../src/main/codexStatusProbe";

function result(stdout: string, code = 0, stderr = ""): ProbeProcessResult {
  return { code: JOB_HELPER_RUN_EXIT_BASE + code, stdout, stderr, timedOut: false };
}
function config(): DevinRuntimeConfig {
  return {
    mode: "real",
    executable: "C:\\synthetic\\devin.exe",
    env: { PATH: "C:\\synthetic" },
    treeCapability: {
      supported: true,
      platform: "win32",
      mechanism: "windows-job-object",
      helperPath: "C:\\synthetic\\tivano-job-helper.exe",
      runCapable: true,
    },
  };
}

describe("parseDevinAuthStatus", () => {
  it("parses the frozen logged-in output and surfaces only the Name row", () => {
    expect(parseDevinAuthStatus(result("You are logged in to Devin.\nName: Synthetic User\nToken: synthetic-secret\n"))).toEqual({
      auth: "signedIn",
      message: "Synthetic User",
    });
  });

  it("parses signed-out evidence and keeps other output unknown", () => {
    expect(parseDevinAuthStatus(result("Not logged in\n", 1)).auth).toBe("signedOut");
    expect(parseDevinAuthStatus(result("authentication service unavailable\n", 1)).auth).toBe("unknown");
  });

  it("keeps transport failure unknown instead of fabricating signed-out evidence", () => {
    expect(parseDevinAuthStatus({ code: null, stdout: "", stderr: "", timedOut: true })).toEqual({
      auth: "unknown",
      message: "Devin sign-in check timed out.",
    });
  });
});

describe("parseDevinVersion", () => {
  it("extracts a semantic version from bounded CLI output", () => {
    expect(parseDevinVersion("devin version 0.2.1 (synthetic)\n")).toBe("0.2.1");
    expect(parseDevinVersion("devin 0.2.1-beta3\n")).toBe("0.2.1-beta3");
    expect(parseDevinVersion("no version here")).toBeNull();
  });
});

describe("probeDevinInstallation", () => {
  it("runs exactly --version and auth status inside the injected probe boundary", async () => {
    const calls: string[][] = [];
    const status = await probeDevinInstallation(config(), async (_exe, args) => {
      calls.push([...args]);
      return args[0] === "--version"
        ? result("devin version 0.2.1\n")
        : result("You are logged in to Devin.\nName: Synthetic User\n");
    });
    expect(calls).toEqual([["--version"], ["auth", "status"]]);
    expect(status).toMatchObject({
      state: "ready",
      executable: "C:\\synthetic\\devin.exe",
      version: "0.2.1",
      auth: "signedIn",
      authMessage: "Synthetic User",
    });
  });

  it("reports signed out while keeping a readable installation ready", async () => {
    const status = await probeDevinInstallation(config(), async (_exe, args) =>
      args[0] === "--version" ? result("devin 0.2.1\n") : result("Not logged in\n", 1),
    );
    expect(status).toMatchObject({ state: "ready", auth: "signedOut", version: "0.2.1" });
  });

  it("keeps missing version evidence honest while still probing auth independently", async () => {
    const calls: string[][] = [];
    const status = await probeDevinInstallation(config(), async (_exe, args) => {
      calls.push([...args]);
      return result("not a version\n", 1);
    });
    expect(calls).toEqual([["--version"], ["auth", "status"]]);
    expect(status).toMatchObject({ state: "ready", auth: "unknown", version: "unknown" });
    expect(status.reason).toBeUndefined();
  });

  it("marks helper transport failure unsupported instead of trusting payload-shaped output", async () => {
    const status = await probeDevinInstallation(config(), async () => ({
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
    const absent = await probeDevinInstallation({ ...absentConfig, mode: "unconfigured" });
    expect(absent.state).toBe("notInstalled");
    const noRun = await probeDevinInstallation({
      ...config(),
      treeCapability: { ...config().treeCapability, runCapable: false },
    });
    expect(noRun).toMatchObject({ state: "unsupported", auth: "unknown" });
    expect(noRun.reason).toContain("does not advertise --run");
  });
});
