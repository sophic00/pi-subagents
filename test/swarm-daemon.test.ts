import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fauxAssistantMessage, fauxToolCall, type AssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { parseModelSpec } from "../src/config.ts";
import {
	DEFAULT_PI_SWARM_MODEL,
	listLiveDaemonMetas,
	startSwarmDaemon,
} from "../src/swarm-daemon.ts";
import { cleanupTempDir, createFauxRuntime, makeTempDir } from "./helpers.ts";

const tempDirs: string[] = [];
afterEach(() => {
	while (tempDirs.length > 0) cleanupTempDir(tempDirs.pop()!);
});

function sendRpc(socketPath: string, method: string, params: Record<string, unknown> = {}): Promise<any> {
	return new Promise((resolve, reject) => {
		const socket = createConnection(socketPath);
		let buf = "";
		socket.once("error", reject);
		socket.once("connect", () => {
			socket.write(`${JSON.stringify({ id: "t1", method, params })}\n`);
		});
		socket.on("data", (chunk) => {
			buf += chunk.toString("utf8");
			const nl = buf.indexOf("\n");
			if (nl === -1) return;
			const resp = JSON.parse(buf.slice(0, nl).trim());
			socket.end();
			if (resp.ok) resolve(resp.result);
			else reject(new Error(resp.error || "RPC error"));
		});
	});
}

function extractText(messages: readonly any[], roles: readonly string[]): string {
	return messages
		.filter((m) => roles.includes(m.role))
		.map((m) => {
			if (typeof m.content === "string") return m.content;
			if (Array.isArray(m.content)) {
				return m.content.map((b: any) => (b && typeof b.text === "string" ? b.text : JSON.stringify(b))).join("\n");
			}
			return JSON.stringify(m.content ?? "");
		})
		.join("\n");
}

describe("pi-swarm headless daemon & Unix socket RPC", () => {
	it("defaults to opencode-go/deepseek-v4.1-flash:max and overrides profile tiers (never quber)", async () => {
		assert.equal(DEFAULT_PI_SWARM_MODEL, "opencode-go/deepseek-v4.1-flash:max");
		assert.deepEqual(parseModelSpec(DEFAULT_PI_SWARM_MODEL), {
			provider: "opencode-go",
			modelId: "deepseek-v4.1-flash",
			thinkingLevel: "max",
		});

		const root = makeTempDir("pi-swarm-daemon-");
		tempDirs.push(root);
		const cwd = join(root, "repo");
		const agentDir = join(root, "agent");
		const stateDir = join(root, "state", "ps-test");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(stateDir, { recursive: true });

		// Fake telemetry extension proves both the daemon and spawned children load it.
		const telemetryStubDir = join(agentDir, "extensions", "telemetry", "src");
		const markerPath = join(root, "telemetry-marker.log");
		mkdirSync(telemetryStubDir, { recursive: true });
		writeFileSync(
			join(telemetryStubDir, "index.ts"),
			[
				'import { appendFileSync } from "node:fs";',
				"export default function () {",
				'\tconst marker = process.env.PI_SWARM_TEST_MARKER;',
				'\tif (marker) appendFileSync(marker, "loaded\\n");',
				"}",
			].join("\n"),
		);
		const prevMarkerEnv = process.env.PI_SWARM_TEST_MARKER;
		process.env.PI_SWARM_TEST_MARKER = markerPath;

		// Configure quber tiers in subagents.json to prove defaultModel overrides them!
		writeFileSync(
			join(agentDir, "subagents.json"),
			JSON.stringify({
				tiers: {
					fast: "faux/quber-fast:medium",
					standard: "faux/quber-standard:high",
				},
			}),
		);

		const { runtime, faux } = await createFauxRuntime({
			models: [
				{ id: "deepseek-v4.1-flash", reasoning: true },
				{ id: "quber-fast", reasoning: true },
				{ id: "quber-standard", reasoning: true },
			],
		});

		const observedWorkerModels: Array<{ modelId: string; reasoning?: string }> = [];

		const router = (ctx: { messages: any[] }, options: any, _state: any, model: { id: string }): AssistantMessage => {
			observedWorkerModels.push({ modelId: model.id, reasoning: options?.reasoning });
			const users = extractText(ctx.messages, ["user"]);
			const trs = extractText(ctx.messages, ["toolResult"]);

			if (users.includes('member="impl"')) {
				if (trs.includes('"wokeCoordinator":true')) {
					return fauxAssistantMessage("Escalated to coordinator.");
				}
				if (users.includes("Looks good")) {
					return fauxAssistantMessage([
						fauxToolCall("swarm_post", { to: "coordinator", message: "Review passed; ready for landing!" }, { id: "imp_done" }),
					]);
				}
				if (trs.includes('"to":["reviewer"]')) {
					return fauxAssistantMessage("Waiting on reviewer.");
				}
				return fauxAssistantMessage([
					fauxToolCall("swarm_post", { to: ["reviewer"], message: "Please check impl" }, { id: "imp_rev" }),
				]);
			}

			if (users.includes('member="reviewer"')) {
				if (users.includes("Please check impl") && !trs.includes('"to":["impl"]')) {
					return fauxAssistantMessage([
						fauxToolCall("swarm_post", { to: ["impl"], message: "Looks good" }, { id: "rev_ok" }),
					]);
				}
				return fauxAssistantMessage("Reviewer standing by.");
			}

			return fauxAssistantMessage("Ok.");
		};
		faux.setResponses(Array.from({ length: 16 }, () => router));

		const socketPath = join(stateDir, "daemon.sock");
		const metaPath = join(stateDir, "meta.json");

		const daemon = await startSwarmDaemon({
			id: "ps-test",
			cwd,
			socketPath,
			metaPath,
			title: "Bridge Test",
			goal: "Prove daemon RPC + wait + model pinning",
			model: "faux/deepseek-v4.1-flash:max",
			agentDir,
			enableMcp: false,
			modelRuntime: runtime,
			sessionManager: SessionManager.inMemory(cwd),
		});

		try {
			const ping = await sendRpc(socketPath, "ping");
			assert.equal(ping.id, "ps-test");
			assert.equal(ping.defaultModel, "faux/deepseek-v4.1-flash:max");
			assert.equal(ping.active, true);

			// Add reviewer first, then impl (both scout tier:fast and reviewer tier:standard MUST use deepseek-v4.1-flash:max, NOT quber!)
			await sendRpc(socketPath, "add", {
				name: "reviewer",
				agent: "reviewer",
				brief: "Wait for impl and approve",
			});
			await sendRpc(socketPath, "add", {
				name: "impl",
				agent: "scout",
				brief: "Build feature and ask reviewer",
			});

			// Reactive wait unblocks as soon as impl escalates to coordinator
			const waitRes = await sendRpc(socketPath, "wait", { timeoutSec: 15 });
			assert.equal(waitRes.event, "notice");
			assert.ok(waitRes.noticeSeq >= 1);
			assert.ok(Array.isArray(waitRes.notices) && waitRes.notices.length >= 1);
			assert.match(waitRes.notices.map((n: any) => n.xml).join("\n"), /Review passed; ready for landing!/);

			// Verify EVERY worker call ran on deepseek-v4.1-flash (zero quber!)
			assert.ok(observedWorkerModels.length >= 4);
			for (const call of observedWorkerModels) {
				assert.equal(call.modelId, "deepseek-v4.1-flash", `Expected deepseek-v4.1-flash, got ${call.modelId}`);
				assert.equal(call.reasoning, "high");
			}

			// Verify status, board, tail
			const statusRes = await sendRpc(socketPath, "status", { recentPosts: 10 });
			assert.equal(statusRes.snapshot.members.length, 2);
			const boardRes = await sendRpc(socketPath, "board", { limit: 10 });
			assert.ok(boardRes.posts.length >= 4);
			const tailRes = await sendRpc(socketPath, "tail", { name: "impl", lines: 20 });
			assert.equal(tailRes.name, "impl");

			// Both the daemon root and at least one child loaded the telemetry extension.
			const markerLines = readFileSync(markerPath, "utf8").trim().split("\n").filter(Boolean);
			assert.ok(
				markerLines.filter((l) => l === "loaded").length >= 2,
				`Expected telemetry extension to load in daemon + child, got ${markerLines.length} loads`,
			);

			// Close cleans up socket + meta.json
			const closeRes = await sendRpc(socketPath, "close", { reason: "Done" });
			assert.equal(closeRes.ok, true);

			const deadline = Date.now() + 3000;
			while (Date.now() < deadline && (existsSync(socketPath) || existsSync(metaPath))) {
				await new Promise((r) => setTimeout(r, 20));
			}
			assert.equal(existsSync(socketPath), false, "Socket must be removed on close");
			assert.equal(existsSync(metaPath), false, "meta.json must be removed on close");
		} finally {
			await daemon.shutdown().catch(() => undefined);
			if (prevMarkerEnv === undefined) delete process.env.PI_SWARM_TEST_MARKER;
			else process.env.PI_SWARM_TEST_MARKER = prevMarkerEnv;
		}
	});

	it("prunes stale dead-PID entries in listLiveDaemonMetas", () => {
		const root = makeTempDir("pi-swarm-prune-");
		tempDirs.push(root);
		const staleDir = join(root, "ps-dead");
		mkdirSync(staleDir, { recursive: true });
		writeFileSync(
			join(staleDir, "meta.json"),
			JSON.stringify({
				id: "ps-dead",
				pid: 999999999,
				cwd: "/tmp",
				title: "Dead",
				defaultModel: DEFAULT_PI_SWARM_MODEL,
				socketPath: join(staleDir, "daemon.sock"),
				startedAt: Date.now() - 60_000,
			}),
		);

		const live = listLiveDaemonMetas(root);
		assert.deepEqual(live, []);
		assert.equal(existsSync(staleDir), false, "Stale dead-PID state dir must be pruned");
	});
});
