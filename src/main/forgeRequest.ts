// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-03.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-42 forge request creation through the user's own forge CLI. Tivano never
// reads a token or probes sign-in state; helpers stay pure for synthetic tests.

import { lstatSync } from "node:fs";

export type ForgeRequestKind = "github" | "gitlab" | "gitea";
export interface ForgeRequestCommand { kind: ForgeRequestKind; bin: "gh" | "glab" | "tea"; args: string[] }

export const FORGE_ARG_UTF8_CAP = 2048;
export const FORGE_ENV_VALUE_UTF8_CAP = 4096;
export const FORGE_PATH_UTF8_CAP = 1024;

export function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

export function capUtf8Bytes(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length <= maxBytes) return value;
  let end = Math.max(0, maxBytes);
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}

function capForgeArg(value: string): string {
  if (utf8ByteLength(value) <= FORGE_ARG_UTF8_CAP) return value;
  const marker = "…";
  const room = FORGE_ARG_UTF8_CAP - utf8ByteLength(marker);
  return capUtf8Bytes(value, room).trimEnd() + marker;
}

function executableDir(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  const index = Math.max(trimmed.lastIndexOf("\\"), trimmed.lastIndexOf("/"));
  if (index < 0) return "";
  if (index === 2 && /^[a-zA-Z]:/.test(trimmed)) return trimmed.slice(0, 3);
  return trimmed.slice(0, index);
}

function forgePathEntry(raw: string): string {
  let dir = raw.trim();
  if (dir.length >= 2 && dir.startsWith('"') && dir.endsWith('"')) dir = dir.slice(1, -1).trim();
  return dir;
}

function validForgePathEntry(dir: string, platform: NodeJS.Platform): boolean {
  if (!dir || dir === "." || dir.startsWith("\\\\") || dir.startsWith("//") || /^file:/i.test(dir)) return false;
  return platform === "win32" ? /^[a-zA-Z]:[\\/]/.test(dir) : dir.startsWith("/");
}

export function boundedForgePath(
  pathValue: string,
  platform: NodeJS.Platform,
  preferredExecutables: readonly string[] = [],
): string {
  const win = platform === "win32";
  const sep = win ? ";" : ":";
  const entries: string[] = [];
  const add = (raw: string): void => {
    const dir = forgePathEntry(raw);
    if (!validForgePathEntry(dir, platform)) return;
    if (entries.some((x) => (win ? x.toLowerCase() === dir.toLowerCase() : x === dir))) return;
    entries.push(dir);
  };
  for (const executable of preferredExecutables) add(executableDir(executable));
  for (const raw of pathValue.split(sep)) add(raw);
  let out = "";
  for (const dir of entries) {
    const next = out ? out + sep + dir : dir;
    if (utf8ByteLength(next) > FORGE_ENV_VALUE_UTF8_CAP) continue;
    out = next;
  }
  return out;
}

/** Best-effort web root for ssh/https GitLab remotes; embedded credentials are discarded. */
function parseGitlabRemote(remoteUrl: string): { origin: string; repoPath: string } | undefined {
  let host: string;
  let path: string;
  if (/^ssh:\/\//i.test(remoteUrl)) {
    try {
      const u = new URL(remoteUrl);
      host = u.host;
      path = u.pathname.replace(/^\/+/, "");
    } catch {
      return undefined;
    }
  } else {
    const scp = /^git@([^:/]+):\/?(.+)$/.exec(remoteUrl);
    if (scp) {
      host = scp[1]!;
      path = scp[2]!;
    } else {
      try {
        const u = new URL(remoteUrl);
        if (u.protocol !== "https:" && u.protocol !== "http:") return undefined;
        host = u.host;
        path = u.pathname.replace(/^\/+/, "");
      } catch {
        return undefined;
      }
    }
  }
  path = path.replace(/\.git$/, "").replace(/\/+$/, "");
  if (!host || !path) return undefined;
  return { origin: `https://${host}`, repoPath: path };
}

/** Frozen forge detection: GitHub/GitLab by host name, every other remote
 *  family through tea (Gitea-compatible). */
export function forgeForRemote(remoteUrl: string): ForgeRequestKind {
  const remote = remoteUrl.toLowerCase();
  if (remote.includes("github")) return "github";
  if (remote.includes("gitlab")) return "gitlab";
  return "gitea";
}

/** Fixed creation argv. Text is data inside the argv array — no shell expands it. */
export function pullRequestCreateCommand(remoteUrl: string, title: string, body: string): ForgeRequestCommand {
  const kind = forgeForRemote(remoteUrl);
  const cleanTitle = capForgeArg(title.trim().split(/\r?\n/, 1)[0] || "Update");
  const cleanBody = capForgeArg(body.trim() || "Opened from Tivano.");
  if (kind === "github") return { kind, bin: "gh", args: ["pr", "create", "--title", cleanTitle, "--body", cleanBody] };
  if (kind === "gitlab")
    return { kind, bin: "glab", args: ["mr", "create", "--title", cleanTitle, "--description", cleanBody, "--yes"] };
  return { kind, bin: "tea", args: ["pulls", "create", "--title", cleanTitle, "--description", cleanBody] };
}

/** Resolve a forge CLI to a real regular file. Empty, relative, `.` and UNC
 *  PATH entries are ignored; Windows uses literal `<dir>\<bin>.exe` only. */
export function resolveForgeExecutable(
  bin: "gh" | "glab" | "tea",
  pathValue: string,
  platform: NodeJS.Platform,
  isFile: (path: string) => boolean = (p) => {
    try { const st = lstatSync(p); return st.isFile() && !st.isSymbolicLink(); } catch { return false; }
  },
): string | undefined {
  const win = platform === "win32";
  for (const raw of pathValue.split(win ? ";" : ":")) {
    const dir = forgePathEntry(raw);
    if (!validForgePathEntry(dir, platform)) continue;
    const sep = dir.endsWith("\\") || dir.endsWith("/") ? "" : win ? "\\" : "/";
    const candidate = `${dir}${sep}${win ? `${bin}.exe` : bin}`;
    if (utf8ByteLength(candidate) <= FORGE_PATH_UTF8_CAP && isFile(candidate)) return candidate;
  }
  return undefined;
}

/** First absolute HTTPS address in CLI output, without trailing punctuation. */
export function firstHttpsUrl(text: string): string | undefined {
  const m = /https:\/\/[^\s<>()"']+/.exec(text);
  return m?.[0].replace(/[.,;:!?\])}]+$/, "");
}

/** The already-open request named by a retry. GitHub/Gitea usually print a
 *  URL; GitLab often prints only `!<number>`, resolved against the web root. */
export function existingRequestUrl(text: string, remoteUrl: string): string | undefined {
  if (!/already (?:exists?|has)|already open/i.test(text)) return undefined;
  const direct = firstHttpsUrl(text);
  if (direct) return direct;
  const number = /!(\d+)\b/.exec(text)?.[1];
  const remote = parseGitlabRemote(remoteUrl);
  if (!number || !remote || !remote.origin.toLowerCase().includes("gitlab")) return undefined;
  const repo = remote.repoPath.split("/").map(encodeURIComponent).join("/");
  return `${remote.origin}/${repo}/-/merge_requests/${number}`;
}

/** Minimal environment for a user-invoked forge CLI. PATH and normal config
 *  locations let the CLI use the user's own sign-in; Tivano never reads or
 *  forwards a credential value. Prompting is disabled so missing login fails. */
export function forgeUserChildEnv(
  path: string,
  source: Record<string, string | undefined> = process.env,
  opts?: { platform?: NodeJS.Platform; preferredExecutables?: readonly string[] },
): Record<string, string> {
  const pathKey = Object.keys(source).find((k) => k.toLowerCase() === "path");
  const env: Record<string, string> = {
    PATH: boundedForgePath(
      path || (pathKey ? source[pathKey] : "") || "",
      opts?.platform ?? process.platform,
      opts?.preferredExecutables ?? [],
    ),
    LANG: "C",
    LC_ALL: "C",
    CI: "1",
    GIT_TERMINAL_PROMPT: "0",
    GH_PROMPT_DISABLED: "1",
  };
  for (const key of [
    "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME",
    "TMP", "TEMP", "SystemRoot", "windir", "SystemDrive", "ComSpec",
  ]) {
    const hit = Object.keys(source).find((k) => k.toLowerCase() === key.toLowerCase());
    const value = hit ? source[hit] : undefined;
    if (value && utf8ByteLength(value) <= FORGE_ENV_VALUE_UTF8_CAP) env[hit!] = value;
  }
  return env;
}
