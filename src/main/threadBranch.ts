// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-11-28.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-44 Branch from here — port of v3.0.26 ThreadBranch.slice. A reply
// branch ("through") keeps every turn up to and including the chosen one;
// a user-message branch ("before") keeps what came before that turn and
// hands the message back as the new chat's composer draft.

import {
  effectiveMessageTurnId,
  inferredLegacyUserTurnIds,
} from "../shared/messageTurns";
import type { AppLanguageId, AttachmentRef, LanguageId, Message, Turn } from "../shared/types";
import { resolveAppLanguage } from "../shared/types";

export type ThreadBranchPoint = "before" | "through";

export interface ThreadBranchSlice {
  messages: Message[];
  /** Id of the last copied message — the provenance row sits under it. */
  lastCopiedMessageId?: string;
  draft?: string;
  draftAttachments: AttachmentRef[];
}

function busy(turn: Turn | null | undefined): boolean {
  return turn?.status === "running" || turn?.status === "waiting-approval";
}

/** Returns null when the turn is gone or any kept part is still in flight. */
export function sliceThreadForBranch(
  messages: readonly Message[],
  liveTurn: Turn | null | undefined,
  turnId: string,
  point: ThreadBranchPoint,
): ThreadBranchSlice | null {
  const inferred = inferredLegacyUserTurnIds(messages);
  const turnIdOf = (m: Message) => effectiveMessageTurnId(m, inferred);
  const turnOrder: string[] = [];
  for (const m of messages) {
    const id = turnIdOf(m);
    if (id !== undefined && !turnOrder.includes(id)) turnOrder.push(id);
  }
  const targetIndex = turnOrder.indexOf(turnId);
  if (targetIndex < 0) return null;
  const split = point === "through" ? targetIndex + 1 : targetIndex;
  const kept = new Set(turnOrder.slice(0, split));
  const dropped = new Set(turnOrder.slice(split));

  // A turn still in flight is no place to split from, in either direction.
  if (busy(liveTurn) && liveTurn && (liveTurn.id === turnId || kept.has(liveTurn.id)))
    return null;

  const firstDropped = messages.findIndex((m) => {
    const id = turnIdOf(m);
    return id !== undefined && dropped.has(id);
  });
  const keptMessages: Message[] = [];
  for (const [index, m] of messages.entries()) {
    const id = turnIdOf(m);
    if (id !== undefined) {
      if (!kept.has(id)) continue;
    } else if (firstDropped >= 0 && index >= firstDropped) {
      continue;
    }
    if (m.status === "streaming") return null;
    const copy = structuredClone(m);
    // A copied legacy prompt receives the same canonical turn identity the
    // source inference uses, so the branch does not carry the pre-A22 hole forward.
    if (copy.turnId === undefined && id !== undefined) copy.turnId = id;
    // Provider turn ids belong to the source chat's provider thread.
    delete copy.providerTurnId;
    keptMessages.push(copy);
  }

  const slice: ThreadBranchSlice = { messages: keptMessages, draftAttachments: [] };
  const last = keptMessages[keptMessages.length - 1];
  if (last) slice.lastCopiedMessageId = last.id;
  if (point === "before") {
    const prompt = messages.find(
      (m) =>
        turnIdOf(m) === turnId &&
        m.role === "user" &&
        m.hydraHeads === undefined &&
        m.hydraBrief !== true,
    );
    if (prompt) {
      slice.draft = prompt.content;
      slice.draftAttachments = (prompt.attachments ?? []).map((a) => ({ ...a }));
    }
  }
  return slice;
}

const MAX_THREAD_TITLE = 300;

/** A branch of a branch keeps one prefix rather than stacking them, and
 *  clamps to the persisted vThread/vThreadHead title limit. */
const BRANCH_TITLE_FORMATS: Partial<Record<LanguageId, string>> = {
  "zh-Hans": "分叉：%@",
};

export function branchTitle(sourceTitle: string, language: AppLanguageId = "en"): string {
  const format = BRANCH_TITLE_FORMATS[resolveAppLanguage(language)] ?? "Branch: %@";
  const prefix = format.replace("%@", "");
  const titled = prefix !== "" && sourceTitle.startsWith(prefix)
    ? sourceTitle
    : `${prefix}${sourceTitle}`;
  return titled.slice(0, MAX_THREAD_TITLE);
}
