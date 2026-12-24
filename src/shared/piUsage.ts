// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-25.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Pi usage snapshot parsing translated from Tivano for macOS v3.5.1
// (3a5aed4f306ca57c5dbfa5cc364acc53d78a9e7b):
//   Tivano/Services/Providers/PiUsageExtension.swift
//   Tivano/Services/Providers/ProviderSession.swift

export interface PiUsageWindow {
  id: string;
  title: string;
  /** Consumed percentage, clamped to 0...100 like upstream. */
  percent: number;
  resetsAt?: number;
  detail?: string;
  detailKind?: "credits" | "calls";
  detailRemaining?: string;
  detailTotal?: string;
}

export interface PiUsageCredits {
  total: number;
  currency: string;
  toppedUp?: number;
  granted?: number;
  monthly?: number;
  isUsable: boolean;
}

export interface PiUsageSnapshot {
  providerID: string;
  providerName?: string;
  source?: string;
  planName?: string;
  windows: PiUsageWindow[];
  problem?: string;
  problemKind?: "authentication" | "unavailable" | "noWindows";
  creditsInfo?: PiUsageCredits;
  fetchedAt?: number;
  refreshable: boolean;
}

export const PI_USAGE_STATUS_KEY = "tivano-usage.v1";
const MAX_PAYLOAD_BYTES = 32_768;
const MAX_WINDOW_COUNT = 12;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function sanitizeText(raw: unknown, maxLength: number, maskSecrets = false): string | undefined {
  if (typeof raw !== "string") return undefined;
  let cleaned = "";
  let previousWasSpace = true;
  for (const ch of raw) {
    if (/\s/u.test(ch)) {
      if (!previousWasSpace) {
        cleaned += " ";
        previousWasSpace = true;
      }
    } else {
      cleaned += ch;
      previousWasSpace = false;
    }
  }
  cleaned = cleaned.trimEnd();
  if (!cleaned) return undefined;
  if (maskSecrets) {
    cleaned = cleaned
      .replace(/(sk-[A-Za-z0-9_-]{8})[A-Za-z0-9_-]+/g, "$1…")
      .replace(/(Bearer\s+)([A-Za-z0-9._~+/=-]{8})[A-Za-z0-9._~+/=-]+/gi, "$1$2…");
  }
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength).trimEnd() : cleaned;
}

function epochMilliseconds(value: unknown): number | undefined {
  const ms = finite(value);
  return ms !== undefined && ms > 0 ? Math.floor(ms) : undefined;
}

function parseCredits(value: unknown): PiUsageCredits | undefined {
  const root = record(value);
  if (!root) return undefined;
  const total = finite(root.total);
  const currency = sanitizeText(root.currency, 16);
  if (total === undefined || currency === undefined) return undefined;
  const toppedUp = finite(root.toppedUp);
  const granted = finite(root.granted);
  const monthly = finite(root.monthly);
  return {
    total,
    currency,
    ...(toppedUp !== undefined ? { toppedUp } : {}),
    ...(granted !== undefined ? { granted } : {}),
    ...(monthly !== undefined ? { monthly } : {}),
    isUsable: root.isUsable !== false,
  };
}

/** Frozen PiUsageSnapshot.parse: accepts only the versioned helper payload,
 *  clamps each window and bounds counts/text so renderer state can never be
 *  poisoned by an extension-controlled status message. */
export function parsePiUsageSnapshot(rawText: string | null | undefined): PiUsageSnapshot | undefined {
  if (!rawText || rawText.length > MAX_PAYLOAD_BYTES) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return undefined;
  }
  const root = record(parsed);
  if (!root || root.v !== 1) return undefined;
  const providerID = sanitizeText(root.provider, 120);
  if (!providerID) return undefined;
  const windows: PiUsageWindow[] = [];
  if (Array.isArray(root.windows)) {
    for (const value of root.windows) {
      if (windows.length >= MAX_WINDOW_COUNT) break;
      const entry = record(value);
      if (!entry) continue;
      const id = sanitizeText(entry.id, 80);
      const title = sanitizeText(entry.title, 120);
      const usedPercent = finite(entry.usedPercent);
      if (!id || !title || usedPercent === undefined) continue;
      let detail: string | undefined;
      const rawDetailKind = typeof entry.detailKind === "string" ? entry.detailKind : "";
      const detailKind = rawDetailKind === "credits" || rawDetailKind === "calls" ? rawDetailKind : undefined;
      const remaining = sanitizeText(entry.detailRemaining, 40);
      const total = sanitizeText(entry.detailTotal, 40);
      if (detailKind && remaining && total) detail = detailKind === "credits" ? `${remaining} of ${total} credits remaining` : `${remaining} of ${total} calls remaining`;
      else detail = sanitizeText(entry.detail, 160, true);
      const resetsAt = epochMilliseconds(entry.resetsAtMs);
      windows.push({
        id,
        title,
        percent: Math.min(Math.max(usedPercent, 0), 100),
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        ...(detail ? { detail } : {}),
        ...(detailKind && remaining && total ? { detailKind, detailRemaining: remaining, detailTotal: total } : {}),
      });
    }
  }
  const problem = sanitizeText(root.problem, 240, true);
  const problemKindRaw = root.problemKind;
  const problemKind = problemKindRaw === "authentication" || problemKindRaw === "unavailable" || problemKindRaw === "noWindows"
    ? problemKindRaw
    : undefined;
  const creditsInfo = parseCredits(root.credits);
  const fetchedAt = epochMilliseconds(root.fetchedAtMs);
  const providerName = sanitizeText(root.providerName, 120);
  const source = sanitizeText(root.source, 40);
  const planName = sanitizeText(root.planName, 120);
  return {
    providerID,
    ...(providerName ? { providerName } : {}),
    ...(source ? { source } : {}),
    ...(planName ? { planName } : {}),
    windows,
    ...(problem ? { problem } : {}),
    ...(problem && problemKind ? { problemKind } : {}),
    ...(creditsInfo ? { creditsInfo } : {}),
    ...(fetchedAt !== undefined ? { fetchedAt } : {}),
    refreshable: root.refreshable === true,
  };
}

export function piUsageHasDisplayableData(snapshot: PiUsageSnapshot | undefined | null): boolean {
  return !!snapshot && (snapshot.windows.length > 0 || !!snapshot.problem || !!snapshot.creditsInfo);
}

export function piUsageRemainingFraction(percent: number): number {
  if (!Number.isFinite(percent)) return 0;
  return Math.min(Math.max(1 - percent / 100, 0), 1);
}

export function piUsageRemainingPercentText(percent: number): string {
  const fraction = piUsageRemainingFraction(percent);
  if (fraction > 0 && fraction < 0.01) return "<1%";
  return `${Math.round(fraction * 100)}%`;
}

export function piUsageMoney(total: number, currency: string): string {
  const upper = currency.trim().toUpperCase() || "USD";
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency: upper, maximumFractionDigits: total < 10 ? 2 : 0 }).format(total);
  } catch {
    return `${upper} ${total.toFixed(2)}`;
  }
}

export function piCreditsBreakdown(credits: PiUsageCredits): string | undefined {
  const parts: string[] = [];
  if (credits.toppedUp !== undefined) parts.push(`${piUsageMoney(credits.toppedUp, credits.currency)} topped up`);
  if (credits.granted !== undefined) parts.push(`${piUsageMoney(credits.granted, credits.currency)} granted`);
  if (credits.monthly !== undefined) parts.push(`${piUsageMoney(credits.monthly, credits.currency)} monthly`);
  return parts.length ? parts.join(" · ") : undefined;
}
