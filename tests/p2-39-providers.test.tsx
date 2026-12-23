// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-19.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-25 component tests: all v3.4.0 providers, unsupported Windows cards,
// status dots, provider choosing and switches, the hover icon rail, folded
// accounts, en/zh-Hans, plus the original P2-39 rail behavior.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { DOMImplementation } from "@xmldom/xmldom";
import { afterEach, describe, expect, it } from "vitest";
import { defaultSettings } from "../src/main/store";
import {
  installProviderRailWheelIsolation,
  ProviderAccountsRow,
  ProvidersSection,
} from "../src/renderer/components/ProvidersSection";
import { translate } from "../src/renderer/i18n";
import { LanguageContext } from "../src/renderer/locale";
import { requestValidators } from "../src/shared/ipc";
import {
  MAC_PROVIDER_IDS,
  groupProviders,
  providerEntries,
  toggleHiddenProvider,
  visibleProviders,
} from "../src/shared/providerSettings";
import type { AppInfo, CodexSetupState, LanguageId, Settings } from "../src/shared/types";

const prevWindow = (globalThis as { window?: unknown }).window;
const prevDocument = (globalThis as { document?: unknown }).document;

afterEach(() => {
  const g = globalThis as { window?: unknown; document?: unknown; IS_REACT_ACT_ENVIRONMENT?: boolean };
  if (prevWindow === undefined) delete g.window;
  else g.window = prevWindow;
  if (prevDocument === undefined) delete g.document;
  else g.document = prevDocument;
  delete g.IS_REACT_ACT_ENVIRONMENT;
});

function appInfo(over: Partial<AppInfo> = {}): AppInfo {
  return {
    appVersion: "0.3.0",
    baselineTag: "v3.0.26",
    baselineCommit: "23ac46c6f2e922d62b1a388f3ead7c42260e2dd4",
    dataRoot: "C:\\synthetic\\data",
    providerId: "mock",
    providerLabel: "Mock Provider",
    mock: true,
    mode: "mock",
    realCli: { status: "not-configured" },
    codex: { state: "unconfigured", protocolPin: "0.118.0", cliVersion: "unknown" },
    ...over,
  } as AppInfo;
}

function setup(over: Partial<CodexSetupState> = {}): CodexSetupState {
  return {
    savedExecutable: null,
    pendingExecutable: null,
    chooserBusy: false,
    providerOverride: null,
    launchProvider: "codex",
    effectiveSource: "saved",
    effectiveExecutable: "C:\\synthetic\\tools\\codex.exe",
    savedEffect: "active",
    runtime: {
      state: "configured-unverified",
      executable: "C:\\synthetic\\tools\\codex.exe",
      codexHomeId: "home-synthetic-01",
      protocolPin: "0.118.0",
      cliVersion: "0.118.0",
    },
    mutable: true,
    ...over,
  };
}

function codexProvider(info: AppInfo, codex: CodexSetupState | null) {
  return providerEntries(info, codex).find((e) => e.id === "codex")!;
}

function section(lang: LanguageId, settings: Settings, info = appInfo(), codex: CodexSetupState | null = null) {
  return createElement(
    LanguageContext.Provider,
    { value: lang },
    createElement(ProvidersSection, {
      settings,
      info,
      codex,
    }),
  );
}

type Calls = { channel: string; payload: unknown }[];

function installDom(calls: Calls, accountSnapshot?: unknown): Document {
  const doc = new DOMImplementation().createDocument(null, "html", null) as Document;
  const noop = { addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => true };
  const define = (target: object, values: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(values)) {
      Object.defineProperty(target, k, { value: v, writable: true, configurable: true });
    }
  };
  const createText = doc.createTextNode.bind(doc);
  const createElementNode = doc.createElement.bind(doc) as (tagName: string) => Element;
  const dispatchFocus = (el: Element) => {
    Object.defineProperty(doc, "activeElement", { value: el, writable: true, configurable: true });
    const chain: Node[] = [];
    for (let node: Node | null = el; node; node = node.parentNode) chain.unshift(node);
    const propsFor = (node: Node) => {
      const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
      return key
        ? Reflect.get(node, key) as { onFocus?: (e: object) => void; onFocusCapture?: (e: object) => void } | undefined
        : undefined;
    };
    for (const node of chain) {
      const props = propsFor(node);
      if (typeof props?.onFocusCapture === "function") {
        props.onFocusCapture({ currentTarget: node, target: el, relatedTarget: null });
      }
    }
    for (const node of [...chain].reverse()) {
      const props = propsFor(node);
      if (typeof props?.onFocus === "function") {
        props.onFocus({ currentTarget: node, target: el, relatedTarget: null });
      }
    }
  };
  define(doc, {
    ...noop,
    activeElement: null,
    createElement: (tagName: string) => {
      const el = createElementNode(tagName);
      Object.defineProperty(el, "focus", {
        configurable: true,
        value: () => dispatchFocus(el),
      });
      if ((el as { style?: unknown }).style === undefined) {
        Object.defineProperty(el, "style", { value: {}, writable: true, configurable: true });
      }
      return el;
    },
    createTextNode: (data: string) => {
      const node = createText(data);
      Object.defineProperty(node, "nodeValue", {
        configurable: true,
        get: () => node.data,
        set: (v: string) => {
          node.data = String(v);
        },
      });
      return node;
    },
  });
  const body = doc.createElement("body");
  doc.documentElement.appendChild(body);
  define(doc, { body });
  function HTMLIFrameElement(): void {}
  const win = {
    ...noop,
    document: doc,
    HTMLIFrameElement,
    setTimeout,
    clearTimeout,
    tivano: {
      platform: "win32",
      invoke: async (channel: string, payload: unknown) => {
        calls.push({ channel, payload });
        if (channel.startsWith("providerAccounts:")) {
          if (channel === "providerAccounts:consume-reset") return { outcome: "reset", state: accountSnapshot ?? {} };
          if (channel === "providerAccounts:state" || channel === "providerAccounts:refresh") return accountSnapshot ?? {};
          return { error: null, state: accountSnapshot ?? {} };
        }
        return {};
      },
      onEvent: () => () => {},
    },
  };
  define(doc, { defaultView: win });
  const g = globalThis as { window?: unknown; document?: unknown; IS_REACT_ACT_ENVIRONMENT?: boolean };
  g.window = win;
  g.document = doc;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  return doc;
}

async function mount(doc: Document, node: React.ReactElement) {
  const container = doc.createElement("div");
  Object.defineProperty(container, "addEventListener", { value: () => {}, configurable: true });
  Object.defineProperty(container, "removeEventListener", { value: () => {}, configurable: true });
  const pane = doc.createElement("div");
  pane.setAttribute("class", "settings-pane");
  Object.defineProperty(pane, "scrollTop", { value: 42, writable: true, configurable: true });
  pane.appendChild(container);
  doc.body.appendChild(pane);
  const root = createRoot(container);
  await act(async () => root.render(node));
  return { container, root, pane };
}

function buttons(container: Element, match: (b: Element) => boolean): Element[] {
  return Array.from(container.getElementsByTagName("button")).filter(match);
}

async function fire(el: Element, handler: string, event: object = {}) {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  const props = Reflect.get(el, key!) as Record<string, (e: object) => void> | undefined;
  await act(async () => props![handler]!({ currentTarget: el, relatedTarget: null, ...event }));
}

describe("P2-39 provider model", () => {
  it("maps Codex setup to ready, needs attention and not installed", () => {
    expect(codexProvider(appInfo({ mode: "codex", providerId: "codex" }), null).status).toBe("notInstalled");
    const configured = codexProvider(appInfo({ mode: "codex", providerId: "codex" }), setup());
    expect(configured).toMatchObject({ id: "codex", status: "attention", version: "0.118.0", runtimeState: "configured-unverified" });
    expect(configured.accounts).toEqual([
      { id: "codex-home", title: "Default account", detail: "home-synthetic-01", active: true },
    ]);
    const signedIn = codexProvider(
      appInfo({ mode: "codex", providerId: "codex" }),
      setup({
        runtime: {
          state: "configured-unverified",
          executable: "C:\synthetic\tools\codex.exe",
          codexHomeId: "home-synthetic-01",
          protocolPin: "0.118.0",
          cliVersion: "0.118.0",
          auth: "signedIn",
          authMessage: "Logged in using ChatGPT",
        },
      }),
    );
    expect(signedIn.status).toBe("ready");
    expect(signedIn.signedOut).toBe(false);
    expect(signedIn.accounts[0]).toMatchObject({
      title: "Signed in through Codex CLI",
      detail: "Logged in using ChatGPT",
    });
    const signedOut = codexProvider(
      appInfo({ mode: "codex", providerId: "codex" }),
      setup({
        runtime: {
          state: "configured-unverified",
          executable: "C:\synthetic\tools\codex.exe",
          codexHomeId: "home-synthetic-01",
          protocolPin: "0.118.0",
          cliVersion: "0.118.0",
          auth: "signedOut",
        },
      }),
    );
    expect(signedOut.status).toBe("attention");
    expect(signedOut.signedOut).toBe(true);
    const unsupported = setup({ runtime: { state: "unsupported", protocolPin: "0.118.0", cliVersion: "unknown", reason: "Unsupported Codex CLI version" } });
    expect(codexProvider(appInfo(), unsupported).status).toBe("attention");
    expect(codexProvider(appInfo(), setup({ savedInvalidReason: "missing" })).status).toBe("attention");
    const bootError = setup({
      runtime: { state: "unconfigured", protocolPin: "0.118.0", cliVersion: "unknown", reason: "invalid executable" },
    });
    expect(codexProvider(appInfo(), bootError).status).toBe("attention");
    const blocked = setup({
      launchProvider: "mock",
      effectiveSource: null,
      effectiveExecutable: null,
      runtime: null,
      savedExecutable: "C:\\synthetic\\tools\\codex.exe",
      savedEffect: "blocked",
      savedBlockReason: "blocked by TIVANO_PROVIDER",
    });
    expect(codexProvider(appInfo(), blocked)).toMatchObject({ status: "attention", reason: "blocked by TIVANO_PROVIDER" });
    const pending = setup({
      launchProvider: "mock",
      effectiveSource: null,
      effectiveExecutable: null,
      runtime: null,
      savedExecutable: "C:\\synthetic\\tools\\codex.exe",
      savedEffect: "pending-restart",
    });
    expect(codexProvider(appInfo(), pending).status).toBe("attention");
    expect(renderToStaticMarkup(section("en", defaultSettings(), appInfo(), pending))).toContain("Takes effect on next launch");
    const fixtureBlocked = setup({
      effectiveSource: "fixture",
      effectiveExecutable: null,
      runtime: { state: "fixture", protocolPin: "0.118.0", cliVersion: "unknown", codexHomeId: "home-fixture" },
      savedExecutable: "C:\\synthetic\\tools\\codex.exe",
      savedEffect: "blocked",
      savedBlockReason: "TIVANO_CODEX_FIXTURE overrides the saved path for this launch",
    });
    expect(codexProvider(appInfo(), fixtureBlocked)).toMatchObject({
      status: "attention",
      reason: "TIVANO_CODEX_FIXTURE overrides the saved path for this launch",
    });
  });

  it("labels the Codex offline fixture instead of presenting it as a real CLI", () => {
    const fixtureSetupForLookup = setup({
      effectiveSource: "fixture",
      effectiveExecutable: null,
      runtime: { state: "fixture", protocolPin: "0.118.0", cliVersion: "unknown", codexHomeId: "home-fixture" },
    });
    const fixture = codexProvider(appInfo({ mode: "codex", providerId: "codex" }), fixtureSetupForLookup);
    expect(fixture).toMatchObject({
      id: "codex",
      name: "Codex (offline fixture)",
      route: "Offline Codex protocol fixture — deterministic, no real CLI or model",
      status: "ready",
    });
    const fixtureSetup = setup({
      effectiveSource: "fixture",
      effectiveExecutable: null,
      runtime: { state: "fixture", protocolPin: "0.118.0", cliVersion: "unknown", codexHomeId: "home-fixture" },
    });
    const html = renderToStaticMarkup(section("en", defaultSettings(), appInfo({ mode: "codex", providerId: "codex" }), fixtureSetup));
    expect(html).toContain("Codex (offline fixture)");
    expect(html).not.toContain("Automatic update checks are off.");
    expect(html).not.toContain("Version unknown");
  });

  it("lists every v3.4.0 provider alphabetically by group, keeps the offline provider, and filters hidden ids", () => {
    const entries = providerEntries(appInfo(), null);
    expect(entries.filter((e) => e.group !== "offline").map((e) => e.id)).toEqual([...MAC_PROVIDER_IDS]);
    expect(entries).toHaveLength(16);
    expect(entries.at(-1)).toMatchObject({ id: "mock", group: "offline", windowsSupported: true });
    expect(groupProviders(entries).map((g) => g.group)).toEqual(["agentCLI", "tivanoCode", "offline"]);
    const withoutCodex = visibleProviders(entries, ["codex"]).map((e) => e.id);
    expect(withoutCodex).not.toContain("codex");
    expect(withoutCodex).toContain("mock");
    expect(withoutCodex).toHaveLength(15);
    expect(visibleProviders(entries, ["cursor"]).map((e) => e.id)).not.toContain("grok");
    expect(toggleHiddenProvider(undefined, "codex")).toEqual(["codex"]);
    expect(toggleHiddenProvider(["codex", "mock"], "codex")).toEqual(["mock"]);
  });

  it("accepts the new settings fields over IPC and leaves them unset by default", () => {
    const s = defaultSettings();
    expect(s.checksCLIUpdates).toBeUndefined();
    expect(s.showsProviderBinaryPaths).toBeUndefined();
    expect(s.showsProviderUsage).toBeUndefined();
    expect(() =>
      requestValidators["settings:set"]({ hiddenProviders: ["mock"], checksCLIUpdates: true, showsProviderUsage: false, showsProviderBinaryPaths: false }),
    ).not.toThrow();
    expect(() => requestValidators["settings:set"]({ checksCLIUpdates: "yes" })).toThrow();
  });
});

describe("P2-39 Settings > Providers view", () => {
  it("renders status dots, All providers, the first card's name + route and default-off switches", () => {
    const html = renderToStaticMarkup(section("en", defaultSettings()));
    expect(html).toContain("Active providers");
    expect(html).toMatch(/aria-expanded="false"[^>]*>Choose providers<\/button>/);
    expect(html).not.toContain("provider-choose-grid");
    expect(html).toContain('aria-label="All providers"');
    expect(html).toContain('data-status="notInstalled"');
    expect(html).toContain('data-status="ready"');
    expect(html).toContain('<strong>Codex</strong><span class="dim">Codex CLI · ChatGPT plan or API key</span>');
    expect(html).toContain('aria-checked="false" aria-label="Check for updates"');
    expect(html).toContain('aria-checked="false" aria-label="Show executable paths"');
    expect(html).not.toContain("Automatic update checks are off.");
    expect(html).not.toContain("provider-executable");
    expect(html).not.toContain("provider-rail-card");
    for (const id of MAC_PROVIDER_IDS) expect(html).toContain(`data-provider-card="${id}"`);
    expect(html).toContain("Unsupported on Windows yet");
    expect(html).toContain("its adapter is not wired on Windows yet");
    expect(html).toContain('data-testid="provider-refresh"');
    expect(html).toContain('aria-checked="true" aria-label="Show remaining usage"');
    expect(html).not.toContain("1,200 tokens today");
  });

  it("omits update-check fallback copy from a not-installed provider card", () => {
    const html = renderToStaticMarkup(section("en", defaultSettings(), appInfo({ mode: "codex", providerId: "codex" }), null));
    expect(html).toContain('data-provider-card="codex"');
    expect(html).toContain('data-status="notInstalled"');
    expect(html).toContain("Not installed");
    expect(html).not.toContain("Needs attention");
    expect(html).not.toContain("Automatic update checks are off.");
  });

  it("shows executable paths and versions once the switches are on", () => {
    const settings = { ...defaultSettings(), checksCLIUpdates: true, showsProviderBinaryPaths: true };
    const html = renderToStaticMarkup(section("en", settings, appInfo({ mode: "codex", providerId: "codex" }), setup()));
    expect(html).toContain("configured — unverified");
    expect(html).toContain("C:\\synthetic\\tools\\codex.exe");
    expect(html).toContain('aria-checked="true" aria-label="Show executable paths"');
  });

  it("localizes the providers page in zh-Hans", () => {
    const html = renderToStaticMarkup(section("zh-Hans", defaultSettings()));
    for (const s of ["启用的服务商", "选择要启用的服务商", "选择服务商", "全部服务商", "显示剩余额度", "检查更新", "显示可执行文件路径", "重新检查服务商", "Windows 版尚不支持", "账号", "未安装", "已就绪"]) {
      expect(html).toContain(s);
    }
    expect(translate("zh-Hans", "Needs attention")).toBe("需要关注");
    expect(translate("zh-Hans", "Codex (offline fixture)")).toBe("Codex（离线夹具）");
  });

  it("opens provider choosing inside its card and saves visibility", async () => {
    const calls: Calls = [];
    const doc = installDom(calls);
    const { container, root } = await mount(doc, section("en", defaultSettings()));
    const choose = buttons(container, (b) => b.getAttribute("aria-expanded") === "false" && b.textContent === "Choose providers")[0]!;
    await fire(choose, "onClick");
    const grid = Array.from(container.getElementsByTagName("div")).find((d) => d.getAttribute("data-testid") === "provider-choose-grid")!;
    expect(grid).toBeDefined();
    expect((grid.parentNode as Element).getAttribute("class")).toBe("chrome-card prov-card");
    expect(container.toString()).toContain(">Done</button>");
    const tile = buttons(grid, (b) => b.getAttribute("data-provider-id") === "codex")[0]!;
    await fire(tile, "onClick");
    expect(calls).toContainEqual({ channel: "settings:set", payload: { hiddenProviders: ["codex"] } });

    await act(async () => root.render(section("en", { ...defaultSettings(), hiddenProviders: ["codex"] })));
    const rail = Array.from(container.getElementsByTagName("nav"))[0]!;
    expect(buttons(rail, (b) => b.getAttribute("data-provider-id") === "codex")).toHaveLength(0);
    expect(container.toString()).not.toContain('data-provider-card="codex"');
    await act(async () => root.unmount());
  });

  it("keeps rapid provider visibility toggles ordered from the latest click", async () => {
    const calls: Calls = [];
    const doc = installDom(calls);
    const { container, root } = await mount(doc, section("en", defaultSettings()));
    await fire(buttons(container, (b) => b.textContent === "Choose providers")[0]!, "onClick");
    const tile = buttons(container, (b) => b.getAttribute("data-provider-id") === "codex")[0]!;
    await fire(tile, "onClick");
    await fire(tile, "onClick");
    expect(calls.filter((call) => call.channel === "settings:set")).toEqual([
      { channel: "settings:set", payload: { hiddenProviders: ["codex"] } },
      { channel: "settings:set", payload: { hiddenProviders: [] } },
    ]);
    await act(async () => root.unmount());
  });

  it("floats the rail out on hover, selects one provider and collapses on leave", async () => {
    const doc = installDom([]);
    const { container, root, pane } = await mount(doc, section("en", defaultSettings()));
    const wrap = Array.from(container.getElementsByTagName("div")).find((d) => d.getAttribute("data-testid") === "provider-rail")!;
    await fire(wrap, "onMouseEnter");
    expect(wrap.getAttribute("class")).toBe("prov-rail-wrap open");
    const card = Array.from(wrap.getElementsByTagName("div")).find((d) => d.getAttribute("data-testid") === "provider-rail-card")!;
    expect(card.toString()).toContain("Agent CLIs");
    expect(card.toString()).toContain("Offline providers");
    await fire(buttons(card, (b) => b.getAttribute("data-provider-id") === "mock")[0]!, "onClick");
    expect(container.toString()).not.toContain("provider-rail-card");
    expect(container.toString()).toContain('data-provider-card="mock"');
    expect(container.toString()).not.toContain('data-provider-card="codex"');
    expect((pane as unknown as { scrollTop: number }).scrollTop).toBe(0);

    await fire(wrap, "onMouseEnter");
    await fire(wrap, "onMouseLeave");
    await act(async () => new Promise((r) => setTimeout(r, 160)));
    expect(container.toString()).not.toContain("provider-rail-card");
    await act(async () => root.unmount());
  });

  it("restores focus to the collapsed rail without reopening when focus events fire", async () => {
    const doc = installDom([]);
    const { container, root } = await mount(doc, section("en", defaultSettings()));
    const wrap = Array.from(container.getElementsByTagName("div")).find((d) => d.getAttribute("data-testid") === "provider-rail")!;
    await fire(wrap, "onMouseEnter");
    const card = Array.from(wrap.getElementsByTagName("div")).find((d) => d.getAttribute("data-testid") === "provider-rail-card")!;
    const fullMock = buttons(card, (b) => b.getAttribute("data-provider-id") === "mock")[0]!;
    const focusFull = Reflect.get(fullMock, "focus") as (() => void) | undefined;
    focusFull?.();
    await fire(fullMock, "onClick");
    await act(async () => new Promise((r) => setTimeout(r, 30)));
    const nav = Array.from(wrap.getElementsByTagName("nav"))[0]!;
    const collapsedMock = buttons(nav, (b) => b.getAttribute("data-provider-id") === "mock")[0]!;
    expect(doc.activeElement).toBe(collapsedMock);
    expect(wrap.getAttribute("class")).toBe("prov-rail-wrap");
    expect(container.toString()).not.toContain("provider-rail-card");

    await fire(wrap, "onFocusCapture", { target: collapsedMock });
    expect(container.toString()).toContain("provider-rail-card");
    await act(async () => root.unmount());
  });

  it("moves keyboard focus into the floating rail without collapsing it", async () => {
    const doc = installDom([]);
    const { container, root } = await mount(doc, section("en", defaultSettings()));
    const wrap = Array.from(container.getElementsByTagName("div")).find((d) => d.getAttribute("data-testid") === "provider-rail")!;
    const nav = Array.from(wrap.getElementsByTagName("nav"))[0]!;
    const collapsedAll = buttons(nav, (b) => b.getAttribute("data-provider-id") === "all")[0]!;
    await fire(wrap, "onFocusCapture", { target: collapsedAll });
    const card = Array.from(wrap.getElementsByTagName("div")).find((d) => d.getAttribute("data-testid") === "provider-rail-card")!;
    expect(card).toBeDefined();
    const fullAll = buttons(card, (b) => b.getAttribute("data-provider-id") === "all")[0]!;
    expect(doc.activeElement).toBe(fullAll);
    expect(container.toString()).toContain("provider-rail-card");
    await act(async () => root.unmount());
  });

  it("installs a non-passive native wheel listener that contains rail scrolling", async () => {
    const doc = installDom([]);
    type Listener = (event: { preventDefault(): void; stopPropagation(): void; deltaY: number; deltaMode: number }) => void;
    const calls: { type: string; listener: Listener; options?: { passive?: boolean } | undefined }[] = [];
    const removed: string[] = [];
    const wrapTarget = doc.createElement("div") as HTMLElement;
    Object.defineProperty(wrapTarget, "addEventListener", {
      configurable: true,
      value: (type: string, listener: Listener, options?: { passive?: boolean }) => {
        calls.push({ type, listener, options });
      },
    });
    Object.defineProperty(wrapTarget, "removeEventListener", {
      configurable: true,
      value: (type: string) => {
        removed.push(type);
      },
    });
    const card = doc.createElement("div") as HTMLElement;
    Object.defineProperty(card, "scrollHeight", { value: 300, configurable: true });
    Object.defineProperty(card, "clientHeight", { value: 100, configurable: true });
    Object.defineProperty(card, "scrollTop", { value: 20, writable: true, configurable: true });
    const uninstall = installProviderRailWheelIsolation(wrapTarget, () => card);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ type: "wheel", options: { passive: false } });
    let prevented = false;
    let stopped = false;
    calls[0]!.listener({
      deltaY: 48,
      deltaMode: 0,
      preventDefault: () => { prevented = true; },
      stopPropagation: () => { stopped = true; },
    });
    expect(prevented).toBe(true);
    expect(stopped).toBe(true);
    expect(card.scrollTop).toBe(68);
    uninstall();
    expect(removed).toEqual(["wheel"]);
  });

  it("keeps the collapsed rail focus-present with opacity and marks rail overflow contained", () => {
    const css = readFileSync(join(process.cwd(), "src", "renderer", "styles.css"), "utf8");
    expect(css).toContain(".prov-rail-wrap.open .prov-rail { opacity: 0; pointer-events: none; }");
    expect(css).not.toContain(".prov-rail-wrap.open .prov-rail { visibility: hidden; }");
    expect(css).toMatch(/overflow-y:\s*auto;\s*overscroll-behavior:\s*contain;/);
  });

  it("does not call provider account IPC outside the Codex launch route", async () => {
    const calls: Calls = [];
    const doc = installDom(calls);
    const { container, root } = await mount(doc, section("en", defaultSettings(), appInfo(), null));
    await act(async () => {});
    expect(calls.filter((call) => call.channel.startsWith("providerAccounts:"))).toEqual([]);
    expect(container.toString()).not.toContain('data-testid="codex-accounts-control"');

    await fire(buttons(container, (b) => b.getAttribute("data-testid") === "provider-refresh")[0]!, "onClick");
    await act(async () => {});
    expect(calls.filter((call) => call.channel.startsWith("providerAccounts:"))).toEqual([]);
    await act(async () => root.unmount());
  });

  it("renders live Codex accounts, plan usage, banked resets and bounded account IPC actions", async () => {
    const calls: Calls = [];
    const snapshot = {
      accounts: [
        { id: "11111111-1111-4111-8111-111111111111", provider: "codex", name: "Synthetic Work", email: "work@example.test", addedAt: 1 },
        { id: "22222222-2222-4222-8222-222222222222", provider: "codex", name: "Synthetic Personal", email: "person@example.test", addedAt: 2 },
      ],
      activeAccountId: "22222222-2222-4222-8222-222222222222",
      switchMode: "manual",
      states: {
        "11111111-1111-4111-8111-111111111111": {
          auth: { kind: "signedIn", email: "work@example.test" },
          isChecking: false,
          isSigningIn: false,
          limits: {
            planName: "Pro 20x",
            windows: [{ id: "w-primary", title: "5-hour limit", percent: 85, resetsAt: Date.now() + 7200_000, kind: "quota" }],
          },
        },
        "22222222-2222-4222-8222-222222222222": {
          auth: { kind: "signedIn", email: "person@example.test" },
          isChecking: false,
          isSigningIn: false,
          limits: {
            planName: "Pro 20x",
            windows: [
              { id: "p-primary", title: "5-hour limit", percent: 58, resetsAt: Date.now() + 3600_000, kind: "quota" },
              { id: "p-secondary", title: "Weekly", percent: 20, resetsAt: Date.now() + 172_800_000, kind: "quota" },
            ],
            resetCredits: {
              availableCount: 1,
              credits: [{ id: "credit-1", title: "Reset 1", detail: "synthetic banked reset", expiresAt: Date.now() + 86400_000 }],
            },
          },
        },
      },
      importCandidates: [{
        id: "0123456789abcdef0123456789abcdef",
        source: "Codex Account Switcher",
        label: "Imported synthetic",
        identity: { email: "imported@example.test", accountID: "acct-imported" },
      }],
      updatedAt: Date.now(),
    };
    const doc = installDom(calls, snapshot);
    const signedInSetup = setup({
      runtime: {
        state: "configured-unverified",
        executable: "C:\\synthetic\\tools\\codex.exe",
        codexHomeId: "home-synthetic-01",
        protocolPin: "0.118.0",
        cliVersion: "0.118.0",
        auth: "signedIn",
        authMessage: "Logged in using ChatGPT",
      },
    });
    const { container, root } = await mount(
      doc,
      section("en", defaultSettings(), appInfo({ mode: "codex", providerId: "codex" }), signedInSetup),
    );
    await act(async () => {});
    const text = container.textContent ?? "";
    expect(text).toContain("Remaining plan limits · Pro 20x");
    expect(text).toContain("5-hour limit");
    expect(text).toContain("42% remaining");
    expect(text).toContain("Weekly");
    expect(text).toContain("Banked resets");
    expect(text).toContain("1 available");
    expect(text).toContain("Synthetic Personal");
    expect(text).toContain("Found 1 Codex accounts saved by other tools");

    await fire(buttons(container, (b) => b.textContent === "Import")[0]!, "onClick");
    expect(calls).toContainEqual({
      channel: "providerAccounts:import",
      payload: { ids: ["0123456789abcdef0123456789abcdef"] },
    });

    const disclosure = buttons(container, (b) => b.getAttribute("aria-label") === "Accounts" && b.getAttribute("aria-expanded") === "false")[0]!;
    await fire(disclosure, "onClick");
    expect(container.textContent).toContain("Synthetic Work");
    await fire(buttons(container, (b) => b.textContent === "Use this account")[0]!, "onClick");
    expect(calls).toContainEqual({
      channel: "providerAccounts:select",
      payload: { id: "11111111-1111-4111-8111-111111111111" },
    });

    await fire(buttons(container, (b) => b.textContent === "Automatic")[0]!, "onClick");
    expect(calls).toContainEqual({ channel: "providerAccounts:set-mode", payload: { mode: "automatic" } });
    await fire(buttons(container, (b) => b.textContent === "Sign in again")[0]!, "onClick");
    expect(calls.some((call) => call.channel === "providerAccounts:sign-in")).toBe(true);

    await fire(buttons(container, (b) => b.textContent === "Use reset")[0]!, "onClick");
    await fire(buttons(container, (b) => b.textContent === "Reset now")[0]!, "onClick");
    await act(async () => {});
    expect(calls).toContainEqual({ channel: "providerAccounts:consume-reset", payload: { creditId: "credit-1" } });
    expect(container.textContent).toContain("Usage was reset.");
    await act(async () => root.unmount());
  });

  it("folds accounts into one row with the active account and usage, expandable", async () => {
    const doc = installDom([]);
    const accounts = [
      { id: "a", title: "Synthetic Work", active: false },
      { id: "b", title: "Synthetic Personal", detail: "home-synthetic-02", active: true },
    ];
    const { container, root } = await mount(
      doc,
      createElement(LanguageContext.Provider, { value: "en" }, createElement(ProviderAccountsRow, { accounts, usage: "40 tokens today" })),
    );
    expect(container.toString()).toContain("Synthetic Personal · 40 tokens today");
    expect(container.toString()).not.toContain("Synthetic Work");
    const toggle = buttons(container, (b) => b.getAttribute("aria-label") === "Accounts")[0]!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    await fire(toggle, "onClick");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(container.toString()).toContain("Synthetic Work");
    expect(container.toString()).toContain("In use");
    await act(async () => root.unmount());
  });
});

describe("P2-90 Grok Build provider card", () => {
  it("is Windows-supported, honestly absent before discovery, and uses the Windows PowerShell installer command", () => {
    const grok = providerEntries(appInfo(), null).find((entry) => entry.id === "grok")!;
    expect(grok).toMatchObject({
      windowsSupported: true,
      status: "notInstalled",
      executable: null,
      loginCommand: "grok login",
      installCommand: "irm https://x.ai/cli/unified/install.ps1 | iex",
    });
    expect(grok.unsupportedReason).toBeUndefined();
  });

  it("reflects trusted-main version and whoami state without exposing any credential material", () => {
    const info = appInfo({
      grok: {
        state: "configured-unverified",
        executable: "C:\synthetic\grok.exe",
        cliVersion: "0.1.7567",
        auth: "signedIn",
        authMessage: "synthetic-user@example.test",
        authChecking: false,
        authCheckedAt: 123,
      },
    });
    const grok = providerEntries(info, null).find((entry) => entry.id === "grok")!;
    expect(grok).toMatchObject({
      status: "ready",
      version: "0.1.7567",
      executable: "C:\synthetic\grok.exe",
      auth: "signedIn",
      authMessage: "synthetic-user@example.test",
    });
    expect(grok.accounts[0]).toMatchObject({ title: "Signed in through Grok Build CLI", active: true });

    const signedOut = providerEntries(appInfo({
      grok: {
        state: "configured-unverified",
        executable: "C:\synthetic\grok.exe",
        cliVersion: "0.1.7567",
        auth: "signedOut",
        authMessage: "Not logged in",
      },
    }), null).find((entry) => entry.id === "grok")!;
    expect(signedOut).toMatchObject({ status: "attention", signedOut: true, auth: "signedOut" });
  });

  it("localizes Grok auth status details and the signed-in account title in zh-Hans", () => {
    const legacyMessage = "Grok Build 1.x sign-in cannot be verified without the unified CLI; update Grok Build and sign in again.";
    const legacyHtml = renderToStaticMarkup(section("zh-Hans", defaultSettings(), appInfo({
      grok: {
        state: "configured-unverified",
        executable: "C:\\synthetic\\grok.exe",
        cliVersion: "1.0.92",
        auth: "unknown",
        authMessage: legacyMessage,
        authChecking: false,
      },
    })));
    expect(legacyHtml).toContain("缺少统一 CLI，无法验证 Grok Build 1.x 的登录状态；请更新 Grok Build 并重新登录。");
    expect(legacyHtml).not.toContain(legacyMessage);

    const signedInHtml = renderToStaticMarkup(section("zh-Hans", defaultSettings(), appInfo({
      grok: {
        state: "configured-unverified",
        executable: "C:\\synthetic\\grok.exe",
        cliVersion: "2.0.6",
        auth: "signedIn",
        authMessage: "synthetic-user@example.test",
        authChecking: false,
      },
    })));
    expect(signedInHtml).toContain("已通过 Grok Build CLI 登录");
  });
});

describe("P2-93 Devin provider card", () => {
  it("is Windows-supported, honestly absent before discovery, and uses the native PowerShell installer command", () => {
    const devin = providerEntries(appInfo(), null).find((entry) => entry.id === "devin")!;
    expect(devin).toMatchObject({
      windowsSupported: true,
      status: "notInstalled",
      executable: null,
      loginCommand: "devin auth login",
      installCommand: "irm https://static.devin.ai/cli/setup.ps1 | iex",
    });
    expect(devin.unsupportedReason).toBeUndefined();
  });

  it("reflects trusted-main version and auth-status state without exposing credential material", () => {
    const info = appInfo({
      devin: {
        state: "configured-unverified",
        executable: "C:\synthetic\devin.exe",
        cliVersion: "0.2.1",
        auth: "signedIn",
        authMessage: "Synthetic User",
        authChecking: false,
        authCheckedAt: 123,
      },
    });
    const devin = providerEntries(info, null).find((entry) => entry.id === "devin")!;
    expect(devin).toMatchObject({
      status: "ready",
      version: "0.2.1",
      executable: "C:\synthetic\devin.exe",
      auth: "signedIn",
      authMessage: "Synthetic User",
    });
    expect(devin.accounts[0]).toMatchObject({ title: "Signed in through Devin CLI", active: true });

    const signedOut = providerEntries(appInfo({
      devin: {
        state: "configured-unverified",
        executable: "C:\synthetic\devin.exe",
        cliVersion: "0.2.1",
        auth: "signedOut",
        authMessage: "Not logged in",
      },
    }), null).find((entry) => entry.id === "devin")!;
    expect(signedOut).toMatchObject({ status: "attention", signedOut: true, auth: "signedOut" });
  });

  it("localizes the signed-in account title and bounded probe details in zh-Hans", () => {
    const html = renderToStaticMarkup(section("zh-Hans", defaultSettings(), appInfo({
      devin: {
        state: "configured-unverified",
        executable: "C:\synthetic\devin.exe",
        cliVersion: "0.2.1",
        auth: "signedIn",
        authMessage: "Synthetic User",
        authChecking: false,
      },
    })));
    expect(html).toContain("已通过 Devin CLI 登录");

    const timedOut = "Devin sign-in check timed out.";
    const timeoutHtml = renderToStaticMarkup(section("zh-Hans", defaultSettings(), appInfo({
      devin: {
        state: "unsupported",
        executable: "C:\synthetic\devin.exe",
        cliVersion: "unknown",
        auth: "unknown",
        authMessage: timedOut,
        reason: timedOut,
        authChecking: false,
      },
    })));
    expect(timeoutHtml).toContain("Devin 登录状态检查超时。");
    expect(timeoutHtml).not.toContain(timedOut);
  });
});

describe("P2-94 Copilot provider card", () => {
  it("is Windows-supported even before discovery and uses the npm installer command", () => {
    const copilot = providerEntries(appInfo(), null).find((entry) => entry.id === "copilot")!;
    expect(copilot).toMatchObject({
      windowsSupported: true,
      status: "notInstalled",
      executable: null,
      loginCommand: "copilot login",
      installCommand: "npm install -g @github/copilot",
    });
    // The adapter is wired on Windows: the card must never fall back to the
    // unsupported-provider copy, installed or not.
    expect(copilot.unsupportedReason).toBeUndefined();
  });

  it("reflects trusted-main version and auth state without exposing credential material", () => {
    const info = appInfo({
      copilot: {
        state: "configured-unverified",
        executable: "C:\synthetic\copilot.exe",
        cliVersion: "0.0.346",
        auth: "signedIn",
        authMessage: "synthetic-user",
        authChecking: false,
        authCheckedAt: 123,
      },
    });
    const copilot = providerEntries(info, null).find((entry) => entry.id === "copilot")!;
    expect(copilot).toMatchObject({
      status: "ready",
      version: "0.0.346",
      executable: "C:\synthetic\copilot.exe",
      auth: "signedIn",
      authMessage: "synthetic-user",
    });
    expect(copilot.accounts[0]).toMatchObject({ title: "Signed in through Copilot CLI", active: true });

    const signedOut = providerEntries(appInfo({
      copilot: {
        state: "configured-unverified",
        executable: "C:\synthetic\copilot.exe",
        cliVersion: "0.0.346",
        auth: "signedOut",
        authMessage: "Signed in as synthetic-user · no Copilot access",
      },
    }), null).find((entry) => entry.id === "copilot")!;
    expect(signedOut).toMatchObject({ status: "attention", signedOut: true, auth: "signedOut" });
  });

  it("localizes the signed-in account title and bounded probe details in zh-Hans", () => {
    const html = renderToStaticMarkup(section("zh-Hans", defaultSettings(), appInfo({
      copilot: {
        state: "configured-unverified",
        executable: "C:\synthetic\copilot.exe",
        cliVersion: "0.0.346",
        auth: "signedIn",
        authMessage: "synthetic-user",
        authChecking: false,
      },
    })));
    expect(html).toContain("已通过 Copilot CLI 登录");

    const timedOut = "Copilot CLI probe timed out.";
    const timeoutHtml = renderToStaticMarkup(section("zh-Hans", defaultSettings(), appInfo({
      copilot: {
        state: "unsupported",
        executable: "C:\synthetic\copilot.exe",
        cliVersion: "unknown",
        auth: "unknown",
        authMessage: timedOut,
        reason: timedOut,
        authChecking: false,
      },
    })));
    expect(timeoutHtml).toContain("Copilot CLI 探测超时。");
    expect(timeoutHtml).not.toContain(timedOut);
  });
});
