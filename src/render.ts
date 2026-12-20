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
import { formatCost, formatDuration, formatTokens, getRunElapsedMs } from "./output.ts";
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

const BACKGROUND_STATUS_LABELS: Partial<Record<SubagentToolDetails["status"], string>> = {
	queued: "queued in background",
	running: "running in background",
	waiting_parent: "waiting for reply (background)",
	waiting_children: "waiting on children (background)",
};

function cleanSingleLine(value: unknown, maxLen?: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const firstLine = value.trim().split(/\r?\n/)[0].replace(/\s+/g, " ").trim();
	if (!firstLine) return undefined;
	if (maxLen && firstLine.length > maxLen) {
		return `${firstLine.slice(0, maxLen - 1)}…`;
	}
	return firstLine;
}

function setTextComponent(context: ToolRenderContext | undefined, content: string): Text {
	const text = context?.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
	text.setText(content);
	return text;
}

export function renderSubagentCall(
	args: SubagentInput,
	theme: Theme,
	context?: ToolRenderContext<any, SubagentInput>,
): Component {
	const id = cleanSingleLine(args?.id);
	const action = id ? "resume" : args?.background ? "spawn" : "run";
	const label = cleanSingleLine(args?.label) ?? cleanSingleLine(args?.task, 48);
	const agent = cleanSingleLine(args?.agent);
	const ctxMode = cleanSingleLine(args?.context);
	const model = cleanSingleLine(args?.model);
	const thinking = cleanSingleLine(args?.thinking);
	const modelTag = model ?? (thinking ? `thinking:${thinking}` : undefined);
	const labelSuffix = label ? ` — ${label}` : "";

	let detail: string;
	if (id) {
		const meta = [ctxMode, modelTag].filter(Boolean).join(" · ");
		detail = `${id}${agent ? ` (${agent})` : ""}${meta ? ` [${meta}]` : ""}${labelSuffix}`;
	} else if (!agent && !ctxMode && !modelTag && !label) {
		detail = "...";
	} else {
		const meta = [ctxMode ?? "fresh", modelTag].filter(Boolean).join(" · ");
		detail = `${agent ? `${agent} ` : ""}[${meta}]${labelSuffix}`;
	}

	const title = theme.fg("toolTitle", theme.bold(`subagent ${action}`));
	return setTextComponent(context, `${title} ${theme.fg("toolTitle", detail)}`);
}

export function renderSubagentResult(
	result: AgentToolResult<SubagentToolDetails>,
	options: ToolRenderResultOptions,
	theme: Theme,
	context?: ToolRenderContext<any, SubagentInput>,
): Component {
	const details = result.details;
	const txt = result.content.find((c) => c.type === "text")?.text?.trim() ?? "";
	if (!details) {
		return setTextComponent(context, theme.fg(result.isError ? "error" : "text", txt));
	}

	const glyph = statusGlyph(details.status, theme);
	const args = context?.args;
	const argId = cleanSingleLine(args?.id);
	const bgLabel = BACKGROUND_STATUS_LABELS[details.status];
	const isActiveStatus = bgLabel !== undefined;
	const isControlReply = !options.isPartial && isActiveStatus && Boolean(argId && txt && !txt.startsWith("{"));
	const agentSuffix = details.agent && (argId || !cleanSingleLine(args?.agent)) ? ` (${details.agent})` : "";
	const isErrorStatus = details.status === "failed" || details.status === "aborted";
	const prefix = `${glyph} ${theme.fg("accent", details.id)}${theme.fg("muted", agentSuffix)}`;

	let statusLine: string;
	if (isControlReply) {
		statusLine = `${prefix} ${theme.fg("toolTitle", txt)}`;
	} else {
		const bgActiveLabel = details.background && !options.isPartial ? bgLabel : undefined;
		const statusLabel =
			details.status === "detached" ? "detached (running in background)" : (bgActiveLabel ?? details.status);
		const stats: string[] = [];
		if (details.model && details.model !== cleanSingleLine(args?.model)) {
			stats.push(details.model);
		}
		if (!bgActiveLabel) {
			if (details.toolCount > 0) stats.push(`${details.toolCount} tools`);
			if (details.durationMs > 0) stats.push(formatDuration(details.durationMs));
			if (details.usage.totalTokens > 0) stats.push(`${formatTokens(details.usage.totalTokens)} tok`);
			if (details.usage.cost.total > 0) stats.push(formatCost(details.usage.cost.total));
		}
		const statsSuffix = stats.length > 0 ? theme.fg("muted", ` (${stats.join(" · ")})`) : "";
		const styledStatus = theme.fg(isErrorStatus ? "error" : "toolTitle", statusLabel);
		statusLine = `${prefix} ${styledStatus}${statsSuffix}`;
	}

	if (!options.expanded) {
		const lines = [statusLine];
		if (options.isPartial && details.recentSteps && details.recentSteps.length > 0) {
			const last = details.recentSteps[details.recentSteps.length - 1];
			lines.push(theme.fg("dim", `  ↳ ${last.summary}`));
		} else if (isErrorStatus && details.error) {
			const errLine = cleanSingleLine(details.error, 120);
			if (errLine) lines.push(theme.fg("error", `  ↳ ${errLine}`));
		} else if (details.workspace) {
			lines.push(
				theme.fg(
					"muted",
					`  ↳ ${details.workspace.vcs}: ${details.workspace.changedFiles.length} changed (${details.workspace.workspacePath})`,
				),
			);
		}
		return setTextComponent(context, lines.join("\n"));
	}

	// Expanded view
	const container = context?.lastComponent instanceof Container ? context.lastComponent : new Container();
	container.clear();
	container.addChild(new Text(statusLine, 0, 0));

	const metaParts: string[] = [];
	if (details.agent) metaParts.push(`agent: ${details.agent}`);
	metaParts.push(`turns: ${details.turns}`);
	if (details.model) metaParts.push(`model: ${details.model}`);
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

	if (txt && !isControlReply) {
		container.addChild(new Markdown(txt, 0, 0, getMarkdownTheme()));
	}
	return container;
}

export function renderSubagentOpsCall(args: SubagentOpsInput, theme: Theme): Component {
	const action = cleanSingleLine(args?.action) ?? "...";
	const id = cleanSingleLine(args?.id);
	const target = id ? ` ${theme.fg("toolTitle", id)}` : "";
	return new Text(`${theme.fg("toolTitle", theme.bold(`subagent_ops ${action}`))}${target}`, 0, 0);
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
	const text = `${theme.fg("warning", "◆")} ${theme.bold(`${details.id} (${details.agent})`)} asks [${details.reason}]:\n${details.question}\n${theme.fg("muted", `Reply via subagent({ id: "${details.id}", task: "..." }) or subagent_ops({ action: "reply", id: "${details.id}", questionId: "${details.questionId}", message: "..." })`)}`;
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
	const now = Date.now();
	const lines: string[] = [];
	for (const run of active.slice(0, 4)) {
		const glyph = statusGlyph(run.state.status, theme);
		const elapsed = formatDuration(getRunElapsedMs(run.state, now));
		const meta: string[] = [run.state.status];
		if ("activeTool" in run.state && run.state.activeTool) {
			meta.push(run.state.activeTool);
		} else {
			const lastStep = cleanSingleLine(run.recentSteps.at(-1)?.summary, 36);
			if (lastStep) meta.push(lastStep);
		}
		if (run.turns > 0) meta.push(`t${run.turns}`);
		if (run.usage.totalTokens > 0) meta.push(formatTokens(run.usage.totalTokens));
		if (run.usage.cost.total > 0) meta.push(formatCost(run.usage.cost.total));
		meta.push(elapsed);
		lines.push(`${glyph} ${run.id} ${run.agent}${run.label ? ` (${run.label})` : ""} [${meta.join(" · ")}]`);

		const lastNote = cleanSingleLine(run.progressNotes.at(-1), 88);
		if (lastNote) {
			lines.push(theme.fg("dim", `  ↳ ${lastNote}`));
		}
	}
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
			const refreshTimer = setInterval(() => {
				if (coordinator.getActiveBackgroundRuns().length > 0) {
					tui.requestRender();
				}
			}, 1000);
			refreshTimer.unref();

			const component: Component & { dispose?(): void } = {
				render(width: number): string[] {
					const runs = coordinator.listRuns();
					if (selectedIndex >= runs.length) selectedIndex = Math.max(0, runs.length - 1);
					const now = Date.now();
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
							const dur = formatDuration(getRunElapsedMs(run.state, now));
							const wsTag = run.workspaceHandoff ? ` [${run.workspaceHandoff.vcs}:${run.workspaceHandoff.changedFiles.length}]` : "";
							const qTag = run.state.status === "waiting_parent" ? " [NEEDS REPLY]" : "";
							const labelTag = run.label ? ` (${run.label})` : "";
							const row = `${prefix}${glyph} ${run.id} ${run.agent}${labelTag} [${run.state.status} · t${run.turns} · ${dur}] ${formatTokens(run.usage.totalTokens)} ${formatCost(run.usage.cost.total)}${wsTag}${qTag}`;
							lines.push(truncateToWidth(row, width));
						}
						const lastNote = cleanSingleLine(runs[selectedIndex]?.progressNotes.at(-1), width - 6);
						if (lastNote) {
							lines.push(truncateToWidth(theme.fg("dim", `  ↳ note: ${lastNote}`), width));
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
				dispose() {
					clearInterval(refreshTimer);
				},
				invalidate() {},
				handleInput(data: string) {
					const runs = coordinator.listRuns();
					const current = runs[selectedIndex];

					if (matchesKey(data, Key.escape) || data === "q") {
						clearInterval(refreshTimer);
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
