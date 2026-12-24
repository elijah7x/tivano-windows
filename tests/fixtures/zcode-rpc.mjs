// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Offline synthetic ZCode Protocol peer used only by unit tests. It speaks
// newline-delimited JSON-RPC on stdio; no real provider, credential or network.
import { appendFileSync } from "node:fs";
import readline from "node:readline";

const logPath = process.env.ZCODE_FAKE_LOG;
const sessionId = "zcode-session-1";
let turn = 0;
const pendingServer = new Map();
function scrub(value) {
  if (!value || typeof value !== "object") return value;
  const copy = Array.isArray(value) ? [] : {};
  for (const [key, item] of Object.entries(value)) {
    copy[key] = key.toLowerCase().includes("apikey") ? "<redacted>" : scrub(item);
  }
  return copy;
}
function log(type, row = {}) {
  if (!logPath) return;
  appendFileSync(logPath, JSON.stringify({ type, ...scrub(row) }) + "\n");
}
function send(row) {
  process.stdout.write(JSON.stringify(row) + "\n");
}
async function sendFragmented(row, pieces = 5) {
  const text = JSON.stringify(row) + "\n";
  const size = Math.max(1, Math.ceil(text.length / pieces));
  for (let offset = 0; offset < text.length; offset += size) {
    const chunk = text.slice(offset, offset + size);
    await new Promise((resolve, reject) => {
      process.stdout.write(chunk, (error) => error ? reject(error) : resolve());
    });
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}
function result(id, value) {
  send({ id, result: value });
}
function eventRow(type, payload, turnId) {
  return { method: "session/event", params: { sessionId, type, payload, ...(turnId ? { turnId } : {}) } };
}
function event(type, payload, turnId) {
  send(eventRow(type, payload, turnId));
}
function serverRequest(id, method, params) {
  return new Promise((resolve) => {
    pendingServer.set(String(id), resolve);
    send({ id, method, params });
  });
}
function completeTurn(id, resultType = "success", extraText = "") {
  if (extraText) event("model.streaming", { kind: "text_delta", assistantMessageId: "assistant-extra", delta: extraText }, id);
  event("turn.completed", {
    resultType,
    usage: { inputTokens: 120, outputTokens: 15, cacheReadTokens: 7 },
  }, id);
}
async function runPrompt(content) {
  const id = `z-turn-${++turn}`;
  event("turn.started", {}, id);
  event("session.titleUpdated", { source: "generated", title: "Synthetic ZCode chat" });
  if (content === "slow") return;
  if (content === "headers") {
    const response = await serverRequest("server-headers", "interaction/requestProviderRuntimeHeaders", {});
    log("provider-headers-response", { response });
    completeTurn(id, "success", "headers done");
    return;
  }
  if (content === "permission") {
    const response = await serverRequest("server-permission", "interaction/requestPermission", {
      toolName: "Bash",
      toolCallId: "tool-permission",
      reason: "synthetic permission",
      input: { command: "echo synthetic-permission" },
      options: [
        { optionId: "allow", name: "Allow once", kind: "allow_once", response: { action: "allow" } },
        { optionId: "deny", name: "Deny", kind: "deny_once", response: { action: "deny" } },
      ],
    });
    log("permission-response", { response });
    completeTurn(id, "success", "permission done");
    return;
  }
  if (content === "fragmented") {
    await sendFragmented(eventRow("model.streaming", {
      kind: "text_delta", assistantMessageId: "assistant-fragmented", delta: "fragmented ok",
    }, id), 7);
    await sendFragmented(eventRow("turn.completed", {
      resultType: "success",
      usage: { inputTokens: 2, outputTokens: 1, cacheReadTokens: 0 },
    }, id), 6);
    return;
  }
  if (content === "malformed") {
    process.stdout.write("{not-json\n");
    log("malformed-written");
    return;
  }
  if (content === "question") {
    const response = await serverRequest("server-question", "interaction/requestUserInput", {
      questions: [{
        header: "Color",
        question: "Which color?",
        multiSelect: false,
        options: [{ label: "Blue", description: "synthetic" }],
      }],
    });
    log("question-response", { response });
    const answer = response?.content?.answers?.["Which color?"] ?? "none";
    completeTurn(id, "success", `answer:${answer}`);
    return;
  }
  event("model.streaming", { kind: "reasoning_delta", assistantMessageId: "assistant-1", delta: "synthetic reasoning" }, id);
  event("model.streaming", { kind: "text_delta", assistantMessageId: "assistant-1", delta: "Hello " }, id);
  event("model.streaming", { kind: "text_delta", assistantMessageId: "assistant-1", delta: "world" }, id);
  event("model.streaming", {
    kind: "tool_call", toolCallId: "tool-1", toolName: "Edit",
    input: { file_path: `${process.cwd()}/src/example.ts` },
  }, id);
  event("tool.updated", {
    kind: "result", toolCallId: "tool-1",
    result: {
      success: true,
      content: [{ type: "text", text: "edit complete" }],
      display: {
        kind: "file_diff", filePath: `${process.cwd()}/src/example.ts`,
        structuredPatch: [{ lines: ["@@", "-old", "+new"] }],
      },
    },
  }, id);
  event("session.updated", {
    querySource: "main_turn", contextWindow: 1000000,
    usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 5 },
  }, id);
  completeTurn(id);
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let row;
  try { row = JSON.parse(line); } catch { return; }
  if (!row.method) {
    const pending = pendingServer.get(String(row.id));
    if (pending) {
      pendingServer.delete(String(row.id));
      pending(row.result ?? row.error ?? null);
    }
    return;
  }
  log("request", { id: row.id, method: row.method, params: row.params });
  if (row.method === "provider/updateAccountConfig") return result(row.id, { status: "received" });
  if (row.method === "session/create") return result(row.id, { session: { sessionId } });
  if (row.method === "session/resume") return result(row.id, { session: { sessionId: row.params?.sessionId } });
  if (row.method === "session/setMode") return result(row.id, {});
  if (row.method === "session/subscribe") return result(row.id, {});
  if (row.method === "session/send") {
    result(row.id, { accepted: true });
    const content = String(row.params?.content ?? "");
    setImmediate(() => void runPrompt(content));
    return;
  }
  if (row.method === "session/compact") return result(row.id, {});
  if (row.method === "session/stop") {
    result(row.id, {});
    if (turn) event("turn.completed", { resultType: "cancelled" }, `z-turn-${turn}`);
    return;
  }
  if (row.method === "session/close") {
    result(row.id, {});
    setImmediate(() => process.exit(0));
    return;
  }
  send({ id: row.id, error: { code: -32601, message: "unknown synthetic method" } });
});
log("fixture-started", { argv: process.argv.slice(2) });
