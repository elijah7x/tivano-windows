// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Real-desktop window-frame checks for P0-03. The behavior being checked is
// the Windows counterpart of Tivano/UI/Chrome/WindowChrome.swift and
// Tivano/App/Window/WindowManager.swift at macOS tag v3.2.2: content reaches
// the window edges, no menu bar comes back, empty chrome drags the window,
// controls do not, and Windows owns minimize/maximize/close over the content.
// DOM events cannot hit native caption buttons, snap layouts, Alt+F4, window
// dragging or resize edges, so this driver uses the real screen and user32
// input. All app data is synthetic and isolated.

import { createRequire } from "node:module";
import { spawnSync, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, release } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { buildPackagedHelperTestLayout } from "../packagedHelperTestLayout.mjs";

const USAGE = `usage: node scripts/visual/frame-checks.mjs --out <folder> [options]

  --out <folder>      evidence folder; outside the repository, new or empty
  --repo <folder>     checkout to run (default: the one holding this script);
                      run "npm run build" there first
  --scale <n>         force a device scale factor (an approximation of a
                      display-scaling setting; the manifest records both)
  --replace           first remove files an earlier run listed in manifest.json
  --stress-only       run only the stressed header/caption matrix

Runs on a real, unlocked Windows desktop. It moves the real mouse and presses
real keys in the tested window; do not use the machine while it runs.`;

function die(message) {
  console.error(`frame-checks: ${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  const o = { repo: null, out: null, scale: null, replace: false, stressOnly: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("--")) die(`${a} needs a value`);
      return v;
    };
    if (a === "--repo") o.repo = value();
    else if (a === "--out") o.out = value();
    else if (a === "--scale") o.scale = Number(value());
    else if (a === "--replace") o.replace = true;
    else if (a === "--stress-only") o.stressOnly = true;
    else if (a === "--help" || a === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else die(`unknown option ${a}\n${USAGE}`);
  }
  if (o.scale !== null && !(o.scale >= 1 && o.scale <= 4)) die("--scale must be between 1 and 4");
  if (!o.out) die(`--out is required\n${USAGE}`);
  return o;
}

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isInside(base, p) {
  const rel = relative(base, p);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function existingRealAncestor(p) {
  let current = p;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  return realpathSync(current);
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

if (process.platform !== "win32") die("these checks use the Windows window frame and user32 input");
const opts = parseArgs(process.argv.slice(2));
const here = dirname(fileURLToPath(import.meta.url));
const repo = realpathSync(resolve(opts.repo ?? join(here, "..", "..")));
if (!existsSync(join(repo, "package.json"))) die(`no package.json in ${repo}`);
const builtMain = join(repo, "dist", "main", "index.cjs");
const builtRenderer = join(repo, "dist", "renderer");
if (!existsSync(builtMain) || !existsSync(builtRenderer)) die(`no build in ${repo}; run "npm run build" there first`);
const builtAt = Math.min(statSync(builtMain).mtimeMs, newestMtime(builtRenderer));
if (newestMtime(join(repo, "src")) > builtAt) die(`the build in ${repo} is older than src/; run "npm run build" there first`);

const outAbs = resolve(opts.out);
const created = mkdirSync(outAbs, { recursive: true });
const out = realpathSync(outAbs);
if (isInside(repo, out)) {
  if (created) rmSync(created, { recursive: true, force: true });
  die("--out must be outside the repository; captures are evidence, not source");
}
if (readdirSync(out).length) {
  if (!opts.replace) die(`${out} is not empty; pick a new folder or pass --replace`);
  const manifestPath = join(out, "manifest.json");
  if (!existsSync(manifestPath)) die(`${out} is not empty and holds no frame-checks manifest; pick a new folder`);
  const previous = JSON.parse(readFileSync(manifestPath, "utf8"));
  for (const f of previous.files ?? []) {
    if (typeof f !== "string" || f.length === 0 || isAbsolute(f)) die(`${manifestPath} lists an invalid file entry`);
    const target = resolve(out, f);
    const realAncestor = existingRealAncestor(target);
    if (!isInside(out, target) || target === out || !realAncestor || !isInside(out, realAncestor)) {
      die(`${manifestPath} lists a file outside the evidence folder`);
    }
    rmSync(target, { force: true });
  }
  rmSync(manifestPath, { force: true });
  if (readdirSync(out).length) die(`${out} still holds files the earlier run did not list; pick a new folder`);
}

const require = createRequire(join(repo, "package.json"));
const { _electron: electron } = require("playwright-core");
const electronBin = require("electron");
const inputScript = join(here, "input.ps1");
if (!existsSync(inputScript)) die(`missing ${inputScript}`);

let head = "unknown";
try {
  head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
} catch {
  /* not a git checkout */
}

const manifest = {
  tool: "scripts/visual/frame-checks.mjs",
  head,
  startedAt: new Date().toISOString(),
  platform: `${process.platform} ${process.arch}`,
  osRelease: release(),
  forcedScale: opts.scale,
  desktopScale: null,
  checks: [],
  files: [],
};
let failures = 0;

function saveFile(name, buffer) {
  writeFileSync(join(out, name), buffer);
  manifest.files.push(name);
}

function check(name, pass, details = "") {
  const row = { name, status: pass ? "pass" : "fail" };
  if (details !== "") row.details = details;
  manifest.checks.push(row);
  if (!pass) failures++;
  log(pass ? "PASS" : "FAIL", name, details ? `— ${details}` : "");
}

async function step(name, fn) {
  try {
    const details = await fn();
    check(name, true, details ?? "");
  } catch (e) {
    check(name, false, String(e?.message ?? e).split("\n")[0]);
  }
}

function input(action, args = {}) {
  const ps = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", inputScript, "-Action", action];
  for (const [key, value] of Object.entries(args)) ps.push(`-${key}`, String(value));
  const r = spawnSync("powershell", ps, { encoding: "utf8", timeout: 15_000 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`input ${action} failed: ${(r.stderr || r.stdout).trim()}`);
}

function gitIn(dir, args) {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8", timeout: 10_000 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr || r.stdout).trim()}`);
}

function seedStore(dataRoot, wsDir, mode, stressBranch = false) {
  mkdirSync(dataRoot, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  writeFileSync(join(wsDir, "README.md"), "# synthetic frame-check project\n");
  if (stressBranch) {
    gitIn(wsDir, ["init", "-q"]);
    gitIn(wsDir, ["config", "user.name", "Synthetic Frame Check"]);
    gitIn(wsDir, ["config", "user.email", "frame-checks@example.invalid"]);
    gitIn(wsDir, ["add", "README.md"]);
    gitIn(wsDir, ["commit", "-q", "-m", "synthetic baseline"]);
    gitIn(wsDir, ["checkout", "-q", "-b", "feature/p0-03-window-chrome-caption-clearance-long-branch-name"]);
  }
  const now = Date.now();
  const min = 60_000;
  const project = "44444444-4444-4444-8444-444444444444";
  const threadId = "11111111-1111-4111-8111-111111111111";
  const turnId = "55555555-5555-4555-8555-555555555551";
  const assistantId = "66666666-6666-4666-8666-666666666600";
  const userId = "66666666-6666-4666-8666-666666666601";
  const helperId = "77777777-7777-4777-8777-777777777777";
  writeFileSync(
    join(dataRoot, "store.json"),
    JSON.stringify({
      schemaVersion: 1,
      projects: [{ id: project, name: "frame-checks", createdAt: now - 90 * min, expanded: true, directory: wsDir }],
      threads: [{
        id: threadId,
        projectId: project,
        title: "Window frame check",
        createdAt: now - 20 * min,
        updatedAt: now - min,
        messages: [
          { id: userId, role: "user", content: "Check the window frame.", status: "done", ts: now - 2 * min },
          { id: assistantId, role: "assistant", content: "The synthetic chat is ready.", status: "done", ts: now - min, turnId },
        ],
        turn: { id: turnId, threadId, status: "done", seq: 1, startedAt: now - 2 * min, endedAt: now - min, assistantMessageId: assistantId },
        sessionGrants: [],
        runtimeMode: "supervised",
      },
      ...(stressBranch ? [{
        id: helperId,
        projectId: project,
        title: "Caption stress helper",
        createdAt: now - 19 * min,
        updatedAt: now - 19 * min,
        messages: [],
        turn: null,
        sessionGrants: [],
        runtimeMode: "supervised",
        parentThreadId: threadId,
        isInPanel: false,
      }] : [])],
      settings: {
        theme: "breeze",
        appearanceMode: mode,
        language: "en",
        alwaysAllow: [],
        controlLeftAlpha: true,
        hasSeenHydraIntro: true,
      },
      ui: { selectedThreadId: threadId },
    }, null, 2),
  );
  writeFileSync(
    join(dataRoot, "workspace-grants.json"),
    JSON.stringify({ version: 1, grants: {}, userGrants: { [project]: wsDir } }),
  );
  return { projectId: project, threadId, helperId: stressBranch ? helperId : undefined };
}

const instances = [];
let helperArtifacts = null;
function ensureHelperArtifacts() {
  if (!helperArtifacts) helperArtifacts = buildPackagedHelperTestLayout();
  return helperArtifacts;
}

function cleanupHelperArtifacts() {
  if (!helperArtifacts) return;
  for (const dir of [helperArtifacts.buildDir, helperArtifacts.layoutRoot]) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    } catch (error) {
      log(`warning: helper artifact cleanup deferred: ${String(error?.message ?? error).split("\n")[0]}`);
    }
  }
  helperArtifacts = null;
}

async function launch(mode, scaleOverride = undefined, stressBranch = false) {
  const artifacts = stressBranch ? ensureHelperArtifacts() : null;
  const base = mkdtempSync(join(tmpdir(), "tivano-frame-"));
  const dataRoot = join(base, "data");
  const ids = seedStore(dataRoot, join(base, "project"), mode, stressBranch);
  mkdirSync(join(base, "downloads"), { recursive: true });
  mkdirSync(join(base, "bin"), { recursive: true });
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith("TIVANO_")));
  const env = {
    ...inherited,
    TIVANO_PROVIDER: "mock",
    TIVANO_MOCK_TICK_MS: "350",
    TIVANO_WORKSPACE_ROOT: base,
    TIVANO_TEST_CLI_DIR: join(base, "bin"),
    TIVANO_DOWNLOADS_DIR: join(base, "downloads"),
    ...(artifacts ? { TIVANO_TEST_PACKAGED_JOB_HELPER_ROOT: artifacts.layoutRoot } : {}),
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const args = [repo, `--data-root=${dataRoot}`];
  const scale = scaleOverride ?? opts.scale;
  if (scale) args.push(`--force-device-scale-factor=${scale}`);
  const app = await electron.launch({ executablePath: electronBin, args, env, timeout: 60_000 });
  const page = await app.firstWindow();
  const inst = { app, page, base, mode, ids, closed: false };
  instances.push(inst);
  app.process()?.once("exit", () => {
    inst.closed = true;
  });
  return inst;
}

function terminateProcessTree(proc) {
  if (!proc?.pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(proc.pid), "/t", "/f"], { stdio: "ignore" });
    return;
  }
  try {
    proc.kill();
  } catch {
    /* already gone */
  }
}

async function closeInstance(inst) {
  if (!inst || inst.cleaned) return;
  let proc = null;
  try {
    proc = inst.app.process();
  } catch {
    proc = null;
  }
  const exited = inst.closed
    ? Promise.resolve()
    : new Promise((resolve) => {
        if (!proc) resolve();
        else proc.once("exit", resolve);
      });
  if (!inst.closed) {
    await Promise.race([inst.app.close(), sleep(7000)]).catch(() => {});
    if (!inst.closed) terminateProcessTree(proc);
    inst.closed = true;
  }
  await Promise.race([exited, sleep(2500)]);
  try {
    rmSync(inst.base, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  } catch (error) {
    log(`warning: temporary data cleanup deferred: ${String(error?.message ?? error).split("\n")[0]}`);
  }
  inst.cleaned = true;
}

async function focusWindow(app) {
  await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0];
    if (!w || w.isDestroyed()) return;
    if (w.isMinimized()) w.restore();
    w.show();
    w.focus();
    w.moveTop();
  });
  await sleep(220);
}

async function emptyChromePoint(inst, selector = ".chat-head") {
  const g = await geometry(inst.app, inst.page);
  const gap = await inst.page.evaluate(({ sel, captionLeft }) => {
    const el = document.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    const dragSpace = el.querySelector(":scope > .chat-head-drag-space");
    if (dragSpace) {
      const d = dragSpace.getBoundingClientRect();
      const safeRight = Math.max(d.left, Math.min(d.right, captionLeft) - 4);
      if (d.width >= 20 && safeRight - d.left >= 20) {
        return { x: (d.left + 4 + safeRight) / 2, y: r.top + Math.min(18, r.height / 2), width: safeRight - d.left - 4 };
      }
    }
    const blocks = [...el.children]
      .map((child) => child.getBoundingClientRect())
      .filter((x) => x.width > 0 && x.height > 0)
      .sort((a, b) => a.left - b.left);
    let best = null;
    let cursor = r.left;
    const safeRight = Math.max(r.left, Math.min(r.right, captionLeft) - 4);
    const consider = (left, right) => {
      const width = right - left;
      if (width >= 24 && (!best || width > best.width)) best = { x: (left + right) / 2, width };
    };
    for (const b of blocks) {
      consider(cursor, Math.max(cursor, Math.min(b.left, safeRight) - 4));
      cursor = Math.max(cursor, b.right + 4);
    }
    consider(cursor, safeRight);
    if (!best) best = { x: r.left + Math.max(24, (safeRight - r.left) * 0.52), width: 0 };
    return { x: best.x, y: r.top + Math.min(18, r.height / 2), width: best.width };
  }, { sel: selector, captionLeft: g.caption.x });
  if (!gap) throw new Error(`no chrome row ${selector}`);
  const sf = g.display.scaleFactor;
  return { ...phys({ x: g.contentBounds.x + gap.x, y: g.contentBounds.y + gap.y }, sf), gapWidth: gap.width };
}

async function primeFocus(inst) {
  // Programmatic focus is not always enough for Windows to hand keyboard
  // input to a new foreground window. One harmless real click on an empty
  // part of the drag strip establishes the same foreground state a user creates.
  await focusWindow(inst.app);
  const p = await emptyChromePoint(inst);
  input("click", { X: p.x, Y: p.y });
  await sleep(180);
}

async function geometry(app, page) {
  const native = await app.evaluate(({ BrowserWindow, screen, Menu, nativeTheme }) => {
    const w = BrowserWindow.getAllWindows()[0];
    if (!w) return { error: "no window" };
    const b = w.getBounds();
    const d = screen.getDisplayMatching(b);
    return {
      bounds: b,
      contentBounds: w.getContentBounds(),
      display: { id: d.id, bounds: d.bounds, workArea: d.workArea, size: d.size, scaleFactor: d.scaleFactor },
      maximized: w.isMaximized(),
      minimized: w.isMinimized(),
      title: w.getTitle(),
      menuIsNull: Menu.getApplicationMenu() === null,
      themeSource: nativeTheme.themeSource,
    };
  });
  if (native.error) throw new Error(native.error);
  native.appName = await app.evaluate(({ app }) => app.getName());
  const css = await page.evaluate(() => {
    const probe = document.createElement("div");
    probe.style.cssText = "position:fixed;left:0;top:0;visibility:hidden;pointer-events:none;width:env(titlebar-area-width,0px);height:env(titlebar-area-height,0px)";
    document.body.appendChild(probe);
    const r = probe.getBoundingClientRect();
    const xprobe = document.createElement("div");
    xprobe.style.cssText = "position:fixed;left:0;top:0;visibility:hidden;pointer-events:none;width:env(titlebar-area-x,0px);height:1px";
    document.body.appendChild(xprobe);
    const xr = xprobe.getBoundingClientRect();
    probe.remove();
    xprobe.remove();
    // titlebar-area-x/width describe the draggable strip left of the native
    // controls, not the controls themselves. The caption buttons occupy the
    // remainder of the viewport to its right edge.
    const captionX = xr.width + r.width;
    const captionWidth = Math.max(0, window.innerWidth - captionX);
    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      caption: { x: captionX, width: captionWidth, height: r.height },
      sidebarVisible: !!document.querySelector(".sidebar"),
      settingsOpen: !!document.querySelector(".settings-modal"),
      composerCount: document.querySelectorAll(".composer textarea, .composer [contenteditable='true']").length,
    };
  });
  return { ...native, ...css };
}

function phys(point, scale) {
  // The tested window stays on the primary display, whose virtual-screen
  // origin is (0,0). user32 input uses physical pixels in that same space.
  return { x: Math.round(point.x * scale), y: Math.round(point.y * scale) };
}

async function setWindowBounds(app, width = 1000, height = 700) {
  return app.evaluate(({ BrowserWindow, screen }, want) => {
    const w = BrowserWindow.getAllWindows()[0];
    if (!w) return null;
    if (w.isMaximized()) w.unmaximize();
    if (w.isMinimized()) w.restore();
    const area = screen.getDisplayMatching(w.getBounds()).workArea;
    const widthOut = Math.min(want.width, area.width - 80);
    const heightOut = Math.min(want.height, area.height - 80);
    const x = area.x + Math.max(20, Math.round((area.width - widthOut) / 2));
    const y = area.y + Math.max(20, Math.round((area.height - heightOut) / 2));
    w.setBounds({ x, y, width: widthOut, height: heightOut });
    return { x, y, width: widthOut, height: heightOut };
  }, { width, height });
}

async function waitForWindowState(app, predicate, timeoutMs = 4500) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await app.evaluate(({ BrowserWindow, screen }) => {
      const w = BrowserWindow.getAllWindows()[0];
      if (!w || w.isDestroyed()) return { gone: true };
      const bounds = w.getBounds(); return { bounds, maximized: w.isMaximized(), minimized: w.isMinimized(), visible: w.isVisible(), area: screen.getDisplayMatching(bounds).workArea };
    });
    if (predicate(last)) return last;
    await sleep(120);
  }
  throw new Error(`timed out waiting for window state; last=${JSON.stringify(last)}`);
}

async function capture(app, page, name, rel = null, allowObscured = false, allowAlerts = false) {
  const alerts = (await page.locator("[role=alert]:visible").allInnerTexts()).map((s) => s.trim()).filter(Boolean);
  if (alerts.length && !allowAlerts) throw new Error(`error banner on screen: ${alerts.join(" | ").slice(0, 160)}`);
  const r = await app.evaluate(async ({ BrowserWindow, desktopCapturer, screen }, arg) => {
    const wait = (ms) => new Promise((res) => setTimeout(res, ms));
    const w = BrowserWindow.getAllWindows().find((x) => x.isVisible());
    if (!w) return { error: "no visible window" };
    if (w.isMinimized()) return { error: "the window is minimized" };
    w.setAlwaysOnTop(true);
    w.moveTop();
    w.focus();
    await wait(180);
    try {
      const b = w.getBounds();
      const d = screen.getDisplayMatching(b);
      const sf = d.scaleFactor;
      const sources = await desktopCapturer.getSources({
        types: ["screen"],
        thumbnailSize: { width: Math.round(d.size.width * sf), height: Math.round(d.size.height * sf) },
      });
      const src = sources.find((x) => x.display_id === String(d.id)) ?? (sources.length === 1 ? sources[0] : null);
      if (!src) return { error: "no screen source for the window's display" };
      const img = src.thumbnail;
      const k = img.getSize().width / d.size.width;
      const abs = (q) => ({
        x: Math.round((q.x - d.bounds.x) * k),
        y: Math.round((q.y - d.bounds.y) * k),
        width: Math.round(q.width * k),
        height: Math.round(q.height * k),
      });
      const frameRect = abs(b);
      let cropRect = frameRect;
      if (arg.rel) {
        const rx = Math.round(arg.rel.x * k);
        const ry = Math.round(arg.rel.y * k);
        cropRect = {
          x: frameRect.x + rx,
          y: frameRect.y + ry,
          width: Math.max(1, Math.min(Math.round(arg.rel.width * k), frameRect.width - rx)),
          height: Math.max(1, Math.min(Math.round(arg.rel.height * k), frameRect.height - ry)),
        };
      }
      const imgFrame = img.crop(frameRect);
      const cropped = img.crop(cropRect);
      const drawn = await w.webContents.capturePage();
      const SW = 224;
      const frameSize = imgFrame.getSize();
      const SH = Math.max(1, Math.round((SW * frameSize.height) / frameSize.width));
      const a = imgFrame.resize({ width: SW, height: SH, quality: "good" }).toBitmap();
      const p = drawn.resize({ width: SW, height: SH, quality: "good" }).toBitmap();
      let off = 0;
      for (let i = 0; i + 2 < a.length && i + 2 < p.length; i += 4) {
        const dd = Math.max(Math.abs(a[i] - p[i]), Math.abs(a[i + 1] - p[i + 1]), Math.abs(a[i + 2] - p[i + 2]));
        if (dd > 48) off++;
      }
      const bits = cropped.resize({ width: 224, height: 112, quality: "good" }).toBitmap();
      let lum = 0;
      let lumN = 0;
      for (let i = 0; i + 2 < bits.length; i += 4) {
        lum += 0.2126 * bits[i + 2] + 0.7152 * bits[i + 1] + 0.0722 * bits[i];
        lumN++;
      }
      const raw = cropped.toBitmap();
      let darkPixels = 0;
      let lightPixels = 0;
      let rawN = 0;
      for (let i = 0; i + 3 < raw.length; i += 4) {
        if (raw[i + 3] < 128) continue;
        const l = 0.2126 * raw[i + 2] + 0.7152 * raw[i + 1] + 0.0722 * raw[i];
        if (l < 90) darkPixels++;
        if (l > 165) lightPixels++;
        rawN++;
      }
      return {
        png: cropped.toPNG().toString("base64"),
        sample: Buffer.from(bits).toString("base64"),
        scale: sf,
        pixels: cropped.getSize(),
        mismatch: off / (SW * SH),
        meanLuminance: lumN ? lum / lumN : 0,
        darkPixelRatio: rawN ? darkPixels / rawN : 0,
        lightPixelRatio: rawN ? lightPixels / rawN : 0,
      };
    } finally {
      w.setAlwaysOnTop(false);
    }
  }, { rel, allowObscured });
  if (r.error) throw new Error(r.error);
  if (r.mismatch > 0.075 && !allowObscured) {
    saveFile(`FAILED-${name}`, Buffer.from(r.png, "base64"));
    throw new Error(`the screen does not show the window as drawn (${Math.round(r.mismatch * 100)}% differs)`);
  }
  saveFile(name, Buffer.from(r.png, "base64"));
  log("saved", name, `scale ${r.scale}`);
  return r;
}

function sampleDiff(a, b) {
  const aa = Buffer.from(a.sample, "base64");
  const bb = Buffer.from(b.sample, "base64");
  if (!aa.length || aa.length !== bb.length) return 1;
  let off = 0;
  let n = 0;
  for (let i = 0; i + 2 < aa.length; i += 4) {
    const dd = Math.max(Math.abs(aa[i] - bb[i]), Math.abs(aa[i + 1] - bb[i + 1]), Math.abs(aa[i + 2] - bb[i + 2]));
    if (dd > 28) off++;
    n++;
  }
  return n ? off / n : 1;
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function windowsBuild() {
  const parts = release().split(".").map((x) => Number(x));
  return parts[2] || 0;
}

async function editingValue(page) {
  return page.evaluate(() => {
    const el = document.querySelector(".composer textarea, .composer [contenteditable='true']");
    if (!el) return null;
    return "value" in el ? el.value : el.textContent;
  });
}

async function invokeApi(inst, channel, payload = {}) {
  return inst.page.evaluate(async ({ channel: ch, payload: body }) => {
    if (!globalThis.tivano) throw new Error("the renderer bridge is unavailable");
    return globalThis.tivano.invoke(ch, body);
  }, { channel, payload });
}

async function waitForThread(inst, threadId, predicate, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const snap = await invokeApi(inst, "state:get");
    last = snap.threads.find((t) => t.id === threadId) ?? null;
    if (last && predicate(last)) return last;
    await sleep(120);
  }
  throw new Error(`timed out waiting for ${label}; last=${JSON.stringify(last?.turn?.status ?? last)}`);
}

async function waitForHelper(inst, parentId, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const snap = await invokeApi(inst, "state:get");
    last = snap.threads.find((t) => t.parentThreadId === parentId) ?? null;
    if (
      last &&
      (last.turn?.status === "running" ||
        last.turn?.status === "waiting-approval" ||
        last.turn?.status === "stopping")
    ) {
      return last;
    }
    await sleep(120);
  }
  throw new Error(`timed out waiting for a running helper; last=${JSON.stringify(last?.turn?.status ?? last)}`);
}

async function waitForCheckpointComplete(inst, threadId, turnId, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const records = await invokeApi(inst, "checkpoints:list", { threadId });
    last = records.find((r) => r.turnId === turnId) ?? null;
    if (last?.status === "complete") return last;
    if (last && last.status !== "capturing") {
      throw new Error(`checkpoint capture ended as ${last.status}: ${last.reason ?? "no reason"}`);
    }
    await sleep(120);
  }
  throw new Error(`timed out waiting for checkpoint capture; last=${JSON.stringify(last)}`);
}

async function prepareCaptionStress(inst) {
  const threadId = inst.ids.threadId;
  await invokeApi(inst, "settings:set", { hydraAutoOpensPanels: false });
  const before = await invokeApi(inst, "state:get");
  const seededTurnId = before.threads.find((t) => t.id === threadId)?.turn?.id;
  await invokeApi(inst, "turns:send", {
    threadId,
    text: "[mock:touch caption-stress.txt] prepare the synthetic checkpoint",
  });
  const prepared = await waitForThread(
    inst,
    threadId,
    (t) => t.turn?.id !== seededTurnId && t.turn?.status === "done",
    "the checkpoint preparation turn",
    15_000,
  );
  await waitForCheckpointComplete(inst, threadId, prepared.turn.id);
  const changeSummary = await invokeApi(inst, "checkpoints:changes", { threadId });
  if (!changeSummary?.files?.length) {
    const records = await invokeApi(inst, "checkpoints:list", { threadId }).catch((e) => String(e?.message ?? e));
    throw new Error(`no checkpoint change summary: ${JSON.stringify({ changeSummary, records }).slice(0, 700)}`);
  }
  await invokeApi(inst, "threads:select", { id: null });
  await sleep(140);
  await invokeApi(inst, "threads:select", { id: threadId });
  await inst.page.waitForSelector(".chat-head .chat-title-btn", { timeout: 8000 }).catch((e) => {
    throw new Error(`chat header did not appear: ${String(e?.message ?? e).split("\n")[0]}`);
  });
  await invokeApi(inst, "turns:send", {
    threadId,
    text: "[mock:slow] [mock:approval] caption stress parent",
  });
  await waitForThread(
    inst,
    threadId,
    (t) =>
      t.turn?.id !== prepared.turn?.id &&
      (t.turn?.status === "running" || t.turn?.status === "waiting-approval"),
    "the stressed parent turn",
  );
  await invokeApi(inst, "turns:send", {
    threadId: inst.ids.helperId,
    text: "[mock:slow] caption stress helper",
  });
  const helper = await waitForHelper(inst, threadId);
  await inst.page.waitForSelector(".chat-helper-capsule", { timeout: 8000 }).catch((e) => {
    throw new Error(`off-panel helper capsule did not appear: ${String(e?.message ?? e).split("\n")[0]}`);
  });
  await inst.page.waitForFunction(
    () => document.querySelector(".chat-branch-tag")?.textContent?.includes("p0-03-window-chrome"),
    undefined,
    { timeout: 8000 },
  );
  return { threadId, helperId: helper.id };
}

async function captionOverlapState(inst) {
  const g = await geometry(inst.app, inst.page);
  const state = await inst.page.evaluate((cap) => {
    const header = document.querySelector(".chat-head");
    const chat = document.querySelector(".chat");
    if (!header || !chat) return { error: "no populated chat header" };
    const popoverSelector = "[role='menu'], [role='dialog'], .openin-menu, .toolbox-pop, .hydra-mark-pop";
    const rows = [];
    let visible = 0;
    for (const el of header.querySelectorAll("button, .badge")) {
      if (el.closest(popoverSelector)) continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      visible++;
      const crosses =
        r.bottom > 0 &&
        r.top < cap.height &&
        r.right > cap.x + 0.5 &&
        r.left < cap.x + cap.width - 0.5;
      if (crosses) {
        rows.push(
          `${el.tagName.toLowerCase()}.${String(el.className).split(/\s+/)[0]}@${Math.round(r.left)},${Math.round(r.right)}`,
        );
      }
    }
    const missing = [];
    for (const sel of [".chat-title-btn", ".chat-branch-tag", ".toolbox-btn", ".chat-settings-btn"]) {
      const el = header.querySelector(sel);
      const r = el?.getBoundingClientRect();
      if (!el || !r || r.width < 12 || r.height < 12) missing.push(sel);
    }
    const level = [...chat.classList].find((c) => c.startsWith("chrome-fit-")) ?? "chrome-fit-0";
    return { visible, overlaps: rows, missing, level };
  }, g.caption);
  if (state.error) throw new Error(state.error);
  return { ...state, caption: g.caption, viewport: g.viewport };
}

async function exerciseCtrlDChangesPopover(inst, label, width, caption) {
  await primeFocus(inst);
  input("keys", { Keys: "17+68" }); // Ctrl+D
  try {
    await inst.page.waitForSelector(".toolbox-pop .thread-changes-embedded", { timeout: 5000 });
    const state = await inst.page.evaluate((cap) => {
      const pop = document.querySelector(".toolbox-pop");
      const chat = document.querySelector(".chat");
      const button = document.querySelector(".chat-top-controls .toolbox-btn");
      const selectedTab = document.querySelector('.toolbox-tab[data-tab="changes"]');
      if (!pop || !chat) return { error: "Toolbox changes panel or chat is missing" };
      const popRect = pop.getBoundingClientRect();
      const buttonRect = button?.getBoundingClientRect() ?? null;
      const popStyle = getComputedStyle(pop);
      const compressed =
        chat.classList.contains("chrome-narrow") ||
        [...chat.classList].some((name) => ["chrome-fit-2", "chrome-fit-3", "chrome-fit-4"].includes(name));
      const overlap =
        cap.width > 0 &&
        popRect.bottom > 0 &&
        popRect.top < cap.height &&
        popRect.right > cap.x + 0.5 &&
        popRect.left < cap.x + cap.width - 0.5;
      return {
        compressed,
        overlap,
        popover: { x: popRect.x, y: popRect.y, width: popRect.width, height: popRect.height },
        changesSelected: selectedTab?.getAttribute("aria-selected") === "true",
        legacyTopbarTabCount: document.querySelectorAll(".chat-top-controls .thread-changes-tab").length,
        visible:
          popStyle.display !== "none" &&
          popStyle.visibility !== "hidden" &&
          popRect.width > 200 &&
          popRect.height > 80 &&
          popRect.left >= -1 &&
          popRect.right <= window.innerWidth + 1,
        belowButton: !buttonRect || popRect.top >= buttonRect.bottom - 4,
        topClear: popRect.top >= cap.height,
      };
    }, caption);
    if (state.error) throw new Error(state.error);
    assert(
      state.compressed &&
        state.changesSelected &&
        state.legacyTopbarTabCount === 0 &&
        state.visible &&
        state.belowButton &&
        state.topClear &&
        !state.overlap,
      label + " " + width + "px Ctrl+D Toolbox changes panel: " + JSON.stringify(state),
    );
    return "toolbox " + Math.round(state.popover.width) + "x" + Math.round(state.popover.height) +
      " at " + Math.round(state.popover.x) + "," + Math.round(state.popover.y);
  } finally {
    input("keys", { Keys: "27" }); // Escape
    await inst.page.waitForSelector(".toolbox-pop", { state: "detached", timeout: 2500 }).catch(() => {});
  }
}

async function exerciseAppErrorCaptionClearance(inst, label, captureEvidence) {
  // Select a standalone synthetic thread, then send the real Ctrl+Shift+N
  // chord. The app's own newWorktreeThread path tries to bind a worktree for
  // a thread with no project, fails honestly, and raises the real banner —
  // not a DOM fixture.
  const standalone = await invokeApi(inst, "threads:create", {
    projectId: null,
    applyWorkspaceDefault: false,
  });
  await invokeApi(inst, "threads:select", { id: standalone.id });
  await primeFocus(inst);
  input("keys", { Keys: "17+16+78" }); // Ctrl+Shift+N, frozen newWorktreeThread
  await inst.page.waitForSelector(".app-error", { timeout: 10_000 });
  const rows = [];
  let clickPoint = null;
  for (const width of [860, 1000, 1280]) {
    await setWindowBounds(inst.app, width, 700);
    await sleep(450);
    const g = await geometry(inst.app, inst.page);
    const state = await inst.page.evaluate((cap) => {
      const banner = document.querySelector(".app-error");
      const button = banner?.querySelector("button");
      if (!banner || !button) return { missing: true };
      const crosses = (r) =>
        r.width > 0 &&
        r.height > 0 &&
        r.bottom > 0 &&
        r.top < cap.height &&
        r.right > cap.x + 0.5 &&
        r.left < cap.x + cap.width - 0.5;
      const b = banner.getBoundingClientRect();
      const d = button.getBoundingClientRect();
      return {
        missing: false,
        banner: { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height },
        dismiss: { left: d.left, right: d.right, top: d.top, bottom: d.bottom, width: d.width, height: d.height },
        bannerCrosses: crosses(b),
        dismissCrosses: crosses(d),
        dismissCenter: { x: d.left + d.width / 2, y: d.top + d.height / 2 },
      };
    }, g.caption);
    assert(!state.missing, `${label} ${width}px: app error banner missing`);
    assert(!state.bannerCrosses, `${label} ${width}px: banner intersects caption ${JSON.stringify(g.caption)} at ${JSON.stringify(state.banner)}`);
    assert(!state.dismissCrosses, `${label} ${width}px: dismiss button intersects caption ${JSON.stringify(g.caption)} at ${JSON.stringify(state.dismiss)}`);
    assert(state.banner.top >= g.caption.height, `${label} ${width}px: banner top ${state.banner.top} enters the ${g.caption.height}px caption band`);
    rows.push(`${width}:dismiss@${Math.round(state.dismiss.right)},${Math.round(state.dismiss.bottom)}/caption@${Math.round(g.caption.x)},${Math.round(g.caption.height)}`);
    if (width === 1280) clickPoint = { ...state.dismissCenter, caption: g.caption };
  }
  const g = await geometry(inst.app, inst.page);
  const safeLabel = label.replace(/[^a-z0-9.-]+/gi, "-");
  if (captureEvidence) {
    await capture(
      inst.app,
      inst.page,
      `app-error-caption-clear-${safeLabel}.png`,
      { x: 0, y: 0, width: g.viewport.width, height: Math.min(150, g.viewport.height) },
      false,
      true,
    );
  }
  assert(clickPoint, `${label}: no dismiss click point measured`);
  if (captureEvidence) {
    const sf = g.display.scaleFactor;
    const p = phys({ x: g.contentBounds.x + clickPoint.x, y: g.contentBounds.y + clickPoint.y }, sf);
    input("click", { X: p.x, Y: p.y });
  } else {
    await inst.page.locator(".app-error button").click();
  }
  await inst.page.waitForSelector(".app-error", { state: "detached", timeout: 5000 });
  await sleep(450);
  assert(!inst.closed, `${label}: clicking dismiss closed the application window/process`);
  return rows.join(", ");
}

async function exerciseCaptionStress(inst, label, captureEvidence = true) {
  await inst.page.waitForSelector(".app", { timeout: 20_000 });
  const stress = await prepareCaptionStress(inst);
  const rows = [];
  try {
    for (const width of [860, 1000]) {
      for (const sidebarWidth of [210, 268, 440]) {
        await invokeApi(inst, "settings:set", { sidebarWidth });
        await setWindowBounds(inst.app, width, 700);
        await sleep(650);
        const state = await captionOverlapState(inst);
        assert(
          state.overlaps.length === 0,
          `${label} ${width}px/sidebar ${sidebarWidth}: ${state.overlaps.slice(0, 4).join("; ")}`,
        );
        assert(
          state.missing.length === 0,
          `${label} ${width}px/sidebar ${sidebarWidth}: required controls missing ${state.missing.join(",")}`,
        );
        rows.push(
          `${width}/${sidebarWidth}:${state.level}:${Math.round(state.caption.x)}`,
        );
        if (captureEvidence && width === 860 && sidebarWidth === 440) {
          const safeLabel = label.replace(/[^a-z0-9.-]+/gi, "-");
          await capture(inst.app, inst.page, `caption-stress-${safeLabel}-860-440.png`);
        }
        if (sidebarWidth === 268) {
          const detail = await exerciseCtrlDChangesPopover(inst, label, width, state.caption);
          rows.push(`${width}/ctrl-d:${detail}`);
        }
      }
    }
  } finally {
    await invokeApi(inst, "turns:cancel", { threadId: stress.threadId }).catch(() => {});
    await invokeApi(inst, "turns:cancel", { threadId: stress.helperId }).catch(() => {});
    await invokeApi(inst, "settings:set", { sidebarWidth: 268, hydraAutoOpensPanels: true }).catch(() => {});
  }
  const errorRows = await exerciseAppErrorCaptionClearance(inst, label, captureEvidence);
  rows.push(`app-error:${errorRows}`);
  return rows.join(", ");
}

function captionStressScales() {
  if (opts.scale) return [{ value: opts.scale, label: `forced-${opts.scale}` }];
  return [
    { value: 1, label: "forced-1" },
    { value: 1.25, label: "forced-1.25" },
    { value: 1.5, label: "forced-1.5" },
    { value: null, label: "native" },
  ];
}

async function waitProcessExit(app, started) {
  return Promise.race([started.then(() => true), sleep(5000).then(() => false)]);
}

async function run() {
  if (opts.stressOnly) {
    for (const scaleRun of captionStressScales()) {
      await step(`stressed header controls stay clear at ${scaleRun.label} scaling`, async () => {
        const inst = await launch("light", scaleRun.value ?? undefined, true);
        try {
          const details = await exerciseCaptionStress(
            inst,
            scaleRun.label,
            scaleRun.value === null || Number.isInteger(scaleRun.value),
          );
          const g = await geometry(inst.app, inst.page);
          return `${details}; display scale ${g.display.scaleFactor}, caption ${g.caption.width}px`;
        } finally {
          await closeInstance(inst);
        }
      });
    }
    return;
  }
  // Dark launch first: seeding makes the dark appearance present before the
  // first window is created instead of flipping after launch.
  const dark = await launch("dark");
  await waitForWindowState(dark.app, (s) => s.visible, 6000);
  const darkStartup = await capture(dark.app, dark.page, "startup-dark.png");
  manifest.desktopScale = darkStartup.scale;
  await step("starting in dark mode does not flash white", async () => {
    assert(darkStartup.meanLuminance < 145, `mean luminance ${darkStartup.meanLuminance.toFixed(1)} is too bright`);
    return `mean luminance ${darkStartup.meanLuminance.toFixed(1)}`;
  });
  await step("dark caption buttons are captured over the content", async () => {
    const g = await geometry(dark.app, dark.page);
    assert(g.caption.width > 80, `caption width ${g.caption.width}`);
    const shot = await capture(dark.app, dark.page, "caption-dark.png", { x: g.caption.x, y: 4, width: g.caption.width, height: Math.max(40, g.caption.height - 8) });
    assert(shot.lightPixelRatio > 0.001, `dark caption symbols are not visible (light pixel ratio ${shot.lightPixelRatio})`);
    return `caption ${g.caption.width}x${g.caption.height} at x ${g.caption.x}, symbol ratio ${(shot.lightPixelRatio * 100).toFixed(2)}%`;
  });
  await step("the dark error banner stays clear and dismisses without hitting caption buttons", async () => {
    const detail = await exerciseAppErrorCaptionClearance(dark, "dark-native", true);
    const g = await geometry(dark.app, dark.page);
    return `${detail}; display scale ${g.display.scaleFactor}`;
  });
  await closeInstance(dark);

  const t = await launch("light");
  try {
    await t.page.waitForSelector(".app", { timeout: 20_000 });
    await setWindowBounds(t.app, 1000, 700);
    await sleep(850);
    await focusWindow(t.app);

    let g = await geometry(t.app, t.page);
    manifest.desktopScale ??= g.display.scaleFactor;
    await step("the application menu is removed and content fills the window", async () => {
      assert(g.menuIsNull, "Menu.getApplicationMenu() is not null");
      assert(g.contentBounds.width >= g.bounds.width - 1 && g.contentBounds.height >= g.bounds.height - 1,
        `content ${g.contentBounds.width}x${g.contentBounds.height}, window ${g.bounds.width}x${g.bounds.height}`);
      return `content fills the ${g.bounds.width}x${g.bounds.height} window`;
    });

    await capture(t.app, t.page, "window-light.png");
    await capture(t.app, t.page, "caption-light.png", { x: g.caption.x - 12, y: 0, width: g.caption.width + 12, height: Math.max(54, g.caption.height + 10) });

    await step("caption-button geometry is exposed over the content", async () => {
      assert(g.caption.width >= 100 && g.caption.width <= 220, `unexpected caption width ${g.caption.width}`);
      assert(g.caption.height >= 30 && g.caption.height <= 70, `unexpected caption height ${g.caption.height}`);
      assert(Math.abs(g.caption.x + g.caption.width - g.viewport.width) <= 2,
        `caption ends at ${g.caption.x + g.caption.width}, viewport is ${g.viewport.width}`);
      return `${g.caption.width}x${g.caption.height}, right edge aligned`;
    });

    await step("live appearance switching reaches the native chrome", async () => {
      const waitForAppearance = async (mode) => {
        await t.page.waitForFunction(
          (scheme) => document.documentElement.dataset.appearance === scheme,
          mode,
          { timeout: 8000 },
        );
        const deadline = Date.now() + 8000;
        let gg = null;
        do {
          gg = await geometry(t.app, t.page);
          if (gg.themeSource === mode) {
            await sleep(350);
            return gg;
          }
          await sleep(120);
        } while (Date.now() < deadline);
        throw new Error(`native theme source did not become ${mode}; last=${gg?.themeSource}`);
      };
      const captionShot = async (gg, name) =>
        capture(t.app, t.page, name, {
          x: gg.caption.x,
          y: 4,
          width: gg.caption.width,
          height: Math.max(40, gg.caption.height - 8),
        });
      await invokeApi(t, "settings:set", { appearanceMode: "dark" });
      const darkG = await waitForAppearance("dark");
      const darkShot = await captionShot(darkG, "caption-live-dark.png");
      assert(darkShot.lightPixelRatio > 0.001, `dark-mode caption symbols are not visible (light ratio ${darkShot.lightPixelRatio})`);
      await invokeApi(t, "settings:set", { appearanceMode: "light" });
      const lightG = await waitForAppearance("light");
      const lightShot = await captionShot(lightG, "caption-live-light.png");
      assert(lightShot.darkPixelRatio > 0.001, `light-mode caption symbols are not visible (dark ratio ${lightShot.darkPixelRatio})`);
      g = lightG;
      return `themeSource dark/light, symbol ratios ${(darkShot.lightPixelRatio * 100).toFixed(2)}%/${(lightShot.darkPixelRatio * 100).toFixed(2)}%`;
    });

    await step("pressing Alt does not bring back a menu", async () => {
      const sf0 = g.display.scaleFactor;
      const neutral = phys({ x: g.contentBounds.x + Math.min(420, g.bounds.width - 40), y: g.contentBounds.y + 260 }, sf0);
      input("move", { X: neutral.x, Y: neutral.y });
      await sleep(650);
      const before = await capture(t.app, t.page, "alt-before.png", { x: 0, y: 0, width: g.viewport.width, height: 72 });
      await primeFocus(t);
      input("keys", { Keys: "18" });
      await sleep(550);
      const after = await capture(t.app, t.page, "alt-after.png", { x: 0, y: 0, width: g.viewport.width, height: 72 });
      const diff = sampleDiff(before, after);
      const now = await geometry(t.app, t.page);
      assert(now.menuIsNull, "an application menu exists after Alt");
      assert(diff < 0.025, `top strip changed by ${(diff * 100).toFixed(1)}% after Alt`);
      return `top strip difference ${(diff * 100).toFixed(2)}%`;
    });

    await step("editing shortcuts still work in the composer", async () => {
      const inputSel = ".composer textarea, .composer [contenteditable='true']";
      assert(await t.page.locator(inputSel).count() > 0, "no composer input");
      const gg = await geometry(t.app, t.page);
      const box = await t.page.locator(inputSel).first().boundingBox();
      assert(box, "composer input has no box");
      const sf = gg.display.scaleFactor;
      const cp = phys({ x: gg.contentBounds.x + box.x + Math.min(120, box.width / 2), y: gg.contentBounds.y + box.y + box.height / 2 }, sf);
      input("click", { X: cp.x, Y: cp.y });
      await sleep(180);
      await t.page.keyboard.type("abc");
      const chord = async (keys) => {
        input("keys", { Keys: keys });
        await sleep(180);
      };
      await chord("17+65"); // Ctrl+A
      await chord("17+88"); // Ctrl+X
      assert((await editingValue(t.page)) === "", `after cut: ${JSON.stringify(await editingValue(t.page))}`);
      await chord("17+86"); // Ctrl+V
      assert((await editingValue(t.page)) === "abc", `after paste: ${JSON.stringify(await editingValue(t.page))}`);
      await chord("17+90"); // Ctrl+Z
      assert((await editingValue(t.page)) === "", `after undo: ${JSON.stringify(await editingValue(t.page))}`);
      await chord("17+89"); // Ctrl+Y
      assert((await editingValue(t.page)) === "abc", `after redo: ${JSON.stringify(await editingValue(t.page))}`);
      await chord("17+65");
      await chord("17+67"); // Ctrl+C
      await chord("17+88");
      assert((await editingValue(t.page)) === "", "copy/cut sequence did not clear the field");
      await chord("17+86");
      assert((await editingValue(t.page)) === "abc", "clipboard paste after copy failed");
      await t.page.locator(inputSel).first().fill("");
      return "select all, cut, copy, paste, undo and redo";
    });

    await step("application shortcuts still work without menu accelerators", async () => {
      await primeFocus(t);
      input("keys", { Keys: "17+188" }); // Ctrl+Comma
      await sleep(650);
      assert(await t.page.locator(".settings-modal").count() > 0, "Ctrl+Comma did not open Settings");
      await t.page.locator(".settings-back-row").click();
      await sleep(450);
      assert((await t.page.locator(".settings-modal").count()) === 0, "clicking the Settings back row did not close Settings");
      const hadSidebar = (await geometry(t.app, t.page)).sidebarVisible;
      input("keys", { Keys: "17+66" }); // Ctrl+B
      await sleep(650);
      const now = await geometry(t.app, t.page);
      assert(now.sidebarVisible !== hadSidebar, `sidebar visibility stayed ${now.sidebarVisible}`);
      input("keys", { Keys: "17+66" });
      await sleep(650);
      const restored = await geometry(t.app, t.page);
      assert(restored.sidebarVisible === hadSidebar, "sidebar did not toggle back");
      return "Ctrl+Comma and Ctrl+B";
    });

    await step("header controls stay clear of the caption buttons at supported widths", async () => {
      const widths = [860, 1000, 1280];
      const rows = [];
      for (const width of widths) {
        await setWindowBounds(t.app, width, 700);
        await sleep(500);
        const gg = await geometry(t.app, t.page);
        const overlap = await t.page.evaluate((cap) => {
          const bad = [];
          for (const el of document.querySelectorAll("button, input, textarea, select, a[href], [role='button']")) {
            const r = el.getBoundingClientRect();
            if (!r.width || !r.height || r.bottom < 0 || r.top > cap.height + 2) continue;
            if (r.right > cap.x + 1 && r.left < cap.x + cap.width - 1 && r.top < cap.height) {
              bad.push(`${el.tagName.toLowerCase()}.${String(el.className).split(/\s+/)[0]}@${Math.round(r.left)},${Math.round(r.top)},${Math.round(r.right)}`);
            }
          }
          return bad;
        }, gg.caption);
        assert(overlap.length === 0, `width ${width}: ${overlap.slice(0, 4).join("; ")}`);
        rows.push(`${width}: caption starts at ${Math.round(gg.caption.x)}px`);
      }
      await setWindowBounds(t.app, 1000, 700);
      await sleep(500);
      return rows.join(", ");
    });

    await step("the empty top strip drags the window", async () => {
      await setWindowBounds(t.app, 1000, 700);
      await sleep(450);
      await primeFocus(t);
      let gg = await geometry(t.app, t.page);
      const before = gg.bounds;
      const sf = gg.display.scaleFactor;
      const start = await emptyChromePoint(t);
      input("drag", { X: start.x, Y: start.y, DX: Math.round(85 * sf), DY: Math.round(55 * sf) });
      const afterState = await waitForWindowState(t.app, (s) => !s.gone && !s.maximized && Math.abs(s.bounds.x - before.x) > 35 && Math.abs(s.bounds.y - before.y) > 25, 3500);
      return `moved (${before.x},${before.y}) -> (${afterState.bounds.x},${afterState.bounds.y})`;
    });

    await step("an empty part of the sidebar tray drags the window", async () => {
      await setWindowBounds(t.app, 1000, 700);
      await sleep(450);
      await focusWindow(t.app);
      const gg = await geometry(t.app, t.page);
      const before = gg.bounds;
      const spot = await t.page.evaluate(() => {
        const grow = document.querySelector(".sidebar-head .grow");
        if (!grow) return null;
        const r = grow.getBoundingClientRect();
        let textRight = r.left + 12;
        const text = [...grow.childNodes].find((n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim());
        if (text) {
          const range = document.createRange();
          range.selectNodeContents(text);
          const tr = range.getBoundingClientRect();
          if (tr.width > 0) textRight = tr.right;
        }
        if (r.right - textRight < 18) return null;
        return { x: (textRight + r.right) / 2, y: r.top + r.height / 2 };
      });
      assert(spot, "no empty sidebar heading spot");
      const sf = gg.display.scaleFactor;
      const start = phys({ x: gg.contentBounds.x + spot.x, y: gg.contentBounds.y + spot.y }, sf);
      input("drag", { X: start.x, Y: start.y, DX: Math.round(65 * sf), DY: Math.round(35 * sf) });
      const afterState = await waitForWindowState(t.app, (s) => !s.gone && !s.maximized && Math.abs(s.bounds.x - before.x) > 25 && Math.abs(s.bounds.y - before.y) > 15, 3500);
      return `moved (${before.x},${before.y}) -> (${afterState.bounds.x},${afterState.bounds.y})`;
    });

    await step("dragging inside the thread list does not drag the window", async () => {
      await setWindowBounds(t.app, 1000, 700);
      await sleep(450);
      const gg = await geometry(t.app, t.page);
      const before = gg.bounds;
      const sf = gg.display.scaleFactor;
      const rect = await t.page.locator(".thread-list .row").first().boundingBox().catch(() => null);
      assert(rect, "no thread-list row");
      const start = phys({ x: gg.contentBounds.x + rect.x + rect.width / 2, y: gg.contentBounds.y + rect.y + rect.height / 2 }, sf);
      input("drag", { X: start.x, Y: start.y, DX: Math.round(60 * sf), DY: Math.round(35 * sf) });
      await sleep(650);
      const after = (await geometry(t.app, t.page)).bounds;
      assert(Math.abs(after.x - before.x) <= 2 && Math.abs(after.y - before.y) <= 2,
        `window moved (${before.x},${before.y}) -> (${after.x},${after.y})`);
      return "list rows keep their own drag behavior";
    });

    await step("dragging inside a composer field does not drag the window", async () => {
      await setWindowBounds(t.app, 1000, 700);
      await sleep(450);
      const cg = await geometry(t.app, t.page);
      const before = cg.bounds;
      const sf = cg.display.scaleFactor;
      const rect = await t.page.locator(".composer textarea, .composer [contenteditable='true']").first().boundingBox().catch(() => null);
      assert(rect, "no composer input box");
      const start = phys({ x: cg.contentBounds.x + rect.x + Math.min(120, rect.width / 2), y: cg.contentBounds.y + rect.y + rect.height / 2 }, sf);
      input("drag", { X: start.x, Y: start.y, DX: Math.round(60 * sf), DY: Math.round(35 * sf) });
      await sleep(650);
      const after = (await geometry(t.app, t.page)).bounds;
      assert(Math.abs(after.x - before.x) <= 2 && Math.abs(after.y - before.y) <= 2,
        `window moved (${before.x},${before.y}) -> (${after.x},${after.y})`);
      return "composer drags select/edit text only";
    });

    await step("double-clicking the empty top strip toggles maximize", async () => {
      await setWindowBounds(t.app, 1000, 700);
      await sleep(450);
      await focusWindow(t.app);
      const p = await emptyChromePoint(t);
      input("dclick", { X: p.x, Y: p.y });
      await waitForWindowState(t.app, (s) => s.maximized, 3500);
      const p2 = await emptyChromePoint(t);
      input("dclick", { X: p2.x, Y: p2.y });
      await waitForWindowState(t.app, (s) => !s.maximized && !s.gone, 3500);
      return "maximized and restored";
    });

    await step("Windows caption buttons minimize, maximize and restore", async () => {
      await setWindowBounds(t.app, 1000, 700);
      await sleep(450);
      await focusWindow(t.app);
      let gg = await geometry(t.app, t.page);
      const sf = gg.display.scaleFactor;
      const captionPoint = (fraction) => phys({
        x: gg.contentBounds.x + gg.caption.x + gg.caption.width * fraction,
        y: gg.contentBounds.y + gg.caption.height * 0.5,
      }, sf);
      const min = captionPoint(1 / 6);
      input("click", { X: min.x, Y: min.y });
      await waitForWindowState(t.app, (s) => s.minimized, 3500);
      await t.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.restore());
      await waitForWindowState(t.app, (s) => !s.minimized && !s.gone, 3500);
      await focusWindow(t.app);
      gg = await geometry(t.app, t.page);
      const max = phys({
        x: gg.contentBounds.x + gg.caption.x + gg.caption.width * 0.5,
        y: gg.contentBounds.y + gg.caption.height * 0.5,
      }, sf);
      input("click", { X: max.x, Y: max.y });
      await waitForWindowState(t.app, (s) => s.maximized, 3500);
      gg = await geometry(t.app, t.page);
      const restore = phys({
        x: gg.contentBounds.x + gg.caption.x + gg.caption.width * 0.5,
        y: gg.contentBounds.y + gg.caption.height * 0.5,
      }, sf);
      input("click", { X: restore.x, Y: restore.y });
      await waitForWindowState(t.app, (s) => !s.maximized && !s.gone, 3500);
      return "minimize, maximize and restore hit their native buttons";
    });

    await step("the resize edge still resizes the frame", async () => {
      let outcome = null;
      let tried = [];
      // Windows keeps a few invisible resize pixels outside the visible edge;
      // their exact position varies with the thick-frame metrics and DPI.
      for (const offset of [-2, 3, -8]) {
        await setWindowBounds(t.app, 1000, 700);
        await sleep(450);
        await focusWindow(t.app);
        const gg = await geometry(t.app, t.page);
        const before = gg.bounds;
        const sf = gg.display.scaleFactor;
        const edge = phys({ x: before.x + before.width + offset, y: before.y + Math.round(before.height * 0.55) }, sf);
        input("drag", { X: edge.x, Y: edge.y, DX: Math.round(72 * sf), DY: 0 });
        await sleep(850);
        const state = await t.app.evaluate(({ BrowserWindow }) => {
          const w = BrowserWindow.getAllWindows()[0];
          return w && !w.isDestroyed() ? { bounds: w.getBounds() } : { gone: true };
        });
        tried.push(`${offset}:${before.width}->${state.bounds?.width}`);
        if (!state.gone && state.bounds.width > before.width + 30) {
          outcome = { before, after: state.bounds, offset };
          break;
        }
      }
      assert(outcome, `no resize-edge hit worked (${tried.join(", ")})`);
      return `width ${outcome.before.width} -> ${outcome.after.width} at edge offset ${outcome.offset}`;
    });

    await step("Win+arrow snapping keeps the window inside the work area", async () => {
      await setWindowBounds(t.app, 1000, 700);
      await sleep(450);
      await primeFocus(t);
      input("keys", { Keys: "91+37" }); // Win+Left
      const snapped = await waitForWindowState(t.app, (s) => {
        if (s.gone || s.maximized) return false;
        return s.bounds.width < s.area.width * 0.75 && s.bounds.x <= s.area.x + 30;
      }, 9000);
      const gg = await geometry(t.app, t.page);
      const area = gg.display.workArea;
      assert(snapped.bounds.x >= area.x - 2 && snapped.bounds.y >= area.y - 2, `negative clipped origin ${snapped.bounds.x},${snapped.bounds.y}`);
      assert(snapped.bounds.x + snapped.bounds.width <= area.x + area.width + 2, "right edge beyond work area");
      assert(snapped.bounds.y + snapped.bounds.height <= area.y + area.height + 2, "bottom edge beyond work area");
      await capture(t.app, t.page, "snapped-left.png");
      await t.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.maximize());
      const maxed = await waitForWindowState(t.app, (s) => s.maximized, 3500);
      const overhang = {
        left: maxed.area.x - maxed.bounds.x,
        top: maxed.area.y - maxed.bounds.y,
        right: maxed.bounds.x + maxed.bounds.width - (maxed.area.x + maxed.area.width),
        bottom: maxed.bounds.y + maxed.bounds.height - (maxed.area.y + maxed.area.height),
      };
      assert(maxed.bounds.width >= maxed.area.width - 2, `maximized width ${maxed.bounds.width}, work area width ${maxed.area.width}`);
      assert(maxed.bounds.height >= maxed.area.height - 2, `maximized height ${maxed.bounds.height}, work area height ${maxed.area.height}`);
      for (const [side, value] of Object.entries(overhang)) {
        assert(value >= -1 && value <= 16, `maximized ${side} overhang ${value}: ${JSON.stringify({ bounds: maxed.bounds, area: maxed.area })}`);
      }
      assert(Math.abs(overhang.left - overhang.right) <= 2, `asymmetric horizontal overhang ${JSON.stringify(overhang)}`);
      await capture(t.app, t.page, "maximized.png");
      return `left snap ${snapped.bounds.width}x${snapped.bounds.height} and maximized ${maxed.bounds.width}x${maxed.bounds.height} stayed inside the work area`;
    });

    await step("hovering maximize invokes the Windows snap-layout affordance", async () => {
      if (windowsBuild() < 22000) throw new Error("this Windows build predates snap layouts");
      await setWindowBounds(t.app, 1000, 700);
      await sleep(450);
      await focusWindow(t.app);
      const gg = await geometry(t.app, t.page);
      const sf = gg.display.scaleFactor;
      const away = phys({ x: gg.contentBounds.x + gg.caption.x - 180, y: gg.contentBounds.y + 260 }, sf);
      input("move", { X: away.x, Y: away.y });
      await sleep(500);
      const rel = { x: Math.max(0, gg.caption.x - 110), y: 0, width: gg.caption.width + 120, height: 290 };
      const before = await capture(t.app, t.page, "snap-layout-before.png", rel);
      const p = phys({ x: gg.contentBounds.x + gg.caption.x + gg.caption.width * 0.5, y: gg.contentBounds.y + gg.caption.height * 0.5 }, sf);
      input("move", { X: p.x, Y: p.y });
      await sleep(1100);
      const after = await capture(t.app, t.page, "snap-layout-hover.png", rel, true);
      const diff = sampleDiff(before, after);
      assert(diff > 0.015, `hover area changed by only ${(diff * 100).toFixed(2)}%`);
      input("move", { X: p.x - Math.round(180 * sf), Y: p.y + Math.round(220 * sf) });
      return `snap-layout area changed by ${(diff * 100).toFixed(1)}%`;
    });

    await step("the close caption button closes the window", async () => {
      await setWindowBounds(t.app, 1000, 700);
      await sleep(450);
      await focusWindow(t.app);
      const gg = await geometry(t.app, t.page);
      const sf = gg.display.scaleFactor;
      const p = phys({ x: gg.contentBounds.x + gg.caption.x + gg.caption.width * (5 / 6), y: gg.contentBounds.y + gg.caption.height * 0.5 }, sf);
      const exited = new Promise((resolve) => t.app.process()?.once("exit", resolve));
      input("click", { X: p.x, Y: p.y });
      const done = await waitProcessExit(t.app, exited);
      assert(done, "the app process did not exit after the close button");
      t.closed = true;
      return "process exited";
    });
  } finally {
    await closeInstance(t);
  }

  for (const scaleRun of captionStressScales()) {
    await step(`stressed header controls stay clear at ${scaleRun.label} scaling`, async () => {
      const inst = await launch("light", scaleRun.value ?? undefined, true);
      try {
        const details = await exerciseCaptionStress(
          inst,
          scaleRun.label,
          scaleRun.value === null || Number.isInteger(scaleRun.value),
        );
        const g = await geometry(inst.app, inst.page);
        return `${details}; display scale ${g.display.scaleFactor}, caption ${g.caption.width}px`;
      } finally {
        await closeInstance(inst);
      }
    });
  }

  await step("Alt+F4 closes the window", async () => {
    const alt = await launch("light");
    try {
      await alt.page.waitForSelector(".app", { timeout: 20_000 });
      await setWindowBounds(alt.app, 1000, 700);
      await sleep(600);
      await primeFocus(alt);
      const exited = new Promise((resolve) => alt.app.process()?.once("exit", resolve));
      input("keys", { Keys: "18+115" });
      const done = await waitProcessExit(alt.app, exited);
      assert(done, "the app process did not exit after Alt+F4");
      alt.closed = true;
    } finally {
      await closeInstance(alt);
    }
    return "process exited";
  });

  await step("taskbar and Alt+Tab use the product name", async () => {
    const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
    const inst = await launch("light");
    try {
      await inst.page.waitForSelector(".app", { timeout: 20_000 });
      const g = await geometry(inst.app, inst.page);
      assert(g.title.includes(pkg.productName), `window title ${JSON.stringify(g.title)} does not include ${JSON.stringify(pkg.productName)}`);
      assert(g.appName === pkg.productName, `app name ${JSON.stringify(g.appName)} does not match package productName`);
      return g.title;
    } finally {
      await closeInstance(inst);
    }
  });
}

try {
  await run();
} finally {
  for (const inst of instances.splice(0)) await closeInstance(inst).catch(() => {});
  cleanupHelperArtifacts();
  manifest.finishedAt = new Date().toISOString();
  manifest.result = failures ? "fail" : "pass";
  writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
}

log(`${manifest.checks.length - failures}/${manifest.checks.length} checks passed; evidence and manifest.json in ${out}`);
if (failures) process.exit(1);
