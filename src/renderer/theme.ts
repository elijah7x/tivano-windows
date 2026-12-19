// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-19.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-51 + P0-23: the 12 named v3.4.0 accent families (AppTheme.swift),
// AppearanceMode and ThemeStyle (ThemeStyle.swift). Each custom accent pairs
// a dark-appearance hex with a light-appearance hex; "system" resolves to
// the OS accent color reported by Electron, falling back to system blue only
// when the host OS does not provide one. Creation is the v3.4.0 solid light
// theme: it uses SolidSurfaces.creation from AppTheme.swift, Coral Red by
// default (engine-owned), a serif platform font stand-in, and the exact
// canvas/sidebar/ink colors. Windows cannot sample the desktop behind the
// opaque Electron window, so the transparency slider's glass effect remains
// an app-surface approximation rather than real desktop show-through.

import {
  normalizeOsAccentHex,
  type AppearanceMode,
  type ThemeId,
  type ThemeStyleId,
} from "../shared/types";

export interface AccentHexes {
  dark: string;
  light: string;
}

export interface ThemeEntry {
  id: ThemeId;
  name: string;
  accentHexes: AccentHexes | null;
}

/** v3.4.0 `AppTheme` catalog verbatim (12 named accent colors, allCases order). */
export const THEMES: ThemeEntry[] = [
  { id: "system", name: "System Accent", accentHexes: null },
  { id: "breeze", name: "Avocado", accentHexes: { dark: "7BA58F", light: "7BA58F" } },
  { id: "everforest", name: "Matcha Green", accentHexes: { dark: "A7C080", light: "8DA101" } },
  { id: "matrix", name: "Emerald Green", accentHexes: { dark: "00E676", light: "00A152" } },
  { id: "nord", name: "Glacier Blue", accentHexes: { dark: "88C0D0", light: "5E81AC" } },
  { id: "github", name: "Sea Blue", accentHexes: { dark: "4493F8", light: "0969DA" } },
  { id: "nightOwl", name: "Sky Blue", accentHexes: { dark: "82AAFF", light: "4876D6" } },
  { id: "catppuccin", name: "Lavender Purple", accentHexes: { dark: "CBA6F7", light: "8839EF" } },
  { id: "rosePine", name: "Rose Pink", accentHexes: { dark: "EB6F92", light: "B4637A" } },
  { id: "monokai", name: "Raspberry Red", accentHexes: { dark: "F92672", light: "D3175F" } },
  { id: "claude", name: "Coral Red", accentHexes: { dark: "CE7E64", light: "B5654A" } },
  { id: "ayu", name: "Honey Yellow", accentHexes: { dark: "E6B450", light: "C98A12" } },
];

export const themeById = (id: ThemeId): ThemeEntry =>
  THEMES.find((t) => t.id === id) ?? THEMES[0]!;

export function nextAppearanceMode(mode: AppearanceMode): AppearanceMode {
  switch (mode) {
    case "system":
      return "light";
    case "light":
      return "dark";
    case "dark":
      return "system";
  }
}

export function appearanceModeTitle(mode: AppearanceMode): string {
  switch (mode) {
    case "system":
      return "Match System";
    case "light":
      return "Light";
    case "dark":
      return "Dark";
  }
}

/* ---- token derivation ---------------------------------------------- */

const hexToRgb = (hex: string): [number, number, number] => {
  const v = parseInt(hex, 16);
  return [(v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff];
};
const toHex = (n: number): string => Math.round(Math.min(255, Math.max(0, n))).toString(16).padStart(2, "0");

/** Hue-preserving RGB mix: `amount` of `mixHex` folded into `baseHex`. */
export function mixHex(baseHex: string, mixHex_: string, amount: number): string {
  const [br, bg, bb] = hexToRgb(baseHex);
  const [mr, mg, mb] = hexToRgb(mixHex_);
  return (
    toHex(br + (mr - br) * amount) +
    toHex(bg + (mg - bg) * amount) +
    toHex(bb + (mb - bb) * amount)
  );
}

const rgbaHex = (hex: string, alpha: number): string => {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${Math.min(1, Math.max(0, alpha)).toFixed(3)})`;
};

/** sRGB relative luminance — picks a readable ink on the accent. */
export function luminance(hex: string): number {
  const f = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const [r, g, b] = hexToRgb(hex);
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

export interface ResolvedTokens {
  scheme: "light" | "dark";
  accent: string;
  accentContrast: string;
  surface: string;
  surface2: string;
  surface3: string;
  text: string;
  text2: string;
  border: string;
  hover: string;
  success: string;
  warning: string;
  danger: string;
  /** Solid-theme surface ladder. Glass themes map these onto their existing
   *  surface tokens so one CSS variable set can serve both treatments. */
  sidebarSurface: string;
  elevatedSurface: string;
  cardSurface: string;
  userBubbleFill: string;
  selectionSurface: string;
  borderStrong: string;
  faintText: string;
  serif: boolean;
  solid: boolean;
}

/** v3.4.0 SolidSurfaces.creation.adjusted(backdrop:). Below the midpoint the
 *  Mac surfaces become partly transparent; this window is opaque, so the same
 *  opacity is kept as an honest CSS alpha approximation over the window base. */
function creationSurface(hex: string, paperHex: string, backdrop: number): string {
  const t = Math.min(1, Math.max(0, backdrop));
  if (Math.abs(t - 0.5) < 0.0001) return `#${hex}`;
  if (t < 0.5) return rgbaHex(hex, 0.8 + 0.2 * (t / 0.5));
  return `#${mixHex(hex, paperHex, (t - 0.5) / 0.5)}`;
}

/**
 * Resolve the accent family, appearance mode and theme style into concrete
 * CSS tokens. Creation always resolves light, like v3.4.0
 * AppSettings.effectiveColorScheme; the persisted user mode is left alone.
 */
export function resolveTheme(
  id: ThemeId,
  osDark: boolean,
  appearanceMode: AppearanceMode = "system",
  systemAccentHex: string | null = null,
  themeStyle: ThemeStyleId = "liquidGlass",
  backdropOpacity = 0.5,
): ResolvedTokens {
  const entry = themeById(id);
  const requestedScheme: "light" | "dark" =
    appearanceMode === "light" ? "light" : appearanceMode === "dark" ? "dark" : osDark ? "dark" : "light";
  const scheme: "light" | "dark" = themeStyle === "create" ? "light" : requestedScheme;
  const dark = scheme === "dark";
  const surface = dark ? "1E1E20" : "FFFFFF";
  const osAccent = entry.accentHexes ? null : normalizeOsAccentHex(systemAccentHex);
  const accent = entry.accentHexes
    ? dark
      ? entry.accentHexes.dark
      : entry.accentHexes.light
    : osAccent ?? (dark ? "0A84FF" : "0A6DFF");

  if (themeStyle === "create") {
    const canvas = creationSurface("FEFEFD", "F1F0EC", backdropOpacity);
    const sidebar = creationSurface("F8F8F6", "EAE8E3", backdropOpacity);
    return {
      scheme,
      accent: `#${accent}`,
      accentContrast: luminance(accent) > 0.45 ? "#10201a" : "#ffffff",
      surface: canvas,
      surface2: "#F9F9F7",
      surface3: "#EFEEEA",
      text: "#24221E",
      text2: "#6E685F",
      border: "#EAE8E4",
      hover: "rgba(36, 34, 30, 0.045)",
      success: "#5C8A5B",
      warning: "#B5862F",
      danger: "#B4473A",
      sidebarSurface: sidebar,
      elevatedSurface: "#FFFFFF",
      cardSurface: "#F9F9F7",
      userBubbleFill: "#F5F5F2",
      selectionSurface: "#EFEEEA",
      borderStrong: "#D6D3CD",
      faintText: "#A49D93",
      serif: true,
      solid: true,
    };
  }

  const surface2 = `#${dark ? mixHex(surface, "FFFFFF", 0.05) : mixHex(surface, "000000", 0.045)}`;
  const surface3 = `#${dark ? mixHex(surface, "FFFFFF", 0.105) : mixHex(surface, "000000", 0.09)}`;
  return {
    scheme,
    accent: `#${accent}`,
    accentContrast: luminance(accent) > 0.45 ? "#10201a" : "#ffffff",
    surface: `#${surface}`,
    surface2,
    surface3,
    text: dark ? "#f2f2f5" : "#1d1d20",
    text2: dark ? "rgba(242, 242, 245, 0.7)" : "rgba(29, 29, 32, 0.7)",
    border: dark ? "rgba(255, 255, 255, 0.1)" : "rgba(0, 0, 0, 0.09)",
    hover: dark ? "rgba(255, 255, 255, 0.06)" : "rgba(0, 0, 0, 0.045)",
    success: "#34C759",
    warning: "#FF9F0A",
    danger: "#FF453A",
    sidebarSurface: surface2,
    elevatedSurface: surface2,
    cardSurface: surface2,
    userBubbleFill: `color-mix(in srgb, #${accent} 14%, transparent)`,
    selectionSurface: surface3,
    borderStrong: dark ? "rgba(255, 255, 255, 0.18)" : "rgba(0, 0, 0, 0.16)",
    faintText: dark ? "rgba(242, 242, 245, 0.45)" : "rgba(29, 29, 32, 0.45)",
    serif: false,
    solid: false,
  };
}

/** Push the resolved tokens onto :root as inline custom properties. */
export function applyTheme(
  root: HTMLElement,
  id: ThemeId,
  osDark: boolean,
  appearanceMode: AppearanceMode = "system",
  systemAccentHex: string | null = null,
  themeStyle: ThemeStyleId = "liquidGlass",
  backdropOpacity = 0.5,
): ResolvedTokens {
  const t = resolveTheme(id, osDark, appearanceMode, systemAccentHex, themeStyle, backdropOpacity);
  root.dataset.theme = id;
  root.dataset.themeStyle = themeStyle;
  root.dataset.appearance = t.scheme;
  root.style.colorScheme = t.scheme;
  root.style.setProperty("--surface", t.surface);
  root.style.setProperty("--surface-2", t.surface2);
  root.style.setProperty("--surface-3", t.surface3);
  root.style.setProperty("--text", t.text);
  root.style.setProperty("--text-2", t.text2);
  root.style.setProperty("--border", t.border);
  root.style.setProperty("--hover", t.hover);
  root.style.setProperty("--accent", t.accent);
  root.style.setProperty("--accent-contrast", t.accentContrast);
  root.style.setProperty("--success", t.success);
  root.style.setProperty("--warning", t.warning);
  root.style.setProperty("--danger", t.danger);
  root.style.setProperty("--sidebar-canvas", t.sidebarSurface);
  root.style.setProperty("--elevated-surface", t.elevatedSurface);
  root.style.setProperty("--card-surface", t.cardSurface);
  root.style.setProperty("--user-bubble-fill", t.userBubbleFill);
  root.style.setProperty("--selection-surface", t.selectionSurface);
  root.style.setProperty("--border-strong", t.borderStrong);
  root.style.setProperty("--text-faint", t.faintText);
  if (t.serif) {
    // New York/Songti SC cannot ship on Windows; a platform serif is the
    // honest counterpart while the exact typography remains a visual difference.
    root.style.setProperty(
      "--font",
      'Georgia, "Times New Roman", "Noto Serif", "SimSun", serif',
    );
  } else if (typeof root.style.removeProperty === "function") {
    root.style.removeProperty("--font");
  } else {
    root.style.setProperty("--font", "");
  }
  return t;
}
