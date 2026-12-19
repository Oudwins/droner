# Droner

Run Pi in tmux, keep working conversations out of your way, and jump to the next one that needs an answer. Each session gets Pi in window 1, a shell in window 2 and split shells in window 3.

## Start here

Use Node 24+, Pi 1.7, tmux 3.8 with window numbering starting at 1, Git and fzf. Sign in to Pi as usual. The GitHub CLI (`gh`) supplies PR status and logs.

```sh
just build
export PATH="$PWD/bin:$PATH"
droner add ~/Documents/billing
droner new --project billing --prompt 'Trace the failed refund'
droner new --no-project --prompt 'Outline the migration'
droner sessions --needs-me
```

The dotfiles wrapper runs the same CLI from `~/Documents/droner`. Override `DRONER_CLI` to use another checkout. The launcher also finds repositories in `CODE_PROJECTS` and under `CODE_PROJECTS_PARENT_DIRS` (colon-separated paths). Launch from an attached tmux client to switch into the new session. Use `--background` to return after the launch is recorded.

Each independent repository session starts at the fetched remote default commit. Select a local ref explicitly with Ctrl+X B or `--base main` if there is no remote. Existing `.cursor/worktrees.json` setup steps run inside the new worktree. Only add repositories whose setup you trust. No project creates a private scratch folder.

## Keyboard

The companion Ghostty and tmux bindings live in [dotfiles](https://github.com/Oudwins/dotfiles). Press Ctrl+X, release it, then press the letter.

| Keys | What happens |
| --- | --- |
| ⌘N | Find a project and write a prompt. ⌘N in the prompt changes project. |
| ⌘⇧N | Start a new prompt for the current session's owning project. |
| Enter / ⌘Enter | Enter sends and stays. ⌘Enter jumps to the next conversation that needs you once Pi accepts your message, including steering while Pi is busy. In the launcher, Enter starts the new thread in the background and keeps you where you are. A failed launch shows in the tmux status line and restores the draft. |
| ⌘[ / ⌘] | Cycle through actionable conversations. |
| ⌘K | Find any session, including working, snoozed and settled ones. |
| Ctrl+X S | Search snooze presets, type a duration like `3h`, `5d` or `2h30m`, or wake a snoozed session. |
| Ctrl+X D | Settle and advance. Open a settled session and use it again to reopen. |
| Ctrl+X P | Link a GitHub PR, inspect its status, copy or open its URL, or manage its watch. |
| Ctrl+X A | Find actions, pending approvals, child tasks, waits, project access and checkout recovery. |
| Ctrl+X M / B / L | In a new prompt, pick a model, base or available runner. |
| Ctrl+V / Ctrl+X I | In a new prompt, attach the clipboard image or remove the last one. Uses `osascript` on macOS and `wl-paste` or `xclip` on Linux. |

Questions come first, then failures, then finished answers. Opening a session leaves its place unchanged. Snoozing hides the whole family while work continues. Wake never submits a prompt. Settle keeps the checkout and history. Escape interrupts the current Pi turn. Stop task also cancels unfinished children after confirmation.

## Agents

Pi registers a per-session Droner MCP server. Ask it to launch independent work, delegate a subtask, link a PR or settle the thread. Find the other tools with `tool_search`.

- `thread_launch` creates independent work. `delegate_task` starts a separate Pi conversation in the same checkout, including uncommitted changes. Ask for `isolation: "worktree"` to start at the parent's committed HEAD instead.
- `thread_read`, `thread_list`, `thread_send`, `thread_wait` and `thread_interrupt` follow a run. Cancelling a wait leaves the run alone. Use the original request ID after a lost launch response.
- An agent starts with its own project. Grant others in Project access. Changing an unrelated independent thread asks for confirmation. Child agents have limited Droner tools. A local shell still has your normal user permissions.
- PR links and watches belong to the parent. A child sees its own reports and links explicitly shared with it. A PR merge leaves the conversation available until you settle it.

A watch refreshes open GitHub PRs about once a minute while the owning Pi session is running. Returns stay queued if Pi is busy. Pi 1.7 cannot end an MCP tool batch on request, so `yieldTurn` leaves the conversation visible when it finishes. Automatic returns still work. Use Actions → Waits to check or cancel a subscription.

Ellie is the only hosted runner. Build [ellie-acp](https://github.com/Oudwins/ellie-acp) and set `ELLIE_ACP` to its executable path and `ELLIE_URL` to the Ellie API address before starting Pi. Droner only delegates after the wrapper confirms the repository and environment in `session/new`. Older wrappers and unmatched repositories stay unavailable. Standalone Ellie stays disabled until reconnect and exclusive input can be verified.

## Storage and recovery

Droner uses Node's built-in SQLite and local sockets. It needs no separate daemon. `DRONER_HOME` defaults to `~/.droner` and contains local session state, launch drafts, scratch folders and managed worktrees. Pi keeps its own conversation files. Droner reopens the exact file for each thread. Use ⌘N or ⌘K in managed panes because switching or forking the underlying Pi session would break that link. An unsent Pi draft survives detaching from tmux while Pi stays alive. If a delivery is uncertain, check the conversation before sending again.

Run `just test-pi` for the Pi workflow or `just test` to include the legacy Go suite. The previous Go CLI and HTTP service remain separate. Use `just build-go` for the old CLI.
