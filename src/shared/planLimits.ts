// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Plan-limit models and Codex rate-limit parsing, translated from Tivano for
// macOS v3.4.0 (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Services/Providers/PlanLimits.swift
//   Tivano/Services/Providers/CodexSession.swift (readPlanLimits helpers)
// `percent` is the consumed percentage; every display path derives remaining
// headroom from it. All parsing is defensive and bounded — malformed provider
// data yields no window, never a fabricated one.

export type PlanProblemKind = "authentication" | "unavailable" | "noWindows";

export interface PlanLimitWindow {
  id: string;
  title: string;
  /** Consumed percentage, normally 0…100. */
  percent: number;
  /** Reset time in epoch milliseconds. */
  resetsAt?: number | undefined;
  detail?: string | undefined;
  kind: "quota" | "credits";
  /** Credits remaining when kind is "credits". */
  creditsRemaining?: number | undefined;
}

export interface PlanResetCredit {
  id: string;
  title?: string | undefined;
  detail?: string | undefined;
  expiresAt?: number | undefined;
}

export interface PlanResetCredits {
  availableCount: number;
  credits: PlanResetCredit[];
}

export interface PlanLimits {
  planName?: string | undefined;
  windows: PlanLimitWindow[];
  resetCredits?: PlanResetCredits | undefined;
  problem?: string | undefined;
  problemKind?: PlanProblemKind | undefined;
}

export type PlanResetOutcome = "reset" | "nothingToReset" | "noCredit" | "alreadyRedeemed";

const CODEX_EXPIRED_LOGIN_PROBLEM = "Codex's stored login has expired. Run `codex login` in a terminal, then check again.";

export const PLAN_RESET_OUTCOME_MESSAGE: Record<PlanResetOutcome, string> = {
  reset: "Usage was reset.",
  nothingToReset: "There was no active usage to reset.",
  noCredit: "No banked resets are left.",
  alreadyRedeemed: "That reset was already used.",
};

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(Math.max(value, 0), 1);
}

/** Frozen Window.remainingFraction: 1 - consumed percent, clamped to 0…1. */
export function remainingFraction(window: Pick<PlanLimitWindow, "percent">): number {
  if (!Number.isFinite(window.percent)) return 0;
  return clamp01(1 - window.percent / 100);
}

export function compactRemainingPercentText(fraction: number): string {
  const clamped = clamp01(fraction);
  if (clamped > 0 && clamped < 0.01) return "<1%";
  return `${Math.round(clamped * 100)}%`;
}

export function remainingPercentText(window: Pick<PlanLimitWindow, "percent">): string {
  return compactRemainingPercentText(remainingFraction(window));
}

export function windowIsIdle(window: PlanLimitWindow): boolean {
  return (
    window.kind === "quota" &&
    !window.id.includes("extra") &&
    window.resetsAt == null &&
    Number.isFinite(window.percent) &&
    window.percent <= 0
  );
}

/** Frozen PlanLimitsReader.windowTitle. */
export function planWindowTitle(minutes: number | null | undefined): string {
  if (!minutes || minutes <= 0) return "Usage limit";
  if (minutes === 300) return "5-hour limit";
  if (minutes === 1_440) return "Daily";
  if (minutes === 10_080) return "Weekly";
  if (minutes >= 40_320 && minutes <= 44_640) return "Monthly";
  return minutes % 1_440 === 0
    ? `${Math.floor(minutes / 1_440)}-day limit`
    : `${Math.max(1, Math.floor(minutes / 60))}-hour limit`;
}

export function planName(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const text = raw.trim();
  if (!text) return undefined;
  return text.slice(0, 1).toUpperCase() + text.slice(1);
}

/** Frozen PlanLimitsReader.codexPlanName — OpenAI's retail plan wording. */
export function codexPlanName(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const key = raw.trim().toLowerCase();
  if (!key) return undefined;
  switch (key) {
    case "pro": return "Pro 20x";
    case "prolite":
    case "pro lite": return "Pro 5x";
    case "ent26":
    case "hc": return "Enterprise";
    case "self_serve_business_prolite": return "Business Premium";
    case "self_serve_business_usage_based": return "Business";
    case "enterprise_cbp_automation": return "Enterprise (Automation)";
    case "enterprise_cbp_usage_based": return "Enterprise";
    case "education": return "Edu";
    case "edu_plus": return "Edu Plus";
    case "edu_pro": return "Edu Pro";
    default: return planName(raw);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numberValue(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Epoch seconds or milliseconds (anything above 1e10 is milliseconds), or an ISO date. */
export function parseResetDate(value: unknown): number | undefined {
  const numeric = numberValue(value);
  if (numeric !== undefined) {
    if (numeric <= 0) return undefined;
    return numeric > 10_000_000_000 ? numeric : numeric * 1000;
  }
  const text = stringValue(value);
  if (!text) return undefined;
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Frozen parseResetCredits: only available/unknown credits are spendable. */
export function parsePlanResetCredits(raw: unknown): PlanResetCredits | undefined {
  if (!isObject(raw)) return undefined;
  const count = numberValue(raw.availableCount) ?? numberValue(raw.available_count);
  if (count === undefined) return undefined;
  const credits = (Array.isArray(raw.credits) ? raw.credits : []).flatMap((credit): PlanResetCredit[] => {
    if (!isObject(credit)) return [];
    const id = stringValue(credit.id);
    if (!id) return [];
    const status = stringValue(credit.status);
    if (status != null && status !== "available" && status !== "unknown") return [];
    return [{
      id,
      title: stringValue(credit.title),
      detail: stringValue(credit.description),
      expiresAt: parseResetDate(credit.expiresAt ?? credit.expires_at),
    }];
  });
  return { availableCount: Math.max(0, Math.floor(count)), credits };
}

/** Frozen PlanLimitsReader.failure wording and authentication classification. */
export function planLimitsFailure(message: string, kind?: PlanProblemKind): PlanLimits {
  const text = message.toLowerCase();
  const authentication = [
    "not logged in",
    "not signed in",
    "authentication required",
    "unauthorized",
    "token expired",
    "token has expired",
    "login has expired",
    "token_expired",
    "invalid access token",
  ].some((needle) => text.includes(needle));
  return {
    windows: [],
    problem: message,
    problemKind: kind ?? (authentication ? "authentication" : "unavailable"),
  };
}

/** Frozen classified(_:): empty successful reads are a no-windows problem. */
export function classifyPlanLimits(limits: PlanLimits | null | undefined): PlanLimits {
  if (!limits) {
    return planLimitsFailure(
      "The provider did not return usage data. The usage request may have failed or may be unsupported.",
    );
  }
  const out: PlanLimits = { ...limits, windows: [...limits.windows] };
  if (out.problem && out.problemKind == null) {
    out.problemKind = out.problem === "Codex reported no usage windows for this account."
      ? "noWindows"
      : planLimitsFailure(out.problem).problemKind;
  } else if (!out.problem && out.windows.length === 0) {
    out.problem = "The provider reported no usage windows for this account.";
    out.problemKind = "noWindows";
  }
  return out;
}

/** Frozen CodexSession.isAuthenticationProblem over flattened error text. */
export function isCodexAuthenticationProblem(text: string | null | undefined): boolean {
  if (!text) return false;
  const flattened = text.replace(/\s+/g, " ").trim().slice(0, 300);
  if (flattened === CODEX_EXPIRED_LOGIN_PROBLEM) return true;
  const lowered = flattened.toLowerCase();
  return (
    lowered.includes("token_expired") ||
    lowered.includes("401") ||
    lowered.includes("unauthenticated") ||
    lowered.includes("not logged in") ||
    lowered.includes("not authenticated") ||
    lowered.includes("authentication required")
  );
}

/** Frozen CodexSession.plainProblem. */
export function codexPlainProblem(message: string): string {
  if (isCodexAuthenticationProblem(message)) {
    return CODEX_EXPIRED_LOGIN_PROBLEM;
  }
  const text = message.replace(/\s+/g, " ").trim().slice(0, 300);
  return text || "Codex could not be asked for its usage.";
}

/**
 * Translate the app-server `account/rateLimits/read` result. The input is the
 * response object itself, whose `rateLimitsByLimitId` snapshots are preferred
 * over the legacy single `rateLimits` snapshot.
 */
export function parseCodexRateLimits(result: unknown): PlanLimits {
  const root = isObject(result) ? result : {};
  const resetCredits = parsePlanResetCredits(
    root.rateLimitResetCredits ?? root.rate_limit_reset_credits,
  );
  let snapshots: Record<string, unknown>[] = [];
  if (isObject(root.rateLimitsByLimitId) && Object.keys(root.rateLimitsByLimitId).length > 0) {
    snapshots = Object.keys(root.rateLimitsByLimitId)
      .sort()
      .map((key) => (root.rateLimitsByLimitId as Record<string, unknown>)[key])
      .filter(isObject);
  } else if (root.rateLimits != null && isObject(root.rateLimits)) {
    snapshots = [root.rateLimits];
  }

  let plan: string | undefined;
  const windows: PlanLimitWindow[] = [];
  for (const snapshot of snapshots) {
    plan ??= stringValue(snapshot.planType);
    const name = snapshots.length > 1 ? stringValue(snapshot.limitName) : undefined;
    for (const key of ["primary", "secondary"] as const) {
      const rawWindow = snapshot[key];
      if (!isObject(rawWindow)) continue;
      const percent = numberValue(rawWindow.usedPercent);
      if (percent === undefined) continue;
      let title = planWindowTitle(numberValue(rawWindow.windowDurationMins));
      if (name) title += ` · ${name}`;
      windows.push({
        id: `${stringValue(snapshot.limitId) ?? "codex"}-${key}`,
        title,
        percent,
        resetsAt: parseResetDate(rawWindow.resetsAt),
        kind: "quota",
      });
    }
  }

  const base: PlanLimits = {
    planName: codexPlanName(plan),
    windows,
    ...(resetCredits ? { resetCredits } : {}),
  };
  if (windows.length === 0) {
    return {
      ...base,
      problem: "Codex reported no usage windows for this account.",
      problemKind: "noWindows",
    };
  }
  return base;
}

/** Frozen PlanLimitsReader.parseClaudeUsage. `limits` rows win over the
 *  legacy top-level five-hour/seven-day objects; enabled extra usage is
 *  appended after both. Fractional seconds are dropped because upstream
 *  Claude writes microsecond timestamps unsupported by strict ISO parsers. */
export function parseClaudeUsage(rootInput: unknown, planNameInput?: string | undefined): PlanLimits | null {
  if (!isObject(rootInput)) return null;
  const parseClaudeDate = (value: unknown): number | undefined => {
    const text = stringValue(value);
    if (!text) return undefined;
    const parsed = Date.parse(text.replace(/\.\d+/, ""));
    return Number.isFinite(parsed) ? parsed : undefined;
  };
  const windows: PlanLimitWindow[] = [];
  const rows = Array.isArray(rootInput.limits) ? rootInput.limits : [];
  rows.forEach((row, index) => {
    if (!isObject(row)) return;
    const percent = numberValue(row.percent);
    if (percent === undefined) return;
    const kind = stringValue(row.kind) ?? "";
    const group = planName(stringValue(row.group)) ?? "Usage";
    const scope = isObject(row.scope) && isObject(row.scope.model)
      ? stringValue(row.scope.model.display_name)
      : undefined;
    const title = kind === "session"
      ? "5-hour limit"
      : kind === "weekly_all"
        ? "Weekly · all models"
        : scope ? `${group} · ${scope}` : group;
    windows.push({
      id: `${kind}-${index}`,
      title,
      percent,
      resetsAt: parseClaudeDate(row.resets_at),
      kind: "quota",
    });
  });
  if (windows.length === 0) {
    for (const [key, title] of [["five_hour", "5-hour limit"], ["seven_day", "Weekly · all models"]] as const) {
      const row = rootInput[key];
      if (!isObject(row)) continue;
      const percent = numberValue(row.utilization);
      if (percent === undefined) continue;
      windows.push({ id: key, title, percent, resetsAt: parseClaudeDate(row.resets_at), kind: "quota" });
    }
  }
  const extra = rootInput.extra_usage;
  if (isObject(extra) && extra.is_enabled === true) {
    const percent = numberValue(extra.utilization);
    if (percent !== undefined) windows.push({ id: "extra-usage", title: "Extra usage", percent, kind: "quota" });
  }
  if (windows.length === 0) return null;
  return { ...(planNameInput ? { planName: planNameInput } : {}), windows };
}

/** Frozen ClaudeLogin.planName: title-case the subscription and append the
 *  first `<n>x` multiplier found in the rate-limit tier. */
export function claudePlanName(subscriptionType?: string | undefined, rateLimitTier?: string | undefined): string | undefined {
  let name = planName(subscriptionType);
  if (!name) return undefined;
  const multiplier = rateLimitTier?.match(/\d+x/)?.[0];
  if (multiplier) name += ` (${multiplier})`;
  return name;
}
