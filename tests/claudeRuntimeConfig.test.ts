// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Claude runtime resolution: executable validation, honest fixture/real modes,
// bounded child environments and script-shim/UNC refusals.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildClaudeFixtureEnv,
  buildRealClaudeEnv,
  ClaudeConfigError,
  detectClaudeExecutable,
  resolveClaudeRuntime,
  validateClaudeExecutable,
} from "../src/main/claudeRuntimeConfig";

const dirs: string[] = [];
function root(): string {
  const d = mkdtempSync(join(tmpdir(), "tivano-claudecfg-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("validateClaudeExecutable", () => {
  it("rejects relative paths, script shims, non-Claude names and missing files", () => {
    expect(() => validateClaudeExecutable("claude.exe", "win32")).toThrow(ClaudeConfigError);
    const d = root();
    const bat = join(d, "claude.bat");
    writeFileSync(bat, "@echo off");
    expect(() => validateClaudeExecutable(bat, "win32")).toThrow(/script entrypoints/);
    const wrapper = join(d, "claude-wrapper.exe");
    writeFileSync(wrapper, "x");
    expect(() => validateClaudeExecutable(wrapper, "win32")).toThrow(/native Claude Code CLI/);
    expect(() => validateClaudeExecutable(join(d, "claude.exe"), "win32")).toThrow(/not a regular file/);
  });

  it("accepts only the native claude executable and returns its physical path", () => {
    const d = root();
    const exe = join(d, "claude.exe");
    writeFileSync(exe, "MZ");
    expect(validateClaudeExecutable(exe, "win32")).toBe(realpathSync(exe));
    expect(validateClaudeExecutable(exe, "linux")).toBe(realpathSync(exe));
  });
});

describe("detectClaudeExecutable", () => {
  it("finds claude.exe on PATH before the ordinary per-user fallbacks", () => {
    const d = root();
    const bin = join(d, "bin");
    mkdirSync(bin);
    const exe = join(bin, "claude.exe");
    writeFileSync(exe, "MZ");
    expect(detectClaudeExecutable({ PATH: bin, USERPROFILE: join(d, "home") }, "win32")).toBe(realpathSync(exe));
    expect(detectClaudeExecutable({ PATH: `${bin}${delimiter}${join(d, "none")}` }, "win32")).toBe(realpathSync(exe));
  });

  it("refuses UNC probes and returns null when no native executable exists", () => {
    expect(detectClaudeExecutable({ PATH: "\\\\server\\share", USERPROFILE: root() }, "win32")).toBeNull();
    expect(detectClaudeExecutable({ PATH: "", USERPROFILE: root() }, "win32")).toBeNull();
  });
});

describe("Claude child environments", () => {
  it("fixture env is fully sandboxed and never inherits user secrets", () => {
    const env = buildClaudeFixtureEnv("/fixture-home", "win32");
    expect(env.CLAUDE_CONFIG_DIR).toBe("/fixture-home");
    expect(env.HOME).toBe("/fixture-home");
    expect(env.USERPROFILE).toBe("/fixture-home");
    expect(Object.keys(env).join("\n")).not.toMatch(/KEY|TOKEN|SECRET|PASSWORD|PROXY/i);
  });

  it("real env inherits login fields, retargets CLAUDE_CONFIG_DIR and prepends the executable directory", () => {
    const d = root();
    const exe = join(d, "bin", "claude.exe");
    const env = buildRealClaudeEnv("/account-home", exe, {
      PATH: "C:\\Windows;C\\bad",
      Path: "C:\\Windows;C:\\tools",
      ANTHROPIC_API_KEY: "fixture-secret",
      CUSTOM: "yes",
    }, "win32");
    expect(env.CLAUDE_CONFIG_DIR).toBe("/account-home");
    expect(env.CUSTOM).toBe("yes");
    // Claude owns ordinary sign-in material in its isolated config home; the
    // inherited login environment is the frozen behavior, secrets included.
    expect(env.ANTHROPIC_API_KEY).toBe("fixture-secret");
    const key = "PATH" in env ? "PATH" : "Path";
    expect(env[key]?.startsWith(join(d, "bin") + delimiter)).toBe(true);
  });
});

describe("resolveClaudeRuntime", () => {
  it("nothing set → unconfigured with the default Claude home identity", () => {
    const home = root();
    const c = resolveClaudeRuntime({ PATH: "", USERPROFILE: home }, root(), { platform: "win32" });
    expect(c.mode).toBe("unconfigured");
    expect(c.claudeHome).toBe(join(home, ".claude"));
  });

  it("fixture and explicit executable together are unsupported rather than ambiguous", () => {
    const c = resolveClaudeRuntime({
      TIVANO_CLAUDE_FIXTURE: "/f/claude.mjs",
      TIVANO_CLAUDE_EXECUTABLE: "/x/claude.exe",
    }, root(), { platform: "win32" });
    expect(c.mode).toBe("unsupported");
    expect(c.realUnavailableReason).toContain("cannot be combined");
  });

  it("fixture mode requires existing absolute .mjs and node files", () => {
    const d = root();
    const script = join(d, "claude-fixture.mjs");
    writeFileSync(script, "// synthetic fixture");
    const c = resolveClaudeRuntime({
      TIVANO_CLAUDE_FIXTURE: script,
      TIVANO_CLAUDE_NODE: process.execPath,
    }, join(d, "data"), { platform: "win32" });
    expect(c.mode).toBe("fixture");
    expect(c.fixtureScript).toBe(realpathSync(script));
    expect(c.claudeHome).toContain("claude-fixture-home");
    expect(c.cliVersion).toBe("fixture");
  });

  it("explicit real mode validates the executable and pins its environment", () => {
    const d = root();
    const exe = join(d, "claude.exe");
    writeFileSync(exe, "MZ");
    const data = join(d, "data");
    const home = join(d, "account-home");
    const c = resolveClaudeRuntime({
      TIVANO_CLAUDE_EXECUTABLE: exe,
      CLAUDE_CONFIG_DIR: home,
      PATH: "",
    }, data, { platform: "win32", treeCapability: { supported: true, platform: "win32", helperPath: "helper.exe" } });
    expect(c.mode).toBe("real");
    expect(c.executable).toBe(realpathSync(exe));
    expect(c.claudeHome).toBe(home);
    expect(c.env.CLAUDE_CONFIG_DIR).toBe(home);
    expect(c.treeCapability?.supported).toBe(true);
  });

  it("invalid explicit executables fail closed as unsupported", () => {
    const c = resolveClaudeRuntime({ TIVANO_CLAUDE_EXECUTABLE: join(root(), "missing", "claude.exe") }, root(), { platform: "win32" });
    expect(c.mode).toBe("unsupported");
    expect(c.realUnavailableReason).toContain("CLAUDE_EXECUTABLE_INVALID");
  });
});
