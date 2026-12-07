// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-07.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
//
// The weather scenes are ported from Swift. Every expected number here was
// printed by the macOS v3.2.2 code or sampled from Core Animation itself, not by
// the port.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CACurrentMediaTime,
  CAMediaTimingFunction,
  CARenderer,
  CGPath,
  pt,
  setMediaTimeSource,
} from "../src/renderer/weather/coreAnimation";
import { canvasStops } from "../src/renderer/weather/graphicsContext";
import { PortholeWeatherView } from "../src/renderer/weather/portholeWeatherView";
import {
  WeatherCanvasRenderer,
  descriptors,
  isActive,
  strength,
  timeIntervalSinceReferenceDate,
} from "../src/renderer/weather/weatherCanvas";
import type { WeatherKind } from "../src/shared/skylight";

/** A 2D context that counts drawing calls and rejects any non-finite number. */
class RecordingContext {
  readonly calls = new Map<string, number>();
  constructor(readonly canvas: { width: number; height: number }) {
    const gradient = {
      addColorStop: (offset: number, css: string): void => {
        if (!(offset >= 0 && offset <= 1) || css.includes("NaN")) throw new Error(`stop ${offset} ${css}`);
      },
    };
    return new Proxy(this, {
      get: (target, name: string) => {
        if (name === "canvas" || name === "calls") return target[name];
        return (...args: unknown[]) => {
          for (const arg of args) {
            if (typeof arg === "number" && !Number.isFinite(arg)) {
              throw new Error(`${name}(${args.join(", ")})`);
            }
          }
          target.calls.set(name, (target.calls.get(name) ?? 0) + 1);
          return name.startsWith("create") ? gradient : undefined;
        };
      },
      set: (_target, name: string, value: unknown) => {
        if (typeof value === "number" && !Number.isFinite(value)) throw new Error(`${name} = ${value}`);
        if (typeof value === "string" && value.includes("NaN")) throw new Error(`${name} = ${value}`);
        return true;
      },
    });
  }
}

class RecordingCanvas {
  readonly context: RecordingContext;
  constructor(public width: number, public height: number) {
    this.context = new RecordingContext(this);
  }
  getContext(): RecordingContext {
    return this.context;
  }
  count(name: string): number {
    return this.context.calls.get(name) ?? 0;
  }
}

vi.stubGlobal("OffscreenCanvas", RecordingCanvas);

function canvas(width: number, height: number): RecordingCanvas & HTMLCanvasElement {
  return new RecordingCanvas(width, height) as RecordingCanvas & HTMLCanvasElement;
}

const KINDS: readonly WeatherKind[] = ["idle", "awaiting", "done", "failed"];

afterEach(() => setMediaTimeSource(null));

describe("Core Animation model", () => {
  it("moves along a path by curve parameter, as a linear keyframe animation does", () => {
    const path = new CGPath();
    path.move(pt(-18, 20));
    path.addCurve(pt(270, 11), pt(74.4, 14), pt(168.64, 22.5));
    const sampled: Array<[number, number, number]> = [
      [0.0999, 9.753, 18.602],
      [0.2997, 65.715, 17.584],
      [0.4995, 122.497, 17.563],
      [0.6993, 180.351, 16.887],
      [0.8991, 239.53, 13.906],
      [0.999, 269.696, 11.034],
    ];
    for (const [progress, x, y] of sampled) {
      const p = path.pointAtProgress(progress);
      expect(p.x).toBeCloseTo(x, 2);
      expect(p.y).toBeCloseTo(y, 2);
    }
  });

  it("uses the system timing curves", () => {
    const points = (name: "easeIn" | "easeOut" | "easeInEaseOut" | "default"): number[] => {
      const f = CAMediaTimingFunction.named(name);
      return [f.c1x, f.c1y, f.c2x, f.c2y];
    };
    expect(points("easeIn")).toEqual([0.42, 0, 1, 1]);
    expect(points("easeOut")).toEqual([0, 0, 0.58, 1]);
    expect(points("easeInEaseOut")).toEqual([0.42, 0, 0.58, 1]);
    expect(points("default")).toEqual([0.25, 0.1, 0.25, 1]);
    expect(CAMediaTimingFunction.named("easeInEaseOut").evaluate(0.5)).toBeCloseTo(0.5, 6);
  });
});

describe("porthole scene", () => {
  const scene = (width: number, isDark: boolean) => {
    let now = 1000;
    setMediaTimeSource(() => now);
    const target = canvas(width * 2, 128);
    const renderer = new CARenderer(target);
    const view = new PortholeWeatherView({ width, height: 64 });
    view.setHost({
      snapshot: (layer) => renderer.snapshot(view.layer, layer, CACurrentMediaTime(), 2),
      setNeedsDisplay: () => {},
    });
    view.setEffectiveAppearance({ isDark, isHighContrast: false, reduceMotion: false });
    view.setWindow(true);
    return {
      view,
      target,
      at(seconds: number): number {
        now = 1000 + seconds;
        const before = target.count("stroke") + target.count("fill") + target.count("drawImage");
        renderer.render(view.layer, now, 2);
        return target.count("stroke") + target.count("fill") + target.count("drawImage") - before;
      },
    };
  };

  it("draws every weather at every time of day, still and moving", () => {
    for (const width of [190, 248, 420]) {
      for (const isDark of [false, true]) {
        for (const hour of [6, 13, 18, 23]) {
          const { view, at } = scene(width, isDark);
          const clock = new Date(2026, 11, 4, hour);
          for (const kind of KINDS) {
            for (const animating of [false, true]) {
              view.configure({ kind, count: kind === "idle" ? 0 : 2 }, animating, true, clock);
              for (const t of [0, 0.2, 3.7, 61]) expect(at(t)).toBeGreaterThan(0);
            }
          }
          view.dispose();
        }
      }
    }
  });

  it("asks for frames only while something moves", () => {
    const { view } = scene(248, false);
    const clock = new Date(2026, 11, 4, 13);
    view.configure({ kind: "idle", count: 0 }, true, true, clock);
    expect(view.layer.preferredFrameRate(1010)).toBeGreaterThanOrEqual(15);
    view.configure({ kind: "idle", count: 0 }, false, true, clock);
    expect(view.needsFrames(1060)).toBe(false);
    expect(view.layer.preferredFrameRate(1060)).toBe(0);
    view.dispose();
  });

  it("follows the clock", () => {
    const { view } = scene(248, false);
    for (const [hour, period] of [[5, "dawn"], [8, "day"], [17, "dusk"], [20, "night"], [4, "night"]] as const) {
      view.configure({ kind: "idle", count: 0 }, false, true, new Date(2026, 11, 4, hour));
      expect(view.currentSkyPeriod).toBe(period);
    }
    view.dispose();
  });
});

describe("full-window weather", () => {
  it("places the same streams, leaves, drops and ripples as macOS", () => {
    const near = (actual: object, expected: readonly unknown[]): void => {
      const values = Object.values(actual);
      expect(values).toHaveLength(expected.length);
      values.forEach((value, i) => {
        if (typeof value === "number") expect(value).toBeCloseTo(expected[i] as number, 4);
        else expect(value).toBe(expected[i]);
      });
    };
    near(descriptors.slipstreams[4]!, [0.34, 372.34518, 5.124821, 86.129533, 30.961629, 8.721206, 0.506041, 6.254865, 1]);
    near(descriptors.windLeaves[3]!, [true, 0.608813, 0.54, 11.027158, 54.874827, 23.199615, 15.678964, 0.702317, 1.183595, 0.816265, 2.431768]);
    near(descriptors.rainThreads[0]!, [false, 0.284412, 332.361812, 38.208802, 0.178141, 0.017292]);
    near(descriptors.rainThreads[65]!, [true, 0.046397, 455.384188, 55.276575, 0.16425, 0.984589]);
    near(descriptors.groundRipples[7]!, [0.618359, 9.990824, 23.154075, 0.494371, 0.372663, 7.276476]);
  });

  it("fades one pulse in and out, sooner once released", () => {
    const start = 1000;
    const released = start + 2.7;
    const expected: Array<[number, number, number]> = [
      [0, 0, 0],
      [0.3, 0.198251, 0.198251],
      [0.525, 0.5, 0.5],
      [1.05, 1, 1],
      [3, 1, 0.763814],
      [5.55, 1, 0],
      [6, 0.835638, 0],
      [7, 0.078087, 0],
      [7.3, 0, 0],
    ];
    for (const [elapsed, plain, afterRelease] of expected) {
      expect(strength(start + elapsed, start)).toBeCloseTo(plain, 5);
      expect(strength(start + elapsed, start, released)).toBeCloseTo(afterRelease, 5);
    }
    expect(isActive(start + 7.2, start)).toBe(true);
    expect(isActive(start + 7.31, start)).toBe(false);
    expect(isActive(released + 0.96, start, released)).toBe(false);
    expect(isActive(start, null)).toBe(false);
    expect(timeIntervalSinceReferenceDate(Date.UTC(2001, 0, 1))).toBe(0);
  });

  it("draws wind, sun and rain at any size, and nothing when idle", () => {
    for (const kind of KINDS) {
      for (const isDark of [false, true]) {
        for (const size of [{ width: 1100, height: 720 }, { width: 480, height: 320 }, { width: 0, height: 0 }]) {
          const target = canvas(size.width * 1.5, size.height * 1.5);
          const renderer = new WeatherCanvasRenderer(target);
          for (const elapsed of [0.1, 1.9, 3.3, 5.8, 7.2]) {
            const pulseStart = 818000000.4;
            renderer.draw(
              { kind, pulseStart, releaseStart: null, holdsSteady: false, backdropOpacity: 0.5, isDark },
              pulseStart + elapsed,
              size,
              1.5,
            );
          }
          const drawn = target.count("fill") + target.count("drawImage");
          if (kind === "idle" || size.width === 0) expect(drawn).toBe(0);
          else expect(drawn).toBeGreaterThan(0);
        }
      }
    }
  });

  it("fades gradients to clear without darkening them", () => {
    const tint = [1, 0.5, 0, 0.8] as const;
    expect(canvasStops([{ color: null, location: 0 }, { color: tint, location: 0.5 }, { color: null, location: 1 }])).toEqual([
      { offset: 0, css: "rgba(255,127.5,0,0)" },
      { offset: 0.5, css: "rgba(255,127.5,0,0.8)" },
      { offset: 1, css: "rgba(255,127.5,0,0)" },
    ]);
  });
});
