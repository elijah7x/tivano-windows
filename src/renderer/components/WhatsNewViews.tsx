// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-21.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Settings › Version. Ported from Tivano for macOS v3.5.1
// (3a5aed4f306ca57c5dbfa5cc364acc53d78a9e7b):
//   Tivano/App/Views/Settings/VersionSettingsPage.swift
//   Tivano/App/Views/Settings/AboutUpdateViews.swift
//   Tivano/App/Views/Settings/WhatsNewViews.swift
//   Tivano/App/UpdateChannel+Display.swift
// Windows cannot sign or fetch app updates yet (W-07/W-08), so the update
// preferences tray keeps the v3.5.1 shape but truthfully disables its controls.

import { useState } from "react";
import type {
  AppLanguageId,
  AppUpdateInfo,
  Settings,
  WhatsNewDigest,
  WhatsNewInfo,
} from "../../shared/types";
import { resolveAppLanguage } from "../../shared/types";
import {
  RELEASE_NOTE_CATEGORIES,
  hasWhatsNewContent,
  isWhatsNewUnread,
  whatsNewSummaryLine,
  type ReleaseNoteCategory,
} from "../../shared/whatsNew";
import { useT } from "../locale";
import { tryCall } from "../client";
import { FamilyTotemIcon, TivanoAppIcon, UpdateCategoryIcon } from "./BrandIcons";
import {
  ChromeButton,
  ChromeCard,
  ChromeRow,
  ChromeRowDivider,
  ChromeSection,
  ChromeSelect,
  ChromeSwitch,
} from "./ChromeControls";

export const RELEASES_PAGE_URL = "https://github.com/elijah7x/tivano-windows/releases";

const CATEGORY_META: Record<
  ReleaseNoteCategory,
  { titleKey: string; color: string }
> = {
  newFeatures: { titleKey: "New features", color: "rgb(23, 112, 217)" },
  bugFixes: { titleKey: "Bug fixes", color: "rgb(230, 77, 61)" },
  refinements: { titleKey: "Refinements", color: "rgb(110, 59, 184)" },
};

export function selectWhatsNewDigest(
  info: WhatsNewInfo | undefined,
  language: AppLanguageId,
): WhatsNewDigest | undefined {
  if (!info) return undefined;
  return resolveAppLanguage(language) === "zh-Hans" ? info["zh-Hans"] : info.en;
}

export function WhatsNewBanner(props: {
  digest: WhatsNewDigest;
  onView: () => void;
  onDismiss: () => void;
}): React.JSX.Element {
  const t = useT();
  const summary = whatsNewSummaryLine(props.digest, t);

  return (
    <div className="whatsnew-banner" role="region" aria-label={t("Updated to %@", props.digest.displayVersion)}>
      <div className="whatsnew-banner-icon" aria-hidden="true">
        <svg viewBox="0 0 20 20" width="16" height="16" fill="currentColor">
          <path d="M10 1.5l1.9 5.1 5.1 1.9-5.1 1.9L10 15.5l-1.9-5.1L3 8.5l5.1-1.9L10 1.5zm5.2 11.2l.8 2.1 2.1.8-2.1.8-.8 2.1-.8-2.1-2.1-.8 2.1-.8.8-2.1zM4.2 12.5l.6 1.5 1.5.6-1.5.6-.6 1.5-.6-1.5-1.5-.6 1.5-.6.6-1.5z" />
        </svg>
      </div>
      <div className="whatsnew-banner-text">
        <div className="whatsnew-banner-title">
          {t("Updated to %@", props.digest.displayVersion)}
        </div>
        {summary && <div className="whatsnew-banner-summary">{summary}</div>}
      </div>
      <div className="whatsnew-banner-actions">
        <button type="button" className="choice active" onClick={props.onView}>
          {t("View")}
        </button>
        <button
          type="button"
          className="icon-btn whatsnew-dismiss"
          aria-label={t("Dismiss")}
          title={t("Dismiss")}
          onClick={props.onDismiss}
        >
          ×
        </button>
      </div>
    </div>
  );
}

export function WhatsNewRow(props: {
  digest: WhatsNewDigest;
  expanded: boolean;
  onToggle: () => void;
  onOpenReleases: () => void;
}): React.JSX.Element {
  const t = useT();
  const [selectedCategory, setSelectedCategory] = useState<ReleaseNoteCategory | null>(null);
  const summary = whatsNewSummaryLine(props.digest, t);
  const sections = RELEASE_NOTE_CATEGORIES
    .map((category) => ({ category, bullets: props.digest.categories[category] }))
    .filter((section) => section.bullets.length > 0);
  const visibleSections = selectedCategory === null
    ? sections
    : sections.filter((section) => section.category === selectedCategory);
  const activeCategory = selectedCategory !== null && sections.some((section) => section.category === selectedCategory)
    ? selectedCategory
    : null;

  return (
    <div className="whatsnew-row-wrap">
      <button
        type="button"
        className="whatsnew-row-btn"
        aria-expanded={props.expanded}
        aria-label={`${t("What's new in %@", props.digest.displayVersion)} (${t(props.expanded ? "Expanded" : "Collapsed")})`}
        onClick={props.onToggle}
      >
        <div className="whatsnew-row-copy">
          <div className="whatsnew-row-title">
            {t("What's new in %@", props.digest.displayVersion)}
          </div>
          {summary && <div className="whatsnew-row-detail">{summary}</div>}
        </div>
        <span className={`whatsnew-chevron${props.expanded ? " open" : ""}`} aria-hidden="true">▸</span>
      </button>

      {props.expanded && (
        <div className="whatsnew-body">
          {sections.length >= 2 && (
            <div className="release-filter-bar" role="tablist" aria-label={t("Release notes filter")}>
              <button
                type="button"
                role="tab"
                aria-selected={activeCategory === null}
                className={`release-filter-tab${activeCategory === null ? " selected" : ""}`}
                onClick={() => setSelectedCategory(null)}
              >
                <span>{t("All")}</span>
              </button>
              {sections.map((section) => {
                const selected = activeCategory === section.category;
                return (
                  <button
                    key={section.category}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className={`release-filter-tab${selected ? " selected" : ""}`}
                    onClick={() => setSelectedCategory(section.category)}
                  >
                    <span>{t(CATEGORY_META[section.category].titleKey)}</span>
                    <span className="release-filter-count">{section.bullets.length}</span>
                  </button>
                );
              })}
            </div>
          )}
          {visibleSections.map((section) => {
            const meta = CATEGORY_META[section.category];
            const showsHeading = activeCategory === null;
            return (
              <div key={section.category} className="whatsnew-cat">
                {showsHeading && (
                  <div className="whatsnew-cat-head">
                    <UpdateCategoryIcon category={section.category} size={16} />
                    <span>{t(meta.titleKey)}</span>
                  </div>
                )}
                <ul className="whatsnew-bullets" data-category={section.category}>
                  {section.bullets.map((bullet, idx) => (
                    <li key={idx} data-filtered-heading={showsHeading ? "0" : "1"}>{bullet}</li>
                  ))}
                </ul>
              </div>
            );
          })}
          <div className="whatsnew-footer">
            {props.digest.versionCount > 1 && props.digest.oldestIncludedVersion && (
              <>
                <span className="whatsnew-footer-note">
                  {t("Includes %d versions since %@", String(props.digest.versionCount), props.digest.oldestIncludedVersion)}
                </span>
                <span className="whatsnew-footer-sep" aria-hidden="true">·</span>
              </>
            )}
            <button type="button" className="whatsnew-releases-link" title={t("View all releases on GitHub")} onClick={props.onOpenReleases}>
              {t("All release notes")} ↗
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export const WINDOWS_UPDATE_UNAVAILABLE_KEY =
  "Windows builds are not signed and no update feed is available yet, so update checks are unavailable.";

const DEFAULT_WINDOWS_UPDATE_INFO: AppUpdateInfo = {
  state: "unavailable",
  reason: "missing-signing-and-feed",
  lastCheckedAt: null,
  channel: "stable",
  automatic: false,
};

function updateChannelSummaryKey(channel: AppUpdateInfo["channel"]): string {
  switch (channel) {
    case "preview":
      return "Early builds of upcoming releases, plus newer Stable releases when available.";
    case "beta":
      return "Fastest, least stable builds with experimental features that may not reach the next Stable release. Also receives newer Preview and Stable releases.";
    default:
      return "Official releases only. Recommended for everyday use.";
  }
}

function UpdateStatusIcon(props: {
  state: AppUpdateInfo["state"];
}): React.JSX.Element {
  if (props.state === "up-to-date") {
    return (
      <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false">
        <circle cx="8" cy="8" r="6.4" fill="currentColor" opacity="0.18" />
        <path d="M5.1 8.2l1.9 1.9 3.9-4.1" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (props.state === "failed") {
    return (
      <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false">
        <path d="M8 2.2l6 10.6H2L8 2.2z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
        <path d="M8 6v3.2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        <circle cx="8" cy="11" r="0.9" fill="currentColor" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="6.2" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="M8 4.7V8l2.2 1.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/** v3.4.0 AboutUpdateChromeAccessory: the installed-version pill beside the
 *  last-check standing pill in the Settings page chrome. On Windows the
 *  standing pill is informational only while no signed update feed exists. */
export function VersionUpdateAccessory(props: {
  appVersion: string;
  update?: AppUpdateInfo | undefined;
}): React.JSX.Element {
  const t = useT();
  const update = props.update ?? DEFAULT_WINDOWS_UPDATE_INFO;
  const standingKey =
    update.state === "failed"
      ? "Check failed"
      : update.state === "up-to-date"
        ? "No update found"
        : "Not checked yet";
  const help =
    update.state === "unavailable"
      ? t(WINDOWS_UPDATE_UNAVAILABLE_KEY)
      : update.lastCheckedAt === null
        ? t("No update check has completed yet.")
        : t(standingKey);

  return (
    <div className="version-chrome-accessory">
      <span
        className="chrome-capsule version-chrome-capsule"
        aria-label={t("Tivano %@", props.appVersion)}
      >
        <span className="version-pill-content">
          <span className="version-app-mini-icon" aria-hidden="true">
            <TivanoAppIcon size={18} />
          </span>
          <span className="version-pill-strong mono">v{props.appVersion}</span>
        </span>
      </span>
      <span
        className={`chrome-capsule version-chrome-capsule version-status-${update.state}`}
        title={help}
        aria-label={`${t("Tivano %@", props.appVersion)}, ${t(standingKey)}`}
      >
        <span className="version-pill-content">
          <UpdateStatusIcon state={update.state} />
          <span className="version-pill-strong">{t(standingKey)}</span>
        </span>
      </span>
    </div>
  );
}

export function VersionSection(props: {
  appVersion: string;
  baselineTag?: string | undefined;
  baselineCommit?: string | undefined;
  update?: AppUpdateInfo | undefined;
  settings: Settings;
  whatsNew?: WhatsNewInfo | undefined;
  initialExpanded?: boolean;
  onMarkSeen?: (version: string) => void;
  onOpenReleases?: () => void;
}): React.JSX.Element {
  const t = useT();
  const [expanded, setExpanded] = useState(props.initialExpanded ?? false);
  const digest = selectWhatsNewDigest(props.whatsNew, props.settings.language);
  const hasContent = hasWhatsNewContent(digest);
  const unread = isWhatsNewUnread(digest, props.settings);
  const update = props.update ?? DEFAULT_WINDOWS_UPDATE_INFO;
  const updatesUnavailable = update.state === "unavailable";
  const unavailableDetail = updatesUnavailable ? t(WINDOWS_UPDATE_UNAVAILABLE_KEY) : "";
  const lastCheckDetail =
    update.lastCheckedAt === null
      ? t("Not checked yet.")
      : t("Checked %@.", new Date(update.lastCheckedAt).toLocaleString());

  const markSeen = (version: string) => {
    if (props.onMarkSeen) props.onMarkSeen(version);
    else tryCall("settings:set", { whatsNewSeenVersion: version });
  };

  const openReleases = () => {
    if (props.onOpenReleases) props.onOpenReleases();
    else tryCall("links:open-external", { url: RELEASES_PAGE_URL });
  };

  return (
    <div className="version-section">
      {unread && digest && (
        <WhatsNewBanner
          digest={digest}
          onView={() => {
            markSeen(digest.displayVersion);
            setExpanded(true);
          }}
          onDismiss={() => {
            markSeen(digest.displayVersion);
          }}
        />
      )}
      <ChromeSection title={t("Version information")}>
        <ChromeCard className="version-card">
          <div className="version-app-head">
            <div className="version-app-icon" aria-hidden="true">
              <FamilyTotemIcon app="tivano" size={58} className="totem-mono" />
              <FamilyTotemIcon app="tivano" colored size={58} className="totem-color" />
            </div>
            <div className="version-app-copy">
              <div className="version-card-name">Tivano</div>
              <div className="version-card-ver">
                {t("Version %@", props.appVersion)}
              </div>
            </div>
          </div>
          {hasContent && digest && (
            <>
              <ChromeRowDivider />
              <WhatsNewRow
                digest={digest}
                expanded={expanded}
                onToggle={() => setExpanded((v) => !v)}
                onOpenReleases={openReleases}
              />
            </>
          )}
          <ChromeRowDivider />
          <ChromeRow
            title={t("Software update")}
            detail={
              <>
                {updatesUnavailable && (
                  <>
                    {unavailableDetail}
                    <br />
                  </>
                )}
                {lastCheckDetail}
              </>
            }
            control={
              <ChromeButton
                size="compact"
                disabled={updatesUnavailable}
                title={updatesUnavailable ? unavailableDetail : undefined}
                aria-label={t("Check now")}
              >
                {t("Check now")}
              </ChromeButton>
            }
          />
          <ChromeRowDivider />
          <ChromeRow
            title={t("Update channel")}
            detail={
              <>
                {t(updateChannelSummaryKey(update.channel))}
                {updatesUnavailable && (
                  <>
                    <br />
                    {unavailableDetail}
                  </>
                )}
              </>
            }
            control={
              <ChromeSelect
                value={update.channel}
                disabled={updatesUnavailable}
                aria-label={t("Update channel")}
              >
                <option value="stable">{t("Stable")}</option>
                <option value="preview">{t("Preview")}</option>
                <option value="beta">{t("Beta")}</option>
              </ChromeSelect>
            }
          />
          <ChromeRowDivider />
          <ChromeRow
            title={t("Automatically update")}
            detail={
              <>
                {t("Downloads new versions in the background and installs them while you're away.")}
                {updatesUnavailable && (
                  <>
                    <br />
                    {unavailableDetail}
                  </>
                )}
              </>
            }
            control={
              <ChromeSwitch
                aria-label={t("Automatically update")}
                checked={update.automatic}
                disabled={updatesUnavailable}
                onChange={() => {}}
              />
            }
          />
          <ChromeRowDivider />
          <ChromeRow
            className="version-attribution-row"
            title={t("Original work:")}
            detail={
              <>
                <span>
                  Droppy Code by Jordy Spruit (Droppy),{" "}
                  <span className="mono">https://getdroppycode.app</span>
                </span>
                <br />
                {t("Licensed under AGPL-3.0 with the section-7 attribution terms; see LICENSE and THIRD_PARTY_NOTICES.md.")}
              </>
            }
          />
          {props.baselineTag && (
            <>
              <ChromeRowDivider />
              <ChromeRow
                className="version-baseline-row"
                title={t("Baseline")}
                detail={
                  <span className="mono">
                    macOS {props.baselineTag}
                    {props.baselineCommit ? ` (${props.baselineCommit.slice(0, 12)})` : ""}
                  </span>
                }
              />
            </>
          )}
        </ChromeCard>
      </ChromeSection>
    </div>
  );
}
