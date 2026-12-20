// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-11-28.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-56 / P2-20 component tests: renders ModelListSettings (two-column
// master-detail Your models + All chip wall + group detail + Browse all
// models provider rail) and group-aware ModelPicker (optgroups +
// two-column group popover) in English and Simplified Chinese.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import {
  ModelListSettings,
  createModelListController,
  type PendingSectionRename,
} from "../src/renderer/components/ModelListSettings";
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
} from "../src/shared/types";
import type {
  ModelPin,
  ModelPreference,
  ModelSection,
} from "../src/shared/modelList";
import { PickerModelsCache } from "../src/shared/modelList";

const prevSnapshot = clientStore.snapshot;

afterEach(() => {
  clientStore.snapshot = prevSnapshot;
});

function setMockSettings(settingsPatch: Partial<Settings>, language: LanguageId = "en"): void {
  const settings: Settings = {
    ...defaultSettings(),
    language,
    modelList: [
      { provider: "codex", modelID: "gpt-u" },
      { provider: "codex", modelID: "gpt-a1" },
      { provider: "codex", modelID: "gpt-b1" },
    ],
    modelSections: [
      { id: "sec-a", name: "Reasoning", position: 1 },
      { id: "sec-b", name: "Coding", position: 2 },
      { id: "sec-empty", name: "Empty Lane", position: 3 },
    ],
    modelPreferences: {
      "codex/gpt-a1": { effort: "high", fastMode: true },
    },
    ...settingsPatch,
  };
  clientStore.snapshot = {
    projects: [],
    threads: [],
    selectedThreadId: null,
    activeTurns: {},
    settings,
  } as unknown as Snapshot;
}

const SAMPLE_CATALOG: CodexModelCatalog = {
  state: "ready",
  models: [
    {
      id: "gpt-u",
      name: "GPT-5.4 Mini",
      detail: "Fast lightweight model",
      efforts: ["low", "medium"],
      defaultEffort: "low",
      isDefault: false,
    },
    {
      id: "gpt-a1",
      name: "GPT-5.4 Sol",
      detail: "Flagship reasoning",
      efforts: ["medium", "high"],
      defaultEffort: "medium",
      fastTier: "fast",
      isDefault: true,
    },
    {
      id: "gpt-b1",
      name: "GPT-5.4 Codex",
      detail: "Coding specialist",
      efforts: ["high"],
      defaultEffort: "high",
      isDefault: false,
    },
  ],
};

function makeThread(over: Partial<ChatThread> = {}): ChatThread {
  return {
    id: "t-1",
    projectId: "p-1",
    title: "Chat",
    createdAt: 1,
    updatedAt: 1,
    messages: [],
    codexModel: "gpt-a1",
    ...over,
  } as ChatThread;
}

function renderLang(lang: LanguageId, node: React.ReactElement): string {
  return renderToStaticMarkup(createElement(LanguageContext.Provider, { value: lang }, node));
}

describe("ModelListSettings (P2-56 / P2-20)", () => {
  it("renders two-column Your models rail, All chip wall, and two-column Browse all models", () => {
    setMockSettings({});
    const html = renderLang(
      "en",
      createElement(ModelListSettings, {
        initialGroup: { kind: "all" },
        initialCatalog: SAMPLE_CATALOG,
      }),
    );
    expect(html).toContain("Your models");
    expect(html).toContain("3 / 30");
    // Left group rail lists All, Ungrouped, Reasoning, Coding, Empty Lane, New group.
    expect(html).toContain("ml-rail");
    expect(html).toContain("Ungrouped");
    expect(html).toContain("Reasoning");
    expect(html).toContain("Coding");
    expect(html).toContain("Empty Lane");
    expect(html).toContain("New group");
    // All chip wall renders draggable chips per non-empty group with fast indicator.
    expect(html).toContain('data-wall-group="ungrouped"');
    expect(html).toContain('data-wall-group="sec-a"');
    expect(html).toContain('data-wall-group="sec-b"');
    expect(html).toContain('data-pin-id="codex/gpt-a1"');
    expect(html).toContain("GPT-5.4 Sol");
    expect(html).toContain("Click a model to jump to its group");
    // v3.4.0 places the group-targeted add popover trigger and background-model picker on this page.
    expect(html).toContain("Add a model");
    expect(html).toContain("Background models");
    expect(html).toContain("Used for thread titles, thread cues, composer predictions, commit messages and other background work.");
    // Browse all models shows All models + provider counts + non-folding Codex card.
    expect(html).toContain("Browse all models");
    expect(html).toContain("All models");
    expect(html).toContain("ml-catalog-card");
  });

  it("renders group detail rows and empty group message", () => {
    setMockSettings({});
    const groupHtml = renderLang(
      "en",
      createElement(ModelListSettings, {
        initialGroup: { kind: "group", sectionId: "sec-a" },
        initialCatalog: SAMPLE_CATALOG,
      }),
    );
    const detailPart = groupHtml.split("ml-catalog-card")[0]!;
    expect(detailPart).toContain("Effort and fast mode apply immediately");
    expect(detailPart).toContain("GPT-5.4 Sol");
    expect(detailPart).toContain("High effort");
    expect(detailPart).toContain("Fast");
    expect(detailPart).toContain("ml-effort-select");
    expect(detailPart).toContain("ml-fast-inline");
    expect(detailPart).not.toContain("GPT-5.4 Codex");

    const emptyHtml = renderLang(
      "en",
      createElement(ModelListSettings, {
        initialGroup: { kind: "group", sectionId: "sec-empty" },
        initialCatalog: SAMPLE_CATALOG,
      }),
    );
    expect(emptyHtml).toContain("No models in this group");
  });

  it("localizes Settings > Models labels in zh-Hans", () => {
    setMockSettings({}, "zh-Hans");
    const html = renderLang(
      "zh-Hans",
      createElement(ModelListSettings, {
        initialGroup: { kind: "all" },
        initialCatalog: SAMPLE_CATALOG,
      }),
    );
    expect(html).toContain("你的模型");
    expect(html).toContain("未分组");
    expect(html).toContain("浏览全部模型");
    expect(html).toContain("全部模型");
    expect(html).toContain("新建分组");
    expect(html).toContain("点击任意模型跳到所在分组");
  });

  it("renders the v3.4 background-models section only outside search", () => {
    setMockSettings({});
    const middle = createElement("div", { "data-testid": "background-models-marker" }, "Background marker");
    const plain = renderLang(
      "en",
      createElement(ModelListSettings, {
        initialGroup: { kind: "all" },
        initialCatalog: SAMPLE_CATALOG,
        middleSection: middle,
      }),
    );
    expect(plain).toContain("background-models-marker");

    const searching = renderLang(
      "en",
      createElement(ModelListSettings, {
        initialGroup: { kind: "all" },
        initialCatalog: SAMPLE_CATALOG,
        initialQuery: "gpt",
        middleSection: middle,
      }),
    );
    expect(searching).not.toContain("background-models-marker");
  });
});

describe("ModelPicker (P2-56 group-aware picker)", () => {
  it("renders themed group chrome and the group-aware two-column popover", () => {
    setMockSettings({});
    const closedHtml = renderLang(
      "en",
      createElement(ModelPicker, {
        thread: makeThread({ codexModel: "gpt-a1" }),
        initialCatalog: SAMPLE_CATALOG,
      }),
    );
    // P0-04: the browser-native select is gone; the closed chrome is the
    // group-aware themed button, with groups inside the opened popover.
    expect(closedHtml).not.toContain("<select");
    expect(closedHtml).not.toContain("<optgroup");
    expect(closedHtml).toContain("model-groups-btn");
    expect(closedHtml).toContain("model-effort-chip");
    expect(closedHtml).toContain("me-effort");

    const openHtml = renderLang(
      "en",
      createElement(ModelPicker, {
        thread: makeThread({ codexModel: "gpt-a1" }),
        initialCatalog: SAMPLE_CATALOG,
        initialOpen: true,
      }),
    );
    expect(openHtml).toContain("model-picker-pop");
    expect(openHtml).toContain('data-picker-cat="all"');
    expect(openHtml).toContain('data-picker-cat="group/sec-a"');
    expect(openHtml).toContain('data-picker-cat="group/sec-empty"');
    expect(openHtml).toContain('data-picker-cat="ungrouped"');
    // Default category opens on Reasoning (the group containing gpt-a1).
    expect(openHtml).toContain('data-picker-cat="group/sec-a"');
    const popListHtml = openHtml.split('class="model-pop-list"')[1]!;
    expect(popListHtml).toContain("GPT-5.4 Sol");
    expect(popListHtml).not.toContain("GPT-5.4 Codex");
  });

  it("filters grouped search results and hides group button when no groups exist", () => {
    setMockSettings({});
    const searchHtml = renderLang(
      "en",
      createElement(ModelPicker, {
        thread: makeThread({ codexModel: "gpt-a1" }),
        initialCatalog: SAMPLE_CATALOG,
        initialOpen: true,
        initialQuery: "codex",
      }),
    );
    const searchListHtml = searchHtml.split('class="model-pop-list"')[1]!;
    expect(searchListHtml).toContain("Coding");
    expect(searchListHtml).toContain("GPT-5.4 Codex");
    expect(searchListHtml).not.toContain("GPT-5.4 Sol");

    setMockSettings({ modelSections: [] }, "zh-Hans");
    const noGroupHtml = renderLang(
      "zh-Hans",
      createElement(ModelPicker, {
        thread: makeThread({ codexModel: "gpt-a1" }),
        initialCatalog: SAMPLE_CATALOG,
      }),
    );
    expect(noGroupHtml).not.toContain("model-groups-btn");
  });

  it("localizes group picker labels in zh-Hans", () => {
    setMockSettings({}, "zh-Hans");
    const openZh = renderLang(
      "zh-Hans",
      createElement(ModelPicker, {
        thread: makeThread({ codexModel: "gpt-a1" }),
        initialCatalog: SAMPLE_CATALOG,
        initialOpen: true,
      }),
    );
    expect(openZh).toContain("模型分组");
    expect(openZh).toContain("未分组");
    expect(openZh).toContain("全部");
  });
});

describe("ModelPicker (P2-03 two-column pairs & models with recents)", () => {
  const PAIR_1 = {
    id: "pair-1",
    provider: "codex",
    orchestratorModel: "gpt-a1",
    workerModel: "gpt-u",
    name: "Alpha Team",
    headProfiles: [],
  };
  const PAIR_2 = {
    id: "pair-2",
    provider: "codex",
    orchestratorModel: "gpt-b1",
    workerModel: "gpt-u",
    name: "Beta Squad",
    headProfiles: [],
  };

  it("renders single column without pairs or when Hydra is off, and two columns when Hydra is on with pairs", () => {
    setMockSettings({ modelList: [], modelSections: [], hydraPairs: [] });
    const singleHtml = renderLang(
      "en",
      createElement(ModelPicker, {
        thread: makeThread({ codexModel: "gpt-a1" }),
        initialCatalog: SAMPLE_CATALOG,
        initialOpen: true,
      }),
    );
    expect(singleHtml).toContain("model-picker-btn");
    expect(singleHtml).not.toContain("model-groups-btn");
    expect(singleHtml).toContain("model-picker-pop single-col");
    expect(singleHtml).not.toContain("model-pop-pairs-col");

    setMockSettings({
      modelList: [],
      modelSections: [],
      hydraEnabled: true,
      hydraPairs: [PAIR_1, PAIR_2],
    });
    const hydraOffHtml = renderLang(
      "en",
      createElement(ModelPicker, {
        thread: makeThread({ codexModel: "gpt-a1", hydraEnabled: false }),
        initialCatalog: SAMPLE_CATALOG,
        initialOpen: true,
      }),
    );
    expect(hydraOffHtml).toContain("model-picker-pop single-col");
    expect(hydraOffHtml).not.toContain("model-pop-pairs-col");

    const twoColHtml = renderLang(
      "en",
      createElement(ModelPicker, {
        thread: makeThread({ codexModel: "gpt-a1", hydraPairId: "pair-1" }),
        initialCatalog: SAMPLE_CATALOG,
        initialOpen: true,
      }),
    );
    expect(twoColHtml).toContain("model-picker-pop two-col");
    expect(twoColHtml).toContain("model-pop-pairs-col");
    expect(twoColHtml).toContain('role="listbox" aria-label="Pairs"');
    expect(twoColHtml).toContain('role="listbox" aria-label="Models"');
    expect(twoColHtml).toContain("Alpha Team");
    expect(twoColHtml).toContain("Beta Squad");
    expect(twoColHtml).toContain("GPT-5.4 Sol");
  });

  it("places recent pair and recent model at the top of their columns and filters both by search", () => {
    setMockSettings({
      modelList: [],
      modelSections: [],
      hydraEnabled: true,
      hydraPairs: [PAIR_1, PAIR_2],
      lastNewChatPairId: "pair-2",
      lastNewChatModel: { provider: "codex", modelID: "gpt-b1" },
    });
    const html = renderLang(
      "en",
      createElement(ModelPicker, {
        thread: makeThread({ codexModel: "gpt-a1" }),
        initialCatalog: SAMPLE_CATALOG,
        initialOpen: true,
      }),
    );
    const [pairsColHtml, modelsColHtml] = html.split('class="model-pop-list"');
    expect(pairsColHtml).toContain("Recent");
    expect(pairsColHtml).toContain('data-pop-item="recent-pair:pair-2"');
    expect(pairsColHtml!.indexOf('data-pop-item="recent-pair:pair-2"')).toBeLessThan(
      pairsColHtml!.indexOf('data-pop-item="pair:pair-1"'),
    );
    expect(modelsColHtml).toContain("Recent");
    expect(modelsColHtml).toContain('data-pop-item="recent-model:gpt-b1"');
    expect(modelsColHtml!.indexOf('data-pop-item="recent-model:gpt-b1"')).toBeLessThan(
      modelsColHtml!.indexOf('data-pop-item="model:__default__"'),
    );

    const searchHtml = renderLang(
      "en",
      createElement(ModelPicker, {
        thread: makeThread({ codexModel: "gpt-a1" }),
        initialCatalog: SAMPLE_CATALOG,
        initialOpen: true,
        initialQuery: "beta",
      }),
    );
    const [searchPairsHtml, searchModelsHtml] = searchHtml.split('class="model-pop-list"');
    expect(searchPairsHtml).toContain("Beta Squad");
    expect(searchPairsHtml).not.toContain("Alpha Team");
    expect(searchModelsHtml).toContain("No models match");
  });

  it("adds Pairs category in grouped mode and translates P2-03 labels in zh-Hans", () => {
    setMockSettings(
      {
        hydraEnabled: true,
        hydraPairs: [PAIR_1],
        lastHydraPairId: "pair-1",
      },
      "zh-Hans",
    );
    const html = renderLang(
      "zh-Hans",
      createElement(ModelPicker, {
        thread: makeThread({ codexModel: "gpt-a1", hydraPairId: "pair-1" }),
        initialCatalog: SAMPLE_CATALOG,
        initialOpen: true,
      }),
    );
    expect(html).toContain('data-picker-cat="combos"');
    expect(html).toContain("最近");
    expect(html).toContain("组合");
    expect(html).toContain("Alpha Team");
  });
});

describe("ModelPicker (P1-24 trimmed-list cache & full-catalog search)", () => {
  const OUTDATED_CATALOG: CodexModelCatalog = {
    state: "ready",
    models: [
      { id: "fixture-v1", name: "Fixture 1.0", efforts: [], isDefault: false },
      { id: "fixture-v2", name: "Fixture 2.0", efforts: [], isDefault: false },
      { id: "fixture-v3", name: "Fixture 3.0", efforts: [], isDefault: false },
      { id: "fixture-v4", name: "Fixture 4.0", efforts: [], isDefault: false },
      { id: "fixture-v5", name: "Fixture 5.0", efforts: [], isDefault: false },
      { id: "fixture-model", name: "Fixture Model", efforts: ["medium"], isDefault: true },
    ],
  };

  const makeEmptyThread = (): ChatThread => {
    const t = makeThread();
    delete t.codexModel;
    return t;
  };

  it("computes the trimmed list once across query changes and re-renders, recomputing only on model/setting changes", () => {
    setMockSettings({ modelList: [], modelSections: [], hideOutdatedModels: true });
    const trimCache = new PickerModelsCache<
      Extract<CodexModelCatalog, { state: "ready" }>["models"][number]
    >();
    let computes = 0;
    const onTrimCompute = () => {
      computes++;
    };

    for (const q of ["", "1", "1.", "1.0", ""]) {
      renderLang(
        "en",
        createElement(ModelPicker, {
          thread: makeEmptyThread(),
          initialCatalog: { ...OUTDATED_CATALOG, models: [...OUTDATED_CATALOG.models] },
          initialOpen: true,
          initialQuery: q,
          trimCache,
          onTrimCompute,
        }),
      );
    }
    expect(computes).toBe(1);

    // Changing an unrelated setting (language) still hits the cache.
    setMockSettings({ modelList: [], modelSections: [], hideOutdatedModels: true }, "zh-Hans");
    renderLang(
      "zh-Hans",
      createElement(ModelPicker, {
        thread: makeEmptyThread(),
        initialCatalog: OUTDATED_CATALOG,
        initialOpen: true,
        initialQuery: "1.0",
        trimCache,
        onTrimCompute,
      }),
    );
    expect(computes).toBe(1);

    // Changing the chosen model recomputes once.
    renderLang(
      "en",
      createElement(ModelPicker, {
        thread: makeThread({ codexModel: "fixture-v1" }),
        initialCatalog: OUTDATED_CATALOG,
        initialOpen: true,
        trimCache,
        onTrimCompute,
      }),
    );
    expect(computes).toBe(2);

    // Adding a model to the catalog recomputes once.
    renderLang(
      "en",
      createElement(ModelPicker, {
        thread: makeThread({ codexModel: "fixture-v1" }),
        initialCatalog: {
          state: "ready",
          models: [
            ...OUTDATED_CATALOG.models,
            { id: "fixture-v6", name: "Fixture 6.0", efforts: [], isDefault: false },
          ],
        },
        initialOpen: true,
        trimCache,
        onTrimCompute,
      }),
    );
    expect(computes).toBe(3);
  });

  it("searches all models in ungrouped mode, clears back to trimmed list, and keeps chosen outdated model visible", () => {
    setMockSettings({ modelList: [], modelSections: [], hideOutdatedModels: true });

    // Open with empty search -> trimmed list omits Fixture 1.0 / 2.0, keeps 3.0..5.0 + Fixture Model.
    const trimmedHtml = renderLang(
      "en",
      createElement(ModelPicker, {
        thread: makeEmptyThread(),
        initialCatalog: OUTDATED_CATALOG,
        initialOpen: true,
        initialQuery: "",
      }),
    );
    expect(trimmedHtml).toContain("model-picker-btn");
    expect(trimmedHtml).not.toContain("model-groups-btn");
    expect(trimmedHtml).not.toContain("model-pop-clear");
    const trimmedList = trimmedHtml.split('class="model-pop-list"')[1]!;
    expect(trimmedList).toContain("Fixture 3.0");
    expect(trimmedList).toContain("Fixture Model");
    expect(trimmedList).not.toContain("Fixture 1.0");
    expect(trimmedList).not.toContain("Fixture 2.0");

    // Typing a query finds hidden outdated models and renders Clear search.
    const searchHtml = renderLang(
      "en",
      createElement(ModelPicker, {
        thread: makeEmptyThread(),
        initialCatalog: OUTDATED_CATALOG,
        initialOpen: true,
        initialQuery: "1.0",
      }),
    );
    expect(searchHtml).toContain("model-pop-clear");
    expect(searchHtml).toContain('aria-label="Clear search"');
    const searchList = searchHtml.split('class="model-pop-list"')[1]!;
    expect(searchList).toContain("Fixture 1.0");
    expect(searchList).not.toContain("Fixture 3.0");

    // Non-matching search shows the localized empty state.
    const emptySearchHtml = renderLang(
      "zh-Hans",
      createElement(ModelPicker, {
        thread: makeEmptyThread(),
        initialCatalog: OUTDATED_CATALOG,
        initialOpen: true,
        initialQuery: "no-such-model",
      }),
    );
    expect(emptySearchHtml).toContain("没有匹配的模型");
    expect(emptySearchHtml).toContain('aria-label="清除搜索"');

    // Choosing an outdated model keeps it visible in the themed popover when search is cleared.
    const chosenHtml = renderLang(
      "en",
      createElement(ModelPicker, {
        thread: makeThread({ codexModel: "fixture-v1" }),
        initialCatalog: OUTDATED_CATALOG,
        initialOpen: true,
        initialQuery: "",
      }),
    );
    const chosenList = chosenHtml.split('class="model-pop-list"')[1]!;
    expect(chosenHtml).not.toContain("<select");
    expect(chosenList).toContain("Fixture 1.0");
    expect(chosenList).not.toContain("Fixture 2.0");
  });

  it("searches unpinned and outdated models under Other models when user groups exist, and keeps unpinned chosen model visible", () => {
    setMockSettings({
      modelList: [{ provider: "codex", modelID: "fixture-model" }],
      modelSections: [{ id: "sec-1", name: "Primary", position: 0 }],
      hideOutdatedModels: true,
    });
    const groupedSearch = renderLang(
      "en",
      createElement(ModelPicker, {
        thread: makeThread({ codexModel: "fixture-v1" }),
        initialCatalog: OUTDATED_CATALOG,
        initialOpen: true,
        initialQuery: "2.0",
      }),
    );
    const groupedSearchList = groupedSearch.split('class="model-pop-list"')[1]!;
    expect(groupedSearchList).toContain("Other models");
    expect(groupedSearchList).toContain("Fixture 2.0");

    const groupedSearchZh = renderLang(
      "zh-Hans",
      createElement(ModelPicker, {
        thread: makeThread({ codexModel: "fixture-v1" }),
        initialCatalog: OUTDATED_CATALOG,
        initialOpen: true,
        initialQuery: "2.0",
      }),
    );
    expect(groupedSearchZh.split('class="model-pop-list"')[1]!).toContain("其他模型");

    // Unpinned chosen model remains visible in the themed popover All/Ungrouped views.
    const groupedClosedOrAll = renderLang(
      "en",
      createElement(ModelPicker, {
        thread: makeThread({ codexModel: "fixture-v1" }),
        initialCatalog: OUTDATED_CATALOG,
        initialOpen: true,
        initialQuery: "",
      }),
    );
    expect(groupedClosedOrAll).not.toContain("<select");
    expect(groupedClosedOrAll.split('class="model-pop-list"')[1]!).toContain("Fixture 1.0");
  });
});

describe("ModelListSettings P2-33 controller & component regressions", () => {
  function setupControllerRig(overrides: Partial<Settings> = {}) {
    setMockSettings(overrides);
    const writes: Record<string, unknown>[] = [];
    let editingId: string | null = null;
    let draft = "";
    let pendingNewId: string | null = null;
    const pendingRenamesRef: { current: Record<string, PendingSectionRename> } = { current: {} };
    const dragRef: { current: string | null } = { current: null };
    let dropHint: string | null = null;
    let effortPop: { pin: ModelPin; x: number; y: number } | null = null;

    const getSnap = () => clientStore.snapshot?.settings;
    const ctrl = createModelListController({
      getSnapshotSettings: getSnap,
      fallback: {
        pins: getSnap()?.modelList ?? [],
        sections: getSnap()?.modelSections ?? [],
        collapsed: getSnap()?.collapsedModelSections ?? [],
        prefs: getSnap()?.modelPreferences ?? {},
      },
      getEditingId: () => editingId,
      setEditingId: (id) => {
        editingId = id;
      },
      getDraft: () => draft,
      setDraft: (d) => {
        draft = d;
      },
      getPendingNewId: () => pendingNewId,
      setPendingNewId: (id) => {
        pendingNewId = id;
      },
      pendingRenamesRef,
      dragRef,
      setDropHint: (h) => {
        dropHint = h;
      },
      setEffortPop: (p) => {
        effortPop = p;
      },
      write: (patch) => {
        writes.push(patch);
      },
    });

    const echoSnapshot = (patch: Partial<Settings>) => {
      clientStore.snapshot = {
        ...clientStore.snapshot!,
        settings: {
          ...clientStore.snapshot!.settings,
          ...patch,
        },
      };
    };

    return {
      ctrl,
      writes,
      echoSnapshot,
      getState: () => ({
        editingId,
        draft,
        pendingNewId,
        pendingRenames: Object.fromEntries(
          Object.entries(pendingRenamesRef.current).map(([k, v]) => [k, v.name]),
        ),
        dropHint,
        effortPop,
      }),
      setDraftVal: (d: string) => {
        draft = d;
      },
      setDrag: (d: string | null) => {
        dragRef.current = d;
      },
      setPop: (pin: ModelPin) => {
        effortPop = { pin, x: 10, y: 20 };
      },
    };
  }

  it("renders group detail rename and ungroup actions cleanly", () => {
    setMockSettings({});
    const html = renderLang(
      "en",
      createElement(ModelListSettings, {
        initialGroup: { kind: "group", sectionId: "sec-a" },
        initialCatalog: SAMPLE_CATALOG,
      }),
    );
    expect(html).toContain("Rename group");
    expect(html).toContain("Ungroup. Models stay in the list.");
  });

  it("preserves multiple per-section pending renames, revert-before-echo, live removePin, cancelRename, and startRename", () => {
    const rig = setupControllerRig();
    const secA = clientStore.snapshot!.settings.modelSections![0]!;
    const secB = clientStore.snapshot!.settings.modelSections![1]!;
    rig.ctrl.startRename(secA);
    rig.setDraftVal("Reasoning v2");

    // Simulate blur firing commitRename (async IPC, snapshot not updated yet).
    rig.ctrl.commitRename("sec-a");
    expect(rig.getState().editingId).toBeNull();
    expect(rig.getState().pendingRenames).toEqual({ "sec-a": "Reasoning v2" });

    // Reverting sec-a back to its original snapshot name before IPC echo must STILL write!
    rig.ctrl.startRename(secA);
    expect(rig.getState().draft).toBe("Reasoning v2");
    rig.setDraftVal("Reasoning");
    rig.ctrl.commitRename("sec-a");
    expect(rig.writes).toHaveLength(2);
    expect(rig.getState().pendingRenames).toEqual({ "sec-a": "Reasoning" });
    // Immediate syncEffects on the same stale snapshot array must NOT prematurely drop pending.
    rig.ctrl.syncEffects(
      clientStore.snapshot!.settings.modelList!,
      clientStore.snapshot!.settings.modelSections!,
      null,
    );
    expect(rig.getState().pendingRenames).toEqual({ "sec-a": "Reasoning" });

    // Rename secA to "Reasoning v2" and secB to "Small v2" before any echo arrives: both stay pending and fold together.
    rig.ctrl.startRename(secA);
    rig.setDraftVal("Reasoning v2");
    rig.ctrl.commitRename("sec-a");
    rig.ctrl.startRename(secB);
    rig.setDraftVal("Small v2");
    rig.ctrl.commitRename("sec-b");
    expect(rig.getState().pendingRenames).toEqual({
      "sec-a": "Reasoning v2",
      "sec-b": "Small v2",
    });
    const bothCommit = rig.writes[3] as { modelSections: ModelSection[] };
    expect(bothCommit.modelSections.find((s) => s.id === "sec-a")?.name).toBe("Reasoning v2");
    expect(bothCommit.modelSections.find((s) => s.id === "sec-b")?.name).toBe("Small v2");

    // Start renaming secA without blurring, then removePin directly -> live draft folds AND secB's pending rename stays folded!
    rig.ctrl.startRename(secA);
    rig.setDraftVal("Reasoning Live Remove");
    rig.ctrl.removePin({ provider: "codex", modelID: "gpt-a1" });
    expect(rig.getState().editingId).toBeNull();
    const removeWrite = rig.writes[4] as {
      modelList: ModelPin[];
      modelSections: ModelSection[];
    };
    expect(removeWrite.modelList.map((p) => p.modelID)).toEqual(["gpt-u", "gpt-b1"]);
    expect(removeWrite.modelSections.find((s) => s.id === "sec-a")?.name).toBe(
      "Reasoning Live Remove",
    );
    expect(removeWrite.modelSections.find((s) => s.id === "sec-b")?.name).toBe("Small v2");

    // startRename while already editing another section commits the first before switching, and cancelRename closes edit without dropping secB's pending rename.
    rig.ctrl.startRename(secA);
    rig.setDraftVal("Reasoning Before Switch");
    rig.ctrl.startRename(secB);
    expect(rig.getState().editingId).toBe("sec-b");
    expect(rig.getState().pendingRenames).toEqual({
      "sec-a": "Reasoning Before Switch",
      "sec-b": "Small v2",
    });
    rig.ctrl.cancelRename("sec-b");
    expect(rig.getState().editingId).toBeNull();
    expect(rig.getState().pendingRenames).toEqual({
      "sec-a": "Reasoning Before Switch",
      "sec-b": "Small v2",
    });

    // Once the store echoes secA + secB, both pending renames clear.
    rig.echoSnapshot({
      modelList: removeWrite.modelList,
      modelSections: removeWrite.modelSections.map((s) =>
        s.id === "sec-a"
          ? { ...s, name: "Reasoning Before Switch" }
          : s.id === "sec-b"
            ? { ...s, name: "Small v2" }
            : s,
      ),
    });
    rig.ctrl.syncEffects(
      removeWrite.modelList,
      clientStore.snapshot!.settings.modelSections!,
      null,
    );
    expect(rig.getState().pendingRenames).toEqual({});
  });

  it("folds an in-flight rename when removing a sibling section and never resurrects a deleted section", () => {
    const rig = setupControllerRig();
    const secA = clientStore.snapshot!.settings.modelSections![0]!;
    rig.ctrl.startRename(secA);
    rig.setDraftVal("Reasoning Live");
    rig.ctrl.commitRename("sec-a");

    // Remove sec-b before sec-a rename echoes.
    rig.ctrl.removeSection("sec-b");
    const w1 = rig.writes[1] as { modelSections: ModelSection[] };
    expect(w1.modelSections.map((s) => [s.id, s.name])).toEqual([
      ["sec-a", "Reasoning Live"],
      ["sec-empty", "Empty Lane"],
    ]);

    // Now rename sec-empty and delete sec-empty itself: must not resurrect and clears only sec-empty's pending rename.
    const secEmpty = clientStore.snapshot!.settings.modelSections![2]!;
    rig.ctrl.startRename(secEmpty);
    rig.setDraftVal("Doomed");
    rig.ctrl.commitRename("sec-empty");
    rig.ctrl.removeSection("sec-empty");
    const wLast = rig.writes.at(-1) as { modelSections: ModelSection[] };
    expect(wLast.modelSections.some((s) => s.id === "sec-empty")).toBe(false);
    expect(rig.getState().pendingRenames).toEqual({ "sec-a": "Reasoning Live" });
  });

  it("folds pending and live renames into reorder and catalog operations (rail drop, pin drop, wall drop, moveSection, movePinToSection, toggleCatalogPin)", () => {
    const rig = setupControllerRig();
    const secA = clientStore.snapshot!.settings.modelSections![0]!;
    rig.ctrl.startRename(secA);
    rig.setDraftVal("Reasoning Reordered");
    rig.ctrl.commitRename("sec-a");

    // Reorder sec-b onto sec-a via rail drop before IPC echo.
    rig.setDrag("section/sec-b");
    rig.ctrl.dropOnRail("sec-a", false);
    const dropWrite = rig.writes[1] as {
      modelList: ModelPin[];
      modelSections: ModelSection[];
    };
    expect(dropWrite.modelSections[0]?.id).toBe("sec-b");
    expect(dropWrite.modelSections.find((s) => s.id === "sec-a")?.name).toBe(
      "Reasoning Reordered",
    );

    // Drop a pin onto another pin and onto a wall group while editing (folds live draft).
    rig.ctrl.startRename(secA);
    rig.setDraftVal("Reasoning Pin Drop");
    rig.setDrag("codex/gpt-u");
    rig.ctrl.dropOnPin({ provider: "codex", modelID: "gpt-a1" }, false);
    const pinDropWrite = rig.writes[2] as {
      modelList: ModelPin[];
      modelSections: ModelSection[];
    };
    expect(pinDropWrite.modelSections.find((s) => s.id === "sec-a")?.name).toBe(
      "Reasoning Pin Drop",
    );

    rig.setDrag("codex/gpt-b1");
    rig.ctrl.dropOnWallGroup("sec-a", false);
    const wallDropWrite = rig.writes[3] as {
      modelList: ModelPin[];
      modelSections: ModelSection[];
    };
    expect(wallDropWrite.modelSections.find((s) => s.id === "sec-a")?.name).toBe(
      "Reasoning Pin Drop",
    );

    // Move pin while editing (context-menu path keeps editingId active).
    rig.setDraftVal("Reasoning Menu");
    rig.ctrl.movePinToSection({ provider: "codex", modelID: "gpt-u" }, "sec-a");
    const movePinWrite = rig.writes[4] as {
      modelList: ModelPin[];
      modelSections: ModelSection[];
    };
    expect(movePinWrite.modelSections.find((s) => s.id === "sec-a")?.name).toBe(
      "Reasoning Menu",
    );
    // sec-a position is 0 since gpt-u moved under sec-a.
    expect(movePinWrite.modelSections.find((s) => s.id === "sec-a")?.position).toBe(0);

    // Move section up while editing.
    rig.ctrl.moveSection("sec-b", -1);
    const moveSecWrite = rig.writes[5] as { modelSections: ModelSection[] };
    expect(moveSecWrite.modelSections[0]?.id).toBe("sec-b");
    expect(moveSecWrite.modelSections.find((s) => s.id === "sec-a")?.name).toBe(
      "Reasoning Menu",
    );

    // Unpin via catalog toggle while editing also folds the active rename.
    rig.ctrl.toggleCatalogPin({ provider: "codex", modelID: "gpt-a1" }, true);
    const catUnpinWrite = rig.writes[6] as {
      modelList: ModelPin[];
      modelSections: ModelSection[];
    };
    expect(catUnpinWrite.modelList.some((p) => p.modelID === "gpt-a1")).toBe(false);
    expect(catUnpinWrite.modelSections.find((s) => s.id === "sec-a")?.name).toBe(
      "Reasoning Menu",
    );

    // ModelAddPopover's group target inserts a new pin at the end of that group,
    // not at the end of the whole list.
    rig.ctrl.toggleCatalogPin({ provider: "codex", modelID: "gpt-new" }, false, "sec-a");
    const catGroupAddWrite = rig.writes[7] as {
      modelList: ModelPin[];
      modelSections: ModelSection[];
    };
    const groupAddIds = catGroupAddWrite.modelList.map((p) => p.modelID);
    expect(groupAddIds.indexOf("gpt-new")).toBeGreaterThan(groupAddIds.indexOf("gpt-a1"));
    expect(groupAddIds.indexOf("gpt-new")).toBeLessThan(groupAddIds.indexOf("gpt-b1"));
    expect(catGroupAddWrite.modelSections.find((s) => s.id === "sec-a")?.position).toBe(1);

    // An explicit nil/ungrouped ModelAddPopover target lands at the end of the
    // ungrouped head, before the first group — unlike an ordinary catalog add.
    rig.ctrl.toggleCatalogPin({ provider: "codex", modelID: "gpt-top" }, false, null);
    const catUngroupedAddWrite = rig.writes[8] as {
      modelList: ModelPin[];
      modelSections: ModelSection[];
    };
    const ungroupedAddIds = catUngroupedAddWrite.modelList.map((p) => p.modelID);
    expect(ungroupedAddIds.indexOf("gpt-top")).toBe(1);
    expect(ungroupedAddIds.indexOf("gpt-top")).toBeLessThan(ungroupedAddIds.indexOf("gpt-a1"));
    expect(catUngroupedAddWrite.modelSections.find((s) => s.id === "sec-a")?.position).toBe(2);
  });

  it("guards mid-drag removal of sections and pins without crashing or writing stale data", () => {
    const rig = setupControllerRig();

    // Start dragging sec-b, then remove sec-b from store before drop lands.
    rig.setDrag("section/sec-b");
    rig.echoSnapshot({
      modelSections: clientStore.snapshot!.settings.modelSections!.filter(
        (s) => s.id !== "sec-b",
      ),
    });
    rig.ctrl.dropOnRail("sec-a", false);
    expect(rig.writes).toHaveLength(0);

    // Start dragging codex/gpt-b1, then remove gpt-b1 from store before drop lands.
    rig.setDrag("codex/gpt-b1");
    rig.echoSnapshot({
      modelList: clientStore.snapshot!.settings.modelList!.filter(
        (p) => p.modelID !== "gpt-b1",
      ),
    });
    rig.ctrl.dropOnPin({ provider: "codex", modelID: "gpt-a1" }, false);
    rig.setDrag("codex/gpt-b1");
    rig.ctrl.dropOnWallGroup("sec-a", false);
    expect(rig.writes).toHaveLength(0);
  });

  it("keeps an otherwise-valid pin rail drop active while searching", () => {
    const searching = setupControllerRig();
    searching.setDrag("codex/gpt-u");
    searching.ctrl.dropOnRail("sec-a", true);
    expect(searching.writes).toHaveLength(1);
    const write = searching.writes[0] as { modelList: ModelPin[]; modelSections: ModelSection[] };
    expect(write.modelList.map((p) => p.modelID)).toEqual(["gpt-a1", "gpt-u", "gpt-b1"]);
    expect(write.modelSections.find((s) => s.id === "sec-a")?.position).toBe(0);

    const normal = setupControllerRig();
    normal.setDrag("codex/gpt-u");
    normal.ctrl.dropOnRail("sec-a", false);
    expect(normal.writes).toHaveLength(1);
    expect(normal.writes[0]).toEqual(searching.writes[0]);
  });

  it("keeps New group rename alive until echoed, then clears vanished editingId/effortPop", () => {
    const rig = setupControllerRig();
    rig.ctrl.addNewGroup("New group");
    const addWrite = rig.writes[0] as { modelSections: ModelSection[] };
    const newId = addWrite.modelSections.at(-1)!.id;
    expect(rig.getState().editingId).toBe(newId);
    expect(rig.getState().pendingNewId).toBe(newId);

    // Before IPC echo, syncEffects sees old sections without newId -> must NOT close editor.
    rig.ctrl.syncEffects(
      clientStore.snapshot!.settings.modelList!,
      clientStore.snapshot!.settings.modelSections!,
      null,
    );
    expect(rig.getState().editingId).toBe(newId);

    // Once echoed, pendingNewId clears while editingId stays open.
    rig.echoSnapshot({ modelSections: addWrite.modelSections });
    rig.ctrl.syncEffects(
      clientStore.snapshot!.settings.modelList!,
      addWrite.modelSections,
      null,
    );
    expect(rig.getState().pendingNewId).toBeNull();
    expect(rig.getState().editingId).toBe(newId);

    // When the target section or effortPop pin vanishes later, both clear.
    rig.setPop({ provider: "codex", modelID: "gpt-a1" });
    const prunedSections = addWrite.modelSections.filter((s) => s.id !== newId);
    const prunedPins = clientStore.snapshot!.settings.modelList!.filter(
      (p) => p.modelID !== "gpt-a1",
    );
    rig.ctrl.syncEffects(prunedPins, prunedSections, rig.getState().effortPop);
    expect(rig.getState().editingId).toBeNull();
    expect(rig.getState().effortPop).toBeNull();
  });

  it("EffortCard updatePref reads the latest snapshot modelPreferences", () => {
    const rig = setupControllerRig();
    // Another pin's preference arrived in the store after render.
    rig.echoSnapshot({
      modelPreferences: {
        "codex/gpt-a1": { effort: "high", fastMode: true },
        "codex/gpt-b1": { effort: "medium" },
      },
    });
    rig.ctrl.updatePref({ provider: "codex", modelID: "gpt-u" }, { effort: "low" });
    const prefWrite = rig.writes[0] as {
      modelPreferences: Record<string, ModelPreference>;
    };
    expect(prefWrite.modelPreferences).toEqual({
      "codex/gpt-a1": { effort: "high", fastMode: true },
      "codex/gpt-b1": { effort: "medium" },
      "codex/gpt-u": { effort: "low" },
    });
  });

  it("carries one in-flight rename through a section move into a single pin-remove write", () => {
    const rig = setupControllerRig();
    const secA = clientStore.snapshot!.settings.modelSections![0]!;
    rig.ctrl.startRename(secA);
    rig.setDraftVal("Reasoning Live");

    rig.ctrl.moveSection("sec-b", -1);
    expect(rig.writes).toHaveLength(1);
    const moveWrite = rig.writes[0] as {
      modelList: ModelPin[];
      modelSections: ModelSection[];
    };
    expect(moveWrite.modelSections[0]?.id).toBe("sec-b");
    expect(moveWrite.modelSections.find((s) => s.id === "sec-a")?.name).toBe(
      "Reasoning Live",
    );

    rig.echoSnapshot({ modelList: moveWrite.modelList, modelSections: moveWrite.modelSections });
    rig.ctrl.removePin({ provider: "codex", modelID: "gpt-a1" });
    expect(rig.writes).toHaveLength(2);
    const removeWrite = rig.writes[1] as {
      modelList: ModelPin[];
      modelSections: ModelSection[];
    };
    expect(removeWrite.modelList.map((p) => p.modelID)).toEqual(["gpt-u", "gpt-b1"]);
    expect(removeWrite.modelSections.find((s) => s.id === "sec-a")?.name).toBe(
      "Reasoning Live",
    );
    expect(removeWrite.modelSections[0]?.id).toBe("sec-b");
  });
});

describe("ModelPicker (P2-80 model/reasoning popover layout)", () => {
  const VARIANT_CATALOG: CodexModelCatalog = {
    state: "ready",
    models: [
      {
        id: "gpt-multi",
        name: "GPT-5.4 Multi Reasoning Very Long Variant Name For Compact Overflow Check",
        efforts: ["low", "medium", "high", "xhigh"],
        defaultEffort: "medium",
        fastTier: "fast",
        isDefault: true,
      },
      {
        id: "gpt-single",
        name: "GPT-5.4 Single",
        efforts: ["high"],
        defaultEffort: "high",
        isDefault: false,
      },
      {
        id: "gpt-zero",
        name: "GPT-5.4 Standard",
        efforts: [],
        isDefault: false,
      },
    ],
  };

  it("places trailing chevron beside model name and reasoning label directly above the slider in collapsed and expanded states", () => {
    setMockSettings({ modelList: [], modelSections: [], hydraPairs: [] });

    const collapsedHtml = renderLang(
      "en",
      createElement(ModelPicker, {
        thread: makeThread({ codexModel: "gpt-multi", codexEffort: "xhigh", codexServiceTier: "fast" }),
        initialCatalog: VARIANT_CATALOG,
        initialOpen: true,
        initialModelsExpanded: false,
      }),
    );
    expect(collapsedHtml).toContain("model-picker-pop effort-only");
    expect(collapsedHtml).toContain('data-state="collapsed"');
    expect(collapsedHtml).toContain('aria-expanded="false" aria-label="Choose a model"');
    expect(collapsedHtml).not.toContain("model-pop-search");
    expect(collapsedHtml).not.toContain("model-pop-cols");

    // Chevron follows the model name inside .effort-model-btn, and .effort-level-label sits directly above .effort-slider-wrap.
    const cardHtml = collapsedHtml.slice(collapsedHtml.indexOf('class="effort-card"'));
    const nameIdx = cardHtml.indexOf('class="effort-model-name"');
    const chevIdx = cardHtml.indexOf('class="effort-model-chev"');
    const labelIdx = cardHtml.indexOf('class="effort-level-label"');
    const sliderIdx = cardHtml.indexOf('class="effort-slider-wrap"');
    expect(nameIdx).toBeGreaterThan(-1);
    expect(chevIdx).toBeGreaterThan(nameIdx);
    expect(labelIdx).toBeGreaterThan(chevIdx);
    expect(sliderIdx).toBeGreaterThan(labelIdx);
    expect(cardHtml).toContain(">Extra High<");
    expect(cardHtml).toContain('data-max="true"');
    expect(cardHtml).toContain('data-fast="true"');
    expect(cardHtml).toContain('type="range"');
    expect(cardHtml).toContain('min="0" max="3" step="1"');
    expect(cardHtml).toContain('value="3"');
    expect(cardHtml).toContain('aria-valuetext="Extra High"');
    expect(cardHtml.match(/class="effort-slider-stop[ "]/g)).toHaveLength(4);
    expect(cardHtml).toContain('aria-pressed="true" aria-label="Fast mode"');

    // Expanded state keeps the header + slider above the search/list columns and flips the chevron/state.
    const expandedHtml = renderLang(
      "en",
      createElement(ModelPicker, {
        thread: makeThread({ codexModel: "gpt-multi", codexEffort: "medium" }),
        initialCatalog: VARIANT_CATALOG,
        initialOpen: true,
        initialModelsExpanded: true,
      }),
    );
    expect(expandedHtml).toContain("model-picker-pop single-col");
    expect(expandedHtml).toContain('data-state="expanded"');
    expect(expandedHtml).toContain('aria-expanded="true" aria-label="Choose a model"');
    expect(expandedHtml).toContain('class="effort-model-chev open"');
    expect(expandedHtml).toContain(">Medium<");
    expect(expandedHtml.indexOf('class="effort-card"')).toBeLessThan(
      expandedHtml.indexOf('class="model-pop-search-row"'),
    );
    expect(expandedHtml.indexOf('class="model-pop-search-row"')).toBeLessThan(
      expandedHtml.indexOf('class="model-pop-cols'),
    );
  });

  it("handles model variants, default/zero/single reasoning levels, saved fallback, and pair header", () => {
    setMockSettings({
      modelList: [],
      modelSections: [],
      hydraEnabled: true,
      hydraPairs: [
        {
          id: "p-hdr",
          provider: "codex",
          orchestratorModel: "gpt-multi",
          workerModel: "gpt-single",
          name: "Header Combo",
          headProfiles: [],
        },
      ],
    });

    // Unset thread effort falls back to model defaultEffort ("medium") without breaking slider stops.
    const defaultEffortHtml = renderLang(
      "en",
      createElement(ModelPicker, {
        thread: makeThread({ codexModel: "gpt-multi" }),
        initialCatalog: VARIANT_CATALOG,
        initialOpen: true,
        initialModelsExpanded: false,
      }),
    );
    expect(defaultEffortHtml).toContain('data-effort-level="medium"');
    expect(defaultEffortHtml).toContain('min="0" max="3" step="1"');
    expect(defaultEffortHtml).toContain('value="1"');

    // Single-level model renders one stop and preserves the label above the slider.
    const singleLevelHtml = renderLang(
      "en",
      createElement(ModelPicker, {
        thread: makeThread({ codexModel: "gpt-single" }),
        initialCatalog: VARIANT_CATALOG,
        initialOpen: true,
        initialModelsExpanded: false,
      }),
    );
    expect(singleLevelHtml).toContain('data-effort-level="high"');
    expect(singleLevelHtml).toContain('min="0" max="0" step="1"');
    expect(singleLevelHtml).toContain('value="0"');
    expect(singleLevelHtml.match(/class="effort-slider-stop[ "]/g)).toHaveLength(1);

    // Zero-effort model renders Standard directly above the single-level note instead of a slider.
    const zeroEffortHtml = renderLang(
      "en",
      createElement(ModelPicker, {
        thread: makeThread({ codexModel: "gpt-zero" }),
        initialCatalog: VARIANT_CATALOG,
        initialOpen: true,
        initialModelsExpanded: false,
      }),
    );
    expect(zeroEffortHtml).toContain('data-effort-level="standard"');
    expect(zeroEffortHtml).toContain(">Standard<");
    expect(zeroEffortHtml).toContain("This model has one reasoning level.");
    expect(zeroEffortHtml).not.toContain('type="range"');

    // Active Hydra pair surfaces pair title beside the chevron; saved-only model stays labeled when catalog is pending.
    const pairHeaderHtml = renderLang(
      "en",
      createElement(ModelPicker, {
        thread: makeThread({ codexModel: "gpt-multi", hydraPairId: "p-hdr", subagentMode: "preset" }),
        initialCatalog: VARIANT_CATALOG,
        initialOpen: true,
        initialModelsExpanded: false,
      }),
    );
    expect(pairHeaderHtml).toContain("Header Combo");
    expect(pairHeaderHtml).toContain('class="effort-model-chev"');

    const pendingSavedHtml = renderLang(
      "en",
      createElement(ModelPicker, {
        thread: makeThread({ codexModel: "offline-saved", codexEffort: "high" }),
        initialCatalog: { state: "pending", reason: "no Codex session is bound yet — send a turn, then reopen" },
        initialOpen: true,
        initialModelsExpanded: false,
      }),
    );
    expect(pendingSavedHtml).toContain("offline-saved (saved)");
    expect(pendingSavedHtml).toContain(">High<");
    expect(pendingSavedHtml).toContain("no Codex session is bound yet — send a turn, then reopen");
    expect(pendingSavedHtml).not.toContain("This model has one reasoning level.");

    // Loading/unavailable/default-model states never fabricate "This model has one reasoning level.".
    const emptyThread = (() => {
      const t = makeThread();
      delete t.codexModel;
      return t;
    })();
    const loadingNullHtml = renderLang(
      "en",
      createElement(ModelPicker, {
        thread: emptyThread,
        initialCatalog: null,
        initialOpen: true,
        initialModelsExpanded: false,
      }),
    );
    expect(loadingNullHtml).toContain("Loading model list…");
    expect(loadingNullHtml).toContain(">Default<");
    expect(loadingNullHtml).not.toContain("This model has one reasoning level.");

    const unavailableHtml = renderLang(
      "en",
      createElement(ModelPicker, {
        thread: emptyThread,
        initialCatalog: { state: "unavailable", reason: "the active provider has no model catalog" },
        initialOpen: true,
        initialModelsExpanded: false,
      }),
    );
    expect(unavailableHtml).toContain("the active provider has no model catalog");
    expect(unavailableHtml).not.toContain("This model has one reasoning level.");

    const readyDefaultModelHtml = renderLang(
      "en",
      createElement(ModelPicker, {
        thread: emptyThread,
        initialCatalog: VARIANT_CATALOG,
        initialOpen: true,
        initialModelsExpanded: false,
      }),
    );
    expect(readyDefaultModelHtml).toContain("Applies to the next turn");
    expect(readyDefaultModelHtml).not.toContain("This model has one reasoning level.");

    // Case/underscore effort variants ("extra_high", "HIGH", reverse "xhigh"->"extra-high")
    // resolve inside .effort-picker-btn and .effort-card without false-positive
    // fallback to defaultEffort or duplicate "(saved)" options.
    const extractSubtree = (html: string, startMarker: string, endMarker: string) => {
      const start = html.indexOf(startMarker);
      expect(start).toBeGreaterThan(-1);
      const end = html.indexOf(endMarker, start);
      return end > start ? html.slice(start, end) : html.slice(start);
    };

    const extraHighVariantHtml = renderLang(
      "en",
      createElement(ModelPicker, {
        thread: makeThread({ codexModel: "gpt-multi", codexEffort: "extra_high" }),
        initialCatalog: VARIANT_CATALOG,
        initialOpen: true,
        initialModelsExpanded: false,
      }),
    );
    const extraHighTrigger = extractSubtree(
      extraHighVariantHtml,
      'class="model-effort-chip',
      'class="model-picker-pop',
    );
    const extraHighCard = extractSubtree(
      extraHighVariantHtml,
      'class="effort-card"',
      'class="chrome-select"',
    );
    expect(extraHighTrigger).toContain(">Extra High<");
    expect(extraHighCard).toContain('data-effort-level="xhigh"');
    expect(extraHighCard).toContain('data-max="true"');
    expect(extraHighCard).toContain(">Extra High<");
    expect(extraHighCard).toContain('value="3"');
    expect(extraHighCard).toContain('aria-valuetext="Extra High"');
    expect(extraHighCard).not.toContain(">Medium<");

    const upperHighVariantHtml = renderLang(
      "en",
      createElement(ModelPicker, {
        thread: makeThread({ codexModel: "gpt-multi", codexEffort: "HIGH" }),
        initialCatalog: VARIANT_CATALOG,
        initialOpen: true,
        initialModelsExpanded: false,
      }),
    );
    const upperHighTrigger = extractSubtree(
      upperHighVariantHtml,
      'class="model-effort-chip',
      'class="model-picker-pop',
    );
    const upperHighCard = extractSubtree(
      upperHighVariantHtml,
      'class="effort-card"',
      'class="chrome-select"',
    );
    expect(upperHighTrigger).toContain(">High<");
    expect(upperHighCard).toContain('data-effort-level="high"');
    expect(upperHighCard).toContain(">High<");
    expect(upperHighCard).toContain('value="2"');

    const reverseAliasHtml = renderLang(
      "en",
      createElement(ModelPicker, {
        thread: makeThread({ codexModel: "gpt-alias", codexEffort: "xhigh" }),
        initialCatalog: {
          state: "ready",
          models: [
            {
              id: "gpt-alias",
              name: "GPT-5.4 Alias",
              efforts: ["low", "medium", "extra-high"],
              defaultEffort: "medium",
              isDefault: false,
            },
          ],
        },
        initialOpen: true,
        initialModelsExpanded: false,
      }),
    );
    const reverseCard = extractSubtree(
      reverseAliasHtml,
      'class="effort-card"',
      'class="chrome-select"',
    );
    expect(reverseCard).toContain('data-effort-level="extra-high"');
    expect(reverseCard).toContain('data-max="true"');
    expect(reverseCard).toContain(">Extra High<");
    expect(reverseCard).toContain('value="2"');

    // Genuinely unsupported saved effort falls back to defaultEffort in the slider card while preserving "(saved)" in the themed effort chrome.
    const unsupportedSavedHtml = renderLang(
      "en",
      createElement(ModelPicker, {
        thread: makeThread({ codexModel: "gpt-multi", codexEffort: "minimal" }),
        initialCatalog: VARIANT_CATALOG,
        initialOpen: true,
        initialModelsExpanded: false,
      }),
    );
    const unsupportedCard = extractSubtree(
      unsupportedSavedHtml,
      'class="effort-card"',
      'class="chrome-select"',
    );
    expect(unsupportedCard).toContain('data-effort-level="medium"');
    expect(unsupportedCard).toContain('value="1"');
    expect(unsupportedCard).toContain("Minimal (saved)");

    // Prototype keys ("constructor") are ignored by effortRank, and pairDetail deduplicates equivalent effort aliases.
    setMockSettings({
      modelList: [],
      modelSections: [],
      hydraEnabled: true,
      hydraPairs: [
        {
          id: "p-alias",
          provider: "codex",
          orchestratorModel: "gpt-multi",
          workerModel: "gpt-single",
          orchestratorEffort: "xhigh",
          workerEffort: "extra_high",
          name: "Alias Combo",
          headProfiles: [],
        },
      ],
    });
    const aliasPairHtml = renderLang(
      "en",
      createElement(ModelPicker, {
        thread: makeThread({ codexModel: "gpt-multi", codexEffort: "constructor" }),
        initialCatalog: {
          state: "ready",
          models: [
            {
              id: "gpt-multi",
              name: "GPT-5.4 Multi",
              efforts: ["high", "constructor", "low"],
              defaultEffort: "low",
              isDefault: true,
            },
          ],
        },
        initialOpen: true,
        initialModelsExpanded: true,
      }),
    );
    expect(aliasPairHtml).toContain(
      'class="model-pop-detail">GPT-5.4 Multi + gpt-single · Extra High<',
    );
    expect(aliasPairHtml).not.toContain("Extra High / Extra High");
    const protoCard = extractSubtree(
      aliasPairHtml,
      'class="effort-card"',
      'class="chrome-select"',
    );
    expect(protoCard).toContain('data-effort-level="constructor"');
    // Unranked "constructor" preserves its relative order instead of sorting as an Object.prototype function.
    expect(protoCard).toContain('value="1"');
  });

  it("localizes P2-80 labels and preserves compact truncation classes across all 6 languages", () => {
    const cases: Array<{ lang: LanguageId; choose: string; xhigh: string; standard: string; singleNote: string }> = [
      {
        lang: "en",
        choose: "Choose a model",
        xhigh: "Extra High",
        standard: "Standard",
        singleNote: "This model has one reasoning level.",
      },
      {
        lang: "zh-Hans",
        choose: "选择模型",
        xhigh: "超高",
        standard: "标准",
        singleNote: "此模型只有一档推理强度。",
      },
      {
        lang: "zh-Hant",
        choose: "選擇模型",
        xhigh: "超高",
        standard: "標準",
        singleNote: "此模型只有一檔推理強度。",
      },
      {
        lang: "ja",
        choose: "モデルを選択",
        xhigh: "最高",
        standard: "標準",
        singleNote: "このモデルの推論レベルは 1 段階のみです。",
      },
      {
        lang: "ko",
        choose: "모델 선택",
        xhigh: "매우 높음",
        standard: "표준",
        singleNote: "이 모델에는 추론 강도가 한 단계만 있습니다.",
      },
      {
        lang: "fr",
        choose: "Choisir un modèle",
        xhigh: "Très élevé",
        standard: "Standard",
        singleNote: "Ce modèle ne propose qu’un seul niveau de raisonnement.",
      },
    ];

    for (const c of cases) {
      setMockSettings({ modelList: [], modelSections: [], hydraPairs: [] }, c.lang);
      const multiHtml = renderLang(
        c.lang,
        createElement(ModelPicker, {
          thread: makeThread({ codexModel: "gpt-multi", codexEffort: "xhigh" }),
          initialCatalog: VARIANT_CATALOG,
          initialOpen: true,
          initialModelsExpanded: false,
        }),
      );
      expect(multiHtml, c.lang).toContain(`aria-label="${c.choose}"`);
      expect(multiHtml, c.lang).toContain(`>${c.xhigh}<`);
      expect(multiHtml, c.lang).toContain("me-effort");
      expect(multiHtml, c.lang).toContain("effort-model-name");
      expect(multiHtml, c.lang).toContain("model-picker-pop effort-only");

      const zeroHtml = renderLang(
        c.lang,
        createElement(ModelPicker, {
          thread: makeThread({ codexModel: "gpt-zero" }),
          initialCatalog: VARIANT_CATALOG,
          initialOpen: true,
          initialModelsExpanded: false,
        }),
      );
      expect(zeroHtml, c.lang).toContain(`>${c.standard}<`);
      expect(zeroHtml, c.lang).toContain(c.singleNote);
    }
  });
});
