// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Tests for the v3.4.0 ProviderAccounts/ProviderAccountStore port. All
// credentials, homes and CLI results are synthetic; no real CLI or network runs.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { CodexAccountsManager, type CodexAccountProbe } from "../src/main/codexAccounts";
import { ProviderAccountStore } from "../src/main/providerAccountStore";
import type { PlanLimits } from "../src/shared/planLimits";
import type { ProviderAccount } from "../src/shared/providerAccounts";

const roots: string[] = [];

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "tivano-provider-accounts-"));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function base64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function writeAuth(home: string, email: string, accountID: string, plan = "pro"): void {
  mkdirSync(home, { recursive: true });
  const payload = base64url({
    email,
    "https://api.openai.com/auth": {
      chatgpt_account_id: accountID,
      chatgpt_user_id: `user-${accountID}`,
      chatgpt_plan_type: plan,
    },
  });
  writeFileSync(join(home, "auth.json"), JSON.stringify({
    tokens: { id_token: `synthetic.${payload}.signature` },
  }), "utf8");
}

function usableLimits(percent: number): PlanLimits {
  return {
    planName: "Pro 20x",
    windows: [{
      id: "codex-primary",
      title: "5-hour limit",
      percent,
      resetsAt: Date.now() + 3_600_000,
      kind: "quota",
    }],
  };
}

function fixture() {
  const dir = root();
  const dataRoot = join(dir, "data");
  const userHome = join(dir, "user");
  const defaultHome = join(dir, "default-codex");
  mkdirSync(defaultHome, { recursive: true });
  const store = new ProviderAccountStore(dataRoot, { userHome });
  return { dir, dataRoot, userHome, defaultHome, store };
}

describe("ProviderAccountStore", () => {
  it("persists the account book atomically and recovers cleanly from a corrupt file", () => {
    const { store } = fixture();
    const account: ProviderAccount = {
      id: randomUUID(),
      provider: "codex",
      addedAt: 1234,
      email: "one@example.test",
    };
    expect(store.save({ accounts: [account], active: { codex: account.id }, switchModes: { codex: "automatic" } })).toBe(true);
    expect(store.load().accounts).toEqual([account]);
    expect(store.load().switchModes.codex).toBe("automatic");

    writeFileSync(store.file, '{"accounts":[', "utf8");
    expect(store.load()).toEqual({ accounts: [], active: {}, switchModes: {} });
  });

  it("parses Codex auth identity and deduplicates import candidates by account identity", () => {
    const { store, userHome, defaultHome } = fixture();
    const switcherAccount = join(userHome, "AppData", "Roaming", "Codex Account Switcher", "accounts", "work");
    const legacy = join(defaultHome, "accounts");
    writeAuth(switcherAccount, "work@example.test", "acct-work");
    writeAuth(legacy, "work@example.test", "acct-work");
    writeFileSync(join(legacy, "work.auth.json"), readFileSync(join(switcherAccount, "auth.json")));

    expect(store.codexIdentity(switcherAccount)).toMatchObject({
      email: "work@example.test",
      accountID: "acct-work",
      userID: "user-acct-work",
      plan: "pro",
    });
    const candidates = store.codexImportCandidates(defaultHome);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.identity.accountID).toBe("acct-work");
  });

  it("creates isolated homes without copying auth.json and refuses removal outside the owned root", () => {
    const { store, defaultHome, dir } = fixture();
    writeAuth(defaultHome, "default@example.test", "acct-default");
    writeFileSync(join(defaultHome, "config.toml"), "model = 'synthetic'\n", "utf8");
    const id = randomUUID();
    const home = store.makeHome(id, defaultHome);

    expect(home).not.toBe(defaultHome);
    expect(existsSync(join(home, "auth.json"))).toBe(false);
    expect(readFileSync(join(home, "config.toml"), "utf8")).toContain("synthetic");

    const outside = join(dir, "outside");
    mkdirSync(outside, { recursive: true });
    store.removeHome(outside);
    expect(existsSync(outside)).toBe(true);
    store.removeHome(home);
    expect(existsSync(home)).toBe(false);
  });
});

describe("CodexAccountsManager", () => {
  it("adds an account through an isolated home, records identity, and keeps sign-in output main-side", async () => {
    const { store, defaultHome } = fixture();
    const cliCalls: Array<{ args: readonly string[]; home: string }> = [];
    const probe: CodexAccountProbe = {
      async authStatus(home) {
        const identity = store.codexIdentity(home);
        return identity ? { kind: "signedIn", ...(identity.email ? { email: identity.email } : {}) } : { kind: "signedOut" };
      },
      async readPlanLimits() {
        return usableLimits(12);
      },
    };
    const manager = new CodexAccountsManager({
      store,
      defaultHome,
      probe,
      async runCli(args, home) {
        cliCalls.push({ args, home });
        writeAuth(home, "new@example.test", "acct-new");
        return { code: 0, stdout: "", stderr: "" };
      },
    });

    const error = await manager.addAccount();
    expect(error).toBeNull();
    const accounts = manager.accounts();
    expect(accounts).toHaveLength(2);
    const added = accounts.find((account) => account.home !== undefined);
    expect(added).toBeDefined();
    expect(added?.home).not.toBe(defaultHome);
    expect(cliCalls).toEqual([{ args: ["login"], home: added!.home! }]);
    expect(added?.email).toBe("new@example.test");
    const snapshot = manager.snapshot();
    expect(snapshot.accounts.some((account) => account.isDefault)).toBe(true);
    expect(snapshot.accounts.find((account) => account.id === added!.id)).toMatchObject({ isDefault: false });
    expect(snapshot.states[added!.id]?.auth).toEqual({ kind: "signedIn", email: "new@example.test" });
    expect(snapshot.states[added!.id]?.limits?.windows[0]?.percent).toBe(12);
  });

  it("discards a failed added account only after the book mutation succeeds", async () => {
    const { store, defaultHome } = fixture();
    let cliHome = "";
    let claudeWritten = false;
    const claudeAccount: ProviderAccount = {
      id: randomUUID(),
      provider: "claude",
      addedAt: 2,
      claudeIdentity: {
        accountID: "claude-account",
        organizationID: "claude-org",
        email: "claude@example.test",
      },
    };
    const manager = new CodexAccountsManager({
      store,
      defaultHome,
      async runCli(_args, home) {
        cliHome = home;
        if (!claudeWritten) {
          claudeWritten = true;
          const disk = store.load();
          store.save({
            accounts: [...disk.accounts, claudeAccount],
            active: { ...disk.active, claude: claudeAccount.id },
            switchModes: { ...disk.switchModes, claude: "manual" },
          });
        }
        return { code: 1, stdout: "", stderr: `synthetic sign-in failure at ${home}\\auth.json` };
      },
    });

    const error = await manager.addAccount();
    expect(error).toContain("synthetic sign-in failure");
    expect(error).not.toContain(cliHome);
    expect(error).not.toContain("auth.json");
    expect(manager.accounts()).toHaveLength(1);
    const after = store.load();
    expect(after.accounts.filter((account) => account.provider === "codex")).toHaveLength(1);
    expect(after.accounts.some((account) => account.provider === "claude" && account.id === claudeAccount.id)).toBe(true);
    expect(after.active.claude).toBe(claudeAccount.id);
    expect(after.switchModes.claude).toBe("manual");
  });

  it("preserves independently written Claude rows when removing a Codex account", async () => {
    const { store, defaultHome } = fixture();
    const codexId = randomUUID();
    const codexAccount: ProviderAccount = {
      id: codexId,
      provider: "codex",
      home: store.makeHome(codexId, defaultHome),
      addedAt: 1,
    };
    store.save({ accounts: [codexAccount], active: { codex: codexId }, switchModes: {} });
    const manager = new CodexAccountsManager({ store, defaultHome });
    const claudeAccount: ProviderAccount = {
      id: randomUUID(),
      provider: "claude",
      addedAt: 2,
      claudeIdentity: {
        accountID: "claude-account",
        organizationID: "claude-org",
        email: "claude@example.test",
      },
    };
    const disk = store.load();
    store.save({
      accounts: [...disk.accounts, claudeAccount],
      active: { ...disk.active, claude: claudeAccount.id },
      switchModes: { ...disk.switchModes, claude: "manual" },
    });

    await manager.remove(codexId);

    const after = store.load();
    expect(after.accounts.some((account) => account.id === codexId)).toBe(false);
    expect(after.accounts.some((account) => account.provider === "claude" && account.id === claudeAccount.id)).toBe(true);
    expect(after.active.claude).toBe(claudeAccount.id);
    expect(after.switchModes.claude).toBe("manual");
  });

  it("does not let a stale clean usage read clear a newer exhaustion stop", () => {
    const { store, defaultHome } = fixture();
    let now = 10_000;
    const manager = new CodexAccountsManager({ store, defaultHome, now: () => now });
    const account = manager.accounts()[0]!;
    manager.noteLimit(account.id, 20_000);
    expect(manager.isExhausted(account.id)).toBe(true);

    manager.receiveLimits(usableLimits(3), account.id, 9_999);
    expect(manager.isExhausted(account.id)).toBe(true);
    manager.receiveLimits(usableLimits(3), account.id, 10_001);
    expect(manager.isExhausted(account.id)).toBe(false);
  });

  it("chooses the usable account with the lowest peak quota for automatic switching", async () => {
    const { store, defaultHome } = fixture();
    const firstHome = store.makeHome(randomUUID(), defaultHome);
    const secondHome = store.makeHome(randomUUID(), defaultHome);
    const first: ProviderAccount = { id: randomUUID(), provider: "codex", home: firstHome, addedAt: 1 };
    const second: ProviderAccount = { id: randomUUID(), provider: "codex", home: secondHome, addedAt: 2 };
    store.save({ accounts: [first, second], active: {}, switchModes: {} });
    const usage = new Map([
      [defaultHome, usableLimits(90)],
      [firstHome, usableLimits(30)],
      [secondHome, usableLimits(10)],
    ]);
    const probe: CodexAccountProbe = {
      async authStatus() { return { kind: "signedIn", email: "synthetic@example.test" }; },
      async readPlanLimits(home) { return usage.get(home) ?? usableLimits(100); },
    };
    const manager = new CodexAccountsManager({ store, defaultHome, probe });
    await manager.refreshAll(true);

    const fallbackDefault = manager.accounts()[0]!;
    expect(manager.nextAccount(fallbackDefault.id)?.id).toBe(second.id);
    expect(manager.isUsable(second.id)).toBe(true);
  });

  it("marks an expired-login account signed out and excludes it from automatic switching", async () => {
    const { store, defaultHome } = fixture();
    const expiredHome = store.makeHome(randomUUID(), defaultHome);
    const expired: ProviderAccount = { id: randomUUID(), provider: "codex", home: expiredHome, addedAt: 1 };
    store.save({ accounts: [expired], active: {}, switchModes: {} });
    const probe: CodexAccountProbe = {
      async authStatus() { return { kind: "signedIn", email: "synthetic@example.test" }; },
      async readPlanLimits(home) {
        if (home === expiredHome) {
          return {
            windows: [],
            problem: "Codex's stored login has expired. Run `codex login` in a terminal, then check again.",
            problemKind: "authentication",
          };
        }
        return usableLimits(20);
      },
    };
    const manager = new CodexAccountsManager({ store, defaultHome, probe });
    await manager.refreshAll(true);

    const fallbackDefault = manager.accounts()[0]!;
    expect(manager.snapshot().states[expired.id]?.auth).toEqual({ kind: "signedOut" });
    expect(manager.isUsable(expired.id)).toBe(false);
    expect(manager.nextAccount(fallbackDefault.id)).toBeNull();
  });

  it("preserves independently written Claude rows when Codex later mutates the shared book", () => {
    const { store, defaultHome } = fixture();
    const manager = new CodexAccountsManager({ store, defaultHome });
    const claudeAccount: ProviderAccount = {
      id: randomUUID(),
      provider: "claude",
      addedAt: 2,
      claudeIdentity: {
        accountID: "claude-account",
        organizationID: "claude-org",
        email: "claude@example.test",
      },
    };
    const disk = store.load();
    store.save({
      accounts: [...disk.accounts, claudeAccount],
      active: { ...disk.active, claude: claudeAccount.id },
      switchModes: { ...disk.switchModes, claude: "manual" },
    });

    manager.setSwitchMode("automatic");

    const after = store.load();
    expect(after.accounts.some((account) => account.provider === "claude" && account.id === claudeAccount.id)).toBe(true);
    expect(after.active.claude).toBe(claudeAccount.id);
    expect(after.switchModes.claude).toBe("manual");
    expect(after.switchModes.codex).toBe("automatic");
  });

  it("serializes only opaque account DTOs and redacts credential or executable paths", async () => {
    const { store, defaultHome, userHome } = fixture();
    const isolatedHome = store.makeHome(randomUUID(), defaultHome);
    const account: ProviderAccount = { id: randomUUID(), provider: "codex", home: isolatedHome, addedAt: 1 };
    store.save({ accounts: [account], active: { codex: account.id }, switchModes: {} });
    const importHome = join(userHome, "AppData", "Roaming", "Codex Account Switcher", "accounts", "imported");
    writeAuth(importHome, "imported@example.test", "acct-imported");
    const probe: CodexAccountProbe = {
      async authStatus() { return { kind: "signedIn", email: "synthetic@example.test" }; },
      async readPlanLimits(home) {
        throw new Error(`spawn ${win32.normalize("C:/synthetic/codex.exe")} ENOENT while reading ${join(home, "auth.json")}`);
      },
    };
    const manager = new CodexAccountsManager({ store, defaultHome, probe });
    expect(manager.importCandidates()).toHaveLength(1);
    await manager.refreshAccount(account.id, true);

    const snapshot = manager.snapshot();
    const strings: string[] = [];
    const collect = (value: unknown): void => {
      if (typeof value === "string") strings.push(value);
      else if (Array.isArray(value)) value.forEach(collect);
      else if (typeof value === "object" && value !== null) Object.values(value).forEach(collect);
    };
    collect(snapshot);
    const exposedText = strings.join("\n");
    expect(exposedText).not.toContain(isolatedHome);
    expect(exposedText).not.toContain(importHome);
    expect(exposedText).not.toContain(win32.normalize("C:/synthetic/codex.exe"));
    expect(exposedText).not.toContain("auth.json");
    expect(snapshot.accounts.find((entry) => entry.id === account.id)).toMatchObject({ id: account.id });
    expect(snapshot.accounts.find((entry) => entry.id === account.id)).not.toHaveProperty("home");
    expect(snapshot.importCandidates[0]?.id).toMatch(/^[0-9a-f]{32}$/);
    expect(snapshot.importCandidates[0]).not.toHaveProperty("authPath");
    expect(snapshot.states[account.id]?.problem).toContain("[account data]");
  });
});
