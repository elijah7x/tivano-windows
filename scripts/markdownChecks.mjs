// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-17.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F04 markdown e2e — OFFLINE Codex fixture only: the "markdown" scenario
// returns a canned rich-markdown reply; asserts the extended blocks render
// as real elements (ol, task boxes, table, rule, del, img, link) and that
// unsafe image/link sources never become fetchable/navigable elements.

import { join } from "node:path";

export async function runMarkdownChecks({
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
  const waitSnapshot = async (page, predicate, timeout = 15000) => {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const s = await snap(page);
      if (predicate(s)) return s;
      await new Promise((r) => setTimeout(r, 60));
    }
    throw new Error("Timed out waiting for the expected application state");
  };
  // v3.4.0 rows carry no hover Copy button; whole-message copy lives in
  // the row's transient context menu as Copy all.
  const copyWholeMessage = async (row) => {
    await row.click({ button: "right", position: { x: 24, y: 10 } });
    const menu = page.locator(".msg-menu");
    await menu.waitFor({ timeout: 5000 });
    const copyRow = menu.locator(".msg-row").first();
    const initialLabel = await copyRow.innerText();
    await copyRow.click();
    await menu.locator(".msg-row", { hasText: "Copied" }).waitFor({ timeout: 3000 });
    await page.waitForTimeout(60);
    const copiedLabel = await copyRow.innerText();
    await page.keyboard.press("Escape");
    await menu.waitFor({ state: "detached", timeout: 2000 }).catch(() => {});
    return { initialLabel, copiedLabel };
  };

  // --- session MD1: extended blocks render as real elements --------------
  let s = await launch({}, "s-md-a");
  instances.push(s);
  let { app, proc, ledger } = s;
  let page = await app.firstWindow();
  await page.waitForSelector(".sidebar-head", { timeout: 15000 });
  await page.evaluate(() => window.tivano.invoke("settings:set", { language: "en" }));
  await page.evaluate((n) => window.tivano.invoke("projects:create", { name: n }), "MD Proj");
  await page.locator('button[title="New thread in MD Proj"]').click();
  await page.waitForSelector(".chat-head .chat-title-btn");
  const tid = (await snap(page)).selectedThreadId;

  await page.locator(".composer textarea").fill("markdown please");
  await page.keyboard.press("Enter");
  await waitSnapshot(
    page,
    (x) => x.threads.find((y) => y.id === tid)?.turn?.status === "done",
  );
  const msg = page.locator(".msg").last();

  verify("MD-01 heading rendered", (await msg.locator("h1").count()) >= 1);
  verify(
    "MD-02 ordered list rendered",
    (await msg.locator("ol li").count()) === 2,
  );
  verify(
    "MD-03 task checkboxes rendered disabled",
    (await msg.locator("input.md-taskbox").count()) === 2 &&
      (await msg.locator("input.md-taskbox:checked").count()) === 1 &&
      (await msg.locator("input.md-taskbox:not([disabled])").count()) === 0,
  );
  verify(
    "MD-04 table with alignment rendered",
    (await msg.locator("table.md-table td").count()) === 3 &&
      (await msg.locator("td.md-al-center").count()) === 1,
  );
  verify("MD-05 rule rendered", (await msg.locator("hr.md-rule").count()) === 1);
  verify(
    "MD-06 del and link rendered",
    (await msg.locator("del").count()) === 1 &&
      (await msg.locator('a[href="https://example.com"]').count()) === 1,
  );
  verify(
    "MD-07 only the safe image became img; unsafe degraded",
    (await msg.locator('img[src="https://example.com/c.png"]').count()) === 1 &&
      (await msg.locator('img[src^="file:"]').count()) === 0 &&
      // A blocked scheme degrades to text; a file: link anchors so the
      // click can reach main's resolver (P2-31).
      (await msg.locator('a[href^="javascript:"]').count()) === 0 &&
      (await msg.locator('a[href^="file:"]').count()) === 1,
  );

  // Content ops: context-menu Copy all + code-block copy button.
  verify(
    "MD-08 code block carries a pre head with lang + copy",
    (await msg.locator(".md-preblock .md-pre-head").count()) === 1 &&
      (await msg.locator(".md-pre-lang").innerText()) === "ts" &&
      (await msg.locator("button.md-copy").count()) === 1,
  );
  verify("MD-08b retired hover copy button stays absent", (await msg.locator(".msg-copy").count()) === 0);
  await msg.locator("button.md-copy").click();
  let clip = await page.evaluate(() => navigator.clipboard.readText());
  verify("MD-09 code copy wrote the plain code text", clip === "const answer = 42;", clip);
  const copyState = await copyWholeMessage(msg);
  clip = await page.evaluate(() => navigator.clipboard.readText());
  verify(
    "MD-10 message copy wrote the raw markdown source",
    clip.startsWith("# Heading") && clip.includes("```ts") && clip.includes("![cat]"),
    clip.slice(0, 80),
  );
  verify(
    "MD-11 Copy all flips to the localized copied state",
    copyState.initialLabel.includes("Copy all") && copyState.copiedLabel.includes("Copied"),
    copyState,
  );
  // P2-46: the scroll wrap — not the table or the message — owns overflow,
  // and task rows stay flush with body text (the negative margin cancels
  // the list indent exactly).
  verify(
    "MD-12 table lives inside the horizontal scroll wrap",
    (await msg.locator(".md-table-wrap > table.md-table").count()) === 1 &&
      (await msg
        .locator(".md-table-wrap")
        .evaluate((el) => getComputedStyle(el).overflowX)) === "auto",
  );
  const flush = await msg.evaluate((root) => {
    const p = root.querySelector("p");
    const task = root.querySelector("li.md-task");
    if (!p || !task) return null;
    return {
      body: p.getBoundingClientRect().left,
      task: task.getBoundingClientRect().left,
    };
  });
  verify(
    "MD-13 task rows stay flush with body text",
    flush !== null && Math.abs(flush.task - flush.body) <= 2,
    flush,
  );
  await page.screenshot({ path: join(outDir, "88-markdown.png") });

  // P2-70: continuation lines, nested lists, long markers, checkboxes, and
  // wrapped code align with item text rather than under the marker/checkbox,
  // without changing copying semantics or markdown source fidelity.
  const prevTurnId = (await snap(page)).threads.find((y) => y.id === tid)?.turn?.id ?? null;
  const prevMsgCount = await page.locator(".msg.assistant").count();
  await page.locator(".composer textarea").fill("markdown-lists please");
  await page.keyboard.press("Enter");
  await waitSnapshot(
    page,
    (x) => {
      const turn = x.threads.find((y) => y.id === tid)?.turn;
      return Boolean(turn && turn.id !== prevTurnId && turn.status === "done");
    },
  );
  await page.waitForFunction(
    (expected) => document.querySelectorAll(".msg.assistant").length > expected,
    prevMsgCount,
  );
  const listMsg = page.locator(".msg.assistant").last();
  const listMetrics = await listMsg.evaluate((root) => {
    const lineRects = (el) => {
      if (!el) return [];
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      const rects = [];
      let n;
      while ((n = walker.nextNode())) {
        if (!n.nodeValue || !n.nodeValue.trim()) continue;
        // Stop before nested lists or preblocks when measuring the item's own lines.
        if (n.parentElement) {
          if (n.parentElement.closest(".md-preblock")) continue;
          if (n.parentElement.closest("ul, ol") !== el.closest("ul, ol")) continue;
        }
        const range = document.createRange();
        range.selectNodeContents(n);
        for (const r of range.getClientRects()) {
          if (r.width > 0 && r.height > 0) rects.push({ left: r.left, top: r.top, right: r.right });
        }
      }
      // Group client rects by visual line (within 3px top).
      const lines = [];
      for (const r of rects) {
        const prev = lines.find((l) => Math.abs(l.top - r.top) <= 3);
        if (!prev) lines.push({ left: r.left, top: r.top, right: r.right });
        else {
          prev.left = Math.min(prev.left, r.left);
          prev.right = Math.max(prev.right, r.right);
        }
      }
      return lines.sort((a, b) => a.top - b.top);
    };

    const msgRect = root.getBoundingClientRect();
    const body = root.querySelector(".msg-body");
    const bodyRect = body ? body.getBoundingClientRect() : msgRect;
    const refP = root.querySelector(".msg-body > p");
    const ols = [...root.querySelectorAll(".msg-body > ol.md-list")];
    const ol1 = ols[0];
    const ol100 = ols[1];
    const ol1Li1 = ol1?.querySelector(":scope > li:first-child");
    const ol1Li1Lines = lineRects(ol1Li1);
    const nestedLi = ol1Li1?.querySelector(":scope > ul.md-list > li");
    const nestedLines = lineRects(nestedLi);
    const preInLi = ol1Li1?.querySelector(":scope > .md-preblock");
    const ol1Li2 = ol1?.querySelector(":scope > li:nth-child(2)");
    const codeInLi2 = ol1Li2?.querySelector("code");
    const codeInLi2Rects = codeInLi2
      ? (() => {
          const r = document.createRange();
          r.selectNodeContents(codeInLi2);
          return [...r.getClientRects()].map((x) => ({ left: x.left, right: x.right }));
        })()
      : [];
    const ol100Li1 = ol100?.querySelector(":scope > li:first-child");
    const ol100Lines = lineRects(ol100Li1);
    const taskUl = root.querySelector(".msg-body > ul.md-list");
    const outerTask = taskUl?.querySelector(":scope > li.md-task");
    const outerBox = outerTask?.querySelector(":scope > input.md-taskbox");
    const outerBody = outerTask?.querySelector(":scope > .md-li-body");
    const outerTaskLines = lineRects(outerBody);
    const innerTask = outerBody?.querySelector(":scope > ul.md-list > li.md-task");
    const innerBox = innerTask?.querySelector(":scope > input.md-taskbox");
    const innerBody = innerTask?.querySelector(":scope > .md-li-body");
    const innerTaskLines = lineRects(innerBody);
    const bulletUl = root.querySelectorAll(".msg-body > ul.md-list")[1];
    const bulletP = bulletUl?.querySelector(":scope > li > p");

    // Verify selection-copy omits list markers.
    let selectionText = "";
    if (ol1) {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(ol1Li1);
      sel.removeAllRanges();
      sel.addRange(range);
      selectionText = sel.toString();
      sel.removeAllRanges();
    }

    return {
      msgLeft: msgRect.left,
      msgRight: msgRect.right,
      bodyLeft: bodyRect.left,
      refPLeft: refP?.getBoundingClientRect().left ?? null,
      ol1PadLeft: ol1 ? parseFloat(getComputedStyle(ol1).paddingLeft) : 0,
      ol100PadLeft: ol100 ? parseFloat(getComputedStyle(ol100).paddingLeft) : 0,
      ol100Digits: ol100?.getAttribute("data-digits") ?? null,
      ol1Li1Lines,
      nestedLines,
      preLeft: preInLi?.getBoundingClientRect().left ?? null,
      preRight: preInLi?.getBoundingClientRect().right ?? null,
      ol1Li2Left: ol1Li2 ? lineRects(ol1Li2)[0]?.left ?? null : null,
      codeInLi2Rects,
      ol100Lines,
      outerTaskLeft: outerTask?.getBoundingClientRect().left ?? null,
      outerBoxRight: outerBox?.getBoundingClientRect().right ?? null,
      outerTaskLines,
      innerBoxLeft: innerBox?.getBoundingClientRect().left ?? null,
      innerBoxRight: innerBox?.getBoundingClientRect().right ?? null,
      innerTaskLines,
      bulletLiLeft: bulletUl?.querySelector(":scope > li") ? lineRects(bulletUl.querySelector(":scope > li"))[0]?.left ?? null : null,
      bulletPLeft: bulletP?.getBoundingClientRect().left ?? null,
      selectionText,
    };
  });

  verify(
    "MD-16 ordered and nested bullet continuation lines align with item text",
    listMetrics.ol1Li1Lines.length >= 2 &&
      Math.abs(listMetrics.ol1Li1Lines[1].left - listMetrics.ol1Li1Lines[0].left) <= 1.5 &&
      listMetrics.nestedLines.length >= 2 &&
      Math.abs(listMetrics.nestedLines[1].left - listMetrics.nestedLines[0].left) <= 1.5 &&
      listMetrics.nestedLines[0].left > listMetrics.ol1Li1Lines[0].left + 8,
    listMetrics,
  );
  verify(
    "MD-17 long-marker ordered list widens indent and aligns continuation lines",
    listMetrics.ol100Digits === "3" &&
      listMetrics.ol100PadLeft > listMetrics.ol1PadLeft + 8 &&
      listMetrics.ol100Lines.length >= 2 &&
      Math.abs(listMetrics.ol100Lines[1].left - listMetrics.ol100Lines[0].left) <= 1.5,
    listMetrics,
  );
  verify(
    "MD-18 task checkboxes keep top-level flush while continuation and nested task lines align with text",
    listMetrics.refPLeft !== null &&
      listMetrics.outerTaskLeft !== null &&
      Math.abs(listMetrics.outerTaskLeft - listMetrics.refPLeft) <= 2 &&
      listMetrics.outerTaskLines.length >= 2 &&
      listMetrics.outerTaskLines[0].left > listMetrics.outerBoxRight + 3 &&
      Math.abs(listMetrics.outerTaskLines[1].left - listMetrics.outerTaskLines[0].left) <= 1.5 &&
      listMetrics.innerBoxLeft >= listMetrics.outerTaskLines[0].left - 2 &&
      listMetrics.innerTaskLines.length >= 2 &&
      listMetrics.innerTaskLines[0].left > listMetrics.innerBoxRight + 3 &&
      Math.abs(listMetrics.innerTaskLines[1].left - listMetrics.innerTaskLines[0].left) <= 1.5,
    listMetrics,
  );
  verify(
    "MD-19 fenced code, wrapped inline code, and continuation paragraphs stay aligned inside list items",
    listMetrics.preLeft !== null &&
      Math.abs(listMetrics.preLeft - listMetrics.ol1Li1Lines[0].left) <= 2 &&
      listMetrics.preRight <= listMetrics.msgRight + 1 &&
      listMetrics.codeInLi2Rects.length >= 1 &&
      listMetrics.codeInLi2Rects.every((r) => r.left >= listMetrics.ol1Li2Left - 2 && r.right <= listMetrics.msgRight + 1) &&
      listMetrics.bulletPLeft !== null &&
      Math.abs(listMetrics.bulletPLeft - listMetrics.bulletLiLeft) <= 2,
    listMetrics,
  );
  verify(
    "MD-20 list selection copy excludes markers and copy buttons preserve raw code and markdown",
    !listMetrics.selectionText.trimStart().startsWith("1."),
    listMetrics.selectionText,
  );
  await listMsg.locator("button.md-copy").click();
  clip = await page.evaluate(() => navigator.clipboard.readText());
  verify(
    "MD-21 code copy inside list item copies plain code",
    clip === 'const insideList = "wrapped_code_token";',
    clip,
  );
  const listCopyState = await copyWholeMessage(listMsg);
  clip = (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, "\n");
  verify(
    "MD-22 message copy preserves raw markdown list source",
    listCopyState.initialLabel.includes("Copy all") &&
      clip.includes("1. Numbered first line\n   numbered continuation line") &&
      clip.includes("100. Hundredth item first line") &&
      clip.includes("- [ ] Task item first line\n      task continuation line"),
    clip.slice(0, 140),
  );
  await page.screenshot({ path: join(outDir, "88b-markdown-lists.png") });
  let c = await boundedClose(app, proc);
  ledger.exited = c.exited;
  ledger.outcome = c.outcome;
  verify("md-a exited cleanly", c.exited && c.outcome === "resolved", c.outcome);

  // --- session MD2: a several-hundred-KB streamed reply keeps updating ---
  // P1-29: the fixture emits ~2000-char deltas; while the turn runs the
  // rendered body must keep growing, and the final render must show both
  // sentinels — head early, tail delivered by the last delta.
  s = await launch({}, "s-md-b");
  instances.push(s);
  ({ app, proc, ledger } = s);
  page = await app.firstWindow();
  await page.waitForSelector(".sidebar-head", { timeout: 15000 });
  await page.evaluate(() => window.tivano.invoke("settings:set", { language: "en" }));
  await page.evaluate((n) => window.tivano.invoke("projects:create", { name: n }), "MD Long");
  await page.locator('button[title="New thread in MD Long"]').click();
  await page.waitForSelector(".chat-head .chat-title-btn");
  const tid2 = (await snap(page)).selectedThreadId;

  // Attach a mutation observer BEFORE the send: each React flush during
  // streaming lands as a batch of DOM mutations, so the event timestamps
  // show whether painting kept pace with the deltas or stalled into one
  // end-of-turn burst — polling innerText cannot tell those apart.
  await page.evaluate(() => {
    const w = window;
    w.__mdObs = { t0: performance.now(), events: [] };
    w.__mdObs.m = new MutationObserver(() => {
      w.__mdObs.events.push(performance.now() - w.__mdObs.t0);
    });
    w.__mdObs.m.observe(document.querySelector(".timeline"), {
      subtree: true,
      childList: true,
      characterData: true,
    });
  });
  await page.locator(".composer textarea").fill("long please");
  await page.keyboard.press("Enter");
  const bodySel = ".msg.assistant .msg-body";
  await page.waitForSelector(bodySel, { timeout: 15000 });
  const mutLog = await waitSnapshot(
    page,
    (x) => x.threads.find((y) => y.id === tid2)?.turn?.status === "done",
    30000,
  ).then(() =>
    page.evaluate(() => {
      const w = window;
      w.__mdObs.m.disconnect();
      return w.__mdObs.events;
    }),
  );
  const spread =
    mutLog.length > 1 ? mutLog[mutLog.length - 1] - mutLog[0] : 0;
  verify(
    "MD-14 long reply painted progressively, not one end-of-turn burst",
    mutLog.length >= 5 && spread > 500,
    { mutations: mutLog.length, spreadMs: Math.round(spread) },
  );
  await waitSnapshot(
    page,
    (x) => x.threads.find((y) => y.id === tid2)?.turn?.status === "done",
    30000,
  );
  const longText = await page.locator(bodySel).last().innerText();
  verify(
    "MD-15 head and tail of the long reply both rendered",
    longText.includes("LONG-REPLY-HEAD") && longText.includes("LONG-REPLY-TAIL"),
    { len: longText.length },
  );
  await page.screenshot({ path: join(outDir, "89-markdown-long.png") });
  c = await boundedClose(app, proc);
  ledger.exited = c.exited;
  ledger.outcome = c.outcome;
  verify("md-b exited cleanly", c.exited && c.outcome === "resolved", c.outcome);
}
