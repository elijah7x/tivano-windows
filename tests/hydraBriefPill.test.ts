// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-14.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app

import { describe, expect, it } from "vitest";
import { publicHydraBriefText } from "../src/renderer/components/HydraBriefPill";
import { delegatedHeadPrompt, personaAt } from "../src/shared/hydraDelegation";

describe("publicHydraBriefText", () => {
  it("keeps the brief while hiding the internal preamble and role wording", () => {
    const brief = delegatedHeadPrompt(
      personaAt(0),
      {
        task: "Write alpha",
        prompt: "Write the file. [mock:touch alpha.txt]",
        files: ["alpha.txt"],
      },
      "C:\\checkout",
    );

    const visible = publicHydraBriefText(brief);

    expect(visible).toContain("## Your task: Write alpha");
    expect(visible).toContain("Write the file.");
    expect(visible).not.toContain("Where you work");
    expect(visible).not.toContain("How to work");
    expect(visible).not.toContain("How to report");
    expect(visible).not.toContain("C:\\checkout");
    expect(visible).not.toMatch(/\bHydra\b/i);
    expect(visible).not.toMatch(/\bheads?\b/i);
    expect(visible).not.toContain("[mock:");
  });

  it("keeps markdown written by the lead inside the task brief", () => {
    const brief = delegatedHeadPrompt(
      personaAt(0),
      {
        task: "Write alpha",
        prompt: "Write the file.\n\n## Notes from the lead\nKeep it small.",
        files: ["alpha.txt"],
      },
      "C:\\checkout",
    );

    const visible = publicHydraBriefText(brief);

    expect(visible).toContain("## Notes from the lead");
    expect(visible).toContain("Keep it small.");
    expect(visible).not.toContain("How to report");
  });

  it("removes offline control tokens from an otherwise public brief", () => {
    expect(publicHydraBriefText("Investigate safely. [mock:touch hydra-alpha.txt]")).toBe(
      "Investigate safely.",
    );
  });
});
