// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-87 shared ACP session tests. Every peer here is tests/fixtures/acp-opencode.mjs,
// an offline synthetic JSON-RPC process: no real CLI, credentials, network or
// provider data is touched.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderCallbacks, ProviderTurnHandle, TurnContext } from "../src/main/provider";
import { AcpProvider } from "../src/main/acpProvider";
import {
  AcpSession,
  AcpSessionLostError,
  type AcpSessionConfiguration,
  type AcpSessionEvent,
  type AcpSessionOptions,
} from "../src/main/acpSession";
import { MINIMAX_CLOSE_MESSAGE } from "../src/main/acpMiniMax";
import type { ProviderKind } from "../src/shared/types";

const fixture = fileURLToPath(new URL("./fixtures/acp-opencode.mjs", import.meta.url));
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
    if (Date.now() > deadline) throw new Error("timed out waiting for ACP fake peer");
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

function sessionOptions(): AcpSessionOptions {
  return {
    makeSpawnSpec(configuration, args) {
      return {
        executable: configuration.executable,
        args: [fixture, ...args],
        cwd: configuration.workingDirectory,
        env: configuration.environment,
      };
    },
  };
}
function baseConfiguration(workspace: string, logPath: string, extra: Partial<AcpSessionConfiguration> = {}): AcpSessionConfiguration {
  return {
    provider: "opencode",
    executable: process.execPath,
    workingDirectory: workspace,
    environment: { ...systemEnv(), ACP_FAKE_LOG: logPath },
    runtimeMode: "supervised",
    interactionMode: "build",
    clientVersion: "acp-test",
    launchSpacingMs: 0,
    ...extra,
  };
}
function tempWorkspace(label: string): { workspace: string; logPath: string } {
  const workspace = mkdtempSync(join(tmpdir(), `tivano-acp-${label}-`));
  const logPath = join(workspace, "fake-peer.jsonl");
  cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));
  return { workspace, logPath };
}

interface CallbackState {
  chunks: string[];
  reasoning: string[];
  tools: Array<Record<string, unknown>>;
  todos: unknown[];
  usage: unknown[];
  approvals: Array<Record<string, unknown> & { providerKey?: string }>;
  questions: Array<{ providerKey: string; questions: unknown[] }>;
  approvalWrites: string[];
  approvalWithdrawals: string[];
  questionWrites: string[];
  questionWithdrawals: string[];
  notices: string[];
  terminal: Promise<"done" | "error" | "interrupted">;
  error?: string;
}
function callbacks(): { cb: ProviderCallbacks; state: CallbackState } {
  let settle!: (value: "done" | "error" | "interrupted") => void;
  const terminal = new Promise<"done" | "error" | "interrupted">((resolve) => { settle = resolve; });
  const state: CallbackState = {
    chunks: [], reasoning: [], tools: [], todos: [], usage: [], approvals: [], questions: [],
    approvalWrites: [], approvalWithdrawals: [], questionWrites: [], questionWithdrawals: [], notices: [], terminal,
  };
  return {
    state,
    cb: {
      onChunk: (_seq, delta) => { state.chunks.push(delta); },
      onApproval: (request) => { state.approvals.push(request as Record<string, unknown> & { providerKey?: string }); },
      onDone: () => settle("done"),
      onError: (message) => { state.error = message; settle("error"); },
      onInterrupted: () => settle("interrupted"),
      onToolActivity: (activity) => { state.tools.push(activity as unknown as Record<string, unknown>); },
      onReasoning: (activity) => { if (activity.delta) state.reasoning.push(activity.delta); },
      onTodos: (steps) => { state.todos.push(steps); },
      onUsage: (usage) => { state.usage.push(usage); },
      onNotice: (text) => { state.notices.push(text); },
      onApprovalAnswerWritten: (key) => { state.approvalWrites.push(key); },
      onApprovalWithdrawn: (key) => { state.approvalWithdrawals.push(key); },
      onQuestion: (request) => { state.questions.push(request); },
      onQuestionAnswered: (key) => { state.questionWrites.push(key); },
      onQuestionWithdrawn: (key) => { state.questionWithdrawals.push(key); },
    },
  };
}
function turnContext(workspace: string, prompt: string, extra: Partial<TurnContext> = {}): TurnContext {
  return {
    prompt,
    threadId: `thread-${prompt}`,
    turnId: `turn-${prompt}`,
    providerId: "opencode",
    workspace: { projectId: "project", directory: workspace },
    runtimeMode: "supervised",
    interactionMode: "build",
    model: "opencode/synthetic-large",
    effort: "high",
    ...extra,
  };
}
function makeProvider(workspace: string, logPath: string, extraEnv: Record<string, string> = {}, seed: Partial<AcpSessionConfiguration> = {}, providerKind: ProviderKind = "opencode"): AcpProvider {
  return new AcpProvider({
    provider: providerKind,
    label: "OpenCode (offline ACP fixture)",
    synthetic: true,
    executable: process.execPath,
    clientVersion: "acp-test",
    environment: { ...systemEnv(), ACP_FAKE_LOG: logPath, ACP_FAKE_PROVIDER: providerKind, ...extraEnv },
    makeConfiguration: () => ({ launchSpacingMs: 0, ...seed }),
    sessionOptions: sessionOptions(),
  });
}
async function disposeProvider(provider: AcpProvider): Promise<void> {
  const result = await provider.dispose();
  expect(result.children.every((child) => child.confirmed)).toBe(true);
}

describe("shared ACP session through the OpenCode fake peer", () => {
  it("starts, authenticates when required, applies model/effort/mode state, streams text/thinking, tools, plans, usage and completes", async () => {
    const { workspace, logPath } = tempWorkspace("basic");
    const provider = makeProvider(workspace, logPath, { ACP_FAKE_AUTH: "1" });
    const { cb, state } = callbacks();
    provider.start(turnContext(workspace, "basic edit"), cb);
    await expect(state.terminal).resolves.toBe("done");

    expect(state.chunks.join("")).toBe("Hello world");
    expect(state.reasoning.join("")).toContain("synthetic thinking");
    expect(state.tools.some((tool) => tool.title === "echo synthetic" && tool.status === "started")).toBe(true);
    expect(state.tools.some((tool) => tool.status === "completed" && String(tool.detail).includes("synthetic command output"))).toBe(true);
    expect(state.tools.some((tool) => tool.kind === "edit" && Array.isArray(tool.paths) && tool.paths[0] === "src/example.txt")).toBe(true);
    expect(state.todos.flat().some((step) => (step as { text?: string }).text === "Stream a fake reply")).toBe(true);
    expect(state.usage).toContainEqual({ usedTokens: 1234, windowTokens: 8192 });
    expect(provider.cachedModelCatalog()?.map((model) => model.id)).toEqual([
      "opencode/synthetic-large",
      "opencode/synthetic-small",
    ]);
    expect(provider.cachedModelCatalog()?.[0]?.efforts).toEqual(["low", "medium", "high"]);

    const log = readLog(logPath);
    expect(log[0]).toMatchObject({ type: "fixture-started", argv: ["acp"] });
    const methods = log.filter((row) => row.type === "request").map((row) => row.method);
    expect(methods.slice(0, 4)).toEqual(["initialize", "session/new", "authenticate", "session/new"]);
    expect(log.some((row) => row.type === "config" && row.configId === "thought_level" && row.value === "high")).toBe(true);
    const prompt = log.find((row) => row.type === "prompt");
    expect(prompt).toMatchObject({ text: "basic edit" });
    await disposeProvider(provider);
  }, 15000);

  it("routes an OpenCode permission request through the adapter and writes the selected option", async () => {
    const { workspace, logPath } = tempWorkspace("approval");
    const provider = makeProvider(workspace, logPath);
    const { cb, state } = callbacks();
    const handle = provider.start(turnContext(workspace, "ask-approval"), cb);
    const approval = await waitFor(() => state.approvals[0]);
    expect(approval.title).toBe("echo approval");
    expect(approval.options).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "allow-once" }),
      expect.objectContaining({ id: "reject-once" }),
    ]));
    handle.resume(true, "allow-once", approval.providerKey);
    await waitFor(() => state.approvalWrites[0]);
    await expect(state.terminal).resolves.toBe("done");
    expect(state.chunks.join("")).toContain("permission:allow-once");
    const response = readLog(logPath).find((row) => row.type === "client-response" && row.request === "perm-1");
    expect(response).toMatchObject({ result: { outcome: { outcome: "selected", optionId: "allow-once" } } });
    expect(state.approvalWithdrawals).toEqual([]);
    await disposeProvider(provider);
  }, 15000);

  it("writes a rejection as the selected option and lets the same ACP turn continue", async () => {
    const { workspace, logPath } = tempWorkspace("approval-reject");
    const provider = makeProvider(workspace, logPath);
    const { cb, state } = callbacks();
    const handle = provider.start(turnContext(workspace, "ask-approval"), cb);
    const approval = await waitFor(() => state.approvals[0]);
    handle.decline?.("reject-once", approval.providerKey);
    await waitFor(() => state.approvalWrites[0]);
    await expect(state.terminal).resolves.toBe("done");
    expect(state.chunks.join("")).toContain("permission:reject-once");
    const response = readLog(logPath).find((row) => row.type === "client-response" && row.request === "perm-1");
    expect(response).toMatchObject({ result: { outcome: { outcome: "selected", optionId: "reject-once" } } });
    expect(state.approvalWithdrawals).toEqual([]);
    await disposeProvider(provider);
  }, 15000);

  it("keeps a form question presented until its answer write is acknowledged", async () => {
    const { workspace, logPath } = tempWorkspace("question-adapter");
    const provider = makeProvider(workspace, logPath, { KIMI_CODE_HOME: join(workspace, "kimi-home") }, {}, "kimi" as ProviderKind);
    const { cb, state } = callbacks();
    const handle = provider.start(turnContext(workspace, "ask-question"), cb);
    const question = await waitFor(() => state.questions[0]);
    handle.answer?.(question.providerKey, {
      region: ["EU"],
      token: ["synthetic-secret"],
    });
    await waitFor(() => state.questionWrites[0]);
    await expect(state.terminal).resolves.toBe("done");
    expect(state.chunks.join("")).toContain("question:accepted");
    expect(state.questionWithdrawals).toEqual([]);
    const response = readLog(logPath).find((row) => row.type === "client-response" && row.request === "question-1");
    expect(response).toMatchObject({
      result: {
        action: "accept",
        content: { region: "eu", token: "synthetic-secret" },
      },
    });
    await disposeProvider(provider);
  }, 15000);

  it("resumes an existing ACP session through session/load instead of opening a new one", async () => {
    const { workspace, logPath } = tempWorkspace("resume");
    const provider = makeProvider(workspace, logPath, {}, { resumeID: "saved-opencode-session" });
    const { cb, state } = callbacks();
    provider.start(turnContext(workspace, "basic"), cb);
    await expect(state.terminal).resolves.toBe("done");
    const methods = readLog(logPath).filter((row) => row.type === "request").map((row) => row.method);
    expect(methods).toContain("session/load");
    expect(methods).not.toContain("session/new");
    await disposeProvider(provider);
  }, 15000);

  it("replaces an exited ACP process with a fresh session on the next turn", async () => {
    const { workspace, logPath } = tempWorkspace("restart");
    const provider = makeProvider(workspace, logPath);
    const threadId = "thread-acp-restart";
    const first = callbacks();
    provider.start(turnContext(workspace, "exit-after-turn", { threadId, turnId: "turn-acp-restart-1" }), first.cb);
    await expect(first.state.terminal).resolves.toBe("done");
    await waitFor(() => readLog(logPath).find((row) => row.type === "fixture-exit"));
    await sleep(150);

    const second = callbacks();
    provider.start(turnContext(workspace, "basic after restart", { threadId, turnId: "turn-acp-restart-2" }), second.cb);
    await expect(second.state.terminal).resolves.toBe("done");

    expect(second.state.error).toBeUndefined();
    expect(second.state.chunks.join("")).toBe("Hello world");
    const log = readLog(logPath);
    expect(log.filter((row) => row.type === "fixture-started")).toHaveLength(2);
    expect(log.filter((row) => row.type === "prompt").map((row) => row.text)).toEqual([
      "exit-after-turn",
      "basic after restart",
    ]);
    await disposeProvider(provider);
  }, 15000);

  it("sends image blocks in the shared session prompt shape", async () => {
    const { workspace, logPath } = tempWorkspace("image");
    const session = new AcpSession(baseConfiguration(workspace, logPath), sessionOptions());
    cleanups.push(async () => { await session.stopAndWait(2000); });
    await session.start();
    const events: AcpSessionEvent[] = [];
    session.onEvent = (event) => events.push(event);
    await session.send({
      text: "image basic",
      images: [{ mimeType: "image/png", data: "c3ludGhldGlj" }],
      runtimeMode: "supervised",
      interactionMode: "build",
    });
    await waitFor(() => events.find((event) => event.type === "turnCompleted"));
    const prompt = readLog(logPath).find((row) => row.type === "prompt");
    expect(prompt?.images).toEqual([{ mimeType: "image/png", bytes: 12 }]);
    await session.stopAndWait(2000);
  }, 15000);

  it("cancels a live prompt with session/cancel and completes it as interrupted", async () => {
    const { workspace, logPath } = tempWorkspace("cancel");
    const session = new AcpSession(baseConfiguration(workspace, logPath), sessionOptions());
    cleanups.push(async () => { await session.stopAndWait(2000); });
    await session.start();
    const events: AcpSessionEvent[] = [];
    session.onEvent = (event) => events.push(event);
    await session.send({ text: "cancel-me", runtimeMode: "supervised", interactionMode: "build" });
    await waitFor(() => events.find((event) => event.type === "messageDelta"));
    await session.interrupt();
    const terminal = await waitFor(() => events.find((event) => event.type === "turnCompleted"));
    expect(terminal).toMatchObject({ status: "interrupted" });
    expect(readLog(logPath).some((row) => row.type === "notification" && row.method === "session/cancel")).toBe(true);
    await session.stopAndWait(2000);
  }, 15000);
});

describe("shared ACP question forms through a capability-enabled fake peer", () => {
  it("presents elicitation/create as questions and writes schema-shaped answers", async () => {
    const { workspace, logPath } = tempWorkspace("question");
    const config = baseConfiguration(workspace, logPath, {
      provider: "kimi" as ProviderKind,
      environment: { ...systemEnv(), ACP_FAKE_LOG: logPath, ACP_FAKE_PROVIDER: "kimi", KIMI_CODE_HOME: join(workspace, "kimi-home") },
    });
    const session = new AcpSession(config, sessionOptions());
    cleanups.push(async () => { await session.stopAndWait(2000); });
    const events: AcpSessionEvent[] = [];
    session.onEvent = (event) => events.push(event);
    await session.start();
    await session.send({ text: "ask-question", runtimeMode: "supervised", interactionMode: "build" });
    const question = await waitFor(() => events.find((event) => event.type === "question"));
    if (question.type !== "question") throw new Error("unreachable");
    expect(question.request.questions.map((q) => q.id).sort()).toEqual(["region", "token"]);
    const written = new Promise<boolean>((resolve) => {
      session.answerQuestion(question.request.id, {
        region: ["EU"],
        token: ["synthetic-secret"],
      }, {}, resolve);
    });
    await expect(written).resolves.toBe(true);
    const terminal = await waitFor(() => events.find((event) => event.type === "turnCompleted"));
    expect(terminal).toMatchObject({ status: "completed" });
    const response = readLog(logPath).find((row) => row.type === "client-response" && row.request === "question-1");
    expect(response).toMatchObject({
      result: {
        action: "accept",
        content: { region: "eu", token: "synthetic-secret" },
      },
    });
    await session.stopAndWait(2000);
  }, 15000);
});

describe("Grok Build ACP provider through the offline fake peer", () => {
  it("probes the provider-owned catalog through a temporary session without sending a prompt", async () => {
    const { workspace, logPath } = tempWorkspace("grok-catalog");
    const provider = makeProvider(workspace, logPath, { ACP_FAKE_SPEED_VARIANTS: "1" }, {}, "grok");
    const catalog = await provider.modelCatalog();
    expect(catalog?.map((row) => row.id)).toEqual(["grok-code-fast-1"]);
    expect(catalog?.[0]).toMatchObject({
      name: "Grok Code Fast 1",
      fastTier: "fast",
      variants: [
        { id: "grok-code-fast-1", isFast: false },
        { id: "grok-code-fast-1-fast", isFast: true },
      ],
    });
    const log = readLog(logPath);
    expect(log.some((row) => row.type === "fixture-started")).toBe(true);
    expect(log.some((row) => row.type === "prompt")).toBe(false);
    await disposeProvider(provider);
  }, 15000);

  it("launches with Grok's permission arguments, deduplicates additional directories, folds speed variants, and wires effort/Fast state", async () => {
    const { workspace, logPath } = tempWorkspace("grok-basic");
    const extra = join(workspace, "extra-dir");
    const provider = makeProvider(
      workspace,
      logPath,
      { ACP_FAKE_SPEED_VARIANTS: "1" },
      { additionalDirectories: [extra, extra, workspace] },
      "grok",
    );
    const { cb, state } = callbacks();
    provider.start(turnContext(workspace, "grok basic edit", {
      providerId: "grok",
      model: "grok-code-fast-1",
      effort: "high",
      serviceTier: "true",
    }), cb);
    await expect(state.terminal).resolves.toBe("done");
    expect(state.chunks.join("")).toBe("Hello world");

    const catalog = provider.cachedModelCatalog();
    expect(catalog?.map((row) => row.id)).toEqual(["grok-code-fast-1"]);
    expect(catalog?.[0]).toMatchObject({
      name: "Grok Code Fast 1",
      fastTier: "fast",
      variants: [
        { id: "grok-code-fast-1", isFast: false },
        { id: "grok-code-fast-1-fast", isFast: true },
      ],
    });
    expect(catalog?.[0]?.efforts).toEqual(["low", "medium", "high", "xhigh"]);

    const log = readLog(logPath);
    expect(log[0]).toMatchObject({
      type: "fixture-started",
      argv: ["--permission-mode", "default", "--add-dir", extra, "agent", "stdio"],
    });
    const modelWrite = log.find((row) => row.type === "config" && row.configId === "model");
    expect(modelWrite).toMatchObject({ value: "grok-code-fast-1-fast" });
    const effortWrite = log.find((row) => row.type === "config" && row.configId === "thought_level");
    expect(effortWrite).toMatchObject({ value: "high" });
    await disposeProvider(provider);
  }, 15000);

  it("resumes through session/load with the persisted provider session id", async () => {
    const { workspace, logPath } = tempWorkspace("grok-resume");
    const provider = makeProvider(workspace, logPath, {}, { resumeID: "saved-grok-session" }, "grok");
    const { cb, state } = callbacks();
    provider.start(turnContext(workspace, "grok resume", { providerId: "grok" }), cb);
    await expect(state.terminal).resolves.toBe("done");
    const methods = readLog(logPath).filter((row) => row.type === "request").map((row) => row.method);
    expect(methods).toContain("session/load");
    expect(methods).not.toContain("session/resume");
    expect(methods.filter((method) => method === "session/new")).toHaveLength(0);
    await disposeProvider(provider);
  }, 15000);

  it("does not auto-authenticate Grok; it asks the user to sign in through provider settings", async () => {
    const { workspace, logPath } = tempWorkspace("grok-auth");
    const provider = makeProvider(workspace, logPath, { ACP_FAKE_AUTH: "1" }, {}, "grok");
    const { cb, state } = callbacks();
    provider.start(turnContext(workspace, "grok auth", { providerId: "grok" }), cb);
    await expect(state.terminal).resolves.toBe("error");
    expect(state.error).toContain("Sign in to Grok Build in Settings › Provider management");
    const methods = readLog(logPath).filter((row) => row.type === "request").map((row) => row.method);
    expect(methods).not.toContain("authenticate");
    await disposeProvider(provider);
  }, 15000);

  it("rejects image prompts unless the Grok agent advertises image input", async () => {
    const { workspace, logPath } = tempWorkspace("grok-image-reject");
    const environment = { ...systemEnv(), ACP_FAKE_LOG: logPath, ACP_FAKE_NO_IMAGE: "1" };
    const session = new AcpSession(
      baseConfiguration(workspace, logPath, { provider: "grok", environment }),
      sessionOptions(),
    );
    cleanups.push(async () => { await session.stopAndWait(2000); });
    await session.start();
    await expect(session.send({
      text: "image rejected",
      images: [{ mimeType: "image/png", data: "c3ludGhldGlj" }],
      runtimeMode: "supervised",
      interactionMode: "build",
    })).rejects.toThrow("This version of Grok Build CLI does not accept images. Update Grok Build CLI to send images.");
    expect(readLog(logPath).some((row) => row.type === "request" && row.method === "session/prompt")).toBe(false);
    await session.stopAndWait(2000);
  }, 15000);

  it("maps Grok's frozen FS_NOT_FOUND session/load error to AcpSessionLostError", async () => {
    const { workspace, logPath } = tempWorkspace("grok-lost-session");
    const environment = { ...systemEnv(), ACP_FAKE_LOG: logPath, ACP_FAKE_LOST_SESSION: "1" };
    const session = new AcpSession(
      baseConfiguration(workspace, logPath, { provider: "grok", environment, resumeID: "missing-grok-session" }),
      sessionOptions(),
    );
    cleanups.push(async () => { await session.stopAndWait(2000); });
    await expect(session.start()).rejects.toBeInstanceOf(AcpSessionLostError);
    const methods = readLog(logPath).filter((row) => row.type === "request").map((row) => row.method);
    expect(methods).toContain("session/load");
    expect(methods).not.toContain("session/new");
    await session.stopAndWait(2000);
  }, 15000);
});

describe("P2-92 provider-specific ACP fake peers", () => {
  it("Command Code catalog probing walks effort scales, restores the original model, and never sends a prompt", async () => {
    const { workspace, logPath } = tempWorkspace("command-catalog");
    const provider = makeProvider(workspace, logPath, {}, {}, "commandcode");
    const catalog = await provider.modelCatalog();
    expect(catalog?.map((row) => row.id)).toEqual(["command-large", "command-small"]);
    expect(catalog?.map((row) => row.efforts)).toEqual([
      ["low", "medium", "high"],
      ["low", "medium", "high"],
    ]);
    expect(catalog?.[0]?.isDefault).toBe(true);
    expect(catalog?.[1]?.isDefault).toBe(false);
    const log = readLog(logPath);
    expect(log.some((row) => row.type === "prompt")).toBe(false);
    expect(log.some((row) => row.type === "config" && row.configId === "mode")).toBe(false);
    const modelWrites = log.filter((row) => row.type === "config" && row.configId === "model").map((row) => row.value);
    expect(modelWrites).toEqual(["command-small", "command-large"]);
    await disposeProvider(provider);
  }, 15000);

  it("DeepSeek Harness catalog probing filters keyless routes and restores the original route-qualified model", async () => {
    const { workspace, logPath } = tempWorkspace("dsh-catalog");
    const provider = makeProvider(workspace, logPath, {}, {}, "dsh");
    const catalog = await provider.modelCatalog();
    expect(catalog?.map((row) => row.id)).toEqual([
      '["deepseek-account","deepseek-flash"]',
      '["deepseek-account","deepseek-v4-pro"]',
    ]);
    expect(catalog?.map((row) => row.efforts)).toEqual([
      ["low", "medium", "high"],
      ["low", "medium", "high"],
    ]);
    expect(catalog?.[0]?.isDefault).toBe(true);
    const log = readLog(logPath);
    expect(log.some((row) => row.type === "prompt")).toBe(false);
    const modelWrites = log.filter((row) => row.type === "config" && row.configId === "model").map((row) => row.value);
    expect(modelWrites).toEqual(['["deepseek-account","deepseek-v4-pro"]', '["deepseek-account","deepseek-flash"]']);
    await disposeProvider(provider);
  }, 15000);

  it("MiniMax Code catalog probing applies no persisted permission and sends no prompt", async () => {
    const { workspace, logPath } = tempWorkspace("minimax-catalog");
    const provider = makeProvider(workspace, logPath, {}, {}, "minimaxCode");
    const catalog = await provider.modelCatalog();
    expect(catalog?.map((row) => row.id)).toEqual(["MiniMax-M2.5", "MiniMax-M2.5:thinking"]);
    expect(catalog?.map((row) => row.efforts)).toEqual([
      ["low", "medium", "high"],
      ["low", "medium", "high"],
    ]);
    const log = readLog(logPath);
    expect(log.some((row) => row.type === "prompt")).toBe(false);
    expect(log.some((row) => row.type === "config" && row.configId === "permissionMode")).toBe(false);
    await disposeProvider(provider);
  }, 15000);

  it("DeepSeek Harness resumes exactly, receives its permission environment, and filters route-qualified models without a key", async () => {
    const { workspace, logPath } = tempWorkspace("dsh");
    const provider = makeProvider(workspace, logPath, {}, { resumeID: "saved-dsh-session" }, "dsh");
    const { cb, state } = callbacks();
    provider.start(turnContext(workspace, "dsh basic", {
      providerId: "dsh",
      model: '["deepseek-account","deepseek-flash"]',
    }), cb);
    await expect(state.terminal).resolves.toBe("done");

    const catalog = provider.cachedModelCatalog();
    expect(catalog?.map((row) => row.id)).toEqual([
      '["deepseek-account","deepseek-flash"]',
      '["deepseek-account","deepseek-v4-pro"]',
    ]);
    expect(catalog?.map((row) => row.name)).toEqual(["V4.1 Flash", "V4 Pro"]);
    expect(catalog?.[0]?.isDefault).toBe(true);

    const log = readLog(logPath);
    expect(log[0]).toMatchObject({ type: "fixture-started", argv: ["--profile", "acp"], permissionMode: "workspace-write" });
    const methods = log.filter((row) => row.type === "request").map((row) => row.method);
    expect(methods).toContain("session/resume");
    expect(methods).not.toContain("session/load");
    expect(methods).not.toContain("session/new");
    expect(log.some((row) => row.type === "config" && row.configId === "mode")).toBe(false);
    await disposeProvider(provider);
  }, 15000);

  it("MiniMax Code validates its handshake, resumes, applies process permission, exact model and exact effort", async () => {
    const { workspace, logPath } = tempWorkspace("minimax");
    const provider = makeProvider(workspace, logPath, {}, { resumeID: "saved-minimax-session" }, "minimaxCode");
    const { cb, state } = callbacks();
    provider.start(turnContext(workspace, "minimax basic", {
      providerId: "minimaxCode",
      model: "MiniMax-M2.5",
      effort: "high",
    }), cb);
    await expect(state.terminal).resolves.toBe("done");

    expect(provider.cachedModelCatalog()?.map((row) => row.id)).toEqual([
      "MiniMax-M2.5",
      "MiniMax-M2.5:thinking",
    ]);
    const log = readLog(logPath);
    const methods = log.filter((row) => row.type === "request").map((row) => row.method);
    expect(methods).toContain("session/resume");
    expect(methods).not.toContain("session/load");
    expect(log.some((row) => row.type === "config" && row.configId === "permissionMode" && row.value === "default")).toBe(true);
    expect(log.some((row) => row.type === "config" && row.configId === "reasoning_effort" && row.value === "high")).toBe(true);
    await disposeProvider(provider);
  }, 15000);

  it("MiniMax Code treats scalar rawOutput as tool output", async () => {
    const { workspace, logPath } = tempWorkspace("minimax-raw");
    const provider = makeProvider(workspace, logPath, {}, {}, "minimaxCode");
    const { cb, state } = callbacks();
    provider.start(turnContext(workspace, "minimax-raw", {
      providerId: "minimaxCode",
      model: "MiniMax-M2.5",
    }), cb);
    await expect(state.terminal).resolves.toBe("done");
    expect(state.tools.some((tool) => tool.status === "completed" && String(tool.detail).includes("synthetic raw minimax output"))).toBe(true);
    await disposeProvider(provider);
  }, 15000);

  it("MiniMax Code reports process exit with fixed text instead of provider stderr", async () => {
    const { workspace, logPath } = tempWorkspace("minimax-exit");
    const environment = { ...systemEnv(), ACP_FAKE_LOG: logPath, ACP_FAKE_PROVIDER: "minimaxCode" };
    const session = new AcpSession(
      baseConfiguration(workspace, logPath, { provider: "minimaxCode", environment }),
      sessionOptions(),
    );
    cleanups.push(async () => { await session.stopAndWait(2000); });
    await session.start();
    const events: AcpSessionEvent[] = [];
    session.onEvent = (event) => events.push(event);
    await session.send({ text: "exit-after-turn", runtimeMode: "supervised", interactionMode: "build" });
    await waitFor(() => events.find((event) => event.type === "exited"));
    const exited = events.find((event) => event.type === "exited");
    expect(exited).toMatchObject({ error: MINIMAX_CLOSE_MESSAGE });
    expect(JSON.stringify(events)).not.toContain("synthetic provider stderr detail");
    await session.stopAndWait(2000);
  }, 15000);

  it("Command Code resumes, applies the frozen session mode map, and auto-approves a proven read-only shell command in auto mode", async () => {
    const { workspace, logPath } = tempWorkspace("commandcode");
    const provider = makeProvider(workspace, logPath, {}, { resumeID: "saved-command-session" }, "commandcode");
    const { cb, state } = callbacks();
    provider.start(turnContext(workspace, "ask-readonly-approval", {
      providerId: "commandcode",
      model: "command-large",
      runtimeMode: "auto",
    }), cb);
    await expect(state.terminal).resolves.toBe("done");

    expect(state.approvals).toEqual([]);
    expect(state.chunks.join("")).toContain("permission:allow-once");
    const log = readLog(logPath);
    const methods = log.filter((row) => row.type === "request").map((row) => row.method);
    expect(methods).toContain("session/resume");
    expect(methods).not.toContain("session/load");
    expect(log.some((row) => row.type === "config" && row.configId === "mode" && row.value === "auto-accept")).toBe(true);
    const response = log.find((row) => row.type === "client-response" && row.request === "perm-1");
    expect(response).toMatchObject({ result: { outcome: { outcome: "selected", optionId: "allow-once" } } });
    await disposeProvider(provider);
  }, 15000);

  it("Command Code reports input, output and cached-input token-spend accounting", async () => {
    const { workspace, logPath } = tempWorkspace("commandcode-spend");
    const environment = { ...systemEnv(), ACP_FAKE_LOG: logPath, ACP_FAKE_PROVIDER: "commandcode" };
    const session = new AcpSession(
      baseConfiguration(workspace, logPath, { provider: "commandcode", environment }),
      sessionOptions(),
    );
    cleanups.push(async () => { await session.stopAndWait(2000); });
    await session.start();
    const events: AcpSessionEvent[] = [];
    session.onEvent = (event) => events.push(event);
    await session.send({ text: "command spend", runtimeMode: "supervised", interactionMode: "build" });
    await waitFor(() => events.find((event) => event.type === "turnCompleted"));
    expect(events).toContainEqual({
      type: "tokenSpend",
      totalTokens: 23,
      inputTokens: 11,
      outputTokens: 7,
      cachedInputTokens: 3,
      model: "command-large",
    });
    await session.stopAndWait(2000);
  }, 15000);

  it("Command Code emits usage-limit state and the reset-aware provider message", async () => {
    const { workspace, logPath } = tempWorkspace("commandcode-usage");
    const environment = { ...systemEnv(), ACP_FAKE_LOG: logPath, ACP_FAKE_PROVIDER: "commandcode" };
    const session = new AcpSession(
      baseConfiguration(workspace, logPath, { provider: "commandcode", environment }),
      sessionOptions(),
    );
    cleanups.push(async () => { await session.stopAndWait(2000); });
    await session.start();
    const events: AcpSessionEvent[] = [];
    session.onEvent = (event) => events.push(event);
    await session.send({ text: "usage-limit", runtimeMode: "supervised", interactionMode: "build" });
    await waitFor(() => events.find((event) => event.type === "turnCompleted"));
    expect(events.some((event) => event.type === "usageLimit" && event.resetsAt === Date.parse("2027-01-02T03:04:05.000Z"))).toBe(true);
    expect(events).toContainEqual({
      type: "turnCompleted",
      status: "failed",
      error: "Synthetic Command Code usage window is exhausted.",
    });
    await session.stopAndWait(2000);
  }, 15000);
});

describe("DeepSeek Harness guarded final reports", () => {
  it("writes Tivano's report guard patch and waits for the synthetic ready notification before sending", async () => {
    const { workspace, logPath } = tempWorkspace("dsh-report-guard");
    const stateDirectory = join(workspace, "state");
    const environment = {
      ...systemEnv(),
      ACP_FAKE_LOG: logPath,
      ACP_FAKE_PROVIDER: "dsh",
      ACP_FAKE_REPORT_GUARD: "1",
    };
    const session = new AcpSession(
      baseConfiguration(workspace, logPath, {
        provider: "dsh",
        environment,
        stateDirectory,
        dshFinalReport: true,
      }),
      sessionOptions(),
    );
    cleanups.push(async () => { await session.stopAndWait(2000); });
    await session.start();
    const events: AcpSessionEvent[] = [];
    session.onEvent = (event) => events.push(event);
    await session.send({ text: "final report", runtimeMode: "supervised", interactionMode: "build", isFinalReport: true });
    await waitFor(() => events.find((event) => event.type === "turnCompleted"));
    expect(events).toContainEqual({ type: "turnCompleted", status: "completed" });
    const started = readLog(logPath)[0] ?? {};
    expect(started.type).toBe("fixture-started");
    expect(started.argv).toContain("--profile");
    expect(started.argv).toContain("--patch");
    expect(readFileSync(join(stateDirectory, "tivano-patches", "report-guard.mjs"), "utf8")).toContain("tivano/report_guard_ready");
    expect(readFileSync(join(stateDirectory, "tivano-patches", "report-guard.yml"), "utf8")).toContain("tivano-report-guard");
    await session.stopAndWait(2000);
  }, 15000);
});

describe("P2-93 Devin ACP fake peer", () => {
  it("maps every frozen runtime mode onto Devin's launch arguments at the process boundary", async () => {
    const cases = [
      ["supervised", false, ["--permission-mode", "auto", "acp"]],
      ["autoAcceptEdits", false, ["--permission-mode", "accept-edits", "acp"]],
      ["autoAcceptEdits", true, ["--permission-mode", "auto", "acp"]],
      ["auto", false, ["--permission-mode", "smart", "acp"]],
      ["fullAccess", false, ["--permission-mode", "dangerous", "acp"]],
    ] as const;
    for (const [runtimeMode, deniesShell, argv] of cases) {
      const { workspace, logPath } = tempWorkspace(`devin-${runtimeMode}-${deniesShell}`);
      const provider = makeProvider(workspace, logPath, {}, {}, "devin");
      const { cb, state } = callbacks();
      provider.start(turnContext(workspace, `devin ${runtimeMode} ${deniesShell}`, {
        providerId: "devin",
        runtimeMode,
        deniesShell,
      }), cb);
      await expect(state.terminal).resolves.toBe("done");
      expect(readLog(logPath)[0]).toMatchObject({ type: "fixture-started", argv });
      await disposeProvider(provider);
    }
  }, 30000);

  it("auto-authenticates, folds named speed variants, resolves the exact Fast id, and does not walk efforts", async () => {
    const { workspace, logPath } = tempWorkspace("devin-basic");
    const provider = makeProvider(workspace, logPath, {
      ACP_FAKE_AUTH: "1",
      ACP_FAKE_SPEED_VARIANTS: "1",
    }, {}, "devin");
    const { cb, state } = callbacks();
    provider.start(turnContext(workspace, "devin basic edit", {
      providerId: "devin",
      model: "devin-synthetic",
      effort: "high",
      serviceTier: "true",
    }), cb);
    await expect(state.terminal).resolves.toBe("done");
    expect(state.chunks.join("")).toBe("Hello world");

    const catalog = provider.cachedModelCatalog();
    expect(catalog?.map((row) => row.id)).toEqual(["devin-synthetic"]);
    expect(catalog?.[0]).toMatchObject({
      name: "Devin Synthetic",
      fastTier: "fast",
      variants: [
        { id: "devin-synthetic", isFast: false },
        { id: "devin-synthetic-fast", isFast: true },
      ],
    });

    const log = readLog(logPath);
    const methods = log.filter((row) => row.type === "request").map((row) => row.method);
    expect(methods).toContain("authenticate");
    expect(log[0]).toMatchObject({
      type: "fixture-started",
      argv: ["--permission-mode", "auto", "acp"],
    });
    const modelWrites = log.filter((row) => row.type === "config" && row.configId === "model").map((row) => row.value);
    expect(modelWrites).toEqual(["devin-synthetic-fast"]);
    const effortWrite = log.find((row) => row.type === "config" && row.configId === "thought_level");
    expect(effortWrite).toMatchObject({ value: "high" });
    await disposeProvider(provider);
  }, 15000);

  it("seeds Devin's last known variant families so Fast resolves before the agent list arrives", async () => {
    const { workspace, logPath } = tempWorkspace("devin-seeded-catalog");
    const probeLogPath = join(workspace, "probe-peer.jsonl");
    const environment: Record<string, string> = {
      ...systemEnv(),
      ACP_FAKE_LOG: probeLogPath,
      ACP_FAKE_PROVIDER: "devin",
      ACP_FAKE_SPEED_VARIANTS: "1",
    };
    const provider = new AcpProvider({
      provider: "devin",
      label: "Devin (offline ACP fixture)",
      synthetic: true,
      executable: process.execPath,
      clientVersion: "acp-test",
      environment,
      makeConfiguration: () => ({ launchSpacingMs: 0 }),
      sessionOptions: sessionOptions(),
    });
    const probed = await provider.modelCatalog();
    expect(probed?.map((row) => row.id)).toEqual(["devin-synthetic"]);

    environment.ACP_FAKE_LOG = logPath;
    environment.ACP_FAKE_NO_SESSION_MODELS = "1";
    const { cb, state } = callbacks();
    provider.start(turnContext(workspace, "devin seeded fast", {
      providerId: "devin",
      model: "devin-synthetic",
      effort: "high",
      serviceTier: "true",
    }), cb);
    await expect(state.terminal).resolves.toBe("done");
    const modelWrite = readLog(logPath).find((row) => row.type === "config" && row.configId === "model");
    expect(modelWrite).toMatchObject({ value: "devin-synthetic-fast" });
    await disposeProvider(provider);
  }, 20000);

  it("probes the session-owned catalog without a prompt and never walks effort scales", async () => {
    const { workspace, logPath } = tempWorkspace("devin-catalog");
    const provider = makeProvider(workspace, logPath, { ACP_FAKE_SPEED_VARIANTS: "1" }, {}, "devin");
    const catalog = await provider.modelCatalog();
    expect(catalog?.map((row) => row.id)).toEqual(["devin-synthetic"]);
    expect(catalog?.[0]).toMatchObject({
      name: "Devin Synthetic",
      fastTier: "fast",
      variants: [
        { id: "devin-synthetic", isFast: false },
        { id: "devin-synthetic-fast", isFast: true },
      ],
    });
    const log = readLog(logPath);
    expect(log.some((row) => row.type === "fixture-started")).toBe(true);
    expect(log.some((row) => row.type === "prompt")).toBe(false);
    expect(log.some((row) => row.type === "config" && row.configId === "model")).toBe(false);
    await disposeProvider(provider);
  }, 15000);
});
