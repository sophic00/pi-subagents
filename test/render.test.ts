import assert from "node:assert/strict";
import { join } from "node:path";
import { before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";
import type { Usage } from "@earendil-works/pi-ai";
import {
	getPackageDir,
	initTheme,
	ToolExecutionComponent,
	type Theme,
	type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { emptyUsage } from "../src/output.ts";
import {
	renderSubagentCall,
	renderSubagentOpsCall,
	renderSubagentQuestionMessage,
	renderSubagentResult,
	updateBackgroundWidget,
} from "../src/render.ts";
import type { SubagentToolDetails } from "../src/types.ts";

let themeObj!: Theme;

const zeroUsage = emptyUsage();

const subagentDef: ToolRenderers = {
	renderCall: renderSubagentCall as ToolRenderers["renderCall"],
	renderResult: renderSubagentResult as ToolRenderers["renderResult"],
};

function createComp(args: unknown, toolCallId = "tc-1") {
	return new ToolExecutionComponent(
		"subagent",
		toolCallId,
		args,
		{},
		subagentDef,
		{ requestRender: () => {} } as never,
		process.cwd(),
	);
}

function renderLines(component: { render(width: number): readonly string[] }, width = 120): string[] {
	return component
		.render(width)
		.map((line) => stripVTControlCharacters(line).trimEnd())
		.filter((line) => line.trim().length > 0)
		.map((line) => line.trimStart());
}

function countOccurrences(lines: string[], needle: string): number {
	return lines.reduce((acc, line) => acc + (line.includes(needle) ? 1 : 0), 0);
}

describe("subagent tool rendering", () => {
	before(async () => {
		initTheme();
		const themeMod = await import(
			pathToFileURL(join(getPackageDir(), "dist/modes/interactive/theme/theme.js")).href
		);
		themeObj = themeMod.theme;
	});

	it("renders background spawn without duplicate header lines and identifies as subagent spawn", () => {
		const comp = createComp({
			agent: "reviewer",
			task: "Verify CLI and detection",
			context: "fresh" as const,
			background: true,
		});

		const details: SubagentToolDetails = {
			id: "sa-1",
			agent: "reviewer",
			context: "fresh",
			status: "queued",
			background: true,
			turns: 0,
			toolCount: 0,
			durationMs: 2,
			usage: zeroUsage,
		};
		comp.updateResult(
			{
				content: [{ type: "text", text: JSON.stringify({ id: "sa-1", agent: "reviewer", status: "queued", background: true }) }],
				details,
				isError: false,
			},
			false,
		);

		const lines = renderLines(comp);
		assert.deepEqual(lines, [
			"subagent spawn reviewer [fresh] — Verify CLI and detection",
			"○ sa-1 queued in background",
		]);
	});

	it("renders foreground lifecycle (pending -> partial -> completed -> expanded -> collapsed) cleanly", () => {
		const comp = createComp(
			{
				agent: "scout",
				task: "Trace auth middleware\nInclude details",
				context: "fresh" as const,
			},
			"tc-2",
		);

		let lines = renderLines(comp);
		assert.deepEqual(lines, ["subagent run scout [fresh] — Trace auth middleware"]);

		comp.updateResult(
			{
				content: [{ type: "text", text: "Running grep..." }],
				details: {
					id: "sa-2",
					agent: "scout",
					context: "fresh",
					model: "quber-fast",
					status: "running",
					turns: 2,
					toolCount: 2,
					durationMs: 1500,
					usage: zeroUsage,
					recentSteps: [{ toolName: "grep", summary: "grep /verifyToken/ in src/auth" }],
				},
				isError: false,
			},
			true,
		);
		lines = renderLines(comp);
		assert.equal(lines[0], "subagent run scout [fresh] — Trace auth middleware");
		assert.equal(lines[1], "● sa-2 running (quber-fast · 2 tools · 1.5s)");
		assert.equal(lines[2], "↳ grep /verifyToken/ in src/auth");
		assert.equal(countOccurrences(lines, "scout [fresh] — Trace auth middleware"), 1);

		const doneUsage: Usage = {
			input: 900,
			output: 100,
			cacheRead: 2700,
			cacheWrite: 0,
			totalTokens: 3700,
			cost: { input: 0.0001, output: 0.0002, cacheRead: 0.0001, cacheWrite: 0, total: 0.0004 },
		};
		comp.updateResult(
			{
				content: [{ type: "text", text: "Found token check in `src/auth.ts`." }],
				details: {
					id: "sa-2",
					agent: "scout",
					context: "fresh",
					model: "quber-fast",
					status: "completed",
					turns: 3,
					toolCount: 4,
					durationMs: 6200,
					usage: doneUsage,
					recentSteps: [{ toolName: "grep", summary: "grep /verifyToken/ in src/auth" }],
				},
				isError: false,
			},
			false,
		);
		lines = renderLines(comp);
		assert.deepEqual(lines, [
			"subagent run scout [fresh] — Trace auth middleware",
			"● sa-2 completed (quber-fast · 4 tools · 6.2s · 3.7k tok · $0.0004)",
		]);

		comp.setExpanded(true);
		lines = renderLines(comp);
		assert.equal(countOccurrences(lines, "scout [fresh] — Trace auth middleware"), 1);
		assert.ok(lines.some((l) => l.includes("● sa-2 completed (quber-fast · 4 tools · 6.2s · 3.7k tok · $0.0004)")));
		assert.ok(lines.some((l) => l.includes("agent: scout · turns: 3 · model: quber-fast · cache: 75%")));
		assert.ok(lines.some((l) => l.includes("Found token check in src/auth.ts.")));

		comp.setExpanded(false);
		lines = renderLines(comp);
		assert.deepEqual(lines, [
			"subagent run scout [fresh] — Trace auth middleware",
			"● sa-2 completed (quber-fast · 4 tools · 6.2s · 3.7k tok · $0.0004)",
		]);
	});

	it("handles detached, failed, and details-less validation errors cleanly", () => {
		const detachedComp = createComp({ agent: "general", task: "Refactor module" }, "tc-3");
		detachedComp.updateResult(
			{
				content: [{ type: "text", text: JSON.stringify({ id: "sa-3", status: "running", detached: true }) }],
				details: {
					id: "sa-3",
					agent: "general",
					context: "fresh",
					status: "detached",
					detached: true,
					turns: 1,
					toolCount: 2,
					durationMs: 3100,
					usage: zeroUsage,
				},
				isError: false,
			},
			false,
		);
		assert.deepEqual(renderLines(detachedComp), [
			"subagent run general [fresh] — Refactor module",
			"● sa-3 detached (running in background) (2 tools · 3.1s)",
		]);

		const failedComp = createComp({ agent: "reviewer", task: "Check build" }, "tc-4");
		failedComp.updateResult(
			{
				content: [{ type: "text", text: "Subagent sa-4 failed: Timed out after 300s" }],
				details: {
					id: "sa-4",
					agent: "reviewer",
					context: "fresh",
					status: "failed",
					turns: 1,
					toolCount: 1,
					durationMs: 2000,
					usage: zeroUsage,
					error: "Timed out after 300s",
				},
				isError: true,
			},
			false,
		);
		assert.deepEqual(renderLines(failedComp), [
			"subagent run reviewer [fresh] — Check build",
			"● sa-4 failed (1 tools · 2.0s)",
			"↳ Timed out after 300s",
		]);

		const errComp = createComp({ agent: "ghost", task: "Do work" }, "tc-5");
		errComp.updateResult(
			{
				content: [{ type: "text", text: 'Unknown agent "ghost".' }],
				details: undefined as never,
				isError: true,
			},
			false,
		);
		assert.deepEqual(renderLines(errComp), [
			"subagent run ghost [fresh] — Do work",
			'Unknown agent "ghost".',
		]);
	});

	it("renders resume/steer calls and omitted-agent/empty-streaming args cleanly", () => {
		const steerComp = createComp({ id: "sa-1", task: "Focus on edge cases" }, "tc-6");
		steerComp.updateResult(
			{
				content: [{ type: "text", text: "Steered running subagent sa-1." }],
				details: {
					id: "sa-1",
					agent: "reviewer",
					context: "fresh",
					status: "running",
					background: true,
					turns: 1,
					toolCount: 1,
					durationMs: 800,
					usage: zeroUsage,
				},
				isError: false,
			},
			false,
		);
		assert.deepEqual(renderLines(steerComp), [
			"subagent resume sa-1 — Focus on edge cases",
			"● sa-1 (reviewer) Steered running subagent sa-1.",
		]);

		assert.deepEqual(renderLines(createComp({}, "tc-7")), ["subagent run ..."]);
		assert.deepEqual(renderLines(createComp({ task: "Summarize README" }, "tc-8")), [
			"subagent run [fresh] — Summarize README",
		]);
		assert.deepEqual(renderLines(createComp({ agent: "reviewer", thinking: "low", task: "Fast check" }, "tc-9")), [
			"subagent run reviewer [fresh · thinking:low] — Fast check",
		]);

		const opsText = renderLines(renderSubagentOpsCall({ action: "wait", id: "sa-1" }, themeObj));
		assert.deepEqual(opsText, ["subagent_ops wait sa-1"]);

		const qLines = renderLines(
			renderSubagentQuestionMessage(
				{
					content: "",
					details: {
						id: "sa-1",
						questionId: "q-1",
						agent: "general",
						reason: "need_decision",
						question: "Ship now?",
					},
				},
				{ expanded: false, outputPad: 0, keyText: () => "", keyHint: () => "" },
				themeObj,
			),
		);
		assert.ok(qLines.some((l) => l.includes('subagent({ id: "sa-1", task: "..." })')));

		let widgetLines: string[] | undefined;
		const fakeCoordinator = {
			getActiveBackgroundRuns: () => [
				{
					id: "sa-7",
					agent: "general",
					label: "Run verifier",
					turns: 4,
					toolCount: 9,
					recentSteps: [{ toolName: "bash", summary: "bash go test ./..." }],
					progressNotes: ["Passed unit suite, starting browser walk"],
					usage: {
						input: 5000,
						output: 500,
						cacheRead: 10000,
						cacheWrite: 0,
						totalTokens: 15500,
						cost: { input: 0.01, output: 0.005, cacheRead: 0.001, cacheWrite: 0, total: 0.016 },
					},
					state: {
						status: "running" as const,
						turns: 4,
						activeTool: "bash",
						detached: false,
						startedAt: Date.now() - 12_000,
					},
				},
			],
		};
		const fakeCtx = {
			hasUI: true,
			ui: {
				theme: themeObj,
				setWidget: (_id: string, lines: string[] | undefined) => {
					widgetLines = lines;
				},
			},
		};
		updateBackgroundWidget(fakeCoordinator as never, fakeCtx as never);
		assert.ok(widgetLines && widgetLines.length === 2);
		const strippedWidget = widgetLines.map((l) => stripVTControlCharacters(l));
		assert.match(strippedWidget[0], /sa-7 general \(Run verifier\) \[running · bash · t4 · 15\.5k · \$0\.02 · /);
		assert.match(strippedWidget[1], /Passed unit suite, starting browser walk/);
	});

	it("exports clean HTML via pi ToolHtmlRenderer without duplicating headers", async () => {
		const { createToolHtmlRenderer } = await import(
			pathToFileURL(join(getPackageDir(), "dist/core/export-html/tool-renderer.js")).href
		);
		const htmlRenderer = createToolHtmlRenderer({
			getToolRenderers: (name: string) => (name === "subagent" ? subagentDef : undefined),
			theme: themeObj,
			cwd: process.cwd(),
		});
		const args = { agent: "reviewer", task: "Verify CLI and detection", background: true };
		const callHtml = stripVTControlCharacters(htmlRenderer.renderCall("tc-html", "subagent", args) ?? "");
		assert.ok(callHtml.includes("subagent spawn"));
		assert.ok(callHtml.includes("reviewer [fresh] — Verify CLI and detection"));

		const resHtml = htmlRenderer.renderResult(
			"tc-html",
			"subagent",
			[{ type: "text", text: '{"id":"sa-1","status":"queued"}' }],
			{
				id: "sa-1",
				agent: "reviewer",
				context: "fresh",
				status: "queued",
				background: true,
				turns: 0,
				toolCount: 0,
				durationMs: 0,
				usage: zeroUsage,
			} satisfies SubagentToolDetails,
			false,
		);
		assert.ok(resHtml?.collapsed?.includes("sa-1"));
		assert.ok(resHtml?.collapsed?.includes("queued in background"));
		assert.ok(!resHtml?.collapsed?.includes("Verify CLI and detection"));
		assert.ok(!resHtml?.expanded?.includes("Verify CLI and detection"));
	});
});
