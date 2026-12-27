import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fauxAssistantMessage, fauxToolCall, type AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionFactory, SessionEntry } from "@earendil-works/pi-coding-agent";

type UsageEntry = Extract<SessionEntry, { type: "usage" }>;
import { Type } from "typebox";
import type { SubagentCoordinator } from "../src/coordinator.ts";
import { createSubagentsExtension } from "../src/index.ts";
import { cleanupTempDir, createFauxRuntime, createTestParentSession, makeTempDir } from "./helpers.ts";

const tempDirs: string[] = [];
afterEach(() => {
	while (tempDirs.length > 0) cleanupTempDir(tempDirs.pop()!);
});

function isRootRequest(messages: readonly { role: string; sections?: Record<string, string> }[]): boolean {
	const first = messages[0];
	return Boolean(first && first.role === "system" && first.sections && "subagents" in first.sections);
}

describe("concurrency, structured settling, supervisor Q&A, detach & usage", () => {
	it("avoids semaphore deadlock under maxConcurrency: 1 with nested parent waiting on child", async () => {
		const root = makeTempDir();
		tempDirs.push(root);
		const cwd = join(root, "repo");
		const agentDir = join(root, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		writeFileSync(join(agentDir, "subagents.json"), JSON.stringify({ maxConcurrency: 1 }));

		const { runtime, faux } = await createFauxRuntime();
		let stage = 0;

		const router = (ctx: { messages: any[] }): AssistantMessage => {
			const joined = ctx.messages
				.filter((m) => m.role === "user" || m.role === "custom")
				.map((m) => JSON.stringify(m.content))
				.join("\n");
			const trs = ctx.messages
				.filter((m) => m.role === "toolResult")
				.map((m) => JSON.stringify(m.content))
				.join("\n");

			if (joined.includes("Grandchild task")) {
				return fauxAssistantMessage("Grandchild finished!");
			}
			if (joined.includes("Nested parent task")) {
				if (joined.includes("<subagent_results")) {
					return fauxAssistantMessage("Nested parent got grandchild!");
				}
				if (trs.includes("sa-2")) {
					return fauxAssistantMessage("Nested parent waiting for sa-2.");
				}
				return fauxAssistantMessage([
					fauxToolCall("subagent", { agent: "scout", task: "Grandchild task", background: true }, { id: "gc_1" }),
				]);
			}

			stage += 1;
			if (stage === 1) {
				return fauxAssistantMessage([
					fauxToolCall("subagent", { agent: "general", task: "Nested parent task" }, { id: "np_1" }),
				]);
			}
			return fauxAssistantMessage("Root complete.");
		};

		faux.setResponses(Array.from({ length: 12 }, () => router));

		let coordinator!: SubagentCoordinator;
		const { session } = await createTestParentSession({
			cwd,
			agentDir,
			runtime,
			model: faux.getModel(),
			extensions: [
				createSubagentsExtension({
					agentDir,
					exposeCoordinator: (c) => {
						coordinator = c;
					},
				}),
			],
		});

		try {
			await session.prompt("Run nested delegation with maxConcurrency=1");
			assert.equal(coordinator.getRun("sa-1")?.state.status, "completed");
			assert.equal(coordinator.getRun("sa-2")?.state.status, "completed");
			const lastText = JSON.stringify(session.messages[session.messages.length - 1]);
			assert.match(lastText, /Root complete/);
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => undefined);
			session.dispose();
		}
	});

	it("handles contact_supervisor progress_update and need_decision + subagent_ops reply", async () => {
		const root = makeTempDir();
		tempDirs.push(root);
		const cwd = join(root, "repo");
		const agentDir = join(root, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		const { runtime, faux } = await createFauxRuntime();
		let childStep = 0;

		const router = (ctx: { messages: any[] }): AssistantMessage => {
			const isRoot = isRootRequest(ctx.messages);
			const userAndCustom = ctx.messages
				.filter((m) => m.role === "user" || m.role === "custom")
				.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
				.join("\n");
			const trs = ctx.messages
				.filter((m) => m.role === "toolResult")
				.map((m) => JSON.stringify(m.content))
				.join("\n");

			if (!isRoot) {
				if (trs.includes("Use JWT")) {
					return fauxAssistantMessage("Implemented with JWT as instructed.");
				}
				childStep += 1;
				if (childStep === 1) {
					return fauxAssistantMessage([
						fauxToolCall(
							"contact_supervisor",
							{ reason: "progress_update", message: "50% done scanning" },
							{ id: "cs_prog" },
						),
					]);
				}
				return fauxAssistantMessage([
					fauxToolCall(
						"contact_supervisor",
						{ reason: "need_decision", message: "Use JWT or cookie?" },
						{ id: "cs_dec" },
					),
				]);
			}

			// Root parent (check in reverse-chronological order)
			if (userAndCustom.includes("<subagent_results")) {
				return fauxAssistantMessage("Supervisor flow finished.");
			}
			if (trs.includes("Replied to sa-1")) {
				return fauxAssistantMessage("Waiting for sa-1 to finish.");
			}
			if (userAndCustom.includes("<subagent_question")) {
				const match = userAndCustom.match(/questionId=\\?"(q-\d+)\\?"/);
				const qId = match?.[1];
				return fauxAssistantMessage([
					fauxToolCall(
						"subagent_ops",
						{ action: "reply", id: "sa-1", ...(qId ? { questionId: qId } : {}), message: "Use JWT" },
						{ id: "ops_reply" },
					),
				]);
			}
			if (trs.includes("sa-1")) {
				return fauxAssistantMessage("Waiting for child.");
			}
			return fauxAssistantMessage([
				fauxToolCall("subagent", { agent: "general", task: "Ask supervisor task", background: true }, { id: "bg_ask" }),
			]);
		};

		faux.setResponses(Array.from({ length: 16 }, () => router));

		let coordinator!: SubagentCoordinator;
		const { session } = await createTestParentSession({
			cwd,
			agentDir,
			runtime,
			model: faux.getModel(),
			extensions: [
				createSubagentsExtension({
					agentDir,
					exposeCoordinator: (c) => {
						coordinator = c;
					},
				}),
			],
		});

		try {
			await session.prompt("Launch child that asks supervisor");
			const run = coordinator.getRun("sa-1");
			assert.ok(run);
			assert.equal(run.state.status, "completed");
			if (run.state.status === "completed") {
				assert.match(run.state.output, /Implemented with JWT/);
			}
			const listRes = await coordinator.handleOpsTool({ action: "list" }, undefined);
			const listed = JSON.parse((listRes.content[0] as { text: string }).text) as {
				runs: Array<{ id: string; lastProgressNote?: string; progressNotes?: string[]; elapsedMs?: number }>;
			};
			assert.equal(listed.runs[0]?.lastProgressNote, "50% done scanning");
			assert.deepEqual(listed.runs[0]?.progressNotes, ["50% done scanning"]);
			assert.equal(typeof listed.runs[0]?.elapsedMs, "number");
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => undefined);
			session.dispose();
		}
	});

	it("coalesces 3 background runs into 1 parent wakeup and defers during ui_prompt_start/end", async () => {
		const root = makeTempDir();
		tempDirs.push(root);
		const cwd = join(root, "repo");
		const agentDir = join(root, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		writeFileSync(join(agentDir, "subagents.json"), JSON.stringify({ completionCoalesceMs: 10 }));

		const { runtime, faux } = await createFauxRuntime();
		let parentWakeups = 0;

		const router = (ctx: { messages: any[] }): AssistantMessage => {
			const isRoot = isRootRequest(ctx.messages);
			const userAndCustom = ctx.messages
				.filter((m) => m.role === "user" || m.role === "custom")
				.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
				.join("\n");
			const trs = ctx.messages
				.filter((m) => m.role === "toolResult")
				.map((m) => JSON.stringify(m.content))
				.join("\n");

			if (!isRoot) {
				return fauxAssistantMessage("Batch child done.");
			}
			if (userAndCustom.includes("<subagent_results")) {
				parentWakeups += 1;
				assert.match(userAndCustom, /count=\\?"3\\?"/);
				return fauxAssistantMessage("All 3 results received in one turn!");
			}
			if (trs.includes("sa-1")) {
				return fauxAssistantMessage("Launched 3 background runs.");
			}
			return fauxAssistantMessage([
				fauxToolCall("subagent", { agent: "scout", task: "Batch item 1", background: true }, { id: "b1" }),
				fauxToolCall("subagent", { agent: "scout", task: "Batch item 2", background: true }, { id: "b2" }),
				fauxToolCall("subagent", { agent: "scout", task: "Batch item 3", background: true }, { id: "b3" }),
			]);
		};

		faux.setResponses(Array.from({ length: 12 }, () => router));

		let coordinator!: SubagentCoordinator;
		const { session } = await createTestParentSession({
			cwd,
			agentDir,
			runtime,
			model: faux.getModel(),
			mode: "tui",
			extensions: [
				createSubagentsExtension({
					agentDir,
					exposeCoordinator: (c) => {
						coordinator = c;
					},
				}),
			],
		});

		try {
			// Simulate open modal UI prompt while background batch settles
			await session.extensionRunner.emit({ type: "ui_prompt_start", reason: "ui_prompt", kind: "select" });
			await session.prompt("Launch 3 background children");

			const deadline = Date.now() + 5000;
			while (Date.now() < deadline) {
				const doneCount = coordinator.listRuns().filter((r) => r.state.status === "completed").length;
				if (doneCount === 3) break;
				await new Promise((r) => setTimeout(r, 10));
			}
			assert.equal(coordinator.listRuns().filter((r) => r.state.status === "completed").length, 3);

			// Give coalesce window time to pass; wakeup MUST remain deferred while UI prompt is open
			await new Promise((r) => setTimeout(r, 40));
			assert.equal(parentWakeups, 0, "Wakeup must be deferred while ui_prompt is open");

			// Close UI prompt -> flushes ONE combined <subagent_results count="3"> wakeup!
			await session.extensionRunner.emit({ type: "ui_prompt_end", reason: "ui_prompt", kind: "select" });

			const wakeupDeadline = Date.now() + 5000;
			while (Date.now() < wakeupDeadline && parentWakeups === 0) {
				await new Promise((r) => setTimeout(r, 10));
			}
			await session.agent.waitForIdle();
			assert.equal(parentWakeups, 1, "All 3 background children must coalesce into ONE parent wakeup");
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => undefined);
			session.dispose();
		}
	});

	it("supports mid-flight detach, cascade stop, and zero-double-count fg/bg usage attribution", async () => {
		const root = makeTempDir();
		tempDirs.push(root);
		const cwd = join(root, "repo");
		const agentDir = join(root, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		writeFileSync(
			join(agentDir, "subagents.json"),
			JSON.stringify({ bridgeParentTools: ["slow_tool"], completionCoalesceMs: 10 }),
		);

		let slowHoldOpen = true;
		let releaseSlow!: () => void;
		const slowGate = new Promise<void>((r) => {
			releaseSlow = () => {
				slowHoldOpen = false;
				r();
			};
		});
		let slowStartedResolve!: () => void;
		const slowStarted = new Promise<void>((r) => {
			slowStartedResolve = r;
		});

		const slowExt: ExtensionFactory = (pi) => {
			pi.registerTool({
				name: "slow_tool",
				label: "Slow Tool",
				description: "Slow bridged tool",
				parameters: Type.Object({ blockForever: Type.Optional(Type.Boolean()) }),
				async execute(_id, params, signal) {
					slowStartedResolve();
					const waitForever = Boolean(params.blockForever) || slowHoldOpen;
					await Promise.race([
						waitForever ? (params.blockForever ? new Promise<void>(() => {}) : slowGate) : Promise.resolve(),
						new Promise<void>((res) => signal?.addEventListener("abort", () => res(), { once: true })),
					]);
					return { content: [{ type: "text", text: signal?.aborted ? "aborted" : "slow-ok" }], details: undefined };
				},
			});
		};

		const { runtime, faux } = await createFauxRuntime();
		const childUsage = {
			input: 100,
			output: 25,
			cacheRead: 50,
			cacheWrite: 0,
			totalTokens: 175,
			cost: { input: 0.0002, output: 0.00025, cacheRead: 0.000005, cacheWrite: 0, total: 0.000455 },
		};

		const router = (ctx: { messages: any[] }): AssistantMessage => {
			const userText = ctx.messages
				.filter((m) => m.role === "user" || m.role === "custom")
				.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
				.join("\n");
			const trs = ctx.messages
				.filter((m) => m.role === "toolResult")
				.map((m) => JSON.stringify(m.content))
				.join("\n");

			if (userText.includes("FG fast task")) {
				const m = fauxAssistantMessage("FG ok.");
				m.usage = childUsage;
				return m;
			}
			if (userText.includes("Detachable slow task")) {
				if (trs.includes("slow-ok")) {
					const m = fauxAssistantMessage("Slow child done after detach.");
					m.usage = childUsage;
					return m;
				}
				const m = fauxAssistantMessage([fauxToolCall("slow_tool", {}, { id: "slow_call" })]);
				m.usage = childUsage;
				return m;
			}
			if (userText.includes("Cascade parent task")) {
				if (trs.includes("sa-4")) {
					return fauxAssistantMessage("Waiting on cascade child.");
				}
				return fauxAssistantMessage([
					fauxToolCall("subagent", { agent: "general", task: "Cascade child", background: true }, { id: "cc_1" }),
				]);
			}
			if (userText.includes("Cascade child")) {
				return fauxAssistantMessage([fauxToolCall("slow_tool", { blockForever: true }, { id: "slow_cascade" })]);
			}
			return fauxAssistantMessage("Ready.");
		};

		faux.setResponses(Array.from({ length: 16 }, () => router));

		let coordinator!: SubagentCoordinator;
		const { session } = await createTestParentSession({
			cwd,
			agentDir,
			runtime,
			model: faux.getModel(),
			mode: "tui",
			extensions: [
				slowExt,
				createSubagentsExtension({
					agentDir,
					exposeCoordinator: (c) => {
						coordinator = c;
					},
				}),
			],
		});

		try {
			const toolCtx = session.extensionRunner.createToolContext("test-tool-call", undefined);

			// 1. Foreground usage is returned on AgentToolResult.usage, NOT duplicated via pi.appendUsage
			const fgRes = await coordinator.runSubagentTool(
				{ agent: "scout", task: "FG fast task" },
				undefined,
				undefined,
				toolCtx,
				undefined,
				1,
			);
			assert.ok((fgRes.usage?.totalTokens ?? 0) > 0);
			assert.equal(fgRes.usage?.totalTokens, coordinator.getRun("sa-1")?.usage.totalTokens);
			const usageEntriesAfterFg = session.sessionManager
				.getEntries()
				.filter((e): e is UsageEntry => e.type === "usage" && e.kind === "subagent");
			assert.equal(usageEntriesAfterFg.length, 0, "Foreground subagent must NOT also call pi.appendUsage");

			// 2. Mid-flight foreground detach -> returns immediately, finishes in background, records pi.appendUsage ONCE
			const detachPromise = coordinator.runSubagentTool(
				{ agent: "general", task: "Detachable slow task" },
				undefined,
				undefined,
				toolCtx,
				undefined,
				1,
			);
			await slowStarted;
			const detachedIds = coordinator.detachActiveForeground();
			assert.deepEqual(detachedIds, ["sa-2"]);
			const detachedToolRes = await detachPromise;
			const detachedPayload = JSON.parse((detachedToolRes.content[0] as { text: string }).text) as {
				detached?: boolean;
				id?: string;
			};
			assert.equal(detachedPayload.detached, true);
			assert.equal(detachedPayload.id, "sa-2");
			assert.equal(detachedToolRes.usage, undefined, "Detached tool call must NOT record usage upfront");

			// Allow slow_tool to finish in background
			releaseSlow();
			const settleDeadline = Date.now() + 5000;
			while (Date.now() < settleDeadline) {
				if (coordinator.getRun("sa-2")?.state.status === "completed") break;
				await new Promise((r) => setTimeout(r, 10));
			}
			assert.equal(coordinator.getRun("sa-2")?.state.status, "completed");

			const usageEntriesAfterDetach = session.sessionManager
				.getEntries()
				.filter((e): e is UsageEntry => e.type === "usage" && e.kind === "subagent");
			assert.equal(usageEntriesAfterDetach.length, 1);
			assert.ok(usageEntriesAfterDetach[0].usage.totalTokens > 0);
			assert.equal(usageEntriesAfterDetach[0].usage.totalTokens, coordinator.getRun("sa-2")?.usage.totalTokens);
			assert.equal(usageEntriesAfterDetach[0].note, "general:sa-2");

			// 3. Cascade abort
			const bgLaunch = await coordinator.runSubagentTool(
				{ agent: "general", task: "Cascade parent task", background: true },
				undefined,
				undefined,
				toolCtx,
				undefined,
				1,
			);
			const parentId = JSON.parse((bgLaunch.content[0] as { text: string }).text).id as string;
			const cascadeDeadline = Date.now() + 3000;
			while (Date.now() < cascadeDeadline) {
				if (coordinator.listRuns().length >= 4) break;
				await new Promise((r) => setTimeout(r, 10));
			}
			await coordinator.stopRun(parentId);
			const stopDeadline = Date.now() + 3000;
			while (Date.now() < stopDeadline) {
				const active = coordinator
					.listRuns()
					.filter((r) => r.state.status === "running" || r.state.status === "queued" || r.state.status === "waiting_children");
				if (active.length === 0) break;
				await new Promise((r) => setTimeout(r, 10));
			}
			assert.equal(coordinator.getRun(parentId)?.state.status, "aborted");
			assert.equal(coordinator.getRun("sa-4")?.state.status, "aborted");
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => undefined);
			session.dispose();
		}
	});

	it("does not double-count usage on resume and accumulates cumulative turns/toolCount", async () => {
		const root = makeTempDir();
		tempDirs.push(root);
		const cwd = join(root, "repo");
		const agentDir = join(root, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		const { runtime, faux } = await createFauxRuntime();
		const turnUsage = {
			input: 100,
			output: 25,
			cacheRead: 50,
			cacheWrite: 0,
			totalTokens: 175,
			cost: { input: 0.0002, output: 0.00025, cacheRead: 0.000005, cacheWrite: 0, total: 0.000455 },
		};

		const router = (ctx: { messages: any[] }): AssistantMessage => {
			const users = ctx.messages
				.filter((m) => m.role === "user")
				.map((m) => JSON.stringify(m.content))
				.join("\n");
			const m = fauxAssistantMessage(users.includes("Second step") ? "Step 2 ok." : "Step 1 ok.");
			m.usage = turnUsage;
			return m;
		};
		faux.setResponses(Array.from({ length: 8 }, () => router));

		let coordinator!: SubagentCoordinator;
		const { session } = await createTestParentSession({
			cwd,
			agentDir,
			runtime,
			model: faux.getModel(),
			extensions: [
				createSubagentsExtension({
					agentDir,
					exposeCoordinator: (c) => {
						coordinator = c;
					},
				}),
			],
		});

		try {
			const toolCtx = session.extensionRunner.createToolContext("tc-resume-1", undefined);
			const first = await coordinator.runSubagentTool(
				{ agent: "scout", task: "First step" },
				undefined,
				undefined,
				toolCtx,
				undefined,
				1,
			);
			const firstTokens = first.usage?.totalTokens ?? 0;
			assert.ok(firstTokens > 0);
			assert.equal(coordinator.getRun("sa-1")?.usage.totalTokens, firstTokens);
			assert.equal(coordinator.getRun("sa-1")?.turns, 1);

			const second = await coordinator.runSubagentTool(
				{ id: "sa-1", task: "Second step" },
				undefined,
				undefined,
				toolCtx,
				undefined,
				1,
			);
			const secondTokens = second.usage?.totalTokens ?? 0;
			assert.ok(secondTokens > 0);
			assert.equal(
				coordinator.getRun("sa-1")?.usage.totalTokens,
				firstTokens + secondTokens,
				"Resumed foreground run must report only the delta usage (no double-counting)",
			);
			assert.equal(coordinator.getRun("sa-1")?.turns, 2, "Run turns must accumulate across resumes");

			// Resume again in background -> pi.appendUsage must also record only the single-attempt delta
			await coordinator.runSubagentTool(
				{ id: "sa-1", task: "Third step", background: true },
				undefined,
				undefined,
				toolCtx,
				undefined,
				1,
			);
			const deadline = Date.now() + 5000;
			while (Date.now() < deadline && coordinator.getRun("sa-1")?.state.status !== "completed") {
				await new Promise((r) => setTimeout(r, 10));
			}
			const bgUsageEntries = session.sessionManager
				.getEntries()
				.filter((e): e is UsageEntry => e.type === "usage" && e.kind === "subagent");
			assert.equal(bgUsageEntries.length, 1);
			const thirdTokens = bgUsageEntries[0].usage.totalTokens;
			assert.ok(thirdTokens > 0);
			assert.equal(
				coordinator.getRun("sa-1")?.usage.totalTokens,
				firstTokens + secondTokens + thirdTokens,
				"Background resume appendUsage must record only delta usage",
			);
			assert.equal(coordinator.getRun("sa-1")?.turns, 3);
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => undefined);
			session.dispose();
		}
	});

	it("flushes sibling batch results when a queued background run is stopped and never ghost-launches it", async () => {
		const root = makeTempDir();
		tempDirs.push(root);
		const cwd = join(root, "repo");
		const agentDir = join(root, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		writeFileSync(
			join(agentDir, "subagents.json"),
			JSON.stringify({ maxConcurrency: 1, completionCoalesceMs: 10, bridgeParentTools: ["hold_tool"] }),
		);

		let releaseHold!: () => void;
		const holdGate = new Promise<void>((r) => {
			releaseHold = r;
		});
		let holdStartedResolve!: () => void;
		const holdStarted = new Promise<void>((r) => {
			holdStartedResolve = r;
		});

		const holdExt: ExtensionFactory = (pi) => {
			pi.registerTool({
				name: "hold_tool",
				label: "Hold Tool",
				description: "Blocks until released",
				parameters: Type.Object({}),
				async execute() {
					holdStartedResolve();
					await holdGate;
					return { content: [{ type: "text", text: "released" }], details: undefined };
				},
			});
		};

		const { runtime, faux } = await createFauxRuntime();
		let ghostRan = false;
		let parentBatchMsg = "";

		const router = (ctx: { messages: any[] }): AssistantMessage => {
			const isRoot = isRootRequest(ctx.messages);
			const joined = ctx.messages
				.filter((m) => m.role === "user" || m.role === "custom")
				.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
				.join("\n");
			const trs = ctx.messages
				.filter((m) => m.role === "toolResult")
				.map((m) => JSON.stringify(m.content))
				.join("\n");

			if (!isRoot) {
				if (joined.includes("Queued sibling")) {
					ghostRan = true;
					return fauxAssistantMessage("Should never run.");
				}
				if (trs.includes("released")) {
					return fauxAssistantMessage("First sibling completed.");
				}
				return fauxAssistantMessage([fauxToolCall("hold_tool", {}, { id: "hold_1" })]);
			}

			if (joined.includes("<subagent_results")) {
				parentBatchMsg = joined;
				return fauxAssistantMessage("Batch settled cleanly.");
			}
			if (trs.includes("sa-2")) {
				return fauxAssistantMessage("Launched 2 runs under maxConcurrency=1.");
			}
			return fauxAssistantMessage([
				fauxToolCall("subagent", { agent: "general", task: "First sibling", background: true }, { id: "q_1" }),
				fauxToolCall("subagent", { agent: "general", task: "Queued sibling", background: true }, { id: "q_2" }),
			]);
		};

		faux.setResponses(Array.from({ length: 12 }, () => router));

		let coordinator!: SubagentCoordinator;
		const { session } = await createTestParentSession({
			cwd,
			agentDir,
			runtime,
			model: faux.getModel(),
			mode: "tui",
			extensions: [
				holdExt,
				createSubagentsExtension({
					agentDir,
					exposeCoordinator: (c) => {
						coordinator = c;
					},
				}),
			],
		});

		try {
			await session.prompt("Launch 2 background siblings");
			await holdStarted;
			assert.equal(coordinator.getRun("sa-1")?.state.status, "running");
			assert.equal(coordinator.getRun("sa-2")?.state.status, "queued");

			// Stop the queued sibling BEFORE sa-1 finishes
			await coordinator.stopRun("sa-2", "No longer needed");
			releaseHold();

			const deadline = Date.now() + 5000;
			while (Date.now() < deadline && !parentBatchMsg) {
				await new Promise((r) => setTimeout(r, 15));
			}
			await session.agent.waitForIdle();

			assert.equal(ghostRan, false, "Stopped queued run must never ghost-launch");
			assert.equal(coordinator.getRun("sa-1")?.state.status, "completed");
			assert.equal(coordinator.getRun("sa-2")?.state.status, "aborted");
			assert.match(parentBatchMsg, /<subagent_results count=\\?"2\\?"/);
			assert.match(parentBatchMsg, /First sibling completed/);
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => undefined);
			session.dispose();
		}
	});

	it("wakes a waiting_children orchestrator immediately when steered and supports isolate:true with explicit cwd", async () => {
		const root = makeTempDir();
		tempDirs.push(root);
		const umbrella = join(root, "umbrella");
		const subRepo = join(umbrella, "subrepo");
		const agentDir = join(root, "agent");
		mkdirSync(subRepo, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		// Initialize a git repo inside umbrella/subrepo while umbrella itself has NO .git or .jj
		execFileSync("git", ["init", "-q"], { cwd: subRepo });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: subRepo });
		execFileSync("git", ["config", "user.name", "Test"], { cwd: subRepo });
		writeFileSync(join(subRepo, "file.txt"), "initial\n");
		execFileSync("git", ["add", "file.txt"], { cwd: subRepo });
		execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], { cwd: subRepo });

		writeFileSync(
			join(agentDir, "subagents.json"),
			JSON.stringify({ bridgeParentTools: ["slow_gc"] }),
		);

		let releaseGc!: () => void;
		const gcGate = new Promise<void>((r) => {
			releaseGc = r;
		});
		let gcStartedResolve!: () => void;
		const gcStarted = new Promise<void>((r) => {
			gcStartedResolve = r;
		});

		const gcExt: ExtensionFactory = (pi) => {
			pi.registerTool({
				name: "slow_gc",
				label: "Slow GC",
				description: "Blocks grandchild",
				parameters: Type.Object({}),
				async execute() {
					gcStartedResolve();
					await gcGate;
					return { content: [{ type: "text", text: "gc-done" }], details: undefined };
				},
			});
		};

		const { runtime, faux } = await createFauxRuntime();
		let sawSteerWhileWaiting = false;

		const router = (ctx: { messages: any[] }): AssistantMessage => {
			const joined = ctx.messages
				.filter((m) => m.role === "user" || m.role === "custom")
				.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
				.join("\n");
			const trs = ctx.messages
				.filter((m) => m.role === "toolResult")
				.map((m) => JSON.stringify(m.content))
				.join("\n");

			if (joined.includes("Isolated edit task")) {
				if (trs.includes("Successfully wrote")) {
					return fauxAssistantMessage("Edited isolated file.");
				}
				return fauxAssistantMessage([
					fauxToolCall("write", { path: "isolated.txt", content: "from-child\n" }, { id: "iso_w" }),
				]);
			}
			if (joined.includes("Slow grandchild")) {
				if (trs.includes("gc-done")) return fauxAssistantMessage("Grandchild finished.");
				return fauxAssistantMessage([fauxToolCall("slow_gc", {}, { id: "gc_slow_1" })]);
			}
			if (joined.includes("Orchestrator wait task")) {
				if (joined.includes("<supervisor_steer>") && joined.includes("Adjust scope")) {
					sawSteerWhileWaiting = true;
					releaseGc();
					return fauxAssistantMessage("Received steer while waiting on grandchild.");
				}
				if (joined.includes("<subagent_results")) {
					return fauxAssistantMessage("Orchestrator complete.");
				}
				if (trs.includes("sa-3")) {
					return fauxAssistantMessage("Orchestrator yielding to wait for grandchild.");
				}
				return fauxAssistantMessage([
					fauxToolCall("subagent", { agent: "general", task: "Slow grandchild", background: true }, { id: "gc_spawn" }),
				]);
			}
			return fauxAssistantMessage("Parent ready.");
		};

		faux.setResponses(Array.from({ length: 16 }, () => router));

		let coordinator!: SubagentCoordinator;
		const { session } = await createTestParentSession({
			cwd: umbrella,
			agentDir,
			runtime,
			model: faux.getModel(),
			mode: "tui",
			extensions: [
				gcExt,
				createSubagentsExtension({
					agentDir,
					exposeCoordinator: (c) => {
						coordinator = c;
					},
				}),
			],
		});

		try {
			const toolCtx = session.extensionRunner.createToolContext("tc-iso-steer", undefined);

			// 1. isolate: true with explicit relative cwd from non-VCS umbrella dir
			const isoRes = await coordinator.runSubagentTool(
				{ agent: "general", task: "Isolated edit task", cwd: "subrepo", isolate: true },
				undefined,
				undefined,
				toolCtx,
				undefined,
				1,
			);
			assert.equal(isoRes.isError, false);
			const isoRun = coordinator.getRun("sa-1");
			assert.ok(isoRun?.workspaceHandoff);
			const isoPath = isoRun.workspaceHandoff.workspacePath;
			assert.equal(isoRun.workspaceHandoff.repoRoot, subRepo);
			assert.ok(existsSync(isoPath));
			const diff = await coordinator.inspectRunDiff("sa-1");
			assert.match(diff ?? "", /git @/);
			const cleanRes = await coordinator.cleanupRunWorkspace("sa-1");
			assert.equal(cleanRes.cleaned, true);
			assert.equal(existsSync(isoPath), false);

			// 2. Steer a waiting_children orchestrator while grandchild is still blocked
			await coordinator.runSubagentTool(
				{ agent: "general", task: "Orchestrator wait task", background: true },
				undefined,
				undefined,
				toolCtx,
				undefined,
				1,
			);
			await gcStarted;
			const waitDeadline = Date.now() + 5000;
			while (Date.now() < waitDeadline && coordinator.getRun("sa-2")?.state.status !== "waiting_children") {
				await new Promise((r) => setTimeout(r, 10));
			}
			assert.equal(coordinator.getRun("sa-2")?.state.status, "waiting_children");

			const steerRes = await coordinator.runSubagentTool(
				{ id: "sa-2", task: "Adjust scope now" },
				undefined,
				undefined,
				toolCtx,
				undefined,
				1,
			);
			assert.match((steerRes.content[0] as { text: string }).text, /Steered waiting subagent sa-2/);

			const finishDeadline = Date.now() + 5000;
			while (Date.now() < finishDeadline && coordinator.getRun("sa-2")?.state.status !== "completed") {
				await new Promise((r) => setTimeout(r, 15));
			}
			assert.equal(sawSteerWhileWaiting, true, "Orchestrator must wake immediately on steer while grandchild is running");
			assert.equal(coordinator.getRun("sa-2")?.state.status, "completed");
		} finally {
			releaseGc();
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => undefined);
			session.dispose();
		}
	});
});
