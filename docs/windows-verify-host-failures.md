# Windows `verify` host failure set

This page is the agent-characterized catalog of unit-test failures repeatedly
observed when the Windows gate runs the full Vitest suite on `main` under an
isolated standard account. It is comparison data for Windows verification
claims, not a maintainer-confirmed baseline and not evidence that the product
behavior is correct.

Observed snapshot: `main` commit `d07ff0d0a8a12500136f0e82e396823035bd1c85`,
2026-12-03, full unit step 2082 passed / 44 failed / 127 skipped. Counts drift
when tests are added, renamed, fixed or retired, so exact test names and failure
signatures matter more than the total.

## Required wording in PR verification

When a PR body reports a failing full-suite count from a Windows host, it must
use one of these forms:

- cite this page and account for every failure by exact test name and failure
  signature; or
- state clearly that the count is agent-characterized and was not checked
  against this page.

A listed test is covered only when the same test fails with the same signature.
A failure outside this list, a listed test with a different assertion or error,
and any test that fails on the PR while passing on its base commit are real
signals. Never use this page to excuse a new failure merely because its file or
category appears here.

## Category 1 — symlink creation denied: 26 tests

The isolated standard account cannot create symlinks without the Windows
symlink privilege or Developer Mode. Every test in this category fails before
its assertion with `Error: EPERM: operation not permitted, symlink` while
creating the fixture.

### `tests/checkpoint-ledger.test.ts` — 4

- `lead probes: root and leaf confinement refuses a symlinked ledger root — nothing is written outside it`
- `lead probes: root and leaf confinement refuses a symlinked ledger FILE`
- `lead probes: root and leaf confinement refuses a symlinked ANCESTOR between anchor and root — nothing written outside`
- `lead probes: root and leaf confinement an ancestor REPLACED after pinning refuses`

### `tests/checkpoint-store-safety.test.ts` — 3

- `checkpoint store physical ownership a reopened store refuses a symlinked manifest directory`
- `checkpoint store physical ownership a reopened store refuses a symlinked blob hash directory`
- `checkpoint store physical ownership issued scratch cannot be replaced by a symlink before writing`

### `tests/codexAppServerProvider.test.ts` — 1

- `lead takeover regressions CODEX_HOME refuses a symlink outside the application data root`

### `tests/codexRuntimeConfig.test.ts` — 3

- `resolveCodexHome refuses a codex-home symlink pointing outside the data root`
- `resolveCodexHome refuses a config.toml that is a link to an external file`
- `resolveCodexHome refuses a tmp entry that is a link`

### `tests/evidence-dir.test.ts` — 1

- `resolveEvidenceDir rejects a symlinked explicit directory that resolves into the source`

### `tests/gitExec.test.ts` — 1

- `Git environment fails closed rejects a link config mask without altering it`

### `tests/openDirectory.test.ts` — 2

- `main-owned directory chooser a chooser path that is a symlink is refused, not followed`
- `restart restoration and unavailable bindings a retargeted path is never broadened: symlink at the recorded path fails restore`

### `tests/packaging.test.ts` — 2

- `resolveOutputDir refuses a symlink that points into the source tree`
- `hashing & source binding hashArtifacts marks dirs kind=directory, skips symlinks`

### `tests/projectRuntimePaths.test.ts` — 3

- `ProjectRuntimePaths refuses relative paths, NULs, files and symlinks`
- `ProjectRuntimePaths REALLY replacing the directory with a symlink is refused at spawn-verify`
- `ProjectRuntimePaths persistence + restart restore restore revalidates: a dir replaced by an external symlink is refused`

### `tests/providerProcessLifecycle.test.ts` — 1

- `probeProcessTreeSupport win32 with a symlink helper is refused (physical file required)`

### `tests/store.test.ts` — 5

- `Store refuses a symlinked store file`
- `Store refuses a dangling store link without replacing it`
- `Store rejects a symlinked data root`
- `platform containment semantics physical containment: intermediate symlink escapes are refused`
- `platform containment semantics physical containment: a dangling final link is refused`

## Category 2 — POSIX shell, path, PID and signal assumptions: 9 tests

These tests create POSIX shell stubs, expect POSIX paths or POSIX process
semantics, or expect signal names that Windows does not expose in the same way.
Their observed signatures are assertion mismatches, not symlink `EPERM` errors.

### `tests/attachments.test.ts` — 1

- `F05 AttachmentService weird basenames never escape the library root` — `TypeError: Cannot read properties of undefined (reading 'startsWith')`; the fixture name is not a valid Windows filename, so the setup does not produce the expected attachment.

### `tests/forgeProbe.test.ts` — 3

- `forge CLI detection (F13 bounded slice) reports found + version for a CLI on PATH` — assertion `expected false to be true`; the fixture writes executable POSIX shell scripts without Windows executable extensions.
- `forge CLI detection (F13 bounded slice) a CLI answering with a non-zero exit still counts as present` — assertion `expected false to be true`; same shell-stub host limitation.
- `forge CLI detection (F13 bounded slice) a hanging CLI is bounded by the probe timeout` — assertion `expected false to be true`; the fixture invokes `/bin/sleep`, which is POSIX-specific.

### `tests/gitExec.test.ts` — 3

- `makeGitRunner — real children retains at most the byte cap while a TERM-ignoring child floods` — assertion observes `SIGTERM` where the test expects `SIGKILL`.
- `makeGitRunner — real children repeated cancel never postpones the SIGKILL escalation` — assertion observes `SIGTERM` where the test expects `SIGKILL`.
- `makeGitRunner — real children gitChildEnv never leaks inherited Git/host configuration` — assertion observes the sanitized Windows `PATH` where the test expects the fixed POSIX `PATH` list.

### `tests/openDirectory.test.ts` — 1

- `main-owned directory chooser opens a real folder: canonical path, basename name, durable grant` — assertion compares a Windows canonical path with a POSIX-style basename split.

### `tests/store.test.ts` — 1

- `lock ownership refuses a lock owned by an EPERM/alive process` — assertion `expected [Function] to throw an error`; PID 1 does not have the POSIX ownership/liveness meaning assumed by the test on Windows.

## Category 3 — real-child pipe, process-tree and deadline behavior: 6 tests

These tests exercise real child processes, inherited pipes, pipe backpressure
or deadline evidence. Windows pipe close ownership and process-tree timing do
not match the POSIX-oriented expectations exactly, and the timing-sensitive
cases can also be exposed under load.

### `tests/packaging.test.ts` — 1

- `runBounded (lead probes) returns after parent exit even when a descendant holds inherited pipes (lead probe)` — assertion `expected true to be false` for close observation while a descendant keeps the inherited pipe open.

### `tests/stdioTransport.test.ts` — 4

- `StdioTransport with the real fixture child round-trips handshake + stream and confirms a clean close` — assertion `expected undefined to be type of 'number'`; the real fixture child is launched with a POSIX-only working directory in this unit test.
- `StdioTransport with the real fixture child reports kill() as not-proof — a close event is required` — assertion `expected 0 to be greater than or equal to 1`; no child exit is observed after the same failed launch.
- `StdioTransport scripted child boundaries a frame split mid-wire still lands intact over a real pipe` — `Test timed out in 5000ms` while waiting for the real pipe interaction.
- `StdioTransport scripted child boundaries real pipe backpressure: paused stdin → write=false → drain → all delivered` — `waitFor timed out` while waiting for real pipe backpressure.

### `tests/windows/harness-control.test.ts` — 1

- `lead regressions: result and deadline evidence cannot pass after its deadline when exit preceded stdio close` — assertion `expected true to be false` for the deadline/close-evidence race.

## Category 4 — isolated standard-account checkout and command-line limits: 2 tests

These failures come from the isolated Windows gate environment rather than from
product input data.

### `tests/packaging.test.ts` — 1

- `hashing & source binding enumerateSourceInput binds this repo via git inventory` — `git rev-parse HEAD` fails because Git marks the isolated checkout as dubious ownership for the standard account.

### `tests/store.test.ts` — 1

- `lock ownership exactly one of several real processes wins the lock` — `spawn ENAMETOOLONG`; embedding the bundled store implementation in a child-process command line exceeds the Windows command-line limit in the isolated run.

## Observed residual outside the host-noise categories: 1 test

The current snapshot also contains the exact failure below. It is listed only
so a full-suite count can be reconciled test-by-test. It is **not** classified
as host noise, and a fix or a changed signature should be treated as a real
change in behavior.

### `tests/terminalService.test.ts` — 1

- `TerminalService — startup failure and incarnation fencing startup failure (host launch throws) lands in error state` — assertion `expected undefined to be truthy` while checking that `create` still returns a terminal record after the host launch throws.

## Using the catalog

1. Compare the PR run with its own base run. The gate's primary regression
   signal is still a test that fails on the PR while passing on the base.
2. Match exact test names and exact signatures. Do not match only by file,
   describe block, or broad category.
3. If a test in this catalog is fixed, remove or move its entry in the same
   documentation update that records the new Windows-host snapshot; do not
   leave stale entries as a blanket excuse.
4. If a catalogued test fails differently, a new test fails, or a missing test
   changes the count, treat that as a real signal until a Windows maintainer
   records a revised baseline.
