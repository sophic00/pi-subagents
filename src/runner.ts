import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
	cleanupSessionResources,
	type Api,
	type AssistantMessage,
	type Model,
	type SystemMessage,
	type Tool,
	type Usage,
} from "@earendil-works/pi-ai";
import {
	createAgentSession,
	createBashToolDefinition,
	createCodemodeExtension,
	createToolSearchExtension,
	ModelRegistry,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type AgentBeforeSettleEvent,
	type AgentSession,
	type AgentToolResult,
	type BoundaryResult,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionFactory,
	type ExtensionToolContext,
	type FileEntry,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { resolveChildModel } from "./config.ts";
import { buildForkSessionManager, createForkRuntimeExtension, resolveChildTranscriptPaths } from "./fork.ts";
import { createExtraProjectMcpFallback, createMcpBridgeExtension, isMcpToolInfo } from "./mcp-bridge.ts";
import { addUsage, emptyUsage } from "./output.ts";
import {
	ChildResourceLoader,
	discoverSkillsCached,
	resolveChildContextFiles,
	resolveChildSkills,
} from "./resources.ts";
import type {
	AgentProfile,
	BridgedParentSnapshot,
	ContextMode,
	McpPolicy,
	QuestionReason,
	SubagentProgressStep,
	SubagentsConfig,
	SwarmWorkerRuntimeContext,
} from "./types.ts";

const WRAPUP_STEER_MESSAGE =
	"Turn budget nearly exhausted (1 turn left). Stop exploring and immediately return your best findings, files inspected, changes made, and remaining gaps.";

let fallbackModelRuntimePromise: Promise<ModelRuntime> | undefined;

/**
 * Reuse the host session's live `ModelRuntime` when exposed on `ModelRegistry`,
 * otherwise fall back to a lazily initialized shared runtime synced with registered providers.
 */
export async function resolveSharedModelRuntime(modelRegistry: ModelRegistry): Promise<ModelRuntime> {
	const directRuntime = (modelRegistry as unknown as { runtime?: ModelRuntime }).runtime;
	if (directRuntime && typeof directRuntime.streamSimple === "function") {
		return directRuntime;
	}
	if (!fallbackModelRuntimePromise) {
		fallbackModelRuntimePromise = ModelRuntime.create({ refreshOnCreate: false, modelsPath: null });
	}
	const runtime = await fallbackModelRuntimePromise;
	// Sync custom providers registered in modelRegistry
	const seenProviders = new Set<string>();
	for (const model of modelRegistry.getAll()) {
		if (seenProviders.has(model.provider)) continue;
		seenProviders.add(model.provider);
		if (!runtime.getProvider(model.provider)) {
			const provider = modelRegistry.getProvider(model.provider);
			if (provider) {
				runtime.registerNativeProvider(provider);
			}
		}
	}
	return runtime;
}

export interface NestedDelegationHost {
	registerNestedTools(pi: ExtensionAPI, ownerRunId: string, depth: number): void;
	handleBeforeSettle(ownerId: string, event: AgentBeforeSettleEvent, ctx: ExtensionContext): Promise<BoundaryResult | undefined>;
	askSupervisor(runId: string, reason: QuestionReason, message: string): Promise<string>;
	recordProgressUpdate(runId: string, message: string): void;
	pauseActiveExecution(runId: string): void;
	resumeActiveExecution(runId: string): void;
	getConfig(): SubagentsConfig;
}

export interface ChildLaunchRequest {
	runId: string;
	profile: AgentProfile;
	task: string;
	contextMode: ContextMode;
	background: boolean;
	parentRunId?: string;
	parentCwd: string;
	childCwd: string;
	mainRepoRoot?: string;
	depth: number;
	parentSessionId: string;
	parentSessionFile?: string;
	parentSessionManager: ExtensionContext["sessionManager"];
	parentModel: Model<Api> | undefined;
	parentThinkingLevel: ThinkingLevel | undefined;
	parentActiveTools: string[];
	modelRegistry: ModelRegistry;
	parentSnapshot: BridgedParentSnapshot;
	parentSettings: Record<string, unknown>;
	agentDir: string;
	extraChildExtensions?: string[];
	projectTrusted: boolean;
	callModel?: string;
	callThinking?: ThinkingLevel;
	callMaxTurns?: number;
	callSkills?: string[];
	callMcp?: string[];
	outputSchema?: Record<string, unknown>;
	resumeTranscriptFile?: string;
	resumeFileEntries?: FileEntry[];
	swarmContext?: SwarmWorkerRuntimeContext;
	mainAbortController: AbortController;
	host: NestedDelegationHost;
	onSessionReady: (session: AgentSession) => void;
	onTurnUpdate: (turns: number, toolCount: number, activeTool?: string, step?: SubagentProgressStep) => void;
	onUsageDelta: (delta: Usage) => void;
}

export interface ChildExecutionOutcome {
	status: "completed" | "failed" | "aborted";
	output: string;
	structured?: unknown;
	error?: string;
	turns: number;
	toolCount: number;
	usage: Usage;
	transcriptFile?: string;
	runDir?: string;
	fileEntriesSnapshot?: FileEntry[];
	modelProvider?: string;
	modelId?: string;
}

function summarizeToolArgs(toolName: string, args: unknown): string {
	if (typeof args !== "object" || args === null) return toolName;
	const rec = args as Record<string, unknown>;
	const candidate =
		rec.path ?? rec.file ?? rec.pattern ?? rec.query ?? rec.command ?? rec.task ?? rec.agent ?? rec.action;
	if (typeof candidate === "string" && candidate.trim()) {
		const trimmed = candidate.trim().replace(/\s+/g, " ");
		return `${toolName} ${trimmed.length > 60 ? `${trimmed.slice(0, 57)}...` : trimmed}`;
	}
	return toolName;
}

export function extractAssistantText(message: AssistantMessage | undefined): string {
	if (!message || !Array.isArray(message.content)) return "";
	return message.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n")
		.trim();
}

function normalizeToolsOption(
	profile: AgentProfile,
	parentActiveTools: string[],
	outputSchema: Record<string, unknown> | undefined,
	includeContactSupervisor: boolean,
	hasCodemode: boolean,
	hasToolSearch: boolean,
	bridgedExtraNames: string[],
	canNest: boolean,
): { tools?: string[]; excludeTools?: string[]; bashAllowed: boolean } {
	const exclude = [...profile.excludeTools];
	if (!canNest) {
		exclude.push("subagent", "subagent_ops");
	}

	let selected: string[] | undefined;
	if (profile.tools === "inherit") {
		selected = [...parentActiveTools];
	} else if (Array.isArray(profile.tools)) {
		selected = [...profile.tools];
	} else {
		selected = undefined;
	}

	if (selected) {
		if (canNest) {
			if (!selected.includes("subagent")) selected.push("subagent");
			if (!selected.includes("subagent_ops")) selected.push("subagent_ops");
		}
		if (outputSchema && !selected.includes("structured_output")) {
			selected.push("structured_output");
		}
		if (includeContactSupervisor && !selected.includes("contact_supervisor")) {
			selected.push("contact_supervisor");
		}
		if (hasCodemode && !selected.includes("codemode")) {
			selected.push("codemode");
		}
		if (hasToolSearch && !selected.includes("tool_search")) {
			selected.push("tool_search");
		}
		for (const extra of bridgedExtraNames) {
			if (!selected.includes(extra)) selected.push(extra);
		}
	}

	const excludedSet = new Set(exclude);
	const bashAllowed = selected
		? selected.includes("bash") && !excludedSet.has("bash")
		: !excludedSet.has("bash");

	return {
		tools: selected,
		excludeTools: exclude.length > 0 ? exclude : undefined,
		bashAllowed,
	};
}

export async function disposeChildSession(session: AgentSession, shutdownTimeoutMs = 5000): Promise<void> {
	const sessionId = session.sessionId;
	try {
		const runner = session.extensionRunner;
		if (runner.hasHandlers("session_shutdown")) {
			await Promise.race([
				runner.emit({ type: "session_shutdown", reason: "quit" }),
				new Promise<void>((resolve) => setTimeout(resolve, shutdownTimeoutMs)),
			]).catch(() => undefined);
		}
	} catch {
		// Ignore shutdown handler errors
	}
	try {
		session.dispose();
	} catch {
		// Ignore dispose errors
	}
	try {
		cleanupSessionResources(sessionId);
	} catch {
		// Ignore cleanup errors
	}
}

export async function executeChildSession(req: ChildLaunchRequest): Promise<ChildExecutionOutcome> {
	const config = req.host.getConfig();
	const maxTurns = req.callMaxTurns ?? req.profile.maxTurns ?? config.defaultMaxTurns;
	const resolvedModel = resolveChildModel({
		callModel: req.callModel,
		callThinking: req.callThinking,
		agentModel: req.profile.model,
		agentTier: req.profile.tier,
		config,
		modelRegistry: req.modelRegistry,
		parentModel: req.parentModel,
		parentThinkingLevel: req.parentThinkingLevel,
	});
	if (resolvedModel.unresolvedCallModel) {
		return {
			status: "failed",
			output: "",
			error: `Unknown model "${resolvedModel.unresolvedCallModel}".`,
			turns: 0,
			toolCount: 0,
			usage: emptyUsage(),
		};
	}
	const modelRuntime = await resolveSharedModelRuntime(req.modelRegistry);

	const mcpPolicy: McpPolicy = req.callMcp !== undefined ? req.callMcp : req.profile.mcp;
	// Swarm workers escalate via swarm_post({ to: "coordinator" }); disable competing contact_supervisor.
	const includeContactSupervisor = !req.swarmContext && req.background && req.profile.hasContactSupervisor;

	const { transcriptFile, runDir } = req.resumeTranscriptFile
		? { transcriptFile: req.resumeTranscriptFile, runDir: join(dirname(req.resumeTranscriptFile), req.runId) }
		: resolveChildTranscriptPaths(req.parentSessionFile, req.runId);
	if (runDir) {
		mkdirSync(runDir, { recursive: true });
	}

	// Discover skills & context files
	const discoveredSkills = discoverSkillsCached({
		cwd: req.childCwd,
		agentDir: req.agentDir,
		projectTrusted: req.projectTrusted,
	});
	const resolvedSkills = resolveChildSkills({
		discovered: discoveredSkills.skills,
		agentPolicy: req.profile.skills,
		callSkills: req.callSkills,
		allowNestedSubagents: req.profile.allowNestedSubagents,
	});
	const contextFiles = resolveChildContextFiles({
		cwd: req.childCwd,
		agentDir: req.agentDir,
		policy: req.profile.contextFiles,
		mainRepoRoot: req.mainRepoRoot,
	});

	const canNest = req.profile.allowNestedSubagents && req.depth < config.maxDepth;

	// Build MCP bridge
	const { tools: _normalizedTools, excludeTools } = normalizeToolsOption(
		req.profile,
		req.parentActiveTools,
		req.outputSchema,
		includeContactSupervisor,
		false,
		false,
		config.bridgeParentTools,
		canNest,
	);
	const mcpBridge = createMcpBridgeExtension({
		snapshot: req.parentSnapshot,
		mcpPolicy,
		bridgeParentTools: config.bridgeParentTools,
		allowedTools: req.profile.tools,
		excludeTools: excludeTools ?? [],
		childCwd: req.childCwd,
		preserveExactSchemas: req.contextMode === "fork",
	});
	const extraMcpFactory = createExtraProjectMcpFallback({
		parentCwd: req.parentCwd,
		childCwd: req.childCwd,
		projectTrusted: req.projectTrusted,
		mcpPolicy,
		existingServerNames: mcpBridge.bridgedMcpServerNames,
	});

	const wantsCodemode =
		mcpBridge.hasCodemodeOrDeferredMcp ||
		Boolean(extraMcpFactory) ||
		(Array.isArray(req.profile.tools) && req.profile.tools.includes("codemode")) ||
		(req.profile.tools === "inherit" && req.parentActiveTools.includes("codemode"));
	const wantsToolSearch =
		mcpBridge.hasCodemodeOrDeferredMcp ||
		Boolean(extraMcpFactory) ||
		(Array.isArray(req.profile.tools) && req.profile.tools.includes("tool_search")) ||
		(req.profile.tools === "inherit" && req.parentActiveTools.includes("tool_search"));

	const hasAnyMcp =
		mcpPolicy !== "none" &&
		(!Array.isArray(mcpPolicy) || mcpPolicy.length > 0);
	const finalToolsSelection = normalizeToolsOption(
		req.profile,
		req.parentActiveTools,
		req.outputSchema,
		includeContactSupervisor,
		wantsCodemode,
		wantsToolSearch,
		[
			...(hasAnyMcp ? ["mcp__*"] : []),
			...mcpBridge.bridgedExtraToolNames,
			...(req.swarmContext ? ["swarm_post", "swarm_status"] : []),
		],
		canNest,
	);

	// Prepare SessionManager (resume / fork / fresh)
	let sessionManager: SessionManager;
	let forkInfo: ReturnType<typeof buildForkSessionManager> | undefined;

	if (req.resumeTranscriptFile && existsSync(req.resumeTranscriptFile)) {
		sessionManager = SessionManager.open(req.resumeTranscriptFile, dirname(req.resumeTranscriptFile), req.childCwd);
	} else if (req.resumeFileEntries && req.resumeFileEntries.length > 0) {
		sessionManager = SessionManager.inMemory(req.childCwd, { id: req.runId }, req.resumeFileEntries);
	} else if (req.contextMode === "fork") {
		forkInfo = buildForkSessionManager({
			parentSessionManager: req.parentSessionManager,
			parentSessionFile: req.parentSessionFile,
			parentAllTools: req.parentSnapshot.getLiveAllTools(),
			parentActiveTools: req.parentActiveTools,
			cwd: req.childCwd,
			runId: req.runId,
		});
		sessionManager = forkInfo.sessionManager;
	} else if (transcriptFile) {
		mkdirSync(dirname(transcriptFile), { recursive: true });
		const header = {
			type: "session" as const,
			version: 3,
			id: req.runId,
			timestamp: new Date().toISOString(),
			cwd: req.childCwd,
			...(req.parentSessionFile ? { parentSession: req.parentSessionFile } : {}),
		};
		writeFileSync(transcriptFile, `${JSON.stringify(header)}\n`, "utf8");
		sessionManager = SessionManager.open(transcriptFile, dirname(transcriptFile), req.childCwd);
	} else {
		sessionManager = SessionManager.inMemory(req.childCwd, {
			id: req.runId,
			parentSession: req.parentSessionFile,
		});
	}

	const settingsManager = SettingsManager.inMemory(
		{
			...req.parentSettings,
			cacheWarming: "off",
		} as any,
		{ projectTrusted: req.projectTrusted },
	);

	// Build child prompt parts
	const promptPieces: string[] = [];
	if (req.profile.systemPrompt) promptPieces.push(req.profile.systemPrompt);
	if (resolvedSkills.preinjectedXml) promptPieces.push(resolvedSkills.preinjectedXml);
	if (req.swarmContext) {
		const goalPart = req.swarmContext.swarmGoal ? ` | goal: ${req.swarmContext.swarmGoal}` : "";
		const wsPart = req.swarmContext.workspacePath ? `\nYour workspace directory: ${req.swarmContext.workspacePath}` : "";
		promptPieces.push(
			[
				`Swarm member contract: you are "${req.swarmContext.memberName}" in swarm "${req.swarmContext.swarmTitle}"${goalPart}.${wsPart}`,
				'- Use `swarm_post({ to, message, wake? })` to communicate: `to: ["teammate"]` wakes specific peers; `to: "coordinator"` reports completion, blockers, or decisions to the coordinator; `to: "all"` posts a non-waking broadcast note to the shared board.',
				"- Use `swarm_status` to inspect teammate states, workspace paths, and recent board posts.",
				"- Never sleep or poll. Once your current work is done and posted via `swarm_post`, end your turn to return to `waiting`.",
			].join("\n"),
		);
	} else if (!req.background && req.profile.hasContactSupervisor) {
		promptPieces.push(
			"Running in foreground mode: supervisor Q&A is unavailable. If blocked or needing a decision, state the question clearly in your final response.",
		);
	}
	promptPieces.push(
		"Reporting contract: be concise and evidence-backed. Cite exact file paths and line numbers, never restate the task or dump entire files.",
	);
	const childRolePrompt = promptPieces.join("\n\n");

	// State tracked inside runtime extension
	let turns = 0;
	let toolCount = 0;
	let wrapUpSteered = false;
	let maxTurnsAbort = false;
	let capturedStructured: unknown = undefined;
	let hasCapturedStructured = false;
	let structuredRetries = 0;
	let activeSession: AgentSession | undefined;
	const activeArgsByCallId = new Map<string, unknown>();
	const usage = emptyUsage();
	let lastAssistantMessage: AssistantMessage | undefined;

	const runtimeExtension: ExtensionFactory = (childPi) => {
		// Strip Pi <docs> on fresh children unless opted in
		if (req.contextMode === "fresh" && !req.profile.includePiDocs && req.profile.systemPromptMode !== "replace") {
			childPi.on("context_with_system", (event) => {
				let changed = false;
				const mapped = event.messages.map((msg) => {
					if (msg.role === "system" && msg.sections && "docs" in msg.sections) {
						changed = true;
						const sections = { ...msg.sections };
						delete sections.docs;
						return { ...msg, sections };
					}
					return msg;
				});
				return changed ? { messages: mapped } : undefined;
			});
		}

		// MaxTurns tracking and graceful wrap-up steer
		childPi.on("turn_start", () => {
			turns += 1;
			req.onTurnUpdate(turns, toolCount);
			if (turns > maxTurns + structuredRetries) {
				maxTurnsAbort = true;
				req.mainAbortController.abort(new Error(`Exceeded maxTurns (${maxTurns})`));
			}
		});

		childPi.on("tool_execution_start", (event) => {
			toolCount += 1;
			activeArgsByCallId.set(event.toolCallId, event.args);
			req.onTurnUpdate(turns, toolCount, event.toolName);
		});

		childPi.on("tool_execution_end", (event) => {
			const args = activeArgsByCallId.get(event.toolCallId);
			activeArgsByCallId.delete(event.toolCallId);
			const step: SubagentProgressStep = {
				toolName: event.toolName,
				summary: summarizeToolArgs(event.toolName, args),
				isError: event.isError,
			};
			req.onTurnUpdate(turns, toolCount, undefined, step);
			if (maxTurns >= 2 && turns === maxTurns - 1 && !wrapUpSteered && activeSession) {
				wrapUpSteered = true;
				void activeSession.steer(WRAPUP_STEER_MESSAGE).catch(() => undefined);
			}
		});

		childPi.on("message_end", (event) => {
			if (event.message.role === "assistant") {
				const assistant = event.message as AssistantMessage;
				lastAssistantMessage = assistant;
				if (assistant.usage) {
					addUsage(usage, assistant.usage);
					req.onUsageDelta(assistant.usage);
				}
			}
		});

		// Structured output tool (zero extra turn via terminate: true)
		if (req.outputSchema) {
			const schema = req.outputSchema as TSchema;
			childPi.registerTool({
				name: "structured_output",
				label: "Structured Output",
				description:
					"Submit the final validated JSON result matching the required outputSchema. Call this as your final action.",
				promptSnippet: "Submit final validated structured JSON output and terminate",
				parameters: schema,
				async execute(_toolCallId, params) {
					if (!Value.Check(schema, params)) {
						const errors = [...Value.Errors(schema, params)]
							.slice(0, 6)
							.map((e) => `${e.instancePath || "/"}: ${e.message}`)
							.join("; ");
						return {
							content: [{ type: "text", text: `Schema validation failed: ${errors}. Fix and retry.` }],
							isError: true,
							details: undefined,
						};
					}
					capturedStructured = params;
					hasCapturedStructured = true;
					return {
						content: [{ type: "text", text: JSON.stringify(params) }],
						details: params,
						terminate: true,
					} as AgentToolResult<unknown>;
				},
			});
		}

		// contact_supervisor in background mode when enabled by profile
		if (includeContactSupervisor) {
			childPi.registerTool({
				name: "contact_supervisor",
				label: "Contact Supervisor",
				description:
					"Escalate a blocking decision or interview request to the parent supervisor, or send a non-blocking progress update.",
				promptSnippet: "Escalate blocking decisions or progress updates to supervisor",
				parameters: Type.Object({
					reason: Type.Union([
						Type.Literal("need_decision"),
						Type.Literal("interview_request"),
						Type.Literal("progress_update"),
					]),
					message: Type.String({ description: "Concise question, decision needed, or progress update." }),
				}),
				async execute(_toolCallId, params) {
					if (params.reason === "progress_update") {
						req.host.recordProgressUpdate(req.runId, params.message);
						return {
							content: [{ type: "text", text: "Progress update recorded." }],
							details: undefined,
						};
					}
					const reply = await req.host.askSupervisor(req.runId, params.reason, params.message);
					return {
						content: [{ type: "text", text: `Supervisor reply:\n${reply}` }],
						details: { reason: params.reason },
					};
				},
			});
		}

		// Swarm worker tools (swarm_post + swarm_status)
		if (req.swarmContext) {
			req.swarmContext.registerWorkerTools(childPi);
		}

		// Nested delegation (bounded by depth < maxDepth)
		if (canNest) {
			req.host.registerNestedTools(childPi, req.runId, req.depth);
		}

		childPi.on("agent_before_settle", async (event, ctx) => {
			if (event.outcome === "aborted") return undefined;

			// Nested child structured concurrency drain runs first
			if (canNest) {
				const drained = await req.host.handleBeforeSettle(req.runId, event, ctx);
				if (drained && drained.continue) {
					return drained;
				}
			}

			// Structured output enforcement (at most 1 retry)
			if (req.outputSchema && !hasCapturedStructured && event.outcome === "completed") {
				if (structuredRetries < 1) {
					structuredRetries += 1;
					return {
						entries: [
							{
								type: "custom_message",
								customType: "subagent-structured-retry",
								content:
									"You must call the `structured_output` tool with valid JSON matching the required schema before finishing.",
								display: false,
							},
						],
						continue: true,
					};
				}
			}

			return undefined;
		});
	};

	const inlineExtensions: Array<{ name: string; factory: ExtensionFactory; hidden?: boolean }> = [
		{ name: "subagent:runtime", factory: runtimeExtension, hidden: true },
		{ name: "subagent:mcp-bridge", factory: mcpBridge.factory, hidden: true },
	];

	if (wantsCodemode) {
		inlineExtensions.push({
			name: "codemode",
			factory: createCodemodeExtension(),
			hidden: true,
		});
	}
	if (wantsToolSearch) {
		inlineExtensions.push({
			name: "tool_search",
			factory: createToolSearchExtension(),
			hidden: true,
		});
	}
	if (extraMcpFactory) {
		inlineExtensions.push({
			name: "subagent:extra-mcp",
			factory: extraMcpFactory,
			hidden: true,
		});
	}

	// Fork prefix-lock extension (only on fresh fork launch; resumed fork already owns its session)
	const forkLockState = { locked: false };
	const extraForkTools: Tool[] = req.outputSchema
		? [
				{
					name: "structured_output",
					description:
						"Submit the final validated JSON result matching the required outputSchema. Call this as your final action.",
					parameters: req.outputSchema as TSchema,
				},
			]
		: [];
	if (forkInfo) {
		const isSameModel =
			Boolean(forkInfo.parentLastModel) &&
			Boolean(resolvedModel.model) &&
			forkInfo.parentLastModel!.provider === resolvedModel.model!.provider &&
			forkInfo.parentLastModel!.modelId === resolvedModel.model!.id;

		inlineExtensions.push({
			name: "subagent:fork",
			factory: createForkRuntimeExtension({
				agentName: req.profile.name,
				leadingSystemMessage: forkInfo.leadingSystemMessage,
				inheritedMessageCount: forkInfo.inheritedMessageCount,
				inheritedEntryIds: forkInfo.inheritedEntryIds,
				instructionsBlock: childRolePrompt,
				allowedTools: finalToolsSelection.tools,
				extraTools: extraForkTools,
				sameModelAffinityKey: isSameModel ? req.parentSessionId : undefined,
				childModel: resolvedModel.model,
				lockState: forkLockState,
			}),
			hidden: true,
		});
	}

	const explicitExtensionPaths = [...(req.extraChildExtensions ?? [])];
	const extensionPaths = [
		...new Set([...config.childExtensions, ...req.profile.extensions, ...explicitExtensionPaths]),
	];
	const resourceLoader = new ChildResourceLoader({
		cwd: req.childCwd,
		skills: resolvedSkills.catalogSkills,
		skillDiagnostics: discoveredSkills.diagnostics,
		contextFiles,
		systemPrompt: req.contextMode === "fresh" && req.profile.systemPromptMode === "replace"
			? childRolePrompt
			: undefined,
		appendSystemPrompt: req.contextMode === "fresh" && req.profile.systemPromptMode === "append"
			? [childRolePrompt]
			: undefined,
		inlineExtensions,
		extensionPaths,
		explicitExtensionPaths,
	});
	await resourceLoader.init();

	const customTools: ToolDefinition[] = [];
	if (finalToolsSelection.bashAllowed) {
		customTools.push(
			createBashToolDefinition(req.childCwd, {
				spawnHook: (ctx) => ({
					...ctx,
					env: {
						...ctx.env,
						PI_SUBAGENT_CHILD: "1",
						PI_SUBAGENT_DEPTH: String(req.depth),
						PI_SUBAGENT_PARENT_SESSION: req.parentSessionId,
					},
				}),
			}) as ToolDefinition,
		);
	}

	const { session } = await createAgentSession({
		cwd: req.childCwd,
		agentDir: req.agentDir,
		modelRuntime,
		model: resolvedModel.model,
		thinkingLevel: resolvedModel.thinkingLevel,
		tools: finalToolsSelection.tools,
		excludeTools: finalToolsSelection.excludeTools,
		customTools,
		resourceLoader,
		sessionManager,
		settingsManager,
	});

	activeSession = session;

	// Ensure forked child's leading system message (and exact wire toolsAdded) survives Pi's
	// child-level _hiddenDeclarations projection while fork prefix lock is active.
	if (forkInfo?.leadingSystemMessage) {
		const pinnedLead: SystemMessage = structuredClone(forkInfo.leadingSystemMessage);
		if (extraForkTools.length > 0) {
			const existing = new Set((pinnedLead.toolsAdded ?? []).map((t) => t.name));
			const appended = extraForkTools
				.filter((t) => !existing.has(t.name))
				.map((t) => structuredClone(t));
			if (appended.length > 0) {
				pinnedLead.toolsAdded = [...(pinnedLead.toolsAdded ?? []), ...appended];
			}
		}
		const prevTransform = session.agent.transformContext;
		session.agent.transformContext = async (messages, signal) => {
			const transformed = prevTransform ? await prevTransform(messages, signal) : messages;
			if (!forkLockState.locked || transformed[0]?.role !== "system") return transformed;
			const next = [...transformed];
			next[0] = structuredClone(pinnedLead);
			return next;
		};
	}

	// Scope cache retention strictly per child via agent.streamFunction wrapper (never mutate process.env)
	const retention = config.childCacheRetention;
	const origStreamFn = session.agent.streamFunction;
	session.agent.streamFunction = (model, context, streamOpts) => {
		return origStreamFn(model, context, {
			...streamOpts,
			cacheRetention: retention,
			env: {
				...streamOpts?.env,
				PI_CACHE_RETENTION: retention,
			},
		} as typeof streamOpts);
	};

	const onAbort = () => {
		void session.abort().catch(() => undefined);
	};
	let fileEntriesSnapshot: FileEntry[] | undefined;

	try {
		await session.bindExtensions({ mode: "print" });
		req.mainAbortController.signal.addEventListener("abort", onAbort, { once: true });
		req.onSessionReady(session);
		await session.prompt(req.task);
	} finally {
		req.mainAbortController.signal.removeEventListener("abort", onAbort);
		if (!transcriptFile) {
			try {
				const header = session.sessionManager.getHeader();
				const entries = session.sessionManager.getEntries();
				fileEntriesSnapshot = header ? [header, ...entries] : [...entries];
			} catch {
				// Ignore snapshot errors on failed init
			}
		}
		await disposeChildSession(session);
	}

	const finalText = extractAssistantText(lastAssistantMessage);
	const stopReason = lastAssistantMessage?.stopReason;

	if (maxTurnsAbort) {
		return {
			status: "aborted",
			output: finalText,
			error: `Exceeded maxTurns (${maxTurns})`,
			turns,
			toolCount,
			usage,
			transcriptFile,
			runDir,
			fileEntriesSnapshot,
			modelProvider: resolvedModel.model?.provider,
			modelId: resolvedModel.model?.id,
		};
	}

	if (req.mainAbortController.signal.aborted || stopReason === "aborted") {
		const abortReason = req.mainAbortController.signal.reason;
		const reasonMessage = abortReason instanceof Error
			? abortReason.message
			: typeof abortReason === "string"
				? abortReason
				: "Aborted";
		return {
			status: reasonMessage.includes("Timed out") ? "failed" : "aborted",
			output: finalText,
			error: reasonMessage,
			turns,
			toolCount,
			usage,
			transcriptFile,
			runDir,
			fileEntriesSnapshot,
			modelProvider: resolvedModel.model?.provider,
			modelId: resolvedModel.model?.id,
		};
	}

	if (stopReason === "error") {
		return {
			status: "failed",
			output: finalText,
			error: lastAssistantMessage?.errorMessage || "Child model error",
			turns,
			toolCount,
			usage,
			transcriptFile,
			runDir,
			fileEntriesSnapshot,
			modelProvider: resolvedModel.model?.provider,
			modelId: resolvedModel.model?.id,
		};
	}

	if (req.outputSchema && !hasCapturedStructured) {
		return {
			status: "failed",
			output: finalText,
			error: "Child finished without calling structured_output",
			turns,
			toolCount,
			usage,
			transcriptFile,
			runDir,
			fileEntriesSnapshot,
			modelProvider: resolvedModel.model?.provider,
			modelId: resolvedModel.model?.id,
		};
	}

	const resolvedOutput = hasCapturedStructured ? JSON.stringify(capturedStructured) : finalText;
	return {
		status: "completed",
		output: resolvedOutput,
		structured: hasCapturedStructured ? capturedStructured : undefined,
		turns,
		toolCount,
		usage,
		transcriptFile,
		runDir,
		fileEntriesSnapshot,
		modelProvider: resolvedModel.model?.provider,
		modelId: resolvedModel.model?.id,
	};
}
