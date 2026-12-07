// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-07.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F05 / P1-26 @-mention suggestions — frozen ComposerView.refreshSuggestions
// word scan + FileIndex.search scoring with byte-level ASCII search,
// pre-built index caching, and a true pre-walk byte-presence filter.
// P2-66 ports the frozen mention-popup placement/readability rules:
// above/below sizing with a 148pt minimum, width 450 clamped to the
// composer (minimum 300), parent-folder details, and middle truncation.

const UTF8_ENCODER = new TextEncoder();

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

export function mentionParentDirectory(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  if (trimmed === "") return "";
  const parts = trimmed.split("/").filter((part) => part !== "");
  return parts.slice(0, -1).join("/");
}

export function mentionBaseName(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  if (trimmed === "") return path;
  const parts = trimmed.split("/").filter((part) => part !== "");
  return parts.at(-1) ?? trimmed;
}

export interface FileMentionPlacementInput {
  readonly desiredHeight: number;
  readonly containerWidth: number;
  readonly spaceAbove: number;
  readonly spaceBelow: number;
  readonly preferredWidth?: number;
  readonly minAboveHeight?: number;
}

export function fileMentionSuggestionPlacement({
  desiredHeight,
  containerWidth,
  spaceAbove,
  spaceBelow,
  preferredWidth = 450,
  minAboveHeight = 148,
}: FileMentionPlacementInput): { width: number; height: number; opensAbove: boolean } {
  const clampedContainer = Math.floor(containerWidth);
  const width = clampedContainer > 0
    ? Math.min(preferredWidth, Math.max(300, clampedContainer))
    : preferredWidth;
  const opensAbove = spaceAbove >= minAboveHeight || spaceAbove >= spaceBelow;
  const sideSpace = Math.floor(opensAbove ? spaceAbove : spaceBelow);
  const height = Math.min(desiredHeight, Math.max(70, sideSpace));
  return { width, height, opensAbove };
}

export function fileMentionDesiredHeight(itemCount: number, rowHeight = 26): number {
  return Math.min(440, 44 + Math.max(1, itemCount) * rowHeight);
}

export interface FileMentionAnchorRect {
  readonly left: number;
  readonly top: number;
  readonly bottom: number;
}

export interface FileMentionMenuPositionInput {
  readonly anchor: FileMentionAnchorRect;
  readonly viewport: { readonly width: number; readonly height: number };
  readonly itemCount: number;
  readonly containerWidth: number;
  readonly rowHeight?: number;
  readonly lockedOpensAbove?: boolean | null;
  readonly margin?: number;
  readonly gap?: number;
}

export interface FileMentionMenuPosition {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly opensAbove: boolean;
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

export function fileMentionMenuPosition({
  anchor,
  viewport,
  itemCount,
  containerWidth,
  rowHeight = 26,
  lockedOpensAbove = null,
  margin = 8,
  gap = 4,
}: FileMentionMenuPositionInput): FileMentionMenuPosition {
  const desiredHeight = fileMentionDesiredHeight(itemCount, rowHeight);
  const spaceAbove = Math.max(0, anchor.top - margin - gap);
  const spaceBelow = Math.max(0, viewport.height - anchor.bottom - margin - gap);
  const placement = fileMentionSuggestionPlacement({
    desiredHeight,
    containerWidth,
    spaceAbove,
    spaceBelow,
  });
  const opensAbove = lockedOpensAbove ?? placement.opensAbove;
  const sideSpace = Math.floor(opensAbove ? spaceAbove : spaceBelow);
  const sideLimitedHeight =
    sideSpace >= 70
      ? Math.min(desiredHeight, Math.max(70, sideSpace))
      : Math.min(desiredHeight, Math.max(40, sideSpace));
  const viewportLimitedHeight = Math.max(40, Math.floor(viewport.height - margin * 2));
  const height = Math.max(40, Math.min(sideLimitedHeight, viewportLimitedHeight));

  const viewportWidth = Math.max(120, Math.floor(viewport.width - margin * 2));
  const width = Math.max(120, Math.min(placement.width, viewportWidth));
  const maxLeft = Math.max(margin, Math.floor(viewport.width - width - margin));
  const left = Math.round(clampNumber(anchor.left, margin, maxLeft));

  const rawTop = opensAbove ? anchor.top - gap - height : anchor.bottom + gap;
  const maxTop = Math.max(margin, Math.floor(viewport.height - height - margin));
  const top = Math.round(clampNumber(rawTop, margin, maxTop));

  return { left, top, width, height, opensAbove };
}

export function fileMentionRowLayout(
  titleWidth: number,
  detailWidth: number,
  rowWidth: number,
  spacing = 12,
): { fits: boolean; titleMaxWidth: number; detailMaxWidth: number } {
  if (titleWidth + detailWidth + spacing <= rowWidth) {
    return { fits: true, titleMaxWidth: titleWidth, detailMaxWidth: detailWidth };
  }
  const available = Math.max(0, rowWidth - spacing);
  const minimumDetail = Math.min(detailWidth, Math.floor(available * 0.36));
  const titleMaxWidth = Math.min(titleWidth, Math.max(0, available - minimumDetail));
  const detailMaxWidth = Math.max(0, available - titleMaxWidth);
  return { fits: false, titleMaxWidth, detailMaxWidth };
}

export function middleTruncateText(
  text: string,
  maxWidth: number,
  measure: (value: string) => number,
): string {
  if (maxWidth < 0) return "";
  if (measure(text) <= maxWidth) return text;
  const ellipsis = "…";
  if (measure(ellipsis) > maxWidth) return "";
  const chars = Array.from(text);
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const kept = Math.ceil((low + high) / 2);
    const headCount = Math.ceil(kept / 2);
    const tailCount = Math.floor(kept / 2);
    const candidate =
      chars.slice(0, headCount).join("") +
      ellipsis +
      (tailCount > 0 ? chars.slice(chars.length - tailCount).join("") : "");
    if (measure(candidate) <= maxWidth) low = kept;
    else high = kept - 1;
  }
  const headCount = Math.ceil(low / 2);
  const tailCount = Math.floor(low / 2);
  return (
    chars.slice(0, headCount).join("") +
    ellipsis +
    (tailCount > 0 ? chars.slice(chars.length - tailCount).join("") : "")
  );
}
