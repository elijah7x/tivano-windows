// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-21.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-27 Settings › Sub-agent Modes. Ported from Tivano for macOS v3.4.0
// (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/App/Views/Settings/HydraSettingsPage.swift
//   Tivano/App/Views/Settings/ComboSettingsSection.swift
//   Tivano/App/Views/Settings/HydraCookbookPanel.swift
//   Tivano/App/Views/Settings/ChimeraPresetsSection.swift
//   Tivano/App/Views/Settings/SubagentModesIntroCard.swift
// SwiftUI/AppKit popovers, picker buttons, drag feedback and SF Symbols are
// translated to the shared Windows chrome controls and DOM/CSS counterparts.

import { useEffect, useMemo, useRef, useState } from "react";
import { InfoHover } from "./InfoHover";
import { HydraInfo } from "./HydraInfo";
import { HydraAdaptiveRoles } from "./HydraAdaptiveRoles";
import { SubagentModesIntroCard } from "./SubagentModesIntroCard";
import { CheckmarkSealIcon } from "./StatusIcons";
import type { Settings } from "../../shared/types";
import {
  HYDRA_REVIEW_DEFAULT_FIRST,
  HYDRA_REVIEW_PROVIDERS,
  hydraReviewEffortTitle,
  type HydraReviewChoice,
} from "../../shared/hydraReview";
import {
  HYDRA_CONCURRENCY_TIER_DETAILS,
  HYDRA_CONCURRENCY_TIER_TITLES,
  HYDRA_CONCURRENCY_TIERS,
  HYDRA_RECIPES,
  clampedHydraCap,
  hydraConcurrencyTierFromLegacyMaxHeads,
  hydraEffectiveConcurrencyTier,
  hydraPairConcurrencyTier,
  hydraProviderName,
  isPairAdded,
  newHydraPair,
  pairCustomName,
  pairEffortsPhrase,
  pairHeadsProvider,
  pairSendsHeadsElsewhere,
  recipeMissingProvider,
  resolveRecipe,
  type HydraCatalog,
  type HydraConcurrencyTier,
  type HydraPair,
  type HydraRecipeCategory,
} from "../../shared/hydra";
import { useT } from "../locale";
import { api, tryCall } from "../client";
import { anchoredPopoverStyle, useAnchoredPopover } from "../useAnchoredPopover";
import {
  ChromeButton,
  ChromeCard,
  ChromeRow,
  ChromeRowDivider,
  ChromeSelect,
  ChromeSwitch,
  ChromeTextInput,
  ChromeVisualPicker,
} from "./ChromeControls";

type T = (key: string, ...vars: string[]) => string;

interface CatalogProvider {
  id: string;
  label: string;
  ready: boolean;
  models: { id: string; name: string; efforts: string[] }[];
  defaultModel?: string | undefined;
}
interface HydraCatalogView {
  providers: CatalogProvider[];
}

const effortTitle = hydraReviewEffortTitle;

const TILT_DETAIL: Record<NonNullable<Settings["hydraTilt"]>, string> = {
  restrained:
    "The lead does most of the work and sends sub-agents only the parts too big for one context: audits, broad research, several parallel pieces. Steadiest quality; the lead model does the most work.",
  active:
    "The lead hands sub-agents any self-contained part that takes more than a few steps and keeps short or judgement-heavy work. A balance between quality and how much the lead model does.",
  aggressive:
    "Sub-agents take nearly every part the lead can brief; the lead plans, integrates and checks. The least work for the lead model; with weaker sub-agent models, quality can drop slightly.",
};

function allEfforts(models: { efforts: string[] }[]): string[] {
  // Frozen SubagentEditor.allEfforts: keep the provider/catalog order,
  // deduplicating rather than re-sorting by strength.
  const seen: string[] = [];
  for (const model of models) {
    for (const effort of model.efforts) if (!seen.includes(effort)) seen.push(effort);
  }
  return seen;
}

function providerLabel(providers: CatalogProvider[], id: string): string {
  return providers.find((p) => p.id === id)?.label ?? hydraProviderName(id);
}

function modelName(
  providers: CatalogProvider[],
  providerId: string,
  modelId: string | undefined,
): string | undefined {
  if (!modelId) return undefined;
  const p = providers.find((x) => x.id === providerId);
  return p?.models.find((m) => m.id === modelId)?.name ?? modelId;
}

/** Frozen HydraPairSummary.modelsTitle — "Fable + Opus", "Any X model +
 *  itself". */
function modelsTitle(t: T, pair: HydraPair, providers: CatalogProvider[]): string {
  const lead =
    modelName(providers, pair.provider, pair.orchestratorModel) ??
    t("Any %@ model", providerLabel(providers, pair.provider));
  const worker =
    modelName(providers, pairHeadsProvider(pair), pair.workerModel) ??
    (pairSendsHeadsElsewhere(pair)
      ? providerLabel(providers, pairHeadsProvider(pair))
      : undefined);
  return worker === undefined ? t("%@ + itself", lead) : `${lead} + ${worker}`;
}

function tierLabel(t: T, tier: HydraConcurrencyTier): string {
  return t(HYDRA_CONCURRENCY_TIER_TITLES[tier]);
}

/** Frozen row summary — `Lead: model - effort | Sub-agent: model - effort - tier`,
 *  with unavailable foreign sub-agents called out honestly. */
function pairSummary(
  t: T,
  pair: HydraPair,
  providers: CatalogProvider[],
  pageTier: HydraConcurrencyTier,
): string {
  const leadModel =
    modelName(providers, pair.provider, pair.orchestratorModel) ?? t("Chat's model");
  const leadEffort = pair.orchestratorEffort
    ? t(effortTitle(pair.orchestratorEffort))
    : t("Default");
  const headsElsewhere = pairSendsHeadsElsewhere(pair);
  const headModel =
    modelName(providers, pairHeadsProvider(pair), pair.workerModel) ??
    (headsElsewhere
      ? t("%@'s default", providerLabel(providers, pairHeadsProvider(pair)))
      : t("Same as the chat"));
  const headEffort = pair.workerEffort
    ? t(effortTitle(pair.workerEffort))
    : t("Automatic");
  const effectiveTier = hydraEffectiveConcurrencyTier(pair, pageTier);
  let line = t(
    "Lead: %@ - %@ | Sub-agent: %@ - %@ - %@",
    leadModel,
    leadEffort,
    headModel,
    headEffort,
    tierLabel(t, effectiveTier),
  );
  const headsReady =
    !headsElsewhere ||
    providers.some((p) => p.id === pairHeadsProvider(pair) && p.ready);
  if (!headsReady) {
    line += ` · ${t(
      "%@ is not set up, sub-agents stay on %@",
      providerLabel(providers, pairHeadsProvider(pair)),
      providerLabel(providers, pair.provider),
    )}`;
  }
  return line;
}

function effortPhraseText(t: T, pair: HydraPair): string | undefined {
  const phrase = pairEffortsPhrase(pair, (e) => t(effortTitle(e)));
  switch (phrase.kind) {
    case "same":
      return t("%@ effort", phrase.lead!);
    case "split":
      return t("Lead %@, sub-agents %@ effort", phrase.lead!.toLowerCase(), phrase.heads!.toLowerCase());
    case "lead":
      return t("Lead %@ effort", phrase.lead!.toLowerCase());
    case "heads":
      return t("Sub-agents %@ effort", phrase.heads!.toLowerCase());
    default:
      return undefined;
  }
}

function concurrencySelect(
  t: T,
  value: HydraConcurrencyTier,
  onChange: (tier: HydraConcurrencyTier) => void,
  aria: string,
): React.JSX.Element {
  return (
    <ChromeSelect
      className="model-select hydra-concurrency-select"
      aria-label={t(aria)}
      value={value}
      onChange={(e) => onChange(e.target.value as HydraConcurrencyTier)}
    >
      {HYDRA_CONCURRENCY_TIERS.map((tier) => (
        <option key={tier} value={tier}>
          {tierLabel(t, tier)}
        </option>
      ))}
    </ChromeSelect>
  );
}

function clonePair(pair: HydraPair): HydraPair {
  return { ...pair, headProfiles: pair.headProfiles.map((p) => ({ ...p })) };
}

/** Frozen HydraPairEditor. Every control writes straight to the pair; this
 *  Windows translation renders the same popover content in the row's anchored
 *  inline editing surface. Legacy head profiles remain stored but are no
 *  longer editable here, matching v3.4.0's withdrawal of profile routing. */
export function PairEditor(props: {
  pair: HydraPair;
  providers: CatalogProvider[];
  onChange: (pair: HydraPair) => void;
  onClose?: (() => void) | undefined;
}): React.JSX.Element {
  const t = useT();
  const [draft, setDraft] = useState<HydraPair>(() => clonePair(props.pair));
  useEffect(() => setDraft(clonePair(props.pair)), [props.pair]);
  const { providers } = props;
  const update = (fn: (pair: HydraPair) => void): void => {
    const next = clonePair(draft);
    fn(next);
    setDraft(next);
    props.onChange(next);
  };

  const readyProviders = providers.filter((p) => p.ready);
  const providerOptions = readyProviders.some((p) => p.id === draft.provider)
    ? readyProviders
    : [...readyProviders, ...providers.filter((p) => p.id === draft.provider)];
  const headsElsewhere = pairSendsHeadsElsewhere(draft);
  const headsProvider = pairHeadsProvider(draft);
  const headsProviderOptions = readyProviders.some((p) => p.id === headsProvider)
    ? readyProviders
    : [...readyProviders, ...providers.filter((p) => p.id === headsProvider)];
  const modelsFor = (id: string) => providers.find((p) => p.id === id)?.models ?? [];
  const leadModels = modelsFor(draft.provider);
  const headModels = modelsFor(headsProvider);
  const leadModelOption = leadModels.find((m) => m.id === draft.orchestratorModel);
  const workerModelOption = headModels.find((m) => m.id === draft.workerModel);
  const leadEfforts = leadModelOption?.efforts.length
    ? leadModelOption.efforts
    : allEfforts(leadModels);
  const headsDefaultModel = providers
    .find((p) => p.id === headsProvider)
    ?.defaultModel;
  const headsDefaultEfforts = headModels.find((m) => m.id === headsDefaultModel)?.efforts;
  const workerFallbackEfforts = headsElsewhere
    ? headsDefaultEfforts?.length
      ? headsDefaultEfforts
      : allEfforts(headModels)
    : leadEfforts;
  const workerEfforts = workerModelOption
    ? workerModelOption.efforts
    : draft.workerModel !== undefined
      ? []
      : workerFallbackEfforts;

  const modelSelect = (
    value: string | undefined,
    models: { id: string; name: string; efforts: string[] }[],
    emptyLabel: string,
    onPick: (id: string | undefined) => void,
    aria: string,
  ) => (
    <ChromeSelect
      className="model-select hydra-model-choice"
      aria-label={t(aria)}
      value={value ?? ""}
      onChange={(e) => onPick(e.target.value === "" ? undefined : e.target.value)}
    >
      <option value="">{emptyLabel}</option>
      {value !== undefined && !models.some((m) => m.id === value) && (
        <option value={value}>{`${value} (${t("saved")})`}</option>
      )}
      {models.map((m) => (
        <option key={m.id} value={m.id}>
          {m.name}
        </option>
      ))}
    </ChromeSelect>
  );

  const effortSelect = (
    value: string | undefined,
    efforts: string[],
    emptyLabel: string,
    onPick: (id: string | undefined) => void,
    aria: string,
  ) => (
    <ChromeSelect
      className="effort-select"
      aria-label={t(aria)}
      value={value ?? ""}
      disabled={efforts.length === 0 && value === undefined}
      onChange={(e) => onPick(e.target.value === "" ? undefined : e.target.value)}
    >
      <option value="">{emptyLabel}</option>
      {value !== undefined && !efforts.includes(value) && (
        <option value={value}>{`${t(effortTitle(value))} (${t("saved")})`}</option>
      )}
      {efforts.map((e) => (
        <option key={e} value={e}>
          {t(effortTitle(e))}
        </option>
      ))}
    </ChromeSelect>
  );

  return (
    <div className="hydra-editor hydra-pair-editor" data-testid="hydra-pair-editor">
      <label className="wt-field hydra-combo-name">
        <ChromeTextInput
          className="wt-input"
          value={draft.name ?? ""}
          placeholder={modelsTitle(t, draft, providers)}
          spellCheck={false}
          aria-label={t("Combo name")}
          onChange={(e) =>
            update((d) => {
              if (e.target.value === "") delete d.name;
              else d.name = e.target.value;
            })
          }
        />
        <span>{t("Shown in the model picker and the composer")}</span>
      </label>

      <label className="wt-field hydra-heads-note">
        <ChromeTextInput
          className="wt-input"
          value={draft.headsNote ?? ""}
          placeholder={t("What the sub-agents are good at")}
          spellCheck={false}
          aria-label={t("What the sub-agents are good at")}
          onChange={(e) =>
            update((d) => {
              if (e.target.value.trim() === "") delete d.headsNote;
              else d.headsNote = e.target.value;
            })
          }
        />
        <span>
          {t("The lead is told this, so it sends this kind of work to the sub-agents. For example: fast, for mechanical edits; or front-end.")}
        </span>
      </label>

      <div className="hydra-editor-grid">
        <span className="hydra-editor-side">{t("Lead")}</span>
        <label className="wt-field">
          <span>{t("Provider")}</span>
          <ChromeSelect
            className="model-select"
            aria-label={t("Lead provider")}
            value={draft.provider}
            onChange={(e) =>
              update((d) => {
                const id = e.target.value;
                if (d.provider === id) return;
                d.provider = id;
                delete d.orchestratorModel;
                delete d.orchestratorEffort;
                if (d.workerProvider === undefined) {
                  delete d.workerModel;
                  delete d.workerEffort;
                } else if (d.workerProvider === id) {
                  delete d.workerProvider;
                }
              })
            }
          >
            {providerOptions.map((p) => (
              <option key={p.id} value={p.id}>{p.label}</option>
            ))}
          </ChromeSelect>
        </label>
        <label className="wt-field">
          <span>{t("Model")}</span>
          {modelSelect(
            draft.orchestratorModel,
            leadModels,
            t("Chat's model"),
            (id) =>
              update((d) => {
                if (id === undefined) delete d.orchestratorModel;
                else d.orchestratorModel = id;
                if (d.orchestratorEffort) {
                  const option = leadModels.find((m) => m.id === id);
                  if (option && !option.efforts.includes(d.orchestratorEffort)) {
                    delete d.orchestratorEffort;
                  }
                }
              }),
            "Lead model",
          )}
        </label>
        {leadEfforts.length > 0 && (
          <label className="wt-field">
            <span>{t("Effort")}</span>
            {effortSelect(
              draft.orchestratorEffort,
              leadEfforts,
              t("Chat's effort"),
              (id) =>
                update((d) => {
                  if (id === undefined) delete d.orchestratorEffort;
                  else d.orchestratorEffort = id;
                }),
              "Lead effort",
            )}
          </label>
        )}

        <span className="hydra-editor-side">{t("Sub-agents")}</span>
        <label className="wt-field">
          <span>{t("Provider")}</span>
          <ChromeSelect
            className="model-select"
            aria-label={t("Sub-agents provider")}
            value={headsElsewhere ? draft.workerProvider : ""}
            onChange={(e) =>
              update((d) => {
                const chosen =
                  e.target.value === "" || e.target.value === d.provider
                    ? undefined
                    : e.target.value;
                if (d.workerProvider === chosen) return;
                d.workerProvider = chosen;
                delete d.workerModel;
                delete d.workerEffort;
              })
            }
          >
            <option value="">{t("Same as the lead")}</option>
            {headsProviderOptions
              .filter((p) => p.id !== draft.provider)
              .map((p) => (
                <option key={p.id} value={p.id}>{p.label}</option>
              ))}
          </ChromeSelect>
        </label>
        <label className="wt-field">
          <span>{t("Model")}</span>
          {modelSelect(
            draft.workerModel,
            headModels,
            headsElsewhere
              ? t("%@'s default", providerLabel(providers, headsProvider))
              : t("Same as the chat"),
            (id) =>
              update((d) => {
                if (id === undefined) delete d.workerModel;
                else d.workerModel = id;
                if (d.workerEffort) {
                  const option = headModels.find((m) => m.id === id);
                  if (option && !option.efforts.includes(d.workerEffort)) {
                    delete d.workerEffort;
                  }
                }
              }),
            "Sub-agents model",
          )}
        </label>
        {workerEfforts.length > 0 && (
          <label className="wt-field">
            <span>{t("Effort")}</span>
            {effortSelect(
              draft.workerEffort,
              workerEfforts,
              t("Automatic"),
              (id) =>
                update((d) => {
                  if (id === undefined) delete d.workerEffort;
                  else d.workerEffort = id;
                }),
              "Sub-agents effort",
            )}
          </label>
        )}
        <label className="wt-field">
          <span>{t("Concurrent sub-agents")}</span>
          {concurrencySelect(
            t,
            hydraPairConcurrencyTier(draft),
            (tier) =>
              update((d) => {
                d.concurrencyTier = tier;
                delete d.maxHeads;
              }),
            "Concurrent sub-agents",
          )}
        </label>
      </div>
      {props.onClose && (
        <div className="choice-row hydra-editor-actions">
          <span className="hydra-flex-spacer" />
          <ChromeButton onClick={props.onClose}>{t("Done")}</ChromeButton>
        </div>
      )}
    </div>
  );
}

const RECIPE_CATEGORY_ORDER: readonly HydraRecipeCategory[] = ["hardest", "everyday", "fast"];
const RECIPE_CATEGORY_TITLE: Record<HydraRecipeCategory, string> = {
  hardest: "For the hardest problems",
  everyday: "Everyday work",
  fast: "When speed and cost matter",
};

function CookbookPopover(props: {
  providers: CatalogProvider[];
  pairs: HydraPair[];
  anchorRef: React.RefObject<HTMLElement | null>;
  onAdd: (pair: HydraPair) => void;
}): React.JSX.Element {
  const t = useT();
  const catalogView: HydraCatalog = {
    isReady: (p) => props.providers.some((x) => x.id === p && x.ready),
    models: (p) => props.providers.find((x) => x.id === p)?.models ?? [],
    defaultModel: (p) => props.providers.find((x) => x.id === p)?.defaultModel,
    displayName: (p) => providerLabel(props.providers, p),
  };
  const ready = HYDRA_RECIPES.map((recipe) => ({
    recipe,
    pair: resolveRecipe(recipe, catalogView),
  })).filter(
    (e): e is { recipe: (typeof HYDRA_RECIPES)[number]; pair: HydraPair } =>
      e.pair !== undefined,
  );
  const waiting = HYDRA_RECIPES.map((recipe) => ({
    recipe,
    missing: recipeMissingProvider(recipe, catalogView),
  })).filter(
    (e): e is { recipe: (typeof HYDRA_RECIPES)[number]; missing: string } =>
      e.missing !== undefined,
  );
  const [scrollContainer, setScrollContainer] = useState<HTMLElement | null>(null);
  useEffect(() => {
    const anchor = props.anchorRef.current;
    setScrollContainer(
      anchor && typeof anchor.closest === "function"
        ? anchor.closest<HTMLElement>(".settings-pane")
        : null,
    );
  }, [props.anchorRef]);
  const { popRef, position } = useAnchoredPopover<HTMLDivElement>({
    open: true,
    targetKey: "hydra-cookbook",
    anchorRef: props.anchorRef,
    estimatedSize: { width: 460, height: 540 },
    preferredSide: "bottom",
    align: "end",
    constrainSideHeight: true,
    gap: 8,
    maxWidth: 460,
    maxHeight: 540,
    scrollContainer,
    layoutKey: `${ready.length}:${waiting.length}:${props.pairs.length}`,
  });

  const recipeRow = (
    recipe: (typeof HYDRA_RECIPES)[number],
    pair: HydraPair | undefined,
    missing: string | undefined,
  ) => {
    const displayPair = pair;
    const name = displayPair
      ? pairCustomName(displayPair) ?? modelsTitle(t, displayPair, props.providers)
      : t(recipe.title);
    const providersLine = displayPair && pairSendsHeadsElsewhere(displayPair)
      ? t(
          "%@ lead, %@ sub-agents",
          providerLabel(props.providers, displayPair.provider),
          providerLabel(props.providers, pairHeadsProvider(displayPair)),
        )
      : undefined;
    const efforts = displayPair ? effortPhraseText(t, displayPair) : undefined;
    const detail = missing
      ? t("Set up %@ to add this combo.", providerLabel(props.providers, missing))
      : [providersLine, efforts].filter((x): x is string => x !== undefined).join(" · ");
    const added = displayPair ? isPairAdded(displayPair, props.pairs) : false;
    return (
      <div className={`cook-row${missing ? " cook-waiting" : ""}`} key={recipe.id} data-recipe={recipe.id}>
        <span className="cook-provs" aria-hidden="true">
          <span className="cook-prov">{providerLabel(props.providers, displayPair?.provider ?? recipe.lead.providers[0]!)}</span>
          <span className="cook-prov">{providerLabel(props.providers, displayPair ? pairHeadsProvider(displayPair) : recipe.heads.providers[0]!)}</span>
        </span>
        <span className="cook-main">
          <span className="cook-name">{name}</span>
          <span className="cook-tag">{t(recipe.tagline)}</span>
          {detail !== "" && <span className="cook-detail">{detail}</span>}
        </span>
        {displayPair && (added ? (
          <span className="cook-added">✓ {t("Added")}</span>
        ) : (
          <ChromeButton size="compact" prominent className="cook-add" onClick={() => props.onAdd(displayPair)}>
            {t("Add")}
          </ChromeButton>
        ))}
      </div>
    );
  };

  return (
    <div
      ref={popRef}
      className="cook-pop"
      role="dialog"
      aria-label={t("Suggested combos")}
      style={anchoredPopoverStyle(position)}
    >
      <div className="cook-head">
        <span className="cook-title">{t("Suggested combos")}</span>
        <span className="cook-hint">{t("Add a suggested combo to your model picker.")}</span>
      </div>
      <div className="cook-list">
        {ready.length === 0 && (
          <p className="codex-note cook-empty">
            {t("Set up a provider in Settings › Provider management, and its models bring their combos here.")}
          </p>
        )}
        {RECIPE_CATEGORY_ORDER.map((category) => {
          const rows = ready.filter(({ recipe }) => recipe.category === category);
          if (rows.length === 0) return null;
          return (
            <div key={category} className="cook-category">
              <div className="cook-section-head">{t(RECIPE_CATEGORY_TITLE[category])}</div>
              {rows.map(({ recipe, pair }) => recipeRow(recipe, pair, undefined))}
            </div>
          );
        })}
        {waiting.length > 0 && (
          <div className="cook-category">
            <div className="cook-section-head">{t("Needs a provider")}</div>
            {waiting.map(({ recipe, missing }) => recipeRow(recipe, undefined, missing))}
          </div>
        )}
      </div>
    </div>
  );
}

function ToggleRow(props: {
  title: string;
  detail: string;
  on: boolean;
  onFlip: (next: boolean) => void;
  blockedBy?: string | undefined;
}): React.JSX.Element {
  const t = useT();
  return (
    <ChromeRow
      className="hydra-toggle"
      title={t(props.title)}
      detail={t(props.blockedBy ?? props.detail)}
      control={
        <ChromeSwitch
          aria-label={t(props.title)}
          checked={props.on}
          disabled={!!props.blockedBy}
          onChange={props.onFlip}
        />
      }
    />
  );
}

function WorkDirectoryPreview(props: { own: boolean }): React.JSX.Element {
  return (
    <span className={`hydra-visual-thumb ${props.own ? "hydra-visual-own" : "hydra-visual-shared"}`} aria-hidden="true">
      <span className="hydra-visual-folder" />
      {props.own && <span className="hydra-visual-copy" />}
    </span>
  );
}

function PanelContentPreview(props: { steps: boolean }): React.JSX.Element {
  return (
    <span className={`hydra-visual-thumb ${props.steps ? "hydra-visual-steps" : "hydra-visual-progress"}`} aria-hidden="true">
      {props.steps ? (
        <>
          <span className="hydra-visual-step-row" />
          <span className="hydra-visual-step-row short" />
          <span className="hydra-visual-step-row" />
        </>
      ) : (
        <>
          <span className="hydra-visual-bar a" />
          <span className="hydra-visual-bar b" />
          <span className="hydra-visual-bar c" />
        </>
      )}
    </span>
  );
}

function reviewChoiceSummary(
  t: T,
  providers: CatalogProvider[],
  choice: HydraReviewChoice | undefined,
): string {
  if (!choice?.provider) return t("Off");
  const provider = providers.find((p) => p.id === choice.provider);
  const model = choice.model
    ? provider?.models.find((m) => m.id === choice.model)?.name ?? choice.model
    : t("%@'s default", provider?.label ?? hydraProviderName(choice.provider));
  const effort = choice.effort ? t(effortTitle(choice.effort)) : t("Default");
  return `${model} · ${effort}`;
}

function ReviewEditor(props: {
  settings: Settings;
  providers: CatalogProvider[];
}): React.JSX.Element {
  const t = useT();
  const slots = [
    ["hydraReviewFirst", "First choice", props.settings.hydraReviewFirst ?? HYDRA_REVIEW_DEFAULT_FIRST],
    ["hydraReviewSecond", "Second choice", props.settings.hydraReviewSecond],
  ] as const;
  const offered = HYDRA_REVIEW_PROVIDERS.map(
    (id) =>
      props.providers.find((p) => p.id === id) ?? {
        id,
        label: hydraProviderName(id),
        ready: false,
        models: [],
      },
  );
  const save = (key: (typeof slots)[number][0], next: HydraReviewChoice | null) =>
    tryCall("settings:set", { [key]: next });
  return (
    <div className="hydra-review-editor" data-testid="hydra-review-editor">
      {slots.map(([key, title, choice]) => {
        const provider = choice?.provider ?? "";
        const models = offered.find((p) => p.id === provider)?.models ?? [];
        const model = models.find((m) => m.id === choice?.model);
        const efforts = model?.efforts.length ? model.efforts : allEfforts(models);
        const update = (patch: Partial<HydraReviewChoice>) => {
          const next: HydraReviewChoice = { ...(choice ?? {}), ...patch };
          if (!next.model) delete next.model;
          if (!next.effort) delete next.effort;
          void save(key, next.provider ? next : null);
        };
        return (
          <div className="hydra-review-slot" key={key}>
            <span className="hydra-editor-side">{t(title)}</span>
            <div className="hydra-editor-grid">
              <label className="wt-field">
                <span>{t("Provider")}</span>
                <ChromeSelect
                  className="model-select"
                  aria-label={`${t(title)} — ${t("Provider")}`}
                  value={provider}
                  onChange={(e) =>
                    e.target.value
                      ? update({ provider: e.target.value, model: undefined, effort: undefined })
                      : void save(key, null)
                  }
                >
                  <option value="">{t("Off")}</option>
                  {offered.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
                </ChromeSelect>
              </label>
              <label className="wt-field">
                <span>{t("Model")}</span>
                <ChromeSelect
                  className="model-select hydra-model-choice"
                  aria-label={`${t(title)} — ${t("Model")}`}
                  disabled={!provider}
                  value={choice?.model ?? ""}
                  onChange={(e) => update({ model: e.target.value || undefined })}
                >
                  <option value="">{t("Default model")}</option>
                  {choice?.model && !model && <option value={choice.model}>{`${choice.model} (${t("saved")})`}</option>}
                  {models.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
                </ChromeSelect>
              </label>
              <label className="wt-field">
                <span>{t("Effort")}</span>
                <ChromeSelect
                  className="effort-select"
                  aria-label={`${t(title)} — ${t("Effort")}`}
                  disabled={!provider}
                  value={choice?.effort ?? ""}
                  onChange={(e) => update({ effort: e.target.value || undefined })}
                >
                  <option value="">{t("Default")}</option>
                  {choice?.effort && !efforts.includes(choice.effort) && (
                    <option value={choice.effort}>{`${t(effortTitle(choice.effort))} (${t("saved")})`}</option>
                  )}
                  {efforts.map((e) => <option key={e} value={e}>{t(effortTitle(e))}</option>)}
                </ChromeSelect>
              </label>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function HydraSection(props: { settings: Settings; onCloseSettings?: (() => void) | undefined }): React.JSX.Element {
  const t = useT();
  const { settings } = props;
  const [catalog, setCatalog] = useState<HydraCatalogView | null>(null);
  const [editingPairId, setEditingPairId] = useState<string | null>(null);
  const [reviewEditing, setReviewEditing] = useState(false);
  const [presetsOpen, setPresetsOpen] = useState(false);
  const dragPairId = useRef<string | null>(null);
  const mounted = useRef(true);
  const cookAnchor = useRef<HTMLSpanElement>(null);
  const cookButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    mounted.current = true;
    api()
      .invoke("hydra:catalog", {})
      .then((c) => {
        if (mounted.current) setCatalog(c as HydraCatalogView);
      })
      .catch(() => {
        if (mounted.current) setCatalog({ providers: [] });
      });
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!presetsOpen) return;
    const onDown = (e: MouseEvent): void => {
      if (cookAnchor.current && !cookAnchor.current.contains(e.target as Node)) setPresetsOpen(false);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setPresetsOpen(false);
      }
    };
    const onBlur = (): void => setPresetsOpen(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [presetsOpen]);

  const providers = catalog?.providers ?? [];
  const pairs = settings.hydraPairs ?? [];
  const pageTier = settings.hydraConcurrencyTier ??
    hydraConcurrencyTierFromLegacyMaxHeads(settings.hydraMaxHeads);
  const savePairs = (next: HydraPair[]) => tryCall("settings:set", { hydraPairs: next });
  const toggle = (key: string, next: boolean) => tryCall("settings:set", { [key]: next });
  const on = (v: boolean | undefined, dflt: boolean) => v ?? dflt;

  const updatePair = (next: HydraPair): void => {
    savePairs(pairs.map((p) => (p.id === next.id ? next : p)));
  };
  const addPair = (): void => {
    const installed = providers.filter((p) => p.ready);
    const taken = new Set(pairs.map((p) => p.provider));
    const provider = installed.find((p) => !taken.has(p.id))?.id ?? installed[0]?.id ?? "codex";
    const pair = newHydraPair(provider);
    savePairs([...pairs, pair]);
    setEditingPairId(pair.id);
  };
  const reorderPair = (targetId: string): void => {
    const dragged = dragPairId.current;
    if (!dragged || dragged === targetId) return;
    const from = pairs.findIndex((p) => p.id === dragged);
    const to = pairs.findIndex((p) => p.id === targetId);
    if (from < 0 || to < 0) return;
    const next = [...pairs];
    const [pair] = next.splice(from, 1);
    next.splice(to, 0, pair!);
    savePairs(next);
  };

  const firstReview = settings.hydraReviewFirst ?? HYDRA_REVIEW_DEFAULT_FIRST;
  const secondReview = settings.hydraReviewSecond;
  const reviewDetail = t(
    "First: %@ | Second: %@",
    reviewChoiceSummary(t, providers, firstReview),
    reviewChoiceSummary(t, providers, secondReview),
  );

  return (
    <div className="hydra-section" data-testid="hydra-settings-page">
      <SubagentModesIntroCard />

      <h4>{t("Same-model sub-agents")}</h4>
      <p className="codex-note">{t("The current model splits the work and sends sub-agents on the same model.")}</p>
      <ChromeCard>
        <ToggleRow
          title="Lower the default reasoning effort for sub-agents"
          detail="Effort set in a combo is unaffected. When no effort is specified and the sub-agent uses the same provider as the lead, the sub-agent stays at the standard effort (usually medium); if the lead uses a lower effort, the sub-agent inherits it."
          on={on(settings.hydraTempersHeadEffort, true)}
          onFlip={(v) => toggle("hydraTempersHeadEffort", v)}
        />
      </ChromeCard>

      <div className="hydra-pairs-head">
        <h4>{t("Preset sub-agents")}</h4>
        <span className="hydra-pairs-actions">
          <span className="cook-anchor" ref={cookAnchor}>
            <ChromeButton
              ref={cookButtonRef}
              className="cook-open"
              aria-expanded={presetsOpen}
              onClick={() => setPresetsOpen((open) => !open)}
            >
              {t("Suggested combos")}
            </ChromeButton>
            {presetsOpen && (
              <CookbookPopover
                providers={providers}
                pairs={pairs}
                anchorRef={cookButtonRef}
                onAdd={(pair) => {
                  if (!isPairAdded(pair, pairs)) savePairs([...pairs, pair]);
                }}
              />
            )}
          </span>
          <ChromeButton className="hydra-add-pair" disabled={providers.filter((p) => p.ready).length === 0} onClick={addPair}>
            {t("Add combo")}
          </ChromeButton>
        </span>
      </div>
      <p className="codex-note">
        {t("Pair a lead and sub-agent model (even across providers), then pick it from the top of the model picker—or right-click a project in the sidebar to set it as default.")}
      </p>
      <ChromeCard>
        {pairs.length === 0 ? (
          <ChromeRow
            title={t("No combos yet")}
            detail={t("Sub-agents run on the chat's own model until a chat joins a combo.")}
          />
        ) : (
          <div className="hydra-pairs">
            {pairs.map((pair, index) => (
              <div key={pair.id}>
                {index > 0 && <ChromeRowDivider />}
                <div
                  className={`hydra-pair${dragPairId.current === pair.id ? " dragged" : ""}`}
                  data-pair={pair.id}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    reorderPair(pair.id);
                    dragPairId.current = null;
                  }}
                >
                  <span
                    className="hydra-pair-grip"
                    title={t("Drag to reorder")}
                    aria-label={t("Drag to reorder")}
                    draggable
                    onDragStart={(e) => {
                      dragPairId.current = pair.id;
                      e.dataTransfer.effectAllowed = "move";
                      e.dataTransfer.setData("text/plain", pair.id);
                    }}
                    onDragEnd={() => {
                      dragPairId.current = null;
                    }}
                  >
                    ☰
                  </span>
                  <button
                    type="button"
                    className="hydra-pair-label"
                    title={t("Edit this combo")}
                    aria-expanded={editingPairId === pair.id}
                    onClick={() => setEditingPairId(editingPairId === pair.id ? null : pair.id)}
                  >
                    <span className="hydra-pair-title">
                      {pairCustomName(pair) ?? modelsTitle(t, pair, providers)}
                    </span>
                    <span className="hydra-pair-summary">{pairSummary(t, pair, providers, pageTier)}</span>
                  </button>
                  <ChromeButton
                    iconOnly
                    size="compact"
                    className="hydra-remove"
                    title={t("Remove this combo")}
                    aria-label={t("Remove this combo")}
                    onClick={() => {
                      savePairs(pairs.filter((p) => p.id !== pair.id));
                      if (editingPairId === pair.id) setEditingPairId(null);
                    }}
                  >
                    −
                  </ChromeButton>
                </div>
                {editingPairId === pair.id && (
                  <PairEditor
                    pair={pair}
                    providers={providers}
                    onChange={updatePair}
                    onClose={() => setEditingPairId(null)}
                  />
                )}
              </div>
            ))}
          </div>
        )}
      </ChromeCard>

      <HydraAdaptiveRoles settings={settings} providers={providers} onCloseSettings={props.onCloseSettings} />

      <h4>
        {t("Execution & panels")}
        <InfoHover help="How sub-agents work" label="Sub-agents">
          <HydraInfo topic="heads" />
        </InfoHover>
      </h4>
      <ChromeCard>
        <ChromeRow
          title={t("Working directory")}
          detail={
            on(settings.hydraIsolateHeads, true)
              ? t("Recommended for Git projects. Each file-editing sub-agent works in an isolated copy and merges changes back when reporting, preventing mid-flight conflicts. Choose Shared for non-Git folders, huge repositories where copies are slow, or tasks that need edits visible immediately.")
              : t("All sub-agents read and edit the chat's folder directly with zero copy overhead-best for non-Git folders, huge repositories, or tasks where edits must be visible right away. For parallel code changes in Git projects, Own copy is recommended.")
          }
          control={
            <ChromeVisualPicker
              className="hydra-workdir-picker"
              ariaLabel={t("Working directory")}
              value={on(settings.hydraIsolateHeads, true)}
              options={[
                { value: true, label: t("Own copy"), dataAttributes: { "data-workdir": "own" } },
                { value: false, label: t("Shared"), dataAttributes: { "data-workdir": "shared" } },
              ]}
              renderPreview={(own) => <WorkDirectoryPreview own={own} />}
              onChange={(own) => toggle("hydraIsolateHeads", own)}
            />
          }
        />
        <ChromeRowDivider />
        <ChromeRow
          title={t("Concurrent sub-agents")}
          detail={t(HYDRA_CONCURRENCY_TIER_DETAILS[pageTier])}
          control={concurrencySelect(t, pageTier, (tier) =>
            tryCall("settings:set", { hydraConcurrencyTier: tier }),
          "Concurrent sub-agents")}
        />
        <ChromeRowDivider />
        <ChromeRow
          title={t("Floating panel content")}
          detail={
            on(settings.hydraShowsHeadDetails, false)
              ? t("Expands the floating panel over the chat into a scrollable live timeline of tool calls, file edits, and output. Chat messages and the sidebar are unchanged.")
              : t("Shows a compact floating card over the chat with the task title, step bar, and edit/command/read counts. Chat messages and the sidebar are unchanged.")
          }
          control={
            <ChromeVisualPicker
              className="hydra-panel-content-picker"
              ariaLabel={t("Floating panel content")}
              value={on(settings.hydraShowsHeadDetails, false)}
              options={[
                { value: false, label: t("Progress bar"), dataAttributes: { "data-panel-content": "progress" } },
                { value: true, label: t("Live steps"), dataAttributes: { "data-panel-content": "steps" } },
              ]}
              renderPreview={(steps) => <PanelContentPreview steps={steps} />}
              onChange={(steps) => toggle("hydraShowsHeadDetails", steps)}
            />
          }
        />
      </ChromeCard>

      <h4>{t("Delegation")}</h4>
      <ChromeCard>
        <ChromeRow
          title={t("How much sub-agents take on")}
          detail={t(TILT_DETAIL[settings.hydraTilt ?? "active"])}
          control={
            <ChromeSelect
              className="model-select"
              aria-label={t("How much sub-agents take on")}
              value={settings.hydraTilt ?? "active"}
              onChange={(e) => tryCall("settings:set", { hydraTilt: e.target.value })}
            >
              <option value="restrained">{t("Restrained")}</option>
              <option value="active">{t("Proactive")}</option>
              <option value="aggressive">{t("Aggressive")}</option>
            </ChromeSelect>
          }
        />
      </ChromeCard>

      <h4>{t("When sub-agents finish")}</h4>
      <ChromeCard>
        <ToggleRow
          title="Independent review"
          detail="Once the lead and sub-agents finish, the model you choose reviews the team's changes and sends any findings to the lead."
          on={on(settings.hydraReviewEnabled, true)}
          onFlip={(v) => toggle("hydraReviewEnabled", v)}
        />
        <ChromeRowDivider />
        <ChromeRow
          className={on(settings.hydraReviewEnabled, true) ? undefined : "hydra-review-disabled"}
          title={t("Review models")}
          detail={reviewDetail}
          control={
            <ChromeButton
              size="compact"
              aria-expanded={reviewEditing}
              disabled={!on(settings.hydraReviewEnabled, true)}
              onClick={() => setReviewEditing((open) => !open)}
            >
              <CheckmarkSealIcon size={13} className="hydra-review-choice-icon" />
              {t("Review models")}
            </ChromeButton>
          }
        />
        {reviewEditing && on(settings.hydraReviewEnabled, true) && (
          <ReviewEditor settings={settings} providers={providers} />
        )}
      </ChromeCard>
      <p className="codex-note hydra-review-note">
        {t("If the first choice can't run (not signed in, or its CLI isn't found), the second is used; if neither can, the review is skipped. A provider other than the lead's gives a more independent review.")}
      </p>
    </div>
  );
}
