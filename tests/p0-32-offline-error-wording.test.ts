// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-14.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app

import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  TRANSLATED_LANGUAGES,
  translate,
  translateError,
} from "../src/renderer/i18n";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const src = (path: string): string => readFileSync(join(root, path), "utf8");

const offlineTurnFailed = "Offline process turn failed";
const runtimeTail = "the runtime executable must be an absolute path";
const runtimeError = `Offline process runtime is not configured: ${runtimeTail}`;

const scanFiles = [
  "src/renderer/i18n.ts",
  "src/main/engine.ts",
  "src/shared/hydra.ts",
  "src/main/codexAppServerProvider.ts",
  "src/main/codexRuntimeConfig.ts",
  "src/main/mockProvider.ts",
  "src/main/index.ts",
  "src/main/mcpService.ts",
  "src/main/syntheticStdioProvider.ts",
  "src/main/wallpaperService.ts",
  "src/shared/providerSettings.ts",
  "src/shared/mcpCatalog.ts",
  "src/renderer/locales/fr.ts",
  "src/renderer/locales/ja.ts",
  "src/renderer/locales/ko.ts",
  "src/renderer/locales/zh-Hant.ts",
  "tests/fixtures/codex-app-server.mjs",
  "tests/fixtures/synthetic-stdio.mjs",
];

function makeScanTree(): string {
  const tree = mkdtempSync(join(root, "tests", ".tmp-p0-32-"));
  for (const rel of scanFiles) {
    mkdirSync(dirname(join(tree, rel)), { recursive: true });
    copyFileSync(join(root, rel), join(tree, rel));
  }
  mkdirSync(join(tree, "scripts"), { recursive: true });
  copyFileSync(
    join(root, "scripts/check-public-wording.mjs"),
    join(tree, "scripts/check-public-wording.mjs"),
  );
  return tree;
}

function runScanner(tree: string) {
  return spawnSync(process.execPath, [join(tree, "scripts/check-public-wording.mjs")], {
    cwd: tree,
    encoding: "utf8",
  });
}

function replaceInTree(tree: string, rel: string, from: string | RegExp, to: string): void {
  const file = join(tree, rel);
  const text = readFileSync(file, "utf8");
  const present = typeof from === "string" ? text.includes(from) : from.test(text);
  if (!present) throw new Error(`${rel} did not contain ${String(from)}`);
  writeFileSync(file, text.replace(from, to));
}

describe("P0-32 offline error wording", () => {
  it("uses public offline wording for the controlled-process error fallback", () => {
    const provider = src("src/main/syntheticStdioProvider.ts");

    expect(provider).toContain(`payload.message : "${offlineTurnFailed}"`);
    expect(provider).not.toContain("synthetic turn failed");
  });

  it("fully localizes the offline runtime configuration error", () => {
    const zh = (key: string) => translate("zh-Hans", key);
    const translated = translateError(zh, runtimeError);

    expect(translated).toBe(
      `${translate("zh-Hans", "Offline process runtime is not configured")}: ${translate("zh-Hans", runtimeTail)}`,
    );
    expect(translated).not.toContain(runtimeTail);
  });

  it("localizes the new offline error copy in every shipped translation", () => {
    for (const key of [offlineTurnFailed, runtimeTail]) {
      for (const lang of TRANSLATED_LANGUAGES) {
        expect(translate(lang, key), `${lang}: ${key}`).not.toBe(key);
      }
    }
  });

  it(
    "rejects missing coverage in bootstrap errors and nested provider callbacks",
    () => {
      const tree = makeScanTree();
      try {
        const clean = runScanner(tree);
        expect(clean.status, clean.stderr).toBe(0);

        replaceInTree(
          tree,
          "src/renderer/i18n.ts",
          /  "the runtime executable must be an absolute path": "运行时执行文件必须是绝对路径",\r?\n/,
          "",
        );
        replaceInTree(
          tree,
          "src/main/syntheticStdioProvider.ts",
          offlineTurnFailed,
          "Offline process turn did not finish",
        );

        const mutated = runScanner(tree);
        expect(mutated.status).toBe(1);
        expect(mutated.stderr).toMatch(/src\/main\/index\.ts:\d+: missing zh-Hans entry/);
        expect(mutated.stderr).toMatch(
          /src\/main\/syntheticStdioProvider\.ts:\d+: missing zh-Hans entry/,
        );
        expect(mutated.stderr).toContain("Offline process turn did not finish");
      } finally {
        rmSync(tree, { recursive: true, force: true });
      }
    },
    20000,
  );

  it(
    "rejects internal protocol wording in MCP reasons and shipped locale values",
    () => {
      const tree = makeScanTree();
      try {
        const clean = runScanner(tree);
        expect(clean.status, clean.stderr).toBe(0);

        replaceInTree(
          tree,
          "src/main/mcpService.ts",
          "HTTP ${http} — no valid reply",
          "HTTP ${http} — no JSON-RPC reply",
        );
        replaceInTree(
          tree,
          "src/renderer/locales/ja.ts",
          "サブエージェントプロバイダー",
          "ヘッドプロバイダー",
        );
        replaceInTree(
          tree,
          "src/main/codexAppServerProvider.ts",
          'version: this.config.mode === "fixture" ? CODEX_SCHEMA_PIN : "unknown",',
          'version: this.config.mode === "fixture" ? `fixture pin ${CODEX_SCHEMA_PIN}` : "unknown",',
        );
        writeFileSync(
          join(tree, "src/renderer/Probe.tsx"),
          "export const probe = <span>fixture failure</span>;\n",
        );

        const mutated = runScanner(tree);
        expect(mutated.status).toBe(1);
        expect(mutated.stderr).toMatch(
          /src\/main\/mcpService\.ts:\d+: banned public term JSON-RPC/,
        );
        expect(mutated.stderr).toContain("banned locale term head (ja)");
        expect(mutated.stderr).toMatch(
          /src\/main\/codexAppServerProvider\.ts:\d+: banned public term fixture/,
        );
        expect(mutated.stderr).toMatch(/src\/renderer\/Probe\.tsx:\d+: banned public term fixture/);
      } finally {
        rmSync(tree, { recursive: true, force: true });
      }
    },
    20000,
  );
});
