// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-18.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Windows counterparts of the frozen sidebar/popover SF Symbols, drawn locally
// because Apple's symbol artwork may not ship on Windows.

import type * as React from "react";

export type RowGlyphName =
  | "rename" | "pin" | "unpin" | "forward" | "folder" | "archive" | "trash"
  | "new-thread" | "worktree" | "icon" | "shelve" | "unshelve" | "cancel";

export function RowGlyph(props: { name: RowGlyphName }): React.JSX.Element {
  const common = {
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.25,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
  };
  let body: React.ReactNode;
  switch (props.name) {
    case "rename":
      body = <path {...common} d="M9.7 2.8 12 5.1 5.4 11.7l-2.8.5.5-2.8Zm1-1L13 4.1" />;
      break;
    case "pin":
      body = <path {...common} d="M5 2.5h6l-.7 4.2 1.9 2v1.1H8.2v3H7.3v-3H3.8V8.7l1.9-2Z" />;
      break;
    case "unpin":
      body = <><path {...common} d="M5 2.5h6l-.7 4.2 1.9 2v1.1H8.2v3H7.3v-3H3.8V8.7l1.9-2Z" /><path {...common} d="m2.4 2.3 10.8 10.8" /></>;
      break;
    case "forward":
      body = <path {...common} d="M3 3.2h5.2v3.5H3Zm5.2 1.7 4.3 2.8-4.3 2.8V8.2H5.4" />;
      break;
    case "folder":
      body = <path {...common} d="M2 4.2c0-.7.5-1.1 1.2-1.1h2.5l1.2 1.4h4.9c.7 0 1.2.5 1.2 1.1v6c0 .7-.5 1.2-1.2 1.2H3.2c-.7 0-1.2-.5-1.2-1.1Z" />;
      break;
    case "archive":
      body = <><path {...common} d="M2.5 3.2h11v2.5h-11zM3.5 5.7v6.8h9V5.7M6.3 8h3.4" /></>;
      break;
    case "trash":
      body = <path {...common} d="M3 4h10M6 4V2.8h4V4M4.2 4l.7 8.8h6.2l.7-8.8M6.4 6.3v4M9.6 6.3v4" />;
      break;
    case "new-thread":
      body = <><path {...common} d="M3 3h10v7H7l-4 3Z" /><path {...common} d="M8 5v4M6 7h4" /></>;
      break;
    case "worktree":
      body = <><rect {...common} x="2.4" y="2.4" width="6" height="6" rx="1" /><rect {...common} x="7.6" y="7.6" width="6" height="6" rx="1" /></>;
      break;
    case "icon":
      body = <><circle {...common} cx="8" cy="8" r="5.6" /><circle cx="6" cy="6.7" r=".8" fill="currentColor" /><circle cx="10" cy="6.7" r=".8" fill="currentColor" /><path {...common} d="M5.5 9.7c.8 1 1.7 1.5 2.5 1.5s1.7-.5 2.5-1.5" /></>;
      break;
    case "shelve":
      body = <path {...common} d="M3 4.5h10M4 4.5v7.5h8V4.5M8 7v3.5M6.5 9l1.5 1.5L9.5 9" />;
      break;
    case "unshelve":
      body = <path {...common} d="M3 4.5h10M4 4.5v7.5h8V4.5M8 10.5V7M6.5 8.5 8 7l1.5 1.5" />;
      break;
    case "cancel":
      body = <path {...common} d="m4 4 8 8m0-8-8 8" />;
      break;
  }
  return (
    <svg className="row-action-icon" width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
      {body}
    </svg>
  );
}
