# Droner

Droner manages coding sessions in git worktrees and opens each session in a tmux workspace with `opencode`, a shell, and a split shell window ready to go.

## What it does

- creates a new git worktree per session
- starts a tmux session with `opencode`, `terminal`, and `terminal-split` windows
- optionally seeds the agent with a model, agent name, and prompt
- tracks long-running work as async tasks through a local HTTP server
- can keep completed worktrees around or fully delete them later

Worktrees are named `<repo>..<session-id>`.

## Requirements

- macOS or Linux
- Go 1.22+ if building from source
- `git`
- `tmux`
- `opencode`

## Installation

Install both binaries:

```bash
GOPROXY=direct go install github.com/Oudwins/droner/pkgs/droner/droner@latest
GOPROXY=direct go install github.com/Oudwins/droner/pkgs/droner/dronerd/cmd/dronerd@latest
```

Or build from source:

```bash
just build-all
```

Inside `nix develop` (or when `.envrc` is loaded through direnv), `droner` is also available on `PATH` as a wrapper around `just cli`, so you can use the in-repo development build without installing it globally.

On startup, droner automatically runs embedded SQLite migrations for `droner.db` and `droner.sessionslog.db`; no external `goose` binary is required.

## Quick start

Start the server:

```bash
droner serve
```

Create a session from the current repo:

```bash
droner new --prompt "review the repo"
```

Create a named session for another repo and wait for the setup task:

```bash
droner new \
  --path /path/to/repo \
  --branch review/api-cleanup \
  --model openai/gpt-5-mini \
  --agent build \
  --prompt "trace the failing tests and fix them" \
  --wait
```

List active sessions:

```bash
droner sessions
```

Complete a session but keep its worktree:

```bash
droner complete review/api-cleanup --wait
```

Delete a session and remove its worktree:

```bash
droner del review/api-cleanup --wait
```

Open the terminal UI:

```bash
droner tui
```

## CLI commands

```bash
droner --version
droner serve --detach
droner new --help
droner sessions --all
droner task <task-id>
droner nuke
```

Notes:

- `droner` with no subcommand opens the TUI when run in an interactive terminal
- `droner new` uses the current repo if `--path` is omitted
- `droner complete` stops the tmux session but leaves the worktree on disk
- `droner del` stops tmux, removes the worktree, and deletes the backing branch
- GitHub access comes from `GITHUB_TOKEN` or `gh auth login`

## Development migrations

Use the repo-owned migration command through `just`:

```bash
just db-migrate-up
just db-migrate-status
just db-migrate-down target=main
just db-migrate-version target=sessionslog
```

Targets:

- `all` (default)
- `main`
- `sessionslog`

## Local server API

The server listens on `http://localhost:57876` by default.

```bash
# health
curl -sS http://localhost:57876/version

# create session with an auto-generated branch
curl -sS -X POST http://localhost:57876/sessions \
  -H "Content-Type: application/json" \
  -d '{"path":"/path/to/repo"}'

# create session with an explicit branch and agent config
curl -sS -X POST http://localhost:57876/sessions \
  -H "Content-Type: application/json" \
  -d '{
    "path":"/path/to/repo",
    "harness":"opencode",
    "branch":"review/api-cleanup",
    "agentConfig":{
      "model":"openai/gpt-5-mini",
      "agentName":"build",
      "message":{
        "parts":[
          {"type":"text","text":"review the repo and fix the failing tests"}
        ]
      }
    }
  }'

# create a Pi session (Pi must be installed locally)
droner new --harness pi --prompt "review the repo"

# list up to the last 100 sessions of any status
curl -sS http://localhost:57876/sessions

# list only queued and running sessions
curl -sS "http://localhost:57876/sessions?status=queued&status=running"

# check an async task
curl -sS http://localhost:57876/tasks/<task-id>

# stop a session but keep its worktree
curl -sS -X POST http://localhost:57876/sessions/complete \
  -H "Content-Type: application/json" \
  -d '{"branch":"review/api-cleanup"}'

# delete a session and remove its worktree
curl -sS -X DELETE http://localhost:57876/sessions \
  -H "Content-Type: application/json" \
  -d '{"branch":"review/api-cleanup"}'
```

## Configuration

Optional config lives at `$DRONERD_DATA_DIR/droner.json` and defaults to `~/.droner/droner.json`.

Example:

```json
{
  "sessions": {
    "backends": {
      "default": "local",
      "local": {
        "worktreeDir": "~/.droner/worktrees"
      }
    },
    "harness": {
      "defaults": {
        "selected": "opencode"
      },
      "providers": {
        "openCode": {
          "defaultModel": "openai/gpt-5-mini",
          "hostname": "127.0.0.1",
          "port": 4096
        },
        "pi": {
          "defaultModel": "openai/gpt-5.6-sol"
        }
      }
    },
    "naming": {
      "strategy": "opencode_prompt",
      "model": "openai/gpt-5-mini"
    }
  }
}
```

Set `sessions.harness.defaults.selected` to `pi` to use Pi from the TUI. Droner launches Pi's native interactive UI with the user's normal Pi configuration and resumes the most recent Pi conversation for the session worktree. Completing or deleting a Droner session does not remove its Pi conversation history.

Environment variables:

- `DRONER_ENV_PORT`: change the local server port
- `DRONERD_DATA_DIR`: set the droner data directory (defaults to `~/.droner`)
- `DRONERD_LOG_LEVEL`: set log level to `debug`, `info`, `warn`, or `error` (defaults to `debug`)
- `DRONERD_LOG_OUTPUT`: set log sink to `std`, `file`, or `both` (defaults to `file`)
- `GITHUB_TOKEN`: optional GitHub token (preferred for CI); otherwise droner falls back to `gh auth token`

### Automatic conflict rebasing

When GitHub reports merge conflicts for an open PR, Droner waits until its session
is `active.idle`, marks it `active.busy`, fetches the latest base branch, and
rebases the session worktree. If Git stops on conflicts, Droner resumes the
session's OpenCode or Pi agent with a conflict-resolution prompt. The harness's
normal idle notification returns the session to `active.idle`. A clean rebase
returns to idle immediately.

Configure this under `sessions.autoRebase` in `droner.json`, then restart dronerd:

```json
{
  "sessions": {
    "autoRebase": {
      "enabled": true,
      "remote": "origin",
      "baseBranch": "main",
      "includeDrafts": false,
      "resolveConflicts": true,
      "push": false,
      "timeoutSeconds": 120,
      "model": "",
      "agentName": "build"
    }
  }
}
```

| Setting | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Enable automatic rebasing of idle sessions with remote conflicts. |
| `remote` | `"origin"` | Git remote to fetch from and, when enabled, push to. |
| `baseBranch` | `"main"` | Only handle PRs targeting this branch. Set to `""` to follow each PR's base branch. |
| `includeDrafts` | `false` | Also handle draft PRs. |
| `resolveConflicts` | `true` | Start the agent when Git reports conflicts. When false, leave the conflicted rebase for manual resolution and return to idle. |
| `push` | `false` | Push clean rebases and instruct the resolver to push after resolving and testing. Uses an explicit force-with-lease against the observed PR head. |
| `timeoutSeconds` | `120` | Timeout for fetching, rebasing, optional pushing, and dispatching the agent; does not limit the agent's subsequent work. |
| `model` | `""` | Resolver model override; empty inherits the session's model. Uses the session's existing harness. |
| `agentName` | `"build"` | OpenCode agent to use for resolution. Pi uses its normal agent. |
| `prompt` | Built-in resolution prompt | Replace the instructions sent to the agent. Supports `{branch}`, `{baseBranch}`, `{remote}`, and `{pushInstruction}`. |

The built-in prompt asks the agent to preserve both branches' intent, resolve and
stage conflicts, continue the rebase, and run relevant tests. Include
`{pushInstruction}` in custom prompts to retain the configured push instructions.
OpenCode resumes the latest conversation for the worktree; Pi restarts its idle
pane with `--continue` and the selected model.

Only confirmed conflicts trigger this flow; unknown mergeability, failing CI,
and required reviews do not. Droner preserves uncommitted changes and refuses to
start over an existing rebase, merge, cherry-pick, or revert. It fetches into the
session worktree without changing the main worktree's branch.

Each PR head/base revision gets one automatic attempt, recorded in the session
event log. Repeated polls, agent idle notifications, and daemon restarts do not
repeat that attempt; a new PR head or base SHA permits another attempt. Fetch,
Git, and agent-dispatch failures are recorded as `session.rebase.failed` and
return the session to idle for inspection. An interrupted rebase is left in place
for manual recovery. The debugger shows PR update notifications and rebase events.

Mergeability, reviews, and CI live together in the persisted PR snapshot. Sessions
retain their linked PR's stream ID; `session.pr.updated` notifies the rebase process
to read that PR's latest state. GitHub's nullable `mergeable` and `mergeable_state`
are preserved, so unknown mergeability and review/check blockers remain distinct
from confirmed conflicts. The process also reads the latest PR when a session
becomes idle or ready.

## Cursor worktree setup

When using the local backend, droner looks for an optional repo-local config at `.cursor/worktrees.json` while creating a new session. If the file exists, droner runs each command in `setup-worktree` independently inside the new worktree before tmux and agent startup.

Example:

```json
{
  "setup-worktree": [
    "nix develop",
    "cp $ROOT_WORKTREE_PATH/README.md README_COPY.md"
  ]
}
```

Available environment variables for each command:

- `ROOT_WORKTREE_PATH`: path to the repo/worktree droner was started from
- `WORKTREE_PATH`: path to the new session worktree
- `SESSION_ID`: droner session id for the new worktree

Notes:

- commands run with `sh -lc`
- commands run independently, so environment changes do not carry over
- if any setup command fails, session creation fails
- this is currently supported only by the local backend

## Development

```bash
just dev        # run dronerd on 57876 and eventdebug on 57877
just dev-main   # run only dronerd on 57876
just dev-debugger # run only eventdebug on 57877
just cli *args  # build the CLI and run it with arguments
droner help     # same as above inside nix develop / direnv
just cli --help # build the CLI and run it
just test       # run Go tests
just build-all  # build both binaries into ./bin
```

### GitHub mock lab

The debugger includes an independent, in-memory GitHub simulator at
<http://localhost:57877/github/>. Point Droner's GitHub client at it with:

```sh
DRONERD_GITHUB_API_BASE_URL=http://localhost:57877/github/api GITHUB_TOKEN=mock just dev
```

Branches appear after Droner polls them. Select a branch, explicitly create/edit
its simulated branch or PR documents, and **Save repository**. Droner observes
changes on subsequent polls. The UI also controls reviews, CI statuses/checks,
HTTP failures, rate limits, delays, and disconnects, and displays request history.
The mock accepts any token; restarting the debugger clears its state.

See [simulator API and document examples](pkgs/droner/dronerd/githubmock/README.md)
for programmatic control and details.

## Acknowledgements

Huge thanks to everyone that inspired me to write this
