// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-07.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Visual tour (P0-02). Starts isolated instances of the built app with
// synthetic data, walks through the screens and saves one capture per scene
// and appearance. Every capture is cropped from the real screen, so the
// window frame, the caption buttons and a menu bar (if any) are in it.
// Before a capture is saved, the tour checks that the screen shows what the
// page drew (no other window in front, desktop not locked), that no error
// banner is visible and that the synthetic store did not fall back to an
// empty one. A failed check fails the scene; it is never saved as a pass.
// See scripts/visual/README.md for scenes and how to compare with macOS.

import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const USAGE = `usage: node scripts/visual/tour.mjs --out <folder> [options]

  --out <folder>      where captures go; outside the repository, and new or empty
  --repo <folder>     checkout to run (default: the one holding this script);
                      run "npm run build" there first
  --scenes a,b        run only these scenes (see --list)
  --modes light,dark  appearances to capture (default: light,dark)
  --scale <n>         force a device scale factor, e.g. 1 for a 100% look on a
                      200% display (an approximation; the manifest records it)
  --replace           first remove the captures an earlier tour listed in
                      <out>/manifest.json
  --list              print the scenes and exit`;

function die(message) {
  console.error(`tour: ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  const o = { repo: null, out: null, scenes: null, modes: ["light", "dark"], scale: null, replace: false, list: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) die(`${a} needs a value`);
      return v;
    };
    const items = (v) => v.split(",").map((s) => s.trim()).filter(Boolean);
    if (a === "--repo") o.repo = value();
    else if (a === "--out") o.out = value();
    else if (a === "--scenes") o.scenes = items(value());
    else if (a === "--modes") o.modes = items(value());
    else if (a === "--scale") o.scale = Number(value());
    else if (a === "--replace") o.replace = true;
    else if (a === "--list") o.list = true;
    else if (a === "--help" || a === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else die(`unknown option ${a}\n${USAGE}`);
  }
  for (const m of o.modes) if (m !== "light" && m !== "dark") die(`unknown mode ${m}; use light, dark or both`);
  if (o.scale !== null && !(o.scale >= 1 && o.scale <= 4)) die("--scale must be between 1 and 4");
  return o;
}

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isInside(base, p) {
  const rel = relative(base, p);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function newestMtime(dir) {
  let newest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) newest = Math.max(newest, newestMtime(p));
    else newest = Math.max(newest, statSync(p).mtimeMs);
  }
  return newest;
}

// Where the current UI keeps the controls the drivers use. When a pull
// request rebuilds one of these surfaces, it updates the hook here and runs
// the scenes that use it; a scene whose hook is gone fails instead of
// saving the wrong screen.
const HOOKS = {
  appRoot: ".app",
  composer: ".composer",
  composerInput: ".composer textarea, .composer [contenteditable='true']",
  popoverTriggers: "button[aria-haspopup], button[aria-expanded]",
  toolboxButton: ".toolbox-btn",
  toolboxTabs: ".toolbox-tabs [role=tab]",
  settingsPages: "[data-settings-page]",
  infoMark: ".info-mark",
  infoPop: ".info-pop",
  weather: ".skylight",
  weatherFull: ".weather-window-layer",
  guideDismiss: /^(知道了|Got it)$/,
};

// Chords from src/shared/shortcuts.ts, as pressed on Windows.
const KEYS = {
  palette: "Control+KeyK",
  settings: "Control+Comma",
  sidebar: "Control+KeyB",
  newChat: "Control+KeyN",
};

// Synthetic demo content. Fixed ids and texts; times are relative to the
// moment of the run, so relative time labels read the same every run.
const IDS = {
  project: "44444444-4444-4444-8444-444444444444",
  chat: "11111111-1111-4111-8111-111111111111",
  review: "22222222-2222-4222-8222-222222222222",
  notes: "33333333-3333-4333-8333-333333333333",
};
const PROJECT_NAME = "星河笔记";
const SEEDED_CHATS = 3;

function git(cwd, ...args) {
  execFileSync(
    "git",
    ["-c", "user.name=demo", "-c", "user.email=demo@example.invalid", "-c", "core.autocrlf=false", ...args],
    { cwd, stdio: "ignore" },
  );
}

function seedWorkspace(dir) {
  mkdirSync(join(dir, "src", "export"), { recursive: true });
  const before = `import path from "node:path";
import { promises as fs } from "node:fs";

export async function copyExportAsset(sourcePath: string, assetsDir: string) {
  await fs.mkdir(assetsDir, { recursive: true });
  const data = await fs.readFile(sourcePath);
  const parsed = path.parse(sourcePath);
  let target = path.join(assetsDir, parsed.base);
  await fs.writeFile(target, data);
  return target;
}
`;
  writeFileSync(join(dir, "src", "export", "assetCopier.ts"), before);
  writeFileSync(
    join(dir, "src", "export", "imagePaths.ts"),
    `export function resolveImagePath(outDir: string, name: string) {\n  return outDir + "/" + name;\n}\n`,
  );
  writeFileSync(join(dir, "README.md"), "# 星河笔记\n\n演示用的合成项目。\n");
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "初始版本");
  // Uncommitted edits, so the changes views have something to show.
  writeFileSync(
    join(dir, "src", "export", "assetCopier.ts"),
    before.replace(
      "  await fs.writeFile(target, data);\n",
      `  try {
    const existing = await fs.readFile(target);
    if (!existing.equals(data)) {
      const hash = crypto.createHash("sha256").update(data).digest("hex").slice(0, 8);
      target = path.join(assetsDir, \`\${parsed.name}-\${hash}\${parsed.ext}\`);
    }
  } catch {
    // Destination does not exist yet.
  }
  await fs.writeFile(target, data);
`,
    ),
  );
  writeFileSync(
    join(dir, "src", "export", "imagePaths.ts"),
    `import path from "node:path";\n\nexport function resolveImagePath(noteDir: string, outDir: string, name: string) {\n  return path.relative(outDir, path.join(noteDir, name)).split(path.sep).join("/");\n}\n`,
  );
}

function seedStore(dataRoot, wsDir, { mode, chats, unread, settings, sidebarTasks }) {
  mkdirSync(dataRoot, { recursive: true });
  const now = Date.now();
  const min = 60_000;
  const msg = (id, role, content, ts, extra = {}) => ({ id, role, content, status: "done", ts, ...extra });
  const turn = (id, threadId, assistantMessageId, startedAt, endedAt) => ({
    id, threadId, status: "done", seq: 1, startedAt, endedAt, assistantMessageId,
  });
  const thread = (id, title, projectId, updatedAt, messages, lastTurn, extra = {}) => ({
    id, projectId, title, createdAt: updatedAt - min, updatedAt, messages, turn: lastTurn,
    sessionGrants: [], runtimeMode: "supervised", ...extra,
  });
  const t0 = now - 42 * min;
  const reply1 =
    "已修复导出时的图片路径拼接问题。原来 `resolveImagePath` 直接把图片名拼在导出目录后，忽略了笔记所在子目录并保留了平台分隔符；现在改为先按笔记目录解析再计算相对路径并统一为 POSIX 斜杠。你导出嵌套目录里的笔记时，图片链接会正确指向导出后的资源位置。";
  const reply2 =
    "不会。`http://`、`https://` 和内联 `data:` 图片在路径改写前就会直接跳过，导出后的 Markdown 会原样保留外链地址，只拷贝并重排本地图片文件。";
  const turnA = "55555555-5555-4555-8555-555555555551";
  const turnB = "55555555-5555-4555-8555-555555555552";
  const threads = !chats
    ? []
    : [
        thread(IDS.chat, "导出功能修复", IDS.project, now - 2 * min, [
          msg("66666666-6666-4666-8666-666666666603", "user", "导出 Markdown 时图片路径会错，帮我修一下", t0),
          msg("66666666-6666-4666-8666-666666666600", "system", "", t0 + 5_000, { kind: "tool", turnId: turnA, tool: { kind: "read", title: "src/export/imagePaths.ts", state: "completed" } }),
          msg("66666666-6666-4666-8666-666666666601", "system", "", t0 + 40_000, { kind: "tool", turnId: turnA, tool: { kind: "edit", title: "src/export/imagePaths.ts", paths: ["src/export/imagePaths.ts", "src/export/assetCopier.ts"], state: "completed" } }),
          msg("66666666-6666-4666-8666-666666666602", "system", "", t0 + 90_000, { kind: "tool", turnId: turnA, tool: { kind: "command", title: "npm test -- export", detail: "14 passed", state: "completed" } }),
          msg("66666666-6666-4666-8666-666666666604", "assistant", reply1, t0 + 118_000, { turnId: turnA }),
          msg("66666666-6666-4666-8666-666666666605", "user", "如果笔记里引用了外链图片，导出时还会下载到本地吗？", now - 3 * min),
          msg("66666666-6666-4666-8666-666666666606", "assistant", reply2, now - 3 * min + 14_000, { turnId: turnB }),
        ], turn(turnB, IDS.chat, "66666666-6666-4666-8666-666666666606", now - 3 * min, now - 3 * min + 14_000), {
          contextUsage: { usedTokens: 48_000, windowTokens: 200_000 },
        }),
        thread(IDS.review, "独立审查中断示例", IDS.project, now - 55 * min, [
          msg("66666666-6666-4666-8666-666666666607", "user", "检查这次导出改动", now - 56 * min),
          msg("66666666-6666-4666-8666-666666666608", "assistant", "检查完毕，没有发现阻塞问题。", now - 55 * min, { turnId: "55555555-5555-4555-8555-555555555553" }),
        ], turn("55555555-5555-4555-8555-555555555553", IDS.review, "66666666-6666-4666-8666-666666666608", now - 56 * min, now - 55 * min),
        unread ? { hasUnread: true, unreadStatus: unread } : {}),
        thread(IDS.notes, "整理本周会议纪要", null, now - 180 * min, [
          msg("66666666-6666-4666-8666-666666666609", "user", "把这几段会议记录整理成纪要", now - 181 * min),
          msg("66666666-6666-4666-8666-666666666610", "assistant", "已整理成三部分：结论、待办、风险。", now - 180 * min, { turnId: "55555555-5555-4555-8555-555555555554" }),
        ], turn("55555555-5555-4555-8555-555555555554", IDS.notes, "66666666-6666-4666-8666-666666666610", now - 181 * min, now - 180 * min)),
      ];
  if (chats && sidebarTasks) {
    threads.push(
      thread("77777777-7777-4777-8777-777777777771", "置顶排查清单", null, now - 26 * 60 * min, [
        msg("77777777-7777-4777-8777-777777777781", "user", "检查托盘分组显示", now - 26 * 60 * min),
      ], null, { isPinned: true }),
      thread("77777777-7777-4777-8777-777777777772", "昨日整理任务", null, now - 27 * 60 * min, [
        msg("77777777-7777-4777-8777-777777777782", "user", "整理昨天的截图", now - 27 * 60 * min),
      ], null),
      thread("77777777-7777-4777-8777-777777777773", "纪要助手", null, now - 30 * min, [
        msg("77777777-7777-4777-8777-777777777783", "user", "核对纪要待办", now - 30 * min),
      ], null, { parentThreadId: IDS.notes, isInPanel: false }),
      thread("77777777-7777-4777-8777-777777777774", "搜索索引验证", null, now - 28 * 60 * min, [
        msg("77777777-7777-4777-8777-777777777784", "assistant", "正文里的 nebula 索引词只出现在消息内容中。", now - 28 * 60 * min),
      ], null),
    );
  }
  const projects = chats ? [{ id: IDS.project, name: PROJECT_NAME, createdAt: now - 900 * min, expanded: true, directory: wsDir }] : [];
  writeFileSync(
    join(dataRoot, "store.json"),
    JSON.stringify({
      schemaVersion: 1,
      projects,
      threads,
      // P0-04 Windows adaptation: first run follows the Windows accent;
      // appearance and language stay explicit so captures are deterministic.
      settings: { theme: "system", appearanceMode: mode, language: "zh-Hans", alwaysAllow: [], controlLeftAlpha: true, ...settings },
      ui: { selectedThreadId: chats ? IDS.chat : null },
    }),
  );
  if (chats) {
    writeFileSync(
      join(dataRoot, "workspace-grants.json"),
      JSON.stringify({ version: 1, grants: {}, userGrants: { [IDS.project]: wsDir } }),
    );
  }
  return chats ? SEEDED_CHATS + (sidebarTasks ? 4 : 0) : 0;
}

// File names stay ASCII so they survive archives, shells and other tools;
// the visible label of a control goes into the manifest instead.
const asciiPart = (s) =>
  String(s ?? "").normalize("NFKD").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase().slice(0, 24);
const part = (n, label) => [String(n).padStart(2, "0"), asciiPart(label)].filter(Boolean).join("-");

// Weather. The scenes move only in the active window, and the porthole's sky
// follows the clock, so each capture pins the hour.
async function pinHour(t, hour) {
  await t.page.clock.setFixedTime(new Date(2026, 11, 4, hour, 0, 0));
  await t.page.evaluate(() => window.dispatchEvent(new Event("focus")));
}

async function requireActive(t) {
  await t.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].focus());
  await t.settle(300);
  if (!(await t.page.evaluate(() => document.hasFocus()))) throw new Error("the window is not active, so its weather stands still");
}

const WEATHER = {
  awaiting: { provider: "mock" },
  done: { unread: "done" },
  failed: { unread: "error" },
};

async function bringWeather(t, kind) {
  if (kind === "awaiting") {
    const input = t.page.locator(HOOKS.composerInput).first();
    await input.click();
    await input.fill("先等我确认 [mock:approval]");
    await t.page.keyboard.press("Enter");
  }
  await t.page.waitForSelector(`${HOOKS.weather}[data-weather="${kind}"]`, { timeout: 15_000 });
}

const weatherScenes = Object.entries(WEATHER).flatMap(([kind, seed]) => [
  {
    name: `porthole-${kind}`,
    about: `the porthole by day and at night while a chat is ${kind}`,
    refs: [`weather/porthole-${kind}-<time>-<mode>.png`],
    seed,
    run: async (t) => {
      await requireActive(t);
      await bringWeather(t, kind);
      for (const [part, hour] of [["day", 13], ["night", 23]]) {
        await pinHour(t, hour);
        await t.settle(1500);
        await t.shot(part);
      }
    },
  },
  {
    name: `full-window-${kind}`,
    about: `Full window weather, 3 seconds into its pulse, while a chat is ${kind}`,
    refs: [`weather/full-window-${kind}-<mode>.png`],
    seed,
    run: async (t) => {
      await requireActive(t);
      await bringWeather(t, kind);
      await t.page.evaluate(() => window.tivano.invoke("settings:set", { weatherWindowMode: "full" }));
      await t.page.waitForSelector(`${HOOKS.weatherFull}[data-weather="${kind}"]`, { timeout: 5000 });
      await t.settle(2600);
      await t.shot();
    },
  },
]);

// Scenes. `refs` names the macOS v3.2.2 captures to compare with (light,
// dark); see README.txt in the reference captures folder.
const SCENES = [
  {
    name: "home",
    about: "first launch, a provider is available",
    refs: ["01-first-launch.png", "40-dark-first-launch.png"],
    seed: { chats: false },
    run: async (t) => t.shot(),
  },
  {
    name: "home-no-provider",
    about: "first launch, no provider installed",
    refs: ["32-first-launch-no-providers.png"],
    seed: { chats: false, provider: "none" },
    run: async (t) => t.shot(),
  },
  {
    name: "chat",
    about: "a chat with finished turns, sidebar shown",
    refs: ["10-chat.png", "41-dark-chat.png"],
    run: async (t) => t.shot(),
  },
  {
    name: "first-chat",
    about: "the same chat on first use, before any guide is dismissed",
    refs: ["10-chat.png"],
    seed: { keepGuides: true },
    run: async (t) => t.shot(),
  },
  {
    name: "sidebar-hover",
    about: "pointer resting on a chat in the sidebar",
    refs: ["13-sidebar-projects.png"],
    run: async (t) => {
      await t.page.getByText("独立审查中断示例", { exact: true }).first().hover();
      await t.settle(700);
      await t.shot();
    },
  },
  {
    name: "sidebar-tasks",
    about: "Tasks pinned and day grouping with a nested helper row",
    refs: ["13-sidebar-projects.png"],
    seed: { sidebarTasks: true },
    run: async (t) => t.shot(),
  },
  {
    name: "sidebar-search",
    about: "thread-list popover search matching message body text",
    refs: ["SidebarView.swift (no macOS popover-search capture is present in the v3.2.2 reference set)"],
    seed: { sidebarTasks: true },
    run: async (t) => {
      await t.page.keyboard.press(KEYS.sidebar);
      await t.settle(900);
      await t.page.locator('button[aria-label="对话"]').first().click();
      await t.settle(500);
      await t.page.locator('input[placeholder="搜索对话"]').fill("nebula");
      await t.page.getByText("搜索索引验证", { exact: true }).first().waitFor({ timeout: 5_000 });
      await t.settle(500);
      await t.shot();
    },
  },
  {
    name: "sidebar-hidden",
    about: "sidebar hidden with the shortcut",
    refs: ["27-sidebar-hidden.png"],
    run: async (t) => {
      await t.page.keyboard.press(KEYS.sidebar);
      await t.settle(900);
      await t.shot();
    },
  },
  {
    name: "thread-menu",
    about: "right-click menu of a chat in the sidebar",
    refs: ["14-thread-menu.png"],
    run: async (t) => {
      await t.page.getByText("独立审查中断示例", { exact: true }).first().click({ button: "right" });
      await t.settle(700);
      await t.shot();
    },
  },
  {
    name: "palette",
    about: "command palette",
    refs: ["12-command-palette.png"],
    run: async (t) => {
      await t.page.keyboard.press(KEYS.palette);
      await t.settle(800);
      await t.shot();
    },
  },
  {
    name: "new-chat",
    about: "a new chat in the project",
    refs: ["28-new-chat.png"],
    run: async (t) => {
      await t.page.keyboard.press(KEYS.newChat);
      await t.settle(1200);
      await t.shot();
    },
  },
  {
    name: "quick-chat",
    about: "the floating quick chat card and its context menu",
    refs: ["QuickChatView.swift (no macOS quick-chat capture is present in the v3.2.2 reference set)"],
    seed: { settings: { quickChatEnabled: true }, skillsFailFirst: true },
    run: async (t) => {
      // Quick Chat lists the same synthetic downloads the frozen context
      // chest offers; writing them before the panel opens keeps the tour
      // fully isolated from the machine's real Downloads folder.
      writeFileSync(join(t.base, "downloads", "tivano-synthetic-image.png"), Buffer.from([137, 80, 78, 71]));
      writeFileSync(join(t.base, "downloads", "tivano-synthetic-download.txt"), "synthetic visual download");
      utimesSync(join(t.base, "downloads", "tivano-synthetic-image.png"), new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
      utimesSync(join(t.base, "downloads", "tivano-synthetic-download.txt"), new Date("2026-01-01T00:01:00Z"), new Date("2026-01-01T00:01:00Z"));
      const winP = t.app.waitForEvent("window", { timeout: 8000 });
      await t.page.evaluate(() => window.tivano.invoke("quick:show", {}));
      const quick = await winP;
      if (!quick.url().includes("#quick")) throw new Error(`the raised window is not quick chat: ${quick.url()}`);
      await quick.waitForSelector(".quick-input", { timeout: 8000 });
      await t.settle(900);
      await t.shot(null, null, quick);
      await quick.locator(".quick-input").fill("/");
      await quick.waitForSelector(".quick-command-retry", { timeout: 9000 });
      await t.settle(700);
      await t.shot("command-error", "command catalog error and retry row", quick);
      await quick.locator(".quick-command-retry").click();
      // P0-21: after the frozen force retry, the synthetic fixture must
      // expose both an ordinary skill and plugin-provided skills through the
      // full-configuration command probe. The scene fails rather than
      // capturing a menu in which only built-ins survived.
      await quick.waitForFunction(() => {
        const rows = [...document.querySelectorAll(".quick-suggest [role=option]")];
        const text = rows.map((row) => row.textContent ?? "").join("\n");
        const providerGlyphs = rows.filter((row) =>
          row.querySelector(".quick-suggest-icon")?.textContent === "✦"
        ).length;
        return text.includes("/review-pr")
          && text.includes("/release-checks")
          && text.includes("/pr-verify")
          && providerGlyphs >= 3;
      }, undefined, { timeout: 9000 });
      await t.settle(900);
      // DOM text alone cannot prove the frameless panel resized after the
      // asynchronous catalog rows arrived: require the last row and the
      // menu itself to sit inside the quick window before photographing it.
      const slashGeometry = await quick.evaluate(() => {
        const menu = document.querySelector(".quick-suggest")?.getBoundingClientRect();
        const rows = [...document.querySelectorAll(".quick-suggest [role=option]")];
        const last = rows[rows.length - 1]?.getBoundingClientRect();
        return {
          menuBottom: menu?.bottom ?? 0,
          lastRowBottom: last?.bottom ?? 0,
          innerHeight: window.innerHeight,
          rowCount: rows.length,
          highlightedRows: rows.filter((row) => {
            const background = window.getComputedStyle(row).backgroundColor;
            return background && background !== "transparent" && background !== "rgba(0, 0, 0, 0)";
          }).length,
        };
      });
      if (
        slashGeometry.rowCount < 5 ||
        slashGeometry.highlightedRows !== 1 ||
        slashGeometry.menuBottom > slashGeometry.innerHeight - 8 ||
        slashGeometry.lastRowBottom > slashGeometry.innerHeight - 8
      ) {
        throw new Error(`quick slash menu is clipped by the panel window: ${JSON.stringify(slashGeometry)}`);
      }
      await t.shot("slash", "/ command menu with provider and plugin skills", quick);
      await quick.locator(".quick-input").fill("");
      await t.settle(300);
      await quick.locator(".quick-context-anchor > button").click();
      await t.settle(900);
      await t.shot("context", "context menu", quick);
      await quick.locator(".quick-context-tabs [role=tab]").nth(3).click();
      await quick.waitForFunction(() => {
        const rows = [...document.querySelectorAll(".quick-context-row.skill")];
        const text = rows.map((row) => row.textContent ?? "").join("\n");
        return text.includes("/review-pr")
          && text.includes("/release-checks")
          && text.includes("/pr-verify");
      }, undefined, { timeout: 9000 });
      await t.settle(700);
      await t.shot("skills", "context Skills tab with provider and plugin skills", quick);
      await quick.locator(".quick-context-tabs [role=tab]").first().click();
      await quick.locator(".quick-context-row", { hasText: "/plan" }).click();
      await t.settle(700);
      await t.shot("plan", "plan chip and placeholder", quick);
      // Synthetic bytes only: one image thumbnail and one file-glyph cell,
      // matching the frozen 48px AttachmentThumbnail rows.
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );
      await quick.locator(".quick-file-input").setInputFiles([
        { name: "synthetic-red.png", mimeType: "image/png", buffer: png },
        { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("synthetic attachment\n") },
      ]);
      await quick.waitForSelector(".quick-attachment-thumb img", { timeout: 5000 });
      await t.settle(700);
      await t.shot("attachments", "48px attachment thumbnails", quick);
      await quick.locator(".quick-input").fill("@");
      await quick.waitForSelector(".quick-suggest", { timeout: 5000 });
      await t.settle(1000);
      await t.shot("mention", "@ picker", quick);
      await quick.locator(".quick-input").fill("x".repeat(16001));
      await quick.locator(".quick-send").click();
      await quick.waitForSelector(".quick-attachment-notice", { timeout: 5000 });
      await quick.waitForFunction(() => document.activeElement?.classList.contains("quick-input"), undefined, { timeout: 5000 });
      await t.settle(700);
      await t.shot("over-limit", "over-limit draft notice", quick);
    },
  },
  {
    name: "porthole",
    about: "the porthole at rest at dawn, by day, at dusk and at night",
    refs: ["weather/porthole-idle-<time>-<mode>.png"],
    run: async (t) => {
      await requireActive(t);
      for (const [part, hour] of [["dawn", 6], ["day", 13], ["dusk", 18], ["night", 23]]) {
        await pinHour(t, hour);
        await t.settle(1500);
        await t.shot(part);
      }
    },
  },
  ...weatherScenes,
  {
    name: "composer",
    about: "every popover the composer opens",
    refs: ["20-model-effort-card.png", "21-access-popover.png", "22-context-popover.png", "23-usage-ring-popover.png"],
    run: async (t) => {
      const root = t.page.locator(HOOKS.composer).first();
      await root.waitFor({ state: "visible", timeout: 5000 });
      const triggers = root.locator(HOOKS.popoverTriggers);
      const count = await triggers.count();
      let opened = 0;
      for (let i = 0; i < count; i++) {
        const b = triggers.nth(i);
        if (!(await b.isVisible()) || !(await b.isEnabled())) continue;
        const label = (await b.getAttribute("aria-label")) || (await b.getAttribute("title")) || (await b.innerText());
        await b.click();
        await t.settle(900);
        await t.shot(part(++opened, label), label);
        await t.page.keyboard.press("Escape");
        await t.settle(300);
        if ((await b.getAttribute("aria-expanded")) === "true") {
          await b.click();
          await t.settle(300);
        }
      }
      if (!opened) throw new Error(`no popover buttons (${HOOKS.popoverTriggers}) in ${HOOKS.composer}`);
    },
  },
  {
    name: "mentions",
    about: "the @ picker in the composer",
    refs: ["31-mentions.png"],
    run: async (t) => {
      const input = t.page.locator(HOOKS.composerInput).first();
      await input.click();
      await t.page.keyboard.type("@");
      await t.settle(900);
      await t.shot();
    },
  },
  {
    name: "toolbox",
    about: "the toolbox and each of its tabs",
    refs: ["11-chat-toolbox.png", "25-toolbox-changes.png", "26-toolbox-terminal.png"],
    run: async (t) => {
      await t.page.locator(HOOKS.toolboxButton).first().click();
      await t.settle(1500);
      await t.shot();
      const tabs = t.page.locator(HOOKS.toolboxTabs);
      const count = await tabs.count();
      if (!count) throw new Error(`no toolbox tabs (${HOOKS.toolboxTabs})`);
      for (let i = 0; i < count; i++) {
        const tab = tabs.nth(i);
        const label = await tab.innerText();
        await tab.click();
        await t.settle(1500);
        await t.shot(`tab-${part(i + 1, label)}`, label);
      }
    },
  },
  {
    name: "subagents",
    about: "sub-agents at work after a delegating reply",
    refs: ["30-subagent-panels.png", "33-subagent-pill.png"],
    seed: { provider: "mock" },
    run: async (t) => {
      const input = t.page.locator(HOOKS.composerInput).first();
      await input.click();
      await input.fill("拆成几个部分并行处理 [mock:hydra-wait]");
      await t.page.keyboard.press("Enter");
      await t.settle(3500);
      await t.shot();
    },
  },
  {
    name: "settings",
    about: "every Settings page, top to bottom",
    refs: ["settings-<page>-<n>.png", "42-dark-settings-appearance.png", "43-dark-settings-conversation.png"],
    run: async (t) => {
      await t.page.keyboard.press(KEYS.settings);
      await t.settle(1200);
      const pages = t.page.locator(HOOKS.settingsPages);
      const count = await pages.count();
      if (!count) throw new Error(`no Settings pages (${HOOKS.settingsPages}) after ${KEYS.settings}`);
      for (let i = 0; i < count; i++) {
        const item = pages.nth(i);
        const label = (await item.innerText()).trim();
        const id = asciiPart(await item.getAttribute("data-settings-page")) || `page-${i + 1}`;
        await item.click();
        await t.settle(1200);
        let closeInfo = false;
        if (id === "hydra") {
          const mark = t.page.locator(`.hydra-section ${HOOKS.infoMark}`).first();
          await mark.hover();
          await t.settle(700);
          if (!(await t.page.locator(HOOKS.infoPop).first().isVisible()))
            throw new Error(`Settings hydra info popover did not open (${HOOKS.infoMark})`);
          closeInfo = true;
        }
        let previous = -1;
        for (let n = 0; n < 12; n++) {
          await t.shot(`${id}-${n}`, label);
          if (closeInfo) {
            await t.page.keyboard.press("Escape");
            await t.settle(350);
            closeInfo = false;
          }
          const top = await t.page.evaluate(() => {
            // The page column is the largest scroller that is on top: a
            // chat timeline behind a Settings overlay does not count.
            const scrollers = [...document.querySelectorAll("body *")].filter((e) => {
              const s = getComputedStyle(e);
              if (!(e.scrollHeight > e.clientHeight + 4 && /(auto|scroll)/.test(s.overflowY) && e.clientWidth > 240)) return false;
              const r = e.getBoundingClientRect();
              const hit = document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(r.height / 2, 200));
              return hit !== null && e.contains(hit);
            });
            const el = scrollers.sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0];
            if (!el) return null;
            el.scrollTop += Math.max(80, el.clientHeight - 80);
            return el.scrollTop;
          });
          if (top === null || top === previous) break;
          previous = top;
          await t.settle(600);
        }
      }
    },
  },
];

const opts = parseArgs(process.argv.slice(2));
if (opts.list) {
  for (const s of SCENES) console.log(`${s.name.padEnd(18)} ${s.about}  (macOS: ${s.refs.join(", ")})`);
  process.exit(0);
}
if (!opts.out) die(`--out is required\n${USAGE}`);
const chosen = opts.scenes ? SCENES.filter((s) => opts.scenes.includes(s.name)) : SCENES;
if (opts.scenes) {
  const unknown = opts.scenes.filter((n) => !SCENES.some((s) => s.name === n));
  if (unknown.length) die(`unknown scene(s): ${unknown.join(", ")}; see --list`);
}

const here = dirname(fileURLToPath(import.meta.url));
const repo = realpathSync(resolve(opts.repo ?? join(here, "..", "..")));
if (!existsSync(join(repo, "package.json"))) die(`no package.json in ${repo}`);
const builtMain = join(repo, "dist", "main", "index.cjs");
const builtRenderer = join(repo, "dist", "renderer");
if (!existsSync(builtMain) || !existsSync(builtRenderer)) die(`no build in ${repo}; run "npm run build" there first`);
const builtAt = Math.min(statSync(builtMain).mtimeMs, newestMtime(builtRenderer));
if (newestMtime(join(repo, "src")) > builtAt) die(`the build in ${repo} is older than src/; run "npm run build" there first`);

const outAbs = resolve(opts.out);
// Create first, then compare physical paths: a link into the checkout only
// shows in the resolved path. Undo the creation when the folder is refused.
const created = mkdirSync(outAbs, { recursive: true });
const out = realpathSync(outAbs);
if (isInside(repo, out)) {
  if (created) rmSync(created, { recursive: true, force: true });
  die("--out must be outside the repository; captures are evidence, not source");
}
if (readdirSync(out).length) {
  if (!opts.replace) die(`${out} is not empty; pick a new folder or pass --replace`);
  const manifestPath = join(out, "manifest.json");
  if (!existsSync(manifestPath)) die(`${out} is not empty and holds no tour manifest; pick a new folder`);
  const previous = JSON.parse(readFileSync(manifestPath, "utf8"));
  for (const f of previous.files ?? []) rmSync(join(out, f), { force: true });
  rmSync(manifestPath, { force: true });
  for (const m of ["light", "dark"]) {
    const d = join(out, m);
    if (existsSync(d) && !readdirSync(d).length) rmSync(d, { recursive: true });
  }
  if (readdirSync(out).length) die(`${out} still holds files the earlier tour did not list; pick a new folder`);
}

const require = createRequire(join(repo, "package.json"));
const { _electron: electron } = require("playwright-core");
const electronBin = require("electron");

let head = "unknown";
try {
  head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
} catch {
  /* not a git checkout */
}

const W = 1280;
const H = 820;
const manifest = {
  tool: "scripts/visual/tour.mjs",
  head,
  startedAt: new Date().toISOString(),
  platform: `${process.platform} ${process.arch}`,
  forcedScale: opts.scale,
  window: { width: W, height: H },
  scenes: [],
  files: [],
};

async function open(seed, mode) {
  const base = mkdtempSync(join(tmpdir(), "tivano-tour-"));
  const ws = join(base, PROJECT_NAME);
  const dataRoot = join(base, "data");
  const chats = seed.chats !== false;
  mkdirSync(ws, { recursive: true });
  if (chats) seedWorkspace(ws);
  if (seed.skillsFailFirst) {
    mkdirSync(join(dataRoot, "codex-home"), { recursive: true });
    writeFileSync(join(dataRoot, "codex-home", ".tivano-fixture-skills-fail-first"), "synthetic visual failure\n");
  }
  const seeded = seedStore(dataRoot, ws, { mode, chats, unread: seed.unread, settings: seed.settings, sidebarTasks: seed.sidebarTasks });
  mkdirSync(join(base, "downloads"), { recursive: true });
  mkdirSync(join(base, "bin"), { recursive: true });
  // Nothing from the calling shell may steer the app: drop every TIVANO_*
  // variable (provider routes, executables) before setting the tour's own.
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith("TIVANO_")));
  const env = {
    ...inherited,
    TIVANO_MOCK_TICK_MS: "3",
    TIVANO_WORKSPACE_ROOT: base,
    TIVANO_TEST_CLI_DIR: join(base, "bin"),
    TIVANO_DOWNLOADS_DIR: join(base, "downloads"),
    // Windows foreground-focus rules can hand focus back to the test harness
    // before a capture. The visual tour pins the panel only while compositing
    // is photographed; the production build keeps the frozen blur-hide path.
    TIVANO_TEST_QUICK_NO_BLUR: "1",
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const provider = seed.provider ?? "codex";
  if (provider === "codex") {
    Object.assign(env, {
      TIVANO_PROVIDER: "codex",
      TIVANO_CODEX_FIXTURE: join(repo, "tests", "fixtures", "codex-app-server.mjs"),
      TIVANO_CODEX_NODE: process.execPath,
    });
  } else if (provider === "mock") env.TIVANO_PROVIDER = "mock";
  const args = [repo, `--data-root=${dataRoot}`];
  if (opts.scale) args.push(`--force-device-scale-factor=${opts.scale}`);
  const app = await electron.launch({ executablePath: electronBin, args, env, timeout: 60_000 });
  const errors = [];
  const watchErrors = (p) => p.on("pageerror", (e) => errors.push(String(e).split("\n")[0]));
  app.on("window", watchErrors);
  const page = await app.firstWindow();
  watchErrors(page);
  await page.waitForSelector(HOOKS.appRoot, { timeout: 20_000 });
  const size = await app.evaluate(({ BrowserWindow, screen }, want) => {
    const w = BrowserWindow.getAllWindows()[0];
    const area = screen.getDisplayMatching(w.getBounds()).workArea;
    const width = Math.min(want.W, area.width - 40);
    const height = Math.min(want.H, area.height - 40);
    w.setBounds({ x: area.x + 20, y: area.y + 20, width, height });
    return { width, height };
  }, { W, H });
  await sleep(1200);
  // The store must be the synthetic one; a fallback to an empty store would
  // make every later capture show the wrong state.
  const state = await page.evaluate(() => window.tivano.invoke("state:get", {}));
  const found = Array.isArray(state?.threads) ? state.threads.length : -1;
  if (found !== seeded) throw new Error(`the app shows ${found} chats instead of the ${seeded} seeded ones (store fallback?)`);
  if (readdirSync(dataRoot).some((f) => f.startsWith("store.corrupt-"))) throw new Error("the app set the seeded store aside as corrupt");
  if (!seed.keepGuides) {
    const ok = page.getByRole("button", { name: HOOKS.guideDismiss });
    if (await ok.count()) {
      await ok.first().click().catch(() => {});
      await sleep(400);
    }
  }
  return { app, page, base, errors, size };
}

async function capture(app, page) {
  const alerts = (await page.locator("[role=alert]:visible").allInnerTexts()).map((s) => s.trim()).filter(Boolean);
  if (alerts.length) throw new Error(`error banner on screen: ${alerts.join(" | ").slice(0, 200)}`);
  const wantQuick = page.url().includes("#quick");
  const r = await app.evaluate(async ({ BrowserWindow, desktopCapturer, screen }, wantQuickPanel) => {
    const wait = (ms) => new Promise((res) => setTimeout(res, ms));
    const visible = BrowserWindow.getAllWindows().filter((x) => x.isVisible());
    const quickWin = visible.find((x) => x.webContents.getURL().includes("#quick"));
    const w = wantQuickPanel
      ? quickWin
      : visible.find((x) => !x.webContents.getURL().includes("#quick")) ?? visible[0];
    if (!w) return { error: wantQuickPanel ? "the quick chat window is not visible" : "no visible window" };
    if (w.isMinimized()) return { error: "the window is minimized" };
    const wasAlwaysOnTop = w.isAlwaysOnTop();
    w.setAlwaysOnTop(true);
    try {
      const initialBounds = w.getBounds();
      const d = screen.getDisplayMatching(initialBounds);
      const sf = d.scaleFactor;
      const grab = async () => {
        const sources = await desktopCapturer.getSources({
          types: ["screen"],
          thumbnailSize: { width: Math.round(d.size.width * sf), height: Math.round(d.size.height * sf) },
        });
        const src = sources.find((x) => x.display_id === String(d.id)) ?? (sources.length === 1 ? sources[0] : null);
        if (!src) return null;
        const image = src.thumbnail;
        return { image, k: image.getSize().width / d.size.width };
      };
      const rectFor = (q, k) => ({
        x: Math.round((q.x - d.bounds.x) * k),
        y: Math.round((q.y - d.bounds.y) * k),
        width: Math.round(q.width * k),
        height: Math.round(q.height * k),
      });
      // A transparent panel cannot be compared with capturePage directly:
      // capturePage carries alpha, while the screen contains the live
      // backdrop. Photograph that backdrop once with the panel hidden, then
      // composite the page over it mathematically below.
      let backdrop = null;
      if (wantQuickPanel) {
        w.hide();
        await wait(140);
        backdrop = await grab();
        if (!backdrop) return { error: "no screen source for the window's display" };
        w.show();
      }
      w.moveTop();
      w.focus();
      await wait(250);
      const b = w.getBounds();
      const cb = w.getContentBounds();
      const shot = await grab();
      if (!shot) return { error: "no screen source for the window's display" };
      const img = shot.image;
      const k = shot.k;
      const px = (q) => rectFor(q, k);
      const frame = img.crop(px(b));
      // Compare the client area on screen with what the page drew. Another
      // window in front, a locked desktop or a black capture shows up here.
      const drawn = await w.webContents.capturePage();
      const cmpW = wantQuickPanel ? Math.max(1, cb.width - 48) : cb.width;
      const cmpH = wantQuickPanel ? Math.max(1, cb.height - 48) : cb.height;
      const SW = 256;
      const SH = Math.max(1, Math.round((SW * cmpH) / cmpW));
      // Quick chat is transparent by design: its outer 24px is clear space
      // around the 640px card. Compare the drawn card itself; the screen crop
      // still includes the clear margin so the floating composition is visible.
      const compareBox = wantQuickPanel
        ? { x: cb.x + 24, y: cb.y + 24, width: cmpW, height: cmpH }
        : cb;
      const a = img.crop(px(compareBox)).resize({ width: SW, height: SH, quality: "good" }).toBitmap();
      const drawnScale = drawn.getSize().width / cb.width;
      const drawnCrop = wantQuickPanel
        ? {
            x: Math.round(24 * drawnScale),
            y: Math.round(24 * drawnScale),
            width: Math.max(1, Math.round(cmpW * drawnScale)),
            height: Math.max(1, Math.round(cmpH * drawnScale)),
          }
        : { x: 0, y: 0, width: drawn.getSize().width, height: drawn.getSize().height };
      const p = drawn
        .crop(drawnCrop)
        .resize({ width: SW, height: SH, quality: "good" })
        .toBitmap();
      let off = 0;
      if (wantQuickPanel && backdrop) {
        const behind = backdrop.image
          .crop(rectFor(compareBox, backdrop.k))
          .resize({ width: SW, height: SH, quality: "good" })
          .toBitmap();
        for (let i = 0; i + 3 < a.length && i + 3 < p.length && i + 3 < behind.length; i += 4) {
          const alpha = p[i + 3] / 255;
          const composite = [0, 1, 2].map((ch) => p[i + ch] * alpha + behind[i + ch] * (1 - alpha));
          const dd = Math.max(
            Math.abs(a[i] - composite[0]),
            Math.abs(a[i + 1] - composite[1]),
            Math.abs(a[i + 2] - composite[2]),
          );
          if (dd > 48) off++;
        }
      } else {
        for (let i = 0; i + 2 < a.length && i + 2 < p.length; i += 4) {
          const dd = Math.max(Math.abs(a[i] - p[i]), Math.abs(a[i + 1] - p[i + 1]), Math.abs(a[i + 2] - p[i + 2]));
          if (dd > 48) off++;
        }
      }
      return {
        png: frame.toPNG().toString("base64"),
        scale: sf,
        pixels: { width: frame.getSize().width, height: frame.getSize().height },
        mismatch: off / (SW * SH),
        transparentPanel: wantQuickPanel,
      };
    } finally {
      w.setAlwaysOnTop(wasAlwaysOnTop);
    }
  }, wantQuick);
  if (r.error) throw new Error(r.error);
  return r;
}

const MAX_MISMATCH = 0.06;
let failures = 0;

for (const mode of opts.modes) {
  for (const scene of chosen) {
    const entry = { scene: scene.name, mode, refs: scene.refs, captures: [], status: "pass", error: null };
    manifest.scenes.push(entry);
    let s = null;
    try {
      s = await open(scene.seed ?? {}, mode);
      const t = {
        app: s.app,
        page: s.page,
        base: s.base,
        settle: (ms = 700) => sleep(ms),
        shot: async (suffix, label, targetPage) => {
          const name = suffix ? `${scene.name}-${suffix}` : scene.name;
          const r = await capture(s.app, targetPage ?? s.page);
          const file = `${mode}/${name}.png`;
          mkdirSync(join(out, mode), { recursive: true });
          // Ordinary framed windows must match almost exactly. Quick Chat's
          // glass card is composited over the live desktop, which capturePage
          // cannot reproduce, so its threshold is looser — while still
          // catching a black/locked screen or a window covering the card.
          const mismatchLimit = r.transparentPanel ? 0.12 : MAX_MISMATCH;
          if (r.mismatch > mismatchLimit) {
            const failed = `${mode}/FAILED-${name}.png`;
            writeFileSync(join(out, failed), Buffer.from(r.png, "base64"));
            manifest.files.push(failed);
            throw new Error(
              `the screen does not show the window as drawn (${Math.round(r.mismatch * 100)}% of the window differs): another window in front, or a locked or disconnected desktop`,
            );
          }
          if (s.errors.length) throw new Error(`page error before ${name}: ${s.errors[0]}`);
          writeFileSync(join(out, file), Buffer.from(r.png, "base64"));
          manifest.files.push(file);
          entry.captures.push({
            file,
            ...(label ? { label: String(label).trim().replace(/\s+/g, " ") } : {}),
            scale: r.scale,
            pixels: r.pixels,
            mismatch: Number(r.mismatch.toFixed(4)),
          });
          log("saved", file, `scale ${r.scale}`);
        },
      };
      entry.window = s.size;
      await scene.run(t);
      if (!entry.captures.length) throw new Error("the scene saved no capture");
    } catch (e) {
      failures++;
      entry.status = "fail";
      entry.error = String(e?.message ?? e).split("\n")[0];
      log("FAIL", `${mode}/${scene.name}:`, entry.error);
    } finally {
      if (s) {
        await Promise.race([s.app.close(), sleep(8000)]).catch(() => {});
        try {
          s.app.process()?.kill();
        } catch {
          /* already gone */
        }
        rmSync(s.base, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
      }
    }
  }
}

manifest.finishedAt = new Date().toISOString();
writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
const total = manifest.scenes.length;
log(`${total - failures}/${total} scenes passed; captures and manifest.json in ${out}`);
process.exit(failures ? 1 : 0);
