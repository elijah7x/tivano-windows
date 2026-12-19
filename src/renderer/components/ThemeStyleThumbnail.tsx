// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-19.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-23: ThemeStyleThumbnail from v3.4.0
// Tivano/App/Views/Settings/AppearanceSettingsPage.swift — a miniature
// window shell for the Liquid Glass / Texture / Creation visual-picker tiles.

import type { ThemeStyleId } from "../../shared/types";

function MiniatureShell(props: {
  trayFill: string;
  trayStroke: string;
  trayStrokeWidth?: number;
  dotFill: string;
  primaryBarFill: string;
  secondaryBarFill: string;
  firstCardFill: string;
  secondCardFill: string;
  cardStroke?: string;
  glassOpacities?: boolean;
}) {
  const cardStroke = props.cardStroke ?? "transparent";
  const cardStrokeWidth = props.cardStroke ? 0.75 : 0;
  const glass = props.glassOpacities === true;
  return (
    <g transform="translate(6 6)">
      <rect x="0" y="0" width="22" height="36" rx="4" fill={props.trayFill} stroke={props.trayStroke} strokeOpacity={glass ? 0.55 : undefined} strokeWidth={props.trayStrokeWidth ?? 0.5} />
      <g fill={props.dotFill} transform="translate(4 4)">
        <circle cx="1.25" cy="1.25" r="1.25" />
        <circle cx="5.25" cy="1.25" r="1.25" />
        <circle cx="9.25" cy="1.25" r="1.25" />
      </g>
      <rect x="4" y="9" width="14" height="2" rx="1" fill={props.primaryBarFill} fillOpacity={glass ? 0.65 : undefined} />
      <rect x="4" y="13" width="11" height="2" rx="1" fill={props.secondaryBarFill} fillOpacity={glass ? 0.4 : undefined} />
      <rect x="28" y="2" width="38" height="11" rx="2" fill={props.firstCardFill} stroke={cardStroke} strokeWidth={cardStrokeWidth} />
      <rect x="28" y="16" width="38" height="8" rx="2" fill={props.secondCardFill} stroke={cardStroke} strokeWidth={cardStrokeWidth} />
    </g>
  );
}

/** 76×48 ChromeVisualPicker tile content. SVG geometry follows the Swift
 *  miniature exactly: 6pt padding, a 22×36pt tray, 4pt spacing and two
 *  38pt-wide cards with three dots and two text bars. */
export function ThemeStyleThumbnail(props: {
  style: ThemeStyleId;
  selected: boolean;
}): React.JSX.Element {
  const stroke = props.selected
    ? "color-mix(in srgb, var(--accent) 65%, transparent)"
    : "color-mix(in srgb, var(--text) 18%, transparent)";
  if (props.style === "create") {
    return (
      <svg className="theme-style-thumb" viewBox="0 0 76 48" preserveAspectRatio="none" aria-hidden="true">
        <rect x="0" y="0" width="76" height="48" rx="6" fill="#FEFEFD" stroke="#EAE8E4" />
        <MiniatureShell
          trayFill="#F8F8F6"
          trayStroke="#EAE8E4"
          trayStrokeWidth={0.75}
          dotFill="rgba(181, 101, 74, 0.55)"
          primaryBarFill="#B5654A"
          secondaryBarFill="rgba(36, 34, 30, 0.18)"
          firstCardFill="#F8F8F6"
          secondCardFill="#F8F8F6"
          cardStroke="#EAE8E4"
        />
      </svg>
    );
  }
  if (props.style === "texture") {
    return (
      <svg className="theme-style-thumb" viewBox="0 0 76 48" preserveAspectRatio="none" aria-hidden="true">
        <rect x="0" y="0" width="76" height="48" rx="6" fill="currentColor" opacity="0.10" />
        <MiniatureShell
          trayFill="color-mix(in srgb, var(--text) 16%, transparent)"
          trayStroke={stroke}
          dotFill={stroke}
          primaryBarFill={stroke}
          secondaryBarFill={stroke}
          firstCardFill="color-mix(in srgb, var(--text) 22%, transparent)"
          secondCardFill="color-mix(in srgb, var(--text) 18%, transparent)"
          glassOpacities
        />
      </svg>
    );
  }
  return (
    <svg className="theme-style-thumb" viewBox="0 0 76 48" preserveAspectRatio="none" aria-hidden="true">
      <defs>
        <linearGradient id="ts-liquid-gradient" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="var(--accent)" stopOpacity="0.24" />
          <stop offset="0.5" stopColor="var(--text)" stopOpacity="0.05" />
          <stop offset="1" stopColor="var(--accent)" stopOpacity="0.12" />
        </linearGradient>
      </defs>
      <rect x="0" y="0" width="76" height="48" rx="6" fill="url(#ts-liquid-gradient)" />
      <MiniatureShell
        trayFill="color-mix(in srgb, var(--text) 22%, transparent)"
        trayStroke={stroke}
        dotFill={stroke}
        primaryBarFill={stroke}
        secondaryBarFill={stroke}
        firstCardFill="color-mix(in srgb, var(--text) 14%, transparent)"
        secondCardFill="color-mix(in srgb, var(--text) 11%, transparent)"
        glassOpacities
      />
    </svg>
  );
}
