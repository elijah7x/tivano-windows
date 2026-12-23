// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Engine-level ACP approval write-ack tests. The provider here is a controlled
// synthetic adapter: no real CLI, credentials, network or provider data.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Store } from "../src/main/store";
import { Engine, EngineError } from "../src/main/engine";
import type { AppEvent } from "../src/shared/ipc";
import type { ApprovalRequest } from "../src/shared/types";
import type {
  AdapterDisposeResult,
  ProviderAdapter,
  ProviderCallbacks,
  ProviderDescriptor,
  ProviderTurnHandle,
  TurnContext,
} from "../src/main/provider";
import { composeProviderAdapters } from "../src/main/providerRegistry";
import { ProjectRuntimePaths } from "../src/main/projectRuntimePaths";

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "tivano-engacpappr-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 25));
async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function approvalPayload(providerKey: string): Omit<ApprovalRequest, "id" | "turnId" | "status"> {
  return {
    kind: "command",
    headline: "Allow this action?",
    title: "synthetic-acp-command",
    detail: "Synthetic ACP permission request. Nothing is executed.",
    symbol: "terminal",
    options: [
      { id: "reject-once", title: "Reject", role: "deny", scope: "none" },
      { id: "allow-once", title: "Allow once", role: "approve", scope: "once" },
    ],
    providerKey,
  };
}

interface WriteRecord {
  action: "allow" | "deny";
  optionId?: string;
  providerKey?: string;
}

class ControlledAcpAdapter implements ProviderAdapter {
  readonly descriptor: ProviderDescriptor = {
    id: "opencode",
    label: "Controlled ACP (synthetic — no real provider)",
    mode: "acp",
    synthetic: true,
  };
  cb: ProviderCallbacks | undefined;
  readonly writes: WriteRecord[] = [];

  start(_ctx: TurnContext, cb: ProviderCallbacks): ProviderTurnHandle {
    this.cb = cb;
    queueMicrotask(() => cb.onApproval(approvalPayload("perm-1")));
    return {
      cancel: () => {},
      resume: (approved, optionId, providerKey) => {
        this.writes.push({ action: approved ? "allow" : "deny", ...(optionId ? { optionId } : {}), ...(providerKey ? { providerKey } : {}) });
      },
      decline: (optionId, providerKey) => {
        this.writes.push({ action: "deny", optionId, ...(providerKey ? { providerKey } : {}) });
      },
    };
  }

  presentApproval(key: string): void {
    this.cb?.onApproval(approvalPayload(key));
  }
  acknowledge(key: string): void {
    this.cb?.onApprovalAnswerWritten?.(key);
  }
  chunk(text: string): void {
    this.cb?.onChunk(1, text);
  }
  done(): void {
    this.cb?.onDone();
  }
  async dispose(): Promise<AdapterDisposeResult> {
    return { children: [], orphanedPending: 0 };
  }
}

class ControlledClaudeAdapter extends ControlledAcpAdapter {
  override readonly descriptor: ProviderDescriptor = {
    id: "claude",
    label: "Controlled Claude (synthetic — no real provider)",
    mode: "claude",
    synthetic: true,
  };
}

interface Rig {
  engine: Engine;
  store: Store;
  provider: ControlledAcpAdapter;
  threadId: string;
  events: AppEvent[];
}

function rig(provider: ControlledAcpAdapter, kind: "opencode" | "claude" = "opencode"): Rig {
  const root = tmp();
  const wsRoot = tmp();
  const workspace = join(wsRoot, "proj-ws");
  mkdirSync(workspace);
  const store = new Store(root);
  store.open();
  const paths = new ProjectRuntimePaths([wsRoot], join(root, "grants.json"), root);
  const events: AppEvent[] = [];
  const registry = composeProviderAdapters(kind, [{ id: kind, adapter: provider }]);
  const engine = new Engine(store, registry, root, "0.0.0-test", paths);
  engine.onEvent((event) => events.push(event));
  const project = engine.createProject("proj");
  paths.registerManaged(project.id, workspace);
  const thread = engine.createThread(project.id, "t");
  return { engine, store, provider, threadId: thread.id, events };
}

function turnOf(r: Rig) {
  return r.store.state.threads.find((thread) => thread.id === r.threadId)!.turn!;
}
function approvalEvents(r: Rig): ApprovalRequest[] {
  return r.events
    .filter((event) => event.type === "approval-requested")
    .map((event) => (event as { approval: ApprovalRequest }).approval);
}

describe("engine × ACP approval write-ack", () => {
  it("keeps a rejection pending until the write ack, then lets the turn continue to a later permission", async () => {
    const controlled = new ControlledAcpAdapter();
    const r = rig(controlled);
    try {
      r.engine.sendTurn(r.threadId, "synthetic approval");
      await waitFor(() => approvalEvents(r).length === 1);
      const first = approvalEvents(r)[0]!;
      expect(first.providerKey).toBe("perm-1");
      expect(turnOf(r).status).toBe("waiting-approval");

      r.engine.resolveApproval(r.threadId, first.id, "reject-once");
      await tick();
      expect(controlled.writes).toEqual([{ action: "deny", optionId: "reject-once", providerKey: "perm-1" }]);
      expect(turnOf(r).approval!.status).toBe("pending");
      expect(turnOf(r).status).toBe("waiting-approval");

      r.engine.resolveApproval(r.threadId, first.id, "reject-once");
      expect(controlled.writes).toHaveLength(1);
      expect(() => r.engine.resolveApproval(r.threadId, first.id, "allow-once")).toThrow(EngineError);

      controlled.acknowledge("perm-1");
      await tick();
      expect(turnOf(r).approval!.status).toBe("resolved");
      expect(turnOf(r).approval!.resolvedOptionId).toBe("reject-once");
      expect(turnOf(r).status).toBe("running");

      controlled.chunk("continued after rejection");
      controlled.presentApproval("perm-2");
      await waitFor(() => approvalEvents(r).length === 2);
      const second = approvalEvents(r)[1]!;
      expect(second.providerKey).toBe("perm-2");
      expect(turnOf(r).status).toBe("waiting-approval");

      r.engine.resolveApproval(r.threadId, second.id, "allow-once");
      await tick();
      expect(controlled.writes[1]).toEqual({ action: "allow", optionId: "allow-once", providerKey: "perm-2" });
      expect(turnOf(r).approval!.status).toBe("pending");
      controlled.acknowledge("perm-2");
      controlled.done();
      await waitFor(() => turnOf(r).status === "done");
      const thread = r.store.state.threads.find((candidate) => candidate.id === r.threadId)!;
      expect(thread.messages.map((message) => message.content).join("")).toContain("continued after rejection");
    } finally {
      await controlled.dispose();
      r.store.close();
    }
  }, 10000);

  it("keeps a Claude denial inside the same turn until the write ack and accepts later output", async () => {
    const controlled = new ControlledClaudeAdapter();
    const r = rig(controlled, "claude");
    try {
      r.engine.sendTurn(r.threadId, "synthetic claude approval");
      await waitFor(() => approvalEvents(r).length === 1);
      const first = approvalEvents(r)[0]!;

      r.engine.resolveApproval(r.threadId, first.id, "reject-once");
      await tick();
      expect(controlled.writes).toEqual([{ action: "deny", optionId: "reject-once", providerKey: "perm-1" }]);
      expect(turnOf(r).approval!.status).toBe("pending");
      expect(turnOf(r).status).toBe("waiting-approval");

      controlled.acknowledge("perm-1");
      await tick();
      expect(turnOf(r).approval!.status).toBe("resolved");
      expect(turnOf(r).approval!.resolvedOptionId).toBe("reject-once");
      expect(turnOf(r).status).toBe("running");

      controlled.chunk("claude continued after denial");
      controlled.presentApproval("perm-2");
      await waitFor(() => approvalEvents(r).length === 2);
      controlled.done();
      await waitFor(() => turnOf(r).status === "done");
      const thread = r.store.state.threads.find((candidate) => candidate.id === r.threadId)!;
      expect(thread.messages.map((message) => message.content).join("")).toContain("claude continued after denial");
    } finally {
      await controlled.dispose();
      r.store.close();
    }
  }, 10000);
});
