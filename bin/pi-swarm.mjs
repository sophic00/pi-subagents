#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function hasPiCodingAgent(dir) {
	return existsSync(join(dir, "@earendil-works", "pi-coding-agent", "package.json"));
}

function resolveManagedInstallModules(agentDir) {
	const currentFile = join(agentDir, "install", "current-version");
	if (!existsSync(currentFile)) return undefined;
	const version = readFileSync(currentFile, "utf8").trim();
	if (!version || version.includes("/") || version.includes("\\") || version.includes("..")) {
		return undefined;
	}
	const dir = join(agentDir, "install", "releases", version, "node_modules");
	return hasPiCodingAgent(dir) ? dir : undefined;
}

function findExecutableOnPath(name) {
	const rawPath = process.env.PATH ?? "";
	for (const entry of rawPath.split(delimiter)) {
		if (!entry) continue;
		const candidate = join(entry, name);
		if (existsSync(candidate)) return candidate;
	}
	return undefined;
}

function findPiNodeModulesFromExecutable(execPath) {
	let current;
	try {
		current = dirname(realpathSync(execPath));
	} catch {
		return undefined;
	}
	if (basename(current) === "bin") {
		const managed = resolveManagedInstallModules(dirname(current));
		if (managed) return managed;
	}
	const pkgSuffix = join("node_modules", "@earendil-works", "pi-coding-agent");
	while (true) {
		if (current.endsWith(pkgSuffix)) {
			const nodeModules = dirname(dirname(current));
			if (hasPiCodingAgent(nodeModules)) return nodeModules;
		}
		const nested = join(current, "node_modules");
		if (hasPiCodingAgent(nested)) return nested;
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
	return undefined;
}

// Resolve Pi's installed host packages without duplicating dependencies
function findPiNodeModulesDir() {
	const checked = [];
	const explicit = process.env.PI_NODE_MODULES?.trim();
	if (explicit) {
		const resolvedExplicit = resolve(explicit);
		if (hasPiCodingAgent(resolvedExplicit)) return resolvedExplicit;
		throw new Error(
			`PI_NODE_MODULES (${resolvedExplicit}) does not contain @earendil-works/pi-coding-agent/package.json`,
		);
	}

	const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");
	checked.push(join(agentDir, "install", "releases", "<current-version>", "node_modules"));
	const managed = resolveManagedInstallModules(agentDir);
	if (managed) return managed;

	const piBin = findExecutableOnPath("pi");
	if (piBin) {
		checked.push(`PATH pi (${piBin})`);
		const fromBin = findPiNodeModulesFromExecutable(piBin);
		if (fromBin) return fromBin;
	}

	const npmRoot = spawnSync("npm", ["root", "-g"], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
	});
	if (npmRoot.status === 0) {
		const globalDir = npmRoot.stdout.trim();
		if (globalDir) {
			checked.push(globalDir);
			if (hasPiCodingAgent(globalDir)) return globalDir;
		}
	}

	throw new Error(
		`Could not locate @earendil-works/pi-coding-agent. Checked: ${checked.join(", ")}. Set PI_NODE_MODULES to Pi's node_modules directory.`,
	);
}

const piNodeModules = findPiNodeModulesDir();
const piParentUrl = pathToFileURL(join(piNodeModules, "_resolve_anchor.mjs")).href;
const HOST_PACKAGES = ["@earendil-works/", "typebox", "@sinclair/typebox", "chalk"];

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (
			!specifier.startsWith(".") &&
			!specifier.startsWith("/") &&
			!specifier.startsWith("node:") &&
			!specifier.startsWith("file:") &&
			HOST_PACKAGES.some((prefix) => specifier === prefix || specifier.startsWith(prefix))
		) {
			const mapped = specifier.startsWith("@sinclair/typebox")
				? specifier.replace("@sinclair/typebox", "typebox")
				: specifier;
			return nextResolve(mapped, { ...context, parentURL: piParentUrl });
		}
		return nextResolve(specifier, context);
	},
});

const selfPath = realpathSync(fileURLToPath(import.meta.url));
const repoRoot = dirname(dirname(selfPath));
const daemonMod = await import(pathToFileURL(join(repoRoot, "src", "swarm-daemon.ts")).href);
const { DEFAULT_PI_SWARM_MODEL, getDefaultSwarmStateRoot, listLiveDaemonMetas, startSwarmDaemon } = daemonMod;

function parseArgs(argv) {
	const positionals = [];
	const flags = {};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--") {
			positionals.push(...argv.slice(i + 1));
			break;
		}
		if (arg.startsWith("--")) {
			const eqIdx = arg.indexOf("=");
			if (eqIdx > 2) {
				flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
			} else {
				const key = arg.slice(2);
				const next = argv[i + 1];
				if (
					next !== undefined &&
					!next.startsWith("--") &&
					!["json", "no-wake", "cleanup", "no-mcp", "no-approve", "isolated", "inherit", "help"].includes(key)
				) {
					flags[key] = next;
					i += 1;
				} else {
					flags[key] = true;
				}
			}
		} else if (arg === "-h") {
			flags.help = true;
		} else {
			positionals.push(arg);
		}
	}
	return { positionals, flags };
}

function readStdinUtf8() {
	return readFileSync(0, "utf8");
}

function sendRpc(socketPath, method, params = {}, timeoutMs = 15_000) {
	return new Promise((resolvePromise, rejectPromise) => {
		const socket = createConnection(socketPath);
		let buffer = "";
		let settled = false;
		const timer =
			timeoutMs > 0
				? setTimeout(() => {
						if (settled) return;
						settled = true;
						socket.destroy();
						rejectPromise(new Error(`RPC "${method}" timed out after ${timeoutMs}ms`));
					}, timeoutMs)
				: undefined;

		const finish = (fn, val) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			socket.end();
			fn(val);
		};

		socket.once("error", (err) => finish(rejectPromise, err));
		socket.once("connect", () => {
			socket.write(`${JSON.stringify({ id: "1", method, params })}\n`);
		});
		socket.on("data", (chunk) => {
			buffer += chunk.toString("utf8");
			const nl = buffer.indexOf("\n");
			if (nl === -1) return;
			const line = buffer.slice(0, nl).trim();
			try {
				const resp = JSON.parse(line);
				if (resp.ok) finish(resolvePromise, resp.result);
				else finish(rejectPromise, new Error(resp.error || `RPC "${method}" failed`));
			} catch (err) {
				finish(rejectPromise, err);
			}
		});
		socket.once("end", () => {
			if (!settled) {
				finish(rejectPromise, new Error(`Connection closed before response to "${method}"`));
			}
		});
	});
}

function resolveTargetDaemon(flags) {
	const stateRoot = getDefaultSwarmStateRoot();
	const live = listLiveDaemonMetas(stateRoot);
	if (flags.id && typeof flags.id === "string") {
		const found = live.find((m) => m.id === flags.id);
		if (!found) {
			throw new Error(
				`Swarm daemon "${flags.id}" not found. Live swarms: ${live.map((m) => `${m.id} (${m.cwd})`).join(", ") || "(none)"}`,
			);
		}
		return found;
	}
	if (live.length === 0) {
		throw new Error("No live pi-swarm daemon found. Start one with `pi-swarm start --cwd <dir>`.");
	}
	if (live.length === 1) return live[0];

	const cwd = resolve(typeof flags.cwd === "string" ? flags.cwd : process.cwd());
	const matchingCwd = live.filter((m) => m.cwd === cwd || cwd.startsWith(`${m.cwd}/`));
	if (matchingCwd.length === 1) return matchingCwd[0];

	throw new Error(
		`Multiple live pi-swarm daemons exist; pass --id <id>. Active:\n${live.map((m) => `  ${m.id}  ${m.title}  (${m.cwd})`).join("\n")}`,
	);
}

function hasAgentRun() {
	if (process.env.PI_SWARM_NO_AGENT_RUN === "1") return false;
	const res = spawnSync("which", ["agent-run"], { stdio: "ignore" });
	return res.status === 0;
}

function printHelp() {
	console.log(`pi-swarm — Control headless Pi swarms (default model: ${DEFAULT_PI_SWARM_MODEL})

Usage:
  pi-swarm start   [--cwd <dir>] [--title <t>] [--goal <g>] [--model <spec>] [--max-posts <n>] [--max-turns <n>] [--no-mcp] [--id <id>] [--json]
  pi-swarm add     <name> --brief <text> | --brief-file <path> [--agent <name>] [--workspace isolated|inherit] [--cwd <dir>] [--model <spec>] [--thinking <lvl>] [--max-turns <n>] [--timeout <sec>] [--skills a,b] [--mcp a,b] [--id <id>] [--json]
  pi-swarm post    <to|all> <message> | --message-file <path> [--no-wake] [--id <id>] [--json]
  pi-swarm wait    [--timeout <sec>] [--after <seq>] [--id <id>] [--json]
  pi-swarm status  [--recent <n>] [--id <id>] [--json]
  pi-swarm board   [--limit <n>] [--id <id>] [--json]
  pi-swarm diff    <name> [--id <id>] [--json]
  pi-swarm tail    <name> [--lines <n>] [--id <id>] [--json]
  pi-swarm model   <name> <provider/id[:thinking]> [--thinking <lvl>] [--id <id>] [--json]
  pi-swarm kill    <name> [--reason <r>] [--cleanup] [--id <id>] [--json]
  pi-swarm close   [--reason <r>] [--cleanup] [--id <id>] [--json]
  pi-swarm list    [--json]`);
}

function printJson(value) {
	console.log(JSON.stringify(value, null, 2));
}

async function runDaemonMode(flags) {
	const id = String(flags.id);
	const cwd = resolve(String(flags.cwd || process.cwd()));
	const stateRoot = getDefaultSwarmStateRoot();
	const instanceDir = join(stateRoot, id);
	const socketPath = join(instanceDir, "daemon.sock");
	const metaPath = join(instanceDir, "meta.json");
	const logPath = join(instanceDir, "daemon.log");

	const daemon = await startSwarmDaemon({
		id,
		cwd,
		socketPath,
		metaPath,
		logPath,
		title: typeof flags.title === "string" ? flags.title : undefined,
		goal: typeof flags.goal === "string" ? flags.goal : undefined,
		model: typeof flags.model === "string" ? flags.model : DEFAULT_PI_SWARM_MODEL,
		maxPosts: flags["max-posts"] ? Number(flags["max-posts"]) : undefined,
		maxTurns: flags["max-turns"] ? Number(flags["max-turns"]) : undefined,
		agentDir: typeof flags["agent-dir"] === "string" ? flags["agent-dir"] : undefined,
		projectTrusted: !flags["no-approve"],
		enableMcp: !flags["no-mcp"],
		onShutdown: () => {
			process.exit(0);
		},
	});

	const onSignal = (sig) => {
		void daemon.shutdown(`Received ${sig}`);
	};
	process.on("SIGTERM", () => onSignal("SIGTERM"));
	process.on("SIGINT", () => onSignal("SIGINT"));
}

async function cmdStart(flags) {
	const stateRoot = getDefaultSwarmStateRoot();
	const id =
		typeof flags.id === "string" && flags.id.trim()
			? flags.id.trim().replace(/[^a-zA-Z0-9_-]/g, "-")
			: `ps-${randomBytes(3).toString("hex")}`;
	const cwd = resolve(typeof flags.cwd === "string" ? flags.cwd : process.cwd());
	const model = typeof flags.model === "string" && flags.model.trim() ? flags.model.trim() : DEFAULT_PI_SWARM_MODEL;

	const existing = listLiveDaemonMetas(stateRoot).find((m) => m.id === id);
	if (existing) {
		throw new Error(`Swarm daemon "${id}" is already running (pid ${existing.pid}, cwd ${existing.cwd}).`);
	}

	const instanceDir = join(stateRoot, id);
	mkdirSync(instanceDir, { recursive: true });
	const socketPath = join(instanceDir, "daemon.sock");
	const logPath = join(instanceDir, "daemon.log");

	const daemonArgs = [selfPath, "__daemon", "--id", id, "--cwd", cwd, "--model", model];
	if (typeof flags.title === "string") daemonArgs.push("--title", flags.title);
	if (typeof flags.goal === "string") daemonArgs.push("--goal", flags.goal);
	if (flags["max-posts"]) daemonArgs.push("--max-posts", String(flags["max-posts"]));
	if (flags["max-turns"]) daemonArgs.push("--max-turns", String(flags["max-turns"]));
	if (typeof flags["agent-dir"] === "string") daemonArgs.push("--agent-dir", flags["agent-dir"]);
	if (flags["no-mcp"]) daemonArgs.push("--no-mcp");
	if (flags["no-approve"]) daemonArgs.push("--no-approve");

	const useAgentRun = hasAgentRun();
	const cmd = useAgentRun ? "agent-run" : process.execPath;
	const args = useAgentRun ? [process.execPath, ...daemonArgs] : daemonArgs;

	const logFd = openSync(logPath, "a");
	let child;
	try {
		child = spawn(cmd, args, {
			cwd,
			detached: true,
			stdio: ["ignore", logFd, logFd],
			env: process.env,
		});
		child.unref();
	} finally {
		closeSync(logFd);
	}

	// Wait up to 15s for the daemon socket to respond to ping
	const deadline = Date.now() + 15_000;
	let pingResult;
	while (Date.now() < deadline) {
		if (existsSync(socketPath)) {
			try {
				pingResult = await sendRpc(socketPath, "ping", {}, 2000);
				break;
			} catch {
				// Not ready yet
			}
		}
		await new Promise((r) => setTimeout(r, 80));
	}

	if (!pingResult) {
		const logTail = existsSync(logPath) ? readFileSync(logPath, "utf8").trim().slice(-1500) : "";
		throw new Error(`pi-swarm daemon failed to start within 15s.\nLog (${logPath}):\n${logTail}`);
	}

	const output = {
		...pingResult,
		socketPath,
		logPath,
		wrappedWithAgentRun: useAgentRun,
	};
	if (flags.json) {
		printJson(output);
	} else {
		console.log(
			`Started pi-swarm ${output.id} (pid ${output.pid}) in ${output.cwd}\n  model: ${output.defaultModel}\n  events: ${output.eventsFile ?? "(in-memory)"}`,
		);
	}
}

async function main() {
	const { positionals, flags } = parseArgs(process.argv.slice(2));
	const cmd = positionals[0];

	if (!cmd || cmd === "help" || flags.help) {
		printHelp();
		process.exit(0);
	}

	if (cmd === "__daemon") {
		await runDaemonMode(flags);
		return;
	}

	if (cmd === "list") {
		const live = listLiveDaemonMetas();
		if (flags.json) {
			printJson({ swarms: live });
		} else if (live.length === 0) {
			console.log("No live pi-swarm daemons.");
		} else {
			for (const m of live) {
				console.log(`${m.id}  pid=${m.pid}  model=${m.defaultModel}  "${m.title}"  (${m.cwd})`);
			}
		}
		return;
	}

	if (cmd === "start") {
		await cmdStart(flags);
		return;
	}

	const target = resolveTargetDaemon(flags);

	switch (cmd) {
		case "add": {
			const name = positionals[1];
			if (!name) throw new Error("Usage: pi-swarm add <name> --brief <text>");
			let brief;
			if (typeof flags["brief-file"] === "string") {
				brief = readFileSync(flags["brief-file"], "utf8");
			} else if (flags.brief === "-") {
				brief = readStdinUtf8();
			} else if (typeof flags.brief === "string") {
				brief = flags.brief;
			} else if (positionals.length > 2) {
				brief = positionals.slice(2).join(" ");
			}
			if (!brief?.trim()) throw new Error("add requires --brief <text>, --brief-file <path>, or --brief -");

			const workspace = flags.isolated
				? "isolated"
				: flags.inherit
					? "inherit"
					: typeof flags.workspace === "string"
						? flags.workspace
						: undefined;
			const skills =
				typeof flags.skills === "string"
					? flags.skills
							.split(",")
							.map((s) => s.trim())
							.filter(Boolean)
					: undefined;
			const mcp =
				typeof flags.mcp === "string"
					? flags.mcp.trim() === "none" || flags.mcp.trim() === ""
						? []
						: flags.mcp
								.split(",")
								.map((s) => s.trim())
								.filter(Boolean)
					: undefined;

			const res = await sendRpc(target.socketPath, "add", {
				name,
				brief,
				agent: typeof flags.agent === "string" ? flags.agent : undefined,
				workspace,
				cwd: typeof flags.cwd === "string" ? resolve(flags.cwd) : undefined,
				model: typeof flags.model === "string" ? flags.model : undefined,
				thinking: typeof flags.thinking === "string" ? flags.thinking : undefined,
				maxTurns: flags["max-turns"] ? Number(flags["max-turns"]) : undefined,
				timeoutSec: flags.timeout ? Number(flags.timeout) : undefined,
				skills,
				mcp,
			});
			if (flags.json) printJson(res);
			else console.log(`Added ${res.name} (${res.agent}, ${res.workspace}, ${res.runId}) -> ${res.status}`);
			return;
		}

		case "post": {
			const rawTo = positionals[1];
			if (!rawTo) throw new Error("Usage: pi-swarm post <member[,member2]|all> <message>");
			let message;
			if (typeof flags["message-file"] === "string") {
				message = readFileSync(flags["message-file"], "utf8");
			} else if (positionals[2] === "-") {
				message = readStdinUtf8();
			} else if (typeof flags.message === "string") {
				message = flags.message;
			} else {
				message = positionals.slice(2).join(" ");
			}
			if (!message?.trim()) throw new Error("post requires a non-empty message");

			const to =
				rawTo.trim().toLowerCase() === "all"
					? "all"
					: rawTo
							.split(",")
							.map((s) => s.trim())
							.filter(Boolean);
			const res = await sendRpc(target.socketPath, "post", {
				to,
				message,
				wake: flags["no-wake"] ? false : true,
			});
			if (flags.json) printJson(res);
			else console.log(`Posted seq=${res.seq} to ${Array.isArray(res.to) ? res.to.join(",") : res.to} (woken: ${res.woken.join(",") || "none"})`);
			return;
		}

		case "wait": {
			const timeoutSec = flags.timeout ? Number(flags.timeout) : 600;
			const after = flags.after !== undefined ? Number(flags.after) : undefined;
			const res = await sendRpc(
				target.socketPath,
				"wait",
				{ timeoutSec, ...(after !== undefined ? { after } : {}) },
				(timeoutSec + 30) * 1000,
			);
			if (flags.json) {
				printJson(res);
			} else if (res.event === "notice" && Array.isArray(res.notices)) {
				for (const item of res.notices) {
					console.log(`--- noticeSeq=${item.noticeSeq} ---`);
					console.log(item.xml);
				}
			} else {
				console.log(`event=${res.event} noticeSeq=${res.noticeSeq}`);
				if (res.status) {
					for (const m of res.status.members) {
						console.log(`  ${m.name} [${m.status}] t${m.turns} ${m.cwd}`);
					}
				}
			}
			if (res.event === "timeout") process.exit(124);
			return;
		}

		case "status": {
			const recentPosts = flags.recent ? Number(flags.recent) : 10;
			const res = await sendRpc(target.socketPath, "status", { recentPosts });
			if (flags.json) {
				printJson(res);
			} else {
				const s = res.snapshot;
				console.log(`${res.id} "${s.title}" [${s.status}] model=${res.defaultModel} posts=${s.postsUsed}/${s.maxPosts} turns=${s.turnsUsed}/${s.maxTurns} noticeSeq=${res.noticeSeq}`);
				for (const m of s.members) {
					const ws = m.workspace ? ` [${m.workspace.vcs}:${m.workspace.changedFiles.length} @ ${m.workspace.revision}]` : "";
					console.log(`  ${m.name} (${m.agent}) [${m.status}] model=${m.model ?? "?"} t${m.turns} tok=${m.tokens} cwd=${m.cwd}${ws}`);
				}
			}
			return;
		}

		case "board": {
			const limit = flags.limit ? Number(flags.limit) : 25;
			const res = await sendRpc(target.socketPath, "board", { limit });
			if (flags.json) {
				printJson(res);
			} else if (res.posts.length === 0) {
				console.log("(no board posts)");
			} else {
				for (const p of res.posts) {
					const to = Array.isArray(p.to) ? p.to.join(",") : p.to;
					console.log(`[seq=${p.seq} | from=${p.from} | to=${to} | wake=${p.wake}]\n${p.message}\n`);
				}
			}
			return;
		}

		case "diff": {
			const name = positionals[1];
			if (!name) throw new Error("Usage: pi-swarm diff <name>");
			const res = await sendRpc(target.socketPath, "diff", { name });
			if (flags.json) printJson(res);
			else console.log(`${res.name} (${res.cwd}):\n${res.diff}`);
			return;
		}

		case "tail": {
			const name = positionals[1];
			if (!name) throw new Error("Usage: pi-swarm tail <name> [--lines <n>]");
			const lines = flags.lines ? Number(flags.lines) : 80;
			const res = await sendRpc(target.socketPath, "tail", { name, lines });
			if (flags.json) printJson(res);
			else console.log(res.tail);
			return;
		}

		case "model": {
			const name = positionals[1];
			const model = positionals[2] ?? (typeof flags.model === "string" ? flags.model : undefined);
			const thinking = typeof flags.thinking === "string" ? flags.thinking : undefined;
			if (!name || (!model && !thinking)) {
				throw new Error("Usage: pi-swarm model <name> <provider/id[:thinking]> [--thinking <lvl>]");
			}
			const res = await sendRpc(target.socketPath, "model", { name, model, thinking });
			if (flags.json) printJson(res);
			else console.log(res.message);
			return;
		}

		case "kill": {
			const name = positionals[1];
			if (!name) throw new Error("Usage: pi-swarm kill <name> [--reason <r>] [--cleanup]");
			const res = await sendRpc(target.socketPath, "kill", {
				name,
				reason: typeof flags.reason === "string" ? flags.reason : undefined,
				cleanupWorkspace: Boolean(flags.cleanup),
			});
			if (flags.json) printJson(res);
			else console.log(res.message + (res.workspace ? `\nWorkspace kept: ${res.workspace.workspacePath} (${res.workspace.changedFiles.length} files @ ${res.workspace.revision})` : ""));
			return;
		}

		case "close": {
			const res = await sendRpc(target.socketPath, "close", {
				reason: typeof flags.reason === "string" ? flags.reason : undefined,
				cleanupWorkspace: Boolean(flags.cleanup),
			});
			if (flags.json) {
				printJson(res);
			} else {
				console.log(`${res.message} (posts=${res.postsUsed}, turns=${res.turnsUsed}, tokens=${res.totalTokens}, cost=${res.totalCost})`);
				for (const h of res.handoffs ?? []) {
					console.log(`  handoff ${h.member}: ${h.handoff.vcs} @ ${h.handoff.revision} (${h.handoff.changedFiles.length} files) -> ${h.handoff.workspacePath}`);
				}
			}
			return;
		}

		default:
			throw new Error(`Unknown command "${cmd}". Run \`pi-swarm --help\`.`);
	}
}

main().catch((err) => {
	console.error(err instanceof Error ? err.message : String(err));
	process.exit(1);
});
