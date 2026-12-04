// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-05.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
// Shared E2E helper: build the real Windows job helper from this source
// tree and arrange it in the synthetic packaged layout consumed by the
// explicit main-process test hook (TIVANO_TEST_PACKAGED_JOB_HELPER_ROOT).
// The app still performs the normal manifest/hash/containment/version
// attestation before its git/checkpoint services may use the helper's
// --run mode — this hook substitutes the LAYOUT, never the attestation.
// Windows-only: callers gate on process.platform === "win32".

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(SCRIPT_DIR, "..");
const HELPER_BUILD_SCRIPT = join(ROOT, "scripts", "build-job-helper.ps1");

// Build the helper into a fresh external directory and stage the synthetic
// packaged tree (app.asar manifest + resources/job-helper exe). Both
// directories are caller-owned temp dirs — remove them once the instance
// that consumed them has exited.
export function buildPackagedHelperTestLayout() {
  const buildDir = mkdtempSync(join(tmpdir(), "tivano-helper-build-"));
  const layoutRoot = mkdtempSync(join(tmpdir(), "tivano-helper-layout-"));
  try {
    // A developer shell may inherit a PowerShell 7 module directory ahead of
    // the Windows PowerShell 5.1 modules. Windows PowerShell then resolves an
    // incompatible Microsoft.PowerShell.Utility copy and loses Get-FileHash.
    // Give this build child the deterministic 5.1 module order instead.
    const psEnv = { ...process.env };
    for (const key of Object.keys(psEnv)) {
      if (key.toLowerCase() === "psmodulepath") delete psEnv[key];
    }
    const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
    psEnv.PSModulePath = [
      `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\Modules`,
      ...(process.env.USERPROFILE
        ? [`${process.env.USERPROFILE}\\Documents\\WindowsPowerShell\\Modules`]
        : []),
      "C:\\Program Files\\WindowsPowerShell\\Modules",
    ].join(";");
    execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        HELPER_BUILD_SCRIPT,
        "-OutDir",
        buildDir,
      ],
      {
        cwd: ROOT,
        env: psEnv,
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 10 * 60_000,
      },
    );
    const builtExe = join(buildDir, "tivano-job-helper.exe");
    const versionDoc = JSON.parse(
      execFileSync(builtExe, ["--version"], {
        encoding: "utf8",
        timeout: 15_000,
        maxBuffer: 64 * 1024,
      }).trim(),
    );
    if (
      versionDoc.helper !== "tivano-job-helper" ||
      typeof versionDoc.version !== "string" ||
      versionDoc.spec !== 1 ||
      versionDoc.diagnosticOnly !== true ||
      versionDoc.runExitBase !== 1024 ||
      versionDoc.runExitMax !== 255
    ) {
      throw new Error("freshly built job-helper did not report the required --run contract");
    }

    const asarDist = join(layoutRoot, "app.asar", "dist");
    const resourceDir = join(layoutRoot, "resources", "job-helper");
    mkdirSync(asarDist, { recursive: true });
    mkdirSync(resourceDir, { recursive: true });
    const stagedExe = join(resourceDir, "tivano-job-helper.exe");
    copyFileSync(builtExe, stagedExe);
    const exeBytes = readFileSync(stagedExe);
    const manifest = {
      schema: "tivano-windows-job-helper-manifest/1",
      file: "tivano-job-helper.exe",
      bytes: statSync(stagedExe).size,
      sha256: createHash("sha256").update(exeBytes).digest("hex"),
      helperVersion: versionDoc.version,
      specVersion: versionDoc.spec,
    };
    writeFileSync(join(asarDist, "job-helper-manifest.json"), JSON.stringify(manifest));
    return { buildDir, layoutRoot };
  } catch (error) {
    rmSync(buildDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    rmSync(layoutRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    throw error;
  }
}
