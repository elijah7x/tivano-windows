// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-11-27.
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
import { wrapChatElectronApp } from "./chatColumnScope.mjs";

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
}) {
  const verify = (name, ok, detail) => {
    check(name, ok, detail === undefined ? "" : JSON.stringify(detail));
    if (!ok) throw new Error(name);
  };
  const newThread = async (page) => {
    await page.locator('button[title="New thread"]').click();
    return (await snap(page)).selectedThreadId;
  };

  const s = await launchApp({ TIVANO_MOCK_TICK_MS: "1000" }, "offhelper-interactions");
  instances.push(s);
  const page = await s.app.firstWindow();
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
  const waitSnap = async (predicate, timeout = 25000) => {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) {
      last = await snap(page);
      if (predicate(last)) return last;
      await new Promise((r) => setTimeout(r, 60));
    }
    return last;
  };

  const leadOff = await newThread(page);
  const spawned = await page.evaluate(
    (a) => window.tivano.invoke("threads:spawn-helper", a),
    { parentId: leadOff, title: "Capsule helper", prompt: "hold [mock:approval]" },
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
      capsuleAttrs.capsuleClass === "chrome-capsule",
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
  await page.waitForSelector(".helper-pop-layer .helper-panel", { timeout: 25000 });
  const popped = page.locator(".helper-pop-layer .helper-panel").first();
  const poppedId = await popped.locator(".helper-timeline").getAttribute("data-chat-id");
  verify(
    "P40-E2E-03 independent layout auto-pops a later running head",
    typeof poppedId === "string" && poppedId.length > 0,
    poppedId,
  );
  await page.waitForFunction(() => {
    const composer = document.querySelector('.chat[data-column-active="true"] .composer');
    return composer ? parseFloat(getComputedStyle(composer).paddingRight) > 100 : false;
  }, null, { timeout: 5000 });
  const popRoom = await page.evaluate(() => {
    const chatRoot = document.querySelector('.chat[data-column-active="true"]');
    const rect = (selector) => chatRoot?.querySelector(selector)?.getBoundingClientRect();
    const panel = rect(".helper-pop-layer .helper-panel");
    const timeline = rect(".timeline");
    const input = rect(".composer textarea");
    const composer = document.querySelector('.chat[data-column-active="true"] .composer');
    return {
      panelLeft: panel?.left ?? -1,
      timelineRight: timeline?.right ?? Number.POSITIVE_INFINITY,
      inputRight: input?.right ?? Number.POSITIVE_INFINITY,
      composerPaddingRight: composer ? getComputedStyle(composer).paddingRight : null,
    };
  });
  verify(
    "P40-E2E-14 independent pop reserves timeline and composer room",
    popRoom.panelLeft >= popRoom.timelineRight + 8 &&
      popRoom.panelLeft >= popRoom.inputRight + 8,
    popRoom,
  );

  await s.app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(1600, 950);
  });
  await page.waitForFunction(() => {
    const chat = document.querySelector('.chat[data-column-active="true"]');
    return chat ? chat.clientWidth > 1224 : false;
  }, null, { timeout: 5000 });
  await page.waitForFunction(
    () => document.querySelectorAll(".helper-pop-layer .helper-panel").length >= 2,
    null,
    { timeout: 10000 },
  );
  const headBox = await popped.locator(".helper-head").boundingBox();
  if (!headBox) throw new Error("P40-E2E-15 missing pop drag head");
  await page.mouse.move(headBox.x + headBox.width / 2, headBox.y + 12);
  await page.mouse.down();
  await page.mouse.move(headBox.x - 650, headBox.y + 90, { steps: 10 });
  await page.mouse.up();
  await page.waitForFunction(() => {
    const composer = document.querySelector('.chat[data-column-active="true"] .composer');
    if (!composer) return false;
    const style = getComputedStyle(composer);
    return parseFloat(style.paddingLeft) > 100 && parseFloat(style.paddingRight) < 100;
  }, null, { timeout: 5000 });
  const draggedRoom = await page.evaluate(() => {
    const chatRoot = document.querySelector('.chat[data-column-active="true"]');
    const rect = (selector) => chatRoot?.querySelector(selector)?.getBoundingClientRect();
    const panelEl = document.querySelector(".helper-pop-layer .helper-panel");
    const panel = panelEl?.getBoundingClientRect();
    const timeline = rect(".timeline");
    const composer = document.querySelector('.chat[data-column-active="true"] .composer');
    const composerStyle = composer ? getComputedStyle(composer) : null;
    const wrap = document.querySelector('.chat[data-column-active="true"] .timeline-wrap');
    const minimap = document.querySelector('.chat[data-column-active="true"] .minimap-rail');
    return {
      corner: panelEl?.getAttribute("data-corner"),
      panelRight: panel?.right ?? Number.POSITIVE_INFINITY,
      timelineLeft: timeline?.left ?? -1,
      composerPaddingLeft: composerStyle?.paddingLeft ?? null,
      composerPaddingRight: composerStyle?.paddingRight ?? null,
      wrapClass: wrap?.className ?? "",
      minimapDisplay: minimap ? getComputedStyle(minimap).display : "missing",
    };
  });
  verify(
    "P40-E2E-15 dragged independent pop moves its side reserve and hides the minimap",
    (draggedRoom.corner === "tl" || draggedRoom.corner === "bl") &&
      draggedRoom.panelRight + 8 <= draggedRoom.timelineLeft &&
      draggedRoom.wrapClass.includes("pop-reserve-left") &&
      draggedRoom.minimapDisplay === "none",
    draggedRoom,
  );

  const lowerHeadBox = await popped.locator(".helper-head").boundingBox();
  if (!lowerHeadBox) throw new Error("P40-E2E-17 missing lower pop drag head");
  await page.mouse.move(lowerHeadBox.x + lowerHeadBox.width / 2, lowerHeadBox.y + 12);
  await page.mouse.down();
  await page.mouse.move(lowerHeadBox.x + lowerHeadBox.width / 2, lowerHeadBox.y + 520, { steps: 12 });
  await page.mouse.up();
  await page.waitForFunction((id) => {
    const panel = Array.from(document.querySelectorAll(".helper-pop-layer .helper-panel"))
      .find((el) => el.querySelector(".helper-timeline")?.getAttribute("data-chat-id") === id);
    return panel?.getAttribute("data-corner") === "bl";
  }, poppedId, { timeout: 5000 });

  const dragCollision = await page.evaluate(() => {
    const entries = Array.from(document.querySelectorAll(".helper-pop-layer .helper-panel")).map((panel, index) => {
      const rect = panel.getBoundingClientRect();
      const head = panel.querySelector(".helper-head")?.getBoundingClientRect();
      const close = panel.querySelector(".helper-close");
      const closeRect = close?.getBoundingClientRect();
      let closeVisible = false;
      if (close && closeRect) {
        const hit = document.elementFromPoint(
          closeRect.left + closeRect.width / 2,
          closeRect.top + closeRect.height / 2,
        );
        closeVisible = hit === close || close.contains(hit);
      }
      return {
        index,
        left: rect.left,
        right: rect.right,
        top: rect.top,
        headHeight: head?.height ?? 52,
        closeVisible,
      };
    });
    let minTitleDy = Number.POSITIVE_INFINITY;
    for (const [i, a] of entries.entries()) {
      for (const b of entries.slice(i + 1)) {
        const xOverlap = a.left < b.right && b.left < a.right;
        if (xOverlap) minTitleDy = Math.min(minTitleDy, Math.abs(b.top - a.top));
      }
    }
    return {
      count: entries.length,
      entries,
      minTitleDy: Number.isFinite(minTitleDy) ? minTitleDy : null,
      requiredTitleDy: Math.max(52, ...entries.map((entry) => entry.headHeight)),
      allCloseVisible: entries.every((entry) => entry.closeVisible),
    };
  });
  verify(
    "P40-E2E-17 dragged pop cannot hide another pop's controls",
    dragCollision.count >= 2 &&
      dragCollision.allCloseVisible &&
      dragCollision.minTitleDy !== null &&
      dragCollision.minTitleDy + 1 >= dragCollision.requiredTitleDy,
    dragCollision,
  );

  await s.app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(1200, 950);
  });
  await page.waitForFunction(() => {
    const panels = Array.from(document.querySelectorAll(".helper-pop-layer .helper-panel"));
    const composer = document.querySelector('.chat[data-column-active="true"] .composer');
    if (panels.length < 2 || !composer) return false;
    const style = getComputedStyle(composer);
    return panels.every((panel) => {
      const corner = panel.getAttribute("data-corner");
      return corner === "tr" || corner === "br";
    }) && parseFloat(style.paddingLeft) < 100 && parseFloat(style.paddingRight) > 100;
  }, null, { timeout: 8000 });
  const narrowRoom = await page.evaluate(() => {
    const chatRoot = document.querySelector('.chat[data-column-active="true"]');
    const rect = (selector) => chatRoot?.querySelector(selector)?.getBoundingClientRect();
    const timeline = rect(".timeline");
    const composer = document.querySelector('.chat[data-column-active="true"] .composer');
    const composerStyle = composer ? getComputedStyle(composer) : null;
    const wrap = document.querySelector('.chat[data-column-active="true"] .timeline-wrap');
    return {
      corners: Array.from(document.querySelectorAll(".helper-pop-layer .helper-panel")).map(
        (panel) => panel.getAttribute("data-corner"),
      ),
      timelineWidth: timeline?.width ?? 0,
      composerPaddingLeft: composerStyle?.paddingLeft ?? null,
      composerPaddingRight: composerStyle?.paddingRight ?? null,
      wrapClass: wrap?.className ?? "",
    };
  });
  verify(
    "P40-E2E-16 narrowing collapses split pop reserves onto one usable side",
    narrowRoom.corners.length >= 2 &&
      narrowRoom.corners.every((corner) => corner === "tr" || corner === "br") &&
      parseFloat(narrowRoom.composerPaddingRight) > 100 &&
      parseFloat(narrowRoom.composerPaddingLeft) < 100 &&
      !narrowRoom.wrapClass.includes("pop-reserve-left") &&
      narrowRoom.timelineWidth >= 360,
    narrowRoom,
  );

  await s.app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(1600, 950);
  });
  await page.waitForFunction(() => {
    const composer = document.querySelector('.chat[data-column-active="true"] .composer');
    if (!composer) return false;
    const style = getComputedStyle(composer);
    return parseFloat(style.paddingLeft) > 100 && parseFloat(style.paddingRight) < 100;
  }, null, { timeout: 8000 });
  const restoredRoom = await page.evaluate((id) => {
    const panelEl = Array.from(document.querySelectorAll(".helper-pop-layer .helper-panel"))
      .find((panel) => panel.querySelector(".helper-timeline")?.getAttribute("data-chat-id") === id);
    const composer = document.querySelector('.chat[data-column-active="true"] .composer');
    const composerStyle = composer ? getComputedStyle(composer) : null;
    return {
      found: !!panelEl,
      corner: panelEl?.getAttribute("data-corner"),
      composerPaddingLeft: composerStyle?.paddingLeft ?? null,
      composerPaddingRight: composerStyle?.paddingRight ?? null,
    };
  }, poppedId);
  verify(
    "P40-E2E-18 widening restores a dragged pop's chosen side",
    restoredRoom.found &&
      (restoredRoom.corner === "tl" || restoredRoom.corner === "bl") &&
      parseFloat(restoredRoom.composerPaddingLeft) > 100 &&
      parseFloat(restoredRoom.composerPaddingRight) < 100,
    restoredRoom,
  );

  await page.locator(".composer textarea").fill("/");
  await page.waitForSelector(".suggest-menu", { timeout: 5000 });
  const suggestRoom = await page.evaluate((id) => {
    const rectOf = (el) => el?.getBoundingClientRect();
    const panel = Array.from(document.querySelectorAll(".helper-pop-layer .helper-panel"))
      .find((el) => el.querySelector(".helper-timeline")?.getAttribute("data-chat-id") === id);
    const menu = rectOf(document.querySelector('.chat[data-column-active="true"] .suggest-menu'));
    const input = rectOf(document.querySelector('.chat[data-column-active="true"] .composer textarea'));
    const panelRect = rectOf(panel);
    return {
      menuLeft: menu?.left ?? -1,
      inputLeft: input?.left ?? Number.POSITIVE_INFINITY,
      panelRight: panelRect?.right ?? Number.POSITIVE_INFINITY,
      overlapsPanel: !!menu && !!panelRect &&
        menu.left < panelRect.right && panelRect.left < menu.right,
    };
  }, poppedId);
  verify(
    "P40-E2E-19 composer suggestions follow the leading panel reserve",
    suggestRoom.menuLeft + 1 >= suggestRoom.inputLeft &&
      suggestRoom.menuLeft >= suggestRoom.panelRight - 1 &&
      !suggestRoom.overlapsPanel,
    suggestRoom,
  );
  await page.locator(".composer textarea").fill("");

  const popIds = await page.evaluate(() =>
    Array.from(document.querySelectorAll(".helper-pop-layer .helper-panel"))
      .map((panel) => panel.querySelector(".helper-timeline")?.getAttribute("data-chat-id"))
      .filter(Boolean),
  );
  const otherPopId = popIds.find((id) => id !== poppedId);
  if (!otherPopId) throw new Error("P40-E2E-20 missing second pop");
  await page.evaluate((id) => {
    const panel = Array.from(document.querySelectorAll(".helper-pop-layer .helper-panel"))
      .find((el) => el.querySelector(".helper-timeline")?.getAttribute("data-chat-id") === id);
    panel?.querySelector(".helper-close")?.click();
  }, otherPopId);
  await page.waitForFunction(
    () => document.querySelectorAll(".helper-pop-layer .helper-panel").length === 1,
    null,
    { timeout: 5000 },
  );
  await s.app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(760, 850);
  });
  await page.waitForFunction(() => {
    const composer = document.querySelector('.chat[data-column-active="true"] .composer');
    if (!composer) return false;
    const style = getComputedStyle(composer);
    return parseFloat(style.paddingLeft) < 100 && parseFloat(style.paddingRight) < 100;
  }, null, { timeout: 5000 });
  await page.waitForFunction(
    () => document.querySelector('.chat[data-column-active="true"] .timeline-wrap')?.classList.contains("pop-reserve-left") === true,
    null,
    { timeout: 5000 },
  );
  const narrowHeadBox = await page.locator(".helper-pop-layer .helper-panel .helper-head").first().boundingBox();
  if (!narrowHeadBox) throw new Error("P40-E2E-20 missing narrow pop drag head");
  await page.mouse.move(narrowHeadBox.x + narrowHeadBox.width / 2, narrowHeadBox.y + 12);
  await page.mouse.down();
  await page.mouse.move(
    narrowHeadBox.x + narrowHeadBox.width / 2,
    Math.max(24, narrowHeadBox.y - 420),
    { steps: 12 },
  );
  await page.mouse.up();
  await page.waitForFunction((id) => {
    const panel = Array.from(document.querySelectorAll(".helper-pop-layer .helper-panel"))
      .find((el) => el.querySelector(".helper-timeline")?.getAttribute("data-chat-id") === id);
    return panel?.getAttribute("data-corner") === "tl";
  }, poppedId, { timeout: 5000 });
  const narrowRecovery = await page.evaluate((id) => {
    const panel = Array.from(document.querySelectorAll(".helper-pop-layer .helper-panel"))
      .find((el) => el.querySelector(".helper-timeline")?.getAttribute("data-chat-id") === id);
    return { id, corner: panel?.getAttribute("data-corner") };
  }, poppedId);
  verify(
    "P40-E2E-20 narrow bottom-docked pop can drag back to the top",
    narrowRecovery.corner === "tl",
    narrowRecovery,
  );

  const narrowLeading = await page.evaluate((id) => {
    const panel = Array.from(document.querySelectorAll(".helper-pop-layer .helper-panel"))
      .find((el) => el.querySelector(".helper-timeline")?.getAttribute("data-chat-id") === id);
    const wrap = document.querySelector('.chat[data-column-active="true"] .timeline-wrap');
    const minimap = document.querySelector('.chat[data-column-active="true"] .minimap-rail');
    const composer = document.querySelector('.chat[data-column-active="true"] .composer');
    const composerStyle = composer ? getComputedStyle(composer) : null;
    return {
      corner: panel?.getAttribute("data-corner"),
      wrapClass: wrap?.className ?? "",
      minimapDisplay: minimap ? getComputedStyle(minimap).display : "missing",
      composerPaddingLeft: composerStyle?.paddingLeft ?? null,
      composerPaddingRight: composerStyle?.paddingRight ?? null,
    };
  }, poppedId);
  verify(
    "P40-E2E-21 narrow leading ownership hides the minimap without a positive reserve",
    (narrowLeading.corner === "tl" || narrowLeading.corner === "bl") &&
      narrowLeading.wrapClass.includes("pop-reserve-left") &&
      narrowLeading.minimapDisplay === "none" &&
      parseFloat(narrowLeading.composerPaddingLeft) < 100 &&
      parseFloat(narrowLeading.composerPaddingRight) < 100,
    narrowLeading,
  );

  await s.app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.setContentSize(1600, 950);
  });
  await page.waitForFunction(() => {
    const composer = document.querySelector('.chat[data-column-active="true"] .composer');
    return composer ? parseFloat(getComputedStyle(composer).paddingLeft) > 100 : false;
  }, null, { timeout: 5000 });

  await popped.locator(".helper-close").click();
  await page.waitForSelector(
    `.helper-pop-layer .helper-panel .helper-timeline[data-chat-id="${poppedId}"]`,
    { state: "detached", timeout: 5000 },
  );
  const stillRunning = await waitSnap(
    (state) => state.threads.find((t) => t.id === poppedId)?.hydraHead?.status === "running",
    5000,
  );
  verify(
    "P40-E2E-04 dismissing one pop holds only that panel closed",
    stillRunning.threads.find((t) => t.id === poppedId)?.hydraHead?.status === "running",
    poppedId,
  );

  await page.locator(".hydra-panel .hydra-title").first().click({ button: "right" });
  await page.waitForSelector(".hydra-menu", { timeout: 5000 });
  await page.locator('.hydra-menu .suggest-row:has-text("Dismiss the panel")').click();
  await page.waitForSelector(".hydra-panel", { state: "detached", timeout: 8000 });
  verify(
    "P40-E2E-05 team panel dismisses while sub-agents keep working",
    (await page.locator(".hydra-panel").count()) === 0,
  );

  await page.locator(".hydra-mark").click();
  await page.waitForSelector(".hydra-panel", { timeout: 8000 });
  await page.waitForSelector(
    `.helper-pop-layer .helper-panel .helper-timeline[data-chat-id="${poppedId}"]`,
    { timeout: 10000 },
  );
  verify(
    "P40-E2E-06 re-shown team panel pops the previously held head again",
    (await page.locator(`.helper-pop-layer .helper-panel .helper-timeline[data-chat-id="${poppedId}"]`).count()) === 1,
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
    (await page.locator(".hydra-panel").count()) === 0 &&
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
    (await page.locator(".hydra-panel").count()) === 0,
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
  await page.waitForSelector(".hydra-panel", { timeout: 10000 });
  verify(
    "P40-E2E-11 a genuinely new head auto-opens the team panel",
    grownTeamSnap.threads.filter((t) => t.hydraHead?.leadId === leadAuto).length > firstHeadCount,
    { before: firstHeadCount, after: grownTeamSnap.threads.filter((t) => t.hydraHead?.leadId === leadAuto).length },
  );

  await page.evaluate(() =>
    window.tivano.invoke("settings:set", { hydraAutoOpensPanels: false }),
  );
  await page.waitForSelector(".hydra-panel", { state: "detached", timeout: 8000 });
  await page.waitForSelector(".hydra-working-pill", { timeout: 8000 });
  verify(
    "P40-E2E-12 flipping Off folds the open team panel into the working pill",
    (await page.locator(".hydra-panel").count()) === 0 &&
      (await page.locator(".hydra-working-pill").count()) === 1,
    { leadAuto },
  );

  await page.locator(".hydra-working-pill").click();
  await page.waitForSelector(".hydra-panel", { timeout: 8000 });
  verify(
    "P40-E2E-13 timeline pill opens the hidden team panel for a head",
    (await page.locator(".hydra-panel").count()) === 1,
    { leadAuto },
  );
  await page.screenshot({ path: join(outDir, "hydra-pill-reopened.png") });
  await closeInstance(s.app, s.proc);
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
    const attach = (p) => p.on("pageerror", (e) => pageErrors.push(String(e)));
    app.on("window", attach);
    for (const p of app.windows()) attach(p);
    return { app: wrapChatElectronApp(app), proc, ledger: entry };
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
