// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-10-30.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// F33 local control — bounded port of the frozen AppControlService +
// ControlSocket contract (docs/local-control.md). This slice implements:
// P1-52 draftAppend translates v3.4.0 Tivano/App/Control/AppControlService+Draft.swift.
//   - same-account Unix socket under <dataRoot>/control/ (0700 dir,
//     0600 socket, stale-socket unlink, owned unlink on stop) or a
//     deterministic Windows named pipe \\.\pipe\tivano-control-<hash>
//     (bounded: Node net uses the default Windows pipe DACL)
//   - 4-byte big-endian length-prefixed frames (maxFrame 1 MiB,
//     maxRequest 128 KiB — frozen LocalControl)
//   - hello → welcome handshake with version/edition/instance checks
//   - read commands: info providers projects threads thread history
//   - write commands: create submit interrupt settingsSet (+ operation
//     ticket query) with the frozen ticket ledger: SHA-256 dedupe,
//     same-ticket different-payload = conflict, first delivery older
//     than 30 s = unknown, ≤16 pending, ≤256 receipts (1 h retention)
//   - refusal surface: approval/question answers, login, permissions and
//     unknown commands are `invalidRequest`/`permission` — the command
//     set simply does not contain them (frozen: clients can observe
//     waiting but never approve/answer/login/grant)
// Bounded honestly: workspace=local only (worktree CLI needs the
// completion-observed path — interactive-terminal setup has no observed
// boundary, so worktree is `unsupported`); continuation accepts
// automatic|providerSession (fresh only on unsent threads; transcript
// needs a native-API provider we do not have); settings writable keys
// are the ones that exist in this build (textGeneration, showsSkylight).

import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, rmSync, unlinkSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { extname, join, posix, win32 } from "node:path";
import type { Engine } from "./engine";
import { PROVIDER_KINDS, type AttachmentRef, type ChatThread, type LocalControlStatus, type ProviderKind } from "../shared/types";
import { mainT } from "./mainStrings";
import { hydraPairForProvider, type HydraPair } from "../shared/hydra";
import { resolveWeatherWindowMode } from "../shared/skylight";
import { setSettingsWithValidatedTextGeneration } from "./textGenerationSettings";
import { AttachmentService } from "./attachmentService";

/** IPC endpoint for a dataRoot: POSIX AF_UNIX socket at
 *  `<dataRoot>/control/control.sock` or deterministic Windows Named Pipe
 *  `\\.\pipe\tivano-control-<hash>` (Node net.Server on win32 binds
 *  Named Pipes rather than filesystem AF_UNIX sockets; bounded: uses
 *  Node's default pipe DACL without a custom ACL or peer check). */
export function localControlEndpoint(
  dataRoot: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    const normalized = win32.resolve(dataRoot).replace(/[\\/]+$/, "").toLowerCase();
    const digest = createHash("sha256").update(normalized).digest("hex").slice(0, 32);
    return `\\\\.\\pipe\\tivano-control-${digest}`;
  }
  return platform === process.platform
    ? join(dataRoot, "control", "control.sock")
    : posix.join(dataRoot, "control", "control.sock");
}

const VERSION = 1;
const MAX_FRAME = 1_048_576;
const MAX_REQUEST = 131_072;
const MAX_TEXT = 65_536;
const MAX_DRAFT_ATTACHMENTS = 8;
const MAX_DRAFT_IMAGE_BYTES = 26_214_400;
const MAX_DRAFT_VIDEO_BYTES = 52_428_800;
const MAX_CONNECTIONS = 8;
const MAX_PENDING_OPS = 16;
const MAX_RECEIPTS = 256;
const FIRST_DELIVERY_MS = 30_000;
const RETENTION_MS = 3_600_000;
const METHODS = [
  "info", "providers", "projects", "threads", "thread", "history",
  "create", "submit", "interrupt", "operation", "settingsGet", "settingsSet",
  "draftAppend",
] as const;

// Windows has no UniformTypeIdentifiers database. The frozen public.image
// surface maps to the raster/vector image extensions Chromium and Windows
// applications interchange; public.movie stays the frozen mp4/mov/m4v set.
const DRAFT_IMAGE_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "bmp", "webp", "avif", "tif", "tiff", "heic", "heif", "ico", "svg",
]);
const DRAFT_VIDEO_EXTENSIONS = new Set(["mp4", "mov", "m4v"]);

type FailCode =
  | "disabled" | "unavailable" | "permission" | "protocolMismatch"
  | "editionMismatch" | "instanceMismatch" | "invalidRequest" | "bounds"
  | "busy" | "notFound" | "missingProject" | "unsupported" | "archived"
  | "workspacePreparing" | "workspaceFailed" | "directoryUnavailable"
  | "persistence" | "conflict" | "continuationUnavailable" | "shutdown"
  | "corruptHistory" | "cursorInvalid" | "providerFailure" | "internalError";

export type ControlSource = "local" | "remote";

export class ControlFailure extends Error {
  constructor(
    readonly code: FailCode,
    readonly detail?: string,
  ) {
    super(code);
  }
}
function fail(code: FailCode, detail?: string): never {
  throw new ControlFailure(code, detail);
}

interface Ticket {
  instance: string;
  id: string;
  issuedAtMs: number;
}
const ticketString = (t: Ticket) => `${t.instance}/${t.id}/${t.issuedAtMs}`;
function parseTicket(s: unknown): Ticket {
  if (typeof s !== "string") fail("invalidRequest");
  const parts = s.split("/");
  const ms = Number(parts[2]);
  if (parts.length !== 3 || !/^[0-9a-f-]{36}$/i.test(parts[0] ?? "") ||
      !/^[0-9a-f-]{36}$/i.test(parts[1] ?? "") || !Number.isInteger(ms) || ms <= 0)
    fail("invalidRequest");
  // UUID text is case-insensitive on the wire; the ledger canonicalizes it
  // exactly as a Swift UUID value would.
  return { instance: parts[0]!.toLowerCase(), id: parts[1]!.toLowerCase(), issuedAtMs: ms };
}

/** P1-52 also accepts the frozen Swift Codable ticket object used by
 *  companion apps. The CLI's compact string form stays supported for the
 *  Windows command surface; both normalize to one ledger identity. */
function parseTicketValue(value: unknown): Ticket {
  if (typeof value === "string") return parseTicket(value);
  if (typeof value !== "object" || value === null || Array.isArray(value))
    fail("invalidRequest");
  const rec = value as Record<string, unknown>;
  const ms = rec["issuedAtMilliseconds"];
  if (!isUuid(rec["instance"]) || !isUuid(rec["id"]) ||
      typeof ms !== "number" || !Number.isInteger(ms) || ms <= 0)
    fail("invalidRequest");
  return {
    instance: (rec["instance"] as string).toLowerCase(),
    id: (rec["id"] as string).toLowerCase(),
    issuedAtMs: ms,
  };
}

type OpState =
  | "accepted" | "preparing" | "ready" | "started" | "waiting"
  | "ended" | "failed" | "unknown";

interface Operation {
  ticket: Ticket;
  state: OpState;
  payloadHash: string;
  threadId?: string;
  turnId?: string;
  turnStatus?: string;
  error?: { code: string; detail?: string };
  stopEvidence?: string;
  updatedAt: number;
  expiresAt?: number;
  unsubscribe?: () => void;
}

/** Canonical JSON object keys mirror Swift's sorted-key Codable hash input:
 *  reordering fields in a replay does not mint a different payload. */
const canonicalJson = (v: unknown): string | undefined => {
  if (v === undefined) return undefined;
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v))
    return "[" + v.map((x) => canonicalJson(x) ?? "null").join(",") + "]";
  const parts = Object.keys(v as Record<string, unknown>)
    .sort()
    .map((key) => {
      const value = canonicalJson((v as Record<string, unknown>)[key]);
      return value === undefined ? undefined : JSON.stringify(key) + ":" + value;
    })
    .filter((x): x is string => x !== undefined);
  return "{" + parts.join(",") + "}";
};
const hashPayload = (v: unknown) =>
  createHash("sha256").update(canonicalJson(v) ?? "null").digest("hex");

const isUuid = (s: unknown): s is string =>
  typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

/** One app's local-control endpoint. The pipe/socket is bound while the
 *  library is loaded because draftAppend and the agent bridge are switch-
 *  exempt; all other commands enforce externalControlEnabled per request. */
export class LocalControlService {
  readonly instance = randomUUID();
  readonly endpoint: string;
  private server: Server | undefined;
  private conns = new Set<Socket>();
  private active = 0;
  private ops = new Map<string, Operation>();
  private readonly dir: string;
  private readonly sockPath: string;
  private readonly isNamedPipe: boolean;
  private remoteListeningCheck?: () => boolean;
  private draftActivation: (() => void) | undefined;
  private readonly attachments: AttachmentService;
  private queue: Promise<void> = Promise.resolve();
  private disposed = false;
  listening = false;
  listenFailure: string | undefined;

  constructor(
    private readonly engine: Engine,
    dataRoot: string,
    private readonly edition: string = "dev",
    private readonly onChanged?: (status: LocalControlStatus) => void,
  ) {
    this.dir = join(dataRoot, "control");
    this.sockPath = localControlEndpoint(dataRoot);
    this.endpoint = this.sockPath;
    this.attachments = new AttachmentService({
      attachmentsRoot: join(dataRoot, "attachments"),
      showOpenDialog: () => Promise.resolve({ canceled: true, filePaths: [] }),
      add: (threadId, files) => engine.addAttachments(threadId, files),
      remove: (threadId, id) => engine.removeAttachment(threadId, id),
      resolve: (threadId, id) => engine.attachmentDescriptor(threadId, id),
    });
    this.isNamedPipe =
      this.sockPath.startsWith("\\\\.\\pipe\\") ||
      this.sockPath.startsWith("\\\\?\\pipe\\");
  }

  /** Main-window activation hook injected by the app shell. Tests can
   *  observe it without constructing an Electron BrowserWindow. */
  setDraftActivationHandler(fn: (() => void) | undefined): void {
    this.draftActivation = fn;
  }

  setRemoteListeningCheck(check: () => boolean): void {
    this.remoteListeningCheck = check;
  }

  status(): LocalControlStatus {
    const s = this.engine.snapshot().settings;
    return {
      enabled: s.externalControlEnabled === true,
      listening: this.listening,
      failure: this.listenFailure ?? null,
    };
  }

  private notifyChanged(): void {
    this.onChanged?.(this.status());
  }

  whenSettled(): Promise<void> {
    return this.queue.then(
      () => {},
      () => {},
    );
  }

  /** Frozen refreshListening — the endpoint listens whenever the library
   *  is loaded because draftAppend and the agent bridge are switch-exempt.
   *  The Settings gate is enforced per request instead of by binding and
   *  unbinding the pipe; only a real bind retry rewrites listenFailure. */
  refreshListening(): Promise<void> {
    const run = async () => {
      if (this.disposed) return;
      if (this.server && this.listening) return;
      if (this.server) {
        await this.stopAsync();
      }
      await this.start();
    };
    const next = this.queue.then(run, run);
    this.queue = next;
    return next;
  }

  private start(): Promise<void> {
    return new Promise<void>((resolve) => {
      let server: Server;
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      try {
        if (!this.isNamedPipe) {
          mkdirSync(this.dir, { recursive: true, mode: 0o700 });
          chmodSync(this.dir, 0o700);
          // Stale socket from a dead instance is unlinked; a live one would
          // have refused the bind anyway.
          if (existsSync(this.sockPath)) unlinkSync(this.sockPath);
        }
        server = createServer({ allowHalfOpen: false }, (c) => this.accept(c));
      } catch (e) {
        this.server = undefined;
        this.listening = false;
        this.listenFailure = (e as Error).message;
        this.notifyChanged();
        finish();
        return;
      }

      this.server = server;
      this.listening = false;
      this.listenFailure = undefined;

      server.on("error", (e: Error) => {
        if (this.server === server) {
          this.server = undefined;
          this.listening = false;
          this.listenFailure = e.message;
          this.notifyChanged();
        }
        try {
          server.close();
        } catch {
          /* ignore close error on failed server */
        }
        finish();
      });

      server.on("close", () => {
        if (this.server === server) {
          this.server = undefined;
          this.listening = false;
          this.notifyChanged();
        }
        finish();
      });

      const listenOpts = this.isNamedPipe
        ? { path: this.sockPath, exclusive: true }
        : { path: this.sockPath };

      server.listen(listenOpts, () => {
        if (this.disposed || this.server !== server) {
          try {
            server.close();
          } catch {
            /* already closed */
          }
          this.unlinkPosixSocket();
          finish();
          return;
        }
        if (!this.isNamedPipe) {
          try {
            chmodSync(this.sockPath, 0o600);
          } catch {
            /* keep the socket usable even where chmod is a no-op */
          }
        }
        this.listening = true;
        this.listenFailure = undefined;
        this.notifyChanged();
        finish();
      });
    });
  }

  private unlinkPosixSocket(): void {
    if (this.isNamedPipe) return;
    // Only unlink the socket this instance created.
    try {
      const st = existsSync(this.sockPath) ? lstatSync(this.sockPath) : undefined;
      if (st?.isSocket()) unlinkSync(this.sockPath);
    } catch {
      /* leave a foreign file alone */
    }
  }

  private async stopAsync(): Promise<void> {
    for (const c of this.conns) c.destroy();
    this.conns.clear();
    const srv = this.server;
    this.server = undefined;
    this.listening = false;
    if (srv) {
      await new Promise<void>((resolve) => {
        try {
          srv.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }
    this.unlinkPosixSocket();
  }

  stop(): void {
    for (const c of this.conns) c.destroy();
    this.conns.clear();
    const srv = this.server;
    this.server = undefined;
    this.listening = false;
    if (srv) {
      try {
        srv.close();
      } catch {
        /* ignore */
      }
    }
    this.unlinkPosixSocket();
  }

  /** Frozen suspendForShutdown — gates don't matter on quit. */
  dispose(): void {
    this.disposed = true;
    this.stop();
    for (const op of this.ops.values()) op.unsubscribe?.();
    this.ops.clear();
  }

  private accept(conn: Socket): void {
    if (this.conns.size >= MAX_CONNECTIONS) {
      conn.destroy();
      return;
    }
    this.conns.add(conn);
    let buf = Buffer.alloc(0);
    let welcomed = false;
    conn.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf.length > MAX_REQUEST + 4) {
        conn.destroy();
        return;
      }
      while (buf.length >= 4) {
        const size = buf.readUInt32BE(0);
        if (size <= 0 || size > MAX_FRAME || size > MAX_REQUEST) {
          conn.destroy();
          return;
        }
        if (buf.length < size + 4) return;
        const payload = buf.subarray(4, 4 + size);
        buf = buf.subarray(4 + size);
        if (!welcomed) {
          welcomed = true;
          this.handleHello(conn, payload);
        } else {
          void this.handleRequest(conn, payload);
        }
      }
    });
    conn.on("close", () => this.conns.delete(conn));
    conn.on("error", () => this.conns.delete(conn));
  }

  private send(conn: Socket, body: unknown): void {
    const payload = Buffer.from(JSON.stringify(body), "utf8");
    if (payload.length === 0 || payload.length > MAX_FRAME) {
      conn.destroy();
      return;
    }
    const out = Buffer.alloc(4 + payload.length);
    out.writeUInt32BE(payload.length, 0);
    payload.copy(out, 4);
    conn.write(out);
  }

  private welcome() {
    return {
      version: VERSION,
      edition: this.edition,
      instance: this.instance,
      methods: [...METHODS],
      maxFrame: MAX_FRAME,
      maxRequest: MAX_REQUEST,
      maxText: MAX_TEXT,
      maxConnections: MAX_CONNECTIONS,
      maxPendingOperations: MAX_PENDING_OPS,
      maxDraftAttachments: MAX_DRAFT_ATTACHMENTS,
      maxListPage: 100,
      maxHistoryPage: 50,
      firstDeliverySeconds: 30,
      // Only keys that exist in this build are settable.
      settings: ["textGeneration", "showsSkylight"],
      operationRetentionSeconds: 3600,
      maxOperations: 256,
      restartSemantics: "unknown_after_restart_no_replay",
    };
  }

  private handleHello(conn: Socket, payload: Buffer): void {
    try {
      const hello = JSON.parse(payload.toString("utf8")) as {
        version?: unknown;
        edition?: unknown;
        expectedInstance?: unknown;
      };
      if (hello.version !== VERSION) fail("protocolMismatch");
      if (hello.edition !== this.edition) fail("editionMismatch");
      if (hello.expectedInstance !== undefined && hello.expectedInstance !== this.instance)
        fail("instanceMismatch");
      this.send(conn, { result: { welcome: this.welcome() } });
    } catch (e) {
      const f = e instanceof ControlFailure ? e : new ControlFailure("invalidRequest");
      this.send(conn, { error: { code: f.code, detail: f.detail } });
      conn.destroy();
    }
  }

  /** Shared dispatch entry for both local socket and Remote MCP. */
  async handleExternal(
    method: string,
    params: Record<string, unknown> = {},
    source: ControlSource = "local",
  ): Promise<Record<string, unknown>> {
    const s = this.engine.snapshot().settings;
    if (source === "local") {
      if (!this.listening) fail("disabled");
      if (method !== "draftAppend" && s.externalControlEnabled !== true)
        fail("disabled");
    } else {
      if (s.remoteMCPEnabled !== true || this.remoteListeningCheck?.() !== true)
        fail("disabled");
      if (method === "settingsGet" || method === "settingsSet") fail("permission");
      if (method === "draftAppend") fail("permission");
    }
    if (this.active >= MAX_CONNECTIONS) fail("busy");
    if (!(METHODS as readonly string[]).includes(method))
      fail("invalidRequest", "unknown-method");
    this.active++;
    try {
      return await this.dispatch(method, params, source);
    } finally {
      this.active--;
    }
  }

  private async handleRequest(conn: Socket, payload: Buffer): Promise<void> {
    let id: string | undefined;
    try {
      const req = JSON.parse(payload.toString("utf8")) as {
        id?: unknown;
        instance?: unknown;
        command?: unknown;
      };
      if (typeof req.id === "string") id = req.id;
      const s = this.engine.snapshot().settings;
      if (!this.listening) fail("disabled");
      if (typeof req.instance !== "string" || req.instance.toLowerCase() !== this.instance)
        fail("instanceMismatch");
      if (this.active >= MAX_CONNECTIONS) fail("busy");
      if (typeof req.command !== "object" || req.command === null)
        fail("invalidRequest");
      const cmd = req.command as Record<string, unknown>;
      let method: string;
      let paramsValue: unknown;
      let swiftWire = false;
      if (typeof cmd["method"] === "string") {
        method = cmd["method"];
        paramsValue = cmd["params"];
      } else {
        // Frozen companion-app shape: command = { draftAppend: { _0: … } }.
        // The Windows CLI uses the flattened method/params envelope above;
        // accepting both keeps the local socket wire-compatible with the
        // macOS request shape without weakening the existing command set.
        const keys = Object.keys(cmd);
        const boxed = keys.length === 1 ? cmd[keys[0]!] : undefined;
        if (keys[0] !== "draftAppend" || typeof boxed !== "object" || boxed === null || Array.isArray(boxed))
          fail("invalidRequest");
        const zero = (boxed as Record<string, unknown>)["_0"];
        if (typeof zero !== "object" || zero === null || Array.isArray(zero))
          fail("invalidRequest");
        method = "draftAppend";
        paramsValue = zero;
        swiftWire = true;
      }
      if (!(METHODS as readonly string[]).includes(method))
        fail("invalidRequest", "unknown-method");
      if (
        paramsValue !== undefined &&
        (typeof paramsValue !== "object" || paramsValue === null || Array.isArray(paramsValue))
      )
        fail("invalidRequest");
      if (method !== "draftAppend" && s.externalControlEnabled !== true)
        fail("disabled");
      this.active++;
      try {
        const result = await this.dispatch(
          method,
          (paramsValue ?? {}) as Record<string, unknown>,
          "local",
          swiftWire,
        );
        this.send(conn, { id, result });
      } finally {
        this.active--;
      }
    } catch (e) {
      const f = e instanceof ControlFailure ? e : new ControlFailure("internalError");
      this.send(conn, { id, error: { code: f.code, detail: f.detail } });
    }
  }

  /* -------------------------------------------------- queries ------ */

  private displayTitle(t: ChatThread): string {
    const lang = this.engine.snapshot().settings.language;
    return t.title === "New thread" ? mainT(lang, "New thread") : t.title;
  }

  private threadSummary(t: ChatThread) {
    return {
      id: t.id,
      title: this.displayTitle(t),
      projectId: t.projectId,
      affiliation: t.projectId
        ? this.engine.snapshot().projects.some((p) => p.id === t.projectId)
          ? "project"
          : "missing_project"
        : "standalone",
      // F34: heads exist in this build — report them honestly; helpers
      // and voice chats do not (bounded).
      role: t.hydraHead ? "head" : "normal",
      archived: t.isArchived === true,
      provider: this.engine.providerDescriptor.id,
      model: t.codexModel ?? null,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      lastStatus: t.turn?.status ?? null,
      activeTurnId:
        t.turn && (t.turn.status === "running" || t.turn.status === "waiting-approval")
          ? t.turn.id
          : null,
      waitingForUI:
        t.turn?.status === "waiting-approval" ||
        t.turn?.question?.status === "pending" ||
        (t.chimeraCasting?.rows.length ?? 0) > 0,
      workspace: t.worktreeDir
        ? { mode: "worktree", phase: "ready", path: t.worktreeDir }
        : { mode: "local" },
      executionDirectory: this.engine.threadDirectory(t.id),
      // Frozen ChatThread.hydraIsOn: the app-wide switch AND the chat's
      // own flag — both default on when absent (helpers don't exist
      // here to exclude).
      hydra:
        this.engine.snapshot().settings.hydraEnabled !== false &&
        t.hydraEnabled !== false,
    };
  }

  private async dispatch(
    method: string,
    params: Record<string, unknown>,
    source: ControlSource = "local",
    swiftWire = false,
  ): Promise<Record<string, unknown>> {
    const engine = this.engine;
    const snap = engine.snapshot();
    switch (method) {
      case "info":
        return { info: this.welcome() };
      case "providers": {
        const d = engine.providerDescriptor;
        const catalog = d.mode === "codex" ? await engine.codexModels() : null;
        return {
          providers: [
            {
              id: d.id,
              enabled: true,
              installed: d.mode === "mock" ? false : true,
              // Authentication state is unknown by contract — never a
              // claim of sign-in (frozen wording).
              authentication: "unknown",
              models: catalog && catalog.state === "ready" ? catalog.models.map((m) => m.id) : [],
              freshSubmission: true,
              continuation: ["providerSession", "fresh"],
              interrupt: true,
              capabilityScope: "provider_model_session_rechecked_on_submission",
            },
          ],
        };
      }
      case "projects": {
        const limit = pageLimit(params);
        const items = [...snap.projects]
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((p) => ({ id: p.id, name: p.name, path: p.directory ?? null }));
        return { projects: pageItems(items, params, (p) => p.id) };
      }
      case "threads": {
        const limit = pageLimit(params);
        const archive = str(params, "archive") ?? "active";
        if (!["active", "archived", "all"].includes(archive)) fail("invalidRequest");
        const role = str(params, "role") ?? "normal";
        if (!["normal", "helper", "head", "all"].includes(role)) fail("invalidRequest");
        // F34: head threads exist — they answer `head` and `all` and
        // stay out of `normal` (frozen non-head listing). Helpers do
        // not exist in this build.
        if (role === "helper") fail("unsupported", "no helper threads");
        const affiliation = str(params, "affiliation") ?? "all";
        if (!["all", "standalone", "project", "missing_project"].includes(affiliation))
          fail("invalidRequest");
        const search = str(params, "search");
        if (search !== undefined && search.length > 256) fail("bounds");
        const projFilter = params["project"];
        if (projFilter !== undefined && !isUuid(projFilter)) fail("invalidRequest");
        let items = snap.threads.map((t) => this.threadSummary(t));
        if (role === "normal") items = items.filter((t) => t.role === "normal");
        else if (role === "head") items = items.filter((t) => t.role === "head");
        if (archive === "active") items = items.filter((t) => !t.archived);
        else if (archive === "archived") items = items.filter((t) => t.archived);
        if (affiliation === "standalone") items = items.filter((t) => t.affiliation === "standalone");
        else if (affiliation === "project") {
          if (projFilter !== undefined) items = items.filter((t) => t.projectId === projFilter);
          else items = items.filter((t) => t.affiliation === "project");
        } else if (affiliation === "missing_project")
          items = items.filter((t) => t.affiliation === "missing_project");
        if (search) {
          const q = search.toLowerCase();
          items = items.filter((t) => t.title.toLowerCase().includes(q));
        }
        items.sort((a, b) => a.id.localeCompare(b.id));
        return { threads: pageItems(items, params, (t) => t.id) };
      }
      case "thread": {
        const id = params["id"] ?? params["threadId"];
        if (!isUuid(id)) fail("invalidRequest");
        const t = snap.threads.find((x) => x.id === id);
        if (!t) fail("notFound");
        return { thread: this.threadSummary(t) };
      }
      case "history": {
        const id = params["id"] ?? params["threadId"];
        if (!isUuid(id)) fail("invalidRequest");
        const t = snap.threads.find((x) => x.id === id);
        if (!t) fail("notFound");
        const limit = pageLimit(params);
        // Persisted-only projection: entries from the stored messages —
        // no runtime is created and no bytes are fabricated.
        const all = this.engine.readThreadMessages(id).map((m) => ({
          id: m.id,
          turnId: m.turnId ?? null,
          turnStatus: t.turn?.id === m.turnId ? (t.turn?.status ?? null) : null,
          date: m.ts,
          kind: m.role,
          text: m.content.length > MAX_TEXT ? m.content.slice(0, MAX_TEXT) : m.content,
          truncated: m.content.length > MAX_TEXT,
        }));
        return {
          history: {
            threadId: id,
            ...pageItems(all, params, (m) => m.id, limit),
            snapshot: "persisted",
            persistedOnly: true,
          },
        };
      }
      case "operation": {
        const t = parseTicket(params["ticket"]);
        const op = this.ops.get(t.id);
        if (!op || op.ticket.instance !== t.instance) return { operation: { ticket: t, state: "unknown" } };
        return { operation: outcomeOf(op) };
      }
      case "settingsGet":
        return { settings: this.settingsSnapshot() };
      case "settingsSet":
        return this.writeSettings(params);
      case "create":
        return this.createThreadOp(params, source);
      case "submit":
        return this.submitOp(params, source);
      case "interrupt":
        return this.interruptOp(params);
      case "draftAppend":
        if (source === "remote") fail("permission");
        return this.draftAppendOp(params, swiftWire);
      default:
        fail("invalidRequest");
    }
  }

  /* ---------------------------------------------- write ledger ----- */

  /** Frozen ControlLedger.accept: same ticket + same payload → the
   *  stored receipt (never re-execute); same ticket + different payload
   *  → conflict; a ticket first delivered >30 s after issue → unknown
   *  (not executed). */
  private acceptWrite(ticket: Ticket, payload: unknown): { op: Operation; fresh: boolean } {
    if (ticket.instance.toLowerCase() !== this.instance) fail("instanceMismatch");
    const key = ticket.id;
    const existing = this.ops.get(key);
    const payloadHash = hashPayload(payload);
    if (existing) {
      // Frozen expiry is authoritative even when the ledger still has room:
      // an expired terminal receipt never replays and never conflicts.
      const expiresAt = existing.expiresAt ?? existing.ticket.issuedAtMs + RETENTION_MS;
      if (isTerminal(existing.state) && expiresAt <= Date.now())
        fail("unknown" as FailCode, "stale-receipt");
      if (existing.payloadHash !== payloadHash) fail("conflict");
      return { op: existing, fresh: false };
    }
    if (Math.abs(Date.now() - ticket.issuedAtMs) > FIRST_DELIVERY_MS)
      fail("unknown" as FailCode, "stale-ticket");
    const pending = [...this.ops.values()].filter((o) => !isTerminal(o.state)).length;
    if (pending >= MAX_PENDING_OPS) fail("busy", "operation-capacity");
    // Receipts are retained an hour from issuance; capacity refuses new
    // writes rather than evicting an unexpired receipt.
    if (this.ops.size >= MAX_RECEIPTS) {
      const now = Date.now();
      for (const [k, o] of this.ops) {
        if (isTerminal(o.state) && (o.expiresAt ?? 0) < now) {
          o.unsubscribe?.();
          this.ops.delete(k);
        }
      }
      if (this.ops.size >= MAX_RECEIPTS) fail("busy", "receipt-capacity");
    }
    const op: Operation = {
      ticket,
      state: "accepted",
      payloadHash,
      updatedAt: Date.now(),
    };
    this.ops.set(key, op);
    return { op, fresh: true };
  }

  private trackTurn(op: Operation, threadId: string): void {
    op.unsubscribe?.();
    op.unsubscribe = this.engine.onEvent((e) => {
      if (e.type !== "turn-status" || e.threadId !== threadId) return;
      const st = e.status;
      if (st === "running") {
        if (op.state === "accepted" || op.state === "ready") op.state = "started";
      } else if (st === "waiting-approval") {
        op.state = "waiting";
      } else {
        op.state = st === "done" ? "ended" : st === "error" ? "failed" : "ended";
        op.turnStatus = st;
        op.expiresAt = op.ticket.issuedAtMs + RETENTION_MS;
        op.unsubscribe?.();
      }
      op.updatedAt = Date.now();
    });
  }

  private createThreadOp(params: Record<string, unknown>, source: ControlSource = "local") {
    const provider = str(params, "provider");
    const d = this.engine.providerDescriptor;
    const providerOptions = this.engine.info.providerOptions;
    let providerKind: ProviderKind | undefined;
    if (provider !== undefined) {
      if (providerOptions !== undefined) {
        if (PROVIDER_KINDS.includes(provider as ProviderKind)) {
          providerKind = provider as ProviderKind;
        } else if (d.synthetic === true && (provider === d.id || provider === d.mode)) {
          providerKind = this.engine.defaultProviderKind();
        } else {
          fail("unsupported", "provider-unavailable");
        }
        const offered = providerOptions.find((option) => option.id === providerKind);
        if (!offered || !offered.ready) fail("unsupported", "provider-unavailable");
      } else if (provider !== d.id && provider !== d.mode) {
        fail("unsupported", "provider-unavailable");
      }
    }
    const workspace = str(params, "workspace") ?? "local";
    if (workspace === "worktree")
      fail("unsupported", "worktree-create has no observed setup boundary");
    if (workspace !== "local") fail("invalidRequest");
    const projectId = params["project"];
    if (projectId !== undefined && !isUuid(projectId)) fail("invalidRequest");
    if (projectId !== undefined) {
      const p = this.engine.snapshot().projects.find((x) => x.id === projectId);
      if (!p) fail("missingProject");
      if (d.mode !== "mock" && !p.directory) fail("directoryUnavailable");
    }
    const model = str(params, "model");
    // F34 (frozen createExternalThread): `hydra` is a boolean on|off —
    // `on` requires the app-wide Hydra switch and a saved pair for this
    // provider; off/absent always create Hydra-off without touching the
    // UI's per-chat default.
    const hydra = params["hydra"];
    if (hydra !== undefined && typeof hydra !== "boolean") fail("invalidRequest");
    const s = this.engine.snapshot().settings;
    let pair: HydraPair | undefined;
    if (hydra === true) {
      if (s.hydraEnabled === false) fail("unsupported", "hydra_disabled");
      pair = hydraPairForProvider(s.hydraPairs ?? [], d.mode, model);
      if (!pair) fail("unsupported", "hydra_pair_missing");
    }
    const ticket = this.ticketParam(params);
    const { op, fresh } = this.acceptWrite(ticket, { method: "create", params });
    if (!fresh) return { operation: outcomeOf(op) };
    try {
      const runtimeMode =
        source === "remote"
          ? (s.remoteMCPFullAccess === true ? "fullAccess" : "supervised")
          : undefined;
      const thread = this.engine.createThread(projectId ?? null, undefined, {
        ...(runtimeMode ? { runtimeMode } : {}),
        ...(providerKind !== undefined ? { provider: providerKind } : {}),
        externalHydra: {
          enabled: hydra === true,
          ...(pair ? { pairId: pair.id } : {}),
        },
      });
      op.threadId = thread.id;
      if (model !== undefined) {
        if (model.length > 512) fail("unsupported", "model_unavailable");
        this.engine.setThreadModel(thread.id, model, str(params, "effort") ?? null);
      } else if (pair?.orchestratorModel !== undefined) {
        // Frozen: with --model omitted, the pair's saved lead model and
        // effort apply (bounded: no catalog gate — the pair can only be
        // saved against this build's one provider).
        this.engine.setThreadModel(
          thread.id,
          pair.orchestratorModel ?? null,
          pair.orchestratorEffort ?? null,
        );
      }
      op.state = "ready";
      op.expiresAt = op.ticket.issuedAtMs + RETENTION_MS;
      op.updatedAt = Date.now();
      return { operation: outcomeOf(op) };
    } catch (e) {
      // A ControlFailure keeps its code on the wire (frozen parity);
      // anything else is a provider failure.
      const f =
        e instanceof ControlFailure
          ? e
          : new ControlFailure("providerFailure", (e as Error).message.slice(0, 400));
      op.state = "failed";
      op.error = {
        code: f.code,
        ...(f.detail !== undefined ? { detail: f.detail } : {}),
      };
      op.expiresAt = op.ticket.issuedAtMs + RETENTION_MS;
      throw f;
    }
  }

  private submitOp(params: Record<string, unknown>, source: ControlSource = "local") {
    const threadId = params["threadId"];
    if (!isUuid(threadId)) fail("invalidRequest");
    const text = params["text"];
    if (typeof text !== "string" || text.trim() === "") fail("invalidRequest");
    if (text.length > MAX_TEXT) fail("bounds");
    const continuation = str(params, "continuation") ?? "automatic";
    if (!["automatic", "fresh", "providerSession", "transcript"].includes(continuation))
      fail("invalidRequest");
    const t = this.engine.snapshot().threads.find((x) => x.id === threadId);
    if (!t) fail("notFound");
    // F34 (frozen requireOrdinaryThread): a head is not an ordinary
    // chat — its lead owns its work. A Hydra-LED chat is ordinary and
    // submits fine.
    if (t.hydraHead) fail("unsupported", "hydra-head-target");
    if (t.isArchived) fail("archived");
    // P2-25: heads always run with full access, so a supervised remote
    // caller cannot reach them through a Hydra-led chat without Remote
    // MCP full access (the local CLI runs as the owner already).
    const s = this.engine.snapshot().settings;
    const hydraOn = s.hydraEnabled !== false && t.hydraEnabled !== false;
    if (source === "remote" && hydraOn && s.remoteMCPFullAccess !== true)
      fail("permission", "hydra_requires_remote_full_access");
    if (t.turn && (t.turn.status === "running" || t.turn.status === "waiting-approval"))
      fail("busy");
    // Frozen sendToThread waits for runningHydraHeads == 0: a lead whose
    // heads still work (or whose reports wait to land) reads busy.
    if (this.engine.hydraLeadBusy(threadId)) fail("busy");
    // Frozen rejection surface: slash commands ride no ordinary prompt.
    if (text.trimStart().startsWith("/")) fail("invalidRequest", "slash-command");
    const hasStarted =
      t.hasStartedTurn === true || this.engine.readThreadMessages(threadId).length > 0;
    if (continuation === "fresh" && hasStarted) fail("continuationUnavailable");
    if (continuation === "transcript") fail("continuationUnavailable", "no native-API provider");
    const ticket = this.ticketParam(params);
    const { op, fresh } = this.acceptWrite(ticket, { method: "submit", params });
    if (!fresh) return { operation: outcomeOf(op) };
    try {
      const turn = this.engine.sendTurn(threadId, text, { external: true });
      op.threadId = threadId;
      op.turnId = turn.id;
      op.state = "started";
      this.trackTurn(op, threadId);
      return { operation: outcomeOf(op) };
    } catch (e) {
      op.state = "failed";
      op.error = { code: "providerFailure", detail: (e as Error).message.slice(0, 400) };
      op.expiresAt = op.ticket.issuedAtMs + RETENTION_MS;
      return { operation: outcomeOf(op) };
    }
  }

  private interruptOp(params: Record<string, unknown>) {
    const threadId = params["threadId"];
    const turnId = params["turnId"];
    if (!isUuid(threadId) || !isUuid(turnId)) fail("invalidRequest");
    const t = this.engine.snapshot().threads.find((x) => x.id === threadId);
    if (!t) fail("notFound");
    if (t.hydraHead) fail("unsupported", "hydra-head-target");
    const turn = t.turn;
    if (!turn || turn.id !== turnId) fail("notFound");
    if (turn.status !== "running" && turn.status !== "waiting-approval")
      fail("invalidRequest", "turn-not-running");
    const ticket = this.ticketParam(params);
    const { op, fresh } = this.acceptWrite(ticket, { method: "interrupt", params });
    if (!fresh) return { operation: outcomeOf(op) };
    op.threadId = threadId;
    op.turnId = turnId;
    // Interrupt ACCEPTANCE is not a stopped turn — the outcome waits for
    // runtime finalization (stopEvidence stays honest).
    this.engine.cancelTurn(threadId);
    op.state = "ended";
    op.turnStatus = "cancelled";
    op.stopEvidence = "runtime_ended_only";
    op.expiresAt = op.ticket.issuedAtMs + RETENTION_MS;
    op.updatedAt = Date.now();
    return { operation: outcomeOf(op) };
  }

  /** P1-52 frozen appendDraft. The draft mutation is deliberately narrow:
   *  target validation, media validation and the copy all finish before one
   *  revision-stamped event hands text plus attachment descriptors to the
   *  composer. Nothing here creates a chat, reads history, queues follow-up
   *  work or calls the provider. */
  private async draftAppendOp(
    params: Record<string, unknown>,
    swiftWire: boolean,
  ): Promise<Record<string, unknown>> {
    const ticket = parseTicketValue(params["ticket"]);
    let accepted: { op: Operation; fresh: boolean };
    try {
      accepted = this.acceptWrite(ticket, { method: "draftAppend", params });
    } catch (e) {
      // Frozen ControlLedger.accept reports a late first delivery as an
      // operation outcome (unknown), not as a request-envelope failure.
      if (e instanceof ControlFailure && (e.code as string) === "unknown") {
        const stale: Operation = {
          ticket,
          state: "unknown",
          payloadHash: "",
          updatedAt: Date.now(),
        };
        return this.operationReply(stale, swiftWire);
      }
      throw e;
    }
    const { op, fresh } = accepted;
    if (!fresh) return this.operationReply(op, swiftWire);
    try {
      const threadId = await this.performDraftAppend(params);
      op.threadId = threadId;
      op.state = "ended";
    } catch (e) {
      const f =
        e instanceof ControlFailure
          ? e
          : new ControlFailure("internalError", (e as Error).message.slice(0, 400));
      op.state = "failed";
      op.error = {
        code: f.code,
        ...(f.detail !== undefined ? { detail: f.detail } : {}),
      };
    }
    op.expiresAt = op.ticket.issuedAtMs + RETENTION_MS;
    op.updatedAt = Date.now();
    return this.operationReply(op, swiftWire);
  }

  /** Validate target, text, activation and media first; copy all files;
   *  revalidate the target and free slots; only then publish the append.
   *  Any failure discards every staged copy and leaves the user draft and
   *  its existing chips untouched. */
  private async performDraftAppend(params: Record<string, unknown>): Promise<string> {
    const rawText = params["text"];
    if (typeof rawText !== "string") fail("invalidRequest");
    if (Buffer.byteLength(rawText, "utf8") > MAX_TEXT)
      fail("bounds", "text_too_long");
    const text = rawText.trim();
    if (text === "") fail("invalidRequest", "empty_text");
    if (text.startsWith("/")) fail("invalidRequest", "slash_command");
    const source = params["source"];
    if (typeof source !== "string") fail("invalidRequest");
    if (Buffer.byteLength(source, "utf8") > 256)
      fail("bounds", "source_too_long");
    const rawActivate = params["activate"];
    if (rawActivate !== undefined && rawActivate !== null && typeof rawActivate !== "boolean")
      fail("invalidRequest");
    const activate = rawActivate === null || rawActivate === undefined ? true : rawActivate;
    const rawPaths = params["attachments"];
    // ControlDraftAppend.attachments is non-optional in the frozen Codable
    // shape: omit the key and the request itself is malformed. An explicit
    // empty array is the valid no-media form.
    if (!Array.isArray(rawPaths)) fail("invalidRequest");
    const paths = rawPaths as unknown[];
    if (paths.some((p) => typeof p !== "string")) fail("invalidRequest");
    const requestedPaths = paths as string[];

    const snap = this.engine.snapshot();
    const requestedId = params["threadID"] ?? params["threadId"];
    if (requestedId !== undefined && !isUuid(requestedId)) fail("invalidRequest");
    const threadId = (requestedId as string | undefined) ?? snap.selectedThreadId ?? undefined;
    if (!threadId) fail("notFound", "no_selected_thread");
    const firstRoom = this.draftRoom(threadId);
    if (requestedPaths.length > firstRoom)
      fail("bounds", `attachment_room=${firstRoom}`);

    // Type/regular-file/size validation happens before any copy. Windows has
    // no UTI conformance database, so the frozen public.image/public.movie
    // boundary is translated to the platform's extension interchange set.
    const validated: string[] = [];
    for (const input of requestedPaths) {
      const absolute = process.platform === "win32" ? win32.isAbsolute(input) : posix.isAbsolute(input);
      if (!absolute) fail("invalidRequest", "attachment_not_absolute");
      let resolved: string;
      try {
        resolved = await realpath(input);
      } catch {
        fail("invalidRequest", "attachment_missing");
      }
      let info;
      try {
        info = await stat(resolved);
      } catch {
        fail("invalidRequest", "attachment_missing");
      }
      if (!info.isFile()) fail("invalidRequest", "attachment_not_file");
      const ext = extname(resolved).slice(1).toLowerCase();
      const image = DRAFT_IMAGE_EXTENSIONS.has(ext);
      const video = DRAFT_VIDEO_EXTENSIONS.has(ext);
      if (!image && !video) fail("invalidRequest", "attachment_not_image");
      const limit = image ? MAX_DRAFT_IMAGE_BYTES : MAX_DRAFT_VIDEO_BYTES;
      if (info.size > limit) fail("bounds", "attachment_too_large");
      validated.push(resolved);
    }

    const staged = await this.attachments.stagePaths(validated);
    if (staged.unreadable > 0 || staged.files.length !== validated.length) {
      this.attachments.discardStaged(staged.files);
      fail("invalidRequest", "attachment_unreadable");
    }
    try {
      // The chat, edit state and free slots may have changed while files
      // copied; the frozen implementation performs the same second check.
      const room = this.draftRoom(threadId);
      if (staged.files.length > room)
        fail("bounds", `attachment_room=${room}`);
      const result = this.attachments.commitStaged(threadId, staged.files);
      if (result.dropped > 0) {
        // A racing append could consume a slot after the second room check.
        // Roll back the ids this batch did keep so the external mutation
        // stays all-or-nothing; files already dropped were removed by the
        // attachment service itself.
        for (const a of result.attached) {
          try {
            this.attachments.remove(threadId, a.id);
          } catch {
            /* best-effort rollback */
          }
        }
        fail("bounds", `attachment_room=${Math.max(0, room - result.attached.length)}`);
      }
      const attachments: AttachmentRef[] = result.attached.map(({ id, name, size }) => ({ id, name, size }));
      try {
        this.engine.announceDraftAppend(threadId, text, attachments, activate);
      } catch (e) {
        // No partial external mutation may survive when the single draft
        // commit cannot be published.
        for (const a of attachments) {
          try {
            this.attachments.remove(threadId, a.id);
          } catch {
            /* best-effort rollback */
          }
        }
        throw e;
      }
    } catch (e) {
      // commitStaged removes unaccepted copies; fully rejected batches remove
      // every still-staged copy here. Successful batches are rolled back above.
      this.attachments.discardStaged(staged.files);
      throw e;
    }
    if (activate) this.draftActivation?.();
    return threadId;
  }

  /** Frozen requireOrdinaryThread for a draft target. This Windows build has
   *  no helper/voice threads; the ordinary targets it does have are ordinary
   *  non-archived chats and never Hydra heads. Editing state is renderer
   *  admission metadata mirrored main-side, never message text. */
  private draftRoom(threadId: string): number {
    const snap = this.engine.snapshot();
    const thread = snap.threads.find((t) => t.id === threadId);
    if (!thread) fail("notFound");
    if (thread.hydraHead) fail("unsupported", "hydra-head-target");
    if (thread.isArchived) fail("archived");
    // Frozen requireOrdinaryThread also refuses helper threads and a chat
    // whose project affiliation is dangling. Windows helpers are represented
    // by parentThreadId; a visible parent with heads remains ordinary.
    if (thread.parentThreadId != null) fail("unsupported", "helper-target");
    // Frozen children(of:) must all be Hydra heads. A helper/panel child makes
    // even an otherwise ordinary target ineligible; head children do not.
    if (snap.threads.some((child) =>
      child.id !== thread.id &&
      (child.parentThreadId === thread.id || child.hydraHead?.leadId === thread.id) &&
      child.hydraHead === undefined,
    ))
      fail("unsupported", "helper-child-target");
    if (thread.projectId != null && !snap.projects.some((p) => p.id === thread.projectId))
      fail("missingProject");
    if (this.engine.isMessageEditing(threadId)) fail("busy", "editing_message");
    return Math.max(0, MAX_DRAFT_ATTACHMENTS - this.engine.pendingAttachmentCount(threadId));
  }

  private operationReply(op: Operation, swiftWire: boolean): Record<string, unknown> {
    return {
      operation: swiftWire ? { _0: swiftOutcomeOf(op) } : outcomeOf(op),
    };
  }
  private ticketParam(params: Record<string, unknown>): Ticket {
    const t = parseTicket(params["ticket"]);
    return t;
  }

  private settingsSnapshot() {
    const snap = this.engine.snapshot();
    const s = snap.settings;
    const pref = s.textGeneration ?? "automatic";
    const eff =
      pref === "off"
        ? "off"
        : pref === "codex"
          ? snap.info.mode === "codex"
            ? "codex"
            : "off"
          : "automatic";
    return [
      {
        key: "textGeneration",
        preference: { textGeneration: pref },
        effective: { textGeneration: eff },
      },
      {
        key: "showsSkylight",
        preference: { bool: resolveWeatherWindowMode(s) !== "off" },
        effective: { bool: resolveWeatherWindowMode(s) !== "off" },
      },
    ];
  }

  private async writeSettings(params: Record<string, unknown>) {
    const key = str(params, "key");
    if (!key || !["textGeneration", "showsSkylight"].includes(key))
      fail("invalidRequest");
    const ticket = this.ticketParam(params);
    const { op, fresh } = this.acceptWrite(ticket, { method: "settingsSet", params });
    if (!fresh) return { operation: outcomeOf(op) };
    try {
      if (key === "textGeneration") {
        const v = str(params, "textGeneration") ?? str(params, "value");
        if (v === "claude" || v === "grok" || v === "pi")
          fail("unsupported", "provider-specific text engine needs a signed-in CLI");
        if (v === "codex") {
          if (this.engine.snapshot().info.mode !== "codex")
            fail("unsupported", "provider-specific text engine needs a signed-in CLI");
          await setSettingsWithValidatedTextGeneration(this.engine, { textGeneration: "codex" });
        } else {
          if (v !== "automatic" && v !== "off") fail("invalidRequest");
          await setSettingsWithValidatedTextGeneration(this.engine, { textGeneration: v });
        }
      } else {
        const b = typeof params["bool"] === "boolean" ? params["bool"] : params["value"];
        if (typeof b !== "boolean") fail("invalidRequest");
        this.engine.setSettings({ showsSkylight: b });
      }
      op.state = "ended";
      op.expiresAt = op.ticket.issuedAtMs + RETENTION_MS;
      op.updatedAt = Date.now();
      return { operation: outcomeOf(op) };
    } catch (e) {
      op.state = "failed";
      op.error = {
        code: e instanceof ControlFailure ? e.code : "internalError",
        detail: (e as Error).message.slice(0, 400),
      };
      op.expiresAt = op.ticket.issuedAtMs + RETENTION_MS;
      throw e;
    }
  }
}

/* ------------------------------------------------------- helpers --- */

const str = (p: Record<string, unknown>, k: string): string | undefined =>
  typeof p[k] === "string" ? (p[k] as string) : undefined;

function pageLimit(params: Record<string, unknown>): number {
  const l = params["limit"];
  if (l === undefined) return 50;
  if (typeof l !== "number" || !Number.isInteger(l) || l < 1 || l > 100)
    fail("bounds");
  return l;
}

/** Offset cursor `o:<n>` — bounded, invalid cursor is cursorInvalid. */
function pageItems<T>(
  items: T[],
  params: Record<string, unknown>,
  keyOf: (t: T) => string,
  limit?: number,
): { items: T[]; nextCursor?: string; snapshot: string } {
  const lim = limit ?? pageLimit(params);
  let off = 0;
  const cur = params["cursor"];
  if (cur !== undefined) {
    if (typeof cur !== "string" || !/^o:\d+$/.test(cur)) fail("cursorInvalid");
    off = Number(cur.slice(2));
  }
  const slice = items.slice(off, off + lim);
  const next = off + lim < items.length ? `o:${off + lim}` : undefined;
  return {
    items: slice,
    ...(next !== undefined ? { nextCursor: next } : {}),
    snapshot: `n=${items.length}`,
  };
}

const isTerminal = (s: OpState) =>
  s === "ready" || s === "ended" || s === "failed" || s === "unknown";

const swiftIso8601 = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

function swiftOutcomeOf(op: Operation) {
  return {
    ticket: {
      instance: op.ticket.instance,
      id: op.ticket.id,
      issuedAtMilliseconds: op.ticket.issuedAtMs,
    },
    state: op.state,
    ...(op.threadId !== undefined ? { threadID: op.threadId } : {}),
    ...(op.turnId !== undefined ? { turnID: op.turnId } : {}),
    ...(op.turnStatus !== undefined ? { turnStatus: op.turnStatus } : {}),
    ...(op.error !== undefined ? { error: op.error } : {}),
    ...(op.stopEvidence !== undefined ? { stopEvidence: op.stopEvidence } : {}),
    updatedAt: swiftIso8601(op.updatedAt),
    ...(op.expiresAt !== undefined ? { expiresAt: swiftIso8601(op.expiresAt) } : {}),
  };
}

function outcomeOf(op: Operation) {
  return {
    ticket: ticketString(op.ticket),
    state: op.state,
    ...(op.threadId !== undefined ? { threadId: op.threadId } : {}),
    ...(op.turnId !== undefined ? { turnId: op.turnId } : {}),
    ...(op.turnStatus !== undefined ? { turnStatus: op.turnStatus } : {}),
    ...(op.error !== undefined ? { error: op.error } : {}),
    ...(op.stopEvidence !== undefined ? { stopEvidence: op.stopEvidence } : {}),
    updatedAt: op.updatedAt,
    ...(op.expiresAt !== undefined ? { expiresAt: op.expiresAt } : {}),
  };
}
