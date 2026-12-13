# Local control (protocol v1, edition `dev`)

Local control drives **an already-running Tivano Windows**. It is off by
default and listens only while the Local control switch in Settings ›
Connections is on. Closing the gate stops the listener and drops every
connection; accepted turns keep running — the gate never cancels work. Approvals and questions stay in the app: clients can observe
waiting but cannot approve, answer, log in or grant permissions.

This is a **same-account capability**, not protection against malicious
processes with your UID. It is a bounded port of the frozen macOS
`AppControlService`/`ControlSocket` contract; differences are called out
below as *bounded*.

## Socket and framing

- Endpoint: `<dataRoot>/control/control.sock` on macOS/Linux (directory created
  `0700`, socket `0600`, stale socket unlinked before bind, and only the socket
  this instance created unlinked on stop) or a deterministic Windows named pipe
  `\\.\pipe\tivano-control-<hash>` derived from `<dataRoot>` on Windows
  (bounded: Node `net` uses the default Windows pipe DACL without a custom
  security descriptor or accept-time peer check).
- Frames are 4-byte big-endian lengths followed by JSON. The first frame
  is the `version`/`edition`/optional `expectedInstance` handshake; every
  later request also pins the negotiated `instance`.
- Limits: 8 connections/active handlers, one request in flight per
  connection, 128 KiB request, 1 MiB frame, 64 KiB text, 15 s client-side
  bounded exchange.

## Commands

```sh
tivano info | providers | projects | threads
tivano thread <uuid> | history <uuid>
tivano create [--provider ID] [--model ID] [--workspace local]
              [--project UUID] [--subagents on|off]
tivano send <uuid> --text TEXT | --stdin
tivano interrupt <uuid> --turn <uuid>
tivano operation <ticket>
tivano settings [get [KEY]] [set KEY=VALUE]...
```

- `threads` defaults to `archive=active` and `role=normal`. `normal`
  excludes sub-agent threads (wire flag `!isHydraHead`); `role=head`
  lists sub-agent threads, `all` lists everything, `helper` is
  `unsupported` (helpers do not exist in this build).
- `thread` reports the compatibility field `hydra` — the app-wide
  sub-agent switch AND the chat's own flag — and `role` (`normal` or
  `head`).
- `create` never inherits the selected UI thread's model, permissions,
  combo or the saved new-chat defaults. **New threads start with
  sub-agents off** unless `--subagents on` is passed (`--subagents off`
  disables them explicitly); the UI's per-chat default is not touched.
  `--hydra` remains a hidden compatibility alias for the same flag.
  `--subagents on` requires the app-wide sub-agent switch — otherwise
  the create fails `unsupported` / `hydra_disabled` — and a saved combo
  for this provider, otherwise `unsupported` / `hydra_pair_missing`.
  With `--model` omitted, the combo's saved lead model and effort apply.
  Bounded deviation: upstream `createExternalThread` tolerates a nil
  pair (sub-agents on, running on the chat's model); this build refuses
  the create instead so a sub-agent-led remote chat never starts
  pair-less. Bounded: `workspace=worktree` and foreign providers are
  `unsupported`.
- A sub-agent-led chat accepts `send` and `interrupt`. `send` replies
  `busy` while any of its sub-agents is working or its sub-agent reports
  wait to land. Writes aimed **at** a sub-agent thread fail
  `unsupported` / `hydra-head-target`.
- `send` rejects slash-command input, archived threads, running or
  waiting turns and unsupported continuations (`transcript` needs a
  native-API provider this build does not have).
- Provider and control failures carry **stable codes**, never localized
  message text — the same request returns the same `code`/`detail` under
  English and zh-Hans.
- **Remote MCP (`P2-25`):** hosted outside Alpha under Settings ›
  Connections on `127.0.0.1` with OAuth 2.1 (`tivano.read` /
  `tivano.write`). Remote-created chats start in `supervised` unless
  "Run remote chats without approval" (`remoteMCPFullAccess`) is on;
  `submit` to a sub-agent-led chat via Remote MCP refuses `permission` /
  `hydra_requires_remote_full_access` unless `remoteMCPFullAccess` is on
  (local CLI submits remain unaffected), and `settingsGet`/`settingsSet`
  are refused for remote callers.

## Write tickets

Writes carry a client-issued ticket
`INSTANCE_UUID/OPERATION_UUID/ISSUED_MILLISECONDS`. Within one
instance/window, the same ticket and payload returns its stored receipt
and never re-executes; a changed payload is `conflict`. A first delivery
more than 30 s after issuance is `unknown` and is never executed. At
most 16 non-terminal operations and 256 receipts (one-hour retention)
are kept; capacity refuses new writes rather than evicting receipts.
The ledger is in memory — a restart makes every old ticket `unknown`.

## Refusal surface

Wire errors are `error.code` plus an optional `detail`:
`disabled`, `protocolMismatch`, `editionMismatch`, `instanceMismatch`,
`invalidRequest` (incl. unknown methods — approval/question answering
does not exist as a command), `bounds`, `busy`, `notFound`,
`missingProject`, `unsupported`, `archived`, `continuationUnavailable`,
`conflict`, `providerFailure`, `internalError` and the rest declared in
`src/main/localControl.ts`. Only `textGeneration` and `showsSkylight` are
writable through `settings set`.

## Agent bridge (`P1-45`)

`tivano agent` serves reader apps one agent turn at a time with the
app's bound provider. It does **not** need the Local control switch: the
app listens on its own agent endpoint while it runs —
`<dataRoot>/control/agent.sock` on macOS/Linux or
`\\.\pipe\tivano-agent-<hash>` on Windows (`TIVANO_AGENT_SOCKET`
overrides it) — and that endpoint only answers `agentModels` and
`agentRun`.

```sh
tivano agent models [--json]
tivano agent run [--json] --cwd DIR [--model ID] [--session SID]   # prompt on stdin
```

- `agent models` prints `{"version":1,"models":[{id,label,providerName,isDefault}]}`
  with exactly one default; errors keep the envelope and add `error`.
- `agent run` prints one JSON object per line: `session`, `text`,
  `thinking`, `tool_start`, `tool_end`, `file` (absolute changed path),
  then `done` or `error` (`app_unavailable`, `model_unavailable`,
  `bad_request`, `internal`; messages are sanitized and ≤300 chars).
  Exit codes: 0 on `done`, 1 on `error`, 130/143 on SIGINT/SIGTERM.
  A client disconnect cancels the turn.
- Turns run in `autoAcceptEdits`: file edits are approved automatically;
  command, plan and permission approvals are declined (Codex may still
  run commands inside its own sandbox) and questions get empty answers.
- No chat is created, so nothing appears in the sidebar. A `--session`
  from an earlier `session` event continues that provider session while
  model and cwd match; idle sessions are released after 30 minutes.
- Bounded: prompts up to 900,000 bytes; only the app's bound provider is
  listed; the CLI does not start the app yet — when Tivano is not running
  it reports `app_unavailable`.
