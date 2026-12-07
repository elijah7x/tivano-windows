// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-07.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
//
// A small Core Animation model drawn with Canvas 2D.
//
// The macOS weather views (PortholeWeatherView.swift and friends) are trees of
// CALayer / CAShapeLayer / CAGradientLayer driven by CAKeyframeAnimation loops.
// They are ported by translating that Swift code line by line onto the types
// below, so layer order, colours, paths, keyframes and timings stay exactly
// as on macOS. Only what those views use is modelled:
//
// - geometry: bounds, position, anchorPoint, frame and a transform made of
//   translation, z rotation and scale (CATransform3DMake*), y axis pointing down
//   (the macOS views are flipped);
// - opacity (group opacity or, with allowsGroupOpacity = false, multiplied),
//   masks (alpha of the mask layer tree), masksToBounds with cornerRadius;
// - shape layers (path, fill with nonZero / evenOdd, stroke with width, caps,
//   joins) and axial / radial gradient layers;
// - CABasicAnimation and CAKeyframeAnimation on the key paths those views
//   animate (opacity, position, transform and its sub-paths, path, colors,
//   strokeColor, fillColor), additive animations, keyframe paths, and fade
//   CATransitions.

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface Size {
  readonly width: number;
  readonly height: number;
}

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Straight-alpha sRGB colour, components 0…1 (CGColor in the sRGB space). */
export type Color = readonly [r: number, g: number, b: number, a: number];

export function pt(x: number, y: number): Point {
  return { x, y };
}

export function rect(x: number, y: number, width: number, height: number): Rect {
  return { x, y, width, height };
}

export const ZERO_POINT: Point = { x: 0, y: 0 };
export const ZERO_RECT: Rect = { x: 0, y: 0, width: 0, height: 0 };

export function rectMidX(r: Rect): number {
  return r.x + r.width / 2;
}

export function rectMidY(r: Rect): number {
  return r.y + r.height / 2;
}

/** Swift `srgb(hex, alpha)` helper used by the macOS weather views. */
export function srgb(hex: number, alpha = 1): Color {
  return [((hex >> 16) & 0xff) / 255, ((hex >> 8) & 0xff) / 255, (hex & 0xff) / 255, alpha];
}

export function rgba(r: number, g: number, b: number, a: number): Color {
  return [r, g, b, a];
}

export const BLACK: Color = [0, 0, 0, 1];

/** Swift `FloatingPoint.rounded()`: to nearest, ties away from zero. */
export function rounded(value: number): number {
  return value < 0 ? -Math.round(-value) : Math.round(value);
}

/** Swift `truncatingRemainder(dividingBy:)`. */
export function truncatingRemainder(value: number, divisor: number): number {
  return value % divisor;
}

export function clamp(value: number, lower: number, upper: number): number {
  return Math.min(upper, Math.max(lower, value));
}

// MARK: - Affine matrices (canvas order: x' = a·x + c·y + e, y' = b·x + d·y + f)

export interface Affine {
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly d: number;
  readonly e: number;
  readonly f: number;
}

export const IDENTITY_AFFINE: Affine = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

/** `m · n`: applies `n` first, then `m`. */
export function concatAffine(m: Affine, n: Affine): Affine {
  return {
    a: m.a * n.a + m.c * n.b,
    b: m.b * n.a + m.d * n.b,
    c: m.a * n.c + m.c * n.d,
    d: m.b * n.c + m.d * n.d,
    e: m.a * n.e + m.c * n.f + m.e,
    f: m.b * n.e + m.d * n.f + m.f,
  };
}

export function translationAffine(tx: number, ty: number): Affine {
  return { a: 1, b: 0, c: 0, d: 1, e: tx, f: ty };
}

export function scaleAffine(sx: number, sy: number): Affine {
  return { a: sx, b: 0, c: 0, d: sy, e: 0, f: 0 };
}

/** CGAffineTransform(rotationAngle:). */
export function rotationAffine(angle: number): Affine {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return { a: c, b: s, c: -s, d: c, e: 0, f: 0 };
}

export function invertAffine(m: Affine): Affine {
  const det = m.a * m.d - m.b * m.c;
  if (Math.abs(det) < 1e-12) return IDENTITY_AFFINE;
  const inv = 1 / det;
  return {
    a: m.d * inv,
    b: -m.b * inv,
    c: -m.c * inv,
    d: m.a * inv,
    e: (m.c * m.f - m.d * m.e) * inv,
    f: (m.b * m.e - m.a * m.f) * inv,
  };
}

export function applyAffine(m: Affine, x: number, y: number): Point {
  return { x: m.a * x + m.c * y + m.e, y: m.b * x + m.d * y + m.f };
}

// MARK: - CATransform3D (translation · z rotation · scale)

/**
 * The layer transforms in the macOS weather views are only ever built with
 * CATransform3DMakeTranslation / MakeRotation(z) / MakeScale and animated
 * through `transform.translation.*`, `transform.rotation.z` and
 * `transform.scale`, so they are kept decomposed the way Core Animation
 * decomposes them for those key paths: translate · rotate · scale.
 */
export interface Transform3D {
  readonly tx: number;
  readonly ty: number;
  readonly rotation: number;
  readonly sx: number;
  readonly sy: number;
}

export const CATransform3DIdentity: Transform3D = { tx: 0, ty: 0, rotation: 0, sx: 1, sy: 1 };

export function CATransform3DMakeTranslation(tx: number, ty: number, _tz = 0): Transform3D {
  return { tx, ty, rotation: 0, sx: 1, sy: 1 };
}

export function CATransform3DMakeScale(sx: number, sy: number, _sz = 1): Transform3D {
  return { tx: 0, ty: 0, rotation: 0, sx, sy };
}

export function CATransform3DMakeRotation(angle: number, _x = 0, _y = 0, _z = 1): Transform3D {
  return { tx: 0, ty: 0, rotation: angle, sx: 1, sy: 1 };
}

/** `transform.m41` (x translation) of a translate · rotate · scale transform. */
export function m41(t: Transform3D): number {
  return t.tx;
}

export function transformAffine(t: Transform3D): Affine {
  const c = Math.cos(t.rotation);
  const s = Math.sin(t.rotation);
  return { a: c * t.sx, b: s * t.sx, c: -s * t.sy, d: c * t.sy, e: t.tx, f: t.ty };
}

function lerp(a: number, b: number, f: number): number {
  return a + (b - a) * f;
}

function lerpTransform(a: Transform3D, b: Transform3D, f: number): Transform3D {
  return {
    tx: lerp(a.tx, b.tx, f),
    ty: lerp(a.ty, b.ty, f),
    rotation: lerp(a.rotation, b.rotation, f),
    sx: lerp(a.sx, b.sx, f),
    sy: lerp(a.sy, b.sy, f),
  };
}

// MARK: - CGPath

const MOVE = 0;
const LINE = 1;
const QUAD = 2;
const CUBIC = 3;
const CLOSE = 4;
const ARG_COUNT = [2, 2, 4, 6, 0] as const;

/** Bézier constant CoreGraphics uses for quarter ellipses. */
const KAPPA = 0.5522847498307936;

/** Path sink shared by CanvasRenderingContext2D and OffscreenCanvasRenderingContext2D. */
interface PathSink {
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void;
  bezierCurveTo(cp1x: number, cp1y: number, cp2x: number, cp2y: number, x: number, y: number): void;
  closePath(): void;
}

/**
 * CGPath / CGMutablePath. Mutating methods mirror CGMutablePath; paths that
 * are shared (static geometry) are never mutated after construction.
 */
export class CGPath {
  private readonly _ops: number[];
  private readonly _pts: number[];
  private current: Point = ZERO_POINT;
  private subpathStart: Point = ZERO_POINT;

  constructor(ops: number[] = [], pts: number[] = []) {
    this._ops = ops;
    this._pts = pts;
  }

  get ops(): readonly number[] {
    return this._ops;
  }

  get pts(): readonly number[] {
    return this._pts;
  }

  get isEmpty(): boolean {
    return this._ops.length === 0;
  }

  get currentPoint(): Point {
    return this.current;
  }

  move(to: Point): void {
    this._ops.push(MOVE);
    this._pts.push(to.x, to.y);
    this.current = to;
    this.subpathStart = to;
  }

  addLine(to: Point): void {
    this._ops.push(LINE);
    this._pts.push(to.x, to.y);
    this.current = to;
  }

  addQuadCurve(to: Point, control: Point): void {
    this._ops.push(QUAD);
    this._pts.push(control.x, control.y, to.x, to.y);
    this.current = to;
  }

  addCurve(to: Point, control1: Point, control2: Point): void {
    this._ops.push(CUBIC);
    this._pts.push(control1.x, control1.y, control2.x, control2.y, to.x, to.y);
    this.current = to;
  }

  closeSubpath(): void {
    this._ops.push(CLOSE);
    this.current = this.subpathStart;
  }

  addRect(r: Rect): void {
    this.move(pt(r.x, r.y));
    this.addLine(pt(r.x + r.width, r.y));
    this.addLine(pt(r.x + r.width, r.y + r.height));
    this.addLine(pt(r.x, r.y + r.height));
    this.closeSubpath();
  }

  addEllipse(r: Rect): void {
    const rx = r.width / 2;
    const ry = r.height / 2;
    const cx = r.x + rx;
    const cy = r.y + ry;
    const ox = rx * KAPPA;
    const oy = ry * KAPPA;
    this.move(pt(cx + rx, cy));
    this.addCurve(pt(cx, cy + ry), pt(cx + rx, cy + oy), pt(cx + ox, cy + ry));
    this.addCurve(pt(cx - rx, cy), pt(cx - ox, cy + ry), pt(cx - rx, cy + oy));
    this.addCurve(pt(cx, cy - ry), pt(cx - rx, cy - oy), pt(cx - ox, cy - ry));
    this.addCurve(pt(cx + rx, cy), pt(cx + ox, cy - ry), pt(cx + rx, cy - oy));
    this.closeSubpath();
  }

  addRoundedRect(r: Rect, cornerWidth: number, cornerHeight: number): void {
    const cw = Math.max(0, Math.min(cornerWidth, r.width / 2));
    const ch = Math.max(0, Math.min(cornerHeight, r.height / 2));
    if (cw === 0 || ch === 0) {
      this.addRect(r);
      return;
    }
    const minX = r.x;
    const minY = r.y;
    const maxX = r.x + r.width;
    const maxY = r.y + r.height;
    const ox = cw * KAPPA;
    const oy = ch * KAPPA;
    this.move(pt(minX + cw, minY));
    this.addLine(pt(maxX - cw, minY));
    this.addCurve(pt(maxX, minY + ch), pt(maxX - cw + ox, minY), pt(maxX, minY + ch - oy));
    this.addLine(pt(maxX, maxY - ch));
    this.addCurve(pt(maxX - cw, maxY), pt(maxX, maxY - ch + oy), pt(maxX - cw + ox, maxY));
    this.addLine(pt(minX + cw, maxY));
    this.addCurve(pt(minX, maxY - ch), pt(minX + cw - ox, maxY), pt(minX, maxY - ch + oy));
    this.addLine(pt(minX, minY + ch));
    this.addCurve(pt(minX + cw, minY), pt(minX, minY + ch - oy), pt(minX + cw - ox, minY));
    this.closeSubpath();
  }

  addPath(other: CGPath, transform: Affine = IDENTITY_AFFINE): void {
    let k = 0;
    for (const op of other._ops) {
      const n = ARG_COUNT[op as 0 | 1 | 2 | 3 | 4];
      const p: Point[] = [];
      for (let i = 0; i < n; i += 2) {
        p.push(applyAffine(transform, other._pts[k + i]!, other._pts[k + i + 1]!));
      }
      k += n;
      switch (op) {
        case MOVE:
          this.move(p[0]!);
          break;
        case LINE:
          this.addLine(p[0]!);
          break;
        case QUAD:
          this.addQuadCurve(p[1]!, p[0]!);
          break;
        case CUBIC:
          this.addCurve(p[2]!, p[0]!, p[1]!);
          break;
        default:
          this.closeSubpath();
      }
    }
  }

  /** `path.copy(using: &transform)`. */
  copy(using: Affine = IDENTITY_AFFINE): CGPath {
    const out = new CGPath();
    out.addPath(this, using);
    return out;
  }

  /** CGPath(ellipseIn:transform:). */
  static ellipse(r: Rect): CGPath {
    const p = new CGPath();
    p.addEllipse(r);
    return p;
  }

  /** CGPath(roundedRect:cornerWidth:cornerHeight:transform:). */
  static roundedRect(r: Rect, cornerWidth: number, cornerHeight: number): CGPath {
    const p = new CGPath();
    p.addRoundedRect(r, cornerWidth, cornerHeight);
    return p;
  }

  static raw(ops: readonly number[], pts: number[]): CGPath {
    return new CGPath([...ops], pts);
  }

  replay(sink: PathSink): void {
    let k = 0;
    const p = this._pts;
    for (const op of this._ops) {
      switch (op) {
        case MOVE:
          sink.moveTo(p[k]!, p[k + 1]!);
          k += 2;
          break;
        case LINE:
          sink.lineTo(p[k]!, p[k + 1]!);
          k += 2;
          break;
        case QUAD:
          sink.quadraticCurveTo(p[k]!, p[k + 1]!, p[k + 2]!, p[k + 3]!);
          k += 4;
          break;
        case CUBIC:
          sink.bezierCurveTo(p[k]!, p[k + 1]!, p[k + 2]!, p[k + 3]!, p[k + 4]!, p[k + 5]!);
          k += 6;
          break;
        default:
          sink.closePath();
      }
    }
  }

  /** Same element sequence, so Core Animation can interpolate the points. */
  sameTopology(other: CGPath): boolean {
    if (this._ops.length !== other._ops.length || this._pts.length !== other._pts.length) return false;
    for (let i = 0; i < this._ops.length; i += 1) {
      if (this._ops[i] !== other._ops[i]) return false;
    }
    return true;
  }

  /**
   * Point at `progress` (0…1) for a keyframe `path` animation. With the default
   * linear calculation mode Core Animation gives every drawn segment the same
   * share of time and runs through it by curve parameter, not by arc length.
   */
  pointAtProgress(progress: number): Point {
    const p = this._pts;
    const segments = this._ops.reduce((n, op) => (op === MOVE ? n : n + 1), 0);
    if (segments === 0) return p.length >= 2 ? pt(p[0]!, p[1]!) : ZERO_POINT;
    const scaled = clamp(progress, 0, 1) * segments;
    const index = Math.min(segments - 1, Math.floor(scaled));
    const t = scaled - index;
    const u = 1 - t;
    let k = 0;
    let seen = -1;
    let cur = ZERO_POINT;
    let start = ZERO_POINT;
    for (const op of this._ops) {
      if (op === MOVE) {
        cur = pt(p[k]!, p[k + 1]!);
        start = cur;
        k += 2;
        continue;
      }
      seen += 1;
      const hit = seen === index;
      switch (op) {
        case LINE: {
          const e = pt(p[k]!, p[k + 1]!);
          if (hit) return pt(u * cur.x + t * e.x, u * cur.y + t * e.y);
          cur = e;
          k += 2;
          break;
        }
        case QUAD: {
          const c = pt(p[k]!, p[k + 1]!);
          const e = pt(p[k + 2]!, p[k + 3]!);
          if (hit) {
            return pt(
              u * u * cur.x + 2 * u * t * c.x + t * t * e.x,
              u * u * cur.y + 2 * u * t * c.y + t * t * e.y,
            );
          }
          cur = e;
          k += 4;
          break;
        }
        case CUBIC: {
          const c1 = pt(p[k]!, p[k + 1]!);
          const c2 = pt(p[k + 2]!, p[k + 3]!);
          const e = pt(p[k + 4]!, p[k + 5]!);
          if (hit) {
            const w0 = u * u * u;
            const w1 = 3 * u * u * t;
            const w2 = 3 * u * t * t;
            const w3 = t * t * t;
            return pt(
              w0 * cur.x + w1 * c1.x + w2 * c2.x + w3 * e.x,
              w0 * cur.y + w1 * c1.y + w2 * c2.y + w3 * e.y,
            );
          }
          cur = e;
          k += 6;
          break;
        }
        default:
          if (hit) return pt(u * cur.x + t * start.x, u * cur.y + t * start.y);
          cur = start;
      }
    }
    return cur;
  }
}

export function interpolatePath(a: CGPath, b: CGPath, f: number): CGPath {
  if (f <= 0) return a;
  if (f >= 1) return b;
  if (!a.sameTopology(b)) return f < 0.5 ? a : b;
  const ap = a.pts;
  const bp = b.pts;
  const pts = new Array<number>(ap.length);
  for (let i = 0; i < ap.length; i += 1) pts[i] = ap[i]! + (bp[i]! - ap[i]!) * f;
  return CGPath.raw(a.ops, pts);
}

// MARK: - Timing

export type TimingFunctionName = "linear" | "easeIn" | "easeOut" | "easeInEaseOut" | "default";

export class CAMediaTimingFunction {
  constructor(
    readonly c1x: number,
    readonly c1y: number,
    readonly c2x: number,
    readonly c2y: number,
  ) {}

  static named(name: TimingFunctionName): CAMediaTimingFunction {
    switch (name) {
      case "linear":
        return LINEAR;
      case "easeIn":
        return new CAMediaTimingFunction(0.42, 0, 1, 1);
      case "easeOut":
        return new CAMediaTimingFunction(0, 0, 0.58, 1);
      case "easeInEaseOut":
        return EASE_IN_OUT;
      default:
        return new CAMediaTimingFunction(0.25, 0.1, 0.25, 1);
    }
  }

  evaluate(x: number): number {
    if (this === LINEAR) return x;
    const xc = clamp(x, 0, 1);
    const { c1x, c1y, c2x, c2y } = this;
    const bx = (s: number): number => {
      const u = 1 - s;
      return 3 * u * u * s * c1x + 3 * u * s * s * c2x + s * s * s;
    };
    let s = xc;
    for (let i = 0; i < 8; i += 1) {
      const u = 1 - s;
      const err = bx(s) - xc;
      if (Math.abs(err) < 1e-7) break;
      const d = 3 * u * u * c1x + 6 * u * s * (c2x - c1x) + 3 * s * s * (1 - c2x);
      if (Math.abs(d) < 1e-6) break;
      s = clamp(s - err / d, 0, 1);
    }
    if (Math.abs(bx(s) - xc) > 1e-5) {
      let lo = 0;
      let hi = 1;
      s = xc;
      for (let i = 0; i < 40; i += 1) {
        const v = bx(s);
        if (Math.abs(v - xc) < 1e-7) break;
        if (v < xc) lo = s;
        else hi = s;
        s = (lo + hi) / 2;
      }
    }
    const u = 1 - s;
    return 3 * u * u * s * c1y + 3 * u * s * s * c2y + s * s * s;
  }
}

const LINEAR = new CAMediaTimingFunction(0, 0, 1, 1);
const EASE_IN_OUT = new CAMediaTimingFunction(0.42, 0, 0.58, 1);

export interface FrameRateRange {
  readonly minimum: number;
  readonly maximum: number;
  readonly preferred: number;
}

export function CAFrameRateRange(minimum: number, maximum: number, preferred: number): FrameRateRange {
  return { minimum, maximum, preferred };
}

let mediaTimeSource: () => number = () =>
  (typeof performance !== "undefined" ? performance.now() : Date.now()) / 1000;

/** CACurrentMediaTime(), in seconds. */
export function CACurrentMediaTime(): number {
  return mediaTimeSource();
}

/** Pins the media clock (tests and deterministic captures). */
export function setMediaTimeSource(source: (() => number) | null): void {
  mediaTimeSource =
    source ?? (() => (typeof performance !== "undefined" ? performance.now() : Date.now()) / 1000);
}

// MARK: - Animations

export type AnimValue = number | Point | Color | readonly Color[] | CGPath | Transform3D;

export abstract class CAAnimation {
  beginTime = 0;
  duration = 0;
  repeatCount = 0;
  isRemovedOnCompletion = true;
  preferredFrameRateRange: FrameRateRange | null = null;

  get effectiveDuration(): number {
    return this.duration > 0 ? this.duration : 0.25;
  }

  /** Local progress 0…1 at `now`, or null when the animation does not apply. */
  progress(now: number): number | null {
    const t = now - this.beginTime;
    if (t < 0) return null;
    const d = this.effectiveDuration;
    if (this.repeatCount === Infinity) {
      return (t % d) / d;
    }
    const repeats = Math.max(1, this.repeatCount);
    if (t >= d * repeats) return null;
    return (t % d) / d;
  }

  isFinished(now: number): boolean {
    if (this.repeatCount === Infinity) return false;
    return now - this.beginTime >= this.effectiveDuration * Math.max(1, this.repeatCount);
  }
}

export abstract class CAPropertyAnimation extends CAAnimation {
  isAdditive = false;

  constructor(readonly keyPath: string) {
    super();
  }

  abstract valueAt(u: number): AnimValue | undefined;
}

export class CABasicAnimation extends CAPropertyAnimation {
  fromValue: AnimValue | undefined = undefined;
  toValue: AnimValue | undefined = undefined;
  timingFunction: CAMediaTimingFunction | null = null;

  valueAt(u: number): AnimValue | undefined {
    if (this.fromValue === undefined || this.toValue === undefined) return this.toValue ?? this.fromValue;
    const f = this.timingFunction ? this.timingFunction.evaluate(u) : u;
    return interpolateValue(this.fromValue, this.toValue, f);
  }
}

export class CAKeyframeAnimation extends CAPropertyAnimation {
  values: readonly AnimValue[] | null = null;
  keyTimes: readonly number[] | null = null;
  timingFunctions: readonly CAMediaTimingFunction[] | null = null;
  /** Position keyframes along a path (see CGPath.pointAtProgress). */
  path: CGPath | null = null;

  valueAt(u: number): AnimValue | undefined {
    if (this.path) return this.path.pointAtProgress(u);
    const values = this.values;
    if (!values || values.length === 0) return undefined;
    if (values.length === 1) return values[0];
    const count = values.length;
    const keyTimes =
      this.keyTimes && this.keyTimes.length === count
        ? this.keyTimes
        : values.map((_, i) => i / (count - 1));
    if (u <= keyTimes[0]!) return values[0];
    for (let i = 1; i < count; i += 1) {
      const t1 = keyTimes[i]!;
      if (u <= t1) {
        const t0 = keyTimes[i - 1]!;
        const span = t1 - t0;
        const raw = span > 1e-9 ? (u - t0) / span : 1;
        const timing = this.timingFunctions?.[i - 1];
        const f = timing ? timing.evaluate(raw) : raw;
        return interpolateValue(values[i - 1]!, values[i]!, f);
      }
    }
    return values[count - 1];
  }
}

export type TransitionType = "fade";

/** A rendering of a layer captured just before its model changed. */
export interface LayerSnapshot {
  readonly image: CanvasImageSource;
  /** Device matrix of the layer when the image was captured. */
  readonly matrix: Affine;
}

export class CATransition extends CAAnimation {
  type: TransitionType = "fade";
  timingFunction: CAMediaTimingFunction | null = null;
  snapshot: LayerSnapshot | null = null;
}

function isPoint(v: AnimValue): v is Point {
  return typeof v === "object" && !Array.isArray(v) && "x" in v && "y" in v && !("tx" in v);
}

function isTransform(v: AnimValue): v is Transform3D {
  return typeof v === "object" && !Array.isArray(v) && "tx" in v;
}

function isColor(v: AnimValue): v is Color {
  return Array.isArray(v) && (v.length === 0 || typeof v[0] === "number");
}

function lerpColor(a: Color, b: Color, f: number): Color {
  return [lerp(a[0], b[0], f), lerp(a[1], b[1], f), lerp(a[2], b[2], f), lerp(a[3], b[3], f)];
}

export function interpolateValue(a: AnimValue, b: AnimValue, f: number): AnimValue {
  if (typeof a === "number" && typeof b === "number") return lerp(a, b, f);
  if (a instanceof CGPath && b instanceof CGPath) return interpolatePath(a, b, f);
  if (isColor(a) && isColor(b)) return lerpColor(a, b, f);
  if (Array.isArray(a) && Array.isArray(b)) {
    const ca = a as readonly Color[];
    const cb = b as readonly Color[];
    if (ca.length !== cb.length) return f < 0.5 ? ca : cb;
    return ca.map((c, i) => lerpColor(c, cb[i]!, f));
  }
  if (isTransform(a) && isTransform(b)) return lerpTransform(a, b, f);
  if (isPoint(a) && isPoint(b)) return pt(lerp(a.x, b.x, f), lerp(a.y, b.y, f));
  return f < 0.5 ? a : b;
}

// MARK: - Layers

export interface PresentationState {
  position: Point;
  transform: Transform3D;
  opacity: number;
  path: CGPath | null;
  colors: readonly Color[] | null;
  strokeColor: Color | null;
  fillColor: Color | null;
}

export class CALayer {
  bounds: Rect = ZERO_RECT;
  position: Point = ZERO_POINT;
  anchorPoint: Point = pt(0.5, 0.5);
  transform: Transform3D = CATransform3DIdentity;
  opacity = 1;
  isHidden = false;
  masksToBounds = false;
  cornerRadius = 0;
  allowsGroupOpacity = true;
  backgroundColor: Color | null = null;
  mask: CALayer | null = null;
  private _sublayers: CALayer[] = [];
  private _superlayer: CALayer | null = null;
  private readonly animations = new Map<string, CAAnimation>();

  get sublayers(): readonly CALayer[] {
    return this._sublayers;
  }

  get superlayer(): CALayer | null {
    return this._superlayer;
  }

  get frame(): Rect {
    return {
      x: this.position.x - this.anchorPoint.x * this.bounds.width,
      y: this.position.y - this.anchorPoint.y * this.bounds.height,
      width: this.bounds.width,
      height: this.bounds.height,
    };
  }

  set frame(r: Rect) {
    this.bounds = { x: this.bounds.x, y: this.bounds.y, width: r.width, height: r.height };
    this.position = pt(r.x + this.anchorPoint.x * r.width, r.y + this.anchorPoint.y * r.height);
  }

  addSublayer(layer: CALayer): void {
    layer.removeFromSuperlayer();
    this._sublayers.push(layer);
    layer._superlayer = this;
  }

  removeFromSuperlayer(): void {
    const parent = this._superlayer;
    if (!parent) return;
    parent._sublayers = parent._sublayers.filter((l) => l !== this);
    this._superlayer = null;
  }

  /** Adds (or replaces) an animation; a zero beginTime starts it now. */
  add(animation: CAAnimation, key: string): void {
    if (animation.beginTime === 0) animation.beginTime = CACurrentMediaTime();
    this.animations.delete(key);
    this.animations.set(key, animation);
  }

  animation(forKey: string): CAAnimation | undefined {
    return this.animations.get(forKey);
  }

  animationKeys(): string[] | null {
    return this.animations.size > 0 ? [...this.animations.keys()] : null;
  }

  removeAnimation(forKey: string): void {
    this.animations.delete(forKey);
  }

  removeAllAnimations(): void {
    this.animations.clear();
  }

  /** `convertTime(t, from: nil)`: these trees never change speed or time offset. */
  convertTime(t: number): number {
    return t;
  }

  protected modelState(): PresentationState {
    return {
      position: this.position,
      transform: this.transform,
      opacity: this.opacity,
      path: null,
      colors: null,
      strokeColor: null,
      fillColor: null,
    };
  }

  /** The presentation layer's animatable values at `now`. */
  presentation(now: number = CACurrentMediaTime()): PresentationState {
    const state = this.modelState();
    if (this.animations.size === 0) return state;
    let finished: string[] | null = null;
    for (const [key, anim] of this.animations) {
      if (anim.isFinished(now)) {
        if (anim.isRemovedOnCompletion) (finished ??= []).push(key);
        continue;
      }
      if (!(anim instanceof CAPropertyAnimation)) continue;
      const u = anim.progress(now);
      if (u === null) continue;
      const value = anim.valueAt(u);
      if (value === undefined) continue;
      applyAnimatedValue(state, anim.keyPath, value, anim.isAdditive);
    }
    if (finished) for (const key of finished) this.animations.delete(key);
    return state;
  }

  /** Active fade transition and its eased progress, if any. */
  activeTransition(now: number): { transition: CATransition; fraction: number } | null {
    let found: { transition: CATransition; fraction: number } | null = null;
    for (const anim of this.animations.values()) {
      if (!(anim instanceof CATransition)) continue;
      const u = anim.progress(now);
      if (u === null) continue;
      found = { transition: anim, fraction: anim.timingFunction ? anim.timingFunction.evaluate(u) : u };
    }
    return found;
  }

  /** True while any animation in this tree (including masks) is still running at `now`. */
  hasRunningAnimations(now: number): boolean {
    for (const anim of this.animations.values()) {
      if (!anim.isFinished(now)) return true;
    }
    if (this.mask?.hasRunningAnimations(now)) return true;
    return this._sublayers.some((l) => l.hasRunningAnimations(now));
  }

  /** Highest preferred frame rate among running animations in this tree. */
  preferredFrameRate(now: number): number {
    let best = 0;
    for (const anim of this.animations.values()) {
      if (anim.isFinished(now)) continue;
      best = Math.max(best, anim.preferredFrameRateRange?.preferred ?? 60);
    }
    if (this.mask) best = Math.max(best, this.mask.preferredFrameRate(now));
    for (const l of this._sublayers) best = Math.max(best, l.preferredFrameRate(now));
    return best;
  }

  /** Superlayer bounds space → this layer's bounds space. */
  localMatrix(state: PresentationState): Affine {
    const b = this.bounds;
    const toAnchor = translationAffine(
      -(this.anchorPoint.x * b.width) - b.x,
      -(this.anchorPoint.y * b.height) - b.y,
    );
    return concatAffine(
      translationAffine(state.position.x, state.position.y),
      concatAffine(transformAffine(state.transform), toAnchor),
    );
  }

  hasOwnContent(): boolean {
    return this.backgroundColor !== null;
  }
}

export type FillRule = "nonZero" | "evenOdd";
export type LineCap = "butt" | "round" | "square";
export type LineJoin = "miter" | "round" | "bevel";

export class CAShapeLayer extends CALayer {
  path: CGPath | null = null;
  fillColor: Color | null = BLACK;
  strokeColor: Color | null = null;
  lineWidth = 1;
  lineCap: LineCap = "butt";
  lineJoin: LineJoin = "miter";
  miterLimit = 10;
  fillRule: FillRule = "nonZero";

  protected override modelState(): PresentationState {
    const s = super.modelState();
    s.path = this.path;
    s.strokeColor = this.strokeColor;
    s.fillColor = this.fillColor;
    return s;
  }

  override hasOwnContent(): boolean {
    return super.hasOwnContent() || this.path !== null;
  }
}

export type GradientType = "axial" | "radial";

export class CAGradientLayer extends CALayer {
  type: GradientType = "axial";
  colors: readonly Color[] | null = null;
  locations: readonly number[] | null = null;
  startPoint: Point = pt(0.5, 0);
  endPoint: Point = pt(0.5, 1);

  protected override modelState(): PresentationState {
    const s = super.modelState();
    s.colors = this.colors;
    return s;
  }

  override hasOwnContent(): boolean {
    return super.hasOwnContent() || (this.colors !== null && this.colors.length > 0);
  }
}

function applyAnimatedValue(state: PresentationState, keyPath: string, value: AnimValue, additive: boolean): void {
  const num = typeof value === "number" ? value : 0;
  switch (keyPath) {
    case "opacity":
      state.opacity = additive ? state.opacity + num : num;
      return;
    case "position":
      if (isPoint(value)) {
        state.position = additive
          ? pt(state.position.x + value.x, state.position.y + value.y)
          : value;
      }
      return;
    case "position.x":
      state.position = pt(additive ? state.position.x + num : num, state.position.y);
      return;
    case "position.y":
      state.position = pt(state.position.x, additive ? state.position.y + num : num);
      return;
    case "transform":
      if (isTransform(value)) {
        state.transform = additive
          ? {
              tx: state.transform.tx + value.tx,
              ty: state.transform.ty + value.ty,
              rotation: state.transform.rotation + value.rotation,
              sx: state.transform.sx * value.sx,
              sy: state.transform.sy * value.sy,
            }
          : value;
      }
      return;
    case "transform.translation.x":
      state.transform = { ...state.transform, tx: additive ? state.transform.tx + num : num };
      return;
    case "transform.translation.y":
      state.transform = { ...state.transform, ty: additive ? state.transform.ty + num : num };
      return;
    case "transform.rotation.z":
    case "transform.rotation":
      state.transform = {
        ...state.transform,
        rotation: additive ? state.transform.rotation + num : num,
      };
      return;
    case "transform.scale":
      state.transform = additive
        ? { ...state.transform, sx: state.transform.sx + num, sy: state.transform.sy + num }
        : { ...state.transform, sx: num, sy: num };
      return;
    case "path":
      if (value instanceof CGPath) state.path = value;
      return;
    case "colors":
      if (Array.isArray(value)) state.colors = value as readonly Color[];
      return;
    case "strokeColor":
      if (isColor(value)) state.strokeColor = value;
      return;
    case "fillColor":
      if (isColor(value)) state.fillColor = value;
      return;
    default:
      return;
  }
}

// MARK: - Rendering

type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;

interface Surface {
  canvas: AnyCanvas;
  ctx: Ctx2D;
}

function makeSurface(width: number, height: number): Surface | null {
  let canvas: AnyCanvas;
  if (typeof OffscreenCanvas !== "undefined") {
    canvas = new OffscreenCanvas(width, height);
  } else if (typeof document !== "undefined") {
    const el = document.createElement("canvas");
    el.width = width;
    el.height = height;
    canvas = el;
  } else {
    return null;
  }
  const ctx = canvas.getContext("2d") as Ctx2D | null;
  return ctx ? { canvas, ctx } : null;
}

function resetSurface(s: Surface, width: number, height: number): void {
  if (s.canvas.width !== width) s.canvas.width = width;
  if (s.canvas.height !== height) s.canvas.height = height;
  const ctx = s.ctx;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = "source-over";
  ctx.clearRect(0, 0, width, height);
}

function css(color: Color, alpha: number): string {
  const a = clamp(color[3] * alpha, 0, 1);
  return `rgba(${color[0] * 255},${color[1] * 255},${color[2] * 255},${a})`;
}

function setMatrix(ctx: Ctx2D, m: Affine): void {
  ctx.setTransform(m.a, m.b, m.c, m.d, m.e, m.f);
}

function roundedRectPath(ctx: Ctx2D, r: Rect, radius: number): void {
  ctx.beginPath();
  if (radius > 0) {
    CGPath.roundedRect(r, radius, radius).replay(ctx);
  } else {
    ctx.rect(r.x, r.y, r.width, r.height);
  }
}

/**
 * Draws a CALayer tree into a canvas the way the macOS render server would:
 * contents, then sublayers in order, clipped by masksToBounds, masked by the
 * mask layer's alpha, faded by opacity and cross-dissolved by transitions.
 */
export class CARenderer {
  private readonly pool: Surface[] = [];
  private poolDepth = 0;
  private width = 0;
  private height = 0;

  constructor(private readonly target: AnyCanvas) {}

  /** Renders `root` with `scale` device pixels per point. */
  render(root: CALayer, now: number, scale: number): void {
    const ctx = this.target.getContext("2d") as Ctx2D | null;
    if (!ctx) return;
    this.width = this.target.width;
    this.height = this.target.height;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
    ctx.clearRect(0, 0, this.width, this.height);
    this.renderLayer(ctx, root, scaleAffine(scale, scale), 1, now);
  }

  /**
   * Captures `layer` (contents, sublayers and mask, without its own opacity)
   * as it looks at `now`, for a fade CATransition added after its model changes.
   */
  snapshot(root: CALayer, layer: CALayer, now: number, scale: number): LayerSnapshot | null {
    this.width = this.target.width;
    this.height = this.target.height;
    if (this.width <= 0 || this.height <= 0) return null;
    const chain = layerPath(root, layer);
    if (!chain) return null;
    let m = scaleAffine(scale, scale);
    for (const l of chain) m = concatAffine(m, l.localMatrix(l.presentation(now)));
    const surface = makeSurface(this.width, this.height);
    if (!surface) return null;
    resetSurface(surface, this.width, this.height);
    this.drawLayerBody(surface.ctx, layer, layer.presentation(now), m, 1, now, true);
    return { image: surface.canvas, matrix: m };
  }

  private acquire(): Surface | null {
    const index = this.poolDepth;
    let surface = this.pool[index];
    if (!surface) {
      const made = makeSurface(this.width, this.height);
      if (!made) return null;
      surface = made;
      this.pool.push(surface);
    }
    this.poolDepth += 1;
    resetSurface(surface, this.width, this.height);
    return surface;
  }

  private release(): void {
    this.poolDepth = Math.max(0, this.poolDepth - 1);
  }

  private renderLayer(
    ctx: Ctx2D,
    layer: CALayer,
    parent: Affine,
    inheritedAlpha: number,
    now: number,
  ): void {
    if (layer.isHidden) return;
    const state = layer.presentation(now);
    const opacity = clamp(state.opacity, 0, 1);
    if (opacity <= 0 || inheritedAlpha <= 0) return;
    const m = concatAffine(parent, layer.localMatrix(state));
    const transition = layer.activeTransition(now);
    const drawables = (layer.hasOwnContent() ? 1 : 0) + layer.sublayers.filter((l) => !l.isHidden).length;
    const needsGroup =
      layer.mask !== null ||
      transition !== null ||
      (opacity < 1 && layer.allowsGroupOpacity && drawables > 1);

    if (!needsGroup) {
      this.drawLayerBody(ctx, layer, state, m, inheritedAlpha * opacity, now, false);
      return;
    }

    const group = this.acquire();
    if (!group) return;
    if (transition) {
      const fresh = this.acquire();
      if (fresh) {
        this.drawLayerBody(fresh.ctx, layer, state, m, 1, now, true);
        const g = group.ctx;
        const snap = transition.transition.snapshot;
        if (snap) {
          setMatrix(g, concatAffine(m, invertAffine(snap.matrix)));
          g.globalAlpha = 1 - transition.fraction;
          g.drawImage(snap.image, 0, 0);
        }
        g.setTransform(1, 0, 0, 1, 0, 0);
        g.globalCompositeOperation = "lighter";
        g.globalAlpha = transition.fraction;
        g.drawImage(fresh.canvas, 0, 0);
        g.globalCompositeOperation = "source-over";
        g.globalAlpha = 1;
        this.release();
      }
    } else {
      this.drawLayerBody(group.ctx, layer, state, m, 1, now, true);
    }
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = inheritedAlpha * opacity;
    ctx.drawImage(group.canvas, 0, 0);
    ctx.restore();
    this.release();
  }

  /** Contents + sublayers (+ mask when `applyMask`), at alpha `alpha`. */
  private drawLayerBody(
    ctx: Ctx2D,
    layer: CALayer,
    state: PresentationState,
    m: Affine,
    alpha: number,
    now: number,
    applyMask: boolean,
  ): void {
    const clips = layer.masksToBounds;
    if (clips) {
      ctx.save();
      setMatrix(ctx, m);
      roundedRectPath(ctx, layer.bounds, layer.cornerRadius);
      ctx.clip();
    }
    this.drawContents(ctx, layer, state, m, alpha);
    for (const sub of layer.sublayers) this.renderLayer(ctx, sub, m, alpha, now);
    if (clips) ctx.restore();

    if (applyMask && layer.mask) {
      const maskSurface = this.acquire();
      if (maskSurface) {
        this.renderLayer(maskSurface.ctx, layer.mask, m, 1, now);
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = "destination-in";
        ctx.drawImage(maskSurface.canvas, 0, 0);
        ctx.restore();
        this.release();
      }
    }
  }

  private drawContents(ctx: Ctx2D, layer: CALayer, state: PresentationState, m: Affine, alpha: number): void {
    if (layer.backgroundColor && layer.backgroundColor[3] > 0) {
      setMatrix(ctx, m);
      roundedRectPath(ctx, layer.bounds, layer.cornerRadius);
      ctx.fillStyle = css(layer.backgroundColor, alpha);
      ctx.fill();
    }
    if (layer instanceof CAShapeLayer) {
      drawShape(ctx, layer, state, m, alpha);
    } else if (layer instanceof CAGradientLayer) {
      drawGradient(ctx, layer, state, m, alpha);
    }
  }
}

/** Layers from `root` down to `target`, through sublayers and masks. */
function layerPath(root: CALayer, target: CALayer): CALayer[] | null {
  if (root === target) return [root];
  if (root.mask) {
    const found = layerPath(root.mask, target);
    if (found) return [root, ...found];
  }
  for (const sub of root.sublayers) {
    const found = layerPath(sub, target);
    if (found) return [root, ...found];
  }
  return null;
}

function drawShape(ctx: Ctx2D, layer: CAShapeLayer, state: PresentationState, m: Affine, alpha: number): void {
  const path = state.path;
  if (!path || path.isEmpty) return;
  setMatrix(ctx, m);
  ctx.beginPath();
  path.replay(ctx);
  const fill = state.fillColor;
  if (fill && fill[3] > 0) {
    ctx.fillStyle = css(fill, alpha);
    ctx.fill(layer.fillRule === "evenOdd" ? "evenodd" : "nonzero");
  }
  const stroke = state.strokeColor;
  if (stroke && stroke[3] > 0 && layer.lineWidth > 0) {
    ctx.lineWidth = layer.lineWidth;
    ctx.lineCap = layer.lineCap;
    ctx.lineJoin = layer.lineJoin;
    ctx.miterLimit = layer.miterLimit;
    ctx.strokeStyle = css(stroke, alpha);
    ctx.stroke();
  }
}

function drawGradient(ctx: Ctx2D, layer: CAGradientLayer, state: PresentationState, m: Affine, alpha: number): void {
  const colors = state.colors;
  const b = layer.bounds;
  if (!colors || colors.length < 2 || b.width <= 0 || b.height <= 0) return;
  const count = colors.length;
  const locations =
    layer.locations && layer.locations.length === count
      ? layer.locations
      : colors.map((_, i) => i / (count - 1));
  const sx = b.x + layer.startPoint.x * b.width;
  const sy = b.y + layer.startPoint.y * b.height;
  const ex = b.x + layer.endPoint.x * b.width;
  const ey = b.y + layer.endPoint.y * b.height;
  let gradient: CanvasGradient;
  if (layer.type === "radial") {
    const rx = Math.abs(ex - sx);
    const ry = Math.abs(ey - sy);
    if (rx <= 0 || ry <= 0) return;
    setMatrix(ctx, concatAffine(m, concatAffine(translationAffine(sx, sy), scaleAffine(rx, ry))));
    gradient = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    addStops(gradient, colors, locations, alpha);
    ctx.fillStyle = gradient;
    ctx.fillRect((b.x - sx) / rx, (b.y - sy) / ry, b.width / rx, b.height / ry);
    return;
  }
  setMatrix(ctx, m);
  gradient = ctx.createLinearGradient(sx, sy, ex, ey);
  addStops(gradient, colors, locations, alpha);
  ctx.fillStyle = gradient;
  ctx.fillRect(b.x, b.y, b.width, b.height);
}

function addStops(gradient: CanvasGradient, colors: readonly Color[], locations: readonly number[], alpha: number): void {
  let last = 0;
  colors.forEach((color, i) => {
    const offset = clamp(Math.max(last, locations[i] ?? 0), 0, 1);
    last = offset;
    gradient.addColorStop(offset, css(color, alpha));
  });
}
