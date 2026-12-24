// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-21.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-53 component tests: floating tray sidebar, lean top bar (capsule +
// overflow menu + top-bar changes popover anchor), 8 consolidated Settings
// pages without search, unified button sizing, and en/zh-Hans copy.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { DOMImplementation } from "@xmldom/xmldom";
import { afterEach, describe, expect, it } from "vitest";
import { defaultSettings } from "../src/main/store";
import { clientStore, type TivanoApi } from "../src/renderer/client";
import { ChatView } from "../src/renderer/components/ChatView";
import { CommandPalette } from "../src/renderer/components/CommandPalette";
import { HydraInfo } from "../src/renderer/components/HydraInfo";
import { HydraMark } from "../src/renderer/components/HydraMark";
import { NewThreadPrompt } from "../src/renderer/components/NewThreadPrompt";
import { OpenInItems } from "../src/renderer/components/OpenInMenu";
import { SETTINGS_PAGES, SettingsModal } from "../src/renderer/components/SettingsModal";
import { Sidebar, SettingsTray } from "../src/renderer/components/Sidebar";
import { ThreadChangesTab } from "../src/renderer/components/ThreadChangesTab";
import { translate } from "../src/renderer/i18n";
import { LanguageContext } from "../src/renderer/locale";
import type { AppInfo, ChatThread, LanguageId, Project, Settings, Snapshot } from "../src/shared/types";

const prevWindow = (globalThis as { window?: unknown }).window;
const prevSnapshot = clientStore.snapshot;

function mockEnv(language: LanguageId = "en"): {
  settings: Settings;
  snapshot: Snapshot;
  thread: ChatThread;
  info: AppInfo;
} {
  (globalThis as { window?: unknown }).window = {
    tivano: {
      platform: "win32",
      invoke: async () => ({}),
      onEvent: () => () => {},
    },
  };
  const settings: Settings = {
    ...defaultSettings(),
    language,
  };
  const thread: ChatThread = {
    id: "thr-p2-53",
    title: "Calm window check",
    projectId: null,
    createdAt: 1000,
    updatedAt: 2000,
    messages: [],
    turn: null,
    sessionGrants: [],
  };
  const snapshot = {
    projects: [],
    threads: [thread],
    selectedThreadId: thread.id,
    activeTurns: {},
    settings,
  } as unknown as Snapshot;
  clientStore.snapshot = snapshot;
  const info: AppInfo = {
    appVersion: "0.3.0",
    baselineTag: "v3.0.0",
    baselineCommit: "15e03374f077343e500e8e5e3574c8c598162171",
    dataRoot: "C:\\synthetic\\data",
    providerId: "mock",
    providerLabel: "Mock Provider",
    mock: true,
    mode: "mock",
    realCli: { status: "not-configured" },
    home: "C:\\synthetic\\home",
    worktreesDir: "C:\\synthetic\\data\\worktrees",
    codex: {
      state: "fixture",
      protocolPin: "0.118.0",
      cliVersion: "unknown",
    },
  };
  return { settings, snapshot, thread, info };
}

function renderInLang(lang: LanguageId, node: React.ReactElement): string {
  return renderToStaticMarkup(
    createElement(LanguageContext.Provider, { value: lang }, node),
  );
}

type GlobalDomSlots = {
  window?: unknown;
  document?: unknown;
  IS_REACT_ACT_ENVIRONMENT?: boolean;
  requestAnimationFrame?: unknown;
  cancelAnimationFrame?: unknown;
};

function setRuntimeProp(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    configurable: true,
  });
}

function patchEventTarget(target: object): void {
  setRuntimeProp(target, "addEventListener", () => {});
  setRuntimeProp(target, "removeEventListener", () => {});
  setRuntimeProp(target, "dispatchEvent", () => true);
}

/**
 * Minimal DOM mount harness for interaction-path component tests. The project
 * intentionally carries no browser-DOM test dependency; the XML document
 * already present in the dev dependency tree supplies the node tree, with the
 * few HTML/event gaps React touches patched here.
 */
function installMountedDom(invoke: TivanoApi["invoke"]): {
  document: Document;
  cleanup: () => void;
} {
  const globals = globalThis as GlobalDomSlots;
  const previousWindow = globals.window;
  const previousDocument = globals.document;
  const previousActEnvironment = globals.IS_REACT_ACT_ENVIRONMENT;
  const previousRaf = globals.requestAnimationFrame;
  const previousCancelRaf = globals.cancelAnimationFrame;
  const doc = new DOMImplementation().createDocument(null, "html", null) as Document;
  const originalCreateTextNode = doc.createTextNode.bind(doc);
  setRuntimeProp(doc, "createTextNode", (data: string) => {
    const node = originalCreateTextNode(data);
    Object.defineProperty(node, "nodeValue", {
      configurable: true,
      get: () => node.data,
      set: (value: string) => {
        node.data = String(value);
      },
    });
    return node;
  });
  const originalCreateElement = doc.createElement.bind(doc);
  setRuntimeProp(doc, "createElement", (tag: string) => {
    const el = originalCreateElement(tag);
    patchEventTarget(el);
    setRuntimeProp(el, "contains", (node: Node | null) => {
      for (let cur: Node | null = node; cur; cur = cur.parentNode) {
        if (cur === el) return true;
      }
      return false;
    });
    setRuntimeProp(el, "getBoundingClientRect", () => ({
      x: 40,
      y: 20,
      left: 40,
      top: 20,
      right: 80,
      bottom: 40,
      width: 40,
      height: 20,
      toJSON: () => ({}),
    }));
    const style: Record<string, unknown> = {};
    setRuntimeProp(style, "setProperty", (name: string, value: string) => {
      style[name] = value;
    });
    setRuntimeProp(style, "removeProperty", (name: string) => {
      delete style[name];
      return "";
    });
    setRuntimeProp(el, "style", style);
    setRuntimeProp(el, "focus", () => {});
    setRuntimeProp(el, "blur", () => {});
    return el;
  });
  const head = doc.createElement("head");
  const body = doc.createElement("body");
  doc.documentElement.appendChild(head);
  doc.documentElement.appendChild(body);
  setRuntimeProp(doc, "head", head);
  setRuntimeProp(doc, "body", body);
  patchEventTarget(doc);
  function HTMLIFrameElement(): void {}
  const bridge: TivanoApi = {
    platform: "win32",
    invoke,
    onEvent: () => () => {},
  };
  const raf = (fn: FrameRequestCallback): number =>
    setTimeout(() => fn(performance.now()), 0) as unknown as number;
  const cancelRaf = (id: number): void =>
    clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
  const testWindow = {
    document: doc,
    innerWidth: 1280,
    innerHeight: 800,
    HTMLIFrameElement,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: raf,
    cancelAnimationFrame: cancelRaf,
    tivano: bridge,
  };
  setRuntimeProp(doc, "defaultView", testWindow);
  globals.document = doc;
  globals.window = testWindow;
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  globals.requestAnimationFrame = raf;
  globals.cancelAnimationFrame = cancelRaf;
  return {
    document: doc,
    cleanup: () => {
      if (previousWindow === undefined) delete globals.window;
      else globals.window = previousWindow;
      if (previousDocument === undefined) delete globals.document;
      else globals.document = previousDocument;
      if (previousActEnvironment === undefined) delete globals.IS_REACT_ACT_ENVIRONMENT;
      else globals.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
      if (previousRaf === undefined) delete globals.requestAnimationFrame;
      else globals.requestAnimationFrame = previousRaf;
      if (previousCancelRaf === undefined) delete globals.cancelAnimationFrame;
      else globals.cancelAnimationFrame = previousCancelRaf;
    },
  };
}

function patchMountContainer(container: Element): Element {
  patchEventTarget(container);
  return container;
}

function descendants(root: Node): Element[] {
  const out: Element[] = [];
  const walk = (node: Node): void => {
    if (!node.childNodes) return;
    for (let i = 0; i < node.childNodes.length; i++) {
      const child = node.childNodes[i];
      if (!child) continue;
      if (child.nodeType === 1) out.push(child as Element);
      walk(child);
    }
  };
  walk(root);
  return out;
}

function elementsByClass(root: Element, name: string): Element[] {
  return descendants(root).filter((el) =>
    (el.getAttribute("class") ?? "").split(/\s+/).includes(name),
  );
}

function elementByClass(root: Element, name: string): Element {
  const hit = elementsByClass(root, name)[0];
  if (!hit) throw new Error(`no element with class ${name}`);
  return hit;
}

function reactProps(el: Element): Record<string, unknown> {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  if (!key) throw new Error("React props missing on mounted element");
  return Reflect.get(el, key) as Record<string, unknown>;
}

async function click(el: Element): Promise<void> {
  await act(async () => {
    const onClick = reactProps(el).onClick as ((event: object) => void) | undefined;
    onClick?.({
      currentTarget: el,
      target: el,
      preventDefault: () => {},
      stopPropagation: () => {},
    });
  });
}

function buttonByText(root: Element, text: string): Element {
  const hit = Array.from(root.getElementsByTagName("button")).find((b) => b.textContent === text);
  if (!hit) throw new Error(`no button "${text}"`);
  return hit;
}

afterEach(() => {
  clientStore.snapshot = prevSnapshot;
  if (prevWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = prevWindow;
  }
});

describe("P2-53 window chrome simplification", () => {
  it("renders the sidebar with floating tray chrome class", () => {
    const { snapshot } = mockEnv("en");
    const html = renderInLang(
      "en",
      createElement(Sidebar, {
        snapshot,
        onOpenSettings: () => {},
        onOpenPalette: () => {},
        onToggleSidebar: () => {},
      }),
    );
    expect(html).toContain('class="sidebar sidebar-tray"');
    expect(html).toContain('aria-label="Thread list"');
    expect(html).toContain('data-section="projects"');
    expect(html).toContain('data-section="tasks"');
    expect(html).toContain('aria-label="Toggle sidebar"');
    expect(html).not.toContain('class="sidebar-foot"');
  });

  it("keeps only the frozen chat controls in the top bar", () => {
    const { settings, thread } = mockEnv("en");
    const html = renderInLang(
      "en",
      createElement(ChatView, {
        thread,
        threads: [thread],
        projects: [],
        providerLabel: "Mock Provider",
        mode: "mock",
        directory: "C:\\synthetic\\repo",
        dock: "terminal",
        onToggleDock: () => {},
        sidebarCollapsed: true,
        onToggleSidebar: () => {},
        settings,
      }),
    );
    expect(html).not.toContain("sidebar-reopen");
    expect(html).toContain("chat-top-controls");
    expect(html).toContain("chat-title-btn");
    expect(html).toContain("toolbox-btn");
    expect(html).not.toContain("more-controls-btn");
    expect(html).not.toContain("terminal-dock-capsule");
    expect(html).not.toContain("thread-changes-tab");
    expect(html).not.toContain("chat-status-badge");
    // Secondary actions and standalone Open in must NOT live as separate top-bar buttons.
    expect(html).not.toContain('title="Forward to new thread"');
    expect(html).not.toContain('title="Open in another app"');
    expect(html).not.toContain("composer-changes-anchor");
  });

  it("renders the frozen Settings page list in the shared tray with no page-search field outside list filters", () => {
    const { settings, snapshot, thread, info } = mockEnv("en");
    expect(SETTINGS_PAGES.map((p) => p.id)).toEqual([
      "appearance",
      "conversation",
      "providers",
      "models",
      "hydra",
      "connections",
      "storage",
      "about",
      "hushwood",
    ]);

    const navHtml = renderInLang(
      "en",
      createElement(SettingsTray, {
        page: "appearance",
        onBack: () => {},
        onSelectPage: () => {},
      }),
    );
    expect(navHtml).toContain('class="sidebar sidebar-tray settings-mode"');
    expect(navHtml).toContain("settings-back-row");
    expect(navHtml).toContain(">Home</span>");
    for (const p of SETTINGS_PAGES) {
      expect(navHtml).toContain(`data-settings-page="${p.id}"`);
      expect(navHtml).toContain(p.label.replaceAll("&", "&amp;"));
    }
    expect(navHtml).not.toContain("Token usage");
    expect(navHtml).not.toContain("Credits");
    expect(navHtml).not.toContain('type="search"');

    const html = renderInLang(
      "en",
      createElement(SettingsModal, {
        settings,
        info,
        threads: [thread],
        projects: snapshot.projects,
        tokenActivity: {},
        page: "appearance",
        onClose: () => {},
      }),
    );
    expect(html).toContain('class="settings-detail settings-modal"');
    expect(html).toContain('data-page="appearance"');
    expect(html).not.toContain("settings-nav");
    expect(html).not.toContain('type="search"');
    expect(html.toLowerCase()).not.toContain("search settings");

    const connectionsHtml = renderInLang(
      "en",
      createElement(SettingsModal, {
        settings,
        info,
        threads: [thread],
        projects: snapshot.projects,
        tokenActivity: {},
        initialPage: "connections",
        onClose: () => {},
      }),
    );
    expect(connectionsHtml).toContain("settings-btn-compact");
    expect(connectionsHtml).toContain('data-testid="local-control-section"');
    expect(connectionsHtml).toContain('data-testid="local-control-toggle"');
    expect(connectionsHtml).toContain("Local control");
    expect(connectionsHtml).toContain("CLI command");
    expect(connectionsHtml).not.toContain(">Alpha<");
    expect(connectionsHtml).not.toContain("Switch Alpha on to try its features.");

    const connectionsEnabledHtml = renderInLang(
      "en",
      createElement(SettingsModal, {
        settings: { ...settings, externalControlEnabled: true },
        info,
        threads: [thread],
        projects: snapshot.projects,
        tokenActivity: {},
        initialPage: "connections",
        onClose: () => {},
      }),
    );
    expect(connectionsEnabledHtml).toMatch(/aria-checked="true"[^>]*data-testid="local-control-toggle"/);

    const storageHtml = renderInLang(
      "en",
      createElement(SettingsModal, {
        settings,
        info,
        threads: [{ ...thread, isArchived: true }],
        projects: snapshot.projects,
        tokenActivity: {},
        initialPage: "storage",
        onClose: () => {},
      }),
    );
    expect(storageHtml).toContain("Find a chat");
    expect(storageHtml).toContain("archive-search");
    expect(storageHtml).not.toContain("settings-search");
    expect(storageHtml.toLowerCase()).not.toContain("search settings");

    const aboutHtml = renderInLang(
      "en",
      createElement(SettingsModal, {
        settings,
        info,
        threads: [thread],
        projects: snapshot.projects,
        tokenActivity: {},
        initialPage: "about",
        onClose: () => {},
      }),
    );
    expect(aboutHtml).toContain("Droppy Code by Jordy Spruit");
    expect(navHtml).toContain('aria-controls="settings-panel-about"');
    expect(aboutHtml).toContain('id="settings-panel-about"');
    expect(aboutHtml).toContain('aria-labelledby="settings-tab-about"');

    const openInHtml = renderInLang(
      "en",
      createElement(OpenInItems, {
        threadId: thread.id,
        hasDirectory: true,
        open: true,
        onClose: () => {},
        itemProps: { "data-openin-item": "true" },
      }),
    );
    expect(openInHtml).toContain('data-openin-item="true"');
    expect(openInHtml).toContain("File Explorer");
    expect(openInHtml).toContain("Copy path");

    for (const [pageId, expectedText] of [
      ["conversation", "New thread defaults"],
      ["models", "Your models"],
      ["hydra", "Sub-agent"],
    ] as const) {
      const pageHtml = renderInLang(
        "en",
        createElement(SettingsModal, {
          settings,
          info,
          threads: [thread],
          projects: snapshot.projects,
          tokenActivity: {},
          initialPage: pageId,
          onClose: () => {},
        }),
      );
      expect(pageHtml).toContain(`data-page="${pageId}"`);
      expect(pageHtml).toContain(expectedText);
      expect(pageHtml).not.toContain("settings-search");
      if (pageId === "models") {
        expect(pageHtml).toContain("ml-search");
      } else {
        expect(pageHtml).not.toContain('type="search"');
      }
    }

    const paletteHtml = renderInLang(
      "en",
      createElement(CommandPalette, {
        snapshot,
        selectedThreadId: thread.id,
        onClose: () => {},
        onToggleDock: () => {},
        onToggleChanges: () => {},
        onArchiveThread: () => {},
        onOpenSettings: () => {},
      }),
    );
    expect(paletteHtml).toContain("Toggle changes");

    const changesIdleHtml = renderInLang(
      "en",
      createElement(ThreadChangesTab, {
        threadId: thread.id,
        toggleSeq: 0,
      }),
    );
    expect(changesIdleHtml).toBe("");

    const markHtml = renderInLang(
      "en",
      createElement(HydraMark, {
        thread,
        heads: [],
        panelHidden: false,
        onTogglePanel: () => {},
        onOpenSettings: () => {},
      }),
    );
    expect(markHtml).toContain("hydra-mark");
  });

  it("mounts ThreadChangesTab and toggles the empty popover through toggleSeq", async () => {
    const { thread } = mockEnv("en");
    const dom = installMountedDom(async (channel) => {
      if (channel === "checkpoints:changes") return null;
      throw new Error(`unexpected IPC channel in ThreadChangesTab mount test: ${channel}`);
    });
    try {
      const container = patchMountContainer(dom.document.createElement("div"));
      dom.document.body.appendChild(container);
      const root = createRoot(container);
      const tree = (toggleSeq: number): React.ReactElement =>
        createElement(
          LanguageContext.Provider,
          { value: "en" },
          createElement(ThreadChangesTab, { threadId: thread.id, toggleSeq }),
        );

      await act(async () => {
        root.render(tree(0));
      });
      expect(container.toString()).not.toContain("thread-changes-pop");

      await act(async () => {
        root.render(tree(1));
      });
      const openHtml = container.toString();
      expect(openHtml).toContain('class="thread-changes-pop"');
      expect(openHtml).toContain('data-anchor="topbar"');
      expect(openHtml).toContain("No changes yet");

      await act(async () => {
        root.render(tree(2));
      });
      expect(container.toString()).not.toContain("thread-changes-pop");
      await act(async () => {
        root.unmount();
      });
    } finally {
      dom.cleanup();
    }
  });

  it("renders the P0-08 new-chat question with a localized untitled title", () => {
    const { settings } = mockEnv("zh-Hans");
    const project: Project = { id: "p1", name: "星河笔记", createdAt: 1, expanded: true };
    const thread: ChatThread = {
      id: "new-p008",
      title: "New thread",
      projectId: project.id,
      createdAt: 1,
      updatedAt: 1,
      messages: [],
      turn: null,
      sessionGrants: [],
    };

    const chatHtml = renderInLang(
      "zh-Hans",
      createElement(ChatView, {
        thread,
        threads: [thread],
        project,
        projects: [project],
        providerLabel: "Mock Provider",
        mode: "mock",
        settings,
      }),
    );
    expect(chatHtml).toContain('class="chat-title-btn empty"');
    expect(chatHtml).toContain(">新对话</button>");
    expect(chatHtml).toContain("我们要在");
    expect(chatHtml).toContain("星河笔记");
    expect(chatHtml).toContain("里构建什么？");
    expect(chatHtml).not.toContain(">New thread</button>");

    const standaloneHtml = renderInLang(
      "zh-Hans",
      createElement(NewThreadPrompt, {
        thread: { ...thread, projectId: null },
        project: null,
        projects: [project],
      }),
    );
    expect(standaloneHtml).toContain("我们要构建什么？");
    expect(standaloneHtml).toContain("不在项目里工作");
  });

  it("withholds the new-chat question on continuations and running empty threads", () => {
    const { settings } = mockEnv("en");
    const base: ChatThread = {
      id: "state-p008",
      title: "New thread",
      projectId: null,
      createdAt: 1,
      updatedAt: 1,
      messages: [],
      turn: null,
      sessionGrants: [],
    };
    const renderThread = (thread: ChatThread): string =>
      renderInLang(
        "en",
        createElement(ChatView, {
          thread,
          threads: [thread],
          providerLabel: "Mock Provider",
          mode: "mock",
          settings,
        }),
      );
    expect(renderThread(base)).toContain("What should we build?");
    expect(
      renderThread({
        ...base,
        continuation: {
          sourceThreadId: "source",
          sourceTitle: "Source",
          createdAt: 1,
          context: "User: earlier",
          isTruncated: false,
          sent: false,
        },
      }),
    ).not.toContain("What should we build?");
    expect(
      renderThread({ ...base, turn: { status: "running" } as ChatThread["turn"] }),
    ).not.toContain("What should we build?");
    expect(renderThread({ ...base, hasStartedTurn: true })).not.toContain("What should we build?");
  });

  it("localizes the untitled sentinel on branch provenance and hidden helper rows", () => {
    const { settings } = mockEnv("zh-Hans");
    const branchThread: ChatThread = {
      id: "branch-p008",
      title: "Branch copy",
      projectId: null,
      createdAt: 1,
      updatedAt: 1,
      messages: [],
      turn: null,
      sessionGrants: [],
      branchOrigin: { sourceThreadId: "missing-source", sourceTitle: "New thread" },
    };
    const helperThread: ChatThread = {
      id: "helper-p008",
      title: "New thread",
      projectId: null,
      createdAt: 2,
      updatedAt: 2,
      messages: [],
      turn: { status: "running" } as ChatThread["turn"],
      sessionGrants: [],
      parentThreadId: branchThread.id,
    };

    const html = renderInLang(
      "zh-Hans",
      createElement(ChatView, {
        thread: branchThread,
        threads: [branchThread, helperThread],
        providerLabel: "Mock Provider",
        mode: "mock",
        settings: { ...settings, hydraAutoOpensPanels: false },
      }),
    );

    expect(html).toContain("分叉自 新对话");
    expect(html).toContain("新对话 正在工作");
    expect(html).not.toContain("分叉自 New thread");
    expect(html).not.toContain("New thread 正在工作");
  });

  it("mirrors the affiliation gate for helpers, sub-agent heads, and threads with children", () => {
    const { thread: baseThread } = mockEnv("en");
    const project: Project = { id: "p1", name: "One", createdAt: 1, expanded: true };
    const renderPrompt = (thread: ChatThread, threads: ChatThread[]): string =>
      renderInLang(
        "en",
        createElement(NewThreadPrompt, { thread, project, projects: [project], threads }),
      );
    const fresh: ChatThread = { ...baseThread, id: "fresh-p008", projectId: project.id, title: "New thread" };
    expect(renderPrompt(fresh, [fresh])).not.toMatch(/class="ntp-link"[^>]*disabled/);

    const helper: ChatThread = { ...fresh, id: "helper-p008-gate", parentThreadId: "parent-p008" };
    expect(renderPrompt(helper, [helper])).toMatch(/class="ntp-link"[^>]*disabled/);

    const head: ChatThread = {
      ...fresh,
      id: "head-p008-gate",
      hydraHead: {
        leadId: "lead-p008",
        headIndex: 0,
        name: "Hank",
        task: "work",
        batchId: "batch-p008",
        status: "running",
        spawnedAt: 1,
      },
    };
    expect(renderPrompt(head, [head])).toMatch(/class="ntp-link"[^>]*disabled/);

    const parent: ChatThread = { ...fresh, id: "parent-p008-gate" };
    const child: ChatThread = { ...fresh, id: "child-p008-gate", parentThreadId: parent.id };
    expect(renderPrompt(parent, [parent, child])).toMatch(/class="ntp-link"[^>]*disabled/);

    const lead: ChatThread = { ...fresh, id: "lead-p008-gate" };
    const hydraChild: ChatThread = {
      ...fresh,
      id: "hydra-child-p008-gate",
      hydraHead: {
        leadId: lead.id,
        headIndex: 0,
        name: "Hank",
        task: "work",
        batchId: "batch-p008",
        status: "running",
        spawnedAt: 1,
      },
    };
    expect(renderPrompt(lead, [lead, hydraChild])).toMatch(/class="ntp-link"[^>]*disabled/);
  });

  it("moves an untouched draft through threads:move-affiliation from the location menu", async () => {
    const { thread: baseThread } = mockEnv("en");
    const calls: { channel: string; payload: unknown }[] = [];
    const dom = installMountedDom(async (channel, payload) => {
      calls.push({ channel, payload });
      if (channel === "threads:move-affiliation") return { moved: true };
      if (channel === "projects:open-directory") {
        return {
          opened: [
            { id: "first-opened", name: "First", createdAt: 10, expanded: true },
            { id: "new-project", name: "Fresh", createdAt: 11, expanded: true },
          ],
          cancelled: false,
        };
      }
      throw new Error(`unexpected IPC channel in NewThreadPrompt test: ${channel}`);
    });
    try {
      const one: Project = { id: "p1", name: "One", createdAt: 1, expanded: true };
      const two: Project = { id: "p2", name: "Two", createdAt: 2, expanded: true, icon: "🧪" };
      const shelved: Project = {
        id: "p3",
        name: "Shelved",
        createdAt: 3,
        expanded: true,
        isShelved: true,
      };
      const thread: ChatThread = { ...baseThread, id: "new-p008", projectId: one.id, title: "New thread" };
      const container = patchMountContainer(dom.document.createElement("div"));
      dom.document.body.appendChild(container);
      const root = createRoot(container);
      const tree = (current: ChatThread, project: Project): React.ReactElement =>
        createElement(
          LanguageContext.Provider,
          { value: "en" },
          createElement(NewThreadPrompt, {
            thread: current,
            project,
            projects: [shelved, one, two],
          }),
        );
      await act(async () => {
        root.render(tree(thread, one));
      });

      await click(buttonByText(container, "One"));
      expect(dom.document.body.toString()).toContain("ntp-menu");
      const projectButtons = descendants(dom.document.body).filter((el) =>
        (el.getAttribute("data-testid") ?? "").startsWith("location-project-"),
      );
      expect(projectButtons.map((el) => el.getAttribute("data-testid"))).toEqual([
        "location-project-p1",
        "location-project-p2",
        "location-project-p3",
      ]);
      const target = projectButtons.find((el) => el.getAttribute("data-testid") === "location-project-p2");
      expect(target).toBeTruthy();
      await click(target!);
      expect(calls).toEqual([
        { channel: "threads:move-affiliation", payload: { id: thread.id, projectId: two.id } },
      ]);

      await click(buttonByText(container, "One"));
      const addProject = descendants(dom.document.body).find(
        (el) => el.getAttribute("data-testid") === "location-add-project",
      );
      expect(addProject).toBeTruthy();
      await click(addProject!);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(elementsByClass(dom.document.body, "ntp-input")).toHaveLength(0);
      expect(calls).toEqual([
        { channel: "threads:move-affiliation", payload: { id: thread.id, projectId: two.id } },
        { channel: "projects:open-directory", payload: {} },
        { channel: "threads:move-affiliation", payload: { id: thread.id, projectId: "new-project" } },
      ]);

      const moved = { ...thread, projectId: two.id };
      await act(async () => {
        root.render(tree(moved, two));
      });
      expect(container.textContent).toContain("What should we build in Two?");
      await act(async () => {
        root.unmount();
      });
    } finally {
      dom.cleanup();
    }
  });

  it("does not move the draft when the add-project folder chooser is cancelled", async () => {
    const { thread: baseThread } = mockEnv("en");
    const calls: { channel: string; payload: unknown }[] = [];
    const dom = installMountedDom(async (channel, payload) => {
      calls.push({ channel, payload });
      if (channel === "projects:open-directory") return { opened: [], cancelled: true };
      if (channel === "threads:move-affiliation") return { moved: true };
      throw new Error(`unexpected IPC channel in NewThreadPrompt cancel test: ${channel}`);
    });
    try {
      const thread: ChatThread = { ...baseThread, id: "cancel-p008", projectId: null, title: "New thread" };
      const container = patchMountContainer(dom.document.createElement("div"));
      dom.document.body.appendChild(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(
          createElement(
            LanguageContext.Provider,
            { value: "en" },
            createElement(NewThreadPrompt, { thread, project: null, projects: [] }),
          ),
        );
      });
      await click(buttonByText(container, "Work without a project"));
      const addProject = descendants(dom.document.body).find(
        (el) => el.getAttribute("data-testid") === "location-add-project",
      );
      expect(addProject).toBeTruthy();
      await click(addProject!);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(calls).toEqual([{ channel: "projects:open-directory", payload: {} }]);
      expect(dom.document.body.toString()).not.toContain("ntp-menu");
      await act(async () => {
        root.unmount();
      });
    } finally {
      dom.cleanup();
    }
  });

  it("closes the location menu before reporting the detailed refusal when a move fails", async () => {
    const { thread: baseThread } = mockEnv("en");
    const calls: { channel: string; payload: unknown }[] = [];
    const dom = installMountedDom(async (channel, payload) => {
      calls.push({ channel, payload });
      if (channel === "threads:move-affiliation") return { moved: false };
      throw new Error(`unexpected IPC channel in NewThreadPrompt refusal test: ${channel}`);
    });
    try {
      clientStore.clearError();
      const project: Project = { id: "p1", name: "One", createdAt: 1, expanded: true };
      const thread: ChatThread = { ...baseThread, id: "refused-p008", projectId: project.id, title: "New thread" };
      const container = patchMountContainer(dom.document.createElement("div"));
      dom.document.body.appendChild(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(
          createElement(
            LanguageContext.Provider,
            { value: "en" },
            createElement(NewThreadPrompt, { thread, project, projects: [project] }),
          ),
        );
      });
      await click(buttonByText(container, "One"));
      expect(dom.document.body.toString()).toContain("ntp-menu");
      const standalone = descendants(dom.document.body).find(
        (el) => el.getAttribute("data-testid") === "location-standalone",
      );
      expect(standalone).toBeTruthy();
      await click(standalone!);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(calls).toEqual([
        { channel: "threads:move-affiliation", payload: { id: thread.id, projectId: null } },
      ]);
      expect(clientStore.lastError).toContain("Could not change thread location");
      expect(clientStore.lastError).toContain("Thread location can only be changed before the first message.");
      expect(dom.document.body.toString()).not.toContain("ntp-menu");
      await act(async () => {
        root.unmount();
      });
    } finally {
      clientStore.clearError();
      dom.cleanup();
    }
  });

  it("never auto-opens the guide in a chat that started empty, while manual click still opens it", async () => {
    const { settings, thread } = mockEnv("en");
    const dom = installMountedDom(async (channel) => {
      if (channel === "settings:set") return {};
      throw new Error(`unexpected IPC channel in Hydra auto-intro test: ${channel}`);
    });
    try {
      const introSettings = { ...settings, hasSeenHydraIntro: false, hydraEnabled: true };
      const container = patchMountContainer(dom.document.createElement("div"));
      dom.document.body.appendChild(container);
      const root = createRoot(container);
      const activeThread: ChatThread = {
        ...thread,
        messages: [
          { id: "m1", role: "user", content: "hello", status: "done", ts: 1 },
        ],
      };
      const tree = (current: ChatThread): React.ReactElement =>
        createElement(
          LanguageContext.Provider,
          { value: "en" },
          createElement(HydraMark, {
            thread: current,
            heads: [],
            settings: introSettings,
            panelHidden: false,
            onTogglePanel: () => {},
            onOpenSettings: () => {},
          }),
        );
      await act(async () => {
        root.render(tree(thread));
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(container.toString()).not.toContain("hydra-intro-pop");

      await act(async () => {
        root.render(tree(activeThread));
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(container.toString()).not.toContain("hydra-intro-pop");

      await click(elementByClass(container, "hydra-mark"));
      expect(container.toString()).toContain("hydra-intro-pop");
      await act(async () => {
        root.unmount();
      });
    } finally {
      dom.cleanup();
    }
  });

  it("keeps the ported sub-agent guide available in Settings help copy", () => {
    const html = renderInLang("zh-Hans", createElement(HydraInfo, { topic: "hydra" }));
    expect(html).toContain("子代理");
    expect(html).toContain("你提需求，主对话统筹");
    expect(html).toContain("子代理并行工作");
    expect(html).toContain("每个子代理各领一份简报");
    expect(html).toContain("打开对话中的模型选择器");
    expect(html).toContain("hi-divider");
    expect(html).not.toContain("模型搭配");
  });

  it("clicks Set up in Settings through the mounted Hydra intro", async () => {
    const { thread } = mockEnv("en");
    const calls: { channel: string; payload: unknown }[] = [];
    const openedPages: string[] = [];
    const dom = installMountedDom(async (channel, payload) => {
      calls.push({ channel, payload });
      if (channel === "settings:set") return {};
      throw new Error(`unexpected IPC channel in HydraMark intro test: ${channel}`);
    });
    try {
      const container = patchMountContainer(dom.document.createElement("div"));
      dom.document.body.appendChild(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(
          createElement(
            LanguageContext.Provider,
            { value: "en" },
            createElement(HydraMark, {
              thread,
              heads: [],
              panelHidden: false,
              onTogglePanel: () => {},
              onOpenSettings: (page) => {
                openedPages.push(page ?? "");
              },
            }),
          ),
        );
      });

      await click(elementByClass(container, "hydra-mark"));
      const introHtml = container.toString();
      expect(introHtml).toContain("hydra-intro-pop");
      expect(introHtml).toContain("Meet sub-agents");
      expect(introHtml).toContain("You ask, the chat leads");
      expect(introHtml).toContain("Hank, Walter, Ada and the rest work at the same time.");
      expect(introHtml).toContain("Combos");
      expect(introHtml).toContain("Open the model picker in a chat to switch sub-agents off or on per chat.");
      await click(buttonByText(container, "Set up in Settings"));

      expect(openedPages).toEqual(["hydra"]);
      expect(
        calls.some(
          (c) =>
            c.channel === "settings:set" &&
            typeof c.payload === "object" &&
            c.payload !== null &&
            (c.payload as { hasSeenHydraIntro?: unknown }).hasSeenHydraIntro === true,
        ),
      ).toBe(true);
      expect(container.toString()).not.toContain("hydra-intro-pop");
      await act(async () => {
        root.unmount();
      });
    } finally {
      dom.cleanup();
    }
  });

  it("resolves a synthetic populated changes summary and renders its diff interactively", async () => {
    const { thread } = mockEnv("en");
    const summary = {
      files: [
        { path: "src/example.ts", additions: 3, deletions: 1, binary: false },
        { path: "docs/note.md", additions: 2, deletions: 0, binary: false },
      ],
      additions: 5,
      deletions: 1,
    };
    const diffCalls: unknown[] = [];
    const dom = installMountedDom(async (channel, payload) => {
      if (channel === "checkpoints:changes") return summary;
      if (channel === "checkpoints:changes-diff") {
        diffCalls.push(payload);
        const path = typeof payload === "object" && payload !== null
          ? String((payload as { path?: unknown }).path ?? "")
          : "";
        return {
          kind: "text",
          path,
          patch: "@@ -1,2 +1,3 @@\n synthetic context\n-old synthetic line\n+new synthetic line\n+extra synthetic line",
        };
      }
      throw new Error(`unexpected IPC channel in populated ThreadChangesTab test: ${channel}`);
    });
    try {
      const container = patchMountContainer(dom.document.createElement("div"));
      dom.document.body.appendChild(container);
      const root = createRoot(container);
      await act(async () => {
        root.render(
          createElement(
            LanguageContext.Provider,
            { value: "en" },
            createElement(ThreadChangesTab, { threadId: thread.id, toggleSeq: 0 }),
          ),
        );
      });
      await act(async () => {
        await Promise.resolve();
      });

      const collapsedHtml = container.toString();
      expect(collapsedHtml).toContain("+5");
      expect(collapsedHtml).toContain("−1");
      expect(collapsedHtml).not.toContain("thread-changes-pop");

      await click(elementByClass(container, "thread-changes-tab"));
      const openHtml = container.toString();
      expect(openHtml).toContain('class="thread-changes-pop"');
      expect(openHtml).toContain('data-anchor="topbar"');
      expect(openHtml).toContain("src/example.ts");
      expect(openHtml).toContain("docs/note.md");
      expect(openHtml).toContain("+3");
      expect(openHtml).toContain("+2");
      expect(openHtml).toContain("−0");
      expect(elementsByClass(container, "tc-file-row")).toHaveLength(2);

      await click(elementsByClass(container, "tc-file-row")[0]!);
      await act(async () => {
        await Promise.resolve();
      });
      expect(diffCalls).toEqual([{ threadId: thread.id, path: "src/example.ts" }]);
      const diffHtml = container.toString();
      expect(diffHtml).toContain('class="git-patch ckpt-diff"');
      expect(diffHtml).toContain("@@ -1,2 +1,3 @@");
      expect(diffHtml).toContain("old synthetic line");
      expect(diffHtml).toContain("new synthetic line");
      expect(diffHtml).toContain("extra synthetic line");
      expect(diffHtml).toContain('class="tc-diff-marker">−</span>');
      expect(diffHtml.match(/class="tc-diff-marker">\+</g)?.length).toBeGreaterThanOrEqual(2);
      expect(elementsByClass(container, "pl").length).toBeGreaterThanOrEqual(2);
      expect(elementsByClass(container, "mi")).toHaveLength(1);
      expect(elementsByClass(container, "hn")).toHaveLength(1);

      await act(async () => {
        root.unmount();
      });
    } finally {
      dom.cleanup();
    }
  });

  it("localizes Settings pages and top-bar strings in zh-Hans", () => {
    expect(translate("zh-Hans", "More controls")).toBe("更多控件");
    expect(translate("zh-Hans", "Home")).toBe("主界面");
    expect(translate("zh-Hans", "Conversation")).toBe("对话");
    expect(translate("zh-Hans", "Provider management")).toBe("服务商配置");
    expect(translate("zh-Hans", "Model selection")).toBe("模型选择");
    expect(translate("zh-Hans", "Sub-agents & Combos")).toBe("子代理与组合");
    expect(translate("zh-Hans", "Connections")).toBe("连接");
    expect(translate("zh-Hans", "Storage")).toBe("存储空间");
    expect(translate("zh-Hans", "Version")).toBe("版本");
    expect(translate("zh-Hans", "No changes yet")).toBe("暂无改动");

    const { settings, snapshot, thread, info } = mockEnv("zh-Hans");
    const zhNav = renderInLang(
      "zh-Hans",
      createElement(SettingsTray, {
        page: "appearance",
        onBack: () => {},
        onSelectPage: () => {},
      }),
    );
    expect(zhNav).toContain("主界面");
    expect(zhNav).toContain("外观");
    expect(zhNav).toContain("对话");
    expect(zhNav).toContain("服务商配置");
    expect(zhNav).toContain("模型选择");
    expect(zhNav).toContain("子代理与组合");
    expect(zhNav).toContain("连接");
    expect(zhNav).toContain("版本");

    const zhModal = renderInLang(
      "zh-Hans",
      createElement(SettingsModal, {
        settings,
        info,
        threads: [thread],
        projects: snapshot.projects,
        tokenActivity: {},
        page: "appearance",
        onClose: () => {},
      }),
    );
    expect(zhModal).toContain('aria-label="设置"');

    const zhConnections = renderInLang(
      "zh-Hans",
      createElement(SettingsModal, {
        settings,
        info,
        threads: [thread],
        projects: snapshot.projects,
        tokenActivity: {},
        page: "connections",
        onClose: () => {},
      }),
    );
    expect(zhConnections).toContain("本地控制");
    expect(zhConnections).toContain("命令行命令");
    expect(zhConnections).not.toContain(">Alpha<");
  });

  it("defines CSS rules for the tray sidebar, top-bar popover, and Settings button sizing", () => {
    const css = readFileSync(
      join(__dirname, "..", "src", "renderer", "styles.css"),
      "utf8",
    );
    const ruleBlock = (selector: string): string => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = css.match(new RegExp(`(?:^|\\n)([^}]*${escaped}[^}]*)\\{([^}]*)\\}`, "m"));
      expect(match, `missing CSS rule for ${selector}`).toBeTruthy();
      return match?.[0] ?? "";
    };

    expect(css).toContain(".sidebar.sidebar-tray");
    expect(css).toContain("border-radius: 16px");
    expect(css).toContain('.thread-changes-pop[data-anchor="topbar"]');
    expect(css).toContain(".chrome-capsule");
    expect(css).toContain(".settings-page-list");
    expect(css).toContain(".settings-back-row");
    expect(css).toContain("max-width: 680px");
    expect(css).toContain("mask-image: linear-gradient");
    expect(css).toContain(".settings-page-column .chrome-section");
    expect(css).toContain("margin-bottom: 44px");
    expect(css).toContain(".settings-page-column .chrome-section-head");
    expect(css).toContain("margin-bottom: 14px");

    const regularRule = ruleBlock(".settings-modal .ml-newgroup");
    expect(regularRule).toContain(".settings-modal .choice,");
    expect(regularRule).toContain(".settings-modal .ml-newgroup {");
    expect(regularRule).toContain("min-height: 28px");
    expect(regularRule).toContain("height: 28px");

    const regularHeightRule = ruleBlock(".settings-modal .theme-btn");
    expect(regularHeightRule).toContain(".settings-modal .appearance-btn");
    expect(regularHeightRule).toContain(".settings-modal .shortcut-chord");
    expect(regularHeightRule).toContain(".settings-modal .shortcut-recording");
    expect(regularHeightRule).toContain(".settings-modal .ml-newgroup-rail");
    expect(regularHeightRule).toContain("min-height: 28px");
    expect(regularHeightRule).toContain("height: 28px");
    expect(regularHeightRule).toContain("padding-top: 0");
    expect(regularHeightRule).toContain("padding-bottom: 0");

    const modelIconRule = ruleBlock(".ml-tune, .ml-remove, .ml-add");
    expect(modelIconRule).toContain(".ml-icobtn");
    expect(modelIconRule).toContain("width: 24px");
    expect(modelIconRule).toContain("min-width: 24px");
    expect(modelIconRule).toContain("height: 24px");
    expect(modelIconRule).toContain("min-height: 24px");
    expect(modelIconRule).toContain("padding: 0");

    const hydraRemoveRule = ruleBlock(".hydra-remove");
    expect(hydraRemoveRule).toContain("width: 24px");
    expect(hydraRemoveRule).toContain("min-height: 24px");
    expect(hydraRemoveRule).toContain("height: 24px");

    const compactRule = ruleBlock(".settings-modal .settings-btn-compact");
    expect(compactRule).toContain(".settings-modal .shortcut-mini.settings-btn-compact");
    expect(compactRule).toContain("min-height: 24px");
    expect(compactRule).toContain("height: 24px");

    const destructiveRule = ruleBlock(".settings-modal .mcp-remove:hover:not(:disabled)");
    expect(destructiveRule).toContain(".settings-modal .ml-remove:hover:not(:disabled)");
    expect(destructiveRule).toContain("color: var(--danger)");
  });
});
