// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// End-to-end synthetic app-server tests for the v3.4.0 Codex plan-limit probe.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { CodexAppServerProvider } from "../src/main/codexAppServerProvider";
import type { CodexRuntimeConfig } from "../src/main/codexRuntimeConfig";

const FIXTURE = fileURLToPath(new URL("./fixtures/codex-plan-limits.mjs", import.meta.url));
const roots: string[] = [];
const providers: CodexAppServerProvider[] = [];
const savedEnv = { ...process.env };

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "tivano-plan-probe-"));
  roots.push(dir);
  return dir;
}

function writeControl(home: string, control: Record<string, unknown>): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "fixture-control.json"), JSON.stringify(control), "utf8");
}

afterEach(async () => {
  while (providers.length) await providers.pop()!.dispose();
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
});

function provider(activeHome?: string): CodexAppServerProvider {
  const home = join(tmp(), "default-home");
  const config: CodexRuntimeConfig = {
    mode: "fixture",
    fixtureScript: FIXTURE,
    fixtureNode: process.execPath,
    codexHome: home,
    codexHomeId: home,
    args: ["app-server"],
    env: { ...process.env, CODEX_HOME: home },
    treeCapability: { supported: false, platform: "win32", reason: "test" },
  };
  const created = new CodexAppServerProvider({
    config,
    lookupBinding: () => undefined,
    bindThread: async () => {},
    ...(activeHome ? { codexHomeForLaunch: () => activeHome } : {}),
  });
  providers.push(created);
  return created;
}

function readLog(path: string): Array<{ method: string; params: Record<string, unknown>; codexHome: string }> {
  return readFileSync(path, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown>; codexHome: string });
}

describe("Codex plan-limit one-shot probes", () => {
  it("uses the requested CODEX_HOME, retries an incomplete banked-reset read once, and parses the fuller answer", async () => {
    const accountHome = join(tmp(), "account-home");
    const log = join(tmp(), "requests.jsonl");
    writeControl(accountHome, { mode: "partial", log });

    const limits = await provider().readPlanLimitsOneShot(accountHome);

    expect(limits.problem).toBeUndefined();
    expect(limits.planName).toBe("Pro 20x");
    expect(limits.windows.map((window) => window.id)).toEqual(["codex-primary", "codex-secondary"]);
    expect(limits.resetCredits?.availableCount).toBe(2);
    expect(limits.resetCredits?.credits.map((credit) => credit.id)).toEqual(["credit-a", "credit-b"]);
    const requests = readLog(log).filter((entry) => entry.method === "account/rateLimits/read");
    expect(requests).toHaveLength(2);
    expect(requests.every((entry) => entry.codexHome === accountHome)).toBe(true);
  });

  it("maps authentication failure into account state instead of throwing", async () => {
    const accountHome = join(tmp(), "account-home");
    writeControl(accountHome, { mode: "auth" });
    const limits = await provider().readPlanLimitsOneShot(accountHome);
    expect(limits.windows).toEqual([]);
    expect(limits.problemKind).toBe("authentication");
    expect(limits.problem).toBe("Codex's stored login has expired. Run `codex login` in a terminal, then check again.");
  });

  it("consumes a banked reset with a lower-case UUID idempotency key and bounded outcome mapping", async () => {
    const accountHome = join(tmp(), "account-home");
    const log = join(tmp(), "requests.jsonl");
    writeControl(accountHome, { outcome: "alreadyRedeemed", log });

    const outcome = await provider().consumeResetCreditOneShot(accountHome, "credit-a");

    expect(outcome).toBe("alreadyRedeemed");
    const request = readLog(log).find((entry) => entry.method === "account/rateLimitResetCredit/consume");
    expect(request?.codexHome).toBe(accountHome);
    expect(request?.params.creditId).toBe("credit-a");
    expect(request?.params.idempotencyKey).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it("runs a home-less one-shot against the active launch account home", async () => {
    const root = tmp();
    const accountHome = join(root, "account-home");
    const log = join(root, "requests.jsonl");
    writeControl(accountHome, { log });

    const models = await provider(accountHome).fetchModelCatalogOneShot(root);

    expect(models.map((model) => model.id)).toEqual(["synthetic-model"]);
    const request = readLog(log).find((entry) => entry.method === "model/list");
    expect(request?.codexHome).toBe(accountHome);
  });

  it("real account launches inherit the login environment while retargeting only CODEX_HOME", () => {
    const root = tmp();
    const executable = join(root, "codex.exe");
    const defaultHome = join(root, "default-home");
    const accountHome = join(root, "account-home");
    process.env.TIVANO_PLAN_PROBE_LOGIN_ENV = "synthetic-present";
    const created = new CodexAppServerProvider({
      config: {
        mode: "real",
        executable,
        codexHome: defaultHome,
        codexHomeId: defaultHome,
        args: ["app-server"],
        env: { CODEX_HOME: defaultHome },
        treeCapability: { supported: false, platform: "win32", reason: "test" },
      },
      lookupBinding: () => undefined,
      bindThread: async () => {},
      codexHomeForLaunch: () => accountHome,
    });
    providers.push(created);

    const spec = created.buildSpec(root);

    expect(spec.env?.CODEX_HOME).toBe(accountHome);
    expect(spec.env?.TIVANO_PLAN_PROBE_LOGIN_ENV).toBe("synthetic-present");
    const pathValue = spec.env?.PATH ?? spec.env?.Path ?? "";
    expect(pathValue.split(delimiter)[0]).toBe(dirname(executable));
  });

  it("keeps lightweight one-shot argv and account home routing distinct from regular launches", () => {
    const p = provider();
    const accountHome = join(tmp(), "account-home");
    const oneShot = p.buildSpec(tmp(), { lightweight: true, codexHome: accountHome });
    expect(oneShot.env?.CODEX_HOME).toBe(accountHome);
    expect(oneShot.args).toContain("features.plugins=false");
    expect(oneShot.args).toContain("features.apps=false");
    expect(oneShot.args).toContain("analytics.enabled=false");

    const regular = p.buildSpec(tmp());
    expect(regular.env?.CODEX_HOME).not.toBe(accountHome);
    expect(regular.args).not.toContain("features.plugins=false");
  });
});