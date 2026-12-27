import type { AgentTool, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Usage } from "@earendil-works/pi-ai";
import type {
	AgentSession,
	ExtensionAPI,
	PendingNamespace,
	ToolInfo,
} from "@earendil-works/pi-coding-agent";

export type ContextMode = "fresh" | "fork";
export type ContextFilesPolicy = "all" | "project" | "none";
export type SkillsPolicy = "none" | "all" | string[];
export type McpPolicy = "none" | "inherit" | string[];
export type ModelTier = "fast" | "standard" | "deep";
export type SystemPromptMode = "append" | "replace";
export type VcsKind = "jj" | "git";
export type QuestionReason = "need_decision" | "interview_request";
export type CacheRetentionMode = "short" | "long" | "none";

export interface ActiveHandles {
	session: AgentSession;
	abortController: AbortController;
	startedAt: number;
}

export type ChildRunState =
	| { status: "queued"; queuedAt: number }
	| ({ status: "running"; turns: number; activeTool?: string; detached: boolean } & ActiveHandles)
	| ({ status: "waiting_children"; waitingOn: string[]; detached: boolean } & ActiveHandles)
	| ({
			status: "waiting_parent";
			questionId: string;
			reason: QuestionReason;
			question: string;
			askedAt: number;
			replied: boolean;
			resolve: (reply: string) => void;
			reject: (err: Error) => void;
			detached: boolean;
	  } & ActiveHandles)
	| {
			status: "completed";
			startedAt: number;
			endedAt: number;
			output: string;
			structured?: unknown;
			truncated: boolean;
			fullOutputPath?: string;
			transcriptFile?: string;
	  }
	| {
			status: "failed";
			startedAt?: number;
			endedAt: number;
			error: string;
			partialOutput?: string;
			transcriptFile?: string;
	  }
	| {
			status: "aborted";
			startedAt?: number;
			endedAt: number;
			error?: string;
			partialOutput?: string;
			transcriptFile?: string;
	  };

export interface AgentProfile {
	name: string;
	description: string;
	systemPrompt: string;
	advertise: boolean;
	aliases: string[];
	model?: string;
	tier?: ModelTier;
	tools?: string[] | "inherit";
	excludeTools: string[];
	context: ContextMode;
	contextFiles: ContextFilesPolicy;
	skills: SkillsPolicy;
	mcp: McpPolicy;
	systemPromptMode: SystemPromptMode;
	extensions: string[];
	allowNestedSubagents: boolean;
	hasContactSupervisor: boolean;
	isolate: boolean;
	includePiDocs: boolean;
	maxTurns?: number;
	timeoutSec?: number;
	maxOutputBytes?: number;
	source: "builtin" | "user" | "project";
	filePath?: string;
}

export interface SubagentsConfig {
	defaultAgent: string;
	disableBuiltins: boolean;
	maxConcurrency: number;
	maxDepth: number;
	maxSpawnsPerTree: number;
	defaultMaxTurns: number;
	defaultMaxOutputBytes: number;
	childCacheRetention: CacheRetentionMode;
	completionCoalesceMs: number;
	defaultTimeoutSec: number;
	tiers: Partial<Record<ModelTier, string>>;
	bridgeParentTools: string[];
	childExtensions: string[];
	swarmMaxMembers: number;
	swarmDefaultMaxPosts: number;
	swarmDefaultMaxTurns: number;
}

export interface SwarmWorkerRuntimeContext {
	swarmId: string;
	swarmTitle: string;
	swarmGoal?: string;
	memberName: string;
	workspacePath?: string;
	registerWorkerTools: (childPi: ExtensionAPI) => void;
}

export interface WorkspaceInfo {
	vcs: VcsKind;
	repoRoot: string;
	workspacePath: string;
	workspaceName: string;
	baseRevision: string;
}

export interface WorkspaceHandoff {
	workspacePath: string;
	repoRoot: string;
	vcs: VcsKind;
	baseRevision: string;
	revision: string;
	diffStat: string;
	changedFiles: string[];
}

export interface BridgedToolEntry {
	info: ToolInfo;
	tool: AgentTool;
}

export interface BridgedParentSnapshot {
	tools: BridgedToolEntry[];
	pendingNamespaces: PendingNamespace[];
	getLiveAllTools: () => ToolInfo[];
	getLiveCallableTools: () => readonly AgentTool[];
}

export interface SubagentProgressStep {
	toolName: string;
	summary: string;
	isError?: boolean;
}

export interface SubagentProgressSnapshot {
	id: string;
	agent: string;
	label?: string;
	context: ContextMode;
	modelLabel?: string;
	status: ChildRunState["status"];
	turns: number;
	toolCount: number;
	activeTool?: string;
	recentSteps: SubagentProgressStep[];
	usage: Usage;
	elapsedMs: number;
	workspace?: WorkspaceHandoff;
}

export interface SubagentRun {
	id: string;
	agent: string;
	label?: string;
	task: string;
	parentRunId?: string;
	swarmId?: string;
	swarmMember?: string;
	parentCwd: string;
	targetCwd: string;
	cwd: string;
	attempt: number;
	depth: number;
	context: ContextMode;
	background: boolean;
	batchId?: string;
	modelSpec?: string;
	modelProvider?: string;
	modelId?: string;
	thinkingLevel?: ThinkingLevel;
	transcriptFile?: string;
	runDir?: string;
	workspace?: WorkspaceInfo;
	workspaceHandoff?: WorkspaceHandoff;
	usage: Usage;
	toolCount: number;
	turns: number;
	recentSteps: SubagentProgressStep[];
	progressNotes: string[];
	usageRecordedToParent: boolean;
	state: ChildRunState;
}

export interface SubagentToolDetails {
	id: string;
	agent: string;
	label?: string;
	context: ContextMode;
	model?: string;
	status: ChildRunState["status"] | "detached";
	detached?: boolean;
	background?: boolean;
	turns: number;
	toolCount: number;
	durationMs: number;
	usage: Usage;
	truncated?: boolean;
	fullOutputPath?: string;
	transcriptFile?: string;
	workspace?: WorkspaceHandoff;
	structured?: unknown;
	recentSteps?: SubagentProgressStep[];
	error?: string;
}

export interface SubagentBatchSummaryEntry {
	id: string;
	agent: string;
	label?: string;
	status: "completed" | "failed" | "aborted";
	durationMs: number;
	usage: Usage;
	output: string;
	truncated: boolean;
	fullOutputPath?: string;
	transcriptFile?: string;
	workspace?: WorkspaceHandoff;
	structured?: unknown;
	error?: string;
}

export interface SubagentBatchSummary {
	batchId?: string;
	entries: SubagentBatchSummaryEntry[];
}
