// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Offline OpenCode launch-discovery tests: synthetic empty files only. These
// tests never launch a CLI, inspect credentials, or touch the network.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildOpenCodeEnvironment,
  detectOpenCodeExecutable,
  validateAcpExecutable,
} from "../src/main/acpRuntimeConfig";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "tivano-acp-runtime-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function nativeName(platform: NodeJS.Platform): string {
  return platform === "win32" ? "opencode.exe" : "opencode";
}
function fakeExecutable(dir: string, platform: NodeJS.Platform): string {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const exe = join(bin, nativeName(platform));
  writeFileSync(exe, "synthetic offline executable placeholder");
  return exe;
}

describe("OpenCode ACP executable discovery", () => {
  it("prefers an explicit trusted-main executable override", async () => {
    const dir = root();
    const exe = fakeExecutable(dir, process.platform);
    expect(await detectOpenCodeExecutable({ TIVANO_OPENCODE_EXECUTABLE: exe, PATH: "" }, process.platform)).toBe(exe);
  });

  it("discovers a native executable on PATH without launching or probing it", async () => {
    const dir = root();
    const exe = fakeExecutable(dir, process.platform);
    const env = { PATH: join(dir, "bin") };
    expect(await detectOpenCodeExecutable(env, process.platform)).toBe(exe);
  });

  it("finds the native executable inside a global npm OpenCode package", async () => {
    if (process.platform !== "win32") return;
    const dir = root();
    const appData = join(dir, "Roaming");
    const exe = join(appData, "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe");
    mkdirSync(dirname(exe), { recursive: true });
    writeFileSync(exe, "synthetic offline executable placeholder");
    expect(await detectOpenCodeExecutable({ PATH: "", APPDATA: appData }, "win32")).toBe(exe);
  });

  it("ignores missing entries, relative PATH components and script shims", async () => {
    const dir = root();
    writeFileSync(join(dir, "opencode.cmd"), "echo script-shim");
    expect(await detectOpenCodeExecutable({ PATH: `${join(dir, "missing")}${delimiter}relative` }, process.platform)).toBeNull();
    await expect(validateAcpExecutable(join(dir, "opencode.cmd"), process.platform)).rejects.toThrow(/script shim/);
    await expect(validateAcpExecutable("relative\\opencode.exe", "win32")).rejects.toThrow(/local absolute/);
    await expect(validateAcpExecutable("file:///C:/opencode.exe", "win32")).rejects.toThrow(/local absolute/);
    await expect(validateAcpExecutable("\\\\server\\share\\opencode.exe", "win32")).rejects.toThrow(/local absolute/);
  });
});

describe("OpenCode ACP launch environment", () => {
  it("prepends the executable directory while inheriting the login environment", () => {
    const dir = root();
    const exe = fakeExecutable(dir, process.platform);
    const env = buildOpenCodeEnvironment(exe, { PATH: "existing-path", MARKER: "synthetic" }, process.platform);
    expect(env.MARKER).toBe("synthetic");
    const key = process.platform === "win32" && !("PATH" in env) && "Path" in env ? "Path" : "PATH";
    expect(env[key]?.split(delimiter)[0]).toBe(join(dir, "bin"));
    expect(env[key]).toContain("existing-path");
  });
});
