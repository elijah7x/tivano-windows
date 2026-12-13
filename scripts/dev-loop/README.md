# Automated development loop

A Windows 11 test machine runs `elijah7x/tivano-windows`'s `nyx-auto` issue backlog unattended in a single long-running Devin Desktop chat (**Autopilot**, following `scripts/dev-loop/autopilot.md` or `scripts/dev-loop/solo-v3.md`), watched and kept up to date by `Start-DevinAutopilot.ps1`.

Everything produced by the loop is **agent self-tested**, not maintainer acceptance. It never approves or requests changes, never touches pull requests outside its own `nyx/` branches, never force-pushes, and **never** runs `git merge --allow-unrelated-histories` or pushes pre-squash commit history back to `origin`.

## Autonomous policy (no human waits)

The owner does **not** participate during development, review, or audit, and enters only when a packaged build is ready for hands-on testing:

- **No human pauses or escalations:** the loop never stops to ask questions, wait for confirmation, consult a person, or wait on manual audit overrides. Only creating `<Root>\state\STOP` stops it.
- **Automatic arbitration & non-blocking audit waits:** `nyx/audit` disputes are arbitrated automatically by the independent auditor (which never asks a person to intervene). While a PR's `nyx/audit` status is `pending` or `arbitration pending`, autopilot records it in `progress.json` (`awaitingAudit`) and works on another issue instead of idling.
- **Daily merge cap auto-resume:** when the cap of 150 merges per local calendar day is reached, autopilot sleeps in 5-minute intervals (checking `STOP`) until the next local calendar day and resumes automatically.
- **Queue priority:** during reconciliation, SWE2 closes any zombie `nyx/(?:h-)?<n>-*` PR whose linked issue `#<n>` already carries the `parked` label (`"Closing zombie PR because #<n> is labelled parked."`) and deletes its remote branch, then drains all actionable open `nyx/` PRs first (`MERGEABLE` PRs smallest diff first, gating before merging `origin/main` when `<= 25` behind; then `CONFLICTING`, unrelated-history, and non-permanent parked PRs smallest diff first). Only when zero actionable open PRs remain across the entire repo does SWE2 claim a new open eligible `nyx-auto` issue (skipping permanently `parked` ones) in strict order:
  1. `audit-followup` issues (and `build-break` issues opened by the milestone), lowest number first;
  2. reopened issues (`state_reason == "reopened"`), lowest number first;
  3. remaining parity issues.

## Model roles

| Role | Model | Responsibility |
| --- | --- | --- |
| Implementer (Devin lane) | Devin (`SWE-2.1 Max` / `swe-2-1-max`) | Owns eligible open `nyx/(?:h-)?<n>-*` PRs whose issue `#<n>` is open and labelled `nyx-auto` without `parked` (adopting `nyx/h-*` and `lane-hydrogen` PRs under `C:\tivano\dev-loop\hydrogen\claims\issue-<n>.lock` when `C:\tivano\dev-loop\hydrogen\STOP` exists, and skipping them while Hydrogen is active), drains all actionable `MERGEABLE` then `CONFLICTING`/unrelated-history/parked PRs before claiming any new `nyx-auto` issue (with `lane-devin`), checks out and pushes directly to each PR's existing `headRefName` (never opening duplicate PRs, and recreating pre-squash unrelated-history branches cleanly on `origin/main`), runs `npm run verify` and `Invoke-PrePrSelfCheck.ps1 -RunChecks`, and performs all implementation and fix rounds itself—up to 3 fix commits per PR head lineage for gate failures, verify failures, or `nyx/audit` blocking findings—without ever calling `Invoke-NeonFix.ps1` (never runs `gh pr merge`; the watchdog is the only merger). |
| Implementer (Hydrogen lane, optional) | Gemini 4 Hydrogen (`agy`) | Optional parallel lane via `Start-HydrogenWorker.ps1` and `hydrogen.md` (paused when `<Root>\hydrogen\STOP` exists). When active, claims non-`audit-followup` `nyx-auto` issues from the highest issue number down with `lane-hydrogen` on `nyx/h-<n>-<slug>` branches. When paused via `hydrogen\STOP`, SWE2 adopts and finishes open `nyx/h-*` and `lane-hydrogen` PRs under `hydrogen\claims\issue-<n>.lock` (never runs `gh pr merge`; the watchdog is the only merger). |
| Quality gate: primary auditor | Gemini 4 Neon (`agy`) | Dedicated solely to independent `nyx/audit` auditing (never called by SWE-2.1 Max as an escalation fixer; never commits or pushes). |
| Quality gate: second reviewer (disabled by default) | GLM-5.4 | Disabled by default in both `nyx/audit` and `Invoke-AutopilotGate.ps1` (opt-in via `-EnableGlm`). When explicitly enabled on the gate, serves only as a read-only second reviewer and never edits code or fixes. |
| Final arbiter | Claude Opus | Settles post-rebuttal `nyx/audit` disputes inside the independent auditor. |

Implementers run `Invoke-PrePrSelfCheck.ps1` (the trusted copy under `C:\tivano\audit\tool`) before every push: it checks conflicts with `origin/main`, guarded paths (including `docs/parity.md`), dependency changes, PR-body `Parity:` lines (never `done` or `deferred`, instead of editing `docs/parity.md` directly), missing zh-Hans strings, license headers, attribution, `Closes #<n>` and stray files, and with `-RunChecks` runs typecheck and the changed test files. It never changes the worktree; exit 0 means no `FAIL`, 1 means at least one `FAIL`, 2 means bad parameters.

The watchdog remains the only merger. SWE-2.1 Max (Devin) is the primary implementer owning the eligible `nyx/` PR backlog and performs all implementation and fix rounds itself (up to 3 fix commits per PR head lineage; never calls `Invoke-NeonFix.ps1`; Hydrogen is optional and paused via `hydrogen\STOP`); Gemini 4 Neon is dedicated solely to independent `nyx/audit` auditing; GLM-5.4 is disabled by default in gate and audit; Claude Opus is the final arbiter for `nyx/audit` disputes.

## Hydrogen lane

An optional second implementer lane powered by **Gemini 4 Hydrogen** via the Antigravity CLI (`Start-HydrogenWorker.ps1`, prompt `hydrogen.md`, scheduled task `\TivanoDevLoop\hydrogen` registered by `Register-HydrogenTask.ps1`) can work `nyx-auto` issues in parallel with Devin:

- **Paused via stop file:** when `C:\tivano\dev-loop\hydrogen\STOP` exists, the Hydrogen worker pauses cleanly without unregistering its task.
- **SWE2 adopts `nyx/h-` PRs when paused:** when `C:\tivano\dev-loop\hydrogen\STOP` exists, SWE2 adopts eligible open `nyx/h-<issue>-<slug>` and `lane-hydrogen` PRs (coordinating via `C:\tivano\dev-loop\hydrogen\claims\issue-<issue>.lock` so any surviving worker PID or `cloud` lock is respected), checking out and pushing directly to each PR's existing `headRefName` and draining all actionable PRs before claiming new issues. When Hydrogen is active (`hydrogen\STOP` absent), Hydrogen claims non-`audit-followup` `nyx-auto` issues from the highest issue number down with `lane-hydrogen` on `nyx/h-<issue>-<slug>` branches and SWE2 skips `nyx/h-*` and `lane-hydrogen` work.
- **Merging:** the watchdog remains the only merger once both the gate and `nyx/audit` pass on the exact head SHA.

## Cloud lane

An optional Devin Cloud lane driven by `Start-DevinAutopilot.ps1` runs selected issues off-box and hands the resulting branch to the local lane for Windows finishing and gating:

- **Steady-state open-PR WIP cap:** `-CloudMaxOpenPrs` defaults to `6` (`0` requires zero open eligible `nyx/` PRs); new cloud runs launch while active open eligible `nyx/` PRs are below the cap and defer once the count reaches the limit.
- **Weekly cap and selection:** `-CloudWeeklyCap` defaults to `4` runs per week (`0` disables the cloud lane). Issues are chosen by the owner or the lead with label `lane-cloud`; local lanes skip claiming `lane-cloud` issues until handoff.
- **Branch-only push and watchdog handoff:** while a cloud run works on issue `<n>`, it holds `<HydrogenLaneRoot>\claims\issue-<n>.lock` with `laneId` `cloud` and pushes only branch `nyx/<n>-cloud-<slug>`. The watchdog then opens the PR as the owner, leaves `lane-cloud` on the issue, hands it off (`lane-devin` directly whenever Hydrogen is paused via `<HydrogenLaneRoot>\STOP`, replacing any prior `lane-hydrogen` label on retry), and deletes the claim lock.
- **Local Windows finish:** SWE2 finishes open `nyx/<n>-cloud-*` PRs on Windows (whether labelled `lane-devin` or `lane-hydrogen`) as part of the unified PR backlog—completing the PR body if needed, running `Invoke-PrePrSelfCheck.ps1 -RunChecks`, fixing Windows failures, pushing to `headRefName`, and running `Invoke-AutopilotGate.ps1`.
- **State files:** `<Root>\autopilot\cloud-state.json` and `<Root>\autopilot\cloud-runs\`.

## Parking and revisits

Stuck work never blocks the queue or waits for a person:

1. **Park and move on:** if the independent auditor's newest comment is `## Nyx audit - <sha7> - PARKED` for the PR's current head (the `audit-parked` label alone can be stale and is removed before each new push), or an issue still fails its own gate or `nyx/audit` after up to 3 SWE-2.1 Max fix commits on that head lineage with no valid rebuttal (or 3 identical `npm run verify` failures, or the gate stays unavailable), autopilot leaves the PR open while `attempt < 2`, records `{issue, pr, reason, attempt}` in `<Root>\autopilot\parked.json`, and moves on to the next unit of work.
2. **Rework before new issues (at most twice) and pre-squash recreation:** `CONFLICTING`, unrelated-history, and non-permanent parked open `nyx/` PRs (including `nyx/h-*`) in `parked.json` are reworked immediately after actionable `MERGEABLE` open `nyx/` PRs and before claiming any new `nyx-auto` issue, ordered smallest diff (`additions + deletions`) first. Before merging `origin/main` into an existing branch, SWE2 checks `git merge-base origin/main origin/<headRefName>` (**NEVER** running `git merge --allow-unrelated-histories` and never pushing pre-squash commit history back to `origin`): if `exitCode != 0`, SWE2 inspects the patch (`gh pr diff <oldPr>` / `git show`), closes `<oldPr>` (`"Closing pre-squash branch to recreate #<n> cleanly on current main."`), deletes its old remote branch (`git push origin --delete <headRefName>`), creates a fresh branch `nyx/<n>-<slug>-r<k>` from current `origin/main`, ports/applies the change cleanly, runs `Invoke-PrePrSelfCheck.ps1 -RunChecks`, opens the replacement PR, updates `parked.json` if present, and runs `Invoke-AutopilotGate.ps1`. When `merge-base` succeeds, if `rework < 1`, changed lines under `src/` `<= 600`, and `git merge origin/main` resolves cleanly, SWE2 reworks in place on `headRefName`; otherwise it closes the old PR with a one-line comment, branches fresh (`nyx/<n>-<slug>-r<k>`) from current `origin/main` as a focused slice (implementing directly without calling `Invoke-NeonFix.ps1`), opens a new PR, and updates `parked.json`.
3. **Permanent park (close PR, no zombie PRs):** if the second revisit attempt also fails (`status == 'permanent'` / `attempt >= 2`), or an issue cannot be implemented without modifying a guarded path or `package.json` dependencies, autopilot labels the issue `parked`, closes its open PR with `"Closing PR because #<n> is parked; the issue stays open with the parked label."` and deletes its remote `nyx/` branch, records the one-line reason in `parked.json`, and skips the issue for good. During backlog reconciliation, any open `nyx/(?:h-)?<n>-*` zombie PR whose linked issue `#<n>` already carries the `parked` label is closed with `"Closing zombie PR because #<n> is labelled parked."` and its remote `nyx/` branch deleted.

## Hands-on testing milestone and continuous polling

Once no open `nyx-auto` issue remains outside permanently `parked` ones (and `origin/main` has commits newer than the last hands-on build):

1. **Verify `main`:** in a clean detached worktree of `origin/main`, autopilot runs `npm run build`, `npm run typecheck`, and `node .\node_modules\vitest\vitest.mjs run --maxWorkers=2` (pre-existing documented baseline unit failures are allowed).
2. **Package and smoke-test:** autopilot runs `npm run package:windows -- --output <fresh external dir>` followed by `npm run smoke:packaged -- --exe <unpacked exe> --evidence <fresh external dir>` (under `<Root>\autopilot\builds\<tag>\`, never inside the worktree) and stops leftover processes afterward.
3. **Fix breakage via normal PRs:** if build, typecheck, unit tests, packaging, or packaged smoke fails, autopilot opens an issue labelled `nyx-auto` and `build-break`, works it through the normal branch -> verify -> PR -> gate -> `nyx/audit` -> merge flow, and re-runs the milestone.
4. **Publish prerelease and hands-on issue:** once `smoke:packaged` passes, autopilot uploads the unsigned per-user NSIS installer (`Tivano-Windows-Dev-<version>-x64-setup.exe`) as a GitHub Release asset via `gh release create v<version>-nyx.<n> <installer> --prerelease`, and opens **one** issue titled `Ready for hands-on testing: <version>` assigned to `elijah7x` and labelled `hands-on`. Its body includes:
   - install steps for the prerelease installer;
   - what changed since the last hands-on build (merged PR titles);
   - permanently `parked` items with one-line reasons;
   - known untested areas (`real provider`, `install/update`, and `desktop interaction`).
5. **Single open hands-on issue:** autopilot never opens a second `hands-on` issue while one is still open; when new work merges, it builds a new prerelease and updates the existing open `hands-on` issue instead.
6. **30-minute polling loop:** after publishing, autopilot polls every 30 minutes (checking `STOP` every 5 minutes) for new or reopened `nyx-auto` issues. Owner feedback arrives as `nyx-auto` issues, which the loop picks up automatically, merges, and rolls into the next hands-on build.

## Labels

| Label | Meaning |
| --- | --- |
| `nyx-auto` (`-Label`) | Marks an open issue for the autonomous loop to pick up. |
| `lane-cloud` | Chosen by the owner or the lead for the Devin Cloud lane; skipped by every other lane until the watchdog opens the PR and hands it to `lane-devin` or `lane-hydrogen`. |
| `audit-followup` | Post-merge audit finding; worked ahead of reopened and remaining parity issues. |
| `build-break` | Opened by the milestone when `main` build, packaging, or packaged smoke fails; worked through the normal PR path. |
| `audit-parked` | Set by the independent auditor on a PR it cannot pass; triggers parking in `parked.json`. |
| `parked` | Set on an issue after two failed revisit attempts (or a guarded-path/dependency impossibility); its open PR is closed and remote branch deleted, and the issue is skipped for good and listed in the hands-on issue. |
| `hands-on` | Single open milestone issue assigned to `elijah7x` pointing to the latest smoke-tested installer prerelease. |

## Autopilot components

### Gate script (`Invoke-AutopilotGate.ps1`)

The autopilot chat runs the isolated reviewer through `scripts/dev-loop/Invoke-AutopilotGate.ps1`:

```
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\dev-loop\Invoke-AutopilotGate.ps1 `
  -PrNumber 12 -ReviewRoot C:\tivano\pr-review -ReviewCheckout C:\tivano\pr-review\clone `
  -StandardCredentialFile C:\tivano\private\standard-account.json
```

- Reads the PR head SHA with `gh`, runs `scripts/pr-review/Invoke-PrReview.ps1` with `-Force` and comment posting enabled, and waits up to `-ReviewTimeoutMin` (default `240` minutes).
- `-MaxBehindMain` defaults to `25`: a `MERGEABLE` PR up to 25 commits behind `origin/main` can be gated directly on its current `headRefOid` without forcing a merge commit that would invalidate a passing or pending `nyx/audit`.
- If another review holds the reviewer lock, waits 60 seconds and retries up to 10 times.
- Evaluates `gate.json` (`install`, `build`, `typecheck`, unit diff vs base, e2e vs base, reviewer verdict `merge` with empty `blocking`, `reviewOk` and `posted`, PR open on same head SHA without conflicts) and writes logs and failure lists under `<Root>\autopilot\gate\pr-<n>-<timestamp>\` (`-Root` defaults to `C:\tivano\dev-loop`).
- Prints one compact JSON line to stdout (`{"pr":n,"headSha":"...","verdict":"pass|fail|unavailable","failures":["..."],"gatePath":"...","glm":{"status":"ok|unavailable|skipped","verdict":"pass|changes","blocking":<count>,"runDir":"..."},"notes":[...]}`) and exits `0` on `pass`, `1` on `fail`, or `2` on `unavailable`.
- Never merges, labels, or comments itself beyond the review comments from `Invoke-PrReview.ps1` (and `Invoke-GlmReview.ps1` when `-EnableGlm` is passed).

### GLM-5.4 second reviewer (disabled by default)

- **Opt-in only (`-EnableGlm`):** `Invoke-AutopilotGate.ps1` skips GLM-5.4 by default (`glm.status` is `"skipped"`), running only the isolated Devin PR reviewer. Pass `-EnableGlm` to opt in to running `scripts/dev-loop/Invoke-GlmReview.ps1` (GLM-5.4) as an independent read-only second reviewer on the same PR head (posting its own PR comment; blocking items appear in `failures` prefixed with `GLM-5.4: `, non-blocking/out-of-scope/style-only items are advisory, `unavailable` never blocks by itself, and a GLM failure falls back once to Gemini 4 Neon prefixed `Gemini 4 Neon (fallback): `).
- **Credentials and isolation:** when enabled, GLM-5.4 runs through the ZCode CLI with an isolated `ZCODE_DATA_BASE_DIR` (`C:\tivano\zcode\home`) whose `provider_config` holds a BigModel Coding Plan API key. That directory sits outside the repository (never committed) and must be readable only by the runner account.
- **Disabled in audit and never edits code:** GLM-5.4 is also disabled by default in `nyx/audit` (Gemini 4 Neon is dedicated solely to independent `nyx/audit` auditing), never edits repository files or commits, and is never called for consults; SWE-2.1 Max performs all fix rounds directly (up to 3 fix commits per PR head lineage) and never calls `Invoke-NeonFix.ps1`.

### Multi-round fixes (SWE-2.1 Max; no NeonFix escalation)

SWE-2.1 Max (`swe-2-1-max`) handles all implementation and fix rounds itself—up to **3 fix commits per PR head lineage** (tracked by branch name in `progress.json` `fixRounds`, shared across gate failures, verify failures, and `nyx/audit` blocking findings)—and **never** invokes `Invoke-NeonFix.ps1`.

- **Why:** keeping follow-up fixes inside SWE-2.1 Max ensures straightforward second-round fixes (such as a missing `zh-Hans` translation string or selector update) are resolved directly instead of failing on NeonFix availability and parking early, while leaving **Gemini 4 Neon** dedicated solely to independent `nyx/audit` auditing.
- **Fallback after 3 fix commits:** if blocking findings survive 3 fix commits on a PR head lineage (or the same `npm run verify` test fails 3 times in a row), autopilot posts an evidence-backed `Audit rebuttal:` if concrete evidence disproves a `nyx/audit` finding, or parks the issue (`parked.json`).
- **Legacy script:** `scripts/dev-loop/Invoke-NeonFix.ps1` is no longer part of the Devin autopilot workflow.

### Independent audit

Before merging, autopilot PRs require a `success` commit status on context `nyx/audit` from a separate GitHub App auditor running from its own scheduled tasks on Nyx (not using Devin's `gh` login). Disputes are arbitrated automatically, and PRs the auditor cannot pass receive `audit-parked` rather than halting for a person. The same suite runs a daily post-merge audit and `main` ruleset self-heal; see [scripts/audit/README.md](../audit/README.md).

### Watchdog, self-sync, and liveness (`Start-DevinAutopilot.ps1`)

`scripts/dev-loop/Start-DevinAutopilot.ps1` launches the loop (`-Kickoff`, defaulting to `-DevinMode cli` with `-CliMaxRunMinutes 240`; pass `-DevinMode desktop` only if explicitly using Devin Desktop) and keeps it running via the scheduled task `\TivanoDevLoop\autopilot` (`-Watch`, run every `-IntervalMinutes`, default `15`, with a 30-minute execution limit, `MultipleInstances IgnoreNew`, and Interactive logon):

- **CLI liveness, idle filtering, and cold-start recovery (`-DevinMode cli`, default):** each bounded `devin -p` run (`-CliMaxRunMinutes`, default `240`) filters `%APPDATA%\Devin\cli\logs\devin_*.log` for real agent/tool/model events (ignoring 60-second `remote_config` and analytics housekeeping). Runs that accumulate no post-startup agent work, busy child tasks, or `>= 5s` process-tree CPU after 8 minutes rotate early (`cold-start-idle`); runs with no agent work for `>= -IdleMinutes` (default `25`) and no busy child processes rotate (`idle`); and runs reaching `-CliMaxRunMinutes` defer termination for up to 60 additional minutes while an identified gate/review/packaging task is actively running.

- **Self-sync before inspecting Devin:** at the start of every watchdog tick (after checking `STOP`), `-Watch` runs `git -C C:\tivano\audit\tool pull --ff-only origin main` (retrying up to 3 times on transient network failures). On success, it compares `HEAD` against `lastSyncedSha` in `watchdog.json`; when unchanged (and both target directories exist), it logs the SHA and skips mirroring. When changed, it mirrors `scripts\dev-loop` and `scripts\pr-review` into `C:\tivano\pr-bot\tool\scripts` via `robocopy /MIR` per folder (treating exit codes `< 8` as success) and logs the synced SHA. Override paths with `-SyncSource` and `-SyncTarget` if needed.
- **Idle-user rule:** before touching the GUI, `-Watch` checks `GetLastInputInfo`; if the user has been active within `-UserIdleSeconds` (default `120`), it logs `user active, deferred` and exits without touching any window.
- **Window safety:** immediately before every paste and every keystroke batch, it verifies the foreground window is still the target `<Workspace>` Devin Desktop window; if focus changed, it aborts that attempt and never types into another window.
- **Devin Desktop liveness and fresh-session kickoff:** once idle, if no matching Devin Desktop window is open, `-Watch` automatically relaunches Devin Desktop via `-Kickoff` (`devin desktop <Workspace>`). Once the window is ready (whether newly launched or already open), `-Kickoff` starts a fresh session (focuses the chat input, then `Ctrl+N`, which in the IDE view would otherwise open an Untitled editor tab; pastes the fresh-session prompt instructing Devin to inspect `git status` and `git diff` first, and requires ACP `session/new` or `session/prompt` in Devin's logs within 30 seconds, logging `session rotated (kickoff)`). New sessions already open in Bypass Permissions and current clients do not log `/bypass`, so no `/bypass` is sent there. If the rotation is unconfirmed (`session rotation unconfirmed (kickoff)`), it falls back to pasting into the current session, sending `/bypass` first on a best-effort basis that no longer blocks the prompt. The chat input is located through UI Automation (the Edit control named Prompt), which works in both the Agents view and the IDE view side panel; a fixed click point is only the fallback.
- **Aggressive session rotation:** `-Watch` tracks `sessionStartedUtc` and `sessionRotations` in `watchdog.json` (initializing `sessionStartedUtc` to now without rotating if missing) and performs at most one rotation per tick after STOP and user-idle checks:
  1. **Idle rotation (`-SessionIdleRotateMinutes`, default `45`, range `5`-`1440`):** whenever the idle nudge would fire and the current session is at least `-SessionIdleRotateMinutes` old, the watchdog rotates to a fresh session (`session rotated (idle, age N min)`) instead of nudging, falling back to the ordinary nudge if unconfirmed.
  2. **Hard rotation (`-SessionMaxMinutes`, default `180`, range `15`-`2880`):** when the session is at least `-SessionMaxMinutes` old, no busy autopilot process is running, and Devin's logs show no agent activity in the last 3 minutes, the watchdog rotates (`session rotated (max age N min)`).
- **Hang recovery:** `-Watch` tracks consecutive hung health samples in `hungStreak` (incremented when `hungWindows > 0` or `notRespondingDialogs > 0`, otherwise reset to `0`). When `hungStreak >= 2`, the user is idle, and no busy autopilot process is running, it logs `Devin Desktop hung for N samples; restarting`, stops Devin Desktop, resets `hungStreak`, and relaunches via `-Kickoff` (deferring with a log entry if busy processes exist).
- **Stray-app cleanup (`-StrayApps`, default `@('ZCode', 'msedge')`, `none` disables it):** in both Desktop and CLI modes, when the user has been idle for at least 600 seconds, `-Watch` closes only OS/updater auto-started background instances (ZCode relaunched by its updater with `--updated`, or Edge Startup Boost running in the background with `--no-startup-window` and no visible top-level window), never a window the user opened, never headless/remote-debugging browser automation (`--headless`, `--remote-debugging-port`, `--remote-debugging-pipe`), never BrowserOS Neo (`chrome.exe`), never a process tree whose command lines reference `C:\tivano\`, and never `msedgewebview2`, via `taskkill /T /F`, logging `stray app closed: <name> (N MB)`. `-Register` keeps the configured list.
- **Approval and stall recovery:**
  1. **Approval pending `>= -ApprovalMinutes` (default `3`):** detects an unresolved permission prompt in `%APPDATA%\Devin\cli\logs\devin_*.log`, focuses the window, re-sends `/bypass` and waits for confirmation, then pastes a continuation prompt.
  2. **No log write for `>= -IdleMinutes` (default `25`, range `5`–`240`):** when eligible work remains (or the chat is not in an empty-queue `polling` state) and no worktree, gate, review, packaging, or smoke process is running, rotates the session if due or focuses the window and pastes a continuation prompt pointing back to `autopilot.md` / `solo-v3.md` and `progress.json`.
  3. **Automatic restart after 6 unresponsive nudges:** every nudge is recorded in `<Root>\autopilot\watchdog.json`. If 6 consecutive nudges produce no new agent log activity and no child task process is running, the watchdog posts one informational public-text-safe note to `Automated dev loop: progress log`, stops the unresponsive Devin Desktop process, resets the counter, and relaunches via `-Kickoff` instead of waiting for a person.
- **Health sampling, orphan reporting, and test-app reaping (`-OrphanMinutes`, `-ReapOrphanedTestApps`):** at the start of every watchdog tick (before user-idle deferral or `STOP` exits), `-Watch` records a UTC snapshot of free RAM, commit percentage, Devin Desktop working set, hung top-level window count, "not responding" dialog count, and orphan candidate count/MB (`orphanCandidates`, `orphanMB`) to `<Root>\state\health.jsonl` (trimmed to the last 5,000 lines when over 2 MB), writes a one-line `health:` log entry, and logs `orphan candidates: N (name:pid:ageH, ...)` (up to 8 entries) when `N > 0`. An orphaned loop root is any process (never the current watchdog process or its ancestors) whose parent PID is no longer alive, whose command line or executable path contains `C:\tivano`, whose name is `node.exe`, `electron.exe`, `esbuild.exe`, `cmd.exe`, `powershell.exe`, `pwsh.exe`, `npm*.exe`, `npx*.exe`, or the Devin CLI (`bin\devin.exe`), and which is older than `-OrphanMinutes` (default `120`, preserved by `-Register`); health samples count these orphaned roots without excluding busy processes. Busy-process checks (used by idle nudges, hard session rotation, hang restarts, kickoff resets, and stuck restarts) exclude all PIDs belonging to orphaned loop trees (each orphaned root plus all of its descendants) so leftover processes cannot block watchdog recovery. Right after the health sample (when `STOP` is not present), with `-ReapOrphanedTestApps` enabled (`1` by default; `0` disables it; preserved by `-Register`), `-Watch` closes only orphaned root `electron.exe` processes whose executable path or command line contains `\node_modules\electron\dist\electron.exe` under `C:\tivano` via `taskkill /T /F`, logging `orphaned test app closed: electron pid <n> (<age>h, <MB> MB)`. Orphaned `node`, `cmd`, `powershell`, and other loop processes stay report-only. Identified task processes (gate, PR review, GLM review, packaging, packaged smoke) are never treated as orphaned, so a running gate keeps its busy protection after its launcher exits. Reaping closes only orphaned test Electron instances started from `<Root>\work` or the Hydrogen lane folder, and only while the user has been idle for at least 600 seconds.
- **Stale-PR reporting and auto-parking (`-StalePrHours`, `-StalePrGateRuns`, `-AutoParkStale`):** each tick, `-Watch` writes open `nyx/` PRs open for at least `-StalePrHours` (default `48`) with at least `-StalePrGateRuns` (default `3`) failing gate runs (`verdict=fail`; `pass` and `unavailable` runs are excluded, PRs with an active gate are skipped, and reworked parked PRs require at least 2 hours since their latest commit) to `<Root>\autopilot\stale-prs.json` and logs `stale PRs to park: #n (<R> runs, <H>h), ...`. With `-AutoParkStale` enabled (`1` by default; `-AutoParkStale 0` disables it; preserved by `-Register`; Hydrogen state is read from `-HydrogenLaneRoot`, default `<Root>\hydrogen`, and is never created), the watchdog also auto-parks up to 5 stale PRs per tick directly—appending to `<Root>\autopilot\parked.json` (attempt `0`) and clearing `progress.json` `awaitingAudit` for Devin `nyx/` PRs, or appending to `<Root>\hydrogen\state\progress-hydrogen.json` `parked` for Hydrogen `nyx/h-` PRs—leaving each PR open, posting one park line to `#34`, and logging `auto-parked PR #<pr> (issue #<n>): <H>h, <R> gate runs`.
- **Quiet exits:** exits immediately if `<Root>\state\STOP` exists (after recording the tick's health sample). When Devin Desktop is open and waiting on today's `daily merge cap` or legitimately `polling` with no eligible open `nyx-auto` issues, the watchdog avoids unnecessary nudges.

### Loop health report (`Get-LoopHealth.ps1`)

`scripts/dev-loop/Get-LoopHealth.ps1` is a read-only summary script over a trailing window (default `24` hours):

```
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\dev-loop\Get-LoopHealth.ps1 `
  -Root C:\tivano\dev-loop -Hours 24
```

- Reads `<Root>\state\health.jsonl`, `<Root>\autopilot\gate\*\summary.json` (any non-pass run whose summary reports a timeout counts in `gates.timeoutFails`), and `<Root>\state\logs\autopilot-*.log`.
- Emits one compact JSON object (`windowHours`, `health` including `orphanMax`, `gates`, `watchdog` including `sessionRotations`, `rotationUnconfirmed`, `hangRestarts`, and `strayClosed`) and exits `0`; missing files report zeros without errors.

### Guarded paths and trust model

- **Guarded paths:** issue PRs must never modify `scripts/audit/`, `scripts/dev-loop/`, `scripts/pr-review/`, `scripts/windows-acceptance/`, `.github/`, `AGENTS.md`, `CONTRIBUTING.md`, `LICENSE`, `THIRD_PARTY_NOTICES.md`, `TRADEMARK.md`, `docs/source-baseline.json` (exempt only in `solo-v3.md` Phase 1 and step 2a), `docs/parity.md` (exempt only in `solo-v3.md` Phase 1 / step 2a / Phase 4 and dedicated `nyx/parity-sync-*` batch-sync PRs), or `package-lock.json`, and must never alter dependencies in `package.json`. Feature PRs declare proposed parity status in the PR body under `Related` via `Parity: <ID> -> <status>` (with optional `Parity-Notes:`, never `done` or `deferred`), which is batched onto `main` separately.
- **Devin runs with full permissions** in bypass mode on the operating account. Keep `-Root` private to that account, keep the `gh` token scoped appropriately, and keep the scripts mirrored from `C:\tivano\audit\tool` into `C:\tivano\pr-bot\tool\scripts` rather than running from the working clone.
- **Branch protection enforces `nyx/audit`:** `main` requires the independent GitHub App's `nyx/audit` status check; `--admin` is never used.
- **No unrelated-history merges:** autopilot **never** runs `git merge --allow-unrelated-histories` and never pushes pre-squash commit history back to `origin`. Before merging `origin/main` into any existing PR branch, it checks `git merge-base origin/main origin/<headRefName>`; if unrelated (`exitCode != 0`), it inspects the patch, closes the pre-squash PR, deletes the old remote branch, and recreates the change cleanly on a fresh branch from current `origin/main`.
- **Public text hygiene:** no machine names, user names, local paths, tokens, or secrets in issues, PRs, releases, commits, or comments; refer to the host only as `a Windows test machine`.
- **Verification limits:** automated merges and packaged smoke runs are **agent self-tested**. Real provider, real install/update, and interactive desktop workflows stay `NOT RUN` until the owner performs hands-on testing.

### State and files (relative to `-Root`, default `C:\tivano\dev-loop`)

- `<Root>\autopilot\progress.json`: current autopilot progress (`state`, `issue`, `step`, `merged`, `awaitingAudit`, `parked`, `fixRounds`, `updatedAt`).
- `<Root>\autopilot\parked.json`: parked issues with `issue`, `pr`, `reason`, and `attempt` (`0`, `1`, `2`).
- `<Root>\autopilot\stale-prs.json`: open `nyx/` PRs meeting `-StalePrHours` and `-StalePrGateRuns`, written every tick and consumed by `-AutoParkStale`.
- `<Root>\autopilot\hands-on.json`: last hands-on build commit SHA, prerelease tag/number, and open `hands-on` issue number.
- `<Root>\autopilot\solo-v3.json`: phase/queue/worked-row state when running `solo-v3.md`.
- `<Root>\autopilot\watchdog.json`: `lastSyncedSha`, consecutive nudge counter, nudge history, `stuckNotified` flag, `sessionStartedUtc`, `sessionRotations`, and `hungStreak`.
- `<Root>\autopilot\cloud-state.json`: Devin Cloud lane weekly cap and run tracking state.
- `<Root>\autopilot\cloud-runs\`: per-run prompts, logs, and outputs for the Devin Cloud lane.
- `<Root>\autopilot\builds\<tag>\`: external packaging outputs (`pkg\`) and smoke evidence (`smoke\`), never inside a worktree.
- `<Root>\autopilot\gate\pr-<n>-<timestamp>\`: gate run logs and `failures.md`.
- `<Root>\autopilot\runs\<n>\`: commit messages and PR bodies.
- `<Root>\state\health.jsonl`: per-tick watchdog health samples (`utc`, `freeRamMB`, `commitPct`, `desktopMB`, `hungWindows`, `notRespondingDialogs`, `orphanCandidates`, `orphanMB`; trimmed to the last 5,000 lines when over 2 MB).
- `<Root>\state\logs\autopilot-yyyyMMdd.log`: kickoff, self-sync, health, and watchdog logs.
- `<Root>\state\STOP`: stop file checked by autopilot and `-Watch` / `-Kickoff`.

### Prerequisites

- Devin Desktop signed in, chat set to **Local**, and workspace trust disabled (`"security.workspace.trust.enabled": false`).
- Antigravity CLI (`%LOCALAPPDATA%\agy\bin\agy.exe`) is used only by the separate independent `nyx/audit` auditor (Gemini 4 Neon) and optional Hydrogen lane—not by Devin autopilot.
- Everything under [Prerequisites in the PR review README](../pr-review/README.md#prerequisites): Windows PowerShell 5.1, Git, GitHub CLI (`gh` signed in and `gh auth setup-git` configured), Node.js with npm, Devin CLI signed in as the operating account, standard check account credential file, and console session for e2e/GUI.
- `C:\tivano\audit\tool` cloned on `main` (source for watchdog self-sync into `C:\tivano\pr-bot\tool\scripts`), `C:\tivano\dev-loop\repo` cloned for worktrees, and `-Root` (`C:\tivano\dev-loop`) outside any git checkout.

### Start, register, and stop

```
# Launch (or focus) Devin Desktop for C:\tivano\dev-loop\repo and send the autopilot prompt once idle:
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\dev-loop\Start-DevinAutopilot.ps1 -Kickoff

# Register the 15-minute watchdog task \TivanoDevLoop\autopilot (disables legacy \TivanoDevLoop\run):
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\dev-loop\Start-DevinAutopilot.ps1 -Register

# Stop autopilot and watchdog cleanly without unregistering:
New-Item -ItemType File -Path C:\tivano\dev-loop\state\STOP -Force | Out-Null

# Resume after stopping:
Remove-Item -Path C:\tivano\dev-loop\state\STOP -Force

# Remove the scheduled task (state and logs are kept):
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\dev-loop\Start-DevinAutopilot.ps1 -Unregister
```

## Legacy per-issue runner (`Invoke-DevLoop.ps1`)

`Invoke-DevLoop.ps1` and `Register-DevLoopTask.ps1` (`\TivanoDevLoop\run`) remain in the repository for reference, but are disabled automatically when `Start-DevinAutopilot.ps1 -Register` runs so the two loops do not compete over the same `nyx-auto` issues. Use the Autopilot flow above for unattended operation on Nyx.
