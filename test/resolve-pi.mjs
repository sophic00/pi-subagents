import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

function findPiNodeModulesDir() {
	const installRoot = join(homedir(), ".pi", "agent", "install");
	const currentFile = join(installRoot, "current-version");
	let version = "1.10.0";
	if (existsSync(currentFile)) {
		const read = readFileSync(currentFile, "utf8").trim();
		if (read) version = read;
	}
	const dir = join(installRoot, "releases", version, "node_modules");
	if (!existsSync(dir)) {
		throw new Error(`Pi node_modules not found at ${dir}`);
	}
	return dir;
}

const piNodeModules = findPiNodeModulesDir();
const piParentUrl = pathToFileURL(join(piNodeModules, "_resolve_anchor.mjs")).href;

const HOST_PACKAGES = [
	"@earendil-works/",
	"typebox",
	"@sinclair/typebox",
	"chalk",
];

function isHostPackage(specifier) {
	if (
		specifier.startsWith(".") ||
		specifier.startsWith("/") ||
		specifier.startsWith("node:") ||
		specifier.startsWith("file:")
	) {
		return false;
	}
	return HOST_PACKAGES.some((prefix) => specifier === prefix || specifier.startsWith(prefix));
}

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (isHostPackage(specifier)) {
			const mapped = specifier.startsWith("@sinclair/typebox")
				? specifier.replace("@sinclair/typebox", "typebox")
				: specifier;
			return nextResolve(mapped, {
				...context,
				parentURL: piParentUrl,
			});
		}
		return nextResolve(specifier, context);
	},
});
