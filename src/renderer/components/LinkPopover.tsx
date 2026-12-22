// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F04/P2-86 link popover — ported from Tivano for macOS v3.4.0
// (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/UI/Markdown/LinkPopover.swift
// A right-click on a chat link opens a transient menu under the link's own
// bounds with the universal rows Open Link and Copy link. Pull-request links
// use the same rows; v3.4.0 has no Merge row or helper handoff here.
//
// Transient like the frozen NSPopover(.transient): outside mousedown,
// Escape and scroll all close it; the rows take no focus.

import { useEffect } from "react";
import { useT } from "../locale";
import { tryCall } from "../client";
import { PopoverItem, PopoverMenu } from "./ChromeControls";

export interface LinkPopoverState {
  href: string;
  /** Viewport point the popover's top-left anchors at (link bounds). */
  x: number;
  y: number;
  /** The chat whose timeline holds the link; its working directory resolves
   *  a relative file when the row is opened. */
  chatId?: string | undefined;
}

export function LinkPopover(props: {
  state: LinkPopoverState;
  onClose: () => void;
}): React.JSX.Element {
  const t = useT();
  const { state, onClose } = props;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    const onDown = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest(".link-pop")) onClose();
    };
    // Close on a USER scroll gesture (frozen transient) — `scroll`
    // itself also catches the timeline's in-flight auto-scroll and
    // would kill a menu opened right after sending; wheel/touchmove
    // only fire from real input.
    const onScroll = () => onClose();
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("wheel", onScroll, true);
    document.addEventListener("touchmove", onScroll, true);
    window.addEventListener("blur", onClose);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("blur", onClose);
      document.removeEventListener("wheel", onScroll, true);
      document.removeEventListener("touchmove", onScroll, true);
    };
  }, [onClose]);

  // Keep the menu inside the window (frozen relies on NSPopover's own
  // edge flipping — a plain clamp is the honest equivalent here).
  const x = Math.min(state.x, Math.max(8, window.innerWidth - 200));
  const y = Math.min(state.y, Math.max(8, window.innerHeight - 96));
  return (
    <PopoverMenu
      scrolls={false}
      className="link-pop"
      role="menu"
      aria-label={t("Link")}
      style={{ left: x, top: y }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <PopoverItem
        role="menuitem"
        className="suggest-row"
        leading={<span className="dl-icon" aria-hidden="true">🌐</span>}
        title={<span className="suggest-name">{t("Open Link")}</span>}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          onClose();
          // P2-31: the popover's chatId is the chat whose timeline held
          // the link — its working directory resolves a relative file.
          tryCall("links:open-external", {
            url: state.href,
            threadId: state.chatId,
          });
        }}
      />
      <PopoverItem
        role="menuitem"
        className="suggest-row"
        leading={<span className="dl-icon" aria-hidden="true">🔗</span>}
        title={<span className="suggest-name">{t("Copy link")}</span>}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          onClose();
          void navigator.clipboard.writeText(state.href);
        }}
      />
    </PopoverMenu>
  );
}
