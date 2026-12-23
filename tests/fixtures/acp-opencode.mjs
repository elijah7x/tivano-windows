// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Offline synthetic OpenCode-shaped Agent Client Protocol peer. It never
// reads credentials, reaches the network, or starts another process; its only
// input is JSON-RPC on stdin and its only persistent output is the explicit
// test log named by ACP_FAKE_LOG.

import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import readline from "node:readline";

const JSONRPC = "jsonrpc";
const logFile = process.env.ACP_FAKE_LOG ?? "";
const requireAuth = process.env.ACP_FAKE_AUTH === "1";
const speedVariants = process.env.ACP_FAKE_SPEED_VARIANTS === "1";
const noSessionModels = process.env.ACP_FAKE_NO_SESSION_MODELS === "1";
const noImage = process.env.ACP_FAKE_NO_IMAGE === "1";
const lostSession = process.env.ACP_FAKE_LOST_SESSION === "1";
const reportGuard = process.env.ACP_FAKE_REPORT_GUARD === "1";
const fakeProvider = process.env.ACP_FAKE_PROVIDER ?? "opencode";
const isMiniMax = fakeProvider === "minimaxCode";
const isCommandCode = fakeProvider === "commandcode";
const isDsh = fakeProvider === "dsh";
const isDevin = fakeProvider === "devin";
const isKimi = fakeProvider === "kimi";
const variantBaseID = isDevin ? "devin-synthetic" : "grok-code-fast-1";
const variantFastID = `${variantBaseID}-fast`;
const variantBaseName = isDevin ? "Devin Synthetic" : "Grok Code Fast 1";
const variantFastName = `${variantBaseName} Fast`;
let authenticated = !requireAuth;
let mode = isCommandCode ? "default" : "build";
let model = isDsh
  ? '["deepseek-account","deepseek-flash"]'
  : isMiniMax
    ? "MiniMax-M2.5"
    : isCommandCode
      ? "command-large"
      : speedVariants ? variantBaseID : "opencode/synthetic-large";
let effort = "medium";
let permission = "supervised";
let sessionCounter = 0;
let activeSession = "";
let promptAwaitingCancel = null;
const serverRequests = new Map();

function log(event) {
  if (!logFile) return;
  appendFileSync(logFile, JSON.stringify({ ...event, at: process.hrtime.bigint().toString() }) + "\n");
}
function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}
function respond(id, result) {
  send({ [JSONRPC]: "2.0", id, result });
}
function respondError(id, code, message, data) {
  const error = { code, message, ...(data === undefined ? {} : { data }) };
  send({ [JSONRPC]: "2.0", id, error });
}
function notify(sessionId, update) {
  send({ [JSONRPC]: "2.0", method: "session/update", params: { sessionId, update } });
}
function serverRequest(id, method, params) {
  serverRequests.set(String(id), { method });
  send({ [JSONRPC]: "2.0", id, method, params });
}
function configOptions() {
  const modelOptions = noSessionModels
    ? []
    : isDsh
    ? [
      {
        name: "DeepSeek account",
        group: "deepseek-account",
        options: [
          { value: '["deepseek-account","deepseek-flash"]', name: "DeepSeek-V4.1-Flash" },
          { value: '["deepseek-account","deepseek-v4-pro"]', name: "DeepSeek-V4-Pro" },
        ],
      },
      {
        name: "API key",
        group: "deepseek-official",
        options: [
          { value: '["deepseek-official","deepseek-v4-flash"]', name: "deepseek-v4-flash" },
          { value: '["deepseek-official","deepseek-v4-pro"]', name: "deepseek-v4-pro" },
        ],
      },
    ]
    : isMiniMax
      ? [
        { value: "MiniMax-M2.5", name: "MiniMax M2.5" },
        { value: "MiniMax-M2.5:thinking", name: "MiniMax M2.5 Thinking" },
      ]
      : isCommandCode
        ? [
          { value: "command-large", name: "Command Large" },
          { value: "command-small", name: "Command Small" },
        ]
        : speedVariants
          ? [
            { value: variantBaseID, name: variantBaseName },
            { value: variantFastID, name: variantFastName },
          ]
          : [
            { value: "opencode/synthetic-large", name: "Synthetic Large" },
            { value: "opencode/synthetic-small", name: "Synthetic Small" },
          ];
  const modeValues = isCommandCode
    ? [
      { value: "plan", name: "Plan" },
      { value: "default", name: "Default" },
      { value: "auto-accept", name: "Auto accept" },
      { value: "bypass", name: "Bypass" },
    ]
    : [
      { value: "plan", name: "Plan" },
      { value: "build", name: "Build" },
    ];
  return [
    {
      id: "model",
      category: "model",
      type: "select",
      currentValue: model,
      options: modelOptions,
    },
    {
      id: "mode",
      category: "mode",
      type: "select",
      currentValue: mode,
      options: isKimi
        ? [
          { value: "plan", name: "Plan" },
          { value: "build", name: "Build" },
          { value: "default", name: "Default" },
          { value: "auto", name: "Auto" },
          { value: "yolo", name: "Yolo" },
        ]
        : modeValues,
    },
    ...(isMiniMax ? [{
      id: "permissionMode",
      category: "_permission",
      type: "select",
      currentValue: permission,
      _meta: { "minimax-code/scope": "process" },
      options: [
        { value: "default", name: "Default" },
        { value: "auto", name: "Auto" },
        { value: "bypassPermissions", name: "Bypass permissions" },
      ],
    }] : []),
    {
      id: isMiniMax ? "reasoning_effort" : "thought_level",
      category: isMiniMax ? "reasoning_effort" : "thought_level",
      type: "select",
      currentValue: effort,
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        ...(speedVariants ? [{ value: "xhigh", name: "Extra High" }] : []),
      ],
    },
  ];
}
function sessionState(sessionId) {
  return {
    sessionId,
    modes: {
      currentModeId: mode,
      availableModes: isCommandCode ? [
        { id: "plan", name: "Plan" },
        { id: "default", name: "Default" },
        { id: "auto-accept", name: "Auto accept" },
        { id: "bypass", name: "Bypass" },
      ] : [
        { id: "plan", name: "Plan" },
        { id: "build", name: "Build" },
        { id: "default", name: "Default" },
        { id: "auto", name: "Auto" },
        { id: "yolo", name: "Yolo" },
      ],
    },
    models: {
      currentModelId: model,
      availableModels: noSessionModels ? [] : speedVariants ? [
        {
          modelId: variantBaseID,
          name: variantBaseName,
          description: "Offline speed-variant fake model",
          _meta: {
            reasoningEfforts: [
              { value: "low" },
              { value: "medium", default: true },
              { value: "high" },
              { value: "xhigh" },
            ],
          },
        },
        {
          modelId: variantFastID,
          name: variantFastName,
          description: "Offline fast fake model",
          _meta: {
            reasoningEfforts: [
              { value: "low" },
              { value: "medium", default: true },
              { value: "high" },
              { value: "xhigh" },
            ],
          },
        },
      ] : [
        {
          modelId: "opencode/synthetic-large",
          name: "Synthetic Large",
          description: "Offline large fake model",
          _meta: {
            reasoningEfforts: [
              { value: "low" },
              { value: "medium", default: true },
              { value: "high" },
            ],
          },
        },
        {
          modelId: "opencode/synthetic-small",
          name: "Synthetic Small",
          description: "Offline small fake model",
          _meta: { reasoningEfforts: [{ value: "low" }, { value: "medium" }] },
        },
      ],
    },
    configOptions: configOptions(),
  };
}
function promptText(params) {
  return (params.prompt ?? [])
    .filter((block) => block?.type === "text")
    .map((block) => block.text ?? "")
    .join("\n");
}
function finishPrompt(id, _sessionId, stopReason = "end_turn") {
  respond(id, {
    stopReason,
    usage: isCommandCode
      ? { inputTokens: 11, outputTokens: 7, cachedReadTokens: 3, cachedWriteTokens: 2 }
      : { inputTokens: 11, outputTokens: 7, totalTokens: 18 },
  });
}
function emitBasicTurn(id, sessionId, text) {
  notify(sessionId, {
    sessionUpdate: "agent_thought_chunk",
    content: { type: "text", text: "synthetic thinking" },
  });
  notify(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: "Hello" },
  });
  notify(sessionId, {
    sessionUpdate: "tool_call",
    toolCallId: "tool-command-1",
    title: "Run command",
    kind: "execute",
    status: "in_progress",
    rawInput: { command: "echo synthetic" },
  });
  notify(sessionId, {
    sessionUpdate: "tool_call_update",
    toolCallId: "tool-command-1",
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: "synthetic command output" } }],
    rawOutput: { exitCode: 0 },
  });
  notify(sessionId, {
    sessionUpdate: "tool_call",
    toolCallId: "tool-todo-1",
    title: "todowrite",
    rawInput: {
      todos: [
        { content: "Inspect the fake session", status: "completed" },
        { content: "Stream a fake reply", status: "in_progress" },
      ],
    },
  });
  notify(sessionId, {
    sessionUpdate: "plan",
    entries: [
      { content: "Inspect the fake session", status: "completed" },
      { content: "Stream a fake reply", status: "in_progress" },
    ],
  });
  notify(sessionId, {
    sessionUpdate: "available_commands_update",
    availableCommands: [{ name: "synthetic", description: "Synthetic slash command" }],
  });
  notify(sessionId, { sessionUpdate: "usage_update", used: 1234, size: 8192 });
  if (text.includes("edit")) {
    const file = path.join(process.cwd(), "src", "example.txt");
    notify(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "tool-edit-1",
      title: "Edit file",
      kind: "edit",
      status: "completed",
      locations: [{ path: file }],
      content: [{ type: "diff", path: file, oldText: "before", newText: "after" }],
    });
  }
  notify(sessionId, {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text: " world" },
  });
  finishPrompt(id, sessionId);
}
function startApproval(id, sessionId, command = "echo approval") {
  notify(sessionId, {
    sessionUpdate: "tool_call",
    toolCallId: "tool-needs-approval",
    title: "Run command",
    kind: "execute",
    status: "in_progress",
    rawInput: { command },
  });
  serverRequest("perm-1", "session/request_permission", {
    sessionId,
    toolCall: {
      toolCallId: "tool-needs-approval",
      title: "Run command",
      kind: "execute",
      rawInput: { command },
    },
    options: [
      { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
      { optionId: "allow-always", name: "Always allow", kind: "allow_always" },
      { optionId: "reject-once", name: "Reject", kind: "reject_once" },
    ],
  });
  serverRequests.get("perm-1").promptRequest = id;
  serverRequests.get("perm-1").sessionId = sessionId;
}
function kimiWireAppend(sessionId, rows) {
  const home = process.env.KIMI_CODE_HOME;
  if (!home) return;
  const dir = path.join(home, "sessions", sessionId, "agents", "main");
  mkdirSync(dir, { recursive: true });
  appendFileSync(path.join(dir, "wire.jsonl"), rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
}
function startKimiPermissionQuestion(id, sessionId) {
  serverRequest("kimi-perm-1", "session/request_permission", {
    sessionId,
    toolCall: {
      toolCallId: "kimi-question-tool",
      title: "AskUserQuestion",
      kind: "other",
      content: [{ type: "content", content: { type: "text", text: "Choose the synthetic answer." } }],
    },
    options: [
      { optionId: "q0_yes", name: "Yes", kind: "allow_once" },
      { optionId: "q0_no", name: "No", kind: "allow_once" },
      { optionId: "reject", name: "Reject", kind: "reject_once" },
    ],
  });
  serverRequests.get("kimi-perm-1").promptRequest = id;
  serverRequests.get("kimi-perm-1").sessionId = sessionId;
}
function startKimiPlan(id, sessionId) {
  serverRequest("kimi-plan-1", "session/request_permission", {
    sessionId,
    toolCall: { toolCallId: "kimi-plan-tool", title: "Synthetic plan", kind: "other" },
    options: [
      { optionId: "plan_accept", name: "Accept plan", kind: "allow_once" },
      { optionId: "plan_reject", name: "Reject plan", kind: "reject_once" },
    ],
  });
  serverRequests.get("kimi-plan-1").promptRequest = id;
  serverRequests.get("kimi-plan-1").sessionId = sessionId;
}
function startQuestion(id, sessionId) {
  serverRequest("question-1", "elicitation/create", {
    sessionId,
    mode: "form",
    message: "The agent has 2 questions.",
    requestedSchema: {
      type: "object",
      required: ["token"],
      properties: {
        region: {
          type: "string",
          title: "Region",
          description: "Choose the synthetic region.",
          oneOf: [
            { const: "us", title: "US" },
            { const: "eu", title: "EU" },
          ],
        },
        region_other: { type: "string", title: "Other region" },
        token: { type: "string", format: "password", title: "Synthetic token" },
      },
    },
  });
  serverRequests.get("question-1").promptRequest = id;
  serverRequests.get("question-1").sessionId = sessionId;
}
function handlePrompt(message) {
  const id = message.id;
  const params = message.params ?? {};
  const sessionId = params.sessionId;
  const text = promptText(params);
  log({
    type: "prompt",
    sessionId,
    text,
    images: (params.prompt ?? []).filter((block) => block?.type === "image").map((image) => ({
      mimeType: image.mimeType,
      bytes: String(image.data ?? "").length,
    })),
  });
  if (!sessionId || sessionId !== activeSession) {
    respondError(id, -32000, "unknown session");
    return;
  }
  if (text.includes("exit-after-turn")) {
    emitBasicTurn(id, sessionId, text);
    setTimeout(() => {
      if (isMiniMax) process.stderr.write("synthetic provider stderr detail\n");
      process.exit(0);
    }, 75);
    return;
  }
  if (text.includes("cancel-me")) {
    notify(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "waiting for cancellation" },
    });
    promptAwaitingCancel = { id, sessionId };
    return;
  }
  if (text.includes("ask-readonly-approval")) {
    startApproval(id, sessionId, "git status");
    return;
  }
  if (text.includes("ask-approval")) {
    startApproval(id, sessionId);
    return;
  }
  if (text.includes("usage-limit")) {
    respondError(id, -32000, "Internal error", {
      kind: "usage_limit",
      message: "Synthetic Command Code usage window is exhausted.",
      resetsAt: "2027-01-02T03:04:05.000Z",
    });
    return;
  }
  if (text.includes("minimax-raw")) {
    notify(sessionId, {
      sessionUpdate: "tool_call",
      toolCallId: "tool-minimax-raw",
      title: "MiniMax raw tool",
      kind: "other",
      status: "in_progress",
    });
    notify(sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "tool-minimax-raw",
      status: "completed",
      rawOutput: "synthetic raw minimax output",
    });
    finishPrompt(id, sessionId);
    return;
  }
  if (text.includes("ask-question")) {
    startQuestion(id, sessionId);
    return;
  }
  if (text.includes("ask-kimi-permission")) {
    startKimiPermissionQuestion(id, sessionId);
    return;
  }
  if (text.includes("ask-kimi-plan")) {
    startKimiPlan(id, sessionId);
    return;
  }
  if (text.includes("kimi-empty")) {
    finishPrompt(id, sessionId);
    return;
  }
  if (text.includes("kimi-idle-continuation")) {
    notify(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "initial reply" },
    });
    kimiWireAppend(sessionId, [
      { type: "task.started", info: { taskId: "task-1", description: "synthetic background command" } },
      { type: "turn.prompt", turnId: 1, trigger: "normal" },
      { type: "turn.ended", turnId: 1, reason: "completed", stopReason: "end_turn" },
    ]);
    setTimeout(() => {
      kimiWireAppend(sessionId, [
        { type: "task.terminated", info: { taskId: "task-1" } },
        { type: "turn.prompt", turnId: 2, trigger: "notify" },
        { type: "context.append_loop_event", event: { type: "content.part", turnId: 2, part: { type: "think", think: "idle detached thinking" } } },
        { type: "context.append_loop_event", event: { type: "content.part", turnId: 2, part: { type: "text", text: "idle detached reply" } } },
        { type: "context.append_loop_event", event: { type: "tool.call", turnId: 2, toolCallId: "raw-tool", name: "Read", description: "Read synthetic file", args: { file_path: path.join(process.cwd(), "src", "example.txt") } } },
      ]);
      setTimeout(() => {
        kimiWireAppend(sessionId, [
          { type: "context.append_loop_event", event: { type: "tool.result", toolCallId: "raw-tool", result: { isError: false, output: "synthetic read output" } } },
          { type: "turn.ended", turnId: 2, reason: "completed", stopReason: "end_turn" },
        ]);
      }, 180);
    }, 120);
    finishPrompt(id, sessionId);
    return;
  }
  if (text.includes("kimi-idle-cancel")) {
    notify(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "initial reply" },
    });
    kimiWireAppend(sessionId, [
      { type: "task.started", info: { taskId: "task-1", description: "synthetic background command" } },
      { type: "turn.prompt", turnId: 1, trigger: "normal" },
      { type: "turn.ended", turnId: 1, reason: "completed", stopReason: "end_turn" },
    ]);
    setTimeout(() => {
      kimiWireAppend(sessionId, [
        { type: "task.terminated", info: { taskId: "task-1" } },
        { type: "turn.prompt", turnId: 2, trigger: "notify" },
        { type: "task.started", info: { taskId: "task-2", description: "detached background command" } },
        { type: "context.append_loop_event", event: { type: "content.part", turnId: 2, part: { type: "text", text: "cancel detached reply" } } },
      ]);
    }, 120);
    finishPrompt(id, sessionId);
    return;
  }
  if (text.includes("kimi-idle-exit")) {
    notify(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "initial reply" },
    });
    kimiWireAppend(sessionId, [
      { type: "task.started", info: { taskId: "task-1", description: "synthetic background command" } },
      { type: "turn.prompt", turnId: 1, trigger: "normal" },
      { type: "turn.ended", turnId: 1, reason: "completed", stopReason: "end_turn" },
    ]);
    setTimeout(() => {
      kimiWireAppend(sessionId, [
        { type: "task.terminated", info: { taskId: "task-1" } },
        { type: "turn.prompt", turnId: 2, trigger: "notify" },
        { type: "task.started", info: { taskId: "task-2", description: "detached background command" } },
        { type: "context.append_loop_event", event: { type: "content.part", turnId: 2, part: { type: "text", text: "exit detached reply" } } },
      ]);
      setTimeout(() => process.exit(0), 240);
    }, 120);
    finishPrompt(id, sessionId);
    return;
  }
  if (text.includes("kimi-detached")) {
    kimiWireAppend(sessionId, [
      { type: "task.started", info: { taskId: "task-1", description: "synthetic background command" } },
      { type: "turn.prompt", turnId: 1, trigger: "normal" },
      { type: "turn.ended", turnId: 1, reason: "completed", continuation: "turn", stopReason: "prompt_only" },
    ]);
    setTimeout(() => {
      kimiWireAppend(sessionId, [
        { type: "turn.prompt", turnId: 2, trigger: "notify" },
        { type: "context.append_loop_event", event: { type: "content.part", turnId: 2, part: { type: "think", think: "detached thinking" } } },
        { type: "context.append_loop_event", event: { type: "content.part", turnId: 2, part: { type: "text", text: "detached reply" } } },
        { type: "context.append_loop_event", event: { type: "tool.call", turnId: 2, toolCallId: "raw-tool", name: "Read", description: "Read synthetic file", args: { file_path: path.join(process.cwd(), "src", "example.txt") } } },
        { type: "context.append_loop_event", event: { type: "tool.result", toolCallId: "raw-tool", result: { isError: false, output: "synthetic read output" } } },
        { type: "task.terminated", info: { taskId: "task-1" } },
        { type: "turn.ended", turnId: 2, reason: "completed", stopReason: "end_turn" },
      ]);
    }, 120);
    finishPrompt(id, sessionId, "prompt_only");
    return;
  }
  emitBasicTurn(id, sessionId, text);
}
function handleClientResponse(message) {
  const key = String(message.id);
  const pending = serverRequests.get(key);
  if (!pending) return;
  serverRequests.delete(key);
  log({ type: "client-response", request: key, result: message.result, error: message.error });
  const outcome = message.result?.outcome;
  if (key === "perm-1") {
    const selected = outcome?.outcome === "selected" ? outcome.optionId : "cancelled";
    notify(pending.sessionId, {
      sessionUpdate: "tool_call_update",
      toolCallId: "tool-needs-approval",
      status: selected === "reject-once" ? "failed" : "completed",
    });
    notify(pending.sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `permission:${selected}` },
    });
    finishPrompt(pending.promptRequest, pending.sessionId);
    return;
  }
  if (key === "kimi-perm-1" || key === "kimi-plan-1") {
    const selected = outcome?.outcome === "selected" ? outcome.optionId : "cancelled";
    notify(pending.sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `kimi-request:${selected}` },
    });
    finishPrompt(pending.promptRequest, pending.sessionId);
    return;
  }
  if (key === "question-1") {
    const accepted = message.result?.action === "accept" ? "accepted" : "cancelled";
    notify(pending.sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: `question:${accepted}` },
    });
    finishPrompt(pending.promptRequest, pending.sessionId);
  }
}
function handleRequest(message) {
  const { id, method, params = {} } = message;
  log({ type: "request", id, method, params });
  if (method === "initialize") {
    respond(id, {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: true },
        promptCapabilities: { image: !noImage },
        mcpCapabilities: { http: false },
      },
      authMethods: [{ id: "synthetic-auth", name: "Synthetic sign-in" }],
      agentInfo: isMiniMax
        ? { name: "minimax-code", title: "MiniMax fake", version: "0.7.7" }
        : isCommandCode
          ? { name: "command-code", title: "Command Code fake", version: "1.74.0" }
          : { name: "opencode-fake", title: "OpenCode fake", version: "9.9.9" },
    });
    return;
  }
  if (method === "authenticate") {
    authenticated = true;
    respond(id, {});
    return;
  }
  if (method === "session/new") {
    if (!authenticated) {
      respondError(id, -32000, "authentication required");
      return;
    }
    sessionCounter += 1;
    activeSession = `opencode-fake-session-${sessionCounter}`;
    respond(id, sessionState(activeSession));
    return;
  }
  if (method === "session/load" || method === "session/resume") {
    if (!authenticated) {
      respondError(id, -32000, "authentication required");
      return;
    }
    if (method === "session/load" && lostSession) {
      respondError(id, -32000, "session not found", { code: "FS_NOT_FOUND" });
      return;
    }
    activeSession = String(params.sessionId ?? "");
    if (!activeSession) {
      respondError(id, -32000, "unknown session");
      return;
    }
    respond(id, sessionState(activeSession));
    return;
  }
  if (method === "session/set_config_option") {
    if (params.configId === "model") model = String(params.value ?? model);
    if (params.configId === "mode") mode = String(params.value ?? mode);
    if (params.configId === "thought_level" || params.configId === "reasoning_effort") effort = String(params.value ?? effort);
    if (params.configId === "permissionMode") permission = String(params.value ?? permission);
    log({ type: "config", configId: params.configId, value: params.value });
    respond(id, { configOptions: configOptions() });
    return;
  }
  if (method === "session/set_model" || method === "session/set_mode") {
    respond(id, {});
    return;
  }
  if (method === "session/prompt") {
    handlePrompt(message);
    return;
  }
  respondError(id, -32601, "Method not found");
}
function handleNotification(message) {
  log({ type: "notification", method: message.method, params: message.params });
  if (message.method === "session/cancel" && promptAwaitingCancel) {
    const pending = promptAwaitingCancel;
    promptAwaitingCancel = null;
    notify(pending.sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: " cancelled" },
    });
    respond(pending.id, { stopReason: "cancelled" });
  }
}

log({ type: "fixture-started", argv: process.argv.slice(2), cwd: process.cwd(), permissionMode: process.env.DSH_PERMISSION_MODE });
if (reportGuard) send({ [JSONRPC]: "2.0", method: "tivano/report_guard_ready", params: { version: 1 } });
process.on("exit", (code) => log({ type: "fixture-exit", code }));
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    send({ [JSONRPC]: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  if (typeof message.method === "string") {
    if (message.id === undefined || message.id === null) handleNotification(message);
    else handleRequest(message);
  } else {
    handleClientResponse(message);
  }
});
