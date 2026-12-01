// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-01.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-19 / P2-39: Settings > Providers — the compact management card (in-card
// provider choosing, default-off update/path switches), the provider list
// that shrinks to an icon rail and floats out on hover, and one card per
// provider whose accounts fold into a single row.

import { useEffect, useRef, useState } from "react";
import type { AppInfo, CodexSetupState, Settings } from "../../shared/types";
import {
  PROVIDER_GROUP_TITLE,
  PROVIDER_STATUS_TITLE,
  groupProviders,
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

const RAIL_COLLAPSE_MS = 120;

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

function Switch(props: { label: string; detail: string; on: boolean; onToggle: () => void }) {
  const t = useT();
  return (
    <div className="prov-row">
      <div className="prov-row-text">
        <strong>{props.label}</strong>
        <span className="dim">{props.detail}</span>
      </div>
      <button
        role="switch"
        aria-checked={props.on}
        aria-label={props.label}
        className={`choice${props.on ? " active" : ""}`}
        onClick={props.onToggle}
      >
        {t(props.on ? "On" : "Off")}
      </button>
    </div>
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

function ProviderCard(props: {
  entry: ProviderEntry;
  settings: Settings;
}): React.JSX.Element {
  const t = useT();
  const { entry, settings } = props;
  const version = settings.checksCLIUpdates === true
    ? entry.version ? t("Version %@", entry.version) : t("Version unknown")
    : t("Automatic update checks are off.");
  const statusDetail = entry.reason ? translateError(t, entry.reason) : entry.status === "notInstalled" ? null : version;
  return (
    <div className="prov-card" data-provider-card={entry.id}>
      <div className="prov-card-head">
        <span className="prov-icon" aria-hidden="true">{entry.name.slice(0, 1).toUpperCase()}</span>
        <div className="prov-row-text">
          <strong>{t(entry.name)}</strong>
          <span className="dim">{t(entry.route)}</span>
        </div>
      </div>
      <div className="prov-row">
        <div className="prov-row-text">
          <strong>{t("Status")}</strong>
          {statusDetail && <span className="dim">{statusDetail}</span>}
        </div>
        <span className="prov-status">
          <StatusDot status={entry.status} />
          {t(PROVIDER_STATUS_TITLE[entry.status])}
        </span>
      </div>
      {settings.showsProviderBinaryPaths === true && (
        <div className="prov-row" data-testid="provider-executable">
          <div className="prov-row-text">
            <strong>{t("Executable path")}</strong>
            <span className="dim mono">{entry.executable ?? t("Not set")}</span>
          </div>
        </div>
      )}
      <ProviderAccountsRow accounts={entry.accounts} />
    </div>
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
  const restoreFocusKey = useRef<string | null>(null);
  const cancel = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => cancel, []);
  useEffect(() => {
    if (!open || focusKey === null) return;
    const card = cardRef.current;
    if (!card) return;
    const target = Array.from(card.getElementsByTagName("button")).find(
      (b) => b.getAttribute("data-provider-id") === focusKey,
    );
    const focus = (target as { focus?: (options?: { preventScroll?: boolean }) => void } | undefined)?.focus;
    if (target && typeof focus === "function") focus.call(target, { preventScroll: true });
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
    const id = target && typeof target.getAttribute === "function" ? target.getAttribute("data-provider-id") : null;
    if (restoreFocusKey.current !== null) {
      const restoring = id === restoreFocusKey.current;
      restoreFocusKey.current = null;
      if (restoring) return;
    }
    show();
    if (id) setFocusKey(id);
  };
  const isolateWheel = (event: React.WheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const card = cardRef.current;
    if (!card) return;
    const maxTop = card.scrollHeight - card.clientHeight;
    if (maxTop <= 0) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? Math.max(1, card.clientHeight) : 1;
    card.scrollTop = Math.min(maxTop, Math.max(0, card.scrollTop + event.deltaY * unit));
  };
  const pick = (id: string | null) => {
    let hadFocus = false;
    if (typeof document !== "undefined") {
      for (let node: Node | null = document.activeElement; node; node = node.parentNode) {
        if (node === wrapRef.current) {
          hadFocus = true;
          break;
        }
      }
    }
    cancel();
    setOpen(false);
    props.onSelect(id);
    if (hadFocus) {
      const focusId = id ?? "all";
      restoreFocusKey.current = focusId;
      setTimeout(() => {
        const target = Array.from(wrapRef.current?.getElementsByTagName("button") ?? []).find(
          (b) => b.getAttribute("data-provider-id") === focusId,
        ) as HTMLElement | undefined;
        target?.focus({ preventScroll: true });
        setTimeout(() => {
          if (restoreFocusKey.current === focusId) restoreFocusKey.current = null;
        }, 0);
      }, 0);
    }
  };
  const row = (id: string | null, label: string, icon: string, status?: ProviderListStatus, full = false) => (
    <button
      key={id ?? "all"}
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
      onWheel={isolateWheel}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) hide();
      }}
    >
      <nav className="prov-rail" aria-label={t("Providers")} aria-hidden={open ? true : undefined} onFocus={focusRail}>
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
  tokenActivity: Record<string, number>;
  now?: Date | undefined;
}): React.JSX.Element {
  const t = useT();
  const { settings } = props;
  const [choosing, setChoosing] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const rootRef = useRef<HTMLElement>(null);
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
  return (
    <section className="providers-section" data-testid="providers-section" ref={rootRef}>
      <h3>{t("Active providers")}</h3>
      <div className="prov-card">
        <div className="prov-row">
          <div className="prov-row-text">
            <strong>{t("Choose your providers")}</strong>
            <span className="dim">{t("Show only the providers you use on this page.")}</span>
          </div>
          <button className="choice" aria-expanded={choosing} onClick={() => setChoosing(!choosing)}>
            {t(choosing ? "Done" : "Choose providers")}
          </button>
        </div>
        {choosing && (
          <div className="prov-choose" data-testid="provider-choose-grid">
            <p className="dim">{t("Click a provider to show or hide it. Your settings are kept.")}</p>
            {groupProviders(all).map((g) => (
              <div key={g.group} className="prov-choose-group">
                <div className="prov-rail-group-title dim">{t(PROVIDER_GROUP_TITLE[g.group])}</div>
                <div className="prov-choose-tiles">
                  {g.entries.map((e) => {
                    const on = !(settings.hiddenProviders ?? []).includes(e.id);
                    return (
                      <button
                        key={e.id}
                        role="switch"
                        aria-checked={on}
                        data-provider-id={e.id}
                        className={`choice${on ? " active" : ""}`}
                        onClick={() => {
                          const hiddenProviders = toggleHiddenProvider(hiddenRef.current, e.id);
                          hiddenRef.current = hiddenProviders;
                          tryCall("settings:set", { hiddenProviders });
                        }}
                      >
                        {t(e.name)} · {t(on ? "Active" : "Hidden")}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
        <Switch
          label={t("Check for updates")}
          detail={t("Check installed CLIs for updates. Off by default; this build saves the choice but does not check on Windows yet.")}
          on={settings.checksCLIUpdates === true}
          onToggle={() => tryCall("settings:set", { checksCLIUpdates: settings.checksCLIUpdates !== true })}
        />
        <Switch
          label={t("Show executable paths")}
          detail={t("Show each CLI's executable path in its card. Change the Codex program under Codex CLI below.")}
          on={settings.showsProviderBinaryPaths === true}
          onToggle={() =>
            tryCall("settings:set", { showsProviderBinaryPaths: settings.showsProviderBinaryPaths !== true })
          }
        />
      </div>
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
    </section>
  );
}
