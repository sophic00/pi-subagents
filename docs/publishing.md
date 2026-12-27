# Publishing to npm and `pi.dev`

Pi packages are ordinary npm packages with a `pi` manifest in `package.json`. Adding the `"pi-package"` keyword makes a published npm package eligible for automatic discovery in the Pi package gallery at `https://pi.dev/packages`.

This repository is prepared to publish as `@sophic00/pi-subagents` under the MIT license.

## Remaining notes before publishing

- The unscoped npm name `"pi-subagents"` is already taken on npm, so `package.json` uses `"@sophic00/pi-subagents"` with `"publishConfig": { "access": "public" }`.
- `package.json` sets `"files"` so `npm publish` includes `src`, `bin`, `docs`, `README.md`, `ARCHITECTURE.md`, `LICENSE`, and `CHANGELOG.md` (excluding `test/`, `DESIGN.md`, and `tsconfig.json`).
- `bin/pi-swarm.mjs` resolves `@earendil-works/pi-coding-agent` from `PI_NODE_MODULES`, `PI_CODING_AGENT_DIR`, `~/.pi/agent/install`, the `pi` executable on `PATH`, and `npm root -g`.
- `src/swarm-daemon.ts` still defaults `DEFAULT_PI_SWARM_MODEL` to `"opencode-go/deepseek-v4.1-flash:max"`. External users should pass `--model` when they do not configure that provider.
- `src/telemetry.ts` skips loading when no local telemetry extension exists under `<agentDir>/extensions/telemetry`.
- `tsconfig.json` still points at `/home/vaibhav/.pi/agent/install/releases/1.12.0/` for local type checks and is excluded from the published tarball.

## 1. Keep `peerDependencies` intact

Keep all five host-provided packages strictly in `peerDependencies` with `"*"`. Never move them to `dependencies`, because duplicate copies break Pi's extension module mapping and trigger extension warnings:

- `@earendil-works/pi-agent-core`
- `@earendil-works/pi-ai`
- `@earendil-works/pi-coding-agent`
- `@earendil-works/pi-tui`
- `typebox`

Optional gallery preview fields under `pi` in `package.json`:

- `pi.image`: URL or relative path to a preview image shown on `https://pi.dev/packages`.
- `pi.video`: URL or relative path to a preview video shown on `https://pi.dev/packages`.
- `pi.changelogPath`: custom changelog path inside the package (defaults to `./CHANGELOG.md`. Set to `""` to disable).

## 2. Verify package contents and tests

1. Run the verification suite:

   ```bash
   npm run typecheck
   npm test
   npm run test:smoke
   ```

2. Inspect the exact tarball file list before publishing:

   ```bash
   npm pack --dry-run
   ```

   Confirm `test/`, `.jj/`, `.git/`, `DESIGN.md`, and `tsconfig.json` are excluded.

## 3. Publish to npm

1. Sign in to npm:

   ```bash
   npm login
   ```

2. Confirm your npm user:

   ```bash
   npm whoami
   ```

3. Publish publicly:

   ```bash
   npm publish --access public
   ```

No separate submission form is required for `https://pi.dev/packages`. Once published with `"keywords": ["pi-package"]` and a valid `pi` manifest, the Pi package gallery indexes the package from npm automatically during its sync cycle.

## 4. Verify installation from npm

1. Test a one-off launch without editing settings:

   ```bash
   pi -e npm:@sophic00/pi-subagents
   ```

2. Install permanently and verify `pi list`:

   ```bash
   pi install npm:@sophic00/pi-subagents
   pi list
   ```

3. For subsequent releases, bump `"version"` in `package.json`, add a matching `## [x.y.z]` section in `CHANGELOG.md`, and run `npm publish` again.

## Alternative: install from git

Because `https://github.com/sophic00/pi-subagents` is public, users can install directly from git without npm:

```bash
pi install git:github.com/sophic00/pi-subagents
```

Git installs work immediately once changes are pushed, though only npm packages carrying `"keywords": ["pi-package"]` appear in the `https://pi.dev/packages` gallery.
