// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-03.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-42 mounted Toolbox Git coverage: refresh/unavailable handling, explicit
// push/PR failure surfaces, and the inline (not modal) commit round trip.

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { DOMImplementation } from "@xmldom/xmldom";
import { afterEach, describe, expect, it } from "vitest";
import type { TivanoApi } from "../src/renderer/client";
import { CommitDialog } from "../src/renderer/components/CommitDialog";
import { GitActionsMenu } from "../src/renderer/components/GitActionsMenu";
import { ThreadChangesEmbedded } from "../src/renderer/components/ThreadChangesTab";
import { ToolboxGit } from "../src/renderer/components/ToolboxGit";
import { LanguageContext } from "../src/renderer/locale";
import type { GitSnapshot } from "../src/shared/types";

function snap(branch: Partial<NonNullable<GitSnapshot["branch"]>> = {}): GitSnapshot {
  return {
    snapshotId: "snap-1",
    projectId: "prj-1",
    capturedAt: 1,
    kind: "ready",
    branch: { name: "feature/toolbox", detached: false, unborn: false, upstream: "origin/feature/toolbox", ahead: 0, behind: 0, ...branch },
    entries: [{ id: "e", path: "src/a.ts", kind: "modified", staged: ".", unstaged: "M", unmerged: false, untracked: false, canDiffStaged: false, canDiffWorktree: true }],
    remoteUrl: "https://github.com/example-org/sample-repo.git",
    limitations: [],
  };
}

type Slots = { window?: unknown; document?: unknown; IS_REACT_ACT_ENVIRONMENT?: boolean };
const prevWindow = (globalThis as Slots).window;
const prevDocument = (globalThis as Slots).document;
const prevAct = (globalThis as Slots).IS_REACT_ACT_ENVIRONMENT;
afterEach(() => {
  const g = globalThis as Slots;
  if (prevWindow === undefined) delete g.window; else g.window = prevWindow;
  if (prevDocument === undefined) delete g.document; else g.document = prevDocument;
  if (prevAct === undefined) delete g.IS_REACT_ACT_ENVIRONMENT; else g.IS_REACT_ACT_ENVIRONMENT = prevAct;
});
const setProp = (target: object, key: string, value: unknown) =>
  Object.defineProperty(target, key, { value, writable: true, configurable: true });
function stubEvents(target: object): void {
  setProp(target, "addEventListener", () => {});
  setProp(target, "removeEventListener", () => {});
  setProp(target, "dispatchEvent", () => true);
}
function mountDom(invoke: TivanoApi["invoke"]): Document {
  const doc = new DOMImplementation().createDocument(null, "html", null) as Document;
  const createElementNode = doc.createElement.bind(doc);
  setProp(doc, "createElement", (tag: string) => {
    const el = createElementNode(tag);
    stubEvents(el);
    return el;
  });
  const createText = doc.createTextNode.bind(doc);
  setProp(doc, "createTextNode", (data: string) => {
    const node = createText(data);
    Object.defineProperty(node, "nodeValue", {
      configurable: true,
      get: () => node.data,
      set: (v: string) => { node.data = String(v); },
    });
    return node;
  });
  const head = doc.createElement("head");
  const body = doc.createElement("body");
  doc.documentElement.appendChild(head);
  doc.documentElement.appendChild(body);
  setProp(doc, "head", head); setProp(doc, "body", body); stubEvents(doc);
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
  g.document = doc; g.window = win; g.IS_REACT_ACT_ENVIRONMENT = true;
  return doc;
}
function reactProps(el: Element): unknown {
  const key = Object.keys(el).find((k) => k.startsWith("__reactProps$"));
  return key ? Reflect.get(el, key) : undefined;
}
function click(el: Element): void {
  const props = reactProps(el);
  if (props && typeof props === "object" && "onClick" in props)
    (props as { onClick?: () => void }).onClick?.();
}
function changeChecked(el: Element, checked: boolean): void {
  const props = reactProps(el);
  if (props && typeof props === "object" && "onChange" in props)
    (props as { onChange?: (e: { target: { checked: boolean } }) => void }).onChange?.({ target: { checked } });
}
function buttonByText(root: Element, text: string): Element {
  const hit = Array.from(root.getElementsByTagName("button")).find((b) => b.textContent === text);
  if (!hit) throw new Error(`no button "${text}" in ${root.toString()}`);
  return hit;
}
async function mountElement(invoke: TivanoApi["invoke"], node: ReturnType<typeof createElement>) {
  const doc = mountDom(invoke);
  const container = doc.createElement("div");
  stubEvents(container);
  doc.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(LanguageContext.Provider, { value: "en" }, node));
  });
  return { doc, container, root };
}
async function mount(invoke: TivanoApi["invoke"], props: Partial<Parameters<typeof ToolboxGit>[0]> = {}) {
  return mountElement(invoke, createElement(ToolboxGit, { projectId: "prj-1", ...props }));
}

describe("P1-42 mounted Toolbox Git actions", () => {
  it("turns a rejected refresh into the unavailable state instead of loading forever", async () => {
    const calls: string[] = [];
    const m = await mount(async (channel) => {
      calls.push(channel);
      if (channel === "git:refresh") throw new Error("synthetic: refresh denied");
      throw new Error("unexpected IPC channel: " + channel);
    });
    expect(calls).toEqual(["git:refresh"]);
    expect(m.container.toString()).toContain("Git is not available for this project");
    expect(m.container.toString()).not.toContain("Loading");
    await act(async () => { m.root.unmount(); });
  });

  it("does not query the main checkout at all for a worktree chat", async () => {
    const calls: string[] = [];
    const m = await mount(async (channel) => {
      calls.push(channel);
      return null;
    }, { worktree: true });
    expect(calls).toEqual([]);
    expect(m.container.toString()).toContain("Inline Git actions are not available for worktree chats yet");
    expect(m.container.toString()).not.toContain("feature/toolbox");
    await act(async () => { m.root.unmount(); });
  });

  it("reports push and pull-request failures honestly and refreshes after each attempt", async () => {
    const calls: string[] = [];
    let current = snap({ ahead: 1 });
    const m = await mount(async (channel) => {
      calls.push(channel);
      if (channel === "git:refresh") return current;
      if (channel === "git:push") {
        current = snap({ ahead: 0 });
        return { kind: "unavailable", reason: "synthetic: remote rejected" };
      }
      if (channel === "git:create-pull-request") return { kind: "unavailable", reason: "synthetic: gh authentication failed" };
      throw new Error("unexpected IPC channel: " + channel);
    });
    await act(async () => { click(buttonByText(m.container, "Push")); });
    expect(m.container.toString()).toContain("Push failed: synthetic: remote rejected");
    expect(calls.filter((c) => c === "git:refresh").length).toBe(2);

    await act(async () => { click(buttonByText(m.container, "Create pull request")); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(m.container.toString()).toContain("Couldn't create the pull request: synthetic: gh authentication failed");
    expect(m.container.toString()).toContain('role="alert"');
    expect(calls.filter((c) => c === "git:refresh").length).toBe(3);
    await act(async () => { m.root.unmount(); });
  });

  it("auto-drafts the commit message once when effect lifecycles overlap", async () => {
    const workingResolvers: Array<() => void> = [];
    const calls: string[] = [];
    const invoke = async (channel: string) => {
      calls.push(channel);
      if (channel === "git:working-changes") {
        return new Promise((resolve) => {
          workingResolvers.push(() =>
            resolve({ kind: "ok", summary: "src/a.ts", patch: "+change", truncated: false }),
          );
        });
      }
      if (channel === "git:commit-message") return { kind: "ok", message: "synthetic commit message" };
      return null;
    };
    const tree = (projectId: string) =>
      createElement(
        LanguageContext.Provider,
        { value: "en" },
        createElement(CommitDialog, {
          projectId,
          snap: snap(),
          onClose: () => {},
          onCommitted: () => {},
        }),
      );
    const m = await mountElement(invoke, createElement(CommitDialog, {
      projectId: "prj-1",
      snap: snap(),
      onClose: () => {},
      onCommitted: () => {},
    }));
    await act(async () => { m.root.render(tree("prj-2")); });
    await act(async () => { m.root.render(tree("prj-1")); });
    expect(workingResolvers.length).toBe(3);
    await act(async () => {
      workingResolvers[0]!();
      workingResolvers[1]!();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(calls.filter((c) => c === "git:commit-message").length).toBe(0);
    await act(async () => {
      workingResolvers[2]!();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(calls.filter((c) => c === "git:working-changes").length).toBe(3);
    expect(calls.filter((c) => c === "git:commit-message").length).toBe(1);
    const textarea = m.container.getElementsByTagName("textarea")[0];
    expect(Reflect.get(textarea!, "value")).toBe("synthetic commit message");
    await act(async () => { m.root.unmount(); });
  });

  it("lets a new project auto-draft while a stale generation is in flight", async () => {
    const workingResolvers: Array<() => void> = [];
    const commitResolvers = new Map<string, () => void>();
    const commitProjects: string[] = [];
    const invoke = async (channel: string, payload: unknown) => {
      if (channel === "git:working-changes") {
        return new Promise((resolve) => {
          workingResolvers.push(() =>
            resolve({ kind: "ok", summary: "src/a.ts", patch: "+change", truncated: false }),
          );
        });
      }
      if (channel === "git:commit-message") {
        const projectId = (payload as { projectId?: string }).projectId ?? "";
        commitProjects.push(projectId);
        return new Promise((resolve) => {
          commitResolvers.set(projectId, () =>
            resolve({ kind: "ok", message: `message for ${projectId}` }),
          );
        });
      }
      return null;
    };
    const tree = (projectId: string) =>
      createElement(
        LanguageContext.Provider,
        { value: "en" },
        createElement(CommitDialog, {
          projectId,
          snap: snap(),
          onClose: () => {},
          onCommitted: () => {},
        }),
      );
    const m = await mountElement(invoke, createElement(CommitDialog, {
      projectId: "prj-1",
      snap: snap(),
      onClose: () => {},
      onCommitted: () => {},
    }));
    await act(async () => {
      workingResolvers[0]!();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(commitProjects).toEqual(["prj-1"]);
    await act(async () => { m.root.render(tree("prj-2")); });
    await act(async () => {
      workingResolvers[1]!();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(commitProjects).toEqual(["prj-1", "prj-2"]);
    await act(async () => {
      commitResolvers.get("prj-1")!();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const textarea = () => m.container.getElementsByTagName("textarea")[0];
    expect(Reflect.get(textarea()!, "value") ?? "").not.toBe("message for prj-1");
    await act(async () => {
      commitResolvers.get("prj-2")!();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(Reflect.get(textarea()!, "value")).toBe("message for prj-2");
    await act(async () => { m.root.unmount(); });
  });

  it("uses the inline commit box and refreshes after a synthetic commit", async () => {
    const calls: { channel: string; payload: unknown }[] = [];
    const m = await mount(async (channel, payload) => {
      calls.push({ channel, payload });
      if (channel === "git:refresh") return snap();
      if (channel === "git:working-changes") return { kind: "ok", summary: "src/a.ts", patch: "+change", truncated: false };
      if (channel === "git:commit-message") return { kind: "ok", message: "synthetic commit message" };
      if (channel === "git:commit") return { kind: "committed", oid: "abc123", pushed: false };
      throw new Error("unexpected IPC channel: " + channel);
    });
    await act(async () => { click(buttonByText(m.container, "Commit…")); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(m.container.toString()).toContain("toolbox-commit-inline");
    expect(m.container.toString()).not.toContain("modal-veil");
    await act(async () => { click(buttonByText(m.container, "Commit")); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const commit = calls.find((c) => c.channel === "git:commit");
    expect(commit?.payload).toMatchObject({ projectId: "prj-1", message: "synthetic commit message", pushAfter: false });
    expect(calls.filter((c) => c.channel === "git:refresh").length).toBeGreaterThanOrEqual(2);
    await act(async () => { m.root.unmount(); });
  });

  it("keeps a commit push failure visible after the tree refreshes clean", async () => {
    const calls: { channel: string; payload: unknown }[] = [];
    let current = snap();
    const m = await mount(async (channel, payload) => {
      calls.push({ channel, payload });
      if (channel === "git:refresh") return current;
      if (channel === "git:working-changes") return { kind: "ok", summary: "src/a.ts", patch: "+change", truncated: false };
      if (channel === "git:commit-message") return { kind: "ok", message: "synthetic commit message" };
      if (channel === "git:commit") {
        current = { ...snap(), entries: [] };
        return { kind: "committed", oid: "abc123", pushed: false, pushError: "synthetic: remote rejected" };
      }
      throw new Error("unexpected IPC channel: " + channel);
    });
    await act(async () => { click(buttonByText(m.container, "Commit…")); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const checkbox = Array.from(m.container.getElementsByTagName("input"))[0];
    expect(checkbox).toBeDefined();
    await act(async () => { changeChecked(checkbox!, true); });
    await act(async () => { click(buttonByText(m.container, "Commit")); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(calls.find((c) => c.channel === "git:commit")?.payload).toMatchObject({ pushAfter: true });
    expect(m.container.toString()).toContain("toolbox-commit-inline");
    expect(m.container.toString()).toContain("Push failed: synthetic: remote rejected");
    await act(async () => { m.root.unmount(); });
  });

  it("keeps push and pull-request actions closed while the inline commit is open", async () => {
    const m = await mount(async (channel) => {
      if (channel === "git:refresh") return snap({ ahead: 1 });
      if (channel === "git:working-changes") return { kind: "ok", summary: "src/a.ts", patch: "+change", truncated: false };
      if (channel === "git:commit-message") return { kind: "ok", message: "synthetic commit message" };
      return null;
    });
    await act(async () => { click(buttonByText(m.container, "Commit…")); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(buttonByText(m.container, "Push").getAttribute("disabled")).not.toBeNull();
    expect(buttonByText(m.container, "Create pull request").getAttribute("disabled")).not.toBeNull();
    await act(async () => { m.root.unmount(); });
  });

  it("states that worktree checkpoint capture is unavailable without querying checkpoint state", async () => {
    const calls: string[] = [];
    const m = await mountElement(async (channel) => {
      calls.push(channel);
      return null;
    }, createElement(ThreadChangesEmbedded, { threadId: "thread-worktree", unavailable: true }));
    expect(calls).toEqual([]);
    expect(m.container.toString()).toContain("Checkpoint changes are not captured for worktree chats");
    expect(m.container.toString()).not.toContain("No changes yet");
    await act(async () => { m.root.unmount(); });
  });

  it("wires the legacy Git actions menu to forge pull-request creation", async () => {
    const calls: string[] = [];
    let changed = 0;
    const m = await mountElement(async (channel) => {
      calls.push(channel);
      if (channel === "git:create-pull-request") return { kind: "created", url: "https://github.com/example-org/sample-repo/pull/5" };
      if (channel === "links:open-external") return null;
      return null;
    }, createElement(GitActionsMenu, {
      projectId: "prj-1",
      snap: snap({ ahead: 0 }),
      onChanged: () => { changed += 1; },
    }));
    const menuButton = Array.from(m.container.getElementsByTagName("button"))[0];
    expect(menuButton).toBeDefined();
    await act(async () => { click(menuButton!); });
    await act(async () => { click(buttonByText(m.container, "Create pull request")); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(calls).toEqual(["git:create-pull-request", "links:open-external"]);
    expect(changed).toBe(1);
    await act(async () => { m.root.unmount(); });
  });
});
