// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-01.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-44 inline contentEditable editor for composer drafts containing
// resolved @-mention chips. Keeps plain text (`@path`) as the single
// source of truth: copy/cut serialize chips back to `@path`, selection
// offsets map cleanly between DOM and model indices, and SSR renders
// the same inline chip markup declaratively for component tests.

import { useLayoutEffect, useRef } from "react";
import {
  disambiguateMentionLabels,
  type FileMentionLabel,
  type MentionOccurrence,
  type MentionSegment,
} from "../../shared/fileMention";
import { useT } from "../locale";
import { MentionChip, createMentionChipElement } from "./MentionChip";

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

function mentionPathOf(node: Node): string | null {
  if (node.nodeType !== ELEMENT_NODE) return null;
  const el = node as HTMLElement;
  return el.dataset?.mentionPath ?? el.getAttribute?.("data-mention-path") ?? null;
}

function isMentionChipEl(node: Node): node is HTMLElement {
  return mentionPathOf(node) !== null;
}

function nodeContains(ancestor: Node, node: Node): boolean {
  let cur: Node | null = node;
  while (cur) {
    if (cur === ancestor) return true;
    cur = cur.parentNode;
  }
  return false;
}

/** Serialize an editor element's DOM back into plain model text where every
 *  mention chip becomes `@<path>`, also returning the live positions of the
 *  chip elements that survived the browser edit. */
export function serializeMentionDomWithOccurrences(root: Node): {
  text: string;
  occurrences: MentionOccurrence[];
} {
  const serializeNode = (node: Node): { text: string; occurrences: MentionOccurrence[] } => {
    let out = "";
    const occurrences: MentionOccurrence[] = [];
    const children = node.childNodes;
    for (let i = 0; i < children.length; i += 1) {
      const child = children.item(i)!;
      if (child.nodeType === TEXT_NODE) {
        out += child.nodeValue ?? "";
      } else if (isMentionChipEl(child)) {
        const path = mentionPathOf(child)!;
        const start = out.length;
        out += `@${path}`;
        occurrences.push({ path, start, end: out.length });
      } else if (child.nodeType === ELEMENT_NODE) {
        const tag = (child as HTMLElement).tagName;
        if (tag === "BR") {
          out += "\n";
        } else {
          if (tag === "DIV" || tag === "P") {
            if (i > 0 && !out.endsWith("\n")) out += "\n";
          }
          const nested = serializeNode(child);
          const offset = out.length;
          out += nested.text;
          for (const occ of nested.occurrences) {
            occurrences.push({
              path: occ.path,
              start: occ.start + offset,
              end: occ.end + offset,
            });
          }
        }
      }
    }
    return { text: out, occurrences };
  };
  return serializeNode(root);
}

/** Serialize an editor element's DOM back into plain model text where every
 *  mention chip becomes `@<path>`. */
export function serializeMentionDom(root: Node): string {
  return serializeMentionDomWithOccurrences(root).text;
}

/** Measure the model-text length of a single node inside the editor. */
function nodeModelLength(node: Node): number {
  if (node.nodeType === TEXT_NODE) return (node.nodeValue ?? "").length;
  if (isMentionChipEl(node)) return 1 + mentionPathOf(node)!.length;
  if (node.nodeType === ELEMENT_NODE) {
    const tag = (node as HTMLElement).tagName;
    if (tag === "BR") return 1;
    return serializeMentionDom(node).length;
  }
  return 0;
}

/** Convert a DOM `(container, offset)` point inside `root` into its UTF-16
 *  offset in the serialized model string. Mention chips are atomic: a point
 *  inside one never counts the chip's visible label children as model text.
 *  `chipSnap` only applies when the point is inside a chip descendant; exact
 *  element offsets on the chip itself still distinguish before from after. */
export function domPointToModelOffset(
  root: Node,
  targetNode: Node,
  targetOffset: number,
  chipSnap: "start" | "end" = "end",
): number {
  // The editor's canonical shape is flat (text nodes and atomic chips).
  // Handle that shape directly before the richer contentEditable fallback;
  // this also keeps chip endpoints independent of the chip's internal label
  // tree in lightweight DOM implementations.
  if (targetNode === root) {
    let acc = 0;
    const limit = Math.max(0, Math.min(targetOffset, root.childNodes.length));
    for (let i = 0; i < limit; i += 1) {
      acc += nodeModelLength(root.childNodes.item(i)!);
    }
    return acc;
  }
  let flatAcc = 0;
  for (let i = 0; i < root.childNodes.length; i += 1) {
    const child = root.childNodes.item(i)!;
    if (child === targetNode) {
      if (child.nodeType === TEXT_NODE) {
        return flatAcc + Math.max(0, Math.min(targetOffset, (child.nodeValue ?? "").length));
      }
      if (isMentionChipEl(child)) {
        const chipLen = 1 + mentionPathOf(child)!.length;
        return flatAcc + (targetOffset === 0 ? 0 : chipLen);
      }
      return flatAcc;
    }
    if (isMentionChipEl(child)) {
      const chipLen = 1 + mentionPathOf(child)!.length;
      if (nodeContains(child, targetNode)) {
        return flatAcc + (chipSnap === "start" ? 0 : chipLen);
      }
      flatAcc += chipLen;
      continue;
    }
    flatAcc += nodeModelLength(child);
  }

  let acc = 0;
  let found = false;

  const walk = (node: Node): void => {
    if (found) return;
    if (isMentionChipEl(node)) {
      const chipLen = 1 + mentionPathOf(node)!.length;
      if (node === targetNode) {
        const limit = Math.max(0, Math.min(targetOffset, node.childNodes.length));
        acc += limit === 0 ? 0 : chipLen;
        found = true;
        return;
      }
      if (nodeContains(node, targetNode)) {
        acc += chipSnap === "start" ? 0 : chipLen;
        found = true;
        return;
      }
      acc += chipLen;
      return;
    }
    if (node === targetNode) {
      if (node.nodeType === TEXT_NODE) {
        acc += Math.max(0, Math.min(targetOffset, (node.nodeValue ?? "").length));
      } else {
        const limit = Math.max(0, Math.min(targetOffset, node.childNodes.length));
        for (let i = 0; i < limit; i += 1) {
          acc += nodeModelLength(node.childNodes.item(i)!);
        }
      }
      found = true;
      return;
    }
    if (node.nodeType === TEXT_NODE) {
      acc += (node.nodeValue ?? "").length;
      return;
    }
    if (node.nodeType === ELEMENT_NODE) {
      const tag = (node as HTMLElement).tagName;
      if (tag === "BR") {
        acc += 1;
        return;
      }
      for (let i = 0; i < node.childNodes.length; i += 1) {
        walk(node.childNodes.item(i)!);
        if (found) return;
      }
    }
  };

  walk(root);
  return acc;
}

/** Read the current selection inside `root` as ordered model offsets `{ start, end }`. */
export function getMentionModelSelection(
  root: HTMLElement,
): { start: number; end: number } | null {
  const sel = typeof window !== "undefined" ? window.getSelection() : null;
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!nodeContains(root, range.startContainer) || !nodeContains(root, range.endContainer)) {
    return null;
  }
  const start = domPointToModelOffset(root, range.startContainer, range.startOffset, "start");
  const end = domPointToModelOffset(root, range.endContainer, range.endOffset, "end");
  return start <= end ? { start, end } : { start: end, end: start };
}

/** Convert a model offset into a DOM `(node, offset)` pair inside `root`. */
export function modelOffsetToDomPoint(
  root: Node,
  modelOffset: number,
): { node: Node; offset: number } {
  const target = Math.max(0, modelOffset);
  let remaining = target;
  const children = root.childNodes;
  for (let i = 0; i < children.length; i += 1) {
    const child = children.item(i)!;
    if (child.nodeType === TEXT_NODE) {
      const len = (child.nodeValue ?? "").length;
      if (remaining <= len) {
        return { node: child, offset: remaining };
      }
      remaining -= len;
    } else if (isMentionChipEl(child)) {
      const len = 1 + mentionPathOf(child)!.length;
      if (remaining === 0) {
        return { node: root, offset: i };
      }
      if (remaining <= len) {
        return { node: root, offset: i + 1 };
      }
      remaining -= len;
    } else {
      const len = nodeModelLength(child);
      if (remaining <= len) {
        return { node: root, offset: i + (remaining > 0 ? 1 : 0) };
      }
      remaining -= len;
    }
  }
  return { node: root, offset: children.length };
}

/** Place the browser selection inside `root` at model offsets `[start, end]`. */
export function setMentionModelSelection(
  root: HTMLElement,
  start: number,
  end: number = start,
): void {
  const sel = typeof window !== "undefined" ? window.getSelection() : null;
  if (!sel || typeof document === "undefined") return;
  const p1 = modelOffsetToDomPoint(root, start);
  const p2 = modelOffsetToDomPoint(root, end);
  const range = document.createRange();
  range.setStart(p1.node, p1.offset);
  range.setEnd(p2.node, p2.offset);
  sel.removeAllRanges();
  sel.addRange(range);
}

/** Serialize the currently selected slice of `root` to plain text (`@path` for chips). */
export function serializeMentionSelection(root: HTMLElement): string | null {
  const sel = getMentionModelSelection(root);
  if (!sel || sel.start === sel.end) return null;
  const full = serializeMentionDom(root);
  return full.slice(sel.start, sel.end);
}

function buildChipSignature(
  segments: readonly MentionSegment[],
  labels: Record<string, FileMentionLabel>,
  fileAria: string,
  folderAria: string,
): string {
  return `${fileAria};${folderAria};${segments
    .map((s) => {
      if (s.kind === "text") return "T";
      const lbl = labels[s.path];
      return `C:${s.path}|${s.isDirectory ? 1 : 0}|${lbl?.name ?? ""}|${lbl?.detail ?? ""}`;
    })
    .join(";")}`;
}

export interface MentionEditorProps {
  editorRef: React.RefObject<HTMLDivElement | null>;
  text: string;
  segments: readonly MentionSegment[];
  caret: number;
  readOnly: boolean;
  ariaLabel: string;
  placeholder: string;
  onTextChange: (
    nextText: string,
    nextCaret: number,
    nextOccurrences?: MentionOccurrence[],
  ) => void;
  onSelectionChange: (start: number, end: number) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLDivElement>, selStart: number, selEnd: number) => void;
  onPaste: (e: React.ClipboardEvent<HTMLDivElement>, selStart: number, selEnd: number) => void;
  onCutSelection: (start: number, end: number) => void;
  onCompositionStart: () => void;
}

export function MentionEditor(props: MentionEditorProps): React.JSX.Element {
  const t = useT();
  const composingRef = useRef(false);
  const lastSigRef = useRef<string>("");
  const chipPaths = props.segments
    .filter((s): s is Extract<MentionSegment, { kind: "chip" }> => s.kind === "chip")
    .map((s) => s.path);
  const labels = disambiguateMentionLabels(chipPaths);
  const sig = buildChipSignature(
    props.segments,
    labels,
    t("File mention: %@", ""),
    t("Folder mention: %@", ""),
  );

  useLayoutEffect(() => {
    const el = props.editorRef.current;
    if (!el || typeof document === "undefined" || composingRef.current) return;
    const currentText = serializeMentionDom(el);
    if (currentText === props.text && lastSigRef.current === sig) return;

    const hadFocus = document.activeElement === el;
    const frag = document.createDocumentFragment();
    for (const seg of props.segments) {
      if (seg.kind === "text") {
        frag.appendChild(document.createTextNode(seg.text));
      } else {
        const label = labels[seg.path] ?? { name: seg.path, detail: null };
        const ariaLabel = seg.isDirectory
          ? t("Folder mention: %@", seg.path)
          : t("File mention: %@", seg.path);
        frag.appendChild(
          createMentionChipElement(document, {
            path: seg.path,
            isDirectory: seg.isDirectory,
            label,
            ariaLabel,
          }),
        );
      }
    }
    el.replaceChildren(frag);
    lastSigRef.current = sig;

    if (hadFocus) {
      const clamped = Math.max(0, Math.min(props.caret, props.text.length));
      setMentionModelSelection(el, clamped, clamped);
    }
  }, [props.editorRef, props.text, props.segments, props.caret, sig, labels, t]);

  const readSelection = (): { start: number; end: number } => {
    const el = props.editorRef.current;
    const sel = el ? getMentionModelSelection(el) : null;
    if (sel) return sel;
    const c = Math.max(0, Math.min(props.caret, props.text.length));
    return { start: c, end: c };
  };

  // On SSR (unit/component tests via renderToStaticMarkup), render the inline
  // segments declaratively so the exact chip DOM is observable in HTML output.
  const ssrChildren =
    typeof document === "undefined"
      ? props.segments.map((seg) =>
          seg.kind === "text" ? (
            seg.text
          ) : (
            <MentionChip
              key={`${seg.start}:${seg.path}`}
              path={seg.path}
              isDirectory={seg.isDirectory}
              label={labels[seg.path] ?? { name: seg.path, detail: null }}
            />
          ),
        )
      : undefined;

  return (
    <div
      ref={props.editorRef}
      className="composer-rich"
      role="textbox"
      aria-multiline="true"
      aria-label={props.ariaLabel}
      aria-readonly={props.readOnly || undefined}
      data-placeholder={props.placeholder}
      contentEditable={!props.readOnly}
      suppressContentEditableWarning
      spellCheck={false}
      onCompositionStart={() => {
        composingRef.current = true;
        props.onCompositionStart();
      }}
      onCompositionEnd={() => {
        composingRef.current = false;
        const el = props.editorRef.current;
        if (!el) return;
        const serialized = serializeMentionDomWithOccurrences(el);
        const sel = getMentionModelSelection(el);
        props.onTextChange(
          serialized.text,
          sel ? sel.end : serialized.text.length,
          serialized.occurrences,
        );
      }}
      onInput={() => {
        if (composingRef.current) return;
        const el = props.editorRef.current;
        if (!el) return;
        const serialized = serializeMentionDomWithOccurrences(el);
        const sel = getMentionModelSelection(el);
        props.onTextChange(
          serialized.text,
          sel ? sel.end : serialized.text.length,
          serialized.occurrences,
        );
      }}
      onKeyUp={() => {
        const sel = readSelection();
        props.onSelectionChange(sel.start, sel.end);
      }}
      onMouseUp={() => {
        const sel = readSelection();
        props.onSelectionChange(sel.start, sel.end);
      }}
      onKeyDown={(e) => {
        const sel = readSelection();
        props.onKeyDown(e, sel.start, sel.end);
      }}
      onCopy={(e) => {
        const el = props.editorRef.current;
        if (!el) return;
        const serialized = serializeMentionSelection(el);
        if (serialized !== null) {
          e.preventDefault();
          e.clipboardData.setData("text/plain", serialized);
        }
      }}
      onCut={(e) => {
        if (props.readOnly) return;
        const el = props.editorRef.current;
        if (!el) return;
        const sel = getMentionModelSelection(el);
        if (!sel || sel.start === sel.end) return;
        const serialized = serializeMentionDom(el).slice(sel.start, sel.end);
        e.preventDefault();
        e.clipboardData.setData("text/plain", serialized);
        props.onCutSelection(sel.start, sel.end);
      }}
      onPaste={(e) => {
        const sel = readSelection();
        props.onPaste(e, sel.start, sel.end);
      }}
    >
      {ssrChildren}
    </div>
  );
}
