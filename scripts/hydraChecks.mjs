// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-21.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-27/F21 Hydra e2e — the honest catalog surface, persisted settings,
// the v3.4 settings page, per-thread defaults, runtime compatibility and IPC
// boundary discipline. Unsupported providers must stay visibly unavailable
// rather than being presented as runnable.

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { _electron as electron } from "playwright-core";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { chooseChromeSelect } from "./chromeSelectHelpers.mjs";
import { resolveEvidenceDir } from "./evidenceDir.mjs";
import { boundedClose } from "./closeBound.mjs";
import { buildPackagedHelperTestLayout } from "./packagedHelperTestLayout.mjs";

const gitConfigDir = mkdtempSync(join(tmpdir(), "tivano-e2e-gitconfig-"));
const gitConfigGlobal = join(gitConfigDir, "empty");
writeFileSync(gitConfigGlobal, "");
const GIT = process.platform === "win32" ? "git.exe" : "/usr/bin/git";
function git(cwd, args) {
  return execFileSync(GIT, args, {
    cwd,
    env: {
      PATH: process.platform === "win32" ? process.env.PATH : "/usr/bin:/bin",
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: gitConfigGlobal,
    },
    encoding: "utf8",
  });
}

export async function runHydraChecks({
  launch: launchApp,
  instances,
  snap,
  check,
  boundedClose,
  dataRoot,
  outDir,
}) {
  const launch = (label) => launchApp({}, label);
  const verify = (name, ok, detail) => {
    check(name, ok, detail === undefined ? "" : JSON.stringify(detail));
    if (!ok) throw new Error(name);
  };
  const waitIdle = (page) =>
    page.evaluate(
      () =>
        new Promise((r) => {
          requestAnimationFrame(() => requestAnimationFrame(r));
        }),
    );
  const storedSettings = () =>
    JSON.parse(readFileSync(join(dataRoot, "store.json"), "utf8")).settings;
  // The store debounces flushes (~80ms); poll the file until the predicate
  // sees the landed value rather than asserting on a stale read.
  const waitStore = async (predicate, timeout = 5000) => {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) {
      last = storedSettings();
      if (predicate(last)) return last;
      await new Promise((r) => setTimeout(r, 40));
    }
    return last;
  };
  const openSettings = async (page) => {
    await page.evaluate(() => window.tivano.invoke("settings:set", { language: "en" }));
    await page.locator(".settings-corner-btn, .chat-settings-btn").click();
    await page.waitForSelector(".settings-modal", { timeout: 10000 });
    await page.locator('[data-settings-page="hydra"]').click();
    await page.waitForSelector(".hydra-section", { timeout: 10000 });
    await waitIdle(page);
  };
  const closeSettings = async (page) => {
    await page.locator(".settings-back-row").click();
    await page.waitForSelector(".settings-modal", { state: "detached", timeout: 10000 });
  };
  const newThread = async (page) => {
    await page.locator('button[title="New thread"]').click();
    return (await snap(page)).selectedThreadId;
  };

  const s1 = await launch("hydra-main");
  instances.push(s1);
  const { app, proc } = s1;
  const page = await app.firstWindow();
  await page.waitForSelector(".sidebar-head", { timeout: 15000 });
  await page.evaluate(() => window.tivano.invoke("settings:set", { language: "en" }));

  // HY-01: the catalog reports exactly the bound provider, nothing invented.
  const cat = await page.evaluate(() => window.tivano.invoke("hydra:catalog", {}));
  verify(
    "HY-01 catalog lists only the bound provider",
    cat.providers?.length === 1 &&
      cat.providers[0].id === "mock" &&
      cat.providers[0].ready === true &&
      Array.isArray(cat.providers[0].models),
    cat.providers,
  );

  await openSettings(page);

  // HY-02: v3.4.0 page structure — the comparison guide, the three
  // configuration surfaces, execution/delegation controls, and the backed
  // independent-review surface appear in the Swift source's order.
  const pageText = await page.locator(".hydra-section").innerText();
  const sectionOrder = [
    "How the three sub-agent modes differ",
    "Same-model sub-agents",
    "Preset sub-agents",
    "Adaptive roles",
    "Execution & panels",
    "Delegation",
    "When sub-agents finish",
  ];
  const orderPositions = sectionOrder.map((x) => pageText.indexOf(x));
  verify(
    "HY-02 v3.4 settings sections appear in the frozen order",
    orderPositions.every((x) => x >= 0) &&
      orderPositions.every((x, i) => i === 0 || x > orderPositions[i - 1]),
    sectionOrder.map((x, i) => [x, orderPositions[i]]),
  );
  verify(
    "HY-02b Independent review uses checkmark.seal icon",
    (await page.locator('.hydra-section [data-icon="checkmark.seal"]').count()) === 1,
  );

  // HY-02c: the three-mode guide is an interactive local comparison. It
  // explains the modes without writing a setting, exactly as the Swift card.
  const introHead = page.locator(".subagent-intro-head");
  verify(
    "HY-02c mode guide starts collapsed",
    (await introHead.getAttribute("aria-expanded")) === "false",
  );
  await introHead.click();
  await page.waitForSelector(".subagent-intro-body", { timeout: 5000 });
  verify(
    "HY-02d mode guide shows three stops and four meters",
    (await page.locator(".subagent-intro-stops button").count()) === 3 &&
      (await page.locator(".subagent-intro-meter").count()) === 4,
  );
  await page.locator(".subagent-intro-stops button").nth(2).click();
  const adaptiveExplanation = await page.locator(".subagent-intro-explanation").textContent();
  verify(
    "HY-02e adaptive mode explanation is selectable",
    /Assigns specialized models/.test(adaptiveExplanation ?? ""),
    adaptiveExplanation,
  );
  await page.screenshot({ path: join(outDir, "96-subagent-mode-guide.png") });
  await introHead.click();
  await page.waitForSelector(".subagent-intro-body", { state: "detached", timeout: 5000 });

  // HY-03: the v3.4.0 page has no retired master switch. Its first backed
  // control lowers same-model sub-agent effort and persists both directions.
  const effortSwitch = page.locator('button[role="switch"][aria-label="Lower the default reasoning effort for sub-agents"]');
  verify("HY-03 same-model effort switch exists", (await effortSwitch.count()) === 1);
  await effortSwitch.click();
  verify(
    "HY-03 hydraTempersHeadEffort false persisted",
    (await waitStore((s) => s.hydraTempersHeadEffort === false)).hydraTempersHeadEffort === false,
  );
  await effortSwitch.click();
  verify(
    "HY-03b hydraTempersHeadEffort restored",
    (await waitStore((s) => s.hydraTempersHeadEffort === true)).hydraTempersHeadEffort === true,
  );

  // HY-04: add a combo through the v3.4 editor; it lands in the store with
  // its provider and concurrency tier. Writes are live, like the Swift page.
  await page.locator(".hydra-add-pair").click();
  await page.waitForSelector('[data-testid="hydra-pair-editor"]', { timeout: 5000 });
  await chooseChromeSelect(
    page,
    page.locator('[data-testid="hydra-pair-editor"] button[aria-label="Concurrent sub-agents"]'),
    "relaxed",
  );
  const pairStored = (await waitStore((s) =>
    (s.hydraPairs?.length ?? 0) >= 1 && s.hydraPairs[0].concurrencyTier === "relaxed",
  )).hydraPairs?.[0];
  verify(
    "HY-04 pair saved with bound provider and tier",
    pairStored?.provider === "mock" &&
      pairStored.concurrencyTier === "relaxed" &&
      pairStored.maxHeads === undefined,
    pairStored,
  );
  await page.waitForSelector(".hydra-pairs .hydra-pair", { timeout: 5000 });
  verify(
    "HY-04b pair shows in the list",
    (await page.locator(".hydra-pairs .hydra-pair").count()) === 1,
  );

  // HY-04c: the page-wide tier persists, retires any legacy numeric cap, and
  // can return to unlimited without reviving hydraMaxHeads.
  await page.locator('[data-testid="hydra-pair-editor"] .hydra-editor-actions .chrome-btn').first().click();
  await page.waitForSelector('[data-testid="hydra-pair-editor"]', { state: "detached", timeout: 5000 });
  const pageConcurrency = page.locator('.hydra-section button[aria-label="Concurrent sub-agents"]').first();
  await chooseChromeSelect(page, pageConcurrency, "conservative");
  verify(
    "HY-04c page tier persisted without legacy cap",
    (await waitStore((s) => s.hydraConcurrencyTier === "conservative")).hydraConcurrencyTier === "conservative" &&
      storedSettings().hydraMaxHeads === undefined,
    storedSettings().hydraConcurrencyTier,
  );
  await chooseChromeSelect(page, pageConcurrency, "unlimited");
  verify(
    "HY-04d page tier restored to unlimited",
    (await waitStore((s) => s.hydraConcurrencyTier === "unlimited")).hydraConcurrencyTier === "unlimited" &&
      storedSettings().hydraMaxHeads === undefined,
  );

  // HY-04e: the adaptive roster opens with the eight v3.4 core roles and the
  // frozen routing shape: role, three fixed model columns, and Other models.
  verify(
    "HY-04e adaptive roster shows the eight core roles",
    (await page.locator('[data-testid="chimera-routing-row"]').count()) === 8 &&
      (await page.locator(".chimera-routing-header .chimera-column-head").count()) === 3 &&
      ((await page.locator(".chimera-other-heading").textContent()) ?? "").trim() === "Other models",
    {
      rows: await page.locator('[data-testid="chimera-routing-row"]').count(),
      columns: await page.locator(".chimera-routing-header .chimera-column-head").count(),
    },
  );
  const autoDispatch = page.locator('button[role="switch"][aria-label="Auto-dispatch"]');
  await autoDispatch.click();
  verify(
    "HY-04f auto-dispatch persists",
    (await waitStore((s) => s.chimeraAutoDispatch === true)).chimeraAutoDispatch === true,
  );
  await autoDispatch.click();
  verify(
    "HY-04g auto-dispatch restored off",
    (await waitStore((s) => s.chimeraAutoDispatch === false)).chimeraAutoDispatch === false,
  );

  // HY-05: absent optional fields stay absent — no undefined keys serialized.
  verify(
    "HY-05 optional pair fields omitted, not undefined",
    pairStored !== undefined && !("workerModel" in pairStored) && !("name" in pairStored),
    pairStored,
  );

  // HY-06: an out-of-range legacy cap is refused at the IPC boundary — the
  // wire schema itself enforces the frozen 1..8 range for compatibility.
  const refusedCap = await page.evaluate(
    (a) =>
      window.tivano
        .invoke("settings:set", {
          hydraPairs: [{ id: a, provider: "mock", maxHeads: 42, headProfiles: [] }],
        })
        .then(() => false)
        .catch(() => true),
    pairStored.id,
  );
  verify("HY-06 out-of-range cap refused at IPC", refusedCap);
  verify(
    "HY-06b refused write left the pair untouched",
    storedSettings().hydraPairs?.[0]?.concurrencyTier === "relaxed" &&
      storedSettings().hydraPairs?.[0]?.maxHeads === undefined,
    storedSettings().hydraPairs?.[0],
  );

  // HY-07: malformed pair payloads are refused at the IPC boundary.
  const refused = await page.evaluate(() =>
    window.tivano
      .invoke("settings:set", { hydraPairs: [{ maxHeads: 4 }] })
      .then(() => false)
      .catch(() => true),
  );
  verify("HY-07 pair without provider refused by IPC validation", refused);

  // HY-07c..f: v3.4.0 HydraCookbookPanel — suggested combos that cannot
  // resolve on this mock build wait honestly under "Needs a provider".
  await page.locator(".cook-open").click();
  await page.waitForSelector(".cook-pop", { timeout: 5000 });
  const cookText = await page.locator(".cook-pop").innerText();
  verify(
    "HY-07c suggested-combos popover opens with the frozen header",
    cookText.includes("Suggested combos") &&
      cookText.includes("Add a suggested combo to your model picker."),
    cookText.slice(0, 120),
  );
  const waitCount = await page.locator(".cook-row.cook-waiting").count();
  verify(
    "HY-07d all five v3.4 recipes wait under Needs a provider",
    waitCount === 5 &&
      cookText.includes("Needs a provider") &&
      /Set up .+ to add this combo\./.test(cookText) &&
      (await page.locator(".cook-add").count()) === 0,
    { waitCount, add: await page.locator(".cook-add").count() },
  );
  await page.screenshot({ path: join(outDir, "97-pair-presets.png") });
  await page.keyboard.press("Escape");
  await page.waitForSelector(".cook-pop", { state: "detached", timeout: 5000 });
  verify("HY-07e presets popover closes on Escape", true);
  await page.locator(".cook-open").click();
  await page.waitForSelector(".cook-pop", { timeout: 5000 });
  await page.locator(".hydra-pairs-head h4").click();
  await page.waitForSelector(".cook-pop", { state: "detached", timeout: 5000 });
  verify("HY-07f presets popover closes on outside click", true);

  // A83: the remaining v3.4 execution/panels InfoHoverButton opens its
  // explainer on hover and closes a beat after the pointer leaves both.
  const marks = page.locator(".hydra-section .info-mark");
  verify(
    "HY-07g one execution/panels info mark exists",
    (await marks.count()) === 1,
    { count: await marks.count() },
  );
  await marks.first().hover();
  await page.waitForSelector(".info-pop", { timeout: 5000 });
  const headsInfo = await page.locator(".info-pop").textContent();
  verify(
    "HY-07h execution mark explains briefs and checkout copies",
    /One brief, one panel/.test(headsInfo ?? "") &&
      /own copy of the checkout/.test(headsInfo ?? ""),
    headsInfo?.slice(0, 120),
  );
  await page.screenshot({ path: join(outDir, "hydra-hover.png") });
  await page.mouse.move(40, 40);
  await page.waitForSelector(".info-pop", { state: "detached", timeout: 5000 });
  verify("HY-07i popover closes after the pointer leaves", true);
  await closeSettings(page);

  // HY-08: per-thread defaults seed from hydraDefaultEnabled + lastHydraPairId.
  const pairId = pairStored?.id ?? (storedSettings().hydraPairs?.[0]?.id);
  await page.evaluate(
    (a) => window.tivano.invoke("settings:set", a),
    { hydraDefaultEnabled: false, lastHydraPairId: pairId },
  );
  const t1 = await newThread(page);
  const s1snap = await snap(page);
  const th1 = s1snap.threads.find((t) => t.id === t1);
  verify(
    "HY-08 new thread inherits hydraDefaultEnabled=false and the last pair",
    th1?.hydraEnabled === false && th1?.hydraPairId === pairId,
    { hydraEnabled: th1?.hydraEnabled, hydraPairId: th1?.hydraPairId, pairId },
  );
  await page.evaluate(() =>
    window.tivano.invoke("settings:set", { hydraDefaultEnabled: true, lastHydraPairId: null }),
  );
  const t2 = await newThread(page);
  const th2 = (await snap(page)).threads.find((t) => t.id === t2);
  verify(
    "HY-08b default restored seeds enabled thread without a pair",
    th2?.hydraEnabled === true && th2?.hydraPairId === undefined,
    { hydraEnabled: th2?.hydraEnabled, hydraPairId: th2?.hydraPairId },
  );

  // HY-09: zh rendering — the frozen copy is translated, not left English.
  await page.evaluate(() => window.tivano.invoke("settings:set", { language: "zh-Hans" }));
  await page.locator(".settings-corner-btn, .chat-settings-btn").click();
  await page.waitForSelector(".settings-modal", { timeout: 10000 });
  await page.locator('[data-settings-page="hydra"]').click();
  await page.waitForSelector(".hydra-section", { timeout: 10000 });
  const zhNavTitle = (await page.locator('[data-settings-page="hydra"]').innerText()).trim();
  const zhText = await page.locator(".hydra-section").innerText();
  verify(
    "HY-09 zh locale renders the translated v3.4 page",
    zhNavTitle === "子代理与组合" &&
      zhText.includes("三种子代理模式有什么区别？") &&
      zhText.includes("同模型子代理") &&
      zhText.includes("模型搭配") &&
      zhText.includes("独立审查"),
    { zhNavTitle, sample: zhText.slice(0, 180) },
  );
  await page.evaluate(() => window.tivano.invoke("settings:set", { language: "en" }));
  await page.locator(".settings-back-row").click();

  await boundedClose(app, proc);

  // Runtime compatibility starts from a pre-v3.4 legacy settings file: the
  // tier key is absent, so the numeric cap below is the authoritative
  // migration/replay override rather than a stale duplicate of an explicit
  // v3.4 tier. The first instance has provably closed before this fixture
  // surgery, and all data remains inside this run's isolated root.
  const legacyDoc = JSON.parse(readFileSync(join(dataRoot, "store.json"), "utf8"));
  if (legacyDoc.settings) delete legacyDoc.settings.hydraConcurrencyTier;
  writeFileSync(join(dataRoot, "store.json"), JSON.stringify(legacyDoc));

  // ---- HY-20..: F22 runtime slice — real delegation loop over the mock
  // provider: streamed block → head spawn → batched report → stop path.
  const s2 = await launch("hydra-runtime");
  instances.push(s2);
  const page2 = await s2.app.firstWindow();
  await page2.waitForSelector(".sidebar-head", { timeout: 15000 });
  await page2.evaluate(() =>
    window.tivano.invoke("settings:set", { language: "en" }),
  );
  const waitSnap2 = async (predicate, timeout = 20000) => {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) {
      last = await snap(page2);
      if (predicate(last)) return last;
      await new Promise((r) => setTimeout(r, 80));
    }
    return last;
  };
  const teamOf = (snapState, leadId) =>
    snapState.threads
      .filter((t) => t.hydraHead?.leadId === leadId)
      .sort((a, b) => a.hydraHead.spawnedAt - b.hydraHead.spawnedAt);
  const stopFirstHeadFromRoster = async () => {
    await page2.locator(".hydra-count-capsule").click();
    await page2.waitForSelector(".hydra-heads-menu .hydra-stop", { timeout: 5000 });
    await page2.locator(".hydra-heads-menu .hydra-stop").first().click();
  };

  const leadId = await newThread(page2);
  // Observe the dot-field lifecycle before the turn starts: the working
  // dots live only while the turn runs and the head-finish sweep ~1.2s,
  // so both are recorded, not raced.
  await page2.evaluate(() => {
    window.__dots = { workSeen: false, sweepSeen: false, sweepTint: null };
    new MutationObserver(() => {
      if (document.querySelector(".composer .work-dots"))
        window.__dots.workSeen = true;
      const el = document.querySelector(".hydra-float-panel .sweep-dots");
      if (el) {
        window.__dots.sweepSeen = true;
        window.__dots.sweepTint = el.style.getPropertyValue("--sweep-tint");
      }
    }).observe(document.body, { subtree: true, childList: true });
  });
  await page2.evaluate(
    (a) => window.tivano.invoke("turns:send", a),
    { threadId: leadId, text: "split it up [mock:hydra]" },
  );
  const sSpawn = await waitSnap2(
    (s) => teamOf(s, leadId).length === 2,
  );
  const team = teamOf(sSpawn, leadId);
  verify(
    "HY-20 delegation block spawns two rostered heads",
    team.map((t) => t.hydraHead.name).join(",") === "Hank,Walter" &&
      team.every((t) => t.hydraHead.task.length > 0),
    team.map((t) => t.hydraHead.name),
  );
  const sidebarText = await page2.locator(".sidebar").textContent();
  const sidebarNested = await page2.evaluate((lead) => {
    const rows = [...document.querySelectorAll(".sidebar [data-thread-id]")];
    const ids = rows.map((row) => row.getAttribute("data-thread-id"));
    const leadIndex = ids.indexOf(lead);
    const hydraRows = rows.filter((row) => row.classList.contains("hydra-row"));
    const hydraIndexes = hydraRows.map((row) => ids.indexOf(row.getAttribute("data-thread-id")));
    return {
      count: hydraRows.length,
      contiguous: leadIndex >= 0 && hydraIndexes.every((index, offset) => index === leadIndex + offset + 1),
      text: hydraRows.map((row) => row.getAttribute("aria-label") ?? row.getAttribute("title") ?? row.textContent ?? "").join("\n"),
    };
  }, leadId);
  verify(
    "HY-21 heads nest under the lead in the sidebar",
    sidebarNested.count === 2 && sidebarNested.contiguous &&
      sidebarNested.text.includes("Draft the outline") &&
      sidebarNested.text.includes("Verify the numbers"),
    { ...sidebarNested, sidebar: sidebarText.slice(0, 160) },
  );
  await page2.waitForSelector(".hydra-float-panel", { timeout: 10000 });
  const capsuleCount = await page2.locator(".hydra-count-capsule .hydra-count-number").innerText();
  await page2.locator(".hydra-count-capsule").click();
  await page2.waitForSelector(".hydra-heads-menu", { timeout: 5000 });
  const rowCount = await page2.locator(".hydra-heads-menu .hydra-head-menu-row").count();
  const panelText = await page2.locator(".hydra-heads-menu").textContent();
  verify(
    "HY-22 lead chat shows the floating head panel and roster",
    capsuleCount === "2" && rowCount === 2 && panelText.includes("Hank") && panelText.includes("Walter"),
    { capsuleCount, rowCount },
  );
  await page2.locator(".hydra-count-capsule").click();
  // HY-22b: while the lead's turn runs the composer carries the frozen
  // working-dots field (accent dot wave along the pill's bottom) —
  // recorded by the pre-send observer.
  const dotsEarly = await page2.evaluate(() => window.__dots.workSeen);
  verify(
    "HY-22b working dots field ran while the turn ran",
    dotsEarly === true,
  );
  // Batch completes → one report turn on the lead.
  const sReport = await waitSnap2(
    (s) =>
      teamOf(s, leadId).every((t) => t.hydraHead.status === "completed") &&
      s.threads
        .find((t) => t.id === leadId)
        ?.messages.some((m) => m.content.includes("Hydra reports:")),
    30000,
  );
  const report = sReport.threads
    .find((t) => t.id === leadId)
    .messages.find((m) => m.content.includes("Hydra reports:"));
  verify(
    "HY-23 batched report names both heads and the shared checkout",
    !!report &&
      report.content.includes("Hank") &&
      report.content.includes("Walter") &&
      report.content.includes("already"),
    report?.content.slice(0, 160),
  );
  const panelDone = await page2.locator(".hydra-float-panel").textContent();
  verify("HY-24 panel marks heads done", panelDone.includes("done"), panelDone.slice(0, 120));

  // HY-24b: the head-finish sweep fired in the finishing head's persona
  // tint (Hank leads the roster), and the dots field left the composer
  // once the turn settled.
  const sweepSeen = await page2.evaluate(() => ({
    seen: window.__dots.sweepSeen === true,
    tint: window.__dots.sweepTint,
  }));
  verify(
    "HY-24b head-finish sweep fired with a persona tint",
    sweepSeen.seen && /^#[0-9a-f]{6}$/i.test(sweepSeen.tint ?? ""),
    sweepSeen,
  );
  verify(
    "HY-24c working dots left the composer when the turn settled",
    (await page2.locator(".composer .work-dots").count()) === 0,
  );
  // HY-24d: the sent delegation card carries its one-shot accent sweep
  // element (frozen DotFieldSweep on the outgoing card).
  verify(
    "HY-24d sent delegation card carries its sweep",
    (await page2.locator(".hydra-delegation.sent .sweep-dots").count()) === 1,
    await page2.locator(".hydra-delegation").count(),
  );

  // HY-23b..e: frozen HydraReportRow — the batch rides as a pill; the
  // digest popover carries one card per head (collapsed when >1).
  verify(
    "HY-23b report message carries the heads marker",
    Array.isArray(report.hydraHeads) && report.hydraHeads.length === 2,
    report.hydraHeads,
  );
  await page2.locator(".hydra-report-pill").waitFor({ timeout: 10000 });
  const pillText = await page2.locator(".hydra-report-pill").innerText();
  verify(
    "HY-23c pill summarizes who is done (no raw report text)",
    pillText.includes("Hank") && pillText.includes("Walter") &&
      pillText.includes("done") && !pillText.includes("## "),
    pillText,
  );
  await page2.locator(".hydra-report-pill").click();
  await page2.locator(".hydra-report-pop").waitFor({ timeout: 10000 });
  const popText = await page2.locator(".hydra-report-pop").innerText();
  verify(
    "HY-23d digest lists both heads with their tasks",
    popText.includes("Hank") && popText.includes("Walter"),
    popText.slice(0, 200),
  );
  const collapsedBodies = await page2.locator(".hr-card .hr-body").count();
  const cardCount = await page2.locator(".hr-card").count();
  verify(
    "HY-23e multi-head reports start collapsed to their cards",
    cardCount === 2 && collapsedBodies < cardCount,
    `${collapsedBodies}/${cardCount}`,
  );
  await page2.locator(".hr-card-head").first().click();
  await page2.waitForSelector(".hr-card .hr-body", { timeout: 8000 });
  await page2.screenshot({ path: join(outDir, "hydra-report-digest.png") });
  await page2.locator(".hydra-report-pill").click();

  // HY-25: stop a held head — the report reads stopped, never completed.
  const lead2 = await newThread(page2);
  await page2.evaluate(
    (a) => window.tivano.invoke("turns:send", a),
    { threadId: lead2, text: "go [mock:hydra-wait]" },
  );
  await waitSnap2(
    (s) =>
      teamOf(s, lead2).length === 1 &&
      s.threads.find((t) => t.hydraHead?.leadId === lead2)?.turn?.status ===
        "waiting-approval",
  );
  await stopFirstHeadFromRoster();
  const sStop = await waitSnap2(
    (s) =>
      teamOf(s, lead2)[0]?.hydraHead.status === "stopped" &&
      s.threads
        .find((t) => t.id === lead2)
        ?.messages.some((m) => m.content.includes("stopped by the user")),
  );
  verify(
    "HY-25 stopped head reports as stopped",
    teamOf(sStop, lead2)[0]?.hydraHead.status === "stopped",
    teamOf(sStop, lead2).map((t) => t.hydraHead.status),
  );

  // HY-26b: head rows carry the frozen stave progress bar — one stave
  // per tool call/reply in the head's persona tint (A72).
  const headBars = await page2.locator(".hydra-float-panel .hydra-compact .stave-bar").count();
  const headStaves = await page2
    .locator(".hydra-float-panel .hydra-compact .stave-bar svg rect.stave")
    .count();
  verify(
    "HY-26c head rows draw stave bars",
    headBars >= 1 && headStaves >= 1,
    { headBars, headStaves },
  );
  await page2.screenshot({ path: `${outDir}/hydra-staves.png` });

  // HY-27: zh locale — the panel is translated.
  await page2.evaluate(() =>
    window.tivano.invoke("settings:set", { language: "zh-Hans" }),
  );
  await page2.waitForSelector(".hydra-float-panel", { timeout: 10000 });
  await page2.locator(".hydra-count-capsule").click();
  await page2.waitForSelector(".hydra-heads-menu", { timeout: 5000 });
  const zhPanel = await page2.locator(".hydra-heads-menu").textContent();
  verify(
    "HY-27 zh panel localized",
    zhPanel.includes("子代理"),
    zhPanel.slice(0, 120),
  );
  await page2.locator(".hydra-count-capsule").click();
  await page2.evaluate(() =>
    window.tivano.invoke("settings:set", { language: "en" }),
  );

  // HY-26: after the floating finish hold expires, the frozen sidebar head
  // card is the durable route back into the head thread. This is the sidebar
  // counterpart to HydraPanel.finishHold in the macOS source.
  const stoppedHeadId = teamOf(sStop, lead2)[0]?.id;
  await page2.waitForTimeout(2400);
  verify(
    "HY-26a finished head leaves the card but stays in the sidebar",
    (await page2.locator(".hydra-float-panel").count()) === 0 &&
      (await page2.locator(`.sidebar-head-avatar[data-thread-id="${stoppedHeadId}"]`).count()) === 1,
    {
      panels: await page2.locator(".hydra-float-panel").count(),
      sidebarCards: await page2.locator(`.sidebar-head-avatar[data-thread-id="${stoppedHeadId}"]`).count(),
    },
  );
  await page2.locator(`.sidebar-head-avatar[data-thread-id="${stoppedHeadId}"]`).click();
  await page2.waitForSelector(".hydra-strip", { timeout: 10000 });
  const stripText = await page2.locator(".hydra-strip").textContent();
  verify(
    "HY-26 head view shows the banner and way back",
    stripText.includes("sub-agent") && stripText.includes("Back to lead"),
    stripText.slice(0, 120),
  );
  await page2.locator(".hydra-back").click();
  const backSnap = await waitSnap2((s) => s.ui?.selectedThreadId === lead2 || s.selectedThreadId === lead2);
  verify(
    "HY-26b back-to-lead selects the lead",
    (backSnap.selectedThreadId ?? backSnap.ui?.selectedThreadId) === lead2,
    backSnap.selectedThreadId,
  );

  // HY-26d: frozen Clear finished sub-agents — the roster menu action clears
  // the finished head immediately while its sidebar card remains durable.
  const leadClear = await newThread(page2);
  await page2.evaluate(
    (a) => window.tivano.invoke("turns:send", a),
    { threadId: leadClear, text: "go [mock:hydra-wait]" },
  );
  const sClearRun = await waitSnap2(
    (s) =>
      teamOf(s, leadClear).length === 1 &&
      teamOf(s, leadClear)[0]?.turn?.status === "waiting-approval",
  );
  const clearHeadId = teamOf(sClearRun, leadClear)[0].id;
  await page2.evaluate(
    (id) => window.tivano.invoke("hydra:stop", { threadId: id }),
    clearHeadId,
  );
  await waitSnap2(
    (s) => teamOf(s, leadClear)[0]?.hydraHead.status === "stopped",
    5000,
  );
  await page2.locator(".hydra-count-capsule").click();
  await page2.waitForSelector(".hydra-clear-finished", { timeout: 1500 });
  const clearLabel = await page2.locator(".hydra-clear-finished").innerText();
  await page2.locator(".hydra-clear-finished").click();
  const sCleared = await waitSnap2(
    (s) => teamOf(s, leadClear)[0]?.isInPanel === false,
    5000,
  );
  verify(
    "HY-26d Clear finished sub-agents clears the card but keeps the sidebar head",
    clearLabel.includes("Clear finished sub-agents") &&
      teamOf(sCleared, leadClear)[0]?.isInPanel === false &&
      (await page2.locator(".hydra-float-panel").count()) === 0 &&
      (await page2.locator(`.sidebar-head-avatar[data-thread-id="${clearHeadId}"]`).count()) === 1,
    {
      clearLabel,
      panels: await page2.locator(".hydra-float-panel").count(),
      sidebarCards: await page2.locator(`.sidebar-head-avatar[data-thread-id="${clearHeadId}"]`).count(),
    },
  );

  // HY-28: Hydra off — no heads; the refusal lands in the lead's queue.
  await page2.evaluate(() =>
    window.tivano.invoke("settings:set", { hydraEnabled: false }),
  );
  const lead3 = await newThread(page2);
  await page2.evaluate(
    (a) => window.tivano.invoke("turns:send", a),
    { threadId: lead3, text: "go [mock:hydra]" },
  );
  const sRefuse = await waitSnap2(
    (s) =>
      teamOf(s, lead3).length === 0 &&
      s.threads
        .find((t) => t.id === lead3)
        ?.messages.some((m) => m.content.includes("Hydra did not send the head")),
  );
  verify(
    "HY-28 disabled Hydra refuses, never spawns",
    teamOf(sRefuse, lead3).length === 0,
  );
  await page2.evaluate(() =>
    window.tivano.invoke("settings:set", { hydraEnabled: true }),
  );

  // ---- HY-29..: A58 pair binding — tiers pace through hydraWaiting,
  // saved profiles stay inert, a foreign heads-provider falls back with a
  // note, finished blocks mark hydra-sent, and the policy reaches the wire.

  // HY-29: page cap paces extra delegations through the waiting queue.
  await page2.evaluate(() =>
    window.tivano.invoke("settings:set", { hydraMaxHeads: 1 }),
  );
  const lead4 = await newThread(page2);
  await page2.evaluate(
    (a) => window.tivano.invoke("turns:send", a),
    { threadId: lead4, text: "go [mock:hydra-waitmany]" },
  );
  const sCap = await waitSnap2(
    (s) =>
      teamOf(s, lead4).length === 1 &&
      teamOf(s, lead4)[0]?.turn?.status === "waiting-approval",
  );
  verify(
    "HY-29 cap holds the extra delegations queued",
    teamOf(sCap, lead4).length === 1,
    teamOf(sCap, lead4).map((t) => t.hydraHead.status),
  );
  // Stopping the held head drains the queue; all three report in one batch.
  await stopFirstHeadFromRoster();
  const sDrain = await waitSnap2(
    (s) =>
      teamOf(s, lead4).length === 3 &&
      teamOf(s, lead4).every((t) => t.hydraHead.status !== "running") &&
      s.threads
        .find((t) => t.id === lead4)
        ?.messages.some((m) => m.content.includes("Part three")),
  );
  verify(
    "HY-29b queued heads drain and batch reports together",
    teamOf(sDrain, lead4).length === 3,
    teamOf(sDrain, lead4).map((t) => t.hydraHead.status),
  );
  await page2.evaluate(() =>
    window.tivano.invoke("settings:set", { hydraMaxHeads: null }),
  );

  // HY-29c: v3.4 Unlimited is genuinely uncapped — the retired synthetic
  // eight-head ceiling must not hold delegations back.
  await page2.evaluate(() =>
    window.tivano.invoke("settings:set", { hydraPairs: [], hydraConcurrencyTier: "unlimited" }),
  );
  const leadUncapped = await newThread(page2);
  await page2.evaluate(
    (a) => window.tivano.invoke("turns:send", a),
    { threadId: leadUncapped, text: "go [mock:hydra-waitmany:10]" },
  );
  const sUncapped = await waitSnap2((s) => teamOf(s, leadUncapped).length === 10, 25000);
  verify(
    "HY-29c unlimited admits more than eight heads",
    teamOf(sUncapped, leadUncapped).length === 10,
    teamOf(sUncapped, leadUncapped).length,
  );
  await stopFirstHeadFromRoster();
  await waitSnap2(
    (s) => teamOf(s, leadUncapped).every((t) => t.hydraHead.status !== "running"),
    25000,
  );

  // HY-30: a pair's conservative tier applies with no page cap set.
  const pair = {
    id: "pair-e2e-1",
    provider: "mock",
    concurrencyTier: "conservative",
    headProfiles: [],
  };
  await page2.evaluate(
    (a) => window.tivano.invoke("settings:set", a),
    { hydraPairs: [pair], lastHydraPairId: pair.id },
  );
  const lead5 = await newThread(page2);
  await page2.evaluate(
    (a) => window.tivano.invoke("turns:send", a),
    { threadId: lead5, text: "go [mock:hydra-waitmany:5]" },
  );
  const sPairCap = await waitSnap2(
    (s) =>
      teamOf(s, lead5).length === 5 &&
      s.threads
        .find((t) => t.id === lead5)
        ?.messages.some((m) =>
          m.content.includes("Queued 1 sub-agent task"),
        ),
  );
  // Only the first fixture head waits for approval; the quick middle heads can
  // finish and free slots before the fifth delegation is read. The durable
  // evidence that the conservative tier paced the batch is therefore the queue
  // notice, not a racy instantaneous team length of four.
  verify(
    "HY-30 the pair's conservative tier paces the queue",
    teamOf(sPairCap, lead5).length === 5 &&
      sPairCap.threads
        .find((t) => t.id === lead5)
        ?.messages.some((m) =>
          m.content.includes("Queued 1 sub-agent task"),
        ),
    {
      heads: teamOf(sPairCap, lead5).length,
      queuedNotice: sPairCap.threads
        .find((t) => t.id === lead5)
        ?.messages.some((m) =>
          m.content.includes("Queued 1 sub-agent task"),
        ),
    },
  );
  await stopFirstHeadFromRoster();
  await waitSnap2(
    (s) => teamOf(s, lead5).every((t) => t.hydraHead.status !== "running"),
    25000,
  );

  // HY-31: v3.4 withdraws saved purpose-tuned profiles from routing; the
  // pair's shared worker fields seed every head instead.
  const profiled = {
    id: "pair-e2e-2",
    provider: "mock",
    workerModel: "fixture-worker",
    workerEffort: "low",
    headProfiles: [
      { id: "hp-1", name: "deep", model: "fixture-deep", effort: "high" },
    ],
  };
  await page2.evaluate(
    (a) => window.tivano.invoke("settings:set", a),
    { hydraPairs: [profiled], lastHydraPairId: profiled.id },
  );
  const lead6 = await newThread(page2);
  await page2.evaluate(
    (a) => window.tivano.invoke("turns:send", a),
    { threadId: lead6, text: "go [mock:hydra-profile]" },
  );
  const sProfile = await waitSnap2((s) => teamOf(s, lead6).length === 2);
  const profileHeads = teamOf(sProfile, lead6);
  verify(
    "HY-31 withdrawn profiles stay inert and shared worker fields apply",
    profileHeads.every(
      (head) =>
        head?.hydraHead?.profile === undefined &&
        !head.title.includes("deep") &&
        head.codexModel === "fixture-worker" &&
        head.codexEffort === "low",
    ),
    profileHeads.map((head) => ({
      profile: head?.hydraHead?.profile,
      title: head?.title,
      model: head?.codexModel,
      effort: head?.codexEffort,
    })),
  );

  // HY-32: a pair sending heads elsewhere keeps them local, noted once.
  const foreign = {
    id: "pair-e2e-3",
    provider: "mock",
    workerProvider: "other-provider",
    workerModel: "foreign-model",
    headProfiles: [],
  };
  await page2.evaluate(
    (a) => window.tivano.invoke("settings:set", a),
    { hydraPairs: [foreign], lastHydraPairId: foreign.id },
  );
  const lead7 = await newThread(page2);
  await page2.evaluate(
    (a) => window.tivano.invoke("turns:send", a),
    { threadId: lead7, text: "go [mock:hydra]" },
  );
  const sFallback = await waitSnap2(
    (s) =>
      teamOf(s, lead7).length === 2 &&
      s.threads
        .find((t) => t.id === lead7)
        ?.messages.some((m) =>
          m.content.includes("is not installed on this PC"),
        ),
  );
  const fallbackMsgs = sFallback.threads
    .find((t) => t.id === lead7)
    .messages.filter((m) => m.content.includes("is not installed on this PC"));
  verify(
    "HY-32 foreign heads-provider falls back with one honest note",
    fallbackMsgs.length === 1 &&
      fallbackMsgs[0].content.includes("other-provider") &&
      teamOf(sFallback, lead7).every((t) => t.codexModel === undefined),
    fallbackMsgs.length,
  );

  // HY-33: a finished lead turn marks its block hydra-sent.
  await page2.evaluate(() =>
    window.tivano.invoke("settings:set", {
      hydraPairs: [],
      lastHydraPairId: null,
    }),
  );
  const lead8 = await newThread(page2);
  await page2.evaluate(
    (a) => window.tivano.invoke("turns:send", a),
    { threadId: lead8, text: "go [mock:hydra]" },
  );
  const sSent = await waitSnap2(
    (s) =>
      s.threads.find((t) => t.id === lead8)?.turn?.status === "done",
  );
  const sentMsg = sSent.threads
    .find((t) => t.id === lead8)
    .messages.find((m) => m.role === "assistant");
  verify(
    "HY-33 the finished block is marked hydra-sent",
    sentMsg?.content.includes("```hydra-sent") &&
      !/```hydra[ \t]*\n/.test(sentMsg?.content ?? ""),
    sentMsg?.content.slice(-80),
  );

  // HY-34: the lead policy reaches the wire on a Hydra-on turn — the
  // mock's bounded echo shows the policy's own tail.
  const lead9 = await newThread(page2);
  await page2.evaluate(
    (a) => window.tivano.invoke("turns:send", a),
    { threadId: lead9, text: "plain hello" },
  );
  const sPolicy = await waitSnap2(
    (s) =>
      s.threads.find((t) => t.id === lead9)?.turn?.status === "done",
  );
  const policyReply = sPolicy.threads
    .find((t) => t.id === lead9)
    .messages.find((m) => m.role === "assistant");
  verify(
    "HY-34 the lead policy rides the wire prompt",
    policyReply?.content.includes("settled or fixed yourself"),
    policyReply?.content.slice(0, 120),
  );

  // ---- HY-54..56: 2.2.12 — a head that cannot start ends failed with
  // a report the idle lead actually receives (frozen failHydraRoute +
  // hydraHeadFinished flush); the routing note shows once.

  // HY-54: a delegation routed to a project that is not in the sidebar —
  // the head fails at spawn, never holds a turn, and its report lands.
  const leadBad = await newThread(page2);
  await page2.evaluate(
    (a) => window.tivano.invoke("turns:send", a),
    { threadId: leadBad, text: "go [mock:hydra-badroute]" },
  );
  const sBad = await waitSnap2(
    (s) =>
      s.threads
        .find((t) => t.id === leadBad)
        ?.messages.some((m) => m.content.includes("Hydra reports:")),
    30000,
  );
  const badTeam = teamOf(sBad, leadBad);
  verify(
    "HY-54 unroutable head ends failed, report reaches the idle lead",
    badTeam.length === 1 &&
      badTeam[0].hydraHead.status === "failed" &&
      badTeam[0].turn == null &&
      (badTeam[0].hydraHead.summary ?? "").includes(
        "no project named ghost-proj",
      ),
    badTeam.map((t) => [t.hydraHead.status, t.hydraHead.summary]),
  );
  const badReport = sBad.threads
    .find((t) => t.id === leadBad)
    .messages.find((m) => m.content.includes("Hydra reports:"));
  verify(
    "HY-54b the report carries the failure explanation",
    !!badReport && badReport.content.includes("no project named ghost-proj"),
    badReport?.content.slice(0, 160),
  );
  // HY-55: the failed head's row shows in the Hydra panel.
  const badPanel = await page2.locator(".hydra-float-panel").textContent();
  verify(
    "HY-55 panel shows the failed head",
    !!badPanel &&
      badPanel.includes("failed") &&
      badPanel.includes(badTeam[0].hydraHead.name),
    badPanel?.slice(0, 160),
  );

  // The routing error is a one-time note — a later lead turn must not
  // re-show it. Wait for the report turn to settle before sending.
  await waitSnap2(
    (s) => s.threads.find((t) => t.id === leadBad)?.turn?.status === "done",
  );
  await page2.evaluate(
    (a) => window.tivano.invoke("turns:send", a),
    { threadId: leadBad, text: "thanks" },
  );
  const sAfter = await waitSnap2(
    (s) => s.threads.find((t) => t.id === leadBad)?.turn?.status === "done",
  );
  const routeNotes = sAfter.threads
    .find((t) => t.id === leadBad)
    .messages.filter(
      (m) => m.kind === "notice" && m.content.includes("no project named ghost-proj"),
    );
  verify(
    "HY-54c routing note shows once, never again per message",
    routeNotes.length === 1,
    routeNotes.length,
  );

  // HY-56: a delegation routed to a real sidebar project whose checkout
  // cannot be read (a project row with no directory bound) fails the
  // same way — failed head, explanation, delivered report.
  await page2.evaluate(() =>
    window.tivano.invoke("projects:create", { name: "ghost-checkout" }),
  );
  const leadDead = await newThread(page2);
  await page2.evaluate(
    (a) => window.tivano.invoke("turns:send", a),
    { threadId: leadDead, text: "go [mock:hydra-deadcheckout]" },
  );
  const sDead = await waitSnap2(
    (s) =>
      s.threads
        .find((t) => t.id === leadDead)
        ?.messages.some((m) => m.content.includes("Hydra reports:")),
    30000,
  );
  const deadTeam = teamOf(sDead, leadDead);
  verify(
    "HY-56 unreadable checkout ends the head failed with a report",
    deadTeam.length === 1 &&
      deadTeam[0].hydraHead.status === "failed" &&
      (deadTeam[0].hydraHead.summary ?? "").includes(
        "checkout could not be read",
      ) &&
      sDead.threads
        .find((t) => t.id === leadDead)
        .messages.some((m) => m.content.includes("checkout could not be read")),
    deadTeam.map((t) => [t.hydraHead.status, t.hydraHead.summary]),
  );

  await boundedClose(s2.app, s2.proc);

  // ---- HY-35..41: F22 isolation — own-copy heads + landing ------------
  // A REAL synthetic git repo bound as a user grant (worktreeChecks
  // pattern); the lead is a project thread so the heads get a copyable
  // checkout. Heads carry a slower tick so the copy is observable
  // mid-flight.
  const repoDir = mkdtempSync(join(tmpdir(), "tivano-e2e-hy-"));
  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.email", "e2e@example.com"]);
  git(repoDir, ["config", "user.name", "e2e"]);
  writeFileSync(join(repoDir, "base.txt"), "base\n");
  git(repoDir, ["add", "-A"]);
  git(repoDir, ["commit", "-m", "base"]);

  const hyProj = randomUUID();
  const hyDoc = JSON.parse(readFileSync(join(dataRoot, "store.json"), "utf8"));
  hyDoc.projects.push({
    id: hyProj,
    name: "hy-proj",
    createdAt: Date.now(),
    expanded: true,
    directory: realpathSync(repoDir),
  });
  writeFileSync(join(dataRoot, "store.json"), JSON.stringify(hyDoc));
  const hyGrantsPath = join(dataRoot, "workspace-grants.json");
  const hyGrants = existsSync(hyGrantsPath)
    ? JSON.parse(readFileSync(hyGrantsPath, "utf8"))
    : { version: 1, grants: {}, userGrants: {} };
  hyGrants.userGrants[hyProj] = realpathSync(repoDir);
  writeFileSync(join(dataRoot, "workspace-grants.json"), JSON.stringify(hyGrants));

  const inheritedHelperRoot = process.env.TIVANO_TEST_PACKAGED_JOB_HELPER_ROOT;
  const helperArtifacts =
    process.platform === "win32" && !inheritedHelperRoot ? buildPackagedHelperTestLayout() : null;
  const helperRoot = inheritedHelperRoot ?? helperArtifacts?.layoutRoot;
  const s3 = await launchApp(
    {
      TIVANO_MOCK_TICK_MS: "120",
      ...(helperRoot ? { TIVANO_TEST_PACKAGED_JOB_HELPER_ROOT: helperRoot } : {}),
    },
    "hydra-iso",
  );
  instances.push(s3);
  const page3 = await s3.app.firstWindow();
  await page3.waitForSelector(".sidebar-head", { timeout: 15000 });
  await page3.evaluate(() =>
    window.tivano.invoke("settings:set", { language: "en" }),
  );
  const waitSnap3 = async (predicate, timeout = 30000) => {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) {
      last = await snap(page3);
      if (predicate(last)) return last;
      await new Promise((r) => setTimeout(r, 80));
    }
    return last;
  };
  const mkLead3 = async () => {
    const t = await page3.evaluate(
      (pid) => window.tivano.invoke("threads:create", { projectId: pid }),
      hyProj,
    );
    return t.id;
  };

  await page3.evaluate(
    (a) => window.tivano.invoke("settings:set", a),
    { hydraIsolateHeads: true },
  );
  const leadIso = await mkLead3();
  await page3.evaluate(
    (a) => window.tivano.invoke("turns:send", a),
    { threadId: leadIso, text: "split it [mock:hydra-touch]" },
  );

  // HY-35: while the heads run, each is bound to an app-owned copy and
  // knows the tree it was cut from plus where its work lands.
  const sCopy = await waitSnap3(
    (s) =>
      teamOf(s, leadIso).length === 2 &&
      teamOf(s, leadIso).every(
        (t) =>
          t.worktreeDir &&
          /^[0-9a-f]{40}$/.test(t.hydraHead.baseTree ?? "") &&
          t.hydraHead.landingCheckout,
      ),
  );
  const copyTeam = teamOf(sCopy, leadIso);
  const wtRoot = join(realpathSync(dataRoot), "worktrees") + sep;
  verify(
    "HY-35 isolated heads hold app-owned copies",
    copyTeam.every(
      (t) =>
        t.worktreeDir.startsWith(wtRoot) &&
        realpathSync(t.hydraHead.landingCheckout) === realpathSync(repoDir),
    ),
    copyTeam.map((t) => t.worktreeDir),
  );

  // Batch lands: files the heads wrote in their copies appear in the
  // real checkout, the report names the landing, copies are released.
  const sLand = await waitSnap3(
    (s) =>
      teamOf(s, leadIso).every(
        (t) =>
          t.hydraHead.status === "completed" &&
          t.hydraHead.landingPending !== true,
      ) &&
      s.threads
        .find((t) => t.id === leadIso)
        ?.messages.some((m) => m.content.includes("Hydra reports:")),
  );
  const landTeam = teamOf(sLand, leadIso);
  verify(
    "HY-36 head work landed in the checkout",
    existsSync(join(repoDir, "hydra-alpha.txt")) &&
      existsSync(join(repoDir, "hydra-beta.txt")) &&
      readFileSync(join(repoDir, "hydra-alpha.txt"), "utf8").includes(
        "hydra-alpha.txt",
      ) &&
      landTeam.every(
        (t) =>
          t.hydraHead.landing &&
          t.hydraHead.landing.files.length >= 1 &&
          t.hydraHead.copyKept !== true,
      ),
    landTeam.map((t) => t.hydraHead.landing),
  );
  const repIso = sLand.threads
    .find((t) => t.id === leadIso)
    .messages.find((m) => m.content.includes("Hydra reports:"));
  verify(
    "HY-37 report names the landing and the files",
    repIso?.content.includes("Landed in your checkout") &&
      repIso?.content.includes("hydra-alpha.txt"),
    repIso?.content.slice(0, 240),
  );
  verify(
    "HY-38 copies released after landing",
    landTeam.every((t) => t.worktreeDir === undefined) &&
      copyTeam.every((t) => !existsSync(t.worktreeDir)),
    copyTeam.map((t) => t.worktreeDir),
  );

  // HY-39: an unsafe landing (checkout mid-merge) keeps the work as a
  // patch — the head's record and the report both say so honestly. Let
  // the first lead's report turn settle first: the same-checkout busy
  // gate otherwise (correctly) tries to move the next first send into an
  // auto worktree, which a mid-merge checkout cannot provide.
  await waitSnap3(
    (s) => s.threads.find((t) => t.id === leadIso)?.turn?.status === "done",
  );
  rmSync(join(repoDir, "hydra-alpha.txt"), { force: true });
  rmSync(join(repoDir, "hydra-beta.txt"), { force: true });
  writeFileSync(
    join(repoDir, ".git", "MERGE_HEAD"),
    git(repoDir, ["rev-parse", "HEAD"]),
  );
  const leadPatch = await mkLead3();
  await page3.evaluate(
    (a) => window.tivano.invoke("turns:send", a),
    { threadId: leadPatch, text: "again [mock:hydra-touch]" },
  );
  const sPatch = await waitSnap3(
    (s) =>
      teamOf(s, leadPatch).length === 2 &&
      teamOf(s, leadPatch).every(
        (t) =>
          t.hydraHead.status === "completed" &&
          t.hydraHead.landingPending !== true,
      ) &&
      s.threads
        .find((t) => t.id === leadPatch)
        ?.messages.some((m) => m.content.includes("Hydra reports:")),
  );
  const patchTeam = teamOf(sPatch, leadPatch);
  const repPatch = sPatch.threads
    .find((t) => t.id === leadPatch)
    .messages.find((m) => m.content.includes("Hydra reports:"));
  verify(
    "HY-39 blocked landing keeps a patch and reports it",
    patchTeam.every(
      (t) =>
        t.hydraHead.landing?.patchPath &&
        existsSync(t.hydraHead.landing.patchPath),
    ) &&
      !existsSync(join(repoDir, "hydra-alpha.txt")) &&
      repPatch?.content.includes("patch is at"),
    patchTeam.map((t) => t.hydraHead.landing),
  );
  // The panel's landing badge says "patch kept" for these heads.
  await page3.evaluate(
    (a) => window.tivano.invoke("threads:select", a),
    { id: leadPatch },
  );
  await page3.waitForSelector(".hydra-float-panel .hydra-land", { timeout: 10000 });
  const landBadges = await page3
    .locator(".hydra-float-panel .hydra-land")
    .allTextContents();
  verify(
    "HY-40 panel exposes the kept-patch state",
    landBadges.some((x) => x.includes("patch kept")),
    landBadges,
  );
  rmSync(join(repoDir, ".git", "MERGE_HEAD"), { force: true });

  // HY-41: isolation off restores the shared-checkout behaviour — no
  // copy fields, the head's writes land directly in the checkout.
  await page3.evaluate(
    (a) => window.tivano.invoke("settings:set", a),
    { hydraIsolateHeads: false },
  );
  const leadShared = await mkLead3();
  await page3.evaluate(
    (a) => window.tivano.invoke("turns:send", a),
    { threadId: leadShared, text: "split it [mock:hydra-touch]" },
  );
  const sShared = await waitSnap3(
    (s) =>
      teamOf(s, leadShared).length === 2 &&
      teamOf(s, leadShared).every(
        (t) => t.hydraHead.status === "completed",
      ),
  );
  const sharedTeam = teamOf(sShared, leadShared);
  verify(
    "HY-41 isolation off keeps shared-checkout behaviour",
    sharedTeam.every(
      (t) =>
        t.hydraHead.baseTree === undefined &&
        t.hydraHead.landing === undefined &&
        t.worktreeDir === undefined,
    ) && existsSync(join(repoDir, "hydra-alpha.txt")),
    sharedTeam.map((t) => ({
      base: t.hydraHead.baseTree,
      landing: t.hydraHead.landing,
    })),
  );

  // ---- HY-42..44: F22 head re-steer — a user turn into a finished
  // head runs it again: fresh batch, fresh isolated copy, only the new
  // write lands, and the lead hears a second report. ------------------
  await page3.evaluate(
    (a) => window.tivano.invoke("settings:set", a),
    { hydraIsolateHeads: true },
  );
  const leadSteer = await mkLead3();
  await page3.evaluate(
    (a) => window.tivano.invoke("turns:send", a),
    { threadId: leadSteer, text: "split it [mock:hydra-touch]" },
  );
  const sSteer = await waitSnap3(
    (s) =>
      teamOf(s, leadSteer).length === 2 &&
      teamOf(s, leadSteer).every(
        (t) =>
          t.hydraHead.status === "completed" &&
          t.hydraHead.landingPending !== true,
      ),
  );
  const hankT = teamOf(sSteer, leadSteer)[0];
  const firstBatch = hankT.hydraHead.batchId;

  // Steering from the head chat is just a user turn on the head's
  // thread — the composer calls this same IPC.
  await page3.evaluate(
    (a) => window.tivano.invoke("turns:send", a),
    { threadId: hankT.id, text: "more work [mock:touch hydra-alpha4.txt]" },
  );
  const sSteerRun = await waitSnap3((s) => {
    const h = teamOf(s, leadSteer)[0];
    return (
      h?.hydraHead.status === "completed" &&
      h.hydraHead.landingPending !== true &&
      h.hydraHead.batchId !== firstBatch
    );
  });
  const hankAfter = teamOf(sSteerRun, leadSteer)[0];
  verify(
    "HY-42 steered head re-ran under a fresh batch",
    hankAfter.hydraHead.batchId.startsWith("steer-") &&
      hankAfter.hydraHead.batchId !== firstBatch &&
      hankAfter.hydraHead.status === "completed",
    hankAfter.hydraHead.batchId,
  );

  // The fresh copy captured the post-landing checkout, so only the
  // steer turn's write diffs back — earlier work isn't re-reported.
  verify(
    "HY-43 isolated steer lands only the new write",
    existsSync(join(repoDir, "hydra-alpha4.txt")) &&
      hankAfter.hydraHead.landing?.files.length === 1 &&
      hankAfter.hydraHead.landing.files[0].path === "hydra-alpha4.txt" &&
      hankAfter.worktreeDir === undefined,
    hankAfter.hydraHead.landing,
  );

  const sRep2 = await waitSnap3(
    (s) =>
      s.threads
        .find((t) => t.id === leadSteer)
        ?.messages.filter((m) => m.content.includes("Hydra reports:"))
        .length === 2,
  );
  const reps2 = sRep2.threads
    .find((t) => t.id === leadSteer)
    .messages.filter((m) => m.content.includes("Hydra reports:"));
  verify(
    "HY-44 steer produced a fresh second report",
    reps2.length === 2 && reps2[1].content.includes("hydra-alpha4.txt"),
    reps2.map((m) => m.content.slice(0, 200)),
  );

  // ---- HY-45..50: the Hydra mark — frozen HydraButton. The read-once
  // intro, the idle explainer, the right-click per-chat switch and the
  // heads-panel toggle. ---------------------------------------------
  // A lead with only finished heads keeps the mark, while the floating
  // finish hold has expired. The durable finished-head surface is the
  // nested sidebar card (frozen SidebarView.orderedHeads), not a resurrected
  // team card.
  await page3.waitForTimeout(2400);
  await page3.locator('.hydra-mark').waitFor({ timeout: 10000 });
  const finishedSidebarCards = await page3.locator(".sidebar-head-avatar").count();
  verify(
    "HY-45 finished heads keep the mark and sidebar cards after the floating card clears",
    (await page3.locator(".hydra-mark").count()) === 1 &&
      (await page3.locator(".hydra-float-panel").count()) === 0 &&
      finishedSidebarCards >= 1,
    { finishedSidebarCards },
  );

  // HY-46: unread → the mark opens the read-once intro; dismissing it
  // persists hasSeenHydraIntro.
  await page3.evaluate(() =>
    window.tivano.invoke("settings:set", { hasSeenHydraIntro: false }),
  );
  await page3.locator(".hydra-mark").click();
  await page3.waitForSelector(".hydra-intro-pop", { timeout: 8000 });
  const introText = await page3.locator(".hydra-intro-pop").innerText();
  verify(
    "HY-46 unread mark opens the intro",
    introText.includes("Meet sub-agents") && introText.includes("Combos"),
    introText.slice(0, 160),
  );
  await page3.screenshot({ path: join(outDir, "hydra-intro.png") });
  await page3.locator(".hi-btn.primary").click();
  verify(
    "HY-46b dismissing the intro marks it seen",
    (await waitStore((s) => s.hasSeenHydraIntro === true)).hasSeenHydraIntro === true,
  );

  // HY-47: the frozen v3.4.0 chrome shows the sub-agent control only once
  // heads exist. A fresh lead therefore has no mark, no idle explainer, and
  // no intro even after an ordinary timeline click.
  const leadMark = await mkLead3();
  await waitSnap3((s) => s.selectedThreadId === leadMark);
  await page3.waitForSelector(".chat-head .chat-title-btn", { timeout: 8000 });
  await page3.locator(".timeline").click({ position: { x: 12, y: 80 } });
  verify(
    "HY-47 headless lead hides the sub-agent control and all of its popovers",
    (await page3.locator(".hydra-mark").count()) === 0 &&
      (await page3.locator(".hydra-idle-pop").count()) === 0 &&
      (await page3.locator(".hydra-intro-pop").count()) === 0,
  );

  // HY-48: right-click → the per-chat switch; flipping off writes the
  // thread AND the default for new chats (frozen setHydra parity). Use the
  // already headed lead because the control is intentionally absent before
  // a chat has heads.
  await page3.evaluate((id) => window.tivano.invoke("threads:select", { id }), leadSteer);
  await page3.locator(".hydra-mark").waitFor({ timeout: 10000 });
  await page3.locator(".hydra-mark").click({ button: "right" });
  await page3.waitForSelector(".hydra-switch-pop", { timeout: 8000 });
  await page3.locator('.hmi-item:has-text("off for this chat")').click();
  await page3.waitForSelector(".hydra-switch-pop", { state: "detached", timeout: 8000 });
  const sFlip = await waitSnap3(
    (s) => s.threads.find((t) => t.id === leadSteer)?.hydraEnabled === false,
  );
  verify(
    "HY-48 per-chat off persisted",
    sFlip.threads.find((t) => t.id === leadSteer).hydraEnabled === false,
  );
  verify(
    "HY-48b per-chat flip saved to the default",
    (await waitStore((s) => s.hydraDefaultEnabled === false)).hydraDefaultEnabled === false,
  );
  const markedOff = await page3.locator(".hydra-mark.off").count();
  verify("HY-48c mark dims while the chat is off", markedOff === 1);

  // HY-49: flip it back on through the switch; the default follows.
  await page3.locator(".hydra-mark").click({ button: "right" });
  await page3.waitForSelector(".hydra-switch-pop", { timeout: 8000 });
  await page3.locator('.hmi-item:has-text("on for this chat")').click();
  const sOn = await waitSnap3(
    (s) => s.threads.find((t) => t.id === leadSteer)?.hydraEnabled === true,
  );
  verify(
    "HY-49 per-chat on persisted",
    sOn.threads.find((t) => t.id === leadSteer).hydraEnabled === true &&
      (await waitStore((s) => s.hydraDefaultEnabled === true)).hydraDefaultEnabled === true,
  );

  // HY-50: IPC refuses a non-thread id rather than fabricating a flip.
  const badFlip = await page3.evaluate(() =>
    window.tivano
      .invoke("threads:set-hydra", {
        threadId: "00000000-0000-4000-8000-000000000000",
        enabled: true,
      })
      .then(
        () => "resolved",
        (e) => String(e?.message ?? e),
      ),
  );
  verify(
    "HY-50 unknown thread refused",
    /unknown thread/i.test(badFlip),
    badFlip,
  );
  await page3.screenshot({ path: join(outDir, "hydra-mark.png") });

  // ---- HY-51..53: delegation card + head brief pill (frozen
  // HydraDelegationBlock / HydraBriefRow). -----------------------------
  // leadSteer's finished turn carries a ```hydra-sent block; it must
  // render as the card, never the JSON.
  await page3.evaluate(
    (id) => window.tivano.invoke("threads:select", { id }),
    leadSteer,
  );
  await page3.waitForSelector(".hydra-delegation.sent", { timeout: 10000 });
  const cardText = await page3.locator(".hydra-delegation").first().innerText();
  const cardRows = await page3.locator(".hydra-delegation .hd-row").count();
  verify(
    "HY-51 delegation block renders the summoning card",
    cardText.includes("Summoned") && cardRows === 2 && !cardText.includes("[mock:"),
    cardText.slice(0, 160),
  );
  const cardPersonaDots = await page3.locator(".hydra-delegation .hd-row .hydra-dot").count();
  verify("HY-51b head rows wear persona glyphs", cardPersonaDots >= 2, cardPersonaDots);
  await page3.screenshot({ path: join(outDir, "hydra-delegation.png") });

  // HY-52: the head's incoming brief is a pill, not a raw prompt bubble.
  const hankId = teamOf(await snap(page3), leadSteer)[0].id;
  await page3.evaluate((id) => window.tivano.invoke("threads:select", { id }), hankId);
  await page3.waitForSelector(".hydra-brief-pill", { timeout: 10000 });
  const pillTitle = await page3.locator(".hydra-brief-pill").first().innerText();
  verify(
    "HY-52 head thread renders the brief as a pill",
    /brief|cook/.test(pillTitle) && !pillTitle.includes("[Tivano"),
    pillTitle.slice(0, 120),
  );

  // HY-53: the pill opens the brief popover — header + markdown body.
  await page3.locator(".hydra-brief-pill").first().click();
  await page3.waitForSelector(".hydra-brief-pop", { timeout: 8000 });
  const briefPop = await page3.locator(".hydra-brief-pop").innerText();
  verify(
    "HY-53 brief popover shows header + brief",
    briefPop.includes("Brief") && briefPop.includes("Hank") &&
      briefPop.includes("Write alpha") && briefPop.includes("Hydra head"),
    briefPop.slice(0, 200),
  );
  await page3.screenshot({ path: join(outDir, "hydra-brief.png") });
  await page3.locator(".timeline").click({ position: { x: 12, y: 80 } });
  await page3.waitForSelector(".hydra-brief-pop", { state: "detached", timeout: 8000 });

  // HY-54: P2-76 adaptive model-assignment waits surface the full attention state.
  await page3.evaluate(() => {
    window.__p276Notifications = [];
    class StubNotification {
      static permission = "granted";
      onclick = null;
      constructor(title, options) {
        window.__p276Notifications.push({ title, options });
      }
      close() {}
    }
    window.Notification = StubNotification;
  });
  await page3.evaluate((a) => window.tivano.invoke("settings:set", a), {
    chimeraAutoDispatch: false,
    weatherWindowMode: "porthole",
  });
  // The frozen attention section is part of the standalone Tasks list;
  // project threads keep the same state on their project row instead.
  const mkTask3 = async () => {
    const t = await page3.evaluate(() =>
      window.tivano.invoke("threads:create", { projectId: null }),
    );
    return t.id;
  };
  const leadCast = await mkTask3();
  await page3.evaluate(
    (a) => window.tivano.invoke("threads:set-subagent-mode", a),
    { threadId: leadCast, mode: "adaptive" },
  );
  // Creating a second thread moves selection away so leadCast is unseen.
  const leadViewer = await mkTask3();
  await page3.evaluate((a) => window.tivano.invoke("turns:send", a), {
    threadId: leadCast,
    text: "cast models [mock:hydra-identity]",
  });
  const sCastWait = await waitSnap3(
    (s) =>
      (s.threads.find((t) => t.id === leadCast)?.chimeraCasting?.rows.length ?? 0) === 2 &&
      s.threads.find((t) => t.id === leadCast)?.turn?.status === "done",
  );
  verify(
    "HY-57 adaptive wait holds casting rows before launching heads",
    teamOf(sCastWait, leadCast).length === 0 &&
      sCastWait.threads.find((t) => t.id === leadCast)?.chimeraCasting?.rows.length === 2,
  );
  await page3.waitForSelector(".attention-group", { timeout: 8000 });
  const attText = await page3.locator(".attention-group").innerText();
  const qDotCount = await page3.locator(".attention-group .dot.question").count();
  const weatherState = await page3.locator(".skylight").getAttribute("data-weather");
  const notifs = await page3.evaluate(() => window.__p276Notifications ?? []);
  verify(
    "HY-57b attention-wait shows Needs attention, question dot, awaiting weather, and unseen Notification",
    attText.includes("Needs attention") &&
      qDotCount >= 1 &&
      weatherState === "awaiting" &&
      notifs.some(
        (n) =>
          n.options?.body === "Waiting for your decision." &&
          n.options?.silent === false,
      ),
    { attText, qDotCount, weatherState, notifs },
  );

  // Switch to the waiting lead (via selecting its row in Needs attention), confirm Send 2.
  await page3.locator(`.attention-group .row[data-thread-id="${leadCast}"]`).dispatchEvent("click");
  await page3.waitForSelector(".approval.casting", { timeout: 8000 });
  const castCardText = await page3.locator(".approval.casting").innerText();
  verify(
    "HY-57c Assign models casting card renders for waiting lead",
    castCardText.includes("Assign models") && castCardText.includes("Send 2"),
    castCardText.slice(0, 200),
  );
  await page3.locator('.approval.casting button.primary:has-text("Send 2")').click();
  await page3.waitForSelector(".approval.casting", { state: "detached", timeout: 8000 });
  await waitSnap3(
    (s) =>
      teamOf(s, leadCast).length === 2 &&
      teamOf(s, leadCast).every((t) => t.hydraHead.status === "completed") &&
      s.threads
        .find((t) => t.id === leadCast)
        ?.messages.some((m) => m.content.includes("Hydra reports:")),
  );
  verify(
    "HY-57d confirming Send 2 clears Needs attention and launches both heads",
    (await page3.locator(".attention-group").count()) === 0,
  );
  void leadViewer;

  await boundedClose(s3.app, s3.proc);
  if (helperArtifacts) {
    for (const dir of [helperArtifacts.buildDir, helperArtifacts.layoutRoot]) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  }
}

/** Standalone runner used by `npm run test:e2e -- --only=hydra`. */
export async function runHydraStandalone() {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const require = createRequire(join(root, "package.json"));
  const electronBin = require("electron");
  const outDir = resolveEvidenceDir({ explicit: process.env.E2E_EVIDENCE_DIR, sourceDir: root });
  const dataRoot = mkdtempSync(join(tmpdir(), "tivano-e2e-hydra-data-"));
  const results = [];
  const instances = [];
  const pageErrors = [];
  const env = { ...process.env, TIVANO_MOCK_TICK_MS: "3" };
  delete env.ELECTRON_RUN_AS_NODE;

  const check = (name, ok, detail = "") => {
    results.push({ name, ok, detail });
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
  };
  const launch = async (envOverrides = {}, label = "hydra") => {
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
    return { app, proc, ledger: entry };
  };
  const snap = (page) => page.evaluate(() => window.tivano.invoke("state:get", {}));

  let runError = null;
  try {
    await runHydraChecks({
      launch,
      instances,
      snap,
      check,
      boundedClose,
      dataRoot,
      outDir,
    });
  } catch (err) {
    runError = err;
    console.error("hydra e2e failure:", err);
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
    join(outDir, "hydra-e2e-results.json"),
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
  console.log(`
${results.length - failed.length}/${results.length} hydra e2e checks passed`);
  return success ? 0 : 1;
}
