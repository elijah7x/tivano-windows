// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-19.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Tests for the shared GlobalWeatherCenter scan ownership and coalescing.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatThread } from "../src/shared/types";
import type { HeroWeatherSnapshot, WeatherKind } from "../src/shared/skylight";
import { GlobalWeatherCenter } from "../src/renderer/weather/globalWeatherCenter";

function snapshot(kind: WeatherKind, count: number): HeroWeatherSnapshot {
  return {
    kind,
    count,
    hasRunningWork: false,
    failed: kind === "failed" ? count : 0,
    awaiting: kind === "awaiting" ? count : 0,
    done: kind === "done" ? count : 0,
  };
}

function source(threadCount: number, revision = threadCount) {
  return {
    threads: Array.from({ length: threadCount }, (_, index) => ({ id: `t-${index}` }) as ChatThread),
    revision,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("GlobalWeatherCenter", () => {
  it("recomputes immediately for the first active consumer", () => {
    vi.useFakeTimers();
    const compute = vi.fn((threads: readonly ChatThread[]) => snapshot("awaiting", threads.length));
    const center = new GlobalWeatherCenter(compute, () => 0);

    center.setInterest({}, true, source(1));

    expect(compute).toHaveBeenCalledTimes(1);
    expect(center.snapshot).toEqual(snapshot("awaiting", 1));
  });

  it("coalesces source changes and scans only the latest input", () => {
    vi.useFakeTimers();
    let now = 0;
    const compute = vi.fn((threads: readonly ChatThread[]) => snapshot("awaiting", threads.length));
    const center = new GlobalWeatherCenter(compute, () => now);
    const id = {};
    center.setInterest(id, true, source(0));
    expect(compute).toHaveBeenCalledTimes(1);

    center.updateSource(source(1, 1));
    center.updateSource(source(2, 2));
    expect(compute).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(99);
    expect(compute).toHaveBeenCalledTimes(1);
    now = 100;
    vi.advanceTimersByTime(1);

    expect(compute).toHaveBeenCalledTimes(2);
    expect(compute.mock.calls[1]?.[0]).toHaveLength(2);
    expect(center.snapshot).toEqual(snapshot("awaiting", 2));
  });

  it("does not scan while no consumer is active, then catches up on reactivation", () => {
    vi.useFakeTimers();
    let now = 0;
    const compute = vi.fn((threads: readonly ChatThread[]) => snapshot("done", threads.length));
    const center = new GlobalWeatherCenter(compute, () => now);
    const id = {};
    center.setInterest(id, true, source(1));
    center.setInterest(id, false, source(1));
    expect(compute).toHaveBeenCalledTimes(1);

    center.updateSource(source(2, 2));
    now = 1000;
    vi.advanceTimersByTime(1000);
    expect(compute).toHaveBeenCalledTimes(1);

    center.setInterest(id, true, source(2, 2));
    expect(compute).toHaveBeenCalledTimes(2);
    expect(compute.mock.calls[1]?.[0]).toHaveLength(2);
    expect(center.snapshot).toEqual(snapshot("done", 2));
  });

  it("does not notify listeners when a scan returns the same weather", () => {
    vi.useFakeTimers();
    let now = 0;
    const compute = vi.fn(() => snapshot("awaiting", 1));
    const center = new GlobalWeatherCenter(compute, () => now);
    const id = {};
    let notifications = 0;
    center.subscribe(() => {
      notifications += 1;
    });
    center.setInterest(id, true, source(1));
    expect(notifications).toBe(1);

    center.updateSource(source(1, 2));
    now = 100;
    vi.advanceTimersByTime(100);

    expect(compute).toHaveBeenCalledTimes(2);
    expect(notifications).toBe(1);
  });
});
