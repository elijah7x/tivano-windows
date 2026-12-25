// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-11-28.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Ports Tivano/App/Views/Composer/EffortSlider.swift from Tivano for macOS
// v3.4.0 (13d5b6355dba04b3bdf15579fd2918e0666885bb).
// Per-thread provider model/effort picker (P2-56 / F17). The catalog is
// provider-owned state fetched via models:list through a lightweight pre-chat
// probe, honest when unavailable. Follows Settings > Models
// groups both in the themed picker menu and in the two-column group-aware
// popover when user groups exist. Selections persist on the thread and
// apply to the NEXT turn only; a running turn is never retargeted.

import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import type { ChatThread, CodexModelCatalog, CodexModelOption } from "../../shared/types";
import { rectToAnchor, type AnchorRect } from "../../shared/popoverAnchor";
import { anchoredPopoverPortal, anchoredPopoverStyle, useAnchoredPopover } from "../useAnchoredPopover";
import {
  ChromeSelect,
  ChromeSlider,
  ChromeSwitch,
  ChromeTextInput,
} from "./ChromeControls";
import {
  HYDRA_PROVIDER_NAMES,
  hydraHeadsEffort,
  pairCustomName,
  pairHeadsProvider,
  pairSendsHeadsElsewhere,
  type HydraPair,
} from "../../shared/hydra";
import {
  PickerModelsCache,
  cachedPickerModels,
  defaultPickerCategory,
  partitionPickerModels,
  pickerCategoryKey,
  pickerPairMatches,
  pickerPairModelsTitle,
  pickerPairTitle,
  prefKey,
  protectedModelIds,
  resolvePickerCategory,
  resolveRecentPickerModel,
  resolveRecentPickerPair,
  sharedPickerModelsCache,
  type ModelPin,
  type PickerCategory,
  type PickerEntry,
} from "../../shared/modelList";
import { useT } from "../locale";
import { ProviderIcon } from "./BrandIcons";
import { ModelEffortBadge } from "./ModelEffortBadge";
import { translateError } from "../i18n";
import { api, callApi, tryCall, clientStore } from "../client";

/** Canonical effort key normalizing casing and Extra High aliases. */
function canonicalEffortKey(effort: string): string {
  const lower = effort.trim().toLowerCase();
  if (
    lower === "xhigh" ||
    lower === "x-high" ||
    lower === "extra-high" ||
    lower === "extra_high" ||
    lower === "extra high"
  ) {
    return "xhigh";
  }
  return lower;
}

const EFFORT_RANKS = new Map<string, number>([
  ["none", 0],
  ["minimal", 1],
  ["low", 2],
  ["medium", 3],
  ["high", 4],
  ["xhigh", 5],
  ["max", 6],
  ["ultra", 6],
]);

/** Frozen Provider.swift effortRank — low to high ordering whatever
 *  order the agent lists levels in; unknown levels keep their place. */
function effortRank(effort: string): number | undefined {
  return EFFORT_RANKS.get(canonicalEffortKey(effort));
}
function findEffortIndex(
  efforts: readonly string[],
  candidate: string | undefined | null,
): number {
  if (!candidate) return -1;
  const exact = efforts.indexOf(candidate);
  if (exact >= 0) return exact;
  const canonical = canonicalEffortKey(candidate);
  if (canonical === "") return -1;
  return efforts.findIndex((e) => canonicalEffortKey(e) === canonical);
}
function orderedEfforts(values: string[]): string[] {
  const ranked = values.map((v, i) => ({ i, v, r: effortRank(v) }));
  if (ranked.filter((x) => x.r !== undefined).length <= 1) return values;
  return ranked
    .sort((a, b) =>
      a.r !== undefined && b.r !== undefined && a.r !== b.r ? a.r - b.r : a.i - b.i,
    )
    .map((x) => x.v);
}
function effortTitle(effort: string): string {
  const canonical = canonicalEffortKey(effort);
  if (canonical === "xhigh") {
    return "Extra High";
  }
  if (canonical === "") return "Default";
  if (effortRank(canonical) !== undefined) {
    return canonical.charAt(0).toUpperCase() + canonical.slice(1);
  }
  return effort.charAt(0).toUpperCase() + effort.slice(1);
}

const EMPTY_MODELS: CodexModelOption[] = [];
const EMPTY_PINS: ModelPin[] = [];
const EMPTY_SECTIONS: NonNullable<
  NonNullable<typeof clientStore.snapshot>["settings"]["modelSections"]
> = [];

export interface ModelPickerProps {
  thread: ChatThread;
  readOnly?: boolean;
  initialCatalog?: CodexModelCatalog | null;
  initialOpen?: boolean;
  initialModelsExpanded?: boolean;
  initialQuery?: string;
  trimCache?: PickerModelsCache<CodexModelOption>;
  onTrimCompute?: () => void;
}


/** The provider's leading icon on the fused chip (frozen
 *  ModelEffortButton's ProviderIcon, size 14). */
export function ChipProviderGlyph({
  size = 14,
  provider = "codex",
}: {
  size?: number;
  provider?: string | undefined;
}): React.JSX.Element {
  return <ProviderIcon provider={provider} size={size} />;
}

interface SubagentChoiceRowProps {
  mode: "same" | "preset" | "adaptive";
  title: string;
  detail: string;
  selected: boolean;
  enabled: boolean;
  onSelect: () => void;
  footer?: ReactNode | undefined;
}

/** Frozen SubagentModeRow: a radio-style card whose title and detail both
 *  select the mode; disabled rows keep the reason visible instead of
 *  hiding the choice. */
function SubagentChoiceRow(props: SubagentChoiceRowProps): React.JSX.Element {
  const { mode, title, detail, selected, enabled, onSelect, footer } = props;
  return (
    <div
      className={`subagent-choice${selected ? " selected" : ""}${enabled ? "" : " disabled"}`}
      data-subagent-choice={mode}
    >
      <button
        type="button"
        role="radio"
        aria-checked={selected}
        disabled={!enabled}
        className="subagent-choice-main"
        onClick={onSelect}
      >
        <span className="subagent-choice-radio" aria-hidden="true">
          {selected && <span className="subagent-choice-dot" />}
        </span>
        <span
          className={`subagent-choice-mark${mode === "adaptive" ? " adaptive" : ""}`}
          aria-hidden="true"
        >
          <span />
          <span />
          <span />
        </span>
        <span className="subagent-choice-copy">
          <span className="subagent-choice-title">{title}</span>
          <span className="subagent-choice-detail">{detail}</span>
        </span>
      </button>
      {footer !== undefined && <div className="subagent-choice-footer">{footer}</div>}
    </div>
  );
}

export function ModelPicker(props: ModelPickerProps): React.JSX.Element {
  const t = useT();
  const { thread } = props;
  const pickerProvider = thread.provider ?? "codex";
  const [catalog, setCatalog] = useState<CodexModelCatalog | null>(
    props.initialCatalog ?? null,
  );
  const [popOpen, setPopOpen] = useState(props.initialOpen ?? false);
  const [modelsExpanded, setModelsExpanded] = useState(
    props.initialModelsExpanded ?? (props.initialOpen ? true : false),
  );
  const [pickerQuery, setPickerQuery] = useState(props.initialQuery ?? "");
  const [selectedCategory, setSelectedCategory] = useState<PickerCategory | null>(null);
  const [activeLeftKey, setActiveLeftKey] = useState<string | null>(null);
  const [activeRightKey, setActiveRightKey] = useState<string | null>(null);
  const [popTrigger, setPopTrigger] = useState<"model" | "effort">("model");
  const [openAnchor, setOpenAnchor] = useState<AnchorRect | null>(null);
  const gen = useRef(0);
  const popRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const effortTriggerRef = useRef<HTMLButtonElement | null>(null);
  const prevOpenExpandedRef = useRef(
    (props.initialOpen ?? false) &&
      (props.initialModelsExpanded ?? ((props.initialOpen ?? false) ? true : false)),
  );
  const searchRef = useRef<HTMLInputElement | null>(null);
  const leftColRef = useRef<HTMLDivElement | null>(null);
  const rightColRef = useRef<HTMLDivElement | null>(null);

  const refresh = () => {
    if (props.initialCatalog !== undefined) return;
    const g = ++gen.current;
    api()
      .invoke("models:list", { provider: pickerProvider })
      .then((c) => {
        if (gen.current === g) setCatalog(c as CodexModelCatalog);
      })
      .catch((e) => {
        if (gen.current === g)
          setCatalog({ state: "unavailable", reason: (e as Error)?.message ?? String(e) });
      });
  };

  const focusTrigger = () =>
    (popTrigger === "effort" ? effortTriggerRef.current : triggerRef.current)?.focus();

  // First fetch on mount/thread switch; the dropdown ALSO refreshes on
  // open so "no session yet" self-heals once a turn binds one.
  useEffect(refresh, [thread.id, pickerProvider, props.initialCatalog]);

  useEffect(() => {
    if (!popOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setPopOpen(false);
      focusTrigger();
    };
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (popRef.current?.contains(target) || dialogRef.current?.contains(target)) return;
      setPopOpen(false);
    };
    const onBlur = (): void => setPopOpen(false);
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [popOpen, popTrigger]);

  const models: CodexModelOption[] =
    catalog?.state === "ready" ? catalog.models : EMPTY_MODELS;
  const settings = clientStore.snapshot?.settings;
  const allPinnedList: ModelPin[] = settings?.modelList ?? EMPTY_PINS;
  const pinnedList: ModelPin[] = useMemo(
    () => allPinnedList.filter((pin) => pin.provider === pickerProvider),
    [allPinnedList, pickerProvider],
  );
  const pinnedSections = settings?.modelSections ?? EMPTY_SECTIONS;
  const usePins = pinnedList.length > 0;
  const hasUserGroups = pinnedSections.length > 0;
  const selected = thread.codexModel ?? "";
  const hideOutdated = settings?.hideOutdatedModels ?? true;
  const recentModelId = settings?.lastNewChatModel?.provider === pickerProvider
    ? settings.lastNewChatModel.modelID
    : "";
  // P1-25 / P1-24: frozen hidesOutdatedModels + PickerModelsCache —
  // the unpinned catalog trims once per change of models or settings
  // (never on keystrokes or unrelated renders); the thread's own model,
  // recent model, pins and Hydra pair models always stay (frozen protectedModelIDs).
  const protectedIds = useMemo(
    () => {
      const extra: string[] = [];
      if (selected !== "") extra.push(selected);
      if (recentModelId !== "" && recentModelId !== selected) extra.push(recentModelId);
      return protectedModelIds(
        { modelList: pinnedList, hydraPairs: settings?.hydraPairs },
        pickerProvider,
        extra,
      );
    },
    [pinnedList, settings?.hydraPairs, pickerProvider, selected, recentModelId],
  );
  const visibleModels = useMemo(() => {
    if (usePins) return models;
    return cachedPickerModels(models, {
      provider: pickerProvider,
      hideOutdatedModels: hideOutdated,
      protectedIds,
      cache:
        props.trimCache ??
        (sharedPickerModelsCache as unknown as PickerModelsCache<CodexModelOption>),
      onCompute: props.onTrimCompute,
    });
  }, [usePins, models, pickerProvider, hideOutdated, protectedIds, props.trimCache, props.onTrimCompute]);
  const optionById = useMemo(
    () => new Map(models.map((m) => [m.id, m])),
    [models],
  );
  const partition = useMemo(
    () => partitionPickerModels(pinnedList, pinnedSections, visibleModels, optionById, selected),
    [pinnedList, pinnedSections, visibleModels, optionById, selected],
  );

  // P0-13/P1-36: the frozen SubagentsCardSection and SubagentModeRow
  // set — shown while Hydra runs for app and chat; heads never get a mode.
  const hydraOn =
    settings?.hydraEnabled !== false &&
    thread.hydraEnabled !== false &&
    !thread.hydraHead;
  const subagentVisible = hydraOn;
  // Frozen SubagentsCardSection stays visible while sub-agents are off so
  // the chat can switch them back on; only head threads omit the section.
  const subagentControlsVisible = !thread.hydraHead;
  const hydraBusy = (clientStore.snapshot?.threads ?? []).some((candidate) => {
    if (candidate.isArchived === true) return false;
    const head = candidate.hydraHead;
    return (
      head !== undefined &&
      head.leadId === thread.id &&
      (head.status === "running" || head.landingPending === true)
    );
  });
  const canSwitchAdaptive = !hydraBusy;
  const subagentMode =
    thread.subagentMode ?? (thread.hydraPairId ? "preset" : "same");
  const adaptiveSwitchLocked = subagentMode === "adaptive" && !canSwitchAdaptive;
  const pairs: HydraPair[] = useMemo(
    () => (hydraOn ? (settings?.hydraPairs ?? []).filter((pair) => pair.provider === pickerProvider) : []),
    [hydraOn, settings?.hydraPairs, pickerProvider],
  );
  const activePair =
    hydraOn && subagentMode === "preset" && thread.hydraPairId
      ? pairs.find((p) => p.id === thread.hydraPairId)
      : undefined;
  const leadsWithPair = activePair !== undefined;
  const showsPairs = pairs.length > 0;
  const twoColumns = !hasUserGroups && showsPairs;

  const initialCat = defaultPickerCategory(partition, selected, {
    leadsWithPair,
    hasPairs: showsPairs,
  });
  const activeCategory =
    resolvePickerCategory(selectedCategory, partition, { hasPairs: showsPairs }) ?? initialCat;

  const activeTriggerRef = popTrigger === "effort" ? effortTriggerRef : triggerRef;
  const pickerEstimatedSize = useMemo(
    () =>
      !modelsExpanded
        ? {
            width: 310,
            height: !subagentControlsVisible ? 140 : hydraOn ? 410 : 190,
          }
        : hasUserGroups
          ? { width: 390, height: 400 }
          : twoColumns
            ? { width: 520, height: 420 }
            : { width: 320, height: 400 },
    [modelsExpanded, hasUserGroups, twoColumns, subagentControlsVisible, hydraOn],
  );
  const { popRef: dialogRef, position: dialogPos } = useAnchoredPopover<HTMLDivElement>({
    open: popOpen,
    targetKey: popOpen ? `${thread.id}:${popTrigger}` : null,
    initialAnchor: openAnchor,
    anchorRef: activeTriggerRef,
    estimatedSize: pickerEstimatedSize,
    preferredSide: "top",
    align: "start",
    constrainSideHeight: true,
    gap: 6,
    layoutKey: `${modelsExpanded}:${hasUserGroups}:${twoColumns}:${models.length}:${pairs.length}:${pickerQuery}:${pickerCategoryKey(activeCategory)}:${catalog?.state ?? "null"}`,
  });

  const isOpenExpanded = popOpen && modelsExpanded;
  useLayoutEffect(() => {
    if (isOpenExpanded && !prevOpenExpandedRef.current) {
      searchRef.current?.focus({ preventScroll: true });
    }
    prevOpenExpandedRef.current = isOpenExpanded;
  }, [isOpenExpanded]);

  const modelLabelById = (_provider: string, id: string | undefined): string | undefined =>
    id ? (optionById.get(id)?.name ?? id) : undefined;
  const providerLabel = (provider: string): string =>
    HYDRA_PROVIDER_NAMES[provider] ?? provider;
  const pairTitle = (pair: HydraPair): string =>
    pickerPairTitle(
      pair,
      modelLabelById,
      providerLabel,
      (prov) => t("Any %@ model", prov),
      (lead) => t("%@ + itself", lead),
    );
  const pairModelsSub = (pair: HydraPair): string =>
    pickerPairModelsTitle(
      pair,
      modelLabelById,
      providerLabel,
      (prov) => t("Any %@ model", prov),
      (lead) => t("%@ + itself", lead),
    );
  const pairDetail = (pair: HydraPair): string => {
    const parts: string[] = [];
    if (pairCustomName(pair)) parts.push(pairModelsSub(pair));
    if (pairSendsHeadsElsewhere(pair)) {
      parts.push(
        t("%@ lead, %@ heads", providerLabel(pair.provider), providerLabel(pairHeadsProvider(pair))),
      );
    }
    const effortParts: string[] = [];
    if (pair.orchestratorEffort) effortParts.push(t(effortTitle(pair.orchestratorEffort)));
    if (
      pair.workerEffort &&
      (!pair.orchestratorEffort ||
        canonicalEffortKey(pair.workerEffort) !== canonicalEffortKey(pair.orchestratorEffort))
    ) {
      effortParts.push(t(effortTitle(pair.workerEffort)));
    }
    if (effortParts.length > 0) parts.push(effortParts.join(" / "));
    if (pair.maxHeads !== undefined) parts.push(t("Up to %d", String(pair.maxHeads)));
    if (parts.length === 0) parts.push(providerLabel(pair.provider));
    return parts.join(" · ");
  };

  const selectedModel = models.find((m) => m.id === selected);
  const efforts = orderedEfforts(selectedModel?.efforts ?? []);
  const selectedEffort = thread.codexEffort ?? "";
  const selectedEffortIndex = findEffortIndex(efforts, selectedEffort);
  const defaultEffortIndex = findEffortIndex(efforts, selectedModel?.defaultEffort);
  const resolvedIndex = (() => {
    if (efforts.length === 0) return -1;
    if (selectedEffortIndex >= 0) return selectedEffortIndex;
    if (defaultEffortIndex >= 0) return defaultEffortIndex;
    const medIdx = findEffortIndex(efforts, "medium");
    return medIdx >= 0 ? medIdx : 0;
  })();
  const resolvedEffort =
    resolvedIndex >= 0
      ? efforts[resolvedIndex]!
      : selectedEffort !== ""
        ? selectedEffort
        : "";
  const reasoningLabel =
    selectedEffort !== "" && selectedEffortIndex < 0 && catalog?.state === "ready" && selectedModel
      ? `${t(effortTitle(selectedEffort))} (${t("saved")})`
      : resolvedEffort !== ""
        ? t(effortTitle(resolvedEffort))
        : catalog?.state === "ready" && selectedModel
          ? t("Standard")
          : t("Default");
  const isMaxEffort = efforts.length > 1 && resolvedIndex === efforts.length - 1;
  const reported = thread.codexModelReported
    ? `${thread.codexModelReported}${thread.codexEffortReported ? ` / ${thread.codexEffortReported}` : ""}`
    : null;
  const tierId = thread.codexServiceTier ?? selectedModel?.fastTier ?? null;
  const isFastOn = tierId !== null && thread.codexServiceTier === tierId;
  const set = (
    model: string | null,
    effort: string | null,
    fastTier: string | null,
    hydraPairId?: string | null,
  ) =>
    tryCall("threads:set-model", {
      threadId: thread.id,
      model,
      effort,
      fastTier,
      ...(hydraPairId !== undefined ? { hydraPairId } : {}),
    });

  const applyModelChoice = (
    model: string | null,
    effort: string | null,
    fastTier: string | null,
    hydraPairId?: string | null,
  ) =>
    callApi("threads:set-model", {
      threadId: thread.id,
      model,
      effort,
      fastTier,
      ...(hydraPairId !== undefined ? { hydraPairId } : {}),
    });

  const chooseModel = async (nextModel: string | null): Promise<boolean> => {
    const nextOption = models.find((m) => m.id === nextModel);
    // A stored fast tier only survives a model switch when the new
    // model advertises the SAME tier id — never guessed.
    let nextTier =
      nextOption?.fastTier && nextOption.fastTier === thread.codexServiceTier
        ? thread.codexServiceTier
        : null;
    let nextEffort = thread.codexEffort ?? null;
    // F17: a pinned model's stored defaults seed the selection
    // (frozen "how a model starts in new chats").
    const pref = nextModel
      ? settings?.modelPreferences?.[prefKey(pickerProvider, nextModel)]
      : undefined;
    if (pref?.effort !== undefined) nextEffort = pref.effort;
    if (pref?.fastMode === true && nextOption?.fastTier)
      nextTier = nextOption.fastTier;
    try {
      // Frozen ModelList.choose: a model row is the choice of a model
      // alone, so the chat leaves any pair it led with.
      await applyModelChoice(nextModel, nextEffort, nextTier, null);
    } catch {
      return false;
    }
    if (
      nextModel !== null &&
      (settings?.lastNewChatModel?.provider !== pickerProvider ||
        settings?.lastNewChatModel?.modelID !== nextModel)
    ) {
      tryCall("settings:set", {
        lastNewChatModel: { provider: pickerProvider, modelID: nextModel },
      });
    }
    return true;
  };

  const choosePair = async (pair: HydraPair): Promise<boolean> => {
    const leadModel = pair.orchestratorModel ?? (thread.codexModel ?? null);
    const leadOption = leadModel ? models.find((m) => m.id === leadModel) : undefined;
    const pref = leadModel ? settings?.modelPreferences?.[prefKey(pickerProvider, leadModel)] : undefined;
    let leadEffort = thread.codexEffort ?? null;
    if (pair.orchestratorEffort) leadEffort = pair.orchestratorEffort;
    else if (pref?.effort !== undefined) leadEffort = pref.effort;
    let leadTier =
      leadOption?.fastTier && leadOption.fastTier === thread.codexServiceTier
        ? thread.codexServiceTier
        : null;
    if (pref?.fastMode === true && leadOption?.fastTier) leadTier = leadOption.fastTier;

    try {
      await applyModelChoice(leadModel, leadEffort, leadTier, pair.id);
    } catch {
      return false;
    }
    return true;
  };

  const trimmedQuery = pickerQuery.trim().toLowerCase();
  const isSearching = trimmedQuery !== "";
  const matchesEntry = (entry: PickerEntry<CodexModelOption>) => {
    if (!isSearching) return true;
    const name = entry.option?.name ?? entry.modelId;
    return (
      name.toLowerCase().includes(trimmedQuery) ||
      entry.modelId.toLowerCase().includes(trimmedQuery) ||
      (entry.option?.detail?.toLowerCase().includes(trimmedQuery) ?? false)
    );
  };

  const allEntries: PickerEntry<CodexModelOption>[] = usePins
    ? [...partition.groups.flatMap((g) => g.items), ...partition.ungrouped]
    : models.map((option) => ({ modelId: option.id, option }));
  const visibleEntries: PickerEntry<CodexModelOption>[] = usePins
    ? allEntries
    : partition.ungrouped;
  const recentPair =
    resolveRecentPickerPair(pairs, settings?.lastNewChatPairId) ??
    resolveRecentPickerPair(pairs, settings?.lastHydraPairId);
  const recentModel = resolveRecentPickerModel(visibleEntries, settings?.lastNewChatModel, pickerProvider);

  const totalModelCount =
    partition.groups.reduce((sum, g) => sum + g.items.length, 0) +
    partition.ungrouped.length;

  const filteredPairs = isSearching
    ? pairs.filter((p) => pickerPairMatches(p, pickerQuery, pairTitle(p), pairDetail(p)))
    : pairs;

  const ungroupedSearchHits: PickerEntry<CodexModelOption>[] = isSearching
    ? (() => {
        const hits: PickerEntry<CodexModelOption>[] = models
          .map((m): PickerEntry<CodexModelOption> => ({ modelId: m.id, option: m }))
          .filter(matchesEntry);
        if (selected !== "" && !selectedModel && matchesEntry({ modelId: selected })) {
          hits.unshift({ modelId: selected });
        }
        return hits;
      })()
    : [];

  const groupedShownIds = new Set<string>();
  if (hasUserGroups && isSearching) {
    for (const g of partition.groups) {
      for (const item of g.items) groupedShownIds.add(item.modelId);
    }
    for (const item of partition.ungrouped) groupedShownIds.add(item.modelId);
  }
  const groupedExtraHits: PickerEntry<CodexModelOption>[] =
    hasUserGroups && isSearching
      ? (() => {
          const extra: PickerEntry<CodexModelOption>[] = models
            .filter((m) => !groupedShownIds.has(m.id))
            .map((m): PickerEntry<CodexModelOption> => ({ modelId: m.id, option: m }))
            .filter(matchesEntry);
          if (
            selected !== "" &&
            !selectedModel &&
            !groupedShownIds.has(selected) &&
            matchesEntry({ modelId: selected })
          ) {
            extra.unshift({ modelId: selected });
          }
          return extra;
        })()
      : [];

  // Roving tabIndex keys so Tab jumps column-to-column and Arrows move inside a column.
  const leftKeys: string[] = [];
  if (hasUserGroups) {
    leftKeys.push("all");
    for (const g of partition.groups) leftKeys.push(`group/${g.section.id}`);
    if (partition.ungrouped.length > 0) leftKeys.push("ungrouped");
    if (showsPairs) leftKeys.push("combos");
  } else if (twoColumns) {
    if (!isSearching && recentPair) leftKeys.push(`recent-pair:${recentPair.id}`);
    for (const p of filteredPairs) leftKeys.push(`pair:${p.id}`);
  }
  const preferredLeftKey = hasUserGroups
    ? pickerCategoryKey(activeCategory)
    : activePair
      ? `pair:${activePair.id}`
      : (leftKeys[0] ?? null);
  const resolvedLeftKey =
    activeLeftKey && leftKeys.includes(activeLeftKey)
      ? activeLeftKey
      : preferredLeftKey && leftKeys.includes(preferredLeftKey)
        ? preferredLeftKey
        : (leftKeys[0] ?? null);

  const rightKeys: string[] = [];
  if (hasUserGroups) {
    if (isSearching) {
      for (const g of partition.groups) {
        for (const e of g.items.filter(matchesEntry)) rightKeys.push(`model:${e.modelId}`);
      }
      for (const e of partition.ungrouped.filter(matchesEntry)) rightKeys.push(`model:${e.modelId}`);
      for (const e of groupedExtraHits) rightKeys.push(`model:${e.modelId}`);
      if (showsPairs) {
        for (const p of filteredPairs) rightKeys.push(`pair:${p.id}`);
      }
    } else if (activeCategory.kind === "combos") {
      if (recentPair) rightKeys.push(`recent-pair:${recentPair.id}`);
      for (const p of pairs) rightKeys.push(`pair:${p.id}`);
    } else if (activeCategory.kind === "group") {
      const grp = partition.groups.find((g) => g.section.id === activeCategory.sectionId);
      for (const e of grp?.items ?? []) rightKeys.push(`model:${e.modelId}`);
    } else if (activeCategory.kind === "ungrouped") {
      for (const e of partition.ungrouped) rightKeys.push(`model:${e.modelId}`);
    } else {
      if (recentPair) rightKeys.push(`recent-pair:${recentPair.id}`);
      if (recentModel) rightKeys.push(`recent-model:${recentModel.modelId}`);
      rightKeys.push("model:__default__");
      if (selected !== "" && !selectedModel) rightKeys.push(`model:${selected}`);
      for (const g of partition.groups) {
        for (const e of g.items) rightKeys.push(`model:${e.modelId}`);
      }
      for (const e of partition.ungrouped) rightKeys.push(`model:${e.modelId}`);
    }
  } else {
    if (isSearching) {
      for (const e of ungroupedSearchHits) rightKeys.push(`model:${e.modelId}`);
    } else {
      if (recentModel) rightKeys.push(`recent-model:${recentModel.modelId}`);
      rightKeys.push("model:__default__");
      if (selected !== "" && !selectedModel) rightKeys.push(`model:${selected}`);
      for (const e of visibleEntries) rightKeys.push(`model:${e.modelId}`);
    }
  }
  const preferredRightKey = leadsWithPair
    ? activePair && rightKeys.includes(`pair:${activePair.id}`)
      ? `pair:${activePair.id}`
      : (rightKeys[0] ?? null)
    : selected === ""
      ? rightKeys.includes("model:__default__")
        ? "model:__default__"
        : (rightKeys[0] ?? null)
      : rightKeys.includes(`model:${selected}`)
        ? `model:${selected}`
        : (rightKeys[0] ?? null);
  const resolvedRightKey =
    activeRightKey && rightKeys.includes(activeRightKey)
      ? activeRightKey
      : preferredRightKey && rightKeys.includes(preferredRightKey)
        ? preferredRightKey
        : (rightKeys[0] ?? null);

  const focusItemInCol = (
    col: HTMLDivElement | null,
    which: "first" | "last" | "active",
  ): boolean => {
    if (!col) return false;
    const items = [...col.querySelectorAll<HTMLButtonElement>("[data-pop-item]:not(:disabled)")];
    if (items.length === 0) return false;
    let target: HTMLButtonElement | undefined;
    if (which === "first") target = items[0];
    else if (which === "last") target = items[items.length - 1];
    else target = items.find((el) => el.tabIndex === 0) ?? items[0];
    if (!target) return false;
    const key = target.dataset.popItem ?? null;
    if (col === leftColRef.current) setActiveLeftKey(key);
    else if (col === rightColRef.current) setActiveRightKey(key);
    target.focus();
    target.scrollIntoView?.({ block: "nearest" });
    return true;
  };

  const moveInCol = (col: HTMLDivElement | null, delta: 1 | -1): boolean => {
    if (!col) return false;
    const items = [...col.querySelectorAll<HTMLButtonElement>("[data-pop-item]:not(:disabled)")];
    if (items.length === 0) return false;
    const idx = items.findIndex((el) => el === document.activeElement);
    const nextIdx =
      idx < 0
        ? delta > 0
          ? 0
          : items.length - 1
        : Math.min(Math.max(0, idx + delta), items.length - 1);
    const next = items[nextIdx];
    if (!next) return false;
    const key = next.dataset.popItem ?? null;
    if (col === leftColRef.current) setActiveLeftKey(key);
    else if (col === rightColRef.current) setActiveRightKey(key);
    next.focus();
    next.scrollIntoView?.({ block: "nearest" });
    return true;
  };

  const onPopKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setPopOpen(false);
      focusTrigger();
      return;
    }
    const activeEl = document.activeElement;
    const inSearch = searchRef.current === activeEl;
    const inLeft = !!(leftColRef.current && activeEl && leftColRef.current.contains(activeEl));
    const inRight = !!(rightColRef.current && activeEl && rightColRef.current.contains(activeEl));

    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const delta: 1 | -1 = e.key === "ArrowDown" ? 1 : -1;
      if (inSearch) {
        e.preventDefault();
        const primary = twoColumns && filteredPairs.length > 0 ? leftColRef.current : rightColRef.current;
        if (!focusItemInCol(primary, delta > 0 ? "first" : "last")) {
          focusItemInCol(rightColRef.current, delta > 0 ? "first" : "last");
        }
      } else if (inLeft) {
        e.preventDefault();
        moveInCol(leftColRef.current, delta);
      } else if (inRight) {
        e.preventDefault();
        moveInCol(rightColRef.current, delta);
      }
      return;
    }

    if (e.key === "ArrowRight") {
      if (inSearch && pickerQuery !== "") return;
      if (inSearch || inLeft) {
        if (focusItemInCol(rightColRef.current, "active")) e.preventDefault();
      }
      return;
    }

    if (e.key === "ArrowLeft") {
      if (inSearch && pickerQuery !== "") return;
      if (inSearch || inRight) {
        if (focusItemInCol(leftColRef.current, "active")) e.preventDefault();
      }
      return;
    }

    if (e.key === "Enter" && inSearch) {
      e.preventDefault();
      const firstLeft = twoColumns
        ? leftColRef.current?.querySelector<HTMLButtonElement>("[data-pop-item]:not(:disabled)")
        : null;
      const firstRight =
        rightColRef.current?.querySelector<HTMLButtonElement>("[data-pop-item]:not(:disabled)") ?? null;
      (firstLeft ?? firstRight)?.click();
    }
  };

  const renderPairRow = (pair: HydraPair, isRecent: boolean, col: "left" | "right") => {
    const key = `${isRecent ? "recent-pair" : "pair"}:${pair.id}`;
    const isSel = activePair?.id === pair.id;
    const title = pairTitle(pair);
    const detail = pairDetail(pair);
    const isTabTarget =
      col === "left" ? resolvedLeftKey === key : resolvedRightKey === key;
    return (
      <button
        key={key}
        type="button"
        role="option"
        aria-selected={isSel}
        data-pop-item={key}
        tabIndex={isTabTarget ? 0 : -1}
        className={`model-pop-row model-pop-pair-row${isSel ? " selected" : ""}`}
        title={detail}
        onFocus={() =>
          col === "left" ? setActiveLeftKey(key) : setActiveRightKey(key)
        }
        onClick={() => {
          void choosePair(pair).then((ok) => {
            if (ok) setPopOpen(false);
          });
        }}
      >
        <span className="model-pop-check" aria-hidden="true">
          {isSel ? "✓" : ""}
        </span>
        <span className="model-pop-pair-main">
          <span className="model-pop-name">{title}</span>
          <span className="model-pop-detail">{detail}</span>
        </span>
      </button>
    );
  };

  const renderPopRow = (
    entry: PickerEntry<CodexModelOption>,
    isRecent = false,
    labelOverride?: string,
  ) => {
    const key = `${isRecent ? "recent-model" : "model"}:${entry.modelId}`;
    const isSel = !leadsWithPair && selected === entry.modelId;
    const pref = settings?.modelPreferences?.[prefKey(pickerProvider, entry.modelId)];
    const showsFast = pref?.fastMode === true && !!entry.option?.fastTier;
    return (
      <button
        key={key}
        type="button"
        role="option"
        aria-selected={isSel}
        data-pop-item={key}
        tabIndex={resolvedRightKey === key ? 0 : -1}
        className={`model-pop-row${isSel ? " selected" : ""}`}
        title={entry.option?.detail ? t(entry.option.detail) : undefined}
        onFocus={() => setActiveRightKey(key)}
        onClick={() => {
          void chooseModel(entry.modelId).then((ok) => {
            if (ok) setModelsExpanded(false);
          });
        }}
      >
        <span className="model-pop-check" aria-hidden="true">
          {isSel ? "✓" : ""}
        </span>
        <span className="model-pop-name">
          {labelOverride ?? entry.option?.name ?? entry.modelId}
          {!labelOverride && entry.option?.isDefault ? " ★" : ""}
        </span>
        {showsFast && (
          <span className="model-pop-fast" aria-hidden="true">
            ⚡
          </span>
        )}
      </button>
    );
  };

  const renderSavedSelectedRow = () =>
    selected !== "" && !selectedModel
      ? renderPopRow({ modelId: selected }, false, `${selected} (${t("saved")})`)
      : null;

  const renderDefaultModelRow = () => {
    const key = "model:__default__";
    const isSel = !leadsWithPair && selected === "";
    return (
      <button
        key={key}
        type="button"
        role="option"
        aria-selected={isSel}
        data-pop-item={key}
        tabIndex={resolvedRightKey === key ? 0 : -1}
        className={`model-pop-row${isSel ? " selected" : ""}`}
        onFocus={() => setActiveRightKey(key)}
        onClick={() => {
          void chooseModel(null).then((ok) => {
            if (ok) setModelsExpanded(false);
          });
        }}
      >
        <span className="model-pop-check" aria-hidden="true">
          {isSel ? "✓" : ""}
        </span>
        <span className="model-pop-name">{t("Default (provider decides)")}</span>
      </button>
    );
  };

  const renderPairsColumnBody = () => {
    if (isSearching) {
      if (filteredPairs.length === 0) {
        return <div className="model-pop-empty">{t("No pairs match")}</div>;
      }
      return filteredPairs.map((pair) => renderPairRow(pair, false, "left"));
    }
    return (
      <>
        {recentPair && (
          <div className="model-pop-sec">
            <div className="model-pop-head">{t("Recent")}</div>
            {renderPairRow(recentPair, true, "left")}
          </div>
        )}
        <div className="model-pop-sec">
          <div className="model-pop-head">{t("Pairs")}</div>
          {pairs.map((pair) => renderPairRow(pair, false, "left"))}
        </div>
      </>
    );
  };

  const renderFlatModelsBody = () => {
    if (isSearching) {
      if (ungroupedSearchHits.length === 0) {
        return <div className="model-pop-empty">{t("No models match")}</div>;
      }
      return ungroupedSearchHits.map((entry) =>
        renderPopRow(
          entry,
          false,
          entry.option ? undefined : `${entry.modelId} (${t("saved")})`,
        ),
      );
    }
    return (
      <>
        {recentModel && (
          <div className="model-pop-sec">
            <div className="model-pop-head">{t("Recent")}</div>
            {renderPopRow(recentModel, true)}
          </div>
        )}
        <div className="model-pop-sec">
          {(twoColumns || recentModel) && (
            <div className="model-pop-head">{t("Models")}</div>
          )}
          {renderDefaultModelRow()}
          {renderSavedSelectedRow()}
          {visibleEntries.map((entry) => renderPopRow(entry))}
          {models.length === 0 && (
            <div className="model-pop-empty">
              {catalog === null || catalog.state === "ready"
                ? t("Loading model list…")
                : translateError(t, catalog.reason)}
            </div>
          )}
        </div>
      </>
    );
  };

  const renderPopListBody = () => {
    if (!hasUserGroups) return renderFlatModelsBody();

    if (isSearching) {
      const blocks: { id: string; title: string; items: PickerEntry<CodexModelOption>[] }[] = [];
      for (const g of partition.groups) {
        const hits = g.items.filter(matchesEntry);
        if (hits.length > 0) {
          blocks.push({ id: g.section.id, title: g.section.name, items: hits });
        }
      }
      const ungroupedHits = partition.ungrouped.filter(matchesEntry);
      if (ungroupedHits.length > 0) {
        blocks.push({ id: "ungrouped", title: t("Ungrouped"), items: ungroupedHits });
      }
      if (groupedExtraHits.length > 0) {
        blocks.push({ id: "other-models", title: t("Other models"), items: groupedExtraHits });
      }
      if (blocks.length === 0 && (!showsPairs || filteredPairs.length === 0)) {
        return <div className="model-pop-empty">{t("No models match")}</div>;
      }
      return (
        <>
          {blocks.map((b) => (
            <div key={b.id} className="model-pop-sec">
              <div className="model-pop-head">{b.title}</div>
              {b.items.map((item) =>
                renderPopRow(
                  item,
                  false,
                  item.option ? undefined : `${item.modelId} (${t("saved")})`,
                ),
              )}
            </div>
          ))}
          {showsPairs && filteredPairs.length > 0 && (
            <div key="pairs" className="model-pop-sec">
              <div className="model-pop-head">{t("Pairs")}</div>
              {filteredPairs.map((p) => renderPairRow(p, false, "right"))}
            </div>
          )}
        </>
      );
    }

    if (activeCategory.kind === "combos") {
      if (pairs.length === 0) {
        return <div className="model-pop-empty">{t("No pairs match")}</div>;
      }
      return (
        <>
          {recentPair && (
            <div className="model-pop-sec">
              <div className="model-pop-head">{t("Recent")}</div>
              {renderPairRow(recentPair, true, "right")}
            </div>
          )}
          <div className="model-pop-sec">
            <div className="model-pop-head">{t("Pairs")}</div>
            {pairs.map((p) => renderPairRow(p, false, "right"))}
          </div>
        </>
      );
    }

    if (activeCategory.kind === "group") {
      const grp = partition.groups.find((g) => g.section.id === activeCategory.sectionId);
      const items = grp?.items ?? [];
      if (items.length === 0) {
        return <div className="model-pop-empty">{t("No models in this group")}</div>;
      }
      return items.map((item) => renderPopRow(item));
    }

    if (activeCategory.kind === "ungrouped") {
      if (partition.ungrouped.length === 0) {
        return <div className="model-pop-empty">{t("No models in this group")}</div>;
      }
      return partition.ungrouped.map((item) => renderPopRow(item));
    }

    // "all" category: optional Recent section + Default row + saved-only chosen model + each non-empty group + ungrouped.
    return (
      <>
        {(recentPair || recentModel) && (
          <div className="model-pop-sec">
            <div className="model-pop-head">{t("Recent")}</div>
            {recentPair && renderPairRow(recentPair, true, "right")}
            {recentModel && renderPopRow(recentModel, true)}
          </div>
        )}
        <div className="model-pop-sec">
          {(recentPair || recentModel) && <div className="model-pop-head">{t("Models")}</div>}
          {renderDefaultModelRow()}
          {renderSavedSelectedRow()}
        </div>
        {partition.groups
          .filter((g) => g.items.length > 0)
          .map((g) => (
            <div key={g.section.id} className="model-pop-sec">
              <div className="model-pop-head">{g.section.name}</div>
              {g.items.map((item) => renderPopRow(item))}
            </div>
          ))}
        {partition.ungrouped.length > 0 && (
          <div className="model-pop-sec">
            {partition.groups.some((g) => g.items.length > 0) && (
              <div className="model-pop-head">{t("Ungrouped")}</div>
            )}
            {partition.ungrouped.map((item) => renderPopRow(item))}
          </div>
        )}
      </>
    );
  };

  const popTriggerClass = hasUserGroups ? "model-groups-btn" : "model-picker-btn";
  const currentModelDisplayName = activePair
    ? pairTitle(activePair)
    : selectedModel
      ? selectedModel.name
      : selected !== ""
        ? `${selected} (${t("saved")})`
        : t("Default (provider decides)");
  const popTriggerLabel = currentModelDisplayName;
  const popTriggerAria = hasUserGroups
    ? t("Model groups")
    : twoColumns
      ? t("Pairs & models")
      : t("Browse models");
  const openPopover = (expanded: boolean, source: "model" | "effort") => {
    const triggerEl = source === "effort" ? effortTriggerRef.current : triggerRef.current;
    setPopTrigger(source);
    setOpenAnchor(triggerEl ? rectToAnchor(triggerEl.getBoundingClientRect()) : null);
    refresh();
    setPickerQuery("");
    setActiveLeftKey(null);
    setActiveRightKey(null);
    if (hasUserGroups) {
      setSelectedCategory(
        defaultPickerCategory(partition, selected, {
          leadsWithPair,
          hasPairs: showsPairs,
        }),
      );
    }
    setModelsExpanded(expanded);
    setPopOpen(true);
  };

  const preferredPresetPair =
    pairs.find((pair) => pair.id === settings?.lastHydraPairId) ??
    pairs.find((pair) => pair.id === settings?.lastNewChatPairId) ??
    pairs[0];
  const presetConfigured = activePair !== undefined || preferredPresetPair !== undefined;
  const selectPresetPair = (pair: HydraPair): void => {
    void choosePair(pair);
  };
  const selectSubagentMode = (mode: "same" | "preset" | "adaptive"): void => {
    if (props.readOnly) return;
    if (mode === "preset") {
      if (activePair === undefined) {
        if (preferredPresetPair === undefined) return;
        selectPresetPair(preferredPresetPair);
        return;
      }
    }
    if (mode === "adaptive" && !canSwitchAdaptive) return;
    tryCall("threads:set-subagent-mode", {
      threadId: thread.id,
      mode,
    });
  };
  const setSubagentsOn = (enabled: boolean): void => {
    if (props.readOnly) return;
    const calls: Promise<unknown>[] = [
      callApi("threads:set-hydra", { threadId: thread.id, enabled }),
    ];
    if (enabled && settings?.hydraEnabled === false) {
      calls.unshift(callApi("settings:set", { hydraEnabled: true }));
    }
    for (const call of calls) void call.catch(() => {});
  };
  // v3.5.9: same-model sub-agent effort (per-chat override -> per-model saved -> inherited/tempered).
  const sameModelPinKey = `${pickerProvider}/${selectedModel?.id ?? thread.codexModel ?? "default"}`;
  const chosenSameModelEffort =
    thread.sameModelEfforts?.[sameModelPinKey] ??
    settings?.modelPreferences?.[sameModelPinKey]?.crewEffort ??
    "";
  const effectiveSameModelEffort =
    chosenSameModelEffort && efforts.includes(chosenSameModelEffort)
      ? chosenSameModelEffort
      : efforts.length > 0
        ? hydraHeadsEffort(
            resolvedEffort || (efforts.includes("medium") ? "medium" : undefined),
            efforts,
          )
        : undefined;

  const subagentEffortCaption = !hydraOn || efforts.length === 0
    ? null
    : activePair?.workerEffort
      ? t("The lead's effort · sub-agents run at %@ effort").replace(
          "%@",
          effortTitle(activePair.workerEffort).toLocaleLowerCase(),
        )
      : chosenSameModelEffort && subagentMode === "same"
        ? t("The lead's effort · sub-agents run at %@ effort").replace(
            "%@",
            effortTitle(chosenSameModelEffort).toLocaleLowerCase(),
          )
        : t("The lead's effort · sub-agents keep their own");

  // v3.5.9 ModelEffortButton: lead model + colored effort badge, followed by
  // muted sub-agent model/mode + neutral effort badge and unified tooltip.
  const crewChip: { name: string; effort: string | null; summary: string } | null = !subagentVisible
    ? null
    : subagentMode === "adaptive"
      ? { name: t("Adaptive"), effort: null, summary: t("Adaptive sub-agents") }
      : subagentMode === "preset" && activePair
        ? (() => {
            const workerModelObj = activePair.workerModel
              ? models.find((m) => m.id === activePair.workerModel)
              : undefined;
            const crewName = workerModelObj?.name ?? activePair.workerModel ?? pairTitle(activePair);
            const crewEff = activePair.workerEffort ?? null;
            const effPart = crewEff ? ` · ${t(effortTitle(crewEff))}` : "";
            return {
              name: crewName,
              effort: crewEff,
              summary: `${pairTitle(activePair)} (${crewName}${effPart})`,
            };
          })()
        : {
            name: t("Same-model"),
            effort: effectiveSameModelEffort ?? null,
            summary: effectiveSameModelEffort
              ? `${t("Same-model")} · ${t(effortTitle(effectiveSameModelEffort))}`
              : t("Same-model"),
          };
  const chipAriaLabel = [
    currentModelDisplayName,
    reasoningLabel,
    crewChip?.summary ?? null,
  ]
    .filter((part) => part !== null && part !== "")
    .join(" · ");

  return (
    <div className="model-picker" data-cat={catalog?.state ?? "loading"}>

      <div className="model-pop-wrap" ref={popRef}>
        <button
          ref={triggerRef}
          type="button"
          className={`model-effort-chip ${popTriggerClass}`}
          disabled={!!props.readOnly}
          aria-haspopup="dialog"
          aria-expanded={popOpen}
          aria-label={chipAriaLabel}
          title={chipAriaLabel}
          onKeyDown={(event) => {
            if (event.key === "Escape" && popOpen) event.stopPropagation();
          }}
          onClick={() => {
            if (popOpen) {
              setPopOpen(false);
              return;
            }
            openPopover(false, "model");
          }}
        >
          <span className="me-provider" aria-hidden="true">
            <ChipProviderGlyph size={14} provider={pickerProvider} />
          </span>
          {isFastOn && (
            <span className="me-fast" aria-hidden="true">⚡</span>
          )}
          <span className="me-text me-model">{currentModelDisplayName}</span>
          <ModelEffortBadge
            effort={resolvedEffort || ""}
            label={reasoningLabel}
            className="me-text me-effort"
          />
          {crewChip !== null && (
            <>
              <span className="me-sep" aria-hidden="true">·</span>
              <span className="me-text me-subagent">{crewChip.name}</span>
              {crewChip.effort && (
                <ModelEffortBadge
                  effort={crewChip.effort}
                  label={t(effortTitle(crewChip.effort))}
                  isMuted
                  className="me-crew-effort"
                />
              )}
            </>
          )}
          <span className="chip-chev" aria-hidden="true">▾</span>
        </button>
        {popOpen && anchoredPopoverPortal(
          <div
            ref={dialogRef}
            className={`model-picker-pop${
              !modelsExpanded
                ? " effort-only"
                : hasUserGroups
                  ? ""
                  : twoColumns
                    ? " two-col"
                    : " single-col"
            }`}
            style={anchoredPopoverStyle(dialogPos)}
            role="dialog"
            aria-label={modelsExpanded ? popTriggerAria : t("Reasoning effort")}
            onKeyDown={onPopKeyDown}
          >
            <div
              className="effort-card"
              data-state={modelsExpanded ? "expanded" : "collapsed"}
            >
              <div className="effort-card-head">
                {tierId !== null ? (
                  <button
                    type="button"
                    className={`effort-fast-btn${isFastOn ? " active" : ""}`}
                    disabled={!!props.readOnly}
                    aria-pressed={isFastOn}
                    aria-label={t("Fast mode")}
                    title={isFastOn ? t("Fast mode is on") : t("Fast mode")}
                    onClick={() =>
                      set(
                        thread.codexModel ?? null,
                        thread.codexEffort ?? null,
                        isFastOn ? null : tierId,
                      )
                    }
                  >
                    ⚡
                  </button>
                ) : (
                  <span className="effort-head-spacer" aria-hidden="true" />
                )}
                <button
                  type="button"
                  className="effort-model-btn"
                  aria-expanded={modelsExpanded}
                  aria-label={t("Choose a model")}
                  title={currentModelDisplayName}
                  onClick={() => setModelsExpanded((was) => !was)}
                >
                  <span className="effort-model-name">{currentModelDisplayName}</span>
                  <span
                    className={`effort-model-chev${modelsExpanded ? " open" : ""}`}
                    aria-hidden="true"
                  >
                    {modelsExpanded ? "▾" : "›"}
                  </span>
                </button>
                <span className="effort-head-spacer" aria-hidden="true" />
              </div>

              <div
                className="effort-level-label"
                data-effort-level={
                  resolvedEffort || (catalog?.state === "ready" && selectedModel ? "standard" : "default")
                }
                data-max={isMaxEffort ? "true" : undefined}
                data-fast={isFastOn ? "true" : undefined}
              >
                {reasoningLabel}
              </div>

              {efforts.length > 0 ? (
                <div className="effort-slider-wrap">
                  <div className="effort-slider-track" aria-hidden="true">
                    <div className="effort-slider-bar">
                      <div
                        className={`effort-slider-fill${isMaxEffort ? " max" : ""}${isFastOn ? " fast" : ""}`}
                        style={{
                          width:
                            efforts.length > 1
                              ? `${(resolvedIndex / (efforts.length - 1)) * 100}%`
                              : "100%",
                        }}
                      />
                    </div>
                    <div
                      className="effort-slider-stops"
                      style={{
                        justifyContent: efforts.length === 1 ? "center" : "space-between",
                      }}
                    >
                      {efforts.map((eff, idx) => (
                        <span
                          key={eff}
                          className={`effort-slider-stop${idx <= resolvedIndex ? " active" : ""}`}
                        />
                      ))}
                    </div>
                    <span
                      className="effort-slider-thumb"
                      style={{
                        left:
                          efforts.length > 1
                            ? `calc(9px + (100% - 18px) * ${resolvedIndex / (efforts.length - 1)})`
                            : "50%",
                      }}
                    />
                  </div>
                  <ChromeSlider
                    type="range"
                    className="effort-slider"
                    min={0}
                    max={efforts.length - 1}
                    step={1}
                    value={resolvedIndex}
                    disabled={!!props.readOnly}
                    aria-label={t("Reasoning effort")}
                    aria-valuetext={reasoningLabel}
                    onChange={(e) => {
                      const idx = Number(e.target.value);
                      const nextEffort = efforts[idx];
                      if (nextEffort !== undefined) {
                        set(
                          thread.codexModel ?? null,
                          nextEffort,
                          thread.codexServiceTier ?? null,
                        );
                      }
                    }}
                  />
                </div>
              ) : (
                <div className="effort-single-note">
                  {catalog === null
                    ? t("Loading model list…")
                    : catalog.state !== "ready"
                      ? translateError(t, catalog.reason)
                      : selectedModel
                        ? t("This model has one reasoning level.")
                        : t("Applies to the next turn")}
                </div>
              )}
              {subagentControlsVisible && (
                <div className="subagent-card-section">
                  <div className="subagent-section-head">
                    <span className="subagent-section-title">{t("Sub-agents")}</span>
                    {settings?.hydraDefaultEnabled !== false && (
                      <span className="subagent-default-note">{t("on by default")}</span>
                    )}
                    <ChromeSwitch
                      className="subagent-section-switch"
                      checked={hydraOn}
                      disabled={!!props.readOnly}
                      aria-label={t("Sub-agents")}
                      onChange={setSubagentsOn}
                    />
                  </div>
                  {hydraOn && (
                    <div className="subagent-choice-list">
                      <SubagentChoiceRow
                        mode="same"
                        title={t("Same-model sub-agents")}
                        detail={t("This model splits the work and hands parts to sub-agents running the same model.")}
                        selected={subagentMode === "same"}
                        enabled={!props.readOnly && !adaptiveSwitchLocked}
                        onSelect={() => selectSubagentMode("same")}
                        footer={
                          subagentMode === "same" && efforts.length > 0 ? (
                            <div className="subagent-effort-picker">
                              <span className="subagent-effort-label">{t("Sub-agent effort")}</span>
                              <ChromeSelect
                                className="subagent-effort-select"
                                aria-label={t("Sub-agent effort")}
                                value={chosenSameModelEffort}
                                disabled={!!props.readOnly}
                                onChange={(e) =>
                                  tryCall("threads:set-same-model-effort", {
                                    threadId: thread.id,
                                    effort: e.target.value || null,
                                  })
                                }
                              >
                                <option value="">{t("Auto")}</option>
                                {efforts.map((eff) => (
                                  <option key={eff} value={eff}>
                                    {t(effortTitle(eff))}
                                  </option>
                                ))}
                              </ChromeSelect>
                            </div>
                          ) : undefined
                        }
                      />
                      <SubagentChoiceRow
                        mode="preset"
                        title={t("Preset sub-agents")}
                        detail={
                          !presetConfigured
                            ? t("Set up combos in Settings › Sub-agent Modes.")
                            : activePair !== undefined
                              ? `${t("A saved lead and sub-agent combo; sub-agents run the combo's models.")} ${pairTitle(activePair)}`
                              : t("A saved lead and sub-agent combo; sub-agents run the combo's models.")
                        }
                        selected={subagentMode === "preset"}
                        enabled={!props.readOnly && presetConfigured && !adaptiveSwitchLocked}
                        onSelect={() => selectSubagentMode("preset")}
                      />
                      <SubagentChoiceRow
                        mode="adaptive"
                        title={t("Adaptive sub-agents")}
                        detail={
                          canSwitchAdaptive
                            ? t("The lead splits the work into roles and matches each to a model across providers.")
                            : t("Switch when no sub-agents are at work.")
                        }
                        selected={subagentMode === "adaptive"}
                        enabled={!props.readOnly && canSwitchAdaptive}
                        onSelect={() => selectSubagentMode("adaptive")}
                        footer={
                          subagentMode === "adaptive" ? (
                            <div
                              className="subagent-auto-row"
                              title={t("Adaptive heads go out at once; off, each role's model is confirmed first.")}
                            >
                              <span>{t("Auto-dispatch")}</span>
                              <ChromeSwitch
                                checked={settings?.chimeraAutoDispatch === true}
                                disabled={!!props.readOnly}
                                aria-label={t("Auto-dispatch")}
                                onChange={(next) =>
                                  tryCall("settings:set", { chimeraAutoDispatch: next })
                                }
                              />
                            </div>
                          ) : undefined
                        }
                      />
                      {subagentEffortCaption !== null && (
                        <div className="subagent-effort-caption">{subagentEffortCaption}</div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>

            {modelsExpanded && <div className="effort-divider" />}
            {modelsExpanded && (
              <>
            <div className="model-pop-search-row">
              <button
                type="button"
                className="model-pop-back"
                aria-label={t("Back")}
                title={t("Back")}
                onClick={() => setModelsExpanded(false)}
              >
                ‹
              </button>
              <ChromeTextInput
                ref={searchRef}
                type="search"
                className="model-pop-search"
                placeholder={t("Search models")}
                aria-label={t("Search models")}
                value={pickerQuery}
                onChange={(e) => setPickerQuery(e.target.value)}
              />
              {pickerQuery !== "" && (
                <button
                  type="button"
                  className="model-pop-clear"
                  aria-label={t("Clear search")}
                  title={t("Clear search")}
                  onClick={() => {
                    setPickerQuery("");
                    searchRef.current?.focus({ preventScroll: true });
                  }}
                >
                  ×
                </button>
              )}
            </div>
            {hasUserGroups ? (
              <div className="model-pop-cols">
                <div
                  ref={leftColRef}
                  className={`model-pop-rail${isSearching ? " disabled" : ""}`}
                  aria-label={t("Model groups")}
                >
                  <button
                    type="button"
                    disabled={isSearching}
                    data-picker-cat="all"
                    data-pop-item="all"
                    tabIndex={resolvedLeftKey === "all" ? 0 : -1}
                    className={`model-pop-cat${pickerCategoryKey(activeCategory) === "all" ? " active" : ""}`}
                    onFocus={() => setActiveLeftKey("all")}
                    onClick={() => setSelectedCategory({ kind: "all" })}
                  >
                    <span className="model-pop-cat-name">{t("All")}</span>
                    <span className="model-pop-cat-count">{totalModelCount}</span>
                  </button>
                  {partition.groups.map((g) => {
                    const key = `group/${g.section.id}`;
                    return (
                      <button
                        key={g.section.id}
                        type="button"
                        disabled={isSearching}
                        data-picker-cat={key}
                        data-pop-item={key}
                        tabIndex={resolvedLeftKey === key ? 0 : -1}
                        className={`model-pop-cat${pickerCategoryKey(activeCategory) === key ? " active" : ""}`}
                        onFocus={() => setActiveLeftKey(key)}
                        onClick={() =>
                          setSelectedCategory({ kind: "group", sectionId: g.section.id })
                        }
                      >
                        <span className="model-pop-cat-name">{g.section.name}</span>
                        <span className="model-pop-cat-count">{g.items.length}</span>
                      </button>
                    );
                  })}
                  {partition.ungrouped.length > 0 && (
                    <button
                      type="button"
                      disabled={isSearching}
                      data-picker-cat="ungrouped"
                      data-pop-item="ungrouped"
                      tabIndex={resolvedLeftKey === "ungrouped" ? 0 : -1}
                      className={`model-pop-cat${pickerCategoryKey(activeCategory) === "ungrouped" ? " active" : ""}`}
                      onFocus={() => setActiveLeftKey("ungrouped")}
                      onClick={() => setSelectedCategory({ kind: "ungrouped" })}
                    >
                      <span className="model-pop-cat-name">{t("Ungrouped")}</span>
                      <span className="model-pop-cat-count">{partition.ungrouped.length}</span>
                    </button>
                  )}
                  {showsPairs && (
                    <button
                      type="button"
                      disabled={isSearching}
                      data-picker-cat="combos"
                      data-pop-item="combos"
                      tabIndex={resolvedLeftKey === "combos" ? 0 : -1}
                      className={`model-pop-cat${pickerCategoryKey(activeCategory) === "combos" ? " active" : ""}`}
                      onFocus={() => setActiveLeftKey("combos")}
                      onClick={() => setSelectedCategory({ kind: "combos" })}
                    >
                      <span className="model-pop-cat-name">{t("Pairs")}</span>
                      <span className="model-pop-cat-count">{pairs.length}</span>
                    </button>
                  )}
                </div>
                <div
                  ref={rightColRef}
                  className="model-pop-list"
                  role="listbox"
                  aria-label={
                    activeCategory.kind === "combos" && !isSearching ? t("Pairs") : t("Models")
                  }
                >
                  {renderPopListBody()}
                </div>
              </div>
            ) : twoColumns ? (
              <div className="model-pop-cols two-col">
                <div
                  ref={leftColRef}
                  className="model-pop-pairs-col"
                  role="listbox"
                  aria-label={t("Pairs")}
                >
                  {renderPairsColumnBody()}
                </div>
                <div
                  ref={rightColRef}
                  className="model-pop-list"
                  role="listbox"
                  aria-label={t("Models")}
                >
                  {renderPopListBody()}
                </div>
              </div>
            ) : (
              <div className="model-pop-cols single-col">
                <div
                  ref={rightColRef}
                  className="model-pop-list"
                  role="listbox"
                  aria-label={t("Models")}
                >
                  {renderPopListBody()}
                </div>
              </div>
            )}
              </>
            )}
            {(() => {
              const singleNoteShown = !modelsExpanded && !(efforts.length >= 2);
              const footerText =
                catalog === null
                  ? t("Loading model list…")
                  : catalog.state === "pending" || catalog.state === "unavailable"
                    ? translateError(t, catalog.reason)
                    : catalog.state === "unsupported"
                      ? translateError(t, catalog.reason)
                      : reported
                        ? `${t("Provider reports")}: ${reported}`
                        : t("Applies to the next turn");
              if (singleNoteShown && !reported && catalog?.state === "ready" && !selectedModel) {
                return null;
              }
              return (
                <div className="model-pop-footer">
                  <span className="model-note">{footerText}</span>
                </div>
              );
            })()}
          </div>
        )}
      </div>

    </div>
  );
}
