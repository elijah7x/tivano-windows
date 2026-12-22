// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-81 question-card structure and answer collection, ported from
// QuestionTab.swift/QuestionDraft @ macOS v3.4.0.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { QuestionCard } from "../src/renderer/components/QuestionCard";
import { LanguageContext } from "../src/renderer/locale";
import type { CodexQuestion, CodexQuestionRequest } from "../src/shared/types";
import {
  bareQuestionChoiceLabel,
  collectQuestionAnswers,
  initialQuestionSelections,
  unansweredQuestionCount,
} from "../src/shared/questionAnswers";
import type { LanguageId } from "../src/shared/types";

function question(over: Partial<CodexQuestion> = {}): CodexQuestion {
  return {
    id: "q1",
    header: "Deployment",
    prompt: "Where should the synthetic release go?",
    choices: [
      { label: "Deploy now (Recommended)", detail: "Uses the synthetic staging slot" },
      { label: "Hold", detail: "Waits for another prompt" },
    ],
    allowsMultiple: false,
    allowsOther: true,
    isSecret: false,
    ...over,
  };
}

function request(
  questions: CodexQuestion[],
  status: CodexQuestionRequest["status"] = "pending",
): CodexQuestionRequest {
  return { providerKey: "synthetic-question", questions, status };
}

function render(
  questions: CodexQuestion[],
  lang: LanguageId = "en",
  status: CodexQuestionRequest["status"] = "pending",
): string {
  return renderToStaticMarkup(
    createElement(
      LanguageContext.Provider,
      { value: lang },
      createElement(QuestionCard, {
        threadId: "thread-synthetic",
        question: request(questions, status),
      }),
    ),
  );
}

describe("QuestionCard (P2-81 QuestionTab port)", () => {
  it("shows the real header, prompt, option labels and descriptions — never bare numbers", () => {
    const html = render([question()]);
    expect(html).toContain("Deployment");
    expect(html).toContain("Where should the synthetic release go?");
    expect(html).toContain("Deploy now");
    expect(html).toContain("Uses the synthetic staging slot");
    expect(html).toContain("Hold");
    expect(html).toContain("Waits for another prompt");
    expect(html).not.toContain(">1<");
    expect(html).toContain("1 question");
    expect(html).toContain("to answer");
  });

  it("splits a trailing recommended suffix into the upstream capsule and preselects it", () => {
    const html = render([question()]);
    expect(html).toContain("qrecommended");
    expect(html).toContain("Recommended");
    expect(html).toContain('aria-checked="true"');
    expect(html).not.toContain("Deploy now (Recommended)</span>");
  });

  it("uses Don't Answer, exact free-text placeholders, and a masked secret input", () => {
    const html = render([
      question({ allowsOther: true }),
      question({
        id: "secret",
        choices: [],
        allowsOther: true,
        isSecret: true,
        prompt: "Paste the synthetic token.",
      }),
    ]);
    expect(html).toContain("Don&#x27;t Answer");
    expect(html).not.toContain(">Skip<");
    expect(html).toContain('placeholder="Something else"');
    expect(html).toContain('type="password"');
    expect(html).toContain('placeholder="Your answer"');
  });

  it("renders the multi-question carousel capsules, counter and remaining count", () => {
    const html = render([
      question({ id: "first", header: "First", prompt: "Pick the first synthetic answer." }),
      question({
        id: "second",
        header: "Second",
        prompt: "Pick the second synthetic answer.",
        choices: [{ label: "Alpha" }, { label: "Beta" }],
      }),
    ]);
    expect(html).toContain("2 questions");
    expect(html).toContain("1 of 2");
    expect(html).toContain("First");
    expect(html).toContain("Pick the first synthetic answer.");
    expect(html).toContain("Second");
    expect(html).toContain("Pick the second synthetic answer.");
    expect((html.match(/qpage-dot/g) ?? []).length).toBe(2);
    expect(html).toContain("1 question still to answer");
    expect(html).toContain("Previous question");
    expect(html).toContain("Next");
  });

  it("does not describe a settled card as still waiting for an answer", () => {
    const html = render([question()], "en", "answered");
    expect(html).toContain(">answered</span>");
    expect(html).not.toContain(">to answer</span>");
  });

  it("uses checkboxes for multi-select questions and radios for single-choice questions", () => {
    const html = render([
      question({ id: "single" }),
      question({
        id: "multi",
        allowsMultiple: true,
        prompt: "Pick every synthetic capability.",
        choices: [{ label: "API" }, { label: "Worker" }],
      }),
    ]);
    expect(html).toContain('role="radio"');
    expect(html).toContain('role="checkbox"');
  });

  it("localizes the upstream question wording in zh-Hans", () => {
    const html = render([question()], "zh-Hans");
    expect(html).toContain("1 个问题");
    expect(html).toContain("待回答");
    expect(html).toContain("推荐");
    expect(html).toContain("其他");
    expect(html).toContain("不作答");
    expect(html).toContain("发送");
  });
});

describe("question answer collection", () => {
  it("preselects every recommended choice for multiple choice and only the first otherwise", () => {
    const multi = question({
      id: "multi",
      allowsMultiple: true,
      choices: [
        { label: "Alpha (Recommended)" },
        { label: "Beta recommended" },
        { label: "Gamma" },
      ],
    });
    const single = question({
      id: "single",
      choices: [{ label: "One (Recommended)" }, { label: "Two (Recommended)" }],
    });
    expect(initialQuestionSelections([multi, single])).toEqual({
      multi: ["Alpha (Recommended)", "Beta recommended"],
      single: ["One (Recommended)"],
    });
  });

  it("collects picked labels plus the trimmed written answer in question order", () => {
    const questions = [question({ id: "a" }), question({ id: "b", choices: [] })];
    const answers = collectQuestionAnswers(
      questions,
      { a: ["Hold"] },
      { a: "  detail  ", b: "  free text  " },
    );
    expect(answers).toEqual({ a: ["Hold", "detail"], b: ["free text"] });
    expect(unansweredQuestionCount(questions, answers)).toBe(0);
  });

  it("keeps the original label as the answer while only the display strips the suffix", () => {
    expect(bareQuestionChoiceLabel("Deploy now (Recommended)")).toEqual({
      label: "Deploy now",
      isRecommended: true,
    });
    expect(bareQuestionChoiceLabel("deploy now (recommended)")).toEqual({
      label: "deploy now",
      isRecommended: true,
    });
    expect(bareQuestionChoiceLabel("A recommended path")).toEqual({
      label: "A recommended path",
      isRecommended: true,
    });
    expect(bareQuestionChoiceLabel("Plain")).toEqual({ label: "Plain", isRecommended: false });
  });
});
