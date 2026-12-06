// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-11-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-31 local-file chat links: frozen MarkdownLinkTarget semantics —
// web vs existing-file vs missing, base-joined relatives, ~ expansion,
// file: URLs, the pseudo-scheme (Foo.ts:12) file-first rule, and the
// :line[:column] strip that only lands on an existing file.

import { describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join as hostJoin, win32 } from "node:path";
import {
  parseWindowsNetUseMappings,
  parseWindowsSubstMappings,
  probeMarkdownLinkReparsePoint,
  resolveMarkdownLinkTarget,
  type MarkdownLinkFilesystemMetadata,
  type MarkdownLinkReparseProbe,
  type MarkdownLinkStat,
} from "../src/main/markdownLinkTarget";

const BASE = "C:\\work\\proj";

/** Map-backed stat: entries name files, `dir/` prefixes name dirs. */
function statWith(files: string[], dirs: string[] = []) {
  const fileSet = new Set(files.map((p) => p.toLowerCase()));
  const dirSet = new Set(dirs.map((p) => p.toLowerCase()));
  return (p: string): MarkdownLinkStat => {
    const k = p.toLowerCase();
    if (fileSet.has(k)) return "file";
    if (dirSet.has(k)) return "dir";
    return "none";
  };
}

// win32 semantics on every host — the app is a Windows app and the
// resolver's outputs are win32 paths (matches hydraNonGit's precedent).
// Production defaults to the host's node:path; the suite injects win32
// explicitly so it runs identically on any CI host.
const resolve = (
  href: string,
  base: string | undefined,
  stat: (p: string) => MarkdownLinkStat,
  filesystem?: MarkdownLinkFilesystemMetadata,
) => resolveMarkdownLinkTarget(href, base, stat, win32, filesystem);
const abs = (rel: string) => win32.resolve(BASE, rel);
const home = (...rest: string[]) => win32.resolve(homedir(), ...rest);

function metadataWithLinks(
  links: Record<string, string>,
  driveInfo: NonNullable<MarkdownLinkFilesystemMetadata["driveInfo"]> = () => ({ kind: "local" }),
): MarkdownLinkFilesystemMetadata {
  const canon = (path: string) => path.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase();
  const byPath = new Map(Object.entries(links).map(([path, target]) => [canon(path), target]));
  return {
    driveInfo,
    reparse: (path): MarkdownLinkReparseProbe => {
      const target = byPath.get(canon(path));
      return target === undefined ? { kind: "plain" } : { kind: "link", target };
    },
  };
}

describe("resolveMarkdownLinkTarget (P2-31, frozen MarkdownLinkTarget)", () => {
  it("opens an existing relative file against the chat directory", () => {
    const stat = statWith([abs("out\\report.pdf")]);
    expect(resolve("out/report.pdf", BASE, stat)).toEqual({
      kind: "file",
      path: abs("out\\report.pdf"),
    });
  });

  it("understands :line and :line:column only when the base file exists", () => {
    const stat = statWith([abs("src\\Foo.ts"), abs("src\\Has.txt")]);
    // Foo.ts exists -> the file opens, not the missing Foo.ts:12.
    expect(resolve("src/Foo.ts:12", BASE, stat)).toEqual({
      kind: "file",
      path: abs("src\\Foo.ts"),
      openMode: "reveal",
    });
    // :12:5 — the second strip lands on the real file.
    expect(resolve("src/Foo.ts:12:5", BASE, stat)).toEqual({
      kind: "file",
      path: abs("src\\Foo.ts"),
      openMode: "reveal",
    });
    // `Has.txt:12` exists literally? It does not — the strip still wins.
    expect(
      resolve("src/Has.txt:12", BASE, statWith([abs("src\\Has.txt")])),
    ).toEqual({ kind: "file", path: abs("src\\Has.txt") });
  });

  it("does not strip a line suffix onto a directory or a missing file", () => {
    const stat = statWith([], [abs("src\\Dir")]);
    // `src/Dir:5` — the strip candidate is a directory: not a file open.
    expect(resolve("src/Dir:5", BASE, stat)).toEqual({
      kind: "missing",
    });
    // `no/such.ts:9` — nothing exists at any strip level.
    expect(resolve("no/such.ts:9", BASE, stat)).toEqual({
      kind: "missing",
    });
    // On Windows a numeric suffix is still an NTFS stream spelling, not
    // a plain literal filename: reveal its host object rather than the
    // unselectable `file:12` path.
    expect(
      resolve(
        "src/Foo.ts:12",
        BASE,
        statWith([abs("src\\Foo.ts:12")]),
      ),
    ).toEqual({
      kind: "file",
      path: abs("src\\Foo.ts"),
      openMode: "reveal",
    });
  });

  it("keeps web URLs web — a scheme with a host never reads as a path", () => {
    const stat = statWith([abs("https:")]);
    expect(resolve("https://ex.com/a", BASE, stat)).toEqual({
      kind: "web",
      url: "https://ex.com/a",
    });
  });

  it("lets a pseudo-scheme local path win when the file exists", () => {
    // `Foo.ts:12` parses with scheme `foo.ts` and no host: frozen tries
    // the raw string as a file first.
    const stat = statWith([abs("Foo.ts")]);
    expect(resolve("Foo.ts:12", BASE, stat)).toEqual({
      kind: "file",
      path: abs("Foo.ts"),
      openMode: "reveal",
    });
    // Nothing named like it: the same shape falls back to web.
    expect(
      resolve("other.ts:12", BASE, statWith([])),
    ).toEqual({ kind: "web", url: "other.ts:12" });
  });

  it("resolves file: URLs to local paths", () => {
    const f = "C:\\work\\proj\\a.txt";
    expect(
      resolve("file:///C:/work/proj/a.txt", BASE, statWith([f])),
    ).toEqual({ kind: "file", path: f });
    // A UNC host maps to a share path — refused outright (missing),
    // never statted and never opened.
    expect(
      resolve(
        "file://nas/share/x.txt",
        BASE,
        statWith(["\\\\nas\\share\\x.txt"]),
      ),
    ).toEqual({ kind: "missing" });
    // A malformed percent-escape is a bad file URL — quiet beep, not a throw.
    expect(resolve("file:///C:/work/%E0%A4%A", BASE, statWith([]))).toEqual({
      kind: "missing",
    });
  });

  it("treats drive-letter and UNC prefixes as paths, not schemes", () => {
    const f = "D:\\docs\\a.txt";
    expect(resolve(f, BASE, statWith([f]))).toEqual({
      kind: "file",
      path: f,
    });
    const u = "\\\\nas\\share\\y.md";
    expect(resolve(u, BASE, statWith([u]))).toEqual({ kind: "missing" });
    // A missing drive path is missing, not web.
    expect(
      resolve("D:\\docs\\gone.txt", BASE, statWith([])),
    ).toEqual({ kind: "missing" });
  });

  it("device-namespace UNC spellings skip stat; drive forms still stat", () => {
    const stat = vi.fn((_p: string): MarkdownLinkStat => "none");
    // \\?\UNC\… and \\?\GLOBALROOT\… spell SMB paths in the device
    // namespace — refused like every other UNC form, unstatted.
    for (const p of [
      "\\\\?\\UNC\\nas\\share\\x.txt",
      "\\\\?\\GLOBALROOT\\Device\\Mup\\nas\\share\\x.txt",
    ]) {
      expect(resolve(p, BASE, stat)).toEqual({ kind: "missing" });
    }
    expect(stat).not.toHaveBeenCalled();
    // Drive-form device spellings stay local: the \\?\ prefix strips to
    // the drive-absolute form and that path stats/opens.
    const device = "\\\\?\\C:\\work\\proj\\a.txt";
    const stripped = "C:\\work\\proj\\a.txt";
    expect(resolve(device, BASE, statWith([stripped]))).toEqual({
      kind: "file",
      path: stripped,
    });
    // With no base they still resolve — they are absolute, not
    // driveless-rooted (a bare `\x` rightly goes missing here).
    expect(resolve("\\\\.\\C:\\work\\proj\\a.txt", undefined, statWith([stripped]))).toEqual({
      kind: "file",
      path: stripped,
    });
    expect(resolve("//?/C:/work/proj/a.txt", undefined, statWith([stripped]))).toEqual({
      kind: "file",
      path: stripped,
    });
    expect(resolve("\\x", undefined, statWith([]))).toEqual({
      kind: "missing",
    });
  });

  it("marks interpreter and unknown files for non-executing reveal", () => {
    for (const name of ["script.py", "script.pyw", "Foo.ts", "no-extension"]) {
      expect(resolve(name, BASE, statWith([abs(name)]))).toEqual({
        kind: "file",
        path: abs(name),
        openMode: "reveal",
      });
    }
    expect(resolve("notes.txt", BASE, statWith([abs("notes.txt")]))).toEqual({
      kind: "file",
      path: abs("notes.txt"),
    });
  });

  it("ignores query and fragment suffixes on local file references", () => {
    const pdf = abs("out\\report.pdf");
    expect(resolve("out/report.pdf#page=2", BASE, statWith([pdf]))).toEqual({
      kind: "file",
      path: pdf,
    });
    expect(resolve("out/report.pdf?download=1", BASE, statWith([pdf]))).toEqual({
      kind: "file",
      path: pdf,
    });
    const foo = abs("Foo.ts");
    expect(resolve("Foo.ts:12#L3", BASE, statWith([foo]))).toEqual({
      kind: "file",
      path: foo,
      openMode: "reveal",
    });
    // Percent-encoding still names a literal # in the filename.
    const hash = abs("a#b.txt");
    expect(resolve("a%23b.txt", BASE, statWith([hash]))).toEqual({
      kind: "file",
      path: hash,
    });
  });

  it("treats query-only and fragment-only references as missing, never as the chat directory", () => {
    const stat = vi.fn((_p: string): MarkdownLinkStat => "dir");
    for (const href of ["#section", "?download=1", "#", "?"]) {
      expect(resolve(href, BASE, stat), href).toEqual({ kind: "missing" });
    }
    expect(stat).not.toHaveBeenCalled();
  });

  it("reveals the host file for an NTFS stream spelling", () => {
    const stream = abs("notes.txt:stream");
    const host = abs("notes.txt");
    expect(resolve("notes.txt:stream", BASE, statWith([stream]))).toEqual({
      kind: "file",
      path: host,
      openMode: "reveal",
    });
  });

  it("refuses ambiguous drive-relative input", () => {
    const stat = vi.fn(statWith([abs("C:notes.txt")]));
    for (const href of [
      "C:notes.txt",
      "C%3Anotes.txt",
      "%43%3Anotes.txt",
      "file:///C%3Anotes.txt",
    ]) {
      expect(resolve(href, BASE, stat), href).toEqual({ kind: "missing" });
    }
    expect(stat).not.toHaveBeenCalled();
  });

  it("decodes percent escapes on non-file: local paths (frozen removingPercentEncoding)", () => {
    const spaced = abs("my dir\\a b.txt");
    expect(
      resolve("my%20dir/a%20b.txt", BASE, statWith([spaced])),
    ).toEqual({ kind: "file", path: spaced });
    // A multi-byte UTF-8 run decodes as one sequence.
    const zh = abs("中\\文.txt");
    expect(
      resolve("%E4%B8%AD/%E6%96%87.txt", BASE, statWith([zh])),
    ).toEqual({ kind: "file", path: zh });
    // A stray % that is not an escape stays literal.
    const literal = abs("a%b.txt");
    expect(resolve("a%b.txt", BASE, statWith([literal]))).toEqual({
      kind: "file",
      path: literal,
    });
    const drive = "C:\\work\\proj\\notes.txt";
    expect(
      resolve("C%3A%5Cwork%5Cproj%5Cnotes.txt", BASE, statWith([drive])),
    ).toEqual({ kind: "file", path: drive });
  });

  it("opens a directory whose name carries an executable extension", () => {
    const d = abs("tools.com");
    expect(resolve("tools.com", BASE, statWith([], [d]))).toEqual({
      kind: "file",
      path: d,
    });
  });

  it("expands ~ and refuses a relative path with no base", () => {
    const f = home("docs", "a.txt");
    expect(resolve("~/docs/a.txt", BASE, statWith([f]))).toEqual(
      { kind: "file", path: f },
    );
    expect(
      resolve("out/report.pdf", undefined, statWith([])),
    ).toEqual({ kind: "missing" });
  });

  it("opens an existing directory like a file (frozen fileExists)", () => {
    const d = abs("docs");
    expect(
      resolve("docs", BASE, statWith([], [d])),
    ).toEqual({ kind: "file", path: d });
  });

  it("refuses every UNC spelling — never statted, never opened", () => {
    // The gate's security finding: statSync on `\\host\…` would block
    // the main process on SMB, and shell.openPath on it leaks NTLM
    // credentials and can execute a remote share's files — every
    // network-shaped spelling resolves to a quiet missing beep.
    let statCalls = 0;
    const stat = (p: string): MarkdownLinkStat => {
      statCalls++;
      return "none";
    };
    for (const href of [
      "\\\\nas\\share\\y.md",
      "//nas/share/y.md",
      "file://nas/share/y.md",
      "\\\\nas\\share\\f.ts:10",
    ]) {
      statCalls = 0;
      expect(resolve(href, BASE, stat)).toEqual({ kind: "missing" });
      expect(statCalls, href).toBe(0);
    }
  });

  it("refuses executable and shortcut extensions even when the file exists", () => {
    // A disguised markdown link must never hand a launcher to
    // shell.openPath — every executable form beeps like a missing path.
    const stat = vi.fn((_p: string): MarkdownLinkStat => "file");
    for (const href of [
      abs("tools\\run.exe"),
      abs("tools\\do.BAT"),
      abs("tools\\pwn.scr"),
      abs("tools\\go.lnk"),
      abs("tools\\x.url"),
      abs("tools\\reg.reg"),
      // Stock open verbs that RUN: .js/.jse go to wscript, .chm to
      // hh.exe shortcut items, .jar/.ps1 wherever the association runs.
      abs("tools\\s.js"),
      abs("tools\\s.jse"),
      abs("tools\\h.chm"),
      abs("tools\\a.jar"),
      abs("tools\\p.ps1"),
    ]) {
      expect(resolve(href, BASE, stat)).toEqual({ kind: "missing" });
    }
    // A `run.exe:12` strip target is refused the same way.
    const stat2 = statWith([abs("tools\\run.exe")]);
    expect(resolve("tools/run.exe:12", BASE, stat2)).toEqual({ kind: "missing" });
    // Ordinary files and directories still open.
    const doc = abs("docs\\a.txt");
    expect(resolve("docs/a.txt", BASE, statWith([doc]))).toEqual({
      kind: "file",
      path: doc,
    });
  });

  it("classifies Windows canonical executable spellings before opening", () => {
    // The filesystem and ShellExecute both canonicalize trailing ASCII
    // dots/spaces, and an NTFS stream suffix still targets the host file.
    // Those spellings must hit the same deny list as the plain `.exe` —
    // otherwise `run.exe.` or `run.exe::$DATA` would launch when clicked.
    const stat = vi.fn((_p: string): MarkdownLinkStat => "file");
    for (const href of [
      "tools/run.exe.",
      "tools/run.exe ",
      "tools/run.exe%20",
      "tools/run.exe::$DATA",
      "tools/run.exe:payload",
      "tools/notes.txt:run.exe",
      "tools/run.exe:12",
    ]) {
      expect(resolve(href, BASE, stat), href).toEqual({ kind: "missing" });
    }
  });

  it.runIf(process.platform === "win32")("classifies trailing-dot and ADS spellings on the real Windows filesystem", () => {
    const dir = mkdtempSync(hostJoin(tmpdir(), "tivano-link-canon-"));
    try {
      const exe = hostJoin(dir, "run.exe");
      const note = hostJoin(dir, "notes.txt");
      writeFileSync(exe, "MZ");
      writeFileSync(note, "synthetic");
      writeFileSync(`${note}:stream`, "synthetic stream");
      const stat = (p: string): MarkdownLinkStat => {
        try {
          return statSync(p).isDirectory() ? "dir" : "file";
        } catch {
          return "none";
        }
      };
      for (const href of ["run.exe.", "run.exe%20"]) {
        expect(resolve(href, dir, stat), href).toEqual({ kind: "missing" });
      }
      expect(resolve("notes.txt:stream", dir, stat)).toEqual({
        kind: "file",
        path: note,
        openMode: "reveal",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves a driveless rooted path on the BASE's drive", () => {
    // `\x`/`/x` count as absolute on win32 — without the base anchor
    // they would resolve against the process cwd's drive. The base
    // lends its DRIVE root: `\docs` means `<drive>:\docs`, not
    // `<base>\docs`.
    const f = "C:\\docs\\a.txt";
    expect(resolve("\\docs\\a.txt", "C:\\work\\proj", statWith([f]))).toEqual({
      kind: "file",
      path: f,
    });
    const g = "D:\\docs\\b.txt";
    expect(resolve("\\docs\\b.txt", "D:\\work\\proj", statWith([g]))).toEqual({
      kind: "file",
      path: g,
    });
    // No base → no drive to anchor on: missing, not cwd.
    expect(resolve("\\docs\\a.txt", undefined, statWith([]))).toEqual({
      kind: "missing",
    });
  });

  it("still stats the local device namespace (\\\\?\\ and \\\\.\\)", () => {
    // The device prefix strips to the drive-absolute form; that path
    // is what stats and opens.
    const stripped = "C:\\work\\proj\\dev.txt";
    for (const f of [
      "\\\\?\\C:\\work\\proj\\dev.txt",
      "\\\\.\\C:\\work\\proj\\dev.txt",
    ]) {
      expect(resolve(f, BASE, statWith([stripped]))).toEqual({
        kind: "file",
        path: stripped,
      });
    }
  });

  it("beeps on empty and whitespace-only input", () => {
    const stat = statWith([abs("a.txt")]);
    expect(resolve("", BASE, stat)).toEqual({
      kind: "missing",
    });
    expect(resolve("   ", BASE, stat)).toEqual({
      kind: "missing",
    });
  });

  it("parses Windows drive-mapping command output without touching a drive", () => {
    const net = parseWindowsNetUseMappings(
      "New connections will be remembered.\r\n" +
        "OK           Z:      \\\\nas\\share Microsoft Windows Network\r\n",
    );
    expect(net.get("Z")?.target).toBe("\\\\nas\\share");
    expect(net.get("Z")?.remote).toBe(true);
    const provider = parseWindowsNetUseMappings("OK  W:  https://files.example/dav\r\n");
    expect(provider.get("W")?.remote).toBe(true);
    const subst = parseWindowsSubstMappings(
      "X:\\: => C:\\local\\seed\r\nY:\\: => \\\\nas\\share with space\r\n",
    );
    expect(subst.get("X")).toEqual({ target: "C:\\local\\seed", remote: false });
    expect(subst.get("Y")?.remote).toBe(true);
  });

  it("refuses a network-backed mapped drive before stat or reparse inspection", () => {
    const stat = vi.fn((_p: string): MarkdownLinkStat => "file");
    const reparse = vi.fn((_p: string): MarkdownLinkReparseProbe => ({ kind: "plain" }));
    const metadata: MarkdownLinkFilesystemMetadata = {
      driveInfo: (drive) => drive.toUpperCase() === "Z" ? { kind: "remote" } : { kind: "local" },
      reparse,
    };
    expect(resolve("Z:\\share\\report.pdf", undefined, stat, metadata)).toEqual({ kind: "missing" });
    expect(stat).not.toHaveBeenCalled();
    expect(reparse).not.toHaveBeenCalled();
  });

  it("refuses a drive substitution whose target is a UNC share before touching it", () => {
    const stat = vi.fn((_p: string): MarkdownLinkStat => "file");
    const reparse = vi.fn((_p: string): MarkdownLinkReparseProbe => ({ kind: "plain" }));
    const metadata: MarkdownLinkFilesystemMetadata = {
      driveInfo: (drive) => drive.toUpperCase() === "Y"
        ? { kind: "mapped", target: "\\\\nas\\share" }
        : { kind: "local" },
      reparse,
    };
    expect(resolve("Y:\\docs\\report.pdf", undefined, stat, metadata)).toEqual({ kind: "missing" });
    expect(stat).not.toHaveBeenCalled();
    expect(reparse).not.toHaveBeenCalled();
  });

  it("preserves a drive substitution whose chain ends on a local fixed drive", () => {
    const target = "C:\\local\\seed\\docs\\report.pdf";
    const metadata = metadataWithLinks({}, (drive) => drive.toUpperCase() === "X"
      ? { kind: "mapped", target: "C:\\local\\seed" }
      : { kind: "local" });
    expect(resolve("X:\\docs\\report.pdf", undefined, statWith([target]), metadata)).toEqual({
      kind: "file",
      path: target,
    });
  });

  it("refuses a reparse chain whose final target is network-shaped before stat", () => {
    const stat = vi.fn((_p: string): MarkdownLinkStat => "file");
    const metadata = metadataWithLinks({
      [abs("linked-report.pdf")]: "\\\\nas\\share\\report.pdf",
    });
    expect(resolve("linked-report.pdf", BASE, stat, metadata)).toEqual({ kind: "missing" });
    expect(stat).not.toHaveBeenCalled();
  });

  it("probes the host leaf before stat when a stream or line suffix hides a network link", () => {
    const stat = vi.fn((_p: string): MarkdownLinkStat => "file");
    const metadata = metadataWithLinks({
      [abs("linked.txt")]: "\\\\nas\\share\\linked.txt",
    });
    expect(resolve("linked.txt:12", BASE, stat, metadata)).toEqual({ kind: "missing" });
    expect(resolve("linked.txt:stream", BASE, stat, metadata)).toEqual({ kind: "missing" });
    expect(stat).not.toHaveBeenCalled();
  });

  it("opens the canonical local target of a chained reparse point", () => {
    const second = "C:\\work\\elsewhere\\second.pdf";
    const final = "C:\\work\\real\\report.pdf";
    const metadata = metadataWithLinks({
      [abs("first.pdf")]: second,
      [second]: final,
    });
    expect(resolve("first.pdf", BASE, statWith([final]), metadata)).toEqual({
      kind: "file",
      path: final,
    });
  });

  it("resolves a line suffix through the reparse target, not the link spelling", () => {
    const target = "C:\\work\\real\\Foo.ts";
    const metadata = metadataWithLinks({
      [abs("Foo.ts")]: target,
    });
    expect(resolve("Foo.ts:12", BASE, statWith([target]), metadata)).toEqual({
      kind: "file",
      path: target,
      openMode: "reveal",
    });
  });

  it("fails closed when drive or reparse metadata is unknown", () => {
    const stat = vi.fn((_p: string): MarkdownLinkStat => "file");
    const unknownDrive = metadataWithLinks({}, () => ({ kind: "unknown" }));
    expect(resolve("C:\\work\\proj\\a.txt", undefined, stat, unknownDrive)).toEqual({ kind: "missing" });
    const unknownReparse: MarkdownLinkFilesystemMetadata = {
      driveInfo: () => ({ kind: "local" }),
      reparse: () => ({ kind: "unknown" }),
    };
    expect(resolve("C:\\work\\proj\\a.txt", undefined, stat, unknownReparse)).toEqual({ kind: "missing" });
    expect(stat).not.toHaveBeenCalled();
  });

  it("refuses reparse loops instead of recursing or opening them", () => {
    const stat = vi.fn((_p: string): MarkdownLinkStat => "file");
    const a = abs("a.txt");
    const b = abs("b.txt");
    const metadata = metadataWithLinks({ [a]: b, [b]: a });
    expect(resolve("a.txt", BASE, stat, metadata)).toEqual({ kind: "missing" });
    expect(stat).not.toHaveBeenCalled();
  });

  it.runIf(process.platform === "win32")("uses real junction metadata without following the target first", () => {
    const dir = mkdtempSync(hostJoin(tmpdir(), "tivano-link-junction-"));
    try {
      const targetDir = hostJoin(dir, "target");
      const target = hostJoin(targetDir, "a.txt");
      mkdirSync(targetDir);
      writeFileSync(target, "synthetic");
      symlinkSync(targetDir, hostJoin(dir, "junction"), "junction");
      const stat = (p: string): MarkdownLinkStat => {
        try {
          return statSync(p).isDirectory() ? "dir" : "file";
        } catch {
          return "none";
        }
      };
      const metadata: MarkdownLinkFilesystemMetadata = {
        driveInfo: () => ({ kind: "local" }),
        reparse: probeMarkdownLinkReparsePoint,
      };
      expect(resolve(hostJoin(dir, "junction", "a.txt"), undefined, stat, metadata)).toEqual({
        kind: "file",
        path: target,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
