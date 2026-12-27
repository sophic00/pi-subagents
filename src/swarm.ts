import { existsSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve as resolvePath } from "node:path";
import type { AgentToolResult, ThinkingLevel } from "@earendil-works/pi-agent-core";
import { StringEnum } from "@earendil-works/pi-ai";
import {
	defineTool,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { resolveAgent } from "./agents.ts";
import { resolveChildModel } from "./config.ts";
import type { SubagentCoordinator } from "./coordinator.ts";
import { captureParentToolSnapshot } from "./mcp-bridge.ts";
import { formatCost, formatTokens } from "./output.ts";
import type { ChildExecutionOutcome } from "./runner.ts";
import {
	formatPostTargetLabel,
	formatUnreadPostsForMember,
	getUnreadPostsForMember,
	hasUnreadWakingPostForMember,
	resolvePostRouting,
	resolveSwarmEventsPath,
	SwarmEventLog,
	validateMemberName,
	type SwarmMemberRecord,
	type SwarmPost,
	type SwarmPostTarget,
	type SwarmWorkspaceMode,
} from "./swarm-store.ts";
import type { BridgedParentSnapshot, SubagentRun, WorkspaceHandoff } from "./types.ts";

export type SwarmMemberStatus = "queued" | "working" | "waiting" | "killed";

export const SwarmParams = Type.Object({
	action: Type.Unsafe<"create" | "add" | "post" | "status" | "model" | "kill" | "close">(
		StringEnum(["create", "add", "post", "status", "model", "kill", "close"] as const, {
			description:
				"create a swarm, add a named worker (emit parallel add calls to fan out), post to peers/all, check status, switch a waiting worker's model, kill a worker, or close the swarm.",
		}),
	),
	title: Type.Optional(Type.String({ description: "Swarm title (for create, or auto-create on first add)." })),
	goal: Type.Optional(Type.String({ description: "Swarm goal (for create)." })),
	name: Type.Optional(
		Type.String({
			description: "Worker roster name (lowercase a-z0-9_-, max 24 chars; for add, model, kill).",
		}),
	),
	agent: Type.Optional(
		Type.String({
			description: "Agent profile name for add (default: config defaultAgent).",
		}),
	),
	brief: Type.Optional(
		Type.String({
			description: "Initial assignment for add: what the worker owns and what done looks like.",
		}),
	),
	workspace: Type.Optional(
		Type.Unsafe<SwarmWorkspaceMode>(
			StringEnum(["inherit", "isolated"] as const, {
				description:
					"'inherit' (shared cwd, for readers/reviewers) or 'isolated' (own jj workspace / git worktree, for concurrent writers).",
			}),
		),
	),
	cwd: Type.Optional(
		Type.String({
			description: "Working directory override for add (e.g. a sub-repo or a teammate's isolated workspace path).",
		}),
	),
	model: Type.Optional(
		Type.String({
			description: "Optional 'provider/id[:thinking]' override for create (swarm default for all workers), add, or model.",
		}),
	),
	thinking: Type.Optional(
		Type.Unsafe<ThinkingLevel>(
			StringEnum(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const, {
				description: "Optional thinking level override for add or model.",
			}),
		),
	),
	maxTurns: Type.Optional(
		Type.Number({
			description: "Per-turn budget on add, or total swarm turn cap on create.",
		}),
	),
	maxPosts: Type.Optional(
		Type.Number({
			description: "Total swarm board post cap on create.",
		}),
	),
	timeoutSec: Type.Optional(
		Type.Number({
			description: "Per-turn execution timeout in seconds on add.",
		}),
	),
	skills: Type.Optional(
		Type.Array(Type.String(), {
			description: "Optional skill names to preload on add.",
		}),
	),
	mcp: Type.Optional(
		Type.Array(Type.String(), {
			description: "Optional MCP servers or 'server/tool' allowlist on add ([] disables MCP).",
		}),
	),
	to: Type.Optional(
		Type.Union([Type.Literal("all"), Type.Array(Type.String(), { minItems: 1 })], {
			description: 'For post: explicit member names (e.g. ["backend"]) or "all".',
		}),
	),
	message: Type.Optional(Type.String({ description: "Message body for post." })),
	wake: Type.Optional(
		Type.Boolean({
			description: "For post: wake addressed members (default true).",
		}),
	),
	reason: Type.Optional(Type.String({ description: "Reason for kill or close." })),
	cleanupWorkspace: Type.Optional(
		Type.Boolean({
			description: "Force-delete dirty isolated workspace(s) on kill/close (default false: preserve dirty handoffs).",
		}),
	),
	recentPosts: Type.Optional(
		Type.Number({
			description: "For status: number of recent board posts to return (default 10, max 50).",
		}),
	),
});

export type SwarmToolInput = Static<typeof SwarmParams>;

export const SwarmPostParams = Type.Object({
	to: Type.Union(
		[Type.Literal("coordinator"), Type.Literal("all"), Type.Array(Type.String(), { minItems: 1 })],
		{
			description:
				'Explicit recipient(s): ["teammate"] to wake specific peer(s), "coordinator" to report completion/blockers to the coordinator, or "all" for a non-waking broadcast to the shared board.',
		},
	),
	message: Type.String({ description: "Concise update, review, question, or handoff." }),
	wake: Type.Optional(
		Type.Boolean({
			description:
				'Whether to wake target recipients (default true for peers/coordinator; always false for worker to: "all").',
		}),
	),
});

export type SwarmPostInput = Static<typeof SwarmPostParams>;

export const SwarmStatusParams = Type.Object({
	recentPosts: Type.Optional(
		Type.Number({
			description: "Number of recent board posts to include (default 10, max 30).",
		}),
	),
});

export const SWARM_TOOL_DESCRIPTION =
	"Coordinate a persistent named team of agents over an event-sourced shared board. Use `create` to set a goal/budget, emit parallel `add` calls to spawn named workers (`workspace: \"isolated\"` for concurrent writers, `\"inherit\"` for readers/reviewers), `post` with explicit `to` to message/wake teammates, `status` to inspect roster/workspaces/board, `model` to switch a waiting worker's model, `kill` to retire a worker, and `close` to wind down the swarm. Sleeping workers hold 0 MB RAM and wake reactively when addressed; worker-to-worker chatter stays quiet until a worker posts to `\"coordinator\"` or the whole swarm becomes quiescent.";

export interface SwarmMemberSnapshot {
	name: string;
	runId: string;
	agent: string;
	status: SwarmMemberStatus;
	model?: string;
	workspaceMode: SwarmWorkspaceMode;
	cwd: string;
	turns: number;
	toolCount: number;
	activeTool?: string;
	tokens: number;
	cost: number;
	workspace?: WorkspaceHandoff;
	lastReadSeq: number;
	killed: boolean;
	killReason?: string;
}

export interface SwarmStatusSnapshot {
	swarmId: string;
	title: string;
	goal?: string;
	defaultModel?: string;
	status: "active" | "closed";
	closeReason?: string;
	budgetPaused: boolean;
	postsUsed: number;
	maxPosts: number;
	turnsUsed: number;
	maxTurns: number;
	totalTokens: number;
	totalCost: number;
	workingCount: number;
	queuedCount: number;
	waitingCount: number;
	killedCount: number;
	eventsFile?: string;
	members: SwarmMemberSnapshot[];
	recentPosts: SwarmPost[];
}

export interface SwarmNoticeDetails {
	swarmId: string;
	title: string;
	reason: "coordinator_post" | "quiescent" | "budget_reached" | "member_failed";
	posts: SwarmPost[];
	members: Array<{
		name: string;
		status: SwarmMemberStatus;
		turns: number;
		tokens: number;
		cost: string;
		workspace?: WorkspaceHandoff;
	}>;
	totalTokens: number;
	totalCost: number;
	budgetNote?: string;
}

interface MemberLaunchMeta {
	agent: string;
	workspaceMode: SwarmWorkspaceMode;
	targetCwd: string;
	callMaxTurns?: number;
	callTimeoutSec?: number;
	callSkills?: string[];
	callMcp?: string[];
}

interface ActiveSwarmRuntime {
	swarmId: string;
	log: SwarmEventLog;
	ctx: ExtensionContext;
	parentSnapshot: BridgedParentSnapshot;
	memberMeta: Map<string, MemberLaunchMeta>;
	inFlightMembers: Set<string>;
	pendingCoordinatorPosts: SwarmPost[];
	totalTurns: number;
	turnsSinceCoordinatorWake: number;
	budgetPaused: boolean;
	budgetNoticeSent: boolean;
	closing: boolean;
}

function escapeAttr(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/"/g, "&quot;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

export class SwarmManager {
	private readonly coordinator: SubagentCoordinator;
	private swarmSeq = 0;
	private active?: ActiveSwarmRuntime;
	private lastClosedSnapshot?: SwarmStatusSnapshot;
	private readonly noticeListeners = new Set<(notice: SwarmNoticeDetails, xml: string) => void>();

	constructor(coordinator: SubagentCoordinator) {
		this.coordinator = coordinator;
		this.coordinator.setSwarmActivityHooks({
			hasActiveWork: () => this.hasActiveWork(),
			shutdown: () => this.shutdown(),
			resetForSession: () => this.resetForSession(),
		});
	}

	onCoordinatorNotice(listener: (notice: SwarmNoticeDetails, xml: string) => void): () => void {
		this.noticeListeners.add(listener);
		return () => {
			this.noticeListeners.delete(listener);
		};
	}

	syncSwarmSeqFromSessionFile(sessionFile?: string): void {
		if (!sessionFile) return;
		const swarmsDir = join(dirname(sessionFile), basename(sessionFile, ".jsonl"), "swarms");
		if (!existsSync(swarmsDir)) return;
		try {
			for (const entry of readdirSync(swarmsDir)) {
				const match = /^sw-(\d+)$/.exec(entry);
				if (match) {
					const num = Number(match[1]);
					if (Number.isFinite(num) && num > this.swarmSeq) {
						this.swarmSeq = num;
					}
				}
			}
		} catch {
			// Best-effort scan
		}
	}

	hasActiveSwarm(): boolean {
		return Boolean(this.active && !this.active.closing);
	}

	hasActiveWork(): boolean {
		if (!this.active || this.active.closing) return false;
		if (this.active.inFlightMembers.size > 0) return true;
		if (this.active.pendingCoordinatorPosts.length > 0) return true;
		return false;
	}

	private deriveMemberStatus(member: SwarmMemberRecord): SwarmMemberStatus {
		if (member.killed) return "killed";
		const run = this.coordinator.getRun(member.runId);
		if (!run) return "waiting";
		if (run.state.status === "queued") return "queued";
		if (
			run.state.status === "running" ||
			run.state.status === "waiting_children" ||
			run.state.status === "waiting_parent"
		) {
			return "working";
		}
		return "waiting";
	}

	getStatusSnapshot(recentPostsLimit = 10): SwarmStatusSnapshot | undefined {
		const runtime = this.active;
		if (!runtime) return this.lastClosedSnapshot;
		const state = runtime.log.getState();
		const limit = Math.max(0, Math.min(50, Math.floor(recentPostsLimit)));

		let totalTokens = 0;
		let totalCost = 0;
		let workingCount = 0;
		let queuedCount = 0;
		let waitingCount = 0;
		let killedCount = 0;

		const members: SwarmMemberSnapshot[] = [];
		for (const member of state.members.values()) {
			const run = this.coordinator.getRun(member.runId);
			const status = this.deriveMemberStatus(member);
			if (status === "working") workingCount += 1;
			else if (status === "queued") queuedCount += 1;
			else if (status === "waiting") waitingCount += 1;
			else killedCount += 1;

			const tokens = run?.usage.totalTokens ?? 0;
			const cost = run?.usage.cost.total ?? 0;
			totalTokens += tokens;
			totalCost += cost;

			const activeTool = run && "activeTool" in run.state ? run.state.activeTool : undefined;
			const modelLabel =
				run?.modelProvider && run?.modelId
					? `${run.modelProvider}/${run.modelId}`
					: member.model ?? run?.modelSpec;

			members.push({
				name: member.name,
				runId: member.runId,
				agent: member.agent,
				status,
				model: modelLabel,
				workspaceMode: member.workspaceMode,
				cwd: run?.cwd ?? member.cwd,
				turns: run?.turns ?? 0,
				toolCount: run?.toolCount ?? 0,
				activeTool,
				tokens,
				cost,
				workspace: run?.workspaceHandoff,
				lastReadSeq: member.lastReadSeq,
				killed: member.killed,
				killReason: member.killReason,
			});
		}

		return {
			swarmId: state.swarmId,
			title: state.title,
			goal: state.goal,
			defaultModel: state.defaultModel,
			status: state.closedAt ? "closed" : "active",
			closeReason: state.closeReason,
			budgetPaused: runtime.budgetPaused,
			postsUsed: state.postCount,
			maxPosts: state.maxPosts,
			turnsUsed: runtime.totalTurns,
			maxTurns: state.maxTurns,
			totalTokens,
			totalCost,
			workingCount,
			queuedCount,
			waitingCount,
			killedCount,
			eventsFile: runtime.log.eventsFile,
			members,
			recentPosts: limit > 0 ? state.posts.slice(-limit) : [],
		};
	}

	private ensureSwarm(options: {
		title?: string;
		goal?: string;
		defaultModel?: string;
		maxPosts?: number;
		maxTurns?: number;
		ctx: ExtensionContext;
		parentSnapshot: BridgedParentSnapshot;
	}): ActiveSwarmRuntime {
		if (this.active && !this.active.closing) {
			this.active.ctx = options.ctx;
			this.active.parentSnapshot = options.parentSnapshot;
			return this.active;
		}
		const config = this.coordinator.getConfig();
		const swarmId = `sw-${++this.swarmSeq}`;
		const title = options.title?.trim() || `Swarm ${swarmId}`;
		const maxPosts =
			typeof options.maxPosts === "number" && Number.isFinite(options.maxPosts) && options.maxPosts >= 1
				? Math.floor(options.maxPosts)
				: config.swarmDefaultMaxPosts;
		const maxTurns =
			typeof options.maxTurns === "number" && Number.isFinite(options.maxTurns) && options.maxTurns >= 1
				? Math.floor(options.maxTurns)
				: config.swarmDefaultMaxTurns;
		const eventsFile = resolveSwarmEventsPath(options.ctx.sessionManager.getSessionFile(), swarmId);
		const log = new SwarmEventLog({
			swarmId,
			title,
			goal: options.goal?.trim() || undefined,
			defaultModel: options.defaultModel?.trim() || undefined,
			maxPosts,
			maxTurns,
			eventsFile,
		});
		const runtime: ActiveSwarmRuntime = {
			swarmId,
			log,
			ctx: options.ctx,
			parentSnapshot: options.parentSnapshot,
			memberMeta: new Map(),
			inFlightMembers: new Set(),
			pendingCoordinatorPosts: [],
			totalTurns: 0,
			turnsSinceCoordinatorWake: 0,
			budgetPaused: false,
			budgetNoticeSent: false,
			closing: false,
		};
		this.active = runtime;
		this.lastClosedSnapshot = undefined;
		this.coordinator.notifyExternalStateChange();
		return runtime;
	}

	private buildWorkerToolsRegistrar(runtime: ActiveSwarmRuntime, memberName: string) {
		return (childPi: ExtensionAPI) => {
			childPi.registerTool(
				defineTool({
					name: "swarm_post",
					label: "Swarm Post",
					description:
						'Post a message to the shared swarm board. Pass explicit `to`: `["teammate"]` wakes peer(s), `"coordinator"` escalates/reports completion to the coordinator, and `"all"` posts a non-waking broadcast.',
					exposure: "model-only",
					parameters: SwarmPostParams,
					execute: async (_toolCallId, params) => this.handleWorkerPost(runtime, memberName, params),
				}),
			);
			childPi.registerTool(
				defineTool({
					name: "swarm_status",
					label: "Swarm Status",
					description: "Inspect swarm roster, member statuses, workspace paths, and recent board posts.",
					exposure: "model-only",
					parameters: SwarmStatusParams,
					execute: async (_toolCallId, params) => {
						const snap = this.getStatusSnapshot(Math.min(30, params.recentPosts ?? 10));
						return {
							content: [{ type: "text", text: JSON.stringify(snap ?? { status: "none" }, null, 2) }],
							details: snap,
						};
					},
				}),
			);
		};
	}

	private async handleWorkerPost(
		runtime: ActiveSwarmRuntime,
		memberName: string,
		params: SwarmPostInput,
	): Promise<AgentToolResult<unknown>> {
		if (this.active !== runtime || runtime.closing) {
			return {
				content: [{ type: "text", text: "Swarm is already closed." }],
				isError: true,
				details: undefined,
			};
		}
		const state = runtime.log.getState();
		const sender = state.members.get(memberName);
		if (!sender || sender.killed) {
			return {
				content: [{ type: "text", text: `Member "${memberName}" is no longer active.` }],
				isError: true,
				details: undefined,
			};
		}

		const message = params.message.trim();
		if (!message) {
			return {
				content: [{ type: "text", text: "`message` must be non-empty." }],
				isError: true,
				details: undefined,
			};
		}

		if (runtime.budgetPaused || state.postCount >= state.maxPosts) {
			runtime.budgetPaused = true;
			return {
				content: [
					{
						type: "text",
						text: `Swarm post budget reached (${state.postCount}/${state.maxPosts}); end your turn and wait for the coordinator.`,
					},
				],
				isError: true,
				details: { budgetPaused: true },
			};
		}

		const routing = resolvePostRouting(state, memberName, params.to, params.wake);
		if (!routing.ok) {
			return {
				content: [{ type: "text", text: routing.error }],
				isError: true,
				details: undefined,
			};
		}

		const postEvent = runtime.log.append({
			type: "post",
			postId: runtime.log.nextPostId(),
			from: memberName,
			to: routing.to,
			wake: routing.wake,
			message,
		}) as Extract<ReturnType<SwarmEventLog["append"]>, { type: "post" }>;

		const post: SwarmPost = {
			seq: postEvent.seq,
			ts: postEvent.ts,
			postId: postEvent.postId,
			from: postEvent.from,
			to: postEvent.to,
			wake: postEvent.wake,
			message: postEvent.message,
		};

		const hitPostBudget = runtime.log.getState().postCount >= runtime.log.getState().maxPosts;
		if (hitPostBudget) {
			runtime.budgetPaused = true;
		}

		if (routing.wakeCoordinator) {
			runtime.pendingCoordinatorPosts.push(post);
		}

		const wokenPeers: string[] = [];
		if (!runtime.budgetPaused) {
			for (const target of routing.wakeMembers) {
				if (this.wakeMemberIfIdle(runtime, target)) {
					wokenPeers.push(target);
				}
			}
		} else if (!runtime.budgetNoticeSent) {
			runtime.budgetNoticeSent = true;
			this.flushCoordinatorNotice(
				runtime,
				"budget_reached",
				`Swarm reached maxPosts (${runtime.log.getState().maxPosts}); further auto-wakes paused.`,
			);
		}

		this.coordinator.notifyExternalStateChange();
		return {
			content: [
				{
					type: "text",
					text: JSON.stringify({
						postId: post.postId,
						seq: post.seq,
						to: post.to,
						wake: post.wake,
						wokenPeers,
						wokeCoordinator: routing.wakeCoordinator,
						...(routing.note ? { note: routing.note } : {}),
						...(runtime.budgetPaused ? { budgetPaused: true } : {}),
					}),
				},
			],
			details: { postId: post.postId, seq: post.seq, to: post.to, wake: post.wake },
		};
	}

	private flushCoordinatorNotice(
		runtime: ActiveSwarmRuntime,
		reason: SwarmNoticeDetails["reason"],
		budgetNote?: string,
	): void {
		if (this.active !== runtime || runtime.closing) return;

		const snap = this.getStatusSnapshot(0);
		if (!snap) return;

		const posts = runtime.pendingCoordinatorPosts.splice(0, runtime.pendingCoordinatorPosts.length);
		runtime.turnsSinceCoordinatorWake = 0;

		const state = runtime.log.getState();
		const displayPosts = posts.length > 0 ? posts : state.posts.slice(-5);

		const memberLines = snap.members.map((m) => {
			const ws = m.workspace
				? ` · ${m.workspace.vcs}:${m.workspace.changedFiles.length} files (${m.workspace.workspacePath} @ ${m.workspace.revision})`
				: "";
			return `- ${m.name} [${m.status}] (${m.agent}, t${m.turns}, ${formatTokens(m.tokens)}, ${formatCost(m.cost)}${ws})`;
		});

		const postBlocks = displayPosts.map((p) => {
			const target = formatPostTargetLabel(p.to);
			return `[seq=${p.seq} | from=${p.from} | to=${target}]\n${p.message}`;
		});

		const xml = [
			`<swarm_update id="${escapeAttr(snap.swarmId)}" title="${escapeAttr(snap.title)}" reason="${escapeAttr(reason)}" posts="${snap.postsUsed}/${snap.maxPosts}" turns="${snap.turnsUsed}/${snap.maxTurns}">`,
			...(budgetNote ? [`Note: ${budgetNote}`, ""] : []),
			"Roster:",
			...memberLines,
			...(postBlocks.length > 0 ? ["", "Board:", ...postBlocks] : []),
			"</swarm_update>",
		].join("\n");

		const details: SwarmNoticeDetails = {
			swarmId: snap.swarmId,
			title: snap.title,
			reason,
			posts: displayPosts,
			members: snap.members.map((m) => ({
				name: m.name,
				status: m.status,
				turns: m.turns,
				tokens: m.tokens,
				cost: formatCost(m.cost),
				workspace: m.workspace,
			})),
			totalTokens: snap.totalTokens,
			totalCost: snap.totalCost,
			budgetNote,
		};

		this.coordinator.deliverRootSwarmNotice("swarm-update", xml, details);
		for (const listener of this.noticeListeners) {
			try {
				listener(details, xml);
			} catch {
				// Ignore listener errors
			}
		}
	}

	private wakeMemberIfIdle(
		runtime: ActiveSwarmRuntime,
		memberName: string,
		promptOverride?: string,
		deliveredUpToSeqOverride?: number,
	): boolean {
		if (this.active !== runtime || runtime.closing) return false;
		const state = runtime.log.getState();
		const member = state.members.get(memberName);
		if (!member || member.killed) return false;
		if (runtime.inFlightMembers.has(memberName)) return false;

		const meta = runtime.memberMeta.get(memberName);
		if (!meta) return false;

		const registry = this.coordinator.getRegistry();
		const profile = resolveAgent(registry, meta.agent);
		if (!profile) return false;

		const unread = getUnreadPostsForMember(state, memberName);
		let taskPrompt = promptOverride;
		let deliveredUpToSeq = deliveredUpToSeqOverride ?? member.lastReadSeq;
		if (!taskPrompt) {
			if (unread.length === 0) return false;
			deliveredUpToSeq = unread[unread.length - 1].seq;
			taskPrompt = formatUnreadPostsForMember(memberName, unread);
		}

		runtime.inFlightMembers.add(memberName);

		const existingRun = this.coordinator.getRun(member.runId);
		const run = this.coordinator.launchOrResumeSwarmMember({
			swarmId: runtime.swarmId,
			memberName,
			runId: member.runId,
			existingRunId: existingRun ? member.runId : undefined,
			profile,
			task: taskPrompt,
			targetCwd: meta.targetCwd,
			isolate: meta.workspaceMode === "isolated",
			ctx: runtime.ctx,
			parentSnapshot: runtime.parentSnapshot,
			callModel: member.model,
			callThinking: member.thinking,
			callMaxTurns: meta.callMaxTurns,
			callTimeoutSec: meta.callTimeoutSec,
			callSkills: meta.callSkills,
			callMcp: meta.callMcp,
			swarmContext: {
				swarmId: runtime.swarmId,
				swarmTitle: state.title,
				swarmGoal: state.goal,
				memberName,
				workspacePath: existingRun?.cwd ?? meta.targetCwd,
				registerWorkerTools: this.buildWorkerToolsRegistrar(runtime, memberName),
			},
			onTurnComplete: (settledRun, outcome) =>
				this.onMemberTurnComplete(runtime, memberName, settledRun, outcome, deliveredUpToSeq),
		});

		if (!existingRun && member.runId !== run.id) {
			member.runId = run.id;
		}
		return true;
	}

	private async onMemberTurnComplete(
		runtime: ActiveSwarmRuntime,
		memberName: string,
		run: SubagentRun,
		outcome: ChildExecutionOutcome,
		deliveredUpToSeq: number,
	): Promise<void> {
		runtime.inFlightMembers.delete(memberName);
		if (this.active !== runtime || runtime.closing) return;

		runtime.totalTurns += Math.max(1, outcome.turns);
		runtime.turnsSinceCoordinatorWake += 1;

		const state = runtime.log.getState();
		const member = state.members.get(memberName);

		// Advance cursor ONLY after turn succeeds/completes (at-least-once crash & failure safety)
		if (member && !member.killed && outcome.status !== "failed" && deliveredUpToSeq > member.lastReadSeq) {
			runtime.log.append({
				type: "cursor_advanced",
				member: memberName,
				lastReadSeq: deliveredUpToSeq,
			});
		}

		// Record member failure visibly and wake coordinator
		if (outcome.status === "failed") {
			const postEvent = runtime.log.append({
				type: "post",
				postId: runtime.log.nextPostId(),
				from: memberName,
				to: "coordinator",
				wake: true,
				message: `Turn failed: ${outcome.error || "Unknown error"}`,
			}) as Extract<ReturnType<SwarmEventLog["append"]>, { type: "post" }>;
			runtime.pendingCoordinatorPosts.push({
				seq: postEvent.seq,
				ts: postEvent.ts,
				postId: postEvent.postId,
				from: postEvent.from,
				to: postEvent.to,
				wake: postEvent.wake,
				message: postEvent.message,
			});
			this.flushCoordinatorNotice(runtime, "member_failed", `Member "${memberName}" failed (${run.id}).`);
			this.coordinator.notifyExternalStateChange();
			return;
		}

		// Check swarm-wide turn/post budgets
		const updatedState = runtime.log.getState();
		if (runtime.totalTurns >= updatedState.maxTurns || updatedState.postCount >= updatedState.maxPosts) {
			runtime.budgetPaused = true;
			if (!runtime.budgetNoticeSent) {
				runtime.budgetNoticeSent = true;
				const reasonText =
					runtime.totalTurns >= updatedState.maxTurns
						? `Swarm reached maxTurns (${updatedState.maxTurns}); auto-wakes paused.`
						: `Swarm reached maxPosts (${updatedState.maxPosts}); auto-wakes paused.`;
				this.flushCoordinatorNotice(runtime, "budget_reached", reasonText);
			}
			this.coordinator.notifyExternalStateChange();
			return;
		}

		// Re-wake this member if new waking posts arrived while it was busy
		if (member && !member.killed && hasUnreadWakingPostForMember(updatedState, memberName)) {
			this.wakeMemberIfIdle(runtime, memberName);
			this.coordinator.notifyExternalStateChange();
			return;
		}

		// Flush explicit coordinator posts once this worker's turn settles
		const allIdle = runtime.inFlightMembers.size === 0;
		const anyPendingWake = [...updatedState.members.values()].some(
			(m) => !m.killed && hasUnreadWakingPostForMember(updatedState, m.name),
		);

		if (runtime.pendingCoordinatorPosts.length > 0) {
			this.flushCoordinatorNotice(runtime, allIdle && !anyPendingWake ? "quiescent" : "coordinator_post");
			this.coordinator.notifyExternalStateChange();
			return;
		}

		// Quiescence wakeup: all live members are waiting and no peer wakes are pending
		if (allIdle && !anyPendingWake && runtime.turnsSinceCoordinatorWake > 0) {
			this.flushCoordinatorNotice(runtime, "quiescent");
		}
		this.coordinator.notifyExternalStateChange();
	}

	async postFromUser(to: SwarmPostTarget, message: string, wake = true): Promise<{ ok: boolean; message: string }> {
		const runtime = this.active;
		if (!runtime || runtime.closing) {
			return { ok: false, message: "No active swarm." };
		}
		const trimmed = message.trim();
		if (!trimmed) return { ok: false, message: "Message must be non-empty." };
		const routing = resolvePostRouting(runtime.log.getState(), "user", to, wake);
		if (!routing.ok) return { ok: false, message: routing.error };

		runtime.budgetPaused = false;
		runtime.budgetNoticeSent = false;
		const postEvent = runtime.log.append({
			type: "post",
			postId: runtime.log.nextPostId(),
			from: "user",
			to: routing.to,
			wake: routing.wake,
			message: trimmed,
		});
		const woken: string[] = [];
		for (const target of routing.wakeMembers) {
			if (this.wakeMemberIfIdle(runtime, target)) woken.push(target);
		}
		this.coordinator.notifyExternalStateChange();
		return {
			ok: true,
			message: `Posted #${postEvent.seq} to ${formatPostTargetLabel(routing.to)}${woken.length > 0 ? ` (woke ${woken.join(", ")})` : ""}.`,
		};
	}

	async killMember(
		name: string,
		reason = "Killed by coordinator",
		cleanupWorkspace = false,
	): Promise<{ ok: boolean; message: string; handoff?: WorkspaceHandoff }> {
		const runtime = this.active;
		if (!runtime || runtime.closing) return { ok: false, message: "No active swarm." };
		const normalized = name.trim().toLowerCase();
		const member = runtime.log.getState().members.get(normalized);
		if (!member) return { ok: false, message: `Unknown swarm member "${name}".` };
		if (member.killed) return { ok: false, message: `Swarm member "${normalized}" is already killed.` };

		runtime.log.append({ type: "member_killed", name: normalized, reason });
		runtime.inFlightMembers.delete(normalized);
		await this.coordinator.stopRun(member.runId, reason);
		const wsRes = await this.coordinator.finalizeSwarmMemberWorkspace(member.runId, cleanupWorkspace);
		this.coordinator.notifyExternalStateChange();
		return {
			ok: true,
			message: `Killed member "${normalized}" (${member.runId}).`,
			handoff: wsRes.handoff,
		};
	}

	async closeSwarm(
		reason = "Closed by coordinator",
		cleanupWorkspaces = false,
	): Promise<{ ok: boolean; message: string; snapshot?: SwarmStatusSnapshot; handoffs: Array<{ member: string; handoff: WorkspaceHandoff }> }> {
		const runtime = this.active;
		if (!runtime) return { ok: false, message: "No active swarm.", handoffs: [] };
		if (runtime.closing) return { ok: false, message: "Swarm is already closing.", handoffs: [] };
		runtime.closing = true;
		runtime.pendingCoordinatorPosts.length = 0;

		const state = runtime.log.getState();
		const handoffs: Array<{ member: string; handoff: WorkspaceHandoff }> = [];
		for (const member of state.members.values()) {
			if (!member.killed) {
				await this.coordinator.stopRun(member.runId, reason);
			}
			const wsRes = await this.coordinator.finalizeSwarmMemberWorkspace(member.runId, cleanupWorkspaces);
			if (wsRes.handoff) {
				handoffs.push({ member: member.name, handoff: wsRes.handoff });
			}
		}

		runtime.log.append({ type: "swarm_closed", reason });
		runtime.inFlightMembers.clear();
		const finalSnap = this.getStatusSnapshot(10);
		this.lastClosedSnapshot = finalSnap;
		this.active = undefined;
		this.coordinator.notifyExternalStateChange();
		return {
			ok: true,
			message: `Closed swarm ${state.swarmId} ("${state.title}").`,
			snapshot: finalSnap,
			handoffs,
		};
	}

	async handleSwarmTool(
		params: SwarmToolInput,
		ctx: ExtensionToolContext,
	): Promise<AgentToolResult<unknown>> {
		const parentSnapshot = captureParentToolSnapshot(this.coordinator.getPi(), ctx);
		this.coordinator.cacheRootToolSnapshot(parentSnapshot);

		switch (params.action) {
			case "create": {
				if (this.active && !this.active.closing) {
					return {
						content: [
							{
								type: "text",
								text: `Swarm "${this.active.swarmId}" (${this.active.log.getState().title}) is already active. Close it before creating another.`,
							},
						],
						isError: true,
						details: this.getStatusSnapshot(5),
					};
				}
				if (params.model?.trim()) {
					const checked = resolveChildModel({
						callModel: params.model,
						callThinking: params.thinking,
						config: this.coordinator.getConfig(),
						modelRegistry: ctx.modelRegistry,
						parentModel: ctx.model,
						parentThinkingLevel: ctx.thinkingLevel,
					});
					if (checked.unresolvedCallModel) {
						return {
							content: [{ type: "text", text: `Unknown model "${checked.unresolvedCallModel}".` }],
							isError: true,
							details: undefined,
						};
					}
				}
				const runtime = this.ensureSwarm({
					title: params.title,
					goal: params.goal,
					defaultModel: params.model,
					maxPosts: params.maxPosts,
					maxTurns: params.maxTurns,
					ctx,
					parentSnapshot,
				});
				const snap = this.getStatusSnapshot(0)!;
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify({
								swarmId: snap.swarmId,
								title: snap.title,
								goal: snap.goal,
								defaultModel: snap.defaultModel,
								maxPosts: snap.maxPosts,
								maxTurns: snap.maxTurns,
								eventsFile: runtime.log.eventsFile,
							}),
						},
					],
					details: snap,
				};
			}

			case "add": {
				if (!params.name || !params.brief?.trim()) {
					return {
						content: [{ type: "text", text: 'action "add" requires `name` and `brief`.' }],
						isError: true,
						details: undefined,
					};
				}
				const validated = validateMemberName(params.name);
				if (!validated.ok) {
					return {
						content: [{ type: "text", text: validated.error }],
						isError: true,
						details: undefined,
					};
				}

				const config = this.coordinator.getConfig();
				const registry = this.coordinator.getRegistry();
				const agentName = params.agent?.trim() || config.defaultAgent;
				const profile = resolveAgent(registry, agentName);
				if (!profile) {
					return {
						content: [
							{
								type: "text",
								text: `Unknown agent "${agentName}". Available: ${registry.profiles.map((p) => p.name).join(", ")}`,
							},
						],
						isError: true,
						details: undefined,
					};
				}

				const effectiveModelSpec =
					params.model?.trim() || (this.active && !this.active.closing ? this.active.log.getState().defaultModel : undefined);
				if (effectiveModelSpec) {
					const checked = resolveChildModel({
						callModel: effectiveModelSpec,
						callThinking: params.thinking,
						agentModel: profile.model,
						agentTier: profile.tier,
						config,
						modelRegistry: ctx.modelRegistry,
						parentModel: ctx.model,
						parentThinkingLevel: ctx.thinkingLevel,
					});
					if (checked.unresolvedCallModel) {
						return {
							content: [{ type: "text", text: `Unknown model "${checked.unresolvedCallModel}".` }],
							isError: true,
							details: undefined,
						};
					}
				}

				const runtime = this.ensureSwarm({
					title: params.title,
					goal: params.goal,
					maxPosts: params.maxPosts,
					ctx,
					parentSnapshot,
				});
				const state = runtime.log.getState();

				const existingMember = state.members.get(validated.name);
				if (existingMember && !existingMember.killed) {
					return {
						content: [{ type: "text", text: `Live swarm member "${validated.name}" already exists.` }],
						isError: true,
						details: undefined,
					};
				}
				const liveCount = [...state.members.values()].filter((m) => !m.killed).length;
				if (liveCount >= config.swarmMaxMembers) {
					return {
						content: [{ type: "text", text: `Swarm member limit (${config.swarmMaxMembers}) reached.` }],
						isError: true,
						details: undefined,
					};
				}

				const workspaceMode: SwarmWorkspaceMode =
					params.workspace ?? (profile.isolate ? "isolated" : "inherit");
				const targetCwd = params.cwd?.trim() ? resolvePath(ctx.cwd, params.cwd.trim()) : ctx.cwd;
				const brief = params.brief.trim();

				runtime.memberMeta.set(validated.name, {
					agent: profile.name,
					workspaceMode,
					targetCwd,
					callMaxTurns: params.maxTurns,
					callTimeoutSec: params.timeoutSec,
					callSkills: params.skills,
					callMcp: params.mcp,
				});

				// Allocate real runId upfront so events.jsonl records the authoritative runId
				const allocatedRunId = this.coordinator.allocateRunId();
				runtime.log.append({
					type: "member_added",
					name: validated.name,
					runId: allocatedRunId,
					agent: profile.name,
					model: effectiveModelSpec,
					thinking: params.thinking,
					workspaceMode,
					cwd: targetCwd,
					brief,
				});
				const postEvent = runtime.log.append({
					type: "post",
					postId: runtime.log.nextPostId(),
					from: "coordinator",
					to: [validated.name],
					wake: true,
					message: brief,
				});

				const initialPrompt = [
					`<swarm_assignment member="${validated.name}" swarm="${runtime.swarmId}">`,
					brief,
					"</swarm_assignment>",
					"",
					"Complete your assignment, coordinate with teammates via `swarm_post`, and post to `\"coordinator\"` when done or blocked.",
				].join("\n");

				// Deliver only the assignment post on Turn 1; any concurrent posts remain unread for next wake
				const memberRec = runtime.log.getState().members.get(validated.name)!;
				this.wakeMemberIfIdle(runtime, validated.name, initialPrompt, postEvent.seq);

				return {
					content: [
						{
							type: "text",
							text: JSON.stringify({
								swarmId: runtime.swarmId,
								name: validated.name,
								runId: memberRec.runId,
								agent: profile.name,
								workspace: workspaceMode,
								status: this.deriveMemberStatus(memberRec),
							}),
						},
					],
					details: this.getStatusSnapshot(5),
				};
			}

			case "post": {
				const runtime = this.active;
				if (!runtime || runtime.closing) {
					return {
						content: [{ type: "text", text: "No active swarm. Create one or add a member first." }],
						isError: true,
						details: undefined,
					};
				}
				runtime.ctx = ctx;
				runtime.parentSnapshot = parentSnapshot;
				if (!params.to || !params.message?.trim()) {
					return {
						content: [{ type: "text", text: 'action "post" requires `to` and `message`.' }],
						isError: true,
						details: undefined,
					};
				}
				const routing = resolvePostRouting(runtime.log.getState(), "coordinator", params.to, params.wake);
				if (!routing.ok) {
					return {
						content: [{ type: "text", text: routing.error }],
						isError: true,
						details: undefined,
					};
				}

				// Explicit coordinator intervention resumes budget pause if needed
				runtime.budgetPaused = false;
		runtime.budgetNoticeSent = false;
				const postEvent = runtime.log.append({
					type: "post",
					postId: runtime.log.nextPostId(),
					from: "coordinator",
					to: routing.to,
					wake: routing.wake,
					message: params.message.trim(),
				});

				const woken: string[] = [];
				for (const target of routing.wakeMembers) {
					if (this.wakeMemberIfIdle(runtime, target)) {
						woken.push(target);
					}
				}
				this.coordinator.notifyExternalStateChange();
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify({
								swarmId: runtime.swarmId,
								seq: postEvent.seq,
								to: routing.to,
								wake: routing.wake,
								woken,
							}),
						},
					],
					details: this.getStatusSnapshot(5),
				};
			}

			case "status": {
				const snap = this.getStatusSnapshot(params.recentPosts ?? 10);
				if (!snap) {
					return {
						content: [{ type: "text", text: "No swarm in this session." }],
						details: undefined,
					};
				}
				return {
					content: [{ type: "text", text: JSON.stringify(snap, null, 2) }],
					details: snap,
				};
			}

			case "model": {
				const runtime = this.active;
				if (!runtime || runtime.closing) {
					return {
						content: [{ type: "text", text: "No active swarm." }],
						isError: true,
						details: undefined,
					};
				}
				if (!params.name) {
					return {
						content: [{ type: "text", text: 'action "model" requires `name`.' }],
						isError: true,
						details: undefined,
					};
				}
				if (!params.model?.trim() && !params.thinking) {
					return {
						content: [{ type: "text", text: 'action "model" requires `model` and/or `thinking`.' }],
						isError: true,
						details: undefined,
					};
				}
				const normalized = params.name.trim().toLowerCase();
				const member = runtime.log.getState().members.get(normalized);
				if (!member || member.killed) {
					return {
						content: [{ type: "text", text: `Live swarm member "${params.name}" not found.` }],
						isError: true,
						details: undefined,
					};
				}
				const status = this.deriveMemberStatus(member);
				if (status !== "waiting") {
					return {
						content: [
							{
								type: "text",
								text: `Cannot switch model while "${normalized}" is ${status}; wait until it returns to waiting.`,
							},
						],
						isError: true,
						details: undefined,
					};
				}
				if (params.model?.trim()) {
					const config = this.coordinator.getConfig();
					const checked = resolveChildModel({
						callModel: params.model,
						callThinking: params.thinking,
						config,
						modelRegistry: ctx.modelRegistry,
						parentModel: ctx.model,
						parentThinkingLevel: ctx.thinkingLevel,
					});
					if (checked.unresolvedCallModel) {
						return {
							content: [{ type: "text", text: `Unknown model "${checked.unresolvedCallModel}".` }],
							isError: true,
							details: undefined,
						};
					}
				}
				runtime.log.append({
					type: "member_model_changed",
					name: normalized,
					model: params.model?.trim() || undefined,
					thinking: params.thinking,
				});
				this.coordinator.notifyExternalStateChange();
				return {
					content: [
						{
							type: "text",
							text: `Updated "${normalized}" model=${params.model ?? member.model ?? "(unchanged)"}${params.thinking ? ` thinking=${params.thinking}` : ""}.`,
						},
					],
					details: this.getStatusSnapshot(5),
				};
			}

			case "kill": {
				if (!params.name) {
					return {
						content: [{ type: "text", text: 'action "kill" requires `name`.' }],
						isError: true,
						details: undefined,
					};
				}
				const res = await this.killMember(params.name, params.reason, params.cleanupWorkspace);
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify({
								ok: res.ok,
								message: res.message,
								...(res.handoff ? { workspace: res.handoff } : {}),
							}),
						},
					],
					isError: !res.ok,
					details: this.getStatusSnapshot(5),
				};
			}

			case "close": {
				const res = await this.closeSwarm(params.reason, params.cleanupWorkspace);
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify({
								ok: res.ok,
								message: res.message,
								handoffs: res.handoffs,
								...(res.snapshot
									? {
											totalTokens: res.snapshot.totalTokens,
											totalCost: formatCost(res.snapshot.totalCost),
											postsUsed: res.snapshot.postsUsed,
											turnsUsed: res.snapshot.turnsUsed,
										}
									: {}),
							}),
						},
					],
					isError: !res.ok,
					details: res.snapshot,
				};
			}
		}
	}

	async resetForSession(): Promise<void> {
		if (this.active) {
			await this.closeSwarm("Session switched", false).catch(() => undefined);
		}
		this.lastClosedSnapshot = undefined;
		this.swarmSeq = 0;
	}

	async shutdown(): Promise<void> {
		if (this.active) {
			await this.closeSwarm("Parent session shut down", false).catch(() => undefined);
		}
	}
}
