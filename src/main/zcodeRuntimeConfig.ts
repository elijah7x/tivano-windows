// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-24.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// ZCode discovery and bundled provider-configuration handling translated from
// Tivano for macOS v3.5.1 (3a5aed4f306ca57c5dbfa5cc364acc53d78a9e7b):
//   Tivano/Services/Providers/ZCodeCLI.swift
// Windows adaptation: the desktop app's native ZCode.exe is the Node runtime
// for resources\glm\zcode.cjs through ELECTRON_RUN_AS_NODE=1. Shell shims,
// UNC paths and renderer-selected executables are never accepted.

import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import type { CodexModelOption } from "../shared/types";

export const ZCODE_EFFORTS = ["low", "high", "max"] as const;
export const ZCODE_DEFAULT_EFFORT = "max";
export type ZCodeRegion = "global" | "china";

export interface ZCodeLaunch {
  /** Bundled JavaScript entry (`resources\glm\zcode.cjs`). */
  entry: string;
  /** Native executable used as the Node runtime. */
  runtime: string;
  /** Application/installation root that contains `resources`. */
  root: string;
  /** Native zcode.exe when a CLI-native install is used directly. */
  nativeExecutable?: string;
  version?: string;
}

type Json = Record<string, unknown>;
const obj = (value: unknown): Json | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : undefined;
const arr = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const str = (value: unknown): string | undefined => typeof value === "string" ? value : undefined;
const intValue = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) ? value : undefined;

function localPath(candidate: string | null | undefined, platform: NodeJS.Platform): boolean {
  if (!candidate || candidate.includes("\0") || /^file:/i.test(candidate)) return false;
  if (candidate.startsWith("\\\\") || candidate.startsWith("//")) return false;
  return platform === "win32"
    ? isAbsolute(resolve(candidate)) && /^[A-Za-z]:/.test(candidate)
    : candidate.startsWith("/");
}

function fileIfExists(candidate: string | null | undefined, platform: NodeJS.Platform): string | null {
  if (!candidate || !localPath(candidate, platform)) return null;
  try {
    return statSync(candidate).isFile() ? candidate : null;
  } catch {
    return null;
  }
}

function dirIfExists(candidate: string | null | undefined, platform: NodeJS.Platform): string | null {
  if (!candidate || !localPath(candidate, platform)) return null;
  try {
    return statSync(candidate).isDirectory() ? candidate : null;
  } catch {
    return null;
  }
}

function readJson(file: string): Json | undefined {
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return obj(parsed);
  } catch {
    return undefined;
  }
}

function installCandidates(source: Record<string, string | undefined>, platform: NodeJS.Platform): string[] {
  if (platform !== "win32") return [];
  const out: string[] = [];
  for (const base of [source.LOCALAPPDATA ? join(source.LOCALAPPDATA, "Programs", "ZCode") : null,
    source.ProgramFiles ? join(source.ProgramFiles, "ZCode") : null,
    source.PROGRAMFILES ? join(source.PROGRAMFILES, "ZCode") : null,
    source["ProgramFiles(x86)"] ? join(source["ProgramFiles(x86)"], "ZCode") : null]) {
    if (base && !out.includes(base)) out.push(base);
  }
  return out;
}

function runtimeForRoot(root: string, platform: NodeJS.Platform): string | null {
  const names = platform === "win32" ? ["ZCode.exe", "zcode.exe"] : ["ZCode", "zcode"];
  for (const name of names) {
    const hit = fileIfExists(join(root, name), platform);
    if (hit) return hit;
  }
  return null;
}

function launchFromRoot(root: string, platform: NodeJS.Platform): ZCodeLaunch | null {
  const entry = fileIfExists(join(root, "resources", "glm", "zcode.cjs"), platform);
  const runtime = runtimeForRoot(root, platform);
  if (!entry || !runtime) return null;
  const version = readVersion(root);
  return { entry, runtime, root, ...(version ? { version } : {}) };
}

function readVersion(root: string): string | undefined {
  // Electron Windows executables carry the version in binary metadata that is
  // not cheaply parseable without a dependency. The installer also leaves a
  // package metadata file in some layouts; use it when present and otherwise
  // honestly report unknown rather than executing the CLI for a version probe.
  for (const candidate of [join(root, "resources", "app", "package.json"), join(root, "resources", "app.asar.unpacked", "package.json"), join(root, "resources", "package.json")]) {
    const version = str(readJson(candidate)?.version)?.trim();
    if (version) return version.slice(0, 80);
  }
  try {
    // Electron's asar starts with an uncompressed JSON filesystem header;
    // the desktop package.json (including its version) is in that first
    // bounded prefix. This is metadata reading only — never a version probe.
    const file = join(root, "resources", "app.asar");
    const fd = openSync(file, "r");
    try {
      const buffer = Buffer.alloc(256 * 1024);
      const bytes = readSync(fd, buffer, 0, buffer.byteLength, 0);
      const prefix = buffer.subarray(0, bytes).toString("utf8");
      const marker = prefix.indexOf('"version"');
      const colon = marker >= 0 ? prefix.indexOf(":", marker + 9) : -1;
      const open = colon >= 0 ? prefix.indexOf('"', colon + 1) : -1;
      const close = open >= 0 ? prefix.indexOf('"', open + 1) : -1;
      const version = close > open ? prefix.slice(open + 1, close) : "";
      const pieces = version.split(".");
      const digit = (text: string) => text.length > 0 && [...text].every((ch) => ch >= "0" && ch <= "9");
      const pieceText = (text: string) => text.length > 0 && [...text].every((ch) => (ch >= "0" && ch <= "9") || (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "-");
      const versionValid = pieces.length >= 2 && pieces.length <= 6 && digit(pieces[0] ?? "") && pieces.slice(1).every(pieceText);
      if (versionValid) return version.slice(0, 80);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Unpacked or differently packaged installs honestly report unknown.
  }
  return undefined;
}

function launchFromEntry(entry: string, platform: NodeJS.Platform, explicitRuntime?: string): ZCodeLaunch | null {
  const entryHit = fileIfExists(entry, platform);
  if (!entryHit || !/\.cjs$/i.test(entryHit)) return null;
  const resources = dirname(dirname(entryHit));
  const root = dirname(resources);
  const explicit = fileIfExists(explicitRuntime, platform);
  const runtime = explicit && /\.(exe|com)$/i.test(explicit) ? explicit : runtimeForRoot(root, platform);
  if (!runtime) return null;
  const version = readVersion(root);
  return { entry: entryHit, runtime, root, ...(version ? { version } : {}) };
}

/** Resolve a ZCode desktop installation without launching it. Explicit test
 *  overrides win, then the two documented Windows installer roots. */
export function detectZCodeLaunch(
  source: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): ZCodeLaunch | null {
  const explicitEntry = source.TIVANO_ZCODE_ENTRY?.trim();
  if (explicitEntry) return launchFromEntry(explicitEntry, platform, source.TIVANO_ZCODE_RUNTIME?.trim());
  const explicitRoot = dirIfExists(source.TIVANO_ZCODE_APP_ROOT?.trim(), platform);
  if (explicitRoot) return launchFromRoot(explicitRoot, platform);
  for (const root of installCandidates(source, platform)) {
    const launch = launchFromRoot(root, platform);
    if (launch) return launch;
  }
  return null;
}

export function zcodeAccountProviderID(region: ZCodeRegion): string {
  return region === "china" ? "account:bigmodel-individual-coding-plan" : "account:zai-individual-coding-plan";
}

function validBuiltinConfig(json: Json | undefined): number | null {
  if (!json) return null;
  const revision = intValue(json.revision);
  const rules = arr(obj(obj(json.config)?.providerConfigRules)?.providerRules);
  if (revision === undefined || !rules.length) return null;
  for (const region of ["global", "china"] as const) {
    const providerId = zcodeAccountProviderID(region);
    const rule = rules.map(obj).find((row) => row && str(row.providerId) === providerId);
    const models = arr(obj(rule?.config)?.builtinModelIds);
    if (!models.length || models.some((id) => typeof id !== "string")) return null;
  }
  return revision;
}

/** Prefer the newest readable hot-updated builtin provider configuration,
 *  falling back to the copy bundled inside the desktop installation. */
export function zcodeBuiltinConfigFile(
  launch: Pick<ZCodeLaunch, "root" | "version">,
  source: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const bundled = fileIfExists(join(launch.root, "resources", "config", "provider", "zcode-builtin.json"), platform);
  const candidates: string[] = [];
  if (bundled) candidates.push(bundled);
  const home = source.USERPROFILE ?? source.HOME;
  if (home && platform === "win32" && launch.version) {
    const arch = process.arch === "arm64" ? "win32-arm64" : "win32-x64";
    const root = join(home, ".zcode", "v2", "runtime", "provider", arch, launch.version);
    try {
      const rows = statSync(root).isDirectory() ? readdirSync(root, { withFileTypes: true }) : [];
      for (const row of rows) {
        if (!row.isDirectory() || !row.name.startsWith("endpoint-")) continue;
        const candidate = join(root, row.name, "zcode-builtin.json");
        if (fileIfExists(candidate, platform)) candidates.push(candidate);
      }
    } catch {
      // A missing hot-update cache is normal.
    }
  }
  let best: { file: string; revision: number } | null = null;
  for (const candidate of candidates) {
    const revision = validBuiltinConfig(readJson(candidate));
    if (revision === null) continue;
    if (!best || revision > best.revision) best = { file: candidate, revision };
  }
  return best?.file ?? bundled;
}

export function zcodeBuiltinRevision(file: string | null): string | null {
  if (!file) return null;
  const revision = validBuiltinConfig(readJson(file));
  if (revision === null) return null;
  const digest = createHash("sha256").update(file, "utf8").digest("hex");
  return `zcode-builtin:${revision}:${digest}`;
}

export function zcodeModels(file: string | null, region: ZCodeRegion): CodexModelOption[] {
  if (!file) return [];
  const json = readJson(file);
  const rules = arr(obj(obj(obj(json)?.config)?.providerConfigRules)?.providerRules);
  const providerId = zcodeAccountProviderID(region);
  const rule = rules.map(obj).find((row) => row && str(row.providerId) === providerId);
  const models = arr(obj(rule?.config)?.builtinModelIds).map(str).filter((id): id is string => !!id);
  return models.map((id, index) => ({
    id,
    name: id,
    efforts: [...ZCODE_EFFORTS],
    defaultEffort: ZCODE_DEFAULT_EFFORT,
    isDefault: index === 0,
  }));
}

export function zcodePersonalConfigPath(source: Record<string, string | undefined> = process.env): string {
  const home = source.USERPROFILE ?? source.HOME ?? "";
  return join(home, ".zcode", "v2", "provider_config.json");
}

export function buildZCodeEnvironment(
  launch: ZCodeLaunch,
  source: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) if (typeof value === "string") env[key] = value;
  env.ELECTRON_RUN_AS_NODE = "1";
  env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = zcodeBuiltinConfigFile(launch, source)
    ?? join(launch.root, "resources", "config", "provider", "zcode-builtin.json");
  env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = zcodePersonalConfigPath(source);
  const pathKey = "PATH" in env || !("Path" in env) ? "PATH" : "Path";
  const current = env[pathKey] ?? "";
  const runtimeDir = dirname(launch.runtime);
  env[pathKey] = current ? `${runtimeDir}${delimiter}${current}` : runtimeDir;
  return env;
}

export function zcodeRuntimePreferences(source: Record<string, string | undefined> = process.env): Record<string, unknown> {
  const home = source.USERPROFILE ?? source.HOME ?? "";
  const settings = readJson(join(home, ".zcode", "v2", "setting.json")) ?? {};
  const result: Record<string, unknown> = {
    nativeSearchEnhancementsEnabled: settings.nativeSearchEnhancementsEnabled === true,
  };
  for (const key of ["memoryEnabled", "askUserQuestionAutoResolutionEnabled"]) {
    if (typeof settings[key] === "boolean") result[key] = settings[key];
  }
  const mode = str(settings.toolSearchMode);
  if (mode && ["auto", "local", "off"].includes(mode)) result.toolSearchMode = mode;
  return result;
}
