// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-10-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Safe markdown subset renderer: produces React elements directly (never
// innerHTML), so every byte of source text is escaped by React itself.
// Anchors render for http/https URLs and for local-path candidates —
// relative names, ~, drives, file:// and slash-less pseudo-schemes like
// Foo.ts:12 (main's resolver decides whether one names a real file).
// Dangerous schemes, data: blobs and non-http scheme:// URLs degrade to
// plain text.
// Bare-link punctuation splitting ports v3.5.1 MarkdownLinkTarget.swift.
// Table parsing/rendering portions port Tivano macOS v3.4.0
// Tivano/UI/Markdown/MarkdownParser.swift, MarkdownTableLayout.swift and
// the TableBlock wiring in Tivano/UI/Markdown/MarkdownView.swift.

import { createElement, type ReactNode } from "react";
import {
  bindMarkdownTableLayout,
  normalizeTableCell,
  normalizedTableAlignments,
  rememberedTableContainerWidth,
  resolveTablePlan,
  tableCells as swiftTableCells,
  tableDelimiterAlignments,
} from "./markdownTable";

function isSafeLink(url: string): boolean {
  const trimmed = url.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) return false;
  // Reject control chars and any scheme that is not http/https.
  if (!/^https?:\/\//i.test(trimmed)) return false;
  // No credentials, no backslash tricks, no whitespace in host.
  try {
    const u = new URL(trimmed);
    if (u.username || u.password) return false;
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

// P2-31 (frozen MarkdownLinkTarget): a chat link may also name a LOCAL
// file — `out/report.pdf`, `Foo.ts:12`, `~/x`, `C:\x`, `file:///x`. The
// anchor renders so the click can reach main's resolver; dangerous
// schemes and real `scheme://` URLs (http handled by isSafeLink above)
// still degrade to text. A pseudo-scheme like `Foo.ts:12` has no `//`,
// so it passes through like frozen's host==nil case.
let activeMarkdownLabels: MarkdownLabels | undefined;

function isLocalLink(url: string): boolean {
  const trimmed = url.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) return false;
  // ASCII control chars can smuggle a second meaning past the scheme
  // checks — never local.
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return false;
  if (/^file:\/\//i.test(trimmed)) return true;
  // An explicit non-file scheme URL is never a local path — and neither
  // is a slash-less http/https form (`https:user@h`, `http:\h`), which
  // the WHATWG parser still reads as web with host/userinfo semantics.
  if (/^https?:/i.test(trimmed)) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return false;
  if (/^(javascript|data|vbscript|about|blob|chrome|view-source):/i.test(trimmed))
    return false;
  return true;
}

type Token =
  | { kind: "text"; text: string }
  | { kind: "strong"; text: string }
  | { kind: "em"; text: string }
  | { kind: "del"; text: string }
  | { kind: "code"; text: string }
  | { kind: "link"; text: string; url: string; bareLocal?: boolean }
  | { kind: "img"; alt: string; url: string };

// v3.5.1 MarkdownLinkTarget.endingBareLinksAtPunctuation: CJK prose does
// not put a space after full-width punctuation, so the autolinker must hand
// that punctuation and the following words back to plain text.
const URL_ENDING_PUNCTUATION = /[，。；：！？、（）【】《》〈〉「」『』〔〕“”‘’…]/u;
const BARE_WEB_URL = /https?:\/\/[^\s<>"']+/iu;
// v3.5.1 bare local file-path candidates: explicit relative/project/home/drive
// paths with an extension (plus optional :line[:col]). Never turns into a link
// unless the live chat's main-process existence check confirms the file exists.
const BARE_LOCAL_PATH =
  /(?:[A-Za-z]:\\|~\/|\.\.?\/|(?:[A-Za-z0-9_.-]+\/)+)[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,12}(?::\d+(?::\d+)?)?/g;
const INLINE_CODE_LOCAL_PATH =
  /^(?:[A-Za-z]:\\|~\/|\.\.?\/|(?:[A-Za-z0-9_.-]+\/)+)?[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,12}(?::\d+(?::\d+)?)?$/;

function bareLocalTokens(text: string): Token[] {
  const out: Token[] = [];
  BARE_LOCAL_PATH.lastIndex = 0;
  let pos = 0;
  let match: RegExpExecArray | null;
  while ((match = BARE_LOCAL_PATH.exec(text)) !== null) {
    const start = match.index;
    const prev = start > 0 ? text[start - 1]! : "";
    if (/[A-Za-z0-9_@/-]/.test(prev)) continue;
    const raw = match[0];
    if (start > pos) out.push({ kind: "text", text: text.slice(pos, start) });
    out.push({ kind: "link", text: raw, url: raw, bareLocal: true });
    pos = start + raw.length;
  }
  if (pos < text.length) out.push({ kind: "text", text: text.slice(pos) });
  return out;
}

function bareWebTokens(text: string): Token[] {
  const out: Token[] = [];
  let pos = 0;
  while (pos < text.length) {
    const match = BARE_WEB_URL.exec(text.slice(pos));
    if (!match) break;
    const start = pos + match.index;
    if (start > pos) out.push(...bareLocalTokens(text.slice(pos, start)));
    const raw = match[0];
    const punctuationAt = raw.search(URL_ENDING_PUNCTUATION);
    const linkLength = punctuationAt >= 0 ? punctuationAt : raw.length;
    const label = raw.slice(0, linkLength);
    if (label) out.push({ kind: "link", text: label, url: label });
    pos = start + linkLength;
  }
  if (pos < text.length) out.push(...bareLocalTokens(text.slice(pos)));
  return out;
}

function appendPlainText(tokens: Token[], text: string): void {
  tokens.push(...bareWebTokens(text));
}

function inlineTokens(text: string): Token[] {
  const tokens: Token[] = [];
  // img | link | `code` | **strong** | *em* | ~~del~~
  const re =
    /!\[([^\]]{0,200})\]\(([^)\s]{1,2048})\)|\[([^\]]{0,500})\]\(([^)\s]{1,2048})\)|`([^`]+)`|\*\*([^*]+)\*\*|\*([^*]+)\*|~~([^~]+)~~/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) appendPlainText(tokens, text.slice(last, m.index));
    if (m[1] !== undefined && m[2] !== undefined) {
      tokens.push({ kind: "img", alt: m[1], url: m[2] });
    } else if (m[3] !== undefined && m[4] !== undefined) {
      tokens.push({ kind: "link", text: m[3], url: m[4] });
    } else if (m[5] !== undefined) {
      tokens.push({ kind: "code", text: m[5] });
    } else if (m[6] !== undefined) {
      tokens.push({ kind: "strong", text: m[6] });
    } else if (m[7] !== undefined) {
      tokens.push({ kind: "em", text: m[7] });
    } else if (m[8] !== undefined) {
      tokens.push({ kind: "del", text: m[8] });
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) appendPlainText(tokens, text.slice(last));
  return tokens;
}

/** Explicit and bare markdown links whose targets are local-path candidates. The owning chat resolves these asynchronously in main; only targets that exist render with link affordance in the live app. */
export function explicitLocalMarkdownLinks(text: string): string[] {
  const out = new Set<string>();
  for (const token of inlineTokens(text)) {
    if (token.kind === "link" && !isSafeLink(token.url) && isLocalLink(token.url)) {
      out.add(token.url);
    } else if (
      token.kind === "code" &&
      INLINE_CODE_LOCAL_PATH.test(token.text) &&
      !isSafeLink(token.text) &&
      isLocalLink(token.text)
    ) {
      out.add(token.text);
    }
  }
  return [...out];
}

/**
 * F03 (frozen StreamVeil): the freshly flushed tail of a still-streaming
 * block is wrapped in `.md-veil` spans that dissolve in once, paced by the
 * stream's own cadence (`ms`). `chars` counts trailing rendered characters;
 * a straddling text token splits, a straddling formatted token veils whole.
 * Cosmetic only — the source is untouched and settled text never animates.
 */
export interface StreamVeil {
  chars: number;
  ms: number;
}

function renderInline(
  text: string,
  keyBase: string,
  mend = false,
  veil?: StreamVeil | null,
): ReactNode[] {
  const tokens = inlineTokens(mend ? streamMend(text) : text);
  const cut =
    veil && veil.chars > 0
      ? Math.max(
          0,
          tokens.reduce((n, tok) => n + (tok.kind === "img" ? tok.alt.length : tok.text.length), 0) -
            veil.chars,
        )
      : -1;
  const veilStyle = { "--veil-d": `${veil?.ms ?? 240}ms` } as React.CSSProperties;
  let pos = 0;
  return tokens.map((t, i) => {
    const k = `${keyBase}-${i}`;
    const start = pos;
    pos += t.kind === "img" ? t.alt.length : t.text.length;
    const node = (() => {
      switch (t.kind) {
      case "text":
        return t.text;
      case "strong":
        return createElement("strong", { key: k }, t.text);
      case "em":
        return createElement("em", { key: k }, t.text);
      case "del":
        return createElement("del", { key: k }, t.text);
      case "code":
        if (
          INLINE_CODE_LOCAL_PATH.test(t.text) &&
          !isSafeLink(t.text) &&
          isLocalLink(t.text) &&
          activeMarkdownLabels?.localLinkExists?.(t.text) === true
        ) {
          return createElement(
            "a",
            { key: k, href: t.text, rel: "noreferrer", "data-md-link": "1", className: "md-code-link" },
            createElement("code", null, t.text),
          );
        }
        return createElement("code", { key: k }, t.text);
      case "link":
        if (!isSafeLink(t.url) && !isLocalLink(t.url))
          return createElement("span", { key: k }, t.text);
        if (!isSafeLink(t.url)) {
          const exists = activeMarkdownLabels?.localLinkExists?.(t.url);
          if (t.bareLocal) {
            if (exists !== true) return t.text;
          } else if (activeMarkdownLabels?.localLinkExists && exists !== true) {
            return createElement("span", { key: k }, t.text);
          }
        }
        return createElement(
          "a",
          { key: k, href: t.url, rel: "noreferrer", "data-md-link": "1" },
          t.text,
        );
      case "img":
        // Same gate as links: only http/https ever becomes a fetch; file,
        // data and script schemes degrade to the alt text.
        if (!isSafeLink(t.url)) return createElement("span", { key: k }, t.alt);
        return createElement("img", {
          key: k,
          src: t.url,
          alt: t.alt,
          loading: "lazy",
          className: "md-img",
        });
      }
    })();
    if (cut < 0 || pos <= cut) return node;
    if (start >= cut || t.kind !== "text")
      return createElement("span", { key: k, className: "md-veil", style: veilStyle }, node);
    return [
      t.text.slice(0, cut - start),
      createElement(
        "span",
        { key: k, className: "md-veil", style: veilStyle },
        t.text.slice(cut - start),
      ),
    ];
  });
}

// Every line separator JS recognizes: \r\n, lone \r (classic Mac), \n and
// the Unicode line/paragraph separators. Splitting on all of them means no
// scanned "line" can ever contain a character `.` refuses to match, so a
// recognizer's test and its consumer regex can never disagree about
// whether a match reaches end-of-line.
const LINE_SPLIT = /\r\n|\r|\n|\u2028|\u2029/;

/**
 * F04 — port of frozen StreamMend.swift (display-only): closes the inline
 * markup a still-streaming paragraph has opened but not yet closed, so `**bold`
 * renders bold instead of leaking literal asterisks mid-flush. Once the reply
 * finishes the original text is parsed as written, so a marker that truly never
 * closes settles honestly. Paired on a stack, innermost first; half-written
 * closers complete; `2*3`, `snake_case`, escaped markers and whitespace-only
 * spans stay literal. Synthetic closers insert before trailing whitespace.
 */
function isWsChar(c: string): boolean {
  return /\s/.test(c);
}

function charWidthAt(s: string, pos: number): number {
  const c = s.charCodeAt(pos);
  if (c >= 0xd800 && c <= 0xdbff && pos + 1 < s.length) {
    const next = s.charCodeAt(pos + 1);
    if (next >= 0xdc00 && next <= 0xdfff) return 2;
  }
  return 1;
}

function charBefore(s: string, pos: number): string | undefined {
  if (pos <= 0) return undefined;
  const c = s.charCodeAt(pos - 1);
  if (c >= 0xdc00 && c <= 0xdfff && pos >= 2) {
    const hi = s.charCodeAt(pos - 2);
    if (hi >= 0xd800 && hi <= 0xdbff) return s.slice(pos - 2, pos);
  }
  return s[pos - 1];
}

function charAt(s: string, pos: number): string | undefined {
  if (pos >= s.length) return undefined;
  return s.slice(pos, pos + charWidthAt(s, pos));
}

export function streamMend(source: string): string {
  if (!/[*_~`]/.test(source)) return source;
  const isAlphaNum = (c: string) => /[\p{L}\p{N}]/u.test(c);
  const run = (at: number): number => {
    const ch = source[at];
    let n = 0;
    while (at + n < source.length && source[at + n] === ch) n++;
    return n;
  };
  // The display suffix belongs before whitespace, where emphasis can close.
  let end = source.length;
  while (end > 0 && isWsChar(source[end - 1]!)) end--;
  let partial: { marker: string; missing: number } | undefined;
  let partialTicks = 0;
  const stack: { marker: string; length: number; contentStart: number }[] = [];
  let code: { ticks: number; contentStart: number } | undefined;
  let index = 0;
  while (index < source.length) {
    const char = source[index]!;
    if (char === "\\" && !code) {
      index += 1;
      if (index < source.length) index += charWidthAt(source, index);
      continue;
    }
    if (char === "`") {
      const n = run(index);
      if (code) {
        if (code.ticks === n) code = undefined;
        else if (n < code.ticks && index + n === end) partialTicks = n;
      } else {
        code = { ticks: n, contentStart: index + n };
      }
      index += n;
      continue;
    }
    if (code || (char !== "*" && char !== "_" && char !== "~")) {
      index += charWidthAt(source, index);
      continue;
    }
    const full = run(index);
    let rest = full;
    const before = charBefore(source, index);
    const after = charAt(source, index + full);
    if (char === "~" && rest < 2 && stack[stack.length - 1]?.marker !== char) {
      index += full;
      continue;
    }
    if (before !== undefined && !isWsChar(before)) {
      let top = stack[stack.length - 1];
      while (rest > 0 && top && top.marker === char && rest >= top.length) {
        stack.pop();
        rest -= top.length;
        top = stack[stack.length - 1];
      }
    }
    // Only an unescaped terminal run can be a half-written closer. Account
    // for markers already consumed by an inner span (e.g. `***a**`).
    const top = stack[stack.length - 1];
    if (
      rest > 0 &&
      top &&
      top.marker === char &&
      rest < top.length &&
      index + full === end &&
      before !== undefined &&
      !isWsChar(before)
    ) {
      partial = { marker: char, missing: top.length - rest };
      stack.pop();
      rest = 0;
    }
    const opens =
      (after !== undefined && !isWsChar(after)) && !(before !== undefined && isAlphaNum(before));
    if (rest > 0 && opens) {
      while (rest > 0) {
        if (char === "~" && rest < 2) break;
        const length = char === "~" ? 2 : Math.min(rest, 2);
        stack.push({ marker: char, length, contentStart: index + full });
        rest -= length;
      }
    }
    index += full;
  }

  // Closers go before any trailing whitespace: a closer after a space closes nothing.
  const hasContent = (start: number) => {
    for (let i = start; i < end; i++) {
      if (!isWsChar(source[i]!)) return true;
    }
    return false;
  };
  let closers = "";
  if (code) {
    if (!hasContent(code.contentStart)) return source;
    closers += "`".repeat(code.ticks - partialTicks);
  }
  if (partial) closers += partial.marker.repeat(partial.missing);
  for (let i = stack.length - 1; i >= 0; i--) {
    const open = stack[i]!;
    if (hasContent(open.contentStart)) closers += open.marker.repeat(open.length);
  }
  if (!closers) return source;
  if (!code) {
    let slashStart = end;
    while (slashStart > 0 && source[slashStart - 1] === "\\") slashStart--;
    // A dangling escape must not swallow the first synthetic closer.
    if ((end - slashStart) % 2 === 1) closers = "\\" + closers;
  }
  return source.slice(0, end) + closers + source.slice(end);
}

// Block-start recognizers. Each consumer below uses the exact same regex
// it is recognised by, and the paragraph gatherer only stops at a line one
// of these accepts — so any line no consumer takes (e.g. `` ```a`b ``,
// whose info string contains a backtick) is eaten as paragraph text.
const FENCE_OPEN = /^\s{0,3}(`{3,})([^`]*)$/;
const HEADING = /^(#{1,6})\s+(.*)$/;
const QUOTE = /^>\s?/;
/** indent | marker | gap | content — `-` `*` `+` or `1.`/`1)` ordered markers. */
const LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])(\s+)(.*)$/;
/** Thematic break: 3+ of the SAME -, * or _ char, spaces allowed. */
const HR = /^\s{0,3}([*_\-])(?:\s*\1){2,}\s*$/;
const LANG_SAFE = /^[A-Za-z0-9_+.#-]{1,40}$/;

const MAX_LIST_ITEMS = 200;
const MAX_LIST_DEPTH = 6;
const MAX_TABLE_ROWS = 200;
const MAX_TABLE_COLS = 20;
const MAX_CELL = 2000;

function isTableStart(lines: string[], i: number): boolean {
  return (
    i + 1 < lines.length &&
    lines[i]!.trim().includes("|") &&
    tableDelimiterAlignments(lines[i + 1]!) !== null
  );
}

function isBlockStart(lines: string[], i: number, listDepth = 0): boolean {
  const line = lines[i]!;
  return (
    FENCE_OPEN.test(line) ||
    HEADING.test(line) ||
    QUOTE.test(line) ||
    HR.test(line) ||
    (listDepth < MAX_LIST_DEPTH && LIST_ITEM.test(line)) ||
    isTableStart(lines, i)
  );
}

/** Split a table row into trimmed cells with the Swift row edge cases. */
function tableCells(line: string): string[] {
  return swiftTableCells(line).map((c) => c.slice(0, MAX_CELL));
}

function tableCssAlignment(alignment: "leading" | "center" | "trailing"): "left" | "center" | "right" {
  return alignment === "trailing" ? "right" : alignment === "center" ? "center" : "left";
}

interface ListMarker {
  indent: number;
  ordered: boolean;
  num: number | null;
  contentOffset: number;
  text: string;
}

function lineIndentation(line: string): number {
  let cols = 0;
  for (let k = 0; k < line.length; k++) {
    const ch = line.charCodeAt(k);
    if (ch === 32) cols += 1;
    else if (ch === 9) cols += 4;
    else break;
  }
  return cols;
}

function dropIndent(line: string, maxCols: number): string {
  let cols = 0;
  let idx = 0;
  while (idx < line.length && cols < maxCols) {
    const ch = line.charCodeAt(idx);
    if (ch === 32) {
      cols += 1;
      idx += 1;
    } else if (ch === 9) {
      const next = cols + 4;
      if (next > maxCols) {
        return " ".repeat(next - maxCols) + line.slice(idx + 1);
      }
      cols = next;
      idx += 1;
    } else {
      break;
    }
  }
  return line.slice(idx);
}

function parseListMarker(line: string): ListMarker | null {
  if (HR.test(line)) return null;
  const m = line.match(LIST_ITEM);
  if (!m) return null;
  const indent = lineIndentation(m[1]!);
  const marker = m[2]!;
  const ordered = /^\d/.test(marker);
  const num = ordered ? parseInt(marker, 10) : null;
  const sepCols = lineIndentation(m[3]!);
  const text = m[4]!;
  const gapCols = text.length > 0 && sepCols <= 4 ? sepCols : 1;
  return {
    indent,
    ordered,
    num,
    contentOffset: indent + marker.length + gapCols,
    text,
  };
}

interface ListItem {
  ordered: boolean;
  num: number | null;
  /** Task-list state — frozen renders checkboxes. */
  task: "open" | "done" | null;
  text: string;
  /** Indented child lines (nested lists, code fences, continuation paragraphs). */
  childLines: string[];
}

/**
 * Gather one contiguous run of list items, keeping continuation lines,
 * nested lists, indented paragraphs, and fenced code blocks inside each
 * item's container (aligned with frozen `MarkdownParser.parseList`).
 */
function parseList(
  lines: string[],
  start: number,
  listDepth = 0,
): { items: ListItem[]; next: number } {
  const first = parseListMarker(lines[start]!);
  if (!first) return { items: [], next: start + 1 };
  const items: ListItem[] = [];
  let hasItem = false;
  let itemNum: number | null = first.num;
  let itemContentOffset = first.contentOffset;
  let currentText: string[] = [];
  let childLines: string[] = [];
  let childFence: { len: number } | null = null;

  const isChildFenceClose = (l: string): boolean =>
    childFence !== null && new RegExp(`^\\s*\`{${childFence.len},}\\s*$`).test(l);

  const flushItem = (): void => {
    if (!hasItem) return;
    let text = currentText.join("\n").trim();
    let task: ListItem["task"] = null;
    const tm = text.match(/^\[([ xX])\][ \t]+([\s\S]*)$/);
    if (tm) {
      task = tm[1]!.toLowerCase() === "x" ? "done" : "open";
      text = tm[2]!;
    } else {
      const emptyTask = text.match(/^\[([ xX])\]$/);
      if (emptyTask) {
        task = emptyTask[1]!.toLowerCase() === "x" ? "done" : "open";
        text = "";
      }
    }
    items.push({
      ordered: first.ordered,
      num: itemNum,
      task,
      text,
      childLines,
    });
    currentText = [];
    childLines = [];
    childFence = null;
    hasItem = false;
  };

  let i = start;
  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (trimmed === "") {
      let next = i + 1;
      while (next < lines.length && lines[next]!.trim() === "") next++;
      if (next >= lines.length) break;
      const nextLine = lines[next]!;
      if (
        childFence !== null &&
        (lineIndentation(nextLine) > first.indent || isChildFenceClose(nextLine))
      ) {
        for (let b = i; b < next; b++) childLines.push("");
        i = next;
        continue;
      }
      if (lineIndentation(nextLine) > first.indent) {
        childLines.push("");
        i = next;
        continue;
      }
      const nextMarker = parseListMarker(nextLine);
      if (
        nextMarker &&
        nextMarker.indent <= first.indent &&
        nextMarker.ordered === first.ordered
      ) {
        if (items.length + (hasItem ? 1 : 0) >= MAX_LIST_ITEMS) break;
        i = next;
        continue;
      }
      break;
    }

    const marker = parseListMarker(line);
    if (marker && marker.indent <= first.indent) {
      // Marker-kind change at the base level ends this list (CommonMark).
      if (marker.ordered !== first.ordered) break;
      if (items.length + (hasItem ? 1 : 0) >= MAX_LIST_ITEMS) break;
      flushItem();
      hasItem = true;
      itemNum = marker.num;
      itemContentOffset = marker.contentOffset;
      currentText = [marker.text];
      i++;
      continue;
    }

    if (isChildFenceClose(line)) {
      childLines.push(dropIndent(line, itemContentOffset));
      childFence = null;
      i++;
      continue;
    }

    const indent = lineIndentation(line);
    if (indent > first.indent) {
      const dropped = dropIndent(line, itemContentOffset);
      if (childFence !== null) {
        childLines.push(dropped);
        i++;
        continue;
      }
      const fence = dropped.match(FENCE_OPEN);
      const startsChild =
        childLines.length > 0 ||
        marker !== null ||
        fence !== null ||
        QUOTE.test(dropped) ||
        HEADING.test(dropped) ||
        HR.test(dropped) ||
        (i + 1 < lines.length &&
          lineIndentation(lines[i + 1]!) > first.indent &&
          dropped.includes("|") &&
          tableDelimiterAlignments(dropIndent(lines[i + 1]!, itemContentOffset)) !== null);
      if (startsChild) {
        childLines.push(dropped);
        if (fence) childFence = { len: fence[1]!.length };
      } else {
        currentText.push(trimmed);
      }
      i++;
      continue;
    }

    // Lazy continuation line: keeps wrapped text inside the item's own
    // paragraph rather than falling back under the bullet or number.
    if (childLines.length === 0 && !isBlockStart(lines, i, listDepth)) {
      currentText.push(trimmed);
      i++;
      continue;
    }

    break;
  }

  flushItem();
  return { items, next: i };
}

function renderList(
  items: ListItem[],
  keyBase: string,
  labels: MarkdownLabels | undefined,
  mend = false,
  veil?: StreamVeil | null,
  listDepth = 0,
  memoryScope = "",
): ReactNode {
  if (!items.length) return null;
  const ordered = items[0]!.ordered;
  const start =
    ordered && items[0]!.num !== null && items[0]!.num !== 1
      ? items[0]!.num
      : undefined;
  const startNum = ordered ? (items[0]!.num ?? 1) : 1;
  const maxNum = ordered ? Math.max(startNum, startNum + items.length - 1) : 1;
  const hasNonTask = ordered && items.some((it) => it.task === null);
  const digits = hasNonTask ? String(maxNum).length : 1;
  const last = items.length - 1;
  const children = items.map((it, j) => {
    const isLast = j === last;
    const childNodes =
      it.childLines.length > 0
        ? renderBlocks(
            it.childLines,
            0,
            0,
            labels,
            mend && isLast,
            isLast ? (veil ?? null) : null,
            listDepth + 1,
            memoryScope,
          ).nodes
        : [];
    const inlineNodes = it.text
      ? renderInline(
          it.text,
          `${keyBase}-${j}`,
          mend,
          isLast && !childNodes.length ? veil : null,
        )
      : null;
    if (it.task) {
      return createElement(
        "li",
        { key: `${keyBase}-${j}`, className: "md-task" },
        createElement("input", {
          type: "checkbox",
          checked: it.task === "done",
          disabled: true,
          readOnly: true,
          className: "md-taskbox",
          "aria-hidden": true,
        }),
        createElement("div", { className: "md-li-body" }, inlineNodes, ...childNodes),
      );
    }
    return createElement(
      "li",
      { key: `${keyBase}-${j}` },
      inlineNodes,
      ...childNodes,
    );
  });
  const listProps: Record<string, unknown> = {
    key: keyBase,
    className: "md-list",
  };
  if (start !== undefined) listProps.start = start;
  if (digits > 1) {
    listProps["data-digits"] = digits;
    listProps.style = { "--md-ol-digits": digits } as React.CSSProperties;
  }
  return createElement(ordered ? "ol" : "ul", listProps, children);
}

/** Render a markdown subset into React elements. */
export interface MarkdownLabels {
  /** Localized labels for the code-block copy button. */
  copy?: string;
  copied?: string;
  /**
   * F22: a fenced ```hydra(-sent|-leaving) delegation block renders as
   * the summoning card it stands for, never the JSON. The component
   * lives outside this pure pass so the parser stays dependency-free.
   */
  renderDelegation?: (body: string, sent: boolean) => ReactNode;
  /** P1-48: a fenced ```chimera-roles analysis proposal renders as the
   *  review/apply card it stands for, never the raw JSON. */
  renderRoleProposal?: (body: string, streaming: boolean) => ReactNode;
  localLinkExists?: (url: string) => boolean | undefined;
  localLinkVersion?: string;
}

/**
 * @param streaming F04: true while the reply is still arriving — the last
 * block's inline text passes through `streamMend` so unclosed markup shows
 * styled instead of literal markers. Display-only; the source is untouched.
 */
const MD_CACHE_MAX = 128;
let plainMdCache = new Map<string, ReactNode[]>();
let delegationMdCaches = new WeakMap<
  (body: string, sent: boolean) => ReactNode,
  Map<string, ReactNode[]>
>();

function mdCacheFor(
  delegation: ((body: string, sent: boolean) => ReactNode) | undefined,
): Map<string, ReactNode[]> {
  if (!delegation) return plainMdCache;
  let m = delegationMdCaches.get(delegation);
  if (!m) {
    m = new Map<string, ReactNode[]>();
    delegationMdCaches.set(delegation, m);
  }
  return m;
}

/** P2-63: drop settled markdown caches under memory pressure. */
export function clearMarkdownCache(): void {
  plainMdCache = new Map();
  delegationMdCaches = new WeakMap();
}

/** P2-69: drop a single settled cache entry before healing a blank reply. */
export function invalidateMarkdownCache(
  source: string,
  labels?: MarkdownLabels,
): void {
  const cache = mdCacheFor(labels?.renderDelegation);
  const key = `${labels?.copy ?? ""}\0${labels?.copied ?? ""}\0${labels?.localLinkVersion ?? ""}\0${source}`;
  cache.delete(key);
}

/** P2-63: prewarm settled replies for neighbor chats ahead of archive/switch. */
export function prewarmMarkdown(
  sources: readonly string[],
  labels?: MarkdownLabels,
): void {
  for (const s of sources) {
    if (s && s.length <= 200_000) renderMarkdown(s, labels);
  }
}

export function renderMarkdown(
  source: string,
  labels?: MarkdownLabels,
  streaming = false,
  veil?: StreamVeil | null,
  memoryScope = "",
): ReactNode[] {
  const v = streaming ? (veil ?? null) : null;
  if (!streaming) {
    const cache = mdCacheFor(labels?.renderDelegation);
    const key = `${labels?.copy ?? ""}\0${labels?.copied ?? ""}\0${labels?.localLinkVersion ?? ""}\0${source}`;
    const hit = cache.get(key);
    if (hit) {
      // LRU bump
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    const nodes = renderBlocks(source.split(LINE_SPLIT), 0, 0, labels, false, null, 0, memoryScope).nodes;
    if (cache.size >= MD_CACHE_MAX) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, nodes);
    return nodes;
  }

  const lines = source.split(LINE_SPLIT);
  return renderBlocks(lines, 0, 0, labels, streaming, v, 0, memoryScope).nodes;
}

/**
 * The block pass behind renderMarkdown. `lines[start..]` is walked
 * top-down; `keyBase` seeds element keys so a resumed parse keeps the key
 * each block would have had from the beginning. Returns the rendered nodes
 * and, for each, the line index where its block began — the data a
 * streaming caller needs to decide what may be reused (frozen
 * `blockLines`).
 */
function renderBlocks(
  lines: string[],
  start: number,
  keyBase: number,
  labels: MarkdownLabels | undefined,
  streaming: boolean,
  v: StreamVeil | null,
  listDepth = 0,
  memoryScope = "",
): { nodes: ReactNode[]; starts: number[] } {
  const previousInlineLabels = activeMarkdownLabels;
  activeMarkdownLabels = labels;
  const out: ReactNode[] = [];
  const starts: number[] = [];
  let i = start;
  let block = keyBase;
  while (i < lines.length) {
    const before = i;
    const line = lines[i]!;
    const key = `b${block++}`;
    const push = (node: ReactNode): void => {
      starts.push(before);
      out.push(node);
    };

    // Fenced code block. The info string is everything after the opening
    // backtick run that is not itself a backtick; its first token becomes
    // the language class only after charset+length sanitization. A closing
    // fence needs at least as many backticks as the opener (CommonMark). An
    // unclosed fence — e.g. a still-streaming reply — just swallows the
    // rest of the input.
    const fence = line.match(FENCE_OPEN);
    if (fence) {
      const closeRe = new RegExp(`^\\s*\`{${fence[1]!.length},}\\s*$`);
      const info = fence[2]!.trim();
      const lang = info.split(/\s+/)[0] ?? "";
      const langSafe = LANG_SAFE.test(lang) ? lang : "";
      const buf: string[] = [];
      i++;
      while (i < lines.length && !closeRe.test(lines[i]!)) buf.push(lines[i++]!);
      const closed = i < lines.length;
      if (closed) i++; // consume the closing fence, if any
      // F22: the delegation block is a summoning card, not a code block
      // (frozen HydraDelegationBlock). Plain ```hydra = streaming; the
      // -sent/-leaving info states mean the heads already went out.
      if (
        labels?.renderDelegation &&
        (langSafe === "hydra" || langSafe === "hydra-sent" || langSafe === "hydra-leaving")
      ) {
        push(
          createElement(
            "div",
            { key, className: "md-delegation" },
            labels.renderDelegation(buf.join("\n"), langSafe !== "hydra"),
          ),
        );
        continue;
      }
      if (labels?.renderRoleProposal && langSafe === "chimera-roles") {
        push(
          createElement(
            "div",
            { key, className: "md-chimera-proposal" },
            labels.renderRoleProposal(buf.join("\n"), streaming),
          ),
        );
        continue;
      }
      // Frozen parity: a copy affordance on the block header. The actual
      // clipboard write is delegated to a document click handler (app.tsx)
      // so this renderer stays pure.
      push(
        createElement(
          "div",
          { key, className: "md-preblock" },
          createElement(
            "div",
            { className: "md-pre-head" },
            createElement("span", { className: "md-pre-lang" }, langSafe || "text"),
            createElement(
              "button",
              {
                type: "button",
                className: "md-copy",
                "data-md-copy": "1",
                "data-label-copy": labels?.copy ?? "Copy",
                "data-label-copied": labels?.copied ?? "Copied",
                "aria-label": labels?.copy ?? "Copy",
                title: labels?.copy ?? "Copy",
              },
              createElement(
                "svg",
                {
                  className: "md-copy-svg",
                  width: 14,
                  height: 14,
                  viewBox: "0 0 16 16",
                  "aria-hidden": true,
                  focusable: false,
                },
                createElement("path", {
                  d: "M5.5 2.5h6A1.5 1.5 0 0 1 13 4v7.5a1.5 1.5 0 0 1-1.5 1.5h-6A1.5 1.5 0 0 1 4 11.5V4a1.5 1.5 0 0 1 1.5-1.5Z",
                  fill: "none",
                  stroke: "currentColor",
                  strokeWidth: 1.25,
                }),
                createElement("path", {
                  d: "M3 5.5H2.5A1.5 1.5 0 0 0 1 7v6.5A1.5 1.5 0 0 0 2.5 15h6a1.5 1.5 0 0 0 1.5-1.5V13",
                  fill: "none",
                  stroke: "currentColor",
                  strokeWidth: 1.25,
                }),
              ),
              createElement("span", { className: "md-copy-check", "aria-hidden": true }, "✓"),
            ),
          ),
          createElement(
            "pre",
            { className: "md-pre" },
            createElement(
              "code",
              langSafe ? { className: `md-lang-${langSafe}` } : {},
              (() => {
                const code = buf.join("\n");
                if (!closed && v && v.chars > 0 && v.chars < code.length)
                  return [
                    code.slice(0, code.length - v.chars),
                    createElement(
                      "span",
                      { className: "md-veil", style: { "--veil-d": `${v.ms}ms` } as React.CSSProperties },
                      code.slice(code.length - v.chars),
                    ),
                  ];
                return code;
              })(),
            ),
          ),
        ),
      );
      continue;
    }

    // Heading — recognised and consumed by the same HEADING regex.
    const h = line.match(HEADING);
    if (h) {
      const level = h[1]!.length as 1 | 2 | 3 | 4 | 5 | 6;
      const lastHead = streaming && i === lines.length - 1;
      push(
        createElement(`h${level}`, { key }, renderInline(h[2]!, key, lastHead, lastHead ? v : null)),
      );
      i++;
      continue;
    }

    // Thematic break — before lists so `- - -`/`***`/`___` break, not list.
    if (HR.test(line)) {
      push(createElement("hr", { key, className: "md-rule" }));
      i++;
      continue;
    }

    // Blockquote
    if (QUOTE.test(line)) {
      const buf: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i]!)) buf.push(lines[i++]!.replace(/^>\s?/, ""));
      const mend = streaming && i === lines.length;
      push(
        createElement(
          "blockquote",
          { key },
          buf.map((b, j) =>
            createElement(
              "p",
              { key: `${key}-${j}` },
              renderInline(b, `${key}-${j}`, mend, mend && j === buf.length - 1 ? v : null),
            ),
          ),
        ),
      );
      continue;
    }

    // Ordered/unordered/task list — indent-nested, bounded.
    if (listDepth < MAX_LIST_DEPTH && LIST_ITEM.test(line)) {
      const { items, next } = parseList(lines, i, listDepth);
      const lastList = streaming && next === lines.length;
      push(renderList(items, key, labels, lastList, lastList ? v : null, listDepth, memoryScope));
      i = next;
      continue;
    }

    // Table — header row, delimiter row, then body rows. Widths are the
    // measured density plan from macOS MarkdownTableLayout.swift; the host ref
    // re-measures the real chat-column width after DOM mount without making
    // this markdown pass stateful or HTML-backed.
    if (isTableStart(lines, i)) {
      const header = tableCells(lines[i]!).slice(0, MAX_TABLE_COLS);
      const alignments = normalizedTableAlignments(
        tableDelimiterAlignments(lines[i + 1]!) ?? [],
        header.length,
      );
      i += 2;
      const rows: string[][] = [];
      while (
        i < lines.length &&
        lines[i]!.includes("|") &&
        lines[i]!.trim() !== "" &&
        rows.length < MAX_TABLE_ROWS
      ) {
        const cells = tableCells(lines[i]!).slice(0, header.length);
        while (cells.length < header.length) cells.push("");
        rows.push(cells);
        i++;
      }
      const mend = streaming && i === lines.length;
      const normalizedHeader = header.map(normalizeTableCell);
      const normalizedRows = rows.map((row) => row.map(normalizeTableCell));
      const pointSize = 15;
      const codePointSize = 13;
      const columnSpacing = Math.round(pointSize * 1.1);
      const rowSpacing = Math.round(pointSize * 0.6);
      const horizontalPadding = Math.round(pointSize * 0.95);
      const verticalPadding = Math.round(pointSize * 0.8);
      const availableWidth = rememberedTableContainerWidth();
      const innerAvailable = availableWidth > 0
        ? Math.max(1, availableWidth - horizontalPadding * 2 - columnSpacing * 2)
        : 0;
      const plan = resolveTablePlan({
        scopeKey: memoryScope,
        header: normalizedHeader,
        rows: normalizedRows,
        availableWidth: innerAvailable,
        pointSize,
        codePointSize,
        columnSpacing,
        streaming,
      });
      // HTML border-spacing also runs around the outside of the table. The
      // Swift plan counts only inter-column spacing, so the DOM box is two
      // horizontal gaps wider; use that physical width when sizing the card.
      const displayTableWidth = plan.tableWidth + columnSpacing * 2;
      const cardWidth = availableWidth > 0
        ? Math.min(availableWidth, displayTableWidth + horizontalPadding * 2)
        : undefined;
      const tableFrameRef = (el: HTMLDivElement | null): (() => void) | undefined => {
        if (!el) return undefined;
        return bindMarkdownTableLayout(el, {
          scopeKey: memoryScope,
          header: normalizedHeader,
          rows: normalizedRows,
          streaming,
        });
      };
      push(
        createElement(
          "div",
          { key, className: "md-table-frame", ref: tableFrameRef },
          createElement(
            "div",
            {
              className: "md-table-wrap",
              style: {
                ...(cardWidth === undefined ? {} : { maxWidth: `${cardWidth}px` }),
                padding: `${verticalPadding}px ${horizontalPadding}px`,
              },
            },
            createElement(
              "table",
              {
                className: "md-table",
                style: {
                  tableLayout: "fixed",
                  borderSpacing: `${columnSpacing}px ${rowSpacing}px`,
                  width: `${displayTableWidth}px`,
                },
                "data-md-planned-width": String(displayTableWidth),
                "data-md-overflows": plan.overflows ? "1" : "0",
              },
              createElement(
                "colgroup",
                {},
                plan.columnWidths.map((width, j) =>
                  createElement("col", { key: `${key}-cw${j}`, style: { width: `${width}px` } }),
                ),
              ),
              createElement(
                "thead",
                {},
                createElement(
                  "tr",
                  {},
                  normalizedHeader.map((c, j) =>
                    createElement(
                      "th",
                      {
                        key: `${key}-h${j}`,
                        className: `md-al-${tableCssAlignment(alignments[j] ?? "leading")}`,
                      },
                      renderInline(
                        c,
                        `${key}-h${j}`,
                        mend,
                        mend && normalizedRows.length === 0 && j === normalizedHeader.length - 1 ? v : null,
                      ),
                    ),
                  ),
                ),
              ),
              createElement(
                "tbody",
                {},
                normalizedRows.length > 0
                  ? createElement(
                      "tr",
                      { key: `${key}-divider`, className: "md-table-divider", "aria-hidden": true },
                      createElement("td", { colSpan: normalizedHeader.length }),
                    )
                  : null,
                normalizedRows.map((r, ri) =>
                  createElement(
                    "tr",
                    { key: `${key}-r${ri}` },
                    r.map((c, j) =>
                      createElement(
                        "td",
                        {
                          key: `${key}-r${ri}c${j}`,
                          className: `md-al-${tableCssAlignment(alignments[j] ?? "leading")}`,
                        },
                        renderInline(
                          c,
                          `${key}-r${ri}c${j}`,
                          mend,
                          mend && ri === normalizedRows.length - 1 && j === r.length - 1 ? v : null,
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      );
      continue;
    }

    // Blank line
    if (line.trim() === "") {
      i++;
      continue;
    }

    // Paragraph: gather until a blank line or a block-start line.
    const buf: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() !== "" &&
      !isBlockStart(lines, i, listDepth)
    ) {
      buf.push(lines[i++]!);
    }
    const lastPara = streaming && i === lines.length;
    push(
      createElement("p", { key }, renderInline(buf.join("\n"), key, lastPara, lastPara ? v : null)),
    );

    // Forward-progress invariant: if no branch consumed input, emit the
    // line as plain paragraph text. Unreachable while recognizers and
    // consumers stay paired, but a parser must never be able to stall.
    if (i === before) {
      push(createElement("p", { key: `b${block++}` }, renderInline(line, `b${block}`)));
      i++;
    }
  }
  activeMarkdownLabels = previousInlineLabels;
  return { nodes: out, starts };
}

/**
 * Frozen `MarkdownParser.Parse`: a streamed parse remembers how much of it
 * survives the reply growing underneath. The parser decides each line from
 * that line and the next, so a block that starts at least two lines above
 * the end is final — the nodes before it are `stableNodes`, and a longer
 * text parses again from `restart`, the boundary block's own start line.
 */
export interface StreamingParse {
  /** Nodes of the stable prefix — the same element objects every chunk. */
  stableNodes: ReactNode[];
  /** Line index where the unstable tail begins; always a block start. */
  restart: number;
  /** UTF-16 offset in `source` where the `restart` line begins. The
   *  coordinator needs it to size the unstable tail without re-scanning. */
  restartChar: number;
  /** Line count the last parse covered. */
  lines: number;
  /** The source the last parse covered — reuse requires a pure append. */
  source: string;
}

/**
 * Frozen `MarkdownParser.parse(_:extending:)`: while a reply only appends,
 * its stable leading blocks are reused — identical element references, so
 * React bails out of reconciling them — and just the tail re-renders. The
 * per-chunk cost tracks the arriving text, not the whole message; whole
 * reparse was the measured cause of long-reply lag (P1-29 replay).
 *
 * `prev` comes from the previous call for the same message; pass null the
 * first time. Non-append edits or a shrinking source fall back to a full
 * parse.
 */
export function renderMarkdownStreaming(
  source: string,
  labels: MarkdownLabels | undefined,
  prev: StreamingParse | null,
  veil: StreamVeil | null,
  memoryScope = "",
): { nodes: ReactNode[]; state: StreamingParse } {
  const lines = source.split(LINE_SPLIT);
  // Frozen requires text.startsWith(previous.text): a pure append keeps
  // every earlier line frozen, so the stable prefix is still correct. A
  // replaced or rewritten text — Codex may re-send whole items — parses
  // from scratch.
  const resume = prev !== null && source.startsWith(prev.source);
  const stable = resume ? prev.stableNodes : [];
  const start = resume ? prev.restart : 0;
  const { nodes, starts } = renderBlocks(lines, start, stable.length, labels, true, veil, 0, memoryScope);
  // The last block that begins at least two lines above the end marks
  // everything before it final (frozen `stable`); parsing resumes AT its
  // own start next time, so the boundary block itself renders again.
  let boundary = -1;
  for (let s = starts.length - 1; s >= 0; s--) {
    if (starts[s]! <= lines.length - 3) {
      boundary = s;
      break;
    }
  }
  // UTF-16 offset of the restart line, for the coordinator's tail-size
  // bound. LINE_SPLIT separators are 1-2 code units (\r\n counts two).
  const restartLine = boundary >= 0 ? starts[boundary]! : start;
  let restartChar = 0;
  if (restartLine > 0) {
    if (boundary < 0 && resume) {
      restartChar = prev!.restartChar;
    } else {
      for (let li = 0; li < restartLine; li++) {
        restartChar += lines[li]!.length;
        restartChar +=
          source.charCodeAt(restartChar) === 13 &&
          source.charCodeAt(restartChar + 1) === 10
            ? 2
            : 1;
      }
    }
  }
  const state: StreamingParse =
    boundary >= 0
      ? {
          stableNodes: [...stable, ...nodes.slice(0, boundary)],
          restart: starts[boundary]!,
          restartChar,
          lines: lines.length,
          source,
        }
      : { stableNodes: stable, restart: start, restartChar, lines: lines.length, source };
  return { nodes: [...stable, ...nodes], state };
}

/**
 * Frozen `StreamingParseCoordinator`: requests under this tail size parse
 * synchronously in the caller; a bigger unstable tail is deferred so the
 * render paints the last landed result while the new parse completes.
 * Upstream sizes the tail in UTF-8 bytes; UTF-16 code units is the same
 * order of bound and errs small for non-ASCII text.
 */
export const STREAM_SYNC_TAIL_CHARS = 4096;

interface StreamRequest {
  text: string;
  labels: MarkdownLabels | undefined;
  veil: StreamVeil | null;
}

/**
 * Per-message streaming-parse coordinator (frozen
 * `MarkdownView.StreamingParseCoordinator`). `parse` is called from render
 * like frozen's: an append whose unstable tail fits
 * `STREAM_SYNC_TAIL_CHARS` parses on the spot (~1 ms for typical flushes);
 * a larger tail schedules a deferred parse and keeps returning the last
 * landed nodes until it publishes. Non-appending text bumps the
 * generation and drops in-flight results, so a stale deferred parse can
 * never overwrite a newer request.
 *
 * The frozen coordinator defers onto `Task.detached`; this port defers
 * onto a scheduled task on the same thread — the observable contract
 * (stale paint while the big parse lands, newest request wins) is
 * identical, and the incremental parse stays bounded by the tail, not
 * the document. `schedule` is injectable for tests.
 */
export class StreamingMarkdownCoordinator {
  private requested: string | null = null;
  private result: {
    text: string;
    nodes: ReactNode[];
    state: StreamingParse;
  } | null = null;
  private pending: StreamRequest | null = null;
  private running = false;
  private disposed = false;
  private generation = 0;
  private readonly onLanded: () => void;
  private readonly schedule: (fn: () => void) => void;
  private readonly memoryScope: string;

  constructor(
    onLanded: () => void,
    schedule?: (fn: () => void) => void,
    memoryScope = "",
  ) {
    this.onLanded = onLanded;
    this.schedule = schedule ?? ((fn) => setTimeout(fn, 0));
    this.memoryScope = memoryScope;
  }

  /**
   * Request the nodes for `text`. Returns the latest landed nodes —
   * `null` until the first parse completes when the very first request
   * already exceeds the sync bound.
   */
  parse(
    text: string,
    labels: MarkdownLabels | undefined,
    veil: StreamVeil | null,
  ): ReactNode[] | null {
    if (this.disposed) return null;
    if (this.requested === text) return this.result?.nodes ?? null;
    if (this.requested !== null && !text.startsWith(this.requested)) {
      this.generation += 1;
      this.result = null;
    }
    this.requested = text;
    const tailChars = text.length - (this.result?.state.restartChar ?? 0);
    if (tailChars <= STREAM_SYNC_TAIL_CHARS) {
      this.pending = null;
      const r = renderMarkdownStreaming(
        text,
        labels,
        this.result?.state ?? null,
        veil,
        this.memoryScope,
      );
      this.result = { text, nodes: r.nodes, state: r.state };
    } else {
      this.pending = { text, labels, veil };
      this.startNext();
    }
    return this.result?.nodes ?? null;
  }

  /** Drop queued work; a scheduled parse in flight lands nowhere. */
  dispose(): void {
    this.disposed = true;
    this.pending = null;
  }

  private startNext(): void {
    if (this.running || this.pending === null || this.disposed) return;
    const req = this.pending;
    this.pending = null;
    if (req.text === this.result?.text) return;
    this.running = true;
    const generation = this.generation;
    const prev = this.result?.state ?? null;
    this.schedule(() => {
      const r = renderMarkdownStreaming(req.text, req.labels, prev, req.veil, this.memoryScope);
      this.running = false;
      // Frozen: append-only streams may outpace parsing — publish only if
      // this is still the newest generation, the current request extends
      // the parsed text, and nothing newer already landed.
      if (
        !this.disposed &&
        this.generation === generation &&
        this.requested !== null &&
        this.requested.startsWith(req.text) &&
        (this.result === null || req.text.length > this.result.text.length)
      ) {
        this.result = { text: req.text, nodes: r.nodes, state: r.state };
        this.onLanded();
      }
      this.startNext();
    });
  }
}

/** Test helpers: true when a URL would render as an anchor. */
export { isSafeLink, isLocalLink };
