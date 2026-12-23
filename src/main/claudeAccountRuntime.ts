// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Main-process bridge between ClaudeAccountsManager and the attested Claude
// process/runtime. Translates the Claude portions of Tivano for macOS v3.4.0
// (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Services/Providers/ProviderRegistry.swift
//   Tivano/Services/Providers/PlanLimits.swift

import type { ChildProcess } from "node:child_process";
import type { ClaudeRuntimeConfig } from "./claudeCodeProvider";
import { retargetClaudeEnvForAccount } from "./claudeRuntimeConfig";
import { jobHelperProbeRunner, probePayloadExitCode, probeTransportFailure, type ProbeProcessResult } from "./codexStatusProbe";
import type { CodexRuntimeConfig } from "./codexRuntimeConfig";
import type { SpawnImpl, SpawnSpec } from "./stdioTransport";
import type { ClaudeCliResult, ClaudeUsageResponse } from "./claudeAccounts";

const OUTPUT_CAP = 64 * 1024;
const USAGE_CAP = 1024 * 1024;
const USAGE_URL = "https://api.anthropic.com/api/oauth/usage";

function appendBounded(existing: string, chunk: unknown): string {
  if (existing.length >= OUTPUT_CAP) return existing;
  const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
  return (existing + text).slice(0, OUTPUT_CAP);
}

function cliResultFromProbe(result: ProbeProcessResult): ClaudeCliResult {
  const transport = probeTransportFailure(result);
  return {
    code: probePayloadExitCode(result.code),
    stdout: result.stdout,
    stderr: result.stderr,
    ...(transport || result.spawnError ? { error: transport ?? result.spawnError } : {}),
    ...(result.timedOut ? { timedOut: true } : {}),
  };
}

/** Run a short official-CLI command through the same attested helper --run
 *  boundary used by other real provider probes. The caller supplies the
 *  account home only; paths and environment never enter the renderer. */
export async function runClaudeCliCommand(
  config: ClaudeRuntimeConfig,
  args: readonly string[],
  home: string,
  timeoutMs: number,
  spawnImpl?: SpawnImpl,
  cwd?: string,
): Promise<ClaudeCliResult> {
  if (config.mode !== "real" || !config.executable) {
    return { code: null, stdout: "", stderr: "", error: "Claude CLI not found." };
  }
  const managed = home.replace(/[\\/]+/g, "/").replace(/\/+$/, "").toLowerCase()
    !== config.claudeHome.replace(/[\\/]+/g, "/").replace(/\/+$/, "").toLowerCase();
  const env = retargetClaudeEnvForAccount(config.env, home, managed);
  if (!spawnImpl) {
    return cliResultFromProbe(await jobHelperProbeRunner(config as unknown as CodexRuntimeConfig)(
      config.executable,
      args,
      env,
      timeoutMs,
      cwd,
    ));
  }
  const spec: SpawnSpec = { executable: config.executable, args: [...args], cwd: cwd ?? home, env };
  let child: ChildProcess;
  try {
    child = spawnImpl(spec);
  } catch (error) {
    return { code: null, stdout: "", stderr: "", error: error instanceof Error ? error.message : String(error) };
  }
  return await new Promise<ClaudeCliResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: ClaudeCliResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* close result decides */ }
      finish({ code: null, stdout, stderr, timedOut: true });
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (chunk) => { stdout = appendBounded(stdout, chunk); });
    child.stderr?.on("data", (chunk) => { stderr = appendBounded(stderr, chunk); });
    child.on("error", (error) => finish({ code: null, stdout, stderr, error: error.message }));
    child.on("close", (code) => finish({ code, stdout, stderr }));
  });
}

/** Frozen fetchClaudeUsage: bearer OAuth token, Claude's beta header, JSON
 *  accept header, cli-shaped User-Agent when known, 15 second timeout and a
 *  one-megabyte response cap. Only the token stays inside main. */
export async function fetchClaudeUsage(accessToken: string, version?: string | undefined): Promise<ClaudeUsageResponse> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  timer.unref?.();
  try {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      "anthropic-beta": "oauth-2025-04-20",
      Accept: "application/json",
    };
    if (version) headers["User-Agent"] = `claude-cli/${version} (external, cli)`;
    const response = await fetch(USAGE_URL, { headers, signal: controller.signal });
    const buffer = Buffer.from(await response.arrayBuffer());
    return { status: response.status, body: buffer.subarray(0, USAGE_CAP).toString("utf8") };
  } finally {
    clearTimeout(timer);
  }
}

export function createClaudeAccountRuntime(config: ClaudeRuntimeConfig): {
  runCli?: (args: readonly string[], home: string, timeoutMs: number, cwd?: string) => Promise<ClaudeCliResult>;
  fetchUsage: (accessToken: string, version?: string | undefined) => Promise<ClaudeUsageResponse>;
  environmentForHome: (home: string) => Record<string, string>;
} {
  const available = config.mode === "real" && config.executable !== undefined;
  return {
    ...(available
      ? { runCli: (args: readonly string[], home: string, timeoutMs: number, cwd?: string) => runClaudeCliCommand(config, args, home, timeoutMs, undefined, cwd) }
      : {}),
    fetchUsage: fetchClaudeUsage,
    environmentForHome: (home) => {
      const managed = home.replace(/[\\/]+/g, "/").replace(/\/+$/, "").toLowerCase()
        !== config.claudeHome.replace(/[\\/]+/g, "/").replace(/\/+$/, "").toLowerCase();
      return retargetClaudeEnvForAccount(config.env, home, managed);
    },
  };
}
