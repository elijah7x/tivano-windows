# Devin lane: one headless run

The watchdog (`Start-DevinAutopilot.ps1 -DevinMode cli`) starts this mission with `devin -p` whenever no Devin run is active, at most every 15 minutes. Each run has a wall-clock cap and is stopped when it stays idle. Nobody reads the output, and nobody can answer a question.

## Rules

1. Run `git -C C:\tivano\dev-loop\repo fetch origin`, then read `AGENTS.md`, `scripts/dev-loop/solo-v3.md` and `scripts/dev-loop/autopilot.md` from `origin/main`.
2. Follow every rule in those files: queue order, `lane-devin` claiming, worktrees under `C:\tivano\dev-loop\work\`, guarded paths, the PR template, and the PR-body line `Parity: <ID> -> <status>` (never edit `docs/parity.md` in an issue PR). Run the pre-push self-check `Invoke-PrePrSelfCheck.ps1 -RunChecks` (build, typecheck, whole unit suite with capped workers). Also follow the gate, Neon escalation, parking, public text hygiene, no attribution and no new repositories rules.
3. Ignore only the parts that assume a never-ending chat. Never sleep or poll in a loop, never wait for `nyx/audit`, the watchdog merge or the daily cap, and never keep the run open to "stay available". Ending the run is correct; the watchdog starts the next one.
4. Never ask a question, and never use a tool that waits for user input. If a decision is unclear, take the conservative choice from the rules, write it in the PR body or the tracking issue line, and continue.

## Start

1. Check `C:\tivano\dev-loop\state\STOP`. If it exists, print `RESULT: stopped` and end.
2. Read `C:\tivano\dev-loop\autopilot\progress.json`, `solo-v3.json` and `parked.json`. If a previous run left an issue or PR in the middle of a step, continue exactly that step first.

## Choose one unit of work

Eligible backlog PRs match `^nyx/(?:h-)?([0-9]+)-` (excluding `nyx/parity-sync-*` and `nyx/rebaseline-v*`) whose linked issue `#<n>` is **open**, carries `nyx-auto`, and does **not** carry the permanent `parked` label (nor `status == 'permanent'` in `parked.json`). Close any open `nyx/(?:h-)?<n>-*` PR whose issue `#<n>` is already `CLOSED` with a one-line comment (`"Closing because #<n> is already closed."`); skip any open `nyx/` PR lacking an open `nyx-auto` issue `#<n>`, and ensure `Closes #<n>` is present in every worked PR's body (`gh pr edit` if missing).

**Hydrogen coordination (`C:\tivano\dev-loop\hydrogen\STOP` and `claims\issue-<n>.lock`):** while `C:\tivano\dev-loop\hydrogen\STOP` does **not** exist (Hydrogen active), skip `nyx/h-*` branches and any PR/issue carrying `lane-hydrogen`. When `C:\tivano\dev-loop\hydrogen\STOP` **exists** (Hydrogen paused), SWE2 adopts `nyx/h-*` and `lane-hydrogen` PRs as part of the backlog, checking `C:\tivano\dev-loop\hydrogen\claims\issue-<n>.lock` first: if a lock exists with `laneId == "cloud"` or a live `workerPid`, skip that PR; otherwise acquire `claims\issue-<n>.lock` atomically (`FileMode::CreateNew`, `{"laneId":"devin","issue":<n>,"pr":<pr>,"claimedAtUtc":"<ISO>","lastActiveUtc":"<ISO>","workerPid":$PID}`, removing any stale dead-PID lock first) before editing, gating, or pushing, and remove `claims\issue-<n>.lock` before ending the run.

Drain all actionable open PRs before touching any new issue. Pick the first that applies:

1. A one-off phase step that `solo-v3.md` still requires, for example the step 2a follow-up issues while `solo-v3.json` `rebaseline3026` is not `issues-opened`.
2. Non-conflicting (`mergeable` is `MERGEABLE`) eligible open `nyx/` PRs needing action — i.e., NOT already waiting cleanly with a passing gate `summary.json` on exact `headRefOid` AND `nyx/audit` in `('success', 'pending')`, absent (not yet posted on `headRefOid`), or description `'arbitration pending'` (without a `## Nyx audit - <sha7> - PARKED` comment on `headRefOid`) — ordered smallest diff (`additions + deletions`) first:
   - **Preserve passing audits:** if a PR is `MERGEABLE`, `<= 25` commits behind `origin/main`, `nyx/audit` is NOT `'failure'`/`'error'`, and no code fix is required yet (gate `summary.json` is missing or failed only on unrelated flakes), run `Invoke-AutopilotGate.ps1` on its current `headRefOid` FIRST without merging `origin/main` or pushing a new commit. Only merge `origin/main` or push a commit when `nyx/audit` is `'failure'`/`'error'` (not `'arbitration pending'`), `behind_by > 25`, or the gate fails on real code/test/review issues.
   - Always check out and push directly to the PR's existing `headRefName` (even when it starts with `nyx/h-`); never open a duplicate PR.
   - For `nyx/<n>-cloud-*` PRs (including `lane-hydrogen` when `hydrogen\STOP` exists), complete the PR body if needed, run `Invoke-PrePrSelfCheck.ps1 -RunChecks`, fix Windows failures, push to `headRefName`, and run `Invoke-AutopilotGate.ps1`.
   - For other open PRs needing fixes, fix the cause, run `Invoke-PrePrSelfCheck.ps1 -RunChecks`, push to `headRefName`, and run `Invoke-AutopilotGate.ps1`.
3. Conflicting (`mergeable` is `CONFLICTING`) eligible open `nyx/` PRs (including `nyx/h-*` when `hydrogen\STOP` exists) and non-permanent parked PRs in `C:\tivano\dev-loop\autopilot\parked.json`, ordered smallest diff (`additions + deletions`) first:
   - remove any stale `audit-parked` label;
   - if `rework < 1`, changed lines under `src/` `<= 600`, and merging `origin/main` resolves cleanly: merge `origin/main` into the existing `headRefName` (never rebase), fix failures, run `Invoke-PrePrSelfCheck.ps1 -RunChecks`, push to `headRefName`, and run `Invoke-AutopilotGate.ps1`;
   - if `rework >= 1`, changed lines under `src/` `> 600`, or conflicts with `origin/main` are heavy: close the old PR with a one-line comment, branch fresh `nyx/<n>-<slug>-r<k>` from `origin/main`, implement cleanly as a focused slice, open the new PR, update or record the entry in `parked.json` (reading with `ConvertFrom-Json` and writing the full array back; never write an empty array), and run `Invoke-AutopilotGate.ps1`.
4. Claiming a new `nyx-auto` issue: ONLY when steps 2 and 3 have ZERO actionable open PRs left across the entire repo. Claim the next eligible issue under the queue rules, implement it, open the PR, and run the gate. Never claim a `lane-cloud` issue that does not have the `lane-devin` label.

## Finish

1. End the run right after the gate verdict for this unit is recorded. That means a pass, a fail after the allowed fix rounds and Neon escalation, or a parked issue.
2. Before ending, update `progress.json` and post the one-line update to the tracking issue.
3. Before ending, stop every process still running under your worktree. Leave no background process behind.
4. Run builds, tests and `Invoke-AutopilotGate.ps1` in the foreground with generous timeouts: the gate may take up to 120 minutes.
5. The last line you print must be one of:
   - `RESULT: <issue or PR> <what happened> <gate verdict>`
   - `RESULT: idle - no eligible work`
