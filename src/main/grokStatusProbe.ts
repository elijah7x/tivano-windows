// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-90: Grok Build version/sign-in probes translated from Tivano for macOS
// v3.4.0 (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Services/Providers/ProviderRegistry.swift
//     (refresh/auth and grok whoami)
// Windows adaptation: every real CLI probe runs inside the attested
// Job-helper --run boundary. Tivano reads only bounded stdout/stderr; it
// never opens Grok's configuration or credential files itself.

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

export type GrokRuntimeConfig = Pick<
  CodexRuntimeConfig,
  "mode" | "executable" | "env" | "treeCapability" | "realUnavailableReason"
>;

export type GrokAuthState = "unknown" | "signedOut" | "signedIn";

export interface GrokInstallationStatus {
  state: "notInstalled" | "unsupported" | "ready";
  executable: string | null;
  version: string;
  auth: GrokAuthState;
  authMessage?: string;
  checkedAt: number;
  reason?: string;
}

function grokTransportFailure(result: ProbeProcessResult): string | null {
  if (result.timedOut) return "Grok Build probe timed out.";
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

/** Frozen isGrokBuildUnified. `version` is normally the already extracted
 *  ProviderStatus.version ("2.0.6"); raw --version text is accepted too. */
export function isGrokBuildUnified(versionOrOutput: string | null | undefined): boolean {
  if (!versionOrOutput) return false;
  const raw = /(?:^|\b)grok\s+(\d+)\.\d+/i.exec(versionOrOutput)?.[1] ?? /^(\d+)/.exec(versionOrOutput.trim())?.[1];
  return raw !== undefined && Number.parseInt(raw, 10) >= 2;
}

function parseWhoamiJSON(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text.trim());
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

/** Frozen ProviderRegistry.parseGrokWhoamiOutput/auth(.grok). Grok 2.x emits
 *  JSON on stdout; Grok 1.x's account line can be on stderr, so the plain-text
 *  fallback uses both streams. Only an account label/message is surfaced. */
export function parseGrokWhoami(result: ProbeProcessResult): {
  auth: GrokAuthState;
  message?: string;
} {
  if (result.timedOut) return { auth: "unknown", message: "Grok sign-in check timed out." };
  if (result.spawnError) return { auth: "unknown", message: result.spawnError };
  const stdout = stripAnsi(result.stdout);
  const stderr = stripAnsi(result.stderr);
  const combined = `${stdout}\n${stderr}`;
  const json = parseWhoamiJSON(stdout) ?? parseWhoamiJSON(combined);
  let authenticated: boolean | undefined;
  let account: string | undefined;
  if (json && typeof json.isAuthenticated === "boolean") {
    authenticated = json.isAuthenticated;
    const userInfo = json.userInfo && typeof json.userInfo === "object" && !Array.isArray(json.userInfo)
      ? json.userInfo as Record<string, unknown>
      : undefined;
    const user = json.user && typeof json.user === "object" && !Array.isArray(json.user)
      ? json.user as Record<string, unknown>
      : undefined;
    const nonEmpty = (value: unknown): string | undefined =>
      typeof value === "string" && value.length > 0 ? value : undefined;
    account = nonEmpty(userInfo?.email)
      ?? nonEmpty(json.email)
      ?? nonEmpty(json.userEmail)
      ?? nonEmpty(user?.email)
      ?? nonEmpty(json.name);
    const jsonMessage = nonEmpty(json.message);
    if (authenticated && !account && jsonMessage) {
      const messageMatch = /(?:Logged|Signed) in as\s+(\S+)/i.exec(jsonMessage);
      if (messageMatch?.[1]) account = messageMatch[1];
    }
  } else if (/not logged in|not signed in/i.test(combined)) {
    authenticated = false;
  } else {
    const match = /(?:Logged|Signed) in as\s+(\S+)/i.exec(combined);
    if (match?.[1]) {
      authenticated = true;
      account = match[1];
    }
  }
  if (authenticated === undefined) return { auth: "unknown", ...(boundedMessage(combined) ? { message: boundedMessage(combined)! } : {}) };
  const detail = authenticated ? boundedMessage(account ?? "") : undefined;
  return {
    auth: authenticated ? "signedIn" : "signedOut",
    ...(detail ? { message: detail } : {}),
  };
}

/** Launch discovery is trusted-main input here. Like Codex, transport failure
 *  means the installation verdict itself is unsupported/unknown rather than
 *  fabricated sign-in evidence. */
export async function probeGrokInstallation(
  config: GrokRuntimeConfig,
  runner: ProbeRunner = jobHelperProbeRunner(config),
): Promise<GrokInstallationStatus> {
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
  const versionTransport = grokTransportFailure(versionResult);
  const versionPayloadCode = probePayloadExitCode(versionResult.code);
  const versionText = stripAnsi(versionResult.stdout + versionResult.stderr);
  const versionMatch = /\d+\.\d+(?:\.\d+)?(?:[-.][0-9A-Za-z]+)?/.exec(versionText);
  const version = versionTransport || versionPayloadCode !== 0 || !versionMatch
    ? null
    : versionMatch[0];
  const versionProblem = versionTransport ?? (version ? null : "Grok Build version could not be read.");
  let auth: { auth: GrokAuthState; message?: string };
  let authTransport: string | null = null;
  if (!version) {
    auth = { auth: "unknown", message: versionProblem ?? "Grok Build version could not be read." };
  } else if (!isGrokBuildUnified(version)) {
    // Upstream 1.x reads GROK_HOME/auth.json. Windows deliberately keeps all
    // credential state inside the CLI/security boundary, so legacy sign-in is
    // honestly unknown rather than inferred by opening that file here.
    auth = {
      auth: "unknown",
      message: "Grok Build 1.x sign-in cannot be verified without the unified CLI; update Grok Build and sign in again.",
    };
  } else {
    const authResult = await runner(config.executable, ["whoami", "--format", "json"], config.env, 20_000);
    authTransport = grokTransportFailure(authResult);
    auth = authTransport
      ? { auth: "unknown" as const, message: authTransport }
      : parseGrokWhoami(authResult);
    const hasAPIKey = [config.env.XAI_API_KEY, process.env.XAI_API_KEY].some((value) => typeof value === "string" && value.trim().length > 0);
    if (auth.auth === "signedOut" && hasAPIKey) auth = { auth: "signedIn", message: "API key" };
  }
  const transportProblem = versionProblem ?? authTransport;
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
