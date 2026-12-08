// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-11-28.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-71 e2e checks: the migrated thread overflow, header More controls,
// model/effort/combo, branch, git-action, Hydra, context, downloads, and
// pair-preset popovers capture a stable anchored layout on first open after
// idle, settle without jumping during async font/data loads or background
// snapshot ticks, follow real anchor movement, and stay clamped inside
// constrained windows.

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { buildPackagedHelperTestLayout } from "./packagedHelperTestLayout.mjs";

function git(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    },
    encoding: "utf8",
  });
}

export async function runP271PopoverStabilityChecks({
  launch: launchApp,
  instances,
  codexFixture,
  workspaceRoot,
  dataRoot,
  check,
  boundedClose,
}) {
  const verify = (name, ok, detail) => {
    check(name, ok, detail === undefined ? "" : JSON.stringify(detail));
    if (!ok) throw new Error(name);
  };

  // Real git rows need the attested job-helper --run mode on Windows. Stage
  // the synthetic packaged layout consumed by the explicit main-process test
  // hook — attestation itself is never bypassed — and pass its root to the
  // instance launch below. The artifacts are removed once the instance exits.
  const helperArtifacts = process.platform === "win32" ? buildPackagedHelperTestLayout() : null;
  /** @type {any} */
  let s = null;
  try {
    // Branch and git-action popovers need a real synthetic repository bound as
    // a USER grant before the app reads the store. Managed project scratch dirs
    // are intentionally not user workspaces, so seed the durable records here.
    const projectDir = join(workspaceRoot, "p271-popover-repo");
    mkdirSync(projectDir, { recursive: true });
    git(projectDir, ["init", "-b", "main"]);
    git(projectDir, ["config", "user.email", "p271@example.invalid"]);
    git(projectDir, ["config", "user.name", "p271"]);
    writeFileSync(join(projectDir, "seed.txt"), "p271\n");
    git(projectDir, ["add", "-A"]);
    git(projectDir, ["commit", "-m", "seed"]);
    const project = {
      id: randomUUID(),
      name: "P271 Popover Repo",
      createdAt: Date.now(),
      expanded: true,
      directory: realpathSync(projectDir),
    };
    const storePath = join(dataRoot, "store.json");
    const storeDoc = JSON.parse(readFileSync(storePath, "utf8"));
    storeDoc.projects.push(project);
    writeFileSync(storePath, JSON.stringify(storeDoc));
    const grantsPath = join(dataRoot, "workspace-grants.json");
    const grantsDoc = existsSync(grantsPath)
      ? JSON.parse(readFileSync(grantsPath, "utf8"))
      : { version: 1, grants: {}, userGrants: {} };
    grantsDoc.userGrants[project.id] = realpathSync(projectDir);
    writeFileSync(grantsPath, JSON.stringify(grantsDoc));

    const downloadsDir = join(workspaceRoot, "p271-downloads");
    mkdirSync(downloadsDir, { recursive: true });
    // A large deterministic set of tiny synthetic files keeps downloads:list
    // occupied long enough for the popover's loading pass to be measured;
    // the report file is newest so it is inside the service's 15-row cap.
    const downloadBaseMs = 1_700_000_000_000;
    const downloadFillerCount = 10000;
    for (let i = 0; i < downloadFillerCount; i += 1) {
      const filler = join(downloadsDir, `p271-filler-${String(i).padStart(3, "0")}.txt`);
      writeFileSync(filler, `synthetic filler ${i}\n`);
      utimesSync(filler, new Date(downloadBaseMs + i * 1000), new Date(downloadBaseMs + i * 1000));
    }
    const downloadReport = join(downloadsDir, "p271-async-report.txt");
    writeFileSync(downloadReport, "synthetic download\n");
    const downloadReportTime = new Date(downloadBaseMs + downloadFillerCount * 1000);
    utimesSync(downloadReport, downloadReportTime, downloadReportTime);

    s = await launchApp(
      {
        TIVANO_PROVIDER: "codex",
        TIVANO_CODEX_FIXTURE: codexFixture,
        TIVANO_CODEX_NODE: process.execPath,
        TIVANO_WORKSPACE_ROOT: workspaceRoot,
        TIVANO_DOWNLOADS_DIR: downloadsDir,
        ...(helperArtifacts
          ? { TIVANO_TEST_PACKAGED_JOB_HELPER_ROOT: helperArtifacts.layoutRoot }
          : {}),
      },
      "p271-popover-stability",
    );
    instances.push(s);
    const { app, proc, ledger } = s;
    const page = await app.firstWindow();
    await page.waitForSelector(".sidebar-head", { timeout: 15000 });

    const pairAlpha = {
      id: "p271-pair-alpha",
      provider: "codex",
      orchestratorModel: "fixture-max",
      workerModel: "fixture-model",
      name: "Alpha Combo",
      headProfiles: [],
    };
    const pairBeta = {
      id: "p271-pair-beta",
      provider: "codex",
      orchestratorModel: "fixture-model",
      workerModel: "fixture-max",
      name: "Beta Combo",
      headProfiles: [],
    };
    const extraPairs = Array.from({ length: 6 }, (_, i) => ({
      id: `p271-pair-extra-${i + 1}`,
      provider: "codex",
      orchestratorModel: "fixture-model",
      workerModel: "fixture-max",
      name: `Combo ${i + 1}`,
      headProfiles: [],
    }));

    const threadIds = await page.evaluate(
      async ({ pairs, projectId }) => {
        await window.tivano.invoke("settings:set", {
          language: "en",
          hydraEnabled: true,
          hasSeenHydraIntro: false,
          hydraPairs: pairs,
          modelSections: [],
          modelList: [],
        });
        const ids = [];
        for (let i = 1; i <= 14; i++) {
          const th = await window.tivano.invoke("threads:create", {
            projectId: i === 1 ? projectId : null,
            title: `P271 Thread ${String(i).padStart(2, "0")}`,
          });
          ids.push(th.id);
        }
        const activeId = ids[0];
        await window.tivano.invoke("threads:select", { id: activeId });
        await window.tivano.invoke("threads:set-model", {
          threadId: activeId,
          model: "fixture-max",
          effort: "high",
          fastTier: null,
        });
        return ids;
      },
      { pairs: [pairAlpha, pairBeta, ...extraPairs], projectId: project.id },
    );

    await page.waitForSelector(".effort-picker-btn", { timeout: 10000 });
    // Simulate idle dwell + font settling before first popover open.
    await page.evaluate(() => document.fonts?.ready);
    await new Promise((r) => setTimeout(r, 150));

    const readRect = async (selector) =>
      page.evaluate((sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return {
          left: r.left,
          right: r.right,
          top: r.top,
          bottom: r.bottom,
          width: r.width,
          height: r.height,
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
        };
      }, selector);
    const insideViewport = (rect) =>
      Boolean(
        rect &&
          rect.left >= 8 &&
          rect.right <= rect.innerWidth - 8 &&
          rect.top >= 8 &&
          rect.bottom <= rect.innerHeight - 8,
      );
    const waitStableRect = async (selector, ms = 250, timeout = 5000) =>
      page.evaluate(
        async ({ selector: sel, ms: needed, timeout: limit }) => {
          const el = document.querySelector(sel);
          if (!el) throw new Error(`${sel} missing while waiting for a stable rect`);
          const read = () => {
            const r = el.getBoundingClientRect();
            return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
          };
          const moved = (a, b) =>
            Math.abs(a.left - b.left) > 0.5 ||
            Math.abs(a.right - b.right) > 0.5 ||
            Math.abs(a.top - b.top) > 0.5 ||
            Math.abs(a.bottom - b.bottom) > 0.5;
          const start = performance.now();
          let last = read();
          let stableSince = start;
          while (performance.now() - stableSince < needed) {
            if (performance.now() - start > limit) throw new Error(`${sel} rect never settled`);
            await new Promise((resolve) => requestAnimationFrame(resolve));
            const cur = read();
            if (moved(last, cur)) {
              last = cur;
              stableSince = performance.now();
            }
          }
        },
        { selector, ms, timeout },
      );
    const backgroundSettle = async () => {
      await page.evaluate(async () => {
        await window.tivano.invoke("settings:set", { showReasoning: true });
        await window.tivano.invoke("settings:set", { showReasoning: false });
        await document.fonts?.ready;
      });
      await new Promise((r) => setTimeout(r, 250));
    };
    const settleFirstPaint = async () => {
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => resolve())),
      );
    };
    // Compare each popover to the live anchor edge it owns, not to absolute
    // screen coordinates: a legitimate anchor move must move the popover with
    // it, while async content growth must not change the anchored gap/edge.
    const sameAnchoredGeometry = (before, after, side, align) => {
      if (
        !before ||
        !after ||
        !before.anchor ||
        !before.popover ||
        !after.anchor ||
        !after.popover
      ) {
        return false;
      }
      const verticalOffset = (frame) =>
        side === "top"
          ? frame.popover.bottom - frame.anchor.top
          : frame.popover.top - frame.anchor.bottom;
      const horizontalOffset = (frame) =>
        align === "end"
          ? frame.popover.right - frame.anchor.right
          : align === "center"
            ? (frame.popover.left + frame.popover.right) / 2 -
              (frame.anchor.left + frame.anchor.right) / 2
            : frame.popover.left - frame.anchor.left;
      return (
        Math.abs(verticalOffset(after) - verticalOffset(before)) <= 1 &&
        Math.abs(horizontalOffset(after) - horizontalOffset(before)) <= 1
      );
    };
    const verticalSideAgainst = (anchor, popover) => {
      if (!anchor || !popover) return null;
      if (popover.top >= anchor.bottom) return "bottom";
      if (popover.bottom <= anchor.top) return "top";
      return null;
    };
    const stableAcrossAsyncAndBackground = (initial, asyncLoaded, settled, align) => {
      const side = verticalSideAgainst(initial?.anchor, initial?.popover);
      return Boolean(
        side &&
          verticalSideAgainst(asyncLoaded?.anchor, asyncLoaded?.popover) === side &&
          verticalSideAgainst(settled?.anchor, settled?.popover) === side &&
          insideViewport(initial?.popover) &&
          insideViewport(asyncLoaded?.popover) &&
          insideViewport(settled?.popover) &&
          sameAnchoredGeometry(initial, asyncLoaded, side, align) &&
          sameAnchoredGeometry(asyncLoaded, settled, side, align),
      );
    };

    // PS-01a: the migrated Hydra intro card anchors to the chat-top mark and
    // holds that position through unrelated background snapshot/font settling.
    await page.waitForSelector(".hydra-mark", { timeout: 5000 });
    await waitStableRect(".hydra-mark");
    await page.locator(".hydra-mark").click();
    await page.waitForSelector(".hydra-intro-pop", { timeout: 5000 });
    const hydraMarkBox = await readRect(".hydra-mark");
    const hydraIntroInitial = await readRect(".hydra-intro-pop");
    await backgroundSettle();
    const hydraIntroSettled = await readRect(".hydra-intro-pop");
    verify(
      "PS-01a Hydra intro popover stays anchored after background updates",
      Boolean(
        hydraMarkBox &&
          hydraIntroInitial &&
          hydraIntroSettled &&
          Math.abs(hydraIntroSettled.left - hydraIntroInitial.left) <= 1 &&
          Math.abs(hydraIntroSettled.top - hydraIntroInitial.top) <= 1 &&
          hydraIntroSettled.top >= hydraMarkBox.bottom &&
          insideViewport(hydraIntroSettled),
      ),
      { hydraMarkBox, hydraIntroInitial, hydraIntroSettled },
    );
    await page.locator(".hydra-intro-pop .hi-btn.primary").click();
    await page.waitForSelector(".hydra-intro-pop", { state: "detached", timeout: 5000 });

    // Produce one real offline Codex-fixture turn so the context-meter popover
    // has honest provider-reported usage rather than fabricated fixture DOM.
    await page.locator(".composer textarea").fill("hello popover context");
    await page.keyboard.press("Enter");
    let usageReady = false;
    for (let i = 0; i < 150; i += 1) {
      const state = await page.evaluate(() => window.tivano.invoke("state:get", {}));
      const active = state.threads.find((x) => x.id === threadIds[0]);
      usageReady = active?.turn?.status === "done" && active.contextUsage?.usedTokens > 0;
      if (usageReady) break;
      await new Promise((r) => setTimeout(r, 60));
    }
    verify("PS-01b provider context reading is present before the meter popover check", usageReady);
    await page.waitForSelector(".ctx-ring", { timeout: 5000 });
    const readContextUsage = async () =>
      page.evaluate(async (threadId) => {
        const state = await window.tivano.invoke("state:get", {});
        const active = state.threads.find((x) => x.id === threadId);
        return {
          status: active?.turn?.status ?? "",
          usedTokens: active?.contextUsage?.usedTokens ?? 0,
        };
      }, threadIds[0]);

    // PS-01: Thread overflow menu stays anchored across background updates and unhover.
    const firstRow = page.locator(`.row[data-thread-id="${threadIds[0]}"]`);
    await firstRow.hover();
    await firstRow.locator('button[title="Thread actions"]').click();
    await page.waitForSelector(".row-menu", { timeout: 5000 });
    const rowMenuInitial = await readRect(".row-menu");
    // Move pointer off the row so .row-actions hides (display: none) and trigger a snapshot tick.
    await page.mouse.move(700, 300);
    await page.evaluate(async () => {
      await window.tivano.invoke("settings:set", { showReasoning: true });
      await window.tivano.invoke("settings:set", { showReasoning: false });
      await document.fonts?.ready;
    });
    await new Promise((r) => setTimeout(r, 250));
    const rowMenuSettled = await readRect(".row-menu");
    verify(
      "PS-01 thread overflow menu stays anchored after idle, unhover, and background snapshot updates",
      Boolean(
        rowMenuInitial &&
          rowMenuSettled &&
          Math.abs(rowMenuSettled.left - rowMenuInitial.left) <= 1 &&
          Math.abs(rowMenuSettled.top - rowMenuInitial.top) <= 1 &&
          rowMenuSettled.left >= 8 &&
          rowMenuSettled.right <= rowMenuSettled.innerWidth - 8 &&
          rowMenuSettled.top >= 8 &&
          rowMenuSettled.bottom <= rowMenuSettled.innerHeight - 8,
      ),
      { rowMenuInitial, rowMenuSettled },
    );
    await page.keyboard.press("Escape");
    await page.waitForSelector(".row-menu", { state: "detached", timeout: 5000 });

    // PS-02: Header More controls overflow keeps top-right pinned while async editors load.
    await page.locator(".more-controls-btn").click();
    await page.waitForSelector(".more-controls-menu", { timeout: 5000 });
    const moreBtnBox = await readRect(".more-controls-btn");
    const moreInitial = await readRect(".more-controls-menu");
    await new Promise((r) => setTimeout(r, 250));
    const moreSettled = await readRect(".more-controls-menu");
    verify(
      "PS-02 More controls overflow keeps top-right pinned during async Open-in settling",
      Boolean(
        moreBtnBox &&
          moreInitial &&
          moreSettled &&
          Math.abs(moreSettled.right - moreInitial.right) <= 1 &&
          Math.abs(moreSettled.top - moreInitial.top) <= 1 &&
          Math.abs(moreSettled.right - moreBtnBox.right) <= 2 &&
          moreSettled.top >= moreBtnBox.bottom &&
          moreSettled.bottom <= moreSettled.innerHeight - 8,
      ),
      { moreBtnBox, moreInitial, moreSettled },
    );
    await page.keyboard.press("Escape");
    await page.waitForSelector(".more-controls-menu", { state: "detached", timeout: 5000 });

    // PS-03: Effort popover + expanded two-column model/combo list stay anchored without post-open jump.
    await page.locator(".effort-picker-btn").click();
    await page.waitForSelector(".model-picker-pop.effort-only", { timeout: 5000 });
    const effortBtnBox = await readRect(".effort-picker-btn");
    const effortInitial = await readRect(".model-picker-pop.effort-only");
    await page.evaluate(async () => {
      await window.tivano.invoke("settings:set", { showReasoning: true });
      await window.tivano.invoke("settings:set", { showReasoning: false });
      await document.fonts?.ready;
    });
    await new Promise((r) => setTimeout(r, 250));
    const effortSettled = await readRect(".model-picker-pop.effort-only");
    verify(
      "PS-03a effort popover anchors above its button and does not jump after opening",
      Boolean(
        effortBtnBox &&
          effortInitial &&
          effortSettled &&
          Math.abs(effortSettled.left - effortInitial.left) <= 1 &&
          Math.abs(effortSettled.top - effortInitial.top) <= 1 &&
          Math.abs(effortSettled.bottom - (effortBtnBox.top - 6)) <= 2,
      ),
      { effortBtnBox, effortInitial, effortSettled },
    );

    // Expand to the two-column model + combo list and confirm bottom edge stays pinned above trigger.
    await page.locator(".effort-model-btn").click();
    await page.waitForSelector(".model-picker-pop.two-col", { timeout: 5000 });
    const twoColInitial = await readRect(".model-picker-pop.two-col");
    await new Promise((r) => setTimeout(r, 250));
    const twoColSettled = await readRect(".model-picker-pop.two-col");
    verify(
      "PS-03b expanded model/combo list stays pinned above trigger without jumping or horizontal overflow",
      Boolean(
        effortBtnBox &&
          twoColInitial &&
          twoColSettled &&
          Math.abs(twoColSettled.left - twoColInitial.left) <= 1 &&
          Math.abs(twoColSettled.top - twoColInitial.top) <= 1 &&
          Math.abs(twoColSettled.bottom - (effortBtnBox.top - 6)) <= 2 &&
          twoColSettled.scrollWidth <= twoColSettled.clientWidth + 1 &&
          twoColSettled.left >= 8 &&
          twoColSettled.right <= twoColSettled.innerWidth - 8 &&
          twoColSettled.top >= 8,
      ),
      { effortBtnBox, twoColInitial, twoColSettled },
    );
    await page.keyboard.press("Escape");
    await page.waitForSelector(".model-picker-pop", { state: "detached", timeout: 5000 });

    // PS-04: Constrained-window placement (860x560 minimum window size) clamps model/combo,
    // bottom-row thread overflow, and More controls cleanly inside the viewport.
    const priorBounds = await app.evaluate(async ({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes("#quick")) ?? BrowserWindow.getAllWindows()[0];
      if (!win) return null;
      const prev = win.getBounds();
      if (win.isMaximized()) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 1000);
          win.once("unmaximize", () => {
            clearTimeout(timer);
            resolve();
          });
          win.unmaximize();
        });
      }
      win.setBounds({ x: prev.x, y: prev.y, width: 860, height: 560 });
      return prev;
    });
    await page.waitForFunction(
      () => window.innerWidth <= 860 && window.innerHeight <= 562,
      null,
      { timeout: 5000 },
    );

    await page.locator(".model-picker-btn").click();
    await page.waitForSelector(".model-picker-pop.two-col", { timeout: 5000 });
    const constrainedModelBtn = await readRect(".model-picker-btn");
    const constrainedPicker = await readRect(".model-picker-pop.two-col");
    verify(
      "PS-04a constrained window keeps two-column model/combo popover inside viewport and above trigger",
      Boolean(
        constrainedModelBtn &&
          constrainedPicker &&
          constrainedPicker.left >= 8 &&
          constrainedPicker.right <= constrainedPicker.innerWidth - 8 &&
          constrainedPicker.top >= 8 &&
          constrainedPicker.bottom <= constrainedModelBtn.top &&
          constrainedPicker.scrollWidth <= constrainedPicker.clientWidth + 1,
      ),
      { constrainedModelBtn, constrainedPicker },
    );
    await page.keyboard.press("Escape");
    await page.waitForSelector(".model-picker-pop", { state: "detached", timeout: 5000 });

    const lastRow = page.locator(`.row[data-thread-id="${threadIds[threadIds.length - 1]}"]`);
    await lastRow.scrollIntoViewIfNeeded();
    await lastRow.hover();
    await lastRow.locator('button[title="Thread actions"]').click();
    await page.waitForSelector(".row-menu", { timeout: 5000 });
    const constrainedRowMenu = await readRect(".row-menu");
    verify(
      "PS-04b constrained window keeps bottom-row thread overflow menu completely inside viewport",
      Boolean(
        constrainedRowMenu &&
          constrainedRowMenu.left >= 8 &&
          constrainedRowMenu.right <= constrainedRowMenu.innerWidth - 8 &&
          constrainedRowMenu.top >= 8 &&
          constrainedRowMenu.bottom <= constrainedRowMenu.innerHeight - 8,
      ),
      constrainedRowMenu,
    );
    await page.keyboard.press("Escape");
    await page.waitForSelector(".row-menu", { state: "detached", timeout: 5000 });

    await page.locator(".more-controls-btn").click();
    await page.waitForSelector(".more-controls-menu", { timeout: 5000 });
    const constrainedMoreMenu = await readRect(".more-controls-menu");
    verify(
      "PS-04c constrained window keeps More controls menu inside viewport",
      Boolean(
        constrainedMoreMenu &&
          constrainedMoreMenu.left >= 8 &&
          constrainedMoreMenu.right <= constrainedMoreMenu.innerWidth - 8 &&
          constrainedMoreMenu.top >= 8 &&
          constrainedMoreMenu.bottom <= constrainedMoreMenu.innerHeight - 8,
      ),
      constrainedMoreMenu,
    );
    await page.keyboard.press("Escape");
    await page.waitForSelector(".more-controls-menu", { state: "detached", timeout: 5000 });

    // PS-04d..h: the audit follow-up's migrated button popovers use the same
    // fixed anchored path and remain inside the minimum-size window.
    await page.waitForFunction(
      () => {
        const btn = document.querySelector(".branch-btn");
        return btn && !btn.textContent?.includes("…");
      },
      null,
      { timeout: 10000 },
    );
    git(projectDir, ["branch", "p271-async-load"]);
    await page.locator(".branch-btn").click();
    await page.waitForSelector(".branch-menu-pop", { timeout: 5000 });
    await settleFirstPaint();
    const branchBtnBox = await readRect(".branch-btn");
    const branchMenuInitial = await readRect(".branch-menu-pop");
    const branchRowCount = () =>
      page.evaluate(
        () => document.querySelectorAll(".branch-menu-pop .branch-row").length,
      );
    const branchRowsInitial = await branchRowCount();
    await page.waitForFunction(
      () => document.querySelectorAll(".branch-menu-pop .branch-row").length >= 2,
      null,
      { timeout: 10000 },
    );
    const branchRowsAsync = await branchRowCount();
    const branchBtnAsyncBox = await readRect(".branch-btn");
    const branchMenuAsync = await readRect(".branch-menu-pop");
    await backgroundSettle();
    const branchBtnSettledBox = await readRect(".branch-btn");
    const branchMenuSettled = await readRect(".branch-menu-pop");
    verify(
      "PS-04d branch popover stays clamped and anchored across async branch loading and background updates",
      Boolean(
        branchBtnBox &&
          branchRowsInitial === 1 &&
          branchRowsAsync >= 2 &&
          stableAcrossAsyncAndBackground(
            { anchor: branchBtnBox, popover: branchMenuInitial },
            { anchor: branchBtnAsyncBox, popover: branchMenuAsync },
            { anchor: branchBtnSettledBox, popover: branchMenuSettled },
            "end",
          ) &&
          insideViewport(branchMenuSettled) &&
          branchMenuSettled.top >= branchBtnBox.bottom &&
          branchMenuSettled.scrollWidth <= branchMenuSettled.clientWidth + 1,
      ),
      { branchBtnBox, branchRowsInitial, branchRowsAsync, branchMenuInitial, branchMenuAsync, branchMenuSettled },
    );
    await page.keyboard.press("Escape");
    await page.waitForSelector(".branch-menu-pop", { state: "detached", timeout: 5000 });

    if ((await page.locator(".git-panel").count()) === 0) {
      await page.locator('.term-toggle[title="Git"]').dispatchEvent("click");
    }
    await page.waitForSelector(".git-panel", { timeout: 10000 });
    // At the minimum width the duplicate terminal/git capsule is collapsed by
    // the chrome layout. Dispatch the same click path and refresh through the
    // same IPC the button uses, then dispatch the menu click so this check
    // measures popover geometry rather than the separate dock-layout question.
    const gitSnap = await page.evaluate(
      (projectId) => window.tivano.invoke("git:refresh", { projectId }),
      project.id,
    );
    verify(
      "PS-04e0 synthetic git repository snapshot is ready",
      gitSnap?.kind === "ready",
      gitSnap,
    );
    await page.waitForSelector(".git-menu-btn:not([disabled])", { timeout: 10000 });
    writeFileSync(join(projectDir, "p271-async.txt"), "async git change\n");
    await page.locator(".git-menu-btn").dispatchEvent("click");
    await page.waitForSelector(".git-menu", { timeout: 5000 });
    await settleFirstPaint();
    const gitMenuBtnBox = await readRect(".git-menu-btn");
    const gitMenuInitial = await readRect(".git-menu");
    const gitCommitInitiallyDisabled = await page.evaluate(() => {
      const firstItem = document.querySelector(".git-menu button[role='menuitem']");
      return firstItem instanceof HTMLButtonElement ? firstItem.disabled : null;
    });
    await page.evaluate(
      (projectId) => window.tivano.invoke("git:refresh", { projectId }),
      project.id,
    );
    await page.waitForFunction(
      () => {
        const firstItem = document.querySelector(".git-menu button[role='menuitem']");
        return firstItem instanceof HTMLButtonElement && !firstItem.disabled;
      },
      null,
      { timeout: 10000 },
    );
    const gitMenuAsyncBtnBox = await readRect(".git-menu-btn");
    const gitMenuAsync = await readRect(".git-menu");
    await backgroundSettle();
    const gitMenuSettledBtnBox = await readRect(".git-menu-btn");
    const gitMenuSettled = await readRect(".git-menu");
    verify(
      "PS-04e git actions popover stays clamped and anchored across async snapshot updates and background updates",
      Boolean(
        gitMenuBtnBox &&
          gitCommitInitiallyDisabled === true &&
          stableAcrossAsyncAndBackground(
            { anchor: gitMenuBtnBox, popover: gitMenuInitial },
            { anchor: gitMenuAsyncBtnBox, popover: gitMenuAsync },
            { anchor: gitMenuSettledBtnBox, popover: gitMenuSettled },
            "end",
          ) &&
          insideViewport(gitMenuSettled) &&
          (gitMenuSettled.top >= gitMenuBtnBox.bottom || gitMenuSettled.bottom <= gitMenuBtnBox.top) &&
          gitMenuSettled.scrollWidth <= gitMenuSettled.clientWidth + 1,
      ),
      { gitMenuBtnBox, gitCommitInitiallyDisabled, gitMenuInitial, gitMenuAsync, gitMenuSettled },
    );
    await page.keyboard.press("Escape");
    await page.waitForSelector(".git-menu", { state: "detached", timeout: 5000 });
    await page.locator('.term-toggle[title="Git"]').dispatchEvent("click");
    await page.waitForSelector(".git-panel", { state: "detached", timeout: 10000 });

    await page.locator(".hydra-mark").click();
    await page.waitForSelector(".hydra-idle-pop", { timeout: 5000 });
    await settleFirstPaint();
    const hydraIdleBtnBox = await readRect(".hydra-mark");
    const hydraIdleInitial = await readRect(".hydra-idle-pop");
    await page.evaluate(
      (threadId) => window.tivano.invoke("threads:set-subagent-mode", { threadId, mode: "adaptive" }),
      threadIds[0],
    );
    await page.waitForFunction(
      () => document.querySelector(".hydra-idle-pop")?.textContent?.includes("Sub-agents are on"),
      null,
      { timeout: 10000 },
    );
    const hydraIdleAsyncBtnBox = await readRect(".hydra-mark");
    const hydraIdleAsync = await readRect(".hydra-idle-pop");
    await page.evaluate(
      (threadId) => window.tivano.invoke("threads:set-subagent-mode", { threadId, mode: "same" }),
      threadIds[0],
    );
    await page.waitForFunction(
      () => document.querySelector(".hydra-idle-pop")?.textContent?.includes("Hydra is on"),
      null,
      { timeout: 10000 },
    );
    await backgroundSettle();
    const hydraIdleSettledBtnBox = await readRect(".hydra-mark");
    const hydraIdleSettled = await readRect(".hydra-idle-pop");
    verify(
      "PS-04f Hydra idle popover stays clamped and anchored across async mode updates and background updates",
      Boolean(
        hydraIdleBtnBox &&
          stableAcrossAsyncAndBackground(
            { anchor: hydraIdleBtnBox, popover: hydraIdleInitial },
            { anchor: hydraIdleAsyncBtnBox, popover: hydraIdleAsync },
            { anchor: hydraIdleSettledBtnBox, popover: hydraIdleSettled },
            "center",
          ) &&
          insideViewport(hydraIdleSettled) &&
          hydraIdleSettled.top >= hydraIdleBtnBox.bottom,
      ),
      { hydraIdleBtnBox, hydraIdleInitial, hydraIdleAsync, hydraIdleSettled },
    );

    // Right-click while the idle card is open: this direct variant switch must
    // remount the popover without losing its anchor or clamping.
    await page.locator(".hydra-mark").click({ button: "right" });
    await page.waitForSelector(".hydra-switch-pop", { timeout: 5000 });
    await settleFirstPaint();
    const hydraSwitchBtnBox = await readRect(".hydra-mark");
    const hydraSwitchInitial = await readRect(".hydra-switch-pop");
    await page.evaluate(
      (threadId) => window.tivano.invoke("threads:set-subagent-mode", { threadId, mode: "adaptive" }),
      threadIds[0],
    );
    await page.waitForFunction(
      () => document.querySelector(".hydra-switch-pop")?.textContent?.includes("Sub-agents are"),
      null,
      { timeout: 10000 },
    );
    const hydraSwitchAsyncBtnBox = await readRect(".hydra-mark");
    const hydraSwitchAsync = await readRect(".hydra-switch-pop");
    await page.evaluate(
      (threadId) => window.tivano.invoke("threads:set-subagent-mode", { threadId, mode: "same" }),
      threadIds[0],
    );
    await page.waitForFunction(
      () => document.querySelector(".hydra-switch-pop")?.textContent?.includes("Hydra is"),
      null,
      { timeout: 10000 },
    );
    await backgroundSettle();
    const hydraSwitchSettledBtnBox = await readRect(".hydra-mark");
    const hydraSwitchSettled = await readRect(".hydra-switch-pop");
    verify(
      "PS-04f2 Hydra switch popover stays clamped and anchored across variant switching, async updates, and background updates",
      Boolean(
        hydraIdleBtnBox &&
          stableAcrossAsyncAndBackground(
            { anchor: hydraSwitchBtnBox, popover: hydraSwitchInitial },
            { anchor: hydraSwitchAsyncBtnBox, popover: hydraSwitchAsync },
            { anchor: hydraSwitchSettledBtnBox, popover: hydraSwitchSettled },
            "center",
          ) &&
          insideViewport(hydraSwitchSettled) &&
          (hydraSwitchSettled.top >= hydraIdleBtnBox.bottom || hydraSwitchSettled.bottom <= hydraIdleBtnBox.top),
      ),
      { hydraIdleBtnBox, hydraSwitchInitial, hydraSwitchAsync, hydraSwitchSettled },
    );
    await page.keyboard.press("Escape");
    await page.waitForSelector(".hydra-switch-pop", { state: "detached", timeout: 5000 });

    const ctxUsageBefore = await readContextUsage();
    await page.locator(".ctx-ring").click();
    await page.waitForSelector(".ctx-pop", { timeout: 5000 });
    await settleFirstPaint();
    const ctxRingBox = await readRect(".ctx-ring");
    const ctxPopInitial = await readRect(".ctx-pop");
    await page.locator(".composer textarea").fill("ctxgrowth popover context");
    await page.keyboard.press("Enter");
    let ctxUsageAfter = ctxUsageBefore;
    for (let i = 0; i < 150; i += 1) {
      ctxUsageAfter = await readContextUsage();
      if (ctxUsageAfter.status === "done" && ctxUsageAfter.usedTokens > ctxUsageBefore.usedTokens) break;
      await new Promise((r) => setTimeout(r, 60));
    }
    const ctxRingAsyncBox = await readRect(".ctx-ring");
    const ctxPopAsync = await readRect(".ctx-pop");
    await backgroundSettle();
    const ctxRingSettledBox = await readRect(".ctx-ring");
    const ctxPopSettled = await readRect(".ctx-pop");
    verify(
      "PS-04g context usage popover stays clamped and anchored across async token updates and background updates",
      Boolean(
        ctxRingBox &&
          ctxUsageAfter.status === "done" &&
          ctxUsageAfter.usedTokens > ctxUsageBefore.usedTokens &&
          stableAcrossAsyncAndBackground(
            { anchor: ctxRingBox, popover: ctxPopInitial },
            { anchor: ctxRingAsyncBox, popover: ctxPopAsync },
            { anchor: ctxRingSettledBox, popover: ctxPopSettled },
            "end",
          ) &&
          insideViewport(ctxPopSettled) &&
          ctxPopSettled.bottom <= ctxRingBox.top + 1,
      ),
      { ctxRingBox, ctxUsageBefore, ctxUsageAfter, ctxPopInitial, ctxPopAsync, ctxPopSettled },
    );
    await page.locator(".ctx-ring").click();
    await page.waitForSelector(".ctx-pop", { state: "detached", timeout: 5000 });

    await page.evaluate(() => {
      const readElementRect = (el) => {
        const r = el.getBoundingClientRect();
        return {
          left: r.left,
          right: r.right,
          top: r.top,
          bottom: r.bottom,
          width: r.width,
          height: r.height,
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
        };
      };
      const captureStore = { frames: [] };
      window.__p271DownloadsCapture = captureStore;
      const captureFrame = (phase) => {
        const anchor = document.querySelector(".attach-btn");
        const menu = document.querySelector(".dl-menu");
        if (!anchor || !menu) return;
        captureStore.frames.push({
          phase,
          state: {
            loading: Boolean(menu.querySelector(".dl-loading")),
            hasReport: menu.textContent?.includes("p271-async-report.txt") === true,
          },
          anchor: readElementRect(anchor),
          popover: readElementRect(menu),
        });
      };
      const scheduleCapture = (phase, flag) => {
        if (captureStore[flag]) return;
        captureStore[flag] = true;
        requestAnimationFrame(() => captureFrame(phase));
      };
      const inspectMenu = () => {
        const menu = document.querySelector(".dl-menu");
        if (!menu) return;
        if (menu.querySelector(".dl-loading")) scheduleCapture("loading", "loadingScheduled");
        if (menu.textContent?.includes("p271-async-report.txt")) {
          scheduleCapture("loaded", "loadedScheduled");
        }
      };
      window.__p271DownloadsObserver = new MutationObserver(inspectMenu);
      window.__p271DownloadsObserver.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    });
    await page.locator(".attach-btn").click();
    await page.waitForFunction(
      () =>
        window.__p271DownloadsCapture?.frames?.some((frame) => frame.phase === "loaded"),
      null,
      { timeout: 10000 },
    );
    const downloadCapture = await page.evaluate(() => {
      window.__p271DownloadsObserver?.disconnect();
      return window.__p271DownloadsCapture;
    });
    const dlLoadingFrame = downloadCapture?.frames?.find((frame) => frame.phase === "loading");
    const dlLoadedFrame = downloadCapture?.frames?.find((frame) => frame.phase === "loaded");
    const dlInitialState = dlLoadingFrame?.state ?? { loading: false, hasReport: false };
    const dlAsyncState = dlLoadedFrame?.state ?? { loading: false, hasReport: false };
    const attachBtnBox = dlLoadingFrame?.anchor;
    const dlMenuInitial = dlLoadingFrame?.popover;
    const attachBtnAsyncBox = dlLoadedFrame?.anchor;
    const dlMenuAsync = dlLoadedFrame?.popover;
    await backgroundSettle();
    const attachBtnSettledBox = await readRect(".attach-btn");
    const dlMenuSettled = await readRect(".dl-menu");
    verify(
      "PS-04h downloads popover stays clamped and anchored across async downloads loading and background updates",
      Boolean(
        attachBtnBox &&
          dlInitialState.loading === true &&
          dlInitialState.hasReport === false &&
          dlAsyncState.loading === false &&
          dlAsyncState.hasReport === true &&
          stableAcrossAsyncAndBackground(
            { anchor: attachBtnBox, popover: dlMenuInitial },
            { anchor: attachBtnAsyncBox, popover: dlMenuAsync },
            { anchor: attachBtnSettledBox, popover: dlMenuSettled },
            "end",
          ) &&
          insideViewport(dlMenuSettled) &&
          dlMenuSettled.bottom <= attachBtnBox.top + 1 &&
          dlMenuSettled.width <= 421 &&
          dlMenuSettled.height <= 241 &&
          dlMenuSettled.scrollWidth <= dlMenuSettled.clientWidth + 1,
      ),
      { attachBtnBox, dlInitialState, dlAsyncState, dlMenuInitial, dlMenuAsync, dlMenuSettled },
    );

    // Regression for the fixed-position lifecycle: sending a message replaces
    // Send with Queue/Stop, translating the attach trigger while the already
    // loaded downloads menu keeps the same dimensions. The popover must move
    // with its trigger rather than being left at the old fixed coordinates.
    await page.locator(".composer textarea").fill("move downloads anchor");
    await page.keyboard.press("Enter");
    let dlMovedAnchorBox = attachBtnSettledBox;
    let dlMenuMoved = dlMenuSettled;
    let dlAnchorDisplacement = 0;
    for (let i = 0; i < 120; i += 1) {
      dlMovedAnchorBox = await readRect(".attach-btn");
      dlMenuMoved = await readRect(".dl-menu");
      dlAnchorDisplacement = dlMovedAnchorBox
        ? Math.max(
            Math.abs(dlMovedAnchorBox.left - attachBtnSettledBox.left),
            Math.abs(dlMovedAnchorBox.top - attachBtnSettledBox.top),
          )
        : 0;
      if (
        dlAnchorDisplacement >= 2 &&
        dlMenuMoved &&
        sameAnchoredGeometry(
          { anchor: attachBtnSettledBox, popover: dlMenuSettled },
          { anchor: dlMovedAnchorBox, popover: dlMenuMoved },
          "top",
          "end",
        )
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    verify(
      "PS-04j downloads popover follows trigger movement without a popover resize",
      Boolean(
        dlMovedAnchorBox &&
          dlMenuMoved &&
          dlAnchorDisplacement >= 2 &&
          Math.abs(dlMenuMoved.width - dlMenuSettled.width) <= 1 &&
          Math.abs(dlMenuMoved.height - dlMenuSettled.height) <= 1 &&
          sameAnchoredGeometry(
            { anchor: attachBtnSettledBox, popover: dlMenuSettled },
            { anchor: dlMovedAnchorBox, popover: dlMenuMoved },
            "top",
            "end",
          ) &&
          insideViewport(dlMenuMoved),
      ),
      { attachBtnSettledBox, dlMenuSettled, dlMovedAnchorBox, dlMenuMoved, dlAnchorDisplacement },
    );
    await page.locator(".attach-btn").click();
    await page.waitForSelector(".dl-menu", { state: "detached", timeout: 5000 });
    for (let i = 0; i < 150; i += 1) {
      const state = await page.evaluate(() => window.tivano.invoke("state:get", {}));
      const active = state.threads.find((x) => x.id === threadIds[0]);
      if (active?.turn?.status === "done") break;
      await new Promise((r) => setTimeout(r, 60));
    }

    await page.locator(".sidebar-foot button.row").click();
    await page.waitForSelector(".modal", { timeout: 10000 });
    await page.locator('[data-settings-page="hydra"]').click();
    await page.waitForSelector(".hydra-section", { timeout: 10000 });
    await page.locator(".cook-open").click();
    await page.waitForSelector(".cook-pop", { timeout: 5000 });
    await settleFirstPaint();
    const cookButtonBox = await readRect(".cook-open");
    const cookPopInitial = await readRect(".cook-pop");
    await page.evaluate(
      (pairs) => window.tivano.invoke("settings:set", { hydraPairs: pairs }),
      [pairAlpha],
    );
    let reducedPairCount = 0;
    for (let i = 0; i < 100; i += 1) {
      reducedPairCount = await page.evaluate(
        async () => (await window.tivano.invoke("state:get", {})).settings.hydraPairs?.length ?? 0,
      );
      if (reducedPairCount === 1) break;
      await new Promise((r) => setTimeout(r, 60));
    }
    const cookButtonAsyncBox = await readRect(".cook-open");
    const cookPopAsync = await readRect(".cook-pop");
    await page.evaluate(
      (pairs) => window.tivano.invoke("settings:set", { hydraPairs: pairs }),
      [pairAlpha, pairBeta, ...extraPairs],
    );
    await backgroundSettle();
    const cookButtonSettledBox = await readRect(".cook-open");
    const cookPopSettled = await readRect(".cook-pop");
    verify(
      "PS-04i pair-presets popover stays clamped and anchored across async catalog/settings updates and background updates",
      Boolean(
        cookButtonBox &&
          reducedPairCount === 1 &&
          stableAcrossAsyncAndBackground(
            { anchor: cookButtonBox, popover: cookPopInitial },
            { anchor: cookButtonAsyncBox, popover: cookPopAsync },
            { anchor: cookButtonSettledBox, popover: cookPopSettled },
            "end",
          ) &&
          insideViewport(cookPopSettled) &&
          cookPopSettled.width <= 461 &&
          cookPopSettled.height <= 541 &&
          (cookPopSettled.top >= cookButtonBox.bottom || cookPopSettled.bottom <= cookButtonBox.top) &&
          cookPopSettled.scrollWidth <= cookPopSettled.clientWidth + 1,
      ),
      { cookButtonBox, reducedPairCount, cookPopInitial, cookPopAsync, cookPopSettled },
    );
    await page.keyboard.press("Escape");
    await page.waitForSelector(".cook-pop", { state: "detached", timeout: 5000 });
    await page.locator(".modal-actions .primary").click();
    await page.waitForSelector(".modal", { state: "detached", timeout: 10000 });

    if (priorBounds) {
      await app.evaluate(({ BrowserWindow }, bounds) => {
        BrowserWindow.getAllWindows()[0]?.setBounds(bounds);
      }, priorBounds);
    }

    const closed = await boundedClose(app, proc);
    ledger.exited = closed.exited;
    ledger.outcome = `p271:${closed.outcome}`;
    verify("PS-05 P2-71 instance exited cleanly", closed.exited, closed);
  } finally {
    if (s && s.proc && s.proc.exitCode === null && s.proc.signalCode === null) {
      try {
        const c = await boundedClose(s.app, s.proc);
        s.ledger.exited = c.exited;
        s.ledger.outcome = `p271-cleanup:${c.outcome}`;
      } catch {
        /* best-effort close before temp cleanup */
      }
    }
    if (helperArtifacts) {
      for (const dir of [helperArtifacts.buildDir, helperArtifacts.layoutRoot]) {
        try {
          rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        } catch {
          /* best-effort temp cleanup on Windows */
        }
      }
    }
  }

}
