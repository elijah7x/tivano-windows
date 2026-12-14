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
    ).toBe("A sub-agent did not go out");
    expect(
      publicNoteTitle("Hydra did not send the head you just asked for.", zh),
    ).toBe("子代理未派出");
  });

  it("localizes catalogued refusal titles and hides the lead-only instruction", () => {
    const first = "[Hydra] A sub-agent did not go out";
    expect(publicNoteTitle(first, zh)).toBe("子代理未派出");
    const detail = publicNoteDetails(
      first,
      "The sub-agent you just asked for did not go out — sub-agents are off. Do that part yourself and answer the user.",
      zh,
    );
    expect(detail).toBe("子代理已关闭。");
    expect(detail).not.toContain("Do that part yourself");
    expect(detail).not.toContain("sub-agents are off");
  });

  it("keeps the real refusal cause public without protocol instructions", () => {
    const first = "[Hydra] A sub-agent did not go out";
    const cases = [
      [
        'The sub-agent you just asked for did not go out — its entry has no "files" array — resend it in the internal delegation format. Do that part yourself and answer the user.',
        "该条目未列出此子代理可更改的文件。",
      ],
      [
        "The sub-agent you just asked for did not go out — more than one task claims the same path.\n- src/a.ts: Hank, Walter\nResend one whole block in the internal delegation format. Do that part yourself and answer the user.",
        "多个任务认领了同一个文件。",
      ],
      [
        "The sub-agent you just asked for did not go out — Walter was not sent back: it is still at work. Do that part yourself and answer the user.",
        "该子代理仍在工作。",
      ],
    ] as const;
    for (const [body, expected] of cases) {
      const detail = publicNoteDetails(first, body, zh);
      expect(detail).toBe(expected);
      expect(detail).not.toContain("hydra");
      expect(detail).not.toContain("Do that part yourself");
    }
  });

  it("uses accurate neutral copy only for an unknown refusal cause", () => {
    const detail = publicNoteDetails(
      "[Hydra] A sub-agent did not go out",
      "The sub-agent you just asked for did not go out — a future refusal kind. Do that part yourself and answer the user.",
      zh,
    );
    expect(detail).toBe("对话将在没有该子代理的情况下继续。");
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

  it("uses one neutral mark for a note with no sub-agent roster", () => {
    const html = renderToStaticMarkup(
      createElement(
        LanguageContext.Provider,
        { value: "en" },
        createElement(HydraReportRow, {
          heads: [],
          content: "[Hydra] No sub-agents went out\nEvery sub-agent role was skipped.",
        }),
      ),
    );
    expect((html.match(/hydra-dot/g) ?? []).length).toBe(1);
    expect(html).toContain("hr-note-mark");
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
