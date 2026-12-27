# Tools and commands

This page lists every tool, slash command, keyboard shortcut, custom message type, and inspector key registered by `pi-subagents`.

## Tool exposure

- `subagent` registers as `model-only` so parent `codemode` scripts cannot hold a worker slot while waiting on a child.
- `subagent_ops` and `swarm` register as `deferred` when `tool_search` is active at session start (0 upfront prompt tokens).
- If `tool_search` is absent at `session_start`, `subagent_ops` and `swarm` promote once to `model-only` so the active tool list never changes mid-session.

## `subagent`

Delegate a task to a child Pi session, resume an idle run, or steer a running child. Emit multiple calls in one turn to run them in parallel.

| Parameter | Type | Default | Description |
|---|---|---|---|
| `task` | `string` | Required | Self-contained task prompt, or follow-up message when `id` is set. |
| `agent` | `string` | Config `defaultAgent` | Agent profile name or alias. Omit when resuming `id`. |
| `label` | `string` | Unset | Short UI label for the run card and inspector. |
| `id` | `string` | Unset | Existing run ID (such as `sa-1`) to resume, steer, or reply to. |
| `context` | `"fresh" \| "fork"` | Profile default (`"fresh"`) | `"fresh"` starts clean. `"fork"` branches the parent history for cache-warm Turn 1 hits. |
| `background` | `boolean` | `false` | Run asynchronously and notify on completion. |
| `isolate` | `boolean` | Profile default (`false`) | Run in an isolated `jj` workspace or detached `git` worktree. |
| `cwd` | `string` | Parent `cwd` | Working directory override (also picks the repo when `isolate` is `true`). |
| `model` | `string` | Agent or session default | Model specifier (`provider/id[:thinking]`). Unknown explicit values fail with an error. |
| `thinking` | `off \| minimal \| low \| medium \| high \| xhigh \| max` | Inherited | Thinking level override. |
| `maxTurns` | `number` | Profile or config default | Turn budget override. Wrap-up steering fires at `maxTurns - 1`. |
| `timeoutSec` | `number` | Profile or config default | Active execution timeout in seconds (clamped to 5 to 86400). |
| `skills` | `string[]` | Profile policy | Skill names to preload directly into the run (capped at 3 skills and 16 KB). |
| `mcp` | `string[]` | Profile policy | MCP server names or `server/tool` allowlist. Pass `[]` to disable MCP. |
| `outputSchema` | `object` | Unset | JSON Schema enforced by the child-only `structured_output` tool. |

## `subagent_ops`

Manage background, waiting, and isolated subagent runs.

| Parameter | Type | Default | Description |
|---|---|---|---|
| `action` | `"list" \| "wait" \| "read" \| "reply" \| "stop" \| "cleanup"` | Required | Operation to run. |
| `id` | `string` | Unset | Target run ID (omit for `list` or waiting on all active runs). |
| `message` | `string` | Unset | Reply text for `action: "reply"`. |
| `questionId` | `string` | Unset | Optional question identifier for `action: "reply"`. |
| `timeoutSec` | `number` | `60` (max `300`) | Maximum wait time for `action: "wait"`. |
| `tailLines` | `number` | `80` | Number of tail lines returned by `action: "read"`. |

## `swarm`

Coordinate a named team of agents over an append-only event log. See [Swarms and pi-swarm](swarms.md) for workflow guidance.

| Parameter | Type | Default | Description |
|---|---|---|---|
| `action` | `"create" \| "add" \| "post" \| "status" \| "model" \| "kill" \| "close"` | Required | Swarm action to perform. |
| `title` | `string` | Unset | Swarm title (`create`, or auto-create on first `add`). |
| `goal` | `string` | Unset | Swarm goal (`create`). |
| `name` | `string` | Unset | Worker roster name matching `^[a-z0-9][a-z0-9_-]{0,23}$` (not `all`, `coordinator`, `user`, or `system`). |
| `agent` | `string` | Config `defaultAgent` | Agent profile for `add`. |
| `brief` | `string` | Unset | Initial assignment for `add`. |
| `workspace` | `"inherit" \| "isolated"` | `"inherit"` | Shared `cwd` or dedicated `jj` workspace or `git` worktree (`add`). |
| `cwd` | `string` | Parent `cwd` | Working directory override (`add`). |
| `model` | `string` | Unset | `provider/id[:thinking]` override (`create` default, `add`, or `model`). |
| `thinking` | Thinking level | Unset | Thinking level override (`add` or `model`). |
| `maxTurns` | `number` | Unset | Per-turn cap on `add`, or total swarm turn cap on `create`. |
| `maxPosts` | `number` | Config `swarmDefaultMaxPosts` | Total board post cap (`create`). |
| `timeoutSec` | `number` | Profile or config default | Per-turn timeout in seconds (`add`). |
| `skills` | `string[]` | Profile policy | Skills to preload (`add`). |
| `mcp` | `string[]` | Profile policy | MCP server or `server/tool` allowlist (`add`). |
| `to` | `"all" \| string[]` | Unset | Recipient list for `post`. |
| `message` | `string` | Unset | Message body for `post`. |
| `wake` | `boolean` | `true` | Wake addressed members (`post`). |
| `reason` | `string` | Unset | Reason recorded for `kill` or `close`. |
| `cleanupWorkspace` | `boolean` | `false` | Delete dirty isolated workspaces on `kill` or `close`. |
| `recentPosts` | `number` | `10` (max `50`) | Recent board posts returned by `status`. |

## Child-only tools

These tools register only inside child `AgentSession` instances when enabled:

- `structured_output`: registered when `outputSchema` is passed. Validates JSON with TypeBox and returns `terminate: true` on success.
- `contact_supervisor`: registered in background mode when enabled by the agent profile (disabled inside swarm workers). Accepts `reason` (`"need_decision"`, `"interview_request"`, or `"progress_update"`) and `message`.
- `swarm_post`: registered inside swarm workers. Accepts `to` (`"coordinator"`, `"all"`, or `string[]`), `message`, and optional `wake`. Worker `to: "all"` posts never wake other workers.
- `swarm_status`: registered inside swarm workers. Accepts optional `recentPosts` (default `10`, max `30`).

## Slash commands and shortcuts

| Trigger | Behavior |
|---|---|
| `/subagents` | Open the interactive subagents inspector overlay. |
| `/subagent <agent> <prompt>` | Run a background subagent directly without going through the model. |
| `/swarm` | Open the interactive swarm inspector overlay. |
| `/swarm post <member\|all> <message>` | Post to one comma-separated target list or `all` directly from the user. |
| `/swarm close` | Close the active swarm and preserve dirty workspace handoffs. |
| `Alt+H` | Detach active foreground subagents into the background. (`Alt+H` avoids `Alt+B`, which conflicts with `tui.editor.cursorWordLeft`.) |

## Inspector keybindings

In `/subagents`:

- `↑` / `↓` or `j` / `k`: move selection.
- `Enter`: show the last 40 lines of the selected run output or transcript.
- `s`: prompt for a steering message and send it to the selected run.
- `r`: reply when the selected run is in `waiting_parent`.
- `x` or `K`: stop the selected run.
- `d`: inspect the isolated workspace diff.
- `c`: clean up the selected run's isolated workspace.
- `q` or `Esc`: close the overlay.

In `/swarm`:

- `Tab`: switch between roster view and board view.
- `↑` / `↓` or `j` / `k`: move selection in roster view.
- `Enter`: show the last 40 lines for the selected member.
- `d`: inspect the selected member's isolated workspace diff.
- `p`: prompt and post a message to the selected live member (or `all`).
- `x`: kill the selected member.
- `X`: close the active swarm.
- `q` or `Esc`: close the overlay.

## Custom message types

The extension registers TUI renderers for three custom message types delivered back to the parent session:

- `subagent-results`: coalesced batch summary of finished background runs.
- `subagent-question`: blocking question sent by a child via `contact_supervisor`.
- `swarm-update`: coordinator notice emitted on `coordinator_post`, `quiescent`, `budget_reached`, or `member_failed`.
