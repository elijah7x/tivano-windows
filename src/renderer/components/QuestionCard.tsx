// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Question card ported from Tivano for macOS v3.4.0
// (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/App/Views/Composer/QuestionTab.swift
//   Tivano/App/Runtime/ThreadRuntime.swift (QuestionDraft)
// SwiftUI's popover sheet becomes the inline Windows card: the same one-page
// carousel, choice rows, free-text field, paging capsules and footer actions.
// The card only ever submits the opaque providerKey it was shown plus bounded
// answer strings.

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CodexQuestion, CodexQuestionRequest } from "../../shared/types";
import {
  bareQuestionChoiceLabel,
  collectQuestionAnswers,
  initialQuestionSelections,
  questionAllowsMultiple,
  unansweredQuestionCount,
} from "../../shared/questionAnswers";
import { useT } from "../locale";
import { tryCall } from "../client";
import { ChromeTextInput } from "./ChromeControls";

const MAX_PAGE_HEIGHT = 360;
const MIN_PAGE_HEIGHT = 120;

export function QuestionCard(props: {
  threadId: string;
  question: CodexQuestionRequest;
}): React.JSX.Element {
  const t = useT();
  const { question } = props;
  const pending = question.status === "pending";
  const [page, setPage] = useState(0);
  const [selections, setSelections] = useState<Record<string, string[]>>(() =>
    initialQuestionSelections(question.questions),
  );
  const [written, setWritten] = useState<Record<string, string>>({});
  const [sent, setSent] = useState(false);
  const [pageHeight, setPageHeight] = useState<number | null>(null);
  const pageContentRefs = useRef<Array<HTMLDivElement | null>>([]);
  const advanceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeRef = useRef(false);
  activeRef.current = pending && !sent;

  const total = question.questions.length;
  const currentPage = Math.min(page, Math.max(0, total - 1));
  const answers = useMemo(
    () => collectQuestionAnswers(question.questions, selections, written),
    [question.questions, selections, written],
  );
  const unanswered = unansweredQuestionCount(question.questions, answers);
  const isComplete = unanswered === 0;

  useLayoutEffect(() => {
    let largest = 0;
    for (const node of pageContentRefs.current.slice(0, total)) {
      largest = Math.max(largest, node?.scrollHeight ?? 0);
    }
    setPageHeight(Math.min(Math.max(largest, MIN_PAGE_HEIGHT), MAX_PAGE_HEIGHT));
  }, [question.providerKey, question.questions, total]);

  useEffect(
    () => () => {
      if (advanceTimer.current) clearTimeout(advanceTimer.current);
    },
    [],
  );

  const clearAdvance = () => {
    if (advanceTimer.current) clearTimeout(advanceTimer.current);
    advanceTimer.current = null;
  };

  const submit = (skip: boolean) => {
    if (sent || !pending) return;
    clearAdvance();
    const payload = skip ? {} : collectQuestionAnswers(question.questions, selections, written);
    setSent(true);
    tryCall("questions:answer", {
      threadId: props.threadId,
      providerKey: question.providerKey,
      answers: payload,
      written: skip ? {} : written,
    });
  };

  const advance = () => {
    if (!pending || sent) return;
    clearAdvance();
    if (currentPage < total - 1) {
      setPage(currentPage + 1);
      return;
    }
    if (isComplete) submit(false);
  };

  const scheduleSinglePickAdvance = (fromPage: number) => {
    clearAdvance();
    advanceTimer.current = setTimeout(() => {
      advanceTimer.current = null;
      if (!activeRef.current) return;
      setPage((now) => (now === fromPage && now < total - 1 ? now + 1 : now));
    }, 180);
  };

  const choose = (item: CodexQuestion, label: string, pageIndex: number) => {
    if (!pending || sent) return;
    const multiple = questionAllowsMultiple(item);
    const wasSelected = (selections[item.id] ?? []).includes(label);
    if (multiple) {
      setSelections((prev) => {
        const current = prev[item.id] ?? [];
        return {
          ...prev,
          [item.id]: wasSelected
            ? current.filter((value) => value !== label)
            : [...current, label],
        };
      });
      return;
    }
    setSelections((prev) => ({ ...prev, [item.id]: wasSelected ? [] : [label] }));
    if (!wasSelected) {
      setWritten((prev) => {
        const next = { ...prev };
        delete next[item.id];
        return next;
      });
      if (pageIndex < total - 1) scheduleSinglePickAdvance(pageIndex);
    }
  };

  const write = (item: CodexQuestion, text: string) => {
    if (!pending || sent) return;
    setWritten((prev) => ({ ...prev, [item.id]: text }));
    if (!questionAllowsMultiple(item) && text.trim()) {
      setSelections((prev) => ({ ...prev, [item.id]: [] }));
    }
  };

  if (total === 0) return <></>;
  const title = total === 1 ? t("1 question") : t("%d questions", String(total));
  const caption = question.status === "expired"
    ? ""
    : sent || question.status === "answered"
      ? t("answered")
      : t("to answer");

  return (
    <section className="approval question" role="group" aria-label={title}>
      <div className="headline">
        {title}
        {caption && <span className="qcount">{caption}</span>}
      </div>
      {pending && !sent ? (
        <div className="qsheet">
          {total > 1 && (
            <div className="qpager">
              {question.questions.map((item, itemIndex) => {
                const answered = (answers[item.id] ?? []).length > 0;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`qpage-dot${itemIndex === currentPage ? " current" : ""}${answered ? " answered" : ""}`}
                    aria-label={t("Question %lld of %lld", String(itemIndex + 1), String(total))}
                    aria-current={itemIndex === currentPage ? "page" : undefined}
                    onClick={() => setPage(itemIndex)}
                  />
                );
              })}
              <span className="qspacer" aria-hidden="true" />
              <span className="qpager-count">
                {t("%d of %d", String(currentPage + 1), String(total))}
              </span>
            </div>
          )}

          <div
            className="qviewport"
            style={pageHeight === null ? undefined : { height: pageHeight }}
          >
            <div
              className="qtrack"
              style={{ transform: `translateX(-${currentPage * 100}%)` }}
            >
              {question.questions.map((item, pageIndex) => {
                const multiple = questionAllowsMultiple(item);
                const visiblePage = pageIndex === currentPage;
                return (
                  <div className="qpage" key={item.id} aria-hidden={!visiblePage}>
                    <div
                      className="qpage-content"
                      ref={(node) => {
                        pageContentRefs.current[pageIndex] = node;
                      }}
                    >
                      {item.header && <p className="qheader">{item.header}</p>}
                      <p className="qprompt">{item.prompt}</p>
                      {item.choices.map((choice, choiceIndex) => {
                        const isSelected = (selections[item.id] ?? []).includes(choice.label);
                        const bare = bareQuestionChoiceLabel(choice.label);
                        return (
                          <button
                            key={`${choiceIndex}:${choice.label}`}
                            type="button"
                            className={`qchoice${isSelected ? " selected" : ""}`}
                            role={multiple ? "checkbox" : "radio"}
                            aria-checked={isSelected}
                            tabIndex={visiblePage ? 0 : -1}
                            onClick={() => choose(item, choice.label, pageIndex)}
                          >
                            <span
                              className={`qsymbol${multiple ? " multiple" : ""}${isSelected ? " selected" : ""}`}
                              aria-hidden="true"
                            />
                            <span className="qchoice-text">
                              <span className="qchoice-titleline">
                                <span className="qlabel">{bare.label}</span>
                                {bare.isRecommended && (
                                  <span className="qrecommended">{t("Recommended")}</span>
                                )}
                              </span>
                              {choice.detail && <span className="qdetail">{choice.detail}</span>}
                            </span>
                          </button>
                        );
                      })}
                      {(item.allowsOther || item.choices.length === 0) && (
                        <ChromeTextInput
                          className="qother"
                          type={item.isSecret ? "password" : "text"}
                          placeholder={
                            item.isSecret || item.choices.length === 0
                              ? t("Your answer")
                              : t("Something else")
                          }
                          value={written[item.id] ?? ""}
                          tabIndex={visiblePage ? 0 : -1}
                          onChange={(event) => write(item, event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key !== "Enter") return;
                            event.preventDefault();
                            advance();
                          }}
                        />
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="qdivider" aria-hidden="true" />
          <div className="qfooter">
            {total > 1 && (
              <button
                type="button"
                className="qprev"
                disabled={currentPage === 0}
                title={t("Previous question")}
                aria-label={t("Previous question")}
                onClick={() => setPage(Math.max(0, currentPage - 1))}
              >
                ‹
              </button>
            )}
            {unanswered > 0 && (
              <span className="qremaining">
                {unanswered === 1
                  ? t("1 question still to answer")
                  : t("%d questions still to answer", String(unanswered))}
              </span>
            )}
            <span className="qspacer" aria-hidden="true" />
            <button
              type="button"
              title={t("Sends no answers and lets the agent carry on")}
              onClick={() => submit(true)}
            >
              {t("Don't Answer")}
            </button>
            {currentPage < total - 1 && !isComplete ? (
              <button
                type="button"
                className="primary"
                title={t("Goes to the next question")}
                onClick={advance}
              >
                {t("Next")}
              </button>
            ) : (
              <>
                {currentPage < total - 1 && (
                  <button
                    type="button"
                    title={t("Goes to the next question")}
                    onClick={advance}
                  >
                    {t("Next")}
                  </button>
                )}
                <button
                  type="button"
                  className="primary"
                  disabled={!isComplete}
                  title={
                    isComplete
                      ? t("Sends your answers")
                      : total === 1
                        ? t("Answer the question to send")
                        : t("Answer all %d questions to send", String(total))
                  }
                  onClick={() => submit(false)}
                >
                  {t("Send")}
                </button>
              </>
            )}
          </div>
        </div>
      ) : (
        <p className="resolved">
          {question.status === "expired" ? t("Interrupted") : t("Sent — waiting for Codex")}
        </p>
      )}
    </section>
  );
}
