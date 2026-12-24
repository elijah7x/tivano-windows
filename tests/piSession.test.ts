// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-95 Pi/omp line-RPC session tests. Every peer is tests/fixtures/pi-rpc.mjs,
// an offline synthetic process: no real CLI, credentials, network or provider
// data is touched.

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderCallbacks, TurnContext } from "../src/main/provider";
import { PiProvider } from "../src/main/piProvider";
import { PiRpcSession, probeOmpModelCatalog, probePiModelCatalog, type PiSessionOptions } from "../src/main/piRpcSession";
import { detectOmpExecutable, detectPiLaunch, installPiGateExtension } from "../src/main/piRuntimeConfig";

const fixture = fileURLToPath(new URL("./fixtures/pi-rpc.mjs", import.meta.url));
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function waitFor<T>(read: () => T | undefined, timeoutMs = 5000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting for Pi fake peer");
    await sleep(10);
  }
}
function systemEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  if (process.platform === "win32")
    for (const key of ["SystemRoot", "SystemDrive", "windir"])
      if (process.env[key]) env[key] = process.env[key]!;
  return env;
}
function readLog(path: string): Array<Record<string, unknown>> {
  try {
    return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}
function tempWorkspace(label: string): { workspace: string; logPath: string; support: string } {
  const workspace = mkdtempSync(join(tmpdir(), `tivano-pi-${label}-`));
  const support = join(workspace, "support");
  const logPath = join(workspace, "fake-peer.jsonl");
  cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));
  return { workspace, logPath, support };
}
function sessionOptions(): PiSessionOptions {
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
interface CallbackState {
  chunks: string[];
  reasoning: string[];
  plans: string[];
  tools: Array<Record<string, unknown>>;
  usage: unknown[];
  tokenSpend: number[];
  piUsage: unknown[];
  sessionCosts: number[];
  todos: Array<Array<Record<string, unknown>>>;
  approvals: Array<Record<string, unknown> & { providerKey?: string }>;
  questions: Array<{ providerKey: string; questions: Array<Record<string, unknown>> }>;
  approvalWrites: string[];
  approvalWithdrawals: string[];
  questionWrites: string[];
  questionWithdrawals: string[];
  notices: string[];
  limits: unknown[];
  terminal: Promise<"done" | "error" | "interrupted">;
  error?: string;
}
function callbacks(): { cb: ProviderCallbacks; state: CallbackState } {
  let settle!: (value: "done" | "error" | "interrupted") => void;
  const terminal = new Promise<"done" | "error" | "interrupted">((resolve) => { settle = resolve; });
  const state: CallbackState = {
    chunks: [], reasoning: [], plans: [], tools: [], usage: [], tokenSpend: [], piUsage: [], sessionCosts: [], todos: [], approvals: [], questions: [],
    approvalWrites: [], approvalWithdrawals: [], questionWrites: [], questionWithdrawals: [], notices: [], limits: [], terminal,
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
      onPlan: (activity) => { if (activity.finalText) state.plans.push(activity.finalText); },
      onUsage: (usage) => { state.usage.push(usage); },
      onTokenSpend: (tokens) => { state.tokenSpend.push(tokens); },
      onPiUsage: (snapshot) => { state.piUsage.push(snapshot); },
      onPiSessionCost: (cost) => { state.sessionCosts.push(cost); },
      onTodos: (steps) => { state.todos.push(steps as unknown as Array<Record<string, unknown>>); },
      onUsageLimit: (resetsAt) => { state.limits.push(resetsAt); },
      onNotice: (text) => { state.notices.push(text); },
      onApprovalAnswerWritten: (key) => { state.approvalWrites.push(key); },
      onApprovalWithdrawn: (key) => { state.approvalWithdrawals.push(key); },
      onQuestion: (request) => { state.questions.push(request as unknown as { providerKey: string; questions: Array<Record<string, unknown>> }); },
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
    providerId: "pi",
    workspace: { projectId: "project", directory: workspace },
    runtimeMode: "supervised",
    interactionMode: "build",
    model: "synthetic/large",
    effort: "high",
    ...extra,
  };
}
function makeProvider(workspace: string, logPath: string, support: string): PiProvider {
  return new PiProvider({
    provider: "pi",
    label: "Pi (offline fixture)",
    synthetic: true,
    executable: process.execPath,
    environment: { ...systemEnv(), PI_FAKE_LOG: logPath },
    supportDirectory: support,
    sessionOptions: sessionOptions(),
  });
}
async function disposeProvider(provider: PiProvider): Promise<void> {
  const result = await provider.dispose();
  expect(result.children.every((child) => child.confirmed)).toBe(true);
}

function makeOmpProvider(workspace: string, logPath: string, support: string, extraEnv: Record<string, string> = {}): PiProvider {
  return new PiProvider({
    provider: "omp",
    label: "omp (offline fixture)",
    synthetic: true,
    executable: process.execPath,
    environment: { ...systemEnv(), PI_FAKE_LOG: logPath, ...extraEnv },
    supportDirectory: support,
    sessionOptions: sessionOptions(),
  });
}
function ompTurnContext(workspace: string, prompt: string, extra: Partial<TurnContext> = {}): TurnContext {
  return turnContext(workspace, prompt, { providerId: "omp", ...extra });
}

describe("Pi line-RPC session through the offline fake peer", () => {
  it("starts with the gate extension, streams text/thinking/tools/usage, and completes", async () => {
    const { workspace, logPath, support } = tempWorkspace("basic");
    const provider = makeProvider(workspace, logPath, support);
    const usageEvents: Array<Record<string, unknown> | undefined> = [];
    (provider as unknown as { opts: { onPiUsage?: (id: string, snapshot: Record<string, unknown> | undefined) => void } }).opts.onPiUsage = (_id, snapshot) => { usageEvents.push(snapshot); };
    const { cb, state } = callbacks();
    provider.start(turnContext(workspace, "basic"), cb);
    await expect(state.terminal).resolves.toBe("done");

    expect(state.chunks.join("")).toBe("Hello world");
    expect(state.reasoning.join("")).toContain("synthetic thinking");
    expect(state.tools.some((tool) => tool.title === "echo synthetic" && tool.status === "started")).toBe(true);
    expect(state.tools.some((tool) => tool.status === "completed" && String(tool.detail).includes("synthetic output"))).toBe(true);
    expect(state.tokenSpend).toContain(135);

    const log = readLog(logPath);
    expect(log[0]).toMatchObject({ type: "fixture-started" });
    expect((log[0]?.argv as string[]).slice(0, 2)).toEqual(["--mode", "rpc"]);
    const prompt = log.find((row) => row.type === "prompt");
    expect(prompt).toMatchObject({ text: "basic" });
    expect(prompt?.gate).toMatchObject({ runtimeMode: "supervised", interactionMode: "build", finalReport: false });
    expect(existsSync(installPiGateExtension(support))).toBe(true);
    await disposeProvider(provider);
  }, 15000);

  it("routes a gate approval, writes Allow for session, and auto-allows the same command kind", async () => {
    const { workspace, logPath, support } = tempWorkspace("approval");
    const provider = makeProvider(workspace, logPath, support);
    const { cb, state } = callbacks();
    const handle = provider.start(turnContext(workspace, "approval-twice"), cb);
    const approval = await waitFor(() => state.approvals[0]);
    expect(approval).toMatchObject({ kind: "command", title: "echo approval-1" });
    handle.resume(true, "always", approval.providerKey);
    await expect(state.terminal).resolves.toBe("done");
    expect(state.approvals).toHaveLength(1);
    expect(state.approvalWrites).toEqual([approval.providerKey]);
    const answers = readLog(logPath).filter((row) => row.type === "gate-answer").map((row) => (row.answer as { value?: string }).value);
    expect(answers).toEqual(["Allow for session", "Allow"]);
    expect(state.chunks.join("")).toContain("approvals done");
    await disposeProvider(provider);
  }, 15000);

  it("round-trips an ask_user question through the adapter", async () => {
    const { workspace, logPath, support } = tempWorkspace("question");
    const provider = makeProvider(workspace, logPath, support);
    const { cb, state } = callbacks();
    const handle = provider.start(turnContext(workspace, "ask-user"), cb);
    const question = await waitFor(() => state.questions[0]);
    expect(question.questions[0]).toMatchObject({ id: "choice", prompt: "Which color?" });
    handle.answer?.(question.providerKey, { choice: ["Blue"] });
    await expect(state.terminal).resolves.toBe("done");
    expect(state.questionWrites).toEqual([question.providerKey]);
    expect(state.chunks.join("")).toContain("answer:Blue");
    const inbound = readLog(logPath).find((row) => row.type === "inbound" && (row.row as { type?: string }).type === "extension_ui_response");
    expect((inbound?.row as { answers?: Record<string, string[]> }).answers).toEqual({ choice: ["Blue"] });
    await disposeProvider(provider);
  }, 15000);

  it("withdraws a pending gate card when the provider cancels its UI request", async () => {
    const { workspace, logPath, support } = tempWorkspace("cancel");
    const provider = makeProvider(workspace, logPath, support);
    const { cb, state } = callbacks();
    provider.start(turnContext(workspace, "cancel-request"), cb);
    const approval = await waitFor(() => state.approvals[0]);
    await waitFor(() => state.approvalWithdrawals[0]);
    expect(state.approvalWithdrawals).toEqual([approval.providerKey]);
    await expect(state.terminal).resolves.toBe("done");
    await disposeProvider(provider);
  }, 15000);

  it("maps plan mode's last markdown answer to the plan lane", async () => {
    const { workspace, logPath, support } = tempWorkspace("plan");
    const provider = makeProvider(workspace, logPath, support);
    const { cb, state } = callbacks();
    provider.start(turnContext(workspace, "plan", { interactionMode: "plan" }), cb);
    await expect(state.terminal).resolves.toBe("done");
    expect(state.plans).toEqual(["1. inspect\n2. implement"]);
    const prompt = readLog(logPath).find((row) => row.type === "prompt");
    expect(prompt?.gate).toMatchObject({ interactionMode: "plan" });
    await disposeProvider(provider);
  }, 15000);

  it("maps Pi error text through the shared usage-limit signal", async () => {
    const { workspace, logPath, support } = tempWorkspace("limit");
    const provider = makeProvider(workspace, logPath, support);
    const { cb, state } = callbacks();
    provider.start(turnContext(workspace, "usage-limit"), cb);
    await expect(state.terminal).resolves.toBe("error");
    expect(state.limits.length).toBe(1);
    expect(state.error).toContain("usage limit");
    await disposeProvider(provider);
  }, 15000);

  it("probes the Pi model catalog without sending a prompt", async () => {
    const { workspace, logPath } = tempWorkspace("catalog");
    const models = await probePiModelCatalog({
      executable: process.execPath,
      workingDirectory: workspace,
      environment: { ...systemEnv(), PI_FAKE_LOG: logPath },
    }, sessionOptions());
    expect(models.map((model) => model.id)).toEqual(["synthetic/large", "synthetic/small"]);
    expect(models[0]).toMatchObject({ isDefault: true, defaultEffort: "medium" });
    expect(readLog(logPath).some((row) => row.type === "prompt")).toBe(false);
  }, 15000);

  it("starts omp through rpc-ui/yolo with a launch settings overlay and completes only on prompt_result", async () => {
    const { workspace, logPath, support } = tempWorkspace("omp-basic");
    const provider = makeOmpProvider(workspace, logPath, support);
    const { cb, state } = callbacks();
    provider.start(ompTurnContext(workspace, "basic", { appendSystemPrompt: "synthetic system prompt" }), cb);
    await expect(state.terminal).resolves.toBe("done");
    expect(state.chunks.join("")).toBe("Hello world");

    const log = readLog(logPath);
    const argv = log[0]?.argv as string[];
    expect(argv.slice(0, 2)).toEqual(["--mode", "rpc-ui"]);
    expect(argv).toContain("--approval-mode");
    expect(argv).toContain("yolo");
    expect(argv).toContain("--append-system-prompt");
    const configIndex = argv.indexOf("--config");
    expect(configIndex).toBeGreaterThan(-1);
    const settingsFile = argv[configIndex + 1]!;
    expect(settingsFile).toContain("launch");
    const prompt = log.find((row) => row.type === "prompt");
    expect((prompt?.row as undefined) === undefined).toBe(true);
    expect(prompt?.gate).toMatchObject({ runtimeMode: "supervised", interactionMode: "build", finalReport: false, allowTask: false });
    const inboundPrompt = log.find((row) => row.type === "inbound" && (row.row as { type?: string }).type === "prompt");
    expect((inboundPrompt?.row as { id?: string }).id).toBe("tivano-turn-1");
    await disposeProvider(provider);
    expect(existsSync(settingsFile)).toBe(false);
  }, 15000);

  it("uses omp's Approve wire values for once and session grants", async () => {
    const { workspace, logPath, support } = tempWorkspace("omp-approval");
    const provider = makeOmpProvider(workspace, logPath, support);
    const { cb, state } = callbacks();
    const handle = provider.start(ompTurnContext(workspace, "approval-twice"), cb);
    const approval = await waitFor(() => state.approvals[0]);
    handle.resume(true, "always", approval.providerKey);
    await expect(state.terminal).resolves.toBe("done");
    const answers = readLog(logPath).filter((row) => row.type === "gate-answer").map((row) => (row.answer as { value?: string }).value);
    expect(answers).toEqual(["Approve", "Approve"]);
    await disposeProvider(provider);
  }, 15000);

  it("freezes omp permission and interaction modes for the lifetime of a session", async () => {
    const { workspace, logPath, support } = tempWorkspace("omp-mode");
    const provider = makeOmpProvider(workspace, logPath, support);
    const first = callbacks();
    provider.start(ompTurnContext(workspace, "basic"), first.cb);
    await expect(first.state.terminal).resolves.toBe("done");
    const second = callbacks();
    provider.start(ompTurnContext(workspace, "basic", { turnId: "turn-mode-change", runtimeMode: "autoAcceptEdits" }), second.cb);
    await expect(second.state.terminal).resolves.toBe("error");
    expect(second.state.error).toContain("Restart the omp session");
    expect(readLog(logPath).filter((row) => row.type === "prompt")).toHaveLength(1);
    await disposeProvider(provider);
  }, 15000);

  it("refuses to start omp when its gate command is absent", async () => {
    const { workspace, logPath, support } = tempWorkspace("omp-no-gate");
    const provider = makeOmpProvider(workspace, logPath, support, { PI_FAKE_NO_GATE: "1" });
    const { cb, state } = callbacks();
    provider.start(ompTurnContext(workspace, "basic"), cb);
    await expect(state.terminal).resolves.toBe("error");
    expect(state.error).toContain("did not load Tivano's tool gate");
    await disposeProvider(provider);
  }, 15000);

  it("carries the discovered node launcher prefix into every Pi session configuration", () => {
    const { workspace, logPath, support } = tempWorkspace("args-prefix");
    const provider = new PiProvider({
      provider: "pi",
      executable: "C:\Node\node.exe",
      argsPrefix: ["C:\Pi\cli.js"],
      environment: {},
      supportDirectory: support,
      sessionOptions: sessionOptions(),
    });
    const configuration = (provider as unknown as { configurationFor(ctx: TurnContext): { argsPrefix?: string[] } }).configurationFor(turnContext(workspace, "args-prefix"));
    expect(configuration.argsPrefix).toEqual(["C:\Pi\cli.js"]);
  });

  it("offers the frozen default seed catalog before a live Pi/omp catalog arrives", () => {
    const { workspace, logPath, support } = tempWorkspace("seed");
    const provider = makeOmpProvider(workspace, logPath, support);
    expect(provider.cachedModelCatalog()).toEqual([{
      id: "default",
      name: "Default",
      detail: "The model omp itself is set to",
      efforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
      defaultEffort: "medium",
      isDefault: true,
    }]);
  });

  it("probes omp's catalog through models --json and marks its RPC current model", async () => {
    const { workspace, logPath } = tempWorkspace("omp-catalog");
    const models = await probeOmpModelCatalog({
      executable: process.execPath,
      workingDirectory: workspace,
      environment: { ...systemEnv(), PI_FAKE_LOG: logPath },
    }, sessionOptions());
    expect(models.map((model) => model.id)).toEqual(["synthetic/large", "synthetic/small"]);
    expect(models[0]).toMatchObject({ isDefault: true, defaultEffort: "medium" });
    expect(models[1]).toMatchObject({ isDefault: false, efforts: [] });
    const launches = readLog(logPath).filter((row) => row.type === "fixture-started").map((row) => row.argv as string[]);
    expect(launches.some((argv) => argv.includes("models") && argv.includes("--json"))).toBe(true);
    expect(launches.some((argv) => argv.includes("--mode") && argv.includes("rpc"))).toBe(true);
  }, 15000);

  it("maps omp's hidden todo tool to the checklist rather than a tool row", async () => {
    const { workspace, logPath, support } = tempWorkspace("omp-todo");
    const provider = makeOmpProvider(workspace, logPath, support);
    const { cb, state } = callbacks();
    provider.start(ompTurnContext(workspace, "todo"), cb);
    await expect(state.terminal).resolves.toBe("done");
    expect(state.tools.some((tool) => String(tool.title).includes("todo"))).toBe(false);
    expect(state.todos.at(-1)).toEqual([
      { text: "inspect", status: "done" },
      { text: "implement", status: "active" },
      { text: "verify (blocked: tests)", status: "pending" },
    ]);
    await disposeProvider(provider);
  }, 15000);

  it("matches omp's native Allow tool prompt to the running command and answers Approve", async () => {
    const { workspace, logPath, support } = tempWorkspace("omp-native-approval");
    const provider = makeOmpProvider(workspace, logPath, support);
    const { cb, state } = callbacks();
    const handle = provider.start(ompTurnContext(workspace, "native-approval"), cb);
    const approval = await waitFor(() => state.approvals[0]);
    expect(approval.title).toBe("echo native");
    handle.resume(true, "allow", approval.providerKey);
    await expect(state.terminal).resolves.toBe("done");
    const answers = readLog(logPath).filter((row) => row.type === "gate-answer").map((row) => (row.answer as { value?: string }).value);
    expect(answers).toEqual(["Approve"]);
    await disposeProvider(provider);
  }, 15000);

  it("waits for omp's prompt verdict and then surfaces the flagged usage limit", async () => {
    const { workspace, logPath, support } = tempWorkspace("omp-limit");
    const provider = makeOmpProvider(workspace, logPath, support);
    const { cb, state } = callbacks();
    provider.start(ompTurnContext(workspace, "omp-usage-limit"), cb);
    await expect(state.terminal).resolves.toBe("error");
    expect(state.error).toContain("usage limit");
    expect(state.limits).toHaveLength(1);
    expect(typeof state.limits[0]).toBe("number");
    await disposeProvider(provider);
  }, 15000);

  it("compacts omp through an awaited RPC response and posts thread notices", async () => {
    const { workspace, logPath, support } = tempWorkspace("omp-compact");
    const threadNotices: Array<{ text: string; level?: string }> = [];
    const provider = makeOmpProvider(workspace, logPath, support);
    (provider as unknown as { opts: { onThreadNotice?: (id: string, text: string, level: "info" | "warning" | "error") => void } }).opts.onThreadNotice = (_id, text, level) => { threadNotices.push({ text, level }); };
    const { cb, state } = callbacks();
    provider.start(ompTurnContext(workspace, "basic"), cb);
    await expect(state.terminal).resolves.toBe("done");
    expect(state.tokenSpend).toContain(135);
    await provider.compact("thread-basic");
    expect(threadNotices.map((row) => row.text)).toEqual(["Compacting the conversation…", "Conversation compacted"]);
    expect(readLog(logPath).some((row) => row.type === "inbound" && (row.row as { type?: string }).type === "compact")).toBe(true);
    await disposeProvider(provider);
  }, 15000);

  it("parses Pi usage status, accumulates per-message spend/cost and debounces refresh", async () => {
    const { workspace, logPath, support } = tempWorkspace("pi-usage");
    const provider = makeProvider(workspace, logPath, support);
    const usageEvents: Array<Record<string, unknown> | undefined> = [];
    (provider as unknown as { opts: { onPiUsage?: (id: string, snapshot: Record<string, unknown> | undefined) => void } }).opts.onPiUsage = (_id, snapshot) => { usageEvents.push(snapshot); };
    const { cb, state } = callbacks();
    const handle = provider.start(turnContext(workspace, "pi-usage"), cb);
    await expect(state.terminal).resolves.toBe("done");
    expect(state.piUsage).toHaveLength(0);
    expect(usageEvents).toHaveLength(1);
    expect(usageEvents[0]).toMatchObject({
      providerID: "synthetic",
      providerName: "Synthetic Pi",
      refreshable: true,
      windows: [{ id: "5h", percent: 40 }],
      creditsInfo: { total: 7.5, currency: "USD" },
    });
    expect(state.tokenSpend).toEqual([135]);
    expect(state.sessionCosts).toEqual([0.0125]);
    expect(state.usage.every((usage) => (usage as { sessionTotalTokens?: number }).sessionTotalTokens === undefined)).toBe(true);
    handle.refreshUsage?.();
    handle.refreshUsage?.();
    await waitFor(() => readLog(logPath).filter((row) => row.type === "inbound" && (row.row as { message?: string }).message === "/tivano-usage-refresh").length === 1 ? true : undefined);
    await waitFor(() => usageEvents.length === 2 ? true : undefined);
    expect(usageEvents[1]).toMatchObject({ windows: [{ id: "5h", percent: 55 }], creditsInfo: { total: 6.25 } });
    expect(state.piUsage).toHaveLength(0);
    await disposeProvider(provider);
  }, 15000);

  it("refuses to resume a persisted Pi session file that no longer exists", async () => {
    const { workspace, support } = tempWorkspace("missing-resume");
    const missing = join(workspace, "missing-session.jsonl");
    const session = new PiRpcSession({
      provider: "pi",
      executable: process.execPath,
      workingDirectory: workspace,
      environment: systemEnv(),
      runtimeMode: "supervised",
      interactionMode: "build",
      supportDirectory: support,
      resumeID: missing,
    }, sessionOptions());
    await expect(session.start()).rejects.toThrow(/no longer has this conversation/);
  });
});

describe("Pi/omp Windows launch discovery", () => {
  it("never accepts pi.cmd as an executable and can resolve the npm cli.js through native node.exe", async () => {
    if (process.platform !== "win32") return;
    const root = mkdtempSync(join(tmpdir(), "tivano-pi-discovery-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const shimDir = join(root, "npm");
    const script = join(shimDir, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
    const nodeDir = join(root, "node");
    const { mkdirSync, writeFileSync, copyFileSync } = await import("node:fs");
    mkdirSync(join(script, ".."), { recursive: true });
    mkdirSync(nodeDir, { recursive: true });
    writeFileSync(join(shimDir, "pi.cmd"), "@echo off\r\n");
    writeFileSync(script, "// synthetic pi entry\n");
    copyFileSync(process.execPath, join(nodeDir, "node.exe"));
    const launch = await detectPiLaunch({
      ...systemEnv(),
      USERPROFILE: root,
      APPDATA: shimDir,
      PATH: `${shimDir};${nodeDir}`,
    }, "win32");
    expect(launch?.executable).toBe(join(nodeDir, "node.exe"));
    expect(launch?.argsPrefix).toEqual([script]);
  });

  it("accepts only native omp executables, not command shims", async () => {
    if (process.platform !== "win32") return;
    const root = mkdtempSync(join(tmpdir(), "tivano-omp-discovery-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const { mkdirSync, copyFileSync } = await import("node:fs");
    mkdirSync(root, { recursive: true });
    copyFileSync(process.execPath, join(root, "omp.exe"));
    await expect(detectOmpExecutable({ ...systemEnv(), TIVANO_OMP_EXECUTABLE: join(root, "omp.cmd"), PATH: root }, "win32")).resolves.toBeNull();
    await expect(detectOmpExecutable({ ...systemEnv(), PATH: root }, "win32")).resolves.toBe(join(root, "omp.exe"));
  });
});
