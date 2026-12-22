// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-11-28.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-45/P1-54 agent bridge — bounded port of the frozen EphemeralAgentRunner +
// the agentModels/agentRun control commands (macOS v3.4.0, EphemeralAgentRunner.swift) for reader apps:
//   - own endpoint (<dataRoot>/control/agent.sock or \\.\pipe\tivano-agent-
//     <hash>) that listens whenever the app runs, independent of the Local
//     control switch; it answers only agentModels and agentRun
//   - agentRun streams one turn as JSON-line events (session, text,
//     thinking, tool_start, tool_end, file, done | error); a client
//     disconnect cancels the turn
//   - turns go straight to the provider adapter: no ChatThread is created,
//     inserted or persisted, so nothing appears in the sidebar
//   - file edits are approved automatically; command, plan and permission
//     approvals are declined (Codex may still run commands inside its own
//     sandbox under autoAcceptEdits) and questions get empty answers
// Bounded honestly: only the app's bound provider is listed; an idle
// session's provider state is released after 30 minutes.

import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { join, posix, win32 } from "node:path";
import type { Engine } from "./engine";
import type { ProviderAdapter, ProviderTurnHandle, ToolActivity } from "./provider";
import type { ApprovalRequest, CodexModelOption } from "../shared/types";

export const AGENT_PROTOCOL_VERSION = 1;
export const MAX_AGENT_PROMPT = 900_000;
const MAX_FRAME = 1_048_576;
const MAX_CONNECTIONS = 8;
const MAX_DELTA = 16_384;
const MAX_ERROR = 300;
const MAX_FILES = 1_000;
const IDLE_TTL_MS = 30 * 60_000;
const MAX_IDLE_SESSIONS = 2;

export type AgentErrorCode =
  | "app_unavailable"
  | "model_unavailable"
  | "bad_request"
  | "internal"
  | "session_expired"
  | "policy_denied"
  | "interrupted";
export type AgentToolEndStatus = "completed" | "failed" | "declined";
export type AgentEvent =
  | { type: "session"; session: string; resumed: boolean }
  | { type: "text"; delta: string }
  | { type: "thinking"; delta: string }
  | { type: "tool_start"; id: string; name: string; input?: Record<string, unknown> }
  | { type: "tool_end"; id: string; ok: boolean; status: AgentToolEndStatus; summary?: string }
  | { type: "file"; path: string }
  | { type: "done"; stopReason?: string }
  | { type: "error"; code: AgentErrorCode; message: string };

export interface AgentModel {
  id: string;
  label: string;
  providerName: string;
  isDefault: boolean;
}
export interface AgentRunRequest {
  cwd: string;
  model?: string;
  session?: string;
  prompt: string;
  systemPrompt?: string;
  addDirs?: string[];
  allowShell?: boolean;
  strictSession?: boolean;
}
export interface AgentCapabilities {
  addDir: true;
  allowShell: true;
  strictSession: true;
  systemPrompt: true;
}
export const AGENT_CAPABILITIES: AgentCapabilities = {
  addDir: true,
  allowShell: true,
  strictSession: true,
  systemPrompt: true,
};

export function agentBridgeEndpoint(
  dataRoot: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    const normalized = win32.resolve(dataRoot).replace(/[\\/]+$/, "").toLowerCase();
    const digest = createHash("sha256").update(normalized).digest("hex").slice(0, 32);
    return `\\\\.\\pipe\\tivano-agent-${digest}`;
  }
  return platform === process.platform
    ? join(dataRoot, "control", "agent.sock")
    : posix.join(dataRoot, "control", "agent.sock");
}

export const encodeAgentModel = (provider: string, model?: string) =>
  model ? `${provider}/${model}` : provider;
export function decodeAgentModel(id: string): { provider: string; model?: string } {
  const slash = id.indexOf("/");
  if (slash < 0) return { provider: id };
  const model = id.slice(slash + 1);
  return model ? { provider: id.slice(0, slash), model } : { provider: id.slice(0, slash) };
}

function sanitizeAgentText(raw: string, maxLength: number, emptyFallback: string): string {
  let s = raw.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");
  for (const re of [
    /\bBearer\s+[A-Za-z0-9._\-+/=]{8,}/gi,
    /\b(api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|authorization)\s*[:=]\s*['"]?[^\s'",;}{]{6,}['"]?/gi,
    /\b(sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9]{10,}|gho_[A-Za-z0-9]{10,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16})\b/g,
  ])
    s = s.replace(re, "[redacted]");
  s = s.split(/\s+/).filter(Boolean).join(" ");
  if (!s) return emptyFallback;
  return s.length > maxLength ? s.slice(0, maxLength - 1) + "…" : s;
}
/** Frozen sanitizeError: no ANSI, no secrets, one line, ≤300 chars. */
export function sanitizeAgentError(raw: string): string {
  return sanitizeAgentText(raw, MAX_ERROR, "Provider error.");
}
/** Frozen ControlAgentEvent.maxToolSummaryLength (500). */
function sanitizeAgentToolSummary(raw: string): string {
  return sanitizeAgentText(raw, 500, "");
}

/** Frozen approvalOptionID: file changes are approved; shell commands are
 *  approved only by explicit --allow-shell. Plans and permission grants are
 *  always declined without interrupting the headless run. */
export function agentApprovalDecision(
  req: Pick<ApprovalRequest, "kind" | "headline" | "options">,
  allowShell = false,
): { approve: boolean; optionId: string } {
  const isFileChange = req.kind === "action" && !/permission/i.test(req.headline);
  if (isFileChange || (allowShell && req.kind === "command")) {
    const approveId =
      req.options.find((o) => o.role === "approve" && (o.scope === "once" || o.scope === "turn"))?.id ??
      req.options.find((o) => o.role === "approve")?.id ??
      "once";
    return { approve: true, optionId: approveId };
  }
  const denyId =
    req.options.find((o) => o.role === "deny" && o.id === "decline")?.id ??
    req.options.find((o) => o.role === "deny" && o.id !== "cancel")?.id ??
    req.options.find((o) => o.role === "deny")?.id ??
    "decline";
  return { approve: false, optionId: denyId };
}

function toolEventFields(a: ToolActivity): { name: string; input?: Record<string, unknown> } {
  const title = a.title?.trim();
  const name = a.kind === "mcp" || a.kind === "other" ? title || a.kind : a.kind;
  if (!title) return { name };
  const key = { read: "path", edit: "path", command: "command", search: "query", web: "target" }[
    a.kind as string
  ];
  return { name, input: { [key ?? "title"]: title } };
}

function isAbsoluteFor(p: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" ? win32.isAbsolute(p) && /^([a-z]:[\\/]|\\\\)/i.test(p) : posix.isAbsolute(p);
}

/** Resolve a provider-reported edit path against the run's cwd. */
export function resolveAgentFilePath(
  raw: string,
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const p = raw.trim();
  if (!p || p === "/dev/null" || p.toUpperCase() === "NUL") return null;
  const path = platform === "win32" ? win32 : posix;
  return path.normalize(isAbsoluteFor(p, platform) ? p : path.join(cwd, p));
}

export const HEADLESS_NO_SHELL_POLICY =
  "Shell command execution and interactive user prompts are disabled in this headless session. Use built-in file read, search, and edit tools within allowed directories.";
export const POLICY_DENIED_TOOL_SUMMARY =
  "Denied by headless session policy: shell commands and interactive approvals are disabled";

export function buildAgentSystemPrompt(deniesShell: boolean, requested?: string): string | undefined {
  const parts: string[] = [];
  if (deniesShell) parts.push(HEADLESS_NO_SHELL_POLICY);
  const extra = requested?.trim();
  if (extra) parts.push(extra);
  return parts.length ? parts.join("\n\n") : undefined;
}
export function hasNativeAppendSystemPrompt(provider: string): boolean {
  return provider === "codex";
}
export function initialAgentTurnPrompt(
  prompt: string,
  provider: string,
  effectiveSystemPrompt: string | undefined,
  resumed: boolean,
): string {
  const instructions = effectiveSystemPrompt?.trim();
  if (!instructions || resumed || hasNativeAppendSystemPrompt(provider)) return prompt;
  return "<system_instructions>\n" + instructions + "\n</system_instructions>\n\n" + prompt;
}
export function policyRecoveryPrompt(declinedTitles: readonly string[], allowShell = false): string {
  const denied = declinedTitles.map((t) => t.trim()).filter(Boolean).slice(0, 3).join(", ");
  const subject = denied ? `Your previous tool call (${denied})` : "Your previous tool call";
  const capability = allowShell
    ? "Interactive user prompts are disabled in this headless session."
    : "Shell commands and interactive user prompts are disabled in this headless session.";
  return `${subject} was denied by headless session policy. ${capability} Do not retry the denied action. Complete the request using only the allowed workspace file read, search, and edit tools, or explain clearly if the task cannot be completed without the denied capability.`;
}
export function policyDeniedErrorMessage(declinedTitles: readonly string[], detail?: string): string {
  const denied = declinedTitles.map((t) => t.trim()).filter(Boolean).slice(0, 3).join(", ");
  const base = denied
    ? `Action denied by headless session policy (${denied}): shell commands and interactive approvals are disabled.`
    : "Action denied by headless session policy: shell commands and interactive approvals are disabled.";
  return sanitizeAgentError(detail?.trim() ? base + " " + detail.trim() : base);
}

interface Entry {
  model: string;
  cwd: string;
  systemPrompt: string | undefined;
  addDirs: string[];
  allowShell: boolean;
  busy: boolean;
  lastUsed: number;
}

interface ToolRec {
  ended: boolean;
  detail?: string;
  declinedReason?: string;
}
interface TurnOutcome {
  terminal: AgentEvent | null;
  recovery: boolean;
  declinedTitles: string[];
  files: Set<string>;
}
const arraysEqual = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((v, i) => v === b[i]);

/** One-shot turns on behalf of external readers — never a ChatThread. */
export class EphemeralAgentRunner {
  private entries = new Map<string, Entry>();
  private closed = false;

  constructor(
    private readonly engine: Pick<Engine, "providerDescriptor" | "codexModels">,
    private readonly adapter: () => ProviderAdapter | null,
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly now: () => number = Date.now,
  ) {}

  private async codexCatalog(adapter: ProviderAdapter): Promise<readonly CodexModelOption[] | null> {
    const cat = await this.engine.codexModels();
    if (cat.state === "ready") return cat.models;
    if ((cat.state === "pending" || cat.state === "unavailable") && adapter.agentModelCatalog) {
      return await adapter.agentModelCatalog();
    }
    return null;
  }

  async models(): Promise<{ version: 1; capabilities: AgentCapabilities; models: AgentModel[] }> {
    const adapter = this.adapter();
    if (this.closed || !adapter || (adapter.isAvailable && !adapter.isAvailable())) {
      return { version: 1, capabilities: AGENT_CAPABILITIES, models: [] };
    }
    const d = this.engine.providerDescriptor;
    if (d.mode === "codex") {
      const rawModels = await this.codexCatalog(adapter);
      if (!rawModels || rawModels.length === 0) return { version: 1, capabilities: AGENT_CAPABILITIES, models: [] };
      let seenDefault = false;
      const models: AgentModel[] = rawModels.map((m) => {
        const isDefault = m.isDefault === true && !seenDefault;
        if (isDefault) seenDefault = true;
        return {
          id: encodeAgentModel(d.mode, m.id),
          label: m.name || m.id,
          providerName: d.label,
          isDefault,
        };
      });
      if (!seenDefault) models[0]!.isDefault = true;
      return { version: 1, capabilities: AGENT_CAPABILITIES, models };
    }
    return {
      version: 1,
      capabilities: AGENT_CAPABILITIES,
      models: [{ id: d.mode, label: d.label, providerName: d.label, isDefault: true }],
    };
  }

  /** Release idle sessions' provider state (frozen 30-minute idle TTL). */
  sweep(): void {
    for (const [id, e] of this.entries)
      if (!e.busy && this.now() - e.lastUsed >= IDLE_TTL_MS) {
        this.entries.delete(id);
        this.adapter()?.endSession?.(id);
      }
  }

  private evictIdleSessions(keepMax: number): void {
    const idle = [...this.entries.entries()]
      .filter(([, e]) => !e.busy)
      .sort((a, b) => a[1].lastUsed - b[1].lastUsed);
    while (idle.length > keepMax) {
      const [id] = idle.shift()!;
      this.entries.delete(id);
      this.adapter()?.endSession?.(id);
    }
  }

  shutdown(): void {
    this.closed = true;
    for (const id of this.entries.keys()) this.adapter()?.endSession?.(id);
    this.entries.clear();
  }

  /** Streams one turn; resolves after the terminal event (or on abort). */
  async run(req: AgentRunRequest, emit: (e: AgentEvent) => void, signal?: AbortSignal): Promise<void> {
    this.sweep();
    const err = (code: AgentErrorCode, message: string) => emit({ type: "error", code, message });
    const adapter = this.adapter();
    if (this.closed || !adapter) return err("app_unavailable", "Tivano is unavailable.");
    if (typeof req.prompt !== "string" || !req.prompt.trim())
      return err("bad_request", "Prompt must not be empty.");
    if (Buffer.byteLength(req.prompt, "utf8") > MAX_AGENT_PROMPT)
      return err("bad_request", "Prompt exceeds maximum size.");
    if (typeof req.cwd !== "string" || /^(?:\\\\|\/\/|file:)/i.test(req.cwd) || !isAbsoluteFor(req.cwd, this.platform))
      return err("bad_request", "Working directory must be an absolute path.");
    if (req.systemPrompt !== undefined && typeof req.systemPrompt !== "string")
      return err("bad_request", "systemPrompt must be a string.");
    if (req.addDirs !== undefined && !Array.isArray(req.addDirs))
      return err("bad_request", "addDirs must be an array of absolute directory paths.");
    if (req.allowShell !== undefined && typeof req.allowShell !== "boolean")
      return err("bad_request", "allowShell must be a boolean.");
    if (req.strictSession !== undefined && typeof req.strictSession !== "boolean")
      return err("bad_request", "strictSession must be a boolean.");
    if (req.model !== undefined && typeof req.model !== "string")
      return err("bad_request", "model must be a string.");
    if (req.session !== undefined && typeof req.session !== "string")
      return err("bad_request", "session must be a string.");
    let cwd: string;
    try {
      cwd = await realpath(req.cwd);
      if (!(await stat(cwd)).isDirectory()) throw new Error("not a directory");
    } catch {
      return err("bad_request", "Working directory does not exist or is not a directory.");
    }
    const dirKey = (p: string) => (this.platform === "win32" ? p.toLowerCase() : p);
    const seenDirs = new Set([dirKey(cwd)]);
    const addDirs: string[] = [];
    for (const rawDir of req.addDirs ?? []) {
      const trimmed = typeof rawDir === "string" ? rawDir.trim() : "";
      if (!trimmed || /^(?:\\\\|\/\/|file:)/i.test(trimmed) || !isAbsoluteFor(trimmed, this.platform))
        return err("bad_request", "Additional directory must be an absolute path.");
      try {
        const resolved = await realpath(trimmed);
        if (!(await stat(resolved)).isDirectory()) throw new Error("not a directory");
        if (!seenDirs.has(dirKey(resolved))) {
          seenDirs.add(dirKey(resolved));
          addDirs.push(resolved);
        }
      } catch {
        return err("bad_request", "Additional directory does not exist or is not a directory.");
      }
    }
    if (this.closed) return err("app_unavailable", "Tivano is unavailable.");
    const d = this.engine.providerDescriptor;
    if (adapter.isAvailable && !adapter.isAvailable()) {
      return err("model_unavailable", `${d.label} is unavailable.`);
    }
    const allowShell = req.allowShell === true;
    const requestedSystemPrompt = req.systemPrompt?.trim() || undefined;
    const systemPrompt = buildAgentSystemPrompt(!allowShell, requestedSystemPrompt);
    const requestedSession = typeof req.session === "string" ? req.session.trim() || undefined : undefined;
    const initialReused = requestedSession ? this.entries.get(requestedSession) : undefined;
    const requested = req.model ?? initialReused?.model;
    // Frozen resolveRequestedModel: a follow-up naming its session but no model
    // keeps that session's model; a missing model resolves to the catalog default,
    // so explicit and implicit runs share one reuse key.
    let model: string = d.mode;
    let modelId: string | undefined;
    if (d.mode === "codex") {
      const dec = requested !== undefined ? decodeAgentModel(requested) : undefined;
      if (dec && dec.provider !== d.mode) return err("model_unavailable", "Unknown provider.");
      const catalog = await this.codexCatalog(adapter);
      if (dec?.model) {
        if (!catalog || catalog.length === 0 || !catalog.some((m) => m.id === dec.model)) {
          return err("model_unavailable", `Requested model is unavailable for ${d.label}.`);
        }
        modelId = dec.model;
      } else {
        const fallback = catalog && catalog.length ? catalog.find((m) => m.isDefault === true) ?? catalog[0] : undefined;
        if (fallback) {
          modelId = fallback.id;
        } else if (requested !== undefined) {
          return err("model_unavailable", `Requested model is unavailable for ${d.label}.`);
        }
        // Windows adaptation: with no requested model and an unavailable catalog
        // probe, the provider server's own default model runs instead of failing.
      }
      if (modelId) model = encodeAgentModel(d.mode, modelId);
    } else if (requested !== undefined) {
      const dec = decodeAgentModel(requested);
      if (dec.provider !== d.mode) return err("model_unavailable", "Unknown provider.");
      if (dec.model) return err("model_unavailable", `Requested model is unavailable for ${d.label}.`);
    }
    if (this.closed) return err("app_unavailable", "Tivano is unavailable.");
    if (signal?.aborted) return;
    const reused = requestedSession ? this.entries.get(requestedSession) : undefined;
    let sessionId: string;
    let entry: Entry;
    let resumed = false;
    const sameConfig = reused !== undefined &&
      reused.model === model &&
      reused.cwd === cwd &&
      reused.systemPrompt === requestedSystemPrompt &&
      arraysEqual(reused.addDirs, addDirs) &&
      reused.allowShell === allowShell;
    if (reused && requestedSession && sameConfig) {
      if (reused.busy) return err("bad_request", "session_busy");
      const sessionLive = !adapter.hasSession || adapter.hasSession(requestedSession);
      if (sessionLive) {
        sessionId = requestedSession;
        entry = reused;
        entry.busy = true;
        entry.lastUsed = this.now();
        resumed = true;
      } else {
        this.entries.delete(requestedSession);
        adapter.endSession?.(requestedSession);
        if (req.strictSession) return err("session_expired", "Session expired or configuration changed");
        this.evictIdleSessions(Math.max(0, MAX_IDLE_SESSIONS - 1));
        sessionId = randomUUID();
        entry = { model, cwd, systemPrompt: requestedSystemPrompt, addDirs, allowShell, busy: true, lastUsed: this.now() };
        this.entries.set(sessionId, entry);
      }
    } else {
      if (requestedSession && req.strictSession) return err("session_expired", "Session expired or configuration changed");
      this.evictIdleSessions(Math.max(0, MAX_IDLE_SESSIONS - 1));
      sessionId = randomUUID();
      entry = { model, cwd, systemPrompt: requestedSystemPrompt, addDirs, allowShell, busy: true, lastUsed: this.now() };
      this.entries.set(sessionId, entry);
    }
    emit({ type: "session", session: sessionId, resumed });
    if (signal?.aborted) {
      if (this.entries.get(sessionId) === entry) {
        this.entries.delete(sessionId);
        adapter.endSession?.(sessionId);
      }
      return;
    }

    const finalize = (terminal: AgentEvent | null) => {
      entry.busy = false;
      entry.lastUsed = this.now();
      if (!terminal || terminal.type === "error") {
        if (this.entries.get(sessionId) === entry) {
          this.entries.delete(sessionId);
          adapter.endSession?.(sessionId);
        }
      } else {
        this.evictIdleSessions(MAX_IDLE_SESSIONS);
      }
    };

    const executeTurn = (
      turnPrompt: string,
      allowRecovery: boolean,
      priorDeclinedTitles: readonly string[],
      files: Set<string>,
    ) => new Promise<TurnOutcome>((resolve) => {
      let finished = false;
      let terminal: AgentEvent | null = null;
      let recovery = false;
      let streamed = "";
      let textBytes = 0;
      const thinking = new Set<string>();
      const tools = new Map<string, ToolRec>();
      const declinedTitles: string[] = [];
      const send = (e: AgentEvent) => {
        if (!finished) emit(e);
      };
      const text = (type: "text" | "thinking", s: string) => {
        for (let i = 0; i < s.length; i += MAX_DELTA) send({ type, delta: s.slice(i, i + MAX_DELTA) });
      };
      const file = (raw: string) => {
        const p = resolveAgentFilePath(raw, cwd, this.platform);
        if (p && files.size < MAX_FILES && !files.has(p)) {
          files.add(p);
          send({ type: "file", path: p });
        }
      };
      const summaryFor = (rec: ToolRec | undefined, status: AgentToolEndStatus) => {
        const raw = status === "declined" ? rec?.declinedReason ?? rec?.detail : rec?.detail;
        const value = raw?.trim() ? raw : status === "declined" ? POLICY_DENIED_TOOL_SUMMARY : "";
        return value ? sanitizeAgentToolSummary(value) : undefined;
      };
      const endTool = (id: string, status: AgentToolEndStatus) => {
        const rec = tools.get(id);
        if (!rec || rec.ended) return;
        rec.ended = true;
        const summary = summaryFor(rec, status);
        send({ type: "tool_end", id, ok: status === "completed", status, ...(summary ? { summary } : {}) });
      };
      const closeTools = (ok: boolean) => {
        for (const [id, rec] of tools) if (!rec.ended) endTool(id, rec.declinedReason && !ok ? "declined" : ok ? "completed" : "failed");
        tools.clear();
      };
      const complete = (end: AgentEvent | null, wantsRecovery = false) => {
        if (finished) return;
        terminal = end;
        recovery = wantsRecovery;
        if (end) send(end);
        finished = true;
        signal?.removeEventListener("abort", onAbort);
        resolve({ terminal, recovery, declinedTitles, files });
      };
      const policyDenied = (detail?: string) => {
        if (allowRecovery) {
          complete(null, true);
          return;
        }
        complete({
          type: "error",
          code: "policy_denied",
          message: policyDeniedErrorMessage([...priorDeclinedTitles, ...declinedTitles], detail),
        });
      };
      const fault = (m: string) => complete({ type: "error", code: "internal", message: sanitizeAgentError(m) });
      let handle: ProviderTurnHandle | undefined;
      const onAbort = () => {
        handle?.cancel();
        complete(null);
      };
      signal?.addEventListener("abort", onAbort);
      const noOutput = () => textBytes === 0 && files.size === 0;
      const hasPolicyDenial = () => priorDeclinedTitles.length + declinedTitles.length > 0;
      try {
        handle = adapter.start(
          {
            prompt: turnPrompt,
            threadId: sessionId,
            turnId: randomUUID(),
            workspace: { projectId: `agent:${sessionId}`, directory: cwd },
            runtimeMode: "autoAcceptEdits",
            interactionMode: "build",
            ephemeral: true,
            ...(systemPrompt ? { appendSystemPrompt: systemPrompt } : {}),
            additionalDirectories: addDirs,
            deniesShell: !allowShell,
            ...(modelId ? { model: modelId } : {}),
          },
          {
            onChunk: (_seq, delta) => {
              streamed += delta;
              textBytes += delta.length;
              text("text", delta);
            },
            onMessageText: (_seq, full) => {
              if (full.startsWith(streamed)) {
                const delta = full.slice(streamed.length);
                textBytes += delta.length;
                text("text", delta);
                streamed = full;
              }
            },
            onReasoning: (a) => {
              if (a.delta) {
                thinking.add(a.itemId);
                text("thinking", a.delta);
              } else if (a.done && a.finalText && !thinking.has(a.itemId)) {
                thinking.add(a.itemId);
                text("thinking", a.finalText);
              }
            },
            onToolActivity: (a) => {
              let rec = tools.get(a.itemId);
              if (!rec) {
                rec = { ended: false };
                tools.set(a.itemId, rec);
                send({ type: "tool_start", id: a.itemId, ...toolEventFields(a) });
              }
              if (a.detail) rec.detail = a.detail.slice(-4096);
              if (a.status === "declined" && !rec.declinedReason) rec.declinedReason = a.detail || POLICY_DENIED_TOOL_SUMMARY;
              if (a.status !== "started" && !rec.ended) endTool(a.itemId, a.status);
            },
            onFileChanges: (paths) => paths.forEach(file),
            onApproval: (r) => {
              const decision = agentApprovalDecision(r, allowShell);
              if (!decision.approve) declinedTitles.push(r.title || r.headline || r.kind);
              queueMicrotask(() => {
                if (finished) return;
                handle?.resume(decision.approve, decision.optionId, r.providerKey);
              });
            },
            onQuestion: (q) => {
              declinedTitles.push(q.questions?.[0]?.header ?? "Interactive question");
              queueMicrotask(() => !finished && handle?.answer?.(q.providerKey, {}));
            },
            onDone: () => {
              closeTools(true);
              if (hasPolicyDenial() && noOutput()) policyDenied();
              else complete({ type: "done", stopReason: "end_turn" });
            },
            onError: (m) => {
              closeTools(false);
              if (hasPolicyDenial() && noOutput()) policyDenied(m);
              else fault(m || "The provider failed to complete the turn.");
            },
            onInterrupted: () => {
              closeTools(false);
              if (hasPolicyDenial()) policyDenied();
              else complete({ type: "error", code: "interrupted", message: "The turn was interrupted." });
            },
          },
        );
      } catch (e) {
        closeTools(false);
        const message = (e as Error)?.message ?? String(e);
        if (hasPolicyDenial() && noOutput()) policyDenied(message);
        else fault(message);
      }
    });

    const files = new Set<string>();
    let outcome = await executeTurn(initialAgentTurnPrompt(req.prompt, d.mode, systemPrompt, resumed), true, [], files);
    if (outcome.recovery) {
      const live = !adapter.hasSession || adapter.hasSession(sessionId);
      if (!live || signal?.aborted) {
        outcome.terminal = {
          type: "error",
          code: "policy_denied",
          message: policyDeniedErrorMessage(outcome.declinedTitles, "Provider session ended before the recovery turn."),
        };
        emit(outcome.terminal);
      } else {
        outcome = await executeTurn(policyRecoveryPrompt(outcome.declinedTitles, allowShell), false, outcome.declinedTitles, files);
      }
    }
    finalize(outcome.terminal);
  }
}

/** Agent-only endpoint: hello → welcome, then one agentModels or agentRun
 *  per connection. Listens while the app runs; Local control gates nothing. */
export class AgentBridgeService {
  readonly instance = randomUUID();
  readonly endpoint: string;
  private server: Server | undefined;
  private conns = new Set<Socket>();
  private readonly isPipe: boolean;
  private sweepTimer: ReturnType<typeof setInterval> | undefined;
  private disposed = false;
  listening = false;
  listenError: string | undefined;

  constructor(
    private readonly runner: EphemeralAgentRunner,
    private readonly dataRoot: string,
    private readonly edition: string = "dev",
  ) {
    this.endpoint = agentBridgeEndpoint(dataRoot);
    this.isPipe = this.endpoint.startsWith("\\\\.\\pipe\\");
  }

  start(): Promise<void> {
    if (this.disposed || this.server) return Promise.resolve();
    return new Promise((resolve) => {
      try {
        if (!this.isPipe) {
          const dir = join(this.dataRoot, "control");
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          chmodSync(dir, 0o700);
          if (existsSync(this.endpoint)) unlinkSync(this.endpoint);
        }
      } catch (err) {
        this.listening = false;
        this.listenError = err instanceof Error ? err.message : String(err);
        console.warn(`[agentBridge] listen error on ${this.endpoint}: ${this.listenError}`);
        resolve();
        return;
      }
      if (this.disposed) {
        resolve();
        return;
      }
      const server = createServer({ allowHalfOpen: false }, (c) => this.accept(c));
      this.server = server;
      server.once("close", () => resolve());
      server.on("error", (err) => {
        this.listening = false;
        if (this.server === server) this.server = undefined;
        if (!this.disposed) {
          this.listenError = err instanceof Error ? err.message : String(err);
          console.warn(`[agentBridge] listen error on ${this.endpoint}: ${this.listenError}`);
        }
        resolve();
      });
      server.listen(this.isPipe ? { path: this.endpoint, exclusive: true } : { path: this.endpoint }, () => {
        if (this.disposed || this.server !== server) {
          try {
            server.close();
          } catch {
            /* already closed */
          }
          if (!this.isPipe) {
            try {
              if (existsSync(this.endpoint) && lstatSync(this.endpoint).isSocket()) unlinkSync(this.endpoint);
            } catch {
              /* leave a foreign file alone */
            }
          }
          resolve();
          return;
        }
        if (!this.isPipe) {
          try {
            chmodSync(this.endpoint, 0o600);
          } catch {
            /* chmod may be a no-op */
          }
        }
        this.listening = true;
        this.sweepTimer = setInterval(() => this.runner.sweep(), 5 * 60_000);
        this.sweepTimer.unref?.();
        resolve();
      });
    });
  }

  dispose(): void {
    this.disposed = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    for (const c of this.conns) c.destroy();
    this.conns.clear();
    this.server?.close();
    this.server = undefined;
    this.listening = false;
    this.runner.shutdown();
    if (!this.isPipe) {
      try {
        if (existsSync(this.endpoint) && lstatSync(this.endpoint).isSocket()) unlinkSync(this.endpoint);
      } catch {
        /* leave a foreign file alone */
      }
    }
  }

  private send(conn: Socket, body: unknown): void {
    const payload = Buffer.from(JSON.stringify(body), "utf8");
    if (payload.length > MAX_FRAME || conn.destroyed || conn.writableEnded) return;
    const head = Buffer.alloc(4);
    head.writeUInt32BE(payload.length, 0);
    conn.write(Buffer.concat([head, payload]));
  }

  private accept(conn: Socket): void {
    if (this.disposed || this.conns.size >= MAX_CONNECTIONS) {
      conn.destroy();
      return;
    }
    this.conns.add(conn);
    const abort = new AbortController();
    let buf = Buffer.alloc(0);
    let stage: "hello" | "request" | "busy" = "hello";
    let rejected = false;
    const rejectFrame = (detail: string) => {
      rejected = true;
      buf = Buffer.alloc(0);
      this.send(conn, { error: { code: "bad_request", detail } });
      if (!conn.destroyed && !conn.writableEnded) conn.end();
    };
    conn.on("data", (chunk: Buffer) => {
      if (rejected) return;
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4) {
        const size = buf.readUInt32BE(0);
        if (size <= 0 || size > MAX_FRAME) {
          return rejectFrame(size > MAX_FRAME ? "frame-too-large" : "invalid-frame");
        }
        if (buf.length < size + 4) return;
        const payload = buf.subarray(4, 4 + size);
        buf = buf.subarray(4 + size);
        let parsed: unknown;
        try {
          parsed = JSON.parse(payload.toString("utf8"));
        } catch {
          return rejectFrame("invalid-frame");
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return rejectFrame("invalid-frame");
        }
        const msg = parsed as Record<string, unknown>;
        if (stage === "hello") {
          if (msg.version !== AGENT_PROTOCOL_VERSION || msg.edition !== this.edition) {
            rejected = true;
            buf = Buffer.alloc(0);
            this.send(conn, { error: { code: msg.version !== AGENT_PROTOCOL_VERSION ? "protocolMismatch" : "editionMismatch" } });
            if (!conn.destroyed && !conn.writableEnded) conn.end();
            return;
          }
          stage = "request";
          this.send(conn, {
            result: {
              welcome: {
                version: AGENT_PROTOCOL_VERSION,
                edition: this.edition,
                instance: this.instance,
                methods: ["agentModels", "agentRun"],
                maxFrame: MAX_FRAME,
                maxAgentPrompt: MAX_AGENT_PROMPT,
              },
            },
          });
        } else if (stage === "request") {
          stage = "busy";
          void this.handle(conn, msg, abort.signal);
        }
      }
    });
    const gone = () => {
      this.conns.delete(conn);
      abort.abort();
    };
    conn.on("close", gone);
    conn.on("error", gone);
  }

  private async handle(conn: Socket, msg: Record<string, unknown>, signal: AbortSignal): Promise<void> {
    const id = typeof msg.id === "string" ? msg.id : undefined;
    const cmd = (msg.command && typeof msg.command === "object" && !Array.isArray(msg.command) ? msg.command : {}) as {
      method?: unknown;
      params?: unknown;
    };
    const p = (cmd.params && typeof cmd.params === "object" && !Array.isArray(cmd.params) ? cmd.params : {}) as Record<string, unknown>;
    try {
      if (msg.instance !== this.instance) {
        this.send(conn, { id, error: { code: "instanceMismatch" } });
      } else if (cmd.method === "agentModels") {
        this.send(conn, { id, result: { agentModels: await this.runner.models() } });
      } else if (cmd.method === "agentRun") {
        const opt = (k: string) => (typeof p[k] === "string" ? (p[k] as string) : undefined);
        await this.runner.run(
          {
            cwd: opt("cwd") ?? "",
            prompt: opt("prompt") ?? "",
            model: opt("model"),
            session: opt("session"),
            systemPrompt: p.systemPrompt as string | undefined,
            addDirs: p.addDirs as string[] | undefined,
            allowShell: p.allowShell as boolean | undefined,
            strictSession: p.strictSession as boolean | undefined,
          } as AgentRunRequest,
          (e) => this.send(conn, { id, result: { agentEvent: { type: e.type, json: JSON.stringify(e) } } }),
          signal,
        );
      } else {
        this.send(conn, { id, error: { code: "invalidRequest", detail: "unknown-method" } });
      }
    } catch (err) {
      const message = sanitizeAgentError(err instanceof Error ? err.message : String(err));
      if (cmd.method === "agentRun") {
        this.send(conn, {
          id,
          result: { agentEvent: { type: "error", json: JSON.stringify({ type: "error", code: "internal", message }) } },
        });
      } else {
        this.send(conn, { id, error: { code: "internal", detail: message } });
      }
    } finally {
      if (!conn.destroyed && !conn.writableEnded) conn.end();
    }
  }
}
