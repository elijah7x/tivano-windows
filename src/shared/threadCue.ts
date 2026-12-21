// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-21.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-49 thread cues — frozen context construction, clipping, prompt and output
// validation ported from macOS v3.4.0 (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/App/Runtime/ThreadRuntime+ThreadCue.swift
//   Tivano/Services/Providers/TextGeneration.swift
// Windows stores ordinary turns as role-tagged messages rather than a separate
// TurnRecord array, so this module first reconstructs the same conversation
// turn view through the shared legacy turn identity rules.

import { effectiveMessageTurnId, inferredLegacyUserTurnIds } from "./messageTurns";
import { singleLine } from "./textGen";
import type { Message, ThreadCue } from "./types";

export const THREAD_CUE_DEBOUNCE_MS = 18_000;
export const THREAD_CUE_FIRST_TURN_MIN_ASSISTANT_CHARS = 160;
export const THREAD_CUE_CONTEXT_BUDGET = 5_000;

export type ThreadCueGenerationResult =
  | { kind: "updated"; goal: string; stage: string }
  | { kind: "keep" };

export interface ThreadCueConversationTurn {
  id: string;
  user: string;
  assistant: string;
  touchedPaths: string[];
  status: "done" | "interrupted" | "error" | "cancelled" | "denied" | "streaming";
}

function chars(text: string): number {
  return Array.from(text).length;
}

function takeChars(text: string, count: number): string {
  return Array.from(text).slice(0, count).join("");
}

function takeEndChars(text: string, count: number): string {
  return Array.from(text).slice(-count).join("");
}

function withoutEmDashes(text: string): string {
  return text.replace(/[\u2014\u2015\u2E3A\u2E3B]/g, "-");
}

function appendText(existing: string, addition: string): string {
  return existing ? `${existing}\n${addition}` : addition;
}

/** Reconstruct ordered conversation turns from persisted role-tagged messages. */
export function threadCueConversationTurns(
  messages: readonly Pick<Message, "id" | "role" | "content" | "status" | "turnId" | "kind" | "tool">[],
): ThreadCueConversationTurn[] {
  const inferred = inferredLegacyUserTurnIds(messages as readonly Message[]);
  const byId = new Map<string, ThreadCueConversationTurn>();
  const turns: ThreadCueConversationTurn[] = [];
  const ensure = (id: string): ThreadCueConversationTurn => {
    const existing = byId.get(id);
    if (existing) return existing;
    const created: ThreadCueConversationTurn = {
      id,
      user: "",
      assistant: "",
      touchedPaths: [],
      status: "done",
    };
    byId.set(id, created);
    turns.push(created);
    return created;
  };

  for (const m of messages) {
    if (m.role !== "user" && m.role !== "assistant" && m.role !== "system") continue;
    const tagged = effectiveMessageTurnId(m as Message, inferred);
    if (tagged) {
      const turn = ensure(tagged);
      if (m.role === "user") turn.user = appendText(turn.user, m.content);
      if (m.role === "assistant") {
        turn.assistant = appendText(turn.assistant, m.content);
        turn.status = m.status;
      }
      const paths = m.tool?.paths ?? [];
      for (const path of paths) {
        if (!turn.touchedPaths.includes(path)) turn.touchedPaths.push(path);
      }
      continue;
    }
    if (m.role === "user") {
      const turn = ensure(`legacy-${turns.length + 1}`);
      turn.user = m.content;
    } else if (m.role === "assistant" && turns.length > 0 && !turns[turns.length - 1]!.assistant) {
      const turn = turns[turns.length - 1]!;
      turn.assistant = m.content;
      turn.status = m.status;
    } else if (m.role === "assistant") {
      const turn = ensure(`legacy-${turns.length + 1}`);
      turn.assistant = m.content;
      turn.status = m.status;
    }
    if (m.role === "system" && m.tool?.paths) {
      const turn = turns[turns.length - 1];
      if (turn) {
        for (const path of m.tool.paths) {
          if (!turn.touchedPaths.includes(path)) turn.touchedPaths.push(path);
        }
      }
    }
  }
  return turns;
}

export function finishedThreadCueTurns(
  turns: readonly ThreadCueConversationTurn[],
): ThreadCueConversationTurn[] {
  return turns.filter((turn) => turn.status !== "streaming");
}

/** Frozen validThreadCue: a cue anchored to a vanished turn is invalid. Empty
 *  released histories cannot disprove the anchor and therefore keep the head cue. */
export function validThreadCue(
  cue: ThreadCue | undefined,
  turns: readonly ThreadCueConversationTurn[],
  historyLoaded = true,
): ThreadCue | undefined {
  if (!cue) return undefined;
  if (historyLoaded) {
    if (turns.length === 0) return undefined;
    if (cue.turnID && !turns.some((turn) => turn.id === cue.turnID)) return undefined;
  }
  return cue;
}

export function clippedHeadAndTail(raw: string, headLimit: number, tailLimit: number): string {
  const trimmed = raw.trim();
  if (chars(trimmed) <= headLimit + tailLimit + 5) return trimmed;
  const head = takeChars(trimmed, headLimit).trim();
  const tail = takeEndChars(trimmed, tailLimit).trim();
  return `${head}\n...\n${tail}`;
}

export function flattenedHeadAndTail(raw: string, headLimit: number, tailLimit: number): string {
  const flattened = withoutEmDashes(raw).split(/\s+/).filter(Boolean).join(" ");
  if (chars(flattened) <= headLimit + tailLimit + 3) return flattened;
  const head = takeChars(flattened, headLimit).trim();
  const tail = takeEndChars(flattened, tailLimit).trim();
  return `${head} … ${tail}`;
}

/** Frozen ThreadRuntime.threadCueContext: first request, up to six recent
 *  finished turns, bounded file lists and interruption/failure labels within
 *  a 5,000-character total budget. */
export function buildThreadCueContext(
  messages: readonly Pick<Message, "id" | "role" | "content" | "status" | "turnId" | "kind" | "tool">[],
): string {
  const finished = finishedThreadCueTurns(threadCueConversationTurns(messages));
  if (finished.length === 0) return "";
  const firstRequest = finished[0] ? singleLine(finished[0].user, 500) : "";
  const firstSection = firstRequest ? [`First request: ${firstRequest}`] : [];
  const window = finished.slice(-6);
  const lastID = window[window.length - 1]?.id;
  let recent: string[] = [];
  for (const turn of window) {
    const lines: string[] = [];
    const user = singleLine(turn.user, 500);
    if (user) lines.push(`User: ${user}`);
    const assistant = turn.id === lastID
      ? clippedHeadAndTail(turn.assistant, 650, 1_150)
      : flattenedHeadAndTail(turn.assistant, 180, 220);
    if (assistant) lines.push(`Assistant: ${assistant}`);
    const paths = turn.touchedPaths.slice(0, 5);
    if (paths.length > 0) lines.push(`Files: ${paths.join(", ")}`);
    if (turn.status === "interrupted" || turn.status === "cancelled" || turn.status === "denied") {
      lines.push("Status: stopped before completion");
    } else if (turn.status === "error") {
      lines.push("Status: stopped with an error");
    }
    if (lines.length > 0) recent.push(lines.join("\n"));
  }
  while ([...firstSection, ...recent].join("\n").length > THREAD_CUE_CONTEXT_BUDGET && recent.length > 1) {
    recent = recent.slice(1);
  }
  const combined = [...firstSection, ...recent].join("\n");
  if (combined.length <= THREAD_CUE_CONTEXT_BUDGET) return combined;
  const headBudget = 1_600;
  const tailBudget = Math.max(400, THREAD_CUE_CONTEXT_BUDGET - headBudget - 10);
  return clippedHeadAndTail(combined, headBudget, tailBudget);
}

/** Frozen TextGeneration.threadCue prompt. */
export function buildThreadCuePrompt(
  title: string,
  previous: { goal: string; stage: string } | null,
  context: string,
): string {
  const keepInstruction = previous
    ? 'If the recent conversation has not materially changed the overall goal or the current stage compared to the previous cue, reply with {"keep": true}.\nOtherwise reply with {"keep": false, "goal": "...", "stage": "..."}.'
    : 'Reply with {"keep": false, "goal": "...", "stage": "..."}.';
  const previousBlock = previous
    ? `\nPrevious cue:\nGoal: ${previous.goal}\nStage: ${previous.stage}`
    : "";
  const trimmedTitle = title.trim();
  const titleBlock = trimmedTitle ? `\nThread title:\n${trimmedTitle}\n` : "";
  return `Summarize the current state of this conversation as a brief, objective cue so the user can tell at a glance what the thread is doing and where it stands.
Reply with JSON only.
${keepInstruction}
Strict rules:
(a) Write in the user's primary language from the conversation (Simplified Chinese for Chinese conversations, English for English). Keep code symbols, file names, branch names, and product names verbatim.
(b) "goal": one short, objective sentence explaining what this thread is working on overall (at most 80 Chinese characters or 120 characters). If the overall direction has not changed, keep the wording stable with the previous goal.
(c) "stage": one or two objective sentences stating what stage the work currently stands at, what has been completed, or what specific fork or blocker it is stopped on (at most 120 Chinese characters or 180 characters).
(d) Never include next-step suggestions or guidance (such as "建议…", "你可以…", "下一步…", "Next, you can…", "Consider…"). Never include conversation meta-state filler (such as "等待你回复", "等待用户确认", "在这条对话中", "用户询问了", "Waiting for your reply", "Let me know", "In this conversation"). No bold text, no newlines, no em dashes, and never end with a question mark.
${titleBlock}${previousBlock}
Conversation:
${takeChars(context, 8_000)}`;
}

function stripCueCodeFences(output: string): string {
  let text = output.trim();
  if (!text.startsWith("```")) return text;
  text = text.slice(3);
  const newline = text.search(/[\r\n]/);
  if (newline !== -1) {
    const tag = text.slice(0, newline).trim();
    if (!tag.includes("{") && !tag.includes("}")) text = text.slice(newline + 1);
  } else {
    const trimmed = text.trim();
    if (trimmed.toLowerCase().startsWith("json")) text = trimmed.slice(4);
  }
  text = text.trim();
  if (text.endsWith("```")) text = text.slice(0, -3).trim();
  return text;
}

function stripOuterMatchingQuotes(text: string): string {
  let value = text;
  let changed = true;
  while (changed) {
    changed = false;
    for (const [open, close] of [["“", "”"], ["‘", "’"]] as const) {
      if (value.startsWith(open) && value.endsWith(close) && chars(value) >= 2) {
        value = Array.from(value).slice(1, -1).join("");
        changed = true;
      }
    }
  }
  return value;
}

function cleanCueField(raw: string): string {
  let value = Array.from(raw)
    .map((ch) => {
      if (/[\r\n\t\u000B\f\u0085\u2028\u2029]/u.test(ch)) return " ";
      const code = ch.codePointAt(0) ?? 0;
      if ((code >= 0 && code < 32) || (code >= 127 && code <= 159)) return "";
      return ch;
    })
    .join("")
    .replace(/\s+/g, " ")
    .replace(/^[\s"'*]+|[\s"'*]+$/g, "");
  value = stripOuterMatchingQuotes(value).replace(/^[\s"'*]+|[\s"'*]+$/g, "");
  const labelPrefixes = [
    "主线：", "主线:", "目标：", "目标:",
    "当前阶段：", "当前阶段:", "阶段：", "阶段:",
    "Goal:", "Goal：", "Stage:", "Stage：",
  ];
  for (const prefix of labelPrefixes) {
    if (value.toLowerCase().startsWith(prefix.toLowerCase())) {
      value = value.slice(prefix.length);
      break;
    }
  }
  value = value.replace(/^[\s"'*]+|[\s"'*]+$/g, "");
  value = stripOuterMatchingQuotes(value).replace(/^[\s"'*]+|[\s"'*]+$/g, "");
  return withoutEmDashes(value).replace(/\s+/g, " ").replace(/^[\s"'*]+|[\s"'*]+$/g, "");
}

const CUE_FILLER_PATTERNS = [
  "建议你", "建议接下来", "接下来可以", "下一步可以", "下一步建议", "你可以",
  "等待你回复", "等待您的回复", "等待用户回复", "等待你确认", "待你回复", "请告诉我",
  "waiting for your reply", "waiting for your response",
  "next you can", "next, you can", "you can now",
  "i suggest", "i recommend", "let me know if",
];

function stripTrailingCommaFiller(text: string): string {
  let current = text.trim();
  if (!current) return "";
  const trailingPunct = ["。", ".", "；", ";"].includes(current.slice(-1)) ? current.slice(-1) : null;
  for (;;) {
    let commaIndex = -1;
    for (let i = current.length - 1; i >= 0; i--) {
      if (current[i] === "，" || current[i] === ",") {
        commaIndex = i;
        break;
      }
    }
    if (commaIndex === -1) break;
    const tail = current.slice(commaIndex + 1).trim().toLowerCase();
    if (!CUE_FILLER_PATTERNS.some((pattern) => tail.includes(pattern))) break;
    const commaChar = current[commaIndex]!;
    current = current.slice(0, commaIndex).trim();
    if (!current) return "";
    if (trailingPunct && !current.endsWith("。") && !current.endsWith(".")) {
      current += commaChar === "，" ? "。" : trailingPunct;
    }
  }
  const lowerWhole = current.toLowerCase();
  if (CUE_FILLER_PATTERNS.some((pattern) => lowerWhole.includes(pattern))) return "";
  return current;
}

function stripTrailingCueFillerClauses(stage: string): string {
  if (!stage) return "";
  const clauseRanges: [number, number][] = [];
  let start = 0;
  for (let index = 0; index < stage.length; index++) {
    const char = stage[index]!;
    const next = index + 1;
    const isBoundary = char === "。" || char === "；" || char === ";" ||
      (char === "." && (next === stage.length || /\s/.test(stage[next]!)));
    if (isBoundary) {
      clauseRanges.push([start, next]);
      start = next;
    }
  }
  if (start < stage.length) clauseRanges.push([start, stage.length]);

  let keptCount = clauseRanges.length;
  while (keptCount > 0) {
    const [a, b] = clauseRanges[keptCount - 1]!;
    const clause = stage.slice(a, b).trim();
    const lower = clause.toLowerCase();
    if (!clause || CUE_FILLER_PATTERNS.some((pattern) => lower.includes(pattern))) keptCount -= 1;
    else break;
  }
  if (keptCount === 0) return stripTrailingCommaFiller(stage);
  let result = stage.slice(0, clauseRanges[keptCount - 1]![1]).trim();
  result = stripTrailingCommaFiller(result);
  if (keptCount < clauseRanges.length) {
    if (result.endsWith("；") || result.endsWith("，")) result = `${result.slice(0, -1)}。`;
    else if (result.endsWith(";") || result.endsWith(",")) result = `${result.slice(0, -1)}.`;
  }
  return result;
}

function isDisallowedCueText(text: string): boolean {
  if (text.endsWith("?") || text.endsWith("？")) return true;
  const lower = text.toLowerCase();
  const metaPatterns = [
    "在这条对话中", "本次对话",
    "in this conversation", "in this chat",
    "the user asked", "as an ai", "need more context",
  ];
  return metaPatterns.some((pattern) => lower.includes(pattern));
}

/** Frozen TextGeneration.parseThreadCueOutput. */
export function parseThreadCueOutput(
  output: string,
  allowKeep: boolean,
): ThreadCueGenerationResult | null {
  const unfenced = stripCueCodeFences(output);
  const marker = unfenced.trim().replace(/^[\s"'`]+|[\s"'`]+$/g, "");
  if (marker.toLowerCase() === "keep") return allowKeep ? { kind: "keep" } : null;
  const start = unfenced.indexOf("{");
  const end = unfenced.lastIndexOf("}");
  if (start === -1 || end < start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(unfenced.slice(start, end + 1));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const dictionary = parsed as Record<string, unknown>;
  if (dictionary.keep === true) return allowKeep ? { kind: "keep" } : null;
  if (typeof dictionary.goal !== "string" || typeof dictionary.stage !== "string") return null;
  const goal = cleanCueField(dictionary.goal);
  const stage = stripTrailingCueFillerClauses(cleanCueField(dictionary.stage));
  if (!goal || chars(goal) > 120 || !stage || chars(stage) > 180) return null;
  if (isDisallowedCueText(goal) || isDisallowedCueText(stage)) return null;
  return { kind: "updated", goal, stage };
}
