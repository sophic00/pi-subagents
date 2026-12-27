import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import {
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemMessage,
	type AssistantMessage,
} from "@earendil-works/pi-ai";
import { initTheme, SessionManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import type { SubagentCoordinator } from "../src/coordinator.ts";
import { createSubagentsExtension } from "../src/index.ts";
import { loadSwarmEventsFromFile, reduceSwarmEvents } from "../src/swarm-store.ts";
import { renderSwarmCall, renderSwarmUpdateMessage, updateSwarmWidget } from "../src/swarm-render.ts";
import type { SwarmManager } from "../src/swarm.ts";
import {
	cleanupTempDir,
	computeCacheWaste,
	createFauxRuntime,
	createTestParentSession,
	makeTempDir,
} from "./helpers.ts";

type UsageEntry = Extract<SessionEntry, { type: "usage" }>;

const tempDirs: string[] = [];
afterEach(() => {
	while (tempDirs.length > 0) cleanupTempDir(tempDirs.pop()!);
});

function isRootRequest(messages: readonly { role: string; sections?: Record<string, string> }[]): boolean {
	const first = messages[0];
	return Boolean(first && first.role === "system" && first.sections && "subagents" in first.sections);
}

function extractMessageText(messages: readonly any[], roles: readonly string[]): string {
	return messages
		.filter((m) => roles.includes(m.role))
		.map((m) => {
			if (typeof m.content === "string") return m.content;
			if (Array.isArray(m.content)) {
				return m.content.map((b: any) => (b && typeof b.text === "string" ? b.text : JSON.stringify(b))).join("\n");
			}
			return JSON.stringify(m.content ?? "");
		})
		.join("\n");
}

function getAllDeclaredToolNames(ctx: { messages: any[]; tools?: Array<{ name: string }> }): string[] {
	const sys = getCurrentSystemMessage(ctx.messages);
	return [...new Set([...(ctx.tools ?? []).map((t) => t.name), ...(sys?.toolsAdded ?? []).map((t) => t.name)])];
}

describe("swarm engine, event-sourced board, isolation & guardrails", () => {
	it("runs peer-to-peer handoffs with structured `to`, suppresses contact_supervisor, sleeps to disk, and keeps 0 parent cache waste", async () => {
		const root = makeTempDir("pi-swarm-e2e-");
		tempDirs.push(root);
		const cwd = join(root, "repo");
		const agentDir = join(root, "agent");
		const sessionsDir = join(root, "sessions");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		const { runtime, faux } = await createFauxRuntime({
			provider: "quber-test",
			models: [
				{
					id: "quber-deep",
					cost: { input: 2.0, output: 10.0, cacheRead: 0.1, cacheWrite: 2.5 },
					contextWindow: 128_000,
					maxTokens: 8192,
				},
			],
		});

		let parentTurns = 0;
		let backendSawContactSupervisor = false;
		let backendSawSwarmPost = false;
		let reviewerSawBroadcastAndDirect = false;
		let backendTurnCount = 0;
		let reviewerTurnCount = 0;
		let parentSawFinalDigest = false;

		const router = (ctx: { messages: any[]; tools?: Array<{ name: string }> }): AssistantMessage => {
			const usersAndCustom = extractMessageText(ctx.messages, ["user", "custom"]);
			const trs = extractMessageText(ctx.messages, ["toolResult"]);

			if (isRootRequest(ctx.messages)) {
				parentTurns += 1;
				if (usersAndCustom.includes("<swarm_update")) {
					if (usersAndCustom.includes("All fixed and reviewed!")) {
						parentSawFinalDigest = true;
					}
					const msg = fauxAssistantMessage("Coordinator received final swarm update.");
					msg.usage = {
						input: 40,
						output: 20,
						cacheRead: 1100,
						cacheWrite: 40,
						totalTokens: 1200,
						cost: { input: 0.00008, output: 0.0002, cacheRead: 0.00011, cacheWrite: 0.0001, total: 0.00049 },
					};
					return msg;
				}
				if (trs.includes('"name":"backend"') || trs.includes('"name":"reviewer"')) {
					const msg = fauxAssistantMessage("Swarm members spawned; waiting for completion.");
					msg.usage = {
						input: 50,
						output: 20,
						cacheRead: 1050,
						cacheWrite: 50,
						totalTokens: 1170,
						cost: { input: 0.0001, output: 0.0002, cacheRead: 0.000105, cacheWrite: 0.000125, total: 0.00053 },
					};
					return msg;
				}
				if (trs.includes('"swarmId":"sw-1"')) {
					const msg = fauxAssistantMessage([
						fauxToolCall(
							"swarm",
							{ action: "add", name: "backend", agent: "general", brief: "Implement auth endpoint" },
							{ id: "sw_add_be" },
						),
						fauxToolCall(
							"swarm",
							{ action: "add", name: "reviewer", agent: "reviewer", brief: "Wait for backend handoff and review" },
							{ id: "sw_add_rev" },
						),
					]);
					msg.usage = {
						input: 50,
						output: 40,
						cacheRead: 1000,
						cacheWrite: 50,
						totalTokens: 1140,
						cost: { input: 0.0001, output: 0.0004, cacheRead: 0.0001, cacheWrite: 0.000125, total: 0.000725 },
					};
					return msg;
				}
				const msg = fauxAssistantMessage([
					fauxToolCall(
						"swarm",
						{ action: "create", title: "Auth Team", goal: "Build & review auth" },
						{ id: "sw_create" },
					),
				]);
				msg.usage = {
					input: 1000,
					output: 30,
					cacheRead: 0,
					cacheWrite: 1000,
					totalTokens: 2030,
					cost: { input: 0.002, output: 0.0003, cacheRead: 0, cacheWrite: 0.0025, total: 0.0048 },
				};
				return msg;
			}

			// Worker requests
			const declared = getAllDeclaredToolNames(ctx);
			const isBackend = usersAndCustom.includes('member="backend"');
			const isReviewer = usersAndCustom.includes('member="reviewer"');

			if (isBackend) {
				if (declared.includes("contact_supervisor")) backendSawContactSupervisor = true;
				if (declared.includes("swarm_post")) backendSawSwarmPost = true;

				// Turn 2: woken by reviewer
				if (usersAndCustom.includes("Fix edge case")) {
					if (trs.includes('"wokeCoordinator":true')) {
						return fauxAssistantMessage("Posted final report to coordinator.");
					}
					backendTurnCount += 1;
					const m = fauxAssistantMessage([
						fauxToolCall(
							"swarm_post",
							{ to: "coordinator", message: "All fixed and reviewed!" },
							{ id: "be_done" },
						),
					]);
					m.usage = {
						input: 80,
						output: 20,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 100,
						cost: { input: 0.0001, output: 0.0002, cacheRead: 0, cacheWrite: 0, total: 0.0003 },
					};
					return m;
				}

				// Turn 1: send a non-waking broadcast (with wake: true to prove forced false), then wake reviewer
				if (trs.includes('"to":["reviewer"]')) {
					return fauxAssistantMessage("Handed off to reviewer; going to sleep.");
				}
				if (trs.includes("non-waking")) {
					return fauxAssistantMessage([
						fauxToolCall(
							"swarm_post",
							{ to: ["reviewer"], message: "Ready for review on auth.ts" },
							{ id: "be_to_rev" },
						),
					]);
				}
				backendTurnCount += 1;
				const m = fauxAssistantMessage([
					fauxToolCall(
						"swarm_post",
						{ to: "all", wake: true, message: "Drafted schema (@reviewer @param in prose)" },
						{ id: "be_bcast" },
					),
				]);
				m.usage = {
					input: 80,
					output: 20,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 100,
					cost: { input: 0.0001, output: 0.0002, cacheRead: 0, cacheWrite: 0, total: 0.0003 },
				};
				return m;
			}

			if (isReviewer) {
				if (usersAndCustom.includes("Ready for review on auth.ts")) {
					if (usersAndCustom.includes("Drafted schema")) {
						reviewerSawBroadcastAndDirect = true;
					}
					if (trs.includes('"to":["backend"]')) {
						return fauxAssistantMessage("Sent feedback to backend; sleeping.");
					}
					reviewerTurnCount += 1;
					const m = fauxAssistantMessage([
						fauxToolCall(
							"swarm_post",
							{ to: ["backend"], message: "Fix edge case on null token" },
							{ id: "rev_to_be" },
						),
					]);
					m.usage = {
						input: 80,
						output: 20,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 100,
						cost: { input: 0.0001, output: 0.0002, cacheRead: 0, cacheWrite: 0, total: 0.0003 },
					};
					return m;
				}
				// Initial assignment turn: go to sleep waiting for backend
				reviewerTurnCount += 1;
				return fauxAssistantMessage("Standing by for backend handoff.");
			}

			return fauxAssistantMessage("Unexpected request.");
		};

		faux.setResponses(Array.from({ length: 24 }, () => router));

		let coordinator!: SubagentCoordinator;
		let swarmManager!: SwarmManager;
		const sm = SessionManager.create(cwd, sessionsDir);
		const { session } = await createTestParentSession({
			cwd,
			agentDir,
			runtime,
			model: faux.getModel("quber-deep"),
			sessionManager: sm,
			mode: "print",
			extensions: [
				createSubagentsExtension({
					agentDir,
					exposeCoordinator: (c) => {
						coordinator = c;
					},
					exposeSwarmManager: (s) => {
						swarmManager = s;
					},
				}),
			],
		});

		try {
			await session.prompt("Coordinate auth feature with a swarm");

			assert.equal(backendSawContactSupervisor, false, "Swarm worker must NOT receive competing contact_supervisor tool");
			assert.equal(backendSawSwarmPost, true, "Swarm worker must receive swarm_post tool");
			assert.equal(reviewerSawBroadcastAndDirect, true, "Reviewer must receive earlier non-waking broadcast alongside waking direct post");
			assert.equal(backendTurnCount, 2, "Backend must run initial turn + wake turn from reviewer");
			assert.equal(reviewerTurnCount, 2, "Reviewer must run initial turn + wake turn from backend");
			assert.equal(parentSawFinalDigest, true, "Coordinator must receive final swarm update");
			assert.equal(parentTurns, 4, "Parent must NOT wake during backend<->reviewer chatter (create, add, yield, final update)");

			// Sleeping members hold 0 live session handles
			const snap = swarmManager.getStatusSnapshot(20)!;
			assert.equal(snap.status, "active");
			assert.equal(snap.waitingCount, 2);
			assert.equal(snap.workingCount, 0);
			for (const m of snap.members) {
				const run = coordinator.getRun(m.runId)!;
				assert.equal("session" in run.state, false, "Sleeping swarm member must dispose its AgentSession");
			}

			// Single append-only events.jsonl replays exact state + cursors
			assert.ok(snap.eventsFile && existsSync(snap.eventsFile));
			const replayed = reduceSwarmEvents(loadSwarmEventsFromFile(snap.eventsFile));
			assert.ok(replayed);
			assert.equal(replayed.members.size, 2);
			assert.ok((replayed.members.get("backend")?.lastReadSeq ?? 0) > 0);
			assert.ok((replayed.members.get("reviewer")?.lastReadSeq ?? 0) > 0);

			// Zero parent prompt-cache invalidation
			const waste = await computeCacheWaste(session.sessionManager.getEntries(), runtime);
			assert.equal(waste.missedTokens, 0);
			assert.equal(waste.missCount, 0);

			// Usage attributed cleanly via pi.appendUsage
			const swarmUsageEntries = session.sessionManager
				.getEntries()
				.filter((e): e is UsageEntry => e.type === "usage" && e.kind === "subagent" && Boolean(e.note?.startsWith("swarm:")));
			assert.ok(swarmUsageEntries.length >= 2, "Swarm worker turns must record usage via pi.appendUsage");

			const closed = await swarmManager.closeSwarm("Done");
			assert.equal(closed.ok, true);
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => undefined);
			session.dispose();
		}
	});

	it("keeps isolated jj workspaces alive across sleep/wake turns and hands off committed changes on close", async () => {
		const root = makeTempDir("pi-swarm-jj-");
		tempDirs.push(root);
		const repo = join(root, "repo");
		const agentDir = join(root, "agent");
		mkdirSync(repo, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		execFileSync("git", ["init", "-q"], { cwd: repo });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
		execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
		writeFileSync(join(repo, "README.md"), "base\n");
		execFileSync("git", ["add", "README.md"], { cwd: repo });
		execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], { cwd: repo });
		execFileSync("jj", ["git", "init", "--colocate", "--config", "signing.behavior=drop"], { cwd: repo });
		execFileSync("jj", ["config", "set", "--repo", "signing.behavior", "drop"], { cwd: repo });

		const { runtime, faux } = await createFauxRuntime();
		const router = (ctx: { messages: any[] }): AssistantMessage => {
			const users = extractMessageText(ctx.messages, ["user"]);
			const trs = extractMessageText(ctx.messages, ["toolResult"]);

			if (users.includes("Add second file")) {
				if (trs.includes("second.txt")) {
					return fauxAssistantMessage("Wrote second file in same workspace.");
				}
				return fauxAssistantMessage([
					fauxToolCall("write", { path: "second.txt", content: "turn2\n" }, { id: "w_a2" }),
				]);
			}
			if (users.includes("Write first file")) {
				if (trs.includes("first.txt")) {
					return fauxAssistantMessage("Wrote first file.");
				}
				return fauxAssistantMessage([
					fauxToolCall("write", { path: "first.txt", content: "turn1\n" }, { id: "w_a1" }),
				]);
			}
			return fauxAssistantMessage("Ok.");
		};
		faux.setResponses(Array.from({ length: 12 }, () => router));

		let swarmManager!: SwarmManager;
		const { session } = await createTestParentSession({
			cwd: repo,
			agentDir,
			runtime,
			model: faux.getModel(),
			mode: "tui",
			extensions: [
				createSubagentsExtension({
					agentDir,
					exposeSwarmManager: (s) => {
						swarmManager = s;
					},
				}),
			],
		});

		try {
			const toolCtx = session.extensionRunner.createToolContext("tc-sw-jj", undefined);
			await swarmManager.handleSwarmTool(
				{ action: "add", name: "writer", agent: "general", workspace: "isolated", brief: "Write first file" },
				toolCtx,
			);

			// Wait for Turn 1 to sleep
			const d1 = Date.now() + 5000;
			while (Date.now() < d1 && swarmManager.getStatusSnapshot()?.members[0]?.status !== "waiting") {
				await new Promise((r) => setTimeout(r, 15));
			}
			const afterTurn1 = swarmManager.getStatusSnapshot()!;
			const wsPath = afterTurn1.members[0].cwd;
			assert.notEqual(wsPath, repo);
			assert.equal(existsSync(join(wsPath, "first.txt")), true, "Isolated workspace must persist while member sleeps");

			// Commit inside workspace before Turn 2, then wake member for Turn 2
			execFileSync("jj", ["-R", wsPath, "commit", "-m", "turn1 commit"], { cwd: wsPath });

			await swarmManager.handleSwarmTool(
				{ action: "post", to: ["writer"], message: "Add second file" },
				toolCtx,
			);
			const d2 = Date.now() + 5000;
			while (
				Date.now() < d2 &&
				(swarmManager.getStatusSnapshot()?.members[0]?.turns ?? 0) < 3
			) {
				await new Promise((r) => setTimeout(r, 15));
			}
			while (Date.now() < d2 && swarmManager.getStatusSnapshot()?.members[0]?.status !== "waiting") {
				await new Promise((r) => setTimeout(r, 15));
			}

			const closed = await swarmManager.closeSwarm("Done", false);
			assert.equal(closed.handoffs.length, 1);
			assert.equal(closed.handoffs[0].member, "writer");
			assert.equal(closed.handoffs[0].handoff.vcs, "jj");
			assert.ok(closed.handoffs[0].handoff.changedFiles.includes("first.txt"));
			assert.ok(closed.handoffs[0].handoff.changedFiles.includes("second.txt"));

			// Explicit cleanup via coordinator
			const runId = afterTurn1.members[0].runId;
			assert.ok(existsSync(wsPath));
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => undefined);
			// Clean dirty workspace explicitly
			const { cleanupWorkspace } = await import("../src/workspace.ts");
			await cleanupWorkspace({
				vcs: "jj",
				repoRoot: repo,
				workspacePath: wsPath,
				workspaceName: `pi-${runId}`,
				baseRevision: closed.handoffs[0].handoff.baseRevision,
			});
			assert.equal(existsSync(wsPath), false);
		} finally {
			session.dispose();
		}
	});

	it("enforces maxPosts budget pause, supports model switching while waiting, and renders swarm TUI views", async () => {
		const root = makeTempDir("pi-swarm-budget-");
		tempDirs.push(root);
		const cwd = join(root, "repo");
		const agentDir = join(root, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		const { runtime, faux } = await createFauxRuntime({
			models: [{ id: "model-a" }, { id: "model-b" }],
		});

		const seenModels: string[] = [];
		let budgetWakeups = 0;
		const router = (ctx: { messages: any[] }, _opts: any, _st: any, model: { id: string }): AssistantMessage => {
			if (isRootRequest(ctx.messages)) {
				const txt = extractMessageText(ctx.messages, ["user", "custom"]);
				if (txt.includes('reason="budget_reached"')) budgetWakeups += 1;
				return fauxAssistantMessage("Coordinator ack.");
			}
			seenModels.push(model.id);
			const users = extractMessageText(ctx.messages, ["user"]);
			const trs = extractMessageText(ctx.messages, ["toolResult"]);

			if (users.includes("Ping peer") && !trs.includes('"postId"')) {
				return fauxAssistantMessage([
					fauxToolCall("swarm_post", { to: ["worker-b"], message: "Hello B" }, { id: "p_ab" }),
				]);
			}
			return fauxAssistantMessage(`Done on ${model.id}.`);
		};
		faux.setResponses(Array.from({ length: 12 }, () => router));

		let swarmManager!: SwarmManager;
		const { session } = await createTestParentSession({
			cwd,
			agentDir,
			runtime,
			model: faux.getModel("model-a"),
			mode: "tui",
			extensions: [
				createSubagentsExtension({
					agentDir,
					exposeSwarmManager: (s) => {
						swarmManager = s;
					},
				}),
			],
		});

		try {
			const toolCtx = session.extensionRunner.createToolContext("tc-sw-budget", undefined);
			// maxPosts: 3 -> add worker-a (post #1), add worker-b (post #2), worker-a posts to worker-b (post #3 -> budgetPaused!)
			await swarmManager.handleSwarmTool(
				{ action: "create", title: "Budget Test", maxPosts: 3 },
				toolCtx,
			);
			await swarmManager.handleSwarmTool(
				{ action: "add", name: "worker-a", agent: "scout", brief: "Ping peer" },
				toolCtx,
			);
			await swarmManager.handleSwarmTool(
				{ action: "add", name: "worker-b", agent: "scout", brief: "Wait quietly" },
				toolCtx,
			);

			const d1 = Date.now() + 5000;
			while (Date.now() < d1 && swarmManager.hasActiveWork()) {
				await new Promise((r) => setTimeout(r, 15));
			}

			const snap = swarmManager.getStatusSnapshot(10)!;
			assert.equal(snap.budgetPaused, true, "Swarm must pause auto-wakes once maxPosts is reached");
			assert.equal(snap.postsUsed, 3);
			await session.agent.waitForIdle();
			assert.equal(budgetWakeups, 1, "budget_reached must wake coordinator exactly once");

			// Invalid model rejected cleanly
			const badModel = await swarmManager.handleSwarmTool(
				{ action: "model", name: "worker-b", model: "faux/does-not-exist" },
				toolCtx,
			);
			assert.equal(badModel.isError, true);

			// Switch waiting worker-b to model-b, then wake via explicit coordinator post
			const switched = await swarmManager.handleSwarmTool(
				{ action: "model", name: "worker-b", model: "faux/model-b" },
				toolCtx,
			);
			assert.equal(switched.isError ?? false, false);

			await swarmManager.handleSwarmTool(
				{ action: "post", to: ["worker-b"], message: "Run on new model" },
				toolCtx,
			);
			const d2 = Date.now() + 5000;
			while (Date.now() < d2 && !seenModels.includes("model-b")) {
				await new Promise((r) => setTimeout(r, 15));
			}
			assert.ok(seenModels.includes("model-b"), "Switched waiting member must wake on new model");

			// Verify swarm TUI renderers & widget
			initTheme();
			const { getPackageDir } = await import("@earendil-works/pi-coding-agent");
			const { pathToFileURL } = await import("node:url");
			const themeMod = await import(
				pathToFileURL(join(getPackageDir(), "dist/modes/interactive/theme/theme.js")).href
			);
			const themeObj = themeMod.theme;

			const callLines = renderSwarmCall(
				{ action: "add", name: "worker-a", workspace: "isolated", brief: "Build API" },
				themeObj,
			)
				.render(120)
				.map((l) => stripVTControlCharacters(l).trim());
			assert.match(callLines[0], /swarm add worker-a \[isolated\] — Build API/);

			const updateLines = renderSwarmUpdateMessage(
				{
					content: "",
					details: {
						swarmId: "sw-1",
						title: "Budget Test",
						reason: "budget_reached",
						posts: [{ seq: 3, ts: Date.now(), postId: "p-3", from: "worker-a", to: ["worker-b"], wake: true, message: "Hello B" }],
						members: [{ name: "worker-a", status: "waiting", turns: 1, tokens: 100, cost: "$0.0001" }],
						totalTokens: 100,
						totalCost: 0.0001,
						budgetNote: "Swarm reached maxPosts (3)",
					},
				},
				{ expanded: false, outputPad: 0, keyText: () => "", keyHint: () => "" },
				themeObj,
			)
				.render(120)
				.map((l) => stripVTControlCharacters(l).trim());
			assert.match(updateLines[0], /swarm sw-1 \(Budget Test\) — budget_reached/);

			let widgetLines: string[] | undefined;
			updateSwarmWidget(swarmManager, {
				hasUI: true,
				ui: {
					theme: themeObj,
					setWidget: (_id: string, lines: string[] | undefined) => {
						widgetLines = lines;
					},
				},
			} as never);
			assert.ok(widgetLines && widgetLines.length >= 1);
			assert.match(stripVTControlCharacters(widgetLines[0]), /Budget Test \(sw-1\)/);

			await swarmManager.closeSwarm("Done");
			updateSwarmWidget(swarmManager, {
				hasUI: true,
				ui: {
					theme: themeObj,
					setWidget: (_id: string, lines: string[] | undefined) => {
						widgetLines = lines;
					},
				},
			} as never);
			assert.equal(widgetLines, undefined, "Swarm widget must auto-hide when no swarm is active");
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => undefined);
			session.dispose();
		}
	});
});
