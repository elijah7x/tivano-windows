// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Claude provider-account tests: fake official-CLI peer only. No real CLI,
// credential, user profile, or network access is used.

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ClaudeAccountsManager, type ClaudeCliResult } from "../src/main/claudeAccounts";
import { retargetClaudeEnvForAccount } from "../src/main/claudeRuntimeConfig";
import { ProviderAccountStore } from "../src/main/providerAccountStore";
import { claudePlanName, parseClaudeUsage } from "../src/shared/planLimits";

const roots: string[] = [];
function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "tivano-claude-accounts-"));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function writeLogin(home: string, identity = { account: "acct-1", org: "org-1", email: "a@example.com" }): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, ".credentials.json"), JSON.stringify({
    claudeAiOauth: {
      accessToken: "synthetic-token",
      refreshToken: "synthetic-refresh",
      expiresAt: Date.now() + 3_600_000,
      subscriptionType: "max",
      rateLimitTier: "default_claude_max_20x",
    },
  }), { mode: 0o600 });
  writeFileSync(join(home, ".claude.json"), JSON.stringify({
    oauthAccount: {
      accountUuid: identity.account,
      organizationUuid: identity.org,
      emailAddress: identity.email,
      organizationName: "Synthetic Org",
    },
  }));
}

function fakeCli(writes: string[], loginResult: (home: string) => void = writeLogin, cwds?: string[]) {
  return async (args: readonly string[], home: string, _timeoutMs: number, cwd?: string): Promise<ClaudeCliResult> => {
    writes.push(args.join(" "));
    cwds?.push(cwd ?? "");
    if (args[0] === "auth" && args[1] === "login") {
      loginResult(home);
      return { code: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "auth" && args[1] === "logout") return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "--version") return { code: 0, stdout: "claude 2.1.7\n", stderr: "" };
    if (args.includes("auth") && args.includes("status")) {
      return {
        code: 0,
        stdout: JSON.stringify({
          loggedIn: true,
          authMethod: "claude.ai",
          configDirectory: home,
          orgId: "org-1",
          email: "a@example.com",
        }),
        stderr: "",
      };
    }
    return { code: 1, stdout: "", stderr: "unexpected fake cli call" };
  };
}

function harness(now?: () => number) {
  const dir = root();
  const userHome = join(dir, "user");
  const data = join(dir, "data");
  mkdirSync(userHome, { recursive: true });
  const store = new ProviderAccountStore(data, { userHome });
  const calls: string[] = [];
  const cwds: string[] = [];
  const manager = new ClaudeAccountsManager({
    store,
    defaultHome: join(userHome, ".claude"),
    runCli: fakeCli(calls, writeLogin, cwds),
    ...(now ? { now } : {}),
    fetchUsage: async (token, version) => {
      expect(token).toBe("synthetic-token");
      expect(version).toBe("2.1.7");
      return {
        status: 200,
        body: JSON.stringify({
          limits: [
            { kind: "session", percent: 42, resets_at: "2027-01-01T00:00:00.123456Z" },
            { kind: "weekly_all", percent: 10, resets_at: "2027-01-07T00:00:00Z" },
          ],
          extra_usage: { is_enabled: true, utilization: 3 },
        }),
      };
    },
  });
  return { manager, store, userHome, data, calls, cwds };
}

describe("ClaudeAccountsManager", () => {
  it("creates a managed home, verifies sign-in identity, and exposes only renderer-safe state", async () => {
    const h = harness();
    const error = await h.manager.addAccount();
    expect(error).toBeUndefined();
    const accounts = h.manager.accounts().filter((account) => account.home);
    expect(accounts).toHaveLength(1);
    const account = accounts[0]!;
    expect(account.claudeIdentity).toEqual({ accountID: "acct-1", organizationID: "org-1", email: "a@example.com" });
    expect(account.email).toBe("a@example.com");
    expect(account.organizationName).toBe("Synthetic Org");
    expect(account.claudeImportPending).toBe(false);
    expect(account.claudeCleanupRequired).toBe(false);
    expect(h.calls.some((args) => args === "auth login")).toBe(true);
    expect(h.calls.some((args) => args === "--setting-sources user,project,local auth status")).toBe(true);

    const snapshot = h.manager.snapshot();
    expect(snapshot.accounts.find((row) => row.id === account.id)).toMatchObject({
      email: "a@example.com",
      isDefault: false,
    });
    expect(JSON.stringify(snapshot)).not.toContain(account.home!);
    expect(snapshot.switchMode).toBe("manual");
    expect(snapshot.importCandidates).toEqual([]);
  });

  it("rejects a duplicate verified Claude identity and removes a failed first activation", async () => {
    const h = harness();
    expect(await h.manager.addAccount()).toBeUndefined();
    expect(await h.manager.addAccount()).toBe("This Claude account is already added.");
    expect(h.manager.accounts().filter((account) => account.home)).toHaveLength(1);
  });

  it("uses the launch workspace when checking Claude authentication settings", async () => {
    let now = 1_000_000;
    const h = harness(() => now);
    expect(await h.manager.addAccount()).toBeUndefined();
    const account = h.manager.accounts().find((row) => row.home)!;

    const cleanWs = join(root(), "clean-workspace");
    mkdirSync(cleanWs, { recursive: true });
    now += 300_001;
    await expect(h.manager.validateAccountForLaunch(account.id, account.claudeIdentity, cleanWs)).resolves.toEqual(account.claudeIdentity);
    expect(h.cwds.at(-1)).toBe(cleanWs);

    const ws = join(root(), "workspace");
    mkdirSync(join(ws, ".claude"), { recursive: true });
    writeFileSync(join(ws, ".claude", "settings.local.json"), JSON.stringify({
      env: { ANTHROPIC_API_KEY: "synthetic-override" },
    }));
    await expect(h.manager.validateAccountForLaunch(account.id, account.claudeIdentity, ws)).rejects.toThrow(
      "Claude authentication settings conflict with this chat's account.",
    );
  });

  it("manual selection is durable and managed launch environments strip auth overrides", async () => {
    const h = harness();
    expect(await h.manager.addAccount()).toBeUndefined();
    const managed = h.manager.accounts().find((account) => account.home)!;
    h.manager.use(managed.id);
    expect(h.manager.activeAccount()?.id).toBe(managed.id);
    expect(h.manager.activeHome()).toBe(managed.home);
    const reloaded = new ClaudeAccountsManager({ store: h.store, defaultHome: join(h.userHome, ".claude") });
    expect(reloaded.activeAccount()?.id).toBe(managed.id);

    const env = retargetClaudeEnvForAccount({
      CLAUDE_CONFIG_DIR: join(h.userHome, ".claude"),
      ANTHROPIC_API_KEY: "secret",
      CLAUDE_CODE_OAUTH_TOKEN: "secret",
      CLAUDE_CODE_USE_BEDROCK: "1",
      PATH: "bin",
    }, managed.home!, true);
    expect(env.CLAUDE_CONFIG_DIR).toBe(managed.home);
    expect(env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe(managed.home);
    expect(env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBe("1");
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(env.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
    expect(env.PATH).toBe("bin");
  });

  it("reads Claude plan windows through the injected bounded usage endpoint", async () => {
    const h = harness();
    expect(await h.manager.addAccount()).toBeUndefined();
    const account = h.manager.accounts().find((row) => row.home)!;
    const limits = await h.manager.readPlanLimits(account);
    expect(limits.problem).toBeUndefined();
    expect(limits.planName).toBe("Max (20x)");
    expect(limits.windows.map((window) => [window.id, window.title, window.percent])).toEqual([
      ["session-0", "5-hour limit", 42],
      ["weekly_all-1", "Weekly · all models", 10],
      ["extra-usage", "Extra usage", 3],
    ]);
    expect(limits.windows[0]!.resetsAt).toBe(Date.parse("2027-01-01T00:00:00Z"));
  });

  it("treats expired CLI-owned credentials as temporarily unavailable without refreshing them", async () => {
    const h = harness();
    expect(await h.manager.addAccount()).toBeUndefined();
    const account = h.manager.accounts().find((row) => row.home)!;
    const file = join(account.home!, ".credentials.json");
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { claudeAiOauth: { expiresAt: number } };
    parsed.claudeAiOauth.expiresAt = Date.now() - 1;
    writeFileSync(file, JSON.stringify(parsed));
    const limits = await h.manager.readPlanLimits(account);
    expect(limits.problemKind).toBe("unavailable");
    expect(limits.problem).toContain("official CLI refresh");
  });

  it("busy provider processes block removal until they end", async () => {
    const h = harness();
    expect(await h.manager.addAccount()).toBeUndefined();
    const account = h.manager.accounts().find((row) => row.home)!;
    h.manager.beginProcess(account.id);
    expect(await h.manager.remove(account.id)).toBe("This account is busy. Wait for its sessions and account checks to finish.");
    h.manager.endProcess(account.id);
    expect(await h.manager.remove(account.id)).toBeUndefined();
    expect(h.manager.account(account.id)).toBeUndefined();
  });

  it("parses legacy top-level Claude usage and plan multiplier wording", () => {
    const parsed = parseClaudeUsage({
      five_hour: { utilization: 55, resets_at: "2027-01-01T01:02:03.999999Z" },
      seven_day: { utilization: 12, resets_at: "2027-01-08T01:02:03Z" },
    }, claudePlanName("pro", "default_claude_pro_5x"));
    expect(parsed?.planName).toBe("Pro (5x)");
    expect(parsed?.windows.map((window) => [window.id, window.percent])).toEqual([
      ["five_hour", 55],
      ["seven_day", 12],
    ]);
    expect(parsed?.windows[0]?.resetsAt).toBe(Date.parse("2027-01-01T01:02:03Z"));
  });
});
