// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Copilot catalog/auth/quota probe tests. All protocol evidence comes from
// the offline fixture peer; no real CLI, credential or network is involved.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  copilotPlanLimitsFromQuota,
  probeCopilotAuthentication,
  probeCopilotInstallation,
  probeCopilotModels,
  probeCopilotPlanLimits,
} from "../src/main/copilotStatusProbe";
import type { CopilotRuntimeConfig } from "../src/main/copilotRuntimeConfig";
import type { CopilotSessionOptions } from "../src/main/copilotSession";
import type { SpawnSpec } from "../src/main/stdioTransport";
import { JOB_HELPER_RUN_EXIT_BASE } from "../src/main/providerProcessLifecycle";

const fixture = fileURLToPath(new URL("./fixtures/copilot-cli.mjs", import.meta.url));
const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});
function systemEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  if (process.platform === "win32")
    for (const key of ["SystemRoot", "SystemDrive", "windir"])
      if (process.env[key]) env[key] = process.env[key]!;
  return env;
}
function workspace(): { directory: string; logPath: string } {
  const directory = mkdtempSync(join(tmpdir(), "tivano-copilot-probe-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }));
  return { directory, logPath: join(directory, "probe.jsonl") };
}
function specFor(directory: string, logPath: string, scenario = "chat"): SpawnSpec {
  return {
    executable: process.execPath,
    args: [fixture, "--headless", "--stdio", "--no-auto-update", "--log-level", "error"],
    cwd: directory,
    env: { ...systemEnv(), COPILOT_FIXTURE_LOG: logPath, COPILOT_FIXTURE_SCENARIO: scenario },
  };
}
const options: CopilotSessionOptions = { handshakeTimeoutMs: 5000 };

describe("Copilot fake-peer probes", () => {
  it("lists models over a short Content-Length SDK connection", async () => {
    const { directory, logPath } = workspace();
    const result = await probeCopilotModels(specFor(directory, logPath), options);
    expect(result.models.map((model) => model.id)).toEqual(["auto", "fixture-model"]);
    expect(result.models[1]).toMatchObject({
      name: "Fixture Model",
      detail: "1× premium requests",
      efforts: ["low", "high"],
      defaultEffort: "low",
    });
    expect(result.cleanup.confirmed).toBe(true);
  }, 10000);

  it("translates auth evidence without reading credential files", async () => {
    const { directory, logPath } = workspace();
    const result = await probeCopilotAuthentication(specFor(directory, logPath), options);
    expect(result).toMatchObject({ auth: "signedIn", message: "fixture-user" });
    expect(result.cleanup.confirmed).toBe(true);
  }, 10000);

  it("translates missing authInfo as signed out", async () => {
    const { directory, logPath } = workspace();
    const result = await probeCopilotAuthentication(specFor(directory, logPath, "signed-out"), options);
    expect(result.auth).toBe("signedOut");
    expect(result.cleanup.confirmed).toBe(true);
  }, 10000);

  it("reads Copilot quota windows and plan name over the probe connection", async () => {
    const { directory, logPath } = workspace();
    const result = await probeCopilotPlanLimits(specFor(directory, logPath), options);
    expect(result.limits).toMatchObject({
      planName: "Copilot Business",
      windows: [
        {
          id: "premium_interactions",
          title: "Premium requests",
          percent: 10,
          kind: "quota",
        },
      ],
    });
    expect(result.limits?.windows).toHaveLength(1);
    expect(result.cleanup.confirmed).toBe(true);
  }, 10000);
});

describe("probeCopilotInstallation", () => {
  function runtime(directory: string, logPath: string, scenario = "chat"): CopilotRuntimeConfig {
    return {
      mode: "real",
      executable: process.execPath,
      env: { ...systemEnv(), COPILOT_FIXTURE_LOG: logPath, COPILOT_FIXTURE_SCENARIO: scenario },
      treeCapability: {
        supported: true,
        platform: process.platform,
        mechanism: "windows-job-object",
        helperPath: "C:\\synthetic\\tivano-job-helper.exe",
        runCapable: true,
      },
    };
  }

  it("combines bounded version evidence with the fake peer's explicit auth verdict", async () => {
    const { directory, logPath } = workspace();
    const result = await probeCopilotInstallation(
      runtime(directory, logPath),
      async () => ({ code: JOB_HELPER_RUN_EXIT_BASE, stdout: "copilot version 1.2.3\n", stderr: "", timedOut: false }),
      {
        sessionOptions: {
          handshakeTimeoutMs: 5000,
        },
        spawnSpec: specFor(directory, logPath),
      },
    );
    expect(result).toMatchObject({
      state: "ready",
      version: "1.2.3",
      auth: "signedIn",
      authMessage: "fixture-user",
    });
  }, 10000);

  it("treats missing version evidence as unsupported and never claims sign-in", async () => {
    const { directory, logPath } = workspace();
    const result = await probeCopilotInstallation(
      runtime(directory, logPath),
      async () => ({ code: JOB_HELPER_RUN_EXIT_BASE + 1, stdout: "", stderr: "synthetic failure", timedOut: false }),
      {
        sessionOptions: {
          handshakeTimeoutMs: 5000,
        },
        spawnSpec: specFor(directory, logPath),
      },
    );
    expect(result.state).toBe("unsupported");
    expect(result.version).toBe("unknown");
    expect(result.auth).toBe("unknown");
    expect(result.reason).toContain("version");
  }, 10000);

  it("reports unsupported without probing when the process-tree capability is missing", async () => {
    const { directory, logPath } = workspace();
    const config = runtime(directory, logPath);
    config.treeCapability = {
      supported: false,
      platform: process.platform,
      reason: "synthetic: no job-object containment on this build",
    };
    const result = await probeCopilotInstallation(config, async () => {
      throw new Error("the version runner must never execute without tree containment");
    });
    expect(result.state).toBe("unsupported");
    expect(result.version).toBe("unknown");
    expect(result.auth).toBe("unknown");
    expect(result.reason).toBe("synthetic: no job-object containment on this build");
  }, 10000);

  it("reports unsupported when the attested job-helper cannot run probes", async () => {
    const { directory, logPath } = workspace();
    const config = runtime(directory, logPath);
    config.treeCapability = {
      supported: true,
      platform: process.platform,
      mechanism: "windows-job-object",
      helperPath: "C:\\synthetic\\tivano-job-helper.exe",
      runCapable: false,
    };
    const result = await probeCopilotInstallation(config, async () => {
      throw new Error("the version runner must never execute when --run is unattested");
    });
    expect(result.state).toBe("unsupported");
    expect(result.reason).toContain("PROCESS_TREE_UNSUPPORTED");
    expect(result.reason).toContain("--run");
  }, 10000);
});

describe("copilotPlanLimitsFromQuota", () => {
  it("skips unlimited and zero-entitlement rows and clamps consumed percent", () => {
    const parsed = copilotPlanLimitsFromQuota({
      quotaSnapshots: {
        premium_interactions: { entitlementRequests: 100, usedRequests: 125, resetDate: "2027-01-01" },
        chat: { isUnlimitedEntitlement: true, entitlementRequests: 10 },
        completions: { entitlementRequests: 0 },
      },
    }, { authInfo: { copilotUser: { copilot_plan: "business" } } });
    expect(parsed?.planName).toBe("Copilot Business");
    expect(parsed?.windows).toHaveLength(1);
    expect(parsed?.windows[0]).toMatchObject({ percent: 100, kind: "quota" });
    expect(parsed?.windows[0]?.resetsAt).toBe(Date.parse("2027-01-01T00:00:00Z"));
  });

  it("returns null when Copilot reports no usable quota window", () => {
    expect(copilotPlanLimitsFromQuota({ quotaSnapshots: {} })).toBeNull();
  });
});
