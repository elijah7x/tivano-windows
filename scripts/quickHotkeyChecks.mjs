// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-15.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Standalone Windows Quick Chat global-hotkey e2e checks. The configurable
// shortcut module preserves the frozen macOS chord labels and therefore does
// not execute on Windows; these checks own a separate suite so the real
// Windows globalShortcut path is exercised on the target platform.

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { _electron as electron } from "playwright-core";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { resolveEvidenceDir } from "./evidenceDir.mjs";
import { boundedClose } from "./closeBound.mjs";

export async function runQuickHotkeyStandalone() {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const require = createRequire(join(root, "package.json"));
  const electronBin = require("electron");
  const codexFixture = join(root, "tests", "fixtures", "codex-app-server.mjs");
  const outDir = resolveEvidenceDir({ explicit: process.env.E2E_EVIDENCE_DIR, sourceDir: root });
  const instances = [];
  const results = [];
  const pageErrors = [];
  const env = { ...process.env, TIVANO_MOCK_TICK_MS: "3" };
  delete env.ELECTRON_RUN_AS_NODE;

  console.log(`evidence dir: ${outDir}`);
  const check = (name, ok, detail = "") => {
    results.push({ name, ok, detail });
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
  };
  const verify = (name, ok, detail) => {
    check(name, ok, detail === undefined ? "" : JSON.stringify(detail));
    if (!ok) throw new Error(name);
  };
  const until = async (fn, ms = 15000) => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await fn();
      if (v !== undefined) return v;
      if (Date.now() > end) return undefined;
      await new Promise((r) => setTimeout(r, 80));
    }
  };

  const launchFresh = async (label) => {
    const freshDataRoot = mkdtempSync(join(tmpdir(), "tivano-quickhotkey-data-"));
    const workspaceRoot = mkdtempSync(join(tmpdir(), "tivano-quickhotkey-ws-"));
    const app = await electron.launch({
      executablePath: electronBin,
      args: [root, `--data-root=${freshDataRoot}`],
      env: {
        ...env,
        TIVANO_PROVIDER: "codex",
        TIVANO_CODEX_FIXTURE: codexFixture,
        TIVANO_CODEX_NODE: process.execPath,
        TIVANO_WORKSPACE_ROOT: workspaceRoot,
      },
      timeout: 30000,
    });
    let proc = null;
    try {
      proc = app.process();
    } catch {
      proc = null;
    }
    const ledger = { label, pid: proc?.pid ?? null, exited: false, outcome: "pending" };
    const attach = (page) => page.on("pageerror", (e) => pageErrors.push(String(e)));
    app.on("window", attach);
    for (const page of app.windows()) attach(page);
    return { app, proc, ledger, freshDataRoot, workspaceRoot };
  };

  const setQuickChord = (page, chord) =>
    page.evaluate((c) =>
      window.tivano.invoke("settings:set", {
        quickChatEnabled: true,
        shortcuts: { quickChat: c },
      }),
    chord);
  const quickState = (page) => page.evaluate(() => window.tivano.invoke("quick:state", {}));

  const closeOwned = async (inst, name) => {
    const r = await boundedClose(inst.app, inst.proc, {
      closeMs: 8000,
      exitMs: 5000,
      killWaitMs: 3000,
    });
    inst.ledger.exited = r.exited;
    inst.ledger.outcome = r.outcome;
    verify(name, r.outcome === "resolved" && r.exited, r);
    if (r.exited) {
      rmSync(inst.freshDataRoot, { recursive: true, force: true });
      rmSync(inst.workspaceRoot, { recursive: true, force: true });
    }
  };

  let runError = null;
  try {
    // Ctrl+Alt+Shift+F20 is deliberately obscure so the first registration is
    // deterministic and harmless; the second simultaneous instance must lose
    // the OS registration race and report that loss through quick:state.
    const quickHotkey = { key: "F20", mod: true, ctrl: false, alt: true, shift: true };
    const first = await launchFresh("quickhotkey-owner");
    instances.push(first);
    const pageA = await first.app.firstWindow();
    await pageA.waitForSelector(".sidebar-head", { timeout: 15000 });
    await pageA.evaluate(() => window.tivano.invoke("settings:set", { language: "en" }));
    await setQuickChord(pageA, quickHotkey);
    const registeredState = await until(async () => {
      const s = await quickState(pageA);
      return s.shortcutRegistered === true && s.shortcutFailure === null ? s : undefined;
    });
    verify("QH-01 valid quick chord registered globally", !!registeredState, registeredState);

    const second = await launchFresh("quickhotkey-conflict");
    instances.push(second);
    const pageB = await second.app.firstWindow();
    await pageB.waitForSelector(".sidebar-head", { timeout: 15000 });
    await pageB.evaluate(() => window.tivano.invoke("settings:set", { language: "en" }));
    await setQuickChord(pageB, quickHotkey);
    const conflictState = await until(async () => {
      const s = await quickState(pageB);
      return s.shortcutFailure ? s : undefined;
    });
    verify(
      "QH-02 quick:state reports an OS registration conflict distinctly",
      conflictState?.shortcutFailed === true && conflictState?.shortcutFailure === "unavailable",
      conflictState,
    );

    const unmappableHotkey = { key: "NumpadEnter", mod: true, ctrl: false, alt: false, shift: false };
    await setQuickChord(pageB, unmappableHotkey);
    const unmappableState = await until(async () => {
      const s = await quickState(pageB);
      return s.shortcutFailure === "unmappable" ? s : undefined;
    });
    verify(
      "QH-03 quick:state reports an unmappable physical key distinctly",
      unmappableState?.shortcutFailed === true && unmappableState?.shortcutRegistered === false,
      unmappableState,
    );

    await pageB.keyboard.press("Control+,");
    await pageB.locator(".modal").waitFor({ timeout: 8000 });
    await pageB.locator('[data-settings-page="shortcuts"]').click();
    const unmappableDetail = await until(async () => {
      const txt = await pageB.evaluate(() => {
        for (const row of document.querySelectorAll(".shortcut-row")) {
          if (
            row.querySelector(".shortcut-title")?.textContent === "Quick chat" &&
            row.querySelector(".shortcut-chord")
          ) {
            return row.querySelector(".shortcut-detail")?.textContent ?? "";
          }
        }
        return "";
      });
      return txt.includes("Windows cannot register this key as a global shortcut. Choose another.")
        ? txt
        : undefined;
    });
    verify("QH-04 settings shows the unmappable-key explanation", !!unmappableDetail, unmappableDetail);

    await closeOwned(second, "QH-05 hotkey-conflict instance closed cleanly");
    await closeOwned(first, "QH-06 hotkey-owner instance closed cleanly");
  } catch (err) {
    runError = err;
    console.error("quick-hotkey e2e failure:", err);
  }

  let allExited = true;
  for (const inst of instances) {
    const { app, proc, ledger } = inst;
    if (!proc) {
      allExited = false;
      ledger.exited = false;
      ledger.outcome = "handle-lost";
      continue;
    }
    if (proc.exitCode !== null || proc.signalCode !== null) {
      ledger.exited = true;
      if (ledger.outcome === "pending") ledger.outcome = "exited";
      continue;
    }
    if (!ledger.exited) {
      const r = await boundedClose(app, proc, { closeMs: 8000, exitMs: 5000, killWaitMs: 3000 });
      ledger.exited = r.exited;
      ledger.outcome = `cleanup:${r.outcome}${r.killed ? "+killed" : ""}`;
    }
    if (!ledger.exited) allExited = false;
  }

  const failed = results.filter((r) => !r.ok);
  const success = failed.length === 0 && !runError && allExited && pageErrors.length === 0;
  writeFileSync(
    join(outDir, "quick-hotkey-e2e-results.json"),
    JSON.stringify(
      {
        results,
        allExited,
        pageErrors,
        instances: instances.map((inst) => ({
          label: inst.ledger.label,
          pid: inst.ledger.pid,
          exited: inst.ledger.exited,
          outcome: inst.ledger.outcome,
          freshDataRoot: inst.freshDataRoot,
          workspaceRoot: inst.workspaceRoot,
        })),
        error: runError ? String(runError) : null,
        at: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
  if (success) {
    for (const inst of instances) {
      if (inst.freshDataRoot && existsSync(inst.freshDataRoot)) {
        rmSync(inst.freshDataRoot, { recursive: true, force: true });
      }
      if (inst.workspaceRoot && existsSync(inst.workspaceRoot)) {
        rmSync(inst.workspaceRoot, { recursive: true, force: true });
      }
    }
  } else {
    console.log(`failure evidence kept: evidence dir ${outDir}`);
  }
  console.log(`\n${results.length - failed.length}/${results.length} quick-hotkey e2e checks passed`);
  return success ? 0 : 1;
}

const isMain =
  Boolean(process.argv[1]) &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  process.exit(await runQuickHotkeyStandalone());
}