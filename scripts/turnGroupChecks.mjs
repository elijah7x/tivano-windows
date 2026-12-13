// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-10-30.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F03 turn-group fold e2e (v3.2.2 TurnFinishedBlock bounded cut): an
// earlier turn's user rows stay open, one quiet "Worked for %@" line opens
// its bounded steps card, and the live turn never folds.

import { join } from "node:path";

export async function runTurnGroupChecks({
  launch: launchApp,
  instances,
  snap,
  codexFixture,
  workspaceRoot,
  outDir,
  check,
  boundedClose,
}) {
  const launch = (overrides = {}, label) =>
    launchApp(
      {
        TIVANO_PROVIDER: "codex",
        TIVANO_CODEX_FIXTURE: codexFixture,
        TIVANO_CODEX_NODE: process.execPath,
        TIVANO_WORKSPACE_ROOT: workspaceRoot,
        ...overrides,
      },
      label,
    );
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

  const s = await launch({}, "s-tgroup-a");
  instances.push(s);
  const { app, proc, ledger } = s;
  const page = await app.firstWindow();
  await page.waitForSelector(".sidebar-head", { timeout: 15000 });
  await page.evaluate(() => window.tivano.invoke("settings:set", { language: "en" }));
  await page.locator('button[title="New project"]').click();
  await page.getByLabel("Project name").fill("TGrp Proj");
  await page.keyboard.press("Enter");
  await page.waitForSelector('button[title="New thread in TGrp Proj"]');
  await page.locator('button[title="New thread in TGrp Proj"]').click();
  const tid = (await snap(page)).selectedThreadId;

  // Turn 1 with plan/todos/tool steps, then a second turn held live by an approval.
  await page.locator(".composer textarea").fill("plan please");
  await page.keyboard.press("Enter");
  await waitSnap(page, (x) => x.threads.find((y) => y.id === tid)?.turn?.status === "done");
  // Keep the second turn live: its approval hold makes the running-turn
  // geometry observable instead of racing a milliseconds-long fixture reply.
  await page.locator(".composer textarea").fill("approval please");
  await page.keyboard.press("Enter");
  await waitSnap(
    page,
    (x) =>
      x.threads.find((y) => y.id === tid)?.turn?.status === "waiting-approval" &&
      x.threads.find((y) => y.id === tid)?.messages.filter((m) => m.role === "user").length === 2,
  );
  const liveFoldCount = await page.locator(".turn-finished-block").count();
  const liveUserIsDirect = await page.evaluate(() => {
    const column = document.querySelector(".timeline-column");
    const row = Array.from(column?.children ?? []).find(
      (el) => el instanceof HTMLElement && el.matches("article.msg.user.plain-user") && el.innerText.includes("approval please"),
    );
    return row !== undefined;
  });
  verify(
    "TGRP-live waiting turn rows render outside the finished block",
    liveFoldCount === 1 && liveUserIsDirect,
    { liveFoldCount, liveUserIsDirect },
  );

  // TGRP-00: every direct timeline row lives inside the single centered
  // conversation column; the column itself is bounded at the frozen 820pt.
  const columnLayout = await page.evaluate(() => {
    const column = document.querySelector(".timeline-column");
    if (!(column instanceof HTMLElement)) return { missing: true };
    const c = column.getBoundingClientRect();
    const rows = Array.from(column.children)
      .filter((el) => el instanceof HTMLElement)
      .map((el) => {
        const r = el.getBoundingClientRect();
        return {
          className: el.className,
          left: r.left,
          right: r.right,
          width: r.width,
          inside: r.left >= c.left - 1 && r.right <= c.right + 1,
        };
      });
    const finished = column.querySelector(".turn-finished-block")?.getBoundingClientRect();
    const user = column.querySelector(".msg.user.plain-user")?.getBoundingClientRect();
    const assistant = column.querySelector(".msg.assistant")?.getBoundingClientRect();
    return {
      missing: false,
      column: { left: c.left, right: c.right, width: c.width },
      rows,
      finishedWidth: finished?.width ?? null,
      userWidth: user?.width ?? null,
      assistantWidth: assistant?.width ?? null,
    };
  });
  verify(
    "TGRP-00 timeline rows stay inside the bounded conversation column",
    columnLayout.missing === false &&
      columnLayout.column.width <= 821 &&
      columnLayout.rows.length > 0 &&
      columnLayout.rows.every((row) => row.inside) &&
      Math.abs((columnLayout.finishedWidth ?? 0) - columnLayout.column.width) <= 1 &&
      Math.abs((columnLayout.userWidth ?? 0) - columnLayout.column.width) <= 1 &&
      Math.abs((columnLayout.assistantWidth ?? 0) - columnLayout.column.width) <= 1,
    columnLayout,
  );

  // TGRP-01: the earlier turn folds its steps behind one quiet row.
  await page.waitForSelector(".turn-finished-block .turn-steps", { timeout: 8000 });
  verify("TGRP-01 earlier turn folds into a steps row", true);
  verify(
    "TGRP-02 folded step content stays unmounted until expanded",
    (await page.locator(".turn-steps-body").count()) === 0 &&
      !(await page.locator(".turn-finished-block .todo-block").first().isVisible().catch(() => false)),
  );

  // TGRP-03: the line is only the frozen duration — no step count and no
  // activity bar. The steps themselves open beneath it.
  const summaryText = await page.locator(".turn-steps").first().innerText();
  verify(
    "TGRP-03 fold header is the quiet Worked-for line",
    /Worked for \d/.test(summaryText) && !/step/i.test(summaryText),
    summaryText,
  );
  verify(
    "TGRP-03b fold header carries no stave bar",
    (await page.locator(".turn-steps .stave-bar").count()) === 0,
  );

  // TGRP-04: user + assistant rows of the folded turn stay visible; the
  // proposed plan is an open row rather than a folded work step.
  const userStillVisible = await page
    .locator('.msg.user:has-text("plan please")')
    .isVisible();
  const assistantStillVisible = await page
    .locator(".turn-finished-block .turn-open-rows .msg.assistant")
    .first()
    .isVisible()
    .catch(() => false);
  verify(
    "TGRP-04 folded turn's user/assistant rows stay open",
    userStillVisible && assistantStillVisible,
    { userStillVisible, assistantStillVisible },
  );
  verify(
    "TGRP-04b proposed plan stays outside the folded steps",
    await page.locator(".turn-finished-block .turn-open-rows .plan-block").first().isVisible().catch(() => false),
  );

  // TGRP-05: expanding reveals the steps card again.
  await page.locator(".turn-steps").first().click();
  await page.waitForSelector(".turn-steps-body .todo-block", { timeout: 8000 });
  verify(
    "TGRP-05 expanding restores the step rows",
    (await page.locator(".turn-steps-body .tool-row").count()) >= 1,
    await page.locator(".turn-steps-body .tool-row").count(),
  );

  // TGRP-06: the live (latest) turn is never folded — only one finished block.
  const foldCount = await page.locator(".turn-finished-block").count();
  verify("TGRP-06 live turn renders flat", foldCount === 1, foldCount);
  await page.screenshot({ path: join(outDir, "93-turn-group.png") });

  // TGRP-07: zh-Hans quiet fold header.
  await page.evaluate(() => window.tivano.invoke("settings:set", { language: "zh-Hans" }));
  const zhSummary = await page.locator(".turn-steps").first().innerText();
  verify(
    "TGRP-07 zh-Hans fold header renders",
    zhSummary.includes("已工作") && !zhSummary.includes("个步骤"),
    zhSummary,
  );
  await page.screenshot({ path: join(outDir, "94-turn-group-zh.png") });
  await page.evaluate(() => window.tivano.invoke("settings:set", { language: "en" }));

  // Release the approval hold so the instance closes with no live work.
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await waitSnap(page, (x) => x.threads.find((y) => y.id === tid)?.turn?.status === "done");

  const c = await boundedClose(app, proc);
  ledger.exited = c.exited;
  ledger.outcome = c.outcome;
  verify("TGRP-08 instance closed cleanly", c.exited && c.outcome === "resolved", c.outcome);
}
