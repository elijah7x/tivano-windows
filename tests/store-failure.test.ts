// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-10-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Injected-failure persistence tests: a corrupt file whose backup rename
// fails must fail CLOSED (original bytes untouched, no empty overwrite); a
// failed flush keeps the lock and the previous file contents.

import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
  renameSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Store } from "../src/main/store";
import { emptyStore } from "../src/main/store";

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    copyFileSync: vi.fn(real.copyFileSync),
    writeFileSync: vi.fn(real.writeFileSync),
    renameSync: vi.fn(real.renameSync),
    readdirSync: vi.fn(real.readdirSync),
  };
});

const dirs: string[] = [];
function fresh(): string {
  const d = mkdtempSync(join(tmpdir(), "tivano-store-fail-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  vi.restoreAllMocks();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("injected failures", () => {
  it("backup rename failure fails closed — evidence bytes stay intact", () => {
    const root = fresh();
    const corrupt = "{ not json !!!";
    writeFileSync(join(root, "store.json"), corrupt);

    // With no turns/ directory present, the corrupt-file preservation rename
    // is the FIRST renameSync the store performs — inject the failure there only.
    vi.mocked(renameSync).mockImplementationOnce(() => {
      throw new Error("EPERM injected");
    });

    const s = new Store(root);
    expect(() => s.open()).toThrow(/preserved aside|refusing/i);
    // Original evidence untouched, no empty store materialized, no lock held.
    expect(readFileSync(join(root, "store.json"), "utf8")).toBe(corrupt);
    expect(s.recoveredFrom).toBeUndefined();
    s.close();
    expect(readFileSync(join(root, "store.json"), "utf8")).toBe(corrupt);
    expect(existsSync(join(root, "store.lock"))).toBe(false);
  });

  it("restores preserved segments when the corrupt-head rename then fails", async () => {
    const realFs = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(copyFileSync).mockImplementation(realFs.copyFileSync);
    vi.mocked(writeFileSync).mockImplementation(realFs.writeFileSync);
    vi.mocked(renameSync).mockImplementation(realFs.renameSync);
    vi.mocked(readdirSync).mockImplementation(realFs.readdirSync);

    const root = fresh();
    const tid = "33333333-3333-4333-8333-333333333333";
    const turnsDir = join(root, "turns");
    mkdirSync(turnsDir, { recursive: true });
    const segPayload = JSON.stringify({
      schemaVersion: 1,
      threadId: tid,
      messages: [{ id: "m1", role: "user", content: "restore me", status: "done", ts: 1 }],
      turn: null,
    });
    const corrupt = "{ not json !!!";
    writeFileSync(join(turnsDir, `${tid}.json`), segPayload);
    writeFileSync(join(root, "store.json"), corrupt);

    // 1st renameSync: turns -> turns.corrupt-* (succeeds)
    // 2nd renameSync: store.json -> store.corrupt-*.json (fails)
    // 3rd renameSync: rollback turns.corrupt-* -> turns (succeeds)
    let renameCalls = 0;
    vi.mocked(renameSync).mockImplementation((from, to) => {
      renameCalls++;
      if (renameCalls === 2) {
        throw new Error("EPERM injected head rename");
      }
      return realFs.renameSync(from, to);
    });

    const s = new Store(root);
    try {
      expect(() => s.open()).toThrow(/preserved aside|refusing/i);
      expect(readFileSync(join(root, "store.json"), "utf8")).toBe(corrupt);
      expect(readFileSync(join(turnsDir, `${tid}.json`), "utf8")).toBe(segPayload);
      expect(readdirSync(root).filter((f) => f.startsWith("turns.corrupt-"))).toHaveLength(0);
      expect(existsSync(join(root, "store.lock"))).toBe(false);
    } finally {
      vi.mocked(renameSync).mockImplementation(realFs.renameSync);
      s.close();
    }
  });

  it("restores backup-staged segments when the corrupt-head rename fails", async () => {
    const realFs = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(copyFileSync).mockImplementation(realFs.copyFileSync);
    vi.mocked(writeFileSync).mockImplementation(realFs.writeFileSync);
    vi.mocked(renameSync).mockImplementation(realFs.renameSync);
    vi.mocked(readdirSync).mockImplementation(realFs.readdirSync);

    const root = fresh();
    const tid = "44444444-4444-4444-8444-444444444444";
    const turnsDir = join(root, "turns");
    mkdirSync(turnsDir, { recursive: true });
    const segPayload = JSON.stringify({
      schemaVersion: 1,
      threadId: tid,
      messages: [{ id: "m1", role: "user", content: "restore fallback", status: "done", ts: 1 }],
      turn: null,
    });
    const corrupt = "{ not json !!!";
    writeFileSync(join(turnsDir, `${tid}.json`), segPayload);
    writeFileSync(join(root, "store.json"), corrupt);

    // 1st renameSync: turns -> turns.corrupt-* (fails)
    // 2nd renameSync: turns/<tid>.json -> backup staging (succeeds)
    // 3rd renameSync: store.json -> store.corrupt-*.json (fails)
    // 4th renameSync: rollback backup staging -> original segment (succeeds)
    let renameCalls = 0;
    vi.mocked(renameSync).mockImplementation((from, to) => {
      renameCalls++;
      if (renameCalls === 1 || renameCalls === 3) {
        throw new Error(renameCalls === 1 ? "EBUSY injected directory move" : "EPERM injected head rename");
      }
      return realFs.renameSync(from, to);
    });

    const s = new Store(root);
    try {
      expect(() => s.open()).toThrow(/preserved aside|refusing/i);
      expect(readFileSync(join(root, "store.json"), "utf8")).toBe(corrupt);
      expect(readFileSync(join(turnsDir, `${tid}.json`), "utf8")).toBe(segPayload);
      expect(readdirSync(turnsDir)).toEqual([`${tid}.json`]);
      expect(existsSync(join(root, "store.lock"))).toBe(false);
    } finally {
      vi.mocked(renameSync).mockImplementation(realFs.renameSync);
      s.close();
    }
  });

  it("preserves per-file fallback renames across flushes and restarts", async () => {
    const realFs = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(copyFileSync).mockImplementation(realFs.copyFileSync);
    vi.mocked(writeFileSync).mockImplementation(realFs.writeFileSync);
    vi.mocked(renameSync).mockImplementation(realFs.renameSync);
    vi.mocked(readdirSync).mockImplementation(realFs.readdirSync);

    const root = fresh();
    const tid = "66666666-6666-4666-8666-666666666666";
    const turnsDir = join(root, "turns");
    mkdirSync(turnsDir, { recursive: true });
    const segPayload = JSON.stringify({
      schemaVersion: 1,
      threadId: tid,
      messages: [{ id: "m1", role: "user", content: "fallback rename survives", status: "done", ts: 1 }],
      turn: null,
    });
    writeFileSync(join(turnsDir, `${tid}.json`), segPayload);
    writeFileSync(join(root, "store.json"), "{ corrupt json");

    // 1st renameSync: turns -> turns.corrupt-* (fails)
    // 2nd renameSync: turns/<tid>.json -> backup staging (succeeds)
    // 3rd renameSync: store.json -> store.corrupt-*.json (succeeds)
    let renameCalls = 0;
    vi.mocked(renameSync).mockImplementation((from, to) => {
      renameCalls++;
      if (renameCalls === 1) throw new Error("EBUSY injected directory move");
      return realFs.renameSync(from, to);
    });

    const s1 = new Store(root);
    let r1!: ReturnType<Store["open"]>;
    try {
      r1 = s1.open();
    } finally {
      vi.mocked(renameSync).mockImplementation(realFs.renameSync);
    }
    expect(r1.data.threads).toEqual([]);
    expect(r1.recoveredFrom).toBeTruthy();
    expect(renameCalls).toBe(3);

    const backupDirs = readdirSync(root).filter((f) => f.startsWith("turns.corrupt-"));
    expect(backupDirs).toHaveLength(1);
    const backupPath = join(root, backupDirs[0]!, `${tid}.json`);
    expect(readFileSync(backupPath, "utf8")).toBe(segPayload);
    expect(existsSync(join(turnsDir, `${tid}.json`))).toBe(false);

    // Flushing and closing the recovered empty store must not touch the durable backup.
    s1.flushNow();
    s1.close();
    expect(readFileSync(backupPath, "utf8")).toBe(segPayload);

    // A normal post-recovery launch and flush must leave the preserved bytes intact.
    const s2 = new Store(root);
    s2.open();
    s2.flushNow();
    s2.close();
    expect(readFileSync(backupPath, "utf8")).toBe(segPayload);
  });

  it("fails closed when turn entries cannot be read during corrupt-head recovery", async () => {
    const realFs = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(copyFileSync).mockImplementation(realFs.copyFileSync);
    vi.mocked(writeFileSync).mockImplementation(realFs.writeFileSync);
    vi.mocked(renameSync).mockImplementation(realFs.renameSync);
    vi.mocked(readdirSync).mockImplementation(realFs.readdirSync);

    const root = fresh();
    const tid = "77777777-7777-4777-8777-777777777777";
    const turnsDir = join(root, "turns");
    mkdirSync(turnsDir, { recursive: true });
    const segPayload = JSON.stringify({
      schemaVersion: 1,
      threadId: tid,
      messages: [{ id: "m1", role: "user", content: "unreadable turns", status: "done", ts: 1 }],
      turn: null,
    });
    const corruptHead = "{ corrupt json";
    writeFileSync(join(turnsDir, `${tid}.json`), segPayload);
    writeFileSync(join(root, "store.json"), corruptHead);

    vi.mocked(readdirSync).mockImplementationOnce(() => {
      throw new Error("EACCES injected readdir");
    });

    const s = new Store(root);
    try {
      expect(() => s.open()).toThrow(
        /corrupt store turn segments could not be preserved aside \(EACCES injected readdir\)/i,
      );
      expect(readFileSync(join(root, "store.json"), "utf8")).toBe(corruptHead);
      expect(readFileSync(join(turnsDir, `${tid}.json`), "utf8")).toBe(segPayload);
      expect(realFs.readdirSync(root).filter((f) => f.startsWith("turns.corrupt-"))).toHaveLength(0);
      expect(existsSync(join(root, "store.lock"))).toBe(false);
    } finally {
      vi.mocked(readdirSync).mockImplementation(realFs.readdirSync);
      s.close();
    }
  });

  it("fails closed when the turns path is not a physical directory", async () => {
    const realFs = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(copyFileSync).mockImplementation(realFs.copyFileSync);
    vi.mocked(writeFileSync).mockImplementation(realFs.writeFileSync);
    vi.mocked(renameSync).mockImplementation(realFs.renameSync);
    vi.mocked(readdirSync).mockImplementation(realFs.readdirSync);

    const root = fresh();
    const turnsPath = join(root, "turns");
    const turnsBytes = "regular file, not a directory";
    const corruptHead = "{ corrupt json";
    writeFileSync(turnsPath, turnsBytes);
    writeFileSync(join(root, "store.json"), corruptHead);

    const s = new Store(root);
    try {
      expect(() => s.open()).toThrow(
        /corrupt store turn segments could not be preserved aside \(turns path is not a physical directory/i,
      );
      expect(readFileSync(join(root, "store.json"), "utf8")).toBe(corruptHead);
      expect(readFileSync(turnsPath, "utf8")).toBe(turnsBytes);
      expect(realFs.readdirSync(root).filter((f) => f.startsWith("turns.corrupt-"))).toHaveLength(0);
      expect(existsSync(join(root, "store.lock"))).toBe(false);
    } finally {
      s.close();
    }
  });

  it("rolls back earlier fallback segment moves when a later segment cannot be preserved", async () => {
    const realFs = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(copyFileSync).mockImplementation(realFs.copyFileSync);
    vi.mocked(writeFileSync).mockImplementation(realFs.writeFileSync);
    vi.mocked(renameSync).mockImplementation(realFs.renameSync);
    vi.mocked(readdirSync).mockImplementation(realFs.readdirSync);

    const root = fresh();
    const s = new Store(root);
    const first = "88888888-8888-4888-8888-888888888888";
    const second = "99999999-9999-4999-8999-999999999999";
    const turnsDir = join(s.root, "turns");
    mkdirSync(turnsDir, { recursive: true });
    const firstPayload = JSON.stringify({
      schemaVersion: 1,
      threadId: first,
      messages: [{ id: "m1", role: "user", content: "first rollback", status: "done", ts: 1 }],
      turn: null,
    });
    const secondPayload = JSON.stringify({
      schemaVersion: 1,
      threadId: second,
      messages: [{ id: "m2", role: "user", content: "second rollback", status: "done", ts: 1 }],
      turn: null,
    });
    const corruptHead = "{ corrupt json";
    writeFileSync(join(turnsDir, `${first}.json`), firstPayload);
    writeFileSync(join(turnsDir, `${second}.json`), secondPayload);
    writeFileSync(join(root, "store.json"), corruptHead);

    // The whole-directory move fails. Whichever segment the filesystem returns
    // first moves aside, then the second per-file move and its copy fallback
    // both fail, forcing rollback of the first move before the head is touched.
    let fallbackRenameAttempts = 0;
    vi.mocked(renameSync).mockImplementation((from, to) => {
      const src = String(from);
      if (src === turnsDir) throw new Error("EBUSY injected directory move");
      if (src.startsWith(`${turnsDir}${sep}`) && src.endsWith(".json")) {
        fallbackRenameAttempts++;
        if (fallbackRenameAttempts === 2) throw new Error("EPERM injected segment move");
      }
      return realFs.renameSync(from, to);
    });
    let copyAttempts = 0;
    vi.mocked(copyFileSync).mockImplementation((src, dest, mode) => {
      copyAttempts++;
      if (copyAttempts === 1) throw new Error("EACCES injected copy");
      return realFs.copyFileSync(src, dest, mode);
    });

    try {
      expect(() => s.open()).toThrow(/turn segments could not be preserved aside/i);
      expect(fallbackRenameAttempts).toBe(2);
      expect(copyAttempts).toBe(1);
      expect(readFileSync(join(root, "store.json"), "utf8")).toBe(corruptHead);
      expect(readFileSync(join(turnsDir, `${first}.json`), "utf8")).toBe(firstPayload);
      expect(readFileSync(join(turnsDir, `${second}.json`), "utf8")).toBe(secondPayload);
      expect(existsSync(join(root, "store.lock"))).toBe(false);
    } finally {
      vi.mocked(renameSync).mockImplementation(realFs.renameSync);
      vi.mocked(copyFileSync).mockImplementation(realFs.copyFileSync);
      s.close();
    }
  });

  it("a failed flush keeps the lock and the original file", () => {
    const root = fresh();
    const seed = emptyStore();
    writeFileSync(join(root, "store.json"), JSON.stringify(seed));

    const s = new Store(root);
    s.open();
    s.update((d) => {
      d.settings.theme = "nord";
    });
    // Next writeFileSync call is the temp-file write inside atomicWrite.
    vi.mocked(writeFileSync).mockImplementationOnce(() => {
      throw new Error("ENOSPC injected");
    });
    expect(() => s.flushNow()).toThrow(/ENOSPC/);
    expect(s.lastWriteError).toContain("ENOSPC");

    // Lock still held — a second opener still cannot write.
    const second = new Store(root);
    expect(() => second.open()).toThrow(/lock/i);
    second.close();
    // Original document untouched by the failed flush.
    const stored = JSON.parse(readFileSync(join(root, "store.json"), "utf8")) as {
      settings: { theme: string };
    };
    expect(stored.settings.theme).toBe("breeze");

    // Once the fault clears the pending state flushes cleanly.
    s.flushNow();
    const after = JSON.parse(readFileSync(join(root, "store.json"), "utf8")) as {
      settings: { theme: string };
    };
    expect(after.settings.theme).toBe("nord");
    s.close();
  });

  it("close() with a failing final flush throws, keeps ownership, and retries", () => {
    const root = fresh();
    const s = new Store(root);
    s.open();
    s.update((d) => {
      d.settings.theme = "nord";
    });

    vi.mocked(writeFileSync).mockImplementationOnce(() => {
      throw new Error("ENOSPC injected");
    });
    expect(() => s.close()).toThrow(/ENOSPC/);
    // Ownership and the lock survive: nothing was dropped on the floor.
    expect(s.ownsWrites).toBe(true);
    expect(existsSync(join(root, "store.lock"))).toBe(true);

    const second = new Store(root);
    expect(() => second.open()).toThrow(/lock/i);
    second.close();

    // Fault cleared: the SAME pending state is now flushed, then closed.
    expect(() => s.close()).not.toThrow();
    const stored = JSON.parse(readFileSync(join(root, "store.json"), "utf8")) as {
      settings: { theme: string };
    };
    expect(stored.settings.theme).toBe("nord");
    expect(s.ownsWrites).toBe(false);
    // Idempotent after success.
    expect(() => s.close()).not.toThrow();
  });

  it("a failed release keeps write ownership until a successful retry", () => {
    const root = fresh();
    const s = new Store(root);
    s.open();
    const original = vi.mocked(writeFileSync).getMockImplementation()!;
    vi.mocked(writeFileSync).mockImplementation(((p: unknown, ...args: unknown[]) => {
      if (typeof p === "string" && p.endsWith(join("store.lock.guard", "owner")))
        throw new Error("ENOSPC releasing lock");
      return (original as (...a: unknown[]) => unknown)(p, ...args);
    }) as typeof writeFileSync);
    expect(() => s.close()).toThrow(/ENOSPC/);
    expect(s.ownsWrites).toBe(true);
    vi.mocked(writeFileSync).mockImplementation(original);
    s.update((d) => { d.settings.theme = "nord"; });
    s.close();
    expect(JSON.parse(readFileSync(join(root, "store.json"), "utf8")).settings.theme).toBe("nord");
    expect(existsSync(join(root, "store.lock"))).toBe(false);
  });

  it("a failed lock-init write leaves no lock file and surfaces the real error", () => {
    const root = fresh();
    const realWrite = vi.mocked(writeFileSync).getMockImplementation()!;
    // The fd-write of lock contents is the only writeFileSync call that
    // receives a numeric path.
    vi.mocked(writeFileSync).mockImplementation(((p: unknown, data: unknown, opts?: unknown) => {
      if (typeof p === "number") throw new Error("ENOSPC lock init");
      return (realWrite as (...a: unknown[]) => unknown)(p, data, opts);
    }) as typeof writeFileSync);

    const s = new Store(root);
    expect(() => s.open()).toThrow(/ENOSPC lock init/);
    expect(existsSync(join(root, "store.lock"))).toBe(false);
    s.close();
  });

  it("update() never surfaces a write failure — head start sees none (P1-19)", () => {
    // restoreAllMocks only restores vi.spyOn spies — the previous test's
    // standing mockImplementation on this module vi.fn leaks otherwise.
    vi.resetAllMocks();
    const root = fresh();
    const s = new Store(root);
    s.open();
    // Pins the invariant the Hydra spawn path relies on: store.update
    // only mutates and schedules; the deferred flush swallows a write
    // failure into lastWriteError, so no thrown store failure can occur
    // at head start by construction. The only throwing write path is
    // the explicit flushNow/close one.
    vi.useFakeTimers();
    try {
      vi.mocked(writeFileSync).mockImplementationOnce(() => {
        throw new Error("ENOSPC injected");
      });
      expect(() =>
        s.update((d) => {
          d.settings.theme = "nord";
        }),
      ).not.toThrow();
      vi.advanceTimersByTime(200);
    } finally {
      vi.useRealTimers();
    }
    expect(s.lastWriteError).toContain("ENOSPC");
    vi.mocked(writeFileSync).mockImplementationOnce(() => {
      throw new Error("ENOSPC injected");
    });
    expect(() => s.flushNow()).toThrow(/ENOSPC/);
    s.close();
  });

  it("copies stubborn segments to durable turns.corrupt-* backup when renames fail", async () => {
    const realFs = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(copyFileSync).mockImplementation(realFs.copyFileSync);
    vi.mocked(writeFileSync).mockImplementation(realFs.writeFileSync);
    vi.mocked(renameSync).mockImplementation(realFs.renameSync);
    vi.mocked(readdirSync).mockImplementation(realFs.readdirSync);

    const root = fresh();
    const tid = "11111111-1111-4111-8111-111111111111";
    const turnsDir = join(root, "turns");
    mkdirSync(turnsDir, { recursive: true });
    const segPayload = JSON.stringify({
      schemaVersion: 1,
      threadId: tid,
      messages: [{ id: "m1", role: "user", content: "preserve across restarts", status: "done", ts: 1 }],
      turn: null,
    });
    writeFileSync(join(turnsDir, `${tid}.json`), segPayload);
    writeFileSync(join(root, "store.json"), "{ corrupt json");

    // 1st renameSync: turns -> turns.corrupt-* (fails)
    // 2nd renameSync: turns/<tid>.json -> turns.corrupt-*/<tid>.json (fails)
    // copyFileSync then preserves the stubborn bytes and the head rename succeeds.
    let renameCalls = 0;
    vi.mocked(renameSync).mockImplementation((from, to) => {
      renameCalls++;
      if (renameCalls === 1 || renameCalls === 2) {
        throw new Error("EBUSY injected");
      }
      return realFs.renameSync(from, to);
    });

    const s1 = new Store(root);
    const r1 = s1.open();
    expect(r1.recoveredFrom).toBeTruthy();
    vi.mocked(renameSync).mockImplementation(realFs.renameSync);
    s1.flushNow();
    s1.close();

    // Reopen and flush again as a normal post-recovery launch: the durable
    // turns.corrupt-* copy must still survive.
    const s2 = new Store(root);
    s2.open();
    s2.flushNow();
    s2.close();

    const backupDirs = readdirSync(root).filter((f) => f.startsWith("turns.corrupt-"));
    expect(backupDirs.length).toBe(1);
    expect(readFileSync(join(root, backupDirs[0]!, `${tid}.json`), "utf8")).toBe(segPayload);
  });

  it("missing-head fallback copies stubborn orphan segments before the first flush", async () => {
    const realFs = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(copyFileSync).mockImplementation(realFs.copyFileSync);
    vi.mocked(writeFileSync).mockImplementation(realFs.writeFileSync);
    vi.mocked(renameSync).mockImplementation(realFs.renameSync);
    vi.mocked(readdirSync).mockImplementation(realFs.readdirSync);

    const root = fresh();
    const tid = "55555555-5555-4555-8555-555555555555";
    const turnsDir = join(root, "turns");
    mkdirSync(turnsDir, { recursive: true });
    const segPayload = JSON.stringify({
      schemaVersion: 1,
      threadId: tid,
      messages: [{ id: "m1", role: "user", content: "orphan fallback", status: "done", ts: 1 }],
      turn: null,
    });
    writeFileSync(join(turnsDir, `${tid}.json`), segPayload);

    // 1st renameSync: turns -> turns.corrupt-* (fails)
    // 2nd renameSync: turns/<tid>.json -> turns.corrupt-*/<tid>.json (fails)
    // copyFileSync still preserves the bytes before the first empty-head flush.
    let renameCalls = 0;
    vi.mocked(renameSync).mockImplementation((from, to) => {
      renameCalls++;
      if (renameCalls === 1 || renameCalls === 2) {
        throw new Error("EBUSY injected");
      }
      return realFs.renameSync(from, to);
    });

    const s1 = new Store(root);
    const r1 = s1.open();
    expect(r1.recoveredFrom).toBeTruthy();
    vi.mocked(renameSync).mockImplementation(realFs.renameSync);
    s1.flushNow();
    s1.close();

    const backupDirs = readdirSync(root).filter((f) => f.startsWith("turns.corrupt-"));
    expect(backupDirs).toHaveLength(1);
    expect(r1.recoveredFrom).toBe(join(s1.root, backupDirs[0]!));
    expect(readFileSync(join(root, backupDirs[0]!, `${tid}.json`), "utf8")).toBe(segPayload);
    expect(existsSync(join(turnsDir, `${tid}.json`))).toBe(false);

    const s2 = new Store(root);
    s2.open();
    s2.flushNow();
    s2.close();
    expect(readFileSync(join(root, backupDirs[0]!, `${tid}.json`), "utf8")).toBe(segPayload);
  });

  it("missing-head recovery fails closed when an orphan segment cannot be preserved", async () => {
    const realFs = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(copyFileSync).mockImplementation(realFs.copyFileSync);
    vi.mocked(writeFileSync).mockImplementation(realFs.writeFileSync);
    vi.mocked(renameSync).mockImplementation(realFs.renameSync);
    vi.mocked(readdirSync).mockImplementation(realFs.readdirSync);

    const root = fresh();
    const tid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const turnsDir = join(root, "turns");
    mkdirSync(turnsDir, { recursive: true });
    const segPayload = JSON.stringify({
      schemaVersion: 1,
      threadId: tid,
      messages: [{ id: "m1", role: "user", content: "missing-head orphan", status: "done", ts: 1 }],
      turn: null,
    });
    writeFileSync(join(turnsDir, `${tid}.json`), segPayload);

    // Both fallback moves fail and the copy fallback cannot preserve the
    // orphan either. The missing head must not be replaced by an empty store.
    let renameCalls = 0;
    vi.mocked(renameSync).mockImplementation((from, to) => {
      renameCalls++;
      if (renameCalls === 1 || renameCalls === 2) {
        throw new Error("EBUSY injected");
      }
      return realFs.renameSync(from, to);
    });
    vi.mocked(copyFileSync).mockImplementationOnce(() => {
      throw new Error("EACCES injected");
    });

    const s = new Store(root);
    try {
      expect(() => s.open()).toThrow(/store head is missing and turn segments could not be preserved aside/i);
      expect(existsSync(join(root, "store.json"))).toBe(false);
      expect(readFileSync(join(turnsDir, `${tid}.json`), "utf8")).toBe(segPayload);
      expect(existsSync(join(root, "store.lock"))).toBe(false);
    } finally {
      vi.mocked(renameSync).mockImplementation(realFs.renameSync);
      vi.mocked(copyFileSync).mockImplementation(realFs.copyFileSync);
      s.close();
    }
  });

  it("fails closed before touching store.json if segment backup also fails", async () => {
    const realFs = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(copyFileSync).mockImplementation(realFs.copyFileSync);
    vi.mocked(writeFileSync).mockImplementation(realFs.writeFileSync);
    vi.mocked(renameSync).mockImplementation(realFs.renameSync);
    vi.mocked(readdirSync).mockImplementation(realFs.readdirSync);

    const root = fresh();
    const tid = "22222222-2222-4222-8222-222222222222";
    const turnsDir = join(root, "turns");
    mkdirSync(turnsDir, { recursive: true });
    const segPayload = JSON.stringify({
      schemaVersion: 1,
      threadId: tid,
      messages: [{ id: "m1", role: "user", content: "must not lose", status: "done", ts: 1 }],
      turn: null,
    });
    const corruptHead = "{ corrupt json";
    writeFileSync(join(turnsDir, `${tid}.json`), segPayload);
    writeFileSync(join(root, "store.json"), corruptHead);

    // Both the whole-directory move and the per-file backup move fail before
    // the head is touched; the injected copy failure then proves open() fails
    // closed with the original head and segment still paired.
    let renameCalls = 0;
    vi.mocked(renameSync).mockImplementation((from, to) => {
      renameCalls++;
      if (renameCalls === 1 || renameCalls === 2) {
        throw new Error("EBUSY injected");
      }
      return realFs.renameSync(from, to);
    });
    vi.mocked(copyFileSync).mockImplementationOnce(() => {
      throw new Error("EACCES injected");
    });

    const s = new Store(root);
    try {
      expect(() => s.open()).toThrow(/turn segments could not be preserved aside/i);
      expect(readFileSync(join(root, "store.json"), "utf8")).toBe(corruptHead);
      expect(readFileSync(join(turnsDir, `${tid}.json`), "utf8")).toBe(segPayload);
      expect(existsSync(join(root, "store.lock"))).toBe(false);
    } finally {
      vi.mocked(renameSync).mockImplementation(realFs.renameSync);
      vi.mocked(copyFileSync).mockImplementation(realFs.copyFileSync);
      s.close();
    }
  });
});
