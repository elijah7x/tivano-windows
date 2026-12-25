// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-10-29.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Composer: one rounded floating card (frozen ComposerView.swift,
// ComposerTextView.swift and the composer's usage popover in
// App/Views/Usage/UsageViews.swift @ v3.4.0) — the text field on top growing to
// five lines, the controls in one bottom row: the fused model/effort/
// sub-agent chip on the left; permissions, the context (@) trigger, the
// usage ring and the round send/stop button on the right. Enter sends /
// Shift+Enter newline. While a turn runs (F08 frozen parity): Enter
// stops the turn and sends the moment the stop lands; Ctrl/Cmd+Enter
// steers behind it. The draft lives in the client store keyed by thread
// id — switching threads, remounts and failed sends never lose text.
// IME composition commits follow ComposerTextView.swift @ v3.5.1.

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { mainReportedSupportsCompact, type ChatThread } from "../../shared/types";
import {
  builtinSlashCommands,
  quickSlashQueryAt,
  slashSuggestions,
  type SlashCommand,
} from "../../shared/slashCommands";
import {
  encodeThreadMentionToken,
  fileMentionLastPathComponent as baseName,
  fileMentionTokens,
  mentionQueryAt,
  parentDirectory,
  threadMentionTokens,
} from "../../shared/fileMention";
import { matchingQuickChatThreads } from "../../shared/quickChatMatching";
import { fontSizeOffsets } from "../../shared/typeScale";
import { ComposerContextMenu } from "./ComposerContextMenu";
import { textareaCaretAnchor } from "../textareaCaretAnchor";
import { quoteExcerpt } from "../../shared/replyQuote";
import { FileText, Folder, MessageSquare } from "lucide-react";
import { useT } from "../locale";
import { threadDisplayTitle } from "../threadTitle";
import { api, clientStore, tryCall } from "../client";
import { chordLabel, effectiveChord } from "../../shared/shortcuts";
import { AttachChip } from "./AttachChip";
import { ModelPicker } from "./ModelPicker";
import { RuntimeModePicker } from "./RuntimeModePicker";
import { FollowUpQueue } from "./FollowUpQueue";
import { PlanLimitsPanel, useProviderAccounts } from "./ProvidersSection";
import { anchoredPopoverPortal, anchoredPopoverStyle, useAnchoredPopover } from "../useAnchoredPopover";
import { draftTextForSend } from "../composerIme";
import {
  piCreditsBreakdown,
  piUsageHasDisplayableData,
  piUsageMoney,
  piUsageRemainingFraction,
  piUsageRemainingPercentText,
  type PiUsageSnapshot,
} from "../../shared/piUsage";

/** F05: compact byte size for download rows — 1.2 MB / 340 KB / 512 B. */
type MentionFilter = "all" | "files" | "chats";
type MentionRow =
  | { kind: "file"; path: string }
  | { kind: "chat"; thread: ChatThread; detail: string };

function parentName(path: string): string {
  return parentDirectory(path);
}

function slashDetailText(
  row: { detail: string; isBuiltIn: boolean },
  t: (key: string, ...vars: string[]) => string,
): string {
  return row.isBuiltIn ? t(row.detail) : row.detail;
}

/** F19: compact token count — 12.8k under 1M, 1.2M above. */
function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function resetText(date: number, now = Date.now()): string {
  const diff = date - now;
  if (diff <= 0) return "soon";
  const minutes = Math.round(diff / 60_000);
  if (minutes < 60) return `in ${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `in ${hours}h`;
  return new Date(date).toLocaleString();
}

/** Frozen UsagePopover Pi sections: plan-limit windows first, prepaid credits
 *  second, then this Pi session's token/cost counters. Every value is the
 *  provider extension's sanitized report or a locally accumulated provider
 *  event; nothing is inferred from transcript text. */
function PiUsagePanel(props: { thread: ChatThread; snapshot: PiUsageSnapshot | undefined }): React.JSX.Element | null {
  const t = useT();
  const snap = props.snapshot;
  const tokens = props.thread.piSessionTokens ?? 0;
  const cost = props.thread.piSessionCostUSD ?? 0;
  if (!piUsageHasDisplayableData(snap) && tokens <= 0 && cost <= 0) return null;
  return (
    <div className="prov-usage-block pi-usage-panel" data-testid="pi-usage-panel">
      {snap && (snap.windows.length > 0 || snap.problem) && (
        <>
          <div className="prov-usage-head">
            <span>{snap.providerName ? t("Usage limits · %@", snap.providerName) : t("Usage limits")}</span>
          </div>
          {snap.windows.map((window) => {
            const fraction = piUsageRemainingFraction(window.percent);
            const danger = fraction <= 0.05;
            const warning = !danger && fraction <= 0.20;
            return (
              <div className="plan-limit-row" data-limit-id={window.id} key={window.id}>
                <div className="plan-limit-head">
                  <span>{window.title}</span>
                  <span className="dim">{window.resetsAt ? t("Resets %@", resetText(window.resetsAt)) : ""}</span>
                  <span className={danger ? "plan-danger" : warning ? "plan-warning" : "dim"}>{t("%@ remaining", piUsageRemainingPercentText(window.percent))}</span>
                </div>
                {window.detail && (
                  <div className="dim plan-limit-detail">
                    {window.detailKind === "credits" && window.detailRemaining && window.detailTotal
                      ? t("%@ of %@ credits remaining", window.detailRemaining, window.detailTotal)
                      : window.detailKind === "calls" && window.detailRemaining && window.detailTotal
                        ? t("%@ of %@ calls remaining", window.detailRemaining, window.detailTotal)
                        : window.detail}
                  </div>
                )}
                <div className="plan-bar" role="meter" aria-label={window.title} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(fraction * 100)}>
                  <div className={`plan-bar-fill${danger ? " danger" : warning ? " warning" : ""}`} style={{ width: `${Math.round(fraction * 100)}%` }} />
                </div>
              </div>
            );
          })}
          {snap.problem && <p className="dim">{snap.problem}</p>}
        </>
      )}
      {snap?.creditsInfo && (
        <div className="pi-credits-block" data-testid="pi-credits-block">
          <div className="prov-usage-head"><span>{t("Remaining credits")}</span></div>
          <div className="ctx-pop-row">{piUsageMoney(snap.creditsInfo.total, snap.creditsInfo.currency)}</div>
          {piCreditsBreakdown(snap.creditsInfo) && <div className="ctx-pop-row dim">{piCreditsBreakdown(snap.creditsInfo)}</div>}
          {!snap.creditsInfo.isUsable && <div className="ctx-pop-row dim">{t("%@ declines turns until the balance is topped up.", snap.providerName ?? "Pi")}</div>}
        </div>
      )}
      {(tokens > 0 || cost > 0) && (
        <div className="pi-session-usage" data-testid="pi-session-usage">
          <div className="prov-usage-head"><span>{t("Session usage")}</span></div>
          <div className="ctx-pop-row">{t("%@ tokens", fmtTokens(tokens))}{cost > 0 ? ` · ${piUsageMoney(cost, "USD")}` : ""}</div>
        </div>
      )}
    </div>
  );
}

/** F19 context ring — the last provider-reported context-window reading.
 *  Click opens a small popover with the raw numbers. Absent entirely
 *  until a provider reports (no fabricated ring). */
function ContextMeter({ thread, mode }: { thread: ChatThread; mode?: "mock" | "synthetic-stdio" | "codex" | "claude" | "acp" | "tivano-code" | undefined }): React.JSX.Element | null {
  const t = useT();
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const usage = thread.contextUsage;
  const piUsage = thread.piUsage;
  const piProvider = thread.provider === "pi" || thread.provider === "tivanoCode" || piUsage !== undefined;
  const showPiUsage = piProvider && clientStore.snapshot?.settings.showsProviderUsage !== false;
  const showPlanLimits = (mode === "codex" || mode === "claude") && clientStore.snapshot?.settings.showsProviderUsage !== false;
  const providerAccounts = useProviderAccounts(open && showPlanLimits, mode === "claude" ? "claude" : "codex");
  const activeAccount = providerAccounts.snapshot?.accounts.find((account) => account.id === providerAccounts.snapshot?.activeAccountId)
    ?? providerAccounts.snapshot?.accounts[0];
  const activeAccountState = activeAccount ? providerAccounts.snapshot?.states[activeAccount.id] : undefined;
  const { popRef: ctxPopRef, position: ctxPopPos } = useAnchoredPopover<HTMLDivElement>({
    open: open && (usage != null || piUsage != null || (thread.piSessionTokens ?? 0) > 0 || (thread.piSessionCostUSD ?? 0) > 0),
    targetKey: open ? `${thread.id}:context` : null,
    anchorRef: buttonRef,
    estimatedSize: showPlanLimits || showPiUsage ? { width: 330, height: 330 } : { width: 190, height: 96 },
    preferredSide: "top",
    align: "end",
    constrainSideHeight: true,
    gap: 6,
    layoutKey: `${usage?.usedTokens ?? ""}:${usage?.windowTokens ?? ""}:${piUsage?.fetchedAt ?? ""}:${thread.piSessionTokens ?? 0}`,
  });
  useEffect(() => {
    if (!open) return;
    const down = (event: MouseEvent): void => {
      const target = event.target as Node | null;
      if (!target) return;
      if (buttonRef.current?.contains(target) || ctxPopRef.current?.contains(target)) return;
      setOpen(false);
    };
    const key = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    };
    const blur = (): void => setOpen(false);
    document.addEventListener("mousedown", down, true);
    document.addEventListener("keydown", key, true);
    window.addEventListener("blur", blur);
    return () => {
      document.removeEventListener("mousedown", down, true);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", blur);
    };
  }, [open, ctxPopRef]);
  useEffect(() => {
    if (!open || !showPiUsage || piUsage?.refreshable !== true) return;
    const refresh = () => void api().invoke("threads:refresh-provider-usage", { threadId: thread.id }).catch(() => null);
    refresh();
    const timer = window.setInterval(refresh, 15_000);
    return () => window.clearInterval(timer);
  }, [open, showPiUsage, piUsage?.refreshable, thread.id]);
  if (!usage && !piUsage && (thread.piSessionTokens ?? 0) <= 0 && (thread.piSessionCostUSD ?? 0) <= 0) return null;
  const fraction =
    usage?.windowTokens && usage.windowTokens > 0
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
      {open && anchoredPopoverPortal(
        <div
          ref={ctxPopRef}
          className="ctx-pop"
          role="dialog"
          aria-label={t("Usage")}
          style={anchoredPopoverStyle(ctxPopPos)}
        >
          <div className="ctx-pop-head">{t("Usage")}</div>
          {usage && (
            <div className="ctx-pop-row">
              {usage.windowTokens
                ? t("%@ / %@ tokens", fmtTokens(usage.usedTokens), fmtTokens(usage.windowTokens))
                : t("%@ tokens used", fmtTokens(usage.usedTokens))}
            </div>
          )}
          {pct !== null && (
            <div className="ctx-pop-row dim">
              {t("%@ of the context window used", `${pct}%`)}
            </div>
          )}
          {showPiUsage && <PiUsagePanel thread={thread} snapshot={piUsage} />}
          {showPlanLimits && (
            <div className="ctx-pop-plan" data-testid="composer-plan-limits">
              <PlanLimitsPanel
                limits={activeAccountState?.limits}
                loading={activeAccountState?.isChecking === true}
                invokeAccount={providerAccounts.invokeAccount}
                reload={() => void providerAccounts.reload(true)}
                providerName={mode === "claude" ? "Claude Code" : "Codex"}
              />
            </div>
          )}
        </div>
      )}
    </span>
  );
}

export function Composer(props: {
  thread: ChatThread;
  mode?: "mock" | "synthetic-stdio" | "codex" | "claude" | "acp" | "tivano-code" | undefined;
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

  // F05 slash + @-mention suggestions — frozen
  // ComposerView.SuggestionState: the whitespace-bounded word under the
  // caret opens the draft with "/" or begins with "@". Escape hides the
  // menu until the text changes.
  const taRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const [caret, setCaret] = useState(0);
  const [selIdx, setSelIdx] = useState(0);
  const [dismissedText, setDismissedText] = useState<string | null>(null);
  // Frozen ComposerTextView: quick slash tokens may begin anywhere in a
  // sentence, while @ suggestions use the whitespace-bounded token under the
  // caret. Provider skills are part of the same slash candidate list.
  const slash = readOnly ? null : quickSlashQueryAt(text, caret);
  const mention = readOnly || slash ? null : mentionQueryAt(text, caret);
  const launchMode = props.mode ?? clientStore.snapshot?.info.mode ?? "mock";
  // Mock and synthetic launches occupy the Codex registry slot as test
  // doubles; their honest synthetic label wins over the frozen stored kind.
  const mode =
    launchMode === "mock" || launchMode === "synthetic-stdio"
      ? launchMode
      : thread.provider === "claude" || thread.provider === "codex"
        ? thread.provider
        : launchMode;
  const recent = clientStore.snapshot?.recentCommands?.[mode] ?? [];
  const [providerCommands, setProviderCommands] = useState<SlashCommand[]>([]);
  const [providerCommandError, setProviderCommandError] = useState<string | null>(null);
  const commandSeq = useRef(0);
  const commandLoadRef = useRef<{ key: string; promise: Promise<void> } | null>(null);
  const loadProviderCommands = useCallback((force = false): Promise<void> => {
    if (!thread.projectId) {
      commandSeq.current += 1;
      commandLoadRef.current = null;
      setProviderCommands([]);
      setProviderCommandError(null);
      return Promise.resolve();
    }
    const key = thread.projectId;
    const pending = commandLoadRef.current;
    if (!force && pending?.key === key) return pending.promise;
    const seq = ++commandSeq.current;
    const promise = (async () => {
      try {
        const rows = await api().invoke("slash:list", { projectId: key, force }) as {
          commands?: SlashCommand[];
          error?: string | null;
        };
        if (seq !== commandSeq.current) return;
        setProviderCommands(Array.isArray(rows.commands) ? rows.commands : []);
        setProviderCommandError(rows.error ?? null);
      } catch (err) {
        if (seq !== commandSeq.current) return;
        setProviderCommandError((err as Error)?.message ?? String(err));
      }
    })();
    commandLoadRef.current = { key, promise };
    void promise.then(() => {
      if (commandLoadRef.current?.promise === promise) commandLoadRef.current = null;
    });
    return promise;
  }, [thread.projectId]);
  useEffect(() => {
    loadProviderCommands();
  }, [loadProviderCommands]);
  // Frozen commandSuggestions: compact is offered only when the slash
  // token is the whole prompt; plan and provider skills remain available
  // anywhere a whitespace-bounded slash word begins.
  const slashHasOtherText = slash
    ? slash.start > 0 || text.slice(slash.end).trim().length > 0
    : false;
  const slashItems =
    slash && dismissedText !== text
      ? slashSuggestions(
          [
            ...builtinSlashCommands(
              mainReportedSupportsCompact(clientStore.snapshot?.info, thread.provider) && !slashHasOtherText,
            ),
            ...providerCommands,
          ],
          slash.query,
          recent,
        )
      : [];

  // Frozen ComposerView.SuggestionState: one typed @ surface contains files
  // and chats. Compact overview filtering needs no user control, but when the
  // query only matches one family the menu narrows itself to that family.
  const [fileItems, setFileItems] = useState<string[]>([]);
  const [mentionFilterSelection, setMentionFilterSelection] = useState<{ start: number; filter: MentionFilter } | null>(null);
  const mentionFilter: MentionFilter =
    mention && mentionFilterSelection?.start === mention.start ? mentionFilterSelection.filter : "all";

  useEffect(() => {
    if (!mention || dismissedText === text || mentionFilter === "chats") {
      setFileItems([]);
      return;
    }
    let live = true;
    const q = mention.query;
    void api()
      .invoke("mention:search", { threadId: thread.id, query: q, limit: 12 })
      .then((r) => {
        if (live) setFileItems((r as { paths: string[] }).paths);
      })
      .catch(() => {
        if (live) setFileItems([]);
      });
    return () => {
      live = false;
    };
  }, [mention?.start, mention?.query, mentionFilter, dismissedText, text, thread.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const chatMatches = useMemo(() => {
    const snapshot = clientStore.snapshot;
    if (!mention || !snapshot || mentionFilter === "files") return [];
    return matchingQuickChatThreads({
      query: mention.query,
      threads: snapshot.threads,
      projects: snapshot.projects,
      excludingThreadId: thread.id,
      preferredProjectId: thread.projectId ?? null,
      limit: mentionFilter === "chats" ? 16 : 12,
      labels: {
        standalone: t("Standalone"),
        running: t("Running"),
        oneTurn: t("1 turn"),
        manyTurns: (count: number) => t("%d turns", String(count)),
        newThread: t("New thread"),
      },
    });
  }, [mention, mentionFilter, thread.id, thread.projectId, t]);

  const mentionRows = useMemo<MentionRow[]>(() => {
    if (!mention || dismissedText === text) return [];
    const rows: MentionRow[] = [];
    if (mentionFilter !== "chats") {
      rows.push(...fileItems.map((path) => ({ kind: "file" as const, path })));
    }
    if (mentionFilter !== "files") {
      rows.push(...chatMatches.map((hit) => ({
        kind: "chat" as const,
        thread: hit.thread,
        detail: hit.detail,
      })));
    }
    return rows;
  }, [mention, dismissedText, text, mentionFilter, fileItems, chatMatches]);

  const items = slashItems;
  const suggestOpen = items.length > 0 || mentionRows.length > 0 || (!!mention && mentionFilter !== "all" && dismissedText !== text);
  const rowCount = items.length || mentionRows.length;
  const sel = Math.min(selIdx, Math.max(0, rowCount - 1));
  const suggestionTokenStart = mention?.start ?? slash?.start ?? caret;
  const suggestionWidth = Math.min(
    450,
    Math.max(300, Math.floor(
      typeof taRef.current?.getBoundingClientRect === "function"
        ? taRef.current.getBoundingClientRect().width
        : 450,
    )),
  );
  const uiOffset = fontSizeOffsets(clientStore.snapshot?.settings.fontSizes).ui;
  const suggestionHeight = Math.min(440, 44 + Math.max(rowCount, 1) * (26 + uiOffset));
  const { popRef: suggestMenuRef, position: suggestMenuPos } = useAnchoredPopover<HTMLDivElement>({
    open: suggestOpen,
    targetKey: suggestOpen ? `${thread.id}:${suggestionTokenStart}` : null,
    getAnchorRect: () => (taRef.current ? textareaCaretAnchor(taRef.current, suggestionTokenStart) : null),
    estimatedSize: { width: suggestionWidth, height: suggestionHeight },
    preferredSide: "top",
    align: "start",
    constrainSideHeight: true,
    gap: 6,
    maxWidth: suggestionWidth,
    maxHeight: 440,
    layoutKey: `${rowCount}:${mentionFilter}:${suggestionWidth}`,
  });

  // P0-12: the editor owns the full card width and grows to five lines,
  // then scrolls (frozen ComposerEditorField.maxComposerLines = 5).
  useEffect(() => {
    const el = taRef.current;
    if (!el) return;
    el.style.height = "0px";
    const line = 20;
    const maxH = line * 5 + 4;
    const minH = line + 4;
    const full = el.scrollHeight;
    el.style.height = `${Math.min(Math.max(full, minH), maxH)}px`;
    el.style.overflowY = full > maxH ? "auto" : "hidden";
  }, [text, thread.id]);

  const insertAtCaret = (token: string) => {
    const at = Math.max(0, Math.min(caret, text.length));
    const selectionEndRaw = taRef.current?.selectionEnd;
    const end = Math.max(at, Math.min(typeof selectionEndRaw === "number" ? selectionEndRaw : at, text.length));
    let inserted = token;
    if (at > 0 && !/\s/.test(text[at - 1] ?? "") && !/^\s/.test(inserted)) inserted = " " + inserted;
    if (!/\s$/.test(inserted)) inserted += " ";
    const next = text.slice(0, at) + inserted + text.slice(end);
    clientStore.setDraft(thread.id, next);
    const pos = at + inserted.length;
    setCaret(pos);
    requestAnimationFrame(() => {
      const el = taRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(pos, pos);
      }
    });
  };

  /** Frozen ComposerView.removeModelRanges: every occurrence goes, walking
   *  backwards so earlier ranges stay valid, and one adjacent separator goes
   *  with each token. */
  const removeRangesCollapsingSpaces = (ranges: { start: number; end: number }[]) => {
    let next = text;
    let pos = caret;
    for (const range of [...ranges].sort((a, b) => b.start - a.start)) {
      let from = range.start;
      let to = range.end;
      if (next.charAt(to) === " ") to += 1;
      else if (next.charAt(from - 1) === " ") from -= 1;
      next = next.slice(0, from) + next.slice(to);
      pos = Math.max(0, from);
    }
    clientStore.setDraft(thread.id, next);
    setCaret(pos);
    requestAnimationFrame(() => {
      const el = taRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(pos, pos);
      }
    });
  };

  const threadMentionedInDraft = (threadId: string) =>
    threadMentionTokens(text).some((token) => token.threadId === threadId.toLowerCase());
  const removeThreadMentionFromDraft = (threadId: string) => {
    removeRangesCollapsingSpaces(
      threadMentionTokens(text).filter((token) => token.threadId === threadId.toLowerCase()),
    );
  };
  const fileMentionRangesInDraft = (rawPath: string) => {
    const path = rawPath.replace(/\/$/, "");
    return fileMentionTokens(text, (candidate) => (candidate === path ? false : null)).map(
      (token) => ({ start: token.start, end: token.end }),
    );
  };
  const fileMentionedInDraft = (rawPath: string) => fileMentionRangesInDraft(rawPath).length > 0;
  const removeFileMentionFromDraft = (rawPath: string) => {
    removeRangesCollapsingSpaces(fileMentionRangesInDraft(rawPath));
  };
  const togglePlanMode = () => {
    // Frozen togglePlanMode: a legacy plan chip peels off as the thread's
    // interaction mode flips.
    if (command?.name === "plan") clientStore.setDraftCommand(thread.id, undefined);
    tryCall("threads:set-interaction-mode", {
      threadId: thread.id,
      mode: planOn ? "build" : "plan",
    });
  };
  const pick = (c: SlashCommand) => {
    // Frozen pick(): the typed slash word leaves the draft. The built-in
    // plan command never becomes a chip — it flips the thread's
    // interaction mode (frozen togglePlanMode).
    if (slash) {
      // Frozen inline slash removal: when the word is bounded by spaces its
      // leading separator goes with it, so "hello /compact world" collapses
      // to "hello world" instead of leaving a double space.
      let removeStart = slash.start;
      if (
        slash.start > 0 &&
        text.charAt(slash.start - 1) === " " &&
        (slash.end >= text.length || text.charAt(slash.end) === " ")
      )
        removeStart = slash.start - 1;
      const next = text.slice(0, removeStart) + text.slice(slash.end);
      clientStore.setDraft(thread.id, next);
      setCaret(removeStart);
    }
    if (c.isBuiltIn && c.name === "plan") {
      togglePlanMode();
    } else {
      clientStore.setDraftCommand(thread.id, {
        name: c.name,
        detail: c.detail,
        isBuiltIn: c.isBuiltIn,
      });
    }
    setSelIdx(0);
    taRef.current?.focus();
  };
  const replaceMention = (token: string) => {
    if (!mention) return;
    // Frozen pick(): replace the typed "@query" word with the selected token.
    const next = `${text.slice(0, mention.start)}${token} ${text.slice(caret)}`;
    clientStore.setDraft(thread.id, next);
    setSelIdx(0);
    const pos = mention.start + token.length + 1;
    setCaret(pos);
    requestAnimationFrame(() => {
      const el = taRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(pos, pos);
      }
    });
  };
  const pickFile = (path: string) => replaceMention(`@${path.replace(/\/$/, "")}`);
  const pickChatMention = (target: ChatThread) =>
    replaceMention(encodeThreadMentionToken(target.id, threadDisplayTitle(target.title, t) || t("Untitled")));
  const providerName =
    mode === "synthetic-stdio"
      ? t("Synthetic stdio")
      : mode === "codex"
        ? t("Codex")
        : mode === "claude"
          ? t("Claude Code")
          : t("Mock Provider");

  const send = () => {
    if (readOnly) return;
    // v3.5.1 ComposerTextView.commitPendingText: sending while an IME is
    // composing uses the field's live committed text, not a stale draft.
    const liveText = taRef.current?.value;
    const committed = draftTextForSend(text, liveText, composingRef.current);
    if (committed !== text) clientStore.setDraft(thread.id, committed);
    // F09: an armed edit always takes the resend path — queueing an
    // edited message behind the running turn would silently skip the
    // rewind; the engine refuses resend while busy with a clear error.
    if (running && !editTarget) void clientStore.interruptSendDraft(thread.id);
    else void clientStore.sendDraft(thread.id);
  };

  // P0-15: the context (@) trigger opens the frozen ComposerContextPopover —
  // one searchable surface for files, chats, skills and recent attachments.
  const [ctxOpen, setCtxOpen] = useState(false);
  const ctxButtonRef = useRef<HTMLButtonElement>(null);
  const { popRef: ctxMenuRef, position: ctxMenuPos } = useAnchoredPopover<HTMLDivElement>({
    open: ctxOpen,
    targetKey: ctxOpen ? `${thread.id}:ctx-add` : null,
    anchorRef: ctxButtonRef,
    estimatedSize: { width: 400, height: 420 },
    preferredSide: "top",
    align: "end",
    constrainSideHeight: true,
    gap: 6,
    maxWidth: 400,
    maxHeight: 440,
    layoutKey: `${thread.interactionMode ?? "build"}:${providerCommands.length}`,
  });
  useEffect(() => {
    if (!ctxOpen) return;
    const down = (event: MouseEvent): void => {
      const target = event.target as Node | null;
      if (!target) return;
      if (ctxButtonRef.current?.contains(target) || ctxMenuRef.current?.contains(target)) return;
      setCtxOpen(false);
    };
    const key = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      const target = event.target as Node | null;
      if (target && ctxMenuRef.current?.contains(target)) return;
      event.preventDefault();
      event.stopPropagation();
      setCtxOpen(false);
    };
    const blur = (): void => setCtxOpen(false);
    document.addEventListener("mousedown", down, true);
    document.addEventListener("keydown", key, true);
    window.addEventListener("blur", blur);
    return () => {
      document.removeEventListener("mousedown", down, true);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", blur);
    };
  }, [ctxOpen, ctxMenuRef]);
  const toggleContextMenu = () => {
    if (!ctxOpen) void loadProviderCommands(false);
    setCtxOpen(!ctxOpen);
  };
  const pickDownload = async (id: string) => {
    setCtxOpen(false);
    const r = await clientStore.attachDownloads(thread.id, [id]);
    attachNoteFor(r.dropped);
  };
  const focusComposer = () => taRef.current?.focus();

  // F05 paste/drop — frozen ComposerTextView.paste: file URLs and
  // textless image data attach instead of inserting text. The renderer
  // ships the bytes it already holds; attachment payloads never carry paths.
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
  const planOn = thread.interactionMode === "plan";
  const otherThreads = (clientStore.snapshot?.threads ?? [])
    .filter((x) => x.id !== thread.id && !x.isArchived && !x.hydraHead)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 5);
  const dlPicker = clientStore.snapshot?.settings.recentDownloadsPicker !== false;
  const isDarwin2 = isDarwin;
  const sendEnabled = running || !!(text.trim() || command || attachments.length);
  const sendTitle = running
    ? `${t("Stop")} · ${t("Return steers")}`
    : queueChord
      ? `${t("Send (Return)")} · ${t("Queue behind the running turn (%@)", chordLabel(queueChord, isDarwin))}`
      : t("Send (Return)");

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
          // Folders are the app shell's project-drop lane, not zero-byte
          // attachments. Chromium exposes that distinction on the drop items.
          const items = Array.from(e.dataTransfer?.items ?? []);
          const folders = new Set(
            items
              .filter((item) => {
                if (item.kind !== "file") return false;
                const entry = (item as DataTransferItem & {
                  webkitGetAsEntry?: () => { isDirectory?: boolean } | null;
                }).webkitGetAsEntry?.();
                return entry?.isDirectory === true;
              })
              .map((item) => item.getAsFile())
              .filter((file): file is File => file !== null),
          );
          const filesOnly = Array.from(fl).filter((file) => !folders.has(file));
          if (filesOnly.length > 0) void attachFileList(filesOnly);
        }
      }}
    >
      <div className="composer-col">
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
        <div className="composer-card">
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
            {suggestOpen && anchoredPopoverPortal(
              <div
                ref={suggestMenuRef}
                className="suggest-menu"
                role="listbox"
                aria-label={
                  items.length > 0
                    ? t("Commands · Recently used first")
                    : t("Files & chats")
                }
                style={suggestMenuPos ? {
                  ...anchoredPopoverStyle(suggestMenuPos),
                  width: suggestionWidth,
                  height: suggestionHeight,
                } : undefined}
              >
                {items.length > 0 ? (
                  <>
                    <div className="suggest-head">{t("Commands · Recently used first")}</div>
                    {providerCommandError && (
                      <>
                        <div className="quick-command-error">{providerCommandError}</div>
                        <button
                          type="button"
                          className="quick-command-retry"
                          onMouseDown={(e) => {
                            e.preventDefault();
                            void loadProviderCommands(true);
                          }}
                        >
                          <span className="quick-suggest-icon" aria-hidden="true">↻</span>
                          <span>{t("Retry loading commands")}</span>
                        </button>
                      </>
                    )}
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
                        <span className="suggest-detail">{slashDetailText(c, t)}</span>
                      </button>
                    ))}
                  </>
                ) : (
                  <>
                    <div className="quick-suggest-tabs" role="tablist" aria-label={t("Files & chats")}>
                      {(["all", "files", "chats"] as MentionFilter[]).map((filter) => (
                        <button
                          key={filter}
                          type="button"
                          role="tab"
                          aria-selected={mentionFilter === filter}
                          className={mentionFilter === filter ? "on" : ""}
                          onMouseEnter={() => setSelIdx(0)}
                          onMouseDown={(e) => {
                            e.preventDefault();
                            if (mention) setMentionFilterSelection({ start: mention.start, filter });
                            setSelIdx(0);
                            taRef.current?.focus();
                          }}
                        >
                          {filter === "all" ? t("All") : filter === "files" ? t("Files") : t("Chats")}
                        </button>
                      ))}
                      <span className="quick-suggest-tabhint" aria-hidden="true">Tab</span>
                    </div>
                    {mentionRows.length === 0 && (
                      <div className="quick-suggest-empty">
                        {mentionFilter === "files" ? t("No matching files") : mentionFilter === "chats" ? t("No matching chats") : t("No matching items")}
                      </div>
                    )}
                    {mentionRows.map((row, i) => row.kind === "file" ? (
                      <button
                        key={`file:${row.path}`}
                        role="option"
                        aria-selected={i === sel}
                        className={`suggest-row${i === sel ? " sel" : ""}`}
                        title={row.path}
                        onMouseEnter={() => setSelIdx(i)}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          pickFile(row.path);
                        }}
                      >
                        <span className="quick-suggest-icon" aria-hidden="true">
                          {row.path.endsWith("/") ? <Folder size={14} strokeWidth={1.7} /> : <FileText size={14} strokeWidth={1.7} />}
                        </span>
                        <span className="suggest-name">{baseName(row.path)}</span>
                        <span className="suggest-detail">{parentName(row.path)}</span>
                      </button>
                    ) : (
                      <button
                        key={`chat:${row.thread.id}`}
                        role="option"
                        aria-selected={i === sel}
                        className={`suggest-row ctx-row-thread${i === sel ? " sel" : ""}`}
                        onMouseEnter={() => setSelIdx(i)}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          pickChatMention(row.thread);
                        }}
                      >
                        <span className="quick-context-row-icon" aria-hidden="true"><MessageSquare size={14} strokeWidth={1.7} /></span>
                        <span className="suggest-name">{threadDisplayTitle(row.thread.title, t) || t("Untitled")}</span>
                        <span className="suggest-detail">{row.detail}</span>
                        {threadMentionTokens(text).some((token) => token.threadId === row.thread.id.toLowerCase()) && <span className="quick-check">✓</span>}
                      </button>
                    ))}
                  </>
                )}
              </div>
            )}
            <textarea
              ref={taRef}
              data-composer-input={thread.id}
              aria-label={t("Message")}
              className={showsPrediction ? "has-prediction" : undefined}
              placeholder={
                readOnly
                  ? t("read-only: close failed earlier — no new work is accepted")
                  : planOn
                    ? t("Describe what you want to plan")
                    : t("Ask %@ to build, fix or explain. @ for files & chats, / for skills", providerName)
              }
              value={text}
              rows={1}
              disabled={readOnly}
              onCompositionStart={() => {
                composingRef.current = true;
                if (showsPrediction) clientStore.dismissPrediction(thread.id);
              }}
              onCompositionEnd={(e) => {
                composingRef.current = false;
                clientStore.setDraft(thread.id, e.currentTarget.value);
                setCaret(e.currentTarget.selectionStart);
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
                if (e.key === "Escape" && (suggestOpen || showsPrediction || ctxOpen)) e.stopPropagation();
                if (suggestOpen) {
                  if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setSelIdx((i) => Math.max(0, i - 1));
                    return;
                  }
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    const rows = items.length || mentionRows.length;
                    setSelIdx((i) => Math.min(rows - 1, i + 1));
                    return;
                  }
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setDismissedText(text);
                    return;
                  }
                  if (e.key === "Tab" && items.length === 0 && mention) {
                    e.preventDefault();
                    const nextFilter: MentionFilter = mentionFilter === "all" ? "files" : mentionFilter === "files" ? "chats" : "all";
                    setMentionFilterSelection({ start: mention.start, filter: nextFilter });
                    setSelIdx(0);
                    return;
                  }
                  if (e.key === "Enter" || e.key === "Tab") {
                    e.preventDefault();
                    const item = items.length > 0 ? items[sel] : mentionRows[sel];
                    if (item === undefined) return;
                    if (items.length > 0) pick(item as SlashCommand);
                    else {
                      const row = item as MentionRow;
                      if (row.kind === "file") pickFile(row.path);
                      else pickChatMention(row.thread);
                    }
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
          <div className="composer-controls">
            <div className="composer-controls-left">
              {(mode === "codex" || mode === "claude" || mode === "acp") && <ModelPicker thread={thread} readOnly={readOnly} />}
            </div>
            <span className="composer-controls-flex" aria-hidden="true" />
            <RuntimeModePicker thread={thread} readOnly={readOnly} />
            <span className="ctx-add">
              <button
                ref={ctxButtonRef}
                type="button"
                className={`ctx-add-btn${ctxOpen ? " on" : ""}`}
                title={t("Add files, chats, or skills")}
                aria-label={t("Add files, chats, or skills")}
                aria-haspopup="menu"
                aria-expanded={ctxOpen}
                disabled={readOnly}
                onKeyDown={(event) => {
                  if (event.key === "Escape" && ctxOpen) event.stopPropagation();
                }}
                onClick={() => void toggleContextMenu()}
              >
                <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                  <circle cx="7.9" cy="8" r="2.35" />
                  <path d="M10.25 5.65V8.8A1.75 1.75 0 0 0 13.75 8.8V8A5.75 5.75 0 1 0 11.38 12.65" />
                </svg>
              </button>
              {ctxOpen && anchoredPopoverPortal(
                <ComposerContextMenu
                  menuRef={ctxMenuRef}
                  snapshot={clientStore.snapshot}
                  currentThreadId={thread.id}
                  preferredProjectId={thread.projectId ?? null}
                  draftText={text}
                  attachedNames={attachments.map((row) => row.name)}
                  activeCommandName={command?.name}
                  isPlanMode={planOn}
                  providerCommands={providerCommands}
                  providerCommandError={providerCommandError}
                  onRetryCommands={() => loadProviderCommands(true)}
                  onClose={() => setCtxOpen(false)}
                  onChooseFiles={() => void attach()}
                  onToggleFileMention={(path) => {
                    if (fileMentionedInDraft(path)) {
                      removeFileMentionFromDraft(path);
                    } else {
                      insertAtCaret(`@${path} `);
                    }
                  }}
                  onToggleThreadMention={(target) => {
                    if (threadMentionedInDraft(target.id)) {
                      removeThreadMentionFromDraft(target.id);
                    } else {
                      insertAtCaret(encodeThreadMentionToken(target.id, threadDisplayTitle(target.title, t) || t("Untitled")) + " ");
                    }
                  }}
                  onSelectCommand={(row) => {
                    if (row && row.isBuiltIn && row.name === "plan") {
                      togglePlanMode();
                    } else {
                      clientStore.setDraftCommand(
                        thread.id,
                        row
                          ? {
                              name: row.name,
                              detail: row.detail,
                              isBuiltIn: row.isBuiltIn,
                            }
                          : undefined,
                      );
                    }
                  }}
                  onTogglePlanMode={togglePlanMode}
                  onAttachDownload={(item) => void pickDownload(item.id)}
                  onFocusEditor={focusComposer}
                  style={anchoredPopoverStyle(ctxMenuPos)}
                />
              )}
            </span>
            <ContextMeter thread={thread} mode={mode} />
            <button
              type="button"
              className={`send-btn primary${sendEnabled && !readOnly ? " on" : ""}`}
              aria-label={running ? t("Stop") : t("Send")}
              title={sendTitle}
              disabled={readOnly || (!running && !text.trim() && !command && !attachments.length) || (!running && pending)}
              onClick={() => {
                if (running) tryCall("turns:cancel", { threadId: thread.id });
                else send();
              }}
            >
              {running ? (
                <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
                  <rect x="1.5" y="1.5" width="9" height="9" rx="1.5" fill="currentColor" />
                </svg>
              ) : (
                <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
                  <path
                    d="M7 11.5v-8M3.5 6.5 7 3l3.5 3.5"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              )}
            </button>
          </div>
          {/* F22/F26 frozen ComposerWorkingDots — accent dots wave along the
              card's bottom while a turn runs; reduced motion takes it out in CSS. */}
          {running && <div className="work-dots" aria-hidden="true" />}
        </div>
      </div>
    </div>
  );
}
