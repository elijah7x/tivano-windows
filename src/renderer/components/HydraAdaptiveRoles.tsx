// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-20.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-27: adaptive-role routing roster. Ported from Tivano for macOS v3.4.0
// (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/App/Views/Settings/ChimeraPresetsSection.swift
//   Tivano/App/Views/Settings/ChimeraRoleLibraryPopover.swift
//   Tivano/Core/Models/Chimera.swift
// SwiftUI's anchored popovers and row-motion puck are translated to inline
// Windows panels and fixed-position routing dots; the persisted routing
// semantics, column widths and role-library behavior are kept.

import { useMemo, useState } from "react";
import {
  BookOpen,
  CheckCircle2,
  Compass,
  Hammer,
  Palette,
  PenLine,
  SearchCheck,
  Sparkles,
  User,
} from "lucide-react";
import type { Settings } from "../../shared/types";
import { ProviderIcon } from "./BrandIcons";
import {
  CHIMERA_BUILTINS,
  chimeraBuiltin,
  chimeraBriefName,
  chimeraEffectivePrompt,
  chimeraIsLibraryRole,
  chimeraIsRemovable,
  chimeraOrderedPresets,
  chimeraPickKey,
  chimeraPresets,
  normalizedChimeraPinnedColumns,
  type ChimeraBuiltinId,
  type ChimeraCategory,
  type ChimeraPick,
  type ChimeraPreset,
} from "../../shared/chimera";
import { api, clientStore, tryCall } from "../client";
import { useT } from "../locale";
import {
  ChromeButton,
  ChromeSelect,
  ChromeSwitch,
  ChromeTextInput,
} from "./ChromeControls";

export interface AdaptiveCatalogProvider {
  id: string;
  label: string;
  ready: boolean;
  models: { id: string; name: string; efforts: string[]; isDefault?: boolean | undefined }[];
  defaultModel?: string | undefined;
}

type T = (key: string, ...vars: string[]) => string;

/** Frozen ChimeraPresetsSection metrics. */
const FIXED_SLOT_COUNT = 3;
const ROLE_COLUMN_WIDTH = 128;
const OTHER_COLUMN_WIDTH = 172;
const TABLE_HORIZONTAL_PADDING = 10;
const DEFAULT_TRACK_WIDTH = 680 - TABLE_HORIZONTAL_PADDING * 2 - ROLE_COLUMN_WIDTH;

const CATEGORY_ORDER: readonly ChimeraCategory[] = ["engineering", "creative", "product"];
const CATEGORY_TITLES: Record<ChimeraCategory, string> = {
  engineering: "Engineering specialists",
  creative: "Multimodal & creative",
  product: "Product & strategy",
};
const DIFFICULTY_TITLES = {
  light: "Light tier",
  standard: "Standard tier",
  deep: "Deep tier",
} as const;

function normalizePick(pick: ChimeraPick | undefined | null): ChimeraPick | undefined {
  if (!pick?.provider) return undefined;
  return {
    provider: pick.provider,
    model: pick.model?.trim() || undefined,
    effort: pick.effort?.trim() || undefined,
  };
}

function providerLabel(providers: AdaptiveCatalogProvider[], id: string): string {
  return providers.find((p) => p.id === id)?.label ?? id;
}

function providerModels(providers: AdaptiveCatalogProvider[], id: string | undefined) {
  return providers.find((p) => p.id === id)?.models ?? [];
}

function modelName(providers: AdaptiveCatalogProvider[], pick: ChimeraPick): string {
  const models = providerModels(providers, pick.provider);
  const id = pick.model?.trim();
  if (id) return models.find((m) => m.id === id)?.name ?? id;
  const fallback = providers.find((p) => p.id === pick.provider)?.defaultModel;
  return models.find((m) => m.id === fallback)?.name ?? "Default model";
}

function compactPickLabel(providers: AdaptiveCatalogProvider[], pick: ChimeraPick): string {
  const model = modelName(providers, pick);
  return pick.effort ? `${model} · ${pick.effort}` : model;
}

function fullPickLabel(providers: AdaptiveCatalogProvider[], pick: ChimeraPick): string {
  const model = modelName(providers, pick);
  return pick.effort
    ? `${providerLabel(providers, pick.provider ?? "")} · ${model} · ${pick.effort}`
    : `${providerLabel(providers, pick.provider ?? "")} · ${model}`;
}

function canRunPick(providers: AdaptiveCatalogProvider[], pick: ChimeraPick | undefined): boolean {
  if (!pick?.provider) return true;
  const provider = providers.find((p) => p.id === pick.provider);
  if (!provider?.ready) return false;
  if (!pick.model?.trim()) return true;
  return provider.models.some((m) => m.id === pick.model);
}

function displayTitle(preset: ChimeraPreset, t?: T): string {
  const builtin = chimeraBuiltin(preset.builtin ?? "");
  if (preset.name?.trim()) return preset.name.trim();
  if (builtin) return t ? t(builtin.title) : builtin.title;
  return t ? t("Custom role") : "Custom role";
}

function RoleIcon(props: { builtin?: string | undefined }): React.JSX.Element {
  const common = { size: 14, strokeWidth: 1.7, className: "chimera-role-icon", "aria-hidden": true as const, focusable: "false" as const };
  switch (props.builtin) {
    case "scout": return <Compass {...common} />;
    case "writer": return <PenLine {...common} />;
    case "researcher": return <BookOpen {...common} />;
    case "tester": return <CheckCircle2 {...common} />;
    case "builder": return <Hammer {...common} />;
    case "designer": return <Palette {...common} />;
    case "reviewer": return <SearchCheck {...common} />;
    case "solver": return <Sparkles {...common} />;
    default: return <User {...common} />;
  }
}

function samePick(a: ChimeraPick | undefined, b: ChimeraPick | undefined | null): boolean {
  return chimeraPickKey(normalizePick(a)) === chimeraPickKey(normalizePick(b));
}

function roleUsesFixedSlot(
  preset: ChimeraPreset,
  column: ChimeraPick,
  usesOther: ReadonlySet<string>,
  otherPicks: Record<string, ChimeraPick>,
): boolean {
  if (!samePick(preset.pick, column)) return false;
  const savedOther = otherPicks[preset.id];
  if (usesOther.has(preset.id) && savedOther && samePick(savedOther, column)) return false;
  return true;
}

function activeFixedSlot(
  preset: ChimeraPreset,
  columns: readonly (ChimeraPick | null)[],
  usesOther: ReadonlySet<string>,
  otherPicks: Record<string, ChimeraPick>,
): number | undefined {
  if (!preset.pick) return undefined;
  const savedOther = otherPicks[preset.id];
  if (usesOther.has(preset.id) && savedOther && samePick(savedOther, preset.pick)) return undefined;
  const index = columns.findIndex((column) => column !== null && samePick(column, preset.pick));
  return index >= 0 ? index : undefined;
}

function effortOptions(models: { id: string; efforts: string[] }[], modelId: string | undefined): string[] {
  const explicit = models.find((m) => m.id === modelId)?.efforts;
  if (explicit?.length) return explicit;
  const seen = new Set<string>();
  for (const model of models) for (const effort of model.efforts) seen.add(effort);
  return [...seen];
}

export function ChimeraPickFields(props: {
  providers: AdaptiveCatalogProvider[];
  pick: ChimeraPick | undefined;
  unavailablePick?: ChimeraPick | undefined;
  onChange: (pick: ChimeraPick | undefined) => void;
  labelPrefix: string;
}): React.JSX.Element {
  const t = useT();
  const ready = props.providers.filter((p) => p.ready);
  const current = normalizePick(props.pick);
  const providerId = current?.provider ?? ready[0]?.id ?? props.providers[0]?.id ?? "";
  const models = providerModels(props.providers, providerId);
  const modelId = current?.model ?? "";
  const efforts = effortOptions(models, modelId || undefined);
  const write = (patch: Partial<ChimeraPick>) => {
    if (!providerId) {
      props.onChange(undefined);
      return;
    }
    props.onChange(normalizePick({
      provider: providerId,
      model: patch.model !== undefined ? patch.model : current?.model,
      effort: patch.effort !== undefined ? patch.effort : current?.effort,
    }));
  };
  return (
    <div className="chimera-pick-fields">
      {props.unavailablePick && !canRunPick(props.providers, props.unavailablePick) && (
        <p className="codex-note chimera-unavailable" data-testid="chimera-unavailable">
          {t("%@ (unavailable)", fullPickLabel(props.providers, props.unavailablePick))}
        </p>
      )}
      <label className="wt-field">
        <span>{t("Provider")}</span>
        <ChromeSelect
          className="model-select"
          aria-label={`${props.labelPrefix} — ${t("Provider")}`}
          value={providerId}
          onChange={(e) => {
            const nextProvider = e.target.value;
            props.onChange(nextProvider ? { provider: nextProvider } : undefined);
          }}
        >
          {ready.map((p) => (
            <option key={p.id} value={p.id}>{p.label}</option>
          ))}
          {current?.provider && !ready.some((p) => p.id === current.provider) && (
            <option value={current.provider}>
              {t("%@ (unavailable)", providerLabel(props.providers, current.provider))}
            </option>
          )}
        </ChromeSelect>
      </label>
      <label className="wt-field">
        <span>{t("Model")}</span>
        <ChromeSelect
          className="model-select"
          aria-label={`${props.labelPrefix} — ${t("Model")}`}
          value={modelId}
          onChange={(e) => write({ model: e.target.value || undefined, effort: undefined })}
        >
          <option value="">{t("Default model")}</option>
          {current?.model && !models.some((m) => m.id === current.model) && (
            <option value={current.model}>{t("%@ (unavailable)", current.model)}</option>
          )}
          {models.map((m) => (
            <option key={m.id} value={m.id}>{m.name}</option>
          ))}
        </ChromeSelect>
      </label>
      <label className="wt-field">
        <span>{t("Effort")}</span>
        <ChromeSelect
          className="effort-select"
          aria-label={`${props.labelPrefix} — ${t("Effort")}`}
          value={current?.effort ?? ""}
          onChange={(e) => write({ effort: e.target.value || undefined })}
        >
          <option value="">{t("Default")}</option>
          {current?.effort && !efforts.includes(current.effort) && (
            <option value={current.effort}>{t("%@ (saved)", current.effort)}</option>
          )}
          {efforts.map((effort) => (
            <option key={effort} value={effort}>{effort}</option>
          ))}
        </ChromeSelect>
      </label>
    </div>
  );
}

function ColumnModelPanel(props: {
  providers: AdaptiveCatalogProvider[];
  currentPick: ChimeraPick | null;
  roleCount: number;
  onClear: () => void;
  onApply: (pick: ChimeraPick, moveRoles: boolean) => void;
  onCancel: () => void;
}): React.JSX.Element {
  const t = useT();
  const [staged, setStaged] = useState<ChimeraPick | undefined>(normalizePick(props.currentPick));
  const [moveRoles, setMoveRoles] = useState(true);
  const canApply = staged !== undefined && canRunPick(props.providers, staged);
  return (
    <div className="chimera-inline-panel" data-testid="chimera-column-editor">
      <h5>{t("Column model")}</h5>
      <ChimeraPickFields
        providers={props.providers}
        pick={staged}
        unavailablePick={staged}
        onChange={setStaged}
        labelPrefix={t("Column model")}
      />
      {props.roleCount > 0 && props.currentPick !== null && (
        <div className="chimera-panel-toggle">
          <div>
            <strong>{t("Move %lld roles in this column too", String(props.roleCount))}</strong>
            <p>{t("When off, only the column header changes and existing roles keep their current model.")}</p>
          </div>
          <ChromeSwitch
            aria-label={t("Move %lld roles in this column too", String(props.roleCount))}
            checked={moveRoles}
            onChange={setMoveRoles}
          />
        </div>
      )}
      <div className="choice-row chimera-panel-actions">
        {props.currentPick !== null && (
          <ChromeButton onClick={props.onClear}>{t("Clear slot")}</ChromeButton>
        )}
        <span className="hydra-flex-spacer" />
        <ChromeButton onClick={props.onCancel}>{t("Cancel")}</ChromeButton>
        <ChromeButton prominent disabled={!canApply} onClick={() => staged && props.onApply(staged, moveRoles)}>
          {t("Done")}
        </ChromeButton>
      </div>
    </div>
  );
}

function OtherModelPanel(props: {
  providers: AdaptiveCatalogProvider[];
  roleName: string;
  currentPick: ChimeraPick | undefined;
  canClearOther: boolean;
  onClear: () => void;
  onSelect: (pick: ChimeraPick | undefined) => void;
  onCancel: () => void;
}): React.JSX.Element {
  const t = useT();
  const [staged, setStaged] = useState<ChimeraPick | undefined>(normalizePick(props.currentPick));
  return (
    <div className="chimera-inline-panel chimera-other-editor" data-testid="chimera-other-editor">
      <h5>{props.roleName}</h5>
      <ChimeraPickFields
        providers={props.providers}
        pick={staged}
        unavailablePick={props.currentPick}
        onChange={setStaged}
        labelPrefix={props.roleName}
      />
      <div className="choice-row chimera-panel-actions">
        {props.canClearOther && (
          <ChromeButton onClick={props.onClear}>{t("Clear other model")}</ChromeButton>
        )}
        <ChromeButton onClick={() => props.onSelect(undefined)}>{t("Follow the lead")}</ChromeButton>
        <span className="hydra-flex-spacer" />
        <ChromeButton onClick={props.onCancel}>{t("Cancel")}</ChromeButton>
        <ChromeButton prominent disabled={!staged || !canRunPick(props.providers, staged)} onClick={() => props.onSelect(staged)}>
          {t("Done")}
        </ChromeButton>
      </div>
    </div>
  );
}

function RoleEditorPanel(props: {
  preset: ChimeraPreset;
  onUpdate: (next: ChimeraPreset) => void;
  onRemove: () => void;
  onClose: () => void;
}): React.JSX.Element {
  const t = useT();
  const builtin = chimeraBuiltin(props.preset.builtin ?? "");
  // Upstream edits the preset binding directly. The Windows copy keeps a
  // responsive local draft while forwarding every edit immediately, because
  // the settings round trip over IPC is asynchronous.
  const [draft, setDraft] = useState<ChimeraPreset>(() => ({ ...props.preset }));
  const preset = draft;
  const modified = (preset.name?.trim() ?? "") !== "" || (preset.specialty?.trim() ?? "") !== "";
  const update = (patch: Partial<ChimeraPreset>): void => {
    const next = { ...preset, ...patch };
    setDraft(next);
    props.onUpdate(next);
  };
  return (
    <div className="chimera-inline-panel chimera-role-editor" data-testid="chimera-role-editor">
      <h5>{displayTitle(preset, t)}</h5>
      <div className="chimera-panel-toggle">
        <div>
          <strong>{t("Enable role")}</strong>
          <p>{t("Disabled roles stay in the role library with their prompt and model preserved.")}</p>
        </div>
        <ChromeSwitch
          aria-label={t("Enable role")}
          checked={preset.enabled !== false}
          onChange={(next) => update({ enabled: next })}
        />
      </div>
      <label className="wt-field">
        <span>{t("Name")}</span>
        <ChromeTextInput
          value={preset.name ?? ""}
          placeholder={builtin ? builtin.title : t("Custom role")}
          onChange={(e) => update({ name: e.target.value })}
        />
      </label>
      <label className="wt-field chimera-prompt-field">
        <span>{t("Prompt")}</span>
        <textarea
          aria-label={t("Prompt")}
          value={preset.specialty ?? ""}
          placeholder={builtin ? builtin.defaultPrompt : t("You are … Good at … Focus on …")}
          rows={5}
          onChange={(e) => update({ specialty: e.target.value })}
        />
      </label>
      <div className="choice-row chimera-panel-actions">
        {builtin && (
          <ChromeButton
            disabled={!modified}
            onClick={() => update({ name: "", specialty: "" })}
          >
            {t("Restore default")}
          </ChromeButton>
        )}
        {chimeraIsRemovable(preset) && (
          <ChromeButton destructive onClick={props.onRemove}>
            {chimeraIsLibraryRole(preset) ? t("Return to library") : t("Delete role")}
          </ChromeButton>
        )}
        <span className="hydra-flex-spacer" />
        <ChromeButton prominent onClick={props.onClose}>
          {t("Done")}
        </ChromeButton>
      </div>
    </div>
  );
}

function NewCustomRolePanel(props: {
  providers: AdaptiveCatalogProvider[];
  onCreate: (name: string, prompt: string, pick: ChimeraPick | undefined) => void;
  onCancel: () => void;
}): React.JSX.Element {
  const t = useT();
  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [usesModel, setUsesModel] = useState(false);
  const [pick, setPick] = useState<ChimeraPick | undefined>(undefined);
  const canCreate = name.trim() !== "" && prompt.trim() !== "";
  return (
    <div className="chimera-inline-panel" data-testid="chimera-custom-role-panel">
      <h5>{t("New custom role")}</h5>
      <label className="wt-field">
        <span>{t("Name")}</span>
        <ChromeTextInput
          value={name}
          placeholder={t("Custom role")}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <label className="wt-field chimera-prompt-field">
        <span>{t("Prompt")}</span>
        <textarea
          aria-label={t("Prompt")}
          value={prompt}
          placeholder={t("You are … Good at … Focus on …")}
          rows={5}
          onChange={(e) => setPrompt(e.target.value)}
        />
      </label>
      <div className="chimera-panel-toggle">
        <div>
          <strong>{t("Choose a model")}</strong>
          <p>{t("Off, the role follows the lead model.")}</p>
        </div>
        <ChromeSwitch
          aria-label={t("Choose a model")}
          checked={usesModel}
          onChange={(next) => {
            setUsesModel(next);
            if (!next) setPick(undefined);
          }}
        />
      </div>
      {usesModel && (
        <ChimeraPickFields
          providers={props.providers}
          pick={pick}
          onChange={setPick}
          labelPrefix={t("Custom role")}
        />
      )}
      <div className="choice-row chimera-panel-actions">
        <ChromeButton onClick={props.onCancel}>{t("Cancel")}</ChromeButton>
        <span className="hydra-flex-spacer" />
        <ChromeButton
          prominent
          disabled={!canCreate}
          onClick={() => props.onCreate(name, prompt, usesModel ? pick : undefined)}
        >
          {t("Create role")}
        </ChromeButton>
      </div>
    </div>
  );
}

function RoleLibraryPanel(props: {
  providers: AdaptiveCatalogProvider[];
  presets: ChimeraPreset[];
  onReEnable: (id: string) => void;
  onAdd: (builtin: ChimeraBuiltinId, pick: ChimeraPick | undefined) => void;
  onClose: () => void;
}): React.JSX.Element {
  const t = useT();
  const [pickerFor, setPickerFor] = useState<ChimeraBuiltinId | null>(null);
  const [staged, setStaged] = useState<ChimeraPick | undefined>(undefined);
  const disabled = props.presets.filter((p) => p.enabled === false);
  return (
    <div className="chimera-inline-panel chimera-role-library" data-testid="chimera-role-library">
      <div className="chimera-library-head">
        <div>
          <h5>{t("Role library")}</h5>
          <p>{t("Prompts are tuned for lead routing. Pick a model to add a role to your roster.")}</p>
        </div>
        <ChromeButton onClick={props.onClose}>{t("Done")}</ChromeButton>
      </div>
      {disabled.length > 0 && (
        <section>
          <h6>{t("Disabled roles")}</h6>
          {disabled.map((preset) => (
            <div className="chimera-library-row" key={`disabled-${preset.id}`}>
              <div className="chimera-library-copy">
                <strong>{displayTitle(preset)}</strong>
                <span>{chimeraEffectivePrompt(preset).replace(/\n+/g, " ")}</span>
              </div>
              <span className="chimera-model-tag">
                {preset.pick ? compactPickLabel(props.providers, preset.pick) : t("Follow the lead")}
              </span>
              <ChromeButton size="compact" onClick={() => props.onReEnable(preset.id)}>
                {t("Re-enable")}
              </ChromeButton>
            </div>
          ))}
        </section>
      )}
      {CATEGORY_ORDER.map((category) => {
        const items = CHIMERA_BUILTINS.filter((b) => !b.isDefaultCore && b.libraryCategory === category);
        if (items.length === 0) return null;
        return (
          <section key={category}>
            <h6>{t(CATEGORY_TITLES[category])}</h6>
            {items.map((builtin) => {
              const existing = props.presets.find((p) => p.builtin === builtin.id);
              const pickerOpen = pickerFor === builtin.id;
              return (
                <div className="chimera-library-item" key={builtin.id}>
                  <div className="chimera-library-row">
                    <div className="chimera-library-copy">
                      <strong>
                        {t(builtin.title)} <em>{t(DIFFICULTY_TITLES[builtin.difficulty])}</em>
                      </strong>
                      <span>{builtin.defaultPrompt}</span>
                    </div>
                    {existing?.enabled !== false && existing ? (
                      <span className="chimera-in-roster">{t("In roster")}</span>
                    ) : existing ? (
                      <ChromeButton size="compact" onClick={() => props.onReEnable(existing.id)}>
                        {t("Re-enable")}
                      </ChromeButton>
                    ) : (
                      <ChromeButton
                        size="compact"
                        aria-expanded={pickerOpen}
                        onClick={() => {
                          setPickerFor(pickerOpen ? null : builtin.id);
                          setStaged(undefined);
                        }}
                      >
                        {t("Pick model to add")}
                      </ChromeButton>
                    )}
                  </div>
                  {pickerOpen && (
                    <div className="chimera-library-picker">
                      <ChimeraPickFields
                        providers={props.providers}
                        pick={staged}
                        onChange={setStaged}
                        labelPrefix={t(builtin.title)}
                      />
                      <div className="choice-row chimera-panel-actions">
                        <ChromeButton onClick={() => setStaged(undefined)}>{t("Follow the lead")}</ChromeButton>
                        <span className="hydra-flex-spacer" />
                        <ChromeButton prominent onClick={() => props.onAdd(builtin.id, staged)}>
                          {t("Add role")}
                        </ChromeButton>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </section>
        );
      })}
    </div>
  );
}

export function HydraAdaptiveRoles(props: {
  settings: Settings;
  providers: AdaptiveCatalogProvider[];
  onCloseSettings?: (() => void) | undefined;
}): React.JSX.Element {
  const t = useT();
  const { settings, providers } = props;
  const presets = useMemo(
    () => chimeraOrderedPresets(chimeraPresets(settings.chimeraPresets)),
    [settings.chimeraPresets],
  );
  const storedColumns = useMemo(
    () => normalizedChimeraPinnedColumns(settings.chimeraPinnedColumns),
    [settings.chimeraPinnedColumns],
  );
  const effectiveColumns = storedColumns.map((pick) => {
    const normalized = normalizePick(pick ?? undefined);
    return normalized && normalized.model !== "default" && canRunPick(providers, normalized)
      ? normalized
      : null;
  });
  const otherPicks = settings.chimeraRoleOtherPicks ?? {};
  const usesOther = useMemo(
    () => new Set(settings.chimeraRoleUsesOtherSlot ?? []),
    [settings.chimeraRoleUsesOtherSlot],
  );
  const [columnEditor, setColumnEditor] = useState<number | null>(null);
  const [roleEditor, setRoleEditor] = useState<string | null>(null);
  const [otherEditor, setOtherEditor] = useState<string | null>(null);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [customOpen, setCustomOpen] = useState(false);
  const [analysisStarting, setAnalysisStarting] = useState(false);
  const autoDispatch = settings.chimeraAutoDispatch === true;
  const enabledPresets = presets.filter((preset) => preset.enabled !== false);
  const disabledCount = presets.length - enabledPresets.length;
  const existingBuiltins = new Set(presets.map((preset) => preset.builtin).filter(Boolean));
  const unaddedLibraryCount = CHIMERA_BUILTINS.filter(
    (builtin) => !builtin.isDefaultCore && !existingBuiltins.has(builtin.id),
  ).length;
  const libraryCount = disabledCount + unaddedLibraryCount;

  const startAnalysis = (): void => {
    if (analysisStarting) return;
    setAnalysisStarting(true);
    api().invoke("chimera:start-role-analysis", {})
      .then((result) => {
        const made = result as { threadId: string; prompt: string };
        clientStore.setDraft(made.threadId, made.prompt);
        props.onCloseSettings?.();
      })
      .catch(() => {})
      .finally(() => setAnalysisStarting(false));
  };

  const writePresets = (next: ChimeraPreset[], extra: Record<string, unknown> = {}) =>
    tryCall("settings:set", { chimeraPresets: next, ...extra });
  const updatePreset = (id: string, mutate: (preset: ChimeraPreset) => ChimeraPreset, extra: Record<string, unknown> = {}) =>
    writePresets(presets.map((p) => (p.id === id ? mutate({ ...p }) : p)), extra);

  const replaceColumn = (index: number, pick: ChimeraPick, moveRoles: boolean): void => {
    const normalized = normalizePick(pick);
    if (!normalized || !canRunPick(providers, normalized)) return;
    const old = effectiveColumns[index] ?? null;
    let nextPresets = presets;
    if (old && moveRoles) {
      nextPresets = presets.map((preset) => {
        if (preset.enabled === false) return preset;
        return roleUsesFixedSlot(preset, old, usesOther, otherPicks)
          ? { ...preset, pick: normalized }
          : preset;
      });
    }
    const nextColumns = [...storedColumns];
    const existing = nextColumns.findIndex((column) => column !== null && samePick(column, normalized));
    if (existing >= 0 && existing !== index) {
      const swap = nextColumns[index] ?? null;
      nextColumns[index] = nextColumns[existing] ?? null;
      nextColumns[existing] = swap;
      nextColumns[index] = normalized;
    } else nextColumns[index] = normalized;
    writePresets(nextPresets, { chimeraPinnedColumns: nextColumns });
    setColumnEditor(null);
  };

  const clearColumn = (index: number): void => {
    const nextColumns = [...storedColumns];
    nextColumns[index] = null;
    tryCall("settings:set", { chimeraPinnedColumns: nextColumns });
    setColumnEditor(null);
  };

  const selectFixed = (preset: ChimeraPreset, target: ChimeraPick): void => {
    const fixed = activeFixedSlot(preset, effectiveColumns, usesOther, otherPicks);
    const nextOtherPicks = { ...otherPicks };
    if (fixed === undefined && preset.pick) nextOtherPicks[preset.id] = normalizePick(preset.pick)!;
    const nextUses = (settings.chimeraRoleUsesOtherSlot ?? []).filter((id) => id !== preset.id);
    updatePreset(
      preset.id,
      (p) => ({ ...p, pick: normalizePick(target) }),
      {
        chimeraRoleOtherPicks: nextOtherPicks,
        chimeraRoleUsesOtherSlot: nextUses,
      },
    );
  };

  const activateOtherDot = (preset: ChimeraPreset): void => {
    const saved = normalizePick(otherPicks[preset.id]);
    const nextUses = new Set(settings.chimeraRoleUsesOtherSlot ?? []);
    if (saved) {
      nextUses.add(preset.id);
      updatePreset(preset.id, (p) => ({ ...p, pick: saved }), {
        chimeraRoleUsesOtherSlot: [...nextUses].sort(),
      });
    } else {
      nextUses.delete(preset.id);
      updatePreset(preset.id, (p) => ({ ...p, pick: undefined }), {
        chimeraRoleUsesOtherSlot: [...nextUses].sort(),
      });
    }
  };

  const selectOther = (preset: ChimeraPreset, pick: ChimeraPick | undefined): void => {
    const nextOtherPicks = { ...otherPicks };
    const nextUses = new Set(settings.chimeraRoleUsesOtherSlot ?? []);
    const normalized = normalizePick(pick);
    if (normalized) {
      nextOtherPicks[preset.id] = normalized;
      nextUses.add(preset.id);
    } else {
      delete nextOtherPicks[preset.id];
      nextUses.delete(preset.id);
    }
    updatePreset(preset.id, (p) => ({ ...p, pick: normalized }), {
      chimeraRoleOtherPicks: nextOtherPicks,
      chimeraRoleUsesOtherSlot: [...nextUses].sort(),
    });
    setOtherEditor(null);
  };

  const clearOther = (preset: ChimeraPreset): void => selectOther(preset, undefined);

  const removePreset = (preset: ChimeraPreset): void => {
    const nextOtherPicks = { ...otherPicks };
    delete nextOtherPicks[preset.id];
    const nextUses = (settings.chimeraRoleUsesOtherSlot ?? []).filter((id) => id !== preset.id);
    writePresets(presets.filter((p) => p.id !== preset.id), {
      chimeraRoleOtherPicks: nextOtherPicks,
      chimeraRoleUsesOtherSlot: nextUses,
    });
    setRoleEditor(null);
  };

  const addLibraryRole = (builtin: ChimeraBuiltinId, pick: ChimeraPick | undefined): void => {
    if (presets.some((p) => p.builtin === builtin)) return;
    writePresets(chimeraOrderedPresets([
      ...presets,
      { id: `library-${builtin}-${Date.now().toString(36)}`, specialty: "", pick, builtin, enabled: true },
    ]));
  };

  const createCustomRole = (name: string, prompt: string, pick: ChimeraPick | undefined): void => {
    const trimmedName = name.trim();
    const trimmedPrompt = prompt.trim();
    if (!trimmedName || !trimmedPrompt) return;
    writePresets(chimeraOrderedPresets([
      ...presets,
      {
        id: `custom-${Date.now().toString(36)}`,
        name: trimmedName,
        specialty: trimmedPrompt,
        pick,
        enabled: true,
      },
    ]));
    setCustomOpen(false);
  };

  return (
    <section
      className="chimera-section"
      data-testid="adaptive-roles-section"
      style={{
        ["--chimera-role-column-width" as string]: `${ROLE_COLUMN_WIDTH}px`,
        ["--chimera-other-column-width" as string]: `${OTHER_COLUMN_WIDTH}px`,
        ["--chimera-table-padding" as string]: `${TABLE_HORIZONTAL_PADDING}px`,
        ["--chimera-default-track-width" as string]: `${DEFAULT_TRACK_WIDTH}px`,
      }}
    >
      <div className="chrome-section-head">
        <h3 className="chrome-section-title">{t("Adaptive roles")}</h3>
        <span className="chrome-section-spacer" aria-hidden="true" />
        <span className="chrome-section-trailing">
          <ChromeButton size="compact" disabled={analysisStarting} onClick={startAnalysis}>
            {analysisStarting ? t("Preparing analysis…") : t("Analyze & configure")}
          </ChromeButton>{" "}
          <ChromeButton size="compact" aria-expanded={libraryOpen} onClick={() => setLibraryOpen(!libraryOpen)}>
            {libraryCount > 0 ? t("Role library (%lld)", String(libraryCount)) : t("Role library")}
          </ChromeButton>{" "}
          <ChromeButton size="compact" aria-expanded={customOpen} onClick={() => setCustomOpen(!customOpen)}>
            {t("Custom role")}
          </ChromeButton>
        </span>
      </div>
      <p className="chimera-explainer">
        {t("Click a column header to set up to 3 common models, or use Other models on the right (Follow the lead by default). Click a role name to edit its prompt.")}
      </p>
      <div className="chrome-card chimera-card">
        {libraryOpen && (
          <RoleLibraryPanel
            providers={providers}
            presets={presets}
            onClose={() => setLibraryOpen(false)}
            onReEnable={(id) => updatePreset(id, (p) => ({ ...p, enabled: true }))}
            onAdd={addLibraryRole}
          />
        )}
        {customOpen && (
          <NewCustomRolePanel
            providers={providers}
            onCreate={createCustomRole}
            onCancel={() => setCustomOpen(false)}
          />
        )}
        <div className="chimera-routing-table" data-testid="chimera-routing-table">
          <div className="chimera-routing-header">
            <span className="chimera-role-heading">{t("Role")}</span>
            <div className="chimera-fixed-headings">
              {effectiveColumns.map((pick, index) => {
                const roleCount = pick
                  ? enabledPresets.filter((preset) => roleUsesFixedSlot(preset, pick, usesOther, otherPicks)).length
                  : 0;
                return (
                  <button
                    type="button"
                    key={index}
                    className={`chimera-column-head${columnEditor === index ? " active" : ""}`}
                    title={pick ? fullPickLabel(providers, pick) : t("Choose a model")}
                    aria-expanded={columnEditor === index}
                    onClick={() => setColumnEditor(columnEditor === index ? null : index)}
                  >
                    {pick ? (
                      <>
                        <span className="chimera-column-model">{compactPickLabel(providers, pick)}</span>
                        <span className="chimera-column-provider">
                          {providerLabel(providers, pick.provider ?? "")}
                          {roleCount > 0 ? ` · ${roleCount}` : ""}
                        </span>
                      </>
                    ) : (
                      <span className="chimera-column-empty">+ {t("Choose a model")}</span>
                    )}
                  </button>
                );
              })}
            </div>
            <span className="chimera-other-heading">{t("Other models")}</span>
          </div>
          {columnEditor !== null && (
            <ColumnModelPanel
              providers={providers}
              currentPick={effectiveColumns[columnEditor] ?? null}
              roleCount={
                effectiveColumns[columnEditor]
                  ? enabledPresets.filter((preset) => roleUsesFixedSlot(preset, effectiveColumns[columnEditor]!, usesOther, otherPicks)).length
                  : 0
              }
              onClear={() => clearColumn(columnEditor)}
              onApply={(pick, moveRoles) => replaceColumn(columnEditor, pick, moveRoles)}
              onCancel={() => setColumnEditor(null)}
            />
          )}
          {enabledPresets.map((preset) => {
            const fixed = activeFixedSlot(preset, effectiveColumns, usesOther, otherPicks);
            const otherActive = fixed === undefined;
            const savedOther = normalizePick(otherPicks[preset.id]);
            const shownOther = otherActive ? normalizePick(preset.pick) : savedOther;
            const available = canRunPick(providers, preset.pick);
            const modified = preset.builtin !== undefined && ((preset.name?.trim() ?? "") !== "" || (preset.specialty?.trim() ?? "") !== "");
            return (
              <div className="chimera-row-wrap" key={preset.id}>
                <div
                  className={`chimera-routing-row${preset.enabled === false ? " disabled" : ""}`}
                  data-role={preset.id}
                  data-testid="chimera-routing-row"
                >
                  <button
                    type="button"
                    className="chimera-role-name"
                    title={chimeraEffectivePrompt(preset)}
                    aria-expanded={roleEditor === preset.id}
                    onClick={() => setRoleEditor(roleEditor === preset.id ? null : preset.id)}
                  >
                    <RoleIcon builtin={preset.builtin} />
                    <span>{displayTitle(preset, t)}</span>
                    {modified && <i aria-label={t("Modified")} />}
                  </button>
                  <div className="chimera-fixed-track">
                    {effectiveColumns.map((column, index) => {
                      if (!column) return <span className="chimera-empty-dot" key={index} />;
                      const selected = fixed === index;
                      return (
                        <button
                          type="button"
                          key={index}
                          className={`chimera-route-dot${selected ? " selected" : ""}${available ? "" : " unavailable"}`}
                          aria-label={`${displayTitle(preset, t)} · ${fullPickLabel(providers, column)}`}
                          aria-pressed={selected}
                          title={fullPickLabel(providers, column)}
                          onClick={() => selectFixed(preset, column)}
                        />
                      );
                    })}
                  </div>
                  <div className="chimera-other-track">
                    {!otherActive && (
                      <button
                        type="button"
                        className="chimera-route-dot chimera-other-dot"
                        aria-label={`${displayTitle(preset, t)} · ${shownOther ? fullPickLabel(providers, shownOther) : t("Follow the lead")}`}
                        onClick={() => activateOtherDot(preset)}
                      />
                    )}
                    <button
                      type="button"
                      className={`chimera-other-label${otherActive ? " active" : ""}`}
                      aria-expanded={otherEditor === preset.id}
                      onClick={() => setOtherEditor(otherEditor === preset.id ? null : preset.id)}
                    >
                      {shownOther ? (
                        <>
                          {!canRunPick(providers, shownOther) && <span className="chimera-warning">⚠</span>}
                          <ProviderIcon provider={shownOther.provider} size={13} />
                          <span>
                            {compactPickLabel(providers, shownOther)}
                            {!canRunPick(providers, shownOther) ? ` (${t("unavailable")})` : ""}
                          </span>
                        </>
                      ) : t("Follow the lead")}
                    </button>
                  </div>
                </div>
                {otherEditor === preset.id && (
                  <OtherModelPanel
                    providers={providers}
                    roleName={displayTitle(preset, t)}
                    currentPick={shownOther}
                    canClearOther={savedOther !== undefined || (otherActive && preset.pick !== undefined)}
                    onClear={() => clearOther(preset)}
                    onSelect={(pick) => selectOther(preset, pick)}
                    onCancel={() => setOtherEditor(null)}
                  />
                )}
                {roleEditor === preset.id && (
                  <RoleEditorPanel
                    preset={preset}
                    onClose={() => setRoleEditor(null)}
                    onRemove={() => removePreset(preset)}
                    onUpdate={(next) => updatePreset(preset.id, () => next)}
                  />
                )}
              </div>
            );
          })}
          {enabledPresets.length === 0 && (
            <div className="chimera-empty-state">
              <p>{t("Disabled roles stay in the role library with their prompt and model preserved.")}</p>
              <ChromeButton size="compact" onClick={() => setLibraryOpen(true)}>
                {t("Role library")}
              </ChromeButton>
            </div>
          )}
        </div>
        <div className="chimera-panel-toggle chimera-autodispatch">
          <div>
            <strong>{t("Auto-dispatch")}</strong>
            <p>{t("Send sub-agents out as soon as the lead picks them, without waiting for you.")}</p>
          </div>
          <ChromeSwitch
            aria-label={t("Auto-dispatch")}
            checked={autoDispatch}
            onChange={(next) => tryCall("settings:set", { chimeraAutoDispatch: next })}
          />
        </div>
      </div>
    </section>
  );
}
