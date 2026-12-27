import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Usage } from "@earendil-works/pi-ai";
import type { ChildRunState, SubagentBatchSummaryEntry } from "./types.ts";

export function emptyUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			total: 0,
		},
	};
}

export function cloneUsage(usage: Usage): Usage {
	return {
		input: usage.input,
		output: usage.output,
		cacheRead: usage.cacheRead,
		cacheWrite: usage.cacheWrite,
		totalTokens: usage.totalTokens,
		cost: {
			input: usage.cost.input,
			output: usage.cost.output,
			cacheRead: usage.cost.cacheRead,
			cacheWrite: usage.cost.cacheWrite,
			total: usage.cost.total,
		},
	};
}

export function addUsage(acc: Usage, delta: Usage | undefined): Usage {
	if (!delta) return acc;
	acc.input += delta.input || 0;
	acc.output += delta.output || 0;
	acc.cacheRead += delta.cacheRead || 0;
	acc.cacheWrite += delta.cacheWrite || 0;
	acc.totalTokens += delta.totalTokens || 0;
	acc.cost.input += delta.cost?.input || 0;
	acc.cost.output += delta.cost?.output || 0;
	acc.cost.cacheRead += delta.cost?.cacheRead || 0;
	acc.cost.cacheWrite += delta.cost?.cacheWrite || 0;
	acc.cost.total += delta.cost?.total || 0;
	return acc;
}

export function formatTokens(tokens: number): string {
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
	if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
	return `${Math.round(tokens)}`;
}

export function formatCost(cost: number): string {
	if (cost <= 0) return "$0.00";
	if (cost < 0.01) return `$${cost.toFixed(4)}`;
	return `$${cost.toFixed(2)}`;
}

export function formatDuration(ms: number): string {
	if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	const mins = Math.floor(ms / 60_000);
	const secs = Math.round((ms % 60_000) / 1000);
	return `${mins}m${secs}s`;
}

export function getRunElapsedMs(state: ChildRunState, now = Date.now()): number {
	const startedAt = "startedAt" in state && state.startedAt
		? state.startedAt
		: state.status === "queued"
			? state.queuedAt
			: now;
	const endedAt = "endedAt" in state ? state.endedAt : now;
	return Math.max(0, endedAt - startedAt);
}

export function atomicWriteFile(filePath: string, content: string): void {
	mkdirSync(dirname(filePath), { recursive: true });
	const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
	writeFileSync(tmpPath, content, "utf8");
	renameSync(tmpPath, filePath);
}

function sliceUtf8Head(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return text;
	// Decode slice and trim replacement char if cut mid-codepoint
	let decoded = buf.subarray(0, maxBytes).toString("utf8");
	if (decoded.endsWith("\uFFFD")) {
		decoded = decoded.slice(0, -1);
	}
	return decoded;
}

function sliceUtf8Tail(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	const buf = Buffer.from(text, "utf8");
	if (buf.length <= maxBytes) return text;
	let decoded = buf.subarray(buf.length - maxBytes).toString("utf8");
	if (decoded.startsWith("\uFFFD")) {
		decoded = decoded.slice(1);
	}
	return decoded;
}

export interface TruncatedSpillResult {
	text: string;
	truncated: boolean;
	fullOutputPath?: string;
}

export function truncateAndSpillOutput(options: {
	text: string;
	maxBytes: number;
	runDir?: string;
	runId: string;
	transcriptFile?: string;
	attempt?: number;
}): TruncatedSpillResult {
	const rawText = options.text;
	const byteLength = Buffer.byteLength(rawText, "utf8");
	if (byteLength <= options.maxBytes) {
		return { text: rawText, truncated: false };
	}

	let fullOutputPath: string | undefined;
	if (options.runDir) {
		const fileName = options.attempt && options.attempt > 1 ? `output-${options.attempt}.md` : "output.md";
		fullOutputPath = join(options.runDir, fileName);
		atomicWriteFile(fullOutputPath, rawText);
	}

	const pointerParts = [
		fullOutputPath ? `Full output: ${fullOutputPath}` : undefined,
		options.transcriptFile ? `Transcript: ${options.transcriptFile}` : undefined,
		`Resume: id="${options.runId}"`,
	].filter((part): part is string => Boolean(part));
	const footer = `\n\n${pointerParts.join(" | ")}`;

	const headBudget = Math.max(200, Math.floor(options.maxBytes * 0.65));
	const tailBudget = Math.max(120, Math.floor(options.maxBytes * 0.25));
	const head = sliceUtf8Head(rawText, headBudget).trimEnd();
	const tail = sliceUtf8Tail(rawText, tailBudget).trimStart();
	const omittedBytes = Math.max(
		0,
		byteLength - Buffer.byteLength(head, "utf8") - Buffer.byteLength(tail, "utf8"),
	);
	const combined = `${head}\n\n[... omitted ${omittedBytes} bytes ...]\n\n${tail}${footer}`;
	return {
		text: combined,
		truncated: true,
		fullOutputPath,
	};
}

function escapeAttr(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/"/g, "&quot;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

export function formatBatchResultsXml(entries: SubagentBatchSummaryEntry[]): string {
	const blocks = entries.map((entry) => {
		const attrs = [
			`id="${escapeAttr(entry.id)}"`,
			`agent="${escapeAttr(entry.agent)}"`,
			`status="${escapeAttr(entry.status)}"`,
			`duration="${escapeAttr(formatDuration(entry.durationMs))}"`,
			`tokens="${entry.usage.totalTokens}"`,
			`cost="${escapeAttr(formatCost(entry.usage.cost.total))}"`,
		];
		if (entry.label) attrs.push(`label="${escapeAttr(entry.label)}"`);
		if (entry.workspace) {
			attrs.push(`workspace="${escapeAttr(entry.workspace.workspacePath)}"`);
			attrs.push(`vcs="${escapeAttr(entry.workspace.vcs)}"`);
			attrs.push(`changed_files="${entry.workspace.changedFiles.length}"`);
		}
		if (entry.fullOutputPath) attrs.push(`full_output="${escapeAttr(entry.fullOutputPath)}"`);
		if (entry.transcriptFile) attrs.push(`transcript="${escapeAttr(entry.transcriptFile)}"`);

		const body = entry.status === "completed"
			? entry.output
			: `${entry.error ? `Error: ${entry.error}\n` : ""}${entry.output}`.trim();

		const workspaceLine = entry.workspace
			? `\n[Isolated ${entry.workspace.vcs} workspace kept at ${entry.workspace.workspacePath} (${entry.workspace.changedFiles.length} changed files, rev ${entry.workspace.revision})]`
			: "";

		return `<subagent_result ${attrs.join(" ")}>\n${body}${workspaceLine}\n</subagent_result>`;
	});

	return `<subagent_results count="${entries.length}">\n${blocks.join("\n\n")}\n</subagent_results>`;
}
