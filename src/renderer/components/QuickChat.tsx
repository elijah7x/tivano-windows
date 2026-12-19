// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-16.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-21 quick chat, translated from Tivano macOS v3.2.2
// Tivano/App/QuickChat/QuickChatView.swift, QuickChatPanel.swift,
// GlobalHotKey.swift, Tivano/App/Views/Composer/ComposerContextPopover.swift
// and ComposerView.swift. The Swift composition is one 640-wide floating glass
// card (plus 24px of clear space around it): chips, attachment rows, a 16pt
// composer that grows from 26 to 170px, then a bottom row with the model
// picker, context + button, expand control and a 32px round send button.
// Honest Windows deltas: Electron has no nonactivating NSPanel, so the
// window takes real focus only while shown; model rows list only the
// provider-reported catalog rather than fabricating unavailable models.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "../client";
import { LanguageContext, useT } from "../locale";
import { threadDisplayTitle } from "../threadTitle";
import { TURN_TEXT_LIMIT, defaultBackdropOpacityForThemeStyle, resolveAppLanguage } from "../../shared/types";
import type {
  AppInfo,
  ChatThread,
  CodexModelCatalog,
  DownloadItem,
  LanguageId,
  Snapshot,
} from "../../shared/types";
import type { HydraPair } from "../../shared/hydra";
import {
  newChatPresetChoices,
  newChatPresetTitle,
  newChatProviderAvailable,
  resolveNewChatPreset,
} from "../../shared/newChatDefault";
import { encodeThreadMentionToken, mentionQueryAt, threadMentionTokens } from "../../shared/fileMention";
import {
  balanceQuickChatOverviewThreads,
  isPreferredProjectQuickChatThread,
  isReferenceableQuickChatThread,
  matchingQuickChatThreads,
  topUpQuickChatOverviewThreads,
} from "../../shared/quickChatMatching";
import {
  builtinSlashCommands,
  quickSlashQueryAt,
  slashSuggestions,
  type DraftCommand,
  type SlashCommand,
} from "../../shared/slashCommands";
import { matchingQuickChatDownloads, quickChatFilesEmptyLabel } from "../../shared/quickChatDownloads";
import { fontSizeOffsets } from "../../shared/typeScale";
import { applyTheme } from "../theme";
import { anchoredPopoverStyle, useAnchoredPopover } from "../useAnchoredPopover";
import { textareaCaretAnchor } from "../textareaCaretAnchor";
import {
  fontForText,
  measureTextWidth,
  TruncatedText,
  truncateTextToWidth,
  type TextTruncationMode,
} from "../textTruncation";

/** One chip choice: automatic Last selection, a plain model, or (P2-42)
 *  a sub-agent preset. Automatic follows the saved default (or true
 *  Last selection); the separate no-preset row is the explicit plain
 *  fallback even before the provider catalog is ready. */
type QuickChoice =
  | { kind: "auto" }
  | { kind: "none" }
  | { kind: "model"; id: string; name: string }
  | { kind: "pair"; pair: HydraPair };

type QuickAttachment = {
  id: string;
  file: File;
  name: string;
  size: number;
  image: boolean;
  previewUrl?: string;
};

type QuickDownloadAttachment = {
  id: string;
  downloadId: string;
  name: string;
  size: number;
  image: boolean;
  failed?: boolean;
};

type QuickDownloadOutcome = {
  sent?: boolean;
  failedDownloadIds?: unknown;
};

function quickFailedDownloadIds(raw: unknown): Set<string> {
  const ids = (raw as QuickDownloadOutcome | undefined)?.failedDownloadIds;
  if (!Array.isArray(ids)) return new Set();
  return new Set(ids.filter((id): id is string => typeof id === "string"));
}

type MentionFilter = "all" | "files" | "chats";
type ContextTab = "all" | "files" | "chats" | "skills";
type ContextScope = "all" | "currentProject" | "standalone" | `project:${string}`;
type MentionRow =
  | { kind: "file"; path: string; title: string; detail: string }
  | { kind: "chat"; thread: ChatThread; title: string; detail: string };

const AUTO_CHOICE: QuickChoice = { kind: "auto" };
const NO_PRESET_CHOICE: QuickChoice = { kind: "none" };
const ATTACHMENT_LIMIT = 8;

const nextFrame = (cb: () => void): void => {
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(cb);
  else setTimeout(cb, 0);
};

function choiceKey(c: QuickChoice | null): string {
  if (!c) return "";
  if (c.kind === "auto") return "auto";
  if (c.kind === "none") return "none";
  return c.kind === "model" ? `m:${c.id}` : `p:${c.pair.id}`;
}

function fmtSize(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

function baseName(path: string): string {
  const clean = path.replace(/\/$/, "");
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] || clean;
}

function parentName(path: string): string {
  const clean = path.replace(/\/$/, "");
  const idx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return idx > 0 ? clean.slice(0, idx) : "";
}

function readFileDataUrl(file: File): Promise<string | undefined> {
  if (typeof FileReader !== "function") return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : undefined);
    reader.onerror = () => resolve(undefined);
    reader.readAsDataURL(file);
  });
}

function QuickSuggestionRowText(props: { title: string; detail: string; detailMode: TextTruncationMode }) {
  const wrapRef = useRef<HTMLSpanElement>(null);
  const titleRef = useRef<HTMLSpanElement>(null);
  const detailRef = useRef<HTMLSpanElement>(null);
  const [parts, setParts] = useState({
    titleText: props.title,
    detailText: props.detail,
    titleWidth: null as number | null,
    detailWidth: null as number | null,
  });

  useLayoutEffect(() => {
    const update = () => {
      const wrap = wrapRef.current;
      const titleEl = titleRef.current;
      const detailEl = detailRef.current;
      if (!wrap || !titleEl) return;
      const width = wrap.clientWidth;
      const titleFont = fontForText(titleEl);
      const detailFont = detailEl ? fontForText(detailEl) : titleFont;
      if (!width || !titleFont || measureTextWidth(props.title, titleFont) <= 0) {
        setParts((current) => (
          current.titleText === props.title && current.detailText === props.detail && current.titleWidth === null && current.detailWidth === null
            ? current
            : { titleText: props.title, detailText: props.detail, titleWidth: null, detailWidth: null }
        ));
        return;
      }
      const spacing = 12;
      const titleIdeal = measureTextWidth(props.title, titleFont);
      const detailIdeal = props.detail ? measureTextWidth(props.detail, detailFont) : 0;
      let titleWidth = titleIdeal;
      let detailWidth = detailIdeal;
      if (!props.detail) {
        titleWidth = Math.min(titleIdeal, width);
      } else if (titleIdeal + detailIdeal + spacing > width) {
        const available = Math.max(0, width - spacing);
        const minDetail = Math.min(detailIdeal, Math.floor(available * 0.36));
        titleWidth = Math.min(titleIdeal, Math.max(0, available - minDetail));
        detailWidth = Math.max(0, available - titleWidth);
      }
      const next = {
        titleText: truncateTextToWidth(props.title, titleWidth, titleFont, "middle"),
        detailText: props.detail ? truncateTextToWidth(props.detail, detailWidth, detailFont, props.detailMode) : "",
        titleWidth,
        detailWidth,
      };
      setParts((current) => (
        current.titleText === next.titleText &&
        current.detailText === next.detailText &&
        current.titleWidth === next.titleWidth &&
        current.detailWidth === next.detailWidth
          ? current
          : next
      ));
    };
    update();
    const observer = typeof ResizeObserver === "function" && wrapRef.current ? new ResizeObserver(update) : null;
    if (observer && wrapRef.current) observer.observe(wrapRef.current);
    return () => observer?.disconnect();
  }, [props.title, props.detail, props.detailMode]);

  return (
    <span ref={wrapRef} className="quick-suggest-text-layout">
      <span
        ref={titleRef}
        className="quick-suggest-title"
        style={parts.titleWidth === null ? undefined : { width: parts.titleWidth }}
      >
        {parts.titleText}
      </span>
      <span className={`quick-suggest-detail-space${props.detail ? "" : " empty"}`} aria-hidden="true" />
      {props.detail && (
        <span
          ref={detailRef}
          className="quick-suggest-detail"
          style={parts.detailWidth === null ? undefined : { width: parts.detailWidth }}
        >
          {parts.detailText}
        </span>
      )}
    </span>
  );
}

function slashDetailText(
  row: { detail: string; isBuiltIn: boolean },
  t: (key: string, ...vars: string[]) => string,
): string {
  return row.isBuiltIn ? t(row.detail) : row.detail;
}

function QuickChatInner() {
  const t = useT();
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const loadSeq = useRef(0);
  const mentionSeq = useRef(0);
  const contextSeq = useRef(0);
  const contextDownloadSeq = useRef(0);
  const commandSeq = useRef(0);
  const commandLoadRef = useRef<{ key: string; promise: Promise<void> } | null>(null);
  const resizeSeq = useRef(0);
  const [choices, setChoices] = useState<QuickChoice[]>([AUTO_CHOICE]);
  const [choice, setChoice] = useState<QuickChoice>(AUTO_CHOICE);
  const [defaultPair, setDefaultPair] = useState<HydraPair | undefined>();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [text, setText] = useState("");
  const [caret, setCaret] = useState(0);
  const [plan, setPlan] = useState(false);
  const [command, setCommand] = useState<DraftCommand | null>(null);
  const [attachments, setAttachments] = useState<QuickAttachment[]>([]);
  const [downloadAttachments, setDownloadAttachments] = useState<QuickDownloadAttachment[]>([]);
  const [attachmentNotice, setAttachmentNotice] = useState<string | null>(null);
  const [previewAttachmentId, setPreviewAttachmentId] = useState<string | null>(null);
  const [contextOpen, setContextOpen] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const [mentionFilter, setMentionFilter] = useState<MentionFilter>("all");
  const [mentionFiles, setMentionFiles] = useState<string[]>([]);
  const [contextTab, setContextTab] = useState<ContextTab>("all");
  const [contextScope, setContextScope] = useState<ContextScope>("all");
  const [contextQuery, setContextQuery] = useState("");
  const [contextFiles, setContextFiles] = useState<string[]>([]);
  const [contextFilesLoading, setContextFilesLoading] = useState(false);
  const [contextFilesLoaded, setContextFilesLoaded] = useState(false);
  const [contextDownloads, setContextDownloads] = useState<DownloadItem[]>([]);
  const [contextDownloadsLoading, setContextDownloadsLoading] = useState(false);
  const [contextDownloadsLoaded, setContextDownloadsLoaded] = useState(false);
  const [providerCommands, setProviderCommands] = useState<SlashCommand[]>([]);
  const [providerCommandError, setProviderCommandError] = useState<string | null>(null);
  const contextNeedle = contextQuery.trim();
  const [dismissedMentionText, setDismissedMentionText] = useState<string | null>(null);
  const [selIdx, setSelIdx] = useState(0);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const [r, s, i] = await Promise.all([
        api().invoke("models:list", {}),
        api().invoke("state:get", {}),
        api().invoke("app:info", {}),
      ]);
      if (seq !== loadSeq.current) return;
      const cat = r as CodexModelCatalog;
      const snap = s as Snapshot;
      const settings = snap.settings;
      const info = i as AppInfo;
      const pairs = settings.hydraPairs ?? [];
      const ctx = {
        hydraOn: settings.hydraEnabled !== false,
        providerId: info.mode,
        providerAvailable: newChatProviderAvailable(info.mode, info.codex),
      };
      setSnapshot(snap);
      setDefaultPair(
        resolveNewChatPreset(settings.newThreadDefaultPairId, pairs, ctx),
      );
      // Honest: no fabricated model list while the catalog is not ready.
      // The no-preset row is always present, so a preset-only list still
      // has a plain fallback and never renders as a blank chip.
      const list: QuickChoice[] = [
        AUTO_CHOICE,
        NO_PRESET_CHOICE,
        ...(cat.state === "ready"
          ? cat.models.map((m): QuickChoice => ({
              kind: "model",
              id: m.id,
              name: m.name || m.id,
            }))
          : []),
        ...newChatPresetChoices(pairs, ctx).map((pair): QuickChoice => ({
          kind: "pair",
          pair,
        })),
      ];
      setChoices(list);
      setChoice((prev) =>
        list.find((c) => choiceKey(c) === choiceKey(prev)) ?? AUTO_CHOICE,
      );
    } catch {
      /* keep the last honest choices when a refresh fails */
    }
  }, []);

  useEffect(() => {
    if (!snapshot) return;
    const mq = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
    const apply = () =>
      applyTheme(
        document.documentElement,
        snapshot.settings.theme,
        mq?.matches ?? false,
        snapshot.settings.appearanceMode ?? "system",
        snapshot.info?.systemAccentColor ?? null,
        snapshot.settings.themeStyle ?? "liquidGlass",
        snapshot.settings.backdropOpacity ?? defaultBackdropOpacityForThemeStyle(snapshot.settings.themeStyle ?? "liquidGlass"),
      );
    apply();
    mq?.addEventListener("change", apply);
    return () => mq?.removeEventListener("change", apply);
  }, [
    snapshot?.settings.theme,
    snapshot?.settings.themeStyle,
    snapshot?.settings.appearanceMode,
    snapshot?.settings.backdropOpacity,
    snapshot?.info?.systemAccentColor,
  ]);

  useEffect(() => {
    if (!snapshot) return;
    const off = fontSizeOffsets(snapshot.settings.fontSizes);
    const root = document.documentElement;
    root.style.setProperty("--fs-ui-off", `${off.ui}px`);
    root.style.setProperty("--fs-content-off", `${off.content}px`);
    root.style.setProperty("--fs-code-off", `${off.code}px`);
  }, [snapshot?.settings.fontSizes]);

  useEffect(() => {
    void load();
    areaRef.current?.focus?.();
    const onFocus = () => {
      void load();
      areaRef.current?.focus?.();
    };
    window.addEventListener("focus", onFocus);
    const offEvent = api().onEvent((event) => {
      if (
        event.type === "settings-changed" ||
        event.type === "thread-added" ||
        event.type === "thread-updated" ||
        event.type === "thread-removed" ||
        event.type === "slash-recorded"
      )
        void load();
    });
    return () => {
      window.removeEventListener("focus", onFocus);
      offEvent();
    };
  }, [load]);

  // ComposerTextView's fitted text height, capped at the frozen 26-170px
  // editor range. The textarea itself scrolls beyond the cap.
  useEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    if (!el.style) return;
    el.style.height = "26px";
    const measured = el.scrollHeight || 26;
    const next = Math.min(170, Math.max(26, measured));
    el.style.height = next + "px";
    el.style.overflowY = measured > 170 ? "auto" : "hidden";
  }, [text]);

  const presetTitle = (pair: HydraPair) =>
    newChatPresetTitle(
      pair,
      (prov) => t("Any %@ model", prov),
      (lead) => t("%@ + itself", lead),
    );
  const chooseModel = (next: QuickChoice) => {
    setChoice(next);
    setModelOpen(false);
    areaRef.current?.focus?.();
  };
  const choiceRowLabel = (c: QuickChoice): string =>
    c.kind === "pair"
      ? presetTitle(c.pair)
      : c.kind === "model"
        ? c.name
        : c.kind === "none"
          ? t("No preset")
          : defaultPair
            ? t("Default: %@", presetTitle(defaultPair))
            : t("Last selection");
  const chipLabel =
    choice.kind === "pair"
      ? presetTitle(choice.pair)
      : choice.kind === "model"
        ? choice.name
        : choice.kind === "none"
          ? t("No preset")
          : defaultPair
            ? t("Default: %@", presetTitle(defaultPair))
            : t("Last selection");

  const previewProjectId = useMemo(() => {
    if (!snapshot) return null;
    if ((snapshot.settings.newThreadLocation ?? "recent") === "standalone") return null;
    // Frozen currentAffiliation: the selected chat wins. Windows does not
    // persist lastThreadAffiliation yet, so the next fallback is the newest
    // ordinary unarchived chat, then standalone.
    const selected = snapshot.threads.find((th) => th.id === snapshot.selectedThreadId);
    if (selected) return selected.projectId ?? null;
    const recent = snapshot.threads
      .filter((th) => !th.isArchived && !th.parentThreadId && !th.hydraHead)
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
    return recent?.projectId ?? null;
  }, [snapshot]);

  // Frozen QuickChatView.loadCommands: the provider's own skill rows are
  // scoped to the preview working directory and refreshed when that key
  // changes; standalone previews have no working directory and therefore
  // no provider command catalog.
  const loadProviderCommands = useCallback((force = false): Promise<void> => {
    if (!previewProjectId) {
      commandSeq.current += 1;
      commandLoadRef.current = null;
      setProviderCommands([]);
      setProviderCommandError(null);
      return Promise.resolve();
    }
    const key = previewProjectId;
    const pending = commandLoadRef.current;
    if (pending?.key === key) return pending.promise;
    const seq = ++commandSeq.current;
    const promise = (async () => {
      try {
        const result = await api().invoke("slash:list", {
          projectId: previewProjectId,
          force,
        }) as { commands?: SlashCommand[]; error?: string };
        if (seq !== commandSeq.current) return;
        setProviderCommands(Array.isArray(result.commands) ? result.commands : []);
        setProviderCommandError(typeof result.error === "string" ? result.error : null);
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
  }, [previewProjectId]);

  useEffect(() => {
    void loadProviderCommands(false);
  }, [loadProviderCommands]);

  useEffect(() => {
    if (!contextOpen) return;
    if (contextTab === "all" || contextTab === "skills") void loadProviderCommands(false);
  }, [contextOpen, contextTab, loadProviderCommands]);

  const noteAttachments = useCallback((dropped: number) => {
    if (dropped <= 0) return;
    setAttachmentNotice(
      dropped === 1
        ? t("One file was left out: a message holds %d attachments", String(ATTACHMENT_LIMIT))
        : t("%d files were left out: a message holds %d attachments", String(dropped), String(ATTACHMENT_LIMIT)),
    );
  }, [t]);

  const noteDownloadFailures = useCallback((count: number) => {
    if (count <= 0) return;
    setAttachmentNotice(
      count === 1
        ? t("One download was left out because it could not be attached.")
        : t("%d downloads were left out because they could not be attached.", String(count)),
    );
  }, [t]);

  useEffect(() => {
    if (!attachmentNotice) return;
    const timer = setTimeout(() => setAttachmentNotice(null), 5000);
    return () => clearTimeout(timer);
  }, [attachmentNotice]);

  const addFiles = useCallback((files: Iterable<File>) => {
    const incoming = Array.from(files);
    if (!incoming.length) return;
    setAttachments((prev) => {
      const room = Math.max(0, ATTACHMENT_LIMIT - downloadAttachments.length - prev.length);
      const kept = incoming.slice(0, room);
      noteAttachments(incoming.length - kept.length);
      const rows = kept.map((file) => {
        const image = /^image\/(png|jpe?g|gif|bmp|webp|avif)$/i.test(file.type);
        const row: QuickAttachment = {
          id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
          file,
          name: file.name || "file",
          size: file.size,
          image,
        };
        if (image) {
          void readFileDataUrl(file).then((previewUrl) => {
            if (!previewUrl) return;
            setAttachments((cur) =>
              cur.map((item) => (item.id === row.id ? { ...item, previewUrl } : item)),
            );
          });
        }
        return row;
      });
      return [...prev, ...rows];
    });
    areaRef.current?.focus?.();
  }, [downloadAttachments.length, noteAttachments]);

  const openFilePicker = useCallback(() => {
    void api()
      .invoke("quick:picker", { open: true })
      .catch(() => undefined)
      .then(() => fileRef.current?.click?.());
  }, []);

  const removeAttachment = (id: string) => {
    setAttachments((prev) => prev.filter((a) => a.id !== id));
    setPreviewAttachmentId((cur) => (cur === id ? null : cur));
    areaRef.current?.focus?.();
  };

  const mention = mentionQueryAt(text, caret);
  const mentionActive = !!mention && dismissedMentionText !== text;
  const slash = quickSlashQueryAt(text, caret);
  const slashActive = !!slash && dismissedMentionText !== text;
  const slashQuery = slash?.query ?? "";
  const slashRows = useMemo<SlashCommand[]>(() => {
    if (!slashActive) return [];
    const mode = snapshot?.info.mode ?? "mock";
    return slashSuggestions(
      [
        ...builtinSlashCommands(snapshot?.info.supportsCompact === true),
        ...providerCommands,
      ],
      slashQuery,
      snapshot?.recentCommands?.[mode] ?? [],
    );
  }, [slashActive, slashQuery, snapshot, providerCommands]);

  useEffect(() => {
    if (!mentionActive || !mention || mentionFilter === "chats" || !previewProjectId) {
      setMentionFiles([]);
      return;
    }
    const seq = ++mentionSeq.current;
    void api()
      .invoke("mention:search", {
        projectId: previewProjectId,
        query: mention.query,
        limit: mentionFilter === "all" ? 12 : 20,
      })
      .then((r) => {
        if (seq === mentionSeq.current) setMentionFiles((r as { paths: string[] }).paths);
      })
      .catch(() => {
        if (seq === mentionSeq.current) setMentionFiles([]);
      });
  }, [mentionActive, mention?.start, mention?.query, mentionFilter, previewProjectId]); // eslint-disable-line react-hooks/exhaustive-deps

  const mentionRows = useMemo<MentionRow[]>(() => {
    if (!mentionActive || !mention) return [];
    const rows: MentionRow[] = [];
    if (mentionFilter !== "chats") {
      for (const path of mentionFiles.slice(0, mentionFilter === "all" ? 12 : 20)) {
        rows.push({ kind: "file", path, title: baseName(path), detail: parentName(path) });
      }
    }
    if (mentionFilter !== "files" && snapshot) {
      const limit = mentionFilter === "all" ? 6 : 16;
      const matched = matchingQuickChatThreads({
        query: mention.query,
        threads: snapshot.threads,
        projects: snapshot.projects,
        preferredProjectId: previewProjectId,
        limit,
        labels: {
          standalone: t("Standalone"),
          running: t("Running"),
          oneTurn: t("1 turn"),
          manyTurns: (count) => t("%d turns", String(count)),
          newThread: t("New thread"),
        },
      });
      for (const hit of matched) {
        rows.push({
          kind: "chat",
          thread: hit.thread,
          title: threadDisplayTitle(hit.thread.title, t) || t("Untitled"),
          detail: hit.detail,
        });
      }
    }
    return rows;
  }, [mentionActive, mention, mentionFiles, mentionFilter, snapshot, previewProjectId, t]);

  useEffect(() => {
    if (!contextOpen || !previewProjectId) {
      setContextFiles([]);
      setContextFilesLoading(false);
      setContextFilesLoaded(false);
      return;
    }
    if (contextTab === "chats" || contextTab === "skills") return;
    const seq = ++contextSeq.current;
    setContextFilesLoading(true);
    void api()
      .invoke("mention:search", {
        projectId: previewProjectId,
        query: contextNeedle,
        limit: contextTab === "all" ? 12 : 24,
      })
      .then((r) => {
        if (seq !== contextSeq.current) return;
        setContextFiles((r as { paths: string[] }).paths);
        setContextFilesLoading(false);
        setContextFilesLoaded(true);
      })
      .catch(() => {
        if (seq !== contextSeq.current) return;
        setContextFiles([]);
        setContextFilesLoading(false);
        setContextFilesLoaded(true);
      });
  }, [contextOpen, contextTab, contextNeedle, previewProjectId]);

  useEffect(() => {
    const enabled = snapshot?.settings.recentDownloadsPicker !== false;
    if (!contextOpen) {
      setContextDownloadsLoading(false);
      return;
    }
    if (contextTab === "chats" || contextTab === "skills") {
      setContextDownloadsLoading(false);
      return;
    }
    if (!enabled) {
      setContextDownloads([]);
      setContextDownloadsLoading(false);
      setContextDownloadsLoaded(false);
      return;
    }
    if (contextDownloadsLoaded) {
      setContextDownloadsLoading(false);
      return;
    }
    const seq = ++contextDownloadSeq.current;
    setContextDownloadsLoading(true);
    void api()
      .invoke("downloads:list", {})
      .then((items) => {
        if (seq !== contextDownloadSeq.current) return;
        setContextDownloads(items as DownloadItem[]);
        setContextDownloadsLoading(false);
        setContextDownloadsLoaded(true);
      })
      .catch(() => {
        if (seq !== contextDownloadSeq.current) return;
        setContextDownloads([]);
        setContextDownloadsLoading(false);
        setContextDownloadsLoaded(true);
      });
  }, [contextOpen, contextTab, contextDownloadsLoaded, snapshot?.settings.recentDownloadsPicker]);

  const contextScopes = useMemo(() => {
    const scopes: { id: ContextScope; title: string }[] = [
      { id: "all", title: t("All chats") },
    ];
    if (previewProjectId) scopes.push({ id: "currentProject", title: t("Current project") });
    if (!snapshot) return scopes;
    const referenceable = snapshot.threads.filter((th) => isReferenceableQuickChatThread(th, null));
    if (referenceable.some((th) => !th.projectId)) {
      scopes.push({ id: "standalone", title: t("Standalone") });
    }
    const latest = new Map<string, number>();
    for (const th of referenceable) {
      if (!th.projectId || th.projectId === previewProjectId) continue;
      latest.set(th.projectId, Math.max(latest.get(th.projectId) ?? 0, th.updatedAt));
    }
    for (const [projectId] of [...latest.entries()].sort((a, b) => {
      if (a[1] !== b[1]) return b[1] - a[1];
      const an = snapshot.projects.find((project) => project.id === a[0])?.name ?? "";
      const bn = snapshot.projects.find((project) => project.id === b[0])?.name ?? "";
      return an.localeCompare(bn, undefined, { sensitivity: "base" });
    })) {
      const name = snapshot.projects.find((project) => project.id === projectId)?.name;
      if (name) scopes.push({ id: `project:${projectId}`, title: name });
    }
    return scopes;
  }, [snapshot, previewProjectId, t]);

  const activeContextScope: ContextScope = contextScopes.some((scope) => scope.id === contextScope)
    ? contextScope
    : "all";

  const contextThreadMatches = useMemo(() => {
    if (!snapshot || !contextOpen || contextTab === "files" || contextTab === "skills") return [];
    let threads = snapshot.threads;
    if (contextTab === "chats") {
      if (activeContextScope === "currentProject") {
        threads = threads.filter((th) => isPreferredProjectQuickChatThread(th, previewProjectId));
      } else if (activeContextScope === "standalone") {
        threads = threads.filter((th) => !th.projectId);
      } else if (activeContextScope.startsWith("project:")) {
        const projectId = activeContextScope.slice("project:".length);
        threads = threads.filter((th) => th.projectId === projectId);
      }
    }
    const unfiltered = contextNeedle.length === 0 && (contextTab === "all" || activeContextScope === "all");
    const labels = {
      standalone: t("Standalone"),
      running: t("Running"),
      oneTurn: t("1 turn"),
      manyTurns: (count: number) => t("%d turns", String(count)),
      newThread: t("New thread"),
    };
    if (unfiltered) {
      return topUpQuickChatOverviewThreads({
        threads,
        projects: snapshot.projects,
        preferredProjectId: previewProjectId,
        limit: 40,
        topUpLimit: contextTab === "chats" ? 6 : 1,
        labels,
        otherProjectIds: contextScopes.flatMap((scope) =>
          scope.id.startsWith("project:") ? [scope.id.slice("project:".length)] : [],
        ),
      });
    }
    return matchingQuickChatThreads({
      query: contextNeedle,
      threads,
      projects: snapshot.projects,
      preferredProjectId: previewProjectId,
      limit: contextTab === "chats" ? 24 : 12,
      labels,
    });
  }, [snapshot, contextOpen, contextTab, activeContextScope, contextNeedle, previewProjectId, contextScopes, t]);

  const contextOverview = contextTab === "all" && contextNeedle.length === 0;
  const contextShownThreads = useMemo(() => {
    if (!contextOverview) return contextThreadMatches;
    return balanceQuickChatOverviewThreads(contextThreadMatches, previewProjectId);
  }, [contextOverview, contextThreadMatches, previewProjectId]);

  const contextShownFiles = useMemo(() => {
    if (!contextOpen || contextTab === "chats" || contextTab === "skills") return [];
    return contextOverview ? contextFiles.slice(0, 2) : contextFiles;
  }, [contextOpen, contextTab, contextOverview, contextFiles]);

  const contextShownDownloads = useMemo(() => {
    if (!contextOpen || contextTab === "chats" || contextTab === "skills") return [];
    if (snapshot?.settings.recentDownloadsPicker === false) return [];
    return matchingQuickChatDownloads(contextDownloads, contextNeedle, contextOverview);
  }, [contextOpen, contextTab, contextDownloads, contextNeedle, contextOverview, snapshot?.settings.recentDownloadsPicker]);

  const contextSkills = useMemo(() => {
    if (!contextOpen || contextTab === "files" || contextTab === "chats") return [] as SlashCommand[];
    const needle = contextNeedle.toLowerCase();
    const rows: SlashCommand[] = [];
    const planCommand = builtinSlashCommands(false).find((row) => row.name === "plan");
    if (
      planCommand &&
      (!needle || "plan".includes(needle) || t(planCommand.detail).toLowerCase().includes(needle))
    )
      rows.push(planCommand);
    const mode = snapshot?.info.mode ?? "mock";
    // ComposerContextPopover.resolvedSkills: the chest owns the single
    // built-in plan row, compact is not a chest row at all, and provider
    // detail text is searchable in addition to the frozen name ordering.
    const chestProviderCommands = providerCommands.filter((row) => row.name !== "compact" && row.name !== "plan");
    const matched = slashSuggestions(chestProviderCommands, contextNeedle, snapshot?.recentCommands?.[mode] ?? []);
    if (needle) {
      const already = new Set(matched.map((row) => row.name));
      matched.push(...chestProviderCommands.filter((row) =>
        !already.has(row.name) && row.detail.toLowerCase().includes(needle),
      ));
    }
    rows.push(...matched);
    return contextOverview ? rows.slice(0, 2) : rows;
  }, [contextOpen, contextTab, contextNeedle, contextOverview, snapshot, providerCommands, t]);

  const mentionedThreadIds = useMemo(
    () => new Set(threadMentionTokens(text).map((token) => token.threadId)),
    [text],
  );

  // Frozen keepsOpenWhenEmpty: the All tab disappears when it has no
  // rows, while the explicit Files/Chats filters stay open and honest.
  const mentionUiOpen = mentionActive && (mentionRows.length > 0 || mentionFilter !== "all");
  const slashUiOpen = slashActive && slashRows.length > 0;
  const suggestionsOpen = mentionUiOpen || slashUiOpen;

  // Frozen QuickChatView.onChange(suggestions.isVisible): opening the
  // command menu is itself a refresh opportunity, so a stale catalog is
  // reloaded instead of waiting for the next panel/project change.
  useEffect(() => {
    if (slashUiOpen) void loadProviderCommands(false);
  }, [slashUiOpen, loadProviderCommands]);
  const suggestionRowCount = mentionUiOpen ? mentionRows.length : slashRows.length;
  const sel = Math.min(selIdx, Math.max(0, suggestionRowCount - 1));

  // Frozen ComposerTextView.showSuggestions: the menu anchors to the start
  // of the active token (not the whole composer), keeps its first vertical
  // side while the token remains open, and follows soft-wrapped text.
  const suggestionTokenStart = mentionUiOpen ? mention?.start : slash?.start;
  const suggestionWidth = Math.min(
    450,
    Math.max(300, Math.floor(
      typeof areaRef.current?.getBoundingClientRect === "function"
        ? areaRef.current.getBoundingClientRect().width
        : 450,
    )),
  );
  const uiOffset = fontSizeOffsets(snapshot?.settings.fontSizes).ui;
  const frozenRowCount = mentionUiOpen ? Math.max(suggestionRowCount, 1) + 1 : suggestionRowCount;
  const suggestionHeight = Math.min(440, 44 + Math.max(frozenRowCount, 1) * (26 + uiOffset));
  const { popRef: suggestRef, position: suggestPos } = useAnchoredPopover<HTMLDivElement>({
    open: suggestionsOpen,
    targetKey: suggestionsOpen ? `quick:${suggestionTokenStart ?? 0}` : null,
    getAnchorRect: () => areaRef.current
      ? textareaCaretAnchor(areaRef.current, suggestionTokenStart ?? caret)
      : null,
    estimatedSize: { width: suggestionWidth, height: suggestionHeight },
    preferredSide: "top",
    align: "start",
    constrainSideHeight: true,
    gap: 6,
    maxWidth: suggestionWidth,
    maxHeight: 440,
    layoutKey: `${suggestionRowCount}:${mentionFilter}:${suggestionWidth}`,
  });

  useEffect(() => {
    if (!suggestionsOpen) return;
    const row = suggestRef.current?.querySelector?.('[aria-selected="true"]');
    row?.scrollIntoView?.({ block: "nearest" });
  }, [sel, suggestionsOpen, suggestionRowCount]);

  // Frozen onGeometryChange: the window tracks the card's fitted height
  // while the width remains fixed at the 688px panel size (640 + 2×24).
  useEffect(() => {
    const seq = ++resizeSeq.current;
    nextFrame(() => {
      if (seq !== resizeSeq.current) return;
      const card = cardRef.current;
      if (!card) return;
      const rect = typeof card.getBoundingClientRect === "function"
        ? card.getBoundingClientRect()
        : { height: 160 };
      const previewRect = card.querySelector?.(".quick-image-preview")?.getBoundingClientRect?.();
      const contextRect = contextOpen
        ? card.querySelector?.(".quick-context-menu")?.getBoundingClientRect?.()
        : null;
      const modelRect = modelOpen
        ? card.querySelector?.(".quick-model-menu")?.getBoundingClientRect?.()
        : null;
      const baseHeight = Math.max(
        Math.ceil(rect.height + 48),
        previewRect ? Math.ceil(previewRect.bottom + 24) : 0,
        contextRect ? Math.ceil(contextRect.bottom + 24) : 0,
        modelRect ? Math.ceil(modelRect.bottom + 24) : 0,
      );
      const suggestEl = suggestRef.current;
      let suggestRect = typeof suggestEl?.getBoundingClientRect === "function"
        ? suggestEl.getBoundingClientRect()
        : null;
      if (suggestEl && suggestRect) {
        const fitting = Math.min(
          440,
          Math.max(70, Math.floor(760 - suggestRect.top - 24)),
        );
        if (suggestEl.style) suggestEl.style.maxHeight = `${fitting}px`;
        suggestRect = suggestEl.getBoundingClientRect();
      }
      const height = Math.min(
        760,
        Math.max(
          baseHeight,
          suggestRect ? Math.ceil(suggestRect.bottom + 24) : 0,
        ),
      );
      void api().invoke("quick:resize", { height }).catch(() => undefined);
    });
  }, [text, plan, command, attachments.length, downloadAttachments.length, previewAttachmentId, contextOpen, modelOpen, mentionFiles.length, mentionFilter, attachmentNotice, contextFiles.length, contextDownloads.length, contextTab, contextNeedle, contextScope, providerCommands, providerCommandError, slashRows, mentionRows, suggestionsOpen]);

  const replaceMention = (value: string) => {
    if (!mention) return;
    const next = `${text.slice(0, mention.start)}${value} ${text.slice(caret)}`;
    const pos = mention.start + value.length + 1;
    setText(next);
    setCaret(pos);
    setSelIdx(0);
    setDismissedMentionText(null);
    nextFrame(() => {
      const el = areaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(pos, pos);
      }
    });
  };

  const pickMention = (row: MentionRow) => {
    if (row.kind === "file") replaceMention(`@${row.path.replace(/\/$/, "")}`);
    else replaceMention(encodeThreadMentionToken(row.thread.id, threadDisplayTitle(row.thread.title, t) || t("Untitled")));
    setMentionFilter("all");
  };

  const pickCommand = (row: SlashCommand) => {
    if (!slash) return;
    // Frozen pick(): the slash word disappears into the chip. When it is
    // a space-bounded inline word, its leading separator goes with it so
    // "hello /compact world" collapses to "hello world".
    let removeStart = slash.start;
    if (
      slash.start > 0 &&
      text.charAt(slash.start - 1) === " " &&
      (slash.end >= text.length || text.charAt(slash.end) === " ")
    )
      removeStart = slash.start - 1;
    const next = text.slice(0, removeStart) + text.slice(slash.end);
    setText(next);
    setCaret(removeStart);
    setSelIdx(0);
    setDismissedMentionText(null);
    setMentionFilter("all");
    if (row.isBuiltIn && row.name === "plan") setPlan((v) => !v);
    else setCommand({ name: row.name, detail: row.detail, isBuiltIn: row.isBuiltIn });
    nextFrame(() => {
      const el = areaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(removeStart, removeStart);
      }
    });
  };

  const insertContextToken = (token: string) => {
    const at = Math.max(0, Math.min(caret, text.length));
    const selectionEndRaw = areaRef.current?.selectionEnd;
    const end = Math.max(at, Math.min(typeof selectionEndRaw === "number" ? selectionEndRaw : at, text.length));
    const before = text.slice(0, at);
    const after = text.slice(end);
    const leading = before.length > 0 && !/\s$/.test(before) && !/^\s/.test(token) ? " " : "";
    // Frozen ComposerTextView.insertAtSelection unconditionally adds the
    // trailing separator unless the token already ends in whitespace.
    const trailing = /\s$/.test(token) ? "" : " ";
    const insertion = `${leading}${token}${trailing}`;
    const next = before + insertion + after;
    const pos = at + insertion.length;
    setText(next);
    setCaret(pos);
    nextFrame(() => {
      const el = areaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(pos, pos);
      }
    });
  };

  const removeRangeCollapsingSpace = (start: number, end: number) => {
    let from = start;
    let to = end;
    if (text.charAt(to) === " ") to += 1;
    else if (text.charAt(from - 1) === " ") from -= 1;
    const next = text.slice(0, from) + text.slice(to);
    const pos = Math.max(0, from);
    setText(next);
    setCaret(pos);
    nextFrame(() => {
      const el = areaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(pos, pos);
      }
    });
  };

  const removeRangesCollapsingSpaces = (ranges: { start: number; end: number }[]) => {
    // Frozen removeModelRanges: every occurrence goes, walking backwards so
    // earlier ranges stay valid, and one adjacent separator goes with each.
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
    setText(next);
    setCaret(pos);
    nextFrame(() => {
      const el = areaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(pos, pos);
      }
    });
  };

  const toggleContextFile = (rawPath: string) => {
    const path = rawPath.replace(/\/$/, "");
    const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(^|\\s)@${escaped}(?=\\s|$)`, "g");
    const ranges: { start: number; end: number }[] = [];
    for (;;) {
      const found = re.exec(text);
      if (!found) break;
      const leadingWhitespace = found[1] ?? "";
      const wholeMatch = found[0] ?? "";
      ranges.push({
        start: found.index + leadingWhitespace.length,
        end: found.index + wholeMatch.length,
      });
      if (wholeMatch.length === 0) re.lastIndex += 1;
    }
    if (ranges.length > 0) removeRangesCollapsingSpaces(ranges);
    else insertContextToken(`@${path}`);
  };

  const toggleContextThread = (thread: ChatThread) => {
    const tokens = threadMentionTokens(text).filter((entry) => entry.threadId === thread.id.toLowerCase());
    if (tokens.length > 0) removeRangesCollapsingSpaces(tokens);
    else insertContextToken(encodeThreadMentionToken(thread.id, threadDisplayTitle(thread.title, t) || t("Untitled")));
  };

  const pickContextDownload = (item: DownloadItem) => {
    setDownloadAttachments((prev) => {
      if (prev.some((row) => row.downloadId === item.id)) return prev;
      const room = Math.max(0, ATTACHMENT_LIMIT - attachments.length - prev.length);
      if (room === 0) {
        noteAttachments(1);
        return prev;
      }
      return [
        ...prev,
        {
          id: `download:${item.id}`,
          downloadId: item.id,
          name: item.name,
          size: item.size,
          image: item.isImage,
        },
      ];
    });
    setContextOpen(false);
    areaRef.current?.focus?.();
  };

  const removeDownloadAttachment = (id: string) => {
    setDownloadAttachments((prev) => prev.filter((row) => row.id !== id));
    areaRef.current?.focus?.();
  };

  const chooseContextSkill = (row: SlashCommand) => {
    if (row.name === "plan") {
      setPlan((v) => !v);
      setContextOpen(false);
    } else if (command?.name === row.name) {
      setCommand(null);
    } else {
      setCommand({ name: row.name, detail: row.detail, isBuiltIn: row.isBuiltIn });
      setContextOpen(false);
    }
    areaRef.current?.focus?.();
  };

  const choicePayload = () =>
    choice.kind === "model"
      ? { model: choice.id, pairId: null }
      : choice.kind === "pair"
        ? { model: null, pairId: choice.pair.id }
        : choice.kind === "none"
          ? { model: null, pairId: null }
          : {};

  const clearAfterQuickHandoff = (failedIds: Set<string>, closeContext: boolean) => {
    setText("");
    setCaret(0);
    setPlan(false);
    setCommand(null);
    setAttachments([]);
    setDownloadAttachments((prev) =>
      failedIds.size === 0
        ? []
        : prev
            .filter((row) => failedIds.has(row.downloadId))
            .map((row) => ({ ...row, failed: true })),
    );
    setPreviewAttachmentId(null);
    if (closeContext) setContextOpen(false);
    setChoice(AUTO_CHOICE);
  };

  const send = (openApp: boolean) => {
    const trimmed = text.trim();
    if ((!trimmed && attachments.length === 0 && downloadAttachments.length === 0 && !command) || busy) return;
    if (trimmed.length > TURN_TEXT_LIMIT) {
      setAttachmentNotice(
        t(
          "Messages are limited to %d characters. Shorten the draft and try again.",
          String(TURN_TEXT_LIMIT),
        ),
      );
      areaRef.current?.focus?.();
      return;
    }
    setBusy(true);
    void (async () => {
      const files = [] as { name: string; data: Uint8Array }[];
      for (const a of attachments) {
        files.push({ name: a.name, data: new Uint8Array(await a.file.arrayBuffer()) });
      }
      return api().invoke("quick:send", {
        text: trimmed,
        openApp,
        plan,
        ...(command ? { command } : {}),
        ...(files.length ? { attachments: files } : {}),
        ...(downloadAttachments.length ? { downloadIds: downloadAttachments.map((row) => row.downloadId) } : {}),
        ...choicePayload(),
      });
    })()
      .then((raw) => {
        const failedIds = quickFailedDownloadIds(raw);
        if (failedIds.size > 0) noteDownloadFailures(failedIds.size);
        if ((raw as QuickDownloadOutcome | undefined)?.sent === false) {
          if (failedIds.size > 0) {
            setDownloadAttachments((prev) =>
              prev.map((row) => (failedIds.has(row.downloadId) ? { ...row, failed: true } : row)),
            );
          }
          areaRef.current?.focus?.();
          return;
        }
        clearAfterQuickHandoff(failedIds, true);
        if (failedIds.size > 0) areaRef.current?.focus?.();
      })
      .catch(() => {
        /* keep the draft and chips on failure */
        setAttachmentNotice(t("Quick chat could not send. Your draft is still here."));
        areaRef.current?.focus?.();
      })
      .finally(() => setBusy(false));
  };

  const expand = () => {
    void (async () => {
      const files = [] as { name: string; data: Uint8Array }[];
      for (const a of attachments) {
        files.push({ name: a.name, data: new Uint8Array(await a.file.arrayBuffer()) });
      }
      return api().invoke("quick:expand", {
        text,
        plan,
        ...(command ? { command } : {}),
        ...(files.length ? { attachments: files } : {}),
        ...(downloadAttachments.length ? { downloadIds: downloadAttachments.map((row) => row.downloadId) } : {}),
        ...choicePayload(),
      });
    })()
      .then((raw) => {
        const failedIds = quickFailedDownloadIds(raw);
        if (failedIds.size > 0) noteDownloadFailures(failedIds.size);
        if ((raw as QuickDownloadOutcome | undefined)?.sent === false) {
          if (failedIds.size > 0) {
            setDownloadAttachments((prev) =>
              prev.map((row) => (failedIds.has(row.downloadId) ? { ...row, failed: true } : row)),
            );
          }
          areaRef.current?.focus?.();
          return;
        }
        clearAfterQuickHandoff(failedIds, false);
        if (failedIds.size > 0) areaRef.current?.focus?.();
      })
      .catch(() => {
        setAttachmentNotice(t("Quick chat could not open in Tivano. Your draft is still here."));
        areaRef.current?.focus?.();
      });
  };

  const onKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (suggestionsOpen) {
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelIdx((i) => Math.max(0, i - 1));
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelIdx((i) => Math.min(suggestionRowCount - 1, i + 1));
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        if (mentionUiOpen) {
          setMentionFilter((f) => (f === "all" ? "files" : f === "files" ? "chats" : "all"));
        } else {
          const row = slashRows[sel];
          if (row) pickCommand(row);
        }
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        if (mentionUiOpen) {
          const row = mentionRows[sel];
          if (row) pickMention(row);
        } else {
          const row = slashRows[sel];
          if (row) pickCommand(row);
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setDismissedMentionText(text);
        setMentionFilter("all");
        return;
      }
    }
    if (e.key === "Escape") {
      e.preventDefault();
      if (contextOpen || modelOpen) {
        setContextOpen(false);
        setModelOpen(false);
        areaRef.current?.focus?.();
        return;
      }
      void api().invoke("quick:hide", {});
    } else if (e.key === "Backspace") {
      const atStart =
        (e.currentTarget.selectionStart ?? 0) === 0 &&
        (e.currentTarget.selectionEnd ?? 0) === 0;
      if (atStart && command) {
        e.preventDefault();
        setCommand(null);
      } else if (atStart && plan) {
        e.preventDefault();
        setPlan(false);
      }
    } else if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send(e.metaKey || e.ctrlKey);
    }
  };

  const contextFileMentioned = (path: string): boolean => {
    const clean = path.replace(/\/$/, "");
    const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|\\s)@${escaped}(?=\\s|$)`).test(text);
  };

  const renderContextThread = (hit: (typeof contextThreadMatches)[number]) => {
    const projectName = hit.thread.projectId
      ? snapshot?.projects.find((project) => project.id === hit.thread.projectId)?.name
      : t("Standalone");
    let detail = hit.detail;
    if (projectName) {
      if (detail === projectName) detail = "";
      else if (detail.startsWith(`${projectName} · `)) detail = detail.slice(projectName.length + 3);
    }
    const selected = mentionedThreadIds.has(hit.thread.id.toLowerCase());
    const isRunning = hit.thread.turn?.status === "running" || hit.thread.turn?.status === "waiting-approval";
    return (
      <button
        key={`chat:${hit.thread.id}`}
        type="button"
        className={`quick-context-row${selected ? " selected" : ""}`}
        onMouseDown={(e) => {
          e.preventDefault();
          toggleContextThread(hit.thread);
        }}
      >
        <span className="quick-context-thread-icon" aria-hidden="true">
          <span className="quick-context-row-icon">💬</span>
          {isRunning && <span className="quick-context-running-dot" />}
        </span>
        <span className="quick-context-row-main">
          <span className="quick-context-row-title">
            {threadDisplayTitle(hit.thread.title, t) || t("Untitled")}
          </span>
          {detail && <span className="quick-context-row-detail">{detail}</span>}
        </span>
        {projectName && (
          <span className="quick-context-badge">
            <span className="quick-context-badge-icon" aria-hidden="true">{hit.thread.projectId ? "📁" : "✦"}</span>
            {projectName}
          </span>
        )}
        {selected && <span className="quick-check">✓</span>}
      </button>
    );
  };

  const renderContextFile = (path: string) => {
    const selected = contextFileMentioned(path);
    return (
      <button
        key={`file:${path}`}
        type="button"
        className={`quick-context-row${selected ? " selected" : ""}`}
        title={path}
        onMouseDown={(e) => {
          e.preventDefault();
          toggleContextFile(path);
        }}
      >
        <span className="quick-context-row-icon" aria-hidden="true">{path.endsWith("/") ? "📁" : "📄"}</span>
        <span className="quick-context-row-main">
          <TruncatedText className="quick-context-row-title quick-context-row-file-text" text={baseName(path)} mode="middle" />
          {parentName(path) && <TruncatedText className="quick-context-row-detail quick-context-row-file-text" text={parentName(path)} mode="middle" />}
        </span>
        {!selected && <span className="quick-context-file-hint" aria-hidden="true">@</span>}
        {selected && <span className="quick-check">✓</span>}
      </button>
    );
  };

  const renderContextDownload = (item: DownloadItem) => {
    const selected = downloadAttachments.some((row) => row.name === item.name);
    const label = t("Recent download");
    return (
      <button
        key={`download:${item.id}`}
        type="button"
        className={`quick-context-row${selected ? " selected" : ""}`}
        title={item.name}
        onMouseDown={(e) => {
          e.preventDefault();
          pickContextDownload(item);
        }}
      >
        <span className="quick-context-row-icon" aria-hidden="true">{item.isImage ? "🖼" : "📄"}</span>
        <span className="quick-context-row-main">
          <TruncatedText className="quick-context-row-title quick-context-row-file-text" text={item.name} mode="middle" />
          <span className="quick-context-row-detail">{item.size > 0 ? `${label} · ${fmtSize(item.size)}` : label}</span>
        </span>
        {selected && <span className="quick-check">✓</span>}
      </button>
    );
  };

  const renderContextSkill = (row: SlashCommand) => {
    const selected = row.name === "plan" ? plan : command?.name === row.name;
    return (
      <button
        key={`skill:${row.name}`}
        type="button"
        className={`quick-context-row skill${selected ? " selected" : ""}`}
        onMouseDown={(e) => {
          e.preventDefault();
          chooseContextSkill(row);
        }}
      >
        <span className="quick-context-row-icon" aria-hidden="true">{row.isBuiltIn ? "⌘" : "✦"}</span>
        <span className="quick-context-row-main">
          <span className="quick-context-row-title">/{row.name}</span>
          <span className="quick-context-row-detail">{slashDetailText(row, t)}</span>
        </span>
        {selected && <span className="quick-check">✓</span>}
      </button>
    );
  };

  const renderContextThreadSection = (title: string, entries: typeof contextThreadMatches) => {
    if (entries.length === 0) return null;
    return (
      <div className="quick-context-section" key={`section:${title}`}>
        <div className="quick-context-section-label">{title}</div>
        {entries.map(renderContextThread)}
      </div>
    );
  };

  const contextGroupedChats = contextTab === "chats" && activeContextScope === "all" && contextNeedle.length === 0;
  const contextHasAny = contextShownThreads.length > 0 || contextShownFiles.length > 0 || contextShownDownloads.length > 0 || contextSkills.length > 0;
  const contextLoading = contextOpen && contextTab === "files" && !contextHasAny &&
    (contextFilesLoading || contextDownloadsLoading);

  const activeCount = attachments.length + downloadAttachments.length + (plan ? 1 : 0) + (command ? 1 : 0);
  const previewAttachment = attachments.find(
    (a): a is QuickAttachment & { previewUrl: string } => a.id === previewAttachmentId && !!a.previewUrl,
  );

  return (
    <div className="quick-stage">
      <div ref={cardRef} className="quick-root">
        {(plan || command) && (
          <div className="quick-chips">
            {plan && (
              <button
                type="button"
                className="quick-chip"
                onClick={() => {
                  setPlan(false);
                  areaRef.current?.focus?.();
                }}
              >
                <span aria-hidden="true">☰</span> {t("Plan")}
                <span className="quick-chip-x" aria-hidden="true">×</span>
              </button>
            )}
            {command && (
              <button
                type="button"
                className="quick-chip"
                title={slashDetailText(command, t)}
                aria-label={t("Remove command")}
                onClick={() => {
                  setCommand(null);
                  areaRef.current?.focus?.();
                }}
              >
                <span aria-hidden="true">{command.isBuiltIn ? "⌘" : "✦"}</span> /{command.name}
                <span className="quick-chip-x" aria-hidden="true">×</span>
              </button>
            )}
          </div>
        )}
        {(attachments.length > 0 || downloadAttachments.length > 0) && (
          <div className="quick-attachments">
            {downloadAttachments.map((a) => (
              <span key={a.id} className={`quick-attachment-cell${a.failed ? " failed" : ""}`} title={a.name}>
                <span className={`quick-attachment-thumb${a.image ? " image" : ""}`} aria-label={a.name}>
                  <span className="quick-file-icon" aria-hidden="true">{a.image ? "🖼" : "📄"}</span>
                </span>
                <button
                  type="button"
                  className="quick-attachment-remove"
                  aria-label={t("Remove attachment")}
                  onClick={() => removeDownloadAttachment(a.id)}
                >
                  ×
                </button>
              </span>
            ))}
            {attachments.map((a) => (
              <span key={a.id} className="quick-attachment-cell" title={a.name}>
                <button
                  type="button"
                  className={`quick-attachment-thumb${a.image ? " image" : ""}`}
                  aria-label={a.name}
                  onClick={() => {
                    if (a.image && a.previewUrl) {
                      setPreviewAttachmentId((cur) => (cur === a.id ? null : a.id));
                    }
                    areaRef.current?.focus?.();
                  }}
                >
                  {a.previewUrl ? (
                    <img src={a.previewUrl} alt="" />
                  ) : (
                    <span className="quick-file-icon" aria-hidden="true">{a.image ? "🖼" : "📄"}</span>
                  )}
                </button>
                <button
                  type="button"
                  className="quick-attachment-remove"
                  aria-label={t("Remove attachment")}
                  onClick={() => removeAttachment(a.id)}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}
        {previewAttachment && (
          <div className="quick-image-preview" role="dialog" aria-label={previewAttachment.name}>
            <img src={previewAttachment.previewUrl} alt="" />
            <button
              type="button"
              className="quick-preview-close"
              aria-label={t("Close")}
              onClick={() => {
                setPreviewAttachmentId(null);
                areaRef.current?.focus?.();
              }}
            >
              ×
            </button>
          </div>
        )}
        {attachmentNotice && <div className="quick-attachment-notice">{attachmentNotice}</div>}
        <div className="quick-editor-wrap">
          <textarea
            ref={areaRef}
            className="quick-input"
            placeholder={plan ? t("Describe what you want to plan") : t("Ask anything, or hand the agent a task…")}
            value={text}
            rows={1}
            onChange={(e) => {
              setText(e.target.value);
              setCaret(e.target.selectionStart ?? e.target.value.length);
              setDismissedMentionText(null);
            }}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
            onKeyDown={onKey}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData?.files ?? []);
              if (files.length) {
                e.preventDefault();
                addFiles(files);
              }
            }}
            onDrop={(e) => {
              const files = Array.from(e.dataTransfer?.files ?? []);
              if (files.length) {
                e.preventDefault();
                addFiles(files);
              }
            }}
            onDragOver={(e) => e.preventDefault()}
          />
          {suggestionsOpen && (
            <div
              ref={suggestRef}
              className="quick-suggest"
              role="listbox"
              aria-label={mentionUiOpen ? t("Mention") : t("Commands · Recently used first")}
              style={suggestPos ? {
                ...anchoredPopoverStyle(suggestPos),
                width: suggestionWidth,
                height: suggestionHeight,
              } : undefined}
            >
              {mentionUiOpen ? (
                <>
                  <div className="quick-suggest-tabs" role="tablist">
                    {(["all", "files", "chats"] as MentionFilter[]).map((f) => (
                      <button
                        key={f}
                        type="button"
                        role="tab"
                        aria-selected={mentionFilter === f}
                        className={mentionFilter === f ? "on" : ""}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          setMentionFilter(f);
                        }}
                      >
                        {f === "all" ? t("All") : f === "files" ? t("Files") : t("Chats")}
                      </button>
                    ))}
                    <span className="quick-suggest-tabhint" aria-hidden="true">Tab</span>
                  </div>
                  {mentionRows.length === 0 ? (
                    <div className="quick-suggest-empty">
                      {mentionFilter === "files" ? t("No matching files") : mentionFilter === "chats" ? t("No matching chats") : t("No matching items")}
                    </div>
                  ) : (
                    mentionRows.map((row, i) => (
                      <button
                        key={row.kind === "file" ? `f:${row.path}` : `c:${row.thread.id}`}
                        type="button"
                        role="option"
                        aria-selected={i === sel}
                        className={i === sel ? "on" : ""}
                        onMouseEnter={() => setSelIdx(i)}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          pickMention(row);
                        }}
                      >
                        <span className="quick-suggest-icon" aria-hidden="true">{row.kind === "file" ? "📄" : "💬"}</span>
                        <QuickSuggestionRowText
                          title={row.title}
                          detail={row.detail}
                          detailMode={row.kind === "file" ? "middle" : "tail"}
                        />
                      </button>
                    ))
                  )}
                </>
              ) : (
                <>
                  <div className="quick-suggest-head">{t("Commands · Recently used first")}</div>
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
                        <QuickSuggestionRowText title={t("Retry loading commands")} detail="" detailMode="tail" />
                      </button>
                    </>
                  )}
                  {slashRows.map((row, i) => (
                    <button
                      key={row.name}
                      type="button"
                      role="option"
                      aria-selected={i === sel}
                      className={i === sel ? "on" : ""}
                      onMouseEnter={() => setSelIdx(i)}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        pickCommand(row);
                      }}
                    >
                      <span className="quick-suggest-icon" aria-hidden="true">{row.isBuiltIn ? "⌘" : "✦"}</span>
                      <QuickSuggestionRowText title={`/${row.name}`} detail={row.detail} detailMode="tail" />
                    </button>
                  ))}
                </>
              )}
            </div>
          )}
        </div>
        <div className="quick-actions">
          {choices.length > 0 && (
            <button
              type="button"
              className="quick-model"
              title={t("Model for this message")}
              data-quick-choice-count={choices.length}
              data-quick-preset-count={choices.filter((c) => c.kind === "pair").length}
              aria-expanded={modelOpen}
              onClick={() => {
                setModelOpen((v) => !v);
                areaRef.current?.focus?.();
              }}
            >
              <span className="quick-provider-dot" aria-hidden="true" />
              <span className="quick-model-label">{chipLabel}</span>
              <span className="quick-model-chevron" aria-hidden="true">⌄</span>
            </button>
          )}
          {modelOpen && (
            <div className="quick-model-menu" role="listbox" aria-label={t("Model for this message")}>
              {choices.map((c) => (
                <button
                  key={choiceKey(c)}
                  type="button"
                  role="option"
                  aria-selected={choiceKey(c) === choiceKey(choice)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    chooseModel(c);
                  }}
                >
                  <span>{choiceRowLabel(c)}</span>
                  {choiceKey(c) === choiceKey(choice) && <span className="quick-check">✓</span>}
                </button>
              ))}
            </div>
          )}
          <span className="quick-spacer" />
          <span className="quick-context-anchor">
            <button
              type="button"
              className={`quick-context-button${contextOpen ? " on" : ""}${activeCount > 0 ? " active" : ""}`}
              title={t("Add files, chats, or skills")}
              aria-label={t("Add files, chats, or skills")}
              aria-expanded={contextOpen}
              onClick={() => {
                const opening = !contextOpen;
                setContextOpen(opening);
                if (opening) {
                  setContextTab("all");
                  setContextScope("all");
                  setContextQuery("");
                  setContextFiles([]);
                  setContextFilesLoaded(false);
                  const preserveDownloadRows = downloadAttachments.length > 0;
                  if (!preserveDownloadRows) {
                    setContextDownloads([]);
                    setContextDownloadsLoaded(false);
                    if (snapshot?.settings.recentDownloadsPicker !== false) setContextDownloadsLoading(true);
                  }
                  if (previewProjectId) setContextFilesLoading(true);
                }
                areaRef.current?.focus?.();
              }}
            >
              <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
                <circle cx="7.9" cy="8" r="2.35" />
                <path d="M10.25 5.65V8.8A1.75 1.75 0 0 0 13.75 8.8V8A5.75 5.75 0 1 0 11.38 12.65" />
              </svg>
              {activeCount > 0 && !contextOpen && <span className="quick-active-dot" aria-hidden="true" />}
            </button>
            {contextOpen && (
              <div className="quick-context-menu" role="dialog" aria-label={t("Add files, chats, or skills")}>
                <div className="quick-context-top">
                  <div className="quick-context-tabs" role="tablist">
                    {(["all", "files", "chats", "skills"] as ContextTab[]).map((tab) => (
                      <button
                        key={tab}
                        type="button"
                        role="tab"
                        aria-selected={contextTab === tab}
                        className={contextTab === tab ? "on" : ""}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          setContextTab(tab);
                          if (!contextFilesLoaded && tab !== "chats" && tab !== "skills" && previewProjectId) setContextFilesLoading(true);
                        }}
                      >
                        {tab === "all" ? t("All") : tab === "files" ? t("Files") : tab === "chats" ? t("Chats") : t("Skills")}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    className="quick-context-choose"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      setContextOpen(false);
                      openFilePicker();
                    }}
                  >
                    <span aria-hidden="true">📁</span>
                    <span>{t("Choose files…")}</span>
                  </button>
                </div>
                <div className="quick-context-search">
                  <span aria-hidden="true">⌕</span>
                  <input
                    value={contextQuery}
                    placeholder={t("Search files, chats, or skills…")}
                    aria-label={t("Search files, chats, or skills…")}
                    onChange={(e) => setContextQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.preventDefault();
                        if (contextQuery) setContextQuery("");
                        else setContextOpen(false);
                        areaRef.current?.focus?.();
                      }
                    }}
                  />
                  {contextQuery && (
                    <button
                      type="button"
                      aria-label={t("Clear search")}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        setContextQuery("");
                      }}
                    >
                      ×
                    </button>
                  )}
                </div>
                {contextTab === "chats" && contextScopes.length > 1 && (
                  <div className="quick-context-scopes">
                    {contextScopes.map((scope) => (
                      <button
                        key={scope.id}
                        type="button"
                        className={activeContextScope === scope.id ? "on" : ""}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          setContextScope(scope.id);
                        }}
                      >
                        {scope.id === "standalone" && <span className="quick-context-scope-icon" aria-hidden="true">✦</span>}
                        {scope.id.startsWith("project:") && <span className="quick-context-scope-icon" aria-hidden="true">📁</span>}
                        {scope.title}
                      </button>
                    ))}
                  </div>
                )}
                <div className="quick-context-list">
                  {contextLoading && (
                    <div className="quick-context-loading dl-loading" aria-label={t("Loading")}>
                      <span className="quick-context-spinner" aria-hidden="true" />
                    </div>
                  )}
                  {!contextLoading && !contextHasAny && (
                    <div className="quick-context-empty">
                      {contextNeedle
                        ? t("No matching items")
                        : contextTab === "files"
                          ? t(quickChatFilesEmptyLabel())
                          : contextTab === "chats"
                            ? t("No other chats yet")
                            : contextTab === "skills"
                              ? t("No skills available")
                              : t("No files, chats, or skills available")}
                    </div>
                  )}
                  {contextShownThreads.length > 0 && contextGroupedChats ? (
                    <>
                      {renderContextThreadSection(
                        t("Current project"),
                        contextShownThreads.filter((hit) => isPreferredProjectQuickChatThread(hit.thread, previewProjectId)),
                      )}
                      {renderContextThreadSection(
                        t("Other projects"),
                        contextShownThreads.filter((hit) => !!hit.thread.projectId && hit.thread.projectId !== previewProjectId),
                      )}
                      {renderContextThreadSection(
                        t("Standalone chats"),
                        contextShownThreads.filter((hit) => !hit.thread.projectId),
                      )}
                    </>
                  ) : contextShownThreads.length > 0 ? (
                    renderContextThreadSection(
                      contextOverview
                        ? t("Recent chats")
                        : contextTab === "chats" && contextNeedle.length === 0 && activeContextScope !== "all"
                          ? contextScopes.find((scope) => scope.id === activeContextScope)?.title ?? t("Chats")
                          : t("Chats"),
                      contextShownThreads,
                    )
                  ) : null}
                  {(contextShownFiles.length > 0 || contextShownDownloads.length > 0) && (
                    <div className="quick-context-section">
                      <div className="quick-context-section-label">{t("Files & attachments")}</div>
                      {contextShownFiles.map(renderContextFile)}
                      {contextShownDownloads.map(renderContextDownload)}
                    </div>
                  )}
                  {contextSkills.length > 0 && (
                    <div className="quick-context-section">
                      <div className="quick-context-section-label">{t("Skills")}</div>
                      {contextSkills.map(renderContextSkill)}
                    </div>
                  )}
                </div>
                <span className="quick-context-arrow" aria-hidden="true" />
              </div>
            )}

          </span>
          <button
            type="button"
            className="quick-circle secondary"
            title={t("Open in Tivano")}
            aria-label={t("Open in Tivano")}
            onMouseDown={(e) => {
              if (e.button !== 0) return;
              e.preventDefault();
              expand();
            }}
            onClick={(e) => {
              if (e.detail === 0) expand();
            }}
          >
            ⤡
          </button>
          <button
            type="button"
            className="quick-send"
            title={t("Send")}
            aria-label={t("Send")}
            disabled={(!text.trim() && attachments.length === 0 && downloadAttachments.length === 0 && !command) || busy}
            onClick={() => send(false)}
          >
            ↑
          </button>
        </div>
      </div>
      <input
        ref={fileRef}
        type="file"
        multiple
        className="quick-file-input"
        onChange={(e) => {
          addFiles(Array.from(e.target.files ?? []));
          e.target.value = "";
          void api().invoke("quick:picker", { open: false }).catch(() => undefined);
        }}
      />
    </div>
  );
}

export function QuickChat() {
  const [lang, setLang] = useState<LanguageId>("en");
  useEffect(() => {
    let cancelled = false;
    const readLanguage = () => {
      void api()
        .invoke("state:get", {})
        .then((r) => {
          if (!cancelled) setLang(resolveAppLanguage((r as Snapshot).settings.language));
        })
        .catch(() => undefined);
    };
    readLanguage();
    const offEvent = api().onEvent((event) => {
      if (event.type === "settings-changed") readLanguage();
    });
    return () => {
      cancelled = true;
      offEvent();
    };
  }, []);
  return (
    <LanguageContext.Provider value={lang}>
      <QuickChatInner />
    </LanguageContext.Provider>
  );
}
