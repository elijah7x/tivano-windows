// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Claude Code runtime resolution, translated from the executable/environment
// rules in Tivano for macOS v3.4.0
// (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Services/Providers/ProviderRegistry.swift
// Windows adaptation: only native executables launch, PATH/config discovery
// never follows .cmd/.bat shims or UNC locations, and real children inherit
// the login environment with CLAUDE_CONFIG_DIR retargeted by the account layer.

import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { probeProcessTreeSupport, type ProcessTreeCapability } from "./providerProcessLifecycle";
import type { ClaudeRuntimeConfig } from "./claudeCodeProvider";

export class ClaudeConfigError extends Error {
  constructor(readonly code: "CLAUDE_EXECUTABLE_INVALID", message: string) {
    super(message);
    this.name = "ClaudeConfigError";
  }
}

/** Validate a candidate Claude executable. Windows accepts only the native
 *  claude.exe; script shims are refused because StdioTransport never uses a
 *  shell and a shim cannot be contained as the payload executable. */
export function validateClaudeExecutable(
  candidate: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (typeof candidate !== "string" || candidate.length === 0 || candidate.length > 4000)
    throw new ClaudeConfigError(
      "CLAUDE_EXECUTABLE_INVALID",
      "CLAUDE_EXECUTABLE_INVALID: executable path is empty or over the 4000-character bound",
    );
  if (!isAbsolute(candidate) || candidate.includes("\0"))
    throw new ClaudeConfigError(
      "CLAUDE_EXECUTABLE_INVALID",
      "CLAUDE_EXECUTABLE_INVALID: executable must be a clean absolute path",
    );
  if (/\.(cmd|bat)$/i.test(candidate))
    throw new ClaudeConfigError(
      "CLAUDE_EXECUTABLE_INVALID",
      "CLAUDE_EXECUTABLE_INVALID: script entrypoints (.cmd/.bat) are refused — a native executable is required",
    );
  const base = basename(candidate);
  const ok = platform === "win32"
    ? base.toLowerCase() === "claude.exe"
    : base === "claude" || base === "claude.exe";
  if (!ok)
    throw new ClaudeConfigError(
      "CLAUDE_EXECUTABLE_INVALID",
      `CLAUDE_EXECUTABLE_INVALID: only the native Claude Code CLI binary is allowed (got "${base}")`,
    );
  let st;
  try {
    st = lstatSync(candidate);
  } catch {
    throw new ClaudeConfigError(
      "CLAUDE_EXECUTABLE_INVALID",
      `CLAUDE_EXECUTABLE_INVALID: not a regular file: ${candidate}`,
    );
  }
  if (!st.isFile())
    throw new ClaudeConfigError(
      "CLAUDE_EXECUTABLE_INVALID",
      `CLAUDE_EXECUTABLE_INVALID: not a regular file: ${candidate}`,
    );
  try {
    return realpathSync(candidate);
  } catch {
    throw new ClaudeConfigError(
      "CLAUDE_EXECUTABLE_INVALID",
      `CLAUDE_EXECUTABLE_INVALID: path cannot be resolved: ${candidate}`,
    );
  }
}

function localProbePath(path: string, platform: NodeJS.Platform): boolean {
  if (!path || path.includes("\0")) return false;
  if (platform === "win32" && (path.startsWith("\\\\") || /^\/\/[^/]/.test(path))) return false;
  return true;
}

function executableNames(platform: NodeJS.Platform): string[] {
  return platform === "win32" ? ["claude.exe"] : ["claude", "claude.exe"];
}

export interface ClaudeRuntimeSource {
  TIVANO_CLAUDE_FIXTURE?: string | undefined;
  TIVANO_CLAUDE_NODE?: string | undefined;
  TIVANO_CLAUDE_EXECUTABLE?: string | undefined;
  CLAUDE_CONFIG_DIR?: string | undefined;
  PATH?: string | undefined;
  Path?: string | undefined;
  USERPROFILE?: string | undefined;
  LOCALAPPDATA?: string | undefined;
  [key: string]: string | undefined;
}

/** Frozen ProviderRegistry.executable(for: .claude), adapted to Windows:
 *  PATH first, then the ordinary per-user Claude locations. Only local native
 *  executables are candidates. */
export function detectClaudeExecutable(
  source: ClaudeRuntimeSource = {},
  platform: NodeJS.Platform = process.platform,
): string | null {
  const validate = (candidate: string): string | null => {
    if (!localProbePath(candidate, platform)) return null;
    try {
      return validateClaudeExecutable(candidate, platform);
    } catch {
      return null;
    }
  };
  const pathValue = platform === "win32" ? source.PATH ?? source.Path ?? "" : source.PATH ?? "";
  for (const rawDir of pathValue.split(delimiter)) {
    const dir = rawDir.trim();
    if (!localProbePath(dir, platform)) continue;
    for (const name of executableNames(platform)) {
      const hit = validate(join(dir, name));
      if (hit) return hit;
    }
  }
  const home = platform === "win32"
    ? source.USERPROFILE ?? homedir()
    : source.HOME ?? homedir();
  const fallbacks = platform === "win32"
    ? [
        join(home, ".claude", "local", "claude.exe"),
        ...(source.LOCALAPPDATA ? [join(source.LOCALAPPDATA, "Programs", "claude", "claude.exe")] : []),
      ]
    : [join(home, ".claude", "local", "claude")];
  for (const candidate of fallbacks) {
    const hit = validate(candidate);
    if (hit) return hit;
  }
  return null;
}

/** Sandboxed fixture environment: private HOME-ish roots and only the OS
 *  fields CreateProcess needs. Synthetic runs never touch user sign-in state. */
export function buildClaudeFixtureEnv(
  claudeHome: string,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const env: Record<string, string> = {
    CLAUDE_CONFIG_DIR: claudeHome,
    HOME: claudeHome,
    USERPROFILE: claudeHome,
    APPDATA: claudeHome,
    LOCALAPPDATA: claudeHome,
    XDG_CACHE_HOME: claudeHome,
    XDG_CONFIG_HOME: claudeHome,
    XDG_DATA_HOME: claudeHome,
    TMPDIR: join(claudeHome, "tmp"),
    TMP: join(claudeHome, "tmp"),
    TEMP: join(claudeHome, "tmp"),
  };
  if (platform === "win32") {
    for (const key of ["SystemRoot", "SystemDrive", "windir"]) {
      if (process.env[key]) env[key] = process.env[key]!;
    }
  }
  return env;
}

/** Real-child login environment, mirroring ProviderRegistry.environment(for:):
 *  inherit the user environment, put the executable directory first on PATH,
 *  and let the account layer own CLAUDE_CONFIG_DIR. */
export function buildRealClaudeEnv(
  claudeHome: string,
  executable: string,
  source: ClaudeRuntimeSource = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === "string") env[key] = value;
  }
  env.CLAUDE_CONFIG_DIR = claudeHome;
  const exeDir = dirname(executable);
  const pathKey = platform === "win32" && !("PATH" in env) && "Path" in env ? "Path" : "PATH";
  const current = env[pathKey] ?? env.PATH ?? env.Path ?? "";
  env[pathKey] = current ? `${exeDir}${delimiter}${current}` : exeDir;
  return env;
}

/** Frozen ProviderRegistry.environment(for: .claude, account:). Managed
 *  account launches are denied inherited API/auth overrides and receive both
 *  Claude config-directory keys plus the host-management marker. Default
 *  account launches deliberately keep the user's ordinary CLI environment. */
export function retargetClaudeEnvForAccount(
  base: Record<string, string>,
  claudeHome: string,
  managed: boolean,
): Record<string, string> {
  const env = { ...base };
  if (!managed) {
    delete env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST;
    env.CLAUDE_CONFIG_DIR = claudeHome;
    return env;
  }
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("ANTHROPIC_")
      || key.startsWith("CLAUDE_CODE_OAUTH")
      || key.startsWith("CLAUDE_CODE_USE_")
      || [
        "CLAUDE_CODE_API_KEY_HELPER_TTL_MS",
        "CLAUDE_CODE_SESSION_ACCESS_TOKEN",
        "CLAUDE_CODE_WEBSOCKET_AUTH_FILE_DESCRIPTOR",
        "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
        "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
      ].includes(key)
    ) delete env[key];
  }
  env.CLAUDE_CONFIG_DIR = claudeHome;
  env.CLAUDE_SECURESTORAGE_CONFIG_DIR = claudeHome;
  env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = "1";
  return env;
}

function validAbsoluteFile(path: string | undefined): string | null {
  if (!path || !isAbsolute(path) || path.includes("\0")) return null;
  try {
    return lstatSync(path).isFile() ? realpathSync(path) : null;
  } catch {
    return null;
  }
}

/** Resolve the pinned launch-time Claude runtime. Explicit fixture and real
 *  settings never merge; a conflict is an honest unsupported configuration. */
export function resolveClaudeRuntime(
  source: ClaudeRuntimeSource,
  dataRoot: string,
  opts: {
    platform?: NodeJS.Platform;
    treeCapability?: ProcessTreeCapability | undefined;
  } = {},
): ClaudeRuntimeConfig {
  const platform = opts.platform ?? process.platform;
  const treeCapability = opts.treeCapability ?? probeProcessTreeSupport({ platform });
  const userHome = platform === "win32" ? source.USERPROFILE ?? homedir() : source.HOME ?? homedir();
  const configuredHome = source.CLAUDE_CONFIG_DIR?.trim();
  const claudeHome = configuredHome && isAbsolute(configuredHome) && !configuredHome.includes("\0")
    ? configuredHome
    : join(userHome, ".claude");
  const base = {
    env: {},
    claudeHome,
    claudeHomeId: claudeHome,
    cliVersion: "unknown",
    treeCapability,
  };
  const fixtureScript = source.TIVANO_CLAUDE_FIXTURE?.trim();
  const fixtureNode = validAbsoluteFile(source.TIVANO_CLAUDE_NODE);
  const explicitExe = source.TIVANO_CLAUDE_EXECUTABLE?.trim();
  if (fixtureScript) {
    if (explicitExe) {
      return {
        ...base,
        mode: "unsupported",
        realUnavailableReason: "TIVANO_CLAUDE_FIXTURE and TIVANO_CLAUDE_EXECUTABLE cannot be combined",
      };
    }
    const script = validAbsoluteFile(fixtureScript);
    if (!script?.endsWith(".mjs") || !fixtureNode) {
      return {
        ...base,
        mode: "unsupported",
        realUnavailableReason: "TIVANO_CLAUDE_FIXTURE requires an absolute .mjs fixture and TIVANO_CLAUDE_NODE",
      };
    }
    const privateHome = join(dataRoot, "claude-fixture-home");
    return {
      ...base,
      mode: "fixture",
      fixtureNode,
      fixtureScript: script,
      env: buildClaudeFixtureEnv(privateHome, platform),
      claudeHome: privateHome,
      claudeHomeId: privateHome,
      cliVersion: "fixture",
    };
  }
  const candidate = explicitExe ?? detectClaudeExecutable(source, platform) ?? undefined;
  if (!candidate) return { ...base, mode: "unconfigured" };
  let executable: string;
  try {
    executable = validateClaudeExecutable(candidate, platform);
  } catch (err) {
    return {
      ...base,
      mode: "unsupported",
      realUnavailableReason: (err as Error).message,
    };
  }
  return {
    ...base,
    mode: "real",
    executable,
    env: buildRealClaudeEnv(claudeHome, executable, source, platform),
  };
}
