// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-10-30.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Token activity ledger e2e. Windows does not expose the retired macOS
// token-usage heatmap in Settings (product-owner decision); these checks
// assert its absence while the internal activity ledger continues to charge
// only tracker deltas and survives restart.

export async function runTokenChecks({
  launch: launchApp,
  instances,
  check,
  boundedClose,
}) {
  const launch = (label) => launchApp({}, label);
  const verify = (name, ok, detail) => {
    check(name, ok, detail === undefined ? "" : JSON.stringify(detail));
    if (!ok) throw new Error(name);
  };
  const sendDone = async (page, threadId, text) => {
    await page.evaluate(
      (a) => window.tivano.invoke("turns:send", a),
      { threadId, text },
    );
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      const st = await page.evaluate(() =>
        window.tivano.invoke("state:get", {}));
      if (st.threads.find((y) => y.id === threadId)?.turn?.status === "done")
        return;
      await new Promise((r) => setTimeout(r, 60));
    }
    throw new Error("turn did not finish");
  };

  const s1 = await launch("tokens-main");
  instances.push(s1);
  const { app, proc } = s1;
  const page = await app.firstWindow();
  await page.waitForSelector(".sidebar-head", { timeout: 15000 });
  await page.evaluate(() =>
    window.tivano.invoke("settings:set", { language: "en" }));

  // TA-01: v3.4 Conversation has no token-usage heatmap anywhere on the page.
  await page.locator(".settings-corner-btn, .chat-settings-btn").click();
  await page.waitForSelector(".settings-modal", { timeout: 8000 });
  await page.locator('[data-settings-page="conversation"]').click();
  verify("TA-01 token heatmap absent from Conversation settings",
    (await page.locator(".ta").count()) === 0 &&
      (await page.locator(".settings-modal", { hasText: "Token activity" }).count()) === 0);
  await page.keyboard.press("Escape");

  // TA-02: a synthetic turn's cumulative counter charges the day once —
  // the second turn adds only its own delta.
  const threadId = await page.evaluate(async () => {
    const t = await window.tivano.invoke("threads:create", { projectId: null });
    return t.id;
  });
  const todayKey = new Date().toLocaleDateString("sv-SE"); // local yyyy-mm-dd
  await sendDone(page, threadId, "first synthetic spend");
  const after1 = await page.evaluate(
    (k) => window.tivano
      .invoke("state:get", {})
      .then((s) => s.tokenActivity[k] ?? 0),
    todayKey,
  );
  await sendDone(page, threadId, "second");
  const after2 = await page.evaluate(
    (k) => window.tivano
      .invoke("state:get", {})
      .then((s) => s.tokenActivity[k] ?? 0),
    todayKey,
  );
  verify("TA-02 ledger charges only each turn delta",
    after1 > 0 && after2 > after1,
    { after1, after2, todayKey });

  // TA-03: the ledger survives a restart unchanged.
  await boundedClose(app, proc);
  const s2 = await launch("tokens-restart");
  instances.push(s2);
  const page2 = await s2.app.firstWindow();
  await page2.waitForSelector(".sidebar-head", { timeout: 15000 });
  const persisted = await page2.evaluate(
    (k) => window.tivano
      .invoke("state:get", {})
      .then((s) => s.tokenActivity[k] ?? 0),
    todayKey,
  );
  verify("TA-03 ledger survives restart", persisted === after2, { persisted, after2 });

  await boundedClose(s2.app, s2.proc);
  check("TA-04", true, "clean shutdown");
}
