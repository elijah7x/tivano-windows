// Test-only delayed IPC responses exercise the real renderer after the
// real-Git integration assertions. These handlers exist only in the final
// isolated Electron test process, which is closed immediately afterward.
// P0-16 migration: the committed surface is the floating Toolbox Changes · Git
// tab. Snapshot/action coverage therefore targets ToolboxGit, while diff
// rendering coverage targets the embedded thread-changes inspector; there is
// no longer a separate .git-panel route to probe.
import { join } from "node:path";

export async function runGitPanelChecks({ app, page, projectId, outDir, check }) {
  const verify = (name, ok, detail) => {
    check(name, ok, detail === undefined ? "" : JSON.stringify(detail));
    if (!ok) throw new Error(name);
  };
  const settle = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  await page.evaluate(() => window.tivano.invoke("settings:set", { language: "en", theme: "system", appearanceMode: "light" }));

  const entry = (n, path = "alpha.txt") => ({
    id: `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    path,
    kind: "modified",
    staged: "M",
    unstaged: "M",
    unmerged: false,
    untracked: false,
    canDiffStaged: true,
    canDiffWorktree: true,
  });
  const snapshot = (n, label, count, extra = {}) => ({
    projectId,
    snapshotId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    capturedAt: Date.now(),
    kind: "ready",
    branch: { name: label, detached: false, unborn: false },
    limitations: [],
    entries: Array.from({ length: count }, (_, i) => entry(n * 100 + i, i === 0 ? "alpha.txt" : `file-${i}.txt`)),
    ...extra,
  });

  await app.evaluate(({ ipcMain }) => {
    globalThis.__toolboxGitUi = { refresh: [], changes: [], list: [], diff: [] };
    for (const [channel, key] of [
      ["git:refresh", "refresh"],
      ["checkpoints:changes", "changes"],
      ["checkpoints:list", "list"],
      ["checkpoints:changes-diff", "diff"],
    ]) {
      ipcMain.removeHandler(channel);
      ipcMain.handle(channel, (_e, p) => new Promise((resolve, reject) => globalThis.__toolboxGitUi[key].push({ p, resolve, reject })));
    }
  });
  const waitCalls = async (key, n) => {
    const end = Date.now() + 5000;
    while (Date.now() < end) {
      const count = await app.evaluate((_e, k) => globalThis.__toolboxGitUi[k].length, key);
      if (count >= n) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    const calls = await app.evaluate(() => Object.fromEntries(Object.entries(globalThis.__toolboxGitUi ?? {}).map(([k, v]) => [k, v.length]))).catch(() => null);
    const text = await page.locator(".toolbox-pop").innerText().catch(() => "");
    throw Error(`${key} request not received ${n}: calls=${JSON.stringify(calls)} text=${text.slice(0, 500)}`);
  };
  const emitSnapshot = (snap) => app.evaluate(
    ({ BrowserWindow }, value) => BrowserWindow.getAllWindows()[0].webContents.send("tivano:event", { type: "git-snapshot", snapshot: value }),
    snap,
  );
  const resolve = (key, i, value) => app.evaluate(
    (_e, args) => globalThis.__toolboxGitUi[args.key][args.i].resolve(args.value),
    { key, i, value },
  );
  const callCount = (key) => app.evaluate((_e, k) => globalThis.__toolboxGitUi[k].length, key);
  // Strict-mode development effects may mount the same visible surface twice.
  // Answer every pending identical summary/refresh request; generation guards
  // in the renderer decide which one is live, exactly as with real IPC races.
  const resolveAll = async (key, value) => {
    const count = await callCount(key);
    for (let i = 0; i < count; i += 1) await resolve(key, i, value);
  };
  const reject = (key, i, message) => app.evaluate(
    (_e, args) => globalThis.__toolboxGitUi[args.key][args.i].reject(new Error(args.message)),
    { key, i, message },
  );

  // Force a fresh mount so the delayed handlers see the same calls the real
  // surface makes when Ctrl+D opens Changes · Git.
  if (await page.locator(".toolbox-pop").count()) {
    await page.keyboard.press("Control+D");
    await page.waitForSelector(".toolbox-pop", { state: "detached", timeout: 5000 });
  }
  await page.keyboard.press("Control+D");
  await page.locator(".toolbox-pop .toolbox-git").waitFor({ timeout: 5000 });
  await waitCalls("refresh", 1);

  await emitSnapshot(snapshot(2, "newer-event", 3));
  await page.waitForFunction(() => document.querySelector(".toolbox-git-state")?.textContent?.includes("3 changed files"));
  await resolveAll("refresh", snapshot(1, "old-refresh", 1));
  await settle();
  verify(
    "late refresh cannot replace a newer Git snapshot event",
    (await page.locator(".toolbox-git-state").innerText()).includes("3 changed files"),
  );

  await emitSnapshot(snapshot(3, "main", 1));
  await page.waitForFunction(() => document.querySelector(".toolbox-git-state")?.textContent?.includes("1 changed file"));
  const actionTitles = await page.locator(".toolbox-git-btn[data-action]").evaluateAll((buttons) =>
    Object.fromEntries(buttons.map((button) => [button.dataset.action, { disabled: button.disabled, title: button.title }])),
  );
  verify("Toolbox commit action is enabled for a dirty ready snapshot", actionTitles.commit?.disabled === false, actionTitles);
  verify(
    "Toolbox push and pull-request actions explain the missing origin remote",
    actionTitles.push?.disabled === true && actionTitles.push?.title === "Add an origin remote first" &&
      actionTitles.pullRequest?.disabled === true && actionTitles.pullRequest?.title === "Add an origin remote first",
    actionTitles,
  );

  // Embedded thread-changes diff rendering: resolve the mounted summary,
  // then reload the one file card for oversized and failure states.
  await waitCalls("changes", 1);
  await waitCalls("list", 1);
  await resolveAll("list", []);
  await resolveAll("changes", {
    files: [{ path: "alpha.txt", additions: 1, deletions: 1, binary: false }],
    additions: 1,
    deletions: 1,
  });
  await waitCalls("diff", 1);
  await resolve("diff", 0, {
    kind: "text",
    path: "alpha.txt",
    patch: "diff --git a/alpha.txt b/alpha.txt\n--- a/alpha.txt\n+++ b/alpha.txt\n@@ -1 +1 @@\n-old value\n+new value 中文\n+<img src=x onerror=\"alert(1)\">\n context\n",
  });
  await page.locator(".thread-changes-embedded .git-patch").waitFor({ timeout: 5000 });
  verify(
    "thread-change diff markup is escaped",
    (await page.locator(".thread-changes-embedded .git-patch img").count()) === 0 &&
      (await page.locator(".thread-changes-embedded .git-patch").innerText()).includes("<img"),
  );

  for (const appearanceMode of ["light", "dark"]) {
    await page.evaluate((mode) => window.tivano.invoke("settings:set", { theme: "system", appearanceMode: mode }), appearanceMode);
    await settle();
    const contrast = await page.evaluate(() => {
      const c = document.createElement("canvas");
      c.width = c.height = 1;
      const ctx = c.getContext("2d");
      const panel = getComputedStyle(document.querySelector(".toolbox-pop")).backgroundColor;
      const lum = (rgb) => rgb.map((v) => {
        v /= 255;
        return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      }).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
      return ["pl", "mi", "hn", "ctx"].map((cls) => {
        const el = document.querySelector(`.thread-changes-embedded .git-patch .${cls}`);
        if (!el || !ctx) return { cls, ratio: 0 };
        const style = getComputedStyle(el);
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = panel;
        ctx.fillRect(0, 0, 1, 1);
        ctx.fillStyle = style.backgroundColor;
        ctx.fillRect(0, 0, 1, 1);
        const bg = Array.from(ctx.getImageData(0, 0, 1, 1).data).slice(0, 3);
        ctx.fillStyle = style.color;
        ctx.fillRect(0, 0, 1, 1);
        const fg = Array.from(ctx.getImageData(0, 0, 1, 1).data).slice(0, 3);
        const a = lum(bg);
        const b = lum(fg);
        return { cls, ratio: (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) };
      });
    });
    verify(`${appearanceMode} thread-change diff contrast`, contrast.every((x) => x.ratio >= 4.5), contrast);
    await page.screenshot({ path: join(outDir, `32-git-ui-${appearanceMode}-en.png`) });
  }

  const row = page.locator('.thread-changes-embedded .tc-file-row[title="alpha.txt"]');
  await row.click(); // collapse
  await row.click(); // reload
  await waitCalls("diff", 2);
  await resolve("diff", 1, { kind: "oversized", path: "alpha.txt" });
  await page.waitForFunction(() => document.querySelector(".thread-changes-embedded")?.textContent?.includes("Diff is too large"));
  verify("oversized thread-change diff has a visible state", true);

  await row.click();
  await row.click();
  await waitCalls("diff", 3);
  await reject("diff", 2, "injected diff failure");
  await page.waitForFunction(() => document.querySelector(".thread-changes-embedded")?.textContent?.includes("Diff unavailable"));
  verify("failed thread-change diff has a visible state", true);
  verify(
    "handled diff error stays inside the Toolbox",
    (await page.locator(".app-error").count()) === 0,
    await page.locator(".app-error").innerText().catch(() => ""),
  );

  await page.evaluate(() => window.tivano.invoke("settings:set", { language: "zh-Hans" }));
  await page.waitForFunction(() =>
    document.querySelector(".thread-changes-embedded")?.textContent?.includes("全部改动") &&
    document.querySelector(".toolbox-git")?.textContent?.includes("创建 PR"),
  );
  await page.screenshot({ path: join(outDir, "33-git-ui-dark-zh.png") });
  verify("Chinese Toolbox changes controls visible", true);
}
