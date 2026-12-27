# Pi Subagents Architecture (Pi 1.10+)

- **Target runtime:** `@earendil-works/pi-coding-agent` 1.12.0+ (Pi 1.10+)
- **Project directory:** `/home/vaibhav/work/pi-subagents/`
- **Companion design doc:** [DESIGN.md](./DESIGN.md)
- **Replaces:** `npm:pi-subagents` v0.90.0

---

## 1. Motivation & Host Baseline

The installed `pi-subagents` v0.90.0 package (`~/.pi/agent/npm/node_modules/pi-subagents/`) spans 13 MB on disk, 349 JavaScript files, and 102,175 LOC. Even with most features disabled in `~/.pi/agent/extensions/subagent/config.json`:

- **Measured launch & memory baseline** (Arch Linux, 15 GB RAM, 12 cores, Node.js v26):
  - Subprocess spawn (`pi-subagents` async runner): **465.9 ms** minimum boot floor + **141.1 MB RSS** per active child + duplicate MCP connections + 4-stage file handshake.
  - In-process `AgentSession` via `createAgentSession()` with shared pools: **~10–28 ms** startup, **~1–10 MB RSS** delta per active child, **0 MB retained V8 heap** after immediate terminal disposal.
- **Observed session usage & token waste** (audit of 60 recent sessions in `~/.pi/agent/sessions/`):
  - `guide` actions burned ~20,000 tokens across 15 extra turns looking up hidden schema rules.
  - Mutating active tool sets (`subagents_enable` loader) or mutating system prompt sections (`<active_subagent_runs>`) causes full prompt-cache invalidations on custom `anthropic-messages` providers (`quber`, where `supportsMidConvoSystemMessages` and `supportsMidConvoToolChanges` default to `false` and cache writes cost 25× cache reads).
  - Re-instantiating `createMcpExtension()` per child broke on Pi 1.10's `codemode` readiness contract and forced MCP tools to `direct` exposure, bloating child contexts.

---

## 2. Core Architectural Principles

1. **Zero Parent Prompt-Cache Invalidation:** Static `subagent` tool + static turn-0 `<subagents>` catalog; `subagent_ops` and `swarm` registered `exposure: "deferred"` when `tool_search` is active (0 upfront tokens) or static `model-only` otherwise. Never call `pi.setActiveTools()` or mutate `systemPromptOptions.sections` mid-session.
2. **In-Process `AgentSession` + Immediate Disposal:** All runs execute inside the parent Pi process under bounded concurrency (`maxConcurrency: 4`). Terminal states immediately dispose `AgentSession` (`session.dispose()` + `cleanupSessionResources()`), leaving 0 MB retained heap while persisting transcripts under `<sessionsDir>/<parentBase>/children/<runId>.jsonl` for `read` and disk-backed `resume`.
3. **Live Parent MCP Bridge (`mcp-bridge.ts`):** Children reuse the parent's already-connected MCP tools (`ctx.tools` + `pi.getAllTools()` + `pi.getPendingNamespaces()`) with **0 ms cold start**, **0 duplicate stdio processes**, and **exact preservation of `codemode`, `deferred`, and `direct` exposure** (with scoped fallback only when a different repo's trusted `.pi/mcp.json` adds extra servers).
4. **Byte-Exact Cache-Warm Fork (`fork.ts`):** `context: "fork"` shares the parent's KV cache (~90%+ cache-read hit on Turn 1) via verbatim thinking preservation, deterministic sibling synthetic `toolResult`s for open parent `toolCall`s, `context_with_system` prefix lock, `tool_call` allowlist enforcement, same-model session affinity, automatic compaction release, and `PI_CACHE_RETENTION="short"` (5m TTL).
5. **3-Tier Skills (`resources.ts`):** Discovers `~/.pi/agent/skills`, `~/.agents/skills`, and (when trusted) `.pi/skills` and ancestor `.agents/skills` via a cached `ChildResourceLoader`. Supports `skills: "none"` (0 tokens), scoped `<available_skills>`, and per-call `skills: [...]` direct `SKILL.md` body pre-injection (≤3 skills, ≤16 KB) to skip a wasted `read` turn.
6. **4-Way Extension Model:** Fresh built-ins (`codemode`, `tool_search`), auto-inherited parent providers & virtual models, `bridgeParentTools` proxies (e.g., `bg_run`, `bg_job`), and opted-in headless extensions/guards — strictly excluding UI/notify/TTS/telemetry/self extensions. `pi-swarm` daemons explicitly opt in to the local telemetry extension for the daemon and their child sessions.
7. **First-Class `jj` + `git` Workspace Isolation (`workspace.ts`):** Detects `.jj` first (`jj workspace add` / `jj workspace forget`, never mutating `.git` in colocated repos), falls back to `git worktree add --detach` outside `.jj`, auto-cleans clean workspaces, and hands off diffs when changes exist.
8. **Runaway Prevention & Coalesced Concurrency:** Graceful wrap-up `session.steer()` at turn `maxTurns - 1`, zero-extra-turn `outputSchema` (`terminate: true`), 12 KB output cap with atomic spill-to-file, active-only semaphore that releases slots when parked in `waiting_children` / `waiting_parent`, `agent_before_settle` structured concurrency for nested parents and `print`/`json` roots, batch-coalesced background wakeups, and `ui_prompt_start`/`ui_prompt_end` deferral.
9. **Event-Sourced Swarms (`swarm-store.ts`, `swarm.ts`, `swarm-render.ts`):** Persistent named agent teams built on the same `SubagentCoordinator` execution engine (`ActiveSemaphore`, `executeChildSession`, `workspace.ts`). Single append-only `<sessionsDir>/<parentBase>/swarms/<swarmId>/events.jsonl` holds all roster/post/cursor/close events (zero split-brain). Structured `to: string[] | "all" | "coordinator"` routing with zero prose regex parsing (`to: "all"` is non-waking for workers), `contact_supervisor` suppressed in swarm workers, sleep-to-disk (0 MB RAM while `waiting`), quiet coordinator during peer collaboration, quiescence/budget wakeups, and `/swarm` TUI inspector + auto-hiding widget.

---

## 3. System Overview & Module Map

```mermaid
flowchart LR
  Parent["Parent Pi Session (index.ts)"] -->|"subagent & subagent_ops"| Coord["Coordinator (coordinator.ts)"]
  Agents["Agent Loader (agents.ts)"] -->|"frozen session snapshot"| Coord
  Bridge["Live MCP & Tool Bridge (mcp-bridge.ts)"] -->|"proxy ToolDefinitions + pending NS"| Runner["Child Runner (runner.ts)"]
  Res["Cached ChildResourceLoader (resources.ts)"] -->|"skills, contextFiles, extensions"| Runner
  Fork["Fork Engine (fork.ts)"] -->|"branched JSONL & prefix lock"| Runner
  Vcs["VCS Workspace (workspace.ts)"] -->|"jj workspace / git worktree"| Coord
  Coord -->|"active-only semaphore & createAgentSession"| Runner
  Runner -->|"agent_before_settle + contact_supervisor + usage"| Coord
  Coord -->|"pi.appendUsage + batch-coalesced sendMessage"| Parent
  Coord -->|"live snapshots"| UI["Renderers, Widget & /subagents Overlay (render.ts)"]
```

### Module Layout (`src/`)

| Module | Responsibility | Boundary |
|---|---|---|
| `types.ts` | Handle-owning `RunState` discriminated union, `SubagentRun`, `AgentProfile`, `SubagentsConfig`, bridge/workspace types | Pure types & constants only |
| `config.ts` | Load `~/.pi/agent/subagents.json` + trusted `<cwd>/.pi/subagents.json`, defaults, `tier` → model resolution | Pure config parsing |
| `agents.ts` | Discover user/project/built-in `.md` agents, parse frontmatter (new keys + legacy aliases), freeze static `<subagents>` catalog | Reads `.md` files with `parseFrontmatter`; zero subprocesses |
| `output.ts` | 12 KB head/tail truncation, atomic `<runDir>/output.md` spill, `<subagent_results>` digest, `Usage` bucket aggregation | Pure formatting & file spill |
| `workspace.ts` | `.jj` / `.git` detection, out-of-tree workspace create/inspect/cleanup (`jj workspace` first, `git worktree` fallback) | VCS CLI boundary only |
| `mcp-bridge.ts` | Snapshot live parent `ctx.tools` / `getAllTools()` / `getPendingNamespaces()`, preserve `codemode`/`deferred`/`direct` exposures, proxy calls & `bridgeParentTools` | Parent→child tool proxy; no UI |
| `resources.ts` | `ChildResourceLoader` (cached skills across `~/.agents/skills`, `~/.pi/agent/skills`, `.agents/skills`, `.pi/skills`; context files; inline `Extension` assembly) | Zero `DefaultResourceLoader.reload()` |
| `fork.ts` | Nested `children/<runId>` branched JSONL creation, deterministic sibling synthetic `toolResult`s, `context_with_system` prefix lock, `tool_call` enforcement, session affinity | Fork transcript & wire projection |
| `runner.ts` | Shared `ModelRuntime`, `SettingsManager.inMemory({ cacheWarming: "off" })`, `bash` `spawnHook` env injection, short cache retention, `maxTurns - 1` steer, `outputSchema` (`terminate: true`), `contact_supervisor`, `<docs>` strip, immediate disposal | Owns child `AgentSession` lifecycle |
| `coordinator.ts` | Active-only semaphore, `sa-N` registry, parent-child tree & cascade abort, `agent_before_settle` drain, batch-coalesced wakeups, `ui_prompt` deferral, mid-flight detach (`Alt+H`), disk resume, `pi.appendUsage()`, shutdown | Owns all mutable run state |
| `render.ts` | Inline `renderCall`/`renderResult` cards, auto-hiding `belowEditor` widget, custom message renderers, `/subagents` inspector overlay | Read/control view over coordinator |
| `swarm-store.ts` | Event-sourced `events.jsonl` log, pure `reduceSwarmEvents()` reducer, structured `to`/`wake` router, member cursor helpers | Pure state & append-only file log |
| `swarm.ts` | `SwarmManager`, `swarm` coordinator tool, `swarm_post`/`swarm_status` worker tools, sleep/wake orchestration, quiet coordinator + quiescence/budget guardrails | Thin orchestrator over `SubagentCoordinator` |
| `swarm-render.ts` | `swarm` tool cards, `swarm-update` message renderer, auto-hiding `belowEditor` swarm widget, `/swarm` inspector overlay | Read/control view over swarm manager |
| `swarm-daemon.ts` | Headless Pi swarm host over Unix domain socket (`daemon.sock`), buffered reactive `wait` notices, `defaultModel` pinning (`opencode-go/deepseek-v4.1-flash:max`), stale-PID pruning | Headless RPC boundary for external coordinators (e.g. Antigravity) |
| `bin/pi-swarm.mjs` | Zero-dep CLI client + `agent-run`-wrapped daemon launcher (`start`, `add`, `post`, `wait`, `status`, `board`, `diff`, `tail`, `model`, `kill`, `close`, `list`) | Thin CLI adapter |
| `index.ts` | Register `subagent`, `subagent_ops`, `swarm`, `/subagents`, `/subagent`, `/swarm`, `Alt+H`, and Pi lifecycle hooks (including session-switch reset) | Thin adapter |

---

## 4. Domain Model & State Machine

Live handles (`session`, `abortController`, `startedAt`) exist **only** in active `RunState` variants (`running`, `waiting_children`, `waiting_parent`). Terminal variants (`completed`, `failed`, `aborted`) and `queued` are pure data with zero live session references.

```mermaid
stateDiagram-v2
  [*] --> queued: enqueue when active slots == maxConcurrency
  [*] --> running: slot free
  queued --> running: slot acquired
  queued --> aborted: stop or shutdown
  running --> waiting_parent: contact_supervisor blocks (slot released, timer paused)
  waiting_parent --> running: reply resolved (slot reacquired, timer resumed)
  waiting_parent --> aborted: stop or shutdown
  running --> waiting_children: agent_before_settle / wait (slot released)
  waiting_children --> running: child batch/question or steer (slot reacquired)
  waiting_children --> aborted: stop or shutdown
  running --> completed: stopReason stop or length (dispose session)
  running --> failed: stopReason error or timeout (dispose session)
  running --> aborted: abort, maxTurns exceeded, or shutdown (dispose session)
  completed --> queued: resume via subagent({ id, task })
  failed --> queued: resume via subagent({ id, task })
  aborted --> queued: resume via subagent({ id, task })
```

---

## 5. Pi 1.10 Integration Contracts

1. **Tool Exposure & Worker Deadlock Prevention:** `subagent` is `exposure: "model-only"` so parent `codemode` scripts cannot hold a QuickJS worker slot (`DEFAULT_MAX_CODEMODE_WORKERS = 2`) while waiting on a child that also runs `codemode`. `subagent_ops` uses `exposure: "deferred"` when `tool_search` is active at startup, or `"model-only"` otherwise.
2. **Fork Transcript & Cache Alignment:** Parent assistant messages are copied verbatim (preserving Anthropic `thinkingSignature`, stripping only `redacted_thinking` and `context_edit` signatures). Any open `toolCall`s in the parent leaf get identical synthetic `toolResult`s so parallel sibling forks share the exact prefix hash. Child session files live under `<sessionsDir>/<parentBase>/children/<runId>/` so `pi -c` never picks a child session.
3. **Environment Isolation:** `process.env` is **never** mutated. Child shell markers (`PI_SUBAGENT_CHILD=1`, `PI_SUBAGENT_DEPTH`, `PI_SUBAGENT_PARENT_SESSION`) are injected via `createBashToolDefinition(cwd, { spawnHook })`, and `PI_CACHE_RETENTION` is scoped per child by wrapping `session.agent.streamFunction` `options.env`.
4. **Usage & Telemetry:** Foreground runs return summed `Usage` on `AgentToolResult.usage` (automatically recorded by Pi and `telemetry`). Background and detached runs call `pi.appendUsage({ kind: "subagent", provider, model, usage, note })` on terminal settlement. Regular subagent children do not load the telemetry extension; `pi-swarm` daemons explicitly pass it as an `extraChildExtensions` path to the daemon and worker sessions, and telemetry dedupes parent usage entries once child LLM calls exist.
5. **Packaging:** `package.json` declares `@earendil-works/*` and `typebox` strictly in `peerDependencies` (with `"*"`), never in `dependencies`.

---

## 6. Verification Matrix

All automated checks run against real `createAgentSession()` + `@earendil-works/pi-ai` `fauxProvider()` under `systemd-run --user --scope --quiet -p MemoryMax=8G -p MemorySwapMax=0`:

1. **Config & Agent Discovery (`test/agents-config.test.ts`):** New & legacy frontmatter keys, aliases, model tiers, frozen catalog formatting.
2. **VCS Isolation (`test/workspace.test.ts`):** `jj workspace add` / diff / auto-cleanup in temp colocated `.jj` repo (zero mutating `git` calls) + `git worktree` fallback.
3. **Cache, Fork & Runner (`test/runner-cache.test.ts`):** Zero `computeCacheWaste()` on parent custom provider, byte-exact parallel sibling fork prefix + tool blocking, short cache retention without `process.env` mutation, `stopReason` handling, `maxTurns - 1` wrap-up steer, `terminate: true` `outputSchema`, immediate disposal + disk resume.
4. **MCP, Skills & Extensions (`test/mcp-skills-extensions.test.ts`):** Live Parent MCP Bridge preserving `direct`/`deferred`/`codemode`/`hidden` + pending namespace mirroring, 3-tier skill discovery (`~/.agents/skills`) & pre-injection, `bridgeParentTools` + headless child extension `session_shutdown`.
5. **Concurrency & Lifecycle (`test/concurrency.test.ts`):** Active-only semaphore deadlock freedom, `agent_before_settle` drain + cascade abort, `contact_supervisor` + `reply`, batch-coalesced wakeups + `ui_prompt` deferral, mid-flight detach, usage attribution without double-counting.
6. **Root-Cause Regressions (`test/bugfixes.test.ts`):** Forked `mcp__*` + `outputSchema`, queued steer delivery, isolated workspace cleanup `cwd` reset, `wait` waking on `waiting_parent` + `AbortSignal`, explicit unknown `model` errors, `maxTurns: 1` `structured_output` retry, session-switch reset without clobbering prior transcripts, in-place `SKILL.md` cache invalidation.
7. **Swarms & Headless Bridge (`test/swarm-store.test.ts`, `test/swarm.test.ts`, `test/swarm-daemon.test.ts`):** Event-sourced replay + torn-line crash tolerance, structured `to` routing & non-waking worker `to: "all"`, suppressed `contact_supervisor`, peer-to-peer handoffs with 0 parent wakeups & 0 parent cache waste, sleep-to-disk disposal, persistent isolated `jj` workspaces across turns, `maxPosts` budget pause + single coordinator alert, waiting-member model switch, swarm TUI renderers/widget, and Unix-socket daemon RPC (`defaultModel` overriding `quber` tiers, reactive `wait`, clean close/prune).
8. **Real Pi Load Smoke Check (`test/pi-load-smoke.mjs`):** Load `./src/index.ts` via Pi `DefaultResourceLoader` and verify `subagent`, `subagent_ops`, `swarm` registration with zero extension errors, warnings, or shortcut conflicts.
