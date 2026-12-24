// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// GitHub Copilot CLI JSON-RPC wire framing translated from Tivano for macOS
// v3.5.1:
//   Tivano/Core/Support/StdioFramer.swift (Framing.contentLength)
//   Tivano/Core/Support/StdioProcess.swift (Content-Length writer)
//   Tivano/Core/Support/JSONRPC.swift
// The message semantics reuse the shared ACP JSON-RPC implementation; only
// the byte framing is Copilot's SDK framing. The 16 MiB frame cap and the
// skip-header-without-Content-Length behavior are deliberately preserved.

import {
  classifyAcpMessage,
  type AcpWireMessage,
} from "./acpProtocol";
import {
  ProtocolError,
  type SizedWireFrame,
  type WireCodec,
  type WireFeedResult,
} from "./stdioFrames";

export const COPILOT_FRAME_BYTES = 16 * 1024 * 1024;
const SEPARATOR = Buffer.from("\r\n\r\n", "ascii");

function contentLength(header: string): number | null {
  for (const line of header.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    if (line.slice(0, colon).trim().toLowerCase() !== "content-length") continue;
    const length = Number(line.slice(colon + 1).trim());
    if (!Number.isInteger(length) || length < 0 || !Number.isSafeInteger(length)) return null;
    return length;
  }
  return null;
}

function tooLarge(): ProtocolError {
  return new ProtocolError("The agent sent a message over 16 MB.", "FRAME_TOO_LARGE");
}

/** Incremental Content-Length framer. Like StdioFramer, a header block that
 *  carries no valid Content-Length is discarded and scanning resumes at the
 *  next CRLFCRLF boundary; malformed JSON remains fatal to the connection. */
export class CopilotContentLengthDecoder {
  private buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private bodyLength: number | null = null;
  private framePrefixBytes = 0;
  private finished = false;

  constructor(private readonly maxFrameBytes = COPILOT_FRAME_BYTES) {}

  get pendingBytes(): number {
    return this.buffer.length;
  }

  feedResult(chunk: Uint8Array): {
    bodies: { text: string; byteLength: number }[];
    error?: ProtocolError;
  } {
    const bodies: { text: string; byteLength: number }[] = [];
    this.buffer = this.buffer.length
      ? Buffer.concat([this.buffer, Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)])
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);

    for (;;) {
      if (this.bodyLength === null) {
        const headerEnd = this.buffer.indexOf(SEPARATOR);
        if (headerEnd < 0) {
          if (this.buffer.length > this.maxFrameBytes) return { bodies, error: tooLarge() };
          break;
        }
        if (headerEnd + SEPARATOR.length > this.maxFrameBytes) return { bodies, error: tooLarge() };
        const headerBytes = headerEnd + SEPARATOR.length;
        const header = this.buffer.subarray(0, headerEnd).toString("utf8");
        this.buffer = this.buffer.subarray(headerEnd + SEPARATOR.length);
        const length = contentLength(header);
        if (length === null) continue;
        if (length > this.maxFrameBytes) return { bodies, error: tooLarge() };
        this.bodyLength = length;
        this.framePrefixBytes = headerBytes;
      }

      const needed = this.bodyLength;
      if (this.buffer.length < needed) break;
      const body = this.buffer.subarray(0, needed);
      this.buffer = this.buffer.subarray(needed);
      const byteLength = this.framePrefixBytes + needed;
      this.bodyLength = null;
      this.framePrefixBytes = 0;
      try {
        bodies.push({ text: new TextDecoder("utf-8", { fatal: true }).decode(body), byteLength });
      } catch {
        return { bodies, error: new ProtocolError("invalid UTF-8 in frame", "BAD_UTF8") };
      }
    }
    return { bodies };
  }

  finish(): void {
    if (this.finished) return;
    this.finished = true;
    if (this.buffer.length > 0 || this.bodyLength !== null)
      throw new ProtocolError("EOF with a truncated Content-Length frame", "TRUNCATED_TAIL");
  }
}

/** Copilot JSON-RPC codec. Outbound objects carry jsonrpc:"2.0" behind a
 *  decimal Content-Length header exactly as StdioProcess.swift writes them. */
export class CopilotWireCodec implements WireCodec<AcpWireMessage> {
  private readonly frames: CopilotContentLengthDecoder;
  constructor(maxFrameBytes = COPILOT_FRAME_BYTES, private readonly strict = false) {
    this.frames = new CopilotContentLengthDecoder(maxFrameBytes);
  }
  get pendingBytes(): number {
    return this.frames.pendingBytes;
  }
  feed(chunk: Uint8Array): AcpWireMessage[] {
    const result = this.feedResult(chunk);
    if (result.error) throw result.error;
    return result.frames.map((entry) => entry.frame);
  }
  feedResult(chunk: Uint8Array): WireFeedResult<AcpWireMessage> {
    const decoded = this.frames.feedResult(chunk);
    const frames: SizedWireFrame<AcpWireMessage>[] = [];
    for (const body of decoded.bodies) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(body.text);
      } catch {
        return { frames, error: new ProtocolError("The agent sent invalid JSON on its protocol output.", "BAD_JSON") };
      }
      try {
        frames.push({ frame: classifyAcpMessage(parsed, this.strict), byteLength: body.byteLength });
      } catch (err) {
        // Copilot uses JSONRPCConnection's non-strict mode: malformed legacy
        // envelopes are ignored as forward-compatible input, while malformed
        // JSON itself stays fatal. Strict tests may opt into fatal validation.
        if (this.strict) return { frames, error: err as ProtocolError };
      }
    }
    return decoded.error ? { frames, error: decoded.error } : { frames };
  }
  finish(): void {
    this.frames.finish();
  }
  encode(message: AcpWireMessage, maxFrameBytes: number): Buffer {
    if (message.kind === "response")
      throw new ProtocolError("cannot encode an inbound response shape", "BAD_ENVELOPE");
    const wire: Record<string, unknown> = { jsonrpc: "2.0" };
    switch (message.kind) {
      case "request":
        wire.id = message.id.kind === "int" ? message.id.value : message.id.value;
        wire.method = message.method;
        if (message.params !== undefined) wire.params = message.params;
        break;
      case "notification":
        wire.method = message.method;
        if (message.params !== undefined) wire.params = message.params;
        break;
      case "result":
        wire.id = message.id.kind === "int" ? message.id.value : message.id.value;
        wire.result = message.result;
        break;
      case "error":
        wire.id = message.id.kind === "int" ? message.id.value : message.id.value;
        wire.error = message.error;
        break;
    }
    const body = Buffer.from(JSON.stringify(wire), "utf8");
    if (body.byteLength > maxFrameBytes)
      throw new ProtocolError(`outbound frame exceeds ${maxFrameBytes} bytes`, "FRAME_TOO_LARGE");
    return Buffer.concat([Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, "ascii"), body]);
  }
}

export function copilotWireCodec(maxFrameBytes = COPILOT_FRAME_BYTES, strict = false): WireCodec<AcpWireMessage> {
  return new CopilotWireCodec(maxFrameBytes, strict);
}
