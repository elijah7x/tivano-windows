// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-07.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app

import { describe, expect, it } from "vitest";
import {
  findBareLocalPathMatches,
  inlineCodeLocalPath,
  validBareLocalPathCandidate,
} from "../src/shared/localPathLink";

describe("local path autolink candidates", () => {
  it("accepts conservative Windows, rooted, relative, file-URL and UNC shapes", () => {
    const valid = [
      "out/report.pdf",
      "src\\renderer\\app.tsx:12",
      "C:\\tmp\\image.png",
      "C:/tmp/video.mp4",
      "\\\\?\\C:\\tmp\\page.html",
      "//?/C:/tmp/page.html",
      "\\\\nas\\share\\document.pdf",
      "~\\docs\\report.pdf",
      "/tmp/report.pdf",
      "\\docs\\report.pdf",
      "file:///C:/tmp/report.pdf",
      "../out/report.pdf",
      "./out/report.pdf",
    ];
    for (const candidate of valid) {
      expect(validBareLocalPathCandidate(candidate), candidate).toBe(true);
    }
  });

  it("rejects prose non-paths, web/code schemes and executable spellings", () => {
    const invalid = [
      "report.pdf", // a single bare filename needs code-span context
      "README",
      "https://example.com/report.pdf",
      "http://localhost:3000/index.html",
      "javascript:alert(1)",
      "data:text/html,evil",
      "C:\\tmp\\run.exe",
      "C:\\tmp\\script.ps1",
      "C:\\tmp\\script.js",
      "C:tmp\\report.txt",
      "..\\..\\Windows\\System32\\calc.exe",
      "out/report",
      "out/.hidden",
    ];
    for (const candidate of invalid) {
      expect(validBareLocalPathCandidate(candidate), candidate).toBe(false);
    }
  });

  it("finds bare candidates without swallowing sentence punctuation", () => {
    const text = "Open out/report.pdf, then C:\\tmp\\shot.png.";
    const matches = findBareLocalPathMatches(text);
    expect(matches.map((m) => m.text)).toEqual(["out/report.pdf", "C:\\tmp\\shot.png"]);
    expect(text.slice(matches[0]!.start, matches[0]!.end)).toBe("out/report.pdf");
    expect(text.slice(matches[1]!.start, matches[1]!.end)).toBe("C:\\tmp\\shot.png");
  });

  it("splits comma-separated prose candidates instead of merging them", () => {
    const matches = findBareLocalPathMatches("out/a.pdf,out/b.md;C:\\tmp\\c.png");
    expect(matches.map((m) => m.text)).toEqual(["out/a.pdf", "out/b.md", "C:\\tmp\\c.png"]);
  });

  it("allows CJK prose to abut a path while ASCII words stay opaque", () => {
    expect(
      findBareLocalPathMatches("保存在C:\\tmp\\shot.png，请查看").map((m) => m.text),
    ).toEqual(["C:\\tmp\\shot.png"]);
    expect(
      findBareLocalPathMatches("保存在~\\docs\\report.pdf，请查看").map((m) => m.text),
    ).toEqual(["~\\docs\\report.pdf"]);
    expect(
      findBareLocalPathMatches("保存在/tmp/report.pdf，请查看").map((m) => m.text),
    ).toEqual(["/tmp/report.pdf"]);
    expect(
      findBareLocalPathMatches("详见docs/preview/index.html，检查预览").map((m) => m.text),
    ).toEqual(["docs/preview/index.html"]);
    expect(
      findBareLocalPathMatches("详见./docs/preview/index.html，检查预览").map((m) => m.text),
    ).toEqual(["./docs/preview/index.html"]);
    expect(
      findBareLocalPathMatches("详见 Docs/产品/欢迎.md。").map((m) => m.text),
    ).toEqual(["Docs/产品/欢迎.md"]);
    expect(
      findBareLocalPathMatches("详见Docs/产品/欢迎.md。").map((m) => m.text),
    ).toEqual(["Docs/产品/欢迎.md"]);
    expect(
      findBareLocalPathMatches("打开 文档/报告.md。").map((m) => m.text),
    ).toEqual(["文档/报告.md"]);
    expect(findBareLocalPathMatches("abcC:\\tmp\\shot.png")).toEqual([]);
  });

  it("covers upstream-style media, webpage, document, data and code extensions", () => {
    const valid = [
      "out/photo.heic", "out/video.mkv", "out/page.xhtml", "out/book.epub",
      "out/data.jsonl", "out/config.env", "out/patch.diff", "out/main.mjs",
      "out/component.vue", "out/proxy.proto", "docs\\欢迎.md",
    ];
    for (const candidate of valid) {
      expect(validBareLocalPathCandidate(candidate), candidate).toBe(true);
    }
    expect(validBareLocalPathCandidate("out/..txt")).toBe(false);
  });
  it("does not scan inside a bare web URL", () => {
    expect(findBareLocalPathMatches("see https://example.com/docs/report.pdf now")).toEqual([]);
    expect(findBareLocalPathMatches("see https://example.com/search?file=out/report.pdf now")).toEqual([]);
    expect(findBareLocalPathMatches("see http://example.com/#out/report.pdf now")).toEqual([]);
    expect(
      findBareLocalPathMatches("https://example.com/search?file=out/a.pdf then out/b.pdf").map((m) => m.text),
    ).toEqual(["out/b.pdf"]);
  });

  it("scans a Windows device-prefix path as one candidate", () => {
    const device = "\\\\?\\C:\\tmp\\page.html";
    expect(findBareLocalPathMatches(`open ${device} now`).map((m) => m.text)).toEqual([device]);
  });

  it("accepts spaces only inside anchored inline-code path shapes", () => {
    const spaced = "C:\\tmp files\\report final.txt";
    expect(inlineCodeLocalPath(spaced)).toBe(spaced);
    expect(inlineCodeLocalPath("~\\my docs\\report final.txt")).toBe("~\\my docs\\report final.txt");
    expect(inlineCodeLocalPath("cat report.pdf")).toBeNull();
    expect(inlineCodeLocalPath("C:\\tmp files\\report.txt;rm x")).toBeNull();
  });
  it("accepts whole inline-code paths including single filenames", () => {
    const valid = [
      "report.pdf",
      "src/main.ts",
      "src\\main.ts:12",
      "C:\\tmp\\image.png",
      "//?/C:/tmp/page.html",
      "~/docs/report.pdf",
      "file:///C:/tmp/report.pdf",
    ];
    for (const candidate of valid) {
      expect(inlineCodeLocalPath(candidate), candidate).toBe(candidate);
    }
  });

  it("rejects commands, whitespace, shell metacharacters and non-path code", () => {
    const invalid = [
      "rm -rf src/main.ts",
      "cat report.pdf",
      "-rf",
      "src/main.ts;rm x",
      "src/main.ts|rm x",
      "src/main.ts$(whoami)",
      "https://example.com/report.pdf",
      "README",
      " C:\\tmp\\image.png",
    ];
    for (const candidate of invalid) {
      expect(inlineCodeLocalPath(candidate), candidate).toBeNull();
    }
  });

  it("stays linear and finite over hostile punctuation and repetition", () => {
    const hostile = `${"(".repeat(5000)}${"a".repeat(5000)}${")".repeat(5000)} out/report.pdf`;
    const started = Date.now();
    const matches = findBareLocalPathMatches(hostile);
    expect(Date.now() - started).toBeLessThan(250);
    expect(matches.map((m) => m.text)).toEqual(["out/report.pdf"]);
  });
});
