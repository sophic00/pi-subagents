import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import {
	getMarkdownTheme,
	type ExtensionContext,
	type MessageRenderOptions,
	type Theme,
	type ToolDefinition,
	type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { Container, Key, Markdown, matchesKey, Text, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import type { SubagentInput, SubagentOpsInput, SubagentCoordinator } from "./coordinator.ts";
import { formatCost, formatDuration, formatTokens } from "./output.ts";
import type { SubagentBatchSummary, SubagentRun, SubagentToolDetails } from "./types.ts";

type ToolRenderContext<TState = any, TArgs = any> = Parameters<
	NonNullable<ToolDefinition<any, any, TState>["renderCall"]>
>[2] & { args: TArgs };

function statusGlyph(status: SubagentToolDetails["status"] | SubagentRun["state"]["status"], theme: Theme): string {
	switch (status) {
		case "completed":
			return theme.fg("success", "●");
		case "failed":
		case "aborted":
			return theme.fg("error", "●");
		case "waiting_parent":
			return theme.fg("warning", "◆");
		case "waiting_children":
		case "queued":
			return theme.fg("muted", "○");
		case "detached":
		case "running":
		default:
			return theme.fg("accent", "●");
	}
}

function summarizeHeader(args: SubagentInput, details?: SubagentToolDetails): string {
	const agent = details?.agent ?? args.agent ?? "subagent";
	const ctxMode = details?.context ?? args.context ?? "fresh";
	const model = details?.model ?? args.model;
	const meta = model ? `${ctxMode} · ${model}` : ctxMode;
	const label = details?.label ?? args.label ?? (args.task ? args.task.split("\n")[0].slice(0, 48) : "");
	return `${agent} [${meta}]${label ? ` — ${label}` : ""}`;
}

export function renderSubagentCall(
	args: SubagentInput,
	theme: Theme,
	context: ToolRenderContext<any, SubagentInput>,
): Component {
	const details = (context.state as { lastDetails?: SubagentToolDetails } | undefined)?.lastDetails;
	const glyph = statusGlyph(details?.status ?? "running", theme);
	const header = summarizeHeader(args, details);
	const line = `${glyph} ${theme.fg("toolTitle", theme.bold(header))}`;
	return new Text(line, 0, 0);
}

export function renderSubagentResult(
	result: AgentToolResult<SubagentToolDetails>,
	options: ToolRenderResultOptions,
	theme: Theme,
	context: ToolRenderContext<any, SubagentInput>,
): Component {
	const details = result.details;
	if (!details) {
		const txt = result.content.find((c) => c.type === "text")?.text ?? "";
		return new Text(txt, 0, 0);
	}

	if (context.state && typeof context.state === "object") {
		(context.state as { lastDetails?: SubagentToolDetails }).lastDetails = details;
	}

	const glyph = statusGlyph(details.status, theme);
	const header = summarizeHeader(context.args, details);
	const stats: string[] = [];
	if (details.toolCount > 0) stats.push(`${details.toolCount} tools`);
	if (details.durationMs > 0) stats.push(formatDuration(details.durationMs));
	if (details.usage.totalTokens > 0) stats.push(`${formatTokens(details.usage.totalTokens)} tok`);
	if (details.usage.cost.total > 0) stats.push(formatCost(details.usage.cost.total));
	const statsSuffix = stats.length > 0 ? theme.fg("muted", ` (${stats.join(" · ")})`) : "";

	if (!options.expanded) {
		const lines = [`${glyph} ${theme.fg("toolTitle", header)}${statsSuffix}`];
		if (options.isPartial && details.recentSteps && details.recentSteps.length > 0) {
			const last = details.recentSteps[details.recentSteps.length - 1];
			lines.push(theme.fg("dim", `  ↳ ${last.summary}`));
		} else if (details.status === "detached") {
			lines.push(theme.fg("muted", `  ↳ ${details.id} running in background`));
		} else if (details.workspace) {
			lines.push(
				theme.fg(
					"muted",
					`  ↳ ${details.workspace.vcs}: ${details.workspace.changedFiles.length} changed (${details.workspace.workspacePath})`,
				),
			);
		}
		return new Text(lines.join("\n"), 0, 0);
	}

	// Expanded view
	const container = new Container();
	container.addChild(new Text(`${glyph} ${theme.fg("toolTitle", theme.bold(header))}${statsSuffix}`, 0, 0));

	const metaParts = [`id: ${details.id}`, `status: ${details.status}`, `turns: ${details.turns}`];
	const totalInput = details.usage.input + details.usage.cacheRead;
	if (totalInput > 0) {
		const cachePct = Math.round((details.usage.cacheRead / totalInput) * 100);
		metaParts.push(`cache: ${cachePct}%`);
	}
	container.addChild(new Text(theme.fg("muted", metaParts.join(" · ")), 0, 0));

	if (details.recentSteps && details.recentSteps.length > 0) {
		const stepLines = details.recentSteps.map((s) =>
			theme.fg(s.isError ? "error" : "dim", `  • ${s.summary}`),
		);
		container.addChild(new Text(stepLines.join("\n"), 0, 0));
	}

	if (details.workspace) {
		container.addChild(
			new Text(
				theme.fg(
					"accent",
					`Workspace (${details.workspace.vcs} @ ${details.workspace.revision}): ${details.workspace.workspacePath}\n${details.workspace.diffStat}`,
				),
				0,
				0,
			),
		);
	}

	const txt = result.content.find((c) => c.type === "text")?.text?.trim();
	if (txt) {
		container.addChild(new Markdown(txt, 0, 0, getMarkdownTheme()));
	}
	return container;
}

export function renderSubagentOpsCall(args: SubagentOpsInput, theme: Theme): Component {
	const target = args.id ? ` ${args.id}` : "";
	return new Text(theme.fg("toolTitle", `subagent_ops ${args.action}${target}`), 0, 0);
}

export function renderSubagentOpsResult(
	result: AgentToolResult<unknown>,
	_options: ToolRenderResultOptions,
	theme: Theme,
): Component {
	const txt = result.content.find((c) => c.type === "text")?.text ?? "";
	return new Text(theme.fg(result.isError ? "error" : "text", txt), 0, 0);
}

export function renderSubagentBatchMessage(
	message: { content: string | unknown; details?: unknown },
	options: MessageRenderOptions,
	theme: Theme,
): Component {
	const summary = message.details as SubagentBatchSummary | undefined;
	if (!summary || !Array.isArray(summary.entries) || summary.entries.length === 0) {
		const raw = typeof message.content === "string" ? message.content : "";
		return new Text(raw, 0, 0);
	}

	if (!options.expanded) {
		const lines = summary.entries.map((entry) => {
			const glyph = statusGlyph(entry.status, theme);
			const dur = formatDuration(entry.durationMs);
			const tok = formatTokens(entry.usage.totalTokens);
			const cost = formatCost(entry.usage.cost.total);
			const label = entry.label ? ` — ${entry.label}` : "";
			return `${glyph} ${theme.fg("accent", entry.id)} ${entry.agent}${label} (${entry.status} · ${dur} · ${tok} · ${cost})`;
		});
		return new Text(lines.join("\n"), 0, 0);
	}

	const container = new Container();
	for (const entry of summary.entries) {
		const glyph = statusGlyph(entry.status, theme);
		container.addChild(
			new Text(
				`${glyph} ${theme.bold(entry.id)} (${entry.agent}) — ${entry.status} (${formatDuration(entry.durationMs)})`,
				0,
				0,
			),
		);
		if (entry.output) {
			container.addChild(new Markdown(entry.output, 0, 0, getMarkdownTheme()));
		}
	}
	return container;
}

export function renderSubagentQuestionMessage(
	message: { content: string | unknown; details?: unknown },
	_options: MessageRenderOptions,
	theme: Theme,
): Component {
	const details = message.details as
		| { id: string; questionId: string; agent: string; reason: string; question: string }
		| undefined;
	if (!details) {
		const raw = typeof message.content === "string" ? message.content : "";
		return new Text(raw, 0, 0);
	}
	const text = `${theme.fg("warning", "◆")} ${theme.bold(`${details.id} (${details.agent})`)} asks [${details.reason}]:\n${details.question}\n${theme.fg("muted", `Reply via subagent_ops({ action: "reply", id: "${details.id}", questionId: "${details.questionId}", message: "..." })`)}`;
	return new Text(text, 0, 0);
}

/**
 * Auto-hiding belowEditor widget: shown ONLY when >=1 background/detached run is active.
 */
export function updateBackgroundWidget(coordinator: SubagentCoordinator, ctx: ExtensionContext): void {
	if (!ctx.hasUI) return;
	const active = coordinator.getActiveBackgroundRuns();
	if (active.length === 0) {
		ctx.ui.setWidget("subagents", undefined);
		return;
	}

	const theme = ctx.ui.theme;
	const lines = active.slice(0, 4).map((run) => {
		const glyph = statusGlyph(run.state.status, theme);
		const step = "activeTool" in run.state && run.state.activeTool ? ` · ${run.state.activeTool}` : "";
		const startedAt = "startedAt" in run.state && run.state.startedAt ? run.state.startedAt : Date.now();
		const elapsed = formatDuration(Date.now() - startedAt);
		return `${glyph} ${run.id} ${run.agent}${run.label ? ` (${run.label})` : ""} [${run.state.status}${step} · ${elapsed}]`;
	});
	if (active.length > 4) {
		lines.push(theme.fg("muted", `  +${active.length - 4} more background runs (/subagents)`));
	}
	ctx.ui.setWidget("subagents", lines, { placement: "belowEditor" });
}

export async function openSubagentsInspector(
	coordinator: SubagentCoordinator,
	ctx: ExtensionContext,
): Promise<void> {
	if (!ctx.hasUI || ctx.mode !== "tui") {
		const runs = coordinator.listRuns();
		const text = runs.length === 0
			? "No subagent runs in this session."
			: runs.map((r) => `${r.id} ${r.agent} [${r.state.status}]`).join("\n");
		ctx.ui.notify(text, "info");
		return;
	}

	let selectedIndex = 0;
	let detailText: string | undefined;

	await ctx.ui.custom<void>(
		(tui, theme, _keybindings, done) => {
			const component: Component & { dispose?(): void } = {
				render(width: number): string[] {
					const runs = coordinator.listRuns();
					if (selectedIndex >= runs.length) selectedIndex = Math.max(0, runs.length - 1);
					const lines: string[] = [];
					lines.push(truncateToWidth(theme.bold("Subagents Inspector"), width));
					lines.push(
						truncateToWidth(
							theme.fg("muted", "↑/↓ j/k navigate · Enter tail · s steer · r reply · x stop · d diff · c cleanup · q/Esc close"),
							width,
						),
					);
					lines.push("");

					if (runs.length === 0) {
						lines.push(theme.fg("muted", "(No subagent runs in this session)"));
					} else {
						for (let i = 0; i < runs.length; i++) {
							const run = runs[i];
							const prefix = i === selectedIndex ? theme.fg("accent", "> ") : "  ";
							const glyph = statusGlyph(run.state.status, theme);
							const wsTag = run.workspaceHandoff ? ` [${run.workspaceHandoff.vcs}:${run.workspaceHandoff.changedFiles.length}]` : "";
							const qTag = run.state.status === "waiting_parent" ? " [NEEDS REPLY]" : "";
							const row = `${prefix}${glyph} ${run.id} ${run.agent} [${run.state.status}] ${formatTokens(run.usage.totalTokens)} ${formatCost(run.usage.cost.total)}${wsTag}${qTag}`;
							lines.push(truncateToWidth(row, width));
						}
					}

					if (detailText) {
						lines.push("");
						lines.push(theme.fg("accent", "─".repeat(Math.min(40, width))));
						for (const dl of detailText.split("\n").slice(-14)) {
							lines.push(truncateToWidth(dl, width));
						}
					}
					return lines;
				},
				invalidate() {},
				handleInput(data: string) {
					const runs = coordinator.listRuns();
					const current = runs[selectedIndex];

					if (matchesKey(data, Key.escape) || data === "q") {
						done();
						return;
					}
					if (matchesKey(data, Key.up) || data === "k") {
						if (runs.length > 0) {
							selectedIndex = (selectedIndex - 1 + runs.length) % runs.length;
							detailText = undefined;
							tui.requestRender();
						}
						return;
					}
					if (matchesKey(data, Key.down) || data === "j") {
						if (runs.length > 0) {
							selectedIndex = (selectedIndex + 1) % runs.length;
							detailText = undefined;
							tui.requestRender();
						}
						return;
					}
					if (!current) return;

					if (matchesKey(data, Key.enter)) {
						detailText = coordinator.readRunTail(current.id, 40) ?? "(no output yet)";
						tui.requestRender();
						return;
					}
					if (data === "x" || data === "K") {
						void coordinator.stopRun(current.id).then(() => tui.requestRender());
						return;
					}
					if (data === "d") {
						void coordinator.inspectRunDiff(current.id).then((diff) => {
							detailText = diff ?? "(no isolated workspace)";
							tui.requestRender();
						});
						return;
					}
					if (data === "c") {
						void coordinator.cleanupRunWorkspace(current.id).then((res) => {
							detailText = res.message;
							tui.requestRender();
						});
						return;
					}
					if (data === "s") {
						void ctx.ui.input(`Steer ${current.id} (${current.agent})`, "Steering instruction...").then((text) => {
							if (!text) return;
							if ("session" in current.state) {
								void current.state.session.steer(text).then(() => {
									detailText = `Steered ${current.id}.`;
									tui.requestRender();
								});
							}
						});
						return;
					}
					if (data === "r" && current.state.status === "waiting_parent") {
						const resolve = current.state.resolve;
						void ctx.ui.input(`Reply to ${current.id}: ${current.state.question}`).then((text) => {
							if (text !== undefined) {
								resolve(text);
								detailText = `Replied to ${current.id}.`;
								tui.requestRender();
							}
						});
					}
				},
			};
			return component;
		},
		{ overlay: true },
	);
}
