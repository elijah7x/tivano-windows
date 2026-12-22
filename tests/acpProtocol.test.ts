// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// ACP wire layer tests: JSON-RPC 2.0 envelopes, typed correlation, strict
// dialect validation, bounded malformed input, and null-id error attribution.
// All messages are hand-built synthetic protocol data.

import { describe, expect, it, vi } from "vitest";
import {
  AcpJsonRpc,
  AcpWireCodec,
  acpRpcIdKey,
  classifyAcpMessage,
  parseAcpRpcId,
  type AcpWireMessage,
} from "../src/main/acpProtocol";
import { ProtocolError } from "../src/main/stdioFrames";

function feed(codec: AcpWireCodec, line: unknown): AcpWireMessage[] {
  return codec.feed(Buffer.from(`${JSON.stringify(line)}\n`, "utf8"));
}

describe("ACP protocol primitives", () => {
  it("accepts integer and string ids and keeps their typed keys distinct", () => {
    expect(parseAcpRpcId(7)).toEqual({ kind: "int", value: 7 });
    expect(parseAcpRpcId("7")).toEqual({ kind: "string", value: "7" });
    expect(acpRpcIdKey({ kind: "int", value: 7 })).not.toBe(
      acpRpcIdKey({ kind: "string", value: "7" }),
    );
    for (const bad of [1.5, "", null, true, {}, [], Number.MAX_SAFE_INTEGER + 1])
      expect(parseAcpRpcId(bad)).toBeNull();
  });

  it("classifies requests, notifications, responses and null-id protocol errors", () => {
    expect(classifyAcpMessage({ id: 3, method: "session/prompt", params: {} })).toMatchObject({
      kind: "request",
      id: { kind: "int", value: 3 },
    });
    expect(classifyAcpMessage({ method: "session/update", params: {} })).toMatchObject({
      kind: "notification",
    });
    expect(classifyAcpMessage({ id: "srv", result: { ok: true } })).toMatchObject({
      kind: "response",
      id: { kind: "string", value: "srv" },
    });
    expect(classifyAcpMessage({ id: null, error: { code: -32700, message: "parse" } })).toMatchObject({
      kind: "response",
      id: null,
    });
    expect(() => classifyAcpMessage({ id: null, result: {} })).toThrow(ProtocolError);
    expect(() => classifyAcpMessage({ id: 1, method: "x", result: {} })).toThrow(ProtocolError);
  });

  it("encodes outbound frames with jsonrpc 2.0 and decodes them in order", () => {
    const codec = new AcpWireCodec(1024);
    const bytes = codec.encode(
      { kind: "request", id: { kind: "int", value: 1 }, method: "initialize", params: { protocolVersion: 1 } },
      1024,
    );
    const wire = JSON.parse(bytes.toString("utf8").trim());
    expect(wire).toMatchObject({ jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(feed(new AcpWireCodec(1024), wire)).toHaveLength(1);
  });

  it("strict mode rejects missing jsonrpc members while compat mode accepts them", () => {
    const line = { id: 1, result: {} };
    expect(feed(new AcpWireCodec(1024, false), line)).toHaveLength(1);
    expect(() => feed(new AcpWireCodec(1024, true), line)).toThrow(/jsonrpc/);
    expect(feed(new AcpWireCodec(1024, true), { jsonrpc: "2.0", id: 1, result: {} })).toHaveLength(1);
  });

  it("rejects malformed frames and oversize lines without interpreting them", () => {
    expect(() => feed(new AcpWireCodec(1024), { method: 3 })).toThrow(ProtocolError);
    const codec = new AcpWireCodec(48);
    expect(() => codec.feed(Buffer.from(`${JSON.stringify({ method: "x", params: "y".repeat(80) })}\n`))).toThrow();
  });
});

function rpcHarness() {
  const sent: AcpWireMessage[] = [];
  const transport = {
    send(message: AcpWireMessage, ack?: (err: Error | null) => void) {
      sent.push(message);
      ack?.(null);
      return true;
    },
  };
  const hooks = {
    onServerRequest: vi.fn(),
    onNotification: vi.fn(),
    onClosed: vi.fn(),
    onFatal: vi.fn(),
  };
  return { sent, hooks, rpc: new AcpJsonRpc(transport, hooks) };
}

describe("AcpJsonRpc", () => {
  it("correlates typed ids strictly and ignores foreign or late responses", async () => {
    const { rpc, sent } = rpcHarness();
    const one = rpc.request("one", {});
    const two = rpc.request("two", {});
    expect(sent[0]).toMatchObject({ kind: "request", id: { kind: "int", value: 1 } });
    expect(sent[1]).toMatchObject({ kind: "request", id: { kind: "int", value: 2 } });
    rpc.onFrame({ kind: "response", id: { kind: "string", value: "1" }, result: { wrong: true }, error: null });
    expect(rpc.dropped).toBe(1);
    rpc.onFrame({ kind: "response", id: { kind: "int", value: 2 }, result: { ok: 2 }, error: null });
    rpc.onFrame({ kind: "response", id: { kind: "int", value: 1 }, result: { ok: 1 }, error: null });
    await expect(one).resolves.toEqual({ ok: 1 });
    await expect(two).resolves.toEqual({ ok: 2 });
  });

  it("rejects RPC errors and attributes a null-id error only to a sole pending request", async () => {
    const { rpc } = rpcHarness();
    const solo = rpc.request("solo", {});
    rpc.onFrame({
      kind: "response",
      id: null,
      result: undefined,
      error: { code: -32000, message: "solo failure" },
    });
    await expect(solo).rejects.toThrow("solo failure");
    const a = rpc.request("a", {});
    const b = rpc.request("b", {});
    rpc.onFrame({
      kind: "response",
      id: null,
      result: undefined,
      error: { code: -32700, message: "ambiguous" },
    });
    expect(rpc.dropped).toBe(1);
    rpc.failAllPending("closed");
    await expect(a).rejects.toThrow("closed");
    await expect(b).rejects.toThrow("closed");
  });

  it("times unanswered requests out and fails every pending request on close", async () => {
    const { rpc, hooks } = rpcHarness();
    await expect(rpc.request("slow", {}, { timeoutMs: 20 })).rejects.toThrow("ACP_REQUEST_TIMEOUT");
    const pending = rpc.request("never", {}, { timeoutMs: null });
    rpc.markClosed("peer exited");
    await expect(pending).rejects.toThrow("peer exited");
    expect(hooks.onClosed).toHaveBeenCalledWith("peer exited");
  });

  it("dispatches server requests and notifications without confusing them for responses", () => {
    const { rpc, hooks } = rpcHarness();
    const id = { kind: "string" as const, value: "server-1" };
    rpc.onFrame({ kind: "request", id, method: "session/request_permission", params: {} });
    rpc.onFrame({ kind: "notification", method: "session/update", params: { sessionId: "s" } });
    expect(hooks.onServerRequest).toHaveBeenCalledWith(id, "session/request_permission", {});
    expect(hooks.onNotification).toHaveBeenCalledWith("session/update", { sessionId: "s" });
  });
});
