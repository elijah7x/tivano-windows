// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-91 Kimi Code ACP tests. Every peer is the offline synthetic fixture;
// no real CLI, credential, network or provider data is touched.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { AcpSession, type AcpSessionConfiguration, type AcpSessionEvent, type AcpSessionOptions } from "../src/main/acpSession";
import { KimiWireTailer, kimiHomeDirectory, kimiLoginRequiredMessage, kimiMissingModeMessage, resolveKimiWantedMode } from "../src/main/acpKimi";
import type { InteractionMode, RuntimeMode } from "../src/shared/types";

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
async function waitFor<T>(read: () => T | undefined, timeoutMs = 6000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("timed out waiting for Kimi fake peer");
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
function tempWorkspace(label: string): { workspace: string; logPath: string; kimiHome: string } {
  const workspace = mkdtempSync(join(tmpdir(), `tivano-kimi-${label}-`));
  cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));
  return {
    workspace,
    logPath: join(workspace, "fake-peer.jsonl"),
    kimiHome: join(workspace, "kimi-home"),
  };
}
function configuration(input: {
  workspace: string;
  logPath: string;
  kimiHome?: string;
  runtimeMode?: RuntimeMode;
  interactionMode?: InteractionMode;
  environment?: Record<string, string>;
}): AcpSessionConfiguration {
  return {
    provider: "kimi",
    executable: process.execPath,
    workingDirectory: input.workspace,
    environment: {
      ...systemEnv(),
      ACP_FAKE_LOG: input.logPath,
      ACP_FAKE_PROVIDER: "kimi",
      ...(input.kimiHome ? { KIMI_CODE_HOME: input.kimiHome } : {}),
      ...input.environment,
    },
    runtimeMode: input.runtimeMode ?? "supervised",
    interactionMode: input.interactionMode ?? "build",
    clientVersion: "kimi-acp-test",
    launchSpacingMs: 0,
  };
}
async function startedSession(config: AcpSessionConfiguration): Promise<{ session: AcpSession; events: AcpSessionEvent[] }> {
  const session = new AcpSession(config, sessionOptions());
  const events: AcpSessionEvent[] = [];
  session.onEvent = (event) => events.push(event);
  cleanups.push(async () => { await session.stopAndWait(2000); });
  await session.start();
  return { session, events };
}
async function sendAndWait(session: AcpSession, events: AcpSessionEvent[], text: string): Promise<AcpSessionEvent & { type: "turnCompleted" }> {
  const before = events.length;
  await session.send({ text, runtimeMode: "supervised", interactionMode: "build" });
  const terminal = await waitFor(() => events.slice(before).find((event) => event.type === "turnCompleted"));
  return terminal as AcpSessionEvent & { type: "turnCompleted" };
}

describe("Kimi Code ACP provider through the offline fake peer", () => {
  it("maps Windows runtime modes onto Kimi's advertised session modes", async () => {
    for (const [runtimeMode, expected] of [
      ["supervised", "default"],
      ["auto", "auto"],
      ["fullAccess", "yolo"],
    ] as const) {
      const { workspace, logPath, kimiHome } = tempWorkspace(`mode-${runtimeMode}`);
      const { session } = await startedSession(configuration({ workspace, logPath, kimiHome, runtimeMode }));
      await waitFor(() => readLog(logPath).find((row) => row.type === "config" && row.configId === "mode" && row.value === expected));
      await session.stopAndWait(2000);
    }
  }, 20000);

  it("fails a missing advertised Kimi mode before any prompt is sent", () => {
    expect(() => resolveKimiWantedMode({
      runtimeMode: "supervised",
      interaction: "build",
      availableModeIDs: new Set(["plan", "build"]),
    })).toThrow(kimiMissingModeMessage);
    expect(resolveKimiWantedMode({
      runtimeMode: "fullAccess",
      interaction: "build",
      availableModeIDs: new Set(["default", "auto", "yolo"]),
    })).toBe("yolo");
  });

  it("surfaces Kimi sign-in instead of opening an authentication flow", async () => {
    const { workspace, logPath, kimiHome } = tempWorkspace("auth");
    const session = new AcpSession(configuration({
      workspace,
      logPath,
      kimiHome,
      environment: { ACP_FAKE_AUTH: "1" },
    }), sessionOptions());
    cleanups.push(async () => { await session.stopAndWait(2000); });
    await expect(session.start()).rejects.toThrow(kimiLoginRequiredMessage);
    expect(readLog(logPath).some((row) => row.type === "request" && row.method === "authenticate")).toBe(false);
  }, 15000);

  it("presents Kimi permission questions as questions and writes the selected wire option", async () => {
    const { workspace, logPath, kimiHome } = tempWorkspace("permission");
    const { session, events } = await startedSession(configuration({ workspace, logPath, kimiHome }));
    void session.send({ text: "ask-kimi-permission", runtimeMode: "supervised", interactionMode: "build" });
    const question = await waitFor(() => events.find((event) => event.type === "question"));
    if (question.type !== "question") throw new Error("unreachable");
    expect(question.request.questions[0]).toMatchObject({
      id: "q0",
      header: "AskUserQuestion",
      choices: [{ label: "Yes" }, { label: "No" }],
    });
    const written = new Promise<boolean>((resolve) => {
      session.answerQuestion(question.request.id, { q0: ["Yes"] }, {}, resolve);
    });
    await expect(written).resolves.toBe(true);
    const terminal = await waitFor(() => events.find((event) => event.type === "turnCompleted"));
    expect(terminal).toMatchObject({ status: "completed" });
    expect(readLog(logPath).find((row) => row.type === "client-response" && row.request === "kimi-perm-1"))
      .toMatchObject({ result: { outcome: { outcome: "selected", optionId: "q0_yes" } } });
    await session.stopAndWait(2000);
  }, 15000);

  it("keeps Kimi plan approval interactive even in full-access mode", async () => {
    const { workspace, logPath, kimiHome } = tempWorkspace("plan");
    const { session, events } = await startedSession(configuration({ workspace, logPath, kimiHome, runtimeMode: "fullAccess" }));
    void session.send({ text: "ask-kimi-plan", runtimeMode: "fullAccess", interactionMode: "build" });
    const approval = await waitFor(() => events.find((event) => event.type === "approval"));
    if (approval.type !== "approval") throw new Error("unreachable");
    expect(approval.request.kind).toBe("plan");
    const written = new Promise<boolean>((resolve) => session.resolveApproval(approval.request.id, "plan_accept", resolve));
    await expect(written).resolves.toBe(true);
    const terminal = await waitFor(() => events.find((event) => event.type === "turnCompleted"));
    expect(terminal).toMatchObject({ status: "completed" });
    expect(readLog(logPath).find((row) => row.type === "client-response" && row.request === "kimi-plan-1"))
      .toMatchObject({ result: { outcome: { outcome: "selected", optionId: "plan_accept" } } });
    await session.stopAndWait(2000);
  }, 15000);

  it("turns Kimi's bare end_turn into the vendor-specific empty-turn failure", async () => {
    const { workspace, logPath, kimiHome } = tempWorkspace("empty");
    const { session, events } = await startedSession(configuration({ workspace, logPath, kimiHome }));
    const terminal = await sendAndWait(session, events, "kimi-empty");
    expect(terminal).toMatchObject({
      status: "failed",
      error: expect.stringContaining("Kimi Code ended the turn without a reply."),
    });
    await session.stopAndWait(2000);
  }, 15000);

  it("bridges detached wire turns, background tasks, text, reasoning and tool results", async () => {
    const { workspace, logPath, kimiHome } = tempWorkspace("wire");
    const { session, events } = await startedSession(configuration({ workspace, logPath, kimiHome }));
    const terminal = await sendAndWait(session, events, "kimi-detached");
    expect(terminal).toMatchObject({ status: "completed" });
    const text = events.filter((event) => event.type === "messageDelta").map((event) => event.text).join("");
    const reasoning = events.filter((event) => event.type === "reasoningDelta").map((event) => event.text).join("");
    expect(text).toContain("detached reply");
    expect(reasoning).toContain("detached thinking");
    expect(events.some((event) => event.type === "backgroundTasks" && event.descriptions.includes("synthetic background command"))).toBe(true);
    expect(events.some((event) => event.type === "backgroundTasks" && event.descriptions.length === 0)).toBe(true);
    const started = events.find((event) => event.type === "toolStarted" && event.id === "2:raw-tool");
    expect(started).toMatchObject({
      type: "toolStarted",
      call: { kind: "read", title: "src/example.txt" },
    });
    const updated = events.find((event) => event.type === "toolUpdated" && event.id === "2:raw-tool" && event.update.status === "completed");
    expect(updated).toBeTruthy();
    await session.stopAndWait(2000);
  }, 15000);
});

describe("Kimi wire tailer", () => {
  it("reads complete lines, holds partial lines and follows replacement rotation", async () => {
    const root = mkdtempSync(join(tmpdir(), "tivano-kimi-tailer-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const wireDir = join(root, "sessions", "session-1", "agents", "main");
    mkdirSync(wireDir, { recursive: true });
    const wire = join(wireDir, "wire.jsonl");
    writeFileSync(wire, '{"type":"one"}\n{"type":"part');
    let available = 0;
    const tailer = new KimiWireTailer({ kimiHome: root, sessionID: "session-1", onAvailable: () => available++ });
    cleanups.push(async () => { await tailer.shutDown(); });
    expect((await tailer.takeLines()).lines).toEqual(['{"type":"one"}']);
    writeFileSync(wire, '{"type":"one"}\n{"type":"partial"}\n');
    expect((await tailer.takeLines()).lines).toEqual(['{"type":"partial"}']);
    writeFileSync(wire, '{"type":"rotated"}\n');
    expect((await tailer.takeLines()).lines).toEqual(['{"type":"rotated"}']);
    await tailer.shutDown();
  }, 10000);

  it("keeps wire batches bounded without dropping complete lines", async () => {
    const root = mkdtempSync(join(tmpdir(), "tivano-kimi-batch-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const wireDir = join(root, "sessions", "session-batch", "agents", "main");
    mkdirSync(wireDir, { recursive: true });
    const wire = join(wireDir, "wire.jsonl");
    writeFileSync(wire, Array.from({ length: 2001 }, (_, index) => `{"n":${index}}`).join("\n") + "\n");
    const tailer = new KimiWireTailer({ kimiHome: root, sessionID: "session-batch", onAvailable: () => {} });
    cleanups.push(async () => { await tailer.shutDown(); });
    const first = await tailer.takeLines();
    expect(first.lines).toHaveLength(2000);
    expect(first.hasMore).toBe(true);
    expect(first.lines[0]).toBe('{"n":0}');
    expect(first.lines[1999]).toBe('{"n":1999}');
    const second = await tailer.takeLines();
    expect(second.lines).toEqual(['{"n":2000}']);
    await tailer.shutDown();
  }, 10000);

  it("resolves Kimi's root session index and bucketed session directories", async () => {
    const root = mkdtempSync(join(tmpdir(), "tivano-kimi-index-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const indexed = join(root, "indexed-session");
    const wireDir = join(indexed, "agents", "main");
    mkdirSync(wireDir, { recursive: true });
    writeFileSync(join(wireDir, "wire.jsonl"), '{"type":"indexed"}\n');
    writeFileSync(join(root, "session_index.jsonl"), `${JSON.stringify({ sessionId: "indexed-id", sessionDir: indexed })}\n`);
    const indexedTailer = new KimiWireTailer({ kimiHome: root, sessionID: "indexed-id", onAvailable: () => {} });
    cleanups.push(async () => { await indexedTailer.shutDown(); });
    expect(await indexedTailer.hasSessionDirectory()).toBe(true);
    expect((await indexedTailer.takeLines()).lines).toEqual(['{"type":"indexed"}']);
    await indexedTailer.shutDown();

    const bucketedWire = join(root, "sessions", "bucket-a", "bucketed-id", "agents", "main");
    mkdirSync(bucketedWire, { recursive: true });
    writeFileSync(join(bucketedWire, "wire.jsonl"), '{"type":"bucketed"}\n');
    const bucketedTailer = new KimiWireTailer({ kimiHome: root, sessionID: "bucketed-id", onAvailable: () => {} });
    cleanups.push(async () => { await bucketedTailer.shutDown(); });
    expect(await bucketedTailer.hasSessionDirectory()).toBe(true);
    expect((await bucketedTailer.takeLines()).lines).toEqual(['{"type":"bucketed"}']);
    await bucketedTailer.shutDown();
  }, 10000);

  it("honours KIMI_CODE_HOME and otherwise uses the user profile .kimi-code directory", () => {
    expect(kimiHomeDirectory({ KIMI_CODE_HOME: "  C:\\synthetic-kimi  " })).toBe("C:\\synthetic-kimi");
    expect(kimiHomeDirectory({ USERPROFILE: "C:\\Users\\synthetic" })).toBe(join("C:\\Users\\synthetic", ".kimi-code"));
  });
});
