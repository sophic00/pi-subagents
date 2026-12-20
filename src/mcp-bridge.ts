import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import {
	createMcpExtension,
	type ExtensionAPI,
	type ExtensionFactory,
	type ExtensionToolContext,
	type LoadedMcpConfig,
	type PendingNamespace,
	type ToolDefinition,
	type ToolExposure,
	type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import type { BridgedParentSnapshot, BridgedToolEntry, McpPolicy } from "./types.ts";

export const MCP_RESOURCE_TOOL_NAMES = new Set([
	"list_mcp_resources",
	"list_mcp_resource_templates",
	"read_mcp_resource",
]);

export function isMcpToolInfo(tool: Pick<ToolInfo, "name" | "namespace">): boolean {
	if (tool.name.startsWith("mcp__")) return true;
	if (tool.namespace?.name.startsWith("mcp__")) return true;
	return MCP_RESOURCE_TOOL_NAMES.has(tool.name);
}

/**
 * Extract candidate server names and tool short name from an MCP tool's name and namespace.
 * Example: `mcp__exa__web_search_exa` with `namespace.aliases: ["exa"]` ->
 * servers: ["exa"], toolShort: "web_search_exa".
 */
function parseMcpToolIdentity(tool: Pick<ToolInfo, "name" | "namespace">): {
	servers: string[];
	toolShort?: string;
} {
	const servers = new Set<string>();
	let toolShort: string | undefined;

	if (tool.name.startsWith("mcp__")) {
		const rest = tool.name.slice("mcp__".length);
		const sep = rest.indexOf("__");
		if (sep > 0) {
			servers.add(rest.slice(0, sep));
			toolShort = rest.slice(sep + 2);
		}
	}

	if (tool.namespace?.name.startsWith("mcp__")) {
		servers.add(tool.namespace.name.slice("mcp__".length));
	}
	for (const alias of tool.namespace?.aliases ?? []) {
		servers.add(alias);
	}

	return { servers: [...servers], toolShort };
}

export interface McpMatchResult {
	allowed: boolean;
	exposure?: ToolExposure;
}

export function matchesMcpPolicy(
	tool: Pick<ToolInfo, "name" | "namespace" | "exposure">,
	policy: McpPolicy,
): McpMatchResult {
	if (tool.exposure === "hidden") {
		return { allowed: false };
	}
	if (policy === "none" || (Array.isArray(policy) && policy.length === 0)) {
		return { allowed: false };
	}
	if (policy === "inherit") {
		return { allowed: true, exposure: tool.exposure };
	}

	const { servers, toolShort } = parseMcpToolIdentity(tool);
	const serverSet = new Set(servers.map((s) => s.toLowerCase()));
	const toolLower = toolShort?.toLowerCase();
	const fullLower = tool.name.toLowerCase();

	let matched = false;
	let promoteDirect = false;

	for (const rawEntry of policy) {
		let entry = rawEntry.trim();
		if (!entry) continue;
		let isDirect = false;
		if (entry.startsWith("direct:")) {
			isDirect = true;
			entry = entry.slice("direct:".length).trim();
		}
		const lower = entry.toLowerCase();
		if (lower === "*" || lower === "inherit" || lower === "all") {
			matched = true;
			if (isDirect) promoteDirect = true;
			continue;
		}
		if (lower === fullLower) {
			matched = true;
			if (isDirect) promoteDirect = true;
			continue;
		}
		const slashIdx = lower.indexOf("/");
		if (slashIdx > 0) {
			const specServer = lower.slice(0, slashIdx);
			const specTool = lower.slice(slashIdx + 1);
			if (serverSet.has(specServer) && (specTool === "*" || specTool === toolLower)) {
				matched = true;
				if (isDirect) promoteDirect = true;
			}
			continue;
		}
		if (serverSet.has(lower)) {
			matched = true;
			if (isDirect) promoteDirect = true;
		}
	}

	if (!matched) return { allowed: false };
	return {
		allowed: true,
		exposure: promoteDirect ? "direct" : tool.exposure,
	};
}

function matchesPendingNamespace(ns: PendingNamespace, policy: McpPolicy): boolean {
	if (policy === "none" || (Array.isArray(policy) && policy.length === 0)) return false;
	if (policy === "inherit") return true;

	const candidates = new Set<string>();
	if (ns.namespace.name.startsWith("mcp__")) {
		candidates.add(ns.namespace.name.slice("mcp__".length).toLowerCase());
	} else {
		candidates.add(ns.namespace.name.toLowerCase());
	}
	for (const alias of ns.namespace.aliases ?? []) {
		candidates.add(alias.toLowerCase());
	}

	for (const rawEntry of policy) {
		const entry = rawEntry.replace(/^direct:/, "").trim().toLowerCase();
		if (!entry) continue;
		if (entry === "*" || entry === "inherit" || entry === "all") return true;
		const serverPart = entry.includes("/") ? entry.slice(0, entry.indexOf("/")) : entry;
		if (candidates.has(serverPart)) return true;
	}
	return false;
}

export function captureParentToolSnapshot(
	pi: ExtensionAPI,
	ctx: ExtensionToolContext,
): BridgedParentSnapshot {
	const allTools = pi.getAllTools();
	const infoByName = new Map(allTools.map((info) => [info.name, info]));
	const tools: BridgedToolEntry[] = [];
	for (const liveTool of ctx.tools) {
		const info = infoByName.get(liveTool.name);
		if (!info) continue;
		tools.push({ info, tool: liveTool });
	}
	return {
		tools,
		pendingNamespaces: [...pi.getPendingNamespaces()],
		getLiveAllTools: () => pi.getAllTools(),
		getLiveCallableTools: () => ctx.tools,
	};
}

function matchesToolPattern(name: string, pattern: string): boolean {
	if (pattern === "*") return true;
	if (!pattern.includes("*")) return name === pattern;
	const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
	return new RegExp(`^${escaped}$`).test(name);
}

function isToolPermittedByLists(
	name: string,
	allowedTools: string[] | "inherit" | undefined,
	excludeTools: string[],
): boolean {
	if (excludeTools.some((pattern) => matchesToolPattern(name, pattern))) {
		return false;
	}
	if (!allowedTools || allowedTools === "inherit") return true;
	if (isMcpToolInfo({ name, namespace: undefined })) return true;
	return allowedTools.some((pattern) => matchesToolPattern(name, pattern));
}

function toBridgedToolDefinition(
	info: ToolInfo,
	liveTool: AgentTool,
	options?: {
		exposureOverride?: ToolExposure;
		childCwd?: string;
		preserveExactSchema?: boolean;
	},
): ToolDefinition {
	const isBgRun = info.name === "bg_run";
	const description =
		isBgRun && !options?.preserveExactSchema
			? `${info.description}\n[Subagent child mode: parent completion notifications are silenced (notify forced to "none"); use bg_job with action "wait" or "output" to inspect.]`
			: info.description;

	return {
		name: info.name,
		label: liveTool.label || info.name,
		description,
		parameters: info.parameters,
		outputSchema: info.outputSchema,
		exposure: options?.exposureOverride ?? info.exposure,
		namespace: info.namespace,
		annotations: info.annotations,
		promptGuidelines: info.promptGuidelines,
		reachesTools: info.reachesTools,
		async execute(toolCallId, params, signal, onUpdate) {
			// Call the parent's live AgentTool directly (NOT ctx.executeTool, which binds to a specific turn)
			if (isBgRun && typeof params === "object" && params !== null && !Array.isArray(params)) {
				// Prevent child bg_run jobs from firing bg-job-done wakeups into the parent session,
				// and default/resolve cwd relative to the child's working directory (e.g. isolated workspaces).
				const rec = params as Record<string, unknown>;
				const childCwd = options?.childCwd;
				const nextParams: Record<string, unknown> = {
					...rec,
					notify: "none",
				};
				if (childCwd) {
					nextParams.cwd =
						typeof rec.cwd === "string" && rec.cwd.trim()
							? resolve(childCwd, rec.cwd.trim())
							: childCwd;
				}
				return liveTool.execute(toolCallId, nextParams, signal, onUpdate);
			}
			return liveTool.execute(toolCallId, params, signal, onUpdate);
		},
	};
}

export function createMcpBridgeExtension(options: {
	snapshot: BridgedParentSnapshot;
	mcpPolicy: McpPolicy;
	bridgeParentTools: string[];
	allowedTools?: string[] | "inherit";
	excludeTools: string[];
	childCwd?: string;
	preserveExactSchemas?: boolean;
}): {
	factory: ExtensionFactory;
	bridgedMcpServerNames: Set<string>;
	directMcpToolNames: string[];
	bridgedExtraToolNames: string[];
	hasCodemodeOrDeferredMcp: boolean;
} {
	const bridgedMcpServerNames = new Set<string>();
	const directMcpToolNames: string[] = [];
	const bridgedExtraToolNames: string[] = [];
	const registeredNames = new Set<string>();
	let hasCodemodeOrDeferredMcp = false;

	const initialMcpTools: Array<{ info: ToolInfo; tool: AgentTool; exposure: ToolExposure }> = [];
	const resourceTools: BridgedToolEntry[] = [];
	const bridgedExtraTools: BridgedToolEntry[] = [];

	for (const entry of options.snapshot.tools) {
		const { info, tool } = entry;
		if (options.excludeTools.some((pat) => matchesToolPattern(info.name, pat))) {
			continue;
		}
		if (MCP_RESOURCE_TOOL_NAMES.has(info.name)) {
			resourceTools.push(entry);
			continue;
		}
		if (isMcpToolInfo(info)) {
			const match = matchesMcpPolicy(info, options.mcpPolicy);
			if (!match.allowed || !match.exposure) continue;
			initialMcpTools.push({ info, tool, exposure: match.exposure });
			for (const srv of parseMcpToolIdentity(info).servers) {
				bridgedMcpServerNames.add(srv);
			}
			if (match.exposure === "direct") {
				directMcpToolNames.push(info.name);
			} else if (match.exposure === "codemode" || match.exposure === "deferred") {
				hasCodemodeOrDeferredMcp = true;
			}
			continue;
		}
		if (options.bridgeParentTools.includes(info.name)) {
			const explicitlyAllowed =
				Array.isArray(options.allowedTools) &&
				options.allowedTools.some((pat) => matchesToolPattern(info.name, pat));
			// Sandboxed/read-only profiles with mcp:"none" (e.g. scout, oracle, reviewer)
			// must not inherit arbitrary bridged parent tools unless explicitly listed in profile.tools.
			if (options.mcpPolicy === "none" && !explicitlyAllowed) {
				continue;
			}
			// Shell-execution background tools require bash (or explicit opt-in) in restricted tool lists.
			if (
				(info.name === "bg_run" || info.name === "bg_job") &&
				Array.isArray(options.allowedTools) &&
				!explicitlyAllowed &&
				!options.allowedTools.some((pat) => matchesToolPattern("bash", pat))
			) {
				continue;
			}
			bridgedExtraTools.push(entry);
			if (info.exposure === "direct" || info.exposure === "model-only") {
				bridgedExtraToolNames.push(info.name);
			}
		}
	}

	const matchingPending = options.snapshot.pendingNamespaces.filter((ns) =>
		matchesPendingNamespace(ns, options.mcpPolicy),
	);
	if (matchingPending.length > 0) {
		hasCodemodeOrDeferredMcp = true;
	}

	const factory: ExtensionFactory = (childPi) => {
		const registerBridged = (info: ToolInfo, tool: AgentTool, exposureOverride?: ToolExposure) => {
			if (registeredNames.has(info.name)) return;
			registeredNames.add(info.name);
			childPi.registerTool(
				toBridgedToolDefinition(info, tool, {
					exposureOverride,
					childCwd: options.childCwd,
					preserveExactSchema: options.preserveExactSchemas,
				}),
			);
		};

		for (const item of initialMcpTools) {
			registerBridged(item.info, item.tool, item.exposure);
		}

		if (initialMcpTools.length > 0 || matchingPending.length > 0) {
			for (const resEntry of resourceTools) {
				registerBridged(resEntry.info, resEntry.tool);
			}
		}

		for (const extra of bridgedExtraTools) {
			registerBridged(extra.info, extra.tool);
		}

		for (const pending of matchingPending) {
			const wrappedReady = pending.ready.then(() => {
				try {
					const allInfos = options.snapshot.getLiveAllTools();
					const liveMap = new Map(options.snapshot.getLiveCallableTools().map((t) => [t.name, t]));
					for (const info of allInfos) {
						if (registeredNames.has(info.name)) continue;
						if (!isMcpToolInfo(info)) continue;
						if (options.excludeTools.some((pat) => matchesToolPattern(info.name, pat))) continue;
						const match = matchesMcpPolicy(info, options.mcpPolicy);
						if (!match.allowed || !match.exposure) continue;
						const liveTool = liveMap.get(info.name);
						if (!liveTool) continue;
						registerBridged(info, liveTool, match.exposure);
					}
				} catch {
					// Parent session may have closed before pending namespace finished
				}
			});
			childPi.registerPendingNamespace(pending.namespace, wrappedReady);
		}
	};

	return {
		factory,
		bridgedMcpServerNames,
		directMcpToolNames,
		bridgedExtraToolNames,
		hasCodemodeOrDeferredMcp,
	};
}

function isServerAllowedByPolicy(serverName: string, policy: McpPolicy): boolean {
	if (policy === "none" || (Array.isArray(policy) && policy.length === 0)) return false;
	if (policy === "inherit") return true;
	const target = serverName.toLowerCase();
	for (const rawEntry of policy) {
		const entry = rawEntry.replace(/^direct:/, "").trim().toLowerCase();
		if (entry === "*" || entry === "inherit" || entry === "all") return true;
		const srv = entry.includes("/") ? entry.slice(0, entry.indexOf("/")) : entry;
		if (srv === target) return true;
	}
	return false;
}

/**
 * Scoped fallback when a child runs in a different trusted project directory that defines
 * extra MCP servers in `<childCwd>/.pi/mcp.json` absent from the parent session.
 */
export function createExtraProjectMcpFallback(options: {
	parentCwd: string;
	childCwd: string;
	projectTrusted: boolean;
	mcpPolicy: McpPolicy;
	existingServerNames: ReadonlySet<string>;
}): ExtensionFactory | undefined {
	if (!options.projectTrusted) return undefined;
	if (options.childCwd === options.parentCwd) return undefined;
	if (options.mcpPolicy === "none" || (Array.isArray(options.mcpPolicy) && options.mcpPolicy.length === 0)) {
		return undefined;
	}

	const projectMcpPath = join(options.childCwd, ".pi", "mcp.json");
	if (!existsSync(projectMcpPath)) return undefined;

	let parsed: { mcpServers?: Record<string, unknown>; autoEnableCodemode?: boolean };
	try {
		parsed = JSON.parse(readFileSync(projectMcpPath, "utf8"));
	} catch {
		return undefined;
	}
	if (!parsed || typeof parsed.mcpServers !== "object" || parsed.mcpServers === null) {
		return undefined;
	}

	const extraServers: LoadedMcpConfig["servers"] = [];
	for (const [name, config] of Object.entries(parsed.mcpServers)) {
		if (options.existingServerNames.has(name)) continue;
		if (!isServerAllowedByPolicy(name, options.mcpPolicy)) continue;
		if (typeof config !== "object" || config === null || Array.isArray(config)) continue;
		const cfg = config as Record<string, unknown>;
		if (typeof cfg.command !== "string" && typeof cfg.url !== "string") continue;
		extraServers.push({
			name,
			config: config as LoadedMcpConfig["servers"][number]["config"],
			source: projectMcpPath,
			scope: "project",
		});
	}

	if (extraServers.length === 0) return undefined;

	return createMcpExtension({
		loadConfig: () => ({
			servers: extraServers,
			autoEnableCodemode: parsed.autoEnableCodemode ?? true,
			errors: [],
			projectConfig: projectMcpPath,
		}),
	});
}
