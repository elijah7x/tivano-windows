// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-11-05.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// v2.2.34 quick chat (frozen QuickChatView): one minimal box over other
// apps — Return sends a new chat, ⌘↩ additionally opens Tivano, the
// model chip picks the model (or, P2-42, a sub-agent preset) for that
// message, expand carries the draft into the full chat, Esc/click-away
// hides while keeping the draft.
// Honest deltas: Electron windows take real focus (no nonactivating
// NSPanel), and the chip lists only the provider-reported catalog —
// pending/unavailable shows no fabricated models.

import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../client";
import { LanguageContext, useT } from "../locale";
import type {
  AppInfo,
  CodexModelCatalog,
  LanguageId,
  Snapshot,
} from "../../shared/types";
import type { HydraPair } from "../../shared/hydra";
import {
  newChatPresetChoices,
  newChatPresetTitle,
  newChatProviderAvailable,
  resolveNewChatPreset,
} from "../../shared/newChatDefault";

/** One chip choice: automatic Last selection, a plain model, or (P2-42)
 *  a sub-agent preset. Automatic follows the saved default (or true
 *  Last selection); the separate no-preset row is the explicit plain
 *  fallback even before the provider catalog is ready. */
type QuickChoice =
  | { kind: "auto" }
  | { kind: "none" }
  | { kind: "model"; id: string; name: string }
  | { kind: "pair"; pair: HydraPair };

const AUTO_CHOICE: QuickChoice = { kind: "auto" };
const NO_PRESET_CHOICE: QuickChoice = { kind: "none" };

function choiceKey(c: QuickChoice | null): string {
  if (!c) return "";
  if (c.kind === "auto") return "auto";
  if (c.kind === "none") return "none";
  return c.kind === "model" ? `m:${c.id}` : `p:${c.pair.id}`;
}

function QuickChatInner() {
  const t = useT();
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const loadSeq = useRef(0);
  const [choices, setChoices] = useState<QuickChoice[]>([AUTO_CHOICE]);
  const [choice, setChoice] = useState<QuickChoice>(AUTO_CHOICE);
  const [defaultPair, setDefaultPair] = useState<HydraPair | undefined>();
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const [r, s, i] = await Promise.all([
        api().invoke("models:list", {}),
        api().invoke("state:get", {}),
        api().invoke("app:info", {}),
      ]);
      if (seq !== loadSeq.current) return;
      const cat = r as CodexModelCatalog;
      const settings = (s as Snapshot).settings;
      const info = i as AppInfo;
      const pairs = settings.hydraPairs ?? [];
      const ctx = {
        hydraOn: settings.hydraEnabled !== false,
        providerId: info.mode,
        providerAvailable: newChatProviderAvailable(info.mode, info.codex),
      };
      setDefaultPair(
        resolveNewChatPreset(settings.newThreadDefaultPairId, pairs, ctx),
      );
      // Honest: no fabricated model list while the catalog is not ready.
      // The no-preset row is always present, so a preset-only list still
      // has a plain fallback and never renders as a blank chip.
      const list: QuickChoice[] = [
        AUTO_CHOICE,
        NO_PRESET_CHOICE,
        ...(cat.state === "ready"
          ? cat.models.map((m): QuickChoice => ({
              kind: "model",
              id: m.id,
              name: m.name || m.id,
            }))
          : []),
        ...newChatPresetChoices(pairs, ctx).map((pair): QuickChoice => ({
          kind: "pair",
          pair,
        })),
      ];
      setChoices(list);
      setChoice((prev) =>
        list.find((c) => choiceKey(c) === choiceKey(prev)) ?? AUTO_CHOICE,
      );
    } catch {
      /* keep the last honest choices when a refresh fails */
    }
  }, []);

  useEffect(() => {
    void load();
    areaRef.current?.focus?.();
    const onFocus = () => void load();
    window.addEventListener("focus", onFocus);
    const offEvent = api().onEvent((event) => {
      if (event.type === "settings-changed") void load();
    });
    return () => {
      window.removeEventListener("focus", onFocus);
      offEvent();
    };
  }, [load]);

  const presetTitle = (pair: HydraPair) =>
    newChatPresetTitle(
      pair,
      (prov) => t("Any %@ model", prov),
      (lead) => t("%@ + itself", lead),
    );
  const cycleModel = () => {
    if (!choices.length) return;
    const i = choices.findIndex((c) => choiceKey(c) === choiceKey(choice));
    setChoice(choices[(i + 1) % choices.length] ?? AUTO_CHOICE);
  };
  const chipLabel =
    choice.kind === "pair"
      ? presetTitle(choice.pair)
      : choice.kind === "model"
        ? choice.name
        : choice.kind === "none"
          ? t("No preset")
          : defaultPair
            ? t("Default: %@", presetTitle(defaultPair))
            : t("Last selection");

  const send = (openApp: boolean) => {
    const area = areaRef.current;
    const text = area?.value.trim() ?? "";
    if (!text || busy) return;
    setBusy(true);
    void api()
      .invoke("quick:send", {
        text,
        openApp,
        ...(choice.kind === "model"
          ? { model: choice.id, pairId: null }
          : choice.kind === "pair"
            ? { model: null, pairId: choice.pair.id }
            : choice.kind === "none"
              ? { model: null, pairId: null }
              : {}),
      })
      .then(() => {
        if (area) area.value = "";
        setChoice(AUTO_CHOICE);
      })
      .catch(() => {
        /* keep the draft on failure */
      })
      .finally(() => setBusy(false));
  };

  const expand = () => {
    const text = areaRef.current?.value ?? "";
    void api()
      .invoke("quick:expand", {
        text,
        ...(choice.kind === "model"
          ? { model: choice.id, pairId: null }
          : choice.kind === "pair"
            ? { model: null, pairId: choice.pair.id }
            : choice.kind === "none"
              ? { model: null, pairId: null }
              : {}),
      })
      .then(() => {
        if (areaRef.current) areaRef.current.value = "";
        setChoice(AUTO_CHOICE);
      })
      .catch(() => undefined);
  };

  const onKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      void api().invoke("quick:hide", {});
    } else if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send(e.metaKey || e.ctrlKey);
    }
  };

  return (
    <div className="quick-root">
      <div className="quick-head">
        {choices.length > 0 && (
          <button
            type="button"
            className="quick-model"
            title={t("Model for this message")}
            data-quick-choice-count={choices.length}
            data-quick-preset-count={choices.filter((c) => c.kind === "pair").length}
            onClick={cycleModel}
          >
            {chipLabel}
          </button>
        )}
        <span className="quick-spacer" />
        <button
          type="button"
          className="quick-act"
          title={t("Carry draft into Tivano")}
          // Frozen acceptsFirstMouse: a press into the floating panel is
          // the expansion itself, not merely the click that keys the
          // panel. Mouse activation runs on mouse-down before any focus
          // or blur rearrangement; detail 0 keeps keyboard activation.
          onMouseDown={(e) => {
            if (e.button !== 0) return;
            e.preventDefault();
            expand();
          }}
          onClick={(e) => {
            if (e.detail === 0) expand();
          }}
        >
          ⤢
        </button>
        <button
          type="button"
          className="quick-act"
          title={t("Hide quick chat")}
          onClick={() => void api().invoke("quick:hide", {})}
        >
          ✕
        </button>
      </div>
      <textarea
        ref={areaRef}
        className="quick-input"
        placeholder={t("Message Tivano")}
        rows={3}
        onKeyDown={onKey}
      />
      <div className="quick-hint">
        {t("↩ send · ⌘↩ open Tivano · Esc hide")}
      </div>
    </div>
  );
}

export function QuickChat() {
  const [lang, setLang] = useState<LanguageId>("en");
  useEffect(() => {
    void api()
      .invoke("state:get", {})
      .then((r) => setLang((r as Snapshot).settings.language));
  }, []);
  return (
    <LanguageContext.Provider value={lang}>
      <QuickChatInner />
    </LanguageContext.Provider>
  );
}
