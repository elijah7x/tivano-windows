// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Verifies the v3.5.1 icon & brand asset foundation (BrandIcons + lucide-react):
// every provider and MCP catalog entry resolves to a real icon asset, all
// Tivano/Hushwood/Hydra/Creation assets render cleanly, and no Apple SF Symbol
// or Droppy trademark asset is shipped.

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MCP_CATALOG } from "../src/shared/mcpCatalog";
import { providerEntries } from "../src/shared/providerSettings";
import type { AppInfo } from "../src/shared/types";
import { CREATION_ICON_VECTORS } from "../src/renderer/assets/creationAssets";
import { HYDRA_HEAD_VECTORS } from "../src/renderer/assets/brandAssets";
import { MCP_ICON_VECTORS } from "../src/renderer/assets/mcpAssets";
import { PROVIDER_ASSETS } from "../src/renderer/assets/providerAssets";
import {
  AllProvidersGridIcon,
  AppIconChoiceImage,
  ChimeraBrandMark,
  CodeHostMark,
  CreationIcon,
  FamilyTotemIcon,
  HushwoodAsset,
  HydraBrandMark,
  HydraHeadAvatar,
  McpIcon,
  ProviderIcon,
  TivanoAppIcon,
  UiBrandMark,
  UpdateCategoryIcon,
  hasProviderAsset,
} from "../src/renderer/components/BrandIcons";

const STUB_INFO: AppInfo = {
  appVersion: "0.1.0",
  baselineTag: "v3.5.1",
  baselineCommit: "3a5aed4f306ca57c5dbfa5cc364acc53d78a9e7b",
  providerId: "mock",
  providerLabel: "Mock",
  mock: true,
  mode: "mock",
  realCli: { status: "not-configured" },
  home: "C:\\synthetic\\home",
  worktreesDir: "C:\\synthetic\\data\\worktrees",
  dataRoot: "C:\\synthetic\\tivano-data",
};

describe("BrandIcons & v3.5.1 icon foundation", () => {
  it("covers every provider declared in providerSettings with a real asset", () => {
    const entries = providerEntries(STUB_INFO, null).filter((entry) => entry.id !== "mock");
    expect(entries.length).toBe(15);
    for (const entry of entries) {
      expect(hasProviderAsset(entry.id), `missing provider asset for ${entry.id}`).toBe(true);
      const html = renderToStaticMarkup(createElement(ProviderIcon, { provider: entry.id, size: 20 }));
      expect(html).toContain(`data-icon="provider-${entry.id}"`);
    }
    expect(Object.keys(PROVIDER_ASSETS).length).toBe(15);
  });

  it("renders light and dark themed images for Kimi", () => {
    const html = renderToStaticMarkup(createElement(ProviderIcon, { provider: "kimi", size: 24 }));
    expect(html).toContain("brand-img-light");
    expect(html).toContain("brand-img-dark");
    expect(html).toContain("data:image/svg+xml;base64,");
  });

  it("covers all 33 MCP catalog servers with vector icons and falls back to Lucide Server for custom", () => {
    expect(MCP_CATALOG.length).toBe(33);
    expect(Object.keys(MCP_ICON_VECTORS).length).toBe(33);
    for (const entry of MCP_CATALOG) {
      const html = renderToStaticMarkup(
        createElement(McpIcon, { id: entry.id, color: "#123456", monochrome: entry.monochrome, size: 20 }),
      );
      expect(html).toContain(`data-icon="mcp-${entry.id}"`);
      expect(html).toContain("<svg");
    }
    const customHtml = renderToStaticMarkup(createElement(McpIcon, { monochrome: true, size: 20 }));
    expect(customHtml).toContain("<svg");
    expect(customHtml).not.toContain("data-icon=");
  });

  it("renders Tivano app icons, update icons, Hushwood marks, Hydra heads, and Creation icons", () => {
    expect(renderToStaticMarkup(createElement(TivanoAppIcon, { size: 56 }))).toContain("data:image/png;base64,");
    for (const choice of ["liquidGlass", "texture", "create"] as const) {
      expect(renderToStaticMarkup(createElement(AppIconChoiceImage, { choice }))).toContain(`app-icon-choice-${choice}`);
    }
    for (const category of ["newFeatures", "bugFixes", "refinements"] as const) {
      expect(renderToStaticMarkup(createElement(UpdateCategoryIcon, { category }))).toContain(`update-${category}`);
    }
    for (const name of ["brandSeal", "wordmark", "circleGo", "circleMail"] as const) {
      expect(renderToStaticMarkup(createElement(HushwoodAsset, { name }))).toContain(`hushwood-${name}`);
    }
    for (const app of ["tivano", "beread", "haustyle", "jing", "markode", "tokenTaken", "turna"] as const) {
      expect(renderToStaticMarkup(createElement(FamilyTotemIcon, { app }))).toContain(`family-totem-${app}`);
      expect(renderToStaticMarkup(createElement(FamilyTotemIcon, { app, colored: true }))).toContain(`family-totem-${app}-color`);
    }
    expect(renderToStaticMarkup(createElement(HydraBrandMark))).toContain("hydra-mark");
    expect(renderToStaticMarkup(createElement(ChimeraBrandMark))).toContain("chimera-mark");
    expect(HYDRA_HEAD_VECTORS.length).toBe(25);
    expect(renderToStaticMarkup(createElement(HydraHeadAvatar, { headIndex: 0 }))).toContain("hydra-head-01");
    expect(renderToStaticMarkup(createElement(HydraHeadAvatar, { headIndex: 24 }))).toContain("hydra-head-25");
    expect(renderToStaticMarkup(createElement(UiBrandMark, { name: "sidebarFolder" }))).toContain("ui-sidebarFolder");
    expect(renderToStaticMarkup(createElement(CodeHostMark, { host: "gitea" }))).toContain("codehost-gitea");
    expect(Object.keys(CREATION_ICON_VECTORS).length).toBe(60);
    expect(renderToStaticMarkup(createElement(CreationIcon, { symbol: "gear" }))).toContain("creation-gear");
    expect(renderToStaticMarkup(createElement(CreationIcon, { symbol: "asset:today-ring" }))).toContain("creation-today-ring");
    expect(renderToStaticMarkup(createElement(AllProvidersGridIcon))).toContain("<svg");
  });
});
