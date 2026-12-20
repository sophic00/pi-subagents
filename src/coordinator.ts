import { existsSync, readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import type { AgentToolResult, AgentToolUpdateCallback, ThinkingLevel } from "@earendil-works/pi-agent-core";
import { StringEnum, type Usage } from "@earendil-works/pi-ai";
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
	getRunElapsedMs,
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
			description:
				"Run asynchronously and notify automatically on completion. Default: false (multiple foreground calls in one turn already run in parallel; use background: true only when continuing with unrelated work or yielding to the user).",
		}),
	),
	isolate: Type.Optional(
		Type.Boolean({
			description: "Run in an isolated jj workspace / git worktree (use for concurrent writers).",
		}),
	),
	cwd: Type.Optional(
		Type.String({
			description: "Working directory override (also selects the target repo when isolate is true).",
		}),
	),
	model: Type.Optional(
		Type.String({
			description: "Optional 'provider/id[:thinking]' override; omit to use agent/session default.",
		}),
	),
	thinking: Type.Optional(
		Type.Unsafe<ThinkingLevel>(
			StringEnum(["off", "minimal", "low", "medium", "high", "xhigh"] as const, {
				description: "Optional thinking level override without changing the model.",
			}),
		),
	),
	maxTurns: Type.Optional(
		Type.Number({
			description: "Optional turn budget override for this run (defaults to profile/config maxTurns).",
		}),
	),
	timeoutSec: Type.Optional(
		Type.Number({
			description: "Optional active-execution timeout override in seconds (defaults to profile/config timeoutSec).",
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
	"Delegate focused work to a child Pi session. Emit multiple `subagent` calls in one turn to run them in parallel — foreground (default, `background: false`) already runs sibling calls concurrently and returns their results directly. Use `background: true` only when you have genuinely independent work or want to yield back to the user while long runs execute; never duplicate a background child's work, and never sleep or poll. Pass `id` to continue a finished child, steer a running one, or reply to a supervisor question. Use `context: \"fork\"` only when the child needs the full conversation history; prefer \"fresh\" for scouting, independent review, or clean-slate implementation. Use `isolate: true` whenever two concurrent agents edit the same repo.";

export const SUBAGENT_OPS_TOOL_DESCRIPTION =
	"Manage background or isolated subagents: list runs, wait for completion, read output/transcript tail, reply to supervisor questions, stop running subagents, or clean up isolated workspaces.";

function clampTimeoutSec(seconds: number): number {
	return Math.min(86_400, Math.max(5, Math.floor(seconds)));
}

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
	rootTreeId: string;
	sessionRef?: AgentSession;
	pendingAbortController?: AbortController;
	slotHeld: boolean;
	timeoutTimer?: ReturnType<typeof setTimeout>;
	activeStartedAt?: number;
	remainingTimeoutMs: number;
	effectiveTimeoutSec: number;
	lastAttemptUsage: Usage;
	fileEntriesSnapshot?: FileEntry[];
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
	private readonly treeSpawnCounts = new Map<string, number>();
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
				ac.abort(new Error(`Timed out after ${run.effectiveTimeoutSec}s`));
			}, run.remainingTimeoutMs);
		}
	}

	recordProgressUpdate(runId: string, message: string): void {
		const run = this.runs.get(runId);
		if (!run) return;
		run.progressNotes.push(message);
		if (run.progressNotes.length > 20) run.progressNotes.shift();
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

		const noticeText = `<subagent_question id="${runId}" questionId="${questionId}" agent="${run.agent}" reason="${reason}">\n${question}\n</subagent_question>\n\nReply directly via subagent({ id: "${runId}", task: "..." }) (or subagent_ops({ action: "reply", id: "${runId}", questionId: "${questionId}", message: "..." })).`;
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

	private registerRunInBatch(batchId: string | undefined, ownerId: string | undefined, runId: string): void {
		if (!batchId) return;
		let bucket = this.batches.get(batchId);
		if (!bucket) {
			bucket = { batchId, ownerId, runIds: new Set(), settledEntries: [] };
			this.batches.set(batchId, bucket);
		}
		bucket.runIds.add(runId);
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

	private async finalizeRunExecution(
		run: InternalRunRecord,
		outcome: Awaited<ReturnType<typeof executeChildSession>>,
		config: SubagentsConfig,
		maxOutputBytes: number,
	): Promise<void> {
		if (run.timeoutTimer) {
			clearTimeout(run.timeoutTimer);
			run.timeoutTimer = undefined;
		}
		this.releaseRunSlot(run);
		run.sessionRef = undefined;
		run.pendingAbortController = undefined;
		if (outcome.fileEntriesSnapshot) {
			run.fileEntriesSnapshot = outcome.fileEntriesSnapshot;
		}
		if (outcome.transcriptFile) run.transcriptFile = outcome.transcriptFile;
		if (outcome.runDir) run.runDir = outcome.runDir;
		if (outcome.modelProvider) run.modelProvider = outcome.modelProvider;
		if (outcome.modelId) run.modelId = outcome.modelId;

		// Finalize isolated workspace (auto-clean if 0 changes; handoff if dirty)
		if (run.workspace) {
			try {
				const finalized = await finalizeWorkspace(run.workspace);
				if (finalized.cleaned) {
					run.workspace = undefined;
					run.workspaceHandoff = undefined;
				} else if (finalized.handoff) {
					run.workspaceHandoff = finalized.handoff;
				}
			} catch {
				// Keep workspace reference so user can clean up manually
			}
		}

		const startedAt = "startedAt" in run.state && run.state.startedAt ? run.state.startedAt : Date.now();
		const endedAt = Date.now();
		const spilled = truncateAndSpillOutput({
			text: outcome.output,
			maxBytes: maxOutputBytes,
			runDir: run.runDir,
			runId: run.id,
			transcriptFile: run.transcriptFile,
		});
		if (spilled.fullOutputPath) run.lastOutputPath = spilled.fullOutputPath;

		const wasDetached = "detached" in run.state ? run.state.detached : false;
		const attemptUsage = cloneUsage(outcome.usage);
		run.lastAttemptUsage = attemptUsage;

		if (outcome.status === "completed") {
			run.state = {
				status: "completed",
				startedAt,
				endedAt,
				output: spilled.text,
				structured: outcome.structured,
				truncated: spilled.truncated,
				fullOutputPath: spilled.fullOutputPath,
				transcriptFile: run.transcriptFile,
			};
		} else if (outcome.status === "aborted") {
			run.state = {
				status: "aborted",
				startedAt,
				endedAt,
				error: outcome.error,
				partialOutput: spilled.text || undefined,
				transcriptFile: run.transcriptFile,
			};
		} else {
			run.state = {
				status: "failed",
				startedAt,
				endedAt,
				error: outcome.error || "Subagent execution failed",
				partialOutput: spilled.text || undefined,
				transcriptFile: run.transcriptFile,
			};
		}

		// Background / detached runs record per-attempt usage via pi.appendUsage ONLY
		// (foreground returns per-attempt usage on AgentToolResult, preventing double-counting on resume)
		const shouldAppendUsage = (run.background || wasDetached) && !run.usageRecordedToParent;
		if (shouldAppendUsage && attemptUsage.totalTokens > 0) {
			run.usageRecordedToParent = true;
			this.pi.appendUsage({
				kind: "subagent",
				provider: run.modelProvider ?? "unknown",
				model: run.modelId ?? "unknown",
				usage: cloneUsage(attemptUsage),
				note: `${run.agent}:${run.id}`,
			});
		}

		if (run.background || wasDetached) {
			const entry: SubagentBatchSummaryEntry = {
				id: run.id,
				agent: run.agent,
				label: run.label,
				status: outcome.status,
				durationMs: Math.max(0, endedAt - startedAt),
				usage: cloneUsage(attemptUsage),
				output: spilled.text,
				truncated: spilled.truncated,
				fullOutputPath: spilled.fullOutputPath,
				transcriptFile: run.transcriptFile,
				workspace: run.workspaceHandoff,
				structured: outcome.structured,
				error: outcome.error,
			};
			this.enqueueBatchSettlement(run, entry);
		}

		// Wake any waiters (`subagent_ops wait`)
		const resolvers = run.settleResolvers.splice(0, run.settleResolvers.length);
		for (const r of resolvers) r();
		this.notifyChange();
	}

	private async startRunExecution(
		run: InternalRunRecord,
		opts: {
			profile: AgentProfile;
			task: string;
			ctx: ExtensionContext;
			parentSnapshot: ReturnType<typeof captureParentToolSnapshot>;
			callModel?: string;
			callThinking?: ThinkingLevel;
			callMaxTurns?: number;
			callTimeoutSec?: number;
			callSkills?: string[];
			callMcp?: string[];
			outputSchema?: Record<string, unknown>;
			resumeTranscriptFile?: string;
			resumeFileEntries?: FileEntry[];
			externalSignal?: AbortSignal;
		},
	): Promise<void> {
		const config = this.getConfig();
		const maxOutputBytes = opts.profile.maxOutputBytes ?? config.defaultMaxOutputBytes;
		const effectiveTimeoutSec = clampTimeoutSec(
			opts.callTimeoutSec ?? opts.profile.timeoutSec ?? config.defaultTimeoutSec,
		);
		const abortController = new AbortController();
		run.pendingAbortController = abortController;
		run.effectiveTimeoutSec = effectiveTimeoutSec;
		run.lastAttemptUsage = emptyUsage();
		const baseTurns = run.turns;
		const baseToolCount = run.toolCount;

		const linkExternalAbort = () => {
			if (!run.background && !("detached" in run.state && run.state.detached)) {
				abortController.abort(opts.externalSignal?.reason ?? new Error("Parent tool call aborted"));
			}
		};
		if (!run.background && opts.externalSignal) {
			if (opts.externalSignal.aborted) {
				linkExternalAbort();
			} else {
				opts.externalSignal.addEventListener("abort", linkExternalAbort, { once: true });
			}
		}

		try {
			await this.acquireRunSlot(run, abortController.signal);
			if (this.disposed || abortController.signal.aborted) {
				throw abortController.signal.reason instanceof Error
					? abortController.signal.reason
					: new Error("Aborted");
			}

			// Create isolated workspace if requested (only on fresh launch, not resume).
			// Uses run.cwd (which honors params.cwd) so multi-repo umbrella dirs work cleanly.
			if (opts.profile.isolate && !run.workspace && !opts.resumeTranscriptFile && !opts.resumeFileEntries) {
				run.workspace = await createIsolatedWorkspace({
					cwd: run.cwd,
					runId: run.id,
				});
				run.cwd = run.workspace.workspacePath;
			}

			const startedAt = Date.now();
			run.activeStartedAt = startedAt;
			run.remainingTimeoutMs = effectiveTimeoutSec * 1000;
			run.timeoutTimer = setTimeout(() => {
				abortController.abort(new Error(`Timed out after ${effectiveTimeoutSec}s`));
			}, run.remainingTimeoutMs);

			let readySession!: AgentSession;
			const outcome = await executeChildSession({
				runId: run.id,
				profile: opts.profile,
				task: opts.task,
				contextMode: run.context,
				background: run.background,
				parentRunId: run.parentRunId,
				parentCwd: run.parentCwd,
				childCwd: run.cwd,
				mainRepoRoot: run.workspace?.repoRoot,
				depth: run.depth,
				parentSessionId: opts.ctx.sessionManager.getSessionId(),
				parentSessionFile: opts.ctx.sessionManager.getSessionFile(),
				parentSessionManager: opts.ctx.sessionManager,
				parentModel: opts.ctx.model,
				parentThinkingLevel: opts.ctx.thinkingLevel,
				parentActiveTools: this.pi.getActiveTools(),
				modelRegistry: opts.ctx.modelRegistry,
				parentSnapshot: opts.parentSnapshot,
				parentSettings: this.pi.getSettings() as unknown as Record<string, unknown>,
				agentDir: this.agentDir,
				projectTrusted: opts.ctx.isProjectTrusted(),
				callModel: opts.callModel,
				callThinking: opts.callThinking,
				callMaxTurns: opts.callMaxTurns,
				callSkills: opts.callSkills,
				callMcp: opts.callMcp,
				outputSchema: opts.outputSchema,
				resumeTranscriptFile: opts.resumeTranscriptFile,
				resumeFileEntries: opts.resumeFileEntries,
				mainAbortController: abortController,
				host: this,
				onSessionReady: (session) => {
					readySession = session;
					run.sessionRef = session;
					const wasDetached = "detached" in run.state ? run.state.detached : false;
					run.state = {
						status: "running",
						turns: run.turns,
						detached: wasDetached,
						session,
						abortController,
						unsubscribe: () => {},
						startedAt,
					};
					this.notifyChange();
					this.emitToolProgress(run);
				},
				onTurnUpdate: (turns, toolCount, activeTool, step) => {
					run.turns = baseTurns + turns;
					run.toolCount = baseToolCount + toolCount;
					if (step) {
						run.recentSteps.push(step);
						if (run.recentSteps.length > 20) run.recentSteps.shift();
					}
					if (run.state.status === "running") {
						run.state.turns = run.turns;
						run.state.activeTool = activeTool;
					}
					this.notifyChange();
					this.emitToolProgress(run);
				},
				onUsageDelta: (delta) => {
					addUsage(run.usage, delta);
					addUsage(run.lastAttemptUsage, delta);
				},
			});

			void readySession;
			await this.finalizeRunExecution(run, outcome, config, maxOutputBytes);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			await this.finalizeRunExecution(
				run,
				{
					status: abortController.signal.aborted && !msg.includes("Timed out") ? "aborted" : "failed",
					output: "",
					error: msg,
					turns: run.turns,
					toolCount: run.toolCount,
					usage: cloneUsage(run.lastAttemptUsage),
				},
				config,
				maxOutputBytes,
			);
		} finally {
			opts.externalSignal?.removeEventListener("abort", linkExternalAbort);
		}
	}

	async runSubagentTool(
		params: SubagentInput,
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback<SubagentToolDetails> | undefined,
		ctx: ExtensionToolContext,
		ownerRunId: string | undefined,
		depth: number,
	): Promise<AgentToolResult<SubagentToolDetails>> {
		if (this.disposed) {
			throw new Error("Subagent coordinator has shut down");
		}
		const config = this.getConfig();
		const registry = this.getRegistryFn();

		// Handle steering or resuming an existing run via `id`
		if (params.id) {
			const existing = this.runs.get(params.id);
			if (!existing) {
				return {
					content: [{ type: "text", text: `Subagent run "${params.id}" not found.` }],
					isError: true,
					details: undefined as never,
				};
			}

			if (existing.state.status === "waiting_parent") {
				const resolve = existing.state.resolve;
				resolve(params.task);
				return {
					content: [{ type: "text", text: `Delivered reply to waiting run ${existing.id}.` }],
					details: this.buildToolDetails(existing),
				};
			}

			if (existing.state.status === "waiting_children") {
				this.pushNestedNotification(existing.id, {
					customType: "subagent-steer",
					content: `<supervisor_steer>\n${params.task}\n</supervisor_steer>`,
					details: { id: existing.id },
				});
				return {
					content: [{ type: "text", text: `Steered waiting subagent ${existing.id}.` }],
					details: this.buildToolDetails(existing),
				};
			}

			if (existing.state.status === "running") {
				await existing.state.session.steer(params.task);
				return {
					content: [{ type: "text", text: `Steered running subagent ${existing.id}.` }],
					details: this.buildToolDetails(existing),
				};
			}

			if (existing.state.status === "queued") {
				existing.task = `${existing.task}\n\nFollow-up: ${params.task}`;
				return {
					content: [{ type: "text", text: `Updated queued subagent ${existing.id}.` }],
					details: this.buildToolDetails(existing),
				};
			}

			// Terminal state -> resume from disk or in-memory snapshot
			const profile = resolveAgent(registry, params.agent ?? existing.agent);
			if (!profile) {
				return {
					content: [{ type: "text", text: `Unknown agent profile "${params.agent ?? existing.agent}".` }],
					isError: true,
					details: undefined as never,
				};
			}
			const background = params.background ?? existing.background;
			const resumeOwnerKey = this.getOwnerKey(existing.parentRunId);
			const resumeLeafId = ctx.sessionManager.getLeafId() ?? "root";
			const resumeBatchId = background ? `${resumeOwnerKey}:${resumeLeafId}` : undefined;
			existing.background = background;
			existing.batchId = resumeBatchId;
			existing.onToolUpdate = background ? undefined : onUpdate;
			existing.state = { status: "queued", queuedAt: Date.now() };
			existing.usageRecordedToParent = false;

			this.registerRunInBatch(resumeBatchId, existing.parentRunId, existing.id);

			const parentSnapshot = captureParentToolSnapshot(this.pi, ctx);
			const runPromise = this.startRunExecution(existing, {
				profile,
				task: params.task,
				ctx,
				parentSnapshot,
				callModel: params.model,
				callThinking: params.thinking,
				callMaxTurns: params.maxTurns,
				callTimeoutSec: params.timeoutSec,
				callSkills: params.skills,
				callMcp: params.mcp,
				outputSchema: params.outputSchema,
				resumeTranscriptFile: existing.transcriptFile,
				resumeFileEntries: existing.fileEntriesSnapshot,
				externalSignal: signal,
			});

			if (background) {
				void runPromise;
				return {
					content: [
						{
							type: "text",
							text: JSON.stringify({
								id: existing.id,
								agent: existing.agent,
								status: existing.state.status,
								background: true,
								resumed: true,
								note: "Detached — do not duplicate this child's work. End your turn to receive <subagent_results> automatically, or continue only with unrelated work.",
							}),
						},
					],
					details: this.buildToolDetails(existing),
				};
			}

			return this.awaitForegroundOrDetach(existing, runPromise);
		}

		// Launch new subagent run
		if (depth > config.maxDepth) {
			return {
				content: [{ type: "text", text: `Max subagent depth (${config.maxDepth}) exceeded.` }],
				isError: true,
				details: undefined as never,
			};
		}

		const ownerKey = this.getOwnerKey(ownerRunId);
		const leafId = ctx.sessionManager.getLeafId() ?? "root";
		const rootTreeId = ownerRunId ? (this.runs.get(ownerRunId)?.rootTreeId ?? ownerRunId) : leafId;
		const currentTreeSpawns = this.treeSpawnCounts.get(rootTreeId) ?? 0;
		if (currentTreeSpawns >= config.maxSpawnsPerTree) {
			return {
				content: [{ type: "text", text: `Tree spawn limit (${config.maxSpawnsPerTree}) reached.` }],
				isError: true,
				details: undefined as never,
			};
		}

		const requestedAgent = params.agent?.trim() || config.defaultAgent;
		const profile = resolveAgent(registry, requestedAgent);
		if (!profile) {
			return {
				content: [
					{
						type: "text",
						text: `Unknown agent "${requestedAgent}". Available: ${registry.profiles.map((p) => p.name).join(", ")}`,
					},
				],
				isError: true,
				details: undefined as never,
			};
		}

		this.treeSpawnCounts.set(rootTreeId, currentTreeSpawns + 1);
		const runId = `sa-${++this.runSeq}`;
		const contextMode: ContextMode = params.context ?? profile.context;
		const background = params.background ?? false;
		const effectiveProfile: AgentProfile = params.isolate !== undefined
			? { ...profile, isolate: params.isolate }
			: profile;

		const parentCwd = ctx.cwd;
		const targetCwd = params.cwd?.trim() ? resolvePath(parentCwd, params.cwd.trim()) : parentCwd;
		const batchId = background ? `${ownerKey}:${leafId}` : undefined;

		this.registerRunInBatch(batchId, ownerRunId, runId);

		const effectiveTimeoutSec = clampTimeoutSec(
			params.timeoutSec ?? effectiveProfile.timeoutSec ?? config.defaultTimeoutSec,
		);

		const run: InternalRunRecord = {
			id: runId,
			rootTreeId,
			agent: effectiveProfile.name,
			label: params.label,
			task: params.task,
			parentRunId: ownerRunId,
			parentCwd,
			cwd: targetCwd,
			depth,
			context: contextMode,
			background,
			batchId,
			modelSpec: params.model ?? effectiveProfile.model,
			thinkingLevel: params.thinking,
			usage: emptyUsage(),
			lastAttemptUsage: emptyUsage(),
			toolCount: 0,
			turns: 0,
			recentSteps: [],
			progressNotes: [],
			usageRecordedToParent: false,
			activeMsAccumulated: 0,
			slotHeld: false,
			remainingTimeoutMs: effectiveTimeoutSec * 1000,
			effectiveTimeoutSec,
			settleResolvers: [],
			onToolUpdate: background ? undefined : onUpdate,
			state: { status: "queued", queuedAt: Date.now() },
		};

		this.runs.set(runId, run);
		const owned = this.childrenByOwner.get(ownerKey) ?? new Set();
		owned.add(runId);
		this.childrenByOwner.set(ownerKey, owned);
		this.notifyChange();

		const parentSnapshot = captureParentToolSnapshot(this.pi, ctx);
		const runPromise = this.startRunExecution(run, {
			profile: effectiveProfile,
			task: params.task,
			ctx,
			parentSnapshot,
			callModel: params.model,
			callThinking: params.thinking,
			callMaxTurns: params.maxTurns,
			callTimeoutSec: params.timeoutSec,
			callSkills: params.skills,
			callMcp: params.mcp,
			outputSchema: params.outputSchema,
			externalSignal: signal,
		});

		if (background) {
			void runPromise;
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify({
							id: run.id,
							agent: run.agent,
							status: run.state.status,
							background: true,
							queued: run.state.status === "queued",
							note: "Detached — do not duplicate this child's work. End your turn to receive <subagent_results> automatically, or continue only with unrelated work.",
						}),
					},
				],
				details: this.buildToolDetails(run),
			};
		}

		return this.awaitForegroundOrDetach(run, runPromise);
	}

	private async awaitForegroundOrDetach(
		run: InternalRunRecord,
		runPromise: Promise<void>,
	): Promise<AgentToolResult<SubagentToolDetails>> {
		let detached = false;
		await new Promise<void>((resolve) => {
			const onDetach = () => {
				detached = true;
				resolve();
			};
			run.detachHooks = run.detachHooks ?? [];
			run.detachHooks.push(onDetach);
			void runPromise.then(() => resolve(), () => resolve());
		});

		if (detached) {
			return {
				content: [
					{
						type: "text",
						text: JSON.stringify({
							id: run.id,
							agent: run.agent,
							status: "running",
							detached: true,
							message: "Detached to background; completion will notify automatically.",
						}),
					},
				],
				details: this.buildToolDetails(run, true),
			};
		}

		const details = this.buildToolDetails(run);
		const isError = run.state.status === "failed" || run.state.status === "aborted";

		let text = "";
		if (run.state.status === "completed") {
			text = run.state.output;
		} else if (run.state.status === "failed" || run.state.status === "aborted") {
			text = `Subagent ${run.id} (${run.agent}) ${run.state.status}: ${run.state.error ?? "Aborted"}${
				run.state.partialOutput ? `\n\nPartial output:\n${run.state.partialOutput}` : ""
			}`;
		}

		if (run.workspaceHandoff) {
			text = `${text}\n\n[Isolated ${run.workspaceHandoff.vcs} workspace kept at ${run.workspaceHandoff.workspacePath} (${run.workspaceHandoff.changedFiles.length} changed files, rev ${run.workspaceHandoff.revision})]`.trim();
		}

		const result: AgentToolResult<SubagentToolDetails> = {
			content: [{ type: "text", text }],
			details,
			isError,
		};
		if (run.lastAttemptUsage.totalTokens > 0) {
			run.usageRecordedToParent = true;
			result.usage = cloneUsage(run.lastAttemptUsage);
		}
		return result;
	}

	detachActiveForeground(): string[] {
		const detachedIds: string[] = [];
		for (const run of this.runs.values()) {
			if (run.background) continue;
			if (!this.isRunActiveStatus(run.state.status)) continue;
			if ("detached" in run.state) {
				run.state.detached = true;
			}
			run.background = true;
			run.onToolUpdate = undefined;
			detachedIds.push(run.id);
			const hooks = run.detachHooks?.splice(0, run.detachHooks.length) ?? [];
			for (const h of hooks) h();
		}
		if (detachedIds.length > 0) {
			this.notifyChange();
		}
		return detachedIds;
	}

	async stopRun(id: string, reason = "Stopped by caller"): Promise<boolean> {
		const run = this.runs.get(id);
		if (!run) return false;

		// Cascade abort descendants first
		const children = this.childrenByOwner.get(id);
		if (children) {
			for (const childId of children) {
				await this.stopRun(childId, `Parent ${id} stopped`);
			}
		}

		if (!this.isRunActiveStatus(run.state.status)) return false;

		if (run.state.status === "queued") {
			if (!run.pendingAbortController) return false;
			run.pendingAbortController.abort(new Error(reason));
			return true;
		}

		if (run.state.status === "waiting_parent") {
			run.state.reject(new Error(reason));
		}
		if ("abortController" in run.state) {
			run.state.abortController.abort(new Error(reason));
		}
		if ("session" in run.state) {
			await run.state.session.abort().catch(() => undefined);
		}
		return true;
	}

	async cleanupRunWorkspace(id: string): Promise<{ cleaned: boolean; message: string }> {
		const run = this.runs.get(id);
		if (!run) return { cleaned: false, message: `Run ${id} not found.` };
		const ws = run.workspace ?? (run.workspaceHandoff
			? {
					vcs: run.workspaceHandoff.vcs,
					repoRoot: run.workspaceHandoff.repoRoot,
					workspacePath: run.workspaceHandoff.workspacePath,
					workspaceName: `pi-${run.id}`,
				}
			: undefined);
		if (!ws) {
			return { cleaned: false, message: `Run ${id} has no isolated workspace.` };
		}
		await cleanupWorkspace(ws);
		run.workspace = undefined;
		run.workspaceHandoff = undefined;
		this.notifyChange();
		return { cleaned: true, message: `Cleaned up ${ws.vcs} workspace at ${ws.workspacePath}.` };
	}

	async inspectRunDiff(id: string): Promise<string | undefined> {
		const run = this.runs.get(id);
		if (!run) return undefined;
		const ws = run.workspace ?? (run.workspaceHandoff
			? {
					vcs: run.workspaceHandoff.vcs,
					repoRoot: run.workspaceHandoff.repoRoot,
					workspacePath: run.workspaceHandoff.workspacePath,
					workspaceName: `pi-${run.id}`,
				}
			: undefined);
		if (!ws) return undefined;
		const summary = await inspectWorkspaceChanges(ws);
		return `${ws.vcs} @ ${summary.revision || "?"}\n${summary.diffStat || "(no diff stat)"}`;
	}

	readRunTail(id: string, tailLines = 80): string | undefined {
		const run = this.runs.get(id);
		if (!run) return undefined;
		const linesToKeep = Math.max(1, Math.min(500, tailLines));

		if (run.lastOutputPath && existsSync(run.lastOutputPath)) {
			const lines = readFileSync(run.lastOutputPath, "utf8").split("\n");
			return lines.slice(-linesToKeep).join("\n");
		}
		if (run.transcriptFile && existsSync(run.transcriptFile)) {
			const lines = readFileSync(run.transcriptFile, "utf8").trim().split("\n");
			return lines.slice(-linesToKeep).join("\n");
		}
		if (run.state.status === "completed") return run.state.output;
		if (run.state.status === "failed" || run.state.status === "aborted") {
			return run.state.partialOutput ?? run.state.error;
		}
		const sections: string[] = [];
		if (run.progressNotes.length > 0) {
			sections.push("Progress updates:\n" + run.progressNotes.slice(-5).map((n) => `  • ${n}`).join("\n"));
		}
		if (run.recentSteps.length > 0) {
			sections.push("Recent steps:\n" + run.recentSteps.slice(-10).map((s) => `  - ${s.summary}`).join("\n"));
		}
		return sections.join("\n\n") || `Status: ${run.state.status}`;
	}

	async handleOpsTool(
		params: SubagentOpsInput,
		ownerRunId: string | undefined,
	): Promise<AgentToolResult<unknown>> {
		switch (params.action) {
			case "list": {
				const now = Date.now();
				const items = this.listRuns().map((r) => {
					const elapsedMs = getRunElapsedMs(r.state, now);
					const activeTool = "activeTool" in r.state ? r.state.activeTool : undefined;
					const lastProgressNote = r.progressNotes.at(-1);
					return {
						id: r.id,
						agent: r.agent,
						label: r.label,
						parentRunId: r.parentRunId,
						status: r.state.status,
						model: r.modelProvider && r.modelId ? `${r.modelProvider}/${r.modelId}` : r.modelSpec,
						elapsedMs,
						elapsed: formatDuration(elapsedMs),
						turns: r.turns,
						toolCount: r.toolCount,
						activeTool,
						recentSteps: r.recentSteps.slice(-3).map((s) => s.summary),
						lastProgressNote,
						progressNotes: r.progressNotes.length > 0 ? r.progressNotes.slice(-3) : undefined,
						tokens: r.usage.totalTokens,
						cost: formatCost(r.usage.cost.total),
						workspace: r.workspaceHandoff?.workspacePath ?? r.workspace?.workspacePath,
						questionId: r.state.status === "waiting_parent" ? r.state.questionId : undefined,
					};
				});
				return {
					content: [{ type: "text", text: JSON.stringify({ runs: items }, null, 2) }],
					details: { runs: items },
				};
			}

			case "wait": {
				const timeoutMs = Math.min(300, Math.max(1, params.timeoutSec ?? 60)) * 1000;
				const targets = params.id
					? [this.runs.get(params.id)].filter((r): r is InternalRunRecord => Boolean(r))
					: this.getActiveChildren(ownerRunId);

				if (targets.length === 0) {
					return {
						content: [{ type: "text", text: params.id ? `Run ${params.id} not found.` : "No active runs to wait for." }],
						details: { waited: 0 },
					};
				}

				const pending = targets.filter((r) => this.isRunActiveStatus(r.state.status));
				if (pending.length > 0) {
					const ownerRun = ownerRunId ? this.runs.get(ownerRunId) : undefined;
					if (ownerRun) this.pauseActiveExecution(ownerRunId!);

					await Promise.race([
						Promise.all(
							pending.map(
								(r) =>
									new Promise<void>((resolve) => {
										r.settleResolvers.push(resolve);
									}),
							),
						),
						new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
					]);

					if (ownerRun && !this.disposed && "abortController" in ownerRun.state) {
						await this.acquireRunSlot(ownerRun, ownerRun.state.abortController.signal).catch(() => undefined);
						this.resumeActiveExecution(ownerRunId!);
					}
				}

				const summary = targets.map((r) => ({
					id: r.id,
					agent: r.agent,
					status: r.state.status,
					output: r.state.status === "completed" ? r.state.output : undefined,
					error: r.state.status === "failed" || r.state.status === "aborted" ? r.state.error : undefined,
					tokens: formatTokens(r.usage.totalTokens),
				}));
				return {
					content: [{ type: "text", text: JSON.stringify(summary, null, 2) }],
					details: { targets: summary },
				};
			}

			case "read": {
				if (!params.id) {
					return {
						content: [{ type: "text", text: "action 'read' requires id." }],
						isError: true,
						details: undefined,
					};
				}
				const content = this.readRunTail(params.id, params.tailLines ?? 80);
				if (content === undefined) {
					return {
						content: [{ type: "text", text: `Run ${params.id} not found.` }],
						isError: true,
						details: undefined,
					};
				}
				return {
					content: [{ type: "text", text: content }],
					details: { id: params.id },
				};
			}

			case "reply": {
				if (!params.id || params.message === undefined) {
					return {
						content: [{ type: "text", text: "action 'reply' requires id and message." }],
						isError: true,
						details: undefined,
					};
				}
				const run = this.runs.get(params.id);
				if (!run || run.state.status !== "waiting_parent") {
					return {
						content: [{ type: "text", text: `Run ${params.id} is not waiting for a supervisor reply.` }],
						isError: true,
						details: undefined,
					};
				}
				if (params.questionId && params.questionId !== run.state.questionId) {
					return {
						content: [
							{
								type: "text",
								text: `questionId mismatch (expected ${run.state.questionId}, got ${params.questionId}).`,
							},
						],
						isError: true,
						details: undefined,
					};
				}
				run.state.resolve(params.message);
				return {
					content: [{ type: "text", text: `Replied to ${params.id} (${run.state.questionId}).` }],
					details: { id: params.id },
				};
			}

			case "stop": {
				if (!params.id) {
					return {
						content: [{ type: "text", text: "action 'stop' requires id." }],
						isError: true,
						details: undefined,
					};
				}
				const stopped = await this.stopRun(params.id);
				return {
					content: [{ type: "text", text: stopped ? `Stopped ${params.id}.` : `Run ${params.id} was not active.` }],
					details: { id: params.id, stopped },
				};
			}

			case "cleanup": {
				if (!params.id) {
					return {
						content: [{ type: "text", text: "action 'cleanup' requires id." }],
						isError: true,
						details: undefined,
					};
				}
				const res = await this.cleanupRunWorkspace(params.id);
				return {
					content: [{ type: "text", text: res.message }],
					isError: !res.cleaned,
					details: res,
				};
			}
		}
	}

	registerNestedTools(pi: ExtensionAPI, ownerRunId: string, depth: number): void {
		pi.registerTool(
			defineTool({
				name: "subagent",
				label: "Subagent",
				description: SUBAGENT_TOOL_DESCRIPTION,
				exposure: "model-only",
				parameters: SubagentParams,
				execute: (toolCallId, params, signal, onUpdate, ctx) => {
					void toolCallId;
					return this.runSubagentTool(params, signal, onUpdate, ctx, ownerRunId, depth + 1);
				},
			}),
		);
		pi.registerTool(
			defineTool({
				name: "subagent_ops",
				label: "Subagent Ops",
				description: SUBAGENT_OPS_TOOL_DESCRIPTION,
				exposure: "model-only",
				parameters: SubagentOpsParams,
				execute: (_toolCallId, params) => this.handleOpsTool(params, ownerRunId),
			}),
		);
	}

	async shutdown(): Promise<void> {
		if (this.disposed) return;
		this.disposed = true;

		for (const bucket of this.batches.values()) {
			if (bucket.coalesceTimer) {
				clearTimeout(bucket.coalesceTimer);
				bucket.coalesceTimer = undefined;
			}
		}
		this.batches.clear();
		this.pendingRootWakeups.length = 0;

		for (const waiters of this.nestedWaiters.values()) {
			for (const wake of waiters) wake();
		}
		this.nestedWaiters.clear();

		const activeAborts: Promise<void>[] = [];
		for (const run of this.runs.values()) {
			if (run.timeoutTimer) {
				clearTimeout(run.timeoutTimer);
				run.timeoutTimer = undefined;
			}
			this.releaseRunSlot(run);
			if (run.state.status === "waiting_parent") {
				run.state.reject(new Error("Parent session shut down"));
			}
			if (run.pendingAbortController) {
				run.pendingAbortController.abort(new Error("Parent session shut down"));
				run.pendingAbortController = undefined;
			} else if ("abortController" in run.state) {
				run.state.abortController.abort(new Error("Parent session shut down"));
			}
			if (run.sessionRef) {
				const sess = run.sessionRef;
				run.sessionRef = undefined;
				activeAborts.push(
					Promise.race([
						sess.abort().catch(() => undefined),
						new Promise<void>((resolve) => setTimeout(resolve, 3000)),
					]).then(() => disposeChildSession(sess, 5000)),
				);
			}
		}

		await Promise.allSettled(activeAborts);

		// Auto-clean clean workspaces left behind on shutdown
		for (const run of this.runs.values()) {
			if (run.workspace) {
				await finalizeWorkspace(run.workspace).catch(() => undefined);
			}
		}
		this.notifyChange();
	}
}

export function formatRunStatusBadge(run: SubagentRun): string {
	const startedAt = "startedAt" in run.state && run.state.startedAt ? run.state.startedAt : Date.now();
	const endedAt =
		run.state.status === "completed" || run.state.status === "failed" || run.state.status === "aborted"
			? run.state.endedAt
			: Date.now();
	const dur = formatDuration(Math.max(0, endedAt - startedAt));
	return `${run.id} ${run.agent} [${run.state.status}] (${dur} · ${formatTokens(run.usage.totalTokens)} · ${formatCost(run.usage.cost.total)})`;
}
