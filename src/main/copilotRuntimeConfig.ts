// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// GitHub Copilot executable discovery/environment and MCP launch arguments,
// translated from Tivano for macOS v3.5.1:
//   Tivano/Services/Providers/ProviderRegistry.swift
//   Tivano/Services/MCP/MCPProviderConfig.swift
// Discovery is a bounded filesystem existence check only. It never launches
// the CLI, reads credentials, or accepts a renderer-supplied executable path.

import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import type { McpServerConfig } from "../shared/mcp";
import { buildOpenCodeEnvironment, validateAcpExecutable } from "./acpRuntimeConfig";
import type { CodexRuntimeConfig } from "./codexRuntimeConfig";

/** Same bounded real-CLI runtime shape as the other trusted-main agent
 *  providers; credentials remain inside Copilot CLI. */
export type CopilotRuntimeConfig = Pick<
  CodexRuntimeConfig,
  "mode" | "executable" | "env" | "treeCapability" | "realUnavailableReason"
>;

function localProbePath(candidate: string, platform: NodeJS.Platform): boolean {
  if (!candidate || candidate.includes("\0") || /^file:/i.test(candidate)) return false;
  if (candidate.startsWith("\\\\") || candidate.startsWith("//")) return false;
  return platform === "win32"
    ? /^[A-Za-z]:/.test(candidate) && (candidate[2] === "\\" || candidate[2] === "/")
    : candidate.startsWith("/");
}

async function validated(candidate: string | null | undefined, platform: NodeJS.Platform): Promise<string | null> {
  if (!candidate) return null;
  try {
    return await validateAcpExecutable(candidate, platform);
  } catch {
    return null;
  }
}

/** Native Copilot CLI discovery. npm installs the win32 binary inside the
 *  @github/copilot-win32-* optional package even though its PATH shim is a
 *  script; only the embedded/native copilot.exe is launchable under Tivano's
 *  no-shell process boundary. WinGet/MSI/zip installs are native already. */
export async function detectCopilotExecutable(
  source: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  const explicit = source.TIVANO_COPILOT_EXECUTABLE?.trim();
  if (explicit) return validated(explicit, platform);
  const names = platform === "win32" ? ["copilot.exe"] : ["copilot", "copilot.exe"];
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
  const npmRoot = source.APPDATA ? join(source.APPDATA, "npm", "node_modules") : null;
  const archPackage = process.arch === "arm64" ? "copilot-win32-arm64" : "copilot-win32-x64";
  const candidates = platform === "win32"
    ? [
        npmRoot ? join(npmRoot, "@github", "copilot", "node_modules", "@github", archPackage, "copilot.exe") : null,
        npmRoot ? join(npmRoot, "@github", archPackage, "copilot.exe") : null,
        npmRoot ? join(npmRoot, "@github", "copilot-win32-x64", "copilot.exe") : null,
        npmRoot ? join(npmRoot, "@github", "copilot-win32-arm64", "copilot.exe") : null,
        source.LOCALAPPDATA ? join(source.LOCALAPPDATA, "Microsoft", "WinGet", "Links", "copilot.exe") : null,
        source.LOCALAPPDATA ? join(source.LOCALAPPDATA, "copilot-cli", "copilot.exe") : null,
        source.LOCALAPPDATA ? join(source.LOCALAPPDATA, "Programs", "GitHub Copilot CLI", "copilot.exe") : null,
        source.LOCALAPPDATA ? join(source.LOCALAPPDATA, "Programs", "copilot-cli", "copilot.exe") : null,
        home ? join(home, ".copilot", "bin", "copilot.exe") : null,
        home ? join(home, ".local", "bin", "copilot.exe") : null,
        source.ProgramFiles ? join(source.ProgramFiles, "GitHub Copilot CLI", "copilot.exe") : null,
        source.PROGRAMFILES ? join(source.PROGRAMFILES, "GitHub Copilot CLI", "copilot.exe") : null,
      ]
    : [
        home ? join(home, ".copilot", "bin", "copilot") : null,
        home ? join(home, ".local", "bin", "copilot") : null,
        "/usr/local/bin/copilot",
        "/opt/homebrew/bin/copilot",
      ];
  for (const candidate of candidates) {
    const hit = await validated(candidate, platform);
    if (hit) return hit;
  }
  return null;
}

/** Frozen ProviderRegistry.environment(for:) adapted to Windows: the login
 *  environment with the executable directory first on PATH. Copilot account
 *  and credential state stays inside the CLI. */
export function buildCopilotEnvironment(
  executable: string,
  source: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  return buildOpenCodeEnvironment(executable, source, platform);
}

function copilotUserConfigPath(
  source: Record<string, string | undefined>,
  platform: NodeJS.Platform,
): string | null {
  const home = platform === "win32" ? source.USERPROFILE : source.HOME;
  return home ? join(home, ".copilot", "mcp-config.json") : null;
}

function copilotUserServerNamesFromText(text: string): string[] {
  try {
    const parsed: unknown = JSON.parse(text);
    const root = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    const servers = typeof root.mcpServers === "object" && root.mcpServers !== null && !Array.isArray(root.mcpServers)
      ? root.mcpServers as Record<string, unknown>
      : {};
    return Object.keys(servers).sort();
  } catch {
    return [];
  }
}

/** Names in ~/.copilot/mcp-config.json. This intentionally reads only object
 *  keys; server command/env values can contain secrets and never enter the
 *  launch argument builder or diagnostics. */
export function copilotUserServerNamesSync(
  source: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const path = copilotUserConfigPath(source, platform);
  if (!path) return [];
  try {
    return copilotUserServerNamesFromText(readFileSync(path, "utf8"));
  } catch {
    return [];
  }
}

/** Async form used during provider bootstrap; turn-time session construction
 *  uses the synchronous variant above because ProviderAdapter.start is sync. */
export async function copilotUserServerNames(
  source: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<string[]> {
  const path = copilotUserConfigPath(source, platform);
  if (!path) return [];
  try {
    return copilotUserServerNamesFromText(await readFile(path, "utf8"));
  } catch {
    return [];
  }
}

/** Frozen MCPProviderConfig.copilot: the resolved Settings server's stable
 *  id is the JSON key; command/env/header values stay inside the per-process
 *  config file and are never put on argv. */
export function copilotMcpServers(
  servers: readonly McpServerConfig[],
): Record<string, Record<string, unknown>> | undefined {
  const out: Record<string, Record<string, unknown>> = {};
  const seen = new Set<string>();
  for (const server of servers) {
    if (server.enabled === false) continue;
    const key = server.id.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (server.transport === "http") {
      const url = server.url?.trim();
      if (!url) continue;
      out[key] = {
        type: "http",
        url,
        headers: { ...(server.headers ?? {}) },
        tools: ["*"],
      };
    } else {
      const command = server.command.trim();
      if (!command) continue;
      out[key] = {
        type: "local",
        command,
        args: server.args.filter((arg) => typeof arg === "string"),
        env: { ...(server.env ?? {}) },
        tools: ["*"],
      };
    }
  }
  return Object.keys(out).length ? out : undefined;
}

/** Frozen MCPProviderConfig.sessionConfigFile: one per-app-process Copilot
 *  config under Tivano's state directory. Stale session files belonged to
 *  dead launches and are removed before the current one is written. */
export function writeCopilotSessionConfig(
  servers: readonly McpServerConfig[],
  stateDirectory: string,
  pid: number = process.pid,
): string | null {
  const mcpServers = copilotMcpServers(servers);
  if (!mcpServers) return null;
  mkdirSync(stateDirectory, { recursive: true });
  const file = join(stateDirectory, `copilot-session-${pid}.json`);
  for (const name of readdirSync(stateDirectory)) {
    if (name.startsWith("copilot-session-") && name !== `copilot-session-${pid}.json`)
      rmSync(join(stateDirectory, name), { force: true });
  }
  const tmp = `${file}.tmp-${Date.now()}`;
  try {
    writeFileSync(tmp, `${JSON.stringify({ mcpServers })}\n`, { encoding: "utf8", mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch { /* NTFS ACLs are the private-store counterpart. */ }
    renameSync(tmp, file);
    try { chmodSync(file, 0o600); } catch { /* best effort where POSIX modes apply */ }
  } finally {
    rmSync(tmp, { force: true });
  }
  return file;
}

/** Frozen MCPProviderConfig.copilotArguments. Connected Settings servers are
 *  the only MCP servers the session sees: they ride in a per-process JSON
 *  file named by `@<path>`, user servers outside that set are disabled by
 *  name, and Copilot's builtin GitHub MCP is disabled when Settings owns a
 *  `github` server. With no connected servers the frozen function returns no
 *  arguments at all. */
export function copilotSessionMcpArgumentsForServers(
  servers: readonly McpServerConfig[],
  stateDirectory: string,
  source: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const mcpServers = copilotMcpServers(servers);
  if (!mcpServers) return [];
  let configPath: string | null = null;
  try {
    configPath = writeCopilotSessionConfig(servers, stateDirectory);
  } catch {
    return [];
  }
  if (!configPath) return [];
  const ids = new Set(Object.keys(mcpServers));
  const args = ["--additional-mcp-config", `@${configPath}`];
  for (const name of copilotUserServerNamesSync(source, platform)) {
    if (!ids.has(name)) args.push("--disable-mcp-server", name);
  }
  if (ids.has("github")) args.push("--disable-builtin-mcps");
  return args;
}

/** Probe sessions never inherit the user's own MCP servers or Copilot's
 *  builtins, matching MCPProviderConfig.copilotProbeArguments. */
export async function copilotProbeMcpArguments(
  source: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<string[]> {
  const args: string[] = [];
  for (const name of await copilotUserServerNames(source, platform))
    args.push("--disable-mcp-server", name);
  args.push("--disable-builtin-mcps");
  return args;
}
