import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Provider } from "@earendil-works/pi-ai";
import {
	createEventBus,
	createExtensionRuntime,
	createSyntheticSourceInfo,
	loadProjectContextFiles,
	loadSkillsFromDir,
	stripFrontmatter,
	type EntryRenderer,
	type EventBus,
	type ExecOptions,
	type Extension,
	type ExtensionAPI,
	type ExtensionFactory,
	type ExtensionFlag,
	type ExtensionRuntime,
	type ExtensionVirtualModel,
	type LoadExtensionsResult,
	type MarkdownMessageType,
	type MarkdownTransformer,
	type MarkdownTransformerOptions,
	type MessageRenderer,
	type PromptTemplate,
	type ProviderConfig,
	type RegisteredCommand,
	type ResourceDiagnostic,
	type ResourceLoader,
	type Skill,
	type Theme,
	type ToolDefinition,
	type ToolNamespace,
	type ToolRendererResolver,
	type UsageRecord,
} from "@earendil-works/pi-coding-agent";

type ResourceExtensionPaths = Parameters<ResourceLoader["extendResources"]>[0];
import type { ContextFilesPolicy, SkillsPolicy } from "./types.ts";

const DEFAULT_MARKDOWN_MESSAGE_TYPES: readonly MarkdownMessageType[] = ["user", "assistant", "assistant-thinking"];

const AMBIENT_UI_EXTENSION_DENYLIST = [
	"notify",
	"pi-tts",
	"telemetry",
	"pi-telemetry",
	"pi-subagents",
	"subagent",
];

const MAX_PREINJECT_SKILLS = 3;
const MAX_PREINJECT_BYTES = 16 * 1024;
const SELF_REFERENTIAL_SKILL_NAMES = new Set(["subagent", "subagents", "pi-subagents"]);

interface SkillCacheEntry {
	stamp: string;
	skills: Skill[];
	diagnostics: ResourceDiagnostic[];
}

const skillCache = new Map<string, SkillCacheEntry>();

export function clearResourceCaches(): void {
	skillCache.clear();
}

function safeMtimeKey(dir: string): string {
	try {
		if (!existsSync(dir)) return "missing";
		const parts = [`d:${statSync(dir).mtimeMs}`];
		for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			const entryPath = join(dir, entry.name);
			if (entry.isDirectory() || entry.isSymbolicLink()) {
				const skillFile = join(entryPath, "SKILL.md");
				if (existsSync(skillFile)) {
					parts.push(`${entry.name}:${statSync(skillFile).mtimeMs}`);
				}
			} else if (entry.name.endsWith(".md")) {
				parts.push(`${entry.name}:${statSync(entryPath).mtimeMs}`);
			}
		}
		return parts.join(",");
	} catch {
		return "err";
	}
}

function collectProjectSkillDirs(cwd: string): Array<{ dir: string; source: string }> {
	const dirs: Array<{ dir: string; source: string }> = [];
	const home = resolve(homedir());
	const ancestors: string[] = [];

	let cur = resolve(cwd);
	while (true) {
		ancestors.unshift(cur);
		if (cur === home) break;
		if (existsSync(join(cur, ".jj")) || existsSync(join(cur, ".git"))) {
			break;
		}
		const parent = dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}

	for (const ancestor of ancestors) {
		dirs.push({ dir: join(ancestor, ".claude", "skills"), source: "project" });
	}
	for (const ancestor of ancestors) {
		dirs.push({ dir: join(ancestor, ".agents", "skills"), source: "project" });
	}
	dirs.push({ dir: join(resolve(cwd), ".pi", "skills"), source: "project" });
	return dirs;
}

/**
 * Cached 3-tier skill discovery across:
 * 1. `<agentDir>/skills` (`~/.pi/agent/skills`)
 * 2. `~/.agents/skills`
 * 3. (when trusted) ancestor `<dir>/.agents/skills` + `<cwd>/.pi/skills`
 */
export function discoverSkillsCached(options: {
	cwd: string;
	agentDir: string;
	projectTrusted: boolean;
	agentsSkillsHomeDir?: string;
}): { skills: Skill[]; diagnostics: ResourceDiagnostic[] } {
	const resolvedCwd = resolve(options.cwd);
	const resolvedAgentDir = resolve(options.agentDir);
	const globalAgentsSkillsDir = options.agentsSkillsHomeDir ?? join(homedir(), ".agents", "skills");

	const roots: Array<{ dir: string; source: string }> = [
		{ dir: join(resolvedAgentDir, "skills"), source: "user" },
		{ dir: globalAgentsSkillsDir, source: "user" },
	];
	if (options.projectTrusted) {
		roots.push(...collectProjectSkillDirs(resolvedCwd));
	}

	const cacheKey = `${resolvedCwd}::${resolvedAgentDir}::${options.projectTrusted}::${globalAgentsSkillsDir}`;
	const stamp = roots.map((r) => `${r.dir}=${safeMtimeKey(r.dir)}`).join("|");
	const cached = skillCache.get(cacheKey);
	if (cached && cached.stamp === stamp) {
		return { skills: cached.skills, diagnostics: cached.diagnostics };
	}

	const byName = new Map<string, Skill>();
	const diagnostics: ResourceDiagnostic[] = [];

	for (const root of roots) {
		if (!existsSync(root.dir)) continue;
		const loaded = loadSkillsFromDir({ dir: root.dir, source: root.source });
		diagnostics.push(...loaded.diagnostics);
		for (const skill of loaded.skills) {
			byName.set(skill.name, skill);
		}
	}

	const skills = [...byName.values()];
	skillCache.set(cacheKey, { stamp, skills, diagnostics });
	return { skills, diagnostics };
}

export interface ResolvedChildSkills {
	catalogSkills: Skill[];
	preinjectedXml?: string;
	preinjectedNames: string[];
}

function escapeXml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/"/g, "&quot;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

export function resolveChildSkills(options: {
	discovered: Skill[];
	agentPolicy: SkillsPolicy;
	callSkills?: string[];
	allowNestedSubagents: boolean;
}): ResolvedChildSkills {
	const eligible = options.allowNestedSubagents
		? options.discovered
		: options.discovered.filter((skill) => !SELF_REFERENTIAL_SKILL_NAMES.has(skill.name.toLowerCase()));

	const byName = new Map(eligible.map((skill) => [skill.name.toLowerCase(), skill]));

	if (options.callSkills && options.callSkills.length > 0) {
		const requested: Skill[] = [];
		const seen = new Set<string>();
		for (const rawName of options.callSkills) {
			const skill = byName.get(rawName.trim().toLowerCase());
			if (skill && !seen.has(skill.name)) {
				seen.add(skill.name);
				requested.push(skill);
			}
		}

		if (requested.length > 0 && requested.length <= MAX_PREINJECT_SKILLS) {
			const blocks: string[] = [];
			let totalBytes = 0;
			let fits = true;
			for (const skill of requested) {
				try {
					const raw = readFileSync(skill.filePath, "utf8");
					const body = stripFrontmatter(raw).trim();
					totalBytes += Buffer.byteLength(body, "utf8");
					if (totalBytes > MAX_PREINJECT_BYTES) {
						fits = false;
						break;
					}
					blocks.push(
						`<preloaded_skill name="${escapeXml(skill.name)}" base_dir="${escapeXml(skill.baseDir)}">\n${body}\n</preloaded_skill>`,
					);
				} catch {
					fits = false;
					break;
				}
			}
			if (fits && blocks.length > 0) {
				return {
					catalogSkills: [],
					preinjectedXml: blocks.join("\n\n"),
					preinjectedNames: requested.map((s) => s.name),
				};
			}
		}

		return {
			catalogSkills: requested,
			preinjectedNames: [],
		};
	}

	if (options.agentPolicy === "none") {
		return { catalogSkills: [], preinjectedNames: [] };
	}
	if (options.agentPolicy === "all") {
		return { catalogSkills: eligible, preinjectedNames: [] };
	}

	const allowed: Skill[] = [];
	const seen = new Set<string>();
	for (const rawName of options.agentPolicy) {
		const skill = byName.get(rawName.trim().toLowerCase());
		if (skill && !seen.has(skill.name)) {
			seen.add(skill.name);
			allowed.push(skill);
		}
	}
	return { catalogSkills: allowed, preinjectedNames: [] };
}

export function resolveChildContextFiles(options: {
	cwd: string;
	agentDir: string;
	policy: ContextFilesPolicy;
	mainRepoRoot?: string;
}): Array<{ path: string; content: string }> {
	if (options.policy === "none") return [];

	const files = loadProjectContextFiles({
		cwd: options.cwd,
		agentDir: options.agentDir,
	});

	let filtered = files;
	if (options.policy === "project") {
		const resolvedAgentDir = resolve(options.agentDir);
		filtered = filtered.filter((file) => dirname(resolve(file.path)) !== resolvedAgentDir);
	}

	// Deduplicate shadowed main repo context file when running inside an isolated jj workspace
	if (options.mainRepoRoot && resolve(options.mainRepoRoot) !== resolve(options.cwd)) {
		const mainRoot = resolve(options.mainRepoRoot);
		const cwdRoot = resolve(options.cwd);
		const hasWorkspaceContext = filtered.some((file) => dirname(resolve(file.path)) === cwdRoot);
		if (hasWorkspaceContext) {
			filtered = filtered.filter((file) => dirname(resolve(file.path)) !== mainRoot);
		}
	}

	return filtered;
}

export function isDeniedExtensionPath(extPath: string): boolean {
	const normalized = extPath.replace(/\\/g, "/").toLowerCase();
	const parts = normalized.split("/");
	const last = parts[parts.length - 1] ?? "";
	const stem = last.replace(/\.(ts|js|mts|mjs)$/, "");
	return AMBIENT_UI_EXTENSION_DENYLIST.some((denied) => {
		if (stem === denied) return true;
		return parts.includes(denied);
	});
}

function createEmptyExtension(extensionPath: string, resolvedPath: string, hidden = false): Extension {
	return {
		path: extensionPath,
		resolvedPath,
		hidden,
		sourceInfo: createSyntheticSourceInfo(extensionPath, {
			source: extensionPath.startsWith("<") ? "inline" : "local",
			baseDir: extensionPath.startsWith("<") ? undefined : dirname(resolvedPath),
		}),
		handlers: new Map(),
		tools: new Map(),
		messageRenderers: new Map(),
		entryRenderers: new Map(),
		commands: new Map(),
		flags: new Map(),
		shortcuts: new Map(),
	};
}

function createInlineExtensionAPI(
	extension: Extension,
	runtime: ExtensionRuntime,
	cwd: string,
	eventBus: EventBus,
): { api: ExtensionAPI; commit: () => void; discard: () => void } {
	const pendingFlagValues = new Map<string, boolean | string>();
	const pendingRuntimeChanges: Array<() => void> = [];
	const loadingUnsubscribers: Array<() => void> = [];
	let state: "loading" | "active" | "failed" = "loading";

	const assertActive = () => {
		if (state === "failed") {
			throw new Error(`Extension "${extension.path}" failed to load.`);
		}
		runtime.assertActive();
	};
	const applyRuntimeChange = (change: () => void) => {
		if (state === "loading") pendingRuntimeChanges.push(change);
		else change();
	};

	const api = {
		on(event: string, handler: (...args: unknown[]) => unknown): () => void {
			assertActive();
			const list = extension.handlers.get(event) ?? [];
			const wrapped = (...args: unknown[]) => handler(...args);
			list.push(wrapped as never);
			extension.handlers.set(event, list);
			return () => {
				const handlers = extension.handlers.get(event);
				if (!handlers) return;
				const idx = handlers.indexOf(wrapped as never);
				if (idx !== -1) handlers.splice(idx, 1);
				if (handlers.length === 0) extension.handlers.delete(event);
			};
		},
		registerTool(tool: ToolDefinition<any, any, any>): void {
			assertActive();
			extension.tools.set(tool.name, {
				definition: tool,
				sourceInfo: extension.sourceInfo,
			});
			runtime.refreshTools();
		},
		registerCommand(name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">): void {
			assertActive();
			extension.commands.set(name, {
				name,
				sourceInfo: extension.sourceInfo,
				...options,
			});
		},
		registerShortcut(shortcut, options): void {
			assertActive();
			extension.shortcuts.set(shortcut, { shortcut, extensionPath: extension.path, ...options });
		},
		registerFlag(name: string, options): void {
			assertActive();
			const flag: ExtensionFlag = { name, extensionPath: extension.path, ...options };
			extension.flags.set(name, flag);
			if (options.default !== undefined && !runtime.flagValues.has(name)) {
				if (state === "loading") {
					if (!pendingFlagValues.has(name)) pendingFlagValues.set(name, options.default);
				} else {
					runtime.flagValues.set(name, options.default);
				}
			}
		},
		getFlag(name: string) {
			assertActive();
			if (!extension.flags.has(name)) return undefined;
			return runtime.flagValues.has(name) ? runtime.flagValues.get(name) : pendingFlagValues.get(name);
		},
		registerMessageRenderer<T>(customType: string, renderer: MessageRenderer<T>): void {
			assertActive();
			extension.messageRenderers.set(customType, renderer as MessageRenderer);
		},
		registerMarkdownTransformer(transformer: MarkdownTransformer, options?: MarkdownTransformerOptions): void {
			assertActive();
			extension.markdownTransformer = {
				transformer,
				messageTypes: new Set(options?.messageTypes ?? DEFAULT_MARKDOWN_MESSAGE_TYPES),
			};
		},
		registerEntryRenderer<T>(customType: string, renderer: EntryRenderer<T>): void {
			assertActive();
			extension.entryRenderers ??= new Map();
			extension.entryRenderers.set(customType, renderer as EntryRenderer);
		},
		registerToolRenderer(resolver: ToolRendererResolver): void {
			assertActive();
			extension.toolRenderers ??= [];
			extension.toolRenderers.push(resolver);
		},
		sendMessage(message, options): void {
			assertActive();
			runtime.sendMessage(message, options);
		},
		sendUserMessage(content, options): void {
			assertActive();
			runtime.sendUserMessage(content, options);
		},
		appendEntry(customType: string, data?: unknown): void {
			assertActive();
			runtime.appendEntry(customType, data);
		},
		appendUsage(record: UsageRecord): void {
			assertActive();
			runtime.appendUsage(record);
		},
		setSessionName(name: string): void {
			assertActive();
			runtime.setSessionName(name);
		},
		getSessionName(): string | undefined {
			assertActive();
			return runtime.getSessionName();
		},
		setLabel(entryId: string, label: string | undefined): void {
			assertActive();
			runtime.setLabel(entryId, label);
		},
		async exec(command: string, args: string[], options?: ExecOptions) {
			assertActive();
			return new Promise((resolvePromise) => {
				execFile(
					command,
					args,
					{
						cwd: options?.cwd ?? cwd,
						signal: options?.signal,
						timeout: options?.timeout,
						maxBuffer: options?.maxBuffer ?? 10 * 1024 * 1024,
					},
					(err, stdout, stderr) => {
						const e = err as (NodeJS.ErrnoException & { code?: number | string; killed?: boolean }) | null;
						resolvePromise({
							stdout: stdout ?? "",
							stderr: stderr ?? "",
							code: e ? (typeof e.code === "number" ? e.code : 1) : 0,
							killed: Boolean(e?.killed),
							truncated: false,
						});
					},
				);
			});
		},
		getActiveTools(): string[] {
			assertActive();
			return runtime.getActiveTools();
		},
		getAllTools() {
			assertActive();
			return runtime.getAllTools();
		},
		registerPendingNamespace(namespace: ToolNamespace, ready: Promise<unknown>): void {
			assertActive();
			const entry = { namespace, ready: ready.then(() => undefined) };
			runtime.pendingNamespaces.set(namespace.name, entry);
			const end = () => {
				if (runtime.pendingNamespaces.get(namespace.name) === entry) {
					runtime.pendingNamespaces.delete(namespace.name);
				}
			};
			entry.ready.then(end, end);
		},
		getPendingNamespaces() {
			assertActive();
			return [...runtime.pendingNamespaces.values()];
		},
		getSettings() {
			assertActive();
			return runtime.getSettings();
		},
		setActiveTools(toolNames: string[]): void {
			assertActive();
			runtime.setActiveTools(toolNames);
		},
		getCommands() {
			assertActive();
			return runtime.getCommands();
		},
		setModel(model) {
			assertActive();
			return runtime.setModel(model);
		},
		getThinkingLevel() {
			assertActive();
			return runtime.getThinkingLevel();
		},
		setThinkingLevel(level) {
			assertActive();
			runtime.setThinkingLevel(level);
		},
		registerProvider(providerOrName: Provider | string, config?: ProviderConfig): void {
			assertActive();
			if (typeof providerOrName === "string") {
				if (!config) throw new Error("Provider config is required when registering by name");
				applyRuntimeChange(() => runtime.registerProvider(providerOrName, config, extension.path));
				return;
			}
			applyRuntimeChange(() => runtime.registerNativeProvider(providerOrName, extension.path));
		},
		unregisterProvider(name: string): void {
			assertActive();
			applyRuntimeChange(() => runtime.unregisterProvider(name, extension.path));
		},
		registerMcpServer(name: string, config): void {
			assertActive();
			applyRuntimeChange(() =>
				runtime.mcpServers.register({ name, config: structuredClone(config), extensionPath: extension.path }),
			);
		},
		unregisterMcpServer(name: string): void {
			assertActive();
			applyRuntimeChange(() => runtime.mcpServers.unregister(name, extension.path));
		},
		getMcpServers() {
			assertActive();
			return runtime.mcpServers.list();
		},
		registerVirtualModel<TState>(model: ExtensionVirtualModel<TState>): void {
			assertActive();
			const definition = {
				...model,
				route: (request: unknown) => model.route(request as never, runtime.createContext()),
			};
			applyRuntimeChange(() => runtime.registerVirtualModel(definition as never, extension.path));
		},
		unregisterVirtualModel(provider: string, id: string): void {
			assertActive();
			applyRuntimeChange(() => runtime.unregisterVirtualModel(provider, id));
		},
		events: {
			emit(channel: string, data?: unknown): void {
				assertActive();
				eventBus.emit(channel, data);
			},
			on(channel: string, handler: (data: unknown) => void | Promise<void>): () => void {
				assertActive();
				const reportingHandler = async (data: unknown) => {
					try {
						await handler(data);
					} catch (error) {
						runtime.reportError({
							extensionPath: extension.path,
							event: `events:${channel}`,
							error: error instanceof Error ? error.message : String(error),
							stack: error instanceof Error ? error.stack : undefined,
						});
					}
				};
				const unsubscribe = runtime.trackEventBusSubscription(eventBus.on(channel, reportingHandler));
				if (state === "loading") loadingUnsubscribers.push(unsubscribe);
				return unsubscribe;
			},
		},
	} as ExtensionAPI;

	return {
		api,
		commit: () => {
			if (state !== "loading") return;
			runtime.assertActive();
			for (const [name, value] of pendingFlagValues) {
				if (!runtime.flagValues.has(name)) runtime.flagValues.set(name, value);
			}
			for (const apply of pendingRuntimeChanges) apply();
			state = "active";
			pendingFlagValues.clear();
			pendingRuntimeChanges.length = 0;
			loadingUnsubscribers.length = 0;
		},
		discard: () => {
			if (state !== "loading") return;
			state = "failed";
			for (const unsub of loadingUnsubscribers) unsub();
			pendingFlagValues.clear();
			pendingRuntimeChanges.length = 0;
			loadingUnsubscribers.length = 0;
		},
	};
}

export async function initializeInlineExtension(options: {
	name: string;
	factory: ExtensionFactory;
	cwd: string;
	eventBus: EventBus;
	runtime: ExtensionRuntime;
	extensionPath?: string;
	hidden?: boolean;
}): Promise<Extension> {
	const extPath = options.extensionPath ?? `<inline:${options.name}>`;
	const extension = createEmptyExtension(extPath, extPath, options.hidden);
	const { api, commit, discard } = createInlineExtensionAPI(
		extension,
		options.runtime,
		options.cwd,
		options.eventBus,
	);
	try {
		await options.factory(api);
		commit();
	} catch (error) {
		discard();
		throw error;
	}
	return extension;
}

/**
 * Bind `pi.exec` onto a child extension if needed after `execCommand` isn't imported directly:
 * Note: `pi-coding-agent` uses `createBashToolDefinition` or `node:child_process` inside child extensions.
 */
export interface ChildResourceLoaderOptions {
	cwd: string;
	skills: Skill[];
	skillDiagnostics?: ResourceDiagnostic[];
	contextFiles: Array<{ path: string; content: string }>;
	systemPrompt?: string;
	appendSystemPrompt?: string[];
	inlineExtensions?: Array<{ name: string; factory: ExtensionFactory; hidden?: boolean }>;
	extensionPaths?: string[];
	/** Paths explicitly opted in by the host (bypasses the ambient UI/telemetry denylist). */
	explicitExtensionPaths?: string[];
}

export class ChildResourceLoader implements ResourceLoader {
	private readonly cwd: string;
	private skills: Skill[];
	private readonly skillDiagnostics: ResourceDiagnostic[];
	private readonly contextFiles: Array<{ path: string; content: string }>;
	private readonly systemPrompt: string | undefined;
	private readonly appendSystemPrompt: string[];
	private readonly inlineExtensions: Array<{ name: string; factory: ExtensionFactory; hidden?: boolean }>;
	private readonly extensionPaths: string[];
	private readonly explicitExtensionPaths: Set<string>;
	private extensionsResult: LoadExtensionsResult;
	private initialized = false;

	constructor(options: ChildResourceLoaderOptions) {
		this.cwd = resolve(options.cwd);
		this.skills = [...options.skills];
		this.skillDiagnostics = [...(options.skillDiagnostics ?? [])];
		this.contextFiles = [...options.contextFiles];
		this.systemPrompt = options.systemPrompt;
		this.appendSystemPrompt = [...(options.appendSystemPrompt ?? [])];
		this.inlineExtensions = [...(options.inlineExtensions ?? [])];
		this.extensionPaths = [...(options.extensionPaths ?? [])];
		this.explicitExtensionPaths = new Set(
			(options.explicitExtensionPaths ?? []).map((p) => resolve(this.cwd, p)),
		);
		this.extensionsResult = {
			extensions: [],
			errors: [],
			warnings: [],
			runtime: createExtensionRuntime(),
		};
	}

	async init(): Promise<void> {
		if (this.initialized) return;
		this.initialized = true;

		const eventBus = createEventBus();
		const runtime = createExtensionRuntime();
		const extensions: Extension[] = [];
		const errors: Array<{ path: string; error: string }> = [];

		for (const inline of this.inlineExtensions) {
			try {
				const ext = await initializeInlineExtension({
					name: inline.name,
					factory: inline.factory,
					cwd: this.cwd,
					eventBus,
					runtime,
					hidden: inline.hidden ?? true,
				});
				extensions.push(ext);
			} catch (err) {
				errors.push({
					path: `<inline:${inline.name}>`,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}

		for (const rawPath of this.extensionPaths) {
			const resolved = resolve(this.cwd, rawPath);
			if (!this.explicitExtensionPaths.has(resolved) && isDeniedExtensionPath(resolved)) continue;
			try {
				const mod = (await import(pathToFileURL(resolved).href)) as { default?: ExtensionFactory };
				if (typeof mod.default !== "function") {
					errors.push({ path: resolved, error: "Extension module does not export a default factory function" });
					continue;
				}
				const ext = await initializeInlineExtension({
					name: resolved,
					factory: mod.default,
					cwd: this.cwd,
					eventBus,
					runtime,
					extensionPath: resolved,
				});
				extensions.push(ext);
			} catch (err) {
				errors.push({
					path: resolved,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}

		this.extensionsResult = {
			extensions,
			errors,
			warnings: [],
			runtime,
		};
	}

	getExtensions(): LoadExtensionsResult {
		return this.extensionsResult;
	}

	getSkills(): { skills: Skill[]; diagnostics: ResourceDiagnostic[] } {
		return { skills: this.skills, diagnostics: this.skillDiagnostics };
	}

	getPrompts(): { prompts: PromptTemplate[]; diagnostics: ResourceDiagnostic[] } {
		return { prompts: [], diagnostics: [] };
	}

	getThemes(): { themes: Theme[]; diagnostics: ResourceDiagnostic[] } {
		return { themes: [], diagnostics: [] };
	}

	getAgentsFiles(): { agentsFiles: Array<{ path: string; content: string }> } {
		return { agentsFiles: this.contextFiles };
	}

	getSystemPrompt(): string | undefined {
		return this.systemPrompt;
	}

	getSystemPromptSource(): { path: string } | undefined {
		return undefined;
	}

	getAppendSystemPrompt(): string[] {
		return this.appendSystemPrompt;
	}

	getAppendSystemPromptSources(): Array<{ path: string }> {
		return [];
	}

	extendResources(paths: ResourceExtensionPaths): void {
		for (const entry of paths.skillPaths ?? []) {
			if (!existsSync(entry.path)) continue;
			const loaded = loadSkillsFromDir({ dir: entry.path, source: entry.metadata.source });
			this.skills.push(...loaded.skills);
			this.skillDiagnostics.push(...loaded.diagnostics);
		}
	}

	async reload(): Promise<void> {
		if (!this.initialized) {
			await this.init();
		}
	}
}
