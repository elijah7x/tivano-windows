// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-11-01.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// A81 frozen SidebarLayout/terminal-drawer drag e2e — real mouse drags on
// the sidebar edge (268 default, 210–440, <110 collapses, drag-back-open)
// and the terminal drawer's top edge (260 default, 140–760), with the
// persisted settings verified through the snapshot.

import { join } from "node:path";

export async function runLayoutChecks({ launch: launchApp, instances, snap, outDir, check, boundedClose }) {
  const launch = (label) => launchApp({}, label);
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
  const sidebarW = (page) =>
    page.evaluate(() => {
      const el = document.querySelector(".sidebar");
      return el ? el.getBoundingClientRect().width : null;
    });

  const s1 = await launch("layout-main");
  instances.push(s1);
  const { app, proc } = s1;
  const page = await app.firstWindow();
  await page.waitForSelector(".sidebar-head", { timeout: 15000 });
  await page.evaluate(() => window.tivano.invoke("settings:set", { language: "en" }));

  // LAY-01: frozen default — sidebar rests at 268 with a live edge strip.
  const w0 = await sidebarW(page);
  const edge = page.locator(".sidebar-edge");
  verify(
    "LAY-01 sidebar rests at the frozen 268 default",
    w0 !== null && Math.abs(w0 - 268) <= 2 && (await edge.count()) === 1,
    { w0, edges: await edge.count() },
  );

  // LAY-02: drag right +60 — live width follows and the release persists.
  const eb = await edge.boundingBox();
  await page.mouse.move(eb.x + eb.width / 2, eb.y + 200);
  await page.mouse.down();
  await page.mouse.move(eb.x + eb.width / 2 + 60, eb.y + 200, { steps: 8 });
  const wLive = await sidebarW(page);
  await page.mouse.up();
  await waitSnap(page, (s) => s.settings.sidebarWidth === 328);
  const wAfter = await sidebarW(page);
  verify(
    "LAY-02 edge drag widens and persists sidebarWidth",
    wLive !== null && Math.abs(wLive - 328) <= 3 && Math.abs(wAfter - 328) <= 3,
    { wLive, wAfter },
  );

  // LAY-03: drag below the 110 threshold — the bar collapses (session-only)
  // and the persisted width is untouched.
  const eb2 = await edge.boundingBox();
  await page.mouse.move(eb2.x + eb2.width / 2, eb2.y + 200);
  await page.mouse.down();
  await page.mouse.move(eb2.x + eb2.width / 2 - 260, eb2.y + 200, { steps: 8 });
  await page.mouse.up();
  await page.waitForSelector(".sidebar", { state: "detached", timeout: 8000 });
  const st3 = await snap(page);
  verify(
    "LAY-03 drag past 110 collapses, setting kept",
    (await sidebarW(page)) === null && st3.settings.sidebarWidth === 328,
    { collapsed: (await sidebarW(page)) === null, w: st3.settings.sidebarWidth },
  );

  // LAY-04: the collapsed edge still takes a drag — pull it open again.
  const eb3 = await edge.boundingBox();
  await page.mouse.move(eb3.x + eb3.width / 2, eb3.y + 200);
  await page.mouse.down();
  await page.mouse.move(eb3.x + eb3.width / 2 + 240, eb3.y + 200, { steps: 8 });
  await page.mouse.up();
  await page.waitForSelector(".sidebar", { timeout: 8000 });
  await waitSnap(page, (s) => s.settings.sidebarWidth === 240);
  const w4 = await sidebarW(page);
  verify(
    "LAY-04 collapsed edge drags back open",
    w4 !== null && Math.abs(w4 - 240) <= 3,
    { w4 },
  );

  // LAY-05/06: terminal drawer — top-edge drag resizes and persists.
  // The dock only renders for a selected thread.
  await page.locator('button[title="New thread"]').click();
  const termToggle = page.locator('button[title="Terminal"]');
  await termToggle.waitFor({ timeout: 8000 });
  await termToggle.click();
  await page.waitForSelector(".term-panel", { timeout: 8000 });
  const h0 = await page.evaluate(
    () => document.querySelector(".term-panel").getBoundingClientRect().height,
  );
  verify(
    "LAY-05 terminal drawer rests at the frozen 260 default",
    Math.abs(h0 - 260) <= 2,
    { h0 },
  );
  const rh = page.locator(".term-resize");
  const rb = await rh.boundingBox();
  await page.mouse.move(rb.x + rb.width / 2, rb.y + rb.height / 2);
  await page.mouse.down();
  await page.mouse.move(rb.x + rb.width / 2, rb.y + rb.height / 2 - 40, {
    steps: 8,
  });
  await page.mouse.up();
  await waitSnap(page, (s) => s.settings.terminalHeight === 300);
  const hAfter = await page.evaluate(
    () => document.querySelector(".term-panel").getBoundingClientRect().height,
  );
  verify(
    "LAY-06 top-edge drag resizes and persists terminalHeight",
    Math.abs(hAfter - 300) <= 3,
    { hAfter },
  );

  await page.screenshot({ path: `${outDir}/layout-drags.png` });
  await boundedClose(app, proc, {});

  // LAY-07: a fresh instance reads the persisted sizes back — the bar
  // reopens at 240 and the drawer at 300.
  const s2 = await launch("layout-reload");
  instances.push(s2);
  const page2 = await s2.app.firstWindow();
  await page2.waitForSelector(".sidebar-head", { timeout: 15000 });
  await waitSnap(
    page2,
    (s) => s.settings.sidebarWidth === 240 && s.settings.terminalHeight === 300,
  );
  const w7 = await sidebarW(page2);
  verify(
    "LAY-07 persisted sizes survive a restart",
    w7 !== null && Math.abs(w7 - 240) <= 3,
    { w7 },
  );

  // ---- A82 frozen AppCommands chords -------------------------------------
  // LAY-08: mod+N opens the Nth thread in sidebar (DOM) order.
  await page2.evaluate(() =>
    window.tivano.invoke("threads:create", { projectId: null }),
  );
  await page2.evaluate(() =>
    window.tivano.invoke("threads:create", { projectId: null }),
  );
  await waitSnap(page2, (s) => s.threads.length >= 3);
  const rows = await page2.evaluate(() =>
    Array.from(
      document.querySelectorAll(".thread-list .row[data-thread-id]"),
      (r) => r.dataset.threadId,
    ).filter(Boolean),
  );
  verify("LAY-08a sidebar lists at least two threads", rows.length >= 2, rows);
  await page2.keyboard.press("Meta+2");
  await waitSnap(page2, (s) => s.selectedThreadId === rows[1]);
  verify(
    "LAY-08b mod+2 selects the second sidebar thread",
    (await snap(page2)).selectedThreadId === rows[1],
    { rows },
  );
  await page2.keyboard.press("Meta+1");
  await waitSnap(page2, (s) => s.selectedThreadId === rows[0]);
  verify(
    "LAY-08c mod+1 selects the first sidebar thread",
    (await snap(page2)).selectedThreadId === rows[0],
    { rows },
  );

  // LAY-09/10: mod+= steps all three font sizes up, mod+- back down, and
  // mod+0 resets once the default show-main binding is cleared (frozen
  // shares the shadow: ⌘0 answers to whichever command keeps it).
  const fs0 = (await snap(page2)).settings.fontSizes ?? {};
  await page2.keyboard.press("Meta+Equal");
  await waitSnap(page2, (s) => s.settings.fontSizes?.ui === 15, 8000);
  const fs1 = (await snap(page2)).settings.fontSizes;
  verify(
    "LAY-09 mod+= steps every font size up",
    fs1.ui === 15 && fs1.content === 16 && fs1.code === 14,
    { fs0, fs1 },
  );
  await page2.keyboard.press("Meta+Minus");
  await waitSnap(page2, (s) => s.settings.fontSizes?.ui === 14, 8000);
  const fs2 = (await snap(page2)).settings.fontSizes;
  verify(
    "LAY-10 mod+- steps every font size back down",
    fs2.ui === 14 && fs2.content === 15 && fs2.code === 13,
    fs2,
  );

  // ---- P2-47 Weather window (Porthole / Full window / Off) + stream veil -
  // SKY-01: the non-interactive porthole sits at the top of the sidebar by default.
  await page2.waitForSelector(".skylight canvas", { timeout: 8000 });
  const porthole = await page2.evaluate(() => {
    const el = document.querySelector(".skylight");
    const head = document.querySelector(".sidebar-head");
    return {
      pointerEvents: getComputedStyle(el).pointerEvents,
      height: el.getBoundingClientRect().height,
      aboveHeader: el.getBoundingClientRect().bottom <= head.getBoundingClientRect().top,
    };
  });
  verify("SKY-01 weather porthole on top of the sidebar and non-interactive by default",
    porthole.pointerEvents === "none" && porthole.height === 64 && porthole.aboveHeader, porthole);
  // A scene is on the canvas, one canvas pixel per device pixel.
  const paintedCanvas = (selector) =>
    page2.evaluate((sel) => {
      const canvas = document.querySelector(`${sel} canvas`);
      const { data } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
      let painted = 0;
      for (let i = 3; i < data.length; i += 4) if (data[i] > 0) painted += 1;
      const box = canvas.getBoundingClientRect();
      const sharp =
        Math.abs(canvas.width - box.width * devicePixelRatio) <= 1 &&
        Math.abs(canvas.height - box.height * devicePixelRatio) <= 1;
      return { painted: painted / (canvas.width * canvas.height), sharp, width: canvas.width, height: canvas.height };
    }, selector);

  // SKY-02: a held streaming turn ([mock:mend] flushes then pauses) keeps
  // status=streaming — the fresh tail carries .md-veil while live work stays
  // calm (porthole does not show a RUN tag).
  await page2.locator(".composer textarea").fill("spin [mock:mend]");
  await page2.keyboard.press("Enter");
  let veils = 0;
  const veilDeadline = Date.now() + 9000;
  while (veils === 0 && Date.now() < veilDeadline) {
    veils = await page2.locator(".msg.assistant .md-veil").count();
    if (veils === 0) await new Promise((r) => setTimeout(r, 40));
  }
  verify("SKY-02 flushed tail carries the veil span", veils > 0, `veils=${veils}`);
  const foldWeather = (s) => {
    let failed = 0;
    let awaiting = 0;
    let done = 0;
    const approvalParents = new Set();
    const questionParents = new Set();
    for (const x of s.threads) {
      if (x.isArchived) continue;
      const pid = x.hydraHead?.leadId ?? (x.isInPanel ? x.parentThreadId : undefined);
      if (!pid) continue;
      const active = x.hydraHead ? x.hydraHead.status === "running" : true;
      if (!active) continue;
      if (x.turn?.approval?.status === "pending" || x.turn?.status === "waiting-approval")
        approvalParents.add(pid);
      if (x.turn?.question?.status === "pending") questionParents.add(pid);
    }
    for (const th of s.threads) {
      if (th.isArchived || th.hydraHead || (th.isInPanel && th.parentThreadId)) continue;
      if (
        approvalParents.has(th.id) ||
        th.turn?.approval?.status === "pending" ||
        th.turn?.status === "waiting-approval" ||
        questionParents.has(th.id) ||
        th.turn?.question?.status === "pending"
      ) {
        awaiting++;
      } else if (th.turn?.status === "running") {
        // live running work stays calm in v3.0.0 weather window
      } else if (th.hasUnread) {
        if (th.unreadStatus === "error" || th.unreadStatus === "interrupted") failed++;
        else done++;
      }
    }
    if (awaiting > 0) return "awaiting";
    if (failed > 0) return "failed";
    if (done > 0) return "done";
    return "idle";
  };
  const weatherExpected = foldWeather(await snap(page2));
  await new Promise((r) => setTimeout(r, 200));
  const weatherActual = await page2.locator(".skylight").getAttribute("data-weather");
  verify("SKY-03 porthole weather equals the v3 fold",
    weatherActual === weatherExpected, { dom: weatherActual, expected: weatherExpected });
  await page2.screenshot({ path: join(outDir, "skylight-running.png") });
  const selId = (await snap(page2)).selectedThreadId;
  await page2.evaluate(
    (id) => window.tivano.invoke("turns:cancel", { threadId: id }),
    selId,
  );
  await waitSnap(
    page2,
    (s) =>
      ["done", "cancelled", "error"].includes(
        s.threads.find((y) => y.id === selId)?.turn?.status,
      ) || s.threads.find((y) => y.id === selId)?.turn == null,
    30000,
  );
  const weatherAfter = await page2.locator(".skylight").getAttribute("data-weather");
  const portholeText = (await page2.locator(".skylight").innerText()).trim();
  verify("SKY-04 porthole remains text-free after settle",
    portholeText === "" && Boolean(weatherAfter),
    { portholeText, weatherAfter });

  // SKY-04a: a waiting turn on the selected thread brings wind to the porthole.
  await page2.locator(".composer textarea").fill("hold [mock:approval]");
  await page2.keyboard.press("Enter");
  await page2.waitForSelector(".approval", { timeout: 10000 });
  const awaitingWeather = await page2.locator(".skylight").getAttribute("data-weather");
  const portholeScene = await paintedCanvas(".skylight");
  verify("SKY-04a porthole shows awaiting wind when a chat waits on approval",
    awaitingWeather === "awaiting" && portholeScene.painted > 0.05 && portholeScene.sharp,
    { awaitingWeather, portholeScene });

  // SKY-05: Weather window Off / Full window / Porthole modes via Settings > Appearance.
  await page2.locator(".settings-corner-btn, .chat-settings-btn").click();
  await page2.waitForSelector(".weather-picker", { timeout: 8000 });
  await page2.locator('.weather-picker .chrome-visual-tile[data-weather-mode="off"]').click();
  await waitSnap(page2, (s) => s.settings.weatherWindowMode === "off");
  await page2.waitForSelector(".skylight", { state: "detached", timeout: 8000 });
  verify("SKY-05 Settings > Appearance Weather window Off hides porthole", true);

  await page2.locator('.weather-picker .chrome-visual-tile[data-weather-mode="full"]').click();
  await waitSnap(page2, (s) => s.settings.weatherWindowMode === "full");
  await page2.waitForSelector(".skylight", { state: "detached", timeout: 8000 });
  // Close Settings so the app is unpaused and the Full window overlay renders.
  await page2.locator(".settings-back-row").click();
  await page2.waitForSelector(".settings-modal", { state: "detached", timeout: 5000 });
  await page2.waitForSelector('.weather-window-layer[data-weather="awaiting"]', { timeout: 8000 });
  // The pulse fades in over 1.05 s and plays behind the sidebar and the chat.
  await new Promise((r) => setTimeout(r, 1500));
  const fullLayer = await page2.evaluate(() => {
    const el = document.querySelector(".weather-window-layer");
    const style = getComputedStyle(el);
    const above = [...document.querySelectorAll(".app > .sidebar, .app > .chat-stack")];
    return {
      pointerEvents: style.pointerEvents,
      behind: above.length === 2 && above.every((x) => Number(getComputedStyle(x).zIndex) > Number(style.zIndex)),
    };
  });
  const fullScene = await paintedCanvas(".weather-window-layer");
  verify("SKY-05a Full window draws the awaiting wind behind the window's content",
    fullLayer.pointerEvents === "none" && fullLayer.behind && fullScene.painted > 0.3 && fullScene.sharp,
    { fullLayer, fullScene });
  await page2.waitForSelector(".weather-window-layer", { state: "detached", timeout: 9000 });
  verify("SKY-05c the pulse ends by itself", true);

  await page2.locator(".settings-corner-btn, .chat-settings-btn").click();
  await page2.waitForSelector(".weather-picker", { timeout: 8000 });
  await page2.locator('.weather-picker .chrome-visual-tile[data-weather-mode="porthole"]').click();
  await waitSnap(page2, (s) => s.settings.weatherWindowMode === "porthole");
  await page2.locator(".settings-back-row").click();
  await page2.waitForSelector(".settings-modal", { state: "detached", timeout: 5000 });
  await page2.waitForSelector(".weather-window-layer", { state: "detached", timeout: 8000 });
  await page2.waitForSelector('.skylight[data-weather="awaiting"]', { timeout: 8000 });
  verify("SKY-05b Settings > Appearance Weather window Porthole restores porthole", true);

  // SKY-06: approving the viewed thread's turn brings sunlight on finish (finish-signal flash + 8s hold).
  const approvalId = (await snap(page2)).threads.find((y) => y.id === selId)?.turn?.approval?.id;
  await page2.evaluate(
    (p) => window.tivano.invoke("approvals:resolve", p),
    { threadId: selId, approvalId, optionId: "once" },
  );
  await waitSnap(
    page2,
    (s) => s.threads.find((y) => y.id === selId)?.turn?.status === "done",
    15000,
  );
  await page2.waitForSelector('.skylight[data-weather="done"]', { timeout: 8000 });
  verify("SKY-06 porthole flashes sunlight when the viewed thread finishes", true);

  // SKY-06a: a failed turn on the viewed thread brings rain.
  await page2.locator(".composer textarea").fill("[mock:fail] boom");
  await page2.keyboard.press("Enter");
  await waitSnap(
    page2,
    (s) => s.threads.find((y) => y.id === selId)?.turn?.status === "error",
    15000,
  );
  await page2.waitForSelector('.skylight[data-weather="failed"]', { timeout: 8000 });
  verify("SKY-06a porthole flashes rain when the viewed thread fails", true);

  // SKY-07: clicking the porthole area does not create a thread (non-interactive).
  const nBefore = (await snap(page2)).threads.length;
  const box = await page2.locator(".skylight").boundingBox();
  if (box) await page2.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await new Promise((r) => setTimeout(r, 200));
  verify("SKY-07 porthole is non-interactive (no thread created on click)",
    (await snap(page2)).threads.length === nBefore, { nBefore });

  await boundedClose(s2.app, s2.proc, {});
}

// ---- v2.2.x shelved projects (frozen shelf row + popover + rename) -----
export async function runShelfChecks({ launch: launchApp, instances, snap, check, boundedClose }) {
  const launch = (label) => launchApp({}, label);
  const verify = (name, ok, detail) => {
    check(name, ok, detail === undefined ? "" : JSON.stringify(detail));
    if (!ok) throw new Error(name);
  };
  const s1 = await launch("shelf-main");
  instances.push(s1);
  const { app, proc } = s1;
  const page = await app.firstWindow();
  await page.waitForSelector(".sidebar-head", { timeout: 15000 });
  await page.evaluate(() => window.tivano.invoke("settings:set", { language: "en" }));

  // SH-01: shelving removes the project row and raises the shelf row.
  const pid = await page.evaluate(async () => {
    const r = await window.tivano.invoke("projects:create", { name: "shelf-proj" });
    return r.id;
  });
  await page.evaluate((id) => window.tivano.invoke("projects:set-shelved", { id, shelved: true }), pid);
  await page.waitForSelector(".shelf-row", { timeout: 8000 });
  const rowGone = (await page.locator(".group-row .group-name .title", { hasText: "shelf-proj" }).count()) === 0;
  const shelfTitle = await page.locator(".shelf-toggle .title").textContent();
  verify(
    "SH-01 shelved project leaves the list; shelf row carries the count",
    rowGone && shelfTitle?.includes("Shelved projects") && shelfTitle?.includes("(1)"),
    { rowGone, shelfTitle },
  );

  // SH-02: the popover lists the project and unshelves it back in place.
  await page.locator(".shelf-toggle").click();
  await page.waitForSelector(".shelf-pop .shelf-proj-name", { timeout: 8000 });
  verify(
    "SH-02 shelf popover lists the shelved project",
    (await page.locator(".shelf-proj-name").textContent()) === "shelf-proj",
  );
  await page.locator(".shelf-proj-head .icon-btn").click();
  await page.waitForSelector(".shelf-row", { state: "detached", timeout: 8000 });
  const restored = await page.locator(".group-row .group-name .title", { hasText: "shelf-proj" }).count();
  verify("SH-03 unshelve restores the project row", restored === 1, { restored });

  // SH-04: a thread created inside a shelved project wakes it (frozen rule).
  await page.evaluate((id) => window.tivano.invoke("projects:set-shelved", { id, shelved: true }), pid);
  await page.waitForSelector(".shelf-row", { timeout: 8000 });
  await page.evaluate((id) => window.tivano.invoke("threads:create", { projectId: id }), pid);
  await page.waitForSelector(".shelf-row", { state: "detached", timeout: 8000 });
  verify("SH-04 new thread in a shelved project wakes it", true);

  // SH-05: right-click rename sets a custom shelf name; empty restores.
  await page.evaluate((id) => window.tivano.invoke("projects:set-shelved", { id, shelved: true }), pid);
  await page.waitForSelector(".shelf-row", { timeout: 8000 });
  await page.locator(".shelf-row").click({ button: "right" });
  await page.waitForSelector(".shelf-rename input", { timeout: 8000 });
  await page.locator(".shelf-rename input").fill("On hold");
  await page.locator(".shelf-rename input").press("Enter");
  const custom = await page.locator(".shelf-toggle .title").textContent();
  verify(
    "SH-05 shelf rename applies the custom name",
    custom?.includes("On hold"),
    { custom },
  );
  const persisted = await snap(page);
  verify(
    "SH-06 shelf name persists in settings",
    persisted.settings.shelvedGroupName === "On hold",
    persisted.settings.shelvedGroupName,
  );
  const renameClose = await boundedClose(app, proc, {});
  verify(
    "SH-07 shelf rename instance closes for reopen",
    renameClose.outcome === "resolved" && renameClose.exited,
    renameClose,
  );

  const s2 = await launch("shelf-reopen");
  instances.push(s2);
  const page2 = await s2.app.firstWindow();
  await page2.waitForSelector(".sidebar-head", { timeout: 15000 });
  const reopened = await snap(page2);
  const reopenedProject = reopened.projects.find((p) => p.id === pid);
  const reopenedTitle = await page2.locator(".shelf-toggle .title").textContent();
  verify(
    "SH-08 reopen keeps the shelved project and custom shelf name",
    reopenedProject?.isShelved === true &&
      typeof reopenedProject?.shelvedAt === "number" &&
      reopened.settings.shelvedGroupName === "On hold" &&
      reopenedTitle?.includes("On hold"),
    {
      isShelved: reopenedProject?.isShelved,
      shelvedAt: reopenedProject?.shelvedAt,
      shelvedGroupName: reopened.settings.shelvedGroupName,
      reopenedTitle,
    },
  );

  // Empty rename restores the default label.
  await page2.locator(".shelf-row").click({ button: "right" });
  await page2.waitForSelector(".shelf-rename input", { timeout: 8000 });
  await page2.locator(".shelf-rename input").fill("");
  await page2.locator(".shelf-rename input").press("Enter");
  const back = await page2.locator(".shelf-toggle .title").textContent();
  verify("SH-09 empty rename restores the default label", back?.includes("Shelved projects"), { back });

  await boundedClose(s2.app, s2.proc, {});
}

// ---- session 31: P0-21 quick chat — floating panel, context, send, expand, hide -------
export async function runQuickChecks({ launch: launchApp, instances, snap, outDir, check, boundedClose }) {
  const { mkdirSync, rmSync, utimesSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const verify = (name, ok, detail) => {
    check(name, ok, detail === undefined ? "" : JSON.stringify(detail));
    if (!ok) throw new Error(name);
  };
  const downloadsDir = join(outDir, "quick-downloads");
  mkdirSync(downloadsDir, { recursive: true });
  writeFileSync(join(downloadsDir, "beta-quick-image.png"), Buffer.from([137, 80, 78, 71]));
  writeFileSync(join(downloadsDir, "alpha-quick-download.txt"), "synthetic quick download");
  writeFileSync(join(downloadsDir, "gamma-vanishing-download.txt"), "synthetic vanishing download");
  utimesSync(join(downloadsDir, "beta-quick-image.png"), new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
  utimesSync(join(downloadsDir, "alpha-quick-download.txt"), new Date("2026-01-01T00:01:00Z"), new Date("2026-01-01T00:01:00Z"));
  utimesSync(join(downloadsDir, "gamma-vanishing-download.txt"), new Date("2025-12-31T23:59:00Z"), new Date("2025-12-31T23:59:00Z"));
  const s = await launchApp({
    TIVANO_TEST_QUICK_NO_BLUR: "1",
    TIVANO_DOWNLOADS_DIR: downloadsDir,
  }, "quick-chat");
  instances.push(s);
  const { app, proc } = s;
  const page = await app.firstWindow();
  await page.waitForSelector(".sidebar-head", { timeout: 15000 });
  await page.evaluate(() => window.tivano.invoke("settings:set", { language: "en" }));
  const waitThreadCount = async (count, timeout = 10000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const state = await snap(page);
      if (state.threads.length > count) return state;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`timed out waiting for more than ${count} quick-chat threads`);
  };
  const threadsBefore = new Set(
    (await snap(page)).threads.map((t) => t.id),
  );

  // QC-01: enabling the setting lets quick:show raise a second window.
  await page.evaluate(() =>
    window.tivano.invoke("settings:set", { quickChatEnabled: true }));
  const winP = app.waitForEvent("window", { timeout: 8000 });
  await page.evaluate(() => window.tivano.invoke("quick:show", {}));
  await winP;
  const quick = app
    .windows()
    .find((w) => w.url().includes("#quick"));
  verify("QC-01 quick chat window opens over the app", !!quick, {
    windows: app.windows().length,
  });
  await quick.waitForSelector(".quick-input", { timeout: 8000 });
  const qcMetrics = await quick.evaluate(() => {
    const card = document.querySelector(".quick-root");
    const input = document.querySelector(".quick-input");
    const send = document.querySelector(".quick-send");
    const cs = card ? getComputedStyle(card) : null;
    const ins = input ? getComputedStyle(input) : null;
    const box = send?.getBoundingClientRect();
    return {
      cardWidth: card?.getBoundingClientRect().width,
      radius: cs?.borderTopLeftRadius,
      fontSize: ins?.fontSize,
      sendWidth: box?.width,
      sendHeight: box?.height,
      hasContext: !!document.querySelector(".quick-context-anchor"),
    };
  });
  verify(
    "QC-01b panel matches the frozen 640/radius-26/16pt/round-send composition",
    qcMetrics.cardWidth === 640 &&
      qcMetrics.radius === "26px" &&
      qcMetrics.fontSize === "16px" &&
      qcMetrics.sendWidth === 32 &&
      qcMetrics.sendHeight === 32 &&
      qcMetrics.hasContext,
    qcMetrics,
  );
  await quick.locator('[aria-label="Add files, chats, or skills"]').click();
  await quick.waitForSelector(".quick-context-tabs", { timeout: 5000 });
  const contextMetrics = await quick.evaluate(() => ({
    width: document.querySelector(".quick-context-menu")?.getBoundingClientRect().width,
    tabs: [...document.querySelectorAll(".quick-context-tabs button")].map((b) => b.textContent),
    search: !!document.querySelector(".quick-context-search input"),
  }));
  verify(
    "QC-01c context popover keeps the frozen 400px chest with All/Files/Chats/Skills and search",
    contextMetrics.width === 400 &&
      contextMetrics.tabs.length === 4 &&
      contextMetrics.search,
    contextMetrics,
  );
  const alphaDownload = quick.locator(".quick-context-row", { hasText: "alpha-quick-download.txt" });
  await alphaDownload.waitFor({ timeout: 5000 });
  const downloadRowMetrics = await quick.evaluate(() => {
    const row = [...document.querySelectorAll(".quick-context-row")]
      .find((el) => el.textContent?.includes("alpha-quick-download.txt"));
    return {
      section: row?.closest(".quick-context-section")?.querySelector(".quick-context-section-label")?.textContent,
      detail: row?.querySelector(".quick-context-row-detail")?.textContent,
    };
  });
  verify(
    "QC-01c2 recent downloads appear as opaque rows under Files & attachments",
    downloadRowMetrics.section === "Files & attachments" &&
      typeof downloadRowMetrics.detail === "string" &&
      downloadRowMetrics.detail.startsWith("Recent download"),
    downloadRowMetrics,
  );
  await quick.fill(".quick-context-search input", "beta-quick");
  await quick.locator(".quick-context-row", { hasText: "beta-quick-image.png" }).waitFor({ timeout: 5000 });
  const filteredDownloadRows = await quick.evaluate(() => ({
    alpha: [...document.querySelectorAll(".quick-context-row")].some((el) => el.textContent?.includes("alpha-quick-download.txt")),
    beta: [...document.querySelectorAll(".quick-context-row")].some((el) => el.textContent?.includes("beta-quick-image.png")),
  }));
  verify(
    "QC-01c3 context search filters recent downloads by name",
    !filteredDownloadRows.alpha && filteredDownloadRows.beta,
    filteredDownloadRows,
  );
  await quick.fill(".quick-context-search input", "");
  await alphaDownload.waitFor({ timeout: 5000 });
  await alphaDownload.click();
  await quick.waitForSelector(".quick-attachment-cell", { timeout: 5000 });
  const downloadChip = await quick.evaluate(() =>
    [...document.querySelectorAll(".quick-attachment-cell")].some((el) => el.getAttribute("title") === "alpha-quick-download.txt"),
  );
  verify("QC-01c4 picking a download attaches its opaque id to the quick draft", downloadChip, { downloadChip });

  await quick.locator('[aria-label="Add files, chats, or skills"]').click();
  await quick.waitForSelector(".quick-context-tabs", { timeout: 5000 });
  await quick.locator(".quick-context-row", { hasText: "/plan" }).click();
  const planVisible = await quick.evaluate(() => ({
    chip: !!document.querySelector(".quick-chip"),
    placeholder: document.querySelector(".quick-input")?.getAttribute("placeholder"),
  }));
  verify(
    "QC-01d context popover toggles the frozen plan chip and placeholder",
    planVisible.chip && planVisible.placeholder === "Describe what you want to plan",
    planVisible,
  );

  // QC-02: Return sends a new chat — a real thread+turn via the engine.
  // The synthetic attachment crosses as bytes and lands as the same kind
  // of bounded library copy as a paste/drop attachment.
  await quick.setInputFiles(".quick-file-input", {
    name: "quick-note.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("synthetic quick attachment"),
  });
  await quick.waitForSelector(".quick-attachment-cell", { timeout: 5000 });
  const attachmentMetrics = await quick.evaluate(() => {
    const thumb = document.querySelector(".quick-attachment-thumb");
    const cs = thumb ? getComputedStyle(thumb) : null;
    const box = thumb?.getBoundingClientRect();
    return {
      width: box?.width,
      height: box?.height,
      radius: cs?.borderTopLeftRadius,
    };
  });
  verify(
    "QC-01e attachments use the frozen 48px rounded thumbnail cells",
    attachmentMetrics.width === 48 &&
      attachmentMetrics.height === 48 &&
      attachmentMetrics.radius === "12px",
    attachmentMetrics,
  );
  await quick.fill(".quick-input", "quick hello");
  await quick.press(".quick-input", "Enter");
  await waitThreadCount(threadsBefore.size, 10000);
  const sentSnap = await snap(page);
  const quickThread = sentSnap.threads.find((t) => !threadsBefore.has(t.id));
  verify(
    "QC-02 Return sends it as a new chat",
    !!quickThread &&
      sentSnap.selectedThreadId === quickThread.id &&
      quickThread.interactionMode === "plan" &&
      quickThread.messages.some(
        (m) =>
          m.role === "user" &&
          m.content === "quick hello" &&
          m.attachments?.some((a) => a.name === "quick-note.txt") &&
          m.attachments?.some((a) => a.name === "alpha-quick-download.txt"),
      ),
    { id: quickThread?.id, selected: sentSnap.selectedThreadId },
  );
  // Wait for the send promise's renderer cleanup as well as the engine
  // turn: the panel hides immediately, and a draft composed before that
  // cleanup lands must not be mistaken for the submitted one.
  await quick.waitForFunction(
    () => document.querySelector(".quick-input")?.value === "" && !document.querySelector(".quick-attachment-cell"),
    null,
    { timeout: 5000 },
  );

  // QC-03: typed draft survives hide + show (the panel keeps its DOM).
  // OS-window visibility is read back through the main-owned probe —
  // playwright DOM state can't see a hidden BrowserWindow.
  await page.evaluate(() => window.tivano.invoke("quick:show", {}));
  const quick2 = app.windows().find((w) => w.url().includes("#quick"));
  await quick2.waitForSelector(".quick-input", { timeout: 8000 });

  const threadsBeforeVanishedSend = (await snap(page)).threads.length;
  await quick2.locator('[aria-label="Add files, chats, or skills"]').click();
  await quick2.waitForSelector(".quick-context-tabs", { timeout: 5000 });
  await quick2.fill(".quick-context-search input", "gamma-vanishing");
  const vanishingRow = quick2.locator(".quick-context-row", { hasText: "gamma-vanishing-download.txt" });
  await vanishingRow.waitFor({ timeout: 5000 });
  await vanishingRow.click();
  await quick2.waitForSelector(".quick-attachment-cell", { timeout: 5000 });
  rmSync(join(downloadsDir, "gamma-vanishing-download.txt"), { force: true });
  await quick2.press(".quick-input", "Enter");
  await quick2.waitForSelector(".quick-attachment-cell.failed", { timeout: 5000 });
  const vanishedSendState = await quick2.evaluate(() => ({
    notice: document.querySelector(".quick-attachment-notice")?.textContent ?? "",
    failedChips: document.querySelectorAll(".quick-attachment-cell.failed").length,
    chips: document.querySelectorAll(".quick-attachment-cell").length,
  }));
  const quickVisibleAfterFailure = await page.evaluate(() =>
    window.tivano.invoke("quick:state", {}).then((s) => s.visible));
  const threadsAfterVanishedSend = (await snap(page)).threads.length;
  verify(
    "QC-02b a vanished download stays as a marked chip and no empty thread is left",
    quickVisibleAfterFailure === true &&
      vanishedSendState.failedChips === 1 &&
      vanishedSendState.chips === 1 &&
      vanishedSendState.notice.includes("download") &&
      threadsAfterVanishedSend === threadsBeforeVanishedSend,
    { vanishedSendState, quickVisibleAfterFailure, threadsBeforeVanishedSend, threadsAfterVanishedSend },
  );
  await quick2.locator(".quick-attachment-remove").click();
  await quick2.waitForFunction(() => !document.querySelector(".quick-attachment-cell"), null, { timeout: 5000 });

  await quick2.fill(".quick-input", "draft survives");
  await quick2.press(".quick-input", "Escape");
  await page.waitForFunction(
    () => window.tivano.invoke("quick:state", {}).then((s) => s.visible === false),
    null,
    { timeout: 8000 },
  );
  await page.evaluate(() => window.tivano.invoke("quick:show", {}));
  const kept = await quick2.inputValue(".quick-input");
  verify("QC-03 Esc hides and the draft is kept", kept === "draft survives", { kept });

  const threadsBeforeOverLimit = (await snap(page)).threads.length;
  await quick2.fill(".quick-input", "x".repeat(16001));
  await quick2.press(".quick-input", "Enter");
  await quick2.waitForFunction(
    () => document.querySelector(".quick-attachment-notice")?.textContent?.includes("Messages are limited to 16000 characters"),
    null,
    { timeout: 5000 },
  );
  const overLimitState = await quick2.evaluate(() => ({
    notice: document.querySelector(".quick-attachment-notice")?.textContent ?? "",
    length: document.querySelector(".quick-input")?.value.length,
  }));
  const threadsAfterOverLimit = (await snap(page)).threads.length;
  verify(
    "QC-03b an over-limit quick draft shows a notice and is not sent",
    overLimitState.notice.includes("Messages are limited to 16000 characters") &&
      overLimitState.length === 16001 &&
      threadsAfterOverLimit === threadsBeforeOverLimit,
    { overLimitState, threadsBeforeOverLimit, threadsAfterOverLimit },
  );
  await quick2.fill(".quick-input", "draft survives");

  // QC-04: expand starts the full chat the draft belongs to and carries
  // the text into its composer on the first click.
  const expandBefore = await snap(page);
  await quick2.locator('[aria-label="Open in Tivano"]').click();
  await waitThreadCount(expandBefore.threads.length, 8000);
  await page.waitForFunction(
    () => document.querySelector(".composer textarea")?.value === "draft survives",
    null,
    { timeout: 8000 },
  );
  const expandedSnap = await snap(page);
  const expandedThread = expandedSnap.threads.find(
    (t) => !expandBefore.threads.some((x) => x.id === t.id),
  );
  const draft = await page.evaluate(
    () => document.querySelector(".composer textarea")?.value,
  );
  verify(
    "QC-04 expand carries the draft into a new full chat",
    draft === "draft survives" &&
      !!expandedThread &&
      expandedSnap.selectedThreadId === expandedThread.id &&
      expandedThread.messages.length === 0,
    { draft, id: expandedThread?.id, selected: expandedSnap.selectedThreadId },
  );
  await mkdirSync(join(outDir, "shots"), { recursive: true });
  await quick2.screenshot({ path: join(outDir, "shots", "quick-chat.png") }).catch(() => undefined);
  await page.screenshot({ path: join(outDir, "shots", "quick-expanded.png") });

  // QC-05: frozen syncQuickChatHotKey — disabling the setting itself hides
  // a visible panel while leaving the main app intact.
  await page.evaluate(() => window.tivano.invoke("quick:show", {}));
  await page.waitForFunction(
    () => window.tivano.invoke("quick:state", {}).then((s) => s.visible === true),
    null,
    { timeout: 8000 },
  );
  await page.evaluate(() =>
    window.tivano.invoke("settings:set", { quickChatEnabled: false }));
  await page.waitForFunction(
    () => window.tivano.invoke("quick:state", {}).then((s) => s.visible === false),
    null,
    { timeout: 8000 },
  );
  const hiddenState = await page.evaluate(() => window.tivano.invoke("quick:state", {}));
  verify(
    "QC-05 disable hides the panel and leaves the app intact",
    hiddenState.visible === false && !!(await page.$(".sidebar-head")),
    hiddenState,
  );

  await boundedClose(app, proc, {});

  // QC-06: real blur-hide handoff. The main quick-chat session keeps the
  // deterministic no-blur test seam because it drives two windows through
  // CDP; this separate instance does not, so a regression that focuses the
  // main window during a failed-download expand is observed as the panel
  // disappearing before its marked chip can be read.
  writeFileSync(join(downloadsDir, "gamma-vanishing-download.txt"), "synthetic vanishing download");
  const sBlur = await launchApp({
    TIVANO_DOWNLOADS_DIR: downloadsDir,
  }, "quick-chat-real-blur");
  instances.push(sBlur);
  const { app: blurApp, proc: blurProc } = sBlur;
  const blurPage = await blurApp.firstWindow();
  await blurPage.waitForSelector(".sidebar-head", { timeout: 15000 });
  await blurPage.evaluate(() =>
    window.tivano.invoke("settings:set", {
      language: "en",
      quickChatEnabled: true,
      recentDownloadsPicker: true,
    }));
  const blurWinP = blurApp.waitForEvent("window", { timeout: 8000 });
  await blurPage.evaluate(() => window.tivano.invoke("quick:show", {}));
  await blurWinP;
  const blurQuick = blurApp.windows().find((w) => w.url().includes("#quick"));
  verify("QC-06a real-blur quick chat window opens", !!blurQuick, {
    windows: blurApp.windows().length,
  });
  await blurQuick.waitForSelector(".quick-input", { timeout: 8000 });
  await blurQuick.locator('[aria-label="Add files, chats, or skills"]').click();
  await blurQuick.waitForSelector(".quick-context-tabs", { timeout: 5000 });
  await blurQuick.fill(".quick-context-search input", "gamma-vanishing");
  const blurVanishingRow = blurQuick.locator(".quick-context-row", { hasText: "gamma-vanishing-download.txt" });
  await blurVanishingRow.waitFor({ timeout: 5000 });
  await blurVanishingRow.click();
  await blurQuick.waitForSelector(".quick-attachment-cell", { timeout: 5000 });
  rmSync(join(downloadsDir, "gamma-vanishing-download.txt"), { force: true });
  await blurQuick.fill(".quick-input", "expand with a vanished download");
  await blurQuick.locator('[aria-label="Open in Tivano"]').click();
  await blurQuick.waitForSelector(".quick-attachment-cell.failed", { timeout: 5000 });
  await new Promise((resolve) => setTimeout(resolve, 750));
  const realBlurFailureState = await blurPage.evaluate(() =>
    window.tivano.invoke("quick:state", {}).then((s) => s.visible));
  const realBlurChipState = await blurQuick.evaluate(() => ({
    notice: document.querySelector(".quick-attachment-notice")?.textContent ?? "",
    failedChips: document.querySelectorAll(".quick-attachment-cell.failed").length,
  }));
  verify(
    "QC-06b failed expand keeps the panel open for its marked download chip",
    realBlurFailureState === true &&
      realBlurChipState.failedChips === 1 &&
      realBlurChipState.notice.includes("download"),
    { realBlurFailureState, realBlurChipState },
  );
  await blurPage.evaluate(() => window.tivano.invoke("window:focus", {}));
  await blurPage.waitForFunction(
    () => window.tivano.invoke("quick:state", {}).then((s) => s.visible === false),
    null,
    { timeout: 8000 },
  );
  const clickAwayQuickVisible = await blurPage.evaluate(() =>
    window.tivano.invoke("quick:state", {}).then((s) => s.visible));
  verify(
    "QC-06c an ordinary later focus of the main window still counts as click-away",
    clickAwayQuickVisible === false,
    { clickAwayQuickVisible },
  );
  await boundedClose(blurApp, blurProc, {});
}
