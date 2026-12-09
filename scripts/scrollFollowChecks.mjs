// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-06.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-30 pinned-follow e2e — the frozen ThreadTimeline scroll contract
// exercised on a synthetic long chat: growth keeps the end only while
// pinned, an upward scroll releases, landing near the end re-pins, and
// an attended composer send fetches a paged-back reader. A slow mock
// tick keeps the stream open long enough to scroll mid-turn.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { _electron as electron } from "playwright-core";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { resolveEvidenceDir } from "./evidenceDir.mjs";
import { boundedClose as closeBound } from "./closeBound.mjs";

export async function runScrollFollowChecks({
  launch: launchApp,
  instances,
  snap,
  check,
  boundedClose,
  dataRoot,
}) {
  const launch = (label) =>
    launchApp({ TIVANO_MOCK_TICK_MS: "80" }, label);
  const verify = (name, ok, detail) => {
    check(name, ok, detail === undefined ? "" : JSON.stringify(detail));
    if (!ok) throw new Error(name);
  };

  // Seed a thread long enough to overflow the windowed tail (54 turn blocks,
  // far beyond the 12-block initial window), with earlier history left hidden
  // so scroll-back paging has rows to load. The count leaves exactly twelve
  // short head blocks hidden after the fixed setup pages below, which is what
  // the exact-top cooldown-bypass check needs.
  const tid = randomUUID();
  const collapseTid = randomUUID();
  const m = (id, role, content, extra = {}) => ({
    id,
    role,
    content,
    status: "done",
    ts: 1,
    ...extra,
  });
  const messages = [];
  for (let i = 1; i <= 54; i++) {
    // Real post-A22 rows carry the turn they belong to; grouping them is
    // what makes the frozen 12-block window hide a pageable tail here.
    // The oldest turns stay short so the exact-top cooldown-bypass check
    // can cross one final prepended page inside a single fast wheel gesture.
    messages.push(m(`u${i}`, "user", `prompt ${i}`, { turnId: `seed-turn-${i}` }));
    const reply = i <= 14 ? `short reply ${i}` : `reply ${i} ` + "x".repeat(2500);
    messages.push(m(`a${i}`, "assistant", reply, { turnId: `seed-turn-${i}` }));
  }
  // A second long thread can mount more than the frozen 96-block eager
  // limit through one minimap jump. Its rows are tall so collapsing that
  // window at the live tail necessarily clamps scrollTop downward.
  const collapseMessages = [];
  for (let i = 1; i <= 110; i++) {
    collapseMessages.push(m(`cu${i}`, "user", `collapse prompt ${i}`, { turnId: `collapse-turn-${i}` }));
    collapseMessages.push(m(`ca${i}`, "assistant", `collapse reply ${i} ` + "y".repeat(3200), { turnId: `collapse-turn-${i}` }));
  }
  const storePath = join(dataRoot, "store.json");
  if (!existsSync(storePath)) {
    writeFileSync(storePath, JSON.stringify({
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
      turnStorage: "segments",
    }));
  }
  const doc = JSON.parse(readFileSync(storePath, "utf8"));
  doc.threads.push({
    id: tid,
    projectId: null,
    title: "scroll thread",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    sessionGrants: [],
  });
  doc.threads.push({
    id: collapseTid,
    projectId: null,
    title: "collapse thread",
    createdAt: Date.now() + 1,
    updatedAt: Date.now() + 1,
    sessionGrants: [],
  });
  writeFileSync(join(dataRoot, "store.json"), JSON.stringify(doc));
  mkdirSync(join(dataRoot, "turns"), { recursive: true });
  writeFileSync(
    join(dataRoot, "turns", `${tid}.json`),
    JSON.stringify({ schemaVersion: 1, threadId: tid, messages, turn: null }),
  );
  writeFileSync(
    join(dataRoot, "turns", `${collapseTid}.json`),
    JSON.stringify({ schemaVersion: 1, threadId: collapseTid, messages: collapseMessages, turn: null }),
  );

  const s1 = await launch("scroll-follow");
  instances.push(s1);
  const { app, proc } = s1;
  const page = await app.firstWindow();
  await page.waitForSelector(".sidebar-head", { timeout: 15000 });
  await page.evaluate(() => window.tivano.invoke("settings:set", { language: "en" }));
  await page.evaluate((id) => window.tivano.invoke("threads:select", { id }), tid);
  await page.waitForSelector(".timeline", { timeout: 10000 });
  const tl = page.locator(".timeline");

  const metrics = () =>
    tl.evaluate((el) => {
      // The follow snap pins the scrollport's true bottom (bottom padding
      // included); endGap is diagnostic only.
      const sentinel = el.lastElementChild;
      return {
        top: el.scrollTop,
        dist: el.scrollHeight - el.scrollTop - el.clientHeight,
        h: el.scrollHeight,
        endGap: sentinel
          ? sentinel.getBoundingClientRect().bottom - el.getBoundingClientRect().bottom
          : 9999,
      };
    });
  const sendTurn = (text, threadId = tid) =>
    page.evaluate(
      ([id, body]) =>
        window.tivano.invoke("turns:send", { threadId: id, text: body }),
      [threadId, text],
    );
  const waitDone = async (threadId = tid) => {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const state = await snap(page);
      const t = state.threads.find((x) => x.id === threadId);
      if (t?.turn?.status === "done" || t?.turn == null) {
        if (t?.turn?.status === "done") return;
        // null turn only counts before any turn exists — keep polling
        // when one was just sent.
      }
      await new Promise((r) => setTimeout(r, 60));
    }
    throw new Error("turn never reached done");
  };

  // SF-01: a pinned reader stays at the end while a turn streams.
  await tl.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await sendTurn("[mock:slow] pinned growth");
  await waitDone();
  let mm = await metrics();
  verify("SF-01", mm.dist <= 2, mm);

  // SF-02: a real wheel-up mid-stream releases the pin — later chunks
  // must not snap the reader back down (frozen scrollFollowRelease).
  await sendTurn("[mock:slow] release check");
  await page.waitForTimeout(300); // let the stream start
  {
    const box = await tl.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (let i = 0; i < 6; i++) {
      await page.mouse.wheel(0, -700);
      await page.waitForTimeout(60);
    }
  }
  await page.waitForTimeout(400); // chunks keep landing while released
  const released = await metrics();
  await waitDone(); // stream finishes
  mm = await metrics();
  verify("SF-02", released.dist > 50 && mm.dist > 50, { released, after: mm });

  // SF-02b: keyboard scrolling the focused timeline is explicit reader
  // input even while streaming snaps keep landing. During streaming it must
  // still release follow once the timeline's own measured writes are
  // subtracted.
  await tl.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await tl.focus();
  await page.waitForTimeout(150);
  await sendTurn("[mock:slow] keyboard release check");
  await page.waitForTimeout(300); // let the stream start
  await page.keyboard.press("PageUp");
  await page.waitForTimeout(400); // chunks keep landing while released
  const keyboardReleased = await metrics();
  await waitDone();
  mm = await metrics();
  verify(
    "SF-02b keyboard upward movement releases follow",
    keyboardReleased.dist > 50 && mm.dist > 50,
    { released: keyboardReleased, after: mm },
  );

  // SF-03: wheeling back down into the re-pin band re-follows growth.
  // The band is dist <= 8 — endGap is offset by the 18px pad so a
  // sentinel-aligned snap reads 0 while the wheel-to-bottom resting
  // reads -18 (inside the <=1px stale-pin REVIVAL range). Breaking on
  // the band itself keeps this on the scrollFollowRepin path.
  {
    const box = await tl.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (let i = 0; i < 14; i++) {
      await page.mouse.wheel(0, 700);
      await page.waitForTimeout(60);
      const now = await metrics();
      if (now.dist <= 8 && now.dist > 1) break;
    }
  }
  await page.waitForTimeout(120);
  await sendTurn("[mock:slow] repin check");
  await waitDone();
  mm = await metrics();
  verify("SF-03", mm.dist <= 2, mm);

  // SF-04: an attended composer send fetches a paged-back reader.
  {
    const box = await tl.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (let i = 0; i < 6; i++) {
      await page.mouse.wheel(0, -700);
      await page.waitForTimeout(60);
    }
  }
  await page.waitForTimeout(200);
  const composer = page.locator(".composer textarea");
  await composer.fill("attended send check");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(1200);
  mm = await metrics();
  verify("SF-04", mm.dist <= 2, mm);

  const wheelUp = async (n, dy = -700, gap = 60) => {
    const box = await tl.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    for (let i = 0; i < n; i++) {
      await page.mouse.wheel(0, dy);
      await page.waitForTimeout(gap);
    }
  };
  const pill = page.locator(".history-pill");
  const pillHidden = async () => {
    if ((await pill.count()) === 0) return 0;
    const num = /(\d+)/.exec(await pill.innerText());
    return num ? Number(num[1]) : -1;
  };
  const waitSnap = async (fn, label) => {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const st = await snap(page);
      if (fn(st)) return st;
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error(`snapshot never satisfied: ${label}`);
  };
  // The first timeline row whose box is at least partly visible — the
  // reader's current spot; a page prepend must not move it.
  const topVisibleMid = () =>
    tl.evaluate((el) => {
      const tlTop = el.getBoundingClientRect().top;
      for (const m of el.querySelectorAll("[data-mid]")) {
        const r = m.getBoundingClientRect();
        if (r.bottom > tlTop + 4) return { mid: m.dataset.mid, top: r.top };
      }
      return null;
    });
  const midTop = (mid) =>
    tl.evaluate((el, id) => {
      const m = el.querySelector(`[data-mid="${id}"]`);
      return m ? m.getBoundingClientRect().top : null;
    }, mid);

  // SF-02c: reproduce the coalesced single-input race deterministically.
  // The approval hold makes the next stream chunk test-controlled. A
  // MutationObserver runs in the microtask immediately after that chunk's
  // DOM commit — before the passive follow effect can snap — dispatches one
  // upward wheel through the real React input path, and applies the scroll
  // movement Chromium would have produced for it. Both that movement and
  // the follow snap therefore land before the next browser scroll event;
  // the recorder must see exactly one coalesced scroll event rather than
  // proving release through an earlier, separate event.
  await sendTurn("[mock:slow] [mock:approval] coalesced release race");
  const raceApprovalState = await waitSnap(
    (st) => st.threads.find((x) => x.id === tid)?.turn?.approval?.status === "pending",
    "coalesced-race approval pending",
  );
  const raceApprovalId = raceApprovalState.threads.find((x) => x.id === tid)?.turn?.approval?.id;
  await page.waitForTimeout(180);
  await tl.evaluate(async (el) => {
    el.scrollTop = el.scrollHeight;
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  const raceStart = await tl.evaluate((el, args) => {
    const streaming = el.querySelector("article.msg.assistant.streaming[data-mid]");
    if (!streaming) return { error: "streaming row missing" };
    const race = {
      scrolls: [],
      mutations: [],
      wheelAt: null,
      wheelTop: null,
      resolveError: null,
      mid: streaming.dataset.mid,
    };
    window.__scrollRace = race;
    const recordScroll = () => {
      if (race.scrolls.length < 8) {
        race.scrolls.push({
          t: performance.now(),
          top: el.scrollTop,
          dist: el.scrollHeight - el.scrollTop - el.clientHeight,
          h: el.scrollHeight,
        });
      }
    };
    el.addEventListener("scroll", recordScroll);
    const observer = new MutationObserver((muts) => {
      if (race.wheelAt !== null) return;
      const row = el.querySelector(`[data-mid="${race.mid}"]`);
      if (!row) return;
      const touchesStream = muts.some((mu) =>
        row.contains(mu.target) ||
        Array.from(mu.addedNodes).some((node) => row.contains(node)),
      );
      if (!touchesStream) return;
      race.mutations.push({ t: performance.now(), top: el.scrollTop, h: el.scrollHeight });
      el.dispatchEvent(new WheelEvent("wheel", {
        deltaY: -240,
        bubbles: true,
        cancelable: true,
      }));
      el.scrollTop = Math.max(0, el.scrollTop - 96);
      race.wheelAt = performance.now();
      race.wheelTop = el.scrollTop;
      observer.disconnect();
    });
    observer.observe(el, { childList: true, subtree: true, characterData: true });
    race.cleanup = () => {
      observer.disconnect();
      el.removeEventListener("scroll", recordScroll);
      delete window.__scrollRace;
    };
    void window.tivano.invoke("approvals:resolve", {
      threadId: args.tid,
      approvalId: args.approvalId,
      optionId: "once",
    }).catch((err) => { race.resolveError = String(err); });
    return {
      top: el.scrollTop,
      dist: el.scrollHeight - el.scrollTop - el.clientHeight,
      h: el.scrollHeight,
    };
  }, { tid, approvalId: raceApprovalId });
  if (!raceStart.error) {
    await page.waitForFunction(
      () => window.__scrollRace?.wheelAt !== null && window.__scrollRace?.wheelAt !== undefined,
      null,
      { timeout: 5000 },
    );
    await page.waitForTimeout(420);
  }
  const raceOutcome = await tl.evaluate((el) => {
    const race = window.__scrollRace;
    const out = race
      ? {
          scrolls: race.scrolls,
          mutations: race.mutations,
          wheelAt: race.wheelAt,
          wheelTop: race.wheelTop,
          resolveError: race.resolveError,
        }
      : null;
    if (race?.cleanup) race.cleanup();
    return out;
  });
  const racePostWheelScrolls = raceOutcome?.wheelAt == null
    ? []
    : raceOutcome.scrolls.filter((s) => s.t >= raceOutcome.wheelAt);
  const raceReleased = await metrics();
  const raceMidState = await snap(page);
  const raceStillRunning = raceMidState.threads.find((x) => x.id === tid)?.turn?.status === "running";
  // Regression for the stale previous-distance case: the coalesced release
  // records bottom as its last scroll position, then unpinned streaming growth
  // emits no scroll event. A single jump back to the end must still re-pin so
  // later chunks keep snapping while this same stream is still running.
  await tl.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await page.waitForTimeout(420);
  const raceRepinned = await metrics();
  await waitDone();
  mm = await metrics();
  verify(
    "SF-02c coalesced upward input releases and re-pins streaming follow",
    !raceStart.error &&
      raceOutcome !== null &&
      raceOutcome.resolveError === null &&
      raceOutcome.mutations.length === 1 &&
      racePostWheelScrolls.length === 1 &&
      raceReleased.dist > 50 &&
      raceStillRunning &&
      raceRepinned.h > raceReleased.h &&
      raceRepinned.dist <= 2 &&
      mm.dist <= 2,
    { start: raceStart, race: raceOutcome, postWheelScrolls: racePostWheelScrolls, released: raceReleased, repinned: raceRepinned, after: mm },
  );

  // SF-02d: scrollbar movement can reach Chromium without a wheel/pointer
  // input event on the timeline. Applying that upward movement directly while
  // streaming keeps producing follow snaps is therefore the observable case:
  // once the measured snap is subtracted, the residual must still release
  // follow instead of staying suppressed for the stream's duration.
  await page.locator(".minimap-tick").last().evaluate((button) => button.click());
  await page.waitForTimeout(120);
  await sendTurn("[mock:slow] scrollbar release check");
  await page.waitForTimeout(260); // stream chunks and their measured snaps have started
  const beforeScrollbarMove = await metrics();
  await tl.evaluate((el) => {
    el.scrollTop = Math.max(0, el.scrollTop - 180);
  });
  await page.waitForTimeout(420); // chunks keep landing while released
  const scrollbarReleased = await metrics();
  await waitDone();
  mm = await metrics();
  verify(
    "SF-02d upward scrollbar movement releases streaming follow",
    beforeScrollbarMove.dist <= 2 && scrollbarReleased.dist > 50 && mm.dist > 50,
    { before: beforeScrollbarMove, released: scrollbarReleased, after: mm },
  );

  // SF-05a/b/c: scroll-back paging mounts earlier rows ahead of the
  // viewport while the anchor holds the read position. Frozen pages
  // only inside the top screenful — wheel up until a wheel's landing
  // fires a page. The anchor invariant survives whatever scroll the
  // wheel applied: viewTop(row) == its pre-wheel top plus the wheel's
  // own motion (scrollTop delta minus the prepended height).
  const n0 = await pillHidden();
  verify("SF-05a pill counts hidden history", n0 > 0, { n0 });
  let paged = null;
  for (let i = 0; i < 16 && !paged; i++) {
    const pre = await metrics();
    const preAnchor = await topVisibleMid();
    await wheelUp(1, -1200);
    await page.waitForTimeout(300);
    const post = await metrics();
    const n1 = await pillHidden();
    if (n1 >= 0 && n1 < n0) {
      paged = { pre, preAnchor, post, n1 };
    }
  }
  verify(
    "SF-05b wheel paging loads earlier history",
    paged !== null,
    { n0, n1: paged?.n1 },
  );
  // SF-05c/d: tap the in-flow pill once and independently measure the same
  // visible row before and after the prepend. Because the tap itself does
  // not scroll, the row's viewport position and the scrollTop shift must
  // both remain fixed to the measured document growth; neither expectation
  // is derived from the final reader position it is checking.
  let pillPage = null;
  if ((await pill.count()) > 0) {
    const before = await metrics();
    const beforeAnchor = await topVisibleMid();
    const beforeHidden = await pillHidden();
    await pill.evaluate((button) => button.click());
    await page.waitForTimeout(300);
    const after = await metrics();
    const afterHidden = await pillHidden();
    const rowTop = beforeAnchor ? await midTop(beforeAnchor.mid) : null;
    pillPage = { before, beforeAnchor, beforeHidden, after, afterHidden, rowTop };
  }
  verify(
    "SF-05c read spot held across the prepend",
    pillPage !== null &&
      pillPage.beforeAnchor !== null &&
      pillPage.rowTop !== null &&
      pillPage.after.h > pillPage.before.h &&
      Math.abs(pillPage.rowTop - pillPage.beforeAnchor.top) <= 6 &&
      Math.abs(
        (pillPage.after.top - pillPage.before.top) -
          (pillPage.after.h - pillPage.before.h),
      ) <= 6,
    pillPage ?? {},
  );
  const n2 = pillPage?.afterHidden ?? -1;
  verify(
    "SF-05d pill tap pages earlier history",
    pillPage !== null && n2 >= 0 && n2 < pillPage.beforeHidden,
    { n1: paged.n1, beforeHidden: pillPage?.beforeHidden, n2 },
  );

  // SF-05e: the window start is anchored by row identity. A new unattended
  // turn appended at the end must not evict the oldest mounted row while the
  // reader is paged back (fixed-suffix windowing otherwise shifts the whole
  // viewport upward by that row's height).
  const appendProbe = await tl.evaluate((el) => {
    const row = el.querySelector("[data-mid]");
    if (!row) return null;
    return { mid: row.dataset.mid, top: row.getBoundingClientRect().top };
  });
  await sendTurn("[mock:slow] append while paged back");
  await waitDone();
  await page.waitForTimeout(150);
  const appendProbeAfter = appendProbe
    ? await tl.evaluate((el, id) => {
        const row = el.querySelector(`[data-mid="${id}"]`);
        return row ? { present: true, top: row.getBoundingClientRect().top } : { present: false, top: null };
      }, appendProbe.mid)
    : { present: false, top: null };
  verify(
    "SF-05e end append keeps the anchored first row mounted",
    appendProbe !== null &&
      appendProbeAfter.present === true &&
      appendProbeAfter.top !== null &&
      Math.abs(appendProbeAfter.top - appendProbe.top) <= 2,
    { before: appendProbe, after: appendProbeAfter },
  );

  // SF-05f: exact-top landings really bypass the page cooldown. One
  // setup pill page leaves the twelve oldest (short) blocks hidden. Wheel
  // input alone then pages ten of them; the same fast gesture crosses that
  // short prepended page, lands exactly on scrollTop 0 inside 450ms, and
  // must load the final rows instead of stranding them. No pill click is
  // inside this loop, so a broken wheel-at-top path cannot be masked.
  if ((await pill.count()) > 0) {
    await pill.evaluate((button) => button.click());
    await page.waitForTimeout(300);
  }
  const setupHidden = await pillHidden();
  const drops = [];
  for (let i = 0; i < 16 && (await pillHidden()) > 0; i++) {
    const before = await pillHidden();
    await wheelUp(1, -1600, 0);
    await page.waitForTimeout(50);
    const after = await pillHidden();
    if (after >= 0 && after < before) {
      drops.push({ at: Date.now(), before, after, top: (await metrics()).top });
    }
  }
  const rapidExactTopPage =
    drops.length >= 2 && drops[1].at - drops[0].at >= 0 && drops[1].at - drops[0].at < 450;
  verify(
    "SF-05f exact-top wheel paging is not stranded",
    setupHidden > 10 && setupHidden <= 14 && (await pillHidden()) === 0 && rapidExactTopPage,
    { setupHidden, drops, pill: await pillHidden() },
  );

  // SF-06: a held pointer suppresses the growth snap even with the pin
  // armed — an attended send (Ctrl+Enter) while the press holds leaves
  // the reader where they put it; the next quiet growth after release
  // lands the pin again (frozen !isReaderInteracting).
  await tl.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await sendTurn("[mock:slow] re-pin setup");
  await waitDone();
  await wheelUp(6);
  await page.waitForTimeout(200);
  {
    const composer = page.locator(".composer textarea");
    await composer.fill("held [mock:slow] attended");
    const box = await tl.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.keyboard.press("Control+Enter");
    await page.waitForTimeout(600); // user row + chunks land while held
    const held = await metrics();
    await page.mouse.up();
    await waitDone();
    await page.waitForTimeout(300);
    mm = await metrics();
    verify(
      "SF-06 held pointer suppresses snap, release restores it",
      held.dist > 40 && mm.dist <= 2,
      { held, after: mm },
    );
  }

  // SF-07: a newly-outstanding question row re-pins a paged-back reader.
  await wheelUp(6);
  await page.waitForTimeout(200);
  await sendTurn("[mock:question] repin check");
  await waitSnap(
    (st) => st.threads.find((x) => x.id === tid)?.turn?.question?.status === "pending",
    "question pending",
  );
  await page.waitForTimeout(400);
  mm = await metrics();
  verify("SF-07 outstanding question re-pins", mm.dist <= 2, mm);
  await page.locator(".approval.question .qchoice").first().click();
  await page.locator(".approval.question button", { hasText: "Send" }).click();
  await waitDone();

  // SF-08: an approval row never re-pins on its own (frozen rule).
  await wheelUp(6);
  await page.waitForTimeout(200);
  await sendTurn("[mock:approval] hold");
  await waitSnap(
    (st) => st.threads.find((x) => x.id === tid)?.turn?.approval?.status === "pending",
    "approval pending",
  );
  await page.waitForTimeout(400);
  mm = await metrics();
  verify("SF-08 approval row does not re-pin", mm.dist > 40, mm);
  await page.getByRole("button", { name: "Allow once" }).click();
  await waitDone();

  // SF-09: a queued follow-up draining unattended never re-pins — only
  // an attended send does (frozen fetch-on-send).
  await wheelUp(6);
  await page.waitForTimeout(200);
  await sendTurn("[mock:slow] drain parent");
  await page.evaluate(
    (id) =>
      window.tivano.invoke("followUps:enqueue", {
        threadId: id,
        text: "[mock:slow] drained unattended",
      }),
    tid,
  );
  await waitDone(); // parent finishes, the queue drains on its own
  await waitDone(); // drained turn finishes
  await page.waitForTimeout(300);
  mm = await metrics();
  verify("SF-09 unattended drain does not re-pin", mm.dist > 40, mm);

  // SF-11/SF-12: exercise the eager-limit collapse itself. One minimap jump
  // to the head mounts all 110 turn blocks; jumping back to the newest block
  // re-arms follow, and the next streaming turn collapses the oversized
  // mounted window while pinned at the bottom. Removing those leading rows
  // shrinks the document and Chromium clamps scrollTop downward. That clamp
  // is not reader input: streaming must keep the tail pinned, and the hidden
  // history count must not drop as if the clamp had been a scroll-back page.
  await page.evaluate((id) => window.tivano.invoke("threads:select", { id }), collapseTid);
  await page.waitForSelector(".timeline", { timeout: 10000 });
  await page.waitForSelector(".minimap-tick", { timeout: 10000 });
  await page.waitForTimeout(500); // let the open grow and window-start seed settle
  const ticks = page.locator(".minimap-tick");
  const tickCount = await ticks.count();
  await ticks.first().evaluate((button) => button.click());
  await page.waitForSelector('[data-mid="cu1"]', { timeout: 10000 });
  await page.waitForTimeout(250);
  await ticks.last().evaluate((button) => button.click());
  await page.waitForTimeout(250);
  const collapseBefore = await metrics();
  const collapseBeforeRows = await tl.evaluate((el) => el.querySelectorAll("[data-mid]").length);
  const collapseBeforeHidden = await pillHidden();
  await sendTurn("[mock:slow] eager collapse", collapseTid);
  await page.waitForFunction(
    () => document.querySelector(".history-pill") !== null,
    null,
    { timeout: 10000 },
  );
  await page.waitForTimeout(450); // streaming chunks land after the collapse clamp
  const collapseMid = await metrics();
  const collapseMidRows = await tl.evaluate((el) => el.querySelectorAll("[data-mid]").length);
  const collapseMidHidden = await pillHidden();
  verify(
    "SF-11 eager-limit collapse keeps streaming follow pinned",
    tickCount === 110 &&
      collapseBeforeHidden === 0 &&
      collapseBeforeRows > 96 &&
      collapseMidRows < collapseBeforeRows / 2 &&
      collapseMid.dist <= 2,
    {
      tickCount,
      before: { ...collapseBefore, rows: collapseBeforeRows, hidden: collapseBeforeHidden },
      mid: { ...collapseMid, rows: collapseMidRows, hidden: collapseMidHidden },
    },
  );
  await waitDone(collapseTid);
  const collapseAfter = await metrics();
  const collapseAfterHidden = await pillHidden();
  verify(
    "SF-12 collapse clamp does not release follow or page history",
    collapseAfter.dist <= 2 && collapseMidHidden >= 90 && collapseAfterHidden === collapseMidHidden,
    {
      mid: { ...collapseMid, rows: collapseMidRows, hidden: collapseMidHidden },
      after: { ...collapseAfter, hidden: collapseAfterHidden },
    },
  );

  const closed = await boundedClose(app, proc);
  check("SF-10", closed.exited, closed.outcome);
}


export async function runScrollFollowStandalone() {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const require = createRequire(join(root, "package.json"));
  const electronBin = require("electron");
  const outDir = resolveEvidenceDir({ explicit: process.env.E2E_EVIDENCE_DIR, sourceDir: root });
  const dataRoot = mkdtempSync(join(tmpdir(), "tivano-scroll-data-"));
  const env = { ...process.env, TIVANO_MOCK_TICK_MS: "80" };
  delete env.ELECTRON_RUN_AS_NODE;

  const instances = [];
  const pageErrors = [];
  const results = [];
  const check = (name, ok, detail = "") => {
    results.push({ name, ok, detail });
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
  };
  const launch = async (overrides = {}, label = "scroll-follow") => {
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
    await runScrollFollowChecks({
      launch,
      instances,
      snap,
      check,
      boundedClose: closeBound,
      dataRoot,
    });
  } catch (err) {
    runError = err;
    console.error("scroll-follow e2e failure:", err);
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
      const r = await closeBound(app, proc, { closeMs: 8000, exitMs: 5000, killWaitMs: 3000 });
      ledger.exited = r.exited;
      ledger.outcome = `cleanup:${r.outcome}${r.killed ? "+killed" : ""}`;
      if (!r.exited) allExited = false;
    }
  }

  const failed = results.filter((r) => !r.ok);
  const success = failed.length === 0 && !runError && allExited && pageErrors.length === 0;
  writeFileSync(
    join(outDir, "scroll-follow-e2e-results.json"),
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
  } else {
    console.log(`failure evidence kept: data root ${dataRoot}`);
  }
  console.log(`\n${results.length - failed.length}/${results.length} scroll-follow e2e checks passed`);
  return success ? 0 : 1;
}
