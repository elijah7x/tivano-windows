// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-61: v3.5.1 hushwood settings page structure.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { HushwoodStudioPage } from "../src/renderer/components/HushwoodStudioPage";
import { SETTINGS_PAGES } from "../src/renderer/components/SettingsModal";
import { LanguageContext } from "../src/renderer/locale";

function render(lang: "en" | "zh-Hans", node: React.ReactElement): string {
  return renderToStaticMarkup(createElement(LanguageContext.Provider, { value: lang }, node));
}

describe("P1-61 hushwood studio settings page", () => {
  it("places hushwood after Version in the v3.5.1 settings page order", () => {
    expect(SETTINGS_PAGES.map((p) => p.id).slice(-2)).toEqual(["about", "hushwood"]);
    expect(SETTINGS_PAGES.at(-1)?.label).toBe("hushwood");
  });

  it("renders the studio identity, contact action, peer tools, and website link", () => {
    const html = render("en", createElement(HushwoodStudioPage));
    expect(html).toContain("hushwood-page");
    expect(html).toContain("hushwood-forest");
    expect(html).toContain("hushwood-brandSeal");
    expect(html).toContain("hushwood-wordmark");
    expect(html).toContain("Contact");
    for (const app of ["tivano", "beread", "haustyle", "tokenTaken", "jing", "markode", "turna"]) {
      expect(html).toContain(`family-totem-${app}`);
    }
    expect(html).toContain("Pure native macOS ADE, making creation smoother and calmer");
    expect(html).toContain("hushwood.io");
  });

  it("localizes the studio copy in zh-Hans", () => {
    const html = render("zh-Hans", createElement(HushwoodStudioPage));
    expect(html).toContain("联系");
    expect(html).toContain("面向 AI 时代的阅读器：智能体创作，你专注阅读");
    expect(html).toContain("一家开源工作室，打造小巧而用心的工具，让日常创作更简单、更平静。");
  });
});
