// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// ACP JSON-RPC 2.0 wire layer ported from Tivano for macOS v3.4.0
// (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Core/Support/JSONRPC.swift
// Unlike Codex, ACP outbound frames carry "jsonrpc":"2.0". Strict response
// validation is a capability flag: legacy dialects remain forward-compatible,
// malformed strict envelopes close the connection instead of becoming nulls.

import {
  NdjsonLineDecoder,
  ProtocolError,
  encodeJsonLine,
  type SizedWireFrame,
  type WireCodec,
  type WireFeedResult,
} from "./stdioFrames";

export class AcpRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
    readonly isLocalClose = false,
  ) {
    super(message);
    this.name = "AcpRpcError";
  }
}

export class AcpProtocolError extends Error {
  constructor(
    message: string,
    readonly code:
      | "ACP_PROTOCOL_ERROR"
      | "ACP_REQUEST_TIMEOUT"
      | "ACP_CONNECTION_CLOSED"
      | "ACP_WRITE_FAILED",
  ) {
    super(message);
    this.name = "AcpProtocolError";
  }
}

export type AcpRpcId = { kind: "int"; value: number } | { kind: "string"; value: string };

export function parseAcpRpcId(raw: unknown): AcpRpcId | null {
  if (typeof raw === "number" && Number.isInteger(raw) && Number.isSafeInteger(raw))
    return { kind: "int", value: raw };
  if (typeof raw === "string" && raw.length > 0 && raw.length <= 256)
    return { kind: "string", value: raw };
  return null;
}

/** Swift RPCID.key: int 7 and string "7" are distinct enum cases, so the
 *  typed encoding keeps the discriminator instead of using only key text. */
export function acpRpcIdKey(id: AcpRpcId): string {
  return id.kind === "int" ? `int:${id.value}` : `string:${id.value}`;
}

export function acpRpcIdWire(id: AcpRpcId): number | string {
  return id.kind === "int" ? id.value : id.value;
}

export interface AcpRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export type AcpRpcInbound =
  | { kind: "request"; id: AcpRpcId; method: string; params: unknown }
  | { kind: "response"; id: AcpRpcId | null; result: unknown; error: AcpRpcErrorObject | null }
  | { kind: "notification"; method: string; params: unknown };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseErrorObject(raw: unknown): AcpRpcErrorObject | null {
  if (!isObject(raw)) return null;
  if (typeof raw.code !== "number" || !Number.isInteger(raw.code)) return null;
  if (typeof raw.message !== "string") return null;
  return "data" in raw
    ? { code: raw.code, message: raw.message, data: raw.data }
    : { code: raw.code, message: raw.message };
}

function invalid(message: string): never {
  throw new ProtocolError(message, "BAD_ENVELOPE");
}

/** JSONRPCConnection.isValidEnvelope at v3.4.0. In non-strict mode malformed
 *  frames are ignored exactly like the Swift connection; strict mode makes
 *  them fatal through ProtocolError. */
function envelopeProblem(parsed: unknown, strict: boolean): string | null {
  if (!isObject(parsed)) return "ACP message is not an object";
  if (strict && parsed.jsonrpc !== "2.0") return "ACP message is missing jsonrpc 2.0";
  const method = parsed.method;
  if (method !== undefined) {
    if (typeof method !== "string" || method.length === 0 || method.length > 256)
      return "ACP method malformed";
    if ("result" in parsed || "error" in parsed) return "ACP method frame carries a response field";
    if ("id" in parsed && parsed.id !== null && !parseAcpRpcId(parsed.id)) return "ACP request id malformed";
    return null;
  }
  if (!("id" in parsed)) return "ACP response missing id";
  const hasResult = "result" in parsed;
  const hasError = "error" in parsed && parsed.error !== null;
  if (hasResult === hasError) return "ACP response must carry exactly one of result/error";
  if (hasError && !parseErrorObject(parsed.error)) return "ACP error object malformed";
  if (parsed.id === null) return hasError ? null : "ACP null response id without error";
  return parseAcpRpcId(parsed.id) ? null : "ACP response id malformed";
}

/** Classify one parsed line. Non-strict invalid envelopes throw the same
 *  protocol error as strict ones at the codec boundary: the compatibility
 *  leniency is only for optional extra/missing dialect fields, not for data
 *  this process cannot safely attribute. */
export function classifyAcpMessage(parsed: unknown, strict = false): AcpRpcInbound {
  const problem = envelopeProblem(parsed, strict);
  if (problem) invalid(problem);
  const o = parsed as Record<string, unknown>;
  if (typeof o.method === "string") {
    const params = "params" in o ? o.params : undefined;
    if ("id" in o && o.id !== null) {
      const id = parseAcpRpcId(o.id);
      if (!id) invalid("ACP request id malformed");
      return { kind: "request", id, method: o.method, params };
    }
    return { kind: "notification", method: o.method, params };
  }
  const error = "error" in o && o.error !== null ? parseErrorObject(o.error) : null;
  if (o.id === null) return { kind: "response", id: null, result: undefined, error };
  const id = parseAcpRpcId(o.id);
  if (!id) invalid("ACP response id malformed");
  return { kind: "response", id, result: o.result, error };
}

export type AcpRpcOutbound =
  | { kind: "request"; id: AcpRpcId; method: string; params?: unknown }
  | { kind: "notification"; method: string; params?: unknown }
  | { kind: "result"; id: AcpRpcId; result: unknown }
  | { kind: "error"; id: AcpRpcId; error: AcpRpcErrorObject };

function outboundWire(message: AcpRpcOutbound): Record<string, unknown> {
  const wire: Record<string, unknown> = { jsonrpc: "2.0" };
  switch (message.kind) {
    case "request":
      wire.id = acpRpcIdWire(message.id);
      wire.method = message.method;
      if (message.params !== undefined) wire.params = message.params;
      return wire;
    case "notification":
      wire.method = message.method;
      if (message.params !== undefined) wire.params = message.params;
      return wire;
    case "result":
      wire.id = acpRpcIdWire(message.id);
      wire.result = message.result;
      return wire;
    case "error":
      wire.id = acpRpcIdWire(message.id);
      wire.error = message.error;
      return wire;
  }
}

export type AcpWireMessage = AcpRpcInbound | AcpRpcOutbound;

export class AcpWireCodec implements WireCodec<AcpWireMessage> {
  private readonly lines: NdjsonLineDecoder;
  constructor(maxFrameBytes: number, private readonly strict = false) {
    this.lines = new NdjsonLineDecoder({ maxFrameBytes });
  }
  get pendingBytes(): number {
    return this.lines.pendingBytes;
  }
  feed(chunk: Uint8Array): AcpWireMessage[] {
    const result = this.feedResult(chunk);
    if (result.error) throw result.error;
    return result.frames.map((entry) => entry.frame);
  }
  feedResult(chunk: Uint8Array): WireFeedResult<AcpWireMessage> {
    const decoded = this.lines.feedResult(chunk);
    const frames: SizedWireFrame<AcpWireMessage>[] = [];
    for (const line of decoded.lines) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(line.text);
      } catch {
        return { frames, error: new ProtocolError("ACP frame is not valid JSON", "BAD_JSON") };
      }
      try {
        frames.push({ frame: classifyAcpMessage(parsed, this.strict), byteLength: line.byteLength });
      } catch (err) {
        return { frames, error: err as ProtocolError };
      }
    }
    return decoded.error ? { frames, error: decoded.error } : { frames };
  }
  finish(): void {
    this.lines.finish();
  }
  encode(message: AcpWireMessage, maxFrameBytes: number): Buffer {
    if (message.kind === "response")
      throw new ProtocolError("cannot encode an inbound response shape", "BAD_ENVELOPE");
    return encodeJsonLine(outboundWire(message as AcpRpcOutbound), maxFrameBytes);
  }
}

export function acpWireCodec(maxFrameBytes: number, strict = false): WireCodec<AcpWireMessage> {
  return new AcpWireCodec(maxFrameBytes, strict);
}

export interface AcpRpcHooks {
  onServerRequest(id: AcpRpcId, method: string, params: unknown): void;
  onNotification(method: string, params: unknown): void;
  onClosed(reason: string): void;
  onFatal(err: Error): void;
}

interface PendingRequest {
  method: string;
  timer: NodeJS.Timeout | null;
  resolve(result: unknown): void;
  reject(err: Error): void;
}

interface AcpTransportLike {
  send(message: AcpWireMessage, ack?: (err: Error | null) => void): boolean;
}

/**
 * Bidirectional JSON-RPC session over the injected byte transport. It owns
 * typed correlation, bounded pending requests, write acknowledgment and
 * null-id error attribution; server ids never enter the client pending table.
 */
export class AcpJsonRpc {
  private pending = new Map<string, PendingRequest>();
  private nextInt = 1;
  private closed = false;
  dropped = 0;

  constructor(
    private readonly transport: AcpTransportLike,
    private readonly hooks: AcpRpcHooks,
    private readonly opts: { maxPending?: number } = {},
  ) {}

  get isClosed(): boolean {
    return this.closed;
  }
  get pendingCount(): number {
    return this.pending.size;
  }

  private allocId(): AcpRpcId {
    return { kind: "int", value: this.nextInt++ };
  }

  request(
    method: string,
    params?: unknown,
    opts: { timeoutMs?: number | null } = {},
  ): Promise<unknown> {
    if (this.closed)
      return Promise.reject(new AcpProtocolError("ACP_CONNECTION_CLOSED: the agent process is not running", "ACP_CONNECTION_CLOSED"));
    const maxPending = this.opts.maxPending ?? 64;
    if (this.pending.size >= maxPending)
      return Promise.reject(new AcpProtocolError(`pending request limit ${maxPending} reached`, "ACP_PROTOCOL_ERROR"));
    const id = this.allocId();
    const key = acpRpcIdKey(id);
    const timeoutMs = opts.timeoutMs === undefined ? 45_000 : opts.timeoutMs;
    const promise = new Promise<unknown>((resolve, reject) => {
      const timer = timeoutMs === null
        ? null
        : setTimeout(() => {
            this.pending.delete(key);
            reject(new AcpProtocolError(`ACP_REQUEST_TIMEOUT: ${method} did not answer within ${timeoutMs} ms`, "ACP_REQUEST_TIMEOUT"));
          }, timeoutMs);
      timer?.unref();
      this.pending.set(key, { method, timer, resolve, reject });
    });
    const ok = this.transport.send({ kind: "request", id, method, params }, (err) => {
      if (!err) return;
      const pending = this.pending.get(key);
      if (!pending) return;
      this.pending.delete(key);
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new AcpProtocolError(`ACP_WRITE_FAILED: ${method} never reached the agent: ${err.message}`, "ACP_WRITE_FAILED"));
    });
    if (!ok) {
      const pending = this.pending.get(key);
      if (pending) {
        if (pending.timer) clearTimeout(pending.timer);
        this.pending.delete(key);
      }
      return Promise.reject(new AcpProtocolError(`ACP_WRITE_FAILED: could not write ${method}`, "ACP_WRITE_FAILED"));
    }
    return promise;
  }

  notify(method: string, params?: unknown): boolean {
    return !this.closed && this.transport.send({ kind: "notification", method, params });
  }

  respond(id: AcpRpcId, result: unknown, onWritten?: (err: Error | null) => void): boolean {
    return !this.closed && this.transport.send({ kind: "result", id, result }, onWritten);
  }

  respondError(id: AcpRpcId, code: number, message: string, onWritten?: (err: Error | null) => void): boolean {
    return !this.closed && this.transport.send({ kind: "error", id, error: { code, message } }, onWritten);
  }

  onFrame(message: AcpWireMessage): void {
    if (message.kind === "response") {
      this.settleResponse(message);
      return;
    }
    if (message.kind === "request") {
      this.hooks.onServerRequest(message.id, message.method, message.params);
      return;
    }
    if (message.kind === "notification") {
      this.hooks.onNotification(message.method, message.params);
      return;
    }
    this.dropped++;
  }

  private settleResponse(message: Extract<AcpRpcInbound, { kind: "response" }>): void {
    if (message.id === null) {
      if (!message.error || this.pending.size !== 1) {
        this.dropped++;
        return;
      }
      const [key, pending] = [...this.pending][0]!;
      this.pending.delete(key);
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new AcpRpcError(message.error.code, message.error.message, message.error.data));
      return;
    }
    const key = acpRpcIdKey(message.id);
    const pending = this.pending.get(key);
    if (!pending) {
      this.dropped++;
      return;
    }
    this.pending.delete(key);
    if (pending.timer) clearTimeout(pending.timer);
    if (message.error) pending.reject(new AcpRpcError(message.error.code, message.error.message, message.error.data));
    else pending.resolve(message.result);
  }

  failAllPending(reason: string): void {
    for (const [key, pending] of this.pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new AcpRpcError(-32000, reason || "The agent process exited.", undefined, true));
      this.pending.delete(key);
    }
  }

  markClosed(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.failAllPending(reason);
    this.hooks.onClosed(reason);
  }
}
