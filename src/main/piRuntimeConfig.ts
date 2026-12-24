// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Pi/omp CLI discovery, support-file installation and RPC probe helpers
// translated from Tivano for macOS v3.5.1
// (3a5aed4f306ca57c5dbfa5cc364acc53d78a9e7b):
//   Tivano/Services/Providers/PiCLI.swift
//   Tivano/Services/Providers/PiCLISupport.swift
// Windows adaptation: npm .cmd/.bat shims are never spawned. Pi's npm entry
// point is launched only as a script argument to a native node.exe; omp uses
// its native omp.exe. Discovery is bounded filesystem evidence only — it never
// launches the CLI and never opens credential files.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { stat } from "node:fs/promises";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { OMP_GATE_EXTENSION_SOURCE, PI_GATE_EXTENSION_SOURCE } from "./piGateExtensionSource";

export const PI_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type PiThinkingLevel = (typeof PI_THINKING_LEVELS)[number];

export function isPiThinkingLevel(value: string | undefined): value is PiThinkingLevel {
  return value !== undefined && (PI_THINKING_LEVELS as readonly string[]).includes(value);
}

function localProbePath(candidate: string, platform: NodeJS.Platform): boolean {
  if (!candidate || candidate.includes("\0") || /^file:/i.test(candidate)) return false;
  if (candidate.startsWith("\\\\") || candidate.startsWith("//")) return false;
  return platform === "win32"
    ? /^[A-Za-z]:/.test(candidate) && (candidate[2] === "\\" || candidate[2] === "/")
    : candidate.startsWith("/");
}

async function fileExists(candidate: string | null | undefined, platform: NodeJS.Platform): Promise<string | null> {
  if (!candidate || !localProbePath(candidate, platform)) return null;
  try {
    if (!(await stat(candidate)).isFile()) return null;
    return candidate;
  } catch {
    return null;
  }
}

async function validateNativeExecutable(candidate: string | null | undefined, platform: NodeJS.Platform, label: string): Promise<string | null> {
  if (!candidate) return null;
  if (/\.(cmd|bat)$/i.test(candidate)) return null;
  const hit = await fileExists(candidate, platform);
  return hit && /\.(exe|com)$/i.test(hit) ? hit : null;
}

function pathDirectories(source: Record<string, string | undefined>, platform: NodeJS.Platform): string[] {
  const value = platform === "win32" ? source.PATH ?? source.Path ?? "" : source.PATH ?? "";
  return value.split(delimiter).map((entry) => entry.trim()).filter((entry) => entry.length > 0);
}

/** Native node.exe discovery used only to host Pi's installed JavaScript entry
 *  point. PATH wins, then the standard system/user install locations. */
export async function detectNodeExecutable(
  source: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  const explicit = source.TIVANO_PI_NODE_EXECUTABLE?.trim();
  const explicitHit = await validateNativeExecutable(explicit, platform, "node");
  if (explicitHit) return explicitHit;
  for (const dir of pathDirectories(source, platform)) {
    for (const name of platform === "win32" ? ["node.exe"] : ["node", "node.exe"]) {
      const hit = await validateNativeExecutable(join(dir, name), platform, "node");
      if (hit) return hit;
    }
  }
  if (platform !== "win32") return null;
  const candidates = [
    source.ProgramFiles ? join(source.ProgramFiles, "nodejs", "node.exe") : null,
    source.PROGRAMFILES ? join(source.PROGRAMFILES, "nodejs", "node.exe") : null,
    source.LOCALAPPDATA ? join(source.LOCALAPPDATA, "Programs", "nodejs", "node.exe") : null,
  ];
  for (const candidate of candidates) {
    const hit = await validateNativeExecutable(candidate, platform, "node");
    if (hit) return hit;
  }
  return null;
}

export interface PiLaunch {
  /** Native executable passed to the process transport. */
  executable: string;
  /** Script arguments placed before Pi's own arguments. */
  argsPrefix: string[];
  /** Installed Pi JavaScript entry point when the npm layout is used. */
  cliPath?: string;
  /** User-facing/diagnostic CLI identity (the script, not node.exe). */
  cliExecutable: string;
}

async function piScriptLaunch(cliPath: string, source: Record<string, string | undefined>, platform: NodeJS.Platform): Promise<PiLaunch | null> {
  const script = await fileExists(cliPath, platform);
  if (!script || !/\.js$/i.test(script)) return null;
  const node = await detectNodeExecutable(source, platform);
  if (!node) return null;
  return { executable: node, argsPrefix: [script], cliPath: script, cliExecutable: script };
}

/** Resolve the official npm package entry point without ever treating pi.cmd
 *  as an executable. A native pi.exe remains accepted for a future Windows
 *  port; today the public Windows install is npm's JavaScript entry point. */
export async function detectPiLaunch(
  source: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<PiLaunch | null> {
  const explicit = source.TIVANO_PI_EXECUTABLE?.trim();
  if (explicit) {
    const native = await validateNativeExecutable(explicit, platform, "pi");
    if (native) return { executable: native, argsPrefix: [], cliExecutable: native };
    if (/\.js$/i.test(explicit)) {
      const scripted = await piScriptLaunch(explicit, source, platform);
      if (scripted) return scripted;
    }
    return null;
  }

  const scriptCandidates: (string | null)[] = [];
  if (platform === "win32") {
    scriptCandidates.push(
      source.APPDATA ? join(source.APPDATA, "npm", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js") : null,
    );
    // A custom npm prefix on PATH is recognized by its pi.cmd shim. The shim
    // itself is only layout evidence and is never spawned.
    for (const dir of pathDirectories(source, platform)) {
      const shim = join(dir, "pi.cmd");
      if (await fileExists(shim, platform)) {
        scriptCandidates.push(join(dir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js"));
      }
    }
  } else {
    scriptCandidates.push(
      source.HOME ? join(source.HOME, ".npm-global", "lib", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js") : null,
      "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
      "/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
    );
  }
  for (const candidate of scriptCandidates) {
    if (!candidate) continue;
    const launch = await piScriptLaunch(candidate, source, platform);
    if (launch) return launch;
  }

  // Future/native fallback: a real pi executable, never a shell shim.
  for (const dir of pathDirectories(source, platform)) {
    for (const name of platform === "win32" ? ["pi.exe"] : ["pi", "pi.exe"]) {
      const hit = await validateNativeExecutable(join(dir, name), platform, "pi");
      if (hit) return { executable: hit, argsPrefix: [], cliExecutable: hit };
    }
  }
  return null;
}

/** omp's Windows installer writes a native executable; npm script shims remain
 *  launch-refused. Discovery is a filesystem check only. */
export async function detectOmpExecutable(
  source: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  const explicit = source.TIVANO_OMP_EXECUTABLE?.trim();
  const explicitHit = await validateNativeExecutable(explicit, platform, "omp");
  if (explicitHit) return explicitHit;
  if (explicit) return null;
  for (const dir of pathDirectories(source, platform)) {
    for (const name of platform === "win32" ? ["omp.exe"] : ["omp", "omp.exe"]) {
      const hit = await validateNativeExecutable(join(dir, name), platform, "omp");
      if (hit) return hit;
    }
  }
  if (platform !== "win32") {
    const home = source.HOME;
    for (const candidate of [home ? join(home, ".local", "bin", "omp") : null, "/usr/local/bin/omp", "/opt/homebrew/bin/omp"]) {
      const hit = await validateNativeExecutable(candidate, platform, "omp");
      if (hit) return hit;
    }
    return null;
  }
  const home = source.USERPROFILE;
  const candidates = [
    source.LOCALAPPDATA ? join(source.LOCALAPPDATA, "omp", "omp.exe") : null,
    home ? join(home, ".omp", "bin", "omp.exe") : null,
    home ? join(home, ".local", "bin", "omp.exe") : null,
    source.LOCALAPPDATA ? join(source.LOCALAPPDATA, "Programs", "omp", "omp.exe") : null,
    source.ProgramFiles ? join(source.ProgramFiles, "omp", "omp.exe") : null,
    source.PROGRAMFILES ? join(source.PROGRAMFILES, "omp", "omp.exe") : null,
  ];
  for (const candidate of candidates) {
    const hit = await validateNativeExecutable(candidate, platform, "omp");
    if (hit) return hit;
  }
  return null;
}

/** Frozen ProviderRegistry.environment(for:) adapted to Windows: start from
 *  the login environment and put the native executable directory first on
 *  PATH. Tivano does not read or rewrite provider credential state. */
export function buildPiEnvironment(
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

export const buildOmpEnvironment = buildPiEnvironment;

/** Pi's agent configuration directory. This is used for locating session
 *  state owned by Pi; Tivano never opens auth/credential values inside it. */
export function piConfigDirectory(environment: Record<string, string | undefined> = process.env): string {
  const configured = environment.PI_CODING_AGENT_DIR?.trim();
  if (configured) return configured;
  const home = environment.USERPROFILE ?? environment.HOME ?? "";
  return join(home, ".pi", "agent");
}

/** Writes `contents` into `directory/name`, replacing the file only when the
 *  bytes changed (frozen PiCLISupport.installFile). */
export function writeInstallFile(directory: string, name: string, contents: string): string {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, name);
  let current: string | null = null;
  try {
    current = readFileSync(file, "utf8");
  } catch {
    // Missing/unreadable files are replaced below.
  }
  if (current !== contents) writeFileSync(file, contents, { encoding: "utf8", mode: 0o600 });
  return file;
}

export function installPiGateExtension(supportDirectory: string): string {
  return writeInstallFile(supportDirectory, "tivano-gate.ts", PI_GATE_EXTENSION_SOURCE);
}

export function piGateDirectory(supportDirectory: string): string {
  const directory = join(supportDirectory, "gates");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return directory;
}

export function writePiGate(
  file: string,
  fields: {
    runtimeMode: string;
    interactionMode: string;
    finalReport: boolean;
    systemPrompt?: string;
    extra?: Record<string, unknown>;
  }): void {
  if (!isAbsolute(file)) throw new Error("Pi gate file must be an absolute path");
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const payload: Record<string, unknown> = {
    runtimeMode: fields.runtimeMode,
    interactionMode: fields.interactionMode,
    finalReport: fields.finalReport,
    systemPrompt: fields.systemPrompt ?? "",
    ...(fields.extra ?? {}),
  };
  writeFileSync(file, `${JSON.stringify(payload)}\n`, { encoding: "utf8", mode: 0o600 });
}

/** omp's extension is deliberately separate from Pi's: rpc-ui exposes xd device
 *  tools and subagent hooks that the simpler Pi gate does not know. */
export function installOmpGateExtension(supportDirectory: string): string {
  return writeInstallFile(supportDirectory, "tivano-gate.ts", OMP_GATE_EXTENSION_SOURCE);
}

/** Frozen OmpCLI.writeLaunchSettings: one per-session YAML overlay. It keeps
 *  shell/subagent work in the foreground, bounds task recursion, and disables
 *  folder auto-resume so a new chat can never inherit another conversation. */
export function writeOmpLaunchSettings(supportDirectory: string, id: string): string {
  const directory = join(supportDirectory, "launch");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, `${id}.yml`);
  const lines = [
    "autoResume: false",
    "bash:",
    "  autoBackground:",
    "    enabled: false",
    "async:",
    "  enabled: false",
    "task:",
    "  maxRecursionDepth: 1",
  ];
  writeFileSync(file, `${lines.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
  return file;
}
