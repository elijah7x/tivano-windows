// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-07.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
//
// Port of SidebarPorthole.swift and PortholeWeatherCard in
// Tivano/UI/Common/PortholeWeatherView.swift (macOS v3.4.0): the small
// scene at the top of the sidebar. The scene itself is ../weather.

import type React from "react";
import { useEffect, useReducer, useRef } from "react";
import type { ChatThread, Project } from "../../shared/types";
import {
  PortholeHold,
  portholeWeatherFromSnapshot,
  type HeroWeather,
} from "../../shared/skylight";
import type { WeatherFlashStatus } from "../client";
import { useAppPaused, useInView, usePrefersReducedMotion } from "../appActivity";
import { PortholeCanvas } from "../weather/portholeCanvas";
import { useGlobalWeatherSnapshot } from "../weather/globalWeatherCenter";

export function SidebarPorthole(props: {
  threads: readonly ChatThread[];
  projects?: readonly Project[] | undefined;
  finishFlashes?: Readonly<Record<string, WeatherFlashStatus>> | undefined;
  limitResumesAt?: Readonly<Record<string, number>> | undefined;
  activeTaskThreadIds?: readonly string[] | undefined;
  settingsOpen?: boolean | undefined;
  isDragging?: boolean | undefined;
  revision?: unknown;
}): React.JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null);
  const appPaused = useAppPaused();
  const inView = useInView(rootRef);
  const reduceMotion = usePrefersReducedMotion();
  const holdRef = useRef<PortholeHold>(null);
  const hold = (holdRef.current ??= new PortholeHold());
  const [, refresh] = useReducer((n: number) => n + 1, 0);

  const isActive = !props.settingsOpen;
  const observed = useGlobalWeatherSnapshot(isActive, {
    threads: props.threads,
    projects: props.projects,
    finishFlashes: props.finishFlashes,
    limitResumesAt: props.limitResumesAt,
    activeTaskThreadIds: props.activeTaskThreadIds,
    revision: props.revision,
  });
  const observing = isActive && observed.ready;
  const live = observing
    ? portholeWeatherFromSnapshot(observed.snapshot)
    : hold.lastLiveWeather;
  const weather = hold.effectiveWeather(observing, live, performance.now());
  const animating = isActive && !appPaused && inView && !reduceMotion && !props.isDragging;

  useEffect(() => {
    hold.sync(observing, { kind: live.kind, count: live.count }, performance.now());
    const { deadline } = hold;
    if (deadline === null) return;
    const timer = window.setTimeout(() => {
      hold.expire(deadline, observing);
      refresh();
    }, Math.max(0, deadline - performance.now()));
    return () => window.clearTimeout(timer);
  }, [hold, observing, live.kind, live.count]);

  return (
    <div
      ref={rootRef}
      className="skylight"
      aria-hidden="true"
      data-weather={weather.kind}
      data-count={weather.count}
      data-paused={animating ? "false" : "true"}
    >
      {/* Windows has one window material; it takes macOS's Liquid Glass inks. */}
      <PortholeWeatherCard weather={weather} animating={animating} isGlass />
    </div>
  );
}

export function PortholeWeatherCard(props: {
  weather: HeroWeather;
  animating: boolean;
  isGlass: boolean;
}): React.JSX.Element {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const hostRef = useRef<PortholeCanvas>(null);
  const { animating, isGlass } = props;
  const { kind, count } = props.weather;

  useEffect(() => {
    if (!canvasRef.current) return;
    const host = new PortholeCanvas(canvasRef.current);
    hostRef.current = host;
    return () => {
      hostRef.current = null;
      host.dismantle();
    };
  }, []);

  useEffect(() => {
    hostRef.current?.view.configure({ kind, count }, animating, isGlass, null);
  }, [kind, count, animating, isGlass]);

  return <canvas ref={canvasRef} />;
}
