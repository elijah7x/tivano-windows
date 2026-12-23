// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-93: Devin version/sign-in probes translated from Tivano for macOS
// v3.4.0 (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Services/Providers/ProviderRegistry.swift
//     (refresh/auth and devin auth status)
// Windows adaptation: every real CLI probe runs inside the attested
// Job-helper --run boundary. Tivano reads only bounded stdout/stderr; it
// never opens Devin's configuration or credential files itself.

import {
  JOB_HELPER_RUN_EXIT_BASE,
} from "./providerProcessLifecycle";
import {
  jobHelperProbeRunner,
  probePayloadExitCode,
  stripAnsi,
  type ProbeProcessResult,
  type ProbeRunner,
} from "./codexStatusProbe";
import type { CodexRuntimeConfig } from "./codexRuntimeConfig";

export type DevinRuntimeConfig = Pick<
  CodexRuntimeConfig,
  "mode" | "executable" | "env" | "treeCapability" | "realUnavailableReason"
>;

export type DevinAuthState = "unknown" | "signedOut" | "signedIn";

export interface DevinInstallationStatus {
  state: "notInstalled" | "unsupported" | "ready";
  executable: string | null;
  version: string;
  auth: DevinAuthState;
  authMessage?: string;
  checkedAt: number;
  reason?: string;
}

function devinTransportFailure(result: ProbeProcessResult): string | null {
  if (result.timedOut) return "Devin CLI probe timed out.";
  if (result.spawnError) return result.spawnError;
  if (result.code !== null && result.code < JOB_HELPER_RUN_EXIT_BASE)
    return `job-helper --run failed before payload evidence could be trusted (exit ${result.code})`;
  return null;
}

function boundedMessage(text: string): string | undefined {
  const clean = stripAnsi(text).trim();
  if (!clean) return undefined;
  return clean.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(-2).join(" ").slice(0, 300);
}

export function parseDevinVersion(text: string): string | null {
  const clean = stripAnsi(text);
  const match = /\b(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(clean);
  return match?.[1] ?? null;
}

/** Frozen ProviderRegistry.auth(.devin): `devin auth status` decides sign-in
 *  from its own output. A Name row is the only account detail surfaced; all
 *  token/credential state remains inside Devin CLI. Transport failure is
 *  unknown, never signed-out evidence. */
export function parseDevinAuthStatus(result: ProbeProcessResult): {
  auth: DevinAuthState;
  message?: string;
} {
  if (result.timedOut) return { auth: "unknown", message: "Devin sign-in check timed out." };
  if (result.spawnError) return { auth: "unknown", message: result.spawnError };
  const text = stripAnsi(result.stdout + result.stderr);
  if (/not logged in/i.test(text)) {
    return {
      auth: "signedOut",
      ...(boundedMessage(text) ? { message: boundedMessage(text)! } : {}),
    };
  }
  if (/logged in/i.test(text)) {
    const name = /^Name:\s*(.+)$/im.exec(text)?.[1]?.trim();
    return {
      auth: "signedIn",
      ...(name ? { message: name } : {}),
    };
  }
  return {
    auth: "unknown",
    ...(boundedMessage(text) ? { message: boundedMessage(text)! } : {}),
  };
}

/** Launch discovery is trusted-main input here. Like the macOS registry,
 *  installation evidence is the CLI's own version/auth output; unlike a file
 *  probe, Tivano never infers sign-in by opening Devin's credential store. */
export async function probeDevinInstallation(
  config: DevinRuntimeConfig,
  runner: ProbeRunner = jobHelperProbeRunner(config),
): Promise<DevinInstallationStatus> {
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
  const versionTransport = devinTransportFailure(versionResult);
  const versionPayloadCode = probePayloadExitCode(versionResult.code);
  const version = versionTransport || versionPayloadCode !== 0
    ? null
    : parseDevinVersion(versionResult.stdout + versionResult.stderr);

  // Frozen ProviderRegistry.refresh: version and auth are independent probes.
  // An unreadable or newly formatted version string never suppresses the CLI's
  // own auth-status evidence; only helper/transport failure makes the whole
  // installation verdict unsupported.
  const authResult = await runner(config.executable, ["auth", "status"], config.env, 20_000);
  const authTransport = devinTransportFailure(authResult);
  const auth = authTransport
    ? { auth: "unknown" as const, message: authTransport }
    : parseDevinAuthStatus(authResult);
  const transportProblem = versionTransport ?? authTransport;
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
