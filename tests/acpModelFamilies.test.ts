// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Offline ModelFamilies translation tests. Synthetic catalog rows only; no
// provider process, credential, account, network, or host state is touched.

import { describe, expect, it } from "vitest";
import {
  acpModelProviderID,
  collapseAcpModelVariants,
  orderedAcpEfforts,
  parseAcpModelVariantName,
} from "../src/main/acpModelFamilies";
import type { CodexModelOption } from "../src/shared/types";

function option(id: string, name: string, efforts: string[] = []): CodexModelOption {
  return { id, name, efforts, isDefault: false };
}

describe("ACP model variant families", () => {
  it("reads trailing effort, thinking and Fast words without consuming model versions", () => {
    expect(parseAcpModelVariantName("GPT-6 Sol No Thinking Fast")).toEqual({
      base: "GPT-6 Sol",
      effort: "none",
      isFast: true,
    });
    expect(parseAcpModelVariantName("Grok Code Fast 1")).toEqual({
      base: "Grok Code Fast 1",
      isFast: false,
    });
    expect(parseAcpModelVariantName("Synthetic Model Extra High Thinking")).toEqual({
      base: "Synthetic Model",
      effort: "xhigh",
      isFast: false,
    });
    expect(parseAcpModelVariantName("Claude Opus 4.6 Thinking")).toEqual({
      base: "Claude Opus 4.6 Thinking",
      isFast: false,
    });
  });

  it("orders known effort names low to high while preserving unknown positions", () => {
    expect(orderedAcpEfforts(["xhigh", "low", "high", "medium"])).toEqual(["low", "medium", "high", "xhigh"]);
    expect(orderedAcpEfforts(["custom", "high", "low"])).toEqual(["custom", "low", "high"]);
  });

  it("folds speed-only variants and resolves exactly a provider-listed id", () => {
    const rows = collapseAcpModelVariants([
      option("grok-code-fast-1", "Grok Code Fast 1", ["low", "medium", "high", "xhigh"]),
      option("grok-code-fast-1-fast", "Grok Code Fast 1 Fast", ["low", "medium", "high", "xhigh"]),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: "grok-code-fast-1",
      name: "Grok Code Fast 1",
      efforts: ["low", "medium", "high", "xhigh"],
      fastTier: "fast",
      variants: [
        { id: "grok-code-fast-1", isFast: false },
        { id: "grok-code-fast-1-fast", isFast: true },
      ],
    });
    expect(acpModelProviderID(rows[0]!, "high", false)).toBe("grok-code-fast-1");
    expect(acpModelProviderID(rows[0]!, "high", true)).toBe("grok-code-fast-1-fast");
  });

  it("folds baked effort and Fast variants and falls back to the nearest listed effort", () => {
    const rows = collapseAcpModelVariants([
      option("synthetic-model-low", "Synthetic Model Low"),
      option("synthetic-model-medium", "Synthetic Model Medium"),
      option("synthetic-model-high", "Synthetic Model High"),
      option("synthetic-model-high-fast", "Synthetic Model High Fast"),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: "synthetic-model",
      name: "Synthetic Model",
      efforts: ["low", "medium", "high"],
      defaultEffort: "medium",
      fastTier: "fast",
    });
    expect(acpModelProviderID(rows[0]!, "low", false)).toBe("synthetic-model-low");
    expect(acpModelProviderID(rows[0]!, "low", true)).toBe("synthetic-model-high-fast");
    expect(acpModelProviderID(rows[0]!, "xhigh", false)).toBe("synthetic-model-high");
  });

  it("keeps duplicate or unparseable combinations as the provider listed them", () => {
    const input = [
      option("same-low-a", "Same Model Low"),
      option("same-low-b", "Same Model Low"),
    ];
    expect(collapseAcpModelVariants(input)).toEqual(input);
  });
});
