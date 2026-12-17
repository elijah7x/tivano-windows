// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-11-29.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-69 desktop/renderer e2e checks: verifies terminal assistant replies
// stay visible and laid out after sub-agent dispatch and under Worked-for
// folds, and that a reproduced laid-out-but-unpainted state heals and
// repaints automatically without losing scroll position or restarting.

import { _electron as electron } from "playwright-core";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolveEvidenceDir } from "./evidenceDir.mjs";
import { boundedClose } from "./closeBound.mjs";

export async function runP269ReplyHealChecks({
  launch: launchApp,
  instances,
  snap,
  codexFixture,
  workspaceRoot,
  outDir,
  check,
  boundedClose: closeInstance,
}) {
  const verify = (name, ok, detail) => {
    check(name, ok, detail === undefined ? "" : JSON.stringify(detail));
    if (!ok) throw new Error(name);
  };
  const waitSnap = async (page, predicate, timeout = 20000) => {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) {
      last = await snap(page);
      if (predicate(last)) return last;
      await new Promise((r) => setTimeout(r, 60));
    }
    throw new Error("Timed out waiting for expected P2-69 state");
  };
  const waitUntil = async (fn, timeout = 5000) => {
    const deadline = Date.now() + timeout;
    let last;
    while (Date.now() < deadline) {
      last = await fn();
      if (last) return last;
      await new Promise((r) => setTimeout(r, 50));
    }
    return last;
  };

  // ---- 1. Sub-agent dispatch: Hydra lead reply + panel/card settle ----
  const s1 = await launchApp({ TIVANO_MOCK_TICK_MS: "25" }, "p269-subagent");
  instances.push(s1);
  const page1 = await s1.app.firstWindow();
  await page1.waitForSelector(".sidebar-head", { timeout: 60000 });
  await page1.evaluate(() =>
    window.tivano.invoke("settings:set", {
      language: "en",
      hydraEnabled: true,
      hydraDefaultEnabled: true,
      hydraAutoOpensPanels: true,
      hasSeenHydraIntro: true,
    }),
  );

  await page1.locator('button[title="New thread"]').click();
  await page1.waitForSelector(".chat-head .chat-title-btn", { timeout: 8000 });
  const leadId = (await snap(page1)).selectedThreadId;

  await page1.evaluate(
    (id) =>
      window.tivano.invoke("turns:send", {
        threadId: id,
        text: "[mock:hydra] check sub-agent paint",
      }),
    leadId,
  );
  await waitSnap(page1, (st) => {
    const lead = st.threads.find((t) => t.id === leadId);
    const heads = st.threads.filter((t) => t.hydraHead?.leadId === leadId);
    return (
      lead?.turn?.status === "done" &&
      heads.length >= 2 &&
      heads.every((h) => h.hydraHead?.status !== "running")
    );
  });
  await page1.waitForSelector(".hydra-delegation.sent", { timeout: 8000 });

  const subInitial = await page1.evaluate(() => {
    const article = document.querySelector('article.msg.assistant[data-msg-status="done"]');
    const body = article?.querySelector(".msg-body");
    if (!article || !body) return null;
    const rect = body.getBoundingClientRect();
    const cs = getComputedStyle(body);
    return {
      mid: article.getAttribute("data-mid"),
      width: rect.width,
      height: rect.height,
      opacity: Number(cs.opacity),
      visibility: cs.visibility,
      veilCount: body.querySelectorAll(".md-veil").length,
      hasCard: !!body.querySelector(".hydra-delegation.sent"),
    };
  });
  verify(
    "P269-01 finished sub-agent lead reply laid out and visible without md-veil",
    subInitial !== null &&
      subInitial.height > 20 &&
      subInitial.width > 50 &&
      subInitial.opacity >= 0.99 &&
      subInitial.visibility === "visible" &&
      subInitial.veilCount === 0 &&
      subInitial.hasCard,
    subInitial,
  );

  // Reproduce laid-out-but-unpainted state (full article box kept, body invisible + stuck veil + cleared DOM)
  await page1.evaluate(() => {
    const article = document.querySelector('article.msg.assistant[data-msg-status="done"]');
    const body = article?.querySelector(".msg-body");
    if (!article || !body) return;
    article.style.minHeight = `${article.getBoundingClientRect().height}px`;
    body.style.opacity = "0";
    const veil = document.createElement("span");
    veil.className = "md-veil";
    body.appendChild(veil);
  });
  // Trigger a sub-agent panel hide/show transition so the healing pass fires.
  await page1.locator(".hydra-mark").click();
  const healedSub = await waitUntil(async () => {
    return await page1.evaluate(() => {
      const article = document.querySelector('article.msg.assistant[data-msg-status="done"]');
      const body = article?.querySelector(".msg-body");
      if (!body) return null;
      const epoch = Number(body.getAttribute("data-heal-epoch") ?? "0");
      const rect = body.getBoundingClientRect();
      const cs = getComputedStyle(body);
      if (
        epoch >= 1 &&
        Number(cs.opacity) >= 0.99 &&
        rect.height > 20 &&
        body.querySelectorAll(".md-veil").length === 0 &&
        !!body.querySelector(".hydra-delegation.sent")
      ) {
        return {
          epoch,
          height: rect.height,
          opacity: Number(cs.opacity),
          veilCount: body.querySelectorAll(".md-veil").length,
          hasCard: !!body.querySelector(".hydra-delegation.sent"),
        };
      }
      return null;
    });
  });
  verify(
    "P269-02 reproduced unpainted sub-agent reply heals and repaints without restart",
    healedSub !== null && healedSub.epoch >= 1 && healedSub.hasCard,
    healedSub,
  );

  const c1 = await closeInstance(s1.app, s1.proc);
  s1.ledger.exited = c1.exited;
  s1.ledger.outcome = c1.outcome;
  verify("P269-03 sub-agent instance exited cleanly", c1.exited && c1.outcome === "resolved", c1.outcome);

  // ---- 2. Worked-for fold + scroll position preservation ----------------
  const s2 = await launchApp(
    {
      TIVANO_PROVIDER: "codex",
      TIVANO_CODEX_FIXTURE: codexFixture,
      TIVANO_CODEX_NODE: process.execPath,
      TIVANO_WORKSPACE_ROOT: workspaceRoot,
    },
    "p269-workedfor",
  );
  instances.push(s2);
  const page2 = await s2.app.firstWindow();
  await page2.waitForSelector(".sidebar-head", { timeout: 60000 });
  await page2.evaluate(() => window.tivano.invoke("settings:set", { language: "en" }));
  await page2.setViewportSize({ width: 960, height: 380 });
  await page2.evaluate((n) => window.tivano.invoke("projects:create", { name: n }), "P269 Proj");
  await page2.waitForSelector('button[title="New thread in P269 Proj"]');
  await page2.locator('button[title="New thread in P269 Proj"]').click();
  const tid = (await snap(page2)).selectedThreadId;

  await page2.locator(".composer textarea").fill("plan please");
  await page2.keyboard.press("Enter");
  await waitSnap(page2, (x) => x.threads.find((y) => y.id === tid)?.turn?.status === "done");

  await page2.locator(".composer textarea").fill("second turn");
  await page2.keyboard.press("Enter");
  await waitSnap(
    page2,
    (x) =>
      x.threads.find((y) => y.id === tid)?.turn?.status === "done" &&
      x.threads.find((y) => y.id === tid)?.messages.filter((m) => m.role === "user").length === 2,
  );
  await page2.waitForSelector(".turn-steps", { timeout: 8000 });

  // Identify the finished assistant reply kept open beneath the first
  // Worked-for line in the v3.4.0 finished-turn layout.
  const underFold = await page2.evaluate(() => {
    const block = document.querySelector(".turn-finished-block");
    const fold = block?.querySelector(".turn-steps");
    const replies = Array.from(
      block?.querySelectorAll('.turn-open-rows article.msg.assistant[data-msg-status="done"]') ?? [],
    );
    const cur = replies.length > 0 ? replies[replies.length - 1] : null;
    const body = cur?.querySelector(".msg-body");
    const tl = document.querySelector(".timeline");
    if (!fold || !cur || !body || !tl) return null;
    // Scroll above the bottom so scrollTop > 0 and not pinned to end.
    const maxScroll = Math.max(0, tl.scrollHeight - tl.clientHeight);
    tl.scrollTop = Math.min(maxScroll > 10 ? Math.floor(maxScroll / 2) : 0, maxScroll);
    const rect = body.getBoundingClientRect();
    return {
      mid: cur.getAttribute("data-mid"),
      scrollTop: tl.scrollTop,
      maxScroll,
      height: rect.height,
      textLen: (body.textContent ?? "").trim().length,
      opacity: Number(getComputedStyle(body).opacity),
    };
  });
  verify(
    "P269-04 finished reply under Worked-for fold has non-zero layout and text",
    underFold !== null && underFold.height > 15 && underFold.textLen > 0 && underFold.opacity >= 0.99,
    underFold,
  );

  // Reproduce a correctly sized blank (full article minHeight, empty collapsed body) under Worked-for,
  // then trigger visibility restore (blur -> focus) and verify it heals while keeping scrollTop.
  const beforeScroll = await page2.evaluate((mid) => {
    const tl = document.querySelector(".timeline");
    const article = document.querySelector(`article.msg.assistant[data-mid="${mid}"]`);
    const body = article?.querySelector(".msg-body");
    if (!tl || !article || !body) return null;
    article.style.minHeight = `${article.getBoundingClientRect().height}px`;
    body.innerHTML = "";
    body.style.height = "0px";
    body.style.opacity = "0";
    return tl.scrollTop;
  }, underFold.mid);

  await page2.evaluate(() => {
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));
  });

  const healedFold = await waitUntil(async () => {
    return await page2.evaluate((mid) => {
      const tl = document.querySelector(".timeline");
      const article = document.querySelector(`article.msg.assistant[data-mid="${mid}"]`);
      const body = article?.querySelector(".msg-body");
      if (!tl || !body) return null;
      const epoch = Number(body.getAttribute("data-heal-epoch") ?? "0");
      const rect = body.getBoundingClientRect();
      const cs = getComputedStyle(body);
      const textLen = (body.textContent ?? "").trim().length;
      if (epoch >= 1 && rect.height > 15 && Number(cs.opacity) >= 0.99 && textLen > 0) {
        return {
          epoch,
          height: rect.height,
          opacity: Number(cs.opacity),
          textLen,
          scrollTop: tl.scrollTop,
        };
      }
      return null;
    }, underFold.mid);
  });
  verify(
    "P269-05 blank finished reply under Worked-for heals without losing scroll position",
    healedFold !== null &&
      healedFold.epoch >= 1 &&
      healedFold.height > 15 &&
      Math.abs(healedFold.scrollTop - beforeScroll) <= 1,
    { beforeScroll, healedFold },
  );

  // Also verify toggling the Worked-for steps button keeps the reply visible
  // and laid out.
  await page2.locator(".turn-finished-block").first().locator(".turn-steps").click();
  await page2.waitForSelector(".turn-finished-block .turn-steps[aria-expanded='true']", { timeout: 5000 });
  const afterToggle = await page2.evaluate((mid) => {
    const article = document.querySelector(`article.msg.assistant[data-mid="${mid}"]`);
    const body = article?.querySelector(".msg-body");
    if (!body) return null;
    const rect = body.getBoundingClientRect();
    return {
      height: rect.height,
      opacity: Number(getComputedStyle(body).opacity),
      textLen: (body.textContent ?? "").trim().length,
    };
  }, underFold.mid);
  verify(
    "P269-06 reply under Worked-for remains painted after fold toggle",
    afterToggle !== null && afterToggle.height > 15 && afterToggle.opacity >= 0.99 && afterToggle.textLen > 0,
    afterToggle,
  );

  await page2.screenshot({ path: join(outDir, "p269-reply-heal.png") });
  const c2 = await closeInstance(s2.app, s2.proc);
  s2.ledger.exited = c2.exited;
  s2.ledger.outcome = c2.outcome;
  verify("P269-07 worked-for instance exited cleanly", c2.exited && c2.outcome === "resolved", c2.outcome);
}

export async function runP269ReplyHealStandalone() {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const require = createRequire(join(root, "package.json"));
  const electronBin = require("electron");
  const outDir = resolveEvidenceDir({ explicit: process.env.E2E_EVIDENCE_DIR, sourceDir: root });
  const dataRoot = mkdtempSync(join(tmpdir(), "tivano-p269-data-"));
  const workspaceRoot = mkdtempSync(join(tmpdir(), "tivano-p269-ws-"));
  const codexFixture = join(root, "tests", "fixtures", "codex-app-server.mjs");
  const env = { ...process.env, TIVANO_MOCK_TICK_MS: "25" };
  delete env.ELECTRON_RUN_AS_NODE;

  const instances = [];
  const pageErrors = [];
  const results = [];
  const check = (name, ok, detail = "") => {
    results.push({ name, ok, detail });
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
  };
  const launch = async (overrides = {}, label = "p269") => {
    const app = await electron.launch({
      executablePath: electronBin,
      args: [root, `--data-root=${dataRoot}`],
      env: { ...env, ...overrides },
      timeout: 60000,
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
  const snap = (page) => page.evaluate(() => window.tivano.invoke("state:get", {}));

  let runError = null;
  try {
    await runP269ReplyHealChecks({
      launch,
      instances,
      snap,
      codexFixture,
      workspaceRoot,
      outDir,
      check,
      boundedClose,
    });
  } catch (err) {
    runError = err;
    console.error("p269 e2e failure:", err);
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
    }
  }

  const failed = results.filter((r) => !r.ok);
  const success = failed.length === 0 && !runError && allExited && pageErrors.length === 0;
  writeFileSync(
    join(outDir, "p269-e2e-results.json"),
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
  if (success) {
    rmSync(dataRoot, { recursive: true, force: true });
    rmSync(workspaceRoot, { recursive: true, force: true });
  } else {
    console.log(`failure evidence kept: data root ${dataRoot}, workspace root ${workspaceRoot}`);
  }
  console.log(`\n${results.length - failed.length}/${results.length} p269 e2e checks passed`);
  return success ? 0 : 1;
}
