// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-25.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ApprovalCard } from "../src/renderer/components/ApprovalCard";
import { LanguageContext } from "../src/renderer/locale";
import type { ApprovalRequest, LanguageId } from "../src/shared/types";

function approval(): ApprovalRequest {
  return {
    id: "approval-synthetic",
    turnId: "turn-synthetic",
    kind: "action",
    headline: "Codex requests approval",
    title: "Run the synthetic sync",
    symbol: "exclamationmark.shield",
    options: [
      { id: "deny", title: "Deny", role: "deny", scope: "none" },
      { id: "once", title: "Allow once", role: "approve", scope: "once" },
      { id: "session", title: "Allow for session", role: "approve", scope: "session" },
    ],
    status: "pending",
  };
}

function render(lang: LanguageId): string {
  return renderToStaticMarkup(
    createElement(
      LanguageContext.Provider,
      { value: lang },
      createElement(ApprovalCard, { threadId: "thread-synthetic", approval: approval() }),
    ),
  );
}

describe("ApprovalCard stable option selectors", () => {
  it("exposes every approval option id independent of the visible English label", () => {
    const html = render("en");
    expect(html).toContain('data-approval-option="deny"');
    expect(html).toContain('data-approval-option="once"');
    expect(html).toContain('data-approval-option="session"');
    expect(html).toContain("Allow once");
  });

  it("keeps the same option selector when the button label is localized", () => {
    const html = render("zh-Hans");
    expect(html).toContain("允许一次");
    expect(html).toContain('data-approval-option="once"');
  });
});
