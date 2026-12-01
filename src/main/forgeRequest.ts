// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-11-29.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-42 forge request creation through the user's own forge CLI. The app
// never reads a token or probes sign-in state: an explicit click spawns the
// CLI with fixed argv (shell:false through the bounded runner), and success
// is taken only from the CLI's own output. Helpers stay pure so command
// construction and failure parsing are covered with synthetic fixtures.

import { parseForgeRemote } from "../shared/pullRequestUrl";

export type ForgeRequestKind = "github" | "gitlab" | "gitea";

export interface ForgeRequestCommand {
  kind: ForgeRequestKind;
  bin: "gh" | "glab" | "tea";
  args: string[];
}

/** Frozen forge detection: GitHub and GitLab by host name, every other
 *  remote family through tea (Gitea-compatible). Matching is deliberately
 *  broad because ssh aliases and enterprise hosts rarely equal the public
 *  hostnames exactly. */
export function forgeForRemote(remoteUrl: string): ForgeRequestKind {
  const remote = remoteUrl.toLowerCase();
  if (remote.includes("github")) return "github";
  if (remote.includes("gitlab")) return "gitlab";
  return "gitea";
}

/** Fixed creation argv for the detected CLI. Text is data inside the argv
 *  array — no shell ever expands it. */
export function pullRequestCreateCommand(
  remoteUrl: string,
  title: string,
  body: string,
): ForgeRequestCommand {
  const kind = forgeForRemote(remoteUrl);
  const cleanTitle = (title.trim().split(/\r?\n/, 1)[0] || "Update").slice(0, 1000);
  const cleanBody = body.trim() || "Opened from Tivano.";
  if (kind === "github")
    return { kind, bin: "gh", args: ["pr", "create", "--title", cleanTitle, "--body", cleanBody] };
  if (kind === "gitlab")
    return {
      kind,
      bin: "glab",
      args: ["mr", "create", "--title", cleanTitle, "--description", cleanBody, "--yes"],
    };
  return {
    kind,
    bin: "tea",
    args: ["pulls", "create", "--title", cleanTitle, "--description", cleanBody],
  };
}

/** First absolute HTTPS address in CLI output, without trailing sentence
 *  punctuation. Anything else in the output stays unparsed text. */
export function firstHttpsUrl(text: string): string | undefined {
  const m = /https:\/\/[^\s<>()"']+/.exec(text);
  if (!m) return undefined;
  return m[0].replace(/[.,;:!?\])}]+$/, "");
}

/** The already-open request named by a retry. GitHub/Gitea usually print a
 *  URL; GitLab often prints only `!<number>`, which is resolved against the
 *  parsed repository web root. */
export function existingRequestUrl(text: string, remoteUrl: string): string | undefined {
  if (!/already (?:exists?|has)|already open/i.test(text)) return undefined;
  const direct = firstHttpsUrl(text);
  if (direct) return direct;
  const number = /!(\d+)\b/.exec(text)?.[1];
  const remote = parseForgeRemote(remoteUrl);
  if (!number || !remote || remote.forge !== "gitlab") return undefined;
  const repo = remote.repoPath.split("/").map(encodeURIComponent).join("/");
  return `${remote.origin}/${repo}/-/merge_requests/${number}`;
}

/** Minimal environment for a user-invoked forge CLI. PATH and the user's
 *  normal config locations are needed so the CLI itself can use the account
 *  the user signed into; Tivano never reads or forwards a credential value.
 *  Prompting is disabled so a missing login fails instead of hanging. */
export function forgeUserChildEnv(
  path: string,
  source: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const pathKey = Object.keys(source).find((k) => k.toLowerCase() === "path");
  const env: Record<string, string> = {
    PATH: path || (pathKey ? source[pathKey] : "") || "",
    LANG: "C",
    LC_ALL: "C",
    CI: "1",
    GIT_TERMINAL_PROMPT: "0",
    GH_PROMPT_DISABLED: "1",
  };
  for (const key of [
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "XDG_CONFIG_HOME",
    "TMP",
    "TEMP",
    "SystemRoot",
    "windir",
    "SystemDrive",
    "ComSpec",
  ]) {
    const hit = Object.keys(source).find((k) => k.toLowerCase() === key.toLowerCase());
    const value = hit ? source[hit] : undefined;
    if (value) env[hit!] = value;
  }
  return env;
}
