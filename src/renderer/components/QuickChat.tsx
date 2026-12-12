// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-12.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P0-21 quick chat, translated from Tivano macOS v3.2.2
// Tivano/App/QuickChat/QuickChatView.swift, QuickChatPanel.swift and
// GlobalHotKey.swift. The Swift composition is one 640-wide floating glass
// card (plus 24px of clear space around it): chips, attachment rows, a 16pt
// composer that grows from 26 to 170px, then a bottom row with the model
// picker, context + button, expand control and a 32px round send button.
// Honest Windows deltas: Electron has no nonactivating NSPanel, so the
// window takes real focus only while shown; model rows list only the
// provider-reported catalog rather than fabricating unavailable models.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../client";
import { LanguageContext, useT } from "../locale";
import type {
  AppInfo,
  ChatThread,
  CodexModelCatalog,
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
import { encodeThreadMentionToken, mentionQueryAt } from "../../shared/fileMention";
import { applyTheme } from "../theme";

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

type MentionFilter = "all" | "files" | "chats";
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

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function QuickChatInner() {
  const t = useT();
  const areaRef = useRef<HTMLTextAreaElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const suggestRef = useRef<HTMLDivElement>(null);
  const loadSeq = useRef(0);
  const mentionSeq = useRef(0);
  const resizeSeq = useRef(0);
  const [choices, setChoices] = useState<QuickChoice[]>([AUTO_CHOICE]);
  const [choice, setChoice] = useState<QuickChoice>(AUTO_CHOICE);
  const [defaultPair, setDefaultPair] = useState<HydraPair | undefined>();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [text, setText] = useState("");
  const [caret, setCaret] = useState(0);
  const [plan, setPlan] = useState(false);
  const [attachments, setAttachments] = useState<QuickAttachment[]>([]);
  const [attachmentNotice, setAttachmentNotice] = useState<string | null>(null);
  const [contextOpen, setContextOpen] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const [mentionFilter, setMentionFilter] = useState<MentionFilter>("all");
  const [mentionFiles, setMentionFiles] = useState<string[]>([]);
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
      );
    apply();
    mq?.addEventListener("change", apply);
    return () => mq?.removeEventListener("change", apply);
  }, [snapshot?.settings.theme, snapshot?.settings.appearanceMode, snapshot?.info?.systemAccentColor]);

  useEffect(() => {
    void load();
    areaRef.current?.focus?.();
    const onFocus = () => {
      void load();
      areaRef.current?.focus?.();
    };
    window.addEventListener("focus", onFocus);
    const offEvent = api().onEvent((event) => {
      if (event.type === "settings-changed" || event.type === "thread-added" || event.type === "thread-updated")
        void load();
    });
    return () => {
      window.removeEventListener("focus", onFocus);
      offEvent();
    };
  }, [load]);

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
      const menuHeight = contextOpen ? 116 : modelOpen ? 292 : 0;
      const height = Math.ceil(rect.height + 48 + menuHeight);
      void api().invoke("quick:resize", { height }).catch(() => undefined);
    });
  }, [text, plan, attachments.length, contextOpen, modelOpen, mentionFiles.length, attachmentNotice]);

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
    const selected = snapshot.threads.find((th) => th.id === snapshot.selectedThreadId);
    return selected?.projectId ?? null;
  }, [snapshot]);

  const noteAttachments = useCallback((dropped: number) => {
    if (dropped <= 0) return;
    setAttachmentNotice(
      dropped === 1
        ? t("One file was left out: a message holds %d attachments", String(ATTACHMENT_LIMIT))
        : t("%d files were left out: a message holds %d attachments", String(dropped), String(ATTACHMENT_LIMIT)),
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
      const room = Math.max(0, ATTACHMENT_LIMIT - prev.length);
      const kept = incoming.slice(0, room);
      noteAttachments(incoming.length - kept.length);
      const rows = kept.map((file) => {
        const image = /^image\/(png|jpe?g|gif|bmp|webp|avif)$/i.test(file.type);
        let previewUrl: string | undefined;
        if (image && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
          try { previewUrl = URL.createObjectURL(file); } catch { previewUrl = undefined; }
        }
        return {
          id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
          file,
          name: file.name || "file",
          size: file.size,
          image,
          ...(previewUrl ? { previewUrl } : {}),
        };
      });
      return [...prev, ...rows];
    });
    areaRef.current?.focus?.();
  }, [noteAttachments]);

  const openFilePicker = useCallback(() => {
    void api()
      .invoke("quick:picker", { open: true })
      .catch(() => undefined)
      .then(() => fileRef.current?.click?.());
  }, []);

  const removeAttachment = (id: string) => {
    setAttachments((prev) => {
      const removed = prev.find((a) => a.id === id);
      if (removed?.previewUrl && typeof URL !== "undefined") {
        try { URL.revokeObjectURL(removed.previewUrl); } catch { /* noop */ }
      }
      return prev.filter((a) => a.id !== id);
    });
    areaRef.current?.focus?.();
  };

  const mention = mentionQueryAt(text, caret);
  const mentionActive = !!mention && dismissedMentionText !== text;

  useEffect(() => {
    if (!mentionActive || !mention || mentionFilter === "chats" || !previewProjectId) {
      setMentionFiles([]);
      return;
    }
    const seq = ++mentionSeq.current;
    void api()
      .invoke("mention:search", { projectId: previewProjectId, query: mention.query })
      .then((r) => {
        if (seq === mentionSeq.current) setMentionFiles((r as { paths: string[] }).paths);
      })
      .catch(() => {
        if (seq === mentionSeq.current) setMentionFiles([]);
      });
  }, [mentionActive, mention?.start, mention?.query, mentionFilter, previewProjectId]); // eslint-disable-line react-hooks/exhaustive-deps

  const mentionRows = useMemo<MentionRow[]>(() => {
    if (!mentionActive || !mention) return [];
    const q = mention.query.toLowerCase();
    const rows: MentionRow[] = [];
    if (mentionFilter !== "chats") {
      for (const path of mentionFiles.slice(0, mentionFilter === "all" ? 12 : 20)) {
        rows.push({ kind: "file", path, title: baseName(path), detail: parentName(path) });
      }
    }
    if (mentionFilter !== "files" && snapshot) {
      const limit = mentionFilter === "all" ? 6 : 16;
      const matched = snapshot.threads
        .filter((th) => !th.isArchived)
        .filter((th) => !q || (th.title || "").toLowerCase().includes(q))
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, limit);
      for (const thread of matched) {
        const project = snapshot.projects.find((p) => p.id === thread.projectId)?.name;
        rows.push({
          kind: "chat",
          thread,
          title: thread.title || t("Untitled"),
          detail: project ?? t("Standalone"),
        });
      }
    }
    return rows;
  }, [mentionActive, mention, mentionFiles, mentionFilter, snapshot, t]);

  // Frozen keepsOpenWhenEmpty: the All tab disappears when it has no
  // rows, while the explicit Files/Chats filters stay open and honest.
  const mentionUiOpen = mentionActive && (mentionRows.length > 0 || mentionFilter !== "all");
  const suggestionsOpen = mentionUiOpen;
  const sel = Math.min(selIdx, Math.max(0, mentionRows.length - 1));

  useEffect(() => {
    if (!mentionUiOpen) return;
    const row = suggestRef.current?.querySelector?.('[aria-selected="true"]');
    row?.scrollIntoView?.({ block: "nearest" });
  }, [sel, mentionUiOpen, mentionRows.length]);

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
    else replaceMention(encodeThreadMentionToken(row.thread.id, row.thread.title || "Untitled"));
  };

  const choicePayload = () =>
    choice.kind === "model"
      ? { model: choice.id, pairId: null }
      : choice.kind === "pair"
        ? { model: null, pairId: choice.pair.id }
        : choice.kind === "none"
          ? { model: null, pairId: null }
          : {};

  const send = (openApp: boolean) => {
    const trimmed = text.trim();
    if ((!trimmed && attachments.length === 0) || busy) return;
    setBusy(true);
    void (async () => {
      const files = [] as { name: string; data: Uint8Array }[];
      for (const a of attachments) {
        files.push({ name: a.name, data: new Uint8Array(await a.file.arrayBuffer()) });
      }
      await api().invoke("quick:send", {
        text: trimmed,
        openApp,
        plan,
        ...(files.length ? { attachments: files } : {}),
        ...choicePayload(),
      });
    })()
      .then(() => {
        setText("");
        setCaret(0);
        setPlan(false);
        setAttachments([]);
        setContextOpen(false);
        setChoice(AUTO_CHOICE);
      })
      .catch(() => {
        /* keep the draft and chips on failure */
      })
      .finally(() => setBusy(false));
  };

  const expand = () => {
    void (async () => {
      const files = [] as { name: string; data: Uint8Array }[];
      for (const a of attachments) {
        files.push({ name: a.name, data: new Uint8Array(await a.file.arrayBuffer()) });
      }
      await api().invoke("quick:expand", {
        text,
        plan,
        ...(files.length ? { attachments: files } : {}),
        ...choicePayload(),
      });
    })()
      .then(() => {
        setText("");
        setCaret(0);
        setPlan(false);
        setAttachments([]);
        setChoice(AUTO_CHOICE);
      })
      .catch(() => undefined);
  };

  const onKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (suggestionsOpen) {
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelIdx((i) => Math.max(0, i - 1));
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelIdx((i) => Math.min(mentionRows.length - 1, i + 1));
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        setMentionFilter((f) => (f === "all" ? "files" : f === "files" ? "chats" : "all"));
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        const row = mentionRows[sel];
        if (row) pickMention(row);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setDismissedMentionText(text);
        return;
      }
    }
    if (e.key === "Escape") {
      e.preventDefault();
      if (contextOpen || modelOpen) {
        setContextOpen(false);
        setModelOpen(false);
        return;
      }
      void api().invoke("quick:hide", {});
    } else if (e.key === "Backspace") {
      const atStart =
        (e.currentTarget.selectionStart ?? 0) === 0 &&
        (e.currentTarget.selectionEnd ?? 0) === 0;
      if (atStart && plan) {
        e.preventDefault();
        setPlan(false);
      } else if (text === "" && attachments.length > 0) {
        e.preventDefault();
        const last = attachments[attachments.length - 1];
        if (last) removeAttachment(last.id);
      }
    } else if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send(e.metaKey || e.ctrlKey);
    }
  };

  const activeCount = attachments.length + (plan ? 1 : 0);

  return (
    <div className="quick-stage">
      <div ref={cardRef} className="quick-root">
        {plan && (
          <div className="quick-chips">
            <button type="button" className="quick-chip" onClick={() => setPlan(false)}>
              <span aria-hidden="true">☰</span> {t("Plan")}
              <span className="quick-chip-x" aria-hidden="true">×</span>
            </button>
          </div>
        )}
        {attachments.length > 0 && (
          <div className="quick-attachments">
            {attachments.map((a) => (
              <span key={a.id} className={`quick-attachment${a.image ? " image" : ""}`} title={a.name}>
                {a.previewUrl ? <img src={a.previewUrl} alt="" /> : <span className="quick-file-icon" aria-hidden="true">📄</span>}
                <span className="quick-attachment-name">{a.name}</span>
                <span className="quick-attachment-size">{fmtSize(a.size)}</span>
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
          {mentionUiOpen && (
            <div ref={suggestRef} className="quick-suggest" role="listbox" aria-label={t("Mention")}>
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
                <div className="quick-suggest-empty">{t("No results")}</div>
              ) : (
                mentionRows.map((row, i) => (
                  <button
                    key={row.kind === "file" ? `f:${row.path}` : `c:${row.thread.id}`}
                    type="button"
                    role="option"
                    aria-selected={i === sel}
                    className={i === sel ? "on" : ""}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      pickMention(row);
                    }}
                  >
                    <span className="quick-suggest-icon" aria-hidden="true">{row.kind === "file" ? "📄" : "💬"}</span>
                    <span className="quick-suggest-title">{row.title}</span>
                    <span className="quick-suggest-detail">{row.detail}</span>
                  </button>
                ))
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
              onClick={() => setModelOpen((v) => !v)}
            >
              <span className="quick-provider-dot" aria-hidden="true" />
              <span className="quick-model-label">{chipLabel}</span>
              <span aria-hidden="true">⌄</span>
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
              className={`quick-circle secondary${contextOpen ? " on" : ""}`}
              title={t("Add context")}
              aria-label={t("Add context")}
              aria-expanded={contextOpen}
              onClick={() => setContextOpen((v) => !v)}
            >
              +
              {activeCount > 0 && <span className="quick-count">{activeCount}</span>}
            </button>
            {contextOpen && (
              <div className="quick-context-menu" role="menu">
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={plan}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    setPlan((v) => !v);
                    setContextOpen(false);
                    areaRef.current?.focus?.();
                  }}
                >
                  <span aria-hidden="true">☰</span>
                  <span>{t("Plan")}</span>
                  {plan && <span className="quick-check">✓</span>}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    setContextOpen(false);
                    openFilePicker();
                  }}
                >
                  <span aria-hidden="true">📎</span>
                  <span>{t("Attach files")}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    setContextOpen(false);
                    const el = areaRef.current;
                    if (el) {
                      const pos = el.selectionStart ?? text.length;
                      const next = `${text.slice(0, pos)}@${text.slice(pos)}`;
                      setText(next);
                      setCaret(pos + 1);
                      nextFrame(() => {
                        el.focus();
                        el.setSelectionRange(pos + 1, pos + 1);
                      });
                    }
                  }}
                >
                  <span aria-hidden="true">@</span>
                  <span>{t("Mention files or chats")}</span>
                </button>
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
            ⤢
          </button>
          <button
            type="button"
            className="quick-send"
            title={t("Send")}
            aria-label={t("Send")}
            disabled={(!text.trim() && attachments.length === 0) || busy}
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
          if (!cancelled) setLang((r as Snapshot).settings.language);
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
