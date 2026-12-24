#!/usr/bin/env node
// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Offline synthetic Pi/omp line-RPC peer. It speaks newline-delimited JSON on
// stdio, logs inbound frames to PI_FAKE_LOG, and never touches a real CLI,
// credential, network or user file beyond the test-owned gate file it is asked
// to read.

import fs from "node:fs";
import readline from "node:readline";

const logFile = process.env.PI_FAKE_LOG || "";
const sessionFile = process.env.PI_FAKE_SESSION_FILE || "pi-session-test.jsonl";
function log(row) {
  if (!logFile) return;
  fs.appendFileSync(logFile, JSON.stringify({ ...row, at: Date.now() }) + "\n");
}
function send(row) {
  process.stdout.write(JSON.stringify(row) + "\n");
}
function response(id, command, data = {}) {
  send({ type: "response", id, command, success: true, data });
}
function assistantText(text, usage) {
  send({ type: "message_start", message: { role: "assistant" } });
  const mid = "m1";
  for (const part of text.split(/(?<=\s)/u).filter(Boolean))
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: part } });
  send({
    type: "message_end",
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      ...(usage ? { usage } : {}),
    },
  });
  return mid;
}
function isOmp() {
  return process.argv.slice(2).includes("rpc-ui");
}
function finish(promptID) {
  if (isOmp()) send({ type: "prompt_result", id: promptID || "tivano-turn-1", status: "completed" });
  else send({ type: "agent_end" });
}
function gatePayload() {
  try {
    return JSON.parse(fs.readFileSync(process.env.TIVANO_PI_GATE || process.env.TIVANO_OMP_GATE || "", "utf8"));
  } catch {
    return null;
  }
}
function waitForResponse(id) {
  return new Promise((resolve) => pending.set(id, resolve));
}
const pending = new Map();
const queue = [];
let working = false;
async function enqueue(work) {
  queue.push(work);
  if (working) return;
  working = true;
  while (queue.length) await queue.shift()();
  working = false;
}

log({ type: "fixture-started", argv: process.argv.slice(2) });
if (process.argv.slice(2).includes("models")) {
  process.stdout.write(JSON.stringify({
    models: [
      { provider: "synthetic", id: "large", name: "Synthetic Large", thinking: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] },
      { provider: "synthetic", id: "small", name: "Synthetic Small", thinking: [] },
    ],
  }));
  process.exit(0);
}
if (process.argv.slice(2).includes("rpc-ui")) {
  send({ type: "extension_ui_request", id: "default-model", method: "notify", params: { message: "tivano-default-model " + JSON.stringify({ provider: "synthetic", id: "large" }) } });
}
const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let row;
  try {
    row = JSON.parse(line);
  } catch {
    return;
  }
  log({ type: "inbound", row });
  if (row.type === "extension_ui_response" && pending.has(row.id)) {
    pending.get(row.id)(row);
    pending.delete(row.id);
    return;
  }
  void enqueue(async () => {
    if (row.type === "get_state") {
      response(row.id, "get_state", {
        sessionFile,
        model: { provider: "synthetic", id: "large", contextWindow: 8192 },
      });
      return;
    }
    if (row.type === "get_available_commands") {
      response(row.id, "get_available_commands", { commands: [...(process.env.PI_FAKE_NO_GATE === "1" ? [] : [{ name: "tivano-gate", description: "Tivano gate" }]), { name: "review", description: "Review the change" }] });
      return;
    }
    if (row.type === "set_model") {
      response(row.id, "set_model", { contextWindow: 8192 });
      return;
    }
    if (row.type === "set_thinking_level") {
      response(row.id, "set_thinking_level", {});
      return;
    }
    if (row.type === "compact") {
      response(row.id, "compact", {});
      return;
    }
    if (row.type === "get_commands") {
      response(row.id, "get_commands", { commands: [{ name: "review", description: "Review the change" }] });
      return;
    }
    if (row.type === "get_available_models") {
      response(row.id, "get_available_models", {
        models: [
          { provider: "synthetic", id: "large", name: "Synthetic Large", reasoning: true },
          { provider: "synthetic", id: "small", name: "Synthetic Small", reasoning: false },
        ],
      });
      return;
    }
    if (row.type !== "prompt") return;

    const text = String(row.message || "");
    const gate = gatePayload();
    log({ type: "prompt", text, images: row.images || [], gate });
    send({ type: "agent_start" });

    if (text === "probe-catalog") {
      finish(row.id);
      return;
    }
    if (text === "plan") {
      assistantText("1. inspect\n2. implement");
      finish(row.id);
      return;
    }
    if (text === "pi-usage") {
      send({
        type: "extension_ui_request",
        method: "setStatus",
        params: {
          statusKey: "tivano-usage.v1",
          statusText: JSON.stringify({
            v: 1,
            provider: "synthetic",
            providerName: "Synthetic Pi",
            windows: [{ id: "5h", title: "5-hour limit", usedPercent: 40, resetsAtMs: 1800000000000 }],
            credits: { total: 7.5, currency: "USD", isUsable: true },
            fetchedAtMs: 1799999000000,
            refreshable: true,
          }),
        },
      });
      assistantText("usage ready", { input: 100, output: 20, cacheRead: 10, cacheWrite: 5, cost: { total: 0.0125 } });
      finish(row.id);
      return;
    }
    if (text === "/tivano-usage-refresh") {
      send({
        type: "extension_ui_request",
        method: "setStatus",
        params: {
          statusKey: "tivano-usage.v1",
          statusText: JSON.stringify({
            v: 1,
            provider: "synthetic",
            providerName: "Synthetic Pi",
            windows: [{ id: "5h", title: "5-hour limit", usedPercent: 55, resetsAtMs: 1800000000000 }],
            credits: { total: 6.25, currency: "USD", isUsable: true },
            fetchedAtMs: 1799999001000,
            refreshable: true,
          }),
        },
      });
      send({ type: "response", id: row.id, command: "prompt", success: true, data: {} });
      return;
    }
    if (text === "usage-limit") {
      send({
        type: "message_end",
        message: {
          role: "assistant",
          content: [],
          stopReason: "error",
          errorMessage: "usage limit exceeded; resets in 2 hours",
        },
      });
      finish(row.id);
      return;
    }
    if (text === "approval-twice") {
      for (const n of [1, 2]) {
        const id = `gate-${n}`;
        send({
          type: "extension_ui_request",
          id,
          method: "select",
          params: {
            title: "tivano-gate " + JSON.stringify({
              kind: "command",
              toolName: "bash",
              toolCallId: `tool-${n}`,
              input: { command: `echo approval-${n}` },
            }),
            options: isOmp() ? ["Approve", "Deny"] : ["Allow", "Allow for session", "Deny"],
          },
        });
        const answer = await waitForResponse(id);
        log({ type: "gate-answer", id, answer });
      }
      assistantText("approvals done");
      finish(row.id);
      return;
    }
    if (text === "ask-user") {
      const id = "ask-1";
      send({
        type: "extension_ui_request",
        id,
        method: "ask_user",
        params: {
          questions: [{
            id: "choice",
            header: "Pick",
            prompt: "Which color?",
            choices: [{ label: "Red", detail: "warm" }, { label: "Blue" }],
          }],
        },
      });
      const answer = await waitForResponse(id);
      assistantText(`answer:${(answer.answers && answer.answers.choice || []).join(",")}`);
      finish(row.id);
      return;
    }
    if (text === "todo") {
      send({ type: "tool_execution_start", toolCallId: "todo-1", toolName: "todo", args: { tasks: [] } });
      send({
        type: "tool_execution_end",
        toolCallId: "todo-1",
        result: {
          content: [{ type: "text", text: "todo written" }],
          details: { phases: [{ name: "Build", tasks: [
            { content: "inspect", status: "completed" },
            { content: "implement", status: "in_progress" },
            { content: "verify", status: "blocked", blocker: "tests" },
          ] }] },
        },
      });
      assistantText("todo done");
      finish(row.id);
      return;
    }
    if (text === "native-approval") {
      send({ type: "tool_execution_start", toolCallId: "native-tool", toolName: "bash", args: { command: "echo native" } });
      const id = "native-approval-1";
      send({
        type: "extension_ui_request",
        id,
        method: "select",
        params: { title: "Allow tool: bash\nCommand: echo native", options: isOmp() ? ["Approve", "Deny"] : ["Allow", "Deny"] },
      });
      const answer = await waitForResponse(id);
      log({ type: "gate-answer", id, answer });
      send({ type: "tool_execution_end", toolCallId: "native-tool", result: { content: [{ type: "text", text: "native output" }], details: { exitCode: 0 } } });
      assistantText("native approval done");
      finish(row.id);
      return;
    }
    if (text === "omp-usage-limit") {
      send({ type: "message_start", message: { role: "assistant" } });
      send({
        type: "message_end",
        message: { role: "assistant", content: [], stopReason: "error", errorId: 0x00080000, errorStatus: 429, errorMessage: "usage limit exceeded; resets in 2 hours" },
      });
      send({ type: "prompt_result", id: row.id, status: "error", error: { message: "usage limit exceeded; resets in 2 hours", httpStatus: 429 } });
      return;
    }
    if (text === "cancel-request") {
      const id = "cancel-1";
      send({
        type: "extension_ui_request",
        id,
        method: "select",
        params: { title: "tivano-gate " + JSON.stringify({ kind: "tool", toolName: "write", input: {} }), options: ["Allow", "Deny"] },
      });
      send({ type: "extension_ui_request", id, method: "cancel", params: { targetId: id } });
      assistantText("cancelled request");
      finish(row.id);
      return;
    }

    send({ type: "message_start", message: { role: "assistant" } });
    send({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "synthetic thinking" } });
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Hello " } });
    send({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "world" } });
    send({
      type: "message_end",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Hello world" }],
        usage: { input: 100, output: 20, cacheRead: 10, cacheWrite: 5 },
      },
    });
    send({ type: "tool_execution_start", toolCallId: "tool-1", toolName: "bash", args: { command: "echo synthetic" } });
    send({ type: "tool_execution_update", toolCallId: "tool-1", partialResult: { content: [{ type: "text", text: "partial output" }] } });
    send({
      type: "tool_execution_end",
      toolCallId: "tool-1",
      result: { content: [{ type: "text", text: "synthetic output" }], details: { exitCode: 0 } },
    });
    finish(row.id);
  });
});
process.stdin.on("end", () => process.exit(0));
