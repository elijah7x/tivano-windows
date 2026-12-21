// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-19.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Settings › Conversation. Ported from Tivano for macOS v3.4.0
// (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/App/Views/Settings/ConversationSettingsPage.swift
//   Tivano/App/Views/Settings/QuickChatSettingsSection.swift
//   Tivano/App/Views/Composer/DownloadsPopover.swift (recent-downloads switch)
//   Tivano/Core/Models/Provider.swift (WorkspaceMode)
// The Windows translation keeps the frozen section order, row copy,
// miniature new-thread stage, picker values and one-shot guidance shimmer.
// SwiftUI menus become small DOM popovers; the model chip exposes the
// preset choices the Windows new-thread default engine already implements.
// Show thinking, Working line and Recent downloads stay reachable because
// their backing Windows behavior still ships.

import { useEffect, useRef, useState, type ReactNode } from "react";
import type { AppInfo, Settings } from "../../shared/types";
import { RUNTIME_MODES, type RuntimeMode } from "../../shared/types";
import {
  newChatPresetChoices,
  newChatPresetStatus,
  newChatPresetTitle,
  newChatProviderAvailable,
} from "../../shared/newChatDefault";
import {
  acceleratorFromChord,
  chordFromEvent,
  chordLabel,
  defaultChord,
  effectiveChord,
  isModifierKey,
  keyLabel,
  sameChord,
  type KeyChord,
} from "../../shared/shortcuts";
import { api, tryCall } from "../client";
import { playFinishChime } from "../finishChime";
import { useT } from "../locale";
import {
  ChromeCard,
  ChromeRow,
  ChromeRowDivider,
  ChromeSection,
  ChromeSelect,
  ChromeSwitch,
  ChromeVisualPicker,
} from "./ChromeControls";
import {
  RUNTIME_MODE_SUMMARY,
  RUNTIME_MODE_TITLE,
} from "./RuntimeModePicker";
import { RuntimeModeIcon } from "./StatusIcons";

const WORKSPACE_MODE_SUMMARY = {
  auto: "Edits your project folder directly, and creates a Git worktree when another chat is already active there.",
  local: "Edits files directly in your project folder.",
  worktree: "Isolates each chat in its own Git worktree copy. Non-Git folders stay local.",
} as const;

function WorkingLinePreview(props: { card: boolean }): React.JSX.Element {
  if (!props.card) {
    return (
      <svg width="42" height="28" viewBox="0 0 42 28" focusable="false">
        <line x1="8" y1="14" x2="34" y2="14" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <svg width="42" height="28" viewBox="0 0 42 28" focusable="false">
      <rect x="6" y="4" width="30" height="20" rx="4" fill="currentColor" opacity="0.24" />
      <rect x="10" y="10" width="22" height="3" rx="1.5" fill="currentColor" opacity="0.72" />
      <rect x="10" y="16" width="14" height="3" rx="1.5" fill="currentColor" opacity="0.42" />
    </svg>
  );
}

function setSettings(patch: Record<string, unknown>): void {
  tryCall("settings:set", patch);
}

function SettingsSwitchRow(props: {
  title: string;
  detail?: string | undefined;
  checked: boolean;
  disabled?: boolean | undefined;
  dimmed?: boolean | undefined;
  onFlip: (next: boolean) => void;
}): React.JSX.Element {
  const t = useT();
  return (
    <ChromeRow
      className={props.dimmed === true ? "settings-row-dimmed" : undefined}
      title={t(props.title)}
      detail={props.detail ? t(props.detail) : undefined}
      control={
        <ChromeSwitch
          aria-label={t(props.title)}
          title={props.detail ? t(props.detail) : undefined}
          checked={props.checked}
          disabled={props.disabled}
          onChange={props.onFlip}
        />
      }
    />
  );
}

function StageCallout(props: {
  title: string;
  arrowPlacement?: "leading" | "trailing" | undefined;
}): React.JSX.Element {
  const t = useT();
  const arrow = <span className="stage-callout-arrow" aria-hidden="true">↑</span>;
  return (
    <span className="stage-callout" aria-hidden="true">
      {(props.arrowPlacement ?? "leading") === "leading" && arrow}
      <span>{t(props.title)}</span>
      {props.arrowPlacement === "trailing" && arrow}
    </span>
  );
}

interface StageOption {
  value: string;
  label: string;
  chipLabel?: string | undefined;
  detail?: string | undefined;
  disabled?: boolean | undefined;
  icon?: ReactNode;
}

function StageSelect(props: {
  ariaLabel: string;
  menuTitle: string;
  value: string;
  options: readonly StageOption[];
  onChange: (value: string) => void;
  shimmerDelay?: number | undefined;
  title?: string | undefined;
  className?: string | undefined;
}): React.JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLSpanElement>(null);
  const current = props.options.find((option) => option.value === props.value) ?? props.options[0];

  useEffect(() => {
    if (!open || typeof document === "undefined" || typeof window === "undefined") return;
    const down = (event: MouseEvent): void => {
      const target = event.target as Node | null;
      if (target && rootRef.current?.contains(target)) return;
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
  }, [open]);

  return (
    <span ref={rootRef} className={`stage-select${open ? " open" : ""}${props.className ? ` ${props.className}` : ""}`}>
      <button
        type="button"
        className={`stage-chip shimmer${open ? " active" : ""}`}
        style={{ "--stage-shimmer-delay": `${0.08 + (props.shimmerDelay ?? 0)}s` } as React.CSSProperties}
        aria-label={props.ariaLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        title={props.title}
        onClick={() => setOpen((value) => !value)}
      >
        {current?.icon && <span className="stage-chip-icon" aria-hidden="true">{current.icon}</span>}
        <span className="stage-chip-text">{current?.chipLabel ?? current?.label ?? ""}</span>
        <span className="stage-chip-chevron" aria-hidden="true">▾</span>
      </button>
      {open && (
        <span className="stage-menu" role="menu" aria-label={props.ariaLabel}>
          <span className="stage-menu-title">{t(props.menuTitle)}</span>
          {props.options.map((option) => (
            <button
              key={option.value || "last-selection"}
              type="button"
              role="menuitemradio"
              aria-checked={option.value === props.value}
              className={`stage-menu-item${option.value === props.value ? " selected" : ""}`}
              disabled={option.disabled}
              title={option.detail}
              onClick={() => {
                props.onChange(option.value);
                setOpen(false);
              }}
            >
              <span className="stage-menu-check" aria-hidden="true">{option.value === props.value ? "✓" : ""}</span>
              {option.icon && <span className="stage-menu-icon" aria-hidden="true">{option.icon}</span>}
              <span className="stage-menu-label">{option.label}</span>
            </button>
          ))}
        </span>
      )}
    </span>
  );
}

function MiniatureSidebarStrip(): React.JSX.Element {
  const bar = (width: number, opacity: number) => (
    <span
      className="mini-sidebar-bar"
      style={{ width, opacity }}
      aria-hidden="true"
    />
  );
  return (
    <div className="mini-sidebar" aria-hidden="true">
      <div className="mini-sidebar-dots">
        <span />
        <span />
        <span />
      </div>
      <div className="mini-sidebar-group">
        <span className="mini-sidebar-heading" style={{ width: 22 }} />
        {bar(48, 1)}
        {bar(38, 0.65)}
        {bar(44, 0.65)}
      </div>
      <div className="mini-sidebar-group">
        <span className="mini-sidebar-heading" style={{ width: 26 }} />
        {bar(42, 0.65)}
        {bar(32, 0.65)}
      </div>
    </div>
  );
}

function DefaultLocationChip(props: { settings: Settings }): React.JSX.Element {
  const t = useT();
  const value = props.settings.newThreadLocation ?? "recent";
  const options: StageOption[] = [
    {
      value: "recent",
      label: t("Follow the latest chat"),
      chipLabel: t("Place in: %@", t("Follow the latest chat")),
      icon: <span className="stage-glyph">↻</span>,
    },
    {
      value: "standalone",
      label: t("No project"),
      chipLabel: t("Place in: %@", t("No project")),
      icon: <span className="stage-glyph">▢</span>,
    },
  ];
  return (
    <StageSelect
      ariaLabel={t("Where new threads go")}
      menuTitle="Default location"
      value={value}
      options={options}
      shimmerDelay={0}
      title={t("By default, follow the latest chat's location, including Tasks. Applies only to ordinary new chats; creating a chat from a project still places it in that project.")}
      onChange={(next) => setSettings({ newThreadLocation: next })}
    />
  );
}

function DefaultPermissionMenu(props: { settings: Settings }): React.JSX.Element {
  const t = useT();
  const value = props.settings.defaultRuntimeMode ?? "fullAccess";
  const options: StageOption[] = RUNTIME_MODES.map((mode) => ({
    value: mode,
    label: t(RUNTIME_MODE_TITLE[mode]),
    detail: t(RUNTIME_MODE_SUMMARY[mode]),
    icon: <RuntimeModeIcon mode={mode} />,
  }));
  return (
    <StageSelect
      ariaLabel={t("Default permission")}
      menuTitle="Permissions"
      value={value}
      options={options}
      shimmerDelay={0.2}
      title={`${t(RUNTIME_MODE_TITLE[value])} · ${t(RUNTIME_MODE_SUMMARY[value])}`}
      onChange={(next) => setSettings({ defaultRuntimeMode: next as RuntimeMode })}
    />
  );
}

function DefaultModelStageChip(props: {
  settings: Settings;
  info: AppInfo;
}): React.JSX.Element {
  const t = useT();
  const { settings, info } = props;
  const pairs = settings.hydraPairs ?? [];
  const ctx = {
    hydraOn: settings.hydraEnabled !== false,
    providerId: info.mode,
    providerAvailable: newChatProviderAvailable(info.mode, info.codex),
  };
  const chosen = settings.newThreadDefaultPairId;
  const status = newChatPresetStatus(chosen, pairs, ctx);
  const usable = new Set(newChatPresetChoices(pairs, ctx).map((pair) => pair.id));
  const titleFor = (pair: (typeof pairs)[number]): string =>
    newChatPresetTitle(
      pair,
      (provider) => t("Any %@ model", provider),
      (lead) => t("%@ + itself", lead),
    );
  const chosenPair = pairs.find((pair) => pair.id === chosen);
  const currentTitle = chosenPair ? titleFor(chosenPair) : t("Last selection");
  const displayed = status === "unavailable" ? t("%@ (unavailable)", currentTitle) : currentTitle;
  const options: StageOption[] = [
    {
      value: "",
      label: t("Last selection"),
      icon: <span className="stage-glyph">↻</span>,
    },
    ...pairs
      .filter((pair) => usable.has(pair.id) || pair.id === chosen)
      .map((pair) => ({
        value: pair.id,
        label: usable.has(pair.id) ? titleFor(pair) : t("%@ (unavailable)", titleFor(pair)),
        icon: <span className="stage-glyph">◈</span>,
      })),
  ];
  const help = [
    displayed,
    t("Project combos take priority. Otherwise, Last selection uses the current or most recent model; a selected model stays fixed."),
    status === "unavailable" ? t("The selected pairing is unavailable. New chats will use Last selection.") : "",
  ].filter(Boolean).join("\n");
  return (
    <StageSelect
      ariaLabel={t("Default model and sub-agents")}
      menuTitle="Default model"
      value={chosen ?? ""}
      options={options}
      shimmerDelay={0.1}
      title={help}
      className="stage-model-select"
      onChange={(next) => setSettings({ newThreadDefaultPairId: next || null })}
    />
  );
}

function StageSendIcon(): React.JSX.Element {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M8 12.5v-8m0 0L4.8 7.7M8 4.5l3.2 3.2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function StageAttachIcon(): React.JSX.Element {
  return (
    <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M10.9 4.2 6.4 8.7a1.55 1.55 0 0 0 2.2 2.2l4.4-4.4a3.05 3.05 0 0 0-4.3-4.3l-4.8 4.8" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function NewThreadStagePreview(props: {
  settings: Settings;
  info: AppInfo;
}): React.JSX.Element {
  const t = useT();
  return (
    <div className="new-thread-stage-wrap" data-testid="new-thread-stage-preview">
      <div className="new-thread-stage">
        <MiniatureSidebarStrip />
        <div className="mini-sidebar-divider" aria-hidden="true" />
        <div className="new-thread-stage-main">
          <div className="stage-top-row" aria-hidden="true">
            <span className="stage-overflow-pill">•••</span>
          </div>
          <div className="stage-hero">
            <div className="stage-question">{t("What should we build?")}</div>
            <div className="stage-location-stack">
              <DefaultLocationChip settings={props.settings} />
              <StageCallout title="Where new threads go" />
            </div>
          </div>
          <div className="stage-composer-zone">
            <div className="stage-composer-card">
              <div className="stage-composer-ghost" aria-hidden="true" />
              <div className="stage-composer-controls">
                <DefaultModelStageChip settings={props.settings} info={props.info} />
                <span className="stage-control-spacer" />
                <span className="stage-round-icon" aria-hidden="true"><StageAttachIcon /></span>
                <DefaultPermissionMenu settings={props.settings} />
                <span className="stage-send-icon" aria-hidden="true"><StageSendIcon /></span>
              </div>
            </div>
            <div className="stage-chip-callouts">
              <StageCallout title="Default model and sub-agents" />
              <span className="stage-control-spacer" />
              <StageCallout title="Default permission" arrowPlacement="trailing" />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function WorkspaceModePreview(props: { mode: "auto" | "local" | "worktree" }): React.JSX.Element {
  if (props.mode === "auto") {
    return (
      <svg width="34" height="30" viewBox="0 0 34 30" aria-hidden="true">
        <path d="M7 21c4-8 9-12 17-14-2 8-6 14-14 17" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        <path d="M23 5l2-2m2 5 2-1m-5 7 2 1m-17 4-2 2m2-7-2-1" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
      </svg>
    );
  }
  if (props.mode === "local") {
    return (
      <svg width="34" height="30" viewBox="0 0 34 30" aria-hidden="true">
        <path d="M5 10a3 3 0 0 1 3-3h5l3 3h10a3 3 0 0 1 3 3v9a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3Z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
      </svg>
    );
  }
  return (
    <svg width="34" height="30" viewBox="0 0 34 30" aria-hidden="true">
      <path d="M9 7v16m0-10c8 0 7-7 16-7M9 13c8 0 7 7 16 7" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <circle cx="9" cy="7" r="2.4" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="25" cy="6" r="2.4" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="25" cy="20" r="2.4" fill="none" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  );
}

function quickChatCaps(chord: KeyChord, isDarwin: boolean): string[] {
  const key = keyLabel(chord.key) ?? chord.key;
  if (isDarwin) {
    return [
      ...(chord.ctrl ? ["⌃"] : []),
      ...(chord.alt ? ["⌥"] : []),
      ...(chord.shift ? ["⇧"] : []),
      ...(chord.mod ? ["⌘"] : []),
      key,
    ];
  }
  return [
    ...(chord.mod ? ["Ctrl"] : []),
    ...(chord.alt ? ["Alt"] : []),
    ...(chord.shift ? ["Shift"] : []),
    key,
  ];
}

function quickChatRefusal(chord: KeyChord, isDarwin: boolean): string | null {
  if (isModifierKey(chord.key)) return "Add a key to the modifiers.";
  if (!chord.mod && !chord.ctrl && !chord.alt) {
    return isDarwin
      ? "Add ⌘, ⌃ or ⌥ so the shortcut works in every app."
      : "Add Ctrl or Alt so the shortcut works in every app.";
  }
  if (!isDarwin && acceleratorFromChord(chord) === null) {
    return "This key cannot be a shortcut.";
  }
  return null;
}

function QuickChatShortcutRecorder(props: { settings: Settings }): React.JSX.Element {
  const t = useT();
  const isDarwin = (() => {
    try {
      return api().platform === "darwin";
    } catch {
      return false;
    }
  })();
  const overrides = props.settings.shortcuts ?? {};
  const chord = effectiveChord("quickChat", overrides, isDarwin);
  const [recording, setRecording] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [verdict, setVerdict] = useState<"listening" | "rejected" | "accepted">("listening");
  const [caps, setCaps] = useState<string[]>([isDarwin ? "⌘" : "Ctrl"]);
  const rootRef = useRef<HTMLSpanElement>(null);
  const enabled = props.settings.quickChatEnabled === true;

  const save = (next: Record<string, KeyChord | null>) => setSettings({ shortcuts: next });
  const close = (): void => {
    setRecording(false);
    setMessage(null);
    setVerdict("listening");
    setCaps([isDarwin ? "⌘" : "Ctrl"]);
  };
  const commit = (captured: KeyChord) => {
    const next = { ...overrides };
    const fallback = defaultChord("quickChat", isDarwin);
    if (fallback && sameChord(captured, fallback)) delete next.quickChat;
    else next.quickChat = captured;
    save(next);
  };

  useEffect(() => {
    if (!recording || typeof document === "undefined" || typeof window === "undefined") return;
    const session = {
      latched: null as KeyChord | null,
      verdict: "listening" as "listening" | "rejected" | "accepted",
      heldKey: null as string | null,
      finishing: false,
    };
    let finishTimer = 0;
    const stillHolding = (event: KeyboardEvent): boolean =>
      event.ctrlKey || event.altKey || event.shiftKey || event.metaKey;
    const resetRejected = (): void => {
      session.latched = null;
      session.verdict = "listening";
      setVerdict("listening");
      setMessage(null);
      setCaps([isDarwin ? "⌘" : "Ctrl"]);
    };
    const finishIfReady = (event: KeyboardEvent): void => {
      if (!session.latched || session.finishing || session.heldKey || stillHolding(event)) return;
      if (session.verdict === "rejected") {
        resetRejected();
        return;
      }
      if (session.verdict !== "accepted") return;
      session.finishing = true;
      const latched = session.latched;
      finishTimer = window.setTimeout(() => {
        commit(latched);
        close();
      }, 300);
    };
    const previewFor = (event: KeyboardEvent): void => {
      const flags = chordFromEvent({
        code: "KeyA",
        ctrlKey: event.ctrlKey,
        altKey: event.altKey,
        shiftKey: event.shiftKey,
        metaKey: event.metaKey,
      }, isDarwin);
      if (!flags.mod && !flags.ctrl && !flags.alt && !flags.shift) {
        setCaps([isDarwin ? "⌘" : "Ctrl"]);
        return;
      }
      const parts = quickChatCaps(flags, isDarwin);
      setCaps([...parts.slice(0, -1), "A"]);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape" && !stillHolding(event)) {
        close();
        return;
      }
      if (event.repeat || session.finishing) return;
      if (isModifierKey(event.code)) {
        if (!session.latched) previewFor(event);
        return;
      }
      const captured = chordFromEvent(event, isDarwin);
      const why = quickChatRefusal(captured, isDarwin);
      session.latched = captured;
      session.heldKey = event.code;
      session.verdict = why ? "rejected" : "accepted";
      setVerdict(session.verdict);
      setMessage(why);
      setCaps(quickChatCaps(captured, isDarwin));
    };
    const onKeyUp = (event: KeyboardEvent): void => {
      event.preventDefault();
      event.stopPropagation();
      if (session.heldKey === event.code) session.heldKey = null;
      if (session.finishing) return;
      if (isModifierKey(event.code) && !session.latched) {
        previewFor(event);
        return;
      }
      if (!stillHolding(event)) finishIfReady(event);
    };
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("keyup", onKeyUp, true);
    return () => {
      window.clearTimeout(finishTimer);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("keyup", onKeyUp, true);
    };
    // The session reads the latest overrides only when it commits below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recording, isDarwin]);

  useEffect(() => {
    if (!recording || typeof document === "undefined" || typeof window === "undefined") return;
    const down = (event: MouseEvent): void => {
      const target = event.target as Node | null;
      if (target && rootRef.current?.contains(target)) return;
      close();
    };
    const blur = (): void => close();
    document.addEventListener("mousedown", down, true);
    window.addEventListener("blur", blur);
    return () => {
      document.removeEventListener("mousedown", down, true);
      window.removeEventListener("blur", blur);
    };
    // close is deliberately stable enough for this ephemeral listener.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recording, isDarwin]);

  const clear = (): void => {
    save({ ...overrides, quickChat: null });
    close();
  };
  const reset = (): void => {
    const next = { ...overrides };
    delete next.quickChat;
    save(next);
    close();
  };

  return (
    <span ref={rootRef} className={`quick-shortcut-recorder${enabled ? "" : " disabled"}`}>
      <button
        type="button"
        className={`quick-shortcut-button${chord ? " set" : ""}${recording ? " recording" : ""}`}
        disabled={!enabled}
        aria-label={t("Shortcut")}
        aria-expanded={recording}
        onClick={() => {
          setMessage(null);
          setVerdict("listening");
          setCaps([isDarwin ? "⌘" : "Ctrl"]);
          setRecording((value) => !value);
        }}
      >
        {chord ? chordLabel(chord, isDarwin) : t("Record shortcut")}
      </button>
      {recording && (
        <span className={`quick-shortcut-popover ${verdict}`} role="dialog" aria-label={t("Press keys…")}>
          <span className="quick-keycaps" aria-hidden="true">
            {caps.map((cap, index) => (
              <span key={`${cap}-${index}`} className={`quick-keycap ${verdict}`}>{cap}</span>
            ))}
          </span>
          {message && <span className="quick-shortcut-message">{t(message)}</span>}
          <span className="quick-shortcut-actions">
            <button type="button" className="quick-shortcut-mini destructive" onClick={clear}>
              {t("Remove shortcut")}
            </button>
            <button type="button" className="quick-shortcut-mini" onClick={reset}>
              {t("Reset to default")}
            </button>
          </span>
        </span>
      )}
    </span>
  );
}

function QuickChatSettingsSection(props: { settings: Settings }): React.JSX.Element {
  const t = useT();
  const [registrationFailure, setRegistrationFailure] = useState<"unavailable" | "unmappable" | null>(null);
  const enabled = props.settings.quickChatEnabled === true;

  useEffect(() => {
    let live = true;
    void api()
      .invoke("quick:state", {})
      .then((state) => {
        if (!live) return;
        const quickState = state as {
          shortcutFailed?: boolean;
          shortcutFailure?: "unavailable" | "unmappable" | null;
        };
        setRegistrationFailure(
          quickState.shortcutFailure ?? (quickState.shortcutFailed === true ? "unavailable" : null),
        );
      })
      .catch(() => {
        if (live) setRegistrationFailure(null);
      });
    return () => {
      live = false;
    };
  }, [enabled, props.settings.shortcuts]);

  const failureDetail = registrationFailure === "unmappable"
    ? "This key cannot be registered as a global shortcut. Choose another."
    : "Another app or Windows is using this shortcut. Choose another.";
  const detail = `${t("Opens or hides the quick chat box.")}${
    enabled && registrationFailure ? ` ${t(failureDetail)}` : ""
  }`;
  return (
    <ChromeSection title={t("Quick chat")}>
      <ChromeCard>
        <SettingsSwitchRow
          title="Global shortcut"
          detail="Opens a quick chat box over any app. Return sends it as a new chat, placed and modelled like any other new chat."
          checked={enabled}
          onFlip={(next) => setSettings({ quickChatEnabled: next })}
        />
        <ChromeRowDivider />
        <ChromeRow
          className={enabled ? undefined : "settings-row-dimmed"}
          title={t("Shortcut")}
          detail={detail}
          control={<QuickChatShortcutRecorder settings={props.settings} />}
        />
      </ChromeCard>
    </ChromeSection>
  );
}

export function ConversationSettingsPage(props: {
  settings: Settings;
  info: AppInfo;
}): React.JSX.Element {
  const t = useT();
  const { settings } = props;
  const textGenOff = (settings.textGeneration ?? "automatic") === "off";
  const workspaceMode = settings.defaultWorkspaceMode ?? "auto";
  return (
    <>
      <ChromeSection title={t("New thread defaults")}>
        <p className="conversation-settings-intro">
          {t("This is how a new thread opens. Click any control to change its default.")}
        </p>
        <ChromeCard>
          <NewThreadStagePreview settings={settings} info={props.info} />
          <ChromeRowDivider />
          <ChromeRow
            title={t("Workspace")}
            detail={t(WORKSPACE_MODE_SUMMARY[workspaceMode])}
            control={
              <ChromeVisualPicker
                ariaLabel={t("Workspace")}
                value={workspaceMode}
                options={[
                  { value: "auto", label: t("Auto"), dataAttributes: { "data-workspace-mode": "auto" } },
                  { value: "local", label: t("Local"), dataAttributes: { "data-workspace-mode": "local" } },
                  { value: "worktree", label: t("New worktree"), dataAttributes: { "data-workspace-mode": "worktree" } },
                ]}
                renderPreview={(mode) => <WorkspaceModePreview mode={mode} />}
                onChange={(mode) => setSettings({ defaultWorkspaceMode: mode })}
              />
            }
          />
        </ChromeCard>
      </ChromeSection>

      <ChromeSection title={t("Conversation interface")}>
        <ChromeCard>
          <SettingsSwitchRow
            title="Show thinking"
            detail="The working line opens to the agent's thinking"
            checked={settings.showReasoning === true}
            onFlip={(next) => setSettings({ showReasoning: next })}
          />
          <ChromeRowDivider />
          <ChromeRow
            title={t("Working line")}
            detail={t("A card with the turn's progress bar, or a plain line")}
            control={
              <ChromeVisualPicker
                ariaLabel={t("Working line")}
                value={settings.showsWorkingCard !== false}
                options={[
                  { value: true, label: t("Card") },
                  { value: false, label: t("Line") },
                ]}
                renderPreview={(card) => <WorkingLinePreview card={card} />}
                onChange={(next) => setSettings({ showsWorkingCard: next })}
              />
            }
          />
          <ChromeRowDivider />
          <SettingsSwitchRow
            title="Chime when a turn finishes"
            detail="A soft chime, whether or not the thread is in view"
            checked={settings.chimeWhenFinished !== false}
            onFlip={(next) => {
              if (next) playFinishChime();
              setSettings({ chimeWhenFinished: next });
            }}
          />
          <ChromeRowDivider />
          <SettingsSwitchRow
            title="Composer predictions"
            detail={textGenOff
              ? "Turn on a background model in Settings › Model selection to use composer predictions."
              : "After a reply, suggests your likely next message in the empty composer; press Tab or → to use it."}
            checked={settings.promptPredictionsEnabled !== false}
            disabled={textGenOff}
            dimmed={textGenOff}
            onFlip={(next) => setSettings({ promptPredictionsEnabled: next })}
          />
          <ChromeRowDivider />
          <SettingsSwitchRow
            title="Thread cues"
            detail={textGenOff
              ? "Turn on a background model in Settings › Model selection to use thread cues."
              : "Shows a brief, objective note of what a thread is doing and where it stands when you hover it in the sidebar or open its header badge."}
            checked={settings.threadCuesEnabled === true}
            disabled={textGenOff}
            dimmed={textGenOff}
            onFlip={(next) => setSettings({ threadCuesEnabled: next })}
          />
          <ChromeRowDivider />
          <SettingsSwitchRow
            title="Recent downloads"
            detail="The attach button offers recent downloads first"
            checked={settings.recentDownloadsPicker !== false}
            onFlip={(next) => setSettings({ recentDownloadsPicker: next })}
          />
          <ChromeRowDivider />
          <SettingsSwitchRow
            title="Compact replies"
            detail="Ask models for short, direct answers without filler, repeated summaries, or unsolicited code dumps. Takes effect immediately on your next message without resetting existing chats."
            checked={settings.compactReplies === true}
            onFlip={(next) => setSettings({ compactReplies: next })}
          />
          <ChromeRowDivider />
          <SettingsSwitchRow
            title="Continue after the usage limit resets"
            detail="When a provider's usage limit stops a turn, wait for the advertised reset and send the continue message itself — a real request that spends from the account."
            checked={settings.autoContinueAfterLimit === true}
            onFlip={(next) => setSettings({ autoContinueAfterLimit: next })}
          />
          <ChromeRowDivider />
          <ChromeRow
            title={t("Prevent sleep while tasks are running")}
            detail={t("Prevents idle sleep while tasks run; “Keep computer and screen awake” also keeps the display lit. Closing the lid still sleeps unless the computer is plugged in with an external display.")}
            control={
              <ChromeSelect
                aria-label={t("Prevent sleep while tasks are running")}
                value={settings.taskSleepMode ?? "off"}
                onChange={(event) => setSettings({ taskSleepMode: event.target.value })}
              >
                <option value="off">{t("Off")}</option>
                <option value="system">{t("Keep computer awake")}</option>
                <option value="display">{t("Keep computer and screen awake")}</option>
              </ChromeSelect>
            }
          />
        </ChromeCard>
      </ChromeSection>

      <ChromeSection title={t("Thread list")}>
        <ChromeCard>
          <ChromeRow
            className={textGenOff ? "settings-row-dimmed" : undefined}
            title={t("Thread titles")}
            detail={t(textGenOff
              ? "Turn on a background model in Settings › Model selection to name threads automatically."
              : "Name once titles a chat from its first message. Keep updated renames it every few turns when the work moves on. Titles you set yourself never change.")}
            control={
              <ChromeSelect
                aria-label={t("Thread titles")}
                value={settings.threadTitles ?? "once"}
                disabled={textGenOff}
                onChange={(event) => setSettings({ threadTitles: event.target.value })}
              >
                <option value="once">{t("Name once")}</option>
                <option value="updated">{t("Keep updated")}</option>
              </ChromeSelect>
            }
          />
          <ChromeRowDivider />
          <SettingsSwitchRow
            title="Confirm before deleting threads"
            checked={settings.confirmBeforeDeleting !== false}
            onFlip={(next) => setSettings({ confirmBeforeDeleting: next })}
          />
          <ChromeRowDivider />
          <ChromeRow
            title={t("Auto-shelve projects")}
            detail={t("Shelve a project after its latest thread has been idle this long. Projects with running, unread or selected threads stay put.")}
            control={
              <ChromeSelect
                className="auto-shelve-select"
                aria-label={t("Auto-shelve projects")}
                value={settings.autoShelveDays ?? 0}
                onChange={(event) => setSettings({ autoShelveDays: Number(event.target.value) })}
              >
                <option value="0">{t("Never")}</option>
                <option value="3">{t("3 days")}</option>
                <option value="7">{t("7 days")}</option>
                <option value="14">{t("14 days")}</option>
              </ChromeSelect>
            }
          />
        </ChromeCard>
      </ChromeSection>

      <QuickChatSettingsSection settings={settings} />
    </>
  );
}
