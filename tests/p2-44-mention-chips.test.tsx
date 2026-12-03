// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-01.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-44 inline composer file-mention chips:
//   - token extraction, space-containing paths, boundary and traversal guards
//   - Windows (path.win32) and POSIX (path.posix) safe relative resolution
//   - IPC mention:resolve schema validation
//   - label disambiguation and icon kinds
//   - atomic Backspace, Delete, Undo/Redo, Paste, Copy serialization, and Send
//   - MentionChip, MentionEditor, and Composer component rendering in en + zh-Hans

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { DOMImplementation } from "@xmldom/xmldom";
import { afterEach, describe, expect, it } from "vitest";
import {
  EMPTY_MENTION_HISTORY,
  applyMentionBackspace,
  applyMentionDelete,
  applyMentionPaste,
  collectMentionCandidates,
  disambiguateMentionLabels,
  extractMentionTokens,
  mentionEndsAt,
  mentionIconKind,
  mentionOccurrencesForResolved,
  mentionQueryAt,
  normalizeMentionCandidate,
  pushMentionHistory,
  redoMentionHistory,
  serializeMentionSegments,
  shiftMentionOccurrences,
  shiftMentionOccurrencesAcrossEdit,
  shiftResolvedMentionOccurrences,
  splitMentionSegments,
  undoMentionHistory,
} from "../src/shared/fileMention";
import { requestValidators } from "../src/shared/ipc";
import { ValidationError } from "../src/shared/validate";
import { FileIndexService } from "../src/main/fileIndex";
import { LanguageContext } from "../src/renderer/locale";
import { translate } from "../src/renderer/i18n";
import { MentionChip, createMentionChipElement } from "../src/renderer/components/MentionChip";
import {
  MentionEditor,
  domPointToModelOffset,
  getMentionModelSelection,
  modelOffsetToDomPoint,
  serializeMentionDom,
  serializeMentionDomWithOccurrences,
  serializeMentionSelection,
} from "../src/renderer/components/MentionEditor";
import { Composer } from "../src/renderer/components/Composer";
import { clientStore, type TivanoApi } from "../src/renderer/client";
import type { ChatThread } from "../src/shared/types";

const dirs: string[] = [];
function mkTempWorkspace(): string {
  const d = mkdtempSync(join(tmpdir(), "tivano-p244-"));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function stubThread(id: string): ChatThread {
  return {
    id,
    projectId: null,
    title: "P2-44 test",
    createdAt: 1,
    updatedAt: 1,
    messages: [],
    turn: null,
    sessionGrants: [],
  };
}

type GlobalDomSlots = {
  window?: unknown;
  document?: unknown;
  IS_REACT_ACT_ENVIRONMENT?: boolean;
  requestAnimationFrame?: unknown;
  cancelAnimationFrame?: unknown;
};

function setRuntimeProp(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, configurable: true });
}

function patchEventTarget(target: object): void {
  setRuntimeProp(target, "addEventListener", () => {});
  setRuntimeProp(target, "removeEventListener", () => {});
  setRuntimeProp(target, "dispatchEvent", () => true);
}

function augmentMountedElement(el: Element): void {
  patchEventTarget(el);
  if ((el as { tagName?: string }).tagName?.toUpperCase() === "SELECT") {
    Object.defineProperty(el, "options", {
      configurable: true,
      get: () => {
        const out: Element[] & { [index: number]: Element } = [] as Element[] & { [index: number]: Element };
        for (let i = 0; i < el.childNodes.length; i += 1) {
          const child = el.childNodes.item(i)!;
          if (child.nodeType === 1 && (child as Element).tagName.toUpperCase() === "OPTION") out.push(child as Element);
        }
        return out;
      },
    });
  }
  if (typeof (el as { replaceChildren?: unknown }).replaceChildren !== "function") {
    setRuntimeProp(el, "replaceChildren", function (this: Element, ...nodes: Node[]) {
      while (this.firstChild) this.removeChild(this.firstChild);
      for (const node of nodes) this.appendChild(node);
    });
  }
  if (typeof (el as { focus?: unknown }).focus !== "function") {
    setRuntimeProp(el, "focus", () => {});
  }
}

/** Minimal mounted-DOM harness (the project intentionally has no browser-DOM
 *  test dependency). It executes MentionEditor's real useLayoutEffect and
 *  createMentionChipElement path against the XML document used elsewhere in
 *  this suite. */
function installMentionDom(invoke: TivanoApi["invoke"]): {
  document: Document;
  cleanup: () => void;
} {
  const globals = globalThis as GlobalDomSlots;
  const previousWindow = globals.window;
  const previousDocument = globals.document;
  const previousAct = globals.IS_REACT_ACT_ENVIRONMENT;
  const previousRaf = globals.requestAnimationFrame;
  const previousCancelRaf = globals.cancelAnimationFrame;
  const doc = new DOMImplementation().createDocument(null, "html", null) as Document;
  const originalCreateTextNode = doc.createTextNode.bind(doc);
  setRuntimeProp(doc, "createTextNode", (data: string) => {
    const node = originalCreateTextNode(data);
    Object.defineProperty(node, "nodeValue", {
      configurable: true,
      get: () => node.data,
      set: (value: string) => {
        node.data = String(value);
      },
    });
    return node;
  });
  const originalCreateElement = doc.createElement.bind(doc);
  setRuntimeProp(doc, "createElement", (tagName: string) => {
    const el = originalCreateElement(tagName);
    augmentMountedElement(el);
    return el;
  });
  const originalCreateElementNS = doc.createElementNS.bind(doc);
  setRuntimeProp(doc, "createElementNS", (ns: string, tagName: string) => {
    const el = originalCreateElementNS(ns, tagName);
    augmentMountedElement(el);
    return el;
  });
  const head = doc.createElement("head");
  const body = doc.createElement("body");
  doc.documentElement.appendChild(head);
  doc.documentElement.appendChild(body);
  setRuntimeProp(doc, "head", head);
  setRuntimeProp(doc, "body", body);
  patchEventTarget(doc);
  function HTMLIFrameElement(): void {}
  const bridge: TivanoApi = {
    platform: "win32",
    invoke,
    onEvent: () => () => {},
  };
  const testWindow = {
    document: doc,
    HTMLIFrameElement,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    setTimeout,
    clearTimeout,
    getSelection: () => null,
    tivano: bridge,
  };
  setRuntimeProp(doc, "defaultView", testWindow);
  globals.document = doc;
  globals.window = testWindow;
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  globals.requestAnimationFrame = (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0);
  globals.cancelAnimationFrame = (id: number) => clearTimeout(id);
  return {
    document: doc,
    cleanup: () => {
      if (previousWindow === undefined) delete globals.window;
      else globals.window = previousWindow;
      if (previousDocument === undefined) delete globals.document;
      else globals.document = previousDocument;
      if (previousAct === undefined) delete globals.IS_REACT_ACT_ENVIRONMENT;
      else globals.IS_REACT_ACT_ENVIRONMENT = previousAct;
      if (previousRaf === undefined) delete globals.requestAnimationFrame;
      else globals.requestAnimationFrame = previousRaf;
      if (previousCancelRaf === undefined) delete globals.cancelAnimationFrame;
      else globals.cancelAnimationFrame = previousCancelRaf;
    },
  };
}

describe("P2-44 mention candidate normalization & path safety (win32 + posix)", () => {
  it("rejects absolute, drive-letter, UNC, NUL, and traversal candidates", () => {
    expect(normalizeMentionCandidate("")).toBeNull();
    expect(normalizeMentionCandidate("/etc/passwd")).toBeNull();
    expect(normalizeMentionCandidate("\\Windows\\System32")).toBeNull();
    expect(normalizeMentionCandidate("C:\\Users\\alice\\secret.txt")).toBeNull();
    expect(normalizeMentionCandidate("C:/Users/alice/secret.txt")).toBeNull();
    expect(normalizeMentionCandidate("\\\\server\\share\\file.ts")).toBeNull();
    expect(normalizeMentionCandidate("../outside.ts")).toBeNull();
    expect(normalizeMentionCandidate("src/../../outside.ts")).toBeNull();
    expect(normalizeMentionCandidate("src/a\0b.ts")).toBeNull();
    expect(normalizeMentionCandidate("src/main/engine.ts")).toBe("src/main/engine.ts");
    expect(normalizeMentionCandidate("src\\main\\engine.ts")).toBe("src/main/engine.ts");
    expect(normalizeMentionCandidate("docs/My Notes.md")).toBe("docs/My Notes.md");
  });

  it("resolveSafeRelativePath enforces root containment on both win32 and posix", () => {
    expect(
      FileIndexService.resolveSafeRelativePath("C:\\repo\\app", "src/main/engine.ts", win32),
    ).toBe("C:\\repo\\app\\src\\main\\engine.ts");
    expect(
      FileIndexService.resolveSafeRelativePath("C:\\repo\\app", "docs\\My Notes.md", win32),
    ).toBe("C:\\repo\\app\\docs\\My Notes.md");
    expect(
      FileIndexService.resolveSafeRelativePath("C:\\repo\\app", "..\\secret.txt", win32),
    ).toBeNull();
    expect(
      FileIndexService.resolveSafeRelativePath("C:\\repo\\app", "D:\\other\\a.ts", win32),
    ).toBeNull();
    expect(
      FileIndexService.resolveSafeRelativePath("C:\\repo\\app", "\\\\host\\share\\a.ts", win32),
    ).toBeNull();

    expect(
      FileIndexService.resolveSafeRelativePath("/srv/repo", "src/main/engine.ts", posix),
    ).toBe("/srv/repo/src/main/engine.ts");
    expect(
      FileIndexService.resolveSafeRelativePath("/srv/repo", "/etc/passwd", posix),
    ).toBeNull();
    expect(
      FileIndexService.resolveSafeRelativePath("/srv/repo", "src/../../etc/passwd", posix),
    ).toBeNull();
  });

  it("FileIndexService.resolvePaths distinguishes files, folders, spaces, and missing paths", async () => {
    const dir = mkTempWorkspace();
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "docs"), { recursive: true });
    writeFileSync(join(dir, "src", "engine.ts"), "export {};\n");
    writeFileSync(join(dir, "docs", "My Notes.md"), "# notes\n");

    const resolved = await FileIndexService.resolvePaths(dir, [
      "src/engine.ts",
      "src",
      "docs/My Notes.md",
      "src/missing.ts",
      "../escape.ts",
    ]);
    expect(resolved).toEqual({
      "src/engine.ts": false,
      src: true,
      "docs/My Notes.md": false,
    });
  });

  it("validates mention:resolve IPC payloads", () => {
    const uuid = "3f6b7c90-1a2b-4c3d-8e9f-a1b2c3d4e5f6";
    expect(
      requestValidators["mention:resolve"]({
        threadId: uuid,
        candidates: ["src/engine.ts", "README.md"],
      }),
    ).toEqual({
      threadId: uuid,
      candidates: ["src/engine.ts", "README.md"],
    });
    expect(() =>
      requestValidators["mention:resolve"]({
        threadId: uuid,
        candidates: [""],
      }),
    ).toThrow(ValidationError);
    expect(() =>
      requestValidators["mention:resolve"]({
        threadId: uuid,
        candidates: Array.from({ length: 65 }, (_, i) => `f${i}.ts`),
      }),
    ).toThrow(ValidationError);
  });
});

describe("P2-44 token extraction, disambiguation, icons, and editing semantics", () => {
  it("extracts boundary @path tokens including spaces and ignores mid-word @", () => {
    const files = new Map<string, boolean>([
      ["src/engine.ts", false],
      ["docs/My Notes.md", false],
      ["docs", true],
    ]);
    const text = "Check @src/engine.ts, email@src/engine.ts, and @docs/My Notes.md now";
    const tokens = extractMentionTokens(text, (p) => (files.has(p) ? files.get(p)! : null));
    expect(tokens.map((t) => t.path)).toEqual(["src/engine.ts", "docs/My Notes.md"]);
    expect(text.slice(tokens[0]!.start, tokens[0]!.end)).toBe("@src/engine.ts");
    expect(text.slice(tokens[1]!.start, tokens[1]!.end)).toBe("@docs/My Notes.md");

    const candidates = collectMentionCandidates("See @docs/My Notes.md and @../bad");
    expect(candidates).toContain("docs/My");
    expect(candidates).toContain("docs/My Notes.md");
    expect(candidates).not.toContain("../bad");
  });

  it("keeps only the longest resolved chip when file and directory prefixes collide", () => {
    const resolved = new Map<string, boolean>([
      ["docs", true],
      ["docs guide.md", false],
      ["My", true],
      ["My Notes.md", false],
      ["notes", false],
      ["notes archive", true],
    ]);
    const text = "Use @docs guide.md, then @My Notes.md and @notes archive";
    const occurrences = mentionOccurrencesForResolved(text, resolved);
    expect(occurrences.map((o) => o.path)).toEqual([
      "docs guide.md",
      "My Notes.md",
      "notes archive",
    ]);
    for (const occurrence of occurrences) {
      expect(text.slice(occurrence.start, occurrence.end)).toBe(`@${occurrence.path}`);
    }

    const segments = splitMentionSegments(text, resolved);
    expect(segments.filter((s) => s.kind === "chip").map((s) => s.path)).toEqual([
      "docs guide.md",
      "My Notes.md",
      "notes archive",
    ]);
    expect(serializeMentionSegments(segments)).toBe(text);

    // Even if a stale caller supplies overlapping occurrences, the longer chip
    // at the same start wins and the draft serializes without duplicate text.
    const overlapping = splitMentionSegments("@docs guide.md", resolved, [
      { path: "docs", start: 0, end: "@docs".length },
      { path: "docs guide.md", start: 0, end: "@docs guide.md".length },
    ]);
    expect(overlapping).toEqual([
      {
        kind: "chip",
        path: "docs guide.md",
        isDirectory: false,
        start: 0,
        end: "@docs guide.md".length,
      },
    ]);
    expect(serializeMentionSegments(overlapping)).toBe("@docs guide.md");
  });

  it("carries late mention resolutions across non-intersecting typing only", () => {
    const resolved = new Map<string, boolean>([
      ["README.md", false],
      ["src/engine.ts", false],
    ]);

    const pasted = "check @README.md now";
    const pasteStart = pasted.indexOf("@README.md");
    const pasteEnd = pasteStart + "@README.md".length;
    const scope = { start: pasteStart, end: pasteEnd };
    const appendTyped = shiftResolvedMentionOccurrences(
      pasted,
      `${pasted} typed`,
      resolved,
      scope,
    );
    expect(appendTyped).toEqual([{ path: "README.md", start: pasteStart, end: pasteEnd }]);

    const prefixTypedText = `type ${pasted}`;
    const prefixTyped = shiftResolvedMentionOccurrences(pasted, prefixTypedText, resolved, scope);
    expect(prefixTyped).toHaveLength(1);
    expect(prefixTypedText.slice(prefixTyped[0]!.start, prefixTyped[0]!.end)).toBe("@README.md");

    const insideTyped = `${pasted.slice(0, pasteStart + 5)}x${pasted.slice(pasteStart + 5)}`;
    expect(shiftResolvedMentionOccurrences(pasted, insideTyped, resolved, scope)).toEqual([]);

    const external = "open @src/engine.ts end";
    const carriedExternal = shiftResolvedMentionOccurrences(external, `${external} more`, resolved);
    expect(carriedExternal.map((o) => o.path)).toEqual(["src/engine.ts"]);
    expect(
      shiftResolvedMentionOccurrences(external, external.replace("engine", "enginex"), resolved),
    ).toEqual([]);
  });

  it("disambiguates duplicate basenames by minimal parent suffix and maps icons", () => {
    const labels = disambiguateMentionLabels([
      "src/a/index.ts",
      "src/b/index.ts",
      "README.md",
      "packages/x/sub/index.ts",
      "packages/y/sub/index.ts",
    ]);
    expect(labels["README.md"]).toEqual({ name: "README.md", detail: null });
    expect(labels["src/a/index.ts"]).toEqual({ name: "index.ts", detail: "a" });
    expect(labels["src/b/index.ts"]).toEqual({ name: "index.ts", detail: "b" });
    expect(labels["packages/x/sub/index.ts"]).toEqual({ name: "index.ts", detail: "x/sub" });
    expect(labels["packages/y/sub/index.ts"]).toEqual({ name: "index.ts", detail: "y/sub" });

    expect(mentionIconKind("src", true)).toBe("folder");
    expect(mentionIconKind("src/main/engine.ts", false)).toBe("code");
    expect(mentionIconKind("src\\main\\engine.ts", false)).toBe("code");
    expect(mentionIconKind("docs/README.md", false)).toBe("doc-text");
    expect(mentionIconKind("assets/logo.bin", false)).toBe("doc");
  });

  it("preserves @path in sent message serialization and suppresses @ menu at chip end", () => {
    const resolved = new Map<string, boolean>([["src/engine.ts", false]]);
    const draft = "Review @src/engine.ts please";
    const segments = splitMentionSegments(draft, resolved);
    expect(segments.map((s) => s.kind)).toEqual(["text", "chip", "text"]);
    expect(serializeMentionSegments(segments)).toBe(draft);
    // Caret right after `@src/engine.ts` (offset 21) must not reopen @ menu.
    expect(mentionEndsAt(draft, 7 + "@src/engine.ts".length, resolved)).toBe(true);
    expect(mentionEndsAt(draft, draft.length, resolved)).toBe(false);
  });

  it("keeps resolved chip occurrences atomic when typing directly before or after them", () => {
    const resolved = new Map<string, boolean>([
      ["src/engine.ts", false],
      ["src/engine.ts.bak", false],
    ]);

    const typedAfter = "see @src/engine.tsnotes";
    const afterOccurrence = [{ path: "src/engine.ts", start: 4, end: 18 }];
    const afterSegments = splitMentionSegments(typedAfter, resolved, afterOccurrence);
    expect(afterSegments.map((s) => s.kind)).toEqual(["text", "chip", "text"]);
    expect(afterSegments[1]).toMatchObject({ path: "src/engine.ts", start: 4, end: 18 });
    expect(afterSegments[2]).toMatchObject({ text: "notes", start: 18 });
    expect(serializeMentionSegments(afterSegments)).toBe(typedAfter);

    const typedBefore = "prefix@src/engine.ts please";
    const beforeSegments = splitMentionSegments(typedBefore, resolved, [
      { path: "src/engine.ts", start: 6, end: 20 },
    ]);
    expect(beforeSegments.map((s) => s.kind)).toEqual(["text", "chip", "text"]);
    expect(beforeSegments[1]).toMatchObject({ path: "src/engine.ts", start: 6, end: 20 });

    // The longest resolved path wins when known paths overlap.
    const overlapping = splitMentionSegments("@src/engine.ts.bakx", resolved, [
      { path: "src/engine.ts.bak", start: 0, end: 18 },
    ]);
    expect(overlapping[0]).toMatchObject({ kind: "chip", path: "src/engine.ts.bak", end: 18 });
    expect(overlapping[1]).toMatchObject({ kind: "text", text: "x" });

    // Adjacent letters do not swallow atomic deletion: Backspace at the chip
    // end still removes only the chip, leaving the typed suffix in place.
    expect(applyMentionBackspace(typedAfter, 18, 18, resolved, afterOccurrence)).toEqual({
      text: "see notes",
      caret: 4,
      removedChip: "src/engine.ts",
    });

    // Ordinary insertion before/after shifts the tracked occurrence instead
    // of intersecting it; editing inside the chip drops it.
    const base = "see @src/engine.ts";
    const baseOcc = [{ path: "src/engine.ts", start: 4, end: 18 }];
    expect(shiftMentionOccurrences(baseOcc, base, `x${base}`)).toEqual([
      { path: "src/engine.ts", start: 5, end: 19 },
    ]);
    expect(shiftMentionOccurrences(baseOcc, base, `${base}x`)).toEqual(baseOcc);
    expect(shiftMentionOccurrences(baseOcc, base, "see @srcX/engine.ts")).toEqual([]);

    // Unresolved typed text still scans as an ordinary non-chip mention word.
    expect(splitMentionSegments(typedAfter, new Map()).every((s) => s.kind === "text")).toBe(true);

    // Tracked-only rendering never chipifies text merely because a resolved
    // path remains in the cache; chip boundaries also terminate suggestion scans.
    expect(splitMentionSegments(typedAfter, resolved, [], false).every((s) => s.kind === "text")).toBe(true);
    expect(mentionQueryAt(typedAfter, typedAfter.length, [18])).toBeNull();
    expect(mentionQueryAt(typedAfter, 18, [18])).toBeNull();
  });

  it("keeps chips atomic when @ is typed or pasted immediately before them", () => {
    const path = "src/engine.ts";
    const chipLen = 1 + path.length;
    const base = `@${path} `;
    const baseOcc = [{ path, start: 0, end: chipLen }];

    // The inserted leading '@' is identical to the chip's first character.
    // Choosing the longest common prefix would misplace the edit inside the
    // chip; the occurrence-aware edit span keeps it outside and shifts the chip.
    const typed = `@${base}`;
    const shiftedAfterType = [{ path, start: 1, end: chipLen + 1 }];
    expect(shiftMentionOccurrences(baseOcc, base, typed, 1)).toEqual(shiftedAfterType);
    expect(shiftMentionOccurrences(baseOcc, base, typed)).toEqual(shiftedAfterType);

    // Deleting that plain leading '@' again shifts the existing chip back
    // instead of treating the deletion as an edit inside the chip.
    expect(shiftMentionOccurrences(shiftedAfterType, typed, base, 0)).toEqual(baseOcc);

    // Pasting a mention immediately before a chip uses the exact paste range,
    // so the resolution merge keeps both the pasted and pre-existing chips.
    const pasted = "@README.md ";
    const pastedNext = `${pasted}${base}`;
    const pastedStart = 0;
    const pastedEnd = pasted.length;
    const shifted = shiftMentionOccurrencesAcrossEdit(baseOcc, 0, 0, pasted.length);
    const detected = mentionOccurrencesForResolved(
      pastedNext,
      new Map<string, boolean>([["README.md", false]]),
    ).filter((o) => o.start < pastedEnd && o.end > pastedStart);
    const merged = [
      ...shifted.filter((o) => !detected.some((d) => o.start < d.end && o.end > d.start)),
      ...detected,
    ].sort((a, b) => a.start - b.start);
    expect(shiftMentionOccurrences(baseOcc, base, pastedNext, pastedEnd)).toEqual([
      { path, start: pasted.length, end: pasted.length + chipLen },
    ]);
    expect(merged).toEqual([
      { path: "README.md", start: 0, end: "@README.md".length },
      { path, start: pasted.length, end: pasted.length + chipLen },
    ]);
  });

  it("Backspace and Delete remove a chip whole, and Undo/Redo revert and restore whole", () => {
    const resolved = new Map<string, boolean>([["src/engine.ts", false]]);
    // Picked chip: "see @src/engine.ts "
    const beforePick = "see @eng";
    const afterPick = "see @src/engine.ts ";
    let history = pushMentionHistory(EMPTY_MENTION_HISTORY, { text: beforePick, caret: beforePick.length });

    // Undo right after pick removes the chip whole back to pre-pick text.
    const undonePick = undoMentionHistory(history, { text: afterPick, caret: afterPick.length });
    expect(undonePick?.entry).toEqual({ text: beforePick, caret: beforePick.length });
    history = undonePick!.history;

    // Redo brings the chip back whole.
    const redonePick = redoMentionHistory(history, { text: beforePick, caret: beforePick.length });
    expect(redonePick?.entry).toEqual({ text: afterPick, caret: afterPick.length });
    history = redonePick!.history;

    // Backspace immediately after chip (caret at end of "@src/engine.ts", offset 18) removes chip whole.
    const caretAfterChip = "see @src/engine.ts".length;
    const bs = applyMentionBackspace("see @src/engine.ts", caretAfterChip, caretAfterChip, resolved);
    expect(bs).toEqual({ text: "see ", caret: 4, removedChip: "src/engine.ts" });

    // Forward Delete immediately before chip (caret at 4) removes chip whole.
    const del = applyMentionDelete("see @src/engine.ts ok", 4, 4, resolved);
    expect(del).toEqual({ text: "see  ok", caret: 4, removedChip: "src/engine.ts" });

    // Pasting a project @path inserts cleanly and re-creates chip when resolved.
    const pasted = applyMentionPaste("check  now", 6, 6, "@src/engine.ts");
    expect(pasted).toEqual({ text: "check @src/engine.ts now", caret: 20 });
    const afterPasteSegs = splitMentionSegments(pasted.text, resolved);
    expect(afterPasteSegs.filter((s) => s.kind === "chip").map((s) => s.path)).toEqual([
      "src/engine.ts",
    ]);

    // Pasting mid-word ("foo" + "@src/engine.ts") does NOT turn into a chip.
    const midWord = applyMentionPaste("foo", 3, 3, "@src/engine.ts");
    expect(splitMentionSegments(midWord.text, resolved).every((s) => s.kind === "text")).toBe(true);
  });

  it("serializes real editor chip DOM atomically for copy, cut, and selection offsets", () => {
    const doc = new DOMImplementation().createDocument(null, "html", null) as Document;
    const root = doc.createElement("div");
    const t0 = doc.createTextNode("open ");
    const chip = createMentionChipElement(doc, {
      path: "src/engine.ts",
      isDirectory: false,
      label: { name: "engine.ts", detail: "src" },
      ariaLabel: "File mention: src/engine.ts",
    });
    const t2 = doc.createTextNode(" and ");
    const chip2 = createMentionChipElement(doc, {
      path: "README.md",
      isDirectory: false,
      label: { name: "README.md", detail: null },
      ariaLabel: "File mention: README.md",
    });
    root.appendChild(t0);
    root.appendChild(chip);
    root.appendChild(t2);
    root.appendChild(chip2);

    const full = serializeMentionDom(root);
    expect(full).toBe("open @src/engine.ts and @README.md");
    expect(chip.childNodes.length).toBeGreaterThan(1);
    expect(chip.getAttribute("data-mention-path")).toBe("src/engine.ts");

    // Element endpoints distinguish before/after the atomic chip rather than
    // counting its visible SVG/label children as editable text.
    expect(domPointToModelOffset(root, chip, 0)).toBe("open ".length);
    expect(domPointToModelOffset(root, chip, chip.childNodes.length)).toBe(
      "open @src/engine.ts".length,
    );
    expect(domPointToModelOffset(root, root, 2)).toBe("open @src/engine.ts".length);

    // Start/end points inside the real chip descendants expand to the chip's
    // atomic edges, so selecting any visible part copies the complete @path.
    const nameText = chip.childNodes[1]!.childNodes[0]!;
    const detailText = chip.childNodes[2]!.childNodes[0]!;
    expect(domPointToModelOffset(root, nameText, 1, "start")).toBe("open ".length);
    expect(domPointToModelOffset(root, detailText, 2, "end")).toBe(
      "open @src/engine.ts".length,
    );

    const globals = globalThis as { window?: unknown };
    const previousWindow = globals.window;
    const range = {
      startContainer: nameText,
      startOffset: 1,
      endContainer: detailText,
      endOffset: 2,
    };
    globals.window = {
      getSelection: () => ({ rangeCount: 1, getRangeAt: () => range }),
    };
    try {
      expect(getMentionModelSelection(root)).toEqual({
        start: "open ".length,
        end: "open @src/engine.ts".length,
      });
      expect(serializeMentionSelection(root)).toBe("@src/engine.ts");
    } finally {
      if (previousWindow === undefined) delete globals.window;
      else globals.window = previousWindow;
    }

    const selStart = domPointToModelOffset(root, t0, 0);
    const selEnd = domPointToModelOffset(root, root, 2);
    expect(full.slice(selStart, selEnd)).toBe("open @src/engine.ts");
    expect(modelOffsetToDomPoint(root, "open @src/engine.ts".length)).toEqual({
      node: root,
      offset: 2,
    });
  });
});

describe("P2-44 component rendering (en + zh-Hans)", () => {
  it("renders MentionChip with icon, name, disambiguator, full-path title, and localized aria-label", () => {
    const renderChip = (lang: "en" | "zh-Hans", isDirectory = false) =>
      renderToStaticMarkup(
        createElement(
          LanguageContext.Provider,
          { value: lang },
          createElement(MentionChip, {
            path: isDirectory ? "src/main" : "src/main/engine.ts",
            isDirectory,
            label: { name: isDirectory ? "main" : "engine.ts", detail: "main" },
          }),
        ),
      );

    const enFile = renderChip("en", false);
    expect(enFile).toContain('class="mention-chip"');
    expect(enFile).toContain('title="src/main/engine.ts"');
    expect(enFile).toContain('data-mention-path="src/main/engine.ts"');
    expect(enFile).toContain('aria-label="File mention: src/main/engine.ts"');
    expect(enFile).toContain("mention-chip-icon");
    expect(enFile).toContain("engine.ts");
    expect(enFile).toContain(" · main");

    const zhFile = renderChip("zh-Hans", false);
    expect(zhFile).toContain('aria-label="文件提及：src/main/engine.ts"');
    const zhDir = renderChip("zh-Hans", true);
    expect(zhDir).toContain('aria-label="文件夹提及：src/main"');

    expect(translate("zh-Hans", "File mention: %@", ["a.ts"])).toBe("文件提及：a.ts");
    expect(translate("zh-Hans", "Folder mention: %@", ["src"])).toBe("文件夹提及：src");
  });

  it("renders Composer with inline MentionEditor chips while keeping backing textarea synced with @path", () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      tivano: {
        platform: "win32",
        invoke: async () => ({}),
        onEvent: () => () => {},
      },
    };
    try {
      const thread = stubThread("thread-p244-ssr");
      clientStore.setDraft(thread.id, "Check @src/a/index.ts and @src/b/index.ts ");
      const resolved = new Map<string, boolean>([
        ["src/a/index.ts", false],
        ["src/b/index.ts", false],
      ]);

      const html = renderToStaticMarkup(
        createElement(
          LanguageContext.Provider,
          { value: "en" },
          createElement(Composer, {
            thread,
            initialResolvedMentions: resolved,
          }),
        ),
      );

      // Inline rich editor shows both chips with disambiguated parent labels and full path tooltips.
      expect(html).toContain('class="composer-rich"');
      expect(html).toContain('title="src/a/index.ts"');
      expect(html).toContain('title="src/b/index.ts"');
      expect(html).toContain(" · a");
      expect(html).toContain(" · b");
      // Backing textarea preserves the exact plain `@path` draft string.
      expect(html).toContain("composer-ta-backing");
      expect(html).toContain("Check @src/a/index.ts and @src/b/index.ts ");

      // MentionEditor standalone SSR check.
      const edHtml = renderToStaticMarkup(
        createElement(
          LanguageContext.Provider,
          { value: "zh-Hans" },
          createElement(MentionEditor, {
            editorRef: { current: null },
            text: "看 @src/a/index.ts",
            segments: splitMentionSegments("看 @src/a/index.ts", resolved),
            caret: 16,
            readOnly: false,
            ariaLabel: "消息",
            placeholder: "",
            onTextChange: () => {},
            onSelectionChange: () => {},
            onKeyDown: () => {},
            onPaste: () => {},
            onCutSelection: () => {},
            onCompositionStart: () => {},
          }),
        ),
      );
      expect(edHtml).toContain('aria-label="文件提及：src/a/index.ts"');
      expect(edHtml).toContain("index.ts");
    } finally {
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = prevWindow;
    }
  });
});

describe("P2-44 mounted MentionEditor interaction path", () => {
  it("runs the real useLayoutEffect chip builder and keeps the live DOM serializable", () => {
    const dom = installMentionDom(async () => ({}));
    const container = dom.document.createElement("div");
    patchEventTarget(container);
    dom.document.body.appendChild(container);
    const editorRef = { current: null as HTMLDivElement | null };
    const text = "open @src/engine.ts end";
    const segments = splitMentionSegments(
      text,
      new Map<string, boolean>([["src/engine.ts", false]]),
    );
    let root: Root | null = null;
    try {
      act(() => {
        root = createRoot(container);
        root.render(
          createElement(
            LanguageContext.Provider,
            { value: "en" },
            createElement(MentionEditor, {
              editorRef,
              text,
              segments,
              caret: text.length,
              readOnly: false,
              ariaLabel: "Message",
              placeholder: "",
              onTextChange: () => {},
              onSelectionChange: () => {},
              onKeyDown: () => {},
              onPaste: () => {},
              onCutSelection: () => {},
              onCompositionStart: () => {},
            }),
          ),
        );
      });
      const editor = editorRef.current;
      expect(editor).not.toBeNull();
      expect(serializeMentionDom(editor!)).toBe(text);
      expect(editor!.childNodes.length).toBe(3);
      const chip = editor!.childNodes.item(1) as HTMLElement;
      expect(chip.getAttribute("data-mention-path")).toBe("src/engine.ts");
      expect(chip.getAttribute("title")).toBe("src/engine.ts");
      expect(chip.childNodes.length).toBeGreaterThan(1);
      expect(chip.textContent).toContain("engine.ts");

      // Live chip elements carry exact positions across browser edits. Even
      // when the typed text before the chip is the same '@' that starts the
      // chip, serialization reports the surviving chip shifted rather than
      // dropping it through ambiguous plain-text diffing.
      editor!.insertBefore(dom.document.createTextNode("@"), chip);
      expect(serializeMentionDomWithOccurrences(editor!)).toEqual({
        text: "open @@src/engine.ts end",
        occurrences: [{ path: "src/engine.ts", start: 6, end: 20 }],
      });
    } finally {
      if (root) act(() => root!.unmount());
      dom.cleanup();
    }
  });

  it("mounted Composer resolves external drafts into chips and resets them on clear and context change", async () => {
    const thread = stubThread("thread-p244-mounted-composer");
    const text = "open @src/engine.ts end";
    clientStore.setDraft(thread.id, text);
    let resolveCalls = 0;
    const dom = installMentionDom(async (channel) => {
      if (channel === "mention:resolve") {
        resolveCalls += 1;
        return { resolved: { "src/engine.ts": false } };
      }
      if (channel === "mention:search") return { paths: [] };
      return {};
    });
    const container = dom.document.createElement("div");
    patchEventTarget(container);
    dom.document.body.appendChild(container);
    const findByClass = (node: Node, className: string): HTMLElement | null => {
      if (node.nodeType === 1) {
        const el = node as HTMLElement;
        const classes = (el.getAttribute("class") ?? "").split(/\s+/);
        if (classes.includes(className)) return el;
      }
      const children = node.childNodes;
      if (!children) return null;
      for (let i = 0; i < children.length; i += 1) {
        const hit = findByClass(children.item(i)!, className);
        if (hit) return hit;
      }
      return null;
    };
    const renderComposer = (currentThread: ChatThread) =>
      createElement(
        LanguageContext.Provider,
        { value: "en" },
        createElement(Composer, { thread: currentThread }),
      );
    const flush = async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };
    let root: Root | null = null;
    try {
      await act(async () => {
        root = createRoot(container);
        root.render(renderComposer(thread));
        await Promise.resolve();
      });
      await flush();
      const firstEditor = findByClass(container, "composer-rich");
      expect(firstEditor).not.toBeNull();
      expect(serializeMentionDom(firstEditor!)).toBe(text);
      expect(resolveCalls).toBe(1);

      act(() => clientStore.setDraft(thread.id, ""));
      await act(async () => {
        root!.render(renderComposer(thread));
        await Promise.resolve();
      });
      await flush();
      expect(findByClass(container, "composer-rich")).toBeNull();

      act(() => clientStore.setDraft(thread.id, text));
      await act(async () => {
        root!.render(renderComposer(thread));
        await Promise.resolve();
      });
      await flush();
      expect(findByClass(container, "composer-rich")).not.toBeNull();
      expect(resolveCalls).toBe(2);

      const movedThread = { ...thread, projectId: "project-p244-b" };
      await act(async () => {
        root!.render(renderComposer(movedThread));
        await Promise.resolve();
      });
      await flush();
      expect(findByClass(container, "composer-rich")).not.toBeNull();
      expect(resolveCalls).toBe(3);
    } finally {
      if (root) act(() => root!.unmount());
      clientStore.setDraft(thread.id, "");
      dom.cleanup();
    }
  });
});
