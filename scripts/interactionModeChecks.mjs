// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-10-29.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F06 build/plan interaction-mode e2e — OFFLINE Codex fixture only: the
// Build/Plan toggle is per-thread, maps to frozen collaborationMode.mode
// ("default"/"plan") on turn/start (fixture echoes [cm=...]), persists
// across restart, and never implies real provider enforcement.

import { join } from "node:path";

export async function runInteractionModeChecks({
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
  const newCodexThread = async (page, name) => {
    await page.evaluate((n) => window.tivano.invoke("projects:create", { name: n }), name);
    await page.waitForSelector(`button[title="New thread in ${name}"]`);
    await page.locator(`button[title="New thread in ${name}"]`).click();
    await page.waitForSelector(".chat-head .chat-title-btn");
    return (await snap(page)).selectedThreadId;
  };
  const sendAndCollect = async (page, threadId, text) => {
    await page.locator(".composer textarea").fill(text);
    await page.keyboard.press("Enter");
    const s = await waitSnapshot(page, (x) => {
      const t = x.threads.find((y) => y.id === threadId)?.turn;
      return t?.status === "done" || t?.status === "error";
    });
    const th = s.threads.find((x) => x.id === threadId);
    return th?.messages.at(-1)?.content ?? "";
  };
  // P0-12: the segmented control is gone — plan mode flips with its
  // shortcut (Ctrl+Shift+P) or the built-in /plan suggestion, and the
  // composer shows it through the placeholder copy.
  const planPlaceholder = "Describe what you want to plan";
  const askPlaceholder = () =>
    page.locator(".composer textarea").getAttribute("placeholder");
  const togglePlanShortcut = async () => {
    const mod = process.platform === "darwin" ? "Meta" : "Control";
    await page.keyboard.press(`${mod}+Shift+P`);
  };
  const togglePlanSlash = async () => {
    await page.locator(".composer textarea").fill("/plan");
    await page.waitForSelector('.suggest-menu .suggest-row', { timeout: 5000 });
    await page.locator(".composer textarea").press("Enter");
  };

  // --- session I1: default build, plan on the wire, toggle back ---------
  let s = await launch({}, "s-imode-a");
  instances.push(s);
  let { app, proc, ledger } = s;
  let page = await app.firstWindow();
  await page.waitForSelector(".sidebar-head", { timeout: 15000 });
  await page.evaluate(() => window.tivano.invoke("settings:set", { language: "en" }));
  const tid = await newCodexThread(page, "IMode Proj");

  await page.waitForSelector(".composer textarea", { timeout: 10000 });
  verify(
    "interaction mode defaults to build",
    (await askPlaceholder()) !== planPlaceholder,
    await askPlaceholder(),
  );
  const echo1 = await sendAndCollect(page, tid, "default imode");
  verify(
    "build turn → collaborationMode.mode=default on the wire",
    echo1.includes("[cm=default]"),
    echo1,
  );

  await togglePlanShortcut();
  await waitSnapshot(
    page,
    (x) => x.threads.find((y) => y.id === tid)?.interactionMode === "plan",
  );
  verify("plan mode persisted in the snapshot", true);
  verify(
    "placeholder switches to plan copy",
    (await askPlaceholder()) === planPlaceholder,
    await askPlaceholder(),
  );
  const echo2 = await sendAndCollect(page, tid, "plan imode");
  verify(
    "plan turn → collaborationMode.mode=plan on the wire",
    echo2.includes("[cm=plan]"),
    echo2,
  );

  await togglePlanSlash();
  await waitSnapshot(
    page,
    (x) => x.threads.find((y) => y.id === tid)?.interactionMode === "build",
  );
  verify("/plan toggles back to build", true);
  const echo3 = await sendAndCollect(page, tid, "back to build");
  verify("build restores default on the wire", echo3.includes("[cm=default]"), echo3);

  await togglePlanSlash();
  await waitSnapshot(
    page,
    (x) => x.threads.find((y) => y.id === tid)?.interactionMode === "plan",
  );
  await page.screenshot({ path: join(outDir, "83-interaction-mode.png") });
  let c = await boundedClose(app, proc);
  ledger.exited = c.exited;
  ledger.outcome = c.outcome;
  verify("imode-a exited cleanly", c.exited && c.outcome === "resolved", c.outcome);

  // --- session I2: restart keeps plan; zh labels -------------------------
  s = await launch({}, "s-imode-b");
  instances.push(s);
  ({ app, proc, ledger } = s);
  page = await app.firstWindow();
  await page.waitForSelector(".sidebar-head", { timeout: 15000 });
  await waitSnapshot(
    page,
    (x) => x.threads.find((y) => y.id === tid)?.interactionMode === "plan",
  );
  verify("interaction mode persisted across restart", true);
  await page.evaluate((id) => window.tivano.invoke("threads:select", { id }), tid);
  await page.waitForSelector(".composer textarea", { timeout: 10000 });
  verify(
    "composer reflects the persisted plan mode",
    (await askPlaceholder()) === planPlaceholder,
    await askPlaceholder(),
  );
  const echo4 = await sendAndCollect(page, tid, "after restart");
  verify(
    "resumed thread turn still carries plan mode",
    echo4.includes("[cm=plan]"),
    echo4,
  );

  await page.evaluate(() => window.tivano.invoke("settings:set", { language: "zh-Hans" }));
  await page.waitForSelector(".composer textarea", { timeout: 10000 });
  const zhPlan = await askPlaceholder();
  verify("zh-Hans plan placeholder renders", zhPlan === "描述你想规划的内容", zhPlan);
  await page.screenshot({ path: join(outDir, "84-interaction-mode-zh.png") });
  c = await boundedClose(app, proc);
  ledger.exited = c.exited;
  ledger.outcome = c.outcome;
  verify("imode-b exited cleanly", c.exited && c.outcome === "resolved", c.outcome);
}
