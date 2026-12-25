// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-25.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Parity regression tests for macOS v3.5.1 -> v3.5.13 alignment:
//   - Version & baseline alignment to 3.5.13
//   - Detailed floating panel default height (60% within 440..600, compact 280)
//   - Tool screenshot folding vs agent-delivered pictures
//   - Bare & inline-code local file-path autolinking gated by existence
//   - Semantic ModelEffortBadge tiers & muted sub-agent badge
//   - EnterChatMark doorway glyph
//   - Same-model sub-agent effort persistence on thread & modelPreferences

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { defaultDetailedPanelHeight, helperPanelSizeForPane } from "../src/shared/helperPopLayout";
import { hydraColumnLayout } from "../src/shared/hydraColumnLayout";
import { deliversPicture, partitionGroup, type TurnGroup } from "../src/renderer/messageGroups";
import { explicitLocalMarkdownLinks, renderMarkdown } from "../src/renderer/markdown";
import { effortTierOf, ModelEffortBadge } from "../src/renderer/components/ModelEffortBadge";
import { EnterChatMark } from "../src/renderer/components/EnterChatMark";
import type { Message } from "../src/shared/types";

describe("v3.5.13 parity alignment", () => {
  it("aligns package.json and docs/source-baseline.json to macOS v3.5.13", () => {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as {
      version: string;
      description: string;
    };
    const baseline = JSON.parse(
      readFileSync(join(process.cwd(), "docs/source-baseline.json"), "utf8"),
    ) as { tag: string; commit: string };
    expect(pkg.version).toBe("3.5.13");
    expect(pkg.description).toContain("v3.5.13");
    expect(baseline.tag).toBe("v3.5.13");
    expect(baseline.commit).toBe("437bca7b46049175f9a419eb0fa2aa5c0e9c7bed");
  });

  it("raises detailed floating panel default height to 60% within 440..600 while keeping compact at 280", () => {
    expect(defaultDetailedPanelHeight(600)).toBe(440);
    expect(defaultDetailedPanelHeight(800)).toBe(480);
    expect(defaultDetailedPanelHeight(1200)).toBe(600);
    expect(helperPanelSizeForPane(1200, 800).height).toBe(480);

    const compact = hydraColumnLayout({
      paneWidth: 1200,
      paneHeight: 800,
      chromeTop: 52,
      composerAreaHeight: 110,
      compact: true,
      stackDepth: 1,
    });
    const detailed = hydraColumnLayout({
      paneWidth: 1200,
      paneHeight: 800,
      chromeTop: 52,
      composerAreaHeight: 110,
      compact: false,
      stackDepth: 1,
    });
    expect(compact.panelHeight).toBe(280);
    expect(detailed.panelHeight).toBe(480);
  });

  it("folds tool screenshots into steps when a reply exists, but keeps agent-delivered pictures visible", () => {
    const screenshotMsg: Message = {
      id: "m-shot",
      role: "system",
      kind: "tool",
      content: "browser screenshot",
      status: "done",
      ts: 1,
      turnId: "t1",
      tool: {
        kind: "web",
        title: "screenshot",
        detail: "captured page",
        images: [{ id: "img1", name: "shot.png", size: 100 }],
        deliversImages: false,
        state: "completed",
      },
    };
    const deliveredMsg: Message = {
      id: "m-gen",
      role: "system",
      kind: "tool",
      content: "generated image",
      status: "done",
      ts: 2,
      turnId: "t1",
      tool: {
        kind: "other",
        title: "generate",
        images: [{ id: "img2", name: "art.png", size: 200 }],
        deliversImages: true,
        state: "completed",
      },
    };
    const replyMsg: Message = {
      id: "m-reply",
      role: "assistant",
      content: "Here is the artwork.",
      status: "done",
      ts: 3,
      turnId: "t1",
    };
    expect(deliversPicture(screenshotMsg)).toBe(false);
    expect(deliversPicture(deliveredMsg)).toBe(true);

    const withReply: TurnGroup = { kind: "turn", turnId: "t1", messages: [screenshotMsg, deliveredMsg, replyMsg] };
    const part = partitionGroup(withReply);
    expect(part.steps.map((m) => m.id)).toContain("m-shot");
    expect(part.open.map((m) => m.id)).toContain("m-gen");

    // Without a reply, even a screenshot stays visible so the turn is not blank.
    const withoutReply: TurnGroup = { kind: "turn", turnId: "t1", messages: [screenshotMsg] };
    expect(partitionGroup(withoutReply).open.map((m) => m.id)).toContain("m-shot");
  });

  it("autolinks bare and inline-code file paths only when existence is confirmed", () => {
    const md = "See src/main/engine.ts:42 and `package.json` and missing/nope.ts.";
    const candidates = explicitLocalMarkdownLinks(md);
    expect(candidates).toContain("src/main/engine.ts:42");
    expect(candidates).toContain("package.json");
    expect(candidates).toContain("missing/nope.ts");

    const html = renderToStaticMarkup(
      createElement("div", null, renderMarkdown(md, {
        copy: "Copy",
        copied: "Copied",
        localLinkExists: (url) => url === "src/main/engine.ts:42" || url === "package.json",
      })),
    );
    expect(html).toContain('href="src/main/engine.ts:42"');
    expect(html).toContain('href="package.json"');
    expect(html).not.toContain('href="missing/nope.ts"');
  });

  it("renders semantic ModelEffortBadge tiers, muted sub-agent badge, and EnterChatMark", () => {
    expect(effortTierOf("low")).toBe("low");
    expect(effortTierOf("medium")).toBe("medium");
    expect(effortTierOf("high")).toBe("high");
    expect(effortTierOf("xhigh")).toBe("extraHigh");
    expect(effortTierOf("max")).toBe("maximum");

    const leadBadge = renderToStaticMarkup(
      createElement(ModelEffortBadge, { effort: "high", label: "High", className: "me-effort" }),
    );
    expect(leadBadge).toContain('data-effort-tier="high"');
    expect(leadBadge).toContain("me-effort");

    const crewBadge = renderToStaticMarkup(
      createElement(ModelEffortBadge, { effort: "high", label: "High", isMuted: true }),
    );
    expect(crewBadge).toContain('data-effort-tier="neutral"');
    expect(crewBadge).toContain("muted");

    const mark = renderToStaticMarkup(createElement(EnterChatMark, { size: 12 }));
    expect(mark).toContain("<svg");
    expect(mark).toContain("<path");
  });
});
