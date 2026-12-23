// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// ACP model variant folding and provider-id resolution translated from Tivano
// for macOS v3.4.0 (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Core/Models/ModelFamilies.swift (variant collapse)
//   Tivano/Core/Models/Provider.swift (ModelOption.providerID/orderedEfforts)

import type { CodexModelOption, CodexModelVariant, ProviderKind } from "../shared/types";

/** Frozen ProviderKind.namesModelVariants. */
export function namesAcpModelVariants(provider: ProviderKind): boolean {
  return provider === "devin" || provider === "grok";
}

function effortRank(effort: string): number | undefined {
  const ranks: Record<string, number> = {
    off: -1,
    none: 0,
    minimal: 1,
    low: 2,
    medium: 3,
    high: 4,
    xhigh: 5,
    "extra-high": 5,
    extra_high: 5,
    "extra high": 5,
    max: 6,
    ultra: 6,
  };
  return ranks[effort.toLowerCase()];
}

/** Frozen ModelOption.orderedEfforts: known levels low-to-high; unknown levels
 *  keep their relative place instead of being invented or alphabetized. */
export function orderedAcpEfforts(values: readonly string[]): string[] {
  const ranked = values.map((value, offset) => ({ offset, value, rank: effortRank(value) }));
  if (ranked.filter((row) => row.rank !== undefined).length <= 1) return [...values];
  return ranked.sort((lhs, rhs) => {
    if (lhs.rank !== undefined && rhs.rank !== undefined && lhs.rank !== rhs.rank) return lhs.rank - rhs.rank;
    return lhs.offset - rhs.offset;
  }).map((row) => row.value);
}

function effortWord(word: string): string | undefined {
  switch (word.toLowerCase()) {
    case "none": return "none";
    case "minimal": return "minimal";
    case "low": return "low";
    case "medium": return "medium";
    case "high": return "high";
    case "xhigh":
    case "x-high": return "xhigh";
    case "max": return "max";
    default: return undefined;
  }
}

/** Frozen ModelFamilies.parse: read only the variant words at the end of a
 *  provider display name. It deliberately does not understand model versions. */
export function parseAcpModelVariantName(name: string): { base: string; effort?: string | undefined; isFast: boolean } {
  if (name.startsWith("Fusion (") && name.endsWith(")")) {
    const inner = name.slice("Fusion (".length, -1);
    const plus = inner.indexOf(" + ");
    if (plus >= 0) {
      const lead = parseAcpModelVariantName(inner.slice(0, plus));
      return {
        base: `Fusion (${lead.base} + ${inner.slice(plus + 3)})`,
        ...(lead.effort ? { effort: lead.effort } : {}),
        isFast: lead.isFast,
      };
    }
  }
  const words = name.split(/\s+/).filter(Boolean);
  let isFast = false;
  let effort: string | undefined;
  if (words.length > 1 && words[words.length - 1]!.toLowerCase() === "fast") {
    isFast = true;
    words.pop();
  }
  // "Extra High" is one effort in two words, also before "Thinking".
  const pair = words.length - (words[words.length - 1]?.toLowerCase() === "thinking" ? 3 : 2);
  if (pair > 0 && words[pair]?.toLowerCase() === "extra" && words[pair + 1]?.toLowerCase() === "high") {
    words[pair] = "xhigh";
    words.splice(pair + 1, 1);
  }
  if (words.length > 2 && words[words.length - 1]?.toLowerCase() === "thinking") {
    const before = words[words.length - 2]!.toLowerCase();
    if (before === "no") {
      effort = "none";
      words.splice(words.length - 2, 2);
    } else {
      const level = effortWord(before);
      if (level) {
        effort = level;
        words.splice(words.length - 2, 2);
      }
    }
  } else if (words.length > 1) {
    const level = effortWord(words[words.length - 1]!.toLowerCase());
    if (level) {
      effort = level;
      words.pop();
    }
  }
  return { base: words.join(" "), ...(effort ? { effort } : {}), isFast };
}

/** Frozen ModelFamilies.sharedStem: longest shared id prefix cut back to a
 *  separator, so the row id is itself a provider-listed stem where possible. */
function sharedStem(ids: readonly string[]): string | undefined {
  let stem = ids[0];
  if (!stem) return undefined;
  for (const id of ids.slice(1)) {
    let length = 0;
    while (length < stem.length && length < id.length && stem[length] === id[length]) length++;
    stem = stem.slice(0, length);
  }
  if (!ids.includes(stem)) {
    while (stem && !"-_./".includes(stem[stem.length - 1]!)) stem = stem.slice(0, -1);
  }
  while (stem && "-_./".includes(stem[stem.length - 1]!)) stem = stem.slice(0, -1);
  return stem.length >= 2 ? stem : undefined;
}

interface VariantMember {
  option: CodexModelOption;
  effort?: string | undefined;
  isFast: boolean;
}

function family(named: string, members: readonly VariantMember[]): CodexModelOption {
  const variants: CodexModelVariant[] = members.map((member) => ({
    id: member.option.id,
    ...(member.effort ? { effort: member.effort } : {}),
    isFast: member.isFast,
  }));
  const lead = members.find((member) => !member.isFast) ?? members[0]!;
  const bakesEffort = variants.some((variant) => variant.effort !== undefined);
  let efforts: string[] = [];
  let defaultEffort: string | undefined;
  if (bakesEffort) {
    const seen = new Set<string>();
    const listed = variants.flatMap((variant) => variant.effort && !seen.has(variant.effort) ? (seen.add(variant.effort), [variant.effort]) : []);
    efforts = orderedAcpEfforts(listed);
    defaultEffort = listed.join("\0") !== efforts.join("\0")
      ? lead.effort
      : efforts.find((effort) => effort === "medium") ?? efforts.find((effort) => effort === "high") ?? lead.effort;
  } else {
    const scaled = members.find((member) => !member.isFast && member.option.efforts.length)
      ?? members.find((member) => member.option.efforts.length);
    efforts = scaled?.option.efforts ?? [];
    defaultEffort = scaled?.option.defaultEffort;
  }
  return {
    id: sharedStem(variants.map((variant) => variant.id)) ?? variants[0]!.id,
    name: named,
    ...(lead.option.detail ? { detail: lead.option.detail } : {}),
    efforts,
    ...(defaultEffort ? { defaultEffort } : {}),
    isDefault: members.some((member) => member.option.isDefault),
    ...(variants.some((variant) => variant.isFast) ? { fastTier: "fast" } : {}),
    variants,
  };
}

/** Frozen ModelFamilies.collapsed for the ACP catalog slice. Rows already
 *  merged pass through; families whose names do not parse into unique effort/
 *  speed combinations stay exactly as the provider listed them. */
export function collapseAcpModelVariants(list: readonly CodexModelOption[]): CodexModelOption[] {
  const order: string[] = [];
  const groups = new Map<string, VariantMember[]>();
  for (const option of list) {
    if (option.variants?.length) {
      const key = `\0${option.id}`;
      order.push(key);
      groups.set(key, [{ option, isFast: false }]);
      continue;
    }
    const parsed = parseAcpModelVariantName(option.name);
    const key = parsed.base;
    if (!groups.has(key)) order.push(key);
    groups.set(key, [...groups.get(key) ?? [], { option, ...(parsed.effort ? { effort: parsed.effort } : {}), isFast: parsed.isFast }]);
  }
  const result: CodexModelOption[] = [];
  for (const key of order) {
    const members = groups.get(key) ?? [];
    const combinations = new Set(members.map((member) => `${member.effort ?? ""}|${member.isFast}`));
    if (members.length <= 1 || key.startsWith("\0") || combinations.size !== members.length) {
      result.push(...members.map((member) => member.option));
      continue;
    }
    result.push(family(key, members));
  }
  const idCounts = new Map<string, number>();
  for (const row of result) idCounts.set(row.id, (idCounts.get(row.id) ?? 0) + 1);
  return result.map((row) => row.variants?.length && (idCounts.get(row.id) ?? 0) > 1
    ? { ...row, id: row.variants[0]!.id }
    : row);
}

/** Frozen ModelOption.providerID: a variant row resolves to exactly a provider-
 *  listed id, preferring the requested speed and nearest advertised effort. */
export function acpModelProviderID(model: CodexModelOption, effort: string | undefined, fastMode: boolean): string {
  const variants = model.variants ?? [];
  if (!variants.length) return model.id;
  const sameSpeed = variants.filter((variant) => variant.isFast === fastMode);
  const pool = sameSpeed.length ? sameSpeed : variants;
  const wanted = effort ?? model.defaultEffort;
  if (!wanted) return pool[0]!.id;
  const exact = pool.find((variant) => variant.effort === wanted);
  if (exact) return exact.id;
  const rank = effortRank(wanted);
  if (rank === undefined) return pool[0]!.id;
  const nearest = [...pool].sort((lhs, rhs) => {
    const lrank = lhs.effort ? effortRank(lhs.effort) ?? rank : rank;
    const rrank = rhs.effort ? effortRank(rhs.effort) ?? rank : rank;
    return Math.abs(lrank - rank) - Math.abs(rrank - rank);
  })[0];
  return (nearest ?? pool[0]!).id;
}
