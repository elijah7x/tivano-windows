// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-52 local-control draftAppend — frozen v3.4.0
// AppControlService+Draft.swift semantics: switch-exempt local writes,
// all-or-nothing media copies, edit/room refusal, dedupe, no send.

import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { Engine } from "../src/main/engine";
import { LocalControlService } from "../src/main/localControl";
import { MockProvider } from "../src/main/mockProvider";
import { Store } from "../src/main/store";
import type { AppEvent } from "../src/shared/ipc";

const dirs: string[] = [];
const services: LocalControlService[] = [];
function rig() {
  const root = mkdtempSync(join(tmpdir(), "tivano-p152-"));
  dirs.push(root);
  const store = new Store(root);
  store.open();
  const engine = new Engine(store, new MockProvider({ tickMs: 1 }), root, "t");
  engine.setSettings({ externalControlEnabled: false });
  const svc = new LocalControlService(engine, root, "dev");
  services.push(svc);
  return { root, store, engine, svc };
}
afterEach(() => {
  for (const s of services) s.dispose();
  services.length = 0;
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const ticket = (svc: LocalControlService) =>
  `${svc.instance}/${randomUUID()}/${Date.now()}`;
const png = (root: string, name = "screenshot.png") => {
  const path = join(root, name);
  writeFileSync(path, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
  return path;
};
const append = (
  svc: LocalControlService,
  params: Record<string, unknown>,
  source: "local" | "remote" = "local",
) => svc.handleExternal("draftAppend", params, source);
const operation = async (p: Promise<Record<string, unknown>>) =>
  (await p).operation as {
    state: string;
    threadId?: string;
    error?: { code: string; detail?: string };
  };

describe("P1-52 draftAppend", () => {
  it("works while Local control is off, commits image chips, activates, dedupes and never sends", async () => {
    const { engine, svc, root } = rig();
    const thread = engine.createThread(null, "draft target");
    const events: AppEvent[] = [];
    engine.onEvent((e) => events.push(e));
    let activations = 0;
    svc.setDraftActivationHandler(() => {
      activations += 1;
    });
    await svc.refreshListening();
    expect(svc.listening).toBe(true);
    await expect(svc.handleExternal("info", {}, "local")).rejects.toMatchObject({
      code: "disabled",
    });

    const params = {
      ticket: ticket(svc),
      threadID: thread.id,
      text: "  first external paragraph  ",
      attachments: [png(root)],
      source: "p1-52-test",
    };
    const first = await operation(append(svc, params));
    expect(first.state).toBe("ended");
    expect(first.threadId).toBe(thread.id);
    expect(activations).toBe(1);
    expect(engine.pendingAttachmentCount(thread.id)).toBe(1);
    const copy = engine.pendingAttachmentPaths(thread.id)[0]!;
    expect(existsSync(copy)).toBe(true);

    const draftEvents = events.filter((e) => e.type === "draft-append");
    expect(draftEvents).toHaveLength(1);
    const event = draftEvents[0] as Extract<AppEvent, { type: "draft-append" }>;
    expect(event.text).toBe("first external paragraph");
    expect(event.activate).toBe(true);
    expect(event.attachments).toHaveLength(1);
    expect(event.attachments?.[0]?.name).toBe("screenshot.png");
    expect(event.attachments?.[0] && "path" in event.attachments[0]).toBe(false);

    // The write ledger replays the same ticket+payload without a second copy,
    // event or activation.
    const replay = await operation(append(svc, params));
    expect(replay.state).toBe("ended");
    expect(events.filter((e) => e.type === "draft-append")).toHaveLength(1);
    expect(engine.pendingAttachmentCount(thread.id)).toBe(1);
    expect(activations).toBe(1);

    // Swift's canonical Codable payload hash ignores field order: a semantic
    // replay written in another order still returns the receipt, never copies
    // the same screenshot again.
    const reordered = {
      source: params.source,
      attachments: params.attachments,
      text: params.text,
      threadID: params.threadID,
      ticket: params.ticket,
    };
    const canonicalReplay = await operation(append(svc, reordered));
    expect(canonicalReplay.state).toBe("ended");
    expect(events.filter((e) => e.type === "draft-append")).toHaveLength(1);
    expect(engine.pendingAttachmentCount(thread.id)).toBe(1);
    expect(activations).toBe(1);

    // Nothing was submitted or queued: the target remains an idle, empty chat.
    const after = engine.snapshot().threads.find((t) => t.id === thread.id)!;
    expect(after.messages).toEqual([]);
    expect(after.turn).toBeNull();
    expect(after.followUps ?? []).toEqual([]);
    expect(events.some((e) => e.type === "turn-status" || e.type === "turn-chunk")).toBe(false);
  });

  it("reports editing and attachment-room refusals as failed operation outcomes", async () => {
    const { engine, svc, root } = rig();
    const thread = engine.createThread(null, "busy draft");
    await svc.refreshListening();
    engine.setMessageEditing(thread.id, true);
    const editing = await operation(append(svc, {
      ticket: ticket(svc), threadID: thread.id, text: "blocked", attachments: [], source: "test",
    }));
    expect(editing.state).toBe("failed");
    expect(editing.error).toMatchObject({ code: "busy", detail: "editing_message" });
    engine.setMessageEditing(thread.id, false);

    engine.addAttachments(thread.id, Array.from({ length: 8 }, (_, i) => ({
      id: `held-${i}`, name: `held-${i}.png`, size: 1, path: join(root, `held-${i}.png`),
    })));
    const full = await operation(append(svc, {
      ticket: ticket(svc), threadID: thread.id, text: "blocked", attachments: [png(root)], source: "test",
    }));
    expect(full.state).toBe("failed");
    expect(full.error).toMatchObject({ code: "bounds", detail: "attachment_room=0" });
    expect(engine.pendingAttachmentCount(thread.id)).toBe(8);
  });

  it("validates every attachment before copying and leaves no partial batch", async () => {
    const { engine, svc, root } = rig();
    const thread = engine.createThread(null, "atomic draft");
    const events: AppEvent[] = [];
    engine.onEvent((e) => events.push(e));
    await svc.refreshListening();
    const textFile = join(root, "notes.txt");
    writeFileSync(textFile, "not an image");
    const result = await operation(append(svc, {
      ticket: ticket(svc),
      threadID: thread.id,
      text: "must not land",
      attachments: [png(root), textFile],
      source: "test",
    }));
    expect(result.state).toBe("failed");
    expect(result.error).toMatchObject({ code: "invalidRequest", detail: "attachment_not_image" });
    expect(engine.pendingAttachmentCount(thread.id)).toBe(0);
    expect(events.filter((e) => e.type === "draft-append")).toHaveLength(0);
    const library = join(root, "attachments");
    expect(existsSync(library) ? readdirSync(library) : []).toEqual([]);
  });

  it("refuses non-ordinary or dangling targets without a draft mutation", async () => {
    const { engine, svc, store, root } = rig();
    await svc.refreshListening();
    const archived = engine.createThread(null, "archived");
    engine.archiveThread(archived.id);
    const head = engine.createThread(null, "head");
    const helper = engine.createThread(null, "helper");
    const parentWithHelper = engine.createThread(null, "parent with helper");
    const dangling = engine.createThread(null, "dangling");
    store.update((d) => {
      d.threads.find((t) => t.id === head.id)!.hydraHead = {
        leadId: randomUUID(), headIndex: 0, name: "Nyx", task: "probe", batchId: "batch", status: "running", spawnedAt: Date.now(),
      };
      d.threads.find((t) => t.id === helper.id)!.parentThreadId = parentWithHelper.id;
      d.threads.find((t) => t.id === dangling.id)!.projectId = randomUUID();
    });
    const cases = [
      [archived.id, "archived", undefined],
      [head.id, "unsupported", "hydra-head-target"],
      [helper.id, "unsupported", "helper-target"],
      [parentWithHelper.id, "unsupported", "helper-child-target"],
      [dangling.id, "missingProject", undefined],
      [randomUUID(), "notFound", undefined],
    ] as const;
    for (const [threadId, code, detail] of cases) {
      const result = await operation(append(svc, {
        ticket: ticket(svc), threadID: threadId, text: "x", attachments: [], source: "test",
      }));
      expect(result.state).toBe("failed");
      expect(result.error?.code).toBe(code);
      if (detail) expect(result.error?.detail).toBe(detail);
    }
    const library = join(root, "attachments");
    expect(existsSync(library) ? readdirSync(library) : []).toEqual([]);
  });
  it("rejects empty text, slash text, relative paths and Remote MCP callers without mutating", async () => {
    const { engine, svc, root } = rig();
    const thread = engine.createThread(null, "refusals");
    await svc.refreshListening();
    for (const params of [
      { text: "   ", detail: "empty_text" },
      { text: "/model fast", detail: "slash_command" },
    ]) {
      const result = await operation(append(svc, {
        ticket: ticket(svc), threadID: thread.id, attachments: [], source: "test", ...params,
      }));
      expect(result.state).toBe("failed");
      expect(result.error).toMatchObject({ code: "invalidRequest", detail: params.detail });
    }
    const missingAttachments = await operation(append(svc, {
      ticket: ticket(svc), threadID: thread.id, text: "x", source: "test",
    }));
    expect(missingAttachments.state).toBe("failed");
    expect(missingAttachments.error).toMatchObject({ code: "invalidRequest" });

    const relative = await operation(append(svc, {
      ticket: ticket(svc), threadID: thread.id, text: "x", attachments: ["screenshot.png"], source: "test",
    }));
    expect(relative.state).toBe("failed");
    expect(relative.error).toMatchObject({ code: "invalidRequest", detail: "attachment_not_absolute" });

    engine.setSettings({ remoteMCPEnabled: true });
    svc.setRemoteListeningCheck(() => true);
    await expect(append(svc, {
      ticket: ticket(svc), threadID: thread.id, text: "x", attachments: [], source: "test",
    }, "remote")).rejects.toMatchObject({ code: "permission" });
    expect(engine.pendingAttachmentCount(thread.id)).toBe(0);
    expect(engine.snapshot().threads.find((t) => t.id === thread.id)?.messages).toEqual([]);
  });
});
