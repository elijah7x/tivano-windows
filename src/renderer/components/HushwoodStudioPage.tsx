// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Settings › hushwood studio page. Ported from Tivano for macOS v3.5.1
// (3a5aed4f306ca57c5dbfa5cc364acc53d78a9e7b):
//   Tivano/App/Views/Settings/HushwoodStudioPage.swift
//   Tivano/App/Views/Settings/HushwoodColophonSection.swift
//   Tivano/App/Views/Settings/HushwoodForestBackdrop.swift

import { useEffect, useRef, useState } from "react";
import { useT } from "../locale";
import { tryCall } from "../client";
import { FamilyTotemIcon, HushwoodAsset } from "./BrandIcons";

type FamilyApp = "tivano" | "beread" | "haustyle" | "tokenTaken" | "jing" | "markode" | "turna";

interface PeerTool {
  id: FamilyApp;
  name: string;
  detailKey: string;
  url: string;
}

const PEER_TOOLS: readonly PeerTool[] = [
  { id: "tivano", name: "Tivano", detailKey: "Pure native macOS ADE, making creation smoother and calmer", url: "https://hushwood.io/tivano/" },
  { id: "beread", name: "BeRead", detailKey: "A reader for the AI era: agents create, you focus on reading", url: "https://hushwood.io/beread/" },
  { id: "haustyle", name: "Haustyle", detailKey: "Curate and manage your aesthetic assets so agents share your design sense", url: "https://hushwood.io/haustyle/" },
  { id: "tokenTaken", name: "Token Taken", detailKey: "A styled Token dashboard to review and share your spend", url: "https://hushwood.io/token-taken/" },
  { id: "jing", name: "Jing", detailKey: "An elegant, zen-minded macOS cleaner and uninstaller", url: "https://hushwood.io/jing/" },
  { id: "markode", name: "Markode", detailKey: "Capture and stage fleeting ideas, then pass them to your ADE", url: "https://hushwood.io/markode/" },
  { id: "turna", name: "Turna", detailKey: "Lightweight menu bar account switcher for multi-model providers", url: "https://hushwood.io/turna/" },
];

function inkColor(dark: boolean, alpha: number): string {
  return dark ? `rgba(212,231,228,${alpha})` : `rgba(31,60,58,${alpha})`;
}

function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function valleyY(x: number, w: number, h: number, center: number, baseY: number, flankRise: number, phase: number): number {
  const u = x / Math.max(w, 1);
  const span = u < center ? Math.max(center, 0.001) : Math.max(1 - center, 0.001);
  const d = Math.min(1, Math.abs(u - center) / span);
  const rise = flankRise * Math.pow(d, 1.52);
  const harmonic = 0.020 * Math.sin(9.2 * u + phase) + 0.010 * Math.sin(21.5 * u + phase * 1.7) + 0.004 * Math.sin(46 * u + phase * 0.85);
  return h * (baseY - rise - harmonic);
}

function pine(ctx: CanvasRenderingContext2D, x: number, baseY: number, height: number, color: string, widthScale: number, random: () => number): void {
  if (height < 6) return;
  const breadth = height * (0.17 + random() * 0.06) * widthScale;
  ctx.strokeStyle = color;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.lineWidth = Math.max(0.55, height / 95);
  ctx.beginPath();
  ctx.moveTo(x, baseY);
  ctx.quadraticCurveTo(x + (random() - 0.5) * 2, baseY - height * 0.52, x + (random() - 0.5) * 2.4, baseY - height);
  ctx.stroke();
  const tiers = Math.max(5, Math.min(14, Math.round(height / 7)));
  for (let i = 0; i < tiers; i++) {
    const f = 0.12 + (i / tiers) * 0.78;
    const y = baseY - height * (1 - f);
    const reach = breadth * (0.2 + 0.85 * Math.pow(f, 0.78));
    for (const side of [-1, 1]) {
      if (random() < 0.18) continue;
      const droop = height * (0.025 + random() * 0.04) * (0.6 + f * 0.6);
      ctx.lineWidth = Math.max(0.32, height / 150) * (0.75 + random() * 0.4);
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.quadraticCurveTo(x + side * reach * 0.5, y + droop * 0.85, x + side * reach, y + droop);
      ctx.stroke();
    }
  }
}

function drawForest(canvas: HTMLCanvasElement, dark: boolean): void {
  const rect = canvas.getBoundingClientRect();
  const scale = Math.max(1, window.devicePixelRatio || 1);
  const width = Math.max(1, rect.width);
  const height = Math.max(1, rect.height);
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  ctx.clearRect(0, 0, width, height);
  const random = rng(81573);

  const layers = [
    { center: 0.515, baseY: 0.68, rise: 0.35, phase: 1.15, alpha: dark ? 0.15 : 0.16, count: 12, h0: 0.11, h1: 0.22, line: 0.65 },
    { center: 0.488, baseY: 0.78, rise: 0.41, phase: 4.45, alpha: dark ? 0.24 : 0.26, count: 14, h0: 0.14, h1: 0.42, line: 0.82 },
    { center: 0.5, baseY: 0.91, rise: 0.34, phase: 2.7, alpha: dark ? 0.30 : 0.34, count: 8, h0: 0.28, h1: 0.65, line: 1.0 },
  ];
  for (const [layerIndex, layer] of layers.entries()) {
    ctx.strokeStyle = inkColor(dark, layer.alpha);
    ctx.lineWidth = layer.line;
    ctx.beginPath();
    for (let x = 0; x <= width; x += 4) {
      const y = valleyY(x, width, height, layer.center, layer.baseY, layer.rise, layer.phase) + (random() - 0.5) * 1.3;
      if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();
    for (let i = 0; i < layer.count; i++) {
      const left = i % 2 === 0;
      const u = left ? 0.045 + (i / layer.count) * 0.31 : 0.955 - (i / layer.count) * 0.31;
      const x = u * width + (random() - 0.5) * width * 0.012;
      const treeH = height * (layer.h0 + random() * (layer.h1 - layer.h0));
      pine(ctx, x, valleyY(x, width, height, layer.center, layer.baseY, layer.rise, layer.phase) + 2, treeH, inkColor(dark, layer.alpha * 0.92), 0.9 + layerIndex * 0.02, random);
    }
  }

  // The small amber leaf drifting over the open valley center.
  const lx = width * 0.5;
  const ly = height * 0.36;
  ctx.save();
  ctx.translate(lx, ly);
  ctx.rotate(-11.5 * Math.PI / 180);
  const leaf = new Path2D("M0 3 C4 -7 18 -10 29 -2 C23 7 11 10 0 3 Z");
  const grad = ctx.createLinearGradient(0, 6, 29, -4);
  grad.addColorStop(0, "rgba(230,163,76,.46)");
  grad.addColorStop(0.54, "rgba(217,146,64,.55)");
  grad.addColorStop(1, "rgba(188,123,53,.44)");
  ctx.fillStyle = grad;
  ctx.fill(leaf);
  ctx.strokeStyle = dark ? "rgba(230,213,184,.44)" : "rgba(74,58,38,.46)";
  ctx.lineWidth = 0.65;
  ctx.stroke(leaf);
  ctx.restore();

  // Four-edge feather: strokes dissolve before the canvas edge.
  const fade = (x0: number, y0: number, x1: number, y1: number, transparentAtStart: boolean) => {
    ctx.save();
    ctx.globalCompositeOperation = "destination-out";
    const g = ctx.createLinearGradient(x0, y0, x1, y1);
    g.addColorStop(0, `rgba(0,0,0,${transparentAtStart ? 1 : 0})`);
    g.addColorStop(1, `rgba(0,0,0,${transparentAtStart ? 0 : 1})`);
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, width, height);
    ctx.restore();
  };
  fade(0, 0, width * 0.12, 0, true);
  fade(width, 0, width * 0.88, 0, true);
  fade(0, 0, 0, height * 0.14, true);
  fade(0, height, 0, height * 0.76, true);
}

function ForestBackdrop(): React.JSX.Element {
  const ref = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const draw = () => drawForest(canvas, document.documentElement.classList.contains("dark") || document.documentElement.dataset.theme === "dark");
    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    const themeObserver = new MutationObserver(draw);
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme"] });
    return () => { observer.disconnect(); themeObserver.disconnect(); };
  }, []);
  return <canvas ref={ref} className="hushwood-forest" aria-hidden="true" />;
}

function ColophonTotem(props: { app: FamilyApp; size: number }): React.JSX.Element {
  const [hover, setHover] = useState(false);
  return (
    <span
      className={`colophon-totem${hover ? " hovering" : ""}`}
      style={{ width: props.size, height: props.size }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      <FamilyTotemIcon app={props.app} size={props.size} className="totem-mono" />
      <FamilyTotemIcon app={props.app} colored size={props.size} className="totem-color" />
    </span>
  );
}

export function HushwoodStudioPage(): React.JSX.Element {
  const t = useT();
  const [contactOpen, setContactOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | null>(null);

  useEffect(() => () => {
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
  }, []);

  const openUrl = (url: string) => tryCall("links:open-external", { url });
  const copyAddress = () => {
    void navigator.clipboard.writeText("desk@hushwood.io");
    setCopied(true);
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopied(false), 1600);
  };

  return (
    <div className="hushwood-page" onClick={() => contactOpen && setContactOpen(false)}>
      <div className="hushwood-forest-wrap"><ForestBackdrop /></div>

      <div className="hushwood-header-row">
        <button type="button" className="hushwood-brand-row" title="hushwood.io" aria-label="hushwood" onClick={() => openUrl("https://hushwood.io/")}>
          <span className="hushwood-seal"><HushwoodAsset name="brandSeal" size={28} /></span>
          <span className="hushwood-wordmark"><HushwoodAsset name="wordmark" width={112} height={21} label="hushwood" /></span>
        </button>
        <div className="hushwood-actions" onClick={(e) => e.stopPropagation()}>
          <button type="button" className="hushwood-sketch-pill" title="hushwood.io" onClick={() => openUrl("https://hushwood.io/")}>
            <HushwoodAsset name="circleGo" size={17} />
            <span>{t("Visit website")}</span>
          </button>
          <div className="hushwood-contact">
            <button type="button" className="hushwood-sketch-pill" title="desk@hushwood.io" aria-expanded={contactOpen} onClick={() => setContactOpen((v) => !v)}>
              <HushwoodAsset name="circleMail" size={17} />
              <span>{t("Contact")}</span>
            </button>
            {contactOpen && (
              <div className="hushwood-contact-popover" role="dialog" aria-label={t("Contact hushwood")}>
                <div className="hushwood-contact-address mono">desk@hushwood.io</div>
                <div className="hushwood-contact-actions">
                  <button type="button" onClick={() => openUrl("mailto:desk@hushwood.io")}>{t("Write email")}</button>
                  <button type="button" onClick={copyAddress}>{copied ? t("Copied") : t("Copy address")}</button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      <p className="hushwood-tagline">{t("An open-source studio crafting small, thoughtful tools to make everyday creation simpler and calmer.")}</p>

      <section className="hushwood-tools" aria-label={t("Open-source tools")}>
        <div className="hushwood-tools-label">{t("Open-source tools")}</div>
        {PEER_TOOLS.map((tool) => (
          <button key={tool.id} type="button" className="hushwood-tool-row" onClick={() => openUrl(tool.url)}>
            <ColophonTotem app={tool.id} size={24} />
            <span className="hushwood-tool-name">{tool.name}</span>
            <span className="hushwood-tool-detail">{t(tool.detailKey)}</span>
            <span className="hushwood-tool-go" aria-hidden="true"><HushwoodAsset name="circleGo" size={18} /></span>
          </button>
        ))}
      </section>
    </div>
  );
}
