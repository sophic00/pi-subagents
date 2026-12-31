# Agents

An agent profile is a named preset that sets a subagent's system prompt, model or tier, tool allowlist, skill policy, MCP policy, and execution limits.

## Built-in profiles

Four built-in profiles load unless `disableBuiltins` is `true` in `subagents.json`.

| Name | Aliases | Tier | Default tools | Context / skills / MCP | Purpose |
|---|---|---|---|---|---|
| `general` | `delegate`, `general-purpose` | Session default | `read`, `grep`, `find`, `ls`, `bash`, `edit`, `write`, `codemode`, `tool_search`, `subagent`, `subagent_ops` | `fresh` / `all` / `inherit` | General coding, research, and execution (`contact_supervisor` and nested subagents enabled, 1200s timeout). |
| `scout` | `explore`, `recon` | `fast` | `read`, `grep`, `find`, `ls`, `codemode` | `fresh` / `none` / `none` | Read-only codebase recon (25 turns, 600s timeout, 10 KB output cap). |
| `reviewer` | `review` | `standard` | `read`, `grep`, `find`, `ls`, `bash`, `codemode` | `fresh` / `none` / `none` | Read-only code review for bugs, edge cases, and regressions (600s timeout). |
| `oracle` | `advisor` | `deep` | `read`, `grep`, `find`, `ls`, `codemode` | `fresh` / `none` / `none` | Read-only architecture, debugging, and second-opinion analysis (600s timeout). |

## Discovery and precedence

Profiles are discovered from three layers in this order (later layers override earlier layers with the same case-insensitive `name`):

1. Built-in profiles (`general`, `scout`, `reviewer`, `oracle`).
2. User profiles in `<agentDir>/agents/*.md` (normally `~/.pi/agent/agents/*.md`).
3. Project profiles in `<cwd>/.pi/agents/*.md`, loaded only when the project is trusted.

If a project is untrusted and contains `.pi/agents/*.md`, Pi prompts you to approve loading those agents when the session starts in UI mode.

## Create a custom agent

1. Create a Markdown file in `~/.pi/agent/agents/` (for all projects) or `.pi/agents/` (for one trusted repository).
2. Add YAML frontmatter and write the agent instructions in the Markdown body.

```markdown
---
name: security-reviewer
description: Read-only security review for auth, input validation, and secret handling.
tier: deep
tools: [read, grep, find, ls, codemode]
skills: none
mcp: none
maxTurns: 30
timeoutSec: 300
---

Inspect the requested files for injection, broken access control, and leaked credentials.
Cite exact file paths and line numbers. Do not modify files.
```

3. Restart Pi or run `/reload`. The static turn-0 `<subagents>` catalog is frozen at session start and updates on reload.

If you omit `name`, the filename without `.md` becomes the agent name.

## Frontmatter reference

All fields are optional. Unset fields fall back to the defaults listed below.

| Key | Type | Default | Description |
|---|---|---|---|
| `name` | `string` | File basename | Unique profile name used by `subagent({ agent })`. |
| `description` | `string` | `"<name> subagent"` | Short line shown in the turn-0 `<subagents>` catalog. |
| `advertise` | `boolean` | `true` | Set `false` to hide the profile from the catalog while keeping it callable by name. |
| `aliases` | `string[]` or CSV | `[]` | Alternate names resolved when no primary profile matches. |
| `model` | `string` | Unset | Model specifier in `provider/id[:thinking]` or `id[:thinking]` format. |
| `tier` | `"fast" \| "standard" \| "deep"` | Unset | Maps through `tiers` in `subagents.json` or auto-tries `<provider>-<tier>`. |
| `tools` | `string[]`, CSV, or `"inherit"` | Unset | Tool allowlist. Including `contact_supervisor` enables supervisor escalation. |
| `excludeTools` | `string[]` or CSV | `[]` | Tools removed from the child session after allowlist filtering. |
| `context` | `"fresh" \| "fork"` | `"fresh"` | History mode. Legacy alias: `defaultContext`. |
| `contextFiles` | `"all" \| "project" \| "none"` or `boolean` | `"all"` | Which instruction files (`AGENTS.md`, `CLAUDE.md`) load. Legacy alias: `inheritProjectContext`. |
| `skills` | `"none" \| "all" \| string[]` or `boolean` | `"none"` | Skill discovery scope. Legacy alias: `inheritSkills`. |
| `mcp` | `"none" \| "inherit" \| string[]` or `boolean` | `"none"` | Live parent MCP bridge policy. Accepts server names or `server/tool` entries. |
| `systemPromptMode` | `"append" \| "replace"` | `"append"` | Append the body to Pi's system prompt or replace it. |
| `extensions` | `string[]` or CSV | `[]` | Extra headless child extension paths opted in for this profile. |
| `allowNestedSubagents` | `boolean` | `false` (or `true` if `tools` lists `subagent`) | Exposes `subagent` and `subagent_ops` to the child until `maxDepth`. |
| `isolate` | `boolean` | `false` | Always run this profile in an isolated `jj` workspace or `git` worktree. |
| `includePiDocs` | `boolean` | `false` | Keep Pi's `<docs>` section on `fresh` children (stripped by default). |
| `maxTurns` | positive integer | Config `defaultMaxTurns` | Per-run turn limit. Wrap-up steering fires at `maxTurns - 1`. |
| `timeoutSec` | positive integer | Config `defaultTimeoutSec` | Active execution timeout in seconds (paused while waiting on parent or children). |
| `maxOutputBytes` | positive integer | Config `defaultMaxOutputBytes` | Output truncation threshold before spilling to `output.md`. |

## Legacy `tools` entries

When parsing `tools` in migrated profiles:

- `contact_supervisor` enables the `contact_supervisor` tool on background runs.
- `mcp:<spec>` adds `<spec>` to `mcp` unless `mcp: none` is explicitly set.
- `subagent` sets `allowNestedSubagents` to `true` unless `allowNestedSubagents` is explicitly set, and adds `subagent_ops`.
- `subagent_supervisor` and `bg_wait` are ignored because the coordinator and `subagent_ops` replace them.
