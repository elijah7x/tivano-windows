// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Synthetic tests for the v3.4.0 PlanLimits/CodexSession parsing helpers.

import { describe, expect, it } from "vitest";
import {
  codexPlainProblem,
  compactRemainingPercentText,
  isCodexAuthenticationProblem,
  parseCodexRateLimits,
  parsePlanResetCredits,
  planLimitsFailure,
  remainingFraction,
} from "../src/shared/planLimits";

describe("plan limit parsing", () => {
  it("translates Codex rate-limit snapshots, plan names, reset dates and banked credits", () => {
    const parsed = parseCodexRateLimits({
      rateLimitResetCredits: {
        availableCount: 2,
        credits: [
          { id: "credit-1", title: "Reset 1", description: "synthetic", expiresAt: 1_800_000_000, status: "available" },
          { id: "spent", status: "redeemed" },
        ],
      },
      rateLimitsByLimitId: {
        codex: {
          limitId: "codex",
          planType: "pro",
          primary: { usedPercent: 42, windowDurationMins: 300, resetsAt: 1_800_000_000 },
          secondary: { usedPercent: "7", windowDurationMins: 10_080, resetsAt: "2027-01-02T03:04:05.000Z" },
        },
      },
    });

    expect(parsed.problem).toBeUndefined();
    expect(parsed.planName).toBe("Pro 20x");
    expect(parsed.windows).toHaveLength(2);
    expect(parsed.windows[0]).toMatchObject({
      id: "codex-primary",
      title: "5-hour limit",
      percent: 42,
      resetsAt: 1_800_000_000_000,
      kind: "quota",
    });
    expect(parsed.windows[1]?.title).toBe("Weekly");
    expect(parsed.resetCredits).toEqual({
      availableCount: 2,
      credits: [{
        id: "credit-1",
        title: "Reset 1",
        detail: "synthetic",
        expiresAt: 1_800_000_000_000,
      }],
    });
  });

  it("orders multiple limit snapshots deterministically and appends their limit names", () => {
    const parsed = parseCodexRateLimits({
      rateLimitsByLimitId: {
        zeta: {
          limitId: "zeta",
          limitName: "Extra",
          planType: "business",
          primary: { usedPercent: 1, windowDurationMins: 300 },
        },
        alpha: {
          limitId: "alpha",
          limitName: "Base",
          planType: "business",
          primary: { usedPercent: 2, windowDurationMins: 300 },
        },
      },
    });
    expect(parsed.windows.map((window) => window.id)).toEqual(["alpha-primary", "zeta-primary"]);
    expect(parsed.windows[0]?.title).toBe("5-hour limit · Base");
  });

  it("marks empty successful reads as no-windows instead of fabricating usage", () => {
    expect(parseCodexRateLimits({})).toMatchObject({
      problem: "Codex reported no usage windows for this account.",
      problemKind: "noWindows",
      windows: [],
    });
  });

  it("filters banked credits that are not available or unknown", () => {
    expect(parsePlanResetCredits({
      available_count: "3",
      credits: [
        { id: "available", status: "available" },
        { id: "unknown", status: "unknown" },
        { id: "spent", status: "redeemed" },
        { title: "missing id", status: "available" },
      ],
    })).toEqual({
      availableCount: 3,
      credits: [
        { id: "available", title: undefined, detail: undefined, expiresAt: undefined },
        { id: "unknown", title: undefined, detail: undefined, expiresAt: undefined },
      ],
    });
  });

  it("maps expired-login failures to the plain user-facing authentication problem", () => {
    const plain = "Codex's stored login has expired. Run `codex login` in a terminal, then check again.";
    expect(isCodexAuthenticationProblem("401 token_expired")).toBe(true);
    expect(isCodexAuthenticationProblem(plain)).toBe(true);
    expect(codexPlainProblem("401 token_expired")).toBe(plain);
    expect(planLimitsFailure("token expired", "authentication").problemKind).toBe("authentication");
  });

  it("keeps remaining-percent display clamped and honest at the boundary", () => {
    expect(remainingFraction({ percent: 42 })).toBeCloseTo(0.58);
    expect(remainingFraction({ percent: 120 })).toBe(0);
    expect(compactRemainingPercentText(0.004)).toBe("<1%");
    expect(compactRemainingPercentText(0.42)).toBe("42%");
  });
});
