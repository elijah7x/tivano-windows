// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-84: MCP streamable-HTTP session recovery, OAuth refresh/sign-out races,
// and run-wide stdio process cleanup. Synthetic servers/processes only.

import { spawn, spawnSync } from "node:child_process";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { McpHttpSessionRecovery } from "../src/main/mcpHttpSessionRecovery";
import {
  hasLiveMcpProcesses,
  terminateMcpProcessesAndWait,
  trackMcpProcess,
} from "../src/main/mcpLiveProcesses";
import {
  McpOAuthSession,
  memoryMcpOAuthCredentialStore,
} from "../src/main/mcpOAuthSession";
import { probeMcpServer } from "../src/main/mcpService";

const servers: Server[] = [];
afterEach(() => {
  while (servers.length) servers.pop()!.close();
});

function listen(server: Server): Promise<number> {
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve((server.address() as { port: number }).port);
    });
  });
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (chunk) => {
      body += String(chunk);
    });
    req.on("end", () => resolve(body));
  });
}

describe("P2-84 MCPHTTP session recovery", () => {
  it("shares one initialization between concurrent callers", async () => {
    const recovery = new McpHttpSessionRecovery();
    let calls = 0;
    let open = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const initialize = async () => {
      calls += 1;
      if (open) throw new Error("initialization overlapped");
      open = true;
      await gate;
      open = false;
      return "shared-session";
    };
    const first = recovery.ensureSession(initialize);
    const second = recovery.ensureSession(initialize);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toBe(1);
    release();
    await expect(Promise.all([first, second])).resolves.toEqual([
      "shared-session",
      "shared-session",
    ]);
    expect(calls).toBe(1);
  });

  it("cancelling one waiter leaves the shared initialization alive", async () => {
    const recovery = new McpHttpSessionRecovery();
    let calls = 0;
    let finish!: (session: string) => void;
    const initialize = async () => {
      calls += 1;
      return await new Promise<string>((resolve) => {
        finish = resolve;
      });
    };
    const cancelled = new AbortController();
    const first = recovery.ensureSession(initialize, cancelled.signal);
    const second = recovery.ensureSession(initialize);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toBe(1);
    cancelled.abort();
    await expect(first).rejects.toMatchObject({ name: "McpHttpSessionCancelledError" });
    finish("shared-after-cancel");
    await expect(second).resolves.toBe("shared-after-cancel");
    expect(calls).toBe(1);
  });

  it("invalidates only the exact failed session", async () => {
    const recovery = new McpHttpSessionRecovery();
    let next = 0;
    const initialize = async () => `s${++next}`;
    expect(await recovery.ensureSession(initialize)).toBe("s1");
    recovery.invalidateIfCurrent("not-current");
    expect(await recovery.ensureSession(initialize)).toBe("s1");
    expect(next).toBe(1);
    recovery.invalidateIfCurrent("s1");
    expect(await recovery.ensureSession(initialize)).toBe("s2");
    expect(next).toBe(2);
  });

  it("a 404 carrying the old Mcp-Session-Id re-initializes and retries once", async () => {
    let initializeCount = 0;
    let toolsCount = 0;
    const deleted: string[] = [];
    const server = createServer((req, res) => {
      if (req.method === "DELETE") {
        deleted.push(String(req.headers["mcp-session-id"] ?? ""));
        res.writeHead(204).end();
        return;
      }
      void readBody(req).then((body) => {
        const msg = JSON.parse(body) as { method?: string; id?: number };
        if (msg.method === "initialize") {
          initializeCount += 1;
          res.writeHead(200, {
            "content-type": "application/json",
            "mcp-session-id": `s${initializeCount}`,
          });
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              serverInfo: { name: "restartable", version: "1" },
            },
          }));
          return;
        }
        if (msg.method === "notifications/initialized") {
          res.writeHead(202).end();
          return;
        }
        if (msg.method === "tools/list") {
          toolsCount += 1;
          if (req.headers["mcp-session-id"] === "s1") {
            res.writeHead(404).end();
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { tools: [{ name: "alpha", inputSchema: { type: "object" } }] },
          }));
          return;
        }
        res.writeHead(400).end();
      });
    });
    const port = await listen(server);
    const result = await probeMcpServer(
      { transport: "http", url: `http://127.0.0.1:${port}/mcp`, command: "", args: [] },
      8000,
    );
    expect(result.status).toBe("connected");
    if (result.status === "connected") {
      expect(result.tools.map((tool) => tool.name)).toEqual(["alpha"]);
    }
    expect(initializeCount).toBe(2);
    expect(toolsCount).toBe(2);
    expect(deleted).toEqual(["s2"]);
  });

  it("a persistent expired session does not retry forever", async () => {
    let initializeCount = 0;
    let toolsCount = 0;
    const server = createServer((req, res) => {
      if (req.method === "DELETE") {
        res.writeHead(204).end();
        return;
      }
      void readBody(req).then((body) => {
        const msg = JSON.parse(body) as { method?: string; id?: number };
        if (msg.method === "initialize") {
          initializeCount += 1;
          res.writeHead(200, {
            "content-type": "application/json",
            "mcp-session-id": `s${initializeCount}`,
          });
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "2025-06-18", capabilities: {} },
          }));
          return;
        }
        if (msg.method === "notifications/initialized") {
          res.writeHead(202).end();
          return;
        }
        if (msg.method === "tools/list") {
          toolsCount += 1;
          res.writeHead(404).end();
          return;
        }
        res.writeHead(400).end();
      });
    });
    const port = await listen(server);
    const result = await probeMcpServer(
      { transport: "http", url: `http://127.0.0.1:${port}/mcp`, command: "", args: [] },
      8000,
    );
    expect(result.status).toBe("error");
    if (result.status === "error") expect(result.reason).toContain("HTTP 404");
    expect(initializeCount).toBe(2);
    expect(toolsCount).toBe(2);
  });
});

describe("P2-84 MCPOAuth refresh/sign-out generation race", () => {
  function seeded(expiresIn: number) {
    const store = memoryMcpOAuthCredentialStore();
    const endpointCalls: Array<Array<readonly [string, string]>> = [];
    let endpointGate: Promise<void> = Promise.resolve();
    let openEndpoint: () => void = () => {};
    const oauth = new McpOAuthSession(store, async (_url, fields) => {
      endpointCalls.push(fields);
      await endpointGate;
      return {
        statusCode: 200,
        data: JSON.stringify({
          access_token: "new-access",
          refresh_token: "new-refresh",
          expires_in: 3600,
        }),
      };
    });
    oauth.storeSession({
      serverID: "server",
      accessToken: "old-access",
      refreshToken: "old-refresh",
      expiresIn,
      tokenEndpoint: "https://oauth.example/token",
      clientID: "client",
      clientSecret: "secret",
      resource: "https://mcp.example/",
    });
    return {
      store,
      oauth,
      calls: () => endpointCalls,
      holdEndpoint: () => {
        endpointGate = new Promise<void>((resolve) => {
          openEndpoint = resolve;
        });
      },
      releaseEndpoint: () => openEndpoint(),
    };
  }

  it("a still-valid token does not contact the token endpoint", async () => {
    const rig = seeded(3600);
    await expect(rig.oauth.accessToken("server")).resolves.toBe("old-access");
    expect(rig.calls()).toEqual([]);
  });

  it("concurrent expiring-token reads share one refresh flight", async () => {
    const rig = seeded(1);
    rig.holdEndpoint();
    const first = rig.oauth.accessToken("server");
    const second = rig.oauth.accessToken("server");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(rig.calls()).toHaveLength(1);
    rig.releaseEndpoint();
    await expect(Promise.all([first, second])).resolves.toEqual(["new-access", "new-access"]);
    const stored = JSON.parse(rig.store.read("server", "oauth") ?? "{}") as {
      access_token?: string;
      refresh_token?: string;
    };
    expect(stored.access_token).toBe("new-access");
    expect(stored.refresh_token).toBe("new-refresh");
  });

  it("signing out while refresh is in flight stays signed out", async () => {
    const rig = seeded(1);
    rig.holdEndpoint();
    const pending = rig.oauth.accessToken("server");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(rig.calls()).toHaveLength(1);
    rig.oauth.signOut("server");
    rig.releaseEndpoint();
    await expect(pending).rejects.toMatchObject({ code: "signedOut" });
    expect(rig.oauth.isSignedIn("server")).toBe(false);
    expect(rig.store.read("server", "oauth")).toBeUndefined();
    await expect(rig.oauth.accessToken("server")).rejects.toMatchObject({ code: "signedOut" });
  });

  it("an expired session without a refresh token is signed out, not refreshed", async () => {
    const store = memoryMcpOAuthCredentialStore();
    const oauth = new McpOAuthSession(store, async () => {
      throw new Error("endpoint must not be called");
    });
    oauth.storeSession({
      serverID: "server",
      accessToken: "old-access",
      expiresIn: 1,
      tokenEndpoint: "https://oauth.example/token",
      clientID: "client",
    });
    await expect(oauth.accessToken("server")).rejects.toMatchObject({ code: "signedOut" });
  });
});

describe("P2-84 MCPLiveProcesses quit cleanup", () => {
  const pidAlive = (pid: number): boolean => {
    if (process.platform === "win32") {
      // Acceptance evidence is the operating-system process list, not merely
      // Node's exit event: a reaped root must not leave a grandchild behind.
      const listed = spawnSync(
        "tasklist",
        ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"],
        { encoding: "utf8", windowsHide: true },
      );
      return String(listed.stdout ?? "")
        .split(/\r?\n/)
        .some((line) => {
          const match = /^"[^"]*","(\d+)"/.exec(line);
          return match !== null && Number(match[1]) === pid;
        });
    }
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("terminates a tracked MCP child and confirms its pid is gone", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    trackMcpProcess(child);
    expect(hasLiveMcpProcesses()).toBe(true);
    const unconfirmed = await terminateMcpProcessesAndWait();
    expect(unconfirmed).toEqual([]);
    expect(hasLiveMcpProcesses()).toBe(false);
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    if (child.pid) expect(pidAlive(child.pid)).toBe(false);
  });

  it("Windows cleanup kills the server's child process tree, not only the root", async () => {
    if (process.platform !== "win32") return;
    const script = [
      'const { spawn } = require("node:child_process");',
      'const g = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
      "console.log(g.pid);",
      "setInterval(() => {}, 1000);",
    ].join(" ");
    const child = spawn(process.execPath, ["-e", script], {
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    trackMcpProcess(child);
    let output = "";
    child.stdout?.on("data", (chunk) => {
      output += String(chunk);
    });
    let grandchildPid = 0;
    for (let i = 0; i < 100 && !grandchildPid; i++) {
      grandchildPid = Number(output.trim().split(/\s+/)[0]) || 0;
      if (!grandchildPid) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(grandchildPid).toBeGreaterThan(0);
    expect(pidAlive(grandchildPid)).toBe(true);

    const unconfirmed = await terminateMcpProcessesAndWait();
    try {
      expect(unconfirmed).toEqual([]);
      if (child.pid) expect(pidAlive(child.pid)).toBe(false);
      expect(pidAlive(grandchildPid)).toBe(false);
    } finally {
      if (grandchildPid && pidAlive(grandchildPid)) {
        try {
          process.kill(grandchildPid, "SIGKILL");
        } catch {
          /* best-effort test cleanup */
        }
      }
    }
  });
});
