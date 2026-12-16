# Pi Subagents — First-Principles Design for Pi 1.10+

> A fast, token-minimal, cache-aware subagent extension engineered specifically for `@earendil-works/pi-coding-agent` v1.10+, with first-class support for **Skills, MCP, Extensions, Codemode, Tool Search, `jj`/Git isolation, and Telemetry**.

---

## 1. Executive Summary & Design Thesis

Most existing subagent systems for coding agents suffer from one of two failure modes:

1. **Too primitive (process-per-call shells):** Spawning `pi --mode json -p` for every delegation pays cold-start latency, duplicates memory, re-spawns stdio MCP servers, loses OAuth/stateful MCP sessions, cannot resume or steer children, and drops prompt caches.
2. **Over-engineered god-tools (`pi-subagents` v0.90):** Cramming missions, cron schedules, watchdogs, acceptance-gate state machines, custom JS workflow runtimes, panes, remote machines, and agent CRUD into an 80-parameter tool schema forces ~2,500–4,500 tokens of prompt overhead, forces a hacky `subagents_enable` loader turn, duplicates Pi's own built-ins (`codemode`, `tool_search`, `bg-jobs`), mutates global `process.env`, and re-spawns `createMcpExtension()` per child with forced `direct` MCP exposure.

**Our core thesis:** Pi 1.10 already ships an extraordinarily capable runtime (`createAgentSession`, native parallel tool execution, `ExtensionToolContext.tools`, `ToolExposure`, `codemode`, `tool_search`, `SystemPromptSections` diffing, `context_with_system`, `before_provider_headers`, `agent_before_settle`, `terminate: true`, `AgentToolResult.usage`, and `pi.appendUsage`). The best Pi subagent extension **builds directly on these primitives instead of fighting or duplicating them**:

- **~400 tokens total upfront in the parent** — zero lazy-loader turn, zero prompt-cache invalidation on any provider (including custom `models.json` providers where mid-conversation system/tool updates are unsupported).
- **In-process `AgentSession` execution** for both foreground and background children — `<10 ms` startup, ~10 MB RAM per child instead of ~250 MB per Node/Bun subprocess, instant streaming, instant steering/cancellation.
- **Live Parent MCP Bridge** — children reuse the parent's already-connected MCP servers directly (0 ms cold start, 0 duplicate stdio processes, 0 OAuth re-auth) while **preserving `codemode` and `deferred` (`tool_search`) exposure** so MCP tool schemas never bloat child context.
- **Byte-exact Prompt Cache Sharing on `fork`** — forked children reuse the parent's warm KV cache (up to 90%+ cache-read hit, critical when cache writes cost 12.5×–25× more than cache reads), while short-lived children use 5-minute cache retention (`short`) instead of paying a 1-hour write surcharge.
- **Smart Progressive Skills** — full discovery across `~/.agents/skills`, `~/.pi/agent/skills`, `.agents/skills`, `.pi/skills`, and packages; zero skill tokens for narrow specialists; direct body pre-injection when the caller explicitly passes `skills: [...]` on a call (eliminating a wasted `read` turn).
- **Clean 4-way Extension Model** — separates built-ins (`codemode`, `tool_search`), auto-inherited providers/virtual models, bridged parent tools (e.g., `bg_run`/`bg_job`), and opted-in headless extensions/guards — while strictly excluding TUI/notification/TTS extensions.
- **First-class `jj` workspace isolation** — uses `jj workspace add/forget` in `.jj` repos (never running mutating `git` commands in colocated repos), falling back to `git worktree add --detach` only when `.jj` is absent.

---

## 2. Research Synthesis & Landscape Comparison

### 2.1 Verified Pi 1.10.0 Primitives & Real-World Gotchas

Everything in this design is anchored to verified internals of `/home/vaibhav/work/pi` (`v1.10.0`):

| Pi 1.10 Capability / Behavior | Verified Location | Design Implication |
|---|---|---|
| **Native parallel tool calls** | `packages/agent/src/agent-loop.ts` (`executeToolCallsParallel`) | Multiple `subagent(...)` calls in one assistant turn run concurrently by default. No `tasks: [...]` array schema needed. |
| **Live parent tools in `execute()`** | `core/extensions/runner.ts` (`createToolContext`), `extensions/mcp/tools.ts` | `ctx.tools` gives live `AgentTool` instances (all active `direct` + all `codemode`/`deferred` tools, including connected MCP tools whose `execute()` calls `McpServerConnection` directly without touching parent turn state). |
| **Tool exposure & `tool_search`** | `core/extensions/types.ts` (`ToolExposure`), `extensions/tool-search/tool.ts` | Auxiliary tools like `subagent_ops` can be registered `exposure: "deferred"` (0 upfront tokens when `tool_search` is active). `subagent` uses `exposure: "model-only"` to prevent QuickJS worker deadlocks. |
| **Codemode worker cap = 2** | `extensions/codemode/execute.ts` (`DEFAULT_MAX_CODEMODE_WORKERS = 2`) | Process-wide limit shared across sessions. Making `subagent` `model-only` guarantees a parent `codemode` script can never hold a worker slot while awaiting a child that also calls `codemode`. |
| **Custom provider cache collapse** | `packages/ai/src/api/anthropic-messages.ts`, `utils/transcript.ts` (`resolveTranscript`) | `supportsMidConvoSystemMessages` and `supportsMidConvoToolChanges` default to `false` on custom `models.json` providers (e.g., `quber`). Any mid-session system section or tool list mutation collapses into message 0 and **busts the entire prompt cache**. |
| **Exact request projection hooks** | `core/extensions/types.ts` (`context_with_system`, `before_provider_headers`, `before_provider_request`) | Lets forked children send the parent's byte-exact system prompt + tool list while injecting role/boundary instructions after the cached prefix, and forward same-model session-affinity headers. |
| **Zero-extra-turn structured output** | `docs/extensions.md`, `examples/extensions/structured-output.ts` (`terminate: true`) | A child's `structured_output` tool returning `terminate: true` ends the child loop immediately without paying for a follow-up LLM turn. |
| **Usage accounting + Telemetry** | `core/extensions/types.ts` (`AgentToolResult.usage`, `pi.appendUsage`), `telemetry/extension/src/collector.ts` | Foreground subagents return combined `usage` on `AgentToolResult`; background subagents call `pi.appendUsage({ kind: "subagent", ... })`. Telemetry automatically records both without loading telemetry inside child sessions (no double-counting). |
| **Non-recursive `pi -c` discovery** | `core/session-manager.ts`, `pi-subagents/src/shared/fork-context.js` | Placing child `.jsonl` files in `<sessionsDir>/<parentBase>/children/` prevents child writes from hijacking `pi -c` while preserving `header.parentSession`. |
| **Skill discovery paths** | `core/package-manager.ts` (`collectAncestorAgentsSkillDirs`) | Pi discovers skills from `~/.agents/skills`, `~/.pi/agent/skills`, `.agents/skills`, `.pi/skills`, and packages. A child loader must include `~/.agents/skills` (not just `agentDir/skills`). |
| **Global theme singleton** | `modes/interactive/theme/theme.ts` (`Symbol.for("@earendil-works/pi-coding-agent:theme")`) | In-process children must not call `initTheme()` when a host theme is already initialized. |
| **Short child cache retention** | `packages/ai/src/api/anthropic-messages.ts` (`resolveCacheRetention`) | Wrapping child `agent.streamFunction` to pass `options.env.PI_CACHE_RETENTION = "short"` scopes 5m cache TTL strictly to that child with zero `process.env` mutation. |

### 2.2 Comparison Against Existing Subagent Systems

| Dimension | Pi Example (`examples/subagent`) | `nicobailon/pi-subagents` v0.90 | OpenCode (`subagent.ts`) | Claude Code / Codex | **This Design** |
|---|---|---|---|---|---|
| **Execution model** | Subprocess (`pi --mode json`) | In-process (fg) + detached Node runner (bg) | In-process sessions | In-process / daemon sessions | **Unified in-process `AgentSession`** (optional subprocess escape hatch) |
| **Parent token overhead** | ~450 tok | ~1,500–4,500 tok (plus `subagents_enable` hack) | ~350 tok | ~400–600 tok | **~400 tok static** (0 deferred ops cost when `tool_search` active) |
| **Parent cache stability** | Good | Mutates active runs section & tool list mid-session | Good | Good | **Strict 0% parent cache busting** across all providers |
| **MCP in children** | Spawns fresh MCP per child | Spawns fresh `createMcpExtension()` + forces `direct` exposure (broke on Pi 1.10) | Shared session MCP | Shared MCP | **Live Parent MCP Bridge** preserving `codemode` / `deferred` / `direct` |
| **Skills in children** | Full global reload | Boolean inherit or CSV | Agent config | Progressive | **3-tier: `none`, scoped catalog, or per-call direct pre-injection** |
| **Extensions in children** | All ambient loaded | Complex allowlist + private `loader.loaded` hack + global `process.env` lock | Plugin-managed | N/A | **4-way clean separation** (no UI/TTS/notify pollution, no `process.env` mutation) |
| **Fork KV cache sharing** | No | Yes (`projectForkRequest` + session affinity) | Partial | Yes (Claude Code fork) | **Yes — byte-exact prefix + identical sibling synthetic `toolResult`s + short 5m TTL** |
| **Parallelism** | `tasks[]` array | Custom JS workflow worker (67 KB) + `acorn` | Native parallel tool calls | Native parallel calls | **Native Pi parallel tool calls** + semaphore + **coalesced batch wakeups** |
| **Workspace isolation** | None | `git worktree` only (mutates `.git`!) | None built-in | `git worktree` | **First-class `jj workspace` + `git worktree` fallback** |
| **Codebase footprint** | ~1.3k LOC | ~100+ files, 432 KB docs | ~450 LOC (core handles sessions) | Proprietary | **~12 focused modules (~2k LOC)** |

---

## 3. Tool Surface & Parent Token Budget

### 3.1 Minimal Two-Tool Surface

Only **two** tools exist, and in normal sessions only **one** is declared upfront:

#### Tool 1: `subagent` (Always active, `exposure: "model-only"`)

Handles launching a new subagent **and** continuing or steering an existing one via `id` (the same proven pattern OpenCode uses with `sessionID`).

```ts
const SubagentParams = Type.Object({
  agent: Type.Optional(Type.String({
    description: "Agent profile name (e.g. 'general', 'scout', 'reviewer'). Omit when resuming id.",
  })),
  task: Type.String({
    description: "Self-contained task prompt, or follow-up/steering message when id is set.",
  }),
  label: Type.Optional(Type.String({
    description: "Short 3-5 word UI label for this run.",
  })),
  id: Type.Optional(Type.String({
    description: "Existing run ID to resume (if idle) or steer (if running).",
  })),
  context: Type.Optional(StringEnum(["fresh", "fork"] as const, {
    description: "'fresh' (isolated, default) or 'fork' (inherits parent history via prompt cache).",
  })),
  background: Type.Optional(Type.Boolean({
    description: "Run asynchronously and notify automatically on completion. Default: false.",
  })),
  isolate: Type.Optional(Type.Boolean({
    description: "Run in an isolated jj workspace / git worktree (use for concurrent writers).",
  })),
  cwd: Type.Optional(Type.String({
    description: "Working directory override (ignored when isolate is true).",
  })),
  model: Type.Optional(Type.String({
    description: "Optional 'provider/id[:thinking]' override; omit to use agent/session default.",
  })),
  skills: Type.Optional(Type.Array(Type.String(), {
    description: "Optional skill names to preload into this run.",
  })),
  mcp: Type.Optional(Type.Array(Type.String(), {
    description: "Optional MCP servers or 'server/tool' allowlist ([] disables MCP).",
  })),
  outputSchema: Type.Optional(Type.Unsafe<Record<string, unknown>>({
    type: "object",
    description: "Optional JSON Schema; child terminates by returning validated JSON matching it.",
  })),
});
```

**Tool description (~85 tokens):**
> Delegate focused work to a child Pi session. Emit multiple `subagent` calls in one turn to run them in parallel. Pass `id` to continue a finished child or steer a running one. Use `context: "fork"` only when the child needs the full conversation history; prefer `"fresh"` for scouting, independent review, or clean-slate implementation. Use `isolate: true` whenever two concurrent agents edit the same repo. Background runs notify you automatically — never sleep or poll.

#### Tool 2: `subagent_ops` (`exposure: "deferred"` when `tool_search` is active, else active; `model-only`)

Only needed when managing background runs, supervisor replies, or isolated workspaces — **0 upfront tokens** in sessions that use `tool_search`!

```ts
const SubagentOpsParams = Type.Object({
  action: StringEnum(["list", "wait", "read", "reply", "stop", "cleanup"] as const, {
    description: "list runs, wait for id(s), read transcript/output tail, reply to contact_supervisor, stop running id, or cleanup isolated workspace.",
  }),
  id: Type.Optional(Type.String({ description: "Target run ID (omit on list/wait-all)." })),
  message: Type.Optional(Type.String({ description: "Reply text when action is 'reply'." })),
  questionId: Type.Optional(Type.String({ description: "Optional questionId when action is 'reply'." })),
  timeoutSec: Type.Optional(Type.Number({ description: "Max seconds to wait (default 60, max 300)." })),
  tailLines: Type.Optional(Type.Number({ description: "For read: lines from transcript/output tail (default 80)." })),
});
```

### 3.2 What We Deliberately Subtracted (and Why)

| Removed Feature | Why Removing It Improves Results & Saves Tokens |
|---|---|
| `subagents_enable` lazy loader | Eliminated by keeping `subagent` schema to ~330 tokens. Saves an entire parent LLM round-trip (50K–150K input tokens on long sessions!) and avoids cache misses on providers without `supportsMidConvoToolChanges`. |
| `tasks: [...]` & `chain: [...]` schema branches | Pi 1.10 runs multiple `subagent(...)` calls from one assistant turn in parallel natively. Adaptive chaining in the parent beats rigid `{previous}` string templates. |
| Custom JS workflow worker (`acorn` + `workflow-script-worker.cjs`) | 67 KB of custom sandbox complexity that duplicates Pi's architecture and confuses models with bespoke `runs.run/runs.lanes` syntax. |
| `<active_subagent_runs>` dynamic system prompt section | Mutates system prompt mid-session → triggers `collapseSystemMessages()` and **catastrophic prompt-cache misses** on custom providers (like `quber`). Live state belongs in the TUI widget, not the system prompt. |
| Missions, cron schedules, watchdog, panes, remote machines, agent CRUD tools | Separate concerns that bloated `pi-subagents` to 80+ tool parameters (and were disabled in user config anyway). Users edit `.md` agent files directly with `read`/`edit`/`write`. |

### 3.3 Parent Token Budget Comparison

| Component | `pi-subagents` v0.90 (full / compact) | **This Design** |
|---|---|---|
| Core tool schema + description | ~2,400 / ~1,400 tok (+ `bg_wait` + supervisor tools) | **~330 tok** |
| Management / control tool | Included in 80-param god schema | **0 tok** (`deferred` via `tool_search`) or ~110 tok fallback |
| Advertised agent roster (`<subagents>`) | ~150–400 tok | **~60–100 tok** (static at turn 0, 1 line/agent) |
| Dynamic prompt churn per turn | +50–200 tok + **cache bust on custom providers** | **0 tok, 0 cache misses** |
| Lazy activation penalty | 1 extra full-context parent turn when enabled | **0 extra turns** |
| **Total steady-state parent overhead** | **~2,600–4,500 tok + cache risk** | **~390–430 tok, 100% cache-stable** |

---

## 4. Cache-Stability & Context Architecture (`fresh` vs `fork`)

Prompt caching is the single largest cost lever in multi-agent systems (for example, on `quber-deep`: input = `$2.00/M`, cache write = `$2.50/M`, cache read = `$0.10/M` — a **25×** ratio between cache write and cache read).

### 4.1 Invariant #1 — Zero Parent Cache Invalidation

1. Register `subagent` (and static `<subagents>` section via `before_agent_start`) once at turn 0.
2. Snapshot the agent roster at session start (refreshed only on explicit `/reload` or new session, never on filesystem churn mid-conversation).
3. Never mutate `event.systemPromptOptions.sections` or call `pi.setActiveTools()` mid-session.
4. Background completions append normal messages via `pi.sendMessage(..., { triggerTurn: true, deliverAs: "followUp" })` at the tail of the transcript — keeping the entire prefix cached.

### 4.2 Fresh Context (`context: "fresh"`, Default)

Best for: codebase scouting, web research, independent/adversarial code review, focused implementation from a spec, or running on a cheaper/faster model tier (`tier: "fast"`).

Token optimizations applied to every fresh child:
- **Strip Pi `<docs>` section** (~250 tokens saved per child × turns) unless the agent sets `includePiDocs: true` or uses `systemPromptMode: "replace"`.
- **In-memory `SettingsManager` with `cacheWarming: "off"`**: constructs `SettingsManager.inMemory({ ...pi.getSettings(), cacheWarming: "off" }, { projectTrusted })` — eliminates settings disk I/O, blocks child writes to `settings.json`, and stops paid idle `CacheWarmer` timers.
- **Scoped `AGENTS.md` / `CLAUDE.md`** (`contextFiles: "all" | "project" | "none"`): defaults to `"all"` for coding/general agents (preserving user machine rules like `systemd-run` memory caps and `jj` workflow rules!) and `"none"` for pure data/extraction agents.
- **Scoped skills & MCP**: narrow agents like `scout` or `adversarial-reviewer` start with `skills: "none"` and `mcp: "none"` → tiny ~1.2K–2.5K token initial prompt instead of 8K–15K!
- **Short 5-minute cache TTL**: child `agent.streamFunction` wraps `options.env` with `PI_CACHE_RETENTION: "short"` so short-lived children pay 1.25× write instead of 2.0× 1-hour write.

### 4.3 Byte-Exact Cache-Warm Fork (`context: "fork"`)

Best for: second-opinion / `oracle` review of an ongoing investigation, parallel deep dives that all need 30+ turns of already-discovered context, or follow-up fixes referencing files the parent already read.

How we achieve a **~90%+ cache-read hit on Turn 1** (including across N parallel sibling forks):

```
Parent Prefix (CACHED on provider):
  [SystemMessage 0: Parent prompt + Parent tool declarations]
  [Turn 1..K: User / Assistant (w/ verbatim signed thinking) / ToolResult ...]
  [Turn K+1: Assistant (with open subagent toolCall(s))]
                    │
                    ▼  (Fork point — deterministic across all sibling forks!)
  [Synthetic ToolResult(s): identical byte-for-byte text for every open toolCall]
                    │
                    ▼  (Divergence point — ONLY uncached tokens!)
  [User message: <subagent_instructions> (role, allowed tools, boundary) + Task]
```

**Five mechanical rules that make this bulletproof on Pi 1.10:**
1. **Deterministic sibling synthetic `toolResult`s:** When the parent emits 3 parallel forked `subagent(...)` calls in Turn `K+1`, the parent's `AssistantMessage` is already persisted at `leafId` with 3 open `toolCall`s. Each forked child appends the **exact same deterministic placeholder `toolResult`** for every open `toolCall` (`"Delegated to subagent (context forked)."`). No provider rejects orphaned `tool_use` blocks, and sibling forks #2 and #3 hit cache even *through* the synthetic tool results.
2. **Verbatim thinking preservation:** Copy parent assistant messages verbatim (preserving valid Anthropic `thinkingSignature` blocks). Strip only `redacted_thinking` blocks and signed thinking inside `context_edit` replacements (matching Pi's transport safety rules).
3. **`context_with_system` prefix lock:** Inside the forked child's inline runtime extension, a `context_with_system` handler projects the inherited system messages and parent tool declarations **byte-unchanged** at the head of the request. The child's own role prompt, child boundary rules, and allowed-tool subset go in `<subagent_instructions>` prepended to the child's **first own user message** (after the cached prefix).
4. **Runtime tool enforcement:** Because the parent's tool declarations stay intact to preserve Anthropic's `tools → system → messages` cache hash, disallowed tools (e.g., `edit`/`write`/`bash` on a read-only forked reviewer) are blocked in the child's `tool_call` hook with a crisp message naming the allowed tools.
5. **Same-model session affinity & automatic compaction release:**
   - When the forked child runs on the **exact same `provider/model`** as the parent's last assistant message, forward the parent's session-affinity header (`x-session-affinity` / `x-session-id`) via `before_provider_headers` and `prompt_cache_key` via `before_provider_request` so load-balanced routers route to the cache-warm replica.
   - If the child runs on a *different* model, do **not** send parent session affinity (different models never share KV cache).
   - Once the child compacts past all inherited messages, automatically release the prefix lock and switch to the child's own lean system prompt.

---

## 5. First-Class Integration: MCP, Skills, Extensions, Codemode & `jj`/Git

### 5.1 MCP — Live Parent MCP Bridge (Zero Cold Start, Zero Schema Bloat)

This directly eliminates the #1 pain point of existing Pi subagent extensions (duplicate MCP spawns, OAuth breakage, forced `direct` exposure blowing up token budgets, and brittle internal hook hacks):

1. **Snapshot on launch:** Inside `subagent.execute(..., ctx)`, read:
   - Live callable tools from `ctx.tools` (every connected `mcp__*` tool + `list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`).
   - Full tool metadata (`exposure`, `namespace`, `annotations`, `promptGuidelines`, `outputSchema`) from `pi.getAllTools()`.
   - Still-connecting MCP namespaces from `pi.getPendingNamespaces()`.
2. **Filter by child MCP policy** (frontmatter `mcp:` or per-call `mcp:`):
   - `"inherit"` — all non-hidden parent MCP servers, preserving each tool's exact parent exposure (`direct`, `deferred`, `codemode`).
   - `["exa", "zdraw/get_board"]` — server-level or `server/tool` allowlist (supports optional `direct:exa/web_search_exa` promotion if an agent specifically wants direct exposure without `codemode`/`tool_search`).
   - `"none"` / `[]` — zero MCP tools, zero MCP prompt tokens.
3. **Bridge into child via an inline extension (`subagent:mcp-bridge`):**
   - Registers each allowed MCP tool on `childPi.registerTool(...)` with its **identical `name`, `parameters`, `outputSchema`, `exposure`, `namespace`, `annotations`**, and an `execute()` forwarding directly to the parent's live `AgentTool.execute(childToolCallId, params, childSignal, onUpdate)`.
   - Mirrors matching pending namespaces via `childPi.registerPendingNamespace(ns, ready)`. When `ready` resolves, registers newly-discovered parent tools onto `childPi` automatically.
   - Because `exposure` (`codemode` / `deferred` / `direct`) and `namespace` are preserved verbatim, the child's own `createCodemodeExtension()` and `createToolSearchExtension()` work **identically to the parent**:
     - Example with user's `mcp.json` (`exa` has `web_search_exa`/`web_fetch_exa` as `direct`, others `deferred`, `crawling_exa` `hidden`): a child with `mcp: ["exa"]` declares **only 2 direct MCP tools**, reaches `get_code_context_exa`/`agent_run` via `tool_search` or `codemode`, and never sees `crawling_exa`!
   - Works automatically with stdio servers, HTTP/OAuth servers, provider-token servers, stateful servers (Playwright, Blender), MCP resources, and servers registered dynamically by other extensions (`pi.registerMcpServer()`).
4. **Scoped fallback:** Only if a child runs in a *different* repository with its own trusted `.pi/mcp.json` declaring a server absent from the parent (or uses `isolatedProcess: true`), load `createMcpExtension()` scoped solely to those extra project servers.

### 5.2 Skills — Full Discovery + Smart Progressive Disclosure

- **Unified Discovery:** Discovers skills from every Pi 1.10 location:
  1. `~/.pi/agent/skills`
  2. `~/.agents/skills` (critical — holds user-installed Agent Skills)
  3. `<cwd>/.pi/skills` and ancestor `<dir>/.agents/skills` up to repo root (only when `ctx.isProjectTrusted()`)
  4. Package-contributed skills (via `DefaultPackageManager`)
  - Cached in memory keyed by `(cwd, agentDir, projectTrusted)` and invalidated on `/reload` or directory mtime change — **0 ms repeated disk scanning** on parallel launches.
- **Three Token-Efficient Modes:**
  1. **`skills: "none"`** (default for narrow specialists like `scout`, `reviewer`, `adversarial-reviewer`): **0 skill tokens**.
  2. **`skills: "all"`** (e.g., `general`) or **agent-level allowlist `skills: ["debug", "perf", "blast-radius"]`**: injects only the matched subset into Pi's standard `<available_skills>` XML catalog (progressive disclosure; child reads `SKILL.md` via `read` on demand; automatically strips self-referential subagent skills when `allowNestedSubagents` is false).
  3. **Explicit per-call `skills: ["blast-radius"]`** (≤ 3 skills, ≤ 16 KB total): **pre-injects the stripped `SKILL.md` body** (with `baseDir` for resolving relative scripts/references) directly into the child's initial prompt! This eliminates a full LLM round-trip where the child would otherwise burn a turn just calling `read(".../SKILL.md")`.

### 5.3 Extensions & Codemode — Clean 4-Way Classification

Instead of all-or-nothing ambient extension loading (which triggers desktop notifications, TTS speech, TUI clashes, and shared-module bugs), extensions are handled by category:

| Extension Category | Child Behavior | Rationale |
|---|---|---|
| **1. Built-in capabilities** (`codemode`, `tool_search`) | Fresh inline `createCodemodeExtension()` / `createToolSearchExtension()` per child whenever child tools/MCP use them. | Isolates `codemode-store` and `tool_search` activations to the child's own session branch. |
| **2. Providers & Virtual Models** | Auto-inherited from parent's `ModelRegistry` (reusing parent's live `ModelRuntime` via feature-checked extraction, or falling back to a single lazily created `ModelRuntime.create({ refreshOnCreate: false })` synced with registered providers). | Children immediately work with custom providers and virtual models without reloading provider extensions or re-parsing `models-store.json`. |
| **3. Functional Tool & Policy Extensions** (e.g., `bg-jobs`, `protected-paths`, `permission-gate`, custom domain tools) | Two clean paths:<br>• **Parent tool bridge** (`bridgeParentTools` config, e.g., `["bg_run", "bg_job"]`): child invokes parent's live tool without reloading the extension.<br>• **Explicit child load** (`childExtensions` global guards + agent `extensions: [...]`): loaded headless (`mode: "print"`, `hasUI: false`), fresh `EventBus`, guaranteed `session_shutdown` on dispose. | Security/policy guards apply consistently in children; domain tools work cleanly without duplicating stateful servers. Opt-in `isolatedProcess: true` escape hatch exists for misbehaving third-party extensions with module-global mutable state. |
| **4. UI / Ambient / Recursive Extensions** (`notify`, `pi-tts`, `telemetry`, status bars, `pi-subagents` itself) | **Never loaded in children.** | Zero spurious notifications/audio, zero TUI interference, zero telemetry double-counting, zero recursion loops. |

**Codemode Worker Safety:** Because `subagent` is `exposure: "model-only"`, a parent `codemode` script can never hold one of Pi's 2 QuickJS worker slots (`DEFAULT_MAX_CODEMODE_WORKERS = 2`) while waiting on a child. Parallel children running `codemode` naturally queue through Pi's built-in 2-worker FIFO pool (capping QuickJS memory to 512 MB max on a 15 GB machine; configurable via `PI_CODEMODE_MAX_WORKERS`).

### 5.4 Workspace Isolation — First-Class `jj` + `git` Fallback

Enforces the **"one writer per working tree"** invariant without ever corrupting colocated Jujutsu repos:

- **Detection order:**
  1. Walk up from `cwd` for `.jj` → **Jujutsu backend**:
     - Create: `jj workspace add <workRoot>/sa-<id> --name pi-sa-<id>` (starts at `@-` or current `@` depending on clean working copy; default `@` snapshot so child sees uncommitted parent work if desired, or configurable `baseRev`).
     - Inspect diff on completion: `jj -R <ws> diff --stat` + change ID.
     - Cleanup: `jj workspace forget pi-sa-<id>` + `rm -rf <ws>`.
     - **Never runs any mutating `git` command in a `.jj` repo.**
  2. Else walk up for `.git` → **Git worktree backend**:
     - Create: `git worktree add --detach <workRoot>/sa-<id> HEAD`.
     - Inspect diff on completion: `git -C <ws> status --short` + `git -C <ws> diff --stat`.
     - Cleanup: `git worktree remove --force <ws>`.
  3. Else → clear error (`isolate: true requires a jj or git repository`).
- **Auto-cleanup & Handoff:**
  - If the child modified **zero files**, automatically forget/remove the workspace on completion (zero disk clutter!).
  - If the child **made changes**, keep the workspace alive and include `{ workspacePath, vcs, revision, diffStat, changedFiles }` in the result so the parent can review, merge/squash, or discard via `subagent_ops({ action: "cleanup", id })` or `/subagents`.
- **Context file deduplication:** Inside a `jj` workspace or `git` worktree, load `AGENTS.md` from the workspace root + global `~/.pi/agent/AGENTS.md` without duplicating the main repo's shadowed `AGENTS.md`.

### 5.5 Telemetry & Usage Accounting

- **Foreground children:** Aggregate `usage` (`input`, `output`, `cacheRead`, `cacheWrite`, `reasoning`, `totalTokens`, `cost`) across all child `AssistantMessage`s and return it as `AgentToolResult.usage`. Pi core persists it on the parent's `toolResult` entry, updates the TUI footer & `/session`, and `telemetry` records it automatically via `tool_execution_end`.
- **Background children:** On child settlement, call `pi.appendUsage({ kind: "subagent", provider, model, usage, note: `${agent}:${id}` })`.
- **Child session lineage:** Every child session file is stored under `<sessionsDir>/<parentBase>/children/<runId>.jsonl` with `header.parentSession = parentSessionFile`, keeping `pi -c` pointed strictly at the user's parent session while preserving full inspectable transcripts.
- **Zero global `process.env` mutation:** Child marker variables (`PI_SUBAGENT_CHILD=1`, `PI_SUBAGENT_DEPTH=<n>`, `PI_SUBAGENT_PARENT_SESSION=<id>`) are injected exclusively via `createBashTool(cwd, { spawnHook })` into child shell processes — parallel launches run concurrently with zero mutex!

---

## 6. Execution Engine, Token-Saving Safeguards & Lifecycle

### 6.1 Handle-Owning Child State Machine & Immediate Disposal

Live runtime handles (`session`, `abortController`, `unsubscribe`, `startedAt`) live exclusively inside active variants of the `RunState` discriminated union — TypeScript guarantees terminal states hold **zero** references to `AgentSession` or unresolved callbacks (0 MB retained heap; disk-backed JSONL resume via `SessionManager.open` when needed):

```ts
type ActiveHandles = {
  session: AgentSession;
  abortController: AbortController;
  unsubscribe: () => void;
  startedAt: number;
};

type ChildRunState =
  | { status: "queued"; queuedAt: number }
  | ({ status: "running"; turns: number; activeTool?: string; detached: boolean } & ActiveHandles)
  | ({ status: "waiting_children"; waitingOn: string[]; detached: boolean } & ActiveHandles)
  | ({
      status: "waiting_parent";
      questionId: string;
      reason: "need_decision" | "interview_request";
      question: string;
      askedAt: number;
      resolve: (reply: string) => void;
      reject: (err: Error) => void;
      detached: boolean;
    } & ActiveHandles)
  | { status: "completed"; startedAt: number; endedAt: number; output: string; structured?: unknown; truncated: boolean; fullOutputPath?: string; transcriptFile?: string }
  | { status: "failed"; startedAt?: number; endedAt: number; error: string; partialOutput?: string; transcriptFile?: string }
  | { status: "aborted"; startedAt?: number; endedAt: number; partialOutput?: string; transcriptFile?: string };
```

### 6.2 Concurrency, Memory Protection & Runaway Prevention

1. **Active-only concurrency semaphore** (`maxConcurrency`, default `4`): protects 15 GB RAM machines when the parent emits many parallel `subagent(...)` calls; excess calls wait in FIFO order (shown as `queued` in UI). Crucially, runs parked in `waiting_children` or `waiting_parent` **release their semaphore slot immediately** and pause their active execution timeout, reacquiring a slot only when woken — eliminating thread-pool deadlock when nested parents wait on children.
2. **Graceful wrap-up steer instead of hard-kill:** Each child has a configurable `maxTurns` (default `30`). On turn `maxTurns - 1`, instead of killing the session and wasting 100% of spent tokens, the engine injects a steering message via `session.steer()`:
   > "Turn budget nearly exhausted (1 turn left). Stop exploring and immediately return your best findings, files inspected, changes made, and remaining gaps."
   Only if the child exceeds `maxTurns` does it cleanly abort and return partial output + resumable `id`.
3. **Output compression & spill-to-file:**
   - Default return cap to parent context: **12 KB (~3,000 tokens)** per child (configurable per agent; prevents 4 parallel subagents from dumping 200 KB into the parent!).
   - When truncated: keeps head + tail around an omission marker, writes full output to `<runDir>/output.md`, and appends a 1-line pointer (`Full output: <path> | Transcript: <sessionFile> | Resume: id="<id>"`).
   - Built-in child system prompt suffix enforces concise, evidence-backed reporting (no task restatement, no raw file dumps, exact `path:line` citations).
4. **Zero-extra-turn Structured Output (`outputSchema`):**
   - Registers an inline `structured_output` tool in the child with `parameters: outputSchema` and `terminate: true`.
   - Validates input against `outputSchema`; on validation failure, returns an error so the child fixes it in-place; on success, terminates immediately with **0 wasted follow-up turn**.
   - If the child finishes with prose instead of calling `structured_output`, `agent_before_settle` triggers at most **1** corrective continuation turn before failing cleanly.
5. **Coalesced Background Wakeups & UI Prompt Deferral:**
   - All `background: true` launches emitted in the same parent assistant turn share a `batchId`, and completions also coalesce over `completionCoalesceMs` (`250 ms`).
   - Single background run → wakes parent immediately on completion via `pi.sendMessage(..., { triggerTurn: true, deliverAs: "followUp" })`.
   - Multi-child background batch → accumulates finished children and delivers **one combined `<subagent_results>` wakeup** when the batch settles (cutting N expensive full-context parent turns down to **1**!).
   - Tracks `ui_prompt_start` / `ui_prompt_end` and defers root wakeups while a modal UI dialog/overlay is open, delivering them cleanly on `ui_prompt_end`.
   - On `agent_settled` with `event.aborted === true`, notifies the user if background subagent runs remain active without killing them.
6. **Optional `contact_supervisor` Q&A (Background Mode):**
   - Preserves compatibility with `~/.pi/agent/agents/general.md`: when an agent profile includes `contact_supervisor` and runs in `background: true` mode, registers `contact_supervisor` (`{ reason: "need_decision" | "interview_request" | "progress_update", message }`).
   - `progress_update` records to the run transcript and returns immediately; `need_decision` / `interview_request` parks the child in `waiting_parent`, releases its concurrency slot, wakes the parent with `{ customType: "subagent-question" }`, and resolves when the parent calls `subagent_ops({ action: "reply", id, questionId, message })` (or when the user replies in `/subagents`).
   - In foreground (`background: false`) mode, `contact_supervisor` is omitted (preventing deadlock) and a 1-line addendum tells the child to return any blocker or question in its final response.
7. **Structured Concurrency (`agent_before_settle`) & Nested Delegation:**
   - `allowNestedSubagents: false` by default (leaf specialists do the work).
   - Agents with `allowNestedSubagents: true` (e.g., `general`) receive `subagent` (and `subagent_ops`) with `depth = parentDepth + 1`, bounded by `maxDepth` (default `2`) and tree-wide `maxSpawnsPerTree` (default `16`).
   - Both nested parents and headless (`print` / `json`) root sessions attach `agent_before_settle` so any session that owns active descendants automatically drains/wakes on child questions or completion batches before settling — **zero orphaned grandchildren** and no manual `bg_wait` dance!
8. **Clean Teardown:**
   - Parent `session_shutdown` marks the coordinator `disposed = true`, clears batch timers, rejects pending `waiting_parent` promises, aborts all running children (bounded by 3s), emits `session_shutdown` on every child's `ExtensionRunner` (bounded by 5s), calls `session.dispose()` + `cleanupSessionResources(child.sessionId)`, and removes clean temporary workspaces.

---

## 7. Agent Profiles, Model Tiering & Configuration

### 7.1 Agent Definition Format (Drop-In Compatible with Existing `.md` Profiles)

Discovered from:
1. Project: `.pi/agents/*.md` (only when `ctx.isProjectTrusted()`, or with one-time `ctx.ui.confirm()` prompt!)
2. User: `~/.pi/agent/agents/*.md`
3. Optional minimal built-ins (toggleable via `disableBuiltins: true`): `general`, `scout`, `reviewer`, `oracle`.

Example agent file (`~/.pi/agent/agents/scout.md`):

```markdown
---
name: scout
description: Fast read-only codebase recon: relevant files, entry points, data flow, and risks.
tier: fast
tools: [read, grep, find, ls]
context: fresh
contextFiles: all
skills: none
mcp: none
maxTurns: 20
maxOutputBytes: 10240
---

Investigate the requested area quickly and thoroughly. Return only:
- Relevant files with exact `path:line-range`
- Key symbols, data flow, and invariants
- Concrete gaps or risks relevant to the task
Do not modify files. Do not pad with boilerplate.
```

**Supported frontmatter fields (clean, flat, typed, plus backward-compatible legacy aliases):**
- `name`, `description`, `advertise` (boolean, default `true`), `aliases` (CSV string or array)
- `model` (explicit `provider/id[:thinking]`) **or** `tier` (`"fast" | "standard" | "deep"`) — falls back to parent's active model & thinking level!
- `tools`: explicit tool names (CSV string or array, e.g., `[read, grep, find, ls, bash, edit, write, codemode, tool_search, bg_run, bg_job]`, supports `mcp:<server>` / `mcp:<server>/<tool>`) or `"inherit"`. Legacy `subagent_supervisor` and `bg_wait` entries are gracefully ignored; `subagent` grants `subagent_ops` when `allowNestedSubagents: true`.
- `excludeTools`: optional denylist
- `context` (alias `defaultContext`): `"fresh"` (default) | `"fork"`
- `contextFiles` (alias `inheritProjectContext: boolean`): `"all"` (default) | `"project"` | `"none"`
- `skills` (alias `inheritSkills: boolean`): `"none"` | `"all"` | `string[]`
- `mcp`: `"none"` | `"inherit"` | `string[]` (server names or `server/tool`)
- `systemPromptMode`: `"append"` (default) | `"replace"`
- `extensions`: `string[]` (explicit extra extension paths)
- `allowNestedSubagents`: boolean (default `false`)
- `isolate`: boolean (default `false`)
- `isolatedProcess`: boolean (default `false`, escape hatch for stateful third-party extensions)
- `includePiDocs`, `maxTurns`, `maxOutputBytes`

### 7.2 Minimal Global Config (`~/.pi/agent/subagents.json`)

```json
{
  "defaultAgent": "general",
  "disableBuiltins": false,
  "maxConcurrency": 4,
  "maxDepth": 2,
  "maxSpawnsPerTree": 16,
  "defaultMaxTurns": 30,
  "defaultMaxOutputBytes": 12288,
  "childCacheRetention": "short",
  "tiers": {
    "fast": "quber/quber-fast:medium",
    "standard": "quber/quber-standard:high",
    "deep": "quber/quber-deep:high"
  },
  "bridgeParentTools": ["bg_run", "bg_job"],
  "childExtensions": []
}
```

Notice what `tiers` unlocks: agent `.md` files stay **100% provider-agnostic** (`tier: fast`), while mapping cleanly to `quber-fast` (`$0.10/M`, **20× cheaper** than `quber-deep`!) when configured, or transparently inheriting the active session model when omitted!

---

## 8. TUI & Operator Ergonomics

1. **Compact Inline Tool Cards (`renderCall` / `renderResult`):**
   - **Collapsed (default):**
     `● scout [fresh · quber-fast] — Trace auth middleware (4 tools · 6.2s · 3.8k tok · $0.0004)`
     `  ↳ grep /verifyToken/ in src/auth` *(live updating while running)*
   - **Expanded (`Ctrl+O`):** recent tool steps, cache-hit ratio (`cache 94%`), cost breakdown, rendered Markdown response, isolated workspace diff summary (`jj: +42 -8 across 2 files`), and `id: sa-3` resume handle.
2. **Auto-Hiding Background Bar:**
   - Uses `ctx.ui.setWidget("subagents", ..., { placement: "belowEditor" })` **only while ≥1 background subagent is active**; clears completely when idle (zero persistent clutter).
3. **Mid-Flight Foreground Detach (`Alt+B`):**
   - Detaches an in-progress foreground subagent into the background without interrupting it (same ergonomic pattern as `bg-jobs`'s `Alt+G`), returning `{ id, status: "running", detached: true }` to the parent immediately.
4. **Interactive Inspector (`/subagents`):**
   - Overlay listing running and recent runs in the current session, with single-key actions: inspect full transcript (`Enter`), steer running child (`s`), abort (`k`), view isolated workspace diff (`d`), or clean up workspace (`c`).
5. **Direct User Invocation (`/subagent <agent> <prompt>`):**
   - Runs a specialist directly from the TUI without burning a parent LLM turn just to dispatch it, appending the result cleanly to the session if desired.

---

## 9. Clean Module Architecture & Implementation Plan

Total estimated footprint: **~12 focused TypeScript modules (~1,800–2,300 LOC)**, zero external runtime dependencies beyond Pi's virtual/host peer modules (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-agent-core`, `@earendil-works/pi-ai`, `@earendil-works/pi-tui`, `typebox`).

```
src/
├── index.ts                 # Extension entry: registers tools, commands, shortcuts, lifecycle hooks
├── types.ts                 # Discriminated unions for run state, agent config, launch plan, results
├── config.ts                # Loads ~/.pi/agent/subagents.json + .pi/subagents.json + tier resolution
├── agents.ts                # Discovers & parses user/project/builtin *.md agent definitions (cached)
├── resources.ts             # Custom fast ResourceLoader: cached skills (~/.agents/skills + .pi), contextFiles, extensions
├── mcp-bridge.ts            # Live Parent MCP Bridge + pending namespace mirroring + exposure preservation
├── fork.ts                  # Cache-warm fork builder: nested JSONL, sibling synthetic toolResults, context_with_system lock, session affinity
├── workspace.ts             # Isolated workspace manager: jj workspace add/forget + git worktree fallback + diff summary
├── runner.ts                # In-process AgentSession lifecycle, concurrency semaphore, wrap-up steer, structured output, usage rollup
├── coordinator.ts           # Background run registry, batch-coalesced parent wakeups, mid-flight detach, shutdown teardown
├── render.ts                # TUI tool renderers, auto-hiding background widget, /subagents inspector overlay
└── output.ts                # Output truncation (12 KB cap), spill-to-file persistence, XML formatting
```

### Verification Plan (Behavior Tests Against Real `AgentSession`)

Using Pi's `@earendil-works/pi-ai` faux provider + real `createAgentSession()` (no mock-only theater!):
1. **Cache stability test:** Run a multi-turn parent session with a custom-provider model (`supportsMidConvoSystemMessages: false`) launching foreground + background subagents; assert `computeCacheWaste()` = **0 missed tokens** on parent turns!
2. **Fork cache-hit test:** Fork 2 parallel subagents from a multi-turn parent with thinking blocks and open `subagent` `toolCall`s; assert both children send byte-identical leading system prompt + tools + inherited messages + identical synthetic `toolResult`s, and record a cache hit on Turn 1.
3. **MCP bridge test:** Attach a mock MCP server with mixed `direct`, `deferred`, `codemode`, and `hidden` tools to a parent session; spawn a child and verify: (a) 0 duplicate MCP server starts, (b) `direct` tool is declared, (c) `deferred`/`codemode` tools stay undeclared until `tool_search` or `codemode` invokes them, (d) `hidden` tool is unreachable.
4. **Skills test:** Verify discovery from `~/.agents/skills`, `skills: "none"` (0 skill tokens), scoped `<available_skills>`, and per-call `skills: ["foo"]` direct pre-injection.
5. **Workspace isolation test:** Verify `jj workspace add` + diff + auto-cleanup in a temp colocated `.jj` repo (asserting zero mutating git calls), and `git worktree add` fallback in a plain git repo.
6. **Batch wakeup & runaway steer test:** Launch 3 background subagents in 1 turn → assert parent wakes **once** with all 3 results; hit `maxTurns` → assert wrap-up steer runs on turn `N-1` and returns partial findings + resumable `id`.
7. **Usage & telemetry test:** Verify foreground `AgentToolResult.usage` and background `pi.appendUsage()` accurately sum child turns with zero double-counting.
