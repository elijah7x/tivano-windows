// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-14.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F22/P0-32: generic sub-agent note pills keep frozen timeline semantics
// while their chrome uses public product wording.

import { describe, expect, it } from "vitest";
import {
  parseHydraReview,
  publicNoteTitle,
} from "../src/renderer/components/HydraReportRow";

const identity = (k: string, ...values: string[]): string =>
  values.reduce((s, v) => s.replace("%@", v), k);

describe("HydraReportRow generic notes", () => {
  it("parses the frozen review header without exposing its protocol prefix", () => {
    const parsed = parseHydraReview(
      "[Hydra] Review: an independent review by Offline reviewer of this job's changes.\n\nFinding 1: fix the input\nFinding 2: keep the test",
    );
    expect(parsed).toEqual({
      reviewer: "Offline reviewer",
      findings: "Finding 1: fix the input\nFinding 2: keep the test",
    });
  });

  it("drops the lead-only instruction tail from review findings", () => {
    const parsed = parseHydraReview(
      "[Hydra] Review: an independent review by Reviewer of this job's changes.\n\nFinding 1: one\n\n---\nFor the lead: answer these",
    );
    expect(parsed?.findings).toBe("Finding 1: one");
  });

  it("uses the first line as the public pill title without internal protocol wording", () => {
    expect(publicNoteTitle("[Hydra] No sub-agents went out.", identity)).toBe(
      "No sub-agents went out",
    );
    expect(
      publicNoteTitle("Hydra did not send the head you just asked for.", identity),
    ).toBe("Sub-agents did not send the sub-agent you just asked for");
  });
});
