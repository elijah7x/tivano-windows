// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-12.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Bounded port of HydraInfoPopover in
// Tivano/App/Views/Chat/HydraIntroPopover.swift (v3.4.0): the Settings
// information hovers for sub-agent teams, execution/panels, and Codex
// sub-agent history. The automatic chat intro is HydraMark's separate port
// of the HydraIntroPopover struct in the same Swift file.

import type React from "react";
import { personaAt } from "../../shared/hydraDelegation";
import { useT } from "../locale";

export type HydraInfoTopic = "hydra" | "heads" | "history";

const hex = (n: number): string => `#${n.toString(16).padStart(6, "0")}`;

function HydraDots(props: { count?: number }): React.JSX.Element {
  return (
    <span className="hi-glyphs" aria-hidden="true">
      {Array.from({ length: props.count ?? 2 }, (_, i) => (
        <span key={i} className="hydra-dot" style={{ background: hex(personaAt(i).hex) }} />
      ))}
    </span>
  );
}

function Step(props: {
  glyph: React.ReactNode;
  ok?: boolean;
  title: string;
  line: string;
}): React.JSX.Element {
  return (
    <div className="hi-step">
      <span className={`hi-step-glyph${props.ok ? " ok" : ""}`} aria-hidden="true">{props.glyph}</span>
      <div>
        <div className="hi-step-title">{props.title}</div>
        <div className="hi-step-line">{props.line}</div>
      </div>
    </div>
  );
}

function Header(props: {
  title: string;
  subtitle: string;
}): React.JSX.Element {
  return (
    <div className="hi-head">
      <HydraDots count={5} />
      <div>
        <div className="hi-title">{props.title}</div>
        <div className="hi-sub">{props.subtitle}</div>
      </div>
    </div>
  );
}

export function HydraInfo(props: {
  topic: HydraInfoTopic;
}): React.JSX.Element {
  const t = useT();

  if (props.topic === "history") {
    return (
      <div>
        <Header
          title={t("Codex sub-agent history")}
          subtitle={t("Archive completed sub-agents and keep the option to continue.")}
        />
        <Step
          glyph="✓"
          ok
          title={t("Only newly dispatched sub-agents")}
          line={t("Only newly dispatched Codex sub-agents managed by Tivano can be archived after successful completion. Lead chats, older sessions, sub-agents with user follow-ups or descendant sessions, and sub-agents not confirmed idle stay visible.")}
        />
        <Step
          glyph="↺"
          ok
          title={t("Continue when needed")}
          line={t("Archived sessions keep their IDs and can be resumed. Archiving does not affect Tivano's sidebar or history on provider websites.")}
        />
        <Step
          glyph="▣"
          title={t("Codex only, no permanent deletion")}
          line={t("Other providers do not currently offer this archive option. Permanent deletion is unavailable to avoid also deleting child sessions.")}
        />
      </div>
    );
  }

  if (props.topic === "heads") {
    return (
      <div>
        <Header
          title={t("Sub-agents")}
          subtitle={t("The helpers a chat sends out, one brief each.")}
        />
        <Step
          glyph={<HydraDots count={1} />}
          title={t("One brief, one panel")}
          line={t("A sub-agent gets a self-contained brief and its own panel beside the chat, on the model its combo names or the chat's own.")}
        />
        <Step
          glyph="⧉"
          title={t("Its own copy of the checkout")}
          line={t("With the switch on, each sub-agent works in a copy of the project so sub-agents never trip over each other; its changes land in the chat's checkout when it reports.")}
        />
        <Step
          glyph="↺"
          ok
          title={t("Reports back to the lead")}
          line={t("A finished sub-agent hands its report to the lead, which checks the work and answers you. Completed sub-agents collapse automatically; their reports stay in completion cards in the chat.")}
        />
      </div>
    );
  }

  return (
    <div>
      <Header
        title={t("Sub-agents")}
        subtitle={t("One chat leads a team of sub-agents, keeping judgement and delegating independent work.")}
      />
      <Step
        glyph={<HydraDots count={1} />}
        title={t("You ask, the chat leads")}
        line={t("Ask as you always do. The lead keeps tightly coupled work and decides which independent pieces to brief to sub-agents.")}
      />
      <Step
        glyph={<HydraDots />}
        title={t("Sub-agents go out in parallel")}
        line={t("Each sub-agent gets one brief and a panel of its own beside the chat, all working at the same time. Sub-agents use the selected models to do their tasks, then return their reports to the lead chat.")}
      />
      <Step
        glyph="✓"
        ok
        title={t("Reports come back, the lead finishes")}
        line={t("The lead checks their work, fixes what needs fixing and answers you. Their changes land back in this chat's working folder for the lead to review and verify.")}
      />
      <div className="hi-divider" />
      <p className="hi-hint">
        {t("Open the model picker in a chat to switch sub-agents off or on for that chat.")}
      </p>
    </div>
  );
}
