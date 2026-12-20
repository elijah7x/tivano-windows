// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-19.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-26 / P2-18: single Model picker for Settings › Model selection ›
// Background models (Automatic, Specific model + effort, and Off) for the
// Windows Codex provider. Ported from Tivano for macOS v3.4.0
// (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/App/Views/Settings/TextGenerationModelRows.swift
//   Tivano/App/Views/NewThreadModelPicker.swift

import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AppInfo,
  CodexModelCatalog,
  CodexModelOption,
  Settings,
} from "../../shared/types";
import {
  CODEX_AUTOMATIC_TEXT_MODEL,
  findAutomaticCodexTextModel,
  orderedTextGenEfforts,
  textGenEffortTitle,
} from "../../shared/textGen";
import { useT } from "../locale";
import { translateError } from "../i18n";
import { api, tryCall } from "../client";
import {
  ChromeButton,
  ChromeRow,
  ChromeSelect,
  PopoverDivider,
  PopoverItem,
  PopoverMenu,
  PopoverSectionHeader,
} from "./ChromeControls";

export interface TextGenerationPickerProps {
  settings: Settings;
  providerMode: AppInfo["mode"];
  initialCatalog?: CodexModelCatalog | null;
  initialOpen?: boolean;
}

export function TextGenerationPicker(
  props: TextGenerationPickerProps,
): React.JSX.Element {
  const t = useT();
  const { settings, providerMode } = props;
  const [open, setOpen] = useState(props.initialOpen ?? false);
  const [catalog, setCatalog] = useState<CodexModelCatalog | null>(
    props.initialCatalog ?? null,
  );
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const gen = useRef(0);
  const clearedStaleEffortKey = useRef("");

  const refresh = useCallback(() => {
    if (props.initialCatalog !== undefined) return;
    const g = ++gen.current;
    api()
      .invoke("models:list", {})
      .then((c) => {
        if (gen.current === g) setCatalog(c as CodexModelCatalog);
      })
      .catch((e) => {
        if (gen.current === g) {
          setCatalog({
            state: "unavailable",
            reason: (e as Error)?.message ?? String(e),
          });
        }
      });
  }, [props.initialCatalog]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  useEffect(() => {
    if (!open) return;
    if (catalog?.state !== "ready") refresh();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const onDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onBlur = (): void => setOpen(false);
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [open, catalog?.state, refresh]);

  const choice = settings.textGeneration ?? "automatic";
  const models: CodexModelOption[] =
    catalog?.state === "ready" ? catalog.models : [];
  const automaticModel = findAutomaticCodexTextModel(models);
  const savedModelId = settings.textGenerationModelID ?? "";
  const selectedOption =
    savedModelId !== "" ? models.find((m) => m.id === savedModelId) : undefined;
  const efforts = selectedOption
    ? orderedTextGenEfforts(selectedOption.efforts)
    : [];
  const effectiveEffort =
    settings.textGenerationEffort &&
    efforts.includes(settings.textGenerationEffort)
      ? settings.textGenerationEffort
      : "";
  const staleEffortKey =
    choice === "codex" &&
    catalog?.state === "ready" &&
    settings.textGenerationEffort &&
    (!selectedOption || !selectedOption.efforts.includes(settings.textGenerationEffort))
      ? `${savedModelId}:${settings.textGenerationEffort}`
      : "";

  useEffect(() => {
    if (!staleEffortKey) {
      clearedStaleEffortKey.current = "";
      return;
    }
    if (clearedStaleEffortKey.current === staleEffortKey) return;
    clearedStaleEffortKey.current = staleEffortKey;
    tryCall("settings:set", { textGenerationEffort: null });
  }, [staleEffortKey]);

  const buttonTitle =
    choice === "off"
      ? t("Off")
      : choice === "codex"
        ? [
            t("Codex"),
            selectedOption?.name ??
              (savedModelId !== ""
                ? t("%@ (unavailable)", savedModelId)
                : automaticModel?.name ?? t("Default")),
            effectiveEffort ? t(textGenEffortTitle(effectiveEffort)) : null,
          ]
            .filter(Boolean)
            .join(" · ")
        : t("Automatic");

  const detail =
    choice === "off"
      ? t("No thread titles, commit messages or composer predictions are generated.")
      : choice === "codex"
        ? t(
            "Writes thread titles, commit messages and composer predictions. Fast, inexpensive models are usually enough.",
          )
        : t(
            "Uses %@ at low effort. For thread titles, commit messages and composer predictions.",
            automaticModel?.name ?? CODEX_AUTOMATIC_TEXT_MODEL,
          );

  const selectModel = (nextModelId: string) => {
    if (!nextModelId) return;
    const nextOption = models.find((m) => m.id === nextModelId);
    const nextEffort =
      settings.textGenerationEffort &&
      nextOption?.efforts.includes(settings.textGenerationEffort)
        ? settings.textGenerationEffort
        : null;
    tryCall("settings:set", {
      textGeneration: "codex",
      textGenerationModelID: nextModelId,
      textGenerationEffort: nextEffort,
    });
  };

  const selectEffort = (nextEffort: string) => {
    if (!savedModelId) return;
    tryCall("settings:set", {
      textGeneration: "codex",
      textGenerationModelID: savedModelId,
      textGenerationEffort: nextEffort || null,
    });
  };
  const catalogLoading =
    (catalog == null || catalog.state === "pending") && providerMode === "codex";

  return (
    <ChromeRow
      className="tg-picker-block"
      title={t("Model")}
      detail={detail}
      control={
        <div className="tg-picker-wrap" ref={wrapRef}>
          <ChromeButton
            ref={triggerRef}
            type="button"
            className="tg-model-btn"
            data-testid="text-generation-model-button"
            aria-label={t("Model")}
            aria-haspopup="dialog"
            aria-expanded={open}
            title={buttonTitle}
            onClick={() => setOpen((was) => !was)}
          >
            <span className="tg-model-btn-label">{buttonTitle}</span>
            <span className="tg-model-btn-chev" aria-hidden="true">
              ▾
            </span>
          </ChromeButton>

          {open && (
            <PopoverMenu
              className="tg-picker-pop"
              role="dialog"
              aria-label={t("Model")}
              data-testid="text-generation-model-popover"
              data-chrome-select-boundary="true"
            >
              <PopoverItem
                role="menuitemradio"
                aria-checked={choice === "automatic"}
                data-testid="tg-choice-automatic"
                className={`tg-pop-item${choice === "automatic" ? " selected" : ""}`}
                checked={choice === "automatic"}
                title={t("Automatic")}
                onClick={() => {
                  tryCall("settings:set", { textGeneration: "automatic" });
                  setOpen(false);
                }}
              />

              <PopoverItem
                role="menuitemradio"
                aria-checked={choice === "off"}
                data-testid="tg-choice-off"
                className={`tg-pop-item${choice === "off" ? " selected" : ""}`}
                checked={choice === "off"}
                title={t("Off")}
                onClick={() => {
                  tryCall("settings:set", { textGeneration: "off" });
                  setOpen(false);
                }}
              />

              <PopoverDivider />

              <PopoverSectionHeader
                className="tg-pop-section-head"
                title={
                  <>
                    <span className="chrome-popover-section-check" aria-hidden="true">
                      {choice === "codex" ? "✓" : ""}
                    </span>
                    <span>{t("Specific model")}</span>
                  </>
                }
              />

              <div className="tg-editor-row">
                <span>{t("Provider")}</span>
                <span className="tg-provider-value">{t("Codex")}</span>
              </div>

              <label className="tg-editor-row">
                <span>{t("Model")}</span>
                <ChromeSelect
                  className="model-select tg-editor-select"
                  data-testid="tg-model-select"
                  aria-label={t("Model")}
                  value={choice === "codex" ? savedModelId : ""}
                  disabled={models.length === 0 && savedModelId === ""}
                  onChange={(e) => selectModel(e.target.value)}
                >
                  <option value="">{t("Choose a model")}</option>
                  {savedModelId !== "" &&
                    !models.some((m) => m.id === savedModelId) && (
                      <option value={savedModelId}>
                        {t("%@ (unavailable)", savedModelId)}
                      </option>
                    )}
                  {models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </ChromeSelect>
              </label>

              {choice === "codex" && efforts.length > 0 && (
                <label className="tg-editor-row">
                  <span>{t("Reasoning effort")}</span>
                  <ChromeSelect
                    className="model-select tg-editor-select"
                    data-testid="tg-effort-select"
                    aria-label={t("Reasoning effort")}
                    value={effectiveEffort}
                    onChange={(e) => selectEffort(e.target.value)}
                  >
                    <option value="">{t("Default")}</option>
                    {efforts.map((ef) => (
                      <option key={ef} value={ef}>
                        {t(textGenEffortTitle(ef))}
                      </option>
                    ))}
                  </ChromeSelect>
                </label>
              )}

              {catalog?.state !== "ready" && (
                <div className="tg-catalog-note">
                  {catalog?.state === "unavailable" ? (
                    <span>{translateError(t, catalog.reason)}</span>
                  ) : catalogLoading ? (
                    <span>{t("Loading model list…")}</span>
                  ) : (
                    <span>{t("No models loaded for %@ yet.", t("Codex"))}</span>
                  )}
                  {props.initialCatalog === undefined && (
                    <ChromeButton
                      type="button"
                      size="compact"
                      className="settings-btn-compact"
                      onClick={refresh}
                    >
                      {t("Refresh")}
                    </ChromeButton>
                  )}
                </div>
              )}
            </PopoverMenu>
          )}
        </div>
      }
    />
  );
}
