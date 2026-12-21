// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-21.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app

import { describe, expect, it } from "vitest";
import {
  chimeraPickLabel,
  chimeraPickProviderResolution,
} from "../src/shared/chimera";

describe("chimeraPickProviderResolution", () => {
  it("follows the lead only when there is no meaningful pick", () => {
    expect(chimeraPickProviderResolution(undefined, "codex")).toEqual({ kind: "follow" });
    expect(chimeraPickProviderResolution({ model: "  " }, "codex")).toEqual({
      kind: "follow",
    });
  });

  it("runs a model pick on the active provider when no provider was saved", () => {
    expect(chimeraPickProviderResolution({ model: "gpt-5" }, "codex")).toEqual({
      kind: "runs",
      providerId: "codex",
    });
  });

  it("runs a pick on its saved provider when that provider is active", () => {
    expect(
      chimeraPickProviderResolution({ provider: "codex", model: "gpt-5" }, "codex"),
    ).toEqual({ kind: "runs", providerId: "codex" });
    expect(chimeraPickProviderResolution({ provider: "codex" }, "codex")).toEqual({
      kind: "runs",
      providerId: "codex",
    });
  });

  it("marks a saved foreign provider as unable to run here", () => {
    expect(
      chimeraPickProviderResolution({ provider: "claude", model: "opus" }, "codex"),
    ).toEqual({ kind: "unavailable", providerId: "claude" });
    expect(chimeraPickProviderResolution({ provider: "claude" }, "codex")).toEqual({
      kind: "unavailable",
      providerId: "claude",
    });
  });
});

describe("chimeraPickLabel", () => {
  it("keeps the upstream provider-mandatory pick semantics", () => {
    expect(chimeraPickLabel(undefined)).toBe("your own model");
    expect(chimeraPickLabel({ provider: "codex" })).toBe("codex");
    expect(chimeraPickLabel({ provider: "codex", model: "gpt-5" })).toBe("gpt-5 on codex");
    expect(chimeraPickLabel({ model: "gpt-5" })).toBe("gpt-5");
  });
});

describe("boundChimeraRoleTitle", () => {
  it("keeps model-authored head telemetry within the persisted 200-character cap", async () => {
    const { boundChimeraRoleTitle } = await import("../src/shared/chimera");
    const overlong = ` ${"r".repeat(240)} `;
    expect(boundChimeraRoleTitle(overlong)).toBe("r".repeat(200));
    expect(boundChimeraRoleTitle("   ")).toBeUndefined();
    expect(boundChimeraRoleTitle(undefined)).toBeUndefined();
  });
});

describe("chimera role analysis proposals", () => {
  const providers = [{
    id: "codex",
    label: "Codex",
    ready: true,
    defaultModel: "gpt-5",
    models: [
      { id: "gpt-5", name: "GPT-5", efforts: ["medium", "high"], isDefault: true },
      { id: "gpt-5-mini", name: "GPT-5 Mini", efforts: ["low", "medium"] },
    ],
  }];

  it("parses the frozen flat row format in source order and counts malformed rows", async () => {
    const { parseChimeraRoleProposal } = await import("../src/shared/chimera");
    const parsed = parseChimeraRoleProposal(JSON.stringify([
      { id: "custom-a", name: "API archaeologist", prompt: "Trace API behavior.", reason: "Many API chats" },
      { builtin: "tester", provider: "codex", model: "gpt-5", effort: "high", reason: "Verification heavy" },
      { builtin: "not-a-role", name: "Bad", prompt: "Bad" },
    ]));
    expect(parsed).not.toBeNull();
    expect(parsed!.rejectedCount).toBe(1);
    expect(parsed!.items.map((item) => item.id)).toEqual(["custom-a", "tester"]);
    expect(parsed!.items[0]).toMatchObject({
      name: "API archaeologist",
      prompt: "Trace API behavior.",
      enabled: true,
      isApplicable: true,
    });
    expect(parsed!.items[1]).toMatchObject({
      builtin: "tester",
      name: "",
      prompt: "",
      pick: { provider: "codex", model: "gpt-5", effort: "high" },
    });
  });

  it("accepts the frozen items/roles envelopes and rejects a proposal with no valid rows", async () => {
    const { parseChimeraRoleProposal } = await import("../src/shared/chimera");
    const wrapped = parseChimeraRoleProposal(JSON.stringify({
      items: [{ builtin: "scout", provider: null, model: null, effort: null }],
    }));
    expect(wrapped).toMatchObject({ rejectedCount: 0 });
    expect(wrapped!.items).toHaveLength(1);
    expect(wrapped!.items[0]).toMatchObject({ id: "scout", builtin: "scout" });
    expect(parseChimeraRoleProposal(JSON.stringify({ roles: [{ name: "Incomplete" }] }))).toBeNull();
  });

  it("applies rows by builtin or custom-name identity using validated catalog picks", async () => {
    const { applyChimeraRoleProposalToPresets, parseChimeraRoleProposal } = await import("../src/shared/chimera");
    const parsed = parseChimeraRoleProposal(JSON.stringify([
      { builtin: "tester", prompt: "Test deeply.", provider: "codex", model: "gpt-5", effort: "high" },
      { builtin: "scout", prompt: "Scout differently.", enabled: false },
      { name: "Migration checker", prompt: "Check migration edge cases.", provider: "codex", model: "gpt-5-mini", effort: "low" },
    ]))!;
    const result = applyChimeraRoleProposalToPresets(parsed.items, [
      { id: "builtin-tester", builtin: "tester", specialty: "Old prompt", pick: { provider: "codex", effort: "medium" }, enabled: true },
      { id: "builtin-scout", builtin: "scout", specialty: "Old scout", enabled: true },
    ], providers);
    expect(result.applied).toBe(2);
    const tester = result.presets.find((p) => p.builtin === "tester")!;
    expect(tester.id).toBe("builtin-tester");
    expect(tester.specialty).toBe("Test deeply.");
    expect(tester.pick).toEqual({ provider: "codex", model: "gpt-5", effort: "high" });
    expect(result.presets.find((p) => p.builtin === "scout")!.specialty).toBe("Old scout");
    expect(result.presets.find((p) => p.name === "Migration checker")).toMatchObject({
      specialty: "Check migration edge cases.",
      pick: { provider: "codex", model: "gpt-5-mini", effort: "low" },
      enabled: true,
    });
  });

  it("keeps upstream pick merging: omitted means follow lead, invalid preserves the old pick", async () => {
    const { applyChimeraRoleProposalToPresets } = await import("../src/shared/chimera");
    const result = applyChimeraRoleProposalToPresets([
      {
        id: "writer", builtin: "writer", name: "", prompt: "", enabled: true,
        isApplicable: true,
      },
      {
        id: "reviewer", builtin: "reviewer", name: "", prompt: "", enabled: true,
        pick: { provider: "claude", model: "opus" }, isApplicable: true,
      },
    ], [
      { id: "builtin-writer", builtin: "writer", pick: { provider: "codex", model: "gpt-5" }, enabled: true },
      { id: "builtin-reviewer", builtin: "reviewer", pick: { provider: "codex", model: "gpt-5", effort: "high" }, enabled: false },
    ], providers);
    expect(result.applied).toBe(2);
    expect(result.presets.find((p) => p.builtin === "writer")!.pick).toBeUndefined();
    expect(result.presets.find((p) => p.builtin === "reviewer")).toMatchObject({
      enabled: true,
      pick: { provider: "codex", model: "gpt-5", effort: "high" },
    });
  });

  it("updates an existing custom role by case-insensitive name rather than proposal id", async () => {
    const { applyChimeraRoleProposalToPresets } = await import("../src/shared/chimera");
    const result = applyChimeraRoleProposalToPresets([
      {
        id: "proposal-1", name: "api archaeologist", prompt: "Trace API behavior.",
        enabled: true, isApplicable: true,
      },
    ], [
      { id: "custom-existing", name: "API Archaeologist", specialty: "Old prompt", enabled: false },
    ], providers);
    expect(result.applied).toBe(1);
    expect(result.presets).toHaveLength(1);
    expect(result.presets[0]).toMatchObject({
      id: "custom-existing",
      name: "API Archaeologist",
      specialty: "Trace API behavior.",
      enabled: true,
    });
  });

  it("never persists an overlong proposed specialty, even when called directly", async () => {
    const { applyChimeraRoleProposalToPresets, parseChimeraRoleProposal } = await import("../src/shared/chimera");
    const overlong = "x".repeat(1001);
    expect(parseChimeraRoleProposal(JSON.stringify([
      { name: "Existing", prompt: overlong },
    ]))).toBeNull();
    const result = applyChimeraRoleProposalToPresets([
      {
        id: "proposal-overlong", name: "Existing", prompt: overlong,
        enabled: true, isApplicable: true,
      },
    ], [
      { id: "custom-existing", name: "Existing", specialty: "Safe prompt", enabled: true },
    ], providers);
    expect(result.applied).toBe(0);
    expect(result.presets[0]).toMatchObject({ specialty: "Safe prompt" });
  });

  it("does not grow the proposal-applied library beyond the persisted 64-preset cap", async () => {
    const { applyChimeraRoleProposalToPresets } = await import("../src/shared/chimera");
    const current = Array.from({ length: 64 }, (_, index) => ({
      id: `custom-${index}`,
      name: `Role ${index}`,
      specialty: "Safe prompt",
      enabled: true,
    }));
    const result = applyChimeraRoleProposalToPresets([
      {
        id: "proposal-new", name: "New role", prompt: "Useful bounded work.",
        enabled: true, isApplicable: true,
      },
    ], current, providers);
    expect(result.applied).toBe(0);
    expect(result.presets).toHaveLength(64);
    expect(result.presets.some((preset) => preset.name === "New role")).toBe(false);
  });

  it("builds the frozen read-only 30-day digest and proposal contract", async () => {
    const { buildChimeraRoleAnalysisPrompt } = await import("../src/shared/chimera");
    const now = Date.parse("2026-12-21T12:00:00Z");
    const prompt = buildChimeraRoleAnalysisPrompt({
      now,
      threads: [
        {
          title: "Recent", createdAt: now - 1000, updatedAt: now - 1000, projectId: null,
          subagentMode: "adaptive", codexModel: "gpt-5",
        },
        {
          title: "Head", createdAt: now - 2000, updatedAt: now - 1000, projectId: null,
          codexModelReported: "gpt-5-mini", codexEffortReported: "low",
          hydraHead: {
            status: "completed", elapsedMs: 12_000, finishedAt: now - 1000,
            spawnedAt: now - 13_000, batchId: "batch-a", chimeraRole: "Tester", continuations: 1,
          },
        },
        {
          title: "Old", createdAt: now - 40 * 24 * 3600 * 1000, updatedAt: now - 40 * 24 * 3600 * 1000,
          projectId: null,
        },
      ],
      presets: [{ id: "builtin-tester", builtin: "tester" }],
      providers,
    });
    expect(prompt).toContain("Read-only analysis");
    expect(prompt).toContain("## 30-day usage digest");
    expect(prompt).toContain("### Ready providers & models on this PC");
    expect(prompt).toContain("gpt-5");
    expect(prompt).toContain("### 30-day conversation mix");
    expect(prompt).toContain("Non-helper chats updated in the last 30 days: 1");
    expect(prompt).toContain("### Sub-agent execution telemetry (last 30 days)");
    expect(prompt).toContain("| codex | gpt-5-mini | low | 1 | 1 | 12s | 1/1 (100%) |");
    expect(prompt).toContain("Core built-in roles (8, light to deep)");
    expect(prompt).toContain("Role Library (8 optional built-in roles)");
    expect(prompt).toContain("```chimera-roles");
    expect(prompt).toContain('{"builtin": "scout", "provider": "...", "model": "...", "effort": "...", "reason": "..."}');
    expect(prompt).toContain("Do not edit files, run destructive commands");
  });
});
