import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { CacheRetentionMode, ModelTier, SubagentsConfig } from "./types.ts";

export const DEFAULT_CONFIG: SubagentsConfig = {
	defaultAgent: "general",
	disableBuiltins: false,
	maxConcurrency: 4,
	maxDepth: 2,
	maxSpawnsPerTree: 64,
	defaultMaxTurns: 60,
	defaultMaxOutputBytes: 12_288,
	childCacheRetention: "short",
	completionCoalesceMs: 250,
	defaultTimeoutSec: 900,
	tiers: {},
	// Stateful parent tools that emit parent-session notifications (such as bg_run/bg_job)
	// must not be bridged across sessions by default.
	bridgeParentTools: [],
	childExtensions: [],
	swarmMaxMembers: 8,
	swarmDefaultMaxPosts: 100,
	swarmDefaultMaxTurns: 80,
};

const VALID_THINKING_LEVELS = new Set<ThinkingLevel>([
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
]);

function readJsonFile(path: string): Record<string, unknown> | undefined {
	if (!existsSync(path)) return undefined;
	try {
		const raw = readFileSync(path, "utf8").trim();
		if (!raw) return undefined;
		const parsed = JSON.parse(raw);
		if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
	} catch {
		// Ignore malformed config file and fall back to defaults
	}
	return undefined;
}

function asPositiveInt(value: unknown, fallback: number, min = 1, max = 10_000): number {
	if (typeof value === "number" && Number.isFinite(value) && value >= min) {
		return Math.min(Math.floor(value), max);
	}
	return fallback;
}

function asNonNegativeInt(value: unknown, fallback: number, max = 10_000_000): number {
	if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
		return Math.min(Math.floor(value), max);
	}
	return fallback;
}

function asStringArray(value: unknown, fallback: string[]): string[] {
	if (!Array.isArray(value)) return [...fallback];
	return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function asCacheRetention(value: unknown, fallback: CacheRetentionMode): CacheRetentionMode {
	if (value === "short" || value === "long" || value === "none") return value;
	return fallback;
}

function mergeConfig(base: SubagentsConfig, raw?: Record<string, unknown>): SubagentsConfig {
	if (!raw) return base;
	const tiersRaw = typeof raw.tiers === "object" && raw.tiers !== null && !Array.isArray(raw.tiers)
		? (raw.tiers as Record<string, unknown>)
		: undefined;
	const tiers: Partial<Record<ModelTier, string>> = { ...base.tiers };
	if (tiersRaw) {
		for (const tier of ["fast", "standard", "deep"] as const) {
			if (typeof tiersRaw[tier] === "string" && tiersRaw[tier].trim()) {
				tiers[tier] = tiersRaw[tier].trim();
			}
		}
	}

	return {
		defaultAgent: typeof raw.defaultAgent === "string" && raw.defaultAgent.trim() ? raw.defaultAgent.trim() : base.defaultAgent,
		disableBuiltins: typeof raw.disableBuiltins === "boolean" ? raw.disableBuiltins : base.disableBuiltins,
		maxConcurrency: asPositiveInt(raw.maxConcurrency, base.maxConcurrency, 1, 32),
		maxDepth: asPositiveInt(raw.maxDepth, base.maxDepth, 1, 8),
		maxSpawnsPerTree: asPositiveInt(raw.maxSpawnsPerTree, base.maxSpawnsPerTree, 1, 256),
		defaultMaxTurns: asPositiveInt(raw.defaultMaxTurns, base.defaultMaxTurns, 1, 500),
		defaultMaxOutputBytes: asPositiveInt(raw.defaultMaxOutputBytes, base.defaultMaxOutputBytes, 512, 524_288),
		childCacheRetention: asCacheRetention(raw.childCacheRetention, base.childCacheRetention),
		completionCoalesceMs: asNonNegativeInt(raw.completionCoalesceMs, base.completionCoalesceMs, 30_000),
		defaultTimeoutSec: asPositiveInt(raw.defaultTimeoutSec, base.defaultTimeoutSec, 5, 86_400),
		tiers,
		bridgeParentTools: raw.bridgeParentTools !== undefined ? asStringArray(raw.bridgeParentTools, base.bridgeParentTools) : [...base.bridgeParentTools],
		childExtensions: raw.childExtensions !== undefined ? asStringArray(raw.childExtensions, base.childExtensions) : [...base.childExtensions],
		swarmMaxMembers: asPositiveInt(raw.swarmMaxMembers, base.swarmMaxMembers, 1, 32),
		swarmDefaultMaxPosts: asPositiveInt(raw.swarmDefaultMaxPosts, base.swarmDefaultMaxPosts, 5, 2000),
		swarmDefaultMaxTurns: asPositiveInt(raw.swarmDefaultMaxTurns, base.swarmDefaultMaxTurns, 5, 2000),
	};
}

/**
 * Load global (`<agentDir>/subagents.json`) and optionally trusted project
 * (`<cwd>/.pi/subagents.json`) configuration merged on top of defaults.
 */
export function loadSubagentsConfig(options: {
	cwd: string;
	agentDir: string;
	projectTrusted: boolean;
}): SubagentsConfig {
	const globalRaw = readJsonFile(join(options.agentDir, "subagents.json"));
	let config = mergeConfig(DEFAULT_CONFIG, globalRaw);
	if (options.projectTrusted) {
		const projectRaw = readJsonFile(join(options.cwd, ".pi", "subagents.json"));
		config = mergeConfig(config, projectRaw);
	}
	return config;
}

export interface ParsedModelSpec {
	provider?: string;
	modelId: string;
	thinkingLevel?: ThinkingLevel;
}

/**
 * Parse `"provider/id[:thinking]"` or `"id[:thinking]"` model specifiers.
 * Supports model IDs containing colons or slashes (e.g. OpenRouter `openrouter/qwen/qwen3:free:high`).
 */
export function parseModelSpec(spec: string): ParsedModelSpec | undefined {
	const trimmed = spec.trim();
	if (!trimmed) return undefined;

	let base = trimmed;
	let thinkingLevel: ThinkingLevel | undefined;
	const lastColon = trimmed.lastIndexOf(":");
	if (lastColon > 0) {
		const candidate = trimmed.slice(lastColon + 1) as ThinkingLevel;
		if (VALID_THINKING_LEVELS.has(candidate)) {
			thinkingLevel = candidate;
			base = trimmed.slice(0, lastColon);
		}
	}

	const firstSlash = base.indexOf("/");
	if (firstSlash > 0 && firstSlash < base.length - 1) {
		return {
			provider: base.slice(0, firstSlash),
			modelId: base.slice(firstSlash + 1),
			thinkingLevel,
		};
	}

	return {
		modelId: base,
		thinkingLevel,
	};
}

export interface ResolvedChildModel {
	model: Model<Api> | undefined;
	thinkingLevel: ThinkingLevel | undefined;
	specUsed?: string;
	unresolvedCallModel?: string;
}

/**
 * Resolve child model & thinking level with precedence:
 * per-call `model` > agent `model` > agent `tier` (via config.tiers or provider auto-tier) > parent model.
 * Thinking precedence: per-call `thinking` > `:thinking` suffix on model/tier spec > parent thinking.
 */
export function resolveChildModel(options: {
	callModel?: string;
	callThinking?: ThinkingLevel;
	agentModel?: string;
	agentTier?: ModelTier;
	config: SubagentsConfig;
	modelRegistry: ModelRegistry;
	parentModel: Model<Api> | undefined;
	parentThinkingLevel: ThinkingLevel | undefined;
}): ResolvedChildModel {
	const tierSpec = options.agentTier ? options.config.tiers[options.agentTier] : undefined;
	const candidateSpec = options.callModel?.trim() || options.agentModel?.trim() || tierSpec?.trim();
	const defaultThinking = options.callThinking ?? options.parentThinkingLevel;

	if (!candidateSpec) {
		if (options.agentTier && options.parentModel) {
			const autoId = `${options.parentModel.provider}-${options.agentTier}`;
			const autoModel = options.modelRegistry.find(options.parentModel.provider, autoId);
			if (autoModel) {
				return {
					model: autoModel,
					thinkingLevel: defaultThinking,
					specUsed: `${autoModel.provider}/${autoModel.id}${defaultThinking ? `:${defaultThinking}` : ""}`,
				};
			}
		}
		return {
			model: options.parentModel,
			thinkingLevel: defaultThinking,
		};
	}

	const parsed = parseModelSpec(candidateSpec);
	if (!parsed) {
		return {
			model: options.parentModel,
			thinkingLevel: defaultThinking,
		};
	}

	let found: Model<Api> | undefined;
	if (parsed.provider) {
		found = options.modelRegistry.find(parsed.provider, parsed.modelId);
	} else {
		if (options.parentModel) {
			found = options.modelRegistry.find(options.parentModel.provider, parsed.modelId);
		}
		if (!found) {
			found = options.modelRegistry.getAvailable().find((m) => m.id === parsed.modelId)
				?? options.modelRegistry.getAll().find((m) => m.id === parsed.modelId);
		}
	}

	const resolvedThinking = options.callThinking ?? parsed.thinkingLevel ?? options.parentThinkingLevel;

	if (!found) {
		return {
			model: options.parentModel,
			thinkingLevel: resolvedThinking,
			specUsed: candidateSpec,
			...(options.callModel?.trim() ? { unresolvedCallModel: options.callModel.trim() } : {}),
		};
	}

	return {
		model: found,
		thinkingLevel: resolvedThinking,
		specUsed: `${found.provider}/${found.id}${resolvedThinking ? `:${resolvedThinking}` : ""}`,
	};
}
