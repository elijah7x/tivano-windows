// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-22.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Entry: resolves an isolated data root, opens the store under its lock,
// recovers in-flight turns honestly, and creates one hardened window.
//
// Provider selection is a trusted-main decision:
//   explicit test provider in development
//                                → MockProvider / controlled synthetic child
//   packaged, explicit Codex, or saved executable
//                                → Codex (installed builds never silently
//                                  fall through to a fake provider)
//   TIVANO_PROVIDER=synthetic-stdio + TIVANO_SYNTHETIC_NODE=<abs exe>
//                                → controlled synthetic child turns
//   TIVANO_PROVIDER=codex + TIVANO_CODEX_FIXTURE=<abs .mjs>
//                               + TIVANO_CODEX_NODE=<abs exe>
//                                → offline Codex app-server protocol fixture
//   TIVANO_PROVIDER=codex + explicit/saved/discovered codex.exe
//                                → real Codex candidate using the user's own
//                                  CLI sign-in — launch still gated on the
//                                  process-tree capability (Windows Job
//                                  helper); without it every send fails
//                                  CODEX_REAL_UNAVAILABLE.
// The renderer cannot influence any of this — env/executable/scenario are
// fixed here and read once. Tivano never reads host credential files; a real
// child intentionally inherits the login environment under the frozen
// ProviderRegistry contract, while fixture children keep the app-private
// whitelisted environment.

import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  Menu,
  nativeTheme,
  powerSaveBlocker,
  screen,
  shell,
  safeStorage,
  systemPreferences,
} from "electron";
import { mkdirSync, mkdtempSync } from "node:fs";
import { getHeapStatistics } from "node:v8";
import { spawnSync, type ChildProcess } from "node:child_process";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Store } from "./store";
import { Engine, EngineError } from "./engine";
import { acceleratorFromChord, effectiveChord } from "../shared/shortcuts";
import { MockProvider } from "./mockProvider";
import {
  SyntheticStdioProvider,
  type SyntheticScenario,
} from "./syntheticStdioProvider";
import { CodexAppServerProvider } from "./codexAppServerProvider";
import { ClaudeCodeProvider, type ClaudeRuntimeConfig } from "./claudeCodeProvider";
import { resolveClaudeRuntime } from "./claudeRuntimeConfig";
import { AcpProvider } from "./acpProvider";
import {
  buildAntigravityEnvironment,
  buildCommandCodeEnvironment,
  buildDshEnvironment,
  buildDevinEnvironment,
  buildGrokEnvironment,
  buildKimiEnvironment,
  buildMiniMaxEnvironment,
  buildOpenCodeEnvironment,
  detectAntigravityExecutable,
  detectCommandCodeExecutable,
  detectDshExecutable,
  detectDevinExecutable,
  detectGrokExecutable,
  detectKimiExecutable,
  detectMiniMaxExecutable,
  detectOpenCodeExecutable,
} from "./acpRuntimeConfig";
import { probeCodexInstallation } from "./codexStatusProbe";
import { probeGrokInstallation, type GrokRuntimeConfig } from "./grokStatusProbe";
import { probeDevinInstallation, type DevinRuntimeConfig } from "./devinStatusProbe";
import { CopilotProvider } from "./copilotProvider";
import { probeCopilotInstallation } from "./copilotStatusProbe";
import {
  buildCopilotEnvironment,
  copilotProbeMcpArguments,
  detectCopilotExecutable,
  type CopilotRuntimeConfig,
} from "./copilotRuntimeConfig";
import { CodexAccountsManager } from "./codexAccounts";
import { createCodexAccountRuntime } from "./codexAccountRuntime";
import { ClaudeAccountsManager } from "./claudeAccounts";
import { createClaudeAccountRuntime } from "./claudeAccountRuntime";
import { ProviderAccountStore } from "./providerAccountStore";
import {
  CODEX_SCHEMA_PIN,
  CodexSetup,
  codexSavedEffect,
  codexTestPick,
  resolveCodexRuntime,
  validateCodexExecutable,
  type CodexRuntimeConfig,
} from "./codexRuntimeConfig";
import type { ProviderAdapter, WorkspaceGrant } from "./provider";
import { launchProviderRoute, shouldPinUnconfiguredCodex } from "./providerSelection";
import { composeProviderAdapters, type ProviderRegistryBinding } from "./providerRegistry";
import { TivanoCodeProvider } from "./tivanoCodeProvider";
import { PiProvider } from "./piProvider";
import { ZCodeProvider } from "./zcodeProvider";
import { buildZCodeEnvironment, detectZCodeLaunch } from "./zcodeRuntimeConfig";
import {
  buildOmpEnvironment,
  buildPiEnvironment,
  detectOmpExecutable,
  detectPiLaunch,
} from "./piRuntimeConfig";
import { TivanoCodeStore } from "./tivanoCodeStore";
import type { SpawnSpec } from "./stdioTransport";
import {
  normalizeOsAccentHex,
  type AppearanceMode,
  type CodexInfo,
  type CopilotInfo,
  type DevinInfo,
  type GrokInfo,
  type CodexSetupState,
} from "../shared/types";
import { ProjectRuntimePaths } from "./projectRuntimePaths";
import { DirectoryOpener, DroppedDirectoriesOpener } from "./openProjectDirectory";
import { AttachmentService } from "./attachmentService";
import { lockdownWebContents } from "./security";
import { forwardEvents, registerIpc } from "./ipc";
import { CloseCoordinator } from "./lifecycle";
import { terminateMcpProcessesAndWait } from "./mcpLiveProcesses";
import { TerminalService } from "./terminalService";
import { forkPtyHost } from "./ptyHostLauncher";
import { spawnWindowsTerminalHost } from "./windowsTerminalHost";
import { GitService } from "./gitService";
import {
  gitChildEnv,
  makeGitRunner,
  makeGitRunnerViaJobHelper,
  type GitRunner,
} from "./gitExec";
import { FileIndexService } from "./fileIndex";
import { DownloadsService } from "./downloadsService";
import { GIT_POSIX_EXECUTABLE, resolveGitExecutableAsync } from "./gitRuntimeConfig";
import { CheckpointService } from "./checkpointService";
import { WallpaperService } from "./wallpaperService";
import { LocalControlService } from "./localControl";
import { AgentBridgeService, EphemeralAgentRunner } from "./agentBridge";
import { RemoteMcpService } from "./remoteMcp";
import { externalOpenLogPath, recordExternalOpen } from "./externalOpen";
import { cliBinDir, cliStatus, installCli, uninstallCli } from "./cliInstall";
import { CheckpointLedger } from "./checkpointLedger";
import { CheckpointCoordinator } from "./checkpointTurns";
import { StorageService } from "./storageService";

import { resolveDataRoot } from "./appDataPaths";
import { probeAndAttestPackagedJobHelper, disposeJobHelperProbes } from "./packagedJobHelper";
import { makeJobHelperSpawnImpl } from "./providerProcessLifecycle";
import { packagedJobHelperTestLayout } from "./packagedJobHelperTestHook";
import { mainT } from "./mainStrings";
import { presentMainWindowForQuickHandoff } from "./mainWindowFocus";

/** P0-03: height of the strip the Windows caption buttons occupy. The
 *  renderer reads the same band from env(titlebar-area-*). */
const CAPTION_HEIGHT = 44;

/** Transparent caption strip; only the minimize/maximize/close symbols
 *  are drawn, in the app's text color for the scheme. */
function captionOverlay(scheme: "light" | "dark"): Electron.TitleBarOverlay {
  return {
    color: "#00000000",
    symbolColor: scheme === "dark" ? "#F2F2F5" : "#1D1D20",
    height: CAPTION_HEIGHT,
  };
}

/** Window background before and behind the renderer (theme.ts surface). */
function windowBackground(scheme: "light" | "dark"): string {
  return scheme === "dark" ? "#1E1E20" : "#FFFFFF";
}

function resolveDataRootArg(): string {
  return resolveDataRoot({
    argv: process.argv,
    env: process.env,
    packaged: app.isPackaged,
    appPath: app.getAppPath(),
    appDataDir: () => app.getPath("appData"),
  }).root;
}

const dataRoot = resolveDataRootArg();
// Isolate the Electron browser state under the same per-run root: two
// different dataRoots must never share cookies, localStorage, cache or
// network state. The directories must exist first and sessionData must be
// assigned before app "ready" — both are guaranteed at module top-level.
// (app.setPath reference: electronjs.org/docs/latest/api/app)
const chromiumUser = join(dataRoot, "chromium", "user");
const chromiumSession = join(dataRoot, "chromium", "session");
mkdirSync(chromiumUser, { recursive: true });
mkdirSync(chromiumSession, { recursive: true });
app.setPath("userData", chromiumUser);
app.setPath("sessionData", chromiumSession);

const store = new Store(dataRoot);

try {
  store.open();
} catch (err) {
  dialog.showErrorBox(
    "Tivano Windows (Dev)",
    `Could not open the isolated data store:\n${(err as Error).message}`,
  );
  app.exit(1);
  throw err;
}

// ---- provider + workspace bootstrap (trusted main only) -------------------

const SCENARIOS: readonly SyntheticScenario[] = [
  "chat", "slow", "flood", "badframe", "stderr", "earlyexit", "nonutf8", "hang",
];
const fixtureFile = join(__dirname, "..", "..", "tests", "fixtures", "synthetic-stdio.mjs");

/** Child env rebuilt from scratch — home/temp/cache point INSIDE the
 * workspace, nothing inherited from the production environment. */
function buildChildEnv(workspaceDir: string): Record<string, string> {
  const env: Record<string, string> = {
    HOME: workspaceDir,
    USERPROFILE: workspaceDir,
    APPDATA: workspaceDir,
    TMPDIR: workspaceDir,
    TMP: workspaceDir,
    TEMP: workspaceDir,
    XDG_CACHE_HOME: workspaceDir,
    XDG_CONFIG_HOME: workspaceDir,
    XDG_DATA_HOME: workspaceDir,
  };
  // Windows CreateProcess needs the system directory roots to launch
  // anything at all; pass them through on win32 only — never elsewhere.
  if (process.platform === "win32") {
    for (const k of ["SystemRoot", "SystemDrive", "windir"]) {
      if (process.env[k]) env[k] = process.env[k]!;
    }
  }
  return env;
}

const workspaceRoot = process.env.TIVANO_WORKSPACE_ROOT
  ? resolve(process.env.TIVANO_WORKSPACE_ROOT)
  : null;
const paths = new ProjectRuntimePaths(
  workspaceRoot ? [workspaceRoot] : [],
  join(dataRoot, "workspace-grants.json"),
  dataRoot,
);

// Assigned inside whenReady once the async provider bootstrap completes;
// every consumer below is a closure that can only run after bootstrap.
let engine: Engine | null = null;
let adapter: ProviderAdapter | null = null;
let codexRuntime: CodexRuntimeConfig | null = null;
let codexProviderInstance: CodexAppServerProvider | null = null;
let codexAccounts: CodexAccountsManager | null = null;
let claudeAccounts: ClaudeAccountsManager | null = null;
let claudeRuntime: ClaudeRuntimeConfig | null = null;
let claudeProviderInstance: ClaudeCodeProvider | null = null;
let grokRuntime: GrokRuntimeConfig | null = null;
let devinRuntime: DevinRuntimeConfig | null = null;
let copilotRuntime: CopilotRuntimeConfig | null = null;
let tivanoCodeStore: TivanoCodeStore | null = null;
/** Lazily constructed after Electron startup. safeStorage is the Windows
 *  DPAPI-backed primitive; tests may still run with encryption unavailable,
 *  in which case endpoints exist but keys cannot be written. */
function getTivanoCodeStore(): TivanoCodeStore {
  tivanoCodeStore ??= new TivanoCodeStore(dataRoot, safeStorage);
  return tivanoCodeStore;
}


/** ZCode signs in through the Z.ai GLM Coding Plan preset key. Frozen
 *  presetAPIKey chooses an enabled matching endpoint first but still falls
 *  back to the stored preset when that endpoint is switched off for Tivano
 *  Code; the plaintext key never crosses IPC or logs. */
function zcodeZaiEndpoint() {
  const matches = getTivanoCodeStore().list().filter((endpoint) => endpoint.presetKind === "zai" || endpoint.id === "zai");
  return matches.find((row) => row.isEnabled) ?? matches[0];
}
function zcodeZaiApiKey(): string | null {
  const endpoint = zcodeZaiEndpoint();
  return endpoint ? getTivanoCodeStore().resolveKey(endpoint) : null;
}
function zcodeZaiRegion(): "global" | "china" {
  return zcodeZaiEndpoint()?.baseURL.includes("open.bigmodel.cn") ? "china" : "global";
}

// Packaged job-helper attestation is kicked off HERE — at module load, in
// parallel with Electron startup — and shared by BOTH consumers: the
// codex provider branch (job-object payload spawning) and the Git
// bootstrap (helper --run executor). One probe, one verdict.
// The probe is bounded (5 s probe plus 1 s cleanup observation) and
// fail-closed: any missing/replaced/mismatched artifact yields
// supported:false, never a fallback. On non-win32/dev it resolves
// immediately with an unsupported verdict — running it unconditionally
// is what lets the mock provider's packaged Windows build also get a
// real Git verdict. The narrowly gated E2E hook below only substitutes a
// synthetic packaged LAYOUT in an unpackaged Windows test process; the
// same manifest, hash, containment and execution attestation still runs.
const probeChildren = new Set<ChildProcess>();
let bootstrapClosing = false;
let bootstrap: Promise<void>;
const testJobHelperLayout = packagedJobHelperTestLayout(process.env, {
  packaged: app.isPackaged,
  platform: process.platform,
  dataRoot,
});
const packagedTreeProbe = probeAndAttestPackagedJobHelper({
  platform: process.platform,
  arch: process.arch,
  packaged: testJobHelperLayout ? true : app.isPackaged,
  appPath: testJobHelperLayout?.appPath ?? app.getAppPath(),
  resourcesPath: testJobHelperLayout?.resourcesPath ?? process.resourcesPath ?? null,
  children: probeChildren,
});

/** Git runtime bootstrap — resolved ONCE here, pinned forever. POSIX
 *  keeps the platform Git (/usr/bin/git). Windows needs BOTH a resolved
 *  real git.exe AND the shared attested helper's --run capability; any
 *  gap reports an honest unavailable reason instead of spawning. */
interface GitBootstrap {
  platform: NodeJS.Platform;
  gitExe: string;
  runner?: GitRunner;
  forgeRunner?: (bin: string) => GitRunner;
  unavailableReason?: string;
  /** Provenance (env/standard/path/posix) — diagnostic only. */
  resolvedFrom?: string;
}
let gitBootstrap: GitBootstrap | null = null;

async function resolveGitBootstrap(): Promise<GitBootstrap> {
  if (gitBootstrap) return gitBootstrap;
  const platform = process.platform;
  const resolved = await resolveGitExecutableAsync(process.env, { platform });
  if (resolved.kind !== "resolved") {
    gitBootstrap = { platform, gitExe: "", unavailableReason: resolved.reason };
    return gitBootstrap;
  }
  if (platform !== "win32") {
    gitBootstrap = { platform, gitExe: resolved.executable, resolvedFrom: resolved.source };
    return gitBootstrap;
  }
  // Windows: Git NEVER spawns directly — only through the attested
  // job-helper's --run mode. Missing/hash-invalid/old helper or a dev
  // (unpackaged) build all mean honest containment-unavailable.
  const cap = await packagedTreeProbe;
  if (!cap?.supported || !cap.helperPath || cap.runCapable !== true) {
    gitBootstrap = {
      platform,
      gitExe: resolved.executable,
      resolvedFrom: resolved.source,
      unavailableReason: "git-containment",
    };
    return gitBootstrap;
  }
  const helperPath = cap.helperPath;
  gitBootstrap = {
    platform,
    gitExe: resolved.executable,
    runner: makeGitRunnerViaJobHelper(helperPath, resolved.executable),
    // P1-42 forge CLIs ride the same attested Job-object containment on Windows.
    forgeRunner: (bin) => makeGitRunnerViaJobHelper(helperPath, bin),
    resolvedFrom: resolved.source,
  };
  return gitBootstrap;
}

/** AppInfo.codex — the only codex state the renderer may see. */
export function codexInfoFor(cfg: CodexRuntimeConfig): CodexInfo {
  const base = {
    protocolPin: CODEX_SCHEMA_PIN,
    cliVersion: "unknown",
    codexHomeId: cfg.codexHomeId,
  };
  switch (cfg.mode) {
    case "fixture":
      return {
        ...base,
        state: "fixture",
        executable: `${cfg.fixtureNode} ${cfg.fixtureScript}`,
      };
    case "real": {
      if (cfg.treeCapability.supported)
        return {
          ...base,
          state: "configured-unverified",
          executable: cfg.executable!,
          ...(cfg.treeCapability.helperVersion
            ? { helperVersion: cfg.treeCapability.helperVersion }
            : {}),
        };
      const reason = cfg.realUnavailableReason ?? cfg.treeCapability.reason;
      return {
        ...base,
        state: "unsupported",
        executable: cfg.executable!,
        ...(reason ? { reason } : {}),
      };
    }
    default:
      return {
        ...base,
        state: "unconfigured",
        ...(cfg.realUnavailableReason ? { reason: cfg.realUnavailableReason } : {}),
      };
  }
}

/** AppInfo.grok — installation/auth facts owned by trusted main. The
 *  renderer never receives a way to choose or probe an executable itself. */
export function grokInfoFor(cfg: GrokRuntimeConfig): GrokInfo {
  if (cfg.mode !== "real" || !cfg.executable) {
    return {
      state: "unconfigured",
      cliVersion: "unknown",
      ...(cfg.realUnavailableReason ? { reason: cfg.realUnavailableReason } : {}),
    };
  }
  if (cfg.treeCapability.supported && cfg.treeCapability.helperPath && cfg.treeCapability.runCapable === true) {
    return {
      state: "configured-unverified",
      executable: cfg.executable,
      cliVersion: "unknown",
    };
  }
  const reason = cfg.realUnavailableReason ?? cfg.treeCapability.reason;
  return {
    state: "unsupported",
    executable: cfg.executable,
    cliVersion: "unknown",
    ...(reason ? { reason } : {}),
  };
}

/** AppInfo.devin — installation/auth facts owned by trusted main. The
 *  renderer never receives a way to choose or probe an executable itself. */
export function devinInfoFor(cfg: DevinRuntimeConfig): DevinInfo {
  if (cfg.mode !== "real" || !cfg.executable) {
    return {
      state: "unconfigured" as const,
      cliVersion: "unknown",
      ...(cfg.realUnavailableReason ? { reason: cfg.realUnavailableReason } : {}),
    };
  }
  if (cfg.treeCapability.supported && cfg.treeCapability.helperPath && cfg.treeCapability.runCapable === true) {
    return {
      state: "configured-unverified" as const,
      executable: cfg.executable,
      cliVersion: "unknown",
    };
  }
  const reason = cfg.realUnavailableReason ?? cfg.treeCapability.reason;
  return {
    state: "unsupported" as const,
    executable: cfg.executable,
    cliVersion: "unknown",
    ...(reason ? { reason } : {}),
  };
}

/** AppInfo.copilot — the same bounded trusted-main installation/auth facts;
 *  Copilot account credentials remain inside the CLI. */
export function copilotInfoFor(cfg: CopilotRuntimeConfig): CopilotInfo {
  if (cfg.mode !== "real" || !cfg.executable) {
    return {
      state: "unconfigured" as const,
      cliVersion: "unknown",
      ...(cfg.realUnavailableReason ? { reason: cfg.realUnavailableReason } : {}),
    };
  }
  if (cfg.treeCapability.supported && cfg.treeCapability.helperPath && cfg.treeCapability.runCapable === true) {
    return {
      state: "configured-unverified" as const,
      executable: cfg.executable,
      cliVersion: "unknown",
    };
  }
  const reason = cfg.realUnavailableReason ?? cfg.treeCapability.reason;
  return {
    state: "unsupported" as const,
    executable: cfg.executable,
    cliVersion: "unknown",
    ...(reason ? { reason } : {}),
  };
}

async function makeProvider(): Promise<ProviderAdapter> {
  // Persisted setup candidate (P2N). Read once here, like every env var —
  // it can only select the NEXT launch's codex route, never hijack an
  // explicit TIVANO_PROVIDER (synthetic/mock/unknown keep their behavior).
  const savedExe = store.state.settings.codexExecutable?.trim() || undefined;
  const explicitProvider = process.env.TIVANO_PROVIDER;
  // Frozen ProviderRegistry bootstrap: installed builds never fall through
  // to a fake provider. Codex is selected when explicitly requested, saved,
  // or whenever a packaged build has no explicitly permitted test provider —
  // the unconfigured Codex card is the honest zero-provider state there.
  // Development launches keep the deterministic mock default; an uninstalled
  // development machine can still opt into discovery explicitly with
  // TIVANO_PROVIDER=codex. Offline packaged smoke harnesses must set the
  // separate test-only switch as well as TIVANO_PROVIDER, so a single leaked
  // provider variable can never route an installed build onto a fake adapter.
  const launchInput = {
    explicitProvider,
    savedExecutable: savedExe,
    isPackaged: app.isPackaged,
    testProvidersAllowed: process.env.TIVANO_ALLOW_TEST_PROVIDER === "1",
  };
  const route = launchProviderRoute(launchInput);
  const pinUnconfiguredCodex = shouldPinUnconfiguredCodex(launchInput);
  if (route === "codex") {
    // The attested packaged-helper verdict — awaited once here; the probe
    // itself has been running since module load in parallel with Electron.
    const treeCapability = (await packagedTreeProbe) ?? undefined;
    codexRuntime = resolveCodexRuntime(process.env, dataRoot, {
      ...(treeCapability ? { treeCapability } : {}),
      ...(savedExe && !pinUnconfiguredCodex ? { savedExecutable: savedExe } : {}),
      ...(pinUnconfiguredCodex ? { forceUnconfigured: true } : {}),
    });
    const codexAdapter = new CodexAppServerProvider({
      config: codexRuntime,
      clientVersion: app.getVersion(),
      lookupBinding: (tid) => engine!.lookupProviderThread(tid),
      bindThread: (tid, b) => engine!.bindProviderThread(tid, b),
      onThreadNotice: (tid, text, level) =>
        engine!.onThreadNotice(tid, text, level ?? "info"),
      // F18: the Settings-connected MCP registry rides into each new
      // thread's config.mcp_servers (live-read per bind).
      mcpServers: () => engine!.snapshot().settings.mcpServers ?? [],
      // New sessions use the currently selected provider account; already
      // bound sessions relaunch into their persisted binding home instead.
      codexHomeForLaunch: () => codexAccounts?.activeHome() ?? codexRuntime?.codexHome,
    });
    codexProviderInstance = codexAdapter;
    // Frozen ProviderRegistry: turns are routed through the registry boundary
    // so each thread's persisted provider identity owns its session and a
    // missing/unknown provider fails closed instead of substituting another CLI.
    const bindings: ProviderRegistryBinding[] = [
      { id: "codex", adapter: codexAdapter },
      // Tivano Code is the built-in network engine: it needs no helper
      // executable and is therefore bound even when every key is absent.
      // Its picker row honestly reports not-ready until a key exists.
      {
        id: "tivanoCode",
        adapter: new TivanoCodeProvider({
          store: getTivanoCodeStore(),
          dataRoot,
          lookupBinding: (threadId) => engine!.lookupProviderThread(threadId),
          bindThread: (threadId, binding) => engine!.bindProviderThread(threadId, binding),
        }),
      },
    ];
    // Claude joins as an independently owned provider. Its runtime is pinned
    // at launch like Codex's: explicit fixture/executable first, ordinary
    // native CLI discovery second, never a renderer-supplied path or shell shim.
    claudeRuntime = resolveClaudeRuntime(process.env, dataRoot, {
      ...(treeCapability ? { treeCapability } : {}),
    });
    const pinnedClaudeHome = claudeRuntime.claudeHome;
    const claudeAdapter = new ClaudeCodeProvider({
      config: claudeRuntime,
      lookupBinding: (tid) => engine!.lookupProviderThread(tid),
      bindThread: (tid, b) => engine!.bindProviderThread(tid, b),
      onThreadNotice: (tid, text, level) =>
        engine!.onThreadNotice(tid, text, level ?? "info"),
      // Account selection is main-owned. Existing sessions keep their launch
      // home; a newly started Claude session uses the active account at that moment.
      claudeHomeForLaunch: () => claudeAccounts?.activeHome() ?? pinnedClaudeHome,
      claudeAccountForLaunch: () => {
        const account = claudeAccounts?.activeAccount();
        if (!account || !claudeAccounts) return undefined;
        return {
          id: account.id,
          home: claudeAccounts.homeFor(account),
          isDefault: account.home == null,
          ...(account.claudeIdentity ? { identity: { ...account.claudeIdentity } } : {}),
        };
      },
      validateClaudeAccount: async (accountId, expected, directory) => {
        if (!claudeAccounts) throw new Error("This chat's Claude account is unavailable. Restore the account to continue.");
        return claudeAccounts.validateAccountForLaunch(accountId, expected, directory);
      },
      accountIdForHome: (home) => claudeAccounts?.accountForHome(home)?.id,
      beginAccountProcess: (accountId) => claudeAccounts?.beginProcess(accountId),
      endAccountProcess: (accountId) => claudeAccounts?.endProcess(accountId),
    });
    claudeProviderInstance = claudeAdapter;
    bindings.push({ id: "claude", adapter: claudeAdapter });

    // ACP CLIs join only when native executables are discoverable at launch
    // and the attested job-helper can contain their process trees; no
    // executable ever comes from renderer input and there is no direct-spawn
    // fallback.
    const [
      openCodeExecutable,
      grokExecutable,
      antigravityExecutable,
      kimiExecutable,
      commandCodeExecutable,
      miniMaxExecutable,
      dshExecutable,
      devinExecutable,
      piLaunch,
      ompExecutable,
      zcodeLaunch,
    ] = await Promise.all([
      detectOpenCodeExecutable(),
      detectGrokExecutable(),
      detectAntigravityExecutable(),
      detectKimiExecutable(),
      detectCommandCodeExecutable(),
      detectMiniMaxExecutable(),
      detectDshExecutable(),
      detectDevinExecutable(),
      detectPiLaunch(),
      detectOmpExecutable(),
      detectZCodeLaunch(),
    ]);
    const copilotExecutable = await detectCopilotExecutable();
    if (copilotExecutable) {
      const copilotTreeCapability = treeCapability ?? {
        supported: false as const,
        platform: process.platform,
        reason: "PROCESS_TREE_UNSUPPORTED: attested job-helper verdict is unavailable",
      };
      const copilotRunCapable = copilotTreeCapability.supported && copilotTreeCapability.helperPath && copilotTreeCapability.runCapable === true;
      copilotRuntime = {
        mode: "real",
        executable: copilotExecutable,
        env: buildCopilotEnvironment(copilotExecutable),
        treeCapability: copilotTreeCapability,
        ...(!copilotRunCapable && !copilotTreeCapability.reason
          ? { realUnavailableReason: "PROCESS_TREE_UNSUPPORTED: attested job-helper does not advertise --run probes" }
          : {}),
      };
      if (copilotRunCapable) {
        bindings.push({
          id: "copilot",
          adapter: new CopilotProvider({
            provider: "copilot",
            label: "Copilot",
            executable: copilotExecutable,
            environment: copilotRuntime.env,
            clientVersion: app.getVersion(),
            stateDirectory: join(dataRoot, "provider-state", "copilot"),
            probeMcpArguments: await copilotProbeMcpArguments(),
            mcpServers: () => engine!.snapshot().settings.mcpServers ?? [],
            sessionOptions: { spawnImpl: makeJobHelperSpawnImpl(copilotTreeCapability.helperPath!) },
            lookupBinding: (tid) => engine!.lookupProviderThread(tid),
            bindThread: (tid, binding) => engine!.bindProviderThread(tid, binding),
          }),
        });
      }
    }
    if (grokExecutable) {
      const grokTreeCapability = treeCapability ?? {
        supported: false as const,
        platform: process.platform,
        reason: "PROCESS_TREE_UNSUPPORTED: attested job-helper verdict is unavailable",
      };
      const grokRunCapable = grokTreeCapability.supported && grokTreeCapability.helperPath && grokTreeCapability.runCapable === true;
      grokRuntime = {
        mode: "real",
        executable: grokExecutable,
        env: buildGrokEnvironment(grokExecutable),
        treeCapability: grokTreeCapability,
        ...(!grokRunCapable && !grokTreeCapability.reason
          ? { realUnavailableReason: "PROCESS_TREE_UNSUPPORTED: attested job-helper does not advertise --run probes" }
          : {}),
      };
      if (grokRunCapable) {
        bindings.push({
          id: "grok",
          adapter: new AcpProvider({
            provider: "grok",
            label: "Grok Build",
            executable: grokExecutable,
            environment: grokRuntime.env,
            clientVersion: app.getVersion(),
            sessionOptions: { spawnImpl: makeJobHelperSpawnImpl(grokTreeCapability.helperPath!) },
            lookupBinding: (tid) => engine!.lookupProviderThread(tid),
            bindThread: (tid, binding) => engine!.bindProviderThread(tid, binding),
            openDetachedTurn: (tid) => engine!.openDetachedProviderTurn(tid),
            onBackgroundTasks: (tid, descriptions) => engine!.onProviderBackgroundTasks(tid, descriptions),
            onSessionExited: (tid, error, replacementTurnId) => engine!.onProviderSessionExited(tid, error, replacementTurnId),
          }),
        });
      }
    }
    if (devinExecutable) {
      const devinTreeCapability = treeCapability ?? {
        supported: false as const,
        platform: process.platform,
        reason: "PROCESS_TREE_UNSUPPORTED: attested job-helper verdict is unavailable",
      };
      const devinRunCapable = devinTreeCapability.supported && devinTreeCapability.helperPath && devinTreeCapability.runCapable === true;
      devinRuntime = {
        mode: "real",
        executable: devinExecutable,
        env: buildDevinEnvironment(devinExecutable),
        treeCapability: devinTreeCapability,
        ...(!devinRunCapable && !devinTreeCapability.reason
          ? { realUnavailableReason: "PROCESS_TREE_UNSUPPORTED: attested job-helper does not advertise --run probes" }
          : {}),
      };
      if (devinRunCapable) {
        bindings.push({
          id: "devin",
          adapter: new AcpProvider({
            provider: "devin",
            label: "Devin",
            executable: devinExecutable,
            environment: devinRuntime.env,
            clientVersion: app.getVersion(),
            stateDirectory: join(dataRoot, "provider-state", "devin"),
            sessionOptions: { spawnImpl: makeJobHelperSpawnImpl(devinTreeCapability.helperPath!) },
            lookupBinding: (tid) => engine!.lookupProviderThread(tid),
            bindThread: (tid, binding) => engine!.bindProviderThread(tid, binding),
          }),
        });
      }
    }

    if (antigravityExecutable && treeCapability?.supported && treeCapability.helperPath) {
      bindings.push({
        id: "antigravity",
        adapter: new AcpProvider({
          provider: "antigravity",
          label: "Antigravity",
          executable: antigravityExecutable,
          environment: buildAntigravityEnvironment(antigravityExecutable),
          clientVersion: app.getVersion(),
          sessionOptions: { spawnImpl: makeJobHelperSpawnImpl(treeCapability.helperPath) },
          lookupBinding: (tid) => engine!.lookupProviderThread(tid),
          bindThread: (tid, binding) => engine!.bindProviderThread(tid, binding),
          openDetachedTurn: (tid) => engine!.openDetachedProviderTurn(tid),
          onBackgroundTasks: (tid, descriptions) => engine!.onProviderBackgroundTasks(tid, descriptions),
          onSessionExited: (tid, error, replacementTurnId) => engine!.onProviderSessionExited(tid, error, replacementTurnId),
        }),
      });
    }
    if (kimiExecutable && treeCapability?.supported && treeCapability.helperPath) {
      bindings.push({
        id: "kimi",
        adapter: new AcpProvider({
          provider: "kimi",
          label: "Kimi Code",
          executable: kimiExecutable,
          environment: buildKimiEnvironment(kimiExecutable),
          clientVersion: app.getVersion(),
          sessionOptions: { spawnImpl: makeJobHelperSpawnImpl(treeCapability.helperPath) },
          lookupBinding: (tid) => engine!.lookupProviderThread(tid),
          bindThread: (tid, binding) => engine!.bindProviderThread(tid, binding),
          openDetachedTurn: (tid) => engine!.openDetachedProviderTurn(tid),
          onBackgroundTasks: (tid, descriptions) => engine!.onProviderBackgroundTasks(tid, descriptions),
          onSessionExited: (tid, error, replacementTurnId) => engine!.onProviderSessionExited(tid, error, replacementTurnId),
        }),
      });
    }
    if (treeCapability?.supported && treeCapability.helperPath) {
      const simpleAcpBindings = [
        {
          id: "commandcode" as const,
          label: "Command Code",
          executable: commandCodeExecutable,
          environment: commandCodeExecutable ? buildCommandCodeEnvironment(commandCodeExecutable) : undefined,
        },
        {
          id: "minimaxCode" as const,
          label: "MiniMax Code",
          executable: miniMaxExecutable,
          environment: miniMaxExecutable ? buildMiniMaxEnvironment(miniMaxExecutable) : undefined,
        },
        {
          id: "dsh" as const,
          label: "DeepSeek Harness",
          executable: dshExecutable,
          environment: dshExecutable ? buildDshEnvironment(dshExecutable) : undefined,
        },
      ];
      for (const binding of simpleAcpBindings) {
        if (!binding.executable || !binding.environment) continue;
        bindings.push({
          id: binding.id,
          adapter: new AcpProvider({
            provider: binding.id,
            label: binding.label,
            executable: binding.executable,
            environment: binding.environment,
            clientVersion: app.getVersion(),
            stateDirectory: join(dataRoot, "provider-state", binding.id),
            sessionOptions: { spawnImpl: makeJobHelperSpawnImpl(treeCapability.helperPath) },
            lookupBinding: (tid) => engine!.lookupProviderThread(tid),
            bindThread: (tid, threadBinding) => engine!.bindProviderThread(tid, threadBinding),
            openDetachedTurn: (tid) => engine!.openDetachedProviderTurn(tid),
            onBackgroundTasks: (tid, descriptions) => engine!.onProviderBackgroundTasks(tid, descriptions),
            onSessionExited: (tid, error, replacementTurnId) => engine!.onProviderSessionExited(tid, error, replacementTurnId),
          }),
        });
      }
    }
    if (treeCapability?.supported && treeCapability.helperPath) {
      if (piLaunch) {
        bindings.push({
          id: "pi",
          adapter: new PiProvider({
            provider: "pi",
            label: "Pi",
            executable: piLaunch.executable,
            ...(piLaunch.argsPrefix.length ? { argsPrefix: piLaunch.argsPrefix } : {}),
            environment: buildPiEnvironment(piLaunch.executable),
            supportDirectory: join(dataRoot, "provider-state", "pi"),
            sessionOptions: { spawnImpl: makeJobHelperSpawnImpl(treeCapability.helperPath) },
            lookupBinding: (tid) => engine!.lookupProviderThread(tid),
            bindThread: (tid, binding) => engine!.bindProviderThread(tid, binding),
            openDetachedTurn: (tid) => engine!.openDetachedProviderTurn(tid),
            onSessionExited: (tid, error, replacementTurnId) => engine!.onProviderSessionExited(tid, error, replacementTurnId),
            onThreadNotice: (tid, text, level) => engine!.onThreadNotice(tid, text, level),
          }),
        });
      }
      if (zcodeLaunch) {
        bindings.push({
          id: "zcode",
          adapter: new ZCodeProvider({
            launch: zcodeLaunch,
            apiKey: () => zcodeZaiApiKey(),
            region: () => zcodeZaiRegion(),
            environment: buildZCodeEnvironment(zcodeLaunch),
            sessionOptions: { spawnImpl: makeJobHelperSpawnImpl(treeCapability.helperPath) },
            lookupBinding: (tid) => engine!.lookupProviderThread(tid),
            bindThread: (tid, binding) => engine!.bindProviderThread(tid, binding),
            openDetachedTurn: (tid) => engine!.openDetachedProviderTurn(tid),
            onSessionExited: (tid, error, replacementTurnId) => engine!.onProviderSessionExited(tid, error, replacementTurnId),
            onThreadNotice: (tid, text, level) => engine!.onThreadNotice(tid, text, level),
          }),
        });
      }
      if (ompExecutable) {
        bindings.push({
          id: "omp",
          adapter: new PiProvider({
            provider: "omp",
            label: "omp",
            executable: ompExecutable,
            environment: buildOmpEnvironment(ompExecutable),
            supportDirectory: join(dataRoot, "provider-state", "omp"),
            sessionOptions: { spawnImpl: makeJobHelperSpawnImpl(treeCapability.helperPath) },
            lookupBinding: (tid) => engine!.lookupProviderThread(tid),
            bindThread: (tid, binding) => engine!.bindProviderThread(tid, binding),
            openDetachedTurn: (tid) => engine!.openDetachedProviderTurn(tid),
            onSessionExited: (tid, error, replacementTurnId) => engine!.onProviderSessionExited(tid, error, replacementTurnId),
            onThreadNotice: (tid, text, level) => engine!.onThreadNotice(tid, text, level),
          }),
        });
      }
    }
    if (openCodeExecutable && treeCapability?.supported && treeCapability.helperPath) {
      bindings.push({
        id: "opencode",
        adapter: new AcpProvider({
          provider: "opencode",
          executable: openCodeExecutable,
          environment: buildOpenCodeEnvironment(openCodeExecutable),
          clientVersion: app.getVersion(),
          sessionOptions: { spawnImpl: makeJobHelperSpawnImpl(treeCapability.helperPath) },
          lookupBinding: (tid) => engine!.lookupProviderThread(tid),
          bindThread: (tid, binding) => engine!.bindProviderThread(tid, binding),
          openDetachedTurn: (tid) => engine!.openDetachedProviderTurn(tid),
          onBackgroundTasks: (tid, descriptions) => engine!.onProviderBackgroundTasks(tid, descriptions),
          onSessionExited: (tid, error, replacementTurnId) => engine!.onProviderSessionExited(tid, error, replacementTurnId),
        }),
      });
    }
    return composeProviderAdapters("codex", bindings);
  }
  if (explicitProvider !== "synthetic-stdio") {
    const mockOpts: ConstructorParameters<typeof MockProvider>[0] = {};
    if (process.env.TIVANO_MOCK_TICK_MS)
      mockOpts.tickMs = Number(process.env.TIVANO_MOCK_TICK_MS);
    // Offline fixtures stand in for the Codex-shaped launch default while
    // keeping their synthetic descriptor honest; the registry boundary is
    // the same one production Codex uses.
    return composeProviderAdapters("codex", [
      { id: "codex", adapter: new MockProvider(mockOpts) },
    ]);
  }
  // Synthetic stdio: executable is an explicit absolute Node path supplied
  // by the bootstrap/test harness. Recording the resolved executable and
  // its real version here is diagnostic, not provider probing.
  const nodeExe = process.env.TIVANO_SYNTHETIC_NODE ?? null;
  const scenarioRaw = process.env.TIVANO_SYNTHETIC_SCENARIO ?? "chat";
  const scenario = (SCENARIOS as readonly string[]).includes(scenarioRaw)
    ? (scenarioRaw as SyntheticScenario)
    : "chat";
  const runtimeInfo = nodeExe
    ? (() => {
        try {
          const r = spawnSync(nodeExe, ["--version"], {
            encoding: "utf8",
            timeout: 5000,
            env: {},
          });
          return { executable: nodeExe, version: (r.stdout ?? "").trim() || "unknown" };
        } catch {
          return { executable: nodeExe, version: "unknown" };
        }
      })()
    : undefined;

  const syntheticAdapter = new SyntheticStdioProvider({
    scenario,
    ...(runtimeInfo ? { runtimeInfo } : {}),
    makeSpec(workspaceDir, sc) {
      if (!nodeExe || !isAbsolute(nodeExe) || nodeExe.includes("\0"))
        throw new Error(
          "SYNTHETIC_RUNTIME_NOT_CONFIGURED: TIVANO_SYNTHETIC_NODE must be an absolute executable path",
        );
      return {
        executable: nodeExe,
        args: [fixtureFile, `--scenario=${sc}`],
        cwd: workspaceDir,
        env: buildChildEnv(workspaceDir),
      };
    },
  });
  return composeProviderAdapters("codex", [
    { id: "codex", adapter: syntheticAdapter },
  ]);
}

let win: BrowserWindow | null = null;
let revealMainWindow: (() => void) | null = null;
// v2.2.34 quick chat: the only second surface the guard admits. The
// webContents is created synchronously inside `new BrowserWindow()` —
// before our reference can be assigned — so admission rides a flag held
// for exactly that one construction call.
let admittingQuickContents = false;
let quickWin: BrowserWindow | null = null;
const indexFile = join(__dirname, "..", "renderer", "index.html");
const allowedUrl = pathToFileURL(indexFile).href;

app.on("web-contents-created", (_event, contents) => {
  // Only the one application window may exist; destroy stray guests (webview,
  // devtools popouts, background pages) before they attach anywhere.
  if (admittingQuickContents) return;
  if (win && contents !== win.webContents) contents.close();
});

// ---- close flow: block work → dispose children → save → finish ------------

// Test-harness injection: fail the next N dispose passes, then succeed —
// lets e2e cover close-failure → keep-open/retry deterministically.
let disposeFailLeft = Number(process.env.TIVANO_TEST_DISPOSE_FAIL ?? "0") || 0;

// Embedded terminal sessions — main-owned, one PTY host per incarnation.
// Wired before the coordinator so teardown reaches it; the broadcast is
// bound at window creation (registerIpc below shares the same channel).
let terminals: TerminalService | null = null;
let git: GitService | null = null;
let checkpoints: CheckpointCoordinator | null = null;
let localControl: LocalControlService | null = null;
let remoteMcp: RemoteMcpService | null = null;
let agentBridge: AgentBridgeService | null = null;

const coordinator = new CloseCoordinator({
  blockNewWork: () => {
    bootstrapClosing = true;
    engine?.shutdown();
    agentBridge?.dispose();
  },
  disposeChildren: async () => {
    // P2-84 (MCPLiveProcesses): MCP probes/servers can outlive the window
    // because a Node child is not owned by the Electron window. End the
    // tracked tree before the rest of close cleanup decides whether quitting
    // is clean.
    const mcpUnconfirmed = await terminateMcpProcessesAndWait();
    await bootstrap;
    const result = adapter
      ? await adapter.dispose()
      : { children: [], orphanedPending: 0 };
    const problems = await disposeJobHelperProbes(probeChildren);
    for (const child of mcpUnconfirmed) {
      problems.push(`MCP child pid ${child.pid ?? "?"}: close unconfirmed`);
    }
    if (terminals) {
      const t = await terminals.dispose();
      problems.push(...t.problems);
    }
    if (git) {
      const g = await git.dispose();
      problems.push(...g.problems);
    }
    if (checkpoints) {
      const c = await checkpoints.dispose();
      problems.push(...c.problems);
    }
    // F33: the control socket closes with the app — never survives the
    // instance that minted its tickets.
    localControl?.dispose();
    remoteMcp?.dispose();
    agentBridge?.dispose();
    for (const c of result.children) {
      if (!c.confirmed)
        problems.push(`child pid ${c.pid ?? "?"}: ${c.problem ?? "close unconfirmed"}`);
    }
    if (result.orphanedPending > 0)
      problems.push(`${result.orphanedPending} provider request(s) never resolved`);
    if (disposeFailLeft > 0) {
      disposeFailLeft--;
      problems.push("TIVANO_TEST_DISPOSE_FAIL: injected cleanup failure");
    }
    return { problems };
  },
  saveStore: () => store.close(),
  askUser: async (failure) => {
    // Test harness only: bypass the native dialog deterministically.
    if (process.env.TIVANO_TEST_ASK === "keep") return "keep";
    if (process.env.TIVANO_TEST_ASK === "retry") return "retry";
    if (!win || win.isDestroyed()) return "keep";
    const lang = store.state.settings.language ?? "en";
    const r = await dialog.showMessageBox(win, {
      type: "error",
      message: mainT(lang, "Could not finish closing cleanly"),
      detail: `${failure}\n\n${mainT(lang, "Nothing was deleted; the data file and child processes were left untouched where their state was uncertain.")}`,
      buttons: [mainT(lang, "Retry"), mainT(lang, "Keep open (read-only)")],
      defaultId: 0,
      cancelId: 1,
    });
    return r.response === 0 ? "retry" : "keep";
  },
  finishQuit: () => {
    // Resume the originally requested close/quit — exactly once.
    if (win && !win.isDestroyed()) win.close();
    else app.quit();
  },
  enterReadOnly: () => engine?.enterReadOnly(),
});

app.on("before-quit", (e) => {
  if (!coordinator.allowQuit) {
    e.preventDefault();
    coordinator.requestClose();
    return;
  }
  // The frameless quick panel is hidden rather than closed in normal use;
  // a real quit must still destroy it or the process survives app.close().
  if (quickWin && !quickWin.isDestroyed()) quickWin.destroy();
});

bootstrap = app.whenReady().then(async () => {
  // Provider + engine bootstrap: the codex branch awaits the bounded
  // helper attestation (started at module load) — everything downstream
  // (store recovery, grants restore, IPC) only exists after this.
  adapter = await makeProvider();
  engine = new Engine(store, adapter, store.root, app.getVersion(), paths, undefined, {
    deferStartupReads: true,
  });
  // F20 test hook: shrink the post-reset margin so e2e/vitest can watch a
  // real auto-resume inside seconds — the frozen 5s floor never moves.
  if (process.env.TIVANO_LIMIT_MARGIN_MS)
    engine.limitMarginMs = Math.max(0, Number(process.env.TIVANO_LIMIT_MARGIN_MS) || 0);
  const readSystemAccentColor = (): string | null => {
    try {
      return typeof systemPreferences.getAccentColor === "function"
        ? normalizeOsAccentHex(systemPreferences.getAccentColor())
        : null;
    } catch {
      return null;
    }
  };
  if (codexRuntime) {
    const initialCodexInfo = codexInfoFor(codexRuntime);
    // A real, tree-capable installation is checked asynchronously below;
    // until that probe lands its sign-in state is unknown rather than a
    // fabricated signed-in/signed-out verdict (frozen ProviderStatus).
    if (
      codexRuntime.mode === "real" &&
      codexRuntime.treeCapability.supported &&
      codexRuntime.treeCapability.runCapable === true
    ) {
      initialCodexInfo.auth = "unknown";
      initialCodexInfo.authChecking = true;
    }
    engine.codexInfo = initialCodexInfo;
  }
  if (grokRuntime) {
    const initialGrokInfo = grokInfoFor(grokRuntime);
    if (
      grokRuntime.mode === "real" &&
      grokRuntime.treeCapability.supported &&
      grokRuntime.treeCapability.runCapable === true
    ) {
      initialGrokInfo.auth = "unknown";
      initialGrokInfo.authChecking = true;
    }
    engine.grokInfo = initialGrokInfo;
  }
  if (devinRuntime) {
    const initialDevinInfo = devinInfoFor(devinRuntime);
    if (
      devinRuntime.mode === "real" &&
      devinRuntime.treeCapability.supported &&
      devinRuntime.treeCapability.runCapable === true
    ) {
      initialDevinInfo.auth = "unknown";
      initialDevinInfo.authChecking = true;
    }
    engine.devinInfo = initialDevinInfo;
  }
  if (copilotRuntime) {
    const initialCopilotInfo = copilotInfoFor(copilotRuntime);
    if (
      copilotRuntime.mode === "real" &&
      copilotRuntime.treeCapability.supported &&
      copilotRuntime.treeCapability.runCapable === true
    ) {
      initialCopilotInfo.auth = "unknown";
      initialCopilotInfo.authChecking = true;
    }
    engine.copilotInfo = initialCopilotInfo;
  }

  engine.systemAccentColor = readSystemAccentColor();
  engine.noteStoreRecovery(store.recoveredFrom, store.recoveredSegmentsFrom);
  // Rebuild authorized workspace grants from the persisted file — each
  // entry is revalidated against the live filesystem and the live project
  // list; failures are loud, never silently substituted or recreated.
  {
    const res = paths.restore(new Set(engine.snapshot().projects.map((p) => p.id)));
    for (const f of res.failed)
      console.warn(
        `[workspace] project ${f.projectId}: grant could not be restored (${f.directory}): ${f.reason}`,
      );
  }
  if (codexProviderInstance && codexRuntime) {
    const runtime = createCodexAccountRuntime(codexProviderInstance);
    const accountStore = new ProviderAccountStore(dataRoot);
    codexAccounts = new CodexAccountsManager({
      store: accountStore,
      defaultHome: accountStore.defaultCodexHome(codexRuntime.codexHome),
      probe: runtime.probe,
      ...(runtime.runCli ? { runCli: runtime.runCli } : {}),
    });
    const accounts = codexAccounts;
    engine.setCodexAccountHooks({
      noteLimit(threadId, resetsAt) {
        const binding = engine?.lookupProviderThread(threadId);
        const account = accounts.accountForHome(binding?.codexHomeId) ?? accounts.activeAccount();
        if (account) accounts.noteLimit(account.id, resetsAt ?? undefined);
      },
      prepareAutomaticSwitch(threadId) {
        if (accounts.switchMode() !== "automatic") return null;
        const binding = engine?.lookupProviderThread(threadId);
        const active = accounts.activeAccount();
        const used = accounts.accountForHome(binding?.codexHomeId) ?? active;
        if (!active || !used) return null;
        // Frozen AutoContinue.switchAccount: another chat may already have
        // moved the selection onto a fresh account; follow that move rather
        // than skipping past it. Otherwise choose the lowest usable peak.
        const next = active.id !== used.id && accounts.isUsable(active.id)
          ? active
          : accounts.nextAccount(used.id);
        if (!next) return null;
        return {
          nextAccountId: next.id,
          fromTitle: accounts.title(used),
          nextTitle: accounts.title(next),
        };
      },
      earliestRecovery(threadId) {
        if (accounts.switchMode() !== "automatic") return null;
        const recovery = accounts.earliestRecovery();
        if (!recovery) return null;
        const binding = engine?.lookupProviderThread(threadId);
        const used = accounts.accountForHome(binding?.codexHomeId) ?? accounts.activeAccount();
        return {
          accountId: recovery.account.id,
          date: recovery.date,
          title: accounts.title(recovery.account),
          fromTitle: used ? accounts.title(used) : "Default account",
          isUsedAccount: used?.id === recovery.account.id,
        };
      },
      commitAutomaticSwitch(nextAccountId) {
        accounts.use(nextAccountId);
      },
    });
    // Frozen ProviderAccounts.refresh(): seed every account once; failures
    // stay inside each account's usage/auth state rather than blocking boot.
    void codexAccounts.refreshAll(false).catch(() => {});
  } else {
    codexAccounts = null;
  }
  if (claudeProviderInstance && claudeRuntime) {
    const runtime = createClaudeAccountRuntime(claudeRuntime);
    const accountStore = new ProviderAccountStore(dataRoot);
    claudeAccounts = new ClaudeAccountsManager({
      store: accountStore,
      defaultHome: accountStore.defaultClaudeHome(claudeRuntime.claudeHome),
      ...(runtime.runCli ? { runCli: runtime.runCli } : {}),
      fetchUsage: runtime.fetchUsage,
      environmentForHome: (home) => runtime.environmentForHome(home),
    });
    const accounts = claudeAccounts;
    engine.setClaudeAccountHooks({
      noteLimit(threadId, resetsAt) {
        const binding = engine?.lookupProviderThread(threadId);
        const account = (binding?.claudeAccountId ? accounts.account(binding.claudeAccountId) : undefined)
          ?? accounts.accountForHome(binding?.codexHomeId ?? "")
          ?? accounts.activeAccount();
        if (account) accounts.noteLimit(account.id, resetsAt ?? undefined);
      },
    });
    void claudeAccounts.refreshAll(false).catch(() => {});
  } else {
    claudeAccounts = null;
  }
  engine.recoverInFlight();
  if (bootstrapClosing) engine.shutdown();

  const provider = adapter;
  const eng = engine;

  const validationTitle = typeof TIVANO_TERMINAL_CANDIDATE !== "undefined" && TIVANO_TERMINAL_CANDIDATE === true
    ? mainT(eng.snapshot().settings.language, "Tivano Windows Dev — Terminal validation candidate")
    : null;
  // P0-03 (macOS v3.2.2 WindowChrome): no native title bar and no menu bar.
  // Windows draws the caption buttons over the content; the renderer keeps
  // its own controls clear of them and reports its scheme (window:chrome)
  // so the symbols and the window background follow the app's appearance.
  // Edit chords keep working without a menu on Windows; macOS dev runs keep
  // the default menu because text fields there depend on its roles.
  if (process.platform !== "darwin") Menu.setApplicationMenu(null);
  const appearance: AppearanceMode = eng.snapshot().settings.appearanceMode ?? "system";
  // WindowManager.swift's HostedRoot applies the app appearance to
  // NSApp; nativeTheme is the Windows counterpart for native dialogs,
  // scrollbars and DWM-drawn parts.
  nativeTheme.themeSource = appearance;
  const initialScheme: "light" | "dark" =
    appearance === "system" ? (nativeTheme.shouldUseDarkColors ? "dark" : "light") : appearance;
  win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 860,
    minHeight: 560,
    title: validationTitle ?? "Tivano Windows (Dev)",
    backgroundColor: windowBackground(initialScheme),
    // Hidden until the scheme-painted renderer reports itself (or the
    // fallback fires), so the first frame already has the right scheme.
    show: false,
    titleBarStyle: "hidden",
    ...(process.platform === "darwin" ? {} : { titleBarOverlay: captionOverlay(initialScheme) }),
    webPreferences: {
      preload: join(__dirname, "..", "preload", "index.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: false,
      additionalArguments: [`--tivano-initial-scheme=${initialScheme}`],
    },
  });

  if (validationTitle) win.on("page-title-updated", (event) => event.preventDefault());
  {
    const shown = win;
    let revealFallback: ReturnType<typeof setTimeout> | null = null;
    const clearRevealFallback = () => {
      if (revealFallback) clearTimeout(revealFallback);
      revealFallback = null;
    };
    const reveal = () => {
      clearRevealFallback();
      revealMainWindow = null;
      if (!shown.isDestroyed() && !shown.isVisible()) shown.show();
    };
    revealMainWindow = reveal;
    if (process.platform !== "win32") shown.once("ready-to-show", reveal);
    // A renderer that never paints must not leave an invisible app behind.
    revealFallback = setTimeout(reveal, 4000);
    revealFallback.unref?.();
    shown.once("closed", clearRevealFallback);
  }

  // External-open test seam (owner upgrade-v2234): armed only for
  // unpackaged builds launched with TIVANO_TEST_EXTERNAL_OPEN under a
  // temp test root — records instead of launching host windows.
  const externalLog = externalOpenLogPath(process.env, {
    packaged: app.isPackaged,
    dataRoot,
  });
  lockdownWebContents(win.webContents, {
    allowedUrl,
    onExternalRequest: (url) => {
      if (externalLog) {
        recordExternalOpen(externalLog, { action: "openExternal", target: url });
        return;
      }
      void shell.openExternal(url);
    },
  });

  // F27: ⌘W is an APP command (the frozen archive prompt), not a window
  // close — intercept it before the default menu accelerator can eat it.
  // A cleared/rebound ⌘W still never closes the window by surprise. All
  // other system chords (⌘H/⌘M/⌘Q…) stay the OS's — the recorder refuses
  // them via the reserved list.
  win.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return;
    if (
      input.meta &&
      !input.control &&
      !input.alt &&
      !input.shift &&
      input.key.toLowerCase() === "w"
    ) {
      event.preventDefault();
      return;
    }
    // A82: the frozen font-size chords (CmdOrCtrl + = / + / - / 0) are
    // app commands, not chromium zoom — stop the default menu's Zoom
    // accelerators from eating them; the page still sees the keydown.
    if (
      (input.meta || input.control) &&
      !input.alt &&
      ["=", "+", "-", "_", "0"].includes(input.key)
    )
      event.preventDefault();
  });

  // Main-owned directory chooser: the renderer can only request it; every
  // path arrives exclusively from dialog.showOpenDialog on this window.
  // usability is checked before the dialog opens AND after it resolves —
  // a destroyed window or an engine in closing/read-only can never
  // materialize a late project.
  const droppedDirOpener = new DroppedDirectoriesOpener({
    usable: () => !!win && !win.isDestroyed() && !eng.readOnly,
    attach: (raw) => eng.openUserDirectory(raw),
  });
  const dirOpener = new DirectoryOpener({
    showOpenDialog: () => {
      // TIVANO_TEST_OPEN_DIRECTORY bypasses the native chooser for
      // deterministic E2E exactly like TIVANO_TEST_ATTACH: the value is
      // fixed in main at launch, path-delimited for multi-selection, and
      // the renderer can never name or alter it.
      const test = process.env.TIVANO_TEST_OPEN_DIRECTORY;
      if (!app.isPackaged && test !== undefined) {
        return Promise.resolve({
          canceled: test === "",
          filePaths: test === "" ? [] : test.split(delimiter).filter(Boolean),
        });
      }
      if (!win || win.isDestroyed())
        return Promise.resolve({ canceled: true, filePaths: [] });
      const lang = eng.snapshot().settings.language;
      return dialog.showOpenDialog(win, {
        title: mainT(lang, "Choose a folder for your agents to work in."),
        buttonLabel: mainT(lang, "Add project"),
        message: mainT(lang, "Choose a folder for your agents to work in."),
        properties: ["openDirectory", "multiSelections"],
      });
    },
    usable: () => !!win && !win.isDestroyed() && !eng.readOnly,
    attach: (raw) => eng.openUserDirectory(raw),
  });

  const broadcastToMain = forwardEvents(win.webContents);
  const broadcast: ReturnType<typeof forwardEvents> = (e) => {
    broadcastToMain(e);
    // Quick chat is a second persistent renderer: it must observe the
    // low-frequency state it renders (provider info, settings, chat rows for mentions and
    // slash recency), or a hidden/reopened panel keeps stale presets.
    if (
      (e.type === "app-info-changed" ||
        e.type === "settings-changed" ||
        e.type === "thread-added" ||
        e.type === "thread-updated" ||
        e.type === "thread-removed" ||
        e.type === "slash-recorded") &&
      quickWin &&
      !quickWin.isDestroyed()
    )
      forwardEvents(quickWin.webContents)(e);
  };
  // Frozen ProviderRegistry.refresh(.codex): probe version and the CLI's
  // own login status after bootstrap, inside the attested Job-helper. The
  // renderer receives a whole replacement AppInfo; no credential file is
  // ever opened by Tivano itself.
  if (codexRuntime?.mode === "real" && eng.codexInfo) {
    const probedRuntime = codexRuntime;
    void probeCodexInstallation(probedRuntime)
      .then((status) => {
        const base = codexInfoFor(probedRuntime);
        eng.codexInfo = {
          ...base,
          state: status.state === "unsupported" ? "unsupported" : base.state,
          cliVersion: status.version,
          auth: status.auth,
          ...(status.authMessage ? { authMessage: status.authMessage } : {}),
          ...(status.reason ? { reason: status.reason } : {}),
          authChecking: false,
          authCheckedAt: status.checkedAt,
        };
        if (win && !win.isDestroyed())
          broadcast({ type: "app-info-changed", info: eng.info });
      })
      .catch((err) => {
        const base = codexInfoFor(probedRuntime);
        eng.codexInfo = {
          ...base,
          auth: "unknown",
          authChecking: false,
          authCheckedAt: Date.now(),
          authMessage: err instanceof Error ? err.message : String(err),
        };
        if (win && !win.isDestroyed())
          broadcast({ type: "app-info-changed", info: eng.info });
      });
  }

  // Frozen ProviderRegistry.refresh/auth(.grok): version and the CLI's own
  // whoami verdict are probed through the same attested helper boundary.
  const activeGrokRuntime = grokRuntime as GrokRuntimeConfig | null;
  if (activeGrokRuntime?.mode === "real" && eng.grokInfo) {
    const probedRuntime = activeGrokRuntime;
    void probeGrokInstallation(probedRuntime)
      .then((status) => {
        const base = grokInfoFor(probedRuntime);
        eng.grokInfo = {
          ...base,
          state: status.state === "unsupported" ? "unsupported" : base.state,
          cliVersion: status.version,
          auth: status.auth,
          ...(status.authMessage ? { authMessage: status.authMessage } : {}),
          ...(status.reason ? { reason: status.reason } : {}),
          authChecking: false,
          authCheckedAt: status.checkedAt,
        };
        if (win && !win.isDestroyed())
          broadcast({ type: "app-info-changed", info: eng.info });
      })
      .catch((err) => {
        const base = grokInfoFor(probedRuntime);
        eng.grokInfo = {
          ...base,
          auth: "unknown",
          authChecking: false,
          authCheckedAt: Date.now(),
          authMessage: err instanceof Error ? err.message : String(err),
        };
        if (win && !win.isDestroyed())
          broadcast({ type: "app-info-changed", info: eng.info });
      });
  }

  // Frozen ProviderRegistry.refresh/auth(.devin): version and the CLI's own
  // auth-status verdict are probed through the same attested helper boundary.
  const activeDevinRuntime = devinRuntime as DevinRuntimeConfig | null;
  if (activeDevinRuntime?.mode === "real" && eng.devinInfo) {
    const probedRuntime = activeDevinRuntime;
    void probeDevinInstallation(probedRuntime)
      .then((status) => {
        const base = devinInfoFor(probedRuntime);
        eng.devinInfo = {
          ...base,
          state: status.state === "unsupported" ? "unsupported" : base.state,
          cliVersion: status.version,
          auth: status.auth,
          ...(status.authMessage ? { authMessage: status.authMessage } : {}),
          ...(status.reason ? { reason: status.reason } : {}),
          authChecking: false,
          authCheckedAt: status.checkedAt,
        };
        if (win && !win.isDestroyed())
          broadcast({ type: "app-info-changed", info: eng.info });
      })
      .catch((err) => {
        const base = devinInfoFor(probedRuntime);
        eng.devinInfo = {
          ...base,
          auth: "unknown",
          authChecking: false,
          authCheckedAt: Date.now(),
          authMessage: err instanceof Error ? err.message : String(err),
        };
        if (win && !win.isDestroyed())
          broadcast({ type: "app-info-changed", info: eng.info });
      });
  }

  // Frozen ProviderRegistry.refresh/auth(.copilot): version evidence and the
  // CLI-owned account verdict arrive through the same attested helper boundary.
  const activeCopilotRuntime = copilotRuntime as CopilotRuntimeConfig | null;
  if (activeCopilotRuntime?.mode === "real" && eng.copilotInfo) {
    const probedRuntime = activeCopilotRuntime;
    // Frozen CopilotSession.probe arguments: user and builtin MCP servers
    // stay disabled on probes exactly like on the model-catalog read.
    void copilotProbeMcpArguments()
      .then((mcpArguments) => probeCopilotInstallation(probedRuntime, undefined, { mcpArguments }))
      .then((status) => {
        const base = copilotInfoFor(probedRuntime);
        eng.copilotInfo = {
          ...base,
          state: status.state === "unsupported" ? "unsupported" : base.state,
          cliVersion: status.version,
          auth: status.auth,
          ...(status.authMessage ? { authMessage: status.authMessage } : {}),
          ...(status.reason ? { reason: status.reason } : {}),
          authChecking: false,
          authCheckedAt: status.checkedAt,
        };
        if (win && !win.isDestroyed())
          broadcast({ type: "app-info-changed", info: eng.info });
      })
      .catch((err) => {
        const base = copilotInfoFor(probedRuntime);
        eng.copilotInfo = {
          ...base,
          auth: "unknown",
          authChecking: false,
          authCheckedAt: Date.now(),
          authMessage: err instanceof Error ? err.message : String(err),
        };
        if (win && !win.isDestroyed())
          broadcast({ type: "app-info-changed", info: eng.info });
      });
  }

  const onAccentColorChanged = (_event: Electron.Event, newColor: string) => {
    const next = normalizeOsAccentHex(newColor) ?? readSystemAccentColor();
    if (eng.systemAccentColor === next) return;
    eng.systemAccentColor = next;
    broadcast({ type: "system-accent-changed", accentColor: next });
  };
  systemPreferences.on("accent-color-changed", onAccentColorChanged);
  win.once("closed", () => {
    systemPreferences.removeListener("accent-color-changed", onAccentColorChanged);
  });

  // P2-63: track window focus/visible/minimized state so renderer animations,
  // timers and background streaming pace down while inactive/minimized/hidden.
  // Unfocused-but-visible keeps the active chat streaming live while pausing
  // renderer animations/timers; minimized/hidden pauses both.
  const syncWindowActivity = () => {
    const visible =
      !!win &&
      !win.isDestroyed() &&
      win.isVisible() &&
      !win.isMinimized();
    const active = visible && !!win?.isFocused();
    eng.setWindowActive(visible);
    broadcast({ type: "window-activity", active });
  };
  win.on("focus", () => {
    if (win && !win.isDestroyed()) win.flashFrame(false);
    syncWindowActivity();
  });
  win.on("blur", syncWindowActivity);
  win.on("minimize", syncWindowActivity);
  win.on("restore", syncWindowActivity);
  win.on("hide", syncWindowActivity);
  win.on("show", syncWindowActivity);
  win.webContents.once("did-finish-load", syncWindowActivity);

  // P2-63: memory-pressure monitor — independent of autoShelveDays (works even
  // when automatic shelving is off). Releases hidden chats and caches if heap
  // or RSS crosses warning/critical thresholds.
  let lastMemPressureAt = 0;
  const memTimer = setInterval(() => {
    if (eng.readOnly) return;
    const now = Date.now();
    if (now - lastMemPressureAt < 25_000) return;
    const heap = getHeapStatistics();
    const rssMb = process.memoryUsage().rss / (1024 * 1024);
    const heapRatio = heap.heap_size_limit > 0 ? heap.used_heap_size / heap.heap_size_limit : 0;
    const critical = heapRatio >= 0.85 || rssMb >= 1200;
    const warning = critical || heapRatio >= 0.7 || rssMb >= 768;
    if (!warning) return;
    lastMemPressureAt = now;
    try {
      eng.handleMemoryPressure(critical);
    } catch (err) {
      console.error("[memTimer] memory-pressure release failed:", err);
    }
  }, 30_000);
  memTimer.unref?.();
  win.once("closed", () => clearInterval(memTimer));

  // Codex setup (P2N): main-owned chooser + pending choice; the renderer
  // only ever receives the validated physical path that came back from
  // the native dialog. A TIVANO_TEST_CODEX_PICK env value bypasses the
  // dialog itself for deterministic E2E — the value still passes through
  // full validateCodexExecutable before it can become a pending choice,
  // and it is main-side only (a renderer can never set env).
  const codexSetupMutable = () =>
    !!win && !win.isDestroyed() && !eng.readOnly && store.ownsWrites;
  const codexSetup = new CodexSetup({
    mutable: codexSetupMutable,
    savedExecutable: () => store.state.settings.codexExecutable,
    commit: (p) => eng.setCodexExecutable(p),
    platform: process.platform,
  });
  const codexShowOpenDialog = () => {
    const pick = codexTestPick(app.isPackaged, process.env);
    if (pick !== undefined)
      return Promise.resolve(
        pick === ""
          ? { canceled: true, filePaths: [] as string[] }
          : { canceled: false, filePaths: [pick] },
      );
    if (!win || win.isDestroyed())
      return Promise.resolve({ canceled: true, filePaths: [] as string[] });
    return dialog.showOpenDialog(win, {
      title: mainT(eng.snapshot().settings.language, "Choose Codex executable"),
      properties: ["openFile"],
      filters:
        process.platform === "win32"
          ? [{ name: "codex.exe", extensions: ["exe"] }]
          : [{ name: "Codex CLI", extensions: ["exe", "*"] }],
    });
  };
  /** Live, honest setup snapshot — the launch's pinned runtime separated
   *  from the persisted next-launch candidate. */
  const codexSetupState = (): CodexSetupState => {
    const saved = store.state.settings.codexExecutable ?? null;
    const providerOverride = process.env.TIVANO_PROVIDER ?? null;
    const launchProvider = adapter?.descriptor.mode ?? "mock";
    const effSource = codexRuntime?.configuredFrom ?? null;
    const effExe =
      codexRuntime?.mode === "real" ? codexRuntime.executable ?? null : null;
    let savedInvalidReason: string | undefined;
    if (saved) {
      try {
        validateCodexExecutable(saved);
      } catch (err) {
        savedInvalidReason = (err as Error).message;
      }
    }
    const { savedEffect, savedBlockReason } = codexSavedEffect(
      saved, codexRuntime, process.env, savedInvalidReason,
    );
    return {
      savedExecutable: saved,
      ...(savedInvalidReason ? { savedInvalidReason } : {}),
      pendingExecutable: codexSetup.pendingExecutable,
      chooserBusy: codexSetup.isChooserBusy,
      providerOverride,
      launchProvider,
      effectiveSource: effSource,
      effectiveExecutable: effExe,
      savedEffect,
      ...(savedBlockReason ? { savedBlockReason } : {}),
      runtime: codexRuntime ? (eng.codexInfo ?? codexInfoFor(codexRuntime)) : null,
      mutable: codexSetupMutable(),
    };
  };
  // Windows terminal gate — a VALIDATION CANDIDATE only: the compile-time
  // flag (--terminal-candidate, a baked esbuild literal — never an env
  // var) AND the SAME shared packaged-helper attestation must report
  // terminalCapable. Ordinary builds/deep paths leave it false and the
  // service keeps answering { unavailable: "platform" }. The verdict is
  // pinned here at bootstrap; nothing later can re-mint it.
  const treeCap = await packagedTreeProbe;
  const windowsTerminalCapable =
    process.platform === "win32" &&
    typeof TIVANO_TERMINAL_CANDIDATE !== "undefined" &&
    TIVANO_TERMINAL_CANDIDATE === true &&
    treeCap?.supported === true &&
    treeCap.terminalCapable === true &&
    typeof treeCap.helperPath === "string";
  terminals = new TerminalService({
    paths,
    threads: () => eng.snapshot().threads,
    mutable: () => !eng.readOnly,
    emit: (e) => {
      if (e.type === "thread-directory") eng.announceThreadDirectory(e.threadId, e.directory);
      else {
        broadcast(e);
        if (e.type === "terminal-state" || e.type === "terminal-removed")
          eng.publishFocusActivity();
      }
    },
    spawnHost:
      process.platform === "win32"
        ? () => {
            // The service gate guarantees this is only reached when the
            // candidate AND attestation hold; the throw is a fail-closed
            // backstop, never a fallback path.
            if (!windowsTerminalCapable || !treeCap?.helperPath)
              throw new Error("windows terminal capability was never attested");
            return spawnWindowsTerminalHost({ helperPath: treeCap.helperPath });
          }
        : forkPtyHost,
    isolatedHomeRoot: join(dataRoot, "terminal-home"),
    ...(process.platform === "win32"
      ? { windowsTerminalReady: () => windowsTerminalCapable }
      : {}),
  });
  eng.attachTerminals(terminals);
  const gitBoot = await resolveGitBootstrap();
  git = new GitService({
    paths,
    projects: () => eng.snapshot().projects,
    mutable: () => !eng.readOnly,
    emit: broadcast,
    dataRoot,
    gitExe: gitBoot.gitExe || GIT_POSIX_EXECUTABLE,
    platform: gitBoot.platform,
    ...(gitBoot.unavailableReason ? { unavailableReason: gitBoot.unavailableReason } : {}),
    ...(gitBoot.runner ? { runner: gitBoot.runner } : {}),
    ...(gitBoot.forgeRunner ? { forgeRunner: gitBoot.forgeRunner } : {}),
  });
  // F11: worktree ops ride the SAME runner/grant gates as read-only git.
  eng.attachWorktrees(git);
  const storage = new StorageService({
    dataRoot,
    threads: () => eng.snapshot().threads,
    projects: () => eng.snapshot().projects,
    git,
    unreadableChats: () => store.unreadableHistoryThreadIds(),
  });

  // Checkpoint slice (P2L): the SAME resolved Git bootstrap as GitService —
  // on Windows the attested Job --run runner or the pinned unavailable
  // reason, never a direct spawn. The coordinator owns the per-turn
  // before/end lifecycle and the durable ledger; engine callbacks reach
  // it through attachCheckpoints only.
  {
    const service = new CheckpointService({
      paths,
      projects: () => eng.snapshot().projects,
      threads: () => eng.snapshot().threads,
      mutable: () => !eng.readOnly,
      dataRoot,
      gitExe: gitBoot.gitExe || GIT_POSIX_EXECUTABLE,
      platform: gitBoot.platform,
      ...(gitBoot.unavailableReason ? { unavailableReason: gitBoot.unavailableReason } : {}),
      ...(gitBoot.runner ? { runner: gitBoot.runner } : {}),
    });
    checkpoints = new CheckpointCoordinator({
      service,
      ledger: new CheckpointLedger(join(dataRoot, "checkpoints"), dataRoot),
      paths,
      projects: () => eng.snapshot().projects,
      threads: () => eng.snapshot().threads,
      threadMessages: (id) => eng.readThreadMessages(id),
      emit: broadcast,
    });
    eng.attachCheckpoints(checkpoints);
  }

  // F29: real OS sleep-prevention via Electron powerSaveBlocker. The
  // engine owns the policy (only running work holds a token); the modes
  // map to prevent-app-suspension / prevent-display-sleep. A failed
  // start degrades honestly to off — the snapshot reports held state.
  eng.attachSleepBlocker({
    start: (mode) =>
      powerSaveBlocker.start(
        mode === "display" ? "prevent-display-sleep" : "prevent-app-suspension",
      ),
    stop: (id) => powerSaveBlocker.stop(id),
  });
  // F28 dock/taskbar badge — real app.setBadgeCount where the platform
  // supports it (macOS dock, Linux launcher); a Windows no-op today,
  // honestly so until the taskbar overlay lands.
  eng.attachBadgeUpdater((count) => {
    try {
      app.setBadgeCount(count);
    } catch {
      /* badge support varies by platform */
    }
  });
  // P2-76: Windows taskbar attention adaptation (frozen requestUserAttention) —
  // flash the taskbar frame while a thread needs user decision and the window
  // is unfocused; clear on focus or when all attention episodes clear.
  eng.attachAttentionHook((active) => {
    try {
      if (!win || win.isDestroyed()) return;
      if (active) {
        if (!win.isFocused()) win.flashFrame(true);
      } else {
        win.flashFrame(false);
      }
    } catch {
      /* taskbar flash varies by platform */
    }
  });

  // F33 / P2-23 local control: same-account IPC socket (AF_UNIX on POSIX,
  // exclusive named pipe on Windows). draftAppend is switch-exempt like the
  // agent bridge; every other command still enforces externalControlEnabled
  // per request rather than by dropping the endpoint.
  localControl = new LocalControlService(eng, dataRoot, "dev", (status) =>
    broadcast({ type: "local-control-changed", status }),
  );
  // P1-52 revealDraft's window half: the renderer owns thread selection and
  // composer focus; main only makes the one application window visible/key.
  localControl.setDraftActivationHandler(() =>
    presentMainWindowForQuickHandoff(win, quickWin, false),
  );
  // P1-45 agent bridge: its own endpoint, listening whenever the app runs
  // regardless of the Local control switch; ephemeral turns, no chats.
  agentBridge = new AgentBridgeService(new EphemeralAgentRunner(eng, () => adapter), dataRoot, "dev");
  if (!bootstrapClosing) void agentBridge.start().catch(() => {});
  else agentBridge.dispose();
  // P2-25 Remote MCP: loopback HTTP + OAuth 2.1 outside Alpha.
  remoteMcp = new RemoteMcpService({
    engine: eng,
    localControl,
    dataRoot,
    appVersion: app.getVersion(),
    onChanged: (status) => broadcast({ type: "remote-mcp-changed", status }),
    deferLoad: true,
  });
  localControl.setRemoteListeningCheck(() => remoteMcp?.listening === true);
  eng.onEvent((e) => {
    if (e.type === "settings-changed") {
      void localControl?.refreshListening().catch(() => {});
      void remoteMcp?.refresh().catch(() => {});
      refreshQuickChord();
    }
  });

  // v2.2.34 quick chat: one hidden always-on-top panel lazily created;
  // the global shortcut is registered only while quickChatEnabled is on
  // (frozen ⇧⌘Space default). Electron has no nonactivating NSPanel —
  // the box takes real focus and click-away hides it, keeping the draft.
  let quickFilePickerOpen = false;
  const ensureQuickWin = (): BrowserWindow => {
    if (quickWin && !quickWin.isDestroyed()) return quickWin;
    admittingQuickContents = true;
    try {
      quickWin = new BrowserWindow({
      width: 688,
      height: 160,
      frame: false,
      resizable: false,
      transparent: true,
      hasShadow: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      show: false,
      backgroundColor: "#00000000",
      webPreferences: {
        preload: join(__dirname, "..", "preload", "index.cjs"),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        spellcheck: false,
        additionalArguments: [`--tivano-initial-scheme=${initialScheme}`],
      },
      });
    } finally {
      admittingQuickContents = false;
    }
    lockdownWebContents(quickWin.webContents, {
      allowedUrl,
      onExternalRequest: (url) => {
        if (externalLog) {
          recordExternalOpen(externalLog, { action: "openExternal", target: url });
          return;
        }
        void shell.openExternal(url);
      },
    });
    void quickWin.loadFile(indexFile, { hash: "quick" });
    quickWin.on("blur", () => {
      // Frozen chooseFiles/runModal: the OS file picker may take focus
      // without counting as click-away. Focus returning to the panel
      // re-arms the ordinary blur hide.
      if (!quickFilePickerOpen && process.env.TIVANO_TEST_QUICK_NO_BLUR !== "1") quickWin?.hide();
    });
    quickWin.on("focus", () => {
      quickFilePickerOpen = false;
    });
    quickWin.on("closed", () => {
      quickFilePickerOpen = false;
      quickWin = null;
    });
    return quickWin;
  };
  const positionQuick = (q: BrowserWindow): void => {
    // Frozen QuickChatPanelController: the panel follows the display with
    // the pointer and sits about 22% down the visible frame. Electron
    // cannot make an NSPanel nonactivating, but it only takes focus here —
    // while shown — never merely because the shortcut registration exists.
    const pt = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(pt);
    const area = display.workArea;
    const size = q.getSize();
    const w = size[0] ?? 688;
    const x = Math.round(area.x + (area.width - w) / 2);
    const y = Math.round(area.y + area.height * 0.22 - 24);
    q.setPosition(x, y);
  };
  const showQuick = (): void => {
    const q = ensureQuickWin();
    if (eng.readOnly) return;
    positionQuick(q);
    q.show();
    q.focus();
  };
  const hideQuick = (): void => {
    quickWin?.hide();
  };
  const presentMainWindow = (preserveQuickPanel: boolean): void => {
    presentMainWindowForQuickHandoff(win, quickWin, preserveQuickPanel);
  };
  const toggleQuick = (): void => {
    // Frozen QuickChatPanelController.toggle: pressing the global chord
    // while the key panel is up dismisses it; otherwise it shows.
    if (quickWin && !quickWin.isDestroyed() && quickWin.isVisible()) hideQuick();
    else showQuick();
  };
  let quickAcc: string | null = null;
  let quickShortcutFailure: "unavailable" | "unmappable" | null = null;
  const refreshQuickChord = (): void => {
    if (quickAcc) {
      globalShortcut.unregister(quickAcc);
      quickAcc = null;
    }
    quickShortcutFailure = null;
    const s = eng.snapshot().settings;
    if (!s.quickChatEnabled || eng.readOnly) {
      // Frozen syncQuickChatHotKey: disabling the feature (or clearing its
      // chord below) both unregisters the shortcut and hides a visible panel.
      hideQuick();
      return;
    }
    const chord = effectiveChord(
      "quickChat",
      s.shortcuts,
      process.platform === "darwin",
    );
    if (!chord) {
      hideQuick();
      return;
    }
    const acc = acceleratorFromChord(chord);
    if (!acc) {
      quickShortcutFailure = "unmappable";
      return;
    }
    try {
      if (globalShortcut.register(acc, toggleQuick)) quickAcc = acc;
      else quickShortcutFailure = "unavailable";
    } catch {
      quickShortcutFailure = "unmappable";
    }
  };

  let postWindowStarted = false;
  const startPostWindowServices = (): void => {
    if (postWindowStarted || bootstrapClosing) return;
    postWindowStarted = true;
    void localControl?.refreshListening().catch(() => {});
    void remoteMcp?.refresh().catch(() => {});
    refreshQuickChord();
  };

  // F33 CLI command surface (frozen ControlCLIInstaller): the bundled
  // client is cli/tivano.mjs next to the app root (unbundled) or under
  // resourcesPath when packaged. Install is request-only and never
  // enables local control. TIVANO_TEST_CLI_DIR redirects the bin dir in
  // tests so no real ~/.local/bin is touched.
  const cliDir =
    process.env.TIVANO_TEST_CLI_DIR && !app.isPackaged
      ? process.env.TIVANO_TEST_CLI_DIR
      : cliBinDir();
  const cliTarget = app.isPackaged
    ? join(process.resourcesPath, "cli", "tivano.mjs")
    : join(app.getAppPath(), "cli", "tivano.mjs");
  const cliSurface = {
    status: () => ({ ...cliStatus(cliDir, cliTarget), dir: cliDir }),
    install: () => {
      const r = installCli(cliDir, cliTarget);
      return { ...r, dir: cliDir };
    },
    uninstall: () => {
      const r = uninstallCli(cliDir);
      return { ...r, dir: cliDir };
    },
  };

  registerIpc({
    engine: eng,
    tivanoCode: getTivanoCodeStore(),
    allowedUrl,
    broadcast,
    terminals,
    git,
    storage,
    ensurePostWindowServices: startPostWindowServices,
    localControl,
    remoteMcp,
    cli: cliSurface,
    externalLog: externalLog ?? undefined,
    openDirectory: () => dirOpener.open(),
    openDroppedDirectories: (items) => droppedDirOpener.open(items),
    // A74 frozen MCPKeyPanel pickPath: native file/folder chooser for a
    // path-kind catalog field — main-owned like dirOpener;
    // TIVANO_TEST_MCP_PICK bypasses the dialog for deterministic E2E
    // exactly like TIVANO_TEST_CODEX_PICK.
    mcpPickPath: async (dirs) => {
      const test = process.env.TIVANO_TEST_MCP_PICK;
      if (test !== undefined) return test === "" ? null : test;
      if (!win || win.isDestroyed() || eng.readOnly) return null;
      const r = await dialog.showOpenDialog(win, {
        title: mainT(eng.snapshot().settings.language, "Choose a path"),
        properties: dirs ? ["openDirectory"] : ["openFile"],
      });
      return r.canceled ? null : (r.filePaths[0] ?? null);
    },
    setWindowChrome: (scheme, sender, mode) => {
      if (!win || win.isDestroyed() || sender !== win.webContents) return;
      if (mode) nativeTheme.themeSource = mode;
      win.setBackgroundColor(windowBackground(scheme));
      if (process.platform !== "darwin") win.setTitleBarOverlay(captionOverlay(scheme));
      if (process.platform === "win32") revealMainWindow?.();
    },
    focusWindow: (opts) => {
      presentMainWindow(opts?.preserveQuickPanel === true);
    },
    quick: {
      show: showQuick,
      hide: hideQuick,
      toggle: toggleQuick,
      isVisible: () => quickWin?.isVisible() ?? false,
      shortcutFailed: () => quickShortcutFailure !== null,
      shortcutFailure: () => quickShortcutFailure,
      setFilePickerOpen: (open) => {
        quickFilePickerOpen = open === true;
      },
      resize: (height) => {
        if (!quickWin || quickWin.isDestroyed()) return;
        const h = Math.max(120, Math.min(760, Math.round(height)));
        const w = quickWin.getSize()[0] ?? 688;
        quickWin.setSize(w, h);
      },
      // Expand carries the text into the main composer's selected thread
      // (frozen quickDraft → full chat handoff).
      expand: (text, attachments, threadId, command, opts) => {
        if (!win || win.isDestroyed()) return;
        presentMainWindow(opts?.keepPanelOpen === true);
        // Must ride engine emit — direct broadcast lacks the rev stamp
        // and the renderer drops unstamped events.
        eng.announceQuickDraft(
          text,
          attachments,
          threadId || command
            ? {
                ...(threadId ? { threadId } : {}),
                ...(command ? { command } : {}),
              }
            : undefined,
        );
        if (opts?.keepPanelOpen !== true) hideQuick();
      },
    },
    codexSetup: {
      state: codexSetupState,
      choose: () => codexSetup.choose(codexShowOpenDialog),
      save: () => codexSetup.save(),
      clear: () => codexSetup.clear(),
    },
    ...(codexAccounts || claudeAccounts
      ? {
          providerAccounts: {
            state: (provider: "codex" | "claude" = "codex") => {
              if (provider === "claude") {
                if (!claudeAccounts) throw new EngineError("Claude accounts are unavailable.");
                return claudeAccounts.snapshot();
              }
              if (!codexAccounts) throw new EngineError("Codex accounts are unavailable.");
              codexAccounts.importCandidates();
              return codexAccounts.snapshot();
            },
            refresh: async (provider: "codex" | "claude" = "codex") => {
              if (provider === "claude") {
                if (!claudeAccounts) throw new EngineError("Claude accounts are unavailable.");
                await claudeAccounts.refreshAll(true);
                return claudeAccounts.snapshot();
              }
              if (!codexAccounts) throw new EngineError("Codex accounts are unavailable.");
              codexAccounts.importCandidates();
              await codexAccounts.refreshAll(true);
              return codexAccounts.snapshot();
            },
            setMode: (mode: "manual" | "automatic", provider: "codex" | "claude" = "codex") => {
              if (provider === "claude") {
                if (!claudeAccounts) throw new EngineError("Claude accounts are unavailable.");
                if (mode !== "manual") throw new EngineError("Claude account switching is manual only.");
                claudeAccounts.setSwitchMode(mode);
                return claudeAccounts.snapshot();
              }
              if (!codexAccounts) throw new EngineError("Codex accounts are unavailable.");
              codexAccounts.setSwitchMode(mode);
              return codexAccounts.snapshot();
            },
            select: (id: string, provider: "codex" | "claude" = "codex") => {
              if (provider === "claude") {
                if (!claudeAccounts) throw new EngineError("Claude accounts are unavailable.");
                claudeAccounts.use(id);
                return claudeAccounts.snapshot();
              }
              if (!codexAccounts) throw new EngineError("Codex accounts are unavailable.");
              codexAccounts.use(id);
              return codexAccounts.snapshot();
            },
            add: async (provider: "codex" | "claude" = "codex") => {
              if (provider === "claude") {
                if (!claudeAccounts) throw new EngineError("Claude accounts are unavailable.");
                const error = await claudeAccounts.addAccount();
                return { error, state: claudeAccounts.snapshot() };
              }
              if (!codexAccounts) throw new EngineError("Codex accounts are unavailable.");
              const error = await codexAccounts.addAccount();
              return { error, state: codexAccounts.snapshot() };
            },
            import: async (ids: string[], provider: "codex" | "claude" = "codex") => {
              if (provider === "claude") {
                if (!claudeAccounts) throw new EngineError("Claude accounts are unavailable.");
                throw new EngineError("Claude accounts are added by signing in with the official Claude CLI.");
              }
              if (!codexAccounts) throw new EngineError("Codex accounts are unavailable.");
              await codexAccounts.importAccounts(ids.map((id) => ({ id })));
              return { state: codexAccounts.snapshot() };
            },
            signIn: async (id: string, provider: "codex" | "claude" = "codex") => {
              if (provider === "claude") {
                if (!claudeAccounts) throw new EngineError("Claude accounts are unavailable.");
                const error = await claudeAccounts.signIn(id);
                return { error, state: claudeAccounts.snapshot() };
              }
              if (!codexAccounts) throw new EngineError("Codex accounts are unavailable.");
              const error = await codexAccounts.signIn(id);
              return { error, state: codexAccounts.snapshot() };
            },
            consumeReset: async (creditId?: string, provider: "codex" | "claude" = "codex") => {
              if (provider === "claude") throw new EngineError("Claude does not expose banked usage resets.");
              if (!codexAccounts) throw new EngineError("Codex accounts are unavailable.");
              const active = codexAccounts.activeAccount();
              if (!active || !codexProviderInstance) throw new EngineError("Codex is unavailable.");
              let outcome;
              try {
                outcome = await codexProviderInstance.consumeResetCreditOneShot(
                  codexAccounts.homeFor(active),
                  creditId,
                );
              } catch (error) {
                return {
                  error: codexAccounts.redactRendererError(error),
                  state: codexAccounts.snapshot(),
                };
              }
              await codexAccounts.refreshAccount(active.id, true);
              return { outcome, state: codexAccounts.snapshot() };
            },
          },
        }
      : {}),
    // F05 draft attachments: the dialog is main-owned; a
    // TIVANO_TEST_ATTACH env value (path-delimited) bypasses it for
    // deterministic E2E exactly like TIVANO_TEST_CODEX_PICK.
    // F05 @-mention index + downloads popover — the same attested Git
    // runner as GitService (Windows: the Job --run helper), the thread's
    // OWN resolved directory, and ids that never expose a path.
    files: (() => {
      const runner =
        gitBoot.runner ??
        makeGitRunner(gitBoot.gitExe || GIT_POSIX_EXECUTABLE);
      const env = gitChildEnv(join(dataRoot, "git-home"), undefined, {
        platform: gitBoot.platform,
        executable: gitBoot.gitExe || GIT_POSIX_EXECUTABLE,
      });
      // Test seam of the TIVANO_MOCK_TICK_MS kind: the e2e shrinks the
      // frozen 60s freshness window so a check can watch the refresh
      // trigger fire; unset means the frozen window applies.
      const indexFreshMs = Number(process.env.TIVANO_FILE_INDEX_FRESH_MS);
      const index = new FileIndexService({
        isRepo: async (dir) => {
          const r = await runner
            .run(["rev-parse", "--is-inside-work-tree"], {
              cwd: dir,
              env,
              timeoutMs: 10_000,
              maxBytes: 64 * 1024,
            })
            .done;
          return r.code === 0 && r.stdout.trim() === "true";
        },
        gitFiles: async (dir) => {
          const r = await runner
            .run(["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
              cwd: dir,
              env,
              timeoutMs: 30_000,
              maxBytes: 8 * 1024 * 1024,
            })
            .done;
          if (r.code !== 0) return [];
          return r.stdout.split("\0").filter((s) => s.length > 0);
        },
        ...(indexFreshMs > 0 ? { freshMs: indexFreshMs } : {}),
      });
      return {
        search: async (threadId: string, query: string, limit?: number) => {
          const dir = eng.threadDirectory(threadId);
          if (dir === null || !(await FileIndexService.existsAsync(dir)))
            return { paths: [] };
          return { paths: await index.search(dir, query, limit) };
        },
        searchProject: async (projectId: string, query: string, limit?: number) => {
          const project = eng.snapshot().projects.find((p) => p.id === projectId);
          const dir = project?.directoryStatus === "available" ? project.directory : undefined;
          if (!dir || !(await FileIndexService.existsAsync(dir))) return { paths: [] };
          return { paths: await index.search(dir, query, limit) };
        },
      };
    })(),
    downloads: (() => {
      // TIVANO_DOWNLOADS_DIR is the deterministic test seam — like
      // TIVANO_TEST_ATTACH it overrides a main-owned folder, never
      // grants a renderer-named path.
      const dir =
        process.env.TIVANO_DOWNLOADS_DIR ??
        (() => {
          try {
            return app.getPath("downloads");
          } catch {
            return null;
          }
        })();
      const service = new DownloadsService(dir);
      return {
        list: () => service.list(),
        resolve: (id: string) => service.resolve(id),
        reveal: async () => {
          const d = service.dir();
          if (d === null) throw new EngineError("no downloads directory on this system");
          if (externalLog) {
            recordExternalOpen(externalLog, { action: "openPath", target: d });
            return;
          }
          const err = await shell.openPath(d);
          if (err) throw new EngineError(err);
        },
      };
    })(),
    attachments: (() => {
      const service = new AttachmentService({
        attachmentsRoot: join(dataRoot, "attachments"),
        showOpenDialog: () => {
          const test = process.env.TIVANO_TEST_ATTACH;
          if (test !== undefined) {
            return Promise.resolve({
              canceled: test === "",
              filePaths: test === "" ? [] : test.split(delimiter).filter(Boolean),
            });
          }
          if (!win || win.isDestroyed())
            return Promise.resolve({ canceled: true, filePaths: [] });
          return dialog.showOpenDialog(win, {
            title: mainT(eng.snapshot().settings.language, "Attach"),
            properties: ["openFile", "multiSelections"],
          });
        },
        add: (threadId, files) => eng.addAttachments(threadId, files),
        remove: (threadId, id) => eng.removeAttachment(threadId, id),
        resolve: (threadId, id) => eng.attachmentDescriptor(threadId, id),
      });
      return {
        pick: (threadId: string) => service.pick(threadId),
        addBlobs: (threadId: string, files: { name: string; data: Uint8Array }[]) =>
          service.addBlobs(threadId, files),
        addPaths: (threadId: string, paths: string[]) =>
          service.addPaths(threadId, paths),
        read: (threadId: string, id: string) => service.read(threadId, id),
        remove: (threadId: string, id: string) => service.remove(threadId, id),
      };
    })(),
    // F26 wallpaper library: one user-picked picture under the app data
    // root. The chooser is main-owned — TIVANO_TEST_WALLPAPER bypasses
    // the OS dialog for deterministic E2E (a path only main ever sees;
    // the persisted slot stays a generated basename).
    wallpaper: new WallpaperService(join(dataRoot, "wallpaper-store"), () => {
      const test = process.env.TIVANO_TEST_WALLPAPER;
      if (test !== undefined)
        return Promise.resolve(test === "" ? null : test);
      if (!win || win.isDestroyed()) return Promise.resolve(null);
      return dialog
        .showOpenDialog(win, {
          title: mainT(eng.snapshot().settings.language, "Choose picture"),
          properties: ["openFile"],
          filters: [
            {
              name: mainT(eng.snapshot().settings.language, "Images"),
              extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp"],
            },
          ],
        })
        .then((r) => (r.canceled || !r.filePaths[0] ? null : r.filePaths[0]));
    }),
    // Auto-register an isolated workspace for each new project ONLY when
    // a process provider (synthetic stdio or codex) and a workspace root
    // are both configured.
    ...(provider.descriptor.mode !== "mock" && workspaceRoot
      ? {
          onProjectCreated: (id: string) => {
            // Main-created directory: exclusive marker + persisted grant,
            // committed only after both provably succeeded.
            const dir = mkdtempSync(join(workspaceRoot, "proj-"));
            paths.registerManaged(id, dir);
          },
        }
      : {}),
  });

  win.webContents.once("did-finish-load", () => {
    startPostWindowServices();
  });
  void win.loadFile(indexFile);
  // P2-74: read CHANGELOG.md + token ledger off the pre-window path, and
  // start background services after first load (with a fallback if load delays).
  void eng.startDeferredReads(join(app.getAppPath(), "CHANGELOG.md")).catch(() => {});
  const postWindowFallback = setTimeout(startPostWindowServices, 150);
  postWindowFallback.unref?.();
  win.on("closed", () => {
    clearTimeout(postWindowFallback);
    // The quick panel is a hidden persistent auxiliary window. Once the
    // single main window really closes, it must not keep the process alive.
    if (quickWin && !quickWin.isDestroyed()) quickWin.destroy();
    win = null;
    revealMainWindow = null;
  });

  // preventDefault FIRST — the async teardown runs while the window stays
  // alive; on success finishQuit() re-issues the close exactly once.
  win.on("close", (e) => {
    if (!coordinator.allowQuit) {
      e.preventDefault();
      coordinator.requestClose();
    }
  });
}).catch((error) => {
  console.error("provider bootstrap failed", error);
  dialog.showErrorBox("Tivano Windows (Dev)", `Could not initialize the application:\n${String(error?.message ?? error)}`);
  coordinator.requestClose();
});

app.on("window-all-closed", () => {
  app.quit();
});
