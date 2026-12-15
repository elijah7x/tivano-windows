// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-12.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-05 sidebar MinuteClock: one minute-level clock keeps row relative times
// truthful, pauses with the app, and stops when no label subscribes.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setWindowActive } from "../src/renderer/appActivity";
import { minuteClockSnapshot, subscribeMinuteClock } from "../src/renderer/minuteClock";

describe("P0-05 sidebar minute clock", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });

  afterEach(() => {
    setWindowActive(true);
    vi.useRealTimers();
  });

  it("ticks once a minute while subscribed and stops after the last unsubscribe", () => {
    const seen: number[] = [];
    const unsubscribe = subscribeMinuteClock(() => seen.push(minuteClockSnapshot()));

    vi.advanceTimersByTime(59_999);
    expect(seen).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(seen).toEqual([1_060_000]);
    vi.advanceTimersByTime(60_000);
    expect(seen).toEqual([1_060_000, 1_120_000]);

    unsubscribe();
    vi.advanceTimersByTime(120_000);
    expect(seen).toHaveLength(2);
  });

  it("pauses while the app is inactive and refreshes immediately on resume", () => {
    const seen: number[] = [];
    const unsubscribe = subscribeMinuteClock(() => seen.push(minuteClockSnapshot()));
    try {
      setWindowActive(false);
      vi.advanceTimersByTime(180_000);
      expect(seen).toEqual([]);

      setWindowActive(true);
      expect(seen).toEqual([1_180_000]);
    } finally {
      unsubscribe();
    }
  });
});