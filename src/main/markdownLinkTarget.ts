// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-11-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-31 (frozen MarkdownLinkTarget): a chat markdown link resolves to a
// web URL, an existing local file, or a missing path. Local paths
// resolve against the chat's working directory (`markdownLinkBase`),
// `~` expands, and a trailing `:line` or `:line:column` is stripped
// only when what is left is an existing file. Windows opens only passive
// document/data/media associations directly; source, script and unknown
// files use Explorer's non-executing reveal route instead.

import { homedir } from "node:os";
import nodePath from "node:path";

export type MarkdownLinkTarget =
  | { kind: "web"; url: string }
  | { kind: "file"; path: string; openMode?: "reveal" }
  | { kind: "missing" };

/** What the caller's filesystem reports for one absolute path. */
export type MarkdownLinkStat = "file" | "dir" | "none";

/** The path semantics the resolver runs under — `node:path` in
 *  production (win32 on this host); tests on other platforms inject
 *  `node:path.win32` for Windows semantics or `node:path.posix` for
 *  theirs. */
export type MarkdownLinkPaths = Pick<
  typeof nodePath,
  "isAbsolute" | "resolve"
>;

/** Windows executables/shortcuts/launchers a disguised markdown link
 *  must never hand to `shell.openPath` — opening any of these can run
 *  code or fetch a payload. They beep like a missing path. */
const EXECUTABLE_EXTS = new Set([
  ".exe", ".bat", ".cmd", ".com", ".msi", ".msp", ".scr", ".pif",
  ".vbs", ".vbe", ".wsf", ".wsh", ".hta", ".cpl", ".msc", ".lnk",
  ".url", ".reg",
  // Stock-Windows script/launch verbs that RUN on the plain open
  // action: .js/.jse execute via wscript, .chm can carry shortcut
  // payloads, and .jar/.ps1 execute wherever their runtime owns the
  // association — a link must never reach shell.openPath with one.
  ".js", ".jse", ".chm", ".jar", ".ps1",
]);

/** Windows shell associations are not a safe denylist boundary: a
 *  code/interpreter file such as `.py` can run on its default open
 *  verb even when it is not a stock executable extension. Only these
 *  document/data/media types are handed to `shell.openPath`; every
 *  other existing file is revealed in Explorer instead, which never
 *  executes the target. Executable spellings above remain a hard
 *  refusal rather than a reveal. */
const PASSIVE_OPEN_EXTS = new Set([
  ".txt", ".md", ".markdown", ".rst", ".log", ".csv", ".tsv",
  ".json", ".jsonc", ".xml", ".yaml", ".yml", ".toml", ".ini",
  ".cfg", ".conf", ".properties", ".pdf",
  ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".webp", ".ico",
  ".mp3", ".wav", ".ogg", ".flac", ".mp4", ".webm", ".mov",
  ".m4v", ".avi", ".docx", ".xlsx", ".pptx",
]);

/** Frozen `resolve`: a scheme-bearing URL that is not `file` opens on
 *  the web, EXCEPT a host-less pseudo-scheme (`Foo.swift:12` parses
 *  with scheme `Foo.swift`) whose raw string names an existing file —
 *  the local file wins. Bare paths and `file:` URLs take the path
 *  resolver. Windows additions frozen never needed: a drive-letter
 *  (`C:\x`) or UNC (`\\s\x`) prefix parses as a scheme/authority, so
 *  both take the path resolver first. */
export function resolveMarkdownLinkTarget(
  href: string,
  base: string | undefined,
  stat: (path: string) => MarkdownLinkStat,
  paths: MarkdownLinkPaths = nodePath,
): MarkdownLinkTarget {
  const raw = href.trim();
  if (raw === "") return { kind: "missing" };
  // Drive-relative Windows input (`C:name`) depends on a hidden
  // per-drive current directory. Refuse that ambiguous spelling rather
  // than resolving it against the wrong root; require `C:\name`.
  if (/^[a-zA-Z]:(?![\\/])/.test(raw)) return { kind: "missing" };
  if (!isWindowsAbsoluteLike(raw)) {
    const url = tryUrl(raw);
    if (url !== null) {
      if (url.protocol === "file:") {
        const path = fileUrlPath(url);
        return path === null
          ? { kind: "missing" }
          : resolveLocalPath(path, base, stat, paths);
      }
      // Frozen: `url.host == nil` marks the pseudo-scheme case — the
      // authority check keeps `https://h/x` from ever reading as a path.
      if (url.host === "") {
        const local = resolveLocalPath(
          decodePathEscapes(stripReferenceSuffix(raw)),
          base,
          stat,
          paths,
        );
        if (local.kind === "file") return local;
      }
      return { kind: "web", url: raw };
    }
  }
  return resolveLocalPath(decodePathEscapes(stripReferenceSuffix(raw)), base, stat, paths);
}

/** A markdown href is a URI reference: an unencoded `#` or `?` starts
 *  the fragment/query rather than a filename character. Strip that
 *  suffix before local resolution so `out/report.pdf#page=2` and
 *  `Foo.ts:12#L3` still name their files; encode a literal `#` as `%23`.
 *  The `?` in a local device prefix (`\\?\C:\x`) is part of the path. */
function stripReferenceSuffix(raw: string): string {
  const device = /^(?:\\\\\?\\|\/\/\?\/)/.test(raw) ? 4 : 0;
  const query = raw.indexOf("?", device);
  const fragment = raw.indexOf("#", device);
  const end = [query, fragment].filter((n) => n >= 0).sort((a, b) => a - b)[0];
  return end === undefined ? raw : raw.slice(0, end);
}

/** The renderer forbids literal whitespace in link targets, so a local
 *  path with spaces arrives percent-encoded (`my%20dir/a.txt`). Frozen
 *  decodes via `removingPercentEncoding`, which leaves malformed
 *  escapes alone — decode each maximal run of %XX pairs and keep
 *  anything else verbatim (a stray `%` stays literal). */
function decodePathEscapes(raw: string): string {
  return raw.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

function isWindowsAbsoluteLike(raw: string): boolean {
  // `C:\x`, `C:/x`, `\\server\share`, `\\?\C:\x` — each parses with a
  // scheme or authority under WHATWG rules but is a filesystem path.
  return /^[a-zA-Z]:[\\/]/.test(raw) || raw.startsWith("\\\\");
}

function tryUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

/** `file:///C:/x` -> `C:\x`, `file://server/share` -> `\\server\share`,
 *  `file:///x` -> `\x` (drive-relative to the base, like upstream's `/x`
 *  being root-relative). */
function fileUrlPath(url: URL): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(url.pathname).replace(/\//g, "\\");
  } catch {
    // A malformed percent-escape throws URIError — a bad file URL just
    // beeps like a missing path (frozen `resolve` returning nil).
    return null;
  }
  if (url.host !== "" && url.host.toLowerCase() !== "localhost") {
    return `\\\\${url.host}${decoded}`;
  }
  return decoded.replace(/^\\(?=[a-zA-Z]:)/, "");
}

/** Frozen path half of `resolve`: `~` expands, a non-absolute path
 *  joins `base`, an existing path (file OR directory) opens, then the
 *  `:line[:column]` strip — each candidate must be an existing file.
 *  Windows refusals frozen never needed: a UNC share or non-drive
 *  device-namespace path is never statted or opened — a synchronous
 *  stat would block main on SMB and `shell.openPath` on `\\host\…`
 *  leaks NTLM credentials and can execute a remote share's files —
 *  and a link that names an executable/shortcut extension never opens. */
function resolveLocalPath(
  rawPath: string,
  base: string | undefined,
  stat: (path: string) => MarkdownLinkStat,
  paths: MarkdownLinkPaths,
): MarkdownLinkTarget {
  let path = expandTilde(rawPath);
  if (/^[a-zA-Z]:(?![\\/])/.test(path)) return { kind: "missing" };
  // A fragment-only or query-only markdown reference (`#section`,
  // `?download=1`) strips to no local path at all. Recheck empty here:
  // joining an empty relative path would otherwise resolve to the chat
  // directory itself and incorrectly open it.
  if (path === "") return { kind: "missing" };
  if (isUncPath(path)) return { kind: "missing" };
  // Drive-form device spellings (`\\?\C:\x`, `\\.\C:\x`) are absolute
  // drive paths — strip the namespace prefix before the rooted check,
  // which would otherwise treat them as driveless.
  const device = path.match(/^\\\\[.?]\\([a-zA-Z]:[\\/].*)$/);
  if (device !== null && device[1] !== undefined) path = device[1];
  if (/^[\\/]/.test(path)) {
    // A rooted but driveless path (`\x`, `/x`) resolves on the BASE's
    // drive — `isAbsolute` counts it absolute on win32, so without this
    // branch it would silently anchor to the process cwd's drive.
    if (base === undefined || base === "") return { kind: "missing" };
    path = paths.resolve(expandTilde(base), path);
  } else if (!paths.isAbsolute(path)) {
    if (base === undefined || base === "") return { kind: "missing" };
    path = paths.resolve(expandTilde(base), path);
  } else {
    path = paths.resolve(path);
  }
  if (isUncPath(path)) return { kind: "missing" };
  const st = stat(path);
  // A directory hit opens in Explorer regardless of its extension —
  // the exec deny list guards launches, not folders named `tools.com`.
  if (st === "dir") return { kind: "file", path };
  if (isExecutablePath(path)) return { kind: "missing" };
  if (st === "file") return fileTarget(path);
  const stripped = stripLineColumnSuffix(path, stat);
  if (stripped !== undefined && !isExecutablePath(stripped))
    return fileTarget(stripped);
  return { kind: "missing" };
}

/** `\\host\share` (also `//host/x` after resolve, and `file://host/x`
 *  via fileUrlPath) is network-shaped and refused outright — one click
 *  must not block main on SMB, leak NTLM, or launch a remote file.
 *  Only drive-form device spellings (`\\?\C:\x`, `\\.\C:\x`) are the
 *  local namespace; `\\?\UNC\host\…` and `\\?\GLOBALROOT\Device\Mup\…`
 *  are UNC in disguise and refused with the rest. */
function isUncPath(path: string): boolean {
  if (!path.startsWith("\\\\")) return false;
  return !/^\\\\[.?]\\[a-zA-Z]:[\\/]/.test(path);
}

/** Lower-case extension check — `.\x\APP.EXE` refuses the same as
 *  `app.exe`; a directory hit is still opened (the exec check guards
 *  `shell.openPath`, and opening a directory launches Explorer).
 *  Windows canonicalization is part of the decision: the filesystem and
 *  ShellExecute strip trailing ASCII spaces/dots from the leaf, and an
 *  NTFS stream suffix (`run.exe::$DATA`, `run.exe:stream`) still targets
 *  the same host file. Classify the leaf after stripping both forms so
 *  those spellings cannot bypass the deny list. */
function pathLeaf(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

function hostLeaf(leaf: string): string {
  const stream = leaf.indexOf(":");
  return stream >= 0 ? leaf.slice(0, stream) : leaf;
}

function extensionOfName(name: string): string {
  const canonical = name.replace(/[. ]+$/u, "");
  const dot = canonical.lastIndexOf(".");
  return dot < 0 ? "" : canonical.slice(dot).toLowerCase();
}

function isExecutablePath(path: string): boolean {
  const leaf = pathLeaf(path);
  // Check both the host leaf (`run.exe:stream`) and the full stream
  // spelling (`notes.txt:run.exe`): either side can decide how the open
  // verb is chosen, so neither may smuggle a launcher extension through.
  return EXECUTABLE_EXTS.has(extensionOfName(hostLeaf(leaf))) ||
    EXECUTABLE_EXTS.has(extensionOfName(leaf));
}

/** Explorer selects the host file for an NTFS stream spelling; passing
 *  the raw `leaf:stream` path can fail to select anything. Strip only
 *  the stream suffix in the leaf — never a drive-letter colon. */
function hostFilePath(path: string): string {
  const leaf = pathLeaf(path);
  const stream = leaf.indexOf(":");
  if (stream <= 0) return path;
  return path.slice(0, path.length - leaf.length) + leaf.slice(0, stream);
}

/** Existing passive documents open directly; scripts, source files and
 *  unknown types use Explorer's non-executing reveal route instead. */
function fileTarget(path: string): MarkdownLinkTarget {
  const leaf = pathLeaf(path);
  // A stream spelling is never handed to ShellExecute as a passive
  // document: reveal the host object instead of guessing which data the
  // association will receive.
  if (leaf.includes(":")) {
    return { kind: "file", path: hostFilePath(path), openMode: "reveal" };
  }
  return PASSIVE_OPEN_EXTS.has(extensionOfName(hostLeaf(leaf)))
    ? { kind: "file", path }
    : { kind: "file", path, openMode: "reveal" };
}

function expandTilde(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/") || path.startsWith("~\\")) {
    return homedir() + path.slice(1);
  }
  return path;
}

/** Frozen `stripLineColumnSuffix`: peel one positive `:N`, then a
 *  second — each candidate must exist as a file (never a directory).
 *  A drive-colon never peels: `C:\x` has no all-digit suffix anyway. */
function stripLineColumnSuffix(
  path: string,
  stat: (path: string) => MarkdownLinkStat,
): string | undefined {
  const first = stripPositiveTrailingNumber(path);
  if (first === undefined) return undefined;
  if (stat(first) === "file") return first;
  const second = stripPositiveTrailingNumber(first);
  if (second !== undefined && stat(second) === "file") return second;
  return undefined;
}

function stripPositiveTrailingNumber(path: string): string | undefined {
  const colon = path.lastIndexOf(":");
  if (colon < 0) return undefined;
  const digits = path.slice(colon + 1);
  if (digits === "" || !/^\d+$/.test(digits)) return undefined;
  const value = Number(digits);
  if (!Number.isFinite(value) || value <= 0) return undefined;
  const stripped = path.slice(0, colon);
  if (stripped === "" || /[/\\]$/.test(stripped)) return undefined;
  return stripped;
}
