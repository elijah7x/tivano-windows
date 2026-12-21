// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-03.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-42 mounted Toolbox Git coverage: refresh/unavailable handling, explicit
// push/PR failure surfaces, and the inline (not modal) commit round trip.

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { DOMImplementation } from "@xmldom/xmldom";
import { afterEach, describe, expect, it } from "vitest";
import type { TivanoApi } from "../src/renderer/client";
import { BranchMenu } from "../src/renderer/components/BranchMenu";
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
  setProp(target, "focus", () => {});
  setProp(target, "blur", () => {});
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
function changeValue(el: Element, value: string): void {
  const props = reactProps(el);
  if (props && typeof props === "object" && "onChange" in props)
    (props as { onChange?: (e: { target: { value: string } }) => void }).onChange?.({ target: { value } });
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
  return mountElement(invoke, createElement(ToolboxGit, { projectId: "prj-1", threadId: "thread-1", threadScoped: true, ...props }));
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
    for (const label of ["Commit…", "Push", "Create PR"]) {
      expect(buttonByText(m.container, label).getAttribute("title")).toBe("Git is not available for this project");
    }
    await act(async () => { m.root.unmount(); });
  });

  it("scopes repository queries to the thread execution context", async () => {
    const calls: { channel: string; payload: unknown }[] = [];
    const m = await mount(async (channel, payload) => {
      calls.push({ channel, payload });
      if (channel === "git:refresh") return snap();
      throw new Error("unexpected IPC channel: " + channel);
    });
    expect(calls).toEqual([
      { channel: "git:refresh", payload: { projectId: "prj-1", threadId: "thread-1" } },
    ]);
    expect(m.container.toString()).toContain("feature/toolbox");
    expect(m.container.toString()).not.toContain("Inline Git actions are not available for worktree chats yet");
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
    await act(async () => { click(buttonByText(m.container, "Push ↑1")); });
    expect(m.container.toString()).toContain("Push failed: synthetic: remote rejected");
    expect(calls.filter((c) => c === "git:refresh").length).toBe(2);

    await act(async () => { click(buttonByText(m.container, "Create PR")); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(m.container.toString()).toContain("Couldn't create the pull request: synthetic: gh authentication failed");
    expect(m.container.toString()).toContain('role="alert"');
    expect(calls.filter((c) => c === "git:refresh").length).toBe(3);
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
    expect(commit?.payload).toMatchObject({ projectId: "prj-1", threadId: "thread-1", message: "synthetic commit message", pushAfter: false });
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

  it("explains the disabled inline commit button while the message is empty", async () => {
    const m = await mount(async (channel) => {
      if (channel === "git:refresh") return snap();
      if (channel === "git:working-changes") return { kind: "ok", summary: "src/a.ts", patch: "+change", truncated: false };
      if (channel === "git:commit-message") return new Promise(() => {});
      return null;
    });
    await act(async () => { click(buttonByText(m.container, "Commit…")); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const commit = buttonByText(m.container, "Commit");
    expect(commit.getAttribute("disabled")).not.toBeNull();
    expect(commit.getAttribute("title")).toBe("Enter a commit message");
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
    expect(buttonByText(m.container, "Push ↑1").getAttribute("disabled")).not.toBeNull();
    expect(buttonByText(m.container, "Push ↑1").getAttribute("title")).toBe("Finish or cancel the commit first");
    expect(buttonByText(m.container, "Create PR").getAttribute("disabled")).not.toBeNull();
    expect(buttonByText(m.container, "Create PR").getAttribute("title")).toBe("Push your commits first");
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

  it("expands a small embedded diff by default and exposes the frozen turn picker", async () => {
    const calls: string[] = [];
    const m = await mountElement(async (channel) => {
      calls.push(channel);
      if (channel === "checkpoints:changes")
        return { files: [{ path: "src/a.ts", additions: 2, deletions: 1, binary: false }], additions: 2, deletions: 1 };
      if (channel === "checkpoints:list")
        return [{ recordId: "r1", turnId: "turn-1", status: "complete", createdAt: 1, updatedAt: 1, touchedPaths: ["src/a.ts"], stale: false }];
      if (channel === "checkpoints:changes-diff")
        return { kind: "text", path: "src/a.ts", patch: "@@ -1 +1,2 @@\n context\n-removed\n+added\n+more\n" };
      throw new Error("unexpected IPC channel: " + channel);
    }, createElement(ThreadChangesEmbedded, { threadId: "thread-1", turnNumbers: { "turn-1": 3 } }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const picker = Array.from(m.container.getElementsByTagName("button")).find((b) => b.getAttribute("aria-label") === "Choose which changes to show");
    expect(picker).toBeDefined();
    await act(async () => { click(picker!); });
    const html = m.container.toString();
    expect(html).toContain("All changes");
    expect(html).toContain("Turn 3");
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain("git-patch ckpt-diff");
    expect(html).toContain("removed");
    expect(calls).toContain("checkpoints:changes-diff");
    await act(async () => { m.root.unmount(); });
  });

  it("returns to all changes when an external turn focus clears", async () => {
    const calls: { channel: string; payload: unknown }[] = [];
    const invoke = async (channel: string, payload: unknown) => {
      calls.push({ channel, payload });
      if (channel === "checkpoints:turn-changes")
        return { files: [{ path: "src/turn.ts", additions: 1, deletions: 0, binary: false }], additions: 1, deletions: 0 };
      if (channel === "checkpoints:changes")
        return { files: [{ path: "src/all.ts", additions: 2, deletions: 0, binary: false }], additions: 2, deletions: 0 };
      if (channel === "checkpoints:list")
        return [{ recordId: "r1", turnId: "turn-1", status: "complete", createdAt: 1, updatedAt: 1, touchedPaths: ["src/turn.ts"], stale: false }];
      if (channel === "checkpoints:diff" || channel === "checkpoints:changes-diff")
        return { kind: "empty" };
      throw new Error("unexpected IPC channel: " + channel);
    };
    const m = await mountElement(invoke, createElement(ThreadChangesEmbedded, { threadId: "thread-1", focusTurnId: "turn-1" }));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(calls.some((c) => c.channel === "checkpoints:turn-changes")).toBe(true);

    await act(async () => {
      m.root.render(createElement(LanguageContext.Provider, { value: "en" }, createElement(ThreadChangesEmbedded, { threadId: "thread-1" })));
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(calls.some((c) => c.channel === "checkpoints:changes")).toBe(true);
    expect(m.container.toString()).toContain("All changes");
    await act(async () => { m.root.unmount(); });
  });

  it("explains disabled branch rows and the disabled new-branch action while running", async () => {
    const m = await mountElement(async (channel) => {
      if (channel === "git:branches")
        return {
          kind: "ready",
          detached: false,
          branches: [
            { name: "main", isCurrent: true },
            { name: "dev", isCurrent: false },
          ],
        };
      return null;
    }, createElement(BranchMenu, {
      threadId: "thread-1",
      worktree: true,
      directory: "C:\synthetic\worktree",
      running: true,
    }));

    await act(async () => { click(Array.from(m.container.getElementsByTagName("button"))[0]!); });
    const branchRows = Array.from(m.container.getElementsByTagName("button"))
      .filter((button) => (button.getAttribute("class") ?? "").includes("branch-row"));
    expect(branchRows).toHaveLength(2);
    for (const button of [...branchRows, buttonByText(m.container, "New branch…")]) {
      expect(button.getAttribute("title")).toBe("Wait for the reply to finish");
    }
    await act(async () => { m.root.unmount(); });
  });

  it("requires the frozen explicit confirmation before switching a project checkout", async () => {
    const calls: { channel: string; payload: unknown }[] = [];
    const m = await mountElement(async (channel, payload) => {
      calls.push({ channel, payload });
      if (channel === "git:branches")
        return {
          kind: "ready",
          detached: false,
          branches: [
            { name: "main", isCurrent: true },
            { name: "dev", isCurrent: false },
          ],
        };
      if (channel === "git:switch-branch") return { kind: "ok", branch: "dev" };
      throw new Error("unexpected IPC channel: " + channel);
    }, createElement(BranchMenu, {
      threadId: "thread-1",
      worktree: false,
      directory: "C:\\synthetic\\repo",
      running: false,
    }));

    await act(async () => { click(Array.from(m.container.getElementsByTagName("button"))[0]!); });
    await act(async () => { click(buttonByText(m.container, "dev")); });
    expect(calls.some((c) => c.channel === "git:switch-branch")).toBe(false);
    expect(m.container.toString()).toContain("Switch the project folder?");
    expect(m.container.toString()).toContain("new chats and worktrees will start from that branch");

    await act(async () => { click(buttonByText(m.container, "Cancel")); });
    expect(calls.some((c) => c.channel === "git:switch-branch")).toBe(false);
    expect(m.container.toString()).not.toContain("Switch the project folder?");
    await act(async () => { click(buttonByText(m.container, "dev")); });
    await act(async () => { click(buttonByText(m.container, "Switch")); });
    expect(calls.filter((c) => c.channel === "git:switch-branch")).toEqual([
      { channel: "git:switch-branch", payload: { threadId: "thread-1", name: "dev", confirmedProjectSwitch: true } },
    ]);
    await act(async () => { m.root.unmount(); });
  });

  it("asks before creating a branch in a project checkout, and cancel changes nothing", async () => {
    const calls: { channel: string; payload: unknown }[] = [];
    const m = await mountElement(async (channel, payload) => {
      calls.push({ channel, payload });
      if (channel === "git:branches")
        return {
          kind: "ready",
          detached: false,
          branches: [{ name: "main", isCurrent: true }],
        };
      if (channel === "git:create-branch") return { kind: "ok", branch: "feature-test" };
      throw new Error("unexpected IPC channel: " + channel);
    }, createElement(BranchMenu, {
      threadId: "thread-1",
      worktree: false,
      directory: "C:\\synthetic\\repo",
      running: false,
      empty: false,
    }));

    await act(async () => { click(Array.from(m.container.getElementsByTagName("button"))[0]!); });
    await act(async () => { click(buttonByText(m.container, "New branch…")); });
    expect(m.container.toString()).toContain(
      "This chat works in the project folder itself. Creating a branch here moves the folder to it; a worktree keeps the folder where it is.",
    );
    expect(m.container.toString()).not.toContain("New worktree");
    const input = Array.from(m.container.getElementsByTagName("input")).find((el) =>
      (el.getAttribute("class") ?? "").includes("branch-input"),
    );
    expect(input).toBeDefined();
    await act(async () => { changeValue(input!, "feature test"); });
    await act(async () => { click(buttonByText(m.container, "Cancel")); });
    expect(calls.some((c) => c.channel === "git:create-branch")).toBe(false);
    expect(calls.some((c) => c.channel === "threads:create-worktree")).toBe(false);
    await act(async () => { m.root.unmount(); });
  });

  it("creates here only after the frozen project-folder branch confirmation", async () => {
    const calls: { channel: string; payload: unknown }[] = [];
    const m = await mountElement(async (channel, payload) => {
      calls.push({ channel, payload });
      if (channel === "git:branches")
        return {
          kind: "ready",
          detached: false,
          branches: [{ name: "main", isCurrent: true }],
        };
      if (channel === "git:create-branch") return { kind: "ok", branch: "feature-test" };
      throw new Error("unexpected IPC channel: " + channel);
    }, createElement(BranchMenu, {
      threadId: "thread-1",
      worktree: false,
      directory: "C:\\synthetic\\repo",
      running: false,
      empty: false,
    }));

    await act(async () => { click(Array.from(m.container.getElementsByTagName("button"))[0]!); });
    await act(async () => { click(buttonByText(m.container, "New branch…")); });
    const input = Array.from(m.container.getElementsByTagName("input")).find((el) =>
      (el.getAttribute("class") ?? "").includes("branch-input"),
    );
    await act(async () => { changeValue(input!, "feature test"); });
    await act(async () => {
      click(buttonByText(m.container, "Create here"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(calls.filter((c) => c.channel === "git:create-branch")).toEqual([
      { channel: "git:create-branch", payload: { threadId: "thread-1", name: "feature test", confirmedProjectSwitch: true } },
    ]);
    await act(async () => { m.root.unmount(); });
  });

  it("offers a new worktree instead to an empty project-folder chat", async () => {
    const calls: { channel: string; payload: unknown }[] = [];
    const m = await mountElement(async (channel, payload) => {
      calls.push({ channel, payload });
      if (channel === "git:branches")
        return {
          kind: "ready",
          detached: false,
          branches: [{ name: "main", isCurrent: true }],
        };
      if (channel === "threads:create-worktree") return { kind: "created", directory: "C:\\synthetic\\wt", branch: "feature-test" };
      throw new Error("unexpected IPC channel: " + channel);
    }, createElement(BranchMenu, {
      threadId: "thread-1",
      worktree: false,
      directory: "C:\\synthetic\\repo",
      running: false,
      empty: true,
    }));

    await act(async () => { click(Array.from(m.container.getElementsByTagName("button"))[0]!); });
    await act(async () => { click(buttonByText(m.container, "New branch…")); });
    expect(m.container.toString()).toContain("New worktree");
    const input = Array.from(m.container.getElementsByTagName("input")).find((el) =>
      (el.getAttribute("class") ?? "").includes("branch-input"),
    );
    await act(async () => { changeValue(input!, "feature test"); });
    await act(async () => {
      click(buttonByText(m.container, "New worktree"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(calls.filter((c) => c.channel === "threads:create-worktree")).toEqual([
      { channel: "threads:create-worktree", payload: { threadId: "thread-1", branch: "feature-test" } },
    ]);
    expect(calls.some((c) => c.channel === "git:create-branch")).toBe(false);
    await act(async () => { m.root.unmount(); });
  });

  it("uses the plain create confirmation inside a worktree-bound thread", async () => {
    const calls: { channel: string; payload: unknown }[] = [];
    const m = await mountElement(async (channel, payload) => {
      calls.push({ channel, payload });
      if (channel === "git:branches")
        return {
          kind: "ready",
          detached: false,
          branches: [{ name: "main", isCurrent: true }],
        };
      if (channel === "git:create-branch") return { kind: "ok", branch: "feature-test" };
      throw new Error("unexpected IPC channel: " + channel);
    }, createElement(BranchMenu, {
      threadId: "thread-1",
      worktree: true,
      directory: "C:\\synthetic\\worktree",
      running: false,
      empty: false,
    }));

    await act(async () => { click(Array.from(m.container.getElementsByTagName("button"))[0]!); });
    await act(async () => { click(buttonByText(m.container, "New branch…")); });
    expect(m.container.toString()).not.toContain("This chat works in the project folder itself. Creating a branch here");
    expect(buttonByText(m.container, "Create")).toBeDefined();
    expect(m.container.toString()).not.toContain("Create here");
    const input = Array.from(m.container.getElementsByTagName("input")).find((el) =>
      (el.getAttribute("class") ?? "").includes("branch-input"),
    );
    await act(async () => { changeValue(input!, "feature test"); });
    await act(async () => {
      click(buttonByText(m.container, "Create"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(calls.filter((c) => c.channel === "git:create-branch")).toEqual([
      { channel: "git:create-branch", payload: { threadId: "thread-1", name: "feature test", confirmedProjectSwitch: false } },
    ]);
    await act(async () => { m.root.unmount(); });
  });

  it("keeps direct branch switching for a worktree-bound thread", async () => {
    const calls: { channel: string; payload: unknown }[] = [];
    const m = await mountElement(async (channel, payload) => {
      calls.push({ channel, payload });
      if (channel === "git:branches")
        return {
          kind: "ready",
          detached: false,
          branches: [
            { name: "main", isCurrent: true },
            { name: "dev", isCurrent: false },
          ],
        };
      if (channel === "git:switch-branch") return { kind: "ok", branch: "dev" };
      throw new Error("unexpected IPC channel: " + channel);
    }, createElement(BranchMenu, {
      threadId: "thread-1",
      worktree: true,
      directory: "C:\\synthetic\\worktree",
      running: false,
    }));

    await act(async () => { click(Array.from(m.container.getElementsByTagName("button"))[0]!); });
    await act(async () => { click(buttonByText(m.container, "dev")); });
    expect(m.container.toString()).not.toContain("Switch the project folder?");
    expect(calls.filter((c) => c.channel === "git:switch-branch")).toEqual([
      { channel: "git:switch-branch", payload: { threadId: "thread-1", name: "dev", confirmedProjectSwitch: false } },
    ]);
    await act(async () => { m.root.unmount(); });
  });

  it("wires the legacy Git actions menu to forge pull-request creation", async () => {
    const calls: { channel: string; payload: unknown }[] = [];
    let changed = 0;
    const m = await mountElement(async (channel, payload) => {
      calls.push({ channel, payload });
      if (channel === "git:create-pull-request") return { kind: "created", url: "https://github.com/example-org/sample-repo/pull/5" };
      if (channel === "links:open-external") return null;
      return null;
    }, createElement(GitActionsMenu, {
      projectId: "prj-1",
      threadId: "thread-1",
      snap: snap({ ahead: 0 }),
      onChanged: () => { changed += 1; },
    }));
    const menuButton = Array.from(m.container.getElementsByTagName("button"))[0];
    expect(menuButton).toBeDefined();
    await act(async () => { click(menuButton!); });
    await act(async () => { click(buttonByText(m.container, "Create pull request")); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(calls).toEqual([
      { channel: "git:create-pull-request", payload: { projectId: "prj-1", threadId: "thread-1" } },
      { channel: "links:open-external", payload: { url: "https://github.com/example-org/sample-repo/pull/5" } },
    ]);
    expect(changed).toBe(1);
    await act(async () => { m.root.unmount(); });
  });
});
