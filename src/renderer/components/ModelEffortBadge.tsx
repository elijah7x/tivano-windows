// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-25.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Ported from Tivano for macOS v3.5.13:
//   Tivano/App/Views/Composer/ModelEffortBadge.swift
// Displays a reasoning effort level beside a model name: the lead's badge
// warms semantically as effort climbs; the sub-agents' badge stays neutral.

export type EffortTier =
  | "neutral"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "extraHigh"
  | "maximum";

export function effortTierOf(effort: string): EffortTier {
  const key = effort.trim().toLowerCase();
  if (key === "minimal") return "minimal";
  if (key === "low") return "low";
  if (key === "medium") return "medium";
  if (key === "high") return "high";
  if (key === "xhigh" || key === "extra-high" || key === "extra_high" || key === "extra high") {
    return "extraHigh";
  }
  if (key === "max" || key === "ultra") return "maximum";
  return "neutral";
}

export function ModelEffortBadge(props: {
  effort: string;
  label: string;
  isMuted?: boolean | undefined;
  className?: string | undefined;
}): React.JSX.Element {
  const tier = props.isMuted ? "neutral" : effortTierOf(props.effort);
  const cls = [
    "model-effort-badge",
    `tier-${tier}`,
    props.isMuted ? "muted" : "",
    props.className ?? "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <span className={cls} data-effort-tier={tier}>
      {props.label}
    </span>
  );
}
