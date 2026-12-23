// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Antigravity helpers translated from Tivano for macOS v3.4.0
// (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Services/Providers/AntigravitySession.swift
//   Tivano/Services/Providers/ACPSession+Antigravity.swift

import type { CodexModelOption } from "../shared/types";
import { orderedAcpEfforts } from "./acpModelFamilies";

export const ANTIGRAVITY_SEED: CodexModelOption[] = [
  { id: "gemini-4-carbon", name: "Gemini 4 Carbon", efforts: ["low", "medium", "high"], defaultEffort: "high", isDefault: false },
  { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high", isDefault: false },
  { id: "gemini-4-argon", name: "Gemini 4 Argon", efforts: ["low", "medium", "high"], defaultEffort: "medium", isDefault: false },
  { id: "gemini-3.8-flash", name: "Gemini 3.8 Flash", efforts: ["low", "medium", "high"], defaultEffort: "high", isDefault: true },
  { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6 (Thinking)", efforts: [], isDefault: false },
  { id: "claude-opus-4-6-thinking", name: "Claude Opus 4.6 (Thinking)", efforts: [], isDefault: false },
  { id: "gpt-oss-120b", name: "GPT-OSS 120B", efforts: ["medium"], defaultEffort: "medium", isDefault: false },
];

const suffixOrder = ["medium", "xhigh", "high", "low", "max"];
export function parseAntigravityModelRow(slug: string, name: string): { baseSlug: string; baseName: string; effort?: string } {
  for (const effort of suffixOrder) {
    if (!slug.endsWith(`-${effort}`)) continue;
    const baseSlug = slug.slice(0, -(effort.length + 1));
    let baseName = name;
    const suffix = ` (${effort})`;
    if (baseName.toLowerCase().endsWith(suffix)) baseName = baseName.slice(0, -suffix.length);
    return { baseSlug, baseName, effort };
  }
  return { baseSlug: slug, baseName: name };
}

export function collapseAntigravityModels(list: readonly CodexModelOption[]): CodexModelOption[] {
  const order: string[] = [];
  const grouped = new Map<string, { name: string; detail?: string; efforts: string[]; isDefault: boolean; variants: NonNullable<CodexModelOption["variants"]> }>();
  for (const row of list) {
    const parsed = parseAntigravityModelRow(row.id, row.name);
    let item = grouped.get(parsed.baseSlug);
    if (!item) {
      item = { name: parsed.baseName, ...(row.detail ? { detail: row.detail } : {}), efforts: [], isDefault: false, variants: [] };
      grouped.set(parsed.baseSlug, item);
      order.push(parsed.baseSlug);
    }
    if (parsed.effort && !item.efforts.includes(parsed.effort)) item.efforts.push(parsed.effort);
    if (row.isDefault) item.isDefault = true;
    item.variants.push({ id: row.id, ...(parsed.effort ? { effort: parsed.effort } : {}), isFast: false });
  }
  return order.map((id) => {
    const item = grouped.get(id)!;
    const efforts = orderedAcpEfforts(item.efforts);
    return { id, name: item.name, ...(item.detail ? { detail: item.detail } : {}), efforts, ...(efforts.length ? { defaultEffort: efforts.includes("high") ? "high" : efforts[efforts.length - 1]! } : {}), isDefault: item.isDefault, variants: item.variants };
  });
}

const suffixed: Record<string, readonly string[]> = {
  "gemini-4-carbon": ["low", "medium", "high"], "gemini-4-argon": ["low", "medium", "high"],
  "gemini-4-hydrogen": ["low", "medium", "high", "xhigh"], "gemini-3.8-flash": ["low", "medium", "high"], "gpt-oss-120b": ["medium"],
};
function resolved(base: string, effort?: string): { model: string; effort?: string } {
  return effort && suffixed[base]?.includes(effort) ? { model: `${base}-${effort}` } : { model: base, ...(effort ? { effort } : {}) };
}

export function normalizeAntigravityModel(model: string | undefined, effort: string | undefined, catalog: readonly CodexModelOption[]): { model?: string; effort?: string } {
  if (!model) return {};
  const parsed = parseAntigravityModelRow(model, "");
  const base = parsed.baseSlug;
  if (base.includes("claude")) return { model: base };
  let requested = effort || parsed.effort;
  const row = catalog.find((entry) => entry.id === base);
  if (!row) {
    if (!requested) {
      if (base === "gpt-oss-120b") requested = "medium";
      else if (base === "gemini-3.1-pro") requested = "high";
    }
    if (base === "gemini-3.1-pro" && requested === "medium") requested = "high";
    else if (base === "gpt-oss-120b") requested = "medium";
    return resolved(base, requested);
  }
  if (!row.efforts.length) return { model: base };
  const declared = row.efforts.map((value) => value.toLowerCase());
  const effective = requested && declared.includes(requested.toLowerCase()) ? requested : row.defaultEffort;
  return resolved(base, effective);
}

export function parseAntigravityRetryDetails(line: string): { attempt: number; reason: string; labelKey: string } | null {
  const match = /run\.go:\d+\] Run: attempt (\d+) failed \((?:request failed: )?(.+)\), retrying in ([0-9.]+)(ms|s|m)/.exec(line);
  if (!match) return null;
  const reason = match[2]!;
  const lowered = reason.toLowerCase();
  const labelKey = lowered.includes("stream idle timeout") ? "no response for 5 minutes"
    : lowered.endsWith(": eof") || lowered.includes("unexpected eof") ? "connection dropped"
    : lowered.includes("no such host") || lowered.includes("i/o timeout") ? "network/DNS error"
    : lowered.includes("429") || lowered.includes("resource_exhausted") ? "rate limited"
    : lowered.includes("503") || lowered.includes("capacity") ? "server busy" : "request failed";
  return { attempt: Number.parseInt(match[1]!, 10), reason, labelKey };
}
export function antigravityRetryNotice(attempt: number, labelKey: string): string {
  return `Antigravity: the model request failed (${labelKey}); agy is retrying, attempt ${attempt + 1}.`;
}
export function antigravityLoginHint(text: string): string | null {
  const l = text.toLowerCase();
  return l.includes("authentication required") || l.includes("authentication failed") || l.includes("failed to authenticate") || l.includes("not signed in") || l.includes("not logged in") || l.includes("unauthenticated") || (l.includes("login") && (l.includes("agy") || l.includes("required") || l.includes("failed")))
    ? "Antigravity is not signed in. Run `agy` once in Terminal to sign in." : null;
}
export function isUnsupportedOldAgy(text: string): boolean {
  const l = text.toLowerCase();
  if (l.includes("unknown command") || l.includes("unknown subcommand") || l.includes("unrecognized command")) return l.includes("acp") || l.includes("agy") || l.includes("usage");
  if (l.includes("invalid command") && l.includes("acp")) return true;
  return l.includes("usage:") && (l.includes("agy") || l.includes("available commands") || l.includes("--input-format"));
}
export function antigravityAuthFromModelsOutput(text: string, succeeded: boolean): "signedIn" | "signedOut" | "unknown" {
  if (succeeded && text.split(/\r?\n/).some((line) => /^[a-z0-9][a-z0-9.-]*(?:\t|\s{2,})/i.test(line.trim()))) return "signedIn";
  const l = text.toLowerCase();
  return l.includes("authentication required") || l.includes("not signed in") || l.includes("unauthenticated") || l.includes("sign in") || l.includes("login") ? "signedOut" : "unknown";
}
