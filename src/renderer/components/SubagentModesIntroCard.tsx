// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-20.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-27: sub-agent modes comparison card. Ported from Tivano for macOS
// v3.4.0 (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/App/Views/Settings/SubagentModesIntroCard.swift
// The SwiftUI drag rail, model diagram and animated meters are translated to
// DOM/CSS/SVG. The slider is a local comparison only and never writes settings.

import { useState } from "react";
import { useT } from "../locale";

type IntroMode = "same" | "combos" | "adaptive";

const MODE_ORDER: readonly IntroMode[] = ["same", "combos", "adaptive"];

const MODE_TITLES: Record<IntroMode, string> = {
  same: "Same model",
  combos: "Model combos",
  adaptive: "Adaptive roles",
};

const MODE_EXPLANATIONS: Record<IntroMode, string> = {
  same:
    "The lead and sub-agents share the same model in parallel with zero setup, lowering sub-agent reasoning by one step by default to save quota.",
  combos:
    "Pairs two different models—often across providers—so the lead plans and verifies while a second model handles execution.",
  adaptive:
    "Assigns specialized models—often mixing multiple providers—to roles like exploration, coding, and review.",
};

const METERS = [
  { label: "Ease of setup", levels: [5, 3, 2] },
  { label: "Lead quota savings", levels: [2, 5, 4] },
  { label: "Multi-model strengths", levels: [1, 3, 5] },
  { label: "Output consistency", levels: [5, 4, 2] },
] as const;

const ADAPTIVE_ROLES = [
  { title: "Explore", model: "DeepSeek", shape: "round", color: "blue" },
  { title: "Implement", model: "Neon", shape: "square", color: "violet" },
  { title: "Review", model: "Astra", shape: "diamond", color: "sage" },
] as const;

function Meter(props: { label: string; level: number }): React.JSX.Element {
  const t = useT();
  return (
    <div
      className="subagent-intro-meter"
      role="meter"
      aria-label={t(props.label)}
      aria-valuemin={0}
      aria-valuemax={5}
      aria-valuenow={props.level}
      aria-valuetext={`${props.level}/5`}
    >
      <span>{t(props.label)}</span>
      <i>
        {Array.from({ length: 5 }, (_, index) => (
          <b key={index} className={index < props.level ? "filled" : ""} />
        ))}
      </i>
    </div>
  );
}

function ModeStage(props: { mode: IntroMode }): React.JSX.Element {
  const t = useT();
  const rows = [-1, 0, 1];
  return (
    <div
      className={`subagent-intro-stage mode-${props.mode}`}
      aria-label={
        props.mode === "same"
          ? `${t("Same model")}: Opus`
          : props.mode === "combos"
            ? `${t("Model combos")}: Neon, ${t("1 lead + 1 executor")}`
            : `${t("Adaptive roles")}: ${ADAPTIVE_ROLES.map((r) => `${t(r.title)} ${r.model}`).join(", ")}`
      }
    >
      <svg viewBox="0 0 300 146" aria-hidden="true">
        {rows.map((row) => {
          const y = 73 + row * 44;
          return (
            <path
              key={row}
              d={`M 42 73 C 72 73 72 ${y} 132 ${y}`}
              fill="none"
              className="subagent-intro-link"
            />
          );
        })}
      </svg>
      <span className={`subagent-intro-lead${props.mode === "same" ? "" : " framed"}`} />
      <span className="subagent-intro-lead-label">
        <strong>Opus</strong>
        <small>{t("Lead model")}</small>
      </span>
      {rows.map((row, index) => {
        const adaptive = ADAPTIVE_ROLES[index]!;
        const y = 73 + row * 44;
        return (
          <span key={row} className="subagent-intro-child-row" style={{ top: y }}>
            <i
              className={
                props.mode === "adaptive"
                  ? `shape-${adaptive.shape} ink-${adaptive.color}`
                  : props.mode === "combos"
                    ? "shape-child ink-violet"
                    : "shape-child ink-coral"
              }
            />
            {props.mode !== "combos" && (
              <span className="subagent-intro-child-label">
                {props.mode === "same" ? (
                  <strong>Opus</strong>
                ) : (
                  <>
                    <strong>{t(adaptive.title)}</strong>
                    <small>{adaptive.model}</small>
                  </>
                )}
              </span>
            )}
          </span>
        );
      })}
      {props.mode === "combos" && (
        <span className="subagent-intro-combo-label">
          <svg viewBox="0 0 5 106" aria-hidden="true">
            <path d="M0 0 Q5 0 5 5 L5 101 Q5 106 0 106" fill="none" />
          </svg>
          <span>
            <strong>Neon</strong>
            <small>{t("1 lead + 1 executor")}</small>
          </span>
        </span>
      )}
    </div>
  );
}

export function SubagentModesIntroCard(): React.JSX.Element {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const [mode, setMode] = useState<IntroMode>("same");
  const index = MODE_ORDER.indexOf(mode);
  return (
    <section className="subagent-intro-card" data-testid="subagent-modes-intro">
      <button
        type="button"
        className="subagent-intro-head"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <span className="subagent-intro-glyph" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
        <span className="subagent-intro-title">{t("How the three sub-agent modes differ")}</span>
        <span className={`subagent-intro-chevron${expanded ? " open" : ""}`} aria-hidden="true">
          ⌄
        </span>
      </button>
      {expanded && (
        <div className="subagent-intro-body">
          <div
            className="subagent-intro-slider"
            role="slider"
            aria-label={t("How the three sub-agent modes differ")}
            aria-valuemin={0}
            aria-valuemax={2}
            aria-valuenow={index}
            aria-valuetext={t(MODE_TITLES[mode])}
            tabIndex={0}
            onKeyDown={(event) => {
              if (event.key === "ArrowRight" || event.key === "ArrowUp") {
                event.preventDefault();
                setMode(MODE_ORDER[Math.min(2, index + 1)]!);
              } else if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
                event.preventDefault();
                setMode(MODE_ORDER[Math.max(0, index - 1)]!);
              }
            }}
          >
            <div className="subagent-intro-rail" aria-hidden="true">
              <span className="subagent-intro-progress" style={{ width: `${index * 50}%` }} />
              {MODE_ORDER.map((stop, stopIndex) => (
                <i key={stop} className={stopIndex <= index ? "on" : ""} style={{ left: `${stopIndex * 50}%` }} />
              ))}
              <b style={{ left: `${index * 50}%` }} />
            </div>
            <div className="subagent-intro-stops">
              {MODE_ORDER.map((stop) => (
                <button
                  type="button"
                  key={stop}
                  aria-pressed={mode === stop}
                  className={mode === stop ? "selected" : ""}
                  onClick={() => setMode(stop)}
                >
                  {t(MODE_TITLES[stop])}
                </button>
              ))}
            </div>
          </div>
          <div className="subagent-intro-comparison">
            <ModeStage mode={mode} />
            <div className="subagent-intro-meters">
              {METERS.map((meter) => (
                <Meter key={meter.label} label={meter.label} level={meter.levels[index]!} />
              ))}
            </div>
          </div>
          <p className="subagent-intro-explanation">{t(MODE_EXPLANATIONS[mode])}</p>
        </div>
      )}
    </section>
  );
}
