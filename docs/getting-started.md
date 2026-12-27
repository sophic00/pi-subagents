# Getting started

In this tutorial, you load `pi-subagents` in Pi, run a read-only subagent, run parallel workers, and inspect results.

## Prerequisites

- Pi 1.12.0 or newer installed and configured with at least one working model provider.
- A local checkout of this repository.

## 1. Try the package without changing settings

Run Pi with `-e` pointing at your checkout directory:

```bash
pi -e /path/to/pi-subagents
```

Pi loads `./src/index.ts` from the `pi.extensions` field in `package.json`. You see no new upfront prompt overhead for `subagent_ops` or `swarm` when `tool_search` is active.

To keep it enabled for every session, install it permanently:

```bash
pi install /path/to/pi-subagents
```

Use `pi list` to confirm the entry appears in `~/.pi/agent/settings.json`.

## 2. Run one subagent directly

Inside Pi, invoke the built-in `scout` profile with `/subagent`:

```text
/subagent scout List the entry points and test files in this repository.
```

The command starts a background run and notifies you with its run ID (for example `sa-1`). When the run finishes, Pi posts a `subagent-results` message back into your session with a concise summary, token count, and duration.

## 3. Let the model delegate in parallel

Ask Pi to investigate two independent questions at the same time:

```text
Use subagent to run two scout calls in parallel:
1. Map src/coordinator.ts and src/runner.ts.
2. Map src/swarm.ts and src/swarm-store.ts.
```

Both foreground calls run concurrently inside the parent Pi process and return their results together on the next turn.

## 4. Isolate concurrent file edits

When two subagents edit the same repository, ask the model to pass `isolate: true`:

```text
Run two general subagents in parallel with isolate: true to update docs in separate areas.
```

Each child receives its own `jj` workspace (in repositories with `.jj`) or detached `git` worktree (outside `.jj`). Clean workspaces are removed automatically when a run finishes. Dirty workspaces stay on disk and return a handoff path, changed file list, and revision.

## 5. Inspect, steer, and detach runs

1. Open the interactive inspector with `/subagents`.
2. Move with `↑` and `↓` (or `j` and `k`), then press `Enter` to read the output tail.
3. Press `d` on an isolated run to inspect its diff, `s` to steer an active run, `x` to stop it, or `c` to clean up its workspace.
4. During a slow foreground call, press `Alt+H` to detach active foreground subagents into the background.

## Next steps

- Configure concurrency limits and model tiers in [Configuration](configuration.md).
- Add project-specific profiles in [Agents](agents.md).
- Coordinate named teams with [Swarms and pi-swarm](swarms.md).
