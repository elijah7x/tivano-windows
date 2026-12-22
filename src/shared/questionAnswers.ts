// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Question answer collection ported from Tivano for macOS v3.4.0
// (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/App/Views/Composer/QuestionTab.swift
//   Tivano/App/Runtime/ThreadRuntime.swift (QuestionDraft)
// The renderer and provider form codec share these exact selection rules.

import type { CodexQuestion } from "./types";

/** True when the upstream question model allows several picked choices. */
export function questionAllowsMultiple(question: CodexQuestion): boolean {
  return question.allowsMultiple === true;
}

/** QuestionDraft's initial selection: every recommended choice in a
 *  multiple-choice question, the first recommended choice otherwise. */
export function initialQuestionSelections(
  questions: readonly CodexQuestion[],
): Record<string, string[]> {
  const selections: Record<string, string[]> = {};
  for (const question of questions) {
    const recommended = question.choices
      .map((choice) => choice.label)
      .filter((label) => label.toLocaleLowerCase().includes("recommended"));
    if (recommended.length > 0) {
      selections[question.id] = questionAllowsMultiple(question)
        ? [...recommended]
        : recommended.slice(0, 1);
    }
  }
  return selections;
}

/** QuestionAnswers.collect: picked labels plus the trimmed written answer. */
export function collectQuestionAnswers(
  questions: readonly CodexQuestion[],
  selections: Record<string, string[]>,
  written: Record<string, string>,
): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  for (const question of questions) {
    const values = [...(selections[question.id] ?? [])];
    const text = (written[question.id] ?? "").trim();
    if (text) values.push(text);
    result[question.id] = values;
  }
  return result;
}

/** QuestionAnswers.unansweredCount. */
export function unansweredQuestionCount(
  questions: readonly CodexQuestion[],
  answers: Record<string, string[]>,
): number {
  return questions.filter((question) => (answers[question.id] ?? []).length === 0).length;
}

/** QuestionPage.bareLabel: remove one trailing case-insensitive
 *  " (Recommended)" suffix; otherwise only flag the word when it appears
 *  anywhere in the label. The original label stays the answer value. */
export function bareQuestionChoiceLabel(label: string): {
  label: string;
  isRecommended: boolean;
} {
  const suffix = " (Recommended)";
  if (
    label.length >= suffix.length &&
    label.slice(label.length - suffix.length).toLocaleLowerCase() === suffix.toLocaleLowerCase()
  ) {
    return { label: label.slice(0, label.length - suffix.length), isRecommended: true };
  }
  return { label, isRecommended: label.toLocaleLowerCase().includes("recommended") };
}
