// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-21.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Full structural + relational validation of the persisted store document.
// A file written by a NEWER schema is refused (fail closed — never wipe a
// newer app's data); an older/unknown version or any structural violation is
// treated as corruption: the original bytes are preserved aside before a
// clean document is started.

import {
  vArray,
  vBoolean,
  vEnum,
  vInt,
  vMaxString,
  vNonEmptyString,
  vNullable,
  vNumber,
  vObject,
  vOptional,
  vString,
  ValidationError,
  type Validator,
} from "../shared/validate";
import { SHORTCUT_COMMANDS, type KeyChord } from "../shared/shortcuts";
import { MODEL_LIST_LIMIT, type ModelPreference } from "../shared/modelList";
import {
  APPEARANCE_MODES,
  APP_LANGUAGE_IDS,
  PROVIDER_KINDS,
  RUNTIME_MODES,
  SCHEMA_VERSION,
  THEME_IDS,
  THEME_STYLE_IDS,
  WEATHER_WINDOW_MODES,
  legacyAppearanceOfTheme,
  migrateLegacyTheme,
  supportedRuntimeMode,
  type ChatThread,
  type RuntimeMode,
  type StoreFile,
  type ThreadContinuation,
} from "../shared/types";

/** Persisted bytes we can recover from: corrupt or from an older schema. */
export class CorruptStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CorruptStoreError";
  }
}

/** Persisted bytes we must never touch: written by a newer schema. */
export class NewerStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NewerStoreError";
  }
}

// Persistence capacity is deliberately separate from the IPC payload caps:
// a long legitimate history must never be declared corrupt. Capacity
// failures leave the original file untouched rather than resetting it.
const PERSIST_MAX_PROJECTS = 10_000;
const PERSIST_MAX_THREADS = 50_000;
const PERSIST_MAX_MESSAGES = 1_000_000; // per thread
const PERSIST_MAX_GRANTS = 10_000;
const PERSIST_MAX_FOLLOWUPS = 32; // per thread — bounded queue (F08)

const vTs = vNumber(0);
const vPiUsageWindow = vObject({
  id: vNonEmptyString(80),
  title: vNonEmptyString(120),
  percent: vNumber(0, 100),
  resetsAt: vOptional(vTs),
  detail: vOptional(vMaxString(160)),
  detailKind: vOptional(vEnum(["credits", "calls"] as const)),
  detailRemaining: vOptional(vMaxString(40)),
  detailTotal: vOptional(vMaxString(40)),
});
const vPiUsageSnapshot = vObject({
  providerID: vNonEmptyString(120),
  providerName: vOptional(vNonEmptyString(120)),
  source: vOptional(vNonEmptyString(40)),
  planName: vOptional(vNonEmptyString(120)),
  windows: vArray(vPiUsageWindow, 12),
  problem: vOptional(vMaxString(240)),
  problemKind: vOptional(vEnum(["authentication", "unavailable", "noWindows"] as const)),
  creditsInfo: vOptional(vObject({
    total: vNumber(),
    currency: vMaxString(16),
    toppedUp: vOptional(vNumber()),
    granted: vOptional(vNumber()),
    monthly: vOptional(vNumber()),
    isUsable: vBoolean,
  })),
  fetchedAt: vOptional(vTs),
  refreshable: vBoolean,
});
const vMessageRole = vEnum(["user", "assistant", "system"] as const);
const vMessageStatus = vEnum(["done", "streaming", "interrupted", "error", "denied", "cancelled"] as const);
const vApprovalStatus = vEnum(["pending", "resolved", "expired"] as const);
const vApprovalKind = vEnum(["command", "action", "plan"] as const);
const vApprovalRole = vEnum(["approve", "deny"] as const);
const vApprovalScope = vEnum(["once", "session", "always", "turn", "none"] as const);
const vTurnStatus = vEnum([
  "running",
  "waiting-approval",
  "done",
  "cancelled",
  "denied",
  "error",
  "interrupted",
] as const);

const vApprovalOption = vObject({
  id: vNonEmptyString(120),
  title: vNonEmptyString(200),
  role: vApprovalRole,
  scope: vApprovalScope,
});

const vApproval = vObject({
  id: vNonEmptyString(120),
  turnId: vNonEmptyString(120),
  kind: vApprovalKind,
  headline: vNonEmptyString(300),
  title: vNonEmptyString(4000),
  detail: vOptional(vString),
  reason: vOptional(vString),
  symbol: vString,
  options: vArray(vApprovalOption, 16),
  status: vApprovalStatus,
  resolvedOptionId: vOptional(vString),
  autoResolved: vOptional(vBoolean),
  providerKey: vOptional(vNonEmptyString(300)),
});

const vQuestionChoice = vObject({
  label: vNonEmptyString(500),
  detail: vOptional(vNonEmptyString(2000)),
});
const vQuestion = vObject({
  id: vNonEmptyString(200),
  header: vNonEmptyString(300),
  prompt: vNonEmptyString(4000),
  choices: vArray(vQuestionChoice, 16),
  // Optional so pre-P2-81 persisted in-flight questions load verbatim;
  // absent means the pinned Codex single-choice behavior.
  allowsMultiple: vOptional(vBoolean),
  allowsOther: vBoolean,
  isSecret: vBoolean,
});
const vQuestionRequest = vObject({
  providerKey: vNonEmptyString(300),
  questions: vArray(vQuestion, 8),
  status: vEnum(["pending", "answered", "expired"] as const),
});

const vTurn = vObject({
  id: vNonEmptyString(120),
  threadId: vNonEmptyString(120),
  status: vTurnStatus,
  seq: vInt(0, Number.MAX_SAFE_INTEGER),
  startedAt: vTs,
  endedAt: vOptional(vTs),
  error: vOptional(vString),
  approval: vOptional(vApproval),
  question: vOptional(vQuestionRequest),
  assistantMessageId: vNonEmptyString(120),
  providerTurnId: vOptional(vNonEmptyString(200)),
});

const vMessage = vObject({
  id: vNonEmptyString(120),
  role: vMessageRole,
  content: vString,
  status: vMessageStatus,
  ts: vTs,
  turnId: vOptional(vString),
  turnSummary: vOptional(
    vObject({
      startedAt: vTs,
      endedAt: vTs,
      status: vEnum(["done", "interrupted", "error", "denied", "cancelled"] as const),
    }),
  ),
  providerTurnId: vOptional(vNonEmptyString(200)),
  kind: vOptional(vEnum(["reasoning", "plan", "todos", "tool", "notice"] as const)),
  noticeLevel: vOptional(vEnum(["info", "warning", "error"] as const)),
  steps: vOptional(
    vArray(
      vObject({
        text: vNonEmptyString(500),
        status: vEnum(["pending", "active", "done"] as const),
      }),
      50,
    ),
  ),
  tool: vOptional(
    vObject({
      kind: vEnum(["command", "read", "search", "edit", "mcp", "web", "agent", "other"] as const),
      title: vOptional(vString),
      titleKey: vOptional(vNonEmptyString(120)),
      titleParams: vOptional(
        vArray(
          (v): string | number | null =>
            typeof v === "string" && v.length <= 500
              ? v
              : typeof v === "number" && Number.isFinite(v)
                ? v
                : null,
          8,
        ),
      ),
      detail: vOptional(vString),
      paths: vOptional(vArray(vNonEmptyString(500), 64)),
      state: vEnum(["running", "completed", "failed", "declined"] as const),
    }),
  ),
  // F05 attachment display descriptors — optional so every pre-A29
  // store loads verbatim; paths never cross into the renderer.
  attachments: vOptional(
    vArray(
      vObject({
        id: vNonEmptyString(120),
        name: vNonEmptyString(500),
        size: vNumber(0),
      }),
      8,
    ),
  ),
  // F22 report-batch marker — roster indexes; pre-A68 stores load
  // verbatim (field absent → plain user message).
  hydraHeads: vOptional(vArray(vInt(0, 1000), 64)),
  // F22 head-brief marker — absent on every pre-A70 store (frozen
  // isHydraBrief); the pill render keys off its presence.
  hydraBrief: vOptional(vBoolean),
});

const vClaudeThreadIdentity = vObject({
  accountID: vNonEmptyString(200),
  organizationID: vNonEmptyString(200),
  email: vNonEmptyString(320),
});

const vProviderThread = vObject({
  providerId: vEnum(PROVIDER_KINDS),
  codexThreadId: vNonEmptyString(200),
  cwd: vNonEmptyString(4000),
  codexHomeId: vNonEmptyString(4000),
  claudeAccountId: vOptional(vNonEmptyString(120)),
  claudeUsesDefaultAccount: vOptional(vBoolean),
  externalAccountKey: vOptional(vNonEmptyString(128)),
  claudeIdentity: vOptional(vClaudeThreadIdentity),
  schemaPin: vNonEmptyString(120),
  cliVersion: vNonEmptyString(200),
  savedAt: vTs,
});

// P1-38: the independent review's reviewer pick and its persisted card.
const vHydraReviewChoice = vObject({
  provider: vOptional(vMaxString(100)),
  model: vOptional(vMaxString(200)),
  effort: vOptional(vMaxString(100)),
});
const vHydraReview = vObject({
  id: vNonEmptyString(120),
  batchId: vNonEmptyString(200),
  reviewer: vNonEmptyString(400),
  provider: vOptional(vNonEmptyString(100)),
  findings: vMaxString(40_000),
  findingCount: vInt(0, 1000),
  diffBytes: vInt(0, 100_000_000),
  durationMs: vInt(0, 100_000_000),
  accepted: vOptional(vInt(0, 1000)),
  rejected: vOptional(vInt(0, 1000)),
  createdAt: vTs,
  turnId: vOptional(vNonEmptyString(120)),
});

const vHydraJobSummary = vObject({
  id: vNonEmptyString(120),
  isOpen: vBoolean,
  ending: vOptional(vEnum(["completed", "stopped", "failed"] as const)),
  merge: vOptional(vEnum(["merged", "nothing", "failed", "skipped"] as const)),
});

/** P1-44 Branch from here — where a branched chat came from. */
const vBranchOrigin = vObject({
  sourceThreadId: vNonEmptyString(120),
  sourceTitle: vNonEmptyString(500),
  lastCopiedMessageId: vOptional(vNonEmptyString(120)),
});

/** Frozen ChatThread decoding: a missing or unreadable runtime mode falls
 *  back to Supervised, never to a broader permission lane. */
const vStoredRuntimeMode: Validator<RuntimeMode> = (v) => {
  if (typeof v === "string" && (RUNTIME_MODES as readonly string[]).includes(v))
    return v as RuntimeMode;
  return "supervised";
};

const vThread = vObject({
  id: vNonEmptyString(120),
  projectId: vNullable(vNonEmptyString(120)),
  provider: vOptional(vEnum(PROVIDER_KINDS)),
  title: vNonEmptyString(300),
  createdAt: vTs,
  updatedAt: vTs,
  activityAt: vOptional(vTs),
  messages: vArray(vMessage, PERSIST_MAX_MESSAGES),
  turn: vNullable(vTurn),
  sessionGrants: vArray(vString, PERSIST_MAX_GRANTS),
  providerThread: vOptional(vProviderThread),
  compactReplyTranscriptOverride: vOptional(vEnum(["on", "off"] as const)),
  // Optional so every pre-F17 store loads verbatim. Structural check
  // only — the provider decides whether an id is usable.
  codexModel: vOptional(vNonEmptyString(200)),
  codexEffort: vOptional(vNonEmptyString(100)),
  codexServiceTier: vOptional(vNonEmptyString(100)),
  codexModelReported: vOptional(vNonEmptyString(200)),
  codexEffortReported: vOptional(vNonEmptyString(100)),
  // F08 queued follow-ups — bounded, optional for pre-F08 stores.
  followUps: vOptional(
    vArray(
      vObject({
        id: vNonEmptyString(120),
        text: vNonEmptyString(8000),
        createdAt: vTs,
        bundleId: vOptional(vNonEmptyString(120)),
        // P1-36: system-authored items drain as non-authored turns.
        unauthored: vOptional(vBoolean),
        // P1-38: a queued findings turn carries its review card id.
        reviewId: vOptional(vNonEmptyString(120)),
      }),
      PERSIST_MAX_FOLLOWUPS,
    ),
  ),
  isArchived: vOptional(vBoolean),
  isPinned: vOptional(vBoolean),
  sortOrder: vOptional(vNumber()),
  activityOrder: vOptional(vNumber()),
  activityOrderDay: vOptional(vTs),
  hasUnread: vOptional(vBoolean),
  unreadStatus: vOptional(vEnum(["done", "error", "interrupted"] as const)),
  interactionMode: vOptional(vEnum(["build", "plan"] as const)),
  contextUsage: vOptional(
    vObject({
      usedTokens: vInt(0, Number.MAX_SAFE_INTEGER),
      windowTokens: vOptional(vInt(1, Number.MAX_SAFE_INTEGER)),
    }),
  ),
  piUsage: vOptional(vPiUsageSnapshot),
  piSessionTokens: vOptional(vInt(0, 1_000_000_000)),
  piSessionCostUSD: vOptional(vNumber(0, 1_000_000)),
  // F11: thread-bound worktree directory — optional for pre-F11 stores.
  // The value is a path main created; re-verified live before any use.
  worktreeDir: vOptional(vNonEmptyString(2048)),
  branch: vOptional(vNonEmptyString(240)),
  continuation: vOptional((v): ThreadContinuation | undefined => {
    if (v === undefined) return undefined;
    const o = vObject({
      sourceThreadId: vNonEmptyString(120),
      sourceTitle: vNonEmptyString(500),
      createdAt: vTs,
      context: (x) => {
        const s = vString(x);
        if (s.length > 200_000)
          throw new ValidationError("string length out of range");
        return s;
      },
      isTruncated: vBoolean,
      sent: vBoolean,
      inheritedContext: vOptional((x) => {
        const t = vString(x);
        if (t.length > 200_000)
          throw new ValidationError("string length out of range");
        return t;
      }),
      inheritedIsTruncated: vOptional(vBoolean),
    })(v);
    return o as ThreadContinuation;
  }),
  runtimeMode: vOptional(vStoredRuntimeMode),
  // F21: per-chat Hydra choice + chosen pair — inert until F22 scheduling.
  hydraEnabled: vOptional(vBoolean),
  hydraPairId: vOptional(vNonEmptyString(120)),
  // P1-36: the chat's sub-agent mode (absent = derived).
  subagentMode: vOptional(vEnum(["same", "preset", "adaptive"] as const)),
  // P1-38: persisted independent-review cards.
  hydraReviews: vOptional(vArray(vHydraReview, 200)),
  // P2-63: settled Hydra jobs ledger.
  hydraJobs: vOptional(vArray(vHydraJobSummary, 200)),
  // P1-39: frozen hasStartedTurn — a turn reached a provider.
  hasStartedTurn: vOptional(vBoolean),
  // v2.2.34 keep-updated titles — see ChatThread.
  titleUserSet: vOptional(vBoolean),
  titleReviewTurns: vOptional(vInt(0, 1_000_000)),
  // P1-49: the model-maintained Goal/Stage conversation cue lives in the
  // thread head, so a sidebar hover can read it without the turn shard.
  cue: vOptional(
    vObject({
      goal: vMaxString(240),
      stage: vMaxString(360),
      turnID: vOptional(vNonEmptyString(120)),
      turnCount: vInt(0, 1_000_000),
      updatedAt: vTs,
    }),
  ),
  // F25: helper-chat binding (frozen parentThreadID / isInPanel).
  parentThreadId: vOptional(vNonEmptyString(120)),
  isInPanel: vOptional(vBoolean),
  // P1-44: provenance of a branched chat.
  branchOrigin: vOptional(vBranchOrigin),
});


// F12 project scripts — bounded list; every row needs a command before
// it may persist (the editor refuses to save incomplete rows, and the
// loader drops any that slip through).
const vProjectScript = vObject({
  id: vNonEmptyString(120),
  name: vNonEmptyString(160),
  command: vMaxString(4000),
  icon: vNonEmptyString(60),
  runOnWorktreeCreate: vBoolean,
});
const PERSIST_MAX_SCRIPTS = 32;

const vProject = vObject({
  id: vNonEmptyString(120),
  name: vNonEmptyString(300),
  createdAt: vTs,
  expanded: vBoolean,
  // Canonical attached directory (display metadata — grant authority
  // lives in workspace-grants.json) + the last computed availability.
  directory: vOptional(vNonEmptyString(4000)),
  directoryStatus: vOptional(vEnum(["available", "unavailable"] as const)),
  scripts: vOptional(vArray(vProjectScript, PERSIST_MAX_SCRIPTS)),
  // F01 icon — emoji mark verbatim, absent = folder. sanitizeIcon-shaped:
  // short, no control characters; any emoji (catalogue or not) is allowed.
  icon: vOptional(vNonEmptyString(32)),
  // v2.2.x shelved projects — see Project.
  isShelved: vOptional(vBoolean),
  shelvedAt: vOptional(vTs),
});

// F27 keyboard shortcuts: only real command ids, only the physical-key
// chord shape; a null value clears the command's binding. Structural
// check — refusal/conflict rules are judged by the recorder, not here.
const vChord = vObject({
  key: vNonEmptyString(40),
  mod: vBoolean,
  ctrl: vBoolean,
  alt: vBoolean,
  shift: vBoolean,
});

const vShortcuts: Validator<Record<string, KeyChord | null>> = (v) => {
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw new ValidationError("expected object");
  const rec = v as Record<string, unknown>;
  const out: Record<string, KeyChord | null> = {};
  for (const [key, val] of Object.entries(rec)) {
    if (!(SHORTCUT_COMMANDS as readonly string[]).includes(key))
      throw new ValidationError(`unknown shortcut command "${key}"`);
    out[key] = val === null ? null : vChord(val);
  }
  return out;
};

// F26 font sizes — absolute points per category, frozen ranges enforced
// at write time; unknown keys refuse (mirrors vShortcuts discipline).
const vFontSizes = vObject({
  ui: vOptional(vInt(12, 18)),
  content: vOptional(vInt(12, 18)),
  code: vOptional(vInt(11, 17)),
});

// F21 Hydra pairs — provider ids stay open strings (the frozen key space
// includes providers this build does not ship; readiness is a runtime
// question, not a persistence question). maxHeads bounded to the frozen
// 1..8 range.
const PERSIST_MAX_HYDRA_PAIRS = 64;
const PERSIST_MAX_HEAD_PROFILES = 32;

const vHydraHeadProfile = vObject({
  id: vNonEmptyString(120),
  name: vNonEmptyString(200),
  provider: vOptional(vNonEmptyString(100)),
  model: vOptional(vNonEmptyString(200)),
  effort: vOptional(vNonEmptyString(100)),
});

const vHydraPair = vObject({
  id: vNonEmptyString(120),
  provider: vNonEmptyString(100),
  orchestratorModel: vOptional(vNonEmptyString(200)),
  orchestratorEffort: vOptional(vNonEmptyString(100)),
  workerProvider: vOptional(vNonEmptyString(100)),
  workerModel: vOptional(vNonEmptyString(200)),
  workerEffort: vOptional(vNonEmptyString(100)),
  maxHeads: vOptional(vInt(1, 8)),
  concurrencyTier: vOptional(
    vEnum(["conservative", "relaxed", "unlimited"] as const),
  ),
  name: vOptional(vMaxString(200)),
  headsNote: vOptional(vMaxString(500)),
  headProfiles: vArray(vHydraHeadProfile, PERSIST_MAX_HEAD_PROFILES),
});

// P1-37 Chimera presets — adaptive sub-agent identities.
const vChimeraPick = vObject({
  provider: vOptional(vNonEmptyString(100)),
  model: vOptional(vNonEmptyString(200)),
  effort: vOptional(vNonEmptyString(100)),
});
const vChimeraPreset = vObject({
  id: vNonEmptyString(120),
  name: vOptional(vMaxString(200)),
  specialty: vOptional(vMaxString(1000)),
  pick: vOptional(vChimeraPick),
  builtin: vOptional(
    vEnum([
      "scout", "writer", "researcher", "tester", "builder", "designer",
      "reviewer", "solver", "secops", "data", "performance", "migrator",
      "media3D", "localizer", "product", "redTeam",
    ] as const),
  ),
  enabled: vOptional(vBoolean),
});
const vChimeraPickMap: Validator<Record<string, import("../shared/chimera").ChimeraPick>> = (v) => {
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw new ValidationError("expected object");
  const entries = Object.entries(v);
  if (entries.length > 64) throw new ValidationError("too many chimera role picks");
  const out: Record<string, import("../shared/chimera").ChimeraPick> = {};
  for (const [key, value] of entries) {
    if (
      !key ||
      key.length > 120 ||
      key === "__proto__" ||
      key === "constructor" ||
      key === "prototype"
    ) {
      throw new ValidationError("invalid chimera role id");
    }
    out[key] = vChimeraPick(value) as import("../shared/chimera").ChimeraPick;
  }
  return out;
};

// F17 model-list slices — pins carry the frozen provider/modelID identity
// shape and only reconcile against the live catalog at render time (a pin
// whose model a provider never reports still loads and shows by id).
const vModelPin = vObject({
  provider: vEnum(PROVIDER_KINDS),
  modelID: vNonEmptyString(200),
});
const vModelSection = vObject({
  id: vNonEmptyString(40),
  name: vNonEmptyString(200),
  position: vInt(0, 1000),
});
const vModelPreference = vObject({
  effort: vOptional(vNonEmptyString(100)),
  fastMode: vOptional(vBoolean),
});
const vModelPreferences: Validator<Record<string, ModelPreference>> = (v) => {
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw new ValidationError("expected object");
  const rec = v as Record<string, unknown>;
  const out: Record<string, ModelPreference> = {};
  for (const [key, val] of Object.entries(rec)) {
    if (!/^[a-z]+\/.{1,200}$/.test(key))
      throw new ValidationError(`bad model preference key "${key}"`);
    out[key] = vModelPreference(val);
  }
  return out;
};

// F18: env is a bounded KEY=VALUE map — keys are POSIX-safe names,
// values bounded; plain text by design (see Settings.mcpServers).
const vMcpEnv: Validator<Record<string, string>> = (v) => {
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw new ValidationError("expected object");
  const rec = v as Record<string, unknown>;
  if (Object.keys(rec).length > 64) throw new ValidationError("env exceeds 64 entries");
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(rec)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(key))
      throw new ValidationError(`bad env key "${key}"`);
    out[key] = vMaxString(4000)(val);
  }
  return out;
};

// F18: frozen MCP connections — stdio only in this slice. env values
// persist plaintext (the frozen Keychain split is out of slice).
// A73: HTTP header map for catalog servers — RFC 7230 token names.
const vMcpHeaders: Validator<Record<string, string>> = (v) => {
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw new ValidationError("expected object");
  const rec = v as Record<string, unknown>;
  if (Object.keys(rec).length > 32) throw new ValidationError("headers exceed 32 entries");
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(rec)) {
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,128}$/.test(key))
      throw new ValidationError(`bad header name "${key}"`);
    const s = vMaxString(2000)(val);
    if (/[\r\n]/.test(s)) throw new ValidationError(`bad header value "${key}"`);
    out[key] = s;
  }
  return out;
};

const vMcpServer = vObject({
  id: vNonEmptyString(120),
  name: vNonEmptyString(200),
  transport: vOptional(vEnum(["stdio", "http"] as const)),
  // Empty is allowed at the schema edge — HTTP entries carry no
  // command; the probe reports "missing" for a stdio entry without one.
  command: vMaxString(4000),
  args: vArray(vMaxString(4000), 64),
  env: vOptional(vMcpEnv),
  url: vOptional(vMaxString(2000)),
  headers: vOptional(vMcpHeaders),
  enabled: vOptional(vBoolean),
});

const RETIRED_SETTING_KEYS = [
  "performanceMode",
  "notifyOnDone",
  "commitInstructions",
  "antiSlopEnabled",
] as const;

/** Drop v2.x settings retired in v3.0.0 (P2-62), migrate legacy
 *  light/dark theme variants onto the 12 accent families + appearanceMode
 *  (P2-51), and migrate local control out of Alpha (P2-23) while keeping
 *  the effective state (`alphaEnabled && externalControlEnabled`) on first load. */
function stripRetiredSettings(raw: Record<string, unknown>): Record<string, unknown> {
  const s = raw.settings;
  if (typeof s !== "object" || s === null || Array.isArray(s)) return raw;
  const rec = s as Record<string, unknown>;
  const hasRetired = RETIRED_SETTING_KEYS.some((k) => k in rec);
  const rawTheme = typeof rec.theme === "string" ? rec.theme : null;
  const migratedTheme = rawTheme !== null ? migrateLegacyTheme(rawTheme) : null;
  const legacyAppearance = rawTheme !== null ? legacyAppearanceOfTheme(rawTheme) : null;
  const isCurrentTheme =
    rawTheme !== null && (THEME_IDS as readonly string[]).includes(rawTheme);
  const needsThemeMigration =
    migratedTheme !== null && (!isCurrentTheme || rec.appearanceMode === undefined);
  const needsControlLeftAlpha = rec.controlLeftAlpha !== true;
  const hasNullTextGen =
    rec.textGenerationModelID === null || rec.textGenerationEffort === null;
  if (!hasRetired && !needsThemeMigration && !needsControlLeftAlpha && !hasNullTextGen) return raw;
  const nextSettings = { ...rec };
  for (const k of RETIRED_SETTING_KEYS) delete nextSettings[k];
  if (nextSettings.textGenerationModelID === null) delete nextSettings.textGenerationModelID;
  if (nextSettings.textGenerationEffort === null) delete nextSettings.textGenerationEffort;
  if (needsThemeMigration && rawTheme !== null && migratedTheme !== null) {
    nextSettings.theme = migratedTheme;
    if (nextSettings.appearanceMode === undefined)
      nextSettings.appearanceMode = legacyAppearance ?? "system";
  }
  if (needsControlLeftAlpha) {
    nextSettings.externalControlEnabled =
      rec.alphaEnabled === true && rec.externalControlEnabled === true;
    nextSettings.controlLeftAlpha = true;
  }
  return { ...raw, settings: nextSettings };
}

const vSettings = vObject({
  theme: vEnum(THEME_IDS),
  themeStyle: vOptional(vEnum(THEME_STYLE_IDS)),
  appearanceMode: vOptional(vEnum(APPEARANCE_MODES)),
  accentThemeBeforeCreation: vOptional(vEnum(THEME_IDS)),
  language: vEnum(APP_LANGUAGE_IDS),
  alwaysAllow: vArray(vString, PERSIST_MAX_GRANTS),
  // Optional so every pre-A49 store loads verbatim — absent means the
  // frozen default (on).
  chimeWhenFinished: vOptional(vBoolean),
  // Optional so existing stores load verbatim — absent means the frozen
  // default (on), while textGeneration=off still wins generation-wide.
  promptPredictionsEnabled: vOptional(vBoolean),
  threadCuesEnabled: vOptional(vBoolean),
  compactReplies: vOptional(vBoolean),
  autoContinueAfterLimit: vOptional(vBoolean),
  // Optional so every pre-A43 store loads verbatim — absent means the
  // frozen default (on).
  confirmBeforeDeleting: vOptional(vBoolean),
  // Optional so every pre-A47 store loads verbatim — absent means the
  // frozen default (on).
  recentDownloadsPicker: vOptional(vBoolean),
  // Optional so every pre-A78 store loads verbatim — absent means the
  // frozen defaults: recent location, fullAccess mode, auto workspace,
  // thinking hidden, working card on.
  newThreadLocation: vOptional(vEnum(["recent", "standalone"] as const)),
  defaultRuntimeMode: vOptional(vEnum(RUNTIME_MODES)),
  defaultWorkspaceMode: vOptional(vEnum(["local", "worktree", "auto"] as const)),
  showReasoning: vOptional(vBoolean),
  showsWorkingCard: vOptional(vBoolean),
  weatherWindowMode: vOptional(vEnum(WEATHER_WINDOW_MODES)),
  lastWeatherWindowMode: vOptional(vEnum(["porthole", "full"] as const)),
  showsSkylight: vOptional(vBoolean),
  // F33: CLI install receipt — path of the client our shim points at.
  cliInstallationTarget: vOptional(vNonEmptyString(4000)),
  // Optional so every pre-P2N store loads verbatim. Structural check only
  // — path validity is re-proven separately at runtime resolution.
  codexExecutable: vOptional(vNonEmptyString(4000)),
  // Optional so every pre-A21 store loads verbatim — absent means off.
  taskSleepMode: vOptional(vEnum(["off", "system", "display"] as const)),
  textGeneration: vOptional(vEnum(["automatic", "codex", "off"] as const)),
  textGenerationModelID: vOptional(vNullable(vNonEmptyString(200))),
  textGenerationEffort: vOptional(vNullable(vNonEmptyString(64))),
  threadTitles: vOptional(vEnum(["once", "updated"] as const)),
  autoShelveDays: vOptional(vInt(0, 14)),
  shelvedGroupName: vOptional(vNullable(vNonEmptyString(60))),
  quickChatEnabled: vOptional(vBoolean),
  // Optional so every pre-A35 store loads verbatim — overrides only;
  // a stored null chord means the shortcut was cleared (frozen Override).
  shortcuts: vOptional(vShortcuts),
  // P2-23: local control now follows externalControlEnabled alone;
  // alphaEnabled is kept for older stores and controlLeftAlpha marks
  // completion of the one-time conjunction migration.
  alphaEnabled: vOptional(vBoolean),
  externalControlEnabled: vOptional(vBoolean),
  controlLeftAlpha: vOptional(vBoolean),
  // P2-25: Remote MCP lives outside Alpha under Settings > Connections.
  remoteMCPEnabled: vOptional(vBoolean),
  remoteMCPFullAccess: vOptional(vBoolean),
  remoteMCPPublicURL: vOptional(vMaxString(2000)),
  remoteMCPPort: vOptional(vInt(0, 65535)),
  // Optional so every pre-A38 store loads verbatim — absent = the
  // frozen defaults 14/15/13 (see shared/typeScale.ts).
  fontSizes: vOptional(vFontSizes),
  // F21 Hydra — optional so every pre-A41 store loads verbatim; absent
  // means the frozen defaults (see shared/hydra.ts + Settings docs).
  hydraEnabled: vOptional(vBoolean),
  hydraDefaultEnabled: vOptional(vBoolean),
  hydraQueueHeads: vOptional(vBoolean),
  hydraAlwaysHeads: vOptional(vBoolean),
  hydraIsolateHeads: vOptional(vBoolean),
  hydraMaxHeads: vOptional(vInt(1, 8)),
  hydraConcurrencyTier: vOptional(
    vEnum(["conservative", "relaxed", "unlimited"] as const),
  ),
  hydraAutoMerge: vOptional(vBoolean),
  // Legacy key from before the switch was removed: accepted on load so
  // stores carrying it still open, ignored everywhere else.
  hydraReviewHeads: vOptional(vBoolean),
  hydraArchivesCodexHeads: vOptional(vBoolean),
  hydraShowsHeadDetails: vOptional(vBoolean),
  hydraAutoOpensPanels: vOptional(vBoolean),
  hydraAutoPopsHeads: vOptional(vBoolean),
  hydraTempersHeadEffort: vOptional(vBoolean),
  hasSeenHydraIntro: vOptional(vBoolean),
  hydraPairs: vOptional(vArray(vHydraPair, PERSIST_MAX_HYDRA_PAIRS)),
  lastHydraPairId: vOptional(vNonEmptyString(120)),
  lastNewChatPairId: vOptional(vNonEmptyString(120)),
  lastNewChatModel: vOptional(vModelPin),
  lastNewChatProvider: vOptional(vEnum(PROVIDER_KINDS)),
  newThreadDefaultPairId: vOptional(vNonEmptyString(120)),
  // P1-36: the sub-agent mode new chats seed from — optional so every
  // pre-P1-36 store loads verbatim; absent = derived per chat.
  subagentModeDefault: vOptional(
    vEnum(["same", "preset", "adaptive"] as const),
  ),
  // P1-37: adaptive identities + auto-dispatch — optional so every
  // pre-P1-37 store loads verbatim; absent presets = the six built-ins.
  chimeraPresets: vOptional(vArray(vChimeraPreset, 64)),
  chimeraPinnedColumns: vOptional(vArray(vNullable(vChimeraPick), 3)),
  chimeraRoleOtherPicks: vOptional(vChimeraPickMap),
  chimeraRoleUsesOtherSlot: vOptional(vArray(vNonEmptyString(120), 64)),
  chimeraAutoDispatch: vOptional(vBoolean),
  // P1-12: the delegation level — optional so every pre-P1-12 store
  // loads verbatim; absent = "active".
  hydraTilt: vOptional(
    vEnum(["restrained", "active", "aggressive"] as const),
  ),
  hydraReviewEnabled: vOptional(vBoolean),
  // P1-38: the independent review's two reviewer picks — optional so
  // every pre-P1-38 store loads verbatim.
  hydraReviewFirst: vOptional(vHydraReviewChoice),
  hydraReviewSecond: vOptional(vHydraReviewChoice),
  // F17: frozen modelList / modelSections / collapsedModelSections /
  // modelPreferences — pins organize the picker; the catalog stays
  // provider-owned. Optional so every pre-A53 store loads verbatim.
  modelList: vOptional(vArray(vModelPin, MODEL_LIST_LIMIT)),
  modelSections: vOptional(vArray(vModelSection, 60)),
  collapsedModelSections: vOptional(vArray(vNonEmptyString(40), 60)),
  modelPreferences: vOptional(vModelPreferences),
  // P1-25: frozen hidesOutdatedModels — optional so every pre-P1-25
  // store loads verbatim; absent = ON (the frozen default).
  hideOutdatedModels: vOptional(vBoolean),
  // P2-39: Settings > Providers visibility + default-off card switches.
  hiddenProviders: vOptional(vArray(vNonEmptyString(80), 40)),
  checksCLIUpdates: vOptional(vBoolean),
  showsProviderUsage: vOptional(vBoolean),
  showsProviderBinaryPaths: vOptional(vBoolean),
  // F18: optional so every pre-A54 store loads verbatim.
  mcpServers: vOptional(vArray(vMcpServer, 32)),
  // F26: wallpaper file is a library basename the install path minted;
  // softness/opacity clamp to the frozen 0..1 slider range.
  wallpaper: vOptional(
    vObject({
      file: (v): string => {
        const s = vNonEmptyString(200)(v);
        if (!/^wallpaper-[0-9a-f-]{36}\.(png|jpe?g|webp|gif|bmp)$/.test(s))
          throw new ValidationError("bad wallpaper file name");
        return s;
      },
      softness: vNumber(0, 1),
    }),
  ),
  backdropOpacity: vOptional(vNumber(0, 1)),
  // F25: optional so every pre-A65 store loads verbatim — the dragged
  // helper-panel size (frozen panelSize), refitted to the pane on use.
  helperPanelSize: vOptional(
    vObject({ width: vInt(200, 4000), height: vInt(140, 4000) }),
  ),
  // A81: dragged layout sizes — sidebar edge (210–440) and terminal
  // drawer top edge (140–760), frozen SidebarLayout/terminalHeight.
  sidebarWidth: vOptional(vNumber(210, 440)),
  sidebarActivityView: vOptional(vBoolean),
  sidebarProjectsCollapsed: vOptional(vBoolean),
  sidebarTasksCollapsed: vOptional(vBoolean),
  terminalHeight: vOptional(vNumber(140, 760)),
  // P2-55: version tracking for Settings > Version "What's new".
  whatsNewInstalledVersion: vOptional(vNonEmptyString(80)),
  whatsNewPreviousVersion: vOptional(vNonEmptyString(80)),
  whatsNewSeenVersion: vOptional(vNonEmptyString(80)),
});

// F05 recent-slash-commands map: provider-keyed, names bounded to the
// slash-command charset, 100 entries per provider (frozen cap).
const vCommandName: Validator<string> = (v) => {
  const s = vString(v);
  if (!/^[a-z0-9-]{1,64}$/.test(s))
    throw new ValidationError(`bad command name "${s}"`);
  return s;
};

const vRecentCommands: Validator<Record<string, string[]>> = (v) => {
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw new ValidationError("expected object");
  const rec = v as Record<string, unknown>;
  const keys = Object.keys(rec);
  if (keys.length > 32) throw new ValidationError("too many provider keys");
  const out: Record<string, string[]> = {};
  for (const key of keys) {
    if (!/^[a-z0-9-]{1,32}$/.test(key))
      throw new ValidationError(`bad provider key "${key}"`);
    out[key] = vArray(vCommandName, 100)(rec[key]);
  }
  return out;
};

/**
 * F30 segmented turn storage (frozen StoredTurnFile port): the head's
 * thread rows carry metadata only — messages/turn live in
 * turns/<id>.json. A legacy monolith head still carries them inline, so
 * both fields are optional AT THE HEAD; the store hydrates them before
 * anything else reads the document.
 */
const vThreadHead = vObject({
  id: vNonEmptyString(120),
  projectId: vNullable(vNonEmptyString(120)),
  provider: vOptional(vEnum(PROVIDER_KINDS)),
  title: vNonEmptyString(300),
  createdAt: vTs,
  updatedAt: vTs,
  activityAt: vOptional(vTs),
  messages: vOptional(vArray(vMessage, PERSIST_MAX_MESSAGES)),
  turn: vOptional(vNullable(vTurn)),
  sessionGrants: vArray(vString, PERSIST_MAX_GRANTS),
  providerThread: vOptional(vProviderThread),
  compactReplyTranscriptOverride: vOptional(vEnum(["on", "off"] as const)),
  codexModel: vOptional(vNonEmptyString(200)),
  codexEffort: vOptional(vNonEmptyString(100)),
  codexServiceTier: vOptional(vNonEmptyString(100)),
  codexModelReported: vOptional(vNonEmptyString(200)),
  codexEffortReported: vOptional(vNonEmptyString(100)),
  followUps: vOptional(
    vArray(
      vObject({
        id: vNonEmptyString(120),
        text: vNonEmptyString(8000),
        createdAt: vTs,
        bundleId: vOptional(vNonEmptyString(120)),
        // P1-36: system-authored items drain as non-authored turns.
        unauthored: vOptional(vBoolean),
        // P1-38: a queued findings turn carries its review card id.
        reviewId: vOptional(vNonEmptyString(120)),
      }),
      PERSIST_MAX_FOLLOWUPS,
    ),
  ),
  isArchived: vOptional(vBoolean),
  isPinned: vOptional(vBoolean),
  sortOrder: vOptional(vNumber()),
  activityOrder: vOptional(vNumber()),
  activityOrderDay: vOptional(vTs),
  hasUnread: vOptional(vBoolean),
  unreadStatus: vOptional(vEnum(["done", "error", "interrupted"] as const)),
  interactionMode: vOptional(vEnum(["build", "plan"] as const)),
  contextUsage: vOptional(
    vObject({
      usedTokens: vInt(0, Number.MAX_SAFE_INTEGER),
      windowTokens: vOptional(vInt(1, Number.MAX_SAFE_INTEGER)),
    }),
  ),
  piUsage: vOptional(vPiUsageSnapshot),
  piSessionTokens: vOptional(vInt(0, 1_000_000_000)),
  piSessionCostUSD: vOptional(vNumber(0, 1_000_000)),
  worktreeDir: vOptional(vNonEmptyString(2048)),
  branch: vOptional(vNonEmptyString(240)),
  continuation: vOptional((v): ThreadContinuation | undefined => {
    if (v === undefined) return undefined;
    const o = vObject({
      sourceThreadId: vNonEmptyString(120),
      sourceTitle: vNonEmptyString(500),
      createdAt: vTs,
      context: (x) => {
        const s = vString(x);
        if (s.length > 200_000)
          throw new ValidationError("string length out of range");
        return s;
      },
      isTruncated: vBoolean,
      sent: vBoolean,
      inheritedContext: vOptional((x) => {
        const t = vString(x);
        if (t.length > 200_000)
          throw new ValidationError("string length out of range");
        return t;
      }),
      inheritedIsTruncated: vOptional(vBoolean),
    })(v);
    return o as ThreadContinuation;
  }),
  runtimeMode: vOptional(vStoredRuntimeMode),
  // F21: per-chat Hydra choice + chosen pair — inert until F22 scheduling.
  hydraEnabled: vOptional(vBoolean),
  hydraPairId: vOptional(vNonEmptyString(120)),
  // P1-36: the chat's sub-agent mode (absent = derived).
  subagentMode: vOptional(vEnum(["same", "preset", "adaptive"] as const)),
  // v3.4.0 ChatThread.chimeraLastPicks — remembered per-role casting picks.
  chimeraLastPicks: vOptional(vChimeraPickMap),
  // v2.2.34 keep-updated titles — see ChatThread.
  titleUserSet: vOptional(vBoolean),
  titleReviewTurns: vOptional(vInt(0, 1_000_000)),
  // P1-49: segmented heads carry the same persisted cue so hover rows can
  // read it without opening the turn shard.
  cue: vOptional(
    vObject({
      goal: vMaxString(240),
      stage: vMaxString(360),
      turnID: vOptional(vNonEmptyString(120)),
      turnCount: vInt(0, 1_000_000),
      updatedAt: vTs,
    }),
  ),
  // F22: head-thread marker + lead roster counter (see ChatThread).
  hydraSpawnCount: vOptional(vInt(0, 1_000_000)),
  hydraHead: vOptional(
    vObject({
      leadId: vNonEmptyString(120),
      headIndex: vInt(0, 10_000),
      name: vNonEmptyString(80),
      task: vNonEmptyString(600),
      chimeraRole: vOptional(vMaxString(200)),
      batchId: vNonEmptyString(120),
      status: vEnum(["running", "completed", "stopped", "failed"] as const),
      summary: vOptional(vMaxString(64 * 1024)),
      stalledNote: vOptional(vMaxString(4000)),
      stopReason: vOptional(vEnum(["stalled"] as const)),
      toolCalls: vOptional(vInt(0, 1_000_000)),
      elapsedMs: vOptional(vNumber(0, 1e12)),
      profile: vOptional(vMaxString(120)),
      baseTree: vOptional(vMaxString(120)),
      landingCheckout: vOptional(vMaxString(2000)),
      landing: vOptional(
        vObject({
          files: vArray(
            vObject({
              path: vMaxString(2000),
              additions: vInt(0, 100_000_000),
              deletions: vInt(0, 100_000_000),
            }),
            10_000,
          ),
          conflicts: vArray(vMaxString(2000), 10_000),
          patchPath: vOptional(vMaxString(2000)),
          error: vOptional(vMaxString(4000)),
        }),
      ),
      targetCheckout: vOptional(vMaxString(2000)),
      homeCheckout: vOptional(vBoolean),
      isNonGitCheckout: vOptional(vBoolean),
      // P2-05: the head's owned file list and its in-place backup
      // record (frozen HydraHeadInfo files*/backup* fields).
      files: vOptional(vArray(vMaxString(2000), 10_000)),
      filesBase: vOptional(vMaxString(2000)),
      backupPath: vOptional(vMaxString(2000)),
      backupReportAppended: vOptional(vBoolean),
      reportNotes: vOptional(
        vObject({
          deviations: vOptional(vMaxString(2000)),
          unfinished: vOptional(vMaxString(2000)),
          uncertain: vOptional(vMaxString(2000)),
        }),
      ),
      backupOwnedPaths: vOptional(vArray(vMaxString(2000), 10_000)),
      backedUpFiles: vOptional(vArray(vMaxString(2000), 10_000)),
      newFiles: vOptional(vArray(vMaxString(2000), 10_000)),
      notBackedUpFiles: vOptional(vArray(vMaxString(2000), 10_000)),
      copyKept: vOptional(vBoolean),
      landingPending: vOptional(vBoolean),
      mergedAt: vOptional(vTs),
      spawnedAt: vTs,
      finishedAt: vOptional(vTs),
    }),
  ),
  // P1-38: the lead's independent-review cards.
  hydraReviews: vOptional(vArray(vHydraReview, 200)),
  // P2-63: settled Hydra jobs ledger.
  hydraJobs: vOptional(vArray(vHydraJobSummary, 200)),
  // P1-39: frozen hasStartedTurn — a turn reached a provider.
  hasStartedTurn: vOptional(vBoolean),
  // F25: helper-chat binding (frozen parentThreadID / isInPanel).
  parentThreadId: vOptional(vNonEmptyString(120)),
  isInPanel: vOptional(vBoolean),
  // P1-44: provenance of a branched chat.
  branchOrigin: vOptional(vBranchOrigin),
});

const vStoreHead = vObject({
  schemaVersion: vInt(0, Number.MAX_SAFE_INTEGER),
  projects: vArray(vProject, PERSIST_MAX_PROJECTS),
  threads: vArray(vThreadHead, PERSIST_MAX_THREADS),
  settings: vSettings,
  ui: vObject({ selectedThreadId: vNullable(vString) }),
  recentCommands: vOptional(vRecentCommands),
  // Marker distinguishing a segmented head from a legacy monolith —
  // absent means threads carry messages/turn inline (pre-A40 files).
  turnStorage: vOptional(vEnum(["segments"] as const)),
  // P2-82 hot/cold partition generation (frozen LibraryPartitionStore):
  // the newer generation wins when a crash leaves one thread indexed in
  // both files. Legacy rows have no generation and lose to any split write.
  writeGeneration: vOptional(vInt(0, Number.MAX_SAFE_INTEGER)),
  // True once library-cold/store-cold has ever been established. The marker
  // lets a later open fail closed when that partition disappears instead of
  // silently presenting archived chats as deleted.
  hasColdPartition: vOptional(vBoolean),
});

/** One turns/<id>.json segment — the thread's whole message history plus
 *  its latest (possibly live) turn record. */
const vTurnSegment = vObject({
  schemaVersion: vInt(0, Number.MAX_SAFE_INTEGER),
  threadId: vNonEmptyString(120),
  messages: vArray(vMessage, PERSIST_MAX_MESSAGES),
  turn: vNullable(vTurn),
});

export interface TurnSegmentDoc {
  schemaVersion: number;
  threadId: string;
  messages: ChatThread["messages"];
  turn: ChatThread["turn"];
}

/** Head-thread shape after hydration begins — messages/turn may still
 *  be absent until the segment loads. */
export type HeadThread = Omit<ChatThread, "messages" | "turn"> & {
  messages?: ChatThread["messages"];
  turn?: ChatThread["turn"] | null;
};
export type StoreHead = Omit<StoreFile, "threads"> & {
  threads: HeadThread[];
  turnStorage?: "segments";
  writeGeneration?: number;
  hasColdPartition?: boolean;
};

const vColdStoreHead = vObject({
  schemaVersion: vInt(0, Number.MAX_SAFE_INTEGER),
  threads: vArray(vThreadHead, PERSIST_MAX_THREADS),
  writeGeneration: vOptional(vInt(0, Number.MAX_SAFE_INTEGER)),
});

/** P2-82 cold archive partition. Like the frozen ColdLibraryFile it carries
 *  only archived thread rows and crash-recovery metadata — not a second copy
 *  of settings, UI state or project records that would make routine hot-store
 *  changes dirty the cold file. */
export interface ColdStoreHead {
  schemaVersion: number;
  threads: HeadThread[];
  writeGeneration?: number;
}

/** Validate the cold archive partition without requiring hot-store UI,
 *  settings or project fields. Project affiliation is owned by the hot index;
 *  crash reconciliation here needs only stable thread rows and generations. */
export function validateColdStoreHead(parsed: unknown): ColdStoreHead {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new CorruptStoreError("cold store document is not an object");
  const version = (parsed as { schemaVersion?: unknown }).schemaVersion;
  if (typeof version === "number" && Number.isInteger(version) && version > SCHEMA_VERSION)
    throw new NewerStoreError(
      `cold store was written by schema version ${version} (this build reads ${SCHEMA_VERSION}); refusing to overwrite it`,
    );
  const raw = parsed as Record<string, unknown>;
  if (Array.isArray(raw.threads)) {
    if (raw.threads.length > PERSIST_MAX_THREADS)
      throw new Error("cold store threads exceeds this build's capacity; original data is unchanged");
    for (const thread of raw.threads) {
      if (typeof thread !== "object" || thread === null) continue;
      const row = thread as { messages?: unknown; sessionGrants?: unknown };
      if (Array.isArray(row.messages) && row.messages.length > PERSIST_MAX_MESSAGES)
        throw new Error("cold store messages exceeds this build's capacity; original data is unchanged");
      if (Array.isArray(row.sessionGrants) && row.sessionGrants.length > PERSIST_MAX_GRANTS)
        throw new Error("cold store session grants exceeds this build's capacity; original data is unchanged");
    }
  }
  let doc: ColdStoreHead;
  try {
    doc = vColdStoreHead(raw) as ColdStoreHead;
  } catch (e) {
    throw new CorruptStoreError(
      `invalid cold store document: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  if (doc.schemaVersion !== SCHEMA_VERSION)
    throw new CorruptStoreError(`unsupported cold store schemaVersion ${doc.schemaVersion}`);
  for (const t of doc.threads) {
    t.runtimeMode = supportedRuntimeMode(t.provider ?? "codex", t.runtimeMode ?? "supervised");
  }
  const threadIds = new Set<string>();
  for (const t of doc.threads) {
    if (threadIds.has(t.id)) throw new CorruptStoreError(`duplicate cold store thread id ${t.id}`);
    threadIds.add(t.id);
    if (t.messages !== undefined || t.turn !== undefined)
      checkThreadIntegrity({
        id: t.id,
        messages: t.messages ?? [],
        turn: t.turn ?? null,
      });
  }
  return doc;
}

/**
 * Per-thread relational integrity — identical rules for a monolith
 * thread and a hydrated head thread. Exported so the segment loader can
 * quarantine a single bad turn file instead of failing the library.
 */
export function checkThreadIntegrity(t: {
  id: string;
  messages: ChatThread["messages"];
  turn: ChatThread["turn"];
}): void {
  const messageIds = new Set<string>();
  for (const m of t.messages) {
    if (messageIds.has(m.id)) throw new CorruptStoreError(`duplicate message id ${m.id}`);
    messageIds.add(m.id);
    if (m.status === "streaming") {
      const live =
        t.turn !== null &&
        t.turn !== undefined &&
        m.turnId === t.turn.id &&
        (t.turn.status === "running" || t.turn.status === "waiting-approval");
      if (!live)
        throw new CorruptStoreError(
          `streaming message ${m.id} without a live turn to produce it`,
        );
    }
  }
  const turn = t.turn;
  if (turn) {
    if (turn.threadId !== t.id)
      throw new CorruptStoreError(`turn ${turn.id} claims foreign thread ${turn.threadId}`);
    const assistantMsg = t.messages.find((m) => m.id === turn.assistantMessageId);
    if (!assistantMsg)
      throw new CorruptStoreError(`turn ${turn.id} references missing assistant message`);
    if (assistantMsg.role !== "assistant")
      throw new CorruptStoreError(`turn ${turn.id} assistant message has role ${assistantMsg.role}`);
    if (assistantMsg.turnId !== turn.id)
      throw new CorruptStoreError(
        `turn ${turn.id} assistant message belongs to turn ${assistantMsg.turnId}`,
      );
    const approval = turn.approval;
    if (approval) {
      if (approval.turnId !== turn.id)
        throw new CorruptStoreError(`approval ${approval.id} claims foreign turn ${approval.turnId}`);
      const optionIds = new Set(approval.options.map((o) => o.id));
      if (optionIds.size !== approval.options.length)
        throw new CorruptStoreError(`approval ${approval.id} has duplicate option ids`);
      if (approval.status === "pending" && turn.status !== "waiting-approval")
        throw new CorruptStoreError(
          `pending approval ${approval.id} on ${turn.status} turn ${turn.id}`,
        );
      if (approval.resolvedOptionId !== undefined && !optionIds.has(approval.resolvedOptionId))
        throw new CorruptStoreError(`approval ${approval.id} resolves to unknown option`);
      if (approval.status === "resolved" && approval.resolvedOptionId === undefined)
        throw new CorruptStoreError(`approval ${approval.id} resolved without an option`);
      if (approval.status === "pending" && approval.resolvedOptionId !== undefined)
        throw new CorruptStoreError(`pending approval ${approval.id} already records an option`);
      if (approval.autoResolved === true && approval.status !== "resolved")
        throw new CorruptStoreError(`autoResolved flag on unresolved approval ${approval.id}`);
    }
    if (turn.status === "waiting-approval" && (!approval || approval.status !== "pending"))
      throw new CorruptStoreError(`waiting-approval turn ${turn.id} lacks a pending approval`);
  }
}

/** Validate one turns/<id>.json file — shape only; integrity against the
 *  head row is the caller's (checkThreadIntegrity on the merged row). */
export function validateTurnSegment(parsed: unknown): TurnSegmentDoc {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new CorruptStoreError("turn segment is not an object");
  try {
    return vTurnSegment(parsed) as TurnSegmentDoc;
  } catch (e) {
    throw new CorruptStoreError(
      `invalid turn segment: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

/** Validate the head document: shape, capacities, marker and the
 *  head-level relational rules (id uniqueness and project refs). Selection
 *  referential integrity belongs to Store.open(): the hot index alone is not
 *  authoritative once archived rows live in the cold partition.
 *  Per-thread message/turn integrity runs after hydration. */
export function validateStoreHead(parsed: unknown): StoreHead {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new CorruptStoreError("store document is not an object");
  const version = (parsed as { schemaVersion?: unknown }).schemaVersion;
  if (typeof version === "number" && Number.isInteger(version) && version > SCHEMA_VERSION)
    throw new NewerStoreError(
      `store was written by schema version ${version} (this build reads ${SCHEMA_VERSION}); refusing to overwrite it`,
    );
  const raw = parsed as Record<string, unknown>;
  const checkCapacity = (value: unknown, limit: number, label: string): void => {
    if (Array.isArray(value) && value.length > limit)
      throw new Error(`store ${label} exceeds this build's capacity; original data is unchanged`);
  };
  checkCapacity(raw.projects, PERSIST_MAX_PROJECTS, "projects");
  checkCapacity(raw.threads, PERSIST_MAX_THREADS, "threads");
  if (Array.isArray(raw.threads)) {
    for (const thread of raw.threads) {
      if (typeof thread !== "object" || thread === null) continue;
      checkCapacity(thread.messages, PERSIST_MAX_MESSAGES, "messages");
      checkCapacity(thread.sessionGrants, PERSIST_MAX_GRANTS, "session grants");
    }
  }
  if (typeof raw.settings === "object" && raw.settings !== null)
    checkCapacity((raw.settings as Record<string, unknown>).alwaysAllow, PERSIST_MAX_GRANTS, "grants");
  let doc: StoreHead;
  try {
    doc = vStoreHead(stripRetiredSettings(raw)) as StoreHead;
  } catch (e) {
    throw new CorruptStoreError(
      `invalid store document: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  if (doc.schemaVersion !== SCHEMA_VERSION)
    throw new CorruptStoreError(`unsupported schemaVersion ${doc.schemaVersion}`);

  // Frozen ChatThread decoding clamps every stored permission choice
  // through the provider's support matrix before the thread can run again.
  for (const t of doc.threads) {
    t.runtimeMode = supportedRuntimeMode(t.provider ?? "codex", t.runtimeMode ?? "supervised");
  }

  const projectIds = new Set<string>();
  for (const p of doc.projects) {
    if (projectIds.has(p.id)) throw new CorruptStoreError(`duplicate project id ${p.id}`);
    projectIds.add(p.id);
  }
  const threadIds = new Set<string>();
  for (const t of doc.threads) {
    if (threadIds.has(t.id)) throw new CorruptStoreError(`duplicate thread id ${t.id}`);
    threadIds.add(t.id);
    if (t.projectId !== null && !projectIds.has(t.projectId))
      throw new CorruptStoreError(`thread ${t.id} points at unknown project ${t.projectId}`);
    // Legacy inline rows are complete already — check them here so a
    // monolith head needs no second pass.
    if (t.messages !== undefined || t.turn !== undefined)
      checkThreadIntegrity({
        id: t.id,
        messages: t.messages ?? [],
        turn: t.turn ?? null,
      });
  }
  return doc;
}

const vStoreFile = vObject({
  schemaVersion: vInt(0, Number.MAX_SAFE_INTEGER),
  projects: vArray(vProject, PERSIST_MAX_PROJECTS),
  threads: vArray(vThread, PERSIST_MAX_THREADS),
  settings: vSettings,
  ui: vObject({ selectedThreadId: vNullable(vString) }),
  // Optional so every pre-A28 store loads verbatim.
  recentCommands: vOptional(vRecentCommands),
});

/**
 * Validate a parsed store document: strict shape, enums, unique ids and
 * referential integrity. Throws NewerStoreError for newer schema files,
 * CorruptStoreError for anything else that does not conform.
 */
export function validateStoreFile(parsed: unknown): StoreFile {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new CorruptStoreError("store document is not an object");
  const version = (parsed as { schemaVersion?: unknown }).schemaVersion;
  if (typeof version === "number" && Number.isInteger(version) && version > SCHEMA_VERSION)
    throw new NewerStoreError(
      `store was written by schema version ${version} (this build reads ${SCHEMA_VERSION}); refusing to overwrite it`,
    );

  const raw = parsed as Record<string, unknown>;
  const checkCapacity = (value: unknown, limit: number, label: string): void => {
    if (Array.isArray(value) && value.length > limit)
      throw new Error(`store ${label} exceeds this build's capacity; original data is unchanged`);
  };
  checkCapacity(raw.projects, PERSIST_MAX_PROJECTS, "projects");
  checkCapacity(raw.threads, PERSIST_MAX_THREADS, "threads");
  if (Array.isArray(raw.threads)) {
    for (const thread of raw.threads) {
      if (typeof thread !== "object" || thread === null) continue;
      checkCapacity(thread.messages, PERSIST_MAX_MESSAGES, "messages");
      checkCapacity(thread.sessionGrants, PERSIST_MAX_GRANTS, "session grants");
    }
  }
  if (typeof raw.settings === "object" && raw.settings !== null)
    checkCapacity((raw.settings as Record<string, unknown>).alwaysAllow, PERSIST_MAX_GRANTS, "grants");

  let doc: StoreFile;
  try {
    doc = vStoreFile(stripRetiredSettings(raw)) as StoreFile;
  } catch (e) {
    throw new CorruptStoreError(
      `invalid store document: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  if (doc.schemaVersion !== SCHEMA_VERSION)
    throw new CorruptStoreError(`unsupported schemaVersion ${doc.schemaVersion}`);

  // Frozen ChatThread decoding clamps every stored permission choice
  // through the provider's support matrix before the thread can run again.
  for (const t of doc.threads) {
    t.runtimeMode = supportedRuntimeMode(t.provider ?? "codex", t.runtimeMode ?? "supervised");
  }

  // ---- relational integrity ---------------------------------------------
  const projectIds = new Set<string>();
  for (const p of doc.projects) {
    if (projectIds.has(p.id)) throw new CorruptStoreError(`duplicate project id ${p.id}`);
    projectIds.add(p.id);
  }
  const threadIds = new Set<string>();
  for (const t of doc.threads) {
    if (threadIds.has(t.id)) throw new CorruptStoreError(`duplicate thread id ${t.id}`);
    threadIds.add(t.id);
    if (t.projectId !== null && !projectIds.has(t.projectId))
      throw new CorruptStoreError(`thread ${t.id} points at unknown project ${t.projectId}`);
    // Only the LATEST turn is persisted per thread, so messages produced
    // by earlier (ended) turns legitimately reference turn ids that no
    // longer exist in the file — that includes A22+ user messages, which
    // carry the id of the turn they started. What IS checkable:
    //  · "streaming" is only legal on the current turn's assistant while
    //    that turn is running or waiting — every other path ends the
    //    message (done/interrupted/…) before it can persist.
    checkThreadIntegrity(t);
  }
  if (doc.ui.selectedThreadId !== null && !threadIds.has(doc.ui.selectedThreadId))
    throw new CorruptStoreError(`ui.selectedThreadId points at unknown thread`);
  return doc;
}
