// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-21.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-31: Settings › Version carries the required upstream attribution but no
// Credits block (P1-11 is deferred by product-owner decision), and its update
// controls honestly report the missing Windows signing/update feed.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { defaultSettings } from "../src/main/store";
import { SettingsModal } from "../src/renderer/components/SettingsModal";
import { WINDOWS_UPDATE_UNAVAILABLE_KEY } from "../src/renderer/components/WhatsNewViews";
import { TRANSLATED_LANGUAGES, translate } from "../src/renderer/i18n";
import { LanguageContext } from "../src/renderer/locale";
import type { AppInfo, LanguageId } from "../src/shared/types";

const prevWindow = (globalThis as { window?: unknown }).window;

afterEach(() => {
  if (prevWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = prevWindow;
  }
});

function renderInLang(lang: LanguageId, el: React.ReactElement): string {
  return renderToStaticMarkup(
    createElement(LanguageContext.Provider, { value: lang }, el),
  );
}

function fixtureInfo(): AppInfo {
  return {
    appVersion: "0.1.0",
    baselineTag: "v3.4.0",
    baselineCommit: "13d5b6355dba04b3bdf15579fd2918e0666885bb",
    providerId: "mock",
    providerLabel: "Mock Provider (synthetic — no real model, tools or commands)",
    mock: true,
    mode: "mock",
    realCli: { status: "not-configured" },
    home: "C:\\synthetic\\home",
    worktreesDir: "C:\\synthetic\\data\\worktrees",
    dataRoot: "C:\\synthetic\\tivano-data",
    update: {
      state: "unavailable",
      reason: "missing-signing-and-feed",
      lastCheckedAt: null,
      channel: "stable",
      automatic: false,
    },
  };
}

function renderSettings(lang: LanguageId): string {
  (globalThis as { window?: unknown }).window = {
    tivano: {
      platform: "win32",
      invoke: async () => ({}),
      onEvent: () => () => {},
    },
  };
  return renderInLang(
    lang,
    createElement(SettingsModal, {
      settings: defaultSettings(),
      info: fixtureInfo(),
      threads: [],
      projects: [],
      tokenActivity: {},
      initialPage: "about",
      onClose: () => {},
    }),
  );
}

describe("P0-31 Settings › Version attribution and update state", () => {
  it("removes the Credits block while keeping the required attribution visible", () => {
    const html = renderSettings("en");
    expect(html).toContain("Original work:");
    expect(html).toContain("Droppy Code by Jordy Spruit (Droppy)");
    expect(html).toContain("https://getdroppycode.app");
    expect(html).toContain(
      "Licensed under AGPL-3.0 with the section-7 attribution terms; see LICENSE and THIRD_PARTY_NOTICES.md.",
    );
    expect(html).not.toContain("credits-section");
    expect(html).not.toContain("Credits");
    expect(html).not.toContain("Synara");
    expect(html).not.toContain("T3 Code");
    expect(html).not.toContain("xterm.js");
  });

  it("renders the v3.4.0 chrome capsules and disabled unavailable update rows", () => {
    const html = renderSettings("en");
    expect(html).toContain("settings-chrome-accessory");
    expect(html).toContain("version-chrome-accessory");
    expect(html).toContain("v0.1.0");
    expect(html).toContain("Not checked yet");
    expect(html).toContain("Version information");
    expect(html).toContain("Software update");
    expect(html).toContain("Update channel");
    expect(html).toContain("Automatically update");
    expect(html).toContain("Windows builds are not signed and no update feed is available yet");
    expect(html).toContain("Not checked yet.");
    expect(html).toContain("Official releases only. Recommended for everyday use.");
    expect(html).toContain("macOS v3.4.0 (13d5b6355dba)");
    expect(html).toContain("Check now");
    expect(html.match(/disabled/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
  });

  it("localizes the Version update rows in zh-Hans without losing attribution", () => {
    const html = renderSettings("zh-Hans");
    expect(html).toContain("版本信息");
    expect(html).toContain("软件更新");
    expect(html).toContain("更新通道");
    expect(html).toContain("自动更新");
    expect(html).toContain("尚未检查。");
    expect(html).toContain("Windows 构建尚未签名，也还没有更新源，因此无法检查更新。");
    expect(html).toContain("Droppy Code by Jordy Spruit (Droppy)");
    expect(html).toContain("https://getdroppycode.app");
    expect(html).not.toContain("致谢");
  });

  it("ships every new update-row string in every translated catalog", () => {
    const keys = [
      "Update channel",
      "Stable",
      "Preview",
      "Beta",
      "Official releases only. Recommended for everyday use.",
      "Early builds of upcoming releases, plus newer Stable releases when available.",
      "Fastest, least stable builds with experimental features that may not reach the next Stable release. Also receives newer Preview and Stable releases.",
      "Not checked yet.",
      "No update check has completed yet.",
      "Checked %@.",
      WINDOWS_UPDATE_UNAVAILABLE_KEY,
      "Windows app data",
    ];
    for (const lang of TRANSLATED_LANGUAGES) {
      for (const key of keys) {
        const value = translate(lang, key, ["2", "0.1.0"]);
        expect(value.length, `${lang}: ${key}`).toBeGreaterThan(0);
        const expectedVars = key.match(/%@|%d/g) ?? [];
        const actualVars = translate(lang, key).match(/%@|%d/g) ?? [];
        expect(actualVars, `${lang}: ${key}`).toEqual(expectedVars);
      }
    }
    expect(translate("zh-Hans", WINDOWS_UPDATE_UNAVAILABLE_KEY)).toBe(
      "Windows 构建尚未签名，也还没有更新源，因此无法检查更新。",
    );
  });
});
