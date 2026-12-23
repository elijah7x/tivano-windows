// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Copilot executable discovery tests use synthetic empty files only. They
// never launch a CLI, inspect credentials, or touch the network.

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildCopilotEnvironment,
  copilotProbeMcpArguments,
  copilotSessionMcpArgumentsForServers,
  copilotUserServerNames,
  detectCopilotExecutable,
} from "../src/main/copilotRuntimeConfig";

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tivano-copilot-runtime-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  return dir;
}
function fakeExe(dir: string, ...parts: string[]): string {
  const path = join(dir, ...parts);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "synthetic");
  return path;
}

describe("Copilot Windows runtime discovery", () => {
  it("accepts an explicit native copilot.exe path", async () => {
    const dir = tempDir();
    const exe = fakeExe(dir, "copilot.exe");
    expect(await detectCopilotExecutable({ TIVANO_COPILOT_EXECUTABLE: exe, PATH: "" }, process.platform)).toBe(exe);
  });

  it("rejects command shims, relative paths, URLs and UNC paths", async () => {
    const dir = tempDir();
    fakeExe(dir, "copilot.cmd");
    expect(await detectCopilotExecutable({ TIVANO_COPILOT_EXECUTABLE: join(dir, "copilot.cmd"), PATH: "" }, process.platform)).toBeNull();
    expect(await detectCopilotExecutable({ TIVANO_COPILOT_EXECUTABLE: "copilot.exe", PATH: "" }, process.platform)).toBeNull();
    expect(await detectCopilotExecutable({ TIVANO_COPILOT_EXECUTABLE: "file:///copilot.exe", PATH: "" }, process.platform)).toBeNull();
    expect(await detectCopilotExecutable({ TIVANO_COPILOT_EXECUTABLE: "\\\\server\\share\\copilot.exe", PATH: "" }, process.platform)).toBeNull();
  });

  it("finds the native win32 optional package binary below a global npm root", async () => {
    const dir = tempDir();
    const appData = join(dir, "AppData", "Roaming");
    const exe = fakeExe(dir, "AppData", "Roaming", "npm", "node_modules", "@github", "copilot-win32-x64", "copilot.exe");
    expect(await detectCopilotExecutable({ PATH: "", APPDATA: appData }, "win32")).toBe(exe);
  });

  it("finds a native PATH copilot.exe while ignoring a copilot.cmd shim", async () => {
    const dir = tempDir();
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "copilot.cmd"), "synthetic");
    const exe = join(bin, "copilot.exe");
    writeFileSync(exe, "synthetic");
    expect(await detectCopilotExecutable({ PATH: `${join(dir, "missing")}${delimiter}${bin}` }, process.platform)).toBe(exe);
  });

  it("prepends only the executable directory to the inherited login environment", () => {
    const dir = tempDir();
    const exe = fakeExe(dir, "bin", "copilot.exe");
    const env = buildCopilotEnvironment(exe, { PATH: "existing-path", MARKER: "synthetic" }, process.platform);
    expect(env.PATH?.split(delimiter)[0]).toBe(join(dir, "bin"));
    expect(env.PATH).toContain("existing-path");
    expect(env.MARKER).toBe("synthetic");
  });
});

describe("Copilot MCP launch arguments", () => {
  it("reads only user server names and disables each plus builtins", async () => {
    const home = tempDir();
    mkdirSync(join(home, ".copilot"), { recursive: true });
    writeFileSync(join(home, ".copilot", "mcp-config.json"), JSON.stringify({
      mcpServers: {
        zeta: { command: "secret-command", env: { TOKEN: "secret" } },
        alpha: { url: "https://example.invalid" },
      },
    }));
    expect(await copilotUserServerNames({ USERPROFILE: home }, "win32")).toEqual(["alpha", "zeta"]);
    expect(await copilotProbeMcpArguments({ USERPROFILE: home }, "win32")).toEqual([
      "--disable-mcp-server", "alpha",
      "--disable-mcp-server", "zeta",
      "--disable-builtin-mcps",
    ]);
  });

  it("uses no MCP arguments for missing or malformed config", async () => {
    const home = tempDir();
    expect(await copilotUserServerNames({ USERPROFILE: home }, "win32")).toEqual([]);
    mkdirSync(join(home, ".copilot"), { recursive: true });
    writeFileSync(join(home, ".copilot", "mcp-config.json"), "not json");
    expect(await copilotProbeMcpArguments({ USERPROFILE: home }, "win32")).toEqual(["--disable-builtin-mcps"]);
  });

  it("writes connected servers by stable id, disables unowned user servers, and keeps values out of argv", () => {
    const home = tempDir();
    const state = tempDir();
    mkdirSync(join(home, ".copilot"), { recursive: true });
    writeFileSync(join(home, ".copilot", "mcp-config.json"), JSON.stringify({
      mcpServers: {
        alpha: { command: "user-copy" },
        github: { url: "https://example.invalid" },
        other: { command: "other-command" },
      },
    }));
    const stale = join(state, "copilot-session-999999.json");
    writeFileSync(stale, "stale");
    const args = copilotSessionMcpArgumentsForServers([
      {
        id: "alpha",
        name: "Alpha display name",
        transport: "stdio",
        command: "alpha-command",
        args: ["--flag"],
        env: { ALPHA_TOKEN: "synthetic-secret" },
      },
      {
        id: "github",
        name: "GitHub display name",
        transport: "http",
        command: "",
        args: [],
        url: "https://mcp.example.invalid",
        headers: { Authorization: "Bearer synthetic-secret" },
      },
    ], state, { USERPROFILE: home }, "win32");
    expect(args[0]).toBe("--additional-mcp-config");
    expect(args[1]).toMatch(/^@/);
    expect(args.slice(2)).toEqual(["--disable-mcp-server", "other", "--disable-builtin-mcps"]);
    expect(args.join("\0")).not.toContain("synthetic-secret");
    const configPath = args[1]!.slice(1);
    expect(configPath).toBe(join(state, `copilot-session-${process.pid}.json`));
    const written = JSON.parse(readFileSync(configPath, "utf8")) as {
      mcpServers: Record<string, Record<string, unknown>>;
    };
    expect(Object.keys(written.mcpServers).sort()).toEqual(["alpha", "github"]);
    expect(written.mcpServers.alpha).toEqual({
      type: "local",
      command: "alpha-command",
      args: ["--flag"],
      env: { ALPHA_TOKEN: "synthetic-secret" },
      tools: ["*"],
    });
    expect(written.mcpServers.github).toEqual({
      type: "http",
      url: "https://mcp.example.invalid",
      headers: { Authorization: "Bearer synthetic-secret" },
      tools: ["*"],
    });
    expect(() => readFileSync(stale, "utf8")).toThrow();
    expect(readdirSync(state).some((name) => name.includes(".tmp-"))).toBe(false);
  });

  it("matches the frozen empty-connected-set behavior by returning no session MCP arguments", () => {
    const state = tempDir();
    expect(copilotSessionMcpArgumentsForServers([], state, { USERPROFILE: tempDir() }, "win32")).toEqual([]);
  });
});
