// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-50 archive-search handoff wiring: a palette fold-row handoff opens the
// full archived-chat list inside the already-mounted Storage settings page and
// seeds its search exactly once, matching frozen SettingsNavigation.

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { DOMImplementation } from "@xmldom/xmldom";
import { afterEach, describe, expect, it } from "vitest";
import { defaultSettings } from "../src/main/store";
import {
  clearPendingArchiveSearch,
  handoffArchivedChatsSearch,
  peekPendingArchiveSearchQuery,
  peekPendingOpenAllArchived,
} from "../src/renderer/archivedSearchNavigation";
import { StorageSettingsPage } from "../src/renderer/components/StorageSettingsPage";
import { LanguageContext } from "../src/renderer/locale";
import type { TivanoApi } from "../src/renderer/client";
import type { ChatThread } from "../src/shared/types";

type Slots = { window?: unknown; document?: unknown; IS_REACT_ACT_ENVIRONMENT?: boolean };
const prevWindow = (globalThis as Slots).window;
const prevDocument = (globalThis as Slots).document;
const prevAct = (globalThis as Slots).IS_REACT_ACT_ENVIRONMENT;

afterEach(() => {
  clearPendingArchiveSearch();
  const g = globalThis as Slots;
  if (prevWindow === undefined) delete g.window;
  else g.window = prevWindow;
  if (prevDocument === undefined) delete g.document;
  else g.document = prevDocument;
  if (prevAct === undefined) delete g.IS_REACT_ACT_ENVIRONMENT;
  else g.IS_REACT_ACT_ENVIRONMENT = prevAct;
});

const setProp = (target: object, key: string, value: unknown) =>
  Object.defineProperty(target, key, { value, writable: true, configurable: true });

function stubEvents(target: object): void {
  setProp(target, "addEventListener", () => {});
  setProp(target, "removeEventListener", () => {});
  setProp(target, "dispatchEvent", () => true);
}

function installDom(invoke: TivanoApi["invoke"]): Document {
  const doc = new DOMImplementation().createDocument(null, "html", null) as Document;
  const createElementNode = doc.createElement.bind(doc);
  setProp(doc, "createElement", (tag: string) => {
    const el = createElementNode(tag);
    stubEvents(el);
    setProp(el, "style", { setProperty: () => {}, removeProperty: () => {} });
    setProp(el, "dataset", {});
    return el;
  });
  const createText = doc.createTextNode.bind(doc);
  setProp(doc, "createTextNode", (data: string) => {
    const node = createText(data);
    Object.defineProperty(node, "nodeValue", {
      configurable: true,
      get: () => node.data,
      set: (v: string) => {
        node.data = String(v);
      },
    });
    return node;
  });
  const head = doc.createElement("head");
  const body = doc.createElement("body");
  doc.documentElement.appendChild(head);
  doc.documentElement.appendChild(body);
  setProp(doc, "head", head);
  setProp(doc, "body", body);
  stubEvents(doc);
  function HTMLIFrameElement(): void {}
  const win = {
    document: doc,
    HTMLIFrameElement,
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    setTimeout,
    clearTimeout,
    tivano: { platform: "win32", invoke, onEvent: () => () => {} } satisfies TivanoApi,
  };
  setProp(doc, "defaultView", win);
  const g = globalThis as Slots;
  g.document = doc;
  g.window = win;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  return doc;
}

function archivedThread(): ChatThread {
  return {
    id: "thread-archived-synthetic",
    projectId: null,
    title: "Archived nebula chat",
    createdAt: 1,
    updatedAt: 2,
    isArchived: true,
    messages: [],
    turn: null,
    sessionGrants: [],
  };
}

function inputValue(container: Element): string | undefined {
  const input = Array.from(container.getElementsByTagName("input"))
    .find((el) => el.getAttribute("aria-label") === "Search archived chats") as (Element & { value?: string }) | undefined;
  return input?.value ?? input?.getAttribute("value") ?? undefined;
}

describe("archive search handoff wiring", () => {
  it("opens the full archive and seeds its query when the handoff arrives while Storage is mounted", async () => {
    const invoke: TivanoApi["invoke"] = async (channel) => {
      if (channel === "storage:measure") {
        return {
          measuredAt: 1,
          chats: 0,
          chatSizes: {},
          attachments: 0,
          patches: 0,
          worktrees: [],
          worktreesTotal: 0,
          diagnostics: { totalBytes: 0, cleanableBytes: 0 },
          updates: { totalBytes: 0, cleanableBytes: 0 },
          unreadableChats: [],
        };
      }
      if (channel === "threads:search") return { orderedIDs: [], totalCount: 0, snippets: {} };
      if (channel === "threads:search-snippet") return { snippet: null };
      return {};
    };
    const doc = installDom(invoke);
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const root = createRoot(container);
    const page = createElement(
      LanguageContext.Provider,
      { value: "en" },
      createElement(StorageSettingsPage, {
        threads: [archivedThread()],
        projects: [],
        settings: defaultSettings(),
        worktreesDir: "C:\synthetic\worktrees",
      }),
    );

    await act(async () => {
      root.render(page);
    });
    expect(container.toString()).toContain("Find a chat");
    expect(container.toString()).not.toContain('data-testid="archive-section"');

    await act(async () => {
      handoffArchivedChatsSearch("nebula");
    });

    expect(container.toString()).toContain('data-testid="archive-section"');
    expect(inputValue(container)).toBe("nebula");
    expect(peekPendingArchiveSearchQuery()).toBeNull();
    expect(peekPendingOpenAllArchived()).toBe(false);
    await act(async () => {
      root.unmount();
    });
  });
});
