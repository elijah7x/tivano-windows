// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// ProviderAdapter bridge for the GitHub Copilot CLI session translated from
// Tivano for macOS v3.5.1:
//   Tivano/Services/Providers/CopilotSession.swift
//   Tivano/Services/Providers/ProviderRegistry.swift
// The provider registry owns routing; this adapter owns per-local-thread
// Copilot processes and adapts their session events to the engine contract.

import { mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AdapterDisposeResult,
  ChildCleanupResult,
  ProviderAdapter,
  ProviderCallbacks,
  ProviderDescriptor,
  ProviderTurnHandle,
  ToolActivity,
  TurnContext,
} from "./provider";
import type { CodexModelOption, ProviderKind, ProviderThreadBinding } from "../shared/types";
import {
  CopilotSession,
  type CopilotSessionConfiguration,
  type CopilotSessionEvent,
  type CopilotSessionOptions,
} from "./copilotSession";
import { probeCopilotModels } from "./copilotStatusProbe";
import { copilotSessionMcpArgumentsForServers } from "./copilotRuntimeConfig";
import type { McpServerConfig } from "../shared/mcp";

export interface CopilotProviderOptions {
  provider?: ProviderKind;
  label?: string;
  synthetic?: boolean;
  executable?: string;
  environment?: Record<string, string>;
  clientVersion?: string;
  stateDirectory?: string;
  /** Probe launches disable user/builtin MCP servers unless a trusted-main
   *  configuration supplies narrower arguments. */
  probeMcpArguments?: string[];
  /** Trusted-main live read of the Settings-connected MCP registry. It is
   *  resolved once per new session, matching MCPProviderConfig.copilotArguments. */
  mcpServers?: () => readonly McpServerConfig[];
  makeConfiguration?: (context: TurnContext) => Partial<Omit<CopilotSessionConfiguration, "workingDirectory" | "runtimeMode" | "interactionMode">>;
  sessionOptions?: CopilotSessionOptions;
  sessionFactory?: (configuration: CopilotSessionConfiguration) => CopilotSession;
  lookupBinding?: (localThreadId: string) => ProviderThreadBinding | undefined;
  bindThread?: (localThreadId: string, binding: ProviderThreadBinding) => Promise<void>;
}

interface SessionEntry {
  session: CopilotSession;
  current: CopilotTurnBridge | undefined;
  starting: Promise<string> | undefined;
  restartAfter?: CopilotSession;
}

function bounded(text: string, max = 6000): string {
  return text.length <= max ? text : text.slice(-max);
}

interface CopilotToolRow {
  kind: ToolActivity["kind"];
  status: ToolActivity["status"];
  title?: string;
  detail?: string;
  output?: string;
  paths?: readonly string[];
}

type CopilotToolPatch = {
  kind?: ToolActivity["kind"] | undefined;
  status?: ToolActivity["status"] | undefined;
  title?: string | undefined;
  detail?: string | undefined;
  output?: string | undefined;
  appendOutput?: string | undefined;
  paths?: readonly string[] | undefined;
};

class CopilotTurnBridge {
  seq = 0;
  terminal = false;
  cancelled = false;
  presentedApprovals = new Set<string>();
  answeringApprovals = new Set<string>();
  answeredApprovals = new Set<string>();
  presentedQuestions = new Set<string>();
  answeringQuestions = new Set<string>();
  answeredQuestions = new Set<string>();
  reasoningText = new Map<string, string>();
  reasoningDone = new Set<string>();
  messageText = new Map<string, string>();
  fullText = "";
  private readonly toolRows = new Map<string, CopilotToolRow>();

  constructor(
    readonly session: CopilotSession,
    readonly ctx: TurnContext,
    readonly cb: ProviderCallbacks,
  ) {}

  private emitToolActivity(itemId: string, patch: CopilotToolPatch): void {
    const prior = this.toolRows.get(itemId);
    const next: CopilotToolRow = {
      kind: patch.kind ?? prior?.kind ?? "other",
      status: patch.status ?? prior?.status ?? "started",
    };
    if (prior?.title !== undefined) next.title = prior.title;
    if (prior?.detail !== undefined) next.detail = prior.detail;
    if (prior?.output !== undefined) next.output = prior.output;
    if (prior?.paths !== undefined) next.paths = prior.paths;
    if (patch.title) next.title = patch.title;
    if (patch.detail !== undefined) next.detail = bounded(patch.detail);
    if (patch.output !== undefined) next.output = bounded(patch.output);
    if (patch.appendOutput !== undefined) next.output = bounded((next.output ?? "") + patch.appendOutput);
    if (patch.paths?.length) next.paths = patch.paths.slice(0, 64);
    this.toolRows.set(itemId, next);
    const detail = next.output ?? next.detail;
    this.cb.onToolActivity?.({
      itemId,
      kind: next.kind,
      status: next.status,
      ...(next.title !== undefined ? { title: next.title } : {}),
      ...(detail !== undefined ? { detail } : {}),
      ...(next.paths !== undefined ? { paths: next.paths } : {}),
    });
  }

  private appendAssistant(text: string): void {
    if (!text) return;
    this.fullText += text;
    this.cb.onChunk(++this.seq, text);
  }

  private replaceAssistant(id: string, next: string): void {
    const prior = this.messageText.get(id) ?? "";
    if (next === prior || (!next && prior)) return;
    if (!prior) {
      this.messageText.set(id, next);
      this.appendAssistant(next);
      return;
    }
    if (next.startsWith(prior)) {
      this.messageText.set(id, next);
      this.appendAssistant(next.slice(prior.length));
      return;
    }
    const at = this.fullText.lastIndexOf(prior);
    if (at >= 0) this.fullText = this.fullText.slice(0, at) + next + this.fullText.slice(at + prior.length);
    else this.fullText += next;
    this.messageText.set(id, next);
    this.cb.onMessageText?.(++this.seq, this.fullText);
  }

  handleEvent(event: CopilotSessionEvent): void {
    if (this.terminal) return;
    if (this.cancelled) {
      if (event.type === "turnCompleted" || event.type === "exited") this.terminal = true;
      return;
    }
    switch (event.type) {
      case "turnStarted":
        if (event.providerTurnID) this.cb.onTurnStarted?.(event.providerTurnID);
        return;
      case "messageDelta":
        this.messageText.set(event.id, (this.messageText.get(event.id) ?? "") + event.text);
        this.appendAssistant(event.text);
        return;
      case "messageCompleted":
        this.replaceAssistant(event.id, event.text);
        return;
      case "reasoningDelta":
        this.reasoningText.set(event.id, (this.reasoningText.get(event.id) ?? "") + event.text);
        this.cb.onReasoning?.({ itemId: event.id, delta: event.text });
        return;
      case "reasoningCompleted":
        this.reasoningDone.add(event.id);
        this.reasoningText.set(event.id, event.text);
        this.cb.onReasoning?.({ itemId: event.id, done: true, finalText: event.text });
        return;
      case "toolStarted":
        this.emitToolActivity(event.id, {
          kind: event.call.kind,
          title: event.call.title,
          status: event.call.status === "completed" ? "completed" : event.call.status === "failed" ? "failed" : "started",
          detail: event.call.detail,
          paths: event.call.edits?.map((edit) => edit.path),
        });
        if (event.call.edits?.length) this.cb.onFileChanges?.(event.call.edits.map((edit) => edit.path));
        return;
      case "toolUpdated":
        this.emitToolActivity(event.id, {
          kind: event.update.kind,
          title: event.update.title,
          status: event.update.status === "completed" ? "completed" : event.update.status === "failed" ? "failed" : event.update.status === "declined" ? "declined" : event.update.status === "running" ? "started" : undefined,
          detail: event.update.detail,
          output: event.update.output,
          paths: event.update.edits?.map((edit) => edit.path),
        });
        if (event.update.edits?.length) this.cb.onFileChanges?.(event.update.edits.map((edit) => edit.path));
        return;
      case "toolOutput":
        this.emitToolActivity(event.id, { appendOutput: event.text });
        return;
      case "todos":
        this.cb.onTodos?.(event.steps.slice(0, 50));
        return;
      case "approval": {
        const key = event.request.id;
        this.presentedApprovals.add(key);
        this.cb.onApproval({
          kind: event.request.kind === "command" ? "command" : event.request.kind === "plan" ? "plan" : "action",
          headline: event.request.kind === "plan" ? "Implement this plan" : "Allow this action?",
          title: event.request.title,
          ...(event.request.detail ? { detail: event.request.detail } : {}),
          ...(event.request.reason ? { reason: event.request.reason } : {}),
          symbol: event.request.kind === "command" ? "terminal" : "shield",
          options: event.request.options.map((option) => ({
            id: option.id,
            title: option.title,
            role: option.role === "decline" ? "deny" as const : "approve" as const,
            scope: option.role === "approveAlways" ? "session" as const : option.role === "decline" ? "none" as const : "once" as const,
          })),
          providerKey: key,
        });
        return;
      }
      case "question":
        this.presentedQuestions.add(event.request.id);
        this.cb.onQuestion?.({ providerKey: event.request.id, questions: event.request.questions });
        return;
      case "planCompleted":
        this.cb.onPlan?.({ itemId: event.id, done: true, finalText: event.markdown });
        return;
      case "requestResolved":
        if (this.presentedApprovals.has(event.id)) {
          if (this.answeredApprovals.has(event.id)) this.presentedApprovals.delete(event.id);
          else if (!this.answeringApprovals.has(event.id)) {
            this.presentedApprovals.delete(event.id);
            this.cb.onApprovalWithdrawn?.(event.id);
          }
        }
        if (this.presentedQuestions.has(event.id)) {
          if (this.answeredQuestions.has(event.id)) this.presentedQuestions.delete(event.id);
          else if (!this.answeringQuestions.has(event.id)) {
            this.presentedQuestions.delete(event.id);
            this.cb.onQuestionWithdrawn?.(event.id);
          }
        }
        return;
      case "usage":
        this.cb.onUsage?.({ usedTokens: event.usedTokens, ...(event.windowTokens !== undefined ? { windowTokens: event.windowTokens } : {}) });
        return;
      case "tokenSpend":
        this.cb.onUsage?.({ usedTokens: event.totalTokens, sessionTotalTokens: event.totalTokens });
        return;
      case "notice":
        this.cb.onNotice?.(event.message, event.level);
        return;
      case "agentEvent":
        // The Windows engine does not yet have a provider-agnostic sub-agent
        // event channel. Preserve the event content on this thread rather
        // than dropping it; Hydra lifecycle rows below carry the boundaries.
        if (event.event.type !== "turnStarted") this.handleEvent(event.event);
        return;
      case "agentStarted":
        this.emitToolActivity(`copilot-agent-${event.agent.id}`, {
          kind: "agent",
          title: event.agent.description,
          status: "started",
          detail: event.agent.prompt,
        });
        return;
      case "agentFinished":
        this.emitToolActivity(`copilot-agent-${event.agentID}`, {
          kind: "agent",
          status: event.status === "completed" ? "completed" : event.status === "interrupted" ? "started" : "failed",
          detail: event.summary,
        });
        return;
      case "modeChanged":
      case "commands":
      case "title":
        return;
      case "turnCompleted":
        this.finish(event.status, event.error);
        return;
      case "exited":
        if (!this.terminal && event.error) this.finish("failed", event.error);
        return;
    }
  }

  finish(status: "completed" | "failed" | "interrupted", error?: string): void {
    if (this.terminal) return;
    this.terminal = true;
    for (const [id, finalText] of this.reasoningText)
      if (!this.reasoningDone.has(id)) this.cb.onReasoning?.({ itemId: id, done: true, finalText });
    if (status === "completed") this.cb.onDone();
    else if (status === "interrupted") this.cb.onInterrupted?.();
    else this.cb.onError(error ?? "The agent turn failed.");
  }
}

/** GitHub Copilot CLI provider adapter. It intentionally uses the same
 *  registry/durable-binding boundary as the other real agent CLIs; renderer
 *  input can never choose an executable or inspect provider state. */
export class CopilotProvider implements ProviderAdapter {
  readonly descriptor: ProviderDescriptor;
  private readonly sessions = new Map<string, SessionEntry>();
  private catalog: CodexModelOption[] | null = null;
  private catalogProbe: Promise<CodexModelOption[] | null> | null = null;
  private readonly catalogProbeChildren: ChildCleanupResult[] = [];

  constructor(private readonly opts: CopilotProviderOptions) {
    this.descriptor = {
      id: opts.provider ?? "copilot",
      label: opts.label ?? "Copilot",
      // The engine treats ACP-family CLI providers as model-capable process
      // adapters. Copilot's wire protocol is its own SDK dialect, not ACP;
      // copilotSession.ts owns that translation boundary.
      mode: "acp",
      synthetic: opts.synthetic === true,
      compact: true,
      acceptsImages: true,
    };
  }

  isAvailable(): boolean {
    return this.opts.makeConfiguration !== undefined || this.opts.executable !== undefined;
  }

  private configurationFor(ctx: TurnContext): CopilotSessionConfiguration {
    const workspace = ctx.workspace?.directory;
    if (!workspace) throw new Error("WORKSPACE_NOT_CONFIGURED: Copilot turns require an authorized workspace");
    const supplied = this.opts.makeConfiguration?.(ctx) ?? {};
    const persisted = this.opts.lookupBinding?.(ctx.threadId);
    if (persisted?.providerId === (this.opts.provider ?? "copilot") && !supplied.resumeID)
      supplied.resumeID = persisted.codexThreadId;
    const executable = supplied.executable ?? this.opts.executable;
    if (!executable) throw new Error("COPILOT_EXECUTABLE_NOT_CONFIGURED: no copilot executable is configured");
    if (supplied.mcpArguments === undefined && this.opts.mcpServers && this.opts.stateDirectory) {
      const mcpArguments = copilotSessionMcpArgumentsForServers(this.opts.mcpServers(), this.opts.stateDirectory);
      if (mcpArguments.length) supplied.mcpArguments = mcpArguments;
    }
    return {
      ...supplied,
      executable,
      workingDirectory: workspace,
      environment: supplied.environment ?? this.opts.environment ?? {},
      runtimeMode: ctx.runtimeMode ?? "supervised",
      interactionMode: ctx.interactionMode ?? "build",
      ...(ctx.model ? { model: ctx.model } : {}),
      ...(ctx.effort ? { effort: ctx.effort } : {}),
      ...(ctx.hydraPolicy ? { hydraPolicy: ctx.hydraPolicy } : {}),
      ...(ctx.appendSystemPrompt ? { appendSystemPrompt: ctx.appendSystemPrompt } : {}),
      ...(ctx.deniesShell !== undefined ? { deniesShell: ctx.deniesShell } : {}),
    };
  }

  private createEntry(ctx: TurnContext): SessionEntry {
    const configuration = this.configurationFor(ctx);
    const session = this.opts.sessionFactory?.(configuration) ?? new CopilotSession(configuration, this.opts.sessionOptions ?? {});
    const created: SessionEntry = { session, current: undefined, starting: undefined };
    session.onEvent = (event) => {
      if (this.sessions.get(ctx.threadId) !== created) return;
      if (event.type === "exited") this.sessions.delete(ctx.threadId);
      let current = created.current;
      if (current?.terminal) {
        if (created.current === current) created.current = undefined;
        current = undefined;
      }
      if (!current) return;
      current.handleEvent(event);
      if (current.terminal && created.current === current) created.current = undefined;
    };
    this.sessions.set(ctx.threadId, created);
    return created;
  }

  private entryFor(ctx: TurnContext): SessionEntry {
    const existing = this.sessions.get(ctx.threadId);
    // Copilot can switch permission/interaction modes live, but Auto's
    // assisted-approval judge is the session-create/resume `isExperimentalMode`
    // flag. Entering or leaving Auto therefore replaces the process and resumes
    // the same provider session with the flag corrected (frozen ThreadRuntime).
    const autoAtLaunch = existing?.session.configuration.runtimeMode === "auto";
    const autoNow = (ctx.runtimeMode ?? "supervised") === "auto";
    if (existing && autoAtLaunch !== autoNow) {
      existing.session.stop();
      this.sessions.delete(ctx.threadId);
      const replacement = this.createEntry(ctx);
      replacement.restartAfter = existing.session;
      return replacement;
    }
    const transportDead = existing?.session.transport?.closed === true || existing?.session.transport?.exited === true;
    if (existing && (transportDead || existing.session.isStopping || (!existing.session.isRunning && !existing.starting && !(existing.current && !existing.current.terminal)))) {
      existing.session.stop();
      this.sessions.delete(ctx.threadId);
    } else if (existing) {
      return existing;
    }
    return this.createEntry(ctx);
  }

  private async startEntry(entry: SessionEntry): Promise<string> {
    if (entry.starting) return entry.starting;
    const starting = (async () => {
      if (entry.restartAfter) {
        await entry.restartAfter.stopAndWait(5000).catch(() => undefined);
        delete entry.restartAfter;
      }
      return entry.session.start();
    })();
    entry.starting = starting;
    try {
      return await starting;
    } finally {
      if (entry.starting === starting) entry.starting = undefined;
    }
  }

  private turnHandle(entry: SessionEntry, bridge: CopilotTurnBridge, callbacks: ProviderCallbacks): ProviderTurnHandle {
    const writeApproval = (key: string, optionId: string) => {
      bridge.answeringApprovals.add(key);
      entry.session.resolveApproval(key, optionId, (ok) => {
        bridge.answeringApprovals.delete(key);
        if (!ok) {
          bridge.presentedApprovals.delete(key);
          callbacks.onApprovalWithdrawn?.(key);
          return;
        }
        bridge.answeredApprovals.add(key);
        bridge.presentedApprovals.delete(key);
        callbacks.onApprovalAnswerWritten?.(key);
      });
    };
    return {
      cancel: () => {
        if (bridge.terminal) return;
        bridge.cancelled = true;
        void entry.session.interrupt();
      },
      resume: (approved, optionId, providerKey) => {
        const key = providerKey ?? [...bridge.presentedApprovals][0];
        if (!key || !bridge.presentedApprovals.has(key)) return;
        writeApproval(key, approved ? (optionId ?? "allow") : "deny");
      },
      decline: (optionId, providerKey) => {
        const key = providerKey ?? [...bridge.presentedApprovals][0];
        if (!key || !bridge.presentedApprovals.has(key)) return;
        writeApproval(key, optionId);
      },
      answer: (providerKey, answers) => {
        if (!bridge.presentedQuestions.has(providerKey)) return;
        bridge.answeringQuestions.add(providerKey);
        entry.session.answerQuestion(providerKey, answers, (ok) => {
          bridge.answeringQuestions.delete(providerKey);
          if (ok) {
            bridge.answeredQuestions.add(providerKey);
            bridge.presentedQuestions.delete(providerKey);
            callbacks.onQuestionAnswered?.(providerKey);
          } else {
            bridge.presentedQuestions.delete(providerKey);
            callbacks.onQuestionWithdrawn?.(providerKey);
          }
        });
      },
    };
  }

  start(ctx: TurnContext, callbacks: ProviderCallbacks): ProviderTurnHandle {
    const entry = this.entryFor(ctx);
    const bridge = new CopilotTurnBridge(entry.session, ctx, callbacks);
    entry.current = bridge;
    const handle = this.turnHandle(entry, bridge, callbacks);
    queueMicrotask(() => {
      void (async () => {
        try {
          const sessionID = await this.startEntry(entry);
          if (!sessionID) throw new Error("Copilot did not report a provider session id");
          if (this.opts.bindThread) {
            const existing = this.opts.lookupBinding?.(ctx.threadId);
            if (!existing) {
              await this.opts.bindThread(ctx.threadId, {
                providerId: this.opts.provider ?? "copilot",
                codexThreadId: sessionID,
                cwd: ctx.workspace!.directory,
                codexHomeId: "copilot",
                schemaPin: "copilot/1",
                cliVersion: "unknown",
                savedAt: Date.now(),
              });
            } else if (existing.providerId === (this.opts.provider ?? "copilot") && existing.codexThreadId !== sessionID) {
              throw new Error("Copilot resumed a different provider session id than the persisted binding");
            }
          }
          await entry.session.send({
            text: ctx.prompt,
            ...(ctx.images?.length
              ? {
                images: ctx.images.map((image) => ({
                  path: image.path,
                  mimeType: image.mimeType,
                  name: image.path.split(/[\\/]/).pop() ?? "image",
                })),
              }
              : {}),
            runtimeMode: ctx.runtimeMode ?? "supervised",
            interactionMode: ctx.interactionMode ?? "build",
            ...(ctx.model ? { model: ctx.model } : {}),
            ...(ctx.effort ? { effort: ctx.effort } : {}),
          });
        } catch (error) {
          bridge.finish("failed", (error as Error).message);
        } finally {
          if (entry.current === bridge && bridge.terminal) entry.current = undefined;
        }
      })();
    });
    return handle;
  }

  hasSession(localThreadId: string): boolean {
    return this.sessions.get(localThreadId)?.session.isRunning === true;
  }

  endSession(localThreadId: string): void {
    const entry = this.sessions.get(localThreadId);
    if (!entry) return;
    entry.session.stop();
    this.sessions.delete(localThreadId);
  }

  cachedModelCatalog(): CodexModelOption[] | null {
    return this.catalog?.map((model) => ({ ...model })) ?? null;
  }

  private async probeModelCatalog(): Promise<CodexModelOption[] | null> {
    if (!this.opts.executable) return null;
    const directory = join(tmpdir(), "tivano-copilot-catalog");
    mkdirSync(directory, { recursive: true });
    const configuration: CopilotSessionConfiguration = {
      executable: this.opts.executable,
      workingDirectory: directory,
      environment: this.opts.environment ?? {},
      runtimeMode: "supervised",
      interactionMode: "build",
      ...(this.opts.probeMcpArguments ? { mcpArguments: this.opts.probeMcpArguments } : {}),
    };
    const args = [
      "--headless",
      "--stdio",
      "--no-auto-update",
      "--log-level",
      "error",
      ...(configuration.mcpArguments ?? []),
    ];
    const spec = this.opts.sessionOptions?.makeSpawnSpec?.(configuration, args) ?? {
      executable: configuration.executable,
      args,
      cwd: configuration.workingDirectory,
      env: configuration.environment,
    };
    const probed = await probeCopilotModels(spec, this.opts.sessionOptions ?? {});
    if (probed.cleanup.pid !== undefined) this.catalogProbeChildren.push(probed.cleanup);
    this.catalog = probed.models;
    return this.cachedModelCatalog();
  }
  async modelCatalog(): Promise<CodexModelOption[] | null> {
    const cached = this.cachedModelCatalog();
    if (cached) return cached;
    this.catalogProbe ??= this.probeModelCatalog().finally(() => {
      this.catalogProbe = null;
    });
    return this.catalogProbe;
  }

  async compact(localThreadId: string): Promise<void> {
    const entry = this.sessions.get(localThreadId);
    if (!entry?.session.isRunning) throw new Error("COPILOT_NOT_RUNNING");
    await entry.session.compact();
  }

  async rollback(localThreadId: string, _targetTurnId: string, opts: {
    workspace?: import("./provider").WorkspaceGrant;
    runtimeMode?: import("../shared/types").RuntimeMode;
    model?: string;
    hydraPolicy?: string;
    removedTurnCount?: number;
  }): Promise<string | null> {
    const providerId = this.opts.provider ?? "copilot";
    const persisted = this.opts.lookupBinding?.(localThreadId);
    const binding = persisted?.providerId === providerId && persisted.codexThreadId ? persisted : undefined;
    if (persisted && !binding) throw new Error("The original Copilot conversation is unavailable.");

    let entry = this.sessions.get(localThreadId);
    const transportDead = entry?.session.transport?.closed === true || entry?.session.transport?.exited === true;
    const hasLiveEntry = entry !== undefined && !transportDead && !entry.session.isStopping &&
      (entry.session.isRunning || entry.starting !== undefined);
    if (!hasLiveEntry) {
      if (!binding) throw new Error("The original Copilot conversation is unavailable.");
      entry = this.entryFor({
        prompt: "",
        threadId: localThreadId,
        turnId: "copilot-rollback",
        providerId,
        ...(opts.workspace ? { workspace: opts.workspace } : {}),
        ...(opts.runtimeMode ? { runtimeMode: opts.runtimeMode } : {}),
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.hydraPolicy !== undefined ? { hydraPolicy: opts.hydraPolicy } : {}),
      });
    }
    if (!entry) throw new Error("The original Copilot conversation is unavailable.");
    if (entry.current && !entry.current.terminal)
      throw new Error("COPILOT_BUSY: a turn is already active on this session");

    const sessionID = await this.startEntry(entry);
    if (binding && sessionID !== binding.codexThreadId)
      throw new Error("Copilot resumed a different provider session id than the persisted binding");
    const turns = opts.removedTurnCount ?? 1;
    if (!Number.isInteger(turns) || turns < 1)
      throw new Error("Copilot has no rewind point for that turn.");
    await entry.session.rollback(turns);
    // Frozen ThreadRuntime.revert stopSession(): once the rewind lands the
    // live process is torn down. The next turn resumes the same persisted
    // Copilot session id from the rewound history instead of continuing a
    // process whose in-memory state predates the rewind.
    this.sessions.delete(localThreadId);
    entry.session.stop();
    await entry.session.stopAndWait(5000).catch(() => undefined);
    return sessionID;
  }

  async dispose(): Promise<AdapterDisposeResult> {
    if (this.catalogProbe) await this.catalogProbe.catch(() => null);
    const entries = [...this.sessions.values()];
    this.sessions.clear();
    const children: ChildCleanupResult[] = this.catalogProbeChildren.splice(0);
    for (const entry of entries) {
      entry.session.stop();
      const cleanup = await entry.session.stopAndWait(5000).catch(() => undefined);
      if (cleanup) children.push(cleanup);
    }
    return { children, orphanedPending: 0 };
  }
}
