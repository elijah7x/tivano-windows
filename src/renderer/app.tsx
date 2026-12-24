// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Shell: hydrates the snapshot, subscribes to the event channel, applies
// theme + language, and delegates link clicks to the http/https gate.
// P1-52 activation translate: v3.4.0 AppControlService+Draft.swift revealDraft.

import { useEffect, useReducer, useRef, useState, useSyncExternalStore } from "react";
import { api, clientStore, tryCall } from "./client";
import { setModalCovered } from "./appActivity";
import {
  defaultBackdropOpacityForThemeStyle,
  resolveAppLanguage,
  type OpenDirectoryResult,
  type RemoteMcpApprovalRequest,
  type RemoteMcpStatus,
  type Snapshot,
} from "../shared/types";
import {
  SHORTCUT_COMMANDS,
  chordFromEvent,
  effectiveChord,
  sameChord,
  type ShortcutCommandId,
} from "../shared/shortcuts";
import { visibleThreads } from "../shared/threadOrder";
import { LanguageContext, useT } from "./locale";
import { translate, translateError } from "./i18n";
import { applyTheme } from "./theme";
import { Sidebar, SidebarGlyph, SettingsTray } from "./components/Sidebar";
import { ChatView } from "./components/ChatView";
import { CommandPalette } from "./components/CommandPalette";
import { SettingsModal, type SettingsPageId } from "./components/SettingsModal";
import { LinkPopover, type LinkPopoverState } from "./components/LinkPopover";
import { HelperPanel } from "./components/HelperPanel";
import { ensureTerminalBridge, setCodeFontOffset } from "./terminalRegistry";
import { fontSizeOffsets, resolveFontSizes, TYPE_DEFAULT } from "../shared/typeScale";
import { wallpaperBlurPx, wallpaperOpacity } from "../shared/wallpaper";
import { TerminalPanel } from "./components/TerminalPanel";
import { GitPanel } from "./components/GitPanel";
import { INITIAL_PLACEMENT, placementReducer } from "./terminalPlacement";
import { GlobalWeatherLayer } from "./components/GlobalWeatherLayer";
import { resolveWeatherWindowMode } from "../shared/skylight";
import { isStreamingMessageCopyControl } from "./textSelection";
import { threadDisplayTitle } from "./threadTitle";
import { worktreeCreateExceptionMessage, worktreeCreateFailureMessage } from "./worktreeError";
import { ChromeButton } from "./components/ChromeControls";
import { clearPendingArchiveSearch } from "./archivedSearchNavigation";
import { liveComposerText } from "./composerIme";

const store = clientStore;

/** F27 archiveThread prompt (frozen ArchiveThreadPrompt): Return
 *  archives the thread, the Delete button removes it entirely, Escape
 *  closes — the same two outcomes the sidebar's armed controls offer. */
function ArchivePrompt(props: {
  title: string;
  onArchive: () => void;
  onDelete: () => void;
  onClose: () => void;
}): React.JSX.Element {
  const t = useT();
  return (
    <div
      className="modal-veil"
      role="presentation"
      onClick={(e) => e.target === e.currentTarget && props.onClose()}
      onKeyDown={(e) => {
        if (e.key === "Escape") props.onClose();
        if (e.key === "Enter") {
          e.preventDefault();
          props.onArchive();
        }
      }}
    >
      <div className="modal" role="alertdialog" aria-modal="true" aria-label={t("Archive thread?")}>
        <h2>{t("Archive this thread?")}</h2>
        <p className="ckpt-note">{threadDisplayTitle(props.title, t)}</p>
        <p className="ckpt-note">
          {t("Archiving keeps the thread and its history. Deleting removes it entirely.")}
        </p>
        <div className="modal-actions">
          <ChromeButton prominent autoFocus onClick={props.onArchive}>
            {t("Archive")}
          </ChromeButton>
          <ChromeButton destructive onClick={props.onDelete}>
            {t("Delete thread")}
          </ChromeButton>
          <ChromeButton onClick={props.onClose}>{t("Cancel")}</ChromeButton>
        </div>
      </div>
    </div>
  );
}

/** P2-25: Remote MCP OAuth approval prompt (frozen RootView alert). */
function RemoteMcpApprovalPrompt(props: {
  request: RemoteMcpApprovalRequest;
  onDecide: (decision: "full" | "read" | "deny") => void;
}): React.JSX.Element {
  const t = useT();
  const r = props.request;
  const offersWrite = r.requestedScopes.includes("tivano.write");
  return (
    <div
      className="modal-veil"
      role="presentation"
      onKeyDown={(e) => {
        if (e.key === "Escape") props.onDecide("deny");
      }}
    >
      <div
        className="modal"
        role="alertdialog"
        aria-modal="true"
        data-testid="remote-mcp-approval"
        aria-label={t("Allow %@ to control Tivano?", r.clientName)}
      >
        <h2>{t("Allow %@ to control Tivano?", r.clientName)}</h2>
        <p className="ckpt-note mono">
          {t("Code: %@ · Redirects to %@", r.code, r.redirectHost || r.clientId)}
        </p>
        <div className="modal-actions">
          {offersWrite && (
            <button
              className="primary"
              data-testid="remote-mcp-allow-full"
              autoFocus
              onClick={() => props.onDecide("full")}
            >
              {t("Allow full control")}
            </button>
          )}
          <button
            className={offersWrite ? undefined : "primary"}
            autoFocus={!offersWrite}
            data-testid="remote-mcp-allow-read"
            onClick={() => props.onDecide("read")}
          >
            {t("Allow read only")}
          </button>
          <button data-testid="remote-mcp-deny" onClick={() => props.onDecide("deny")}>
            {t("Deny")}
          </button>
        </div>
      </div>
    </div>
  );
}

/** Sits inside LanguageContext so the dismiss label localizes correctly. */
function ErrorBanner(props: { text: string; onDismiss: () => void }): React.JSX.Element {
  const t = useT();
  return (
    <div className="banner error app-error" role="alert">
      <span className="grow">{translateError(t, props.text)}</span>
      <button className="icon-btn" aria-label={t("Dismiss")} onClick={props.onDismiss}>
        ×
      </button>
    </div>
  );
}

/** A81: the sidebar's edge hit-strip (frozen SidebarLayout drag zone). */
function SidebarEdge(props: {
  live: number;
  onBegin: (e: React.MouseEvent) => void;
}): React.JSX.Element {
  const t = useT();
  const isOpen = props.live > 0;
  return (
    <div
      className="sidebar-edge"
      data-open={isOpen ? "true" : "false"}
      style={{ left: `${isOpen ? props.live + 5 : 0}px` }}
      onMouseDown={props.onBegin}
      role="separator"
      aria-orientation="vertical"
      aria-label={t("Resize sidebar")}
    />
  );
}

export function App(): React.JSX.Element {
  const [ready, setReady] = useState(false);
  const [fatal, setFatal] = useState<string | null>(null);
  const [settingsPage, setSettingsPage] = useState<SettingsPageId | null>(null);
  const settingsOpen = settingsPage !== null;
  const settingsOpenRef = useRef(settingsOpen);
  const settingsLastPageRef = useRef<SettingsPageId>("appearance");
  const settingsRestoreTokenRef = useRef(0);
  /** Frozen WindowManager responder/thread capture while Settings covers the chat. */
  const settingsResponderRef = useRef<HTMLElement | null>(null);
  const settingsThreadRef = useRef<string | null>(null);
  /** One dock slot shared by the terminal and Git panels — hiding the
   *  terminal never stops its sessions (they live in the registry pool). */
  const [placement, place] = useReducer(placementReducer, INITIAL_PLACEMENT);
  const dock = placement.dock;
  const toggleDock = (name: "terminal" | "git") =>
    place({ type: name === "terminal" ? "toggleTerminal" : "toggleGit" });
  const [changesToggleSeq, setChangesToggleSeq] = useState(0);
  const [paletteOpen, setPaletteOpen] = useState(false);
  /** macOS v3.2.2 ThreadsButton: while the tray is hidden, the same list
   *  opens in a popover beside the collapsed-sidebar controls. */
  const [threadListOpen, setThreadListOpen] = useState(false);
  /** F27: sidebar visibility is a window-level toggle (frozen
   *  toggleSidebar, ⌘B) — collapsing never touches thread state. */
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  /** A81: the sidebar's edge drag (frozen SidebarLayout) — live width
   *  while held, settled/persisted only on release; <110 collapses. */
  const [edgeDrag, setEdgeDrag] = useState<number | null>(null);
  /** F27 archiveThread (⌘W): frozen "asks to archive; Delete is a click
   *  away" prompt for the SELECTED thread. */
  const [archivePrompt, setArchivePrompt] = useState(false);
  const [remoteApproval, setRemoteApproval] = useState<RemoteMcpApprovalRequest | null>(null);
  /** F04 link popover — frozen LinkPopover: one transient menu anchored
   *  under the right-clicked chat link; null = closed. */
  const [linkPop, setLinkPop] = useState<LinkPopoverState | null>(null);
  /** F26: installed wallpaper picture, fetched by basename over
   *  `wallpaper:data` — the renderer never holds a filesystem path. */
  const [wpUrl, setWpUrl] = useState<string | null>(null);
  /** F25 floating helper: the docked panel's side + reserved width
   *  while the chat column must keep clear of it (frozen
   *  sitsBesideComposer); null = the panel merely overlays a corner. */
  const [helperDock, setHelperDock] = useState<{
    side: "left" | "right";
    px: number;
  } | null>(null);
  const { snapshot, lastError, weatherFlashes } = useSyncExternalStore(
    (fn) => store.subscribe(fn),
    () => store.view,
  );
  const t = (key: string, ...vars: string[]) => translate(snapshot?.settings.language ?? "en", key, vars);

  const selectSettingsPage = (page: SettingsPageId) => {
    // Frozen SettingsNavigation: leaving the archive/storage surface drops an
    // unconsumed palette handoff instead of resurrecting it on a later visit.
    if (page !== "storage") clearPendingArchiveSearch();
    settingsLastPageRef.current = page;
    setSettingsPage(page);
  };

  const openSettings = (page?: SettingsPageId) => {
    settingsRestoreTokenRef.current += 1;
    if (!settingsOpenRef.current) {
      const active = document.activeElement;
      settingsResponderRef.current =
        active instanceof HTMLElement && active !== document.body ? active : null;
      settingsThreadRef.current = store.view.snapshot?.selectedThreadId ?? null;
      if (active instanceof HTMLElement) active.blur();
    }
    settingsOpenRef.current = true;
    setPaletteOpen(false);
    selectSettingsPage(page ?? settingsLastPageRef.current);
  };
  useEffect(() => {
    settingsOpenRef.current = settingsOpen;
  }, [settingsOpen]);

  const closeSettings = () => {
    clearPendingArchiveSearch();
    const responder = settingsResponderRef.current;
    const threadBeforeSettings = settingsThreadRef.current;
    const restoreToken = ++settingsRestoreTokenRef.current;
    settingsResponderRef.current = null;
    settingsThreadRef.current = null;
    settingsOpenRef.current = false;
    setSettingsPage(null);
    requestAnimationFrame(() => {
      if (restoreToken !== settingsRestoreTokenRef.current) return;
      const currentThread = store.view.snapshot?.selectedThreadId ?? null;
      if (currentThread !== threadBeforeSettings) return;
      if (responder?.isConnected) responder.focus({ preventScroll: true });
    });
  };

  useEffect(() => {
    setModalCovered(paletteOpen);
    return () => setModalCovered(false);
  }, [paletteOpen]);

  // P1-52 frozen revealDraft: an activated local-app draft leaves Settings,
  // selects its chat and hands the composer the keyboard. The mutation itself
  // already landed in ClientStore; this effect is presentation only and never
  // sends or queues the text. Selection is asynchronous main state, so focus
  // waits two frames for a newly mounted target composer.
  useEffect(() => {
    return clientStore.onDraftAppendActivation((threadId) => {
      if (settingsOpenRef.current) closeSettings();
      setPaletteOpen(false);
      void api().invoke("threads:select", { id: threadId })
        .catch(() => {})
        .then(() => {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              const el = document.querySelector<HTMLTextAreaElement>(
                `textarea[data-composer-input="${threadId}"]`,
              );
              el?.focus();
            });
          });
        });
    });
  }, []);

  // Frozen SettingsView dismissal: Escape returns to the conversation unless
  // the key belongs to a text control, popover, menu, or true modal layer.
  useEffect(() => {
    if (!settingsOpen) return;
    const onEscape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target?.closest(
          'input:not([type]), input[type="text"], input[type="search"], input[type="password"], input[type="email"], input[type="url"], input[type="tel"], input[type="number"], input[type="date"], input[type="datetime-local"], input[type="month"], input[type="time"], input[type="week"], textarea, select, [contenteditable="true"], [role="textbox"], [role="menu"], [role="listbox"], [role="dialog"], .chrome-popover-menu, .thread-list-popover, .modal',
        )
      ) {
        return;
      }
      e.preventDefault();
      closeSettings();
    };
    window.addEventListener("keydown", onEscape);
    return () => window.removeEventListener("keydown", onEscape);
  }, [settingsOpen]);

  // Frozen RootView: choosing another conversation dismisses Settings. The
  // comparison is against the thread captured when Settings opened, so going
  // from no selection to the first conversation counts as a selection too.
  useEffect(() => {
    if (!settingsOpen) return;
    if ((snapshot?.selectedThreadId ?? null) !== settingsThreadRef.current) closeSettings();
  }, [snapshot?.selectedThreadId, settingsOpen]);

  useEffect(() => {
    // Subscribe FIRST (events buffer), then fetch the snapshot: its rev
    // boundary filters out anything already reflected in it. `disposed`
    // invalidates this cycle's late resolve under StrictMode replay.
    ensureTerminalBridge();
    let disposed = false;
    const gen = store.beginHydration();
    const detach = api().onEvent((e) => {
      if (e.type === "remote-mcp-changed") {
        if (!disposed) setRemoteApproval(e.status.pendingApprovals[0] ?? null);
        return;
      }
      if (e.type === "local-control-changed") return;
      store.onBridgeEvent(e);
    });
    api()
      .invoke("state:get", {})
      .then((s) => {
        if (disposed) return;
        store.hydrate(s as Snapshot, gen);
        setReady(true);
        void api()
          .invoke("remoteMcp:status", {})
          .then((rm) => {
            if (!disposed && rm)
              setRemoteApproval((rm as RemoteMcpStatus).pendingApprovals[0] ?? null);
          })
          .catch(() => {});
      })
      .catch((e: Error) => {
        if (!disposed) setFatal(e.message);
      });
    return () => {
      disposed = true;
      detach();
    };
  }, []);

  // macOS v3.4.0 RootView.handleDrop: a folder dropped anywhere in the
  // window joins the project list and opens a thread in it. Electron exposes
  // the OS drop path only through webUtils in preload; main revalidates and
  // binds it through the same grant pipeline as the chooser. Plain files fall
  // through to the composer's byte-based attachment handler.
  useEffect(() => {
    const onDragOver = (e: DragEvent) => {
      if (settingsOpen) return;
      if (e.dataTransfer?.types?.includes("Files")) e.preventDefault();
    };
    const onDrop = (e: DragEvent) => {
      if (settingsOpen) return;
      const transferItems = Array.from(e.dataTransfer?.items ?? []);
      const entryFor = (item: DataTransferItem) =>
        (item as DataTransferItem & {
          webkitGetAsEntry?: () => { isDirectory?: boolean } | null;
        }).webkitGetAsEntry?.();
      const folderFiles = transferItems
        .filter((item) => item.kind === "file" && entryFor(item)?.isDirectory === true)
        .map((item) => item.getAsFile())
        .filter((file): file is File => file !== null);
      // Synthetic drop events may expose files without items; keep those on
      // the validation path rather than silently losing the user gesture.
      const candidates =
        folderFiles.length > 0
          ? folderFiles
          : transferItems.length === 0
            ? Array.from(e.dataTransfer?.files ?? [])
            : [];
      if (candidates.length === 0) return;
      const bridge = api();
      if (typeof bridge.pathForFile !== "function") return;
      const items = candidates
        .map((file) => {
          try {
            return bridge.pathForFile!(file);
          } catch {
            return "";
          }
        })
        .filter((path) => path.length > 0);
      if (items.length === 0) return;
      e.preventDefault();
      void bridge
        .invoke("projects:open-dropped-directories", { items })
        .then(async (r) => {
          const res = r as OpenDirectoryResult;
          if (res.errors?.length) store.reportError(res.errors.join("\n"));
          const project = res.opened.at(-1);
          if (project) await bridge.invoke("threads:create", { projectId: project.id });
        })
        .catch((err) => store.reportError(String(err instanceof Error ? err.message : err)));
    };
    document.addEventListener("dragover", onDragOver);
    document.addEventListener("drop", onDrop);
    return () => {
      document.removeEventListener("dragover", onDragOver);
      document.removeEventListener("drop", onDrop);
    };
  }, [settingsOpen]);

  const archiveThreadDirect = (id: string) => {
    // P2-82: a protected unreadable history is evidence, not an empty chat.
    // Every direct archive entry point takes the same ask-first path instead
    // of silently moving it out of sight.
    const snap = store.view.snapshot;
    if (snap?.info.unreadableHistoryThreadIds?.includes(id)) {
      setArchivePrompt(true);
    } else {
      tryCall("threads:archive", { id });
    }
  };

  // F27 configurable shortcuts (frozen ShortcutStore dispatch): every
  // command's effective chord is the stored override or the frozen
  // default; a cleared binding answers to nothing. `mod` is Cmd on
  // macOS, Ctrl on Windows/Linux — captured per event via the bridge's
  // literal platform.
  useEffect(() => {
    const isDarwin = api().platform === "darwin";
    const overrides = snapshot?.settings.shortcuts;
    const run = (id: ShortcutCommandId) => {
      const snap = store.view.snapshot;
      const sel = snap?.threads.find((t) => t.id === snap.selectedThreadId) ?? null;
      switch (id) {
        case "commandPalette":
          setPaletteOpen((v) => !v);
          return;
        case "openSettings":
          if (settingsOpenRef.current) closeSettings();
          else openSettings();
          return;
        case "toggleSidebar":
          setSidebarCollapsed((v) => !v);
          return;
        case "toggleTerminal":
          place({ type: "toggleTerminal" });
          return;
        case "toggleChanges":
          if (sel) setChangesToggleSeq((n) => n + 1);
          return;
        case "showMainWindow":
          tryCall("window:focus", {});
          return;
        case "quickChat":
          if (snap?.settings.quickChatEnabled === true) tryCall("quick:toggle", {});
          return;
        case "newThread": {
          // Frozen newThreadLocation: "standalone" detaches the ordinary
          // new thread from the current project; "recent" (default)
          // follows the latest chat's location. The decision resolves
          // main-side (locationDefault) so a chord fired while a
          // settings event is in flight still reads the live value.
          void api()
            .invoke("threads:create", {
              projectId: sel?.projectId ?? null,
              locationDefault: true,
            })
            .then((t) =>
              api().invoke("threads:select", { id: (t as { id: string }).id }),
            )
            .catch((e) => store.reportError(String(e instanceof Error ? e.message : e)));
          return;
        }
        case "newWorktreeThread": {
          // Frozen: a thread in its own git worktree — create, select,
          // then bind a worktree through the real lifecycle (failures
          // surface honestly; the thread itself is never faked-bound).
          // applyWorkspaceDefault:false — the explicit call below owns the
          // worktree binding; a "worktree" default must not start a second.
          void api()
            .invoke("threads:create", {
              projectId: sel?.projectId ?? null,
              applyWorkspaceDefault: false,
            })
            .then((t) => {
              const tid = (t as { id: string }).id;
              return api()
                .invoke("threads:select", { id: tid })
                .then(() => api().invoke("threads:create-worktree", { threadId: tid }));
            })
            .then((r) => {
              const res = r as { kind?: string; reason?: string };
              if (res.kind === "unavailable") store.reportError(worktreeCreateFailureMessage(res.reason, t));
            })
            .catch((e) => store.reportError(worktreeCreateExceptionMessage(e, t)));
          return;
        }
        case "addProject":
          tryCall("projects:open-directory", {});
          return;
        case "stopTurn":
          if (sel) tryCall("turns:cancel", { threadId: sel.id });
          return;
        case "queueChat":
          // v3.5.1 AppCommands Queue message: commit pending composer text
          // before queueing, so a still-open IME composition is not lost.
          if (sel) {
            const live = liveComposerText(globalThis.document, sel.id);
            if (live !== undefined && live !== clientStore.draft(sel.id))
              clientStore.setDraft(sel.id, live);
            if (sel.turn?.status === "running" || sel.turn?.status === "waiting-approval")
              void clientStore.queueDraft(sel.id);
            else void clientStore.sendDraft(sel.id);
          }
          return;
        case "togglePlanMode":
          if (sel)
            tryCall("threads:set-interaction-mode", {
              threadId: sel.id,
              mode: (sel.interactionMode ?? "build") === "plan" ? "build" : "plan",
            });
          return;
        case "previousThread":
        case "nextThread": {
          if (!snap) return;
          const order = visibleThreads(snap.projects, snap.threads);
          const idx = order.findIndex((t) => t.id === snap.selectedThreadId);
          const next =
            idx === -1
              ? order[0]
              : order[(idx + (id === "nextThread" ? 1 : order.length - 1)) % order.length];
          if (next) tryCall("threads:select", { id: next.id });
          return;
        }
        case "runScript": {
          if (!snap || !sel?.projectId) return;
          const first = snap.projects.find((p) => p.id === sel.projectId)?.scripts?.[0];
          if (first) tryCall("scripts:run", { threadId: sel.id, scriptId: first.id });
          return;
        }
        case "archiveThreadDirect":
          if (sel) archiveThreadDirect(sel.id);
          return;
        case "archiveThread":
          if (sel) setArchivePrompt(true);
          return;
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat) return;
      const chord = chordFromEvent(e, isDarwin);
      for (const id of SHORTCUT_COMMANDS) {
        const ch = effectiveChord(id, overrides, isDarwin);
        if (ch && sameChord(ch, chord)) {
          e.preventDefault();
          run(id);
          return;
        }
      }
      // A82 frozen AppCommands chords that never joined the remappable
      // registry: mod+1…9 opens the Nth thread in sidebar order, and
      // mod+=/+ step every font size up, mod+- down, mod+0 resets.
      const snap = store.view.snapshot;
      if (chord.mod && !chord.ctrl && !chord.alt) {
        const digit = /^Digit([1-9])$/.exec(chord.key);
        if (digit && !chord.shift && snap) {
          const order = visibleThreads(snap.projects, snap.threads);
          const th = order[Number(digit[1]) - 1];
          if (th) {
            e.preventDefault();
            tryCall("threads:select", { id: th.id });
            return;
          }
        }
        if (
          chord.key === "Equal" ||
          chord.key === "NumpadAdd" ||
          (!chord.shift && (chord.key === "Minus" || chord.key === "NumpadSubtract")) ||
          (!chord.shift && chord.key === "Digit0")
        ) {
          e.preventDefault();
          if (chord.key === "Digit0") {
            tryCall("settings:set", {
              fontSizes: {
                ui: TYPE_DEFAULT.ui,
                content: TYPE_DEFAULT.content,
                code: TYPE_DEFAULT.code,
              },
            });
            return;
          }
          const cur = resolveFontSizes(snap?.settings.fontSizes);
          const d = chord.key === "Minus" || chord.key === "NumpadSubtract" ? -1 : 1;
          tryCall("settings:set", {
            fontSizes: {
              ui: cur.ui + d,
              content: cur.content + d,
              code: cur.code + d,
            },
          });
          return;
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [snapshot?.settings.shortcuts]);

  useEffect(() => {
    if (snapshot) {
      document.documentElement.lang = resolveAppLanguage(snapshot.settings.language);
    }
  }, [snapshot?.settings.language]);

  // P2-51 / F26: resolve the 12 accent families + appearanceMode onto :root;
  // "system" follows the OS prefers-color-scheme and OS accent color live.
  useEffect(() => {
    if (!snapshot) return;
    const theme = snapshot.settings.theme;
    const themeStyle = snapshot.settings.themeStyle ?? "liquidGlass";
    const appearanceMode = snapshot.settings.appearanceMode ?? "system";
    const backdropOpacity = snapshot.settings.backdropOpacity ?? defaultBackdropOpacityForThemeStyle(themeStyle);
    const systemAccentHex = snapshot.info.systemAccentColor ?? null;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    let chromeSeq = 0;
    const apply = () => {
      const t = applyTheme(document.documentElement, theme, mq.matches, appearanceMode, systemAccentHex, themeStyle, backdropOpacity);
      const seq = ++chromeSeq;
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          if (seq !== chromeSeq) return;
          // P0-03: the Windows caption buttons and the window background follow
          // the app's scheme, also when it differs from the system setting.
          void api().invoke("window:chrome", { scheme: t.scheme, mode: appearanceMode }).catch(() => {});
        });
      });
    };
    apply();
    mq.addEventListener("change", apply);
    return () => {
      chromeSeq += 1;
      mq.removeEventListener("change", apply);
    };
  }, [
    snapshot?.settings.theme,
    snapshot?.settings.themeStyle,
    snapshot?.settings.appearanceMode,
    snapshot?.settings.backdropOpacity,
    snapshot?.info.systemAccentColor,
  ]);

  // F26: push the frozen TypeScale offsets into the three CSS vars; the
  // code offset also reaches live xterm instances (terminals scale with
  // the code category like the frozen diff/code views).
  useEffect(() => {
    if (!snapshot) return;
    const off = fontSizeOffsets(snapshot.settings.fontSizes);
    const root = document.documentElement;
    root.style.setProperty("--fs-ui-off", `${off.ui}px`);
    root.style.setProperty("--fs-content-off", `${off.content}px`);
    root.style.setProperty("--fs-code-off", `${off.code}px`);
    setCodeFontOffset(off.code);
  }, [snapshot?.settings.fontSizes]);

  // F26 wallpaper layer: refetch the picture whenever the installed
  // basename changes.
  useEffect(() => {
    const file = snapshot?.settings.wallpaper?.file;
    if (!file) {
      setWpUrl(null);
      return;
    }
    let live = true;
    void api()
      .invoke("wallpaper:data", { file })
      .then((r) => {
        if (live) setWpUrl((r as { dataUrl: string } | null)?.dataUrl ?? null);
      })
      .catch(() => {
        if (live) setWpUrl(null);
      });
    return () => {
      live = false;
    };
  }, [snapshot?.settings.wallpaper?.file]);

  // Delegate markdown link clicks to main's external/local-link opener.
  // In-page navigation itself is denied by the main-process lockdown.
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const el = e.target as HTMLElement;
      // Code-block copy — writes the plain code text to the OS clipboard.
      const btn = el.closest("button[data-md-copy]");
      if (btn) {
        e.preventDefault();
        // P2-45: streaming prose is not copyable yet. The button is hidden
        // as well; this guard keeps programmatic/keyboard activation honest.
        if (isStreamingMessageCopyControl(btn)) return;
        const explicit = btn.getAttribute("data-copy-text");
        const code = explicit ?? btn.closest(".md-preblock")?.querySelector("code")?.textContent ?? "";
        void navigator.clipboard.writeText(code);
        if (btn.querySelector(".md-copy-svg")) {
          btn.classList.add("copied");
          window.setTimeout(() => {
            btn.classList.remove("copied");
          }, 1400);
        } else {
          const copied = btn.getAttribute("data-label-copied") ?? "Copied";
          const back = btn.getAttribute("data-label-copy") ?? "Copy";
          btn.textContent = copied;
          window.setTimeout(() => {
            btn.textContent = back;
          }, 1200);
        }
        return;
      }
      const a = el.closest("a[data-md-link]");
      if (!a) return;
      e.preventDefault();
      const href = a.getAttribute("href");
      if (!href) return;
      // P2-31: the timeline the link sits in carries the working
      // directory a relative file target resolves against (frozen
      // markdownLinkBase).
      const host = a.closest("[data-chat-id]");
      const threadId = host?.getAttribute("data-chat-id") ?? undefined;
      tryCall("links:open-external", { url: href, threadId });
    };
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, []);

  // F04: right-click on a chat link opens the frozen LinkPopover under
  // the link's own bounds (Open Link / Copy link). A re-open on another
  // link just moves the menu there.
  useEffect(() => {
    const onMenu = (e: MouseEvent) => {
      const a = (e.target as HTMLElement).closest("a[data-md-link]");
      if (!a) return;
      e.preventDefault();
      const href = a.getAttribute("href");
      if (!href) return;
      const rect = a.getBoundingClientRect();
      // F25: the timeline the link sits in is the merge target's chat —
      // a helper panel's links spawn helpers OF THE HELPER (frozen
      // MergeRequestTarget per chat view).
      const host = a.closest("[data-chat-id]");
      const chatId = host?.getAttribute("data-chat-id") ?? undefined;
      setLinkPop({ href, x: rect.left, y: rect.bottom + 4, chatId });
    };
    document.addEventListener("contextmenu", onMenu);
    return () => document.removeEventListener("contextmenu", onMenu);
  }, []);

  const sidebarLiveForPopover = snapshot
    ? edgeDrag ?? (sidebarCollapsed ? 0 : (snapshot.settings.sidebarWidth ?? 268))
    : 0;
  const sidebarVisibleForPopover = sidebarLiveForPopover !== 0;
  useEffect(() => {
    setThreadListOpen(false);
  }, [snapshot?.selectedThreadId, sidebarVisibleForPopover]);

  if (fatal) {
    return (
      <div className="center-state">
        <p role="alert">Failed to load: {fatal}</p>
      </div>
    );
  }
  if (!ready || !snapshot) {
    return (
      <div className="center-state" role="status">
        <p className="dots">Loading</p>
      </div>
    );
  }

  const selected = snapshot.threads.find((t) => t.id === snapshot.selectedThreadId) ?? null;
  const selectedProject = selected?.projectId
    ? (snapshot.projects.find((p) => p.id === selected.projectId) ?? null)
    : null;
  const selectedProjectDirectory =
    selectedProject?.directoryStatus === "available" ? selectedProject.directory : undefined;
  const selectedExecutionDirectory = selected?.projectId
    ? (selected.worktreeDir ?? selected.hydraHead?.targetCheckout ?? selectedProjectDirectory)
    : undefined;
  const selectedThreadScoped = !!(
    selected?.projectId &&
    selectedProject?.directory !== undefined &&
    selectedExecutionDirectory !== undefined &&
    selectedExecutionDirectory !== selectedProject.directory
  );
  const selectedDirectory = selected
    ? selected.projectId
      ? (selectedExecutionDirectory ?? null)
      : snapshot.threadDirectories && Object.prototype.hasOwnProperty.call(snapshot.threadDirectories, selected.id)
        ? (snapshot.threadDirectories[selected.id] ?? null)
        : null
    : null;
  // F25: the selected chat's helper, while its panel is open (frozen
  // SubagentPanel — closed helpers drop to the sidebar instead).
  const helper = selected
    ? (snapshot.threads.find(
        (t) => t.parentThreadId === selected.id && t.isInPanel && !t.isArchived,
      ) ?? null)
    : null;

  // F26: the frozen window paints the picture at backdropOpacity under
  // glass on a TRANSPARENT window. Ours is opaque — honest mapping: the
  // picture fills the app at that opacity over the solid base and softness
  // becomes a CSS blur.
  const themeStyle = snapshot.settings.themeStyle ?? "liquidGlass";
  const backdropOpacity = snapshot.settings.backdropOpacity ?? defaultBackdropOpacityForThemeStyle(themeStyle);
  const wp = snapshot.settings.wallpaper;
  // v3.4.0 ChromeBackdrop: solid Creation ignores the wallpaper and glass.
  const wpOn = themeStyle !== "create" && !!wp && !!wpUrl;
  // Texture keeps a visible floor under its frosted finish; Liquid Glass paints
  // the picture at the slider value itself.
  const wpOpacity = themeStyle === "texture" ? 0.35 + 0.65 * wallpaperOpacity(backdropOpacity) : wallpaperOpacity(backdropOpacity);
  const weatherMode = resolveWeatherWindowMode(snapshot.settings);
  const weatherFull = themeStyle === "liquidGlass" && weatherMode === "full";

  // A81 frozen SidebarLayout: default 268, bounds 210–440, drag past
  // 110 collapses (session-only, like ⌘B); a collapsed edge drags back
  // open from 0. The persisted setting only changes on release.
  const sidebarResting = snapshot.settings.sidebarWidth ?? 268;
  const sidebarLive = edgeDrag ?? (sidebarCollapsed ? 0 : sidebarResting);
  // Frozen RootSidebarContainer: Settings keeps the same single tray, at the
  // sidebar's resting width even when the thread list itself was collapsed.
  const sidebarLayoutWidth = settingsOpen ? Math.max(sidebarResting, 212) : sidebarLive;
  const beginEdgeDrag = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const anchor = sidebarCollapsed ? 0 : sidebarResting;
    const x0 = e.clientX;
    let last = anchor;
    const move = (ev: MouseEvent) => {
      last = Math.min(440, Math.max(0, anchor + (ev.clientX - x0)));
      setEdgeDrag(last);
    };
    const up = () => {
      document.removeEventListener("mousemove", move);
      document.removeEventListener("mouseup", up);
      setEdgeDrag(null);
      if (last < 110) {
        setSidebarCollapsed(true);
      } else {
        const settled = Math.max(210, last);
        setSidebarCollapsed(false);
        tryCall("settings:set", { sidebarWidth: settled });
      }
    };
    document.addEventListener("mousemove", move);
    document.addEventListener("mouseup", up);
  };

  return (
    <LanguageContext.Provider value={resolveAppLanguage(snapshot.settings.language)}>
      <div
        className={`app${wpOn ? " has-wp" : ""}${weatherFull ? " has-weather" : ""}`}
        style={{
          "--sidebar-w": `${sidebarLayoutWidth}px`,
          "--sidebar-resting-w": `${sidebarResting}px`,
        } as React.CSSProperties}
      >
        {wpOn && (
          <div
            className="wp-backdrop"
            style={{
              backgroundImage: `url(${wpUrl})`,
              opacity: wpOpacity,
              filter: `blur(${wallpaperBlurPx(wp?.softness ?? 0)}px)`,
            }}
          />
        )}
        {wpOn && themeStyle === "texture" && <div className="wp-veil" aria-hidden="true" />}
        {weatherFull && (
          <GlobalWeatherLayer
            threads={snapshot.threads}
            projects={snapshot.projects}
            finishFlashes={weatherFlashes}
            limitResumesAt={store.limitResumes}
            activeTaskThreadIds={snapshot.activeTaskThreadIds}
            settingsOpen={settingsOpen}
            revision={snapshot.rev}
            backdropOpacity={backdropOpacity}
          />
        )}
        {sidebarLayoutWidth > 0 && (
          <>
            <Sidebar
              snapshot={snapshot}
              finishFlashes={weatherFlashes}
              limitResumesAt={store.limitResumes}
              settingsOpen={settingsOpen}
              hiddenForSettings={settingsOpen}
              isDragging={edgeDrag !== null}
              onOpenSettings={() => openSettings()}
              onOpenPalette={() => setPaletteOpen(true)}
              onToggleSidebar={() => setSidebarCollapsed((v) => !v)}
            />
            {settingsPage && (
              <SettingsTray
                page={settingsPage}
                className="settings-sidebar-overlay"
                onBack={closeSettings}
                onSelectPage={selectSettingsPage}
              />
            )}
          </>
        )}
        {!settingsOpen && <SidebarEdge live={sidebarLayoutWidth} onBegin={beginEdgeDrag} />}
        <div className={`chat-stack${sidebarLayoutWidth === 0 ? " sidebar-hidden" : ""}${settingsOpen ? " settings-open" : ""}`}>
          {sidebarLayoutWidth === 0 && (
            <div className="collapsed-sidebar-controls">
              <button
                type="button"
                className="chrome-circle-btn sidebar-reopen"
                title={t("Toggle sidebar")}
                aria-label={t("Toggle sidebar")}
                onClick={() => {
                  setThreadListOpen(false);
                  setSidebarCollapsed(false);
                }}
              >
                <SidebarGlyph name="sidebar" />
              </button>
              <button
                type="button"
                className="chrome-circle-btn"
                title={t("Threads")}
                aria-label={t("Threads")}
                aria-expanded={threadListOpen}
                onClick={() => setThreadListOpen((v) => !v)}
              >
                <SidebarGlyph name="threads" />
              </button>
            </div>
          )}
          {threadListOpen && sidebarLive === 0 && (
            <>
              <button
                type="button"
                className="thread-list-popover-backdrop"
                aria-label={t("Close thread list")}
                onClick={() => setThreadListOpen(false)}
              />
              <div
                className="thread-list-popover"
                role="dialog"
                aria-label={t("Thread list")}
                onKeyDown={(e) => {
                  if (e.key === "Escape") setThreadListOpen(false);
                }}
              >
                <Sidebar
                  snapshot={snapshot}
                  finishFlashes={weatherFlashes}
                  settingsOpen={settingsOpen}
                  inPopover
                  onOpenSettings={() => openSettings()}
                  onOpenPalette={() => {
                    setThreadListOpen(false);
                    setPaletteOpen(true);
                  }}
                  onDismiss={() => setThreadListOpen(false)}
                />
              </div>
            </>
          )}
          {!selected && (
            <button
              type="button"
              className="chrome-circle-btn settings-corner-btn"
              title={t("Settings")}
              aria-label={t("Settings")}
              onClick={() => openSettings()}
            >
              ⚙
            </button>
          )}
          <div
            className="chat-row"
            style={
              helperDock?.side === "left"
                ? { paddingLeft: `${helperDock.px}px` }
                : helperDock
                  ? { paddingRight: `${helperDock.px}px` }
                  : undefined
            }
          >
          <ChatView
            thread={selected}
            threads={snapshot.threads}
            project={selectedProject}
            directory={selectedDirectory}
            providerLabel={snapshot.info.providerLabel}
            mode={snapshot.info.mode}
            {...(snapshot.info.codex ? { codex: snapshot.info.codex } : {})}
            info={snapshot.info}
            settingsOpen={settingsOpen}
            readOnly={!!snapshot.readOnly}
            projects={snapshot.projects}
            dock={dock}
            onToggleDock={toggleDock}
            placement={placement}
            onPlacement={place}
            changesToggleSeq={changesToggleSeq}
            sidebarCollapsed={sidebarLive === 0}
            onToggleSidebar={() => setSidebarCollapsed((v) => !v)}
            {...(selected && store.limitResumes[selected.id]
              ? { limitResumeAt: store.limitResumes[selected.id] }
              : {})}
            settings={snapshot.settings}
            {...(selected && snapshot.threadCueStates?.[selected.id]
              ? { cueState: snapshot.threadCueStates[selected.id] }
              : {})}
            onOpenSettings={(page) => openSettings(page)}
          />
          </div>
          {helper && (
            <HelperPanel
              thread={helper}
              parentTitle={selected?.title ?? ""}
              readOnly={!!snapshot.readOnly}
              size={snapshot.settings.helperPanelSize}
              onDock={setHelperDock}
              onClose={() => tryCall("threads:close-helper", { id: helper.id })}
            />
          )}
          {dock === "terminal" && selected && (
            <TerminalPanel
              thread={selected}
              readOnly={!!snapshot.readOnly}
              height={snapshot.settings.terminalHeight ?? 260}
              onHide={() => place({ type: "hideDocked" })}
              onMoveToToolbox={() => place({ type: "moveToToolbox" })}
            />
          )}
          {dock === "git" && selected && (
            <GitPanel key={selected.id} thread={selected} threadScoped={selectedThreadScoped} readOnly={!!snapshot.readOnly} />
          )}
          {settingsPage && (
            <div className="settings-detail-host">
              <SettingsModal
                settings={snapshot.settings}
                info={snapshot.info}
                threads={snapshot.threads}
                projects={snapshot.projects}
                tokenActivity={snapshot.tokenActivity}
                page={settingsPage}
                onClose={closeSettings}
              />
            </div>
          )}
        </div>
        {paletteOpen && (
          <CommandPalette
            snapshot={snapshot}
            selectedThreadId={snapshot.selectedThreadId}
            onClose={() => setPaletteOpen(false)}
            onToggleDock={toggleDock}
            onToggleChanges={() => setChangesToggleSeq((n) => n + 1)}
            onArchiveThread={archiveThreadDirect}
            onOpenSettings={(page) => {
              setPaletteOpen(false);
              openSettings(page);
            }}
          />
        )}
        {linkPop && (
          <LinkPopover state={linkPop} onClose={() => setLinkPop(null)} />
        )}
        {archivePrompt && selected && (
          <ArchivePrompt
            title={selected.title}
            onArchive={() => {
              setArchivePrompt(false);
              tryCall("threads:archive", { id: selected.id });
            }}
            onDelete={() => {
              setArchivePrompt(false);
              tryCall("threads:delete", { id: selected.id });
            }}
            onClose={() => setArchivePrompt(false)}
          />
        )}
        {remoteApproval && (
          <RemoteMcpApprovalPrompt
            request={remoteApproval}
            onDecide={(decision) => {
              const id = remoteApproval.id;
              setRemoteApproval(null);
              void api()
                .invoke("remoteMcp:decide", { id, decision })
                .then((rm) => {
                  if (rm) setRemoteApproval((rm as RemoteMcpStatus).pendingApprovals[0] ?? null);
                })
                .catch(() => {});
            }}
          />
        )}
        {lastError && <ErrorBanner text={lastError} onDismiss={() => store.clearError()} />}
      </div>
    </LanguageContext.Provider>
  );
}
