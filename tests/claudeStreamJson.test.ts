// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Offline Claude stream-json helper coverage: permission modes, catalogs,
// vendor tool presentation, usage accounting, context occupancy and NDJSON.

import { describe, expect, it } from "vitest";
import {
  claudeCommandsInInitialize,
  claudeContextUsage,
  claudeDisallowedToolsArguments,
  claudeModelsInInitialize,
  claudePermissionMode,
  claudeSessionScopedPermission,
  claudeTodoSteps,
  claudeToolPresentation,
  claudeTurnSpend,
  claudeTurnSpendEvent,
  claudeWireCodec,
  CLAUDE_MODEL_SEED,
} from "../src/main/claudeStreamJson";

describe("claudePermissionMode", () => {
  it("translates the frozen runtime/interaction matrix", () => {
    expect(claudePermissionMode("supervised", "build")).toBe("default");
    expect(claudePermissionMode("auto", "build")).toBe("auto");
    expect(claudePermissionMode("autoAcceptEdits", "build")).toBe("acceptEdits");
    expect(claudePermissionMode("fullAccess", "build")).toBe("bypassPermissions");
    expect(claudePermissionMode("fullAccess", "plan")).toBe("plan");
  });
});

describe("Claude catalogs", () => {
  it("parses initialize models with effort and fast-mode flags", () => {
    const rows = claudeModelsInInitialize({
      models: [
        { value: "sonnet", displayName: "Sonnet", description: "Balanced", supportedEffortLevels: ["low", "high"], supportsFastMode: true },
        { value: "opus", displayName: "Opus" },
        { displayName: "missing-value" },
      ],
    });
    expect(rows).toEqual([
      { id: "sonnet", name: "Sonnet", detail: "Balanced", efforts: ["low", "high"], isDefault: false, fastTier: "fast" },
      { id: "opus", name: "Opus", efforts: [], isDefault: false },
    ]);
  });

  it("keeps a bounded provider-owned slash-command catalog", () => {
    const rows = claudeCommandsInInitialize({
      commands: [
        { name: "review", description: "Review changes" },
        { name: "repo-note", description: "Project note", path: "C:\\repo\\note.md" },
        { name: "review", description: "duplicate" },
        "plain",
      ],
    });
    expect(rows).toEqual([
      { name: "review", detail: "Review changes", isBuiltIn: true },
      { name: "repo-note", detail: "Project note", isBuiltIn: false, skillPath: "C:\\repo\\note.md" },
      { name: "plain", detail: "Claude Code command", isBuiltIn: true },
    ]);
    expect(CLAUDE_MODEL_SEED.find((m) => m.id === "default")?.isDefault).toBe(true);
  });
});

describe("claudeToolPresentation", () => {
  const cwd = process.platform === "win32" ? "C:\\repo\\app" : "/repo/app";
  const file = process.platform === "win32" ? "C:\\repo\\app\\src\\a.ts" : "/repo/app/src/a.ts";

  it("maps the frozen vendor tool vocabulary", () => {
    expect(claudeToolPresentation("Bash", { command: "npm test", description: "Run tests" }, cwd)).toEqual({
      kind: "command", title: "npm test", detail: "Run tests",
    });
    expect(claudeToolPresentation("Read", { file_path: file }, cwd)).toEqual({ kind: "read", title: "src/a.ts" });
    expect(claudeToolPresentation("Glob", { pattern: "**/*.ts", path: cwd }, cwd)).toEqual({ kind: "search", title: "**/*.ts", detail: "." });
    expect(claudeToolPresentation("WebSearch", { query: "Tivano" }, cwd)).toEqual({ kind: "web", title: "Tivano" });
    expect(claudeToolPresentation("Task", { description: "Explore", subagent_type: "research" }, cwd)).toEqual({ kind: "agent", title: "Explore", detail: "research" });
    expect(claudeToolPresentation("mcp__server__lookup", { q: "x" }, cwd)?.kind).toBe("mcp");
    expect(claudeToolPresentation("AskUserQuestion", {}, cwd)).toBeNull();
    expect(claudeToolPresentation("ExitPlanMode", {}, cwd)).toBeNull();
  });

  it("carries structured edit content only when requested", () => {
    const input = { file_path: file, old_string: "old", new_string: "new" };
    expect(claudeToolPresentation("Edit", input, cwd, false)?.edits).toBeUndefined();
    expect(claudeToolPresentation("Edit", input, cwd, true)?.edits).toEqual([
      { path: "src/a.ts", old: "old", new: "new" },
    ]);
    const write = claudeToolPresentation("Write", { file_path: file, content: "created" }, cwd, true);
    expect(write?.edits).toEqual([{ path: "src/a.ts", old: "", new: "created" }]);
  });
});

describe("usage and permission helpers", () => {
  it("sums iteration usage exactly like the frozen turnSpend", () => {
    expect(claudeTurnSpend({ usage: { input_tokens: 3, cache_read_input_tokens: 4, cache_creation_input_tokens: 5, output_tokens: 7 } })).toBe(19);
    expect(claudeTurnSpend({ usage: { iterations: [
      { input_tokens: 1, output_tokens: 2 },
      { cache_read_input_tokens: 4, output_tokens: 8 },
    ] } })).toBe(15);
  });

  it("reports detailed single-pass usage and total-only iteration usage", () => {
    expect(claudeTurnSpendEvent({ usage: { input_tokens: 3, cache_read_input_tokens: 4, cache_creation_input_tokens: 5, output_tokens: 7 } }, "sonnet")).toEqual({
      totalTokens: 19,
      inputTokens: 12,
      outputTokens: 7,
      cachedInputTokens: 4,
      model: "sonnet",
    });
    expect(claudeTurnSpendEvent({ usage: { iterations: [{ input_tokens: 1 }] } }, "sonnet")).toEqual({ totalTokens: 1, model: "sonnet" });
    expect(claudeTurnSpendEvent({ usage: {} })).toBeNull();
  });

  it("parses context usage and stamps session-scoped permissions", () => {
    expect(claudeContextUsage({ totalTokens: 100, maxTokens: 200 })).toEqual({ usedTokens: 100, windowTokens: 200 });
    expect(claudeContextUsage({ totalTokens: -1, maxTokens: 200 })).toBeNull();
    expect(claudeSessionScopedPermission({ behavior: "allow", destination: "project", rules: [] })).toEqual({ behavior: "allow", destination: "session", rules: [] });
  });

  it("parses TodoWrite steps into the shared bounded todo vocabulary", () => {
    expect(claudeTodoSteps({ todos: [
      { content: "done", status: "completed" },
      { content: "active", status: "in_progress" },
      { content: "later", status: "pending" },
    ] })).toEqual([
      { text: "done", status: "done" },
      { text: "active", status: "active" },
      { text: "later", status: "pending" },
    ]);
  });

  it("uses the frozen compact disallowedTools argv", () => {
    expect(claudeDisallowedToolsArguments([])).toEqual([]);
    expect(claudeDisallowedToolsArguments(["Agent", "Task"])).toEqual(["--disallowedTools", "Agent,Task"]);
  });
});

describe("ClaudeWireCodec", () => {
  it("decodes object NDJSON and rejects malformed input honestly", () => {
    const codec = claudeWireCodec({ maxFrameBytes: 1024 });
    expect(codec.feed(Buffer.from('{"type":"system"}\n{"type":"user"}\n'))).toEqual([{ type: "system" }, { type: "user" }]);
    const bad = claudeWireCodec({ maxFrameBytes: 1024 });
    const result = bad.feedResult!(Buffer.from("not-json\n"));
    expect(result.error?.message).toContain("not valid JSON");
    const array = claudeWireCodec({ maxFrameBytes: 1024 });
    expect(array.feedResult!(Buffer.from("[]\n")).error?.message).toContain("not an object");
  });

  it("bounds encoded frames", () => {
    const codec = claudeWireCodec({ maxFrameBytes: 16 });
    expect(() => codec.encode({ type: "x", long: "12345678901234567890" }, 16)).toThrow();
  });
});
