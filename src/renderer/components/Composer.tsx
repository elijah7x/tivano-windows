// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-10-29.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Composer: multiline input, Enter sends / Shift+Enter newline. While a
// turn runs (F08 frozen parity): Enter stops the turn and sends the
// moment the stop lands; Ctrl/Cmd+Enter or Queue steers behind it. The
// draft lives in the client store keyed by thread id — switching
// threads, remounts and failed sends never lose text.

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ChatThread, DownloadItem } from "../../shared/types";
import {
  builtinSlashCommands,
  slashQueryAt,
  slashSuggestions,
  type SlashCommand,
} from "../../shared/slashCommands";
import {
  EMPTY_MENTION_HISTORY,
  applyMentionBackspace,
  applyMentionDelete,
  applyMentionPaste,
  collectMentionCandidates,
  mentionEndsAt,
  mentionQueryAt,
  pushMentionHistory,
  redoMentionHistory,
  shiftMentionOccurrences,
  shiftResolvedMentionOccurrences,
  shiftMentionOccurrencesAcrossEdit,
  splitMentionSegments,
  undoMentionHistory,
  type MentionHistoryState,
  type MentionOccurrence,
} from "../../shared/fileMention";
import { quoteExcerpt } from "../../shared/replyQuote";
import { useT } from "../locale";
import { api, clientStore, tryCall } from "../client";
import { chordLabel, effectiveChord } from "../../shared/shortcuts";
import { AttachChip } from "./AttachChip";
import { MentionEditor, setMentionModelSelection } from "./MentionEditor";
import { ModelPicker } from "./ModelPicker";
import { RuntimeModePicker } from "./RuntimeModePicker";
import { FollowUpQueue } from "./FollowUpQueue";

/** F05: compact byte size for download rows — 1.2 MB / 340 KB / 512 B. */
function fmtSize(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

/** F19: compact token count — 12.8k under 1M, 1.2M above. */
function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

/** F19 context ring — the last provider-reported context-window reading.
 *  Click opens a small popover with the raw numbers. Absent entirely
 *  until a provider reports (no fabricated ring). */
function ContextMeter({ thread }: { thread: ChatThread }): React.JSX.Element | null {
  const t = useT();
  const [open, setOpen] = useState(false);
  const usage = thread.contextUsage;
  if (!usage) return null;
  const fraction =
    usage.windowTokens && usage.windowTokens > 0
      ? Math.min(Math.max(usage.usedTokens / usage.windowTokens, 0), 1)
      : null;
  const pct = fraction === null ? null : Math.round(fraction * 100);
  const R = 6;
  const CIRC = 2 * Math.PI * R;
  return (
    <span className="ctx-meter">
      <button
        className={`ctx-ring${pct !== null && pct > 85 ? " warn" : ""}`}
        title={
          pct !== null
            ? t("%@ of the context window used", `${pct}%`)
            : t("Context window")
        }
        aria-label={t("Context window")}
        onClick={() => setOpen((o) => !o)}
      >
        <svg width="17" height="17" viewBox="0 0 17 17" aria-hidden="true">
          <circle cx="8.5" cy="8.5" r={R} fill="none" className="ctx-track" />
          {fraction !== null && (
            <circle
              cx="8.5"
              cy="8.5"
              r={R}
              fill="none"
              className="ctx-fill"
              strokeDasharray={CIRC}
              strokeDashoffset={CIRC * (1 - fraction)}
              transform="rotate(-90 8.5 8.5)"
            />
          )}
        </svg>
      </button>
      {open && (
        <div className="ctx-pop" role="dialog" aria-label={t("Usage")}>
          <div className="ctx-pop-head">{t("Usage")}</div>
          <div className="ctx-pop-row">
            {usage.windowTokens
              ? t("%@ / %@ tokens", fmtTokens(usage.usedTokens), fmtTokens(usage.windowTokens))
              : t("%@ tokens used", fmtTokens(usage.usedTokens))}
          </div>
          {pct !== null && (
            <div className="ctx-pop-row dim">
              {t("%@ of the context window used", `${pct}%`)}
            </div>
          )}
        </div>
      )}
    </span>
  );
}

function toMentionMap(
  init?: ReadonlyMap<string, boolean> | Record<string, boolean>,
): Map<string, boolean> {
  if (!init) return new Map();
  if (init instanceof Map) return new Map(init);
  return new Map(Object.entries(init));
}

export function Composer(props: {
  thread: ChatThread;
  mode?: "mock" | "synthetic-stdio" | "codex";
  readOnly?: boolean;
  /** Optional pre-resolved mention paths (`path -> isDirectory`), used by
   *  component tests for SSR without an IPC round-trip. */
  initialResolvedMentions?: ReadonlyMap<string, boolean> | Record<string, boolean>;
}): React.JSX.Element {
  const t = useT();
  const { thread } = props;
  const running =
    thread.turn?.status === "running" ||
    thread.turn?.status === "waiting-approval";
  const text = clientStore.draft(thread.id);
  const command = clientStore.draftCommand(thread.id);
  const attachments = clientStore.draftAttachments(thread.id);
  const quotes = clientStore.draftQuotes(thread.id);
  // F09: non-undefined while "Edit from here" has armed the composer —
  // the next sendDraft reroutes to threads:resend and rewinds first.
  const editTarget = clientStore.editTarget(thread.id);
  const pending = clientStore.isPending(thread.id);
  const readOnly = !!props.readOnly;
  const [attachNote, setAttachNote] = useState<string | null>(null);

  const attachNoteFor = (dropped: number) =>
    setAttachNote(
      dropped === 0
        ? null
        : dropped === 1
          ? t("One file was left out: a message holds %d attachments", "8")
          : t("%d files were left out: a message holds %d attachments", String(dropped), "8"),
    );

  const attach = async () => {
    const r = await clientStore.attachFiles(thread.id);
    if (r.canceled) return;
    // Frozen attach(): the over-cap leftovers land as an inline notice.
    attachNoteFor(r.dropped);
  };

  // F05 downloads popover — frozen DownloadsPopover: the attach button
  // lists the newest downloads first (settings.recentDownloadsPicker,
  // default on); "Choose Files…" reaches the ordinary dialog.
  const dlPicker =
    clientStore.snapshot?.settings.recentDownloadsPicker !== false;
  const [dlOpen, setDlOpen] = useState(false);
  const [dlItems, setDlItems] = useState<DownloadItem[] | null>(null);
  const toggleDownloads = async () => {
    if (dlOpen) {
      setDlOpen(false);
      return;
    }
    setDlOpen(true);
    setDlItems(null);
    try {
      const items = (await api().invoke("downloads:list", {})) as DownloadItem[];
      setDlItems(items);
    } catch {
      setDlItems([]);
    }
  };
  const pickDownload = async (id: string) => {
    setDlOpen(false);
    const r = await clientStore.attachDownloads(thread.id, [id]);
    attachNoteFor(r.dropped);
  };

  // F05 paste/drop — frozen ComposerTextView.paste: file URLs and
  // textless image data attach instead of inserting text. The renderer
  // ships the bytes it already holds; a path never crosses the bridge.
  const attachFileList = async (list: FileList | File[]) => {
    const files: { name: string; data: Uint8Array }[] = [];
    for (const f of Array.from(list).slice(0, 32)) {
      try {
        const data = new Uint8Array(await f.arrayBuffer());
        const ext = f.type.startsWith("image/") ? f.type.slice(6).split(";")[0] : "";
        const name = f.name || (ext ? `pasted-image.${ext}` : `pasted-file-${files.length + 1}`);
        files.push({ name, data });
      } catch {
        // Unreadable files are skipped, like unreadable dialog picks.
      }
    }
    if (!files.length) return;
    const r = await clientStore.attachBlobs(thread.id, files);
    attachNoteFor(r.dropped);
  };

  // F05 slash + @-mention suggestions — frozen
  // ComposerView.SuggestionState: the whitespace-bounded word under the
  // caret opens the draft with "/" or begins with "@". Escape hides the
  // menu until the text changes.
  const taRef = useRef<HTMLTextAreaElement>(null);
  const richRef = useRef<HTMLDivElement>(null);
  const [caret, setCaret] = useState(0);
  const [selIdx, setSelIdx] = useState(0);
  const [dismissedText, setDismissedText] = useState<string | null>(null);

  // P2-44 inline file-mention chips: resolution data is a cache only.
  // Visible chips come exclusively from explicit tracked occurrences, so a
  // stale resolved path can never chipify ordinary typing on its own.
  const [resolvedMentions, setResolvedMentions] = useState<Map<string, boolean>>(() =>
    toMentionMap(props.initialResolvedMentions),
  );
  const resolvedMentionsRef = useRef(resolvedMentions);
  const replaceResolvedMentions = (next: Map<string, boolean>) => {
    resolvedMentionsRef.current = next;
    setResolvedMentions(next);
  };
  const mergeResolvedMentionEntries = (entries: Record<string, boolean>) => {
    const next = new Map(resolvedMentionsRef.current);
    for (const [path, isDirectory] of Object.entries(entries)) next.set(path, isDirectory);
    replaceResolvedMentions(next);
  };
  const mergeDetectedMentionOccurrences = (detected: readonly MentionOccurrence[]) => {
    if (detected.length === 0) return;
    mentionOccurrencesRef.current = [
      ...mentionOccurrencesRef.current.filter(
        (o) => !detected.some((d) => o.start < d.end && o.end > d.start),
      ),
      ...detected.map((o) => ({ ...o })),
    ].sort((a, b) => a.start - b.start);
  };
  const historyRef = useRef<MentionHistoryState>(EMPTY_MENTION_HISTORY);
  const lastThreadIdRef = useRef<string>(thread.id);
  const localTextRef = useRef<string>(text);
  const initialResolutionDoneRef = useRef(false);
  const resolutionEpochRef = useRef(0);
  const mentionContext = `${thread.id}\0${thread.projectId ?? ""}\0${thread.worktreeDir ?? ""}`;
  const mentionContextRef = useRef(mentionContext);
  const mentionOccurrencesRef = useRef<MentionOccurrence[]>([]);
  const renderedTextRef = useRef(text);

  useLayoutEffect(() => {
    if (mentionContextRef.current !== mentionContext) {
      mentionContextRef.current = mentionContext;
      lastThreadIdRef.current = thread.id;
      initialResolutionDoneRef.current = false;
      resolutionEpochRef.current += 1;
      historyRef.current = EMPTY_MENTION_HISTORY;
      mentionOccurrencesRef.current = [];
      replaceResolvedMentions(toMentionMap(props.initialResolvedMentions));
    }
  }, [mentionContext, thread.id, props.initialResolvedMentions]);
  // A submitted draft is deleted by the client store even when the global
  // Ctrl/Cmd+Enter dispatcher bypassed Composer's own send/queue handlers.
  // The explicit submission serial lets ordinary deletion of a lone chip keep
  // its undo entry instead of treating every empty draft as a send.
  const draftSubmissionSerial = clientStore.draftSubmissionSerial(thread.id);
  const lastDraftSubmissionSerialRef = useRef(draftSubmissionSerial);
  useEffect(() => {
    if (lastDraftSubmissionSerialRef.current !== draftSubmissionSerial) {
      lastDraftSubmissionSerialRef.current = draftSubmissionSerial;
      historyRef.current = EMPTY_MENTION_HISTORY;
      mentionOccurrencesRef.current = [];
      replaceResolvedMentions(new Map());
    }
  }, [draftSubmissionSerial]);

  // Resolve `@path` candidates only for the initial draft or externally
  // replaced drafts (thread switch, Toolbox reference, failed-send rollback).
  // Ordinary typing must never chipify a partial query underneath the user.
  // The layout effect reconstructs explicit occurrences synchronously after
  // resolution, before the rich editor can paint or focus stale DOM.
  useLayoutEffect(() => {
    const externalChange = text !== localTextRef.current;
    const shouldResolve = !initialResolutionDoneRef.current || externalChange;
    initialResolutionDoneRef.current = true;
    localTextRef.current = text;
    if (!shouldResolve) return;
    const epoch = ++resolutionEpochRef.current;
    mentionOccurrencesRef.current = [];
    replaceResolvedMentions(new Map());
    if (!text.includes("@")) return;
    const candidates = collectMentionCandidates(text);
    if (candidates.length === 0) return;
    const targetThread = thread.id;
    const targetContext = mentionContext;
    let live = true;
    void api()
      .invoke("mention:resolve", { threadId: targetThread, candidates })
      .then((r) => {
        if (!live || resolutionEpochRef.current !== epoch) return;
        if (mentionContextRef.current !== targetContext) return;
        const currentText = localTextRef.current;
        if (clientStore.draft(targetThread) !== currentText) return;
        const found = (r as { resolved?: Record<string, boolean> })?.resolved ?? {};
        const foundMap = new Map(Object.entries(found));
        const detected = shiftResolvedMentionOccurrences(text, currentText, foundMap);
        mergeDetectedMentionOccurrences(detected);
        mergeResolvedMentionEntries(found);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [text, thread.id, mentionContext]);
  const shiftedMentionOccurrences = shiftMentionOccurrences(
    mentionOccurrencesRef.current,
    renderedTextRef.current,
    text,
  );
  // SSR has no layout effect pass; scan the optional pre-resolved fixture only
  // for that first non-interactive paint. Mounted editing always uses tracked
  // occurrences so typed text never chipifies merely because a path is known.
  const scanInitialResolved = !initialResolutionDoneRef.current;
  const segments = splitMentionSegments(
    text,
    resolvedMentions,
    shiftedMentionOccurrences,
    scanInitialResolved,
  );
  useLayoutEffect(() => {
    mentionOccurrencesRef.current = segments
      .filter((s) => s.kind === "chip")
      .map((s) => ({ path: s.path, start: s.start, end: s.end }));
    renderedTextRef.current = text;
  }, [segments, text]);
  const hasChips = segments.some((s) => s.kind === "chip");
  const hadChipsRef = useRef(hasChips);

  useEffect(() => {
    const becameChipful = !hadChipsRef.current && hasChips;
    hadChipsRef.current = hasChips;
    if (!becameChipful || typeof document === "undefined") return;
    if (document.activeElement === taRef.current && richRef.current) {
      const pos = Math.max(0, Math.min(caret, text.length));
      richRef.current.focus();
      setMentionModelSelection(richRef.current, pos, pos);
    }
  }, [hasChips, caret, text]);

  const focusEditorAt = (pos: number, willHaveChips: boolean) => {
    const schedule =
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame
        : (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0);
    schedule(() => {
      if (willHaveChips && richRef.current) {
        richRef.current.focus();
        setMentionModelSelection(richRef.current, pos, pos);
      } else if (taRef.current) {
        taRef.current.focus();
        taRef.current.setSelectionRange(pos, pos);
      }
    });
  };

  const applyDraftChange = (
    nextText: string,
    nextCaret: number,
    opts?: {
      recordUndoFrom?: { text: string; caret: number; occurrences?: readonly MentionOccurrence[] };
      nextResolved?: Map<string, boolean>;
      nextOccurrences?: readonly MentionOccurrence[];
      edit?: { start: number; end: number; insertedLength: number };
    },
  ) => {
    if (opts?.recordUndoFrom) {
      historyRef.current = pushMentionHistory(historyRef.current, {
        ...opts.recordUndoFrom,
        occurrences: opts.recordUndoFrom.occurrences ?? mentionOccurrencesRef.current,
      });
    }
    mentionOccurrencesRef.current = opts?.nextOccurrences
      ? opts.nextOccurrences.map((o) => ({ ...o }))
      : opts?.edit
        ? shiftMentionOccurrencesAcrossEdit(
            mentionOccurrencesRef.current,
            opts.edit.start,
            opts.edit.end,
            opts.edit.insertedLength,
          )
        : shiftMentionOccurrences(mentionOccurrencesRef.current, text, nextText, nextCaret);
    localTextRef.current = nextText;
    renderedTextRef.current = nextText;
    clientStore.setDraft(thread.id, nextText);
    setCaret(nextCaret);
    if (dismissedText !== null && nextText !== dismissedText) setDismissedText(null);
    setSelIdx(0);
    const mapForFocus = opts?.nextResolved ?? resolvedMentionsRef.current;
    const willHaveChips = splitMentionSegments(
      nextText,
      mapForFocus,
      mentionOccurrencesRef.current,
      false,
    ).some((s) => s.kind === "chip");
    focusEditorAt(nextCaret, willHaveChips);
  };

  const slash = readOnly ? null : slashQueryAt(text, caret);
  const mentionChipEnds = mentionOccurrencesRef.current.map((o) => o.end);
  const rawMention = readOnly || slash ? null : mentionQueryAt(text, caret, mentionChipEnds);
  const mention =
    rawMention && !mentionEndsAt(text, caret, resolvedMentions, mentionOccurrencesRef.current, false)
      ? rawMention
      : null;
  const mode = props.mode ?? clientStore.snapshot?.info.mode ?? "mock";
  const recent = clientStore.snapshot?.recentCommands?.[mode] ?? [];
  const slashItems =
    slash && dismissedText !== text
      ? slashSuggestions(
          builtinSlashCommands(clientStore.snapshot?.info.supportsCompact === true),
          slash.query,
          recent,
        )
      : [];

  // @-mention results come from main's file index — the request is
  // re-issued per keystroke and a stale answer (caret moved on, like the
  // frozen Task.isCancelled drop) is discarded instead of applied.
  const [fileItems, setFileItems] = useState<string[]>([]);
  const mentionStart = mention?.start ?? null;
  const mentionQuery = mention?.query ?? null;
  useEffect(() => {
    if (mentionStart === null || mentionQuery === null || dismissedText === text) {
      setFileItems([]);
      return;
    }
    let live = true;
    void api()
      .invoke("mention:search", { threadId: thread.id, query: mentionQuery })
      .then((r) => {
        if (live) setFileItems((r as { paths: string[] }).paths);
      })
      .catch(() => {
        if (live) setFileItems([]);
      });
    return () => {
      live = false;
    };
  }, [mentionStart, mentionQuery, dismissedText, text, thread.id]);

  const fileRows =
    mention && dismissedText !== text ? fileItems : [];
  const items = slashItems;
  const suggestOpen = items.length > 0 || fileRows.length > 0;
  const sel = Math.min(selIdx, Math.max(0, (items.length || fileRows.length) - 1));

  const pick = (c: SlashCommand) => {
    clientStore.setDraftCommand(thread.id, {
      name: c.name,
      detail: c.detail,
      isBuiltIn: c.isBuiltIn,
    });
    setSelIdx(0);
    setCaret(0);
    focusEditorAt(0, hasChips);
  };
  const pickFile = (path: string) => {
    if (!mention) return;
    // P2-44: replace the typed "@query" word with "@path " and track the
    // inserted mention as one explicit atomic occurrence.
    const next = `${text.slice(0, mention.start)}@${path} ${text.slice(caret)}`;
    const pos = mention.start + path.length + 2;
    const chipEnd = mention.start + path.length + 1;
    const shifted = shiftMentionOccurrencesAcrossEdit(
      mentionOccurrencesRef.current,
      mention.start,
      caret,
      path.length + 2,
    );
    const nextOccurrences = [
      ...shifted.filter((o) => o.end <= mention.start || o.start >= chipEnd),
      { path, start: mention.start, end: chipEnd },
    ].sort((a, b) => a.start - b.start);
    const nextResolved = new Map(resolvedMentionsRef.current);
    nextResolved.set(path, false);
    replaceResolvedMentions(nextResolved);
    applyDraftChange(next, pos, {
      recordUndoFrom: { text, caret },
      nextResolved,
      nextOccurrences,
    });
  };
  const providerName =
    props.mode === "synthetic-stdio"
      ? t("Synthetic stdio")
      : props.mode === "codex"
        ? t("Codex")
        : t("Mock Provider");

  const send = () => {
    if (readOnly) return;
    // F09: an armed edit always takes the resend path — queueing an
    // edited message behind the running turn would silently skip the
    // rewind; the engine refuses resend while busy with a clear error.
    if (running && !editTarget) void clientStore.interruptSendDraft(thread.id);
    else void clientStore.sendDraft(thread.id);
  };
  const queue = () => {
    if (readOnly) return;
    void clientStore.queueDraft(thread.id);
  };

  // The queue hint reflects the effective queueChat binding — it tracks
  // remaps and disappears when the command is cleared.
  const isDarwin = api().platform === "darwin";
  const prediction = clientStore.prediction(thread.id);
  const textGenOff = clientStore.snapshot?.settings.textGeneration === "off";
  const showsPrediction =
    !readOnly &&
    !textGenOff &&
    !running &&
    !editTarget &&
    !!prediction &&
    text === "" &&
    !command &&
    attachments.length === 0 &&
    quotes.length === 0 &&
    !thread.hydraHead;
  const queueChord = effectiveChord(
    "queueChat",
    clientStore.snapshot?.settings.shortcuts,
    isDarwin,
  );
  const queueTitle = queueChord
    ? t("Queue behind the running turn (%@)", chordLabel(queueChord, isDarwin))
    : t("Queue behind the running turn");

  const placeholderText = readOnly
    ? t("read-only: close failed earlier — no new work is accepted")
    : thread.interactionMode === "plan"
      ? t("Describe what you want to plan")
      : t("Ask %@ to build, fix or explain.", providerName);

  const handlePaste = (
    e: React.ClipboardEvent<HTMLElement>,
    selStart: number,
    selEnd: number,
    fromRich: boolean,
  ) => {
    if (readOnly) return;
    const fl = e.clipboardData?.files;
    if (fl && fl.length > 0) {
      e.preventDefault();
      void attachFileList(fl);
      return;
    }
    const pasted = e.clipboardData?.getData("text/plain") ?? "";
    if (!pasted) {
      if (fromRich) e.preventDefault();
      return;
    }
    if (!fromRich && !pasted.includes("@")) {
      return;
    }
    e.preventDefault();
    const res = applyMentionPaste(text, selStart, selEnd, pasted);
    applyDraftChange(res.text, res.caret, {
      recordUndoFrom: { text, caret: selStart },
      edit: { start: selStart, end: selEnd, insertedLength: pasted.length },
    });
    if (pasted.includes("@")) {
      const candidates = collectMentionCandidates(pasted);
      if (candidates.length > 0) {
        const targetThread = thread.id;
        const targetContext = mentionContext;
        const targetEpoch = resolutionEpochRef.current;
        void api()
          .invoke("mention:resolve", { threadId: targetThread, candidates })
          .then((r) => {
            if (lastThreadIdRef.current !== targetThread) return;
            if (mentionContextRef.current !== targetContext) return;
            if (resolutionEpochRef.current !== targetEpoch) return;
            const currentText = localTextRef.current;
            if (clientStore.draft(targetThread) !== currentText) return;
            const found = (r as { resolved?: Record<string, boolean> })?.resolved;
            if (!found) return;
            const entries = Object.entries(found);
            if (entries.length === 0) return;
            const pastedStart = Math.max(0, res.caret - pasted.length);
            const pastedEnd = res.caret;
            const pastedResolved = new Map(entries);
            const detected = shiftResolvedMentionOccurrences(
              res.text,
              currentText,
              pastedResolved,
              { start: pastedStart, end: pastedEnd },
            );
            mergeDetectedMentionOccurrences(detected);
            mergeResolvedMentionEntries(found);
          })
          .catch(() => {});
      }
    }
  };

  const handleKeyDown = (
    e: React.KeyboardEvent<HTMLElement>,
    selStart: number,
    selEnd: number,
    fromRich: boolean,
  ) => {
    if (e.nativeEvent.isComposing) return;
    const mod = isDarwin ? e.metaKey : e.ctrlKey;
    const lowerKey = e.key.toLowerCase();
    if (mod && !e.altKey && lowerKey === "z" && !e.shiftKey) {
      const undone = undoMentionHistory(historyRef.current, {
        text,
        caret: selEnd,
        occurrences: mentionOccurrencesRef.current,
      });
      if (undone) {
        e.preventDefault();
        historyRef.current = undone.history;
        applyDraftChange(
          undone.entry.text,
          undone.entry.caret,
          undone.entry.occurrences ? { nextOccurrences: undone.entry.occurrences } : undefined,
        );
        return;
      }
    }
    if (
      mod &&
      !e.altKey &&
      ((isDarwin && e.shiftKey && lowerKey === "z") ||
        (!isDarwin && ((e.shiftKey && lowerKey === "z") || (!e.shiftKey && lowerKey === "y"))))
    ) {
      const redone = redoMentionHistory(historyRef.current, {
        text,
        caret: selEnd,
        occurrences: mentionOccurrencesRef.current,
      });
      if (redone) {
        e.preventDefault();
        historyRef.current = redone.history;
        applyDraftChange(
          redone.entry.text,
          redone.entry.caret,
          redone.entry.occurrences ? { nextOccurrences: redone.entry.occurrences } : undefined,
        );
        return;
      }
    }
    if (suggestOpen) {
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelIdx((i) => Math.max(0, i - 1));
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        const rows = items.length || fileRows.length;
        setSelIdx((i) => Math.min(rows - 1, i + 1));
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setDismissedText(text);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const item = items.length > 0 ? items[sel] : fileRows[sel];
        if (item === undefined) return;
        if (items.length > 0) pick(item as SlashCommand);
        else pickFile(item as string);
        return;
      }
    }
    if (
      showsPrediction &&
      !e.shiftKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      (e.key === "Tab" || e.key === "ArrowRight")
    ) {
      e.preventDefault();
      const accepted = prediction;
      if (accepted && clientStore.acceptPrediction(thread.id)) {
        localTextRef.current = accepted;
        setCaret(accepted.length);
        focusEditorAt(accepted.length, false);
      }
      return;
    }
    if (
      showsPrediction &&
      e.key === "Escape" &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey
    ) {
      e.preventDefault();
      clientStore.dismissPrediction(thread.id);
      return;
    }
    if (e.key === "Backspace" && hasChips) {
      const removed = applyMentionBackspace(text, selStart, selEnd, resolvedMentions, mentionOccurrencesRef.current, false);
      if (removed) {
        e.preventDefault();
        applyDraftChange(removed.text, removed.caret, {
          recordUndoFrom: { text, caret: selEnd },
          edit: {
            start: removed.caret,
            end: removed.caret + text.length - removed.text.length,
            insertedLength: 0,
          },
        });
        return;
      }
    }
    if (e.key === "Delete" && hasChips) {
      const removed = applyMentionDelete(text, selStart, selEnd, resolvedMentions, mentionOccurrencesRef.current, false);
      if (removed) {
        e.preventDefault();
        applyDraftChange(removed.text, removed.caret, {
          recordUndoFrom: { text, caret: selStart },
          edit: {
            start: removed.caret,
            end: removed.caret + text.length - removed.text.length,
            insertedLength: 0,
          },
        });
        return;
      }
    }
    if (e.key === "Backspace" && text === "" && command) {
      e.preventDefault();
      clientStore.setDraftCommand(thread.id, undefined);
      return;
    }
    // Frozen backspace order: the command chip goes first, then
    // the last reply quote peels off the next empty backspace.
    if (e.key === "Backspace" && text === "" && !command && quotes.length > 0) {
      e.preventDefault();
      clientStore.removeDraftQuote(thread.id, quotes[quotes.length - 1]!.id);
      return;
    }
    // After the command and quotes are gone the last attachment
    // chip peels off on the next empty backspace.
    if (e.key === "Backspace" && text === "" && !command && attachments.length > 0) {
      e.preventDefault();
      const last = attachments[attachments.length - 1];
      if (last) void clientStore.removeDraftAttachment(thread.id, last.id);
      return;
    }
    if (e.key !== "Enter") return;
    if (e.shiftKey) {
      if (fromRich) {
        e.preventDefault();
        const res = applyMentionPaste(text, selStart, selEnd, "\n");
        applyDraftChange(res.text, res.caret, {
          recordUndoFrom: { text, caret: selStart },
          edit: { start: selStart, end: selEnd, insertedLength: 1 },
        });
      }
      return; // newline
    }
    // ⌘↵/Ctrl+↵ is the queueChat command — the app-level shortcut
    // dispatcher owns it (queues while running, sends while idle).
    if (e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    send();
  };

  return (
    <div
      className="composer"
      onDragOver={(e) => {
        if (!readOnly && e.dataTransfer?.types?.includes("Files")) e.preventDefault();
      }}
      onDrop={(e) => {
        if (readOnly) return;
        const fl = e.dataTransfer?.files;
        if (fl && fl.length > 0) {
          e.preventDefault();
          void attachFileList(fl);
        }
      }}
    >
      <div className="composer-modes">
        <RuntimeModePicker thread={thread} readOnly={readOnly} />
        <div className="imode-toggle" role="group" aria-label={t("Interaction mode")}>
          {(["build", "plan"] as const).map((m) => (
            <button
              key={m}
              className={`imode${(thread.interactionMode ?? "build") === m ? " on" : ""}`}
              aria-pressed={(thread.interactionMode ?? "build") === m}
              disabled={readOnly}
              onClick={() =>
                tryCall("threads:set-interaction-mode", { threadId: thread.id, mode: m })
              }
            >
              {m === "build" ? t("Build") : t("Plan")}
            </button>
          ))}
        </div>
        {props.mode === "codex" && <ModelPicker thread={thread} readOnly={readOnly} />}
        <span className="composer-modes-end">
          <ContextMeter thread={thread} />
        </span>
      </div>
      {editTarget && (
        <div className="edit-banner" role="status">
          <span className="edit-banner-text">
            {t("Editing an earlier message — sending rewinds the chat to before it; file changes are kept.")}
          </span>
          <button
            className="edit-banner-x"
            aria-label={t("Cancel edit")}
            title={t("Cancel edit")}
            onClick={() => clientStore.clearEditTarget(thread.id)}
          >
            ×
          </button>
        </div>
      )}
      <FollowUpQueue thread={thread} readOnly={readOnly} />
      {(command || attachments.length > 0 || quotes.length > 0) && (
        <div className="composer-chips">
          {command && (
            <span className="cmd-chip" title={t(command.detail)}>
              <span className="cmd-chip-name">/{command.name}</span>
              <button
                className="cmd-chip-x"
                aria-label={t("Remove command")}
                disabled={readOnly}
                onClick={() => clientStore.setDraftCommand(thread.id, undefined)}
              >
                ×
              </button>
            </span>
          )}
          {quotes.map((q) => (
            <span className="quote-chip" key={q.id} title={q.text}>
              <span className="quote-chip-text">{quoteExcerpt(q.text)}</span>
              <button
                className="quote-chip-x"
                aria-label={t("Remove quote")}
                disabled={readOnly}
                onClick={() => clientStore.removeDraftQuote(thread.id, q.id)}
              >
                ×
              </button>
            </span>
          ))}
          {attachments.map((a) => (
            <AttachChip
              key={a.id}
              threadId={thread.id}
              id={a.id}
              name={a.name}
              size={a.size}
              readOnly={readOnly}
              onRemove={() => void clientStore.removeDraftAttachment(thread.id, a.id)}
            />
          ))}
        </div>
      )}
      {attachNote && <div className="composer-note">{attachNote}</div>}
      {suggestOpen && (
        <div
          className="suggest-menu"
          role="listbox"
          aria-label={
            items.length > 0
              ? t("Commands · Recently used first")
              : t("Files")
          }
        >
          {items.length > 0 ? (
            <>
              <div className="suggest-head">{t("Commands · Recently used first")}</div>
              {items.map((c, i) => (
                <button
                  key={c.name}
                  role="option"
                  aria-selected={i === sel}
                  className={`suggest-row${i === sel ? " sel" : ""}`}
                  onMouseEnter={() => setSelIdx(i)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pick(c);
                  }}
                >
                  <span className="suggest-name">/{c.name}</span>
                  <span className="suggest-detail">{t(c.detail)}</span>
                </button>
              ))}
            </>
          ) : (
            <>
              <div className="suggest-head">{t("Files")}</div>
              {fileRows.map((p, i) => (
                <button
                  key={p}
                  role="option"
                  aria-selected={i === sel}
                  className={`suggest-row${i === sel ? " sel" : ""}`}
                  onMouseEnter={() => setSelIdx(i)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pickFile(p);
                  }}
                >
                  <span className="suggest-name">
                    {p.slice(p.lastIndexOf("/") + 1)}
                  </span>
                  <span className="suggest-detail">{p}</span>
                </button>
              ))}
            </>
          )}
        </div>
      )}
      <div className="composer-input-wrap">
        <textarea
          ref={taRef}
          aria-label={t("Message")}
          aria-hidden={hasChips || undefined}
          tabIndex={hasChips ? -1 : undefined}
          className={
            hasChips
              ? "composer-ta-backing"
              : showsPrediction
                ? "has-prediction"
                : undefined
          }
          placeholder={placeholderText}
          value={text}
          rows={2}
          disabled={readOnly}
          onCompositionStart={() => {
            if (showsPrediction) clientStore.dismissPrediction(thread.id);
          }}
          onChange={(e) => {
            // The plain textarea is visible only when no chip remains. Once
            // the user starts a fresh plain-text edit, stale chip snapshots
            // must not hijack the textarea's own undo behavior.
            historyRef.current = EMPTY_MENTION_HISTORY;
            localTextRef.current = e.target.value;
            clientStore.setDraft(thread.id, e.target.value);
            setCaret(e.target.selectionStart);
            if (dismissedText !== null && e.target.value !== dismissedText)
              setDismissedText(null);
            setSelIdx(0);
          }}
          onSelect={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart)}
          onPaste={(e) => {
            const el = e.currentTarget;
            handlePaste(e, el.selectionStart, el.selectionEnd, false);
          }}
          onKeyDown={(e) => {
            const el = e.currentTarget;
            handleKeyDown(e, el.selectionStart, el.selectionEnd, false);
          }}
        />
        {hasChips && (
          <MentionEditor
            editorRef={richRef}
            text={text}
            segments={segments}
            caret={caret}
            readOnly={readOnly}
            ariaLabel={t("Message")}
            placeholder={placeholderText}
            onTextChange={(nextText, nextCaret, domOccurrences) => {
              historyRef.current = pushMentionHistory(historyRef.current, {
                text,
                caret,
                occurrences: mentionOccurrencesRef.current,
              });
              const nextOccurrences =
                domOccurrences !== undefined
                  ? domOccurrences.map((o) => ({ ...o }))
                  : shiftMentionOccurrences(
                      mentionOccurrencesRef.current,
                      text,
                      nextText,
                      nextCaret,
                    );
              mentionOccurrencesRef.current = nextOccurrences;
              localTextRef.current = nextText;
              renderedTextRef.current = nextText;
              clientStore.setDraft(thread.id, nextText);
              setCaret(nextCaret);
              if (dismissedText !== null && nextText !== dismissedText)
                setDismissedText(null);
              setSelIdx(0);
              if (
                !splitMentionSegments(nextText, resolvedMentionsRef.current, nextOccurrences, false).some(
                  (s) => s.kind === "chip",
                )
              ) {
                focusEditorAt(nextCaret, false);
              }
            }}            onSelectionChange={(_start, end) => setCaret(end)}
            onKeyDown={(e, selStart, selEnd) => handleKeyDown(e, selStart, selEnd, true)}
            onPaste={(e, selStart, selEnd) => handlePaste(e, selStart, selEnd, true)}
            onCutSelection={(start, end) => {
              const nextText = text.slice(0, start) + text.slice(end);
              applyDraftChange(nextText, start, {
                recordUndoFrom: { text, caret: end },
                edit: { start, end, insertedLength: 0 },
              });
            }}
            onCompositionStart={() => {
              if (showsPrediction) clientStore.dismissPrediction(thread.id);
            }}
          />
        )}
        {showsPrediction && (
          <div className="composer-prediction" aria-live="off">
            <span className="composer-prediction-text">{prediction}</span>
            <span className="composer-prediction-hint">{t("Press Tab to accept")}</span>
          </div>
        )}
      </div>
      {dlPicker ? (
        <span className="dl-anchor">
          <button
            className={`attach-btn${dlOpen ? " on" : ""}`}
            title={t("Attach files")}
            aria-label={t("Attach files")}
            aria-expanded={dlOpen}
            disabled={readOnly}
            onClick={() => void toggleDownloads()}
          >
            📎
          </button>
          {dlOpen && (
            <div
              className="suggest-menu dl-menu"
              role="menu"
              aria-label={t("Recent downloads")}
            >
              <div className="suggest-head">{t("Recent downloads")}</div>
              {dlItems === null ? (
                <div className="dl-loading" aria-label={t("Loading")}>…</div>
              ) : dlItems.length === 0 ? (
                <div className="dl-empty">
                  {t("No downloads yet. Anything you download appears here.")}
                </div>
              ) : (
                dlItems.map((d) => (
                  <button
                    key={d.id}
                    role="menuitem"
                    className="suggest-row dl-row"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      void pickDownload(d.id);
                    }}
                  >
                    <span className="dl-icon" aria-hidden="true">
                      {d.isImage ? "🖼" : "📄"}
                    </span>
                    <span className="suggest-name">{d.name}</span>
                    <span className="suggest-detail dl-size">
                      {d.size > 0 ? fmtSize(d.size) : ""}
                    </span>
                  </button>
                ))
              )}
              <div className="dl-sep" />
              <button
                role="menuitem"
                className="suggest-row dl-row"
                onMouseDown={(e) => {
                  e.preventDefault();
                  setDlOpen(false);
                  void api().invoke("downloads:reveal", {});
                }}
              >
                <span className="dl-icon" aria-hidden="true">📂</span>
                <span className="suggest-name">
                  {t(isDarwin ? "Show in Finder" : "Show in File Explorer")}
                </span>
              </button>
              <button
                role="menuitem"
                className="suggest-row dl-row"
                onMouseDown={(e) => {
                  e.preventDefault();
                  setDlOpen(false);
                  void attach();
                }}
              >
                <span className="dl-icon" aria-hidden="true">📄</span>
                <span className="suggest-name">{t("Choose Files…")}</span>
              </button>
            </div>
          )}
        </span>
      ) : (
        <button
          className="attach-btn"
          title={t("Attach files")}
          aria-label={t("Attach files")}
          disabled={readOnly}
          onClick={() => void attach()}
        >
          📎
        </button>
      )}
      {running ? (
        <>
          <button
            className="queue-btn"
            title={queueTitle}
            // Queued entries are text-only — an attachment-only draft
            // cannot queue (Send consumes the chips directly).
            disabled={readOnly || (!text.trim() && !command) || pending}
            onClick={queue}
          >
            {t("Queue")}
          </button>
          <button onClick={() => tryCall("turns:cancel", { threadId: thread.id })}>
            {t("Stop")}
          </button>
        </>
      ) : (
        <button
          className="primary"
          onClick={send}
          disabled={readOnly || (!text.trim() && !command && !attachments.length) || pending}
        >
          {t("Send")}
        </button>
      )}
      {/* F22/F26 frozen ComposerWorkingDots — accent dots wave along the
          pill's bottom while a turn runs; reduced motion takes it out in CSS. */}
      {running && <div className="work-dots" aria-hidden="true" />}
    </div>
  );
}
