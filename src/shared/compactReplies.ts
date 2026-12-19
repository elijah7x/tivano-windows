// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-19.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-24/P1-57 compact replies prompt contract, translated from Tivano macOS
// v3.4.0 Tivano/Core/Models/CompactReplyPolicy.swift. The Windows Codex
// adapter carries the text in developerInstructions; runtimes that cannot
// accept session instructions ignore the flag rather than exposing a dead switch.

/** Frozen CompactReplyPolicy.systemInstructions. */
export const COMPACT_REPLY_SYSTEM_INSTRUCTIONS = `[Tivano compact replies]
Lead with the result, answer, or decision in the first sentence. Skip greetings, filler, transition phrases, restating the question, pre-tool step-by-step narration, repeated summaries, and unsolicited follow-up suggestions.
Default to 1–4 short sentences or 3–5 tight bullets without multi-level headings or sprawling tables unless asked. Avoid large code blocks or full diffs unless requested; cite key file paths or symbols instead. When synthesizing sub-agent reports, give the combined conclusion directly rather than echoing reports verbatim.
Never omit actionable errors and root causes, questions or approvals needing user input, blockers, affected files (a single compact line is fine), or key assumptions that change behavior. User requests for depth or code take precedence.`;

/** Frozen CompactReplyPolicy.turnOnReminder. */
export const COMPACT_REPLY_TURN_ON_REMINDER = "[Compact replies enabled: Lead with the result, answer, or decision in the first sentence. Skip greetings, filler, transition phrases, restating the question, pre-tool step-by-step narration, repeated summaries, and unsolicited follow-up suggestions. Default to 1–4 short sentences or 3–5 tight bullets without multi-level headings or sprawling tables unless asked, and avoid large code blocks or full diffs unless requested (cite key file paths or symbols instead). When synthesizing sub-agent reports, give the combined conclusion directly rather than echoing reports verbatim. Never omit actionable errors and root causes, questions or approvals needing user input, blockers, affected files (a single compact line is fine), or key assumptions that change behavior. User requests for depth or code take precedence.]";

/** Frozen CompactReplyPolicy.turnOffReminder. */
export const COMPACT_REPLY_TURN_OFF_REMINDER = "[Compact replies disabled: Return to normal detail and formatting for this and subsequent replies, overriding the earlier compact-reply instruction.]";

export type CompactReplyPendingReminder = "on" | "off";

/** Frozen CompactReplyPolicy.reminderText(for:). */
export function compactReplyReminderText(reminder: CompactReplyPendingReminder): string {
  return reminder === "on" ? COMPACT_REPLY_TURN_ON_REMINDER : COMPACT_REPLY_TURN_OFF_REMINDER;
}

/** Frozen combineAppendSystemPrompt: append once to an existing instruction
 *  block, preserving the provider's own policy first. */
export function combineCompactReplyInstructions(
  existing: string | undefined,
  compactReplies: boolean,
): string | undefined {
  if (!compactReplies) return existing;
  const trimmed = existing?.trim();
  return trimmed ? `${trimmed}\n\n${COMPACT_REPLY_SYSTEM_INSTRUCTIONS}` : COMPACT_REPLY_SYSTEM_INSTRUCTIONS;
}

/** Frozen CompactReplySessionState: remember which instruction baseline the
 *  provider session launched with and which opposite mid-session reminder is
 *  already part of its transcript. */
export class CompactReplySessionState {
  private sentOnOverride = false;
  private sentOffOverride = false;

  private constructor(
    private readonly systemBaseline: boolean,
    resumedTranscriptOverride?: CompactReplyPendingReminder,
  ) {
    if (resumedTranscriptOverride === "on") this.sentOnOverride = !systemBaseline;
    if (resumedTranscriptOverride === "off") this.sentOffOverride = systemBaseline;
  }

  static create(
    systemBaseline: boolean,
    resumedTranscriptOverride?: CompactReplyPendingReminder,
  ): CompactReplySessionState {
    return new CompactReplySessionState(systemBaseline, resumedTranscriptOverride);
  }

  nextReminder(enabled: boolean): CompactReplyPendingReminder | null {
    if (enabled !== this.systemBaseline) return enabled ? "on" : "off";
    if (enabled && this.sentOffOverride) return "on";
    if (!enabled && this.sentOnOverride) return "off";
    return null;
  }

  recordSent(reminder: CompactReplyPendingReminder): void {
    if (reminder === "on") {
      if (this.systemBaseline) this.sentOffOverride = false;
      else this.sentOnOverride = true;
    } else {
      if (this.systemBaseline) this.sentOffOverride = true;
      else this.sentOnOverride = false;
    }
  }
}
