# Changelog

## [0.1.1] - 2026-12-27

- Republished with clean `bin` path (`bin/pi-swarm.mjs`) and README re-indexing on npmjs.com.

## [0.1.0] - 2026-12-27

- Initial release of `@sophic00/pi-subagents` with in-process subagents, live parent MCP bridging, cache-warm forks, isolated `jj` and `git` workspaces, event-sourced swarms, and the `pi-swarm` daemon CLI.
- Added user documentation in `README.md` and `docs/`.
- Resolved Pi host modules dynamically across managed installs, `PATH`, and global npm installs in `bin/pi-swarm.mjs` (with `PI_NODE_MODULES` override).
