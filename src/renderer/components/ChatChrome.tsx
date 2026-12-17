// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-17.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Chat chrome title and branch tag, translated from macOS v3.4.0
// Tivano/App/Views/Chat/ChatView.swift (ChatChromeRow, ChatChromeTitleMenu)
// and Tivano/UI/Chrome/Popovers.swift. SwiftUI/AppKit alerts, menus and
// anchored popovers become React/DOM controls; sizes, wording and behavior
// follow the frozen source.

import { useEffect, useRef, useState } from "react";
import type { BranchListResult, GitBranchRow } from "../../shared/types";
import { callApi } from "../client";
import { useT } from "../locale";
import { anchoredPopoverStyle, useAnchoredPopover } from "../useAnchoredPopover";
import {
  ChromeButton,
  ChromeTextInput,
  PopoverDivider,
  PopoverItem,
  PopoverMenu,
  PopoverSectionHeader,
} from "./ChromeControls";
import { branchButtonLabel } from "./BranchMenu";
import { TruncatedText } from "../textTruncation";

export function ChatChromeTitle(props: {
  threadId: string;
  title: string;
  readOnly?: boolean | undefined;
}): React.JSX.Element {
  const t = useT();
  const untitled = props.title === "" || props.title === "New thread";
  const shownTitle = untitled ? t("New thread") : props.title;
  const [menuOpen, setMenuOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [renameText, setRenameText] = useState(props.title);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const { popRef: menuRef, position: menuPos } = useAnchoredPopover<HTMLDivElement>({
    open: menuOpen,
    targetKey: menuOpen ? props.threadId : null,
    anchorRef: buttonRef,
    estimatedSize: { width: 210, height: 92 },
    preferredSide: "bottom",
    align: "start",
    constrainSideHeight: true,
    gap: 4,
    layoutKey: props.threadId,
  });

  useEffect(() => {
    setMenuOpen(false);
    setRenaming(false);
    setRenameText(props.title);
  }, [props.threadId, props.title]);

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (event: MouseEvent): void => {
      const target = event.target as Node | null;
      if (!target) return;
      if (buttonRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setMenuOpen(false);
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen, menuRef]);

  useEffect(() => {
    if (!renaming) return;
    const frame = requestAnimationFrame(() => inputRef.current?.select());
    return () => cancelAnimationFrame(frame);
  }, [renaming]);

  const submitRename = (): void => {
    const title = renameText.trim();
    if (title) {
      void callApi("threads:rename", { id: props.threadId, title }).catch(() => {});
    }
    setRenaming(false);
  };

  return (
    <span className="chat-title-root">
      <button
        ref={buttonRef}
        type="button"
        className={`chat-title-btn${untitled ? " empty" : ""}`}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-label={t("Thread title")}
        title={t("Thread title — click to copy or rename")}
        disabled={props.readOnly === true}
        onClick={() => {
          setRenameText(shownTitle);
          setMenuOpen((open) => !open);
        }}
      >
        {shownTitle}
      </button>
      {menuOpen && (
        <PopoverMenu
          ref={menuRef}
          className="chat-title-menu"
          role="menu"
          aria-label={t("Thread title")}
          style={anchoredPopoverStyle(menuPos)}
        >
          <PopoverSectionHeader title={t("Thread title")} />
          <PopoverItem
            role="menuitem"
            title={t("Copy title")}
            leading={<span aria-hidden="true">⧉</span>}
            onClick={() => {
              setMenuOpen(false);
              void navigator.clipboard?.writeText(shownTitle);
            }}
          />
          <PopoverDivider />
          <PopoverItem
            role="menuitem"
            title={t("Rename…")}
            leading={<span aria-hidden="true">✎</span>}
            onClick={() => {
              setMenuOpen(false);
              setRenameText(shownTitle);
              setRenaming(true);
            }}
          />
        </PopoverMenu>
      )}
      {renaming && (
        <div className="chat-rename-backdrop" role="presentation" onMouseDown={() => setRenaming(false)}>
          <form
            className="chat-rename-dialog"
            role="dialog"
            aria-modal="true"
            aria-label={t("Rename thread")}
            onMouseDown={(event) => event.stopPropagation()}
            onSubmit={(event) => {
              event.preventDefault();
              submitRename();
            }}
          >
            <h2>{t("Rename thread")}</h2>
            <label className="chat-rename-field">
              <span>{t("Title")}</span>
              <ChromeTextInput
                ref={inputRef}
                value={renameText}
                onChange={(event) => setRenameText(event.target.value)}
                spellCheck={false}
              />
            </label>
            <div className="chat-rename-actions">
              <ChromeButton type="button" onClick={() => setRenaming(false)}>
                {t("Cancel")}
              </ChromeButton>
              <ChromeButton type="submit" prominent disabled={renameText.trim().length === 0}>
                {t("Rename")}
              </ChromeButton>
            </div>
          </form>
        </div>
      )}
    </span>
  );
}

export function ChatBranchTag(props: {
  threadId: string;
  worktree: boolean;
  directory?: string | null | undefined;
  refreshKey?: string | number | undefined;
  active?: boolean | undefined;
  onOpenChanges(): void;
}): React.JSX.Element | null {
  const t = useT();
  const [rows, setRows] = useState<GitBranchRow[]>([]);
  const [detached, setDetached] = useState(false);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const generation = useRef(0);
  const { threadId, directory } = props;

  useEffect(() => {
    const mine = ++generation.current;
    setRows([]);
    setDetached(false);
    setUnavailable(null);
    setLoaded(false);
    callApi("git:branches", { threadId })
      .then((result) => {
        if (generation.current !== mine) return;
        const branches = result as BranchListResult;
        if (branches.kind === "ready") {
          setRows(branches.branches);
          setDetached(branches.detached);
          setUnavailable(null);
        } else {
          setRows([]);
          setDetached(false);
          setUnavailable(branches.reason);
        }
        setLoaded(true);
      })
      .catch(() => {
        if (generation.current !== mine) return;
        setRows([]);
        setDetached(false);
        setUnavailable("ipc-failed");
        setLoaded(true);
      });
    return () => {
      if (generation.current === mine) generation.current += 1;
    };
  }, [threadId, directory, props.worktree, props.refreshKey]);

  if (!loaded || unavailable !== null) return null;
  const current = rows.find((branch) => branch.isCurrent)?.name;
  const label = branchButtonLabel(t, { loaded, detached, current, unavailable });
  const pathText = props.directory ?? "";
  const helpText = pathText
    ? t("%@ - click to open Changes · Git").replace("%@", `${label} · ${pathText}`)
    : t("%@ - click to open Changes · Git").replace("%@", label);
  return (
    <button
      type="button"
      className={`chat-branch-tag${props.active === true ? " active" : ""}`}
      data-worktree={props.worktree ? "true" : undefined}
      title={helpText}
      aria-label={label}
      onClick={props.onOpenChanges}
    >
      <span className="chat-branch-tag-icon" aria-hidden="true">
        {props.worktree ? "◫" : "⎇"}
      </span>
      <TruncatedText text={label} mode="middle" className="chat-branch-tag-label" />
    </button>
  );
}
