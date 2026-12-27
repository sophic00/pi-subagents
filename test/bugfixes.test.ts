import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fauxAssistantMessage, fauxToolCall, getCurrentSystemMessage, type AssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { SubagentCoordinator } from "../src/coordinator.ts";
import { createSubagentsExtension } from "../src/index.ts";
import { discoverSkillsCached } from "../src/resources.ts";
import { cleanupTempDir, createFauxRuntime, createTestParentSession, makeTempDir } from "./helpers.ts";

const tempDirs: string[] = [];
afterEach(() => {
	while (tempDirs.length > 0) cleanupTempDir(tempDirs.pop()!);
});

function isParentRequest(messages: readonly { role: string; sections?: Record<string, string>; content?: unknown }[]): boolean {
	const first = messages[0];
	if (!first || first.role !== "system") return false;
	if (!(first.sections && "subagents" in first.sections)) return false;
	return !messages.some((m) => m.role === "user" && JSON.stringify(m.content).includes("<subagent_instructions>"));
}

describe("root-cause bug regressions", () => {
	it("allows MCP tool calls (mcp__*) and outputSchema inside forked subagents", async () => {
		const root = makeTempDir();
		tempDirs.push(root);
		const cwd = join(root, "repo");
		const agentDir = join(root, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		let exaExecuted = false;
		const mcpExt: ExtensionFactory = (pi) => {
			const exaNs = { name: "mcp__exa", aliases: ["exa"], description: "Exa" };
			pi.registerTool({
				name: "mcp__exa__web_search_exa",
				label: "Web Search",
				description: "Search web",
				exposure: "direct",
				namespace: exaNs,
				parameters: Type.Object({ query: Type.String() }),
				async execute(_id, params) {
					exaExecuted = true;
					return { content: [{ type: "text", text: `found:${params.query}` }], details: undefined };
				},
			});
		};

		const { runtime, faux } = await createFauxRuntime();
		let parentTurn = 0;
		let childSawStructuredTool = false;

		const router = (ctx: { messages: any[]; tools?: Array<{ name: string }> }): AssistantMessage => {
			if (isParentRequest(ctx.messages)) {
				parentTurn += 1;
				if (parentTurn === 1) {
					return fauxAssistantMessage([
						fauxToolCall(
							"subagent",
							{
								agent: "general",
								context: "fork",
								task: "Use exa then return JSON",
								outputSchema: {
									type: "object",
									properties: { answer: { type: "string" } },
									required: ["answer"],
									additionalProperties: false,
								},
							},
							{ id: "fork_mcp_1" },
						),
					]);
				}
				return fauxAssistantMessage("Parent done.");
			}

			const sys = getCurrentSystemMessage(ctx.messages);
			const toolNames = [
				...(ctx.tools ?? []).map((t) => t.name),
				...(sys?.toolsAdded ?? []).map((t) => t.name),
			];
			if (toolNames.includes("structured_output")) {
				childSawStructuredTool = true;
			}
			const trs = ctx.messages
				.filter((m) => m.role === "toolResult")
				.map((m) => JSON.stringify(m.content))
				.join("\n");

			if (trs.includes("found:hello")) {
				return fauxAssistantMessage([
					fauxToolCall("structured_output", { answer: "from-exa" }, { id: "struct_1" }),
				]);
			}
			return fauxAssistantMessage([
				fauxToolCall("mcp__exa__web_search_exa", { query: "hello" }, { id: "exa_1" }),
			]);
		};

		faux.setResponses(Array.from({ length: 10 }, () => router));

		let coordinator!: SubagentCoordinator;
		const { session } = await createTestParentSession({
			cwd,
			agentDir,
			runtime,
			model: faux.getModel(),
			extensions: [
				mcpExt,
				createSubagentsExtension({
					agentDir,
					exposeCoordinator: (c) => {
						coordinator = c;
					},
				}),
			],
		});

		try {
			await session.prompt("Run forked child with MCP and outputSchema");
			assert.equal(exaExecuted, true, "Forked general child must not block mcp__* calls");
			assert.equal(childSawStructuredTool, true, "Forked child with outputSchema must receive structured_output tool");
			const run = coordinator.getRun("sa-1");
			assert.equal(run?.state.status, "completed");
			if (run?.state.status === "completed") {
				assert.deepEqual(run.state.structured, { answer: "from-exa" });
			}
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => undefined);
			session.dispose();
		}
	});

	it("delivers follow-up steer text appended to a queued subagent once its slot opens", async () => {
		const root = makeTempDir();
		tempDirs.push(root);
		const cwd = join(root, "repo");
		const agentDir = join(root, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		writeFileSync(
			join(agentDir, "subagents.json"),
			JSON.stringify({ maxConcurrency: 1, bridgeParentTools: ["gate_tool"] }),
		);

		let releaseGate!: () => void;
		const gatePromise = new Promise<void>((r) => {
			releaseGate = r;
		});
		let gateStartedResolve!: () => void;
		const gateStarted = new Promise<void>((r) => {
			gateStartedResolve = r;
		});

		const gateExt: ExtensionFactory = (pi) => {
			pi.registerTool({
				name: "gate_tool",
				label: "Gate",
				description: "Blocks until released",
				parameters: Type.Object({}),
				async execute() {
					gateStartedResolve();
					await gatePromise;
					return { content: [{ type: "text", text: "gate-open" }], details: undefined };
				},
			});
		};

		const { runtime, faux } = await createFauxRuntime();
		let secondChildSawFollowUp = false;

		const router = (ctx: { messages: any[] }): AssistantMessage => {
			const joined = ctx.messages
				.filter((m) => m.role === "user")
				.map((m) => JSON.stringify(m.content))
				.join("\n");
			const trs = ctx.messages
				.filter((m) => m.role === "toolResult")
				.map((m) => JSON.stringify(m.content))
				.join("\n");

			if (joined.includes("Second queued task")) {
				if (joined.includes("PRIORITY_OVERRIDE")) {
					secondChildSawFollowUp = true;
				}
				return fauxAssistantMessage("Second done.");
			}
			if (joined.includes("First blocking task")) {
				if (trs.includes("gate-open")) return fauxAssistantMessage("First done.");
				return fauxAssistantMessage([fauxToolCall("gate_tool", {}, { id: "g_1" })]);
			}
			return fauxAssistantMessage("Root done.");
		};

		faux.setResponses(Array.from({ length: 10 }, () => router));

		let coordinator!: SubagentCoordinator;
		const { session } = await createTestParentSession({
			cwd,
			agentDir,
			runtime,
			model: faux.getModel(),
			mode: "tui",
			extensions: [
				gateExt,
				createSubagentsExtension({
					agentDir,
					exposeCoordinator: (c) => {
						coordinator = c;
					},
				}),
			],
		});

		try {
			const toolCtx = session.extensionRunner.createToolContext("tc-qsteer", undefined);
			await coordinator.runSubagentTool(
				{ agent: "general", task: "First blocking task", background: true },
				undefined,
				undefined,
				toolCtx,
				undefined,
				1,
			);
			await gateStarted;

			await coordinator.runSubagentTool(
				{ agent: "scout", task: "Second queued task", background: true },
				undefined,
				undefined,
				toolCtx,
				undefined,
				1,
			);
			assert.equal(coordinator.getRun("sa-2")?.state.status, "queued");

			await coordinator.runSubagentTool(
				{ id: "sa-2", task: "PRIORITY_OVERRIDE" },
				undefined,
				undefined,
				toolCtx,
				undefined,
				1,
			);

			releaseGate();
			const deadline = Date.now() + 5000;
			while (Date.now() < deadline && coordinator.getRun("sa-2")?.state.status !== "completed") {
				await new Promise((r) => setTimeout(r, 15));
			}
			assert.equal(secondChildSawFollowUp, true, "Queued child must receive appended follow-up task");
		} finally {
			releaseGate();
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => undefined);
			session.dispose();
		}
	});

	it("resets cwd to targetCwd when isolated zero-change workspace is auto-cleaned so resume succeeds", async () => {
		const root = makeTempDir();
		tempDirs.push(root);
		const repo = join(root, "repo");
		const agentDir = join(root, "agent");
		mkdirSync(repo, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		execFileSync("git", ["init", "-q"], { cwd: repo });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
		execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
		writeFileSync(join(repo, "hello.txt"), "world\n");
		execFileSync("git", ["add", "hello.txt"], { cwd: repo });
		execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], { cwd: repo });

		const { runtime, faux } = await createFauxRuntime();
		const router = (ctx: { messages: any[] }): AssistantMessage => {
			const joined = ctx.messages
				.filter((m) => m.role === "user")
				.map((m) => JSON.stringify(m.content))
				.join("\n");
			const trs = ctx.messages
				.filter((m) => m.role === "toolResult")
				.map((m) => JSON.stringify(m.content))
				.join("\n");
			if (joined.includes("Resume read hello")) {
				if (trs.includes("world")) return fauxAssistantMessage("Read hello.txt ok.");
				return fauxAssistantMessage([fauxToolCall("read", { path: "hello.txt" }, { id: "rd_1" })]);
			}
			return fauxAssistantMessage("No edits made.");
		};
		faux.setResponses(Array.from({ length: 8 }, () => router));

		let coordinator!: SubagentCoordinator;
		const { session } = await createTestParentSession({
			cwd: repo,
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
			const toolCtx = session.extensionRunner.createToolContext("tc-iso-res", undefined);
			const r1 = await coordinator.runSubagentTool(
				{ agent: "general", task: "Inspect without editing", isolate: true },
				undefined,
				undefined,
				toolCtx,
				undefined,
				1,
			);
			assert.equal(r1.isError, false);
			assert.equal(coordinator.getRun("sa-1")?.cwd, repo, "cwd must reset to targetCwd after auto-cleanup");

			const r2 = await coordinator.runSubagentTool(
				{ id: "sa-1", task: "Resume read hello" },
				undefined,
				undefined,
				toolCtx,
				undefined,
				1,
			);
			assert.equal(r2.isError, false);
			assert.match((r2.content[0] as { text: string }).text, /Read hello\.txt ok/);
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => undefined);
			session.dispose();
		}
	});

	it("wakes subagent_ops wait on contact_supervisor question and cancels on AbortSignal", async () => {
		const root = makeTempDir();
		tempDirs.push(root);
		const cwd = join(root, "repo");
		const agentDir = join(root, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		const { runtime, faux } = await createFauxRuntime();
		const router = (ctx: { messages: any[] }): AssistantMessage => {
			const trs = ctx.messages
				.filter((m) => m.role === "toolResult")
				.map((m) => JSON.stringify(m.content))
				.join("\n");
			if (trs.includes("Proceed")) return fauxAssistantMessage("Done after answer.");
			return fauxAssistantMessage([
				fauxToolCall("contact_supervisor", { reason: "need_decision", message: "Proceed?" }, { id: "ask_1" }),
			]);
		};
		faux.setResponses(Array.from({ length: 8 }, () => router));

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
			const toolCtx = session.extensionRunner.createToolContext("tc-wait", undefined);
			await coordinator.runSubagentTool(
				{ agent: "general", task: "Ask a question", background: true },
				undefined,
				undefined,
				toolCtx,
				undefined,
				1,
			);

			const t0 = Date.now();
			const waitRes = await coordinator.handleOpsTool({ action: "wait", id: "sa-1", timeoutSec: 10 }, undefined);
			const elapsed = Date.now() - t0;
			assert.ok(elapsed < 3000, `wait should wake immediately on waiting_parent, took ${elapsed}ms`);
			const parsed = JSON.parse((waitRes.content[0] as { text: string }).text) as Array<{
				status: string;
				question?: string;
			}>;
			assert.equal(parsed[0]?.status, "waiting_parent");
			assert.equal(parsed[0]?.question, "Proceed?");

			// Also verify AbortSignal cancels wait immediately
			const ac = new AbortController();
			setTimeout(() => ac.abort(new Error("user cancelled")), 40);
			const t1 = Date.now();
			await coordinator.handleOpsTool({ action: "wait", id: "sa-1", timeoutSec: 10 }, undefined, ac.signal);
			assert.ok(Date.now() - t1 < 2000, "wait must cancel promptly on AbortSignal");

			await coordinator.handleOpsTool({ action: "reply", id: "sa-1", message: "Proceed" }, undefined);
			const deadline = Date.now() + 5000;
			while (Date.now() < deadline && coordinator.getRun("sa-1")?.state.status !== "completed") {
				await new Promise((r) => setTimeout(r, 10));
			}
			assert.equal(coordinator.getRun("sa-1")?.state.status, "completed");
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => undefined);
			session.dispose();
		}
	});

	it("returns an error on explicit unknown model override and allows structured_output retry at maxTurns: 1", async () => {
		const root = makeTempDir();
		tempDirs.push(root);
		const cwd = join(root, "repo");
		const agentDir = join(root, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		const { runtime, faux } = await createFauxRuntime();
		let calls = 0;
		const router = (): AssistantMessage => {
			calls += 1;
			if (calls === 1) return fauxAssistantMessage("Forgot to call structured_output.");
			return fauxAssistantMessage([fauxToolCall("structured_output", { ok: true }, { id: "s_ok" })]);
		};
		faux.setResponses([router, router, router]);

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
			const toolCtx = session.extensionRunner.createToolContext("tc-model-err", undefined);

			const badModelRes = await coordinator.runSubagentTool(
				{ agent: "scout", task: "Check", model: "nonexistent/typo-model" },
				undefined,
				undefined,
				toolCtx,
				undefined,
				1,
			);
			assert.equal(badModelRes.isError, true, "Explicit unknown model override must fail loudly");
			assert.match((badModelRes.content[0] as { text: string }).text, /nonexistent\/typo-model/);

			const structRes = await coordinator.runSubagentTool(
				{
					agent: "scout",
					task: "Return ok",
					maxTurns: 1,
					outputSchema: {
						type: "object",
						properties: { ok: { type: "boolean" } },
						required: ["ok"],
						additionalProperties: false,
					},
				},
				undefined,
				undefined,
				toolCtx,
				undefined,
				1,
			);
			assert.equal(structRes.isError, false, "structured_output 1-turn retry must not be aborted by maxTurns: 1");
			assert.deepEqual(structRes.details?.structured, { ok: true });
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => undefined);
			session.dispose();
		}
	});

	it("resets coordinator on session switch without overwriting existing child transcripts on resume", async () => {
		const root = makeTempDir();
		tempDirs.push(root);
		const cwd = join(root, "repo");
		const agentDir = join(root, "agent");
		const sessionsDir = join(root, "sessions");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		const { runtime, faux } = await createFauxRuntime();
		faux.setResponses(Array.from({ length: 6 }, () => fauxAssistantMessage("Done.")));

		let coordinator!: SubagentCoordinator;
		const sm = SessionManager.create(cwd, sessionsDir);
		const { session } = await createTestParentSession({
			cwd,
			agentDir,
			runtime,
			model: faux.getModel(),
			sessionManager: sm,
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
			const toolCtx = session.extensionRunner.createToolContext("tc-sess", undefined);
			await coordinator.runSubagentTool(
				{ agent: "scout", task: "First session task" },
				undefined,
				undefined,
				toolCtx,
				undefined,
				1,
			);
			const firstTranscript = coordinator.getRun("sa-1")?.transcriptFile;
			assert.ok(firstTranscript && existsSync(firstTranscript));
			const beforeContent = readFileSync(firstTranscript, "utf8");

			// Simulate session resume on the same sessionFile
			await session.extensionRunner.emit({
				type: "session_start",
				reason: "resume",
			} as never);

			assert.equal(coordinator.listRuns().length, 0, "Resumed session must start with clean in-memory run list");

			const r2 = await coordinator.runSubagentTool(
				{ agent: "scout", task: "Post-resume task" },
				undefined,
				undefined,
				toolCtx,
				undefined,
				1,
			);
			assert.notEqual(r2.details?.id, "sa-1", "Post-resume run must not reuse sa-1 and clobber prior transcript");
			assert.equal(readFileSync(firstTranscript, "utf8"), beforeContent, "Prior sa-1.jsonl must remain intact");
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => undefined);
			session.dispose();
		}
	});

	it("invalidates discoverSkillsCached when a SKILL.md file is edited in place", () => {
		const root = makeTempDir();
		tempDirs.push(root);
		const cwd = join(root, "repo");
		const agentDir = join(root, "agent");
		const skillDir = join(cwd, ".pi", "skills", "demo-skill");
		mkdirSync(skillDir, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		const skillFile = join(skillDir, "SKILL.md");
		writeFileSync(skillFile, "---\nname: demo-skill\ndescription: Version 1\n---\nBody 1\n");

		const first = discoverSkillsCached({ cwd, agentDir, projectTrusted: true });
		assert.equal(first.skills.find((s) => s.name === "demo-skill")?.description, "Version 1");

		// Edit SKILL.md in place and bump its mtime (without changing parent dir mtime)
		writeFileSync(skillFile, "---\nname: demo-skill\ndescription: Version 2\n---\nBody 2\n");
		const future = new Date(Date.now() + 5000);
		utimesSync(skillFile, future, future);

		const second = discoverSkillsCached({ cwd, agentDir, projectTrusted: true });
		assert.equal(
			second.skills.find((s) => s.name === "demo-skill")?.description,
			"Version 2",
			"Editing SKILL.md must invalidate skill cache",
		);
	});
});
