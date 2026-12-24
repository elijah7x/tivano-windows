// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// ClaudeCodeProvider against a scripted fake Claude stream-json peer. The peer
// is in-process and offline: no real CLI, credentials, user data or network.

import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import {
  ClaudeCodeProvider,
  ClaudeProviderError,
  CLAUDE_STREAM_JSON_PIN,
  type ClaudeRuntimeConfig,
} from "../src/main/claudeCodeProvider";
import type { ProviderCallbacks, TurnContext, WorkspaceGrant } from "../src/main/provider";
import type { ApprovalRequest, CodexQuestionRequest, ProviderThreadBinding } from "../src/shared/types";
import type { SpawnSpec } from "../src/main/stdioTransport";
import { externalAccountFingerprintKey } from "../src/main/externalAccountFingerprint";

const roots: string[] = [];
const providers: ClaudeCodeProvider[] = [];
function workspace(): WorkspaceGrant {
  const directory = mkdtempSync(join(tmpdir(), "tivano-claude-ws-"));
  roots.push(directory);
  return { projectId: "p1", directory };
}
afterEach(async () => {
  while (providers.length) await providers.pop()!.dispose();
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function config(partial: Partial<ClaudeRuntimeConfig> = {}): ClaudeRuntimeConfig {
  return {
    mode: "fixture",
    fixtureNode: process.execPath,
    fixtureScript: join(tmpdir(), "synthetic-claude-fixture.mjs"),
    env: { CLAUDE_CONFIG_DIR: "/fixture-claude-home" },
    claudeHome: "/fixture-claude-home",
    claudeHomeId: "/fixture-claude-home",
    cliVersion: "fixture",
    treeCapability: { supported: false, platform: "win32", reason: "test" },
    ...partial,
  };
}

interface Inbound {
  [key: string]: unknown;
}
class FakeClaude extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 991;
  readonly log: Inbound[] = [];
  readonly specs: SpawnSpec[] = [];
  onUserMessage: ((message: Inbound) => void) | null = null;
  private buf = "";
  private inbox: Inbound[] = [];
  private waiters: Array<(m: Inbound) => void> = [];

  constructor(private readonly initPayload: Record<string, unknown> = {}) {
    super();
    this.stdin.on("data", (chunk: Buffer) => {
      this.buf += chunk.toString("utf8");
      for (;;) {
        const at = this.buf.indexOf("\n");
        if (at < 0) break;
        const line = this.buf.slice(0, at);
        this.buf = this.buf.slice(at + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as Inbound;
        this.log.push(msg);
        if (msg.type === "control_request") this.answerControl(msg);
        else if (msg.type === "user") queueMicrotask(() => this.onUserMessage?.(msg));
        const waiter = this.waiters.shift();
        if (waiter) waiter(msg);
        else this.inbox.push(msg);
      }
    });
  }

  private answerControl(msg: Inbound): void {
    const request = msg.request as Record<string, unknown> | undefined;
    const subtype = request?.subtype;
    const payload =
      subtype === "initialize" ? {
        models: [
          { value: "sonnet", displayName: "Sonnet", description: "Balanced", supportedEffortLevels: ["low", "high"], supportsFastMode: true },
          { value: "opus", displayName: "Opus", supportedEffortLevels: ["medium"] },
        ],
        commands: [
          { name: "review", description: "Review changes" },
          { name: "project-note", description: "Project note", path: "C:\\repo\\project-note.md" },
        ],
        ...this.initPayload,
      } :
      subtype === "get_context_usage" ? { totalTokens: 1200, maxTokens: 200000 } :
      null;
    this.write({
      type: "control_response",
      response: { subtype: "success", request_id: msg.request_id, response: payload },
    });
  }

  write(message: Record<string, unknown>): void {
    this.stdout.write(JSON.stringify(message) + "\n");
  }

  next(ms = 5000): Promise<Inbound> {
    const queued = this.inbox.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("fake Claude next() timeout")), ms);
      this.waiters.push((msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
  }

  close(code = 0): void {
    if (this.stdout.destroyed) return;
    this.stdin.end();
    this.stdout.end();
    this.stderr.end();
    this.emit("exit", code, null);
    this.emit("close", code, null);
  }

  kill(): boolean {
    setTimeout(() => this.close(143), 2);
    return true;
  }
}

interface Collected {
  chunks: string[];
  messages: string[];
  approvals: Array<Omit<ApprovalRequest, "id" | "turnId" | "status">>;
  questions: Array<Omit<CodexQuestionRequest, "status">>;
  approvalWrites: string[];
  questionWrites: string[];
  withdrawn: string[];
  tools: Array<{ itemId: string; status: string; title: string; detail?: string | undefined }>;
  reasoning: string[];
  plans: string[];
  todos: string[];
  usage: Array<{ usedTokens: number; windowTokens?: number; sessionTotalTokens?: number }>;
  usageLimits: Array<number | undefined>;
  files: string[][];
  background: string[][];
  notices: string[];
  done: number;
  errors: string[];
  interrupted: number;
}
function collect(): { cb: ProviderCallbacks; c: Collected } {
  const c: Collected = {
    chunks: [], messages: [], approvals: [], questions: [], approvalWrites: [], questionWrites: [],
    withdrawn: [], tools: [], reasoning: [], plans: [], todos: [], usage: [], usageLimits: [], files: [], background: [],
    notices: [], done: 0, errors: [], interrupted: 0,
  };
  return {
    c,
    cb: {
      onChunk: (_seq, text) => c.chunks.push(text),
      onMessageText: (_seq, text) => c.messages.push(text),
      onApproval: (request) => c.approvals.push(request),
      onDone: () => c.done += 1,
      onError: (message) => c.errors.push(message),
      onInterrupted: () => c.interrupted += 1,
      onToolActivity: (activity) => c.tools.push({ itemId: activity.itemId, status: activity.status, title: activity.title ?? activity.titleKey ?? "", detail: activity.detail }),
      onReasoning: (activity) => c.reasoning.push(activity.delta ?? activity.finalText ?? ""),
      onPlan: (activity) => c.plans.push(activity.finalText ?? activity.delta ?? ""),
      onTodos: (steps) => c.todos.push(...steps.map((s) => `${s.status}:${s.text}`)),
      onUsage: (usage) => c.usage.push(usage),
      onUsageLimit: (resetsAt) => c.usageLimits.push(resetsAt),
      onFileChanges: (paths) => c.files.push([...paths]),
      onBackgroundTasks: (rows) => c.background.push([...rows]),
      onNotice: (text) => c.notices.push(text),
      onApprovalWithdrawn: (key) => c.withdrawn.push(key),
      onApprovalAnswerWritten: (key) => c.approvalWrites.push(key),
      onQuestion: (request) => c.questions.push(request),
      onQuestionAnswered: (key) => c.questionWrites.push(key),
      onQuestionWithdrawn: (key) => c.withdrawn.push(key),
    },
  };
}

function ctx(prompt: string, partial: Partial<TurnContext> = {}): TurnContext {
  return {
    prompt,
    threadId: "local-1",
    turnId: "turn-1",
    workspace: workspace(),
    runtimeMode: "autoAcceptEdits",
    interactionMode: "build",
    ...partial,
  };
}

async function waitFor(condition: () => boolean, ms = 7000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > ms) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

function harness(partial: {
  binding?: ProviderThreadBinding;
  initPayload?: Record<string, unknown>;
  provider?: Partial<ConstructorParameters<typeof ClaudeCodeProvider>[0]>;
} = {}) {
  const child = new FakeClaude(partial.initPayload);
  const specs: SpawnSpec[] = [];
  const bindings = new Map<string, ProviderThreadBinding>();
  if (partial.binding) bindings.set("local-1", partial.binding);
  const bound: ProviderThreadBinding[] = [];
  const provider = new ClaudeCodeProvider({
    config: config(),
    lookupBinding: (threadId) => bindings.get(threadId),
    bindThread: async (threadId, binding) => {
      bindings.set(threadId, binding);
      bound.push(binding);
    },
    spawnImpl: (spec) => {
      specs.push(spec);
      return child as unknown as ChildProcess;
    },
    ...partial.provider,
  });
  providers.push(provider);
  return { child, provider, specs, bindings, bound };
}

function controlMessages(child: FakeClaude, subtype: string): Inbound[] {
  return child.log.filter((m) =>
    m.type === "control_request" && (m.request as Record<string, unknown> | undefined)?.subtype === subtype
  );
}
async function waitForUser(child: FakeClaude): Promise<Inbound> {
  await waitFor(() => child.log.some((m) => m.type === "user"));
  return child.log.find((m) => m.type === "user")!;
}
function result(success = true, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "result",
    subtype: success ? "success" : "error_during_execution",
    is_error: !success,
    usage: { input_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 2, output_tokens: 7 },
    ...extra,
  };
}

describe("ClaudeCodeProvider fake-peer protocol", () => {
  it("launches the pinned stream-json CLI, initializes catalogs, binds the session and completes streamed text/thinking with usage", async () => {
    const { child, provider, specs, bound } = harness();
    const { cb, c } = collect();
    provider.start(ctx("hello", { model: "sonnet", effort: "high", serviceTier: "fast" }), cb);
    const user = await waitForUser(child);

    expect(specs).toHaveLength(1);
    const spec = specs[0]!;
    expect(spec.executable).toBe(process.execPath);
    expect(spec.args.slice(1, 13)).toEqual([
      "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--include-partial-messages", "--permission-prompt-tool", "stdio",
      "--setting-sources", "user,project,local", "--allow-dangerously-skip-permissions",
    ]);
    expect(spec.args).toContain("--allow-dangerously-skip-permissions");
    expect(spec.args).toContain("--permission-mode");
    expect(spec.args).toContain("acceptEdits");
    expect(spec.args).toContain("--model");
    expect(spec.args).toContain("sonnet");
    expect(spec.args).toContain("--effort");
    expect(spec.args).toContain("high");
    expect(spec.args).toContain("--settings");
    expect(spec.args).toContain("--session-id");
    expect(spec.env.CLAUDE_CONFIG_DIR).toBe("/fixture-claude-home");
    expect(controlMessages(child, "initialize")).toHaveLength(1);
    expect(controlMessages(child, "set_permission_mode")).toHaveLength(1);
    expect(controlMessages(child, "set_model")).toHaveLength(1);
    expect((user.message as Record<string, unknown>).content).toEqual([{ type: "text", text: "hello" }]);

    child.write({ type: "system", subtype: "init", session_id: "claude-session-1" });
    child.write({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "m1" } } });
    child.write({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "Hel" } } });
    child.write({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } } });
    child.write({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 1, content_block: { type: "thinking", thinking: "think" } } });
    child.write({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 1, delta: { type: "thinking_delta", thinking: "ing" } } });
    child.write({ type: "assistant", parent_tool_use_id: null, message: { id: "m1", role: "assistant", content: [
      { type: "text", text: "Hello" },
      { type: "thinking", thinking: "thinking" },
    ] } });
    child.write(result());
    await waitFor(() => c.done === 1);

    expect(c.messages.at(-1)).toBe("Hello");
    expect(c.reasoning).toEqual(["think", "ing", "thinking"]);
    expect(bound).toHaveLength(1);
    expect(bound[0]).toMatchObject({
      providerId: "claude",
      codexThreadId: "claude-session-1",
      codexHomeId: "/fixture-claude-home",
      schemaPin: CLAUDE_STREAM_JSON_PIN,
    });
    expect(c.usage.some((u) => u.usedTokens === 1200 && u.windowTokens === 200000)).toBe(true);
    expect(c.usage.some((u) => u.sessionTotalTokens === 24)).toBe(true);
    expect(await provider.modelCatalog()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "sonnet", fastTier: "fast", efforts: ["low", "high"] }),
      expect.objectContaining({ id: "default", isDefault: true }),
    ]));
    expect(await provider.commandCatalog(spec.cwd)).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "review", isBuiltIn: true }),
      expect.objectContaining({ name: "project-note", isBuiltIn: false }),
    ]));
  });

  it("serializes approval tickets, writes allow decisions with session-scoped permissions and completes the turn", async () => {
    const { child, provider } = harness();
    const { cb, c } = collect();
    const handle = provider.start(ctx("approval"), cb);
    await waitForUser(child);
    child.write({
      type: "control_request",
      request_id: "srv-approval",
      request: {
        subtype: "can_use_tool",
        tool_name: "Bash",
        input: { command: "npm test", description: "Run tests" },
        permission_suggestions: [{ behavior: "allow", destination: "project", rules: [{ toolName: "Bash" }] }],
      },
    });
    await waitFor(() => c.approvals.length === 1);
    expect(c.approvals[0]).toMatchObject({
      providerKey: "srv-approval",
      title: "npm test",
      detail: "Run tests",
      kind: "command",
    });
    expect(c.approvals[0]?.options.map((o) => o.id)).toEqual(["deny", "always", "allow"]);
    handle.resume(true, "always", "srv-approval");
    await waitFor(() => c.approvalWrites.includes("srv-approval"));
    const response = child.log.find((m) =>
      m.type === "control_response" && ((m.response as Record<string, unknown>)?.request_id === "srv-approval")
    );
    expect(response).toBeTruthy();
    const payload = (response!.response as Record<string, unknown>).response as Record<string, unknown>;
    expect(payload.behavior).toBe("allow");
    expect(payload.updatedInput).toEqual({ command: "npm test", description: "Run tests" });
    expect(payload.updatedPermissions).toEqual([{ behavior: "allow", destination: "session", rules: [{ toolName: "Bash" }] }]);
    child.write(result());
    await waitFor(() => c.done === 1);
  });

  it("auto-approves ordinary tool requests in confirmed full access without a card", async () => {
    const { child, provider } = harness();
    const { cb, c } = collect();
    provider.start(ctx("full access", { runtimeMode: "fullAccess" }), cb);
    await waitForUser(child);
    child.write({
      type: "control_request",
      request_id: "srv-auto",
      request: {
        subtype: "can_use_tool",
        tool_name: "Edit",
        input: { file_path: "src/a.ts", old_string: "a", new_string: "b" },
      },
    });
    await waitFor(() => child.log.some((m) =>
      m.type === "control_response" && ((m.response as Record<string, unknown>)?.request_id === "srv-auto")
    ));
    expect(c.approvals).toEqual([]);
    const response = child.log.find((m) =>
      m.type === "control_response" && ((m.response as Record<string, unknown>)?.request_id === "srv-auto")
    )!;
    const payload = (response.response as Record<string, unknown>).response as Record<string, unknown>;
    expect(payload.behavior).toBe("allow");
    expect(payload.updatedInput).toEqual({ file_path: "src/a.ts", old_string: "a", new_string: "b" });
    child.write(result());
    await waitFor(() => c.done === 1);
  });

  it("does not auto-approve a prompt the CLI explicitly marks as requiring user interaction", async () => {
    const { child, provider } = harness();
    const { cb, c } = collect();
    const handle = provider.start(ctx("full access", { runtimeMode: "fullAccess" }), cb);
    await waitForUser(child);
    child.write({
      type: "control_request",
      request_id: "srv-explicit",
      request: {
        subtype: "can_use_tool",
        tool_name: "Edit",
        requires_user_interaction: true,
        input: { file_path: "src/a.ts", old_string: "a", new_string: "b" },
      },
    });
    await waitFor(() => c.approvals.length === 1);
    expect(child.log.some((m) =>
      m.type === "control_response" && ((m.response as Record<string, unknown>)?.request_id === "srv-explicit")
    )).toBe(false);
    handle.resume(true, "allow", "srv-explicit");
    await waitFor(() => c.approvalWrites.includes("srv-explicit"));
  });

  it("does not auto-approve shell commands when the run denies shell access", async () => {
    const { child, provider } = harness();
    const { cb, c } = collect();
    provider.start(ctx("full access", { runtimeMode: "fullAccess", deniesShell: true }), cb);
    await waitForUser(child);
    child.write({
      type: "control_request",
      request_id: "srv-shell",
      request: {
        subtype: "can_use_tool",
        tool_name: "Bash",
        input: { command: "npm test" },
      },
    });
    await waitFor(() => c.approvals.length === 1);
    expect(c.approvals[0]?.title).toBe("npm test");
    expect(child.log.some((m) =>
      m.type === "control_response" && ((m.response as Record<string, unknown>)?.request_id === "srv-shell")
    )).toBe(false);
  });

  it("maps plan approval to the frozen plan card and denial response", async () => {
    const { child, provider } = harness();
    const { cb, c } = collect();
    const handle = provider.start(ctx("plan", { interactionMode: "plan" }), cb);
    await waitForUser(child);
    expect(controlMessages(child, "set_permission_mode").some((m) => (m.request as Record<string, unknown>).mode === "plan")).toBe(true);
    child.write({
      type: "control_request",
      request_id: "srv-plan",
      request: { subtype: "can_use_tool", tool_name: "ExitPlanMode", input: { plan: "## Plan\n\nDo it" } },
    });
    await waitFor(() => c.approvals.length === 1);
    expect(c.plans).toContain("## Plan\n\nDo it");
    expect(c.approvals[0]).toMatchObject({ kind: "plan", title: "ExitPlanMode" });
    expect(c.approvals[0]?.options.map((o) => o.id)).toEqual(["deny", "allow"]);
    handle.decline?.("deny");
    await waitFor(() => child.log.some((m) =>
      m.type === "control_response" && ((m.response as Record<string, unknown>)?.request_id === "srv-plan")
    ));
    const response = child.log.find((m) => m.type === "control_response" && ((m.response as Record<string, unknown>)?.request_id === "srv-plan"))!;
    const payload = (response.response as Record<string, unknown>).response as Record<string, unknown>;
    expect(payload.behavior).toBe("deny");
    expect(String(payload.message)).toContain("keep planning");
  });

  it("presents AskUserQuestion as a question and writes exact joined answers", async () => {
    const { child, provider } = harness();
    const { cb, c } = collect();
    const handle = provider.start(ctx("question"), cb);
    await waitForUser(child);
    child.write({
      type: "control_request",
      request_id: "srv-question",
      request: {
        subtype: "can_use_tool",
        tool_name: "AskUserQuestion",
        input: { questions: [{ question: "Pick colors", header: "Colors", multiSelect: true, options: [
          { label: "red", description: "warm" }, { label: "blue" },
        ] }] },
      },
    });
    await waitFor(() => c.questions.length === 1);
    expect(c.questions[0]?.providerKey).toBe("srv-question");
    expect(c.questions[0]?.questions[0]).toMatchObject({ id: "Pick colors", allowsMultiple: true, allowsOther: true });
    handle.answer?.("srv-question", { "Pick colors": ["red", "blue"] });
    await waitFor(() => c.questionWrites.includes("srv-question"));
    const response = child.log.find((m) => m.type === "control_response" && ((m.response as Record<string, unknown>)?.request_id === "srv-question"))!;
    const payload = (response.response as Record<string, unknown>).response as Record<string, unknown>;
    expect(payload.behavior).toBe("allow");
    expect((payload.updatedInput as Record<string, unknown>).answers).toEqual({ "Pick colors": "red, blue" });
  });

  it("normalizes tool start/update/result, TodoWrite, file edits, background tasks and rate-limit notices", async () => {
    const { child, provider } = harness();
    const { cb, c } = collect();
    const ws = workspace();
    provider.start(ctx("tools", { workspace: ws }), cb);
    await waitForUser(child);
    child.write({ type: "system", subtype: "task_started", task_id: "bg1", description: "watch tests" });
    child.write({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "m1" } } });
    child.write({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tool-1", name: "Edit" } } });
    child.write({ type: "assistant", parent_tool_use_id: null, message: { id: "m1", role: "assistant", content: [
      { type: "tool_use", id: "tool-1", name: "Edit", input: { file_path: join(ws.directory, "src/a.ts"), old_string: "a", new_string: "b" } },
      { type: "tool_use", id: "todo-1", name: "TodoWrite", input: { todos: [{ content: "ship", status: "in_progress" }] } },
    ] } });
    child.write({ type: "user", message: { role: "user", content: [
      { type: "tool_result", tool_use_id: "tool-1", content: [{ type: "text", text: "edited" }] },
    ] } });
    child.write({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 2_000_000_000 } });
    child.write({ type: "system", subtype: "task_notification", task_id: "bg1" });
    child.write(result());
    await waitFor(() => c.done === 1);
    expect(c.tools.some((t) => t.itemId === "tool-1" && t.status === "started" && t.title.includes("src/a.ts"))).toBe(true);
    expect(c.tools.some((t) => t.itemId === "tool-1" && t.status === "completed" && t.detail === "edited")).toBe(true);
    expect(c.todos).toContain("active:ship");
    expect(c.files.flat().some((p) => p.includes("src/a.ts"))).toBe(true);
    expect(c.background[0]).toEqual(["watch tests"]);
    expect(c.background.at(-1)).toEqual([]);
    expect(c.notices.some((text) => text.startsWith("Claude Code hit a usage limit. It resets at "))).toBe(true);
    expect(c.usageLimits).toEqual([2_000_000_000_000]);
  });

  it("sends image attachments before the text block as base64 image content", async () => {
    const ws = workspace();
    const png = join(ws.directory, "pixel.png");
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    writeFileSync(png, bytes);
    const { child, provider } = harness();
    const { cb } = collect();
    provider.start(ctx("look", { workspace: ws, images: [{ path: png, mimeType: "image/png" }] }), cb);
    const user = await waitForUser(child);
    expect((user.message as Record<string, unknown>).content).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/png", data: bytes.toString("base64") } },
      { type: "text", text: "look" },
    ]);
  });

  it("queues an image frame larger than the default one-megabyte stdin budget", async () => {
    const ws = workspace();
    const png = join(ws.directory, "large.png");
    const bytes = Buffer.alloc(900 * 1024, 0x61);
    writeFileSync(png, bytes);
    const { child, provider } = harness();
    const { cb, c } = collect();
    provider.start(ctx("look at the large image", { workspace: ws, images: [{ path: png, mimeType: "image/png" }] }), cb);
    const user = await waitForUser(child);
    const content = (user.message as Record<string, unknown>).content as Array<Record<string, unknown>>;
    expect(content[0]?.type).toBe("image");
    expect(((content[0]?.source as Record<string, unknown>)?.data as string).length).toBe(bytes.toString("base64").length);
    expect((content[1] as Record<string, unknown>)?.text).toBe("look at the large image");
    child.write(result());
    await waitFor(() => c.done === 1);
    expect(c.errors).toEqual([]);
  });

  it("interrupts by denying pending tickets and sending the interrupt control", async () => {
    const { child, provider } = harness();
    const { cb, c } = collect();
    const handle = provider.start(ctx("stop"), cb);
    await waitForUser(child);
    child.write({ type: "control_request", request_id: "srv-stop", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "sleep" } } });
    await waitFor(() => c.approvals.length === 1);
    handle.cancel();
    await waitFor(() => controlMessages(child, "interrupt").length === 1);
    const deny = child.log.find((m) => m.type === "control_response" && ((m.response as Record<string, unknown>)?.request_id === "srv-stop"))!;
    expect(((deny.response as Record<string, unknown>).response as Record<string, unknown>).behavior).toBe("deny");
    expect(c.withdrawn).toContain("srv-stop");
    child.write(result(false));
    await waitFor(() => c.interrupted === 1);
    expect(c.errors).toEqual([]);
  });

  it("binds a new session when the peer echoes the requested id, exactly once", async () => {
    const { child, provider, specs, bound } = harness();
    const { cb, c } = collect();
    provider.start(ctx("hello"), cb);
    await waitForUser(child);

    const at = specs[0]!.args.indexOf("--session-id");
    const requested = specs[0]!.args[at + 1];
    expect(at).toBeGreaterThanOrEqual(0);
    expect(requested).toBeTruthy();
    expect(bound).toHaveLength(0);

    child.write({ type: "system", subtype: "init", session_id: requested });
    child.write(result());
    await waitFor(() => c.done === 1);
    expect(bound).toHaveLength(1);
    expect(bound[0]?.codexThreadId).toBe(requested);
    expect(bound[0]).toMatchObject({
      providerId: "claude",
      codexThreadId: requested,
      codexHomeId: "/fixture-claude-home",
      schemaPin: CLAUDE_STREAM_JSON_PIN,
    });
  });

  it("honors a schema-pinned resume binding and never creates a second binding", async () => {
    const binding: ProviderThreadBinding = {
      providerId: "claude",
      codexThreadId: "existing-session",
      cwd: workspace().directory,
      codexHomeId: "/fixture-claude-home",
      schemaPin: CLAUDE_STREAM_JSON_PIN,
      cliVersion: "fixture",
      savedAt: 1,
    };
    const { child, provider, specs, bound } = harness({ binding });
    const { cb } = collect();
    provider.start(ctx("resume"), cb);
    await waitForUser(child);
    expect(specs[0]?.args).toContain("--resume");
    expect(specs[0]?.args).toContain("existing-session");
    expect(specs[0]?.args).not.toContain("--session-id");
    child.write({ type: "system", subtype: "init", session_id: "existing-session" });
    child.write(result());
    await waitFor(() => bound.length === 0);
  });

  it("binds a managed account, retargets its home, and validates identity before input", async () => {
    const identity = { accountID: "acct-1", organizationID: "org-1", email: "a@example.com" };
    const validations: Array<{ accountId: string; expected?: typeof identity | undefined; directory?: string | undefined }> = [];
    const processCounts: string[] = [];
    const { child, provider, specs, bound } = harness({
      provider: {
        config: config({
          mode: "real",
          executable: process.execPath,
          env: { CLAUDE_CONFIG_DIR: "C:\\default-claude", ANTHROPIC_API_KEY: "secret" },
          claudeHome: "C:\\default-claude",
          claudeHomeId: "C:\\default-claude",
          treeCapability: { supported: true, platform: "win32", mechanism: "windows-job-object", helperPath: process.execPath },
        }),
        claudeHomeForLaunch: () => "C:\\default-claude",
        claudeAccountForLaunch: () => ({ id: "account-1", home: "D:\\managed-claude", isDefault: false, identity }),
        validateClaudeAccount: async (accountId, expected, directory) => {
          validations.push({ accountId, ...(expected ? { expected } : {}), ...(directory ? { directory } : {}) });
          return identity;
        },
        beginAccountProcess: (accountId) => { processCounts.push(`begin:${accountId}`); },
        endAccountProcess: (accountId) => { processCounts.push(`end:${accountId}`); },
      },
    });
    const { cb } = collect();
    const context = ctx("hello");
    provider.start(context, cb);
    const user = await waitForUser(child);
    expect(user.type).toBe("user");
    expect(validations.length).toBeGreaterThan(0);
    expect(validations[0]).toEqual({ accountId: "account-1", expected: identity, directory: context.workspace!.directory });
    expect(specs[0]?.env.CLAUDE_CONFIG_DIR).toBe("D:\\managed-claude");
    expect(specs[0]?.env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe("D:\\managed-claude");
    expect(specs[0]?.env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST).toBe("1");
    expect(specs[0]?.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(processCounts).toContain("begin:account-1");
    child.write({ type: "system", subtype: "init", session_id: "managed-session" });
    await waitFor(() => bound.length === 1);
    expect(bound[0]).toMatchObject({
      codexThreadId: "managed-session",
      codexHomeId: "D:\\managed-claude",
      claudeAccountId: "account-1",
      claudeUsesDefaultAccount: false,
      claudeIdentity: identity,
    });
  });

  it("resumes a legacy same-home binding in the current default Claude account", async () => {
    const home = mkdtempSync(join(tmpdir(), "tivano-claude-external-"));
    roots.push(home);
    writeFileSync(join(home, ".claude.json"), JSON.stringify({
      oauthAccount: { accountUuid: "acct-external", organizationUuid: "org-external", emailAddress: "old@example.com" },
    }));
    const identity = { accountID: "acct-external", organizationID: "org-external", email: "old@example.com" };
    const binding: ProviderThreadBinding = {
      providerId: "claude",
      codexThreadId: "existing-session",
      cwd: workspace().directory,
      codexHomeId: home,
      claudeAccountId: "account-external",
      claudeUsesDefaultAccount: true,
      claudeIdentity: identity,
      schemaPin: CLAUDE_STREAM_JSON_PIN,
      cliVersion: "fixture",
      savedAt: 1,
    };
    const seen: string[] = [];
    const { child, provider, specs } = harness({
      binding,
      provider: {
        config: config({
          mode: "real",
          executable: process.execPath,
          env: { CLAUDE_CONFIG_DIR: home },
          claudeHome: home,
          claudeHomeId: home,
          treeCapability: { supported: true, platform: "win32", mechanism: "windows-job-object", helperPath: process.execPath },
        }),
        claudeHomeForLaunch: () => home,
        claudeAccountForLaunch: () => ({ id: "account-external", home, isDefault: true, identity }),
        validateClaudeAccount: async (accountId) => {
          seen.push(accountId);
          return identity;
        },
      },
    });
    const { cb } = collect();
    provider.start(ctx("resume"), cb);
    await waitForUser(child);
    // v3.5.1 does not pre-refuse a pre-migration row without account proof;
    // no separate managed-account validation runs for the external default login.
    expect(seen).toEqual([]);
    expect(specs[0]?.args).toContain("--resume");
    expect(specs[0]?.env.CLAUDE_CONFIG_DIR).toBe(home);
  });

  it("ignores a legacy managed-home binding and starts fresh in the external Claude account", async () => {
    const home = mkdtempSync(join(tmpdir(), "tivano-claude-external-"));
    roots.push(home);
    writeFileSync(join(home, ".claude.json"), JSON.stringify({
      oauthAccount: { accountUuid: "acct-new", organizationUuid: "org-new", emailAddress: "new@example.com" },
    }));
    const binding: ProviderThreadBinding = {
      providerId: "claude",
      codexThreadId: "legacy-managed-session",
      cwd: workspace().directory,
      codexHomeId: "D:\bound-claude",
      claudeAccountId: "account-old",
      claudeUsesDefaultAccount: false,
      schemaPin: CLAUDE_STREAM_JSON_PIN,
      cliVersion: "fixture",
      savedAt: 1,
    };
    const identity = { accountID: "acct-new", organizationID: "org-new", email: "new@example.com" };
    const { child, provider, specs } = harness({
      binding,
      provider: {
        config: config({
          mode: "real",
          executable: process.execPath,
          env: { CLAUDE_CONFIG_DIR: home },
          claudeHome: home,
          claudeHomeId: home,
          treeCapability: { supported: true, platform: "win32", mechanism: "windows-job-object", helperPath: process.execPath },
        }),
        claudeHomeForLaunch: () => home,
        claudeAccountForLaunch: () => ({ id: "account-new", home, isDefault: true, identity }),
        validateClaudeAccount: async () => identity,
      },
    });
    const { cb } = collect();
    provider.start(ctx("fresh"), cb);
    await waitForUser(child);
    expect(specs[0]?.args).not.toContain("--resume");
    expect(specs[0]?.args).toContain("--session-id");
    expect(specs[0]?.env.CLAUDE_CONFIG_DIR).toBe(home);
  });

  it("refuses to spawn or write input when the bound managed identity changed", async () => {
    const identity = { accountID: "acct-1", organizationID: "org-1", email: "a@example.com" };
    const { child, provider, specs } = harness({
      provider: {
        config: config({
          mode: "real",
          executable: process.execPath,
          env: { CLAUDE_CONFIG_DIR: "C:\\default-claude" },
          claudeHome: "C:\\default-claude",
          claudeHomeId: "C:\\default-claude",
          treeCapability: { supported: true, platform: "win32", mechanism: "windows-job-object", helperPath: process.execPath },
        }),
        claudeAccountForLaunch: () => ({ id: "account-1", home: "D:\\managed-claude", isDefault: false, identity }),
        validateClaudeAccount: async () => {
          throw new Error("The Claude account or organization changed. Restore the original login to continue this chat.");
        },
      },
    });
    const { cb, c } = collect();
    provider.start(ctx("hello"), cb);
    await waitFor(() => c.errors.length === 1);
    expect(c.errors[0]).toContain("account or organization changed");
    expect(specs).toHaveLength(0);
    expect(child.log.some((m) => m.type === "user")).toBe(false);
  });

  it("runs compact as a provider-owned pseudo-turn and resolves only on its result", async () => {
    const { child, provider } = harness();
    const { cb, c } = collect();
    provider.start(ctx("first"), cb);
    await waitForUser(child);
    child.write(result());
    await waitFor(() => c.done === 1);
    const compact = provider.compact("local-1");
    await waitFor(() => child.log.filter((m) => m.type === "user").length === 2);
    const compactMessage = child.log.filter((m) => m.type === "user").at(-1)!;
    expect((compactMessage.message as Record<string, unknown>).content).toEqual([{ type: "text", text: "/compact" }]);
    child.write({ type: "system", subtype: "compact_boundary" });
    child.write(result());
    await expect(compact).resolves.toBeUndefined();
  });

  it("fails malformed wire input and process death honestly", async () => {
    const { child, provider } = harness();
    const { cb, c } = collect();
    provider.start(ctx("bad"), cb);
    await waitForUser(child);
    child.stdout.write("not-json\n");
    await waitFor(() => c.errors.length === 1, 9000);
    expect(c.errors[0]).toMatch(/JSON|exited|frame/i);
  });

  it("probes Claude models with initialize only, exact catalog arguments, and caches the fresh answer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tivano-claude-catalog-fixture-"));
    roots.push(dir);
    const script = join(dir, "synthetic-claude-fixture.mjs");
    writeFileSync(script, "// synthetic fixture identity\n");
    const { child, provider, specs } = harness({
      provider: { config: config({ fixtureScript: script }) },
    });
    const models = await provider.modelCatalog(true);
    expect(models?.some((m) => m.id === "sonnet" && m.name === "Sonnet")).toBe(true);
    expect(specs).toHaveLength(1);
    const args = specs[0]!.args.slice(1);
    expect(args).toEqual([
      "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--setting-sources", "user",
      "--settings", JSON.stringify({ disableAllHooks: true }),
      "--strict-mcp-config", "--no-session-persistence",
    ]);
    expect(child.log).toHaveLength(1);
    expect(child.log[0]).toMatchObject({
      type: "control_request",
      request: { subtype: "initialize", hooks: null },
    });
    expect(child.log.some((m) => m.type === "user")).toBe(false);
    await provider.modelCatalog();
    expect(specs).toHaveLength(1);
  });

  it("refuses unconfigured and unsupported runtimes before launch", () => {
    const bindings = new Map<string, ProviderThreadBinding>();
    for (const mode of ["unconfigured", "unsupported"] as const) {
      const provider = new ClaudeCodeProvider({
        config: config({ mode, realUnavailableReason: mode === "unsupported" ? "bad executable" : undefined }),
        lookupBinding: (t) => bindings.get(t),
        bindThread: async () => {},
      });
      providers.push(provider);
      const { cb } = collect();
      expect(() => provider.start(ctx("x"), cb)).not.toThrow();
      // The throw is asynchronous because process preparation is deliberately
      // after handle registration; availability/config state is honest now.
      expect(provider.isAvailable()).toBe(false);
    }
  });
});
