import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
	createAgentSession,
	createCodemodeExtension,
	createMcpExtension,
	createToolSearchExtension,
	DefaultResourceLoader,
	getAgentDir,
	ModelRegistry,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type AgentSession,
	type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { parseModelSpec, resolveChildModel } from "./config.ts";
import type { SubagentCoordinator } from "./coordinator.ts";
import { createSubagentsExtension } from "./index.ts";
import { atomicWriteFile } from "./output.ts";
import { resolvePiSwarmTelemetryExtension } from "./telemetry.ts";
import type { SwarmNoticeDetails, SwarmStatusSnapshot, SwarmToolInput } from "./swarm.ts";
import type { SwarmManager } from "./swarm.ts";
import type { SwarmPostTarget, SwarmWorkspaceMode } from "./swarm-store.ts";

export const DEFAULT_PI_SWARM_MODEL = "opencode-go/deepseek-v4.1-flash:max";

export interface DaemonMeta {
	id: string;
	pid: number;
	cwd: string;
	title: string;
	goal?: string;
	defaultModel: string;
	socketPath: string;
	logPath?: string;
	eventsFile?: string;
	startedAt: number;
}

export interface BufferedCoordinatorNotice {
	noticeSeq: number;
	ts: number;
	notice: SwarmNoticeDetails;
	xml: string;
}

export interface RpcRequest {
	id?: string;
	method: string;
	params?: Record<string, unknown>;
}

export interface RpcResponse {
	id?: string;
	ok: boolean;
	result?: unknown;
	error?: string;
}

export interface StartSwarmDaemonOptions {
	id: string;
	cwd: string;
	socketPath: string;
	metaPath?: string;
	logPath?: string;
	title?: string;
	goal?: string;
	model?: string;
	maxPosts?: number;
	maxTurns?: number;
	agentDir?: string;
	projectTrusted?: boolean;
	enableMcp?: boolean;
	idleShutdownMs?: number;
	/** Optional overrides for hermetic tests */
	modelRuntime?: ModelRuntime;
	sessionManager?: SessionManager;
	extraExtensions?: ExtensionFactory[];
	onShutdown?: () => void;
}

export function getDefaultSwarmStateRoot(): string {
	const override = process.env.PI_SWARM_STATE_DIR?.trim();
	if (override) return resolve(override);
	return join(homedir(), ".cache", "pi-swarm", "instances");
}

export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		return code === "EPERM";
	}
}

export function listLiveDaemonMetas(stateRoot = getDefaultSwarmStateRoot()): DaemonMeta[] {
	if (!existsSync(stateRoot)) return [];
	const live: DaemonMeta[] = [];
	let entries: string[];
	try {
		entries = readdirSync(stateRoot);
	} catch {
		return [];
	}

	for (const entry of entries) {
		const dir = join(stateRoot, entry);
		const metaPath = join(dir, "meta.json");
		if (!existsSync(metaPath)) continue;
		try {
			const meta = JSON.parse(readFileSync(metaPath, "utf8")) as DaemonMeta;
			if (!meta || typeof meta.pid !== "number" || typeof meta.socketPath !== "string") continue;
			if (isProcessAlive(meta.pid) && existsSync(meta.socketPath)) {
				live.push(meta);
			} else {
				// Prune stale dead-PID instance directory
				rmSync(dir, { recursive: true, force: true });
			}
		} catch {
			// Skip malformed metadata
		}
	}
	return live.sort((a, b) => b.startedAt - a.startedAt);
}

interface WaiterEntry {
	afterSeq: number;
	resolve: (payload: {
		event: "notice" | "idle" | "closed" | "timeout";
		noticeSeq: number;
		notices?: BufferedCoordinatorNotice[];
		status?: SwarmStatusSnapshot;
	}) => void;
	timer: ReturnType<typeof setTimeout>;
}

export class SwarmDaemonServer {
	readonly id: string;
	readonly cwd: string;
	readonly socketPath: string;
	readonly metaPath?: string;
	readonly defaultModel: string;
	readonly coordinator: SubagentCoordinator;
	readonly swarmManager: SwarmManager;

	private readonly session: AgentSession;
	private readonly ownsModelRuntime: boolean;
	private readonly modelRuntime: ModelRuntime;
	private readonly server: Server;
	private readonly notices: BufferedCoordinatorNotice[] = [];
	private readonly waiters = new Set<WaiterEntry>();
	private readonly onShutdownFn?: () => void;

	private noticeSeq = 0;
	private lastAckedNoticeSeq = 0;
	private closed = false;
	private idleTimer?: ReturnType<typeof setTimeout>;
	private readonly idleShutdownMs: number;

	constructor(args: {
		id: string;
		cwd: string;
		socketPath: string;
		metaPath?: string;
		defaultModel: string;
		session: AgentSession;
		modelRuntime: ModelRuntime;
		ownsModelRuntime: boolean;
		coordinator: SubagentCoordinator;
		swarmManager: SwarmManager;
		server: Server;
		idleShutdownMs: number;
		onShutdown?: () => void;
	}) {
		this.id = args.id;
		this.cwd = args.cwd;
		this.socketPath = args.socketPath;
		this.metaPath = args.metaPath;
		this.defaultModel = args.defaultModel;
		this.session = args.session;
		this.modelRuntime = args.modelRuntime;
		this.ownsModelRuntime = args.ownsModelRuntime;
		this.coordinator = args.coordinator;
		this.swarmManager = args.swarmManager;
		this.server = args.server;
		this.idleShutdownMs = args.idleShutdownMs;
		this.onShutdownFn = args.onShutdown;

		this.swarmManager.onCoordinatorNotice((notice, xml) => {
			this.noticeSeq += 1;
			const entry: BufferedCoordinatorNotice = {
				noticeSeq: this.noticeSeq,
				ts: Date.now(),
				notice,
				xml,
			};
			this.notices.push(entry);
			if (this.notices.length > 100) this.notices.shift();
			this.wakeWaiters();
			this.touchActivity();
		});

		this.server.on("connection", (socket) => this.handleConnection(socket));
		this.touchActivity();
	}

	private touchActivity(): void {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = undefined;
		}
		if (this.closed || this.idleShutdownMs <= 0) return;
		this.idleTimer = setTimeout(() => {
			if (!this.swarmManager.hasActiveWork()) {
				void this.shutdown("Idle timeout");
			} else {
				this.touchActivity();
			}
		}, this.idleShutdownMs);
		this.idleTimer.unref?.();
	}

	private getUnreadNotices(afterSeq: number): BufferedCoordinatorNotice[] {
		return this.notices.filter((n) => n.noticeSeq > afterSeq);
	}

	private wakeWaiters(forcedEvent?: "closed"): void {
		for (const waiter of [...this.waiters]) {
			if (forcedEvent === "closed") {
				clearTimeout(waiter.timer);
				this.waiters.delete(waiter);
				waiter.resolve({
					event: "closed",
					noticeSeq: this.noticeSeq,
					status: this.swarmManager.getStatusSnapshot(10),
				});
				continue;
			}
			const unread = this.getUnreadNotices(waiter.afterSeq);
			if (unread.length > 0) {
				clearTimeout(waiter.timer);
				this.waiters.delete(waiter);
				const latestSeq = unread[unread.length - 1].noticeSeq;
				if (latestSeq > this.lastAckedNoticeSeq) {
					this.lastAckedNoticeSeq = latestSeq;
				}
				waiter.resolve({
					event: "notice",
					noticeSeq: latestSeq,
					notices: unread,
					status: this.swarmManager.getStatusSnapshot(10),
				});
			}
		}
	}

	private createHostToolContext() {
		return this.session.extensionRunner.createToolContext(`pi-swarm-${Date.now()}`, undefined);
	}

	private handleConnection(socket: Socket): void {
		this.touchActivity();
		let buffer = "";
		let closed = false;
		const cleanupWaiters: Array<() => void> = [];

		socket.on("close", () => {
			closed = true;
			for (const fn of cleanupWaiters.splice(0, cleanupWaiters.length)) fn();
		});
		socket.on("error", () => {
			closed = true;
			for (const fn of cleanupWaiters.splice(0, cleanupWaiters.length)) fn();
		});

		socket.on("data", (chunk) => {
			buffer += chunk.toString("utf8");
			let newlineIdx: number;
			while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
				const rawLine = buffer.slice(0, newlineIdx).trim();
				buffer = buffer.slice(newlineIdx + 1);
				if (!rawLine) continue;
				void this.dispatchLine(rawLine, socket, () => closed, cleanupWaiters);
			}
		});
	}

	private async dispatchLine(
		rawLine: string,
		socket: Socket,
		isSocketClosed: () => boolean,
		cleanupWaiters: Array<() => void>,
	): Promise<void> {
		let req: RpcRequest;
		try {
			req = JSON.parse(rawLine) as RpcRequest;
		} catch {
			if (!isSocketClosed()) {
				socket.write(`${JSON.stringify({ ok: false, error: "Invalid JSON request" })}\n`);
			}
			return;
		}

		this.touchActivity();
		let shouldExitAfterWrite = false;
		let response: RpcResponse;

		try {
			const res = await this.handleMethod(req.method, req.params ?? {}, cleanupWaiters);
			shouldExitAfterWrite = Boolean(res.exitAfterWrite);
			response = { id: req.id, ok: true, result: res.result };
		} catch (err) {
			response = {
				id: req.id,
				ok: false,
				error: err instanceof Error ? err.message : String(err),
			};
		}

		if (!isSocketClosed()) {
			socket.write(`${JSON.stringify(response)}\n`, () => {
				if (shouldExitAfterWrite) {
					setImmediate(() => {
						void this.shutdown("Closed by client");
					});
				}
			});
		} else if (shouldExitAfterWrite) {
			void this.shutdown("Closed by client");
		}
	}

	private async handleMethod(
		method: string,
		params: Record<string, unknown>,
		cleanupWaiters: Array<() => void>,
	): Promise<{ result: unknown; exitAfterWrite?: boolean }> {
		switch (method) {
			case "ping": {
				const snap = this.swarmManager.getStatusSnapshot(0);
				return {
					result: {
						id: this.id,
						pid: process.pid,
						cwd: this.cwd,
						defaultModel: this.defaultModel,
						title: snap?.title,
						swarmId: snap?.swarmId,
						eventsFile: snap?.eventsFile,
						noticeSeq: this.noticeSeq,
						active: this.swarmManager.hasActiveSwarm(),
						hasActiveWork: this.swarmManager.hasActiveWork(),
					},
				};
			}

			case "status": {
				const recent = typeof params.recentPosts === "number" ? params.recentPosts : 10;
				return {
					result: {
						id: this.id,
						pid: process.pid,
						cwd: this.cwd,
						defaultModel: this.defaultModel,
						noticeSeq: this.noticeSeq,
						lastAckedNoticeSeq: this.lastAckedNoticeSeq,
						snapshot: this.swarmManager.getStatusSnapshot(recent),
					},
				};
			}

			case "board": {
				const limit = typeof params.limit === "number" ? Math.min(50, Math.max(1, Math.floor(params.limit))) : 25;
				const snap = this.swarmManager.getStatusSnapshot(limit);
				return {
					result: {
						swarmId: snap?.swarmId,
						postsUsed: snap?.postsUsed ?? 0,
						maxPosts: snap?.maxPosts ?? 0,
						posts: snap?.recentPosts ?? [],
					},
				};
			}

			case "add": {
				const input: SwarmToolInput = {
					action: "add",
					name: typeof params.name === "string" ? params.name : undefined,
					agent: typeof params.agent === "string" ? params.agent : undefined,
					brief: typeof params.brief === "string" ? params.brief : undefined,
					workspace:
						params.workspace === "isolated" || params.workspace === "inherit"
							? (params.workspace as SwarmWorkspaceMode)
							: undefined,
					cwd: typeof params.cwd === "string" ? params.cwd : undefined,
					model: typeof params.model === "string" ? params.model : undefined,
					thinking: typeof params.thinking === "string" ? (params.thinking as ThinkingLevel) : undefined,
					maxTurns: typeof params.maxTurns === "number" ? params.maxTurns : undefined,
					timeoutSec: typeof params.timeoutSec === "number" ? params.timeoutSec : undefined,
					skills: Array.isArray(params.skills) ? params.skills.map(String) : undefined,
					mcp: Array.isArray(params.mcp) ? params.mcp.map(String) : undefined,
				};
				const res = await this.swarmManager.handleSwarmTool(input, this.createHostToolContext());
				const text = res.content.find((c) => c.type === "text")?.text ?? "";
				if (res.isError) throw new Error(text || "Failed to add swarm member");
				return { result: JSON.parse(text) };
			}

			case "post": {
				const to = params.to as SwarmPostTarget;
				const message = typeof params.message === "string" ? params.message : "";
				const wake = typeof params.wake === "boolean" ? params.wake : undefined;
				const input: SwarmToolInput = {
					action: "post",
					to: to === "all" || Array.isArray(to) ? to : undefined,
					message,
					wake,
				};
				const res = await this.swarmManager.handleSwarmTool(input, this.createHostToolContext());
				const text = res.content.find((c) => c.type === "text")?.text ?? "";
				if (res.isError) throw new Error(text || "Failed to post to swarm");
				return { result: JSON.parse(text) };
			}

			case "model": {
				const input: SwarmToolInput = {
					action: "model",
					name: typeof params.name === "string" ? params.name : undefined,
					model: typeof params.model === "string" ? params.model : undefined,
					thinking: typeof params.thinking === "string" ? (params.thinking as ThinkingLevel) : undefined,
				};
				const res = await this.swarmManager.handleSwarmTool(input, this.createHostToolContext());
				const text = res.content.find((c) => c.type === "text")?.text ?? "";
				if (res.isError) throw new Error(text || "Failed to switch member model");
				return { result: { message: text } };
			}

			case "diff": {
				const name = typeof params.name === "string" ? params.name.trim().toLowerCase() : "";
				if (!name) throw new Error("diff requires `name`.");
				const snap = this.swarmManager.getStatusSnapshot(0);
				const member = snap?.members.find((m) => m.name === name);
				if (!member) throw new Error(`Unknown swarm member "${name}".`);
				const diff = await this.coordinator.inspectRunDiff(member.runId);
				return {
					result: {
						name: member.name,
						runId: member.runId,
						cwd: member.cwd,
						workspace: member.workspace,
						diff: diff ?? "(no isolated workspace)",
					},
				};
			}

			case "tail": {
				const name = typeof params.name === "string" ? params.name.trim().toLowerCase() : "";
				if (!name) throw new Error("tail requires `name`.");
				const lines = typeof params.lines === "number" ? params.lines : 80;
				const snap = this.swarmManager.getStatusSnapshot(0);
				const member = snap?.members.find((m) => m.name === name);
				if (!member) throw new Error(`Unknown swarm member "${name}".`);
				const tail = this.coordinator.readRunTail(member.runId, lines);
				return {
					result: {
						name: member.name,
						runId: member.runId,
						status: member.status,
						tail: tail ?? "(no output yet)",
					},
				};
			}

			case "kill": {
				const input: SwarmToolInput = {
					action: "kill",
					name: typeof params.name === "string" ? params.name : undefined,
					reason: typeof params.reason === "string" ? params.reason : undefined,
					cleanupWorkspace: typeof params.cleanupWorkspace === "boolean" ? params.cleanupWorkspace : undefined,
				};
				const res = await this.swarmManager.handleSwarmTool(input, this.createHostToolContext());
				const text = res.content.find((c) => c.type === "text")?.text ?? "";
				if (res.isError) throw new Error(text || "Failed to kill swarm member");
				return { result: JSON.parse(text) };
			}

			case "wait": {
				const afterSeq =
					typeof params.after === "number" && Number.isFinite(params.after)
						? Math.floor(params.after)
						: this.lastAckedNoticeSeq;
				const timeoutSec =
					typeof params.timeoutSec === "number" && Number.isFinite(params.timeoutSec)
						? Math.min(3600, Math.max(1, Math.floor(params.timeoutSec)))
						: 600;

				const immediate = this.getUnreadNotices(afterSeq);
				if (immediate.length > 0) {
					const latestSeq = immediate[immediate.length - 1].noticeSeq;
					if (latestSeq > this.lastAckedNoticeSeq) this.lastAckedNoticeSeq = latestSeq;
					return {
						result: {
							event: "notice",
							noticeSeq: latestSeq,
							notices: immediate,
							status: this.swarmManager.getStatusSnapshot(10),
						},
					};
				}

				if (!this.swarmManager.hasActiveSwarm()) {
					return {
						result: {
							event: "closed",
							noticeSeq: this.noticeSeq,
							status: this.swarmManager.getStatusSnapshot(10),
						},
					};
				}

				if (!this.swarmManager.hasActiveWork()) {
					return {
						result: {
							event: "idle",
							noticeSeq: this.noticeSeq,
							status: this.swarmManager.getStatusSnapshot(10),
						},
					};
				}

				const payload = await new Promise<{
					event: "notice" | "idle" | "closed" | "timeout";
					noticeSeq: number;
					notices?: BufferedCoordinatorNotice[];
					status?: SwarmStatusSnapshot;
				}>((resolvePromise) => {
					const timer = setTimeout(() => {
						this.waiters.delete(entry);
						resolvePromise({
							event: "timeout",
							noticeSeq: this.noticeSeq,
							status: this.swarmManager.getStatusSnapshot(10),
						});
					}, timeoutSec * 1000);
					timer.unref?.();

					const entry: WaiterEntry = {
						afterSeq,
						resolve: resolvePromise,
						timer,
					};
					this.waiters.add(entry);
					cleanupWaiters.push(() => {
						clearTimeout(timer);
						this.waiters.delete(entry);
					});
				});

				return { result: payload };
			}

			case "close": {
				const input: SwarmToolInput = {
					action: "close",
					reason: typeof params.reason === "string" ? params.reason : "Closed via pi-swarm",
					cleanupWorkspace: typeof params.cleanupWorkspace === "boolean" ? params.cleanupWorkspace : undefined,
				};
				const res = await this.swarmManager.handleSwarmTool(input, this.createHostToolContext());
				const text = res.content.find((c) => c.type === "text")?.text ?? "";
				this.wakeWaiters("closed");
				if (res.isError) throw new Error(text || "Failed to close swarm");
				return { result: JSON.parse(text), exitAfterWrite: true };
			}

			default:
				throw new Error(`Unknown RPC method "${method}".`);
		}
	}

	async shutdown(reason = "Daemon shutdown"): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = undefined;
		}
		this.wakeWaiters("closed");

		await new Promise<void>((resolveClose) => {
			try {
				this.server.close(() => resolveClose());
			} catch {
				resolveClose();
			}
		});

		if (this.swarmManager.hasActiveSwarm()) {
			await this.swarmManager.closeSwarm(reason, false).catch(() => undefined);
		}
		await this.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }).catch(() => undefined);
		try {
			this.session.dispose();
		} catch {
			// Ignore
		}
		if (this.ownsModelRuntime) {
			await this.modelRuntime.dispose().catch(() => undefined);
		}
		try {
			if (existsSync(this.socketPath)) unlinkSync(this.socketPath);
		} catch {
			// Ignore
		}
		try {
			if (this.metaPath && existsSync(this.metaPath)) unlinkSync(this.metaPath);
		} catch {
			// Ignore
		}
		this.onShutdownFn?.();
	}
}

export async function startSwarmDaemon(options: StartSwarmDaemonOptions): Promise<SwarmDaemonServer> {
	const cwd = resolve(options.cwd);
	const agentDir = options.agentDir ?? getAgentDir();
	const projectTrusted = options.projectTrusted ?? true;
	const defaultModel = options.model?.trim() || DEFAULT_PI_SWARM_MODEL;
	const enableMcp = options.enableMcp ?? true;
	const telemetryExtensionPath = resolvePiSwarmTelemetryExtension(agentDir);
	const swarmChildExtensions = telemetryExtensionPath ? [telemetryExtensionPath] : [];

	const ownsModelRuntime = !options.modelRuntime;
	const modelRuntime =
		options.modelRuntime ??
		(await ModelRuntime.create({
			refreshOnCreate: false,
			...(options.agentDir
				? {
						authPath: join(agentDir, "auth.json"),
						modelsPath: join(agentDir, "models.json"),
					}
				: {}),
		}));

	try {
		const modelRegistry = new ModelRegistry(modelRuntime);
		const parsedDefault = parseModelSpec(defaultModel);
		if (!parsedDefault) {
			throw new Error(`Invalid default model spec "${defaultModel}".`);
		}
		const resolvedDefault = resolveChildModel({
			callModel: defaultModel,
			config: {
				defaultAgent: "general",
				disableBuiltins: false,
				maxConcurrency: 4,
				maxDepth: 2,
				maxSpawnsPerTree: 64,
				defaultMaxTurns: 60,
				defaultMaxOutputBytes: 12_288,
				childCacheRetention: "short",
				completionCoalesceMs: 250,
				defaultTimeoutSec: 900,
				tiers: {},
				bridgeParentTools: [],
				childExtensions: [],
				swarmMaxMembers: 8,
				swarmDefaultMaxPosts: 100,
				swarmDefaultMaxTurns: 80,
			},
			modelRegistry,
			parentModel: undefined,
			parentThinkingLevel: undefined,
		});
		if (resolvedDefault.unresolvedCallModel || !resolvedDefault.model) {
			throw new Error(
				`Default model "${defaultModel}" not found in Pi model registry. Check \`pi --list-models\`.`,
			);
		}

		// Snapshot host settings without writing back to disk, disabling paid cache warming
		let baseSettings: Record<string, unknown> = {};
		try {
			const loaded = SettingsManager.create(cwd, agentDir);
			baseSettings = {
				defaultProvider: loaded.getDefaultProvider(),
				defaultModel: loaded.getDefaultModel(),
				defaultThinkingLevel: loaded.getDefaultThinkingLevel(),
			};
		} catch {
			// Fall back to empty settings
		}
		const settingsManager = SettingsManager.inMemory(
			{
				...baseSettings,
				cacheWarming: "off",
			} as any,
			{ projectTrusted },
		);

		let coordinator!: SubagentCoordinator;
		let swarmManager!: SwarmManager;

		const extensionFactories: ExtensionFactory[] = [
			createSubagentsExtension({
				agentDir,
				extraChildExtensions: swarmChildExtensions,
				exposeCoordinator: (c) => {
					coordinator = c;
				},
				exposeSwarmManager: (s) => {
					swarmManager = s;
				},
			}),
			createCodemodeExtension(),
			createToolSearchExtension(),
			...(enableMcp ? [createMcpExtension()] : []),
			...(options.extraExtensions ?? []),
		];

		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			additionalExtensionPaths: telemetryExtensionPath ? [telemetryExtensionPath] : [],
			extensionFactories,
		});
		await resourceLoader.reload();

		const sessionManager = options.sessionManager ?? SessionManager.create(cwd);
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			modelRuntime,
			model: resolvedDefault.model,
			thinkingLevel: resolvedDefault.thinkingLevel,
			resourceLoader,
			settingsManager,
			sessionManager,
		});
		await session.bindExtensions({ mode: "print" });

		// Create the swarm upfront with defaultModel locked in for all workers
		const createToolCtx = session.extensionRunner.createToolContext("pi-swarm-create", undefined);
		const createRes = await swarmManager.handleSwarmTool(
			{
				action: "create",
				title: options.title?.trim() || `Swarm ${options.id}`,
				goal: options.goal?.trim() || undefined,
				model: defaultModel,
				maxPosts: options.maxPosts,
				maxTurns: options.maxTurns,
			},
			createToolCtx,
		);
		if (createRes.isError) {
			const msg = createRes.content.find((c) => c.type === "text")?.text ?? "Failed to initialize swarm";
			session.dispose();
			throw new Error(msg);
		}

		// Start Unix socket server
		const socketDir = resolve(options.socketPath, "..");
		mkdirSync(socketDir, { recursive: true });
		if (existsSync(options.socketPath)) {
			unlinkSync(options.socketPath);
		}

		const server = createServer();
		await new Promise<void>((resolveListen, rejectListen) => {
			server.once("error", rejectListen);
			server.listen(options.socketPath, () => {
				server.off("error", rejectListen);
				resolveListen();
			});
		});

		const snap = swarmManager.getStatusSnapshot(0);
		if (options.metaPath) {
			const meta: DaemonMeta = {
				id: options.id,
				pid: process.pid,
				cwd,
				title: snap?.title ?? options.title ?? `Swarm ${options.id}`,
				goal: snap?.goal,
				defaultModel,
				socketPath: options.socketPath,
				logPath: options.logPath,
				eventsFile: snap?.eventsFile,
				startedAt: Date.now(),
			};
			atomicWriteFile(options.metaPath, `${JSON.stringify(meta, null, 2)}\n`);
		}

		return new SwarmDaemonServer({
			id: options.id,
			cwd,
			socketPath: options.socketPath,
			metaPath: options.metaPath,
			defaultModel,
			session,
			modelRuntime,
			ownsModelRuntime,
			coordinator,
			swarmManager,
			server,
			idleShutdownMs: options.idleShutdownMs ?? 2 * 60 * 60 * 1000,
			onShutdown: options.onShutdown,
		});
	} catch (err) {
		if (ownsModelRuntime) {
			await modelRuntime.dispose().catch(() => undefined);
		}
		throw err;
	}
}
