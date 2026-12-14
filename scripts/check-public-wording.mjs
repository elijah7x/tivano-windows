// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-13.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Public wording gate (P0-32): scans production renderer copy plus the
// sub-agent notices composed in main/shared code. It requires a zh-Hans
// catalog entry for visible English copy and rejects internal codenames,
// fixture/protocol terminology, and legacy head wording in that copy.
// Internal identifiers, comments, IPC names, CSS classes, test-only data and
// model-facing delegation prompts/protocols are intentionally outside the scan.
// The offline runtime children are scanned only for banned public terminology
// because their generated chunks, approvals, plans and labels reach the UI.
// The only user-visible extract of a report batch is the pending-work sentence
// rendered by HydraReportRow, which the renderer scan covers; the machine
// briefing around it stays internal like the frozen Swift implementation.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SyntaxKind } from "typescript/unstable/ast";
import { createScanner } from "typescript/unstable/ast/scanner";

const root = process.argv[2]
  ? resolve(process.argv[2])
  : fileURLToPath(new URL("..", import.meta.url));
const rel = (p) => relative(root, p).replaceAll("\\", "/");

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

function lineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return starts;
}
function lineAt(starts, pos) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid] <= pos) lo = mid + 1;
    else hi = mid - 1;
  }
  return hi + 1;
}

// TypeScript 7's scanner gives exact string boundaries while skipping comments.
// Slash tokens are context-sensitive: the parser, not the raw scanner, decides
// whether one opens a regular expression. The small expression-ender test below
// mirrors that decision closely enough for this source tree, then uses
// reScanSlashToken so backticks or quotes inside regexes never desynchronize
// template scanning. Template holes are represented by positional %@ markers.
function literals(file) {
  const source = readFileSync(file, "utf8");
  const scanner = createScanner(true);
  scanner.setText(source);
  const starts = lineStarts(source);
  const out = [];
  const templates = [];
  const expressionEnders = new Set([
    SyntaxKind.Identifier,
    SyntaxKind.PrivateIdentifier,
    SyntaxKind.NumericLiteral,
    SyntaxKind.BigIntLiteral,
    SyntaxKind.StringLiteral,
    SyntaxKind.NoSubstitutionTemplateLiteral,
    SyntaxKind.TemplateTail,
    SyntaxKind.RegularExpressionLiteral,
    SyntaxKind.CloseParenToken,
    SyntaxKind.CloseBracketToken,
    SyntaxKind.ThisKeyword,
    SyntaxKind.SuperKeyword,
    SyntaxKind.TrueKeyword,
    SyntaxKind.FalseKeyword,
    SyntaxKind.NullKeyword,
  ]);
  let previousKind;
  for (;;) {
    let kind = scanner.scan();
    if (kind === SyntaxKind.EndOfFile) break;
    if (
      (kind === SyntaxKind.SlashToken || kind === SyntaxKind.SlashEqualsToken) &&
      (previousKind === undefined || !expressionEnders.has(previousKind))
    ) {
      kind = scanner.reScanSlashToken();
      if (kind === SyntaxKind.RegularExpressionLiteral) {
        previousKind = kind;
        continue;
      }
    }
    const start = scanner.getTokenStart();
    const end = scanner.getTokenEnd();
    const value = scanner.getTokenValue();

    if (kind === SyntaxKind.StringLiteral || kind === SyntaxKind.NoSubstitutionTemplateLiteral) {
      out.push({
        file,
        line: lineAt(starts, start),
        index: start,
        end,
        text: value,
        source,
        inTemplateHole: templates.length > 0,
      });
      previousKind = kind;
      continue;
    }
    if (kind === SyntaxKind.TemplateHead) {
      templates.push({ start, depth: 0, text: value });
      previousKind = kind;
      continue;
    }
    if (templates.length === 0) {
      previousKind = kind;
      continue;
    }

    const template = templates[templates.length - 1];
    if (kind === SyntaxKind.OpenBraceToken) template.depth++;
    else if (kind === SyntaxKind.CloseBraceToken) {
      if (template.depth === 0) {
        // reScanTemplateToken rewrites the close brace as the following
        // template middle/tail and leaves the scanner after that token.
        const continued = scanner.reScanTemplateToken(false);
        const continuationEnd = scanner.getTokenEnd();
        template.text += `%@${scanner.getTokenValue()}`;
        if (continued === SyntaxKind.TemplateTail) {
          templates.pop();
          out.push({
            file,
            line: lineAt(starts, template.start),
            index: template.start,
            end: continuationEnd,
            text: template.text,
            source,
          });
        }
        previousKind = continued;
      } else {
        template.depth--;
        previousKind = kind;
      }
    } else {
      previousKind = kind;
    }
  }
  return out;
}

const shape = (s) => s.replace(/%(?:\d+\$)?(?:lld|@|d)/g, "%%");

function catalogEntries() {
  const entries = new Map();
  const collect = (file, objectStart, objectEnd) => {
    const source = readFileSync(file, "utf8");
    const lits = literals(file).filter((lit) => lit.index >= objectStart && lit.end < objectEnd);
    for (let i = 0; i + 1 < lits.length; i++) {
      const key = lits[i];
      const value = lits[i + 1];
      if (!/^\s*:\s*$/.test(source.slice(key.end, value.index))) continue;
      entries.set(key.text, value.text);
      i++;
    }
  };

  const rendererFile = join(root, "src/renderer/i18n.ts");
  const rendererSource = readFileSync(rendererFile, "utf8");
  const rendererStart = rendererSource.indexOf("const zhHans");
  collect(rendererFile, rendererStart, rendererSource.indexOf("\n};", rendererStart));

  const sharedFile = join(root, "src/shared/hydraBackupMessages.ts");
  if (existsSync(sharedFile)) {
    const sharedSource = readFileSync(sharedFile, "utf8");
    for (const marker of ["const catalogs", "const subagentTimelineCatalogs"]) {
      const objectStart = sharedSource.indexOf(marker);
      const langStart = sharedSource.indexOf('"zh-Hans": {', objectStart);
      const langEnd = sharedSource.indexOf("\n  },", langStart);
      if (objectStart >= 0 && langStart >= 0 && langEnd > langStart) collect(sharedFile, langStart, langEnd);
    }
  }
  return entries;
}

const lowerInternal = /^[a-z0-9_+.:@/\\-]+(?:\s+[a-z0-9_+.:@/\\-]+)*$/;
const svgPath = /^[Mm](?:[0-9A-Za-z.,+\-\s]+)$/;
const obviousInternal = (s) => {
  const x = s.trim();
  if (!x) return true;
  if (!/[A-Za-z]/.test(x)) return true;
  if (svgPath.test(x)) return true;
  if (/^(?:HEAD|GET|POST|PUT|DELETE|PATCH|MCP|Git|Codex|Windows)$/.test(x)) return true;
  if (/^(?:\.\.?\/|\/|[A-Za-z]:\\|https?:|data:|file:)/.test(x)) return true;
  if (/^`/.test(x)) return true;
  if (/^[a-z][a-z0-9-]*(?::[a-z0-9-]+)+$/.test(x)) return true; // IPC channel
  if (/^[a-z0-9_.-]+\.(?:ts|tsx|js|css|json|exe|dll|png|svg)$/.test(x)) return true;
  if (
    lowerInternal.test(x) &&
    (x.includes("-") || x.includes("_") || x.includes(":") || x.includes("/") || !x.includes(" "))
  ) {
    return true;
  }
  if (lowerInternal.test(x) && x.split(/\s+/).every((p) => p.includes("-"))) return true; // CSS class list
  return false;
};

function plausibleCopy(s) {
  const x = s.trim();
  if (x.length < 2 || obviousInternal(x)) return false;
  if (/\s/.test(x) && /[A-Z]/.test(x)) return true;
  if (/[.!?]["')]?$/.test(x) && /\s/.test(x)) return true;
  if (/%@|%d|%lld/.test(x) && /[A-Z]/.test(x)) return true;
  return false;
}

function nonProseJsxText(s) {
  const x = s.trim();
  if (!x || !/[A-Za-z]/.test(x)) return true;
  if (svgPath.test(x)) return true;
  if (/^(?:HEAD|GET|POST|PUT|DELETE|PATCH|MCP|Git|Codex|Windows)$/.test(x)) return true;
  if (/^(?:\.\.?\/|\/|[A-Za-z]:\\|https?:|data:|file:)/.test(x)) return true;
  if (/^`/.test(x)) return true;
  if (/^[a-z][a-z0-9-]*(?::[a-z0-9-]+)+$/.test(x)) return true;
  if (/^[a-z0-9_.-]+\.(?:ts|tsx|js|css|json|exe|dll|png|svg)$/.test(x)) return true;
  return false;
}

function nearTranslationCall(lit) {
  const before = lit.source.slice(Math.max(0, lit.index - 100), lit.index);
  return /(?:\bt|translate|translateNotice)\s*\(\s*$/.test(before);
}
function nearUiAttribute(lit) {
  const before = lit.source.slice(Math.max(0, lit.index - 100), lit.index);
  return /\b(?:title|aria-label|placeholder|label|help|detail|alt)\s*=\s*(?:\{\s*)?$/.test(before);
}
function nearNoticeCall(lit) {
  const before = lit.source.slice(Math.max(0, lit.index - 120), lit.index);
  return /\b(?:appendNotice|failHydraStart)\s*\(\s*(?:[^,()]+,\s*)?$/.test(before);
}
function nearErrorConstructor(lit) {
  const before = lit.source.slice(Math.max(0, lit.index - 160), lit.index);
  return /\b(?:EngineError|Error|CodexProviderError|CodexConfigError|CodexProtocolError|SyntheticProviderError)\s*\([^()]*$/.test(before);
}
function nearProviderEvent(lit) {
  const before = lit.source.slice(Math.max(0, lit.index - 200), lit.index);
  const call = /\bcb\.on(?:Error\s*\(|Notice\?\.\()/g;
  let last = null;
  let m;
  while ((m = call.exec(before))) last = m;
  if (!last) return false;
  let depth = 1;
  const tail = before.slice(last.index + last[0].length);
  for (const ch of tail) {
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return false;
    }
  }
  const immediate = before.slice(-80);
  return /(?:\?\?|\|\||:)\s*$/.test(immediate) || /[\(,]\s*$/.test(immediate);
}
function nearVisibleProducerField(lit) {
  const before = lit.source.slice(Math.max(0, lit.index - 120), lit.index);
  return /\b(?:realUnavailableReason|headline|detail|reason|version)\s*:\s*(?:[^,{}()]*\?\s*)?$/.test(before);
}
function nearProviderLabel(lit) {
  const before = lit.source.slice(Math.max(0, lit.index - 120), lit.index);
  return /\b(?:MOCK_PROVIDER_LABEL|SYNTHETIC_PROVIDER_LABEL)\s*=\s*$/.test(before);
}
function nearMcpVisibleField(lit) {
  const before = lit.source.slice(Math.max(0, lit.index - 100), lit.index);
  return /\b(?:summary|label|help)\s*:\s*$/.test(before);
}
function nearInternalModelCall(lit) {
  const before = lit.source.slice(Math.max(0, lit.index - 180), lit.index);
  return /\b(?:refuseDelegation|enqueueFollowUp)\s*\(\s*(?:[^,()]+,\s*)?$/.test(before);
}

// Delegation refusals and prompts are instructions to the lead model. They may
// quote the internal fenced protocol and intentionally stay in English, just as
// the frozen Swift prompts do; they are not application copy to localize.
const internalInstruction = /(?:```hydra|\[Hydra\]|\bfiles\" array\b|\bfenced JSON\b|\bhydra block\b|do that part yourself|do the work yourself|do the rest yourself|not something to tell the user|\brounds of heads\b)/i;

const banned = [
  { re: /\bHydra\b/i, term: "Hydra" },
  { re: /\bChimera\b/i, term: "Chimera" },
  { re: /子智能体/, term: "子智能体" },
  { re: /\bfixture\b/i, term: "fixture" },
  { re: /\bmock\b/i, term: "mock" },
  { re: /\bsynthetic\b/i, term: "synthetic" },
  { re: /JSON-RPC/i, term: "JSON-RPC" },
  { re: /app-server/i, term: "app-server" },
  { re: /\bheads?\b/i, term: "head" },
];
const bannedZh = [
  ...banned,
  { re: /夹具/, term: "fixture" },
  { re: /合成/, term: "synthetic" },
  { re: /模拟/, term: "mock" },
];

// Locale values are shipped copy even when their English keys are reference
// data. Command-syntax compatibility strings may still mention the legacy
// head role in Latin command punctuation, so the generic English head ban is
// applied at use sites; catalogs are checked for the retired localized terms
// and for implementation vocabulary that should never survive translation.
const bannedLocaleValues = [
  ...banned.filter((b) => b.term !== "head"),
  { re: /夹具/, term: "fixture" },
  { re: /合成/, term: "synthetic" },
  { re: /模拟/, term: "mock" },
  { re: /ヘッド/, term: "head (ja)" },
  { re: /헤드/, term: "head (ko)" },
  { re: /フィクスチャ/, term: "fixture (ja)" },
  { re: /픽스처/, term: "fixture (ko)" },
  { re: /ペア/, term: "pair (ja)" },
  { re: /페어/, term: "pair (ko)" },
];

// Concatenations made entirely from already-localized fragments, numbers and
// units are not independent prose keys. Product and provider names follow the
// localization convention and stay in English.
const compositional = /^%@(?:\s|%@|[%@]|[—–\-·:.,()A-Za-z0-9]+)*$/u;
const unlocalizedExact = new Set(["T3 Code"]);
function exemptFromCoverage(text) {
  const x = text.trim();
  if (unlocalizedExact.has(x)) return true;
  // Attribution, key names and units follow product/license conventions and
  // intentionally stay untranslated even though they are visible.
  if (x === "Droppy Code" || x === "Droppy Code by Jordy Spruit (Droppy)" || x === "Tab" || x === "pt")
    return true;
  if (x === "%@\n\n%@") return true;
  if (/^%@\s?(?:B|KB|MB|GB|TB|M|K)$/.test(x)) return true;
  if (/^%@\s(?:B|KB|MB|GB|TB)\s%@$/.test(x)) return true;
  if (/^%@\s?[—–\-·:.,]\s?%@$/.test(x)) return true;
  if (/^%@\s?\(%@\)$/.test(x)) return true;
  if (/^%@ %@$/.test(x)) return true;
  // A prefixed parameterized notice is a wrapper around an independently
  // catalogued notice, not a separate prose key.
  if (x === "Sub-agents: %@") return true;
  // Technical examples and font fallback lists are placeholders/configuration,
  // not prose to translate.
  if (x === "https://localhost:3000/mcp" || x === "npx" || x === "-y @modelcontextprotocol/server-everything") return true;
  if (x === "KEY=value\nONE_PER_LINE=1") return true;
  if (x === "\"SF Mono\", \"Cascadia Mono\", Consolas, monospace") return true;
  return false;
}

const zhEntries = catalogEntries();
const zhKeys = new Set(zhEntries.keys());
const zhShapes = new Set([...zhKeys].map(shape));
const findings = [];
const add = (kind, lit, text) => {
  findings.push(`${rel(lit.file)}:${lit.line}: ${kind}: ${JSON.stringify(text)}`);
};

function hasCoverage(text, depth = 0) {
  if (zhKeys.has(text) || zhShapes.has(shape(text))) return true;
  // translateError localizes machine-prefixed diagnostics recursively:
  // a catalogued head such as CODEX_BUSY plus a catalogued tail is
  // covered even though the concatenation itself is not a catalog key.
  // Mirror that behavior here instead of demanding redundant entries for
  // every concrete diagnostic sentence.
  if (depth >= 8) return false;
  const i = text.indexOf(":");
  if (i <= 0) return false;
  const head = text.slice(0, i).trim();
  if (!zhKeys.has(head)) return false;
  const rest = text.slice(i + 1).trim();
  return rest.length === 0 || hasCoverage(rest, depth + 1);
}

function check(lit, text) {
  for (const b of banned) if (b.re.test(text)) add(`banned public term ${b.term}`, lit, text);
  if (!exemptFromCoverage(text) && !hasCoverage(text)) add("missing zh-Hans entry", lit, text);
  const zh = zhEntries.get(text)?.replace(/\bHEAD\b/g, "");
  if (zh) for (const b of bannedZh) if (b.re.test(zh)) add(`banned zh-Hans term ${b.term}`, lit, zh);
}

function jsxTextLiterals(file) {
  if (!file.endsWith(".tsx")) return [];
  const source = readFileSync(file, "utf8");
  const starts = lineStarts(source);
  const out = [];
  // A literal closing tag cannot appear in TypeScript outside JSX, so trailing
  // JSX text can be extracted without guessing at type parameters or
  // comparisons. Text split by an expression is still checked when its final
  // segment reaches the closing tag; leading segments in the current tree are
  // application copy passed through t() rather than raw JSX text.
  const re = /([^<>{}]*?)<\/[A-Za-z][\w.-]*\s*>/gs;
  for (const m of source.matchAll(re)) {
    const text = m[1]
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) continue;
    out.push({
      file,
      line: lineAt(starts, m.index),
      index: m.index,
      end: m.index + m[0].length,
      text,
      source,
      jsxText: true,
    });
  }
  return out;
}

function scanRenderer(file) {
  // i18n catalogs are the reference data, not use sites. markdown.ts is a
  // rendering utility whose backtick-heavy parser contains no copy of its
  // own; visible labels are passed in by its callers.
  if (
    /src[\\/]renderer[\\/]i18n\.ts$/.test(file) ||
    /src[\\/]renderer[\\/]markdown\.ts$/.test(file) ||
    /src[\\/]renderer[\\/]locales[\\/]/.test(file)
  ) return;
  const controlMarkerFilter = /src[\\/]renderer[\\/]messageGroups\.ts$/.test(file);
  for (const lit of [...literals(file), ...jsxTextLiterals(file)]) {
    const text = lit.text;
    if (!text.trim()) continue;
    // Stored-control-turn prefixes are matching data for old and current
    // model-facing messages; they are exactly what the filter hides.
    if (
      controlMarkerFilter &&
      (text === "[Hydra]" ||
        text === "Hydra did not send" ||
        text ===
          "The usage limit has reset. Continue exactly where you left off and finish the task.")
    ) continue;
    // Protocol parser needles are control strings even when they live in a
    // renderer component: the pill translates the parsed result instead of
    // rendering these markers as copy.
    if (
      internalInstruction.test(text) ||
      text === "For the lead:" ||
      text === "\n\nFor each finding, write one line"
    ) continue;
    const visible =
      (lit.jsxText === true && !nonProseJsxText(text)) ||
      nearTranslationCall(lit) ||
      nearUiAttribute(lit) ||
      plausibleCopy(text);
    if (!visible) continue;
    check(lit, text);
  }
}

function scanSubagentProducer(file) {
  for (const lit of literals(file)) {
    const text = lit.text;
    if (!text.trim()) continue;
    // Prefix tests used to exclude internal refusal turns from job metadata;
    // they are control-flow matching text, not copy shown as a sentence.
    if (text === "Hydra did not send") continue;
    if (nearInternalModelCall(lit) || internalInstruction.test(text)) continue;
    const subagentCopy = /\b(?:sub-agents?|heads?|hydra|combos?|pairs?)\b/i.test(text);
    const visible = nearNoticeCall(lit) || nearErrorConstructor(lit) || (subagentCopy && plausibleCopy(text));
    if (!visible) continue;
    check(lit, text);
  }
}

function scanHydraDelegation(file) {
  for (const lit of literals(file)) {
    const before = lit.source.slice(Math.max(0, lit.index - 160), lit.index);
    if (/\b(?:STALLED_NOTE|QUIET_STALL_NOTE)\s*=\s*$/.test(before)) check(lit, lit.text);
  }
}

function scanMcpCatalog(file) {
  for (const lit of literals(file)) {
    if (lit.text.trim() && nearMcpVisibleField(lit)) check(lit, lit.text);
  }
}

function scanLocaleCatalog(file) {
  const source = readFileSync(file, "utf8");
  const objectStart = source.indexOf("= {");
  const objectEnd = source.indexOf("\n};", objectStart);
  if (objectStart < 0 || objectEnd < 0) return;
  const lits = literals(file).filter((lit) => lit.index >= objectStart && lit.end < objectEnd);
  for (let i = 0; i + 1 < lits.length; i++) {
    const key = lits[i];
    const value = lits[i + 1];
    if (!/^\s*:\s*$/.test(source.slice(key.end, value.index))) continue;
    for (const b of bannedLocaleValues) {
      if (b.re.test(value.text)) add(`banned locale term ${b.term}`, value, value.text);
    }
    i++;
  }
}

function scanOfflineFixture(file) {
  // The offline runtime children are test doubles, but chunks, approval
  // cards, tool rows, plans and model labels they emit are rendered in the
  // real UI. Generated content is not catalogued as application copy; the
  // public-term ban still applies so implementation names never reach it.
  for (const lit of literals(file)) {
    const text = lit.text;
    const x = text.trim();
    if (!x || lit.inTemplateHole) continue;
    if (obviousInternal(x) && !/\s/.test(x)) continue;
    if (x.startsWith("[mock:") || x.startsWith("[syn:")) continue; // scripted trigger markers
    if (x.startsWith("codex-app-server-fixture/")) continue; // frozen wire user-agent
    for (const b of banned) if (b.re.test(text)) add(`banned public term ${b.term}`, lit, text);
  }
}

function scanVisibleProducer(file) {
  const providerSettings = /src[\\/]shared[\\/]providerSettings\.ts$/.test(file);
  const mainIndex = /src[\\/]main[\\/]index\.ts$/.test(file);
  for (const lit of literals(file)) {
    const text = lit.text;
    if (!text.trim() || internalInstruction.test(text)) continue;
    // Substitution expressions are represented as %@ in the enclosing
    // template; a fallback such as "?" inside the hole is not copy. Uppercase
    // constructor code arguments are identifiers, not prose messages.
    if (lit.inTemplateHole || /^[A-Z][A-Z0-9_]{2,}$/.test(text)) continue;
    // Usage-limit wire text is a control contract parsed by the engine, not
    // the sentence eventually shown in the usage-limit UI.
    if (text === "usage limit reached on the offline account" || text === "usage limit reached|%@") continue;
    // Provider adapters contain three kinds of text: application-owned
    // labels/errors, generated model content, and frozen wire/test protocol.
    // Only the first kind belongs to the UI catalog. Scripted replies,
    // delegation JSON, reasoning text, question content and control markers
    // are generated/model-facing data, so no broad prose heuristic runs here.
    // Error constructors are scanned when they use the provider's public
    // machine-prefixed diagnostic contract; unprefixed protocol invariants
    // are internal diagnostics, while field-assigned runtime reasons and
    // provider callback errors are scanned in their own visible contexts.
    const machineDiagnostic = /^[A-Z][A-Z0-9_]+(?:\s+mismatch)?:/.test(text);
    const visible =
      (nearErrorConstructor(lit) &&
        (machineDiagnostic || (mainIndex && plausibleCopy(text)))) ||
      nearProviderEvent(lit) ||
      nearVisibleProducerField(lit) ||
      nearProviderLabel(lit) ||
      (providerSettings && plausibleCopy(text));
    if (visible) check(lit, text);
  }
}

for (const f of walk(join(root, "src/renderer"))) {
  if (process.env.PUBLIC_WORDING_DEBUG) console.error(`scan ${rel(f)}`);
  scanRenderer(f);
}
for (const f of [
  join(root, "src/main/engine.ts"),
  join(root, "src/shared/hydra.ts"),
  join(root, "src/shared/hydraBackupMessages.ts"),
]) {
  if (process.env.PUBLIC_WORDING_DEBUG) console.error(`scan ${rel(f)}`);
  scanSubagentProducer(f);
}
{
  const f = join(root, "src/shared/hydraDelegation.ts");
  if (process.env.PUBLIC_WORDING_DEBUG) console.error(`scan ${rel(f)}`);
  scanHydraDelegation(f);
}
for (const f of [
  join(root, "src/main/codexAppServerProvider.ts"),
  join(root, "src/main/codexRuntimeConfig.ts"),
  join(root, "src/main/mockProvider.ts"),
  join(root, "src/main/index.ts"),
  join(root, "src/main/mcpService.ts"),
  join(root, "src/main/syntheticStdioProvider.ts"),
  join(root, "src/main/wallpaperService.ts"),
  join(root, "src/shared/providerSettings.ts"),
]) {
  if (process.env.PUBLIC_WORDING_DEBUG) console.error(`scan ${rel(f)}`);
  scanVisibleProducer(f);
}
{
  const f = join(root, "src/shared/mcpCatalog.ts");
  if (process.env.PUBLIC_WORDING_DEBUG) console.error(`scan ${rel(f)}`);
  scanMcpCatalog(f);
}
for (const f of walk(join(root, "src/renderer/locales"))) {
  if (process.env.PUBLIC_WORDING_DEBUG) console.error(`scan ${rel(f)}`);
  scanLocaleCatalog(f);
}
for (const f of [
  join(root, "tests/fixtures/codex-app-server.mjs"),
  join(root, "tests/fixtures/synthetic-stdio.mjs"),
]) {
  if (process.env.PUBLIC_WORDING_DEBUG) console.error(`scan ${rel(f)}`);
  scanOfflineFixture(f);
}

if (findings.length) {
  console.error(`public wording check failed (${findings.length} finding${findings.length === 1 ? "" : "s"})`);
  for (const f of findings) console.error(f);
  process.exit(1);
}
console.log("public wording check passed");
