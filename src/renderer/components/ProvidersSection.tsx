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
// SettingsIconRail.swift; provider brand assets remain represented by letters
// because the upstream trademarks and icons are not licensed for this port.

import { useEffect, useRef, useState } from "react";
import type { AppInfo, CodexSetupState, Settings } from "../../shared/types";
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
import { tryCall } from "../client";
import { translateError } from "../i18n";
import { useT } from "../locale";
import {
  ChromeButton,
  ChromeCard,
  ChromeRow,
  ChromeRowDivider,
  ChromeSection,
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
              {a.detail && <span className="dim mono">{a.detail}</span>}
              {a.active && <span className="prov-tag">{t("In use")}</span>}
            </li>
          ))}
        </ul>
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

/** The Settings card half of PlanLimitsView/CreditsView. Windows does not yet
 * have the registry readers that fill these models, so the card keeps the
 * frozen structure and states the absent result instead of inventing data. */
function ProviderUsageSection(props: { entry: ProviderEntry }): React.JSX.Element | null {
  const t = useT();
  const { entry } = props;
  if (!entry.windowsSupported || entry.status === "notInstalled" || entry.signedOut) return null;
  const showsLimits = LIMIT_PROVIDERS.has(entry.id);
  const showsCredits = CREDIT_PROVIDERS.has(entry.id);
  if (!showsLimits && !showsCredits) return null;
  return (
    <div className="prov-usage" data-testid="provider-usage">
      {showsLimits && (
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
        ? entry.authMessage
        : t("configured — unverified");
  if (entry.runtimeState === "unconfigured") return t("Not configured");
  if (entry.runtimeState === "fixture") return t("Signed in");
  if (entry.version) return t("Installed · %@", entry.version);
  return t("Installed");
}

function ProviderCard(props: {
  entry: ProviderEntry;
  settings: Settings;
}): React.JSX.Element {
  const t = useT();
  const { entry, settings } = props;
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
        <span className="prov-icon" aria-hidden="true">{entry.name.slice(0, 1).toUpperCase()}</span>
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
      {settings.showsProviderUsage !== false && <ProviderUsageSection entry={entry} />}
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
      {entry.accounts.length > 0 && (
        <>
          <ChromeRowDivider />
          <ProviderAccountsRow accounts={entry.accounts} />
        </>
      )}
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
  const row = (id: string | null, label: string, icon: string, status?: ProviderListStatus, full = false) => (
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
      <span className="prov-icon" aria-hidden="true">{icon}</span>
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
        {row(null, t("All providers"), "∗")}
        {props.entries.map((e) => row(e.id, t(e.name), e.name.slice(0, 1).toUpperCase(), e.status))}
      </nav>
      {open && (
        <div className="prov-rail-card" data-testid="provider-rail-card" ref={cardRef}>
          {row(null, t("All providers"), "∗", undefined, true)}
          {groupProviders(props.entries).map((g) => (
            <div key={g.group} className="prov-rail-group">
              <div className="prov-rail-group-title dim">{t(PROVIDER_GROUP_TITLE[g.group])}</div>
              {g.entries.map((e) => row(e.id, t(e.name), e.name.slice(0, 1).toUpperCase(), e.status, true))}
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
      await props.onRefresh?.();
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
              <ProviderCard key={e.id} entry={e} settings={settings} />
            ))}
          </div>
        </div>
      )}
      </ChromeSection>
    </div>
  );
}
