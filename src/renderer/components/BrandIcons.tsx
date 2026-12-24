// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Shared icon and brand-asset primitives ported from Tivano for macOS v3.5.1
// (3a5aed4f306ca57c5dbfa5cc364acc53d78a9e7b):
//   Tivano/UI/Common/Components.swift (ProviderIcon)
//   Tivano/App/Views/Settings/MCPSettingsPage.swift (MCPIcon)
//   Tivano/UI/Theme/CreationIcons.swift (CreationIcons)
//   Tivano/App/Views/Settings/HushwoodColophonSection.swift (Hushwood assets)
// General UI glyphs use Lucide (ISC); Apple SF Symbols, SF fonts and Droppy
// trademarks are excluded.

import { createElement } from "react";
import type * as React from "react";
import { LayoutGrid, Server } from "lucide-react";
import type { VectorGraphic, VectorShape } from "../assets/vectorTypes";
import { CODEHOST_VECTORS, PROVIDER_ASSETS } from "../assets/providerAssets";
import { MCP_ICON_VECTORS } from "../assets/mcpAssets";
import {
  APP_ICON_CHOICE_DATA_URIS,
  APP_ICON_DATA_URI,
  CHIMERA_MARK_VECTOR,
  FAMILY_TOTEM_ASSETS,
  HUSHWOOD_VECTORS,
  HYDRA_HEAD_VECTORS,
  HYDRA_MARK_VECTOR,
  UI_BRAND_VECTORS,
  UPDATE_CATEGORY_ICON_DATA_URIS,
} from "../assets/brandAssets";
import { CREATION_ICON_VECTORS } from "../assets/creationAssets";

function renderVectorShape(shape: VectorShape, key: number): React.JSX.Element {
  if (shape.tag === "g") {
    return createElement(
      "g",
      { key, ...(shape.props ?? {}) },
      shape.children.map((child, idx) => renderVectorShape(child, idx)),
    );
  }
  return createElement(shape.tag, { key, ...shape.props });
}

export interface VectorIconProps {
  graphic: VectorGraphic;
  size?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  className?: string | undefined;
  label?: string | undefined;
  dataIcon?: string | undefined;
  style?: React.CSSProperties | undefined;
}

export function VectorGraphicIcon(props: VectorIconProps): React.JSX.Element {
  const width = props.width ?? props.size ?? 16;
  const height = props.height ?? props.size ?? 16;
  const a11y = props.label
    ? { role: "img" as const, "aria-label": props.label }
    : { "aria-hidden": true as const };
  return (
    <svg
      width={width}
      height={height}
      viewBox={props.graphic.viewBox}
      className={props.className}
      data-icon={props.dataIcon}
      style={props.style}
      focusable="false"
      {...a11y}
    >
      {props.graphic.shapes.map((shape, idx) => renderVectorShape(shape, idx))}
    </svg>
  );
}

/** Normalize provider IDs across macOS/Windows aliases (e.g. "deepseek" -> "dsh"). */
export function normalizeProviderAssetKey(provider: string | undefined): string | null {
  if (!provider) return null;
  const key = provider.trim();
  if (key in PROVIDER_ASSETS) return key;
  const lower = key.toLowerCase();
  if (lower === "deepseek" || lower === "deepseek-harness") return "dsh";
  if (lower === "tivano-code" || lower === "tivanocode") return "tivanoCode";
  if (lower === "minimax-code" || lower === "minimaxcode" || lower === "minimax") return "minimaxCode";
  if (lower === "command-code") return "commandcode";
  if (lower in PROVIDER_ASSETS) return lower;
  return null;
}

export function hasProviderAsset(provider: string | undefined): boolean {
  return normalizeProviderAssetKey(provider) !== null;
}

/** Provider brand icon matching macOS `ProviderIcon` (`Components.swift`). */
export function ProviderIcon(props: {
  provider: string | undefined;
  size?: number | undefined;
  className?: string | undefined;
  label?: string | undefined;
}): React.JSX.Element {
  const size = props.size ?? 16;
  const key = normalizeProviderAssetKey(props.provider);
  const asset = key ? PROVIDER_ASSETS[key] : undefined;
  const cls = props.className ? `brand-provider-icon ${props.className}` : "brand-provider-icon";

  if (!asset) {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        className={cls}
        data-provider-icon={props.provider ?? "unknown"}
        aria-hidden={props.label ? undefined : true}
        role={props.label ? "img" : undefined}
        aria-label={props.label}
        focusable="false"
      >
        <circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.3" />
        <circle cx="8" cy="8" r="2" fill="currentColor" />
      </svg>
    );
  }

  if (asset.kind === "vector") {
    return (
      <VectorGraphicIcon
        graphic={asset.graphic}
        size={size}
        className={cls}
        label={props.label}
        dataIcon={`provider-${key}`}
      />
    );
  }

  if (asset.kind === "themed-image") {
    return (
      <span
        className={`${cls} brand-themed-pair`}
        data-icon={`provider-${key}`}
        style={{ width: size, height: size }}
        aria-hidden={props.label ? undefined : true}
        role={props.label ? "img" : undefined}
        aria-label={props.label}
      >
        <img
          src={asset.lightSrc}
          alt=""
          width={size}
          height={size}
          draggable={false}
          className="brand-img-light"
        />
        <img
          src={asset.darkSrc}
          alt=""
          width={size}
          height={size}
          draggable={false}
          className="brand-img-dark"
        />
      </span>
    );
  }

  return (
    <img
      src={asset.src}
      alt={props.label ?? ""}
      aria-hidden={props.label ? undefined : true}
      width={size}
      height={size}
      draggable={false}
      className={`${cls} brand-img`}
      data-icon={`provider-${key}`}
    />
  );
}

/** All-providers grid icon (Lucide `LayoutGrid`, matching macOS `square.grid.2x2`). */
export function AllProvidersGridIcon(props: { size?: number | undefined; className?: string | undefined }): React.JSX.Element {
  return (
    <LayoutGrid
      size={props.size ?? 14}
      strokeWidth={1.75}
      className={props.className}
      aria-hidden="true"
      focusable="false"
    />
  );
}

/** MCP server icon matching macOS `MCPIcon` (`MCPSettingsPage.swift`): template
 *  SVG tinted with the entry's brand color (or primary text when monochrome);
 *  custom servers fall back to Lucide `Server`. */
export function McpIcon(props: {
  id?: string | undefined;
  color?: string | undefined;
  monochrome?: boolean | undefined;
  size?: number | undefined;
  className?: string | undefined;
  label?: string | undefined;
}): React.JSX.Element {
  const size = props.size ?? 20;
  const rawId = props.id?.startsWith("mcp-") ? props.id.slice(4) : props.id;
  const graphic = rawId ? MCP_ICON_VECTORS[rawId] : undefined;
  const tintStyle = props.monochrome || !props.color ? undefined : { color: props.color };
  const cls = props.className ? `brand-mcp-icon ${props.className}` : "brand-mcp-icon";

  if (!graphic) {
    return (
      <Server
        size={size}
        strokeWidth={1.7}
        className={cls}
        aria-hidden={props.label ? undefined : true}
        role={props.label ? "img" : undefined}
        aria-label={props.label}
        focusable="false"
      />
    );
  }

  return (
    <VectorGraphicIcon
      graphic={graphic}
      size={size}
      className={cls}
      label={props.label}
      dataIcon={`mcp-${rawId}`}
      style={tintStyle}
    />
  );
}

/** Official Tivano application icon (imported from v3.5.1 with product-owner sign-off). */
export function TivanoAppIcon(props: {
  size?: number | undefined;
  className?: string | undefined;
  label?: string | undefined;
}): React.JSX.Element {
  const size = props.size ?? 56;
  return (
    <img
      src={APP_ICON_DATA_URI}
      alt={props.label ?? ""}
      aria-hidden={props.label ? undefined : true}
      width={size}
      height={size}
      draggable={false}
      className={props.className ? `tivano-app-icon-img ${props.className}` : "tivano-app-icon-img"}
      data-icon="tivano-app-icon"
    />
  );
}

/** Appearance › App icon choice thumbnails (`AppIconChoice*.png`). */
export function AppIconChoiceImage(props: {
  choice: "liquidGlass" | "texture" | "create";
  size?: number | undefined;
  className?: string | undefined;
}): React.JSX.Element {
  const size = props.size ?? 40;
  return (
    <img
      src={APP_ICON_CHOICE_DATA_URIS[props.choice]}
      alt=""
      aria-hidden="true"
      width={size}
      height={size}
      draggable={false}
      className={props.className ? `app-icon-choice-img ${props.className}` : "app-icon-choice-img"}
      data-icon={`app-icon-choice-${props.choice}`}
    />
  );
}

/** Release-note category icon (`Update{NewFeatures,BugFixes,Refinements}Icon`). */
export function UpdateCategoryIcon(props: {
  category: "newFeatures" | "bugFixes" | "refinements";
  size?: number | undefined;
  className?: string | undefined;
}): React.JSX.Element {
  const size = props.size ?? 16;
  return (
    <img
      src={UPDATE_CATEGORY_ICON_DATA_URIS[props.category]}
      alt=""
      aria-hidden="true"
      width={size}
      height={size}
      draggable={false}
      className={props.className ? `update-cat-icon ${props.className}` : "update-cat-icon"}
      data-icon={`update-${props.category}`}
    />
  );
}

/** Hushwood studio marks (`brandSeal`, `wordmark`, `circleGo`, `circleMail`). */
export function HushwoodAsset(props: {
  name: keyof typeof HUSHWOOD_VECTORS;
  size?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  className?: string | undefined;
  label?: string | undefined;
}): React.JSX.Element {
  return (
    <VectorGraphicIcon
      graphic={HUSHWOOD_VECTORS[props.name]}
      size={props.size}
      width={props.width}
      height={props.height}
      className={props.className}
      label={props.label}
      dataIcon={`hushwood-${props.name}`}
    />
  );
}

/** Hushwood family app totem (monochrome template or full-color SVG). */
export function FamilyTotemIcon(props: {
  app: keyof typeof FAMILY_TOTEM_ASSETS;
  colored?: boolean | undefined;
  size?: number | undefined;
  className?: string | undefined;
  label?: string | undefined;
}): React.JSX.Element {
  const size = props.size ?? 28;
  const entry = FAMILY_TOTEM_ASSETS[props.app];
  if (props.colored) {
    return (
      <img
        src={entry.colorSrc}
        alt={props.label ?? ""}
        aria-hidden={props.label ? undefined : true}
        width={size}
        height={size}
        draggable={false}
        className={props.className ? `family-totem-img ${props.className}` : "family-totem-img"}
        data-icon={`family-totem-${props.app}-color`}
      />
    );
  }
  return (
    <VectorGraphicIcon
      graphic={entry.mono}
      size={size}
      className={props.className}
      label={props.label}
      dataIcon={`family-totem-${props.app}`}
    />
  );
}

/** Hydra multi-agent emblem (`hydra-mark.svg`). */
export function HydraBrandMark(props: {
  size?: number | undefined;
  className?: string | undefined;
  label?: string | undefined;
}): React.JSX.Element {
  return (
    <VectorGraphicIcon
      graphic={HYDRA_MARK_VECTOR}
      size={props.size ?? 16}
      className={props.className}
      label={props.label}
      dataIcon="hydra-mark"
    />
  );
}

/** Chimera adaptive-team emblem (`chimera-mark.svg`). */
export function ChimeraBrandMark(props: {
  size?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  className?: string | undefined;
  label?: string | undefined;
}): React.JSX.Element {
  return (
    <VectorGraphicIcon
      graphic={CHIMERA_MARK_VECTOR}
      size={props.size}
      width={props.width ?? props.size ?? 18}
      height={props.height ?? props.size ?? 16}
      className={props.className}
      label={props.label}
      dataIcon="chimera-mark"
    />
  );
}

/** Hydra head persona silhouette (`hydra-head-01`..`25`, 0-based index wraps). */
export function HydraHeadAvatar(props: {
  headIndex: number;
  size?: number | undefined;
  className?: string | undefined;
  label?: string | undefined;
}): React.JSX.Element {
  const count = HYDRA_HEAD_VECTORS.length;
  const idx = ((Math.trunc(props.headIndex) % count) + count) % count;
  const graphic = HYDRA_HEAD_VECTORS[idx]!;
  return (
    <VectorGraphicIcon
      graphic={graphic}
      size={props.size ?? 18}
      className={props.className ? `hydra-head-avatar ${props.className}` : "hydra-head-avatar"}
      label={props.label}
      dataIcon={`hydra-head-${String(idx + 1).padStart(2, "0")}`}
    />
  );
}

/** Tivano custom UI marks (`badgeEdit`, `newThread`, `sidebarFolder`, `todayRing`). */
export function UiBrandMark(props: {
  name: keyof typeof UI_BRAND_VECTORS;
  size?: number | undefined;
  className?: string | undefined;
  label?: string | undefined;
}): React.JSX.Element {
  return (
    <VectorGraphicIcon
      graphic={UI_BRAND_VECTORS[props.name]}
      size={props.size ?? 16}
      className={props.className}
      label={props.label}
      dataIcon={`ui-${props.name}`}
    />
  );
}

/** Code-host mark (`gitea` / `origin`; `github` and `gitlab` live in `McpIcon`). */
export function CodeHostMark(props: {
  host: "gitea" | "origin";
  size?: number | undefined;
  className?: string | undefined;
}): React.JSX.Element {
  return (
    <VectorGraphicIcon
      graphic={CODEHOST_VECTORS[props.host]}
      size={props.size ?? 16}
      className={props.className}
      dataIcon={`codehost-${props.host}`}
    />
  );
}

/** Creation theme's hand-drawn SVG icon by symbol name (dots or hyphens accepted). */
export function CreationIcon(props: {
  symbol: string;
  size?: number | undefined;
  className?: string | undefined;
}): React.JSX.Element | null {
  const base = props.symbol.startsWith("asset:") ? props.symbol.slice(6) : props.symbol;
  const key = base.replace(/\./g, "-");
  const graphic = CREATION_ICON_VECTORS[key];
  if (!graphic) return null;
  return (
    <VectorGraphicIcon
      graphic={graphic}
      size={props.size ?? 16}
      className={props.className ? `creation-icon ${props.className}` : "creation-icon"}
      dataIcon={`creation-${key}`}
    />
  );
}
