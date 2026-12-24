// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-59 offline runtime-host process coverage. The child is a synthetic
// protocol peer; no provider network, credential or real model is involved.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TivanoCodeRuntimeHost } from "../src/main/tivanoCodeRuntimeHost";

const roots: string[] = [];
function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function writeFakeRuntime(root: string): string {
  const script = join(root, "fake-runtime.cjs");
  writeFileSync(script, String.raw`
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString("utf8");
  for (;;) {
    const end = buffer.indexOf("\n");
    if (end < 0) break;
    const line = buffer.slice(0, end);
    buffer = buffer.slice(end + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    const write = (row) => process.stdout.write(JSON.stringify(row) + "\n");
    if (message.type === "hello") {
      write({ type: "response", id: message.id, success: true, data: { protocol: 1 } });
    } else if (message.session) {
      if (message.type === "ping") {
        write({ session: message.session, type: "synthetic_event", value: message.session });
        write({ session: message.session, type: "response", id: message.id, success: true, data: { echo: message.session } });
      } else {
        write({ session: message.session, type: "response", id: message.id, success: true, data: {} });
      }
    }
  }
});
`, "utf8");
  return script;
}

describe("P1-59 shared runtime host", () => {
  it("launches one lazy child, completes the protocol-v1 hello, and routes session-scoped messages", async () => {
    const root = tmp("tivano-code-runtime-host-");
    const host = new TivanoCodeRuntimeHost({ dataRoot: root, runtimeOverride: writeFakeRuntime(root) });
    const first = await host.openChannel("pi-first");
    const second = await host.openChannel("pi-second");
    const firstEvents: unknown[] = [];
    const secondEvents: unknown[] = [];
    first.onMessage((row) => firstEvents.push(row));
    second.onMessage((row) => secondEvents.push(row));

    await expect(second.request({ type: "ping" }, 2_000)).resolves.toMatchObject({ success: true, data: { echo: "pi-second" } });
    expect(secondEvents).toContainEqual({ session: "pi-second", type: "synthetic_event", value: "pi-second" });
    expect(firstEvents).toEqual([]);
    await expect(first.request({ type: "ping" }, 2_000)).resolves.toMatchObject({ success: true, data: { echo: "pi-first" } });
    expect(firstEvents).toContainEqual({ session: "pi-first", type: "synthetic_event", value: "pi-first" });

    first.close();
    second.close();
    host.shutdown();
  });
});
