import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
	fauxAssistantMessage,
	fauxThinking,
	fauxToolCall,
	getCurrentSystemMessage,
	type AssistantMessage,
	type SystemMessage,
} from "@earendil-works/pi-ai";
import { createToolSearchExtension, SessionManager } from "@earendil-works/pi-coding-agent";
import { createSubagentsExtension } from "../src/index.ts";
import type { SubagentCoordinator } from "../src/coordinator.ts";
import {
	cleanupTempDir,
	computeCacheWaste,
	createFauxRuntime,
	createTestParentSession,
	makeTempDir,
} from "./helpers.ts";

const tempDirs: string[] = [];
afterEach(() => {
	while (tempDirs.length > 0) cleanupTempDir(tempDirs.pop()!);
});

function isParentRequest(messages: readonly { role: string; sections?: Record<string, string>; content?: unknown }[]): boolean {
	const first = messages[0];
	if (!first || first.role !== "system") return false;
	if (!(first.sections && "subagents" in first.sections)) return false;
	const hasChildInstructions = messages.some(
		(m) => m.role === "user" && JSON.stringify(m.content).includes("<subagent_instructions>"),
	);
	return !hasChildInstructions;
}

describe("runner, fork cache sharing & parent cache stability", () => {
	it("preserves parent prompt cache across foreground + background subagents with 0 missed tokens", async () => {
		const root = makeTempDir();
		tempDirs.push(root);
		const cwd = join(root, "repo");
		const agentDir = join(root, "agent");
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

		const capturedParentLeadingSystems: string[] = [];
		let parentTurn = 0;

		const router = (ctx: { messages: any[] }): AssistantMessage => {
			if (!isParentRequest(ctx.messages)) {
				return fauxAssistantMessage("Scout findings: clean.");
			}
			parentTurn += 1;
			const sys = getCurrentSystemMessage(ctx.messages);
			capturedParentLeadingSystems.push(JSON.stringify(sys));

			if (parentTurn === 1) {
				const msg = fauxAssistantMessage([
					fauxToolCall("subagent", { agent: "scout", task: "Inspect repo" }, { id: "call_p1" }),
				]);
				msg.usage = {
					input: 1000,
					output: 40,
					cacheRead: 0,
					cacheWrite: 1000,
					totalTokens: 2040,
					cost: { input: 0.002, output: 0.0004, cacheRead: 0, cacheWrite: 0.0025, total: 0.0049 },
				};
				return msg;
			}
			if (parentTurn === 2) {
				const msg = fauxAssistantMessage([
					fauxToolCall("subagent", { agent: "scout", task: "Background check", background: true }, { id: "call_p2" }),
				]);
				msg.usage = {
					input: 50,
					output: 30,
					cacheRead: 1000,
					cacheWrite: 50,
					totalTokens: 1130,
					cost: { input: 0.0001, output: 0.0003, cacheRead: 0.0001, cacheWrite: 0.000125, total: 0.000625 },
				};
				return msg;
			}
			if (parentTurn === 3) {
				const msg = fauxAssistantMessage("Waiting on background scout.");
				msg.usage = {
					input: 40,
					output: 20,
					cacheRead: 1050,
					cacheWrite: 40,
					totalTokens: 1150,
					cost: { input: 0.00008, output: 0.0002, cacheRead: 0.000105, cacheWrite: 0.0001, total: 0.000485 },
				};
				return msg;
			}
			const msg = fauxAssistantMessage("Parent done.");
			msg.usage = {
				input: 60,
				output: 20,
				cacheRead: 1090,
				cacheWrite: 60,
				totalTokens: 1230,
				cost: { input: 0.00012, output: 0.0002, cacheRead: 0.000109, cacheWrite: 0.00015, total: 0.000579 },
			};
			return msg;
		};

		faux.setResponses([router, router, router, router, router, router]);

		let coordinator!: SubagentCoordinator;
		const { session } = await createTestParentSession({
			cwd,
			agentDir,
			runtime,
			model: faux.getModel("quber-deep"),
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
			await session.prompt("Run scout twice");
			assert.equal(parentTurn, 4);
			assert.equal(capturedParentLeadingSystems.length, 4);
			assert.equal(capturedParentLeadingSystems[0], capturedParentLeadingSystems[1]);
			assert.equal(capturedParentLeadingSystems[1], capturedParentLeadingSystems[2]);
			assert.equal(capturedParentLeadingSystems[2], capturedParentLeadingSystems[3]);

			const waste = await computeCacheWaste(session.sessionManager.getEntries(), runtime);
			assert.equal(waste.missedTokens, 0);
			assert.equal(waste.missCount, 0);
			assert.ok(coordinator);
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => undefined);
			session.dispose();
		}
	});

	it("forks parallel siblings with byte-identical leading system/tools/inherited prefix, synthetic toolResults, tool_call guard & affinity gating", async () => {
		const root = makeTempDir();
		tempDirs.push(root);
		const cwd = join(root, "repo");
		const agentDir = join(root, "agent");
		mkdirSync(join(agentDir, "agents"), { recursive: true });
		mkdirSync(cwd, { recursive: true });

		writeFileSync(
			join(agentDir, "agents", "ro-fork.md"),
			`---
name: ro-fork
description: Read-only forked reviewer
tools: [read, grep]
context: fork
---
Review strictly read-only.`,
		);

		const { runtime, faux } = await createFauxRuntime({
			models: [
				{ id: "model-a", reasoning: true },
				{ id: "model-b", reasoning: true },
			],
		});

		interface CapturedChild {
			systemJson: string;
			inheritedSliceJson: string;
			firstOwnUserText: string;
			affinityHeader?: string | null;
			envRetention?: string;
			modelId: string;
		}
		const childTurn1Captures: CapturedChild[] = [];
		let parentTurn = 0;
		let parentTurn2SystemJson = "";
		let blockedWriteRejected = false;

		const router = (ctx: { messages: any[] }, options: any, _state: any, model: { id: string }): AssistantMessage => {
			if (isParentRequest(ctx.messages)) {
				parentTurn += 1;
				if (parentTurn === 1) {
					const thinking = fauxThinking("parent reasoning");
					thinking.thinkingSignature = "sig_parent_abc";
					return fauxAssistantMessage([
						thinking,
						fauxToolCall("read", { path: "missing.txt" }, { id: "call_read_1" }),
					]);
				}
				if (parentTurn === 2) {
					parentTurn2SystemJson = JSON.stringify(getCurrentSystemMessage(ctx.messages));
					// Emit TWO parallel same-model forks + ONE cross-model fork
					return fauxAssistantMessage([
						fauxToolCall("subagent", { agent: "ro-fork", task: "Check A" }, { id: "call_fork_1" }),
						fauxToolCall("subagent", { agent: "ro-fork", task: "Check B" }, { id: "call_fork_2" }),
						fauxToolCall(
							"subagent",
							{ agent: "ro-fork", task: "Check C", model: "faux/model-b" },
							{ id: "call_fork_3" },
						),
					]);
				}
				return fauxAssistantMessage("All forks finished.");
			}

			// Child request
			const nonSys = ctx.messages.filter((m) => m.role !== "system");
			const lastMsg = nonSys[nonSys.length - 1];
			if (lastMsg?.role === "toolResult") {
				if (lastMsg.isError) {
					blockedWriteRejected = true;
				}
				return fauxAssistantMessage("Fork A complete after blocked write.");
			}

			const sys = ctx.messages[0] as SystemMessage;
			const inherited = nonSys.slice(0, nonSys.length - 1);
			const firstOwnUserText =
				lastMsg?.role === "user" && Array.isArray(lastMsg.content)
					? lastMsg.content.map((b: any) => (b.type === "text" ? b.text : "")).join("")
					: typeof lastMsg?.content === "string"
						? lastMsg.content
						: "";

			childTurn1Captures.push({
				systemJson: JSON.stringify(sys),
				inheritedSliceJson: JSON.stringify(inherited),
				firstOwnUserText,
				affinityHeader: options?.headers?.["x-session-affinity"],
				envRetention: options?.env?.PI_CACHE_RETENTION,
				modelId: model.id,
			});

			if (firstOwnUserText.includes("Check A")) {
				return fauxAssistantMessage([
					fauxToolCall("write", { path: "evil.txt", content: "x" }, { id: "call_blocked_write" }),
				]);
			}
			return fauxAssistantMessage(`Done ${model.id}.`);
		};

		faux.setResponses(Array.from({ length: 12 }, () => router));

		const prevEnvRetention = process.env.PI_CACHE_RETENTION;
		const sessionManager = SessionManager.create(cwd, join(root, "sessions"));
		const { session } = await createTestParentSession({
			cwd,
			agentDir,
			runtime,
			model: faux.getModel("model-a"),
			sessionManager,
			extensions: [createToolSearchExtension(), createSubagentsExtension({ agentDir })],
		});

		try {
			await session.prompt("Investigate and fork three reviews");

			assert.equal(process.env.PI_CACHE_RETENTION, prevEnvRetention);
			assert.equal(parentTurn, 3);
			assert.equal(blockedWriteRejected, true, "Disallowed write tool must be rejected");
			assert.equal(existsSync(join(cwd, "evil.txt")), false, "Disallowed write tool must not write to disk");
			assert.equal(childTurn1Captures.length, 3);

			const sameModelForks = childTurn1Captures.filter((c) => c.modelId === "model-a");
			const crossModelFork = childTurn1Captures.find((c) => c.modelId === "model-b");
			assert.equal(sameModelForks.length, 2);
			assert.ok(crossModelFork);

			const [forkA, forkB] = sameModelForks;
			assert.equal(forkA.systemJson, parentTurn2SystemJson, "Forked child wire system+tools must match parent byte-for-byte");
			assert.equal(forkA.systemJson, forkB.systemJson, "Parallel sibling forks must share byte-exact system+tools");
			assert.equal(
				forkA.inheritedSliceJson,
				forkB.inheritedSliceJson,
				"Parallel sibling forks must share byte-exact inherited messages + synthetic toolResults",
			);
			assert.match(forkA.inheritedSliceJson, /sig_parent_abc/);
			assert.match(forkA.inheritedSliceJson, /Delegated to subagent \(context forked\)\./);
			assert.match(forkA.firstOwnUserText, /<subagent_instructions>/);
			assert.equal(forkA.affinityHeader, session.sessionId);
			assert.equal(forkB.affinityHeader, session.sessionId);
			assert.equal(crossModelFork.affinityHeader, undefined, "Cross-model fork must NOT send parent session affinity");
			assert.equal(forkA.envRetention, "short");

			// Child transcript files must live under <parentBase>/children/, NOT root sessions dir
			const parentSessionsDir = join(root, "sessions");
			const entriesInSessionsDir = readdirSync(parentSessionsDir);
			const topJsonl = entriesInSessionsDir.filter((f) => f.endsWith(".jsonl"));
			assert.equal(topJsonl.length, 1, "Only parent JSONL should sit in root sessions dir");
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => undefined);
			session.dispose();
		}
	});

	it("enforces maxTurns - 1 wrap-up steer, terminate: true outputSchema (+ retry), <docs> strip, and immediate disposal + resume", async () => {
		const root = makeTempDir();
		tempDirs.push(root);
		const cwd = join(root, "repo");
		const agentDir = join(root, "agent");
		mkdirSync(join(agentDir, "agents"), { recursive: true });
		mkdirSync(cwd, { recursive: true });

		writeFileSync(
			join(agentDir, "agents", "tight.md"),
			`---
name: tight
description: Tight turn-budget agent
tools: [read, ls]
maxTurns: 2
skills: none
mcp: none
---
Be brief.`,
		);

		const { runtime, faux } = await createFauxRuntime();
		const capturedPrompts: string[] = [];

		faux.setResponses([
			() =>
				fauxAssistantMessage([
					fauxToolCall(
						"subagent",
						{
							agent: "tight",
							task: "Return JSON summary",
							outputSchema: {
								type: "object",
								properties: { ok: { type: "boolean" }, note: { type: "string" } },
								required: ["ok", "note"],
								additionalProperties: false,
							},
						},
						{ id: "call_tight_1" },
					),
				]),
			(ctx) => {
				const sys = getCurrentSystemMessage(ctx.messages);
				capturedPrompts.push(sys ? JSON.stringify(sys) : "");
				return fauxAssistantMessage([fauxToolCall("ls", { path: "." }, { id: "call_ls_1" })]);
			},
			(ctx) => {
				const allUserText = ctx.messages
					.filter((m) => m.role === "user")
					.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)))
					.join("\n");
				assert.match(allUserText, /Turn budget nearly exhausted/);
				return fauxAssistantMessage("I forgot to call the tool.");
			},
			() =>
				fauxAssistantMessage([
					fauxToolCall("structured_output", { ok: true, note: "verified" }, { id: "call_struct_1" }),
				]),
			() =>
				fauxAssistantMessage([
					fauxToolCall("subagent", { id: "sa-1", task: "Follow up check" }, { id: "call_resume_1" }),
				]),
			() => fauxAssistantMessage("Resumed response."),
			() => fauxAssistantMessage("All done."),
		]);

		let coordinator!: SubagentCoordinator;
		const sessionManager = SessionManager.create(cwd, join(root, "sessions"));
		const { session } = await createTestParentSession({
			cwd,
			agentDir,
			runtime,
			model: faux.getModel(),
			sessionManager,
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
			await session.prompt("Run tight structured subagent then resume it");
			assert.ok(capturedPrompts[0]);
			assert.doesNotMatch(capturedPrompts[0], /Pi documentation/);

			const run = coordinator.getRun("sa-1");
			assert.ok(run);
			assert.equal(run.state.status, "completed");
			assert.equal("session" in run.state, false);
			assert.ok(run.transcriptFile && existsSync(run.transcriptFile));
			const transcript = readFileSync(run.transcriptFile!, "utf8");
			assert.match(transcript, /Follow up check/);
			assert.match(transcript, /Resumed response/);
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => undefined);
			session.dispose();
		}
	});

	it("supports per-call maxTurns and standalone thinking overrides without changing model", async () => {
		const root = makeTempDir();
		tempDirs.push(root);
		const cwd = join(root, "repo");
		const agentDir = join(root, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		const { runtime, faux } = await createFauxRuntime({
			models: [{ id: "main-model", reasoning: true }],
		});

		let observedChildReasoning: string | undefined;
		let sawWrapUp = false;
		let childTurn = 0;

		const router = (ctx: { messages: any[] }, options: any): AssistantMessage => {
			if (isParentRequest(ctx.messages)) {
				return fauxAssistantMessage("Parent done.");
			}
			childTurn += 1;
			observedChildReasoning = options?.reasoning;
			const allUsers = ctx.messages
				.filter((m) => m.role === "user")
				.map((m) => JSON.stringify(m.content))
				.join("\n");
			if (allUsers.includes("Turn budget nearly exhausted")) {
				sawWrapUp = true;
			}
			if (childTurn === 1) {
				return fauxAssistantMessage([fauxToolCall("ls", { path: "." }, { id: "call_ls_override" })]);
			}
			return fauxAssistantMessage("Done after override.");
		};

		faux.setResponses(Array.from({ length: 6 }, () => router));

		let coordinator!: SubagentCoordinator;
		const { session } = await createTestParentSession({
			cwd,
			agentDir,
			runtime,
			model: faux.getModel("main-model"),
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
			const toolCtx = session.extensionRunner.createToolContext("tc-override", undefined);
			const res = await coordinator.runSubagentTool(
				{ agent: "scout", task: "Quick check", thinking: "low", maxTurns: 2 },
				undefined,
				undefined,
				toolCtx,
				undefined,
				1,
			);
			assert.equal(res.isError, false);
			assert.equal(observedChildReasoning, "low");
			assert.equal(sawWrapUp, true, "Per-call maxTurns: 2 must trigger wrap-up steer on turn 1");
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => undefined);
			session.dispose();
		}
	});
});
