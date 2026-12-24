// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-06.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Renderer-side mirror of the main-process store. Hydration subscribes to
// the event channel FIRST and buffers, then applies only events stamped
// past the snapshot's revision boundary — never replaying events the
// snapshot already contains. Drafts live per thread id (not in component
// state) so switching threads, remounts and failed sends never lose text.
// P1-52 draft append joins/activation translate v3.4.0 AppControlService+Draft.swift.
// P2-101 optimistic outgoing rows translate v3.5.1 ThreadRuntime+Submission.swift.

import type { AppEvent, RequestChannel } from "../shared/ipc";
import type { DraftCommand } from "../shared/slashCommands";
import type { AttachmentRef, ChatThread, Snapshot } from "../shared/types";
import { mainReportedSupportsCompact } from "../shared/types";
import { makeQuote, serializeOutgoing } from "../shared/replyQuote";
import type { ReplyQuote } from "../shared/replyQuote";
import { translate } from "./i18n";
import { playFinishChime } from "./finishChime";
import { emitMemoryPressure, setWindowActive } from "./appActivity";
import { clearMarkdownCache } from "./markdown";
import { threadDisplayTitle } from "./threadTitle";

/** F28: OS notification on a turn's completion — only for an UNSEEN
 *  result: the finished thread isn't the one on screen, or the window
 *  isn't focused. Never fires while the user is watching the thread
 *  complete. `silent` when the finish chime already sounded (frozen: the
 *  chime replaces the notification's own sound). */
const NOTIFY_BODY = {
  done: "Turn finished",
  stopped: "Stopped.",
  failed: "Stopped with an error.",
} as const;

/** Frozen AppControlService+Draft.joinedDraftText: an external addition
 *  starts below existing prose and always ends on a fresh line, without
 *  stacking extra blank lines on repeated additions. */
export function joinedDraftText(existing: string, addition: string): string {
  const head = existing.trimEnd();
  const newline = String.fromCharCode(10);
  return head ? head + newline + newline + addition + newline : addition + newline;
}

function isThreadUnseen(store: ClientStore, thread: ChatThread): boolean {
  const s = store.snapshot;
  if (!s) return false;
  const isOpenPanel =
    thread.isInPanel === true && thread.parentThreadId === s.selectedThreadId;
  const isHeadOnScreen =
    thread.hydraHead !== undefined && thread.hydraHead.leadId === s.selectedThreadId;
  const isOnScreen = s.selectedThreadId === thread.id || isOpenPanel || isHeadOnScreen;
  const focused =
    typeof document !== "undefined" && typeof document.hasFocus === "function"
      ? document.hasFocus()
      : false;
  return !isOnScreen || !focused;
}

function postThreadNotification(
  store: ClientStore,
  thread: ChatThread,
  opts: { body: string; tag: string; silent: boolean },
): void {
  const s = store.snapshot;
  if (!s) return;
  if (!isThreadUnseen(store, thread)) return;
  if (typeof Notification === "undefined") return;
  const targetId = thread.hydraHead ? thread.hydraHead.leadId : thread.id;
  const fire = () => {
    try {
      // Clicking the notification selects that thread.
      const n = new Notification(
        thread.title
          ? threadDisplayTitle(thread.title, (key, ...vars) =>
              translate(s.settings.language, key, vars),
            )
          : "Tivano",
        {
          body: translate(s.settings.language, opts.body),
          tag: opts.tag,
          silent: opts.silent,
        },
      );
      n.onclick = () => {
        void api().invoke("threads:select", { id: targetId });
      };
    } catch {
      // Notification unavailable in this context — stay silent.
    }
  };
  if (Notification.permission === "granted") fire();
  else if (Notification.permission === "default") {
    void Notification.requestPermission()
      .then((p) => {
        if (p === "granted") fire();
      })
      .catch(() => {});
  }
}

function maybeNotifyDone(
  store: ClientStore,
  thread: ChatThread,
  kind: keyof typeof NOTIFY_BODY,
  silent: boolean,
): void {
  if (thread.hydraHead) return;
  postThreadNotification(store, thread, {
    body: NOTIFY_BODY[kind],
    tag: `tivano-turn-${thread.id}`,
    silent,
  });
}

/** P2-76 / frozen AppModel.threadNeedsAttention: unseen approval, question,
 *  or adaptive casting waits surface a sounding OS notification. */
function maybeNotifyAttention(store: ClientStore, thread: ChatThread): void {
  postThreadNotification(store, thread, {
    body: "Waiting for your decision.",
    tag: `tivano-attention-${thread.id}`,
    silent: false,
  });
}

export interface TivanoApi {
  invoke(channel: RequestChannel, payload: unknown): Promise<unknown>;
  onEvent(listener: (event: AppEvent) => void): () => void;
  /** Electron's drop-only File path projection. Empty when the object did
   *  not come from the OS file drop path store. */
  pathForFile?(file: File): string;
  /** Host platform — literal Node platform string, for F27 chord mapping. */
  platform: string;
  initialScheme?: "light" | "dark" | null;
}

declare global {
  interface Window {
    tivano?: TivanoApi;
  }
}

export type WeatherFlashStatus = "done" | "error" | "interrupted";

/** How long a finish-signal weather flash stays visible in the live snapshot
 *  so Porthole (8s hold) and Full window (7.3s pulse) catch on-screen turns. */
export const WEATHER_FLASH_MS = 1000;

export interface ClientView {
  snapshot: Snapshot | null;
  /** Last surfaced invoke/apply error; shown in the global error banner. */
  lastError: string | null;
  /** Transient finish flashes for threads whose turn ended on screen. */
  weatherFlashes?: Readonly<Record<string, WeatherFlashStatus>>;
}

interface Draft {
  text: string;
  /** Bumped on every edit; a send clears only the version it captured. */
  version: number;
  /** F05: picked slash command — a chip in the composer, the first word
   *  of what goes out (frozen ComposerDraft.command). */
  command?: DraftCommand;
  /** F05: attachment chips — display descriptors only; main keeps the
   *  library-copy records and consumes them on the next sendTurn. */
  attachments?: AttachmentRef[];
  /** F04: reply quotes — chips above the chat box that serialize ahead
   *  of the typed words as `> ` blockquote lines (frozen ReplyQuote). */
  quotes?: ReplyQuote[];
}

/** A sent prompt whose engine turn has not opened yet. Renderer-only,
 * replaced verbatim by the persisted user row; translates the contract of
 * v3.5.1 ThreadRuntime+Submission.swift's OutgoingMessage. */
export interface OutgoingDraftMessage {
  id: string;
  text: string;
  attachments: AttachmentRef[];
  ts: number;
}

type InvokeFn = (channel: RequestChannel, payload: unknown) => Promise<unknown>;

export class ClientStore {
  snapshot: Snapshot | null = null;
  lastError: string | null = null;
  /** Cached subscription view — useSyncExternalStore re-reads by reference. */
  view: ClientView = { snapshot: null, lastError: null, weatherFlashes: {} };
  private listeners = new Set<() => void>();
  /** Events received before the snapshot lands — filtered by rev at hydrate. */
  private buffered: AppEvent[] = [];
  private snapshotRev = -1;
  /** Bumped per hydration cycle so a stale (unmounted) cycle can't land. */
  private hydrateGen = 0;
  private drafts = new Map<string, Draft>();
  /** F09: per-thread "editing an earlier message" state — set by the
   *  message popover's Edit-from-here row; sendDraft reroutes to
   *  threads:resend while it is set. Ephemeral like drafts. */
  private editTargets = new Map<string, { turnId: string; messageId: string }>();
  private pendingSends = new Set<string>();
  private outgoing = new Map<string, OutgoingDraftMessage[]>();
  private outgoingSeq = 0;
  /** P0-21 quick sends waiting for their default worktree, keyed by the
   *  new thread. The fingerprint is the frozen untouched-draft check: an
   *  edit, removed chip, quote/command, deletion, or already-started turn
   *  means the delayed send must not take the user's composer. */
  private pendingQuickSends = new Map<string, {
    text: string;
    attachmentIds: string[];
    command?: DraftCommand;
    deadline: number;
    timer: ReturnType<typeof setTimeout>;
  }>();
  /** The draft version each in-flight send submitted — lets turn-unsent
   *  tell "the composer still holds exactly this send" (the rollback is
   *  already sitting in the box) from "the user typed meanwhile". */
  private sentVersions = new Map<string, number>();
  /** F20: threads waiting for a usage-limit reset (ephemeral mirror). */
  limitResumes: Record<string, number> = {};
  /** P2-63: paced notification timers for non-visible streaming panels/threads. */
  private pacedNotifyTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** P2-47: transient weather flashes for on-screen turn completions. */
  private flashTimers = new Map<string, { status: WeatherFlashStatus; timer: ReturnType<typeof setTimeout> }>();
  private cachedWeatherFlashes: Readonly<Record<string, WeatherFlashStatus>> = {};
  /** P2-51: latest OS system-accent update observed before/after hydrate. */
  private pendingSystemAccentColor: string | null | undefined = undefined;
  /** P1-55: latest provider-probe AppInfo observed before hydration. */
  private pendingAppInfo: import("../shared/types").AppInfo | undefined = undefined;
  /** P2-01: per-thread next-prompt predictions + sequence tokens to drop stale replies. */
  private predictions = new Map<string, string>();
  private predictionSeq = new Map<string, number>();
  /** P2-30: attended sends — UI scroll-follow listens here so queued or
   *  engine-injected turns never count as a user's deliberate send. */
  private attendedSendListeners = new Set<(threadId: string) => void>();
  /** P1-52: the shell listens for activated local-app drafts so it can
   *  leave Settings and focus the target composer after the mutation. */
  private draftActivationListeners = new Set<(threadId: string) => void>();
  private readonly invoke: InvokeFn;

  constructor(invoke?: InvokeFn) {
    this.invoke = invoke ?? ((c, p) => api().invoke(c, p));
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private publish(): void {
    this.view = {
      snapshot: this.snapshot,
      lastError: this.lastError,
      weatherFlashes: this.cachedWeatherFlashes,
    };
  }

  private notify(): void {
    this.publish();
    for (const fn of this.listeners) fn();
  }

  /** P1-52: subscribe when a local-app draft asks for composer focus. */
  onDraftAppendActivation(fn: (threadId: string) => void): () => void {
    this.draftActivationListeners.add(fn);
    return () => this.draftActivationListeners.delete(fn);
  }

  /** P2-30: subscribe to accepted attended sends for a thread. */
  onAttendedSend(fn: (threadId: string) => void): () => void {
    this.attendedSendListeners.add(fn);
    return () => this.attendedSendListeners.delete(fn);
  }

  /** P2-30: main accepted a send the user deliberately submitted. */
  markAttendedSend(threadId: string): void {
    for (const fn of this.attendedSendListeners) fn(threadId);
  }

  /** Open a hydration cycle: events buffer until hydrate() lands the snapshot. */
  beginHydration(): number {
    this.buffered = [];
    this.snapshotRev = -1;
    this.pendingSystemAccentColor = undefined;
    this.pendingAppInfo = undefined;
    return ++this.hydrateGen;
  }

  /** Entry point for the preload event subscription. */
  onBridgeEvent(e: AppEvent): void {
    // P2-63: main-originated window/memory signals do not carry a store rev.
    if (e.type === "window-activity") {
      setWindowActive(e.active);
      if (e.active) this.flushStreamPacing();
      return;
    }
    if (e.type === "memory-pressure") {
      clearMarkdownCache();
      emitMemoryPressure(e.critical);
      return;
    }
    if (e.type === "app-info-changed") {
      this.pendingAppInfo = e.info;
      if (this.snapshot) {
        this.snapshot = { ...this.snapshot, info: e.info };
        this.notify();
      }
      return;
    }
    if (e.type === "system-accent-changed") {
      this.pendingSystemAccentColor = e.accentColor;
      if (this.snapshot) {
        this.snapshot = {
          ...this.snapshot,
          info: { ...this.snapshot.info, systemAccentColor: e.accentColor },
        };
        this.notify();
      }
      return;
    }
    if (this.snapshotRev < 0) {
      this.buffered.push(e);
      return;
    }
    if ((e.rev ?? -1) > this.snapshotRev) this.apply(e);
  }

  /** Land the snapshot for cycle `gen`, then replay only newer events. */
  hydrate(s: Snapshot, gen: number): void {
    if (gen !== this.hydrateGen) return; // superseded cycle (StrictMode replay)
    for (const id of this.pacedNotifyTimers.values()) clearTimeout(id);
    this.pacedNotifyTimers.clear();
    this.clearAllWeatherFlashes();
    this.clearAllPredictions();
    const withAccent =
      this.pendingSystemAccentColor !== undefined
        ? { ...s, info: { ...s.info, systemAccentColor: this.pendingSystemAccentColor } }
        : s;
    const pendingProbeInfo = this.pendingAppInfo
      ? this.pendingSystemAccentColor !== undefined
        ? {
            ...this.pendingAppInfo,
            // app-info and accent notifications are independent channels;
            // keep the newest accent even when the provider probe landed first.
            systemAccentColor: this.pendingSystemAccentColor,
          }
        : this.pendingAppInfo
      : undefined;
    this.snapshot = pendingProbeInfo
      ? { ...withAccent, info: pendingProbeInfo }
      : withAccent;
    this.snapshotRev = s.rev;
    this.limitResumes = { ...(s.limitResumesAt ?? {}) };
    for (const e of this.buffered) {
      this.onBridgeEvent(e);
    }
    this.buffered = [];
    this.notify();
  }

  reportError(message: string): void {
    this.lastError = message;
    this.notify();
  }

  clearError(): void {
    if (!this.lastError) return;
    this.lastError = null;
    this.notify();
  }

  // ---- per-thread drafts & predictions -----------------------------------

  prediction(threadId: string): string | undefined {
    return this.predictions.get(threadId);
  }

  dismissPrediction(threadId: string): void {
    this.clearPrediction(threadId, true);
  }

  acceptPrediction(threadId: string): boolean {
    const pred = this.predictions.get(threadId);
    if (!pred) return false;
    this.clearPrediction(threadId, false);
    this.setDraft(threadId, pred);
    return true;
  }

  private clearPrediction(threadId: string, notifyAfter: boolean): void {
    this.predictionSeq.set(threadId, (this.predictionSeq.get(threadId) ?? 0) + 1);
    const had = this.predictions.delete(threadId);
    if (had && notifyAfter) this.notify();
  }

  private clearAllPredictions(): void {
    this.predictions.clear();
    for (const id of this.predictionSeq.keys()) {
      this.predictionSeq.set(id, (this.predictionSeq.get(id) ?? 0) + 1);
    }
    for (const t of this.snapshot?.threads ?? []) {
      this.predictionSeq.set(t.id, (this.predictionSeq.get(t.id) ?? 0) + 1);
    }
  }

  private canShowPrediction(threadId: string, turnId: string): boolean {
    const s = this.snapshot;
    if (
      !s ||
      s.readOnly ||
      s.settings.textGeneration === "off" ||
      s.settings.promptPredictionsEnabled === false
    ) {
      return false;
    }
    const t = this.thread(threadId);
    if (!t || t.isArchived || t.hydraHead || t.isInPanel) return false;
    if (t.turn?.id !== turnId || t.turn.status !== "done") return false;
    if ((t.followUps?.length ?? 0) > 0) return false;
    if (this.limitResumes[threadId] !== undefined) return false;
    if (this.pendingSends.has(threadId) || this.editTargets.has(threadId)) return false;
    const leadBusy = s.threads.some(
      (x) =>
        x.hydraHead?.leadId === threadId &&
        (x.hydraHead.status === "running" || x.hydraHead.landingPending === true),
    );
    if (leadBusy) return false;
    const d = this.drafts.get(threadId);
    if (
      d &&
      (d.text !== "" ||
        d.command !== undefined ||
        (d.attachments?.length ?? 0) > 0 ||
        (d.quotes?.length ?? 0) > 0)
    ) {
      return false;
    }
    return true;
  }

  private schedulePrediction(threadId: string, turnId: string): void {
    const seq = this.predictionSeq.get(threadId) ?? 0;
    queueMicrotask(() => {
      if ((this.predictionSeq.get(threadId) ?? 0) !== seq) return;
      if (!this.canShowPrediction(threadId, turnId)) return;
      try {
        void this.invoke("threads:predict-next", { threadId, turnId })
          .then((res) => {
            const pred =
              typeof res === "object" && res !== null
                ? (res as { prediction?: unknown }).prediction
                : undefined;
            if (typeof pred !== "string" || !pred) return;
            if ((this.predictionSeq.get(threadId) ?? 0) !== seq) return;
            if (!this.canShowPrediction(threadId, turnId)) return;
            this.predictions.set(threadId, pred);
            this.notify();
          })
          .catch(() => {});
      } catch {
        /* ignore synchronous invoke faults */
      }
    });
  }

  draft(threadId: string): string {
    return this.drafts.get(threadId)?.text ?? "";
  }

  draftCommand(threadId: string): DraftCommand | undefined {
    return this.drafts.get(threadId)?.command;
  }

  setDraftCommand(threadId: string, command: DraftCommand | undefined): void {
    const prev = this.drafts.get(threadId);
    if (command) {
      this.clearPrediction(threadId, false);
      // Frozen ComposerDraft: the command chip rides alongside the typed
      // words (outgoingText prefixes "/name" to the body). Picking a skill
      // never discards the sentence around its typed slash token.
      this.drafts.set(threadId, {
        text: prev?.text ?? "",
        version: (prev?.version ?? 0) + 1,
        command,
        ...(prev?.attachments ? { attachments: prev.attachments } : {}),
        ...(prev?.quotes ? { quotes: prev.quotes } : {}),
      });
    } else if (prev?.command) {
      this.clearPrediction(threadId, false);
      this.drafts.set(threadId, {
        text: prev.text,
        version: prev.version + 1,
        ...(prev.attachments ? { attachments: prev.attachments } : {}),
        ...(prev.quotes ? { quotes: prev.quotes } : {}),
      });
    } else {
      return;
    }
    this.notify();
  }

  draftAttachments(threadId: string): AttachmentRef[] {
    return this.drafts.get(threadId)?.attachments ?? [];
  }

  draftQuotes(threadId: string): ReplyQuote[] {
    return this.drafts.get(threadId)?.quotes ?? [];
  }

  /** F04 "Add to reply" — frozen messageActions: a quote identical to
   *  one already held is not added twice. */
  addDraftQuote(threadId: string, text: string): void {
    const prev = this.drafts.get(threadId);
    if (prev?.quotes?.some((q) => q.text === text)) return;
    this.clearPrediction(threadId, false);
    this.drafts.set(threadId, {
      text: prev?.text ?? "",
      version: (prev?.version ?? 0) + 1,
      ...(prev?.command ? { command: prev.command } : {}),
      ...(prev?.attachments ? { attachments: prev.attachments } : {}),
      quotes: [...(prev?.quotes ?? []), makeQuote(text)],
    });
    this.notify();
  }

  removeDraftQuote(threadId: string, id: string): void {
    const prev = this.drafts.get(threadId);
    if (!prev?.quotes?.some((q) => q.id === id)) return;
    this.drafts.set(threadId, {
      text: prev.text,
      version: prev.version + 1,
      ...(prev.command ? { command: prev.command } : {}),
      ...(prev.attachments ? { attachments: prev.attachments } : {}),
      quotes: prev.quotes!.filter((q) => q.id !== id),
    });
    this.notify();
  }

  /** F05: ask main to show the file dialog and copy the picks into the
   *  library; returns what was attached plus the over-cap drop count
   *  (frozen "left out" notice input). Never rejects — the error lands
   *  in the banner like every other invoke. */
  async attachFiles(
    threadId: string,
  ): Promise<{ attached: AttachmentRef[]; dropped: number; canceled?: boolean }> {
    try {
      const r = (await this.invoke("attachments:pick", { threadId })) as {
        attached: AttachmentRef[];
        dropped: number;
        canceled?: boolean;
      };
      const prev = this.drafts.get(threadId);
      if (r.attached.length > 0) {
        this.clearPrediction(threadId, false);
        this.drafts.set(threadId, {
          text: prev?.text ?? "",
          version: (prev?.version ?? 0) + 1,
          ...(prev?.command ? { command: prev.command } : {}),
          attachments: [...(prev?.attachments ?? []), ...r.attached],
          ...(prev?.quotes ? { quotes: prev.quotes } : {}),
        });
        this.notify();
      }
      return r;
    } catch (e) {
      this.reportError(e instanceof Error ? e.message : String(e));
      return { attached: [], dropped: 0 };
    }
  }

  /** F05 paste/drop: the renderer ships the bytes it already holds —
   *  never a path — so the channel grants no file-read primitive. */
  async attachBlobs(
    threadId: string,
    files: { name: string; data: Uint8Array }[],
  ): Promise<{ attached: AttachmentRef[]; dropped: number }> {
    try {
      const r = (await this.invoke("attachments:add-blob", { threadId, files })) as {
        attached: AttachmentRef[];
        dropped: number;
      };
      const prev = this.drafts.get(threadId);
      if (r.attached.length > 0) {
        this.clearPrediction(threadId, false);
        this.drafts.set(threadId, {
          text: prev?.text ?? "",
          version: (prev?.version ?? 0) + 1,
          ...(prev?.command ? { command: prev.command } : {}),
          attachments: [...(prev?.attachments ?? []), ...r.attached],
          ...(prev?.quotes ? { quotes: prev.quotes } : {}),
        });
        this.notify();
      }
      return r;
    } catch (e) {
      this.reportError(e instanceof Error ? e.message : String(e));
      return { attached: [], dropped: 0 };
    }
  }

  /** F05 downloads popover: ids from `downloads:list` attach through
   *  main's path resolution — the renderer holds only opaque ids and
   *  names, exactly like the dialog flow's descriptors. */
  async attachDownloads(
    threadId: string,
    ids: string[],
  ): Promise<{ attached: AttachmentRef[]; dropped: number; unresolved?: number }> {
    try {
      const r = (await this.invoke("downloads:attach", { threadId, ids })) as {
        attached: AttachmentRef[];
        dropped: number;
        unresolved?: number;
      };
      const prev = this.drafts.get(threadId);
      if (r.attached.length > 0) {
        this.clearPrediction(threadId, false);
        this.drafts.set(threadId, {
          text: prev?.text ?? "",
          version: (prev?.version ?? 0) + 1,
          ...(prev?.command ? { command: prev.command } : {}),
          attachments: [...(prev?.attachments ?? []), ...r.attached],
          ...(prev?.quotes ? { quotes: prev.quotes } : {}),
        });
        this.notify();
      }
      return r;
    } catch (e) {
      this.reportError(e instanceof Error ? e.message : String(e));
      return { attached: [], dropped: 0 };
    }
  }

  async removeDraftAttachment(threadId: string, id: string): Promise<void> {
    const prev = this.drafts.get(threadId);
    if (prev?.attachments?.some((a) => a.id === id)) {
      this.drafts.set(threadId, {
        text: prev.text,
        version: prev.version + 1,
        ...(prev.command ? { command: prev.command } : {}),
        attachments: prev.attachments.filter((a) => a.id !== id),
        ...(prev.quotes ? { quotes: prev.quotes } : {}),
      });
      this.notify();
    }
    try {
      await this.invoke("attachments:remove", { threadId, id });
    } catch (e) {
      this.reportError(e instanceof Error ? e.message : String(e));
    }
  }

  isPending(threadId: string): boolean {
    return this.pendingSends.has(threadId);
  }

  /** P1-52 frozen draftAppend mutation. The event is already validated
   *  main-side; append its trimmed text and atomically merged attachment
   *  descriptors in one draft assignment, preserving user-owned command and
   *  quote chips exactly like an ordinary edit does. */
  private appendExternalDraft(
    threadId: string,
    text: string,
    attachments?: AttachmentRef[],
  ): void {
    const prev = this.drafts.get(threadId);
    const merged = [...(prev?.attachments ?? [])];
    const seen = new Set(merged.map((a) => a.id));
    for (const attachment of attachments ?? []) {
      if (!seen.has(attachment.id)) {
        seen.add(attachment.id);
        merged.push({ ...attachment });
      }
    }
    this.clearPrediction(threadId, false);
    this.drafts.set(threadId, {
      text: joinedDraftText(prev?.text ?? "", text),
      version: (prev?.version ?? 0) + 1,
      ...(prev?.command ? { command: prev.command } : {}),
      ...(merged.length ? { attachments: merged } : {}),
      ...(prev?.quotes ? { quotes: prev.quotes } : {}),
    });
    this.notify();
  }

  setDraft(threadId: string, text: string): void {
    const prev = this.drafts.get(threadId);
    if (prev?.text === text) return;
    this.clearPrediction(threadId, false);
    this.drafts.set(threadId, {
      text,
      version: (prev?.version ?? 0) + 1,
      ...(prev?.command ? { command: prev.command } : {}),
      ...(prev?.attachments ? { attachments: prev.attachments } : {}),
      ...(prev?.quotes ? { quotes: prev.quotes } : {}),
    });
    this.notify();
  }

  /** P1-44: restore both the user prompt text and staged draft
   *  attachments onto a newly created "before" branch thread. */
  restoreBranchDraft(
    threadId: string,
    text: string,
    attachments?: AttachmentRef[],
    command?: DraftCommand,
  ): void {
    const prev = this.drafts.get(threadId);
    this.clearPrediction(threadId, false);
    this.drafts.set(threadId, {
      text,
      version: (prev?.version ?? 0) + 1,
      ...(command ? { command: { ...command } } : {}),
      ...(attachments?.length
        ? { attachments: attachments.map((a) => ({ ...a })) }
        : {}),
    });
    this.notify();
  }

  private clearPendingQuickSend(threadId: string): void {
    const pending = this.pendingQuickSends.get(threadId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingQuickSends.delete(threadId);
  }

  private armPendingQuickSend(
    threadId: string,
    text: string,
    attachments?: AttachmentRef[],
    command?: DraftCommand,
  ): void {
    this.clearPendingQuickSend(threadId);
    const deadline = Date.now() + 120_000;
    const timer = setTimeout(() => {
      this.pendingQuickSends.delete(threadId);
    }, 120_000);
    this.pendingQuickSends.set(threadId, {
      text,
      attachmentIds: (attachments ?? []).map((a) => a.id),
      ...(command ? { command: { ...command } } : {}),
      deadline,
      timer,
    });
    // The worktree can have landed in the same event batch before the
    // draft handoff; the first check must not wait for another update.
    this.maybeSendQuickDraft(threadId);
  }

  private quickDraftUntouched(
    threadId: string,
    pending: { text: string; attachmentIds: string[]; command?: DraftCommand },
  ): boolean {
    const thread = this.thread(threadId);
    if (!thread || thread.turn || thread.hasStartedTurn === true) return false;
    const draft = this.drafts.get(threadId);
    const sameCommand =
      (!pending.command && !draft?.command) ||
      (!!pending.command &&
        !!draft?.command &&
        pending.command.name === draft.command.name &&
        pending.command.detail === draft.command.detail &&
        pending.command.isBuiltIn === draft.command.isBuiltIn);
    if (!draft || draft.text !== pending.text || !sameCommand || (draft.quotes?.length ?? 0) > 0)
      return false;
    const ids = (draft.attachments ?? []).map((a) => a.id);
    return ids.length === pending.attachmentIds.length &&
      ids.every((id, index) => id === pending.attachmentIds[index]);
  }

  private maybeSendQuickDraft(threadId: string): void {
    const pending = this.pendingQuickSends.get(threadId);
    if (!pending) return;
    const thread = this.thread(threadId);
    if (!thread?.worktreeDir) return;
    if (Date.now() >= pending.deadline || !this.quickDraftUntouched(threadId, pending)) {
      this.clearPendingQuickSend(threadId);
      return;
    }
    this.clearPendingQuickSend(threadId);
    void this.sendDraft(threadId);
  }

  outgoingMessages(threadId: string): OutgoingDraftMessage[] {
    return this.outgoing.get(threadId) ?? [];
  }

  private showOutgoing(threadId: string, text: string, attachments: AttachmentRef[] | undefined): OutgoingDraftMessage | null {
    if (!text.trim() && !(attachments?.length)) return null;
    this.outgoingSeq += 1;
    const message: OutgoingDraftMessage = {
      id: `outgoing-${this.outgoingSeq}`,
      text,
      attachments: (attachments ?? []).map((a) => ({ ...a })),
      ts: Date.now(),
    };
    this.outgoing.set(threadId, [...(this.outgoing.get(threadId) ?? []), message].slice(-4));
    this.notify();
    return message;
  }

  private discardOutgoing(threadId: string, id: string | undefined): void {
    if (!id) return;
    const kept = (this.outgoing.get(threadId) ?? []).filter((m) => m.id !== id);
    if (kept.length) this.outgoing.set(threadId, kept);
    else this.outgoing.delete(threadId);
  }

  private reconcileOutgoing(thread: ChatThread): void {
    const list = this.outgoing.get(thread.id);
    if (!list?.length) return;
    const userRows = thread.messages.filter((m) => m.role === "user");
    const adopted = new Set<string>();
    const kept = list.filter((out) => {
      const match = userRows.find((m) =>
        !adopted.has(m.id) && m.content === out.text && m.ts >= out.ts,
      );
      if (!match) return true;
      adopted.add(match.id);
      return false;
    });
    if (kept.length === list.length) return;
    if (kept.length) this.outgoing.set(thread.id, kept);
    else this.outgoing.delete(thread.id);
  }

  /**
   * Send this thread's current draft. The thread id, text and draft
   * version are captured up-front: success clears the draft only if it is
   * still the submitted version (text typed mid-flight is never lost),
   * failure keeps it entirely. Concurrent sends for the same thread are
   * refused via pendingSends. Never rejects — errors surface in the banner.
   */
  /** Frozen ComposerDraft.outgoingText: reply quotes lead as `> `
   *  blockquote lines, a picked command becomes the "/name" head. */
  private outgoingText(d: Draft): string {
    return serializeOutgoing(d.quotes ?? [], d.text.trim(), d.command);
  }

  async sendDraft(threadId: string): Promise<void> {
    const d = this.drafts.get(threadId);
    const text = d ? this.outgoingText(d) : "";
    // F05: an attachment-carried draft is sendable with no typed text
    // (frozen draft.isEmpty counts attachments).
    if ((!text && !(d?.attachments?.length)) || this.pendingSends.has(threadId)) return;
    this.clearPrediction(threadId, false);
    const version = d!.version;
    this.pendingSends.add(threadId);
    this.sentVersions.set(threadId, version);
    this.notify();
    // F09/F06 local commands — frozen handleLocalCommand: "/plan" toggles
    // the interaction mode on every provider; "/compact" runs only where
    // the provider supports it, elsewhere it falls through to a send.
    const threadProvider = this.snapshot?.threads.find((t) => t.id === threadId)?.provider;
    const command =
      text === "/plan"
        ? "plan"
        : text === "/compact" && mainReportedSupportsCompact(this.snapshot?.info, threadProvider)
          ? "compact"
          : null;
    try {
      if (command === "plan") {
        const cur =
          this.snapshot?.threads.find((t) => t.id === threadId)?.interactionMode ?? "build";
        // Frozen handleLocalCommand: the use is recorded before dispatch.
        await this.invoke("slash:record", { name: "plan" });
        await this.invoke("threads:set-interaction-mode", {
          threadId,
          mode: cur === "plan" ? "build" : "plan",
        });
      } else if (command === "compact") {
        await this.invoke("threads:compact", { threadId });
      } else {
        const target = this.editTargets.get(threadId);
        if (target) {
          // F09 resend: rewind to before the edited turn, then send.
          const optimistic = this.showOutgoing(threadId, text, d?.attachments);
          try {
            await this.invoke("threads:resend", { threadId, turnId: target.turnId, text });
          } catch (error) {
            this.discardOutgoing(threadId, optimistic?.id);
            throw error;
          }
          this.editTargets.delete(threadId);
          this.reportEditState(threadId, false);
          this.markAttendedSend(threadId);
        } else {
          const optimistic = this.showOutgoing(threadId, text, d?.attachments);
          try {
            await this.invoke("turns:send", { threadId, text });
          } catch (error) {
            this.discardOutgoing(threadId, optimistic?.id);
            throw error;
          }
          this.markAttendedSend(threadId);
        }
      }
      const cur = this.drafts.get(threadId);
      if (cur && cur.version === version) this.drafts.delete(threadId);
    } catch (e) {
      this.reportError(e instanceof Error ? e.message : String(e));
    } finally {
      this.pendingSends.delete(threadId);
      this.sentVersions.delete(threadId);
      this.notify();
    }
  }

  /** F08: same draft-clear discipline as sendDraft — success clears the
   *  submitted version only; text typed mid-flight is never lost. */
  private async draftTo(threadId: string, channel: "followUps:enqueue" | "followUps:interrupt-send", optimisticBubble = false): Promise<void> {
    const d = this.drafts.get(threadId);
    const text = d ? this.outgoingText(d) : "";
    if (!text || this.pendingSends.has(threadId)) return;
    this.clearPrediction(threadId, false);
    const version = d!.version;
    this.pendingSends.add(threadId);
    const optimistic = optimisticBubble ? this.showOutgoing(threadId, text, d?.attachments) : null;
    this.notify();
    try {
      await this.invoke(channel, { threadId, text });
      if (channel === "followUps:interrupt-send") this.markAttendedSend(threadId);
      const cur = this.drafts.get(threadId);
      if (cur && cur.version === version) this.drafts.delete(threadId);
    } catch (e) {
      this.discardOutgoing(threadId, optimistic?.id);
      this.reportError(e instanceof Error ? e.message : String(e));
    } finally {
      this.pendingSends.delete(threadId);
      this.notify();
    }
  }

  /** F09 edit-from-here: mark the composer as editing an earlier turn.
   *  The message text is prefilled by the caller; sending rewinds first. */
  beginEdit(threadId: string, turnId: string, messageId: string, text: string): void {
    this.editTargets.set(threadId, { turnId, messageId });
    this.reportEditState(threadId, true);
    this.setDraft(threadId, text);
    this.notify();
  }

  /** Mirror only the presence of message editing to main for the frozen
   *  draftAppend gate. Errors are intentionally quiet: editing must never
   *  fail because an admission mirror could not be updated. */
  private reportEditState(threadId: string, editing: boolean): void {
    void this.invoke("threads:edit-state", { threadId, editing }).catch(() => {});
  }

  editTarget(threadId: string): { turnId: string; messageId: string } | undefined {
    return this.editTargets.get(threadId);
  }

  clearEditTarget(threadId: string): void {
    if (this.editTargets.delete(threadId)) {
      this.reportEditState(threadId, false);
      this.notify();
    }
  }

  /** Queue the draft behind the running turn (Cmd/Ctrl+Enter parity). */
  async queueDraft(threadId: string): Promise<void> {
    await this.draftTo(threadId, "followUps:enqueue");
  }

  /** Enter while a turn runs: stop it and send as soon as the stop lands. */
  async interruptSendDraft(threadId: string): Promise<void> {
    await this.draftTo(threadId, "followUps:interrupt-send", true);
  }

  private dropThreadState(threadId: string): void {
    this.clearPacedTimer(threadId);
    this.clearWeatherFlash(threadId, false);
    this.clearPrediction(threadId, false);
    this.clearPendingQuickSend(threadId);
    this.drafts.delete(threadId);
    if (this.editTargets.delete(threadId)) this.reportEditState(threadId, false);
    this.pendingSends.delete(threadId);
    this.outgoing.delete(threadId);
    if (this.snapshot?.threadDirectories) delete this.snapshot.threadDirectories[threadId];
  }

  private rebuildWeatherFlashes(): void {
    const next: Record<string, WeatherFlashStatus> = {};
    for (const [id, entry] of this.flashTimers) next[id] = entry.status;
    this.cachedWeatherFlashes = next;
  }

  private setWeatherFlash(threadId: string, status: WeatherFlashStatus): void {
    const prev = this.flashTimers.get(threadId);
    if (prev) clearTimeout(prev.timer);
    const timer = setTimeout(() => {
      this.clearWeatherFlash(threadId, true);
    }, WEATHER_FLASH_MS);
    this.flashTimers.set(threadId, { status, timer });
    this.rebuildWeatherFlashes();
  }

  private clearWeatherFlash(threadId: string, notifyAfter: boolean): void {
    const prev = this.flashTimers.get(threadId);
    if (!prev) return;
    clearTimeout(prev.timer);
    this.flashTimers.delete(threadId);
    this.rebuildWeatherFlashes();
    if (notifyAfter) this.notify();
  }

  private clearAllWeatherFlashes(): void {
    if (this.flashTimers.size === 0) return;
    for (const entry of this.flashTimers.values()) clearTimeout(entry.timer);
    this.flashTimers.clear();
    this.cachedWeatherFlashes = {};
  }

  // ---- event application ------------------------------------------------

  apply(event: AppEvent): void {
    const s = this.snapshot;
    if (!s) return;
    if (event.rev !== undefined) {
      if (event.rev <= this.snapshotRev) return;
      this.snapshotRev = event.rev;
    }
    switch (event.type) {
      case "snapshot":
        this.clearAllWeatherFlashes();
        this.clearAllPredictions();
        this.snapshot = event.snapshot;
        this.snapshotRev = event.snapshot.rev;
        this.notify();
        return;
      case "thread-search-indexed":
        // Carries no store state — search surfaces subscribe through
        // useThreadSearchIndexRevision instead. Falling through to the
        // generic notify would re-render the whole shell on every
        // background backfill batch.
        return;
    }
    // Mutate first, then publish a new top-level reference so
    // useSyncExternalStore sees the change. Nested objects are shared.
    switch (event.type) {
      case "project-added":
        s.projects = [...s.projects.filter((p) => p.id !== event.project.id), event.project];
        break;
      case "project-updated":
        s.projects = s.projects.map((p) => (p.id === event.project.id ? event.project : p));
        break;
      case "project-removed":
        for (const t of s.threads) if (t.projectId === event.projectId) this.dropThreadState(t.id);
        s.projects = s.projects.filter((p) => p.id !== event.projectId);
        s.threads = s.threads.filter((t) => t.projectId !== event.projectId);
        break;
      case "thread-added":
        s.threads = [...s.threads.filter((t) => t.id !== event.thread.id), event.thread];
        break;
      case "thread-updated":
        this.reconcileOutgoing(event.thread);
        if (event.thread.isArchived || event.thread.turn?.status !== "done") {
          this.clearPrediction(event.thread.id, false);
        }
        if (
          event.thread.hasUnread ||
          event.thread.isArchived ||
          event.thread.turn?.status === "running" ||
          event.thread.turn?.status === "waiting-approval"
        ) {
          this.clearWeatherFlash(event.thread.id, false);
        }
        s.threads = s.threads.map((t) => (t.id === event.thread.id ? event.thread : t));
        break;
      case "thread-directory":
        s.threadDirectories = { ...(s.threadDirectories ?? {}), [event.threadId]: event.directory };
        break;
      case "thread-removed":
        this.dropThreadState(event.threadId);
        s.threads = s.threads.filter((t) => t.id !== event.threadId);
        break;
      case "thread-selected":
        s.selectedThreadId = event.threadId;
        if (event.threadId) {
          this.clearPacedTimer(event.threadId);
          this.clearWeatherFlash(event.threadId, false);
        }
        break;
      case "settings-changed":
        s.settings = event.settings;
        if (
          event.settings.textGeneration === "off" ||
          event.settings.promptPredictionsEnabled === false
        ) {
          this.clearAllPredictions();
        }
        break;
      case "app-state":
        if (event.readOnly) s.readOnly = true;
        else delete s.readOnly;
        break;
      case "slash-recorded":
        s.recentCommands = event.recentCommands;
        break;
      case "turn-chunk": {
        const t = this.thread(event.threadId);
        const turn = t?.turn;
        if (!t || !turn || turn.id !== event.turnId) return;
        if (event.seq <= turn.seq) return; // late/duplicate chunk
        turn.seq = event.seq;
        const m = t.messages.find((x) => x.id === turn.assistantMessageId);
        if (m) {
          if (event.content !== undefined) m.content = event.content;
          else if (event.delta !== undefined) m.content += event.delta;
        }
        // P2-63: non-visible panels/threads coalesce renderer notifications
        // (90ms for an open panel beside the chat, 1000ms for offscreen threads).
        if (s.selectedThreadId !== t.id) {
          const isOpenPanel =
            (t.isInPanel === true && t.parentThreadId === s.selectedThreadId) ||
            (t.hydraHead !== undefined && t.hydraHead.leadId === s.selectedThreadId);
          const delayMs = isOpenPanel ? 90 : 1000;
          this.snapshot = { ...s, rev: this.snapshotRev };
          if (!this.pacedNotifyTimers.has(t.id)) {
            const id = setTimeout(() => {
              this.pacedNotifyTimers.delete(t.id);
              this.notify();
            }, delayMs);
            this.pacedNotifyTimers.set(t.id, id);
          }
          return;
        }
        break;
      }
      case "turn-status": {
        this.clearPacedTimer(event.threadId);
        this.clearPrediction(event.threadId, false);
        if (event.status === "running" || event.status === "waiting-approval") {
          this.clearWeatherFlash(event.threadId, false);
        }
        const t = this.thread(event.threadId);
        const turn = t?.turn;
        if (!t || !turn || turn.id !== event.turnId) return;
        turn.status = event.status;
        if (event.error) turn.error = event.error;
        const m = t.messages.find((x) => x.id === turn.assistantMessageId);
        if (m && m.status === "streaming" && event.status !== "running" && event.status !== "waiting-approval")
          m.status = event.status === "done" ? "done" : event.status;
        if (event.status === "done") this.schedulePrediction(event.threadId, event.turnId);
        break;
      }
      case "finish-signal": {
        // F28 frozen turnFinished — the engine applied the
        // stillWorking/userStopped gates; here remains the on-screen check.
        // P2-47: also pulse a transient finish flash so the currently viewed
        // thread brings sun on finish / rain on failure without persisting unread.
        if (event.chime) playFinishChime();
        const t = this.thread(event.threadId);
        if (event.notify && t) maybeNotifyDone(this, t, event.notify, event.silent);
        if (event.notify && t && !t.hydraHead && !t.hasUnread) {
          const flashStatus: WeatherFlashStatus =
            event.notify === "failed"
              ? "error"
              : event.notify === "stopped"
                ? "interrupted"
                : "done";
          this.setWeatherFlash(t.id, flashStatus);
        }
        break;
      }
      case "attention-signal": {
        const t = this.thread(event.threadId);
        if (t) maybeNotifyAttention(this, t);
        break;
      }
      case "quick-draft": {
        // v2.2.34 quick chat handoff — the draft lands in the new full
        // chat's composer. A workspace-gated send additionally arms the
        // frozen untouched-draft check instead of letting main hijack a
        // composer the user may edit while the worktree is prepared.
        const target = event.threadId ?? s.selectedThreadId;
        if (target) {
          this.restoreBranchDraft(target, event.text, event.attachments, event.command);
          if (event.sendWhenWorktreeReady)
            this.armPendingQuickSend(target, event.text, event.attachments, event.command);
        }
        break;
      }
      case "draft-append": {
        this.appendExternalDraft(event.threadId, event.text, event.attachments);
        if (event.activate) {
          for (const fn of this.draftActivationListeners) fn(event.threadId);
        }
        break;
      }
      case "approval-requested": {
        const t = this.thread(event.threadId);
        const turn = t?.turn;
        if (!t || !turn || turn.id !== event.turnId) return;
        turn.approval = event.approval;
        break;
      }
      case "approval-resolved": {
        const t = this.thread(event.threadId);
        const turn = t?.turn;
        if (!t || !turn || turn.id !== event.turnId) return;
        turn.approval = event.approval;
        break;
      }
      case "limit-wait": {
        this.limitResumes[event.threadId] = event.resumeAt;
        break;
      }
      case "limit-wait-ended": {
        delete this.limitResumes[event.threadId];
        break;
      }
      case "thread-cue-state": {
        const states = { ...(s.threadCueStates ?? {}) };
        if (event.state.isGenerating === true || event.state.refreshError) {
          states[event.threadId] = event.state;
        } else {
          delete states[event.threadId];
        }
        if (Object.keys(states).length > 0) s.threadCueStates = states;
        else delete s.threadCueStates;
        break;
      }
      case "focus-activity": {
        s.activeTaskThreadIds = event.activeTaskThreadIds;
        s.attentionThreadIds = event.attentionThreadIds;
        s.parentsWithRunningHeads = event.parentsWithRunningHeads;
        break;
      }
      case "sleep-prevention-changed": {
        if (event.active) s.sleepPreventionActive = true;
        else delete s.sleepPreventionActive;
        break;
      }
      case "worktree-failed": {
        // F01: the default-workspace worktree failed — surface the
        // reason in the same banner an IPC rejection would use. A quick
        // send leaves its handed-off draft in place, exactly as frozen
        // opens the chat instead of discarding the words.
        this.clearPendingQuickSend(event.threadId);
        this.lastError = `worktree: ${event.reason}`;
        break;
      }
      case "worktree-removal-failed": {
        // Frozen deletionCleanup alert: the row is already gone, but keeping
        // the copy is only half the contract — the user must hear why.
        this.lastError = `Could not remove worktree: ${event.reason}`;
        break;
      }
      case "turn-unsent": {
        const stillOutgoing = this.outgoing.get(event.threadId)?.find((m) => m.text === event.text);
        if (stillOutgoing) this.discardOutgoing(event.threadId, stillOutgoing.id);
        // Frozen retainUnsentMessage: a send rolled back before reaching
        // a provider returns to the composer; when the composer already
        // holds a draft the text waits at the FRONT of the follow-up
        // queue instead, so nothing typed meanwhile is clobbered.
        const d = this.drafts.get(event.threadId);
        // The event lands BEFORE the turns:send reply — for the send
        // that just rolled back, the composer still holds exactly that
        // draft (same submitted version). That draft IS the restore:
        // bump its version so sendDraft's success-clear skips it, and
        // enqueue/re-set nothing — text, quotes and chips stay as they
        // were, no duplicates.
        const selfRollback =
          this.pendingSends.has(event.threadId) &&
          d !== undefined &&
          d.version === (this.sentVersions.get(event.threadId) ?? -1);
        if (selfRollback) {
          this.drafts.set(event.threadId, { ...d, version: d.version + 1 });
          break;
        }
        const composerBusy =
          !!d &&
          (!!(d.text ?? "").trim() ||
            (d.attachments?.length ?? 0) > 0 ||
            (d.quotes?.length ?? 0) > 0);
        if (!composerBusy) {
          this.setDraft(event.threadId, event.text);
        } else {
          this.invoke("followUps:enqueue", {
            threadId: event.threadId,
            text: event.text,
            front: true,
          }).catch((e) =>
            this.reportError(e instanceof Error ? e.message : String(e)),
          );
        }
        // Sent attachments come back to the draft strip — merge by id so
        // nothing the user picked is silently lost (they ride the queue
        // item only as text otherwise).
        if (event.attachments?.length) {
          const cur = this.drafts.get(event.threadId);
          const have = new Set((cur?.attachments ?? []).map((a) => a.id));
          const merged = [
            ...(cur?.attachments ?? []),
            ...event.attachments.filter((a) => !have.has(a.id)),
          ];
          this.drafts.set(event.threadId, {
            text: cur?.text ?? event.text,
            version: (cur?.version ?? 0) + 1,
            ...(cur?.command ? { command: cur.command } : {}),
            attachments: merged,
            ...(cur?.quotes ? { quotes: cur.quotes } : {}),
          });
        }
        break;
      }
    }
    this.snapshot = { ...s, rev: this.snapshotRev };
    if (event.type === "thread-updated") this.maybeSendQuickDraft(event.thread.id);
    this.notify();
  }

  private clearPacedTimer(threadId: string): void {
    const id = this.pacedNotifyTimers.get(threadId);
    if (id !== undefined) {
      clearTimeout(id);
      this.pacedNotifyTimers.delete(threadId);
    }
  }

  flushStreamPacing(): void {
    if (this.pacedNotifyTimers.size === 0) return;
    for (const id of this.pacedNotifyTimers.values()) clearTimeout(id);
    this.pacedNotifyTimers.clear();
    this.notify();
  }

  thread(id: string): ChatThread | undefined {
    return this.snapshot?.threads.find((t) => t.id === id);
  }
}

export function api(): TivanoApi {
  const bridge = window.tivano;
  if (!bridge) throw new Error("tivano bridge is not available");
  return bridge;
}

/** The one client store instance shared by the shell and callApi(). */
export const clientStore = new ClientStore();

/**
 * invoke() with uniform error surfacing: a rejected call lands in the
 * global error banner instead of vanishing into `void`. The promise is
 * re-thrown for callers that need the failure themselves.
 */
export async function callApi(channel: RequestChannel, payload: unknown): Promise<unknown> {
  try {
    return await api().invoke(channel, payload);
  } catch (e) {
    clientStore.reportError(e instanceof Error ? e.message : String(e));
    throw e;
  }
}

/**
 * Fire-and-forget invoke for event handlers: the rejection is consumed
 * here (already surfaced in the banner), so nothing escapes as an
 * unhandledrejection.
 */
export function tryCall(channel: RequestChannel, payload: unknown): void {
  callApi(channel, payload).catch(() => {});
}
