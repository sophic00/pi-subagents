import assert from "node:assert/strict";
import { resolve } from "node:path";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";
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
	console.log("pi-load-smoke OK:", [...loadedExt.tools.keys()].join(", "));
} finally {
	cleanupTempDir(tempRoot);
}
