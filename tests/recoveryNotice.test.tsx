// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-03.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Corrupt-store recovery notice: the preserved turn-segment backup location
// is exposed next to the preserved head path and rendered on Settings › About.

import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "../src/main/engine";
import { MockProvider } from "../src/main/mockProvider";
import { defaultSettings, Store } from "../src/main/store";
import { SettingsModal } from "../src/renderer/components/SettingsModal";
import { translate } from "../src/renderer/i18n";
import { LanguageContext } from "../src/renderer/locale";
import type { AppInfo, LanguageId } from "../src/shared/types";

const dirs: string[] = [];
const prevWindow = (globalThis as { window?: unknown }).window;

function fresh(): string {
  const d = mkdtempSync(join(tmpdir(), "tivano-recovery-notice-"));
  dirs.push(d);
  return d;
}

function renderInLang(lang: LanguageId, node: ReactElement): string {
  return renderToStaticMarkup(
    createElement(LanguageContext.Provider, { value: lang }, node),
  );
}

afterEach(() => {
  if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
  else (globalThis as { window?: unknown }).window = prevWindow;
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("corrupt-store recovery notice", () => {
  it("returns and propagates the turn-segment backup path with the head backup stamp", () => {
    const root = fresh();
    const tid = "12345678-1234-4234-8234-123456789abc";
    const turnsDir = join(root, "turns");
    mkdirSync(turnsDir, { recursive: true });
    const segmentPayload = JSON.stringify({
      schemaVersion: 1,
      threadId: tid,
      messages: [{ id: "m1", role: "user", content: "preserve me", status: "done", ts: 1 }],
      turn: null,
    });
    writeFileSync(join(turnsDir, `${tid}.json`), segmentPayload);
    writeFileSync(join(root, "store.json"), "{not json");

    const store = new Store(root);
    const result = store.open();
    const engine = new Engine(store, new MockProvider({ tickMs: 1 }), root, "0.0.0-test");
    try {
      expect(result.recoveredFrom).toBeTruthy();
      expect(result.recoveredSegmentsFrom).toBeTruthy();
      expect(result.recoveredSegmentsFrom).not.toBe(result.recoveredFrom);
      const headStamp = /^store\.corrupt-(.+)\.json$/.exec(basename(result.recoveredFrom!))?.[1];
      expect(headStamp).toBeTruthy();
      expect(basename(result.recoveredSegmentsFrom!)).toBe(`turns.corrupt-${headStamp}`);
      expect(readFileSync(join(result.recoveredSegmentsFrom!, `${tid}.json`), "utf8")).toBe(segmentPayload);

      engine.noteStoreRecovery(result.recoveredFrom, result.recoveredSegmentsFrom);
      expect(engine.info.recoveredFrom).toBe(result.recoveredFrom);
      expect(engine.info.recoveredSegmentsFrom).toBe(result.recoveredSegmentsFrom);
      expect(engine.snapshot().info.recoveredSegmentsFrom).toBe(result.recoveredSegmentsFrom);
    } finally {
      engine.shutdown();
      store.close();
    }
  });

  it("names the turn-segment backup location in Settings › About in English and zh-Hans", () => {
    (globalThis as { window?: unknown }).window = {
      tivano: {
        platform: "win32",
        invoke: async () => ({}),
        onEvent: () => () => {},
      },
    };
    const stamp = "2026-12-03T00-00-00-000Z";
    const headBackup = `C:\\synthetic\\data\\store.corrupt-${stamp}.json`;
    const segmentsBackup = `C:\\synthetic\\data\\turns.corrupt-${stamp}`;
    const info: AppInfo = {
      appVersion: "0.1.0",
      baselineTag: "v3.0.26",
      baselineCommit: "23ac46c6f2e922d62b1a388f3ead7c42260e2dd4",
      dataRoot: "C:\\synthetic\\data",
      providerId: "mock",
      providerLabel: "Mock Provider",
      mock: true,
      mode: "mock",
      realCli: { status: "not-configured" },
      recoveredFrom: headBackup,
      recoveredSegmentsFrom: segmentsBackup,
      home: "C:\\synthetic\\home",
      worktreesDir: "C:\\synthetic\\data\\worktrees",
    };

    for (const lang of ["en", "zh-Hans"] as const) {
      const html = renderInLang(
        lang,
        createElement(SettingsModal, {
          settings: defaultSettings(),
          info,
          threads: [],
          projects: [],
          tokenActivity: {},
          initialPage: "about",
          onClose: () => {},
        }),
      );
      expect(html).toContain(translate(lang, "Recovered turn segments"));
      expect(html).toContain(segmentsBackup);
      expect(html).toContain(headBackup);
    }
    expect(translate("zh-Hans", "Recovered turn segments")).toBe("恢复的轮次片段");
  });
});
