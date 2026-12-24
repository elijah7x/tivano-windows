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
  it("exposes and refreshes only the external CLI default account, never legacy managed rows", async () => {
    const { store, defaultHome } = fixture();
    writeAuth(defaultHome, "default@example.test", "acct-default", "pro");
    const managed: ProviderAccount = {
      id: randomUUID(),
      provider: "codex",
      addedAt: 1,
      home: win32.normalize("C:/legacy/managed-codex"),
      email: "legacy@example.test",
    };
    expect(store.save({ accounts: [managed], active: { codex: managed.id }, switchModes: { codex: "automatic" } })).toBe(true);
    const probedHomes: string[] = [];
    const probe: CodexAccountProbe = {
      authStatus: async (home) => { probedHomes.push(`auth:${home}`); return { kind: "signedIn", email: "default@example.test" }; },
      readPlanLimits: async (home) => { probedHomes.push(`limits:${home}`); return usableLimits(42); },
    };
    const manager = new CodexAccountsManager({ store, defaultHome, probe });
    await manager.refreshAll(true);
    const snapshot = manager.snapshot();
    expect(snapshot.accounts).toHaveLength(1);
    expect(snapshot.accounts[0]).toMatchObject({ isDefault: true, email: "default@example.test", accountID: "acct-default", plan: "pro" });
    expect(Object.prototype.hasOwnProperty.call(snapshot.accounts[0] ?? {}, "home")).toBe(false);
    expect(snapshot.activeAccountId).toBe(snapshot.accounts[0]?.id);
    expect(snapshot.switchMode).toBe("manual");
    expect(snapshot.importCandidates).toEqual([]);
    expect(Object.keys(snapshot.states)).toEqual([snapshot.accounts[0]!.id]);
    expect(snapshot.states[snapshot.accounts[0]!.id]?.limits?.windows[0]?.percent).toBe(42);
    expect(probedHomes).toEqual([`auth:${defaultHome}`, `limits:${defaultHome}`]);
    expect(manager.activeHome()).toBe(defaultHome);
  });

  it("discards an in-flight usage read when the external CLI account changes before publication", async () => {
    const { store, defaultHome } = fixture();
    writeAuth(defaultHome, "one@example.test", "acct-one");
    let finishRead!: (limits: PlanLimits) => void;
    const read = new Promise<PlanLimits>((resolve) => { finishRead = resolve; });
    const probe: CodexAccountProbe = {
      authStatus: async () => ({ kind: "signedIn", email: "one@example.test" }),
      readPlanLimits: () => read,
    };
    const manager = new CodexAccountsManager({ store, defaultHome, probe });
    const active = manager.activeAccount()!;
    const pending = manager.refreshAccount(active.id, true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    writeAuth(defaultHome, "two@example.test", "acct-two");
    finishRead(usableLimits(77));
    await expect(pending).resolves.toBeNull();
    expect(manager.snapshot().states[active.id]?.limits).toBeUndefined();
  });

  it("keeps import discovery retired even when another tool's account files exist", () => {
    const { store, defaultHome, userHome } = fixture();
    const switcherAccount = join(userHome, "AppData", "Roaming", "Codex Account Switcher", "accounts", "work");
    writeAuth(switcherAccount, "work@example.test", "acct-work");
    expect(store.codexImportCandidates(defaultHome)).toHaveLength(1); // store parser compatibility only
    const manager = new CodexAccountsManager({ store, defaultHome });
    manager.importCandidates();
    expect(manager.snapshot().importCandidates).toEqual([]);
  });
});
