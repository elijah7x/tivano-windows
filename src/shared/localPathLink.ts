// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-07.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Local-path autolink detection for reply markdown. The scanner is pure
// text classification only: it never touches the filesystem and never
// decides that a path exists or is safe to open. Main remains the sole
// resolver/actor; unsupported or malicious spellings merely fail to link.

export interface LocalPathMatch {
  start: number;
  end: number;
  text: string;
}

// Deliberately overlaps the frozen document/data/media/code extension set,
// minus spellings Windows treats as executable/launcher types. Recognition is
// not authorization: main still resolves existence and chooses open/reveal.
const AUTOLINK_EXTENSIONS = new Set([
  // code and structured text
  "h", "hh", "hpp", "hxx", "c", "cc", "cpp", "cxx", "m", "mm",
  "swift", "metal", "py", "pyi", "rb", "go", "rs", "ts", "tsx", "jsx",
  "mjs", "cjs", "java", "kt", "kts", "cs", "csx", "fs", "fsx", "vb", "php",
  "pl", "pm", "r", "sh", "zsh", "bash", "sql", "lua", "swiftui", "dart",
  "zig", "vue", "svelte", "astro", "proto", "graphql",
  // webpages and styles
  "html", "htm", "xhtml", "mhtml", "webarchive", "css", "scss", "sass", "less",
  // documents and data
  "json", "jsonc", "jsonl", "yaml", "yml", "toml", "xml", "plist",
  "xcconfig", "xcstrings", "env", "ini", "cfg", "conf", "diff", "patch",
  "properties", "md", "markdown", "mdx", "txt", "rtf", "rtfd", "rst", "log",
  "csv", "tsv", "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx",
  "pages", "numbers", "key", "epub", "sketch", "fig", "xd",
  // images
  "png", "jpg", "jpeg", "gif", "bmp", "webp", "ico", "icns", "svg",
  "tif", "tiff", "heic", "heif", "avif", "psd", "raw", "dng",
  // audio/video
  "mp3", "wav", "ogg", "opus", "flac", "m4a", "aac", "mp4", "webm", "mov",
  "m4v", "avi", "mkv", "gifv",
  // passive archives/data containers
  "zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "dmg", "pkg",
]);

const MAX_CANDIDATE_CHARS = 1024;
const HARD_STOP = new Set([
  "<", ">", "(", ")", "{", "}", "[", "]", "`", "'", '"',
  "\u2018", "\u2019", "\u201c", "\u201d",
  "\u300a", "\u300b", "\uff08", "\uff09",
]);
const TRAILING_PUNCTUATION = /[.,;:!?)\]}>"'\u2019\u201d\uff0c\u3002\uff1b\uff1a\uff01\uff1f\u3011\u300b\u3009\u300d\u300f]+$/u;

function isSpaceLike(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return /\s/.test(ch) || code < 0x20 || code === 0x7f;
}

function isStop(ch: string): boolean {
  return isSpaceLike(ch) || HARD_STOP.has(ch);
}

function isBoundary(text: string, index: number): boolean {
  if (index <= 0) return true;
  const before = text[index - 1]!;
  // Mirror the frozen ASCII lookbehind: CJK prose often abuts a path
  // without whitespace, while ASCII alphanumeric words stay opaque.
  return !/[A-Za-z0-9@._~:\\/-]/.test(before);
}

function startsPathPrefix(text: string, index: number): boolean {
  const rest = text.slice(index, index + 8);
  if (/^file:\/\//i.test(rest)) return true;
  const two = text.slice(index, index + 2);
  if (two === "~/" || two === "~\\") return true;
  if (/^[a-zA-Z]:[\\/]/.test(text.slice(index, index + 3))) return true;
  if (two === "\\\\" || two === "//") return true;
  if (two === "\\/" || two === "/\\") return false;
  if (text[index] === "/" || text[index] === "\\") return true;
  if (/^\.\.?[\\/]/.test(text.slice(index, index + 3))) return true;
  return /[\p{L}\p{N}\p{M}_.-]/u.test(text[index] ?? "");
}

function isBarePathChar(ch: string): boolean {
  // Mirror the frozen component alphabet closely (letters/marks/numbers,
  // underscore, dot, hyphen, tilde) plus path separators, drive/line colons
  // and percent-escapes. Commas, semicolons, quotes, brackets and shell
  // punctuation terminate a PROSE candidate instead of becoming path text.
  return /[\p{L}\p{N}\p{M}_.~\-\\/:%]/u.test(ch);
}

function consumeCandidateEnd(text: string, start: number, runEnd: number): number {
  // `\\?\C:\x` (and its forward-slash spelling) carries one literal `?`
  // inside the device prefix. Later question marks remain URI-query
  // delimiters and are not consumed as path text.
  const devicePrefix = /^(?:\\\\\?\\|\/\/\?\/)/.test(text.slice(start, start + 4));
  let end = start;
  while (end < runEnd && !isStop(text[end]!)) {
    if (devicePrefix && end === start + 2 && text[end] === "?") {
      end++;
      continue;
    }
    if (!isBarePathChar(text[end]!)) break;
    end++;
  }
  return end;
}

function isExplicitPathStart(text: string, index: number): boolean {
  const rest = text.slice(index, index + 8);
  const two = text.slice(index, index + 2);
  if (/^file:\/\//i.test(rest) || two === "~/" || two === "~\\") return true;
  if (/^[a-zA-Z]:[\\/]/.test(text.slice(index, index + 3))) return true;
  if (/^\.\.?[\\/]/.test(text.slice(index, index + 3))) return true;
  return (text[index] === "/" || text[index] === "\\") && isBoundary(text, index);
}

function findNestedExplicitPathStart(text: string, start: number, end: number): number {
  // Nested recovery exists for non-ASCII prose abutting an explicit path.
  // ASCII text is deliberately opaque (`abcC:\x` must not link), and an
  // ASCII path start such as `Docs/产品/欢迎.md` must not treat a later
  // slash after a CJK component as a new rooted path.
  if (/[A-Za-z0-9_.~-]/.test(text[start] ?? "")) return -1;
  for (let cursor = start + 1; cursor < end; cursor++) {
    const rest = text.slice(cursor, Math.min(cursor + 8, end));
    const two = text.slice(cursor, cursor + 2);
    if (/^file:\/\//i.test(rest) || two === "~/" || two === "~\\" ||
      /^[a-zA-Z]:[\\/]/.test(text.slice(cursor, cursor + 3)) ||
      /^\.\.?[\\/]/.test(text.slice(cursor, cursor + 3))) {
      return cursor;
    }
    if ((text[cursor] === "/" || text[cursor] === "\\") && isBoundary(text, cursor)) {
      const next = text[cursor + 1];
      // UNC/device spellings are explicit even when the host component is
      // non-ASCII. A single slash is ambiguous with a separator inside a
      // CJK relative path, so require the visible ASCII-shaped root
      // component used by the frozen rooted-path cases.
      if (next === text[cursor] || (next !== undefined && /[A-Za-z0-9_.~-]/.test(next))) {
        return cursor;
      }
    }
  }
  return -1;
}

/** A relative path abutting CJK prose is ambiguous because both prose and
 *  legitimate filenames use Unicode letters. Prefer the conservative visible
 *  boundary: when the first component starts with non-ASCII text and then
 *  switches into ASCII path characters (`详见docs/…`), treat that switch as
 *  the path start. Pure ASCII and pure non-ASCII components are unchanged. */
function mixedCjkAsciiBoundary(text: string, start: number, end: number): number {
  if (/[A-Za-z0-9_.~-]/.test(text[start] ?? "")) return -1;
  let separator = end;
  for (let cursor = start; cursor < end; cursor++) {
    if (text[cursor] === "/" || text[cursor] === "\\") {
      separator = cursor;
      break;
    }
  }
  if (separator === end) return -1;
  for (let cursor = start + 1; cursor < separator; cursor++) {
    if (/[A-Za-z0-9_]/.test(text[cursor]!)) return cursor;
  }
  return -1;
}

function consumeWebUrlEnd(text: string, start: number, runEnd: number): number {
  let end = start;
  while (end < runEnd && !isSpaceLike(text[end]!) &&
    !/[<>\(\)"'`\u2018\u2019\u201c\u201d\u300a\u300b\u3009\u300d\u300f\u3011\uff08\uff09\uff0c\u3002\uff1b\uff1a\uff01\uff1f]/u.test(text[end]!)) end++;
  return end;
}

function trimCandidateEnd(text: string, start: number, end: number): number {
  let out = end;
  while (out > start && TRAILING_PUNCTUATION.test(text[out - 1]!)) out--;
  return out;
}

/** Recover the end of an extension-terminated path when non-ASCII prose
 *  abuts it without whitespace (common in CJK text). The known extension
 *  vocabulary is ASCII, so a valid extension prefix followed by non-ASCII
 *  prose is a clearer boundary than treating the whole no-whitespace run as
 *  part of the filename. ASCII letters/digits after the extension keep the
 *  run opaque and do not create a nested false positive. */
function recoverExtensionEnd(text: string, start: number, end: number): number {
  const leafStart = Math.max(
    text.lastIndexOf("\\", end - 1),
    text.lastIndexOf("/", end - 1),
  ) + 1;
  for (let dot = end - 1; dot > Math.max(start, leafStart); dot--) {
    if (text[dot] !== ".") continue;
    let scan = dot + 1;
    while (scan < end && /[A-Za-z0-9]/.test(text[scan]!)) scan++;
    const run = text.slice(dot + 1, scan);
    for (let length = run.length; length > 0; length--) {
      const ext = run.slice(0, length).toLowerCase();
      if (!AUTOLINK_EXTENSIONS.has(ext)) continue;
      const candidateEnd = dot + 1 + length;
      const next = text[candidateEnd];
      if (next !== undefined && /[A-Za-z0-9@._~:\\/-]/.test(next)) continue;
      return candidateEnd;
    }
  }
  return end;
}

function decodePathEscapes(raw: string): string {
  return raw.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

/** Match the main resolver's URI-reference treatment for validation: an
 *  unencoded fragment/query is not part of the filename. The device-prefix
 *  question mark is part of `\\?\C:\x`, never a query introducer. */
function stripReferenceSuffix(raw: string): string {
  const device = /^(?:\\\\\?\\|\/\/\?\/)/.test(raw) ? 4 : 0;
  const query = raw.indexOf("?", device);
  const fragment = raw.indexOf("#", device);
  const end = [query, fragment].filter((n) => n >= 0).sort((a, b) => a - b)[0];
  return end === undefined ? raw : raw.slice(0, end);
}

function stripNumericLocationSuffixes(raw: string): string {
  let out = raw;
  for (let count = 0; count < 2; count++) {
    const colon = out.lastIndexOf(":");
    if (colon <= 0) break;
    const digits = out.slice(colon + 1);
    if (!/^\d+$/.test(digits) || Number(digits) <= 0) break;
    const stripped = out.slice(0, colon);
    if (stripped === "" || /[/\\]$/.test(stripped)) break;
    out = stripped;
  }
  return out;
}

function fileUrlPathname(raw: string): string | null {
  const match = raw.match(/^file:\/\/([^/?#]*)([^?#]*)/i);
  if (!match) return null;
  const authority = match[1] ?? "";
  // Credentials/ports have no business in a local-file reference. Hosts are
  // allowed lexically because main refuses network-shaped targets safely.
  if (authority.includes("@") || authority.includes(":")) return null;
  const pathname = match[2] ?? "";
  return pathname === "" ? null : pathname;
}

function extensionOf(path: string): string {
  const leaf = path.split(/[\\/]/).pop() ?? path;
  const canonical = leaf.replace(/[. ]+$/u, "");
  const dot = canonical.lastIndexOf(".");
  if (dot <= 0 || dot === canonical.length - 1) return "";
  const stem = canonical.slice(0, dot);
  if (stem.split("").every((ch) => ch === ".")) return "";
  return canonical.slice(dot + 1).toLowerCase();
}

function hasAllowedExtension(raw: string): boolean {
  const filePath = /^file:\/\//i.test(raw) ? fileUrlPathname(raw) : raw;
  if (filePath === null) return false;
  const withoutReference = stripReferenceSuffix(filePath);
  const withoutLocation = stripNumericLocationSuffixes(withoutReference);
  const decoded = decodePathEscapes(withoutLocation);
  const ext = extensionOf(decoded);
  return ext !== "" && AUTOLINK_EXTENSIONS.has(ext);
}

function pathShape(raw: string): {
  file: boolean;
  tilde: boolean;
  drive: boolean;
  unc: boolean;
  rooted: boolean;
  explicitRelative: boolean;
  multiSegment: boolean;
} {
  const normalized = raw.replace(/\//g, "\\");
  const drive = /^[a-zA-Z]:[\\/]/.test(raw) || /^\\\\[.?]\\[a-zA-Z]:[\\/]/i.test(normalized);
  return {
    file: /^file:\/\//i.test(raw),
    tilde: /^~[\\/]/.test(raw),
    drive,
    unc: normalized.startsWith("\\\\"),
    rooted: /^[\\/]/.test(raw) && !normalized.startsWith("\\\\"),
    explicitRelative: /^(?:\.|\.\.)[\\/]/.test(raw),
    multiSegment: /[\\/]/.test(raw),
  };
}

function hasIllegalColon(raw: string): boolean {
  if (/^file:\/\//i.test(raw)) {
    // A file URL may contain its scheme colon and a drive colon. Other
    // colon uses are credentials/ports/streams and are not autolinked.
    const path = fileUrlPathname(raw);
    if (path === null) return true;
    const noLocation = stripNumericLocationSuffixes(stripReferenceSuffix(path));
    const colonCount = (noLocation.match(/:/g) ?? []).length;
    return colonCount > (/^\/[a-zA-Z]:[\\/]/.test(noLocation) ? 1 : 0);
  }
  const noLocation = stripNumericLocationSuffixes(stripReferenceSuffix(raw));
  let rest = noLocation;
  const deviceDrive = rest.replace(/\//g, "\\").match(/^\\\\[.?]\\([a-zA-Z]:[\\/].*)$/i);
  if (deviceDrive?.[1] !== undefined) rest = deviceDrive[1];
  if (/^[a-zA-Z]:[\\/]/.test(rest)) rest = rest.slice(2);
  return rest.includes(":");
}

function validCommon(raw: string, allowWhitespace = false): boolean {
  if (raw.length === 0 || raw.length > MAX_CANDIDATE_CHARS) return false;
  if (/[\x00-\x1f\x7f]/.test(raw)) return false;
  if (!allowWhitespace && /\s/.test(raw)) return false;
  if (/[<>|*"]/.test(raw)) return false;
  if (/^(?:https?|javascript|data|vbscript|about|blob|chrome|view-source):/i.test(raw)) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) && !/^file:\/\//i.test(raw)) return false;
  if (!hasAllowedExtension(raw)) return false;
  return !hasIllegalColon(raw);
}

/** Bare prose is conservative: a relative path must visibly contain a
 *  separator or start with `.`/`..`. Single filenames are linked only in
 *  code spans, where the surrounding backticks disambiguate prose. */
export function validBareLocalPathCandidate(raw: string): boolean {
  if (!validCommon(raw)) return false;
  const shape = pathShape(raw);
  return shape.file || shape.tilde || shape.drive || shape.unc || shape.rooted ||
    shape.explicitRelative || shape.multiSegment;
}

/** Validate the whole contents of one inline code span. Mirrors the frozen
 *  safety gates: no whitespace, shell metacharacters, option spellings,
 *  scheme URLs, or executable control — just path-shaped text. */
export function inlineCodeLocalPath(raw: string): string | null {
  if (raw !== raw.trim()) return null;
  if (raw.startsWith("-")) return null;
  if (/[|;&><$=*\n\r\t]/.test(raw)) return null;
  // A question mark is shell/query syntax everywhere except the one
  // device-namespace prefix character in `\\?\C:\x` / `//?/C:/x`.
  const deviceChars = /^(?:\\\\\?\\|\/\/\?\/)/.test(raw) ? 4 : 0;
  if (raw.indexOf("?", deviceChars) >= 0) return null;
  const shape = pathShape(raw);
  // Inline code is the explicit, delimited way to quote a Windows path
  // containing spaces (for example `C:\work files\report.txt`). Bare
  // prose still stops at whitespace; only an anchored absolute/tilde/file
  // shape may carry whitespace here. Commands such as `cat report.pdf`
  // remain rejected because they are not anchored path shapes.
  const anchored = shape.file || shape.tilde || shape.drive || shape.unc || shape.rooted;
  if (!validCommon(raw, anchored)) return null;
  if (!(shape.file || shape.tilde || shape.drive || shape.unc || shape.rooted ||
    shape.explicitRelative || shape.multiSegment || !/[\\/]/.test(raw))) {
    return null;
  }
  return raw;
}

/** Find conservative local-file candidates in one plain-text inline run.
 *  The scan is linear in the input: whitespace runs are scanned once, every
 *  rejected candidate still advances past its consumed extent, and no regex
 *  backtracks over attacker-controlled nesting. */
export function findBareLocalPathMatches(text: string): LocalPathMatch[] {
  const matches: LocalPathMatch[] = [];
  let index = 0;
  while (index < text.length) {
    while (index < text.length && isSpaceLike(text[index]!)) index++;
    const runStart = index;
    while (index < text.length && !isSpaceLike(text[index]!)) index++;
    const runEnd = index;
    let pos = runStart;
    while (pos < runEnd) {
      if (!isBoundary(text, pos)) {
        pos++;
        continue;
      }
      if (/^https?:\/\//i.test(text.slice(pos, pos + 9))) {
        pos = Math.max(consumeWebUrlEnd(text, pos, runEnd) + 1, pos + 1);
        continue;
      }
      if (!startsPathPrefix(text, pos)) {
        pos++;
        continue;
      }
      const consumedEnd = consumeCandidateEnd(text, pos, runEnd);
      if (consumedEnd === pos) {
        pos++;
        continue;
      }
      if (!isExplicitPathStart(text, pos)) {
        const nested = findNestedExplicitPathStart(text, pos, consumedEnd);
        if (nested >= 0) {
          pos = nested;
          continue;
        }
        const mixedBoundary = mixedCjkAsciiBoundary(text, pos, consumedEnd);
        if (mixedBoundary >= 0) {
          pos = mixedBoundary;
          continue;
        }
      }
      let end = trimCandidateEnd(text, pos, consumedEnd);
      let raw = text.slice(pos, end);
      if (!validBareLocalPathCandidate(raw)) {
        const recoveredEnd = recoverExtensionEnd(text, pos, end);
        if (recoveredEnd !== end) {
          end = recoveredEnd;
          raw = text.slice(pos, end);
        }
      }
      if (validBareLocalPathCandidate(raw)) {
        matches.push({ start: pos, end, text: raw });
        // Continue after the delimiter that ended this candidate. Jumping at
        // least one full candidate keeps hostile punctuation/input linear.
        pos = Math.max(consumedEnd + 1, pos + 1);
        continue;
      }
      pos = Math.max(consumedEnd + 1, pos + 1);
    }
  }
  return matches;
}
