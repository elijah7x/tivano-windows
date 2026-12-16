// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-11-26.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-53 E2E checks: floating tray sidebar geometry + collapse/reopen,
// lean top bar + overflow menu, changes popover anchored below top-bar
// +/− numbers via click / Ctrl+D / Command Palette "Toggle changes",
// 8 consolidated Settings pages (no page-level search, keyboard nav, scroll reset,
// HydraMark -> Hydra page), 28px/24px button sizing, and zh-Hans copy.

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron } from "playwright-core";
import { boundedClose } from "./closeBound.mjs";
import { resolveEvidenceDir } from "./evidenceDir.mjs";
import { buildPackagedHelperTestLayout } from "./packagedHelperTestLayout.mjs";

const GIT = process.platform === "win32" ? "git" : "/usr/bin/git";
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(SCRIPT_DIR, "..");

function runGit(cwd, args) {
  return execFileSync(GIT, args, {
    cwd,
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    },
    encoding: "utf8",
  });
}

function recordCloseResult(ledger, result, outcome = result.outcome) {
  ledger.exited = result.exited;
  ledger.outcome = outcome;
  ledger.exitCode = result.exitCode;
  ledger.signalCode = result.signalCode;
  ledger.killed = result.killed;
  ledger.cleanClose =
    result.outcome === "resolved" &&
    result.exited &&
    result.exitCode === 0 &&
    result.killed !== true;
}

export async function runP253ChromeChecks({
  launch,
  instances,
  snap,
  dataRoot,
  workspaceRoot,
  codexFixture,
  outDir,
  check,
  boundedClose,
}) {
  const verify = (name, ok, detail) => {
    check(name, ok, detail === undefined ? "" : JSON.stringify(detail));
    if (!ok) throw new Error(name);
  };
  const waitSnapshot = async (page, predicate, timeout = 15000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const s = await snap(page);
      if (predicate(s)) return s;
      await new Promise((r) => setTimeout(r, 60));
    }
    throw new Error("Timed out waiting for the expected application state");
  };
  const mod = process.platform === "darwin" ? "Meta" : "Control";

  // Give the first chrome session a real user-selected project directory so
  // the overflow menu's Open in actions are enabled and exercise the live IPC
  // path instead of stopping at disabled menu items.
  const storePath = join(dataRoot, "store.json");
  if (!existsSync(storePath)) {
    throw new Error("Expected store.json in dataRoot before P253 chrome checks");
  }
  const openinProjectId = randomUUID();
  const openinProjectDir = realpathSync(mkdtempSync(join(workspaceRoot, "p253-openin-")));
  const chromeDoc = JSON.parse(readFileSync(storePath, "utf8"));
  chromeDoc.projects.push({
    id: openinProjectId,
    name: "P253 Chrome Project",
    createdAt: Date.now(),
    expanded: true,
    directory: openinProjectDir,
  });
  writeFileSync(storePath, JSON.stringify(chromeDoc));
  const chromeGrantsPath = join(dataRoot, "workspace-grants.json");
  const chromeGrants = existsSync(chromeGrantsPath)
    ? JSON.parse(readFileSync(chromeGrantsPath, "utf8"))
    : { version: 1, grants: {}, userGrants: {} };
  chromeGrants.version = 1;
  chromeGrants.grants = chromeGrants.grants ?? {};
  chromeGrants.userGrants = chromeGrants.userGrants ?? {};
  chromeGrants.userGrants[openinProjectId] = openinProjectDir;
  writeFileSync(chromeGrantsPath, JSON.stringify(chromeGrants));

  // --- Session 1: tray sidebar, lean top bar, empty-state popover, Settings ---
  const s1 = await launch({}, "p253-chrome");
  instances.push(s1);
  const page = await s1.app.firstWindow();
  await page.waitForSelector(".sidebar-head", { timeout: 15000 });
  await page.evaluate(() =>
    window.tivano.invoke("settings:set", {
      language: "en",
      sidebarWidth: 268,
      hasSeenHydraIntro: true,
      hydraEnabled: true,
      hydraPairs: [
        {
          id: "p253-pair",
          provider: "mock",
          headProfiles: [{ id: "p253-prof", name: "quick", provider: "mock" }],
        },
      ],
    }),
  );

  // Ensure sidebar is visible in its default 268px tray state.
  if ((await page.locator(".sidebar").count()) === 0) {
    await page.locator(".sidebar-reopen").click();
    await page.waitForSelector(".sidebar.sidebar-tray", { timeout: 8000 });
  }

  // P253-E2E-01: Floating tray sidebar geometry, edge offset, collapse & reopen.
  const trayGeom = await page.evaluate(() => {
    const nav = document.querySelector(".sidebar.sidebar-tray");
    const edge = document.querySelector('.sidebar-edge[data-open="true"]');
    if (!nav || !edge) return null;
    const cs = getComputedStyle(nav);
    return {
      marginTop: cs.marginTop,
      marginLeft: cs.marginLeft,
      marginBottom: cs.marginBottom,
      borderRadius: cs.borderRadius,
      borderTopWidth: cs.borderTopWidth,
      boxShadow: cs.boxShadow,
      edgeLeft: edge.getBoundingClientRect().left,
      sidebarWidth: nav.getBoundingClientRect().width,
    };
  });
  verify(
    "P253-E2E-01a sidebar tray has 8px inset, 16px radius, border, shadow, and +5px edge",
    Boolean(
      trayGeom &&
        trayGeom.marginTop === "8px" &&
        trayGeom.marginLeft === "8px" &&
        trayGeom.marginBottom === "8px" &&
        trayGeom.borderRadius === "16px" &&
        trayGeom.borderTopWidth === "0.5px" &&
        trayGeom.boxShadow !== "none" &&
        Math.abs(trayGeom.edgeLeft - (trayGeom.sidebarWidth + 5)) <= 2,
    ),
    trayGeom,
  );

  // Ensure a project-backed thread with an available directory exists so the
  // Scripts and Open in overflow actions are both live.
  const chromeThread = await page.evaluate(
    (projectId) => window.tivano.invoke("threads:create", { projectId }),
    openinProjectId,
  );
  await page.evaluate(
    (threadId) => window.tivano.invoke("threads:select", { id: threadId }),
    chromeThread.id,
  );
  await waitSnapshot(page, (s) => s.selectedThreadId === chromeThread.id);
  await page.waitForSelector(".chat-top-controls", { timeout: 10000 });

  await page.keyboard.press(`${mod}+b`);
  await page.waitForSelector(".sidebar", { state: "detached", timeout: 8000 });
  await page.waitForSelector(".sidebar-reopen", { timeout: 8000 });
  await page.locator(".sidebar-reopen").click();
  await page.waitForSelector(".sidebar.sidebar-tray", { timeout: 8000 });
  verify(
    "P253-E2E-01b sidebar collapses via shortcut and reopens via .sidebar-reopen",
    (await page.locator(".sidebar.sidebar-tray").count()) === 1 &&
      (await page.locator(".sidebar-reopen").count()) === 0,
  );

  // P253-E2E-02: Lean top bar & overflow menu (⋯).
  const topBarCounts = await page.evaluate(() => ({
    controls: document.querySelectorAll(".chat-top-controls").length,
    hydra: document.querySelectorAll(".chat-top-controls .hydra-mark").length,
    capsule: document.querySelectorAll(".chat-top-controls .chrome-capsule").length,
    capsuleBtns: document.querySelectorAll(".chat-top-controls .chrome-capsule .term-toggle").length,
    moreBtn: document.querySelectorAll(".chat-top-controls .more-controls-btn").length,
    composerAnchor: document.querySelectorAll(".composer-changes-anchor").length,
    standaloneForward: document.querySelectorAll('.chat-top-controls > button[title="Forward to new thread"]').length,
    standaloneOpenIn: [...document.querySelectorAll(".chat-top-controls > .openin")].filter(
      (el) => !el.classList.contains("more-controls") && !el.classList.contains("branch-menu"),
    ).length,
    openinClasses: [...document.querySelectorAll(".chat-top-controls > .openin")].map((el) => el.className),
  }));
  verify(
    "P253-E2E-02a top bar keeps only daily controls and removes standalone secondary buttons",
    topBarCounts.controls === 1 &&
      topBarCounts.hydra === 1 &&
      topBarCounts.capsule === 1 &&
      topBarCounts.capsuleBtns === 2 &&
      topBarCounts.moreBtn === 1 &&
      topBarCounts.composerAnchor === 0 &&
      topBarCounts.standaloneForward === 0 &&
        topBarCounts.standaloneOpenIn === 0,
    topBarCounts,
  );

  const openMoreMenu = async () => {
    if ((await page.locator(".more-controls-menu").count()) === 0) {
      await page.locator(".more-controls-btn").click();
      await page.waitForSelector(".more-controls-menu", { timeout: 5000 });
    }
  };

  await openMoreMenu();
  const menuText = await page.locator(".more-controls-menu").innerText();
  const openInCount = await page.locator(".more-controls-menu [data-openin-item]").count();
  verify(
    "P253-E2E-02b overflow menu holds Forward, Thread worktree, Scripts, and Open in items",
    menuText.includes("Forward to new thread") &&
      menuText.includes("Thread worktree") &&
      menuText.includes("Scripts") &&
      openInCount >= 2,
    { menuText, openInCount },
  );
  // Exercise every overflow-menu action family. The dialog-opening items are
  // closed without mutating the thread; Copy path uses the real clipboard IPC
  // against the synthetic project directory, and Forward creates a real
  // continuation thread in the same project.
  await page.locator('.more-controls-menu [role="menuitem"]', { hasText: "Thread worktree" }).click();
  await page.waitForSelector(".wt-dialog", { timeout: 5000 });
  await page.locator('.wt-dialog .modal-actions button', { hasText: "Close" }).click();
  await page.waitForSelector(".wt-dialog", { state: "detached", timeout: 5000 });

  await openMoreMenu();
  await page.locator('.more-controls-menu [role="menuitem"]', { hasText: "Copy path" }).click();
  await page.waitForSelector(".more-controls-menu", { state: "detached", timeout: 5000 });
  const copiedPath = await s1.app.evaluate(({ clipboard }) => clipboard.readText());

  await openMoreMenu();
  await page.locator('.more-controls-menu [role="menuitem"]', { hasText: "Scripts" }).click();
  await page.waitForSelector(".scripts-dialog", { timeout: 5000 });
  await page.locator('.scripts-dialog .modal-actions button', { hasText: "Close" }).click();
  await page.waitForSelector(".scripts-dialog", { state: "detached", timeout: 5000 });

  await openMoreMenu();
  await page.locator('.more-controls-menu [role="menuitem"]', { hasText: "Forward to new thread" }).click();
  const forwardedSnapshot = await waitSnapshot(page, (s) => {
    const selected = s.threads.find((th) => th.id === s.selectedThreadId);
    return Boolean(
      s.selectedThreadId !== chromeThread.id &&
        selected &&
        selected.projectId === openinProjectId &&
        selected.title.startsWith("Continued:"),
    );
  });
  const forwardedSelected = forwardedSnapshot.threads.find(
    (th) => th.id === forwardedSnapshot.selectedThreadId,
  );
  verify(
    "P253-E2E-02c overflow menu exercises Thread worktree, Open in, Scripts, and Forward",
    copiedPath === openinProjectDir &&
      (await page.locator(".more-controls-menu").count()) === 0 &&
      forwardedSelected?.projectId === openinProjectId,
    { copiedPath, openinProjectDir, forwardedSelected },
  );

  // P253-E2E-03 (empty state): Ctrl+D and Command Palette "Toggle changes".
  await page.keyboard.press(`${mod}+d`);
  await page.waitForSelector('.thread-changes-pop[data-anchor="topbar"]', { timeout: 5000 });
  const emptyTitle = await page.locator(".thread-changes-pop .tc-empty-title").innerText();
  const headBox1 = await page.locator(".chat-head").boundingBox();
  const popBox1 = await page.locator(".thread-changes-pop").boundingBox();
  const compBox1 = await page.locator(".composer").boundingBox();
  verify(
    "P253-E2E-03a Cmd/Ctrl+D opens topbar-anchored empty changes popover above the composer",
    emptyTitle.includes("No changes yet") &&
      Boolean(
        headBox1 &&
          popBox1 &&
          compBox1 &&
          popBox1.y >= headBox1.y &&
          popBox1.y <= headBox1.y + headBox1.height + 24 &&
          popBox1.y < compBox1.y - 40,
      ),
    { emptyTitle, headBox1, popBox1, compBox1 },
  );
  await page.keyboard.press("Escape");
  await page.waitForSelector(".thread-changes-pop", { state: "detached", timeout: 5000 });

  await page.keyboard.press(`${mod}+k`);
  await page.waitForSelector(".palette-input input", { timeout: 5000 });
  await page.locator(".palette-input input").fill("Toggle changes");
  await page.locator(".palette-item", { hasText: "Toggle changes" }).first().click();
  await page.waitForSelector('.thread-changes-pop[data-anchor="topbar"]', { timeout: 5000 });
  verify(
    "P253-E2E-03b Command Palette Toggle changes opens topbar-anchored popover",
    (await page.locator('.thread-changes-pop[data-anchor="topbar"] .tc-empty-title').count()) === 1,
  );
  await page.locator(".tc-pop-close").click();
  await page.waitForSelector(".thread-changes-pop", { state: "detached", timeout: 5000 });

  // P253-E2E-04: Consolidated Settings (8 pages, no page-level search, keyboard nav, scroll reset, HydraMark -> hydra).
  await page.evaluate(() => window.tivano.invoke("settings:set", { hasSeenHydraIntro: false }));
  await waitSnapshot(page, (s) => s.settings.hasSeenHydraIntro === false);
  await page.locator(".hydra-mark").click();
  await page.waitForSelector(".hydra-intro-pop", { timeout: 5000 });
  await page.locator(".hydra-intro-pop button", { hasText: "Set up in Settings" }).click();
  await page.waitForSelector('.settings-pane[data-page="hydra"]', { timeout: 5000 });
  verify(
    "P253-E2E-04a HydraMark Set up in Settings opens Settings directly on the Hydra page",
    (await page.locator('[data-settings-page="hydra"][aria-selected="true"]').count()) === 1,
  );

  const expectedSettingsPages = [
    "appearance",
    "conversation",
    "providers",
    "models",
    "hydra",
    "connections",
    "storage",
    "about",
  ];
  const settingsInfo = await page.evaluate(() => ({
    pages: [...document.querySelectorAll("[data-settings-page]")].map((el) =>
      el.getAttribute("data-settings-page"),
    ),
  }));
  const pageSearchAudit = [];
  for (const settingsPage of expectedSettingsPages) {
    await page.locator(`[data-settings-page="${settingsPage}"]`).click();
    await page.waitForSelector(`.settings-pane[data-page="${settingsPage}"]`, { timeout: 5000 });
    pageSearchAudit.push(
      await page.evaluate((pageId) => {
        const inputs = [
          ...document.querySelectorAll(
            '.settings-modal input[type="search"], .settings-modal .settings-search',
          ),
        ].map((el) => {
          const allowed =
            Boolean(el.closest(".settings-pane")) &&
            !el.classList.contains("settings-search") &&
            ((pageId === "models" && el.classList.contains("ml-search")) ||
              (pageId === "storage" && el.classList.contains("archive-search")));
          return {
            className: typeof el.className === "string" ? el.className : "",
            ariaLabel: el.getAttribute("aria-label") ?? "",
            placeholder: el.getAttribute("placeholder") ?? "",
            inPane: Boolean(el.closest(".settings-pane")),
            settingsSearchClass: el.classList.contains("settings-search"),
            allowed,
          };
        });
        return {
          page: pageId,
          inputs,
          unexpected: inputs.filter((input) => !input.allowed),
        };
      }, settingsPage),
    );
  }
  const unexpectedPageSearchInputs = pageSearchAudit.flatMap((entry) =>
    entry.unexpected.map((input) => ({ page: entry.page, input })),
  );
  verify(
    "P253-E2E-04b Settings has 8 pages in order and no page-search field beyond allow-listed list filters",
    settingsInfo.pages.join(",") === expectedSettingsPages.join(",") &&
      unexpectedPageSearchInputs.length === 0,
    { settingsInfo, pageSearchAudit },
  );

  await s1.app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler("models:list");
    ipcMain.handle("models:list", () => ({
      state: "ready",
      models: [
        {
          id: "synthetic-model-a",
          name: "Synthetic Model A",
          efforts: ["low"],
          isDefault: true,
        },
      ],
    }));
  });
  await page.evaluate(() =>
    window.tivano.invoke("settings:set", {
      modelList: [{ provider: "codex", modelID: "synthetic-model-a" }],
    }),
  );
  await waitSnapshot(
    page,
    (s) => (s.settings.modelList ?? []).some((p) => p.modelID === "synthetic-model-a"),
  );

  // Scroll reset check on a scrollable Settings page (Conversation).
  await page.locator('[data-settings-page="appearance"]').focus();
  await page.keyboard.press("ArrowDown");
  await page.waitForSelector('.settings-pane[data-page="conversation"]', { timeout: 5000 });
  const scrolledBefore = await page.evaluate(() => {
    const pane = document.querySelector(".settings-pane");
    if (!pane) return null;
    if (pane.scrollHeight <= pane.clientHeight) {
      pane.style.maxHeight = "220px";
    }
    pane.scrollTop = 120;
    return {
      scrollHeight: pane.scrollHeight,
      clientHeight: pane.clientHeight,
      scrollTop: pane.scrollTop,
    };
  });
  await page.locator('[data-settings-page="models"]').click();
  await page.waitForSelector('.settings-pane[data-page="models"]', { timeout: 5000 });
  const scrollAfter = await page.evaluate(() => {
    const pane = document.querySelector(".settings-pane");
    if (!pane) return null;
    pane.style.maxHeight = "";
    return pane.scrollTop;
  });
  verify(
    "P253-E2E-04c ArrowDown moves to Conversation and page switch resets scrollTop to 0",
    Boolean(scrolledBefore && scrolledBefore.scrollTop > 0 && scrollAfter === 0),
    { scrolledBefore, scrollAfter },
  );

  // P253-E2E-05: Button sizing (28px regular, 24px compact) + zh-Hans localization.
  await page.locator('[data-rail-target="ungrouped"]').click();
  await page.waitForSelector(".settings-modal .ml-pin:not(.static) .ml-tune", { timeout: 5000 });
  await page.waitForSelector(".settings-modal .ml-pin.static .ml-add", { timeout: 5000 });
  const modelsButtonMetrics = await page.evaluate(() => {
    const heightOf = (selector) => {
      const btn = document.querySelector(selector);
      return btn ? getComputedStyle(btn).height : null;
    };
    const boxOf = (selector) => {
      const btn = document.querySelector(selector);
      if (!btn) return null;
      const cs = getComputedStyle(btn);
      return { width: cs.width, height: cs.height };
    };
    return {
      modelsBtnHeight:
        heightOf(".settings-modal .ml-newgroup-rail") ?? heightOf(".settings-modal .chrome-btn"),
      tune: boxOf(".settings-modal .ml-pin:not(.static) .ml-tune"),
      remove: boxOf(".settings-modal .ml-pin:not(.static) .ml-remove"),
      add: boxOf(".settings-modal .ml-pin.static .ml-add"),
    };
  });
  const modelsBtnHeight = modelsButtonMetrics.modelsBtnHeight;
  const modelRowActionsUseSettingsSizes = ["tune", "remove", "add"].every((key) => {
    const box = modelsButtonMetrics[key];
    return Boolean(
      box &&
        ["24px", "28px"].includes(box.width) &&
        ["24px", "28px"].includes(box.height),
    );
  });
  await page.locator('[data-settings-page="appearance"]').click();
  await page.waitForSelector('.settings-pane[data-page="appearance"]', { timeout: 5000 });
  const regularHeights = await page.evaluate(() => {
    const choiceBtn = document.querySelector('.settings-pane[data-page="appearance"] .chrome-btn:not(.chrome-btn-compact):not(.hydra-remove):not(.settings-btn-compact)');
    return {
      choice: choiceBtn ? getComputedStyle(choiceBtn).height : null,
    };
  });
  await page.locator('[data-settings-page="hydra"]').click();
  await page.waitForSelector('.settings-pane[data-page="hydra"]', { timeout: 5000 });
  const hydraRemoveBox = await page.evaluate(() => {
    const btn = document.querySelector(".settings-modal .chrome-btn.hydra-remove");
    if (!btn) return null;
    const cs = getComputedStyle(btn);
    return { width: cs.width, height: cs.height, paddingLeft: cs.paddingLeft };
  });
  await page.locator('[data-settings-page="connections"]').click();
  await page.waitForSelector('.settings-pane[data-page="connections"]', { timeout: 5000 });
  const compactHeight = await page.evaluate(() => {
    const btn = document.querySelector(".settings-modal .chrome-btn-compact");
    return btn ? getComputedStyle(btn).height : null;
  });
  verify(
    "P253-E2E-05a Settings buttons use 28px regular and 24px compact/hydra-remove sizing",
    regularHeights.choice === "28px" &&
      modelsBtnHeight === "28px" &&
      compactHeight === "24px" &&
      modelRowActionsUseSettingsSizes &&
      Boolean(
        hydraRemoveBox &&
          hydraRemoveBox.width === "24px" &&
          hydraRemoveBox.height === "24px" &&
          hydraRemoveBox.paddingLeft === "0px",
      ),
    {
      regularHeights,
      modelsBtnHeight,
      compactHeight,
      hydraRemoveBox,
      modelRowActions: {
        tune: modelsButtonMetrics.tune,
        remove: modelsButtonMetrics.remove,
        add: modelsButtonMetrics.add,
      },
    },
  );

  // Verify zh-Hans translations in Settings and top-bar chrome.
  await page.evaluate(() => window.tivano.invoke("settings:set", { language: "zh-Hans" }));
  await page.waitForFunction(
    () =>
      document.querySelector('[data-settings-page="appearance"]')?.textContent?.includes("外观") &&
      document.querySelector('[data-settings-page="connections"]')?.textContent?.includes("连接") &&
      document.querySelector('[data-settings-page="about"]')?.textContent?.includes("版本"),
    null,
    { timeout: 8000 },
  );
  await page.keyboard.press(`${mod}+Comma`);
  const closedByChord = await page
    .waitForSelector(".settings-modal", { state: "detached", timeout: 5000 })
    .then(() => true)
    .catch(() => false);
  await page.keyboard.press(`${mod}+Comma`);
  const reopenedOnLastPage = await page
    .waitForSelector('.settings-pane[data-page="connections"]', { timeout: 5000 })
    .then(() => true)
    .catch(() => false);
  verify(
    "P253-E2E-04d Ctrl/Cmd+, toggles Settings and reopens the last page",
    closedByChord && reopenedOnLastPage,
    { closedByChord, reopenedOnLastPage },
  );

  await page.keyboard.press("Escape");
  const closedByEscape = await page
    .waitForSelector(".settings-modal", { state: "detached", timeout: 5000 })
    .then(() => true)
    .catch(() => false);
  verify("P253-E2E-04e Escape closes Settings from the page shell", closedByEscape, {
    closedByEscape,
  });
  await page.keyboard.press(`${mod}+Comma`);
  await page.waitForSelector('.settings-pane[data-page="connections"]', { timeout: 5000 });
  await page.locator(".settings-back-row").click();
  await page.waitForSelector(".settings-modal", { state: "detached", timeout: 5000 });
  await page.keyboard.press(`${mod}+d`);
  await page.waitForSelector(".thread-changes-pop .tc-empty-title", { timeout: 5000 });
  const zhEmpty = await page.locator(".thread-changes-pop .tc-empty-title").innerText();
  const zhMoreAria = await page.locator(".more-controls-btn").getAttribute("aria-label");
  verify(
    "P253-E2E-05b zh-Hans renders consolidated Settings tabs, top-bar label, and empty changes state",
    zhEmpty.includes("暂无改动") && zhMoreAria === "更多控件",
    { zhEmpty, zhMoreAria },
  );
  await page.locator(".tc-pop-close").click();
  await page.evaluate(() => window.tivano.invoke("settings:set", { language: "en" }));

  // Verify populated +/- changes tab click & top-bar popover geometry.
  // The first Windows pass below is explicitly renderer-layout-only with
  // stubbed IPC so the live React + Chromium layout is exercised even in a
  // plain dev session. Session 2 then runs the real temporary git repo +
  // Codex fixture checkpoint flow on every platform; on win32 it uses the
  // attested job-helper test hook instead of replacing ipcMain handlers.
  if (process.platform === "win32") {
    const activeTid = (await snap(page)).selectedThreadId;
    await s1.app.evaluate(({ ipcMain, BrowserWindow }, tid) => {
      ipcMain.removeHandler("checkpoints:changes");
      ipcMain.handle("checkpoints:changes", (_e, p) => {
        if (p?.threadId !== tid) return null;
        return {
          files: [
            { path: "tracked.txt", additions: 2, deletions: 1, binary: false },
            { path: "fixture-checkpoint.txt", additions: 5, deletions: 0, binary: false },
          ],
          additions: 7,
          deletions: 1,
        };
      });
      ipcMain.removeHandler("checkpoints:changes-diff");
      ipcMain.handle("checkpoints:changes-diff", (_e, p) => {
        if (p?.threadId !== tid || p?.path !== "tracked.txt") {
          return { kind: "unavailable", reason: "outside-scope" };
        }
        return { kind: "text", patch: "@@ -1,1 +1,2 @@\n-old\n+checkpoint line\n+extra" };
      });
      for (const win of BrowserWindow.getAllWindows()) {
        win.webContents.send("tivano:event", { type: "checkpoints-changed", threadId: tid });
      }
    }, activeTid);
    await page.waitForSelector(".chat-top-controls .thread-changes-tab", { timeout: 10000 });
    const tabBox = await page.locator(".chat-top-controls .thread-changes-tab").boundingBox();
    const composerTabCount = await page.locator(".composer .thread-changes-tab").count();
    await page.locator(".chat-top-controls .thread-changes-tab").click();
    await page.waitForSelector('.thread-changes-pop[data-anchor="topbar"]', { timeout: 5000 });
    const popBox = await page.locator('.thread-changes-pop[data-anchor="topbar"]').boundingBox();
    const compBox2 = await page.locator(".composer").boundingBox();
    const popText = await page.locator(".thread-changes-pop").innerText();
    await page.locator(".tc-file-row", { hasText: "tracked.txt" }).click();
    await page.waitForSelector(".thread-changes-pop .git-patch", { timeout: 5000 });
    const patchText = await page.locator(".thread-changes-pop .git-patch").innerText();
    verify(
      "P253-E2E-03w renderer-layout-only stubbed IPC: clicking top-bar +/- numbers opens popover directly below them with file count",
      composerTabCount === 0 &&
        popText.includes("2 files") &&
        popText.includes("tracked.txt") &&
        patchText.includes("+checkpoint line") &&
        Boolean(
          tabBox &&
            popBox &&
            compBox2 &&
            popBox.y >= tabBox.y + tabBox.height - 2 &&
            popBox.y <= tabBox.y + tabBox.height + 20 &&
            Math.abs(popBox.x + popBox.width - (tabBox.x + tabBox.width)) <= 40 &&
            popBox.y < compBox2.y,
        ),
      {
        composerTabCount,
        tabBox,
        popBox,
        compBox2,
        popText: popText.slice(0, 120),
        checkpointDataPath: "covered separately through real checkpoint IPC in P253-E2E-03c",
      },
    );
    await page.screenshot({ path: join(outDir, "p253-changes-popover.png") });
    await page.locator(".chat-top-controls .thread-changes-tab").click();
    await page.waitForSelector(".thread-changes-pop", { state: "detached", timeout: 5000 });
  }

  const c1 = await boundedClose(s1.app, s1.proc);
  recordCloseResult(s1.ledger, c1);

  // --- Session 2: populated +/- numbers from real git checkpoints ---
  if (!existsSync(join(dataRoot, "store.json"))) {
    throw new Error("Expected store.json in dataRoot before P253 populated-changes check");
  }
  const repoDir = mkdtempSync(join(tmpdir(), "tivano-e2e-p253-"));
  let s2 = null;
  let helperArtifacts = null;
  try {
    if (process.platform === "win32") {
      helperArtifacts = buildPackagedHelperTestLayout();
    }
    runGit(repoDir, ["init", "-b", "main"]);
    runGit(repoDir, ["config", "user.email", "e2e@example.com"]);
    runGit(repoDir, ["config", "user.name", "e2e"]);
    writeFileSync(join(repoDir, "tracked.txt"), "base line\n");
    runGit(repoDir, ["add", "-A"]);
    runGit(repoDir, ["commit", "-m", "base"]);
    runGit(repoDir, ["checkout", "-b", "compressed-chrome-fit-branch-with-a-very-long-name"]);

    const projId = randomUUID();
    const doc = JSON.parse(readFileSync(join(dataRoot, "store.json"), "utf8"));
    doc.projects.push({
      id: projId,
      name: "p253-ckpt-proj",
      createdAt: Date.now(),
      expanded: true,
      directory: realpathSync(repoDir),
    });
    writeFileSync(join(dataRoot, "store.json"), JSON.stringify(doc));
    const grantsPath = join(dataRoot, "workspace-grants.json");
    const gdoc = existsSync(grantsPath)
      ? JSON.parse(readFileSync(grantsPath, "utf8"))
      : { version: 1, grants: {}, userGrants: {} };
    gdoc.version = 1;
    gdoc.grants = gdoc.grants ?? {};
    gdoc.userGrants = gdoc.userGrants ?? {};
    gdoc.userGrants[projId] = realpathSync(repoDir);
    writeFileSync(grantsPath, JSON.stringify(gdoc));

    s2 = await launch(
      {
        TIVANO_PROVIDER: "codex",
        TIVANO_CODEX_FIXTURE: codexFixture,
        TIVANO_CODEX_NODE: process.execPath,
        TIVANO_WORKSPACE_ROOT: workspaceRoot,
        ...(helperArtifacts
          ? { TIVANO_TEST_PACKAGED_JOB_HELPER_ROOT: helperArtifacts.layoutRoot }
          : {}),
      },
      "p253-changes",
    );
    instances.push(s2);
    const page2 = await s2.app.firstWindow();
    await page2.waitForSelector(".sidebar-head", { timeout: 15000 });
    await page2.evaluate(() => window.tivano.invoke("settings:set", { language: "en" }));

    const created = await page2.evaluate(
      (pid) => window.tivano.invoke("threads:create", { projectId: pid }),
      projId,
    );
    await page2.evaluate(
      (tid) => window.tivano.invoke("threads:select", { id: tid }),
      created.id,
    );
    const turn = await page2.evaluate(
      (tid) => window.tivano.invoke("turns:send", { threadId: tid, text: "ckptfile please" }),
      created.id,
    );
    let lastTh = null;
    await waitSnapshot(
      page2,
      (s) => {
        const th = s.threads.find((t) => t.id === created.id);
        lastTh = th ?? null;
        if (!th) return false;
        if (th.turn?.status === "error" || th.turn?.status === "cancelled") {
          throw new Error(`s2 turn ended with ${th.turn.status}: ${JSON.stringify(th.turn)}`);
        }
        if (th.turn?.status === "done") return true;
        return th.turn == null && th.messages.some((m) => m.turnId === turn.id && m.status === "done");
      },
      20000,
    ).catch((e) => {
      throw new Error(`${e.message}; lastTh=${JSON.stringify(lastTh)}`);
    });
    await page2.waitForSelector(".chat-top-controls .thread-changes-tab", { timeout: 20000 });
    const tabBox = await page2.locator(".chat-top-controls .thread-changes-tab").boundingBox();
    const tabAddText = await page2.locator(".chat-top-controls .thread-changes-tab .tc-add").innerText();
    const tabDelText = await page2.locator(".chat-top-controls .thread-changes-tab .tc-del").innerText();
    const composerTabCount = await page2.locator(".composer .thread-changes-tab").count();
    await page2.locator(".chat-top-controls .thread-changes-tab").click();
    await page2.waitForSelector('.thread-changes-pop[data-anchor="topbar"]', { timeout: 5000 });
    const popBox = await page2.locator('.thread-changes-pop[data-anchor="topbar"]').boundingBox();
    const compBox2 = await page2.locator(".composer").boundingBox();
    const popText = await page2.locator(".thread-changes-pop").innerText();
    const popFileCountText = await page2.locator(".thread-changes-pop .tc-count").innerText();
    const popAddText = await page2.locator(".thread-changes-pop .tc-pop-meta .tc-add").innerText();
    const popDelText = await page2.locator(".thread-changes-pop .tc-pop-meta .tc-del").innerText();
    await page2.locator(".tc-file-row", { hasText: "tracked.txt" }).click();
    await page2.waitForSelector(".thread-changes-pop .git-patch", { timeout: 5000 });
    const patchText = await page2.locator(".thread-changes-pop .git-patch").innerText();
    verify(
      "P253-E2E-03c real checkpoint IPC populates top-bar +/- numbers, popover, and patch",
      composerTabCount === 0 &&
        tabAddText === "+1" &&
        tabDelText === "−0" &&
        popFileCountText === "2 files" &&
        popAddText === "+1" &&
        popDelText === "−0" &&
        popText.includes("tracked.txt") &&
        patchText.includes("+checkpoint line") &&
        Boolean(
          tabBox &&
            popBox &&
            compBox2 &&
            popBox.y >= tabBox.y + tabBox.height - 2 &&
            popBox.y <= tabBox.y + tabBox.height + 20 &&
            Math.abs(popBox.x + popBox.width - (tabBox.x + tabBox.width)) <= 40 &&
            popBox.y < compBox2.y,
        ),
      {
        composerTabCount,
        tabAddText,
        tabDelText,
        popFileCountText,
        popAddText,
        popDelText,
        tabBox,
        popBox,
        compBox2,
        popText: popText.slice(0, 120),
        patchText: patchText.slice(0, 160),
      },
    );
    await page2.screenshot({ path: join(outDir, "p253-changes-popover.png") });
    await page2.locator(".chat-top-controls .thread-changes-tab").click();
    await page2.waitForSelector(".thread-changes-pop", { state: "detached", timeout: 5000 });

    const setMainWindowWidth = async (width) => {
      await s2.app.evaluate(({ BrowserWindow }, wantWidth) => {
        const win = BrowserWindow.getAllWindows()[0];
        if (!win) throw new Error("no main window");
        const bounds = win.getBounds();
        win.setBounds({ x: bounds.x, y: bounds.y, width: wantWidth, height: bounds.height });
      }, width);
    };
    const settleChromeMeasurement = async () =>
      page2.evaluate(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
    const resizeMainWindow = async (width) => {
      await setMainWindowWidth(width);
      await page2.waitForFunction(
        (wantWidth) =>
          Math.abs(window.innerWidth - wantWidth) <= 2 &&
          document.querySelector(".chat")?.classList.contains("chrome-narrow") === true,
        width,
        { timeout: 5000 },
      );
      await settleChromeMeasurement();
    };
    const chromeCompressionState = async () =>
      page2.evaluate(() => {
        const chat = document.querySelector(".chat");
        if (!chat) return null;
        const chromeFitLevel =
          [4, 3, 2, 1].find((level) => chat.classList.contains(`chrome-fit-${level}`)) ?? 0;
        return {
          windowWidth: window.innerWidth,
          chatWidth: chat.clientWidth,
          narrow: chat.classList.contains("chrome-narrow"),
          chromeFitLevel,
          className: chat.className,
        };
      });
    const changesPopoverGeometry = async () =>
      page2.evaluate(() => {
        const probe = document.createElement("div");
        probe.style.cssText = "position:fixed;left:0;top:0;visibility:hidden;pointer-events:none;width:env(titlebar-area-width,100vw);height:env(titlebar-area-height,0px)";
        document.body.appendChild(probe);
        const widthRect = probe.getBoundingClientRect();
        const xProbe = document.createElement("div");
        xProbe.style.cssText = "position:fixed;left:0;top:0;visibility:hidden;pointer-events:none;width:env(titlebar-area-x,0px);height:1px";
        document.body.appendChild(xProbe);
        const xRect = xProbe.getBoundingClientRect();
        probe.remove();
        xProbe.remove();
        const captionX = xRect.width + widthRect.width;
        const caption = {
          x: captionX,
          width: Math.max(0, window.innerWidth - captionX),
          height: widthRect.height || 44,
        };
        const pop = document.querySelector('.thread-changes-pop[data-anchor="topbar"]');
        const chat = document.querySelector(".chat");
        const tab = document.querySelector(".chat-top-controls .thread-changes-tab");
        if (!pop || !chat) return null;
        const popRect = pop.getBoundingClientRect();
        const tabRect = tab?.getBoundingClientRect() ?? null;
        const popStyle = getComputedStyle(pop);
        const narrow = chat.classList.contains("chrome-narrow");
        const chromeFitLevel =
          [4, 3, 2, 1].find((level) => chat.classList.contains(`chrome-fit-${level}`)) ?? 0;
        const compressed = narrow || chromeFitLevel >= 2;
        const overlapsCaption =
          caption.width > 0 &&
          popRect.bottom > 0 &&
          popRect.top < caption.height &&
          popRect.right > caption.x + 0.5 &&
          popRect.left < caption.x + caption.width - 0.5;
        return {
          caption,
          compressed,
          narrow,
          chromeFitLevel,
          chatWidth: chat.clientWidth,
          overlap: overlapsCaption,
          popover: { x: popRect.x, y: popRect.y, width: popRect.width, height: popRect.height },
          popoverVisible:
            popStyle.display !== "none" &&
            popStyle.visibility !== "hidden" &&
            popRect.width > 200 &&
            popRect.height > 40 &&
            popRect.left >= -1 &&
            popRect.right <= window.innerWidth + 1,
          tabBox: tabRect ? { width: tabRect.width, height: tabRect.height } : null,
          tabHidden: !tabRect || tabRect.width <= 0 || tabRect.height <= 0,
          topClear: popRect.top >= caption.height,
        };
      });
    const verifyNarrowChangesPopover = async (width, trigger) => {
      const geometry = await changesPopoverGeometry();
      verify(
        `P253-E2E-03d ${trigger} keeps the changes popover visible and caption-clear at ${width}px`,
        Boolean(
          geometry &&
            geometry.compressed &&
            geometry.tabHidden &&
            geometry.popoverVisible &&
            geometry.topClear &&
            !geometry.overlap,
        ),
        geometry,
      );
    };
    const verifyFitOnlyChangesPopover = async (width, trigger) => {
      const geometry = await changesPopoverGeometry();
      verify(
        `P253-E2E-03e ${trigger} keeps the changes popover visible and caption-clear with chrome-fit only at ${width}px`,
        Boolean(
          geometry &&
            geometry.compressed &&
            !geometry.narrow &&
            geometry.chromeFitLevel >= 2 &&
            geometry.chatWidth > 760 &&
            geometry.tabHidden &&
            geometry.popoverVisible &&
            geometry.topClear &&
            !geometry.overlap,
        ),
        geometry,
      );
    };

    for (const width of [860, 1000]) {
      await resizeMainWindow(width);
      await page2.keyboard.press(`${mod}+d`);
      await page2.waitForSelector('.thread-changes-pop[data-anchor="topbar"]', { timeout: 5000 });
      await verifyNarrowChangesPopover(width, "Ctrl+D");
      await page2.keyboard.press("Escape");
      await page2.waitForSelector(".thread-changes-pop", { state: "detached", timeout: 5000 });
    }

    await page2.keyboard.press(`${mod}+k`);
    await page2.waitForSelector(".palette-input input", { timeout: 5000 });
    await page2.locator(".palette-input input").fill("Toggle changes");
    await page2.locator(".palette-item", { hasText: "Toggle changes" }).first().click();
    await page2.waitForSelector('.thread-changes-pop[data-anchor="topbar"]', { timeout: 5000 });
    await verifyNarrowChangesPopover(1000, "Command Palette Toggle changes");
    await page2.locator(".tc-pop-close").click();
    await page2.waitForSelector(".thread-changes-pop", { state: "detached", timeout: 5000 });

    await page2.evaluate(
      (tid) => window.tivano.invoke("turns:send", { threadId: tid, text: "approval" }),
      created.id,
    );
    await page2.waitForFunction(
      () =>
        [...document.querySelectorAll(".chat-head > .badge")].some((el) =>
          el.textContent?.includes("Waiting for approval"),
        ),
      null,
      { timeout: 5000 },
    );
    await page2.evaluate(() =>
      window.tivano.invoke("settings:set", { fontSizes: { ui: 18 } }),
    );
    await page2.waitForFunction(
      () => getComputedStyle(document.documentElement).getPropertyValue("--fs-ui-off").trim() === "5px",
      null,
      { timeout: 5000 },
    );
    await page2.keyboard.press(`${mod}+b`);
    await page2.waitForSelector(".sidebar", { state: "detached", timeout: 8000 });
    await page2.waitForSelector(".sidebar-reopen", { timeout: 8000 });
    await setMainWindowWidth(860);
    await page2
      .waitForFunction(
        (wantWidth) => {
          const chat = document.querySelector(".chat");
          if (!chat) return false;
          return (
            Math.abs(window.innerWidth - wantWidth) <= 2 &&
            chat.clientWidth > 760 &&
            !chat.classList.contains("chrome-narrow") &&
            [2, 3, 4].some((level) => chat.classList.contains(`chrome-fit-${level}`))
          );
        },
        860,
        { timeout: 5000 },
      )
      .catch(() => {});
    await settleChromeMeasurement();
    const fitOnlyState = await chromeCompressionState();
    verify(
      "P253-E2E-03e collapsed sidebar arranges chrome-fit compression without chrome-narrow",
      Boolean(
        fitOnlyState &&
          Math.abs(fitOnlyState.windowWidth - 860) <= 2 &&
          fitOnlyState.chatWidth > 760 &&
          !fitOnlyState.narrow &&
          fitOnlyState.chromeFitLevel >= 2,
      ),
      fitOnlyState,
    );
    await page2.keyboard.press(`${mod}+d`);
    await page2.waitForSelector('.thread-changes-pop[data-anchor="topbar"]', { timeout: 5000 });
    await verifyFitOnlyChangesPopover(860, "Ctrl+D");
    await page2.keyboard.press("Escape");
    await page2.waitForSelector(".thread-changes-pop", { state: "detached", timeout: 5000 });
  } finally {
    if (s2 && s2.proc && s2.proc.exitCode === null && s2.proc.signalCode === null) {
      const c2 = await boundedClose(s2.app, s2.proc);
      recordCloseResult(s2.ledger, c2);
    }
    for (const dir of [
      repoDir,
      ...(helperArtifacts ? [helperArtifacts.buildDir, helperArtifacts.layoutRoot] : []),
    ]) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        /* best-effort temp cleanup on Windows */
      }
    }
  }
}

export async function runP253ChromeStandalone() {
  const require = createRequire(join(ROOT, "package.json"));
  const electronBin = require("electron");
  const outDir = resolveEvidenceDir({ explicit: process.env.E2E_EVIDENCE_DIR, sourceDir: ROOT });
  const dataRoot = mkdtempSync(join(tmpdir(), "tivano-p253-data-"));
  const workspaceRoot = mkdtempSync(join(tmpdir(), "tivano-p253-ws-"));
  const codexFixture = join(ROOT, "tests", "fixtures", "codex-app-server.mjs");
  const env = { ...process.env, TIVANO_MOCK_TICK_MS: "3" };
  delete env.ELECTRON_RUN_AS_NODE;

  writeFileSync(
    join(dataRoot, "store.json"),
    JSON.stringify({
      schemaVersion: 1,
      projects: [],
      threads: [],
      settings: {
        theme: "breeze",
        appearanceMode: "system",
        language: "en",
        alwaysAllow: [],
        controlLeftAlpha: true,
      },
      ui: { selectedThreadId: null },
    }),
  );

  const instances = [];
  const pageErrors = [];
  const results = [];
  const check = (name, ok, detail = "") => {
    results.push({ name, ok, detail });
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
  };
  const snap = (page) => page.evaluate(() => window.tivano.invoke("state:get", {}));
  const launch = async (envOverrides = {}, label = "p253") => {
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
    const ledger = {
      label,
      pid: proc?.pid ?? null,
      exited: false,
      outcome: "pending",
      cleanClose: false,
    };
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
    await runP253ChromeChecks({
      launch,
      instances,
      snap,
      dataRoot,
      workspaceRoot,
      codexFixture,
      outDir,
      check,
      boundedClose,
    });
  } catch (error) {
    runError = error;
    console.error("P253 chrome E2E failure:", error);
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
      ledger.exitCode = proc.exitCode;
      ledger.signalCode = proc.signalCode;
      if (ledger.outcome === "pending") ledger.outcome = "exited";
      continue;
    }
    if (!ledger.exited) {
      const result = await boundedClose(app, proc, { closeMs: 8000, exitMs: 5000, killWaitMs: 3000 });
      recordCloseResult(
        ledger,
        result,
        `cleanup:${result.outcome}${result.killed ? "+killed" : ""}`,
      );
    }
    if (!ledger.exited) allExited = false;
  }

  const failed = results.filter((result) => !result.ok);
  const allClosedCleanly = instances.every(({ ledger }) => ledger.cleanClose === true);
  const success =
    failed.length === 0 && !runError && allExited && allClosedCleanly && pageErrors.length === 0;
  writeFileSync(
    join(outDir, "p253-e2e-results.json"),
    JSON.stringify(
      {
        results,
        allExited,
        allClosedCleanly,
        pageErrors,
        instances: instances.map(({ ledger }) => ({
          label: ledger.label,
          pid: ledger.pid,
          exited: ledger.exited,
          outcome: ledger.outcome,
          exitCode: ledger.exitCode ?? null,
          signalCode: ledger.signalCode ?? null,
          killed: ledger.killed === true,
          cleanClose: ledger.cleanClose === true,
        })),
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
  console.log(`\n${results.length - failed.length}/${results.length} p253 chrome checks passed`);
  return success ? 0 : 1;
}

const isMain =
  Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  process.exit(await runP253ChromeStandalone());
}
