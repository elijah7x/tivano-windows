// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-89: Tivano Code workspace tools and approval mapping. Ported from
// Tivano for macOS v3.4.0 (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Services/Providers/TivanoCode/TivanoCodeTools.swift
//   Tivano/Services/Providers/TivanoCode/AgentLoop.swift
// The macOS zsh shell is the one deliberate platform substitution: commands
// execute through cmd.exe on Windows, still confined to authorized workspace
// directories and never exposing a raw renderer command channel.

import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { ToolActivity } from "./provider";

const execFileAsync = promisify(execFile);
const READ_LIMIT = 48_000;
const LIST_LIMIT = 2_000;
const SEARCH_RESULT_LIMIT = 200;
const SEARCH_OUTPUT_LIMIT = 24_000;
const SEARCH_OUTPUT_LINES = 500;
const COMMAND_OUTPUT_LIMIT = 24_000;
const COMMAND_OUTPUT_LINES = 500;

export interface TivanoCodeToolContext {
  workspaceDir: string;
  additionalDirectories?: readonly string[];
  deniesShell?: boolean;
  runtimeMode?: "supervised" | "autoAcceptEdits" | "auto" | "fullAccess";
  interactionMode?: "build" | "plan";
  approve(kind: "command" | "edit" | "read" | "search", title: string, detail?: string): Promise<boolean>;
  activity(activity: ToolActivity): void;
  fileChanges(paths: readonly string[]): void;
  isCancelled(): boolean;
  signal?: AbortSignal;
}

export interface TivanoCodeToolResult {
  output: string;
  isError?: boolean;
  changedFiles?: string[];
}

function utf8SliceHead(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const buf = Buffer.from(text, "utf8");
  const sliced = buf.subarray(0, maxBytes).toString("utf8").replace(/^[\uFFFD]+|[\uFFFD]+$/gu, "");
  const newline = sliced.lastIndexOf("\n");
  return newline >= 0 && sliced.length - newline < 200 ? sliced.slice(0, newline) : sliced;
}

function utf8SliceTail(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const buf = Buffer.from(text, "utf8");
  const sliced = buf.subarray(Math.max(0, buf.length - maxBytes)).toString("utf8").replace(/^[\uFFFD]+|[\uFFFD]+$/gu, "");
  const newline = sliced.indexOf("\n");
  return newline >= 0 && newline < 200 ? sliced.slice(newline + 1) : sliced;
}

/** Frozen TivanoCodeTools.truncateModelOutput: preserve both head and tail,
 *  with explicit line/byte counts and a recovery hint for the model. */
export function truncateTivanoToolOutput(text: string, maxBytes = COMMAND_OUTPUT_LIMIT, maxLines?: number, hint?: string): string {
  const originalBytes = Buffer.byteLength(text, "utf8");
  const hintSuffix = hint ? `; ${hint}` : "";
  let working = text;
  if (maxLines !== undefined && maxLines >= 2) {
    const lines = working.split("\n");
    if (lines.length > maxLines) {
      const headCount = Math.floor(maxLines / 2);
      const tailCount = maxLines - headCount;
      const omitted = lines.length - maxLines;
      working = `${lines.slice(0, headCount).join("\n")}\n... [truncated ${omitted} lines (${originalBytes} bytes total)${hintSuffix}] ...\n${lines.slice(-tailCount).join("\n")}`;
    }
  }
  if (Buffer.byteLength(working, "utf8") <= maxBytes || maxBytes <= 256) return working;
  const markerTemplate = `\n... [truncated ${Buffer.byteLength(working, "utf8") - maxBytes} bytes (${originalBytes} bytes total)${hintSuffix}] ...\n`;
  const budget = Math.max(64, maxBytes - Buffer.byteLength(markerTemplate, "utf8") - 32);
  const headBudget = Math.floor(budget / 2);
  const tailBudget = budget - headBudget;
  const head = utf8SliceHead(working, headBudget);
  const tail = utf8SliceTail(working, tailBudget);
  const omittedBytes = Math.max(0, originalBytes - Buffer.byteLength(head, "utf8") - Buffer.byteLength(tail, "utf8"));
  return `${head}\n... [truncated ${omittedBytes} bytes (${originalBytes} bytes total)${hintSuffix}] ...\n${tail}`;
}

function canonical(dir: string): string {
  try {
    return realpathSync.native(resolve(dir)).toLowerCase();
  } catch {
    try {
      return resolve(dir).toLowerCase();
    } catch {
      return normalize(dir).toLowerCase();
    }
  }
}

/** Physical path used for containment checks. Lexical `resolve` alone is not
 *  sufficient on Windows because a junction, symlink or dangling final link
 *  inside an authorized root can otherwise redirect file tools outside it. */
function physicalCanonical(path: string): string {
  const resolved = resolve(path);
  try {
    return realpathSync.native(resolved).toLowerCase();
  } catch {
    // A dangling final link still has an lstat entry. Do not treat it as a
    // harmless not-yet-created path: writing through it may materialize the
    // target outside the authorized root.
    try {
      lstatSync(resolved);
      throw new Error("Path is a dangling or unreadable link.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }
  }

  const missing: string[] = [];
  let existing = resolved;
  for (;;) {
    try {
      lstatSync(existing);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    }
    const parent = dirname(existing);
    if (parent === existing) break;
    missing.unshift(basename(existing));
    existing = parent;
  }
  const physicalBase = realpathSync.native(existing).toLowerCase();
  return resolve(physicalBase, ...missing).toLowerCase();
}

export class TivanoCodeTools {
  constructor(private readonly context: TivanoCodeToolContext) {}

  static definitions(): { name: string; description: string; inputSchema: Record<string, unknown> }[] {
    return [
      {
        name: "read_file",
        description: "Read a UTF-8 text file in the workspace, optionally a line range.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string", description: "Workspace-relative or authorized absolute path" },
            start_line: { type: "integer", minimum: 1 },
            line_count: { type: "integer", minimum: 1, maximum: 2000 },
          },
          required: ["path"],
        },
      },
      {
        name: "list_files",
        description: "List files in a workspace directory.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string" },
            recursive: { type: "boolean" },
          },
        },
      },
      {
        name: "search_text",
        description: "Search UTF-8 text files in the workspace for a literal string or regular expression.",
        inputSchema: {
          type: "object",
          properties: {
            pattern: { type: "string" },
            path: { type: "string" },
            regex: { type: "boolean" },
          },
          required: ["pattern"],
        },
      },
      {
        name: "write_file",
        description: "Write a UTF-8 text file in the workspace after the required approval.",
        inputSchema: {
          type: "object",
          properties: { path: { type: "string" }, content: { type: "string" } },
          required: ["path", "content"],
        },
      },
      {
        name: "edit_file",
        description: "Replace one exact string in a UTF-8 text file after the required approval.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string" },
            old_string: { type: "string" },
            new_string: { type: "string" },
          },
          required: ["path", "old_string", "new_string"],
        },
      },
      {
        name: "run_command",
        description: "Run a shell command in the workspace after the required approval.",
        inputSchema: {
          type: "object",
          properties: {
            command: { type: "string" },
            timeout_ms: { type: "integer", minimum: 1000, maximum: 120000 },
          },
          required: ["command"],
        },
      },
    ];
  }

  private roots(): string[] {
    return [this.context.workspaceDir, ...(this.context.additionalDirectories ?? [])]
      .filter((dir) => typeof dir === "string" && dir.trim())
      .map((dir) => physicalCanonical(dir));
  }

  resolvePath(rawPath: string): string {
    const input = rawPath.trim();
    if (!input || input.includes("\0")) throw new Error("Path is empty.");
    const base = isAbsolute(input) ? input : resolve(this.context.workspaceDir, input);
    const resolved = resolve(base);
    const probe = physicalCanonical(resolved);
    if (!this.roots().some((root) => probe === root || probe.startsWith(root + sep.toLowerCase()) || probe.startsWith(root + "/")))
      throw new Error("Path is outside the authorized workspace.");
    return resolved;
  }

  displayPath(path: string): string {
    const root = canonical(this.context.workspaceDir);
    const probe = canonical(path);
    if (probe === root) return ".";
    if (probe.startsWith(root + sep.toLowerCase()) || probe.startsWith(root + "/"))
      return path.slice(this.context.workspaceDir.length).replace(/^[/\\]+/u, "") || path;
    return path;
  }

  async execute(name: string, argumentsJSON: string, callId: string): Promise<TivanoCodeToolResult> {
    let args: Record<string, unknown>;
    try {
      const parsed = JSON.parse(argumentsJSON || "{}") as unknown;
      args = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    } catch {
      return { output: "Error: tool arguments are not valid JSON.", isError: true };
    }
    if (this.context.isCancelled()) return { output: "Error: cancelled.", isError: true };
    try {
      switch (name) {
        case "read_file": return await this.readFile(args, callId);
        case "list_files": return await this.listFiles(args, callId);
        case "search_text": return await this.searchText(args, callId);
        case "write_file": return await this.writeFile(args, callId);
        case "edit_file": return await this.editFile(args, callId);
        case "run_command": return await this.runCommand(args, callId);
        default: return { output: `Error: unknown tool ${name}.`, isError: true };
      }
    } catch (error) {
      return { output: `Error: ${(error as Error)?.message ?? String(error)}`, isError: true };
    }
  }

  private emit(callId: string, kind: ToolActivity["kind"], title: string, status: ToolActivity["status"], detail = "", paths?: string[]): void {
    this.context.activity({
      itemId: callId,
      kind,
      title,
      status,
      ...(detail ? { detail: truncateTivanoToolOutput(detail, 12_000) } : {}),
      ...(paths?.length ? { paths } : {}),
    });
  }

  private async readFile(args: Record<string, unknown>, callId: string): Promise<TivanoCodeToolResult> {
    const file = this.resolvePath(String(args.path ?? ""));
    const display = this.displayPath(file);
    this.emit(callId, "read", display, "started");
    if (this.requiresApproval("read")) {
      const approved = await this.context.approve("read", `Read ${display}`, String(args.path ?? ""));
      if (!approved) {
        this.emit(callId, "read", display, "declined");
        return { output: "The user declined this action. Ask how to proceed instead of retrying it.", isError: true };
      }
    }
    const text = readFileSync(file, "utf8");
    let body = text;
    if (args.start_line !== undefined || args.line_count !== undefined) {
      const lines = text.split(/\r?\n/u);
      const start = Math.max(1, Number(args.start_line ?? 1) || 1);
      if (start > lines.length) {
        body = `(the file has ${lines.length} lines; start_line ${start} is past the end)`;
      } else {
        const count = Math.max(1, Number(args.line_count ?? 200) || 200);
        const last = start - 1 + Math.min(count, lines.length - start + 1);
        body = `(lines ${start}-${last} of ${lines.length})\n${lines.slice(start - 1, last).join("\n")}`;
      }
    } else if (Array.from(text).length > 60_000) {
      body = `${Array.from(text).slice(0, 60_000).join("")}\n…(truncated, ${Array.from(text).length} chars total; read the rest with start_line and line_count)`;
    }
    const output = truncateTivanoToolOutput(body, READ_LIMIT, undefined, "use start_line and line_count to read a narrower range");
    this.emit(callId, "read", display, "completed", output);
    return { output: output || "(empty file)" };
  }

  private async listFiles(args: Record<string, unknown>, callId: string): Promise<TivanoCodeToolResult> {
    const dir = this.resolvePath(String(args.path ?? "."));
    const display = this.displayPath(dir);
    this.emit(callId, "search", display, "started");
    if (this.requiresApproval("search")) {
      const approved = await this.context.approve("search", display, String(args.path ?? ""));
      if (!approved) {
        this.emit(callId, "search", display, "declined");
        return { output: "The user declined this action. Ask how to proceed instead of retrying it.", isError: true };
      }
    }
    if (!statSync(dir).isDirectory()) throw new Error("Path is not a directory.");
    const recursive = args.recursive === true;
    const rows: string[] = [];
    const visit = (current: string, depth: number) => {
      if (rows.length >= LIST_LIMIT || depth > 8) return;
      for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (rows.length >= LIST_LIMIT) return;
        if (entry.name === ".git" || entry.name === "node_modules" || entry.name === ".svn") continue;
        const full = join(current, entry.name);
        rows.push(this.displayPath(full) + (entry.isDirectory() ? sep : ""));
        if (recursive && entry.isDirectory()) visit(full, depth + 1);
      }
    };
    visit(dir, 0);
    const output = truncateTivanoToolOutput(rows.join("\n") || "(empty directory)", SEARCH_OUTPUT_LIMIT, SEARCH_OUTPUT_LINES, "pass a subdirectory path");
    this.emit(callId, "search", display, "completed", output);
    return { output };
  }

  private async searchText(args: Record<string, unknown>, callId: string): Promise<TivanoCodeToolResult> {
    const pattern = String(args.pattern ?? "");
    if (!pattern) throw new Error("Search pattern is empty.");
    const root = this.resolvePath(String(args.path ?? "."));
    const display = this.displayPath(root);
    this.emit(callId, "search", `${pattern} in ${display}`, "started");
    if (this.requiresApproval("search")) {
      const approved = await this.context.approve("search", `Search for “${pattern}”`, String(args.path ?? ""));
      if (!approved) {
        this.emit(callId, "search", `${pattern} in ${display}`, "declined");
        return { output: "The user declined this action. Ask how to proceed instead of retrying it.", isError: true };
      }
    }
    const regex = args.regex === true ? new RegExp(pattern, "u") : null;
    const rows: string[] = [];
    const scanFile = (file: string) => {
      if (rows.length >= SEARCH_RESULT_LIMIT) return;
      let text = "";
      try {
        if (statSync(file).size > 1_000_000) return;
        text = readFileSync(file, "utf8");
      } catch { return; }
      const lines = text.split(/\r?\n/u);
      for (const [index, line] of lines.entries()) {
        if (rows.length >= SEARCH_RESULT_LIMIT) return;
        if (regex ? regex.test(line) : line.includes(pattern))
          rows.push(`${this.displayPath(file)}:${index + 1}: ${line.slice(0, 500)}`);
      }
    };
    const visit = (current: string, depth: number) => {
      if (rows.length >= SEARCH_RESULT_LIMIT || depth > 8) return;
      const st = statSync(current);
      if (st.isFile()) { scanFile(current); return; }
      if (!st.isDirectory()) return;
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        if (entry.name === ".git" || entry.name === "node_modules" || entry.name === ".svn") continue;
        visit(join(current, entry.name), depth + 1);
      }
    };
    visit(root, 0);
    const output = truncateTivanoToolOutput(rows.join("\n") || "No matches.", SEARCH_OUTPUT_LIMIT, SEARCH_OUTPUT_LINES, "narrow the search pattern or path");
    this.emit(callId, "search", `${pattern} in ${display}`, "completed", output);
    return { output };
  }

  private requiresApproval(kind: "command" | "edit" | "read" | "search"): boolean {
    if (this.context.interactionMode === "plan" && (kind === "command" || kind === "edit")) return true;
    if (this.context.runtimeMode === "supervised") return true;
    if (this.context.runtimeMode === "autoAcceptEdits" || this.context.runtimeMode === "auto") return kind === "command";
    return false;
  }

  approvalRequiredForTool(name: string): boolean {
    const kind = name === "read_file" ? "read" as const
      : name === "list_files" || name === "search_text" ? "search" as const
      : name === "write_file" || name === "edit_file" ? "edit" as const
      : name === "run_command" ? "command" as const
      : undefined;
    return kind === undefined || this.requiresApproval(kind);
  }

  private async writeFile(args: Record<string, unknown>, callId: string): Promise<TivanoCodeToolResult> {
    const file = this.resolvePath(String(args.path ?? ""));
    const content = String(args.content ?? "");
    const display = this.displayPath(file);
    this.emit(callId, "edit", display, "started");
    if (this.requiresApproval("edit")) {
      const approved = await this.context.approve("edit", display, `Write ${display} (${Buffer.byteLength(content, "utf8")} bytes).`);
      if (!approved) {
        this.emit(callId, "edit", display, "declined");
        return { output: "The user declined this action. Ask how to proceed instead of retrying it.", isError: true };
      }
    }
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, "utf8");
    const relative = this.displayPath(file);
    this.context.fileChanges([relative]);
    const output = `Wrote ${display} (${Buffer.byteLength(content, "utf8")} bytes).`;
    this.emit(callId, "edit", display, "completed", output, [relative]);
    return { output, changedFiles: [relative] };
  }

  private async editFile(args: Record<string, unknown>, callId: string): Promise<TivanoCodeToolResult> {
    const file = this.resolvePath(String(args.path ?? ""));
    const oldText = String(args.old_string ?? args.old_text ?? "");
    const newText = String(args.new_string ?? args.new_text ?? "");
    const display = this.displayPath(file);
    this.emit(callId, "edit", display, "started");
    if (!oldText) throw new Error("old_string is empty.");
    const before = readFileSync(file, "utf8");
    const first = before.indexOf(oldText);
    if (first < 0) throw new Error(`That exact text was not found in ${display}. Read the file and copy it exactly.`);
    const occurrences = before.split(oldText).length - 1;
    if (occurrences !== 1) throw new Error(`That text appears ${occurrences} times in ${display}. Include more context so it matches once.`);
    if (this.requiresApproval("edit")) {
      const approved = await this.context.approve("edit", display, `Edit ${display}.`);
      if (!approved) {
        this.emit(callId, "edit", display, "declined");
        return { output: "The user declined this action. Ask how to proceed instead of retrying it.", isError: true };
      }
    }
    writeFileSync(file, before.slice(0, first) + newText + before.slice(first + oldText.length), "utf8");
    const relative = this.displayPath(file);
    this.context.fileChanges([relative]);
    const output = `Edited ${display}.`;
    this.emit(callId, "edit", display, "completed", output, [relative]);
    return { output, changedFiles: [relative] };
  }

  private async runCommand(args: Record<string, unknown>, callId: string): Promise<TivanoCodeToolResult> {
    const command = String(args.command ?? "").trim();
    if (!command) throw new Error("Command is empty.");
    if (this.context.deniesShell) return { output: "Shell command execution is disabled in this session.", isError: true };
    this.emit(callId, "command", command, "started");
    if (this.requiresApproval("command")) {
      const approved = await this.context.approve("command", command, `Run in ${this.displayPath(this.context.workspaceDir)}.`);
      if (!approved) {
        this.emit(callId, "command", command, "declined");
        return { output: "The user declined this action. Ask how to proceed instead of retrying it.", isError: true };
      }
    }
    const timeout = Math.min(120_000, Math.max(1_000, Number(args.timeout_ms ?? 120_000) || 120_000));
    try {
      const result = await execFileAsync("cmd.exe", ["/d", "/s", "/c", command], {
        cwd: this.context.workspaceDir,
        timeout,
        windowsHide: true,
        maxBuffer: 2 * 1024 * 1024,
        env: { ...process.env, CI: process.env.CI ?? "1" },
        ...(this.context.signal ? { signal: this.context.signal } : {}),
      });
      const combined = `${result.stdout ?? ""}${result.stderr ? `\n${result.stderr}` : ""}`.trim();
      const timeline = truncateTivanoToolOutput(combined, 12_000);
      this.emit(callId, "command", command, "completed", timeline);
      return { output: combined ? `exit 0\n${truncateTivanoToolOutput(combined, COMMAND_OUTPUT_LIMIT, COMMAND_OUTPUT_LINES)}` : "(exit 0, no output)" };
    } catch (error) {
      const err = error as Error & { stdout?: string; stderr?: string; code?: number };
      const combined = `${err.stdout ?? ""}${err.stderr ? `\n${err.stderr}` : ""}`.trim();
      const exitCode = typeof err.code === "number" ? err.code : 1;
      const timeline = truncateTivanoToolOutput(combined || err.message, 12_000);
      this.emit(callId, "command", command, "failed", timeline);
      return { output: combined ? `exit ${exitCode}\n${truncateTivanoToolOutput(combined, COMMAND_OUTPUT_LIMIT, COMMAND_OUTPUT_LINES)}` : `(exit ${exitCode}, no output)`, isError: true };
    }
  }
}
