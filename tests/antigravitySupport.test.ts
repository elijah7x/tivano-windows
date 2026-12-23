// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
import { describe, expect, it } from "vitest";
import { antigravityAuthFromModelsOutput, collapseAntigravityModels, isUnsupportedOldAgy, normalizeAntigravityModel, parseAntigravityRetryDetails } from "../src/main/antigravitySupport";

describe("Antigravity support", () => {
  it("groups effort-suffixed provider ids into base catalog rows", () => {
    const rows = collapseAntigravityModels([
      { id: "gemini-4-carbon-low", name: "Gemini 4 Carbon (low)", efforts: [], isDefault: false },
      { id: "gemini-4-carbon-high", name: "Gemini 4 Carbon (high)", efforts: [], isDefault: true },
      { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6 (Thinking)", efforts: [], isDefault: false },
    ]);
    expect(rows[0]).toMatchObject({ id: "gemini-4-carbon", name: "Gemini 4 Carbon", efforts: ["low", "high"], defaultEffort: "high", isDefault: true });
    expect(rows[0]?.variants?.map((v) => v.id)).toEqual(["gemini-4-carbon-low", "gemini-4-carbon-high"]);
    expect(rows[1]?.id).toBe("claude-sonnet-4-6");
  });
  it("normalizes model and effort exactly like the agy argument rules", () => {
    expect(normalizeAntigravityModel("gemini-4-carbon", "low", [{ id: "gemini-4-carbon", name: "Gemini 4 Carbon", efforts: ["low", "medium", "high"], defaultEffort: "high", isDefault: false }])).toEqual({ model: "gemini-4-carbon-low" });
    expect(normalizeAntigravityModel("claude-sonnet-4-6", "high", [])).toEqual({ model: "claude-sonnet-4-6" });
    expect(normalizeAntigravityModel("gpt-oss-120b", undefined, [])).toEqual({ model: "gpt-oss-120b-medium" });
  });
  it("parses retry, old-cli, and authentication evidence without network access", () => {
    expect(parseAntigravityRetryDetails("run.go:91] Run: attempt 2 failed (request failed: stream idle timeout), retrying in 2s")).toMatchObject({ attempt: 2, labelKey: "no response for 5 minutes" });
    expect(isUnsupportedOldAgy("unknown command \"acp\"\nUsage: agy")).toBe(true);
    expect(antigravityAuthFromModelsOutput("gemini-4-carbon\tGemini", true)).toBe("signedIn");
    expect(antigravityAuthFromModelsOutput("authentication required", false)).toBe("signedOut");
  });
});
