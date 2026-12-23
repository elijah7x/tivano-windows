// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// ProviderAdapter bridge for the shared ACP session. The session/state machine
// is ported in acpSession.ts; this file only adapts its events to the Windows
// engine contract and owns per-local-thread session lifetimes. The detached
// background-turn and session-exit event boundary follows Tivano for macOS
// v3.4.0 (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/App/Runtime/ThreadRuntime.swift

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
import type { CodexModelOption, ProviderKind, ProviderThreadBinding } from "../shared/types";
import {
  AcpSession,
  type AcpSessionConfiguration,
  type AcpSessionEvent,
  type AcpSessionOptions,
} from "./acpSession";
import { namesAcpModelVariants } from "./acpModelFamilies";

export interface AcpDetachedTurnOpening {
  callbacks: ProviderCallbacks;
  registerHandle(handle: ProviderTurnHandle): void;
}

export interface AcpProviderOptions {
  provider: ProviderKind;
  label?: string;
  synthetic?: boolean;
  executable?: string;
  environment?: Record<string, string>;
  clientVersion?: string;
  /** Product-owned state root for vendor guard records (never provider credentials). */
  stateDirectory?: string;
  /** Test and production launch seam. The adapter never guesses a CLI path. */
  makeConfiguration?: (context: TurnContext) => Partial<Omit<AcpSessionConfiguration, "provider" | "workingDirectory" | "runtimeMode" | "interactionMode">>;
  sessionOptions?: AcpSessionOptions;
  /** Injected strictly by tests; production uses AcpSession. */
  sessionFactory?: (configuration: AcpSessionConfiguration) => AcpSession;
  /** Engine-owned durable binding hooks. They are the same trusted-main
   *  boundary Codex uses; the adapter never writes the store itself. */
  lookupBinding?: (localThreadId: string) => ProviderThreadBinding | undefined;
  bindThread?: (localThreadId: string, binding: ProviderThreadBinding) => Promise<void>;
  /** Frozen ThreadRuntime.openBackgroundTurn: the engine owns the turn and
   *  callback identity for work a provider starts while the user is idle. */
  openDetachedTurn?: (localThreadId: string) => AcpDetachedTurnOpening | undefined;
  /** Frozen ThreadRuntime .backgroundTasks handling: task state is thread
   *  level, so updates outside every live turn still reach the engine. */
  onBackgroundTasks?: (localThreadId: string, descriptions: readonly string[]) => void;
  /** Frozen ThreadRuntime .exited handling: a session exit is session-level,
   *  not turn-level, and decides the fate of still-running background tasks. */
  onSessionExited?: (localThreadId: string, error?: string, replacementTurnId?: string) => void;
}

interface SessionEntry {
  session: AcpSession;
  current: AcpTurnBridge | undefined;
  starting: Promise<string> | undefined;
}

function bounded(text: string, max = 6000): string {
  return text.length <= max ? text : text.slice(-max);
}

class AcpTurnBridge {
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

  constructor(
    readonly session: AcpSession,
    readonly ctx: TurnContext,
    readonly cb: ProviderCallbacks,
  ) {}

  handleEvent(event: AcpSessionEvent): void {
    if (this.terminal) return;
    if (this.cancelled) {
      // Cancellation scopes out every user-visible callback, but the dead
      // wire turn still has to retire the bridge. Otherwise a cancelled
      // detached turn would occupy the session entry forever and suppress a
      // later provider-started turn.
      if (event.type === "turnCompleted" || event.type === "exited") this.terminal = true;
      return;
    }
    switch (event.type) {
      case "turnStarted":
        // ACP ordinarily exposes no per-turn rollback identity. The frozen
        // event is turnStarted(providerTurnID: nil); a session id must not be
        // masqueraded as a turn id just because both are provider strings.
        if (event.providerTurnID) this.cb.onTurnStarted?.(event.providerTurnID);
        return;
      case "messageDelta":
        this.cb.onChunk(++this.seq, event.text);
        return;
      case "reasoningDelta": {
        this.reasoningText.set(event.id, (this.reasoningText.get(event.id) ?? "") + event.text);
        this.cb.onReasoning?.({ itemId: event.id, delta: event.text });
        return;
      }
      case "toolStarted":
        this.cb.onToolActivity?.({
          itemId: event.id,
          kind: event.call.kind,
          ...(event.call.title ? { title: event.call.title } : {}),
          status: event.call.status === "completed" ? "completed" : event.call.status === "failed" ? "failed" : "started",
          ...(event.call.detail ? { detail: bounded(event.call.detail) } : {}),
          ...(event.call.edits?.length ? { paths: event.call.edits.map((edit) => edit.path) } : {}),
        });
        if (event.call.edits?.length) this.cb.onFileChanges?.(event.call.edits.map((edit) => edit.path));
        return;
      case "toolUpdated": {
        const status = event.update.status === "completed" ? "completed" : event.update.status === "failed" ? "failed" : "started";
        this.cb.onToolActivity?.({
          itemId: event.id,
          kind: event.update.kind ?? "other",
          ...(event.update.title ? { title: event.update.title } : {}),
          status,
          ...(event.update.output ? { detail: bounded(event.update.output) } : {}),
          ...(event.update.edits?.length ? { paths: event.update.edits.map((edit) => edit.path) } : {}),
        });
        if (event.update.edits?.length) this.cb.onFileChanges?.(event.update.edits.map((edit) => edit.path));
        return;
      }
      case "todos":
        this.cb.onTodos?.(event.steps.slice(0, 50));
        return;
      case "approval": {
        const key = event.request.id;
        this.presentedApprovals.add(key);
        const options = event.request.options.map((option) => ({
          id: option.id,
          title: option.title,
          role: option.role === "decline" ? "deny" as const : "approve" as const,
          scope: option.role === "approveAlways" ? "always" as const : option.role === "decline" ? "none" as const : "once" as const,
        }));
        this.cb.onApproval({
          kind: event.request.kind === "command" ? "command" : event.request.kind === "plan" ? "plan" : "action",
          headline: event.request.kind === "plan" ? "Review this plan?" : "Allow this action?",
          title: event.request.title,
          ...(event.request.detail ? { detail: event.request.detail } : {}),
          symbol: event.request.kind === "command" ? "terminal" : "shield",
          options,
          providerKey: key,
        });
        return;
      }
      case "question": {
        this.presentedQuestions.add(event.request.id);
        this.cb.onQuestion?.({ providerKey: event.request.id, questions: event.request.questions });
        return;
      }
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
      case "models":
        return;
      case "modeChanged":
      case "commands":
      case "title":
        return;
      case "usage":
        this.cb.onUsage?.({ usedTokens: event.usedTokens, windowTokens: event.windowTokens });
        return;
      case "tokenSpend":
        this.cb.onUsage?.({ usedTokens: event.totalTokens, sessionTotalTokens: event.totalTokens });
        return;
      case "notice":
        this.cb.onNotice?.(event.message, event.level);
        return;
      case "backgroundTasks":
        this.cb.onBackgroundTasks?.(event.descriptions);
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

/**
 * ACP provider adapter. OpenCode is the first concrete binding; the same
 * adapter is parameterized by ProviderKind so other ACP vendors do not grow
 * branches in the session runtime.
 */
export class AcpProvider implements ProviderAdapter {
  readonly descriptor: ProviderDescriptor;
  private readonly sessions = new Map<string, SessionEntry>();
  private catalog: CodexModelOption[] | null = null;
  private catalogProbe: Promise<CodexModelOption[] | null> | null = null;
  private catalogProbeSession: AcpSession | null = null;
  private readonly catalogProbeChildren: ChildCleanupResult[] = [];

  constructor(private readonly opts: AcpProviderOptions) {
    this.descriptor = {
      id: opts.provider,
      label: opts.label ?? (opts.provider === "opencode" ? "OpenCode" : opts.provider),
      mode: "acp",
      synthetic: opts.synthetic === true,
    };
  }

  isAvailable(): boolean {
    return this.opts.makeConfiguration !== undefined || this.opts.executable !== undefined;
  }

  private configurationFor(ctx: TurnContext): AcpSessionConfiguration {
    const workspace = ctx.workspace?.directory;
    if (!workspace) throw new Error("WORKSPACE_NOT_CONFIGURED: ACP turns require an authorized workspace");
    const supplied: Partial<Omit<AcpSessionConfiguration, "provider" | "workingDirectory" | "runtimeMode" | "interactionMode">> =
      this.opts.makeConfiguration?.(ctx) ?? {};
    const persisted = this.opts.lookupBinding?.(ctx.threadId);
    if (persisted?.providerId === this.opts.provider && !supplied.resumeID)
      supplied.resumeID = persisted.codexThreadId;
    const executable = supplied.executable ?? this.opts.executable;
    if (!executable) throw new Error("ACP_EXECUTABLE_NOT_CONFIGURED: no executable is configured for this provider");
    const needsSessionModelCatalog = namesAcpModelVariants(this.opts.provider)
      || ["dsh", "minimaxCode", "antigravity"].includes(this.opts.provider);
    return {
      ...supplied,
      provider: this.opts.provider,
      executable,
      workingDirectory: workspace,
      environment: supplied.environment ?? this.opts.environment ?? {},
      runtimeMode: ctx.runtimeMode ?? "supervised",
      interactionMode: ctx.interactionMode ?? "build",
      ...(ctx.model ? { model: ctx.model } : {}),
      ...(needsSessionModelCatalog && this.catalog
        ? {
          modelCatalog: this.catalog.map((model) => ({
            ...model,
            efforts: [...model.efforts],
            ...(model.variants ? { variants: model.variants.map((variant) => ({ ...variant })) } : {}),
          })),
        }
        : {}),
      ...(ctx.effort ? { effort: ctx.effort } : {}),
      ...(ctx.serviceTier ? { fastMode: true } : {}),
      ...(ctx.deniesShell !== undefined ? { deniesShell: ctx.deniesShell } : {}),
      ...(ctx.additionalDirectories ? { additionalDirectories: ctx.additionalDirectories } : {}),
      ...(this.opts.clientVersion || supplied.clientVersion ? { clientVersion: supplied.clientVersion ?? this.opts.clientVersion! } : {}),
      ...(this.opts.stateDirectory || supplied.stateDirectory ? { stateDirectory: supplied.stateDirectory ?? this.opts.stateDirectory! } : {}),
    };
  }

  private entryFor(ctx: TurnContext): SessionEntry {
    const existing = this.sessions.get(ctx.threadId);
    // The frozen ACPSession releases an exited process and lets the next turn
    // construct a fresh session object. The map entry must therefore be
    // single-use after its OS transport closes or a cooperative stop begins:
    // isClosed is cleared only after the queued close event is delivered, so
    // checking transport.closed as well avoids racing a just-exited CLI.
    const transportDead = existing?.session.transport?.closed === true || existing?.session.transport?.exited === true;
    if (existing && (transportDead || existing.session.isStopping || (!existing.session.isRunning && !existing.starting && !(existing.current && !existing.current.terminal)))) {
      const startOwnsExit = existing.starting !== undefined || existing.session.isStarting;
      existing.session.stop();
      this.sessions.delete(ctx.threadId);
      // A close event can still be queued behind the user's next send. Once
      // this entry is replaced that tail is foreign by design, so settle the
      // old session's thread-level task ledger here. replacementTurnId keeps
      // the brand-new turn from being mistaken for the old session's turn.
      if (!startOwnsExit) this.opts.onSessionExited?.(ctx.threadId, undefined, ctx.turnId);
    } else if (existing) {
      return existing;
    }
    const configuration = this.configurationFor(ctx);
    const session = this.opts.sessionFactory?.(configuration) ?? new AcpSession(configuration, this.opts.sessionOptions ?? {});
    const created: SessionEntry = { session, current: undefined, starting: undefined };
    session.onEvent = (event) => {
      // Session entries are single-owner. A stopped/replaced process can still
      // emit close-tail events after the next session was admitted; those are
      // foreign to this entry and must never contaminate its live turn.
      if (this.sessions.get(ctx.threadId) !== created) return;
      if (event.type === "models") this.catalog = event.models.map((model) => ({ ...model }));
      let exitHandledAtSessionLevel = false;
      if (event.type === "exited") {
        this.sessions.delete(ctx.threadId);
        // Frozen ThreadRuntime explicitly leaves a start-time exit to the
        // pending start() failure; that path owns the more precise launch
        // error and any start-over decision. Once the session was ready the
        // exit is session-level and the engine settles turn/task state.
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
          current = new AcpTurnBridge(created.session, ctx, opened.callbacks);
          created.current = current;
          opened.registerHandle(this.turnHandle(created, current, opened.callbacks));
        }
      }
      // Background tasks belong to the thread/session rather than one turn in
      // the frozen runtime. They still settle after the user cancelled the
      // turn whose bridge used to carry them; every other post-cancel event
      // remains scoped out by the bridge.
      if (event.type === "backgroundTasks" && (!current || current.cancelled)) {
        this.opts.onBackgroundTasks?.(ctx.threadId, event.descriptions);
        return;
      }
      if (!current) return;
      // With an engine session-exit hook the process end is session-level
      // exactly as in ThreadRuntime: the engine decides the live turn's fate
      // and this per-turn callback identity is never reused to infer it.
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

  private turnHandle(entry: SessionEntry, bridge: AcpTurnBridge, callbacks: ProviderCallbacks): ProviderTurnHandle {
    return {
      cancel: () => {
        if (bridge.terminal) return;
        bridge.cancelled = true;
        void entry.session.interrupt();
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
    const bridge = new AcpTurnBridge(entry.session, ctx, callbacks);
    entry.current = bridge;
    const handle = this.turnHandle(entry, bridge, callbacks);
    queueMicrotask(() => {
      void (async () => {
        try {
          if (!entry.session.isRunning) entry.starting = undefined;
          if (!entry.starting) {
            const starting = entry.session.start(true);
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
          if (!sessionID) throw new Error("ACP session did not report a provider session id");
          if (this.opts.bindThread) {
            const existing = this.opts.lookupBinding?.(ctx.threadId);
            if (!existing) {
              await this.opts.bindThread(ctx.threadId, {
                providerId: this.opts.provider,
                codexThreadId: sessionID,
                cwd: ctx.workspace!.directory,
                codexHomeId: `acp:${this.opts.provider}`,
                schemaPin: "acp/1",
                cliVersion: "unknown",
                savedAt: Date.now(),
              });
            } else if (existing.providerId === this.opts.provider && existing.codexThreadId !== sessionID) {
              throw new Error("ACP session resumed a different provider session id than the persisted binding");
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
            fastMode: ctx.serviceTier !== undefined && ctx.serviceTier !== "",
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

  /** Frozen ACPSession.probeModels for providers whose catalog is carried in
   *  session state. The probe is a short-lived, helper-contained session in a
   *  temporary directory; no prompt is sent and no user workspace is touched. */
  private async probeModelCatalog(): Promise<CodexModelOption[] | null> {
    const probesSessionCatalog = namesAcpModelVariants(this.opts.provider)
      || ["commandcode", "dsh", "minimaxCode"].includes(this.opts.provider);
    if (!this.opts.executable || !probesSessionCatalog) return null;
    const directory = join(tmpdir(), "tivano-catalog");
    mkdirSync(directory, { recursive: true });
    const configuration: AcpSessionConfiguration = {
      provider: this.opts.provider,
      executable: this.opts.executable,
      workingDirectory: directory,
      environment: this.opts.environment ?? {},
      runtimeMode: "supervised",
      interactionMode: "build",
      ...(this.opts.clientVersion ? { clientVersion: this.opts.clientVersion } : {}),
      ...(this.opts.stateDirectory ? { stateDirectory: this.opts.stateDirectory } : {}),
    };
    const session = this.opts.sessionFactory?.(configuration) ?? new AcpSession(configuration, this.opts.sessionOptions ?? {});
    this.catalogProbeSession = session;
    let timer: NodeJS.Timeout | undefined;
    try {
      const starting = session.start(false);
      starting.catch(() => undefined);
      await Promise.race([
        starting,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`${this.opts.provider} model catalog probe timed out`)), 180_000);
        }),
      ]);
      if (this.opts.provider === "minimaxCode") await session.probeMiniMaxModelEfforts();
      else await session.probeModelEfforts();
      if (session.models.length) {
        this.catalog = session.models.map((model) => ({
          ...model,
          ...(model.variants ? { variants: model.variants.map((variant) => ({ ...variant })) } : {}),
        }));
      }
      return this.cachedModelCatalog();
    } finally {
      if (timer) clearTimeout(timer);
      const cleanup = await session.stopAndWait(5000).catch(() => undefined);
      if (cleanup?.pid !== undefined) this.catalogProbeChildren.push(cleanup);
      if (this.catalogProbeSession === session) this.catalogProbeSession = null;
    }
  }

  async modelCatalog(): Promise<CodexModelOption[] | null> {
    const cached = this.cachedModelCatalog();
    if (cached) return cached;
    this.catalogProbe ??= this.probeModelCatalog().finally(() => {
      this.catalogProbe = null;
    });
    return this.catalogProbe;
  }

  async dispose(): Promise<AdapterDisposeResult> {
    this.catalogProbeSession?.stop();
    if (this.catalogProbe) await this.catalogProbe.catch(() => null);
    const entries = [...this.sessions.values()];
    this.sessions.clear();
    const children: ChildCleanupResult[] = this.catalogProbeChildren.splice(0);
    for (const entry of entries) {
      entry.session.stop();
      const transport = entry.session.transport;
      if (transport) {
        const child = await transport.dispose();
        children.push(child.exitCode === 4
          ? {
              ...child,
              confirmed: false,
              problem: "CLEANUP_INCOMPLETE: job-helper exited 4; tree cleanup unproven",
            }
          : child);
      }
    }
    return { children, orphanedPending: 0 };
  }
}
