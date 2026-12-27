import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	DefaultResourceLoader,
	ExtensionRunner,
	getPackageDir,
	ModelRegistry,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { makeTempDir, cleanupTempDir } from "./helpers.ts";

const tempRoot = makeTempDir("pi-load-smoke-");
try {
	const settingsManager = SettingsManager.inMemory({}, { projectTrusted: true });
	const loader = new DefaultResourceLoader({
		cwd: process.cwd(),
		agentDir: tempRoot,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		additionalExtensionPaths: [resolve("src/index.ts")],
	});
	await loader.reload();
	const result = loader.getExtensions();
	assert.equal(result.errors.length, 0, `Unexpected extension errors: ${JSON.stringify(result.errors)}`);
	assert.equal(result.warnings?.length ?? 0, 0, `Unexpected extension warnings: ${JSON.stringify(result.warnings)}`);
	const loadedExt = result.extensions.find((ext) => ext.path.endsWith("src/index.ts"));
	assert.ok(loadedExt, "Expected src/index.ts to load");
	assert.ok(loadedExt.tools.has("subagent"), "Expected subagent tool to be registered");
	assert.ok(loadedExt.tools.has("subagent_ops"), "Expected subagent_ops tool to be registered");
	assert.ok(loadedExt.tools.has("swarm"), "Expected swarm tool to be registered");

	const keybindingsMod = await import(pathToFileURL(join(getPackageDir(), "dist/core/keybindings.js")).href);
	const keybindings = keybindingsMod.KeybindingsManager.create(tempRoot);
	const modelRuntime = await ModelRuntime.create({
		refreshOnCreate: false,
		authPath: join(tempRoot, "auth.json"),
		modelsPath: null,
	});
	const runner = new ExtensionRunner(
		result.extensions,
		result.runtime,
		process.cwd(),
		SessionManager.inMemory(),
		new ModelRegistry(modelRuntime),
	);
	runner.getShortcuts(keybindings.getEffectiveConfig());
	assert.deepEqual(
		runner.getShortcutDiagnostics(),
		[],
		`Unexpected shortcut diagnostics: ${JSON.stringify(runner.getShortcutDiagnostics())}`,
	);

	console.log("pi-load-smoke OK:", [...loadedExt.tools.keys()].join(", "));
} finally {
	cleanupTempDir(tempRoot);
}
