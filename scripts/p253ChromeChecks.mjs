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
import { clickWorkspaceAction, openWorkspaceActions } from "./chatChromeHelpers.mjs";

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
  runGit(openinProjectDir, ["init", "-q", "-b", "main"]);
  runGit(openinProjectDir, ["config", "user.email", "e2e@example.com"]);
  runGit(openinProjectDir, ["config", "user.name", "e2e"]);
  writeFileSync(join(openinProjectDir, "README.md"), "synthetic\n");
  runGit(openinProjectDir, ["add", "-A"]);
  runGit(openinProjectDir, ["commit", "-q", "-m", "base"]);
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
  const helperArtifacts = process.platform === "win32" ? buildPackagedHelperTestLayout() : null;
  const helperEnv = helperArtifacts
    ? { TIVANO_TEST_PACKAGED_JOB_HELPER_ROOT: helperArtifacts.layoutRoot }
    : {};
  const s1 = await launch(helperEnv, "p253-chrome");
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

  // P253-E2E-02: frozen lean top bar. Workspace actions live in the Toolbox.
  try {
    await page.waitForSelector(".chat-branch-tag", { timeout: 10000 });
  } catch (error) {
    const debug = await page.evaluate(async (threadId) => ({
      branches: await window.tivano.invoke("git:branches", { threadId }).catch((e) => String(e)),
      snapshot: await window.tivano.invoke("state:get"),
      header: document.querySelector(".chat-head")?.innerHTML ?? "",
    }), chromeThread.id);
    throw new Error(`chat branch tag did not appear: ${JSON.stringify(debug)}`);
  }
  const topBarCounts = await page.evaluate(() => ({
    controls: document.querySelectorAll(".chat-top-controls").length,
    hydra: document.querySelectorAll(".chat-top-controls .hydra-mark").length,
    toolbox: document.querySelectorAll(".chat-top-controls .toolbox-btn").length,
    settings: document.querySelectorAll(".chat-top-controls .chat-settings-btn").length,
    title: document.querySelectorAll(".chat-head-left .chat-title-btn").length,
    branchTag: document.querySelectorAll(".chat-head-left .chat-branch-tag").length,
    capsule: document.querySelectorAll(".chat-top-controls .chrome-capsule").length,
    capsuleBtns: document.querySelectorAll(".chat-top-controls .term-toggle").length,
    moreBtn: document.querySelectorAll(".chat-top-controls .more-controls-btn").length,
    composerAnchor: document.querySelectorAll(".composer-changes-anchor").length,
    standaloneForward: document.querySelectorAll('.chat-top-controls > button[title="Forward to new thread"]').length,
    standaloneOpenIn: [...document.querySelectorAll(".chat-top-controls > .openin")].filter(
      (el) => !el.classList.contains("more-controls") && !el.classList.contains("branch-menu"),
    ).length,
  }));
  verify(
    "P253-E2E-02a top bar keeps title/branch left and toolbox/settings right without legacy controls",
    topBarCounts.controls === 1 &&
      topBarCounts.hydra === 0 &&
      topBarCounts.toolbox === 1 &&
      topBarCounts.settings === 1 &&
      topBarCounts.title === 1 &&
      topBarCounts.branchTag === 1 &&
      topBarCounts.capsule === 0 &&
      topBarCounts.capsuleBtns === 0 &&
      topBarCounts.moreBtn === 0 &&
      topBarCounts.composerAnchor === 0 &&
      topBarCounts.standaloneForward === 0 &&
      topBarCounts.standaloneOpenIn === 0,
    topBarCounts,
  );

  const initialTitle = await page.locator(".chat-head .chat-title-btn").innerText();
  await page.locator(".chat-head .chat-title-btn").click();
  await page.waitForSelector(".chat-title-menu", { timeout: 5000 });
  const titleMenuText = await page.locator(".chat-title-menu").innerText();
  await page.locator('.chat-title-menu [role="menuitem"]', { hasText: "Copy title" }).click();
  let copiedTitle = "";
  for (let i = 0; i < 60; i += 1) {
    copiedTitle = await s1.app.evaluate(({ clipboard }) => clipboard.readText());
    if (copiedTitle === initialTitle) break;
    await page.waitForTimeout(80);
  }
  verify(
    "P253-E2E-02a1 title menu exposes Copy/Rename and Copy title reaches the clipboard",
    titleMenuText.includes("Copy title") &&
      titleMenuText.includes("Rename…") &&
      copiedTitle === initialTitle,
    { initialTitle, copiedTitle, titleMenuText },
  );

  const renamedTitle = "P253 synthetic renamed thread";
  await page.locator(".chat-head .chat-title-btn").click();
  await page.waitForSelector(".chat-title-menu", { timeout: 5000 });
  await page.locator('.chat-title-menu [role="menuitem"]', { hasText: "Rename…" }).click();
  await page.waitForSelector(".chat-rename-dialog input", { timeout: 5000 });
  await page.locator(".chat-rename-dialog input").fill(renamedTitle);
  await page.locator('.chat-rename-dialog button[type="submit"]').click();
  await waitSnapshot(
    page,
    (s) => s.threads.find((th) => th.id === chromeThread.id)?.title === renamedTitle,
  );
  const headerTitleAfterRename = await page.locator(".chat-head .chat-title-btn").innerText();
  verify(
    "P253-E2E-02a2 rename dialog renames the thread through the real IPC flow",
    headerTitleAfterRename === renamedTitle,
    { renamedTitle, headerTitleAfterRename },
  );

  await page.locator(".chat-head .chat-branch-tag").click();
  await page.waitForSelector(".toolbox-pop .thread-changes-embedded", { timeout: 8000 });
  const branchTagOpenedChanges = await page.evaluate(() => ({
    toolboxVisible: Boolean(document.querySelector(".toolbox-pop")),
    changesSelected:
      document.querySelector('.toolbox-tab[data-tab="changes"]')?.getAttribute("aria-selected") === "true",
    embeddedChanges: Boolean(document.querySelector(".toolbox-pop .thread-changes-embedded")),
  }));
  verify(
    "P253-E2E-02a3 branch tag opens the Toolbox Changes · Git surface",
    branchTagOpenedChanges.toolboxVisible === true &&
      branchTagOpenedChanges.changesSelected === true &&
      branchTagOpenedChanges.embeddedChanges === true,
    branchTagOpenedChanges,
  );
  await page.keyboard.press("Escape");
  await page.waitForSelector(".toolbox-pop", { state: "detached", timeout: 5000 });

  await openWorkspaceActions(page);
  const menuText = await page.locator(".toolbox-actions-menu").innerText();
  const openInCount = await page.locator(".toolbox-actions-menu [data-openin-item]").count();
  verify(
    "P253-E2E-02b workspace menu holds Forward, Thread worktree, Scripts, and Open in items",
    menuText.includes("Forward to new thread") &&
      menuText.includes("Thread worktree") &&
      menuText.includes("Scripts") &&
      openInCount >= 2,
    { menuText, openInCount },
  );
  // Exercise every workspace-action family. The dialog-opening items are
  // closed without mutating the thread; Copy path uses the real clipboard IPC
  // against the synthetic project directory, and Forward creates a real
  // continuation thread in the same project.
  await clickWorkspaceAction(page, "Thread worktree");
  await page.waitForSelector(".wt-dialog", { timeout: 5000 });
  await page.locator('.wt-dialog .modal-actions button', { hasText: "Close" }).click();
  await page.waitForSelector(".wt-dialog", { state: "detached", timeout: 5000 });

  await clickWorkspaceAction(page, "Copy path");
  await page.waitForSelector(".toolbox-actions-menu", { state: "detached", timeout: 5000 });
  const copiedPath = await s1.app.evaluate(({ clipboard }) => clipboard.readText());

  await clickWorkspaceAction(page, "Scripts");
  await page.waitForSelector(".scripts-dialog", { timeout: 5000 });
  await page.locator('.scripts-dialog .modal-actions button', { hasText: "Close" }).click();
  await page.waitForSelector(".scripts-dialog", { state: "detached", timeout: 5000 });

  await clickWorkspaceAction(page, "Forward to new thread");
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
    "P253-E2E-02c workspace menu exercises Thread worktree, Open in, Scripts, and Forward",
    copiedPath === openinProjectDir &&
      (await page.locator(".toolbox-actions-menu").count()) === 0 &&
      forwardedSelected?.projectId === openinProjectId,
    { copiedPath, openinProjectDir, forwardedSelected },
  );

  // P253-E2E-03 (empty state): Ctrl+D and Command Palette "Toggle changes"
  // open the Toolbox's Changes · Git tab. The floating panel overlays the
  // chat below the header and never displaces the composer.
  await page.keyboard.press(mod + "+d");
  await page.waitForSelector('.toolbox-pop .thread-changes-embedded .tc-empty-title', { timeout: 5000 });
  const emptyTitle = await page.locator(".toolbox-pop .thread-changes-embedded .tc-empty-title").innerText();
  const headBox1 = await page.locator(".chat-head").boundingBox();
  const popBox1 = await page.locator(".toolbox-pop").boundingBox();
  const compBox1 = await page.locator(".composer").boundingBox();
  verify(
    "P253-E2E-03a Cmd/Ctrl+D opens the Toolbox changes tab as a floating panel",
    emptyTitle.includes("No changes yet") &&
      Boolean(
        headBox1 &&
          popBox1 &&
          compBox1 &&
          popBox1.y >= headBox1.y &&
          popBox1.y <= headBox1.y + headBox1.height + 24 &&
          popBox1.y < compBox1.y + compBox1.height,
      ),
    { emptyTitle, headBox1, popBox1, compBox1 },
  );
  await page.keyboard.press("Escape");
  await page.waitForSelector(".toolbox-pop", { state: "detached", timeout: 5000 });

  await page.keyboard.press(mod + "+k");
  await page.waitForSelector(".palette-input input", { timeout: 5000 });
  await page.locator(".palette-input input").fill("Toggle changes");
  await page.locator(".palette-item", { hasText: "Toggle changes" }).first().click();
  await page.waitForSelector('.toolbox-pop .thread-changes-embedded .tc-empty-title', { timeout: 5000 });
  verify(
    "P253-E2E-03b Command Palette Toggle changes opens the Toolbox changes tab",
    (await page.locator('.toolbox-pop .thread-changes-embedded .tc-empty-title').count()) === 1 &&
      (await page.locator('.toolbox-tab[data-tab="changes"][aria-selected="true"]').count()) === 1,
  );
  await page.locator('.toolbox-pop button[aria-label="Close toolbox"]').click();
  await page.waitForSelector(".toolbox-pop", { state: "detached", timeout: 5000 });

  // P253-E2E-04: Consolidated Settings (9 pages, no page-level search, keyboard nav, scroll reset).
  // The frozen chrome only shows the Hydra mark once a chat has panel heads, so
  // this no-head session enters Settings through the always-present gear.
  await page.locator(".chat-settings-btn").click();
  await page.waitForSelector(".settings-modal", { timeout: 5000 });
  await page.locator('[data-settings-page="hydra"]').click();
  await page.waitForSelector('.settings-pane[data-page="hydra"]', { timeout: 5000 });
  verify(
    "P253-E2E-04a Settings gear opens Settings and the Hydra page is selectable",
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
    "hushwood",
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
    "P253-E2E-04b Settings has 9 pages in order and no page-search field beyond allow-listed list filters",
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
  await page.keyboard.press(mod + "+d");
  await page.waitForSelector(".toolbox-pop .thread-changes-embedded .tc-empty-title", { timeout: 5000 });
  const zhEmpty = await page.locator(".toolbox-pop .thread-changes-embedded .tc-empty-title").innerText();
  const zhToolboxAria = await page.locator(".toolbox-btn").getAttribute("aria-label");
  verify(
    "P253-E2E-05b zh-Hans renders consolidated Settings tabs, toolbox label, and empty changes state",
    zhEmpty.includes("暂无改动") && zhToolboxAria === "百宝箱",
    { zhEmpty, zhToolboxAria },
  );
  await page.locator('.toolbox-pop button[aria-label="关闭百宝箱"]').click();
  await page.evaluate(() => window.tivano.invoke("settings:set", { language: "en" }));

  // Verify populated +/- changes inside the Toolbox. The first Windows pass
  // is explicitly renderer-layout-only with stubbed IPC so the live React +
  // Chromium layout is exercised even in a plain dev session. Session 2 then
  // runs the real temporary git repo + Codex fixture checkpoint flow.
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
    await page.keyboard.press(mod + "+d");
    await page.waitForSelector('.toolbox-pop .thread-changes-embedded [data-testid="thread-change-file-row"]', { timeout: 10000 });
    const toolboxButtonBox = await page.locator(".toolbox-btn").boundingBox();
    const composerTabCount = await page.locator(".composer .thread-changes-tab").count();
    const headerTabCount = await page.locator(".chat-top-controls .thread-changes-tab").count();
    const popBox = await page.locator('.toolbox-pop').boundingBox();
    const compBox2 = await page.locator(".composer").boundingBox();
    const popText = await page.locator(".toolbox-pop .thread-changes-embedded").innerText();
    const trackedRow = page.locator('.toolbox-pop [data-testid="thread-change-file-row"]', { hasText: "tracked.txt" });
    if ((await trackedRow.getAttribute("aria-expanded")) !== "true") await trackedRow.click();
    const trackedPatch = page
      .locator(".toolbox-pop .thread-changes-embedded .tc-file-card", { hasText: "tracked.txt" })
      .locator(".git-patch");
    await trackedPatch.waitFor({ timeout: 5000 });
    const patchText = await trackedPatch.textContent();
    verify(
      "P253-E2E-03w renderer-layout-only stubbed IPC: Toolbox changes list and diff open below the Toolbox button",
      composerTabCount === 0 &&
        headerTabCount === 0 &&
        popText.includes("tracked.txt") &&
        popText.includes("fixture-checkpoint.txt") &&
        patchText.includes("+checkpoint line") &&
        Boolean(
          toolboxButtonBox &&
            popBox &&
            compBox2 &&
            popBox.y >= toolboxButtonBox.y + toolboxButtonBox.height - 2 &&
            popBox.y <= toolboxButtonBox.y + toolboxButtonBox.height + 20 &&
            popBox.y < compBox2.y + compBox2.height,
        ),
      {
        composerTabCount,
        headerTabCount,
        toolboxButtonBox,
        popBox,
        compBox2,
        popText: popText.slice(0, 120),
        checkpointDataPath: "covered separately through real checkpoint IPC in P253-E2E-03c",
      },
    );
    await page.screenshot({ path: join(outDir, "p253-changes-toolbox.png") });
    await page.keyboard.press(mod + "+d");
    await page.waitForSelector(".toolbox-pop", { state: "detached", timeout: 5000 });
  }

  const c1 = await boundedClose(s1.app, s1.proc);
  recordCloseResult(s1.ledger, c1);

  // --- Session 2: populated +/- numbers from real git checkpoints ---
  if (!existsSync(join(dataRoot, "store.json"))) {
    throw new Error("Expected store.json in dataRoot before P253 populated-changes check");
  }
  const repoDir = mkdtempSync(join(tmpdir(), "tivano-e2e-p253-"));
  let s2 = null;
  try {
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
    await page2.keyboard.press(mod + "+d");
    await page2.waitForSelector('.toolbox-pop .thread-changes-embedded [data-testid="thread-change-file-row"]', { timeout: 20000 });
    const toolboxButtonBox = await page2.locator(".toolbox-btn").boundingBox();
    const composerTabCount = await page2.locator(".composer .thread-changes-tab").count();
    const headerTabCount = await page2.locator(".chat-top-controls .thread-changes-tab").count();
    const popBox = await page2.locator('.toolbox-pop').boundingBox();
    const compBox2 = await page2.locator(".composer").boundingBox();
    const popText = await page2.locator(".toolbox-pop .thread-changes-embedded").innerText();
    const fileRowCount = await page2.locator('.toolbox-pop .thread-changes-embedded [data-testid="thread-change-file-row"]').count();
    const trackedRow2 = page2.locator('.toolbox-pop [data-testid="thread-change-file-row"]', { hasText: "tracked.txt" });
    if ((await trackedRow2.getAttribute("aria-expanded")) !== "true") await trackedRow2.click();
    const trackedPatch2 = page2
      .locator(".toolbox-pop .thread-changes-embedded .tc-file-card", { hasText: "tracked.txt" })
      .locator(".git-patch");
    await trackedPatch2.waitFor({ timeout: 5000 });
    const patchText = await trackedPatch2.textContent();
    verify(
      "P253-E2E-03c real checkpoint IPC populates Toolbox changes rows and patch",
      composerTabCount === 0 &&
        headerTabCount === 0 &&
        fileRowCount === 2 &&
        popText.includes("tracked.txt") &&
        popText.includes("+1") &&
        popText.includes("−0") &&
        patchText.includes("+checkpoint line") &&
        Boolean(
          toolboxButtonBox &&
            popBox &&
            compBox2 &&
            popBox.y >= toolboxButtonBox.y + toolboxButtonBox.height - 2 &&
            popBox.y <= toolboxButtonBox.y + toolboxButtonBox.height + 20 &&
            popBox.y < compBox2.y + compBox2.height,
        ),
      {
        composerTabCount,
        headerTabCount,
        fileRowCount,
        toolboxButtonBox,
        popBox,
        compBox2,
        popText: popText.slice(0, 120),
        patchText: patchText.slice(0, 160),
      },
    );
    await page2.screenshot({ path: join(outDir, "p253-changes-toolbox.png") });
    await page2.keyboard.press(mod + "+d");
    await page2.waitForSelector(".toolbox-pop", { state: "detached", timeout: 5000 });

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
        const header = document.querySelector(".chat-head");
        if (!chat || !header) return null;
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
        const chromeFitLevel =
          [4, 3, 2, 1].find((level) => chat.classList.contains(`chrome-fit-${level}`)) ?? 0;
        const popoverSelector = "[role='menu'], [role='dialog'], .openin-menu, .toolbox-pop, .hydra-mark-pop";
        const controls = [...header.querySelectorAll("button, .badge")].filter(
          (el) => !el.closest(popoverSelector),
        );
        const overlapping = controls.filter((el) => {
          const rect = el.getBoundingClientRect();
          return (
            rect.width > 0 &&
            rect.height > 0 &&
            rect.bottom > 0 &&
            rect.top < caption.height &&
            rect.right > caption.x + 0.5 &&
            rect.left < caption.x + caption.width - 0.5
          );
        }).map((el) => el.className);
        const visible = (selector) => {
          const el = header.querySelector(selector);
          const rect = el?.getBoundingClientRect();
          return Boolean(rect && rect.width >= 12 && rect.height >= 12);
        };
        return {
          windowWidth: window.innerWidth,
          chatWidth: chat.clientWidth,
          narrow: chat.classList.contains("chrome-narrow"),
          chromeFitLevel,
          className: chat.className,
          caption,
          overlapping,
          titleVisible: visible(".chat-title-btn"),
          branchVisible: visible(".chat-branch-tag"),
          toolboxVisible: visible(".toolbox-btn"),
          settingsVisible: visible(".chat-settings-btn"),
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
        const pop = document.querySelector('.toolbox-pop');
        const chat = document.querySelector(".chat");
        const anchor = document.querySelector(".toolbox-btn");
        if (!pop || !chat) return null;
        const popRect = pop.getBoundingClientRect();
        const anchorRect = anchor?.getBoundingClientRect() ?? null;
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
          legacyTabCount: document.querySelectorAll(".chat-top-controls .thread-changes-tab").length,
          popover: { x: popRect.x, y: popRect.y, width: popRect.width, height: popRect.height },
          popoverVisible:
            popStyle.display !== "none" &&
            popStyle.visibility !== "hidden" &&
            popRect.width > 200 &&
            popRect.height > 40 &&
            popRect.left >= -1 &&
            popRect.right <= window.innerWidth + 1,
          anchorBox: anchorRect ? { width: anchorRect.width, height: anchorRect.height } : null,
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
            geometry.legacyTabCount === 0 &&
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
        `P253-E2E-03e ${trigger} keeps the changes popover visible and caption-clear with the collapsed sidebar at ${width}px`,
        Boolean(
          geometry &&
            !geometry.narrow &&
            geometry.chatWidth > 760 &&
            geometry.legacyTabCount === 0 &&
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
      await page2.waitForSelector('.toolbox-pop', { timeout: 5000 });
      await verifyNarrowChangesPopover(width, "Ctrl+D");
      await page2.keyboard.press("Escape");
      await page2.waitForSelector(".toolbox-pop", { state: "detached", timeout: 5000 });
    }

    await page2.keyboard.press(`${mod}+k`);
    await page2.waitForSelector(".palette-input input", { timeout: 5000 });
    await page2.locator(".palette-input input").fill("Toggle changes");
    await page2.locator(".palette-item", { hasText: "Toggle changes" }).first().click();
    await page2.waitForSelector('.toolbox-pop', { timeout: 5000 });
    await verifyNarrowChangesPopover(1000, "Command Palette Toggle changes");
    await page2.locator('.toolbox-pop button[aria-label="Close toolbox"]').click();
    await page2.waitForSelector(".toolbox-pop", { state: "detached", timeout: 5000 });

    await page2.evaluate(
      (tid) => window.tivano.invoke("turns:send", { threadId: tid, text: "approval" }),
      created.id,
    );
    await page2.waitForSelector(".approval", { timeout: 5000 });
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
            !chat.classList.contains("chrome-narrow")
          );
        },
        860,
        { timeout: 5000 },
      )
      .catch(() => {});
    await settleChromeMeasurement();
    const fitOnlyState = await chromeCompressionState();
    verify(
      "P253-E2E-03e collapsed sidebar keeps title, branch tag, and right controls caption-clear without chrome-narrow",
      Boolean(
        fitOnlyState &&
          Math.abs(fitOnlyState.windowWidth - 860) <= 2 &&
          fitOnlyState.chatWidth > 760 &&
          !fitOnlyState.narrow &&
          fitOnlyState.overlapping.length === 0 &&
          fitOnlyState.titleVisible &&
          fitOnlyState.branchVisible &&
          fitOnlyState.toolboxVisible &&
          fitOnlyState.settingsVisible,
      ),
      fitOnlyState,
    );
    await page2.keyboard.press(`${mod}+d`);
    await page2.waitForSelector('.toolbox-pop', { timeout: 5000 });
    await verifyFitOnlyChangesPopover(860, "Ctrl+D");
    await page2.keyboard.press("Escape");
    await page2.waitForSelector(".toolbox-pop", { state: "detached", timeout: 5000 });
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
