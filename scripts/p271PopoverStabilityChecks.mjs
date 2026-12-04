// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-11-28.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-71 e2e checks: thread overflow, header More controls, and model/effort
// + combo lists capture a stable anchored layout on first open after idle,
// settle without jumping during async font/data loads or background snapshot
// ticks, and stay clamped inside constrained windows.

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

    s = await launchApp(
      {
        TIVANO_PROVIDER: "codex",
        TIVANO_CODEX_FIXTURE: codexFixture,
        TIVANO_CODEX_NODE: process.execPath,
        TIVANO_WORKSPACE_ROOT: workspaceRoot,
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
    const backgroundSettle = async () => {
      await page.evaluate(async () => {
        await window.tivano.invoke("settings:set", { showReasoning: true });
        await window.tivano.invoke("settings:set", { showReasoning: false });
        await document.fonts?.ready;
      });
      await new Promise((r) => setTimeout(r, 250));
    };

    // PS-01a: the migrated Hydra intro card anchors to the chat-top mark and
    // holds that position through unrelated background snapshot/font settling.
    await page.waitForSelector(".hydra-mark", { timeout: 5000 });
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
          Math.abs(hydraIntroSettled.top - hydraMarkBox.bottom) <= 10 &&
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
    const priorBounds = await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (!win) return null;
      const prev = win.getBounds();
      win.setBounds({ x: prev.x, y: prev.y, width: 860, height: 560 });
      return prev;
    });
    await page.waitForFunction(
      () => window.innerWidth <= 860 && window.innerHeight <= 560,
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
    await page.locator(".branch-btn").click();
    await page.waitForSelector(".branch-menu-pop", { timeout: 5000 });
    const branchBtnBox = await readRect(".branch-btn");
    const branchMenuBox = await readRect(".branch-menu-pop");
    verify(
      "PS-04d constrained window keeps branch popover inside viewport and below its button",
      Boolean(
        branchBtnBox &&
          branchMenuBox &&
          insideViewport(branchMenuBox) &&
          branchMenuBox.top >= branchBtnBox.bottom &&
          branchMenuBox.scrollWidth <= branchMenuBox.clientWidth + 1,
      ),
      { branchBtnBox, branchMenuBox },
    );
    await page.keyboard.press("Escape");
    await page.waitForSelector(".branch-menu-pop", { state: "detached", timeout: 5000 });

    if ((await page.locator(".git-panel").count()) === 0) {
      await page.locator('.term-toggle[title="Git"]').click();
    }
    await page.waitForSelector(".git-panel", { timeout: 10000 });
    // At the minimum height the bottom dock is partly covered by the composer;
    // refresh through the same IPC the button uses, then dispatch the menu click
    // so this check measures popover geometry rather than the separate dock-
    // layout question.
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
    await page.locator(".git-menu-btn").dispatchEvent("click");
    await page.waitForSelector(".git-menu", { timeout: 5000 });
    const gitMenuBtnBox = await readRect(".git-menu-btn");
    const gitMenuBox = await readRect(".git-menu");
    verify(
      "PS-04e constrained window keeps git actions popover inside viewport without overlapping its button",
      Boolean(
        gitMenuBtnBox &&
          gitMenuBox &&
          insideViewport(gitMenuBox) &&
          (gitMenuBox.top >= gitMenuBtnBox.bottom || gitMenuBox.bottom <= gitMenuBtnBox.top) &&
          gitMenuBox.scrollWidth <= gitMenuBox.clientWidth + 1,
      ),
      { gitMenuBtnBox, gitMenuBox },
    );
    await page.keyboard.press("Escape");
    await page.waitForSelector(".git-menu", { state: "detached", timeout: 5000 });
    await page.locator('.term-toggle[title="Git"]').click();
    await page.waitForSelector(".git-panel", { state: "detached", timeout: 10000 });

    await page.locator(".hydra-mark").click();
    await page.waitForSelector(".hydra-idle-pop", { timeout: 5000 });
    const hydraIdleBtnBox = await readRect(".hydra-mark");
    const hydraIdleBox = await readRect(".hydra-idle-pop");
    verify(
      "PS-04f constrained window keeps Hydra idle popover inside viewport and near its mark",
      Boolean(
        hydraIdleBtnBox &&
          hydraIdleBox &&
          insideViewport(hydraIdleBox) &&
          Math.abs(hydraIdleBox.top - hydraIdleBtnBox.bottom) <= 12,
      ),
      { hydraIdleBtnBox, hydraIdleBox },
    );
    await page.keyboard.press("Escape");
    await page.waitForSelector(".hydra-idle-pop", { state: "detached", timeout: 5000 });

    await page.locator(".ctx-ring").click();
    await page.waitForSelector(".ctx-pop", { timeout: 5000 });
    const ctxRingBox = await readRect(".ctx-ring");
    const ctxPopBox = await readRect(".ctx-pop");
    verify(
      "PS-04g constrained window keeps context usage popover inside viewport above its ring",
      Boolean(
        ctxRingBox &&
          ctxPopBox &&
          insideViewport(ctxPopBox) &&
          ctxPopBox.bottom <= ctxRingBox.top + 1,
      ),
      { ctxRingBox, ctxPopBox },
    );
    await page.locator(".ctx-ring").click();
    await page.waitForSelector(".ctx-pop", { state: "detached", timeout: 5000 });

    await page.locator(".attach-btn").click();
    await page.waitForSelector(".dl-menu", { timeout: 5000 });
    const attachBtnBox = await readRect(".attach-btn");
    const dlMenuBox = await readRect(".dl-menu");
    verify(
      "PS-04h constrained window keeps downloads popover inside viewport above the attach button",
      Boolean(
        attachBtnBox &&
          dlMenuBox &&
          insideViewport(dlMenuBox) &&
          dlMenuBox.bottom <= attachBtnBox.top + 1 &&
          dlMenuBox.scrollWidth <= dlMenuBox.clientWidth + 1,
      ),
      { attachBtnBox, dlMenuBox },
    );
    await page.locator(".attach-btn").click();
    await page.waitForSelector(".dl-menu", { state: "detached", timeout: 5000 });

    await page.locator(".sidebar-foot button.row").click();
    await page.waitForSelector(".modal", { timeout: 10000 });
    await page.locator('[data-settings-page="hydra"]').click();
    await page.waitForSelector(".hydra-section", { timeout: 10000 });
    await page.locator(".cook-open").click();
    await page.waitForSelector(".cook-pop", { timeout: 5000 });
    const cookButtonBox = await readRect(".cook-open");
    const cookPopBox = await readRect(".cook-pop");
    verify(
      "PS-04i constrained window keeps pair-presets popover inside viewport near its button",
      Boolean(
        cookButtonBox &&
          cookPopBox &&
          insideViewport(cookPopBox) &&
          (cookPopBox.top >= cookButtonBox.bottom || cookPopBox.bottom <= cookButtonBox.top) &&
          cookPopBox.scrollWidth <= cookPopBox.clientWidth + 1,
      ),
      { cookButtonBox, cookPopBox },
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
