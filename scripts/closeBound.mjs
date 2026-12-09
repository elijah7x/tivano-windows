// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-10-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Bounded close for e2e-owned Electron instances. app.close() itself is a
// Promise that may never settle — the runner must not hang on it. Close is
// time-boxed, later settle/reject is consumed (never an unhandled
// rejection), exit is observed on THIS instance's own ChildProcess handle
// (never a process-name or historical-PID sweep), and a surviving process
// is terminated only through the handle we already own.
//
// A "timeout"/rejected close stays a failure even when the process is
// later reaped — the run cannot be painted green by cleanup afterwards.

import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";

const closeLedgers = new WeakMap();

export function registerCloseLedger(proc, ledger) {
  if (proc && ledger && typeof ledger === "object") closeLedgers.set(proc, ledger);
}

function recordCloseLedger(proc, result) {
  const ledger = proc ? closeLedgers.get(proc) : null;
  if (!ledger) return;
  ledger.exited = result.exited;
  ledger.outcome = result.outcome;
}

export function windowsSystemTool(file) {
  return join(process.env.SystemRoot ?? "C:\\Windows", "System32", file);
}

/**
 * True only when the process really exited: exitCode/signalCode already
 * set, or an 'exit' event before the deadline. Timeout → false, never a
 * pass. A dead handle is uncertainty, not proof.
 */
export async function awaitExit(proc, ms = 10000) {
  if (!proc) return false;
  if (proc.exitCode !== null || proc.signalCode !== null) return true;
  return Promise.race([
    once(proc, "exit").then(() => true),
    new Promise((r) => setTimeout(() => r(false), ms)),
  ]);
}

function taskkillTree(proc) {
  if (proc?.pid == null) return false;
  try {
    const r = spawnSync(
      windowsSystemTool("taskkill.exe"),
      ["/PID", String(proc.pid), "/T", "/F"],
      { stdio: "ignore", timeout: 10000, windowsHide: true },
    );
    return r.status === 0;
  } catch {
    return false;
  }
}

/**
 * Force-terminate the whole process tree owned by this run. Windows needs
 * taskkill /T because Electron's GPU, renderer and utility children are
 * not signalled by ChildProcess.kill on the main process. Other platforms
 * keep the historical owned-handle SIGKILL behaviour.
 */
export async function killOwnedProcessTree(
  proc,
  {
    waitMs = 5000,
    platform = process.platform,
    treeKill = taskkillTree,
  } = {},
) {
  if (!proc) return { exited: false, killed: false };
  if (proc.exitCode !== null || proc.signalCode !== null) {
    return { exited: true, killed: false };
  }
  let killed = false;
  if (platform === "win32") {
    killed = treeKill(proc) === true;
    if (!killed) {
      try {
        killed = proc.kill("SIGKILL") === true;
      } catch {
        /* already gone */
      }
    }
  } else {
    try {
      killed = proc.kill("SIGKILL") === true;
    } catch {
      /* already gone */
    }
  }
  const exited = await awaitExit(proc, waitMs);
  return { exited, killed };
}

export function collectOwnedProcessTreeRows(rows, entry) {
  const reasons = new Set();
  const note = (reason) => reasons.add(reason);
  if (!entry?.pid) return { rows: [], uncertain: true, reasons: ["missing-root-pid"] };
  if (!Number.isFinite(entry.processCreatedMs)) {
    return { rows: [], uncertain: true, reasons: ["unknown-root-creation-time"] };
  }
  const rootCreatedMs = entry.processCreatedMs;
  const rootExitedMs = Number.isFinite(entry.processExitedMs) ? entry.processExitedMs : null;
  const normalized = (rows ?? []).filter((row) => Number.isInteger(row?.pid));
  const byParent = new Map();
  for (const row of normalized) {
    if (!row?.parentPid) continue;
    if (!byParent.has(row.parentPid)) byParent.set(row.parentPid, []);
    byParent.get(row.parentPid).push(row);
  }

  const exactRoot = normalized.find(
    (row) => row.pid === entry.pid && row.createdMs === rootCreatedMs,
  ) ?? null;
  const rootLive = Boolean(exactRoot);
  const owned = [];
  const ownedKeys = new Set();
  const queue = [];
  const addOwned = (row) => {
    const key = row.pid + ":" + (row.createdMs ?? "unknown");
    if (ownedKeys.has(key)) return false;
    ownedKeys.add(key);
    owned.push(row);
    queue.push(row);
    return true;
  };
  if (exactRoot) addOwned(exactRoot);

  for (const child of byParent.get(entry.pid) ?? []) {
    if (!Number.isFinite(child.createdMs)) {
      note("unknown-child-creation-time:" + child.pid);
      continue;
    }
    if (child.createdMs < rootCreatedMs) continue;
    if (rootLive) {
      addOwned(child);
      continue;
    }
    if (rootExitedMs === null) {
      note("root-exit-time-unknown");
      continue;
    }
    if (child.createdMs <= rootExitedMs) addOwned(child);
  }

  while (queue.length) {
    const parent = queue.shift();
    for (const child of byParent.get(parent.pid) ?? []) {
      const key = child.pid + ":" + (child.createdMs ?? "unknown");
      if (ownedKeys.has(key)) continue;
      if (!Number.isFinite(child.createdMs)) {
        note("unknown-child-creation-time:" + child.pid);
        continue;
      }
      if (child.createdMs < parent.createdMs) continue;
      addOwned(child);
    }
  }

  return {
    rows: owned.sort((a, b) => (a.pid ?? 0) - (b.pid ?? 0)),
    uncertain: reasons.size > 0,
    reasons: [...reasons],
  };
}

/**
 * Time-boxed close of one owned instance.
 *   app:  playwright ElectronApplication (close() → Promise)
 *   proc: the ChildProcess captured at launch — identity never re-looked-up
 * Returns { outcome, exited, killed, exitCode, signalCode }:
 *   outcome: "resolved" | "rejected:<err>" | "timeout"
 *   exited:  exitCode/signalCode observed (a real exit, not kill() return)
 *   killed:  termination was dispatched through the owned process identity
 */
export async function boundedClose(
  app,
  proc,
  { closeMs = 15000, exitMs = 10000, killWaitMs = 5000 } = {},
) {
  const closer = app
    .close()
    .then(() => "resolved")
    .catch((e) => `rejected:${(e?.message ?? String(e)).slice(0, 200)}`);
  const outcome = await Promise.race([
    closer,
    new Promise((r) => setTimeout(() => r("timeout"), closeMs)),
  ]);
  // The close promise may settle or reject AFTER the timeout — attach a
  // consumer WITHOUT awaiting it, so a never-settling close can't hang us
  // and a late rejection never goes unhandled.
  closer.catch(() => {});

  let exited = await awaitExit(proc, exitMs);
  let killed = false;
  if (!exited && proc && proc.exitCode === null && proc.signalCode === null) {
    const r = await killOwnedProcessTree(proc, { waitMs: killWaitMs });
    killed = r.killed;
    exited = r.exited;
  }
  const result = {
    outcome,
    exited,
    killed,
    exitCode: proc?.exitCode ?? null,
    signalCode: proc?.signalCode ?? null,
  };
  recordCloseLedger(proc, result);
  return result;
}
