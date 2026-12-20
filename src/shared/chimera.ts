// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-21.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-27/P1-37 adaptive sub-agent identities. Ported from Tivano for macOS
// v3.4.0 (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Core/Models/Chimera.swift
// Eight default core identities, eight role-library specialists, custom
// presets, per-role model picks, pinned routing columns and auto-dispatch are
// modeled here; provider execution itself remains bounded by the providers
// available to this Windows build.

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
