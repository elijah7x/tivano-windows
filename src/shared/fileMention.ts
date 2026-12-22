// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-11-25.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Ported from Tivano for macOS v3.4.0:
// - Tivano/Core/Support/FileMentions.swift
// - Tivano/App/Views/Composer/ComposerView.swift (refreshSuggestions word scan)
// F05 / P1-26 @-mention suggestions — frozen ComposerView.refreshSuggestions
// word scan + FileIndex.search scoring with byte-level ASCII search,
// pre-built index caching, and a true pre-walk byte-presence filter.

const UTF8_ENCODER = new TextEncoder();

/** A chat reference embedded in composer text, translated from frozen
 *  FileMentions.ThreadMention. The token keeps the display title in the
 *  transcript while the id is what main resolves. */
export interface ThreadMentionToken {
  readonly threadId: string;
  readonly title: string;
  readonly start: number;
  readonly end: number;
}

const THREAD_URL_PREFIX_UTF16 = "](tivano://thread/";
const THREAD_UUID_LENGTH = 36;
const MIN_THREAD_TOKEN_LENGTH = 2 + 1 + THREAD_URL_PREFIX_UTF16.length + THREAD_UUID_LENGTH + 1;

function isHexDigit(unit: number): boolean {
  return (
    (unit >= 0x30 && unit <= 0x39) ||
    (unit >= 0x41 && unit <= 0x46) ||
    (unit >= 0x61 && unit <= 0x66)
  );
}

function validThreadUuidAt(text: string, start: number): boolean {
  for (let offset = 0; offset < THREAD_UUID_LENGTH; offset += 1) {
    const unit = text.charCodeAt(start + offset);
    if (offset === 8 || offset === 13 || offset === 18 || offset === 23) {
      if (unit !== 0x2d) return false;
    } else if (!isHexDigit(unit)) {
      return false;
    }
  }
  return true;
}

function isUnicodeWhitespaceCodePoint(cp: number): boolean {
  return (
    (cp >= 0x09 && cp <= 0x0d) ||
    cp === 0x20 ||
    cp === 0x85 ||
    cp === 0xa0 ||
    cp === 0x1680 ||
    (cp >= 0x2000 && cp <= 0x200a) ||
    cp === 0x2028 ||
    cp === 0x2029 ||
    cp === 0x202f ||
    cp === 0x205f ||
    cp === 0x3000
  );
}

function trimUnicodeWhitespace(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && isUnicodeWhitespaceCodePoint(text.charCodeAt(start))) start += 1;
  while (end > start && isUnicodeWhitespaceCodePoint(text.charCodeAt(end - 1))) end -= 1;
  return text.slice(start, end);
}

/** Frozen FileMentions.encodeThreadMention: whitespace is flattened and
 *  square brackets become parentheses so the markdown-link token cannot
 *  be broken by its own display title. */
export function encodeThreadMentionToken(threadId: string, rawTitle: string): string {
  const cleaned = rawTitle
    .replace(/\r\n/g, " ")
    .replace(/[\t\n\r\u000b\u000c\u0085\u2028\u2029]/g, " ")
    .replace(/\[/g, "(")
    .replace(/\]/g, ")");
  const trimmed = trimUnicodeWhitespace(cleaned);
  const title = trimmed || "Untitled";
  return `@[${title}](tivano://thread/${threadId.toLowerCase()})`;
}

/** Scan exact thread tokens with the frozen UTF-16 state machine: a '['
 *  cannot nest inside a title, a newline abandons the candidate, and malformed
 *  UUID/prefix bytes resume scanning instead of falling into a regex lane. */
export function threadMentionTokens(text: string): ThreadMentionToken[] {
  const count = text.length;
  if (count < MIN_THREAD_TOKEN_LENGTH) return [];
  const out: ThreadMentionToken[] = [];
  let i = 0;

  while (i + MIN_THREAD_TOKEN_LENGTH <= count) {
    if (text.charCodeAt(i) !== 0x40 || text.charCodeAt(i + 1) !== 0x5b) {
      i += 1;
      continue;
    }

    const titleStart = i + 2;
    let j = titleStart;
    let advanced = false;
    while (j < count) {
      const unit = text.charCodeAt(j);
      if (unit === 0x5b) {
        i = j > i + 1 && text.charCodeAt(j - 1) === 0x40 ? j - 1 : j;
        advanced = true;
        break;
      }
      if (unit === 0x0a || unit === 0x0d) {
        i = j + 1;
        advanced = true;
        break;
      }
      if (unit === 0x5d) {
        const uuidStart = j + THREAD_URL_PREFIX_UTF16.length;
        const closeParenIndex = uuidStart + THREAD_UUID_LENGTH;
        if (
          j > titleStart &&
          closeParenIndex < count &&
          text.charCodeAt(closeParenIndex) === 0x29 &&
          text.startsWith(THREAD_URL_PREFIX_UTF16, j) &&
          validThreadUuidAt(text, uuidStart)
        ) {
          const tokenEnd = closeParenIndex + 1;
          out.push({
            threadId: text.slice(uuidStart, uuidStart + THREAD_UUID_LENGTH).toLowerCase(),
            title: text.slice(titleStart, j),
            start: i,
            end: tokenEnd,
          });
          i = tokenEnd;
        } else {
          i = j + 1;
        }
        advanced = true;
        break;
      }
      j += 1;
    }
    if (!advanced) break;
  }
  return out;
}

/** Frozen FileMentions.extractThreadMentions: unique mentions in first-use
 *  order plus the model-readable rewrite `「title」(thread: shortid)`. */
export function extractThreadMentions(text: string): {
  rewrittenText: string;
  mentions: { threadId: string; title: string }[];
} {
  const found = threadMentionTokens(text);
  if (found.length === 0) return { rewrittenText: text, mentions: [] };
  const seen = new Set<string>();
  const mentions: { threadId: string; title: string }[] = [];
  for (const token of found) {
    if (seen.has(token.threadId)) continue;
    seen.add(token.threadId);
    mentions.push({ threadId: token.threadId, title: token.title });
  }
  let rewrittenText = text;
  for (const token of [...found].reverse()) {
    const replacement = `「${token.title}」(thread: ${token.threadId.slice(0, 8).toLowerCase()})`;
    rewrittenText = rewrittenText.slice(0, token.start) + replacement + rewrittenText.slice(token.end);
  }
  return { rewrittenText, mentions };
}

/** The whitespace-bounded word ending at `caret`, when it begins with
 *  "@". Frozen bounds the scan on space/LF/TAB and accepts "@" at any
 *  position (unlike "/", which must open the draft — see slashQueryAt). */
export function mentionQueryAt(
  text: string,
  caret: number,
): { start: number; query: string } | null {
  if (caret <= 0 || caret > text.length) return null;
  let start = caret;
  while (start > 0) {
    const c = text.charCodeAt(start - 1);
    if (c === 0x20 || c === 0x0a || c === 0x09) break;
    start -= 1;
  }
  const word = text.slice(start, caret);
  if (!word.startsWith("@")) return null;
  return { start, query: word.slice(1) };
}

export interface MentionEntry {
  readonly path: string;
  readonly lowercased: string;
  readonly name: string;
  readonly lengthPenalty: number;
  readonly isASCII: boolean;
  readonly bytes: Uint8Array | null;
  readonly nameOffset: number;
  readonly mask0: number;
  readonly mask1: number;
  readonly mask2: number;
  readonly mask3: number;
}

export interface MentionIndex {
  readonly paths: readonly string[];
  readonly entries: readonly MentionEntry[];
}

interface AsciiSignature {
  readonly isASCII: boolean;
  readonly mask0: number;
  readonly mask1: number;
  readonly mask2: number;
  readonly mask3: number;
}

function scanAsciiSignature(text: string): AsciiSignature {
  let mask0 = 0;
  let mask1 = 0;
  let mask2 = 0;
  let mask3 = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c >= 128) {
      return { isASCII: false, mask0: 0, mask1: 0, mask2: 0, mask3: 0 };
    }
    const bucket = c >> 5;
    const bit = 1 << (c & 31);
    if (bucket === 0) mask0 |= bit;
    else if (bucket === 1) mask1 |= bit;
    else if (bucket === 2) mask2 |= bit;
    else mask3 |= bit;
  }
  return { isASCII: true, mask0, mask1, mask2, mask3 };
}

function encodeAsciiBytes(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) {
    bytes[i] = text.charCodeAt(i);
  }
  return bytes;
}

function hasAllMaskBits(
  a0: number,
  a1: number,
  a2: number,
  a3: number,
  n0: number,
  n1: number,
  n2: number,
  n3: number,
): boolean {
  return (
    (a0 & n0) === n0 &&
    (a1 & n1) === n1 &&
    (a2 & n2) === n2 &&
    (a3 & n3) === n3
  );
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function bytesStartsWith(haystack: Uint8Array, needle: Uint8Array): boolean {
  if (haystack.length < needle.length) return false;
  for (let i = 0; i < needle.length; i += 1) {
    if (haystack[i] !== needle[i]) return false;
  }
  return true;
}

function bytesIncludes(haystack: Uint8Array, needle: Uint8Array): boolean {
  const nLen = needle.length;
  if (nLen === 0) return true;
  if (haystack.length < nLen) return false;
  const first = needle[0]!;
  const limit = haystack.length - nLen;
  let pos = haystack.indexOf(first, 0);
  while (pos !== -1 && pos <= limit) {
    let matched = true;
    for (let j = 1; j < nLen; j += 1) {
      if (haystack[pos + j] !== needle[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
    pos = haystack.indexOf(first, pos + 1);
  }
  return false;
}

function asciiStrIncludes(haystack: string, needle: string): boolean {
  const nLen = needle.length;
  if (nLen === 0) return true;
  if (haystack.length < nLen) return false;
  const first = needle.charCodeAt(0);
  const limit = haystack.length - nLen;
  for (let i = 0; i <= limit; i += 1) {
    if (haystack.charCodeAt(i) !== first) continue;
    let matched = true;
    for (let j = 1; j < nLen; j += 1) {
      if (haystack.charCodeAt(i + j) !== needle.charCodeAt(j)) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

/** Frozen String.containsBytes: contiguous byte search over UTF-8
 *  storage (fast ASCII charCode scan when both sides are pure ASCII). */
export function containsBytes(haystack: string, needle: string): boolean {
  if (needle.length === 0) return true;
  if (scanAsciiSignature(haystack).isASCII && scanAsciiSignature(needle).isASCII) {
    return asciiStrIncludes(haystack, needle);
  }
  return bytesIncludes(UTF8_ENCODER.encode(haystack), UTF8_ENCODER.encode(needle));
}

/** Frozen FileIndex.isSubsequence (ascii: true) — scans raw bytes with
 *  no UTF-16 grapheme/code-point iterator or per-character allocations. */
function isSubsequenceBytes(needle: Uint8Array, haystack: Uint8Array): boolean {
  const nLen = needle.length;
  if (nLen === 0) return true;
  if (haystack.length < nLen) return false;
  let ni = 0;
  let target = needle[0]!;
  for (let hi = 0; hi < haystack.length; hi += 1) {
    if (haystack[hi] === target) {
      ni += 1;
      if (ni >= nLen) return true;
      target = needle[ni]!;
    }
  }
  return false;
}

function isSubsequenceAsciiCodeUnits(needle: string, haystack: string): boolean {
  const nLen = needle.length;
  if (nLen === 0) return true;
  if (haystack.length < nLen) return false;
  let ni = 0;
  let target = needle.charCodeAt(0);
  for (let hi = 0; hi < haystack.length; hi += 1) {
    if (haystack.charCodeAt(hi) === target) {
      ni += 1;
      if (ni >= nLen) return true;
      target = needle.charCodeAt(ni);
    }
  }
  return false;
}

/** Frozen FileIndex.isSubsequence (ascii: false) — Unicode code-point
 *  fallback when either needle or haystack contains non-ASCII text. */
function isSubsequenceUnicode(needleChars: readonly string[], haystack: string): boolean {
  if (needleChars.length === 0) return true;
  let i = 0;
  for (const ch of haystack) {
    if (ch === needleChars[i]) {
      i += 1;
      if (i >= needleChars.length) return true;
    }
  }
  return i >= needleChars.length;
}

function insertBest(
  best: { path: string; score: number }[],
  path: string,
  scored: number,
  limit: number,
): void {
  if (best.length === limit && scored <= best[limit - 1]!.score) return;
  const index = best.findIndex((b) => b.score < scored);
  best.splice(index === -1 ? best.length : index, 0, { path, score: scored });
  if (best.length > limit) best.pop();
}

/** Pre-build lowercased strings, basenames, ASCII byte views, and
 *  128-bit byte-presence masks once per cached directory listing
 *  (matching frozen FileIndex.build). */
export function compileMentionIndex(paths: readonly string[]): MentionIndex {
  const entries: MentionEntry[] = paths.map((path) => {
    const lowercased = path.toLowerCase();
    const nameOffset = lowercased.lastIndexOf("/") + 1;
    const name = lowercased.slice(nameOffset);
    const sig = scanAsciiSignature(lowercased);
    return {
      path,
      lowercased,
      name,
      lengthPenalty: Math.min(path.length, 99),
      isASCII: sig.isASCII,
      bytes: sig.isASCII ? encodeAsciiBytes(lowercased) : null,
      nameOffset,
      mask0: sig.mask0,
      mask1: sig.mask1,
      mask2: sig.mask2,
      mask3: sig.mask3,
    };
  });
  return { paths, entries };
}

/** Score a pre-compiled MentionIndex. Candidates missing any ASCII byte
 *  of `needle` are rejected in O(1) via the pre-walk byte-presence
 *  bitmask before any substring or subsequence scan runs. */
export function scoreMentionIndex(
  index: MentionIndex,
  query: string,
  limit = 8,
): string[] {
  if (limit <= 0) return [];
  const needle = query.toLowerCase();
  if (needle === "") return index.paths.slice(0, limit);

  const needleSig = scanAsciiSignature(needle);
  const needleBytes = needleSig.isASCII ? encodeAsciiBytes(needle) : null;
  const needleChars = needleSig.isASCII ? null : Array.from(needle);
  const needleFirstChar = needleChars?.[0] ?? "";

  const best: { path: string; score: number }[] = [];
  for (const entry of index.entries) {
    if (entry.lowercased.length < needle.length) continue;

    let score: number;
    if (needleBytes !== null && entry.bytes !== null) {
      if (
        !hasAllMaskBits(
          entry.mask0,
          entry.mask1,
          entry.mask2,
          entry.mask3,
          needleSig.mask0,
          needleSig.mask1,
          needleSig.mask2,
          needleSig.mask3,
        )
      ) {
        continue;
      }
      const nameBytes = entry.bytes.subarray(entry.nameOffset);
      if (nameBytes.length === needleBytes.length && bytesEqual(nameBytes, needleBytes)) {
        score = 1000;
      } else if (bytesStartsWith(nameBytes, needleBytes)) {
        score = 800;
      } else if (bytesIncludes(nameBytes, needleBytes)) {
        score = 600;
      } else if (bytesIncludes(entry.bytes, needleBytes)) {
        score = 400;
      } else if (isSubsequenceBytes(needleBytes, entry.bytes)) {
        score = 100;
      } else {
        continue;
      }
    } else {
      if (needleFirstChar && !entry.lowercased.includes(needleFirstChar)) continue;
      if (entry.name === needle) score = 1000;
      else if (entry.name.startsWith(needle)) score = 800;
      else if (entry.name.includes(needle)) score = 600;
      else if (entry.lowercased.includes(needle)) score = 400;
      else if (isSubsequenceUnicode(needleChars ?? Array.from(needle), entry.lowercased)) {
        score = 100;
      } else {
        continue;
      }
    }

    insertBest(best, entry.path, score - entry.lengthPenalty, limit);
  }
  return best.map((b) => b.path);
}

/** Frozen FileIndex.search: name-exact 1000 / name-prefix 800 /
 *  name-contains 600 / path-contains 400 / subsequence 100, minus the
 *  path's length penalty; the best `limit` results, highest score first.
 *  `paths` are relative POSIX-style paths ("/" separators, matching git
 *  ls-files output). */
export function scoreMentionPaths(
  paths: readonly string[],
  query: string,
  limit = 8,
): string[] {
  if (limit <= 0) return [];
  const needle = query.toLowerCase();
  if (needle === "") return paths.slice(0, limit);

  const needleSig = scanAsciiSignature(needle);
  const needleChars = needleSig.isASCII ? null : Array.from(needle);
  const needleFirstChar = needleChars?.[0] ?? "";

  const best: { path: string; score: number }[] = [];
  for (const path of paths) {
    const lowercased = path.toLowerCase();
    if (lowercased.length < needle.length) continue;

    let score: number;
    const entrySig = needleSig.isASCII ? scanAsciiSignature(lowercased) : null;
    if (needleSig.isASCII && entrySig?.isASCII) {
      if (
        !hasAllMaskBits(
          entrySig.mask0,
          entrySig.mask1,
          entrySig.mask2,
          entrySig.mask3,
          needleSig.mask0,
          needleSig.mask1,
          needleSig.mask2,
          needleSig.mask3,
        )
      ) {
        continue;
      }
      const name = lowercased.slice(lowercased.lastIndexOf("/") + 1);
      if (name === needle) score = 1000;
      else if (name.startsWith(needle)) score = 800;
      else if (name.includes(needle)) score = 600;
      else if (lowercased.includes(needle)) score = 400;
      else if (isSubsequenceAsciiCodeUnits(needle, lowercased)) score = 100;
      else continue;
    } else {
      if (needleFirstChar && !lowercased.includes(needleFirstChar)) continue;
      const name = lowercased.slice(lowercased.lastIndexOf("/") + 1);
      if (name === needle) score = 1000;
      else if (name.startsWith(needle)) score = 800;
      else if (name.includes(needle)) score = 600;
      else if (lowercased.includes(needle)) score = 400;
      else if (isSubsequenceUnicode(needleChars ?? Array.from(needle), lowercased)) {
        score = 100;
      } else {
        continue;
      }
    }

    insertBest(best, path, score - Math.min(path.length, 99), limit);
  }
  return best.map((b) => b.path);
}

export interface FileMentionToken {
  readonly path: string;
  readonly start: number;
  readonly end: number;
}

export type FileMentionResolver = (path: string) => boolean | null | undefined;

const MAX_SPACES_IN_FILE_MENTION_PATH = 6;

function codePointWidth(text: string, index: number): number {
  return (text.codePointAt(index) ?? 0) > 0xffff ? 2 : 1;
}

function isWhitespaceAt(text: string, index: number): boolean {
  const cp = text.codePointAt(index);
  return cp !== undefined && isUnicodeWhitespaceCodePoint(cp);
}

function nextNonWhitespaceEnd(text: string, start: number): number {
  let cursor = start;
  while (cursor < text.length && !isWhitespaceAt(text, cursor)) {
    cursor += codePointWidth(text, cursor);
  }
  return cursor;
}

/**
 * Frozen FileMentions.tokens: `@` begins a candidate only at whitespace or
 * text start. The initial whitespace-free path can extend over at most six
 * single spaces, always preferring the longest candidate the resolver knows.
 * The resolver's non-null boolean is significant to callers (directory/file),
 * but either non-null value means the candidate exists.
 */
export function fileMentionTokens(text: string, resolve: FileMentionResolver): FileMentionToken[] {
  const tokens: FileMentionToken[] = [];
  let index = 0;
  let atBoundary = true;
  while (index < text.length) {
    const cp = text.codePointAt(index) ?? 0;
    if (cp === 0x40 && atBoundary) {
      const tokenStart = index;
      const pathStart = index + 1;
      let cursor = nextNonWhitespaceEnd(text, pathStart);
      if (cursor > pathStart) {
        let matchEnd: number | null = null;
        if (resolve(text.slice(pathStart, cursor)) != null) matchEnd = cursor;
        let probe = cursor;
        for (let spaces = 0; spaces < MAX_SPACES_IN_FILE_MENTION_PATH; spaces += 1) {
          if (text[probe] !== " ") break;
          const nextStart = probe + 1;
          if (nextStart >= text.length || isWhitespaceAt(text, nextStart)) break;
          const nextEnd = nextNonWhitespaceEnd(text, nextStart);
          const candidate = text.slice(pathStart, nextEnd);
          if (resolve(candidate) != null) matchEnd = nextEnd;
          probe = nextEnd;
        }
        if (matchEnd !== null) {
          tokens.push({ path: text.slice(pathStart, matchEnd), start: tokenStart, end: matchEnd });
          cursor = matchEnd;
        }
      }
      index = Math.max(cursor, tokenStart + 1);
      atBoundary = false;
      continue;
    }
    atBoundary = isWhitespaceAt(text, index);
    index += codePointWidth(text, index);
  }
  return tokens;
}

export type InlineContextToken =
  | { kind: "file"; path: string }
  | { kind: "thread"; threadId: string; title: string };

/** Frozen FileMentions.inlineTokens: thread links win overlapping ranges. */
export function inlineFileMentionTokens(
  text: string,
  resolve?: FileMentionResolver,
): { start: number; end: number; token: InlineContextToken }[] {
  const threadTokens = threadMentionTokens(text).map((entry) => ({
    start: entry.start,
    end: entry.end,
    token: { kind: "thread" as const, threadId: entry.threadId, title: entry.title },
  }));
  const used = threadTokens.map((entry) => ({ start: entry.start, end: entry.end }));
  const out: { start: number; end: number; token: InlineContextToken }[] = [...threadTokens];
  if (resolve) {
    for (const file of fileMentionTokens(text, resolve)) {
      const overlaps = used.some((range) => file.start < range.end && range.start < file.end);
      if (overlaps) continue;
      out.push({ start: file.start, end: file.end, token: { kind: "file", path: file.path } });
      used.push({ start: file.start, end: file.end });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/** Frozen FileMentions.removingToken: remove every bounded occurrence,
 *  consume one following literal space, then collapse repeated double spaces. */
export function removingFileMentionToken(rawToken: string, text: string): string {
  if (!rawToken || !text) return text;
  const parsedThread = threadMentionTokens(rawToken);
  const isThreadToken = parsedThread.length === 1 && parsedThread[0]!.start === 0 && parsedThread[0]!.end === rawToken.length;
  const needsWhitespaceBoundaries = !isThreadToken && rawToken.startsWith("@");

  let result = "";
  let copyStart = 0;
  let searchStart = 0;
  let removedAny = false;
  while (searchStart < text.length) {
    const found = text.indexOf(rawToken, searchStart);
    if (found < 0) break;
    const end = found + rawToken.length;
    if (needsWhitespaceBoundaries) {
      const leadingOk = found === 0 || isWhitespaceAt(text, found - 1);
      const trailingOk = end === text.length || isWhitespaceAt(text, end);
      if (!leadingOk || !trailingOk) {
        searchStart = found + 1;
        continue;
      }
    }

    result += text.slice(copyStart, found);
    let next = end;
    if (next < text.length && text[next] === " ") next += 1;
    copyStart = next;
    searchStart = next;
    removedAny = true;
  }

  if (!removedAny) return text;
  result += text.slice(copyStart);
  while (result.includes("  ")) result = result.split("  ").join(" ");
  return result;
}

/** Windows counterpart of `(path as NSString).lastPathComponent` for the
 *  POSIX-style relative mention paths used by git and FileIndex. A backslash
 *  is ordinary file-name text here, never a separator. */
export function fileMentionLastPathComponent(path: string): string {
  let trimmed = path;
  while (trimmed.endsWith("/")) trimmed = trimmed.slice(0, -1);
  if (!trimmed) return path;
  const parts = trimmed.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? trimmed;
}

/** Frozen FileMentions.parentDirectory: the complete parent path. */
export function parentDirectory(path: string): string {
  let trimmed = path;
  while (trimmed.endsWith("/")) trimmed = trimmed.slice(0, -1);
  if (!trimmed) return "";
  const parts = trimmed.split("/").filter(Boolean);
  const parents = parts.slice(0, -1);
  return parents.join("/");
}

export interface FileMentionSuggestionPlacement {
  readonly width: number;
  readonly height: number;
  readonly opensAbove: boolean;
}

export interface FileMentionLabel {
  readonly name: string;
  readonly detail: string | null;
}

/**
 * Frozen FileMentions.labels: duplicate basenames grow only colliding
 * entries one parent component at a time. Parents stay in path order, so a
 * depth-two detail is `a/one` for `a/one/index.ts`; a row that already
 * became unique at `two` does not grow merely because another pair did.
 */
export function fileMentionLabels(paths: readonly string[]): Record<string, FileMentionLabel> {
  const uniquePaths: string[] = [];
  const seen = new Set<string>();
  for (const path of paths) {
    if (seen.has(path)) continue;
    seen.add(path);
    uniquePaths.push(path);
  }

  const entries = uniquePaths.map((path) => {
    let trimmed = path;
    while (trimmed.endsWith("/")) trimmed = trimmed.slice(0, -1);
    const parts = trimmed ? trimmed.split("/").filter(Boolean) : [];
    return {
      path,
      base: parts[parts.length - 1] ?? (trimmed || path),
      parents: parts.slice(0, -1),
    };
  });
  const groups = new Map<string, typeof entries>();
  for (const entry of entries) {
    const rows = groups.get(entry.base) ?? [];
    rows.push(entry);
    groups.set(entry.base, rows);
  }

  const labels: Record<string, FileMentionLabel> = {};
  const detailAt = (entry: (typeof entries)[number], depth: number): string | null =>
    depth === 0 ? null : entry.parents.slice(Math.max(0, entry.parents.length - depth)).join("/");

  for (const rows of groups.values()) {
    if (rows.length === 1) {
      labels[rows[0]!.path] = { name: rows[0]!.base, detail: null };
      continue;
    }
    const depths: number[] = rows.map((row) => (row.parents.length === 0 ? 0 : 1));
    for (;;) {
      const buckets = new Map<string | null, number[]>();
      rows.forEach((row, index) => {
        const key = detailAt(row, depths[index]!);
        const bucket = buckets.get(key) ?? [];
        bucket.push(index);
        buckets.set(key, bucket);
      });

      let grew = false;
      for (const bucket of buckets.values()) {
        if (bucket.length <= 1) continue;
        for (const index of bucket) {
          if (depths[index]! < rows[index]!.parents.length) {
            depths[index] = depths[index]! + 1;
            grew = true;
          }
        }
      }
      if (!grew) {
        rows.forEach((row, index) => {
          labels[row.path] = { name: row.base, detail: detailAt(row, depths[index]!) };
        });
        break;
      }
    }
  }
  return labels;
}

/** Frozen FileMentions.suggestionPlacement: width clamps to the composer,
 * height to the larger usable side, and the menu opens above whenever the
 * frozen 148px threshold or tie rule says it can. */
export function fileMentionSuggestionPlacement(options: {
  desiredHeight: number;
  preferredWidth?: number;
  containerWidth: number;
  spaceAbove?: number | undefined;
  spaceBelow?: number | undefined;
  minAboveHeight?: number;
}): FileMentionSuggestionPlacement {
  const preferredWidth = options.preferredWidth ?? 450;
  const minAboveHeight = options.minAboveHeight ?? 148;
  const width = options.containerWidth > 0
    ? Math.min(preferredWidth, Math.max(300, Math.floor(options.containerWidth)))
    : preferredWidth;
  if (options.spaceAbove === undefined || options.spaceBelow === undefined) {
    return { width, height: options.desiredHeight, opensAbove: true };
  }
  if (options.spaceAbove >= minAboveHeight || options.spaceAbove >= options.spaceBelow) {
    return {
      width,
      height: Math.min(options.desiredHeight, Math.max(70, Math.floor(options.spaceAbove))),
      opensAbove: true,
    };
  }
  return {
    width,
    height: Math.min(options.desiredHeight, Math.max(70, Math.floor(options.spaceBelow))),
    opensAbove: false,
  };
}
