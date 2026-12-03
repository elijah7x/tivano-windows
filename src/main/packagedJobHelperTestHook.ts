// Tivano Windows — derived from Tivano (AGPL-3.0), modified 2026-12-03.
// Droppy Code by Jordy Spruit (Droppy), https://getdroppycode.app
//
// Explicit E2E-only packaged job-helper location hook. The hook never
// bypasses attestation: it only substitutes a synthetic packaged layout
// (app.asar manifest + resources/job-helper exe) for the fixed packaged
// locations in an unpackaged Windows test process. The same manifest,
// size, hash, containment and --version probe checks still decide support.
//
// Gating is deliberately narrow — ALL required:
//   1. win32 unpackaged build — packaged apps always use real resources
//   2. TIVANO_TEST_PACKAGED_JOB_HELPER_ROOT=<absolute path under temp>
//   3. dataRoot under the same OS temp root — the isolated E2E identity
// A renderer cannot enable it (env is main-side) and cannot choose the
// helper path (the layout comes from the launch env, never IPC).

import { tmpdir } from "node:os";
import { win32 } from "node:path";

export interface PackagedJobHelperTestLayout {
  root: string;
  appPath: string;
  resourcesPath: string;
}

/** Resolve the synthetic packaged layout, or null when the hook must not arm. */
export function packagedJobHelperTestLayout(
  env: NodeJS.ProcessEnv,
  opts: {
    packaged: boolean;
    platform: NodeJS.Platform;
    dataRoot: string;
    /** Test seam for cross-platform unit tests; production callers use tmpdir(). */
    tempRoot?: string;
  },
): PackagedJobHelperTestLayout | null {
  if (opts.packaged || opts.platform !== "win32") return null;
  const configured = env.TIVANO_TEST_PACKAGED_JOB_HELPER_ROOT;
  if (typeof configured !== "string" || configured.trim() === "") return null;
  if (!win32.isAbsolute(configured)) return null;

  const temp = win32.resolve(opts.tempRoot ?? tmpdir());
  const tempPrefix = (temp + win32.sep).toLowerCase();
  const dataPrefix = (win32.resolve(opts.dataRoot) + win32.sep).toLowerCase();
  if (!dataPrefix.startsWith(tempPrefix)) return null;

  const root = win32.resolve(configured);
  const rootPrefix = (root + win32.sep).toLowerCase();
  if (!rootPrefix.startsWith(tempPrefix)) return null;

  return {
    root,
    appPath: win32.join(root, "app.asar"),
    resourcesPath: win32.join(root, "resources"),
  };
}
