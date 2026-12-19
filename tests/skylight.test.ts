// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-07.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-47 Weather window tests: modes (Porthole / Full window / Off),
// time-of-day sky periods, sub-agent-waiting wind (Hydra head & panel helper),
// porthole vs global precedence, pause state, StreamVeil, and Settings UI.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";

// Stub window/document for SSR component renders of Sidebar & SettingsModal.
if (typeof (globalThis as { window?: unknown }).window === "undefined") {
  (globalThis as { window?: unknown }).window = {
    innerWidth: 1280,
    innerHeight: 800,
    tivano: {
      platform: "win32",
      invoke: () => Promise.resolve({}),
      onEvent: () => () => {},
    },
    matchMedia: () => ({ matches: false }),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}
if (typeof (globalThis as { document?: unknown }).document === "undefined") {
  (globalThis as { document?: unknown }).document = {
    documentElement: { dataset: {} },
    hasFocus: () => true,
    visibilityState: "visible",
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}

import {
  PORTHOLE_HOLD_MS,
  PortholeHold,
  globalWeatherAction,
  portholeWeatherFromSnapshot,
  resolveGlobalWeatherSnapshot,
  resolveHeroWeatherSnapshot,
  resolveSkyPeriod,
  resolveWeatherWindowMode,
  shouldPlayWeatherPulse,
  shouldStartPortholeHold,
  threadActivityStatus,
  type GlobalWeatherInput,
  type HeroWeather,
  type WeatherKind,
} from "../src/shared/skylight";
import { requestValidators } from "../src/shared/ipc";
import { Engine } from "../src/main/engine";
import { MockProvider } from "../src/main/mockProvider";
import { Store } from "../src/main/store";
import { ClientStore, WEATHER_FLASH_MS } from "../src/renderer/client";
import { setModalCovered, setWindowActive } from "../src/renderer/appActivity";
import { LanguageContext } from "../src/renderer/locale";
import { GlobalWeatherLayer } from "../src/renderer/components/GlobalWeatherLayer";
import { SidebarPorthole } from "../src/renderer/components/SidebarPorthole";
import { WeatherWindowThumbnail } from "../src/renderer/components/WeatherWindowThumbnail";
import { Sidebar } from "../src/renderer/components/Sidebar";
import { SettingsModal } from "../src/renderer/components/SettingsModal";
import { renderMarkdown } from "../src/renderer/markdown";
import type {
  AppInfo,
  ChatThread,
  LanguageId,
  Project,
  Settings,
  Snapshot,
} from "../src/shared/types";

const thread = (over: Partial<ChatThread>): ChatThread =>
  ({
    id: over.id ?? "t1",
    projectId: null,
    title: "t",
    createdAt: 0,
    updatedAt: 0,
    messages: [],
    turn: null,
    sessionGrants: [],
    ...over,
  }) as ChatThread;

const baseInfo: AppInfo = {
  appVersion: "test",
  baselineTag: "v3.0.0",
  baselineCommit: "15e03374f077343e500e8e5e3574c8c598162171",
  dataRoot: "C:/tivano-test",
  providerId: "mock",
  providerLabel: "Mock",
  mock: true,
  mode: "mock",
  realCli: { status: "not-configured" },
  home: "C:/tivano-test",
  worktreesDir: "C:/tivano-test/worktrees",
};

function renderInLang(lang: LanguageId, node: React.ReactElement): string {
  return renderToStaticMarkup(
    createElement(LanguageContext.Provider, { value: lang }, node),
  );
}

describe("threadActivityStatus & weather fold (P2-47)", () => {
  it("resolves pending approval/question, running, and unread terminal states", () => {
    expect(
      threadActivityStatus(
        thread({ turn: { status: "waiting-approval" } as ChatThread["turn"] }),
      ),
    ).toBe("approval");
    expect(
      threadActivityStatus(
        thread({
          turn: {
            status: "running",
            question: { status: "pending" },
          } as ChatThread["turn"],
        }),
      ),
    ).toBe("question");
    expect(
      threadActivityStatus(thread({ turn: { status: "running" } as ChatThread["turn"] })),
    ).toBe("running");
    expect(threadActivityStatus(thread({ hasUnread: true, unreadStatus: "error" }))).toBe(
      "failed",
    );
    expect(
      threadActivityStatus(thread({ hasUnread: true, unreadStatus: "interrupted" })),
    ).toBe("interrupted");
    expect(threadActivityStatus(thread({ hasUnread: true, unreadStatus: "done" }))).toBe(
      "completed",
    );
    expect(threadActivityStatus(thread({ hasUnread: false, unreadStatus: "error" }))).toBe(
      "idle",
    );
    expect(threadActivityStatus(thread({}))).toBe("idle");
  });

  it("folds global snapshot (failed > awaiting > done > idle; running stays quiet) and porthole (awaiting > failed > done)", () => {
    const snap = resolveHeroWeatherSnapshot([
      "completed",
      "running",
      "question",
      "failed",
      "completed",
    ]);
    expect(snap).toEqual({
      kind: "failed",
      count: 1,
      hasRunningWork: true,
      failed: 1,
      awaiting: 1,
      done: 2,
    });
    expect(portholeWeatherFromSnapshot(snap)).toEqual({ kind: "awaiting", count: 1 });

    const runOnly = resolveHeroWeatherSnapshot(["running"]);
    expect(runOnly).toEqual({
      kind: "idle",
      count: 0,
      hasRunningWork: true,
      failed: 0,
      awaiting: 0,
      done: 0,
    });
    expect(portholeWeatherFromSnapshot(runOnly)).toEqual({ kind: "idle", count: 0 });
  });

  it("wires waiting sub-agents (Hydra heads and panel helpers) to bring the wind", () => {
    const lead = thread({ id: "lead-1", turn: { status: "running" } as ChatThread["turn"] });
    const headWaitingApproval = thread({
      id: "head-1",
      hydraHead: {
        leadId: "lead-1",
        headIndex: 0,
        name: "Scout",
        task: "check",
        batchId: "b1",
        status: "running",
        spawnedAt: 1,
      },
      turn: {
        status: "waiting-approval",
        approval: { status: "pending" },
      } as ChatThread["turn"],
    });

    const snapApproval = resolveGlobalWeatherSnapshot([lead, headWaitingApproval]);
    expect(snapApproval.kind).toBe("awaiting");
    expect(snapApproval.awaiting).toBe(1);
    expect(portholeWeatherFromSnapshot(snapApproval)).toEqual({ kind: "awaiting", count: 1 });

    const headWaitingQuestion = thread({
      id: "head-2",
      hydraHead: {
        leadId: "lead-1",
        headIndex: 1,
        name: "Builder",
        task: "ask",
        batchId: "b1",
        status: "running",
        spawnedAt: 2,
      },
      turn: {
        status: "running",
        question: { status: "pending" },
      } as ChatThread["turn"],
    });
    const snapQuestion = resolveGlobalWeatherSnapshot([lead, headWaitingQuestion]);
    expect(snapQuestion.kind).toBe("awaiting");
    expect(portholeWeatherFromSnapshot(snapQuestion)).toEqual({ kind: "awaiting", count: 1 });

    const helperWaiting = thread({
      id: "helper-1",
      parentThreadId: "lead-1",
      isInPanel: true,
      turn: {
        status: "running",
        question: { status: "pending" },
      } as ChatThread["turn"],
    });
    const snapHelper = resolveGlobalWeatherSnapshot([lead, helperWaiting]);
    expect(snapHelper.kind).toBe("awaiting");
    expect(portholeWeatherFromSnapshot(snapHelper)).toEqual({ kind: "awaiting", count: 1 });

    // Shelved projects and archived threads are excluded from the fold.
    const shelvedProj: Project = {
      id: "p-shelved",
      name: "Old",
      createdAt: 1,
      expanded: false,
      isShelved: true,
    };
    const shelvedFail = thread({
      id: "t-shelved",
      projectId: "p-shelved",
      hasUnread: true,
      unreadStatus: "error",
    });
    expect(resolveGlobalWeatherSnapshot([shelvedFail], [shelvedProj]).kind).toBe("idle");

    // Archived threads, in-panel helpers (as standalone rows), and finished Hydra heads
    // never linger as awaiting/done/failed; running work still sets hasRunningWork.
    const archivedFail = thread({
      id: "t-arch",
      isArchived: true,
      hasUnread: true,
      unreadStatus: "error",
    });
    const finishedHead = thread({
      id: "head-done",
      hydraHead: {
        leadId: "lead-1",
        headIndex: 2,
        name: "Done",
        task: "done",
        batchId: "b1",
        status: "completed",
        spawnedAt: 3,
      },
      turn: {
        status: "waiting-approval",
        approval: { status: "pending" },
      } as ChatThread["turn"],
    });
    const inPanelDone = thread({
      id: "helper-done",
      parentThreadId: "lead-1",
      isInPanel: true,
      hasUnread: true,
      unreadStatus: "error",
    });
    const foldRunning = resolveGlobalWeatherSnapshot([
      thread({ id: "lead-1", turn: { status: "running" } as ChatThread["turn"] }),
      archivedFail,
      finishedHead,
      inPanelDone,
    ]);
    expect(foldRunning).toEqual({
      kind: "idle",
      count: 0,
      hasRunningWork: true,
      failed: 0,
      awaiting: 0,
      done: 0,
    });

    const waitingLimit = resolveGlobalWeatherSnapshot(
      [thread({ id: "limit-1", hasUnread: true, unreadStatus: "done" })],
      undefined,
      undefined,
      { limitResumesAt: { "limit-1": 2000 } },
    );
    expect(waitingLimit).toEqual({
      kind: "idle",
      count: 0,
      hasRunningWork: true,
      failed: 0,
      awaiting: 0,
      done: 0,
    });
    const backgroundWork = resolveGlobalWeatherSnapshot(
      [thread({ id: "task-1", hasUnread: true, unreadStatus: "done" })],
      undefined,
      undefined,
      { activeTaskThreadIds: ["task-1"] },
    );
    expect(backgroundWork.kind).toBe("idle");
    expect(backgroundWork.hasRunningWork).toBe(true);

    // finishFlashes surfaces sun/rain on the viewed thread without double-counting unread.
    const viewedDone = resolveGlobalWeatherSnapshot(
      [thread({ id: "sel-1" }), thread({ id: "bg-1", hasUnread: true, unreadStatus: "done" })],
      undefined,
      { "sel-1": "done", "bg-1": "done" },
    );
    expect(viewedDone.kind).toBe("done");
    expect(viewedDone.done).toBe(2);
  });

  it("resolves weatherWindowMode with legacy showsSkylight fallback and time-of-day sky periods", () => {
    expect(resolveWeatherWindowMode(undefined)).toBe("porthole");
    expect(resolveWeatherWindowMode({ showsSkylight: false })).toBe("off");
    expect(resolveWeatherWindowMode({ weatherWindowMode: "full", showsSkylight: false })).toBe(
      "full",
    );
    expect(resolveWeatherWindowMode({ weatherWindowMode: "off" })).toBe("off");

    const atHour = (h: number) => new Date(2026, 10, 25, h, 30, 0);
    expect(resolveSkyPeriod(atHour(6))).toBe("dawn");
    expect(resolveSkyPeriod(atHour(13))).toBe("day");
    expect(resolveSkyPeriod(atHour(18))).toBe("dusk");
    expect(resolveSkyPeriod(atHour(23))).toBe("night");
    expect(resolveSkyPeriod(atHour(2))).toBe("night");

    expect(shouldStartPortholeHold({ kind: "idle", count: 0 }, { kind: "done", count: 1 })).toBe(
      true,
    );
    expect(
      shouldStartPortholeHold({ kind: "awaiting", count: 1 }, { kind: "failed", count: 1 }),
    ).toBe(true);
    expect(
      shouldStartPortholeHold({ kind: "done", count: 1 }, { kind: "done", count: 1 }),
    ).toBe(false);
  });
});

describe("Weather window components (P2-47)", () => {
  it("renders a non-interactive porthole shell and stills it when covered", () => {
    setWindowActive(true);
    setModalCovered(false);

    const lead = thread({ id: "lead-1" });
    const headWaiting = thread({
      id: "head-1",
      hydraHead: {
        leadId: "lead-1",
        headIndex: 0,
        name: "Scout",
        task: "check",
        batchId: "b1",
        status: "running",
        spawnedAt: 1,
      },
      turn: {
        status: "running",
        question: { status: "pending" },
      } as ChatThread["turn"],
    });
    const porthole = (threads: ChatThread[], settingsOpen = false): string =>
      renderToStaticMarkup(createElement(SidebarPorthole, { threads, settingsOpen }));

    const wind = porthole([lead, headWaiting]);
    expect(wind).not.toContain("<button");
    expect(wind).toContain('aria-hidden="true"');
    expect(wind).toContain('data-weather="idle"');
    expect(wind).toContain('data-paused="false"');

    expect(porthole([lead, headWaiting], true)).toContain('data-paused="true"');
    setModalCovered(true);
    expect(porthole([lead, headWaiting])).toContain('data-paused="true"');
    setModalCovered(false);
  });

  it("puts the porthole at the top of the sidebar, and only in Porthole mode", () => {
    setWindowActive(true);
    setModalCovered(false);

    const awaitingThread = thread({
      turn: { status: "waiting-approval", approval: { status: "pending" } } as ChatThread["turn"],
    });
    // Nothing is drawn until a pulse starts, which takes an effect.
    expect(
      renderToStaticMarkup(
        createElement(GlobalWeatherLayer, { threads: [awaitingThread], backdropOpacity: 0.5 }),
      ),
    ).toBe("");

    const makeSnapshot = (settings: Partial<Settings>): Snapshot => ({
      projects: [],
      threads: [awaitingThread],
      settings: {
        theme: "system",
        language: "en",
        alwaysAllow: [],
        ...settings,
      },
      selectedThreadId: null,
      info: baseInfo,
      rev: 1,
      tokenActivity: {},
    });

    const sidebarPorthole = renderInLang(
      "en",
      createElement(Sidebar, {
        snapshot: makeSnapshot({ weatherWindowMode: "porthole" }),
        onOpenSettings: () => {},
        onOpenPalette: () => {},
      }),
    );
    expect(sidebarPorthole.indexOf('class="skylight"')).toBeGreaterThan(0);
    expect(sidebarPorthole.indexOf('class="skylight"')).toBeLessThan(
      sidebarPorthole.indexOf('class="sidebar-head"'),
    );

    const sidebarFull = renderInLang(
      "en",
      createElement(Sidebar, {
        snapshot: makeSnapshot({ weatherWindowMode: "full" }),
        onOpenSettings: () => {},
        onOpenPalette: () => {},
      }),
    );
    expect(sidebarFull).not.toContain("skylight");

    const sidebarOff = renderInLang(
      "en",
      createElement(Sidebar, {
        snapshot: makeSnapshot({ weatherWindowMode: "off" }),
        onOpenSettings: () => {},
        onOpenPalette: () => {},
      }),
    );
    expect(sidebarOff).not.toContain("skylight");
  });

  it("renders Settings > Appearance > Weather window with Porthole / Full window / Off in en and zh-Hans", () => {
    const baseSettings: Settings = {
      theme: "system",
      language: "en",
      alwaysAllow: [],
      weatherWindowMode: "porthole",
    };

    const enHtml = renderInLang(
      "en",
      createElement(SettingsModal, {
        settings: baseSettings,
        info: baseInfo,
        threads: [],
        projects: [],
        tokenActivity: {},
        initialPage: "appearance",
        onClose: () => {},
      }),
    );
    expect(enHtml).toContain("Weather window");
    expect(enHtml).toContain("Porthole");
    expect(enHtml).toContain("Full window");
    expect(enHtml).toContain("Off");
    expect(enHtml).toContain(
      "A small window above the thread list: wind when waiting on you, sunlight when a turn finishes, rain when one fails.",
    );

    const zhHtml = renderInLang(
      "zh-Hans",
      createElement(SettingsModal, {
        settings: { ...baseSettings, language: "zh-Hans", weatherWindowMode: "full" },
        info: baseInfo,
        threads: [],
        projects: [],
        tokenActivity: {},
        initialPage: "appearance",
        onClose: () => {},
      }),
    );
    expect(zhHtml).toContain("天气窗");
    expect(zhHtml).toContain("舷窗");
    expect(zhHtml).toContain("落地窗");
    expect(zhHtml).toContain("关闭");
    expect(zhHtml).toContain("在等待你回答或确认时拂过微风、完成时洒下暖阳、失败时落下细雨。");

    const thumbnails = (["porthole", "full", "off"] as const).map((mode) =>
      renderToStaticMarkup(createElement(WeatherWindowThumbnail, { mode })),
    );
    expect(new Set(thumbnails).size).toBe(3);
    for (const html of thumbnails) expect(enHtml + zhHtml).toContain(html);
  });

  it("plays, releases and stops the Full window pulse like GlobalWeatherLayer", () => {
    const input = (
      kind: WeatherKind,
      count: number,
      over: Partial<GlobalWeatherInput> = {},
    ): GlobalWeatherInput => ({
      weather: { kind, count },
      hasRunningWork: false,
      canAnimate: true,
      ...over,
    });
    const idle = input("idle", 0);
    const still = input("idle", 0, { canAnimate: false });
    const running = input("idle", 0, { hasRunningWork: true });

    expect(shouldPlayWeatherPulse({ kind: "awaiting", count: 1 }, { kind: "awaiting", count: 2 })).toBe(true);
    expect(shouldPlayWeatherPulse({ kind: "awaiting", count: 2 }, { kind: "awaiting", count: 1 })).toBe(false);

    // New weather plays, also when it came in while the window could not animate.
    expect(globalWeatherAction(idle, input("awaiting", 1), false)).toBe("play");
    expect(globalWeatherAction(still, input("done", 1), false)).toBe("play");
    expect(globalWeatherAction(input("done", 1), input("failed", 1), true)).toBe("play");
    // The same weather does not repeat, and neither does a falling count.
    expect(globalWeatherAction(input("awaiting", 1), input("awaiting", 1), false)).toBe("none");
    expect(globalWeatherAction(input("awaiting", 2), input("awaiting", 1), false)).toBe("none");
    // An answered question fades out early, unless its turn goes on working.
    expect(globalWeatherAction(input("awaiting", 1), idle, true)).toBe("release");
    expect(globalWeatherAction(input("awaiting", 1), idle, false)).toBe("none");
    expect(globalWeatherAction(input("awaiting", 1), running, true)).toBe("stop");
    // Reading a finished chat lets its sunlight run out; new work ends it.
    expect(globalWeatherAction(input("done", 1), idle, true)).toBe("none");
    expect(globalWeatherAction(idle, running, true)).toBe("stop");
    expect(globalWeatherAction(input("done", 1), still, true)).toBe("stop");
  });

  it("holds a brief result in the porthole for 8 seconds", () => {
    const idle: HeroWeather = { kind: "idle", count: 0 };
    const done: HeroWeather = { kind: "done", count: 1 };
    const failed: HeroWeather = { kind: "failed", count: 1 };
    const awaiting: HeroWeather = { kind: "awaiting", count: 1 };
    const started = (first: HeroWeather): PortholeHold => {
      const hold = new PortholeHold();
      hold.sync(true, first, 0);
      return hold;
    };

    // What is already there when the sidebar opens is shown without a hold.
    expect(started(done).deadline).toBeNull();

    const hold = started(idle);
    hold.sync(true, done, 1000);
    expect(hold.deadline).toBe(1000 + PORTHOLE_HOLD_MS);
    hold.sync(true, idle, 2000);
    expect(hold.effectiveWeather(true, idle, 2000)).toEqual(done);
    // Weaker weather waits, stronger weather restarts the hold.
    hold.sync(true, failed, 3000);
    expect(hold.effectiveWeather(true, failed, 3000)).toEqual(failed);
    expect(hold.deadline).toBe(3000 + PORTHOLE_HOLD_MS);
    hold.sync(true, idle, 4000);
    expect(hold.effectiveWeather(true, idle, 4000)).toEqual(failed);
    // A timer left over from the first hold changes nothing.
    hold.expire(1000 + PORTHOLE_HOLD_MS, true);
    expect(hold.effectiveWeather(true, idle, 9500)).toEqual(failed);
    hold.expire(3000 + PORTHOLE_HOLD_MS, true);
    expect(hold.deadline).toBeNull();
    expect(hold.effectiveWeather(true, idle, 11000)).toEqual(idle);

    // Waiting on you always wins at once.
    hold.sync(true, done, 12000);
    hold.sync(true, awaiting, 12500);
    expect(hold.deadline).toBeNull();
    expect(hold.effectiveWeather(true, awaiting, 12500)).toEqual(awaiting);

    // Behind Settings the scene stays as it was, and catches up afterwards.
    hold.sync(false, idle, 13000);
    expect(hold.effectiveWeather(false, idle, 13000)).toEqual(awaiting);
    hold.sync(true, idle, 14000);
    expect(hold.effectiveWeather(true, idle, 14000)).toEqual(idle);
  });
});
