// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-55: Codex version/sign-in probes translated from Tivano for macOS v3.4.0
// (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Services/Providers/ProviderRegistry.swift (refresh/auth)
// Windows adaptation: every real CLI probe runs inside the attested Job-helper
// --run boundary. Tivano reads only the command's bounded stdout/stderr; it
// never opens auth.json or any credential file itself.

import type { ChildProcess } from "node:child_process";
import { dirname } from "node:path";
import {
  JOB_HELPER_RUN_EXIT_BASE,
  JOB_HELPER_RUN_EXIT_MAX,
  makeJobHelperSpawnImpl,
  type ProcessTreeCapability,
} from "./providerProcessLifecycle";
import type { SpawnSpec } from "./stdioTransport";
import type { CodexRuntimeConfig } from "./codexRuntimeConfig";

export type CodexAuthState = "unknown" | "signedOut" | "signedIn";

export interface CodexInstallationStatus {
  state: "notInstalled" | "unsupported" | "ready";
  executable: string | null;
  version: string;
  auth: CodexAuthState;
  authMessage?: string;
  checkedAt: number;
  reason?: string;
}

export interface ProbeProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnError?: string;
}

export type ProbeRunner = (
  executable: string,
  args: readonly string[],
  env: Record<string, string>,
  timeoutMs: number,
  cwd?: string,
) => Promise<ProbeProcessResult>;

const OUTPUT_LIMIT = 64 * 1024;

function boundedAppend(current: string, chunk: Buffer): string {
  if (current.length >= OUTPUT_LIMIT) return current;
  return (current + chunk.toString("utf8")).slice(0, OUTPUT_LIMIT);
}

/** Run one payload inside the attested helper's --run exit-code channel. */
export function jobHelperProbeRunner(config: { treeCapability?: ProcessTreeCapability | undefined }): ProbeRunner {
  return (executable, args, env, timeoutMs, cwd) => {
    const cap = config.treeCapability;
    if (!cap?.supported || !cap.helperPath || cap.runCapable !== true) {
      return Promise.resolve({
        code: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        spawnError:
          cap?.reason ??
          "PROCESS_TREE_UNSUPPORTED: attested job-helper --run mode is unavailable",
      });
    }
    const spawnImpl = makeJobHelperSpawnImpl(cap.helperPath, "run");
    return new Promise((resolve) => {
      let child: ChildProcess;
      const spec: SpawnSpec = {
        executable,
        args: [...args],
        // Probes default to the executable directory because the user provider
        // home may not exist before first sign-in. A caller that proves a
        // working directory (for example Claude's workspace-scoped auth probe)
        // supplies that existing directory explicitly.
        cwd: cwd ?? dirname(executable),
        env,
      };
      try {
        child = spawnImpl(spec);
      } catch (err) {
        resolve({
          code: null,
          stdout: "",
          stderr: "",
          timedOut: false,
          spawnError: (err as Error).message,
        });
        return;
      }
      let stdout = "";
      let stderr = "";
      let done = false;
      const finish = (r: ProbeProcessResult) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(r);
      };
      const timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // close still decides; the helper owns tree teardown.
        }
        finish({ code: null, stdout, stderr, timedOut: true });
      }, timeoutMs);
      timer.unref?.();
      child.stdout?.on("data", (c: Buffer) => {
        stdout = boundedAppend(stdout, c);
      });
      child.stderr?.on("data", (c: Buffer) => {
        stderr = boundedAppend(stderr, c);
      });
      child.on("error", (err) => {
        finish({ code: null, stdout, stderr, timedOut: false, spawnError: err.message });
      });
      child.on("close", (code) => {
        finish({ code, stdout, stderr, timedOut: false });
      });
    });
  };
}

/** Decode the helper's --run channel: 1024+n is the payload's own exit code. */
export function probePayloadExitCode(helperCode: number | null): number | null {
  if (helperCode === null) return null;
  if (
    helperCode >= JOB_HELPER_RUN_EXIT_BASE &&
    helperCode <= JOB_HELPER_RUN_EXIT_BASE + JOB_HELPER_RUN_EXIT_MAX
  )
    return helperCode - JOB_HELPER_RUN_EXIT_BASE;
  return helperCode;
}

export function stripAnsi(text: string): string {
  return text.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "");
}

export function parseCodexVersion(text: string): string | null {
  const clean = stripAnsi(text).trim();
  const match = clean.match(/\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/);
  return match?.[1] ?? null;
}

/** Frozen ProviderRegistry.auth(.codex): login status succeeds AND its text
 * says logged in / API key configured. Everything else is signed out; probe
 * transport failure is unknown. */
export function parseCodexLoginStatus(result: ProbeProcessResult): {
  auth: CodexAuthState;
  message?: string;
} {
  if (result.timedOut) return { auth: "unknown", message: "Codex sign-in check timed out." };
  if (result.spawnError) return { auth: "unknown", message: result.spawnError };
  const text = stripAnsi(result.stdout + result.stderr);
  const code = probePayloadExitCode(result.code);
  const signedOutText = /not logged in|not signed in/i.test(text);
  const signedIn =
    !signedOutText && (/logged in/i.test(text) || /api key configured/i.test(text));
  if (code === 0 && signedIn) return { auth: "signedIn" };
  return {
    auth: "signedOut",
    ...(text.trim() ? { message: text.trim().split(/\r?\n/).slice(-2).join(" ").slice(0, 300) } : {}),
  };
}

/** A raw helper exit below the payload-encoding base is a helper/setup
 * failure, never payload evidence. Timeouts and spawn errors are transport
 * failures too: they must not fabricate a signed-out or version verdict. */
export function probeTransportFailure(result: ProbeProcessResult): string | null {
  if (result.timedOut) return "Codex probe timed out.";
  if (result.spawnError) return result.spawnError;
  if (
    result.code !== null &&
    result.code < JOB_HELPER_RUN_EXIT_BASE
  )
    return `job-helper --run failed before payload evidence could be trusted (exit ${result.code})`;
  return null;
}

export async function probeCodexInstallation(
  config: CodexRuntimeConfig,
  runner: ProbeRunner = jobHelperProbeRunner(config),
): Promise<CodexInstallationStatus> {
  const checkedAt = Date.now();
  if (config.mode !== "real" || !config.executable) {
    return {
      state: "notInstalled",
      executable: null,
      version: "unknown",
      auth: "unknown",
      checkedAt,
      ...(config.realUnavailableReason ? { reason: config.realUnavailableReason } : {}),
    };
  }
  if (!config.treeCapability.supported) {
    return {
      state: "unsupported",
      executable: config.executable,
      version: "unknown",
      auth: "unknown",
      checkedAt,
      ...((config.realUnavailableReason ?? config.treeCapability.reason)
        ? { reason: (config.realUnavailableReason ?? config.treeCapability.reason)! }
        : {}),
    };
  }
  if (config.treeCapability.runCapable !== true) {
    return {
      state: "unsupported",
      executable: config.executable,
      version: "unknown",
      auth: "unknown",
      checkedAt,
      reason: "PROCESS_TREE_UNSUPPORTED: attested job-helper does not advertise --run probes",
    };
  }

  const versionResult = await runner(config.executable, ["--version"], config.env, 20_000);
  const versionTransport = probeTransportFailure(versionResult);
  const versionPayloadCode = probePayloadExitCode(versionResult.code);
  const version = versionTransport || versionPayloadCode !== 0
    ? null
    : parseCodexVersion(versionResult.stdout + versionResult.stderr);
  const authResult = await runner(config.executable, ["login", "status"], config.env, 20_000);
  const authTransport = probeTransportFailure(authResult);
  const auth = authTransport
    ? { auth: "unknown" as const, message: authTransport }
    : parseCodexLoginStatus(authResult);
  // Frozen refresh keeps an installation visible even when --version alone
  // cannot be read; the sign-in probe is the transport verdict that decides
  // whether this installation status itself is trustworthy.
  const transportProblem = authTransport;
  return {
    state: transportProblem ? "unsupported" : "ready",
    executable: config.executable,
    version: version ?? "unknown",
    auth: auth.auth,
    ...(auth.message ? { authMessage: auth.message } : {}),
    checkedAt,
    ...(transportProblem ? { reason: transportProblem } : {}),
  };
}
