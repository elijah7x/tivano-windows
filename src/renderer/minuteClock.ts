// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-12.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// MinuteClock ported from Tivano for macOS v3.2.2:
// Tivano/App/Views/Sidebar/SidebarView.swift. One minute tick feeds the
// sidebar's relative-time labels; ticks pause while the app is inactive and
// refresh immediately when activity resumes.

import { useSyncExternalStore } from "react";
import { appActivity } from "./appActivity";

const MINUTE_MS = 60_000;

let minuteNow = Date.now();
let minuteTimer: ReturnType<typeof setInterval> | null = null;
let unsubscribeActivity: (() => void) | null = null;
const minuteListeners = new Set<() => void>();

function emitMinuteTick(): void {
  minuteNow = Date.now();
  for (const listener of [...minuteListeners]) listener();
}

function startMinuteClock(): void {
  if (minuteTimer !== null) return;
  minuteNow = Date.now();
  minuteTimer = setInterval(() => {
    if (!appActivity.paused) emitMinuteTick();
  }, MINUTE_MS);
  unsubscribeActivity = appActivity.subscribe(() => {
    if (!appActivity.paused) emitMinuteTick();
  });
}

function stopMinuteClock(): void {
  if (minuteTimer !== null) clearInterval(minuteTimer);
  minuteTimer = null;
  unsubscribeActivity?.();
  unsubscribeActivity = null;
}

export function subscribeMinuteClock(listener: () => void): () => void {
  minuteListeners.add(listener);
  startMinuteClock();
  return () => {
    minuteListeners.delete(listener);
    if (minuteListeners.size === 0) stopMinuteClock();
  };
}

export function minuteClockSnapshot(): number {
  return minuteNow;
}

export function useMinuteNow(): number {
  return useSyncExternalStore(subscribeMinuteClock, minuteClockSnapshot, minuteClockSnapshot);
}