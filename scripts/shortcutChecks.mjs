// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-10-31.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Shortcut e2e checks: v3.4 exposes only the Quick chat recorder in
// Settings. That recorder applies only v3.4's usable-modifier validation,
// not the retired general editor's conflict or system-reserved rules.
// Legacy stored overrides stay compatible, and default chords run commands —
// palette toggle, thread navigation, stop, direct archive, prompted
// archive, queue-behind-turn.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron } from "playwright-core";
import { boundedClose } from "./closeBound.mjs";
import { resolveEvidenceDir } from "./evidenceDir.mjs";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(SCRIPT_DIR, "..");

export async function runShortcutChecks({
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
  const until = async (fn, ms = 15000) => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await fn();
      if (v !== undefined) return v;
      if (Date.now() > end) return undefined;
      await new Promise((r) => setTimeout(r, 80));
    }
  };

  const env = {
    TIVANO_PROVIDER: "codex",
    TIVANO_CODEX_FIXTURE: codexFixture,
    TIVANO_CODEX_NODE: process.execPath,
    TIVANO_WORKSPACE_ROOT: workspaceRoot,
  };
  const sA = await launch(env, "s-shcut-a");
  instances.push(sA);
  const { app, proc, ledger } = sA;
  const page = await app.firstWindow();
  await page.waitForSelector(".sidebar-head", { timeout: 15000 });
  await page.evaluate(() => window.tivano.invoke("settings:set", { language: "en" }));

  const press = async (chord) => page.keyboard.press(chord); // playwright names: Meta, Control, Shift, etc.

  // --- Cmd/Ctrl+K opens the palette through the dispatch table ---------
  await press("Control+k");
  await page.locator(".cmd-palette, .palette, [role='dialog']").first().waitFor({ timeout: 8000 });
  const paletteOpen = await page.evaluate(() => !!document.querySelector("input[placeholder*='Search'], .palette input"));
  verify("SC-01 ⌘K opened the command palette", paletteOpen === true);
  await page.keyboard.press("Escape");

  // --- v3.4 settings exposes only the Quick chat recorder ----------------
  await page.evaluate(() =>
    window.tivano.invoke("settings:set", { quickChatEnabled: true, shortcuts: {} }),
  );
  await press("Control+,");
  await page.locator(".settings-modal").waitFor({ timeout: 8000 });
  await page.locator('[data-settings-page="conversation"]').click();
  const headings = await page.locator(".settings-modal h3").allTextContents();
  verify(
    "SC-02 v3.4 Conversation keeps Quick chat and omits the retired shortcut editor",
    headings.includes("Quick chat") && !headings.includes("Keyboard shortcuts"),
    headings,
  );
  const quickButton = page.locator(".quick-shortcut-button");
  await quickButton.waitFor({ timeout: 5000 });
  const quickDefault = (await quickButton.textContent())?.trim();
  verify(
    "SC-03 frozen Quick chat default labelled Ctrl+Shift+Space",
    quickDefault === "Ctrl+Shift+Space",
    quickDefault,
  );

  // --- record a NEW punctuation chord for Quick chat: Ctrl+Shift+] ----------
  await quickButton.click();
  await page.locator(".quick-shortcut-popover").waitFor({ timeout: 5000 });
  await press("Control+Shift+BracketRight");
  const quickRecorded = await until(async () => {
    const v = (await quickButton.textContent())?.trim();
    return v === "Ctrl+Shift+]" ? v : undefined;
  });
  verify("SC-04 physical punctuation chord recorded for Quick chat", quickRecorded === "Ctrl+Shift+]", quickRecorded);

  // --- v3.4 validation: a chord needs Ctrl/Alt (⌘/⌃/⌥ on macOS), but the
  // retired general-editor conflict and reserved-chord rules do not apply.
  await quickButton.click();
  await page.locator(".quick-shortcut-popover").waitFor({ timeout: 5000 });
  await page.keyboard.down("Control");
  await page.keyboard.down("Shift");
  await page.keyboard.up("Shift");
  const previewCaps = await until(async () => {
    const caps = await page.locator(".quick-keycap").allTextContents();
    return caps.length === 2 && caps[0] === "Ctrl" && caps[1] === "A" ? caps : undefined;
  });
  verify(
    "SC-05a unlatched keycaps refresh when a modifier is released",
    previewCaps?.length === 2 && previewCaps[0] === "Ctrl" && previewCaps[1] === "A",
    previewCaps,
  );
  await page.keyboard.up("Control");
  await page.keyboard.down("Shift");
  await page.keyboard.down("KeyS");
  const typing = await page.locator(".quick-shortcut-message").textContent({ timeout: 5000 }).catch(() => "");
  verify(
    "SC-05 shift-only typing chord refused",
    typing?.includes("Add Ctrl or Alt so the shortcut works in every app.") === true,
    typing,
  );
  await page.keyboard.up("Shift");
  const latchedCaps = await page.locator(".quick-keycap").allTextContents();
  verify(
    "SC-05b a judged chord keeps its captured keycaps until every key is released",
    latchedCaps.length === 2 && latchedCaps[0] === "Shift" && latchedCaps[1] === "S",
    latchedCaps,
  );
  await page.keyboard.up("KeyS");
  await page.keyboard.down("Control");
  await page.keyboard.down("Shift");
  await page.keyboard.down("NumpadEnter");
  const unmappableTyping = await page.locator(".quick-shortcut-message").textContent({ timeout: 5000 }).catch(() => "");
  verify(
    "SC-05c physically distinct NumpadEnter is refused as unmappable",
    unmappableTyping?.includes("This key cannot be a shortcut.") === true,
    unmappableTyping,
  );
  await page.keyboard.up("NumpadEnter");
  await page.keyboard.up("Shift");
  await page.keyboard.up("Control");
  await press("Control+k"); // owned by the in-app palette, still recordable here in v3.4
  const conflictAccepted = await until(async () => {
    const v = (await quickButton.textContent())?.trim();
    return v === "Ctrl+K" ? v : undefined;
  });
  verify(
    "SC-06 v3.4 Quick chat recorder does not apply the retired conflict rules",
    conflictAccepted === "Ctrl+K",
    conflictAccepted,
  );

  // --- real Electron registration state distinguishes unsupported keys ------
  await page.evaluate(() =>
    window.tivano.invoke("settings:set", {
      shortcuts: {
        quickChat: { key: "F20", mod: true, ctrl: false, alt: true, shift: true },
      },
    }),
  );
  const f20State = await until(async () => {
    const state = await page.evaluate(() => window.tivano.invoke("quick:state", {}));
    return state.shortcutFailed === false && state.shortcutFailure === null ? state : undefined;
  });
  verify(
    "SC-06b Ctrl+Alt+Shift+F20 armed through Electron globalShortcut",
    f20State?.shortcutFailed === false && f20State?.shortcutFailure === null,
    f20State,
  );
  await page.evaluate(() =>
    window.tivano.invoke("settings:set", {
      shortcuts: {
        quickChat: { key: "NumpadEnter", mod: true, ctrl: false, alt: false, shift: true },
      },
    }),
  );
  const unmappableState = await until(async () => {
    const state = await page.evaluate(() => window.tivano.invoke("quick:state", {}));
    return state.shortcutFailure === "unmappable" ? state : undefined;
  });
  verify(
    "SC-06c NumpadEnter reports unmappable rather than a conflict",
    unmappableState?.shortcutFailed === true && unmappableState?.shortcutFailure === "unmappable",
    unmappableState,
  );
  const unmappableDetail = await until(async () => {
    const text = await page.locator(".settings-modal").textContent();
    return text?.includes("This key cannot be registered as a global shortcut. Choose another.") ? text : undefined;
  });
  verify(
    "SC-06d settings detail explains the unmappable key honestly",
    unmappableDetail !== undefined,
    unmappableDetail?.slice(0, 240),
  );
  await page.evaluate(() => window.tivano.invoke("settings:set", { shortcuts: {} }));

  // --- remove and reset actions live inside the recording popover --------
  await quickButton.click();
  await page.locator(".quick-shortcut-popover").waitFor({ timeout: 5000 });
  await page.locator(".quick-shortcut-mini", { hasText: "Remove shortcut" }).click();
  const cleared = await until(async () => {
    const v = (await quickButton.textContent())?.trim();
    return v === "Record shortcut" ? v : undefined;
  });
  verify("SC-07 Remove shortcut cleared the chord", cleared === "Record shortcut", cleared);
  await quickButton.click();
  await page.locator(".quick-shortcut-popover").waitFor({ timeout: 5000 });
  await page.locator(".quick-shortcut-mini", { hasText: "Reset to default" }).click();
  const restored = await until(async () => {
    const v = (await quickButton.textContent())?.trim();
    return v === "Ctrl+Shift+Space" ? v : undefined;
  });
  verify("SC-08 Reset restored Ctrl+Shift+Space", restored === "Ctrl+Shift+Space", restored);
  await page.keyboard.press("Escape"); // close settings

  // --- seed a terminal override, then verify it actually DISPATCHES -----
  // v3.4 retired the general shortcut editor; the compatibility override is
  // still honored for existing installations, so seed the same stored value
  // the retired editor used to write.
  await page.evaluate(() =>
    window.tivano.invoke("settings:set", {
      shortcuts: {
        toggleTerminal: { key: "KeyS", mod: true, ctrl: false, alt: false, shift: true },
      },
    }),
  );
  // The new chord toggles the real terminal dock.
  const termThread = await page.evaluate(() =>
    window.tivano.invoke("threads:create", { projectId: null }),
  );
  await page.evaluate((tid) => window.tivano.invoke("threads:select", { id: tid }), termThread.id);
  await press("Control+Shift+s");
  const dockUp = await until(async () =>
    (await page.locator(".term-panel").count()) > 0 ? true : undefined,
  );
  verify("SC-09 recorded chord toggled the real terminal dock", dockUp === true);
  await press("Control+Shift+s");
  const dockDown = await until(async () =>
    (await page.locator(".term-panel").count()) === 0 ? true : undefined,
  );
  verify("SC-10 second press hides the dock", dockDown === true);

  // --- next/prev thread navigation (⌃Tab / ⌃⇧Tab on macOS) --------------
  const t2 = await page.evaluate(() =>
    window.tivano.invoke("threads:create", { projectId: null }),
  );
  await page.evaluate((tid) => window.tivano.invoke("threads:select", { id: tid }), t2.id);
  await press("Control+Tab");
  const prevSel = await until(async () => {
    const s = await snap(page);
    return s.selectedThreadId !== t2.id ? s.selectedThreadId : undefined;
  });
  verify("SC-11 ⌃Tab walked to the previous thread", prevSel === termThread.id, prevSel);
  await press("Control+Shift+Tab");
  const nextSel = await until(async () => {
    const s = await snap(page);
    return s.selectedThreadId === t2.id ? s.selectedThreadId : undefined;
  });
  verify("SC-12 ⌃⇧Tab walked back", nextSel === t2.id, nextSel);

  // --- ⌘. cancels a REAL held turn; ⌘↵ queues exactly once --------------
  // Unbound threads fail synchronously with WORKSPACE_NOT_CONFIGURED — an
  // "error" end state there proves nothing about stopTurn. A codex-fixture
  // [mock:approval] turn on a project-bound thread actually holds
  // waiting-approval until a decision arrives.
  const scProj = await page.evaluate((n) =>
    window.tivano.invoke("projects:create", { name: n }), "sc-proj");
  const tRun = await page.evaluate((pid) =>
    window.tivano.invoke("threads:create", { projectId: pid }), scProj.id);
  await page.evaluate((tid) => window.tivano.invoke("threads:select", { id: tid }), tRun.id);
  await page.evaluate((tid) =>
    window.tivano.invoke("turns:send", { threadId: tid, text: "please [mock:approval] hold the line" }),
  tRun.id);
  const held = await until(async () => {
    const s = await snap(page);
    const st = s.threads.find((t) => t.id === tRun.id)?.turn?.status;
    return st === "waiting-approval" ? st : undefined;
  });
  verify("SC-13a approval turn is genuinely held", held === "waiting-approval", held);
  // While it waits, the Queue hint shows the effective ⌘Return label, and
  // ⌘↵ queues the draft exactly once — the dispatcher owns the chord, so
  // the composer's own Enter path must not double-fire.
  const qTitle = await page.locator(".send-btn").getAttribute("title", { timeout: 10000 });
  verify("SC-13b running send button carries the frozen stop/steer help", qTitle === "Stop · Return steers", qTitle);
  await page.locator(".composer textarea").fill("queued-behind");
  await press("Control+Enter");
  const queuedOnce = await until(async () => {
    const s = await snap(page);
    const q = s.threads.find((t) => t.id === tRun.id)?.followUps;
    return q?.length === 1 ? q : undefined;
  });
  verify("SC-13c ⌘↵ queued the draft exactly once", queuedOnce?.[0]?.text === "queued-behind", queuedOnce);
  await press("Control+.");
  const stopped = await until(async () => {
    const s = await snap(page);
    const st = s.threads.find((t) => t.id === tRun.id)?.turn?.status;
    return st && st !== "running" && st !== "waiting-approval" ? st : undefined;
  });
  verify("SC-13d ⌘. stopped the held turn honestly", ["cancelled", "interrupted", "error", "denied"].includes(stopped), stopped);

  // --- ⌘⇧⌫ archives directly; ⌘W prompts ---------------------------------
  const t3 = await page.evaluate(() =>
    window.tivano.invoke("threads:create", { projectId: null }),
  );
  await page.evaluate((tid) => window.tivano.invoke("threads:select", { id: tid }), t3.id);
  await press("Control+Shift+Backspace");
  const gone = await until(async () => {
    const s = await snap(page);
    return s.threads.find((t) => t.id === t3.id)?.isArchived === true ? true : undefined;
  });
  verify("SC-14 ⇧⌘⌫ archived the selected thread directly", gone === true);

  const t4 = await page.evaluate(() =>
    window.tivano.invoke("threads:create", { projectId: null }),
  );
  await page.evaluate((tid) => window.tivano.invoke("threads:select", { id: tid }), t4.id);
  await press("Control+w");
  await page.locator(".modal[role='alertdialog']").waitFor({ timeout: 8000 });
  verify("SC-15 ⌘W opened the archive prompt", true);
  await page.keyboard.press("Enter"); // frozen: Return archives
  const archivedViaPrompt = await until(async () => {
    const s = await snap(page);
    return s.threads.find((t) => t.id === t4.id)?.isArchived === true ? true : undefined;
  });
  verify("SC-16 Return archived via the prompt", archivedViaPrompt === true);

  // --- overrides persist across relaunch ----------------------------------
  const aClose = await boundedClose(app, proc);
  ledger.exited = aClose.exited;
  ledger.outcome = aClose.outcome;
  verify("SC-17 instance closed cleanly", aClose.outcome === "resolved" && aClose.exited, aClose);

  const sB = await launch(env, "s-shcut-b");
  instances.push(sB);
  const pageB = await sB.app.firstWindow();
  await pageB.waitForSelector(".sidebar-head", { timeout: 15000 });
  const persisted = await pageB.evaluate(() =>
    window.tivano.invoke("state:get", {}).then((s) => s.settings.shortcuts),
  );
  verify(
    "SC-18 ⇧⌘S override survived relaunch",
    persisted?.toggleTerminal?.key === "KeyS" && persisted.toggleTerminal.mod === true,
    persisted,
  );
  await pageB.evaluate(() => window.tivano.invoke("settings:set", { language: "zh-Hans" }));
  await pageB.keyboard.press("Control+,");
  await pageB.locator(".settings-modal").waitFor({ timeout: 8000 });
  await pageB.locator('[data-settings-page="conversation"]').click();
  const zhSection = await pageB.evaluate(() =>
    [...document.querySelectorAll(".settings-modal h3")].map((x) => x.textContent),
  );
  verify(
    "SC-19 zh section renders localized",
    zhSection.includes("快速对话") && !zhSection.includes("键盘快捷键"),
    zhSection,
  );
  await pageB.screenshot({ path: `${outDir}/98-shortcuts-zh.png` });
  // Shared store is handed to downstream modules: restore en + defaults,
  // and bring back the threads this module archived.
  await pageB.evaluate(() => window.tivano.invoke("settings:set", { language: "en" }));
  await pageB.evaluate(() =>
    window.tivano.invoke("settings:set", { shortcuts: {}, quickChatEnabled: false }),
  );
  await pageB.evaluate((ids) =>
    Promise.all(ids.map((id) => window.tivano.invoke("threads:unarchive", { id }))),
  [t3.id, t4.id]);
  const handoff = await pageB.evaluate(() =>
    window.tivano.invoke("state:get", {}).then((s) => ({
      lang: s.settings.language, shortcuts: s.settings.shortcuts,
    })),
  );
  verify(
    "SC-20 shared store restored to en + default shortcuts",
    handoff.lang === "en" && Object.keys(handoff.shortcuts ?? {}).length === 0,
    handoff,
  );
  const bClose = await boundedClose(sB.app, sB.proc);
  sB.ledger.exited = bClose.exited;
  sB.ledger.outcome = bClose.outcome;
  verify("SC-21 relaunch instance closed cleanly", bClose.outcome === "resolved" && bClose.exited, bClose);
}

export async function runShortcutStandalone() {
  const require = createRequire(join(ROOT, "package.json"));
  const electronBin = require("electron");
  const outDir = resolveEvidenceDir({ explicit: process.env.E2E_EVIDENCE_DIR, sourceDir: ROOT });
  const dataRoot = mkdtempSync(join(tmpdir(), "tivano-shortcut-data-"));
  const workspaceRoot = mkdtempSync(join(tmpdir(), "tivano-shortcut-ws-"));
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
  const launch = async (envOverrides = {}, label = "shortcut") => {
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
    return { app, proc, ledger };
  };

  console.log(`evidence dir: ${outDir}`);
  console.log(`isolated data root: ${dataRoot}`);
  console.log(`isolated workspace root: ${workspaceRoot}`);

  let runError = null;
  try {
    await runShortcutChecks({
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
    console.error("Shortcut E2E failure:", error);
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
    join(outDir, "shortcut-e2e-results.json"),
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
  console.log(`\n${results.length - failed.length}/${results.length} shortcut checks passed`);
  return success ? 0 : 1;
}

const isMain = Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.exit(await runShortcutStandalone());
}
