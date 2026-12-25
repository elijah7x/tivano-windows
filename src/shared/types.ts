// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Shared contracts between main, preload and renderer. No Node or DOM APIs here.

import type { KeyChord } from "./shortcuts";
import type { HydraPair } from "./hydra";
import type { ModelPin, ModelSection, ModelPreference } from "./modelList";
import type { McpServerConfig } from "./mcp";
import type { WallpaperSetting } from "./wallpaper";
import type { PiUsageSnapshot } from "./piUsage";

/** P1-36/P0-27: sub-agent modes translated from the v3.4.0 picker and
 *  settings model. Same-model = heads on this chat's model; Preset = heads
 *  on a saved lead↔heads combo (a HydraPair); Adaptive = the lead titles
 *  each role and routes it through the Chimera role/model configuration.
 *  Absent on a thread = derived: a saved pair means "preset", otherwise
 *  "same". Cross-provider execution remains bounded by available providers. */
export type SubagentMode = "same" | "preset" | "adaptive";

export const SCHEMA_VERSION = 1;

export const TURN_TEXT_LIMIT = 16_000;

/** Persisted marker appended to interrupted streaming messages. The
 *  renderer localizes it for display; stored content stays stable. */
export const INTERRUPTED_MARKER = "[interrupted by restart — not resumed]";

/** P2-51: the 12 named v3.0.0 accent families (AppTheme.swift raw case values, allCases order). */
export const THEME_IDS = [
  "system",
  "breeze",
  "everforest",
  "matrix",
  "nord",
  "github",
  "nightOwl",
  "catppuccin",
  "rosePine",
  "monokai",
  "claude",
  "ayu",
] as const;
export type ThemeId = (typeof THEME_IDS)[number];

/** P2-51: appearance mode (v3.4.0 ThemeStyle.swift AppearanceMode), paired with the 12 named accent colors. */
export const APPEARANCE_MODES = ["system", "light", "dark"] as const;
export type AppearanceMode = (typeof APPEARANCE_MODES)[number];

/** P0-23: v3.4.0 ThemeStyle.swift — the three window treatments. On Windows
 *  Liquid Glass is the app's translucent-glass visual style rather than a
 *  version-gated macOS material, so all three choices are available. */
export const THEME_STYLE_IDS = ["liquidGlass", "texture", "create"] as const;
export type ThemeStyleId = (typeof THEME_STYLE_IDS)[number];

/** v3.4.0 AppSettings.defaultBackdropOpacity(for:): Liquid Glass starts on
 *  a firmer base; Texture and Creation start at the midpoint. */
export function defaultBackdropOpacityForThemeStyle(style: ThemeStyleId | undefined): number {
  return style === "liquidGlass" ? 0.85 : 0.5;
}

/** P2-47: v3.0.0 Weather window mode (AppSettings.swift WeatherWindowMode). */
export const WEATHER_WINDOW_MODES = ["porthole", "full", "off"] as const;
export type WeatherWindowMode = (typeof WEATHER_WINDOW_MODES)[number];

const LEGACY_THEME_MAP: Record<string, ThemeId> = {
  breezeLight: "breeze",
  breezeDark: "breeze",
  light: "system",
  dark: "system",
  catppuccinMocha: "catppuccin",
  catppuccinLatte: "catppuccin",
  dracula: "catppuccin",
  codex: "catppuccin",
  tokyoNight: "nightOwl",
  kanagawa: "nightOwl",
  cursor: "nord",
  oneDark: "github",
  githubDark: "github",
  githubLight: "github",
  solarized: "github",
  solarizedDark: "github",
  solarizedLight: "github",
  claudeLight: "claude",
  gruvbox: "claude",
  gruvboxLight: "claude",
  creation: "claude",
};

const LEGACY_LIGHT_THEMES = new Set([
  "breezeLight",
  "light",
  "catppuccinLatte",
  "gruvboxLight",
  "solarizedLight",
  "githubLight",
  "claudeLight",
]);

const LEGACY_DARK_THEMES = new Set([
  "breezeDark",
  "dark",
  "catppuccinMocha",
  "dracula",
  "tokyoNight",
  "nord",
  "gruvbox",
  "oneDark",
  "everforest",
  "kanagawa",
  "rosePine",
  "solarizedDark",
  "githubDark",
  "ayu",
  "nightOwl",
  "monokai",
  "claude",
  "codex",
  "cursor",
  "matrix",
]);

/** Map current and retired v2.x theme ids onto the 12 v3.0.0 accent families. */
export function migrateLegacyTheme(raw: string): ThemeId | null {
  if ((THEME_IDS as readonly string[]).includes(raw)) return raw as ThemeId;
  return LEGACY_THEME_MAP[raw] ?? null;
}

/** Return the fixed appearance a retired v2.x theme implied, or null for follow-OS / unknown. */
export function legacyAppearanceOfTheme(raw: string): AppearanceMode | null {
  if (LEGACY_LIGHT_THEMES.has(raw)) return "light";
  if (LEGACY_DARK_THEMES.has(raw)) return "dark";
  return null;
}

/** P2-51: normalize an OS accent color string (Electron `systemPreferences.getAccentColor()`
 *  8-char RGBA hex like `"0078d4ff"`, or 6-char RGB hex) into a 6-char uppercase RGB hex,
 *  returning null when absent, malformed, or fully transparent (`alpha === "00"`). */
export function normalizeOsAccentHex(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{6}$/.test(trimmed)) return trimmed.toUpperCase();
  if (/^[0-9a-fA-F]{8}$/.test(trimmed)) {
    if (trimmed.slice(6, 8) === "00") return null;
    return trimmed.slice(0, 6).toUpperCase();
  }
  return null;
}
export const LANGUAGE_IDS = ["en", "zh-Hans", "zh-Hant", "ja", "ko", "fr"] as const;
export type LanguageId = (typeof LANGUAGE_IDS)[number];

/** v3.4.0 AppSettings.swift AppLanguage — the concrete UI languages plus
 *  System default. The renderer resolves System against the host locale. */
export const APP_LANGUAGE_IDS = ["system", ...LANGUAGE_IDS] as const;
export type AppLanguageId = (typeof APP_LANGUAGE_IDS)[number];

/** Windows counterpart of macOS AppleLanguages resolution: use the host
 *  locale's primary language when it is one of Tivano's UI languages, with
 *  Chinese script region fallbacks, and English otherwise. */
function hostSystemLocales(): string[] {
  if (typeof navigator !== "undefined") {
    const preferred = Array.isArray(navigator.languages) ? navigator.languages.filter(Boolean) : [];
    if (preferred.length > 0) return preferred;
    if (navigator.language) return [navigator.language];
  }
  try {
    const locale = Intl.DateTimeFormat().resolvedOptions().locale;
    return locale ? [locale] : [];
  } catch {
    return [];
  }
}

function concreteLanguageForLocale(systemLocale: string | null | undefined): LanguageId | null {
  const tag = (systemLocale ?? "").replace("_", "-").toLowerCase();
  if (!tag) return null;
  if (tag.startsWith("zh")) {
    return tag.includes("hant") || tag.includes("tw") || tag.includes("hk") || tag.includes("mo")
      ? "zh-Hant"
      : "zh-Hans";
  }
  if (tag.startsWith("ja")) return "ja";
  if (tag.startsWith("ko")) return "ko";
  if (tag.startsWith("fr")) return "fr";
  if (tag.startsWith("en")) return "en";
  return null;
}

export function resolveAppLanguage(language: AppLanguageId, systemLocale?: string | null): LanguageId {
  if (language !== "system") return language;
  if (systemLocale != null) return concreteLanguageForLocale(systemLocale) ?? "en";
  for (const locale of hostSystemLocales()) {
    const concrete = concreteLanguageForLocale(locale);
    if (concrete) return concrete;
  }
  return "en";
}

export const LANGUAGE_LABELS: Record<LanguageId, string> = {
  en: "English",
  "zh-Hans": "简体中文",
  "zh-Hant": "繁體中文",
  ja: "日本語",
  ko: "한국어",
  fr: "Français",
};

export type TextGenerationChoice = "automatic" | "codex" | "off";

export interface Settings {
  theme: ThemeId;
  /** P0-23: v3.4.0 window treatment (absent = Liquid Glass). */
  themeStyle?: ThemeStyleId;
  /** P2-51: light / dark / match-system appearance mode (absent = "system"). */
  appearanceMode?: AppearanceMode;
  /** Internal restore slot for the frozen Creation style transition: entering
   *  Creation remembers the accent here, selects Coral Red, and leaving restores it. */
  accentThemeBeforeCreation?: ThemeId;
  language: AppLanguageId;
  /** Mock-scope "always allow" grants, keyed by synthetic action kind. */
  alwaysAllow: string[];
  /** F28: frozen chimeWhenFinished (default TRUE) — a soft chime when a
   *  turn finishes, whether or not the thread is in view. Optional so
   *  pre-A49 stores load verbatim; absent means the frozen default. */
  chimeWhenFinished?: boolean;
  /** Frozen promptPredictionsEnabled (default TRUE) — after a reply, a
   *  background model may suggest the next message in the empty composer.
   *  textGeneration=off still disables generation even when this is on. */
  promptPredictionsEnabled?: boolean;
  /** Frozen threadCuesEnabled (default FALSE) — a background model may
   *  maintain the short Goal/Stage cue shown in the sidebar hover card and
   *  chat header. textGeneration=off still disables generation. */
  threadCuesEnabled?: boolean;
  /** Frozen compactReplies (default FALSE) — asks ordinary chats for short,
   *  direct answers through the provider's session instructions. */
  compactReplies?: boolean;
  // F02: frozen confirmBeforeDeleting (default true) — gates whether a
  // thread delete asks first. Optional so pre-A43 stores load verbatim.
  confirmBeforeDeleting?: boolean;
  /**
   * F05: frozen recentDownloadsPicker (default true) — the attach
   * button opens the recent-downloads popover instead of the file
   * dialog. Optional so pre-A47 stores load verbatim.
   */
  recentDownloadsPicker?: boolean;
  /**
   * F01: frozen newThreadLocation (default "recent") — where an
   * ordinary new thread lands: "recent" follows the selected chat's
   * project (including its standalone status), "standalone" always
   * lands in Tasks. A thread created from a project button still
   * places itself in that project. Optional so pre-A78 stores load
   * verbatim.
   */
  newThreadLocation?: "recent" | "standalone";
  /**
   * F06: frozen defaultRuntimeMode (default "fullAccess") — seeds the
   * new thread's runtimeMode at creation; the per-thread picker then
   * overrides it. Optional so pre-A78 stores load verbatim.
   */
  defaultRuntimeMode?: RuntimeMode;
  /**
   * F11 + P1-39: frozen defaultWorkspaceMode (upstream default "auto"
   * since v3.0.0) — a project-bound ordinary new thread starts in a
   * fresh git worktree when "worktree"; under "auto" it edits the
   * project folder directly while idle and gains a worktree on first
   * send when another chat is already active in that checkout.
   * Standalone threads have no project, so the default stays local for
   * them. Optional so pre-A78 stores load verbatim.
   */
  defaultWorkspaceMode?: "local" | "worktree" | "auto";
  /**
   * F03: frozen showReasoning (default false) — the agent's thinking
   * stays hidden unless toggled on. Optional so pre-A78 stores load
   * verbatim.
   */
  showReasoning?: boolean;
  /**
   * F03: frozen showsWorkingCard (default true) — the running turn's
   * working indicator is a card carrying the live progress bar; false
   * shows the plain one-line badge. Optional so pre-A78 stores load
   * verbatim.
   */
  showsWorkingCard?: boolean;
  /**
   * P2-47: v3.0.0 Weather window mode (default "porthole").
   * Legacy showsSkylight is kept for pre-P2-47 stores and localControl bool alias.
   */
  weatherWindowMode?: WeatherWindowMode;
  lastWeatherWindowMode?: "porthole" | "full";
  showsSkylight?: boolean;
  /**
   * F33: receipt for the CLI command shim installed on request — the
   * absolute client path the shim points at (frozen cliInstallationTarget).
   * Absent = nothing installed by us. Never enables local control.
   */
  cliInstallationTarget?: string;
  /**
   * F20: usage-limit auto-continue opt-in — a turn that fails on the
   * provider's usage limit waits for the advertised reset (+60s margin,
   * 5s floor) and sends the continue message itself. Absent = off.
   */
  autoContinueAfterLimit?: boolean;
  /**
   * User-saved Codex CLI path (physical, validated at save time).
   * Consulted ONLY at the next launch's runtime resolution — setting it
   * never hot-swaps the running adapter. Absent on every old store.
   */
  codexExecutable?: string;
  /**
   * F29: while tasks run, optionally keep the machine awake. "system"
   * blocks idle system sleep only (screen may still dim); "display" also
   * keeps the screen lit. Manual sleep and closing the lid still work —
   * the OS owns those. Absent on old stores = off.
   */
  taskSleepMode?: TaskSleepMode;
  /**
   * P2-18: background text generation (thread titles, commit messages,
   * composer predictions). "automatic" selects the first catalog row whose
   * id/name contains the Terra keyword at low effort;
   * "codex" uses the chosen textGenerationModelID / textGenerationEffort;
   * "off" disables all background text generation. Absent on old stores =
   * "automatic".
   */
  textGeneration?: TextGenerationChoice;
  textGenerationModelID?: string;
  textGenerationEffort?: string;
  /**
   * v2.2.34 Settings › Text generation › Thread titles. "once" names a
   * chat from its first turn and leaves it (today's behavior); "updated"
   * looks at the chat again every six completed turns and renames it
   * when the work has moved on, keeping the title when it still fits.
   * Titles the user set never change either way. Absent = "once".
   */
  threadTitles?: "once" | "updated";
  /**
   * v2.2.x Settings › General › Conversation auto-shelve: idle days
   * before a project shelves itself (0/off = never; frozen 3|7|14).
   * A project with a running, unread or open thread is never auto-shelved.
   */
  autoShelveDays?: 0 | 3 | 7 | 14;
  /**
   * v2.2.22: custom name for the shelved-projects group; null/absent
   * restores the default "Shelved projects".
   */
  shelvedGroupName?: string | null;
  /**
   * v2.2.34 quick chat: the global shortcut (⇧⌘Space default, rebound
   * through Settings › Shortcuts › quickChat) opens the minimal box over
   * other apps. Off by default — frozen parity.
   */
  quickChatEnabled?: boolean;
  /**
   * F27: keyboard-shortcut OVERRIDES only — a present chord replaces the
   * command's default; a stored null clears that command's binding
   * entirely (frozen Override semantics — absent keys fall back to the
   * frozen defaultChord). Keys are ShortcutCommandIds; chords carry the
   * physical KeyboardEvent.code plus modifier flags (mod = platform
   * primary, ctrl = literal Control on macOS).
   */
  shortcuts?: Record<string, KeyChord | null>;
  /**
   * P2-23: local control now follows `externalControlEnabled` alone (absent =
   * off). `alphaEnabled` is retained for older stores and callers, and
   * `controlLeftAlpha` marks that the one-time conjunction migration
   * (`externalControlEnabled = alphaEnabled && externalControlEnabled`) has
   * already run on load.
   */
  alphaEnabled?: boolean;
  externalControlEnabled?: boolean;
  controlLeftAlpha?: boolean;
  /** P2-25: Remote MCP (outside Alpha, under Settings > Connections). */
  remoteMCPEnabled?: boolean;
  remoteMCPFullAccess?: boolean;
  remoteMCPPublicURL?: string;
  remoteMCPPort?: number;
  /**
   * F26: frozen uiFontSize/contentFontSize/codeFontSize — absolute point
   * sizes per category (ui 12–18, content 12–18, code 11–17). The offset
   * from stock (13/13/12) applies to every size in that category.
   * Absent on old stores = the frozen defaults 14/15/13.
   */
  fontSizes?: FontSizeSettings;
  /**
   * F21: frozen Hydra configuration layer. `hydraEnabled` is the app-wide
   * master switch (frozen default ON — "what the app is for"); in this
   * build no head-scheduling runtime consumes it yet (F22), so it is
   * inert durable config and the Hydra settings section says so.
   * `hydraDefaultEnabled` is the per-chat default new threads seed from;
   * every per-chat flip saves here too (frozen parity). `hydraPairs`
   * holds the configured lead↔heads pairings (HydraPair model in
   * shared/hydra.ts). Absent on old stores = frozen defaults.
   */
  hydraEnabled?: boolean;
  hydraDefaultEnabled?: boolean;
  /** Queued follow-ups go to a head at once instead of waiting for the
   *  turn (frozen default true). */
  hydraQueueHeads?: boolean;
  /** Every message goes to a head while there is room (frozen default
   *  false). */
  hydraAlwaysHeads?: boolean;
  /** A Tivano-run head gets a copy of the checkout of its own (frozen
   *  default true). */
  hydraIsolateHeads?: boolean;
  /** Legacy page-wide cap on heads at work at once (1–8); migrated into
   *  hydraConcurrencyTier by v3.4.0 settings writes. */
  hydraMaxHeads?: number;
  /** v3.4.0 AppSettings.hydraConcurrencyTier — how aggressively the lead
   *  may parallelize across chats; absent = unlimited. */
  hydraConcurrencyTier?: import("./hydra").HydraConcurrencyTier;
  /** After the team is done, publish+merge its work (frozen default
   *  false — requires a configured remote and access). */
  hydraAutoMerge?: boolean;
  /** Auto-archive finished Codex head sessions (provider-side history;
   *  frozen default false). */
  hydraArchivesCodexHeads?: boolean;
  /** A head's panel shows its whole conversation instead of the progress
   *  bar (frozen default false). */
  hydraShowsHeadDetails?: boolean;
  /** Floating panels open automatically when heads run (frozen
   *  settings.hydraAutoOpensPanels, default true). Off keeps heads
   *  running with a top-bar indicator + a working pill that opens the
   *  panel on demand. */
  hydraAutoOpensPanels?: boolean;
  /** Each head after the first gets a panel of its own (frozen default
   *  false — one panel lists every head). */
  hydraAutoPopsHeads?: boolean;
  /** Lower the default reasoning effort for heads (frozen default true;
   *  effort set in a pair is unaffected). */
  hydraTempersHeadEffort?: boolean;
  /** The first chat's Hydra intro was read (frozen default false). */
  hasSeenHydraIntro?: boolean;
  /** The configured lead↔heads pairings. */
  hydraPairs?: HydraPair[];
  /** The pair the model picker last put a chat on. */
  lastHydraPairId?: string;
  /** P2-03: the pair the picker last selected locally (kept for the Recent row). */
  lastNewChatPairId?: string;
  /** P2-03: the model the picker last selected locally. */
  lastNewChatModel?: ModelPin;
  /** v3.4.0 Library.providerKeyForNewChat: the provider the next ordinary
   *  chat starts on when the picker offers more than one ready provider. */
  lastNewChatProvider?: ProviderKind;
  /** P2-42: the preset new chats start from (frozen
   *  newThreadDefault.pair); absent = Last selection. */
  newThreadDefaultPairId?: string;
  /** P1-36: the sub-agent mode new chats seed from (frozen picker
   *  default); absent = derived per chat. */
  subagentModeDefault?: SubagentMode;
  /** P1-37: the adaptive mode's sub-agent identities (frozen
   *  settings.chimeraPresets); absent = the six built-ins. */
  chimeraPresets?: import("./chimera").ChimeraPreset[];
  /** v3.4.0 AppSettings.chimeraPinnedColumns — the three fixed common
   *  model slots shown across adaptive roles. Exactly three positions are
   *  kept; null is an empty slot. */
  chimeraPinnedColumns?: (import("./chimera").ChimeraPick | null)[];
  /** v3.4.0 AppSettings.chimeraRoleOtherPicks — remembered dedicated
   *  Other-model pick by adaptive role id. */
  chimeraRoleOtherPicks?: Record<string, import("./chimera").ChimeraPick>;
  /** v3.4.0 AppSettings.chimeraRoleUsesOtherSlot — adaptive role ids whose
   *  active routing is their dedicated +1 Other slot, even when its model
   *  matches a fixed slot. */
  chimeraRoleUsesOtherSlot?: string[];
  /** P1-37: auto-dispatch — adaptive heads go out without the per-role
   *  model confirm (frozen settings.chimeraAutoDispatch). */
  chimeraAutoDispatch?: boolean;
  /** P1-12: "How much sub-agents take on" — the delegation level new
   *  leads run on (frozen launch.tilt; absent = "active"). */
  hydraTilt?: import("./hydraDelegation").HydraTilt;
  /** P1-38: once a team finishes, an independent reviewer model reads
   *  its changes and sends findings to the lead (frozen
   *  hydraReviewEnabled, default true). */
  hydraReviewEnabled?: boolean;
  /** P1-38: the independent review's first and second reviewer pick
   *  (frozen hydraReviewFirst / hydraReviewSecond); the second is the
   *  fallback when the first cannot run. */
  hydraReviewFirst?: import("./hydraReview").HydraReviewChoice;
  hydraReviewSecond?: import("./hydraReview").HydraReviewChoice;
  /**
   * F17: frozen modelList / modelSections / collapsedModelSections /
   * modelPreferences. Pins only ORGANIZE the model picker — the catalog
   * itself stays provider-owned (models:list); a pin whose model never
   * appeared in a catalog still shows by id. Sections are headings
   * positioned in the unified list (see shared/modelList.ts); collapsed
   * holds section ids folded in Settings and the picker. Preferences
   * are the per-pin defaults new selections adopt, keyed "provider/
   * modelID". All optional so pre-A53 stores load verbatim; absent =
   * empty list (picker shows every catalog model).
   */
  modelList?: ModelPin[];
  modelSections?: ModelSection[];
  collapsedModelSections?: string[];
  modelPreferences?: Record<string, ModelPreference>;
  /** P1-25: frozen hidesOutdatedModels (default ON) — pickers and the
   *  Settings catalog trim to each vendor's three newest versions while
   *  chosen/pinned/Hydra/in-use rows always show. Absent = ON so stores
   *  written before this change load with it on. */
  hideOutdatedModels?: boolean;
  /** P2-39: provider ids hidden from Settings > Providers (absent = none). */
  hiddenProviders?: string[];
  /** P2-39: CLI update checks (default off; saved only on Windows). */
  checksCLIUpdates?: boolean;
  /** P0-25: frozen showsProviderUsage — plan limits and balances in provider cards. */
  showsProviderUsage?: boolean;
  /** P2-39: show each provider card's executable path (default off). */
  showsProviderBinaryPaths?: boolean;
  /**
   * F18 bounded slice: local MCP servers over stdio (frozen MCPStore
   * connections). Probing spawns the real command; bridging servers
   * into provider sessions is not implemented — these are user config
   * + live-check state only. `env` values persist plaintext here (the
   * frozen Keychain split is out of slice). Absent on old stores.
   */
  mcpServers?: McpServerConfig[];
  /**
   * F26 wallpaper (bounded): a picture the user picked, stored inside
   * the library. `file` is a wallpaper-*.ext BASENAME — main installs
   * it; the renderer never supplies a path. `softness` 0..1 blurs.
   */
  wallpaper?: WallpaperSetting;
  /**
   * v3.4.0 transparency slider, frozen 0..1. Absent means the current theme
   * style's stock value (0.85 for Liquid Glass, 0.5 for Texture/Creation).
   * On this opaque window it honestly modulates surfaces and the wallpaper
   * picture's own opacity; real desktop show-through is never claimed.
   */
  backdropOpacity?: number;
  /**
   * F25: the helper panel's user-dragged size (frozen AppSettings.
   * panelSize). Absent = the frozen 400×adaptive default; always
   * re-fitted to the live pane before use.
   */
  helperPanelSize?: { width: number; height: number };
  /** A81: edge-dragged sidebar width — frozen SidebarLayout defaults
   *  (absent = 268; the 210–440 bounds live in the validator and the
   *  drag clamps). */
  sidebarWidth?: number;
  /** v3.2.2 AppSettings: sidebar focus/section state persists. */
  sidebarActivityView?: boolean;
  sidebarProjectsCollapsed?: boolean;
  sidebarTasksCollapsed?: boolean;
  /** A81: top-edge-dragged terminal drawer height — absent = the
   *  frozen 260; bounds 140–760. */
  terminalHeight?: number;
  /** P2-55: version tracking for Settings > Version "What's new" (mirrors
   *  upstream WhatsNew Keys: installedVersion / previousVersion / seenVersion). */
  whatsNewInstalledVersion?: string;
  whatsNewPreviousVersion?: string;
  whatsNewSeenVersion?: string;
}

export interface WhatsNewDigest {
  displayVersion: string;
  versionCount: number;
  oldestIncludedVersion?: string;
  categories: {
    newFeatures: string[];
    bugFixes: string[];
    refinements: string[];
  };
}

export interface WhatsNewInfo {
  en: WhatsNewDigest;
  "zh-Hans": WhatsNewDigest;
}

export type TaskSleepMode = "off" | "system" | "display";

/** F26 — see shared/typeScale.ts for stocks, ranges and defaults. */
export interface FontSizeSettings {
  ui?: number;
  content?: number;
  code?: number;
}

/** F12: a named project script — run in a real terminal at the thread's
 *  execution directory (worktree-aware). `icon` is the frozen icon key
 *  (play/checkmark.seal/…) carried verbatim; `runOnWorktreeCreate` runs
 *  the script automatically when this app creates a thread worktree. */
export interface ProjectScript {
  id: string;
  name: string;
  command: string;
  icon: string;
  runOnWorktreeCreate: boolean;
}

export interface Project {
  id: string;
  name: string;
  createdAt: number;
  expanded: boolean;
  /**
   * Canonical directory the user attached via the main-owned chooser.
   * DISPLAY metadata only — spawn authorization is the app-private grants
   * file keyed by projectId; a forged value here can never mint a grant.
   */
  directory?: string;
  /**
   * Live availability computed by main inside each snapshot/event — never
   * trusted from disk alone. Absent for projects without a directory.
   */
  directoryStatus?: "available" | "unavailable";
  /** F12 project scripts — user-edited or picked up from tivano.json. */
  scripts?: ProjectScript[];
  /**
   * F01 project icon — an emoji mark chosen in the picker; absent clears
   * back to the folder mark. The frozen .symbol case is Apple SF Symbols,
   * a mark set that cannot render on Windows — unsupported here.
   */
  icon?: string;
  /**
   * v2.2.x shelved projects (frozen Library.Project.isShelved): shelved
   * projects leave the main list for the shelf popover; real work in
   * them (send, new thread, re-add, move-in) unshelves automatically.
   */
  isShelved?: boolean;
  /** When last shelved/unshelved — a manual unshelve restarts the idle clock. */
  shelvedAt?: number;
}

export type MessageRole = "user" | "assistant" | "system";
export type MessageStatus =
  | "done"
  | "streaming"
  | "interrupted"
  | "error"
  | "denied"
  | "cancelled";

/** F05 display descriptor for a draft/sent attachment. Deliberately
 *  path-free: the library copy's location is main-owned state the
 *  renderer never receives — the same rule as project directories. */
export interface AttachmentRef {
  id: string;
  name: string;
  size: number;
}

/** F05 downloads popover: one row of the 15 newest files in the OS
 *  downloads directory. The id is opaque — only main resolves it back
 *  to a path, and only inside one listing generation. */
export interface DownloadItem {
  id: string;
  name: string;
  size: number;
  isImage: boolean;
  mtime: number;
}

/** One step in a provider-reported turn plan (frozen TodoStep). */
export interface TodoStep {
  text: string;
  status: "pending" | "active" | "done";
}

/** Frozen ToolCall kind vocabulary. */
export type ToolKind =
  | "command"
  | "read"
  | "search"
  | "edit"
  | "mcp"
  | "web"
  | "agent"
  | "other";

/** F03: structured tool-call note persisted on a kind="tool" message.
 *  The renderer localizes kind/state and `titleKey`-backed titles. */
export interface ToolNote {
  kind: ToolKind;
  /** Provider-side literal title (command text, path, query…). */
  title?: string;
  /** i18n key for adapter-fixed titles; wins over `title` when set. */
  titleKey?: string;
  titleParams?: (string | number)[];
  /** Bounded output tail / change summary. */
  detail?: string;
  /** Structured fileChange paths, workspace-relative when known. */
  paths?: string[];
  /** Pictures the tool made or returned, kept in app storage. */
  images?: AttachmentRef[];
  /** v3.5.2: true when images are a result the agent sent or generated,
   *  false for step screenshots that fold with the turn's work. */
  deliversImages?: boolean;
  state: "running" | "completed" | "failed" | "declined";
}

export interface TurnSummary {
  startedAt: number;
  endedAt: number;
  status: Exclude<MessageStatus, "streaming">;
}

export interface Message {
  id: string;
  role: MessageRole;
  content: string;
  status: MessageStatus;
  ts: number;
  /** Turn this message belongs to; absent only on legacy or outside-turn rows. */
  turnId?: string;
  turnSummary?: TurnSummary;
  /** Codex provider turn ID recorded at turn admission for conversation rewind. */
  providerTurnId?: string;
  /** F03: system-role message rendered as a dedicated block
   *  (Codex reasoning/plan/tool items, turn todos, provider notices)
   *  instead of a plain note. */
  kind?: "reasoning" | "plan" | "todos" | "tool" | "notice";
  /** F03 kind="notice": frozen Notice.Level — info renders inline;
   *  warning/error get the tinted pill + level glyph. */
  noticeLevel?: "info" | "warning" | "error";
  /** v3.5.9: when a notice refers to a single waiting sub-agent, clicking it
   *  opens that sub-agent's chat directly. */
  hydraHeadId?: string;
  /** F03 todos: the turn/plan/updated step list (kind="todos" only). */
  steps?: TodoStep[];
  /** F03 tool: the structured tool-call row (kind="tool" only). */
  tool?: ToolNote;
  /** F05: attachments sent with a user message — display descriptors
   *  only (id/name/size); the library copies' paths stay main-side. */
  attachments?: AttachmentRef[];
  /** F22: roster indexes of the heads whose reports this user-side
   *  message carries (frozen message.hydraHeads). Its presence marks
   *  the message as a heads' report batch, rendered as the digest
   *  pill rather than a plain user bubble. */
  hydraHeads?: number[];
  /** F22: the lead's brief arriving on a head's thread (frozen
   *  message.isHydraBrief) — rendered as the "Name's brief" pill,
   *  not a plain user bubble. */
  hydraBrief?: boolean;
}

export type ApprovalOptionRole = "approve" | "deny";
export interface ApprovalOption {
  id: string;
  /** English source string; renderer localizes it. */
  title: string;
  role: ApprovalOptionRole;
  /** Session scope keeps the grant for this thread; always persists it.
   *  "turn" bounds the grant to the remainder of the active turn. */
  scope: "once" | "turn" | "session" | "always" | "none";
}

export type ApprovalStatus = "pending" | "resolved" | "expired";
export interface ApprovalRequest {
  id: string;
  turnId: string;
  kind: "command" | "action" | "plan";
  /** English source headline, e.g. "Allow this action?" */
  headline: string;
  /** Main payload (synthetic command text for kind=command). */
  title: string;
  detail?: string;
  reason?: string;
  symbol: string;
  options: ApprovalOption[];
  status: ApprovalStatus;
  resolvedOptionId?: string;
  /** True when a session/always grant resolved it without new user input. */
  autoResolved?: boolean;
  /**
   * Opaque adapter-side key for the server request this card answers
   * (Codex only): lets the provider expire exactly this card when the
   * server resolves the request itself — never mistaken for a user answer.
   */
  providerKey?: string;
}

export type TurnStatus =
  | "running"
  | "waiting-approval"
  | "done"
  | "cancelled"
  | "denied"
  | "error"
  | "interrupted";

/** One choice the provider offered for a question (frozen QuestionRequest). */
export interface CodexQuestionChoice {
  label: string;
  detail?: string;
}

/** A single question inside one Codex item/tool/requestUserInput request. */
export interface CodexQuestion {
  id: string;
  header: string;
  prompt: string;
  choices: CodexQuestionChoice[];
  /** Several choices may be picked before sending (ACP form arrays). */
  allowsMultiple: boolean;
  /** Free-text answer allowed besides the listed choices. */
  allowsOther: boolean;
  /** Answer is sensitive — the input masks it; it is still sent verbatim. */
  isSecret: boolean;
}

/**
 * The provider's outstanding user-input request. Exactly one is presented
 * at a time per turn (the adapter serializes server requests). status:
 * pending → answered (write confirmed) | expired (server resolved it,
 * the write failed, or the turn ended).
 */
export interface CodexQuestionRequest {
  /** Opaque adapter key echoing the server request — the only identity
   *  the answer may name. */
  providerKey: string;
  questions: CodexQuestion[];
  status: "pending" | "answered" | "expired";
}

export interface Turn {
  id: string;
  threadId: string;
  status: TurnStatus;
  /** Last stream sequence emitted; renderer/engine ignore out-of-order. */
  seq: number;
  startedAt: number;
  endedAt?: number;
  error?: string;
  approval?: ApprovalRequest;
  question?: CodexQuestionRequest;
  assistantMessageId: string;
  /** Codex provider turn ID recorded at turn admission for conversation rewind. */
  providerTurnId?: string;
  /**
   * F03 quiet-watchdog readout (volatile): whole minutes since the last
   * provider event once silence passes the 5-minute label threshold —
   * the working line swaps its word for "No response for %@ min…".
   * Cleared on the next event or when the turn ends. A persisted value on
   * a reloaded turn is stale-but-harmless: reload interrupts running
   * turns and the indicator only reads it while status is running.
   */
  quietMinutes?: number | undefined;
}

/**
 * Persisted provider-side thread identity (durable provider resume). Written
 * by the engine when the adapter reports a fresh provider thread — before the
 * first turn ever starts, so a restart can resume it. The field names retain
 * their original Codex shape for store compatibility; ACP bindings use
 * codexThreadId as the provider session id and pin their own schema value.
 */
export interface ProviderThreadBinding {
  providerId: ProviderKind;
  codexThreadId: string;
  /** Workspace directory recorded at bind time. */
  cwd: string;
  /** Provider-home identity the binding is valid for. The field keeps its
   *  original Codex-era serialized name; Claude pins the same slot with its
   *  own schema pin rather than reinterpreting a Codex binding. */
  codexHomeId: string;
  /** Claude-only durable account binding. These optional fields are absent
   *  on Codex rows and on pre-account Claude rows; the schema pin decides how
   *  the provider reads them. */
  claudeAccountId?: string | undefined;
  claudeUsesDefaultAccount?: boolean | undefined;
  claudeIdentity?: {
    accountID: string;
    organizationID: string;
    email: string;
  } | undefined;
  /** v3.5.1: one-way key of the external CLI account metadata at bind time.
   *  A sign-out/sign-in changes it; live sessions compare the current key
   *  before their next launch while provider-owned resume remains attempted. */
  externalAccountKey?: string | undefined;
  /** Protocol pin the binding was created under. */
  schemaPin: string;
  /** "unknown" until a real CLI is probed. */
  cliVersion: string;
  savedAt: number;
}

export interface HydraJobSummary {
  id: string;
  isOpen: boolean;
  ending?: "completed" | "stopped" | "failed";
  merge?: "merged" | "nothing" | "failed" | "skipped";
}

/** P2-76 (frozen ChimeraCastingRow): one adaptive role waiting for model
 *  assignment before its sub-agent starts. */
export interface ChimeraCastingRow {
  id: string;
  role: string;
  task: string;
  prefill?: import("./chimera").ChimeraPick | undefined;
}

/** P2-76 (frozen ChimeraCasting): pending model-assignment batch on a lead. */
export interface ChimeraCasting {
  batchId: string;
  rows: ChimeraCastingRow[];
}

/** Frozen ThreadCue: a compact model-maintained reading of what a chat is
 *  doing and where it stands. `turnID` anchors it to the turn it summarizes;
 *  `turnCount` is the count of non-running turns through that anchor. */
export interface ThreadCue {
  goal: string;
  stage: string;
  turnID?: string;
  turnCount: number;
  updatedAt: number;
}

/** Ephemeral main-owned generation state for one thread cue. Never persisted. */
export interface ThreadCueRuntimeState {
  isGenerating?: boolean;
  refreshError?: string;
}

export interface ChatThread {
  id: string;
  projectId: string | null;
  /** Frozen ChatThread.provider. Optional for stores written before the
   *  permission matrix port; absent means this single-provider Windows
   *  build's default Codex behavior. */
  provider?: ProviderKind;
  title: string;
  createdAt: number;
  updatedAt: number;
  /**
   * v3.2.2 activity timestamp used by the Tasks activity layout. Windows
   * keeps `updatedAt` as a broader metadata mutation stamp, so this field
   * preserves the baseline's conversation-activity day across rename, pin
   * and other metadata-only edits. Absent only in pre-field stores, which
   * the store backfills from their last known `updatedAt` at load.
   */
  activityAt?: number;
  messages: Message[];
  turn: Turn | null;
  /** Session-scoped synthetic grants ("allow for session"). */
  sessionGrants: string[];
  /** Provider-side thread identity for resume (Codex only). */
  providerThread?: ProviderThreadBinding;
  /** Frozen compactReplyTranscriptOverride: the last compact-reply reminder
   *  embedded in a resumable provider transcript. Reconstructed on launch so
   *  a contrary session baseline does not send the same override twice. */
  compactReplyTranscriptOverride?: "on" | "off";
  /**
   * User-chosen Codex model override for this thread (F17). Sent verbatim
   * to the provider on thread/start|resume and every turn/start until
   * cleared — never validated locally as "usable", never silently
   * substituted. Absent = the provider decides.
   */
  codexModel?: string;
  /** Same semantics for the reasoning effort override. */
  codexEffort?: string;
  /**
   * User-chosen Codex service tier for this thread (F17). Sent verbatim
   * as turn/start's `serviceTierForTurn` — never validated locally as
   * billable/usable. Absent = the provider's default tier.
   */
  codexServiceTier?: string;
  /**
   * Last model/effort the provider itself reported for this thread
   * (thread/start|resume response echo). Diagnostic — a reported id is
   * not proof the next turn succeeds.
   */
  codexModelReported?: string;
  codexEffortReported?: string;
  /**
   * Queued follow-up prompts (F08). Sent as ordinary user turns, in
   * order, once the running turn COMPLETES — a stopped/failed turn never
   * drains the queue (the user waits on it instead). Persisted so a
   * restart keeps the queue, but a restart itself never auto-sends.
   */
  followUps?: FollowUpItem[];
  /**
   * F02: archived threads leave the main list but keep their store
   * record — restorable and deletable from the Archived section.
   * P1-40 (frozen stopSession): a running turn ENDS cancelled on
   * archive — no late callback can stream into a shelved chat.
   */
  isArchived?: boolean;
  /**
   * F06: the thread's runtime mode — seeded from settings
   * .defaultRuntimeMode at creation (frozen default fullAccess); the
   * per-thread picker overrides it. Applies to FUTURE turns — never
   * retargets a running one.
   */
  runtimeMode?: RuntimeMode;
  /**
   * F02 pin: pinned threads lead their list section. Archiving clears
   * the mark (frozen parity) — a restored thread returns unpinned.
   */
  isPinned?: boolean;
  /**
   * F21: the thread's Hydra choice — seeded from hydraDefaultEnabled at
   * creation and saved back to it on every flip (frozen parity).
   * Inert until head scheduling (F22) lands.
   */
  hydraEnabled?: boolean;
  /** F21: the Hydra pair this chat leads on; absent = none chosen. */
  hydraPairId?: string;
  /** P1-36: this chat's sub-agent mode — seeded from
   *  `subagentModeDefault`; absent = derived (pair ? "preset" :
   *  "same"). */
  subagentMode?: SubagentMode;
  /** v3.5.9 ChatThread.sameModelEfforts — per-chat effort chosen for
   *  same-model sub-agents, keyed by ModelPin id ("provider/modelID").
   *  Empty string means default chosen outright; absent means never chosen. */
  sameModelEfforts?: Record<string, string>;
  /** v3.4.0 ChatThread.chimeraLastPicks — per-chat remembered adaptive
   *  role/model picks, keyed by ChimeraPrompts.roleKey. Persisted so a
   *  restart and the read-only role analysis see the same recurring picks. */
  chimeraLastPicks?: Record<string, import("./chimera").ChimeraPick>;
  /**
   * v2.2.34 title keep-updated: true once the user has set the title
   * themselves — an explicit rename is never overwritten by
   * auto-renaming. Absent/false = title is a fallback or generated one.
   */
  titleUserSet?: boolean;
  /**
   * v2.2.34 title keep-updated: the completed-turn count at the last
   * title write/review — the next auto-review fires at +6.
   */
  titleReviewTurns?: number;
  /** P1-49: persisted per-chat Goal/Stage summary (frozen ChatThread.cue). */
  cue?: ThreadCue;
  /**
   * F22: roster counter — heads this lead has sent out (frozen
   * `hydraSpawnCount`). Only bumped by spawns; a lead with no heads left
   * starts the roster over like the frozen build.
   */
  hydraSpawnCount?: number;
  /**
   * F22: present on a head thread only — this chat is a Tivano-run head
   * working for `leadId`. Heads stay OUT of the sidebar (the frozen
   * roster lives in the lead's panel, not the thread list); they persist
   * like any thread so a restart keeps their record.
   */
  hydraHead?: {
    leadId: string;
    /** Roster slot (persona index) this head wears. */
    headIndex: number;
    /** Roster name actually given (announced name or persona). */
    name: string;
    task: string;
    /** P1-48: the adaptive role title this head was cast for, when
     *  Chimera routing named one. Kept for local role-use telemetry. */
    chimeraRole?: string | undefined;
    /** The delegation block (lead turn id) this head belongs to — its
     *  reports flush only once the whole batch is back (frozen
     *  settleBatches). A non-batch head's batchId is its own thread id. */
    batchId: string;
    status: "running" | "completed" | "stopped" | "failed";
    /** Last assistant reply at finish — the report text (frozen). */
    summary?: string | undefined;
    /** Watchdog stop note, prepended to the report (frozen). */
    stalledNote?: string | undefined;
    /** Frozen HydraHeadInfo.stopReason — set only when the quiet
     *  watchdog stopped the head for sitting still, so the panel and
     *  the report can say Tivano stopped it, not the user. */
    stopReason?: "stalled" | undefined;
    toolCalls?: number | undefined;
    /** Wall-clock run time, filled at finish (frozen report effort). */
    elapsedMs?: number | undefined;
    /** F22: the pair's head profile this head was routed to, when the
     *  delegation's `profile` named one this build can run (frozen
     *  HydraHeadInfo.profile; a profile on a foreign provider is never
     *  routed here — the head runs the shared fields). */
    profile?: string | undefined;
    /** F22 isolation: the capture commit's tree the head's copy was
     *  checked out from (frozen baseTree — `hasOwnCopy`). Absent = the
     *  head worked in the shared checkout. */
    baseTree?: string | undefined;
    /** F22 isolation: the checkout the copy lands back into (frozen
     *  targetCheckout) — the lead's worktree when the head stayed in
     *  the same project, else the head's project directory. */
    landingCheckout?: string | undefined;
    /** F22 isolation: where the head's changes went (frozen
     *  HydraLanding). files+conflicts describe a landing; patchPath a
     *  kept patch when nothing could be applied; error the reason. */
    landing?: {
      files: { path: string; additions: number; deletions: number }[];
      conflicts: string[];
      patchPath?: string | undefined;
      error?: string | undefined;
    } | undefined;
    /** P1-08 (frozen HydraHeadInfo.targetCheckout): an absolute-path
     *  route resolved this head's working folder explicitly — it wins
     *  over the project directory everywhere the checkout is read. */
    targetCheckout?: string | undefined;
    /** P2-05: the exact home-folder route deliberately has no sidebar
     *  project or registered project grant. The checkout was already
     *  canonicalized and refused through the home/owned-file safety
     *  rules, so execution re-verifies this recorded directory itself
     *  instead of silently falling back to the lead's workspace. */
    homeCheckout?: boolean | undefined;
    /** P1-08 (frozen isNonGitCheckout): the routed folder is not a Git
     *  repository — the head changes files in place, never gets a copy
     *  and nothing merges on report. */
    isNonGitCheckout?: boolean | undefined;
    /** P2-05 (frozen HydraJobHeadRecord.files, held on the head itself):
     *  the paths this head owns, relative to its checkout — or to
     *  `filesBase` when that is set. [] = the head only reads. A
     *  "continue" entry's `files` replaces the list. */
    files?: string[] | undefined;
    /** P2-05 (frozen HydraHeadInfo.filesBase): the routed folder was the
     *  home directory itself, so the file list resolves against home
     *  while the head's workplace narrowed to the deepest common owned
     *  directory. */
    filesBase?: string | undefined;
    /** P2-05 (frozen HydraHeadInfo.backupPath): the folder under
     *  `<dataRoot>/hydra-backups` holding this head's owned files as
     *  they were before it started — only set for a head that changed
     *  a non-Git checkout in place. */
    backupPath?: string | undefined;
    /** P2-05: the backup report, including its localized in-place
     *  restoration footer, has been joined into `summary`. Report
     *  assembly uses this structured marker rather than searching the
     *  user-facing text for an English phrase. */
    backupReportAppended?: boolean | undefined;
    /** P2-05 (audit fix): the head's own report notes parsed BEFORE the
     *  backup diff joined its summary — a diff line shaped like a note
     *  label must never replace the head's real flags. */
    reportNotes?:
      | {
          deviations?: string | undefined;
          unfinished?: string | undefined;
          uncertain?: string | undefined;
        }
      | undefined;
    /** P2-05 (frozen HydraHeadInfo.backupOwnedPaths): every owned path
     *  the backup has covered so far — a "continue" listing new files
     *  extends it, so the report diffs the new files like the first. */
    backupOwnedPaths?: string[] | undefined;
    /** P2-05 (frozen backedUpFiles/newFiles/notBackedUpFiles): the
     *  copy's outcome per owned path — backed up, absent at backup
     *  time, or skipped (size cap, unsupported path or copy failure). */
    backedUpFiles?: string[] | undefined;
    newFiles?: string[] | undefined;
    notBackedUpFiles?: string[] | undefined;
    /** F22 isolation: the copy could not be removed and is kept on
     *  disk at `worktreeDir` (frozen kept-copy path). */
    copyKept?: boolean | undefined;
    /** F22 isolation: the head finished but its landing is still in
     *  flight — its report queues only after it resolves (a persisted
     *  true on boot means the landing was lost to a restart). */
    landingPending?: boolean | undefined;
    /** P2-63: when an auto-merge took this head's landed work. */
    mergedAt?: number | undefined;
    spawnedAt: number;
    finishedAt?: number | undefined;
  };
  /** P2-63: settled Hydra jobs ledger so recovery skips all-merged chats. */
  hydraJobs?: HydraJobSummary[];
  /** P1-38: this lead's independent-review cards, newest last (frozen
   *  job.reviewEngine/reviewFindings + verdict counts). */
  hydraReviews?: import("./hydraReview").HydraReview[];
  /** P2-76 (frozen ChimeraCasting): adaptive sub-agent roles waiting for
   *  model assignment before starting. Runtime-only; stripped on store flush. */
  chimeraCasting?: ChimeraCasting | undefined;
  /**
   * F01: manual position inside the thread's affiliation (frozen
   * ChatThread.sortOrder, ascending). Absent = never reordered — the
   * frozen sort keeps such threads on TOP of their section.
   */
  sortOrder?: number;
  /**
   * v3.2.2 activity layout: manual position inside this thread's Tasks
   * group (frozen ChatThread.activityOrder, ascending). It is independent
   * from the project-layout sortOrder above.
   */
  activityOrder?: number;
  /**
   * v3.2.2 activity layout: the local day for which activityOrder applies
   * (frozen ChatThread.activityOrderDay). Once the thread is active on a
   * later day it returns to newest-first ordering inside that day.
   */
  activityOrderDay?: number;
  /**
   * F28: an unseen finished/errored/interrupted result. Set on turn end
   * unless the user stopped the turn themselves (cancelled) or answered
   * its card (denied), or the thread was on screen; cleared on select.
   * `unreadStatus` says WHAT ended — the row can show it honestly.
   */
  hasUnread?: boolean;
  unreadStatus?: "done" | "error" | "interrupted";
  /**
   * F19: last context-window reading the provider reported for this
   * thread (Codex thread/tokenUsage/updated) — live telemetry kept so
   * the meter survives restart. Never derived locally; absent = no
   * reading yet.
   */
  contextUsage?: { usedTokens: number; windowTokens?: number };
  /** v3.5.1 Pi usage-extension snapshot for this thread (live provider-reported
   *  plan/prepaid state; never synthesized locally). */
  piUsage?: PiUsageSnapshot;
  /** v3.5.1 Pi session spend accumulated from provider token/cost events. */
  piSessionTokens?: number;
  piSessionCostUSD?: number;
  /**
   * F06 Build/Plan. Plan asks the provider to plan rather than build —
   * carried on Codex turn/start's collaborationMode (when the thread's
   * model is known). Absent = build.
   */
  interactionMode?: InteractionMode;
  /** F09: forwarded-context snapshot installed on a continuation
   *  thread. `sent` marks the one delivery into the provider session —
   *  persisted so a restart never double-injects on thread/resume. */
  continuation?: ThreadContinuation;
  /**
   * F11: this thread's own worktree directory (created by main via
   * `git worktree add` under the data root). When set AND live, turns
   * execute in the worktree instead of the project's bound directory —
   * a dead worktree honestly fails the turn rather than silently
   * falling back to a different directory. Absent = project directory.
   */
  worktreeDir?: string | undefined;
  /** F11 (frozen ChatThread.branch): the git branch name belonging to this
   *  thread's own worktree. It is search metadata, not a live substitute for
   *  asking git which branch is checked out. */
  branch?: string | undefined;
  /**
   * P1-39: frozen hasStartedTurn — latched the moment a turn actually
   *   reaches a provider. The Workspace "auto" gate reads it to tell
   *   "still on the first turn" apart from "a send that failed before
   *   the provider ran": a gate-failed or cancelled first send keeps it
   *   false and re-arms the busy-checkout check on resend.
   */
  hasStartedTurn?: boolean;
  /**
   * F25: a legacy plain helper bound to `parentThreadId`. P2-86 retired the
   * merge-link action that created these chats, but existing records remain
   * threads of their own — never Hydra heads. Absent = a normal chat.
   */
  parentThreadId?: string;
  /**
   * F25: while true the helper lives in the parent's helper panel instead
   * of the sidebar (frozen isInPanel); closing the panel drops it into the
   * sidebar as a smaller row under the parent — the record itself never
   * moves.
   */
  isInPanel?: boolean;
  /**
   * P1-44 Branch from here (v3.0.26 ThreadBranchOrigin): the chat this
   * one was branched from. The provenance row sits under
   * `lastCopiedMessageId` (top of the timeline when nothing was copied)
   * and opens the original chat while it still exists.
   */
  branchOrigin?: ThreadBranchOrigin;
}

export interface ThreadBranchOrigin {
  sourceThreadId: string;
  sourceTitle: string;
  lastCopiedMessageId?: string;
}

/** F11 worktree operation result — created reports the directory main
 *  actually created; unavailable carries the honest reason. `setup`
 *  reports runOnWorktreeCreate script outcomes honestly — a script that
 *  could not get a terminal is named, never silently skipped. */
export type WorktreeResult =
  | {
      kind: "created";
      directory: string;
      branch: string;
      setup?: { ran: number; failed: { name: string; reason: string }[] };
    }
  | { kind: "removed" }
  | { kind: "unavailable"; reason: string };

/** F13: `git status --short` + `git diff HEAD` for the commit sheet —
 *  read-only; patch capped like the frozen 40 KB prefix. */
export type GitWorkingChanges =
  | { kind: "ok"; summary: string; patch: string; truncated: boolean }
  | { kind: "unavailable"; reason: string };

/** F13 one-shot commit-message generation — ok carries sanitized text;
 *  unavailable reports why (engine off, no capable provider, bad output). */
export type GitCommitMessageResult =
  | { kind: "ok"; message: string }
  | { kind: "unavailable"; reason: string };

/** F13 commit outcome — committed carries the new HEAD oid (the push
 *  attempt, when requested, reports honestly even after a successful
 *  commit); unavailable carries the reason verbatim. */
export type GitCommitResult =
  | { kind: "committed"; oid: string; pushed: boolean; pushError?: string }
  | { kind: "unavailable"; reason: string };

/** F13 standalone push outcome. */
export type GitPushResult =
  | { kind: "pushed" }
  | { kind: "unavailable"; reason: string };

/** P1-42 pull/merge-request creation through the user's forge CLI. A URL is
 *  present only when the CLI itself printed one; absence never invents one. */
export type GitPullRequestResult =
  | { kind: "created"; url?: string }
  | { kind: "unavailable"; reason: string };

/** F09 forwarded context — frozen ThreadContinuation @ d31e093b
 *  (attachments omitted; no attachment model exists here). */
export interface ThreadContinuation {
  sourceThreadId: string;
  sourceTitle: string;
  createdAt: number;
  context: string;
  isTruncated: boolean;
  sent: boolean;
  /** P1-44: portion of `context` inherited from an earlier continuation,
   *  before this capture's own messages were appended. Re-branching and
   *  rewind recapture chain ONLY this preamble — the full `context` already
   *  contains the copied branch messages and would duplicate them. */
  inheritedContext?: string;
  inheritedIsTruncated?: boolean;
}

/**
 * Provider identities in frozen ProviderKind @ v3.4.0. Windows currently
 * launches only Codex, but threads carry the frozen identity so the
 * permission matrix ports verbatim instead of becoming a Codex special case.
 */
export const PROVIDER_KINDS = [
  "codex",
  "claude",
  "opencode",
  "grok",
  "tivanoCode",
  "devin",
  "antigravity",
  "copilot",
  "commandcode",
  "pi",
  "kimi",
  "omp",
  "dsh",
  "minimaxCode",
  "zcode",
] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

/** Frozen Provider.supportsCompact @ v3.5.1: these providers run `/compact`
 *  themselves; every other provider receives the command as ordinary text.
 *  An absent legacy Windows thread identity predates multi-provider stores
 *  and keeps its original Codex meaning. */
export function providerSupportsCompact(provider: string | undefined): boolean {
  const kind = provider ?? "codex";
  return kind === "codex" ||
    kind === "claude" ||
    kind === "copilot" ||
    kind === "tivanoCode" ||
    kind === "pi" ||
    kind === "omp";
}

export function mainReportedSupportsCompact(
  info:
    | {
        supportsCompact?: true;
        providerOptions?: readonly {
          id: ProviderKind;
          supportsCompact?: true;
        }[];
      }
    | undefined,
  provider: string | undefined,
): boolean {
  if (!info || !providerSupportsCompact(provider)) return false;
  const kind = provider ?? "codex";
  if (info.providerOptions !== undefined) {
    return info.providerOptions.some(
      (option) => option.id === kind && option.supportsCompact === true,
    );
  }
  return kind === "codex" && info.supportsCompact === true;
}

/**
 * F06 runtime modes — frozen Provider.swift @ v3.4.0. The array order is
 * the frozen RuntimeMode.allCases/menu order. The mode is a per-thread
 * preference; it maps to provider policy parameters at bind/turn time
 * (Codex table in codexAppServerProvider). Choosing an unsupported mode
 * through the permission UI stores ProviderKind.supported(_:)'s fallback.
 */
export const RUNTIME_MODES = ["supervised", "autoAcceptEdits", "auto", "fullAccess"] as const;
export type RuntimeMode = (typeof RUNTIME_MODES)[number];

/** Frozen ProviderKind.supports(_:) — omp excludes Auto, dsh offers only
 *  Auto-accept edits and Full access, and every other provider supports all. */
export function providerSupportsRuntimeMode(provider: string, mode: RuntimeMode): boolean {
  if (provider === "omp") return mode !== "auto";
  if (provider === "dsh") return mode === "autoAcceptEdits" || mode === "fullAccess";
  return true;
}

/** Frozen ProviderKind.supported(_:) — unsupported choices lower to
 *  Auto-accept edits rather than remaining active. */
export function supportedRuntimeMode(provider: string, mode: RuntimeMode): RuntimeMode {
  return providerSupportsRuntimeMode(provider, mode) ? mode : "autoAcceptEdits";
}

/** Frozen PermissionMenu row filter, preserving RuntimeMode.allCases order. */
export function runtimeModesForProvider(provider: string): readonly RuntimeMode[] {
  return RUNTIME_MODES.filter((mode) => providerSupportsRuntimeMode(provider, mode));
}

/** F06 interaction modes — frozen Provider.swift @ d31e093b. */
export type InteractionMode = "build" | "plan";

/** One queued follow-up. `bundleId` groups items that go out as ONE
 *  merged message (frozen bundleFollowUp parity, attachments aside). */
export interface FollowUpItem {
  id: string;
  text: string;
  createdAt: number;
  bundleId?: string;
  /** P1-36: system-authored items (Hydra refusals) drain as
   *  non-authored turns — they never restart the delegation budget
   *  (frozen refuse-turn semantics). Absent = a user-queued item. */
  unauthored?: boolean;
  /** P1-38: a queued independent-review findings turn carries its card
   *  id, so the lead's verdicts still fold into that card when the item
   *  drains (frozen pendingReview). */
  reviewId?: string;
}

export interface StoreFile {
  schemaVersion: number;
  projects: Project[];
  threads: ChatThread[];
  settings: Settings;
  ui: { selectedThreadId: string | null };
  /**
   * F05: per-provider slash-command recency, most-recent-first
   * (frozen `recentSlashCommands`, capped at 100 per provider). Used
   * only to order the composer suggestion menu — never sent anywhere.
   */
  recentCommands?: Record<string, string[]>;
}

/** Codex runtime status — the ONLY codex state the renderer ever sees. */
export interface CodexInfo {
  /**
   * "fixture": offline protocol fixture (explicitly synthetic).
   * "configured-unverified": a real codex.exe is configured AND the
   *   packaged job-helper attestation passed — the CLI itself is still
   *   unverified by the lead (no real launch has ever been accepted).
   * "unsupported": configured AND launch would be refused (gate failed).
   * "unconfigured": neither fixture nor real is set up.
   */
  state: "fixture" | "configured-unverified" | "unsupported" | "unconfigured";
  /** Absolute configured path when present (diagnostics only). */
  executable?: string;
  /** Stable CODEX_HOME identity (user home in real mode; app-private fixture home otherwise). */
  codexHomeId?: string;
  /** Attested packaged helper version — set only on a supported verdict. */
  helperVersion?: string;
  /** Frozen protocol pin this build implements. */
  protocolPin: string;
  /** "unknown" until a real CLI is version-probed by the lead. */
  cliVersion: string;
  /** Why real launch is unavailable, when applicable. */
  reason?: string;
  /** Frozen ProviderStatus.auth for the real CLI probe. Absent means the
   *  installation has not been probed yet (or is synthetic/unconfigured). */
  auth?: "unknown" | "signedOut" | "signedIn";
  /** Bounded non-secret output explaining the auth probe when useful. */
  authMessage?: string;
  /** true while the asynchronous version/sign-in probe is still running. */
  authChecking?: boolean;
  /** Probe completion timestamp (ms since epoch). */
  authCheckedAt?: number;
}

/** Grok Build CLI runtime status exposed by main. The shape deliberately
 *  mirrors ProviderRegistry.refresh/auth: executable presence/version and
 *  the CLI's own whoami verdict only; credentials stay inside the CLI. */
export interface GrokInfo {
  state: "configured-unverified" | "unsupported" | "unconfigured";
  executable?: string;
  cliVersion: string;
  reason?: string;
  auth?: "unknown" | "signedOut" | "signedIn";
  authMessage?: string;
  authChecking?: boolean;
  authCheckedAt?: number;
}

/** Devin CLI runtime status exposed by main. It intentionally has the
 *  same bounded installation/version/auth shape as the other ACP CLI status
 *  surfaces; account credentials remain inside Devin CLI. */
export type DevinInfo = GrokInfo;

/** GitHub Copilot CLI runtime status exposed by main. The Copilot CLI owns
 *  account credentials; Tivano records only the CLI's bounded installation,
 *  version and auth verdict. */
export type CopilotInfo = GrokInfo;

/** One provider-owned id behind a folded model row (frozen ModelVariant).
 *  Effort is absent when variants differ by speed alone and effort is a
 *  separate provider setting, as Grok Build advertises it. */
export interface CodexModelVariant {
  id: string;
  effort?: string;
  isFast: boolean;
}

/** One model the provider's model/list reported (frozen ModelOption).
 *  The catalog is provider-owned state — listed here exactly as reported. */
export interface CodexModelOption {
  id: string;
  name: string;
  detail?: string;
  /** Reasoning-effort ids this model advertises (may be empty). */
  efforts: string[];
  defaultEffort?: string;
  isDefault: boolean;
  /** Faster service-tier id when advertised ("fast"/"priority" in id+name). */
  fastTier?: string;
  /** Provider-listed ids folded into this row for effort/Fast selection. */
  variants?: CodexModelVariant[];
}

/** Honest model-catalog answer for models:list — never a fabricated list. */
export type CodexModelCatalog =
  | { state: "ready"; models: CodexModelOption[] }
  /** A catalog probe is still pending; the picker can still carry a
   *  persisted selection meanwhile. */
  | { state: "pending"; reason: string }
  | { state: "unavailable"; reason: string }
  | { state: "unsupported"; reason: string };

/** Result of codex:choose — the path, when present, is always
 *  the main-validated physical path from the native dialog. */
export type CodexChooseResult =
  | { status: "chosen"; path: string }
  | { status: "canceled" }
  | { status: "busy" }
  | { status: "superseded" }
  | { status: "invalid"; reason: string }
  | { status: "unavailable"; reason: string };

/** Result of codex:save / codex:clear. */
export type CodexWriteResult =
  | { status: "saved"; path: string; changed: boolean }
  | { status: "cleared"; changed: boolean }
  | { status: "error"; error: string };

/** Honest codex setup snapshot for the Settings surface. Separates the
 *  CURRENT launch's runtime from the persisted next-launch candidate —
 *  nothing here implies the saved path is installed, verified or able
 *  to authenticate. */
export interface CodexSetupState {
  /** Persisted settings value (next-launch candidate). */
  savedExecutable: string | null;
  /** Live revalidation failure of the saved path, if it no longer checks out. */
  savedInvalidReason?: string;
  /** Validated dialog choice awaiting an explicit save. */
  pendingExecutable: string | null;
  /** A native chooser is currently open. */
  chooserBusy: boolean;
  /** Raw TIVANO_PROVIDER value at bootstrap (null = unset). */
  providerOverride: string | null;
  /** Provider actually launched this run. */
  launchProvider: "mock" | "synthetic-stdio" | "codex" | "claude" | "acp" | "tivano-code";
  /** Which source produced this launch's codex runtime (null = not codex). */
  effectiveSource: "fixture" | "environment" | "saved" | "detected" | "none" | null;
  /** Executable this launch resolved (real mode only). */
  effectiveExecutable: string | null;
  /**
   * What the saved value does: "active" — it produced this launch's
   * runtime; "pending-restart" — it will be consulted next launch;
   * "blocked" — an explicit override means it cannot apply;
   * "none" — nothing saved.
   */
  savedEffect: "none" | "active" | "pending-restart" | "blocked";
  /** Why "blocked" — names the override that wins. */
  savedBlockReason?: string;
  /** This launch's codex runtime status (null when provider is not codex). */
  runtime: CodexInfo | null;
  /** May save/clear run now (window alive, mutable, store writable). */
  mutable: boolean;
}

/** Windows app-update capability exposed by main. The current unsigned build
 *  has no update feed, so the renderer must explain that state instead of
 *  offering a check that cannot work. The state shape leaves room for the
 *  signed updater states once W-07/W-08 exist. */
export interface AppUpdateInfo {
  state: "unavailable" | "unchecked" | "up-to-date" | "failed";
  reason?: "missing-signing-and-feed" | undefined;
  lastCheckedAt: number | null;
  channel: "stable" | "preview" | "beta";
  automatic: boolean;
}

export interface AppInfo {
  appVersion: string;
  baselineTag: string;
  baselineCommit: string;
  dataRoot: string;
  providerId: string;
  providerLabel: string;
  /** Bounded provider identities main exposed for per-chat routing. Only
   *  adapters composed in main appear here; renderer input can never name
   *  an executable or adapter instance. */
  providerOptions?: {
    id: ProviderKind;
    label: string;
    synthetic: boolean;
    ready: boolean;
    runtimeState?: "fixture" | "real" | "unconfigured" | "unsupported";
    unavailableReason?: string;
    version?: string;
    supportsCompact?: true;
  }[];
  /** True only when the launch provider is synthetic/test-only. */
  mock: boolean;
  /** Provider kind shown in the UI. */
  mode: "mock" | "synthetic-stdio" | "codex" | "claude" | "acp" | "tivano-code";
  /** F09: present (true) only when the provider runs `/compact` itself —
   *  the composer sends the command as plain text otherwise (frozen
   *  fall-through for unsupported providers). */
  supportsCompact?: true;
  /** F13: present (true) only when the provider adapter can generate a
   *  commit message from the frozen prompt — the Commit sheet's "Write
   *  for me" is disabled with the frozen guidance otherwise. */
  supportsCommitMessage?: true;
  /** Legacy real-CLI integration surface. Detailed honest state lives in
   *  `codex`; retained for shape compatibility. */
  realCli: { status: "not-configured" };
  /** Resolved executable + runtime version recorded before spawn (synthetic). */
  syntheticRuntime?: { executable: string; version: string };
  /** Codex adapter runtime status — present whenever mode is "codex". */
  codex?: CodexInfo;
  /** Grok Build adapter runtime status — present when a native CLI was bound. */
  grok?: GrokInfo;
  /** Devin adapter runtime status — present when a native CLI was bound. */
  devin?: DevinInfo;
  /** Copilot adapter runtime status — present when a native CLI was bound. */
  copilot?: CopilotInfo;
  /** Set when corrupt store data or orphaned turn segments were preserved aside. */
  recoveredFrom?: string;
  /** Set when turn segments were preserved aside during recovery. */
  recoveredSegmentsFrom?: string;
  /** P2-82: threads whose persisted history stayed protected because the
   *  segment could not be read at launch. Ephemeral diagnostics, never a
   *  renderer-granted path or deletion authority. */
  unreadableHistoryThreadIds?: string[];
  /** Present (true) ONLY in bundles compiled with --terminal-candidate:
   *  the Windows terminal validation candidate. Unmistakable to the
   *  renderer and to packaged-manifest inspection — never set by
   *  environment, settings or IPC. */
  terminalCandidate?: true;
  /** A73: OS home directory — the catalog picker expands "~" defaults
   *  (e.g. a filesystem server's root) against it. */
  home: string;
  /** A75: the app-owned worktree root `<dataRoot>/worktrees` — shown
   *  (and revealed) by the Source-control settings rows. Main-computed;
   *  the renderer can display it but never writes to it directly. */
  worktreesDir: string;
  /** P2-55: release notes since the previous installed version, read from
   *  CHANGELOG.md in main for en + zh-Hans. */
  whatsNew?: WhatsNewInfo;
  /** P0-31: real Windows app-update capability for Settings › Version. */
  update?: AppUpdateInfo;
  /** P2-51: current OS system accent color as 6-char uppercase RGB hex,
   *  or null when unavailable on the host platform. */
  systemAccentColor?: string | null;
}

/** Per-turn checkpoint record as the renderer may see it — ledger
 *  identity plus honest status; never raw checkpoint ids or paths the
 *  caller could use to select foreign state. */
export interface CheckpointRecordView {
  recordId: string;
  turnId: string;
  status: "capturing" | "complete" | "unavailable" | "invalidated";
  reason?: string;
  createdAt: number;
  updatedAt: number;
  touchedPaths: string[];
  /** The grant moved since reservation — shown, never restorable. */
  stale: boolean;
}

export type CheckpointPreviewAction = "restore" | "remove" | "keep" | "noop";

export interface CheckpointPreviewEntry {
  path: string;
  action: CheckpointPreviewAction;
  reason?: string;
}

/** Non-mutating restore preview — analysis only; no file is changed. */
export interface CheckpointPreviewView {
  kind: "ready" | "unavailable";
  reason?: string;
  touchedPaths: string[];
  entries: CheckpointPreviewEntry[];
  limitations: string[];
}

export interface CheckpointRestoreEntry {
  path: string;
  /** What the apply actually did — never what it intended. */
  action: "restored" | "removed" | "kept" | "noop";
  reason?: string;
}

/** Mutating undo result — per-path outcomes, index never written. */
export interface CheckpointRestoreView {
  kind: "applied" | "unavailable";
  reason?: string;
  entries: CheckpointRestoreEntry[];
}

/** Frozen FileChangeSummary row — one attributed path and its counted
 *  base→end text delta. Binary/unavailable rows list honestly without
 *  inventing line counts. */
export interface CheckpointFileChange {
  path: string;
  additions: number;
  deletions: number;
  binary: boolean;
  reason?: string;
}

/** Frozen FileChangeSummary — the header totals are computed from the
 *  same file list the popover shows, so count and rows cannot disagree. */
export interface CheckpointChangeSummary {
  files: CheckpointFileChange[];
  additions: number;
  deletions: number;
}

/** Per-turn file diff — read-only comparison of the stored base and
 *  end blob for one touched path. Never reads the live worktree. */
export type CheckpointDiffView =
  | { kind: "text"; path: string; patch: string }
  | { kind: "empty" | "binary" | "oversized"; path: string }
  | { kind: "unavailable"; path?: string; reason: string };

/**
 * Result of the main-owned directory chooser (projects:open-directory).
 * `opened` lists only projects main actually bound; `cancelled` means the
 * chooser produced nothing usable (user cancel, dead window, closing).
 */
export interface OpenDirectoryResult {
  opened: Project[];
  cancelled: boolean;
  /** Per-path failures inside a multi-selection (opened may still be
   *  non-empty); surfaced to the user, never silently swallowed. */
  errors?: string[];
}

export interface Snapshot {
  projects: Project[];
  threads: ChatThread[];
  /** Ephemeral main-resolved execution directories for visible projectless
   *  threads (the selection and its open helper). Null means no live
   *  directory yet; absent only in test fixtures predating the map. */
  threadDirectories?: Record<string, string | null>;
  settings: Settings;
  selectedThreadId: string | null;
  info: AppInfo;
  /**
   * Event revision at snapshot time: events stamped with rev <= this are
   * already reflected in the snapshot and must not be applied again.
   */
  rev: number;
  /** True while teardown is running or a failed close kept the app open. */
  readOnly?: boolean;
  /**
   * F20: threads waiting for a usage-limit reset, epoch ms of the
   * scheduled auto-resume. EPHEMERAL — never persisted; a restart drops
   * the wait exactly like the frozen Task-based scheduler does.
   */
  limitResumesAt?: Record<string, number>;
  activeTaskThreadIds?: string[];
  attentionThreadIds?: string[];
  parentsWithRunningHeads?: string[];
  /**
   * F29: true while the main process holds an OS sleep-prevention token
   * (a task is running AND taskSleepMode is not off). Diagnostic mirror
   * of the main-side blocker state — the token itself is never exposed.
   */
  sleepPreventionActive?: boolean;
  /**
   * F05: per-provider slash-command recency (most-recent-first), the
   * ordering input for the composer suggestion menu. Omitted while no
   * command has ever been used.
   */
  recentCommands?: Record<string, string[]>;
  /**
   * F19: recorded AI-token spend per local day ("yyyy-MM-dd" → tokens),
   * the Token activity heatmap's only input. Always present — an empty
   * map honestly means nothing recorded yet.
   */
  tokenActivity: Record<string, number>;
  /** P1-49: ephemeral per-thread cue generation state (never persisted). */
  threadCueStates?: Record<string, ThreadCueRuntimeState>;
}

/** Embedded terminal slice (P2E). Ephemeral by design — nothing below is
 *  ever persisted to the store. */

export type TerminalState =
  | "starting"
  | "running"
  | "exited"
  | "error"
  | "closing"
  | "unavailable";

export interface TerminalInfo {
  /** Opaque id chosen by main; renderer never derives paths/commands from it. */
  id: string;
  threadId: string;
  /** Tab label, e.g. "Terminal 1". */
  title: string;
  state: TerminalState;
  /** Fences everything below: every restart increments it and any
   *  data/exit/input addressed to an older value is dropped. */
  incarnation: number;
  /** Authorized canonical directory the shell was spawned in (display hint). */
  cwd?: string;
  /** PTY owner-process pid — diagnostics only. */
  pid?: number;
  exitCode?: number;
  signal?: number;
  /** Human- or code-level reason for error/unavailable states. */
  reason?: string;
}

/** terminals:create result — either a live session or an honest reason the
 *  slice could not start one (unbound project, lost directory, capacity,
 *  unsupported platform). Schema violations still throw before this. */
export interface TerminalCreateResult {
  terminal?: TerminalInfo;
  unavailable?: string;
}

/** terminals:select result — full info plus the bounded output tail the
 *  renderer replays when (re)attaching an xterm instance. */
export interface TerminalAttach {
  info: TerminalInfo;
  /** Output bytes retained by main (bounded, see terminalService). */
  tail: string;
  /** Sequence of the first chunk retained in `tail`. */
  tailFromSeq: number;
  /** Sequence of the last chunk inside `tail` — live chunks with seq <= this
   *  are already covered and must be dropped on attach. */
  tailEndSeq: number;
}

/** Read-only Git panel (P2F). Snapshots are captured inside a controlled
 *  ephemeral git-dir; nothing below is persisted and no path/executable/
 *  command from the renderer can ever reach Git. */

export type GitEntryKind =
  | "modified"
  | "added"
  | "deleted"
  | "renamed"
  | "copied"
  | "typechange"
  | "unmerged"
  | "untracked";

export interface GitStatusEntry {
  /** Opaque per-snapshot id — the renderer can never derive a path from it. */
  id: string;
  /** Repo-relative display path (post-rename path). Newlines/Unicode kept. */
  path: string;
  /** Source path for renames/copies. */
  origPath?: string;
  kind: GitEntryKind;
  /** XY codes from porcelain v2 (staged / worktree side). */
  staged: string;
  unstaged: string;
  unmerged: boolean;
  untracked: boolean;
  /** Which diff sides the slice may produce for this entry. */
  canDiffStaged: boolean;
  canDiffWorktree: boolean;
}

export interface GitBranchInfo {
  /** Branch short name; null while detached. */
  name: string | null;
  detached: boolean;
  /** True when HEAD points at a ref with no commits yet. */
  unborn: boolean;
  oid?: string;
  upstream?: string;
  ahead?: number;
  behind?: number;
}

/** F11 branch menu (frozen GitBranch): a local ref row for the picker's
 *  switch section; upstream marks a pushed branch. */
export interface GitBranchRow {
  name: string;
  isCurrent: boolean;
  upstream?: string;
}

export type BranchListResult =
  | { kind: "ready"; branches: GitBranchRow[]; detached: boolean }
  | { kind: "unavailable"; reason: string };

/** Frozen checkBranchName outcome — `rejected("")` is the frozen
 *  "empty/unchanged name closes quietly" case. */
export type BranchNameCheck =
  | { kind: "ok"; name: string }
  | { kind: "rejected"; reason: string }
  | { kind: "pushed"; name: string; upstream: string };

export type BranchOpResult =
  | { kind: "ok"; branch: string; oldBranch?: string }
  | { kind: "rejected"; reason: string }
  | { kind: "pushed"; name: string; upstream: string }
  | { kind: "unavailable"; reason: string };

/** "ready" carries entries+branch (possibly empty — a clean repository);
 *  the other kinds are honest terminal states with a `reason` code. */
export interface GitSnapshot {
  snapshotId: string;
  projectId: string;
  /** Opaque execution scope for thread-bound captures. Absent means the
   *  owning project checkout; it is never a path or a writable selector. */
  threadId?: string;
  capturedAt: number;
  kind: "ready" | "not-repository" | "unsupported" | "unavailable";
  branch?: GitBranchInfo;
  entries: GitStatusEntry[];
  /** F13: `git remote get-url origin` — absent when the repository has no
   *  configured origin; never partially guessed. */
  remoteUrl?: string;
  /** Limitation codes: "filters" — configured content helpers exist so
   *  worktree comparisons are refused; "entries-truncated" — the 5000
   *  entry cap was reached. */
  limitations: string[];
  reason?: string;
}

export type GitDiffSide = "staged" | "worktree";

export interface GitDiffResult {
  snapshotId: string;
  entryId: string;
  side: GitDiffSide;
  kind: "text" | "binary" | "oversized" | "empty" | "unavailable";
  patch?: string;
  reason?: string;
}

export type RemoteMcpScope = "tivano.read" | "tivano.write";

export interface RemoteMcpGrantView {
  id: string;
  clientId: string;
  clientName: string;
  scopes: RemoteMcpScope[];
  createdAt: number;
  lastUsedAt?: number;
}

export interface RemoteMcpApprovalRequest {
  id: string;
  clientName: string;
  clientId: string;
  redirectHost: string;
  requestedScopes: RemoteMcpScope[];
  code: string;
  createdAt: number;
}

export interface RemoteMcpStatus {
  enabled: boolean;
  listening: boolean;
  port: number;
  mcpUrl: string;
  publicUrl: string;
  publicUrlValid: boolean;
  failure: string | null;
  pendingApprovals: RemoteMcpApprovalRequest[];
  grants: RemoteMcpGrantView[];
}

export interface LocalControlStatus {
  enabled: boolean;
  listening: boolean;
  failure: string | null;
}
