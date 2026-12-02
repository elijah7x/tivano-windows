// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-01.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-44 inline composer file-mention chip: renders an icon, filename,
// optional disambiguation parent, and full relative path on hover.

import {
  mentionIconKind,
  type FileMentionLabel,
  type MentionIconKind,
} from "../../shared/fileMention";
import { useT } from "../locale";

const SVG_NS = "http://www.w3.org/2000/svg";

function iconPaths(kind: MentionIconKind): string[] {
  switch (kind) {
    case "folder":
      return [
        "M2 4.25A1.25 1.25 0 0 1 3.25 3h3.1l1.2 1.25h5.2A1.25 1.25 0 0 1 14 5.5v6.25A1.25 1.25 0 0 1 12.75 13h-9.5A1.25 1.25 0 0 1 2 11.75Z",
      ];
    case "code":
      return [
        "M4 2.5h5.2L12.5 5.8V13.5H4Z",
        "M6.4 8.2 5.2 9.4l1.2 1.2",
        "M9.8 8.2 11 9.4l-1.2 1.2",
      ];
    case "doc-text":
      return [
        "M4 2.5h5.2L12.5 5.8V13.5H4Z",
        "M5.8 7.8h4.6",
        "M5.8 10.2h3.4",
      ];
    case "doc":
    default:
      return [
        "M4 2.5h5.2L12.5 5.8V13.5H4Z",
        "M9 2.5v3.4h3.5",
      ];
  }
}

export function MentionChipIcon(props: { kind: MentionIconKind }): React.JSX.Element {
  return (
    <svg
      className="mention-chip-icon"
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {iconPaths(props.kind).map((d, i) => (
        <path key={i} d={d} />
      ))}
    </svg>
  );
}

export function MentionChip(props: {
  path: string;
  isDirectory?: boolean;
  label: FileMentionLabel;
}): React.JSX.Element {
  const t = useT();
  const kind = mentionIconKind(props.path, !!props.isDirectory);
  const ariaLabel = props.isDirectory
    ? t("Folder mention: %@", props.path)
    : t("File mention: %@", props.path);

  return (
    <span
      className="mention-chip"
      contentEditable={false}
      data-mention-path={props.path}
      data-mention-kind={kind}
      title={props.path}
      aria-label={ariaLabel}
    >
      <MentionChipIcon kind={kind} />
      <span className="mention-chip-name">{props.label.name}</span>
      {props.label.detail && (
        <span className="mention-chip-detail">{` · ${props.label.detail}`}</span>
      )}
    </span>
  );
}

/** Build an identical non-editable chip DOM node for imperative synchronization
 *  inside the contentEditable MentionEditor. */
export function createMentionChipElement(
  doc: Document,
  opts: {
    path: string;
    isDirectory: boolean;
    label: FileMentionLabel;
    ariaLabel: string;
  },
): HTMLSpanElement {
  const kind = mentionIconKind(opts.path, opts.isDirectory);
  const span = doc.createElement("span");
  span.className = "mention-chip";
  span.contentEditable = "false";
  span.setAttribute("data-mention-path", opts.path);
  span.setAttribute("data-mention-kind", kind);
  span.setAttribute("title", opts.path);
  span.setAttribute("aria-label", opts.ariaLabel);

  const svg = doc.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "mention-chip-icon");
  svg.setAttribute("width", "13");
  svg.setAttribute("height", "13");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.4");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const d of iconPaths(kind)) {
    const pathEl = doc.createElementNS(SVG_NS, "path");
    pathEl.setAttribute("d", d);
    svg.appendChild(pathEl);
  }
  span.appendChild(svg);

  const nameSpan = doc.createElement("span");
  nameSpan.className = "mention-chip-name";
  nameSpan.textContent = opts.label.name;
  span.appendChild(nameSpan);

  if (opts.label.detail) {
    const detailSpan = doc.createElement("span");
    detailSpan.className = "mention-chip-detail";
    detailSpan.textContent = ` · ${opts.label.detail}`;
    span.appendChild(detailSpan);
  }

  return span;
}
