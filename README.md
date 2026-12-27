# pi-subagents

In-process subagents and event-sourced agent swarms for Pi 1.12+.

This package registers the `subagent`, `subagent_ops`, and `swarm` tools inside your Pi session. Child runs execute as in-process `AgentSession` instances under a bounded concurrency limit instead of spawning separate Pi subprocesses. Terminal runs dispose their live session immediately and keep transcripts on disk for inspection and resume.

A companion CLI, `pi-swarm`, exposes the same swarm engine over a Unix domain socket for external coordinators.

## Features

- Runs parallel foreground and background child sessions inside the parent Pi process.
- Preserves the parent prompt cache with a static `subagent` tool and a static turn-0 catalog section.
- Reuses live parent MCP connections (`direct`, `deferred`, and `codemode` exposure) without duplicate stdio servers.
- Supports cache-warm history forks (`context: "fork"`) and isolated `jj` workspaces or `git` worktrees (`isolate: true`).
- Loads global and project Markdown agent profiles with frontmatter controls for model tiers, tools, skills, MCP, and turn budgets.
- Runs persistent named agent teams over an append-only `events.jsonl` log with sleeping workers and structured message routing.
- Provides interactive `/subagents` and `/swarm` terminal inspectors plus an auto-hiding widget below the editor.

## Requirements

- Pi (`@earendil-works/pi-coding-agent`) 1.12.0 or newer.
- Node.js with native TypeScript execution support (tested on Node.js 26).
- `jj` or `git` on `PATH` when using `isolate: true` or isolated swarm workspaces.

## Install

Install from this repository directory:

```bash
pi install ./path/to/pi-subagents
```

Try it for one session without updating `~/.pi/agent/settings.json`:

```bash
pi -e ./path/to/pi-subagents
```

Install from GitHub (public repository):

```bash
pi install git:github.com/sophic00/pi-subagents
```

Once published to npm, install from npm:

```bash
pi install npm:@sophic00/pi-subagents
```

See [docs/publishing.md](docs/publishing.md) for the npm and `https://pi.dev/packages` publish steps.

## Quick start

1. Start Pi with the extension loaded.
2. Run a built-in agent from the command line inside Pi:

   ```text
   /subagent scout Map the extension entry points and tests in this repo.
   ```

3. Open `/subagents` to inspect progress, read output tails, steer running children, or view diffs from isolated workspaces.
4. Press `Alt+H` to detach active foreground subagents into the background without cancelling them.

For a full walkthrough, see [docs/getting-started.md](docs/getting-started.md).

## How it compares

`@sophic00/pi-subagents` focuses on low prompt-cache overhead, live MCP reuse, `jj` workspace isolation, and event-sourced swarms.

| Extension | Execution | Fork | Isolation | MCP in children | Swarms / workflows |
|---|---|---|---|---|---|
| `@sophic00/pi-subagents` | In-process `AgentSession` | Yes | `jj` workspace, `git` worktree | Live parent bridge | Event-sourced board and `pi-swarm` daemon |
| Pi example (`examples/extensions/subagent`) | Subprocess | No | None | Reloaded per child | Chains and prompt templates |
| `pi-subagents` (`nicopreme`) | In-process (fg) and subprocess (bg) | Yes | `git` worktree only | Fresh per child (v0.90) | Chains and JS workflow runtime |
| `@tintinweb/pi-subagents` | In-process `createAgentSession()` | Yes | `git` worktree | `deferred` and `codemode` bridges | `agent()` / `parallel()` / `pipeline()` workflows |
| `pi-subagent-manager` | In-process threads | Yes | None built in | Grouped allow or block picker | Hierarchical thread tree |
| `@mjakl/pi-subagent` | Subprocess | Named sessions | Custom `cwd` | Not documented | Nested sub-helpers |

See [docs/comparison.md](docs/comparison.md) for the full feature matrix, measured baselines, and guidance on when to pick another extension.

## Registered interface

- Tools: `subagent` (`model-only`), `subagent_ops` (`deferred` when `tool_search` is active, otherwise `model-only`), and `swarm` (`deferred` when `tool_search` is active, otherwise `model-only`).
- Child tools: `structured_output`, `contact_supervisor`, `swarm_post`, and `swarm_status` (added only when enabled for a run).
- Commands: `/subagents`, `/subagent <agent> <prompt>`, `/swarm`, `/swarm post <member|all> <message>`, and `/swarm close`.
- Shortcut: `Alt+H` detaches active foreground subagents to background.
- CLI: `bin/pi-swarm.mjs` (exposed as `pi-swarm` via `package.json`).

## Documentation

Read the guides and reference docs in [docs/README.md](docs/README.md):

- [Getting started](docs/getting-started.md): install locally and run your first subagents.
- [Agents](docs/agents.md): built-in profiles, custom Markdown agents, and frontmatter reference.
- [Configuration](docs/configuration.md): `subagents.json` keys, model resolution, environment variables, and file layout.
- [Tools and commands](docs/tools-and-commands.md): schemas, slash commands, shortcuts, and inspector keys.
- [Swarms and pi-swarm](docs/swarms.md): in-session swarms and headless Unix-socket daemon usage.
- [Comparison](docs/comparison.md): feature matrix and measured baselines against other Pi subagent extensions.
- [Publishing to npm and pi.dev](docs/publishing.md): required manifest changes and publish checklist.
- [ARCHITECTURE.md](ARCHITECTURE.md): design overview, module map, and Pi 1.10+ integration contracts.
- [DESIGN.md](DESIGN.md): full background design notes.

## Development checks

Run type checks, tests, and the real Pi extension load smoke check (on hosts with `agent-run`, prefix commands with `agent-run`):

```bash
npm run typecheck
npm test
npm run test:smoke
```

Note that `tsconfig.json` currently points at Pi 1.12.0 type definitions under `/home/vaibhav/.pi/agent/install/releases/1.12.0/`. Update those paths if your Pi installation lives elsewhere.
