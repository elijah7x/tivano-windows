// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-10-30.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F30 segmented turn storage (frozen StoredTurnFile port): the head
// holds metadata only; turns/<id>.json holds messages + the latest turn.
// Covers the legacy-monolith migration, hydration, quarantine on a
// corrupt segment, orphan sweep, dirty-skip writes and crash fidelity.

import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Store } from "../src/main/store";
import { Engine } from "../src/main/engine";
import { MockProvider } from "../src/main/mockProvider";
import { SCHEMA_VERSION } from "../src/shared/types";

const dirs: string[] = [];
const stores: Store[] = [];
function freshRoot(): string {
  const d = mkdtempSync(join(tmpdir(), "tivano-seg-"));
  dirs.push(d);
  return d;
}
function openStore(root: string): { store: Store; result: ReturnType<Store["open"]> } {
  const store = new Store(root);
  stores.push(store);
  return { store, result: store.open() };
}
afterEach(() => {
  for (const s of stores) {
    try {
      s.close();
    } catch {
      /* already closed */
    }
  }
  stores.length = 0;
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const msg = (id: string, role: "user" | "assistant", content = "c") => ({
  id,
  role,
  content,
  status: "done" as const,
  ts: 1700000000000,
});
const baseThread = (id: string, messages = [] as unknown[]) => ({
  id,
  projectId: null,
  title: `t-${id.slice(0, 4)}`,
  createdAt: 1700000000000,
  updatedAt: 1700000000000,
  messages,
  turn: null,
  sessionGrants: [],
});
const monolith = (threads: unknown[]) =>
  JSON.stringify({
    schemaVersion: SCHEMA_VERSION,
    projects: [],
    threads,
    settings: { theme: "breeze", language: "en", alwaysAllow: [] },
    ui: { selectedThreadId: null },
  });

describe("segmented turn storage (F30)", () => {
  it("migrates a legacy monolith: head goes segmented, segment carries history", () => {
    const root = freshRoot();
    const tid = randomUUID();
    writeFileSync(join(root, "store.json"), monolith([baseThread(tid, [msg("m1", "user", "hi")])]));
    const { result } = openStore(root);
    expect(result.segments?.migrated).toBe(true);
    const t = result.data.threads[0]!;
    expect(t.messages[0]?.content).toBe("hi");
    const { store } = { store: stores.at(-1)! };
    store.flushNow();
    // Head carries metadata + the marker, never inline history.
    const head = JSON.parse(readFileSync(join(root, "store.json"), "utf8")) as {
      turnStorage?: string;
      threads: { messages?: unknown; turn?: unknown }[];
    };
    expect(head.turnStorage).toBe("segments");
    expect(head.threads[0]?.messages).toBeUndefined();
    expect(head.threads[0]?.turn).toBeUndefined();
    const seg = JSON.parse(readFileSync(join(root, "turns", `${tid}.json`), "utf8")) as {
      threadId: string;
      messages: { content: string }[];
    };
    expect(seg.threadId).toBe(tid);
    expect(seg.messages[0]?.content).toBe("hi");
  });

  it("round-trips messages + turn state through the segment file", () => {
    const root = freshRoot();
    const { store } = openStore(root);
    const tid = randomUUID();
    store.update((d) => {
      d.threads.push(baseThread(tid, [msg("u1", "user"), msg("a1", "assistant", "reply")]) as never);
    });
    store.flushNow();
    store.close();
    const { result } = openStore(root);
    const t = result.data.threads.find((x) => x.id === tid)!;
    expect(t.messages.map((m) => m.content)).toEqual(["c", "reply"]);
    stores.at(-1)!.close();
  });

  it("a corrupt segment stays byte-identical and protected — library still opens", () => {
    const root = freshRoot();
    const tid = randomUUID();
    writeFileSync(
      join(root, "store.json"),
      JSON.stringify({
        schemaVersion: SCHEMA_VERSION,
        projects: [],
        threads: [baseThread(tid, [])],
        settings: { theme: "breeze", language: "en", alwaysAllow: [] },
        ui: { selectedThreadId: null },
        turnStorage: "segments",
      }),
    );
    mkdirSync(join(root, "turns"), { recursive: true });
    writeFileSync(join(root, "turns", `${tid}.json`), "this is not json {");
    const { result } = openStore(root);
    expect(result.segments?.skipped).toEqual([tid]);
    expect(result.data.threads[0]?.messages).toEqual([]);
    const damaged = join(root, "turns", `${tid}.json`);
    expect(readFileSync(damaged, "utf8")).toBe("this is not json {");
    expect(readdirSync(join(root, "turns")).some((f) => f.startsWith(`${tid}.corrupt-`))).toBe(false);
    // P2-82: repeated flushes never rename, rewrite or duplicate the damaged
    // evidence. The unreadable file itself remains the only copy in place.
    stores.at(-1)!.flushNow();
    stores.at(-1)!.flushNow();
    expect(readFileSync(damaged, "utf8")).toBe("this is not json {");
    expect(readdirSync(join(root, "turns")).filter((f) => f.startsWith(tid))).toEqual([`${tid}.json`]);
  });

  it("shows one unreadable-history warning without repeating it across flushes", () => {
    const root = freshRoot();
    const tid = randomUUID();
    writeFileSync(
      join(root, "store.json"),
      JSON.stringify({
        schemaVersion: SCHEMA_VERSION,
        projects: [],
        threads: [baseThread(tid, [])],
        settings: { theme: "breeze", language: "en", alwaysAllow: [] },
        ui: { selectedThreadId: null },
        turnStorage: "segments",
      }),
    );
    mkdirSync(join(root, "turns"), { recursive: true });
    const damaged = join(root, "turns", `${tid}.json`);
    writeFileSync(damaged, "this is not json {");
    const { store } = openStore(root);
    const engine = new Engine(store, new MockProvider({ tickMs: 1 }), root, "0.0.0-test");
    const noticeText =
      "This chat's history couldn't be read or moved aside. Tivano left the files where they are and won't save changes to this chat.";
    const countNotices = () =>
      store.state.threads[0]?.messages.filter((m) => m.kind === "notice" && m.content === noticeText)
        .length ?? 0;
    expect(countNotices()).toBe(1);
    store.flushNow();
    store.flushNow();
    expect(countNotices()).toBe(1);
    expect(readFileSync(damaged, "utf8")).toBe("this is not json {");
    expect(engine.snapshot().info.unreadableHistoryThreadIds).toEqual([tid]);

    writeFileSync(
      damaged,
      JSON.stringify({
        schemaVersion: SCHEMA_VERSION,
        threadId: tid,
        messages: [],
        turn: null,
      }),
    );
    store.flushNow();
    expect(engine.snapshot().info.unreadableHistoryThreadIds).toBeUndefined();
  });

  it("a repaired protected segment rejoins history instead of being overwritten", () => {
    const root = freshRoot();
    const tid = randomUUID();
    writeFileSync(
      join(root, "store.json"),
      JSON.stringify({
        schemaVersion: SCHEMA_VERSION,
        projects: [],
        threads: [baseThread(tid, [])],
        settings: { theme: "breeze", language: "en", alwaysAllow: [] },
        ui: { selectedThreadId: null },
        turnStorage: "segments",
      }),
    );
    mkdirSync(join(root, "turns"), { recursive: true });
    const damaged = join(root, "turns", `${tid}.json`);
    writeFileSync(damaged, "this is not json {");
    const { store, result } = openStore(root);
    expect(result.segments?.skipped).toEqual([tid]);
    store.update((d) => {
      d.threads[0]!.messages.push(msg("while-unreadable", "user", "new while unreadable") as never);
    });
    const repairedBody = JSON.stringify(
      {
        schemaVersion: SCHEMA_VERSION,
        threadId: tid,
        messages: [msg("repair-user", "user", "kept")],
        turn: null,
      },
      null,
      2,
    );
    writeFileSync(damaged, repairedBody);
    store.flushNow();
    const persisted = JSON.parse(readFileSync(damaged, "utf8")) as { messages: { content: string }[] };
    expect(persisted.messages.map((m) => m.content)).toEqual(["kept", "new while unreadable"]);
    expect(store.state.threads[0]?.messages.map((m) => m.content)).toEqual([
      "kept",
      "new while unreadable",
    ]);
  });

  it("deleting an unreadable chat moves its evidence into Unreadable", () => {
    const root = freshRoot();
    const tid = randomUUID();
    writeFileSync(
      join(root, "store.json"),
      JSON.stringify({
        schemaVersion: SCHEMA_VERSION,
        projects: [],
        threads: [baseThread(tid, [])],
        settings: { theme: "breeze", language: "en", alwaysAllow: [] },
        ui: { selectedThreadId: null },
        turnStorage: "segments",
      }),
    );
    mkdirSync(join(root, "turns"), { recursive: true });
    const damaged = join(root, "turns", `${tid}.json`);
    writeFileSync(damaged, "this is not json {");
    const { store, result } = openStore(root);
    expect(result.segments?.skipped).toEqual([tid]);
    store.update((d) => {
      d.threads = d.threads.filter((t) => t.id !== tid);
    });
    store.flushNow();
    expect(existsSync(damaged)).toBe(false);
    const unreadableRoot = join(root, "turns", "Unreadable");
    const folders = readdirSync(unreadableRoot).filter((f) => f.startsWith(`${tid} `));
    expect(folders).toHaveLength(1);
    expect(readFileSync(join(unreadableRoot, folders[0]!, `${tid}.json`), "utf8")).toBe(
      "this is not json {",
    );
  });

  it("moves archived chats into the cold store once and keeps a readable pre-split copy", () => {
    const root = freshRoot();
    const active = randomUUID();
    const archived = randomUUID();
    const archivedRow = { ...baseThread(archived, [msg("old", "user", "archived")]), isArchived: true };
    writeFileSync(join(root, "store.json"), monolith([baseThread(active, [msg("new", "user", "active")]), archivedRow]));
    const { store, result } = openStore(root);
    expect(result.data.threads.map((t) => t.id).sort()).toEqual([active, archived].sort());
    store.flushNow();

    const hot = JSON.parse(readFileSync(join(root, "store.json"), "utf8")) as {
      threads: { id: string }[];
      writeGeneration?: number;
    };
    const cold = JSON.parse(readFileSync(join(root, "store-cold.json"), "utf8")) as {
      threads: { id: string; isArchived?: boolean }[];
      writeGeneration?: number;
    };
    expect(hot.threads.map((t) => t.id)).toEqual([active]);
    expect(cold.threads.map((t) => t.id)).toEqual([archived]);
    expect(cold.threads[0]?.isArchived).toBe(true);
    expect(typeof hot.writeGeneration).toBe("number");
    expect(typeof cold.writeGeneration).toBe("number");
    expect("settings" in cold).toBe(false);
    expect("ui" in cold).toBe(false);
    expect("projects" in cold).toBe(false);

    const backups = readdirSync(root).filter((f) => f.startsWith("store-before-archive-split-"));
    expect(backups).toHaveLength(1);
    const copy = JSON.parse(readFileSync(join(root, backups[0]!), "utf8")) as {
      threads: { id: string }[];
    };
    expect(copy.threads.map((t) => t.id).sort()).toEqual([active, archived].sort());

    store.flushNow();
    expect(readdirSync(root).filter((f) => f.startsWith("store-before-archive-split-"))).toHaveLength(1);
  });

  it("reuses an identical pre-split copy after a crash before the first cold write", () => {
    const root = freshRoot();
    const active = randomUUID();
    const archived = randomUUID();
    const archivedRow = { ...baseThread(archived, [msg("old", "user", "archived")]), isArchived: true };
    const hotPath = join(root, "store.json");
    writeFileSync(hotPath, monolith([baseThread(active, [msg("new", "user", "active")]), archivedRow]));
    copyFileSync(hotPath, join(root, "store-before-archive-split-2026-01-01T00-00-00-000Z.json"));

    const { store } = openStore(root);
    store.flushNow();

    expect(readdirSync(root).filter((f) => f.startsWith("store-before-archive-split-"))).toHaveLength(1);
    const hot = JSON.parse(readFileSync(hotPath, "utf8")) as { threads: { id: string }[] };
    const cold = JSON.parse(readFileSync(join(root, "store-cold.json"), "utf8")) as {
      threads: { id: string }[];
    };
    expect(hot.threads.map((t) => t.id)).toEqual([active]);
    expect(cold.threads.map((t) => t.id)).toEqual([archived]);
  });

  it("archives and unarchives across the split without an upgrade copy on a fresh install", () => {
    const root = freshRoot();
    const tid = randomUUID();
    const { store } = openStore(root);
    store.update((d) => {
      d.threads.push(baseThread(tid, [msg("live", "user", "active")]) as never);
    });
    store.flushNow();
    expect(existsSync(join(root, "store-cold.json"))).toBe(false);

    store.update((d) => {
      d.threads[0]!.isArchived = true;
    });
    store.flushNow();
    let hot = JSON.parse(readFileSync(join(root, "store.json"), "utf8")) as { threads: { id: string }[] };
    let cold = JSON.parse(readFileSync(join(root, "store-cold.json"), "utf8")) as { threads: { id: string }[] };
    expect(hot.threads).toEqual([]);
    expect(cold.threads.map((t) => t.id)).toEqual([tid]);
    expect(readdirSync(root).filter((f) => f.startsWith("store-before-archive-split-"))).toEqual([]);

    store.update((d) => {
      d.threads[0]!.isArchived = false;
    });
    store.flushNow();
    hot = JSON.parse(readFileSync(join(root, "store.json"), "utf8")) as { threads: { id: string }[] };
    cold = JSON.parse(readFileSync(join(root, "store-cold.json"), "utf8")) as { threads: { id: string }[] };
    expect(hot.threads.map((t) => t.id)).toEqual([tid]);
    expect(cold.threads).toEqual([]);

    store.close();
    const reopened = openStore(root);
    expect(reopened.result.data.threads.map((t) => t.id)).toEqual([tid]);
    expect(reopened.result.data.threads[0]?.isArchived).not.toBe(true);
  });

  it("reopens cleanly when the selected thread lives only in the cold store", () => {
    const root = freshRoot();
    const archived = randomUUID();
    const { store } = openStore(root);
    store.update((d) => {
      d.threads.push({ ...baseThread(archived, [msg("a", "user")]), isArchived: true } as never);
      d.ui.selectedThreadId = archived;
    });
    store.flushNow();
    store.close();

    const hot = JSON.parse(readFileSync(join(root, "store.json"), "utf8")) as {
      threads: { id: string }[];
      ui: { selectedThreadId: string | null };
    };
    expect(hot.threads).toEqual([]);
    expect(hot.ui.selectedThreadId).toBe(archived);

    const reopened = openStore(root);
    expect(reopened.result.data.ui.selectedThreadId).toBe(archived);
    expect(reopened.result.data.threads.map((t) => t.id)).toEqual([archived]);
    expect(reopened.result.data.threads[0]?.isArchived).toBe(true);
  });

  it("does not rewrite the cold partition for an active-only save after restart", () => {
    const root = freshRoot();
    const active = randomUUID();
    const archived = randomUUID();
    const { store } = openStore(root);
    store.update((d) => {
      d.threads.push(baseThread(active, [msg("a", "user")]) as never);
      d.threads.push({ ...baseThread(archived, [msg("b", "user")]), isArchived: true } as never);
    });
    store.flushNow();
    store.close();
    const coldBefore = readFileSync(join(root, "store-cold.json"), "utf8");

    const reopened = openStore(root);
    reopened.store.update((d) => {
      d.threads.find((t) => t.id === active)!.title = "active rename";
    });
    reopened.store.flushNow();

    expect(readFileSync(join(root, "store-cold.json"), "utf8")).toBe(coldBefore);
  });

  it("keeps every thread indexed through a simultaneous archive and unarchive", () => {
    const root = freshRoot();
    const toCold = randomUUID();
    const toHot = randomUUID();
    const { store } = openStore(root);
    store.update((d) => {
      d.threads.push(baseThread(toCold, [msg("a", "user")]) as never);
      d.threads.push({ ...baseThread(toHot, [msg("b", "user")]), isArchived: true } as never);
    });
    store.flushNow();

    store.update((d) => {
      d.threads.find((t) => t.id === toCold)!.isArchived = true;
      d.threads.find((t) => t.id === toHot)!.isArchived = false;
    });
    store.flushNow();

    const hot = JSON.parse(readFileSync(join(root, "store.json"), "utf8")) as {
      threads: { id: string }[];
      hasColdPartition?: boolean;
    };
    const cold = JSON.parse(readFileSync(join(root, "store-cold.json"), "utf8")) as {
      threads: { id: string }[];
    };
    expect(hot.threads.map((t) => t.id)).toEqual([toHot]);
    expect(cold.threads.map((t) => t.id)).toEqual([toCold]);
    expect(hot.hasColdPartition).toBe(true);
    expect(store.state.threads.map((t) => t.id).sort()).toEqual([toCold, toHot].sort());
  });

  it("uses the newer partition generation when a crash duplicates a moved chat", () => {
    const root = freshRoot();
    const tid = randomUUID();
    const { store } = openStore(root);
    store.update((d) => {
      d.threads.push({ ...baseThread(tid, [msg("a", "user")]), isArchived: true } as never);
    });
    store.flushNow();
    store.close();

    const hotPath = join(root, "store.json");
    const coldPath = join(root, "store-cold.json");
    const hot = JSON.parse(readFileSync(hotPath, "utf8")) as {
      threads: unknown[];
      writeGeneration?: number;
    };
    const cold = JSON.parse(readFileSync(coldPath, "utf8")) as {
      threads: unknown[];
      writeGeneration?: number;
    };
    const archivedRow = cold.threads[0] as { isArchived?: boolean };
    hot.threads.push({ ...archivedRow, isArchived: false });
    hot.writeGeneration = (cold.writeGeneration ?? 1) - 1;
    writeFileSync(hotPath, JSON.stringify(hot, null, 2));

    const reopened = openStore(root);
    expect(reopened.result.data.threads).toHaveLength(1);
    expect(reopened.result.data.threads[0]?.id).toBe(tid);
    expect(reopened.result.data.threads[0]?.isArchived).toBe(true);
  });

  it("fails closed when an established cold partition disappears", () => {
    const root = freshRoot();
    const tid = randomUUID();
    const { store } = openStore(root);
    store.update((d) => {
      d.threads.push({ ...baseThread(tid, [msg("a", "user")]), isArchived: true } as never);
    });
    store.flushNow();
    store.close();
    unlinkSync(join(root, "store-cold.json"));

    expect(() => new Store(root).open()).toThrow(/cold store is missing/);
  });

  it("fails closed when the cold store is corrupt or the hot store is missing", () => {
    const corruptRoot = freshRoot();
    const tid = randomUUID();
    const { store } = openStore(corruptRoot);
    store.update((d) => {
      d.threads.push({ ...baseThread(tid, [msg("a", "user")]), isArchived: true } as never);
    });
    store.flushNow();
    store.close();
    const hotBefore = readFileSync(join(corruptRoot, "store.json"), "utf8");
    writeFileSync(join(corruptRoot, "store-cold.json"), "{not json");
    expect(() => new Store(corruptRoot).open()).toThrow(/cold store could not be read safely/);
    expect(readFileSync(join(corruptRoot, "store.json"), "utf8")).toBe(hotBefore);

    const missingHotRoot = freshRoot();
    const archived = randomUUID();
    const seeded = openStore(missingHotRoot);
    seeded.store.update((d) => {
      d.threads.push({ ...baseThread(archived, [msg("a", "user")]), isArchived: true } as never);
    });
    seeded.store.flushNow();
    seeded.store.close();
    unlinkSync(join(missingHotRoot, "store.json"));
    expect(() => new Store(missingHotRoot).open()).toThrow(/store head is missing/);
  });

  it("a missing segment reports honestly, then self-heals on next write", () => {
    const root = freshRoot();
    const tid = randomUUID();
    writeFileSync(
      join(root, "store.json"),
      JSON.stringify({
        schemaVersion: SCHEMA_VERSION,
        projects: [],
        threads: [baseThread(tid, [])],
        settings: { theme: "breeze", language: "en", alwaysAllow: [] },
        ui: { selectedThreadId: null },
        turnStorage: "segments",
      }),
    );
    const { store, result } = openStore(root);
    expect(result.segments?.missing).toEqual([tid]);
    store.update((d) => {
      d.threads[0]!.messages.push(msg("n1", "user", "healed") as never);
    });
    store.flushNow();
    expect(existsSync(join(root, "turns", `${tid}.json`))).toBe(true);
  });

  it("deleting a thread sweeps its segment; unrelated segments are protected", () => {
    const root = freshRoot();
    const keep = randomUUID();
    const gone = randomUUID();
    const { store } = openStore(root);
    store.update((d) => {
      d.threads.push(baseThread(keep, [msg("k", "user")]) as never);
      d.threads.push(baseThread(gone, [msg("g", "user")]) as never);
    });
    store.flushNow();
    expect(existsSync(join(root, "turns", `${gone}.json`))).toBe(true);
    store.update((d) => {
      d.threads = d.threads.filter((t) => t.id !== gone);
    });
    store.flushNow();
    expect(existsSync(join(root, "turns", `${gone}.json`))).toBe(false);
    expect(existsSync(join(root, "turns", `${keep}.json`))).toBe(true);
  });

  it("sets an orphaned unreadable segment aside instead of sweeping it", () => {
    const root = freshRoot();
    const id = randomUUID();
    const { store } = openStore(root);
    store.flushNow();
    writeFileSync(join(root, "turns", `${id}.json`), "{not-valid-json");
    store.flushNow();

    expect(existsSync(join(root, "turns", `${id}.json`))).toBe(false);
    const unreadableRoot = join(root, "turns", "Unreadable");
    const folders = readdirSync(unreadableRoot).filter((f) => f.startsWith(`${id} `));
    expect(folders).toHaveLength(1);
    expect(readFileSync(join(unreadableRoot, folders[0]!, `${id}.json`), "utf8")).toBe(
      "{not-valid-json",
    );
  });

  it("an unchanged thread's segment is not rewritten", () => {
    const root = freshRoot();
    const { store } = openStore(root);
    const a = randomUUID();
    const b = randomUUID();
    store.update((d) => {
      d.threads.push(baseThread(a, [msg("x", "user")]) as never);
      d.threads.push(baseThread(b, [msg("y", "user")]) as never);
    });
    store.flushNow();
    const aBefore = statSync(join(root, "turns", `${a}.json`)).mtimeMs;
    store.update((d) => {
      d.threads.find((t) => t.id === b)!.messages.push(msg("y2", "assistant", "more") as never);
    });
    store.flushNow();
    expect(statSync(join(root, "turns", `${a}.json`)).mtimeMs).toBe(aBefore);
    const segB = JSON.parse(readFileSync(join(root, "turns", `${b}.json`), "utf8")) as {
      messages: unknown[];
    };
    expect(segB.messages).toHaveLength(2);
  });

  it("a live persisted turn survives in the segment across restart", () => {
    const root = freshRoot();
    const tid = randomUUID();
    const turn = {
      id: randomUUID(),
      threadId: tid,
      status: "waiting-approval" as const,
      seq: 1,
      startedAt: 1700000000000,
      assistantMessageId: "am1",
      approval: {
        id: randomUUID(),
        turnId: "",
        providerKey: "codex",
        kind: "command",
        headline: "Run command",
        title: "Run command",
        symbol: "terminal",
        options: [{ id: "o1", role: "approve", scope: "once", title: "Allow once" }],
        status: "pending" as const,
      },
    };
    turn.approval.turnId = turn.id;
    const thread = { ...baseThread(tid, [msg("am1", "assistant")]), turn };
    (thread.messages as { turnId?: string }[])[0]!.turnId = turn.id;
    writeFileSync(join(root, "store.json"), monolith([thread]));
    const { result } = openStore(root);
    expect(result.data.threads[0]?.turn?.status).toBe("waiting-approval");
    const { store } = { store: stores.at(-1)! };
    store.flushNow();
    const seg = JSON.parse(readFileSync(join(root, "turns", `${tid}.json`), "utf8")) as {
      turn: { status: string; approval: { status: string } };
    };
    expect(seg.turn.status).toBe("waiting-approval");
    expect(seg.turn.approval.status).toBe("pending");
  });

  it("a corrupt head still preserves aside exactly once", () => {
    const root = freshRoot();
    writeFileSync(join(root, "store.json"), "{not json");
    const { result } = openStore(root);
    expect(result.recoveredFrom).toBeTruthy();
    expect(existsSync(result.recoveredFrom!)).toBe(true);
  });

  it("missing-head recovery preserves orphan segments across flushes and restarts", () => {
    const root = freshRoot();
    const tid = randomUUID();
    const turnsDir = join(root, "turns");
    mkdirSync(turnsDir, { recursive: true });
    const segPayload = JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      threadId: tid,
      messages: [msg("u1", "user", "orphaned but important")],
      turn: null,
    });
    writeFileSync(join(turnsDir, `${tid}.json`), segPayload);

    const { store: s1, result: r1 } = openStore(root);
    expect(r1.data.threads).toEqual([]);
    expect(r1.recoveredFrom).toBeTruthy();
    expect(existsSync(r1.recoveredFrom!)).toBe(true);
    const backupDirs = readdirSync(root).filter((f) => f.startsWith("turns.corrupt-"));
    expect(backupDirs).toHaveLength(1);
    expect(readFileSync(join(root, backupDirs[0]!, `${tid}.json`), "utf8")).toBe(segPayload);

    const newTid = randomUUID();
    s1.update((d) => {
      d.threads.push(baseThread(newTid, [msg("n1", "user", "fresh")]) as never);
    });
    s1.flushNow();
    s1.close();
    expect(existsSync(join(root, "turns", `${tid}.json`))).toBe(false);
    expect(existsSync(join(root, "turns", `${newTid}.json`))).toBe(true);

    const { store: s2, result: r2 } = openStore(root);
    expect(r2.recoveredFrom).toBeUndefined();
    expect(r2.data.threads.map((t) => t.id)).toEqual([newTid]);
    s2.flushNow();
    s2.close();

    expect(readFileSync(join(root, backupDirs[0]!, `${tid}.json`), "utf8")).toBe(segPayload);
  });

  it("corrupt-head recovery preserves existing turn segments across flushes and restarts", () => {
    const root = freshRoot();
    const tid = randomUUID();
    {
      const { store } = openStore(root);
      store.update((d) => {
        d.threads.push(
          baseThread(tid, [msg("u1", "user", "keep me"), msg("a1", "assistant", "important")]) as never,
        );
      });
      store.flushNow();
      store.close();
    }
    const segPath = join(root, "turns", `${tid}.json`);
    const originalSegBytes = readFileSync(segPath, "utf8");

    // Corrupt store.json (both invalid JSON and validation-failing unknown key).
    writeFileSync(join(root, "store.json"), "{not json");
    const { store: s1, result: r1 } = openStore(root);
    expect(r1.recoveredFrom).toBeTruthy();
    expect(existsSync(r1.recoveredFrom!)).toBe(true);
    // Flushing and closing after recovery must not delete the preserved turn segment.
    const newTid = randomUUID();
    s1.update((d) => {
      d.threads.push(baseThread(newTid, [msg("n1", "user", "fresh")]) as never);
    });
    s1.flushNow();
    s1.close();

    // A subsequent open + flush must also leave the preserved segments intact.
    const { store: s2, result: r2 } = openStore(root);
    expect(r2.recoveredFrom).toBeUndefined();
    expect(r2.data.threads.map((t) => t.id)).toEqual([newTid]);
    s2.flushNow();
    s2.close();

    const backupDirs = readdirSync(root).filter((f) => f.startsWith("turns.corrupt-"));
    expect(backupDirs.length).toBe(1);
    const preservedPath = join(root, backupDirs[0]!, `${tid}.json`);
    expect(existsSync(preservedPath)).toBe(true);
    expect(readFileSync(preservedPath, "utf8")).toBe(originalSegBytes);
    expect(existsSync(join(root, "turns", `${newTid}.json`))).toBe(true);
  });

  it("preserves turn segments across CorruptStoreError recovery, flushes, and restarts", () => {
    const root = freshRoot();
    const tid = randomUUID();
    {
      const { store } = openStore(root);
      store.update((d) => {
        d.threads.push(baseThread(tid, [msg("u1", "user", "saved turn")]) as never);
      });
      store.flushNow();
      store.close();
    }
    const segBytes = readFileSync(join(root, "turns", `${tid}.json`), "utf8");
    const head = JSON.parse(readFileSync(join(root, "store.json"), "utf8")) as {
      settings: Record<string, unknown>;
    };
    head.settings.bogusUnknownKey = true;
    writeFileSync(join(root, "store.json"), JSON.stringify(head));

    const { store: s1, result: r1 } = openStore(root);
    expect(r1.recoveredFrom).toBeTruthy();
    expect(existsSync(r1.recoveredFrom!)).toBe(true);
    const newTid = randomUUID();
    s1.update((d) => {
      d.threads.push(baseThread(newTid, [msg("n1", "user", "after corrupt key")]) as never);
    });
    s1.flushNow();
    s1.close();

    // Reopen and flush again as a normal post-recovery launch: preserved segments must stay intact.
    const { store: s2, result: r2 } = openStore(root);
    expect(r2.recoveredFrom).toBeUndefined();
    expect(r2.data.threads.map((t) => t.id)).toEqual([newTid]);
    s2.flushNow();
    s2.close();

    const backupDirs = readdirSync(root).filter((f) => f.startsWith("turns.corrupt-"));
    expect(backupDirs.length).toBe(1);
    expect(readFileSync(join(root, backupDirs[0]!, `${tid}.json`), "utf8")).toBe(segBytes);
    expect(existsSync(join(root, "turns", `${newTid}.json`))).toBe(true);
  });

  it("handles turns.corrupt-* backup name collisions across flushes and restarts", () => {
    const root = freshRoot();
    const tid = randomUUID();
    {
      const { store } = openStore(root);
      store.update((d) => {
        d.threads.push(baseThread(tid, [msg("u1", "user", "collision turn")]) as never);
      });
      store.flushNow();
      store.close();
    }
    const segBytes = readFileSync(join(root, "turns", `${tid}.json`), "utf8");
    const fixedIso = "2026-11-26T00:00:00.000Z";
    const stamp = fixedIso.replace(/[:.]/g, "-");
    const existingBackupDir = join(root, `turns.corrupt-${stamp}`);
    mkdirSync(existingBackupDir, { recursive: true });
    writeFileSync(join(existingBackupDir, "sentinel.txt"), "existing-backup");

    const head = JSON.parse(readFileSync(join(root, "store.json"), "utf8")) as {
      settings: Record<string, unknown>;
    };
    head.settings.bogusUnknownKey = true;
    writeFileSync(join(root, "store.json"), JSON.stringify(head));

    const isoSpy = vi.spyOn(Date.prototype, "toISOString").mockReturnValue(fixedIso);
    let r1: ReturnType<Store["open"]>;
    let s1: Store;
    try {
      ({ store: s1, result: r1 } = openStore(root));
    } finally {
      isoSpy.mockRestore();
    }
    expect(r1.recoveredFrom).toBeTruthy();
    const newTid = randomUUID();
    s1.update((d) => {
      d.threads.push(baseThread(newTid, [msg("n1", "user", "post collision")]) as never);
    });
    s1.flushNow();
    s1.close();

    const { store: s2, result: r2 } = openStore(root);
    expect(r2.recoveredFrom).toBeUndefined();
    expect(r2.data.threads.map((t) => t.id)).toEqual([newTid]);
    s2.flushNow();
    s2.close();

    const backupDirs = readdirSync(root).filter((f) => f.startsWith(`turns.corrupt-${stamp}`));
    expect(backupDirs.length).toBe(2);
    const suffixedDir = backupDirs.find((d) => d !== `turns.corrupt-${stamp}`);
    expect(suffixedDir).toMatch(new RegExp(`^turns\\.corrupt-${stamp}-[0-9a-f]{8}$`));
    expect(readFileSync(join(existingBackupDir, "sentinel.txt"), "utf8")).toBe("existing-backup");
    expect(readFileSync(join(root, suffixedDir!, `${tid}.json`), "utf8")).toBe(segBytes);
    expect(existsSync(join(root, "turns", `${newTid}.json`))).toBe(true);
  });
});
