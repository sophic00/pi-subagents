# Swarms and `pi-swarm`

A swarm is a persistent team of named agents that collaborate over one append-only event log (`events.jsonl`). Sleeping workers hold 0 MB of RAM until another message wakes them.

## Start a swarm inside Pi

1. Call `swarm({ action: "create", title, goal, maxPosts, maxTurns, model })` to set the team goal, budgets, and optional default model.
2. Call `swarm({ action: "add", name, agent, brief, workspace })` for each teammate. Emit multiple `add` calls in one turn to start workers in parallel.
3. Choose `workspace: "isolated"` for concurrent writers (creates a dedicated `jj` workspace or detached `git` worktree). Choose `workspace: "inherit"` for readers and reviewers.
4. Use `swarm({ action: "post", to: ["backend"], message })` to send instructions or wake a sleeping member.
5. Inspect progress with `/swarm`, post directly with `/swarm post <member|all> <message>`, or wind down with `/swarm close`.

## Message routing and quiet wakes

- Worker `swarm_post({ to: ["peer"], message })` wakes the named peer and keeps the coordinator quiet.
- Worker `swarm_post({ to: "all", message })` writes to the shared board without waking other workers.
- Worker `swarm_post({ to: "coordinator", message })` escalates completion or blockers to the coordinator.
- The coordinator also wakes when the entire swarm becomes quiescent, a member fails, or a `maxPosts` or `maxTurns` budget is reached.
- `contact_supervisor` is disabled inside swarm workers so all escalations go through `swarm_post`.

## Event log and workspace handoffs

- All swarm events (`swarm_created`, `member_added`, `member_model_changed`, `member_killed`, `post`, `cursor_advanced`, and `swarm_closed`) append to `<sessionsDir>/<parentBase>/swarms/<swarmId>/events.jsonl`.
- Dirty isolated workspaces are preserved by default on `kill` and `close`, returning each handoff path, revision, and changed file list. Pass `cleanupWorkspace: true` to force-delete them.

## Run a headless swarm with `pi-swarm`

`bin/pi-swarm.mjs` runs a headless Pi swarm daemon over a Unix domain socket so external tools can drive Pi workers without an interactive TUI.

The daemon defaults to model `opencode-go/deepseek-v4.1-flash:max` unless you pass `--model <provider/id[:thinking]>`. It wraps the daemon process with `agent-run` when `agent-run` is on `PATH` (set `PI_SWARM_NO_AGENT_RUN=1` to disable). It also shuts down automatically after 2 hours of inactivity.

```bash
# Start a daemon in a repository
./bin/pi-swarm.mjs start --cwd /path/to/repo --title "Refactor" --goal "Update parser"

# Add two workers
./bin/pi-swarm.mjs add author --brief "Implement parser change and run tests." --workspace isolated
./bin/pi-swarm.mjs add reviewer --agent reviewer --brief "Review author's diff once posted." --workspace inherit

# Wait for coordinator notices (exits 124 on timeout)
./bin/pi-swarm.mjs wait --timeout 600

# Inspect state and tear down
./bin/pi-swarm.mjs status
./bin/pi-swarm.mjs board --limit 25
./bin/pi-swarm.mjs diff author
./bin/pi-swarm.mjs tail author --lines 80
./bin/pi-swarm.mjs post author "Address the edge case in parseToken."
./bin/pi-swarm.mjs model author anthropic/claude-sonnet-4-5:medium
./bin/pi-swarm.mjs kill reviewer --reason "Review done"
./bin/pi-swarm.mjs close --reason "All changes handed off"
./bin/pi-swarm.mjs list
```

Pass `--json` to any command for machine-readable output, and `--id <id>` when multiple daemons are running.

## Daemon RPC commands

`pi-swarm` sends newline-delimited JSON RPC requests over `~/.cache/pi-swarm/instances/<id>/daemon.sock` (override the root with `PI_SWARM_STATE_DIR`). Supported methods are `ping`, `status`, `board`, `add`, `post`, `model`, `diff`, `tail`, `kill`, `wait`, and `close`.

Stale instance directories whose PID is no longer alive are pruned automatically when listing daemons.
