// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-10-29.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-21 provider command catalog — frozen CodexSession.listCommands and
// SlashCommand.codexInput behavior.

import { describe, expect, it } from "vitest";
import {
  codexTurnInput,
  parseCodexSkillList,
} from "../src/main/codexAppServerProvider";

describe("frozen Codex skills/list command catalog", () => {
  it("keeps enabled named skills and prefers interface.shortDescription", () => {
    const rows = parseCodexSkillList({
      data: [
        {
          cwd: "C:\\repo",
          skills: [
            {
              name: "review-pr",
              path: "C:\\skills\\review-pr\\SKILL.md",
              enabled: true,
              description: "A much longer description",
              interface: { shortDescription: "Review a pull request" },
            },
          ],
        },
      ],
    });
    expect(rows).toEqual([
      {
        name: "review-pr",
        detail: "Review a pull request",
        isBuiltIn: false,
        skillPath: "C:\\skills\\review-pr\\SKILL.md",
      },
    ]);
  });

  it("drops disabled, unnamed, pathless and malformed rows", () => {
    expect(parseCodexSkillList({
      data: [
        { skills: [
          { name: "off", path: "C:\\skills\\off", enabled: false },
          { name: "", path: "C:\\skills\\empty" },
          { name: "implicitly-enabled", path: "C:\\skills\\implicit" },
          { name: "white space", path: "C:\\skills\\whitespace" },
          { name: "path/name", path: "C:\\skills\\slash" },
          { name: "no-path" },
          { name: "nul-path", path: "C:\\bad\0skill" },
          "not-an-object",
        ] },
      ],
    })).toEqual([
      {
        name: "implicitly-enabled",
        detail: "",
        isBuiltIn: false,
        skillPath: "C:\\skills\\implicit",
      },
    ]);
    expect(parseCodexSkillList(null)).toEqual([]);
    expect(parseCodexSkillList({ data: "not-an-array" })).toEqual([]);
  });
});

describe("frozen SlashCommand.codexInput(for:)", () => {
  const skill = { name: "review-pr", path: "C:\\skills\\review-pr\\SKILL.md" };

  it("turns a matching leading slash command into $text plus structured skill input", () => {
    expect(codexTurnInput("/review-pr please look at this", skill)).toEqual([
      { type: "text", text: "$review-pr please look at this", text_elements: [] },
      { type: "skill", name: "review-pr", path: "C:\\skills\\review-pr\\SKILL.md" },
    ]);
    expect(codexTurnInput("$review-pr already dollar-prefixed", skill)).toEqual([
      { type: "text", text: "$review-pr already dollar-prefixed", text_elements: [] },
      { type: "skill", name: "review-pr", path: "C:\\skills\\review-pr\\SKILL.md" },
    ]);
    expect(codexTurnInput("/review-pr", skill)[0]).toEqual({
      type: "text",
      text: "$review-pr",
      text_elements: [],
    });
  });

  it("leaves ordinary text and non-leading command mentions untouched", () => {
    expect(codexTurnInput("please use /review-pr here", skill)).toEqual([
      { type: "text", text: "please use /review-pr here", text_elements: [] },
    ]);
    expect(codexTurnInput("/other hi", skill)).toEqual([
      { type: "text", text: "/other hi", text_elements: [] },
    ]);
  });
});
