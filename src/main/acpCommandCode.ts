// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Command Code ACP helpers ported from Tivano for macOS v3.4.0
// (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Services/Providers/ACPSession+CommandCode.swift

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined;
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const num = (v: unknown): number | undefined => typeof v === "number" && Number.isFinite(v) ? v : undefined;

export const COMMAND_CODE_RATE_LIMIT_FALLBACK =
  "Command Code is rate limited. Wait for the window to reset, or buy on-demand credits, which are never throttled.";

export function isCommandCodeRateLimitMessage(text: string): boolean {
  const lowered = text.toLowerCase();
  return lowered.includes("rate limit") || lowered.includes("usage exceeded")
    || lowered.includes("window limit") || lowered.includes("usage limit");
}

export function isCommandCodeUnauthenticated(error: { message: string; data?: unknown }): boolean {
  return /not authenticated/i.test(error.message) || str(obj(error.data)?.code) === "AUTH_REQUIRED";
}

function parseResetTimestamp(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  const numeric = num(value) ?? (typeof value === "string" && value.trim() && Number.isFinite(Number(value)) ? Number(value) : undefined);
  if (numeric !== undefined && numeric > 0) return Math.round((numeric > 1e11 ? numeric / 1000 : numeric) * 1000);
  if (typeof value !== "string" || !value.trim()) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Epoch milliseconds for the reset instant in a structured usage-limit error. */
export function commandCodeUsageLimitReset(data: unknown): number | undefined {
  const root = obj(data);
  if (!root) return undefined;
  const candidates = [
    root.resetsAt,
    root.resetAt,
    obj(root.usageLimit)?.resetsAt,
    obj(root.usageLimit)?.resetAt,
    obj(root.window)?.resetsAt,
    obj(root.window)?.resetAt,
  ];
  for (const candidate of candidates) {
    const parsed = parseResetTimestamp(candidate);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

export interface CommandCodeUsageLimit {
  resetsAt?: number | undefined;
  message: string;
}

export function commandCodeUsageLimitFailure(error: { message: string; data?: unknown }): CommandCodeUsageLimit | undefined {
  const data = obj(error.data);
  if (str(data?.kind) !== "usage_limit" && !isCommandCodeRateLimitMessage(error.message)) return undefined;
  const generic = new Set(["", "Internal error", "The agent returned an error."]);
  const rpcText = error.message.trim();
  const dataText = str(data?.message)?.trim() ?? "";
  const message = !generic.has(rpcText)
    ? rpcText
    : dataText && !generic.has(dataText)
      ? dataText
      : COMMAND_CODE_RATE_LIMIT_FALLBACK;
  const resetsAt = commandCodeUsageLimitReset(data);
  return { ...(resetsAt !== undefined ? { resetsAt } : {}), message };
}

/** Frozen isUnsupportedACPSubcommand: recognizes the common npm/CLI usage
 *  failures without trusting arbitrary stderr as user-facing text. */
export function isUnsupportedCommandCodeAcpSubcommand(text: string): boolean {
  const lowered = text.toLowerCase();
  if (
    lowered.includes("unknown command") || lowered.includes("unknown subcommand")
    || lowered.includes("unrecognized command") || lowered.includes("invalid subcommand")
    || lowered.includes("unknown argument") || lowered.includes("unexpected argument")
  ) return lowered.includes("acp") || lowered.includes("usage") || lowered.includes("cmd");
  if (lowered.includes("invalid command") && lowered.includes("acp")) return true;
  if (lowered.includes("usage:") && (lowered.includes("cmd ") || lowered.includes("command-code") || lowered.includes("--output-format"))) return true;
  return lowered.includes("run 'cmd --help'") || lowered.includes("run \"cmd --help\"");
}

/** Frozen parsedAgentVersion: accepts a numeric semver prefix, optional leading
 *  v, and `-pre`/`+build` suffixes on the patch component. */
export function parseCommandCodeAgentVersion(version: string): [number, number, number] | undefined {
  let cleaned = version.trim();
  if (/^v\d/i.test(cleaned)) cleaned = cleaned.slice(1);
  const parts = cleaned.split(".");
  if (parts.length < 3 || !/^\d+$/.test(parts[0]!) || !/^\d+$/.test(parts[1]!)) return undefined;
  const patch = /^(\d+)([-+].*)?$/.exec(parts[2]!);
  if (!patch) return undefined;
  return [Number(parts[0]), Number(parts[1]), Number(patch[1])];
}

/** Last non-empty stderr lines, bounded like TextCleanup.lastLines. */
export function lastTextLines(text: string, maximum = 4): string | undefined {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return undefined;
  return lines.slice(-maximum).join("\n");
}
