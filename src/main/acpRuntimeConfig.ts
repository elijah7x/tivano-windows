// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// OpenCode executable discovery/environment adapted from ProviderRegistry's
// executable(for:) and environment(for:) in Tivano for macOS v3.4.0
// (13d5b6355dba04b3bdf15579fd2918e0666885bb). Only native executables are
// launch candidates: Windows .cmd/.bat shims remain launch-refused.

import { stat } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";

function localProbePath(candidate: string, platform: NodeJS.Platform): boolean {
  if (!candidate || candidate.includes("\0") || /^file:/i.test(candidate)) return false;
  if (candidate.startsWith("\\\\") || candidate.startsWith("//")) return false;
  return platform === "win32"
    ? /^[A-Za-z]:/.test(candidate) && (candidate[2] === "\\" || candidate[2] === "/")
    : candidate.startsWith("/");
}

export async function validateAcpExecutable(candidate: string, platform: NodeJS.Platform = process.platform): Promise<string> {
  if (!localProbePath(candidate, platform)) throw new Error("ACP executable must be a local absolute path");
  if (/\.(cmd|bat)$/i.test(candidate)) throw new Error("ACP script shim is not a spawnable native executable");
  try {
    if (!(await stat(candidate)).isFile()) throw new Error("not-file");
  } catch {
    throw new Error("ACP executable does not exist");
  }
  return candidate;
}

async function validated(candidate: string | null | undefined, platform: NodeJS.Platform): Promise<string | null> {
  if (!candidate) return null;
  try {
    return await validateAcpExecutable(candidate, platform);
  } catch {
    return null;
  }
}

/** PATH first, then ordinary per-user/system OpenCode locations. Discovery
 *  performs filesystem existence checks only; it never launches or probes the
 *  CLI and never reads its configuration or credentials. */
export async function detectOpenCodeExecutable(
  source: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  const explicit = source.TIVANO_OPENCODE_EXECUTABLE?.trim();
  if (explicit) return validated(explicit, platform);
  const names = platform === "win32" ? ["opencode.exe"] : ["opencode", "opencode.exe"];
  const pathValue = platform === "win32" ? source.PATH ?? source.Path ?? "" : source.PATH ?? "";
  for (const rawDir of pathValue.split(delimiter)) {
    const dir = rawDir.trim();
    if (!localProbePath(dir, platform)) continue;
    for (const name of names) {
      const hit = await validated(join(dir, name), platform);
      if (hit) return hit;
    }
  }
  if (platform !== "win32") return null;
  const home = source.USERPROFILE;
  const candidates = [
    home ? join(home, ".opencode", "bin", "opencode.exe") : null,
    home ? join(home, ".local", "bin", "opencode.exe") : null,
    source.APPDATA ? join(source.APPDATA, "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe") : null,
    source.LOCALAPPDATA ? join(source.LOCALAPPDATA, "Programs", "OpenCode", "opencode.exe") : null,
    source.LOCALAPPDATA ? join(source.LOCALAPPDATA, "Programs", "opencode", "opencode.exe") : null,
    source.ProgramFiles ? join(source.ProgramFiles, "OpenCode", "opencode.exe") : null,
    source.PROGRAMFILES ? join(source.PROGRAMFILES, "OpenCode", "opencode.exe") : null,
  ];
  for (const candidate of candidates) {
    const hit = await validated(candidate, platform);
    if (hit) return hit;
  }
  return null;
}

/** Frozen ProviderRegistry.environment(for:) adapted to Windows: start from
 *  the login environment and put the executable directory first on PATH. The
 *  CLI owns and reads its own sign-in state; Tivano never reads credential files. */
export function buildOpenCodeEnvironment(
  executable: string,
  source: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) if (typeof value === "string") env[key] = value;
  const pathKey = platform === "win32" && !("PATH" in env) && "Path" in env ? "Path" : "PATH";
  const current = env[pathKey] ?? env.PATH ?? env.Path ?? "";
  const exeDir = dirname(executable);
  env[pathKey] = current ? `${exeDir}${delimiter}${current}` : exeDir;
  return env;
}

/** PATH first, then ordinary per-user Grok Build locations. The official
 *  Windows installer writes `%USERPROFILE%\.grok\bin\grok.exe`; PATH wins
 *  when the user deliberately put another installation first. Discovery
 *  performs filesystem existence checks only; it never launches or probes the
 *  CLI and never reads its configuration or credentials. */
export async function detectGrokExecutable(
  source: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  const explicit = source.TIVANO_GROK_EXECUTABLE?.trim();
  if (explicit) return validated(explicit, platform);
  const names = platform === "win32" ? ["grok.exe"] : ["grok", "grok.exe"];
  const pathValue = platform === "win32" ? source.PATH ?? source.Path ?? "" : source.PATH ?? "";
  for (const rawDir of pathValue.split(delimiter)) {
    const dir = rawDir.trim();
    if (!localProbePath(dir, platform)) continue;
    for (const name of names) {
      const hit = await validated(join(dir, name), platform);
      if (hit) return hit;
    }
  }
  const home = platform === "win32" ? source.USERPROFILE : source.HOME;
  const grokHome = source.GROK_HOME?.trim() || (home ? join(home, ".grok") : null);
  const candidates = platform === "win32"
    ? [
        grokHome ? join(grokHome, "bin", "grok.exe") : null,
        home ? join(home, ".local", "bin", "grok.exe") : null,
        source.APPDATA ? join(source.APPDATA, "npm", "grok.exe") : null,
        source.APPDATA ? join(source.APPDATA, "npm", "node_modules", "@xai-official", "grok", "bin", "grok.exe") : null,
        source.LOCALAPPDATA ? join(source.LOCALAPPDATA, "Programs", "Grok Build", "grok.exe") : null,
        source.LOCALAPPDATA ? join(source.LOCALAPPDATA, "Programs", "grok", "grok.exe") : null,
        source.ProgramFiles ? join(source.ProgramFiles, "Grok Build", "grok.exe") : null,
        source.PROGRAMFILES ? join(source.PROGRAMFILES, "Grok Build", "grok.exe") : null,
      ]
    : [
        grokHome ? join(grokHome, "bin", "grok") : null,
        home ? join(home, ".local", "bin", "grok") : null,
        "/usr/local/bin/grok",
        "/opt/homebrew/bin/grok",
      ];
  for (const candidate of candidates) {
    const hit = await validated(candidate, platform);
    if (hit) return hit;
  }
  return null;
}

/** Frozen ProviderRegistry.environment(for:) adapted to Windows. Grok keeps
 *  account state inside its own CLI configuration; Tivano supplies only the
 *  login environment plus the executable directory on PATH and never reads
 *  the credential files itself. */
export function buildGrokEnvironment(
  executable: string,
  source: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  return buildOpenCodeEnvironment(executable, source, platform);
}

/** PATH and ordinary per-user Antigravity locations; native executables only. */
export async function detectAntigravityExecutable(source: Record<string, string | undefined> = process.env, platform: NodeJS.Platform = process.platform): Promise<string | null> {
  const explicit = source.TIVANO_ANTIGRAVITY_EXECUTABLE?.trim();
  if (explicit) return validated(explicit, platform);
  const names = platform === "win32" ? ["agy.exe"] : ["agy", "agy.exe"];
  const pathValue = platform === "win32" ? source.PATH ?? source.Path ?? "" : source.PATH ?? "";
  for (const rawDir of pathValue.split(delimiter)) { const dir = rawDir.trim(); if (!localProbePath(dir, platform)) continue; for (const name of names) { const hit = await validated(join(dir, name), platform); if (hit) return hit; } }
  const home = platform === "win32" ? source.USERPROFILE : source.HOME;
  const candidates = platform === "win32"
    ? [home ? join(home, ".local", "bin", "agy.exe") : null, home ? join(home, ".antigravity", "bin", "agy.exe") : null, source.APPDATA ? join(source.APPDATA, "npm", "agy.exe") : null, source.LOCALAPPDATA ? join(source.LOCALAPPDATA, "Programs", "Antigravity", "agy.exe") : null, source.ProgramFiles ? join(source.ProgramFiles, "Antigravity", "agy.exe") : null]
    : [home ? join(home, ".local", "bin", "agy") : null, "/usr/local/bin/agy", "/opt/homebrew/bin/agy"];
  for (const candidate of candidates) { const hit = await validated(candidate, platform); if (hit) return hit; }
  return null;
}
export function buildAntigravityEnvironment(executable: string, source: Record<string, string | undefined> = process.env, platform: NodeJS.Platform = process.platform): Record<string, string> { return buildOpenCodeEnvironment(executable, source, platform); }

/** PATH first, then ordinary per-user Kimi Code locations. Discovery performs
 *  filesystem existence checks only; it never launches or probes the CLI and
 *  never reads its configuration or credentials. Windows requires a native
 *  kimi.exe; npm .cmd/.bat shims stay launch-refused. */
export async function detectKimiExecutable(
  source: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  const explicit = source.TIVANO_KIMI_EXECUTABLE?.trim();
  if (explicit) return validated(explicit, platform);
  const names = platform === "win32" ? ["kimi.exe"] : ["kimi", "kimi.exe"];
  const pathValue = platform === "win32" ? source.PATH ?? source.Path ?? "" : source.PATH ?? "";
  for (const rawDir of pathValue.split(delimiter)) {
    const dir = rawDir.trim();
    if (!localProbePath(dir, platform)) continue;
    for (const name of names) {
      const hit = await validated(join(dir, name), platform);
      if (hit) return hit;
    }
  }
  if (platform !== "win32") return null;
  const home = source.USERPROFILE;
  const candidates = [
    home ? join(home, ".kimi-code", "bin", "kimi.exe") : null,
    home ? join(home, ".kimi", "bin", "kimi.exe") : null,
    home ? join(home, ".local", "bin", "kimi.exe") : null,
    source.APPDATA ? join(source.APPDATA, "npm", "kimi.exe") : null,
    source.APPDATA ? join(source.APPDATA, "npm", "node_modules", "@moonshot-ai", "kimi-code", "bin", "kimi.exe") : null,
    source.LOCALAPPDATA ? join(source.LOCALAPPDATA, "Programs", "Kimi Code", "kimi.exe") : null,
    source.LOCALAPPDATA ? join(source.LOCALAPPDATA, "Programs", "kimi-code", "kimi.exe") : null,
    source.ProgramFiles ? join(source.ProgramFiles, "Kimi Code", "kimi.exe") : null,
    source.PROGRAMFILES ? join(source.PROGRAMFILES, "Kimi Code", "kimi.exe") : null,
    source.ProgramFiles ? join(source.ProgramFiles, "kimi-code", "kimi.exe") : null,
    source.PROGRAMFILES ? join(source.PROGRAMFILES, "kimi-code", "kimi.exe") : null,
  ];
  for (const candidate of candidates) {
    const hit = await validated(candidate, platform);
    if (hit) return hit;
  }
  return null;
}

/** Frozen ProviderRegistry.environment(for:) adapted to Windows. */
export function buildKimiEnvironment(
  executable: string,
  source: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  return buildOpenCodeEnvironment(executable, source, platform);
}
