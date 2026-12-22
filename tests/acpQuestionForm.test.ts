// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-81 ACPQuestionForm port: schema-to-question parsing and label-to-wire
// answer translation use synthetic schemas only.

import { describe, expect, it } from "vitest";
import {
  acpQuestionFormResponse,
  parseAcpQuestionForm,
} from "../src/main/acpQuestionForm";

function formParams(): Record<string, unknown> {
  return {
    mode: "form",
    message: "The agent has 3 questions.",
    requestedSchema: {
      type: "object",
      required: ["token"],
      properties: {
        region: {
          type: "string",
          title: "Region",
          description: "Which region should receive the synthetic deployment?",
          oneOf: [
            { const: "us-east", title: "US East", description: "Lowest synthetic latency" },
            { const: "eu-west", title: "EU West" },
          ],
        },
        region_other: { type: "string", title: "Other region" },
        features: {
          type: "array",
          title: "Capabilities",
          items: { enum: ["api", "worker"], enumNames: ["API", "Worker"] },
        },
        token: { type: "string", format: "password", title: "Access token" },
      },
    },
  };
}

describe("ACPQuestionForm (P2-81 port)", () => {
  it("translates schema fields into real prompts, choices, multiple/other and secret flags", () => {
    const form = parseAcpQuestionForm(formParams());
    expect(form).not.toBeNull();
    expect(form!.questions).toHaveLength(3);

    const features = form!.questions.find((q) => q.id === "features")!;
    expect(features.header).toBe("");
    expect(features.prompt).toBe("Capabilities");
    expect(features.allowsMultiple).toBe(true);
    expect(features.choices).toEqual([{ label: "API" }, { label: "Worker" }]);
    expect(features.allowsOther).toBe(false);

    const region = form!.questions.find((q) => q.id === "region")!;
    expect(region.header).toBe("Region");
    expect(region.prompt).toBe("Which region should receive the synthetic deployment?");
    expect(region.allowsMultiple).toBe(false);
    expect(region.allowsOther).toBe(true);
    expect(region.choices).toEqual([
      { label: "US East", detail: "Lowest synthetic latency" },
      { label: "EU West" },
    ]);
    expect(form!.otherFieldKeys.region).toBe("region_other");

    const token = form!.questions.find((q) => q.id === "token")!;
    expect(token.choices).toEqual([]);
    expect(token.allowsOther).toBe(true);
    expect(token.isSecret).toBe(true);
    expect(form!.questions.some((q) => q.id === "region_other")).toBe(false);
  });

  it("maps selected labels back to const wire values and writes companion other text", () => {
    const form = parseAcpQuestionForm(formParams())!;
    const response = acpQuestionFormResponse(
      form,
      {
        region: ["US East", "Syntheticland"],
        features: ["API", "Worker"],
        token: ["synthetic-secret"],
      },
      { region: "Syntheticland", token: "synthetic-secret" },
    );
    expect(response).toEqual({
      action: "accept",
      content: {
        features: ["api", "worker"],
        region: "us-east",
        region_other: "Syntheticland",
        token: "synthetic-secret",
      },
    });
  });

  it("accepts an other-only optional answer and rejects a missing required answer", () => {
    const form = parseAcpQuestionForm(formParams())!;
    expect(
      acpQuestionFormResponse(
        form,
        { region: ["Syntheticland"], token: ["synthetic-secret"] },
        { region: "Syntheticland", token: "synthetic-secret" },
      ),
    ).toEqual({
      action: "accept",
      content: { region_other: "Syntheticland", token: "synthetic-secret" },
    });
    expect(acpQuestionFormResponse(form, { region: ["US East"] }, { region: "" })).toBeNull();
  });

  it("rejects malformed schemas instead of showing a partial question", () => {
    const duplicate = formParams() as {
      requestedSchema: { properties: Record<string, { oneOf: Array<Record<string, string>> }> };
    };
    duplicate.requestedSchema.properties.region!.oneOf = [
      { const: "a", title: "Same" },
      { const: "b", title: "Same" },
    ];
    expect(parseAcpQuestionForm(duplicate)).toBeNull();

    const badRequired = formParams() as {
      requestedSchema: { required: string[] };
    };
    badRequired.requestedSchema.required = ["missing"];
    expect(parseAcpQuestionForm(badRequired)).toBeNull();

    const emptyMulti = formParams() as {
      requestedSchema: { properties: Record<string, { items: Record<string, unknown> }> };
    };
    emptyMulti.requestedSchema.properties.features!.items = {};
    expect(parseAcpQuestionForm(emptyMulti)).toBeNull();
  });

  it("uses a non-envelope message as the prompt when a field has no title", () => {
    const form = parseAcpQuestionForm({
      mode: "form",
      message: "Choose the synthetic rollout target.",
      requestedSchema: {
        type: "object",
        properties: {
          target: { type: "string", enum: ["alpha", "beta"] },
        },
      },
    });
    expect(form).not.toBeNull();
    expect(form!.questions).toEqual([
      expect.objectContaining({
        id: "target",
        header: "",
        prompt: "Choose the synthetic rollout target.",
        choices: [{ label: "alpha" }, { label: "beta" }],
      }),
    ]);
  });

  it("filters the envelope sentence instead of replacing the real prompt", () => {
    const form = parseAcpQuestionForm({
      mode: "form",
      message: "the agent has a question.",
      requestedSchema: {
        type: "object",
        properties: {
          region: {
            type: "string",
            title: "Region",
            description: "Which synthetic region?",
            enum: ["us"],
          },
        },
      },
    });
    expect(form).not.toBeNull();
    expect(form!.questions[0]).toEqual(
      expect.objectContaining({ header: "Region", prompt: "Which synthetic region?" }),
    );
  });
});
