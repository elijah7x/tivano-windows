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
  type MentionSegment,
} from "../../shared/fileMention";
import { useT } from "../locale";
import { MentionChip, createMentionChipElement } from "./MentionChip";

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

function isMentionChipEl(node: Node): node is HTMLElement {
  return (
    node.nodeType === ELEMENT_NODE &&
    typeof (node as HTMLElement).dataset?.mentionPath === "string"
  );
}

/** Serialize an editor element's DOM back into plain model text where every
 *  mention chip becomes `@<path>`. */
export function serializeMentionDom(root: Node): string {
  let out = "";
  const children = root.childNodes;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i]!;
    if (child.nodeType === TEXT_NODE) {
      out += child.nodeValue ?? "";
    } else if (isMentionChipEl(child)) {
      out += `@${child.dataset.mentionPath!}`;
    } else if (child.nodeType === ELEMENT_NODE) {
      const tag = (child as HTMLElement).tagName;
      if (tag === "BR") {
        out += "\n";
      } else if (tag === "DIV" || tag === "P") {
        if (i > 0 && !out.endsWith("\n")) out += "\n";
        out += serializeMentionDom(child);
      } else {
        out += serializeMentionDom(child);
      }
    }
  }
  return out;
}

/** Measure the model-text length of a single node inside the editor. */
function nodeModelLength(node: Node): number {
  if (node.nodeType === TEXT_NODE) return (node.nodeValue ?? "").length;
  if (isMentionChipEl(node)) return 1 + node.dataset.mentionPath!.length;
  if (node.nodeType === ELEMENT_NODE) {
    const tag = (node as HTMLElement).tagName;
    if (tag === "BR") return 1;
    return serializeMentionDom(node).length;
  }
  return 0;
}

/** Convert a DOM `(container, offset)` point inside `root` into its UTF-16
 *  offset in the serialized model string. */
export function domPointToModelOffset(
  root: Node,
  targetNode: Node,
  targetOffset: number,
): number {
  let acc = 0;
  let found = false;

  const walk = (node: Node): void => {
    if (found) return;
    if (node === targetNode) {
      if (node.nodeType === TEXT_NODE) {
        acc += Math.max(0, Math.min(targetOffset, (node.nodeValue ?? "").length));
      } else {
        const limit = Math.max(0, Math.min(targetOffset, node.childNodes.length));
        for (let i = 0; i < limit; i += 1) {
          acc += nodeModelLength(node.childNodes[i]!);
        }
      }
      found = true;
      return;
    }
    if (node.nodeType === TEXT_NODE) {
      acc += (node.nodeValue ?? "").length;
      return;
    }
    if (isMentionChipEl(node)) {
      if (node.contains(targetNode)) {
        // Any point inside a non-editable chip snaps to the end of the chip.
        acc += 1 + node.dataset.mentionPath!.length;
        found = true;
        return;
      }
      acc += 1 + node.dataset.mentionPath!.length;
      return;
    }
    if (node.nodeType === ELEMENT_NODE) {
      const tag = (node as HTMLElement).tagName;
      if (tag === "BR") {
        acc += 1;
        return;
      }
      for (let i = 0; i < node.childNodes.length; i += 1) {
        walk(node.childNodes[i]!);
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
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) {
    return null;
  }
  const start = domPointToModelOffset(root, range.startContainer, range.startOffset);
  const end = domPointToModelOffset(root, range.endContainer, range.endOffset);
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
    const child = children[i]!;
    if (child.nodeType === TEXT_NODE) {
      const len = (child.nodeValue ?? "").length;
      if (remaining <= len) {
        return { node: child, offset: remaining };
      }
      remaining -= len;
    } else if (isMentionChipEl(child)) {
      const len = 1 + child.dataset.mentionPath!.length;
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
): string {
  return segments
    .map((s) => {
      if (s.kind === "text") return `T:${s.text.length}`;
      const lbl = labels[s.path];
      return `C:${s.path}|${s.isDirectory ? 1 : 0}|${lbl?.name ?? ""}|${lbl?.detail ?? ""}`;
    })
    .join(";");
}

export interface MentionEditorProps {
  editorRef: React.RefObject<HTMLDivElement | null>;
  text: string;
  segments: readonly MentionSegment[];
  caret: number;
  readOnly: boolean;
  ariaLabel: string;
  placeholder: string;
  onTextChange: (nextText: string, nextCaret: number) => void;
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
  const sig = `${props.text}\0${buildChipSignature(props.segments, labels)}`;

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
        const nextText = serializeMentionDom(el);
        const sel = getMentionModelSelection(el);
        props.onTextChange(nextText, sel ? sel.end : nextText.length);
      }}
      onInput={() => {
        if (composingRef.current) return;
        const el = props.editorRef.current;
        if (!el) return;
        const nextText = serializeMentionDom(el);
        const sel = getMentionModelSelection(el);
        props.onTextChange(nextText, sel ? sel.end : nextText.length);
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
