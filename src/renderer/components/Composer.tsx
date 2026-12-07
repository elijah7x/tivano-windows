// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-07.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Composer: multiline input, Enter sends / Shift+Enter newline. While a
// turn runs (F08 frozen parity): Enter stops the turn and sends the
// moment the stop lands; Ctrl/Cmd+Enter or Queue steers behind it. The
// draft lives in the client store keyed by thread id — switching
// threads, remounts and failed sends never lose text.

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import type { ChatThread, DownloadItem } from "../../shared/types";
import {
  builtinSlashCommands,
  slashQueryAt,
  slashSuggestions,
  type SlashCommand,
} from "../../shared/slashCommands";
import {
  fileMentionMenuPosition,
  mentionBaseName,
  mentionParentDirectory,
  mentionQueryAt,
  type FileMentionMenuPosition,
} from "../../shared/fileMention";
import { quoteExcerpt } from "../../shared/replyQuote";
import { useT } from "../locale";
import { api, clientStore, tryCall } from "../client";
import { chordLabel, effectiveChord } from "../../shared/shortcuts";
import { AttachChip } from "./AttachChip";
import { ModelPicker } from "./ModelPicker";
import { RuntimeModePicker } from "./RuntimeModePicker";
import { FollowUpQueue } from "./FollowUpQueue";
import { FileMentionRowText } from "./FileMentionRowText";
import { textareaCaretRect } from "../textareaCaret";
import { anchoredPopoverStyle, useAnchoredPopover } from "../useAnchoredPopover";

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
  const buttonRef = useRef<HTMLButtonElement>(null);
  const usage = thread.contextUsage;
  const { popRef: ctxPopRef, position: ctxPopPos } = useAnchoredPopover<HTMLDivElement>({
    open: open && usage != null,
    targetKey: open ? `${thread.id}:context` : null,
    anchorRef: buttonRef,
    estimatedSize: { width: 190, height: 96 },
    preferredSide: "top",
    align: "end",
    constrainSideHeight: true,
    gap: 6,
    layoutKey: `${usage?.usedTokens ?? ""}:${usage?.windowTokens ?? ""}`,
  });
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
        ref={buttonRef}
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
        <div
          ref={ctxPopRef}
          className="ctx-pop"
          role="dialog"
          aria-label={t("Usage")}
          style={anchoredPopoverStyle(ctxPopPos)}
        >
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

export function Composer(props: {
  thread: ChatThread;
  mode?: "mock" | "synthetic-stdio" | "codex";
  readOnly?: boolean;
  /** Horizontal room reserved for docked floating sub-agent panels
   *  (frozen PanelReserve); undefined leaves the composer's base padding. */
  style?: CSSProperties | undefined;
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
  const dlButtonRef = useRef<HTMLButtonElement>(null);
  const { popRef: dlMenuRef, position: dlMenuPos } = useAnchoredPopover<HTMLDivElement>({
    open: dlOpen && dlPicker,
    targetKey: dlOpen ? `${thread.id}:downloads` : null,
    anchorRef: dlButtonRef,
    estimatedSize: { width: 380, height: 260 },
    preferredSide: "top",
    align: "end",
    constrainSideHeight: true,
    gap: 4,
    maxWidth: 420,
    maxHeight: 240,
    layoutKey: `${dlItems === null ? "loading" : dlItems.length}`,
  });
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
  const [caret, setCaret] = useState(0);
  const [selIdx, setSelIdx] = useState(0);
  const [dismissedText, setDismissedText] = useState<string | null>(null);
  const slash = readOnly ? null : slashQueryAt(text, caret);
  const mention = readOnly || slash ? null : mentionQueryAt(text, caret);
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
  useEffect(() => {
    if (!mention || dismissedText === text) {
      setFileItems([]);
      return;
    }
    let live = true;
    const q = mention.query;
    void api()
      .invoke("mention:search", { threadId: thread.id, query: q })
      .then((r) => {
        if (live) setFileItems((r as { paths: string[] }).paths);
      })
      .catch(() => {
        if (live) setFileItems([]);
      });
    return () => {
      live = false;
    };
  }, [mention?.start, mention?.query, dismissedText, text, thread.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const fileRows =
    mention && dismissedText !== text ? fileItems : [];
  const fileRowParts = fileRows.map((path) => ({
    path,
    title: mentionBaseName(path),
    detail: mentionParentDirectory(path),
  }));
  const items = slashItems;
  const suggestOpen = items.length > 0 || fileRows.length > 0;
  const suggestCount = items.length || fileRows.length;
  const suggestTokenStart = items.length > 0 ? slash?.start ?? 0 : mention?.start ?? 0;
  const sel = Math.min(selIdx, Math.max(0, suggestCount - 1));
  const uiFontSize = clientStore.snapshot?.settings.fontSizes?.ui;
  const suggestMenuRef = useRef<HTMLDivElement | null>(null);
  const suggestSideRef = useRef<boolean | null>(null);
  const [suggestPos, setSuggestPos] = useState<FileMentionMenuPosition | null>(null);

  useLayoutEffect(() => {
    if (!suggestOpen) {
      suggestSideRef.current = null;
      setSuggestPos(null);
      return;
    }
    const update = () => {
      const el = taRef.current;
      if (!el) return;
      const anchor = textareaCaretRect(el, suggestTokenStart);
      if (!anchor) return;
      const viewport = {
        width: window.innerWidth,
        height: window.innerHeight,
      };
      const uiOffset = Number.parseFloat(
        window
          .getComputedStyle(document.documentElement)
          .getPropertyValue("--fs-ui-off"),
      );
      const base = {
        anchor,
        viewport,
        itemCount: suggestCount,
        containerWidth: el.getBoundingClientRect().width,
        rowHeight: 26 + (Number.isFinite(uiOffset) ? uiOffset : 0),
      };
      const first = fileMentionMenuPosition({ ...base, lockedOpensAbove: null });
      if (suggestSideRef.current === null) suggestSideRef.current = first.opensAbove;
      const next = fileMentionMenuPosition({
        ...base,
        lockedOpensAbove: suggestSideRef.current,
      });
      setSuggestPos((previous) =>
        previous &&
        previous.left === next.left &&
        previous.top === next.top &&
        previous.width === next.width &&
        previous.height === next.height &&
        previous.opensAbove === next.opensAbove
          ? previous
          : next,
      );
    };

    update();
    const el = taRef.current;
    const observer =
      el && typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    if (el) observer?.observe(el);
    el?.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    document.addEventListener("scroll", update, true);
    return () => {
      observer?.disconnect();
      el?.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      document.removeEventListener("scroll", update, true);
    };
  }, [suggestOpen, suggestCount, suggestTokenStart, text, caret, uiFontSize]);

  useEffect(() => {
    if (!suggestOpen) return;
    const row = suggestMenuRef.current?.querySelector<HTMLElement>(
      `[data-suggest-index="${sel}"]`,
    );
    if (row && typeof row.scrollIntoView === "function") {
      row.scrollIntoView({ block: "nearest" });
    }
  }, [sel, suggestOpen, suggestCount]);

  const pick = (c: SlashCommand) => {
    clientStore.setDraftCommand(thread.id, {
      name: c.name,
      detail: c.detail,
      isBuiltIn: c.isBuiltIn,
    });
    setSelIdx(0);
    setCaret(0);
    taRef.current?.focus();
  };
  const pickFile = (path: string) => {
    if (!mention) return;
    // Frozen pick(): replace the typed "@query" word with "@path ".
    const next = `${text.slice(0, mention.start)}@${path} ${text.slice(caret)}`;
    clientStore.setDraft(thread.id, next);
    setSelIdx(0);
    const pos = mention.start + path.length + 2;
    setCaret(pos);
    requestAnimationFrame(() => {
      const el = taRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(pos, pos);
      }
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

  return (
    <div
      className="composer"
      style={props.style}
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
      <div className="composer-input-wrap">
        {suggestOpen && (
          <div
            ref={suggestMenuRef}
            className="suggest-menu"
            role="listbox"
            data-opens-above={suggestPos ? String(suggestPos.opensAbove) : undefined}
            aria-label={
              items.length > 0
                ? t("Commands · Recently used first")
                : t("Files")
            }
            style={
              suggestPos
                ? {
                    left: `${suggestPos.left}px`,
                    top: `${suggestPos.top}px`,
                    width: `${suggestPos.width}px`,
                    height: `${suggestPos.height}px`,
                  }
                : { visibility: "hidden" }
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
                    data-suggest-index={i}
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
                {fileRowParts.map((row, i) => (
                  <button
                    key={row.path}
                    role="option"
                    aria-selected={i === sel}
                    data-suggest-index={i}
                    title={row.path}
                    className={`suggest-row suggest-file-row${i === sel ? " sel" : ""}`}
                    onMouseEnter={() => setSelIdx(i)}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      pickFile(row.path);
                    }}
                  >
                    <span className="suggest-file-icon" aria-hidden="true">
                      <svg viewBox="0 0 16 16">
                        <path d="M4 1.8h5l3 3v9.4H4z" />
                        <path d="M9 1.8v3h3" />
                      </svg>
                    </span>
                    <FileMentionRowText title={row.title} detail={row.detail} />
                  </button>
                ))}
              </>
            )}
          </div>
        )}
        <textarea
          ref={taRef}
          aria-label={t("Message")}
          className={showsPrediction ? "has-prediction" : undefined}
          placeholder={
            readOnly
              ? t("read-only: close failed earlier — no new work is accepted")
              : thread.interactionMode === "plan"
                ? t("Describe what you want to plan")
                : t("Ask %@ to build, fix or explain.", providerName)
          }
          value={text}
          rows={2}
          disabled={readOnly}
          onCompositionStart={() => {
            if (showsPrediction) clientStore.dismissPrediction(thread.id);
          }}
          onChange={(e) => {
            clientStore.setDraft(thread.id, e.target.value);
            setCaret(e.target.selectionStart);
            if (dismissedText !== null && e.target.value !== dismissedText)
              setDismissedText(null);
            setSelIdx(0);
          }}
          onSelect={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart)}
          onPaste={(e) => {
            if (readOnly) return;
            const fl = e.clipboardData?.files;
            if (fl && fl.length > 0) {
              e.preventDefault();
              void attachFileList(fl);
            }
            // No files → the default text paste proceeds untouched.
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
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
                setCaret(accepted.length);
                requestAnimationFrame(() => {
                  const el = taRef.current;
                  if (el) {
                    el.focus();
                    el.setSelectionRange(accepted.length, accepted.length);
                  }
                });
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
            if (e.shiftKey) return; // newline
            // ⌘↵/Ctrl+↵ is the queueChat command — the app-level shortcut
            // dispatcher owns it (queues while running, sends while idle).
            if (e.ctrlKey || e.metaKey) return;
            e.preventDefault();
            send();
          }}
        />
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
            ref={dlButtonRef}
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
              ref={dlMenuRef}
              className="suggest-menu dl-menu"
              role="menu"
              aria-label={t("Recent downloads")}
              style={anchoredPopoverStyle(dlMenuPos)}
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
