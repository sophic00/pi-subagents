import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
	getCurrentSystemMessage,
	type Api,
	type AssistantMessage,
	type Model,
	type SystemMessage,
	type Tool,
	type ToolResultMessage,
	type UserMessage,
} from "@earendil-works/pi-ai";
import {
	buildSessionContext,
	CURRENT_SESSION_VERSION,
	SessionManager,
	type ContextEditableContent,
	type ExtensionContext,
	type ExtensionFactory,
	type FileEntry,
	type SessionEntry,
	type SessionHeader,
	type SessionMessageEntry,
	type ToolInfo,
} from "@earendil-works/pi-coding-agent";
import { matchesToolPattern } from "./mcp-bridge.ts";

export const FORK_SYNTHETIC_TOOL_RESULT_TEXT = "Delegated to subagent (context forked).";

const OPENAI_PROMPT_CACHE_KEY_APIS = new Set<string>([
	"openai-responses",
	"openai-codex-responses",
	"azure-openai-responses",
	"openai-completions",
]);

export function resolveChildTranscriptPaths(
	parentSessionFile: string | undefined,
	runId: string,
): { transcriptFile?: string; runDir?: string } {
	if (!parentSessionFile) {
		return {};
	}
	const parentDir = dirname(parentSessionFile);
	const parentBase = basename(parentSessionFile, ".jsonl");
	const childrenDir = join(parentDir, parentBase, "children");
	const runDir = join(childrenDir, runId);
	const transcriptFile = join(childrenDir, `${runId}.jsonl`);
	return { transcriptFile, runDir };
}

function isRedactedThinkingBlock(block: unknown): boolean {
	if (typeof block !== "object" || block === null) return false;
	const rec = block as Record<string, unknown>;
	if (rec.type === "redacted_thinking") return true;
	if (rec.type === "thinking" && rec.redacted === true) return true;
	return false;
}

/**
 * Clone a parent session entry for inheritance into a forked child:
 * - Preserves assistant `thinking` + `thinkingSignature` verbatim.
 * - Strips redacted thinking blocks (`redacted_thinking` / `redacted: true`).
 * - Strips signed thinking blocks inside `context_edit` replacements.
 */
export function sanitizeInheritedEntry(entry: SessionEntry): SessionEntry {
	const cloned = structuredClone(entry);
	if (cloned.type === "message" && cloned.message.role === "assistant") {
		const assistant = cloned.message as AssistantMessage;
		if (Array.isArray(assistant.content)) {
			assistant.content = assistant.content.filter((block) => !isRedactedThinkingBlock(block));
		}
		return cloned;
	}
	if (cloned.type === "context_edit" && cloned.replacement && Array.isArray(cloned.replacement.content)) {
		cloned.replacement.content = cloned.replacement.content
			.filter((block) => !isRedactedThinkingBlock(block))
			.map((block) => {
				if (typeof block === "object" && block !== null && (block as { type?: string }).type === "thinking") {
					const copy = { ...(block as unknown as Record<string, unknown>) };
					delete copy.thinkingSignature;
					return copy as never;
				}
				return block;
			}) as ContextEditableContent;
	}
	return cloned;
}

export interface OpenToolCall {
	id: string;
	name: string;
}

/**
 * Find any assistant `toolCall`s in the inherited branch that do not yet have a matching `toolResult`.
 * These exist whenever the parent invokes forked `subagent(...)` tool calls (including parallel calls).
 */
export function findOpenToolCalls(branchEntries: readonly SessionEntry[]): {
	openCalls: OpenToolCall[];
	trailingTimestamp: number;
} {
	const resolvedIds = new Set<string>();
	const candidateCalls: OpenToolCall[] = [];
	let trailingTimestamp = 0;

	for (const entry of branchEntries) {
		if (entry.type !== "message") continue;
		const msg = entry.message;
		if (msg.role === "toolResult") {
			resolvedIds.add(msg.toolCallId);
		} else if (msg.role === "assistant") {
			trailingTimestamp = Math.max(trailingTimestamp, msg.timestamp || 0);
			if (Array.isArray(msg.content)) {
				for (const block of msg.content) {
					if (block.type === "toolCall") {
						candidateCalls.push({ id: block.id, name: block.name });
					}
				}
			}
		}
	}

	const openCalls = candidateCalls.filter((call) => !resolvedIds.has(call.id));
	return { openCalls, trailingTimestamp };
}

export interface ForkSessionBuildResult {
	sessionManager: SessionManager;
	transcriptFile?: string;
	leadingSystemMessage?: SystemMessage;
	inheritedMessageCount: number;
	inheritedEntryIds: Set<string>;
	parentLastModel?: { provider: string; modelId: string };
}

export function buildForkSessionManager(options: {
	parentSessionManager: ExtensionContext["sessionManager"];
	parentSessionFile: string | undefined;
	parentAllTools?: readonly ToolInfo[];
	parentActiveTools?: readonly string[];
	cwd: string;
	runId: string;
}): ForkSessionBuildResult {
	const branch = options.parentSessionManager.getBranch();
	const sanitizedBranch = branch.map(sanitizeInheritedEntry);
	const { openCalls, trailingTimestamp } = findOpenToolCalls(sanitizedBranch);

	// Track parent's last assistant model for same-model session affinity gating
	let parentLastModel: { provider: string; modelId: string } | undefined;
	for (let i = sanitizedBranch.length - 1; i >= 0; i--) {
		const entry = sanitizedBranch[i];
		if (entry.type === "message" && entry.message.role === "assistant") {
			const msg = entry.message as AssistantMessage;
			if (msg.provider && msg.model) {
				parentLastModel = { provider: msg.provider, modelId: msg.model };
			}
			break;
		}
	}

	// Capture parent's replayed leading system message before adding synthetic tool results,
	// stripping declarations hidden by parent's active exposure loadout (e.g. deferred/codemode/hidden)
	// so Turn-1 wire toolsAdded matches the parent's exact prompt-cache prefix.
	const parentProjectionMessages = buildSessionContext(
		options.parentSessionManager.getEntries(),
		options.parentSessionManager.getLeafId(),
	).messages;
	const replayedSystem = getCurrentSystemMessage(parentProjectionMessages);
	const leadingSystemMessage = replayedSystem ? structuredClone(replayedSystem) : undefined;
	if (leadingSystemMessage?.toolsAdded && options.parentAllTools && options.parentActiveTools) {
		const activeSet = new Set(options.parentActiveTools);
		const hiddenNames = new Set<string>();
		for (const info of options.parentAllTools) {
			if (
				info.exposure === "hidden" ||
				info.exposure === "codemode" ||
				(info.exposure === "deferred" && !activeSet.has(info.name))
			) {
				hiddenNames.add(info.name);
			}
		}
		if (hiddenNames.size > 0) {
			const filtered = leadingSystemMessage.toolsAdded.filter((t) => !hiddenNames.has(t.name));
			if (filtered.length > 0) {
				leadingSystemMessage.toolsAdded = filtered;
			} else {
				delete leadingSystemMessage.toolsAdded;
			}
		}
	}

	// Build deterministic synthetic toolResult entries so parallel sibling forks stay byte-identical
	let parentId: string | null = sanitizedBranch.length > 0 ? sanitizedBranch[sanitizedBranch.length - 1].id : null;
	const syntheticEntries: SessionMessageEntry[] = openCalls.map((call, idx) => {
		const tsMs = trailingTimestamp > 0 ? trailingTimestamp + 1 + idx : 1 + idx;
		const isoTs = new Date(tsMs).toISOString();
		const id = `fork_tr_${idx}_${call.id.slice(0, 12)}`;
		const msg: ToolResultMessage = {
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text: FORK_SYNTHETIC_TOOL_RESULT_TEXT }],
			isError: false,
			timestamp: tsMs,
		};
		const entry: SessionMessageEntry = {
			type: "message",
			id,
			parentId,
			timestamp: isoTs,
			message: msg,
		};
		parentId = id;
		return entry;
	});

	const allEntries = [...sanitizedBranch, ...syntheticEntries];
	const inheritedEntryIds = new Set(allEntries.map((e) => e.id));

	const { transcriptFile } = resolveChildTranscriptPaths(options.parentSessionFile, options.runId);
	const parentHeader = options.parentSessionManager.getHeader();
	const header: SessionHeader = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: options.runId,
		timestamp: parentHeader?.timestamp ?? new Date().toISOString(),
		cwd: options.cwd,
		...(options.parentSessionFile ? { parentSession: options.parentSessionFile } : {}),
	};

	const fileEntries: FileEntry[] = [header, ...allEntries];
	let sessionManager: SessionManager;

	if (transcriptFile) {
		mkdirSync(dirname(transcriptFile), { recursive: true });
		const jsonl = `${fileEntries.map((e) => JSON.stringify(e)).join("\n")}\n`;
		writeFileSync(transcriptFile, jsonl, "utf8");
		sessionManager = SessionManager.open(transcriptFile, dirname(transcriptFile), options.cwd);
	} else {
		sessionManager = SessionManager.inMemory(
			options.cwd,
			{ id: options.runId, parentSession: options.parentSessionFile },
			fileEntries,
		);
	}

	const inheritedNonSystemMessages = sessionManager
		.buildSessionContext()
		.messages.filter((msg) => msg.role !== "system");

	return {
		sessionManager,
		transcriptFile,
		leadingSystemMessage,
		inheritedMessageCount: inheritedNonSystemMessages.length,
		inheritedEntryIds,
		parentLastModel,
	};
}

export interface ForkRuntimeOptions {
	agentName: string;
	leadingSystemMessage?: SystemMessage;
	inheritedMessageCount: number;
	inheritedEntryIds: ReadonlySet<string>;
	instructionsBlock: string;
	allowedTools?: readonly string[];
	extraTools?: readonly Tool[];
	sameModelAffinityKey?: string;
	childModel?: Model<Api>;
	lockState?: { locked: boolean };
}

const INSTRUCTIONS_TAG = "<subagent_instructions>";

function prependInstructionsToUserMessage(message: UserMessage, instructionsBlock: string): UserMessage {
	const prefix = `${INSTRUCTIONS_TAG}\n${instructionsBlock}\n</subagent_instructions>\n\n`;
	if (typeof message.content === "string") {
		if (message.content.startsWith(INSTRUCTIONS_TAG)) return message;
		return { ...message, content: `${prefix}${message.content}` };
	}
	if (Array.isArray(message.content)) {
		const first = message.content[0];
		if (first?.type === "text" && first.text.startsWith(INSTRUCTIONS_TAG)) {
			return message;
		}
		return {
			...message,
			content: [{ type: "text", text: prefix }, ...message.content],
		};
	}
	return message;
}

export function createForkRuntimeExtension(options: ForkRuntimeOptions): ExtensionFactory {
	const lockState = options.lockState ?? { locked: false };
	lockState.locked = Boolean(options.leadingSystemMessage);

	return (pi) => {
		pi.on("session_compact", (event) => {
			if (!lockState.locked) return;
			const keptId = event.compactionEntry.firstKeptEntryId;
			if (!keptId || !options.inheritedEntryIds.has(keptId)) {
				// Compaction dropped the inherited prefix; release lock so child uses its lean prompt
				lockState.locked = false;
			}
		});

		pi.on("context_with_system", (event) => {
			const messages = event.messages;
			if (!lockState.locked || !options.leadingSystemMessage) {
				return undefined;
			}

			// If compaction or tree navigation dropped inherited messages, release lock
			const nonSystem = messages.filter((msg) => msg.role !== "system");
			if (nonSystem.length <= options.inheritedMessageCount) {
				lockState.locked = false;
				return undefined;
			}

			// First own user message sits immediately after inherited non-system messages
			const updatedNonSystem: AgentMessage[] = nonSystem.map((msg, idx) => {
				if (idx === options.inheritedMessageCount && msg.role === "user") {
					return prependInstructionsToUserMessage(msg as UserMessage, options.instructionsBlock);
				}
				return msg;
			});

			const pinnedHead = structuredClone(options.leadingSystemMessage);
			if (options.extraTools && options.extraTools.length > 0) {
				const existing = new Set((pinnedHead.toolsAdded ?? []).map((t) => t.name));
				const appended = options.extraTools
					.filter((t) => !existing.has(t.name))
					.map((t) => structuredClone(t));
				if (appended.length > 0) {
					pinnedHead.toolsAdded = [...(pinnedHead.toolsAdded ?? []), ...appended];
				}
			}
			return {
				messages: [pinnedHead, ...updatedNonSystem],
			};
		});

		if (options.allowedTools) {
			const allowedPatterns = [...options.allowedTools];
			pi.on("tool_call", (event) => {
				if (!lockState.locked) return undefined;
				if (allowedPatterns.some((pattern) => matchesToolPattern(event.toolName, pattern))) {
					return undefined;
				}
				return {
					block: true,
					reason: `Tool "${event.toolName}" is not allowed for forked agent "${options.agentName}". Allowed tools: ${allowedPatterns.join(", ") || "(none)"}.`,
				};
			});
		}

		if (options.sameModelAffinityKey) {
			const affinityKey = options.sameModelAffinityKey;
			pi.on("before_provider_headers", (event) => {
				if (!lockState.locked) return;
				if (!event.headers["x-session-affinity"]) {
					event.headers["x-session-affinity"] = affinityKey;
				}
				if (!event.headers["x-session-id"]) {
					event.headers["x-session-id"] = affinityKey;
				}
			});

			const api = options.childModel?.api;
			if (api && OPENAI_PROMPT_CACHE_KEY_APIS.has(api)) {
				pi.on("before_provider_request", (event) => {
					if (!lockState.locked) return undefined;
					if (
						typeof event.payload === "object" &&
						event.payload !== null &&
						!Array.isArray(event.payload)
					) {
						const obj = event.payload as Record<string, unknown>;
						if (obj.prompt_cache_key === undefined) {
							return { ...obj, prompt_cache_key: affinityKey };
						}
					}
					return undefined;
				});
			}
		}
	};
}
