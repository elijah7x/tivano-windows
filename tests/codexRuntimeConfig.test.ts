// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-10-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Codex runtime resolution: three honest states, executable validation,
// app-private CODEX_HOME with file credential store, whitelisted child env.

import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildCodexEnv,
  CODEX_ONE_SHOT_CONFIG_ARGS,
  detectCodexExecutable,
  codexAppServerArgs,
  resolveCodexHome,
  resolveCodexRuntime,
  validateCodexExecutable,
  CodexConfigError,
} from "../src/main/codexRuntimeConfig";

const dirs: string[] = [];
function freshRoot(): string {
  const d = mkdtempSync(join(tmpdir(), "tivano-codexcfg-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** Directory links use junctions on Windows (no special privilege); file
 *  symlinks still depend on Developer Mode/admin rights, so that one host
 *  capability is detected instead of hiding implementation failures. */
function linkDir(target: string, path: string): void {
  symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
}

function hostCanSymlinkFiles(): boolean {
  if (process.platform !== "win32") return true;
  const d = mkdtempSync(join(tmpdir(), "tivano-linkprobe-"));
  dirs.push(d);
  try {
    const target = join(d, "target.txt");
    writeFileSync(target, "x");
    symlinkSync(target, join(d, "link.txt"));
    return true;
  } catch {
    return false;
  }
}
const canSymlinkFiles = hostCanSymlinkFiles();

describe("validateCodexExecutable", () => {
  it("rejects non-absolute, .cmd/.bat, and non-codex basenames", () => {
    expect(() => validateCodexExecutable("codex")).toThrow(CodexConfigError);
    const d = freshRoot();
    const bat = join(d, "codex.bat");
    writeFileSync(bat, "@echo off");
    expect(() => validateCodexExecutable(bat, "win32")).toThrow(/\.cmd\/\.bat/);
    const notCodex = join(d, "codex-wrapper.exe");
    writeFileSync(notCodex, "x");
    expect(() => validateCodexExecutable(notCodex, "win32")).toThrow(/native Codex CLI/);
  });

  it("accepts a real codex.exe (win32) and returns its physical path", () => {
    const d = freshRoot();
    const exe = join(d, "codex.exe");
    writeFileSync(exe, "MZ");
    expect(validateCodexExecutable(exe, "win32")).toBe(realpathSync(exe));
  });

  it("rejects a missing file and a directory", () => {
    const d = freshRoot();
    expect(() => validateCodexExecutable(join(d, "codex.exe"), "win32")).toThrow(/not a regular file/);
    expect(() => validateCodexExecutable(d, "win32")).toThrow();
  });
});

describe("buildCodexEnv", () => {
  it("carries CODEX_HOME + HOME-ish roots and never leaks secrets", () => {
    const env = buildCodexEnv("/data/codex-home", "linux");
    expect(env.CODEX_HOME).toBe("/data/codex-home");
    expect(env.HOME).toBe("/data/codex-home");
    for (const k of Object.keys(env)) {
      expect(k).not.toMatch(/KEY|TOKEN|SECRET|PASSWORD|PROXY/i);
    }
    expect(env.PATH).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
  });
});

describe("resolveCodexHome", () => {
  it("creates a persistent dir under dataRoot + pins file credential store", () => {
    const root = freshRoot();
    const a = resolveCodexHome(root);
    const b = resolveCodexHome(root);
    expect(a.codexHome).toBe(b.codexHome);
    expect(a.codexHomeId).toBe(b.codexHomeId);
    expect(a.codexHome).not.toBe(join(homedir(), ".codex"));
    const cfg = join(a.codexHome, "config.toml");
    expect(existsSync(cfg)).toBe(true);
    expect(readFileSync(cfg, "utf8")).toContain('cli_auth_credentials_store = "file"');
    // tmp exists and stays physically inside the home
    const tmp = join(a.codexHome, "tmp");
    expect(lstatSync(tmp).isDirectory()).toBe(true);
    expect(realpathSync(tmp).startsWith(a.codexHome)).toBe(true);
  });

  it("refuses a codex-home symlink pointing outside the data root", () => {
    const root = freshRoot();
    const outside = freshRoot();
    linkDir(outside, join(root, "codex-home"));
    expect(() => resolveCodexHome(root)).toThrow(/CODEX_HOME_UNSAFE/);
  });

  it.skipIf(!canSymlinkFiles)("refuses a config.toml that is a link to an external file", () => {
    const root = freshRoot();
    const home = join(root, "codex-home");
    mkdirSync(home);
    const external = join(freshRoot(), "victim.toml");
    writeFileSync(external, "x = 1\n");
    symlinkSync(external, join(home, "config.toml"));
    expect(() => resolveCodexHome(root)).toThrow(/CODEX_HOME_UNSAFE/);
    // the external file must be untouched
    expect(readFileSync(external, "utf8")).toBe("x = 1\n");
  });

  it("refuses an existing config that demands a non-file credential store", () => {
    const root = freshRoot();
    const home = join(root, "codex-home");
    mkdirSync(home);
    writeFileSync(join(home, "config.toml"), 'cli_auth_credentials_store = "keyring"\n');
    expect(() => resolveCodexHome(root)).toThrow(/CODEX_CONFIG_INCOMPATIBLE/);
    // never overwritten
    expect(readFileSync(join(home, "config.toml"), "utf8")).toContain("keyring");
  });

  it("accepts an existing config that already carries exactly our minimal policy", () => {
    const root = freshRoot();
    const home = join(root, "codex-home");
    mkdirSync(home);
    const content = '# ours\ncli_auth_credentials_store = "file"   # pinned\n\n';
    writeFileSync(join(home, "config.toml"), content);
    const res = resolveCodexHome(root);
    expect(res.codexHome).toBe(realpathSync(home));
    // bytes preserved verbatim — never rewritten, never appended to
    expect(readFileSync(join(home, "config.toml"), "utf8")).toBe(content);
  });

  it("accepts our policy line even without a trailing newline", () => {
    const root = freshRoot();
    const home = join(root, "codex-home");
    mkdirSync(home);
    writeFileSync(join(home, "config.toml"), 'cli_auth_credentials_store = "file"');
    expect(() => resolveCodexHome(root)).not.toThrow();
    // and the file was NOT appended to — bytes are exactly what existed
    expect(readFileSync(join(home, "config.toml"), "utf8")).toBe(
      'cli_auth_credentials_store = "file"',
    );
  });

  it.each([
    ["a different top-level key", 'model = "x"\n'],
    ["a policy inside a table", '[profiles.test]\ncli_auth_credentials_store = "file"\n'],
    ["single-quoted value", "cli_auth_credentials_store = 'file'\n"],
    ["a non-file store", 'cli_auth_credentials_store = "keyring"\n'],
    ["duplicate keys", 'cli_auth_credentials_store = "file"\ncli_auth_credentials_store = "file"\n'],
    ["an unquoted value", "cli_auth_credentials_store = file\n"],
    ["our file missing the policy (empty)", ""],
    ["a bare key with no value", "cli_auth_credentials_store\n"],
    ["junk after the value", 'cli_auth_credentials_store = "file" extra\n'],
  ])("refuses to adopt or modify an existing config carrying %s", (_why, toml) => {
    const root = freshRoot();
    const home = join(root, "codex-home");
    mkdirSync(home);
    writeFileSync(join(home, "config.toml"), toml);
    expect(() => resolveCodexHome(root)).toThrow(/CODEX_CONFIG_INCOMPATIBLE/);
    // original bytes are preserved verbatim — never appended or rewritten
    expect(readFileSync(join(home, "config.toml"), "utf8")).toBe(toml);
  });

  it("refuses a tmp entry that is a link", () => {
    const root = freshRoot();
    const home = join(root, "codex-home");
    mkdirSync(home);
    linkDir(freshRoot(), join(home, "tmp"));
    expect(() => resolveCodexHome(root)).toThrow(/CODEX_HOME_UNSAFE/);
  });
});

describe("resolveCodexRuntime", () => {
  it("nothing set → unconfigured", () => {
    const c = resolveCodexRuntime({ PATH: "" }, freshRoot());
    expect(c.mode).toBe("unconfigured");
    // argv pins the credential store too — config alone is never trusted
    // to keep the policy.
    expect(c.args).toEqual(["-c", 'cli_auth_credentials_store="file"', "app-server"]);
  });

  it("both fixture and real set → refuses to guess (unconfigured + reason)", () => {
    const c = resolveCodexRuntime(
      { TIVANO_CODEX_FIXTURE: "/f/app-server.mjs", TIVANO_CODEX_EXECUTABLE: "/x/codex.exe" },
      freshRoot(),
    );
    expect(c.mode).toBe("unconfigured");
    expect(c.realUnavailableReason).toContain("both set");
  });

  it("fixture requires absolute .mjs + absolute node", () => {
    const root = freshRoot();
    expect(
      resolveCodexRuntime({ TIVANO_CODEX_FIXTURE: "rel/app.mjs", TIVANO_CODEX_NODE: "/bin/node" }, root)
        .mode,
    ).toBe("unconfigured");
    expect(
      resolveCodexRuntime({ TIVANO_CODEX_FIXTURE: "/f/app.js", TIVANO_CODEX_NODE: "/bin/node" }, root)
        .realUnavailableReason,
    ).toContain("CODEX_FIXTURE_INVALID");
    expect(
      resolveCodexRuntime({ TIVANO_CODEX_FIXTURE: "/f/app.mjs" }, root).realUnavailableReason,
    ).toContain("CODEX_FIXTURE_INVALID");
    const ok = resolveCodexRuntime(
      { TIVANO_CODEX_FIXTURE: "/f/app-server.mjs", TIVANO_CODEX_NODE: "/bin/node" },
      root,
    );
    expect(ok.mode).toBe("fixture");
    expect(ok.fixtureScript).toBe("/f/app-server.mjs");
  });

  it("real mode reports mode:real but stays gated by the tree capability", () => {
    const d = freshRoot();
    const exe = join(d, "codex.exe");
    writeFileSync(exe, "MZ");
    const c = resolveCodexRuntime({ TIVANO_CODEX_EXECUTABLE: exe }, freshRoot());
    expect(c.mode).toBe("real");
    expect(c.executable).toBe(realpathSync(exe));
    // No Windows Job evidence on this host → unsupported stays honest.
    expect(c.treeCapability.supported).toBe(false);
    expect(c.realUnavailableReason).toContain("PROCESS_TREE_UNSUPPORTED");
  });

  it("invalid real executable degrades to unconfigured with the reason", () => {
    const c = resolveCodexRuntime(
      { TIVANO_CODEX_EXECUTABLE: "C:\\x\\codex.bat" },
      freshRoot(),
    );
    expect(c.mode).toBe("unconfigured");
    expect(c.realUnavailableReason).toContain("CODEX_EXECUTABLE_INVALID");
  });

  it("an injected attested capability is used verbatim — real mode ungated", () => {
    const d = freshRoot();
    const exe = join(d, "codex.exe");
    writeFileSync(exe, "MZ");
    const attested = {
      supported: true as const,
      platform: "win32" as const,
      mechanism: "windows-job-object" as const,
      helperPath: "D:\\pkg\\resources\\job-helper\\tivano-job-helper.exe",
      helperVersion: "1.1.0",
    };
    const c = resolveCodexRuntime(
      { TIVANO_CODEX_EXECUTABLE: exe, TIVANO_CODEX_JOB_HELPER: "D:\\evil\\fake.exe" },
      freshRoot(),
      { platform: "win32", treeCapability: attested },
    );
    expect(c.mode).toBe("real");
    expect(c.treeCapability).toBe(attested); // identity — used verbatim
    // The env helper hint was IGNORED: the attested path stands.
    expect(c.treeCapability.helperPath).toBe(attested.helperPath);
    expect(c.realUnavailableReason).toBeUndefined();
  });

  it("an injected UNSUPPORTED verdict is used verbatim too", () => {
    const d = freshRoot();
    const exe = join(d, "codex.exe");
    writeFileSync(exe, "MZ");
    const verdict = {
      supported: false as const,
      platform: "win32" as const,
      reason: "PROCESS_TREE_UNSUPPORTED: job-helper hash mismatch",
    };
    const c = resolveCodexRuntime(
      { TIVANO_CODEX_EXECUTABLE: exe },
      freshRoot(),
      { platform: "win32", treeCapability: verdict },
    );
    expect(c.mode).toBe("real");
    expect(c.treeCapability).toBe(verdict);
    expect(c.realUnavailableReason).toContain("hash mismatch");
  });
});

describe("P1-55 Codex discovery and user sign-in", () => {
  const attested = {
    supported: true as const,
    platform: "win32" as const,
    mechanism: "windows-job-object" as const,
    helperPath: "D:\pkg\resources\job-helper\tivano-job-helper.exe",
    helperVersion: "1.1.0",
  };

  it("finds a native codex.exe on PATH without probing UNC or script shims", () => {
    const d = freshRoot();
    const bin = join(d, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "codex.cmd"), "@echo off");
    const exe = join(bin, "codex.exe");
    writeFileSync(exe, "MZ");
    const pathValue = ["\\\\server\\share", "//server/share", "file:///c:/tools", bin].join(";");
    expect(detectCodexExecutable({ PATH: pathValue }, "win32")).toBe(realpathSync(exe));
  });

  it("falls back to ordinary install locations after PATH", () => {
    const d = freshRoot();
    const dir = join(d, "Codex");
    mkdirSync(dir);
    const exe = join(dir, "codex.exe");
    writeFileSync(exe, "MZ");
    expect(detectCodexExecutable({ PATH: "", ProgramFiles: d }, "win32")).toBe(realpathSync(exe));
    const home = join(freshRoot(), "home");
    const localBin = join(home, ".local", "bin");
    mkdirSync(localBin, { recursive: true });
    const localExe = join(localBin, "codex.exe");
    writeFileSync(localExe, "MZ");
    expect(detectCodexExecutable({ PATH: "", USERPROFILE: home }, "win32")).toBe(realpathSync(localExe));
    const npmPrefix = join(freshRoot(), "npm");
    const nested = join(
      npmPrefix,
      "node_modules",
      "@openai",
      "codex",
      "node_modules",
      "@openai",
      "codex-win32-x64",
      "vendor",
      "x86_64-pc-windows-msvc",
      "bin",
    );
    mkdirSync(nested, { recursive: true });
    const nestedExe = join(nested, "codex.exe");
    writeFileSync(nestedExe, "MZ");
    // The npm prefix may appear either on PATH or as APPDATA\npm; in both
    // cases only the nested native executable is accepted, never codex.cmd.
    writeFileSync(join(npmPrefix, "codex.cmd"), "@echo off");
    expect(detectCodexExecutable({ PATH: npmPrefix }, "win32")).toBe(realpathSync(nestedExe));
    expect(detectCodexExecutable({ PATH: "", APPDATA: join(npmPrefix, "..") }, "win32")).toBe(realpathSync(nestedExe));
  });

  it("an invalid explicit executable never falls through to a detected one", () => {
    const d = freshRoot();
    const bin = join(d, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "codex.exe"), "MZ");
    const c = resolveCodexRuntime(
      { TIVANO_CODEX_EXECUTABLE: join(d, "codex.bat"), PATH: bin },
      freshRoot(),
      { platform: "win32", treeCapability: attested },
    );
    expect(c.mode).toBe("unconfigured");
    expect(c.realUnavailableReason).toContain("CODEX_EXECUTABLE_INVALID");
  });

  it("forceUnconfigured ignores fixtures, explicit paths, saved paths and host discovery", () => {
    const d = freshRoot();
    const bin = join(d, "bin");
    mkdirSync(bin);
    const exe = join(bin, "codex.exe");
    writeFileSync(exe, "MZ");
    const dataRoot = freshRoot();
    const privateHome = resolveCodexHome(dataRoot);
    const c = resolveCodexRuntime(
      {
        PATH: bin,
        TIVANO_CODEX_EXECUTABLE: exe,
        TIVANO_CODEX_FIXTURE: join(d, "fixture.mjs"),
        TIVANO_CODEX_NODE: join(d, "node.exe"),
        CODEX_HOME: join(d, "user-codex-home"),
      },
      dataRoot,
      {
        platform: "win32",
        treeCapability: attested,
        savedExecutable: exe,
        forceUnconfigured: true,
      },
    );
    expect(c.mode).toBe("unconfigured");
    expect(c.configuredFrom).toBe("none");
    expect(c.executable).toBeUndefined();
    expect(c.usesUserSignIn).toBeUndefined();
    expect(c.codexHome).toBe(privateHome.codexHome);
    expect(c.codexHomeId).toBe(privateHome.codexHomeId);
    expect(c.realUnavailableReason).toBeUndefined();
  });

  it("detected real mode uses the user's Codex home and login environment", () => {
    const d = freshRoot();
    const bin = join(d, "bin");
    mkdirSync(bin);
    const exe = join(bin, "codex.exe");
    writeFileSync(exe, "MZ");
    const userHome = join(d, "user-codex-home");
    const c = resolveCodexRuntime(
      {
        PATH: bin,
        CODEX_HOME: userHome,
        OPENAI_API_KEY: "synthetic-test-key",
        USERPROFILE: d,
      },
      freshRoot(),
      { platform: "win32", treeCapability: attested },
    );
    expect(c.mode).toBe("real");
    expect(c.configuredFrom).toBe("detected");
    expect(c.executable).toBe(realpathSync(exe));
    expect(c.usesUserSignIn).toBe(true);
    expect(c.codexHome).toBe(userHome);
    expect(c.args).toEqual(["app-server"]);
    expect(c.env.CODEX_HOME).toBe(userHome);
    expect(c.env.OPENAI_API_KEY).toBe("synthetic-test-key");
    expect(c.env.HOME).not.toBe(c.codexHome);
    expect((c.env.PATH ?? c.env.Path)!.startsWith(bin)).toBe(true);
  });

  it("a UNC CODEX_HOME is never synchronously probed or adopted", () => {
    const d = freshRoot();
    const exe = join(d, "codex.exe");
    writeFileSync(exe, "MZ");
    const c = resolveCodexRuntime(
      { TIVANO_CODEX_EXECUTABLE: exe, PATH: "", CODEX_HOME: String.fromCharCode(92,92)+"server"+String.fromCharCode(92)+"share" },
      freshRoot(),
      { platform: "win32", treeCapability: attested },
    );
    expect(c.mode).toBe("real");
    expect(c.codexHome).not.toContain("server");
    expect(c.codexHome).toBe(join(homedir(), ".codex"));
  });

  it("explicit real mode defaults CODEX_HOME to the user's ~/.codex without writing it", () => {
    const d = freshRoot();
    const exe = join(d, "codex.exe");
    writeFileSync(exe, "MZ");
    const c = resolveCodexRuntime(
      { TIVANO_CODEX_EXECUTABLE: exe, PATH: "" },
      freshRoot(),
      { platform: "win32", treeCapability: attested },
    );
    expect(c.mode).toBe("real");
    expect(c.codexHome).toBe(join(homedir(), ".codex"));
    expect(c.usesUserSignIn).toBe(true);
  });
});

describe("codexAppServerArgs (P2-57 lightweight launch)", () => {
  it("regular chat keeps the pinned base args untouched", () => {
    const base = ["-c", 'cli_auth_credentials_store="file"', "app-server"];
    expect(codexAppServerArgs(base)).toEqual(base);
    expect(codexAppServerArgs(base, { lightweight: false })).toEqual(base);
    expect(codexAppServerArgs(base)).not.toBe(base);
  });

  it("lightweight launch appends the frozen oneShotConfigArguments to disable plugins, apps, and telemetry", () => {
    const base = ["-c", 'cli_auth_credentials_store="file"', "app-server"];
    const args = codexAppServerArgs(base, { lightweight: true });
    expect(args).toEqual([
      "-c",
      'cli_auth_credentials_store="file"',
      "app-server",
      "-c",
      "features.plugins=false",
      "-c",
      "features.apps=false",
      "-c",
      "analytics.enabled=false",
      "-c",
      'otel.metrics_exporter="none"',
    ]);
    expect(CODEX_ONE_SHOT_CONFIG_ARGS).toEqual([
      "-c",
      "features.plugins=false",
      "-c",
      "features.apps=false",
      "-c",
      "analytics.enabled=false",
      "-c",
      'otel.metrics_exporter="none"',
    ]);
  });
});
