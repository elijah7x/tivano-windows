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
  it("exposes and refreshes only the external CLI default account", async () => {
    const h = harness();
    const home = h.manager.activeHome();
    writeLogin(home, { account: "acct-default", org: "org-1", email: "a@example.com" });
    writeFileSync(join(h.userHome, ".claude.json"), readFileSync(join(home, ".claude.json"), "utf8"));
    await h.manager.refreshAll(true);
    const snapshot = h.manager.snapshot();
    expect(snapshot.accounts).toHaveLength(1);
    expect(snapshot.accounts[0]).toMatchObject({ isDefault: true });
    expect(Object.prototype.hasOwnProperty.call(snapshot.accounts[0] ?? {}, "home")).toBe(false);
    expect(snapshot.activeAccountId).toBe(snapshot.accounts[0]?.id);
    expect(snapshot.switchMode).toBe("manual");
    expect(snapshot.importCandidates).toEqual([]);
    expect(Object.keys(snapshot.states)).toEqual([snapshot.accounts[0]!.id]);
    const state = snapshot.states[snapshot.accounts[0]!.id];
    expect(state?.auth).toMatchObject({ kind: "signedIn", email: "a@example.com" });
    expect(state?.limits?.windows.map((window) => window.percent)).toEqual([42, 10, 3]);
    expect(JSON.stringify(snapshot)).not.toContain(home);
    expect(JSON.stringify(snapshot)).not.toContain("synthetic-token");
  });

  it("account selection calls cannot move activation away from the external default login", () => {
    const h = harness();
    const active = h.manager.activeAccount()!;
    const foreignId = "00000000-0000-4000-8000-000000000000";
    h.manager.use(foreignId);
    expect(h.manager.activeAccount()?.id).toBe(active.id);
    h.manager.use(active.id);
    expect(h.manager.activeAccount()?.id).toBe(active.id);
    expect(h.manager.activeHome()).toBe(join(h.userHome, ".claude"));
  });

  it("discards an in-flight usage read when the external Claude login changes before publication", async () => {
    let releaseUsage!: (value: { status: number; body: string }) => void;
    const usagePromise = new Promise<{ status: number; body: string }>((resolve) => { releaseUsage = resolve; });
    const dir = root();
    const userHome = join(dir, "user");
    const data = join(dir, "data");
    mkdirSync(userHome, { recursive: true });
    const store = new ProviderAccountStore(data, { userHome });
    const manager = new ClaudeAccountsManager({
      store,
      defaultHome: join(userHome, ".claude"),
      runCli: fakeCli([], writeLogin, []),
      fetchUsage: () => usagePromise,
    });
    const home = manager.activeHome();
    writeLogin(home, { account: "acct-one", org: "org-one", email: "one@example.com" });
    const active = manager.activeAccount()!;
    const pending = manager.refreshAccount(active.id, true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    writeLogin(home, { account: "acct-two", org: "org-two", email: "two@example.com" });
    releaseUsage({ status: 200, body: JSON.stringify({ limits: [{ kind: "session", percent: 42 }] }) });
    await pending;
    expect(manager.snapshot().states[active.id]?.limits).toBeUndefined();
  });
});
