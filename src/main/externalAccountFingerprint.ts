// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-25.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// External CLI account fingerprints translated from Tivano for macOS v3.5.1
// (3a5aed4f306ca57c5dbfa5cc364acc53d78a9e7b):
//   Tivano/Services/Providers/ExternalAccountFingerprint.swift
// The fingerprint observes account metadata only. It never returns token or
// API-key material; API-key auth is represented by a one-way digest prefix.

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const normalized = part.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - part.length % 4) % 4);
    return record(JSON.parse(Buffer.from(normalized, "base64").toString("utf8")));
  } catch {
    return null;
  }
}

function readJson(path: string): Record<string, unknown> | null | "missing" {
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size > 1024 * 1024) return null;
    return record(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "ENOENT" ? "missing" : null;
  }
}

/** Frozen codexFingerprint(from:). `none` is a signed-out but readable state;
 *  undefined means the metadata cannot be trusted at all. */
export function codexAccountFingerprintFromJson(data: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return undefined;
  }
  const root = record(parsed);
  if (!root) return undefined;
  const tokens = record(root.tokens);
  const account = text(tokens?.account_id);
  const idToken = text(tokens?.id_token);
  if (idToken) {
    const claims = decodeJwtPayload(idToken);
    if (claims) {
      const auth = record(claims["https://api.openai.com/auth"]);
      const accountID = account || text(auth?.chatgpt_account_id);
      const userID = text(auth?.chatgpt_user_id) || text(auth?.user_id);
      const email = text(claims.email).toLowerCase();
      const plan = text(auth?.chatgpt_plan_type);
      return `oauth:${accountID}|${userID}|${email}|${plan}`;
    }
  }
  if (account) return `oauth:${account}|||`;
  const key = text(root.OPENAI_API_KEY);
  if (text(root.auth_mode) !== "apikey" && !key) return undefined;
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 16);
  return `apikey:${digest}`;
}

/** Frozen claudeFingerprint(from:). */
export function claudeAccountFingerprintFromJson(data: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    return undefined;
  }
  const root = record(parsed);
  if (!root) return undefined;
  const oauth = record(root.oauthAccount);
  const account = text(oauth?.accountUuid);
  const organization = text(oauth?.organizationUuid);
  const email = text(oauth?.emailAddress).toLowerCase();
  if (!account && !organization && !email) return "none";
  return `oauth:${account}|${organization}|${email}`;
}

/** Metadata fingerprint for the provider's external CLI home. Missing files
 *  are a stable signed-out state; unreadable/malformed files are unknown. */
export function externalAccountFingerprint(provider: "codex" | "claude", home: string): string | undefined {
  const path = join(home, provider === "codex" ? "auth.json" : ".claude.json");
  const json = readJson(path);
  if (json === "missing") return "none";
  if (!json) return undefined;
  const raw = JSON.stringify(json);
  return provider === "codex" ? codexAccountFingerprintFromJson(raw) : claudeAccountFingerprintFromJson(raw);
}

/** Persisted bindings carry only equality material, never the email/user IDs
 *  embedded in the upstream comparison string. */
export function externalAccountFingerprintKey(provider: "codex" | "claude", home: string): string | undefined {
  const fingerprint = externalAccountFingerprint(provider, home);
  return fingerprint === undefined ? undefined : createHash("sha256").update(fingerprint).digest("hex");
}
