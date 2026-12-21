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
