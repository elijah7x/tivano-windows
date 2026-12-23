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

interface SimpleAcpDiscovery {
  override: string;
  executable: string;
  userDirs: string[];
  programDirs: string[];
  /** Additional roots below %LOCALAPPDATA% that end in the executable's bin directory. */
  localAppDataBinDirs?: string[];
  /** Whether the generic npm global-prefix fallback applies to this CLI. */
  npmAppData?: boolean;
}

/** Shared PATH-first discovery for the small native ACP CLIs. Discovery is a
 *  bounded filesystem existence check only: it never launches the CLI, reads
 *  its configuration, or treats a renderer-supplied path as trusted. */
async function detectSimpleAcpExecutable(
  spec: SimpleAcpDiscovery,
  source: Record<string, string | undefined>,
  platform: NodeJS.Platform,
): Promise<string | null> {
  const explicit = source[spec.override]?.trim();
  if (explicit) return validated(explicit, platform);
  const names = platform === "win32" ? [`${spec.executable}.exe`] : [spec.executable, `${spec.executable}.exe`];
  const pathValue = platform === "win32" ? source.PATH ?? source.Path ?? "" : source.PATH ?? "";
  for (const rawDir of pathValue.split(delimiter)) {
    const dir = rawDir.trim();
    if (!localProbePath(dir, platform)) continue;
    // `cmd.exe` is also the Windows command processor in System32. That
    // built-in is never Command Code and would otherwise win every PATH scan.
    if (spec.executable === "cmd") {
      const systemRoot = (source.SystemRoot ?? source.windir ?? "C:\\Windows").replace(/[\\/]+$/, "");
      const normalized = dir.replace(/\//g, "\\").replace(/[\\/]+$/, "").toLowerCase();
      if ([join(systemRoot, "System32"), join(systemRoot, "SysWOW64")]
        .map((systemDir) => systemDir.replace(/\//g, "\\").toLowerCase())
        .includes(normalized)) continue;
    }
    for (const name of names) {
      const hit = await validated(join(dir, name), platform);
      if (hit) return hit;
    }
  }
  if (platform !== "win32") {
    const home = source.HOME;
    const unixCandidates = [
      home ? join(home, ".local", "bin", spec.executable) : null,
      `/usr/local/bin/${spec.executable}`,
      `/opt/homebrew/bin/${spec.executable}`,
    ];
    for (const candidate of unixCandidates) {
      const hit = await validated(candidate, platform);
      if (hit) return hit;
    }
    return null;
  }
  const home = source.USERPROFILE;
  const candidates = [
    ...spec.userDirs.map((name) => home ? join(home, name, `${spec.executable}.exe`) : null),
    ...(spec.npmAppData === false ? [] : [source.APPDATA ? join(source.APPDATA, "npm", `${spec.executable}.exe`) : null]),
    ...(spec.localAppDataBinDirs ?? []).map((name) => source.LOCALAPPDATA ? join(source.LOCALAPPDATA, name, `${spec.executable}.exe`) : null),
    ...spec.programDirs.flatMap((name) => [
      source.LOCALAPPDATA ? join(source.LOCALAPPDATA, "Programs", name, `${spec.executable}.exe`) : null,
      source.ProgramFiles ? join(source.ProgramFiles, name, `${spec.executable}.exe`) : null,
      source.PROGRAMFILES ? join(source.PROGRAMFILES, name, `${spec.executable}.exe`) : null,
    ]),
  ];
  for (const candidate of candidates) {
    const hit = await validated(candidate, platform);
    if (hit) return hit;
  }
  return null;
}

/** ProviderRegistry executable discovery for `cmd`, adapted to native Windows. */
export async function detectCommandCodeExecutable(
  source: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  return detectSimpleAcpExecutable({
    override: "TIVANO_COMMANDCODE_EXECUTABLE",
    executable: "cmd",
    userDirs: [join(".commandcode", "bin"), join(".local", "bin")],
    programDirs: ["Command Code", "commandcode"],
  }, source, platform);
}

/** ProviderRegistry executable discovery for `mcode`, adapted to native Windows. */
export async function detectMiniMaxExecutable(
  source: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  return detectSimpleAcpExecutable({
    override: "TIVANO_MINIMAX_EXECUTABLE",
    executable: "mcode",
    userDirs: [join(".minimax", "bin"), join(".minimax-code", "bin"), join(".local", "bin")],
    programDirs: ["MiniMax Code", "minimax-code"],
  }, source, platform);
}

/** ProviderRegistry executable discovery for `dsh`, adapted to native Windows. */
export async function detectDshExecutable(
  source: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  return detectSimpleAcpExecutable({
    override: "TIVANO_DSH_EXECUTABLE",
    executable: "dsh",
    userDirs: [join(".dsh", "bin"), join(".deepseek-harness", "bin"), join(".local", "bin")],
    programDirs: ["DeepSeek Harness", "deepseek-harness"],
  }, source, platform);
}

/** ProviderRegistry executable discovery for `devin`, adapted to native
 *  Windows. The macOS registry prefers `.local/bin/devin`; Windows discovery
 *  keeps PATH first and then checks only bounded per-user/per-machine native
 *  executable locations. It never launches the CLI or reads its sign-in state. */
export async function detectDevinExecutable(
  source: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  return detectSimpleAcpExecutable({
    override: "TIVANO_DEVIN_EXECUTABLE",
    executable: "devin",
    userDirs: [join(".local", "bin")],
    programDirs: [],
    // Official Windows installer: %LOCALAPPDATA%/devin/cli/bin/devin.exe.
    // The pre-product-subdir layout used %LOCALAPPDATA%/devin/bin/devin.exe.
    // Devin is not an npm-installed CLI and has no documented Program Files layout.
    localAppDataBinDirs: [join("devin", "cli", "bin"), join("devin", "bin")],
    npmAppData: false,
  }, source, platform);
}

/** Frozen ProviderRegistry.environment(for:) for Devin, adapted to Windows.
 *  The CLI owns account and credential state; Tivano supplies only the login
 *  environment with the executable directory first on PATH. */
export function buildDevinEnvironment(
  executable: string,
  source: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  return buildOpenCodeEnvironment(executable, source, platform);
}

export function buildCommandCodeEnvironment(executable: string, source: Record<string, string | undefined> = process.env, platform: NodeJS.Platform = process.platform): Record<string, string> { return buildOpenCodeEnvironment(executable, source, platform); }
export function buildMiniMaxEnvironment(executable: string, source: Record<string, string | undefined> = process.env, platform: NodeJS.Platform = process.platform): Record<string, string> { return buildOpenCodeEnvironment(executable, source, platform); }

/** DshCLI.applyBaseEnvironment at v3.4.0. dsh strips variables whose names
 *  contain credential words from tools, leaving a malformed GIT_CONFIG_COUNT
 *  set behind; remove the whole injected Git config set. The DeepSeek key is
 *  deliberately not invented here: CLI/account-owned configuration remains in
 *  dsh, and an explicitly configured process environment passes through. */
export function buildDshEnvironment(
  executable: string,
  source: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const env = buildOpenCodeEnvironment(executable, source, platform);
  for (const name of Object.keys(env))
    if (name === "GIT_CONFIG_COUNT" || name.startsWith("GIT_CONFIG_KEY_") || name.startsWith("GIT_CONFIG_VALUE_")) delete env[name];
  return env;
}
