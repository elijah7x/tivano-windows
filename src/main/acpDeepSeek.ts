// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// DeepSeek Harness ACP helpers ported from Tivano for macOS v3.4.0
// (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Services/Providers/DshCLI.swift
//   Tivano/Services/Providers/DshReportGuard.swift
//   Tivano/Services/Providers/ACPSession.swift (dsh model/error/tool handling)

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CodexModelOption, RuntimeMode } from "../shared/types";

type Json = Record<string, unknown>;
const obj = (v: unknown): Json | undefined =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Json) : undefined;
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

export const DSH_API_KEY_REQUIRED =
  "DeepSeek Harness needs a signed-in DeepSeek account or a DeepSeek API key. Sign in with the DeepSeek Harness app, or add a key to the DeepSeek endpoint in Settings › Provider management › Tivano Code.";

/** dsh encodes a model as a two-element JSON route pair when both an account
 *  and key route exist: `["deepseek-account","deepseek-flash"]`. */
export function dshModelRoute(id: string): { route: string; model: string } | undefined {
  if (!id.trimStart().startsWith("[")) return undefined;
  try {
    const parsed = JSON.parse(id) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== "string" || typeof parsed[1] !== "string") return undefined;
    return { route: parsed[0], model: parsed[1] };
  } catch {
    return undefined;
  }
}

export function dshKnownModelName(id: string): string | undefined {
  switch (dshModelRoute(id)?.model ?? id) {
    case "deepseek-flash":
    case "deepseek-v4-flash":
      return "V4.1 Flash";
    case "deepseek-v4-pro":
      return "V4 Pro";
    default:
      return undefined;
  }
}

export function dshDisplayModelName(id: string): string {
  const model = dshModelRoute(id)?.model ?? id;
  const known = dshKnownModelName(id);
  if (known) return known;
  return model.split(/[-_/]/).filter(Boolean).map((part) => {
    if (part.toLowerCase() === "deepseek") return "DeepSeek";
    if (/^v\d/i.test(part)) return part.toUpperCase();
    return part.charAt(0).toUpperCase() + part.slice(1);
  }).join(" ");
}

function canonicalDshModel(id: string): string {
  const model = dshModelRoute(id)?.model ?? id;
  return model === "deepseek-v4-flash" ? "deepseek-flash" : model;
}

/** DshCLI.resolvedModelID: a retired Flash id follows the same model, while a
 *  route-qualified selection stays on its own route when that route is listed. */
export function resolveDshModelID(id: string, models: readonly Pick<CodexModelOption, "id" | "isDefault">[]): string {
  if (models.some((row) => row.id === id)) return id;
  const selected = dshModelRoute(id);
  const model = canonicalDshModel(id);
  const matches = models.filter((row) => canonicalDshModel(row.id) === model);
  if (selected) {
    const sameRoute = matches.find((row) => dshModelRoute(row.id)?.route === selected.route);
    if (sameRoute) return sameRoute.id;
  }
  return matches.find((row) => row.isDefault)?.id ?? matches[0]?.id ?? id;
}

export interface DshModelRowInput {
  value: string;
  name?: string | undefined;
  detail?: string | undefined;
  route?: string | undefined;
  groupName?: string | undefined;
}

interface DshModelRow {
  route: string;
  group: string;
  value: string;
  name: string;
  detail?: string | undefined;
}

/** Flatten nested ACP config options, keeping the enclosing group as dsh's
 *  route when the leaf does not encode it in its JSON-array id. */
export function flattenDshModelRows(values: unknown[], inherited: { route?: string; groupName?: string } = {}): DshModelRowInput[] {
  return values.flatMap((entryValue) => {
    const entry = obj(entryValue);
    if (!entry) return [];
    const route = str(entry.group) ?? inherited.route;
    const groupName = str(entry.name) ?? inherited.groupName;
    const nested = arr(entry.options);
    if (nested.length) return flattenDshModelRows(nested, { ...(route ? { route } : {}), ...(groupName ? { groupName } : {}) });
    const value = str(entry.value);
    if (!value) return [];
    return [{
      value,
      ...(str(entry.name) ? { name: str(entry.name)! } : {}),
      ...(str(entry.description) ? { detail: str(entry.description)! } : {}),
      ...(route ? { route } : {}),
      ...(groupName ? { groupName } : {}),
    }];
  });
}

/** Frozen dshModels, minus the macOS-only display grouping field the current
 *  Windows catalog type does not expose yet. It preserves route filtering,
 *  model naming, ordering and the initial usable default exactly. */
export function dshModelsFromConfig(
  rowsInput: DshModelRowInput[],
  currentValue: string | undefined,
  environment: Record<string, string>,
  known: ReadonlyMap<string, CodexModelOption>,
  initialDshModel: string | undefined,
): { models: CodexModelOption[]; initialDshModel: string | undefined } {
  let rows: DshModelRow[] = rowsInput.map((input) => {
    const route = input.route ?? dshModelRoute(input.value)?.route ?? "";
    const supplied = input.name?.trim();
    return {
      route,
      group: route === "deepseek-account" ? "DeepSeek account" : route === "deepseek-official" ? "API key" : input.groupName ?? dshDisplayModelName(route),
      value: input.value,
      name: dshKnownModelName(input.value)
        ?? (supplied && !supplied.startsWith("[") && supplied !== input.value ? supplied : undefined)
        ?? dshDisplayModelName(input.value),
      ...(input.detail ? { detail: input.detail } : {}),
    };
  });
  const hasKey = !!environment.DEEPSEEK_API_KEY;
  const hasAccount = rows.some((row) => row.route === "deepseek-account");
  if (!hasKey && hasAccount) rows = rows.filter((row) => row.route !== "deepseek-official");
  const preferred = hasKey || !hasAccount ? "deepseek-official" : "deepseek-account";
  const usable = rows.filter((row) => row.route === preferred);
  let initial = initialDshModel;
  if (!initial && currentValue) {
    if (rows.some((row) => row.value === currentValue)) initial = currentValue;
    else {
      const selected = dshModelRoute(currentValue);
      if (selected) initial = usable.find((row) => dshModelRoute(row.value)?.model === selected.model)?.value;
    }
  }
  const fallback = rows.find((row) => row.value === initial)?.value ?? usable[0]?.value ?? rows[0]?.value;
  const rank = (route: string) => route === "deepseek-account" ? 0 : route === "deepseek-official" ? 1 : 2;
  rows = rows.map((row, index) => ({ row, index })).sort((lhs, rhs) => (rank(lhs.row.route) - rank(rhs.row.route)) || (lhs.index - rhs.index)).map(({ row }) => row);
  const knownModels = [...known.values()];
  return {
    initialDshModel: initial,
    models: rows.map((row) => {
      const kept = known.get(row.value) ?? known.get(resolveDshModelID(row.value, knownModels));
      return {
        id: row.value,
        name: row.name,
        ...(row.detail ? { detail: row.detail } : {}),
        efforts: kept?.efforts ?? [],
        ...(kept?.defaultEffort ? { defaultEffort: kept.defaultEffort } : {}),
        isDefault: row.value === fallback,
        ...(kept?.fastTier ? { fastTier: kept.fastTier } : {}),
      } satisfies CodexModelOption;
    }),
  };
}

/** dsh's ACP bridge reports most failures as -32603 `Internal error`; the
 *  actionable detail is in error.data. A missing provider-route key is the one
 *  stable cause mapped to the sign-in/API-key instructions. */
export function dshFailure(error: { message: string; data?: unknown }, fallback?: string): string {
  if (/no API key for provider route/i.test(error.message)) return DSH_API_KEY_REQUIRED;
  if (error.message !== "Internal error") return fallback ?? error.message;
  const data = error.data;
  const record = obj(data);
  const candidates = [
    typeof data === "string" ? data : undefined,
    str(record?.details),
    str(record?.detail),
    str(record?.message),
    data === undefined ? undefined : JSON.stringify(data),
  ];
  const detail = candidates.map((value) => value?.trim()).find((value) => value && !["{}", "[]", "null", "\"\""].includes(value));
  return detail ? `Internal error: ${detail}` : fallback ?? error.message;
}

export function isDshBridgeDisposed(error: { message: string; data?: unknown }): boolean {
  const data = obj(error.data);
  return [
    error.message,
    typeof error.data === "string" ? error.data : undefined,
    str(data?.details),
    str(data?.detail),
    str(data?.message),
  ].filter((value): value is string => !!value).some((value) => /ACP bridge has been disposed/i.test(value));
}

export function dshPermissionMode(runtimeMode: RuntimeMode): string {
  return runtimeMode === "fullAccess" ? "danger-full-access" : "workspace-write";
}

/** dsh omits bash exit metadata; its terminal presentation carries the exit
 *  status in a final bracketed line. Scope extraction to a completed bash row. */
export function dshBashExitCode(title: string | undefined, status: string | undefined, output: string): number | undefined {
  if (title !== "bash" || status !== "completed") return undefined;
  const line = output.split(/\r?\n/).filter((row) => row.length).at(-1) ?? "";
  for (const prefix of ["[exit code: ", "[Command finished with exit code "]) {
    if (!line.startsWith(prefix) || !line.endsWith("]")) continue;
    const parsed = Number(line.slice(prefix.length, -1));
    if (Number.isInteger(parsed)) return parsed;
  }
  return undefined;
}

/** Existence-only lookup of the desktop/web profile patch inherited by the
 *  frozen dsh launch. Tivano does not read provider credentials or patch content. */
export function dshUserProfilePatch(environment: Record<string, string>): string | undefined {
  const root = environment.DSH_HOME?.trim()
    || (environment.USERPROFILE ? join(environment.USERPROFILE, ".dsh") : undefined)
    || (environment.HOME ? join(environment.HOME, ".dsh") : undefined);
  if (!root) return undefined;
  for (const name of ["desktop", "web"]) {
    const patch = join(root, "profiles", name, "cordis.patch.yml");
    if (existsSync(patch)) return patch;
  }
  return undefined;
}

/** Installed dsh-tools guard ported as a JavaScript string from
 *  DshReportGuard.swift. The ready notification is required before a final
 *  report prompt may be sent. */
export const DSH_REPORT_GUARD_SOURCE = `export const name = 'tivano-report-guard';
export const inject = ['tools', 'systemPrompt'];
export function apply(ctx) {
  if (typeof ctx.tools.guard !== 'function') {
    throw new Error('Tivano final report requires tools.guard');
  }
  ctx.tools.guard(() => 'Tools are disabled for the final report. Report the work already completed without calling tools.');
  ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
    const assembly = await next();
    return { ...assembly, tools: [] };
  }, { prepend: true });
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'tivano/report_guard_ready', params: { version: 1 } }) + '\n');
}
`;

function writeIfDifferent(file: string, content: string): void {
  try {
    if (readFileSync(file, "utf8") === content) return;
  } catch {}
  writeFileSync(file, content, "utf8");
}

/** Writes only Tivano-owned patch files under Tivano's state root and returns
 *  the report-guard patch path. JSON string encoding is a valid YAML scalar,
 *  including Windows paths containing spaces or quotes. */
export function prepareDshReportGuardPatch(stateDirectory: string): string {
  const directory = join(stateDirectory, "tivano-patches");
  mkdirSync(directory, { recursive: true });
  const plugin = join(directory, "report-guard.mjs");
  const patch = join(directory, "report-guard.yml");
  writeIfDifferent(plugin, DSH_REPORT_GUARD_SOURCE);
  writeIfDifferent(patch, `- insert:\n    - id: tivano-report-guard\n      name: ${JSON.stringify(plugin)}\n`);
  return patch;
}
