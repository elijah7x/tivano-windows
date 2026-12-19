// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-19.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
//
// Port of the GlobalWeatherCenter in Tivano/App/AppModel+Weather.swift
// (macOS v3.4.0): the single shared, interest-driven weather snapshot.
// Observation changes are coalesced by one
// hundred milliseconds and no scan runs while no weather view is active.

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ChatThread, Project } from "../../shared/types";
import {
  IDLE_WEATHER_SNAPSHOT,
  resolveGlobalWeatherSnapshot,
  type HeroWeatherSnapshot,
} from "../../shared/skylight";
import type { WeatherFlashStatus } from "../client";

export interface GlobalWeatherSource {
  readonly threads: readonly ChatThread[];
  readonly projects?: readonly Project[] | undefined;
  readonly finishFlashes?: Readonly<Record<string, WeatherFlashStatus>> | undefined;
  readonly limitResumesAt?: Readonly<Record<string, number>> | undefined;
  readonly activeTaskThreadIds?: readonly string[] | undefined;
  /** Store revision used only to notice in-place thread mutations. */
  readonly revision?: unknown;
}

type Listener = () => void;
type ComputeWeather = (
  threads: readonly ChatThread[],
  projects?: readonly Project[],
  finishFlashes?: Readonly<Record<string, WeatherFlashStatus>>,
  activity?: {
    readonly limitResumesAt?: Readonly<Record<string, number>> | undefined;
    readonly activeTaskThreadIds?: readonly string[] | undefined;
  },
) => HeroWeatherSnapshot;

function sameSnapshot(a: HeroWeatherSnapshot, b: HeroWeatherSnapshot): boolean {
  return (
    a.kind === b.kind &&
    a.count === b.count &&
    a.hasRunningWork === b.hasRunningWork &&
    a.failed === b.failed &&
    a.awaiting === b.awaiting &&
    a.done === b.done
  );
}

export class GlobalWeatherCenter {
  /** Frozen GlobalWeatherCenter.coalesceInterval, 0.1 seconds. */
  static readonly coalesceMs = 100;

  private readonly computeWeather: ComputeWeather;
  private readonly now: () => number;
  private readonly consumers = new Set<object>();
  private readonly listeners = new Set<Listener>();
  private source: GlobalWeatherSource | null = null;
  private currentSnapshot: HeroWeatherSnapshot = IDLE_WEATHER_SNAPSHOT;
  private dirty = true;
  private hasComputed = false;
  private recomputeTimer: ReturnType<typeof setTimeout> | null = null;
  private lastRecomputeAt: number | null = null;

  constructor(
    computeWeather: ComputeWeather = resolveGlobalWeatherSnapshot,
    now: () => number = () => performance.now(),
  ) {
    this.computeWeather = computeWeather;
    this.now = now;
  }

  get snapshot(): HeroWeatherSnapshot {
    return this.currentSnapshot;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Frozen syncWeatherInterest(isActive:). The first active consumer
   *  recomputes immediately; later input changes are coalesced. */
  setInterest(id: object, active: boolean, source: GlobalWeatherSource): void {
    this.updateSource(source);
    if (active) {
      const hadInterest = this.consumers.size > 0;
      this.consumers.add(id);
      if (!hadInterest && (this.dirty || !this.hasComputed)) {
        this.cancelRecompute();
        this.recomputeNow();
      } else if (this.dirty) {
        this.scheduleRecompute();
      }
    } else {
      this.consumers.delete(id);
      if (this.consumers.size === 0) this.cancelRecompute();
    }
  }

  updateSource(source: GlobalWeatherSource): void {
    const previous = this.source;
    const changed =
      previous === null ||
      previous.threads !== source.threads ||
      previous.projects !== source.projects ||
      previous.finishFlashes !== source.finishFlashes ||
      previous.limitResumesAt !== source.limitResumesAt ||
      previous.activeTaskThreadIds !== source.activeTaskThreadIds ||
      previous.revision !== source.revision;
    this.source = source;
    if (!changed) return;
    this.dirty = true;
    if (this.consumers.size > 0) this.scheduleRecompute();
  }

  private scheduleRecompute(): void {
    if (this.recomputeTimer !== null || this.consumers.size === 0) return;
    const elapsed = this.lastRecomputeAt === null ? Infinity : this.now() - this.lastRecomputeAt;
    const delay = Math.max(0, GlobalWeatherCenter.coalesceMs - elapsed);
    this.recomputeTimer = setTimeout(() => {
      this.recomputeTimer = null;
      if (this.consumers.size === 0) return;
      this.recomputeNow();
    }, delay);
  }

  private cancelRecompute(): void {
    if (this.recomputeTimer === null) return;
    clearTimeout(this.recomputeTimer);
    this.recomputeTimer = null;
  }

  private recomputeNow(): void {
    const source = this.source;
    if (!source) return;
    const next = this.computeWeather(source.threads, source.projects, source.finishFlashes, {
      limitResumesAt: source.limitResumesAt,
      activeTaskThreadIds: source.activeTaskThreadIds,
    });
    this.lastRecomputeAt = this.now();
    this.dirty = false;
    this.hasComputed = true;
    if (sameSnapshot(this.currentSnapshot, next)) return;
    this.currentSnapshot = next;
    for (const listener of this.listeners) listener();
  }

  reset(): void {
    this.cancelRecompute();
    this.consumers.clear();
    this.source = null;
    this.currentSnapshot = IDLE_WEATHER_SNAPSHOT;
    this.dirty = true;
    this.hasComputed = false;
    this.lastRecomputeAt = null;
  }
}

export const globalWeatherCenter = new GlobalWeatherCenter();

export function resetGlobalWeatherCenterForTests(): void {
  globalWeatherCenter.reset();
}

/** React binding for the frozen center: views declare interest rather than
 *  scanning the thread library in render. Until the activation effect has run
 *  the caller uses its idle/last-live fallback, matching weatherReady. */
export function useGlobalWeatherSnapshot(
  active: boolean,
  source: GlobalWeatherSource,
): { snapshot: HeroWeatherSnapshot; ready: boolean } {
  const idRef = useRef<object | null>(null);
  if (idRef.current === null) idRef.current = {};
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const id = idRef.current!;
    return () => globalWeatherCenter.setInterest(id, false, sourceRef.current);
  }, []);

  useEffect(() => {
    globalWeatherCenter.setInterest(idRef.current!, active, sourceRef.current);
    setReady(active);
  }, [active]);

  useEffect(() => {
    globalWeatherCenter.updateSource(source);
  }, [
    source.threads,
    source.projects,
    source.finishFlashes,
    source.limitResumesAt,
    source.activeTaskThreadIds,
    source.revision,
  ]);

  const subscribe = useCallback((listener: Listener) => globalWeatherCenter.subscribe(listener), []);
  const observed = useSyncExternalStore(
    subscribe,
    () => globalWeatherCenter.snapshot,
    () => IDLE_WEATHER_SNAPSHOT,
  );
  return { snapshot: active && ready ? observed : IDLE_WEATHER_SNAPSHOT, ready: active && ready };
}
