# Local control (protocol v1, edition `dev`)

Local control drives **an already-running Tivano Windows**. Normal control
commands are off by default and require the Local control switch in Settings ›
Connections. The endpoint itself listens while the app is running because the
agent bridge and local-app draft append are switch-exempt; every ordinary
command still answers `disabled` while the switch is off. Closing the gate
never cancels already accepted turns. Approvals and questions stay in the app:
clients can observe waiting but cannot approve, answer, log in or grant
permissions.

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
              [--project UUID] [--hydra on|off]
tivano send <uuid> --text TEXT | --stdin
tivano interrupt <uuid> --turn <uuid>
tivano operation <ticket>
tivano settings [get [KEY]] [set KEY=VALUE]...
```

- `threads` defaults to `archive=active` and `role=normal`. `normal`
  excludes Hydra heads (`!isHydraHead`); `role=head` lists heads,
  `all` lists everything; the `helper` filter is still `unsupported` in
  this bounded control surface even though helper/panel threads exist.
- `thread` reports `hydra` — the app-wide Hydra switch AND the chat's
  own flag — and `role` (`normal` or `head`).
- `create` never inherits the selected UI thread's model, permissions,
  Hydra pair or the saved new-chat defaults. **New threads start Hydra
  off** unless `--hydra on` is passed (`--hydra off` disables it
  explicitly); the UI's per-chat default is not touched. `--hydra on`
  requires the app-wide Hydra switch — otherwise the create fails
  `unsupported` / `hydra_disabled` — and a saved Hydra pair for this
  provider, otherwise `unsupported` / `hydra_pair_missing`. With
  `--model` omitted, the pair's saved lead model and effort apply.
  Bounded deviation: upstream `createExternalThread` tolerates a nil
  pair (Hydra on, heads run on the chat's model); this build refuses
  the create instead so a Hydra-led remote chat never starts
  pair-less. Bounded: `workspace=worktree` and foreign providers are
  `unsupported`.
- A Hydra-LED chat accepts `send` and `interrupt`. `send` replies
  `busy` while any of its heads is working or its head reports wait to
  land. Writes aimed **at** a head thread fail `unsupported` /
  `hydra-head-target`.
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
  `submit` to a Hydra-led chat via Remote MCP refuses `permission` /
  `hydra_requires_remote_full_access` unless `remoteMCPFullAccess` is on
  (local CLI submits remain unaffected), and `settingsGet`/`settingsSet`
  are refused for remote callers.

## Local-app draft append

`draftAppend` is available only on the same-account local pipe/socket, never
through Remote MCP. It uses the frozen macOS request and reply shapes; the
socket accepts both the Swift Codable boxed command form
`{"draftAppend":{"_0":{...}}}` and this port's flattened CLI envelope. Its
ticket may be the Swift object (`instance`, `id`, `issuedAtMilliseconds`)
or the CLI string form.

A request names an explicit `threadID` or uses the selected chat. It must be
an ordinary, live chat: missing, archived, Hydra-head, helper/panel, and
missing-project targets are refused, and append is `busy`/`editing_message`
while the user edits an already sent message. Text is trimmed, bounded by the
protocol's 64 KiB text cap, cannot be empty or begin with `/`, and repeated
additions are separated by one blank line with the result ending in a newline.
`source` is required and capped at 256 UTF-8 bytes. `attachments` is
required (use `[]` for text only); image and video files are copied into the
app-owned attachment library before the draft changes. Copies are all or
nothing, target and free attachment room are checked again after copying, and
failed commits remove staged copies. Renderer-facing descriptors never carry
paths.

The operation never sends the draft, creates a thread, reads history, or asks
the provider for anything. When `activate` is absent or true, Tivano reveals
the main window, selects the target chat, and focuses the composer after it
mounts. The Settings status explicitly says that only the agent command and
local-app drafts remain available while Local control is off.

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
