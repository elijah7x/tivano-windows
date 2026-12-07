// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-07.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F05 remainder e2e — frozen @-mention suggestions (workspace index →
// scored rows → "@path " draft insertion, TTL refresh on filesystem
// change), P2-66 popup placement/readability, and the frozen downloads
// popover (recent list, id-scoped attach through main, Choose Files…
// pass-through, recentDownloadsPicker setting gate, zh-Hans).
// Synthetic files + the test-env directory seams only — nothing real.

import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, basename, delimiter } from "node:path";
import { randomUUID } from "node:crypto";

export async function runFileMentionChecks({
  launch,
  instances,
  snap,
  outDir,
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
  const setDraft = async (page, value) =>
    page.evaluate((v) => {
      const ta = document.querySelector(".composer textarea");
      const set = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value",
      ).set;
      set.call(ta, v);
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    }, value);

  // A bound workspace directory — git-init'd when the host has git so the
  // frozen ls-files path is exercised; node_modules is .gitignore'd so the
  // listing is identical under the enumerate fallback either way.
  const work = mkdtempSync(join(tmpdir(), "tivano-e2e-mention-"));
  mkdirSync(join(work, "src"), { recursive: true });
  writeFileSync(join(work, "src", "engine.ts"), "x\n");
  writeFileSync(join(work, "src", "engine-notes.md"), "x\n");
  writeFileSync(join(work, "src", "store.ts"), "x\n");
  writeFileSync(join(work, "README.md"), "x\n");
  const longDirRel = "src/similarly-named-files-with-a-very-long-parent-directory-name";
  const longPrefix = "alpha-common-prefix-with-many-shared-characters";
  mkdirSync(join(work, ...longDirRel.split("/")), { recursive: true });
  writeFileSync(
    join(work, ...longDirRel.split("/"), `${longPrefix}-shared-middle-first.ts`),
    "x\n",
  );
  writeFileSync(
    join(work, ...longDirRel.split("/"), `${longPrefix}-shared-middle-second.ts`),
    "x\n",
  );
  writeFileSync(join(work, ".gitignore"), "node_modules/\n.hidden/\n");
  mkdirSync(join(work, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(work, "node_modules", "pkg", "junk.js"), "x\n");
  mkdirSync(join(work, ".hidden"), { recursive: true });
  writeFileSync(join(work, ".hidden", "secret.ts"), "x\n");
  try {
    execFileSync("git", ["init", "-q"], { cwd: work });
  } catch {
    // No git on PATH — the enumerate fallback lists the same shape.
  }
  const workReal = realpathSync(work);

  // Deterministic downloads folder — the TIVANO_DOWNLOADS_DIR seam, same
  // class of test hook as TIVANO_TEST_ATTACH.
  const dl = mkdtempSync(join(tmpdir(), "tivano-e2e-downloads-"));
  const dlNames = ["alpha-report.pdf", "beta-photo.png", "gamma-notes.txt"];
  dlNames.forEach((n, i) => {
    const p = join(dl, n);
    writeFileSync(p, `download ${i} ${"x".repeat(100 * (i + 1))}\n`);
    const t = new Date(2026, 0, 10, 12, 0, 10 + i); // alpha oldest, gamma newest
    utimesSync(p, t, t);
  });
  writeFileSync(join(dl, ".hidden-dl"), "x\n");
  mkdirSync(join(dl, "a-folder"));

  // A file the "Choose Files…" pass-through picks via TIVANO_TEST_ATTACH.
  const pick = join(mkdtempSync(join(tmpdir(), "tivano-e2e-pick-")), "chosen.txt");
  writeFileSync(pick, "picked\n");

  // Seed the bound project + thread exactly like the folder checks.
  const pid = randomUUID();
  const tid = randomUUID();
  const doc = JSON.parse(readFileSync(join(dataRoot, "store.json"), "utf8"));
  doc.projects.push({
    id: pid,
    name: basename(workReal),
    createdAt: Date.now(),
    expanded: true,
    directory: workReal,
  });
  doc.threads.push({
    id: tid,
    projectId: pid,
    title: "mention thread",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [],
    turn: null,
    sessionGrants: [],
  });
  writeFileSync(join(dataRoot, "store.json"), JSON.stringify(doc));
  const grants = JSON.parse(
    readFileSync(join(dataRoot, "workspace-grants.json"), "utf8"),
  );
  grants.userGrants[pid] = workReal;
  writeFileSync(join(dataRoot, "workspace-grants.json"), JSON.stringify(grants));

  const s1 = await launch(
    {
      TIVANO_DOWNLOADS_DIR: realpathSync(dl),
      TIVANO_TEST_ATTACH: pick,
      TIVANO_TEST_EXTERNAL_OPEN: join(outDir, "external-opens.jsonl"),
      // Shrink the frozen 60s index freshness so FM-10..12 can watch the
      // refresh trigger fire without a real minute — same class of seam
      // as TIVANO_MOCK_TICK_MS.
      TIVANO_FILE_INDEX_FRESH_MS: "1500",
    },
    "mention-main",
  );
  instances.push(s1);
  const { app, proc } = s1;
  const page = await app.firstWindow();
  await page.waitForSelector(".sidebar-head", { timeout: 15000 });
  await page.evaluate(() =>
    window.tivano.invoke("settings:set", {
      language: "en",
      recentDownloadsPicker: true,
    }),
  );
  await page.evaluate((id) => window.tivano.invoke("threads:select", { id }), tid);
  await page.waitForSelector(".chat-head h1", { timeout: 10000 });
  await page.locator("textarea[aria-label='Message']").waitFor();

  // FM-01: "@" opens the Files suggestion menu over the workspace index.
  await setDraft(page, "@");
  await page.waitForSelector(".suggest-menu .suggest-row", { timeout: 8000 });
  const head = await page.locator(".suggest-menu .suggest-head").innerText();
  verify("FM-01 @ opens the Files menu", head === "Files", head);
  const allRows = await page.locator(".suggest-menu .suggest-row").allInnerTexts();
  verify(
    "FM-02 index bounded at 8, node_modules/.hidden excluded",
    allRows.length <= 8 &&
      allRows.every((r) => !r.includes("node_modules") && !r.includes("secret")),
    allRows,
  );
  await page.screenshot({ path: join(outDir, "mention-menu-en.png") });

  // FM-03: the query narrows; frozen ranking puts the name hits first.
  await setDraft(page, "@engine");
  await page.waitForFunction(
    () =>
      document.querySelector(".suggest-menu .suggest-row")?.textContent?.includes("engine"),
    { timeout: 8000 },
  );
  const engRows = await page
    .locator(".suggest-menu .suggest-row")
    .evaluateAll((rows) =>
      rows.map((row) => ({
        name: row.querySelector(".suggest-name")?.textContent ?? "",
        detail: row.querySelector(".suggest-detail")?.textContent ?? "",
        path: row.getAttribute("title") ?? "",
      })),
    );
  verify(
    "FM-03 frozen ranking — engine.ts names first, README out, parent detail",
    engRows.length >= 2 &&
      engRows[0].name === "engine.ts" &&
      engRows[1].name === "engine-notes.md" &&
      engRows.slice(0, 2).every((r) => r.detail === "src") &&
      !engRows.some((r) => r.path === "README.md"),
    engRows,
  );

  // FM-04: ArrowDown + Enter replaces "@query" with "@path ".
  await page.locator(".composer textarea").press("ArrowDown");
  await page.locator(".composer textarea").press("Enter");
  await page.waitForFunction(
    () => document.querySelector(".composer textarea").value.endsWith(" "),
    { timeout: 5000 },
  );
  const draft = await page.locator(".composer textarea").inputValue();
  verify(
    "FM-04 Enter picks the second row → '@path '",
    draft === `@${engRows[1].path} `,
    draft,
  );
  verify(
    "FM-05 menu closes after the pick",
    (await page.locator(".suggest-menu").count()) === 0,
  );

  // FM-06: Escape dismisses until the text changes again.
  await setDraft(page, "@store");
  await page.waitForSelector(".suggest-menu .suggest-row", { timeout: 8000 });
  await page.locator(".composer textarea").press("Escape");
  await page.waitForSelector(".suggest-menu", { state: "detached", timeout: 5000 });
  verify("FM-06 Escape dismisses", true);
  // "@stor" still matches store.ts — a changed draft reopens the menu.
  await setDraft(page, "@stor");
  await page.waitForSelector(".suggest-menu", { timeout: 8000 });
  verify("FM-06b a changed text reopens", true);
  await page.locator(".composer textarea").press("Escape");

  // FM-07: mouse pick inserts the same "@path " form.
  await setDraft(page, "read @read");
  await page.waitForSelector(".suggest-menu .suggest-row", { timeout: 8000 });
  await page.locator(".suggest-menu .suggest-row").first().dispatchEvent("mousedown");
  const draft7 = await page.locator(".composer textarea").inputValue();
  verify(
    "FM-07 mouse pick keeps surrounding text",
    draft7 === "read @README.md ",
    draft7,
  );

  // FM-08: the mention is draft text — send carries "@README.md" to the
  // provider verbatim (frozen: no implicit attach).
  await page.locator("button.primary").click();
  await waitSnap(
    page,
    (s) => s.threads.find((x) => x.id === tid)?.turn?.status === "done",
  );
  const sent = await snap(page);
  const reply = sent.threads
    .find((x) => x.id === tid)
    .messages.find((m) => m.role === "assistant")?.content ?? "";
  verify("FM-08 '@README.md' reaches the prompt", reply.includes("@README.md"), reply);

  // P2-66: narrowing changes height in place instead of re-anchoring the
  // menu; the row keeps the frozen 450px readable width when space allows.
  await setDraft(page, "@src");
  await page.waitForFunction(
    () => document.querySelectorAll(".suggest-menu .suggest-row").length >= 5,
    { timeout: 8000 },
  );
  const menuRect = async () =>
    page.evaluate(() => {
      const el = document.querySelector(".suggest-menu");
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return {
        left: r.left,
        top: r.top,
        width: r.width,
        height: r.height,
        right: r.right,
        bottom: r.bottom,
        opensAbove: el.getAttribute("data-opens-above"),
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
      };
    });
  const wideMenu = await menuRect();
  const anchorDelta = await page.evaluate(() => {
    const menu = document.querySelector(".suggest-menu");
    const ta = document.querySelector(".composer textarea");
    if (!menu || !ta) return null;
    return {
      delta: menu.getBoundingClientRect().left - ta.getBoundingClientRect().left,
      menuLeft: menu.getBoundingClientRect().left,
      textareaLeft: ta.getBoundingClientRect().left,
    };
  });
  verify(
    "FM-66a0 popup anchors at the active token inside the textarea",
    anchorDelta && anchorDelta.delta >= 8 && anchorDelta.delta <= 24,
    anchorDelta,
  );
  await setDraft(page, `@${longPrefix}`);
  await page.waitForFunction(
    () =>
      document.querySelectorAll(".suggest-menu .suggest-row").length === 2 &&
      [
        ...document.querySelectorAll(".suggest-menu .suggest-row"),
      ].every((row) => row.getAttribute("title")?.includes("alpha-common-prefix")),
    undefined,
    { timeout: 8000 },
  );
  const narrowMenu = await menuRect();
  verify(
    "FM-66a narrowing keeps side/left/width and only shrinks height",
    wideMenu &&
      narrowMenu &&
      wideMenu.opensAbove === "true" &&
      narrowMenu.opensAbove === wideMenu.opensAbove &&
      Math.abs(narrowMenu.left - wideMenu.left) <= 1 &&
      Math.abs(narrowMenu.width - wideMenu.width) <= 1 &&
      narrowMenu.height < wideMenu.height &&
      Math.abs((narrowMenu.top + narrowMenu.height) - (wideMenu.top + wideMenu.height)) <= 2,
    { wideMenu, narrowMenu },
  );
  verify(
    "FM-66b popup uses the wider readable frozen width",
    narrowMenu.width >= 440 && narrowMenu.width <= 450,
    narrowMenu,
  );

  const longRows = await page
    .locator(".suggest-menu .suggest-row")
    .evaluateAll((rows) =>
      rows.map((row) => ({
        name: row.querySelector(".suggest-name")?.textContent ?? "",
        detail: row.querySelector(".suggest-detail")?.textContent ?? "",
        path: row.getAttribute("title") ?? "",
      })),
    );
  verify(
    "FM-66c parent-only detail and middle truncation keep similar paths readable",
    longRows.length === 2 &&
      longRows.every((r) => r.path.includes("similarly-named-files")) &&
      longRows.every((r) => r.detail.startsWith("src/") && !r.detail.includes(".ts")) &&
      longRows.some((r) => r.name.includes("…") || r.detail.includes("…")),
    longRows,
  );

  const selectedContrast = async () =>
    page.evaluate(() => {
      const menu = document.querySelector(".suggest-menu");
      const row = document.querySelector(".suggest-menu .suggest-row.sel");
      const ink = row?.querySelector(".suggest-name");
      if (!menu || !row || !ink) return 0;
      const parse = (value) => {
        const colorMatch = value.match(
          /color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)/,
        );
        if (colorMatch) {
          return [
            Number.parseFloat(colorMatch[1]),
            Number.parseFloat(colorMatch[2]),
            Number.parseFloat(colorMatch[3]),
            colorMatch[4] === undefined ? 1 : Number.parseFloat(colorMatch[4]),
          ];
        }
        const m = value.match(/rgba?\(([^)]+)\)/);
        if (!m) return [0, 0, 0, 1];
        const parts = m[1].split(",").map((p) => Number.parseFloat(p));
        return [parts[0] / 255, parts[1] / 255, parts[2] / 255, parts.length > 3 ? parts[3] : 1];
      };
      const over = (fg, bg) => [
        fg[0] * fg[3] + bg[0] * (1 - fg[3]),
        fg[1] * fg[3] + bg[1] * (1 - fg[3]),
        fg[2] * fg[3] + bg[2] * (1 - fg[3]),
      ];
      const lum = (rgb) => {
        const lin = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
        return 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
      };
      const surface = parse(getComputedStyle(menu).backgroundColor);
      const selected = over(parse(getComputedStyle(row).backgroundColor), surface);
      const text = parse(getComputedStyle(ink).color);
      const l1 = lum(text);
      const l2 = lum(selected);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    });
  await page.evaluate(() =>
    window.tivano.invoke("settings:set", { appearanceMode: "dark" }),
  );
  await page.waitForFunction(
    () => document.documentElement.dataset.appearance === "dark",
    { timeout: 5000 },
  );
  const darkContrast = await selectedContrast();
  await page.evaluate(() =>
    window.tivano.invoke("settings:set", { appearanceMode: "light" }),
  );
  await page.waitForFunction(
    () => document.documentElement.dataset.appearance === "light",
    { timeout: 5000 },
  );
  const lightContrast = await selectedContrast();
  // (The computed color() form is parsed above because Chromium exposes
  // color-mix() in CSS Color 4 serialization rather than rgba().)
  verify(
    "FM-66d selected-row contrast remains readable in dark and light themes",
    darkContrast >= 4.5 && lightContrast >= 4.5,
    { darkContrast, lightContrast },
  );

  // A constrained window and textarea scrolling must leave the fixed frame
  // inside the viewport; the pure placement tests cover the exact flip math.
  await page.evaluate(() =>
    window.tivano.invoke("settings:set", { appearanceMode: "system" }),
  );
  await page.setViewportSize({ width: 460, height: 240 });
  await page.waitForFunction(
    () => window.innerWidth <= 470 && !!document.querySelector(".suggest-menu"),
    { timeout: 5000 },
  );
  const smallMenu = await menuRect();
  verify(
    "FM-66e small viewport clamps the popup on screen",
    smallMenu &&
      smallMenu.left >= -1 &&
      smallMenu.top >= -1 &&
      smallMenu.right <= smallMenu.innerWidth + 1 &&
      smallMenu.bottom <= smallMenu.innerHeight + 1,
    smallMenu,
  );
  await setDraft(page, `${"wrap line\n".repeat(12)}@${longPrefix}`);
  await page.waitForSelector(".suggest-menu .suggest-row", { timeout: 8000 });
  await page.evaluate(() => {
    const ta = document.querySelector(".composer textarea");
    ta.scrollTop = 0;
    ta.dispatchEvent(new Event("scroll", { bubbles: true }));
  });
  await page.waitForTimeout(120);
  const scrolledMenu = await menuRect();
  verify(
    "FM-66f textarea scroll keeps the mention popup clamped",
    scrolledMenu &&
      scrolledMenu.left >= -1 &&
      scrolledMenu.top >= -1 &&
      scrolledMenu.right <= scrolledMenu.innerWidth + 1 &&
      scrolledMenu.bottom <= scrolledMenu.innerHeight + 1,
    scrolledMenu,
  );
  await page.setViewportSize({ width: 1180, height: 800 });
  await page.waitForFunction(() => window.innerWidth >= 1100, { timeout: 5000 });
  await page.locator(".composer textarea").press("Escape");

  // FM-09: a directory-less thread's search is empty — no menu, no crash.
  const bareId = await page.evaluate(() =>
    window.tivano
      .invoke("threads:create", { projectId: null, title: "bare" })
      .then((t) => t.id),
  );
  await page.locator(".thread-list .row", { hasText: "bare" }).click();
  await page.locator("textarea[aria-label='Message']").waitFor();
  await setDraft(page, "@anything");
  await page.waitForTimeout(600);
  verify(
    "FM-09 unbound thread: no suggestions, IPC stays alive",
    (await page.locator(".suggest-menu").count()) === 0 &&
      (await page.evaluate(
        (id) => window.tivano.invoke("mention:search", { threadId: id, query: "x" }),
        bareId,
      )).paths.length === 0,
  );

  // ---- downloads popover -------------------------------------------------
  // The settings snapshot reaches clientStore a hop after the invoke
  // resolves — wait until the popover wrapper is in the DOM.
  await page.waitForFunction(() => !!document.querySelector(".dl-anchor"), {
    timeout: 8000,
  });
  // DL-01: the attach button opens the frozen popover, newest first.
  await page.locator(".attach-btn").click();
  await page.waitForSelector(".dl-menu .dl-row", { timeout: 8000 });
  // The action rows render immediately — wait out the loading state
  // before reading the item rows.
  await page.waitForSelector(".dl-loading", { state: "detached", timeout: 8000 });
  const dlHead = await page.locator(".dl-menu .suggest-head").innerText();
  verify("DL-01 popover header", dlHead === "Recent downloads", dlHead);
  const dlRows = await page.locator(".dl-menu .dl-row .suggest-name").allInnerTexts();
  // The reveal label follows the host platform, like DL-09: Finder on
  // macOS, File Explorer on Windows.
  const dlRowsJoined = dlRows.join("|");
  verify(
    "DL-02 newest-first listing, hidden/dir excluded, actions last",
    dlRowsJoined ===
      "gamma-notes.txt|beta-photo.png|alpha-report.pdf|Show in Finder|Choose Files…" ||
      dlRowsJoined ===
        "gamma-notes.txt|beta-photo.png|alpha-report.pdf|Show in File Explorer|Choose Files…",
    dlRows,
  );
  const sizes = await page.locator(".dl-menu .dl-size").allInnerTexts();
  verify("DL-03 real byte sizes render", sizes.every((s) => /B$|KB$|MB$/.test(s) || s === ""), sizes);
  await page.screenshot({ path: join(outDir, "downloads-popover-en.png") });

  // DL-04: picking a row attaches a real chip through main's resolver.
  await page.locator(".dl-menu .dl-row", { hasText: "gamma-notes.txt" }).dispatchEvent("mousedown");
  await page.locator(".attach-chip", { hasText: "gamma-notes.txt" }).waitFor();
  verify("DL-04 download row → attachment chip", true);

  // DL-05: Choose Files… passes through to the ordinary picker.
  await page.locator(".attach-btn").click();
  await page.locator(".dl-menu .dl-row", { hasText: "Choose Files…" }).dispatchEvent("mousedown");
  await page.locator(".attach-chip", { hasText: "chosen.txt" }).waitFor();
  verify("DL-05 Choose Files… reaches the native pick", true);

  // DL-06: a stale id resolves to nothing — no chip, honest report.
  const stale = await page.evaluate((id) =>
    window.tivano
      .invoke("downloads:attach", { threadId: id, ids: ["0:0:0"] })
      .catch((e) => ({ error: String(e) })),
    bareId,
  );
  verify(
    "DL-06 stale id attaches nothing",
    stale?.unresolved === 1 && stale?.attached?.length === 0,
    stale,
  );

  // DL-07: reveal invokes main's openPath on the real downloads dir.
  const revealed = await page.evaluate(() =>
    window.tivano.invoke("downloads:reveal", {}).then(() => "ok").catch((e) => String(e)),
  );
  const dlRecs = existsSync(join(outDir, "external-opens.jsonl"))
    ? readFileSync(join(outDir, "external-opens.jsonl"), "utf8")
        .trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];
  verify(
    "DL-07 reveal recorded on the test dir",
    revealed === "ok" &&
      dlRecs.some((r) => r.action === "openPath" && r.target === realpathSync(dl)),
    { revealed, dlRecs },
  );

  // DL-08: the setting gate — off means the button is the plain picker.
  await page.evaluate(() =>
    window.tivano.invoke("settings:set", { recentDownloadsPicker: false }),
  );
  await page.waitForFunction(
    () => !document.querySelector(".dl-anchor"),
    { timeout: 5000 },
  );
  await page.locator(".attach-btn").click();
  await page.locator(".attach-chip", { hasText: "chosen.txt" }).nth(1).waitFor();
  verify("DL-08 picker off → attach is direct", true);
  await page.evaluate(() =>
    window.tivano.invoke("settings:set", { recentDownloadsPicker: true }),
  );

  // DL-09: zh-Hans — header, action rows and the empty string localize.
  await page.evaluate(() =>
    window.tivano.invoke("settings:set", { language: "zh-Hans" }),
  );
  await page.locator(".attach-btn").click();
  await page.waitForSelector(".dl-menu .dl-row", { timeout: 8000 });
  await page.waitForSelector(".dl-loading", { state: "detached", timeout: 8000 });
  const zhHead = await page.locator(".dl-menu .suggest-head").innerText();
  const zhRows = await page.locator(".dl-menu .dl-row .suggest-name").allInnerTexts();
  // The reveal label follows the host platform: Finder on macOS, File
  // Explorer on Windows — either localized string proves the slot.
  verify(
    "DL-09 zh labels",
    zhHead === "最近下载" &&
      (zhRows.includes("在 Finder 中显示") ||
        zhRows.includes("在文件资源管理器中显示")) &&
      zhRows.includes("选择文件…"),
    { zhHead, zhRows },
  );
  await page.screenshot({ path: join(outDir, "downloads-popover-zh.png") });
  await page.locator(".attach-btn").click(); // toggle the popover closed
  await page.evaluate(() =>
    window.tivano.invoke("settings:set", { language: "en" }),
  );

  // ---- index refresh on filesystem change -------------------------------
  // The frozen trigger is the listing's age: the first search after the
  // index passes its freshness window rebuilds it, so files created or
  // deleted since join or leave the popup. This instance runs with
  // TIVANO_FILE_INDEX_FRESH_MS=1500, shrinking that window for the run.
  await page.evaluate((id) => window.tivano.invoke("threads:select", { id }), tid);
  await page.locator("textarea[aria-label='Message']").waitFor();

  // Let the index go provably stale, then pin a fresh build with a search.
  await page.waitForTimeout(1800);
  await setDraft(page, "@");
  await page.waitForSelector(".suggest-menu .suggest-row", { timeout: 8000 });

  // A file created now is absent while the fresh listing is still served.
  writeFileSync(join(work, "src", "fresh-created.ts"), "x\n");
  const early = await page.evaluate(
    (id) => window.tivano.invoke("mention:search", { threadId: id, query: "fresh" }),
    tid,
  );
  verify(
    "FM-10 fresh window still serves the cached listing",
    !early.paths.includes("src/fresh-created.ts"),
    early,
  );

  // Past the window the same search rebuilds — the new file is offered.
  // Wait for the new path itself: the popup keeps showing the previous
  // answer until the search resolves, so bare row presence would see
  // the stale listing.
  await page.waitForTimeout(1800);
  await setDraft(page, "@fresh");
  await page.waitForFunction(
    () =>
      [
        ...document.querySelectorAll(
          ".suggest-menu .suggest-row .suggest-name",
        ),
      ].some((d) => d.textContent === "fresh-created.ts"),
    { timeout: 8000 },
  );
  const freshRows = await page
    .locator(".suggest-menu .suggest-row")
    .evaluateAll((rows) =>
      rows.map((row) => ({
        name: row.querySelector(".suggest-name")?.textContent ?? "",
        detail: row.querySelector(".suggest-detail")?.textContent ?? "",
      })),
    );
  verify(
    "FM-11 created file is offered after the refresh with parent detail",
    freshRows.some((r) => r.name === "fresh-created.ts" && r.detail === "src"),
    freshRows,
  );
  await page.locator(".composer textarea").press("Escape");

  // A deletion drops the path on the same refresh.
  rmSync(join(work, "src", "store.ts"));
  await page.waitForTimeout(1800);
  const gone = await page.evaluate(
    (id) => window.tivano.invoke("mention:search", { threadId: id, query: "store" }),
    tid,
  );
  verify(
    "FM-12 deleted file leaves the listing after the refresh",
    !gone.paths.includes("src/store.ts"),
    gone,
  );

  const c1 = await boundedClose(app, proc);
  verify("mention-main exited cleanly", c1.outcome === "resolved", c1);
}
