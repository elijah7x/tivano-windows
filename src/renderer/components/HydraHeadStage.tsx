// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-18.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Source: Tivano/App/Views/Chat/SubagentPanel.swift,
// Tivano/App/Views/Chat/HydraPanel.swift and
// Tivano/App/Views/Chat/HydraProgressBar.swift (Tivano for macOS v3.4.0).
// The two floating-card stages: the compact task/progress-stave card when
// "Progress bar" is selected, and the same live step timeline the chat uses
// when "Live steps" is selected.

import { useEffect, useMemo, useRef } from "react";
import { personaAt } from "../../shared/hydraDelegation";
import type { ChatThread, Message, Settings } from "../../shared/types";
import { formatElapsed } from "../../shared/workingWords";
import { translateNotice } from "../i18n";
import { useT } from "../locale";
import { renderMarkdown } from "../markdown";
import { watchSelectionResidue } from "../selectionRepaint";
import { watchStreamingSelection, watchTextCursorHygiene } from "../textSelection";
import { ApprovalCard } from "./ApprovalCard";
import { QuestionCard } from "./QuestionCard";
import { hydraLandingLabel } from "./HydraPanel";
import { HydraStaveBar, stavesOf } from "./HydraStaveBar";
import { ToolMsgRow, WorkingElapsedTime, WorkingIndicator } from "./WorkingIndicator";

const hex = (n: number): string => `#${n.toString(16).padStart(6, "0")}`;

/** Frozen hydraWaitingStatus: approval wins over question while a head runs. */
export function hydraHeadWaitingKind(
  head: ChatThread,
): "approval" | "question" | null {
  if (head.hydraHead?.status !== "running") return null;
  if (head.turn?.approval?.status === "pending") return "approval";
  if (head.turn?.question?.status === "pending") return "question";
  return null;
}

/** Frozen HydraStatusText.short, lower-case inside the compact status row. */
export function hydraHeadShortStatus(
  head: ChatThread,
  t: (s: string) => string,
): string {
  const info = head.hydraHead;
  switch (info?.status) {
    case "completed":
      return t("done");
    case "failed":
      return t("failed");
    case "stopped":
      return info.stopReason === "stalled" ? t("stalled") : t("stopped");
    default:
      return t("working");
  }
}

/** One head's transcript, shared by the plain helper panel, independently
 *  popped heads and the v3.4.0 team/popped floating cards. */
export function HydraHeadTimeline(props: {
  thread: ChatThread;
  settings?: Settings | undefined;
  className?: string | undefined;
}): React.JSX.Element {
  const t = useT();
  const { thread } = props;
  const timelineRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = timelineRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [thread.messages.length, thread.turn?.seq]);

  useEffect(() => {
    const el = timelineRef.current;
    if (!el) return;
    return watchSelectionResidue(el);
  }, []);

  useEffect(() => {
    const el = timelineRef.current;
    if (!el) return;
    return watchTextCursorHygiene(el);
  }, []);

  useEffect(() => {
    const el = timelineRef.current;
    if (!el) return;
    return watchStreamingSelection(el);
  }, []);

  const renderMessage = (m: Message): React.JSX.Element | null => {
    if (m.role === "system")
      return (
        <article key={m.id} className={`msg system ${m.status}`}>
          <div className="msg-body">{translateNotice(t, m.content)}</div>
        </article>
      );
    // Frozen TimelineGroup.build: thinking never renders as a row — it
    // only lives behind the running indicator's chevron below.
    if (m.kind === "reasoning") return null;
    if (m.kind === "tool" && m.tool) {
      // Frozen: running tools fold into the indicator's chevron.
      if (thread.turn?.status === "running" && m.turnId === thread.turn.id)
        return null;
      return <ToolMsgRow key={m.id} m={m} />;
    }
    if (m.kind === "notice") {
      const lv = m.noticeLevel ?? "info";
      return (
        <div key={m.id} className={`msg notice-row lv-${lv}`}>
          <span className="notice-glyph" aria-hidden="true">
            {lv === "error" ? "⛔" : lv === "warning" ? "⚠" : "ⓘ"}
          </span>
          <span className="notice-text">{translateNotice(t, m.content)}</span>
        </div>
      );
    }
    return (
      <article key={m.id} className={`msg ${m.role} ${m.status}`}>
        <div className="msg-body">
          {m.role === "assistant" ? (
            <div className="md">
              {renderMarkdown(m.content, { copy: t("Copy"), copied: t("Copied") }, m.status === "streaming", null, m.id)}
            </div>
          ) : (
            m.content
          )}
        </div>
        {m.status === "streaming" && <span className="dots" aria-hidden="true" />}
      </article>
    );
  };

  return (
    <div
      className={props.className ?? "helper-timeline"}
      ref={timelineRef}
      role="log"
      aria-live="polite"
      data-chat-id={thread.id}
    >
      {thread.messages.map(renderMessage)}
      {thread.turn?.status === "running" && (
        <WorkingIndicator
          thread={thread}
          turn={thread.turn}
          showsCard={props.settings?.showsWorkingCard !== false}
          showReasoning={props.settings?.showReasoning === true}
        />
      )}
      {thread.turn?.approval && (
        <ApprovalCard threadId={thread.id} approval={thread.turn.approval} />
      )}
      {thread.turn?.question && (
        <QuestionCard
          key={thread.turn.question.providerKey}
          threadId={thread.id}
          question={thread.turn.question}
        />
      )}
    </div>
  );
}

/** Frozen HydraHeadProgress: a centered two-line task over one 28px stave
 *  bar, then counts and the short status/elapsed row. The title breathes in
 *  CSS while the head is genuinely running. */
export function HydraHeadCompact(props: {
  thread: ChatThread;
}): React.JSX.Element {
  const t = useT();
  const { thread } = props;
  const info = thread.hydraHead;
  const persona = personaAt(info?.headIndex ?? 0);
  const waiting = hydraHeadWaitingKind(thread);
  const status = info?.status ?? "running";
  const events = useMemo(
    () => stavesOf(thread.messages, t("Replied")),
    [thread.messages, t],
  );
  const counts = useMemo(() => {
    let edits = 0;
    let commands = 0;
    let reads = 0;
    for (const event of events) {
      if (event.kind === "edit") edits += 1;
      else if (event.kind === "command") commands += 1;
      else if (event.kind === "lookup") reads += 1;
    }
    const parts: string[] = [];
    if (edits) parts.push(edits === 1 ? t("1 edit") : t("%@ edits", String(edits)));
    if (commands) parts.push(commands === 1 ? t("1 command") : t("%@ commands", String(commands)));
    if (reads) parts.push(reads === 1 ? t("1 read") : t("%@ reads", String(reads)));
    return parts.join(" · ");
  }, [events, t]);
  const startedAt = info?.spawnedAt ?? thread.createdAt;
  const finishedAt = info?.finishedAt ?? undefined;
  const landing = info ? hydraLandingLabel(info, t) : null;
  const task = info?.task.trim() || thread.title;
  return (
    <div className="hydra-compact" data-status={status}>
      <div className="hydra-compact-center">
        <div
          className={`hydra-compact-task${status === "running" && !waiting ? " running" : ""}`}
          title={task}
        >
          {task}
        </div>
        <HydraStaveBar
          messages={thread.messages}
          tint={hex(persona.hex)}
          status={status}
          height={28}
        />
        {counts && <div className="hydra-compact-counts">{counts}</div>}
        <div className={`hydra-compact-status${status === "failed" ? " failed" : ""}`}>
          {waiting ? (
            <>
              <span className={`hydra-waiting-mark ${waiting}`} aria-hidden="true" />
              <span>{waiting === "approval" ? t("Awaiting approval") : t("Awaiting your answer")}</span>
            </>
          ) : (
            <>
              <span>{hydraHeadShortStatus(thread, t)}</span>
              {status === "running" ? (
                <WorkingElapsedTime startedAt={startedAt} paused={false} />
              ) : finishedAt !== undefined ? (
                <span className="work-elapsed">{formatElapsed(Math.max(0, finishedAt - startedAt))}</span>
              ) : null}
              {landing && <span className="hydra-land">{landing}</span>}
            </>
          )}
        </div>
      </div>
      {/* Windows' Composer does not own approval/question cards the way the
          frozen ComposerArea does; compact progress mode still has to leave
          the pending decision answerable. */}
      {thread.turn?.approval && (
        <ApprovalCard threadId={thread.id} approval={thread.turn.approval} />
      )}
      {thread.turn?.question && (
        <QuestionCard
          key={thread.turn.question.providerKey}
          threadId={thread.id}
          question={thread.turn.question}
        />
      )}
    </div>
  );
}
