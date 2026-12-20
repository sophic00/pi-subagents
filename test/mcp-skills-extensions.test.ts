import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemMessage,
	type AssistantMessage,
} from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { createSubagentsExtension } from "../src/index.ts";
import { discoverSkillsCached } from "../src/resources.ts";
import { cleanupTempDir, createFauxRuntime, createTestParentSession, makeTempDir } from "./helpers.ts";

const tempDirs: string[] = [];
afterEach(() => {
	while (tempDirs.length > 0) cleanupTempDir(tempDirs.pop()!);
});

function isParentRequest(messages: readonly { role: string; sections?: Record<string, string> }[]): boolean {
	const first = messages[0];
	return Boolean(first && first.role === "system" && first.sections && "subagents" in first.sections);
}

describe("MCP bridge, 3-tier skills, and 4-way extensions", () => {
	it("bridges live parent MCP tools preserving direct/deferred/codemode/hidden and pending namespaces with 0 duplicate starts", async () => {
		const root = makeTempDir();
		tempDirs.push(root);
		const cwd = join(root, "repo");
		const agentDir = join(root, "agent");
		mkdirSync(join(agentDir, "agents"), { recursive: true });
		mkdirSync(cwd, { recursive: true });

		writeFileSync(
			join(agentDir, "agents", "web-scout.md"),
			`---
name: web-scout
description: Web scout with exa and late MCP
tools: [read, codemode, tool_search]
mcp: [exa, late]
skills: none
---
Use MCP tools.`,
		);

		let mcpServerStarts = 0;
		const executedCalls: string[] = [];

		const mockMcpExt: ExtensionFactory = (pi) => {
			const exaNs = { name: "mcp__exa", aliases: ["exa"], description: "Exa search" };
			const lateNs = { name: "mcp__late", aliases: ["late"], description: "Late server" };

			let resolveLate!: () => void;
			const lateReady = new Promise<void>((r) => {
				resolveLate = r;
			});

			pi.on("session_start", () => {
				mcpServerStarts += 1;
				pi.registerPendingNamespace(lateNs, lateReady);
				setTimeout(() => {
					pi.registerTool({
						name: "mcp__late__lookup",
						label: "Late Lookup",
						description: "Late registered tool",
						exposure: "codemode",
						namespace: lateNs,
						parameters: Type.Object({ q: Type.String() }),
						async execute(_id, params) {
							executedCalls.push(`late:${params.q}`);
							return { content: [{ type: "text", text: `late-result:${params.q}` }], details: undefined };
						},
					});
					resolveLate();
				}, 20);
			});

			pi.registerTool({
				name: "mcp__exa__web_search_exa",
				label: "Web Search",
				description: "Direct Exa web search",
				exposure: "direct",
				namespace: exaNs,
				parameters: Type.Object({ query: Type.String() }),
				async execute(_id, params) {
					executedCalls.push(`direct:${params.query}`);
					return { content: [{ type: "text", text: `exa-search:${params.query}` }], details: undefined };
				},
			});

			pi.registerTool({
				name: "mcp__exa__deep_code",
				label: "Deep Code",
				description: "Codemode Exa tool",
				exposure: "codemode",
				namespace: exaNs,
				parameters: Type.Object({ query: Type.String() }),
				async execute(_id, params) {
					executedCalls.push(`codemode:${params.query}`);
					return { content: [{ type: "text", text: `deep:${params.query}` }], details: undefined };
				},
			});

			pi.registerTool({
				name: "mcp__exa__deferred_tool",
				label: "Deferred Tool",
				description: "Deferred Exa tool",
				exposure: "deferred",
				namespace: exaNs,
				parameters: Type.Object({ query: Type.String() }),
				async execute(_id, params) {
					executedCalls.push(`deferred:${params.query}`);
					return { content: [{ type: "text", text: `deferred:${params.query}` }], details: undefined };
				},
			});

			pi.registerTool({
				name: "mcp__exa__crawling_exa",
				label: "Crawling Exa",
				description: "Hidden Exa tool",
				exposure: "hidden",
				namespace: exaNs,
				parameters: Type.Object({ url: Type.String() }),
				async execute() {
					executedCalls.push("hidden-should-never-run");
					return { content: [{ type: "text", text: "hidden" }], details: undefined };
				},
			});
		};

		const { runtime, faux } = await createFauxRuntime();
		let childDeclaredToolNames: string[] = [];
		let childSystemSections: Record<string, string | null> = {};
		let childTurn = 0;
		let parentTurn = 0;

		const router = (ctx: { messages: any[] }): AssistantMessage => {
			if (isParentRequest(ctx.messages)) {
				parentTurn += 1;
				if (parentTurn === 1) {
					return fauxAssistantMessage([
						fauxToolCall("subagent", { agent: "web-scout", task: "Search via MCP" }, { id: "call_mcp_1" }),
					]);
				}
				return fauxAssistantMessage("MCP parent done.");
			}

			childTurn += 1;
			if (childTurn === 1) {
				const sys = getCurrentSystemMessage(ctx.messages);
				childDeclaredToolNames = (sys?.toolsAdded ?? []).map((t) => t.name);
				childSystemSections = sys?.sections ?? {};
				return fauxAssistantMessage([
					fauxToolCall("mcp__exa__web_search_exa", { query: "pi-1.10" }, { id: "call_exa_1" }),
					fauxToolCall("tool_search", { query: "deferred_tool" }, { id: "call_ts_1" }),
					fauxToolCall("mcp__exa__crawling_exa", { url: "https://example.com" }, { id: "call_hidden_1" }),
				]);
			}
			if (childTurn === 2) {
				// Call codemode which waits for pending namespace `late`!
				return fauxAssistantMessage([
					fauxToolCall(
						"codemode",
						{ code: 'const r = await tools.mcp__late__lookup({ q: "ok" }); return r;' },
						{ id: "call_cm_1" },
					),
				]);
			}
			return fauxAssistantMessage("MCP child finished.");
		};

		faux.setResponses(Array.from({ length: 8 }, () => router));

		const { session } = await createTestParentSession({
			cwd,
			agentDir,
			runtime,
			model: faux.getModel(),
			extensions: [mockMcpExt, createSubagentsExtension({ agentDir })],
		});

		try {
			await session.prompt("Test MCP bridge");

			assert.equal(mcpServerStarts, 1, "Child must NOT re-start MCP server");
			assert.ok(childDeclaredToolNames.includes("mcp__exa__web_search_exa"), "direct MCP tool must be declared");
			assert.ok(!childDeclaredToolNames.includes("mcp__exa__deep_code"), "codemode MCP tool must NOT be declared upfront");
			assert.ok(!childDeclaredToolNames.includes("mcp__exa__deferred_tool"), "deferred MCP tool must NOT be declared upfront");
			assert.ok(!childDeclaredToolNames.includes("mcp__exa__crawling_exa"), "hidden MCP tool must NOT be declared");
			assert.ok(childDeclaredToolNames.includes("codemode"));
			assert.ok(childDeclaredToolNames.includes("tool_search"));
			assert.ok("codemode" in childSystemSections, "Child codemode section should list namespaces");

			assert.ok(executedCalls.includes("direct:pi-1.10"));
			assert.ok(executedCalls.includes("late:ok"), "Pending namespace tool must resolve and execute via codemode");
			assert.ok(!executedCalls.includes("hidden-should-never-run"), "Hidden MCP tool must be unreachable");
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => undefined);
			session.dispose();
		}
	});

	it("discovers 3-tier skills, enforces skills:none, and pre-injects per-call skills directly", async () => {
		const root = makeTempDir();
		tempDirs.push(root);
		const cwd = join(root, "repo");
		const agentDir = join(root, "agent");
		const fakeHomeAgentsSkills = join(root, "home-agents-skills");

		mkdirSync(join(agentDir, "skills", "agent-skill"), { recursive: true });
		mkdirSync(join(fakeHomeAgentsSkills, "home-skill"), { recursive: true });
		mkdirSync(join(cwd, ".claude", "skills", "claude-skill"), { recursive: true });
		mkdirSync(join(cwd, ".agents", "skills", "repo-skill"), { recursive: true });
		mkdirSync(join(cwd, ".pi", "skills", "proj-skill"), { recursive: true });
		mkdirSync(join(cwd, ".pi", "skills", "subagent"), { recursive: true });
		mkdirSync(join(agentDir, "agents"), { recursive: true });

		writeFileSync(
			join(cwd, ".claude", "skills", "claude-skill", "SKILL.md"),
			"---\nname: claude-skill\ndescription: Claude project skill\n---\nClaude skill body.",
		);

		writeFileSync(
			join(agentDir, "skills", "agent-skill", "SKILL.md"),
			"---\nname: agent-skill\ndescription: Agent skill\n---\nAgent body.",
		);
		writeFileSync(
			join(fakeHomeAgentsSkills, "home-skill", "SKILL.md"),
			"---\nname: home-skill\ndescription: Home .agents skill\n---\nHome body.",
		);
		writeFileSync(
			join(cwd, ".agents", "skills", "repo-skill", "SKILL.md"),
			"---\nname: repo-skill\ndescription: Repo .agents skill\n---\nRepo body.",
		);
		writeFileSync(
			join(cwd, ".pi", "skills", "proj-skill", "SKILL.md"),
			"---\nname: proj-skill\ndescription: Project skill\n---\nPreinjected proj body!",
		);
		writeFileSync(
			join(cwd, ".pi", "skills", "subagent", "SKILL.md"),
			"---\nname: subagent\ndescription: Self referential skill\n---\nSubagent body.",
		);

		writeFileSync(
			join(agentDir, "agents", "leaf-all.md"),
			"---\nname: leaf-all\ndescription: Leaf with all skills\ntools: [read]\nskills: all\nallowNestedSubagents: false\n---\nWork.",
		);

		// Verify 3-tier discovery including ~/.agents/skills equivalent
		const discovered = discoverSkillsCached({
			cwd,
			agentDir,
			projectTrusted: true,
			agentsSkillsHomeDir: fakeHomeAgentsSkills,
		});
		const names = discovered.skills.map((s) => s.name);
		assert.ok(names.includes("agent-skill"));
		assert.ok(names.includes("home-skill"));
		assert.ok(names.includes("claude-skill"));
		assert.ok(names.includes("repo-skill"));
		assert.ok(names.includes("proj-skill"));

		const { runtime, faux } = await createFauxRuntime();
		const childSystems: Array<Record<string, string | null>> = [];
		let parentTurn = 0;

		const router = (ctx: { messages: any[] }): AssistantMessage => {
			if (isParentRequest(ctx.messages)) {
				parentTurn += 1;
				if (parentTurn === 1) {
					return fauxAssistantMessage([
						fauxToolCall("subagent", { agent: "scout", task: "No skills" }, { id: "c_sk_1" }),
					]);
				}
				if (parentTurn === 2) {
					return fauxAssistantMessage([
						fauxToolCall("subagent", { agent: "leaf-all", task: "All skills" }, { id: "c_sk_2" }),
					]);
				}
				if (parentTurn === 3) {
					return fauxAssistantMessage([
						fauxToolCall(
							"subagent",
							{ agent: "scout", task: "Use proj-skill", skills: ["proj-skill"] },
							{ id: "c_sk_3" },
						),
					]);
				}
				return fauxAssistantMessage("Skills parent done.");
			}
			const sys = getCurrentSystemMessage(ctx.messages);
			childSystems.push(sys?.sections ?? {});
			return fauxAssistantMessage("Skill child done.");
		};

		faux.setResponses(Array.from({ length: 10 }, () => router));

		const { session } = await createTestParentSession({
			cwd,
			agentDir,
			runtime,
			model: faux.getModel(),
			extensions: [createSubagentsExtension({ agentDir })],
		});

		try {
			await session.prompt("Test 3-tier skills");
			assert.equal(childSystems.length, 3);
			// 1. skills: none -> no <skills> section
			assert.equal(childSystems[0].skills, undefined);
			// 2. skills: all on leaf (!allowNestedSubagents) -> has proj-skill & repo-skill, excludes self-referential subagent
			assert.match(childSystems[1].skills ?? "", /proj-skill/);
			assert.match(childSystems[1].skills ?? "", /repo-skill/);
			assert.doesNotMatch(childSystems[1].skills ?? "", /<name>subagent<\/name>/);
			// 3. per-call skills: ["proj-skill"] -> pre-injected body directly in prompt, 0 catalog duplication
			assert.equal(childSystems[2].skills, undefined);
			assert.match(childSystems[2].addendum ?? "", /<preloaded_skill name="proj-skill"/);
			assert.match(childSystems[2].addendum ?? "", /Preinjected proj body!/);
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => undefined);
			session.dispose();
		}
	});

	it("bridges bridgeParentTools and loads opted-in headless childExtensions with session_shutdown on dispose", async () => {
		const root = makeTempDir();
		tempDirs.push(root);
		const cwd = join(root, "repo");
		const agentDir = join(root, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		const shutdownMarker = join(root, "child-ext-shutdown.txt");
		const childExtPath = join(root, "custom-guard-ext.mjs");
		writeFileSync(
			childExtPath,
			`import { writeFileSync } from "node:fs";
export default function(pi) {
  pi.on("session_shutdown", () => {
    writeFileSync(${JSON.stringify(shutdownMarker)}, "shutdown-ok", "utf8");
  });
}
`,
		);

		writeFileSync(
			join(agentDir, "subagents.json"),
			JSON.stringify({
				bridgeParentTools: ["bg_run"],
				childExtensions: [childExtPath],
			}),
		);

		let bgRunCalls = 0;
		let capturedBgParams: Record<string, unknown> | undefined;
		const parentBgExt: ExtensionFactory = (pi) => {
			pi.registerTool({
				name: "bg_run",
				label: "BG Run",
				description: "Mock bg_run parent tool",
				parameters: Type.Object({
					cmd: Type.String(),
					notify: Type.Optional(Type.String()),
					cwd: Type.Optional(Type.String()),
				}),
				async execute(_id, params) {
					bgRunCalls += 1;
					capturedBgParams = params as Record<string, unknown>;
					return { content: [{ type: "text", text: `ran:${params.cmd}` }], details: undefined };
				},
			});
		};

		const { runtime, faux } = await createFauxRuntime();
		let parentTurn = 0;
		let childTurn = 0;

		const router = (ctx: { messages: any[] }): AssistantMessage => {
			if (isParentRequest(ctx.messages)) {
				parentTurn += 1;
				if (parentTurn === 1) {
					return fauxAssistantMessage([
						fauxToolCall("subagent", { agent: "general", task: "Use bg_run" }, { id: "call_bg_1" }),
					]);
				}
				return fauxAssistantMessage("Parent finished.");
			}
			childTurn += 1;
			if (childTurn === 1) {
				return fauxAssistantMessage([
					fauxToolCall("bg_run", { cmd: "echo hi", notify: "followUp", cwd: "sub" }, { id: "call_child_bgrun" }),
				]);
			}
			return fauxAssistantMessage("Child finished.");
		};

		faux.setResponses(Array.from({ length: 6 }, () => router));

		const { session } = await createTestParentSession({
			cwd,
			agentDir,
			runtime,
			model: faux.getModel(),
			extensions: [parentBgExt, createSubagentsExtension({ agentDir })],
		});

		try {
			await session.prompt("Test bridgeParentTools and childExtensions");
			assert.equal(bgRunCalls, 1, "Parent bg_run tool must be bridged and called by child");
			assert.equal(capturedBgParams?.notify, "none", "Child bg_run must force notify='none' to prevent parent wakeups");
			assert.equal(capturedBgParams?.cwd, join(cwd, "sub"), "Child bg_run must resolve relative cwd against childCwd");
			assert.equal(existsSync(shutdownMarker), true, "Child extension must receive session_shutdown on dispose");
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => undefined);
			session.dispose();
		}
	});

	it("does not bridge bg_run by default and never leaks bridged tools into read-only scout", async () => {
		assert.deepEqual(
			DEFAULT_CONFIG.bridgeParentTools,
			[],
			"Default bridgeParentTools must not bridge stateful parent tools like bg_run/bg_job",
		);
		const root = makeTempDir();
		tempDirs.push(root);
		const cwd = join(root, "repo");
		const agentDir = join(root, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });

		// Even if a user configures bridgeParentTools, read-only scout (mcp: "none", no bash) must not receive it.
		writeFileSync(
			join(agentDir, "subagents.json"),
			JSON.stringify({
				bridgeParentTools: ["bg_run", "bg_job"],
			}),
		);

		let bgRunCalls = 0;
		const parentBgExt: ExtensionFactory = (pi) => {
			pi.registerTool({
				name: "bg_run",
				label: "BG Run",
				description: "Mock bg_run parent tool",
				parameters: Type.Object({ cmd: Type.String() }),
				async execute(_id, params) {
					bgRunCalls += 1;
					return { content: [{ type: "text", text: `ran:${params.cmd}` }], details: undefined };
				},
			});
		};

		const { runtime, faux } = await createFauxRuntime();
		let parentTurn = 0;
		let scoutSawTools: string[] = [];

		const router = (ctx: { messages: any[]; tools?: Array<{ name: string }> }): AssistantMessage => {
			if (isParentRequest(ctx.messages)) {
				parentTurn += 1;
				if (parentTurn === 1) {
					return fauxAssistantMessage([
						fauxToolCall("subagent", { agent: "scout", task: "Inspect repo read-only" }, { id: "call_scout_1" }),
					]);
				}
				return fauxAssistantMessage("Parent done.");
			}
			scoutSawTools = (ctx.tools ?? []).map((t) => t.name);
			return fauxAssistantMessage("Scout done.");
		};

		faux.setResponses(Array.from({ length: 4 }, () => router));

		const { session } = await createTestParentSession({
			cwd,
			agentDir,
			runtime,
			model: faux.getModel(),
			extensions: [parentBgExt, createSubagentsExtension({ agentDir })],
		});

		try {
			await session.prompt("Run scout read-only check");
			assert.equal(bgRunCalls, 0, "Read-only scout must never execute bridged bg_run");
			assert.ok(!scoutSawTools.includes("bg_run"), `scout must not see bg_run, saw: ${scoutSawTools.join(", ")}`);
			assert.ok(!scoutSawTools.includes("bg_job"), `scout must not see bg_job, saw: ${scoutSawTools.join(", ")}`);
		} finally {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => undefined);
			session.dispose();
		}
	});
});
