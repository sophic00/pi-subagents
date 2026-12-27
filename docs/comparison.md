# Comparison with other Pi subagent extensions

This page compares `@sophic00/pi-subagents` against five other Pi subagent options so you can pick the right tradeoff for your setup.

## Feature comparison

| Capability | `@sophic00/pi-subagents` | Pi example (`examples/extensions/subagent`) | `pi-subagents` (`nicopreme`) | `@tintinweb/pi-subagents` | `pi-subagent-manager` (`championswimmer`) | `@mjakl/pi-subagent` |
|---|---|---|---|---|---|---|
| Execution model | In-process `AgentSession` with immediate disposal | Separate `pi` subprocess per run | In-process foreground, detached Node subprocess for async | In-process `createAgentSession()` | In-process hierarchical threads | Separate headless `pi` subprocess |
| Parent tool surface | `subagent` upfront, `subagent_ops` and `swarm` deferred when `tool_search` is active | One tool (`single`, `tasks`, `chain`) | Large multi-feature schema with `subagents_enable` loader (v0.90) | `Agent`, `get_subagent_result`, `SubagentWorkflow` | 6 tools (`agent_spawn`, `agent_steer`, `agent_wait`, `agent_status`, `agent_stop`, `agent_types`) | Specialist delegation tool |
| Parent prompt-cache stability | Static turn-0 catalog, no mid-session tool mutations | Static | Mutates active-run section and tool list mid-session (v0.90) | Varies with workflow setup | Static tool definitions | Static |
| History fork | Yes (verbatim thinking prefix, sibling synthetic `toolResult`s, short TTL) | No (fresh only) | Yes (`fresh` and `fork`) | Yes (`inherit_context: true`) | Yes (`fork:` vs `fresh:`, optional summary mode) | Named persistent sessions |
| Workspace isolation | `jj` workspace first, detached `git` worktree fallback | None | `git` worktree only | `git` worktree with branch commit | None built in | Custom `cwd` |
| MCP in children | Live parent bridge keeping `direct`, `deferred`, and `codemode` exposure | Reloaded per subprocess | Fresh `createMcpExtension()` per child (v0.90) | `deferred` and `codemode` bridges or `isolated: true` | Grouped `mcp__<mcp>` allow or block picker | Not documented |
| Steering and resume | Mid-run steer, disk resume, `Alt+H` detach | Abort only | Background jobs and interactive controls | FleetView drawer, mid-run steer, resume by ID | Tree browser, mid-run steer, session takeover | Named session continuation |
| Structured output | `outputSchema` via `structured_output` (`terminate: true`) | No | Workflow outputs | Supported in workflows | Not documented | Not documented |
| Multi-agent swarms | Event-sourced `events.jsonl` board, sleeping workers, `pi-swarm` daemon | Sequential `chain` and prompt templates | Chains, parallel tasks, JS workflow runtime | Scripted `agent()`, `parallel()`, `pipeline()` workflows | Hierarchical thread tree | Nested sub-helpers |
| Local footprint | 18 files, 10,522 LOC, 387.2 KB unpacked tarball | 2 TS files (48 KB) plus sample agents and prompts | 349 JS files, 102,175 LOC, 13 MB on disk (v0.90.0) | Not measured locally | Not measured locally | Not measured locally |

## Measured host baseline

The numbers below come from [ARCHITECTURE.md](../ARCHITECTURE.md) on Arch Linux (15 GB RAM, 12 cores, Node.js 26) comparing the locally installed `pi-subagents` v0.90.0 async runner against this package's in-process `AgentSession` path:

| Metric | `pi-subagents` v0.90.0 async subprocess | `@sophic00/pi-subagents` in-process |
|---|---|---|
| Startup floor | 465.9 ms | ~10 to 28 ms |
| Memory per active child | 141.1 MB RSS | ~1 to 10 MB RSS delta |
| Retained V8 heap after completion | Not measured (separate process exits) | 0 MB (immediate `session.dispose()`) |
| MCP connection overhead | Duplicate MCP extension per child | 0 duplicate stdio servers (live parent bridge) |

Notes on accuracy:

- `pi-subagents` (`nicopreme`) figures above reflect v0.90.0 measured locally. Newer versions such as v0.91.0 on npm may change footprint or internals.
- External extension details for `@tintinweb/pi-subagents`, `pi-subagent-manager`, and `@mjakl/pi-subagent` reflect their public READMEs and package pages rather than local benchmarks.

## Choosing between them

Pick the option that matches your main constraint:

- Choose **`@sophic00/pi-subagents`** if you want low parent cache overhead, live MCP bridging without duplicate stdio servers, `jj` workspace isolation, or event-sourced swarms with the `pi-swarm` daemon.
- Choose **`@tintinweb/pi-subagents`** if you prefer Claude Code-compatible tool names, FleetView navigation, and scripted `agent()` / `parallel()` / `pipeline()` workflows.
- Choose **`pi-subagents` (`nicopreme`)** if you already rely on its broader feature set (chains, custom workflow scripts, and mature npm ecosystem adoption).
- Choose **`pi-subagent-manager`** if you want a hierarchical thread tree with built-in roles (`architect`, `coder`, `researcher`, `reviewer`) and direct takeover of child conversations.
- Choose **the bundled Pi example** if you want a tiny reference implementation you can copy and edit directly.
- Choose **`@mjakl/pi-subagent`** if you want simple headless subprocess isolation with named persistent specialist sessions.
