// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Offline ACP launch-discovery tests: synthetic empty files only. These
// tests never launch a CLI, inspect credentials, or touch the network.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildCommandCodeEnvironment,
  buildDshEnvironment,
  buildDevinEnvironment,
  buildGrokEnvironment,
  buildKimiEnvironment,
  buildMiniMaxEnvironment,
  buildOpenCodeEnvironment,
  detectCommandCodeExecutable,
  detectDshExecutable,
  detectDevinExecutable,
  detectGrokExecutable,
  detectKimiExecutable,
  detectMiniMaxExecutable,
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

describe("Grok Build ACP executable discovery", () => {
  function fakeGrok(dir: string, platform: NodeJS.Platform): string {
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const exe = join(bin, platform === "win32" ? "grok.exe" : "grok");
    writeFileSync(exe, "synthetic offline executable placeholder");
    return exe;
  }

  it("prefers an explicit trusted-main executable override and then PATH discovery", async () => {
    const dir = root();
    const exe = fakeGrok(dir, process.platform);
    expect(await detectGrokExecutable({ TIVANO_GROK_EXECUTABLE: exe, PATH: "" }, process.platform)).toBe(exe);
    expect(await detectGrokExecutable({ PATH: join(dir, "bin") }, process.platform)).toBe(exe);
  });

  it("finds the official per-user Windows installer location without launching the CLI", async () => {
    if (process.platform !== "win32") return;
    const dir = root();
    const home = join(dir, "home");
    const exe = join(home, ".grok", "bin", "grok.exe");
    mkdirSync(dirname(exe), { recursive: true });
    writeFileSync(exe, "synthetic offline executable placeholder");
    expect(await detectGrokExecutable({ PATH: "", USERPROFILE: home }, "win32")).toBe(exe);
  });

  it("finds the npm global Grok package location without accepting a shim", async () => {
    if (process.platform !== "win32") return;
    const dir = root();
    const appData = join(dir, "Roaming");
    const exe = join(appData, "npm", "node_modules", "@xai-official", "grok", "bin", "grok.exe");
    mkdirSync(dirname(exe), { recursive: true });
    writeFileSync(exe, "synthetic offline executable placeholder");
    writeFileSync(join(appData, "npm", "grok.cmd"), "echo script-shim");
    expect(await detectGrokExecutable({ PATH: "", APPDATA: appData }, "win32")).toBe(exe);
  });

  it("honors GROK_HOME before the default per-user installation root", async () => {
    if (process.platform !== "win32") return;
    const dir = root();
    const customHome = join(dir, "custom-grok-home");
    const defaultHome = join(dir, "home");
    const customExe = join(customHome, "bin", "grok.exe");
    const defaultExe = join(defaultHome, ".grok", "bin", "grok.exe");
    mkdirSync(dirname(customExe), { recursive: true });
    mkdirSync(dirname(defaultExe), { recursive: true });
    writeFileSync(customExe, "synthetic offline executable placeholder");
    writeFileSync(defaultExe, "synthetic offline executable placeholder");
    expect(await detectGrokExecutable({ PATH: "", USERPROFILE: defaultHome, GROK_HOME: customHome }, "win32")).toBe(customExe);
  });

  it("refuses relative paths, URLs, UNC paths and script shims", async () => {
    const dir = root();
    writeFileSync(join(dir, "grok.cmd"), "echo script-shim");
    expect(await detectGrokExecutable({ PATH: dir }, process.platform)).toBeNull();
    await expect(validateAcpExecutable("relative\\grok.exe", "win32")).rejects.toThrow(/local absolute/);
    await expect(validateAcpExecutable("file:///C:/grok.exe", "win32")).rejects.toThrow(/local absolute/);
    await expect(validateAcpExecutable("\\\\server\\share\\grok.exe", "win32")).rejects.toThrow(/local absolute/);
  });

  it("inherits the login environment and prepends the executable directory", () => {
    const dir = root();
    const exe = fakeGrok(dir, process.platform);
    const env = buildGrokEnvironment(exe, { PATH: "existing-path", MARKER: "synthetic" }, process.platform);
    expect(env.MARKER).toBe("synthetic");
    expect(env.PATH?.split(delimiter)[0]).toBe(join(dir, "bin"));
    expect(env.PATH).toContain("existing-path");
  });
});

describe("Kimi Code ACP executable discovery", () => {
  function fakeKimi(dir: string, platform: NodeJS.Platform): string {
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const exe = join(bin, platform === "win32" ? "kimi.exe" : "kimi");
    writeFileSync(exe, "synthetic offline executable placeholder");
    return exe;
  }

  it("prefers the trusted-main override and then PATH discovery without launching", async () => {
    const dir = root();
    const exe = fakeKimi(dir, process.platform);
    expect(await detectKimiExecutable({ TIVANO_KIMI_EXECUTABLE: exe, PATH: "" }, process.platform)).toBe(exe);
    expect(await detectKimiExecutable({ PATH: join(dir, "bin") }, process.platform)).toBe(exe);
  });

  it("finds a native npm package executable but never accepts the .cmd shim", async () => {
    if (process.platform !== "win32") return;
    const dir = root();
    const appData = join(dir, "Roaming");
    const exe = join(appData, "npm", "node_modules", "@moonshot-ai", "kimi-code", "bin", "kimi.exe");
    mkdirSync(dirname(exe), { recursive: true });
    writeFileSync(exe, "synthetic offline executable placeholder");
    writeFileSync(join(appData, "npm", "kimi.cmd"), "echo script-shim");
    expect(await detectKimiExecutable({ PATH: "", APPDATA: appData }, "win32")).toBe(exe);
    await expect(validateAcpExecutable(join(appData, "npm", "kimi.cmd"), "win32")).rejects.toThrow(/script shim/);
  });

  it("inherits the login environment and prepends the executable directory", () => {
    const dir = root();
    const exe = fakeKimi(dir, process.platform);
    const env = buildKimiEnvironment(exe, { PATH: "existing-path", MARKER: "synthetic" }, process.platform);
    expect(env.MARKER).toBe("synthetic");
    expect(env.PATH?.split(delimiter)[0]).toBe(join(dir, "bin"));
    expect(env.PATH).toContain("existing-path");
  });
});

describe("P2-92 ACP executable discovery", () => {
  function fakeSimpleExecutable(dir: string, executable: string): string {
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const exe = join(bin, process.platform === "win32" ? `${executable}.exe` : executable);
    writeFileSync(exe, "synthetic offline executable placeholder");
    return exe;
  }

  it("discovers Command Code, MiniMax Code and DeepSeek Harness only as native executables", async () => {
    const dir = root();
    for (const [executable, detect, override] of [
      ["cmd", detectCommandCodeExecutable, "TIVANO_COMMANDCODE_EXECUTABLE"],
      ["mcode", detectMiniMaxExecutable, "TIVANO_MINIMAX_EXECUTABLE"],
      ["dsh", detectDshExecutable, "TIVANO_DSH_EXECUTABLE"],
    ] as const) {
      const exe = fakeSimpleExecutable(dir, executable);
      expect(await detect({ [override]: exe, PATH: "" }, process.platform)).toBe(exe);
      expect(await detect({ PATH: join(dir, "bin") }, process.platform)).toBe(exe);
      writeFileSync(join(dir, "bin", `${executable}.cmd`), "echo script-shim");
    }
  });

  it("does not mistake the Windows command processor in System32 for Command Code", async () => {
    if (process.platform !== "win32") return;
    const dir = root();
    const systemRoot = join(dir, "Windows");
    const system32 = join(systemRoot, "System32");
    mkdirSync(system32, { recursive: true });
    writeFileSync(join(system32, "cmd.exe"), "synthetic windows command processor placeholder");
    const exe = fakeSimpleExecutable(dir, "cmd");
    expect(await detectCommandCodeExecutable({
      PATH: `${system32}${delimiter}${join(dir, "bin")}`,
      SystemRoot: systemRoot,
    }, "win32")).toBe(exe);
    expect(await detectCommandCodeExecutable({ PATH: system32, SystemRoot: systemRoot }, "win32")).toBeNull();
  });

  it("builds ordinary inherited environments and removes injected Git config rows for dsh", () => {
    const dir = root();
    const cmd = fakeSimpleExecutable(dir, "cmd");
    const mcode = fakeSimpleExecutable(dir, "mcode");
    const dsh = fakeSimpleExecutable(dir, "dsh");
    for (const env of [
      buildCommandCodeEnvironment(cmd, { PATH: "existing-path", MARKER: "synthetic" }, process.platform),
      buildMiniMaxEnvironment(mcode, { PATH: "existing-path", MARKER: "synthetic" }, process.platform),
      buildDshEnvironment(dsh, { PATH: "existing-path", MARKER: "synthetic" }, process.platform),
    ]) {
      expect(env.MARKER).toBe("synthetic");
      expect(env.PATH).toContain("existing-path");
    }
    const dshEnv = buildDshEnvironment(dsh, {
      PATH: "existing-path",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "credential.helper",
      GIT_CONFIG_VALUE_0: "synthetic",
    }, process.platform);
    expect(dshEnv.GIT_CONFIG_COUNT).toBeUndefined();
    expect(dshEnv.GIT_CONFIG_KEY_0).toBeUndefined();
    expect(dshEnv.GIT_CONFIG_VALUE_0).toBeUndefined();
  });
});


describe("P2-93 Devin ACP executable discovery", () => {
  function fakeDevin(dir: string): string {
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const exe = join(bin, process.platform === "win32" ? "devin.exe" : "devin");
    writeFileSync(exe, "synthetic offline executable placeholder");
    return exe;
  }

  it("prefers the trusted-main override and then PATH without launching the CLI", async () => {
    const dir = root();
    const exe = fakeDevin(dir);
    expect(await detectDevinExecutable({ TIVANO_DEVIN_EXECUTABLE: exe, PATH: "" }, process.platform)).toBe(exe);
    expect(await detectDevinExecutable({ PATH: join(dir, "bin") }, process.platform)).toBe(exe);
  });

  it("checks bounded per-user native install locations and refuses script shims", async () => {
    if (process.platform !== "win32") return;
    const dir = root();
    const home = join(dir, "home");
    const exe = join(home, ".local", "bin", "devin.exe");
    mkdirSync(dirname(exe), { recursive: true });
    writeFileSync(exe, "synthetic offline executable placeholder");
    writeFileSync(join(dir, "devin.cmd"), "echo script-shim");
    expect(await detectDevinExecutable({ PATH: dir, USERPROFILE: home }, "win32")).toBe(exe);
    await expect(validateAcpExecutable(join(dir, "devin.cmd"), "win32")).rejects.toThrow(/script shim/);
  });

  it("finds the official Windows installer entrypoints under LOCALAPPDATA", async () => {
    if (process.platform !== "win32") return;
    const dir = root();
    const localAppData = join(dir, "LocalAppData");
    const exe = join(localAppData, "devin", "cli", "bin", "devin.exe");
    mkdirSync(dirname(exe), { recursive: true });
    writeFileSync(exe, "synthetic offline executable placeholder");
    expect(await detectDevinExecutable({ PATH: "", LOCALAPPDATA: localAppData }, "win32")).toBe(exe);

    const legacyDir = root();
    const legacyAppData = join(legacyDir, "LocalAppData");
    const legacyExe = join(legacyAppData, "devin", "bin", "devin.exe");
    mkdirSync(dirname(legacyExe), { recursive: true });
    writeFileSync(legacyExe, "synthetic offline executable placeholder");
    expect(await detectDevinExecutable({ PATH: "", LOCALAPPDATA: legacyAppData }, "win32")).toBe(legacyExe);
  });

  it("does not invent npm or Program Files install locations for Devin", async () => {
    if (process.platform !== "win32") return;
    const dir = root();
    const appData = join(dir, "AppData");
    const programFiles = join(dir, "Program Files");
    for (const exe of [
      join(appData, "npm", "devin.exe"),
      join(programFiles, "Devin", "devin.exe"),
    ]) {
      mkdirSync(dirname(exe), { recursive: true });
      writeFileSync(exe, "synthetic offline executable placeholder");
    }
    expect(await detectDevinExecutable({ PATH: "", APPDATA: appData, ProgramFiles: programFiles }, "win32")).toBeNull();
  });

  it("inherits the login environment and prepends the executable directory", () => {
    const dir = root();
    const exe = fakeDevin(dir);
    const env = buildDevinEnvironment(exe, { PATH: "existing-path", MARKER: "synthetic" }, process.platform);
    expect(env.MARKER).toBe("synthetic");
    expect(env.PATH?.split(delimiter)[0]).toBe(join(dir, "bin"));
    expect(env.PATH).toContain("existing-path");
  });
});
