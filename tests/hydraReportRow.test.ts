// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-14.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F22/P0-32: generic sub-agent note pills keep frozen timeline semantics
// while their chrome uses public product wording.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  HydraReportRow,
  parseHydraReview,
  publicNoteDetails,
  publicNoteTitle,
} from "../src/renderer/components/HydraReportRow";
import { translate } from "../src/renderer/i18n";
import { LanguageContext } from "../src/renderer/locale";

const identity = (k: string, ...values: string[]): string =>
  values.reduce((s, v) => s.replace("%@", v), k);
const zh = (k: string, ...values: string[]): string =>
  translate("zh-Hans", k, values.length ? values : undefined);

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

  it("localizes catalogued refusal titles and hides the lead-only instruction", () => {
    const first = "[Hydra] A sub-agent did not go out";
    expect(publicNoteTitle(first, zh)).toBe("子代理未派出");
    const detail = publicNoteDetails(
      first,
      "The sub-agent you just asked for did not go out — sub-agents are off. Do that part yourself and answer the user.",
      zh,
    );
    expect(detail).toBe("它的委派被拒绝，且此前已告知过它。");
    expect(detail).not.toContain("Do that part yourself");
    expect(detail).not.toContain("sub-agents are off");
  });

  it("localizes the every-role-skipped note without exposing Chimera wording", () => {
    const first = "[Hydra] No sub-agents went out";
    expect(publicNoteTitle(first, zh)).toBe("未派出子代理");
    const detail = publicNoteDetails(
      first,
      "The user skipped every sub-agent role in that group. Do the work yourself or ask again.",
      zh,
    );
    expect(detail).toBe("已跳过全部子代理角色。");
    expect(detail).not.toContain("Chimera");
    expect(detail).not.toContain("Do the work yourself");
  });

  it("renders the catalogued zh-Hans refusal title without the lead-only instruction", () => {
    const html = renderToStaticMarkup(
      createElement(
        LanguageContext.Provider,
        { value: "zh-Hans" },
        createElement(HydraReportRow, {
          heads: [],
          content:
            "[Hydra] A sub-agent did not go out\nThe sub-agent you just asked for did not go out — sub-agents are off. Do that part yourself and answer the user.",
        }),
      ),
    );
    expect(html).toContain("子代理未派出");
    expect(html).not.toContain("A sub-agent did not go out");
    expect(html).not.toContain("Do that part yourself");
    expect(html).not.toContain("Hydra]");
  });
});
