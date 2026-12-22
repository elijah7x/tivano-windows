// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Codex runtime configuration — trusted-main decisions only. Three states:
//
//   "fixture"       TIVANO_CODEX_FIXTURE=<abs .mjs> + TIVANO_CODEX_NODE=<abs>
//                   → offline app-server protocol fixture. Explicitly
//                   synthetic — never presented as a real Codex CLI.
//   "real"          explicit/saved codex.exe, or one discovered on PATH or in
//                   ordinary install locations (frozen ProviderRegistry.
//                   executable(for:) at v3.4.0, adapted to Windows)
//                   → real CLI candidate using the user's own Codex sign-in.
//                   Launch still requires the process-tree capability
//                   (Windows Job helper); until it is proven the adapter
//                   refuses to start anything real.
//   "unconfigured"  neither fixture nor real candidate → CODEX_NOT_CONFIGURED.
//
// Invariants enforced HERE, not by the renderer: an explicit executable must
// be an approved absolute native path (Windows: codex.exe only; .cmd/.bat and
// shell strings are refused); argv is fixed; discovery probes only ordinary
// local paths and never blocks on UNC/file URLs. A real launch mirrors frozen
// ProviderRegistry.environment(for:): it inherits the login environment, puts
// the executable directory on PATH and uses the user-owned CODEX_HOME (or
// ~/.codex). Tivano never reads credential files itself. Fixtures keep the
// older app-private home so synthetic runs can never touch user sign-in state.

import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, normalize, sep } from "node:path";
import {
  PROCESS_TREE_UNSUPPORTED,
  probeProcessTreeSupport,
  type ProcessTreeCapability,
} from "./providerProcessLifecycle";
import type { CodexChooseResult, CodexSetupState, CodexWriteResult } from "../shared/types";

export const CODEX_PROVIDER_ID = "codex";
/** Protocol freeze for this implementation — see docs/phase-2b-codex.md. */
export const CODEX_SCHEMA_PIN = "0.164.0+6aaac694";

/**
 * Config overrides for one-shot / background Codex runs that need no plugins,
 * apps, or telemetry (frozen CodexSession.oneShotConfigArguments).
 * Keeps cold background starts from downloading the remote plugin catalog.
 */
export const CODEX_ONE_SHOT_CONFIG_ARGS: readonly string[] = [
  "-c",
  "features.plugins=false",
  "-c",
  "features.apps=false",
  "-c",
  "analytics.enabled=false",
  "-c",
  'otel.metrics_exporter="none"',
];

export interface CodexLaunchOptions {
  /**
   * Lightweight / one-shot launch for background tasks: disables plugins,
   * apps, and telemetry while keeping regular chat launches unchanged.
   */
  lightweight?: boolean;
  /** Isolated CODEX_HOME for one account; omitted launches keep the runtime default. */
  codexHome?: string;
}

/**
 * Build the argv for a Codex launch from a pinned base argv.
 * Regular chat launches omit `lightweight` and keep `baseArgs` untouched;
 * background launches append `CODEX_ONE_SHOT_CONFIG_ARGS`.
 */
export function codexAppServerArgs(
  baseArgs: readonly string[],
  opts: CodexLaunchOptions = {},
): string[] {
  return opts.lightweight ? [...baseArgs, ...CODEX_ONE_SHOT_CONFIG_ARGS] : [...baseArgs];
}

export type CodexMode = "fixture" | "real" | "unconfigured";

export interface CodexRuntimeConfig {
  mode: CodexMode;
  /**
   * Which source produced this resolution — "fixture" (env fixture),
   * "environment" (TIVANO_CODEX_EXECUTABLE), "saved" (persisted setting)
   * or "none". Diagnostics only; routing decisions live in index.ts.
   * Optional so pre-existing hand-built configs stay valid.
   */
  configuredFrom?: "fixture" | "environment" | "saved" | "detected" | "none";
  /** real only: validated absolute executable path (physical). */
  executable?: string;
  /** fixture only: absolute fixture script + node executable. */
  fixtureScript?: string;
  fixtureNode?: string;
  /** CODEX_HOME passed to the CLI — user-owned for a real provider,
   *  app-private for fixtures and unconfigured test bootstrap. */
  codexHome: string;
  /** Stable identifier stored on thread bindings (realpath). */
  codexHomeId: string;
  /** Fixed argv for the real CLI. */
  args: string[];
  /** Whitelisted environment for the spawned process. */
  env: Record<string, string>;
  /** Process-tree capability at config time (real mode gate). */
  treeCapability: ProcessTreeCapability;
  /** Why "real" cannot launch even though it is configured. */
  realUnavailableReason?: string;
  /** True when this runtime intentionally uses the user-owned CLI sign-in. */
  usesUserSignIn?: boolean;
}

export class CodexConfigError extends Error {
  constructor(
    readonly code:
      | "CODEX_NOT_CONFIGURED"
      | "CODEX_EXECUTABLE_INVALID"
      | "CODEX_FIXTURE_INVALID"
      | "CODEX_HOME_UNSAFE"
      | "CODEX_CONFIG_INCOMPATIBLE"
      | typeof PROCESS_TREE_UNSUPPORTED,
    message: string,
  ) {
    super(message);
    this.name = "CodexConfigError";
  }
}

/**
 * Validate a candidate Codex executable path. Windows accepts ONLY a real
 * `codex.exe`; other platforms accept `codex`/`codex.exe` (real launches
 * remain gated by the process-tree capability anyway).
 */
export function validateCodexExecutable(
  candidate: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (
    typeof candidate !== "string" ||
    candidate.length === 0 ||
    candidate.length > 4000
  )
    throw new CodexConfigError(
      "CODEX_EXECUTABLE_INVALID",
      "CODEX_EXECUTABLE_INVALID: executable path is empty or over the 4000-character bound",
    );
  if (!isAbsolute(candidate) || candidate.includes("\0"))
    throw new CodexConfigError(
      "CODEX_EXECUTABLE_INVALID",
      "CODEX_EXECUTABLE_INVALID: executable must be a clean absolute path",
    );
  if (/\.(cmd|bat)$/i.test(candidate))
    throw new CodexConfigError(
      "CODEX_EXECUTABLE_INVALID",
      "CODEX_EXECUTABLE_INVALID: script entrypoints (.cmd/.bat) are refused — a native executable is required",
    );
  const base = basename(candidate);
  const baseOk =
    platform === "win32"
      ? base.toLowerCase() === "codex.exe"
      : base === "codex" || base === "codex.exe";
  if (!baseOk)
    throw new CodexConfigError(
      "CODEX_EXECUTABLE_INVALID",
      `CODEX_EXECUTABLE_INVALID: only the native Codex CLI binary is allowed (got "${base}")`,
    );
  let st;
  try {
    st = lstatSync(candidate);
  } catch {
    throw new CodexConfigError(
      "CODEX_EXECUTABLE_INVALID",
      `CODEX_EXECUTABLE_INVALID: not a regular file: ${candidate}`,
    );
  }
  if (!st.isFile())
    throw new CodexConfigError(
      "CODEX_EXECUTABLE_INVALID",
      `CODEX_EXECUTABLE_INVALID: not a regular file: ${candidate}`,
    );
  try {
    return realpathSync(candidate);
  } catch {
    throw new CodexConfigError(
      "CODEX_EXECUTABLE_INVALID",
      `CODEX_EXECUTABLE_INVALID: path cannot be resolved: ${candidate}`,
    );
  }
}

/**
 * Whitelisted child environment: app-private HOME-ish roots plus the OS
 * fields CreateProcess needs on Windows. No PATH, no API keys, no tokens,
 * no proxies — a real CLI that cannot work under this set is a lead
 * finding, not a reason to widen it here.
 */
export function buildCodexEnv(
  codexHome: string,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const env: Record<string, string> = {
    CODEX_HOME: codexHome,
    HOME: codexHome,
    USERPROFILE: codexHome,
    APPDATA: codexHome,
    LOCALAPPDATA: codexHome,
    XDG_CACHE_HOME: codexHome,
    XDG_CONFIG_HOME: codexHome,
    XDG_DATA_HOME: codexHome,
    TMPDIR: join(codexHome, "tmp"),
    TMP: join(codexHome, "tmp"),
    TEMP: join(codexHome, "tmp"),
  };
  if (platform === "win32") {
    for (const k of ["SystemRoot", "SystemDrive", "windir"]) {
      if (process.env[k]) env[k] = process.env[k]!;
    }
  }
  return env;
}

const CRED_STORE_LINE = 'cli_auth_credentials_store = "file"';

/**
 * The ONLY config.toml we accept verbatim: blank lines, full-line comments
 * and exactly one top-level `cli_auth_credentials_store = "file"`. This is
 * NOT a TOML parser — it is a restrictive shape check: any table header,
 * any other key, a duplicate key, single-quoted or differing values, or
 * any form we cannot trivially prove safe makes the file incompatible. We
 * never append to or rewrite an existing file — a foreign config keeps its
 * original bytes and the runtime refuses to adopt it.
 */
function configTomlIsSafe(content: string): boolean {
  let seen = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (line.startsWith("[")) return false; // any table — scope unverifiable
    const eq = line.indexOf("=");
    if (eq < 0) return false;
    const key = line.slice(0, eq).trim();
    const rest = line.slice(eq + 1).trim();
    if (key !== "cli_auth_credentials_store") return false;
    if (seen) return false; // duplicate key
    if (!rest.startsWith('"file"')) return false; // wrong/unsafe value form
    const tail = rest.slice(6).trim();
    if (tail !== "" && !tail.startsWith("#")) return false;
    seen = true;
  }
  return seen;
}

/**
 * Resolve (and only then create) the app-private CODEX_HOME. Hard rules:
 *
 *   · codex-home must be a REAL directory physically inside the resolved
 *     dataRoot — a symlink/junction or an out-of-root target refuses
 *     (CODEX_HOME_UNSAFE), so an attacker cannot redirect the isolated
 *     home to arbitrary user files.
 *   · config.toml must be a REAL file we own; a link refuses. We never
 *     read credential files — only this one policy file, only to enforce
 *     `cli_auth_credentials_store = "file"` (no keyring/auto fallback).
 *   · an existing config that specifies a DIFFERENT store (e.g. keyring)
 *     refuses CODEX_CONFIG_INCOMPATIBLE — we never silently override or
 *     rewrite content we didn't author.
 *   · filesystem failures propagate wrapped — only a true EEXIST on the
 *     wx-create is tolerated, and the surviving file is then re-verified.
 *   · tmp/ is created inside the home and re-verified inside the root.
 */
export function resolveCodexHome(dataRoot: string): { codexHome: string; codexHomeId: string } {
  const unsafe = (m: string) => new CodexConfigError("CODEX_HOME_UNSAFE", `CODEX_HOME_UNSAFE: ${m}`);
  let dataPhys: string;
  try {
    dataPhys = realpathSync(dataRoot);
  } catch {
    throw unsafe(`data root cannot be resolved: ${dataRoot}`);
  }
  const dir = join(dataPhys, "codex-home");
  let st;
  try {
    st = lstatSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw unsafe(`cannot inspect codex-home: ${(err as Error).message}`);
  }
  if (st?.isSymbolicLink()) throw unsafe(`codex-home must not be a link: ${dir}`);
  if (st && !st.isDirectory()) throw unsafe(`codex-home is not a directory: ${dir}`);
  if (!st) {
    try {
      mkdirSync(dir);
    } catch (err) {
      throw unsafe(`cannot create codex-home: ${(err as Error).message}`);
    }
  }
  let physical: string;
  try {
    physical = realpathSync(dir);
  } catch (err) {
    throw unsafe(`codex-home cannot be resolved: ${(err as Error).message}`);
  }
  if (physical !== dir && !physical.startsWith(dataPhys + sep))
    throw unsafe(`codex-home escapes the data root: ${physical}`);

  // config.toml — we auto-generate ONLY our fixed minimal file. An
  // existing file is accepted solely when the restricted check above
  // proves a top-level file credential-store policy; anything else is
  // CODEX_CONFIG_INCOMPATIBLE with the original bytes left untouched —
  // no appends, no rewrites (an append could land inside a table or a
  // file without a trailing newline, silently corrupting user config).
  const cfg = join(physical, "config.toml");
  let cst;
  try {
    cst = lstatSync(cfg);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw unsafe(`cannot inspect config.toml: ${(err as Error).message}`);
  }
  if (cst?.isSymbolicLink()) throw unsafe(`config.toml must not be a link: ${cfg}`);
  if (cst && !cst.isFile()) throw unsafe(`config.toml is not a regular file: ${cfg}`);
  if (!cst) {
    try {
      writeFileSync(cfg, CRED_STORE_LINE + "\n", { flag: "wx", mode: 0o600 });
    } catch (err) {
      // A genuine EEXIST means another first-run raced us — re-lstat the
      // survivor and reject links/non-files before content verification.
      if ((err as NodeJS.ErrnoException).code !== "EEXIST")
        throw unsafe(`cannot write config.toml: ${(err as Error).message}`);
      const est = lstatSync(cfg);
      if (est.isSymbolicLink() || !est.isFile())
        throw unsafe(`config.toml appeared as a non-regular/link file: ${cfg}`);
    }
  }
  let content: string;
  try {
    content = readFileSync(cfg, "utf8");
  } catch (err) {
    throw unsafe(`cannot read config.toml: ${(err as Error).message}`);
  }
  if (!configTomlIsSafe(content)) {
    throw new CodexConfigError(
      "CODEX_CONFIG_INCOMPATIBLE",
      `CODEX_CONFIG_INCOMPATIBLE: existing config.toml is not the app's minimal ` +
        `credential-store policy — refusing to adopt or modify it`,
    );
  }

  // tmp/ — created if absent, must be a real dir inside the home.
  const tmp = join(physical, "tmp");
  let tst;
  try {
    tst = lstatSync(tmp);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw unsafe(`cannot inspect tmp: ${(err as Error).message}`);
  }
  if (tst?.isSymbolicLink()) throw unsafe(`tmp must not be a link: ${tmp}`);
  if (tst && !tst.isDirectory()) throw unsafe(`tmp is not a directory: ${tmp}`);
  if (!tst) {
    try {
      mkdirSync(tmp);
    } catch (err) {
      throw unsafe(`cannot create tmp: ${(err as Error).message}`);
    }
  }
  try {
    const tmpPhys = realpathSync(tmp);
    if (!tmpPhys.startsWith(physical + sep)) throw unsafe(`tmp escapes codex-home: ${tmpPhys}`);
  } catch (err) {
    if (err instanceof CodexConfigError) throw err;
    throw unsafe(`tmp cannot be resolved: ${(err as Error).message}`);
  }
  return { codexHome: physical, codexHomeId: physical };
}

export interface CodexRuntimeSource {
  [key: string]: string | undefined;
  TIVANO_CODEX_FIXTURE?: string | undefined;
  TIVANO_CODEX_NODE?: string | undefined;
  TIVANO_CODEX_EXECUTABLE?: string | undefined;
  TIVANO_CODEX_JOB_HELPER?: string | undefined;
  /** Discovery inputs. Read in trusted main only. */
  PATH?: string | undefined;
  Path?: string | undefined;
  LOCALAPPDATA?: string | undefined;
  USERPROFILE?: string | undefined;
  APPDATA?: string | undefined;
  PROGRAMFILES?: string | undefined;
  ProgramFiles?: string | undefined;
  CODEX_HOME?: string | undefined;
}

/** True only for ordinary local absolute paths. Discovery never probes UNC,
 * file URLs or shell-like strings — a network stall must never block launch. */
function localProbePath(candidate: string, platform: NodeJS.Platform): boolean {
  if (!candidate || candidate.includes("\0")) return false;
  if (/^file:/i.test(candidate)) return false;
  if (candidate.startsWith("\\\\") || candidate.startsWith("//")) return false;
  return platform === "win32"
    ? /^[A-Za-z]:/.test(candidate) && (candidate[2] === "\\" || candidate[2] === "/")
    : candidate.startsWith("/");
}

function executableNames(platform: NodeJS.Platform): readonly string[] {
  return platform === "win32" ? ["codex.exe"] : ["codex", "codex.exe"];
}

function validateDetectedExecutable(candidate: string, platform: NodeJS.Platform): string | null {
  if (!localProbePath(candidate, platform)) return null;
  try {
    return validateCodexExecutable(candidate, platform);
  } catch {
    return null;
  }
}

function npmWindowsCodexCandidates(prefix: string): string[] {
  const pairs: readonly (readonly [string, string])[] = [
    ["codex-win32-x64", "x86_64-pc-windows-msvc"],
    ["codex-win32-arm64", "aarch64-pc-windows-msvc"],
  ];
  return pairs.map(([packageDir, triple]) =>
    join(
      prefix,
      "node_modules",
      "@openai",
      "codex",
      "node_modules",
      "@openai",
      packageDir,
      "vendor",
      triple,
      "bin",
      "codex.exe",
    ),
  );
}

/**
 * Frozen ProviderRegistry.executable(for:) discovery, adapted to Windows:
 * PATH first, then the ordinary per-user/system install locations. Only
 * native executables are candidates; .cmd/.bat shims remain launch-refused.
 * Windows npm exposes only a shim on PATH, so discovery also probes the
 * nested native executable below the npm prefix — never the shim itself.
 */
export function detectCodexExecutable(
  source: CodexRuntimeSource = {},
  platform: NodeJS.Platform = process.platform,
): string | null {
  const names = executableNames(platform);
  const pathValue = platform === "win32"
    ? source.PATH ?? source.Path ?? ""
    : source.PATH ?? "";
  for (const rawDir of pathValue.split(delimiter)) {
    const dir = rawDir.trim();
    if (!localProbePath(dir, platform)) continue;
    for (const name of names) {
      const hit = validateDetectedExecutable(join(dir, name), platform);
      if (hit) return hit;
    }
    if (platform === "win32") {
      for (const candidate of npmWindowsCodexCandidates(dir)) {
        const hit = validateDetectedExecutable(candidate, platform);
        if (hit) return hit;
      }
    }
  }
  if (platform === "win32") {
    const pf = source.ProgramFiles ?? source.PROGRAMFILES;
    const home = source.USERPROFILE;
    const fallbackDirs = [
      home ? join(home, ".local", "bin") : null,
      home ? join(home, ".npm-global", "bin") : null,
      home ? join(home, ".volta", "bin") : null,
      home ? join(home, ".bun", "bin") : null,
      home ? join(home, ".codex", "bin") : null,
      source.LOCALAPPDATA ? join(source.LOCALAPPDATA, "Programs", "codex") : null,
      source.LOCALAPPDATA ? join(source.LOCALAPPDATA, "Programs", "Codex") : null,
      home ? join(home, "AppData", "Local", "codex") : null,
      pf ? join(pf, "Codex") : null,
    ];
    const candidates = fallbackDirs.flatMap((dir) =>
      dir && localProbePath(dir, platform) ? [join(dir, "codex.exe")] : [],
    );
    const npmPrefixes = [
      source.APPDATA ? join(source.APPDATA, "npm") : null,
      home ? join(home, "AppData", "Roaming", "npm") : null,
    ];
    for (const prefix of npmPrefixes) {
      if (prefix && localProbePath(prefix, platform)) candidates.push(...npmWindowsCodexCandidates(prefix));
    }
    for (const candidate of candidates) {
      const hit = validateDetectedExecutable(candidate, platform);
      if (hit) return hit;
    }
  }
  return null;
}

/** The user-owned Codex home, mirroring ProviderAccountStore.defaultCodexHome.
 * Tivano never reads credentials from it; the CLI itself uses its own sign-in. */
export function userCodexHome(
  source: CodexRuntimeSource = {},
  platform: NodeJS.Platform = process.platform,
): string {
  const configured = source.CODEX_HOME?.trim();
  const chosen =
    configured && isAbsolute(configured) && !configured.includes("\0") && localProbePath(configured, platform)
      ? configured
      : join(homedir(), ".codex");
  return normalize(chosen);
}

/** Environment for a real Codex child. Frozen ProviderRegistry.environment(for:)
 * starts from the login environment, puts the executable directory on PATH and
 * sets CODEX_HOME; unlike the old sandboxed slice it does not manufacture a
 * private HOME or strip user provider configuration. */
export function buildRealCodexEnv(
  codexHome: string,
  executable: string,
  source: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(source)) {
    if (typeof v === "string") env[k] = v;
  }
  env.CODEX_HOME = codexHome;
  const exeDir = dirname(executable);
  const pathKey = platform === "win32" && !("PATH" in env) && "Path" in env ? "Path" : "PATH";
  const current = env[pathKey] ?? env.PATH ?? env.Path ?? "";
  env[pathKey] = current ? `${exeDir}${delimiter}${current}` : exeDir;
  return env;
}

/**
 * Resolve the runtime once, at bootstrap. Env reads happen HERE — the
 * renderer has no channel that can influence any of it.
 *
 * `opts.treeCapability`: the FINAL process-tree verdict, already
 * attested by the caller (packaged-app path → packagedJobHelper). When
 * injected it is used verbatim — the TIVANO_CODEX_JOB_HELPER environment
 * hint is ignored for support decisions (it can only feed the legacy
 * probe, which is permanently fail-closed).
 *
 * `opts.savedExecutable`: the persisted Settings path (P2N). STRICTLY
 * lower priority than every explicit env source — env fixture and env
 * executable always win, a fixture+executable conflict still refuses,
 * and the saved value never rescues a broken explicit configuration.
 * An invalid saved path degrades to unconfigured + reason; the stored
 * value itself is never deleted or substituted here.
 */
export function resolveCodexRuntime(
  source: CodexRuntimeSource,
  dataRoot: string,
  opts: {
    platform?: NodeJS.Platform;
    treeCapability?: ProcessTreeCapability;
    savedExecutable?: string;
    forceUnconfigured?: boolean;
  } = {},
): CodexRuntimeConfig {
  const platform = opts.platform ?? process.platform;
  const treeCapability =
    opts.treeCapability ??
    probeProcessTreeSupport({
      platform,
      helperPath: source.TIVANO_CODEX_JOB_HELPER ?? null,
    });

  const forceUnconfigured = opts.forceUnconfigured === true;
  const fixture = forceUnconfigured ? null : source.TIVANO_CODEX_FIXTURE?.trim() || null;
  const realExe = forceUnconfigured ? null : source.TIVANO_CODEX_EXECUTABLE?.trim() || null;
  const savedExe = forceUnconfigured ? null : opts.savedExecutable?.trim() || null;
  const detectedExe = !forceUnconfigured && !fixture && !realExe && !savedExe
    ? detectCodexExecutable(source, platform)
    : null;
  const useUserSignIn = !fixture && Boolean(realExe || savedExe || detectedExe);
  const privateHome = resolveCodexHome(dataRoot);
  const codexHome = useUserSignIn ? userCodexHome(source, platform) : privateHome.codexHome;
  const codexHomeId = useUserSignIn ? codexHome : privateHome.codexHomeId;
  const isolatedEnv = buildCodexEnv(codexHome, platform);
  const baseArgs = useUserSignIn
    ? ["app-server"]
    : ["-c", 'cli_auth_credentials_store="file"', "app-server"];
  const base: CodexRuntimeConfig = {
    mode: "unconfigured",
    configuredFrom: "none",
    codexHome,
    codexHomeId,
    args: baseArgs,
    env: isolatedEnv,
    treeCapability,
    ...(useUserSignIn ? { usesUserSignIn: true } : {}),
  };

  if (fixture && realExe) {
    return {
      ...base,
      realUnavailableReason:
        "TIVANO_CODEX_FIXTURE and TIVANO_CODEX_EXECUTABLE are both set — refusing to guess which runtime you meant",
    };
  }

  if (fixture) {
    const node = source.TIVANO_CODEX_NODE?.trim() || null;
    if (!node || !isAbsolute(node) || node.includes("\0")) {
      return {
        ...base,
        realUnavailableReason:
          "CODEX_FIXTURE_INVALID: TIVANO_CODEX_NODE must be an absolute executable path",
      };
    }
    if (!isAbsolute(fixture) || fixture.includes("\0") || !fixture.endsWith(".mjs")) {
      return {
        ...base,
        realUnavailableReason:
          "CODEX_FIXTURE_INVALID: TIVANO_CODEX_FIXTURE must be an absolute .mjs path",
      };
    }
    return {
      ...base,
      mode: "fixture",
      configuredFrom: "fixture",
      fixtureScript: fixture,
      fixtureNode: node,
    };
  }

  const realCandidate = realExe
    ? { value: realExe, from: "environment" as const, invalidPrefix: "" }
    : savedExe
      ? { value: savedExe, from: "saved" as const, invalidPrefix: "saved executable no longer valid: " }
      : detectedExe
        ? { value: detectedExe, from: "detected" as const, invalidPrefix: "detected executable no longer valid: " }
        : null;
  if (realCandidate) {
    let executable: string;
    try {
      executable = validateCodexExecutable(realCandidate.value, platform);
    } catch (err) {
      return {
        ...base,
        configuredFrom: realCandidate.from,
        realUnavailableReason: `${realCandidate.invalidPrefix}${(err as Error).message}`,
      };
    }
    return {
      ...base,
      mode: "real",
      configuredFrom: realCandidate.from,
      executable,
      args: ["app-server"],
      env: buildRealCodexEnv(codexHome, executable, { ...source }, platform),
      usesUserSignIn: true,
      ...(treeCapability.supported
        ? {}
        : { realUnavailableReason: treeCapability.reason }),
    };
  }

  return base;
}

// ---------------------------------------------------------------------------
// Codex setup controller (P2N) — the main-owned state machine behind the
// Settings chooser/save/clear IPC surface. The renderer can only request
// operations; a path enters pending state ONLY from a native dialog result
// that passed validateCodexExecutable. Epoch ordering guarantees a late
// dialog result can never overwrite a newer clear/decision.
// ---------------------------------------------------------------------------

export function codexSavedEffect(
  saved: string | null,
  runtime: CodexRuntimeConfig | null,
  source: CodexRuntimeSource & { TIVANO_PROVIDER?: string | undefined },
  invalidReason?: string,
): Pick<CodexSetupState, "savedEffect" | "savedBlockReason"> {
  if (saved === null) return { savedEffect: "none" };
  const provider = source.TIVANO_PROVIDER;
  if (provider !== undefined && provider !== "codex") {
    return {
      savedEffect: "blocked",
      savedBlockReason: `TIVANO_PROVIDER=${provider} routes this launch away from Codex — the saved path can only apply when Codex routing is selected`,
    };
  }
  const envExe = !!source.TIVANO_CODEX_EXECUTABLE?.trim();
  const envFixture = !!source.TIVANO_CODEX_FIXTURE?.trim();
  if (envExe || envFixture) {
    return {
      savedEffect: "blocked",
      savedBlockReason: envExe && envFixture
        ? "TIVANO_CODEX_EXECUTABLE and TIVANO_CODEX_FIXTURE are both set — explicit environment always wins over the saved path"
        : envExe
          ? "TIVANO_CODEX_EXECUTABLE overrides the saved path for this launch"
          : "TIVANO_CODEX_FIXTURE overrides the saved path for this launch",
    };
  }
  if (invalidReason) return { savedEffect: "blocked", savedBlockReason: invalidReason };
  return {
    savedEffect: runtime?.configuredFrom === "saved" &&
      runtime.mode === "real" && runtime.executable === saved
      ? "active" : "pending-restart",
  };
}

export function codexTestPick(
  packaged: boolean,
  source: {
    TIVANO_TEST_MODE?: string | undefined;
    TIVANO_TEST_CODEX_PICK?: string | undefined;
  },
): string | undefined {
  return !packaged && source.TIVANO_TEST_MODE === "codex-setup"
    ? source.TIVANO_TEST_CODEX_PICK : undefined;
}

export type { CodexChooseResult, CodexWriteResult };

export interface CodexSetupDeps {
  /** Window alive + engine mutable + store writable — rechecked at every step. */
  mutable(): boolean;
  /** The persisted settings value (undefined = absent). */
  savedExecutable(): string | undefined;
  /**
   * Engine-backed durable commit of `settings.codexExecutable` — throws
   * on gate or persistence failure; the callee already reverted the
   * in-memory field before throwing, so a later flush cannot sneak the
   * failed candidate in.
   */
  commit(path: string | undefined): void;
  platform?: NodeJS.Platform;
}

export class CodexSetup {
  /** Bumped on every chooser start AND every clear — a dialog result that
   *  resolves under an older epoch is superseded, never applied. */
  private epoch = 0;
  private chooserBusy = false;
  /** Validated dialog choice awaiting an explicit save. */
  private pendingPath: string | null = null;

  constructor(private readonly deps: CodexSetupDeps) {}

  get pendingExecutable(): string | null {
    return this.pendingPath;
  }
  get isChooserBusy(): boolean {
    return this.chooserBusy;
  }

  private get platform(): NodeJS.Platform {
    return this.deps.platform ?? process.platform;
  }

  /**
   * One chooser at a time. Usability is checked before the dialog opens
   * and again after it resolves — closing/read-only can never mint a
   * pending choice, and an out-of-epoch result is dropped.
   */
  async choose(
    showOpenDialog: () => Promise<{ canceled: boolean; filePaths: string[] }>,
  ): Promise<CodexChooseResult> {
    if (!this.deps.mutable()) return { status: "unavailable", reason: "read-only" };
    if (this.chooserBusy) return { status: "busy" };
    this.chooserBusy = true;
    const epoch = ++this.epoch;
    try {
      const result = await showOpenDialog();
      if (epoch !== this.epoch) return { status: "superseded" };
      if (!this.deps.mutable())
        return { status: "unavailable", reason: "closed while choosing" };
      const raw = Array.isArray(result?.filePaths)
        ? result.filePaths.find((p) => typeof p === "string" && p.length > 0)
        : undefined;
      if (result?.canceled || !raw) return { status: "canceled" };
      try {
        this.pendingPath = validateCodexExecutable(raw, this.platform);
      } catch (err) {
        return { status: "invalid", reason: (err as Error).message };
      }
      return { status: "chosen", path: this.pendingPath };
    } finally {
      this.chooserBusy = false;
    }
  }

  /** Persist the pending validated choice — durable write or nothing. */
  save(): CodexWriteResult {
    if (!this.deps.mutable()) return { status: "error", error: "read-only" };
    if (this.chooserBusy) return { status: "error", error: "chooser is still open" };
    const pending = this.pendingPath;
    if (!pending) return { status: "error", error: "nothing selected" };
    // Re-prove the path — it may have vanished since the dialog returned.
    let validated: string;
    try {
      validated = validateCodexExecutable(pending, this.platform);
    } catch (err) {
      return { status: "error", error: (err as Error).message };
    }
    const prev = this.deps.savedExecutable();
    if (prev === validated) {
      // Same value already persisted: report saved, never fabricate a
      // fake pending-restart by rewriting it.
      this.pendingPath = null;
      return { status: "saved", path: validated, changed: false };
    }
    try {
      this.deps.commit(validated);
    } catch (err) {
      // Keep pending — the choice survives for an explicit retry; the UI
      // shows the recoverable error, the persisted value is unchanged.
      return { status: "error", error: (err as Error).message };
    }
    this.pendingPath = null;
    return { status: "saved", path: validated, changed: true };
  }

  /** Remove the persisted path — also invalidates any in-flight chooser. */
  clear(): CodexWriteResult {
    if (!this.deps.mutable()) return { status: "error", error: "read-only" };
    this.epoch++;
    this.pendingPath = null;
    const prev = this.deps.savedExecutable();
    if (prev === undefined) return { status: "cleared", changed: false };
    try {
      this.deps.commit(undefined);
    } catch (err) {
      return { status: "error", error: (err as Error).message };
    }
    return { status: "cleared", changed: true };
  }
}
