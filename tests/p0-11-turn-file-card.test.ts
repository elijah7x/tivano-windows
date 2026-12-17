// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-17.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-11 TurnFileCard copy/geometry regressions (v3.4.0 TimelineRows.swift).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { turnFileTitle, turnFilesOverflowLabel } from "../src/renderer/components/TurnFileCard";
import { translate } from "../src/renderer/i18n";
import { anchorPopover } from "../src/shared/popoverAnchor";

const tEn = (key: string, ...vars: string[]) => translate("en", key, vars);
const tZh = (key: string, ...vars: string[]) => translate("zh-Hans", key, vars);

describe("P0-11 TurnFileCard labels", () => {
  it("uses the frozen singular/plural edited-file titles", () => {
    expect(turnFileTitle(1, tEn)).toBe("Edited 1 file");
    expect(turnFileTitle(2, tEn)).toBe("Edited 2 files");
    expect(turnFileTitle(1, tZh)).toBe("已编辑 1 个文件");
    expect(turnFileTitle(2, tZh)).toBe("已编辑 2 个文件");
  });

  it("uses the frozen twelve-row overflow wording", () => {
    expect(turnFilesOverflowLabel(13, tEn)).toBe("and 1 more file");
    expect(turnFilesOverflowLabel(14, tEn)).toBe("and 2 more files");
    expect(turnFilesOverflowLabel(13, tZh)).toBe("还有 1 个文件");
    expect(turnFilesOverflowLabel(14, tZh)).toBe("还有 2 个文件");
  });

  it("carries the frozen confirmation copy in English and zh-Hans", () => {
    expect(tZh("Revert this turn and everything after it?")).toBe("要从这一轮开始还原吗？");
    expect(tZh("Files go back to how they were before this turn, and this turn and anything after it leave the conversation."))
      .toBe("文件会恢复到本轮之前的状态，本轮及之后的内容都会从对话中移除。");
    expect(tZh("Revert from this turn")).toBe("从本轮开始还原文件和对话");
    expect(tZh("Show this turn's changes")).toBe("显示本轮的改动");
    expect(tZh("Binary")).toBe("二进制");
  });
});

describe("P0-11 shared timeline pill geometry", () => {
  it("keeps the frozen fully rounded soft-grey treatment and pill metrics", () => {
    const css = readFileSync(join(__dirname, "../src/renderer/styles.css"), "utf8");
    const block = css.match(/\.turn-file-card\s*\{[^}]+\}/s)?.[0] ?? "";
    expect(block).toContain("border-radius: 18px");
    expect(block).toContain("padding: 6px 6px 6px 12px");
    expect(block).toContain("border: 0");
    expect(block).not.toContain("border: 1px");
    expect(css).toContain(".turn-file-gap");
    expect(css).toContain("width: 20px");
    expect(css).toContain(".turn-file-round");
  });

  it("keeps the frozen running-work and review pill affordances", () => {
    const css = readFileSync(join(__dirname, "../src/renderer/styles.css"), "utf8");
    const working = css.match(/\.hydra-working-pill\s*\{[^}]+\}/s)?.[0] ?? "";
    expect(working).toContain("border-radius: 18px");
    expect(working).toContain("padding: 8px 14px 8px 12px");
    expect(working).toContain("border: 0");
    expect(working).toContain("var(--accent) 10%");
    expect(working).not.toContain("border: 1px");
    const review = css.match(/\.timeline-hydra-review \.hydra-review\s*\{[^}]+\}/s)?.[0] ?? "";
    expect(review).toContain("width: 100%");
    expect(review).toContain("border-radius: 18px");
    expect(review).toContain("border: 0");
    expect(css).toContain(".hydra-working-chevron");
    expect(css).toContain(".timeline-hydra-review .hydra-review > summary::after");
  });

  it("portals the files popover out of the timeline and uses the clamping anchor hook", () => {
    const src = readFileSync(join(__dirname, "../src/renderer/components/TurnFileCard.tsx"), "utf8");
    expect(src).toContain("createPortal(");
    expect(src).toContain("document.body");
    expect(src).toContain("useAnchoredPopover");
    expect(src).toContain('preferredSide: "bottom"');
    expect(src).toContain("constrainSideHeight: true");
    expect(src).not.toContain("top: rect.bottom + 6");
  });

  it("flips a tail-anchored files popover above the pill instead of clipping it", () => {
    const position = anchorPopover({
      anchor: { left: 40, right: 300, top: 730, bottom: 760, width: 260, height: 30 },
      popover: { width: 360, height: 420 },
      viewport: { width: 800, height: 800 },
      preferredSide: "bottom",
      align: "start",
      constrainSideHeight: true,
      gap: 6,
      margin: 8,
      maxWidth: 360,
      maxHeight: 560,
    });
    expect(position.side).toBe("top");
    expect(position.left).toBe(40);
    expect(position.top + Math.min(420, position.maxHeight)).toBeLessThanOrEqual(724);
  });
});
