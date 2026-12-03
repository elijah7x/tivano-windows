// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-11-25.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F05 / P1-26 @-mention suggestions — frozen ComposerView.refreshSuggestions
// word scan + FileIndex.search scoring with byte-level ASCII search,
// pre-built index caching, and a true pre-walk byte-presence filter.

const UTF8_ENCODER = new TextEncoder();

/** The whitespace-bounded word ending at `caret`, when it begins with
 *  "@". Frozen bounds the scan on space/LF/TAB and accepts "@" at any
 *  position (unlike "/", which must open the draft — see slashQueryAt). */
export function mentionQueryAt(
  text: string,
  caret: number,
  chipEnds: readonly number[] = [],
): { start: number; query: string } | null {
  if (caret <= 0 || caret > text.length) return null;
  const ends = new Set(chipEnds);
  let start = caret;
  while (start > 0) {
    const c = text.charCodeAt(start - 1);
    if (c === 0x20 || c === 0x0a || c === 0x09) break;
    // A chip is atomic and ends the word too: text typed immediately after
    // it is a new word rather than a continuation of the chip's @path.
    if (ends.has(start)) break;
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

// ---- P2-44 inline composer file-mention chips -------------------------------

/** Maximum spaces a resolved relative path may contain ("Docs/My Notes.md"). */
export const MAX_MENTION_PATH_SPACES = 6;
/** Cap on unique candidates extracted for a single mention:resolve IPC call. */
export const MAX_MENTION_RESOLVE_CANDIDATES = 64;

export interface FileMentionToken {
  readonly start: number;
  readonly end: number;
  readonly path: string;
}

export interface FileMentionLabel {
  readonly name: string;
  readonly detail: string | null;
}

export type MentionIconKind = "folder" | "code" | "doc-text" | "doc";

export type MentionSegment =
  | { readonly kind: "text"; readonly text: string; readonly start: number; readonly end: number }
  | {
      readonly kind: "chip";
      readonly path: string;
      readonly isDirectory: boolean;
      readonly start: number;
      readonly end: number;
    };

export interface MentionHistoryEntry {
  readonly text: string;
  readonly caret: number;
  readonly occurrences?: readonly MentionOccurrence[];
}

export interface MentionHistoryState {
  readonly undo: readonly MentionHistoryEntry[];
  readonly redo: readonly MentionHistoryEntry[];
}

export const EMPTY_MENTION_HISTORY: MentionHistoryState = { undo: [], redo: [] };
const MAX_MENTION_HISTORY = 100;

function isWhitespaceChar(ch: string): boolean {
  return /\s/.test(ch);
}

/** Validate and normalize a relative mention path candidate. Absolute paths
 *  (POSIX `/...`, Windows `\...`, drive-letter `C:...`, UNC `\\...`), NUL
 *  bytes, and `..` traversal segments are rejected and return `null`. */
export function normalizeMentionCandidate(raw: string): string | null {
  if (!raw || raw.includes("\0")) return null;
  if (raw.startsWith("/") || raw.startsWith("\\")) return null;
  if (/^[A-Za-z]:/.test(raw)) return null;
  const normalized = raw.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized) return null;
  const parts = normalized.split("/");
  for (const part of parts) {
    if (part === "..") return null;
  }
  return normalized;
}

/** Scan `text` for `@path` tokens that begin at a whitespace boundary and
 *  resolve through `resolve` (returning `true` for directory, `false` for
 *  file, or `null` when not a project path). Mirrors upstream FileMentions.tokens:
 *  single-space path segments up to MAX_MENTION_PATH_SPACES are probed and the
 *  longest resolving path wins. */
const TRAILING_MENTION_PUNCT = new Set([",", ";", ":", ")", "]", "}", ">", "!", "?", "."]);

function trimTrailingMentionEnd(text: string, start: number, end: number): number {
  let trimmed = end;
  while (trimmed > start && TRAILING_MENTION_PUNCT.has(text[trimmed - 1]!)) {
    trimmed -= 1;
  }
  return trimmed;
}

export function extractMentionTokens(
  text: string,
  resolve: (path: string) => boolean | null,
): FileMentionToken[] {
  const results: FileMentionToken[] = [];
  const len = text.length;
  let i = 0;
  let atBoundary = true;

  const tryMatchEnd = (pathStart: number, end: number): number | null => {
    if (end <= pathStart) return null;
    if (resolve(text.slice(pathStart, end)) !== null) return end;
    const trimmed = trimTrailingMentionEnd(text, pathStart, end);
    if (trimmed > pathStart && trimmed < end && resolve(text.slice(pathStart, trimmed)) !== null) {
      return trimmed;
    }
    return null;
  };

  while (i < len) {
    const ch = text[i]!;
    if (ch === "@" && atBoundary) {
      const tokenStart = i;
      const pathStart = i + 1;
      let cursor = pathStart;
      while (cursor < len && !isWhitespaceChar(text[cursor]!)) {
        cursor += 1;
      }
      if (cursor > pathStart) {
        let matchedEnd: number | null = tryMatchEnd(pathStart, cursor);
        let probe = cursor;
        for (let spaces = 0; spaces < MAX_MENTION_PATH_SPACES; spaces += 1) {
          if (probe >= len || text[probe] !== " ") break;
          let next = probe + 1;
          if (next >= len || isWhitespaceChar(text[next]!)) break;
          while (next < len && !isWhitespaceChar(text[next]!)) {
            next += 1;
          }
          const m = tryMatchEnd(pathStart, next);
          if (m !== null) {
            matchedEnd = m;
          }
          probe = next;
        }
        if (matchedEnd !== null) {
          results.push({
            start: tokenStart,
            end: matchedEnd,
            path: text.slice(pathStart, matchedEnd),
          });
          i = matchedEnd;
          atBoundary = false;
          continue;
        }
      }
      i = cursor;
      atBoundary = false;
      continue;
    }

    atBoundary = isWhitespaceChar(ch);
    i += 1;
  }

  return results;
}

/** Collect unique candidate relative paths following boundary `@` markers so
 *  the renderer can batch-resolve them against main's workspace directory. */
export function collectMentionCandidates(
  text: string,
  limit = MAX_MENTION_RESOLVE_CANDIDATES,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (candidate: string): boolean => {
    if (out.length >= limit) return false;
    if (normalizeMentionCandidate(candidate) === null) return true;
    if (!seen.has(candidate)) {
      seen.add(candidate);
      out.push(candidate);
    }
    return out.length < limit;
  };
  const addSpan = (pathStart: number, end: number): boolean => {
    if (!add(text.slice(pathStart, end))) return false;
    const trimmed = trimTrailingMentionEnd(text, pathStart, end);
    if (trimmed > pathStart && trimmed < end) {
      if (!add(text.slice(pathStart, trimmed))) return false;
    }
    return true;
  };

  const len = text.length;
  let i = 0;
  let atBoundary = true;
  while (i < len && out.length < limit) {
    const ch = text[i]!;
    if (ch === "@" && atBoundary) {
      const pathStart = i + 1;
      let cursor = pathStart;
      while (cursor < len && !isWhitespaceChar(text[cursor]!)) {
        cursor += 1;
      }
      if (cursor > pathStart) {
        if (!addSpan(pathStart, cursor)) break;
        let probe = cursor;
        for (let spaces = 0; spaces < MAX_MENTION_PATH_SPACES; spaces += 1) {
          if (probe >= len || text[probe] !== " ") break;
          let next = probe + 1;
          if (next >= len || isWhitespaceChar(text[next]!)) break;
          while (next < len && !isWhitespaceChar(text[next]!)) {
            next += 1;
          }
          if (!addSpan(pathStart, next)) break;
          probe = next;
        }
      }
      i = cursor;
      atBoundary = false;
      continue;
    }
    atBoundary = isWhitespaceChar(ch);
    i += 1;
  }
  return out;
}

function splitPathComponents(path: string): { name: string; parents: string[] } {
  const trimmed = path.replace(/[\\/]+$/, "");
  if (!trimmed) return { name: path, parents: [] };
  const parts = trimmed.split(/[\\/]/).filter((p) => p.length > 0);
  if (parts.length === 0) return { name: trimmed, parents: [] };
  return { name: parts[parts.length - 1]!, parents: parts.slice(0, -1) };
}

/** Disambiguate chip labels when multiple mentioned paths share a filename.
 *  Mirrors upstream FileMentions.labels(for:). */
export function disambiguateMentionLabels(
  paths: readonly string[],
): Record<string, FileMentionLabel> {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const p of paths) {
    if (!seen.has(p)) {
      seen.add(p);
      unique.push(p);
    }
  }

  interface Entry {
    path: string;
    name: string;
    parents: string[];
  }

  const groups = new Map<string, Entry[]>();
  for (const path of unique) {
    const { name, parents } = splitPathComponents(path);
    const list = groups.get(name);
    if (list) list.push({ path, name, parents });
    else groups.set(name, [{ path, name, parents }]);
  }

  const result: Record<string, FileMentionLabel> = {};
  for (const [name, entries] of groups) {
    if (entries.length === 1) {
      result[entries[0]!.path] = { name, detail: null };
      continue;
    }
    const depths: number[] = entries.map((e) => (e.parents.length === 0 ? 0 : 1));
    while (true) {
      const buckets = new Map<string, number[]>();
      for (let idx = 0; idx < entries.length; idx += 1) {
        const d = depths[idx]!;
        const key = d === 0 ? "" : entries[idx]!.parents.slice(-d).join("/");
        const list = buckets.get(key);
        if (list) list.push(idx);
        else buckets.set(key, [idx]);
      }
      let grew = false;
      for (const indices of buckets.values()) {
        if (indices.length <= 1) continue;
        for (const idx of indices) {
          if (depths[idx]! < entries[idx]!.parents.length) {
            depths[idx] = depths[idx]! + 1;
            grew = true;
          }
        }
      }
      if (!grew) {
        for (let idx = 0; idx < entries.length; idx += 1) {
          const d = depths[idx]!;
          const detail = d === 0 ? null : entries[idx]!.parents.slice(-d).join("/");
          result[entries[idx]!.path] = { name, detail };
        }
        break;
      }
    }
  }

  return result;
}

const DOC_TEXT_EXTS = new Set(["md", "markdown", "txt", "rst", "adoc", "log"]);
const CODE_EXTS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "swift",
  "rs",
  "py",
  "go",
  "c",
  "cc",
  "cpp",
  "h",
  "hpp",
  "cs",
  "java",
  "kt",
  "rb",
  "php",
  "sh",
  "bash",
  "zsh",
  "ps1",
  "css",
  "scss",
  "less",
  "html",
  "htm",
  "json",
  "yaml",
  "yml",
  "toml",
  "xml",
  "sql",
]);

/** Choose an icon category for a mention chip. */
export function mentionIconKind(path: string, isDirectory = false): MentionIconKind {
  if (isDirectory) return "folder";
  const slash = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const base = path.slice(slash + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "doc";
  const ext = base.slice(dot + 1).toLowerCase();
  if (DOC_TEXT_EXTS.has(ext)) return "doc-text";
  if (CODE_EXTS.has(ext)) return "code";
  return "doc";
}

/** A stateful inline chip occurrence. Unlike a freshly scanned `@path` word,
 *  an occurrence remains atomic when the user types immediately beside it. */
export interface MentionOccurrence {
  path: string;
  start: number;
  end: number;
}

/** Move occurrence boundaries across one exactly known replacement. Occurrences
 *  intersected by the edited span are dropped; insertions exactly at either
 *  edge stay outside the atomic chip. */
export function shiftMentionOccurrencesAcrossEdit(
  occurrences: readonly MentionOccurrence[],
  editStart: number,
  editEnd: number,
  insertedLength: number,
): MentionOccurrence[] {
  const delta = insertedLength - (editEnd - editStart);
  const out: MentionOccurrence[] = [];
  for (const occ of occurrences) {
    if (occ.end <= editStart) out.push({ ...occ });
    else if (occ.start >= editEnd) {
      out.push({ ...occ, start: occ.start + delta, end: occ.end + delta });
    }
  }
  return out;
}

/** Move occurrence boundaries across one ordinary text edit. Repeated text
 *  around a chip can make the edited span ambiguous (typing `@` immediately
 *  before a chip is the sharp case), so pure insertions and deletions choose
 *  the equivalent span that preserves the most atomic occurrences, using the
 *  post-edit caret when available. */
export function shiftMentionOccurrences(
  occurrences: readonly MentionOccurrence[],
  oldText: string,
  newText: string,
  newCaret?: number,
): MentionOccurrence[] {
  if (occurrences.length === 0 || oldText === newText) return [...occurrences];
  let prefix = 0;
  const maxPrefix = Math.min(oldText.length, newText.length);
  while (prefix < maxPrefix && oldText[prefix] === newText[prefix]) prefix += 1;
  let suffix = 0;
  const maxSuffix = Math.min(oldText.length, newText.length);
  while (
    suffix < maxSuffix &&
    oldText[oldText.length - 1 - suffix] === newText[newText.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const delta = newText.length - oldText.length;

  if (delta !== 0) {
    const insertedLength = delta > 0 ? delta : 0;
    const removedLength = delta > 0 ? 0 : -delta;
    const baseLength = delta > 0 ? oldText.length : newText.length;
    const lower = Math.max(0, baseLength - suffix);
    const upper = Math.min(prefix, baseLength);
    if (lower <= upper) {
      let best: MentionOccurrence[] | null = null;
      let bestDropped = Number.MAX_SAFE_INTEGER;
      let bestCaretDistance = Number.MAX_SAFE_INTEGER;
      let bestPos = -1;
      for (let pos = lower; pos <= upper; pos += 1) {
        const shifted = shiftMentionOccurrencesAcrossEdit(
          occurrences,
          pos,
          pos + removedLength,
          insertedLength,
        );
        const dropped = occurrences.length - shifted.length;
        const expectedCaret = delta > 0 ? pos + insertedLength : pos;
        const caretDistance =
          typeof newCaret === "number" && Number.isFinite(newCaret)
            ? Math.abs(expectedCaret - newCaret)
            : 0;
        if (
          dropped < bestDropped ||
          (dropped === bestDropped && caretDistance < bestCaretDistance) ||
          (dropped === bestDropped && caretDistance === bestCaretDistance && pos > bestPos)
        ) {
          best = shifted;
          bestDropped = dropped;
          bestCaretDistance = caretDistance;
          bestPos = pos;
        }
      }
      if (best !== null) return best;
    }
  }

  let greedySuffix = 0;
  while (
    greedySuffix < oldText.length - prefix &&
    greedySuffix < newText.length - prefix &&
    oldText[oldText.length - 1 - greedySuffix] === newText[newText.length - 1 - greedySuffix]
  ) {
    greedySuffix += 1;
  }
  const oldEnd = oldText.length - greedySuffix;
  const newEnd = newText.length - greedySuffix;
  return shiftMentionOccurrencesAcrossEdit(
    occurrences,
    prefix,
    oldEnd,
    Math.max(0, newEnd - prefix),
  );
}

/** Extract resolved chips: explicit tracked occurrences first, then ordinary
 *  boundary `@path` words that do not overlap them. */
export function extractResolvedMentionTokens(
  text: string,
  resolved: ReadonlyMap<string, boolean>,
  occurrences: readonly MentionOccurrence[] = [],
  scanResolved = true,
): FileMentionToken[] {
  if (resolved.size === 0) return [];
  const tracked = occurrences
    .filter((o) =>
      o.start >= 0 &&
      o.end <= text.length &&
      o.end > o.start + 1 &&
      text[o.start] === "@" &&
      text.slice(o.start + 1, o.end) === o.path &&
      resolved.has(o.path)
    )
    .map((o) => ({ start: o.start, end: o.end, path: o.path }));
  const overlaps = (tok: FileMentionToken) =>
    tracked.some((o) => tok.start < o.end && tok.end > o.start);
  const scanned = scanResolved
    ? extractMentionTokens(text, (p) =>
        resolved.has(p) ? resolved.get(p)! : null,
      ).filter((tok) => !overlaps(tok))
    : [];
  const combined = [...tracked, ...scanned].sort((a, b) => a.start - b.start || b.end - a.end);
  const out: FileMentionToken[] = [];
  let cursor = -1;
  for (const tok of combined) {
    if (tok.start < cursor) continue;
    out.push(tok);
    cursor = tok.end;
  }
  return out;
}

/** Reconstruct explicit chip occurrences for every boundary mention whose
 *  path is present in `resolved`. The single file/directory pass mirrors the
 *  frozen replacement scan so only the longest resolving spelling chips. */
export function mentionOccurrencesForResolved(
  text: string,
  resolved: ReadonlyMap<string, boolean>,
): MentionOccurrence[] {
  if (resolved.size === 0) return [];
  return extractMentionTokens(text, (path) =>
    resolved.has(path) ? resolved.get(path)! : null,
  ).map((tok) => ({ path: tok.path, start: tok.start, end: tok.end }));
}

/** Reconstruct resolved occurrences in the text snapshot an asynchronous
 *  resolution started from, then carry them across later user edits. Edits
 *  before or after a token shift it; edits intersecting the token drop it. */
export function shiftResolvedMentionOccurrences(
  sourceText: string,
  currentText: string,
  resolved: ReadonlyMap<string, boolean>,
  scope?: { start: number; end: number },
): MentionOccurrence[] {
  const source = mentionOccurrencesForResolved(sourceText, resolved);
  const scoped = scope
    ? source.filter((o) => o.start < scope.end && o.end > scope.start)
    : source;
  if (scoped.length === 0 || sourceText === currentText) {
    return scoped.map((o) => ({ ...o }));
  }
  return shiftMentionOccurrences(scoped, sourceText, currentText);
}

/** Split plain draft `text` into contiguous text and inline chip segments
 *  using the resolved project path map (`path -> isDirectory`). */
export function splitMentionSegments(
  text: string,
  resolved: ReadonlyMap<string, boolean>,
  occurrences: readonly MentionOccurrence[] = [],
  scanResolved = true,
): MentionSegment[] {
  const tokens = extractResolvedMentionTokens(text, resolved, occurrences, scanResolved);
  if (tokens.length === 0) {
    return text.length > 0 ? [{ kind: "text", text, start: 0, end: text.length }] : [];
  }
  const segments: MentionSegment[] = [];
  let cursor = 0;
  for (const tok of tokens) {
    if (tok.start < cursor) continue;
    if (tok.start > cursor) {
      segments.push({
        kind: "text",
        text: text.slice(cursor, tok.start),
        start: cursor,
        end: tok.start,
      });
    }
    segments.push({
      kind: "chip",
      path: tok.path,
      isDirectory: resolved.get(tok.path) ?? false,
      start: tok.start,
      end: tok.end,
    });
    cursor = tok.end;
  }
  if (cursor < text.length) {
    segments.push({
      kind: "text",
      text: text.slice(cursor),
      start: cursor,
      end: text.length,
    });
  }
  return segments;
}

/** Serialize segments back into plain text (`@path` for every chip). */
export function serializeMentionSegments(segments: readonly MentionSegment[]): string {
  let out = "";
  for (const seg of segments) {
    out += seg.kind === "chip" ? `@${seg.path}` : seg.text;
  }
  return out;
}

/** True when a resolved mention chip ends exactly at `caret` so the `@`
 *  suggestion menu does not reopen for an already-picked chip. */
export function mentionEndsAt(
  text: string,
  caret: number,
  resolved: ReadonlyMap<string, boolean>,
  occurrences: readonly MentionOccurrence[] = [],
  scanResolved = true,
): boolean {
  if (caret <= 0 || resolved.size === 0) return false;
  const tokens = extractResolvedMentionTokens(text, resolved, occurrences, scanResolved);
  return tokens.some((tok) => tok.end === caret);
}

/** Remove a whole mention chip on Backspace when the caret is immediately
 *  after a chip (or when a selection intersects a chip). Returns `null` when
 *  ordinary character backspace should proceed. */
export function applyMentionBackspace(
  text: string,
  selStart: number,
  selEnd: number,
  resolved: ReadonlyMap<string, boolean>,
  occurrences: readonly MentionOccurrence[] = [],
  scanResolved = true,
): { text: string; caret: number; removedChip: string } | null {
  if (resolved.size === 0) return null;
  const tokens = extractResolvedMentionTokens(text, resolved, occurrences, scanResolved);
  if (tokens.length === 0) return null;
  const start = Math.max(0, Math.min(selStart, selEnd));
  const end = Math.max(start, Math.max(selStart, selEnd));
  if (start === end) {
    const hit = tokens.find((tok) => tok.end === start || (tok.start < start && start <= tok.end));
    if (!hit) return null;
    return {
      text: text.slice(0, hit.start) + text.slice(hit.end),
      caret: hit.start,
      removedChip: hit.path,
    };
  }
  let removeStart = start;
  let removeEnd = end;
  let removedChip: string | null = null;
  for (const tok of tokens) {
    if (tok.end > start && tok.start < end) {
      if (tok.start < removeStart) removeStart = tok.start;
      if (tok.end > removeEnd) removeEnd = tok.end;
      removedChip ??= tok.path;
    }
  }
  if (removedChip === null) return null;
  return {
    text: text.slice(0, removeStart) + text.slice(removeEnd),
    caret: removeStart,
    removedChip,
  };
}

/** Remove a whole mention chip on forward Delete when the caret is
 *  immediately before a chip (or when a selection intersects a chip). */
export function applyMentionDelete(
  text: string,
  selStart: number,
  selEnd: number,
  resolved: ReadonlyMap<string, boolean>,
  occurrences: readonly MentionOccurrence[] = [],
  scanResolved = true,
): { text: string; caret: number; removedChip: string } | null {
  if (resolved.size === 0) return null;
  const tokens = extractResolvedMentionTokens(text, resolved, occurrences, scanResolved);
  if (tokens.length === 0) return null;
  const start = Math.max(0, Math.min(selStart, selEnd));
  const end = Math.max(start, Math.max(selStart, selEnd));
  if (start === end) {
    const hit = tokens.find((tok) => tok.start === start || (tok.start <= start && start < tok.end));
    if (!hit) return null;
    return {
      text: text.slice(0, hit.start) + text.slice(hit.end),
      caret: hit.start,
      removedChip: hit.path,
    };
  }
  return applyMentionBackspace(text, start, end, resolved, occurrences, scanResolved);
}

/** Insert pasted plain text at `[selStart, selEnd]`, snapping any partial
 *  selection boundary that lands inside a chip to the chip edge. */
export function applyMentionPaste(
  text: string,
  selStart: number,
  selEnd: number,
  pasted: string,
): { text: string; caret: number } {
  const start = Math.max(0, Math.min(selStart, text.length));
  const end = Math.max(start, Math.min(selEnd, text.length));
  const next = text.slice(0, start) + pasted + text.slice(end);
  return { text: next, caret: start + pasted.length };
}

/** Push a pre-edit snapshot onto the composer's atomic undo stack. */
export function pushMentionHistory(
  history: MentionHistoryState,
  entry: MentionHistoryEntry,
): MentionHistoryState {
  const last = history.undo[history.undo.length - 1];
  if (last && last.text === entry.text && last.caret === entry.caret) {
    return history;
  }
  const nextUndo = [...history.undo, entry];
  if (nextUndo.length > MAX_MENTION_HISTORY) {
    nextUndo.splice(0, nextUndo.length - MAX_MENTION_HISTORY);
  }
  return { undo: nextUndo, redo: [] };
}

/** Pop the previous snapshot for Undo, recording `current` on Redo. */
export function undoMentionHistory(
  history: MentionHistoryState,
  current: MentionHistoryEntry,
): { history: MentionHistoryState; entry: MentionHistoryEntry } | null {
  if (history.undo.length === 0) return null;
  const entry = history.undo[history.undo.length - 1]!;
  const nextUndo = history.undo.slice(0, -1);
  const nextRedo = [...history.redo, current];
  if (nextRedo.length > MAX_MENTION_HISTORY) {
    nextRedo.splice(0, nextRedo.length - MAX_MENTION_HISTORY);
  }
  return { history: { undo: nextUndo, redo: nextRedo }, entry };
}

/** Pop the next snapshot for Redo, recording `current` on Undo. */
export function redoMentionHistory(
  history: MentionHistoryState,
  current: MentionHistoryEntry,
): { history: MentionHistoryState; entry: MentionHistoryEntry } | null {
  if (history.redo.length === 0) return null;
  const entry = history.redo[history.redo.length - 1]!;
  const nextRedo = history.redo.slice(0, -1);
  const nextUndo = [...history.undo, current];
  if (nextUndo.length > MAX_MENTION_HISTORY) {
    nextUndo.splice(0, nextUndo.length - MAX_MENTION_HISTORY);
  }
  return { history: { undo: nextUndo, redo: nextRedo }, entry };
}
