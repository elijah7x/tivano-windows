// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-11-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-31 (frozen MarkdownLinkTarget): a chat markdown link resolves to a
// web URL, an existing local file, or a missing path. Local paths
// resolve against the chat's working directory (`markdownLinkBase`),
// `~` expands, and a trailing `:line` or `:line:column` is stripped
// only when what is left is an existing file. Windows opens only passive
// document/data/media associations directly; source, script and unknown
// files use Explorer's non-executing reveal route instead.

import { execFileSync } from "node:child_process";
import { lstatSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import nodePath from "node:path";

export type MarkdownLinkTarget =
  | { kind: "web"; url: string }
  | { kind: "file"; path: string; openMode?: "reveal" }
  | { kind: "missing" };

const REFUSED_LOCAL = Symbol("refused-local-markdown-link");
type InternalMarkdownLinkTarget = MarkdownLinkTarget & { [REFUSED_LOCAL]?: true };

/** Safety refusals must not fall through to the pseudo-scheme web
 *  branch. The marker is non-enumerable so the public target shape and
 *  missing-link behavior stay unchanged. */
function refusedMissing(): MarkdownLinkTarget {
  const target: MarkdownLinkTarget = { kind: "missing" };
  Object.defineProperty(target, REFUSED_LOCAL, { value: true });
  return target;
}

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

/** What main knows about one drive letter before touching a path on it.
 *  `mapped` is a drive-letter substitution whose target still has to be
 *  classified recursively; `remote` is network-backed storage. `unknown`
 *  fails closed because a network mapping cannot be ruled out. */
export type MarkdownLinkDriveInfo =
  | { kind: "local" }
  | { kind: "mapped"; target: string }
  | { kind: "remote" }
  | { kind: "unknown" };

/** Metadata for one path component. `plain` also covers a missing leaf —
 *  the caller's ordinary stat pass still decides file/dir/missing. */
export type MarkdownLinkReparseProbe =
  | { kind: "plain" }
  | { kind: "link"; target: string }
  | { kind: "unknown" };

export interface MarkdownLinkFilesystemMetadata {
  driveInfo?: (driveLetter: string) => MarkdownLinkDriveInfo;
  reparse?: (path: string) => MarkdownLinkReparseProbe;
}

type RequiredMarkdownLinkFilesystemMetadata = Required<MarkdownLinkFilesystemMetadata>;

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

interface WindowsDriveMapping {
  target: string;
  remote: boolean;
}

/** Parse the machine-independent part of `net use`: every data row with
 *  a drive letter is a network-backed mapping, even when a redirector
 *  uses a non-UNC remote spelling. The remote tail may be truncated at
 *  a space, but only its row presence matters to the safety decision. */
export function parseWindowsNetUseMappings(output: string): Map<string, WindowsDriveMapping> {
  const mappings = new Map<string, WindowsDriveMapping>();
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/(?:^|\s)([A-Za-z]:)\s+(\S+)/);
    if (match?.[1] !== undefined && match[2] !== undefined) {
      mappings.set(match[1][0]!.toUpperCase(), { target: match[2], remote: true });
    }
  }
  return mappings;
}

/** Parse `subst` output (`X:\: => C:\dir` or a UNC target). Drive-letter
 *  substitutions are rewritten before any filesystem access so a chain
 *  ending on a local fixed drive remains usable while a UNC chain refuses. */
export function parseWindowsSubstMappings(output: string): Map<string, WindowsDriveMapping> {
  const mappings = new Map<string, WindowsDriveMapping>();
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z]:\\):\s+=>\s+(.+?)\s*$/);
    if (match?.[1] !== undefined && match[2] !== undefined) {
      const target = match[2];
      mappings.set(match[1][0]!.toUpperCase(), {
        target,
        remote: isNetworkTargetSpelling(target),
      });
    }
  }
  return mappings;
}

function windowsSystemTool(name: string): string {
  const root = process.env.SystemRoot;
  const systemRoot = typeof root === "string" && /^[a-zA-Z]:[\\/]/.test(root)
    ? root
    : "C:\\Windows";
  return nodePath.join(systemRoot, "System32", name);
}

function runWindowsDriveTool(name: string, args: string[]): string {
  return execFileSync(windowsSystemTool(name), args, {
    encoding: "utf8",
    timeout: 1500,
    windowsHide: true,
    maxBuffer: 256 * 1024,
  });
}

/** Query the session's drive mappings without touching the drives they
 *  name. `net use` and `subst` answer from local redirector/object-manager
 *  configuration; they are deliberately bounded because they run in main.
 *  A failed query is not evidence of a local drive — the resolver fails
 *  closed instead of risking a synchronous SMB stat. */
function readWindowsDriveMappings(): { ok: boolean; mappings: Map<string, WindowsDriveMapping> } {
  const mappings = new Map<string, WindowsDriveMapping>();
  let ok = true;
  try {
    for (const [drive, mapping] of parseWindowsNetUseMappings(runWindowsDriveTool("net.exe", ["use"]))) {
      mappings.set(drive, mapping);
    }
  } catch {
    ok = false;
  }
  try {
    for (const [drive, mapping] of parseWindowsSubstMappings(runWindowsDriveTool("subst.exe", []))) {
      mappings.set(drive, mapping);
    }
  } catch {
    ok = false;
  }
  return { ok, mappings };
}

/** Drive mappings are re-read lazily once per click resolution rather
 *  than held in a time-based global cache: a mapping created moments
 *  before the click must not inherit a stale local classification. */
function createDefaultMarkdownLinkDriveInfo(): (driveLetter: string) => MarkdownLinkDriveInfo {
  if (process.platform !== "win32") return () => ({ kind: "local" });
  let state: { ok: boolean; mappings: Map<string, WindowsDriveMapping> } | undefined;
  return (driveLetter) => {
    if (state === undefined) state = readWindowsDriveMappings();
    if (!state.ok) return { kind: "unknown" };
    const mapping = state.mappings.get(driveLetter.slice(0, 1).toUpperCase());
    if (mapping === undefined) return { kind: "local" };
    if (mapping.remote) return { kind: "remote" };
    return { kind: "mapped", target: mapping.target };
  };
}

/** Read only the reparse metadata of one component. `lstat`/`readlink`
 *  do not follow the link target, so even a symlink pointing at SMB is
 *  classified from its local metadata before anything touches the target. */
export function probeMarkdownLinkReparsePoint(path: string): MarkdownLinkReparseProbe {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR"
      ? { kind: "plain" }
      : { kind: "unknown" };
  }
  if (!stat.isSymbolicLink()) return { kind: "plain" };
  try {
    return { kind: "link", target: readlinkSync(path) };
  } catch {
    return { kind: "unknown" };
  }
}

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
  filesystem: MarkdownLinkFilesystemMetadata = {},
): MarkdownLinkTarget {
  const fs: RequiredMarkdownLinkFilesystemMetadata = {
    driveInfo: filesystem.driveInfo ?? createDefaultMarkdownLinkDriveInfo(),
    reparse: filesystem.reparse ?? probeMarkdownLinkReparsePoint,
  };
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
          : resolveLocalPath(path, base, stat, paths, fs);
      }
      // Frozen: `url.host == nil` marks the pseudo-scheme case — the
      // authority check keeps `https://h/x` from ever reading as a path.
      if (url.host === "") {
        const local = resolveLocalPath(
          decodePathEscapes(stripReferenceSuffix(raw)),
          base,
          stat,
          paths,
          fs,
        );
        if (local.kind === "file") return local;
        if (local.kind === "missing" && (local as InternalMarkdownLinkTarget)[REFUSED_LOCAL] === true) {
          return { kind: "missing" };
        }
      }
      return { kind: "web", url: raw };
    }
  }
  return resolveLocalPath(decodePathEscapes(stripReferenceSuffix(raw)), base, stat, paths, fs);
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
  filesystem: RequiredMarkdownLinkFilesystemMetadata,
): MarkdownLinkTarget {
  let path = expandTilde(rawPath);
  if (/^[a-zA-Z]:(?![\\/])/.test(path)) return refusedMissing();
  // A fragment-only or query-only markdown reference (`#section`,
  // `?download=1`) strips to no local path at all. Recheck empty here:
  // joining an empty relative path would otherwise resolve to the chat
  // directory itself and incorrectly open it.
  if (path === "") return { kind: "missing" };
  if (isNetworkTargetSpelling(path)) return refusedMissing();
  // Drive-form device spellings (`\\?\C:\x`, `\\.\C:\x`) are absolute
  // drive paths — strip the namespace prefix before the rooted check,
  // which would otherwise treat them as driveless.
  const device = stripDriveDevicePrefix(path);
  if (device !== undefined) path = device;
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
  if (isNetworkTargetSpelling(path)) return refusedMissing();
  const physical = resolveLocalPhysicalPath(path, paths, filesystem);
  if (physical === undefined) return refusedMissing();
  path = physical;
  const st = stat(path);
  // A directory hit opens in Explorer regardless of its extension —
  // the exec deny list guards launches, not folders named `tools.com`.
  if (st === "dir") return { kind: "file", path };
  if (isExecutablePath(path)) return refusedMissing();
  if (st === "file") return fileTarget(path);
  const stripped = stripLineColumnSuffix(path, stat, paths, filesystem);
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

function isNetworkTargetSpelling(path: string): boolean {
  const p = path.replace(/\//g, "\\");
  if (/^\\\\[.?]\\UNC\\/i.test(p)) return true;
  if (/^\\\?\?\\UNC\\/i.test(p)) return true;
  if (/^(?:\\\\[.?]\\|\\\?\?\\)?GLOBALROOT\\Device\\(?:Mup|LanmanRedirector)\\/i.test(p)) return true;
  if (/^\\Device\\(?:Mup|LanmanRedirector)\\/i.test(p)) return true;
  return isUncPath(p);
}

function stripDriveDevicePrefix(path: string): string | undefined {
  const device = path.match(/^[\\/]{2}[.?][\\/]([a-zA-Z]:[\\/].*)$/);
  if (device?.[1] !== undefined) return device[1];
  const ntDrive = path.match(/^\\\?\?\\([a-zA-Z]:[\\/].*)$/);
  return ntDrive?.[1];
}

const MAX_LOCAL_LINK_HOPS = 31;

function splitDrivePath(path: string): { root: string; components: string[] } | undefined {
  const match = path.match(/^([a-zA-Z]:)(?:[\\/]+(.*))?$/);
  if (match?.[1] === undefined) return undefined;
  const rest = match[2] ?? "";
  return {
    root: match[1] + "\\",
    components: rest.split(/[\\/]+/).filter((part) => part !== "" && part !== "."),
  };
}

function splitComponentStream(component: string): { host: string; suffix: string } | undefined {
  const colon = component.indexOf(":");
  if (colon <= 0) return undefined;
  return { host: component.slice(0, colon), suffix: component.slice(colon) };
}

function normalizeLinkTarget(
  rawTarget: string,
  parent: string,
  root: string,
  paths: MarkdownLinkPaths,
): string | undefined {
  if (rawTarget === "") return undefined;
  const device = stripDriveDevicePrefix(rawTarget);
  let target = device ?? rawTarget;
  if (isNetworkTargetSpelling(target)) return undefined;
  const objectNamespace = target.replace(/\//g, "\\");
  if (/^\\\?\?\\/i.test(objectNamespace) || /^\\Device\\/i.test(objectNamespace)) {
    return undefined;
  }
  if (/^[a-zA-Z]:[\\/]/.test(target)) return paths.resolve(target);
  if (/^[\\/]/.test(target)) return paths.resolve(root, target);
  return paths.resolve(parent, target);
}

/** Resolve drive substitutions and reparse chains from local metadata only.
 *  Every network-shaped answer is refused before it becomes the next path
 *  to inspect, so neither `lstat`/`readlink` nor the caller's later `stat`
 *  can synchronously touch SMB. The returned canonical local path is what
 *  gets opened, which also keeps a link named like a passive document from
 *  hiding an executable final target. */
function resolveLocalPhysicalPath(
  input: string,
  paths: MarkdownLinkPaths,
  filesystem: RequiredMarkdownLinkFilesystemMetadata,
  hops = 0,
  seen: ReadonlySet<string> = new Set(),
): string | undefined {
  if (hops > MAX_LOCAL_LINK_HOPS) return undefined;
  let path = stripDriveDevicePrefix(input) ?? input;
  if (isNetworkTargetSpelling(path)) return undefined;
  const drive = path.match(/^([a-zA-Z]:)(?:[\\/]|$)/);
  if (drive?.[1] === undefined) {
    // The Windows product only produces drive-absolute local targets. Keep
    // the resolver non-refusing for an injected POSIX path implementation,
    // where these Windows drive/reparse rules do not apply.
    return paths.isAbsolute(path) ? paths.resolve(path) : undefined;
  }
  const driveLetter = drive[1]![0]!.toUpperCase();
  const driveInfo = filesystem.driveInfo(driveLetter);
  if (driveInfo.kind === "remote" || driveInfo.kind === "unknown") return undefined;
  if (driveInfo.kind === "mapped") {
    const target = stripDriveDevicePrefix(driveInfo.target) ?? driveInfo.target;
    if (isNetworkTargetSpelling(target) || !/^[a-zA-Z]:[\\/]/.test(target)) return undefined;
    const rest = path.slice(drive[1]!.length).replace(/^[\\/]+/, "");
    const combined = rest === "" ? target : paths.resolve(target, rest);
    const key = `drive:${driveLetter}:${combined.replace(/\//g, "\\").toLowerCase()}`;
    if (seen.has(key)) return undefined;
    const nextSeen = new Set(seen);
    nextSeen.add(key);
    return resolveLocalPhysicalPath(combined, paths, filesystem, hops + 1, nextSeen);
  }

  const split = splitDrivePath(path);
  if (split === undefined) return undefined;
  let current = split.root;
  for (let index = 0; index < split.components.length; index++) {
    const component = split.components[index]!;
    const stream = splitComponentStream(component);
    const probeComponent = stream?.host ?? component;
    const probePath = paths.resolve(current, probeComponent);
    const probe = filesystem.reparse(probePath);
    if (probe.kind === "unknown") return undefined;
    const next = paths.resolve(current, component);
    if (probe.kind === "plain") {
      current = next;
      continue;
    }
    let target = normalizeLinkTarget(probe.target, current, split.root, paths);
    if (target === undefined) return undefined;
    // A colon suffix on Windows is an NTFS stream/line spelling of the
    // host leaf. Carry it onto the canonical target before recursion;
    // probing `link:stream` itself could follow `link` before its target
    // has been classified.
    if (stream !== undefined) target += stream.suffix;
    const suffix = split.components.slice(index + 1);
    const combined = suffix.length === 0 ? target : paths.resolve(target, ...suffix);
    const key = `link:${combined.replace(/\//g, "\\").toLowerCase()}`;
    if (seen.has(key)) return undefined;
    const nextSeen = new Set(seen);
    nextSeen.add(key);
    return resolveLocalPhysicalPath(combined, paths, filesystem, hops + 1, nextSeen);
  }
  return current;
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
  paths: MarkdownLinkPaths,
  filesystem: RequiredMarkdownLinkFilesystemMetadata,
): string | undefined {
  const firstRaw = stripPositiveTrailingNumber(path);
  if (firstRaw === undefined) return undefined;
  const first = resolveLocalPhysicalPath(firstRaw, paths, filesystem);
  if (first !== undefined && stat(first) === "file") return first;
  const secondRaw = stripPositiveTrailingNumber(firstRaw);
  if (secondRaw === undefined) return undefined;
  const second = resolveLocalPhysicalPath(secondRaw, paths, filesystem);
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
