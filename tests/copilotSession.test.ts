// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-94 Copilot fake-peer tests. Every child is tests/fixtures/copilot-cli.mjs:
// no real Copilot CLI, credential file, account, or network access is touched.

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderCallbacks, ToolActivity, TurnContext } from "../src/main/provider";
import type { ProviderThreadBinding } from "../src/shared/types";
import { CopilotProvider } from "../src/main/copilotProvider";
import { CopilotContentLengthDecoder, CopilotWireCodec } from "../src/main/copilotProtocol";
import { Engine } from "../src/main/engine";
import { ProjectRuntimePaths } from "../src/main/projectRuntimePaths";
import { composeProviderAdapters } from "../src/main/providerRegistry";
import { Store } from "../src/main/store";
import {
  CopilotSession,
  copilotAuthenticationFromResult,
  copilotModelsFromList,
  type CopilotSessionConfiguration,
  type CopilotSessionEvent,
  type CopilotSessionOptions,
} from "../src/main/copilotSession";

const fixture = fileURLToPath(new URL("./fixtures/copilot-cli.mjs", import.meta.url));
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function systemEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  if (process.platform === "win32")
    for (const key of ["SystemRoot", "SystemDrive", "windir"])
      if (process.env[key]) env[key] = process.env[key]!;
  return env;
}
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function waitFor<T>(read: () => T | undefined, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting for Copilot fake peer");
    await sleep(10);
  }
}
function readLog(path: string): Array<Record<string, unknown>> {
  try {
    return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}
function tempWorkspace(label: string): { workspace: string; logPath: string } {
  const workspace = mkdtempSync(join(tmpdir(), `tivano-copilot-${label}-`));
  const logPath = join(workspace, "fake-peer.jsonl");
  cleanups.push(() => rmSync(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }));
  return { workspace, logPath };
}
function copilotOptions(): CopilotSessionOptions {
  return {
    makeSpawnSpec(configuration, args) {
      return {
        executable: configuration.executable,
        args: [fixture, ...args],
        cwd: configuration.workingDirectory,
        env: configuration.environment,
      };
    },
    handshakeTimeoutMs: 5000,
  };
}
function configuration(workspace: string, logPath: string, scenario = "chat", extra: Partial<CopilotSessionConfiguration> = {}): CopilotSessionConfiguration {
  return {
    executable: process.execPath,
    workingDirectory: workspace,
    environment: {
      ...systemEnv(),
      COPILOT_FIXTURE_LOG: logPath,
      COPILOT_FIXTURE_SCENARIO: scenario,
    },
    runtimeMode: "supervised",
    interactionMode: "build",
    clientVersion: "copilot-test",
    ...extra,
  };
}
function collect(session: CopilotSession): CopilotSessionEvent[] {
  const events: CopilotSessionEvent[] = [];
  session.onEvent = (event) => events.push(event);
  return events;
}
async function disposeSession(session: CopilotSession): Promise<void> {
  const cleanup = await session.stopAndWait(5000);
  if (cleanup) expect(cleanup.confirmed).toBe(true);
}

describe("Copilot Content-Length protocol", () => {
  it("decodes split frames and encodes JSON-RPC with decimal byte lengths", () => {
    const codec = new CopilotWireCodec();
    const outbound = codec.encode({ kind: "request", id: { kind: "int", value: 1 }, method: "ping", params: { message: "tivano" } }, 1024);
    const text = Buffer.from(outbound).toString("utf8");
    expect(text).toMatch(/^Content-Length: \d+\r\n\r\n/);
    expect(text).toContain('"method":"ping"');

    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 3 } });
    const wire = Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`, "utf8");
    expect(codec.feed(wire.subarray(0, 12))).toEqual([]);
    const messages = codec.feed(wire.subarray(12));
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ kind: "response", id: { kind: "int", value: 1 } });
  });

  it("rejects malformed JSON and frames over the 16 MB bound", () => {
    const codec = new CopilotWireCodec();
    expect(() => codec.feed(Buffer.from("Content-Length: 4\r\n\r\n{bad", "utf8"))).toThrow(/invalid JSON/);
    const decoder = new CopilotContentLengthDecoder(32);
    const result = decoder.feedResult(Buffer.from("Content-Length: 33\r\n\r\n", "utf8"));
    expect(result.error?.message).toContain("16 MB");
  });
});

describe("CopilotSession through the offline fake peer", () => {
  it("handshakes, creates a session, streams assistant/tool/usage events, and completes", async () => {
    const { workspace, logPath } = tempWorkspace("basic");
    const session = new CopilotSession(configuration(workspace, logPath, "tool"), copilotOptions());
    const events = collect(session);
    const id = await session.start();
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    await session.send({ text: "hello copilot", runtimeMode: "supervised", interactionMode: "build" });
    expect(events.some((event) => event.type === "turnStarted")).toBe(true);
    expect(events.filter((event) => event.type === "messageDelta").map((event) => event.type === "messageDelta" ? event.text : "").join("")).toBe("Copilot fixture tool reply");
    expect(events.some((event) => event.type === "toolStarted" && event.call.kind === "command" && event.call.title === "Write-Output fixture")).toBe(true);
    expect(events.some((event) => event.type === "toolUpdated" && event.update.status === "completed")).toBe(true);
    expect(events.some((event) => event.type === "tokenSpend" && event.totalTokens === 12)).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "turnCompleted", status: "completed" });
    const methods = readLog(logPath).filter((row) => row.type === "request").map((row) => row.method);
    expect(methods.slice(0, 2)).toEqual(["ping", "session.create"]);
    expect(methods).toContain("session.send");
    const create = readLog(logPath).find((row) => row.type === "session-created");
    expect(create?.params).toMatchObject({ clientName: "tivano", streaming: true, requestPermission: true, requestUserInput: true });
    await disposeSession(session);
  }, 15000);

  it("parses apply_patch when Copilot sends arguments as one string", async () => {
    const { workspace, logPath } = tempWorkspace("applypatch-string");
    const session = new CopilotSession(configuration(workspace, logPath, "applypatch-string"), copilotOptions());
    const events = collect(session);
    await session.start();
    await session.send({ text: "patch", runtimeMode: "supervised", interactionMode: "build" });
    const started = events.find((event) => event.type === "toolStarted");
    if (started?.type !== "toolStarted") throw new Error("patch tool missing");
    expect(started.call).toMatchObject({
      kind: "edit",
      title: "src/fixture.ts",
      edits: [{ path: "src/fixture.ts", old: "", new: "" }],
    });
    await disposeSession(session);
  }, 10000);

  it("resumes under the persisted Tivano-owned session id", async () => {
    const { workspace, logPath } = tempWorkspace("resume");
    const session = new CopilotSession(configuration(workspace, logPath, "chat", { resumeID: "copilot-resume-id" }), copilotOptions());
    collect(session);
    await expect(session.start()).resolves.toBe("copilot-resume-id");
    expect(readLog(logPath).some((row) => row.type === "session-resumed" && row.sessionId === "copilot-resume-id")).toBe(true);
    await disposeSession(session);
  }, 10000);

  it("surfaces resume failure and tears the child down", async () => {
    const { workspace, logPath } = tempWorkspace("resume-failure");
    const session = new CopilotSession(configuration(workspace, logPath, "resume-failure", { resumeID: "missing" }), copilotOptions());
    collect(session);
    await expect(session.start()).rejects.toThrow(/resume fixture failed/);
    expect(session.isRunning).toBe(false);
    expect(readLog(logPath).some((row) => row.type === "request" && row.method === "session.resume")).toBe(true);
  }, 10000);

  it("routes a permission request and only completes after the answer write", async () => {
    const { workspace, logPath } = tempWorkspace("permission");
    const session = new CopilotSession(configuration(workspace, logPath, "permission"), copilotOptions());
    const events = collect(session);
    await session.start();
    const sending = session.send({ text: "need approval", runtimeMode: "supervised", interactionMode: "build" });
    const approval = await waitFor(() => events.find((event) => event.type === "approval"));
    if (approval?.type !== "approval") throw new Error("approval missing");
    expect(approval.request.kind).toBe("command");
    expect(approval.request.title).toBe("Write-Output approved");
    expect(approval.request.reason).toBe("Verify the fake permission path");
    expect(approval.request.options).toEqual([
      { id: "allow", title: "Approve", role: "approve" },
      { id: "always", title: "Approve for session", role: "approveAlways" },
      { id: "deny", title: "Decline", role: "decline" },
    ]);
    const written = new Promise<boolean>((resolve) => session.resolveApproval(approval.request.id, "allow", resolve));
    await expect(written).resolves.toBe(true);
    await sending;
    expect(events.at(-1)).toMatchObject({ type: "turnCompleted", status: "completed" });
    const answer = readLog(logPath).find((row) => row.type === "request" && row.method === "session.permissions.handlePendingPermissionRequest");
    expect(answer?.params).toMatchObject({ requestId: "perm-1", result: { kind: "approve-once", approvedInteractively: true } });
    await disposeSession(session);
  }, 15000);

  it("answers a userInput.request server request through the question path", async () => {
    const { workspace, logPath } = tempWorkspace("question");
    const session = new CopilotSession(configuration(workspace, logPath, "question"), copilotOptions());
    const events = collect(session);
    await session.start();
    const sending = session.send({ text: "ask", runtimeMode: "supervised", interactionMode: "build" });
    const question = await waitFor(() => events.find((event) => event.type === "question"));
    if (question?.type !== "question") throw new Error("question missing");
    expect(question.request.questions[0]).toMatchObject({ prompt: "Choose the fixture answer", allowsOther: true });
    const written = new Promise<boolean>((resolve) => session.answerQuestion(question.request.id, { answer: ["blue"] }, resolve));
    await expect(written).resolves.toBe(true);
    await sending;
    expect(readLog(logPath).some((row) => row.type === "server-request-answer" && row.result && (row.result as { answer?: string }).answer === "blue")).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "turnCompleted", status: "completed" });
    await disposeSession(session);
  }, 15000);

  it("publishes plan content and answers exitPlanMode.request", async () => {
    const { workspace, logPath } = tempWorkspace("plan");
    const session = new CopilotSession(configuration(workspace, logPath, "plan", { interactionMode: "plan" }), copilotOptions());
    const events = collect(session);
    await session.start();
    expect(readLog(logPath).some((row) => row.type === "request" && row.method === "session.mode.set" && (row.params as { mode?: string } | undefined)?.mode === "plan")).toBe(true);
    const sending = session.send({ text: "plan", runtimeMode: "supervised", interactionMode: "plan" });
    const approval = await waitFor(() => events.find((event) => event.type === "approval" && event.request.kind === "plan"));
    if (approval?.type !== "approval") throw new Error("plan approval missing");
    expect(events.some((event) => event.type === "planCompleted" && event.markdown.includes("1. Inspect"))).toBe(true);
    const written = new Promise<boolean>((resolve) => session.resolveApproval(approval.request.id, "allow", resolve));
    await expect(written).resolves.toBe(true);
    await sending;
    expect(readLog(logPath).some((row) => row.type === "server-request-answer" && row.result && (row.result as { approved?: boolean }).approved === true)).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "turnCompleted", status: "completed" });
    await disposeSession(session);
  }, 15000);

  it("turns a session.error before idle into a failed terminal turn", async () => {
    const { workspace, logPath } = tempWorkspace("error");
    const session = new CopilotSession(configuration(workspace, logPath, "session-error"), copilotOptions());
    const events = collect(session);
    await session.start();
    await session.send({ text: "fail", runtimeMode: "supervised", interactionMode: "build" });
    expect(events.at(-1)).toMatchObject({ type: "turnCompleted", status: "failed", error: "fixture turn failure" });
    await disposeSession(session);
  }, 10000);

  it("aborts an active long-lived session.send without a deadline", async () => {
    const { workspace, logPath } = tempWorkspace("cancel");
    const session = new CopilotSession(configuration(workspace, logPath, "cancel"), copilotOptions());
    const events = collect(session);
    await session.start();
    const sending = session.send({ text: "cancel", runtimeMode: "supervised", interactionMode: "build" });
    await waitFor(() => readLog(logPath).some((row) => row.type === "request" && row.method === "session.send") ? true : undefined);
    await session.interrupt();
    await sending;
    await waitFor(() => events.find((event) => event.type === "turnCompleted"));
    expect(events.at(-1)).toMatchObject({ type: "turnCompleted", status: "interrupted" });
    await waitFor(() => readLog(logPath).some((row) => row.type === "request" && row.method === "session.abort") ? true : undefined);
    await disposeSession(session);
  }, 10000);

  it("supports compaction and rewind probes against the fake peer", async () => {
    const { workspace, logPath } = tempWorkspace("history");
    const session = new CopilotSession(configuration(workspace, logPath), copilotOptions());
    collect(session);
    await session.start();
    await session.send({ text: "first", runtimeMode: "supervised", interactionMode: "build" });
    await session.send({ text: "second", runtimeMode: "supervised", interactionMode: "build" });
    await session.compact();
    await session.rollback(2);
    const rows = readLog(logPath).filter((row) => row.type === "request");
    const methods = rows.map((row) => row.method);
    expect(methods).toEqual(expect.arrayContaining(["session.history.compact", "session.history.listRewindPoints", "session.history.rewind"]));
    // Two admitted turns produce two rewind points; rolling back two turns
    // selects the checkpoint recorded before the first of them.
    expect(rows.find((row) => row.method === "session.history.rewind")?.params).toMatchObject({
      eventId: "event-1",
      mode: "conversation",
    });
    await disposeSession(session);
  }, 10000);

  it("streams reasoning deltas and the completed reasoning text", async () => {
    const { workspace, logPath } = tempWorkspace("reasoning");
    const session = new CopilotSession(configuration(workspace, logPath, "reasoning"), copilotOptions());
    const events = collect(session);
    await session.start();
    await session.send({ text: "think", runtimeMode: "supervised", interactionMode: "build" });
    const deltas = events.filter((event) => event.type === "reasoningDelta").map((event) => event.type === "reasoningDelta" ? event.text : "");
    expect(deltas).toEqual(["thinking ", "hard"]);
    expect(events.some((event) => event.type === "reasoningCompleted" && event.text === "thinking hard")).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: "turnCompleted", status: "completed" });
    await disposeSession(session);
  }, 10000);

  it("fails the stranded turn when the peer emits a malformed frame mid-turn", async () => {
    const { workspace, logPath } = tempWorkspace("malformed");
    const session = new CopilotSession(configuration(workspace, logPath, "malformed-after-start"), copilotOptions());
    const events = collect(session);
    await session.start();
    await expect(session.send({ text: "boom", runtimeMode: "supervised", interactionMode: "build" }))
      .rejects.toThrow(/invalid JSON|malformed|protocol/i);
    // The frozen bridge contract: a wire failure can never complete the turn
    // it stranded — the terminal state is failed, never completed.
    const terminal = events.find((event) => event.type === "turnCompleted");
    expect(terminal).toMatchObject({ type: "turnCompleted", status: "failed" });
    if (terminal?.type !== "turnCompleted") throw new Error("terminal missing");
    expect(terminal.error).toBeTruthy();
    expect(events.some((event) => event.type === "exited")).toBe(true);
    expect(events.some((event) => event.type === "turnCompleted" && event.status === "completed")).toBe(false);
  }, 10000);
});

interface CallbackState {
  chunks: string[];
  approvals: Array<Record<string, unknown> & { providerKey?: string }>;
  approvalWrites: string[];
  tools: ToolActivity[];
  terminal: Promise<"done" | "error" | "interrupted">;
  error?: string;
}
function callbacks(): { cb: ProviderCallbacks; state: CallbackState } {
  let settle!: (value: "done" | "error" | "interrupted") => void;
  const terminal = new Promise<"done" | "error" | "interrupted">((resolve) => { settle = resolve; });
  const state: CallbackState = { chunks: [], approvals: [], approvalWrites: [], tools: [], terminal };
  return {
    state,
    cb: {
      onChunk: (_seq, delta) => { state.chunks.push(delta); },
      onApproval: (request) => { state.approvals.push(request as Record<string, unknown> & { providerKey?: string }); },
      onApprovalAnswerWritten: (key) => { state.approvalWrites.push(key); },
      onToolActivity: (activity) => { state.tools.push({ ...activity }); },
      onDone: () => settle("done"),
      onError: (message) => { state.error = message; settle("error"); },
      onInterrupted: () => settle("interrupted"),
    },
  };
}
function turnContext(workspace: string, prompt: string): TurnContext {
  return {
    prompt,
    threadId: "copilot-thread",
    turnId: "copilot-turn",
    providerId: "copilot",
    workspace: { projectId: "project", directory: workspace },
    runtimeMode: "supervised",
    interactionMode: "build",
  };
}

describe("CopilotProvider adapter", () => {
  it("bridges a fake-peer turn into engine callbacks without pre-handle events", async () => {
    const { workspace, logPath } = tempWorkspace("provider");
    const provider = new CopilotProvider({
      executable: process.execPath,
      environment: { ...systemEnv(), COPILOT_FIXTURE_LOG: logPath, COPILOT_FIXTURE_SCENARIO: "chat" },
      sessionOptions: copilotOptions(),
      clientVersion: "copilot-test",
    });
    const { cb, state } = callbacks();
    provider.start(turnContext(workspace, "bridge"), cb);
    expect(state.chunks).toEqual([]);
    await expect(state.terminal).resolves.toBe("done");
    expect(state.chunks.join("")).toBe("Copilot fixture reply");
    const result = await provider.dispose();
    expect(result.children.every((child) => child.confirmed)).toBe(true);
  }, 15000);

  it("keeps edit kind, title and paths on partial and final tool updates", async () => {
    const { workspace, logPath } = tempWorkspace("provider-tool-merge");
    const provider = new CopilotProvider({
      executable: process.execPath,
      environment: { ...systemEnv(), COPILOT_FIXTURE_LOG: logPath, COPILOT_FIXTURE_SCENARIO: "applypatch-string" },
      sessionOptions: copilotOptions(),
      clientVersion: "copilot-test",
    });
    const { cb, state } = callbacks();
    provider.start(turnContext(workspace, "bridge tool updates"), cb);
    await expect(state.terminal).resolves.toBe("done");
    const rows = state.tools.filter((activity) => activity.itemId === "patch-1");
    expect(rows.length).toBeGreaterThanOrEqual(4);
    for (const row of rows) {
      expect(row.kind).toBe("edit");
      expect(row.title).toBe("src/fixture.ts");
      expect(row.paths).toEqual(["src/fixture.ts"]);
    }
    expect(rows.some((row) => row.status === "started" && row.detail === "patching\n")).toBe(true);
    expect(rows.at(-1)).toMatchObject({ status: "completed", detail: "patched" });
    const result = await provider.dispose();
    expect(result.children.every((child) => child.confirmed)).toBe(true);
  }, 15000);

  it("marks approval as written only after the peer acknowledges the response request", async () => {
    const { workspace, logPath } = tempWorkspace("provider-permission");
    const provider = new CopilotProvider({
      executable: process.execPath,
      environment: { ...systemEnv(), COPILOT_FIXTURE_LOG: logPath, COPILOT_FIXTURE_SCENARIO: "permission" },
      sessionOptions: copilotOptions(),
      clientVersion: "copilot-test",
    });
    const { cb, state } = callbacks();
    const handle = provider.start(turnContext(workspace, "bridge approval"), cb);
    const approval = await waitFor(() => state.approvals[0]);
    handle.resume(true, "allow", approval.providerKey);
    await waitFor(() => state.approvalWrites[0]);
    await expect(state.terminal).resolves.toBe("done");
    expect(readLog(logPath).some((row) => row.type === "request" && row.method === "session.permissions.handlePendingPermissionRequest")).toBe(true);
    const result = await provider.dispose();
    expect(result.children.every((child) => child.confirmed)).toBe(true);
  }, 15000);

  it("restarts and resumes the provider session when entering Auto mode", async () => {
    const { workspace, logPath } = tempWorkspace("provider-auto-restart");
    const bindings = new Map<string, ProviderThreadBinding>();
    const provider = new CopilotProvider({
      executable: process.execPath,
      environment: { ...systemEnv(), COPILOT_FIXTURE_LOG: logPath, COPILOT_FIXTURE_SCENARIO: "chat" },
      sessionOptions: copilotOptions(),
      clientVersion: "copilot-test",
      lookupBinding: (threadId) => bindings.get(threadId),
      bindThread: async (threadId, binding) => { bindings.set(threadId, binding); },
    });
    const first = callbacks();
    provider.start(turnContext(workspace, "first"), first.cb);
    await expect(first.state.terminal).resolves.toBe("done");
    const second = callbacks();
    provider.start({
      ...turnContext(workspace, "second"),
      turnId: "copilot-turn-auto",
      runtimeMode: "auto",
    }, second.cb);
    await expect(second.state.terminal).resolves.toBe("done");
    const rows = readLog(logPath);
    expect(rows.filter((row) => row.type === "session-created")).toHaveLength(1);
    const resumed = rows.filter((row) => row.type === "session-resumed");
    expect(resumed).toHaveLength(1);
    expect(resumed[0]?.params).toMatchObject({ isExperimentalMode: true });
    expect(rows.some((row) => row.type === "request" && row.method === "runtime.shutdown")).toBe(true);
    const result = await provider.dispose();
    expect(result.children.every((child) => child.confirmed)).toBe(true);
  }, 15000);

  it("passes the removed-turn count to Copilot's rewind-point rollback", async () => {
    const { workspace, logPath } = tempWorkspace("provider-rollback");
    const provider = new CopilotProvider({
      executable: process.execPath,
      environment: { ...systemEnv(), COPILOT_FIXTURE_LOG: logPath, COPILOT_FIXTURE_SCENARIO: "chat" },
      sessionOptions: copilotOptions(),
      clientVersion: "copilot-test",
    });
    const first = callbacks();
    provider.start(turnContext(workspace, "bridge rollback one"), first.cb);
    await expect(first.state.terminal).resolves.toBe("done");
    const second = callbacks();
    provider.start({ ...turnContext(workspace, "bridge rollback two"), turnId: "copilot-turn-2" }, second.cb);
    await expect(second.state.terminal).resolves.toBe("done");
    const nextSessionId = await provider.rollback("copilot-thread", "provider-turn", {
      workspace: { projectId: "project", directory: workspace },
      removedTurnCount: 2,
    });
    expect(nextSessionId).toEqual(expect.any(String));
    // Two admitted turns → two rewind points; count 2 selects the checkpoint
    // before the first removed turn.
    const rewind = readLog(logPath).find((row) => row.type === "request" && row.method === "session.history.rewind");
    expect(rewind?.params).toMatchObject({ eventId: "event-1", mode: "conversation" });
    const result = await provider.dispose();
    expect(result.children.every((child) => child.confirmed)).toBe(true);
  }, 15000);

  it("resumes the persisted session for rollback after restart and repeated rewinds", async () => {
    const { workspace, logPath } = tempWorkspace("provider-rollback-resume");
    const bindings = new Map<string, ProviderThreadBinding>();
    const makeProvider = () => new CopilotProvider({
      executable: process.execPath,
      environment: { ...systemEnv(), COPILOT_FIXTURE_LOG: logPath, COPILOT_FIXTURE_SCENARIO: "chat" },
      sessionOptions: copilotOptions(),
      clientVersion: "copilot-test",
      lookupBinding: (threadId) => bindings.get(threadId),
      bindThread: async (threadId, binding) => { bindings.set(threadId, binding); },
    });
    const initial = makeProvider();
    const first = callbacks();
    initial.start(turnContext(workspace, "rollback restart one"), first.cb);
    await expect(first.state.terminal).resolves.toBe("done");
    const second = callbacks();
    initial.start({ ...turnContext(workspace, "rollback restart two"), turnId: "copilot-turn-2" }, second.cb);
    await expect(second.state.terminal).resolves.toBe("done");
    const initialCleanup = await initial.dispose();
    expect(initialCleanup.children.every((child) => child.confirmed)).toBe(true);
    const bound = bindings.get("copilot-thread");
    expect(bound?.codexThreadId).toEqual(expect.any(String));

    const resumed = makeProvider();
    const firstRewind = await resumed.rollback("copilot-thread", "provider-turn", {
      workspace: { projectId: "project", directory: workspace },
      removedTurnCount: 1,
    });
    expect(firstRewind).toBe(bound!.codexThreadId);
    const secondRewind = await resumed.rollback("copilot-thread", "provider-turn", {
      workspace: { projectId: "project", directory: workspace },
      removedTurnCount: 1,
    });
    expect(secondRewind).toBe(bound!.codexThreadId);
    const rows = readLog(logPath);
    expect(rows.filter((row) => row.type === "session-resumed")).toHaveLength(2);
    const rewinds = rows.filter((row) => row.type === "request" && row.method === "session.history.rewind");
    expect(rewinds.map((row) => (row.params as Record<string, unknown> | undefined)?.eventId)).toEqual(["event-2", "event-1"]);
    const result = await resumed.dispose();
    expect(result.children.every((child) => child.confirmed)).toBe(true);
  }, 20000);

  it("reports an error terminal, never done, when the peer frame is malformed mid-turn", async () => {
    const { workspace, logPath } = tempWorkspace("provider-malformed");
    const provider = new CopilotProvider({
      executable: process.execPath,
      environment: { ...systemEnv(), COPILOT_FIXTURE_LOG: logPath, COPILOT_FIXTURE_SCENARIO: "malformed-after-start" },
      sessionOptions: copilotOptions(),
      clientVersion: "copilot-test",
    });
    const { cb, state } = callbacks();
    provider.start(turnContext(workspace, "malformed bridge"), cb);
    await expect(state.terminal).resolves.toBe("error");
    expect(state.error).toBeTruthy();
    const result = await provider.dispose();
    expect(result.children.every((child) => child.confirmed)).toBe(true);
  }, 15000);
});

describe("Copilot probe translations", () => {
  it("translates models.list including auto, billing, policy, and effort rows", () => {
    expect(copilotModelsFromList({
      models: [
        { id: "a", name: "A", billing: { multiplier: 1 }, supportedReasoningEfforts: ["low"], defaultReasoningEffort: "low" },
        { id: "disabled", policy: { state: "disabled" } },
        { id: "policy", policy: { state: "unconfigured" }, billing: { multiplier: 0.5 } },
      ],
    })).toEqual([
      expect.objectContaining({ id: "auto", isDefault: true }),
      expect.objectContaining({ id: "a", detail: "1× premium requests", efforts: ["low"], defaultEffort: "low" }),
      expect.objectContaining({ id: "policy", detail: "0.5× premium requests · Enable it in your GitHub Copilot settings first" }),
    ]);
  });

  it("treats no_access as signed out without exposing credential material", () => {
    expect(copilotAuthenticationFromResult({})).toEqual({ auth: "signedOut" });
    expect(copilotAuthenticationFromResult({ authInfo: { login: "user", copilotUser: { access_type_sku: "no_access" } } }))
      .toEqual({ auth: "signedOut", message: "Signed in as user · no Copilot access" });
    expect(copilotAuthenticationFromResult({ authInfo: { login: "user" } })).toEqual({ auth: "signedIn", message: "user" });
  });
});

describe("Copilot engine rewind integration", () => {
  function engineRig(scenario: string) {
    const root = mkdtempSync(join(tmpdir(), "tivano-copilot-engine-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 }));
    const { workspace, logPath } = tempWorkspace(`engine-${scenario}`);
    mkdirSync(workspace, { recursive: true });
    const store = new Store(root);
    store.open();
    cleanups.push(() => store.close());
    const paths = new ProjectRuntimePaths([workspace], join(root, "grants.json"), root);
    let engine!: Engine;
    const provider = new CopilotProvider({
      executable: process.execPath,
      environment: { ...systemEnv(), COPILOT_FIXTURE_LOG: logPath, COPILOT_FIXTURE_SCENARIO: scenario },
      sessionOptions: copilotOptions(),
      clientVersion: "copilot-test",
      lookupBinding: (threadId) => engine.lookupProviderThread(threadId),
      bindThread: (threadId, binding) => engine.bindProviderThread(threadId, binding),
    });
    cleanups.push(async () => { await provider.dispose(); });
    const registry = composeProviderAdapters("copilot", [{ id: "copilot", adapter: provider }]);
    engine = new Engine(store, registry, root, "0.0.0-test", paths);
    const project = engine.createProject("proj");
    paths.registerManaged(project.id, workspace);
    const thread = engine.createThread(project.id, "copilot chat", { provider: "copilot" });
    return { store, engine, provider, threadId: thread.id, logPath };
  }

  function threadTurns(rig: ReturnType<typeof engineRig>) {
    return rig.store.state.threads.find((thread) => thread.id === rig.threadId)!;
  }
  function userTexts(rig: ReturnType<typeof engineRig>): string[] {
    return threadTurns(rig).messages.filter((message) => message.role === "user").map((message) => message.content);
  }
  async function sendAndWait(rig: ReturnType<typeof engineRig>, text: string) {
    const turn = rig.engine.sendTurn(rig.threadId, text);
    await waitFor(() => {
      const current = threadTurns(rig);
      return current.turn?.id === turn.id && current.turn.status === "done" ? true : undefined;
    });
    return turn;
  }

  it("rewinds the live Copilot session by removed-turn count and keeps earlier history", async () => {
    const rig = engineRig("chat");
    await sendAndWait(rig, "first");
    const second = await sendAndWait(rig, "second");
    await sendAndWait(rig, "third");
    expect(userTexts(rig)).toEqual(["first", "second", "third"]);

    // Reverting the second turn removes it and everything after: two turns.
    // Copilot has no provider turn ids — the frozen count-based rewind must
    // run without one.
    await rig.engine.revertTurn(rig.threadId, second.id);
    expect(userTexts(rig)).toEqual(["first"]);
    const rows = readLog(rig.logPath).filter((row) => row.type === "request");
    const rewind = rows.find((row) => row.method === "session.history.rewind");
    // Three admitted turns → checkpoints event-1..3; removing two turns
    // rewinds to the checkpoint recorded before turn two.
    expect(rewind?.params).toMatchObject({ eventId: "event-2", mode: "conversation" });
    // The provider binding survives: the same-session conversation continues
    // from the rewound checkpoint rather than starting over.
    expect(threadTurns(rig).providerThread).toBeDefined();
    expect(threadTurns(rig).messages.some((m) => m.role === "assistant" && m.content.includes("Copilot fixture reply"))).toBe(true);
  }, 30000);

  it("preserves the pre-revert timeline when the Copilot rewind write fails", async () => {
    const rig = engineRig("rewind-failure");
    const first = await sendAndWait(rig, "first");
    await sendAndWait(rig, "second");
    const before = userTexts(rig);
    expect(before).toEqual(["first", "second"]);

    await expect(rig.engine.revertTurn(rig.threadId, first.id) as Promise<void>).rejects.toThrow(/rewind/i);
    // The local timeline must be untouched: applyRewind only runs after the
    // provider rewind succeeds.
    expect(userTexts(rig)).toEqual(["first", "second"]);
    expect(threadTurns(rig).providerThread).toBeDefined();
    const rows = readLog(rig.logPath).filter((row) => row.type === "request");
    expect(rows.some((row) => row.method === "session.history.rewind")).toBe(true);
  }, 30000);
});
