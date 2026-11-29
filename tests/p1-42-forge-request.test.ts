// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-11-29.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Synthetic P1-42 forge CLI command and failure parsing fixtures.

import { describe, expect, it } from "vitest";
import {
  existingRequestUrl,
  firstHttpsUrl,
  forgeUserChildEnv,
  pullRequestCreateCommand,
} from "../src/main/forgeRequest";

describe("P1-42 forge CLI request creation", () => {
  it("builds fixed gh, glab and tea argv without a shell", () => {
    expect(pullRequestCreateCommand("git@github.com:o/r.git", "Title\nrest", "Body")).toEqual({
      kind: "github",
      bin: "gh",
      args: ["pr", "create", "--title", "Title", "--body", "Body"],
    });
    expect(pullRequestCreateCommand("git@gitlab.com:o/r.git", "T", "")).toEqual({
      kind: "gitlab",
      bin: "glab",
      args: ["mr", "create", "--title", "T", "--description", "Opened from Tivano.", "--yes"],
    });
    expect(pullRequestCreateCommand("git@git.example.test:o/r.git", "T", "B").bin).toBe("tea");
  });

  it("parses created and already-existing request URLs without inventing one", () => {
    expect(firstHttpsUrl("created: https://github.com/o/r/pull/12\n")).toBe(
      "https://github.com/o/r/pull/12",
    );
    expect(
      existingRequestUrl("a merge request already exists: https://gitlab.com/o/r/-/merge_requests/3", "git@gitlab.com:o/r.git"),
    ).toBe("https://gitlab.com/o/r/-/merge_requests/3");
    expect(existingRequestUrl("merge request !4 already exists", "git@gitlab.com:o/r.git")).toBe(
      "https://gitlab.com/o/r/-/merge_requests/4",
    );
    expect(existingRequestUrl("authentication failed", "git@github.com:o/r.git")).toBeUndefined();
  });

  it("passes config locations but no credential variable to the CLI child", () => {
    const env = forgeUserChildEnv("bin", {
      PATH: "system-bin",
      HOME: "C:\Users\synthetic",
      APPDATA: "C:\Users\synthetic\AppData\Roaming",
      GITHUB_TOKEN: "synthetic-token-must-not-cross",
    });
    expect(env.HOME).toBe("C:\Users\synthetic");
    expect(env.GH_PROMPT_DISABLED).toBe("1");
    expect(Object.keys(env)).not.toContain("GITHUB_TOKEN");
    expect(JSON.stringify(env)).not.toContain("synthetic-token");
  });
});
