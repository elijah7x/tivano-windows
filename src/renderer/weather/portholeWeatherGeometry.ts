// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-07.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
//
// Line-by-line port of Tivano/UI/Common/PortholeWeatherGeometry.swift
// (macOS v3.2.2). Every path, constant and spec is the macOS value.

import { CGPath, pt, rect, rotationAffine, rounded, scaleAffine, type Point, type Rect } from "./coreAnimation";

export interface PortholeClothPath {
  readonly name: string;
  readonly idle: CGPath;
  readonly breeze: readonly CGPath[];
  readonly done: CGPath;
  readonly failed: CGPath;
}

export interface PortholeStarSpec {
  readonly xNorm: number;
  readonly y: number;
  readonly radius: number;
  readonly isMajor: boolean;
  readonly duration: number;
  readonly delay: number;
}

export interface PortholeSmokeSpec {
  readonly path: CGPath;
  readonly driftX: number;
  readonly breezeDriftX: number;
  readonly riseY: number;
  readonly duration: number;
  readonly delay: number;
}

export interface PortholeSunRaySpec {
  readonly baseAngle: number;
  readonly lengthFactor: number;
  readonly spread: number;
  readonly sweepDelta: number;
  readonly duration: number;
  readonly delay: number;
  readonly weight: number;
}

export interface PortholeWindStreakSpec {
  readonly path: CGPath;
  readonly y: number;
  readonly startOffsetNorm: number;
  readonly duration: number;
  readonly delay: number;
  readonly peakOpacity: number;
}

export interface PortholeWindLeafSpec {
  readonly isSamara: boolean;
  readonly scale: number;
  readonly startY: number;
  readonly lift: number;
  readonly duration: number;
  readonly delay: number;
}

export interface PortholeDropletSpec {
  readonly xNorm: number;
  readonly startY: number;
  readonly slideDistance: number;
  readonly radiusX: number;
  readonly radiusY: number;
  readonly duration: number;
  readonly delay: number;
}

export interface PortholeRippleSpec {
  readonly xNorm: number;
  readonly yOffset: number;
  readonly rx: number;
  readonly ry: number;
  readonly duration: number;
  readonly delay: number;
}

// MARK: - SVG Path Parser

const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/;

/** `PortholeWeatherGeometry.path(_:)`: the macOS Scanner-based SVG subset (M L H V C Q Z). */
export function path(data: string): CGPath {
  const result = new CGPath();
  let index = 0;
  const skip = (): void => {
    while (index < data.length && /[\s,]/.test(data[index]!)) index += 1;
  };
  const isAtEnd = (): boolean => {
    skip();
    return index >= data.length;
  };
  const number = (): number => {
    skip();
    const match = NUMBER.exec(data.slice(index));
    if (!match) return 0;
    index += match[0].length;
    return Number.parseFloat(match[0]);
  };
  const scanLetters = (): string | null => {
    skip();
    let end = index;
    while (end < data.length && /[A-Za-z]/.test(data[end]!)) end += 1;
    if (end === index) return null;
    const letters = data.slice(index, end);
    index = end;
    return letters;
  };
  let command = "M";
  let point: Point = pt(0, 0);
  let start: Point = pt(0, 0);
  while (!isAtEnd()) {
    const next = scanLetters();
    if (next) command = next;
    const relative = command === command.toLowerCase();
    const origin = relative ? point : pt(0, 0);
    const pair = (): Point => {
      const x = number() + origin.x;
      const y = number() + origin.y;
      return pt(x, y);
    };
    switch (command.toUpperCase()) {
      case "M":
        point = pair();
        start = point;
        result.move(point);
        command = relative ? "l" : "L";
        break;
      case "L":
        point = pair();
        result.addLine(point);
        break;
      case "H":
        point = pt(number() + origin.x, point.y);
        result.addLine(point);
        break;
      case "V":
        point = pt(point.x, number() + origin.y);
        result.addLine(point);
        break;
      case "C": {
        const a = pair();
        const b = pair();
        const end = pair();
        result.addCurve(end, a, b);
        point = end;
        break;
      }
      case "Q": {
        const control = pair();
        const end = pair();
        result.addQuadCurve(end, control);
        point = end;
        break;
      }
      case "Z":
        result.closeSubpath();
        point = start;
        command = "M";
        break;
      default:
        return result;
    }
  }
  return result;
}

// MARK: - Doll Scale & Coordinate Mapping

/** Scales the restored doll artwork (~82pt native span) to fit cleanly inside a 64pt porthole. */
export const dollScale = 0.54;
export const dollBounds: Rect = rect(0, 0, 268, 128);
export const dollPivot: Point = pt(186, 8.0);

/** Hairline horizon baseline, kept inside the unfeathered band above the 10pt bottom fade. */
export const horizonY = 51.5;
export const horizonTickCount = 57;
export const birdLeftT = 0.425;
export const birdRightT = 0.485;

// MARK: - Restored Weather Doll (Teru-teru-bozu)

export const head = path(
  "M197.927 34.991 C198.016 41.454 192.562 47.142 185.865 47.041 C179.645 46.943 173.846 41.362 174.096 34.940 C174.116 28.487 179.477 23.021 186.094 23.147 C192.498 22.869 198.158 28.637 198.006 34.946 Z",
);

function projectHead(x: number, y: number, z: number, yaw: number, pitch: number): Point {
  const turnedX = x * Math.cos(yaw) + z * Math.sin(yaw);
  const turnedZ = -x * Math.sin(yaw) + z * Math.cos(yaw);
  return pt(186 + 11.8 * turnedX, 35.05 + 11.8 * (y * Math.cos(pitch) + turnedZ * Math.sin(pitch)));
}

function crescent(yaw: number, pitch: number): CGPath {
  const result = new CGPath();
  // Fixed sample topology keeps the highlight gap intact during path interpolation.
  const spans: Array<[number, number, number]> = [
    [0.08, 1.31, 0.9],
    [1.37, 1.52, 0.18],
  ];
  const steps = 18;
  for (const [start, end, width] of spans) {
    const points: Point[] = [];
    for (let i = 0; i <= steps; i += 1) {
      const angle = start + ((end - start) * i) / steps;
      points.push(
        projectHead(0.88 * Math.cos(angle), 0.88 * Math.sin(angle), Math.sqrt(1 - 0.88 * 0.88), yaw, pitch),
      );
    }
    const outer: Point[] = [];
    const inner: Point[] = [];
    for (let i = 0; i < points.length; i += 1) {
      const a = points[Math.max(0, i - 1)]!;
      const b = points[Math.min(steps, i + 1)]!;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const length = Math.max(Math.hypot(dx, dy), 0.0001);
      const halfWidth = (width * Math.pow(Math.max(0, Math.sin((Math.PI * i) / steps)), 0.55)) / 2;
      const p = points[i]!;
      outer.push(pt(p.x - (dy / length) * halfWidth, p.y + (dx / length) * halfWidth));
      inner.push(pt(p.x + (dy / length) * halfWidth, p.y - (dx / length) * halfWidth));
    }
    result.move(outer[0]!);
    for (const p of outer.slice(1)) result.addLine(p);
    for (const p of [...inner].reverse()) result.addLine(p);
    result.closeSubpath();
  }
  return result;
}

function eyeArcs(yaw: number, pitch: number, archOffset: number): CGPath {
  const result = new CGPath();
  const centers = [-0.38, 0.38];
  for (const center of centers) {
    for (let i = 0; i <= 20; i += 1) {
      const t = i / 20;
      const x = center + (t - 0.5) * 0.3;
      const y = 0.08 + archOffset * Math.sin(Math.PI * t);
      const p = projectHead(x, y, Math.sqrt(Math.max(0, 1 - x * x - y * y)), yaw, pitch);
      if (i === 0) result.move(p);
      else result.addLine(p);
    }
  }
  return result;
}

export const headCrescent = crescent(0, 0);
export const eyes = eyeArcs(0, 0, 0.065);

const breezeTurn = [0.8, 1.0, 0.8, 0.6];
export const breezeHeadCrescent: readonly CGPath[] = breezeTurn.map((v) => crescent(0.28 * v, 0.1 * v));
export const breezeEyes: readonly CGPath[] = breezeTurn.map((v) => eyeArcs(0.28 * v, 0.1 * v, 0.055));

/** Lifted head and smiling upward-curved eyes when warm sunlight breaks through. */
export const doneHeadCrescent = crescent(0.08, -0.1);
export const doneEyes = eyeArcs(0.08, -0.1, -0.095);

/** Slightly downcast head and heavy-lidded eyes in fine rain. */
export const failedHeadCrescent = crescent(-0.1, 0.27);
export const failedEyes = eyeArcs(-0.1, 0.27, 0.075);

export const neckGather = path("M181.9 46.7Q186 48.05 190.1 46.7L190 48.4Q186 49.8 182 48.5Z");
export const neckCrease = path("M182.4 47.25Q186 48.5 189.6 47.25");
export const ring = CGPath.ellipse(rect(184.5, 20, 3, 3));
export const breezeRing: readonly CGPath[] = breezeTurn.map(() => ring);
export const tie = path(
  "M182 47.1C184.2 48 187.8 48 190 47.1 M182 48.5Q186 50 190 48.4 M190 48C193 44 197 46 193 49L190 48Q195 52 193 57L190 50 M190 49L188 57",
);

/** Quadratic string path so resting and wind-tugged states share identical curve topology. */
export const string = path("M186 8 Q186 14.5 186 21");
export const breezeStrings: readonly CGPath[] = [
  path("M186 8 Q184.6 14.6 186 21.4"),
  path("M186 8 Q183.9 14.8 186 21.9"),
  path("M186 8 Q184.5 14.6 186 21.5"),
  path("M186 8 Q185.1 14.5 186 21.2"),
];

export const pleats: CGPath = (() => {
  const result = new CGPath();
  for (let i = 0; i < 32; i += 1) {
    const end = 163 + i * 1.59;
    const start = 182.3 + i * 0.24;
    const p = new CGPath();
    p.move(pt(start, 51.5));
    p.addCurve(
      pt(end, 84 + Math.sin(i * 0.55) * 2.6),
      pt(start + (end - start) * 0.22, 61),
      pt(end + (186 - end) * 0.16, 77),
    );
    result.addPath(p);
  }
  return result;
})();

export const cloth: readonly PortholeClothPath[] = [
  {
    name: "body",
    idle: path(
      "M182 47 C179 51 175.5 57.5 171.5 64 C166.5 71 161 78 158 81.5 C159.5 85.5 163.5 88 167.5 88 C170 88 171.5 85.5 173.5 85.5 C176 85.5 178 90.5 182.5 90.5 C186.5 90.5 188.5 87.5 190.5 87.5 C193.5 87.5 196 90 200 89.5 C204.5 89 204 84.5 207 84.5 C209.5 84.5 214.5 86.5 217.5 83 C218.5 82 219 80 218 79 C212 72.5 204 65.5 199 59.5 C194 54 192.5 49.5 190 47 C187.5 47.6 184.5 47.6 182 47 Z",
    ),
    breeze: [
      path(
        "M181.964 46.977 C179 51 176 57.5 172 64 C168 71.5 163 78.5 160.5 82.5 C162.5 86.5 166.5 89 170.5 89 C173 89 174.5 86.5 176.5 86.5 C179 86.5 182 91.5 186.5 91.5 C190.5 91 192 87 194.5 87 C198 86.5 201.5 88 206 87 C210.5 86 209 82 212 82 C215 81.5 221 82.5 223.5 79.5 C224 79 224 77 223 76 C214.5 71 205.5 65 199.5 59.5 C194.5 54 192.5 49.5 190.085 46.938 C187.597 47.6 184.46 47.6 181.918 47.078 Z",
      ),
      path(
        "M181.964 46.977 C179 51 176 57.5 172.5 64 C168.5 71 164 78 161.5 81 C163.5 85.5 167.5 88 172 88.5 C174.5 88.5 175.5 86 177.5 86.5 C180 86.5 183.5 92.5 188.5 92.5 C192.5 92.5 193.5 88.5 196 88.5 C200 88 203.5 90 208.5 88.5 C213 87 211 83 214 82.5 C217.5 81.5 224 82.5 226 79 C226.5 78 226 76 225 75.5 C216 71 206 65 199.5 59.5 C194.5 54 192.5 49.5 190.085 46.938 C187.597 47.6 184.46 47.6 181.918 47.078 Z",
      ),
      path(
        "M181.964 46.977 C179 51 176 57.5 172 64 C168 70.5 163 77 160.5 80.5 C162.5 84.5 166.5 86.5 170.5 86.5 C173 87 174.5 84.5 176.5 84.5 C179 85 182 90 186.5 91 C190.5 91 192 87.5 194.5 87.5 C198 87.5 201.5 90 206 89.5 C210.5 88.5 209 84.5 212 84 C215 83.5 221 85 223.5 81.5 C224 80.5 224 78.5 223 77.5 C214.5 72 205.5 65.5 199.5 59.5 C194.5 54 192.5 49.5 190.085 46.938 C187.597 47.6 184.46 47.6 181.918 47.078 Z",
      ),
      path(
        "M181.964 46.977 C179 51 176 57.5 171.5 64 C167 71 162 78 159 81.5 C161 85.5 165 87.5 169 87.5 C171.5 87 173 84.5 175 84.5 C177.5 84.5 180 89.5 184.5 89.5 C188.5 89.5 190 86 192.5 86 C195.5 86 198.5 88 203 88 C207.5 87.5 206.5 83.5 209.5 83.5 C212.5 83.5 217.5 85.5 220.5 82 C221.5 81.5 221.5 79.5 220.5 78.5 C213.5 72 205 65 199 59.5 C194.5 54 192.5 49.5 190.085 46.938 C187.597 47.6 184.46 47.6 181.918 47.078 Z",
      ),
    ],
    done: path(
      "M182 47 C179 51 175.5 57.5 171.5 64 C167 70.5 162 77 159.5 80.5 C161.5 84 165 86 169.5 86 C172 86 173 84 175 84 C177.5 84 180.5 89 185 89 C189 88.5 190 85 192.5 85 C195.5 84.5 198.5 86 202.5 85.5 C206.5 84.5 205.5 81 208.5 80.5 C211 80 216 81 219 78 C220 77.5 220 75.5 219 75 C212.5 70.5 204.5 64.5 199 59 C194.5 54 192.5 49.5 190 47 C187.5 47.6 184.5 47.6 182 47 Z",
    ),
    failed: path(
      "M182 47 C179 51 176.5 58 173.5 64.5 C171 72.5 168.5 80.5 167 84.5 C169 89 172 90.5 174.5 90.5 C176.5 90.5 177 89 178.5 89 C180 89.5 181.5 90.5 184.5 90.5 C187 90.5 188 90.5 189.5 90.5 C191 90.5 192.5 90.5 195 90.5 C198 90.5 198 88 200 88 C202 88 204.5 90.5 207.5 86 C208.5 85.5 209.5 82.5 209 81.5 C206.5 74 201.5 66 197.5 60 C194 54 192.5 49.5 190 47 C187.5 47.6 184.5 47.6 182 47 Z",
    ),
  },
  {
    name: "fold1",
    idle: path("M183 49 C181.5 58 175 74.5 173.5 85.5"),
    breeze: [
      path("M183 49 C181.5 58 177 75 176.5 86.5"),
      path("M183 49 C181.5 58 177.5 75 178 86.5"),
      path("M183 49 C181.5 58 177 74.5 176.5 84.5"),
      path("M183 49 C181.5 58 176 74 175 84.5"),
    ],
    done: path("M183 49 C181.5 58 176 74 175.5 84"),
    failed: path("M183 49 C182 58 178 76.5 178.5 88.8"),
  },
  {
    name: "fold2",
    idle: path("M185.5 49 C186 61.5 189.5 78.5 190.5 87.5"),
    breeze: [
      path("M185.557 48.94 C186.5 61.5 192 78 194.5 87"),
      path("M185.557 48.94 C186.5 61.5 193 79 196 88.5"),
      path("M185.557 48.94 C186.5 61.5 192 78.5 194.5 87.5"),
      path("M185.557 48.94 C186 61.5 191 77.5 192.5 86"),
    ],
    done: path("M185.5 49 C186 61 191 77 192.5 85"),
    failed: path("M185.5 49 C186 62 189 81 189.5 90.5"),
  },
  {
    name: "fold3",
    idle: path("M188 49 C191 60 203 75.5 207 84.5"),
    breeze: [
      path("M188.118 48.945 C191.5 60 206 74 212 81.5"),
      path("M188.118 48.945 C192 60 207 74.5 214.5 82.3"),
      path("M188.118 48.945 C191.5 60 206 75 212 84"),
      path("M188.118 48.945 C191.5 60 204.5 74.5 209.5 83.5"),
    ],
    done: path("M188 49 C191.5 60 204 73.5 208.5 80.5"),
    failed: path("M188 49 C190.5 60.5 199 77.5 200.5 88"),
  },
  {
    name: "hatch1",
    idle: path("M188 76 L191 73 M190 75 L193 72.5 M192.5 74.5 L195 72 M194 74 L197 71"),
    breeze: [
      path("M190 76 L193 73 M192 75 L195 72 M194.5 74.5 L197 71.5 M196.5 73.5 L198.5 70.5"),
      path("M191 76.5 L194 73.5 M193 75.5 L196 72.5 M195.5 75 L197.5 72 M197 74 L199.5 71"),
      path("M190 76 L193 73 M192 75.5 L195 72.5 M194.5 75 L197 72 M196.5 74 L198.5 71"),
      path("M189 75 L192 72.5 M191 74.5 L194 72 M193.5 74 L196 71.5 M195.5 73.5 L198 71"),
    ],
    done: path("M189 75 L192 72 M191 74 L194 71.5 M193 73.5 L195.5 70.5 M195 72.5 L197.5 70"),
    failed: path("M188 78 L190 75 M189.5 77 L192 74 M191 76.5 L193.5 73.5 M192.5 75.5 L195 72.5"),
  },
  {
    name: "hatch2",
    idle: path("M201.5 79 L204 76.5 M203.5 78.5 L206 76 M205.5 77.5 L208 75 M207.5 77 L210 74.5"),
    breeze: [
      path("M205 77.5 L207 75 M207 76.5 L209 74 M209 76 L211 73.5 M211 75 L213 72.5"),
      path("M206 78 L208.5 75.5 M208.5 77 L210.5 74.5 M210 76.5 L212.5 74 M212.5 75.5 L214.5 72.5"),
      path("M205 79 L207 76 M207 78 L209 75.5 M209 77.5 L211 74.5 M211 76.5 L213 74"),
      path("M203 78 L205.5 75.5 M205 77.5 L207.5 75 M207 77 L209.5 74.5 M209 76 L211.5 74"),
    ],
    done: path("M202.5 76.5 L205 74 M204.5 75.5 L207 73.5 M206.5 75 L208.5 73 M208.5 74.5 L211 72"),
    failed: path("M197.5 81.5 L199.5 78.5 M199 80.5 L201 78 M200.5 80 L202.5 77 M202 79 L204.5 76"),
  },
  {
    name: "hatch3",
    idle: path("M207.5 83.5 L209 81.5 M209.5 82.5 L211 81 M211 82 L213 80.5"),
    breeze: [
      path("M212.5 80.5 L214 79 M214 80 L216 78.5 M216 79 L217.5 77.5"),
      path("M214.5 81.5 L216 79.5 M216.5 80 L218 78.5 M218.5 79 L219.5 77.5"),
      path("M212.5 83 L214 81 M214 82 L216 80 M216 81 L217.5 79.5"),
      path("M210 82.5 L211.5 81 M211.5 81.5 L213.5 80 M213.5 81 L215.5 79.5"),
    ],
    done: path("M209 79.5 L210.5 78 M210.5 78.5 L212.5 77 M212.5 78 L214 76.5"),
    failed: path("M201 87 L202 84.5 M202 85.5 L204 84 M203.5 85 L205 83"),
  },
];

// MARK: - Clouds & Celestial Line Art

/** Near drifting cumulus (~42x15pt) and inner engraving hatch/crease lines. */
export const cloudNear = path(
  "M6.5 15.5 C0.5 15.5 0.2 8.2 6.0 7.6 C5.4 2.4 12.6 0.2 16.8 3.8 C21.2 -0.6 29.8 1.2 31.2 6.8 C39.4 5.4 42.2 15.5 34.0 15.5 Z",
);
export const cloudNearCrease = path(
  "M7.5 10.6 H16.5 M20.5 10.6 H32.5 M5.5 12.8 Q14.5 11.8 22.0 12.9 M24.8 13.1 Q30.0 12.2 35.0 13.2",
);

/** Smaller, flatter distant cloud (~34x10pt) for slower background parallax. */
export const cloudFar = path(
  "M4.5 10.2 C0.2 10.2 0.4 5.6 5.0 5.2 C6.2 1.8 12.5 0.8 16.2 3.4 C20.4 0.8 27.2 2.2 28.4 5.8 C33.8 5.2 35.2 10.2 29.8 10.2 Z",
);

export const crescentMoon: CGPath = (() => {
  const r1 = 5.0;
  const dx = 2.15;
  const dy = -1.3;
  const r2 = 4.3;
  const d = Math.hypot(dx, dy);
  const base = Math.atan2(dy, dx);
  const alpha1 = Math.acos(Math.min(1, Math.max(-1, (d * d + r1 * r1 - r2 * r2) / (2 * d * r1))));
  const alpha2 = Math.acos(Math.min(1, Math.max(-1, (d * d + r2 * r2 - r1 * r1) / (2 * d * r2))));

  const start1 = base + alpha1;
  const end1 = base + 2 * Math.PI - alpha1;
  const start2 = base + Math.PI + alpha2;
  const end2 = base + Math.PI - alpha2;

  const result = new CGPath();
  const steps = 32;
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const a = start1 + (end1 - start1) * t;
    const p = pt(r1 * Math.cos(a), r1 * Math.sin(a));
    if (i === 0) result.move(p);
    else result.addLine(p);
  }
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const a = start2 + (end2 - start2) * t;
    result.addLine(pt(dx + r2 * Math.cos(a), dy + r2 * Math.sin(a)));
  }
  result.closeSubpath();
  return result;
})();

export const fullMoon: CGPath = CGPath.ellipse(rect(-5.0, -5.0, 10.0, 10.0));

/** Faint engraved lunar mare and limb arcs inside the r = 5.0 full moon disc. */
export const fullMoonMarks: CGPath = (() => {
  const result = new CGPath();
  const limbR = 3.65;
  const startA = 1.92;
  const endA = 2.56;
  const steps = 12;
  for (let i = 0; i <= steps; i += 1) {
    const a = startA + ((endA - startA) * i) / steps;
    const p = pt(limbR * Math.cos(a), limbR * Math.sin(a));
    if (i === 0) result.move(p);
    else result.addLine(p);
  }
  result.move(pt(-2.15, -1.45));
  result.addQuadCurve(pt(0.45, -1.75), pt(-0.85, -2.4));
  result.move(pt(1.45, -0.3));
  result.addQuadCurve(pt(1.85, 1.8), pt(2.5, 0.55));
  return result;
})();

/** Fine ink cross-star (with tiny diagonal glints on major stars). */
export function starCrossPath(r: number, isMajor: boolean): CGPath {
  const p = new CGPath();
  p.move(pt(0, -r));
  p.addLine(pt(0, r));
  p.move(pt(-r, 0));
  p.addLine(pt(r, 0));
  if (isMajor) {
    const d = r * 0.44;
    p.move(pt(-d, -d));
    p.addLine(pt(d, d));
    p.move(pt(-d, d));
    p.addLine(pt(d, -d));
  }
  return p;
}

export const stars: readonly PortholeStarSpec[] = [
  { xNorm: 0.17, y: 13.5, radius: 1.5, isMajor: false, duration: 4.8, delay: 0.3 },
  { xNorm: 0.28, y: 23.5, radius: 1.25, isMajor: false, duration: 5.7, delay: 1.4 },
  { xNorm: 0.44, y: 12.0, radius: 1.95, isMajor: true, duration: 6.4, delay: 0.9 },
  { xNorm: 0.52, y: 22.0, radius: 1.3, isMajor: false, duration: 5.2, delay: 3.1 },
  { xNorm: 0.59, y: 13.2, radius: 1.85, isMajor: true, duration: 6.8, delay: 1.9 },
  { xNorm: 0.64, y: 26.0, radius: 1.2, isMajor: false, duration: 4.9, delay: 0.7 },
  { xNorm: 0.8, y: 14.5, radius: 1.5, isMajor: false, duration: 5.5, delay: 2.6 },
];

// MARK: - Horizon Ruler, Hatched Far Hills, Roofline, Smoke, Poles & Perched Birds

export function horizonLinePath(w: number): CGPath {
  const p = new CGPath();
  p.move(pt(6, horizonY));
  p.addLine(pt(Math.max(6, w - 6), horizonY));
  return p;
}

export function horizonTicksPath(w: number): CGPath {
  const count = Math.max(2, horizonTickCount);
  const span = Math.max(0, w - 36);
  const p = new CGPath();
  for (let index = 0; index < count; index += 1) {
    const x = 18 + (index * span) / (count - 1);
    const len = index % 5 === 0 ? 2.6 : 1.4;
    p.move(pt(x, horizonY));
    p.addLine(pt(x, horizonY + len));
  }
  return p;
}

function appendFarHillsRidge(p: CGPath, w: number): void {
  p.addCurve(pt(w * 0.31, 39.6), pt(w * 0.12, 40.2), pt(w * 0.22, 39.2));
  p.addCurve(pt(w * 0.62, 45.4), pt(w * 0.42, 40.4), pt(w * 0.52, 46.2));
  p.addCurve(pt(w - 4, 43.2), pt(w * 0.74, 44.6), pt(w * 0.87, 39.8));
}

export function farHillsRidgePath(w: number): CGPath {
  const p = new CGPath();
  p.move(pt(4, 45.8));
  appendFarHillsRidge(p, w);
  return p;
}

export function farHillsClipPath(w: number): CGPath {
  const p = new CGPath();
  p.move(pt(4, horizonY));
  p.addLine(pt(4, 45.8));
  appendFarHillsRidge(p, w);
  p.addLine(pt(w - 4, horizonY));
  p.closeSubpath();
  return p;
}

/** Sparse ~48° diagonal engraving hatching clipped to the far hills silhouette. */
export function farHillsHatchPath(w: number): CGPath {
  const p = new CGPath();
  const spacing = 5.8;
  let x = -16;
  while (x <= w + 16) {
    p.move(pt(x, horizonY + 1));
    p.addLine(pt(x + 13.5, 37.5));
    x += spacing;
  }
  return p;
}

function appendLeftRoofline(p: CGPath, w: number): void {
  // Soft left garden canopy
  p.addQuadCurve(pt(w * 0.145, 49.6), pt(w * 0.095, 47.4));
  // Pitched cottage gable + tiny chimney
  p.addLine(pt(w * 0.168, 48.2));
  p.addLine(pt(w * 0.218, 41.8));
  p.addLine(pt(w * 0.246, 44.6));
  p.addLine(pt(w * 0.246, 40.8));
  p.addLine(pt(w * 0.262, 40.8));
  p.addLine(pt(w * 0.262, 46.2));
  p.addLine(pt(w * 0.276, 47.6));
  // Lower garden annex stepping into low central hedgerow
  p.addLine(pt(w * 0.312, 47.6));
  p.addLine(pt(w * 0.326, 50.8));
  p.addCurve(pt(w * 0.52, horizonY), pt(w * 0.39, 49.4), pt(w * 0.46, 51.6));
}

function appendRightRoofline(p: CGPath, w: number): void {
  p.addLine(pt(w * 0.835, 49.0));
  p.addLine(pt(w * 0.905, 49.0));
  p.addQuadCurve(pt(w * 0.955, horizonY), pt(w * 0.935, 49.4));
}

export function rooftopStrokePath(w: number): CGPath {
  const p = new CGPath();
  p.move(pt(4, horizonY));
  appendLeftRoofline(p, w);
  // Open pocket around 0.52w..0.81w leaves clean breathing room beneath birds and doll.
  p.move(pt(w * 0.81, horizonY));
  appendRightRoofline(p, w);
  return p;
}

export function rooftopDetailPath(w: number): CGPath {
  const p = new CGPath();
  // Cottage eave & vertical wall lines down to horizon
  p.move(pt(w * 0.174, 48.1));
  p.addLine(pt(w * 0.268, 48.1));
  p.move(pt(w * 0.179, 48.1));
  p.addLine(pt(w * 0.179, horizonY));
  p.move(pt(w * 0.263, 47.8));
  p.addLine(pt(w * 0.263, horizonY));
  // Subtle daytime attic window outline
  p.addRoundedRect(litWindowRect(w), 0.45, 0.45);
  return p;
}

/** Even-odd mask path that keeps far-hill strokes and hatching strictly behind the foreground roofline. */
export function rooftopOcclusionPath(w: number, h: number): CGPath {
  const p = new CGPath();
  p.addRect(rect(-4, -4, w + 8, h + 8));
  p.move(pt(-2, horizonY));
  p.addLine(pt(4, horizonY));
  appendLeftRoofline(p, w);
  p.addLine(pt(w * 0.81, horizonY));
  appendRightRoofline(p, w);
  p.addLine(pt(w + 2, horizonY));
  p.addLine(pt(w + 2, h + 4));
  p.addLine(pt(-2, h + 4));
  p.closeSubpath();
  return p;
}

export function chimneyTop(w: number): Point {
  return pt(rounded(w * 0.254), 40.0);
}

export const smokeCurls: readonly PortholeSmokeSpec[] = [
  {
    path: path("M0 0 C-1.5 -2.2 1.7 -4.3 0.3 -6.6"),
    driftX: 4.2,
    breezeDriftX: 13.0,
    riseY: -13.0,
    duration: 10.2,
    delay: 2.2,
  },
  {
    path: path("M0 0 C1.4 -2.0 -1.6 -4.0 -0.2 -6.0"),
    driftX: 5.8,
    breezeDriftX: 16.5,
    riseY: -15.0,
    duration: 11.6,
    delay: 5.8,
  },
  {
    path: path("M0 0 C-1.2 -1.8 1.3 -3.5 0.4 -5.2"),
    driftX: 7.4,
    breezeDriftX: 19.5,
    riseY: -16.8,
    duration: 12.8,
    delay: 9.6,
  },
];

export function litWindowRect(w: number): Rect {
  return rect(rounded(w * 0.218) - 1.2, 44.8, 2.4, 2.8);
}

export function telegraphPolesPath(w: number): CGPath {
  const p = new CGPath();
  const lx = rounded(w * 0.145) + 0.5;
  p.move(pt(lx, horizonY));
  p.addLine(pt(lx, 30.5));
  p.move(pt(lx - 3.0, 32.2));
  p.addLine(pt(lx + 3.0, 32.2));
  p.move(pt(lx - 2.4, 35.0));
  p.addLine(pt(lx + 2.4, 35.0));

  const rx = rounded(w * 0.865) + 0.5;
  p.move(pt(rx, horizonY));
  p.addLine(pt(rx, 35.5));
  p.move(pt(rx - 2.2, 37.0));
  p.addLine(pt(rx + 2.2, 37.0));
  p.move(pt(rx - 1.8, 39.6));
  p.addLine(pt(rx + 1.8, 39.6));
  return p;
}

interface WireParams {
  readonly sag1: number;
  readonly sag2: number;
  readonly driftX: number;
}

const idleWireParams: WireParams = { sag1: 5.4, sag2: 5.8, driftX: 0.0 };
const breezeWireParams: readonly WireParams[] = [
  { sag1: 2.2, sag2: 2.8, driftX: 4.2 },
  { sag1: 4.0, sag2: 4.5, driftX: 1.8 },
  { sag1: 1.4, sag2: 2.0, driftX: 5.6 },
  { sag1: 3.2, sag2: 3.8, driftX: 3.0 },
];

interface CubicControlPoints {
  readonly p0: Point;
  readonly c1: Point;
  readonly c2: Point;
  readonly p3: Point;
}

function upperWireControlPoints(w: number, sag1: number, driftX: number): CubicControlPoints {
  const lx = rounded(w * 0.145) + 0.5;
  const rx = rounded(w * 0.865) + 0.5;
  const span = rx - lx;
  return {
    p0: pt(lx + 2.2, 32.2),
    c1: pt(lx + span * 0.34 + driftX, 34.0 + sag1),
    c2: pt(lx + span * 0.68 + driftX, 35.8 + sag1),
    p3: pt(rx - 1.6, 37.0),
  };
}

function cubicBezierPoint(p0: Point, c1: Point, c2: Point, p3: Point, t: number): Point {
  const u = 1.0 - t;
  const uu = u * u;
  const tt = t * t;
  const w0 = uu * u;
  const w1 = 3.0 * uu * t;
  const w2 = 3.0 * u * tt;
  const w3 = tt * t;
  return pt(w0 * p0.x + w1 * c1.x + w2 * c2.x + w3 * p3.x, w0 * p0.y + w1 * c1.y + w2 * c2.y + w3 * p3.y);
}

function catenaryPair(w: number, sag1: number, sag2: number, driftX: number): CGPath {
  const upper = upperWireControlPoints(w, sag1, driftX);
  const lx = rounded(w * 0.145) + 0.5;
  const rx = rounded(w * 0.865) + 0.5;
  const span = rx - lx;
  const p = new CGPath();

  p.move(upper.p0);
  p.addCurve(upper.p3, upper.c1, upper.c2);

  p.move(pt(lx + 1.8, 35.0));
  p.addCurve(
    pt(rx - 1.4, 39.6),
    pt(lx + span * 0.34 + driftX * 0.85, 36.6 + sag2),
    pt(lx + span * 0.68 + driftX * 0.85, 38.2 + sag2),
  );
  return p;
}

export function telegraphWires(w: number): { idle: CGPath; breeze: CGPath[] } {
  const idle = catenaryPair(w, idleWireParams.sag1, idleWireParams.sag2, idleWireParams.driftX);
  const breeze = breezeWireParams.map((item) => catenaryPair(w, item.sag1, item.sag2, item.driftX));
  return { idle, breeze };
}

export function upperWirePositions(w: number, t: number): { idle: Point; breeze: Point[] } {
  const idleCP = upperWireControlPoints(w, idleWireParams.sag1, idleWireParams.driftX);
  const idlePt = cubicBezierPoint(idleCP.p0, idleCP.c1, idleCP.c2, idleCP.p3, t);
  const breezePts = breezeWireParams.map((item) => {
    const cp = upperWireControlPoints(w, item.sag1, item.driftX);
    return cubicBezierPoint(cp.p0, cp.c1, cp.c2, cp.p3, t);
  });
  return { idle: idlePt, breeze: breezePts };
}

/** Tiny perched songbird in line art, anchored at `(0, 0)` where its feet grip the wire. */
export function birdPath(facingRight: boolean): CGPath {
  const p = new CGPath();
  // Plump body + round head + flicked tail
  p.move(pt(1.15, -1.35));
  p.addCurve(pt(1.35, -2.85), pt(1.55, -1.85), pt(1.65, -2.45));
  p.addQuadCurve(pt(0.35, -3.2), pt(0.95, -3.35));
  p.addCurve(pt(-1.35, -1.85), pt(-0.25, -2.95), pt(-0.85, -2.3));
  p.addLine(pt(-2.55, -2.55));
  p.addLine(pt(-2.25, -1.95));
  p.addCurve(pt(1.15, -1.35), pt(-1.05, -1.05), pt(0.45, -0.85));
  p.closeSubpath();

  // Tiny beak, folded wing line & V-legs touching (0, 0)
  p.move(pt(1.42, -2.62));
  p.addLine(pt(2.02, -2.46));
  p.addLine(pt(1.38, -2.3));

  p.move(pt(0.35, -2.2));
  p.addQuadCurve(pt(-1.0, -1.85), pt(-0.35, -1.7));

  p.move(pt(-0.35, 0.0));
  p.addLine(pt(-0.15, -1.05));
  p.move(pt(0.42, 0.0));
  p.addLine(pt(0.18, -1.05));

  if (facingRight) return p;
  return p.copy(scaleAffine(-1, 1));
}

// MARK: - Event Weather Effects (Sunlight, Breeze, Fine Rain)

export function sunOrigin(w: number): Point {
  return pt(rounded(w * 0.41), 14.5);
}

export const sunDisc: CGPath = (() => {
  const p = new CGPath();
  for (const r of [3.8, 5.1, 6.4]) {
    p.addEllipse(rect(-r, -r, r * 2, r * 2));
  }
  return p;
})();

export const sunCoronaTicks: CGPath = (() => {
  const p = new CGPath();
  for (let i = 0; i < 32; i += 1) {
    const len = i % 4 === 0 ? 3.0 : 1.4;
    const tick = new CGPath();
    tick.move(pt(0, -8.0));
    tick.addLine(pt(0, -8.0 - len));
    p.addPath(tick, rotationAffine((i * Math.PI) / 16));
  }
  return p;
})();

export const sunRays: readonly PortholeSunRaySpec[] = [
  { baseAngle: 0.42, lengthFactor: 0.46, spread: 0.11, sweepDelta: 0.045, duration: 15.2, delay: 0.0, weight: 0.96 },
  { baseAngle: 0.96, lengthFactor: 0.36, spread: 0.12, sweepDelta: -0.052, duration: 17.8, delay: 1.9, weight: 1.0 },
  { baseAngle: 2.08, lengthFactor: 0.36, spread: 0.12, sweepDelta: 0.048, duration: 16.4, delay: 3.7, weight: 0.9 },
  { baseAngle: 2.66, lengthFactor: 0.44, spread: 0.1, sweepDelta: -0.042, duration: 18.6, delay: 5.1, weight: 0.86 },
];

/** Bundle of fine diverging ray strokes radiating from outside the sun corona. */
export function sunRayBundlePath(length: number, spread: number, midY: number): CGPath {
  const p = new CGPath();
  const rays: Array<{ angle: number; startR: number; endFactor: number }> = [
    { angle: -spread, startR: 12.2, endFactor: 0.86 },
    { angle: 0.0, startR: 11.4, endFactor: 1.0 },
    { angle: spread, startR: 12.6, endFactor: 0.9 },
  ];
  for (const ray of rays) {
    if (!(length * ray.endFactor > ray.startR + 4)) continue;
    const ca = Math.cos(ray.angle);
    const sa = Math.sin(ray.angle);
    const r1 = length * ray.endFactor;
    p.move(pt(ray.startR * ca, midY + ray.startR * sa));
    p.addLine(pt(r1 * ca, midY + r1 * sa));
  }
  return p;
}

export const windStreaks: readonly PortholeWindStreakSpec[] = [
  { path: path("M0 0 C14 -2.2 28 2.0 44 -0.6 M49 -0.8 H58"), y: 13.5, startOffsetNorm: 0.05, duration: 2.7, delay: 0.95, peakOpacity: 0.82 },
  { path: path("M0 0 C18 1.8 34 -2.4 54 -0.4"), y: 20.0, startOffsetNorm: 0.28, duration: 3.1, delay: 0.55, peakOpacity: 0.9 },
  { path: path("M0 0 C12 -1.6 25 1.6 38 0.0 M43 0.0 H50"), y: 26.8, startOffsetNorm: 0.52, duration: 2.5, delay: 1.15, peakOpacity: 0.76 },
  { path: path("M0 0 C20 -2.4 38 2.2 60 -0.8"), y: 33.5, startOffsetNorm: 0.14, duration: 3.4, delay: 1.7, peakOpacity: 0.84 },
  { path: path("M0 0 C15 1.6 30 -1.8 46 -0.2 M50 -0.2 H57"), y: 40.5, startOffsetNorm: 0.4, duration: 2.9, delay: 2.25, peakOpacity: 0.7 },
  { path: path("M0 0 C13 -1.5 26 1.5 40 -0.4"), y: 46.2, startOffsetNorm: 0.66, duration: 3.2, delay: 0.85, peakOpacity: 0.62 },
];

export const leafBody: CGPath = (() => {
  const p = new CGPath();
  p.move(pt(-1.02, 0.18));
  p.addCurve(pt(1.06, -0.16), pt(-0.42, -0.44), pt(0.46, -0.42));
  p.addCurve(pt(-1.02, 0.18), pt(0.52, 0.34), pt(-0.3, 0.52));
  p.closeSubpath();
  p.move(pt(-0.84, 0.14));
  p.addQuadCurve(pt(0.82, -0.12), pt(0.02, -0.04));
  return p;
})();

export const samaraBody: CGPath = (() => {
  const p = new CGPath();
  p.move(pt(-0.95, 0.04));
  p.addCurve(pt(1.08, -0.1), pt(-0.45, -0.34), pt(0.52, -0.36));
  p.addCurve(pt(-0.55, 0.2), pt(0.92, 0.42), pt(0.05, 0.56));
  p.addCurve(pt(-0.95, 0.04), pt(-0.76, 0.25), pt(-0.9, 0.18));
  p.closeSubpath();
  p.move(pt(-0.68, 0.06));
  p.addQuadCurve(pt(0.78, -0.06), pt(0.08, 0.06));
  return p;
})();

export const windLeaves: readonly PortholeWindLeafSpec[] = [
  { isSamara: false, scale: 3.4, startY: 22.0, lift: 7.0, duration: 4.2, delay: 1.65 },
  { isSamara: true, scale: 3.1, startY: 35.5, lift: 5.5, duration: 4.9, delay: 2.85 },
];

function windLeafControlPoints(w: number, spec: PortholeWindLeafSpec): CubicControlPoints {
  return {
    p0: pt(-18, spec.startY + 2.0),
    c1: pt(w * 0.34, spec.startY - spec.lift * 0.85),
    c2: pt(w * 0.68, spec.startY + 2.5),
    p3: pt(w + 22, spec.startY - spec.lift),
  };
}

export function windLeafRoutePath(w: number, spec: PortholeWindLeafSpec): CGPath {
  const cp = windLeafControlPoints(w, spec);
  const route = new CGPath();
  route.move(cp.p0);
  route.addCurve(cp.p3, cp.c1, cp.c2);
  return route;
}

export function windLeafPosition(w: number, spec: PortholeWindLeafSpec, progress: number): Point {
  const cp = windLeafControlPoints(w, spec);
  const clamped = Math.min(1, Math.max(0, progress));
  const samples = 24;
  const pts: Point[] = [];
  const cumLen: number[] = [0];
  let total = 0;
  for (let i = 0; i <= samples; i += 1) {
    const p = cubicBezierPoint(cp.p0, cp.c1, cp.c2, cp.p3, i / samples);
    const prev = pts[pts.length - 1];
    if (prev) {
      total += Math.hypot(p.x - prev.x, p.y - prev.y);
      cumLen.push(total);
    }
    pts.push(p);
  }
  if (!(total > 0.0001)) return cp.p0;
  const target = clamped * total;
  for (let i = 1; i <= samples; i += 1) {
    if (cumLen[i]! >= target) {
      const segLen = cumLen[i]! - cumLen[i - 1]!;
      const f = segLen > 0.0001 ? (target - cumLen[i - 1]!) / segLen : 0;
      const a = pts[i - 1]!;
      const b = pts[i]!;
      return pt(a.x + (b.x - a.x) * f, a.y + (b.y - a.y) * f);
    }
  }
  return cp.p3;
}

// Seamless diagonal rain cycle constants (9.8° slant matching WeatherCanvas)
export const rainSlantRadians = (9.8 * Math.PI) / 180.0;
export const rainCycleHeight = 68.0;
export const rainCycleDriftX = -Math.tan(rainSlantRadians) * rainCycleHeight;

function seeded(index: number, salt: number): number {
  const raw = Math.sin(index * 127.1 + salt * 311.7) * 43_758.5453123;
  return raw - Math.floor(raw);
}

/** Builds 5 compound rain-streak planes that tile seamlessly along `(rainCycleDriftX, rainCycleHeight)`. */
export function rainPlanePaths(w: number, isNear: boolean): CGPath[] {
  const planeCount = 5;
  const streaksPerPlane = isNear ? 3 : 4;
  const ux = -Math.sin(rainSlantRadians);
  const uy = Math.cos(rainSlantRadians);
  const cycleH = rainCycleHeight;
  const cycleDX = rainCycleDriftX;
  const spanW = Math.max(180, w + 28);

  const planes: CGPath[] = [];
  for (let plane = 0; plane < planeCount; plane += 1) {
    const p = new CGPath();
    for (let s = 0; s < streaksPerPlane; s += 1) {
      const seedIndex = (isNear ? 100 : 0) + plane * 11 + s * 3;
      const lane = (s + 0.18 + seeded(seedIndex, 1.7) * 0.64) / streaksPerPlane;
      const baseX = -8 + lane * spanW + (plane - 2) * 4.5;
      const baseY = seeded(seedIndex, 5.3) * cycleH;
      const len = isNear ? 12.5 + seeded(seedIndex, 8.9) * 6.0 : 8.5 + seeded(seedIndex, 8.9) * 4.2;

      // The loop moves planes down one period; tiles -2...0 keep tails that straddle the top edge continuous across the wrap.
      for (const k of [-2, -1, 0]) {
        const sx = baseX + k * cycleDX;
        const sy = baseY + k * cycleH;
        p.move(pt(sx, sy));
        p.addLine(pt(sx + ux * len, sy + uy * len));
      }
    }
    planes.push(p);
  }
  return planes;
}

export function dropletPath(rx: number, ry: number): CGPath {
  const p = new CGPath();
  p.move(pt(0, -ry * 1.25));
  p.addCurve(pt(0, ry), pt(rx * 1.15, -ry * 0.35), pt(rx * 1.05, ry * 0.85));
  p.addCurve(pt(0, -ry * 1.25), pt(-rx * 1.05, ry * 0.85), pt(-rx * 1.15, -ry * 0.35));
  p.closeSubpath();
  return p;
}

export const droplets: readonly PortholeDropletSpec[] = [
  { xNorm: 0.21, startY: 13.0, slideDistance: 29.0, radiusX: 0.92, radiusY: 1.4, duration: 4.8, delay: 1.3 },
  { xNorm: 0.43, startY: 16.0, slideDistance: 28.0, radiusX: 1.05, radiusY: 1.58, duration: 5.5, delay: 1.9 },
  { xNorm: 0.57, startY: 11.5, slideDistance: 32.0, radiusX: 0.88, radiusY: 1.32, duration: 4.4, delay: 3.1 },
  { xNorm: 0.79, startY: 17.5, slideDistance: 26.0, radiusX: 1.0, radiusY: 1.5, duration: 5.2, delay: 0.9 },
];

export const sillRipples: readonly PortholeRippleSpec[] = [
  { xNorm: 0.24, yOffset: 0.8, rx: 5.4, ry: 0.95, duration: 2.3, delay: 0.35 },
  { xNorm: 0.44, yOffset: 1.4, rx: 6.8, ry: 1.1, duration: 2.7, delay: 0.8 },
  { xNorm: 0.59, yOffset: 0.7, rx: 4.8, ry: 0.88, duration: 2.1, delay: 0.2 },
  { xNorm: 0.78, yOffset: 1.2, rx: 6.0, ry: 1.02, duration: 2.5, delay: 0.55 },
];
