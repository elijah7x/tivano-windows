// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-10-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Safe content rendering: the markdown subset can never emit scriptable
// markup, dangerous link schemes or unescaped HTML — React escapes all text
// and only http/https anchors are created.
//
// EVERY parse in this file runs inside node:vm with a hard execution
// timeout: a parser hang is a synchronous infinite loop that neither
// vitest's async test timeout nor jest-style fake timers can interrupt —
// it would freeze the whole worker before any later test ran.

import { describe, expect, it } from "vitest";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import * as React from "react";
import { explicitLocalMarkdownLinks, isSafeLink, renderMarkdown } from "../src/renderer/markdown";
import { buildSync } from "esbuild";
import { runInNewContext } from "node:vm";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// Bundle the parser once and give the VM the REAL react module — elements
// created inside the sandbox are genuine React elements outside it.
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const bundled = buildSync({
  entryPoints: [join(root, "src/renderer/markdown.ts")],
  bundle: true,
  format: "cjs",
  platform: "node",
  external: ["react"],
  write: false,
}).outputFiles[0]!.text;

const sandbox = {
  module: { exports: {} as Record<string, unknown> },
  exports: {},
  URL, // URL is a Node/Web global — absent from a bare vm realm by default
  require: (name: string) => {
    if (name === "react") return React;
    throw new Error(`unexpected require ${name}`);
  },
};
runInNewContext(bundled, sandbox, { timeout: 2000 });
const renderFn = sandbox.module.exports.renderMarkdown as (s: string) => ReactNode[];
expect(typeof renderFn).toBe("function");

/** Parse under a hard VM timeout — any stall aborts at 500ms, not forever. */
function md(source: string): ReactNode[] {
  return runInNewContext("renderMarkdown(input)", {
    renderMarkdown: renderFn,
    input: source,
  }, { timeout: 500 }) as ReactNode[];
}

interface Found {
  types: string[];
  hrefs: (string | null)[];
  classes: (string | undefined)[];
  text: string;
}

function findElement(node: ReactNode, type: string): ReactElement<Record<string, unknown>> | undefined {
  if (node == null || typeof node === "boolean") return undefined;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, type);
      if (found) return found;
    }
    return undefined;
  }
  if (!isValidElement(node)) return undefined;
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.type === type) return el;
  return findElement(el.props.children as ReactNode, type);
}

function walk(
  node: ReactNode,
  acc: Found = { types: [], hrefs: [], classes: [], text: "" },
): Found {
  if (node == null || typeof node === "boolean") return acc;
  if (typeof node === "string" || typeof node === "number") {
    acc.text += String(node);
    return acc;
  }
  if (Array.isArray(node)) {
    for (const n of node) walk(n, acc);
    return acc;
  }
  if (isValidElement(node)) {
    const el = node as ReactElement<Record<string, unknown>>;
    const t = typeof el.type === "string" ? el.type : "component";
    acc.types.push(t);
    if (t === "a") acc.hrefs.push((el.props.href as string) ?? null);
    if (el.props.className !== undefined) acc.classes.push(el.props.className as string);
    walk(el.props.children as ReactNode, acc);
  }
  return acc;
}

describe("safe markdown rendering", () => {
  it("renders the supported subset", () => {
    const found = walk(md("# Title\n\npara **bold** *em* `code`\n\n- a\n- b\n\n> quote\n\n```ts\nx=1\n```"));
    for (const t of ["h1", "p", "strong", "em", "code", "ul", "li", "blockquote", "pre"])
      expect(found.types).toContain(t);
    expect(found.text).toContain("Title");
    expect(found.text).toContain("x=1");
  });

  it("never emits script/iframe/object elements from hostile input", () => {
    const hostile = [
      "<script>alert(1)</script>",
      "<img src=x onerror=alert(1)>",
      "<iframe src='https://evil'></iframe>",
      "**<svg onload=alert(1)>**",
      "`onclick=alert(1)`",
    ];
    for (const h of hostile) {
      const found = walk(md(h));
      expect(found.types).not.toContain("script");
      expect(found.types).not.toContain("iframe");
      expect(found.types).not.toContain("object");
      expect(found.types).not.toContain("img");
      // Raw markup arrives as inert text only (React escapes it).
      if (h.includes("<")) expect(found.text).toContain("<");
    }
  });

  it("renders web and local-file links as anchors, nothing else", () => {
    const cases: Array<[string, boolean]> = [
      ["[ok](https://example.com/x?y=1)", true],
      ["[ok](http://example.com)", true],
      ["[js](javascript:alert(1))", false],
      // P2-31: local-file targets anchor so the click can reach the
      // main-side resolver (frozen MarkdownLinkTarget).
      ["[file](file:///etc/passwd)", true],
      ["[data](data:text/html,hi)", false],
      ["[rel](/etc/passwd)", true],
      ["[unc](\\\\host\\share)", true],
      ["[win](C:\\Windows\\system32)", true],
      ["[rel](out/report.pdf)", true],
      ["[line](Foo.ts:12)", true],
      ["[ftp](ftp://host/x)", false],
    ];
    for (const [source, anchored] of cases) {
      const found = walk(md(source));
      if (anchored) {
        expect(found.hrefs.length, source).toBe(1);
      } else {
        expect(found.hrefs.length, source).toBe(0);
      }
    }
  });

  it("drops credential-bearing URLs", () => {
    expect(isSafeLink("https://user:pw@example.com")).toBe(false);
    expect(isSafeLink("https://example.com")).toBe(true);
  });

  it("ends bare web links at full-width CJK punctuation and preserves the following words", () => {
    const found = walk(md("看 https://example.com/spec。下一句https://example.com/next"));
    expect(found.hrefs).toEqual(["https://example.com/spec", "https://example.com/next"]);
    expect(found.text).toContain("。下一句");
    expect(found.text).toBe("看 https://example.com/spec。下一句https://example.com/next");
  });
});

describe("fenced code blocks", () => {
  it("accepts non-word info strings and long languages", () => {
    const cpp = walk(md("```c++\nint x = 0;\n```"));
    expect(cpp.types).toContain("pre");
    expect(cpp.text).toContain("int x = 0;");
    expect(cpp.classes).toContain("md-lang-c++");

    const csharp = walk(md("```c#\nvar x = 1;\n```"));
    expect(csharp.types).toContain("pre");
    expect(csharp.classes).toContain("md-lang-c#");

    const long = walk(
      md("```averyverylonglanguagenamethatstillexceedsthelimit\nx\n```"),
    );
    expect(long.types).toContain("pre");
    expect(long.text).toContain("x");
    // Over-length language is sanitized away, never part of a class name.
    expect(long.classes.some((c) => c?.startsWith("md-lang-"))).toBe(false);
  });

  it("requires a closing fence at least as long as the opener", () => {
    const found = walk(md("````\n``` inside\nmore\n````"));
    expect(found.types).toContain("pre");
    expect(found.text).toContain("``` inside");
    expect(found.text).toContain("more");
    // The inner ``` did NOT terminate the four-backtick block.
    expect(found.types.filter((t) => t === "pre")).toHaveLength(1);
  });

  it("treats an unclosed (still streaming) fence as a block", () => {
    const found = walk(md("```ts\npartial code\nstill typing"));
    expect(found.types).toContain("pre");
    expect(found.text).toContain("partial code");
    expect(found.text).toContain("still typing");
  });

  it("renders a backtick-bearing opener as inert paragraph text", () => {
    const found = walk(md("```a`b\nnext"));
    expect(found.types).not.toContain("pre");
    // `` ```a`b `` parses as text + inline-code + text — it terminates and
    // never becomes a fence, exactly like CommonMark.
    expect(found.text).toContain("``ab");
    expect(found.text).toContain("next");
  });

  it("keeps fence contents inert text (React escapes everything)", () => {
    const found = walk(md("```html\n<script>alert(1)</script>\n```"));
    expect(found.types).not.toContain("script");
    expect(found.text).toContain("<script>");
  });
});

describe("line separators and termination", () => {
  it("splits on bare CR and renders heading + paragraph", () => {
    const found = walk(md("# a\rb"));
    expect(found.types).toContain("h1");
    expect(found.text).toContain("a");
    expect(found.text).toContain("b");
  });

  it("splits on Unicode line/paragraph separators", () => {
    for (const sep of ["\u2028", "\u2029"]) {
      const found = walk(md(`# a${sep}b`));
      expect(found.types).toContain("h1");
      expect(found.text).toContain("a");
      expect(found.text).toContain("b");
    }
  });

  it("mixed separators in one document terminate", () => {
    const found = walk(md("# one\rtwo\nthree\u2028four\u2029five\r\nsix"));
    expect(found.types).toContain("h1");
    for (const word of ["one", "two", "three", "four", "five", "six"])
      expect(found.text).toContain(word);
  });

  // A hanging parser is a sync infinite loop — the VM timeout above is the
  // only thing that can interrupt it, so even these "just parse" cases go
  // through md(), never through renderMarkdown directly.
  const cases = [
    "```c++\nx\n```",
    "```c#\nx\n```",
    "```averyverylonglanguagenamethatstillexceedsthelimit\nx",
    "```ts\nunclosed stream",
    "```a`b",
    "````\n```\n````",
    "```",
    "```\n",
    "x\n```\ny",
    "```\x00\xff\n\u{1f4a9}\n```",
    "``` \t\n x",
    "# a\rb",
    "# a\u2028b",
    "# a\u2029b",
    "#\r# x",
    "```c++\r```",
    "- a\r- b",
    "> q\r> r",
    "# nospace#\r\n\tx\u2028",
  ];

  it.each(cases)("always terminates: %#", (input) => {
    const out = md(input);
    expect(out).toBeDefined();
  });
});

describe("extended blocks (F04)", () => {
  it("renders ordered lists with a non-1 start", () => {
    const found = walk(md("3. three\n4. four"));
    expect(found.types).toContain("ol");
    expect(found.text).toContain("three");
    expect(found.text).toContain("four");
  });

  it("nests deeper-indented items inside their parent", () => {
    const found = walk(md("- a\n  - a1\n  - a2\n- b"));
    const uls = found.types.filter((t) => t === "ul");
    expect(uls.length).toBe(2);
    for (const w of ["a", "a1", "a2", "b"]) expect(found.text).toContain(w);
  });

  it("renders task items as disabled checkboxes", () => {
    const found = walk(md("- [ ] todo\n- [x] done"));
    const boxes = found.classes.filter((c) => c === "md-taskbox");
    expect(boxes.length).toBe(2);
    expect(found.text).toContain("todo");
    expect(found.text).toContain("done");
  });

  it("renders a table with alignment classes", () => {
    const found = walk(md("| l | c | r |\n|:--|:-:|--:|\n| a | b | d |"));
    for (const t of ["table", "thead", "tbody", "tr", "th", "td"])
      expect(found.types).toContain(t);
    expect(found.classes).toContain("md-al-center");
    expect(found.classes).toContain("md-al-right");
    expect(found.text).toContain("a");
  });

  // P2-46: tables sit inside a scroll wrap — cells wrap to chat width and
  // only a genuinely too-wide table scrolls (frozen preview .32).
  it("wraps tables in a horizontal scroll container", () => {
    const found = walk(md("| a | b |\n|---|---|\n| x | y |"));
    expect(found.classes).toContain("md-table-wrap");
  });

  it("keeps escaped and inline-code pipes inside table cells and renders <br> as a line break", () => {
    const found = walk(md("| l | c | r |\n|:--|:-:|--:|\n| a \\| b | `x | y` | first <br> second <BR /> `keep <br>` |"));
    expect(found.text).toContain("a | b");
    expect(found.text).toContain("x | y");
    expect(found.text).toContain("first\nsecond\nkeep <br>");
    expect(found.classes).toContain("md-al-left");
    expect(found.classes).toContain("md-al-center");
    expect(found.classes).toContain("md-al-right");
  });

  it("emits a measured fixed column plan for the table", () => {
    const found = walk(md("| 状态 | 耗时 |\n|---|---|\n| 成功 | 12 ms |"));
    expect(found.types).toContain("colgroup");
    expect(found.types).toContain("col");
  });

  it("translates the solver width into the physical HTML border-spacing box", () => {
    const table = findElement(md("| a | b |\n|---|---|\n| x | y |"), "table");
    expect(table).toBeDefined();
    const colgroup = findElement(table!.props.children as ReactNode, "colgroup");
    expect(colgroup).toBeDefined();
    const cols = (colgroup!.props.children as ReactElement<Record<string, unknown>>[]).map((col) =>
      Number.parseFloat((col.props.style as { width: string }).width),
    );
    const spacing = Number.parseFloat(
      ((table!.props.style as { borderSpacing: string }).borderSpacing).split(" ")[0]!,
    );
    const expected = cols.reduce((sum, width) => sum + width, 0) + (cols.length + 1) * spacing;
    expect(Number((table!.props as Record<string, unknown>)["data-md-planned-width"])).toBeCloseTo(expected, 5);
  });

  it("renders horizontal rules for all three markers", () => {
    for (const src of ["---", "***", "___", "- - -"]) {
      const found = walk(md(`a\n${src}\nb`));
      expect(found.types, src).toContain("hr");
    }
  });

  it("a plain - item is a list, not a rule", () => {
    const found = walk(md("- item"));
    expect(found.types).toContain("ul");
    expect(found.types).not.toContain("hr");
  });

  it("renders strikethrough as del", () => {
    const found = walk(md("a ~~gone~~ b"));
    expect(found.types).toContain("del");
    expect(found.text).toContain("gone");
  });

  it("renders http/https images only — unsafe sources degrade to alt text", () => {
    const good = walk(md("![cat](https://example.com/c.png)"));
    expect(good.types).toContain("img");
    for (const bad of [
      "![x](file:///etc/passwd)",
      "![x](data:text/html,hi)",
      "![x](javascript:alert(1))",
      "![x](/local/path.png)",
    ]) {
      const found = walk(md(bad));
      expect(found.types, bad).not.toContain("img");
      expect(found.text, bad).toContain("x");
    }
  });

  it("never emits scriptable elements from tables or images", () => {
    const found = walk(md("| <script>alert(1)</script> |\n|--|\n| ![x](javascript:alert(1)) |"));
    expect(found.types).not.toContain("script");
    expect(found.types).not.toContain("img");
    expect(found.text).toContain("<script>");
  });

  it("bounds: a 300-item list stays linear and still renders", () => {
    const src = Array.from({ length: 300 }, (_, i) => `- item ${i}`).join("\n");
    const found = walk(md(src));
    expect(found.text).toContain("item 0");
    expect(found.text).toContain("item 299");
  });
});

it("marker-kind change at the base level starts a new list", () => {
  const found = walk(md("1. one\n- two"));
  expect(found.types).toContain("ol");
  expect(found.types).toContain("ul");
});

it("code fences emit a preblock head with lang label and copy button", () => {
  const found = walk(md("```ts\nx=1\n```"));
  expect(found.classes).toContain("md-preblock");
  expect(found.classes).toContain("md-pre-head");
  expect(found.classes).toContain("md-copy");
  expect(found.types).toContain("pre");
});

it("a hydra fence degrades to a code block without the injected renderer", () => {
  const found = walk(md("```hydra\n[{\"task\":\"x\",\"prompt\":\"y\"}]\n```"));
  expect(found.classes).toContain("md-preblock");
  expect(found.classes).not.toContain("md-delegation");
});

it("a hydra fence becomes the delegation card when the renderer is injected", () => {
  const out = runInNewContext(
    "renderMarkdown(input, { renderDelegation: (body, sent) => React.createElement('div', { className: 'fake-card', 'data-sent': sent }, body) })",
    {
      renderMarkdown: renderFn,
      input: "```hydra-sent\n[{\"task\":\"x\",\"prompt\":\"y\"}]\n```",
      React,
    },
    { timeout: 500 },
  ) as ReactNode[];
  const found = walk(out);
  expect(found.classes).toContain("md-delegation");
  expect(found.classes).toContain("fake-card");
  expect(found.classes).not.toContain("md-preblock");
});

// P1-29 (frozen MarkdownParser.parse(_:extending:)): a streamed reply must
// keep rendering the whole text every flush while reparsing only its
// unstable tail — whole reparse per chunk was the measured long-reply lag.
type StreamFn = (
  source: string,
  labels: undefined,
  prev: import("../src/renderer/markdown").StreamingParse | null,
  veil: null,
) => {
  nodes: ReactNode[];
  state: import("../src/renderer/markdown").StreamingParse;
};
const streamFn = sandbox.module.exports.renderMarkdownStreaming as StreamFn;
expect(typeof streamFn).toBe("function");

it("streams a long reply with identical output and a reused stable prefix", () => {
  const parts: string[] = [];
  for (let i = 0; i < 60; i++) {
    parts.push(
      `## S${i}\n\npara ${i} **b** *e* \`c\` [l](https://e.com/${i}) ` + "x".repeat(50),
    );
    if (i % 5 === 0) parts.push("```ts\nline one\nline two\n```");
    if (i % 3 === 0) parts.push("- a\n- b\n- c");
    if (i % 11 === 0) parts.push("> quoted\n> rows");
  }
  const full = parts.join("\n\n");
  const wholeStream = (s: string) =>
    walk((renderFn as (x: string, l?: undefined, st?: boolean, v?: null) => ReactNode[])(s, undefined, true, null));
  let state: import("../src/renderer/markdown").StreamingParse | null = null;
  let prevNodes: ReactNode[] = [];
  let stablePrefixLen = 0;
  const chunk = Math.ceil(full.length / 220);
  for (let end = chunk; end < full.length + chunk; end += chunk) {
    const src = full.slice(0, Math.min(end, full.length));
    const r = streamFn(src, undefined, state, null);
    state = r.state;
    // Every chunk renders the same tree a whole streaming parse would —
    // no lost text, no reordering, mended tail identical.
    expect(walk(r.nodes)).toEqual(wholeStream(src));
    // The previously-stable prefix comes back as the same element
    // objects — never reparsed, which is what keeps each flush cheap.
    for (let s = 0; s < stablePrefixLen; s++) {
      expect(r.nodes[s]).toBe(prevNodes[s]);
    }
    stablePrefixLen = state.stableNodes.length;
    prevNodes = r.nodes;
  }
  expect(stablePrefixLen).toBeGreaterThan(0);
  // The tail of the last chunk is visible in the rendered tree — the
  // final paragraph's words render (markers stripped to elements).
  const found = walk(prevNodes);
  expect(found.text).toContain("para 59");
  expect(found.text.endsWith("x".repeat(50))).toBe(true);
});

it("reparses fully when the text is replaced instead of appended", () => {
  const first = "alpha paragraph\n\n```\ncode\n```";
  const second = "omega paragraph\n\n```\ncode\n```";
  let state: import("../src/renderer/markdown").StreamingParse | null = null;
  let r = streamFn(first, undefined, state, null);
  state = r.state;
  expect(state.stableNodes.length).toBeGreaterThan(0);
  r = streamFn(second, undefined, state, null);
  // A rewritten text cannot reuse nodes — the new words must render.
  expect(walk(r.nodes).text).toContain("omega");
  expect(walk(r.nodes).text).not.toContain("alpha");
});

it("keeps an open code fence streaming until a later chunk closes it", () => {
  let state: import("../src/renderer/markdown").StreamingParse | null = null;
  let r = streamFn("intro\n\n```ts\nconst a = 1;", undefined, state, null);
  state = r.state;
  expect(walk(r.nodes).classes).toContain("md-preblock");
  r = streamFn("intro\n\n```ts\nconst a = 1;\nconst b = 2;\n```\n\ntail", undefined, state, null);
  const found = walk(r.nodes);
  expect(found.text).toContain("const b = 2;");
  expect(found.text).toContain("tail");
});

describe("P2-70 list continuation alignment and structure", () => {
  function findAll(
    node: ReactNode,
    pred: (el: ReactElement<Record<string, unknown>>) => boolean,
    out: ReactElement<Record<string, unknown>>[] = [],
  ): ReactElement<Record<string, unknown>>[] {
    if (node == null || typeof node === "boolean" || typeof node === "string" || typeof node === "number") {
      return out;
    }
    if (Array.isArray(node)) {
      for (const n of node) findAll(n, pred, out);
      return out;
    }
    if (isValidElement(node)) {
      const el = node as ReactElement<Record<string, unknown>>;
      if (pred(el)) out.push(el);
      findAll(el.props.children as ReactNode, pred, out);
    }
    return out;
  }

  it("keeps indented and lazy continuation lines inside the same list item", () => {
    const nodes = md("1. First item\n   indented continuation\n2. Second item\nlazy continuation");
    const ols = findAll(nodes, (el) => el.type === "ol");
    const lis = findAll(nodes, (el) => el.type === "li");
    const ps = findAll(nodes, (el) => el.type === "p");
    expect(ols).toHaveLength(1);
    expect(lis).toHaveLength(2);
    expect(ps).toHaveLength(0);
    expect(walk(lis[0]!).text).toBe("First item\nindented continuation");
    expect(walk(lis[1]!).text).toBe("Second item\nlazy continuation");
  });

  it("keeps blank-line paragraphs and indented fenced code inside the list item", () => {
    const src = [
      "- Step one",
      "",
      "  Continuation paragraph",
      "",
      "  ```ts",
      "  const inside = 1;",
      "  ```",
      "- Step two",
    ].join("\n");
    const nodes = md(src);
    const uls = findAll(nodes, (el) => el.type === "ul");
    const lis = findAll(nodes, (el) => el.type === "li");
    expect(uls).toHaveLength(1);
    expect(lis).toHaveLength(2);
    const first = walk(lis[0]!);
    expect(first.types).toContain("p");
    expect(first.types).toContain("pre");
    expect(first.text).toContain("Continuation paragraph");
    expect(first.text).toContain("const inside = 1;");
  });

  it("wraps task item body and continuation lines inside .md-li-body", () => {
    const src = [
      "- [ ] Task one",
      "      task continuation",
      "  - [x] Nested task",
      "        nested continuation",
    ].join("\n");
    const nodes = md(src);
    const tasks = findAll(nodes, (el) => el.type === "li" && el.props.className === "md-task");
    const bodies = findAll(nodes, (el) => el.props.className === "md-li-body");
    expect(tasks).toHaveLength(2);
    expect(bodies).toHaveLength(2);
    expect(walk(bodies[0]!).text).toContain("Task one\ntask continuation");
    expect(walk(bodies[1]!).text).toBe("Nested task\nnested continuation");
  });

  it("scales ordered list marker width via data-digits for long markers", () => {
    const single = findAll(md("1. a\n2. b"), (el) => el.type === "ol")[0]!;
    expect(single.props["data-digits"]).toBeUndefined();

    const ten = findAll(
      md(Array.from({ length: 10 }, (_, idx) => `${idx + 1}. item`).join("\n")),
      (el) => el.type === "ol",
    )[0]!;
    expect(ten.props["data-digits"]).toBe(2);
    expect((ten.props.style as Record<string, unknown>)["--md-ol-digits"]).toBe(2);

    const hundred = findAll(md("100. hundred\n101. next"), (el) => el.type === "ol")[0]!;
    expect(hundred.props.start).toBe(100);
    expect(hundred.props["data-digits"]).toBe(3);
  });

  it("ends a list cleanly on a thematic break like - - -", () => {
    const nodes = md("- item\n- - -\nafter");
    const found = walk(nodes);
    expect(found.types).toContain("ul");
    expect(found.types).toContain("hr");
    expect(found.types).toContain("p");
    expect(found.text).not.toContain("- -");
  });

  it("terminates cleanly on deep nesting past MAX_LIST_DEPTH and 300 ordered items", () => {
    const deep = Array.from({ length: 10 }, (_, d) => `${"  ".repeat(d)}- d${d}`).join("\n");
    const deepFound = walk(md(deep));
    for (let d = 0; d < 10; d++) expect(deepFound.text).toContain(`d${d}`);

    const longOrdered = Array.from({ length: 250 }, (_, idx) => `${idx + 1}. row ${idx + 1}`).join("\n");
    const longNodes = md(longOrdered);
    const ols = findAll(longNodes, (el) => el.type === "ol");
    expect(ols.length).toBe(2);
    expect(ols[1]!.props.start).toBe(201);
  });

  it("tracks per-item contentOffset for wider ordered markers and closes unindented child fences", () => {
    const wider = [
      ...Array.from({ length: 9 }, (_, idx) => `${idx + 1}. row ${idx + 1}`),
      "10. Tenth",
      "    ```ts",
      "    const ten = 10;",
      "    ```",
      "    > quoted under ten",
    ].join("\n");
    const widerNodes = md(wider);
    const lis = findAll(widerNodes, (el) => el.type === "li");
    expect(lis).toHaveLength(10);
    const tenth = lis[9]!;
    const code = findAll(tenth, (el) => el.type === "code")[0]!;
    expect(walk(code).text).toBe("const ten = 10;");
    expect(findAll(tenth, (el) => el.type === "blockquote")).toHaveLength(1);

    const unindentedClose = [
      "- Item",
      "  ```ts",
      "  const x = 1;",
      "",
      "  const y = 2;",
      "```",
      "after",
    ].join("\n");
    const closedNodes = md(unindentedClose);
    const uls = findAll(closedNodes, (el) => el.type === "ul");
    const outerPs = closedNodes.filter(
      (el) => isValidElement(el) && el.type === "p",
    );
    expect(uls).toHaveLength(1);
    expect(findAll(uls[0]!, (el) => el.type === "code")).toHaveLength(1);
    expect(outerPs).toHaveLength(1);
    expect(walk(outerPs[0]!).text).toBe("after");
  });
});


describe("P1-61 existing-file reply links", () => {
  it("extracts explicit local markdown path candidates", () => {
    expect(explicitLocalMarkdownLinks("See [the report](out/report.pdf) and [docs](https://example.com).")).toEqual(["out/report.pdf"]);
  });

  it("renders a local path as text until main confirms the target exists", () => {
    const missing = renderMarkdown("[report](out/report.pdf)", { localLinkExists: () => false });
    expect(walk(missing).types).not.toContain("a");
    expect(walk(missing).text).toContain("report");
    const existing = renderMarkdown("[report](out/report.pdf)", { localLinkExists: () => true, localLinkVersion: "yes" });
    const found = walk(existing);
    expect(found.types).toContain("a");
    expect(found.hrefs).toContain("out/report.pdf");
  });
});
