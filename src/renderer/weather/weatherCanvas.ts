// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-07.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
//
// Line-by-line port of Tivano/UI/Common/WeatherCanvas.swift (macOS v3.2.2): the
// full-window weather drawn behind the sidebar and the conversation. Function
// order, descriptors, seeds, colours and timings follow the Swift file. Times
// are seconds since the Apple reference date (2001-01-01), as on macOS, so the
// same instant draws the same frame.

import { CGPath, concatAffine, pt, rect, rotationAffine, scaleAffine, translationAffine } from "./coreAnimation";
import type { Affine, Color, Point, Rect, Size } from "./coreAnimation";
import {
  GraphicsContext,
  LayerPool,
  beginFrame,
  color,
  linearGradient,
  radialGradient,
  type GradientStop,
  type StrokeStyle,
} from "./graphicsContext";
import type { WeatherKind } from "../../shared/skylight";

export const pulseDuration = 7.3;
export const releaseDuration = 0.95;
const fadeInDuration = 1.05;
const holdEnd = 5.55;

const REFERENCE_DATE_OFFSET = 978_307_200;

/** `Date.timeIntervalSinceReferenceDate` for a JavaScript timestamp. */
export function timeIntervalSinceReferenceDate(ms: number): number {
  return ms / 1000 - REFERENCE_DATE_OFFSET;
}

export interface WeatherCanvasState {
  readonly kind: WeatherKind;
  readonly pulseStart: number | null;
  readonly releaseStart: number | null;
  readonly holdsSteady: boolean;
  readonly backdropOpacity: number;
  readonly isDark: boolean;
}

export function isActive(date: number, start: number | null, releaseStart: number | null = null): boolean {
  if (start === null) return false;
  const elapsed = date - start;
  if (!(elapsed >= 0 && elapsed < pulseDuration)) return false;
  if (releaseStart !== null && date - releaseStart >= releaseDuration) return false;
  return true;
}

export function strength(date: number, start: number | null, releaseStart: number | null = null): number {
  if (start === null) return 0;
  const elapsed = date - start;
  if (!(elapsed > 0 && elapsed < pulseDuration)) return 0;

  let base: number;
  if (elapsed < fadeInDuration) {
    base = smoothStep(0, fadeInDuration, elapsed);
  } else if (elapsed < holdEnd) {
    base = 1.0;
  } else {
    base = 1.0 - smoothStep(holdEnd, pulseDuration, elapsed);
  }

  if (releaseStart !== null) {
    return base * (1.0 - smoothStep(0, releaseDuration, date - releaseStart));
  }
  return base;
}

// MARK: - Static Deterministic Descriptors & Behind-Glass Optics

interface MistRibbon {
  readonly yNorm: number;
  readonly lift: number;
  readonly thickness: number;
  readonly ampPrimary: number;
  readonly ampSecondary: number;
  readonly speed: number;
  readonly phase: number;
  readonly focalWeight: number;
}

interface Slipstream {
  readonly yNorm: number;
  readonly length: number;
  readonly maxWidth: number;
  readonly speed: number;
  readonly lift: number;
  readonly waveAmp: number;
  readonly offset: number;
  readonly phase: number;
  readonly readingSoftener: number;
}

interface WindLeaf {
  readonly isSamara: boolean;
  readonly startXNorm: number;
  readonly yNorm: number;
  readonly halfLength: number;
  readonly speed: number;
  readonly lift: number;
  readonly flutterAmp: number;
  readonly flutterFreq: number;
  readonly spinSpeed: number;
  readonly offset: number;
  readonly phase: number;
}

interface WindBokeh {
  readonly startXNorm: number;
  readonly yNorm: number;
  readonly radius: number;
  readonly speed: number;
  readonly driftAmp: number;
  readonly shimmerSpeed: number;
  readonly offset: number;
  readonly phase: number;
}

interface SunBeam {
  readonly baseAngle: number;
  readonly lengthRatio: number;
  readonly nearHalfWidth: number;
  readonly farSpread: number;
  readonly breathSpeed: number;
  readonly phase: number;
  readonly weight: number;
}

interface SunHalo {
  readonly progress: number;
  readonly radius: number;
  readonly perpOffset: number;
  readonly fillOpacity: number;
  readonly isRose: boolean;
  readonly phase: number;
}

interface RainSheetBand {
  readonly laneOffset: number;
  readonly halfWidth: number;
  readonly speed: number;
  readonly slant: number;
  readonly verticalReach: number;
  readonly weight: number;
}

interface RainThread {
  readonly isMid: boolean;
  readonly laneNorm: number;
  readonly speed: number;
  readonly length: number;
  readonly slant: number;
  readonly offset: number;
}

interface GroundRipple {
  readonly xNorm: number;
  readonly yInset: number;
  readonly maxRx: number;
  readonly rate: number;
  readonly phaseOffset: number;
  readonly splashLength: number;
}

const PI = Math.PI;
const { sin, cos, tan, floor, min, max, pow, abs, hypot } = Math;

function indices(count: number): number[] {
  return Array.from({ length: count }, (_, i) => i);
}

function seeded(index: number, salt: number): number {
  const raw = sin(index * 127.1 + salt * 311.7) * 43_758.5453123;
  return raw - floor(raw);
}

function weightedX(index: number, salt: number, rightBias = 0.74): number {
  const gate = seeded(index, salt);
  const u = seeded(index, salt + 19.3);
  if (gate < rightBias) {
    return 0.24 + u * 0.74;
  } else {
    return 0.02 + u * 0.22;
  }
}

// Wind: 3 broad background mist ribbons in upper/mid pane (speed: 0.27...0.35)
const mistRibbons: readonly MistRibbon[] = [
  { yNorm: 0.11, lift: 44, thickness: 58, ampPrimary: 16, ampSecondary: 7, speed: 0.31, phase: 0.4, focalWeight: 1.0 },
  { yNorm: 0.25, lift: 56, thickness: 72, ampPrimary: 20, ampSecondary: 8, speed: 0.27, phase: 2.1, focalWeight: 0.94 },
  { yNorm: 0.41, lift: 48, thickness: 56, ampPrimary: 16, ampSecondary: 7, speed: 0.35, phase: 3.8, focalWeight: 0.78 },
];

// Wind: 9 slender, silky tapered S-curve wind streams (maxWidth: 3.2...6.8 pt; speed: 84...122 pt/s)
const slipstreams: readonly Slipstream[] = indices(9).map((i) => {
  const yBands = [0.08, 0.14, 0.2, 0.27, 0.34, 0.41, 0.48, 0.55, 0.62];
  const yNorm = yBands[i]!;
  const inReadingBand = yNorm >= 0.42;
  const rawOffset = (i + 0.15 + seeded(i, 6) * 0.7) / 9.0;
  return {
    yNorm,
    length: 240.0 + seeded(i, 1) * 170.0,
    maxWidth: 3.2 + seeded(i, 2) * 3.6,
    speed: 84.0 + seeded(i, 3) * 38.0,
    lift: 22.0 + seeded(i, 4) * 26.0,
    waveAmp: 8.5 + seeded(i, 5) * 10.0,
    offset: rawOffset - floor(rawOffset),
    phase: seeded(i, 7) * PI * 2,
    readingSoftener: inReadingBand ? 0.52 : 1.0,
  };
});

// Wind: 4 soft behind-glass botanical leaves (halfLength: 8.2...11.2; speed: 44...64 pt/s)
const windLeaves: readonly WindLeaf[] = indices(4).map((i) => {
  const yBands = [0.13, 0.25, 0.38, 0.54];
  const startXNorm = i === 0 ? 0.26 : 0.34 + seeded(i, 10) * 0.28;
  const rawOffset = (i + 0.15 + seeded(i, 17) * 0.7) / 4.0;
  return {
    isSamara: i % 2 === 1,
    startXNorm,
    yNorm: yBands[i]!,
    halfLength: 8.2 + seeded(i, 11) * 3.0,
    speed: 44.0 + seeded(i, 12) * 20.0,
    lift: 22.0 + seeded(i, 13) * 24.0,
    flutterAmp: 8.0 + seeded(i, 14) * 8.0,
    flutterFreq: 0.58 + seeded(i, 15) * 0.26,
    spinSpeed: 1.05 + seeded(i, 16) * 0.37,
    offset: rawOffset - floor(rawOffset),
    phase: seeded(i, 18) * PI * 2,
  };
});

// Wind: 8 subtle soft air motes (radius: 2.0...4.2; speed: 54...80 pt/s)
const windBokehs: readonly WindBokeh[] = indices(8).map((i) => {
  const yBands = [0.1, 0.17, 0.25, 0.33, 0.42, 0.51, 0.61, 0.72];
  const startXNorm = 0.24 + seeded(i, 21) * 0.44;
  const rawOffset = (i + 0.15 + seeded(i, 27) * 0.7) / 8.0;
  return {
    startXNorm,
    yNorm: yBands[i]!,
    radius: 2.0 + seeded(i, 23) * 2.2,
    speed: 54.0 + seeded(i, 24) * 26.0,
    driftAmp: 6.0 + seeded(i, 25) * 9.0,
    shimmerSpeed: 0.48 + seeded(i, 26) * 0.34,
    offset: rawOffset - floor(rawOffset),
    phase: seeded(i, 28) * PI * 2,
  };
});

// Sun: 5 wide behind-glass sunBeams (lengthRatio: 0.46...0.72; breathSpeed: 0.22...0.32)
const sunBeams: readonly SunBeam[] = [
  { baseAngle: 2.04, lengthRatio: 0.46, nearHalfWidth: 16, farSpread: 0.052, breathSpeed: 0.22, phase: 0.2, weight: 0.86 },
  { baseAngle: 2.2, lengthRatio: 0.58, nearHalfWidth: 20, farSpread: 0.062, breathSpeed: 0.28, phase: 1.4, weight: 0.96 },
  { baseAngle: 2.36, lengthRatio: 0.72, nearHalfWidth: 24, farSpread: 0.07, breathSpeed: 0.24, phase: 2.7, weight: 1.0 },
  { baseAngle: 2.52, lengthRatio: 0.64, nearHalfWidth: 19, farSpread: 0.06, breathSpeed: 0.32, phase: 4.0, weight: 0.9 },
  { baseAngle: 2.68, lengthRatio: 0.5, nearHalfWidth: 16, farSpread: 0.05, breathSpeed: 0.26, phase: 5.3, weight: 0.82 },
];

// Sun: 3 faint ringless bokeh halos (fillOpacity: 0.020...0.028)
const sunHalos: readonly SunHalo[] = [
  { progress: 0.3, radius: 24, perpOffset: -4.0, fillOpacity: 0.028, isRose: false, phase: 0.5 },
  { progress: 0.56, radius: 38, perpOffset: 5.0, fillOpacity: 0.024, isRose: true, phase: 1.9 },
  { progress: 0.82, radius: 52, perpOffset: -3.5, fillOpacity: 0.02, isRose: false, phase: 3.4 },
];

// Rain: 3 broad slanted exterior rain-sheet mist bands (speed: 52...72 pt/s)
const rainSheetBands: readonly RainSheetBand[] = [
  { laneOffset: 0.12, halfWidth: 96, speed: 52.0, slant: (9.4 * PI) / 180.0, verticalReach: 0.82, weight: 1.0 },
  { laneOffset: 0.47, halfWidth: 112, speed: 62.0, slant: (9.8 * PI) / 180.0, verticalReach: 0.88, weight: 0.92 },
  { laneOffset: 0.81, halfWidth: 88, speed: 72.0, slant: (10.2 * PI) / 180.0, verticalReach: 0.78, weight: 0.86 },
];

// Rain: 66 hairline-slender headless linear rain lines (42 far + 24 mid-behind-glass; slantDeg: 9.2...10.4)
const rainThreads: readonly RainThread[] = indices(66).map((i) => {
  const isMid = i >= 42;
  const planeIndex = isMid ? i - 42 : i;
  const planeCount = isMid ? 24 : 42;
  const slantDeg = 9.2 + seeded(i, 41) * 1.2;
  const rawOffset = (planeIndex + 0.15 + seeded(i, 46) * 0.7) / planeCount;
  return {
    isMid,
    laneNorm: weightedX(i, 42, 0.74),
    speed: isMid ? 415.0 + seeded(i, 43) * 80.0 : 320.0 + seeded(i, 43) * 75.0,
    length: isMid ? 46.0 + seeded(i, 44) * 24.0 : 34.0 + seeded(i, 44) * 20.0,
    slant: (slantDeg * PI) / 180.0,
    offset: rawOffset - floor(rawOffset),
  };
});

const farRainThreads = rainThreads.filter((t) => !t.isMid);
const midRainThreads = rainThreads.filter((t) => t.isMid);

// Rain: 14 perspective-foreshortened ground water-impact ripples across wet ground (xNorm: 0.25...0.96; yInset: 3.5...19.5 pt)
const groundRipples: readonly GroundRipple[] = indices(14).map((i) => {
  const slot = (i + 0.15 + seeded(i, 61) * 0.7) / 14.0;
  const yInset = 3.5 + seeded(i, 62) * 16.0;
  const depthT = 1.0 - (yInset - 3.5) / 16.0;
  const maxRx = 16.0 + (0.4 * depthT + 0.6 * seeded(i, 63)) * 18.0;
  const rawPhase = i * 0.61803398875 + seeded(i, 65) * 0.18;
  return {
    xNorm: 0.25 + slot * 0.71,
    yInset,
    maxRx,
    rate: 0.44 + seeded(i, 64) * 0.22,
    phaseOffset: rawPhase - floor(rawPhase),
    splashLength: 4.2 + seeded(i, 66) * 3.4,
  };
});

const splashAngles = [-1.18, -1.57, -1.96];

/** Descriptor tables, exposed for tests. */
export const descriptors = {
  mistRibbons,
  slipstreams,
  windLeaves,
  windBokehs,
  sunBeams,
  sunHalos,
  rainSheetBands,
  rainThreads,
  groundRipples,
} as const;

const unitLeafBody = (() => {
  const p = new CGPath();
  p.move(pt(-1.02, 0.18));
  p.addCurve(pt(1.06, -0.16), pt(-0.42, -0.44), pt(0.46, -0.42));
  p.addCurve(pt(-1.02, 0.18), pt(0.52, 0.34), pt(-0.3, 0.52));
  p.closeSubpath();
  return p;
})();

const unitSamaraBody = (() => {
  const p = new CGPath();
  p.move(pt(-0.95, 0.04));
  p.addCurve(pt(1.08, -0.1), pt(-0.45, -0.34), pt(0.52, -0.36));
  p.addCurve(pt(-0.55, 0.2), pt(0.92, 0.42), pt(0.05, 0.56));
  p.addCurve(pt(-0.95, 0.04), pt(-0.76, 0.25), pt(-0.9, 0.18));
  p.closeSubpath();
  return p;
})();

function fraction(value: number): number {
  return value - floor(value);
}

function rgb(r: number, g: number, b: number, a = 1.0): Color {
  return [r, g, b, a];
}

function white(a: number): Color {
  return [1, 1, 1, a];
}

function stop(value: Color | null, location: number): GradientStop {
  return { color: value, location };
}

function rectPath(r: Rect): CGPath {
  const p = new CGPath();
  p.addRect(r);
  return p;
}

function smoothStep(edge0: number, edge1: number, value: number): number {
  if (!(edge1 > edge0)) return value >= edge1 ? 1.0 : 0.0;
  const t = min(1.0, max(0.0, (value - edge0) / (edge1 - edge0)));
  return t * t * (3.0 - 2.0 * t);
}

/** Attenuates visual presence over the central/lower chat reading and composer zone (x: 0.26...0.78, y: 0.46...1.0). */
function readingComposerWeight(xNorm: number, yNorm: number, minWeight: number): number {
  const xMask = smoothStep(0.19, 0.26, xNorm) * (1.0 - smoothStep(0.78, 0.85, xNorm));
  const yMask = smoothStep(0.39, 0.46, yNorm);
  return 1.0 - (1.0 - minWeight) * (xMask * yMask);
}

/** Subtle interior window-pane top sheen so the frosted glass optically sits in front of the exterior weather. */
function drawGlassSurfaceVeil(ctx: GraphicsContext, size: Size, isDark: boolean): void {
  const w = size.width;
  const veilHeight = size.height * 0.66;
  const veilRect = rectPath(rect(0, 0, w, veilHeight));
  const topAlpha = isDark ? 0.02 : 0.042;
  ctx.fill(
    veilRect,
    linearGradient(
      [
        stop(white(topAlpha), 0.0),
        stop(white(topAlpha * 0.38), 0.38),
        stop(white(topAlpha * 0.1), 0.72),
        stop(null, 1.0),
      ],
      pt(w * 0.5, 0),
      pt(w * 0.5, veilHeight),
    ),
  );
}

// MARK: - 1. .awaiting -> Slender Behind-Glass Breeze

function drawWind(ctx: GraphicsContext, size: Size, time: number, entrance: number, isDark: boolean, glassBoost: number): void {
  const w = size.width;
  const h = size.height;
  const boost = glassBoost;
  const settleLift = (1.0 - entrance) * 6.0;

  drawWindAmbientWash(ctx, size, w, h, isDark, boost);

  // (b) 3 background mistRibbons in a single soft mist pass
  ctx.drawLayer(24, (layer) => {
    drawWindMistRibbons(layer, w, h, time, settleLift, isDark, boost);
  });

  // (c + d) Combined foreground breeze layer: 9 slipstreams + 8 air motes + 4 botanical leaves
  ctx.drawLayer(2.0, (layer) => {
    drawWindSlipstreams(layer, w, h, time, settleLift, isDark, boost);
    drawWindBokehs(layer, w, h, time, isDark, boost);
    drawWindLeaves(layer, w, h, time, settleLift, isDark, boost);
  });

  drawGlassSurfaceVeil(ctx, size, isDark);
}

function drawWindAmbientWash(ctx: GraphicsContext, size: Size, w: number, h: number, isDark: boolean, boost: number): void {
  // (a) Upper-right cool celadon ambient wash
  const washPeak = (isDark ? 0.06 : 0.072) * boost;
  const breezeOrigin = pt(w * 0.84, h * 0.12);
  const breezeRadius = max(w, h) * 0.62;
  const centerColor = isDark ? rgb(0.46, 0.74, 0.72, washPeak) : rgb(0.28, 0.56, 0.6, washPeak);
  const midColor = isDark ? rgb(0.42, 0.68, 0.68, washPeak * 0.44) : rgb(0.32, 0.6, 0.64, washPeak * 0.44);
  const stops = [stop(centerColor, 0.0), stop(midColor, 0.48), stop(null, 1.0)];
  ctx.fill(rectPath(rect(0, 0, size.width, size.height)), radialGradient(stops, breezeOrigin, 0, breezeRadius));
}

function drawWindMistRibbons(
  layer: GraphicsContext,
  w: number,
  h: number,
  time: number,
  settleLift: number,
  isDark: boolean,
  boost: number,
): void {
  const steps = 24;
  const spanStart = -48.0;
  const spanWidth = w + 96.0;

  const ribbonMetrics = (s: number, ribbon: MistRibbon, baseY: number) => {
    const u = s / steps;
    const x = spanStart + u * spanWidth;
    const wave1 = sin(u * PI * 2.1 - time * ribbon.speed + ribbon.phase) * ribbon.ampPrimary;
    const wave2 = cos(u * PI * 3.3 - time * ribbon.speed * 1.35 + ribbon.phase * 1.7) * ribbon.ampSecondary;
    const centerY = baseY - u * ribbon.lift + wave1 + wave2;
    const gust = 0.8 + 0.2 * sin(u * PI * 2.4 - time * ribbon.speed * 1.3 + ribbon.phase);
    const halfBand = 0.5 * ribbon.thickness * (0.38 + 0.62 * sin(u * PI)) * gust;
    return { x, centerY, halfBand };
  };

  for (const ribbon of mistRibbons) {
    const baseY = ribbon.yNorm * h + settleLift;
    const bandPath = new CGPath();
    const corePath = new CGPath();

    for (let s = 0; s <= steps; s += 1) {
      const m = ribbonMetrics(s, ribbon, baseY);
      const coreHalf = m.halfBand * 0.52;
      const outerPt = pt(m.x, m.centerY - m.halfBand);
      const corePt = pt(m.x, m.centerY - coreHalf * 1.12);
      if (s === 0) {
        bandPath.move(outerPt);
        corePath.move(corePt);
      } else {
        bandPath.addLine(outerPt);
        corePath.addLine(corePt);
      }
    }
    for (let s = steps; s >= 0; s -= 1) {
      const m = ribbonMetrics(s, ribbon, baseY);
      const coreHalf = m.halfBand * 0.52;
      bandPath.addLine(pt(m.x, m.centerY + m.halfBand));
      corePath.addLine(pt(m.x, m.centerY + coreHalf * 0.88));
    }
    bandPath.closeSubpath();
    corePath.closeSubpath();

    const fw = ribbon.focalWeight;
    const basePeak = (isDark ? 0.085 : 0.105) * fw * boost;
    const baseColor = (alpha: number): Color =>
      isDark ? rgb(0.64, 0.84, 0.82, alpha) : rgb(0.24, 0.48, 0.53, alpha);
    const gradStart = pt(0, baseY);
    const gradEnd = pt(w, baseY - ribbon.lift);
    const bandStops = [
      stop(baseColor(basePeak * 0.28), 0.0),
      stop(baseColor(basePeak * 0.52), 0.28),
      stop(baseColor(basePeak * 0.78), 0.5),
      stop(baseColor(basePeak), 0.76),
      stop(null, 1.0),
    ];
    layer.fill(bandPath, linearGradient(bandStops, gradStart, gradEnd));

    const whitePeak = (isDark ? 0.048 : 0.17) * fw * boost;
    const coreStops = [
      stop(white(whitePeak * 0.24), 0.0),
      stop(white(whitePeak * 0.48), 0.3),
      stop(white(whitePeak), 0.72),
      stop(null, 1.0),
    ];
    layer.fill(corePath, linearGradient(coreStops, gradStart, gradEnd));
  }
}

function drawWindSlipstreams(
  layer: GraphicsContext,
  w: number,
  h: number,
  time: number,
  settleLift: number,
  isDark: boolean,
  boost: number,
): void {
  const streamSteps = 32;
  for (const stream of slipstreams) {
    const travel = w + stream.length * 1.9;
    const startX = fraction((time * stream.speed) / travel + stream.offset) * travel - stream.length * 0.95;
    const endX = startX + stream.length;
    if (!(endX > -24 && startX < w + 24)) continue;

    const baseY = stream.yNorm * h + sin(time * 0.36 + stream.phase) * 6.0 + settleLift * 0.6;
    const midX = startX + stream.length * 0.5;
    const midY = baseY - stream.lift * 0.5;
    const leftRamp = min(1.0, max(0.0, (midX + 20.0) / max(1.0, w * 0.32)));
    const zoneSoftener = readingComposerWeight(midX / max(1.0, w), midY / max(1.0, h), 0.56);
    const spatialWeight = (0.38 + 0.62 * leftRamp) * min(stream.readingSoftener, zoneSoftener);
    const wavePhase = time * 0.58 + stream.phase;

    const streamMetrics = (step: number) => {
      const progress = step / streamSteps;
      const px = startX + progress * stream.length;
      const primaryWave = sin(progress * PI * 1.85 + wavePhase) * stream.waveAmp;
      const secondaryWave = cos(progress * PI * 3.1 - wavePhase * 0.6) * (stream.waveAmp * 0.28);
      const py = baseY - progress * stream.lift + primaryWave + secondaryWave;

      const dx = stream.length;
      const dPrimary = cos(progress * PI * 1.85 + wavePhase) * (PI * 1.85 * stream.waveAmp);
      const dSecondary = sin(progress * PI * 3.1 - wavePhase * 0.6) * (PI * 3.1 * stream.waveAmp * 0.28);
      const dy = -stream.lift + dPrimary - dSecondary;
      const invLen = 1.0 / max(0.001, hypot(dx, dy));
      const nx = -dy * invLen;
      const ny = dx * invLen;
      // sin(π) is a hair below zero in floating point, and pow() of that is NaN in both languages.
      const halfWidth = 0.5 * stream.maxWidth * pow(max(0, sin(progress * PI)), 1.22);
      return { px, py, nx, ny, halfWidth };
    };

    const poly = new CGPath();
    const innerPoly = new CGPath();

    for (let step = 0; step <= streamSteps; step += 1) {
      const m = streamMetrics(step);
      const upperPt = pt(m.px + m.nx * m.halfWidth, m.py + m.ny * m.halfWidth);
      if (step === 0) {
        poly.move(upperPt);
      } else {
        poly.addLine(upperPt);
      }
      if (!isDark) {
        const innerHalf = 0.45 * m.halfWidth;
        const innerUpperPt = pt(m.px + m.nx * innerHalf, m.py + m.ny * innerHalf);
        if (step === 0) {
          innerPoly.move(innerUpperPt);
        } else {
          innerPoly.addLine(innerUpperPt);
        }
      }
    }
    for (let step = streamSteps; step >= 0; step -= 1) {
      const m = streamMetrics(step);
      poly.addLine(pt(m.px - m.nx * m.halfWidth, m.py - m.ny * m.halfWidth));
      if (!isDark) {
        const innerHalf = 0.45 * m.halfWidth;
        innerPoly.addLine(pt(m.px - m.nx * innerHalf, m.py - m.ny * innerHalf));
      }
    }
    poly.closeSubpath();

    const tintColor = isDark
      ? rgb(0.62, 0.86, 0.83, 0.15 * spatialWeight * boost)
      : rgb(0.2, 0.45, 0.52, 0.13 * spatialWeight * boost);
    const coreColor = isDark
      ? rgb(0.88, 0.98, 0.96, 0.26 * spatialWeight * boost)
      : rgb(0.2, 0.45, 0.52, 0.22 * spatialWeight * boost);

    const gradStart = pt(startX, baseY);
    const gradEnd = pt(endX, baseY - stream.lift);
    const polyStops = [
      stop(null, 0.0),
      stop(tintColor, 0.24),
      stop(coreColor, 0.54),
      stop(tintColor, 0.82),
      stop(null, 1.0),
    ];
    layer.fill(poly, linearGradient(polyStops, gradStart, gradEnd));

    if (!isDark) {
      innerPoly.closeSubpath();
      const innerPeak = 0.3 * spatialWeight * boost;
      const innerStops = [
        stop(null, 0.0),
        stop(white(innerPeak * 0.55), 0.24),
        stop(white(innerPeak), 0.54),
        stop(white(innerPeak * 0.55), 0.82),
        stop(null, 1.0),
      ];
      layer.fill(innerPoly, linearGradient(innerStops, gradStart, gradEnd));
    }
  }
}

function drawWindBokehs(layer: GraphicsContext, w: number, h: number, time: number, isDark: boolean, boost: number): void {
  for (const bokeh of windBokehs) {
    const startX = bokeh.startXNorm * w;
    const span = w + 42.0 - startX;
    const u = fraction((time * bokeh.speed) / max(140.0, span) + bokeh.offset);
    const x = startX + u * span;
    const y = bokeh.yNorm * h - u * 24.0 + sin(time * 0.48 + bokeh.phase) * bokeh.driftAmp;
    const edgeFade = min(1.0, min(u / 0.16, (1.0 - u) / 0.14));
    const shimmer = (0.64 + 0.36 * sin(time * bokeh.shimmerSpeed + bokeh.phase)) * edgeFade;
    const zoneWeight = readingComposerWeight(x / max(1.0, w), y / max(1.0, h), 0.5);
    const weight = shimmer * zoneWeight;
    if (!(weight > 0.02)) continue;

    const r = bokeh.radius;
    const center = pt(x, y);
    const box = rect(x - r, y - r, r * 2.0, r * 2.0);
    const peakAlpha = (isDark ? 0.16 : 0.22) * weight * boost;
    const innerColor = isDark ? rgb(0.86, 0.97, 0.95, peakAlpha) : rgb(0.2, 0.46, 0.53, peakAlpha);
    const midColor = isDark ? rgb(0.66, 0.86, 0.83, peakAlpha * 0.58) : rgb(0.24, 0.5, 0.56, peakAlpha * 0.62);
    const bokehStops = [stop(innerColor, 0.0), stop(midColor, 0.56), stop(null, 1.0)];
    layer.fill(CGPath.ellipse(box), radialGradient(bokehStops, center, 0, r));
  }
}

function drawWindLeaves(
  layer: GraphicsContext,
  w: number,
  h: number,
  time: number,
  settleLift: number,
  isDark: boolean,
  boost: number,
): void {
  for (const leaf of windLeaves) {
    const startX = leaf.startXNorm * w;
    const span = w + 48.0 - startX;
    const u = fraction((time * leaf.speed) / max(160.0, span) + leaf.offset);
    const x = startX + u * span;
    const primaryFlutter = sin(time * leaf.flutterFreq + leaf.phase) * leaf.flutterAmp;
    const secondaryFlutter = sin(time * (leaf.flutterFreq * 1.7) + leaf.phase * 1.4) * 3.0;
    const waveY = primaryFlutter + secondaryFlutter;
    const y = leaf.yNorm * h - u * leaf.lift + waveY + settleLift * 0.5;

    const fadeIn = min(1.0, u / 0.16);
    const fadeOut = min(1.0, (1.0 - u) / 0.12);
    const zoneWeight = readingComposerWeight(x / max(1.0, w), y / max(1.0, h), 0.5);
    const envelope = max(0.0, min(fadeIn, fadeOut)) * zoneWeight;
    if (!(envelope > 0.01)) continue;

    const spinSin = sin(time * (leaf.spinSpeed * 0.52) + leaf.phase) * 0.54;
    const driftCos = cos(u * PI * 2.0 + leaf.phase) * 0.18;
    const heading = -0.32 + spinSin + driftCos;
    const bank = cos(time * leaf.spinSpeed + leaf.phase);
    const minorScale = 0.28 + 0.72 * abs(bank);
    const bodyTransform: Affine = concatAffine(
      concatAffine(translationAffine(x, y), rotationAffine(heading)),
      scaleAffine(leaf.halfLength, leaf.halfLength * minorScale),
    );

    const unitBody = leaf.isSamara ? unitSamaraBody : unitLeafBody;
    const bodyPath = unitBody.copy(bodyTransform);
    const sageAlpha = (isDark ? 0.22 : 0.27) * envelope * boost;
    const sageFill = isDark ? rgb(0.54, 0.76, 0.65, sageAlpha) : rgb(0.28, 0.52, 0.4, sageAlpha);

    layer.fill(bodyPath, color(sageFill));
  }
}

// MARK: - 2. .done -> Quiet Behind-Glass Sunlight

function drawSun(ctx: GraphicsContext, size: Size, time: number, entrance: number, isDark: boolean, glassBoost: number): void {
  const w = size.width;
  const h = size.height;
  const sunBoost = 1.0 + 0.24 * (glassBoost - 1.0);
  const ox = w * 0.9;
  const oy = -h * 0.04 + (1.0 - entrance) * 10.0;
  const origin = pt(ox, oy);
  const endRadius = max(w, h) * 0.6;
  const breath = 1.0 + 0.028 * sin(time * 0.28);
  const fullWindow = rectPath(rect(0, 0, size.width, size.height));

  // (a) Soft corner radial warmth scaled gently by sunBoost
  ctx.fill(
    fullWindow,
    radialGradient(
      isDark
        ? [
            stop(rgb(1.0, 0.83, 0.54, 0.095 * sunBoost), 0.0),
            stop(rgb(0.98, 0.75, 0.42, 0.05 * sunBoost), 0.32),
            stop(rgb(0.96, 0.68, 0.36, 0.022 * sunBoost), 0.62),
            stop(null, 1.0),
          ]
        : [
            stop(rgb(1.0, 0.76, 0.32, 0.105 * sunBoost), 0.0),
            stop(rgb(1.0, 0.8, 0.4, 0.058 * sunBoost), 0.32),
            stop(rgb(1.0, 0.85, 0.48, 0.024 * sunBoost), 0.62),
            stop(null, 1.0),
          ],
      origin,
      0,
      endRadius * breath,
    ),
  );

  // Soft behind-glass source bloom drawn directly with widened radial falloff
  const bloomRadius = 235.0 * breath;
  const bloomRect = rect(ox - bloomRadius, oy - bloomRadius, bloomRadius * 2.0, bloomRadius * 2.0);
  ctx.fill(
    CGPath.ellipse(bloomRect),
    radialGradient(
      isDark
        ? [
            stop(rgb(1.0, 0.95, 0.84, 0.16 * sunBoost), 0.0),
            stop(rgb(1.0, 0.88, 0.64, 0.064 * sunBoost), 0.46),
            stop(null, 1.0),
          ]
        : [
            stop(rgb(1.0, 0.97, 0.88, 0.22 * sunBoost), 0.0),
            stop(rgb(1.0, 0.91, 0.68, 0.088 * sunBoost), 0.46),
            stop(null, 1.0),
          ],
      origin,
      0,
      bloomRadius,
    ),
  );

  // (b + c) 5 wide sunBeams and 3 faint ringless bokeh halos in one soft behind-glass pass
  const diag = hypot(w, h);
  const axisDX = w * 0.52 - ox;
  const axisDY = h * 0.36 - oy;
  const axisLen = max(1.0, hypot(axisDX, axisDY));
  const perpX = -axisDY / axisLen;
  const perpY = axisDX / axisLen;

  ctx.drawLayer(22, (layer) => {
    for (const beam of sunBeams) {
      const phase = beam.phase;
      const angle = beam.baseAngle + sin(time * 0.22 + phase) * 0.016;
      const pulse = 0.88 + 0.12 * sin(time * beam.breathSpeed + phase * 1.3);
      const length = beam.lengthRatio * diag * (0.95 + 0.05 * entrance);

      const ux = cos(angle);
      const uy = sin(angle);
      const nx = -uy;
      const ny = ux;

      const nearHalf = beam.nearHalfWidth;
      const farHalf = nearHalf + sin(beam.farSpread) * length;

      const wedge = new CGPath();
      wedge.move(pt(ox + nx * nearHalf, oy + ny * nearHalf));
      wedge.addLine(pt(ox + ux * length + nx * farHalf, oy + uy * length + ny * farHalf));
      wedge.addLine(pt(ox + ux * length - nx * farHalf, oy + uy * length - ny * farHalf));
      wedge.addLine(pt(ox - nx * nearHalf, oy - ny * nearHalf));
      wedge.closeSubpath();

      const peak = (isDark ? 0.095 : 0.135) * beam.weight * pulse * sunBoost;
      const originColor = isDark ? rgb(1.0, 0.94, 0.82, peak * 0.68) : rgb(1.0, 0.86, 0.48, peak * 0.72);
      const headColor = isDark ? rgb(1.0, 0.94, 0.82, peak) : rgb(0.99, 0.78, 0.3, peak);
      const midColor = isDark ? rgb(1.0, 0.85, 0.56, peak * 0.4) : rgb(0.99, 0.74, 0.24, peak * 0.46);
      const tailColor = isDark ? rgb(0.98, 0.76, 0.44, peak * 0.1) : rgb(0.98, 0.7, 0.22, peak * 0.12);

      layer.fill(
        wedge,
        linearGradient(
          [
            stop(originColor, 0.0),
            stop(headColor, 0.14),
            stop(midColor, 0.44),
            stop(tailColor, 0.74),
            stop(null, 1.0),
          ],
          origin,
          pt(ox + ux * length, oy + uy * length),
        ),
      );
    }

    for (const halo of sunHalos) {
      const drift = sin(time * 0.22 + halo.phase) * 3.5;
      const cx = ox + axisDX * halo.progress + perpX * (halo.perpOffset + drift);
      const cy = oy + axisDY * halo.progress + perpY * (halo.perpOffset + drift);
      const zoneWeight = readingComposerWeight(cx / max(1.0, w), cy / max(1.0, h), 0.35);
      const fillAlpha = halo.fillOpacity * zoneWeight * sunBoost;
      const r = halo.radius;
      const box = rect(cx - r, cy - r, r * 2.0, r * 2.0);

      const tint = (alpha: number): Color => {
        if (halo.isRose) {
          return isDark ? rgb(1.0, 0.82, 0.84, alpha) : rgb(0.94, 0.66, 0.7, alpha);
        } else {
          return isDark ? rgb(1.0, 0.9, 0.68, alpha) : rgb(0.98, 0.76, 0.34, alpha);
        }
      };

      layer.fill(
        CGPath.ellipse(box),
        radialGradient(
          [stop(tint(fillAlpha), 0.0), stop(tint(fillAlpha * 0.7), 0.64), stop(null, 1.0)],
          pt(cx, cy),
          0,
          r,
        ),
      );
    }
  });

  drawGlassSurfaceVeil(ctx, size, isDark);
}

// MARK: - 3. .failed -> Slender Behind-Glass Rain & Wet Ground

function drawRain(ctx: GraphicsContext, size: Size, time: number, entrance: number, isDark: boolean, glassBoost: number): void {
  const w = size.width;
  const h = size.height;
  const boost = glassBoost;
  const settleOffset = (1.0 - entrance) * 4.0;

  // (a) Upper rainy-sky wash with smooth asymptotic fade
  const washHeight = h * 0.58;
  const washPeak = (isDark ? 0.105 : 0.118) * boost;
  const washRect = rectPath(rect(0, 0, w, washHeight));
  ctx.fill(
    washRect,
    linearGradient(
      isDark
        ? [
            stop(rgb(0.38, 0.54, 0.72, washPeak), 0.0),
            stop(rgb(0.36, 0.52, 0.7, washPeak * 0.4), 0.4),
            stop(rgb(0.36, 0.52, 0.7, washPeak * 0.1), 0.74),
            stop(null, 1.0),
          ]
        : [
            stop(rgb(0.24, 0.39, 0.56, washPeak), 0.0),
            stop(rgb(0.32, 0.48, 0.64, washPeak * 0.4), 0.4),
            stop(rgb(0.32, 0.48, 0.64, washPeak * 0.1), 0.74),
            stop(null, 1.0),
          ],
      pt(w * 0.6, 0),
      pt(w * 0.6, washHeight),
    ),
  );

  // (a-2 + c) Combined background rain-sheet mist bands + wet-ground mist reflection
  const groundPeak = (isDark ? 0.078 : 0.088) * boost;
  const groundTint = (alpha: number): Color =>
    isDark ? rgb(0.56, 0.74, 0.92, alpha) : rgb(0.22, 0.38, 0.56, alpha);
  ctx.drawLayer(19, (layer) => {
    const sheetSpan = w + 360.0;
    for (const sheet of rainSheetBands) {
      const drift = fraction((time * sheet.speed) / sheetSpan + sheet.laneOffset);
      const topX = w + 180.0 - drift * sheetSpan;
      const topY = -36.0 + settleOffset;
      const reachY = h * sheet.verticalReach;
      const botX = topX - (reachY - topY) * tan(sheet.slant);
      const midX = 0.5 * (topX + botX);

      const edgeEnvelope = min(1.0, min(drift / 0.14, (1.0 - drift) / 0.14));
      const zoneWeight = readingComposerWeight(midX / max(1.0, w), 0.52, 0.38);
      const peakAlpha = (isDark ? 0.062 : 0.075) * sheet.weight * edgeEnvelope * zoneWeight * boost;
      if (!(peakAlpha > 0.003)) continue;

      const nx = cos(sheet.slant) * sheet.halfWidth;
      const ny = sin(sheet.slant) * sheet.halfWidth;

      const band = new CGPath();
      band.move(pt(topX - nx, topY - ny));
      band.addLine(pt(topX + nx, topY + ny));
      band.addLine(pt(botX + nx, reachY + ny));
      band.addLine(pt(botX - nx, reachY - ny));
      band.closeSubpath();

      const sheetColor = (alpha: number): Color =>
        isDark ? rgb(0.58, 0.74, 0.9, alpha) : rgb(0.26, 0.42, 0.58, alpha);

      layer.fill(
        band,
        linearGradient(
          [
            stop(sheetColor(peakAlpha * 0.52), 0.0),
            stop(sheetColor(peakAlpha), 0.24),
            stop(sheetColor(peakAlpha * 0.46), 0.62),
            stop(null, 1.0),
          ],
          pt(topX, topY),
          pt(botX, reachY),
        ),
      );
    }

    const puddleRect = rect(w * 0.18, h * 0.88, w * 0.86, h * 0.22);
    layer.fill(
      CGPath.ellipse(puddleRect),
      linearGradient(
        [
          stop(null, 0.0),
          stop(groundTint(groundPeak * 0.34), 0.36),
          stop(groundTint(groundPeak), 0.62),
          stop(groundTint(groundPeak), 1.0),
        ],
        pt(w * 0.61, h * 0.88),
        pt(w * 0.61, h * 1.02),
      ),
    );
  });

  // (b) 66 hairline-slender headless linear rain lines across far and mid-behind-glass planes
  drawRainThreadPlane(ctx, size, time, isDark, farRainThreads, false, 1.25, (isDark ? 0.26 : 0.32) * (0.68 / 1.25) * boost);
  drawRainThreadPlane(ctx, size, time, isDark, midRainThreads, true, 1.08, (isDark ? 0.36 : 0.44) * (0.88 / 1.08) * boost);

  // (d) 14 perspective-foreshortened ground water-impact ripples & micro-splash mist ticks
  drawGroundRipples(ctx, size, time, isDark, boost);

  drawGlassSurfaceVeil(ctx, size, isDark);
}

function drawRainThreadPlane(
  ctx: GraphicsContext,
  size: Size,
  time: number,
  isDark: boolean,
  threads: readonly RainThread[],
  isMidPlane: boolean,
  lineWidth: number,
  basePeakAlpha: number,
): void {
  if (!(basePeakAlpha > 0.004)) return;
  const w = size.width;
  const h = size.height;
  const margin = 48.0;
  const travelY = h + margin * 2.0;
  const strokeStyle: StrokeStyle = { lineWidth, lineCap: "round" };
  const highlightStrokeStyle: StrokeStyle = { lineWidth: 0.68, lineCap: "round" };

  const threadColor = (a: number): Color => (isDark ? rgb(0.72, 0.86, 0.98, a) : rgb(0.2, 0.36, 0.54, a));
  const threadGradient = [
    stop(null, 0.0),
    stop(threadColor(basePeakAlpha * 0.42), 0.24),
    stop(threadColor(basePeakAlpha), 0.64),
    stop(threadColor(basePeakAlpha * 0.52), 0.9),
    stop(null, 1.0),
  ];
  const highlightPeak = basePeakAlpha * 0.62;
  const highlightGradient =
    isMidPlane && !isDark
      ? [
          stop(null, 0.0),
          stop(white(highlightPeak * 0.42), 0.24),
          stop(white(highlightPeak), 0.64),
          stop(white(highlightPeak * 0.52), 0.9),
          stop(null, 1.0),
        ]
      : null;

  for (const thread of threads) {
    const tanSlant = tan(thread.slant);
    const driftSpan = tanSlant * travelY;
    const spawnWidth = w + driftSpan + margin * 2.0;
    const progress = fraction((time * thread.speed) / travelY + thread.offset);
    const midY = progress * travelY - margin;
    const midX = thread.laneNorm * spawnWidth - margin - (midY + margin) * tanSlant;
    if (!(midX > -48 && midX < w + 48 && midY > -48 && midY < h + 48)) continue;

    const xNorm = midX / max(1.0, w);
    const yNorm = midY / max(1.0, h);

    // Soften across central prose + composer box (x: 0.25...0.78, y: 0.36...0.91 -> minWeight: 0.42),
    // while keeping open upper glass, outer right pane, and bottom ground impact crisp
    const proseX = smoothStep(0.19, 0.25, xNorm) * (1.0 - smoothStep(0.78, 0.84, xNorm));
    const proseY = smoothStep(0.29, 0.36, yNorm) * (1.0 - smoothStep(0.91, 0.96, yNorm));
    const proseFactor = 1.0 - (1.0 - 0.42) * (proseX * proseY);

    const alpha = basePeakAlpha * proseFactor;
    if (!(alpha > 0.004)) continue;

    const ux = -sin(thread.slant);
    const uy = cos(thread.slant);
    const halfLen = thread.length * 0.5;
    const startPt = pt(midX - ux * halfLen, midY - uy * halfLen);
    const endPt = pt(midX + ux * halfLen, midY + uy * halfLen);

    const threadCtx = ctx.copy();
    threadCtx.opacity *= proseFactor;
    threadCtx.stroke(linePath(startPt, endPt), linearGradient(threadGradient, startPt, endPt), strokeStyle);

    if (highlightGradient) {
      const highlightStart = pt(startPt.x + 0.6, startPt.y);
      const highlightEnd = pt(endPt.x + 0.6, endPt.y);
      threadCtx.stroke(
        linePath(highlightStart, highlightEnd),
        linearGradient(highlightGradient, highlightStart, highlightEnd),
        highlightStrokeStyle,
      );
    }
  }
}

function drawGroundRipples(ctx: GraphicsContext, size: Size, time: number, isDark: boolean, boost: number): void {
  const w = size.width;
  const h = size.height;
  const primaryStyle: StrokeStyle = { lineWidth: 0.92 };
  const echoStyle: StrokeStyle = { lineWidth: 0.72 };
  const splashStyle: StrokeStyle = { lineWidth: 0.82, lineCap: "round" };

  const basePrimary = (isDark ? 0.34 : 0.38) * 0.66 * boost;
  const ringColor = (a: number): Color => (isDark ? rgb(0.82, 0.92, 1.0, a) : rgb(0.2, 0.37, 0.55, a));
  // Fade left/right tips to clear so grazing-angle water rings read as delicate front/back specular arcs, never closed O-rings
  const arcGrad = [
    stop(null, 0.0),
    stop(ringColor(basePrimary * 0.72), 0.2),
    stop(ringColor(basePrimary), 0.5),
    stop(ringColor(basePrimary * 0.72), 0.8),
    stop(null, 1.0),
  ];
  const baseRim = basePrimary * 0.68;
  const rimGrad = !isDark
    ? [
        stop(null, 0.0),
        stop(white(baseRim * 0.7), 0.22),
        stop(white(baseRim), 0.5),
        stop(white(baseRim * 0.7), 0.78),
        stop(null, 1.0),
      ]
    : null;
  const baseEcho = basePrimary * 0.5;
  const echoGrad = [stop(null, 0.0), stop(ringColor(baseEcho), 0.5), stop(null, 1.0)];

  const baseTick = (isDark ? 0.38 : 0.42) * 0.66 * boost;
  const glintGrad = [
    stop(isDark ? white(baseTick * 0.72) : rgb(0.22, 0.4, 0.58, baseTick * 0.65), 0.0),
    stop(null, 1.0),
  ];
  const tickColor = (a: number): Color => (isDark ? rgb(0.86, 0.94, 1.0, a) : rgb(0.2, 0.37, 0.55, a));
  const tickGrad = [stop(tickColor(baseTick), 0.0), stop(tickColor(baseTick * 0.48), 0.54), stop(null, 1.0)];

  for (const ripple of groundRipples) {
    const rawCycle = fraction(time * ripple.rate + ripple.phaseOffset);
    // Active for 56% of cycle so ~7-8 organic splashes bloom asynchronously instead of a static row
    if (!(rawCycle < 0.56)) continue;
    const p = rawCycle / 0.56;
    const cx = ripple.xNorm * w;
    const cy = h - ripple.yInset;

    const rx = ripple.maxRx * (0.08 + 0.92 * pow(p, 0.68));
    const ry = rx * 0.115;
    const fade = smoothStep(0.0, 0.1, p) * pow(1.0 - p, 1.75);
    const primaryAlpha = basePrimary * fade;

    if (primaryAlpha > 0.004) {
      const ringCtx = ctx.copy();
      ringCtx.opacity *= fade;

      const primaryRect = rect(cx - rx, cy - ry, rx * 2.0, ry * 2.0);
      ringCtx.stroke(
        CGPath.ellipse(primaryRect),
        linearGradient(arcGrad, pt(cx - rx, cy), pt(cx + rx, cy)),
        primaryStyle,
      );

      if (rimGrad) {
        const rimRect = rect(primaryRect.x, primaryRect.y - 0.4, primaryRect.width, primaryRect.height);
        ringCtx.stroke(
          CGPath.ellipse(rimRect),
          linearGradient(rimGrad, pt(cx - rx, cy), pt(cx + rx, cy)),
          echoStyle,
        );
      }

      if (p > 0.18) {
        const echoRamp = smoothStep(0.18, 0.28, p);
        const echoAlpha = primaryAlpha * 0.5 * echoRamp;
        if (echoAlpha > 0.004) {
          const echoCtx = ringCtx.copy();
          echoCtx.opacity *= echoRamp;
          const echoRx = 0.5 * rx;
          const echoRy = echoRx * 0.115;
          echoCtx.stroke(
            CGPath.ellipse(rect(cx - echoRx, cy - echoRy, echoRx * 2.0, echoRy * 2.0)),
            linearGradient(echoGrad, pt(cx - echoRx, cy), pt(cx + echoRx, cy)),
            echoStyle,
          );
        }
      }
    }

    // Brief wet-surface impact glint + fine upward rebound spray at initial contact (p < 0.22)
    if (p < 0.22) {
      const splashProgress = p / 0.22;
      const splashEnvelope = sin(splashProgress * PI);
      const tickAlpha = baseTick * splashEnvelope;
      if (tickAlpha > 0.004) {
        const splashCtx = ctx.copy();
        splashCtx.opacity *= splashEnvelope;

        const glintRx = 5.5 * (0.5 + 0.5 * splashProgress);
        const glintRy = 1.15;
        splashCtx.fill(
          CGPath.ellipse(rect(cx - glintRx, cy - glintRy, glintRx * 2.0, glintRy * 2.0)),
          radialGradient(glintGrad, pt(cx, cy), 0, glintRx),
        );

        const baseLift = splashProgress * 1.6;
        const activeLen = ripple.splashLength * (0.45 + 0.55 * sin(min(1.0, splashProgress * 1.35) * PI * 0.5));

        splashAngles.forEach((theta, idx) => {
          const lenScale = idx === 1 ? 1.18 : 0.88;
          const dx = cos(theta);
          const dy = sin(theta);
          const startPt = pt(cx + dx * baseLift, cy + dy * baseLift);
          const endPt = pt(cx + dx * (baseLift + activeLen * lenScale), cy + dy * (baseLift + activeLen * lenScale));
          splashCtx.stroke(linePath(startPt, endPt), linearGradient(tickGrad, startPt, endPt), splashStyle);
        });
      }
    }
  }
}

function linePath(a: Point, b: Point): CGPath {
  const p = new CGPath();
  p.move(a);
  p.addLine(b);
  return p;
}

/** Draws WeatherCanvas frames into one canvas. */
export class WeatherCanvasRenderer {
  private readonly pool = new LayerPool();

  constructor(private readonly canvas: HTMLCanvasElement) {}

  /** `body` at `date` (seconds since the reference date). */
  draw(state: WeatherCanvasState, date: number, size: Size, scale: number): void {
    const ctx = beginFrame(this.canvas, size.width, size.height, scale, this.pool);
    if (!ctx) return;
    const level = state.holdsSteady
      ? state.kind === "idle"
        ? 0
        : 1
      : strength(date, state.pulseStart, state.releaseStart);
    if (!(level > 0 && size.width > 0 && size.height > 0)) return;
    ctx.opacity = level;
    const glassBoost = 1.0 + 0.4 * (1.0 - min(1.0, max(0.0, state.backdropOpacity / 0.55)));
    switch (state.kind) {
      case "idle":
        break;
      case "awaiting":
        drawWind(ctx, size, date, level, state.isDark, glassBoost);
        break;
      case "done":
        drawSun(ctx, size, date, level, state.isDark, glassBoost);
        break;
      case "failed":
        drawRain(ctx, size, date, level, state.isDark, glassBoost);
        break;
    }
  }

  dispose(): void {
    this.pool.clear();
  }
}
