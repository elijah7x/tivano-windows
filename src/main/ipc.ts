// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// IPC boundary: every channel validates its payload against the shared schema
// and its sender against the packaged frame before reaching the engine.

import { clipboard, ipcMain, shell, type IpcMainInvokeEvent, type WebContents } from "electron";
import { appendFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import * as openIn from "./openIn";
import { requestValidators, EVENT_CHANNEL, type AppEvent, type RequestChannel } from "../shared/ipc";
import { recordExternalOpen, type ExternalOpenRecord } from "./externalOpen";
import { ArtifactsService } from "./artifactsService";
import { ValidationError } from "../shared/validate";
import { EngineError, type Engine } from "./engine";
import type {
  CodexChooseResult,
  CodexSetupState,
  CodexWriteResult,
  OpenDirectoryResult,
} from "../shared/types";
import { mainReportedSupportsCompact } from "../shared/types";
import { isHttpUrl, isTrustedSender } from "./security";
import { resolveMarkdownLinkTarget } from "./markdownLinkTarget";
import { setSettingsWithValidatedTextGeneration } from "./textGenerationSettings";
import { probeMcpServer } from "./mcpService";
import { serializeOutgoing } from "../shared/replyQuote";
import { sameDirectoryPath } from "./projectRuntimePaths";
import type { DraftCommand } from "../shared/slashCommands";
import type { ProviderAccountSwitchMode } from "../shared/providerAccounts";
import { listTivanoCodeModels } from "./tivanoCodeTransport";
import { mergeDiscoveredTivanoCodeModels } from "./tivanoCodeCatalog";

export interface IpcOptions {
  engine: Engine;
  allowedUrl: string;
  broadcast: (event: AppEvent) => void;
  /**
   * main-only hook after a project is created — used to bind an isolated
   * workspace directory to it for synthetic stdio turns.
   */
  onProjectCreated?: (projectId: string) => void;
  /**
   * main-owned directory chooser — injected so the renderer can request
   * the dialog but can never name a path (payload is an empty object).
   */
  openDirectory?: () => Promise<OpenDirectoryResult>;
  /** macOS v3.4.0 window drop: main-owned validation/binding for folder
   *  paths produced by Electron's OS-drop File objects. */
  openDroppedDirectories?: (items: string[]) => Promise<OpenDirectoryResult>;
  /** F27 "Show Tivano": bring the main window to the front — a window
   *  management action only, absent only in builds without a window. A
   *  failed Quick Chat download handoff asks for the inactive presentation
   *  so the panel's failure notice is not hidden by its blur handler. */
  focusWindow?: (opts?: { preserveQuickPanel?: boolean }) => void;
  /** P0-03: match the caption buttons and window background to the
   *  renderer's resolved scheme. Only the main window's contents count. */
  setWindowChrome?: (
    scheme: "light" | "dark",
    sender: WebContents,
    mode?: import("../shared/types").AppearanceMode,
  ) => void;
  /** v2.2.34 quick chat surface (main-owned second panel + expand
   *  handoff). Undefined in tests without a window. */
  quick?: {
    show: () => void;
    hide: () => void;
    toggle?: () => void;
    expand: (
      text: string,
      attachments?: { id: string; name: string; size: number }[],
      threadId?: string,
      command?: DraftCommand,
      opts?: { keepPanelOpen?: boolean },
    ) => void;
    isVisible: () => boolean;
    shortcutFailed?: () => boolean;
    shortcutFailure?: () => "unavailable" | "unmappable" | null;
    setFilePickerOpen?: (open: boolean) => void;
    resize?: (height: number) => void;
  };
  /** Optional hook to kick deferred post-window startup services early if IPC arrives first. */
  ensurePostWindowServices?: () => void;
  /** F33 local control — absent only in builds without the slice. */
  localControl?: import("./localControl").LocalControlService;
  /** P2-25 Remote MCP — absent only in builds without the slice. */
  remoteMcp?: import("./remoteMcp").RemoteMcpService;
  /** Embedded terminal service — absent only in builds without the slice. */
  terminals?: import("./terminalService").TerminalService;
  /** F26 wallpaper library — absent only in builds without the slice. */
  wallpaper?: import("./wallpaperService").WallpaperService;
  /** Read-only Git service — absent only in builds without the slice. */
  git?: import("./gitService").GitService;
  /** A74 frozen MCPKeyPanel pickPath: the native chooser for a path-kind
   *  catalog field — the renderer says file-or-folder, the path arrives
   *  only from main's dialog (or the main-owned test pick). */
  mcpPickPath?: (dirs: boolean) => Promise<string | null>;
  /**
   * Codex setup surface (P2N): narrow choose/save/clear operations owned
   * by main — payloads are empty, paths arrive only via the native dialog.
   */
  codexSetup?: {
    state(): CodexSetupState;
    choose(): Promise<CodexChooseResult>;
    save(): CodexWriteResult;
    clear(): CodexWriteResult;
  };
  /** P1-05 Codex account picker/sign-in surface. State is read-only across
   *  IPC; mutations stay small account operations owned by main. */
  providerAccounts?: {
    state(provider?: "codex" | "claude"): unknown;
    refresh(provider?: "codex" | "claude"): Promise<unknown>;
    setMode(mode: ProviderAccountSwitchMode, provider?: "codex" | "claude"): unknown;
    select(id: string, provider?: "codex" | "claude"): unknown;
    add(provider?: "codex" | "claude"): Promise<unknown> | unknown;
    import(ids: string[], provider?: "codex" | "claude"): Promise<unknown> | unknown;
    signIn(id: string, provider?: "codex" | "claude"): Promise<unknown>;
    consumeReset(creditId?: string, provider?: "codex" | "claude"): Promise<unknown>;
  };
  /**
   * F05 draft attachments (main-owned picker + library copies). The
   * renderer requests a pick and receives path-free descriptors only.
   */
  attachments?: {
    pick(threadId: string): Promise<{
      attached: { id: string; name: string; size: number }[];
      dropped: number;
      canceled?: boolean;
    }>;
    /** F05 paste/drop — bytes the renderer already holds; no path ever
     *  crosses, so the channel grants no file-read primitive. */
    addBlobs(
      threadId: string,
      files: { name: string; data: Uint8Array }[],
    ): Promise<{ attached: { id: string; name: string; size: number }[]; dropped: number }>;
    /** F05 downloads popover — attach copies of main-resolved paths. */
    addPaths(
      threadId: string,
      paths: string[],
    ): Promise<{ attached: { id: string; name: string; size: number }[]; dropped: number }>;
    /** A80 preview: display bytes for a thread-owned image attachment,
     *  or a plain descriptor — never a path. */
    read(
      threadId: string,
      id: string,
    ):
      | { kind: "image"; dataUrl: string; name: string; size: number }
      | { kind: "file"; name: string; size: number }
      | undefined;
    remove(threadId: string, id: string): void;
  };
  /** F05 @-mention index + downloads popover — absent only in builds
   *  without the slices. The renderer never sees a path. */
  files?: {
    search(threadId: string, query: string, limit?: number): Promise<{ paths: string[] }>;
    /** Quick chat's not-yet-created thread searches the project its
     *  preview belongs to; resolution and availability stay main-owned. */
    searchProject?(projectId: string, query: string, limit?: number): Promise<{ paths: string[] }>;
  };
  downloads?: {
    list(): Promise<import("../shared/types").DownloadItem[]>;
    resolve(id: string): string | null;
    reveal(): Promise<void>;
  };
  /** External-open test seam (owner upgrade-v2234): when set, every
   *  native open is recorded here and never launched. Main-owned; armed
   *  only for unpackaged+env+tmp-test-root launches (index.ts gate). */
  externalLog?: string | undefined;
  /** P0-30 storage measurement/cleanup — absent only in tests without the slice. */
  storage?: import("./storageService").StorageService;
  /** F33 CLI command install surface (frozen ControlCLIInstaller). */
  cli?: {
    status():
      | { state: "absent"; dir: string }
      | { state: "installed"; path: string; target: string; dir: string }
      | { state: "repair"; path: string; target: string; dir: string }
      | { state: "foreign"; path: string; dir: string };
    install(): { state: "installed"; path: string; target: string; dir: string };
    uninstall(): { state: "absent"; dir: string };
  };
  /** P2-89: main-owned Tivano Code endpoint/key store. Endpoint rows are
   *  redacted before crossing IPC; plaintext keys are write-only input. */
  tivanoCode?: import("./tivanoCodeStore").TivanoCodeStore;
}

export function registerIpc(opts: IpcOptions): () => void {
  const { engine, allowedUrl } = opts;

  const guard = (event: IpcMainInvokeEvent): void => {
    const frameUrl = event.senderFrame?.url;
    if (!isTrustedSender(event.sender, frameUrl, allowedUrl))
      throw new ValidationError("untrusted IPC sender");
  };

  const handle = <C extends RequestChannel>(
    channel: C,
    fn: (payload: ReturnType<(typeof requestValidators)[C]>, event: IpcMainInvokeEvent) => unknown,
  ): void => {
    ipcMain.handle(channel, (event, raw: unknown) => {
      guard(event);
      const validate = requestValidators[channel] as (v: unknown) => ReturnType<
        (typeof requestValidators)[C]
      >;
      return fn(validate(raw), event);
    });
  };

  /** Armed seam → record + report true (caller returns early). */
  const openLogged = (r: ExternalOpenRecord): boolean => {
    if (!opts.externalLog) return false;
    recordExternalOpen(opts.externalLog, r);
    return true;
  };

  const artifacts = new ArtifactsService();

  handle("state:get", async () => {
    await engine.whenReady();
    return engine.snapshot();
  });
  handle("app:info", async () => {
    await engine.whenReady();
    return engine.info;
  });
  handle("projects:create", (p) => {
    const project = engine.createProject(p.name);
    // Workspace binding failure must not leave a silently misbound project —
    // report it; the project still exists but sends show WORKSPACE_NOT_CONFIGURED.
    try {
      opts.onProjectCreated?.(project.id);
    } catch {
      /* grant simply won't exist; sendTurn reports the clear error */
    }
    return project;
  });
  handle("projects:open-directory", () => {
    if (!opts.openDirectory)
      throw new Error("directory chooser is not available in this build");
    return opts.openDirectory();
  });
  handle("projects:open-dropped-directories", (p) => {
    if (!opts.openDroppedDirectories)
      throw new Error("dropped-directory opening is not available in this build");
    return opts.openDroppedDirectories(p.items);
  });
  handle("window:focus", () => opts.focusWindow?.());
  handle("window:chrome", (p, event) => opts.setWindowChrome?.(p.scheme, event.sender, p.mode));
  handle("projects:toggle", (p) => engine.toggleProject(p.id, p.expanded));
  handle("projects:set-icon", (p) => engine.setProjectIcon(p.id, p.icon));
  handle("projects:delete", (p) => {
    // Terminal sessions of this project's threads die with it — ids are
    // captured before the threads themselves disappear.
    const threadIds = engine
      .snapshot()
      .threads.filter((t) => t.projectId === p.id)
      .map((t) => t.id);
    const r = engine.deleteProject(p.id);
    artifacts.clearThreads(threadIds);
    opts.terminals?.onThreadsDeleted(threadIds);
    opts.git?.onProjectDeleted(p.id);
    return r;
  });
  // The user-facing create path applies the workspace default (frozen
  // newThread); engine-internal spawns call createThread without it.
  handle("threads:create", (p) =>
    engine.createThread(
      // Frozen newThreadLocation resolved against the freshest settings —
      // "standalone" detaches from the caller's affiliation hint.
      p.locationDefault === true &&
        engine.snapshot().settings.newThreadLocation === "standalone"
        ? null
        : p.projectId,
      p.title,
      {
        workspaceDefault: p.applyWorkspaceDefault !== false,
        newChatDefault: true,
        ...(p.provider !== undefined ? { provider: p.provider } : {}),
      },
    ),
  );
  handle("threads:select", (p) => engine.selectThread(p.id));
  handle("threads:edit-state", (p) => {
    engine.setMessageEditing(p.threadId, p.editing);
  });
  handle("threads:close-helper", (p) => engine.closeHelper(p.id));
  handle("threads:show-helper", (p) => engine.showHelper(p.id));
  handle("threads:revert", (p) => engine.revertTurn(p.threadId, p.turnId));
  handle("threads:revert-preview", (p) => engine.revertPreview(p.threadId, p.turnId));
  handle("threads:resend", (p) => engine.resendTurn(p.threadId, p.turnId, p.text));
  handle("threads:rename", (p) => engine.renameThread(p.id, p.title));
  handle("threads:set-runtime-mode", (p) => engine.setRuntimeMode(p.threadId, p.mode));
  handle("threads:set-pinned", (p) => engine.setThreadPinned(p.threadId, p.pinned));
  handle("threads:set-interaction-mode", (p) =>
    engine.setInteractionMode(p.threadId, p.mode),
  );
  handle("threads:forward", (p) => ({ id: engine.forwardThread(p.threadId).id }));
  handle("threads:branch", (p) => {
    const made = engine.branchThread(p.threadId, p.turnId, p.point);
    return {
      id: made.thread.id,
      ...(made.draft !== undefined ? { draft: made.draft } : {}),
      ...(made.draftAttachments?.length
        ? { draftAttachments: made.draftAttachments }
        : {}),
    };
  });
  handle("threads:compact", (p) => engine.compactThread(p.threadId));
  // F05 frozen recordCommand — the typed `/plan` path records here;
  // `/compact` records inside compactThread itself.
  handle("slash:record", (p) => engine.recordCommand(p.name));
  handle("attachments:pick", (p) => {
    if (!opts.attachments)
      throw new Error("attachments are not available in this build");
    return opts.attachments.pick(p.threadId);
  });
  handle("attachments:add-blob", (p) => {
    if (!opts.attachments)
      throw new Error("attachments are not available in this build");
    return opts.attachments.addBlobs(p.threadId, p.files);
  });
  handle("attachments:read", (p) => {
    if (!opts.attachments) return undefined;
    return opts.attachments.read(p.threadId, p.id) ?? null;
  });
  handle("attachments:remove", (p) => {
    opts.attachments?.remove(p.threadId, p.id);
  });
  handle("mention:search", async (p) => {
    if (!opts.files) return { paths: [] };
    if (p.threadId) return opts.files.search(p.threadId, p.query, p.limit);
    if (p.projectId && opts.files.searchProject)
      return opts.files.searchProject(p.projectId, p.query, p.limit);
    return { paths: [] };
  });
  handle("slash:list", async (p) =>
    engine.loadProviderCommands(p.projectId, p.force === true),
  );
  handle("downloads:list", async () => {
    if (!opts.downloads) return [];
    return opts.downloads.list();
  });
  handle("downloads:attach", async (p) => {
    if (!opts.downloads || !opts.attachments)
      throw new Error("downloads are not available in this build");
    const paths = p.ids
      .map((id) => opts.downloads!.resolve(id))
      .filter((x): x is string => x !== null);
    // Stale/unknown ids shrink to nothing rather than guess a path —
    // an empty resolution attaches nothing and reports it back.
    if (paths.length === 0)
      return { attached: [], dropped: 0, unresolved: p.ids.length };
    const r = await opts.attachments.addPaths(p.threadId, paths);
    return { ...r, unresolved: p.ids.length - paths.length };
  });
  handle("downloads:reveal", async () => {
    if (!opts.downloads) throw new Error("downloads are not available in this build");
    return opts.downloads.reveal();
  });
  const artifactPath = (threadId: string, id: string): string => {
    const path = artifacts.resolve(threadId, id);
    if (path === null) throw new EngineError("this output is no longer available");
    return path;
  };
  handle("artifacts:list", (p) =>
    artifacts.list(p.threadId, {
      directory: engine.threadExecutionDirectory(p.threadId),
      messages: engine.threadMessages(p.threadId),
      turns: engine.listCheckpoints(p.threadId),
      excludePaths: engine.threadAttachmentPaths(p.threadId),
    }),
  );
  handle("artifacts:open", async (p) => {
    const path = artifactPath(p.threadId, p.id);
    if (openLogged({ action: "openPath", target: path })) return;
    const err = await shell.openPath(path);
    if (err) throw new EngineError(err);
  });
  handle("artifacts:reveal", (p) => {
    const path = artifactPath(p.threadId, p.id);
    if (!openLogged({ action: "showItemInFolder", target: path })) shell.showItemInFolder(path);
  });
  handle("threads:reorder", (p) => ({ moved: engine.moveThread(p.id, p.targetId, p.placeAfter) }));
  handle("threads:search", (p) =>
    engine.searchThreads(p.query, p.limit, p.includeArchived === true, p.scopeIDs, p.snippetLimit),
  );
  handle("threads:search-snippet", (p) => ({ snippet: engine.searchThreadSnippet(p.threadId, p.query) }));
  const storage = (): import("./storageService").StorageService => {
    if (!opts.storage) throw new EngineError("storage-unavailable");
    return opts.storage;
  };
  handle("storage:measure", () => storage().measureUsage());
  handle("storage:clean", async (p) => {
    const service = storage();
    let freedBytes = 0;
    const failures: string[] = [];
    for (const path of p.worktreePaths) {
      try {
        const result = await service.removeBuildFiles(path);
        freedBytes += result.freedBytes;
        if (result.skipped > 0) failures.push(`${path}: ${result.skipped} skipped`);
      } catch (error) {
        failures.push(`${path}: ${(error as Error).message}`);
      }
    }
    if (p.diagnostics) freedBytes += (await service.clearDiagnostics()).freedBytes;
    if (p.updates) freedBytes += (await service.clearUpdates()).freedBytes;
    return { freedBytes, failures };
  });
  handle("storage:clean-build", (p) => storage().removeBuildFiles(p.path));
  handle("storage:remove-worktree", (p) => storage().removeUnusedWorktree(p.path));
  handle("storage:clear-runtime", (p) =>
    p.kind === "diagnostics" ? storage().clearDiagnostics() : storage().clearUpdates(),
  );
  handle("storage:review-prompt", async () => ({ prompt: await storage().worktreeReviewPrompt() }));
  handle("storage:start-review", async () => {
    const prompt = await storage().worktreeReviewPrompt();
    const thread = engine.createThread(null);
    engine.announceQuickDraft(prompt, undefined, { threadId: thread.id });
    opts.focusWindow?.();
    return { threadId: thread.id };
  });
  handle("threads:move-affiliation", (p) => {
    const moved = engine.moveThreadToProject(p.id, p.projectId);
    // A moved thread's terminals die with its old affiliation — same
    // ownership rule as deleteThread (frozen applyThreadAffiliation
    // closes them).
    if (moved) opts.terminals?.onThreadsDeleted([p.id]);
    return { moved };
  });
  handle("projects:reorder", (p) => ({ moved: engine.moveProject(p.id, p.targetId, p.placeAfter) }));
  // v2.2.34 quick chat — the send path is a plain new-thread + sendTurn;
  // openApp additionally raises the main window (frozen ⌘↩).
  handle("quick:show", () => opts.quick?.show());
  handle("quick:hide", () => opts.quick?.hide());
  handle("quick:toggle", () => opts.quick?.toggle?.());
  handle("quick:state", () => {
    const shortcutFailed = opts.quick?.shortcutFailed?.() ?? false;
    return {
      visible: opts.quick?.isVisible() ?? false,
      shortcutFailed,
      shortcutFailure:
        opts.quick?.shortcutFailure?.() ?? (shortcutFailed ? "unavailable" : null),
    };
  });
  handle("quick:resize", (p) => opts.quick?.resize?.(p.height));
  handle("quick:picker", (p) => opts.quick?.setFilePickerOpen?.(p.open));
  const quickAffiliationProjectId = (): string | null => {
    // Frozen newThreadPreview/currentAffiliation: standalone mode always
    // detaches; otherwise the selected chat wins. Windows has no persisted
    // lastThreadAffiliation yet, so the newest ordinary unarchived chat is
    // the next fallback before standalone.
    const snap = engine.snapshot();
    if ((snap.settings.newThreadLocation ?? "recent") === "standalone") return null;
    const selected = snap.threads.find((t) => t.id === snap.selectedThreadId);
    if (selected) return selected.projectId ?? null;
    const recent = snap.threads
      .filter((t) => !t.isArchived && !t.parentThreadId && !t.hydraHead)
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
    return recent?.projectId ?? null;
  };
  const quickWorkspacePending = (threadId: string): boolean => {
    const snap = engine.snapshot();
    const thread = snap.threads.find((t) => t.id === threadId);
    return !!(
      thread?.projectId &&
      snap.settings.defaultWorkspaceMode === "worktree" &&
      !thread.worktreeDir
    );
  };
  /** Frozen QuickChatPanel.send workspace handoff: a project chat made
   *  under the worktree default must not run in the main checkout while
   *  its worktree is still being created. The Windows store has no
   *  controlWorkspace phase object, so main observes the real binding and
   *  the creation failure event until the same 120-second deadline. */
  const waitForQuickWorkspace = async (threadId: string): Promise<boolean> => {
    if (!quickWorkspacePending(threadId)) return true;
    return new Promise<boolean>((resolve) => {
      const deadline = Date.now() + 120_000;
      let settled = false;
      let off = () => {};
      let timer: NodeJS.Timeout | undefined;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        off();
        if (timer) clearInterval(timer);
        resolve(ok);
      };
      const check = () => {
        const cur = engine.snapshot().threads.find((t) => t.id === threadId);
        if (!cur) return finish(false);
        if (cur.worktreeDir) return finish(true);
        if (Date.now() >= deadline) return finish(false);
      };
      off = engine.onEvent((e) => {
        if (e.type === "worktree-failed" && e.threadId === threadId) finish(false);
        else if (e.type === "thread-removed" && e.threadId === threadId) finish(false);
        else if (e.type === "thread-updated" && e.thread.id === threadId) check();
      });
      timer = setInterval(check, 100);
      timer.unref?.();
      check();
    });
  };
  const stageQuickDownloads = async (
    threadId: string,
    ids: string[] | undefined,
  ): Promise<{ attached: { id: string; name: string; size: number }[]; failedIds: string[] }> => {
    if (!ids?.length) return { attached: [], failedIds: [] };
    if (!opts.downloads || !opts.attachments)
      throw new Error("downloads are not available in this build");
    const attached: { id: string; name: string; size: number }[] = [];
    const failedIds: string[] = [];
    for (const id of ids) {
      const path = opts.downloads.resolve(id);
      if (path === null) {
        failedIds.push(id);
        continue;
      }
      try {
        const r = await opts.attachments.addPaths(threadId, [path]);
        if (r.attached.length > 0) attached.push(...r.attached);
        else failedIds.push(id);
      } catch {
        failedIds.push(id);
      }
    }
    return { attached, failedIds };
  };

  const quickOutgoingLocal = (threadId: string, text: string, command?: DraftCommand): boolean => {
    const outgoing = serializeOutgoing([], text, command);
    const provider = engine.snapshot().threads.find((thread) => thread.id === threadId)?.provider;
    return (
      outgoing === "/plan" ||
      (outgoing === "/compact" && mainReportedSupportsCompact(engine.snapshot().info, provider))
    );
  };

  const sendQuickOutgoing = (
    threadId: string,
    text: string,
    command?: DraftCommand,
  ): "local" | "sent" | "unsent" => {
    const outgoing = serializeOutgoing([], text, command);
    if (outgoing === "/plan") {
      engine.recordCommand("plan");
      const cur = engine.snapshot().threads.find((t) => t.id === threadId)?.interactionMode;
      engine.setInteractionMode(threadId, cur === "plan" ? "build" : "plan");
      return "local";
    }
    const provider = engine.snapshot().threads.find((thread) => thread.id === threadId)?.provider;
    if (outgoing === "/compact" && mainReportedSupportsCompact(engine.snapshot().info, provider)) {
      void engine.compactThread(threadId).catch(() => undefined);
      return "local";
    }
    const turn = engine.sendTurn(threadId, outgoing);
    const current = engine.snapshot().threads.find((t) => t.id === threadId);
    return current?.messages.some((m) => m.turnId === turn.id && m.role === "user") === true
      ? "sent"
      : "unsent";
  };

  const removeUnstartedQuickThread = (
    threadId: string,
    staged: { id: string; name: string; size: number }[],
    previousThreadId: string | null,
  ): void => {
    const current = engine.snapshot().threads.find((t) => t.id === threadId);
    if (!current || current.turn || current.messages.some((m) => m.role === "user")) return;
    for (const attachment of staged) {
      try {
        opts.attachments?.remove(threadId, attachment.id);
      } catch {}
    }
    try {
      engine.deleteThread(threadId);
      if (previousThreadId && engine.snapshot().threads.some((t) => t.id === previousThreadId))
        engine.selectThread(previousThreadId);
    } catch {}
  };

  const focusQuickUnsentRollback = (threadId: string, preserveQuickPanel: boolean): void => {
    let off: () => void = () => {};
    const timer = setTimeout(() => off(), 130_000);
    timer.unref?.();
    off = engine.onEvent((event) => {
      if (event.type === "thread-removed" && event.threadId === threadId) {
        clearTimeout(timer);
        off();
        return;
      }
      if (event.type !== "turn-unsent" || event.threadId !== threadId) return;
      clearTimeout(timer);
      off();
      if (engine.snapshot().threads.some((t) => t.id === threadId))
        opts.focusWindow?.({ preserveQuickPanel });
    });
  };
  handle("quick:send", async (p) => {
    if (!p.text.trim() && !p.command && !p.attachments?.length && !p.downloadIds?.length)
      throw new EngineError("quick chat is empty");
    // P2-42/P2-43: a preset or plain model picked in Quick chat is part
    // of the new thread's first state, never a later correction racing
    // the automatic default or Last-selection pair.
    const explicitLastSelection = p.model === null && p.pairId === null;
    // Worktree validation can fail synchronously inside createThread before
    // the renderer has been handed the draft. Watch from before creation so
    // that failure is not mistaken for a still-pending preparation.
    let handoffThreadId = "";
    let workspaceFailedBeforeHandoff = false;
    const offEarlyWorkspaceFailure = engine.onEvent((e) => {
      if (
        e.type === "worktree-failed" &&
        (!handoffThreadId || e.threadId === handoffThreadId)
      )
        workspaceFailedBeforeHandoff = true;
    });
    try {
      const previousSelectedThreadId = engine.snapshot().selectedThreadId;
      const thread = engine.createThread(quickAffiliationProjectId(), undefined, {
        workspaceDefault: true,
        newChatDefault: true,
        ...(p.pairId
          ? { presetPairId: p.pairId }
          : p.model || explicitLastSelection
            ? { presetPairId: null }
            : {}),
        ...(p.model ? { quickModelId: p.model } : {}),
      });
      handoffThreadId = thread.id;
      if (p.plan === true) engine.setInteractionMode(thread.id, "plan");
      const workspacePending = quickWorkspacePending(thread.id);
      const workspaceWait = workspacePending
        ? workspaceFailedBeforeHandoff
          ? Promise.resolve(false)
          : waitForQuickWorkspace(thread.id)
        : Promise.resolve(true);
      // Quick chat has no thread while the chips are composed, so the
      // renderer holds only the bytes it picked; once the destination thread
      // exists they enter the same bounded attachment library as paste/drop.
      let staged: { id: string; name: string; size: number }[] = [];
      let downloadStage: Awaited<ReturnType<typeof stageQuickDownloads>>;
      try {
        if (p.attachments?.length) {
          if (!opts.attachments)
            throw new Error("attachments are not available in this build");
          staged = (await opts.attachments.addBlobs(thread.id, p.attachments)).attached;
        }
        downloadStage = await stageQuickDownloads(thread.id, p.downloadIds);
      } catch (err) {
        removeUnstartedQuickThread(thread.id, staged, previousSelectedThreadId);
        throw err;
      }
      staged = [...staged, ...downloadStage.attached];
      const downloadOutcome = {
        failedDownloadIds: downloadStage.failedIds,
        leftOutDownloads: downloadStage.failedIds.length,
      };
      if (
        (p.downloadIds?.length ?? 0) > 0 &&
        !p.text.trim() &&
        !p.command &&
        staged.length === 0
      ) {
        engine.deleteThread(thread.id);
        if (
          previousSelectedThreadId &&
          engine.snapshot().threads.some((t) => t.id === previousSelectedThreadId)
        )
          engine.selectThread(previousSelectedThreadId);
        return { threadId: null, sent: false, ...downloadOutcome };
      }
      if (!workspacePending) {
        let outcome: "local" | "sent" | "unsent";
        try {
          outcome = sendQuickOutgoing(thread.id, p.text, p.command);
        } catch (err) {
          removeUnstartedQuickThread(thread.id, staged, previousSelectedThreadId);
          throw err;
        }
        if (outcome === "sent")
          focusQuickUnsentRollback(thread.id, downloadStage.failedIds.length > 0);
        if (downloadStage.failedIds.length === 0) opts.quick?.hide();
        if (p.openApp || outcome === "unsent")
          opts.focusWindow?.({ preserveQuickPanel: downloadStage.failedIds.length > 0 });
        return { threadId: thread.id, sent: true, ...downloadOutcome };
      }
      // Frozen send hands the draft to the new chat and hides the panel at
      // once. While the worktree is preparing, the full composer owns the
      // untouched-draft check; main only watches for failure so the user is
      // taken to the chat where the draft and error remain visible.
      engine.announceQuickDraft(p.text, staged, {
        threadId: thread.id,
        ...(p.command ? { command: p.command } : {}),
        sendWhenWorktreeReady: !workspaceFailedBeforeHandoff,
      });
      if (!quickOutgoingLocal(thread.id, p.text, p.command))
        focusQuickUnsentRollback(thread.id, downloadStage.failedIds.length > 0);
      if (downloadStage.failedIds.length === 0) opts.quick?.hide();
      if (p.openApp)
        opts.focusWindow?.({ preserveQuickPanel: downloadStage.failedIds.length > 0 });
      void workspaceWait.then((ready) => {
        if (ready) return;
        if (engine.snapshot().threads.some((t) => t.id === thread.id))
          opts.focusWindow?.({ preserveQuickPanel: downloadStage.failedIds.length > 0 });
      });
      return { threadId: thread.id, sent: true, ...downloadOutcome };
    } finally {
      offEarlyWorkspaceFailure();
    }
  });
  handle("quick:expand", async (p) => {
    // Frozen expand starts the full chat the draft belongs to, with the
    // same one-off Quick-chat model choice as a send; the draft event
    // follows the selection event it creates here.
    const explicitLastSelection = p.model === null && p.pairId === null;
    const previousSelectedThreadId = engine.snapshot().selectedThreadId;
    const thread = engine.createThread(quickAffiliationProjectId(), undefined, {
      workspaceDefault: true,
      newChatDefault: true,
      ...(p.pairId
        ? { presetPairId: p.pairId }
        : p.model || explicitLastSelection
          ? { presetPairId: null }
          : {}),
      ...(p.model ? { quickModelId: p.model } : {}),
    });
    if (p.plan === true) engine.setInteractionMode(thread.id, "plan");
    let staged: { id: string; name: string; size: number }[] = [];
    let downloadStage: Awaited<ReturnType<typeof stageQuickDownloads>>;
    try {
      if (p.attachments?.length) {
        if (!opts.attachments)
          throw new Error("attachments are not available in this build");
        staged = (await opts.attachments.addBlobs(thread.id, p.attachments)).attached;
      }
      downloadStage = await stageQuickDownloads(thread.id, p.downloadIds);
    } catch (err) {
      removeUnstartedQuickThread(thread.id, staged, previousSelectedThreadId);
      throw err;
    }
    staged = [...staged, ...downloadStage.attached];
    const downloadOutcome = {
      failedDownloadIds: downloadStage.failedIds,
      leftOutDownloads: downloadStage.failedIds.length,
    };
    if (
      (p.downloadIds?.length ?? 0) > 0 &&
      !p.text.trim() &&
      !p.command &&
      staged.length === 0
    ) {
      engine.deleteThread(thread.id);
      if (
        previousSelectedThreadId &&
        engine.snapshot().threads.some((t) => t.id === previousSelectedThreadId)
      )
        engine.selectThread(previousSelectedThreadId);
      return { threadId: null, sent: false, ...downloadOutcome };
    }
    // Frozen expand never waits for the default worktree: the new full
    // chat comes forward immediately with its draft while preparation
    // continues in the background.
    try {
      opts.quick?.expand(p.text, staged, thread.id, p.command, {
        keepPanelOpen: downloadStage.failedIds.length > 0,
      });
    } catch (err) {
      removeUnstartedQuickThread(thread.id, staged, previousSelectedThreadId);
      throw err;
    }
    return {
      threadId: thread.id,
      sent: true,
      ...downloadOutcome,
    };
  });
  handle("projects:set-shelved", (p) => {
    engine.setProjectShelved(p.id, p.shelved);
    return { ok: true };
  });
  // F15: directory actions are main-owned — the renderer supplies only a
  // thread id; the engine resolves the real path or refuses honestly.
  handle("folder:reveal", async (p) => {
    const dir = engine.threadDirectory(p.threadId);
    if (dir === null)
      throw new EngineError("no working directory — the thread has no available folder");
    if (openLogged({ action: "openPath", target: dir })) return { path: dir };
    const err = await shell.openPath(dir);
    if (err) throw new EngineError(err);
    return { path: dir };
  });
  // A75 frozen "Worktrees · Reveal": opens the app-owned worktree root
  // — the directory is engine-derived, never renderer-supplied.
  handle("worktrees:reveal", async () => {
    const dir = engine.info.worktreesDir;
    mkdirSync(dir, { recursive: true });
    if (openLogged({ action: "openPath", target: dir })) return { path: dir };
    const err = await shell.openPath(dir);
    if (err) throw new EngineError(err);
    return { path: dir };
  });
  handle("folder:copy", (p) => {
    const dir = engine.threadDirectory(p.threadId);
    if (dir === null)
      throw new EngineError("no working directory — the thread has no available folder");
    clipboard.writeText(dir);
    return { path: dir };
  });
  // F15 "Open in": editor discovery and opening are main-owned — ids and
  // display names cross IPC, paths and executables never do.
  handle("openin:editors", () => ({ editors: openIn.installedEditors() }));
  handle("openin:open", (p) => {
    const dir = engine.threadDirectory(p.threadId);
    if (dir === null)
      throw new EngineError("no working directory — the thread has no available folder");
    try {
      // Record mode still resolves the editor honestly — unknown ids
      // fail the same way; only the spawn is skipped.
      const name = opts.externalLog
        ? openIn.editorName(p.editorId)
        : openIn.openWithEditor(dir, p.editorId);
      if (opts.externalLog)
        openLogged({ action: "openWithEditor", target: dir, detail: p.editorId });
      return { path: dir, editor: name };
    } catch (err) {
      throw new EngineError(err instanceof Error ? err.message : String(err));
    }
  });
  // Frozen sidebar reveal — showItemInFolder selects the item in its
  // parent manager (distinct from folder:reveal, which opens the folder
  // itself like the frozen menu's "Finder" item).
  handle("openin:reveal", (p) => {
    let path: string | null = null;
    if (p.projectId !== undefined) {
      path = engine.projectDirectory(p.projectId);
    } else if (p.threadId !== undefined) {
      path = engine.threadWorktreePath(p.threadId);
    } else {
      throw new EngineError("reveal needs a threadId or projectId");
    }
    if (path === null || !existsSync(path))
      throw new EngineError("the folder is unavailable — nothing to reveal");
    if (!openLogged({ action: "showItemInFolder", target: path }))
      shell.showItemInFolder(path);
    return { path };
  });
  handle("threads:archive", (p) => engine.archiveThread(p.id));
  handle("threads:unarchive", (p) => engine.unarchiveThread(p.id));
  handle("threads:delete", (p) => {
    const deleted = engine.deleteThread(p.id, { removeWorktree: p.removeWorktree === true });
    artifacts.clearThreads(deleted);
    opts.terminals?.onThreadsDeleted(deleted);
  });
  handle("threads:delete-archived", (p) => {
    const deleted = engine.deleteArchivedThreads(p.ids);
    artifacts.clearThreads(deleted);
    if (deleted.length) opts.terminals?.onThreadsDeleted(deleted);
    return { deleted };
  });
  handle("turns:send", (p) => engine.sendTurn(p.threadId, p.text));
  handle("turns:cancel", (p) => engine.cancelTurn(p.threadId));
  handle("turns:continue", (p) => engine.continueTurn(p.threadId));
  handle("threads:predict-next", (p) => engine.predictNextPrompt(p.threadId, p.turnId));
  handle("threads:warm-cue", (p) => {
    engine.warmThreadCue(p.threadId);
  });
  handle("threads:refresh-cue", (p) => engine.refreshThreadCue(p.threadId));
  handle("hydra:stop", (p) => engine.stopHydraHead(p.threadId));
  handle("hydra:continue", (p) => engine.continueHydraHead(p.threadId));
  handle("hydra:clear-finished", (p) => engine.clearFinishedHydraHeads(p.threadId));
  handle("hydra:confirm-casting", (p) =>
    engine.confirmChimeraCasting(p.threadId, p.picks),
  );
  handle("threads:set-hydra", (p) => engine.setThreadHydra(p.threadId, p.enabled));
  handle("threads:set-subagent-mode", (p) =>
    engine.setSubagentMode(p.threadId, p.mode),
  );
  handle("approvals:resolve", (p) =>
    engine.resolveApproval(p.threadId, p.approvalId, p.optionId),
  );
  handle("questions:answer", (p) =>
    engine.answerQuestion(p.threadId, p.providerKey, p.answers, p.written ?? {}),
  );
  handle("settings:set", (p) => setSettingsWithValidatedTextGeneration(engine, p));
  // F33: status read + retry for the Settings surface. Both await any
  // in-flight bind/stop so the response always reflects the settled
  // socket/pipe state — never an optimistic flag.
  handle("control:status", async () => {
    opts.ensurePostWindowServices?.();
    await opts.localControl?.whenSettled();
    if (opts.localControl) return opts.localControl.status();
    const s = engine.snapshot().settings;
    return {
      enabled: s.externalControlEnabled === true,
      listening: false,
      failure: null,
    };
  });
  handle("control:retry", async () => {
    opts.ensurePostWindowServices?.();
    await opts.localControl?.refreshListening();
    if (opts.localControl) return opts.localControl.status();
    const s = engine.snapshot().settings;
    return {
      enabled: s.externalControlEnabled === true,
      listening: false,
      failure: null,
    };
  });
  handle("remoteMcp:status", async () => {
    opts.ensurePostWindowServices?.();
    await opts.remoteMcp?.whenSettled();
    return opts.remoteMcp?.status() ?? null;
  });
  handle("remoteMcp:retry", async () => {
    opts.ensurePostWindowServices?.();
    return (await opts.remoteMcp?.retry()) ?? null;
  });
  handle("remoteMcp:decide", async (p) => {
    opts.ensurePostWindowServices?.();
    await opts.remoteMcp?.whenSettled();
    return opts.remoteMcp?.decide(p.id, p.decision) ?? null;
  });
  handle("remoteMcp:revoke", async (p) => {
    opts.ensurePostWindowServices?.();
    await opts.remoteMcp?.whenSettled();
    return opts.remoteMcp?.revoke(p.id) ?? null;
  });
  handle("remoteMcp:revoke-all", async () => {
    opts.ensurePostWindowServices?.();
    await opts.remoteMcp?.whenSettled();
    return opts.remoteMcp?.revokeAll() ?? null;
  });
  // F33 frozen CLIInstallationSettings — install/uninstall on request
  // only; never enables local control; conflict refuses rather than
  // replacing a foreign command. The receipt lands in settings.
  handle("cli:status", () => opts.cli?.status() ?? { state: "unavailable" });
  handle("cli:install", () => {
    if (!opts.cli) return { state: "unavailable" };
    const r = opts.cli.install();
    if (r.state === "installed") engine.setSettings({ cliInstallationTarget: r.target });
    return r;
  });
  handle("cli:uninstall", () => {
    if (!opts.cli) return { state: "unavailable" };
    const r = opts.cli.uninstall();
    if (r.state === "absent") engine.setSettings({ cliInstallationTarget: null });
    return r;
  });
  handle("links:resolve-local", (p) => {
    let base: string | null = null;
    if (p.threadId) {
      try {
        base = engine.threadExecutionDirectory(p.threadId);
      } catch {
        base = null;
      }
    }
    return resolveMarkdownLinkTarget(p.url, base ?? undefined, (path) => {
      try {
        const st = statSync(path);
        return st.isDirectory() ? "dir" : "file";
      } catch {
        return "none";
      }
    });
  });

  handle("links:open-external", async (p) => {
    if (/^mailto:[^\s<>]+@[^\s<>]+$/i.test(p.url)) {
      await shell.openExternal(p.url);
      return;
    }
    // P2-31 (frozen MarkdownLinkOpener.open): the clicked URL resolves
    // against the owning chat's working directory — an existing local
    // path opens in its default app, a web URL in the browser, and a
    // path that names nothing just beeps.
    // A deleted or unknown threadId must not surface an engine error —
    // absolute and web links still resolve baseless, and a relative
    // name just beeps like a missing path.
    let base: string | null = null;
    if (p.threadId) {
      try {
        base = engine.threadExecutionDirectory(p.threadId);
      } catch {
        base = null;
      }
    }
    const target = resolveMarkdownLinkTarget(p.url, base ?? undefined, (path) => {
      try {
        const st = statSync(path);
        return st.isDirectory() ? "dir" : "file";
      } catch {
        return "none";
      }
    });
    if (target.kind === "missing") {
      shell.beep();
      return;
    }
    if (target.kind === "file") {
      // A source/script/unknown file never reaches ShellExecute's open
      // verb: Windows associations can execute it. Explorer's reveal
      // route is passive and still takes the user to the target.
      if (target.openMode === "reveal") {
        if (openLogged({ action: "showItemInFolder", target: target.path })) return;
        shell.showItemInFolder(target.path);
        return;
      }
      if (openLogged({ action: "openPath", target: target.path })) return;
      const failed = await shell.openPath(target.path);
      // The quiet failure: an unreadable file beeps like a missing one
      // (frozen never reports an error dialog either way).
      if (failed !== "") shell.beep();
      return;
    }
    // A resolved target that is neither a local path nor an http(s) URL
    // (a missing bare name like `Foo.ts:12` lands here as kind "web")
    // gets the same quiet beep as a missing file — frozen reports no
    // error dialog, and a thrown ValidationError would raise the global
    // banner instead.
    if (!isHttpUrl(target.url)) {
      shell.beep();
      return;
    }
    // Test seams (main-owned env, never renderer input): the unified
    // external-open recorder first, then the legacy URL line log — E2E
    // asserts the requested URL either way without a real browser.
    if (openLogged({ action: "openExternal", target: target.url })) return;
    const log = process.env.TIVANO_TEST_OPEN_LOG;
    if (log) {
      appendFileSync(log, target.url + "\n");
      return;
    }
    await shell.openExternal(target.url);
  });

  const terminals = () => {
    if (!opts.terminals) throw new ValidationError("terminal support is not available");
    return opts.terminals;
  };
  handle("terminals:list", (p) => terminals().list(p.threadId));
  handle("terminals:create", (p) => terminals().create(p.threadId, p.cols, p.rows));
  handle("terminals:select", (p) => terminals().select(p.terminalId));
  handle("terminals:input", (p) =>
    terminals().input(p.terminalId, p.incarnation, p.data),
  );
  handle("terminals:resize", (p) => terminals().resize(p.terminalId, p.incarnation, p.cols, p.rows));
  handle("terminals:close", (p) => terminals().close(p.terminalId));
  handle("terminals:restart", (p) => terminals().restart(p.terminalId));
  handle("terminals:ack", (p) => terminals().ack(p.terminalId, p.incarnation, p.seq));

  const git = () => {
    if (!opts.git) throw new ValidationError("git support is not available");
    return opts.git;
  };
  const gitScope = <P extends { projectId: string; threadId?: string | undefined }>(p: P) => {
    if (p.threadId === undefined) return { projectId: p.projectId, cwd: undefined, threadId: undefined };
    const ctx = engine.threadGitContext(p.threadId);
    if (!ctx || ctx.projectId !== p.projectId) return null;
    // Git state belongs to the execution directory, not to the chat object:
    // a project-folder thread shares the project checkout's long-standing
    // scope, while only an isolated worktree/copy needs a thread key.
    const project = engine.snapshot().projects.find((candidate) => candidate.id === ctx.projectId);
    const projectScoped = project?.directory !== undefined && sameDirectoryPath(project.directory, ctx.cwd);
    return {
      projectId: ctx.projectId,
      cwd: projectScoped ? undefined : ctx.cwd,
      threadId: projectScoped ? undefined : p.threadId,
    };
  };
  const unavailableSnapshot = (projectId: string, threadId?: string) => ({
    snapshotId: "",
    projectId,
    ...(threadId !== undefined ? { threadId } : {}),
    capturedAt: 0,
    kind: "unavailable" as const,
    entries: [],
    limitations: [],
    reason: "no-directory",
  });
  handle("git:overview", (p) => {
    const scope = gitScope(p);
    if (!scope) return unavailableSnapshot(p.projectId, p.threadId);
    return git().overview(scope.projectId, scope.threadId);
  });
  handle("git:refresh", (p) => {
    const scope = gitScope(p);
    if (!scope) return unavailableSnapshot(p.projectId, p.threadId);
    return git().refresh(scope.projectId, scope.cwd, scope.threadId);
  });
  handle("git:diff", (p) => {
    const scope = gitScope(p);
    if (!scope)
      return {
        snapshotId: p.snapshotId,
        entryId: p.entryId,
        side: p.side,
        kind: "unavailable" as const,
        reason: "no-directory",
      };
    return git().diff(scope.projectId, p.snapshotId, p.entryId, p.side, scope.cwd, scope.threadId);
  });
  handle("git:working-changes", (p) => {
    const scope = gitScope(p);
    if (!scope) return { kind: "unavailable", reason: "no-directory" };
    return git().workingChanges(scope.projectId, scope.cwd);
  });
  handle("git:commit", (p) => {
    const scope = gitScope(p);
    if (!scope) return { kind: "unavailable", reason: "no-directory" };
    return git().commit(scope.projectId, p.message, p.pushAfter, scope.cwd);
  });
  handle("git:push", (p) => {
    const scope = gitScope(p);
    if (!scope) return { kind: "unavailable", reason: "no-directory" };
    return git().push(scope.projectId, scope.cwd);
  });
  handle("git:create-pull-request", (p) => {
    const scope = gitScope(p);
    if (!scope) return { kind: "unavailable", reason: "no-directory" };
    return git().createPullRequest(scope.projectId, scope.cwd);
  });
  // F11 branch menu — engine resolves the thread's execution directory;
  // these names only ever reach git after the frozen checks.
  handle("git:branches", (p) => engine.threadBranches(p.threadId));
  handle("git:switch-branch", (p) =>
    engine.switchThreadBranch(p.threadId, p.name, p.confirmedProjectSwitch === true),
  );
  handle("git:create-branch", (p) =>
    engine.createThreadBranch(p.threadId, p.name, p.confirmedProjectSwitch === true),
  );
  handle("git:rename-branch", (p) =>
    engine.renameThreadBranch(p.threadId, p.name, p.confirmedPushed === true));
  // F13: generation needs the live patch — fetched here so the engine
  // never talks to Git directly, then handed to the provider capability.
  handle("git:commit-message", async (p) => {
    const scope = gitScope(p);
    if (!scope) return { kind: "unavailable", reason: "no-directory" };
    const changes = await git().workingChanges(scope.projectId, scope.cwd);
    if (changes.kind !== "ok") return { kind: "unavailable", reason: changes.reason };
    return engine.commitMessageFor(changes.summary, changes.patch, scope.projectId, scope.cwd);
  });

  // Checkpoint ledger + non-mutating preview. Thread/turn identity only —
  // a request can never name a checkpoint, a root or a path (P2L).
  handle("checkpoints:list", (p) => engine.listCheckpoints(p.threadId));
  handle("checkpoints:preview", (p) => engine.previewCheckpoint(p.threadId, p.turnId));
  handle("checkpoints:restore", (p) => engine.restoreCheckpoint(p.threadId, p.turnId));
  handle("checkpoints:diff", (p) => engine.checkpointDiff(p.threadId, p.turnId, p.path));
  handle("checkpoints:turn-changes", (p) => engine.turnChangeSummary(p.threadId, p.turnId));
  handle("checkpoints:changes", (p) => engine.threadChanges(p.threadId));
  handle("checkpoints:changes-diff", (p) => engine.threadChangeDiff(p.threadId, p.path));
  handle("threads:create-worktree", (p) => engine.createThreadWorktree(p.threadId, p.branch));
  handle("threads:remove-worktree", (p) => engine.removeThreadWorktree(p.threadId));
  // F12 project scripts — set replaces the list wholesale; run resolves
  // the persisted command and opens a script terminal in the thread's
  // execution directory (worktree-aware, sterile shell).
  handle("projects:scripts:set", (p) => engine.setProjectScripts(p.projectId, p.scripts));
  handle("scripts:run", (p) => engine.runProjectScript(p.threadId, p.scriptId));

  // Codex setup (P2N): empty payloads — the only path source is main's
  // native dialog result; choose/save/clear never accept a value.
  const codexSetup = () => {
    if (!opts.codexSetup) throw new ValidationError("codex setup is not available");
    return opts.codexSetup;
  };
  handle("codex:setup-state", () => codexSetup().state());
  handle("codex:choose", () => codexSetup().choose());
  handle("codex:save", () => codexSetup().save());
  handle("codex:clear", () => codexSetup().clear());

  // P1-05 Codex accounts: opaque ids only. Home paths, auth files, CLI argv
  // and environment never leave main through this surface.
  const providerAccounts = () => {
    if (!opts.providerAccounts) throw new ValidationError("provider accounts are not available");
    return opts.providerAccounts;
  };
  handle("providerAccounts:state", (p) => providerAccounts().state(p.provider));
  handle("providerAccounts:refresh", (p) => providerAccounts().refresh(p.provider));
  handle("providerAccounts:set-mode", (p) => providerAccounts().setMode(p.mode, p.provider));
  handle("providerAccounts:select", (p) => providerAccounts().select(p.id, p.provider));
  handle("providerAccounts:add", (p) => providerAccounts().add(p.provider));
  handle("providerAccounts:import", (p) => providerAccounts().import(p.ids, p.provider));
  handle("providerAccounts:sign-in", (p) => providerAccounts().signIn(p.id, p.provider));
  handle("providerAccounts:consume-reset", (p) => providerAccounts().consumeReset(p.creditId, p.provider));

  // P2-89 Tivano Code endpoint management. The returned state is redacted;
  // key material never leaves main. Renderer edits cannot point tools or
  // processes anywhere because endpoints are consumed only as HTTPS model
  // endpoints by the provider adapter.
  const tivanoCode = () => {
    if (!opts.tivanoCode) throw new ValidationError("Tivano Code settings are not available");
    return opts.tivanoCode;
  };
  handle("tivanoCode:state", () => tivanoCode().state());
  handle("tivanoCode:upsert-endpoint", (p) => {
    // exactOptionalPropertyTypes: validators carry optional keys as undefined;
    // the store's durable shape uses absent keys instead. JSON round-tripping
    // this already structurally validated DTO drops only those undefineds.
    const stored = tivanoCode().upsert(JSON.parse(JSON.stringify(p.endpoint)) as import("../shared/tivanoCode").TivanoCodeEndpoint);
    const pub = tivanoCode().publicList().find((endpoint) => endpoint.id === stored.id);
    return { endpoint: pub ?? null };
  });
  handle("tivanoCode:remove-endpoint", (p) => ({ removed: tivanoCode().remove(p.id) }));
  handle("tivanoCode:discover-models", async (p) => {
    const endpoint = tivanoCode().get(p.id);
    if (!endpoint) throw new ValidationError("unknown Tivano Code endpoint");
    const key = tivanoCode().resolveKey(endpoint);
    if (key === null) throw new ValidationError("API key is not configured for this endpoint");
    const discovered = await listTivanoCodeModels(endpoint, key);
    endpoint.models = mergeDiscoveredTivanoCodeModels(endpoint, discovered);
    const stored = tivanoCode().upsert(endpoint);
    const pub = tivanoCode().publicList().find((row) => row.id === stored.id);
    return { endpoint: pub ?? null, discoveredCount: discovered.length };
  });
  handle("tivanoCode:set-key", (p) => {
    tivanoCode().setKey(p.id, p.key);
    return { configured: true };
  });
  handle("tivanoCode:clear-key", (p) => {
    tivanoCode().clearKey(p.id);
    return { configured: false };
  });

  // Per-thread model/effort overrides (F17). The catalog read names only a
  // bounded provider identity — provider-owned state only; set-model resolves
  // ids from the caller but never guesses usability.
  handle("models:list", (p) => engine.codexModels(p.provider));
  // F18: real stdio probe — spawns the configured command, MCP
  // initialize + tools/list, child always killed before returning.
  handle("mcp:probe", (p) => probeMcpServer(p));
  handle("mcp:pick", async (p) => {
    if (!opts.mcpPickPath) return { path: null };
    return { path: await opts.mcpPickPath(p.dirs) };
  });

  // F26 wallpaper — the file slot is main-owned: choose/install lands a
  // library file, remove clears it; `wallpaper:data` reads an installed
  // basename back for display (regex-guarded in the service).
  handle("wallpaper:choose", async () => {
    if (!opts.wallpaper) return { status: "error", reason: "unavailable" };
    const r = await opts.wallpaper.chooseAndInstall(engine.snapshot().settings.wallpaper?.file);
    if (r.status === "installed") engine.setWallpaperFile(r.file);
    return r;
  });
  handle("wallpaper:install", (p) => {
    if (!opts.wallpaper) return { status: "error", reason: "unavailable" };
    const r = opts.wallpaper.installBytes(
      p.name,
      p.data,
      engine.snapshot().settings.wallpaper?.file,
    );
    if (r.status === "installed") engine.setWallpaperFile(r.file);
    return r;
  });
  handle("wallpaper:remove", () => {
    opts.wallpaper?.remove(engine.snapshot().settings.wallpaper?.file);
    engine.clearWallpaper();
  });
  handle("wallpaper:softness", (p) => engine.setWallpaperSoftness(p.softness));
  handle("wallpaper:data", (p) => {
    const bytes = opts.wallpaper?.read(p.file);
    if (!bytes) return null;
    const ext = p.file.slice(p.file.lastIndexOf(".") + 1);
    const mime =
      ext === "png" ? "image/png" :
      ext === "gif" ? "image/gif" :
      ext === "webp" ? "image/webp" :
      ext === "bmp" ? "image/bmp" : "image/jpeg";
    return { dataUrl: `data:${mime};base64,${Buffer.from(bytes).toString("base64")}` };
  });
  handle("hydra:catalog", () => engine.hydraCatalog());
  handle("chimera:start-role-analysis", () => engine.startChimeraRoleAnalysis());
  handle("chimera:apply-role-proposal", (p) => engine.applyChimeraRoleProposal(p.items));
  handle("threads:set-model", (p) =>
    engine.setThreadModel(
      p.threadId,
      p.model,
      p.effort,
      p.fastTier,
      p.hydraPairId,
      true,
      p.provider,
    ),
  );
  handle("followUps:enqueue", (p) =>
    engine.enqueueFollowUp(p.threadId, p.text, {
      front: p.front === true,
    }),
  );
  handle("followUps:remove", (p) => engine.removeFollowUp(p.threadId, p.id));
  handle("followUps:update", (p) => engine.updateFollowUp(p.threadId, p.id, p.text));
  handle("followUps:move", (p) => engine.moveFollowUp(p.threadId, p.id, p.targetId, p.after));
  handle("followUps:bundle", (p) => engine.bundleFollowUp(p.threadId, p.id, p.ontoId));
  handle("followUps:unbundle", (p) => engine.unbundleFollowUp(p.threadId, p.id));
  handle("followUps:send-now", (p) => engine.sendFollowUpNow(p.threadId, p.id));
  handle("followUps:interrupt-send", (p) => engine.interruptAndSend(p.threadId, p.text));
  // F20 usage-limit wait controls — thread identity only.
  handle("limit:cancel", (p) => engine.cancelLimitWait(p.threadId));
  handle("limit:handoff", (p) => engine.handoffLimit(p.threadId));
  // F13 detection slice — empty payload; presence + --version only.
  handle("forge:probe", () => engine.probeForgeClis());

  const detach = engine.onEvent(opts.broadcast);
  return () => {
    detach();
    for (const c of Object.keys(requestValidators)) ipcMain.removeHandler(c);
  };
}

export function forwardEvents(contents: WebContents): (e: AppEvent) => void {
  return (e) => {
    if (!contents.isDestroyed()) contents.send(EVENT_CHANNEL, e);
  };
}
