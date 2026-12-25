// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-11.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Ports v3.4.0 Tivano/App/Views/Chat/ThreadTimeline.swift and
// Tivano/App/Views/Chat/TimelineRows.swift (TurnFinishedBlock, RelativeTime).
// F03 timeline grouping (frozen TurnFinishedBlock bounded cut): messages
// carrying a turnId cluster into turn groups; a user message that lacks
// one (pre-A22 stores) is claimed by the next turn group it precedes.
// Untagged system rows (limit notes, send-now failures) stay lone rows.

import {
  effectiveMessageTurnId,
  inferredLegacyUserTurnIds,
} from "../shared/messageTurns";
import type { LanguageId, Message, Turn } from "../shared/types";

export interface TurnGroup {
  kind: "turn";
  turnId: string;
  messages: Message[];
}
export interface LoneRow {
  kind: "lone";
  message: Message;
}
export type TimelineItem = TurnGroup | LoneRow;

/** React key for one rendered run of a turn. An untagged lone row can split
 *  the same turnId into two adjacent runs, so the turn id alone is not unique;
 *  the run's first persisted row id is. */
export function turnGroupKey(g: TurnGroup): string {
  return `turn-${g.turnId}-${g.messages[0]?.id ?? "empty"}`;
}

export function groupMessages(messages: readonly Message[]): TimelineItem[] {
  const items: TimelineItem[] = [];
  const inferred = inferredLegacyUserTurnIds(messages);
  let current: TurnGroup | null = null;

  const closeGroup = () => {
    if (current) items.push(current);
    current = null;
  };

  for (const m of messages) {
    const turnId = effectiveMessageTurnId(m, inferred);
    if (turnId !== undefined) {
      if (!current || current.turnId !== turnId) {
        closeGroup();
        current = { kind: "turn", turnId, messages: [] };
      }
      // Persisted rows keep their object identity; an inferred legacy prompt
      // is cloned with the same id the main-process rewind/branch paths use,
      // never a renderer-only guess.
      current.messages.push(m.turnId === turnId ? m : { ...m, turnId });
    } else {
      closeGroup();
      items.push({ kind: "lone", message: m });
    }
  }
  closeGroup();
  return items;
}

/** Split a turn group into the step rows (frozen "this turn's steps" —
 *  todos/non-agent tools/info notices and folded pre-tool narration) and the
 *  kept-open rows (user, final assistant replies, plans, warnings/errors,
 *  agent rows and untagged system notes). Step order is preserved. */
function isAgentToolMessage(m: Message): boolean {
  return m.kind === "tool" && m.tool?.kind === "agent";
}

/** v3.5.2 TurnReplyPartition.carriesImages: true for tool rows that carry
 *  at least one image attachment. */
export function carriesImages(m: Message): boolean {
  return m.kind === "tool" && (m.tool?.images?.length ?? 0) > 0;
}

/** v3.5.2 TurnReplyPartition.deliversPicture: true when the tool row's
 *  picture is itself the result the agent sent or generated. Screenshots
 *  taken alongside tool output fold with the turn's steps once a reply
 *  lands, unless the turn ended without any reply at all. */
export function deliversPicture(m: Message): boolean {
  if (!carriesImages(m) || !m.tool) return false;
  if (typeof m.tool.deliversImages === "boolean") return m.tool.deliversImages;
  return (
    m.tool.kind === "other" &&
    (!m.tool.detail || m.tool.detail.trim() === "") &&
    (m.tool.paths?.length ?? 0) === 0
  );
}

function substantiveAssistant(m: Message): boolean {
  return m.role === "assistant" && /[^\s]/u.test(m.content);
}

/** v3.4.0 Core/Models/TurnReplyPartition.swift foldedNarrationIndices:
 *  intermediate assistant narration before real tool work folds behind the
 *  finished turn's steps. When work never reaches a trailing response, the
 *  last substantive reply stays visible and only narration before earlier
 *  work folds. Windows tool rows do not yet carry the source's inline-image
 *  pseudo-tool payload, so every persisted tool row is a work boundary here. */
export function foldedNarrationIds(messages: readonly Message[]): Set<string> {
  const isWork = (m: Message): boolean => m.kind === "tool";
  let lastWork = -1;
  let lastAssistant = -1;
  let lastPlan = -1;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (isWork(m)) lastWork = i;
    if (substantiveAssistant(m)) lastAssistant = i;
    if (m.kind === "plan") lastPlan = i;
  }
  const folded = new Set<string>();
  if (lastWork < 0) return folded;
  const hasTrailingResponse = lastAssistant > lastWork || lastPlan > lastWork;
  let boundary = -1;
  if (hasTrailingResponse) {
    boundary = lastWork;
  } else {
    if (lastAssistant < 0) return folded;
    for (let i = lastAssistant - 1; i >= 0; i--) {
      if (isWork(messages[i]!)) {
        boundary = i;
        break;
      }
    }
    if (boundary < 0) return folded;
  }
  for (let i = 0; i < boundary; i++) {
    const m = messages[i]!;
    if (substantiveAssistant(m)) folded.add(m.id);
  }
  return folded;
}

export function partitionGroup(g: TurnGroup): { steps: Message[]; open: Message[] } {
  const steps: Message[] = [];
  const open: Message[] = [];
  const foldedNarration = foldedNarrationIds(g.messages);
  const hasResponse = g.messages.some(
    (m) => substantiveAssistant(m) || m.kind === "plan",
  );
  for (const m of g.messages) {
    // Frozen TimelineGroup.build: thinking is `continue`d before grouping —
    // it is never a step row, so it never counts toward the fold either.
    if (m.kind === "reasoning") continue;
    // Frozen TurnFinishedBlock: agent/head entries stay outside the folded
    // steps and are appended after the finished reply instead.
    if (isAgentToolMessage(m)) {
      open.push(m);
    } else if (m.kind === "plan" || (m.kind === "notice" && m.noticeLevel !== "info")) {
      open.push(m);
    } else if (carriesImages(m) && (deliversPicture(m) || !hasResponse)) {
      // v3.5.2: agent-delivered/generated pictures always stay outside the
      // fold; tool screenshots fold into steps once a reply exists, but stay
      // visible when the turn produced no reply.
      open.push(m);
    } else if (
      m.kind === "todos" ||
      m.kind === "tool" ||
      m.kind === "notice" ||
      foldedNarration.has(m.id)
    ) {
      steps.push(m);
    } else open.push(m);
  }
  return { steps, open };
}

/** Frozen TurnFinishedBlock.headEntries: completed agent rows are not
 *  folded steps; the finished block renders them below the reply. */
export function finishedAgentRows(g: TurnGroup): Message[] {
  return g.messages.filter(isAgentToolMessage);
}

export function finishedOpenRows(
  g: TurnGroup,
  stepIds: ReadonlySet<string>,
  checkpointTurnIds: ReadonlySet<string>,
): Message[] {
  return g.messages.filter(
    (m) =>
      m.role !== "user" &&
      !isAgentToolMessage(m) &&
      !stepIds.has(m.id) &&
      (m.role !== "assistant" ||
        m.content.trim() !== "" ||
        (m.turnId !== undefined && checkpointTurnIds.has(m.turnId))),
  );
}

export function turnCompletion(
  g: TurnGroup,
  latestTurn?: Turn | null,
): { status: Message["status"] | undefined; startedAt: number; endedAt: number } {
  let assistant: Message | undefined;
  let summarized: Message | undefined;
  for (let i = g.messages.length - 1; i >= 0; i--) {
    const m = g.messages[i]!;
    if (m.role !== "assistant") continue;
    assistant ??= m;
    if (m.turnSummary) {
      summarized = m;
      break;
    }
  }
  const turn = latestTurn?.id === g.turnId ? latestTurn : undefined;
  const terminalTurnStatus =
    turn && turn.status !== "running" && turn.status !== "waiting-approval"
      ? turn.status
      : undefined;
  const summary = summarized?.turnSummary;
  return {
    status: summary?.status ?? terminalTurnStatus ?? assistant?.status,
    startedAt: summary?.startedAt ?? turn?.startedAt ?? g.messages[0]!.ts,
    endedAt: summary?.endedAt ?? turn?.endedAt ?? g.messages[g.messages.length - 1]!.ts,
  };
}

/** Frozen RelativeTime.duration port — narrow width, at most the largest
 *  two units, whole seconds rounded, written by ICU in the app language:
 *  "5s" / "1m 20s" in English, "5秒" / "1分钟20秒" in zh-Hans. */
export function formatDuration(startMs: number, endMs: number, lang: LanguageId = "en"): string {
  const s = Math.max(0, Math.round((endMs - startMs) / 1000));
  const hours = Math.floor(s / 3600);
  const minutes = Math.floor((s % 3600) / 60);
  const seconds = s % 60;
  const locale =
    lang === "zh-Hans" ? "zh-CN"
    : lang === "zh-Hant" ? "zh-TW"
    : lang;
  type DurationFormatCtor = new (
    locales: string,
    options: { style: "narrow" },
  ) => { format(value: Record<string, number>): string };
  const DurationFormat = (Intl as typeof Intl & {
    DurationFormat?: DurationFormatCtor;
  }).DurationFormat;
  if (s === 0) {
    try {
      return new Intl.NumberFormat(locale, {
        style: "unit",
        unit: "second",
        unitDisplay: "narrow",
      }).format(0);
    } catch {
      return "0s";
    }
  }
  if (DurationFormat) {
    const value: Record<string, number> = {};
    if (hours > 0) {
      value.hours = hours;
      if (minutes > 0) value.minutes = minutes;
      else if (seconds > 0) value.seconds = seconds;
    } else if (minutes > 0) {
      value.minutes = minutes;
      if (seconds > 0) value.seconds = seconds;
    } else {
      value.seconds = seconds;
    }
    try {
      return new DurationFormat(locale, { style: "narrow" }).format(value);
    } catch {
      // A host without full ICU falls through to the ASCII narrow form.
    }
  }
  // ICU-less fallback keeps the previous English narrow form.
  if (s < 60) return `${s}s`;
  if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}
