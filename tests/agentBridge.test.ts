// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-11-28.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-45 agent bridge: endpoint naming, model ids, error sanitizing, the
// auto-approval policy, the ephemeral runner's JSON-line event contract
// against a synthetic adapter, and the real CLI over a live endpoint.

import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  AGENT_CAPABILITIES,
  AgentBridgeService,
  EphemeralAgentRunner,
  agentApprovalDecision,
  agentBridgeEndpoint,
  decodeAgentModel,
  encodeAgentModel,
  resolveAgentFilePath,
  sanitizeAgentError,
  type AgentEvent,
} from "../src/main/agentBridge";
import { CodexAppServerProvider } from "../src/main/codexAppServerProvider";
import { Store } from "../src/main/store";
import { Engine } from "../src/main/engine";
import { MockProvider } from "../src/main/mockProvider";
import type { ProviderAdapter, ProviderCallbacks, TurnContext } from "../src/main/provider";

const CLI = join(__dirname, "..", "cli", "tivano.mjs");
const CODEX_FIXTURE = fileURLToPath(new URL("./fixtures/codex-app-server.mjs", import.meta.url));
const dirs: string[] = [];
const fresh = () => {
  const d = mkdtempSync(join(tmpdir(), "tivano-agent-"));
  dirs.push(d);
  return d;
};
const services: AgentBridgeService[] = [];
afterEach(() => {
  for (const s of services) s.dispose();
  services.length = 0;
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

type Script = (ctx: TurnContext, cb: ProviderCallbacks, h: Handle) => void;
interface Handle {
  cancelled: boolean;
  resumed: { approved: boolean; optionId?: string | undefined; providerKey?: string | undefined }[];
  declined: string[];
  answered: string[];
}
function fakeAdapter(script: Script, mode: "codex" | "mock" = "codex") {
  const calls: { ctx: TurnContext; h: Handle }[] = [];
  const ended: string[] = [];
  const adapter: ProviderAdapter = {
    descriptor: { id: mode, label: mode === "codex" ? "Codex" : "Mock", mode, synthetic: true },
    start(ctx: TurnContext, cb: ProviderCallbacks) {
      const h: Handle = { cancelled: false, resumed: [], declined: [], answered: [] };
      calls.push({ ctx, h });
      setTimeout(() => script(ctx, cb, h), 0);
      return {
        cancel: () => void (h.cancelled = true),
        resume: (approved: boolean, optionId?: string, providerKey?: string) => void h.resumed.push({ approved, optionId, providerKey }),
        decline: (id: string) => void h.declined.push(id),
        answer: (key: string) => void h.answered.push(key),
      };
    },
    endSession: (id: string) => void ended.push(id),
    dispose: async () => ({ children: [], orphanedPending: 0 }),
  };
  const engine = {
    providerDescriptor: adapter.descriptor,
    codexModels: async () => ({
      state: "ready" as const,
      models: [
        { id: "gpt-a", name: "Model A", isDefault: false },
        { id: "gpt-b", name: "Model B", isDefault: true },
      ],
    }),
  } as never;
  return { adapter, engine, calls, ended };
}
const collect = async (runner: EphemeralAgentRunner, req: Parameters<EphemeralAgentRunner["run"]>[0], signal?: AbortSignal) => {
  const events: AgentEvent[] = [];
  await runner.run(req, (e) => events.push(e), signal);
  return events;
};
const waitUntil = async (pred: () => boolean, timeoutMs = 4000) => {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for test condition");
    await new Promise((r) => setTimeout(r, 5));
  }
};

describe("agent bridge helpers", () => {
  it("derives its own endpoint, distinct from Local control", () => {
    const pipe = agentBridgeEndpoint("C:\\Users\\Synthetic\\AppData\\Roaming\\Tivano Windows Dev", "win32");
    expect(pipe).toMatch(/^\\\\\.\\pipe\\tivano-agent-[0-9a-f]{32}$/);
    expect(agentBridgeEndpoint("c:\\users\\synthetic\\appdata\\roaming\\tivano windows dev\\", "win32")).toBe(pipe);
    const other = process.platform === "win32" ? "linux" : "win32";
    expect(agentBridgeEndpoint("/data/root", other === "win32" ? "linux" : process.platform)).toBe(
      process.platform === "win32" ? agentBridgeEndpoint("/data/root") : posix.join("/data/root", "control", "agent.sock"),
    );
  });

  it("encodes and decodes opaque model ids", () => {
    expect(encodeAgentModel("codex", "gpt-b")).toBe("codex/gpt-b");
    expect(encodeAgentModel("mock")).toBe("mock");
    expect(decodeAgentModel("codex/gpt/b")).toEqual({ provider: "codex", model: "gpt/b" });
    expect(decodeAgentModel("codex/")).toEqual({ provider: "codex" });
    expect(decodeAgentModel("mock")).toEqual({ provider: "mock" });
  });

  it("sanitizes errors: ANSI, secrets, whitespace, length", () => {
    expect(sanitizeAgentError("\u001b[31mfailed\u001b[0m\n  with   Bearer abcdefghijkl")).toBe("failed with [redacted]");
    expect(sanitizeAgentError("api_key=SYNTHETICVALUE123 sk-synthetic12345")).toBe("[redacted] [redacted]");
    expect(sanitizeAgentError("   ")).toBe("Provider error.");
    const long = sanitizeAgentError("x".repeat(500));
    expect(long.length).toBe(300);
    expect(long.endsWith("…")).toBe(true);
  });

  it("approves file changes and declines commands, plans and permissions", () => {
    const decision = [
      { id: "deny", title: "Deny", role: "deny", scope: "none" },
      { id: "once", title: "Allow once", role: "approve", scope: "once" },
      { id: "session", title: "Allow for session", role: "approve", scope: "session" },
    ] as const;
    expect(agentApprovalDecision({ kind: "action", headline: "Codex requests approval", options: [...decision] })).toEqual({ approve: true, optionId: "once" });
    expect(agentApprovalDecision({ kind: "command", headline: "Codex requests approval", options: [...decision] })).toEqual({ approve: false, optionId: "deny" });
    expect(agentApprovalDecision({ kind: "plan", headline: "Plan", options: [] })).toEqual({ approve: false, optionId: "decline" });
    expect(
      agentApprovalDecision({
        kind: "action",
        headline: "Codex requests permissions",
        options: [
          { id: "decline", title: "Decline", role: "deny", scope: "none" },
          { id: "turn", title: "Allow once", role: "approve", scope: "turn" },
        ],
      }),
    ).toEqual({ approve: false, optionId: "decline" });
    // Codex decisionOptions sorts "cancel" (Stop turn) before "decline" — must pick "decline".
    expect(
      agentApprovalDecision({
        kind: "command",
        headline: "Codex requests approval",
        options: [
          { id: "cancel", title: "Stop turn", role: "deny", scope: "none" },
          { id: "decline", title: "Decline", role: "deny", scope: "none" },
          { id: "accept", title: "Approve", role: "approve", scope: "once" },
        ],
      }),
    ).toEqual({ approve: false, optionId: "decline" });
  });

  it("resolves edit paths against the cwd with explicit win32/posix rules", () => {
    expect(resolveAgentFilePath("notes/a.md", "C:\\Work\\Book", "win32")).toBe(win32.join("C:\\Work\\Book", "notes", "a.md"));
    expect(resolveAgentFilePath("D:\\Other\\b.md", "C:\\Work\\Book", "win32")).toBe("D:\\Other\\b.md");
    expect(resolveAgentFilePath("NUL", "C:\\Work", "win32")).toBeNull();
    expect(resolveAgentFilePath("./a/../b.md", "/work/book", "linux")).toBe(posix.join("/work/book", "b.md"));
    expect(resolveAgentFilePath("/abs/c.md", "/work/book", "linux")).toBe("/abs/c.md");
    expect(resolveAgentFilePath("/dev/null", "/work", "linux")).toBeNull();
  });
});

describe("EphemeralAgentRunner", () => {
  it("lists the bound provider's models with exactly one default", async () => {
    const f = fakeAdapter(() => {});
    const r = await new EphemeralAgentRunner(f.engine, () => f.adapter).models();
    expect(r).toEqual({
      version: 1,
      capabilities: AGENT_CAPABILITIES,
      models: [
        { id: "codex/gpt-a", label: "Model A", providerName: "Codex", isDefault: false },
        { id: "codex/gpt-b", label: "Model B", providerName: "Codex", isDefault: true },
      ],
    });
    const multiDefaultEngine = {
      providerDescriptor: f.adapter.descriptor,
      codexModels: async () => ({
        state: "ready" as const,
        models: [
          { id: "gpt-a", name: "Model A", isDefault: true },
          { id: "gpt-b", name: "Model B", isDefault: true },
        ],
      }),
    } as never;
    const clamped = await new EphemeralAgentRunner(multiDefaultEngine, () => f.adapter).models();
    expect(clamped.models.filter((m) => m.isDefault).map((m) => m.id)).toEqual(["codex/gpt-a"]);
    expect(await new EphemeralAgentRunner(f.engine, () => null).models()).toEqual({ version: 1, capabilities: AGENT_CAPABILITIES, models: [] });
  });

  it("uses the agent catalog fallback when the engine catalog is unavailable", async () => {
    const f = fakeAdapter(() => {});
    let fallbackCalls = 0;
    f.adapter.agentModelCatalog = async () => {
      fallbackCalls++;
      return [{ id: "gpt-c", name: "Model C", efforts: [], isDefault: true }];
    };
    const unavailableEngine = {
      providerDescriptor: f.adapter.descriptor,
      codexModels: async () => ({ state: "unavailable" as const, reason: "ready-session model/list failed" }),
    } as never;
    const listed = await new EphemeralAgentRunner(unavailableEngine, () => f.adapter).models();
    expect(fallbackCalls).toBe(1);
    expect(listed).toEqual({
      version: 1,
      capabilities: AGENT_CAPABILITIES,
      models: [{ id: "codex/gpt-c", label: "Model C", providerName: "Codex", isDefault: true }],
    });
  });

  it("refuses concurrent --session --model runs with session_busy across async catalog awaits", async () => {
    let release: (() => void) | undefined;
    let autoDone = true;
    const f = fakeAdapter((_ctx, cb) => {
      if (autoDone) {
        autoDone = false;
        cb.onDone();
      } else {
        release = () => cb.onDone();
      }
    });
    const resolvers: ((v: unknown) => void)[] = [];
    let firstCatalog = true;
    const slowEngine = {
      providerDescriptor: f.adapter.descriptor,
      codexModels: () => {
        if (firstCatalog) {
          firstCatalog = false;
          return Promise.resolve({ state: "ready" as const, models: [{ id: "gpt-a", name: "A", isDefault: true }] });
        }
        return new Promise((res) => {
          resolvers.push(res);
        });
      },
    } as never;
    const runner = new EphemeralAgentRunner(slowEngine, () => f.adapter);
    const cwd = fresh();
    const initial = await collect(runner, { cwd, prompt: "first", model: "codex/gpt-a" });
    const session = (initial[0] as { session: string }).session;

    const p1 = collect(runner, { cwd, prompt: "one", model: "codex/gpt-a", session });
    await waitUntil(() => resolvers.length === 1, 10_000);
    const p2 = collect(runner, { cwd, prompt: "two", model: "codex/gpt-a", session });
    await waitUntil(() => resolvers.length === 2, 10_000);
    resolvers[0]!({ state: "ready" as const, models: [{ id: "gpt-a", name: "A", isDefault: true }] });
    await waitUntil(() => release !== undefined, 10_000);
    resolvers[1]!({ state: "ready" as const, models: [{ id: "gpt-a", name: "A", isDefault: true }] });

    const secondEvents = await p2;
    expect(secondEvents).toEqual([{ type: "error", code: "bad_request", message: "session_busy" }]);
    expect(f.ended).toEqual([]);
    release!();
    expect((await p1).at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
  }, 15_000);

  it("streams text, thinking, tools and changed files, then done", async () => {
    const cwd = fresh();
    const f = fakeAdapter((_ctx, cb) => {
      cb.onReasoning?.({ itemId: "r1", delta: "plan" });
      cb.onReasoning?.({ itemId: "r1", done: true, finalText: "plan" });
      cb.onReasoning?.({ itemId: "r2", done: true, finalText: "late" });
      cb.onChunk(1, "Hel");
      cb.onMessageText?.(2, "Hello");
      cb.onToolActivity?.({ itemId: "t1", kind: "read", title: "book.md", status: "started" });
      cb.onToolActivity?.({ itemId: "t1", kind: "read", title: "book.md", status: "completed" });
      cb.onToolActivity?.({ itemId: "t2", kind: "edit", title: "notes.md", status: "started" });
      cb.onFileChanges?.(["notes.md", "notes.md"]);
      cb.onDone();
      cb.onChunk(3, "after done");
    });
    const runner = new EphemeralAgentRunner(f.engine, () => f.adapter);
    const events = await collect(runner, { cwd, prompt: "Summarize", model: "codex/gpt-a" });
    const session = (events[0] as { session: string }).session;
    expect(events).toEqual([
      { type: "session", session, resumed: false },
      { type: "thinking", delta: "plan" },
      { type: "thinking", delta: "late" },
      { type: "text", delta: "Hel" },
      { type: "text", delta: "lo" },
      { type: "tool_start", id: "t1", name: "read", input: { path: "book.md" } },
      { type: "tool_end", id: "t1", ok: true, status: "completed" },
      { type: "tool_start", id: "t2", name: "edit", input: { path: "notes.md" } },
      { type: "file", path: join(f.calls[0]!.ctx.workspace!.directory, "notes.md") },
      { type: "tool_end", id: "t2", ok: true, status: "completed" },
      { type: "done", stopReason: "end_turn" },
    ]);
    const ctx = f.calls[0]!.ctx;
    expect(ctx).toMatchObject({ threadId: session, model: "gpt-a", runtimeMode: "autoAcceptEdits", interactionMode: "build" });
  });

  it("auto-approves edits, declines commands and answers questions empty", async () => {
    const f = fakeAdapter((_ctx, cb) => {
      cb.onApproval({ kind: "action", headline: "Codex requests approval", title: "edit", symbol: "s", options: [{ id: "once", title: "Allow once", role: "approve", scope: "once" }] });
      cb.onApproval({ kind: "command", headline: "Codex requests approval", title: "rm", symbol: "s", options: [{ id: "deny", title: "Deny", role: "deny", scope: "none" }] });
      cb.onQuestion?.({ providerKey: "q1", questions: [] });
      setTimeout(() => cb.onDone(), 5);
    });
    await collect(new EphemeralAgentRunner(f.engine, () => f.adapter), { cwd: fresh(), prompt: "go" });
    const h = f.calls[0]!.h;
    expect(h.resumed).toEqual([
      { approved: true, optionId: "once" },
      { approved: false, optionId: "deny" },
    ]);
    expect(h.declined).toEqual([]);
    expect(h.answered).toEqual(["q1"]);
  });

  it("correlates automatic approval answers with the request providerKey", async () => {
    const f = fakeAdapter((_ctx, cb) => {
      cb.onApproval({
        kind: "action",
        headline: "Codex requests approval",
        title: "edit",
        symbol: "s",
        providerKey: "approval-1",
        options: [{ id: "once", title: "Allow once", role: "approve", scope: "once" }],
      });
      setTimeout(() => cb.onDone(), 5);
    });
    await collect(new EphemeralAgentRunner(f.engine, () => f.adapter), { cwd: fresh(), prompt: "go" });
    expect(f.calls[0]!.h.resumed).toEqual([{ approved: true, optionId: "once", providerKey: "approval-1" }]);
  });

  it("reports honest bad_request / model_unavailable / provider errors", async () => {
    const f = fakeAdapter((_ctx, cb) => cb.onError("boom\n access_token=SYNTHETICSECRET1"));
    const runner = new EphemeralAgentRunner(f.engine, () => f.adapter);
    const cwd = fresh();
    const first = async (req: Parameters<EphemeralAgentRunner["run"]>[0]) => (await collect(runner, req)).at(-1);
    expect(await first({ cwd, prompt: "  " })).toEqual({ type: "error", code: "bad_request", message: "Prompt must not be empty." });
    expect(await first({ cwd: "relative/dir", prompt: "x" })).toMatchObject({ code: "bad_request", message: "Working directory must be an absolute path." });
    expect(await first({ cwd: join(cwd, "missing"), prompt: "x" })).toMatchObject({ code: "bad_request" });
    expect(await first({ cwd, prompt: "x".repeat(900_001) })).toMatchObject({ code: "bad_request", message: "Prompt exceeds maximum size." });
    expect(await first({ cwd, prompt: "x", model: "claude/opus" })).toMatchObject({ code: "model_unavailable" });
    expect(await first({ cwd, prompt: "x", model: "codex/missing-model" })).toMatchObject({ code: "model_unavailable" });
    expect(await first({ cwd, prompt: "x" })).toEqual({ type: "error", code: "internal", message: "boom [redacted]" });
    expect(f.calls.length).toBe(1);
    expect(await collect(new EphemeralAgentRunner(f.engine, () => null), { cwd, prompt: "x" })).toEqual([
      { type: "error", code: "app_unavailable", message: "Tivano is unavailable." },
    ]);
  });

  it("validates Windows working directories with win32 rules", async () => {
    const f = fakeAdapter(() => {});
    const runner = new EphemeralAgentRunner(f.engine, () => f.adapter, "win32");
    expect((await collect(runner, { cwd: "\\no-drive", prompt: "x" }))[0]).toMatchObject({ code: "bad_request", message: "Working directory must be an absolute path." });
    expect((await collect(runner, { cwd: "C:\\definitely\\missing\\dir", prompt: "x" }))[0]).toMatchObject({ code: "bad_request", message: "Working directory does not exist or is not a directory." });
  });

  it("cancels the provider turn when the client goes away", async () => {
    const f = fakeAdapter((_ctx, cb) => cb.onChunk(1, "partial"));
    const ac = new AbortController();
    const events: AgentEvent[] = [];
    const run = new EphemeralAgentRunner(f.engine, () => f.adapter).run({ cwd: fresh(), prompt: "x" }, (e) => {
      events.push(e);
      if (e.type === "text") ac.abort();
    }, ac.signal);
    await run;
    expect(f.calls[0]!.h.cancelled).toBe(true);
    expect(events.map((e) => e.type)).toEqual(["session", "text"]);
  });

  it("reuses a session for follow-ups, refuses busy ones and expires idle ones", async () => {
    let clock = 0;
    let release: (() => void) | undefined;
    const f = fakeAdapter((_ctx, cb) => (release = () => cb.onDone()));
    const runner = new EphemeralAgentRunner(f.engine, () => f.adapter, process.platform, () => clock);
    const cwd = fresh();
    const firstEvents: AgentEvent[] = [];
    const first = runner.run({ cwd, prompt: "a", model: "codex/gpt-b" }, (e) => firstEvents.push(e));
    await waitUntil(() => firstEvents.length > 0 && release !== undefined);
    const session = (firstEvents[0] as { session: string }).session;
    expect(await collect(runner, { cwd, prompt: "b", session })).toEqual([{ type: "error", code: "bad_request", message: "session_busy" }]);
    release!();
    await first;
    release = undefined;
    const follow = collect(runner, { cwd, prompt: "b", session });
    await waitUntil(() => release !== undefined);
    release!();
    expect((await follow)[0]).toEqual({ type: "session", session, resumed: true });
    expect(f.calls[1]!.ctx).toMatchObject({ threadId: session, model: "gpt-b" });
    clock += 30 * 60_000;
    runner.sweep();
    expect(f.ended).toEqual([session]);
    release = undefined;
    const after = collect(runner, { cwd, prompt: "c", session });
    await waitUntil(() => release !== undefined);
    release!();
    expect(((await after)[0] as { session: string }).session).not.toBe(session);
  }, 15_000);

  it("resolves omitted models to the catalog default so explicit and implicit runs share a session", async () => {
    const f = fakeAdapter((_ctx, cb) => cb.onDone());
    const runner = new EphemeralAgentRunner(f.engine, () => f.adapter);
    const cwd = fresh();
    const first = await collect(runner, { cwd, prompt: "a" });
    const session = (first[0] as { session: string }).session;
    expect(f.calls[0]!.ctx.model).toBe("gpt-b");
    const explicit = await collect(runner, { cwd, prompt: "b", session, model: "codex/gpt-b" });
    expect(explicit[0]).toEqual({ type: "session", session, resumed: true });
    const follow = await collect(runner, { cwd, prompt: "c", session });
    expect(follow[0]).toEqual({ type: "session", session, resumed: true });
    expect(f.calls.at(-1)!.ctx.model).toBe("gpt-b");
    const other = await collect(runner, { cwd, prompt: "d", session, model: "codex/gpt-a" });
    expect((other[0] as { session: string }).session).not.toBe(session);
    expect(other[0]).toMatchObject({ resumed: false });
  });

  it("trims session ids and additional directories before use", async () => {
    const f = fakeAdapter((_ctx, cb) => cb.onDone());
    const runner = new EphemeralAgentRunner(f.engine, () => f.adapter);
    const cwd = fresh();
    const extra = fresh();
    const blank = await collect(runner, { cwd, prompt: "a", session: "   ", strictSession: true });
    expect((blank[0] as { type: string }).type).toBe("session");
    const session = (blank[0] as { session: string }).session;
    const padded = await collect(runner, { cwd, prompt: "b", session: `  ${session}\n` });
    expect(padded[0]).toEqual({ type: "session", session, resumed: true });
    const events = await collect(runner, { cwd, prompt: "c", addDirs: [`  ${extra}  `] });
    expect(events.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
    expect(f.calls.at(-1)!.ctx.additionalDirectories).toEqual([realpathSync(extra)]);
  });

  it("leaves a busy session untouched when --session is reused with a mismatched cwd or model", async () => {
    const releases: (() => void)[] = [];
    const f = fakeAdapter((_ctx, cb) => {
      releases.push(() => cb.onDone());
    });
    const runner = new EphemeralAgentRunner(f.engine, () => f.adapter);
    const cwd1 = fresh();
    const cwd2 = fresh();
    const ev1: AgentEvent[] = [];
    const first = runner.run({ cwd: cwd1, prompt: "first", model: "codex/gpt-a" }, (e) => ev1.push(e));
    await waitUntil(() => ev1.length > 0 && releases.length >= 1);
    const s1 = (ev1[0] as { session: string }).session;

    const ev2: AgentEvent[] = [];
    const second = runner.run({ cwd: cwd2, prompt: "second", model: "codex/gpt-a", session: s1 }, (e) => ev2.push(e));
    await waitUntil(() => ev2.length > 0 && releases.length >= 2);
    expect(f.ended).toEqual([]);
    const s2 = (ev2[0] as { session: string }).session;
    expect(s2).not.toBe(s1);

    releases.forEach((fn) => fn());
    await Promise.all([first, second]);
    expect(ev1.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
    expect(ev2.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
  }, 15_000);

  it("validates and forwards --system-prompt, --add-dir and --allow-shell session options", async () => {
    const f = fakeAdapter((_ctx, cb) => cb.onDone());
    const runner = new EphemeralAgentRunner(f.engine, () => f.adapter);
    const cwd = fresh();
    const extra = fresh();
    const events = await collect(runner, {
      cwd,
      prompt: "inspect",
      systemPrompt: "Reader mode",
      addDirs: [extra, extra],
      allowShell: true,
    });
    expect(events.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
    expect(f.calls[0]!.ctx).toMatchObject({
      prompt: "inspect",
      appendSystemPrompt: "Reader mode",
      additionalDirectories: [realpathSync(extra)],
      deniesShell: false,
    });
    expect((await collect(runner, { cwd, prompt: "x", session: "missing", strictSession: true })).at(-1)).toEqual({
      type: "error",
      code: "session_expired",
      message: "Session expired or configuration changed",
    });
  });

  it("wraps the effective system prompt only on a non-native provider's first turn", async () => {
    const f = fakeAdapter((_ctx, cb) => cb.onDone(), "mock");
    const events = await collect(new EphemeralAgentRunner(f.engine, () => f.adapter), {
      cwd: fresh(),
      prompt: "inspect",
      systemPrompt: "Reader mode",
    });
    expect(events.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
    expect(f.calls[0]!.ctx.prompt).toContain("<system_instructions>");
    expect(f.calls[0]!.ctx.prompt).toContain("Reader mode");
    expect(f.calls[0]!.ctx.prompt).toContain("</system_instructions>\n\ninspect");
  });

  it("--allow-shell approves shell commands while the default policy declines them", async () => {
    const approval = {
      kind: "command" as const,
      headline: "Codex requests approval",
      title: "echo synthetic",
      symbol: "$",
      options: [
        { id: "decline", title: "Decline", role: "deny" as const, scope: "none" as const },
        { id: "once", title: "Allow once", role: "approve" as const, scope: "once" as const },
      ],
    };
    const allowed = fakeAdapter((_ctx, cb) => {
      cb.onApproval(approval);
      setTimeout(() => cb.onChunk(1, "ok"), 0);
      setTimeout(() => cb.onDone(), 2);
    });
    await collect(new EphemeralAgentRunner(allowed.engine, () => allowed.adapter), { cwd: fresh(), prompt: "go", allowShell: true });
    expect(allowed.calls[0]!.h.resumed[0]).toMatchObject({ approved: true, optionId: "once" });
    expect(agentApprovalDecision(approval, false)).toEqual({ approve: false, optionId: "decline" });
    expect(agentApprovalDecision(approval, true)).toEqual({ approve: true, optionId: "once" });
  });

  it("uses one recovery turn and then reports policy_denied with the blocked tool title", async () => {
    let turn = 0;
    const f = fakeAdapter((_ctx, cb) => {
      turn += 1;
      if (turn === 1) {
        cb.onApproval({
          kind: "command",
          headline: "Codex requests approval",
          title: "npm test",
          symbol: "$",
          options: [{ id: "decline", title: "Decline", role: "deny", scope: "none" }],
        });
      }
      setTimeout(() => cb.onError("command did not run"), 0);
    });
    const events = await collect(new EphemeralAgentRunner(f.engine, () => f.adapter), { cwd: fresh(), prompt: "test" });
    expect(f.calls.length).toBe(2);
    expect(f.calls[1]!.ctx.prompt).toContain("was denied by headless session policy");
    expect(events.at(-1)).toMatchObject({ type: "error", code: "policy_denied", message: expect.stringContaining("npm test") });
  });

  it("reports tool_end status and a bounded failure summary", async () => {
    const f = fakeAdapter((_ctx, cb) => {
      cb.onToolActivity?.({ itemId: "t1", kind: "command", title: "npm test", status: "failed", detail: "compiler failure" });
      cb.onDone();
    });
    const events = await collect(new EphemeralAgentRunner(f.engine, () => f.adapter), { cwd: fresh(), prompt: "test" });
    expect(events.find((e) => e.type === "tool_end")).toEqual({
      type: "tool_end",
      id: "t1",
      ok: false,
      status: "failed",
      summary: "compiler failure",
    });
  });

  it("leaves no chat behind on a real engine and completes declined MockProvider approvals", async () => {
    const root = fresh();
    const store = new Store(root);
    store.open();
    const mock = new MockProvider({ tickMs: 1 });
    const engine = new Engine(store, mock, root, "t");
    const before = engine.snapshot().threads.length;
    const runner = new EphemeralAgentRunner(engine, () => mock);
    const events = await collect(runner, { cwd: fresh(), prompt: "hello" });
    expect(events.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
    expect(events.some((e) => e.type === "text")).toBe(true);
    const declined = await collect(runner, { cwd: fresh(), prompt: "run [mock:approval]" });
    expect(declined.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
    expect(engine.snapshot().threads.length).toBe(before);
  });

  it("guards AgentBridgeService.start() and EphemeralAgentRunner against concurrent dispose", async () => {
    const root = fresh();
    const f = fakeAdapter((_ctx, cb) => cb.onDone());
    const runner = new EphemeralAgentRunner(f.engine, () => f.adapter);
    const svc = new AgentBridgeService(runner, root, "dev");
    services.push(svc);
    const startP = svc.start();
    svc.dispose();
    await startP;
    expect(svc.listening).toBe(false);
    expect(await runner.models()).toEqual({ version: 1, capabilities: AGENT_CAPABILITIES, models: [] });
    expect(await collect(runner, { cwd: fresh(), prompt: "after dispose" })).toEqual([
      { type: "error", code: "app_unavailable", message: "Tivano is unavailable." },
    ]);
  });
});

describe("tivano agent CLI over the agent endpoint", () => {
  const rig = async () => {
    const root = fresh();
    const f = fakeAdapter((_ctx, cb) => {
      cb.onChunk(1, "Synthetic reply");
      cb.onFileChanges?.(["out.md"]);
      cb.onDone();
    });
    const svc = new AgentBridgeService(new EphemeralAgentRunner(f.engine, () => f.adapter), root, "dev");
    services.push(svc);
    await svc.start();
    expect(svc.listening).toBe(true);
    return { svc, env: { ...process.env, TIVANO_AGENT_SOCKET: svc.endpoint } };
  };
  const runCli = (args: string[], env: NodeJS.ProcessEnv, stdin?: string) =>
    new Promise<{ code: number | null; stdout: string }>((resolve) => {
      const child = spawn(process.execPath, [CLI, ...args], { env });
      let stdout = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.on("close", (code) => resolve({ code, stdout }));
      child.stdin.end(stdin ?? "");
    });

  it("agent models prints the model envelope", async () => {
    const { env } = await rig();
    const r = await runCli(["agent", "models", "--json"], env);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ version: 1, models: [{ id: "codex/gpt-a" }, { id: "codex/gpt-b", isDefault: true }] });
  }, 15_000);

  it("agent run streams JSON lines from stdin and exits 0 on done", async () => {
    const { env } = await rig();
    const cwd = fresh();
    const r = await runCli(["agent", "run", "--json", "--cwd", cwd], env, "Summarize chapter one");
    expect(r.code).toBe(0);
    const lines = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((l) => l.type)).toEqual(["session", "text", "file", "done"]);
    expect(lines[1]).toEqual({ type: "text", delta: "Synthetic reply" });
  }, 15_000);

  it("agent run accepts the macOS 3.0.41 option flags", async () => {
    const { env } = await rig();
    const r = await runCli([
      "agent", "run", "--json", "--cwd", fresh(), "--system-prompt", "Reader mode",
      "--add-dir", fresh(), "--allow-shell", "--strict-session",
    ], env, "inspect");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('"type":"done"');
  }, 15_000);

  it("reports bad arguments and a stopped app as JSON errors with exit 1", async () => {
    const { env } = await rig();
    const missing = await runCli(["agent", "run"], env, "x");
    expect(missing.code).toBe(1);
    expect(JSON.parse(missing.stdout)).toEqual({ type: "error", code: "bad_request", message: "Missing required '--cwd' option." });
    const dup = await runCli(["agent", "models", "--json", "--json"], env);
    expect(JSON.parse(dup.stdout)).toMatchObject({ models: [], error: { code: "bad_request" } });
    const down = await runCli(["agent", "run", "--cwd", fresh()], { ...env, TIVANO_AGENT_SOCKET: join(fresh(), "none.sock") }, "x");
    expect(down.code).toBe(1);
    expect(JSON.parse(down.stdout)).toMatchObject({ type: "error", code: "app_unavailable" });
  }, 15_000);

  it("answers oversize frames with bad_request instead of dropping silently", async () => {
    const { svc } = await rig();
    const reply = await new Promise<{ error?: { code?: string; detail?: string } }>((resolve, reject) => {
      const sock = connect(svc.endpoint);
      const hdr = Buffer.alloc(4);
      hdr.writeUInt32BE(2_000_000, 0);
      let buf = Buffer.alloc(0);
      sock.on("connect", () => sock.write(hdr));
      sock.on("data", (d: Buffer) => {
        buf = Buffer.concat([buf, d]);
        if (buf.length < 4) return;
        const size = buf.readUInt32BE(0);
        if (buf.length < 4 + size) return;
        sock.destroy();
        resolve(JSON.parse(buf.subarray(4, 4 + size).toString("utf8")));
      });
      sock.on("error", reject);
    });
    expect(reply).toEqual({ error: { code: "bad_request", detail: "frame-too-large" } });
  });

  it("rejects null/non-object frames with bad_request and catches runner errors as internal", async () => {
    const { svc } = await rig();
    const sendFrame = (raw: string) =>
      new Promise<{ error?: { code?: string; detail?: string } }>((resolve, reject) => {
        const sock = connect(svc.endpoint);
        const payload = Buffer.from(raw, "utf8");
        const hdr = Buffer.alloc(4);
        hdr.writeUInt32BE(payload.length, 0);
        let buf = Buffer.alloc(0);
        sock.on("connect", () => sock.write(Buffer.concat([hdr, payload])));
        sock.on("data", (d: Buffer) => {
          buf = Buffer.concat([buf, d]);
          if (buf.length < 4) return;
          const size = buf.readUInt32BE(0);
          if (buf.length < 4 + size) return;
          sock.destroy();
          resolve(JSON.parse(buf.subarray(4, 4 + size).toString("utf8")));
        });
        sock.on("error", reject);
      });
    expect(await sendFrame("null")).toEqual({ error: { code: "bad_request", detail: "invalid-frame" } });
    expect(await sendFrame("[1,2]")).toEqual({ error: { code: "bad_request", detail: "invalid-frame" } });

    const root = fresh();
    const f = fakeAdapter(() => {});
    const brokenEngine = {
      providerDescriptor: f.adapter.descriptor,
      codexModels: async () => {
        throw new Error("catalog boom");
      },
    } as never;
    const brokenSvc = new AgentBridgeService(new EphemeralAgentRunner(brokenEngine, () => f.adapter), root, "dev");
    services.push(brokenSvc);
    await brokenSvc.start();
    const res = await runCli(["agent", "models", "--json"], { ...process.env, TIVANO_AGENT_SOCKET: brokenSvc.endpoint });
    expect(res.code).toBe(1);
    expect(JSON.parse(res.stdout)).toMatchObject({ models: [], error: { code: "internal", message: "catalog boom" } });
  }, 15_000);

  it("ignores TIVANO_CONTROL_SOCKET when deriving the agent endpoint from TIVANO_DATA_ROOT", async () => {
    const root = fresh();
    const f = fakeAdapter(() => {});
    const svc = new AgentBridgeService(new EphemeralAgentRunner(f.engine, () => f.adapter), root, "dev");
    services.push(svc);
    await svc.start();
    const env: NodeJS.ProcessEnv = { ...process.env, TIVANO_DATA_ROOT: root, TIVANO_CONTROL_SOCKET: "custom-control-pipe" };
    delete env.TIVANO_AGENT_SOCKET;
    const r = await runCli(["agent", "models", "--json"], env);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ version: 1, models: [{ id: "codex/gpt-a" }, { id: "codex/gpt-b", isDefault: true }] });
  }, 15_000);
});

describe("EphemeralAgentRunner with CodexAppServerProvider fixture", () => {
  const mkCodexEngine = (maxSessions = 8, fixtureEnv: Record<string, string> = {}) => {
    const root = fresh();
    const home = fresh();
    const store = new Store(root);
    store.open();
    let engine!: Engine;
    const codex = new CodexAppServerProvider({
      config: {
        mode: "fixture",
        fixtureScript: CODEX_FIXTURE,
        fixtureNode: process.execPath,
        codexHome: home,
        codexHomeId: home,
        args: ["app-server"],
        env: { CODEX_HOME: home, ...fixtureEnv },
        treeCapability: { supported: false, platform: process.platform, reason: "test" },
      },
      limits: { maxSessions },
      lookupBinding: (tid) => engine.lookupProviderThread(tid),
      bindThread: (tid, b) => engine.bindProviderThread(tid, b),
    });
    engine = new Engine(store, codex, root, "t");
    return { engine, codex };
  };

  it("lists Codex catalog models on cold start and returns empty when unconfigured or unsupported", async () => {
    const { engine, codex } = mkCodexEngine();
    try {
      const runner = new EphemeralAgentRunner(engine, () => codex);
      const listed = await runner.models();
      expect(listed.version).toBe(1);
      expect(listed.models.length).toBe(8);
      expect(listed.models[0]).toEqual({
        id: "codex/fixture-model",
        label: "Fixture Model",
        providerName: "Codex (offline fixture)",
        isDefault: true,
      });
      expect(listed.models.filter((m) => m.isDefault)).toHaveLength(1);
      expect(listed.models.some((m) => m.id === "codex/fixture-max")).toBe(true);
      expect(listed.models.some((m) => m.id === "codex/fixture-hidden")).toBe(false);
      // Real Engine.codexModels() uses the pre-chat lightweight catalog probe.
      expect((await engine.codexModels()).state).toBe("ready");
    } finally {
      await codex.dispose();
    }

    for (const mode of ["unconfigured", "real"] as const) {
      const root = fresh();
      const home = fresh();
      const store = new Store(root);
      store.open();
      let eng!: Engine;
      const unavailable = new CodexAppServerProvider({
        config: {
          mode,
          ...(mode === "real" ? { executable: "C:\\missing\\codex.exe" } : {}),
          codexHome: home,
          codexHomeId: home,
          args: ["app-server"],
          env: { CODEX_HOME: home },
          treeCapability: { supported: false, platform: process.platform, reason: "unsupported" },
        },
        lookupBinding: (tid) => eng.lookupProviderThread(tid),
        bindThread: (tid, b) => eng.bindProviderThread(tid, b),
      });
      eng = new Engine(store, unavailable, root, "t");
      try {
        const runner = new EphemeralAgentRunner(eng, () => unavailable);
        expect(await runner.models()).toEqual({ version: 1, capabilities: AGENT_CAPABILITIES, models: [] });
        expect(await collect(runner, { cwd: fresh(), prompt: "hi" })).toEqual([
          { type: "error", code: "model_unavailable", message: `${unavailable.descriptor.label} is unavailable.` },
        ]);
      } finally {
        await unavailable.dispose();
      }
    }
  }, 20_000);

  it("runs and continues --session on Codex without ChatThread binding, and keeps sidebar empty", async () => {
    const { engine, codex } = mkCodexEngine();
    try {
      const ws = fresh();
      const runner = new EphemeralAgentRunner(engine, () => codex);
      const ev1 = await collect(runner, { cwd: ws, prompt: "hello codex" });
      expect(ev1.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
      expect(ev1.some((e) => e.type === "text")).toBe(true);
      expect(engine.snapshot().threads.length).toBe(0);

      const session = (ev1[0] as { session: string }).session;
      const ev2 = await collect(runner, { cwd: ws, prompt: "follow up", session });
      expect(ev2[0]).toEqual({ type: "session", session, resumed: true });
      expect(ev2.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
      expect(engine.snapshot().threads.length).toBe(0);
    } finally {
      await codex.dispose();
    }
  }, 20_000);

  it("shares teardown when the runner closes during an active Codex turn", async () => {
    const { engine, codex } = mkCodexEngine(8, { TIVANO_CODEX_FIXTURE_INTERRUPT_DELAY_MS: "150" });
    try {
      const ws = fresh();
      const runner = new EphemeralAgentRunner(engine, () => codex);
      const events: AgentEvent[] = [];
      const ac = new AbortController();
      const runPromise = runner.run({ cwd: ws, prompt: "sleep" }, (e) => events.push(e), ac.signal);
      await waitUntil(() => events.some((e) => e.type === "session"), 10_000);
      const session = (events.find((e) => e.type === "session") as { session: string }).session;
      const internal = codex as unknown as {
        sessions: Map<string, { turn: { providerTurnId: string | null } | null }>;
      };
      await waitUntil(() => internal.sessions.get(session)?.turn?.providerTurnId != null, 10_000);

      runner.shutdown();
      ac.abort();
      const disposed = await codex.dispose();
      await runPromise;
      expect(disposed.orphanedPending).toBe(0);
      expect(disposed.children.every((c) => c.confirmed)).toBe(true);
    } finally {
      await codex.dispose();
    }
  }, 20_000);

  it("declines command/permission approvals without interrupting and auto-approves file changes", async () => {
    const { engine, codex } = mkCodexEngine();
    try {
      const ws = fresh();
      const runner = new EphemeralAgentRunner(engine, () => codex);
      const cmdEv = await collect(runner, { cwd: ws, prompt: "approval" });
      expect(cmdEv.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
      const permEv = await collect(runner, { cwd: ws, prompt: "perm" });
      expect(permEv.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
      const fileEv = await collect(runner, { cwd: ws, prompt: "filechange" });
      expect(fileEv.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
      expect(fileEv.some((e) => e.type === "text" && e.delta.includes("granted"))).toBe(true);
    } finally {
      await codex.dispose();
    }
  }, 20_000);

  it("does not exhaust Codex maxSessions across repeated runs or block UI chats", async () => {
    const { engine, codex } = mkCodexEngine(3);
    try {
      const ws = fresh();
      const runner = new EphemeralAgentRunner(engine, () => codex);
      for (let i = 0; i < 6; i++) {
        const ev = await collect(runner, { cwd: ws, prompt: `run ${i}` });
        expect(ev.at(-1)).toEqual({ type: "done", stopReason: "end_turn" });
      }
      // Failed turn releases its session immediately instead of leaking a slot.
      const failEv = await collect(runner, { cwd: ws, prompt: "fail" });
      expect(failEv.at(-1)).toMatchObject({ type: "error" });

      // Regular UI chats can still claim all maxSessions=3 slots by evicting idle ephemeral sessions.
      const project = engine.createProject("P");
      const doneFlags: boolean[] = [];
      for (let i = 0; i < 3; i++) {
        const thread = engine.createThread(project.id, `T${i}`);
        doneFlags.push(false);
        const idx = i;
        codex.start(
          {
            prompt: `chat ${i}`,
            threadId: thread.id,
            turnId: `turn-${i}`,
            workspace: { projectId: project.id, directory: ws },
          },
          {
            onChunk: () => {},
            onApproval: () => {},
            onDone: () => { doneFlags[idx] = true; },
            onError: (m) => { throw new Error(`unexpected chat error: ${m}`); },
            onInterrupted: () => { throw new Error("unexpected chat interrupt"); },
          },
        );
      }
      const deadline = Date.now() + 15_000;
      while (doneFlags.some((d) => !d) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(doneFlags).toEqual([true, true, true]);
    } finally {
      await codex.dispose();
    }
  }, 30_000);
});
