// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-19.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-25: Settings > Providers page. Ported from Tivano for macOS v3.4.0
// (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/App/Views/Settings/SettingsView.swift (ProvidersSettingsPage,
//     ProviderListColumn and ProviderSettingsSection)
//   Tivano/App/Views/Settings/ProviderSelectionSection.swift
//   Tivano/App/Views/Settings/ProviderAccountsSection.swift
//   Tivano/App/Views/Settings/ProviderUpdateViews.swift
//   Tivano/App/Views/Usage/UsageViews.swift
// The floating rail containment is a Windows/React translation of
// SettingsIconRail.swift; provider brand marks are imported via BrandIcons.tsx.

import { useCallback, useEffect, useRef, useState } from "react";
import { AllProvidersGridIcon, ProviderIcon } from "./BrandIcons";
import type { TivanoCodeAuthKind, TivanoCodeEndpointPublic, TivanoCodeState, TivanoCodeWireProtocol } from "../../shared/tivanoCode";
import type { AppInfo, CodexSetupState, Settings } from "../../shared/types";
import type { CodexAccountsSnapshot, ProviderAccountState, ProviderAccountView } from "../../shared/providerAccounts";
import type { RequestChannel } from "../../shared/ipc";
import { providerAccountViewTitle } from "../../shared/providerAccounts";
import { remainingFraction, remainingPercentText, windowIsIdle, type PlanLimits, type PlanLimitWindow } from "../../shared/planLimits";
import {
  PROVIDER_GROUP_TITLE,
  PROVIDER_STATUS_TITLE,
  groupProviders,
  normalizeHiddenProviderIds,
  providerEntries,
  toggleHiddenProvider,
  visibleProviders,
  type ProviderAccountEntry,
  type ProviderEntry,
  type ProviderListStatus,
} from "../../shared/providerSettings";
import { callApi, tryCall } from "../client";
import { translateError } from "../i18n";
import { useT } from "../locale";
import {
  ChromeButton,
  ChromeCard,
  ChromeRow,
  ChromeRowDivider,
  ChromeSection,
  ChromeSelect,
  ChromeTextInput,
  ChromeSwitch,
} from "./ChromeControls";

const RAIL_COLLAPSE_MS = 120;

function inside(root: Node | null, node: Node | null): boolean {
  for (let cur: Node | null = node; cur; cur = cur.parentNode) if (cur === root) return true;
  return false;
}

/** Scroll the floating rail manually after the non-passive wheel listener
 * has stopped the event. Chromium/Electron wheel units are pixels, lines,
 * or pages (deltaMode 0/1/2). */
export function scrollProviderRailCard(
  card: HTMLElement,
  deltaY: number,
  deltaMode: number,
): void {
  const maxTop = card.scrollHeight - card.clientHeight;
  if (maxTop <= 0) return;
  const unit = deltaMode === 1 ? 16 : deltaMode === 2 ? Math.max(1, card.clientHeight) : 1;
  card.scrollTop = Math.min(maxTop, Math.max(0, card.scrollTop + deltaY * unit));
}

/** React 19's delegated wheel listener is passive in Chromium, so rail
 * containment must be a native non-passive listener. */
export function installProviderRailWheelIsolation(
  wrap: HTMLElement,
  card: () => HTMLElement | null,
): () => void {
  const onWheel = (event: WheelEvent) => {
    event.preventDefault();
    event.stopPropagation();
    const el = card();
    if (el) scrollProviderRailCard(el, event.deltaY, event.deltaMode);
  };
  wrap.addEventListener("wheel", onWheel, { passive: false });
  return () => wrap.removeEventListener("wheel", onWheel);
}

function StatusDot(props: { status: ProviderListStatus }): React.JSX.Element {
  const t = useT();
  return (
    <span
      className={`prov-dot prov-dot-${props.status}`}
      data-status={props.status}
      role="img"
      aria-label={t(PROVIDER_STATUS_TITLE[props.status])}
    />
  );
}

function SwitchRow(props: { label: string; detail: string; on: boolean; onToggle: () => void }) {
  return (
    <ChromeRow
      className="prov-row"
      title={<strong>{props.label}</strong>}
      detail={<span className="dim">{props.detail}</span>}
      control={
        <ChromeSwitch aria-label={props.label} checked={props.on} onChange={props.onToggle} />
      }
    />
  );
}

export function ProviderAccountsRow(props: {
  accounts: ProviderAccountEntry[];
  usage?: string | undefined;
}): React.JSX.Element | null {
  const t = useT();
  const [open, setOpen] = useState(false);
  const active = props.accounts.find((a) => a.active) ?? props.accounts[0];
  if (!active) return null;
  const expandable = props.accounts.length > 1;
  const summary = [t(active.title), props.usage].filter(Boolean).join(" · ");
  return (
    <div className="prov-accounts" data-testid="provider-accounts">
      <div className="prov-row">
        <div className="prov-row-text">
          <strong>{t("Accounts")}</strong>
          <span className="dim" data-testid="provider-accounts-summary">{summary}</span>
        </div>
        {expandable && (
          <button
            type="button"
            className="prov-disclosure"
            aria-expanded={open}
            aria-label={t("Accounts")}
            title={t(open ? "Expanded" : "Collapsed")}
            onClick={() => setOpen(!open)}
          >
            {open ? "▾" : "▸"}
          </button>
        )}
      </div>
      {expandable && open && (
        <ul className="prov-account-list">
          {props.accounts.map((a) => (
            <li key={a.id} data-account-id={a.id}>
              <span>{t(a.title)}</span>
              {a.detail && <span className="dim mono">{translateError(t, a.detail)}</span>}
              {a.active && <span className="prov-tag">{t("In use")}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export type AccountAction = (channel: RequestChannel, payload: unknown) => Promise<unknown>;

function asAccountsSnapshot(value: unknown): CodexAccountsSnapshot | null {
  if (typeof value !== "object" || value === null) return null;
  const row = value as Partial<CodexAccountsSnapshot>;
  return Array.isArray(row.accounts) && typeof row.states === "object" && row.states !== null
    ? row as CodexAccountsSnapshot
    : null;
}

/** Settings-side mirror of ProviderAccounts. The renderer sees only the
 *  snapshot DTO; every mutation is a small main-owned account operation. */
export function useProviderAccounts(enabled: boolean, provider: "codex" | "claude"): {
  snapshot: CodexAccountsSnapshot | null;
  invokeAccount: AccountAction;
  reload: (force?: boolean) => Promise<void>;
} {
  const [snapshot, setSnapshot] = useState<CodexAccountsSnapshot | null>(null);
  const scopedPayload = useCallback((payload: unknown) => {
    const base = typeof payload === "object" && payload !== null && !Array.isArray(payload)
      ? { ...(payload as Record<string, unknown>) }
      : {};
    // Codex remains the pre-multi-provider default on the main side. Only
    // Claude needs the bounded discriminator across IPC.
    return provider === "codex" ? base : { ...base, provider };
  }, [provider]);
  const reload = useCallback(async (force = false) => {
    if (!enabled) return;
    const result = asAccountsSnapshot(await callApi(
      force ? "providerAccounts:refresh" : "providerAccounts:state",
      scopedPayload({}),
    ));
    if (result) setSnapshot(result);
  }, [enabled, scopedPayload]);
  useEffect(() => {
    if (enabled) void reload(false).catch(() => {});
  }, [enabled, reload]);
  const probing = snapshot?.accounts.some((account) => {
    const state = snapshot.states[account.id];
    return state?.isSigningIn === true || state?.isChecking === true;
  }) === true;
  useEffect(() => {
    if (!enabled || !probing) return undefined;
    const timer = setInterval(() => void reload(false).catch(() => {}), 2000);
    return () => clearInterval(timer);
  }, [enabled, probing, reload]);
  const invokeAccount = useCallback(async (channel: RequestChannel, payload: unknown) => {
    if (!enabled) return null;
    const result = await callApi(channel, scopedPayload(payload));
    const nested = typeof result === "object" && result !== null
      ? asAccountsSnapshot((result as { state?: unknown }).state)
      : null;
    if (nested) setSnapshot(nested);
    else await reload(false).catch(() => {});
    return result;
  }, [enabled, reload, scopedPayload]);
  return { snapshot, invokeAccount, reload };
}

export function useCodexAccounts(enabled: boolean): ReturnType<typeof useProviderAccounts> {
  return useProviderAccounts(enabled, "codex");
}

function usageWindows(state: ProviderAccountState | undefined): PlanLimitWindow[] {
  const windows = (state?.limits?.windows ?? []).filter((window) => window.kind === "quota" && !window.id.includes("extra"));
  const selected = [
    windows.find((window) => window.title.startsWith("5-hour")),
    windows.find((window) => window.title.startsWith("Weekly")),
  ].filter((window): window is PlanLimitWindow => window !== undefined);
  return selected.length ? selected : windows.slice(0, 2);
}

function resetText(date: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.floor((date - now) / 1000));
  if (seconds < 86_400) {
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    return hours > 0 ? `in ${hours} hr ${minutes} min` : `in ${Math.max(1, minutes)} min`;
  }
  return new Date(date).toLocaleString(undefined, seconds < 6 * 86_400
    ? { weekday: "short", hour: "numeric", minute: "2-digit" }
    : { month: "short", day: "numeric" });
}

function accountStatusDetail(
  account: ProviderAccountView,
  state: ProviderAccountState | undefined,
  active: boolean,
  t: (key: string, ...vars: string[]) => string,
): { detail: string; notice: string | null; needsSignIn: boolean } {
  const parts = [
    state?.limits?.planName ?? account.plan,
    account.email === providerAccountViewTitle(account) ? undefined : account.email,
    account.organizationName ?? account.organizationID,
  ].filter((part): part is string => typeof part === "string" && part.length > 0);
  const problem = state?.problem ?? state?.limits?.problem;
  const authProblem = state?.limits?.problemKind === "authentication" || state?.auth?.kind === "signedOut";
  let notice: string | null = null;
  if (state?.isSigningIn) parts.push(t("Waiting for sign-in…"));
  else if (state?.isChecking) parts.push(t("Checking…"));
  else if (state?.auth?.kind === "signedOut") {
    parts.push(t("Signed out"));
    notice = problem ?? null;
  } else if (problem) {
    notice = problem;
    parts.push(authProblem ? t("Login expired") : problem);
  } else if (state?.exhaustedUntil !== undefined && state.exhaustedUntil > Date.now()) {
    parts.push(t("Usage limit reached · resets %@", resetText(state.exhaustedUntil)));
  } else if (active) parts.push(t("In use"));
  return {
    detail: parts.join(" · "),
    notice,
    needsSignIn: state?.isSigningIn !== true && (state?.auth?.kind === "signedOut" || authProblem),
  };
}

function UsageBar(props: { window: PlanLimitWindow }): React.JSX.Element {
  const t = useT();
  const fraction = remainingFraction(props.window);
  const danger = fraction <= 0.05;
  const warning = !danger && fraction <= 0.20;
  const remaining = t("%@ remaining", remainingPercentText(props.window));
  return (
    <div className="plan-limit-row" data-limit-id={props.window.id}>
      <div className="plan-limit-head">
        <span>{t(props.window.title)}</span>
        <span className="dim">
          {props.window.resetsAt ? t("Resets %@", resetText(props.window.resetsAt)) : windowIsIdle(props.window) ? t("Idle") : ""}
        </span>
        <span className={danger ? "plan-danger" : warning ? "plan-warning" : "dim"}>{remaining}</span>
      </div>
      {props.window.detail && <div className="dim plan-limit-detail">{props.window.detail}</div>}
      <div className="plan-bar" role="meter" aria-label={t(props.window.title)} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(fraction * 100)}>
        <div className={`plan-bar-fill${danger ? " danger" : warning ? " warning" : ""}`} style={{ width: `${Math.round(fraction * 100)}%` }} />
      </div>
    </div>
  );
}

function BankedResets(props: {
  credits: NonNullable<PlanLimits["resetCredits"]>;
  invokeAccount: AccountAction;
  onAfter: () => void;
}): React.JSX.Element {
  const t = useT();
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const rows = [
    ...props.credits.credits.map((credit) => ({ id: credit.id, credit })),
    ...Array.from({ length: Math.max(0, props.credits.availableCount - props.credits.credits.length) }, (_, index) => ({ id: `unlisted-${index}`, credit: undefined })),
  ];
  const useCredit = async (id: string, creditId?: string) => {
    setBusy(id);
    setMessage(null);
    try {
      const result = await props.invokeAccount("providerAccounts:consume-reset", creditId ? { creditId } : {});
      const outcome = typeof result === "object" && result !== null ? (result as { outcome?: unknown }).outcome : undefined;
      const error = typeof result === "object" && result !== null ? (result as { error?: unknown }).error : undefined;
      setMessage(outcome === "reset" ? t("Usage was reset.")
        : outcome === "nothingToReset" ? t("There was no active usage to reset.")
        : outcome === "noCredit" ? t("No banked resets are left.")
        : outcome === "alreadyRedeemed" ? t("That reset was already used.")
        : typeof error === "string" && error.length > 0 ? error
        : null);
      setConfirming(null);
      props.onAfter();
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="banked-resets" data-testid="banked-resets">
      <div className="banked-head">
        <strong>{t("Banked resets")}</strong>
        <span className="dim">· {props.credits.availableCount === 0 ? t("None available yet") : props.credits.availableCount === 1 ? t("1 available") : t("%lld available", String(props.credits.availableCount))}</span>
      </div>
      {message && <div className="dim banked-message">{message}</div>}
      {rows.map((row, index) => (
        <div className="banked-row" key={row.id}>
          <div className="prov-row-text">
            <span>{row.credit?.title ?? t(rows.length > 1 ? "Reset %lld" : "Reset", String(index + 1))}</span>
            {row.credit?.expiresAt && <span className="dim">{t("Expires %@", resetText(row.credit.expiresAt))}</span>}
            {row.credit?.detail && <span className="dim">{row.credit.detail}</span>}
          </div>
          {confirming === row.id ? (
            <span className="banked-actions">
              <ChromeButton disabled={busy !== null} onClick={() => setConfirming(null)}>{t("Cancel")}</ChromeButton>
              <ChromeButton disabled={busy !== null} onClick={() => void useCredit(row.id, row.credit?.id)}>{busy === row.id ? t("Resetting…") : t("Reset now")}</ChromeButton>
            </span>
          ) : (
            <ChromeButton disabled={busy !== null || props.credits.availableCount === 0} onClick={() => setConfirming(row.id)}>
              {t("Use reset")}
            </ChromeButton>
          )}
        </div>
      ))}
    </div>
  );
}

export function PlanLimitsPanel(props: {
  limits: PlanLimits | undefined;
  loading: boolean;
  invokeAccount: AccountAction;
  reload: () => void;
  providerName?: string | undefined;
}): React.JSX.Element {
  const t = useT();
  const limits = props.limits;
  return (
    <div className="prov-usage-block" data-testid="plan-limits-panel">
      <div className="prov-usage-head">
        <span>{limits?.planName ? t("Remaining plan limits · %@", limits.planName) : t("Remaining plan limits")}</span>
        <ChromeButton disabled={props.loading} onClick={props.reload}>{props.loading ? t("Checking…") : t("Refresh")}</ChromeButton>
      </div>
      {limits ? (
        <>
          {limits.windows.map((window) => <UsageBar key={window.id} window={window} />)}
          {limits.resetCredits && <BankedResets credits={limits.resetCredits} invokeAccount={props.invokeAccount} onAfter={props.reload} />}
          {limits.problem && <p className="dim">{t(limits.problem)}</p>}
        </>
      ) : !props.loading ? <p className="dim">{t("%@ did not report plan limits.", props.providerName ?? "Codex")}</p> : null}
    </div>
  );
}

function CodexAccountsControl(props: {
  snapshot: CodexAccountsSnapshot | null;
  invokeAccount: AccountAction;
  provider?: "codex" | "claude" | undefined;
}): React.JSX.Element {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [importing, setImporting] = useState(false);
  const snapshot = props.snapshot;
  const accounts = snapshot?.accounts ?? [];
  const candidates = snapshot?.importCandidates ?? [];
  const active = accounts.find((account) => account.id === snapshot?.activeAccountId) ?? accounts[0];
  const activeState = active ? snapshot?.states[active.id] : undefined;
  const activeWindows = usageWindows(activeState);
  const needs = accounts.filter((account) => accountStatusDetail(account, snapshot?.states[account.id], account.id === active?.id, t).needsSignIn).length;
  const detail = [
    active ? providerAccountViewTitle(active) : null,
    ...activeWindows.map((window) => `${t(window.title)} · ${t("%@ remaining", remainingPercentText(window))}`),
    needs === 1 ? t("1 account needs sign-in") : needs > 1 ? t("%lld accounts need sign-in", String(needs)) : null,
  ].filter(Boolean).join(" · ");
  const act = async (channel: RequestChannel, payload: unknown) => {
    setBusy(true);
    try { await props.invokeAccount(channel, payload); }
    finally { setBusy(false); }
  };
  const importAccounts = async () => {
    setImporting(true);
    try { await props.invokeAccount("providerAccounts:import", { ids: candidates.map((candidate) => candidate.id) }); }
    finally { setImporting(false); }
  };
  const row = (account: ProviderAccountView) => {
    const state = snapshot?.states[account.id];
    const isActive = account.id === active?.id;
    const status = accountStatusDetail(account, state, isActive, t);
    const windows = usageWindows(state);
    return (
      <div className="prov-account-live-row" key={account.id} data-account-id={account.id} title={status.notice ?? undefined}>
        <div className="prov-row-text">
          <strong>{providerAccountViewTitle(account)}{isActive ? " ✓" : ""}</strong>
          {status.detail && <span className="dim">{status.detail}</span>}
        </div>
        <div className="prov-account-windows">
          {windows.map((window) => (
            <span key={window.id} className={remainingFraction(window) <= 0.05 ? "plan-danger" : remainingFraction(window) <= 0.2 ? "plan-warning" : "dim"}>
              {t(window.title)} · {t("%@ remaining", remainingPercentText(window))}
            </span>
          ))}
        </div>
        <div className="prov-account-actions">
          {!isActive && state?.auth?.kind === "signedIn" && (
            <ChromeButton disabled={busy} onClick={() => void act("providerAccounts:select", { id: account.id })}>{t("Use this account")}</ChromeButton>
          )}
          <ChromeButton disabled={busy || state?.isSigningIn === true} onClick={() => void act("providerAccounts:sign-in", { id: account.id })}>
            {state?.isSigningIn ? t("Waiting for sign-in…") : t("Sign in again")}
          </ChromeButton>
        </div>
      </div>
    );
  };
  return (
    <div className="prov-accounts-live" data-testid={`${props.provider ?? "codex"}-accounts-control`}>
      <ChromeRow
        className="prov-row"
        title={t("Accounts")}
        detail={<span className="dim">{detail || t("Checking…")}</span>}
        control={
          <span className="prov-account-header-actions">
            {(props.provider ?? "codex") === "codex" && (
              <span className="prov-mode-picker" role="group" aria-label={t("Account selection")}>
                <button type="button" className={snapshot?.switchMode !== "automatic" ? "active" : ""} disabled={busy} onClick={() => void act("providerAccounts:set-mode", { mode: "manual" })}>{t("Manual")}</button>
                <button type="button" className={snapshot?.switchMode === "automatic" ? "active" : ""} disabled={busy} onClick={() => void act("providerAccounts:set-mode", { mode: "automatic" })}>{t("Automatic")}</button>
              </span>
            )}
            <ChromeButton aria-label={t("Add account")} disabled={busy} onClick={() => void act("providerAccounts:add", {})}>{t("Add account")}</ChromeButton>
            {accounts.length > 1 && (
              <button type="button" className="prov-disclosure" aria-expanded={expanded} aria-label={t("Accounts")} onClick={() => setExpanded(!expanded)}>
                {expanded ? "▾" : "▸"}
              </button>
            )}
          </span>
        }
      />
      {accounts.length === 1 && row(accounts[0]!)}
      {accounts.length > 1 && expanded && accounts.map(row)}
      {candidates.length > 0 && (
        <>
          <ChromeRowDivider />
          <ChromeRow
            className="prov-row"
            title={t("Found %lld Codex accounts saved by other tools", String(candidates.length))}
            detail={<span className="dim">{t("Importing copies their sign-in into Tivano. The copy in the other tool may need to sign in again after Tivano refreshes it.")}</span>}
            control={(
              <ChromeButton disabled={busy || importing} onClick={() => void importAccounts()}>
                {importing ? t("Checking…") : t("Import")}
              </ChromeButton>
            )}
          />
        </>
      )}
    </div>
  );
}

const LIMIT_PROVIDERS = new Set([
  "codex",
  "claude",
  "antigravity",
  "copilot",
  "commandcode",
  "zcode",
  "tivanoCode",
]);
const CREDIT_PROVIDERS = new Set(["commandcode", "tivanoCode", "dsh"]);

/** The Settings card half of PlanLimitsView/CreditsView. Codex reads the
 * active account's real registry state; providers without Windows readers keep
 * the honest frozen absence text. */
function ProviderUsageSection(props: {
  entry: ProviderEntry;
  codexSnapshot: CodexAccountsSnapshot | null;
  codexAccountsAvailable: boolean;
  invokeAccount: AccountAction;
  reloadCodex: () => void;
}): React.JSX.Element | null {
  const t = useT();
  const { entry } = props;
  if (!entry.windowsSupported || entry.status === "notInstalled" || entry.signedOut) return null;
  const showsLimits = LIMIT_PROVIDERS.has(entry.id);
  const showsCredits = CREDIT_PROVIDERS.has(entry.id);
  if (!showsLimits && !showsCredits) return null;
  const liveAccounts = (entry.id === "codex" || entry.id === "claude") && props.codexAccountsAvailable;
  const active = liveAccounts
    ? props.codexSnapshot?.accounts.find((account) => account.id === props.codexSnapshot?.activeAccountId) ?? props.codexSnapshot?.accounts[0]
    : undefined;
  const activeState = active ? props.codexSnapshot?.states[active.id] : undefined;
  return (
    <div className="prov-usage" data-testid="provider-usage">
      {showsLimits && liveAccounts && (
        <PlanLimitsPanel
          limits={activeState?.limits}
          loading={activeState?.isChecking === true}
          invokeAccount={props.invokeAccount}
          reload={props.reloadCodex}
          providerName={entry.name}
        />
      )}
      {showsLimits && !liveAccounts && (
        <div className="prov-usage-block">
          <div className="prov-usage-head">
            <span>{t("Remaining plan limits")}</span>
          </div>
          <p className="dim">{t("%@ did not report plan limits.", entry.name)}</p>
        </div>
      )}
      {showsCredits && (
        <div className="prov-usage-block">
          <div className="prov-usage-head">
            <strong>{t("Remaining credits")}</strong>
          </div>
          <p className="dim">{t("%@ did not report a balance.", entry.name)}</p>
        </div>
      )}
    </div>
  );
}

function providerStatusTitle(entry: ProviderEntry, t: (key: string, ...args: string[]) => string): string {
  if (!entry.windowsSupported) return t("Unsupported on Windows yet");
  if (entry.status === "notInstalled") return t("Not installed");
  if (entry.signedOut) return t("Not signed in");
  if (entry.reason) return translateError(t, entry.reason);
  if (entry.checking) return t("Checking…");
  if (entry.runtimeState === "configured-unverified")
    return entry.auth === "signedIn" && entry.version
      ? t("Installed · %@", entry.version)
      : entry.authMessage
        ? translateError(t, entry.authMessage)
        : t("configured — unverified");
  if (entry.runtimeState === "unconfigured") return t("Not configured");
  if (entry.runtimeState === "fixture") return t("Signed in");
  if (entry.version) return t("Installed · %@", entry.version);
  return t("Installed");
}

function endpointForWrite(endpoint: TivanoCodeEndpointPublic): Omit<TivanoCodeEndpointPublic, "keyConfigured" | "extraHeaders"> {
  const { keyConfigured: _keyConfigured, extraHeaders: _extraHeaders, ...rest } = endpoint;
  return rest;
}

function protocolLabel(protocol: TivanoCodeWireProtocol): string {
  return protocol === "anthropic-messages"
    ? "Anthropic Messages"
    : protocol === "openai-responses"
      ? "OpenAI Responses"
      : "OpenAI Chat";
}

function blankCustomEndpoint(protocol: TivanoCodeWireProtocol): Omit<TivanoCodeEndpointPublic, "keyConfigured" | "extraHeaders"> {
  const suffix = Math.random().toString(16).slice(2, 8);
  const label = protocolLabel(protocol);
  return {
    id: `custom-${protocol}-${suffix}`,
    name: `Custom ${label}`,
    baseURL: "",
    wireProtocol: protocol,
    auth: { kind: "dpapi" },
    models: [],
    isEnabled: false,
    autoDiscoverModels: true,
  };
}

function useTivanoCode(enabled: boolean): {
  state: TivanoCodeState | null;
  reload: () => Promise<void>;
} {
  const [state, setState] = useState<TivanoCodeState | null>(null);
  const reload = useCallback(async () => {
    if (!enabled) return;
    const value = await callApi("tivanoCode:state", {});
    if (
      typeof value === "object" && value !== null &&
      Array.isArray((value as Partial<TivanoCodeState>).endpoints) &&
      Array.isArray((value as Partial<TivanoCodeState>).templates)
    ) setState(value as TivanoCodeState);
  }, [enabled]);
  useEffect(() => {
    if (!enabled) return;
    void reload().catch(() => {});
  }, [enabled, reload]);
  return { state, reload };
}

function TivanoCodeEndpointEditor(props: {
  endpoint: TivanoCodeEndpointPublic;
  reload: () => Promise<void>;
}): React.JSX.Element {
  const t = useT();
  const endpoint = props.endpoint;
  const [name, setName] = useState(endpoint.name);
  const [baseURL, setBaseURL] = useState(endpoint.baseURL);
  const [apiKey, setApiKey] = useState("");
  const [authKind, setAuthKind] = useState<TivanoCodeAuthKind>(endpoint.auth.kind);
  const [envVariable, setEnvVariable] = useState(endpoint.auth.variable ?? "");
  const [modelId, setModelId] = useState("");
  const [modelName, setModelName] = useState("");
  const saveEndpoint = async (patch: Partial<TivanoCodeEndpointPublic>) => {
    const next = { ...endpoint, ...patch };
    await callApi("tivanoCode:upsert-endpoint", { endpoint: endpointForWrite(next) });
    await props.reload();
  };
  const saveDetails = async () => {
    await saveEndpoint({
      name: name.trim() || endpoint.id,
      baseURL: baseURL.trim(),
      auth: authKind === "env"
        ? { kind: "env", variable: envVariable.trim() || "API_KEY" }
        : authKind === "none"
          ? { kind: "none" }
          : { kind: "dpapi" },
    });
  };
  const addModel = async () => {
    const id = modelId.trim();
    if (!id) return;
    const nameValue = modelName.trim() || id;
    await saveEndpoint({
      models: [
        ...endpoint.models.filter((model) => model.id !== id),
        {
          id,
          name: nameValue,
          contextWindow: 128000,
          maxOutputTokens: 16384,
          isCustom: true,
        },
      ],
    });
    setModelId("");
    setModelName("");
  };
  const removeModel = async (id: string) => {
    await saveEndpoint({ models: endpoint.models.filter((model) => model.id !== id) });
  };
  const discoverModels = async () => {
    await callApi("tivanoCode:discover-models", { id: endpoint.id });
    await props.reload();
  };
  const stateLabel = endpoint.auth.kind === "none"
    ? t("No key required")
    : endpoint.keyConfigured
      ? t("Configured")
      : t("API key required");
  return (
    <div className="prov-row" data-testid="tivano-endpoint" data-endpoint-id={endpoint.id}>
      <div className="prov-row-text">
        <strong>{endpoint.name}</strong>
        <span className="dim">{endpoint.baseURL || t("No URL")} · {t(protocolLabel(endpoint.wireProtocol))} · {endpoint.models.length === 1 ? t("1 model") : t("%@ models", String(endpoint.models.length))} · {stateLabel}</span>
        <ChromeTextInput aria-label={t("Endpoint name")} value={name} onChange={(e) => setName(e.target.value)} placeholder={endpoint.id} />
        <ChromeTextInput aria-label={t("Endpoint URL")} value={baseURL} onChange={(e) => setBaseURL(e.target.value)} placeholder="https://api.example.com/v1" />
        <label className="dim">
          {t("Key storage")}
          <ChromeSelect aria-label={t("Key storage")} value={authKind} onChange={(event) => setAuthKind(event.target.value as TivanoCodeAuthKind)}>
            <option value="dpapi">{t("Windows encrypted storage")}</option>
            <option value="env">{t("Environment variable")}</option>
            <option value="none">{t("No key required")}</option>
          </ChromeSelect>
        </label>
        {authKind === "env" && (
          <ChromeTextInput aria-label={t("Environment variable")} value={envVariable} onChange={(e) => setEnvVariable(e.target.value)} placeholder="API_KEY" />
        )}
        <span className="dim">{t("Models")}: {endpoint.models.length === 0 ? t("No models yet") : ""}</span>
        {endpoint.models.map((model) => (
          <span key={model.id} className="dim">
            {model.name} · {model.id} · {model.contextWindow.toLocaleString()} {t("tokens")}
            <ChromeButton size="compact" onClick={() => void removeModel(model.id)}>{t("Remove model")}</ChromeButton>
          </span>
        ))}
        <ChromeTextInput aria-label={t("Model id")} value={modelId} onChange={(e) => setModelId(e.target.value)} placeholder={t("Model id")} />
        <ChromeTextInput aria-label={t("Model name")} value={modelName} onChange={(e) => setModelName(e.target.value)} placeholder={t("Model name (optional)")} />
        {endpoint.auth.kind === "dpapi" && (
          <ChromeTextInput aria-label={t("API key")} type="password" value={apiKey} onChange={(e) => setApiKey(e.target.value)} placeholder={endpoint.keyConfigured ? t("Replace saved API key") : t("API key")} autoComplete="off" />
        )}
      </div>
      <span className="prov-status">
        <ChromeSwitch aria-label={t("Enable endpoint")} checked={endpoint.isEnabled} onChange={() => void saveEndpoint({ isEnabled: !endpoint.isEnabled })} />
        <ChromeButton onClick={() => void saveDetails()}>{t("Save")}</ChromeButton>
        <ChromeButton onClick={() => void addModel()} disabled={!modelId.trim()}>{t("Add model")}</ChromeButton>
        <ChromeButton disabled={!endpoint.keyConfigured} onClick={() => void discoverModels()}>{t("Fetch models")}</ChromeButton>
        {endpoint.auth.kind === "dpapi" && (
          <>
            <ChromeButton disabled={!apiKey.trim()} onClick={() => void (async () => {
              await callApi("tivanoCode:set-key", { id: endpoint.id, key: apiKey });
              setApiKey("");
              await props.reload();
            })()}>{t("Save key")}</ChromeButton>
            <ChromeButton disabled={!endpoint.keyConfigured} onClick={() => void (async () => {
              await callApi("tivanoCode:clear-key", { id: endpoint.id });
              await props.reload();
            })()}>{t("Clear key")}</ChromeButton>
          </>
        )}
        <ChromeButton destructive onClick={() => void (async () => {
          await callApi("tivanoCode:remove-endpoint", { id: endpoint.id });
          await props.reload();
        })()}>{t("Remove")}</ChromeButton>
      </span>
    </div>
  );
}

function TivanoCodeEndpointsControl(): React.JSX.Element {
  const t = useT();
  const { state, reload } = useTivanoCode(true);
  const templates = state?.templates ?? [];
  const [templateId, setTemplateId] = useState("");
  const selectedTemplate = templates.find((template) => template.id === templateId) ?? templates[0];
  const addCustom = async (protocol: TivanoCodeWireProtocol) => {
    await callApi("tivanoCode:upsert-endpoint", { endpoint: blankCustomEndpoint(protocol) });
    await reload();
  };
  const addTemplate = async () => {
    if (!selectedTemplate) return;
    const endpoint = endpointForWrite(selectedTemplate);
    if ((state?.endpoints ?? []).some((row) => row.id === endpoint.id)) {
      let suffix = 2;
      while ((state?.endpoints ?? []).some((row) => row.id === `${endpoint.id}-${suffix}`)) suffix += 1;
      endpoint.id = `${endpoint.id}-${suffix}`;
    }
    await callApi("tivanoCode:upsert-endpoint", { endpoint });
    await reload();
  };
  return (
    <>
      <ChromeRowDivider />
      <div className="prov-row" data-testid="tivano-code-endpoints">
        <div className="prov-row-text">
          <strong>{t("Endpoints")}</strong>
          <span className="dim">
            {state
              ? t("%@ of %@ endpoints ready", String(state.readyEndpoints), String(state.endpoints.length))
              : t("Loading endpoints…")}
            {!state?.encryptionAvailable && ` · ${t("Windows DPAPI encryption is unavailable")}`}
          </span>
        </div>
        <span className="prov-status">
          {templates.length > 0 && (
            <>
              <ChromeSelect aria-label={t("Endpoint template")} value={selectedTemplate?.id ?? ""} onChange={(event) => setTemplateId(event.target.value)}>
                {templates.map((template) => <option key={template.id} value={template.id}>{template.name}</option>)}
              </ChromeSelect>
              <ChromeButton onClick={() => void addTemplate()}>{t("Add endpoint")}</ChromeButton>
            </>
          )}
          <ChromeButton onClick={() => void addCustom("openai-chat")}>{t("Custom OpenAI Chat")}</ChromeButton>
          <ChromeButton onClick={() => void addCustom("openai-responses")}>{t("Custom OpenAI Responses")}</ChromeButton>
          <ChromeButton onClick={() => void addCustom("anthropic-messages")}>{t("Custom Anthropic Messages")}</ChromeButton>
        </span>
      </div>
      {(state?.endpoints ?? []).map((endpoint) => (
        <TivanoCodeEndpointEditor key={`${endpoint.id}:${endpoint.models.length}:${endpoint.keyConfigured}`} endpoint={endpoint} reload={reload} />
      ))}
    </>
  );
}

function ProviderCard(props: {
  entry: ProviderEntry;
  settings: Settings;
  codexSnapshot: CodexAccountsSnapshot | null;
  codexAccountsAvailable: boolean;
  invokeAccount: AccountAction;
  reloadCodex: () => void;
  claudeSnapshot: CodexAccountsSnapshot | null;
  claudeAccountsAvailable: boolean;
  invokeClaudeAccount: AccountAction;
  reloadClaude: () => void;
}): React.JSX.Element {
  const t = useT();
  const { entry, settings } = props;
  const usesClaudeAccounts = entry.id === "claude";
  const accountSnapshot = usesClaudeAccounts ? props.claudeSnapshot : props.codexSnapshot;
  const accountsAvailable = usesClaudeAccounts ? props.claudeAccountsAvailable : props.codexAccountsAvailable;
  const invokeAccount = usesClaudeAccounts ? props.invokeClaudeAccount : props.invokeAccount;
  const reloadAccounts = usesClaudeAccounts ? props.reloadClaude : props.reloadCodex;
  const unsupported = !entry.windowsSupported;
  const effectDetail = entry.savedEffect === "pending-restart"
    ? t("Takes effect on next launch")
    : entry.savedEffect === "blocked"
      ? t("Blocked by an explicit override")
      : null;
  const updateDetail = unsupported
    ? null
    : entry.status === "notInstalled" || !entry.agentName || entry.runtimeState === "fixture"
      ? null
      : [
          entry.version ? t("Version %@", entry.version) : t("Version unknown"),
          settings.checksCLIUpdates === true ? null : t("Automatic update checks are off."),
          effectDetail,
        ].filter(Boolean).join(" ");
  const cardTitle = providerStatusTitle(entry, t);
  const installDetail = t(
    "%@ was not found on your PATH. Install it from the link on the right, then click Check providers again.",
    entry.name,
  );
  return (
    <ChromeCard className="prov-card" data-provider-card={entry.id}>
      <div className="prov-card-head">
        <span className="prov-icon prov-card-icon" aria-hidden="true">
          <ProviderIcon provider={entry.id} size={28} />
        </span>
        <div className="prov-row-text">
          <strong>{t(entry.name)}</strong>
          <span className="dim">{entry.agentName && entry.accountLabel ? `${t(entry.agentName)} · ${t(entry.accountLabel)}` : t(entry.route)}</span>
        </div>
      </div>
      <ChromeRowDivider />
      <div className="prov-row" data-testid="provider-status-row">
        <div className="prov-row-text">
          <strong>{cardTitle}</strong>
          {unsupported && <span className="dim">{t(entry.unsupportedReason ?? "Windows support is not wired yet.")}</span>}
          {!unsupported && updateDetail && <span className="dim">{updateDetail}</span>}
          {!unsupported && entry.signedOut && entry.loginCommand && (
            <span className="dim mono">{entry.loginCommand}</span>
          )}
        </div>
        <span className="prov-status">
          <StatusDot status={entry.status} />
          {t(PROVIDER_STATUS_TITLE[entry.status])}
        </span>
      </div>
      {settings.showsProviderUsage !== false && (
        <ProviderUsageSection
          entry={entry}
          codexSnapshot={accountSnapshot}
          codexAccountsAvailable={accountsAvailable}
          invokeAccount={invokeAccount}
          reloadCodex={reloadAccounts}
        />
      )}
      {settings.showsProviderBinaryPaths === true && (
        <>
          <ChromeRowDivider />
          <div className="prov-row" data-testid="provider-executable">
            <div className="prov-row-text">
              <strong>{t("Executable path")}</strong>
              <span className="dim mono">{entry.executable ?? t("Not set")}</span>
            </div>
          </div>
        </>
      )}
      {!unsupported && entry.status === "notInstalled" && entry.installUrl && (
        <>
          <ChromeRowDivider />
          <ChromeRow
            className="prov-row"
            title={t("Install")}
            detail={installDetail}
            control={
              <ChromeButton
                onClick={() => tryCall("links:open-external", { url: entry.installUrl })}
              >
                {t("Get %@", entry.name)}
              </ChromeButton>
            }
          />
        </>
      )}
      {!unsupported && entry.signedOut && entry.supportsSignIn && (
        <>
          <ChromeRowDivider />
          <ChromeRow
            className="prov-row"
            title={t("Sign in")}
            detail={t("Click Sign in on the right.")}
            control={<ChromeButton disabled>{t("Sign in")}</ChromeButton>}
          />
        </>
      )}
      {entry.id === "tivanoCode" && <TivanoCodeEndpointsControl />}
      {(entry.id === "codex" || entry.id === "claude") && accountsAvailable ? (
        <>
          <ChromeRowDivider />
          <CodexAccountsControl
            snapshot={accountSnapshot}
            invokeAccount={invokeAccount}
            provider={entry.id === "claude" ? "claude" : "codex"}
          />
        </>
      ) : entry.accounts.length > 0 ? (
        <>
          <ChromeRowDivider />
          <ProviderAccountsRow accounts={entry.accounts} />
        </>
      ) : null}
    </ChromeCard>
  );
}

function ProviderRail(props: {
  entries: ProviderEntry[];
  selected: string | null;
  onSelect: (id: string | null) => void;
}): React.JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const navRef = useRef<HTMLElement | null>(null);
  const suppressFocusOpen = useRef(false);
  const cancel = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };

  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap || typeof wrap.addEventListener !== "function") return undefined;
    return installProviderRailWheelIsolation(wrap, () => cardRef.current);
  }, []);

  useEffect(() => () => cancel(), []);
  useEffect(() => {
    if (!open || focusKey === null) return;
    const card = cardRef.current;
    if (!card) return;
    const target = Array.from(card.getElementsByTagName("button")).find(
      (b) => b.getAttribute("data-provider-id") === focusKey,
    ) as HTMLElement | undefined;
    target?.focus({ preventScroll: true });
    setFocusKey(null);
  }, [open, focusKey]);

  const show = () => {
    cancel();
    setOpen(true);
  };
  const hide = () => {
    cancel();
    timer.current = setTimeout(() => setOpen(false), RAIL_COLLAPSE_MS);
  };
  const focusRail = (event: React.FocusEvent<HTMLElement>) => {
    const target = event.target as Element | null;
    const nav = navRef.current;
    if (!target || !nav || !inside(nav, target)) return;
    if (suppressFocusOpen.current) {
      suppressFocusOpen.current = false;
      return;
    }
    show();
    const id = target.getAttribute("data-provider-id");
    if (id) setFocusKey(id);
  };
  const pick = (id: string | null) => {
    const hadFocus = typeof document !== "undefined" && inside(wrapRef.current, document.activeElement);
    cancel();
    setOpen(false);
    props.onSelect(id);
    if (!hadFocus) return;
    const focusId = id ?? "all";
    suppressFocusOpen.current = true;
    setTimeout(() => {
      const target = Array.from(navRef.current?.getElementsByTagName("button") ?? []).find(
        (b) => b.getAttribute("data-provider-id") === focusId,
      ) as HTMLElement | undefined;
      target?.focus({ preventScroll: true });
      setTimeout(() => {
        suppressFocusOpen.current = false;
      }, 0);
    }, 0);
  };
  const row = (id: string | null, label: string, status?: ProviderListStatus, full = false) => (
    <button
      key={id ?? "all"}
      type="button"
      className={`prov-rail-item${props.selected === id ? " active" : ""}`}
      data-provider-id={id ?? "all"}
      aria-pressed={props.selected === id}
      title={label}
      aria-label={full ? undefined : label}
      tabIndex={!full && open ? -1 : undefined}
      onClick={() => pick(id)}
    >
      <span className="prov-icon" aria-hidden="true">
        {id === null ? <AllProvidersGridIcon size={14} /> : <ProviderIcon provider={id} size={18} />}
      </span>
      {full && <span className="prov-rail-name">{label}</span>}
      {status && <StatusDot status={status} />}
    </button>
  );
  return (
    <div
      ref={wrapRef}
      className={`prov-rail-wrap${open ? " open" : ""}`}
      data-testid="provider-rail"
      onMouseEnter={show}
      onMouseLeave={hide}
      onFocusCapture={focusRail}
      onBlur={(e) => {
        if (!inside(e.currentTarget, e.relatedTarget as Node | null)) hide();
      }}
    >
      <nav ref={navRef} className="prov-rail" aria-label={t("Providers")} aria-hidden={open ? true : undefined}>
        {row(null, t("All providers"))}
        {props.entries.map((e) => row(e.id, t(e.name), e.status))}
      </nav>
      {open && (
        <div className="prov-rail-card" data-testid="provider-rail-card" ref={cardRef}>
          {row(null, t("All providers"), undefined, true)}
          {groupProviders(props.entries).map((g) => (
            <div key={g.group} className="prov-rail-group">
              <div className="prov-rail-group-title dim">{t(PROVIDER_GROUP_TITLE[g.group])}</div>
              {g.entries.map((e) => row(e.id, t(e.name), e.status, true))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function ProvidersSection(props: {
  settings: Settings;
  info: AppInfo;
  codex: CodexSetupState | null;
  /** Reloads the provider state Windows can inspect today (the Codex setup state). */
  onRefresh?: (() => void | Promise<void>) | undefined;
}): React.JSX.Element {
  const t = useT();
  const { settings } = props;
  const [choosing, setChoosing] = useState(false);
  const [checking, setChecking] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const hiddenRef = useRef(settings.hiddenProviders);
  useEffect(() => {
    hiddenRef.current = settings.hiddenProviders;
  }, [settings.hiddenProviders]);
  const all = providerEntries(props.info, props.codex);
  const visible = visibleProviders(all, settings.hiddenProviders);
  const codexVisible = visible.some((entry) => entry.id === "codex");
  const codexAccountsAvailable = props.info.mode === "codex";
  const codexAccountsEnabled = codexVisible && codexAccountsAvailable;
  const codexAccounts = useCodexAccounts(codexAccountsEnabled);
  const claudeVisible = visible.some((entry) => entry.id === "claude");
  const claudeAccountsAvailable = props.info.providerOptions?.some((option) => option.id === "claude") === true;
  const claudeAccountsEnabled = claudeVisible && claudeAccountsAvailable;
  const claudeAccounts = useProviderAccounts(claudeAccountsEnabled, "claude");
  const current = visible.find((e) => e.id === selected) ?? null;
  const select = (id: string | null) => {
    setSelected(id);
    let node: Element | null = rootRef.current;
    while (node && !(node.getAttribute("class") ?? "").split(" ").includes("settings-pane")) {
      node = node.parentNode as Element | null;
      if (node && typeof node.getAttribute !== "function") node = null;
    }
    if (node) node.scrollTop = 0;
  };
  const refresh = async () => {
    if (checking) return;
    setChecking(true);
    try {
      await Promise.all([
        props.onRefresh?.(),
        codexAccountsEnabled ? codexAccounts.reload(true) : Promise.resolve(),
        claudeAccountsEnabled ? claudeAccounts.reload(true) : Promise.resolve(),
      ]);
    } finally {
      setChecking(false);
    }
  };
  const usageOn = settings.showsProviderUsage !== false;
  return (
    <div className="providers-section" data-testid="providers-section" ref={rootRef}>
      <ChromeSection
        title={t("Active providers")}
        trailing={
          <ChromeButton
            data-testid="provider-refresh"
            disabled={checking}
            onClick={() => void refresh()}
          >
            {checking ? t("Checking providers…") : t("Check providers again")}
          </ChromeButton>
        }
      >
      <ChromeCard className="prov-card">
        <ChromeRow
          title={t("Choose your providers")}
          detail={t("Show only the providers you use in Settings and the model picker.")}
          control={
            <ChromeButton aria-expanded={choosing} onClick={() => setChoosing(!choosing)}>
              {t(choosing ? "Done" : "Choose providers")}
            </ChromeButton>
          }
        />
        {choosing && (
          <div className="prov-choose" data-testid="provider-choose-grid">
            <p className="dim">{t("Click a provider to show or hide it. Your settings are kept.")}</p>
            {groupProviders(all).map((g) => (
              <div key={g.group} className="prov-choose-group">
                <div className="prov-rail-group-title dim">{t(PROVIDER_GROUP_TITLE[g.group])}</div>
                <div className="prov-choose-tiles">
                  {g.entries.map((e) => {
                    const on = !normalizeHiddenProviderIds(settings.hiddenProviders).includes(e.id);
                    return (
                      <label
                        key={e.id}
                        data-provider-id={e.id}
                        className={`prov-choose-tile${on ? " active" : ""}`}
                      >
                        <ChromeSwitch
                          data-provider-id={e.id}
                          aria-label={t(e.name)}
                          checked={on}
                          onChange={() => {
                            const hiddenProviders = toggleHiddenProvider(hiddenRef.current, e.id);
                            hiddenRef.current = hiddenProviders;
                            tryCall("settings:set", { hiddenProviders });
                          }}
                        />
                        <span>{t(e.name)} · {t(on ? "Active" : "Hidden")}</span>
                      </label>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
        <ChromeRowDivider />
        <SwitchRow
          label={t("Show remaining usage")}
          detail={t("Plan limits and balances in the provider cards below. The usage ring in a chat still shows them.")}
          on={usageOn}
          onToggle={() => tryCall("settings:set", { showsProviderUsage: !usageOn })}
        />
        <ChromeRowDivider />
        <SwitchRow
          label={t("Check for updates")}
          detail={t("Check installed CLIs for updates. Off by default; this build saves the choice but does not check on Windows yet.")}
          on={settings.checksCLIUpdates === true}
          onToggle={() => tryCall("settings:set", { checksCLIUpdates: settings.checksCLIUpdates !== true })}
        />
        <ChromeRowDivider />
        <SwitchRow
          label={t("Show executable paths")}
          detail={t("Show each CLI's executable path in its card. Change the Codex program under Codex CLI below.")}
          on={settings.showsProviderBinaryPaths === true}
          onToggle={() =>
            tryCall("settings:set", { showsProviderBinaryPaths: settings.showsProviderBinaryPaths !== true })
          }
        />
      </ChromeCard>
      {visible.length === 0 ? (
        <p className="dim">{t("No matching providers")}</p>
      ) : (
        <div className="prov-columns">
          <ProviderRail entries={visible} selected={current?.id ?? null} onSelect={select} />
          <div className="prov-detail">
            {(current ? [current] : visible).map((e) => (
              <ProviderCard
                key={e.id}
                entry={e}
                settings={settings}
                codexSnapshot={codexAccounts.snapshot}
                codexAccountsAvailable={codexAccountsAvailable}
                invokeAccount={codexAccounts.invokeAccount}
                reloadCodex={() => void codexAccounts.reload(true)}
                claudeSnapshot={claudeAccounts.snapshot}
                claudeAccountsAvailable={claudeAccountsAvailable}
                invokeClaudeAccount={claudeAccounts.invokeAccount}
                reloadClaude={() => void claudeAccounts.reload(true)}
              />
            ))}
          </div>
        </div>
      )}
      </ChromeSection>
    </div>
  );
}
