// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-19.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Settings surface: the detail column of the whole-window Settings view.
// Ported from Tivano for macOS v3.4.0: SettingsDetail, SettingsPageScroll,
// SettingsPageChrome, and the page switch in
// Tivano/App/Views/Settings/SettingsView.swift.
// The window owns navigation; this file keeps the settings controls already
// ported for Windows, including the Codex CLI setup block and the About block
// carrying the AGPL attribution this derivative owes upstream.

import { Fragment, useCallback, useEffect, useRef, useState } from "react";
import {
  APP_LANGUAGE_IDS,
  LANGUAGE_LABELS,
  THEME_STYLE_IDS,
  WEATHER_WINDOW_MODES,
  defaultBackdropOpacityForThemeStyle,
  type AppInfo,
  type ChatThread,
  type CodexSetupState,
  type CodexChooseResult,
  type CodexWriteResult,
  type AppLanguageId,
  type LocalControlStatus,
  type Project,
  type Settings,
  type ThemeStyleId,
} from "../../shared/types";
import {
  WEATHER_WINDOW_DETAIL,
  WEATHER_WINDOW_LABEL,
  resolveWeatherWindowMode,
} from "../../shared/skylight";
import { WeatherWindowThumbnail } from "./WeatherWindowThumbnail";
import { useT } from "../locale";
import { translateError } from "../i18n";
import { api, tryCall } from "../client";
import { AppearanceSplitCircleButton, ThemePicker } from "./ThemePicker";
import { HydraSection } from "./HydraSection";
import { McpSection } from "./McpSection";
import { RemoteMcpSection } from "./RemoteMcpSection";
import { ForgeSection } from "./ForgeSection";
import { BackdropOpacityControl, WallpaperSection } from "./WallpaperSection";
import { ThemeStyleThumbnail } from "./ThemeStyleThumbnail";
import { ModelListSettings } from "./ModelListSettings";
import { ProvidersSection } from "./ProvidersSection";
import { TextGenerationPicker } from "./TextGenerationPicker";
import { ConversationSettingsPage } from "./ConversationSettingsPage";
import { ArchiveSection } from "./ArchiveSection";
import { VersionSection } from "./WhatsNewViews";
import { CreditsSection } from "./CreditsSection";
import {
  fontSizesAreDefault,
  resolveFontSizes,
  TYPE_DEFAULT,
  TYPE_RANGE,
} from "../../shared/typeScale";
import {
  ChromeButton,
  ChromeCard,
  ChromeRow,
  ChromeRowDivider,
  ChromeSection,
  ChromeSelect,
  ChromeSwitch,
  ChromeTooltip,
  ChromeVisualPicker,
} from "./ChromeControls";

export type SettingsPageId =
  | "appearance"
  | "conversation"
  | "providers"
  | "models"
  | "hydra"
  | "connections"
  | "storage"
  | "about";

/** SettingsPage order at the current v3.4.0 reference, minus pages whose
 *  feature areas do not exist on Windows yet (Token usage, Experimental,
 *  Extensions and Credits). v3.4.0 no longer has a general Shortcuts
 *  settings page; only the Quick Chat shortcut remains inside Conversation. */
export const SETTINGS_PAGES: readonly { id: SettingsPageId; label: string }[] = [
  { id: "appearance", label: "Appearance" },
  { id: "conversation", label: "Conversation" },
  { id: "providers", label: "Provider management" },
  { id: "models", label: "Model selection" },
  { id: "hydra", label: "Sub-agent Modes" },
  { id: "connections", label: "Connections" },
  { id: "storage", label: "Storage" },
  { id: "about", label: "Version" },
];

/** P1-39: frozen per-mode Workspace summaries (upstream verbatim). */
const THEME_STYLE_LABELS: Record<ThemeStyleId, string> = {
  liquidGlass: "Liquid Glass",
  texture: "Texture",
  create: "Creation",
};

/** Human-readable launch source: what produced this run's codex runtime. */
function sourceLabel(
  t: (k: string) => string,
  s: CodexSetupState,
): string {
  switch (s.effectiveSource) {
    case "fixture":
      return t("offline fixture (synthetic)");
    case "environment":
      return t("environment variable");
    case "saved":
      return t("saved setting");
    case "none":
      return t("not configured");
    default:
      return s.launchProvider === "codex" ? t("unknown") : t("not a Codex launch");
  }
}

/** Settings row whose trailing control is the shared switch primitive. */
function SettingsSwitchRow(props: {
  title: string;
  detail?: string | undefined;
  checked: boolean;
  disabled?: boolean | undefined;
  onFlip: (next: boolean) => void;
  testId?: string | undefined;
}): React.JSX.Element {
  const t = useT();
  return (
    <ChromeRow
      title={t(props.title)}
      detail={props.detail ? t(props.detail) : undefined}
      control={
        <ChromeSwitch
          aria-label={t(props.title)}
          data-testid={props.testId}
          checked={props.checked}
          disabled={props.disabled}
          onChange={props.onFlip}
        />
      }
    />
  );
}

/** F33 CLI install state reported by main — real fs state, no caching. */
type CliState = {
  state: "unavailable" | "absent" | "foreign" | "installed" | "repair" | string;
  dir?: string;
  path?: string;
  target?: string;
};

function settingsFadeMask(progress: number): string {
  const top = Math.max(0, 1 - progress).toFixed(3);
  const middle = Math.max(0, 1 - 0.55 * progress).toFixed(3);
  return `linear-gradient(to bottom, rgba(0,0,0,${top}) 0, rgba(0,0,0,${top}) 28px, rgba(0,0,0,${middle}) 53.28px, #000 72px)`;
}

export function SettingsModal(props: {
  settings: Settings;
  info: AppInfo;
  threads: ChatThread[];
  projects: Project[];
  tokenActivity: Record<string, number>;
  initialPage?: SettingsPageId;
  /** The window owns the selected page while Settings is open. */
  page?: SettingsPageId;
  onClose: () => void;
}): React.JSX.Element {
  const t = useT();
  const { settings, info } = props;
  const page = props.page ?? props.initialPage ?? "appearance";
  const paneRef = useRef<HTMLDivElement>(null);
  const [fadeProgress, setFadeProgress] = useState(0);
  const [codex, setCodex] = useState<CodexSetupState | null>(null);
  const [codexErr, setCodexErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<"load" | "choose" | "save" | "clear" | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [control, setControl] = useState<LocalControlStatus | null>(null);
  const [cli, setCli] = useState<CliState | null>(null);
  const [cliErr, setCliErr] = useState<string | null>(null);
  const mounted = useRef(false);
  const operationLocked = useRef(false);
  const requestId = useRef(0);

  const refresh = useCallback(async (id: number) => {
    if (!mounted.current || requestId.current !== id) return;
    try {
      const next = (await api().invoke("codex:setup-state", {})) as CodexSetupState;
      if (!mounted.current || requestId.current !== id) return;
      setCodex(next);
      setLoadErr(null);
    } catch (e) {
      if (!mounted.current || requestId.current !== id) return;
      setLoadErr(e instanceof Error ? e.message : String(e));
    }
  }, []);

  const run = useCallback(async (
    op: "load" | "choose" | "save" | "clear",
    invoke?: () => Promise<unknown>,
  ) => {
    if (!mounted.current || operationLocked.current) return;
    operationLocked.current = true;
    const id = ++requestId.current;
    const current = () => mounted.current && requestId.current === id;
    setBusy(op);
    setCodexErr(null);
    try {
      if (invoke) {
        const r = (await invoke()) as CodexChooseResult | CodexWriteResult;
        if (!current()) return;
        if (r.status === "invalid" || r.status === "unavailable") setCodexErr(r.reason);
        else if (r.status === "error") setCodexErr(r.error);
        else if (r.status === "superseded") setCodexErr("Selection was superseded by a newer action");
        else if (r.status === "busy") setCodexErr("The program chooser is already open. Close it, then refresh status.");
      }
    } catch (e) {
      if (current()) setCodexErr(e instanceof Error ? e.message : String(e));
    } finally {
      if (current()) await refresh(id);
      if (current()) {
        operationLocked.current = false;
        setBusy(null);
      }
    }
  }, [refresh]);

  // F33: real socket status — read on open and refreshed whenever settings change.
  const refreshControl = useCallback(async () => {
    try {
      const s = (await api().invoke("control:status", {})) as {
        enabled: boolean;
        listening: boolean;
        failure: string | null;
      };
      if (mounted.current) setControl(s);
    } catch {
      if (mounted.current) setControl(null);
    }
  }, []);

  // F33: CLI install state — real filesystem state from main.
  const refreshCli = useCallback(async () => {
    try {
      const s = (await api().invoke("cli:status", {})) as CliState;
      if (mounted.current) setCli(s);
    } catch {
      if (mounted.current) setCli(null);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    operationLocked.current = false;
    void run("load");
    void refreshControl();
    void refreshCli();
    const detach = api().onEvent((e) => {
      if (e.type === "local-control-changed" && mounted.current) setControl(e.status);
    });
    return () => {
      mounted.current = false;
      ++requestId.current;
      operationLocked.current = false;
      detach();
    };
  }, [run, refreshControl, refreshCli]);

  useEffect(() => {
    void refreshControl();
  }, [settings.externalControlEnabled, refreshControl]);

  useEffect(() => {
    if (paneRef.current) paneRef.current.scrollTop = 0;
    setFadeProgress(0);
  }, [page]);

  const setTheme = (theme: Settings["theme"]) => tryCall("settings:set", { theme });
  const setAppearanceMode = (appearanceMode: NonNullable<Settings["appearanceMode"]>) =>
    tryCall("settings:set", { appearanceMode });
  const setLanguage = (language: AppLanguageId) => tryCall("settings:set", { language });
  const setThemeStyle = (themeStyle: NonNullable<Settings["themeStyle"]>) =>
    tryCall("settings:set", { themeStyle });
  const [osDark, setOsDark] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
      : false,
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    if (typeof mq.addEventListener !== "function") return;
    const onChange = () => setOsDark(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  const canWrite = !!codex?.mutable && !loadErr && !busy && !codex.chooserBusy;

  const renderPage = (): React.JSX.Element => {
    const themeStyle = settings.themeStyle ?? "liquidGlass";
    const isCreation = themeStyle === "create";
    const backdropStock = defaultBackdropOpacityForThemeStyle(themeStyle);
    const backdropOpacity = settings.backdropOpacity ?? backdropStock;
    const weatherMode = resolveWeatherWindowMode(settings);
    const weatherDetail = isCreation
      ? "Available in the Liquid Glass and Texture themes."
      : weatherMode === "full" && themeStyle === "texture"
        ? "Full window is available in the Liquid Glass theme."
        : WEATHER_WINDOW_DETAIL[weatherMode];
    switch (page) {
      case "appearance":
        return (
          <>
            <ChromeSection title={t("Language")}>
              <ChromeCard>
                <ChromeRow
                  title={t("App language")}
                  detail={t("Changes apply immediately.")}
                  control={
                    <ChromeSelect
                      aria-label={t("App language")}
                      data-settings-field="app-language"
                      value={settings.language}
                      onChange={(e) => setLanguage(e.target.value as AppLanguageId)}
                    >
                      {APP_LANGUAGE_IDS.map((l) => (
                        <option key={l} value={l}>
                          {l === "system" ? t("System default") : LANGUAGE_LABELS[l]}
                        </option>
                      ))}
                    </ChromeSelect>
                  }
                />
              </ChromeCard>
            </ChromeSection>

            <ChromeSection title={t("Theme and style")}>
              <ChromeCard>
                <ChromeRow
                  title={t("Theme")}
                  detail={isCreation ? t("Light · Solid · Serif") : undefined}
                  control={
                    <ChromeVisualPicker
                      className="theme-style-picker"
                      ariaLabel={t("Theme")}
                      value={themeStyle}
                      options={THEME_STYLE_IDS.map((style) => ({
                        value: style,
                        label: t(THEME_STYLE_LABELS[style]),
                        dataAttributes: { "data-theme-style": style },
                      }))}
                      renderPreview={(style, selected) => (
                        <ThemeStyleThumbnail style={style} selected={selected} />
                      )}
                      onChange={setThemeStyle}
                    />
                  }
                />
                <ChromeRowDivider />
                <ChromeRow
                  title={t("Transparency")}
                  detail={
                    isCreation
                      ? t("Left lets the window base through a little; right deepens the page tone.")
                      : t("How much shows through the window")
                  }
                  control={
                    <BackdropOpacityControl
                      value={backdropOpacity}
                      stock={backdropStock}
                      onChange={(backdropOpacity) => tryCall("settings:set", { backdropOpacity })}
                    />
                  }
                />
                <ChromeRowDivider />
                <ChromeRow
                  title={t("Appearance & accent")}
                  detail={
                    isCreation
                      ? t("Creation starts on Coral Red each time and stays light.")
                      : t("Colors controls and highlighted text.")
                  }
                  control={
                    <span className="theme-line">
                      <AppearanceSplitCircleButton
                        mode={isCreation ? "light" : (settings.appearanceMode ?? "system")}
                        disabled={isCreation}
                        onChange={setAppearanceMode}
                      />
                      <ThemePicker
                        value={settings.theme}
                        appearanceMode={isCreation ? "light" : (settings.appearanceMode ?? "system")}
                        osDark={osDark}
                        systemAccentHex={info.systemAccentColor ?? null}
                        onChange={setTheme}
                      />
                    </span>
                  }
                />
              </ChromeCard>
              <WallpaperSection settings={settings} disabled={isCreation} />
            </ChromeSection>

            <ChromeSection title={t("Weather window")}>
              <ChromeCard>
                <ChromeRow
                  className={isCreation ? "creation-disabled-row" : undefined}
                  title={t("Weather window")}
                  detail={t(weatherDetail)}
                  control={
                    <ChromeVisualPicker
                      className="weather-picker"
                      ariaLabel={t("Weather window")}
                      value={weatherMode}
                      disabled={isCreation}
                      options={WEATHER_WINDOW_MODES.map((mode) => ({
                        value: mode,
                        label: t(WEATHER_WINDOW_LABEL[mode]),
                        dataAttributes: { "data-weather-mode": mode },
                      }))}
                      renderPreview={(mode) => <WeatherWindowThumbnail mode={mode} />}
                      onChange={(mode) => tryCall("settings:set", { weatherWindowMode: mode })}
                    />
                  }
                />
              </ChromeCard>
            </ChromeSection>

            <ChromeSection
              title={t("Font sizes")}
              trailing={
                <ChromeTooltip text={t("Restore the stock 14 / 15 / 13 pt sizes.")}>
                  <ChromeButton
                    className="fs-reset"
                    disabled={fontSizesAreDefault(settings.fontSizes)}
                  onClick={() =>
                    tryCall("settings:set", {
                      fontSizes: {
                        ui: TYPE_DEFAULT.ui,
                        content: TYPE_DEFAULT.content,
                        code: TYPE_DEFAULT.code,
                      },
                    })
                  }
                  >
                    {t("Reset font sizes")}
                  </ChromeButton>
                </ChromeTooltip>
              }
            >
              <ChromeCard>
                {(
                  [
                    ["ui", "Interface font size", "Adjust Tivano's base font size"],
                    ["content", "Content font size", "Adjust the base font size of conversations"],
                    ["code", "Code font size", "Adjust the base font size of code in chat and diff views"],
                  ] as const
                ).map(([cat, title, detail], index) => {
                  const value = resolveFontSizes(settings.fontSizes)[cat];
                  const range = TYPE_RANGE[cat];
                  return (
                    <Fragment key={cat}>
                      {index > 0 && <ChromeRowDivider />}
                      <ChromeRow
                        className="fs-row"
                        data-cat={cat}
                        title={t(title)}
                        detail={t(detail)}
                        control={
                          <div className="fs-stepper" role="group" aria-label={t(title)}>
                            <ChromeButton
                              size="compact"
                              className="fs-step"
                              aria-label={t("Decrease font size")}
                              disabled={value <= range.min}
                              onClick={() => tryCall("settings:set", { fontSizes: { [cat]: value - 1 } })}
                            >
                              −
                            </ChromeButton>
                            <span className="fs-value" title={`${range.min}–${range.max}`}>
                              {value} pt
                            </span>
                            <ChromeButton
                              size="compact"
                              className="fs-step"
                              aria-label={t("Increase font size")}
                              disabled={value >= range.max}
                              onClick={() => tryCall("settings:set", { fontSizes: { [cat]: value + 1 } })}
                            >
                              +
                            </ChromeButton>
                          </div>
                        }
                      />
                    </Fragment>
                  );
                })}

              </ChromeCard>
            </ChromeSection>
          </>
        );

      case "conversation":
        // v3.4.0 ConversationSettingsPage.swift owns the page's sections here.
        return <ConversationSettingsPage settings={settings} info={info} />;

      case "providers":
        return (
          <>
            <ProvidersSection settings={settings} info={info} codex={codex} onRefresh={() => void run("load")} />
            <ChromeSection title={t("Codex CLI")}>
            <ChromeCard>
            <div className="about codex-setup" aria-busy={busy !== null}>
              <div className="kv">
                <span>{t("This launch")}</span>
                <span>
                  {t(info.providerLabel)}
                  {codex ? ` — ${sourceLabel(t, codex)}` : ""}
                </span>
                {codex?.runtime && (
                  <>
                    <span>{t("Runtime status")}</span>
                    <span className="mono">
                      {codex.runtime.state === "fixture"
                        ? t("offline fixture (synthetic)")
                        : codex.runtime.state === "configured-unverified"
                          ? t("configured — unverified")
                          : codex.runtime.state === "unsupported"
                            ? t("unsupported")
                            : t("unconfigured")}
                    </span>
                    {codex.runtime.reason && (
                      <>
                        <span>{t("Runtime reason")}</span>
                        <span className="mono">{translateError(t, codex.runtime.reason)}</span>
                      </>
                    )}
                  </>
                )}
                {codex?.effectiveExecutable && (
                  <>
                    <span>{t("Executable in use")}</span>
                    <span className="mono">{codex.effectiveExecutable}</span>
                  </>
                )}
                <span>{t("Saved program")}</span>
                <span className="mono">
                  {codex ? codex.savedExecutable ?? t("None saved") : t(loadErr ? "Failed to load" : "Loading")}
                </span>
                {codex?.savedInvalidReason && (
                  <>
                    <span>{t("Saved path status")}</span>
                    <span className="mono">{translateError(t, codex.savedInvalidReason)}</span>
                  </>
                )}
                {codex && codex.savedEffect !== "none" && (
                  <>
                    <span>{t("Saved effect")}</span>
                    <span>
                      {codex.savedEffect === "active"
                        ? t("In effect for this launch")
                        : codex.savedEffect === "pending-restart"
                          ? t("Takes effect on next launch")
                          : codex.savedBlockReason
                            ? translateError(t, codex.savedBlockReason)
                            : t("Blocked by an explicit override")}
                    </span>
                  </>
                )}
                {codex && codex.savedExecutable === null && (
                  <>
                    <span>{t("After restart")}</span>
                    <span>{t("No saved program will be used. Explicit provider and environment settings still apply; without them, the default provider is used. This launch is unchanged.")}</span>
                  </>
                )}
                {codex?.pendingExecutable && (
                  <>
                    <span>{t("Selected, not saved")}</span>
                    <span className="mono">{codex.pendingExecutable}</span>
                  </>
                )}
              </div>
              <p>
                {t(
                  "Choosing only selects a candidate. Saving or clearing changes the saved setting, not this launch, and never starts the program. On restart, explicit provider and environment settings take priority. A saved path is not installed or verified.",
                )}
              </p>
              {codexErr && (
                <p className="codex-setup-error" role="alert">
                  {translateError(t, codexErr)}
                </p>
              )}
              {loadErr && <p className="codex-setup-error" role="alert">{translateError(t, loadErr)}</p>}
              <div className="choice-row">
                <ChromeButton
                  disabled={!canWrite}
                  onClick={() => void run("choose", () => api().invoke("codex:choose", {}))}
                >
                  {busy === "choose" || codex?.chooserBusy ? t("Choosing…") : t("Choose program…")}
                </ChromeButton>
                <ChromeButton
                  disabled={!canWrite || !codex?.pendingExecutable}
                  onClick={() => void run("save", () => api().invoke("codex:save", {}))}
                >
                  {busy === "save" ? t("Saving…") : t("Save")}
                </ChromeButton>
                <ChromeButton
                  destructive
                  disabled={
                    !canWrite || (!codex?.savedExecutable && !codex?.pendingExecutable)
                  }
                  onClick={() => void run("clear", () => api().invoke("codex:clear", {}))}
                >
                  {busy === "clear" ? t("Clearing…") : t("Clear")}
                </ChromeButton>
                <ChromeButton disabled={busy !== null} onClick={() => void run("load")}>
                  {busy === "load" ? t("Loading") : t(loadErr ? "Retry" : "Refresh status")}
                </ChromeButton>
              </div>
            </div>
            </ChromeCard>
            </ChromeSection>

          </>
        );

      case "models":
        return (
          <ModelListSettings
            middleSection={(
              <ChromeSection title={t("Background models")}>
                <ChromeCard>
                  <TextGenerationPicker settings={settings} providerMode={info.mode} />
                </ChromeCard>
                <p className="conversation-settings-intro">
                  {t("Used for thread titles, thread cues, composer predictions, commit messages and other background work.")}
                </p>
              </ChromeSection>
            )}
          />
        );

      case "hydra":
        return <HydraSection settings={settings} />;

      case "connections":
        return (
          <div className="connections-section" data-testid="connections-section">
            <h3>{t("Connections")}</h3>
            <McpSection settings={settings} home={info.home} />

            <ChromeSection
              className="local-control-section"
              data-testid="local-control-section"
              title={t("Local control")}
            >
              <ChromeCard>
                <SettingsSwitchRow
                  title="Local control"
                  detail="Let a command-line client control this running edition of Tivano. Other processes in your account can use this access. Approvals stay in Tivano. No network listener or automatic app launch."
                  checked={settings.externalControlEnabled === true}
                  testId="local-control-toggle"
                  onFlip={(next) =>
                    tryCall("settings:set", { externalControlEnabled: next })
                  }
                />
                <ChromeRow
                  className="control-status"
                  data-testid="local-control-status"
                  title={t("Local control status")}
                  detail={
                    !control || !control.enabled
                      ? t("Disabled")
                      : control.listening
                        ? t("Listening for this account only")
                        : t("Local control could not start. Retry after resolving the socket or permission conflict.")
                  }
                  control={control?.enabled && !control.listening ? (
                    <ChromeButton
                      size="compact"
                      className="control-retry"
                      data-testid="control-retry"
                      onClick={() =>
                        void api()
                          .invoke("control:retry", {})
                          .then((s) => {
                            if (mounted.current && s && typeof s === "object") {
                              setControl(s as LocalControlStatus);
                            }
                          })
                      }
                    >
                      {t("Retry")}
                    </ChromeButton>
                  ) : undefined}
                />
              </ChromeCard>
            </ChromeSection>

            <ChromeSection title={t("CLI command")}>
              <ChromeCard>
                <ChromeRow
                  className="control-status"
                  data-testid="cli-status"
                  title={t("CLI command")}
                  detail={
                    <>
                      {!cli || cli.state === "unavailable"
                        ? t("unavailable in this build")
                        : cli.state === "absent"
                          ? t("Not installed")
                          : cli.state === "foreign"
                            ? t("Another tivano command exists — Tivano will not replace it")
                            : cli.state === "repair"
                              ? t("Installed, but it points to an older copy of Tivano. Repair it to use this one.")
                              : t("Installed")}
                      {cli?.dir && cli.state !== "unavailable" && (
                        <span className="mono dim">{" "}{cli.dir}</span>
                      )}
                    </>
                  }
                />
                <ChromeRow
                  title={t("Install the command")}
                  detail={t(
                    "Install the command in a user-owned bin directory on your request only. Installation never enables local control. Add that directory to PATH yourself if needed; Tivano does not edit shell configuration.",
                  )}
                  control={
                    <span className="choice-row">
                      <ChromeButton
                        size="compact"
                        className="settings-btn-compact"
                        data-testid="cli-install"
                        onClick={() =>
                          void api()
                            .invoke("cli:install", {})
                            .then((r) => {
                              if (mounted.current) setCli(r as CliState);
                              if ((r as { state?: string }).state !== "installed")
                                setCliErr(t("Could not change the CLI command"));
                            })
                            .catch(async () => {
                              if (!mounted.current) return;
                              setCliErr(t("Could not change the CLI command"));
                              await refreshCli();
                            })
                        }
                      >
                        {cli?.state === "installed"
                          ? t("Reinstall CLI")
                          : cli?.state === "repair"
                            ? t("Repair CLI")
                            : t("Install CLI")}
                      </ChromeButton>
                      <ChromeButton
                        destructive
                        size="compact"
                        className="settings-btn-compact"
                        data-testid="cli-uninstall"
                        disabled={!cli || (cli.state !== "installed" && cli.state !== "repair")}
                        onClick={() =>
                          void api()
                            .invoke("cli:uninstall", {})
                            .then((r) => {
                              if (mounted.current) setCli(r as CliState);
                            })
                            .catch(async () => {
                              if (!mounted.current) return;
                              setCliErr(t("Could not change the CLI command"));
                              await refreshCli();
                            })
                        }
                      >
                        {t("Uninstall CLI")}
                      </ChromeButton>
                    </span>
                  }
                />
                {cliErr && (
                  <p className="codex-note" data-testid="cli-error">{cliErr}</p>
                )}
              </ChromeCard>
            </ChromeSection>

            <RemoteMcpSection settings={settings} />
            <ForgeSection worktreesDir={info.worktreesDir} />
          </div>
        );

      case "storage":
        return (
          <>
            <h3>{t("Archive")}</h3>
            <ArchiveSection
              threads={props.threads}
              projects={props.projects}
              settings={settings}
            />
          </>
        );

      case "about":
        return (
          <>
            <VersionSection
              appVersion={info.appVersion}
              settings={settings}
              whatsNew={info.whatsNew}
            />

            <h3>{t("About")}</h3>
            <div className="about">
              <p>
                <strong>{t("Tivano Windows")}</strong> — {t("An independent derivative of Tivano.")}{" "}
                ({t("Baseline")} {info.baselineTag}, commit{" "}
                <span className="mono">{info.baselineCommit.slice(0, 12)}</span>,{" "}
                {t("modified %@", "2026-10-23")}).{" "}
                {t("Not affiliated with or endorsed by Droppy or Jordy Spruit.")}
              </p>
              <p>
                {t("Original work:")}{" "}
                <strong>Droppy Code by Jordy Spruit (Droppy)</strong>,{" "}
                <span className="mono">https://getdroppycode.app</span>.{" "}
                {t(
                  "Licensed under AGPL-3.0 with the section-7 attribution terms; see LICENSE and THIRD_PARTY_NOTICES.md.",
                )}
              </p>
              <div className="kv">
                <span>{t("Version")}</span>
                <span className="mono">{info.appVersion}</span>
                <span>{t("Provider")}</span>
                <span>{t(info.providerLabel)}</span>
                {info.codex && (
                  <>
                    <span>{t("Codex")}</span>
                    <span className="mono">
                      {info.codex.state === "fixture"
                        ? t("offline fixture (synthetic)")
                        : info.codex.state === "configured-unverified"
                          ? t("configured — unverified")
                          : info.codex.state === "unsupported"
                            ? t("unsupported")
                            : t("unconfigured")}
                    </span>
                    <span>{t("Protocol pin")}</span>
                    <span className="mono">{info.codex.protocolPin}</span>
                    {info.codex.executable && (
                      <>
                        <span>{t("Codex executable")}</span>
                        <span className="mono">{info.codex.executable}</span>
                      </>
                    )}
                    {info.codex.reason && (
                      <>
                        <span>{t("Codex status")}</span>
                        <span className="mono">{translateError(t, info.codex.reason)}</span>
                      </>
                    )}
                  </>
                )}
                {info.syntheticRuntime && (
                  <>
                    <span>{t("Runtime")}</span>
                    <span className="mono">
                      {info.syntheticRuntime.executable} ({info.syntheticRuntime.version})
                    </span>
                  </>
                )}
                <span>{t("Data directory")}</span>
                <span className="mono">{info.dataRoot}</span>
                {info.recoveredFrom && (
                  <>
                    <span>{t("Recovered store")}</span>
                    <span className="mono">{info.recoveredFrom}</span>
                  </>
                )}
                {info.recoveredSegmentsFrom && info.recoveredSegmentsFrom !== info.recoveredFrom && (
                  <>
                    <span>{t("Recovered turn segments")}</span>
                    <span className="mono">{info.recoveredSegmentsFrom}</span>
                  </>
                )}
              </div>
              {info.recoveredFrom && (
                <p>{t("Previous store data was preserved aside.")}</p>
              )}
            </div>

            <CreditsSection />
          </>
        );
    }
  };

  const fadeMask = fadeProgress > 0 ? settingsFadeMask(fadeProgress) : null;

  return (
    <div className="settings-detail settings-modal" aria-label={t("Settings")}>
      <div
        ref={paneRef}
        id={`settings-panel-${page}`}
        className={`settings-pane${fadeProgress > 0 ? " scrolled" : ""}`}
        role="tabpanel"
        aria-labelledby={`settings-tab-${page}`}
        data-page={page}
        style={fadeMask ? { WebkitMaskImage: fadeMask, maskImage: fadeMask } : undefined}
        onScroll={(e) => {
          const clamped = Math.min(1, Math.max(0, (e.currentTarget.scrollTop - 10) / 34));
          const progress = Math.round(clamped / 0.04) * 0.04;
          setFadeProgress((current) => (Math.abs(current - progress) < 0.0001 ? current : progress));
        }}
      >
        <div className="settings-page-gutter">
          <div className="settings-page-column">{renderPage()}</div>
        </div>
      </div>
    </div>
  );
}
