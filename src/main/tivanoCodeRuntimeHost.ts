// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-59: shared Tivano Code runtime host, translated from Tivano for macOS
// v3.5.1 (3a5aed4f306ca57c5dbfa5cc364acc53d78a9e7b):
//   Tivano/Services/Providers/TivanoCode/TivanoCodeRuntimeHost.swift
// The Windows host runs the bundled TypeScript sidecar on Electron's Node
// runtime; keys never enter argv, environment or disk.

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";

type Json = Record<string, unknown>;
const obj = (value: unknown): Json | undefined => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : undefined;
const str = (value: unknown): string | undefined => typeof value === "string" ? value : undefined;

export interface RuntimeLaunch {
  executable: string;
  args: string[];
  script?: string;
}

export interface TivanoCodeRuntimeHostOptions {
  dataRoot: string;
  environment?: Record<string, string>;
  runtimeOverride?: string;
  spawnImpl?: typeof spawn;
  now?: () => number;
}

interface Pending {
  resolve(value: Json | null): void;
  timer: NodeJS.Timeout;
}

export class TivanoCodeRuntimeError extends Error {
  constructor(readonly code: "unavailable" | "handshake" | "protocol", message: string) {
    super(message);
    this.name = "TivanoCodeRuntimeError";
  }
}

function defaultRuntimeScript(): string {
  // In packaged and ordinary dev builds the sidecar bundle is emitted beside
  // index.cjs. Tests override it explicitly; no repository source is executed.
  return join(__dirname, "tivanoCodeRuntime.cjs");
}

export function resolveTivanoCodeRuntimeLaunch(override?: string, bundled = defaultRuntimeScript()): RuntimeLaunch | null {
  const candidate = override?.trim();
  if (candidate) {
    const full = resolve(candidate);
    if (!existsSync(full)) return null;
    if (/\.(?:cjs|js|mjs)$/iu.test(full)) return { executable: process.execPath, args: [full], script: full };
    return { executable: full, args: [] };
  }
  return existsSync(bundled) ? { executable: process.execPath, args: [bundled], script: bundled } : null;
}

class RuntimeConnection {
  readonly id = randomUUID();
  readonly channels = new Map<string, TivanoCodeRuntimeChannel>();
  readonly pending = new Map<string | number, Pending>();
  child: ChildProcess | null = null;
  exited = false;
  stderrTail = "";
  private decoder = new StringDecoder("utf8");
  private buffer = "";

  constructor(readonly host: TivanoCodeRuntimeHost) {}

  start(launch: RuntimeLaunch, cwd: string, environment: Record<string, string>): void {
    const child = this.host.spawnImpl(launch.executable, launch.args, {
      cwd,
      env: environment,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    child.stdin?.on("error", () => {});
    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});
    child.stdout?.on("data", (chunk: Buffer) => this.feed(chunk));
    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-12_000);
    });
    child.once("error", () => this.finish());
    child.once("close", () => this.finish());
  }

  private feed(chunk: Buffer): void {
    this.buffer += this.decoder.write(chunk);
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) break;
      const line = this.buffer.slice(0, newline).replace(/\r$/u, "");
      this.buffer = this.buffer.slice(newline + 1);
      if (!line.trim()) continue;
      let message: unknown;
      try { message = JSON.parse(line); } catch { continue; }
      this.host.route(this, obj(message) ?? {});
    }
  }

  write(message: Json): boolean {
    if (!this.child?.stdin || this.exited) return false;
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  terminate(): void {
    this.exited = true;
    try { this.child?.stdin?.end(); } catch { /* closed */ }
    try { this.child?.kill(); } catch { /* closed */ }
    this.finish();
  }

  finish(): void {
    if (this.exited && this.channels.size === 0 && this.pending.size === 0) return;
    this.exited = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.resolve(null);
    }
    this.pending.clear();
    const channels = [...this.channels.values()];
    this.channels.clear();
    for (const channel of channels) channel.finish(1);
    this.host.connectionFinished(this);
  }
}

export class TivanoCodeRuntimeChannel {
  private closed = false;
  private listeners = new Set<(message: Json) => void>();
  private closeListeners = new Set<(status: number) => void>();
  constructor(readonly sessionID: string, private readonly connection: RuntimeConnection) {}

  get isClosed(): boolean { return this.closed; }

  onMessage(listener: (message: Json) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  onClose(listener: (status: number) => void): () => void {
    this.closeListeners.add(listener);
    return () => this.closeListeners.delete(listener);
  }
  deliver(message: Json): void {
    if (!this.closed) for (const listener of [...this.listeners]) listener(message);
  }
  send(message: Json): boolean {
    return !this.closed && this.connection.write({ ...message, session: this.sessionID });
  }
  request(command: Json, timeoutMs = 30_000): Promise<Json> {
    const id = `s-${randomUUID()}`;
    return this.connection.host.request(this.connection, { ...command, session: this.sessionID, id }, id, timeoutMs);
  }
  close(): void {
    if (this.closed) return;
    this.send({ type: "close_session", id: `close-${randomUUID()}` });
    this.closed = true;
    this.connection.channels.delete(this.sessionID);
    this.connection.host.channelClosed(this.connection, this);
    for (const listener of [...this.closeListeners]) listener(0);
    this.listeners.clear();
    this.closeListeners.clear();
  }
  finish(status: number): void {
    if (this.closed) return;
    this.closed = true;
    for (const listener of [...this.closeListeners]) listener(status);
    this.listeners.clear();
    this.closeListeners.clear();
  }
}

/** One lazy sidecar process per app instance, with protocol-v1 hello,
 *  session routing, crash fan-out and a five-minute idle timeout. */
export class TivanoCodeRuntimeHost {
  static readonly protocolVersion = 1;
  static readonly handshakeTimeoutMs = 15_000;
  static readonly idleTimeoutMs = 300_000;
  readonly spawnImpl: typeof spawn;
  private connection: RuntimeConnection | null = null;
  private launching: Promise<RuntimeConnection> | null = null;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(private readonly options: TivanoCodeRuntimeHostOptions) {
    this.spawnImpl = options.spawnImpl ?? spawn;
  }

  get storageDirectory(): string { return join(this.options.dataRoot, "tivano-code"); }
  get agentDirectory(): string { return join(this.storageDirectory, "pi-agent"); }
  get sessionDirectory(): string { return join(this.storageDirectory, "pi-sessions"); }

  async openChannel(sessionID: string, environment: Record<string, string> = {}): Promise<TivanoCodeRuntimeChannel> {
    const connection = await this.connect(environment);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    connection.channels.get(sessionID)?.finish(0);
    const channel = new TivanoCodeRuntimeChannel(sessionID, connection);
    connection.channels.set(sessionID, channel);
    return channel;
  }

  private async connect(environment: Record<string, string>): Promise<RuntimeConnection> {
    if (this.connection && !this.connection.exited) return this.connection;
    if (this.launching) return this.launching;
    this.launching = this.launch(environment).finally(() => { this.launching = null; });
    return this.launching;
  }

  private async launch(environment: Record<string, string>): Promise<RuntimeConnection> {
    const launch = resolveTivanoCodeRuntimeLaunch(this.options.runtimeOverride ?? process.env.TIVANO_CODE_RUNTIME);
    if (!launch) throw new TivanoCodeRuntimeError("unavailable", "The Tivano Code runtime is missing from this copy of Tivano.");
    mkdirSync(this.agentDirectory, { recursive: true });
    mkdirSync(this.sessionDirectory, { recursive: true });
    const env: Record<string, string> = {
      ...process.env as Record<string, string>,
      ...this.options.environment,
      ...environment,
      PI_OFFLINE: "1",
      PI_SKIP_VERSION_CHECK: "1",
      PI_CODING_AGENT_DIR: this.agentDirectory,
      ELECTRON_RUN_AS_NODE: "1",
    };
    // Keys are deliberately never inherited under provider-specific names by
    // the sidecar; open_session/set_model are the only key-bearing messages.
    for (const key of Object.keys(env)) if (/^(?:ANTHROPIC|OPENAI|GEMINI|DEEPSEEK|ZAI|MOONSHOT|KIMI|MINIMAX|QWEN|XAI)_/u.test(key)) delete env[key];
    const connection = new RuntimeConnection(this);
    connection.start(launch, this.storageDirectory, env);
    const helloId = `host-${randomUUID()}`;
    const reply = await this.request(connection, { type: "hello", id: helloId }, helloId, TivanoCodeRuntimeHost.handshakeTimeoutMs).catch(() => null);
    const version = obj(reply?.data)?.protocol;
    if (!reply || reply.success !== true) {
      connection.terminate();
      throw new TivanoCodeRuntimeError("handshake", `The Tivano Code runtime did not answer when it started.\n${connection.stderrTail.trim()}`.trim());
    }
    if (version !== TivanoCodeRuntimeHost.protocolVersion) {
      connection.terminate();
      throw new TivanoCodeRuntimeError("protocol", "The Tivano Code runtime does not match this version of Tivano.");
    }
    this.connection = connection;
    return connection;
  }

  request(connection: RuntimeConnection, message: Json, id: string | number, timeoutMs: number): Promise<Json> {
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        connection.pending.delete(id);
        connection.write({ type: "close_session", id: `timeout-${randomUUID()}`, session: message.session });
        reject(new TivanoCodeRuntimeError("handshake", `Timed out waiting for the Tivano Code runtime (${String(message.type)}).`));
      }, timeoutMs);
      timer.unref();
      connection.pending.set(id, { timer, resolve: (value) => {
        clearTimeout(timer);
        if (value) resolvePromise(value);
        else reject(new TivanoCodeRuntimeError("handshake", "The Tivano Code runtime exited before answering."));
      } });
      if (!connection.write(message)) {
        connection.pending.delete(id);
        clearTimeout(timer);
        reject(new TivanoCodeRuntimeError("handshake", "The Tivano Code runtime connection is closed."));
      }
    });
  }

  route(connection: RuntimeConnection, message: Json): void {
    const session = str(message.session);
    if (session) {
      connection.channels.get(session)?.deliver(message);
      if (message.type === "response" && message.id !== undefined) this.resolvePending(connection, message);
      return;
    }
    if (message.type === "response") this.resolvePending(connection, message);
  }

  private resolvePending(connection: RuntimeConnection, message: Json): void {
    const id = message.id;
    if ((typeof id !== "string" && typeof id !== "number")) return;
    const pending = connection.pending.get(id);
    if (!pending) return;
    connection.pending.delete(id);
    clearTimeout(pending.timer);
    pending.resolve(message);
  }

  channelClosed(connection: RuntimeConnection, _channel: TivanoCodeRuntimeChannel): void {
    if (connection.channels.size > 0 || connection.exited) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.connection === connection && connection.channels.size === 0) this.shutdown();
    }, TivanoCodeRuntimeHost.idleTimeoutMs);
    this.idleTimer.unref();
  }

  connectionFinished(connection: RuntimeConnection): void {
    if (this.connection === connection) this.connection = null;
  }

  shutdown(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const connection = this.connection;
    this.connection = null;
    connection?.terminate();
  }
}
