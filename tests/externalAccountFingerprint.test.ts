// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-25.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-100 external account fingerprint tests with synthetic metadata only.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  claudeAccountFingerprintFromJson,
  codexAccountFingerprintFromJson,
  externalAccountFingerprintKey,
} from "../src/main/externalAccountFingerprint";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function jwt(payload: Record<string, unknown>): string {
  const part = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `head.${part}.sig`;
}

describe("external account fingerprints", () => {
  it("uses OAuth account/user/email/plan metadata for Codex without exposing tokens", () => {
    const token = jwt({
      email: "Person@Example.Test",
      "https://api.openai.com/auth": { chatgpt_account_id: "acct", chatgpt_user_id: "user", chatgpt_plan_type: "pro" },
    });
    const fp = codexAccountFingerprintFromJson(JSON.stringify({ tokens: { account_id: "acct", id_token: token, access_token: "secret-token" } }));
    expect(fp).toBe("oauth:acct|user|person@example.test|pro");
    expect(fp).not.toContain("secret-token");
  });

  it("digests API-key identity and never returns the key", () => {
    const fp = codexAccountFingerprintFromJson(JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "sk-synthetic-secret" }));
    expect(fp).toMatch(/^apikey:[0-9a-f]{16}$/);
    expect(fp).not.toContain("sk-synthetic-secret");
  });

  it("uses Claude account, organization and lowercase email metadata", () => {
    expect(claudeAccountFingerprintFromJson(JSON.stringify({
      oauthAccount: { accountUuid: "acct", organizationUuid: "org", emailAddress: "Person@Example.Test" },
    }))).toBe("oauth:acct|org|person@example.test");
    expect(claudeAccountFingerprintFromJson(JSON.stringify({}))).toBe("none");
  });

  it("missing external files are a stable signed-out key and changes alter the persisted key", () => {
    const dir = mkdtempSync(join(tmpdir(), "tivano-external-account-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const missing = externalAccountFingerprintKey("claude", dir);
    expect(missing).toMatch(/^[0-9a-f]{64}$/);
    writeFileSync(join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "a", organizationUuid: "o", emailAddress: "a@example.test" } }));
    const first = externalAccountFingerprintKey("claude", dir);
    writeFileSync(join(dir, ".claude.json"), JSON.stringify({ oauthAccount: { accountUuid: "b", organizationUuid: "o", emailAddress: "b@example.test" } }));
    const second = externalAccountFingerprintKey("claude", dir);
    expect(first).not.toBe(missing);
    expect(second).not.toBe(first);
  });
});
