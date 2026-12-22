#!/usr/bin/env node
// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Offline Codex plan-limit app-server fixture. It speaks newline-delimited
// JSON-RPC-shaped frames, uses only synthetic environment-driven responses,
// spawns nothing, and touches no network or real credential.

import { createInterface } from "node:readline";
import { appendFileSync, readFileSync } from "node:fs";

let reads = 0;
function control() {
  try {
    return JSON.parse(readFileSync(`${process.env.CODEX_HOME}/fixture-control.json`, "utf8"));
  } catch {
    return {};
  }
}
function mode() {
  return control().mode ?? "partial";
}
function logPath() {
  return control().log;
}

function send(value) {
  process.stdout.write(JSON.stringify(value) + "\n");
}
function respond(id, result) {
  send({ id, result });
}
function respondError(id, code, message) {
  send({ id, error: { code, message } });
}
function record(frame) {
  const target = logPath();
  if (!target) return;
  try { appendFileSync(target, JSON.stringify(frame) + "\n", "utf8"); } catch { /* test fixture best effort */ }
}

function rateLimitResult() {
  reads += 1;
  if (mode() === "partial" && reads === 1) {
    return {
      rateLimitResetCredits: { availableCount: 2, credits: [] },
      rateLimits: {
        limitId: "codex",
        planType: "pro",
        primary: { usedPercent: 35, windowDurationMins: 300, resetsAt: 1800000000 },
      },
    };
  }
  return {
    rateLimitResetCredits: {
      availableCount: 2,
      credits: [
        { id: "credit-a", title: "Reset 1", description: "synthetic", expiresAt: 1800000000, status: "available" },
        { id: "credit-b", title: "Reset 2", description: "synthetic", expiresAt: 1800000100, status: "unknown" },
        { id: "credit-spent", status: "redeemed" },
      ],
    },
    rateLimits: {
      limitId: "codex",
      planType: "pro",
      primary: { usedPercent: 35, windowDurationMins: 300, resetsAt: 1800000000 },
      secondary: { usedPercent: 65, windowDurationMins: 10080, resetsAt: 1800001000 },
    },
  };
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  let frame;
  try { frame = JSON.parse(line); } catch { return; }
  const { id, method, params } = frame;
  if (method) record({ method, params, codexHome: process.env.CODEX_HOME ?? "" });
  switch (method) {
    case "initialize":
      respond(id, {
        userAgent: "codex-plan-fixture/0",
        codexHome: process.env.CODEX_HOME ?? "",
        platformFamily: process.platform === "win32" ? "windows" : "unix",
        platformOs: process.platform,
        launchArgs: process.argv.slice(2),
      });
      break;
    case "initialized":
      break;
    case "account/rateLimits/read":
      if (mode() === "auth") respondError(id, -32000, "401 token_expired: synthetic expired login");
      else respond(id, rateLimitResult());
      break;
    case "model/list":
      respond(id, {
        data: [{
          id: "synthetic-model",
          displayName: "Synthetic Model",
          supportedReasoningEfforts: [{ reasoningEffort: "low" }],
          defaultReasoningEffort: "low",
          isDefault: true,
        }],
        nextCursor: null,
      });
      break;
    case "account/rateLimitResetCredit/consume":
      respond(id, { outcome: control().outcome ?? "reset" });
      break;
    default:
      if (id !== undefined) respondError(id, -32601, `unknown method: ${method}`);
  }
});
rl.on("close", () => process.exit(0));
setTimeout(() => process.exit(0), 30000).unref?.();
