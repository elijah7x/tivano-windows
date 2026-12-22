// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Copyright (C) 2026 Tivano Windows contributors.
//
// Ported from Tivano for macOS v3.4.0:
// - Tivano/Services/Git/DiffParser.swift

export type DiffLineKind = "context" | "addition" | "deletion" | "note";

export interface DiffLine {
  id: number;
  kind: DiffLineKind;
  text: string;
  oldNumber?: number;
  newNumber?: number;
}

export interface DiffHunk {
  id: number;
  header: string;
  lines: DiffLine[];
}

export type DiffFileChange = "added" | "deleted" | "modified" | "renamed";

/** One file inside a unified diff, translated from the Swift DiffFile value. */
export class DiffFile {
  readonly path: string;
  readonly oldPath: string | undefined;
  readonly change: DiffFileChange;
  readonly isBinary: boolean;
  readonly hunks: DiffHunk[];
  readonly reportedAdditions: number | undefined;
  readonly reportedDeletions: number | undefined;
  readonly revision: number;
  readonly deferredPatch: string | undefined;
  readonly deferredLineCount: number;

  constructor(init: {
    path: string;
    oldPath?: string | undefined;
    change: DiffFileChange;
    isBinary?: boolean;
    hunks?: DiffHunk[];
    reportedAdditions?: number | undefined;
    reportedDeletions?: number | undefined;
    revision?: number;
    deferredPatch?: string | undefined;
    deferredLineCount?: number;
  }) {
    this.path = init.path;
    this.oldPath = init.oldPath;
    this.change = init.change;
    this.isBinary = init.isBinary ?? false;
    this.hunks = init.hunks ?? [];
    this.reportedAdditions = init.reportedAdditions;
    this.reportedDeletions = init.reportedDeletions;
    this.revision = init.revision ?? 0;
    this.deferredPatch = init.deferredPatch;
    this.deferredLineCount = init.deferredLineCount ?? 0;
  }

  get isDeferred(): boolean {
    return this.deferredPatch !== undefined;
  }

  get additions(): number {
    return this.reportedAdditions ?? this.hunks.reduce(
      (sum, hunk) => sum + hunk.lines.filter((line) => line.kind === "addition").length,
      0,
    );
  }

  get deletions(): number {
    return this.reportedDeletions ?? this.hunks.reduce(
      (sum, hunk) => sum + hunk.lines.filter((line) => line.kind === "deletion").length,
      0,
    );
  }

  get name(): string {
    return this.path.slice(this.path.lastIndexOf("/") + 1);
  }

  get directory(): string {
    const slash = this.path.lastIndexOf("/");
    return slash < 0 ? "" : this.path.slice(0, slash + 1);
  }
}

const MAX_HUNK_BYTES = 1_048_576;
const MAX_HUNK_LINES = 20_000;
const encoder = new TextEncoder();

function byteLength(text: string): number {
  return encoder.encode(text).length;
}

function combineHash(hash: number, text: string): number {
  // Swift's Hasher is per-process random. This port needs only an in-process
  // invalidation token, so FNV-1a plays the same cheap combining role.
  let out = hash >>> 0;
  for (let index = 0; index < text.length; index += 1) {
    out ^= text.charCodeAt(index);
    out = Math.imul(out, 16777619) >>> 0;
  }
  return out >>> 0;
}

function stripPrefix(path: string): string {
  let value = path;
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    value = value.slice(1, -1);
  }
  if (value.startsWith("a/") || value.startsWith("b/")) value = value.slice(2);
  return value;
}

function headerPath(line: string): string {
  const rest = line.slice("diff --git ".length);
  const marker = rest.lastIndexOf(" b/");
  if (marker >= 0) return rest.slice(marker + " b/".length);
  return stripPrefix(rest);
}

function hunkStarts(header: string): { old: number; new: number } {
  const parts = header.split(/\s+/u);
  const start = (token: string | undefined): number => {
    if (!token) return 1;
    const digits = token.slice(1).split(",")[0] ?? "1";
    const parsed = Number(digits);
    return Number.isFinite(parsed) ? parsed : 1;
  };
  return {
    old: start(parts.find((part) => part.startsWith("-"))),
    new: start(parts.find((part) => part.startsWith("+"))),
  };
}

interface FileState {
  path: string;
  oldPath?: string | undefined;
  change: DiffFileChange;
  isBinary: boolean;
  hunks: DiffHunk[];
}

/**
 * Parse `git diff` output with the Swift parser's line-oriented state machine.
 * Lines split at LF lose one CR immediately before that LF, so CRLF files do
 * not render stray carriage-return glyphs while their text remains unchanged.
 */
export function parseDiff(patch: string, limitsSize = true): DiffFile[] {
  const files: DiffFile[] = [];
  let current: FileState | null = null;
  let hunk: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;
  let lineID = 0;
  let contentHash = 2166136261;
  let fileStart = 0;
  let inHunk = false;
  let deferred = false;
  let hunkBytes = 0;
  let hunkLines = 0;
  let additions = 0;
  let deletions = 0;

  const closeHunk = () => {
    if (hunk && current) current.hunks.push(hunk);
    hunk = null;
  };

  const closeFile = (end: number) => {
    closeHunk();
    if (current) {
      let revision = contentHash;
      let hunks = current.hunks;
      let deferredPatch: string | undefined;
      let deferredLineCount = 0;
      if (deferred) {
        hunks = [];
        deferredPatch = patch.slice(fileStart, end);
        revision = combineHash(2166136261, deferredPatch);
        deferredLineCount = hunkLines;
      }
      files.push(new DiffFile({
        path: current.path,
        oldPath: current.oldPath,
        change: current.change,
        isBinary: current.isBinary,
        hunks,
        revision,
        reportedAdditions: additions,
        reportedDeletions: deletions,
        deferredPatch,
        deferredLineCount,
      }));
    }
    contentHash = 2166136261;
    current = null;
    inHunk = false;
    deferred = false;
    hunkBytes = 0;
    hunkLines = 0;
    additions = 0;
    deletions = 0;
  };

  let cursor = 0;
  while (cursor < patch.length) {
    const start = cursor;
    const newline = patch.indexOf("\n", cursor);
    const end = newline < 0 ? patch.length : newline;
    cursor = newline < 0 ? end : end + 1;
    const lineEnd = start < end && patch.charCodeAt(end - 1) === 13 ? end - 1 : end;
    const line = patch.slice(start, lineEnd);
    const rawLine = patch.slice(start, newline < 0 ? end : end + 1);

    if (line.startsWith("diff --git ")) {
      closeFile(start);
      fileStart = start;
      contentHash = combineHash(contentHash, line);
      current = { path: headerPath(line), change: "modified", isBinary: false, hunks: [] };
      continue;
    }
    if (!current) continue;
    contentHash = combineHash(contentHash, line);

    const isHunkHeader = line.startsWith("@@");
    if (inHunk || isHunkHeader) {
      hunkBytes += byteLength(rawLine);
      if (!isHunkHeader) {
        hunkLines += 1;
        if (line.startsWith("+")) additions += 1;
        if (line.startsWith("-")) deletions += 1;
      }
      if (limitsSize && !deferred && (hunkBytes > MAX_HUNK_BYTES || hunkLines > MAX_HUNK_LINES)) {
        deferred = true;
        hunk = null;
        current.hunks = [];
      }
    }

    if (!inHunk || isHunkHeader) {
      if (line.startsWith("new file mode")) {
        current.change = "added";
      } else if (line.startsWith("deleted file mode")) {
        current.change = "deleted";
      } else if (line.startsWith("rename from ")) {
        current.change = "renamed";
        current.oldPath = line.slice("rename from ".length);
      } else if (line.startsWith("rename to ")) {
        current.change = "renamed";
        current.path = line.slice("rename to ".length);
      } else if (line.startsWith("Binary files") || line.startsWith("GIT binary patch")) {
        current.isBinary = true;
      } else if (line.startsWith("--- ")) {
        if (line === "--- /dev/null") current.change = "added";
      } else if (line.startsWith("+++ ")) {
        if (line === "+++ /dev/null") current.change = "deleted";
        else current.path = stripPrefix(line.slice(4));
      } else if (isHunkHeader) {
        inHunk = true;
        if (!deferred) {
          closeHunk();
          const numbers = hunkStarts(line);
          oldLine = numbers.old;
          newLine = numbers.new;
          lineID += 1;
          hunk = { id: lineID, header: line, lines: [] };
        }
      }
      continue;
    }

    if (deferred) continue;
    lineID += 1;
    if (line.startsWith("+")) {
      hunk?.lines.push({ id: lineID, kind: "addition", text: line.slice(1), newNumber: newLine });
      newLine += 1;
    } else if (line.startsWith("-")) {
      hunk?.lines.push({ id: lineID, kind: "deletion", text: line.slice(1), oldNumber: oldLine });
      oldLine += 1;
    } else if (line.startsWith("\\")) {
      hunk?.lines.push({ id: lineID, kind: "note", text: line.slice(2) });
    } else if (line.startsWith(" ") || line === "") {
      if (line === "" && end === patch.length) continue;
      hunk?.lines.push({
        id: lineID,
        kind: "context",
        text: line.slice(1),
        oldNumber: oldLine,
        newNumber: newLine,
      });
      oldLine += 1;
      newLine += 1;
    }
  }
  closeFile(patch.length);
  return files;
}

/** Parse bare hunks, such as a provider's per-file diff, for a known path. */
export function parseDiffHunks(text: string, path: string): DiffFile {
  const body = text.startsWith("diff --git") ? text : `diff --git a/${path} b/${path}\n${text}`;
  const file = parseDiff(body)[0] ?? new DiffFile({ path, change: "modified" });
  return new DiffFile({
    path,
    oldPath: file.oldPath,
    change: file.change,
    isBinary: file.isBinary,
    hunks: file.hunks,
    revision: file.revision,
    reportedAdditions: file.reportedAdditions,
    reportedDeletions: file.reportedDeletions,
    deferredPatch: file.deferredPatch,
    deferredLineCount: file.deferredLineCount,
  });
}

/** Remove exactly the CR bytes DiffParser removes when LF terminates a line. */
export function stripDiffCarriageReturns(text: string): string {
  const lines = text.split("\n");
  return lines
    .map((line, index) => (index < lines.length - 1 && line.endsWith("\r") ? line.slice(0, -1) : line))
    .join("\n");
}

/** Addition/deletion counts from exactly the same hunk lines the renderer paints. */
export function diffPatchCounts(text: string, path: string): { additions: number; deletions: number } {
  const parsed = parseDiffHunks(text, path);
  return { additions: parsed.additions, deletions: parsed.deletions };
}
