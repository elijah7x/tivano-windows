// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// ProviderAdapter bridge for Pi/omp RPC sessions, translated from Tivano for
// macOS v3.5.1 (3a5aed4f306ca57c5dbfa5cc364acc53d78a9e7b):
//   Tivano/Services/Providers/PiSession.swift
//   Tivano/Services/Providers/ExternalPiSession.swift
//   Tivano/App/Runtime/ThreadRuntime.swift
// The adapter owns per-local-thread session lifetimes; process, wire and gate
// semantics live in piRpcSession.ts.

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
  TurnContext,
} from "./provider";
import type { CodexModelOption, ProviderThreadBinding } from "../shared/types";
import type { PiUsageSnapshot } from "../shared/piUsage";
import {
  PiRpcSession,
  probeOmpModelCatalog,
  probePiModelCatalog,
  type PiSessionConfiguration,
  type PiSessionEvent,
  type PiSessionOptions,
} from "./piRpcSession";
import { PI_THINKING_LEVELS } from "./piRuntimeConfig";

export interface PiDetachedTurnOpening {
  callbacks: ProviderCallbacks;
  registerHandle(handle: ProviderTurnHandle): void;
}

export interface PiProviderOptions {
  provider: "pi" | "omp";
  label?: string;
  synthetic?: boolean;
  executable?: string;
  argsPrefix?: string[];
  environment?: Record<string, string>;
  /** Product-owned support root for launch gates; never a credential store. */
  supportDirectory?: string;
  sessionOptions?: PiSessionOptions;
  makeConfiguration?: (context: TurnContext) => Partial<Omit<PiSessionConfiguration, "provider" | "workingDirectory" | "runtimeMode" | "interactionMode" | "supportDirectory">>;
  sessionFactory?: (configuration: PiSessionConfiguration) => PiRpcSession;
  lookupBinding?: (localThreadId: string) => ProviderThreadBinding | undefined;
  bindThread?: (localThreadId: string, binding: ProviderThreadBinding) => Promise<void>;
  openDetachedTurn?: (localThreadId: string) => PiDetachedTurnOpening | undefined;
  onSessionExited?: (localThreadId: string, error?: string, replacementTurnId?: string) => void;
  /** Frozen ThreadRuntime .piUsage handling: usage is session-level, not turn-level. */
  onPiUsage?: (localThreadId: string, snapshot: PiUsageSnapshot | undefined) => void;
  /** Thread-level notices outside any live turn (notably compaction after its turn settled). */
  onThreadNotice?: (localThreadId: string, text: string, level: "info" | "warning" | "error") => void;
  /** Test seam and future cached-catalog seam; production uses the real probe. */
  probeModels?: () => Promise<CodexModelOption[]>;
}

interface SessionEntry {
  session: PiRpcSession;
  current: PiTurnBridge | undefined;
  starting: Promise<string> | undefined;
}

function seedCatalog(provider: "pi" | "omp"): CodexModelOption[] {
  return [{
    id: "default",
    name: "Default",
    detail: `The model ${provider} itself is set to`,
    efforts: [...PI_THINKING_LEVELS],
    defaultEffort: "medium",
    isDefault: true,
  }];
}

function bounded(text: string, max = 6000): string {
  return text.length <= max ? text : text.slice(-max);
}

class PiTurnBridge {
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
  toolMeta = new Map<string, { kind: "command" | "read" | "search" | "edit" | "mcp" | "web" | "agent" | "other"; title?: string }>();

  constructor(
    readonly session: PiRpcSession,
    readonly ctx: TurnContext,
    readonly cb: ProviderCallbacks,
  ) {}

  handleEvent(event: PiSessionEvent): void {
    if (this.terminal) return;
    if (this.cancelled) {
      if (event.type === "turnCompleted" || event.type === "exited") this.terminal = true;
      return;
    }
    switch (event.type) {
      case "sessionReady":
      case "commands":
        return;
      case "turnStarted":
        if (event.providerTurnID) this.cb.onTurnStarted?.(event.providerTurnID);
        return;
      case "messageDelta":
        this.cb.onChunk(++this.seq, event.text);
        return;
      case "messageCompleted":
        return;
      case "reasoningDelta": {
        this.reasoningText.set(event.id, (this.reasoningText.get(event.id) ?? "") + event.text);
        this.cb.onReasoning?.({ itemId: event.id, delta: event.text });
        return;
      }
      case "reasoningCompleted":
        this.reasoningText.set(event.id, event.text);
        this.cb.onReasoning?.({ itemId: event.id, done: true, finalText: event.text });
        return;
      case "planCompleted":
        this.cb.onPlan?.({ itemId: event.id, done: true, finalText: event.markdown });
        return;
      case "toolStarted":
        this.toolMeta.set(event.id, { kind: event.call.kind, ...(event.call.title ? { title: event.call.title } : {}) });
        this.cb.onToolActivity?.({
          itemId: event.id,
          kind: event.call.kind,
          ...(event.call.title ? { title: event.call.title } : {}),
          status: "started",
          ...(event.call.detail ? { detail: bounded(event.call.detail) } : {}),
          ...(event.call.edits?.length ? { paths: event.call.edits.map((edit) => edit.path) } : {}),
        });
        if (event.call.edits?.length) this.cb.onFileChanges?.(event.call.edits.map((edit) => edit.path));
        return;
      case "toolOutput": {
        const meta = this.toolMeta.get(event.id);
        if (!meta) return;
        this.cb.onToolActivity?.({
          itemId: event.id,
          kind: meta.kind,
          ...(meta.title ? { title: meta.title } : {}),
          status: "started",
          detail: bounded(event.text),
        });
        return;
      }
      case "toolUpdated": {
        const meta = this.toolMeta.get(event.id);
        const status = event.update.status === "running" ? "started" as const : event.update.status;
        this.cb.onToolActivity?.({
          itemId: event.id,
          kind: meta?.kind ?? "other",
          ...(meta?.title ? { title: meta.title } : {}),
          status,
          ...(event.update.output ? { detail: bounded(event.update.output) } : {}),
          ...(event.update.edits?.length ? { paths: event.update.edits.map((edit) => edit.path) } : {}),
        });
        if (event.update.edits?.length) this.cb.onFileChanges?.(event.update.edits.map((edit) => edit.path));
        if (event.update.status !== "running") this.toolMeta.delete(event.id);
        return;
      }
      case "approval": {
        const key = event.request.id;
        this.presentedApprovals.add(key);
        this.cb.onApproval({
          kind: event.request.kind === "command" ? "command" : event.request.kind === "plan" ? "plan" : "action",
          headline: event.request.kind === "plan" ? "Review this plan?" : "Allow this action?",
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
      case "requestResolved": {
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
      }
      case "todos":
        this.cb.onTodos?.(event.steps.slice(0, 50));
        return;
      case "contextUsageCleared":
        this.cb.onUsage?.({ usedTokens: 0 });
        return;
      case "usage":
        this.cb.onUsage?.({ usedTokens: event.usedTokens, ...(event.windowTokens !== undefined ? { windowTokens: event.windowTokens } : {}) });
        return;
      case "tokenSpend":
        this.cb.onTokenSpend?.(event.totalTokens);
        return;
      case "piUsage":
        this.cb.onPiUsage?.(event.snapshot);
        return;
      case "sessionCost":
        this.cb.onPiSessionCost?.(event.costUSD);
        return;
      case "usageLimit":
        this.cb.onUsageLimit?.(event.resetsAt);
        return;
      case "notice":
        this.cb.onNotice?.(event.message, event.level);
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
      this.cb.onReasoning?.({ itemId: id, done: true, finalText });
    if (status === "completed") this.cb.onDone();
    else if (status === "interrupted") this.cb.onInterrupted?.();
    else this.cb.onError(error ?? "The agent turn failed.");
  }
}

/** Pi/omp adapter. Pi is Tivano Code's upstream base; omp shares the same
 *  frozen line-framed RPC state machine with a different launcher/identity. */
export class PiProvider implements ProviderAdapter {
  readonly descriptor: ProviderDescriptor;
  private readonly sessions = new Map<string, SessionEntry>();
  private catalog: CodexModelOption[] | null;
  private catalogLive = false;
  private catalogProbe: Promise<CodexModelOption[] | null> | null = null;
  private readonly catalogProbeChildren: ChildCleanupResult[] = [];

  constructor(private readonly opts: PiProviderOptions) {
    this.catalog = seedCatalog(opts.provider);
    this.descriptor = {
      id: opts.provider,
      label: opts.label ?? (opts.provider === "omp" ? "omp" : "Pi"),
      mode: "acp",
      synthetic: opts.synthetic === true,
      acceptsImages: true,
      compact: true,
    };
  }

  isAvailable(): boolean {
    return this.opts.makeConfiguration !== undefined || this.opts.executable !== undefined;
  }

  private configurationFor(ctx: TurnContext): PiSessionConfiguration {
    const workspace = ctx.workspace?.directory;
    if (!workspace) throw new Error("WORKSPACE_NOT_CONFIGURED: Pi turns require an authorized workspace");
    const supportDirectory = this.opts.supportDirectory;
    if (!supportDirectory) throw new Error("PI_SUPPORT_DIRECTORY_NOT_CONFIGURED: no product support directory is configured");
    const supplied = this.opts.makeConfiguration?.(ctx) ?? {};
    const persisted = this.opts.lookupBinding?.(ctx.threadId);
    if (persisted?.providerId === this.opts.provider && !supplied.resumeID)
      supplied.resumeID = persisted.codexThreadId;
    const executable = supplied.executable ?? this.opts.executable;
    if (!executable) throw new Error("PI_EXECUTABLE_NOT_CONFIGURED: no executable is configured for this provider");
    return {
      ...supplied,
      provider: this.opts.provider,
      executable,
      ...(supplied.argsPrefix?.length ? { argsPrefix: supplied.argsPrefix } : this.opts.argsPrefix?.length ? { argsPrefix: this.opts.argsPrefix } : {}),
      workingDirectory: workspace,
      environment: supplied.environment ?? this.opts.environment ?? {},
      runtimeMode: ctx.runtimeMode ?? "supervised",
      interactionMode: ctx.interactionMode ?? "build",
      supportDirectory,
      ...(ctx.model ? { model: ctx.model } : {}),
      ...(ctx.effort ? { effort: ctx.effort } : {}),
      ...(ctx.appendSystemPrompt ? { appendSystemPrompt: ctx.appendSystemPrompt } : {}),
      ...(ctx.ephemeral === true ? { ephemeral: true } : {}),
    };
  }

  private entryFor(ctx: TurnContext): SessionEntry {
    const existing = this.sessions.get(ctx.threadId);
    const transportDead = existing?.session.transport?.closed === true || existing?.session.transport?.exited === true;
    if (existing && (transportDead || existing.session.isStopping || (!existing.session.isRunning && !existing.starting && !(existing.current && !existing.current.terminal)))) {
      const startOwnsExit = existing.starting !== undefined || existing.session.isStarting;
      existing.session.stop();
      this.sessions.delete(ctx.threadId);
      if (!startOwnsExit) this.opts.onSessionExited?.(ctx.threadId, undefined, ctx.turnId);
    } else if (existing) {
      return existing;
    }
    const configuration = this.configurationFor(ctx);
    const session = this.opts.sessionFactory?.(configuration) ?? new PiRpcSession(configuration, this.opts.sessionOptions ?? {});
    const created: SessionEntry = { session, current: undefined, starting: undefined };
    session.onEvent = (event) => {
      if (this.sessions.get(ctx.threadId) !== created) return;
      let exitHandledAtSessionLevel = false;
      if (event.type === "exited") {
        this.sessions.delete(ctx.threadId);
        if (!created.starting && !created.session.isStarting && this.opts.onSessionExited) {
          this.opts.onSessionExited(ctx.threadId, event.error);
          exitHandledAtSessionLevel = true;
        }
      }
      let current = created.current;
      if (current?.terminal) {
        if (created.current === current) created.current = undefined;
        current = undefined;
      }
      if (!current && event.type === "turnStarted") {
        const opened = this.opts.openDetachedTurn?.(ctx.threadId);
        if (opened) {
          current = new PiTurnBridge(created.session, ctx, opened.callbacks);
          created.current = current;
          opened.registerHandle(this.turnHandle(created, current, opened.callbacks));
        }
      }
      if (event.type === "piUsage" && this.opts.onPiUsage) {
        this.opts.onPiUsage(ctx.threadId, event.snapshot);
        return;
      }
      if (!current) return;
      if (event.type === "exited" && exitHandledAtSessionLevel) {
        current.terminal = true;
        if (created.current === current) created.current = undefined;
        return;
      }
      current.handleEvent(event);
      if (current.terminal && created.current === current) created.current = undefined;
    };
    this.sessions.set(ctx.threadId, created);
    return created;
  }

  private turnHandle(entry: SessionEntry, bridge: PiTurnBridge, callbacks: ProviderCallbacks): ProviderTurnHandle {
    return {
      cancel: () => {
        if (bridge.terminal) return;
        bridge.cancelled = true;
        entry.session.interrupt();
      },
      resume: (approved, optionId, providerKey) => {
        const key = providerKey ?? [...bridge.presentedApprovals][0];
        if (!key || !bridge.presentedApprovals.has(key)) return;
        bridge.answeringApprovals.add(key);
        entry.session.resolveApproval(key, approved ? (optionId ?? "allow") : "decline", (ok) => {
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
      },
      decline: (optionId, providerKey) => {
        const key = providerKey ?? [...bridge.presentedApprovals][0];
        if (!key || !bridge.presentedApprovals.has(key)) return;
        bridge.answeringApprovals.add(key);
        entry.session.resolveApproval(key, optionId, (ok) => {
          bridge.answeringApprovals.delete(key);
          if (ok) {
            bridge.answeredApprovals.add(key);
            bridge.presentedApprovals.delete(key);
            callbacks.onApprovalAnswerWritten?.(key);
          } else {
            bridge.presentedApprovals.delete(key);
            callbacks.onApprovalWithdrawn?.(key);
          }
        });
      },
      refreshUsage: () => entry.session.requestUsageRefresh(),
      answer: (providerKey, answers) => {
        if (!bridge.presentedQuestions.has(providerKey)) return;
        bridge.answeringQuestions.add(providerKey);
        entry.session.answerQuestion(providerKey, answers, {}, (ok) => {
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
    const bridge = new PiTurnBridge(entry.session, ctx, callbacks);
    entry.current = bridge;
    const handle = this.turnHandle(entry, bridge, callbacks);
    queueMicrotask(() => {
      void (async () => {
        try {
          if (!entry.starting) {
            const starting = entry.session.start();
            entry.starting = starting;
            try {
              await starting;
            } finally {
              if (entry.starting === starting) entry.starting = undefined;
            }
          } else {
            await entry.starting;
          }
          const sessionID = entry.session.sessionID;
          if (!sessionID) throw new Error("Pi session did not report a provider session id");
          if (this.opts.bindThread) {
            const existing = this.opts.lookupBinding?.(ctx.threadId);
            if (!existing) {
              await this.opts.bindThread(ctx.threadId, {
                providerId: this.opts.provider,
                codexThreadId: sessionID,
                cwd: ctx.workspace!.directory,
                codexHomeId: `pi:${this.opts.provider}`,
                schemaPin: "pi/1",
                cliVersion: "unknown",
                savedAt: Date.now(),
              });
            } else if (existing.providerId === this.opts.provider && existing.codexThreadId !== sessionID) {
              throw new Error("Pi session resumed a different provider session id than the persisted binding");
            }
          }
          await entry.session.send({
            text: ctx.prompt,
            ...(ctx.images?.length
              ? { images: ctx.images.map((image) => ({ mimeType: image.mimeType, data: readFileSync(image.path).toString("base64") })) }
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
    if (this.opts.probeModels) {
      const models = await this.opts.probeModels();
      this.catalog = models.map((model) => ({ ...model }));
      this.catalogLive = true;
      return this.cachedModelCatalog();
    }
    if (!this.opts.executable) return null;
    const directory = join(tmpdir(), `tivano-${this.opts.provider}-catalog`);
    mkdirSync(directory, { recursive: true });
    const probe = {
      executable: this.opts.executable,
      ...(this.opts.argsPrefix?.length ? { argsPrefix: this.opts.argsPrefix } : {}),
      workingDirectory: directory,
      environment: this.opts.environment ?? {},
    };
    const models = this.opts.provider === "omp"
      ? await probeOmpModelCatalog(probe, this.opts.sessionOptions ?? {})
      : await probePiModelCatalog(probe, this.opts.sessionOptions ?? {});
    this.catalog = models.map((model) => ({ ...model }));
    this.catalogLive = true;
    return this.cachedModelCatalog();
  }

  async modelCatalog(force = false): Promise<CodexModelOption[] | null> {
    if (!force && this.catalogLive) return this.cachedModelCatalog();
    if (!force && this.catalogProbe) return this.catalogProbe;
    this.catalogProbe = this.probeModelCatalog().finally(() => {
      this.catalogProbe = null;
    });
    return this.catalogProbe;
  }

  refreshUsage(localThreadId: string): void {
    this.sessions.get(localThreadId)?.session.requestUsageRefresh();
  }

  async compact(localThreadId: string): Promise<void> {
    const entry = this.sessions.get(localThreadId);
    if (!entry || !entry.session.isRunning) {
      const error = new Error("CODEX_NOT_RUNNING: no session is bound to this thread") as Error & { code?: string };
      error.code = "CODEX_NOT_RUNNING";
      throw error;
    }
    this.opts.onThreadNotice?.(localThreadId, "Compacting the conversation…", "info");
    try {
      await entry.session.compact();
      this.opts.onThreadNotice?.(localThreadId, "Conversation compacted", "info");
    } catch (error) {
      this.opts.onThreadNotice?.(localThreadId, (error as Error).message, "warning");
      throw error;
    }
  }

  async dispose(): Promise<AdapterDisposeResult> {
    if (this.catalogProbe) await this.catalogProbe.catch(() => null);
    const entries = [...this.sessions.values()];
    this.sessions.clear();
    const children: ChildCleanupResult[] = this.catalogProbeChildren.splice(0);
    for (const entry of entries) {
      const cleanup = await entry.session.stopAndWait(5000).catch(() => undefined);
      if (cleanup) children.push(cleanup);
    }
    return { children, orphanedPending: 0 };
  }
}
