// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// A62 e2e — P2-86 retired merge-link handoff plus the remaining legacy
// helper-panel behavior. Pull-request links now have only the ordinary Open
// Link / Copy link rows and never spawn a thread. Plain helper threads can
// still exist in stores written before the retirement, so their close/show,
// docking, resize and restart behavior remains covered with a seeded legacy
// record. Synthetic provider only — nothing here proves a real forge CLI runs.

import { injectLegacyHelper } from "./legacyHelperFixture.mjs";

export async function runHelperChecks({
  launch,
  instances,
  snap,
  check,
  boundedClose,
  dataRoot,
}) {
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
  const helperOf = (s, parentId) =>
    s.threads.find((t) => t.parentThreadId === parentId);

  const s1 = await launch({}, "helper-main");
  instances.push(s1);
  const { app, proc } = s1;
  const page = await app.firstWindow();
  await page.waitForSelector(".sidebar-head", { timeout: 15000 });
  await page.evaluate(() =>
    window.tivano.invoke("settings:set", { language: "en" }),
  );

  const tid = await page.evaluate(() =>
    window.tivano
      .invoke("threads:create", { projectId: null, title: "merge parent" })
      .then((t) => t.id),
  );
  await page.locator(".thread-list .row", { hasText: "merge parent" }).click();
  await page.locator(".chat > .composer textarea").waitFor();
  const githubUrl = "https://github.com/acme/shop/pull/95";
  await page
    .locator(".chat > .composer textarea")
    .fill(`please land [the PR](${githubUrl}) when green`);
  await page.locator(".chat > .composer button.primary").click();
  await waitSnap(
    page,
    (s) => s.threads.find((x) => x.id === tid)?.turn?.status === "done",
  );

  // P86-01: a GitHub pull-request link is an ordinary web link now.
  const link = page.locator("a[data-md-link]", { hasText: "the PR" }).first();
  await link.waitFor();
  await link.click({ button: "right" });
  await page.waitForSelector(".link-pop", { timeout: 5000 });
  const rows = await page
    .locator(".link-pop .suggest-row .suggest-name")
    .allInnerTexts();
  verify(
    "P86-01 pull-request popover has only Open Link and Copy link",
    rows.join("|") === "Open Link|Copy link",
    rows,
  );
  verify(
    "P86-02 Open Link stays enabled",
    await page.locator(".link-pop .suggest-row", { hasText: "Open Link" }).isEnabled(),
  );

  // Copy is safe to dispatch and proves the row still acts on the real href.
  await page.locator(".link-pop .suggest-row", { hasText: "Copy link" }).click();
  await page.waitForSelector(".link-pop", { state: "detached", timeout: 5000 });
  const clip = await page.evaluate(() =>
    navigator.clipboard.readText().catch((e) => `err:${e}`),
  );
  verify("P86-03 Copy link still writes the pull-request href", clip === githubUrl, clip);
  const afterCopy = await snap(page);
  verify(
    "P86-04 copying a pull-request link spawns no helper",
    afterCopy.threads.filter((t) => t.parentThreadId === tid).length === 0,
    afterCopy.threads.map((t) => ({ id: t.id, parentThreadId: t.parentThreadId })),
  );

  // P86-05: the GitLab !n shape is retired too — there is no separate row.
  await page.locator(".chat > .composer textarea").fill(
    "and [the MR](https://gl.example.com/grp/tool/-/merge_requests/7) too",
  );
  await page.locator(".chat > .composer button.primary").click();
  await waitSnap(
    page,
    (s) => s.threads.find((x) => x.id === tid)?.turn?.status === "done",
  );
  const gl = page.locator("a[data-md-link]", { hasText: "the MR" }).first();
  await gl.click({ button: "right" });
  await page.waitForSelector(".link-pop", { timeout: 5000 });
  const rows2 = await page
    .locator(".link-pop .suggest-row .suggest-name")
    .allInnerTexts();
  verify(
    "P86-05 GitLab link has no Merge !n row",
    rows2.join("|") === "Open Link|Copy link",
    rows2,
  );
  await page.keyboard.press("Escape");
  await page.waitForSelector(".link-pop", { state: "detached", timeout: 5000 });

  // Seed the shape a pre-removal store can legitimately contain. Production
  // cannot create it any more; persistence and panel behavior still matter.
  await boundedClose(app, proc);
  const legacy = injectLegacyHelper(dataRoot, {
    parentId: tid,
    title: "Legacy helper",
    isInPanel: false,
  });

  const s2 = await launch({}, "helper-legacy");
  instances.push(s2);
  const page2 = await s2.app.firstWindow();
  await page2.waitForSelector(".sidebar-head", { timeout: 15000 });
  const st1 = await waitSnap(page2, (s) => helperOf(s, tid) !== undefined);
  const helper = helperOf(st1, tid);
  verify(
    "HB-01 legacy helper binding persists across restart",
    helper.id === legacy.id && helper.parentThreadId === tid && helper.isInPanel === false,
    { id: helper.id, parentThreadId: helper.parentThreadId, isInPanel: helper.isInPanel },
  );
  await page2.locator(".row.helper-row", { hasText: "Legacy helper" }).waitFor();

  await page2.evaluate(
    (id) => window.tivano.invoke("threads:show-helper", { id }),
    helper.id,
  );
  await page2.waitForSelector(".helper-panel", { timeout: 5000 });
  const shown = await waitSnap(page2, (s) => helperOf(s, tid)?.isInPanel === true);
  const panelText = await page2.locator(".helper-head").innerText();
  verify(
    "HB-02 show-helper opens the legacy helper panel beside its parent",
    helperOf(shown, tid)?.isInPanel === true &&
      shown.selectedThreadId === tid &&
      panelText.includes("Legacy helper"),
    { selectedThreadId: shown.selectedThreadId, panelText },
  );

  await page2.locator(".helper-close").click();
  await page2.waitForSelector(".helper-panel", { state: "detached", timeout: 5000 });
  const folded = await waitSnap(page2, (s) => helperOf(s, tid)?.isInPanel === false);
  verify(
    "HB-03 closing folds the legacy helper back under its parent",
    helperOf(folded, tid)?.isInPanel === false,
    helperOf(folded, tid)?.isInPanel,
  );

  // Reopen for the floating-panel geometry checks.
  await page2.evaluate(
    (id) => window.tivano.invoke("threads:show-helper", { id }),
    helper.id,
  );
  await page2.waitForSelector(".helper-panel", { timeout: 5000 });
  await page2.waitForFunction(
    () =>
      parseFloat(
        getComputedStyle(document.querySelector(".chat-row")).paddingRight,
      ) > 400,
    undefined,
    { timeout: 5000 },
  );
  const stackBox = await page2.locator(".chat-stack").boundingBox();
  const panelBox = await page2.locator(".helper-panel").boundingBox();
  const pos = await page2
    .locator(".helper-panel")
    .evaluate((el) => getComputedStyle(el).position);
  const padR = await page2
    .locator(".chat-row")
    .evaluate((el) => parseFloat(getComputedStyle(el).paddingRight));
  verify(
    "HB-10 panel floats docked right, chat keeps clear",
    pos === "absolute" &&
      (await page2.locator(".helper-panel").getAttribute("data-corner")) === "tr" &&
      (await page2.locator(".helper-panel").getAttribute("data-dock-side")) === "right" &&
      padR > 400 &&
      panelBox.x + panelBox.width <= stackBox.x + stackBox.width + 1 &&
      panelBox.y >= stackBox.y,
    { pos, padR, panelBox, stackBox },
  );

  // HB-11: drag the head strip to the bottom-left → snaps to bl, the
  // reservation flips to the left padding.
  const head = await page2.locator(".helper-head").boundingBox();
  const pb = await page2.locator(".helper-panel").boundingBox();
  const grabDX = head.x + head.width * 0.4 - pb.x;
  const grabDY = head.y + head.height * 0.5 - pb.y;
  const blY = stackBox.height - 8 - pb.height;
  await page2.mouse.move(pb.x + grabDX, pb.y + grabDY);
  await page2.mouse.down();
  await page2.mouse.move(stackBox.x + 20 + grabDX, stackBox.y + blY + grabDY, { steps: 10 });
  await page2.mouse.up();
  await page2.waitForFunction(
    () =>
      document.querySelector(".helper-panel")?.dataset.corner === "bl" &&
      parseFloat(
        getComputedStyle(document.querySelector(".chat-row")).paddingLeft,
      ) > 400,
    undefined,
    { timeout: 5000 },
  );
  const padL = await page2
    .locator(".chat-row")
    .evaluate((el) => parseFloat(getComputedStyle(el).paddingLeft));
  verify(
    "HB-11 drag docks bottom-left, reservation flips left",
    (await page2.locator(".helper-panel").getAttribute("data-dock-side")) === "left" &&
      padL > 400,
    padL,
  );

  // HB-12: inside ±56px of the centerline the side does not flip; past it,
  // it does. From bl: nudge center to mx-30 (still left), then mx+100 (br).
  const w = pb.width;
  const h = pb.height;
  const mx = stackBox.width / 2;
  const originFor = (cx, cy) => ({ x: cx - w / 2, y: cy - h / 2 });
  const pbNow = async () => page2.locator(".helper-panel").boundingBox();
  const dragCorner = async (cx, cy) => {
    const o = originFor(cx, cy);
    const cur = await pbNow();
    await page2.mouse.move(cur.x + grabDX, cur.y + grabDY);
    await page2.mouse.down();
    await page2.mouse.move(stackBox.x + o.x + grabDX, stackBox.y + o.y + grabDY, { steps: 10 });
    await page2.mouse.up();
  };
  await dragCorner(mx - 30, stackBox.height - 8 - h / 2);
  await new Promise((r) => setTimeout(r, 150));
  const c1 = await page2.locator(".helper-panel").getAttribute("data-corner");
  await dragCorner(mx + 100, stackBox.height - 8 - h / 2);
  await page2.waitForFunction(
    () => document.querySelector(".helper-panel")?.dataset.corner === "br",
    undefined,
    { timeout: 5000 },
  );
  const c2 = await page2.locator(".helper-panel").getAttribute("data-corner");
  verify(
    "HB-12 dock corner keeps side inside the slack band",
    c1 === "bl" && c2 === "br",
    { c1, c2 },
  );

  // HB-13: the grip resizes the panel and persists the fitted size.
  const grip = await page2.locator(".helper-grip").boundingBox();
  const before = await pbNow();
  await page2.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await page2.mouse.down();
  await page2.mouse.move(
    grip.x + grip.width / 2 + 80,
    grip.y + grip.height / 2 + 40,
    { steps: 8 },
  );
  await page2.mouse.up();
  const st6 = await waitSnap(
    page2,
    (s) => s.settings.helperPanelSize?.width >= 470,
  );
  const after = await pbNow();
  verify(
    "HB-13 grip resizes and persists helperPanelSize",
    after.width > before.width + 60 &&
      st6.settings.helperPanelSize.width === Math.round(after.width),
    { before: before.width, after: after.width, size: st6.settings.helperPanelSize },
  );

  // HB-14: the dragged size and the legacy binding survive a restart.
  const savedSize = st6.settings.helperPanelSize;
  await boundedClose(s2.app, s2.proc);
  const s3 = await launch({}, "helper-float-restart");
  instances.push(s3);
  const page3 = await s3.app.firstWindow();
  await page3.waitForSelector(".sidebar-head", { timeout: 15000 });
  const st7 = await waitSnap(page3, (s) => helperOf(s, tid) !== undefined);
  verify(
    "HB-14 helperPanelSize and binding persist across restart",
    st7.settings.helperPanelSize?.width === savedSize.width &&
      st7.settings.helperPanelSize?.height === savedSize.height &&
      helperOf(st7, tid)?.id === helper.id,
    { size: st7.settings.helperPanelSize, helperId: helperOf(st7, tid)?.id },
  );
  await boundedClose(s3.app, s3.proc);
}
