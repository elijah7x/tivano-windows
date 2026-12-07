// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-07.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
//
// The slice of SwiftUI's GraphicsContext that WeatherCanvas.swift draws with,
// on Canvas 2D: fills and strokes with colour, linear and radial gradient
// shadings, a value-type `opacity`, and `drawLayer` with a blur filter.

import { CGPath, scaleAffine, type Color, type LineCap, type LineJoin, type Point } from "./coreAnimation";

type Ctx2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
type AnyCanvas = HTMLCanvasElement | OffscreenCanvas;

/** `null` is SwiftUI's `.clear`. */
export interface GradientStop {
  readonly color: Color | null;
  readonly location: number;
}

export type Shading =
  | { readonly kind: "color"; readonly color: Color }
  | {
      readonly kind: "linear";
      readonly stops: readonly GradientStop[];
      readonly startPoint: Point;
      readonly endPoint: Point;
    }
  | {
      readonly kind: "radial";
      readonly stops: readonly GradientStop[];
      readonly center: Point;
      readonly startRadius: number;
      readonly endRadius: number;
    };

export interface StrokeStyle {
  readonly lineWidth: number;
  readonly lineCap?: LineCap;
  readonly lineJoin?: LineJoin;
}

export const color = (value: Color): Shading => ({ kind: "color", color: value });

export const linearGradient = (
  stops: readonly GradientStop[],
  startPoint: Point,
  endPoint: Point,
): Shading => ({ kind: "linear", stops, startPoint, endPoint });

export const radialGradient = (
  stops: readonly GradientStop[],
  center: Point,
  startRadius: number,
  endRadius: number,
): Shading => ({ kind: "radial", stops, center, startRadius, endRadius });

function css(c: Color, alpha = c[3]): string {
  return `rgba(${c[0] * 255},${c[1] * 255},${c[2] * 255},${Math.min(1, Math.max(0, alpha))})`;
}

/**
 * SwiftUI interpolates premultiplied colours, so a ramp to `.clear` keeps its
 * hue; canvas gradients interpolate unpremultiplied ones. A clear stop is
 * therefore written in its neighbours' colours at zero alpha.
 */
export function canvasStops(stops: readonly GradientStop[]): Array<{ offset: number; css: string }> {
  const out: Array<{ offset: number; css: string }> = [];
  stops.forEach((stop, i) => {
    const offset = Math.min(1, Math.max(0, stop.location));
    if (stop.color) {
      out.push({ offset, css: css(stop.color) });
      return;
    }
    const before = stops[i - 1]?.color ?? null;
    const after = stops[i + 1]?.color ?? null;
    if (before) out.push({ offset, css: css(before, 0) });
    if (after) out.push({ offset, css: css(after, 0) });
    if (!before && !after) out.push({ offset, css: "rgba(0,0,0,0)" });
  });
  return out;
}

/** Offscreen surfaces reused between frames, one per nesting level and scale. */
export class LayerPool {
  private readonly surfaces = new Map<string, { canvas: AnyCanvas; ctx: Ctx2D }>();

  acquire(
    key: string,
    width: number,
    height: number,
    colorType: "unorm8" | "float16",
  ): { canvas: AnyCanvas; ctx: Ctx2D } | null {
    let surface = this.surfaces.get(key);
    if (!surface) {
      if (typeof OffscreenCanvas === "undefined") return null;
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext("2d", { colorType });
      if (!ctx) return null;
      surface = { canvas, ctx };
      this.surfaces.set(key, surface);
    }
    if (surface.canvas.width !== width) surface.canvas.width = width;
    if (surface.canvas.height !== height) surface.canvas.height = height;
    surface.ctx.setTransform(1, 0, 0, 1, 0, 0);
    surface.ctx.globalAlpha = 1;
    surface.ctx.filter = "none";
    surface.ctx.clearRect(0, 0, width, height);
    return surface;
  }

  clear(): void {
    this.surfaces.clear();
  }
}

export class GraphicsContext {
  opacity = 1;

  constructor(
    private readonly ctx: Ctx2D,
    /** Canvas size in points. */
    private readonly width: number,
    private readonly height: number,
    /** Device pixels per point. */
    private readonly scale: number,
    private readonly pool: LayerPool,
    private readonly depth = 0,
  ) {}

  /** GraphicsContext is a value type: changes to a copy leave the original alone. */
  copy(): GraphicsContext {
    const next = new GraphicsContext(this.ctx, this.width, this.height, this.scale, this.pool, this.depth);
    next.opacity = this.opacity;
    return next;
  }

  fill(path: CGPath, shading: Shading): void {
    const style = this.style(shading);
    if (!style || this.opacity <= 0) return;
    this.ctx.globalAlpha = this.opacity;
    this.ctx.fillStyle = style;
    this.ctx.beginPath();
    path.replay(this.ctx);
    this.ctx.fill();
  }

  stroke(path: CGPath, shading: Shading, stroke: StrokeStyle): void {
    const style = this.style(shading);
    if (!style || this.opacity <= 0) return;
    this.ctx.globalAlpha = this.opacity;
    this.ctx.strokeStyle = style;
    this.ctx.lineWidth = stroke.lineWidth;
    this.ctx.lineCap = stroke.lineCap ?? "butt";
    this.ctx.lineJoin = stroke.lineJoin ?? "miter";
    this.ctx.beginPath();
    path.replay(this.ctx);
    this.ctx.stroke();
  }

  /**
   * `drawLayer { $0.addFilter(.blur(radius:)) … }`. The layer is unbounded on
   * macOS, so it is drawn with a margin wide enough that nothing is cut off
   * before blurring. The layer only keeps the detail its blur leaves visible: a
   * wide blur covers 6 layer pixels, a narrow one 2. Against full-resolution
   * layers that changes no pixel by more than a level or two, and it takes a
   * software-rendered frame from about 100 ms to under 30 ms. Enlarging the
   * faint wide ones would show the steps between 8-bit colours as blocks, so
   * those layers are half-float.
   */
  drawLayer(blurRadius: number, draw: (layer: GraphicsContext) => void): void {
    if (this.opacity <= 0) return;
    const isWide = blurRadius > 6;
    const layerScale = Math.min(this.scale, (isWide ? 6 : 2) / blurRadius);
    const colorType = isWide ? "float16" : "unorm8";
    const margin = Math.ceil(blurRadius * 3);
    const pw = Math.max(1, Math.ceil((this.width + margin * 2) * layerScale));
    const ph = Math.max(1, Math.ceil((this.height + margin * 2) * layerScale));
    const surface = this.pool.acquire(`${this.depth}:${layerScale}`, pw, ph, colorType);
    if (!surface) return;
    surface.ctx.setTransform(layerScale, 0, 0, layerScale, margin * layerScale, margin * layerScale);
    draw(new GraphicsContext(surface.ctx, this.width, this.height, layerScale, this.pool, this.depth + 1));

    const blurred = this.pool.acquire(`${this.depth}:${layerScale}:blur`, pw, ph, colorType);
    if (!blurred) return;
    blurred.ctx.filter = `blur(${blurRadius * layerScale}px)`;
    blurred.ctx.drawImage(surface.canvas, 0, 0);
    blurred.ctx.filter = "none";

    this.ctx.globalAlpha = this.opacity;
    this.ctx.imageSmoothingEnabled = true;
    this.ctx.imageSmoothingQuality = "low";
    this.ctx.drawImage(blurred.canvas, -margin, -margin, pw / layerScale, ph / layerScale);
  }

  private style(shading: Shading): string | CanvasGradient | null {
    if (shading.kind === "color") return css(shading.color);
    let gradient: CanvasGradient;
    if (shading.kind === "linear") {
      gradient = this.ctx.createLinearGradient(
        shading.startPoint.x,
        shading.startPoint.y,
        shading.endPoint.x,
        shading.endPoint.y,
      );
    } else {
      if (!(shading.endRadius > 0)) return null;
      const { x, y } = shading.center;
      gradient = this.ctx.createRadialGradient(x, y, shading.startRadius, x, y, shading.endRadius);
    }
    for (const stop of canvasStops(shading.stops)) gradient.addColorStop(stop.offset, stop.css);
    return gradient;
  }
}

/** A context for `canvas`, cleared, with one unit per point. */
export function beginFrame(
  canvas: AnyCanvas,
  width: number,
  height: number,
  scale: number,
  pool: LayerPool,
): GraphicsContext | null {
  const ctx = canvas.getContext("2d") as Ctx2D | null;
  if (!ctx) return null;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.filter = "none";
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  const m = scaleAffine(scale, scale);
  ctx.setTransform(m.a, m.b, m.c, m.d, m.e, m.f);
  return new GraphicsContext(ctx, width, height, scale, pool);
}
