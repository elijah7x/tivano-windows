// Tivano Windows - derived from Tivano (AGPL-3.0), modified 2026-12-23.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// P2-89: built-in Tivano Code endpoint catalog. Ported from Tivano for macOS
// v3.4.0 (13d5b6355dba04b3bdf15579fd2918e0666885bb):
//   Tivano/Services/Providers/TivanoCode/BYOKCatalog.swift
// Keychain account names become DPAPI slots on Windows; endpoint ids, wire
// protocols, URLs, model ids, ordering, display names and details are frozen.

import type {
  TivanoCodeEndpoint,
  TivanoCodeModelSpec,
  TivanoCodeWireProtocol,
} from "../shared/tivanoCode";

const DEFAULT_CONTEXT = 128_000;
const DEFAULT_MAX_OUTPUT = 16_384;
const DEEPSEEK_CONTEXT = 256_000;
const META_CONTEXT = 1_000_000;
const META_MAX_OUTPUT = 64_000;
const ZAI_CONTEXT = 1_000_000;
const ZAI_MAX_OUTPUT = 128_000;

function model(
  id: string,
  name: string,
  detail: string,
  contextWindow: number,
  maxOutputTokens: number,
  reasoningEfforts: string[],
  defaultEffort: string,
  isDefault = false,
  supportsVision = false,
): TivanoCodeModelSpec {
  return {
    id,
    name,
    detail,
    contextWindow,
    maxOutputTokens,
    supportsVision,
    reasoningEfforts,
    defaultEffort,
    ...(isDefault ? { isDefault: true } : {}),
  };
}

function endpoint(
  id: string,
  name: string,
  presetKind: string,
  baseURL: string,
  wireProtocol: TivanoCodeWireProtocol,
  models: TivanoCodeModelSpec[],
  isEnabled: boolean,
  autoDiscoverModels = true,
): TivanoCodeEndpoint {
  return {
    id,
    name,
    presetKind,
    baseURL,
    wireProtocol,
    auth: { kind: "dpapi" },
    models,
    isEnabled,
    autoDiscoverModels,
  };
}

export function deepSeekEndpoint(): TivanoCodeEndpoint {
  return endpoint("deepseek", "DeepSeek", "deepseek", "https://api.deepseek.com", "openai-chat", [
    model("deepseek-v4-pro", "V4 Pro", "Best reasoning and coding quality", DEEPSEEK_CONTEXT, DEFAULT_MAX_OUTPUT, ["low", "medium", "high", "max"], "high", true),
    model("deepseek-flash", "V4.1 Flash", "Newest, fast, reads images", DEEPSEEK_CONTEXT, DEFAULT_MAX_OUTPUT, ["low", "medium", "high", "max"], "high", false, true),
  ], true);
}

export function metaEndpoint(): TivanoCodeEndpoint {
  return endpoint("meta", "Meta", "meta", "https://api.meta.ai/v1", "openai-responses", [
    model("muse-spark-1.3", "Spark 1.3", "Latest Muse Spark · best agentic coding · 1M context", META_CONTEXT, META_MAX_OUTPUT, ["low", "medium", "high", "max"], "high", true, true),
    model("muse-spark-1.3-contributor", "Spark 1.3 Contributor", "Cheaper 1.3 · Meta may train on your chats · no max effort", META_CONTEXT, META_MAX_OUTPUT, ["low", "medium", "high"], "high", false, true),
    model("muse-wonder-1.0", "Muse Wonder 1.0", "Muse Wonder · max effort default", META_CONTEXT, META_MAX_OUTPUT, ["low", "medium", "high", "max"], "max", false, true),
    model("muse-ember-1.0", "Muse Ember 1.0", "Muse Ember · max effort default · 524,288 max output", META_CONTEXT, 524_288, ["low", "medium", "high", "max"], "max", false, true),
  ], true);
}

export function zaiEndpoint(region: "global" | "china" = "global"): TivanoCodeEndpoint {
  const host = region === "china" ? "open.bigmodel.cn" : "api.z.ai";
  return endpoint("zai", "Z.ai", "zai", `https://${host}/api/coding/paas/v4`, "openai-chat", [
    model("glm-5.3", "GLM-5.3", "Best reasoning and coding · 1M context", ZAI_CONTEXT, ZAI_MAX_OUTPUT, ["low", "medium", "high", "max"], "max", true),
    model("glm-5.3-flash", "GLM-5.3 Flash", "Fast, reads images · 1M context", ZAI_CONTEXT, ZAI_MAX_OUTPUT, ["low", "medium", "high", "max"], "max", false, true),
  ], true);
}

export function anthropicTemplate(): TivanoCodeEndpoint {
  return endpoint("anthropic", "Anthropic", "anthropic", "https://api.anthropic.com", "anthropic-messages", [
    model("claude-sonnet-4-6", "Claude Sonnet 4.6", "Balanced coding and reasoning · 200k context", 200_000, 64_000, ["low", "medium", "high", "max"], "high", true, true),
    model("claude-opus-4-6", "Claude Opus 4.6", "Deepest reasoning · 200k context", 200_000, 64_000, ["low", "medium", "high", "max"], "high", false, true),
    model("claude-haiku-4-5", "Claude Haiku 4.5", "Fast and lightweight · 200k context", 200_000, 32_000, ["low", "medium", "high"], "medium", false, true),
  ], false);
}

export function openAITemplate(): TivanoCodeEndpoint {
  return endpoint("openai", "OpenAI", "openai", "https://api.openai.com/v1", "openai-chat", [
    model("gpt-5.4", "GPT-5.4", "Flagship coding and reasoning", 400_000, 128_000, ["low", "medium", "high", "xhigh"], "high", true, true),
    model("gpt-5.4-mini", "GPT-5.4 Mini", "Fast, lower-cost coding", 400_000, 128_000, ["low", "medium", "high"], "medium", false, true),
  ], false);
}

export function geminiTemplate(): TivanoCodeEndpoint {
  return endpoint("gemini", "Gemini", "gemini", "https://generativelanguage.googleapis.com/v1beta/openai", "openai-chat", [
    model("gemini-2.5-pro", "Gemini 2.5 Pro", "1M context · multimodal coding", 1_048_576, 65_536, ["low", "medium", "high"], "high", true, true),
    model("gemini-2.5-flash", "Gemini 2.5 Flash", "Fast · 1M context · multimodal", 1_048_576, 65_536, ["low", "medium", "high"], "medium", false, true),
  ], false);
}

export function xaiTemplate(): TivanoCodeEndpoint {
  return endpoint("xai", "xAI (Grok)", "xai", "https://api.x.ai/v1", "openai-responses", [
    model("grok-4", "Grok 4", "Flagship reasoning and coding · 256k context", 256_000, DEFAULT_MAX_OUTPUT, ["low", "medium", "high"], "high", true, true),
    model("grok-code-fast-1", "Grok Code Fast 1", "Fast agentic coding · 256k context", 256_000, DEFAULT_MAX_OUTPUT, ["low", "medium", "high"], "medium", false, false),
  ], false);
}

export function openRouterTemplate(): TivanoCodeEndpoint {
  return endpoint("openrouter", "OpenRouter", "openrouter", "https://openrouter.ai/api/v1", "openai-chat", [], false);
}

export function ollamaTemplate(): TivanoCodeEndpoint {
  return {
    ...endpoint("ollama", "Ollama (Local)", "ollama", "http://127.0.0.1:11434/v1", "openai-chat", [], false),
    auth: { kind: "none" },
  };
}

export function zaiStandardTemplate(): TivanoCodeEndpoint {
  return endpoint("zai-api", "Z.ai API", "zaiStandard", "https://api.z.ai/api/paas/v4", "openai-chat", [
    model("glm-5.3", "GLM-5.3", "Best reasoning and coding · 1M context", ZAI_CONTEXT, ZAI_MAX_OUTPUT, ["low", "medium", "high", "max"], "max", true),
    model("glm-5.3-flash", "GLM-5.3 Flash", "Fast, reads images · 1M context", ZAI_CONTEXT, ZAI_MAX_OUTPUT, ["low", "medium", "high", "max"], "max", false, true),
  ], false);
}

export function moonshotTemplate(): TivanoCodeEndpoint {
  return endpoint("moonshot", "Moonshot (Kimi)", "moonshot", "https://api.moonshot.ai/v1", "openai-chat", [
    model("kimi-k2.5", "Kimi K2.5", "Flagship multimodal reasoning · 256k context", 262_144, DEFAULT_MAX_OUTPUT, ["low", "high", "max"], "high", true, true),
    model("kimi-k2-thinking", "Kimi K2 Thinking", "Deep step-by-step reasoning · 256k context", 262_144, DEFAULT_MAX_OUTPUT, ["low", "high", "max"], "high", false, false),
  ], false);
}

export function kimiCodeTemplate(): TivanoCodeEndpoint {
  return endpoint("kimi-code", "Kimi Code", "kimiCode", "https://api.kimi.com/coding", "anthropic-messages", [
    model("kimi-for-coding", "Kimi for Coding", "Dedicated coding plan model · 256k context", 262_144, 32_768, ["low", "medium", "high"], "high", true, true),
  ], false);
}

export function minimaxTemplate(): TivanoCodeEndpoint {
  return endpoint("minimax", "MiniMax", "minimax", "https://api.minimax.io/anthropic", "anthropic-messages", [
    model("MiniMax-M2.5", "MiniMax M2.5", "Flagship coding and reasoning · 204k context", 204_800, 64_000, ["low", "medium", "high", "max"], "high", true, false),
    model("MiniMax-M2.5-highspeed", "MiniMax M2.5 Highspeed", "Fast coding and reasoning · 204k context", 204_800, 64_000, ["low", "medium", "high", "max"], "medium", false, false),
  ], false);
}

export function qwenTemplate(): TivanoCodeEndpoint {
  return endpoint("qwen", "Qwen (DashScope)", "qwen", "https://dashscope.aliyuncs.com/compatible-mode/v1", "openai-chat", [
    model("qwen3-coder-plus", "Qwen3 Coder Plus", "Agentic coding · 1M context", 1_000_000, DEFAULT_MAX_OUTPUT, ["low", "medium", "high"], "high", true, false),
    model("qwen3-max", "Qwen3 Max", "Flagship reasoning · 256k context", 262_144, DEFAULT_MAX_OUTPUT, ["low", "medium", "high"], "high", false, false),
    model("qwen-plus", "Qwen Plus", "Balanced coding and chat · 1M context", 1_000_000, DEFAULT_MAX_OUTPUT, ["low", "medium", "high"], "medium", false, false),
  ], false, false);
}

export function qwenCodingTemplate(): TivanoCodeEndpoint {
  return endpoint("qwen-coding", "Qwen Coding Plan", "qwenCoding", "https://coding.dashscope.aliyuncs.com/v1", "openai-chat", [
    model("qwen3-coder-plus", "Qwen3 Coder Plus", "Agentic coding · 1M context", 1_000_000, DEFAULT_MAX_OUTPUT, ["low", "medium", "high"], "high", true, false),
    model("qwen3-max", "Qwen3 Max", "Flagship reasoning · 256k context", 262_144, DEFAULT_MAX_OUTPUT, ["low", "medium", "high"], "high", false, false),
    model("qwen3-coder-next", "Qwen3 Coder Next", "Fast coding model · 256k context", 262_144, DEFAULT_MAX_OUTPUT, ["low", "medium", "high"], "medium", false, false),
  ], false, false);
}

export function opencodeGoTemplate(): TivanoCodeEndpoint {
  return endpoint("opencode-go", "OpenCode Go / Plus", "opencodeGo", "https://opencode.ai/zen/go/v1", "openai-chat", [], false);
}

export function opencodeZenTemplate(): TivanoCodeEndpoint {
  return endpoint("opencode-zen", "OpenCode Zen", "opencodeZen", "https://opencode.ai/zen/v1", "openai-chat", [], false);
}

export function commandCodeTemplate(): TivanoCodeEndpoint {
  return endpoint("commandcode-goat", "Command Code GOAT", "commandCode", "https://api.commandcode.ai/provider/v1", "openai-chat", [], false);
}

export function ollamaCloudTemplate(): TivanoCodeEndpoint {
  return endpoint("ollama-cloud", "Ollama Cloud / Pro", "ollamaCloud", "https://ollama.com/v1", "openai-chat", [], false);
}

/** Frozen BYOKCatalog.defaultEndpoints: DeepSeek, Meta and Z.ai are seeded
 *  ready-to-use; every key is still user-owned and absent until configured. */
export function defaultTivanoCodeEndpoints(): TivanoCodeEndpoint[] {
  return [deepSeekEndpoint(), metaEndpoint(), zaiEndpoint()];
}

/** The add-endpoint starter templates shown by Settings › Tivano Code in the
 *  frozen section. Third-party/plan grouping is P2-98; this slice keeps the
 *  underlying endpoint presets available without inventing Windows-only ones. */
export function tivanoCodeEndpointTemplates(): TivanoCodeEndpoint[] {
  const disabled = (endpointValue: TivanoCodeEndpoint): TivanoCodeEndpoint => ({ ...endpointValue, isEnabled: false });
  return [
    anthropicTemplate(),
    openAITemplate(),
    geminiTemplate(),
    xaiTemplate(),
    disabled(deepSeekEndpoint()),
    disabled(metaEndpoint()),
    zaiStandardTemplate(),
    moonshotTemplate(),
    kimiCodeTemplate(),
    minimaxTemplate(),
    qwenTemplate(),
    qwenCodingTemplate(),
    opencodeGoTemplate(),
    opencodeZenTemplate(),
    commandCodeTemplate(),
    ollamaCloudTemplate(),
    openRouterTemplate(),
    ollamaTemplate(),
  ];
}

export function customTivanoCodeEndpoint(wireProtocol: TivanoCodeWireProtocol): TivanoCodeEndpoint {
  const label =
    wireProtocol === "anthropic-messages"
      ? "Custom Anthropic Messages"
      : wireProtocol === "openai-responses"
        ? "Custom OpenAI Responses"
        : "Custom OpenAI Chat";
  return {
    id: wireProtocol === "anthropic-messages" ? "custom-anthropic" : wireProtocol === "openai-responses" ? "custom-responses" : "custom-openai",
    name: label,
    baseURL: "",
    wireProtocol,
    auth: { kind: "dpapi" },
    models: [],
    isEnabled: false,
    autoDiscoverModels: true,
  };
}

export function normalizeTivanoCodeBaseURL(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/u, "");
  if (!trimmed) throw new Error("Endpoint URL is required.");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Endpoint URL is invalid.");
  }
  const local = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && local))
    throw new Error("Endpoint URL must use HTTPS (HTTP is allowed only for a local endpoint).");
  return parsed.toString().replace(/\/+$/u, "");
}

export function fallbackTivanoCodeModel(id: string): TivanoCodeModelSpec {
  return {
    id,
    name: id,
    contextWindow: DEFAULT_CONTEXT,
    maxOutputTokens: DEFAULT_MAX_OUTPUT,
    isCustom: true,
  };
}

/** Frozen BYOKCatalog.specFromDiscovered merge. Provider presets accept only
 *  ids their frozen API mapper knows; generic/OpenAI-compatible endpoints
 *  accept the endpoint's enumeration. User-added custom rows survive the
 *  replacement, in their original order after discovered rows. */
export function mergeDiscoveredTivanoCodeModels(
  endpoint: TivanoCodeEndpoint,
  discovered: readonly import("./tivanoCodeTransport").DiscoveredTivanoCodeModel[],
): TivanoCodeModelSpec[] {
  const presetRows = tivanoCodeEndpointTemplates().find((template) => template.presetKind === endpoint.presetKind)?.models
    ?? defaultTivanoCodeEndpoints().find((template) => template.presetKind === endpoint.presetKind)?.models
    ?? [];
  const constrained = presetRows.length > 0 && ["deepseek", "meta", "zai", "zaiStandard"].includes(endpoint.presetKind ?? "");
  const known = new Map(presetRows.map((row) => [row.id, row]));
  const seen = new Set<string>();
  const merged: TivanoCodeModelSpec[] = [];
  for (const item of discovered) {
    if (!item.id || seen.has(item.id)) continue;
    const mapped = known.get(item.id);
    if (constrained && !mapped) continue;
    seen.add(item.id);
    const existing = endpoint.models.find((row) => row.id === item.id);
    const base = mapped ?? existing;
    merged.push({
      id: item.id,
      name: base?.name ?? item.displayName ?? item.id,
      ...(base?.detail ? { detail: base.detail } : {}),
      contextWindow: item.contextWindow ?? base?.contextWindow ?? DEFAULT_CONTEXT,
      maxOutputTokens: existing?.maxOutputTokens ?? base?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT,
      ...(base?.supportsVision === true ? { supportsVision: true } : {}),
      ...(item.reasoningEfforts?.length ? { reasoningEfforts: [...item.reasoningEfforts] } : base?.reasoningEfforts?.length ? { reasoningEfforts: [...base.reasoningEfforts] } : {}),
      ...(base?.defaultEffort ? { defaultEffort: base.defaultEffort } : item.reasoningEfforts?.includes("high") ? { defaultEffort: "high" } : item.reasoningEfforts?.[0] ? { defaultEffort: item.reasoningEfforts[0] } : {}),
      ...(base?.isDefault === true ? { isDefault: true } : {}),
    });
  }
  for (const custom of endpoint.models.filter((row) => row.isCustom === true)) {
    if (seen.has(custom.id)) continue;
    seen.add(custom.id);
    merged.push({ ...custom, ...(custom.reasoningEfforts ? { reasoningEfforts: [...custom.reasoningEfforts] } : {}) });
  }
  return merged.slice(0, 128);
}
