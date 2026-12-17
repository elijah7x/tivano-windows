// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-11-28.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-41 Toolbox outputs: artifact classification, capture from chat/tool
// activity, newest-first ordering, bounded retention, win32/posix path
// resolution, opaque-id open/reveal resolution and the panel view.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { ArtifactsService } from "../src/main/artifactsService";
import { requestValidators } from "../src/shared/ipc";
import {
  artifactKind,
  cleanArtifactPath,
  collectArtifactCandidates,
  extractArtifactPaths,
  resolveArtifacts,
  type ArtifactSourceMessage,
  type ThreadArtifactItem,
} from "../src/shared/threadArtifacts";
import { appendMention, ToolboxOutputs, type ToolboxState } from "../src/renderer/components/ToolboxPanel";
import { translate } from "../src/renderer/i18n";

const statFrom = (files: Record<string, number>) => (p: string) => files[p] ?? null;

describe("P1-41 artifact classification", () => {
  it("maps extensions to the four kinds and ignores the rest", () => {
    expect(artifactKind("report.MD")).toBe("document");
    expect(artifactKind("deck.pptx")).toBe("document");
    expect(artifactKind("site/index.html")).toBe("webpage");
    expect(artifactKind("chart.webp")).toBe("image");
    expect(artifactKind("demo.mkv")).toBe("video");
    expect(artifactKind("main.ts")).toBeNull();
    expect(artifactKind(".png")).toBeNull();
    expect(artifactKind("https://example.test/a.png")).toBeNull();
  });

  it("cleans file URLs, fragments and line suffixes", () => {
    expect(cleanArtifactPath("file:///C:/work/out%20put.pdf")).toBe("C:/work/out put.pdf");
    expect(cleanArtifactPath("file:///C%3A/work/out.pdf")).toBeNull();
    expect(cleanArtifactPath("file:///srv/work/a.png")).toBe("/srv/work/a.png");
    expect(cleanArtifactPath("<docs/a.md#intro>")).toBe("docs/a.md");
    expect(cleanArtifactPath("docs/a.md:12:4")).toBe("docs/a.md");
    expect(cleanArtifactPath("C:\\work\\a.md:3")).toBe("C:\\work\\a.md");
    expect(cleanArtifactPath("mailto:someone@example.test")).toBeNull();
  });

  it("extracts markdown links, backticks and bare paths from text", () => {
    const text =
      "Wrote [the report](out/report.pdf), `assets/logo.svg` and C:\\work\\clip.mp4; see https://example.test/x.png and main.ts.";
    expect(extractArtifactPaths(text)).toEqual(
      expect.arrayContaining(["out/report.pdf", "assets/logo.svg", "C:\\work\\clip.mp4"]),
    );
    expect(extractArtifactPaths(text).some((p) => p.includes("example.test"))).toBe(false);
    expect(extractArtifactPaths(text).some((p) => p.endsWith("main.ts"))).toBe(false);
  });

  it("extracts absolute and dot-relative bare paths in linear time", () => {
    expect(extractArtifactPaths("Wrote /srv/work/a.png, ./out/report.pdf and ../out/clip.mp4.")).toEqual(
      expect.arrayContaining(["/srv/work/a.png", "./out/report.pdf", "../out/clip.mp4"]),
    );
    expect(extractArtifactPaths(`${"a/".repeat(500)}x`)).toEqual([]);
  });
});

describe("P1-41 artifact capture order", () => {
  it("lists newest first from assistant text, plans, edit tools and touched paths", () => {
    const messages: ArtifactSourceMessage[] = [
      { role: "user", content: "make old.md", turnId: "t1" },
      { role: "assistant", content: "Created `old.md`.", turnId: "t1" },
      { role: "user", content: "and more", turnId: "t2" },
      {
        role: "system",
        kind: "tool",
        content: "",
        turnId: "t2",
        tool: { kind: "edit", paths: ["site/index.html", "out/report.pdf"] },
      },
      { role: "system", kind: "tool", content: "", turnId: "t2", tool: { kind: "command", title: "ls shot.png" } },
      { role: "system", kind: "plan", content: "1. write plan.md", turnId: "t2" },
    ];
    const touched = new Map([
      ["t2", ["notes.txt"]],
      ["t9", ["orphan.csv"]],
    ]);
    const raws = collectArtifactCandidates({ messages, touchedByTurn: touched });
    expect(raws.map((c) => c.raw)).toEqual(["plan.md", "notes.txt", "out/report.pdf", "site/index.html", "old.md", "orphan.csv"]);
    expect(raws.map((c) => c.turnIndex)).toEqual([1, 1, 1, 1, 0, 2]);
  });

  it("reads legacy multi-file edit detail when structured paths are absent", () => {
    const messages: ArtifactSourceMessage[] = [
      {
        role: "system",
        kind: "tool",
        content: "",
        turnId: "t3",
        tool: { kind: "edit", detail: "+4 −1  out/report.pdf\n+2 −0  site/index.html" },
      },
    ];
    expect(
      collectArtifactCandidates({ messages, touchedByTurn: new Map() }).map((c) => c.raw),
    ).toEqual(["site/index.html", "out/report.pdf"]);
  });

  it("falls back to edit detail when structured paths are empty or blank", () => {
    const messages: ArtifactSourceMessage[] = [
      {
        role: "system",
        kind: "tool",
        content: "",
        turnId: "t4",
        tool: { kind: "edit", paths: [], detail: "+4 −1  out/report.pdf" },
      },
      {
        role: "system",
        kind: "tool",
        content: "",
        turnId: "t5",
        tool: { kind: "edit", paths: ["", "site/index.html"], detail: "+2 −0  ignored.md" },
      },
    ];
    expect(
      collectArtifactCandidates({ messages, touchedByTurn: new Map() }).map((c) => c.raw),
    ).toEqual(["site/index.html", "out/report.pdf"]);
  });
});

describe("P1-41 artifact resolution (win32)", () => {
  const root = "C:\\Users\\dev\\proj";
  const home = "C:\\Users\\dev";
  it("resolves relative, forward-slash and file URL forms; folds case; drops excluded and missing", () => {
    const items = resolveArtifacts(
      [
        { raw: "out/report.pdf", turnIndex: 2 },
        { raw: "C:\\USERS\\DEV\\PROJ\\out\\REPORT.pdf" },
        { raw: "file:///C:/Users/dev/proj/site/index.html" },
        { raw: "node_modules/pkg/readme.md" },
        { raw: "missing.png" },
        { raw: "~\\Pictures\\shot.png" },
        { raw: "D:\\elsewhere\\clip.mp4" },
      ],
      {
        pathApi: win32,
        workingDirectory: root,
        home,
        statFile: statFrom({
          [win32.join(root, "out", "report.pdf")]: 2048,
          [win32.join(root, "site", "index.html")]: 0,
          [win32.join(root, "node_modules", "pkg", "readme.md")]: 10,
          [win32.join(home, "Pictures", "shot.png")]: 5,
          "D:\\elsewhere\\clip.mp4": 9,
        }),
      },
    );
    expect(items).toEqual([
      {
        path: "C:\\Users\\dev\\proj\\out\\report.pdf",
        name: "report.pdf",
        displayPath: "out\\report.pdf",
        mentionPath: "out/report.pdf",
        kind: "document",
        turnIndex: 2,
        size: 2048,
      },
      {
        path: "C:\\Users\\dev\\proj\\site\\index.html",
        name: "index.html",
        displayPath: "site\\index.html",
        mentionPath: "site/index.html",
        kind: "webpage",
      },
      { path: "C:\\Users\\dev\\Pictures\\shot.png", name: "shot.png", displayPath: "~\\Pictures\\shot.png", kind: "image", size: 5 },
      { path: "D:\\elsewhere\\clip.mp4", name: "clip.mp4", displayPath: "D:\\elsewhere\\clip.mp4", kind: "video", size: 9 },
    ]);
  });

  it("keeps dot-prefixed filenames inside the workspace and excludes case-folded system folders", () => {
    const items = resolveArtifacts(
      [{ raw: "..notes.md" }, { raw: "NODE_MODULES/pkg/readme.md" }, { raw: "DERIVEDDATA/out/report.pdf" }],
      {
        pathApi: win32,
        workingDirectory: root,
        home,
        statFile: () => 1,
      },
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      name: "..notes.md",
      displayPath: "..notes.md",
      mentionPath: "..notes.md",
    });
  });

  it("never resolves a relative path without a working directory", () => {
    const seen: string[] = [];
    const items = resolveArtifacts([{ raw: "a.md" }], {
      pathApi: win32,
      workingDirectory: null,
      home: null,
      statFile: (p) => (seen.push(p), 1),
    });
    expect(items).toEqual([]);
    expect(seen).toEqual([]);
  });

  it("rejects UNC and file-url host paths before any filesystem check", () => {
    expect(cleanArtifactPath("/\\server\\share\\report.pdf")).toBeNull();
    expect(cleanArtifactPath("\\/server/share/report.pdf")).toBeNull();
    expect(cleanArtifactPath("file:////server/share/report.pdf")).toBeNull();
    expect(cleanArtifactPath("file:///%2fserver/share/report.pdf")).toBeNull();
    expect(cleanArtifactPath("file:///\\server\\share\\report.pdf")).toBeNull();
    expect(cleanArtifactPath("file:///C%3A/work/report.pdf")).toBeNull();
    expect(cleanArtifactPath("file:///%43%3A/work/report.pdf")).toBeNull();
    expect(cleanArtifactPath("C%3A/work/report.pdf")).toBeNull();
    let checks = 0;
    const items = resolveArtifacts(
      [
        { raw: "\\\\server\\share\\report.pdf" },
        { raw: "//server/share/report.pdf" },
        { raw: "/\\server\\share\\report.pdf" },
        { raw: "\\/server/share/report.pdf" },
        { raw: "file://server/share/report.pdf" },
        { raw: "file:////server/share/report.pdf" },
        { raw: "file:///%2fserver/share/report.pdf" },
        { raw: "file:///\\server\\share\\report.pdf" },
        { raw: "%5C%5Cserver%5Cshare%5Creport.pdf" },
        { raw: "file:///C%3A/work/report.pdf" },
        { raw: "file:///%43%3A/work/report.pdf" },
        { raw: "C%3A/work/report.pdf" },
      ],
      {
        pathApi: win32,
        workingDirectory: root,
        home,
        statFile: () => (checks++, 1),
      },
    );
    expect(items).toEqual([]);
    expect(checks).toBe(0);
  });
});

describe("P1-41 artifact resolution (posix) and bounds", () => {
  it("keeps case-distinct paths and bounds rows and filesystem checks", () => {
    const root = "/srv/proj";
    const files: Record<string, number> = { "/srv/proj/A.md": 1, "/srv/proj/a.md": 1 };
    const opts = { pathApi: posix, workingDirectory: root, home: "/home/dev", statFile: statFrom(files) };
    expect(resolveArtifacts([{ raw: "A.md" }, { raw: "a.md" }, { raw: "./a.md" }], opts).map((i) => i.name)).toEqual([
      "A.md",
      "a.md",
    ]);
    const many = Array.from({ length: 50 }, (_, i) => ({ raw: `f${i}.md` }));
    for (let i = 0; i < 50; i++) files[`/srv/proj/f${i}.md`] = 1;
    expect(resolveArtifacts(many, { ...opts, limit: 10 })).toHaveLength(10);
    let checks = 0;
    const missing = Array.from({ length: 50 }, (_, i) => ({ raw: `gone${i}.png` }));
    resolveArtifacts(missing, { ...opts, statLimit: 7, statFile: () => (checks++, null) });
    expect(checks).toBe(7);
  });

  it("spends the filesystem-check budget across percent-decoded variants of one candidate", () => {
    let checks = 0;
    const rows = resolveArtifacts([{ raw: "%61.md" }], {
      pathApi: posix,
      workingDirectory: "/srv/proj",
      home: null,
      statLimit: 1,
      statFile: () => (checks++, null),
    });
    expect(rows).toEqual([]);
    expect(checks).toBe(1);
  });
});

describe("P1-41 artifact exclusion of user attachments", () => {
  it("drops exact resolved excludePaths matches on posix and win32", () => {
    const files: Record<string, number> = {
      "/srv/proj/out/report.md": 1,
      "/data/attachments/att-1/input.pdf": 3,
    };
    const statFile = statFrom(files);
    const rows = resolveArtifacts(
      [{ raw: "out/report.md" }, { raw: "/data/attachments/att-1/input.pdf" }],
      {
        pathApi: posix,
        workingDirectory: "/srv/proj",
        home: null,
        statFile,
        excludePaths: ["/data/attachments/att-1/input.pdf"],
      },
    );
    expect(rows.map((r) => r.name)).toEqual(["report.md"]);
  });

  it("matches exclusions case-insensitively under the win32 path api", () => {
    const rows = resolveArtifacts(
      [{ raw: "C:\\data\\attachments\\att-1\\Input.pdf" }],
      {
        pathApi: win32,
        workingDirectory: "C:\\work",
        home: null,
        statFile: () => 1,
        excludePaths: ["c:\\DATA\\attachments\\att-1\\input.pdf"],
      },
    );
    expect(rows).toEqual([]);
  });

  it("still surfaces a same-named workspace file that is not the attachment", () => {
    const rows = resolveArtifacts(
      [{ raw: "out/input.pdf" }],
      {
        pathApi: posix,
        workingDirectory: "/srv/proj",
        home: null,
        statFile: () => 1,
        excludePaths: ["/data/attachments/att-1/input.pdf"],
      },
    );
    expect(rows.map((r) => r.displayPath)).toEqual(["out/input.pdf"]);
  });
});

describe("P1-41 ArtifactsService", () => {
  let dir: string | null = null;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it("hands out opaque ids resolvable only from the thread's latest listing", () => {
    dir = mkdtempSync(join(tmpdir(), "tivano-artifacts-"));
    mkdirSync(join(dir, "out"));
    writeFileSync(join(dir, "out", "report.md"), "# synthetic");
    const svc = new ArtifactsService({ home: null });
    const sources = {
      directory: dir,
      messages: [{ role: "assistant" as const, content: "Wrote `out/report.md` and `out/missing.png`.", turnId: "t1" }],
      turns: [{ turnId: "t1", touchedPaths: ["out/report.md"] }],
    };
    const [item, ...rest] = svc.list("th1", sources);
    expect(rest).toEqual([]);
    expect(item).toMatchObject({ name: "report.md", mentionPath: "out/report.md", kind: "document", turnIndex: 0 });
    expect(JSON.stringify(item)).not.toContain(dir);
    expect(svc.resolve("th1", item!.id)).toBe(join(dir, "out", "report.md"));
    expect(svc.resolve("th2", item!.id)).toBeNull();
    const [again] = svc.list("th1", sources);
    expect(svc.resolve("th1", item!.id)).toBeNull();
    rmSync(join(dir, "out", "report.md"));
    expect(svc.resolve("th1", again!.id)).toBeNull();
  });

  it("lists a shell-created workspace file named only by turn detected paths, never the user attachment", () => {
    dir = mkdtempSync(join(tmpdir(), "tivano-artifacts-"));
    mkdirSync(join(dir, "out"));
    writeFileSync(join(dir, "out", "shell-generated.md"), "# synthetic shell output");
    // The attachment library copy lives OUTSIDE the workspace; the assistant
    // quotes it because the prompt carried it. It is an input, not an output.
    const attachRoot = mkdtempSync(join(tmpdir(), "tivano-attach-"));
    mkdirSync(join(attachRoot, "att-1"));
    const attachPath = join(attachRoot, "att-1", "input.pdf");
    writeFileSync(attachPath, "synthetic attachment bytes");
    try {
      const svc = new ArtifactsService({ home: null });
      const list = svc.list("th1", {
        directory: dir,
        messages: [
          {
            role: "assistant" as const,
            content: `Read \`${attachPath}\` and wrote the summary.`,
            turnId: "t1",
          },
        ],
        turns: [{ turnId: "t1", touchedPaths: [], detectedPaths: ["out/shell-generated.md"] }],
        excludePaths: [attachPath],
      });
      expect(list.map((i) => i.mentionPath)).toEqual(["out/shell-generated.md"]);
      expect(svc.resolve("th1", list[0]!.id)).toBe(join(dir, "out", "shell-generated.md"));
      // Without the exclusion the quoted attachment copy would surface — the
      // regression this audit follow-up closes.
      const unfiltered = svc.list("th1", {
        directory: dir,
        messages: [
          {
            role: "assistant" as const,
            content: `Read \`${attachPath}\` and wrote the summary.`,
            turnId: "t1",
          },
        ],
        turns: [{ turnId: "t1", touchedPaths: [], detectedPaths: ["out/shell-generated.md"] }],
      });
      expect(unfiltered.map((i) => i.name)).toContain("input.pdf");
    } finally {
      rmSync(attachRoot, { recursive: true, force: true });
    }
  });

  it("validates the artifact channels", () => {
    const threadId = "00000000-0000-4000-8000-000000000001";
    expect(() => requestValidators["artifacts:list"]({ threadId })).not.toThrow();
    expect(() => requestValidators["artifacts:open"]({ threadId, id: "x" })).not.toThrow();
    expect(() => requestValidators["artifacts:open"]({ threadId, path: "C:\\x.md" })).toThrow();
    expect(() => requestValidators["artifacts:reveal"]({ threadId, id: "" })).toThrow();
  });
});

describe("P1-41 Toolbox panel view", () => {
  const items: ThreadArtifactItem[] = [
    { id: "a", name: "report.pdf", displayPath: "out\\report.pdf", mentionPath: "out/report.pdf", kind: "document", turnIndex: 0, size: 2048 },
    { id: "b", name: "clip.mp4", displayPath: "D:\\elsewhere\\clip.mp4", kind: "video" },
  ];
  const render = (
    state: ToolboxState,
    lang: "en" | "zh-Hans" = "en",
    filter: ThreadArtifactItem["kind"] | null = null,
    readOnly = false,
  ) =>
    renderToStaticMarkup(
      createElement(ToolboxOutputs, {
        t: (k: string, ...v: string[]) => translate(lang, k, v),
        state,
        filter,
        readOnly,
        revealLabel: translate(lang, "Reveal in File Explorer"),
        onFilter: () => {},
        onOpen: () => {},
        onReveal: () => {},
        onReference: () => {},
      }),
    );

  it("renders filters with counts, rows, and @ only for project files", () => {
    const html = render({ kind: "ready", items });
    expect(html).toContain("Documents <span class=\"toolbox-count\">1</span>");
    expect(html).toContain("All <span class=\"toolbox-count\">2</span>");
    expect(html).not.toContain("Webpages <span class=\"toolbox-count\">0</span>");
    expect(html).toContain("out\\report.pdf · Turn 1 · 2 KB");
    expect(html.match(/Reference in chat/g)).toHaveLength(2);
    expect(html.match(/Reveal in File Explorer/g)).toHaveLength(4);
    expect(html).not.toContain("Finder");
    expect(render({ kind: "ready", items }, "en", "image")).toContain("No outputs yet");
  });

  it("keeps open and reveal available in a read-only app while hiding composer mutation", () => {
    const html = render({ kind: "ready", items }, "en", null, true);
    expect(html).not.toContain("Reference in chat");
    expect(html).toContain("report.pdf");
    expect(html.match(/Reveal in File Explorer/g)).toHaveLength(4);
  });

  it("shows honest empty and error states in Simplified Chinese", () => {
    expect(render({ kind: "ready", items: [] }, "zh-Hans")).toContain("暂无产出物");
    const err = render({ kind: "error", message: "boom" }, "zh-Hans");
    expect(err).toContain("无法加载产出物");
    expect(err).toContain("boom");
    expect(render({ kind: "ready", items }, "zh-Hans")).toContain("第 1 轮");
  });

  it("appends an @ reference without disturbing the draft", () => {
    expect(appendMention("", "out/a.md")).toBe("@out/a.md ");
    expect(appendMention("look at", "out/a.md")).toBe("look at @out/a.md ");
    expect(appendMention("look at ", "out/a.md")).toBe("look at @out/a.md ");
  });
});
