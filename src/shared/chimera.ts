// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-21.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-27/P1-37 adaptive sub-agent identities. Ported from Tivano for macOS
// v3.4.0 (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Core/Models/Chimera.swift
// Eight default core identities, eight role-library specialists, custom
// presets, per-role model picks, pinned routing columns and auto-dispatch are
// modeled here; provider execution itself remains bounded by the providers
// available to this Windows build.

import { PROVIDER_KINDS } from "./types";
import { RETIRED_PROVIDER_IDS } from "./providerSettings";

export type ChimeraBuiltinId =
  | "scout"
  | "writer"
  | "researcher"
  | "tester"
  | "builder"
  | "designer"
  | "reviewer"
  | "solver"
  | "secops"
  | "data"
  | "performance"
  | "migrator"
  | "media3D"
  | "localizer"
  | "product"
  | "redTeam";

export type ChimeraDifficulty = "light" | "standard" | "deep";
export type ChimeraCategory = "engineering" | "creative" | "product";

export interface ChimeraBuiltin {
  id: ChimeraBuiltinId;
  /** English catalog key; the UI localizes it. */
  title: string;
  /** English catalog prompt; sent to heads verbatim. */
  defaultPrompt: string;
  difficulty: ChimeraDifficulty;
  difficultyRank: number;
  isDefaultCore: boolean;
  libraryCategory?: ChimeraCategory | undefined;
}

/** Frozen `ChimeraBuiltin.allCases` order and default prompts. */
export const CHIMERA_BUILTINS: readonly ChimeraBuiltin[] = [
  { id: "scout", title: "Scout", defaultPrompt: "You explore the codebase fast. Read only, edit nothing. Return the relevant files, entry points and a short summary.", difficulty: "light", difficultyRank: 0, isDefaultCore: true },
  { id: "writer", title: "Writer", defaultPrompt: "You polish copy, summarize and organize reasoning. Keep it clear and concise.", difficulty: "light", difficultyRank: 1, isDefaultCore: true },
  { id: "researcher", title: "Researcher", defaultPrompt: "You research libraries and APIs from source code and official docs. Read only. Answer with sources.", difficulty: "light", difficultyRank: 2, isDefaultCore: true },
  { id: "tester", title: "Tester", defaultPrompt: "You write regression checks, edge-case tests and mock fixtures. Add or update verification code only; leave production logic untouched.", difficulty: "standard", difficultyRank: 10, isDefaultCore: true },
  { id: "builder", title: "Builder", defaultPrompt: "You implement a clearly specified feature or fix. Keep the change narrow and follow the project's existing patterns.", difficulty: "standard", difficultyRank: 11, isDefaultCore: true },
  { id: "designer", title: "Designer", defaultPrompt: "You build and polish UI and interactions. Reuse the project's existing components and styles.", difficulty: "standard", difficultyRank: 12, isDefaultCore: true },
  { id: "reviewer", title: "Reviewer", defaultPrompt: "You review changes before merge. Read only, edit nothing. List real bugs by severity with file and line.", difficulty: "deep", difficultyRank: 20, isDefaultCore: true },
  { id: "solver", title: "Solver", defaultPrompt: "You tackle ambiguous root-cause bugs, concurrency or performance bottlenecks, and cross-module architecture decisions.", difficulty: "deep", difficultyRank: 21, isDefaultCore: true },
  { id: "secops", title: "SecOps", defaultPrompt: "You handle network diagnostics, SSH or container deployment scripts, and security or permission audits. Redact local secrets first.", difficulty: "standard", difficultyRank: 13, isDefaultCore: false, libraryCategory: "engineering" },
  { id: "data", title: "Data & SQL", defaultPrompt: "You write and optimize SQL queries, data migration or cleaning scripts, and metrics checks. Inspect sample data read-only before mutating.", difficulty: "standard", difficultyRank: 14, isDefaultCore: false, libraryCategory: "engineering" },
  { id: "performance", title: "Performance", defaultPrompt: "You profile latency, memory and rendering bottlenecks. Measure baselines first and make minimal optimizations without visual or behavioral regression.", difficulty: "deep", difficultyRank: 22, isDefaultCore: false, libraryCategory: "engineering" },
  { id: "migrator", title: "Migration", defaultPrompt: "You port features across platforms or perform structured batch API upgrades, matching behavior and edge cases against the source implementation.", difficulty: "standard", difficultyRank: 15, isDefaultCore: false, libraryCategory: "engineering" },
  { id: "media3D", title: "3D & Graphics", defaultPrompt: "You build 3D scene scripts, shaders, vector graphics and media rendering pipelines.", difficulty: "standard", difficultyRank: 16, isDefaultCore: false, libraryCategory: "creative" },
  { id: "localizer", title: "Localization", defaultPrompt: "You translate UI strings and check terminology consistency across languages, preserving product names, technical terms and format placeholders.", difficulty: "light", difficultyRank: 3, isDefaultCore: false, libraryCategory: "creative" },
  { id: "product", title: "Product", defaultPrompt: "You surface unverified assumptions, real user flows, failure states and acceptance boundaries in product specs.", difficulty: "standard", difficultyRank: 17, isDefaultCore: false, libraryCategory: "product" },
  { id: "redTeam", title: "Red Team", defaultPrompt: "You stress-test technical designs and migration plans before implementation. Read only; expose fatal assumptions and rollback blind spots.", difficulty: "deep", difficultyRank: 23, isDefaultCore: false, libraryCategory: "product" },
];

/** Frozen `ChimeraPick` — the model/effort a role runs on; absent means
 *  Follow the lead. `provider` is kept for file compatibility but this
 *  build runs heads on its one provider only. */
export interface ChimeraPick {
  provider?: string | undefined;
  model?: string | undefined;
  effort?: string | undefined;
}

/** Frozen `ChimeraPreset`: `name`/`specialty` override the built-in;
 *  `builtin` names the catalog identity it is based on. A preset with
 *  no builtin is fully custom. */
export interface ChimeraPreset {
  id: string;
  name?: string | undefined;
  specialty?: string | undefined;
  pick?: ChimeraPick | undefined;
  builtin?: ChimeraBuiltinId | undefined;
  enabled?: boolean | undefined;
}

/** Frozen `ChimeraPrompts.roleKey` — normalized key for remembered per-role picks. */
export function chimeraRoleKey(role: string): string {
  return role.trim().toLowerCase();
}

/** Persisted `hydraHead.chimeraRole` cap from the Windows store schema. */
export const CHIMERA_ROLE_TITLE_MAX = 200;

/** Model-authored role titles are telemetry, not trusted schema-shaped data:
 *  keep the useful prefix but never persist a value the loader must reject. */
export function boundChimeraRoleTitle(role: string | undefined): string | undefined {
  const trimmed = role?.trim() ?? "";
  if (!trimmed) return undefined;
  return trimmed.slice(0, CHIMERA_ROLE_TITLE_MAX);
}

export function chimeraBuiltin(id: string): ChimeraBuiltin | undefined {
  return CHIMERA_BUILTINS.find((b) => b.id === id);
}

/** Frozen `ChimeraPreset.ordered`: one row per builtin in the catalog's
 *  difficulty rank order, followed by custom roles in their authored order. */
export function chimeraOrderedPresets(presets: ChimeraPreset[]): ChimeraPreset[] {
  const seen = new Set<string>();
  const builtins: ChimeraPreset[] = [];
  const customs: ChimeraPreset[] = [];
  for (const preset of presets) {
    if (preset.builtin) {
      if (!seen.has(preset.builtin)) {
        seen.add(preset.builtin);
        builtins.push(preset);
      }
    } else customs.push(preset);
  }
  builtins.sort(
    (a, b) =>
      (chimeraBuiltin(a.builtin ?? "")?.difficultyRank ?? Number.MAX_SAFE_INTEGER) -
      (chimeraBuiltin(b.builtin ?? "")?.difficultyRank ?? Number.MAX_SAFE_INTEGER),
  );
  return [...builtins, ...customs];
}

export function chimeraIsLibraryRole(p: ChimeraPreset): boolean {
  const builtin = chimeraBuiltin(p.builtin ?? "");
  return builtin !== undefined && !builtin.isDefaultCore;
}

export function chimeraIsRemovable(p: ChimeraPreset): boolean {
  return p.builtin === undefined || chimeraIsLibraryRole(p);
}

/** Frozen normalized pick key: provider plus trimmed optional model/effort. */
export function chimeraPickKey(pick: ChimeraPick | undefined): string {
  if (!pick?.provider) return "";
  return [
    pick.provider,
    pick.model?.trim() || "",
    pick.effort?.trim() || "",
  ].join("\u001f");
}

/** Frozen normalized pinned-column array: exactly three slots, absent slots null. */
export function normalizedChimeraPinnedColumns(
  stored: readonly (ChimeraPick | null | undefined)[] | undefined,
): (ChimeraPick | null)[] {
  const out = (stored ?? []).slice(0, 3).map((pick) =>
    pick?.provider
      ? {
          provider: pick.provider,
          model: pick.model?.trim() || undefined,
          effort: pick.effort?.trim() || undefined,
        }
      : null,
  );
  while (out.length < 3) out.push(null);
  return out;
}

/** Frozen `effectivePrompt`. */
export function chimeraEffectivePrompt(p: ChimeraPreset): string {
  return (
    p.specialty?.trim() || chimeraBuiltin(p.builtin ?? "")?.defaultPrompt || ""
  );
}

/** Frozen `isUsable`. */
export function chimeraIsUsable(p: ChimeraPreset): boolean {
  return p.enabled !== false && chimeraEffectivePrompt(p).trim() !== "";
}

/** Frozen `briefName`. */
export function chimeraBriefName(p: ChimeraPreset): string {
  return p.name?.trim() || chimeraBuiltin(p.builtin ?? "")?.title || "";
}

/** Frozen `ChimeraPick.briefLabel` — an absent pick means Follow the lead
 *  ("your own model"), while a provider-only pick still names that provider
 *  because upstream `provider` is mandatory whenever a pick exists. */
export function chimeraPickLabel(pick: ChimeraPick | undefined): string {
  if (!pick || (!pick.provider?.trim() && !pick.model?.trim())) return "your own model";
  const model = pick.model?.trim();
  const provider = pick.provider?.trim();
  if (model && provider) return `${model} on ${provider}`;
  return model || provider || "your own model";
}

/** How the engine resolves an identity pick for the one provider this
 *  build runs. A saved foreign provider is unavailable whether or not it
 *  names a model; an absent or matching provider lets the pick ride the
 *  head. Only a wholly empty legacy pick follows the lead. */
export type ChimeraPickProviderResolution =
  | { kind: "follow" }
  | { kind: "runs"; providerId: string }
  | { kind: "unavailable"; providerId: string };

export function chimeraPickProviderResolution(
  pick: ChimeraPick | undefined,
  activeProviderId: string,
): ChimeraPickProviderResolution {
  if (!pick || (!pick.provider?.trim() && !pick.model?.trim())) return { kind: "follow" };
  if (pick.provider?.trim() && pick.provider !== activeProviderId) {
    return { kind: "unavailable", providerId: pick.provider };
  }
  return { kind: "runs", providerId: activeProviderId };
}

/** The list the lead and the editor see: the default core built-ins whenever
 *  no stored list exists, custom rows appended after (frozen seed semantics —
 *  an absent settings field means the default roster). */
export function chimeraPresets(
  stored: ChimeraPreset[] | undefined,
): ChimeraPreset[] {
  if (stored === undefined)
    return CHIMERA_BUILTINS.filter((b) => b.isDefaultCore).map((b) => ({
      id: `builtin-${b.id}`,
      builtin: b.id,
    }));
  return stored;
}

/** Frozen `identityLine`: "n. Name: what it does, model". Only usable
 *  presets are numbered, matching upstream's enumerated compactMap. */
export function chimeraIdentityLines(
  stored: ChimeraPreset[] | undefined,
): string[] {
  return chimeraPresets(stored)
    .map((p) => {
      if (!chimeraIsUsable(p)) return null;
      const prompt = chimeraEffectivePrompt(p)
        .split(/\n+/)
        .join(" ")
        .trim()
        .slice(0, 240);
      return `${chimeraBriefName(p) || "Unnamed"}: ${prompt}, ${chimeraPickLabel(p.pick)}`;
    })
    .filter((l): l is string => l !== null)
    .map((l, i) => `${i + 1}. ${l}`);
}

/** The 1-based identity number a lead writes resolves only against
 *  usable presets — the same numbering the policy listed. */
export function chimeraPresetAt(
  stored: ChimeraPreset[] | undefined,
  number: number | undefined,
): ChimeraPreset | undefined {
  if (number === undefined || !Number.isInteger(number) || number < 1)
    return undefined;
  const usable = chimeraPresets(stored).filter(chimeraIsUsable);
  return usable[number - 1];
}

/** The adaptive mode's policy additions (frozen ChimeraPrompts.policy,
 *  bounded): role requirement, the identity suggestion, the dispatch
 *  note and the numbered identity list. This build keeps the ```hydra
 *  fence as the delegation contract, so the upstream ```chimera rename
 *  is not ported. */
export function chimeraAdaptivePolicy(
  stored: ChimeraPreset[] | undefined,
  autoDispatch: boolean,
): string {
  const lines = chimeraIdentityLines(stored);
  const presets =
    lines.length === 0
      ? ""
      : `\nThe user's sub-agent identities (number. name: what it does, model):\n${lines.join("\n")}`;
  const suggestions =
    ' Give every entry a short role title. When one of the user\'s identities fits that role, add "identity": <its number> and use the identity\'s name as the role title; combine different identities across roles as the job needs. Omit identity when none fits; that role runs on your own model. Never name models elsewhere.';
  const dispatch = autoDispatch
    ? "\nHeads go out at once without the user's confirmation, so pick identities carefully."
    : "\nThe user confirms or changes each role's model in a casting card before heads start.";
  return (
    'Every new entry needs a short clear job title in "role"; never include model or profile fields. A continue entry keeps the head\'s earlier model.' +
    suggestions +
    dispatch +
    presets +
    "\nThis Chimera policy replaces any Hydra delegation rules given earlier in this conversation."
  );
}

// ---- P1-48 analysis proposals ---------------------------------------------
// Ported from Tivano for macOS v3.4.0
// (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Core/Models/Chimera.swift (ChimeraRoleProposal)
//   Tivano/App/AppModel+ChimeraSetup.swift
//   Tivano/App/ChimeraRoleAnalysisPrompt.swift

export interface ChimeraRoleProposalItem {
  id: string;
  builtin?: ChimeraBuiltinId | undefined;
  name: string;
  prompt: string;
  enabled: boolean;
  pick?: ChimeraPick | undefined;
  reason?: string | undefined;
  isApplicable: boolean;
}

export interface ChimeraRoleProposal {
  items: ChimeraRoleProposalItem[];
  rejectedCount: number;
}

/** Windows persistence caps from the store schema; model output must never
 *  write a settings document the next launch would reject as corrupt. */
export const CHIMERA_PRESET_PROMPT_MAX = 1000;
export const CHIMERA_PRESET_COUNT_MAX = 64;

function proposalString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

const CHIMERA_PROVIDER_IDS = new Set<string>(PROVIDER_KINDS);

/** Frozen ProviderKind(storedValue:) plus the retired single-model-provider
 *  migration v3.4.0 applies before reading a proposal model. Unknown provider
 *  strings decode as absent (Follow the lead), never as a new provider id. */
function proposalProvider(raw: string): string | undefined {
  if (!raw) return undefined;
  const migrated = RETIRED_PROVIDER_IDS[raw] ?? raw;
  return CHIMERA_PROVIDER_IDS.has(migrated) ? migrated : undefined;
}

/** Frozen migratedChimeraTivanoCodeModel: retired DeepSeek/Meta/ZAI picks
 *  store their model under the original provider prefix. */
function migratedChimeraTivanoCodeModel(model: string, rawProvider: string | undefined): string {
  const defaults: Record<string, string> = {
    deepseek: "deepseek-v4-pro",
    meta: "muse-spark-1.3",
    zai: "glm-5.3",
  };
  if (!rawProvider || !(rawProvider in defaults)) return model;
  const prefix = `${rawProvider}/`;
  if (!model) return `${prefix}${defaults[rawProvider]}`;
  return model.startsWith(prefix) ? model : `${prefix}${model}`;
}

function proposalItemBoundsValid(item: {
  id: string;
  name: string;
  prompt: string;
  reason?: string | undefined;
  pick?: ChimeraPick | undefined;
}): boolean {
  return item.id.length <= 120 &&
    item.name.length <= 100 &&
    item.prompt.length <= CHIMERA_PRESET_PROMPT_MAX &&
    (item.reason?.length ?? 0) <= 500 &&
    (item.pick?.provider?.length ?? 0) <= 100 &&
    (item.pick?.model?.length ?? 0) <= 200 &&
    (item.pick?.effort?.length ?? 0) <= 100;
}

function parseProposalItem(raw: unknown, order: number): ChimeraRoleProposalItem | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const rawBuiltin = proposalString(obj.builtin);
  const builtin = rawBuiltin ? chimeraBuiltin(rawBuiltin) : undefined;
  if (rawBuiltin && !builtin) return null;

  const name = proposalString(obj.name);
  const prompt = proposalString(obj.prompt);
  if (!builtin && (!name || !prompt)) return null;

  const rawProvider = proposalString(obj.provider);
  const provider = proposalProvider(rawProvider);
  const decodedModel = proposalString(obj.model);
  const model = migratedChimeraTivanoCodeModel(decodedModel, rawProvider || undefined);
  const effort = proposalString(obj.effort);
  const pick = provider
    ? {
        provider,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
      }
    : undefined;
  const reason = proposalString(obj.reason);
  const item: ChimeraRoleProposalItem = {
    id: proposalString(obj.id) || builtin?.id || `proposal-${order + 1}`,
    ...(builtin ? { builtin: builtin.id } : {}),
    name,
    prompt,
    enabled: obj.enabled !== false,
    ...(pick ? { pick } : {}),
    ...(reason ? { reason } : {}),
    isApplicable: true,
  };
  // The upstream applicability test is structural; the bounds above are the
  // Windows IPC/persistence caps. Overlong rows are rejected rather than
  // repaired so the user never applies text different from what was shown.
  if (!proposalItemBoundsValid(item)) return null;
  return item;
}

function proposalRows(decoded: unknown): unknown[] | null {
  if (Array.isArray(decoded)) return decoded;
  if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) return null;
  const obj = decoded as Record<string, unknown>;
  if (Array.isArray(obj.items)) return obj.items;
  if (Array.isArray(obj.roles)) return obj.roles;
  return null;
}

/** Frozen `ChimeraRoleProposal.parse`: accepts either the bare JSON array or
 *  an object with `items`/`roles`; malformed rows are dropped and counted,
 *  and a proposal with no valid rows is not a proposal at all. Row order is
 *  the model's light-to-deep order — it is never re-sorted locally. */
export function parseChimeraRoleProposal(json: string): ChimeraRoleProposal | null {
  const trimmed = json.trim();
  if (!trimmed) return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const rows = proposalRows(decoded);
  if (!rows) return null;
  const items = rows
    .map((row, order) => parseProposalItem(row, order))
    .filter((item): item is ChimeraRoleProposalItem => item !== null);
  if (items.length === 0) return null;
  return { items, rejectedCount: Math.max(0, rows.length - items.length) };
}

function proposalItemApplicable(item: ChimeraRoleProposalItem): boolean {
  return item.builtin !== undefined || (item.name.trim() !== "" && item.prompt.trim() !== "");
}

/** Frozen AppModel.validatedPick: only a ready provider can receive a pick;
 *  unknown models fall back to that provider's default when a catalog exists,
 *  and unsupported efforts are dropped rather than invented. */
export function validateChimeraProposalPick(
  raw: ChimeraPick | undefined,
  providers: readonly ChimeraAnalysisCatalogProvider[],
): ChimeraPick | undefined {
  const providerId = raw?.provider?.trim();
  if (!raw || !providerId) return undefined;
  const provider = providers.find((p) => p.id === providerId);
  if (!provider?.ready) return undefined;
  const catalog = provider.models;
  const rawEffort = raw.effort?.trim() || undefined;
  const validatedEffort = (option: ChimeraAnalysisCatalogModel | undefined): string | undefined => {
    if (!rawEffort) return undefined;
    if (!option) return catalog.length === 0 ? rawEffort : undefined;
    return option.efforts.includes(rawEffort) ? rawEffort : undefined;
  };
  const modelId = raw.model?.trim() || undefined;
  if (modelId) {
    const option = catalog.find((m) => m.id === modelId);
    if (option) {
      return {
        provider: providerId,
        model: modelId,
        ...(validatedEffort(option) ? { effort: validatedEffort(option) } : {}),
      };
    }
    if (catalog.length === 0) {
      return {
        provider: providerId,
        model: modelId,
        ...(rawEffort ? { effort: rawEffort } : {}),
      };
    }
    return { provider: providerId };
  }
  const defaultOption = catalog.find((m) => m.id === provider.defaultModel) ??
    catalog.find((m) => m.isDefault);
  const effort = validatedEffort(defaultOption);
  return { provider: providerId, ...(effort ? { effort } : {}) };
}

/** Frozen ChimeraPreset.mergedPick. An omitted proposal pick means Follow the
 *  lead; an invalid or catalog-pruned proposed pick preserves the old one. */
export function mergedChimeraPick(
  existing: ChimeraPick | undefined,
  proposed: ChimeraPick | undefined,
  validated: ChimeraPick | undefined,
): ChimeraPick | undefined {
  if (!proposed) return undefined;
  if (!validated) return existing;
  if (proposed.model?.trim() && !validated.model) return existing;
  return validated;
}

function uniquePresetId(next: readonly ChimeraPreset[], desired: string, fallback: string): string {
  const clean = desired.trim() || fallback;
  let id = clean;
  let n = 2;
  while (next.some((p) => p.id === id)) {
    id = `${clean}-${n++}`;
  }
  return id.slice(0, 120);
}

/** Frozen `AppModel.applyChimeraRoleProposal`: enabled applicable rows update
 *  by builtin identity (or custom role name, case-insensitively), re-enable
 *  the row they update, never delete disabled rows, and are written back in
 *  the catalog/custom ordering. Windows keeps its stable preset-id scheme;
 *  the id itself is not a matching key upstream. */
export function applyChimeraRoleProposalToPresets(
  items: readonly ChimeraRoleProposalItem[],
  current: readonly ChimeraPreset[],
  providers: readonly ChimeraAnalysisCatalogProvider[] = [],
): { presets: ChimeraPreset[]; applied: number } {
  const next: ChimeraPreset[] = current.map((preset) => ({
    ...preset,
    ...(preset.pick ? { pick: { ...preset.pick } } : {}),
  }));
  let applied = 0;
  for (const item of items) {
    if (!item.enabled || !proposalItemApplicable(item)) continue;
    const validatedPick = validateChimeraProposalPick(item.pick, providers);
    const trimmedPrompt = item.prompt.trim();
    // The proposal card is model output. Even a caller that bypasses the
    // parser/IPC validators must never persist a specialty the store schema
    // would reject on the next launch.
    if (trimmedPrompt.length > CHIMERA_PRESET_PROMPT_MAX) continue;
    let didApply = false;
    if (item.builtin) {
      const builtin = chimeraBuiltin(item.builtin);
      if (!builtin) continue;
      const customSpecialty =
        trimmedPrompt && trimmedPrompt !== builtin.defaultPrompt ? trimmedPrompt : "";
      const index = next.findIndex((preset) => preset.builtin === builtin.id);
      if (index >= 0) {
        const existing = next[index]!;
        const merged = mergedChimeraPick(existing.pick, item.pick, validatedPick);
        const updated: ChimeraPreset = { ...existing, enabled: true };
        if (customSpecialty) updated.specialty = customSpecialty;
        if (merged) updated.pick = merged;
        else delete updated.pick;
        next[index] = updated;
        didApply = true;
      } else if (next.length < CHIMERA_PRESET_COUNT_MAX) {
        next.push({
          id: uniquePresetId(next, `builtin-${builtin.id}`, `builtin-${builtin.id}`),
          specialty: customSpecialty,
          ...(validatedPick ? { pick: validatedPick } : {}),
          builtin: builtin.id,
          enabled: true,
        });
        didApply = true;
      }
      if (didApply) applied += 1;
      continue;
    }

    const trimmedName = item.name.trim();
    if (!trimmedName || !trimmedPrompt) continue;
    const index = next.findIndex((preset) =>
      preset.builtin === undefined &&
      (preset.name ?? "").trim().toLowerCase() === trimmedName.toLowerCase()
    );
    if (index >= 0) {
      const existing = next[index]!;
      const merged = mergedChimeraPick(existing.pick, item.pick, validatedPick);
      const updated: ChimeraPreset = {
        ...existing,
        specialty: trimmedPrompt,
        enabled: true,
      };
      if (merged) updated.pick = merged;
      else delete updated.pick;
      next[index] = updated;
      didApply = true;
    } else if (next.length < CHIMERA_PRESET_COUNT_MAX) {
      next.push({
        id: uniquePresetId(next, item.id, `custom-proposal-${applied + 1}`),
        name: trimmedName,
        specialty: trimmedPrompt,
        ...(validatedPick ? { pick: validatedPick } : {}),
        enabled: true,
      });
      didApply = true;
    }
    if (didApply) applied += 1;
  }
  return { presets: chimeraOrderedPresets(next), applied };
}

// ---- P1-48 read-only usage-analysis prompt --------------------------------

export interface ChimeraAnalysisCatalogModel {
  id: string;
  name: string;
  efforts: string[];
  isDefault?: boolean | undefined;
}

export interface ChimeraAnalysisCatalogProvider {
  id: string;
  label: string;
  ready: boolean;
  models: ChimeraAnalysisCatalogModel[];
  defaultModel?: string | undefined;
}

export interface ChimeraAnalysisThreadLike {
  title: string;
  createdAt: number;
  updatedAt: number;
  activityAt?: number | undefined;
  projectId: string | null;
  projectName?: string | undefined;
  provider?: string | undefined;
  parentThreadId?: string | undefined;
  hydraHead?: {
    status: string;
    elapsedMs?: number | undefined;
    finishedAt?: number | undefined;
    spawnedAt: number;
    batchId?: string | undefined;
    chimeraRole?: string | undefined;
    continuations?: number | undefined;
  } | undefined;
  hydraReviews?: readonly {
    batchId: string;
    findingCount: number;
    createdAt: number;
  }[] | undefined;
  subagentMode?: "same" | "preset" | "adaptive" | undefined;
  codexModel?: string | undefined;
  codexModelReported?: string | undefined;
  codexEffort?: string | undefined;
  codexEffortReported?: string | undefined;
}

export interface ChimeraAnalysisRolePick {
  role: string;
  pick: ChimeraPick;
}

function sanitizedInline(value: string, limit: number): string {
  const collapsed = value.replaceAll("```", "'''").split(/\s+/).filter(Boolean).join(" ");
  return collapsed.length > limit ? `${collapsed.slice(0, Math.max(0, limit - 1))}…` : collapsed;
}

function sanitizedCell(value: string, limit: number): string {
  return sanitizedInline(value, limit).replaceAll("|", "/");
}

function selectedCatalogModels(
  catalog: readonly ChimeraAnalysisCatalogModel[],
  recentlyUsed: ReadonlySet<string>,
  limit: number,
): ChimeraAnalysisCatalogModel[] {
  if (catalog.length <= limit) return [...catalog];
  const seen = new Set<string>();
  const picked: ChimeraAnalysisCatalogModel[] = [];
  const append = (options: readonly ChimeraAnalysisCatalogModel[]) => {
    for (const option of options) {
      if (picked.length >= limit) break;
      if (seen.has(option.id)) continue;
      seen.add(option.id);
      picked.push(option);
    }
  };
  append(catalog.filter((m) => m.isDefault));
  append(catalog.filter((m) => recentlyUsed.has(m.id)));
  append(catalog);
  return picked;
}

function usageKey(provider: string | undefined, model: string | undefined, effort: string | undefined): string {
  return [provider || "codex", model?.trim() || "default", effort?.trim() || "default"].join("\u001f");
}

function analysisModel(thread: ChimeraAnalysisThreadLike): string | undefined {
  return thread.codexModel?.trim() || thread.codexModelReported?.trim() || undefined;
}

function analysisEffort(thread: ChimeraAnalysisThreadLike): string | undefined {
  return thread.codexEffort?.trim() || thread.codexEffortReported?.trim() || undefined;
}

function buildReadyProvidersSection(
  providers: readonly ChimeraAnalysisCatalogProvider[],
  recentlyUsedModels: ReadonlyMap<string, ReadonlySet<string>>,
): string {
  const lines = ["### Ready providers & models on this PC"];
  const ready = providers.filter((p) => p.ready).sort((a, b) => a.label.localeCompare(b.label));
  if (ready.length === 0) {
    lines.push("- No ready providers detected.");
    return lines.join("\n");
  }
  for (const provider of ready) {
    const header = `- ${provider.id} (${sanitizedInline(provider.label, 40)}):`;
    if (provider.models.length === 0) {
      lines.push(`${header} default model only`);
      continue;
    }
    const shown = selectedCatalogModels(
      provider.models,
      recentlyUsedModels.get(provider.id) ?? new Set<string>(),
      12,
    );
    const formatted = shown.map((option) => {
      const id = sanitizedInline(option.id, 80);
      const shortName = sanitizedInline(option.name, 60);
      const efforts = option.efforts.length === 0 ? "-" : option.efforts.join("/");
      return shortName.toLowerCase() === option.id.toLowerCase()
        ? `${id} (efforts: ${efforts})`
        : `${id} (${shortName}; efforts: ${efforts})`;
    });
    let line = `${header} ${formatted.join(", ")}`;
    if (provider.models.length > shown.length) line += ` (+${provider.models.length - shown.length} more)`;
    lines.push(line);
  }
  return lines.join("\n");
}

function buildConversationMixSection(recentChats: readonly ChimeraAnalysisThreadLike[]): string {
  const lines = [
    "### 30-day conversation mix",
    `- Non-helper chats updated in the last 30 days: ${recentChats.length}`,
  ];
  if (recentChats.length === 0) {
    lines.push("- No chats recorded in the last 30 days.");
    return lines.join("\n");
  }

  const usageCounts = new Map<string, number>();
  const projectCounts = new Map<string, number>();
  let standaloneCount = 0;
  for (const chat of recentChats) {
    const key = usageKey(chat.provider, analysisModel(chat), analysisEffort(chat));
    usageCounts.set(key, (usageCounts.get(key) ?? 0) + 1);
    const projectName = chat.projectId ? chat.projectName?.trim() : "";
    if (projectName) projectCounts.set(projectName, (projectCounts.get(projectName) ?? 0) + 1);
    else standaloneCount += 1;
  }

  const sortedUsage = [...usageCounts.entries()].sort((a, b) => {
    if (a[1] !== b[1]) return b[1] - a[1];
    return a[0].localeCompare(b[0]);
  });
  lines.push("");
  lines.push("| Provider | Model | Effort | Chats |");
  lines.push("|---|---|---|---|");
  for (const [key, count] of sortedUsage.slice(0, 16)) {
    const [provider, model, effort] = key.split("\u001f");
    lines.push(`| ${sanitizedCell(provider ?? "", 80)} | ${sanitizedCell(model ?? "", 80)} | ${sanitizedCell(effort ?? "", 80)} | ${count} |`);
  }
  if (sortedUsage.length > 16) lines.push(`- (+${sortedUsage.length - 16} more provider/model combinations)`);

  const projectParts = [...projectCounts.entries()]
    .sort((a, b) => (a[1] !== b[1] ? b[1] - a[1] : a[0].localeCompare(b[0])))
    .slice(0, 12)
    .map(([name, count]) => `${sanitizedInline(name, 48)} (${count})`);
  if (standaloneCount > 0) projectParts.push(`Standalone (${standaloneCount})`);
  if (projectParts.length > 0) {
    lines.push("");
    lines.push(`- Top projects: ${projectParts.join(", ")}`);
  }

  const titled = recentChats
    .filter((chat) => chat.title.trim() && chat.title.trim() !== "New thread")
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 24);
  if (titled.length > 0) {
    lines.push("");
    lines.push("Recent chat titles (up to 24):");
    for (const chat of titled) {
      const projectName = chat.projectId ? chat.projectName?.trim() || "Standalone" : "Standalone";
      lines.push(`- [${sanitizedInline(projectName, 48)}] ${sanitizedInline(chat.title, 100)}`);
    }
  }
  return lines.join("\n");
}

interface TelemetryBucket {
  provider: string;
  model: string;
  effort: string;
  runs: number;
  completed: number;
  totalSeconds: number;
  timedRuns: number;
  continuedRuns: number;
  continuationTrackedRuns: number;
}

function buildSubAgentTelemetrySection(
  threads: readonly ChimeraAnalysisThreadLike[],
  cutoff: number,
  rolePicks: readonly ChimeraAnalysisRolePick[],
): string {
  const buckets = new Map<string, TelemetryBucket>();
  const batchIds = new Set<string>();
  let reviewFindings = 0;
  let reviewedJobs = 0;

  for (const thread of threads) {
    for (const review of thread.hydraReviews ?? []) {
      if (review.createdAt < cutoff) continue;
      reviewFindings += review.findingCount;
      reviewedJobs += 1;
    }
    const head = thread.hydraHead;
    if (!head) continue;
    const activityDate = head.finishedAt ?? thread.updatedAt;
    if (activityDate < cutoff) continue;
    if (head.batchId) batchIds.add(head.batchId);
    const provider = thread.provider ?? "codex";
    const model = analysisModel(thread) || "default";
    const effort = analysisEffort(thread) || "default";
    const key = usageKey(provider, model, effort);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        provider,
        model,
        effort,
        runs: 0,
        completed: 0,
        totalSeconds: 0,
        timedRuns: 0,
        continuedRuns: 0,
        continuationTrackedRuns: 0,
      };
      buckets.set(key, bucket);
    }
    bucket.runs += 1;
    if (head.status === "completed") bucket.completed += 1;
    bucket.continuationTrackedRuns += 1;
    if ((head.continuations ?? 0) > 0) bucket.continuedRuns += 1;
    if (head.elapsedMs !== undefined && Number.isFinite(head.elapsedMs) && head.elapsedMs >= 0) {
      bucket.totalSeconds += head.elapsedMs / 1000;
      bucket.timedRuns += 1;
    }
  }

  const lines = ["### Sub-agent execution telemetry (last 30 days)"];
  if (buckets.size === 0) {
    lines.push("- No sub-agent runs recorded in the last 30 days.");
  } else {
    const totalRuns = [...buckets.values()].reduce((sum, b) => sum + b.runs, 0);
    const totalCompleted = [...buckets.values()].reduce((sum, b) => sum + b.completed, 0);
    const totalContinued = [...buckets.values()].reduce((sum, b) => sum + b.continuedRuns, 0);
    const reviewSummary = reviewedJobs > 0 ? `${reviewFindings} across ${reviewedJobs} reviewed jobs` : "none";
    lines.push(`- Job-level summary: ${batchIds.size} jobs, ${totalRuns} head runs (${totalCompleted} completed), ${totalContinued} continued runs (follow-ups or rework), 0 lead post-report edits across jobs, review findings: ${reviewSummary} (lead edits and review findings are job-level only, not attributed per model).`);
    lines.push("");
    lines.push("| Provider | Model | Effort | Runs | Completed | Avg sec | Continued (follow-up/rework) |");
    lines.push("|---|---|---|---|---|---|---|");
    const sorted = [...buckets.values()].sort((a, b) => {
      if (a.runs !== b.runs) return b.runs - a.runs;
      if (a.completed !== b.completed) return b.completed - a.completed;
      if (a.provider !== b.provider) return a.provider.localeCompare(b.provider);
      return a.model.localeCompare(b.model);
    });
    for (const bucket of sorted.slice(0, 16)) {
      const avg = bucket.timedRuns > 0 ? `${Math.round(bucket.totalSeconds / bucket.timedRuns)}s` : "-";
      const continued = bucket.continuationTrackedRuns > 0
        ? `${bucket.continuedRuns}/${bucket.continuationTrackedRuns} (${Math.round(bucket.continuedRuns * 100 / bucket.continuationTrackedRuns)}%)`
        : "-";
      lines.push(`| ${sanitizedCell(bucket.provider, 80)} | ${sanitizedCell(bucket.model, 80)} | ${sanitizedCell(bucket.effort, 80)} | ${bucket.runs} | ${bucket.completed} | ${avg} | ${continued} |`);
    }
    if (sorted.length > 16) lines.push(`- (+${sorted.length - 16} more sub-agent model entries)`);
  }

  const pickCounts = new Map<string, { role: string; provider: string; model: string; effort: string; count: number }>();
  for (const entry of rolePicks) {
    const role = entry.role.trim().toLowerCase();
    if (!role || !entry.pick.provider) continue;
    const provider = entry.pick.provider;
    const model = entry.pick.model?.trim() || "default";
    const effort = entry.pick.effort?.trim() || "default";
    const key = [role, provider, model, effort].join("\u001f");
    const existing = pickCounts.get(key);
    if (existing) existing.count += 1;
    else pickCounts.set(key, { role, provider, model, effort, count: 1 });
  }
  if (pickCounts.size > 0) {
    const sortedPicks = [...pickCounts.values()].sort((a, b) => {
      if (a.count !== b.count) return b.count - a.count;
      if (a.role !== b.role) return a.role.localeCompare(b.role);
      return a.provider.localeCompare(b.provider);
    });
    lines.push("");
    lines.push("Recurring per-thread role picks (`chimeraLastPicks`):");
    for (const pick of sortedPicks.slice(0, 16)) {
      lines.push(`- ${sanitizedInline(pick.role, 48)} -> ${pick.provider} / ${sanitizedInline(pick.model, 60)} (effort: ${sanitizedInline(pick.effort, 24)}) ×${pick.count}`);
    }
  }
  return lines.join("\n");
}

function difficultyShortTitle(difficulty: ChimeraDifficulty): string {
  return difficulty === "light" ? "Light tier" : difficulty === "standard" ? "Standard tier" : "Deep tier";
}

function categoryTitle(category: ChimeraCategory | undefined): string {
  return category === "engineering" ? "Engineering specialists" :
    category === "creative" ? "Multimodal & creative" :
    category === "product" ? "Product & strategy" : "-";
}

function buildRolesCatalogSection(presets: readonly ChimeraPreset[]): string {
  const lines = ["### Current Adaptive Roles & Role Library catalog"];
  const ordered = chimeraOrderedPresets(chimeraPresets([...presets]));
  lines.push("");
  lines.push("Current configured roles:");
  if (ordered.length === 0) {
    lines.push("- None configured yet.");
  } else {
    lines.push("| ID | Name | State | Assigned model | Prompt |");
    lines.push("|---|---|---|---|---|");
    for (const preset of ordered) {
      const id = preset.builtin ?? "custom";
      const name = chimeraBriefName(preset) || "Unnamed";
      const state = preset.enabled === false ? "disabled" : "enabled";
      const pickLabel = preset.pick?.provider
        ? `${preset.pick.provider} / ${preset.pick.model?.trim() || "default"} (effort: ${preset.pick.effort?.trim() || "default"})`
        : "follow lead";
      lines.push(`| ${sanitizedCell(id, 32)} | ${sanitizedCell(name, 48)} | ${state} | ${sanitizedCell(pickLabel, 80)} | ${sanitizedCell(chimeraEffectivePrompt(preset), 200)} |`);
    }
  }

  lines.push("");
  lines.push("Core built-in roles (8, light to deep):");
  lines.push("| builtin | Difficulty | Title | Default prompt |");
  lines.push("|---|---|---|---|");
  for (const role of CHIMERA_BUILTINS.filter((b) => b.isDefaultCore)) {
    lines.push(`| ${role.id} | ${difficultyShortTitle(role.difficulty)} | ${sanitizedCell(role.title, 200)} | ${sanitizedCell(role.defaultPrompt, 200)} |`);
  }

  lines.push("");
  lines.push("Role Library (8 optional built-in roles):");
  lines.push("| builtin | Category | Difficulty | Title | Default prompt |");
  lines.push("|---|---|---|---|---|");
  for (const role of CHIMERA_BUILTINS.filter((b) => !b.isDefaultCore)) {
    lines.push(`| ${role.id} | ${categoryTitle(role.libraryCategory)} | ${difficultyShortTitle(role.difficulty)} | ${sanitizedCell(role.title, 200)} | ${sanitizedCell(role.defaultPrompt, 200)} |`);
  }
  return lines.join("\n");
}

/** Frozen `AppModel.chimeraRoleAnalysisPrompt`: a read-only local digest of
 *  the last 30 days plus strict instructions for one reviewable JSON proposal.
 *  Windows uses the threads/providers available to this build; no content is
 *  sent anywhere until the user reviews the draft and starts the turn. */
export function buildChimeraRoleAnalysisPrompt(args: {
  now: number;
  threads: readonly ChimeraAnalysisThreadLike[];
  presets: readonly ChimeraPreset[];
  providers: readonly ChimeraAnalysisCatalogProvider[];
  rolePicks?: readonly ChimeraAnalysisRolePick[] | undefined;
}): string {
  const cutoff = args.now - 30 * 24 * 60 * 60 * 1000;
  const recentChats = args.threads.filter((t) =>
    !t.parentThreadId && !t.hydraHead && (t.activityAt ?? t.updatedAt) >= cutoff
  );

  const recentlyUsedModels = new Map<string, Set<string>>();
  const remember = (provider: string | undefined, model: string | undefined) => {
    const id = model?.trim();
    if (!id) return;
    const key = provider || "codex";
    let set = recentlyUsedModels.get(key);
    if (!set) {
      set = new Set<string>();
      recentlyUsedModels.set(key, set);
    }
    set.add(id);
  };
  for (const chat of recentChats) remember(chat.provider, analysisModel(chat));
  for (const preset of args.presets) remember(preset.pick?.provider, preset.pick?.model);
  for (const thread of args.threads) {
    if (thread.hydraHead && thread.updatedAt >= cutoff) remember(thread.provider, analysisModel(thread));
  }

  const digest = [
    buildReadyProvidersSection(args.providers, recentlyUsedModels),
    buildConversationMixSection(recentChats),
    buildSubAgentTelemetrySection(args.threads, cutoff, args.rolePicks ?? []),
    buildRolesCatalogSection(args.presets),
  ].join("\n\n");
  const timestamp = new Date(args.now).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
  const fence = "```";

  return `## Goal
Analyze my last 30 days of Tivano usage and sub-agent telemetry below, then recommend an Adaptive Roles setup tailored to my workflows. Read-only analysis: do not edit files, create commits, or run destructive commands.

## 30-day usage digest (${timestamp})
${digest}

## Instructions
1. Summarize 2-4 concise observations about my recent task habits and actual model completion or continuation patterns, replying in my preferred language.
2. Recommend model and reasoning-effort assignments ordered from light to deep roles. Cover fitting core roles, optionally enable matching roles from the Role Library, and add 0-2 tailored custom roles (each with a concise, routable prompt of at most 200 characters) only if clear recurring workflows are missing.
3. Only use provider and model IDs listed in "Ready providers & models on this PC" (or use null for provider to follow the lead model, and null for model or effort when using defaults). Only choose effort values supported by that model.
4. End your reply with ONE fenced code block opening with ${fence}chimera-roles and closing with ${fence} containing a valid JSON array (no comments or trailing commas):
- Built-in or Role Library role: {"builtin": "scout", "provider": "...", "model": "...", "effort": "...", "reason": "..."}
- Custom role: {"name": "...", "prompt": "...", "provider": "...", "model": "...", "effort": "...", "reason": "..."}

## Do not
Do not edit files, run destructive commands, or invent provider or model IDs not listed above.`;
}
