# Configuration

`pi-subagents` works with zero configuration. Add JSON overrides when you need custom model tiers, concurrency limits, or opted-in child extensions.

## Config file locations

Configuration loads in this order (later files override earlier keys):

1. Built-in defaults in `src/config.ts`.
2. Global config at `<agentDir>/subagents.json` (normally `~/.pi/agent/subagents.json`).
3. Project config at `<cwd>/.pi/subagents.json`, loaded only when the project is trusted.

Malformed JSON files are ignored and fall back to the previous layer.

## `subagents.json` reference

| Key | Type | Default | Limits | Description |
|---|---|---|---|---|
| `defaultAgent` | `string` | `"general"` | Non-empty | Profile used when `subagent` or `swarm add` omits `agent`. |
| `disableBuiltins` | `boolean` | `false` | None | Disable `general`, `scout`, `reviewer`, and `oracle`. |
| `maxConcurrency` | `number` | `4` | 1 to 32 | Active child session slots. Waiting and queued runs do not hold a slot. |
| `maxDepth` | `number` | `2` | 1 to 8 | Maximum nested subagent depth from the root session. |
| `maxSpawnsPerTree` | `number` | `64` | 1 to 256 | Maximum total runs created under one root tree. |
| `defaultMaxTurns` | `number` | `60` | 1 to 500 | Default turn limit per run. |
| `defaultMaxOutputBytes` | `number` | `12288` | 512 to 524288 | Output cap in bytes before head/tail truncation and spill-to-file. |
| `childCacheRetention` | `"short" \| "long" \| "none"` | `"short"` | Enum | Scoped `PI_CACHE_RETENTION` value passed to each child stream call. |
| `completionCoalesceMs` | `number` | `250` | 0 to 30000 | Delay used to batch background completion wakeups into one message. |
| `defaultTimeoutSec` | `number` | `900` | 5 to 86400 | Default active execution timeout in seconds. |
| `tiers` | `object` | `{}` | Keys: `fast`, `standard`, `deep` | Maps tier names to model specifiers (`provider/id[:thinking]`). |
| `bridgeParentTools` | `string[]` | `[]` | Tool names | Parent tools proxied into child sessions. Empty by default so stateful tools do not cross sessions. |
| `childExtensions` | `string[]` | `[]` | Paths | Extra headless extension paths loaded in child sessions. |
| `swarmMaxMembers` | `number` | `8` | 1 to 32 | Maximum members allowed in one swarm. |
| `swarmDefaultMaxPosts` | `number` | `100` | 5 to 2000 | Default swarm board post budget. |
| `swarmDefaultMaxTurns` | `number` | `80` | 5 to 2000 | Default total turn budget across a swarm. |

Example `~/.pi/agent/subagents.json`:

```json
{
  "maxConcurrency": 4,
  "defaultMaxTurns": 60,
  "childCacheRetention": "short",
  "tiers": {
    "fast": "anthropic/claude-haiku-4-5:low",
    "standard": "anthropic/claude-sonnet-4-5:medium",
    "deep": "anthropic/claude-opus-4-5:high"
  }
}
```

## Model and thinking resolution

Model selection follows this precedence:

1. Per-call `model` argument.
2. Agent profile `model` field.
3. Agent profile `tier` field mapped through `config.tiers`.
4. Automatic provider tier lookup (`<parentProvider>-<tier>`) when `tier` is set without a `config.tiers` entry.
5. Parent session model.

Thinking level precedence is:

1. Per-call `thinking` argument.
2. `:thinking` suffix on the selected `model` or `tier` specifier (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`).
3. Parent session thinking level.

Model specifiers accept colons and slashes inside model IDs (for example `openrouter/qwen/qwen3:free:high`). An explicit per-call `model` that cannot be resolved returns an error instead of falling back silently.

## Child extensions and exclusions

`resources.ts` excludes ambient UI and self-referential extensions by default (`notify`, `pi-tts`, `telemetry`, `pi-telemetry`, `pi-subagents`, `subagent`). Headless extensions passed via `childExtensions` or agent `extensions` load explicitly. `pi-swarm` daemons explicitly opt into a local telemetry extension when present (see [Environment variables](#environment-variables)).

## Environment variables

Variables set by `runner.ts` inside child `bash` calls (never mutating parent `process.env`):

- `PI_SUBAGENT_CHILD`: always `"1"` inside child shells.
- `PI_SUBAGENT_DEPTH`: nesting depth (`"1"` for direct children).
- `PI_SUBAGENT_PARENT_SESSION`: parent session ID.
- `PI_CACHE_RETENTION`: scoped per child on stream options from `childCacheRetention`.

Variables read by `pi-swarm` and `src/telemetry.ts`:

- `PI_SWARM_STATE_DIR`: overrides the daemon state directory (default `~/.cache/pi-swarm/instances`).
- `PI_NODE_MODULES`: explicit path to the `node_modules` directory containing `@earendil-works/pi-coding-agent` for `pi-swarm`.
- `PI_SWARM_NO_AGENT_RUN`: set to `"1"` to launch the daemon with Node directly instead of wrapping with `agent-run`.
- `PI_SWARM_NO_TELEMETRY`: set to `"1"` to skip loading the local telemetry extension in `pi-swarm`.
- `PI_SWARM_TELEMETRY_EXTENSION`: explicit path to a telemetry extension entry file for `pi-swarm`.

## On-disk file layout

Paths relative to the parent session file `<sessionsDir>/<parentBase>.jsonl`:

- Child transcripts: `<sessionsDir>/<parentBase>/children/<runId>.jsonl`.
- Spilled large outputs: `<sessionsDir>/<parentBase>/children/<runId>/output.md` (or `output-<attempt>.md` on resumed attempts).
- Swarm event logs: `<sessionsDir>/<parentBase>/swarms/<swarmId>/events.jsonl`.

Other runtime directories:

- Isolated workspaces: `<tmpdir>/pi-subagents-workspaces/<sha256-12-of-repoRoot>/<safeRunId>`.
- Headless daemon instances: `~/.cache/pi-swarm/instances/<id>/` containing `daemon.sock`, `meta.json`, and `daemon.log`.
