// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-84 port: translated from Tivano macOS v3.4.0
// (commit 13d5b6355dba04b3bdf15579fd2918e0666885bb)
// Tivano/Services/MCP/MCPHub.swift (MCPLiveProcesses). Node/Electron child
// processes replace Swift StdioProcess; Windows taskkill /T is the process-tree
// counterpart of terminating the root server process.

import { spawnSync, type ChildProcess } from "node:child_process";

const GRACE_TIMEOUT_MS = 3000;
const POLL_MS = 50;

const processes = new Set<ChildProcess>();

function isFinished(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function pruneFinished(): void {
  for (const child of [...processes]) {
    if (isFinished(child)) processes.delete(child);
  }
}

/** Track every MCP server child spawned this run. Exited roots are retained
 *  until the next add/cleanup sweep, matching the frozen registry: their
 *  descendants may still be inside termination grace. */
export function trackMcpProcess(child: ChildProcess): void {
  pruneFinished();
  processes.add(child);
}

export function hasLiveMcpProcesses(): boolean {
  for (const child of processes) {
    if (!isFinished(child)) return true;
  }
  return false;
}

function terminateChildTree(child: ChildProcess, force: boolean): void {
  if (isFinished(child)) return;
  if (process.platform === "win32" && child.pid) {
    // Node's child.kill() terminates only the root process on Windows. MCP
    // servers are very often cmd.exe/npm/npx shims, so the frozen process
    // cleanup must name the whole tree. taskkill runs synchronously here:
    // letting the root exit first would orphan its grandchildren before the
    // tree walk had a chance to see them.
    const args = ["/PID", String(child.pid), "/T"];
    if (force) args.push("/F");
    try {
      spawnSync("taskkill", args, { stdio: "ignore", windowsHide: true });
    } catch {
      /* best effort — the direct signal below still runs */
    }
    if (!force) return;
  }
  try {
    child.kill(force ? "SIGKILL" : "SIGTERM");
  } catch {
    /* already gone */
  }
}

/** Async quit-path cleanup: terminate every tracked server, wait the frozen
 *  three-second grace, then force-kill survivors. Returns the roots still not
 *  confirmed exited so the close coordinator can report cleanup honestly. */
export async function terminateMcpProcessesAndWait(): Promise<ChildProcess[]> {
  const active = [...processes].filter((child) => !isFinished(child));
  if (!active.length) {
    pruneFinished();
    return [];
  }
  for (const child of active) terminateChildTree(child, false);
  const deadline = Date.now() + GRACE_TIMEOUT_MS;
  while (Date.now() < deadline && active.some((child) => !isFinished(child))) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  for (const child of active) {
    if (!isFinished(child)) terminateChildTree(child, true);
  }
  const forceDeadline = Date.now() + 500;
  while (Date.now() < forceDeadline && active.some((child) => !isFinished(child))) {
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  pruneFinished();
  return active.filter((child) => !isFinished(child));
}

/** Synchronous last-resort cleanup for a quit path that cannot await. */
export function terminateAllMcpProcesses(): void {
  const active = [...processes].filter((child) => !isFinished(child));
  for (const child of active) terminateChildTree(child, true);
  pruneFinished();
}

/** Test seam only: forget roots after a test has already disposed them. */
export function forgetFinishedMcpProcesses(): void {
  pruneFinished();
}
