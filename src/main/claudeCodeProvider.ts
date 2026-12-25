// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Claude Code provider adapter, translated from Tivano for macOS v3.4.0
// (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Services/Providers/ClaudeSession.swift
//   Tivano/Services/Providers/ProviderSession.swift
// Windows adaptation: the child is the bounded StdioTransport used by the
// other process providers; real launches ride the attested job-helper spawn
// path. Session state, approval writes, stream normalization and account-home
// environment remain main-owned exactly as in the Swift session.
// Full-access auto-approval follows ClaudeSession.swift @ v3.5.1.
// Catalog probing and CLI-update freshness follow
// ClaudeSession+Catalog.swift and ProviderRegistry.swift @ v3.5.1.

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AdapterDisposeResult,
  ChildCleanupResult,
  ProviderAdapter,
  ProviderCallbacks,
  ProviderSlashCommand,
  ProviderTurnHandle,
  ToolActivity,
  TurnContext,
  WorkspaceGrant,
} from "./provider";
import type {
  ApprovalOption,
  CodexModelOption,
  ProviderThreadBinding,
} from "../shared/types";
import type { ClaudeAccountIdentity } from "../shared/providerAccounts";
import { claudeAccountIdentityMatches } from "../shared/providerAccounts";
import {
  DEFAULT_TRANSPORT_LIMITS,
  StdioTransport,
  type SpawnImpl,
  type SpawnSpec,
  type TransportLimits,
} from "./stdioTransport";
import { makeJobHelperSpawnImpl, type ProcessTreeCapability } from "./providerProcessLifecycle";
import { formatReset as formatUsageReset, matches as usageLimitMatches, resetTime as usageLimitResetTime } from "./usageLimit";
import { retargetClaudeEnvForAccount } from "./claudeRuntimeConfig";
import { externalAccountFingerprintKey } from "./externalAccountFingerprint";
import {
  arrayAt,
  boolAt,
  claudeCommandsInInitialize,
  claudeContextUsage,
  claudeDisallowedToolsArguments,
  claudeModelsInInitialize,
  claudePermissionMode,
  claudeSessionScopedPermission,
  claudeTodoSteps,
  claudeToolPresentation,
  claudeTurnSpendEvent,
  claudeWireCodec,
  isClaudeObject,
  numberAt,
  objectAt,
  stringAt,
  CLAUDE_MODEL_SEED,
  type ClaudeJson,
  type ClaudeMessage,
  type ClaudeObject,
} from "./claudeStreamJson";

export const CLAUDE_PROVIDER_ID = "claude" as const;
export const CLAUDE_STREAM_JSON_PIN = "claude-stream-json-v1";

/** v3.5.1 ClaudeSession.catalogProbeArguments: the user's own settings are
 *  read because they can name another backend, while hooks and MCP stay off
 *  and no prompt is sent. */
export const CLAUDE_CATALOG_PROBE_ARGUMENTS = [
  "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
  "--setting-sources", "user",
  "--settings", JSON.stringify({ disableAllHooks: true }),
  "--strict-mcp-config", "--no-session-persistence",
] as const;

const CLAUDE_MODEL_CATALOG_FRESH_MS = 6 * 60 * 60 * 1000;
const CLAUDE_CATALOG_PROBE_TIMEOUT_MS =
  Number(process.env.TIVANO_CLAUDE_CATALOG_TIMEOUT_MS) || 20_000;

/** v3.5.1 ClaudeSession.binaryIdentity: a native install points its link at
 *  another version and a package manager rewrites the file in place, so the
 *  resolved path plus modification time is the catalog invalidation key. */
function claudeBinaryIdentity(executable: string): string {
  try {
    const resolved = realpathSync(executable);
    const modified = statSync(resolved).mtimeMs / 1000;
    return `${resolved}|${modified}`;
  } catch {
    return `${executable}|0`;
  }
}

export class ClaudeProviderError extends Error {
  constructor(
    message: string,
    readonly code:
      | "CLAUDE_NOT_CONFIGURED"
      | "CLAUDE_REAL_UNAVAILABLE"
      | "CLAUDE_WORKSPACE_REQUIRED"
      | "CLAUDE_BUSY"
      | "CLAUDE_NOT_RUNNING"
      | "CLAUDE_PROTOCOL"
      | "CLAUDE_CONNECTION_CLOSED"
      | "CLAUDE_ACCOUNT_INVALID",
  ) {
    super(message);
    this.name = "ClaudeProviderError";
  }
}

export interface ClaudeRuntimeConfig {
  mode: "fixture" | "real" | "unconfigured" | "unsupported";
  executable?: string | undefined;
  fixtureNode?: string | undefined;
  fixtureScript?: string | undefined;
  env: Record<string, string>;
  claudeHome: string;
  claudeHomeId: string;
  cliVersion: string;
  realUnavailableReason?: string | undefined;
  treeCapability?: ProcessTreeCapability | undefined;
}

interface PendingControl {
  resolve(value: ClaudeJson): void;
  reject(err: Error): void;
  timer: NodeJS.Timeout;
}

interface PendingTool {
  name: string;
  input: ClaudeObject;
  suggestions?: ClaudeJson;
  kind: "approval" | "question";
}

interface TextBlock {
  id: string;
  text: string;
  order: number;
  complete: boolean;
}

interface StreamState {
  currentMessageId?: string | undefined;
  blockIds: Map<number, string>;
  openText: Map<string, string[]>;
  openThinking: Map<string, string[]>;
  textBlocks: Map<string, TextBlock>;
  textOrder: string[];
  nextOrder: number;
}

interface TurnRun {
  context: TurnContext;
  cb: ProviderCallbacks;
  seq: number;
  terminal: boolean;
  cancelled: boolean;
  interruptRequested: boolean;
}

function bounded(text: string | undefined, max = 16_000): string | undefined {
  if (!text) return undefined;
  return text.length > max ? text.slice(0, max) : text;
}

function lastLines(text: string, maxLines = 8, maxChars = 2000): string | undefined {
  const lines = text.trim().split(/\r?\n/).filter(Boolean).slice(-maxLines);
  const out = lines.join("\n");
  return out ? bounded(out, maxChars) : undefined;
}

function comparableHome(path: string): string {
  return path.replace(/[\\/]+/g, "/").replace(/\/+$/, "").toLowerCase();
}

function emptyStream(): StreamState {
  return {
    blockIds: new Map(),
    openText: new Map(),
    openThinking: new Map(),
    textBlocks: new Map(),
    textOrder: [],
    nextOrder: 0,
  };
}

function textOutput(content: ClaudeJson | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((part) => {
    if (typeof part === "string") return [part];
    return stringAt(part, "type") === "text" && stringAt(part, "text") ? [stringAt(part, "text")!] : [];
  }).join("\n");
}

/** One durable Claude stream-json child. The provider owns this object; the
 *  engine only ever sees normalized turn callbacks. */
class ClaudeSession {
  private transport: StdioTransport<ClaudeMessage> | null = null;
  private controlCounter = 0;
  private readonly pendingControl = new Map<string, PendingControl>();
  private readonly pendingTools = new Map<string, PendingTool>();
  private readonly ticketOrder: string[] = [];
  private presentedTicket: string | null = null;
  private sessionId: string | null = null;
  private started = false;
  private starting: Promise<void> | null = null;
  private stopping = false;
  private closed = true;
  private launchError: string | null = null;
  private turnActive = false;
  private run: TurnRun | null = null;
  private mainStream = emptyStream();
  private readonly toolNames = new Map<string, string>();
  private readonly emittedTools = new Set<string>();
  private permissionMode = "acceptEdits";
  private permissionModeConfirmed = false;
  private model: string | undefined;
  private runtimeMode: TurnContext["runtimeMode"];
  private cumulativeSpend = 0;
  private lastContextUsed = 0;
  private lastContextWindow: number | undefined;
  private contextRevision = 0;
  private backgroundTasks: { id: string; description: string }[] = [];
  private compactWaiters: { resolve(): void; reject(err: Error): void }[] = [];
  private launchHome: string | undefined;
  private launchAccount: ClaudeLaunchAccount | undefined;
  private launchExternalAccountKey: string | undefined;
  private accountProcessId: string | undefined;
  private persistedSessionId: string | undefined;
  private sessionInitSeen = false;
  private sessionMessageSent = false;
  private readonly bindingWrites = new Set<string>();

  constructor(
    readonly localThreadId: string,
    private readonly provider: ClaudeCodeProvider,
    private readonly workspace: WorkspaceGrant,
    private readonly ephemeral: boolean,
  ) {}

  get hasLiveSession(): boolean {
    return this.transport !== null && !this.closed && !this.stopping;
  }

  begin(context: TurnContext, cb: ProviderCallbacks): ProviderTurnHandle {
    if (this.run && !this.run.terminal)
      throw new ClaudeProviderError("CLAUDE_BUSY: a turn is already active on this session", "CLAUDE_BUSY");
    const run: TurnRun = { context, cb, seq: 0, terminal: false, cancelled: false, interruptRequested: false };
    this.run = run;
    const handle: ProviderTurnHandle = {
      cancel: () => { void this.interrupt(run); },
      resume: (approved, optionId, providerKey) => {
        const id = optionId ?? (approved ? "allow" : "deny");
        this.resolveApproval(providerKey ?? this.presentedTicket ?? "", id);
      },
      decline: (optionId) => this.resolveApproval(this.presentedTicket ?? "", optionId),
      answer: (providerKey, answers) => this.answerQuestion(providerKey, answers),
    };
    queueMicrotask(() => { void this.prepareAndSend(run); });
    return handle;
  }

  private nextSeq(run: TurnRun): number {
    run.seq += 1;
    return run.seq;
  }

  private emitComposition(run: TurnRun): void {
    if (run.terminal) return;
    const text = this.mainStream.textOrder
      .map((id) => this.mainStream.textBlocks.get(id)?.text ?? "")
      .join("");
    if (!text) return;
    const seq = this.nextSeq(run);
    if (run.cb.onMessageText) run.cb.onMessageText(seq, bounded(text, 256_000) ?? "");
    else run.cb.onChunk(seq, bounded(text, 256_000) ?? "");
  }

  private emitReasoning(run: TurnRun, itemId: string, delta?: string, done?: boolean, finalText?: string): void {
    if (run.terminal) return;
    run.cb.onReasoning?.({ itemId, ...(delta ? { delta } : {}), ...(done ? { done } : {}), ...(finalText !== undefined ? { finalText } : {}) });
  }

  private emitTool(run: TurnRun, activity: ToolActivity): void {
    if (!run.terminal) run.cb.onToolActivity?.(activity);
  }

  private notice(run: TurnRun | null, text: string, level: "info" | "warning" | "error" = "info"): void {
    if (run && !run.terminal) run.cb.onNotice?.(bounded(text, 1000) ?? "", level);
    else this.provider.noticeThread(this.localThreadId, bounded(text, 1000) ?? "", level);
  }

  private terminal(run: TurnRun, kind: "done" | "error" | "interrupted", message?: string): void {
    if (run.terminal) return;
    run.terminal = true;
    this.turnActive = false;
    this.withdrawAllTickets(run);
    if (kind === "done") run.cb.onDone();
    else if (kind === "interrupted") run.cb.onInterrupted?.();
    else run.cb.onError(bounded(message ?? "Claude Code stopped before finishing.", 2000) ?? "Claude Code stopped before finishing.");
    if (this.run === run) this.run = null;
  }

  /** Frozen ClaudeSession.validateAccountIdentity. Managed homes must still
   *  be the exact account+organization the chat was bound to before any user
   *  content reaches the CLI; the default CLI-owned login is deliberately not
   *  rebound by Tivano. */
  private async validateAccountIdentity(): Promise<void> {
    if (this.provider.config.mode !== "real") return;
    const account = this.launchAccount;
    if (!account) {
      throw new ClaudeProviderError(
        "This chat's Claude account is unavailable. Restore the account to continue.",
        "CLAUDE_ACCOUNT_INVALID",
      );
    }
    if (account.isDefault) return;
    const expected = account.identity;
    if (!expected) {
      throw new ClaudeProviderError(
        "This chat's Claude account is unavailable. Restore the account to continue.",
        "CLAUDE_ACCOUNT_INVALID",
      );
    }
    let actual: ClaudeAccountIdentity | undefined;
    try {
      actual = await this.provider.validateClaudeAccount(account.id, expected, this.workspace.directory);
    } catch (error) {
      throw new ClaudeProviderError(
        error instanceof Error ? error.message : "The Claude account operation failed. Try again or sign in with Claude.",
        "CLAUDE_ACCOUNT_INVALID",
      );
    }
    if (!actual || !claudeAccountIdentityMatches(expected, actual)) {
      throw new ClaudeProviderError(
        "The Claude account or organization changed. Restore the original login to continue this chat.",
        "CLAUDE_ACCOUNT_INVALID",
      );
    }
    this.launchAccount = { ...account, identity: actual };
  }

  private async prepareAndSend(run: TurnRun): Promise<void> {
    try {
      await this.ensureStarted(run.context);
      if (run.cancelled || run.terminal) return;
      await this.validateAccountIdentity();
      if (run.cancelled || run.terminal) return;
      const mode = claudePermissionMode(run.context.runtimeMode, run.context.interactionMode);
      if (mode !== this.permissionMode || !this.permissionModeConfirmed) {
        this.permissionModeConfirmed = false;
        await this.control({ subtype: "set_permission_mode", mode });
        if (run.cancelled || run.terminal) return;
        this.permissionMode = mode;
        this.permissionModeConfirmed = true;
      }
      this.runtimeMode = run.context.runtimeMode;
      const selectedModel = run.context.model ?? "default";
      if (selectedModel !== (this.model ?? "default")) {
        const wire = selectedModel === "default" ? null : selectedModel;
        try {
          await this.control({ subtype: "set_model", model: wire });
          this.model = selectedModel;
          run.cb.onModelReport?.(selectedModel, run.context.effort ?? null);
        } catch {
          // Frozen ClaudeSession deliberately keeps the prior model when the
          // best-effort set_model control is rejected.
        }
      }
      if (run.cancelled || run.terminal) return;
      // Frozen Attachment.base64Images: unreadable image copies are omitted,
      // never silently converted into path references. Windows does not have
      // SwiftUI/ImageIO downscaling here, so the adapter accepts only the
      // bounded raster copies the attachment store already admits.
      const images = (run.context.images ?? []).flatMap((image) => {
        try {
          const st = statSync(image.path);
          if (!st.isFile() || st.size <= 0 || st.size > 8 * 1024 * 1024) return [];
          return [{
            type: "image",
            source: {
              type: "base64",
              media_type: image.mimeType,
              data: readFileSync(image.path).toString("base64"),
            },
          } satisfies ClaudeObject];
        } catch {
          return [];
        }
      });
      this.writeUserMessage(run, [...images, { type: "text", text: run.context.prompt }]);
    } catch (err) {
      if (run.cancelled) this.terminal(run, "interrupted");
      else this.terminal(run, "error", (err as Error).message);
      if (err instanceof ClaudeProviderError && err.code === "CLAUDE_ACCOUNT_INVALID") {
        this.stopping = true;
        void this.transport?.dispose();
      }
    }
  }

  private async restartForExternalAccountChange(): Promise<void> {
    const old = this.transport;
    this.transport = null;
    this.stopping = true;
    this.started = false;
    this.closed = true;
    this.releaseAccountProcess();
    this.launchExternalAccountKey = undefined;
    if (old) await old.dispose();
    this.stopping = false;
  }

  private async ensureStarted(context: TurnContext): Promise<void> {
    if (this.provider.config.mode === "real" && this.hasLiveSession && this.started) {
      const currentKey = externalAccountFingerprintKey("claude", this.provider.claudeHomeForLaunch());
      if (currentKey !== this.launchExternalAccountKey)
        await this.restartForExternalAccountChange();
    }
    if (this.hasLiveSession && this.started) return;
    if (this.starting) return this.starting;
    this.starting = this.startProcess(context).finally(() => { this.starting = null; });
    return this.starting;
  }

  private bindingForLaunch(): ProviderThreadBinding | undefined {
    if (this.ephemeral) return undefined;
    const binding = this.provider.lookupBinding(this.localThreadId);
    if (binding?.providerId !== CLAUDE_PROVIDER_ID || binding.schemaPin !== CLAUDE_STREAM_JSON_PIN) return undefined;
    if (this.provider.config.mode !== "real") return binding;
    // v3.5.1 external-account ownership: a managed/legacy account home can
    // never retarget a launch. Within the current default CLI home the
    // fingerprint restarts live sessions after a login change; it does not
    // pre-refuse a persisted resume, so pre-migration rows remain resumable.
    const home = this.provider.claudeHomeForLaunch();
    if (comparableHome(binding.codexHomeId) !== comparableHome(home)) return undefined;
    return binding;
  }

  /** Resolve the launch account exactly once per process. A resumed binding
   *  keeps its original home/account even when the user has since selected a
   *  different active Claude account. */
  private accountForLaunch(binding: ProviderThreadBinding | undefined): ClaudeLaunchAccount | undefined {
    if (binding) {
      const home = binding.codexHomeId;
      const id = binding.claudeAccountId ?? this.provider.accountIdForHome(home);
      if (!id) return undefined;
      return {
        id,
        home,
        isDefault: binding.claudeUsesDefaultAccount === true,
        ...(binding.claudeIdentity ? { identity: { ...binding.claudeIdentity } } : {}),
      };
    }
    const active = this.provider.claudeAccountForLaunch();
    if (active) return { ...active, ...(active.identity ? { identity: { ...active.identity } } : {}) };
    const home = this.provider.claudeHomeForLaunch();
    const id = this.provider.accountIdForHome(home);
    return id
      ? { id, home, isDefault: comparableHome(home) === comparableHome(this.provider.config.claudeHome) }
      : undefined;
  }

  private buildSpec(context: TurnContext, cwd: string): SpawnSpec {
    const binding = this.bindingForLaunch();
    this.persistedSessionId = binding?.codexThreadId;
    this.sessionInitSeen = false;
    this.sessionMessageSent = false;
    this.launchAccount = this.accountForLaunch(binding);
    this.launchHome = this.launchAccount?.home ?? this.provider.claudeHomeForLaunch();
    const cfg = this.provider.config;
    this.launchExternalAccountKey = cfg.mode === "real"
      ? externalAccountFingerprintKey("claude", this.launchHome)
      : undefined;
    if (this.provider.makeSpec) return this.provider.makeSpec(cwd, context, binding);
    const id = binding?.codexThreadId ?? randomUUID().toLowerCase();
    const mode = claudePermissionMode(context.runtimeMode, context.interactionMode);
    this.permissionMode = mode;
    const args = [
      "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--include-partial-messages", "--permission-prompt-tool", "stdio",
      "--setting-sources", "user,project,local",
      "--allow-dangerously-skip-permissions", "--permission-mode", mode,
    ];
    const model = context.model;
    if (model && model !== "default") args.push("--model", model);
    if (context.effort) args.push("--effort", context.effort);
    if (context.serviceTier === "fast" || context.serviceTier === "priority")
      args.push("--settings", JSON.stringify({ fastMode: true }));
    const prompts: string[] = [];
    if (context.hydraPolicy?.trim()) prompts.push(context.hydraPolicy.trim());
    if (context.appendSystemPrompt?.trim()) prompts.push(context.appendSystemPrompt.trim());
    if (prompts.length) args.push("--append-system-prompt", prompts.join("\n\n"));
    const seen = new Set([cwd]);
    for (const directory of context.additionalDirectories ?? []) {
      if (!directory || seen.has(directory)) continue;
      seen.add(directory);
      args.push("--add-dir", directory);
    }
    const disallowed: string[] = [];
    if (context.hydraPolicy?.trim()) disallowed.push("Agent", "Task");
    if (context.deniesShell) {
      for (const tool of ["Bash", "BashOutput", "KillShell", "Agent", "Task"])
        if (!disallowed.includes(tool)) disallowed.push(tool);
    }
    args.push(...claudeDisallowedToolsArguments(disallowed));
    if (this.ephemeral || context.ephemeral) args.push("--no-session-persistence");
    if (binding) args.push("--resume", binding.codexThreadId);
    else args.push("--session-id", id);
    this.sessionId = id;
    const home = this.launchHome ?? this.provider.claudeHomeForLaunch();
    const managed = this.launchAccount
      ? !this.launchAccount.isDefault
      : comparableHome(home) !== comparableHome(cfg.claudeHome);
    const env = cfg.mode === "real"
      ? retargetClaudeEnvForAccount(cfg.env, home, managed)
      : { ...cfg.env, CLAUDE_CONFIG_DIR: home };
    if (cfg.mode === "fixture")
      return { executable: cfg.fixtureNode!, args: [cfg.fixtureScript!, ...args], cwd, env };
    return { executable: cfg.executable!, args, cwd, env };
  }

  private async startProcess(context: TurnContext): Promise<void> {
    this.provider.assertCanLaunch();
    let cwd: string;
    try {
      cwd = realpathSync(this.workspace.directory);
    } catch {
      throw new ClaudeProviderError(
        "CLAUDE_WORKSPACE_REQUIRED: workspace directory cannot be resolved",
        "CLAUDE_WORKSPACE_REQUIRED",
      );
    }
    const spec = this.buildSpec(context, cwd);
    // The frozen session proves the managed account before the CLI process is
    // even started; prepareAndSend repeats the cheap cached probe before every
    // user write because the account can change outside Tivano between turns.
    await this.validateAccountIdentity();
    const accountId = this.launchAccount?.id
      ?? (this.launchHome ? this.provider.accountIdForHome(this.launchHome) : undefined);
    if (accountId) {
      if (this.provider.beginAccountProcess(accountId) === false) {
        throw new ClaudeProviderError(
          "CLAUDE_BUSY: This account is busy. Wait for its sessions and account checks to finish.",
          "CLAUDE_BUSY",
        );
      }
      this.accountProcessId = accountId;
    }
    this.closed = false;
    this.stopping = false;
    this.launchError = null;
    const limits = {
      ...DEFAULT_TRANSPORT_LIMITS,
      // Frozen sessions resize large photos before the wire. Windows keeps a
      // bounded original raster instead; 32 MiB is the same outer input-queue
      // budget the frozen provider sessions enforce, never an unbounded pipe.
      frameBytes: 32 * 1024 * 1024,
      stdinQueueBytes: 32 * 1024 * 1024,
      ...this.provider.transportLimits,
    };
    let transport: StdioTransport<ClaudeMessage> | null = null;
    try {
      transport = new StdioTransport<ClaudeMessage>(
        spec,
        limits,
        {
          onFrame: (message) => {
            if (this.transport === transport) this.handleMessage(message);
          },
          onProtocolError: (err) => {
            if (this.transport === transport) {
              this.launchError = err.message;
              void transport?.dispose();
            }
          },
          onExit: () => {},
          onClose: () => {
            if (this.transport === transport) this.didClose();
          },
          onSpawnError: (err) => {
            if (this.transport === transport) this.launchError = err.message;
          },
        },
        this.provider.spawnImplForMode(),
        claudeWireCodec({ maxFrameBytes: limits.frameBytes }),
      );
      this.transport = transport;
      transport.start();
      if (!transport.hasChild && this.launchError)
        throw new ClaudeProviderError(this.launchError, "CLAUDE_CONNECTION_CLOSED");
      const initialization = await this.control({ subtype: "initialize", hooks: null });
      this.started = true;
      const models = claudeModelsInInitialize(initialization);
      if (models.length) this.provider.receiveModelCatalog(models);
      const commands = claudeCommandsInInitialize(initialization);
      if (commands.length) this.provider.receiveCommandCatalog(cwd, commands);
      this.invalidateContextUsage();
      void this.refreshContextUsage();
    } catch (error) {
      if (this.transport === transport) this.transport = null;
      if (transport) void transport.dispose();
      this.releaseAccountProcess();
      throw error;
    }
  }

  private control(request: ClaudeObject): Promise<ClaudeJson> {
    const transport = this.transport;
    if (!transport || this.closed || this.stopping)
      return Promise.reject(new ClaudeProviderError(this.launchError ?? "Claude Code exited.", "CLAUDE_CONNECTION_CLOSED"));
    this.controlCounter += 1;
    const requestId = `tivano-${this.controlCounter}`;
    return new Promise<ClaudeJson>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingControl.delete(requestId))
          reject(new ClaudeProviderError("Claude Code rejected the request.", "CLAUDE_PROTOCOL"));
      }, request.subtype === "interrupt" ? 10_000 : 30_000);
      this.pendingControl.set(requestId, { resolve, reject, timer });
      const admitted = transport.send(
        { type: "control_request", request_id: requestId, request },
        (err) => {
          if (!err) return;
          const pending = this.pendingControl.get(requestId);
          if (!pending) return;
          clearTimeout(pending.timer);
          this.pendingControl.delete(requestId);
          pending.reject(new ClaudeProviderError(err.message, "CLAUDE_CONNECTION_CLOSED"));
        },
      );
      if (!admitted) {
        const pending = this.pendingControl.get(requestId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingControl.delete(requestId);
          pending.reject(new ClaudeProviderError("Claude Code exited.", "CLAUDE_CONNECTION_CLOSED"));
        }
      }
    });
  }

  private writeUserMessage(run: TurnRun, content: ClaudeJson): void {
    if (!this.transport || this.closed || this.stopping) {
      this.terminal(run, "error", this.launchError ?? "Claude Code exited.");
      return;
    }
    this.invalidateContextUsage();
    run.interruptRequested = false;
    this.mainStream = emptyStream();
    this.emittedTools.clear();
    const admitted = this.transport.send({
      type: "user",
      session_id: "",
      message: { role: "user", content },
      parent_tool_use_id: null,
    });
    if (!admitted) {
      this.terminal(run, "error", "Claude Code stopped before finishing.");
      return;
    }
    this.turnActive = true;
    this.sessionMessageSent = true;
    if (this.sessionInitSeen) this.bindSessionId(run, this.sessionId);
  }

  private async interrupt(run: TurnRun): Promise<void> {
    if (run.terminal) return;
    run.cancelled = true;
    run.interruptRequested = true;
    if (!this.turnActive) {
      this.terminal(run, "interrupted");
      return;
    }
    for (const [requestId] of this.pendingTools) {
      this.sendToolResponse(requestId, { behavior: "deny", message: "The user stopped the turn.", interrupt: true }, () => {});
      this.withdrawTicket(run, requestId);
    }
    this.pendingTools.clear();
    try { await this.control({ subtype: "interrupt" }); } catch { /* terminal result or close reports the outcome */ }
  }

  private sendToolResponse(requestId: string, response: ClaudeJson, done: (written: boolean) => void): void {
    const transport = this.transport;
    if (!transport || this.closed || this.stopping) {
      done(false);
      return;
    }
    const admitted = transport.send({
      type: "control_response",
      response: { subtype: "success", request_id: requestId, response },
    }, (err) => done(!err));
    if (!admitted) done(false);
  }

  private resolveApproval(requestId: string, optionId: string): void {
    const run = this.run;
    const pending = this.pendingTools.get(requestId);
    if (!run || !pending || pending.kind !== "approval" || requestId !== this.presentedTicket) return;
    const allow = optionId === "allow" || optionId === "always";
    let response: ClaudeObject;
    if (allow) {
      response = { behavior: "allow", updatedInput: pending.input };
      if (optionId === "always" && Array.isArray(pending.suggestions))
        response.updatedPermissions = pending.suggestions.map(claudeSessionScopedPermission);
    } else {
      response = {
        behavior: "deny",
        message: pending.name === "ExitPlanMode"
          ? "The user wants to keep planning. Wait for their feedback before changing anything."
          : "The user declined this action.",
      };
    }
    this.sendToolResponse(requestId, response, (written) => {
      if (!written) {
        this.withdrawTicket(run, requestId);
        return;
      }
      this.pendingTools.delete(requestId);
      this.completeTicket(run, requestId, "approval");
      if (allow && pending.name === "ExitPlanMode") {
        const mode = claudePermissionMode(this.runtimeMode, "build");
        this.permissionModeConfirmed = false;
        void this.control({ subtype: "set_permission_mode", mode }).then(() => {
          this.permissionMode = mode;
          this.permissionModeConfirmed = true;
        }).catch((err) => this.notice(run, (err as Error).message, "warning"));
      }
    });
  }

  private answerQuestion(requestId: string, answers: Record<string, string[]>): void {
    const run = this.run;
    const pending = this.pendingTools.get(requestId);
    if (!run || !pending || pending.kind !== "question" || requestId !== this.presentedTicket) return;
    const input: ClaudeObject = { ...pending.input };
    const mapped: ClaudeObject = {};
    for (const [question, values] of Object.entries(answers))
      mapped[question] = values.join(", ");
    input.answers = mapped;
    this.sendToolResponse(requestId, { behavior: "allow", updatedInput: input }, (written) => {
      if (!written) {
        this.withdrawTicket(run, requestId);
        return;
      }
      this.pendingTools.delete(requestId);
      this.completeTicket(run, requestId, "question");
    });
  }

  private queueTicket(run: TurnRun, requestId: string, pending: PendingTool): void {
    this.pendingTools.set(requestId, pending);
    if (!this.ticketOrder.includes(requestId)) this.ticketOrder.push(requestId);
    this.presentNextTicket(run);
  }

  private presentNextTicket(run: TurnRun): void {
    if (run.terminal || this.presentedTicket) return;
    const requestId = this.ticketOrder[0];
    if (!requestId) return;
    const pending = this.pendingTools.get(requestId);
    if (!pending) {
      this.ticketOrder.shift();
      this.presentNextTicket(run);
      return;
    }
    this.presentedTicket = requestId;
    if (pending.kind === "question") {
      const questions = arrayAt(pending.input, "questions").flatMap((question) => {
        const prompt = stringAt(question, "question");
        if (!prompt) return [];
        return [{
          id: prompt,
          header: stringAt(question, "header") ?? "",
          prompt,
          choices: arrayAt(question, "options").flatMap((option) => {
            const label = stringAt(option, "label");
            const detail = stringAt(option, "description");
            return label ? [{ label, ...(detail ? { detail } : {}) }] : [];
          }),
          allowsMultiple: boolAt(question, "multiSelect") === true,
          allowsOther: true,
          isSecret: false,
        }];
      });
      run.cb.onQuestion?.({ providerKey: requestId, questions });
      return;
    }
    const input = pending.input;
    const presentation = claudeToolPresentation(pending.name, input, this.workspace.directory, false)
      ?? { kind: "other" as const, title: pending.name };
    const isPlan = pending.name === "ExitPlanMode";
    const options: ApprovalOption[] = isPlan
      ? [
          { id: "deny", title: "Keep planning", role: "deny", scope: "none" },
          { id: "allow", title: "Implement plan", role: "approve", scope: "once" },
        ]
      : [
          { id: "deny", title: "Decline", role: "deny", scope: "none" },
          ...(Array.isArray(pending.suggestions) && pending.suggestions.length
            ? [{ id: "always", title: "Approve for session", role: "approve" as const, scope: "session" as const }]
            : []),
          { id: "allow", title: "Approve", role: "approve", scope: "once" },
        ];
    run.cb.onApproval({
      kind: isPlan ? "plan" : presentation.kind === "command" ? "command" : "action",
      headline: isPlan ? "Implement this plan" : "Claude Code requests approval",
      title: bounded(presentation.title, 1000) ?? pending.name,
      ...(pending.name === "Bash" && stringAt(input, "description")
        ? { detail: bounded(stringAt(input, "description"), 4000) ?? "" }
        : presentation.detail ? { detail: bounded(presentation.detail, 4000) ?? "" } : {}),
      symbol: "exclamationmark.shield",
      options,
      providerKey: requestId,
    });
  }

  private completeTicket(run: TurnRun, requestId: string, kind: "approval" | "question"): void {
    const index = this.ticketOrder.indexOf(requestId);
    if (index >= 0) this.ticketOrder.splice(index, 1);
    if (this.presentedTicket === requestId) this.presentedTicket = null;
    if (kind === "approval") run.cb.onApprovalAnswerWritten?.(requestId);
    else run.cb.onQuestionAnswered?.(requestId);
    this.presentNextTicket(run);
  }

  private withdrawTicket(run: TurnRun, requestId: string): void {
    const pending = this.pendingTools.get(requestId);
    this.pendingTools.delete(requestId);
    const index = this.ticketOrder.indexOf(requestId);
    if (index >= 0) this.ticketOrder.splice(index, 1);
    const wasPresented = this.presentedTicket === requestId;
    if (wasPresented) this.presentedTicket = null;
    if (wasPresented && !run.terminal) {
      if (pending?.kind === "question") run.cb.onQuestionWithdrawn?.(requestId);
      else run.cb.onApprovalWithdrawn?.(requestId);
    }
    this.presentNextTicket(run);
  }

  private withdrawAllTickets(run: TurnRun): void {
    for (const requestId of [...this.ticketOrder]) this.withdrawTicket(run, requestId);
  }

  private invalidateContextUsage(): void {
    this.contextRevision += 1;
  }

  private async refreshContextUsage(): Promise<void> {
    const revision = this.contextRevision;
    const run = this.run;
    if (!run || this.turnActive) return;
    try {
      const report = await this.control({ subtype: "get_context_usage" });
      if (this.contextRevision !== revision || this.turnActive || this.closed || this.stopping) return;
      const usage = claudeContextUsage(report);
      if (!usage || run.terminal) return;
      this.lastContextUsed = usage.usedTokens;
      this.lastContextWindow = usage.windowTokens;
      run.cb.onUsage?.({
        usedTokens: usage.usedTokens,
        windowTokens: usage.windowTokens,
        sessionTotalTokens: this.cumulativeSpend,
      });
    } catch {
      // Context occupancy is best-effort and independent of turn spend.
    }
  }

  private handleMessage(message: ClaudeMessage): void {
    const type = stringAt(message, "type");
    const run = this.run;
    if ((type === "stream_event" || type === "assistant") && this.started && !this.turnActive && run && !run.terminal) {
      // Claude Code can answer a background-task notification with a turn of
      // its own; it belongs to the open provider session, not a new local turn.
      this.turnActive = true;
    }
    switch (type) {
      case "control_response": {
        const response = objectAt(message, "response");
        const requestId = stringAt(response, "request_id");
        if (!requestId) return;
        const pending = this.pendingControl.get(requestId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pendingControl.delete(requestId);
        const subtype = stringAt(response, "subtype");
        if (subtype === "success") pending.resolve(response?.response ?? null);
        else pending.reject(new ClaudeProviderError(stringAt(response, "error") ?? "Claude Code rejected the request.", "CLAUDE_PROTOCOL"));
        return;
      }
      case "control_request":
        if (run) this.handleControlRequest(run, message);
        return;
      case "control_cancel_request": {
        const requestId = stringAt(message, "request_id");
        if (requestId && run) this.withdrawTicket(run, requestId);
        return;
      }
      case "system":
        if (run) this.handleSystem(run, message);
        return;
      case "stream_event":
        if (run && stringAt(message, "parent_tool_use_id") == null)
          this.handleStreamEvent(run, objectAt(message, "event") ?? {});
        return;
      case "assistant":
        if (run && stringAt(message, "parent_tool_use_id") == null)
          this.handleAssistant(run, message);
        return;
      case "user":
        if (run) this.handleToolResults(run, message);
        return;
      case "result":
        if (run) this.handleResult(run, message);
        else this.handleCompactResult(message);
        return;
      case "rate_limit_event": {
        const info = objectAt(message, "rate_limit_info");
        if (stringAt(info, "status") === "rejected" && run) {
          const rawReset = numberAt(info, "resetsAt") ?? numberAt(info, "resetsAtSeconds");
          const resetsAt = rawReset !== undefined && Number.isFinite(rawReset)
            ? rawReset > 1e11 ? rawReset : rawReset * 1000
            : undefined;
          this.notice(
            run,
            resetsAt !== undefined
              ? `Claude Code hit a usage limit. It resets at ${formatUsageReset(resetsAt)}.`
              : "Claude Code hit a usage limit.",
            "warning",
          );
          run.cb.onUsageLimit?.(resetsAt);
        }
        return;
      }
      default:
        return;
    }
  }

  private bindSessionId(run: TurnRun | null, id: string | null): void {
    if (!id || this.ephemeral || run?.context.ephemeral === true) return;
    if (this.persistedSessionId === id || this.bindingWrites.has(id)) return;
    this.bindingWrites.add(id);
    void this.provider.bindThread(this.localThreadId, {
      providerId: CLAUDE_PROVIDER_ID,
      codexThreadId: id,
      cwd: this.workspace.directory,
      codexHomeId: this.launchHome ?? this.provider.claudeHomeForLaunch(),
      ...(this.launchExternalAccountKey !== undefined ? { externalAccountKey: this.launchExternalAccountKey } : {}),
      ...(this.launchAccount ? { claudeAccountId: this.launchAccount.id } : {}),
      ...(this.launchAccount ? { claudeUsesDefaultAccount: this.launchAccount.isDefault } : {}),
      ...(this.launchAccount?.identity ? { claudeIdentity: { ...this.launchAccount.identity } } : {}),
      schemaPin: CLAUDE_STREAM_JSON_PIN,
      cliVersion: this.provider.config.cliVersion,
      savedAt: Date.now(),
    }).then(() => {
      this.persistedSessionId = id;
    }).catch((err) => {
      this.notice(run, (err as Error).message, "warning");
    }).finally(() => {
      this.bindingWrites.delete(id);
    });
  }

  private handleSystem(run: TurnRun, message: ClaudeMessage): void {
    switch (stringAt(message, "subtype")) {
      case "init": {
        const id = stringAt(message, "session_id");
        if (!id) return;
        this.sessionInitSeen = true;
        if (id !== this.sessionId) this.sessionId = id;
        if (this.sessionMessageSent || this.persistedSessionId !== undefined) this.bindSessionId(run, id);
        return;
      }
      case "compact_boundary":
        this.invalidateContextUsage();
        this.notice(run, "Context compacted.");
        return;
      case "task_started": {
        if (boolAt(message, "skip_transcript") === true) return;
        const taskId = stringAt(message, "task_id");
        if (!taskId) return;
        const isAgent = stringAt(message, "subagent_type") !== undefined || stringAt(message, "task_type") === "local_agent";
        if (!isAgent) {
          this.backgroundTasks.push({ id: taskId, description: stringAt(message, "description") ?? "a background command" });
          run.cb.onBackgroundTasks?.(this.backgroundTasks.map((task) => task.description));
        }
        return;
      }
      case "task_notification": {
        const taskId = stringAt(message, "task_id");
        if (!taskId) return;
        const before = this.backgroundTasks.length;
        this.backgroundTasks = this.backgroundTasks.filter((task) => task.id !== taskId);
        if (before !== this.backgroundTasks.length)
          run.cb.onBackgroundTasks?.(this.backgroundTasks.map((task) => task.description));
        return;
      }
      default:
        return;
    }
  }

  private handleStreamEvent(run: TurnRun, event: ClaudeObject): void {
    const stream = this.mainStream;
    switch (stringAt(event, "type")) {
      case "message_start":
        stream.currentMessageId = stringAt(objectAt(event, "message"), "id") ?? randomUUID();
        stream.blockIds.clear();
        return;
      case "content_block_start": {
        const index = numberAt(event, "index");
        const block = objectAt(event, "content_block");
        if (index === undefined || !block) return;
        const messageId = stream.currentMessageId ?? "message";
        const id = `${messageId}-${index}`;
        const type = stringAt(block, "type");
        if (type === "text") {
          stream.blockIds.set(index, id);
          const open = stream.openText.get(messageId) ?? [];
          open.push(id);
          stream.openText.set(messageId, open);
          if (!stream.textBlocks.has(id)) {
            stream.textBlocks.set(id, { id, text: "", order: stream.nextOrder++, complete: false });
            stream.textOrder.push(id);
          }
          const initial = stringAt(block, "text") ?? "";
          if (initial) {
            stream.textBlocks.get(id)!.text += initial;
            this.emitComposition(run);
          }
        } else if (type === "thinking") {
          stream.blockIds.set(index, id);
          const open = stream.openThinking.get(messageId) ?? [];
          open.push(id);
          stream.openThinking.set(messageId, open);
          const initial = stringAt(block, "thinking") ?? "";
          if (initial) this.emitReasoning(run, id, initial);
        } else if (type === "tool_use") {
          const toolId = stringAt(block, "id");
          const name = stringAt(block, "name");
          if (toolId && name) {
            this.toolNames.set(toolId, name);
            this.emitToolStarted(run, toolId, name, {});
          }
        }
        return;
      }
      case "content_block_delta": {
        const index = numberAt(event, "index");
        const id = index === undefined ? undefined : stream.blockIds.get(index);
        const delta = objectAt(event, "delta");
        if (!id || !delta) return;
        if (stringAt(delta, "type") === "text_delta" && stringAt(delta, "text")) {
          const block = stream.textBlocks.get(id);
          if (block) {
            block.text += stringAt(delta, "text");
            this.emitComposition(run);
          }
        } else if (stringAt(delta, "type") === "thinking_delta" && stringAt(delta, "thinking")) {
          this.emitReasoning(run, id, stringAt(delta, "thinking"));
        }
        return;
      }
      default:
        return;
    }
  }

  private handleAssistant(run: TurnRun, message: ClaudeMessage): void {
    const body = objectAt(message, "message");
    const content = arrayAt(body, "content");
    if (!body || !content.length) return;
    if (stringAt(body, "model") === "<synthetic>") {
      const text = content.flatMap((block) =>
        stringAt(block, "type") === "text" && stringAt(block, "text") ? [stringAt(block, "text")!] : [],
      ).join("\n").trim();
      if (boolAt(message, "isApiErrorMessage") === true && text && text !== "No response requested." && text !== "(no content)")
        this.notice(run, text, "warning");
      return;
    }
    const messageId = stringAt(body, "id") ?? randomUUID();
    const stream = this.mainStream;
    for (const block of content) {
      const type = stringAt(block, "type");
      if (type === "text") {
        const text = stringAt(block, "text") ?? "";
        const open = stream.openText.get(messageId) ?? [];
        const id = open.length ? open.shift()! : `${messageId}-text-${randomUUID()}`;
        stream.openText.set(messageId, open);
        let existing = stream.textBlocks.get(id);
        if (!existing) {
          existing = { id, text: "", order: stream.nextOrder++, complete: false };
          stream.textBlocks.set(id, existing);
          stream.textOrder.push(id);
        }
        existing.text = text;
        existing.complete = true;
        this.emitComposition(run);
      } else if (type === "thinking") {
        const text = stringAt(block, "thinking") ?? "";
        const open = stream.openThinking.get(messageId) ?? [];
        const id = open.length ? open.shift()! : `${messageId}-thinking-${randomUUID()}`;
        stream.openThinking.set(messageId, open);
        this.emitReasoning(run, id, undefined, true, text);
      } else if (type === "tool_use") {
        const toolId = stringAt(block, "id");
        const name = stringAt(block, "name");
        if (!toolId || !name) continue;
        this.toolNames.set(toolId, name);
        const input = objectAt(block, "input") ?? {};
        if (name === "TodoWrite") run.cb.onTodos?.(claudeTodoSteps(input));
        else this.emitToolStarted(run, toolId, name, input);
      }
    }
  }

  private emitToolStarted(run: TurnRun, toolId: string, name: string, input: ClaudeObject): void {
    if (this.emittedTools.has(toolId) && Object.keys(input).length === 0) return;
    const presentation = claudeToolPresentation(name, input, this.workspace.directory, true);
    if (!presentation) return;
    this.emittedTools.add(toolId);
    this.emitTool(run, {
      itemId: toolId,
      kind: presentation.kind,
      title: bounded(presentation.title, 500),
      ...(presentation.detail ? { detail: bounded(presentation.detail, 4000) } : {}),
      status: "started",
      ...(presentation.edits?.length ? { paths: presentation.edits.map((edit) => edit.path).slice(0, 50) } : {}),
    });
    if (presentation.edits?.length)
      run.cb.onFileChanges?.(presentation.edits.map((edit) => edit.path).slice(0, 50));
  }

  private handleToolResults(run: TurnRun, message: ClaudeMessage): void {
    const body = objectAt(message, "message");
    for (const block of arrayAt(body, "content")) {
      if (stringAt(block, "type") !== "tool_result") continue;
      const toolId = stringAt(block, "tool_use_id");
      if (!toolId) continue;
      const name = this.toolNames.get(toolId) ?? "Tool";
      if (["AskUserQuestion", "ExitPlanMode", "EnterPlanMode", "TodoWrite", "ToolSearch"].includes(name)) continue;
      const content = isClaudeObject(block) ? block.content : undefined;
      const output = bounded(textOutput(content), 16_000) ?? "";
      const isError = boolAt(block, "is_error") === true;
      const lower = output.toLowerCase();
      const status: ToolActivity["status"] = isError
        ? lower.includes("declined") || lower.includes("doesn't want") ? "declined" : "failed"
        : "completed";
      const presentation = claudeToolPresentation(name, {}, this.workspace.directory, false);
      this.emitTool(run, {
        itemId: toolId,
        kind: presentation?.kind ?? "other",
        ...(presentation?.title ? { title: presentation.title } : {}),
        status,
        ...(output ? { detail: output } : {}),
      });
    }
  }

  private handleResult(run: TurnRun, message: ClaudeMessage): void {
    if (!this.started) {
      const errors = arrayAt(message, "errors").filter((x): x is string => typeof x === "string").join("\n");
      if (errors) this.launchError = errors;
      return;
    }
    this.turnActive = false;
    const spend = claudeTurnSpendEvent(message, this.model);
    if (spend) {
      this.cumulativeSpend += spend.totalTokens;
      run.cb.onUsage?.({
        usedTokens: this.lastContextUsed,
        ...(this.lastContextWindow ? { windowTokens: this.lastContextWindow } : {}),
        sessionTotalTokens: this.cumulativeSpend,
      });
    }
    this.invalidateContextUsage();
    void this.refreshContextUsage();
    for (const requestId of [...this.pendingTools.keys()]) this.withdrawTicket(run, requestId);
    this.toolNames.clear();
    this.mainStream = emptyStream();
    const isError = boolAt(message, "is_error") === true || stringAt(message, "subtype") !== "success";
    if (run.interruptRequested || run.cancelled) this.terminal(run, "interrupted");
    else if (isError) {
      const errors = arrayAt(message, "errors").filter((x): x is string => typeof x === "string").join("\n");
      const text = stringAt(message, "result") ?? errors;
      if (text && usageLimitMatches(text)) run.cb.onUsageLimit?.(usageLimitResetTime(text, Date.now()) ?? undefined);
      this.terminal(run, "error", text || undefined);
    } else {
      this.terminal(run, "done");
    }
  }

  /** v3.5.1 ClaudeSession.shouldAutoApproveToolRequest: full access means
   *  the confirmed bypass mode answers ordinary prompts itself. Explicit
   *  user-interaction flags and shell commands in a shell-denied run still
   *  reach the user. */
  private shouldAutoApproveToolRequest(
    run: TurnRun,
    request: ClaudeObject,
    kind: ToolActivity["kind"],
  ): boolean {
    if (run.cancelled || run.interruptRequested) return false;
    if (
      this.runtimeMode !== "fullAccess" ||
      this.permissionMode !== "bypassPermissions" ||
      !this.permissionModeConfirmed
    )
      return false;
    if (run.context.deniesShell === true && kind === "command") return false;
    if (boolAt(request, "requires_user_interaction") === true) return false;
    return true;
  }

  private handleControlRequest(run: TurnRun, message: ClaudeMessage): void {
    const requestId = stringAt(message, "request_id");
    const request = objectAt(message, "request");
    if (!requestId || !request) return;
    if (stringAt(request, "subtype") !== "can_use_tool") {
      this.transport?.send({
        type: "control_response",
        response: { subtype: "error", request_id: requestId, error: "Tivano does not support this request." },
      });
      return;
    }
    const name = stringAt(request, "tool_name") ?? "Tool";
    const input = objectAt(request, "input") ?? {};
    const suggestions = request.permission_suggestions;
    const kind = name === "AskUserQuestion" ? "question" : "approval";
    if (name !== "AskUserQuestion" && name !== "ExitPlanMode") {
      const presentation = claudeToolPresentation(name, input, this.workspace.directory, false)
        ?? { kind: "other" as const, title: name };
      if (this.shouldAutoApproveToolRequest(run, request, presentation.kind)) {
        this.sendToolResponse(requestId, { behavior: "allow", updatedInput: input }, () => {});
        return;
      }
    }
    if (name === "ExitPlanMode") {
      const markdown = stringAt(input, "plan") ?? "";
      if (markdown) run.cb.onPlan?.({ itemId: stringAt(request, "tool_use_id") ?? requestId, done: true, finalText: markdown });
    }
    this.queueTicket(run, requestId, { name, input, ...(suggestions !== undefined ? { suggestions } : {}), kind });
  }

  private releaseAccountProcess(): void {
    const id = this.accountProcessId;
    if (!id) return;
    this.accountProcessId = undefined;
    this.provider.endAccountProcess(id);
  }

  private didClose(): void {
    if (this.closed) return;
    this.closed = true;
    this.started = false;
    this.releaseAccountProcess();
    const reason = this.launchError ?? (this.transport ? lastLines(this.transport.stderrTail()) : undefined);
    for (const pending of this.pendingControl.values()) {
      clearTimeout(pending.timer);
      pending.reject(new ClaudeProviderError(reason ?? "Claude Code exited.", "CLAUDE_CONNECTION_CLOSED"));
    }
    this.pendingControl.clear();
    const run = this.run;
    if (run && !run.terminal) {
      if (run.cancelled || this.stopping) this.terminal(run, "interrupted");
      else this.terminal(run, "error", reason ?? "Claude Code exited.");
    }
  }

  private handleCompactResult(message: ClaudeMessage): void {
    if (!this.compactWaiters.length) return;
    this.turnActive = false;
    this.invalidateContextUsage();
    const waiters = this.compactWaiters.splice(0);
    const isError = boolAt(message, "is_error") === true || stringAt(message, "subtype") !== "success";
    if (!isError) {
      for (const waiter of waiters) waiter.resolve();
      return;
    }
    const errors = arrayAt(message, "errors").filter((x): x is string => typeof x === "string").join("\n");
    const err = new ClaudeProviderError(
      stringAt(message, "result") ?? errors ?? "Claude Code stopped before finishing.",
      "CLAUDE_PROTOCOL",
    );
    for (const waiter of waiters) waiter.reject(err);
  }

  compact(): Promise<void> {
    const run = this.run;
    if (!this.transport || this.closed || this.stopping || !this.started)
      return Promise.reject(new ClaudeProviderError("CLAUDE_NOT_RUNNING", "CLAUDE_NOT_RUNNING"));
    if ((run && !run.terminal) || this.turnActive || this.compactWaiters.length)
      return Promise.reject(new ClaudeProviderError("CLAUDE_BUSY: a turn is already active on this session", "CLAUDE_BUSY"));
    return new Promise((resolve, reject) => {
      this.compactWaiters.push({ resolve, reject });
      const pseudo: TurnRun = {
        context: { prompt: "/compact", threadId: this.localThreadId, turnId: "compact" },
        cb: {
          onChunk: () => {}, onApproval: () => {}, onDone: () => {}, onError: () => {},
        },
        seq: 0,
        terminal: false,
        cancelled: false,
        interruptRequested: false,
      };
      this.writeUserMessage(pseudo, [{ type: "text", text: "/compact" }]);
    });
  }

  end(): void {
    this.stopping = true;
    for (const pending of this.pendingControl.values()) clearTimeout(pending.timer);
    this.pendingControl.clear();
    if (this.run && !this.run.terminal) this.terminal(this.run, "interrupted");
    void this.transport?.dispose();
  }

  dispose(): Promise<ChildCleanupResult> {
    this.end();
    return this.transport?.dispose() ?? Promise.resolve({
      pid: undefined,
      confirmed: true,
      exitCode: null,
      signal: null,
    });
  }
}

/** Main-only Claude account selected for one launch. `home` is deliberately
 *  confined to main/provider code; the renderer-facing snapshots omit it. */
export interface ClaudeLaunchAccount {
  id: string;
  home: string;
  isDefault: boolean;
  identity?: ClaudeAccountIdentity | undefined;
}

export interface ClaudeCodeProviderOptions {
  config: ClaudeRuntimeConfig;
  lookupBinding(threadId: string): ProviderThreadBinding | undefined;
  bindThread(threadId: string, binding: ProviderThreadBinding): Promise<void>;
  onThreadNotice?(threadId: string, text: string, level?: "info" | "warning" | "error"): void;
  /** Test hook mirroring CodexAppServerProvider.makeSpec. */
  makeSpec?: (workspaceDir: string, context: TurnContext, binding: ProviderThreadBinding | undefined) => SpawnSpec;
  spawnImpl?: SpawnImpl | undefined;
  transportLimits?: Partial<TransportLimits> | undefined;
  claudeHomeForLaunch?: (() => string) | undefined;
  /** Active account at the instant a brand-new session is launched. Existing
   *  sessions always reconstruct their account from the persisted binding. */
  claudeAccountForLaunch?: (() => ClaudeLaunchAccount | undefined) | undefined;
  /** Verify a managed account immediately before user input is written. The
   *  callback owns all CLI probes and returns the verified identity. */
  validateClaudeAccount?: ((accountId: string, expected?: ClaudeAccountIdentity | undefined, directory?: string) => Promise<ClaudeAccountIdentity | undefined>) | undefined;
  /** Main-only account lifecycle hooks. Ids never expose homes to callers. */
  accountIdForHome?: ((home: string) => string | undefined) | undefined;
  beginAccountProcess?: ((accountId: string) => boolean | void) | undefined;
  endAccountProcess?: ((accountId: string) => void) | undefined;
}

export class ClaudeCodeProvider implements ProviderAdapter {
  readonly descriptor: ProviderAdapter["descriptor"];
  readonly config: ClaudeRuntimeConfig;
  readonly makeSpec?: ClaudeCodeProviderOptions["makeSpec"];
  readonly transportLimits?: Partial<TransportLimits> | undefined;
  private readonly opts: ClaudeCodeProviderOptions;
  private readonly sessions = new Map<string, ClaudeSession>();
  private readonly disposals = new Set<Promise<ChildCleanupResult>>();
  private disposed = false;
  private catalog: CodexModelOption[] | null = null;
  private catalogFetchedAt: number | null = null;
  private catalogBinary: string | null = null;
  private catalogFlight: Promise<CodexModelOption[] | null> | null = null;
  private readonly commands = new Map<string, ProviderSlashCommand[]>();

  constructor(opts: ClaudeCodeProviderOptions) {
    this.opts = opts;
    this.config = opts.config;
    this.makeSpec = opts.makeSpec;
    this.transportLimits = opts.transportLimits;
    this.descriptor = {
      id: "claude",
      label: "Claude Code",
      mode: "claude",
      synthetic: opts.config.mode === "fixture",
      compact: true,
      acceptsImages: true,
      runtimeState: opts.config.mode,
      ...(opts.config.realUnavailableReason ? { unavailableReason: opts.config.realUnavailableReason } : {}),
      ...(opts.config.mode === "fixture"
        ? {
            runtimeInfo: {
              executable: `${opts.config.fixtureNode ?? ""} ${opts.config.fixtureScript ?? ""}`.trim(),
              version: opts.config.cliVersion,
            },
          }
        : {}),
    };
  }

  claudeHomeForLaunch(): string {
    if (this.config.mode !== "real") return this.config.claudeHome;
    return this.opts.claudeHomeForLaunch?.() ?? this.config.claudeHome;
  }

  claudeAccountForLaunch(): ClaudeLaunchAccount | undefined {
    if (this.config.mode !== "real") return undefined;
    return this.opts.claudeAccountForLaunch?.();
  }

  validateClaudeAccount(accountId: string, expected?: ClaudeAccountIdentity | undefined, directory?: string): Promise<ClaudeAccountIdentity | undefined> {
    if (!this.opts.validateClaudeAccount) {
      return Promise.reject(new ClaudeProviderError(
        "This chat's Claude account is unavailable. Restore the account to continue.",
        "CLAUDE_ACCOUNT_INVALID",
      ));
    }
    return this.opts.validateClaudeAccount(accountId, expected, directory);
  }

  accountIdForHome(home: string): string | undefined {
    return this.opts.accountIdForHome?.(home);
  }

  beginAccountProcess(accountId: string): boolean | void {
    return this.opts.beginAccountProcess?.(accountId);
  }

  endAccountProcess(accountId: string): void {
    this.opts.endAccountProcess?.(accountId);
  }

  noticeThread(threadId: string, text: string, level: "info" | "warning" | "error"): void {
    this.opts.onThreadNotice?.(threadId, text, level);
  }

  lookupBinding(threadId: string): ProviderThreadBinding | undefined {
    return this.opts.lookupBinding(threadId);
  }

  bindThread(threadId: string, binding: ProviderThreadBinding): Promise<void> {
    return this.opts.bindThread(threadId, binding);
  }

  assertCanLaunch(): void {
    if (this.disposed) throw new ClaudeProviderError("CLAUDE_BUSY: provider is disposed", "CLAUDE_BUSY");
    if (this.config.mode === "unconfigured")
      throw new ClaudeProviderError(
        "CLAUDE_NOT_CONFIGURED: install Claude Code or set TIVANO_CLAUDE_EXECUTABLE to a claude.exe absolute path",
        "CLAUDE_NOT_CONFIGURED",
      );
    if (this.config.mode === "unsupported")
      throw new ClaudeProviderError(
        `CLAUDE_REAL_UNAVAILABLE: ${this.config.realUnavailableReason ?? "Claude Code is unsupported on this system"}`,
        "CLAUDE_REAL_UNAVAILABLE",
      );
    if (this.config.mode === "real" && this.config.treeCapability?.supported !== true)
      throw new ClaudeProviderError(
        `CLAUDE_REAL_UNAVAILABLE: ${this.config.treeCapability?.reason ?? "process-tree cleanup unproven"}`,
        "CLAUDE_REAL_UNAVAILABLE",
      );
  }

  spawnImplForMode(): SpawnImpl | undefined {
    if (this.opts.spawnImpl) return this.opts.spawnImpl;
    if (this.config.mode === "real") {
      const cap = this.config.treeCapability;
      if (cap?.supported && cap.helperPath) return makeJobHelperSpawnImpl(cap.helperPath);
    }
    return undefined;
  }

  start(context: TurnContext, callbacks: ProviderCallbacks): ProviderTurnHandle {
    if (!context.workspace)
      throw new ClaudeProviderError("CLAUDE_WORKSPACE_REQUIRED", "CLAUDE_WORKSPACE_REQUIRED");
    const key = context.ephemeral ? `${context.threadId}:ephemeral` : context.threadId;
    let session = this.sessions.get(key);
    if (!session || !session.hasLiveSession) {
      session = new ClaudeSession(context.threadId, this, context.workspace, context.ephemeral === true);
      this.sessions.set(key, session);
    }
    return session.begin(context, callbacks);
  }

  endSession(localThreadId: string): void {
    for (const key of [localThreadId, `${localThreadId}:ephemeral`]) {
      const session = this.sessions.get(key);
      if (!session) continue;
      this.sessions.delete(key);
      const promise = session.dispose();
      this.disposals.add(promise);
      void promise.finally(() => this.disposals.delete(promise));
    }
  }

  hasSession(localThreadId: string): boolean {
    return this.sessions.get(localThreadId)?.hasLiveSession === true
      || this.sessions.get(`${localThreadId}:ephemeral`)?.hasLiveSession === true;
  }

  isAvailable(): boolean {
    if (this.config.mode === "fixture") return true;
    if (this.config.mode !== "real") return false;
    return this.config.treeCapability?.supported === true;
  }

  receiveModelCatalog(models: CodexModelOption[]): void {
    // Frozen mergedClaudeCatalog: a live row overlays the same seed id, while
    // seed rows not reported live remain visible so older CLI versions keep a
    // usable picker.
    const byId = new Map<string, CodexModelOption>();
    for (const seed of CLAUDE_MODEL_SEED) byId.set(seed.id, seed);
    for (const live of models) byId.set(live.id, { ...byId.get(live.id), ...live });
    this.catalog = [...byId.values()];
    this.catalogFetchedAt = Date.now();
    this.catalogBinary = this.catalogIdentity();
  }

  cachedModelCatalog(): CodexModelOption[] | null {
    return this.catalog ?? [...CLAUDE_MODEL_SEED];
  }

  /** v3.5.1 ProviderRegistry.loadCatalog for Claude: refresh a live catalog
   *  after six hours or when the CLI binary changes under the open app. */
  async modelCatalog(force = false): Promise<CodexModelOption[] | null> {
    if (this.catalogFlight) return this.catalogFlight;
    const cached = this.cachedModelCatalog();
    const fresh =
      this.catalogFetchedAt !== null &&
      Date.now() - this.catalogFetchedAt <= CLAUDE_MODEL_CATALOG_FRESH_MS &&
      this.catalogBinary === this.catalogIdentity();
    if (!force && fresh) return cached;
    if (this.config.mode !== "fixture" && this.config.mode !== "real") return cached;
    this.catalogFlight = this.probeModelCatalog()
      .then((models) => {
        if (models.length) this.receiveModelCatalog(models);
        return this.cachedModelCatalog();
      })
      .catch(() => cached)
      .finally(() => {
        this.catalogFlight = null;
      });
    return this.catalogFlight;
  }

  private catalogIdentity(): string {
    const executable =
      this.config.mode === "fixture"
        ? (this.config.fixtureScript ?? this.config.fixtureNode ?? "")
        : (this.config.executable ?? "");
    return executable ? claudeBinaryIdentity(executable) : "";
  }

  private catalogWorkspaceDir(): string {
    const dir = join(tmpdir(), "tivano-claude-catalog");
    try {
      mkdirSync(dir, { recursive: true });
      return realpathSync(dir);
    } catch {
      return tmpdir();
    }
  }

  private catalogProbeSpec(): SpawnSpec {
    const cfg = this.config;
    const cwd = this.catalogWorkspaceDir();
    const home = this.claudeHomeForLaunch();
    const managed = comparableHome(home) !== comparableHome(cfg.claudeHome);
    const env = cfg.mode === "real"
      ? retargetClaudeEnvForAccount(cfg.env, home, managed)
      : { ...cfg.env, CLAUDE_CONFIG_DIR: home };
    const args = [...CLAUDE_CATALOG_PROBE_ARGUMENTS];
    if (cfg.mode === "fixture")
      return { executable: cfg.fixtureNode!, args: [cfg.fixtureScript!, ...args], cwd, env };
    return { executable: cfg.executable!, args, cwd, env };
  }

  /** v3.5.1 ClaudeSession.listModels: initialize a throwaway CLI and send no
   *  prompt, so reading the catalog spends nothing. */
  private probeModelCatalog(): Promise<CodexModelOption[]> {
    return new Promise<CodexModelOption[]>((resolve, reject) => {
      const requestId = "tivano-models";
      let transport: StdioTransport<ClaudeMessage> | null = null;
      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      const finish = (error: Error | null, models: CodexModelOption[] = []): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        const active = transport;
        transport = null;
        const settle = (): void => (error ? reject(error) : resolve(models));
        if (active) void active.dispose().then(settle, settle);
        else settle();
      };
      const fail = (message: string): void =>
        finish(new ClaudeProviderError(message, "CLAUDE_CONNECTION_CLOSED"));
      const limits = {
        ...DEFAULT_TRANSPORT_LIMITS,
        frameBytes: 32 * 1024 * 1024,
        stdinQueueBytes: 32 * 1024 * 1024,
        ...this.transportLimits,
      };
      transport = new StdioTransport<ClaudeMessage>(
        this.catalogProbeSpec(),
        limits,
        {
          onFrame: (message) => {
            if (stringAt(message, "type") !== "control_response") return;
            const response = objectAt(message, "response");
            if (!response || stringAt(response, "request_id") !== requestId) return;
            if (stringAt(response, "subtype") === "error") {
              fail(stringAt(response, "error") ?? "Claude Code rejected the model probe.");
              return;
            }
            finish(null, claudeModelsInInitialize(response.response));
          },
          onProtocolError: (err) => finish(err),
          onExit: () => {},
          onClose: () => fail("Claude Code stopped before answering the model probe."),
          onSpawnError: (err) => finish(err),
        },
        this.spawnImplForMode(),
        claudeWireCodec({ maxFrameBytes: limits.frameBytes }),
      );
      timer = setTimeout(
        () => fail("Claude Code timed out answering the model probe."),
        CLAUDE_CATALOG_PROBE_TIMEOUT_MS,
      );
      timer.unref?.();
      transport.start();
      if (!transport.hasChild) {
        fail("Claude Code could not start for the model probe.");
        return;
      }
      const accepted = transport.send({
        type: "control_request",
        request_id: requestId,
        request: { subtype: "initialize", hooks: null },
      });
      if (!accepted) fail("Claude Code refused the model probe.");
    });
  }

  receiveCommandCatalog(workspaceDir: string, commands: ProviderSlashCommand[]): void {
    this.commands.set(workspaceDir, commands);
  }

  async commandCatalog(workspaceDir: string): Promise<ProviderSlashCommand[]> {
    return this.commands.get(workspaceDir) ?? [];
  }

  async compact(localThreadId: string): Promise<void> {
    const session = this.sessions.get(localThreadId);
    if (!session) throw new ClaudeProviderError("CLAUDE_NOT_RUNNING", "CLAUDE_NOT_RUNNING");
    await session.compact();
  }

  async dispose(): Promise<AdapterDisposeResult> {
    this.disposed = true;
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    const children = await Promise.all([
      ...sessions.map((session) => session.dispose()),
      ...this.disposals,
    ]);
    return { children, orphanedPending: 0 };
  }
}
