// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-10-30.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F21: frozen HydraSettingsPage bounded port — the configuration surface for
// lead↔heads pairs and every hydra* switch. Head scheduling itself is F22:
// this build saves the configuration honestly and says so, it never claims
// heads can run.

import { useEffect, useRef, useState } from "react";
import { InfoHover } from "./InfoHover";
import { HydraInfo } from "./HydraInfo";
import type { Settings } from "../../shared/types";
import {
  HYDRA_REVIEW_DEFAULT_FIRST,
  HYDRA_REVIEW_PROVIDERS,
  hydraReviewEffortTitle,
  type HydraReviewChoice,
} from "../../shared/hydraReview";
import {
  HYDRA_MAX_HEADS_RANGE,
  HYDRA_RECIPES,
  clampedHydraCap,
  hydraProviderName,
  isPairAdded,
  newHeadProfile,
  newHydraPair,
  hydraPanelLayout,
  hydraPanelLayoutPatch,
  type HydraPanelLayout,
  pairCustomName,
  pairEffortsPhrase,
  pairHeadsProvider,
  pairSendsHeadsElsewhere,
  recipeMissingProvider,
  resolveRecipe,
  type HydraCatalog,
  type HydraHeadProfile,
  type HydraPair,
} from "../../shared/hydra";
import {
  CHIMERA_BUILTINS,
  chimeraBuiltin,
  chimeraBriefName,
  chimeraPickProviderResolution,
  chimeraPresets,
  type ChimeraPick,
  type ChimeraPreset,
} from "../../shared/chimera";
import { useT } from "../locale";
import { api, tryCall } from "../client";
import { CheckmarkSealIcon } from "./StatusIcons";
import { anchoredPopoverStyle, useAnchoredPopover } from "../useAnchoredPopover";
import {
  ChromeButton,
  ChromeCard,
  ChromeRow,
  ChromeSelect,
  ChromeSegmentedPicker,
  ChromeSwitch,
  ChromeTextInput,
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

/** Frozen ModelOption.effortTitle equivalent — the shared
 *  hydraReviewEffortTitle implements it; kept as a short local alias for
 *  the many select/label sites below. */
const effortTitle = hydraReviewEffortTitle;

/** Frozen tiltDetail: what each delegation level does and trades, so
 *  the choice can be weighed. */
const TILT_DETAIL: Record<
  NonNullable<Settings["hydraTilt"]>,
  string
> = {
  restrained:
    "The lead does most of the work and sends sub-agents only the parts too big for one context: audits, broad research, several parallel pieces. Steadiest quality; the lead model does the most work.",
  active:
    "The lead hands sub-agents any self-contained part that takes more than a few steps and keeps short or judgement-heavy work. A balance between quality and how much the lead model does.",
  aggressive:
    "Sub-agents take nearly every part the lead can brief; the lead plans, integrates and checks. The least work for the lead model; with weaker sub-agent models, quality can drop slightly.",
};

/** Union of efforts the provider's catalog advertises, low→high-ish. */
function allEfforts(models: { efforts: string[] }[]): string[] {
  const rank = (e: string) =>
    ({ none: 0, minimal: 1, low: 2, medium: 3, high: 4, xhigh: 5, max: 6 })[
      e.toLowerCase()
    ] ?? 99;
  const set = new Set<string>();
  for (const m of models) for (const e of m.efforts) set.add(e);
  return [...set].sort((a, b) => rank(a) - rank(b));
}

function providerLabel(providers: CatalogProvider[], id: string): string {
  return providers.find((p) => p.id === id)?.label ?? id;
}

export function identityPickTitle(
  t: T,
  providers: CatalogProvider[],
  pick: ChimeraPick | undefined,
): string {
  const activeProviderId = (providers.find((p) => p.ready) ?? providers[0])?.id;
  if (!activeProviderId) return t("Follow the lead");
  const resolution = chimeraPickProviderResolution(pick, activeProviderId);
  if (resolution.kind === "follow") return t("Follow the lead");
  if (resolution.kind === "unavailable") {
    return t(
      "%@ cannot run here; the identity follows the lead",
      hydraProviderName(resolution.providerId),
    );
  }
  return `${t("Provider")}: ${providerLabel(providers, resolution.providerId)}`;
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
  return worker === undefined
    ? t("%@ + itself", lead)
    : `${lead} + ${worker}`;
}

/** Frozen row summary — "Lead: m - e | Head: m - e - cap", plus the
 *  not-set-up caveat when the heads' provider cannot run here. */
function pairSummary(
  t: T,
  pair: HydraPair,
  providers: CatalogProvider[],
  pageCap: number | undefined,
): string {
  const leadModel =
    modelName(providers, pair.provider, pair.orchestratorModel) ?? t("Any model");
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
  const cap = [pair.maxHeads, pageCap].filter(
    (x): x is number => x !== undefined,
  ).length
    ? Math.min(...[pair.maxHeads, pageCap].filter((x): x is number => x !== undefined))
    : undefined;
  let line = t(
    "Lead: %@ - %@ | Sub-agent: %@ - %@ - %@",
    leadModel,
    leadEffort,
    headModel,
    headEffort,
    cap !== undefined ? t("Up to %d", String(cap)) : t("No cap"),
  );
  // Heads on a provider this build cannot run stay on the lead's (frozen
  // AppModel.hydraHeadsProvider) — the row says so.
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

function ChoiceRow(props: {
  options: readonly (readonly [string, string])[];
  value: string;
  aria: string;
  onPick: (v: string) => void;
  disabled?: boolean;
}): React.JSX.Element {
  const t = useT();
  return (
    <ChromeSegmentedPicker
      ariaLabel={t(props.aria)}
      value={props.value}
      disabled={props.disabled}
      options={props.options.map(([value, label]) => ({ value, label: t(label) }))}
      onChange={props.onPick}
    />
  );

}

// ---------------------------------------------------------------------------
// P1-37 Sub-agent identities — the adaptive mode's roster (frozen Chimera
// presets, bounded): enable/disable per row, custom rows for anything beyond
// the six built-ins, an inline name/prompt/model editor, and the
// auto-dispatch switch. The whole list persists through settings:set.

function IdentitySection(props: {
  settings: Settings;
  providers: CatalogProvider[];
  onSave: (presets: ChimeraPreset[]) => void;
  onToggle: (next: boolean) => void;
}): React.JSX.Element {
  const t = useT();
  const { settings } = props;
  const presets = chimeraPresets(settings.chimeraPresets);
  const [editing, setEditing] = useState<ChimeraPreset | null>(null);
  const autoDispatch = settings.chimeraAutoDispatch === true;

  const persist = (next: ChimeraPreset[]) => props.onSave(next);
  const saveEdit = (d: ChimeraPreset) => {
    persist(presets.map((p) => (p.id === d.id ? { ...d } : p)));
    setEditing(null);
  };

  return (
    <div className="hydra-identities" data-testid="identity-section">
      <h4>{t("Sub-agent identities")}</h4>
      <p className="codex-note">
        {t(
          "Adaptive sub-agents pick from these identities; a sub-agent runs on the identity's model or follows the lead.",
        )}
      </p>
      <ToggleRow
        title="Auto-dispatch"
        detail="Adaptive sub-agents go out at once; off, each role's model is confirmed first."
        on={autoDispatch}
        onFlip={props.onToggle}
      />
      <div className="hydra-identity-list">
        {presets.map((p) => {
          const builtin = chimeraBuiltin(p.builtin ?? "");
          const on = p.enabled !== false;
          return (
            <div className="hydra-pair" key={p.id} data-identity={p.id}>
              <button
                className="hydra-pair-label"
                title={t("Edit this identity")}
                onClick={() =>
                  setEditing(editing?.id === p.id ? null : { ...p, pick: p.pick ? { ...p.pick } : undefined })
                }
              >
                <span className="hydra-pair-title">
                  {builtin ? t(builtin.title) : chimeraBriefName(p) || t("New identity")}
                </span>
                <span className="hydra-pair-summary">
                  {on
                    ? [
                        p.pick?.model ?? t("Follow the lead"),
                        p.pick?.effort ? t(effortTitle(p.pick.effort)) : undefined,
                      ]
                        .filter(Boolean)
                        .join(" · ")
                    : t("Off")}
                </span>
              </button>
              <ChromeSwitch
                aria-label={t("Enabled")}
                checked={on}
                onChange={() =>
                  persist(
                    presets.map((q) => (q.id === p.id ? { ...q, enabled: !on } : q)),
                  )
                }
              />
              {editing?.id === p.id && (
                <div className="hydra-editor" data-testid="identity-editor">
                  <label className="kv">
                    <span>{t("Name")}</span>
                    <ChromeTextInput
                      value={editing.name ?? ""}
                      placeholder={builtin ? t(builtin.title) : t("Identity name")}
                      onChange={(e) => setEditing({ ...editing, name: e.target.value })}
                    />
                  </label>
                  <label className="kv">
                    <span>{t("Prompt")}</span>
                    <ChromeTextInput
                      value={editing.specialty ?? ""}
                      placeholder={
                        builtin ? builtin.defaultPrompt : t("What this identity does")
                      }
                      onChange={(e) => setEditing({ ...editing, specialty: e.target.value })}
                    />
                  </label>
                  {/* Frozen ChimeraPickPicker (compact form): the pick
                   *  is model + effort; the provider rides the hover. A
                   *  saved foreign provider degrades to Follow the lead
                   *  at spawn (engine pick filter). */}
                  <label
                    className="kv"
                    title={identityPickTitle(t, props.providers, editing.pick)}
                  >
                    <span>{t("Model")}</span>
                    <ChromeTextInput
                      value={editing.pick?.model ?? ""}
                      placeholder={t("Follow the lead")}
                      onChange={(e) =>
                        setEditing({
                          ...editing,
                          pick: e.target.value.trim()
                            ? { ...editing.pick, model: e.target.value.trim() }
                            : undefined,
                        })
                      }
                    />
                  </label>
                  <label className="kv">
                    <span>{t("Effort")}</span>
                    <ChromeTextInput
                      value={editing.pick?.effort ?? ""}
                      placeholder={t("Default")}
                      onChange={(e) =>
                        setEditing({
                          ...editing,
                          pick: e.target.value.trim()
                            ? { ...editing.pick, effort: e.target.value.trim() }
                            : editing.pick?.model?.trim()
                              ? { ...editing.pick, effort: undefined }
                              : undefined,
                        })
                      }
                    />
                  </label>
                  <div className="choice-row">
                    <ChromeButton onClick={() => saveEdit(editing)}>
                      {t("Save")}
                    </ChromeButton>
                    <ChromeButton onClick={() => setEditing(null)}>
                      {t("Cancel")}
                    </ChromeButton>
                    {!p.builtin && (
                      <ChromeButton
                        destructive
                        onClick={() => {
                          persist(presets.filter((q) => q.id !== p.id));
                          setEditing(null);
                        }}
                      >
                        {t("Remove")}
                      </ChromeButton>
                    )}
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
      <ChromeButton
        onClick={() => {
          let i = presets.length;
          while (presets.some((q) => q.id === `custom-${i}`)) i += 1;
          persist([
            ...presets,
            { id: `custom-${i}`, name: "", specialty: "", enabled: true },
          ]);
        }}
      >
        {t("New identity")}
      </ChromeButton>
    </div>
  );
}

// ---------------------------------------------------------------------------
// P1-38/P1-09 reviewer model card — frozen HydraSettingsPage review card:
// first and second (fallback) pick, each provider + model + effort. Only
// providers this build runs are offered (HYDRA_REVIEW_PROVIDERS ∩ catalog).

function ReviewerCard(props: {
  settings: Settings;
  providers: CatalogProvider[];
  disabled: boolean;
}): React.JSX.Element {
  const t = useT();
  const slots = [
    [
      "hydraReviewFirst",
      "First choice",
      props.settings.hydraReviewFirst ?? HYDRA_REVIEW_DEFAULT_FIRST,
    ],
    ["hydraReviewSecond", "Second choice", props.settings.hydraReviewSecond],
  ] as const;
  const offered = HYDRA_REVIEW_PROVIDERS.map(
    (id) =>
      props.providers.find((p) => p.id === id) ?? {
        id,
        label: id === "codex" ? "Codex" : id,
        ready: false,
        models: [],
      },
  );
  const save = (key: (typeof slots)[number][0], next: HydraReviewChoice | null) =>
    tryCall("settings:set", { [key]: next });
  return (
    <div className="hydra-reviewer-card" aria-disabled={props.disabled}>
      <span className="hydra-title">{t("Review models")}</span>
      {slots.map(([key, title, choice]) => {
        const provider = choice?.provider ?? "";
        const models = offered.find((p) => p.id === provider)?.models ?? [];
        const model = models.find((m) => m.id === choice?.model);
        const efforts = model?.efforts.length ? model.efforts : allEfforts(models);
        const upd = (patch: Partial<HydraReviewChoice>) => {
          const next: HydraReviewChoice = { ...(choice ?? {}), ...patch };
          for (const k of ["model", "effort"] as const) if (!next[k]) delete next[k];
          void save(key, next.provider ? next : null);
        };
        return (
          <div className="kv" key={key}>
            <span>{t(title)}</span>
            <span>
              <ChromeSelect
                className="model-select"
                aria-label={t(title)}
                disabled={props.disabled}
                value={provider}
                onChange={(e) =>
                  e.target.value ? upd({ provider: e.target.value, model: undefined, effort: undefined }) : void save(key, key === "hydraReviewFirst" ? { provider: "" } : null)
                }
              >
                <option value="">{t("Off")}</option>
                {offered.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </ChromeSelect>
              <ChromeSelect
                className="model-select hydra-model-choice"
                aria-label={`${t(title)} — ${t("Model")}`}
                disabled={props.disabled || !provider}
                value={choice?.model ?? ""}
                onChange={(e) => upd({ model: e.target.value || undefined })}
              >
                <option value="">{t("Default model")}</option>
                {choice?.model && !model && (
                  <option value={choice.model}>{`${choice.model} (${t("saved")})`}</option>
                )}
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </ChromeSelect>
              <ChromeSelect
                className="effort-select"
                aria-label={`${t(title)} — ${t("Effort")}`}
                disabled={props.disabled || !provider}
                value={choice?.effort ?? ""}
                onChange={(e) => upd({ effort: e.target.value || undefined })}
              >
                <option value="">{t("Default")}</option>
                {choice?.effort && !efforts.includes(choice.effort) && (
                  <option value={choice.effort}>{`${t(effortTitle(choice.effort))} (${t("saved")})`}</option>
                )}
                {efforts.map((e) => (
                  <option key={e} value={e}>
                    {t(effortTitle(e))}
                  </option>
                ))}
              </ChromeSelect>
            </span>
          </div>
        );
      })}
      <p className="codex-note">
        {t("The fallback reviews when the first cannot run. Grok, Pi and Antigravity appear here once this build supports them.")}
      </p>
    </div>
  );
}

function ToggleRow(props: {
  title: string;
  detail: string;
  on: boolean;
  onFlip: (next: boolean) => void;
  blockedBy?: string | undefined;
  icon?: React.ReactNode;
}): React.JSX.Element {
  const t = useT();
  return (
    <ChromeRow
      className="hydra-toggle"
      title={
        <>
          {props.icon}
          {t(props.title)}
        </>
      }
      detail={t(props.blockedBy ?? props.detail)}
      control={
        <ChromeSwitch
          aria-label={t(props.title)}
          checked={props.on}
          disabled={!!props.blockedBy}
          onChange={(next) => props.onFlip(next)}
        />
      }
    />
  );
}

// ---------------------------------------------------------------------------
// Pair editor — a bounded inline form: every field writes the draft locally
// and Save persists the whole hydraPairs list through settings:set.

export function PairEditor(props: {
  pair: HydraPair;
  providers: CatalogProvider[];
  onSave: (pair: HydraPair) => void;
  onCancel: () => void;
}): React.JSX.Element {
  const t = useT();
  const [draft, setDraft] = useState<HydraPair>(() => ({
    ...props.pair,
    headProfiles: props.pair.headProfiles.map((p) => ({ ...p })),
  }));
  const { providers } = props;
  const upd = (fn: (p: HydraPair) => void) => {
    setDraft((d) => {
      const next = { ...d, headProfiles: d.headProfiles.map((p) => ({ ...p })) };
      fn(next);
      return next;
    });
  };

  const readyProviders = providers.filter((p) => p.ready);
  const leadOptions = readyProviders.some((p) => p.id === draft.provider)
    ? readyProviders
    : [...readyProviders, ...providers.filter((p) => p.id === draft.provider)];
  const headsElsewhere = pairSendsHeadsElsewhere(draft);
  const headsProvider = pairHeadsProvider(draft);
  const headsOptions = readyProviders.some((p) => p.id === headsProvider)
    ? readyProviders
    : [...readyProviders, ...providers.filter((p) => p.id === headsProvider)];

  const modelsFor = (id: string) =>
    providers.find((p) => p.id === id)?.models ?? [];
  const leadModels = modelsFor(draft.provider);
  const headModels = modelsFor(headsProvider);
  const leadModelOption = leadModels.find((m) => m.id === draft.orchestratorModel);
  const workerModelOption = headModels.find((m) => m.id === draft.workerModel);
  // Frozen editor semantics: a lead that may be any model offers every effort
  // the provider's models know; heads inherit the lead's efforts unless they
  // run on another provider's default model.
  const leadEfforts =
    leadModelOption?.efforts?.length ? leadModelOption.efforts : allEfforts(leadModels);
  const headEfforts = workerModelOption?.efforts?.length
    ? workerModelOption.efforts
    : headsElsewhere
      ? allEfforts(headModels)
      : leadEfforts;

  const providerSelect = (
    value: string,
    options: CatalogProvider[],
    onPick: (id: string) => void,
    aria: string,
  ) => (
    <ChromeSelect
      className="model-select"
      aria-label={t(aria)}
      value={value}
      onChange={(e) => onPick(e.target.value)}
    >
      {options.map((p) => (
        <option key={p.id} value={p.id}>
          {p.label}
        </option>
      ))}
    </ChromeSelect>
  );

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
      <option value="">{t("Default")}</option>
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

  const updProfile = (id: string, fn: (p: HydraHeadProfile) => void) =>
    upd((d) => {
      const p = d.headProfiles.find((x) => x.id === id);
      if (p) fn(p);
    });

  // P2-40 frozen compact sub-agent picker: the profile row shows only
  // model + effort; the provider rides the hover. The menu itself keeps
  // provider groups so a saved profile can still move providers, while
  // the closed control no longer spends its width on the provider name.
  const profileModelSelect = (p: HydraHeadProfile): React.JSX.Element => {
    const currentProvider = p.provider ?? headsProvider;
    const profileProviders = [
      ...readyProviders,
      ...providers.filter(
        (x) =>
          !readyProviders.some((r) => r.id === x.id) &&
          (x.id === p.provider || x.id === headsProvider),
      ),
    ];
    const encoded = (provider: string, model?: string) =>
      JSON.stringify(model === undefined ? [provider] : [provider, model]);
    const value = p.model
      ? encoded(currentProvider, p.model)
      : p.provider
        ? encoded(p.provider)
        : "";
    const knownModel = profileProviders.some((provider) =>
      provider.models.some((m) => m.id === p.model && provider.id === currentProvider),
    );
    return (
      <ChromeSelect
        className="model-select hydra-model-choice"
        aria-label={t("Profile model")}
        title={`${t("Provider")}: ${providerLabel(providers, currentProvider)}`}
        value={value}
        onChange={(e) => {
          const raw = e.target.value;
          updProfile(p.id, (x) => {
            if (raw === "") {
              delete x.provider;
              delete x.model;
              delete x.effort;
              return;
            }
            const parts = JSON.parse(raw) as string[];
            const provider = parts[0]!;
            const model = parts[1];
            if (provider === headsProvider) delete x.provider;
            else x.provider = provider;
            if (model === undefined) delete x.model;
            else x.model = model;
            delete x.effort;
          });
        }}
      >
        <option value="">{t("Combo's model")}</option>
        {p.model !== undefined && !knownModel && (
          <option value={encoded(currentProvider, p.model)}>
            {`${p.model} (${t("saved")})`}
          </option>
        )}
        {profileProviders.map((provider) => (
          <optgroup key={provider.id} label={provider.label}>
            <option value={encoded(provider.id)}>
              {t("%@'s default", provider.label)}
            </option>
            {provider.models.map((m) => (
              <option key={m.id} value={encoded(provider.id, m.id)}>
                {m.name}
              </option>
            ))}
          </optgroup>
        ))}
      </ChromeSelect>
    );
  };

  return (
    <div className="hydra-editor" data-testid="hydra-pair-editor">
      <label className="wt-field">
        <span>{t("Shown in the picker and the composer")}</span>
        <ChromeTextInput
          className="wt-input"
          defaultValue={draft.name ?? ""}
          placeholder={modelsTitle(t, draft, providers)}
          spellCheck={false}
          onChange={(e) =>
            upd((d) => {
              const v = e.target.value;
              if (v === "") delete d.name;
              else d.name = v;
            })
          }
        />
      </label>

      <div className="hydra-editor-grid">
        <span className="hydra-editor-side">{t("Lead")}</span>
        <label className="wt-field">
          <span>{t("Provider")}</span>
          {providerSelect(draft.provider, leadOptions, (id) =>
            upd((d) => {
              if (d.provider === id) return;
              d.provider = id;
              delete d.orchestratorModel;
              delete d.orchestratorEffort;
              // Frozen: heads on the old lead provider go with it; heads on
              // a provider of their own keep model/effort — and when that
              // provider is the new lead's they are simply on the lead's.
              if (d.workerProvider === undefined) {
                delete d.workerModel;
                delete d.workerEffort;
              } else if (d.workerProvider === id) {
                delete d.workerProvider;
              }
            }),
          "Lead provider")}
        </label>
        <label className="wt-field">
          <span>{t("Model")}</span>
          {modelSelect(
            draft.orchestratorModel,
            leadModels,
            t("Any model"),
            (id) =>
              upd((d) => {
                if (id === undefined) delete d.orchestratorModel;
                else d.orchestratorModel = id;
                delete d.orchestratorEffort;
              }),
            "Lead model",
          )}
        </label>
        <label className="wt-field">
          <span>{t("Effort")}</span>
          {effortSelect(
            draft.orchestratorEffort,
            leadEfforts,
            (id) =>
              upd((d) => {
                if (id === undefined) delete d.orchestratorEffort;
                else d.orchestratorEffort = id;
              }),
            "Lead effort",
          )}
        </label>

        <span className="hydra-editor-side">{t("Sub-agents")}</span>
        {/* Frozen ComboSettingsSection: the heads' Provider row offers
         *  "Same as the lead" plus every other provider (the lead's own
         *  is the same-as case); a swap clears the worker model/effort,
         *  which belonged to the old provider. */}
        <label className="wt-field">
          <span>{t("Provider")}</span>
          <ChromeSelect
            className="model-select"
            aria-label={t("Sub-agents provider")}
            value={headsElsewhere ? draft.workerProvider : ""}
            onChange={(e) =>
              upd((d) => {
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
            {headsOptions
              .filter((p) => p.id !== draft.provider)
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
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
              upd((d) => {
                if (id === undefined) delete d.workerModel;
                else d.workerModel = id;
                delete d.workerEffort;
              }),
            "Sub-agents model",
          )}
        </label>
        <label className="wt-field">
          <span>{t("Effort")}</span>
          {effortSelect(
            draft.workerEffort,
            headEfforts,
            (id) =>
              upd((d) => {
                if (id === undefined) delete d.workerEffort;
                else d.workerEffort = id;
              }),
            "Sub-agents effort",
          )}
        </label>

        <label className="wt-field">
          <span>{t("Sub-agents at once per chat")}</span>
          <ChromeSelect
            className="model-select"
            aria-label={t("Sub-agents at once per chat")}
            value={draft.maxHeads === undefined ? "" : String(draft.maxHeads)}
            onChange={(e) =>
              upd((d) => {
                if (e.target.value === "") delete d.maxHeads;
                else d.maxHeads = clampedHydraCap(parseInt(e.target.value, 10));
              })
            }
          >
            <option value="">{t("No cap")}</option>
            {Array.from(
              {
                length:
                  HYDRA_MAX_HEADS_RANGE.upper - HYDRA_MAX_HEADS_RANGE.lower + 1,
              },
              (_, i) => HYDRA_MAX_HEADS_RANGE.lower + i,
            ).map((n) => (
              <option key={n} value={String(n)}>
                {n}
              </option>
            ))}
          </ChromeSelect>
        </label>
      </div>

      <div className="hydra-profiles">
        <span className="hydra-editor-side">{t("Sub-agent profiles")}</span>
        {draft.headProfiles.map((p) => (
          <div className="hydra-profile" key={p.id}>
            <ChromeTextInput
              className="wt-input hydra-profile-name"
              defaultValue={p.name}
              placeholder={t("Profile name (for example: quick, deep, docs)")}
              spellCheck={false}
              onChange={(e) => updProfile(p.id, (x) => (x.name = e.target.value))}
            />
            {profileModelSelect(p)}
            {effortSelect(
              p.effort,
              p.provider ? allEfforts(modelsFor(p.provider)) : headEfforts,
              (id) =>
                updProfile(p.id, (x) => {
                  if (id === undefined) delete x.effort;
                  else x.effort = id;
                }),
              "Profile effort",
            )}
            <ChromeButton
              iconOnly
              size="compact"
              className="hydra-remove"
              title={t("Remove this profile")}
              aria-label={t("Remove this profile")}
              onClick={() =>
                upd((d) => {
                  d.headProfiles = d.headProfiles.filter((x) => x.id !== p.id);
                })
              }
            >
              −
            </ChromeButton>
          </div>
        ))}
        <ChromeButton
          onClick={() =>
            upd((d) => {
              d.headProfiles.push(newHeadProfile(""));
            })
          }
        >
          {t("Add a sub-agent profile")}
        </ChromeButton>
      </div>

      <div className="choice-row hydra-editor-actions">
        <ChromeButton prominent onClick={() => props.onSave(draft)}>
          {t("Save combo")}
        </ChromeButton>
        <ChromeButton onClick={props.onCancel}>
          {t("Cancel")}
        </ChromeButton>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// A76: frozen HydraCookbookPanel — the pair-presets popover hanging off the
// Pairs header. Recipes that resolve against the live catalog offer Add; the
// rest wait, dimmed, under "Needs a provider" naming the first provider to
// set up (frozen missingProvider semantics — a recipe whose sides all have a
// ready provider but no catalog match appears in neither list).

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
  const label = (id: string) => {
    const hit = props.providers.find((p) => p.id === id);
    return hit ? hit.label : hydraProviderName(id);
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
            {t(
              "Set up a provider in Settings › Provider management, and its models bring their combos here.",
            )}
          </p>
        )}
        {ready.map(({ recipe, pair }) => {
          const headsElsewhere = pairSendsHeadsElsewhere(pair);
          const providersLine = headsElsewhere
            ? t("%@ lead, %@ sub-agents", label(pair.provider), label(pairHeadsProvider(pair)))
            : undefined;
          const efforts = effortPhraseText(t, pair);
          const detail = [providersLine, efforts]
            .filter((x): x is string => x !== undefined)
            .join(" · ");
          const added = isPairAdded(pair, props.pairs);
          return (
            <div className="cook-row" key={recipe.id} data-recipe={recipe.id}>
              <span className="cook-provs">
                <span className="cook-prov">{label(pair.provider)}</span>
                <span className="cook-prov">
                  {label(pairHeadsProvider(pair))}
                </span>
              </span>
              <span className="cook-main">
                <span className="cook-name">
                  {pairCustomName(pair) ?? modelsTitle(t, pair, props.providers)}
                </span>
                <span className="cook-tag">{t(recipe.tagline)}</span>
                {detail !== "" && <span className="cook-detail">{detail}</span>}
              </span>
              {added ? (
                <span className="cook-added">✓ {t("Added")}</span>
              ) : (
                <ChromeButton
                  size="compact"
                  className="cook-add"
                  onClick={() => props.onAdd(pair)}
                >
                  {t("Add")}
                </ChromeButton>
              )}
            </div>
          );
        })}
        {waiting.length > 0 && (
          <>
            <div className="cook-wait-head">{t("Needs a provider")}</div>
            {waiting.map(({ recipe, missing }) => (
              <div
                className="cook-row cook-waiting"
                key={recipe.id}
                data-recipe={recipe.id}
              >
                <span className="cook-provs">
                  <span className="cook-prov">
                    {label(recipe.lead.providers[0]!)}
                  </span>
                  <span className="cook-prov">
                    {label(recipe.heads.providers[0]!)}
                  </span>
                </span>
                <span className="cook-main">
                  <span className="cook-name">{t(recipe.title)}</span>
                  <span className="cook-tag">{t(recipe.tagline)}</span>
                  <span className="cook-detail">
                    {t("Set up %@ to add this combo.", label(missing))}
                  </span>
                </span>
              </div>
            ))}
          </>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------

export function HydraSection(props: { settings: Settings }): React.JSX.Element {
  const t = useT();
  const { settings } = props;
  const [catalog, setCatalog] = useState<HydraCatalogView | null>(null);
  const [editing, setEditing] = useState<HydraPair | null>(null);
  const mounted = useRef(true);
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

  const providers = catalog?.providers ?? [];
  const pairs = settings.hydraPairs ?? [];
  const [presetsOpen, setPresetsOpen] = useState(false);
  const cookAnchor = useRef<HTMLSpanElement>(null);
  const cookButtonRef = useRef<HTMLButtonElement>(null);
  const togglePresets = (): void => {
    setPresetsOpen((open) => !open);
  };
  useEffect(() => {
    if (!presetsOpen) return;
    const onDown = (e: MouseEvent): void => {
      if (cookAnchor.current && !cookAnchor.current.contains(e.target as Node))
        setPresetsOpen(false);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        // Capture phase + stopPropagation: the settings modal's own
        // Escape-to-close runs on the bubble path — swallow the key here
        // so closing the popover never closes the modal with it.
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

  const savePairs = (next: HydraPair[]) =>
    tryCall("settings:set", { hydraPairs: next });
  const toggle = (key: string, next: boolean) =>
    tryCall("settings:set", { [key]: next });
  const on = (v: boolean | undefined, dflt: boolean) => v ?? dflt;

  const hydraOn = on(settings.hydraEnabled, true);

  return (
    <div className={`hydra-section${hydraOn ? "" : " hydra-off"}`}>
      <h3>
        {t("Sub-agents")}
        <InfoHover help="How sub-agent teams work" label="Sub-agents">
          <HydraInfo topic="hydra" />
        </InfoHover>
      </h3>
      <p className="codex-note">{t("One chat leads a team of sub-agents, keeping judgement and delegating independent work.")}</p>
      <ChromeCard>
        <ChromeRow
          title={t("Sub-agents")}
          control={
            <ChromeSwitch
              aria-label={t("Sub-agents")}
              checked={hydraOn}
              onChange={(next) => toggle("hydraEnabled", next)}
            />
          }
        />
        <p className="codex-note hydra-status" data-testid="hydra-status">
          {t(
            "With “Own copy” each sub-agent works in a disposable worktree of the checkout and Tivano lands its changes back when it reports; checkouts that cannot be copied stay shared. Merge requests and review gating are not wired in this build yet.",
          )}
        </p>
      </ChromeCard>

      <h4>{t("Sub-agent mode")}</h4>
      <ChromeCard>
      <ChoiceRow
        options={
          [
            ["same", "Same-model sub-agents"],
            ["preset", "Preset sub-agents"],
            ["adaptive", "Adaptive sub-agents"],
          ] as const
        }
        value={settings.subagentModeDefault ?? (settings.lastHydraPairId ? "preset" : "same")}
        aria="Sub-agent mode"
        onPick={(v) => tryCall("settings:set", { subagentModeDefault: v })}
      />
      <p className="codex-note">
        {t(
          "New chats start on this mode; each chat switches it in the model picker. With no saved combo, Preset falls back to Same-model.",
        )}
      </p>
      </ChromeCard>

      <h4>{t("How much sub-agents take on")}</h4>
      <ChromeCard>
      <ChoiceRow
        options={
          [
            ["restrained", "Restrained"],
            ["active", "Proactive"],
            ["aggressive", "Aggressive"],
          ] as const
        }
        value={settings.hydraTilt ?? "active"}
        aria="How much sub-agents take on"
        onPick={(v) => tryCall("settings:set", { hydraTilt: v })}
      />
      <p className="codex-note">
        {t(TILT_DETAIL[settings.hydraTilt ?? "active"])}
      </p>
      </ChromeCard>

      <IdentitySection
        settings={settings}
        providers={providers}
        onSave={(next) => tryCall("settings:set", { chimeraPresets: next })}
        onToggle={(next) => tryCall("settings:set", { chimeraAutoDispatch: next })}
      />

      <div className="hydra-pairs-head">
        <h4>{t("Preset sub-agents")}</h4>
        <span className="cook-anchor" ref={cookAnchor}>
          <ChromeButton
            ref={cookButtonRef}
            className="cook-open"
            aria-expanded={presetsOpen}
            onClick={togglePresets}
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
      </div>
      <ChromeCard>
      <div className="hydra-pairs">
        {pairs.length === 0 && editing === null && (
          <div className="kv">
            <span>{t("No combos yet")}</span>
            <span>
              {t("Sub-agents run on the chat's own model until a chat joins a combo.")}
            </span>
          </div>
        )}
        {pairs.map((pair) => (
          <div className="hydra-pair" key={pair.id} data-pair={pair.id}>
            <button
              className="hydra-pair-label"
              title={t("Edit this combo")}
              onClick={() => setEditing(editing?.id === pair.id ? null : { ...pair })}
            >
              <span className="hydra-pair-title">
                {pairCustomName(pair) ?? modelsTitle(t, pair, providers)}
              </span>
              <span className="hydra-pair-summary">
                {pairSummary(t, pair, providers, settings.hydraMaxHeads)}
              </span>
            </button>
            <ChromeButton
              iconOnly
              size="compact"
              className="hydra-remove"
              title={t("Remove this combo")}
              aria-label={t("Remove this combo")}
              onClick={() => savePairs(pairs.filter((p) => p.id !== pair.id))}
            >
              −
            </ChromeButton>
          </div>
        ))}
        {editing !== null && (
          <PairEditor
            pair={editing}
            providers={providers}
            onCancel={() => setEditing(null)}
            onSave={(next) => {
              const idx = pairs.findIndex((p) => p.id === next.id);
              const list = [...pairs];
              if (idx < 0) list.push(next);
              else list[idx] = next;
              savePairs(list);
              setEditing(null);
            }}
          />
        )}
        <div className="kv">
          <span>{t("Another combo")}</span>
          <span>
            <ChromeButton
              iconOnly
              title={t("One per provider is enough.")}
              disabled={providers.filter((p) => p.ready).length === 0}
              onClick={() => {
                const provider =
                  providers.find((p) => p.ready)?.id ?? pairs[0]?.provider ?? "codex";
                setEditing(newHydraPair(provider));
              }}
            >
              +
            </ChromeButton>
          </span>
        </div>
      </div>
      </ChromeCard>

      <h4>
        {t("Execution & panels")}
        <InfoHover help="How sub-agents work" label="Sub-agents">
          <HydraInfo topic="heads" />
        </InfoHover>
      </h4>
      <ChromeCard>
      <div className="hydra-sub">
        <div className="kv">
          <span>{t("Working directory")}</span>
          <span>
            <ChoiceRow
              aria="Working directory"
              options={[["own", "Own copy"], ["shared", "Shared"]]}
              value={on(settings.hydraIsolateHeads, true) ? "own" : "shared"}
              onPick={(v) => toggle("hydraIsolateHeads", v === "own")}
            />
          </span>
        </div>
        <p className="codex-note">
          {on(settings.hydraIsolateHeads, true)
            ? t("Each sub-agent works in a copy of its own; its changes land in the chat's checkout when it reports.")
            : t("Sub-agents work in the chat's checkout itself.")}
        </p>
        <div className="kv">
          <span>{t("Sub-agents at once per chat")}</span>
          <span>
            <ChoiceRow
              aria="Sub-agents at once per chat"
              options={[
                ["none", "No cap"] as const,
                ...Array.from(
                  { length: HYDRA_MAX_HEADS_RANGE.upper - HYDRA_MAX_HEADS_RANGE.lower + 1 },
                  (_, i) => [String(HYDRA_MAX_HEADS_RANGE.lower + i), String(HYDRA_MAX_HEADS_RANGE.lower + i)] as const,
                ),
              ]}
              value={
                settings.hydraMaxHeads === undefined ? "none" : String(settings.hydraMaxHeads)
              }
              onPick={(v) =>
                tryCall("settings:set", {
                  hydraMaxHeads: v === "none" ? null : parseInt(v, 10),
                })
              }
            />
          </span>
        </div>
        <p className="codex-note">
          {t("The lower of this limit and the combo's limit applies. No cap adds no limit here.")}
        </p>
        <div className="kv">
          <span>{t("Floating panel content")}</span>
          <span>
            <ChoiceRow
              aria="Floating panel content"
              options={[["progress", "Progress bar"], ["steps", "Live steps"]]}
              value={on(settings.hydraShowsHeadDetails, false) ? "steps" : "progress"}
              onPick={(v) => toggle("hydraShowsHeadDetails", v === "steps")}
            />
          </span>
        </div>
        <p className="codex-note">
          {on(settings.hydraShowsHeadDetails, false)
            ? t("Expands the floating panel over the chat into a scrollable live timeline of tool calls, file edits, and output. Chat messages and the sidebar are unchanged.")
            : t("Shows a compact floating card over the chat with the task title, step bar, and edit/command/read counts. Chat messages and the sidebar are unchanged.")}
        </p>
        <div className="kv">
          <span>{t("Floating panel layout")}</span>
          <span>
            <ChoiceRow
              aria="Floating panel layout"
              options={[
                ["single", "Single panel"],
                ["independent", "One per sub-agent"],
                ["off", "Off"],
              ]}
              value={hydraPanelLayout(settings)}
              onPick={(v) =>
                // One atomic write: two toggles would briefly persist a
                // mixed layout (Off→Independent reads as plain Single).
                tryCall("settings:set", hydraPanelLayoutPatch(v as HydraPanelLayout))
              }
            />
          </span>
        </div>
        <p className="codex-note">
          {hydraPanelLayout(settings) === "off"
            ? t("Does not open floating panels automatically. The chat still shows which sub-agents are running, and you can open a panel yourself.")
            : hydraPanelLayout(settings) === "independent"
              ? t("When multiple sub-agents run, each sub-agent after the first automatically opens its own floating panel: on both sides of the chat when wide enough, or stacked on one side when narrow.")
              : t("Keeps all running sub-agents in one floating panel; switch between them from its top-left menu, or pop individual sub-agents out manually.")}
        </p>
        <ToggleRow
          title="Lower the default reasoning effort for sub-agents"
          detail="Effort set in a combo is unaffected. When no effort is specified and the sub-agent uses the same provider as the lead, the sub-agent stays at the standard effort (usually medium); if the lead uses a lower effort, the sub-agent inherits it."
          on={on(settings.hydraTempersHeadEffort, true)}
          onFlip={(v) => toggle("hydraTempersHeadEffort", v)}
        />
      </div>
      </ChromeCard>

      <h4>{t("Messages")}</h4>
      <ChromeCard>
      <div className="hydra-sub">
        <ToggleRow
          title="Send queued follow-ups to sub-agents"
          detail="Each one goes to a sub-agent as soon as there is room, instead of waiting for the lead."
          on={on(settings.hydraQueueHeads, true)}
          onFlip={(v) => toggle("hydraQueueHeads", v)}
          blockedBy={
            on(settings.hydraAlwaysHeads, false)
              ? "Sub-agents are already preferred for messages."
              : undefined
          }
        />
        <ToggleRow
          title="Prefer sub-agents for messages"
          detail="Use sub-agents when there is room. Commands and messages that cannot be delegated stay with the lead."
          on={on(settings.hydraAlwaysHeads, false)}
          onFlip={(v) => toggle("hydraAlwaysHeads", v)}
        />
      </div>
      </ChromeCard>

      <h4>{t("When sub-agents finish")}</h4>
      <ChromeCard>
      <div className="hydra-sub">
        <ToggleRow
          title="Independent review"
          icon={<CheckmarkSealIcon />}
          detail="Once the lead and sub-agents finish, the model you choose reviews the team's changes and sends any findings to the lead, before auto-merge when that is on."
          on={on(settings.hydraReviewEnabled, true)}
          onFlip={(v) => toggle("hydraReviewEnabled", v)}
        />
        <ReviewerCard
          settings={settings}
          providers={providers}
          disabled={!on(settings.hydraReviewEnabled, true)}
        />
        <ToggleRow
          title="Automatically publish and merge team changes"
          detail="Commits and pushes the team's changes, opens a pull/merge request, and attempts to merge it. Requires a configured remote and access. Not wired in this build yet."
          on={on(settings.hydraAutoMerge, false)}
          onFlip={(v) => toggle("hydraAutoMerge", v)}
        />
      </div>
      </ChromeCard>

      <h4>
        {t("Codex sub-agent history")}
        <InfoHover help="About Codex sub-agent history" label="Codex sub-agent history">
          <HydraInfo topic="history" />
        </InfoHover>
      </h4>
      <ChromeCard>
      <div className="hydra-sub">
        <div className="kv">
          <span>{t("After completion")}</span>
          <span>
            <ChoiceRow
              aria="After completion"
              options={[["keep", "Keep visible"], ["archive", "Auto-archive"]]}
              value={on(settings.hydraArchivesCodexHeads, false) ? "archive" : "keep"}
              onPick={(v) => toggle("hydraArchivesCodexHeads", v === "archive")}
            />
          </span>
        </div>
        <p className="codex-note">
          {t("Automatically archive sub-agent sessions that finish successfully, and restore them when you need to continue. This only affects Codex's local history; it does not clean up existing records or delete sessions.")}
        </p>
      </div>
      </ChromeCard>
    </div>
  );
}
