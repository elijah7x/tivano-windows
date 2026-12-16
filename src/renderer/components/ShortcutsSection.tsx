// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-11-25.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Shortcuts settings section (F27): one row per command, the frozen
// section grouping, a per-row recorder that captures the next physical
// keydown, the frozen refusal rules verbatim (modifier-only, bare typing
// keys, system-reserved, already-owned), Remove/Reset actions and a
// per-section Reset once any binding is customized.

import { Fragment, useEffect, useState } from "react";
import { api, tryCall } from "../client";
import { useT } from "../locale";
import {
  SHORTCUT_SECTIONS,
  chordFromEvent,
  chordLabel,
  defaultChord,
  effectiveChord,
  isModifierKey,
  sameChord,
  shortcutRefusal,
  SHORTCUT_DETAILS,
  SHORTCUT_TITLES,
  type KeyChord,
  type ShortcutCommandId,
} from "../../shared/shortcuts";
import {
  ChromeButton,
  ChromeCard,
  ChromeRow,
  ChromeRowDivider,
  ChromeSection,
  ChromeSwitch,
} from "./ChromeControls";

type Overrides = Record<string, KeyChord | null>;

export function ShortcutsSection(props: {
  shortcuts: Overrides | undefined;
  /** v2.2.34 quick chat master switch — its chord sits in the window
   *  list below (rebindable like any other). */
  quickChatEnabled: boolean;
}): React.JSX.Element {
  const t = useT();
  const isDarwin = (() => {
    try {
      return api().platform === "darwin";
    } catch {
      return false;
    }
  })();
  const overrides = props.shortcuts ?? {};
  const [recording, setRecording] = useState<ShortcutCommandId | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [quickRegistrationFailed, setQuickRegistrationFailed] = useState(false);

  const save = (next: Overrides) => tryCall("settings:set", { shortcuts: next });

  const record = (id: ShortcutCommandId, chord: KeyChord) => {
    const next = { ...overrides };
    const dflt = defaultChord(id, isDarwin);
    if (dflt && sameChord(chord, dflt)) delete next[id];
    else next[id] = chord;
    save(next);
  };

  const clear = (id: ShortcutCommandId) => save({ ...overrides, [id]: null });
  const resetOne = (id: ShortcutCommandId) => {
    const next = { ...overrides };
    delete next[id];
    save(next);
  };
  const resetSection = (ids: readonly ShortcutCommandId[]) => {
    const next = { ...overrides };
    for (const id of ids) delete next[id];
    save(next);
  };

  // The recorder: capture-phase so the pressed key never reaches the
  // global dispatcher, inputs or modal key handlers while a recording is
  // armed. Escape cancels; a pure modifier press is ignored (the session
  // keeps listening); any other key is judged by the frozen refusal rules.
  useEffect(() => {
    if (!recording) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        setRecording(null);
        setRefusal(null);
        return;
      }
      if (isModifierKey(e.code)) return;
      const chord = chordFromEvent(e, isDarwin);
      const why = shortcutRefusal(chord, recording, overrides, isDarwin);
      if (why !== null) {
        setRefusal(why);
        return;
      }
      record(recording, chord);
      setRecording(null);
      setRefusal(null);
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
    // Overrides are read at press time — the live map is fine to snapshot
    // because a committed recording closes the listener immediately.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recording, isDarwin]);

  useEffect(() => {
    let live = true;
    void api()
      .invoke("quick:state", {})
      .then((r) => {
        if (live) setQuickRegistrationFailed((r as { shortcutFailed?: boolean }).shortcutFailed === true);
      })
      .catch(() => {
        if (live) setQuickRegistrationFailed(false);
      });
    return () => {
      live = false;
    };
  }, [props.quickChatEnabled, props.shortcuts]);

  const refusalText = (raw: string): string => {
    // The conflict refusal carries its owner id after the pipe.
    const [key, owner] = raw.split("|");
    return owner ? t(key!, t(SHORTCUT_TITLES[owner as ShortcutCommandId])) : t(key!);
  };

  return (
    <>
      <ChromeSection title={t("Keyboard shortcuts")}>
        <ChromeCard>
          <ChromeRow
            className="shortcut-row"
            title={<span className="shortcut-title">{t("Quick chat")}</span>}
            detail={t(
              "Opens a quick chat box over any app. Return sends it as a new chat, placed and modelled like any other new chat.",
            )}
            control={
              <ChromeSwitch
                aria-label={t("Quick chat")}
                checked={props.quickChatEnabled}
                onChange={() =>
                  tryCall("settings:set", {
                    quickChatEnabled: !props.quickChatEnabled,
                  })
                }
              />
            }
          />
        </ChromeCard>
      </ChromeSection>
      {(Object.keys(SHORTCUT_SECTIONS) as Array<keyof typeof SHORTCUT_SECTIONS>).map((sec) => {
        const ids = SHORTCUT_SECTIONS[sec];
        const customized = ids.some((id) => id in overrides);
        return (
          <ChromeSection
            key={sec}
            className="shortcut-section"
            title={t(sec === "threads" ? "Threads" : "Window and panels")}
            trailing={customized ? (
              <ChromeButton
                size="compact"
                className="shortcut-reset"
                onClick={() => resetSection(ids)}
              >
                {t("Reset")}
              </ChromeButton>
            ) : undefined}
          >
            <ChromeCard>
              {ids.map((id, rowIndex) => {
                const chord = effectiveChord(id, overrides, isDarwin);
                const isRecording = recording === id;
                const customizedOne = id in overrides;
                return (
                  <Fragment key={id}>
                    {rowIndex > 0 && <ChromeRowDivider />}
                    <ChromeRow
                      className="shortcut-row"
                      title={<span className="shortcut-title">{t(SHORTCUT_TITLES[id])}</span>}
                      detail={
                        <span className="shortcut-detail">
                          {t(SHORTCUT_DETAILS[id])}
                          {id === "quickChat" && props.quickChatEnabled && quickRegistrationFailed
                            ? ` ${t("Another app or Windows is using this shortcut. Choose another.")}`
                            : ""}
                        </span>
                      }
                      control={isRecording ? (
                        <span className="shortcut-recorder">
                          <span className="shortcut-recording" role="status">
                            {refusal ? refusalText(refusal) : t("Press a shortcut…")}
                          </span>
                        </span>
                      ) : (
                        <span className="shortcut-control">
                          <ChromeButton
                            className={"shortcut-chord" + (chord ? "" : " empty")}
                            title={chord ? t("Record a new shortcut") : t("Record shortcut")}
                            onClick={() => {
                              setRecording(id);
                              setRefusal(null);
                            }}
                          >
                            {chord ? chordLabel(chord, isDarwin) : t("Record shortcut")}
                          </ChromeButton>
                          {chord && (
                            <ChromeButton
                              size="compact"
                              className="shortcut-mini settings-btn-compact"
                              destructive
                              title={t("Remove shortcut")}
                              onClick={() => clear(id)}
                            >
                              {t("Remove")}
                            </ChromeButton>
                          )}
                          {customizedOne && (
                            <ChromeButton
                              size="compact"
                              className="shortcut-mini settings-btn-compact"
                              title={t("Reset to default")}
                              onClick={() => resetOne(id)}
                            >
                              {t("Reset")}
                            </ChromeButton>
                          )}
                        </span>
                      )}
                    />
                  </Fragment>
                );
              })}
            </ChromeCard>
          </ChromeSection>
        );
      })}
      <p className="codex-note">
        {t(
          "Modifiers are captured as pressed — Cmd is the primary key on macOS, Ctrl on Windows. Reserved system chords and keys that would steal typing cannot be recorded.",
        )}
      </p>
    </>
  );
}
