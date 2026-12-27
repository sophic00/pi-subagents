import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import {
	getMarkdownTheme,
	type ExtensionContext,
	type MessageRenderOptions,
	type Theme,
	type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { Container, Key, Markdown, matchesKey, Text, truncateToWidth, type Component } from "@earendil-works/pi-tui";
import type { SubagentCoordinator } from "./coordinator.ts";
import { formatCost, formatTokens } from "./output.ts";
import { formatPostTargetLabel } from "./swarm-store.ts";
import type {
	SwarmManager,
	SwarmMemberStatus,
	SwarmNoticeDetails,
	SwarmStatusSnapshot,
	SwarmToolInput,
} from "./swarm.ts";

function memberGlyph(status: SwarmMemberStatus, theme: Theme): string {
	switch (status) {
		case "working":
			return theme.fg("accent", "●");
		case "queued":
			return theme.fg("muted", "○");
		case "waiting":
			return theme.fg("success", "◐");
		case "killed":
			return theme.fg("error", "×");
	}
}

function singleLine(value: unknown, maxLen?: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const first = value.trim().split(/\r?\n/)[0].replace(/\s+/g, " ").trim();
	if (!first) return undefined;
	if (maxLen && first.length > maxLen) return `${first.slice(0, maxLen - 1)}…`;
	return first;
}

export function renderSwarmCall(args: SwarmToolInput, theme: Theme): Component {
	const action = singleLine(args?.action) ?? "...";
	const parts: string[] = [];
	if (args?.name) parts.push(args.name);
	if (args?.title) parts.push(`"${singleLine(args.title, 36)}"`);
	if (args?.to) parts.push(`-> ${Array.isArray(args.to) ? args.to.join(",") : args.to}`);
	if (args?.workspace) parts.push(`[${args.workspace}]`);
	const briefOrMsg = singleLine(args?.brief ?? args?.message, 44);
	if (briefOrMsg) parts.push(`— ${briefOrMsg}`);
	const detail = parts.length > 0 ? ` ${theme.fg("toolTitle", parts.join(" "))}` : "";
	return new Text(`${theme.fg("toolTitle", theme.bold(`swarm ${action}`))}${detail}`, 0, 0);
}

export function renderSwarmResult(
	result: AgentToolResult<unknown>,
	options: ToolRenderResultOptions,
	theme: Theme,
): Component {
	const txt = result.content.find((c) => c.type === "text")?.text?.trim() ?? "";
	if (result.isError || !options.expanded) {
		const summary = singleLine(txt, 140) ?? txt;
		return new Text(theme.fg(result.isError ? "error" : "text", summary), 0, 0);
	}
	return new Text(txt, 0, 0);
}

export function renderSwarmUpdateMessage(
	message: { content: string | unknown; details?: unknown },
	options: MessageRenderOptions,
	theme: Theme,
): Component {
	const details = message.details as SwarmNoticeDetails | undefined;
	if (!details) {
		const raw = typeof message.content === "string" ? message.content : "";
		return new Text(raw, 0, 0);
	}

	const header = `${theme.fg("accent", "◆")} ${theme.bold(`swarm ${details.swarmId}`)} (${details.title}) — ${details.reason} · ${formatTokens(details.totalTokens)} · ${formatCost(details.totalCost)}`;

	if (!options.expanded) {
		const lines = [header];
		if (details.budgetNote) {
			lines.push(theme.fg("warning", `  ! ${details.budgetNote}`));
		}
		for (const post of details.posts.slice(-3)) {
			const preview = singleLine(post.message, 84) ?? "";
			lines.push(theme.fg("dim", `  ↳ ${post.from} -> ${formatPostTargetLabel(post.to)}: ${preview}`));
		}
		return new Text(lines.join("\n"), 0, 0);
	}

	const container = new Container();
	container.addChild(new Text(header, 0, 0));
	if (details.budgetNote) {
		container.addChild(new Text(theme.fg("warning", details.budgetNote), 0, 0));
	}
	const rosterLines = details.members.map((m) => {
		const ws = m.workspace ? ` [${m.workspace.vcs}:${m.workspace.changedFiles.length}]` : "";
		return `  ${memberGlyph(m.status, theme)} ${m.name} [${m.status} · t${m.turns} · ${formatTokens(m.tokens)} · ${m.cost}]${ws}`;
	});
	if (rosterLines.length > 0) {
		container.addChild(new Text(rosterLines.join("\n"), 0, 0));
	}
	for (const post of details.posts) {
		container.addChild(
			new Text(
				theme.fg("accent", `\n[${post.seq}] ${post.from} -> ${formatPostTargetLabel(post.to)}`),
				0,
				0,
			),
		);
		container.addChild(new Markdown(post.message, 0, 0, getMarkdownTheme()));
	}
	return container;
}

export function updateSwarmWidget(swarmManager: SwarmManager, ctx: ExtensionContext): void {
	if (!ctx.hasUI) return;
	if (!swarmManager.hasActiveSwarm()) {
		ctx.ui.setWidget("swarm", undefined);
		return;
	}
	const snap = swarmManager.getStatusSnapshot(1);
	if (!snap) {
		ctx.ui.setWidget("swarm", undefined);
		return;
	}
	const theme = ctx.ui.theme;
	const summary = [
		`${snap.workingCount} working`,
		...(snap.queuedCount > 0 ? [`${snap.queuedCount} queued`] : []),
		`${snap.waitingCount} waiting`,
		`${snap.postsUsed}/${snap.maxPosts} posts`,
		formatTokens(snap.totalTokens),
		formatCost(snap.totalCost),
	].join(" · ");
	const lines = [
		`${theme.fg("accent", "◆")} ${theme.bold(snap.title)} (${snap.swarmId}) [${summary}]`,
	];
	const latest = snap.recentPosts[snap.recentPosts.length - 1];
	if (latest) {
		const preview = singleLine(latest.message, 78) ?? "";
		lines.push(theme.fg("dim", `  ↳ ${latest.from} -> ${formatPostTargetLabel(latest.to)}: ${preview}`));
	}
	ctx.ui.setWidget("swarm", lines, { placement: "belowEditor" });
}

export async function openSwarmInspector(
	swarmManager: SwarmManager,
	coordinator: SubagentCoordinator,
	ctx: ExtensionContext,
): Promise<void> {
	const initial = swarmManager.getStatusSnapshot(20);
	if (!ctx.hasUI || ctx.mode !== "tui") {
		if (!initial) {
			ctx.ui.notify("No swarm in this session.", "info");
			return;
		}
		const text = [
			`${initial.swarmId} "${initial.title}" [${initial.status}]`,
			...initial.members.map((m) => `- ${m.name} (${m.agent}) [${m.status}] t${m.turns}`),
		].join("\n");
		ctx.ui.notify(text, "info");
		return;
	}

	let view: "roster" | "board" = "roster";
	let selectedIndex = 0;
	let detailText: string | undefined;

	await ctx.ui.custom<void>(
		(tui, theme, _keybindings, done) => {
			const refreshTimer = setInterval(() => {
				if (swarmManager.hasActiveWork()) {
					tui.requestRender();
				}
			}, 1000);
			refreshTimer.unref();

			const component: Component & { dispose?(): void } = {
				render(width: number): string[] {
					const snap: SwarmStatusSnapshot | undefined = swarmManager.getStatusSnapshot(25);
					const lines: string[] = [];
					const title = snap
						? `Swarm Inspector — ${snap.title} (${snap.swarmId}) [${snap.status}]`
						: "Swarm Inspector";
					lines.push(truncateToWidth(theme.bold(title), width));
					lines.push(
						truncateToWidth(
							theme.fg(
								"muted",
								"Tab roster/board · ↑/↓ navigate · Enter tail · d diff · p post · x kill · X close · q/Esc exit",
							),
							width,
						),
					);
					lines.push("");

					if (!snap) {
						lines.push(theme.fg("muted", "(No swarm in this session)"));
						return lines;
					}

					lines.push(
						truncateToWidth(
							theme.fg(
								"muted",
								`Posts: ${snap.postsUsed}/${snap.maxPosts} · Turns: ${snap.turnsUsed}/${snap.maxTurns} · Tokens: ${formatTokens(snap.totalTokens)} · Cost: ${formatCost(snap.totalCost)}${snap.budgetPaused ? " · [BUDGET PAUSED]" : ""}`,
							),
							width,
						),
					);
					lines.push("");

					if (view === "roster") {
						if (selectedIndex >= snap.members.length) {
							selectedIndex = Math.max(0, snap.members.length - 1);
						}
						if (snap.members.length === 0) {
							lines.push(theme.fg("muted", "(No members yet)"));
						} else {
							for (let i = 0; i < snap.members.length; i++) {
								const m = snap.members[i];
								const prefix = i === selectedIndex ? theme.fg("accent", "> ") : "  ";
								const glyph = memberGlyph(m.status, theme);
								const toolTag = m.activeTool ? ` · ${m.activeTool}` : "";
								const wsTag = m.workspace
									? ` [${m.workspace.vcs}:${m.workspace.changedFiles.length}]`
									: m.workspaceMode === "isolated"
										? " [iso]"
										: "";
								const row = `${prefix}${glyph} ${m.name} (${m.agent}) [${m.status}${toolTag} · t${m.turns}] ${formatTokens(m.tokens)} ${formatCost(m.cost)}${wsTag}`;
								lines.push(truncateToWidth(row, width));
							}
						}
					} else {
						if (snap.recentPosts.length === 0) {
							lines.push(theme.fg("muted", "(No board posts yet)"));
						} else {
							for (const p of snap.recentPosts.slice(-14)) {
								const preview = singleLine(p.message, Math.max(20, width - 30)) ?? "";
								lines.push(
									truncateToWidth(
										`[${p.seq}] ${theme.fg("accent", p.from)} -> ${formatPostTargetLabel(p.to)}: ${preview}`,
										width,
									),
								);
							}
						}
					}

					if (detailText) {
						lines.push("");
						lines.push(theme.fg("accent", "─".repeat(Math.min(40, width))));
						for (const dl of detailText.split("\n").slice(-12)) {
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
					if (matchesKey(data, Key.escape) || data === "q") {
						clearInterval(refreshTimer);
						done();
						return;
					}
					if (matchesKey(data, Key.tab)) {
						view = view === "roster" ? "board" : "roster";
						detailText = undefined;
						tui.requestRender();
						return;
					}
					const snap = swarmManager.getStatusSnapshot(10);
					if (!snap) return;

					if (view === "roster" && (matchesKey(data, Key.up) || data === "k")) {
						if (snap.members.length > 0) {
							selectedIndex = (selectedIndex - 1 + snap.members.length) % snap.members.length;
							detailText = undefined;
							tui.requestRender();
						}
						return;
					}
					if (view === "roster" && (matchesKey(data, Key.down) || data === "j")) {
						if (snap.members.length > 0) {
							selectedIndex = (selectedIndex + 1) % snap.members.length;
							detailText = undefined;
							tui.requestRender();
						}
						return;
					}

					const current = snap.members[selectedIndex];
					if (matchesKey(data, Key.enter) && current) {
						detailText = coordinator.readRunTail(current.runId, 40) ?? "(no output yet)";
						tui.requestRender();
						return;
					}
					if (data === "d" && current) {
						void coordinator.inspectRunDiff(current.runId).then((diff) => {
							detailText = diff ?? "(no isolated workspace)";
							tui.requestRender();
						});
						return;
					}
					if (data === "p") {
						const defaultTarget = current && !current.killed ? current.name : "all";
						void ctx.ui
							.input(`Post to swarm (target: ${defaultTarget})`, "Message...")
							.then((text) => {
								if (!text) return;
								const to = defaultTarget === "all" ? "all" : [defaultTarget];
								void swarmManager.postFromUser(to, text, true).then((res) => {
									detailText = res.message;
									tui.requestRender();
								});
							});
						return;
					}
					if (data === "x" && current && !current.killed) {
						void swarmManager.killMember(current.name, "Killed from /swarm inspector").then((res) => {
							detailText = res.message;
							tui.requestRender();
						});
						return;
					}
					if (data === "X" && snap.status === "active") {
						void swarmManager.closeSwarm("Closed from /swarm inspector").then((res) => {
							detailText = res.message;
							tui.requestRender();
						});
					}
				},
			};
			return component;
		},
		{ overlay: true },
	);
}
