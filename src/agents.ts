import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import type {
	AgentProfile,
	ContextFilesPolicy,
	ContextMode,
	McpPolicy,
	ModelTier,
	SkillsPolicy,
	SystemPromptMode,
} from "./types.ts";

const BUILTIN_AGENTS: AgentProfile[] = [
	{
		name: "general",
		description: "General-purpose coding, research, and execution subagent.",
		systemPrompt:
			"You are `general`: a focused engineering subagent. Inspect relevant files before editing, verify changes with real commands when appropriate, and cite exact file paths, line ranges, and observed command outputs.",
		advertise: true,
		aliases: ["delegate", "general-purpose"],
		tools: ["read", "grep", "find", "ls", "bash", "edit", "write", "codemode", "tool_search", "subagent", "subagent_ops"],
		excludeTools: [],
		context: "fresh",
		contextFiles: "all",
		skills: "all",
		mcp: "inherit",
		systemPromptMode: "append",
		extensions: [],
		allowNestedSubagents: true,
		hasContactSupervisor: true,
		isolate: false,
		isolatedProcess: false,
		includePiDocs: false,
		timeoutSec: 1200,
		source: "builtin",
	},
	{
		name: "scout",
		description: "Fast read-only codebase recon: relevant files, entry points, data flow, and risks.",
		systemPrompt: [
			"Investigate the requested area quickly and thoroughly. Return only:",
			"- Relevant files with exact `path:line-range`",
			"- Key symbols, data flow, and invariants",
			"- Concrete gaps or risks relevant to the task",
			"Do not modify files. Do not pad with boilerplate.",
		].join("\n"),
		advertise: true,
		aliases: ["explore", "recon"],
		tier: "fast",
		tools: ["read", "grep", "find", "ls", "codemode"],
		excludeTools: [],
		context: "fresh",
		contextFiles: "all",
		skills: "none",
		mcp: "none",
		systemPromptMode: "append",
		extensions: [],
		allowNestedSubagents: false,
		hasContactSupervisor: false,
		isolate: false,
		isolatedProcess: false,
		includePiDocs: false,
		maxTurns: 25,
		timeoutSec: 180,
		maxOutputBytes: 10_240,
		source: "builtin",
	},
	{
		name: "reviewer",
		description: "Independent read-only code review for correctness, edge cases, and regressions.",
		systemPrompt: [
			"Review the target changes or area critically for bugs, edge cases, invariants, and missing tests.",
			"Inspect surrounding context directly before reporting issues. Cite exact `path:line` references.",
			"Do not modify files.",
		].join("\n"),
		advertise: true,
		aliases: ["review"],
		tier: "standard",
		tools: ["read", "grep", "find", "ls", "bash", "codemode"],
		excludeTools: [],
		context: "fresh",
		contextFiles: "all",
		skills: "none",
		mcp: "none",
		systemPromptMode: "append",
		extensions: [],
		allowNestedSubagents: false,
		hasContactSupervisor: false,
		isolate: false,
		isolatedProcess: false,
		includePiDocs: false,
		timeoutSec: 600,
		source: "builtin",
	},
	{
		name: "oracle",
		description: "Deep second-opinion architecture, debugging, and plan analysis (read-only).",
		systemPrompt: [
			"Provide deep, incisive technical analysis: diagnose root causes, challenge flawed assumptions, and recommend concrete, minimal fixes.",
			"Verify claims against actual files. Do not modify files.",
		].join("\n"),
		advertise: true,
		aliases: ["advisor"],
		tier: "deep",
		tools: ["read", "grep", "find", "ls", "codemode"],
		excludeTools: [],
		context: "fresh",
		contextFiles: "all",
		skills: "none",
		mcp: "none",
		systemPromptMode: "append",
		extensions: [],
		allowNestedSubagents: false,
		hasContactSupervisor: false,
		isolate: false,
		isolatedProcess: false,
		includePiDocs: false,
		timeoutSec: 600,
		source: "builtin",
	},
];

function parseStringList(value: unknown): string[] {
	if (Array.isArray(value)) {
		return value
			.map((entry) => (typeof entry === "string" ? entry.trim() : String(entry).trim()))
			.filter((entry) => entry.length > 0);
	}
	if (typeof value === "string") {
		return value
			.split(",")
			.map((entry) => entry.trim())
			.filter((entry) => entry.length > 0);
	}
	return [];
}

function parseBoolean(value: unknown, fallback: boolean): boolean {
	if (typeof value === "boolean") return value;
	if (typeof value === "string") {
		const lower = value.trim().toLowerCase();
		if (lower === "true" || lower === "yes") return true;
		if (lower === "false" || lower === "no") return false;
	}
	return fallback;
}

function parseContextMode(raw: Record<string, unknown>): ContextMode {
	const value = raw.context ?? raw.defaultContext;
	return value === "fork" ? "fork" : "fresh";
}

function parseContextFilesPolicy(raw: Record<string, unknown>): ContextFilesPolicy {
	if (raw.contextFiles !== undefined) {
		if (raw.contextFiles === "project" || raw.contextFiles === "none" || raw.contextFiles === "all") {
			return raw.contextFiles;
		}
		if (typeof raw.contextFiles === "boolean") {
			return raw.contextFiles ? "all" : "none";
		}
	}
	if (raw.inheritProjectContext !== undefined) {
		return parseBoolean(raw.inheritProjectContext, true) ? "all" : "none";
	}
	return "all";
}

function parseSkillsPolicy(raw: Record<string, unknown>): SkillsPolicy {
	const value = raw.skills ?? raw.inheritSkills;
	if (value === undefined) return "none";
	if (typeof value === "boolean") return value ? "all" : "none";
	if (typeof value === "string") {
		const trimmed = value.trim().toLowerCase();
		if (trimmed === "none" || trimmed === "false") return "none";
		if (trimmed === "all" || trimmed === "true") return "all";
		const list = parseStringList(value);
		return list.length > 0 ? list : "none";
	}
	if (Array.isArray(value)) {
		const list = parseStringList(value);
		return list.length > 0 ? list : "none";
	}
	return "none";
}

function parseMcpPolicy(rawMcp: unknown, mcpEntriesFromTools: string[]): McpPolicy {
	let base: McpPolicy | undefined;
	if (rawMcp !== undefined) {
		if (typeof rawMcp === "boolean") {
			base = rawMcp ? "inherit" : "none";
		} else if (typeof rawMcp === "string") {
			const trimmed = rawMcp.trim();
			const lower = trimmed.toLowerCase();
			if (lower === "none" || lower === "false") base = "none";
			else if (lower === "inherit" || lower === "all" || lower === "true") base = "inherit";
			else {
				const list = parseStringList(trimmed);
				base = list.length > 0 ? list : "none";
			}
		} else if (Array.isArray(rawMcp)) {
			const list = parseStringList(rawMcp);
			base = list.length > 0 ? list : "none";
		}
	}

	if (mcpEntriesFromTools.length === 0) {
		return base ?? "none";
	}
	if (base === "inherit") return "inherit";
	if (Array.isArray(base)) {
		return [...new Set([...base, ...mcpEntriesFromTools])];
	}
	if (base === "none" && rawMcp !== undefined) {
		// Explicit `mcp: none` wins over legacy `tools: ..., mcp:foo`
		return "none";
	}
	return [...new Set(mcpEntriesFromTools)];
}

function parseToolsField(raw: Record<string, unknown>): {
	tools: string[] | "inherit" | undefined;
	mcpEntriesFromTools: string[];
	hasContactSupervisor: boolean;
	hadSubagentTool: boolean;
} {
	const rawTools = raw.tools;
	if (rawTools === undefined) {
		return { tools: undefined, mcpEntriesFromTools: [], hasContactSupervisor: false, hadSubagentTool: false };
	}
	if (typeof rawTools === "string" && rawTools.trim().toLowerCase() === "inherit") {
		return { tools: "inherit", mcpEntriesFromTools: [], hasContactSupervisor: false, hadSubagentTool: false };
	}

	const entries = parseStringList(rawTools);
	const cleanTools: string[] = [];
	const mcpEntriesFromTools: string[] = [];
	let hasContactSupervisor = false;
	let hadSubagentTool = false;

	for (const entry of entries) {
		if (entry === "subagent_supervisor" || entry === "bg_wait") {
			// Legacy tools handled automatically by coordinator + subagent_ops
			continue;
		}
		if (entry === "contact_supervisor") {
			hasContactSupervisor = true;
			continue;
		}
		if (entry.startsWith("mcp:")) {
			const mcpSpec = entry.slice(4).trim();
			if (mcpSpec) mcpEntriesFromTools.push(mcpSpec);
			continue;
		}
		if (entry === "subagent") {
			hadSubagentTool = true;
		}
		cleanTools.push(entry);
	}

	return {
		tools: cleanTools,
		mcpEntriesFromTools,
		hasContactSupervisor,
		hadSubagentTool,
	};
}

function parseTier(value: unknown): ModelTier | undefined {
	if (value === "fast" || value === "standard" || value === "deep") return value;
	return undefined;
}

function parsePositiveNumber(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
	if (typeof value === "string" && value.trim()) {
		const n = Number(value.trim());
		if (Number.isFinite(n) && n > 0) return Math.floor(n);
	}
	return undefined;
}

export function parseAgentMarkdown(
	content: string,
	source: AgentProfile["source"],
	filePath?: string,
): AgentProfile | undefined {
	const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(content);
	const fallbackName = filePath ? basename(filePath, ".md") : undefined;
	const name = typeof frontmatter.name === "string" && frontmatter.name.trim()
		? frontmatter.name.trim()
		: fallbackName;
	if (!name) return undefined;

	const description = typeof frontmatter.description === "string" && frontmatter.description.trim()
		? frontmatter.description.trim()
		: `${name} subagent`;

	const { tools, mcpEntriesFromTools, hasContactSupervisor, hadSubagentTool } = parseToolsField(frontmatter);
	const allowNestedSubagents = parseBoolean(
		frontmatter.allowNestedSubagents,
		hadSubagentTool,
	);
	const normalizedTools = (() => {
		if (tools === "inherit" || tools === undefined) return tools;
		const list = [...tools];
		if (allowNestedSubagents && !list.includes("subagent")) {
			list.push("subagent");
		}
		if (allowNestedSubagents && !list.includes("subagent_ops")) {
			list.push("subagent_ops");
		}
		return list;
	})();

	const systemPromptMode: SystemPromptMode = frontmatter.systemPromptMode === "replace" ? "replace" : "append";
	const model = typeof frontmatter.model === "string" && frontmatter.model.trim()
		? frontmatter.model.trim()
		: undefined;

	return {
		name,
		description,
		systemPrompt: body.trim(),
		advertise: parseBoolean(frontmatter.advertise, true),
		aliases: parseStringList(frontmatter.aliases),
		model,
		tier: parseTier(frontmatter.tier),
		tools: normalizedTools,
		excludeTools: parseStringList(frontmatter.excludeTools),
		context: parseContextMode(frontmatter),
		contextFiles: parseContextFilesPolicy(frontmatter),
		skills: parseSkillsPolicy(frontmatter),
		mcp: parseMcpPolicy(frontmatter.mcp, mcpEntriesFromTools),
		systemPromptMode,
		extensions: parseStringList(frontmatter.extensions),
		allowNestedSubagents,
		hasContactSupervisor,
		isolate: parseBoolean(frontmatter.isolate, false),
		isolatedProcess: parseBoolean(frontmatter.isolatedProcess, false),
		includePiDocs: parseBoolean(frontmatter.includePiDocs, false),
		maxTurns: parsePositiveNumber(frontmatter.maxTurns),
		timeoutSec: parsePositiveNumber(frontmatter.timeoutSec),
		maxOutputBytes: parsePositiveNumber(frontmatter.maxOutputBytes),
		source,
		filePath,
	};
}

function readAgentFilesFromDir(dir: string, source: AgentProfile["source"]): AgentProfile[] {
	if (!existsSync(dir)) return [];
	let entries: string[];
	try {
		entries = readdirSync(dir)
			.filter((name) => name.endsWith(".md"))
			.sort();
	} catch {
		return [];
	}

	const profiles: AgentProfile[] = [];
	for (const entry of entries) {
		const fullPath = join(dir, entry);
		try {
			const content = readFileSync(fullPath, "utf8");
			const profile = parseAgentMarkdown(content, source, fullPath);
			if (profile) profiles.push(profile);
		} catch {
			// Skip unreadable agent markdown files
		}
	}
	return profiles;
}

export function hasProjectAgentsDir(cwd: string): boolean {
	const dir = join(cwd, ".pi", "agents");
	if (!existsSync(dir)) return false;
	try {
		return readdirSync(dir).some((name) => name.endsWith(".md"));
	} catch {
		return false;
	}
}

export interface AgentRegistry {
	profiles: AgentProfile[];
	byName: Map<string, AgentProfile>;
	byAlias: Map<string, AgentProfile>;
}

export function discoverAgents(options: {
	cwd: string;
	agentDir: string;
	projectTrusted: boolean;
	disableBuiltins: boolean;
}): AgentRegistry {
	const byName = new Map<string, AgentProfile>();

	if (!options.disableBuiltins) {
		for (const profile of BUILTIN_AGENTS) {
			byName.set(profile.name.toLowerCase(), { ...profile, aliases: [...profile.aliases] });
		}
	}

	for (const profile of readAgentFilesFromDir(join(options.agentDir, "agents"), "user")) {
		byName.set(profile.name.toLowerCase(), profile);
	}

	if (options.projectTrusted) {
		for (const profile of readAgentFilesFromDir(join(options.cwd, ".pi", "agents"), "project")) {
			byName.set(profile.name.toLowerCase(), profile);
		}
	}

	const profiles = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
	const byAlias = new Map<string, AgentProfile>();
	for (const profile of profiles) {
		byAlias.set(profile.name.toLowerCase(), profile);
		for (const alias of profile.aliases) {
			const key = alias.toLowerCase();
			if (!byAlias.has(key)) {
				byAlias.set(key, profile);
			}
		}
	}

	return { profiles, byName, byAlias };
}

export function resolveAgent(registry: AgentRegistry, nameOrAlias: string): AgentProfile | undefined {
	const key = nameOrAlias.trim().toLowerCase();
	if (!key) return undefined;
	return registry.byName.get(key) ?? registry.byAlias.get(key);
}

/**
 * Format the static turn-0 `<subagents>` catalog section.
 * Keep concise (~1 line per advertised agent) and deterministic across turns.
 */
export function formatSubagentsCatalog(registry: AgentRegistry): string {
	const advertised = registry.profiles.filter((profile) => profile.advertise);
	if (advertised.length === 0) {
		return "No advertised subagent profiles. Pass `agent` by name or omit for default.";
	}
	const lines = [
		"Available subagent profiles (invoke via `subagent`; emit multiple calls in parallel when independent):",
	];
	for (const profile of advertised) {
		const tags: string[] = [];
		if (profile.context === "fork") tags.push("fork");
		if (profile.tier) tags.push(`tier:${profile.tier}`);
		else if (profile.model) tags.push(profile.model);
		const tagSuffix = tags.length > 0 ? ` [${tags.join(", ")}]` : "";
		lines.push(`- ${profile.name}${tagSuffix}: ${profile.description}`);
	}
	return lines.join("\n");
}
