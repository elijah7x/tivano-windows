// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-10-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// boundedClose coverage: close never resolving, close rejecting late,
// close resolving but the process not yet exited, and already-exited —
// plus the owned-handle kill path when nothing cooperates.

import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
// @ts-expect-error — plain .mjs module without types
import { awaitExit, boundedClose, collectOwnedProcessTreeRows, killOwnedProcessTree, registerCloseLedger } from "../scripts/closeBound.mjs";

/** Minimal ChildProcess-shaped fake owned by the test. */
function fakeProc() {
  const p = new EventEmitter() as EventEmitter & {
    exitCode: number | null;
    signalCode: string | null;
    kill: (sig?: string) => boolean;
    killed: string[];
  };
  p.exitCode = null;
  p.signalCode = null;
  p.killed = [];
  p.kill = (sig = "SIGTERM") => {
    p.killed.push(sig);
    return true;
  };
  return p;
}

function fakeApp(impl: () => Promise<void>) {
  return { close: impl };
}

describe("boundedClose", () => {
  it("close resolves and the process already exited", async () => {
    const proc = fakeProc();
    proc.exitCode = 0;
    const r = await boundedClose(fakeApp(() => Promise.resolve()), proc, {
      closeMs: 200,
      exitMs: 100,
      killWaitMs: 50,
    });
    expect(r.outcome).toBe("resolved");
    expect(r.exited).toBe(true);
    expect(r.killed).toBe(false);
  });

  it("close never resolving → timeout outcome, then owned-handle kill", async () => {
    const proc = fakeProc();
    proc.kill = (sig = "SIGTERM") => {
      proc.killed.push(sig);
      proc.exitCode = null;
      proc.signalCode = "SIGKILL";
      proc.emit("exit");
      return true;
    };
    const r = await boundedClose(
      fakeApp(() => new Promise<void>(() => {})), // never settles
      proc,
      { closeMs: 60, exitMs: 200, killWaitMs: 500 },
    );
    expect(r.outcome).toBe("timeout");
    expect(r.killed).toBe(true);
    expect(r.exited).toBe(true);
  });

  it("close rejects LATE — outcome recorded, no unhandled rejection", async () => {
    const proc = fakeProc();
    proc.exitCode = 0;
    const r = await boundedClose(
      fakeApp(
        () => new Promise<void>((_, rej) => setTimeout(() => rej(new Error("nope")), 30)),
      ),
      proc,
      { closeMs: 500, exitMs: 100, killWaitMs: 50 },
    );
    expect(r.outcome).toMatch(/^rejected:nope|rejected:Error: nope$/);
    expect(r.exited).toBe(true);
  });

  it("close resolves but the process has not exited — bounded kill follows", async () => {
    const proc = fakeProc();
    proc.kill = (sig = "SIGTERM") => {
      proc.killed.push(sig);
      proc.signalCode = "SIGKILL";
      proc.emit("exit");
      return true;
    };
    const r = await boundedClose(fakeApp(() => Promise.resolve()), proc, {
      closeMs: 200,
      exitMs: 80,
      killWaitMs: 500,
    });
    expect(r.outcome).toBe("resolved");
    expect(r.killed).toBe(true);
    expect(r.exited).toBe(true);
  });

  it("a never-exiting process reports exited=false — never painted green", async () => {
    const proc = fakeProc();
    const r = await boundedClose(fakeApp(() => Promise.resolve()), proc, {
      closeMs: 50,
      exitMs: 50,
      killWaitMs: 50,
    });
    expect(r.exited).toBe(false);
    expect(r.killed).toBe(true); // kill was attempted through the owned handle
  });

  it("Windows tree kill uses the owned PID's process tree, not the handle signal", async () => {
    const proc = fakeProc();
    (proc as unknown as { pid: number }).pid = 424242;
    const treeKilled: number[] = [];
    const r = await killOwnedProcessTree(proc, {
      waitMs: 200,
      platform: "win32",
      treeKill: (p: { pid?: number }) => {
        treeKilled.push(p.pid as number);
        proc.signalCode = "SIGKILL";
        proc.emit("exit");
        return true;
      },
    });
    expect(treeKilled).toEqual([424242]);
    expect(proc.killed).toEqual([]);
    expect(r).toEqual({ exited: true, killed: true });
  });

  it("Windows falls back to the owned handle when tree kill is unavailable", async () => {
    const proc = fakeProc();
    proc.kill = (sig = "SIGTERM") => {
      proc.killed.push(sig);
      proc.signalCode = "SIGKILL";
      proc.emit("exit");
      return true;
    };
    const r = await killOwnedProcessTree(proc, {
      waitMs: 200,
      platform: "win32",
      treeKill: () => false,
    });
    expect(proc.killed).toEqual(["SIGKILL"]);
    expect(r.exited).toBe(true);
    expect(r.killed).toBe(true);
  });

  it("non-Windows keeps the owned-handle SIGKILL behaviour", async () => {
    const proc = fakeProc();
    proc.kill = (sig = "SIGTERM") => {
      proc.killed.push(sig);
      proc.signalCode = "SIGKILL";
      proc.emit("exit");
      return true;
    };
    const r = await killOwnedProcessTree(proc, { waitMs: 200, platform: "linux" });
    expect(proc.killed).toEqual(["SIGKILL"]);
    expect(r.exited).toBe(true);
    expect(r.killed).toBe(true);
  });

  it("awaitExit on a null handle is false — a lost handle is uncertainty", async () => {
    expect(await awaitExit(null as never, 10)).toBe(false);
  });
});

describe("collectOwnedProcessTreeRows", () => {
  it("never traverses children of a newer process that reused the exited root PID", () => {
    const result = collectOwnedProcessTreeRows(
      [
        { pid: 100, parentPid: 1, createdMs: 3000 },
        { pid: 200, parentPid: 100, createdMs: 3100 },
        { pid: 300, parentPid: 200, createdMs: 3200 },
      ],
      { pid: 100, processCreatedMs: 1000, processExitedMs: 2000 },
    );
    expect(result.rows).toEqual([]);
    expect(result.uncertain).toBe(false);
  });

  it("keeps direct children created before root exit and follows their live descendants", () => {
    const rows = [
      { pid: 200, parentPid: 100, createdMs: 1500 },
      { pid: 300, parentPid: 200, createdMs: 2100 },
    ];
    const result = collectOwnedProcessTreeRows(rows, {
      pid: 100,
      processCreatedMs: 1000,
      processExitedMs: 2000,
    });
    expect(result.rows.map((row: { pid: number }) => row.pid)).toEqual([200, 300]);
    expect(result.uncertain).toBe(false);
  });

  it("uses a live exact root identity as the safe traversal boundary", () => {
    const rows = [
      { pid: 100, parentPid: 1, createdMs: 1000 },
      { pid: 200, parentPid: 100, createdMs: 1100 },
    ];
    const result = collectOwnedProcessTreeRows(rows, {
      pid: 100,
      processCreatedMs: 1000,
      processExitedMs: null,
    });
    expect(result.rows.map((row: { pid: number }) => row.pid)).toEqual([100, 200]);
    expect(result.uncertain).toBe(false);
  });

  it("fails closed when the root creation identity is unknown", () => {
    const result = collectOwnedProcessTreeRows([], { pid: 100, processExitedMs: 2000 });
    expect(result.rows).toEqual([]);
    expect(result.uncertain).toBe(true);
    expect(result.reasons).toContain("unknown-root-creation-time");
  });

  it("fails closed when a possible child has no creation time", () => {
    const result = collectOwnedProcessTreeRows(
      [{ pid: 200, parentPid: 100, createdMs: null }],
      { pid: 100, processCreatedMs: 1000, processExitedMs: 2000 },
    );
    expect(result.rows).toEqual([]);
    expect(result.uncertain).toBe(true);
    expect(result.reasons.join(",")).toContain("unknown-child-creation-time:200");
  });

  it("fails closed when the root exit time is unknown for a post-launch child edge", () => {
    const result = collectOwnedProcessTreeRows(
      [{ pid: 200, parentPid: 100, createdMs: 1500 }],
      { pid: 100, processCreatedMs: 1000, processExitedMs: null },
    );
    expect(result.rows).toEqual([]);
    expect(result.uncertain).toBe(true);
    expect(result.reasons).toContain("root-exit-time-unknown");
  });
});

describe("close ledger registration", () => {
  it("records a timeout even when the caller discards the boundedClose result", async () => {
    const proc = fakeProc();
    proc.kill = (sig = "SIGTERM") => {
      proc.killed.push(sig);
      proc.signalCode = "SIGKILL";
      proc.emit("exit");
      return true;
    };
    const ledger: { exited: boolean; outcome: string } = { exited: false, outcome: "pending" };
    registerCloseLedger(proc, ledger);
    await boundedClose(fakeApp(() => new Promise<void>(() => {})), proc, {
      closeMs: 30,
      exitMs: 30,
      killWaitMs: 200,
    });
    expect(ledger.outcome).toBe("timeout");
    expect(ledger.exited).toBe(true);
  });
});
