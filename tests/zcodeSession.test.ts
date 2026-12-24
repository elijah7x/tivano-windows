// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-96 ZCode line-JSON-RPC tests. Every peer is tests/fixtures/zcode-rpc.mjs,
// an offline synthetic process: no real CLI, credentials, network or provider
// data is touched.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderCallbacks, TurnContext } from "../src/main/provider";
import { ZCodeProvider } from "../src/main/zcodeProvider";
import { ZCodeSession } from "../src/main/zcodeSession";
import type { ZCodeLaunch } from "../src/main/zcodeRuntimeConfig";
import {
  buildZCodeEnvironment,
  detectZCodeLaunch,
  zcodeBuiltinRevision,
  zcodeModels,
  zcodeRuntimePreferences,
} from "../src/main/zcodeRuntimeConfig";

const fixture = fileURLToPath(new URL("./fixtures/zcode-rpc.mjs", import.meta.url));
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
    if (Date.now() > deadline) throw new Error("timed out waiting for ZCode fake peer");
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
function providerConfig(revision = 7): string {
  const rule = (providerId: string) => ({
    providerId,
    config: { builtinModelIds: ["glm-5.4", "glm-5.4-flash"] },
  });
  return JSON.stringify({
    revision,
    config: {
      providerConfigRules: {
        providerRules: [
          rule("account:zai-individual-coding-plan"),
          rule("account:bigmodel-individual-coding-plan"),
        ],
      },
    },
  });
}
function tempZCode(label: string): { workspace: string; root: string; launch: ZCodeLaunch; logPath: string } {
  const workspace = mkdtempSync(join(tmpdir(), `tivano-zcode-${label}-`));
  const root = join(workspace, "ZCode");
  mkdirSync(join(root, "resources", "glm"), { recursive: true });
  mkdirSync(join(root, "resources", "config", "provider"), { recursive: true });
  writeFileSync(join(root, "resources", "glm", "zcode.cjs"), "// synthetic entry\n");
  writeFileSync(join(root, "ZCode.exe"), "synthetic runtime");
  writeFileSync(join(root, "resources", "config", "provider", "zcode-builtin.json"), providerConfig());
  const launch = detectZCodeLaunch({ TIVANO_ZCODE_APP_ROOT: root, USERPROFILE: workspace }, process.platform);
  if (!launch) throw new Error("synthetic ZCode installation was not discovered");
  const logPath = join(workspace, "fake-peer.jsonl");
  cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));
  return { workspace, root, launch, logPath };
}
interface CallbackState {
  chunks: string[];
  reasoning: string[];
  tools: Array<Record<string, unknown>>;
  usage: unknown[];
  tokenSpend: number[];
  approvals: Array<Record<string, unknown> & { providerKey?: string }>;
  questions: Array<{ providerKey: string; questions: Array<Record<string, unknown>> }>;
  files: string[][];
  terminal: Promise<"done" | "error" | "interrupted">;
  error?: string;
}
function callbacks(): { cb: ProviderCallbacks; state: CallbackState } {
  let settle!: (value: "done" | "error" | "interrupted") => void;
  const terminal = new Promise<"done" | "error" | "interrupted">((resolve) => { settle = resolve; });
  const state: CallbackState = { chunks: [], reasoning: [], tools: [], usage: [], tokenSpend: [], approvals: [], questions: [], files: [], terminal };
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
      onUsage: (usage) => { state.usage.push(usage); },
      onTokenSpend: (totalTokens) => { state.tokenSpend.push(totalTokens); },
      onFileChanges: (paths) => { state.files.push([...paths]); },
      onQuestion: (request) => { state.questions.push(request as unknown as { providerKey: string; questions: Array<Record<string, unknown>> }); },
    },
  };
}
function turnContext(workspace: string, prompt: string, extra: Partial<TurnContext> = {}): TurnContext {
  return {
    prompt,
    threadId: `thread-${prompt}`,
    turnId: `turn-${prompt}`,
    providerId: "zcode",
    workspace: { projectId: "project", directory: workspace },
    runtimeMode: "supervised",
    interactionMode: "build",
    model: "glm-5.4",
    effort: "high",
    ...extra,
  };
}
function makeProvider(workspace: string, launch: ZCodeLaunch, logPath: string, apiKey: string | null = "synthetic-zcode-key"): ZCodeProvider {
  return new ZCodeProvider({
    launch,
    apiKey: () => apiKey,
    label: "ZCode (offline fixture)",
    synthetic: true,
    environment: { ...systemEnv(), ZCODE_FAKE_LOG: logPath },
    sessionOptions: {
      makeSpawnSpec(configuration, args) {
        return {
          executable: process.execPath,
          args: [fixture, ...args],
          cwd: configuration.workingDirectory,
          env: configuration.environment,
        };
      },
    },
  });
}
function makeSession(workspace: string, launch: ZCodeLaunch, logPath: string, apiKey: string | null = "synthetic-zcode-key"): ZCodeSession {
  return new ZCodeSession({
    launch,
    apiKey,
    workingDirectory: workspace,
    environment: { ...systemEnv(), ZCODE_FAKE_LOG: logPath },
    runtimeMode: "supervised",
    interactionMode: "build",
    model: "glm-5.4",
    effort: "high",
  }, {
    makeSpawnSpec(configuration, args) {
      return {
        executable: process.execPath,
        args: [fixture, ...args],
        cwd: configuration.workingDirectory,
        env: configuration.environment,
      };
    },
  });
}
async function disposeProvider(provider: ZCodeProvider): Promise<void> {
  const result = await provider.dispose();
  expect(result.children.every((child) => child.confirmed)).toBe(true);
}

describe("ZCode Windows discovery and bundled configuration", () => {
  it("discovers the documented Windows desktop layout without launching it", () => {
    const { root, launch } = tempZCode("detect");
    expect(launch.entry).toBe(join(root, "resources", "glm", "zcode.cjs"));
    expect(launch.runtime).toBe(join(root, "ZCode.exe"));
    const models = zcodeModels(join(root, "resources", "config", "provider", "zcode-builtin.json"), "global");
    expect(models.map((model) => model.id)).toEqual(["glm-5.4", "glm-5.4-flash"]);
    expect(models[0]).toMatchObject({ efforts: ["low", "high", "max"], defaultEffort: "max", isDefault: true });
    expect(zcodeBuiltinRevision(join(root, "resources", "config", "provider", "zcode-builtin.json"))).toMatch(/^zcode-builtin:7:[0-9a-f]{64}$/);
    const env = buildZCodeEnvironment(launch, { USERPROFILE: join(root, "home"), PATH: "C:\Windows" });
    expect(env.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE).toBe(join(root, "resources", "config", "provider", "zcode-builtin.json"));
    expect(env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE).toBe(join(root, "home", ".zcode", "v2", "provider_config.json"));
  });

  it("translates runtime preferences and omits the native tool-search mode", () => {
    const workspace = mkdtempSync(join(tmpdir(), "tivano-zcode-prefs-"));
    cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));
    mkdirSync(join(workspace, ".zcode", "v2"), { recursive: true });
    writeFileSync(join(workspace, ".zcode", "v2", "setting.json"), JSON.stringify({
      nativeSearchEnhancementsEnabled: true,
      memoryEnabled: true,
      askUserQuestionAutoResolutionEnabled: false,
      toolSearchMode: "native",
    }));
    expect(zcodeRuntimePreferences({ USERPROFILE: workspace })).toEqual({
      nativeSearchEnhancementsEnabled: true,
      memoryEnabled: true,
      askUserQuestionAutoResolutionEnabled: false,
    });
  });
});

describe("ZCode line-JSON-RPC session through the offline fake peer", () => {
  it("starts, sends account/session/mode frames, streams text/tools/usage, and completes", async () => {
    const { workspace, launch, logPath } = tempZCode("basic");
    const provider = makeProvider(workspace, launch, logPath);
    const { cb, state } = callbacks();
    expect(provider.descriptor.compact).toBeUndefined();
    provider.start(turnContext(workspace, "basic"), cb);
    await expect(state.terminal).resolves.toBe("done");

    expect(state.chunks.join("")).toBe("Hello world");
    expect(state.reasoning.join("")).toBe("synthetic reasoning");
    expect(state.tools.some((tool) => tool.kind === "edit" && tool.status === "started" && tool.title === "src/example.ts")).toBe(true);
    expect(state.tools.some((tool) => tool.status === "completed" && String(tool.detail).includes("edit complete"))).toBe(true);
    expect(state.files.flat()).toContain("src/example.ts");
    expect(state.usage.some((usage) => (usage as { usedTokens?: number }).usedTokens === 110)).toBe(true);
    expect(state.tokenSpend).toEqual([135]);

    const log = readLog(logPath);
    const started = log.find((row) => row.type === "fixture-started");
    expect(started?.argv).toEqual([launch.entry, "app-server", "--stdio"]);
    const methods = log.filter((row) => row.type === "request").map((row) => row.method);
    expect(methods.slice(0, 4)).toEqual(["provider/updateAccountConfig", "session/create", "session/setMode", "session/subscribe"]);
    const account = log.find((row) => row.method === "provider/updateAccountConfig");
    expect(JSON.stringify(account?.params)).toContain("zcode-builtin:7:");
    expect(account?.params).toMatchObject({
      revision: "tivano-1",
      providers: { "account:zai-individual-coding-plan": { access: { type: "zhipu-account", entitled: true } } },
    });
    const create = log.find((row) => row.method === "session/create");
    expect(create?.params).toMatchObject({
      workspace: { workspacePath: workspace, workspaceKey: workspace },
      model: { providerId: "account:zai-individual-coding-plan", modelId: "glm-5.4", options: { reasoningLevel: "high" } },
      mode: "build",
      persistence: "deferred",
    });
    const send = log.find((row) => row.method === "session/send");
    expect(send?.params).toMatchObject({ sessionId: "zcode-session-1", content: "basic" });
    await disposeProvider(provider);
    const direct = makeSession(workspace, launch, logPath);
    await direct.start();
    await direct.compact();
    expect(readLog(logPath).some((row) => row.method === "session/compact")).toBe(true);
    await direct.stopAndWait(5000);
    expect(readLog(logPath).some((row) => row.method === "session/close")).toBe(true);
  }, 15000);

  it("maps plan mode and falls back to max for an unsupported effort", async () => {
    const { workspace, launch, logPath } = tempZCode("plan");
    const provider = makeProvider(workspace, launch, logPath);
    const { cb, state } = callbacks();
    provider.start(turnContext(workspace, "basic", {
      threadId: "thread-plan", turnId: "turn-plan", interactionMode: "plan", effort: "medium",
    }), cb);
    await expect(state.terminal).resolves.toBe("done");
    const log = readLog(logPath);
    expect(log.find((row) => row.method === "session/create")?.params).toMatchObject({ mode: "plan" });
    expect(log.find((row) => row.method === "session/setMode")?.params).toMatchObject({ mode: "plan" });
    const send = log.find((row) => row.method === "session/send");
    expect((send?.params as { modelSelection?: { options?: { reasoningLevel?: string } } })?.modelSelection?.options?.reasoningLevel).toBe("max");
    await disposeProvider(provider);
  }, 15000);

  it("interrupts a live turn through session/stop and reports interruption once", async () => {
    const { workspace, launch, logPath } = tempZCode("interrupt");
    const provider = makeProvider(workspace, launch, logPath);
    const { cb, state } = callbacks();
    const handle = provider.start(turnContext(workspace, "slow"), cb);
    await waitFor(() => readLog(logPath).find((row) => row.method === "session/send"));
    handle.cancel();
    await waitFor(() => readLog(logPath).find((row) => row.method === "session/stop"));
    expect(state.error).toBeUndefined();
    await disposeProvider(provider);
  }, 15000);

  it("resumes the durable provider session binding instead of creating a replacement", async () => {
    const { workspace, launch, logPath } = tempZCode("resume");
    const provider = new ZCodeProvider({
      launch,
      apiKey: () => "synthetic-zcode-key",
      environment: { ...systemEnv(), ZCODE_FAKE_LOG: logPath },
      lookupBinding: () => ({
        providerId: "zcode", codexThreadId: "zcode-session-1", cwd: workspace,
        codexHomeId: "zcode:desktop", schemaPin: "zcode/1", cliVersion: "unknown", savedAt: 1,
      }),
      sessionOptions: {
        makeSpawnSpec(configuration, args) {
          return { executable: process.execPath, args: [fixture, ...args], cwd: configuration.workingDirectory, env: configuration.environment };
        },
      },
    });
    const { cb, state } = callbacks();
    provider.start(turnContext(workspace, "basic", { threadId: "thread-resume", turnId: "turn-resume" }), cb);
    await expect(state.terminal).resolves.toBe("done");
    const methods = readLog(logPath).filter((row) => row.type === "request").map((row) => row.method);
    expect(methods).toContain("session/resume");
    expect(methods).not.toContain("session/create");
    await disposeProvider(provider);
  }, 15000);

  it("answers runtime-header requests with the configured Z.ai key without logging it", async () => {
    const { workspace, launch, logPath } = tempZCode("headers");
    const provider = makeProvider(workspace, launch, logPath);
    const { cb, state } = callbacks();
    provider.start(turnContext(workspace, "headers"), cb);
    await expect(state.terminal).resolves.toBe("done");
    expect(state.chunks.join("")).toContain("headers done");
    const row = readLog(logPath).find((entry) => entry.type === "provider-headers-response");
    expect(JSON.stringify(row)).toContain("headersApplied");
    expect(JSON.stringify(row)).toContain("<redacted>");
    expect(JSON.stringify(row)).not.toContain("synthetic-zcode-key");
    await disposeProvider(provider);
  }, 15000);

  it("round-trips a permission option payload through the adapter", async () => {
    const { workspace, launch, logPath } = tempZCode("permission");
    const provider = makeProvider(workspace, launch, logPath);
    const { cb, state } = callbacks();
    const handle = provider.start(turnContext(workspace, "permission"), cb);
    const approval = await waitFor(() => state.approvals[0]);
    expect(approval).toMatchObject({ kind: "command", title: "echo synthetic-permission", providerKey: "server-permission" });
    handle.resume(true, "allow", approval.providerKey);
    await expect(state.terminal).resolves.toBe("done");
    expect(state.chunks.join("")).toContain("permission done");
    const row = readLog(logPath).find((entry) => entry.type === "permission-response");
    expect(row?.response).toEqual({ action: "allow" });
    await disposeProvider(provider);
  }, 15000);

  it("accepts a valid frame fragmented across stdout writes", async () => {
    const { workspace, launch, logPath } = tempZCode("fragmented");
    const provider = makeProvider(workspace, launch, logPath);
    const { cb, state } = callbacks();
    provider.start(turnContext(workspace, "fragmented"), cb);
    await expect(state.terminal).resolves.toBe("done");
    expect(state.chunks.join("")).toBe("fragmented ok");
    expect(state.tokenSpend).toEqual([3]);
    await disposeProvider(provider);
  }, 15000);

  it("fails promptly when the peer emits a malformed frame", async () => {
    const { workspace, launch, logPath } = tempZCode("malformed");
    const provider = makeProvider(workspace, launch, logPath);
    const { cb, state } = callbacks();
    provider.start(turnContext(workspace, "malformed"), cb);
    await expect(state.terminal).resolves.toBe("error");
    expect(state.error).toContain("ZCode frame is not valid JSON");
    await provider.dispose();
  }, 15000);

  it("round-trips a user-input question through the adapter", async () => {
    const { workspace, launch, logPath } = tempZCode("question");
    const provider = makeProvider(workspace, launch, logPath);
    const { cb, state } = callbacks();
    const handle = provider.start(turnContext(workspace, "question"), cb);
    const question = await waitFor(() => state.questions[0]);
    expect(question.questions[0]).toMatchObject({ prompt: "Which color?", allowsOther: true });
    handle.answer?.(question.providerKey, { "0": ["Blue"] });
    await expect(state.terminal).resolves.toBe("done");
    expect(state.chunks.join("")).toContain("answer:Blue");
    const row = readLog(logPath).find((entry) => entry.type === "question-response");
    expect(row?.response).toEqual({ action: "accept", content: { answers: { "Which color?": "Blue" } } });
    await disposeProvider(provider);
  }, 15000);
});
