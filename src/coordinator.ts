import { existsSync, readFileSync } from "node:fs";
import type { AgentToolResult, AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import { StringEnum } from "@earendil-works/pi-ai";
import {
	defineTool,
	type AgentBeforeSettleEvent,
	type AgentSession,
	type BoundaryResult,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionToolContext,
	type FileEntry,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { resolveAgent, type AgentRegistry } from "./agents.ts";
import { DEFAULT_CONFIG } from "./config.ts";
import { captureParentToolSnapshot } from "./mcp-bridge.ts";
import {
	addUsage,
	cloneUsage,
	emptyUsage,
	formatBatchResultsXml,
	formatCost,
	formatDuration,
	formatTokens,
	truncateAndSpillOutput,
} from "./output.ts";
import { disposeChildSession, executeChildSession, type NestedDelegationHost } from "./runner.ts";
import type {
	AgentProfile,
	ContextMode,
	QuestionReason,
	SubagentBatchSummary,
	SubagentBatchSummaryEntry,
	SubagentProgressStep,
	SubagentRun,
	SubagentToolDetails,
	SubagentsConfig,
	WorkspaceHandoff,
} from "./types.ts";
import { cleanupWorkspace, createIsolatedWorkspace, finalizeWorkspace, inspectWorkspaceChanges } from "./workspace.ts";

export const SubagentParams = Type.Object({
	agent: Type.Optional(
		Type.String({
			description: "Agent profile name (e.g. 'general', 'scout', 'reviewer'). Omit when resuming id.",
		}),
	),
	task: Type.String({
		description: "Self-contained task prompt, or follow-up/steering message when id is set.",
	}),
	label: Type.Optional(
		Type.String({
			description: "Short 3-5 word UI label for this run.",
		}),
	),
	id: Type.Optional(
		Type.String({
			description: "Existing run ID to resume (if idle) or steer (if running).",
		}),
	),
	context: Type.Optional(
		Type.Unsafe<"fresh" | "fork">(
			StringEnum(["fresh", "fork"] as const, {
				description: "'fresh' (isolated, default) or 'fork' (inherits parent history via prompt cache).",
			}),
		),
	),
	background: Type.Optional(
		Type.Boolean({
			description: "Run asynchronously and notify automatically on completion. Default: false.",
		}),
	),
	isolate: Type.Optional(
		Type.Boolean({
			description: "Run in an isolated jj workspace / git worktree (use for concurrent writers).",
		}),
	),
	cwd: Type.Optional(
		Type.String({
			description: "Working directory override (ignored when isolate is true).",
		}),
	),
	model: Type.Optional(
		Type.String({
			description: "Optional 'provider/id[:thinking]' override; omit to use agent/session default.",
		}),
	),
	skills: Type.Optional(
		Type.Array(Type.String(), {
			description: "Optional skill names to preload into this run.",
		}),
	),
	mcp: Type.Optional(
		Type.Array(Type.String(), {
			description: "Optional MCP servers or 'server/tool' allowlist ([] disables MCP).",
		}),
	),
	outputSchema: Type.Optional(
		Type.Unsafe<Record<string, unknown>>({
			type: "object",
			description: "Optional JSON Schema; child terminates by returning validated JSON matching it.",
		}),
	),
});

export type SubagentInput = Static<typeof SubagentParams>;

export const SubagentOpsParams = Type.Object({
	action: Type.Unsafe<"list" | "wait" | "read" | "reply" | "stop" | "cleanup">(
		StringEnum(["list", "wait", "read", "reply", "stop", "cleanup"] as const, {
			description:
				"list runs, wait for id(s), read transcript/output tail, reply to contact_supervisor, stop running id, or cleanup isolated workspace.",
		}),
	),
	id: Type.Optional(Type.String({ description: "Target run ID (omit on list/wait-all)." })),
	message: Type.Optional(Type.String({ description: "Reply text when action is 'reply'." })),
	questionId: Type.Optional(Type.String({ description: "Optional questionId when action is 'reply'." })),
	timeoutSec: Type.Optional(Type.Number({ description: "Max seconds to wait (default 60, max 300)." })),
	tailLines: Type.Optional(Type.Number({ description: "For read: lines from transcript/output tail (default 80)." })),
});

export type SubagentOpsInput = Static<typeof SubagentOpsParams>;

export const SUBAGENT_TOOL_DESCRIPTION =
	"Delegate focused work to a child Pi session. Emit multiple `subagent` calls in one turn to run them in parallel. Pass `id` to continue a finished child or steer a running one. Use `context: \"fork\"` only when the child needs the full conversation history; prefer \"fresh\" for scouting, independent review, or clean-slate implementation. Use `isolate: true` whenever two concurrent agents edit the same repo. Background runs notify you automatically — never sleep or poll.";

export const SUBAGENT_OPS_TOOL_DESCRIPTION =
	"Manage background or isolated subagents: list runs, wait for completion, read output/transcript tail, reply to supervisor questions, stop running subagents, or clean up isolated workspaces.";

class ActiveSemaphore {
	private max: number;
	private active = 0;
	private waiters: Array<() => void> = [];

	constructor(max: number) {
		this.max = Math.max(1, max);
	}

	setMax(max: number): void {
		this.max = Math.max(1, max);
		this.drain();
	}

	get activeCount(): number {
		return this.active;
	}

	get queuedCount(): number {
		return this.waiters.length;
	}

	async acquire(signal?: AbortSignal): Promise<void> {
		if (signal?.aborted) {
			throw signal.reason instanceof Error ? signal.reason : new Error("Aborted while queued");
		}
		if (this.active < this.max) {
			this.active += 1;
			return;
		}
		return new Promise<void>((resolve, reject) => {
			const onAbort = () => {
				const idx = this.waiters.indexOf(grant);
				if (idx !== -1) this.waiters.splice(idx, 1);
				reject(signal?.reason instanceof Error ? signal.reason : new Error("Aborted while queued"));
			};
			const grant = () => {
				signal?.removeEventListener("abort", onAbort);
				this.active += 1;
				resolve();
			};
			this.waiters.push(grant);
			signal?.addEventListener("abort", onAbort, { once: true });
		});
	}

	release(): void {
		if (this.active > 0) this.active -= 1;
		this.drain();
	}

	private drain(): void {
		while (this.active < this.max && this.waiters.length > 0) {
			const next = this.waiters.shift();
			next?.();
		}
	}
}

interface InternalRunRecord extends SubagentRun {
	sessionRef?: AgentSession;
	slotHeld: boolean;
	timeoutTimer?: ReturnType<typeof setTimeout>;
	activeStartedAt?: number;
	remainingTimeoutMs: number;
	fileEntriesSnapshot?: FileEntry[];
	progressNotes: string[];
	settleResolvers: Array<() => void>;
	detachHooks?: Array<() => void>;
	onToolUpdate?: AgentToolUpdateCallback<SubagentToolDetails>;
	lastOutputPath?: string;
}

interface PendingRootWakeup {
	customType: string;
	content: string;
	details: unknown;
}

interface BatchBucket {
	batchId: string;
	ownerId: string | undefined; // undefined = root session
	runIds: Set<string>;
	settledEntries: SubagentBatchSummaryEntry[];
	coalesceTimer?: ReturnType<typeof setTimeout>;
}

interface NestedNotification {
	customType: string;
	content: string;
	details: unknown;
}

export interface CoordinatorOptions {
	pi: ExtensionAPI;
	agentDir: string;
	getConfig: () => SubagentsConfig;
	getRegistry: () => AgentRegistry;
	onStateChange?: () => void;
}

export class SubagentCoordinator implements NestedDelegationHost {
	private readonly pi: ExtensionAPI;
	private readonly agentDir: string;
	private readonly getConfigFn: () => SubagentsConfig;
	private readonly getRegistryFn: () => AgentRegistry;
	private readonly onStateChangeFn?: () => void;

	private readonly semaphore: ActiveSemaphore;
	private readonly runs = new Map<string, InternalRunRecord>();
	private readonly childrenByOwner = new Map<string, Set<string>>();
	private readonly batches = new Map<string, BatchBucket>();
	private readonly nestedInbox = new Map<string, NestedNotification[]>();
	private readonly nestedWaiters = new Map<string, Array<() => void>>();
	private readonly pendingRootWakeups: PendingRootWakeup[] = [];

	private runSeq = 0;
	private questionSeq = 0;
	private treeSpawnCount = 0;
	private disposed = false;
	private uiPromptDepth = 0;

	constructor(options: CoordinatorOptions) {
		this.pi = options.pi;
		this.agentDir = options.agentDir;
		this.getConfigFn = options.getConfig;
		this.getRegistryFn = options.getRegistry;
		this.onStateChangeFn = options.onStateChange;
		this.semaphore = new ActiveSemaphore(options.getConfig().maxConcurrency ?? DEFAULT_CONFIG.maxConcurrency);
	}

	getConfig(): SubagentsConfig {
		const cfg = this.getConfigFn();
		this.semaphore.setMax(cfg.maxConcurrency);
		return cfg;
	}

	private notifyChange(): void {
		this.onStateChangeFn?.();
	}

	private isRunActiveStatus(status: SubagentRun["state"]["status"]): boolean {
		return status === "queued" || status === "running" || status === "waiting_children" || status === "waiting_parent";
	}

	listRuns(): SubagentRun[] {
		return [...this.runs.values()];
	}

	getRun(id: string): SubagentRun | undefined {
		return this.runs.get(id);
	}

	getActiveBackgroundRuns(): SubagentRun[] {
		return [...this.runs.values()].filter((run) => {
			if (!this.isRunActiveStatus(run.state.status)) return false;
			if (run.background) return true;
			if ("detached" in run.state && run.state.detached) return true;
			return false;
		});
	}

	getStats(): { activeSlots: number; queuedCount: number; totalRuns: number } {
		return {
			activeSlots: this.semaphore.activeCount,
			queuedCount: this.semaphore.queuedCount,
			totalRuns: this.runs.size,
		};
	}

	onUiPromptStart(): void {
		this.uiPromptDepth += 1;
	}

	onUiPromptEnd(): void {
		if (this.uiPromptDepth > 0) this.uiPromptDepth -= 1;
		if (this.uiPromptDepth === 0) {
			this.flushRootWakeups();
		}
	}

	private flushRootWakeups(): void {
		if (this.disposed || this.uiPromptDepth > 0) return;
		while (this.pendingRootWakeups.length > 0) {
			const msg = this.pendingRootWakeups.shift()!;
			try {
				this.pi.sendMessage(
					{
						customType: msg.customType,
						content: msg.content,
						display: true,
						details: msg.details,
					},
					{ triggerTurn: true, deliverAs: "followUp" },
				);
			} catch {
				this.disposed = true;
				this.pendingRootWakeups.length = 0;
				return;
			}
		}
	}

	private dispatchRootWakeup(customType: string, content: string, details: unknown): void {
		if (this.disposed) return;
		if (this.uiPromptDepth > 0) {
			this.pendingRootWakeups.push({ customType, content, details });
			return;
		}
		try {
			this.pi.sendMessage(
				{
					customType,
					content,
					display: true,
					details,
				},
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		} catch {
			this.disposed = true;
		}
	}

	private pushNestedNotification(ownerId: string, item: NestedNotification): void {
		const list = this.nestedInbox.get(ownerId) ?? [];
		list.push(item);
		this.nestedInbox.set(ownerId, list);
		const waiters = this.nestedWaiters.get(ownerId);
		if (waiters) {
			this.nestedWaiters.delete(ownerId);
			for (const wake of waiters) wake();
		}
	}

	private getOwnerKey(ownerId: string | undefined): string {
		return ownerId ?? "__root__";
	}

	private getActiveChildren(ownerId: string | undefined): InternalRunRecord[] {
		const childIds = this.childrenByOwner.get(this.getOwnerKey(ownerId));
		if (!childIds) return [];
		const active: InternalRunRecord[] = [];
		for (const id of childIds) {
			const run = this.runs.get(id);
			if (run && this.isRunActiveStatus(run.state.status)) {
				active.push(run);
			}
		}
		return active;
	}

	private releaseRunSlot(run: InternalRunRecord): void {
		if (!run.slotHeld) return;
		run.slotHeld = false;
		this.semaphore.release();
	}

	private async acquireRunSlot(run: InternalRunRecord, signal?: AbortSignal): Promise<void> {
		if (run.slotHeld) return;
		await this.semaphore.acquire(signal);
		run.slotHeld = true;
	}

	pauseActiveExecution(runId: string): void {
		const run = this.runs.get(runId);
		if (!run) return;
		if (run.timeoutTimer) {
			clearTimeout(run.timeoutTimer);
			run.timeoutTimer = undefined;
		}
		if (run.activeStartedAt !== undefined) {
			const delta = Date.now() - run.activeStartedAt;
			run.activeMsAccumulated += delta;
			run.remainingTimeoutMs = Math.max(1000, run.remainingTimeoutMs - delta);
			run.activeStartedAt = undefined;
		}
		this.releaseRunSlot(run);
	}

	resumeActiveExecution(runId: string): void {
		const run = this.runs.get(runId);
		if (!run || this.disposed) return;
		run.activeStartedAt = Date.now();
		if (run.remainingTimeoutMs > 0 && !run.timeoutTimer && "abortController" in run.state) {
			const ac = run.state.abortController;
			run.timeoutTimer = setTimeout(() => {
				ac.abort(new Error(`Timed out after ${Math.round(this.getConfig().defaultTimeoutSec)}s`));
			}, run.remainingTimeoutMs);
		}
	}

	recordProgressUpdate(runId: string, message: string): void {
		const run = this.runs.get(runId);
		if (!run) return;
		run.progressNotes.push(message);
		this.notifyChange();
	}

	async askSupervisor(runId: string, reason: QuestionReason, question: string): Promise<string> {
		const run = this.runs.get(runId);
		if (!run) throw new Error(`Run ${runId} not found`);
		if (!("session" in run.state)) {
			throw new Error(`Run ${runId} is not active`);
		}

		const handles = {
			session: run.state.session,
			abortController: run.state.abortController,
			unsubscribe: run.state.unsubscribe,
			startedAt: run.state.startedAt,
		};
		const detached = "detached" in run.state ? run.state.detached : false;
		const questionId = `q-${++this.questionSeq}`;

		this.pauseActiveExecution(runId);

		const replyPromise = new Promise<string>((resolve, reject) => {
			run.state = {
				status: "waiting_parent",
				questionId,
				reason,
				question,
				askedAt: Date.now(),
				resolve,
				reject,
				detached,
				...handles,
			};
		});
		this.notifyChange();

		const noticeText = `<subagent_question id="${runId}" questionId="${questionId}" agent="${run.agent}" reason="${reason}">\n${question}\n</subagent_question>\n\nReply via subagent_ops({ action: "reply", id: "${runId}", questionId: "${questionId}", message: "..." }).`;
		const details = { id: runId, questionId, agent: run.agent, reason, question };

		if (run.parentRunId || this.nestedWaiters.has("__root__")) {
			this.pushNestedNotification(run.parentRunId ?? "__root__", {
				customType: "subagent-question",
				content: noticeText,
				details,
			});
		} else {
			this.dispatchRootWakeup("subagent-question", noticeText, details);
		}

		const reply = await replyPromise;
		await this.acquireRunSlot(run, handles.abortController.signal);
		if (!this.disposed && run.state.status === "waiting_parent") {
			run.state = {
				status: "running",
				turns: run.turns,
				activeTool: undefined,
				detached,
				...handles,
			};
			this.resumeActiveExecution(runId);
			this.notifyChange();
		}
		return reply;
	}

	private flushReadyBatchesForOwner(ownerKey: string): void {
		for (const [batchKey, bucket] of [...this.batches.entries()]) {
			if (this.getOwnerKey(bucket.ownerId) !== ownerKey) continue;
			if (bucket.settledEntries.length === 0) continue;
			const allDone = [...bucket.runIds].every((id) => {
				const r = this.runs.get(id);
				return !r || !this.isRunActiveStatus(r.state.status);
			});
			if (!allDone) continue;
			if (bucket.coalesceTimer) {
				clearTimeout(bucket.coalesceTimer);
				bucket.coalesceTimer = undefined;
			}
			const entries = bucket.settledEntries.splice(0, bucket.settledEntries.length);
			this.batches.delete(batchKey);
			const xml = formatBatchResultsXml(entries);
			const summary: SubagentBatchSummary = { batchId: bucket.batchId, entries };
			this.pushNestedNotification(ownerKey, {
				customType: "subagent-results",
				content: xml,
				details: summary,
			});
		}
	}

	async handleBeforeSettle(
		ownerId: string,
		event: AgentBeforeSettleEvent,
		ctx: ExtensionContext,
	): Promise<BoundaryResult | undefined> {
		if (this.disposed || event.outcome === "aborted") return undefined;

		// Root session only auto-drains in headless modes (print / json); TUI uses background wakeups
		const isRoot = ownerId === "__root__";
		if (isRoot && ctx.mode !== "print" && ctx.mode !== "json") {
			return undefined;
		}

		const inboxKey = ownerId;
		const flushQueued = (): BoundaryResult | undefined => {
			this.flushReadyBatchesForOwner(inboxKey);
			const queued = this.nestedInbox.get(inboxKey);
			if (!queued || queued.length === 0) return undefined;
			this.nestedInbox.delete(inboxKey);
			return {
				entries: queued.map((item) => ({
					type: "custom_message" as const,
					customType: item.customType,
					content: item.content,
					display: true,
					details: item.details,
				})),
				continue: true,
			};
		};

		const immediate = flushQueued();
		if (immediate) return immediate;

		const activeChildren = this.getActiveChildren(isRoot ? undefined : ownerId);
		if (activeChildren.length === 0) return undefined;

		// Flush any pending coalesce timer for this owner immediately? Wait: let children finish or question arrive
		const nestedOwnerRun = isRoot ? undefined : this.runs.get(ownerId);
		let prevHandles:
			| {
					session: AgentSession;
					abortController: AbortController;
					unsubscribe: () => void;
					startedAt: number;
					detached: boolean;
			  }
			| undefined;

		if (nestedOwnerRun && "session" in nestedOwnerRun.state) {
			prevHandles = {
				session: nestedOwnerRun.state.session,
				abortController: nestedOwnerRun.state.abortController,
				unsubscribe: nestedOwnerRun.state.unsubscribe,
				startedAt: nestedOwnerRun.state.startedAt,
				detached: "detached" in nestedOwnerRun.state ? nestedOwnerRun.state.detached : false,
			};
			this.pauseActiveExecution(ownerId);
			nestedOwnerRun.state = {
				status: "waiting_children",
				waitingOn: activeChildren.map((c) => c.id),
				detached: prevHandles.detached,
				session: prevHandles.session,
				abortController: prevHandles.abortController,
				unsubscribe: prevHandles.unsubscribe,
				startedAt: prevHandles.startedAt,
			};
			this.notifyChange();
		}

		await new Promise<void>((resolve) => {
			const list = this.nestedWaiters.get(inboxKey) ?? [];
			list.push(resolve);
			this.nestedWaiters.set(inboxKey, list);
		});

		if (nestedOwnerRun && prevHandles && !this.disposed) {
			await this.acquireRunSlot(nestedOwnerRun, prevHandles.abortController.signal).catch(() => undefined);
			if (nestedOwnerRun.state.status === "waiting_children") {
				nestedOwnerRun.state = {
					status: "running",
					turns: nestedOwnerRun.turns,
					detached: prevHandles.detached,
					session: prevHandles.session,
					abortController: prevHandles.abortController,
					unsubscribe: prevHandles.unsubscribe,
					startedAt: prevHandles.startedAt,
				};
				this.resumeActiveExecution(ownerId);
				this.notifyChange();
			}
		}

		return flushQueued();
	}

	private buildToolDetails(run: InternalRunRecord, detachedOverride?: boolean): SubagentToolDetails {
		const isDetached =
			detachedOverride ?? ("detached" in run.state ? run.state.detached : false);
		const status: SubagentToolDetails["status"] = isDetached && this.isRunActiveStatus(run.state.status)
			? "detached"
			: run.state.status;
		const endedAt =
			run.state.status === "completed" || run.state.status === "failed" || run.state.status === "aborted"
				? run.state.endedAt
				: Date.now();
		const startedAt = "startedAt" in run.state && run.state.startedAt ? run.state.startedAt : Date.now();
		const durationMs = Math.max(0, endedAt - startedAt);
		return {
			id: run.id,
			agent: run.agent,
			label: run.label,
			context: run.context,
			model: run.modelProvider && run.modelId ? `${run.modelProvider}/${run.modelId}` : run.modelSpec,
			status,
			detached: isDetached || undefined,
			background: run.background || undefined,
			turns: run.turns,
			toolCount: run.toolCount,
			durationMs,
			usage: cloneUsage(run.usage),
			truncated: run.state.status === "completed" ? run.state.truncated : undefined,
			fullOutputPath: run.state.status === "completed" ? run.state.fullOutputPath : undefined,
			transcriptFile: run.transcriptFile,
			workspace: run.workspaceHandoff,
			structured: run.state.status === "completed" ? run.state.structured : undefined,
			recentSteps: run.recentSteps.slice(-5),
			error: run.state.status === "failed" || run.state.status === "aborted" ? run.state.error : undefined,
		};
	}

	private emitToolProgress(run: InternalRunRecord): void {
		if (!run.onToolUpdate) return;
		const statusLine = run.state.status === "queued"
			? `Queued (${run.agent})`
			: "activeTool" in run.state && run.state.activeTool
				? `Running ${run.state.activeTool}...`
				: `Running turn ${run.turns}...`;
		run.onToolUpdate({
			content: [{ type: "text", text: statusLine }],
			details: this.buildToolDetails(run),
		});
	}

	private enqueueBatchSettlement(run: InternalRunRecord, entry: SubagentBatchSummaryEntry): void {
		const ownerKey = run.parentRunId ?? "__root__";
		const batchKey = run.batchId ?? `${ownerKey}:${run.id}`;
		let bucket = this.batches.get(batchKey);
		if (!bucket) {
			bucket = {
				batchId: batchKey,
				ownerId: run.parentRunId,
				runIds: new Set([run.id]),
				settledEntries: [],
			};
			this.batches.set(batchKey, bucket);
		}
		bucket.settledEntries.push(entry);

		const allDone = [...bucket.runIds].every((id) => {
			const r = this.runs.get(id);
			return !r || !this.isRunActiveStatus(r.state.status);
		});

		const flush = () => {
			if (bucket!.coalesceTimer) {
				clearTimeout(bucket!.coalesceTimer);
				bucket!.coalesceTimer = undefined;
			}
			if (bucket!.settledEntries.length === 0) return;
			const entries = bucket!.settledEntries.splice(0, bucket!.settledEntries.length);
			if (allDone) {
				this.batches.delete(batchKey);
			}
			const xml = formatBatchResultsXml(entries);
			const summary: SubagentBatchSummary = { batchId: bucket!.batchId, entries };
			if (bucket!.ownerId || this.nestedWaiters.has("__root__")) {
				this.pushNestedNotification(bucket!.ownerId ?? "__root__", {
					customType: "subagent-results",
					content: xml,
					details: summary,
				});
			} else {
				this.dispatchRootWakeup("subagent-results", xml, summary);
			}
		};

		if (this.disposed) return;

		const ownerIsWaiting = this.nestedWaiters.has(ownerKey);

		if (bucket.runIds.size <= 1) {
			// Single run: small coalesce window catches same-tick sibling completions, else wakes immediately
			const ms = ownerIsWaiting ? 0 : Math.min(this.getConfig().completionCoalesceMs, 250);
			if (ms <= 0) {
				flush();
			} else {
				if (bucket.coalesceTimer) clearTimeout(bucket.coalesceTimer);
				bucket.coalesceTimer = setTimeout(flush, ms);
			}
			return;
		}

		// Multi-child batch: wait until all runs in batch finish so we send ONE combined wakeup
		if (allDone) {
			if (bucket.coalesceTimer) clearTimeout(bucket.coalesceTimer);
			const ms = ownerIsWaiting ? 0 : Math.min(this.getConfig().completionCoalesceMs, 50);
			if (ms <= 0) {
				flush();
			} else {
				bucket.coalesceTimer = setTimeout(flush, ms);
			}
		}
	}

}
