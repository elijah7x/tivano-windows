// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-21.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-49 ThreadCueCardView and presentation derivation translated from macOS
// v3.4.0 (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/App/Views/Chat/ThreadCueViews.swift
//   Tivano/App/AppModel+ThreadCue.swift
// SwiftUI grid/pill layout becomes DOM/CSS; the card content, wording, width,
// stale-turn accounting, live states and refresh controls follow the source.

import type { ChatThread, ThreadCueRuntimeState } from "../../shared/types";
import {
  finishedThreadCueTurns,
  threadCueConversationTurns,
  validThreadCue,
} from "../../shared/threadCue";
import { threadNeedsAnswer, threadNeedsApproval } from "../../shared/skylight";
import { useT } from "../locale";
import { MiniSpinner } from "./SpinnerCells";

export interface ThreadCuePresentationView {
  cue?: ChatThread["cue"] | undefined;
  liveStatus: string | null;
  refreshNote?: string | undefined;
  staleTurnCount: number;
  finishedTurnCount: number;
  isRefreshing: boolean;
  isActivelyWorking: boolean;
  hasSidebarPreview: boolean;
}

/** Frozen AppModel.cuePresentation. Windows rows carry their persisted cue in
 *  the thread head; once history is loaded the shared turn reconstruction can
 *  prove or disprove its anchor exactly like the frozen runtime cache. */
export function threadCuePresentation(
  thread: ChatThread,
  runtime: ThreadCueRuntimeState | undefined,
  translate: (key: string, ...vars: string[]) => string,
): ThreadCuePresentationView {
  const allTurns = threadCueConversationTurns(thread.messages ?? []);
  const finished = finishedThreadCueTurns(allTurns);
  const historyLoaded = (thread.messages?.length ?? 0) > 0;
  const cue = validThreadCue(thread.cue, allTurns, historyLoaded);
  const finishedTurnCount = historyLoaded ? finished.length : (thread.cue?.turnCount ?? 0);

  let liveStatus: string | null = null;
  let isActivelyWorking = false;
  if (threadNeedsApproval(thread)) {
    liveStatus = translate("Waiting for your approval");
    isActivelyWorking = true;
  } else if (threadNeedsAnswer(thread)) {
    liveStatus = translate("Waiting for your answer");
    isActivelyWorking = true;
  } else if (thread.turn?.status === "running" || thread.turn?.status === "waiting-approval") {
    liveStatus = translate("Running current turn");
    isActivelyWorking = true;
  } else if (thread.turn?.status === "interrupted") {
    liveStatus = translate("Latest turn was stopped");
  } else if (thread.turn?.status === "error") {
    liveStatus = translate("Latest turn stopped with an error");
  }

  const staleTurnCount = cue ? Math.max(0, finishedTurnCount - cue.turnCount) : 0;
  return {
    cue,
    liveStatus,
    refreshNote: runtime?.refreshError,
    staleTurnCount,
    finishedTurnCount,
    isRefreshing: runtime?.isGenerating === true,
    isActivelyWorking,
    hasSidebarPreview: cue !== undefined || liveStatus !== null,
  };
}

function turnAnchorText(
  presentation: ThreadCuePresentationView,
  translate: (key: string, ...vars: string[]) => string,
): string {
  const count = String(presentation.cue?.turnCount ?? 0);
  if (presentation.staleTurnCount <= 0) return translate("Based on turn %lld", count);
  if (presentation.staleTurnCount === 1) return translate("Turn %lld · 1 turn behind", count);
  return translate("Turn %1$lld · %2$lld turns behind", count, String(presentation.staleTurnCount));
}

/** Unified content card shared by the sidebar hover peek and the interactive
 *  chat-header popover (frozen ThreadCueCardView). */
export function ThreadCueCard(props: {
  title?: string | undefined;
  presentation: ThreadCuePresentationView;
  interactive: boolean;
  onRefresh?: (() => void) | undefined;
}): React.JSX.Element {
  const t = useT();
  const { presentation } = props;
  return (
    <div className="thread-cue-card">
      {props.title ? <div className="thread-cue-title" title={props.title}>{props.title}</div> : null}
      {presentation.cue ? (
        <div className="thread-cue-grid">
          <div className="thread-cue-label">{t("Goal")}</div>
          <div className="thread-cue-value">{presentation.cue.goal}</div>
          <div className="thread-cue-label">{t("Stage")}</div>
          <div className="thread-cue-value stage">{presentation.cue.stage}</div>
        </div>
      ) : props.interactive ? (
        <div className="thread-cue-empty">{t("No cue generated for this thread yet.")}</div>
      ) : null}

      {presentation.liveStatus ? (
        <div className="thread-cue-live">
          {presentation.isActivelyWorking ? <MiniSpinner /> : null}
          <span>{presentation.liveStatus}</span>
        </div>
      ) : null}

      {presentation.refreshNote && props.interactive ? (
        <div className="thread-cue-note">{t(presentation.refreshNote)}</div>
      ) : null}

      {presentation.cue || props.interactive ? (
        <div className="thread-cue-foot">
          {presentation.cue ? (
            <span className="thread-cue-anchor">{turnAnchorText(presentation, t)}</span>
          ) : null}
          <span className="thread-cue-spacer" />
          {props.interactive ? (
            presentation.isRefreshing ? (
              <button type="button" className="chrome-btn compact thread-cue-action" disabled>
                <MiniSpinner />
                <span>{t("Updating…")}</span>
              </button>
            ) : (
              <button
                type="button"
                className="chrome-btn compact thread-cue-action"
                disabled={!props.onRefresh}
                onClick={(event) => {
                  event.stopPropagation();
                  props.onRefresh?.();
                }}
              >
                <span aria-hidden="true">{presentation.cue ? "↻" : "✦"}</span>
                <span>{presentation.cue ? t("Refresh cue") : t("Generate cue")}</span>
              </button>
            )
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
