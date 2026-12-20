// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-21.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-13 fused model/effort/sub-agent popover (frozen
// Composer/ModelEffortButton.swift and Composer/EffortSlider.swift @ v3.4.0).

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { ModelPicker } from "../src/renderer/components/ModelPicker";
import { LanguageContext } from "../src/renderer/locale";
import { clientStore } from "../src/renderer/client";
import { defaultSettings } from "../src/main/store";
import type {
  ChatThread,
  CodexModelCatalog,
  LanguageId,
  Settings,
  Snapshot,
  Turn,
} from "../src/shared/types";

const prevSnapshot = clientStore.snapshot;

afterEach(() => {
  clientStore.snapshot = prevSnapshot;
});

const CATALOG: CodexModelCatalog = {
  state: "ready",
  models: [
    {
      id: "gpt-lead",
      name: "GPT-5.4 Lead",
      efforts: ["low", "medium", "high"],
      defaultEffort: "medium",
      fastTier: "fast",
      isDefault: true,
    },
  ],
};

function seed(settingsPatch: Partial<Settings>, language: LanguageId = "en"): void {
  clientStore.snapshot = {
    projects: [],
    threads: [],
    selectedThreadId: null,
    activeTurns: {},
    settings: { ...defaultSettings(), language, ...settingsPatch },
  } as unknown as Snapshot;
}

function makeThread(over: Partial<ChatThread> = {}): ChatThread {
  return {
    id: "t-1",
    projectId: "p-1",
    title: "Chat",
    createdAt: 1,
    updatedAt: 1,
    messages: [],
    codexModel: "gpt-lead",
    codexEffort: "medium",
    hydraEnabled: true,
    ...over,
  } as ChatThread;
}

type HeadStatus = NonNullable<ChatThread["hydraHead"]>["status"];

function makeHead(
  status: HeadStatus,
  landingPending = false,
  turnStatus: Turn["status"] = "done",
  archived = false,
): ChatThread {
  const id = `head-${status}-${landingPending ? "landing" : "plain"}-${archived ? "archived" : "live"}`;
  return makeThread({
    id,
    isArchived: archived,
    hydraHead: {
      leadId: "t-1",
      headIndex: 0,
      name: "Hank",
      task: "synthetic head work",
      batchId: "batch-1",
      status,
      landingPending: landingPending || undefined,
      spawnedAt: 1,
    },
    turn: {
      id: `turn-${id}`,
      threadId: id,
      status: turnStatus,
      seq: 1,
      startedAt: 1,
      endedAt: turnStatus === "done" ? 2 : undefined,
      assistantMessageId: `m-${id}`,
    } as Turn,
  });
}

function adaptiveChoiceClass(html: string): string {
  const match = html.match(/<div class="([^"]*)" data-subagent-choice="adaptive">/);
  expect(match).not.toBeNull();
  return match?.[1] ?? "";
}

function render(
  thread: ChatThread,
  lang: LanguageId = "en",
  modelsExpanded = false,
): string {
  return renderToStaticMarkup(
    createElement(
      LanguageContext.Provider,
      { value: lang },
      createElement(ModelPicker, {
        thread,
        initialCatalog: CATALOG,
        initialOpen: true,
        initialModelsExpanded: modelsExpanded,
      }),
    ),
  );
}

describe("ModelPicker (P0-13 unified effort and sub-agent popover)", () => {
  it("opens the effort card with the sub-agent switch and three radio rows, not a select", () => {
    seed({ modelList: [], modelSections: [], hydraEnabled: true, hydraPairs: [] });
    const html = render(makeThread());
    expect(html).toContain("model-picker-pop effort-only");
    expect(html).toContain('role="switch"');
    expect(html).toContain('aria-label="Sub-agents"');
    expect(html).toContain("subagent-card-section");
    expect(html).toContain('data-subagent-choice="same"');
    expect(html).toContain('data-subagent-choice="preset"');
    expect(html).toContain('data-subagent-choice="adaptive"');
    expect(html).toContain('role="radio"');
    expect(html).toContain("Same-model sub-agents");
    expect(html).toContain("Preset sub-agents");
    expect(html).toContain("Adaptive sub-agents");
    expect(html).toContain("Set up combos in Settings › Sub-agent Modes.");
    expect(html).not.toContain("subagent-mode-select");
    expect(html).not.toContain("<select");
  });

  it("states whose effort the slider sets for same-model and preset sub-agents", () => {
    seed({ modelList: [], modelSections: [], hydraEnabled: true, hydraPairs: [] });
    const sameHtml = render(makeThread({ subagentMode: "same" }));
    expect(sameHtml).toContain("The lead&#x27;s effort · sub-agents keep their own");

    seed({
      modelList: [],
      modelSections: [],
      hydraEnabled: true,
      hydraPairs: [
        {
          id: "pair-1",
          provider: "codex",
          orchestratorModel: "gpt-lead",
          workerModel: "gpt-lead",
          workerEffort: "high",
          name: "Lead Team",
          headProfiles: [],
        },
      ],
    });
    const presetHtml = render(
      makeThread({ subagentMode: "preset", hydraPairId: "pair-1" }),
    );
    expect(presetHtml).toContain("The lead&#x27;s effort · sub-agents run at high effort");
  });

  it("shows auto-dispatch inside the adaptive choice only when adaptive is selected", () => {
    seed({ modelList: [], modelSections: [], hydraEnabled: true, hydraPairs: [] });
    const sameHtml = render(makeThread({ subagentMode: "same" }));
    expect(sameHtml).not.toContain("subagent-auto-row");
    const adaptiveHtml = render(makeThread({ subagentMode: "adaptive" }));
    expect(adaptiveHtml).toContain("subagent-auto-row");
    expect(adaptiveHtml).toContain("Auto-dispatch");
  });

  it("keeps the model list in the same popover with a back control", () => {
    seed({ modelList: [], modelSections: [], hydraEnabled: true, hydraPairs: [] });
    const html = render(makeThread(), "en", true);
    expect(html).toContain("model-picker-pop");
    expect(html).toContain("model-pop-search");
    expect(html).toContain('aria-label="Back"');
    expect(html).toContain("subagent-card-section");
  });

  it("locks adaptive only while live heads run or wait to land", () => {
    const scenarios = [
      { head: makeHead("completed", false, "done"), locked: false },
      { head: makeHead("running", false, "running"), locked: true },
      { head: makeHead("completed", true, "done"), locked: true },
      { head: makeHead("running", false, "running", true), locked: false },
    ];
    for (const scenario of scenarios) {
      seed({ modelList: [], modelSections: [], hydraEnabled: true, hydraPairs: [] });
      clientStore.snapshot = {
        ...clientStore.snapshot!,
        threads: [scenario.head],
      };
      const className = adaptiveChoiceClass(render(makeThread()));
      if (scenario.locked) {
        expect(className).toContain("disabled");
      } else {
        expect(className).not.toContain("disabled");
      }
    }
  });

  it("localizes the new P0-13 rows in zh-Hans", () => {
    seed({ modelList: [], modelSections: [], hydraEnabled: true, hydraPairs: [] }, "zh-Hans");
    const html = render(makeThread(), "zh-Hans");
    expect(html).toContain("子代理");
    expect(html).toContain("默认开启");
    expect(html).toContain("同模型子代理");
    expect(html).toContain("模型搭配");
    expect(html).toContain("自适应子代理");
    expect(html).toContain("在「设置 › 子代理与组合」中配置模型搭配。");
    expect(html).toContain("主代理强度 · 子代理沿用各自强度");
  });
});
