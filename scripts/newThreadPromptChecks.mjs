// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-13.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Frozen NewThreadPrompt e2e checks — the centred question and editable
// affiliation before a thread's first message: project name as the link,
// the location menu (standalone / projects / add), real moves through
// threads:move-affiliation, zh-Hans rendering.

import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron } from "playwright-core";
import { boundedClose as closeBounded } from "./closeBound.mjs";
import { resolveEvidenceDir } from "./evidenceDir.mjs";

export async function runNewThreadPromptChecks({
  launch: launchApp,
  instances,
  snap,
  outDir,
  check,
  boundedClose,
}) {
  const pickedDir = mkdtempSync(join(tmpdir(), "tivano-ntp-picked-"));
  const pickedName = basename(pickedDir);
  const launch = (label) => launchApp({ TIVANO_TEST_OPEN_DIRECTORY: pickedDir }, label);
  const verify = (name, ok, detail) => {
    check(name, ok, detail === undefined ? "" : JSON.stringify(detail));
    if (!ok) throw new Error(name);
  };
  const waitSnap = async (page, predicate, timeout = 15000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const s = await snap(page);
      if (predicate(s)) return s;
      await new Promise((r) => setTimeout(r, 60));
    }
    throw new Error("Timed out waiting for the expected application state");
  };
  const contrastInfo = (page, selector) =>
    page.evaluate((sel) => {
      const el = document.querySelector(sel);
      if (!el) return null;
      const parse = (value) => {
        const m = String(value).match(/rgba?\(([^)]+)\)/);
        if (!m) return null;
        const parts = m[1].split(",").map((x) => Number.parseFloat(x));
        return parts.length >= 3 ? parts.slice(0, 3) : null;
      };
      const channel = (v) => {
        const x = v / 255;
        return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
      };
      const luminance = (rgb) => 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2]);
      const cs = getComputedStyle(el);
      const fg = parse(cs.color);
      const bg = parse(cs.backgroundColor);
      if (!fg || !bg) return { color: cs.color, background: cs.backgroundColor, ratio: 0 };
      const a = luminance(fg);
      const b = luminance(bg);
      return {
        color: cs.color,
        background: cs.backgroundColor,
        ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05),
      };
    }, selector);

  const s1 = await launch("ntp-main");
  instances.push(s1);
  const { app, proc, ledger } = s1;
  const page = await app.firstWindow();
  await page.waitForSelector(".sidebar-head", { timeout: 15000 });
  await page.evaluate(() => window.tivano.invoke("settings:set", { language: "en" }));

  // A project thread opens on the prompt with the project name as the link.
  const proj = await page.evaluate(() =>
    window.tivano.invoke("projects:create", { name: "NTP Proj" }),
  );
  const th = await page.evaluate(
    (pid) => window.tivano.invoke("threads:create", { projectId: pid }),
    proj.id,
  );
  await page.waitForSelector(".ntp", { timeout: 10000 });
  await page.waitForTimeout(120);
  verify(
    "NTP-00 no sub-agent guide auto-opens over a new chat",
    (await page.locator(".hydra-intro-pop").count()) === 0,
  );
  const q1 = await page.locator(".ntp-q").innerText();
  verify(
    "NTP-01 project question carries the project link",
    q1.includes("What should we build in") &&
      (await page.locator(".ntp-q .ntp-link").innerText()) === "NTP Proj",
    q1,
  );

  // The link opens the location menu: standalone, projects, add.
  await page.locator(".ntp-q .ntp-link").click();
  await page.waitForSelector(".ntp-menu", { timeout: 5000 });
  const menuText = await page.locator(".ntp-menu").innerText();
  verify(
    "NTP-02 menu lists standalone + projects + add",
    menuText.includes("Work without a project") &&
      menuText.includes("Projects") &&
      menuText.includes("NTP Proj") &&
      menuText.includes("Add project…"),
    menuText,
  );
  // The current project row is checked.
  const checked = await page.locator('.ntp-item[aria-checked="true"] .ntp-name').allInnerTexts();
  verify("NTP-02b current project checked", checked.length === 1 && checked[0] === "NTP Proj", checked);
  const menuGeometry = await page.evaluate(() => {
    const menu = document.querySelector(".ntp-menu");
    if (!menu) return { present: false };
    const r = menu.getBoundingClientRect();
    const x = r.left + Math.min(24, Math.max(4, r.width / 2));
    const y = r.top + Math.min(12, Math.max(4, r.height / 2));
    const hit = document.elementFromPoint(x, y);
    return {
      present: true,
      position: getComputedStyle(menu).position,
      left: r.left,
      top: r.top,
      right: r.right,
      bottom: r.bottom,
      width: r.width,
      height: r.height,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      hitInside: hit instanceof Node && menu.contains(hit),
    };
  });
  verify(
    "NTP-02c location menu is fixed, visible and unclipped",
    menuGeometry.present === true &&
      menuGeometry.position === "fixed" &&
      menuGeometry.width > 100 &&
      menuGeometry.height > 80 &&
      menuGeometry.left >= 0 &&
      menuGeometry.top >= 0 &&
      menuGeometry.right <= menuGeometry.viewportWidth &&
      menuGeometry.bottom <= menuGeometry.viewportHeight &&
      menuGeometry.hitInside === true,
    menuGeometry,
  );

  // Standalone moves the thread and the prompt rewords itself.
  await page.locator('.ntp-item:has-text("Work without a project")').click();
  await waitSnap(page, (s) => s.threads.find((x) => x.id === th.id)?.projectId === null);
  await page.waitForSelector('.ntp-q:text-is("What should we build?")', { timeout: 8000 });
  verify("NTP-03 moved standalone + prompt reworded", true);

  // The standalone sub-link reopens the menu; picking a project moves back.
  await page.locator('.ntp-sub .ntp-link').click();
  await page.waitForSelector(".ntp-menu", { timeout: 5000 });
  await page.locator('.ntp-item:has-text("NTP Proj")').click();
  await waitSnap(page, (s) => s.threads.find((x) => x.id === th.id)?.projectId === proj.id);
  await page.waitForSelector('.ntp-q .ntp-link:text-is("NTP Proj")', { timeout: 8000 });
  verify("NTP-04 moved back to the project", true);

  // "Add project…" uses the frozen folder panel path: every chosen folder is
  // bound main-side and the thread moves into the last opened project. The
  // deterministic main-owned test chooser supplies this synthetic folder.
  await page.locator(".ntp-q .ntp-link").click();
  await page.locator('.ntp-item:has-text("Add project…")').click();
  const s2 = await waitSnap(
    page,
    (s) =>
      s.projects.some((p) => p.name === pickedName) &&
      s.threads.find((x) => x.id === th.id)?.projectId ===
        s.projects.find((p) => p.name === pickedName)?.id,
  );
  const pickedProject = s2.projects.find((p) => p.name === pickedName);
  verify(
    "NTP-05 add binds the picked folder and moves the thread",
    pickedProject?.directoryStatus === "available" && typeof pickedProject?.directory === "string",
    { projects: s2.projects.length, directoryStatus: pickedProject?.directoryStatus },
  );

  // Escape closes the menu without moving.
  await page.locator(".ntp-q .ntp-link").click();
  await page.waitForSelector(".ntp-menu", { timeout: 5000 });
  await page.keyboard.press("Escape");
  const menuGone = await page.locator(".ntp-menu").count() === 0;
  verify("NTP-06 Escape closes the menu", menuGone);

  // zh-Hans renders the question with the link inline.
  await page.evaluate(() => window.tivano.invoke("settings:set", { language: "zh-Hans" }));
  await page.waitForSelector(".ntp-q", { timeout: 8000 });
  const qZh = await page.locator(".ntp-q").innerText();
  const headerZh = await page.locator(".chat-head .chat-title-btn").innerText();
  verify(
    "NTP-07 zh-Hans question + link",
    qZh.includes("我们要在") && qZh.includes("里构建什么") &&
      (await page.locator(".ntp-q .ntp-link").innerText()) === pickedName &&
      headerZh === "新对话",
    { qZh, headerZh },
  );
  await page.screenshot({ path: `${outDir}/new-thread-prompt.png` });

  // The guide stays manual-only: clicking the mark opens the same frozen
  // intro, its Settings action lands on the sub-agents page, and its text is
  // legible on its surface in light and dark appearances.
  await page.evaluate(() =>
    window.tivano.invoke("settings:set", {
      language: "en",
      appearanceMode: "light",
      hasSeenHydraIntro: false,
      hydraEnabled: true,
      hydraDefaultEnabled: true,
      hydraIsolateHeads: false,
    }),
  );
  await page.evaluate(
    (threadId) =>
      window.tivano.invoke("turns:send", {
        threadId,
        text: "spawn one guide head [mock:hydra-wait]",
      }),
    th.id,
  );
  await waitSnap(
    page,
    (s) => s.threads.some((x) => x.hydraHead?.leadId === th.id),
    20000,
  );
  await page.waitForSelector(".hydra-mark", { timeout: 8000 });
  await page.locator(".hydra-mark").first().click();
  await page.waitForSelector(".hydra-intro-pop", { timeout: 5000 });
  const introText = await page.locator(".hydra-intro-pop").innerText();
  verify(
    "NTP-08 manual guide opens with frozen content",
    introText.includes("Meet sub-agents") &&
      introText.includes("You ask, the chat leads") &&
      introText.includes("Sub-agents go out in parallel") &&
      introText.includes("Combos") &&
      introText.includes("Set up in Settings"),
    introText,
  );
  const lightIntro = await contrastInfo(page, ".hydra-intro-pop");
  verify(
    "NTP-09 guide text contrast in light",
    lightIntro !== null && lightIntro.ratio >= 4.5,
    lightIntro,
  );
  await page.screenshot({ path: `${outDir}/hydra-guide-light.png` });

  await page.locator('.hydra-intro-pop .hi-btn:has-text("Set up in Settings")').click();
  await page.waitForSelector('.settings-pane[data-page="hydra"]', { timeout: 5000 });
  const settingsHydraText = await page.locator('.settings-pane[data-page="hydra"]').innerText();
  verify(
    "NTP-10 guide Settings action opens sub-agent settings",
    /sub-agents|combos/i.test(settingsHydraText),
    settingsHydraText.slice(0, 240),
  );
  await page.locator(".settings-back-row").click();
  await page.waitForSelector(".settings-modal", { state: "detached", timeout: 5000 });

  await page.evaluate(() =>
    window.tivano.invoke("settings:set", {
      appearanceMode: "dark",
      hasSeenHydraIntro: false,
    }),
  );
  await page.locator(".hydra-mark").first().click();
  await page.waitForSelector(".hydra-intro-pop", { timeout: 5000 });
  const darkIntro = await contrastInfo(page, ".hydra-intro-pop");
  verify(
    "NTP-11 guide text contrast in dark",
    darkIntro !== null && darkIntro.ratio >= 4.5,
    darkIntro,
  );
  await page.screenshot({ path: `${outDir}/hydra-guide-dark.png` });
  await page.locator('.hydra-intro-pop .hi-btn.primary:has-text("Got it")').click();

  const r = await boundedClose(app, proc, { closeMs: 8000, exitMs: 5000, killWaitMs: 3000 });
  ledger.exited = r.exited;
  ledger.outcome = r.killed ? `${r.outcome}+killed` : r.outcome;
  verify("NTP-12 instance closed cleanly", r.exited, r.outcome);
  rmSync(pickedDir, { recursive: true, force: true });
}

export async function runNewThreadPromptStandalone() {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const require = createRequire(join(root, "package.json"));
  const electronBin = require("electron");
  const outDir = resolveEvidenceDir({ explicit: process.env.E2E_EVIDENCE_DIR, sourceDir: root });
  const dataRoot = mkdtempSync(join(tmpdir(), "tivano-ntp-data-"));
  const instances = [];
  const results = [];
  const pageErrors = [];
  const env = { ...process.env, TIVANO_MOCK_TICK_MS: "3" };
  delete env.ELECTRON_RUN_AS_NODE;

  console.log(`evidence dir: ${outDir}`);
  console.log(`isolated data root: ${dataRoot}`);
  const check = (name, ok, detail = "") => {
    results.push({ name, ok, detail });
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
  };
  const snap = (page) => page.evaluate(() => window.tivano.invoke("state:get", {}));
  const launch = async (envOverrides = {}, label = "ntp") => {
    const app = await electron.launch({
      executablePath: electronBin,
      args: [root, `--data-root=${dataRoot}`],
      env: { ...env, ...envOverrides },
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
    return { app, proc, ledger };
  };

  let runErr = null;
  try {
    await runNewThreadPromptChecks({
      launch,
      instances,
      snap,
      outDir,
      check,
      boundedClose: closeBounded,
    });
  } catch (err) {
    runErr = err;
    console.error("NewThreadPrompt E2E failure:", err);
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
      if (ledger.outcome === "pending") ledger.outcome = "exited";
      continue;
    }
    if (!ledger.exited) {
      const r = await closeBounded(app, proc, { closeMs: 8000, exitMs: 5000, killWaitMs: 3000 });
      ledger.exited = r.exited;
      ledger.outcome = `cleanup:${r.outcome}${r.killed ? "+killed" : ""}`;
    }
    if (!ledger.exited) allExited = false;
  }

  const failed = results.filter((r) => !r.ok);
  const success = failed.length === 0 && !runErr && allExited && pageErrors.length === 0;
  writeFileSync(
    join(outDir, "new-thread-prompt-e2e-results.json"),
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
        })),
        error: runErr ? String(runErr) : null,
        at: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
  if (success) {
    if (existsSync(dataRoot)) rmSync(dataRoot, { recursive: true, force: true });
  } else {
    console.log(`failure evidence kept: data root ${dataRoot}`);
  }
  console.log(`\n${results.length - failed.length}/${results.length} new-thread prompt checks passed`);
  return success ? 0 : 1;
}

const isMain =
  Boolean(process.argv[1]) &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  process.exit(await runNewThreadPromptStandalone());
}
