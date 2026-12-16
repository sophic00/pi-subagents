import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fauxProvider, type FauxProviderHandle, type RegisterFauxProviderOptions } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ExtensionFactory,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";

export async function computeCacheWaste(entries: SessionEntry[], models: ModelRuntime): Promise<{
	missedTokens: number;
	missedCost: number;
	missCount: number;
}> {
	const installRoot = join(homedir(), ".pi", "agent", "install");
	const curFile = join(installRoot, "current-version");
	const version = existsSync(curFile) ? readFileSync(curFile, "utf8").trim() || "1.10.0" : "1.10.0";
	const modPath = join(
		installRoot,
		"releases",
		version,
		"node_modules",
		"@earendil-works",
		"pi-coding-agent",
		"dist",
		"core",
		"cache-stats.js",
	);
	const mod = (await import(pathToFileURL(modPath).href)) as {
		computeCacheWaste: (e: SessionEntry[], m: ModelRuntime) => {
			missedTokens: number;
			missedCost: number;
			missCount: number;
		};
	};
	return mod.computeCacheWaste(entries, models);
}

export function makeTempDir(prefix = "pi-subagents-test-"): string {
	return mkdtempSync(join(tmpdir(), prefix));
}

export function cleanupTempDir(dir: string): void {
	rmSync(dir, { recursive: true, force: true });
}

export async function createFauxRuntime(
	options: RegisterFauxProviderOptions = {},
): Promise<{ runtime: ModelRuntime; faux: FauxProviderHandle }> {
	const faux = fauxProvider({
		provider: options.provider ?? "faux",
		api: options.api ?? "faux-api",
		models: options.models ?? [
			{
				id: "faux-model",
				name: "Faux Model",
				reasoning: true,
				cost: { input: 2.0, output: 10.0, cacheRead: 0.1, cacheWrite: 2.5 },
				contextWindow: 128_000,
				maxTokens: 8192,
			},
		],
		...options,
	});
	const emptyCredDir = makeTempDir("pi-faux-auth-");
	const runtime = await ModelRuntime.create({
		refreshOnCreate: false,
		authPath: join(emptyCredDir, "auth.json"),
		modelsPath: null,
	});
	runtime.registerNativeProvider(faux.provider);
	await runtime.refresh({ allowNetwork: false });
	return { runtime, faux };
}

export async function createTestParentSession(options: {
	cwd: string;
	agentDir: string;
	runtime: ModelRuntime;
	model?: ReturnType<FauxProviderHandle["getModel"]>;
	extensions?: ExtensionFactory[];
	additionalExtensionPaths?: string[];
	tools?: string[];
	sessionManager?: SessionManager;
	settings?: Record<string, unknown>;
	projectTrusted?: boolean;
	mode?: "print" | "tui" | "json";
}) {
	const settingsManager = SettingsManager.inMemory(
		{
			cacheWarming: "off",
			...(options.settings ?? {}),
		} as any,
		{ projectTrusted: options.projectTrusted ?? true },
	);
	const resourceLoader = new DefaultResourceLoader({
		cwd: options.cwd,
		agentDir: options.agentDir,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
		extensionFactories: options.extensions,
		additionalExtensionPaths: options.additionalExtensionPaths,
	});
	await resourceLoader.reload();
	const res = await createAgentSession({
		cwd: options.cwd,
		agentDir: options.agentDir,
		modelRuntime: options.runtime,
		model: options.model,
		...(options.tools ? { tools: options.tools } : {}),
		resourceLoader,
		settingsManager,
		sessionManager: options.sessionManager ?? SessionManager.inMemory(options.cwd),
	});
	await res.session.bindExtensions({ mode: options.mode ?? "print" });
	return res;
}
