// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-07.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
//
// Port of GlobalWeatherLayer.swift (macOS v3.2.2): one pulse of wind, sun or rain
// behind the sidebar and the conversation. The drawing is ../weather/weatherCanvas.

import type React from "react";
import { useEffect, useRef, useState } from "react";
import type { ChatThread, Project } from "../../shared/types";
import {
  IDLE_WEATHER_SNAPSHOT,
  globalWeatherAction,
  resolveGlobalWeatherSnapshot,
  type GlobalWeatherInput,
  type WeatherKind,
} from "../../shared/skylight";
import type { WeatherFlashStatus } from "../client";
import { useAppPaused, usePrefersReducedMotion } from "../appActivity";
import { isDarkAppearance, observeCanvasSize } from "../weather/canvasDisplay";
import type { Size } from "../weather/coreAnimation";
import {
  WeatherCanvasRenderer,
  isActive as isPulseActive,
  pulseDuration,
  releaseDuration,
  timeIntervalSinceReferenceDate,
} from "../weather/weatherCanvas";

interface Playback {
  readonly kind: WeatherKind;
  readonly count: number;
  readonly pulseStart: number;
  readonly releaseStart: number | null;
}

const STILL: GlobalWeatherInput = {
  weather: { kind: "idle", count: 0 },
  hasRunningWork: false,
  canAnimate: false,
};

function dateNow(): number {
  return timeIntervalSinceReferenceDate(Date.now());
}

export function GlobalWeatherLayer(props: {
  threads: readonly ChatThread[];
  projects?: readonly Project[] | undefined;
  finishFlashes?: Readonly<Record<string, WeatherFlashStatus>> | undefined;
  backdropOpacity: number;
}): React.JSX.Element | null {
  const appPaused = useAppPaused();
  const reduceMotion = usePrefersReducedMotion();
  const canAnimate = !appPaused && !reduceMotion;
  const snapshot = canAnimate
    ? resolveGlobalWeatherSnapshot(props.threads, props.projects, props.finishFlashes)
    : IDLE_WEATHER_SNAPSHOT;
  const { kind, count, hasRunningWork } = snapshot;

  const [playback, setPlayback] = useState<Playback | null>(null);
  const previousRef = useRef<GlobalWeatherInput>(STILL);

  useEffect(() => {
    const previous = previousRef.current;
    const next: GlobalWeatherInput = { weather: { kind, count }, hasRunningWork, canAnimate };
    previousRef.current = next;
    setPlayback((current) => {
      switch (globalWeatherAction(previous, next, current !== null)) {
        case "none":
          return current;
        case "stop":
          return null;
        case "release":
          return current && { ...current, releaseStart: dateNow() };
        case "play":
          return { kind, count, pulseStart: dateNow(), releaseStart: null };
      }
    });
  }, [kind, count, hasRunningWork, canAnimate]);

  useEffect(() => {
    if (!playback) return;
    const end =
      playback.releaseStart === null
        ? playback.pulseStart + pulseDuration
        : playback.releaseStart + releaseDuration;
    const timer = window.setTimeout(
      () => setPlayback((current) => (current === playback ? null : current)),
      Math.max(0, end - dateNow()) * 1000,
    );
    return () => window.clearTimeout(timer);
  }, [playback]);

  if (!playback || !canAnimate) return null;
  return (
    <div
      className="weather-window-layer"
      aria-hidden="true"
      data-weather={playback.kind}
      data-count={playback.count}
      data-releasing={playback.releaseStart === null ? "false" : "true"}
    >
      <WeatherCanvas playback={playback} backdropOpacity={props.backdropOpacity} />
    </div>
  );
}

const FRAME_INTERVAL_MS = 1000 / 30;

function WeatherCanvas(props: { playback: Playback; backdropOpacity: number }): React.JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const propsRef = useRef(props);
  propsRef.current = props;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const renderer = new WeatherCanvasRenderer(canvas);
    let size: Size = { width: 0, height: 0 };
    let scale = 1;
    let lastDraw = -Infinity;

    const draw = (): void => {
      const { playback, backdropOpacity } = propsRef.current;
      renderer.draw(
        {
          kind: playback.kind,
          pulseStart: playback.pulseStart,
          releaseStart: playback.releaseStart,
          holdsSteady: false,
          backdropOpacity,
          isDark: isDarkAppearance(),
        },
        dateNow(),
        size,
        scale,
      );
    };

    const stopObserving = observeCanvasSize(canvas, (nextSize, nextScale) => {
      size = nextSize;
      scale = nextScale;
      draw();
    });

    let frame = requestAnimationFrame(function tick(time) {
      frame = requestAnimationFrame(tick);
      if (time - lastDraw < FRAME_INTERVAL_MS - 8) return;
      const { pulseStart, releaseStart } = propsRef.current.playback;
      if (!isPulseActive(dateNow(), pulseStart, releaseStart)) return;
      lastDraw = time;
      draw();
    });

    return () => {
      cancelAnimationFrame(frame);
      stopObserving();
      renderer.dispose();
    };
  }, []);

  return <canvas ref={canvasRef} />;
}
