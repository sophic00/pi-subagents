# Documentation

Documentation is split by task type so each page serves one purpose.

## Tutorials

- [Getting started](getting-started.md): install the package locally, run your first subagent, and inspect background work.

## How-to guides

- [Agents](agents.md): create custom Markdown agent profiles and override built-in profiles.
- [Swarms and pi-swarm](swarms.md): coordinate named agent teams in Pi or through the headless `pi-swarm` CLI.
- [Publishing to npm and pi.dev](publishing.md): prepare `package.json`, publish to npm, and list the package on `https://pi.dev/packages`.

## Reference

- [Configuration](configuration.md): all `subagents.json` options, model tier resolution, environment variables, and disk paths.
- [Tools and commands](tools-and-commands.md): parameters for `subagent`, `subagent_ops`, `swarm`, child tools, slash commands, shortcuts, and inspector keys.

## Explanation

- [Comparison with other Pi subagent extensions](comparison.md): feature matrix, measured host baselines, and tradeoffs against five alternatives.

## Architecture and design

- [ARCHITECTURE.md](../ARCHITECTURE.md): module map, state machine, prompt-cache guarantees, and verification matrix.
- [DESIGN.md](../DESIGN.md): detailed design specification and historical measurements.
