// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-25.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-100 Pi usage snapshot parser tests. Payloads are synthetic and contain
// no real credential, account or provider data.

import { describe, expect, it } from "vitest";
import { parsePiUsageSnapshot, piUsageHasDisplayableData, piUsageRemainingPercentText } from "../src/shared/piUsage";

function payload(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    v: 1,
    provider: "openai-codex",
    providerName: "OpenAI Codex",
    source: "oauth",
    planName: "Pro",
    windows: [
      { id: "5h", title: "5-hour limit", usedPercent: 42, resetsAtMs: 1_800_000_000_000, detailKind: "credits", detailRemaining: "12.50", detailTotal: "20.00" },
      { id: "week", title: "Weekly", usedPercent: 105 },
    ],
    credits: { total: 12.5, currency: "USD", toppedUp: 10, granted: 2.5, isUsable: true },
    fetchedAtMs: 1_799_999_000_000,
    refreshable: true,
    ...extra,
  });
}

describe("parsePiUsageSnapshot", () => {
  it("parses the versioned helper payload with clamped windows, credits and detail fields", () => {
    const snap = parsePiUsageSnapshot(payload());
    expect(snap?.providerID).toBe("openai-codex");
    expect(snap?.providerName).toBe("OpenAI Codex");
    expect(snap?.windows).toHaveLength(2);
    expect(snap?.windows[0]).toMatchObject({
      id: "5h",
      percent: 42,
      resetsAt: 1_800_000_000_000,
      detailKind: "credits",
      detailRemaining: "12.50",
      detailTotal: "20.00",
    });
    expect(snap?.windows[1]?.percent).toBe(100);
    expect(snap?.creditsInfo).toMatchObject({ total: 12.5, currency: "USD", toppedUp: 10, granted: 2.5, isUsable: true });
    expect(snap?.refreshable).toBe(true);
    expect(piUsageHasDisplayableData(snap)).toBe(true);
  });

  it("rejects wrong versions, missing providers, malformed JSON and oversized payloads", () => {
    expect(parsePiUsageSnapshot(undefined)).toBeUndefined();
    expect(parsePiUsageSnapshot("not json")).toBeUndefined();
    expect(parsePiUsageSnapshot(JSON.stringify({ v: 2, provider: "openai-codex" }))).toBeUndefined();
    expect(parsePiUsageSnapshot(JSON.stringify({ v: 1 }))).toBeUndefined();
    expect(parsePiUsageSnapshot(payload({ padding: "x".repeat(40_000) }))).toBeUndefined();
  });

  it("bounds windows and masks token-like detail text", () => {
    const snap = parsePiUsageSnapshot(payload({
      windows: [{ id: "w", title: "Window", usedPercent: 1, detail: "failed with sk-abcd12345 SecretKey" }],
      problem: "Bearer abcdef1234567890 rejected",
    }));
    expect(snap?.windows[0]?.detail).not.toContain("sk-abcd12345SecretKey");
    expect(snap?.problem).not.toContain("abcdef1234567890");
  });

  it("formats remaining headroom like the frozen popover", () => {
    expect(piUsageRemainingPercentText(42)).toBe("58%");
    expect(piUsageRemainingPercentText(100)).toBe("0%");
    expect(piUsageRemainingPercentText(99.5)).toBe("<1%");
  });
});
