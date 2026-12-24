// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Deterministic fake GitHub Copilot CLI peer. It speaks Content-Length
// framed JSON-RPC on stdio and never reads credentials, network state, or any
// real Copilot installation. Scenario selection is explicit through
// COPILOT_FIXTURE_SCENARIO; every received/sent semantic fact is logged as
// JSON lines to COPILOT_FIXTURE_LOG when supplied.

import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const scenario = process.env.COPILOT_FIXTURE_SCENARIO ?? "chat";
const logPath = process.env.COPILOT_FIXTURE_LOG;
const statePath = logPath ? `${logPath}.state.json` : null;
function readRewindPoints() {
  if (!statePath) return 0;
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf8"));
    return Number.isInteger(parsed.rewindPoints) && parsed.rewindPoints >= 0 ? parsed.rewindPoints : 0;
  } catch {
    return 0;
  }
}
function writeRewindPoints(value) {
  if (statePath) writeFileSync(statePath, JSON.stringify({ rewindPoints: value }), "utf8");
}
let buffer = Buffer.alloc(0);
let sessionId = null;
let pendingSendId = null;
let serverRequestSerial = 0;
let rewindPoints = readRewindPoints();

function log(type, extra = {}) {
  if (!logPath) return;
  appendFileSync(logPath, JSON.stringify({ type, scenario, ...extra }) + "\n", "utf8");
}

function writeMessage(message) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}

function respond(id, result = {}) {
  if (id === undefined || id === null) return;
  writeMessage({ jsonrpc: "2.0", id, result });
}

function respondError(id, message, code = -32000) {
  if (id === undefined || id === null) return;
  writeMessage({ jsonrpc: "2.0", id, error: { code, message } });
}

function notify(method, params = {}) {
  writeMessage({ jsonrpc: "2.0", method, params });
}

function sessionEvent(type, data = {}) {
  if (!sessionId) return;
  notify("session.event", { sessionId, event: { type, data } });
}

function serverRequest(method, params = {}) {
  const id = `fixture-server-${++serverRequestSerial}`;
  writeMessage({ jsonrpc: "2.0", id, method, params });
  return id;
}

function finishSend(text = "Copilot fixture reply") {
  sessionEvent("assistant.message_delta", { messageId: "msg-1", deltaContent: text.slice(0, 12) });
  sessionEvent("assistant.message_delta", { messageId: "msg-1", deltaContent: text.slice(12) });
  sessionEvent("assistant.message", { messageId: "msg-1", content: text });
  sessionEvent("assistant.usage", { inputTokens: 7, outputTokens: 5, model: "fixture-model" });
  sessionEvent("session.idle", {});
  const id = pendingSendId;
  pendingSendId = null;
  respond(id, {});
}

function startToolTurn() {
  sessionEvent("tool.execution_start", {
    toolCallId: "tool-1",
    toolName: "powershell",
    arguments: { command: "Write-Output fixture", description: "fixture command" },
  });
  sessionEvent("tool.execution_partial_result", { toolCallId: "tool-1", partialOutput: "fixture\n" });
  sessionEvent("tool.execution_complete", {
    toolCallId: "tool-1",
    success: true,
    result: { content: "fixture\n" },
  });
  finishSend("Copilot fixture tool reply");
}

function malformedChunk() {
  // A well-formed length prefix carrying a body that is not JSON: the frame
  // is complete, so the client decoder (not the transport) must fail.
  process.stdout.write("Content-Length: 5\r\n\r\n{bad}");
}

function parseContentLength(header) {
  for (const line of header.split("\r\n")) {
    const match = /^content-length\s*:\s*(\d+)\s*$/i.exec(line);
    if (match) return Number(match[1]);
  }
  return null;
}

function handleMessage(message) {
  const method = message.method;
  const id = message.id;
  if (!method) {
    if (typeof id === "string" && id.startsWith("fixture-server-")) {
      log("server-request-answer", { id, result: message.result ?? null, error: message.error ?? null });
      if (scenario === "question") finishSend("Question answered");
      if (scenario === "plan") finishSend("Plan implemented");
    }
    return;
  }
  const params = message.params ?? {};
  log("request", { id, method, params });
  switch (method) {
    case "ping":
      respond(id, { protocolVersion: 3, message: params.message });
      return;
    case "session.create":
    case "session.resume":
      sessionId = params.sessionId;
      log(method === "session.create" ? "session-created" : "session-resumed", { sessionId, params });
      if (scenario === "resume-failure") respondError(id, "resume fixture failed");
      else respond(id, { sessionId });
      return;
    case "session.permissions.setMode":
      respond(id, { mode: params.mode });
      return;
    case "session.mode.set":
      respond(id, {});
      return;
    case "session.commands.list":
      respond(id, { commands: [{ name: "fixturecmd", description: "fixture command", aliases: ["fx"] }] });
      return;
    case "session.commands.invoke":
      respond(id, { kind: "text", text: "fixture command output", markdown: false });
      return;
    case "session.model.switchTo":
    case "session.model.setReasoningEffort":
      respond(id, {});
      return;
    case "session.send":
      pendingSendId = id;
      // Every admitted prompt records one rewind point, mirroring the CLI's
      // per-user-turn history checkpointing.
      rewindPoints += 1;
      writeRewindPoints(rewindPoints);
      if (scenario === "permission") {
        sessionEvent("permission.requested", {
          requestId: "perm-1",
          permissionRequest: {
            kind: "shell",
            fullCommandText: "Write-Output approved",
            intention: "Verify the fake permission path",
            toolCallId: "tool-permission",
            canOfferSessionApproval: true,
            commands: [{ identifier: "Write-Output" }],
          },
        });
      } else if (scenario === "question") {
        serverRequest("userInput.request", {
          question: "Choose the fixture answer",
          choices: ["red", "blue"],
          allowFreeform: true,
        });
      } else if (scenario === "plan") {
        serverRequest("exitPlanMode.request", {
          planContent: "1. Inspect\n2. Implement",
          summary: "fixture plan",
        });
      } else if (scenario === "session-error") {
        sessionEvent("session.error", { message: "fixture turn failure" });
        sessionEvent("session.idle", {});
        pendingSendId = null;
        respond(id, {});
      } else if (scenario === "cancel") {
        // Intentionally quiet until session.abort or process shutdown.
      } else if (scenario === "tool") {
        startToolTurn();
      } else if (scenario === "applypatch-string") {
        sessionEvent("tool.execution_start", {
          toolCallId: "patch-1",
          toolName: "apply_patch",
          arguments: "*** Begin Patch\n*** Update File: src/fixture.ts\n@@\n-old\n+new\n*** End Patch",
        });
        sessionEvent("tool.execution_partial_result", { toolCallId: "patch-1", partialOutput: "patching\n" });
        sessionEvent("tool.execution_complete", { toolCallId: "patch-1", success: true, result: { content: "patched" } });
        finishSend("Patch applied");
      } else if (scenario === "malformed-after-start") {
        malformedChunk();
      } else if (scenario === "reasoning") {
        sessionEvent("assistant.reasoning_delta", { reasoningId: "reason-1", deltaContent: "thinking " });
        sessionEvent("assistant.reasoning_delta", { reasoningId: "reason-1", deltaContent: "hard" });
        sessionEvent("assistant.reasoning", { reasoningId: "reason-1", content: "thinking hard" });
        finishSend();
      } else {
        finishSend();
      }
      return;
    case "session.permissions.handlePendingPermissionRequest":
      respond(id, {});
      sessionEvent("permission.completed", { requestId: params.requestId });
      finishSend(params.result?.kind === "reject" ? "Permission declined" : "Permission approved");
      return;
    case "session.abort":
      respond(id, {});
      sessionEvent("session.idle", { aborted: true });
      if (pendingSendId !== null) {
        const sendId = pendingSendId;
        pendingSendId = null;
        respond(sendId, {});
      }
      return;
    case "session.history.compact":
      respond(id, {});
      sessionEvent("session.compaction_complete", { success: true });
      return;
    case "session.history.listRewindPoints":
      respond(id, {
        points: Array.from({ length: rewindPoints }, (_, index) => ({ eventId: `event-${index + 1}` })),
      });
      return;
    case "session.history.rewind":
      if (scenario === "rewind-failure") {
        respond(id, { outcome: "error", error: "fixture rewind failure" });
        return;
      }
      // event-N is the checkpoint recorded before turn N; rewinding to it
      // drops that turn and every later one.
      if (params.eventId) {
        rewindPoints = Math.max(0, Number(String(params.eventId).replace("event-", "")) - 1);
        writeRewindPoints(rewindPoints);
      }
      respond(id, { outcome: "success" });
      return;
    case "models.list":
      respond(id, {
        models: [{
          id: "fixture-model",
          name: "Fixture Model",
          billing: { multiplier: 1 },
          supportedReasoningEfforts: ["low", "high"],
          defaultReasoningEffort: "low",
        }],
      });
      return;
    case "account.getCurrentAuth":
      if (scenario === "signed-out") respond(id, {});
      else respond(id, { authInfo: { login: "fixture-user", copilotUser: { access_type_sku: "copilot", copilot_plan: "business" } } });
      return;
    case "account.getQuota":
      respond(id, {
        quotaSnapshots: {
          premium_interactions: {
            entitlementRequests: 300,
            usedRequests: 30,
            remainingPercentage: 90,
            resetDate: "2027-01-01T00:00:00Z",
          },
          chat: { isUnlimitedEntitlement: true, entitlementRequests: 1 },
          completions: { entitlementRequests: 0 },
        },
      });
      return;
    case "runtime.shutdown":
      respond(id, {});
      setTimeout(() => process.exit(0), 5).unref();
      return;
    default:
      respondError(id, `unknown fixture method ${method}`, -32601);
  }
}

function drain() {
  for (;;) {
    const end = buffer.indexOf("\r\n\r\n");
    if (end < 0) return;
    const header = buffer.subarray(0, end).toString("utf8");
    const length = parseContentLength(header);
    if (length === null) {
      buffer = buffer.subarray(end + 4);
      continue;
    }
    if (buffer.length < end + 4 + length) return;
    const body = buffer.subarray(end + 4, end + 4 + length).toString("utf8");
    buffer = buffer.subarray(end + 4 + length);
    try {
      handleMessage(JSON.parse(body));
    } catch (error) {
      log("fixture-error", { message: String(error?.message ?? error) });
    }
  }
}

process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  drain();
});
process.stdin.on("end", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
log("fixture-started", { argv: process.argv.slice(2) });
