import { join } from "node:path";
import {
	defineTool,
	getAgentDir,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { discoverAgents, formatSubagentsCatalog, hasProjectAgentsDir, type AgentRegistry } from "./agents.ts";
import { DEFAULT_CONFIG, loadSubagentsConfig } from "./config.ts";
import {
	SUBAGENT_OPS_TOOL_DESCRIPTION,
	SUBAGENT_TOOL_DESCRIPTION,
	SubagentCoordinator,
	SubagentOpsParams,
	SubagentParams,
} from "./coordinator.ts";
import {
	openSubagentsInspector,
	renderSubagentBatchMessage,
	renderSubagentCall,
	renderSubagentOpsCall,
	renderSubagentOpsResult,
	renderSubagentQuestionMessage,
	renderSubagentResult,
	updateBackgroundWidget,
} from "./render.ts";
import { clearResourceCaches } from "./resources.ts";
import type { SubagentsConfig, SubagentToolDetails } from "./types.ts";

export interface CreateSubagentsExtensionOptions {
	agentDir?: string;
	exposeCoordinator?: (coordinator: SubagentCoordinator) => void;
}

export function createSubagentsExtension(options: CreateSubagentsExtensionOptions = {}): ExtensionFactory {
	return (pi: ExtensionAPI) => {
		const agentDir = options.agentDir ?? getAgentDir();
		let config: SubagentsConfig = DEFAULT_CONFIG;
		let registry: AgentRegistry = discoverAgents({
			cwd: process.cwd(),
			agentDir,
			projectTrusted: false,
			disableBuiltins: false,
		});
		let frozenCatalog = formatSubagentsCatalog(registry);
		let latestCtx: ExtensionContext | undefined;
		let promptedUntrustedProjectAgents = false;
		let widgetTicker: ReturnType<typeof setInterval> | undefined;

		const stopWidgetTicker = () => {
			if (widgetTicker) {
				clearInterval(widgetTicker);
				widgetTicker = undefined;
			}
		};

		const syncBackgroundWidget = () => {
			if (!latestCtx) {
				stopWidgetTicker();
				return;
			}
			updateBackgroundWidget(coordinator, latestCtx);
			const hasActiveBg = latestCtx.hasUI && coordinator.getActiveBackgroundRuns().length > 0;
			if (hasActiveBg && !widgetTicker) {
				widgetTicker = setInterval(syncBackgroundWidget, 1000);
				widgetTicker.unref();
			} else if (!hasActiveBg) {
				stopWidgetTicker();
			}
		};

		const coordinator = new SubagentCoordinator({
			pi,
			agentDir,
			getConfig: () => config,
			getRegistry: () => registry,
			onStateChange: syncBackgroundWidget,
		});
		options.exposeCoordinator?.(coordinator);

		const refreshSessionSnapshot = async (ctx: ExtensionContext, reason?: string) => {
			latestCtx = ctx;
			if (reason === "reload") {
				clearResourceCaches();
			}
			let projectTrusted = ctx.isProjectTrusted();
			if (!projectTrusted && ctx.hasUI && !promptedUntrustedProjectAgents && hasProjectAgentsDir(ctx.cwd)) {
				promptedUntrustedProjectAgents = true;
				const allow = await ctx.ui.confirm(
					"Load project subagents?",
					`This project defines custom agents in ${join(ctx.cwd, ".pi", "agents")}. Load them for this session?`,
				);
				if (allow) {
					projectTrusted = true;
				}
			}

			config = loadSubagentsConfig({
				cwd: ctx.cwd,
				agentDir,
				projectTrusted,
			});
			registry = discoverAgents({
				cwd: ctx.cwd,
				agentDir,
				projectTrusted,
				disableBuiltins: config.disableBuiltins,
			});
			frozenCatalog = formatSubagentsCatalog(registry);
		};

		const makeSubagentOpsDefinition = (exposure: "deferred" | "model-only") =>
			defineTool({
				name: "subagent_ops",
				label: "Subagent Ops",
				description: SUBAGENT_OPS_TOOL_DESCRIPTION,
				exposure,
				parameters: SubagentOpsParams,
				execute: (_toolCallId, params) => coordinator.handleOpsTool(params, undefined),
				renderCall: (args, theme) => renderSubagentOpsCall(args, theme),
				renderResult: (result, opts, theme) => renderSubagentOpsResult(result, opts, theme),
			});

		pi.registerTool(
			defineTool<typeof SubagentParams, SubagentToolDetails>({
				name: "subagent",
				label: "Subagent",
				description: SUBAGENT_TOOL_DESCRIPTION,
				exposure: "model-only",
				parameters: SubagentParams,
				execute: (_toolCallId, params, signal, onUpdate, ctx) => {
					latestCtx = ctx;
					return coordinator.runSubagentTool(params, signal, onUpdate, ctx, undefined, 1);
				},
				renderCall: (args, theme, context) => renderSubagentCall(args, theme, context),
				renderResult: (result, opts, theme, context) => renderSubagentResult(result, opts, theme, context),
			}),
		);

		// Register deferred upfront (0 tokens when tool_search is active); promoted to model-only
		// once on session_start if tool_search is absent, so active tools never mutate mid-session.
		pi.registerTool(makeSubagentOpsDefinition("deferred"));

		pi.on("session_start", async (event, ctx) => {
			await refreshSessionSnapshot(ctx, event.reason);
			if (!pi.getActiveTools().includes("tool_search")) {
				pi.registerTool(makeSubagentOpsDefinition("model-only"));
			}
			syncBackgroundWidget();
		});

		pi.on("before_agent_start", (event) => {
			// Static turn-0 catalog: never changes mid-session (0% parent cache invalidation)
			event.systemPromptOptions.sections.subagents = frozenCatalog;
		});

		pi.on("ui_prompt_start", () => {
			coordinator.onUiPromptStart();
		});

		pi.on("ui_prompt_end", () => {
			coordinator.onUiPromptEnd();
		});

		pi.on("agent_before_settle", async (event, ctx) => {
			latestCtx = ctx;
			return coordinator.handleBeforeSettle("__root__", event, ctx);
		});

		pi.on("agent_settled", (event, ctx) => {
			latestCtx = ctx;
			if (event.aborted) {
				const activeBg = coordinator.getActiveBackgroundRuns();
				if (activeBg.length > 0 && ctx.hasUI) {
					ctx.ui.notify(
						`${activeBg.length} background subagent(s) still running (${activeBg.map((r) => r.id).join(", ")}). Use /subagents to inspect or stop.`,
						"info",
					);
				}
			}
			syncBackgroundWidget();
		});

		pi.on("session_shutdown", async () => {
			stopWidgetTicker();
			await coordinator.shutdown();
			if (latestCtx?.hasUI) {
				latestCtx.ui.setWidget("subagents", undefined);
			}
		});

		pi.registerMessageRenderer("subagent-results", (msg, opts, theme) =>
			renderSubagentBatchMessage(msg, opts, theme),
		);
		pi.registerMessageRenderer("subagent-question", (msg, opts, theme) =>
			renderSubagentQuestionMessage(msg, opts, theme),
		);

		pi.registerCommand("subagents", {
			description: "Open interactive subagents inspector",
			handler: async (_args, ctx) => {
				latestCtx = ctx;
				await openSubagentsInspector(coordinator, ctx);
			},
		});

		pi.registerCommand("subagent", {
			description: "Run a subagent directly: /subagent <agent> <prompt>",
			handler: async (args, ctx) => {
				latestCtx = ctx;
				const trimmed = args.trim();
				if (!trimmed) {
					ctx.ui.notify("Usage: /subagent <agent> <prompt>", "warning");
					return;
				}
				const spaceIdx = trimmed.search(/\s/);
				if (spaceIdx <= 0) {
					ctx.ui.notify("Usage: /subagent <agent> <prompt>", "warning");
					return;
				}
				const agentName = trimmed.slice(0, spaceIdx).trim();
				const task = trimmed.slice(spaceIdx + 1).trim();
				if (!task) {
					ctx.ui.notify("Usage: /subagent <agent> <prompt>", "warning");
					return;
				}

				const parentTools = (ctx as unknown as { tools?: readonly never[] }).tools ?? [];
				const toolCtx = { ...ctx, tools: parentTools, executeTool: async () => { throw new Error("Not in tool"); } };
				const res = await coordinator.runSubagentTool(
					{ agent: agentName, task, background: true },
					undefined,
					undefined,
					toolCtx as never,
					undefined,
					1,
				);
				const summary = res.content.find((c) => c.type === "text")?.text ?? "";
				if (ctx.hasUI) {
					ctx.ui.notify(summary, res.isError ? "error" : "info");
				}
			},
		});

		// Use alt+h (detacH) rather than alt+b, which conflicts with built-in tui.editor.cursorWordLeft
		pi.registerShortcut("alt+h", {
			description: "Detach active foreground subagent(s) into background",
			handler: (ctx) => {
				latestCtx = ctx;
				const detached = coordinator.detachActiveForeground();
				if (detached.length > 0 && ctx.hasUI) {
					ctx.ui.notify(`Detached to background: ${detached.join(", ")}`, "info");
					syncBackgroundWidget();
				}
			},
		});
	};
}

export default createSubagentsExtension();
