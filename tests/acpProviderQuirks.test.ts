// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Offline P2-92 provider-quirk tests. All inputs are synthetic in-memory JSON
// or strings; no CLI, credential, network, or provider-owned file is touched.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  commandCodeUsageLimitFailure,
  isCommandCodeUnauthenticated,
  isUnsupportedCommandCodeAcpSubcommand,
  lastTextLines,
  parseCommandCodeAgentVersion,
} from "../src/main/acpCommandCode";
import {
  DSH_API_KEY_REQUIRED,
  dshBashExitCode,
  dshDisplayModelName,
  dshFailure,
  dshModelsFromConfig,
  dshPermissionMode,
  flattenDshModelRows,
  isDshBridgeDisposed,
  resolveDshModelID,
} from "../src/main/acpDeepSeek";
import {
  MINIMAX_AUTHENTICATION_REQUIRED,
  MINIMAX_EMPTY_VARIANT_REJECTION,
  MiniMaxPermissionGuard,
  makeMiniMaxAcpState,
  miniMaxFailure,
  miniMaxPermissionMode,
  miniMaxRawToolOutput,
  miniMaxTokenPlanSnapshot,
  miniMaxTokenSpend,
  miniMaxVersionAtLeast,
  shouldSkipMiniMaxModelOption,
  validateMiniMaxHandshake,
  validateMiniMaxModelSelection,
} from "../src/main/acpMiniMax";
import type { CodexModelOption } from "../src/shared/types";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function model(id: string, isDefault = false): CodexModelOption {
  return { id, name: id, efforts: [], isDefault };
}

describe("Command Code ACP helpers", () => {
  it("parses frozen agent version forms and rejects non-versions", () => {
    expect(parseCommandCodeAgentVersion("1.74.0")).toEqual([1, 74, 0]);
    expect(parseCommandCodeAgentVersion("v1.74.1-pre.2")).toEqual([1, 74, 1]);
    expect(parseCommandCodeAgentVersion("1.74.2+build")).toEqual([1, 74, 2]);
    expect(parseCommandCodeAgentVersion("cmd 1.74.0")).toBeUndefined();
    expect(parseCommandCodeAgentVersion("1.74")).toBeUndefined();
  });

  it("recognizes unsupported ACP subcommand output without trusting arbitrary stderr", () => {
    expect(isUnsupportedCommandCodeAcpSubcommand("unknown command: acp")).toBe(true);
    expect(isUnsupportedCommandCodeAcpSubcommand("Usage: cmd [options]")).toBe(true);
    expect(isUnsupportedCommandCodeAcpSubcommand("run 'cmd --help'")).toBe(true);
    expect(isUnsupportedCommandCodeAcpSubcommand("provider exploded")).toBe(false);
    expect(lastTextLines("one\n\n two \nthree", 2)).toBe("two\nthree");
  });

  it("classifies authentication and structured usage-limit failures", () => {
    expect(isCommandCodeUnauthenticated({ message: "not authenticated" })).toBe(true);
    expect(isCommandCodeUnauthenticated({ message: "Internal error", data: { code: "AUTH_REQUIRED" } })).toBe(true);
    const reset = Date.parse("2027-01-02T03:04:05.000Z");
    expect(commandCodeUsageLimitFailure({
      message: "Internal error",
      data: { kind: "usage_limit", message: "Synthetic window exhausted", resetsAt: "2027-01-02T03:04:05.000Z" },
    })).toEqual({ resetsAt: reset, message: "Synthetic window exhausted" });
    expect(commandCodeUsageLimitFailure({ message: "ordinary failure" })).toBeUndefined();
  });
});

describe("DeepSeek Harness ACP helpers", () => {
  const rows = flattenDshModelRows([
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
  ]);

  it("filters official routes without a key, keeps account order and known names", () => {
    const result = dshModelsFromConfig(rows, rows[0]!.value, {}, new Map(), undefined);
    expect(result.models.map((row) => row.id)).toEqual([
      '["deepseek-account","deepseek-flash"]',
      '["deepseek-account","deepseek-v4-pro"]',
    ]);
    expect(result.models.map((row) => row.name)).toEqual(["V4.1 Flash", "V4 Pro"]);
    expect(result.models[0]?.isDefault).toBe(true);
    expect(result.initialDshModel).toBe(rows[0]!.value);
  });

  it("keeps the official route when a synthetic key exists and resolves retired flash aliases", () => {
    const result = dshModelsFromConfig(rows, rows[2]!.value, { DEEPSEEK_API_KEY: "synthetic" }, new Map(), undefined);
    expect(result.models.map((row) => row.id)).toEqual(rows.map((row) => row.value));
    expect(resolveDshModelID('["deepseek-account","deepseek-v4-flash"]', result.models)).toBe('["deepseek-account","deepseek-flash"]');
    expect(resolveDshModelID('["deepseek-official","deepseek-v4-flash"]', [model('["deepseek-official","deepseek-flash"]')])).toBe('["deepseek-official","deepseek-flash"]');
    expect(dshDisplayModelName('["deepseek-official","deepseek-v4-pro"]')).toBe("V4 Pro");
  });

  it("maps route-key and bridge failures and reads only completed bash exit lines", () => {
    expect(dshFailure({ message: "no API key for provider route deepseek-official" })).toBe(DSH_API_KEY_REQUIRED);
    expect(dshFailure({ message: "Internal error", data: { details: "synthetic detail" } })).toBe("Internal error: synthetic detail");
    expect(isDshBridgeDisposed({ message: "Internal error", data: { details: "ACP bridge has been disposed" } })).toBe(true);
    expect(dshBashExitCode("bash", "completed", "output\n[exit code: 3]")).toBe(3);
    expect(dshBashExitCode("bash", "in_progress", "[exit code: 3]")).toBeUndefined();
    expect(dshPermissionMode("fullAccess")).toBe("danger-full-access");
    expect(dshPermissionMode("supervised")).toBe("workspace-write");
  });
});

describe("MiniMax Code ACP helpers", () => {
  it("validates the exact handshake and semantic versions", () => {
    const state = makeMiniMaxAcpState();
    expect(() => validateMiniMaxHandshake({ protocolVersion: 1, agentInfo: { name: "minimax-code", version: "0.7.7" } }, state)).not.toThrow();
    expect(state.agentVersion).toBe("0.7.7");
    expect(() => validateMiniMaxHandshake({ protocolVersion: 1, agentInfo: { name: "other", version: "0.7.7" } }, state)).toThrow("unsupported ACP handshake");
    expect(miniMaxVersionAtLeast("0.7.7-beta", 0, 7, 7)).toBe(true);
    expect(miniMaxVersionAtLeast("0.7.6", 0, 7, 7)).toBe(false);
  });

  it("keeps exact fixed error mapping and never exposes arbitrary details", () => {
    expect(miniMaxFailure({ message: "authentication required", code: -32000 }, "session/prompt")).toContain(MINIMAX_AUTHENTICATION_REQUIRED);
    expect(miniMaxFailure({ message: "Internal error", code: -32603, data: { details: "Invalid model reasoning" } }, "session/prompt")).toContain(MINIMAX_EMPTY_VARIANT_REJECTION);
    expect(miniMaxFailure({ message: "secret provider detail", code: -32603, data: { details: "secret stderr" } }, "session/prompt")).not.toContain("secret stderr");
    expect(miniMaxRawToolOutput("raw synthetic")).toBe("raw synthetic");
    expect(miniMaxRawToolOutput({ output: "synthetic" })).toBe('{"output":"synthetic"}');
    expect(miniMaxPermissionMode("supervised")).toBe("default");
    expect(miniMaxPermissionMode("auto")).toBe("auto");
    expect(miniMaxPermissionMode("fullAccess")).toBe("bypassPermissions");
  });

  it("detects the 0.6.12 Token Plan snapshot and excludes only empty variants", () => {
    expect(miniMaxTokenPlanSnapshot(JSON.stringify({ minimaxModelSource: "token_plan" }))).toBe(true);
    expect(miniMaxTokenPlanSnapshot(JSON.stringify({ minimaxModelSource: "api_key" }))).toBe(false);
    expect(miniMaxTokenPlanSnapshot("not json")).toBe(false);
    const state = makeMiniMaxAcpState();
    state.hasEmptyVariantBug = true;
    expect(shouldSkipMiniMaxModelOption(state, "MiniMax-M2.5:v:", undefined)).toBe(true);
    expect(shouldSkipMiniMaxModelOption(state, "MiniMax-M2.5:v:", "MiniMax-M2.5:v:")).toBe(false);
    expect(shouldSkipMiniMaxModelOption(state, "MiniMax-M2.5:xhigh", undefined)).toBe(false);
    expect(() => validateMiniMaxModelSelection(state, "model", [{ id: "MiniMax-M2.5:v:" }], "MiniMax-M2.5:v:", undefined))
      .toThrow(MINIMAX_EMPTY_VARIANT_REJECTION);
  });

  it("counts MiniMax thought tokens but not cached reads in the fallback total", () => {
    expect(miniMaxTokenSpend({ inputTokens: 10, outputTokens: 5, thoughtTokens: 3, cachedReadTokens: 100 }))
      .toEqual({ totalTokens: 18, inputTokens: 10, outputTokens: 5, cachedInputTokens: 100 });
    expect(miniMaxTokenSpend({ totalTokens: 30, inputTokens: 10 })?.totalTokens).toBe(30);
    expect(miniMaxTokenSpend({ cachedReadTokens: 100 })).toBeUndefined();
  });

  it("stores only Tivano's original-mode guard record in its own state directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "tivano-minimax-guard-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const session = {};
    MiniMaxPermissionGuard.begin(session, "default", dir);
    expect(MiniMaxPermissionGuard.recordedOriginal(dir)).toBe("default");
    expect(MiniMaxPermissionGuard.end(session, dir)).toBe("default");
    MiniMaxPermissionGuard.clear(dir);
    expect(MiniMaxPermissionGuard.recordedOriginal(dir)).toBeUndefined();
  });
});
