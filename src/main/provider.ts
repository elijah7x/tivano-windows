// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Provider contract for the main process only. An adapter produces turns;
// the engine owns threading/approvals/persistence and re-validates every
// callback (turnId + seq), so a misbehaving adapter cannot corrupt state.
//
// Modes: the in-process Mock ("mock"), the controlled synthetic stdio
// child ("synthetic-stdio") and the Codex app-server adapter ("codex").
// Codex launches are limited to the offline protocol fixture unless the
// process-tree capability is proven — nothing here probes, authenticates
// or runs a real CLI.

import type {
  ApprovalRequest,
  CodexModelOption,
  CodexQuestionRequest,
  TodoStep,
} from "../shared/types";
import type { PiUsageSnapshot } from "../shared/piUsage";

/** Provider identity shown in UI and gating behavior. */
export interface ProviderDescriptor {
  /** Stable internal id, e.g. "mock", "synthetic-stdio" or "codex". */
  readonly id: string;
  /** Human label — must state its synthetic nature when applicable. */
  readonly label: string;
  /**
   * Provider kind. "mock" runs in-process; "synthetic-stdio" spawns a
   * controlled local child process; "codex" speaks the pinned app-server
   * JSON-RPC protocol (fixture or, when gated in, a real CLI).
   */
  readonly mode: "mock" | "synthetic-stdio" | "codex" | "claude" | "acp" | "tivano-code";
  /** True only for deterministic test/synthetic adapters. A real CLI
   *  adapter must say false even when it is currently unconfigured. */
  readonly synthetic: boolean;
  /**
   * Recorded BEFORE spawn for synthetic adapters: the resolved executable
   * and its actual runtime version. Diagnostic only — never probing a
   * real provider CLI.
   */
  readonly runtimeInfo?: { executable: string; version: string };
  /** Bounded runtime availability detail for provider pickers/cards. This is
   *  never an executable path, credential path, account home or raw CLI state. */
  readonly runtimeState?: "fixture" | "real" | "unconfigured" | "unsupported";
  readonly unavailableReason?: string;
  /**
   * F09: the provider runs `/compact` itself (frozen supportsCompact).
   * Absent → the composer sends "/compact" as ordinary text, matching the
   * frozen fall-through for unsupported providers.
   */
  readonly compact?: boolean;
  /** Frozen Provider.supportsImages / model vision capability at provider
   *  granularity: true only when the adapter consumes TurnContext.images.
   *  Providers without image input keep image attachments in the textual
   *  path list instead. */
  readonly acceptsImages?: boolean;
}

/**
 * Bounded tool/request status surfaced by the Codex adapter — rendered as
 * an updatable system note inside the turn, never as assistant text.
 */
export interface ToolActivity {
  /** Server item id the activity belongs to. */
  itemId: string;
  /** Frozen ToolCall kind vocabulary (renderer never sees it — the engine
   *  folds kind+title into the note text). */
  kind: "command" | "read" | "search" | "edit" | "mcp" | "web" | "agent" | "other";
  /** Short title: command text, a file path, "server · tool", a query… */
  title?: string | undefined;
  /** i18n key for adapter-fixed titles ("Edit %@ files", "Review"…) —
   *  the renderer localizes these instead of showing `title`. */
  titleKey?: string | undefined;
  titleParams?: (string | number)[] | undefined;
  status: "started" | "completed" | "failed" | "declined";
  /** Bounded output tail / change summary (may grow between updates). */
  detail?: string | undefined;
  /**
   * Trusted structured paths declared by a fileChange edit, workspace-
   * relative whenever the adapter can make them so. Persisted verbatim on
   * the tool note so artifact collection never depends on checkpoint
   * ledgers or reparses a localized row title.
   */
  paths?: readonly string[] | undefined;
}

/**
 * F03 reasoning item (Codex only). Deltas append; `done` carries the
 * completed item's authoritative text (frozen: summary ?? content).
 */
export interface ReasoningActivity {
  itemId: string;
  delta?: string;
  done?: boolean;
  finalText?: string;
}

/** Engine callbacks the adapter reports through. */
export interface ProviderCallbacks {
  onChunk(seq: number, delta: string): void;
  /**
   * Whole-composition message update (Codex only): the adapter owns
   * per-item ordering/dedup and emits the FULL assistant text — the
   * engine REPLACES the message content, never appends. Used so a final
   * item text that differs from streamed deltas rewrites instead of
   * duplicating.
   */
  onMessageText?(seq: number, fullText: string): void;
  onApproval(request: Omit<ApprovalRequest, "id" | "turnId" | "status">): void;
  onDone(): void;
  onError(message: string): void;
  /**
   * The server ended the turn early by itself (turn/completed status
   * "interrupted" without a local cancel). Terminal — like onDone it is
   * delivered exactly once per turn.
   */
  onInterrupted?(): void;
  /** Tool/request progress for the active turn (Codex only). */
  onToolActivity?(activity: ToolActivity): void;
  /** Reasoning item progress for the active turn (Codex only). */
  onReasoning?(activity: ReasoningActivity): void;
  /** Plan item progress for the active turn (Codex only). Same streaming
   *  contract as reasoning; `finalText` is the completed item's markdown. */
  onPlan?(activity: ReasoningActivity): void;
  /** Frozen turn/plan/updated — the WHOLE step list each time (Codex only).
   *  Bounded to 50 steps by the adapter. */
  onTodos?(steps: readonly TodoStep[]): void;
  /**
   * F19 context-window reading (Codex thread/tokenUsage/updated):
   * `last.totalTokens` used, `modelContextWindow` when advertised.
   * `sessionTotalTokens` is the provider's CUMULATIVE counter for the
   * session (Codex `total.totalTokens`) — the engine runs it through a
   * frozen-style spend tracker so only growth is charged to the daily
   * ledger; inherited history and counter drops are never billed.
   */
  onUsage?(usage: {
    usedTokens: number;
    windowTokens?: number;
    sessionTotalTokens?: number;
  }): void;
  /**
   * Provider-reported incremental token spend for the token-activity ledger
   * (frozen ProviderEvent.tokenSpend). Unlike context-window usage this is
   * not a cumulative session counter and must never rewrite the ring.
   */
  onTokenSpend?(totalTokens: number): void;
  /**
   * Trusted structured edit attribution (Codex only): repo-relative
   * paths the provider declared changed inside a fileChange item. This
   * is the ONLY source of checkpoint touched paths — assistant text is
   * never parsed for edits. Bounded by the adapter; the engine re-
   * validates each path and attributes it only to the live turn.
   */
  onFileChanges?(paths: readonly string[]): void;
  /** P1-53 (frozen ProviderSession.backgroundTasks): descriptions of
   *  background commands still running for this turn. An empty list means
   *  every previously reported background command has finished. */
  onBackgroundTasks?(descriptions: readonly string[]): void;
  /** Non-fatal provider/engine note shown inline (bounded length). */
  onNotice?(text: string, level?: "info" | "warning" | "error"): void;
  /** The provider explicitly reported that the account's usage limit is
   *  spent. `resetsAt` is epoch milliseconds when the wire event named one. */
  onUsageLimit?(resetsAt?: number): void;
  /** Pi usage-extension snapshot (frozen ProviderEvent.piUsage). */
  onPiUsage?(snapshot: PiUsageSnapshot | undefined): void;
  /** Pi assistant-message cost in USD (frozen ProviderEvent.sessionCost). */
  onPiSessionCost?(costUSD: number): void;
  /**
   * The server-side request behind a previously presented approval went
   * away (serverRequest/resolved, connection loss, terminal event, a
   * failed answer write). The engine expires the card WITHOUT treating
   * it as a user answer. `providerKey` echoes ApprovalRequest.providerKey.
   */
  onApprovalWithdrawn?(providerKey: string): void;
  /**
   * Codex only: the user's decision for `providerKey` was CONFIRMED
   * written to the wire — not merely queued. The engine commits the
   * pending resolution on this signal alone; queue admission never
   * counts. A write that fails instead expires the ticket through
   * onApprovalWithdrawn so no resolved/pending split can form.
   */
  onApprovalAnswerWritten?(providerKey: string): void;
  /**
   * Codex only: the provider's thread/start|resume response reported the
   * thread's effective model/effort. Diagnostic state for the picker —
   * persisted verbatim, never treated as proof of a future turn.
   */
  onModelReport?(model: string | null, effort: string | null): void;
  /**
   * Codex only: a compact-reply override reminder was admitted with the
   * turn and is now part of the resumable provider transcript. The engine
   * persists it so a later launch reconstructs the same session state.
   */
  onCompactReplyOverride?(override: "on" | "off" | null): void;
  /**
   * Codex only: the provider admitted a turn with `providerTurnId`
   * (frozen turnStarted(providerTurnID:)). Persisted on the turn/message
   * so conversation rewind can target the exact Codex turn.
   */
  onTurnStarted?(providerTurnId: string): void;
  /**
   * Codex only: a user-input request was PRESENTED (serialized like
   * approvals — never co-presented with another server request).
   * `providerKey` is the only identity the answer may name.
   */
  onQuestion?(request: Omit<CodexQuestionRequest, "status">): void;
  /**
   * Codex only: the user's answers were CONFIRMED written to the wire —
   * same admission semantics as onApprovalAnswerWritten.
   */
  onQuestionAnswered?(providerKey: string): void;
  /**
   * Codex only: the question request went away without an answer —
   * server-side resolution, connection loss, terminal event or a failed
   * write. The card EXPIRES; it is never a user answer.
   */
  onQuestionWithdrawn?(providerKey: string): void;
}

/**
 * Live-turn control. cancel() invalidates synchronously; any process
 * teardown proceeds asynchronously under the adapter's own ownership —
 * the engine dropping its handle reference must never orphan a child.
 * resume(approved) is called after the user answers an approval;
 * `optionId` tells a multi-option provider WHICH grant was picked
 * (Codex decision payloads / permission scope). Providers with a plain
 * once/deny gate ignore it.
 */
export interface ProviderTurnHandle {
  cancel(): void;
  /**
   * Resolve the presented approval. When `providerKey` is supplied it must
   * still name the presented request; a stale/withdrawn key is a no-op so a
   * queued answer can never be applied to a later request.
   */
  resume(approved: boolean, optionId?: string, providerKey?: string): void;
  /**
   * Codex/ACP only: the user DENIED the presented request with a specific
   * option ("cancel" vs "decline" write different payloads). Engines
   * call this instead of cancel() when the handle offers it. When
   * `providerKey` is supplied it must still name the presented request;
   * a stale/withdrawn key is a no-op.
   */
  decline?(optionId: string, providerKey?: string): void;
  /**
   * Codex/ACP only: answer the PRESENTED question request. `providerKey`
   * must name the currently presented request — a stale key is a no-op.
   */
  answer?(providerKey: string, answers: Record<string, string[]>, written?: Record<string, string>): void;
  /** Pi only: ask the usage extension to refresh when the popover is open. */
  refreshUsage?(): void;
}

/**
 * A main-authorized directory a synthetic child may run in. Created only
 * by main/test harness registration — never derived from renderer input,
 * project names or arbitrary strings.
 */
export interface WorkspaceGrant {
  readonly projectId: string;
  /** Physically resolved directory; re-verified before every spawn. */
  readonly directory: string;
}

export interface ProviderSlashCommand {
  name: string;
  detail: string;
  isBuiltIn: boolean;
  skillPath?: string;
}

export interface TurnContext {
  prompt: string;
  threadId: string;
  turnId: string;
  /** Frozen ChatThread.provider copied onto this turn. The composed
   *  provider registry routes on this bounded identity; a missing value
   *  means the launch default for stores written before per-chat providers. */
  providerId?: import("../shared/types").ProviderKind;
  /** Required by process adapters; the Mock ignores it. */
  workspace?: WorkspaceGrant;
  /**
   * User-selected Codex model/effort overrides for THIS turn (F17). Sent
   * verbatim on thread/start|resume and turn/start; absent = the provider
   * decides. Adapters that do not support them ignore them — the engine
   * keeps the selection only on threads whose launch provider is Codex.
   */
  model?: string;
  effort?: string;
  /**
   * User-selected service tier for THIS turn. Codex sends it verbatim as
   * turn/start's `serviceTierForTurn`; ACP providers translate their
   * advertised fast tier into the protocol's boolean fast selection.
   */
  serviceTier?: string;
  /**
   * F06: the thread's runtime mode for THIS turn — adapters that map
   * modes to provider policy params (Codex) send them verbatim;
   * adapters without a mode concept ignore it.
   */
  runtimeMode?: import("../shared/types").RuntimeMode;
  /** F06: build vs plan for THIS turn (Codex collaborationMode). */
  interactionMode?: import("../shared/types").InteractionMode;
  /**
   * Codex only (P2-58): Hydra lead developer instructions for this turn's
   * thread parameters when sub-agents are on (undefined when off or on a
   * head). Sent on thread/start, thread/resume and thread/fork; when
   * undefined, CodexSession sends ordinary-thread instructions so a
   * resumed conversation drops any earlier sub-agent policy.
   */
  hydraPolicy?: string;
  /** Frozen compactReplies for ordinary chats. Codex folds the contract into
   *  newly bound developer instructions and uses bracketed turn reminders
   *  for mid-session changes; adapters without instructions ignore it. */
  compactReplies?: boolean;
  /** True only for an ordinary user/body turn eligible for a compact-reply
   *  reminder — never a slash command, helper/head, or final report. */
  compactReminderEligible?: boolean;
  /** Last compact-reply override already embedded in the persisted provider
   *  transcript (frozen compactReplyTranscriptOverride). */
  compactReplyTranscriptOverride?: "on" | "off";
  /**
   * P1-45: ephemeral agent turn (EphemeralAgentRunner) — starts an
   * ephemeral provider thread and skips ChatThread store binding.
   */
  ephemeral?: boolean;
  /** P1-54: native system instructions for providers that support them
   *  (frozen SessionConfiguration.appendSystemPrompt). */
  appendSystemPrompt?: string;
  /** P1-54: extra existing directories authorized beside workspace.directory. */
  additionalDirectories?: string[];
  /** P1-54: shell commands are denied by headless policy when true. */
  deniesShell?: boolean;
  /** Codex skill selected for this turn, resolved main-side from the
   *  provider catalog cache (frozen SlashCommand.codexInput). */
  skill?: { name: string; path: string };
  /** Frozen ThreadRuntime.startTurn ordering: a leading slash token asks
   *  the shared command catalog to load after session preparation and
   *  before turn/start. Only the engine may resolve the trusted path. */
  resolveSkill?: (prompt: string) => Promise<{ name: string; path: string } | undefined>;
  /** Frozen recordCommand ordering: the adapter reports the structured
   *  skill only after turn/start has been accepted by the provider. */
  skillAccepted?: (skill: { name: string; path: string }) => void;
  /** Frozen TurnInput.images: main-owned library copies of image attachments.
   *  Non-image files remain path references in the prompt; providers without
   *  vision input ignore this bounded descriptor list. */
  images?: { path: string; mimeType: string }[];
}

/** Outcome of one child teardown, for evidence and the close gate. */
export interface ChildCleanupResult {
  pid: number | undefined;
  /** true only when the process AND its stdio provably ended (close). */
  confirmed: boolean;
  exitCode: number | null;
  signal: string | null;
  /** e.g. "CLEANUP_INCOMPLETE" when the close deadline elapsed. */
  problem?: string;
}

export interface AdapterDisposeResult {
  children: ChildCleanupResult[];
  /** Durable-session requests that never resolved cleanly. Provider-internal
   *  ephemeral one-shot probes interrupted by dispose are failed and torn down
   *  as close-cleanup evidence, but they do not block application close and are
   *  not counted here. */
  orphanedPending: number;
}

/**
 * P2-18: optional per-call text-generation overrides resolved from Settings.
 * Existing 1-arg / 3-arg mock implementations may ignore this parameter.
 */
export interface TextGenerationOptions {
  mode?: "automatic" | "codex";
  model?: string | undefined;
  effort?: string | undefined;
  allowsDefaultModel?: boolean | undefined;
  workspaceDir?: string | undefined;
  refresh?: { currentTitle: string; context: string } | undefined;
  timeoutMs?: number | undefined;
}

export interface ProviderAdapter {
  readonly descriptor: ProviderDescriptor;
  /**
   * Start a turn. MUST NOT invoke callbacks before returning the handle —
   * the engine registers it first. A synchronous throw transitions the
   * freshly created turn to "error".
   */
  start(context: TurnContext, callbacks: ProviderCallbacks): ProviderTurnHandle;
  /**
   * Permanently end the provider-side session for one local thread
   * (thread/project deletion): interrupt any live turn, close the
   * app-server process and forget the in-memory session. The persisted
   * provider-thread mapping is owned by the store, not the adapter.
   * Optional — adapters without durable sessions may omit it.
   */
  endSession?(localThreadId: string): void;
  deleteSessionData?(localThreadId: string, binding?: import("../shared/types").ProviderThreadBinding): void;
  /**
   * P1-45: report whether a live in-memory session still exists for
   * `localThreadId` (so ephemeral `--session` reuse drops evicted/dead ones).
   */
  hasSession?(localThreadId: string): boolean;
  /**
   * P1-45: report whether this adapter is currently configured and able to
   * start turns (e.g. false when Codex is unconfigured or unsupported).
   */
  isAvailable?(): boolean;
  /**
   * P1-45: fetch the provider-owned model catalog for `tivano agent`,
   * using a cached or lightweight one-shot probe when no chat session is
   * bound yet.
   */
  agentModelCatalog?(): Promise<CodexModelOption[] | null>;
  /**
   * Codex only: fetch the provider-owned model catalog. Production reads
   * use the lightweight one-shot app-server path, so no chat session is
   * required. Null remains the adapter contract for a catalog that is
   * genuinely not reportable — never a fabricated list.
   * Optional — adapters without catalogs omit it.
   */
  modelCatalog?(force?: boolean): Promise<CodexModelOption[] | null>;
  /** Synchronous access to the last delivered model catalog, when the
   *  adapter keeps one; never a fabricated list. */
  cachedModelCatalog?(): CodexModelOption[] | null;
  /**
   * Provider-owned slash-command catalog for one authorized working
   * directory (frozen ProviderRegistry.loadCommands / Codex skills/list).
   * Optional — adapters without command catalogs omit it.
   */
  commandCatalog?(workspaceDir: string, force?: boolean): Promise<ProviderSlashCommand[]>;
  /**
   * F31: one-shot title generation for a thread's first message, run with
   * no tools (frozen TextGeneration.threadTitle). Optional — adapters
   * without a text engine omit it and the engine keeps the prompt-derived
   * fallback title. Null means "no usable title".
   */
  generateTitle?(message: string, options?: TextGenerationOptions): Promise<string | null>;
  /**
   * F31/F13: one-shot commit-message draft from the change summary + a
   * bounded patch, run with no tools (frozen TextGeneration.commitMessage).
   * Optional — adapters without a text engine omit it and the caller
   * reports generation unavailable. Null means "no usable draft"; the
   * caller sanitizes and never auto-commits what comes back.
   */
  generateCommitMessage?(
    summary: string,
    patch: string,
    instructions: string,
    options?: TextGenerationOptions,
  ): Promise<string | null>;
  /**
   * P2-01: one-shot composer next-prompt prediction after a completed turn,
   * run with no tools (frozen TextGeneration.nextPrompt). Optional —
   * adapters without a text engine omit it. Returns raw model output (JSON
   * `{"suggestion": string | null}`) or null when unavailable/empty.
   */
  generateNextPrompt?(context: string, options?: TextGenerationOptions): Promise<string | null>;
  /**
   * P1-49: one-shot thread-cue generation (frozen TextGeneration.threadCue).
   * Returns raw model output — JSON {"keep": boolean, "goal"?, "stage"?} —
   * or null when unavailable/empty; shared parsing remains in the caller.
   */
  generateThreadCue?(
    title: string,
    previous: { goal: string; stage: string } | null,
    context: string,
    options?: TextGenerationOptions,
  ): Promise<string | null>;
  /**
   * P1-38: one-shot independent review of a job's unified diff (frozen
   *  TextGeneration.review). Optional — adapters without a detached
   *  review engine omit it and the caller records "no review model
   *  available". `opts.cwd` is the lead checkout; `readableDirs` the
   *  checkouts the reviewer may read (read-only). Null means "no
   *  usable findings reply"; the string is the reviewer's raw text.
   */
  generateHydraReview?(
    prompt: string,
    opts: {
      cwd: string;
      readableDirs: string[];
      model?: string | undefined;
      effort?: string | undefined;
    },
  ): Promise<string | null>;
  /**
   * F09: run the provider's context compaction for a bound session
   * (frozen session.compact → thread/compact/start). Present only when
   * `descriptor.compact` is set. Throws CodexProviderError
   * CODEX_NOT_RUNNING when the thread has no live session — the engine
   * maps that to the frozen "Nothing to compact yet." notice.
   */
  compact?(localThreadId: string): Promise<void>;
  /** Pi only: refresh the durable session's provider-usage snapshot. */
  refreshUsage?(localThreadId: string): void;
  /**
   * F09 / P2-58: rewind a bound provider conversation to before
   * `targetTurnId` when the provider owns a rewindable history (frozen
   * CodexSession.rollback(from:) / CopilotSession.rollback(turns:)).
   * Returns the surviving provider thread id (unchanged on thread/revert,
   * new id on thread/fork, null when the first turn was rewound and the
   * original thread was archived).
   */
  rollback?(
    localThreadId: string,
    targetTurnId: string,
    opts: {
      workspace?: WorkspaceGrant;
      runtimeMode?: import("../shared/types").RuntimeMode;
      model?: string;
      hydraPolicy?: string;
      /** Number of consecutive user-turn rewind points being removed.
       *  Copilot's rewind API is count-based rather than provider-turn-id
       *  based; adapters that can address a turn id may ignore this. */
      removedTurnCount?: number;
    },
  ): Promise<string | null>;
  /** v3.5.1 Tivano Code fallback rewind for turns without provider entry
   *  IDs: identify the first removed user prompt on the session branch,
   *  bounded by the kept-turn count and the first later known entry ID. */
  rollbackRemoving?(
    localThreadId: string,
    prompts: string[],
    keptCount: number,
    beforeEntryId: string | undefined,
    opts: {
      workspace?: WorkspaceGrant;
      runtimeMode?: import("../shared/types").RuntimeMode;
      model?: string;
      hydraPolicy?: string;
    },
  ): Promise<string | null>;
  /**
   * End every owned child and report per-child outcomes. Idempotent; must
   * not throw — individual failures are reported in the result instead so
   * the close gate can surface them.
   */
  dispose(): Promise<AdapterDisposeResult>;
}
