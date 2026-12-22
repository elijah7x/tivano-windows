// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-40 Off/auto-pop desktop interaction checks. The suite is exported for
// the full e2e run and can also run alone through `npm run test:e2e --
// --only=offhelper`, keeping this acceptance coverage executable while the
// broader POSIX-bound harness is repaired for Windows.

import { _electron as electron } from "playwright-core";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolveEvidenceDir } from "./evidenceDir.mjs";
import { boundedClose } from "./closeBound.mjs";
import { injectLegacyHelper } from "./legacyHelperFixture.mjs";

/**
 * Real Electron interaction coverage for the P2-40 follow-up paths:
 * panel close-without-cancel, both working-pill open handlers, the Off
 * fold, genuinely-new-head auto-open, and automatic-pop hold/reset.
 */
export async function runOffHelperInteractionChecks({
  launch: launchApp,
  instances,
  snap,
  check,
  closeInstance,
  outDir,
  dataRoot,
}) {
  const verify = (name, ok, detail) => {
    check(name, ok, detail === undefined ? "" : JSON.stringify(detail));
    if (!ok) throw new Error(name);
  };
  const newThread = async (page) => {
    await page.locator('button[title="New thread"]').click();
    return (await snap(page)).selectedThreadId;
  };

  let s = await launchApp({ TIVANO_MOCK_TICK_MS: "1000" }, "offhelper-interactions");
  instances.push(s);
  let page = await s.app.firstWindow();
  await page.waitForSelector(".sidebar-head", { timeout: 15000 });
  await page.evaluate(() =>
    window.tivano.invoke("settings:set", {
      language: "en",
      hasSeenHydraIntro: true,
      hydraEnabled: true,
      hydraDefaultEnabled: true,
      hydraMaxHeads: null,
      lastHydraPairId: null,
      hydraAutoOpensPanels: false,
      hydraAutoPopsHeads: true,
    }),
  );
  const waitSnapFor = async (targetPage, predicate, timeout = 25000) => {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) {
      last = await snap(targetPage);
      if (predicate(last)) return last;
      await new Promise((r) => setTimeout(r, 60));
    }
    return last;
  };
  const waitSnap = (predicate, timeout = 25000) => waitSnapFor(page, predicate, timeout);
  const measureAnchoredPopover = async (targetPage, panelSelector, anchorSelector, menuSelector) =>
    targetPage.evaluate(({ panelSelector, anchorSelector, menuSelector }) => {
      const panel = document.querySelector(panelSelector);
      const anchor = panel?.querySelector(anchorSelector);
      if (!panel || !anchor) return { missing: true, panel: !!panel, anchor: !!anchor };
      const anchorRect = anchor.getBoundingClientRect();
      let best = null;
      let bestScore = Number.POSITIVE_INFINITY;
      for (const candidate of Array.from(document.querySelectorAll(menuSelector))) {
        const rect = candidate.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) continue;
        const horizontalGap = Math.max(0, anchorRect.left - rect.right, rect.left - anchorRect.right);
        const verticalGap = rect.bottom <= anchorRect.top
          ? anchorRect.top - rect.bottom
          : rect.top >= anchorRect.bottom
            ? rect.top - anchorRect.bottom
            : 0;
        const score = horizontalGap * 2 + verticalGap;
        if (score < bestScore) {
          best = candidate;
          bestScore = score;
        }
      }
      if (!best) return { missing: true, panel: true, anchor: true, menu: false };
      const rect = best.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      const verticalGap = rect.bottom <= anchorRect.top
        ? anchorRect.top - rect.bottom
        : rect.top >= anchorRect.bottom
          ? rect.top - anchorRect.bottom
          : 0;
      return {
        directBody: best.parentElement === document.body,
        visible: rect.width >= 100 && rect.height >= 24,
        withinViewport:
          rect.left >= -1 &&
          rect.top >= -1 &&
          rect.right <= window.innerWidth + 1 &&
          rect.bottom <= window.innerHeight + 1,
        hitInside: !!hit && best.contains(hit),
        horizontalOverlap: rect.left < anchorRect.right && anchorRect.left < rect.right,
        verticalNear: verticalGap <= 80,
        menuParent: best.parentElement?.tagName ?? null,
        left: rect.left,
        top: rect.top,
        right: rect.right,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
        anchorLeft: anchorRect.left,
        anchorRight: anchorRect.right,
        verticalGap,
      };
    }, { panelSelector, anchorSelector, menuSelector });
  const popoverGeometryOk = (geometry) =>
    geometry.directBody === true &&
    geometry.visible === true &&
    geometry.withinViewport === true &&
    geometry.hitInside === true &&
    geometry.horizontalOverlap === true &&
    geometry.verticalNear === true;

  const leadOff = await newThread(page);
  // Plain helpers are a legacy stored shape after P2-86: seed one while the
  // app is closed, then relaunch and drive it through the ordinary turn API.
  await closeInstance(s.app, s.proc);
  const legacy = injectLegacyHelper(dataRoot, {
    parentId: leadOff,
    title: "Capsule helper",
    isInPanel: false,
  });
  const spawned = { id: legacy.id };
  s = await launchApp({ TIVANO_MOCK_TICK_MS: "1000" }, "offhelper-legacy-helper");
  instances.push(s);
  page = await s.app.firstWindow();
  await page.waitForSelector(".sidebar-head", { timeout: 15000 });
  await page.evaluate(
    (threadId) => window.tivano.invoke("turns:send", { threadId, text: "hold [mock:approval]" }),
    spawned.id,
  );
  await page.waitForSelector(".helper-working-btn", { timeout: 12000 });
  const capsuleAttrs = await page.locator(".helper-working-btn").evaluate((el) => ({
    valueText: el.getAttribute("aria-valuetext"),
    disabled: el.disabled,
    capsuleClass: el.parentElement?.className ?? "",
  }));
  verify(
    "P40-E2E-01 Off capsule carries the frozen working value",
    capsuleAttrs.valueText === "Sub-agent working" &&
      capsuleAttrs.disabled === false &&
      capsuleAttrs.capsuleClass.split(/\s+/).includes("chrome-capsule"),
    capsuleAttrs,
  );
  await page.screenshot({ path: join(outDir, "off-helper-capsule.png") });

  await page.locator(".helper-working-btn").click();
  const sShown = await waitSnap(
    (state) =>
      state.threads.find((t) => t.id === spawned.id)?.isInPanel === true &&
      state.selectedThreadId === leadOff,
    10000,
  );
  await page.waitForSelector(
    `.chat-stack > .helper-panel .helper-timeline[data-chat-id="${spawned.id}"]`,
    { timeout: 10000 },
  );
  verify(
    "P40-E2E-02 capsule click invokes show-helper and mounts the helper panel",
    sShown.threads.find((t) => t.id === spawned.id)?.isInPanel === true,
    spawned.id,
  );

  const plainPanel = ".chat-stack > .helper-panel";
  await waitSnap(
    (state) => state.threads.find((t) => t.id === spawned.id)?.turn?.status === "waiting-approval",
    10000,
  );
  await page.locator(`${plainPanel} .helper-close`).click();
  await page.waitForSelector(plainPanel, { state: "detached", timeout: 5000 });
  const folded = await waitSnap((state) => {
    const h = state.threads.find((t) => t.id === spawned.id);
    return h?.isInPanel === false && h.turn?.status === "waiting-approval";
  }, 5000);
  const foldedHelper = folded.threads.find((t) => t.id === spawned.id);
  verify(
    "P40-E2E-07 close folds a plain helper without cancelling its turn",
    foldedHelper?.isInPanel === false && foldedHelper.turn?.status === "waiting-approval",
    { id: spawned.id, status: foldedHelper?.turn?.status },
  );

  await page.waitForSelector(".hydra-working-pill", { timeout: 8000 });
  await page.locator(".hydra-working-pill").click();
  await page.waitForSelector(plainPanel, { timeout: 8000 });
  const pillShown = await waitSnap(
    (state) => state.threads.find((t) => t.id === spawned.id)?.isInPanel === true,
    5000,
  );
  verify(
    "P40-E2E-08 timeline pill invokes show-helper for a plain helper",
    pillShown.threads.find((t) => t.id === spawned.id)?.isInPanel === true,
    spawned.id,
  );

  await page.evaluate(
    (id) => window.tivano.invoke("threads:close-helper", { id }),
    spawned.id,
  );

  await page.evaluate(() =>
    window.tivano.invoke("settings:set", { hydraAutoOpensPanels: true, hydraMaxHeads: 3 }),
  );
  const leadPop = await newThread(page);
  for (const text of ["outline warm-up one", "outline warm-up two"]) {
    await page.evaluate(
      (a) => window.tivano.invoke("turns:send", a),
      { threadId: leadPop, text },
    );
    await waitSnap(
      (state) => {
        const thread = state.threads.find((t) => t.id === leadPop);
        return thread?.messages.some((m) => m.role === "user" && m.content === text) === true &&
          thread.turn?.status === "done";
      },
      10000,
    );
  }
  await page.evaluate(
    (a) => window.tivano.invoke("turns:send", a),
    { threadId: leadPop, text: "split it up [mock:hydra-waitmany]" },
  );
  const teamPanel = ".hydra-floating-layer .hydra-float-panel[data-panel-key=hydra]";
  const popPanels = ".hydra-floating-layer .hydra-float-panel[data-popped=true]";

  await page.waitForSelector(popPanels, { timeout: 25000 });
  const popped = page.locator(popPanels).first();
  const poppedKey = await popped.getAttribute("data-panel-key");
  const poppedId = poppedKey?.startsWith("popped:") ? poppedKey.slice("popped:".length) : undefined;
  verify(
    "P40-E2E-03 independent layout auto-pops a later running head",
    typeof poppedId === "string" && poppedId.length > 0,
    poppedKey,
  );
  await page.waitForSelector(teamPanel, { timeout: 5000 });
  await page.waitForFunction(() => {
    const composer = document.querySelector(".chat > .composer");
    if (!composer) return false;
    const style = getComputedStyle(composer);
    return parseFloat(style.paddingRight) > 100 && parseFloat(style.paddingLeft) < 100;
  }, null, { timeout: 5000 });
  const popRoom = await page.evaluate(() => {
    const rect = (selector) => document.querySelector(selector)?.getBoundingClientRect();
    const panel = rect(".hydra-floating-layer .hydra-float-panel[data-popped=true]");
    const timeline = rect(".timeline-column");
    const input = rect(".chat > .composer textarea");
    const composer = document.querySelector(".chat > .composer");
    const layers = Array.from(document.querySelectorAll(".hydra-floating-layer"));
    return {
      panelCount: document.querySelectorAll(".hydra-floating-layer .hydra-float-panel").length,
      layerCount: layers.length,
      chatCount: document.querySelectorAll(".chat").length,
      rootChildCount: document.getElementById("root")?.childElementCount ?? -1,
      bodyChildCount: document.body.childElementCount,
      panelsPerLayer: layers.map((layer) => layer.querySelectorAll(":scope > .hydra-float-panel").length),
      nestedLayerCount: document.querySelectorAll(".hydra-floating-layer .hydra-floating-layer").length,
      panelLeft: panel?.left ?? -1,
      panelWidth: panel?.width ?? 0,
      timelineRight: timeline?.right ?? Number.POSITIVE_INFINITY,
      inputRight: input?.right ?? Number.POSITIVE_INFINITY,
      composerPaddingRight: composer ? getComputedStyle(composer).paddingRight : null,
    };
  });
  verify(
    "P40-E2E-14 independent pop reserves timeline and composer room",
    popRoom.panelCount >= 2 &&
      popRoom.layerCount === 1 &&
      popRoom.nestedLayerCount === 0 &&
      popRoom.panelWidth >= 300 &&
      popRoom.panelLeft >= popRoom.timelineRight + 8 &&
      popRoom.panelLeft >= popRoom.inputRight + 8,
    popRoom,
  );

  await s.app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(1600, 950);
  });
  await page.waitForFunction(() => {
    const chat = document.querySelector(".chat");
    return chat ? chat.clientWidth > 1224 : false;
  }, null, { timeout: 5000 });
  await page.waitForFunction(
    () => document.querySelectorAll(".hydra-floating-layer .hydra-float-panel[data-popped=true]").length >= 2,
    null,
    { timeout: 10000 },
  );
  const wideOrderBefore = await page.evaluate(() =>
    Array.from(document.querySelectorAll(".hydra-floating-layer .hydra-float-panel"))
      .map((panel) => panel.getAttribute("data-panel-key")),
  );
  verify(
    "P40-E2E-15 wide independent layout stacks the team and two pops in one column",
    wideOrderBefore.length >= 3 &&
      wideOrderBefore[0] === "hydra" &&
      wideOrderBefore.filter((key) => key?.startsWith("popped:")).length >= 2,
    wideOrderBefore,
  );

  const headBox = await popped.locator(".hydra-float-strip").boundingBox();
  if (!headBox) throw new Error("P40-E2E-15 missing pop drag strip");
  const keyBeforeDrag = await popped.getAttribute("data-panel-key");
  await page.mouse.move(headBox.x + headBox.width / 2, headBox.y + 12);
  await page.mouse.down();
  await page.mouse.move(headBox.x + headBox.width / 2, Math.max(24, headBox.y - 330), { steps: 12 });
  await page.mouse.up();
  await page.waitForFunction((key) => {
    const keys = Array.from(document.querySelectorAll(".hydra-floating-layer .hydra-float-panel"))
      .map((panel) => panel.getAttribute("data-panel-key"));
    return keys.indexOf(key) >= 2;
  }, keyBeforeDrag, { timeout: 5000 });
  const reordered = await page.evaluate(() => {
    const keys = Array.from(document.querySelectorAll(".hydra-floating-layer .hydra-float-panel"))
      .map((panel) => panel.getAttribute("data-panel-key"));
    const composer = document.querySelector(".chat > .composer");
    const style = composer ? getComputedStyle(composer) : null;
    return {
      keys,
      composerPaddingLeft: style?.paddingLeft ?? null,
      composerPaddingRight: style?.paddingRight ?? null,
    };
  });
  verify(
    "P40-E2E-15 dragging reorders the floating column and keeps the trailing reserve",
    reordered.keys.indexOf(keyBeforeDrag) >= 2 &&
      parseFloat(reordered.composerPaddingRight) > 100 &&
      parseFloat(reordered.composerPaddingLeft) < 100,
    reordered,
  );

  const dragCollision = await page.evaluate(() => {
    const entries = Array.from(document.querySelectorAll(".hydra-floating-layer .hydra-float-panel")).map((panel, index) => {
      const rect = panel.getBoundingClientRect();
      const action = panel.querySelector(".hydra-circle-action");
      const actionRect = action?.getBoundingClientRect();
      let actionVisible = false;
      if (action && actionRect) {
        const hit = document.elementFromPoint(
          actionRect.left + actionRect.width / 2,
          actionRect.top + actionRect.height / 2,
        );
        actionVisible = hit === action || action.contains(hit);
      }
      return {
        index,
        key: panel.getAttribute("data-panel-key"),
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        actionVisible,
      };
    });
    let overlaps = 0;
    for (const [i, a] of entries.entries()) {
      for (const b of entries.slice(i + 1)) {
        if (a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom) overlaps += 1;
      }
    }
    return {
      count: entries.length,
      entries,
      overlaps,
      allActionsVisible: entries.every((entry) => entry.actionVisible),
    };
  });
  verify(
    "P40-E2E-17 stacked floating cards stay separated with their controls reachable",
    dragCollision.count >= 3 && dragCollision.overlaps === 0 && dragCollision.allActionsVisible,
    dragCollision,
  );

  await s.app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(760, 850);
  });
  await page.waitForFunction(() => {
    const composer = document.querySelector(".chat > .composer");
    if (!composer) return false;
    const style = getComputedStyle(composer);
    return parseFloat(style.paddingLeft) < 100 && parseFloat(style.paddingRight) < 100;
  }, null, { timeout: 8000 });
  const narrowRoom = await page.evaluate(() => {
    const panels = Array.from(document.querySelectorAll(".hydra-floating-layer .hydra-float-panel"));
    const first = panels[0]?.getBoundingClientRect();
    const composer = document.querySelector(".chat > .composer");
    const composerRect = composer?.getBoundingClientRect();
    const composerStyle = composer ? getComputedStyle(composer) : null;
    return {
      keys: panels.map((panel) => panel.getAttribute("data-panel-key")),
      panelBottom: first?.bottom ?? Number.POSITIVE_INFINITY,
      composerTop: composerRect?.top ?? -1,
      composerPaddingLeft: composerStyle?.paddingLeft ?? null,
      composerPaddingRight: composerStyle?.paddingRight ?? null,
    };
  });
  verify(
    "P40-E2E-16 narrowing lifts the floating column above the composer and drops the reserve",
    narrowRoom.keys.length >= 2 &&
      narrowRoom.panelBottom + 1 <= narrowRoom.composerTop &&
      parseFloat(narrowRoom.composerPaddingRight) < 100 &&
      parseFloat(narrowRoom.composerPaddingLeft) < 100,
    narrowRoom,
  );

  await s.app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(1600, 950);
  });
  await page.waitForFunction(() => {
    const composer = document.querySelector(".chat > .composer");
    if (!composer) return false;
    const style = getComputedStyle(composer);
    return parseFloat(style.paddingLeft) < 100 && parseFloat(style.paddingRight) > 100;
  }, null, { timeout: 8000 });
  await page.waitForFunction(
    () => document.querySelectorAll(".hydra-floating-layer .hydra-float-panel[data-popped=true]").length >= 2,
    null,
    { timeout: 8000 },
  );
  const restoredRoom = await page.evaluate(() => {
    const panels = Array.from(document.querySelectorAll(".hydra-floating-layer .hydra-float-panel"));
    const composer = document.querySelector(".chat > .composer");
    const composerStyle = composer ? getComputedStyle(composer) : null;
    return {
      keys: panels.map((panel) => panel.getAttribute("data-panel-key")),
      popCount: panels.filter((panel) => panel.getAttribute("data-popped") === "true").length,
      composerPaddingLeft: composerStyle?.paddingLeft ?? null,
      composerPaddingRight: composerStyle?.paddingRight ?? null,
    };
  });
  verify(
    "P40-E2E-18 widening restores the beside-composer floating column",
    restoredRoom.popCount >= 2 &&
      parseFloat(restoredRoom.composerPaddingRight) > 100 &&
      parseFloat(restoredRoom.composerPaddingLeft) < 100,
    restoredRoom,
  );

  await page.locator(".chat > .composer textarea").fill("/");
  await page.waitForSelector(".suggest-menu", { timeout: 5000 });
  const suggestRoom = await page.evaluate(() => {
    const rectOf = (el) => el?.getBoundingClientRect();
    const panel = rectOf(document.querySelector(".hydra-floating-layer .hydra-float-panel[data-popped=true]"));
    const menu = rectOf(document.querySelector(".suggest-menu"));
    const input = rectOf(document.querySelector(".chat > .composer textarea"));
    return {
      menuRight: menu?.right ?? Number.POSITIVE_INFINITY,
      inputRight: input?.right ?? Number.POSITIVE_INFINITY,
      panelLeft: panel?.left ?? -1,
      overlapsPanel: !!menu && !!panel && menu.left < panel.right && panel.left < menu.right,
    };
  });
  verify(
    "P40-E2E-19 composer suggestions follow the trailing panel reserve",
    suggestRoom.inputRight + 1 <= suggestRoom.panelLeft &&
      suggestRoom.menuRight + 1 <= suggestRoom.panelLeft &&
      !suggestRoom.overlapsPanel,
    suggestRoom,
  );
  await page.locator(".chat > .composer textarea").fill("");

  const popIds = await page.evaluate(() =>
    Array.from(document.querySelectorAll(".hydra-floating-layer .hydra-float-panel[data-popped=true]"))
      .map((panel) => panel.getAttribute("data-panel-key")?.slice("popped:".length))
      .filter(Boolean),
  );
  const otherPopId = popIds.find((id) => id !== poppedId);
  if (!otherPopId) throw new Error("P40-E2E-20 missing second pop");
  await page.evaluate((id) => {
    const panel = Array.from(document.querySelectorAll(".hydra-floating-layer .hydra-float-panel[data-popped=true]"))
      .find((el) => el.getAttribute("data-panel-key") === "popped:" + id);
    panel?.querySelector(".hydra-circle-action")?.click();
  }, otherPopId);
  await page.waitForFunction(
    () => document.querySelectorAll(".hydra-floating-layer .hydra-float-panel[data-popped=true]").length === 1,
    null,
    { timeout: 5000 },
  );

  await s.app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(760, 850);
  });
  await page.waitForFunction(() => {
    const composer = document.querySelector(".chat > .composer");
    if (!composer) return false;
    const style = getComputedStyle(composer);
    return parseFloat(style.paddingLeft) < 100 && parseFloat(style.paddingRight) < 100;
  }, null, { timeout: 5000 });
  const narrowHeadBox = await page.locator(".hydra-floating-layer .hydra-float-panel[data-popped=true] .hydra-float-strip").first().boundingBox();
  if (!narrowHeadBox) throw new Error("P40-E2E-20 missing narrow pop drag strip");
  await page.mouse.move(narrowHeadBox.x + narrowHeadBox.width / 2, narrowHeadBox.y + 12);
  await page.mouse.down();
  await page.mouse.move(
    narrowHeadBox.x + narrowHeadBox.width / 2,
    Math.min(830, narrowHeadBox.y + 430),
    { steps: 12 },
  );
  await page.mouse.up();
  await page.waitForFunction((id) => {
    const keys = Array.from(document.querySelectorAll(".hydra-floating-layer .hydra-float-panel"))
      .map((panel) => panel.getAttribute("data-panel-key"));
    return keys[0] === "popped:" + id;
  }, poppedId, { timeout: 5000 });
  const narrowRecovery = await page.evaluate((id) => {
    const panels = Array.from(document.querySelectorAll(".hydra-floating-layer .hydra-float-panel"));
    const panel = panels.find((el) => el.getAttribute("data-panel-key") === "popped:" + id);
    const rect = panel?.getBoundingClientRect();
    const wrap = document.querySelector(".timeline-wrap");
    const composer = document.querySelector(".chat > .composer");
    const composerRect = composer?.getBoundingClientRect();
    const composerStyle = composer ? getComputedStyle(composer) : null;
    return {
      keys: panels.map((el) => el.getAttribute("data-panel-key")),
      bottom: rect?.bottom ?? Number.POSITIVE_INFINITY,
      composerTop: composerRect?.top ?? -1,
      wrapClass: wrap?.className ?? "",
      composerPaddingLeft: composerStyle?.paddingLeft ?? null,
      composerPaddingRight: composerStyle?.paddingRight ?? null,
    };
  }, poppedId);
  verify(
    "P40-E2E-20 narrow floating cards can reorder without covering the composer",
    narrowRecovery.keys[0] === "popped:" + poppedId &&
      narrowRecovery.bottom + 1 <= narrowRecovery.composerTop &&
      parseFloat(narrowRecovery.composerPaddingLeft) < 100 &&
      parseFloat(narrowRecovery.composerPaddingRight) < 100,
    narrowRecovery,
  );
  verify(
    "P40-E2E-21 the trailing-only column never claims the minimap's leading edge",
    !narrowRecovery.wrapClass.includes("pop-reserve-left"),
    narrowRecovery,
  );

  await s.app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(1600, 950);
  });
  await page.waitForFunction(() => {
    const composer = document.querySelector(".chat > .composer");
    return composer ? parseFloat(getComputedStyle(composer).paddingRight) > 100 : false;
  }, null, { timeout: 5000 });

  await popped.locator(".hydra-circle-action").click();
  await page.waitForSelector(
    ".hydra-floating-layer .hydra-float-panel[data-panel-key='popped:" + poppedId + "']",
    { state: "detached", timeout: 5000 },
  );
  const stillRunning = await waitSnap(
    (state) => state.threads.find((t) => t.id === poppedId)?.hydraHead?.status === "running",
    5000,
  );
  verify(
    "P40-E2E-04 putting one pop back holds only that panel closed",
    stillRunning.threads.find((t) => t.id === poppedId)?.hydraHead?.status === "running",
    poppedId,
  );

  await page.locator(teamPanel).first().click({ button: "right" });
  await page.waitForSelector(".hydra-panel-menu", { timeout: 5000 });
  await page.locator('.hydra-panel-menu .chrome-popover-item:has-text("Dismiss the panel")').click();
  await page.waitForSelector(teamPanel, { state: "detached", timeout: 8000 });
  verify(
    "P40-E2E-05 team panel dismisses while sub-agents keep working",
    (await page.locator(teamPanel).count()) === 0,
  );

  await page.locator(".hydra-mark").click();
  await page.waitForSelector(teamPanel, { timeout: 8000 });
  await page.waitForSelector(
    ".hydra-floating-layer .hydra-float-panel[data-panel-key='popped:" + poppedId + "']",
    { timeout: 10000 },
  );
  verify(
    "P40-E2E-06 re-shown team panel pops the previously held head again",
    (await page.locator(".hydra-floating-layer .hydra-float-panel[data-panel-key='popped:" + poppedId + "']").count()) === 1,
    poppedId,
  );
  await page.screenshot({ path: join(outDir, "hydra-pop-reopened.png") });

  // A fresh lead proves the two panel-opening rules that SSR markup never
  // executed: the layout flip alone is inert, while a genuinely new head
  // auto-opens the team panel. The first fixture head then stays parked on
  // approval so Off still has running work to represent in the pill.
  await page.evaluate(() =>
    window.tivano.invoke("settings:set", {
      hydraAutoOpensPanels: false,
      hydraAutoPopsHeads: false,
      hydraMaxHeads: null,
    }),
  );
  const leadAuto = await newThread(page);
  await page.evaluate(
    (a) => window.tivano.invoke("turns:send", a),
    { threadId: leadAuto, text: "start one head [mock:hydra-wait]" },
  );
  const firstTeamSnap = await waitSnap((state) => {
    const leadDone = state.threads.find((t) => t.id === leadAuto)?.turn?.status === "done";
    const count = state.threads.filter((t) => t.hydraHead?.leadId === leadAuto).length;
    return leadDone && count >= 1;
  }, 25000);
  const firstHeadCount = firstTeamSnap.threads.filter((t) => t.hydraHead?.leadId === leadAuto).length;
  await page.waitForSelector(".hydra-working-pill", { timeout: 10000 });
  verify(
    "P40-E2E-09 Off keeps a new team folded into the working pill",
    (await page.locator(teamPanel).count()) === 0 &&
      (await page.locator(".hydra-working-pill").count()) === 1,
    { leadAuto, firstHeadCount },
  );

  await page.evaluate(() =>
    window.tivano.invoke("settings:set", {
      hydraAutoOpensPanels: true,
      hydraAutoPopsHeads: false,
    }),
  );
  await waitSnap((state) => state.settings?.hydraAutoOpensPanels === true, 5000);
  await page.waitForTimeout(300);
  verify(
    "P40-E2E-10 layout flip alone does not reopen the team panel",
    (await page.locator(teamPanel).count()) === 0,
    { leadAuto },
  );

  await page.evaluate(
    (a) => window.tivano.invoke("turns:send", a),
    { threadId: leadAuto, text: "send more heads [mock:hydra]" },
  );
  const grownTeamSnap = await waitSnap(
    (state) => state.threads.filter((t) => t.hydraHead?.leadId === leadAuto).length > firstHeadCount,
    25000,
  );
  await page.waitForSelector(teamPanel, { timeout: 10000 });
  verify(
    "P40-E2E-11 a genuinely new head auto-opens the team panel",
    grownTeamSnap.threads.filter((t) => t.hydraHead?.leadId === leadAuto).length > firstHeadCount,
    { before: firstHeadCount, after: grownTeamSnap.threads.filter((t) => t.hydraHead?.leadId === leadAuto).length },
  );

  await page.evaluate(() =>
    window.tivano.invoke("settings:set", { hydraAutoOpensPanels: false }),
  );
  await page.waitForSelector(teamPanel, { state: "detached", timeout: 8000 });
  await page.waitForSelector(".hydra-working-pill", { timeout: 8000 });
  verify(
    "P40-E2E-12 flipping Off folds the open team panel into the working pill",
    (await page.locator(teamPanel).count()) === 0 &&
      (await page.locator(".hydra-working-pill").count()) === 1,
    { leadAuto },
  );

  await page.locator(".hydra-working-pill").click();
  await page.waitForSelector(teamPanel, { timeout: 8000 });
  verify(
    "P40-E2E-13 timeline pill opens the hidden team panel for a head",
    (await page.locator(teamPanel).count()) === 1,
    { leadAuto },
  );
  await page.screenshot({ path: join(outDir, "hydra-pill-reopened.png") });
  await closeInstance(s.app, s.proc);

  // Composer-popover clipping is a floating-card bug, while the fused model
  // picker exists only in Codex mode. The offline Codex fixture therefore
  // emits one explicit synthetic delegation block with two sleeping heads;
  // nothing here claims real-provider evidence.
  const moduleRoot = dirname(dirname(fileURLToPath(import.meta.url)));
  const codex = await launchApp(
    {
      TIVANO_PROVIDER: "codex",
      TIVANO_CODEX_FIXTURE: join(moduleRoot, "tests", "fixtures", "codex-app-server.mjs"),
      TIVANO_CODEX_NODE: process.execPath,
    },
    "offhelper-codex-popovers",
  );
  instances.push(codex);
  const cpage = await codex.app.firstWindow();
  await cpage.waitForSelector(".sidebar-head", { timeout: 15000 });
  await cpage.evaluate(() =>
    window.tivano.invoke("settings:set", {
      language: "en",
      hasSeenHydraIntro: true,
      hydraEnabled: true,
      hydraDefaultEnabled: true,
      hydraMaxHeads: 3,
      hydraAutoOpensPanels: true,
      hydraAutoPopsHeads: true,
    }),
  );
  const leadCodex = await newThread(cpage);
  await cpage.evaluate(
    (a) => window.tivano.invoke("turns:send", a),
    { threadId: leadCodex, text: "float popovers [fixture:hydra-waitmany]" },
  );
  await waitSnapFor(
    cpage,
    (state) =>
      state.threads.filter((t) => t.hydraHead?.leadId === leadCodex).length >= 2,
    25000,
  );
  await cpage.waitForSelector(popPanels, { timeout: 10000 });
  const codexPoppedKey = await cpage.locator(popPanels).first().getAttribute("data-panel-key");
  const codexPoppedId = codexPoppedKey?.startsWith("popped:") ? codexPoppedKey.slice("popped:".length) : "";
  const cardPanelSelector = ".hydra-floating-layer .hydra-float-panel[data-panel-key='popped:" + codexPoppedId + "']";
  const cardPanel = cpage.locator(cardPanelSelector);
  verify(
    "P40-E2E-22 Codex floating card mounts the fused model picker",
    codexPoppedId.length > 0 &&
      (await cardPanel.locator(".model-effort-chip").count()) === 1,
    { codexPoppedKey, pickerCount: await cardPanel.locator(".model-effort-chip").count() },
  );

  const cardTextarea = cardPanel.locator(".composer textarea");
  await cardTextarea.fill("/");
  await cpage.waitForSelector("body > .suggest-menu", { timeout: 5000 });
  const cardSlash = await measureAnchoredPopover(
    cpage,
    cardPanelSelector,
    ".composer textarea",
    "body > .suggest-menu",
  );
  verify(
    "P40-E2E-23 typed slash suggestions portal out of a floating card and stay usable",
    popoverGeometryOk(cardSlash),
    cardSlash,
  );

  await cpage.keyboard.press("Escape");
  await cpage.waitForSelector("body > .suggest-menu", { state: "detached", timeout: 5000 });
  const cardAfterEscape = await cpage.evaluate((selector) => ({
    cardCount: document.querySelectorAll(selector).length,
    panelCount: document.querySelectorAll(".hydra-floating-layer .hydra-float-panel").length,
  }), cardPanelSelector);
  verify(
    "P40-E2E-24 Escape closes a card suggestion without dismissing the card",
    cardAfterEscape.cardCount === 1 && cardAfterEscape.panelCount >= 2,
    cardAfterEscape,
  );

  await cardTextarea.fill("@");
  await cpage.waitForSelector("body > .suggest-menu", { timeout: 5000 });
  const cardMention = await measureAnchoredPopover(
    cpage,
    cardPanelSelector,
    ".composer textarea",
    "body > .suggest-menu",
  );
  verify(
    "P40-E2E-25 typed @ mention suggestions portal out of a floating card and stay usable",
    popoverGeometryOk(cardMention),
    cardMention,
  );
  await cpage.keyboard.press("Escape");
  await cpage.waitForSelector("body > .suggest-menu", { state: "detached", timeout: 5000 });
  await cardTextarea.fill("");

  await cardPanel.locator(".ctx-add-btn").click();
  await cpage.waitForSelector("body > .ctx-add-menu", { timeout: 5000 });
  const cardContext = await measureAnchoredPopover(
    cpage,
    cardPanelSelector,
    ".ctx-add-btn",
    "body > .ctx-add-menu",
  );
  verify(
    "P40-E2E-26 the card context menu portals out and stays usable",
    popoverGeometryOk(cardContext),
    cardContext,
  );
  await cpage.keyboard.press("Escape");
  await cpage.waitForSelector("body > .ctx-add-menu", { state: "detached", timeout: 5000 });

  await cardPanel.locator(".model-effort-chip").click();
  await cpage.waitForSelector("body > .model-picker-pop", { timeout: 5000 });
  const cardModel = await measureAnchoredPopover(
    cpage,
    cardPanelSelector,
    ".model-effort-chip",
    "body > .model-picker-pop",
  );
  verify(
    "P40-E2E-27 the card model picker portals out and stays usable",
    popoverGeometryOk(cardModel),
    cardModel,
  );
  await cpage.keyboard.press("Escape");
  await cpage.waitForSelector("body > .model-picker-pop", { state: "detached", timeout: 5000 });

  await cardPanel.locator(".runtime-mode-chip").click();
  await cpage.waitForSelector("body > .runtime-mode-menu", { timeout: 5000 });
  const cardRuntime = await measureAnchoredPopover(
    cpage,
    cardPanelSelector,
    ".runtime-mode-chip",
    "body > .runtime-mode-menu",
  );
  verify(
    "P40-E2E-28 the card permissions picker portals out and stays usable",
    popoverGeometryOk(cardRuntime),
    cardRuntime,
  );
  await cpage.keyboard.press("Escape");
  await cpage.waitForSelector("body > .runtime-mode-menu", { state: "detached", timeout: 5000 });
  verify(
    "P40-E2E-29 closing every card picker leaves the floating card mounted",
    (await cardPanel.count()) === 1,
    { codexPoppedKey },
  );

  await closeInstance(codex.app, codex.proc);
}

/** Standalone runner used by `npm run test:e2e -- --only=offhelper`. */
export async function runOffHelperInteractionStandalone() {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const require = createRequire(join(root, "package.json"));
  const electronBin = require("electron");
  const outDir = resolveEvidenceDir({ explicit: process.env.E2E_EVIDENCE_DIR, sourceDir: root });
  const dataRoot = mkdtempSync(join(tmpdir(), "tivano-e2e-offhelper-data-"));
  const results = [];
  const instances = [];
  const pageErrors = [];
  const env = { ...process.env, TIVANO_MOCK_TICK_MS: "1000" };
  delete env.ELECTRON_RUN_AS_NODE;

  const check = (name, ok, detail = "") => {
    results.push({ name, ok, detail });
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
  };
  const launch = async (envOverrides = {}, label = "offhelper") => {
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
    const entry = { label, pid: proc?.pid ?? null, exited: false, outcome: "pending" };
    const attach = (p) => p.on("pageerror", (e) => pageErrors.push(e.stack || String(e)));
    app.on("window", attach);
    for (const p of app.windows()) attach(p);
    return { app, proc, ledger: entry };
  };
  const snap = (page) => page.evaluate(() => window.tivano.invoke("state:get", {}));

  let runError = null;
  try {
    await runOffHelperInteractionChecks({
      launch,
      instances,
      snap,
      check,
      closeInstance: boundedClose,
      outDir,
      dataRoot,
    });
  } catch (err) {
    runError = err;
    console.error("offhelper e2e failure:", err);
  }

  let allExited = true;
  for (const { app, proc, ledger } of instances) {
    if (!proc) {
      allExited = false;
      ledger.exited = false;
      ledger.outcome = "handle-lost";
      continue;
    }
    if (proc.exitCode === null && proc.signalCode === null) {
      const r = await boundedClose(app, proc, { closeMs: 8000, exitMs: 5000, killWaitMs: 3000 });
      ledger.exited = r.exited;
      ledger.outcome = `cleanup:${r.outcome}${r.killed ? "+killed" : ""}`;
      if (!r.exited) allExited = false;
    } else {
      ledger.exited = true;
      ledger.outcome = "exited";
    }
  }

  const failed = results.filter((r) => !r.ok);
  const success = failed.length === 0 && !runError && allExited && pageErrors.length === 0;
  writeFileSync(
    join(outDir, "offhelper-e2e-results.json"),
    JSON.stringify(
      {
        dataRoot,
        results,
        allExited,
        pageErrors,
        error: runError ? String(runError) : null,
        at: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
  if (success) rmSync(dataRoot, { recursive: true, force: true });
  else console.log(`failure evidence kept: data root ${dataRoot}`);
  console.log(`\n${results.length - failed.length}/${results.length} offhelper e2e checks passed`);
  return success ? 0 : 1;
}
