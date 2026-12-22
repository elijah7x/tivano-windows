// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Main-process bridge between CodexAccountsManager and the attested Codex
// process runtime. Translates the Codex portions of:
//   Tivano/Services/Providers/ProviderRegistry.swift (auth probe)
//   Tivano/Services/Providers/CodexSession.swift (account-scoped app-server reads)
// from Tivano for macOS v3.4.0 (13d5b6355dba04b3bdf15579fd2918e0666885bb).

import type { ChildProcess } from "node:child_process";
import type { CodexAppServerProvider } from "./codexAppServerProvider";
import { buildRealCodexEnv } from "./codexRuntimeConfig";
import {
  jobHelperProbeRunner,
  probePayloadExitCode,
  probeTransportFailure,
  type ProbeProcessResult,
} from "./codexStatusProbe";
import type { SpawnImpl, SpawnSpec } from "./stdioTransport";
import type { CodexAccountProbe, CodexCliResult } from "./codexAccounts";
import type { ProviderAccountAuth } from "../shared/providerAccounts";

const OUTPUT_CAP = 64 * 1024;

function appendBounded(existing: string, chunk: unknown): string {
  if (existing.length >= OUTPUT_CAP) return existing;
  const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
  return (existing + text).slice(0, OUTPUT_CAP);
}

/** Translate the attested helper's --run result into the payload-level CLI
 *  result account operations consume. A raw helper exit below the encoding
 *  base is transport failure, never a fabricated payload status. */
export function codexCliResultFromProbe(result: ProbeProcessResult): CodexCliResult {
  const transport = probeTransportFailure(result);
  return {
    code: probePayloadExitCode(result.code),
    stdout: result.stdout,
    stderr: result.stderr,
    ...(transport || result.spawnError ? { error: transport ?? result.spawnError } : {}),
    ...(result.timedOut ? { timedOut: true } : {}),
  };
}

/** Run one short Codex CLI command through the helper's --run exit-code
 *  channel. Real account operations must not use the byte-proxy app-server
 *  mode: without the payload exit code, sign-in and login-status probes are
 *  not evidence. Tests can inject a plain spawn implementation. */
export async function runCodexCliCommand(
  provider: CodexAppServerProvider,
  args: readonly string[],
  home: string,
  timeoutMs: number,
  spawnImpl?: SpawnImpl,
): Promise<CodexCliResult> {
  if (provider.config.mode !== "real" || !provider.config.executable) {
    return { code: null, stdout: "", stderr: "", error: "Codex CLI not found." };
  }
  const env = buildRealCodexEnv(home, provider.config.executable);
  if (!spawnImpl) {
    return codexCliResultFromProbe(await jobHelperProbeRunner(provider.config)(
      provider.config.executable,
      args,
      env,
      timeoutMs,
    ));
  }
  const spec: SpawnSpec = {
    executable: provider.config.executable,
    args: [...args],
    cwd: process.cwd(),
    env,
  };
  let child: ChildProcess;
  try {
    child = spawnImpl(spec);
  } catch (error) {
    return { code: null, stdout: "", stderr: "", error: error instanceof Error ? error.message : String(error) };
  }
  return await new Promise<CodexCliResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: CodexCliResult) => {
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

/** Frozen ProviderRegistry.auth(.codex): `codex login status`, signed in only
 *  when the command succeeds AND its output names a login/API key. */
export function parseCodexLoginStatus(result: CodexCliResult): ProviderAccountAuth {
  if (result.error || result.timedOut) return { kind: "unknown" };
  const text = `${result.stdout}\n${result.stderr}`;
  const signedIn = /logged in|api key configured/i.test(text);
  return result.code === 0 && signedIn ? { kind: "signedIn" } : { kind: "signedOut" };
}

export function createCodexAccountRuntime(provider: CodexAppServerProvider): {
  probe: CodexAccountProbe;
  runCli?: (args: readonly string[], home: string, timeoutMs: number) => Promise<CodexCliResult>;
} {
  const available = provider.config.mode === "real" && provider.config.executable !== undefined;
  return {
    probe: {
      authStatus: async (home) => {
        if (!available) return { kind: "unknown" };
        return parseCodexLoginStatus(await runCodexCliCommand(provider, ["login", "status"], home, 20_000));
      },
      readPlanLimits: (home) => provider.readPlanLimitsOneShot(home),
    },
    ...(available
      ? { runCli: (args: readonly string[], home: string, timeoutMs: number) => runCodexCliCommand(provider, args, home, timeoutMs) }
      : {}),
  };
}
