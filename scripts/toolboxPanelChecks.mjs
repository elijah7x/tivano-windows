// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-04.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-41 e2e desktop walkthrough: a synthetic standalone turn writes one
// output in its task workspace, the real Electron renderer opens the floating
// Toolbox panel, and outside-click / Escape dismissal are exercised with
// screenshots recorded in the out-of-tree evidence directory.

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron } from "playwright-core";
import { boundedClose } from "./closeBound.mjs";
import { wrapChatElectronApp } from "./chatColumnScope.mjs";
import { resolveEvidenceDir } from "./evidenceDir.mjs";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(SCRIPT_DIR, "..");

export async function runToolboxPanelChecks({
  launch,
  instances,
  snap,
  codexFixture,
  workspaceRoot,
  outDir,
  check,
  boundedClose,
}) {
  const verify = (name, ok, detail) => {
    check(name, ok, detail === undefined ? "" : JSON.stringify(detail));
    if (!ok) throw new Error(name);
  };
  const waitFor = async (fn, timeout = 12000) => {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const value = await fn();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
    return null;
  };

  const s = await launch(
    {
      TIVANO_PROVIDER: "codex",
      TIVANO_CODEX_FIXTURE: codexFixture,
      TIVANO_CODEX_NODE: process.execPath,
      TIVANO_WORKSPACE_ROOT: workspaceRoot,
    },
    "toolbox-panel-walkthrough",
  );
  instances.push(s);
  const { app, proc, ledger } = s;
  const page = await app.firstWindow();
  await page.waitForSelector(".sidebar-head", { timeout: 15000 });
  await page.evaluate(() => window.tivano.invoke("settings:set", { language: "en" }));

  const thread = await page.evaluate(() =>
    window.tivano.invoke("threads:create", {
      projectId: null,
      title: "Toolbox outputs walkthrough",
    }),
  );
  await page.evaluate((threadId) => window.tivano.invoke("threads:select", { id: threadId }), thread.id);
  await page.waitForSelector(".composer textarea", { timeout: 10000 });

  const artifactName = "fixture-checkpoint.txt";
  await page.locator(".composer textarea").fill("ckptfile");
  await page.keyboard.press("Enter");
  const completed = await waitFor(async () => {
    const state = await snap(page);
    const current = state.threads.find((t) => t.id === thread.id);
    if (current?.turn?.status !== "done") return null;
    return {
      state,
      current,
      workspace: state.threadDirectories?.[thread.id],
    };
  });
  verify(
    "TB-01 synthetic standalone turn completed in its task workspace",
    Boolean(completed?.workspace),
    { thread: thread.id, workspace: completed?.workspace },
  );
  verify(
    "TB-02 synthetic output file exists in the real task workspace",
    existsSync(join(completed.workspace, artifactName)),
    join(completed.workspace, artifactName),
  );

  await page.locator(".toolbox-btn").click();
  await page.waitForSelector(".toolbox-pop .toolbox-row", { timeout: 10000 });
  const panelText = await page.locator(".toolbox-pop").innerText();
  verify(
    "TB-03 floating Toolbox lists the turn output",
    panelText.includes(artifactName),
    panelText,
  );
  const geometry = await page.evaluate(() => {
    const el = document.querySelector(".toolbox-pop");
    if (!el) return null;
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return {
      position: style.position,
      width: rect.width,
      height: rect.height,
      right: rect.right,
      bottom: rect.bottom,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
    };
  });
  verify(
    "TB-04 floating panel has bounded desktop geometry inside the window",
    Boolean(
      geometry &&
        geometry.position === "absolute" &&
        geometry.width >= 320 &&
        geometry.height >= 320 &&
        geometry.right <= geometry.innerWidth &&
        geometry.bottom <= geometry.innerHeight,
    ),
    geometry,
  );
  await page.screenshot({ path: join(outDir, "toolbox-panel-open.png") });

  await page.locator(".chat-head h1").click();
  await page.waitForSelector(".toolbox-pop", { state: "detached", timeout: 5000 });
  verify("TB-05 outside click closes the floating panel", true);

  await page.locator(".toolbox-btn").click();
  await page.waitForSelector(".toolbox-pop .toolbox-row", { timeout: 10000 });
  await page.keyboard.press("Escape");
  await page.waitForSelector(".toolbox-pop", { state: "detached", timeout: 5000 });
  verify("TB-06 Escape closes the floating panel", true);
  await page.screenshot({ path: join(outDir, "toolbox-panel-after-close.png") });

  const closeResult = await boundedClose(app, proc);
  ledger.exited = closeResult.exited;
  ledger.outcome = closeResult.outcome;
  verify(
    "TB-07 desktop walkthrough instance exited cleanly",
    closeResult.outcome === "resolved" && closeResult.exited && closeResult.exitCode === 0,
    closeResult,
  );
}

export async function runToolboxPanelStandalone() {
  const require = createRequire(join(ROOT, "package.json"));
  const electronBin = require("electron");
  const outDir = resolveEvidenceDir({ explicit: process.env.E2E_EVIDENCE_DIR, sourceDir: ROOT });
  const dataRoot = mkdtempSync(join(tmpdir(), "tivano-toolbox-data-"));
  const workspaceRoot = mkdtempSync(join(tmpdir(), "tivano-toolbox-ws-"));
  const codexFixture = join(ROOT, "tests", "fixtures", "codex-app-server.mjs");
  const env = { ...process.env, TIVANO_MOCK_TICK_MS: "3" };
  delete env.ELECTRON_RUN_AS_NODE;

  const instances = [];
  const pageErrors = [];
  const results = [];
  const check = (name, ok, detail = "") => {
    results.push({ name, ok, detail });
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
  };
  const snap = (page) => page.evaluate(() => window.tivano.invoke("state:get", {}));
  const launch = async (envOverrides = {}, label = "toolbox-panel") => {
    const app = await electron.launch({
      executablePath: electronBin,
      args: [ROOT, `--data-root=${dataRoot}`],
      env: { ...env, ...envOverrides },
      timeout: 60000,
    });
    let proc = null;
    try {
      proc = app.process();
    } catch {
      proc = null;
    }
    const ledger = { label, pid: proc?.pid ?? null, exited: false, outcome: "pending" };
    const attach = (page) => page.on("pageerror", (error) => pageErrors.push(String(error)));
    app.on("window", attach);
    for (const page of app.windows()) attach(page);
    return { app: wrapChatElectronApp(app), proc, ledger };
  };

  console.log(`evidence dir: ${outDir}`);
  console.log(`isolated data root: ${dataRoot}`);
  console.log(`isolated workspace root: ${workspaceRoot}`);

  let runError = null;
  try {
    await runToolboxPanelChecks({
      launch,
      instances,
      snap,
      codexFixture,
      workspaceRoot,
      outDir,
      check,
      boundedClose,
    });
  } catch (error) {
    runError = error;
    console.error("Toolbox panel E2E failure:", error);
  }

  let allExited = true;
  for (const { app, proc, ledger } of instances) {
    if (!proc) {
      allExited = false;
      ledger.exited = false;
      ledger.outcome = "handle-lost";
      continue;
    }
    if (proc.exitCode !== null || proc.signalCode !== null) {
      ledger.exited = true;
      continue;
    }
    const result = await boundedClose(app, proc, { closeMs: 8000, exitMs: 5000, killWaitMs: 3000 });
    ledger.exited = result.exited;
    ledger.outcome = `cleanup:${result.outcome}${result.killed ? "+killed" : ""}`;
    if (!result.exited) allExited = false;
  }

  const failed = results.filter((result) => !result.ok);
  const success = failed.length === 0 && !runError && allExited && pageErrors.length === 0;
  writeFileSync(
    join(outDir, "toolbox-panel-results.json"),
    JSON.stringify(
      {
        results,
        allExited,
        pageErrors,
        instances: instances.map(({ ledger }) => ledger),
        error: runError ? String(runError) : null,
        at: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
  if (success) {
    rmSync(dataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    rmSync(workspaceRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } else {
    console.log(`failure evidence kept: data root ${dataRoot}, workspace root ${workspaceRoot}`);
  }
  console.log(`\n${results.length - failed.length}/${results.length} toolbox panel checks passed`);
  return success ? 0 : 1;
}

const isMain = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.exit(await runToolboxPanelStandalone());
}
