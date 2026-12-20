import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
	discoverAgents,
	formatSubagentsCatalog,
	parseAgentMarkdown,
	resolveAgent,
} from "../src/agents.ts";
import { loadSubagentsConfig, parseModelSpec, resolveChildModel } from "../src/config.ts";
import { truncateAndSpillOutput } from "../src/output.ts";
import { cleanupTempDir, createFauxRuntime, makeTempDir } from "./helpers.ts";

const tempDirs: string[] = [];
afterEach(() => {
	while (tempDirs.length > 0) cleanupTempDir(tempDirs.pop()!);
});

describe("agents & config", () => {
	it("parses new and legacy frontmatter keys, aliases, CSV tools, and mcp:<server>", () => {
		const md = `---
name: legacy-general
description: Legacy general agent
aliases: delegate, gen
tools: read, grep, bash, contact_supervisor, subagent_supervisor, bg_wait, subagent, mcp:exa
defaultContext: fork
inheritProjectContext: true
inheritSkills: false
tier: fast
maxTurns: 18
maxOutputBytes: 4096
---
Follow strict instructions.`;

		const parsed = parseAgentMarkdown(md, "user", "/tmp/legacy-general.md");
		assert.ok(parsed);
		assert.equal(parsed.name, "legacy-general");
		assert.deepEqual(parsed.aliases, ["delegate", "gen"]);
		assert.equal(parsed.context, "fork");
		assert.equal(parsed.contextFiles, "all");
		assert.equal(parsed.skills, "none");
		assert.deepEqual(parsed.mcp, ["exa"]);
		assert.equal(parsed.hasContactSupervisor, true);
		assert.equal(parsed.allowNestedSubagents, true);
		assert.equal(parsed.tier, "fast");
		assert.equal(parsed.maxTurns, 18);
		assert.equal(parsed.maxOutputBytes, 4096);
		assert.ok(Array.isArray(parsed.tools) && parsed.tools.includes("subagent_ops"));
		assert.ok(Array.isArray(parsed.tools) && !parsed.tools.includes("subagent_supervisor"));
		assert.ok(Array.isArray(parsed.tools) && !parsed.tools.includes("bg_wait"));
		assert.ok(Array.isArray(parsed.tools) && !parsed.tools.includes("contact_supervisor"));
		assert.ok(Array.isArray(parsed.tools) && !parsed.tools.includes("mcp:exa"));
		assert.equal(parsed.systemPrompt, "Follow strict instructions.");
	});

	it("discovers builtins, user agents, and trusted project overrides with deterministic catalog", () => {
		const root = makeTempDir();
		tempDirs.push(root);
		const agentDir = join(root, "agent");
		const cwd = join(root, "repo");
		mkdirSync(join(agentDir, "agents"), { recursive: true });
		mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });

		writeFileSync(
			join(agentDir, "agents", "scout.md"),
			`---
name: scout
description: User custom scout
tier: fast
tools: [read, grep]
---
Custom user scout.`,
		);

		writeFileSync(
			join(cwd, ".pi", "agents", "project-specialist.md"),
			`---
name: project-specialist
description: Project specialist
aliases: [proj]
context: fresh
---
Project rules.`,
		);

		const untrusted = discoverAgents({ cwd, agentDir, projectTrusted: false, disableBuiltins: false });
		assert.equal(resolveAgent(untrusted, "scout")?.description, "User custom scout");
		assert.equal(resolveAgent(untrusted, "project-specialist"), undefined);

		const trusted = discoverAgents({ cwd, agentDir, projectTrusted: true, disableBuiltins: false });
		assert.ok(resolveAgent(trusted, "proj")?.name === "project-specialist");
		assert.ok(resolveAgent(trusted, "reviewer"));

		const catalogA = formatSubagentsCatalog(trusted);
		const catalogB = formatSubagentsCatalog(trusted);
		assert.equal(catalogA, catalogB);
		assert.match(catalogA, /project-specialist/);
		assert.match(catalogA, /User custom scout/);
	});

	it("merges global and trusted project subagents.json and resolves tier -> model", async () => {
		const root = makeTempDir();
		tempDirs.push(root);
		const agentDir = join(root, "agent");
		const cwd = join(root, "repo");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(cwd, ".pi"), { recursive: true });

		writeFileSync(
			join(agentDir, "subagents.json"),
			JSON.stringify({
				maxConcurrency: 3,
				tiers: { fast: "faux/fast-model:low", deep: "faux/deep-model:high" },
			}),
		);
		writeFileSync(
			join(cwd, ".pi", "subagents.json"),
			JSON.stringify({
				maxConcurrency: 2,
				defaultMaxTurns: 15,
			}),
		);

		const cfgUntrusted = loadSubagentsConfig({ cwd, agentDir, projectTrusted: false });
		assert.equal(cfgUntrusted.maxConcurrency, 3);

		const cfgTrusted = loadSubagentsConfig({ cwd, agentDir, projectTrusted: true });
		assert.equal(cfgTrusted.maxConcurrency, 2);
		assert.equal(cfgTrusted.defaultMaxTurns, 15);
		assert.equal(cfgTrusted.tiers.fast, "faux/fast-model:low");

		const parsed = parseModelSpec("faux/fast-model:low");
		assert.deepEqual(parsed, { provider: "faux", modelId: "fast-model", thinkingLevel: "low" });

		const { runtime } = await createFauxRuntime({
			models: [{ id: "fast-model" }, { id: "deep-model" }],
		});
		const { ModelRegistry } = await import("@earendil-works/pi-coding-agent");
		const registry = new ModelRegistry(runtime);

		const resolved = resolveChildModel({
			agentTier: "fast",
			config: cfgTrusted,
			modelRegistry: registry,
			parentModel: registry.find("faux", "deep-model"),
			parentThinkingLevel: "medium",
		});
		assert.equal(resolved.model?.id, "fast-model");
		assert.equal(resolved.thinkingLevel, "low");

		const withThinking = resolveChildModel({
			callThinking: "xhigh",
			agentTier: "fast",
			config: cfgTrusted,
			modelRegistry: registry,
			parentModel: registry.find("faux", "deep-model"),
			parentThinkingLevel: "medium",
		});
		assert.equal(withThinking.model?.id, "fast-model");
		assert.equal(withThinking.thinkingLevel, "xhigh");

		const { runtime: quberRuntime } = await createFauxRuntime({
			provider: "quber",
			models: [{ id: "quber-fast" }, { id: "quber-standard" }, { id: "quber-deep" }],
		});
		const quberRegistry = new ModelRegistry(quberRuntime);
		const emptyCfg = loadSubagentsConfig({ cwd: root, agentDir: root, projectTrusted: false });
		assert.equal(emptyCfg.defaultTimeoutSec, 900);
		assert.equal(emptyCfg.defaultMaxTurns, 60);
		assert.equal(emptyCfg.maxSpawnsPerTree, 64);

		const autoFast = resolveChildModel({
			agentTier: "fast",
			config: emptyCfg,
			modelRegistry: quberRegistry,
			parentModel: quberRegistry.find("quber", "quber-deep"),
			parentThinkingLevel: "high",
		});
		assert.equal(autoFast.model?.id, "quber-fast");
		assert.equal(autoFast.thinkingLevel, "high");

		const builtins = discoverAgents({ cwd: root, agentDir: root, projectTrusted: false, disableBuiltins: false });
		for (const name of ["scout", "reviewer", "oracle"]) {
			const prof = resolveAgent(builtins, name);
			assert.ok(prof, `${name} should exist`);
			assert.ok(Array.isArray(prof.tools) && prof.tools.includes("codemode"), `${name} should include codemode`);
			assert.ok((prof.timeoutSec ?? 0) > 0, `${name} should set timeoutSec`);
		}
		assert.equal(parseAgentMarkdown("---\nname: slow\ntimeoutSec: 1200\n---\nWork", "user")?.timeoutSec, 1200);
	});

	it("truncates output above cap and atomically spills full text to output.md", () => {
		const dir = makeTempDir();
		tempDirs.push(dir);
		const big = "A".repeat(4000) + "\nMIDDLE\n" + "Z".repeat(4000);
		const res = truncateAndSpillOutput({
			text: big,
			maxBytes: 1024,
			runDir: dir,
			runId: "sa-9",
			transcriptFile: join(dir, "sa-9.jsonl"),
		});
		assert.equal(res.truncated, true);
		assert.ok(res.fullOutputPath);
		assert.equal(readFileSync(res.fullOutputPath!, "utf8"), big);
		assert.match(res.text, /omitted \d+ bytes/);
		assert.match(res.text, /Resume: id="sa-9"/);
	});
});
