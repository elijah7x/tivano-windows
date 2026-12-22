// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Provider-account persistence and Codex credential identity/import helpers,
// translated from Tivano for macOS v3.4.0
// (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Services/Providers/ProviderAccountStore.swift
// Windows adaptation: account homes live beneath the app data root and shared
// Codex session folders are directory junctions when the filesystem permits
// them. Writes are staged and atomically renamed with user-only permissions
// requested on filesystems that honor POSIX mode bits.

import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  emptyProviderAccountBook,
  type CodexImportCandidateView,
  type ProviderAccount,
  type ProviderAccountBookData,
} from "../shared/providerAccounts";

export interface CodexIdentity {
  email?: string | undefined;
  accountID?: string | undefined;
  userID?: string | undefined;
  plan?: string | undefined;
}

export interface CodexImportCandidate extends CodexImportCandidateView {
  /** Main-only source credential location; never serialized into a snapshot. */
  authPath: string;
  identity: CodexIdentity;
}

interface FileFingerprint {
  path: string;
  size: number;
  mtimeMs: number;
  ino: number;
  dev: number;
}

function fingerprint(path: string): FileFingerprint | null {
  try {
    const st = statSync(path);
    if (!st.isFile()) return null;
    return { path, size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, dev: st.dev };
  } catch {
    return null;
  }
}

function sameFingerprint(a: FileFingerprint, b: FileFingerprint): boolean {
  return a.path === b.path && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino && a.dev === b.dev;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function cleanId(value: unknown): string | undefined {
  const text = cleanString(value);
  return text && /^[0-9a-fA-F-]{8,80}$/.test(text) ? text : undefined;
}

function parseAccount(value: unknown): ProviderAccount | null {
  if (!isRecord(value)) return null;
  const id = cleanId(value.id);
  const addedAt = typeof value.addedAt === "number" && Number.isFinite(value.addedAt) ? value.addedAt : null;
  if (!id || value.provider !== "codex" || addedAt === null || addedAt < 0 || addedAt > 4_102_444_800_000) return null;
  const home = cleanString(value.home);
  if (home !== undefined && (!isAbsolute(home) || home.includes("\0"))) return null;
  return {
    id,
    provider: "codex",
    home,
    name: cleanString(value.name),
    email: cleanString(value.email),
    plan: cleanString(value.plan),
    accountID: cleanString(value.accountID),
    organizationID: cleanString(value.organizationID),
    organizationName: cleanString(value.organizationName),
    addedAt,
  };
}

function parseBook(value: unknown): ProviderAccountBookData | null {
  if (!isRecord(value) || !Array.isArray(value.accounts)) return null;
  const accounts: ProviderAccount[] = [];
  const seen = new Set<string>();
  for (const raw of value.accounts.slice(0, 100)) {
    const account = parseAccount(raw);
    if (!account || seen.has(account.id)) return null;
    seen.add(account.id);
    accounts.push(account);
  }
  const active: Record<string, string> = {};
  if (isRecord(value.active)) {
    for (const [provider, id] of Object.entries(value.active)) {
      if (provider === "codex" && typeof id === "string" && seen.has(id)) active[provider] = id;
    }
  }
  const switchModes: ProviderAccountBookData["switchModes"] = {};
  if (isRecord(value.switchModes)) {
    for (const [provider, mode] of Object.entries(value.switchModes)) {
      if (provider === "codex" && (mode === "manual" || mode === "automatic")) switchModes[provider] = mode;
    }
  }
  return { accounts, active, switchModes };
}

function atomicWritePrivate(path: string, data: Buffer | string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.provider-account-${process.pid}-${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, data, { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch { /* Windows ACLs are the private-store counterpart. */ }
    renameSync(tmp, path);
    try { chmodSync(path, 0o600); } catch { /* best effort on NTFS */ }
  } finally {
    try { rmSync(tmp, { force: true }); } catch { /* already renamed */ }
  }
}

function decodeBase64Url(text: string): Buffer | null {
  try {
    const normalized = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4);
    return Buffer.from(normalized, "base64");
  } catch {
    return null;
  }
}

function identityAt(authPath: string): CodexIdentity | null {
  let root: unknown;
  try {
    root = JSON.parse(readFileSync(authPath, "utf8"));
  } catch {
    return null;
  }
  if (!isRecord(root)) return null;
  const tokens = isRecord(root.tokens) ? root.tokens : null;
  const token = cleanString(tokens?.id_token);
  if (token) {
    const parts = token.split(".");
    if (parts.length >= 2) {
      const decoded = decodeBase64Url(parts[1]!);
      if (decoded) {
        try {
          const claims: unknown = JSON.parse(decoded.toString("utf8"));
          if (isRecord(claims)) {
            const auth = isRecord(claims["https://api.openai.com/auth"]) ? claims["https://api.openai.com/auth"] as Record<string, unknown> : {};
            return {
              email: cleanString(claims.email),
              accountID: cleanString(auth.chatgpt_account_id),
              userID: cleanString(auth.chatgpt_user_id) ?? cleanString(auth.user_id),
              plan: cleanString(auth.chatgpt_plan_type),
            };
          }
        } catch {
          /* malformed JWT payload — fall through to API-key detection */
        }
      }
    }
  }
  if (root.auth_mode === "apikey" || cleanString(root.OPENAI_API_KEY)) {
    return { plan: "API key" };
  }
  return null;
}

function insideChild(root: string, target: string): boolean {
  const normalize = (value: string) => process.platform === "win32" ? value.toLowerCase() : value;
  const r = normalize(realpathSync(root));
  // The target itself must resolve inside the owned root, not merely have a
  // textual parent there: a replaced account-home junction must never turn an
  // import or deletion into a write/remove outside Tivano's account store.
  const resolved = normalize(realpathSync(target));
  return resolved === r || resolved.startsWith(r + sep);
}

/** Stable opaque candidate identity. Unlike upstream's Swift Identifiable id,
 *  this cannot carry the credential path across the Windows IPC boundary. */
function opaqueCandidateId(authPath: string): string {
  return createHash("sha256").update(resolve(authPath).toLowerCase()).digest("hex").slice(0, 32);
}

export class ProviderAccountStore {
  private cached: { fingerprint: FileFingerprint; book: ProviderAccountBookData } | null = null;
  readonly file: string;
  readonly accountsRoot: string;

  constructor(
    readonly dataRoot: string,
    private readonly opts: {
      userHome?: string;
    } = {},
  ) {
    this.file = join(dataRoot, "provider-accounts.json");
    this.accountsRoot = join(dataRoot, "accounts");
  }

  /** Frozen ProviderAccountStore.load: a missing or invalid file reads as an empty book. */
  load(): ProviderAccountBookData {
    const current = fingerprint(this.file);
    if (!current) {
      this.cached = null;
      return emptyProviderAccountBook();
    }
    if (this.cached && sameFingerprint(this.cached.fingerprint, current)) return this.cached.book;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.file, "utf8"));
    } catch {
      this.cached = null;
      return emptyProviderAccountBook();
    }
    const book = parseBook(parsed);
    if (!book) {
      this.cached = null;
      return emptyProviderAccountBook();
    }
    const after = fingerprint(this.file);
    this.cached = after && sameFingerprint(after, current) ? { fingerprint: current, book } : null;
    return book;
  }

  save(book: ProviderAccountBookData): boolean {
    try {
      this.saveThrowing(book);
      return true;
    } catch {
      return false;
    }
  }

  saveThrowing(book: ProviderAccountBookData): void {
    atomicWritePrivate(this.file, JSON.stringify(book, null, 2));
    const current = fingerprint(this.file);
    this.cached = current ? { fingerprint: current, book } : null;
  }

  defaultCodexHome(configuredHome?: string): string {
    if (configuredHome?.trim()) return configuredHome;
    return join(this.opts.userHome ?? homedir(), ".codex");
  }

  makeHome(id: string, linkingFrom: string): string {
    if (!/^[0-9a-fA-F-]{8,80}$/.test(id)) throw new Error("invalid provider account id");
    mkdirSync(this.accountsRoot, { recursive: true });
    const home = join(this.accountsRoot, "codex", id);
    mkdirSync(home, { recursive: true, mode: 0o700 });
    try { chmodSync(home, 0o700); } catch { /* NTFS ACLs handle privacy */ }
    mkdirSync(join(home, "tmp"), { recursive: true });
    this.linkShared(home, linkingFrom);
    return home;
  }

  /** Share Codex conversation history without sharing auth.json. Windows uses
   *  junctions for directories; if junction creation is unavailable the account
   *  still works with an empty private history rather than copying credentials. */
  linkShared(home: string, source: string): void {
    const sourceRoot = resolve(source);
    if (!existsSync(sourceRoot)) return;
    for (const name of ["sessions", "archived_sessions"]) {
      const sourceDir = join(sourceRoot, name);
      try {
        if (!existsSync(sourceDir)) mkdirSync(sourceDir, { recursive: true });
      } catch {
        continue;
      }
      const target = join(home, name);
      if (existsSync(target)) continue;
      try {
        symlinkSync(sourceDir, target, "junction");
      } catch {
        /* Best-effort history sharing; never fabricate or copy session data. */
      }
    }
    // Small non-secret files from the default home may seed the isolated home.
    // auth.json and every backup of it are strictly excluded, as upstream does.
    try {
      for (const entry of readdirSync(sourceRoot).slice(0, 100)) {
        if (entry === "auth.json" || entry.startsWith("auth.json.")) continue;
        if (entry === "sessions" || entry === "archived_sessions" || entry === "tmp") continue;
        const src = join(sourceRoot, entry);
        const dst = join(home, entry);
        if (existsSync(dst)) continue;
        try {
          const st = lstatSync(src);
          if (st.isFile() && st.size <= 64 * 1024) copyFileSync(src, dst);
        } catch {
          /* skip individual unreadable entries */
        }
      }
    } catch {
      /* unreadable source root */
    }
  }

  removeHome(home: string): void {
    try {
      if (!insideChild(join(this.accountsRoot, "codex"), home)) return;
      rmSync(home, { recursive: true, force: true });
    } catch {
      /* removal is best-effort after the book has been committed, as upstream */
    }
  }

  codexIdentity(home: string): CodexIdentity | null {
    return identityAt(join(home, "auth.json"));
  }

  importCodexCredential(candidate: CodexImportCandidate, intoHome: string): void {
    if (!insideChild(join(this.accountsRoot, "codex"), intoHome)) throw new Error("invalid provider account home");
    const data = readFileSync(candidate.authPath);
    if (data.length === 0 || data.length > 1024 * 1024) throw new Error("invalid Codex credential file");
    atomicWritePrivate(join(intoHome, "auth.json"), data);
  }

  /** Windows counterpart of upstream's external-tool import scan. Tests pass a
   *  synthetic userHome; production reads only file metadata/contents needed
   *  to label candidates and never transmits them anywhere. */
  codexImportCandidates(defaultHome: string): CodexImportCandidate[] {
    const userHome = this.opts.userHome ?? homedir();
    const candidates: CodexImportCandidate[] = [];
    const add = (source: string, authPath: string, label?: string) => {
      const identity = identityAt(authPath);
      if (identity) candidates.push({ id: opaqueCandidateId(authPath), source, authPath, identity, label });
    };

    const switcher = join(userHome, "AppData", "Roaming", "Codex Account Switcher");
    const switcherAccounts = join(switcher, "accounts");
    try {
      for (const directory of readdirSync(switcherAccounts).sort().slice(0, 100)) {
        add("Codex Account Switcher", join(switcherAccounts, directory, "auth.json"), directory);
      }
    } catch {
      /* no external switcher store */
    }

    const legacy = join(defaultHome, "accounts");
    try {
      for (const file of readdirSync(legacy).sort().slice(0, 100)) {
        if (!file.endsWith(".auth.json")) continue;
        add("codex-auth", join(legacy, file), file.slice(0, -".auth.json".length));
      }
    } catch {
      /* no legacy codex-auth store */
    }

    const seen = new Set<string>();
    return candidates.filter((candidate) => {
      const identity = candidate.identity;
      const account = identity.accountID?.trim();
      const email = identity.email?.trim();
      if (!account && !email) return false;
      const key = account
        ? `account\0${account}\0${identity.userID ?? email ?? ""}`
        : `email\0${email!.toLowerCase()}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
}
