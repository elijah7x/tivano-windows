// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-18.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F06 runtime-mode picker — the four frozen modes (Provider.swift @
// v3.4.0), ported as the composer's PermissionMenu chip
// (ComposerView.swift @ v3.4.0): one chip button carrying the mode's
// icon, title and chevron, opening a menu with a checkmark on the
// active mode. Persisted per thread; applies to the NEXT turn, never
// retargets a running one.

import { useEffect, useRef, useState } from "react";
import {
  RUNTIME_MODES,
  runtimeModesForProvider,
  supportedRuntimeMode,
  type ChatThread,
  type RuntimeMode,
} from "../../shared/types";
import { useT } from "../locale";
import { tryCall } from "../client";
import { RUNTIME_MODE_SYMBOL, RuntimeModeIcon } from "./StatusIcons";
import { PopoverItem, PopoverMenu, PopoverSectionHeader } from "./ChromeControls";
import { anchoredPopoverPortal, anchoredPopoverStyle, useAnchoredPopover } from "../useAnchoredPopover";

export { RUNTIME_MODE_SYMBOL, RUNTIME_MODES };

export const RUNTIME_MODE_TITLE: Record<RuntimeMode, string> = {
  supervised: "Supervised",
  autoAcceptEdits: "Auto-accept edits",
  auto: "Auto",
  fullAccess: "Full access",
};
export const RUNTIME_MODE_SUMMARY: Record<RuntimeMode, string> = {
  supervised: "Asks before commands and file changes",
  autoAcceptEdits: "Edits files freely, asks before other actions",
  auto: "The provider's reviewer approves routine actions",
  fullAccess: "Runs commands and edits without asking",
};

/** Rows inside the frozen PermissionMenu popover. Exported so the port's
 *  ordering, provider filtering, row copy and checkmarks can be tested
 *  without depending on browser-only anchored positioning. */
export function RuntimeModeMenuContent(props: {
  provider: string;
  mode: RuntimeMode;
  onChoose: (mode: RuntimeMode) => void;
}): React.JSX.Element {
  const t = useT();
  const active = supportedRuntimeMode(props.provider, props.mode);
  return (
    <>
      <PopoverSectionHeader title={t("Permissions")} />
      {runtimeModesForProvider(props.provider).map((m) => (
        <PopoverItem
          key={m}
          role="menuitemradio"
          aria-checked={m === active}
          checked={m === active}
          className="runtime-mode-row"
          leading={
            <span className="runtime-mode-row-icon" aria-hidden="true">
              <RuntimeModeIcon mode={m} label={t(RUNTIME_MODE_TITLE[m])} />
            </span>
          }
          title={<span className="suggest-name">{t(RUNTIME_MODE_TITLE[m])}</span>}
          onMouseDown={(e) => {
            e.preventDefault();
            props.onChoose(m);
          }}
        />
      ))}
    </>
  );
}

export function RuntimeModePicker(props: {
  thread: ChatThread;
  readOnly: boolean;
}): React.JSX.Element {
  const t = useT();
  // Frozen decoder default: records without a provider are Codex; records
  // without a readable mode come back supervised rather than over-privileged.
  const provider = props.thread.provider ?? "codex";
  const mode = supportedRuntimeMode(provider, props.thread.runtimeMode ?? "supervised");
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const { popRef, position } = useAnchoredPopover<HTMLDivElement>({
    open,
    targetKey: open ? `${props.thread.id}:permissions` : null,
    anchorRef: buttonRef,
    estimatedSize: { width: 230, height: 180 },
    preferredSide: "top",
    align: "end",
    constrainSideHeight: true,
    gap: 6,
  });
  useEffect(() => {
    if (!open) return;
    const down = (event: MouseEvent): void => {
      const target = event.target as Node | null;
      if (!target) return;
      if (buttonRef.current?.contains(target) || popRef.current?.contains(target)) return;
      setOpen(false);
    };
    const key = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    };
    const blur = (): void => setOpen(false);
    document.addEventListener("mousedown", down, true);
    document.addEventListener("keydown", key, true);
    window.addEventListener("blur", blur);
    return () => {
      document.removeEventListener("mousedown", down, true);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", blur);
    };
  }, [open, popRef]);

  const choose = (m: RuntimeMode) => {
    setOpen(false);
    tryCall("threads:set-runtime-mode", {
      threadId: props.thread.id,
      mode: supportedRuntimeMode(provider, m),
    });
  };

  return (
    <span className="runtime-mode-picker" data-runtime-mode={mode}>
      <button
        ref={buttonRef}
        type="button"
        className={`runtime-mode-chip composer-chip${open ? " on" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t("Permissions")}
        title={`${t(RUNTIME_MODE_TITLE[mode])} · ${t(RUNTIME_MODE_SUMMARY[mode])}`}
        disabled={props.readOnly}
        onKeyDown={(event) => {
          if (event.key === "Escape" && open) event.stopPropagation();
        }}
        onClick={() => setOpen((o) => !o)}
      >
        <RuntimeModeIcon mode={mode} label={t(RUNTIME_MODE_TITLE[mode])} />
        <span className="runtime-mode-chip-label">{t(RUNTIME_MODE_TITLE[mode])}</span>
        <span className="chip-chev" aria-hidden="true">▾</span>
      </button>
      {open && anchoredPopoverPortal(
        <PopoverMenu
          ref={popRef}
          className="runtime-mode-menu"
          role="menu"
          aria-label={t("Permissions")}
          style={anchoredPopoverStyle(position, { zIndex: 40 })}
          onKeyDown={(event) => {
            if (event.key === "Escape") event.stopPropagation();
          }}
        >
          <RuntimeModeMenuContent provider={provider} mode={mode} onChoose={choose} />
        </PopoverMenu>
      )}
    </span>
  );
}
