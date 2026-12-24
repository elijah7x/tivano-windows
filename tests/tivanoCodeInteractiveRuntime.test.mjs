// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-25.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P1-60 offline coverage for interactive runtime tools: Windows gate path
// comparisons, nested codemode approvals and loopback-only web fetch safety.

import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createGateHandler, outsideAccess, pathComparisonKey } from "../runtime/tivano-code/src/gate.ts";
import { safeFetch, validateUrl } from "../runtime/tivano-code/src/webSafety.ts";

const roots = [];
function tmp() {
  const dir = mkdtempSync(join(tmpdir(), "tivano-p160-gate-"));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  delete process.env.TIVANO_WEB_ALLOW_LOOPBACK_PORT;
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true });
});

function context(cwd, runtimeMode = "supervised") {
  return {
    sessionId: "session-synthetic",
    cwd,
    gate: { runtimeMode, interactionMode: "build", finalReport: false, systemPrompt: "" },
    readOnlyFiles: new Set(),
    additionalDirectories: [],
    mcpTools: [],
    mcp: null,
    hydra: null,
    model: {},
    thinkingLevel: "off",
    keyless: true,
    turnVideos: null,
    persistTodos: () => {},
    askUser: async () => ({ cancelled: true }),
  };
}

describe("P1-60 runtime gate interactive tools", () => {
  it("compares Windows drive and UNC paths case-insensitively without crossing sibling boundaries", () => {
    if (process.platform === "win32") {
      expect(pathComparisonKey(String.raw`C:\Work\Src`)).toBe(pathComparisonKey("c:/work/src"));
      const slash = String.fromCharCode(92);
      const unc = `${slash.repeat(2)}SERVER${slash}Share${slash}Dir`;
      expect(pathComparisonKey(unc)).toBe(pathComparisonKey("//server/share/dir"));
    }
    const cwd = tmp();
    const sibling = `${cwd}-sibling`;
    expect(outsideAccess("read", { path: "." }, context(cwd))).toBeUndefined();
    expect(outsideAccess("read", { path: join(sibling, "note.txt") }, context(cwd))?.kind).toBe("outsideRead");
    expect(outsideAccess("write", { path: join(sibling, "note.txt") }, context(cwd))?.kind).toBe("outsideChange");
  });

  it("does not approve the codemode container but routes nested edit calls through the same select gate", async () => {
    const cwd = tmp();
    const handler = createGateHandler(context(cwd));
    const selections = [];
    const extensionContext = {
      ui: {
        select: async (title) => {
          selections.push(title);
          return "Deny";
        },
      },
    };
    const container = await handler(
      { toolName: "codemode", toolCallId: "script-1", input: { script: "synthetic" } },
      extensionContext,
    );
    expect(container).toBeUndefined();
    expect(selections).toHaveLength(0);

    const nested = await handler(
      { toolName: "edit", toolCallId: "script-1/1", parentToolCallId: "script-1", input: { path: "inside.txt", edits: [] } },
      extensionContext,
    );
    expect(selections).toHaveLength(1);
    expect(selections[0]).toContain('"parentToolCallId":"script-1"');
    expect(selections[0]).toContain('"toolName":"edit"');
    expect(nested).toEqual({ block: true, reason: "The user declined this file change" });
  });
});

describe("P1-60 web safety", () => {
  it("rejects local and restricted destinations by default", () => {
    delete process.env.TIVANO_WEB_ALLOW_LOOPBACK_PORT;
    expect(() => validateUrl("http://127.0.0.1:9/")).toThrow(/private and restricted/iu);
    expect(() => validateUrl("http://localhost/")).toThrow(/local and internal/iu);
    expect(() => validateUrl("file:///C:/Windows/win.ini")).toThrow(/only http: and https:/iu);
  });

  it("fetches only the explicitly opened loopback fixture and follows a same-host redirect", async () => {
    const server = createServer((request, response) => {
      if (request.url === "/redirect") {
        response.writeHead(302, { location: "/text" });
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      response.end("synthetic loopback text");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    process.env.TIVANO_WEB_ALLOW_LOOPBACK_PORT = String(port);
    try {
      const direct = await safeFetch(`http://127.0.0.1:${port}/text`, { timeoutMs: 5000 });
      expect(direct.status).toBe(200);
      expect(new TextDecoder().decode(direct.body)).toBe("synthetic loopback text");
      const redirected = await safeFetch(`http://127.0.0.1:${port}/redirect`, { timeoutMs: 5000 });
      expect(redirected.status).toBe(200);
      expect(redirected.url).toContain("/text");
      await expect(safeFetch(`http://127.0.0.1:${port === 65535 ? 1 : port + 1}/text`, { timeoutMs: 250 })).rejects.toThrow();
    } finally {
      await new Promise((resolve) => server.close(() => resolve()));
    }
  });
});
