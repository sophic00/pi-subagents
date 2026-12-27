import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { VcsKind, WorkspaceHandoff, WorkspaceInfo } from "./types.ts";

const execFileAsync = promisify(execFile);

export interface VcsRoot {
	vcs: VcsKind;
	repoRoot: string;
}

export interface WorkspaceChangeSummary {
	hasChanges: boolean;
	changedFiles: string[];
	diffStat: string;
	revision: string;
}

export interface WorkspaceFinalizeResult {
	cleaned: boolean;
	handoff?: WorkspaceHandoff;
}

async function runVcsCommand(
	cmd: string,
	args: string[],
	cwd: string,
): Promise<{ stdout: string; stderr: string }> {
	const result = await execFileAsync(cmd, args, {
		cwd,
		maxBuffer: 4 * 1024 * 1024,
	});
	return {
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
	};
}

function walkUpForMarker(startDir: string, marker: ".jj" | ".git"): string | undefined {
	let current = resolve(startDir);
	while (true) {
		if (existsSync(join(current, marker))) {
			return current;
		}
		const parent = dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

/**
 * Detect VCS root prioritizing Jujutsu (`.jj`) over Git (`.git`).
 * In colocated `.jj` + `.git` repos, this ALWAYS selects `"jj"` so no mutating git command is ever run.
 */
export function detectVcsRoot(cwd: string): VcsRoot | undefined {
	const jjRoot = walkUpForMarker(cwd, ".jj");
	if (jjRoot) return { vcs: "jj", repoRoot: jjRoot };
	const gitRoot = walkUpForMarker(cwd, ".git");
	if (gitRoot) return { vcs: "git", repoRoot: gitRoot };
	return undefined;
}

function defaultWorkspaceBaseDir(repoRoot: string): string {
	const hash = createHash("sha256").update(repoRoot).digest("hex").slice(0, 12);
	return join(tmpdir(), "pi-subagents-workspaces", hash);
}

export async function createIsolatedWorkspace(options: {
	cwd: string;
	runId: string;
	baseDir?: string;
}): Promise<WorkspaceInfo> {
	const vcsRoot = detectVcsRoot(options.cwd);
	if (!vcsRoot) {
		throw new Error("isolate: true requires a jj or git repository");
	}

	const baseDir = options.baseDir ?? defaultWorkspaceBaseDir(vcsRoot.repoRoot);
	mkdirSync(baseDir, { recursive: true });
	const safeId = options.runId.replace(/[^a-zA-Z0-9_-]/g, "_");
	const workspaceName = `pi-${safeId}`;
	const workspacePath = join(baseDir, safeId);

	if (existsSync(workspacePath)) {
		rmSync(workspacePath, { recursive: true, force: true });
	}

	let baseRevision = "";
	if (vcsRoot.vcs === "jj") {
		await runVcsCommand(
			"jj",
			["workspace", "add", workspacePath, "--name", workspaceName, "-r", "@"],
			vcsRoot.repoRoot,
		);
		const baseRes = await runVcsCommand(
			"jj",
			["-R", workspacePath, "log", "-r", "@-", "--no-graph", "-T", "commit_id"],
			workspacePath,
		).catch(() => ({ stdout: "", stderr: "" }));
		baseRevision = baseRes.stdout.trim();
	} else {
		await runVcsCommand(
			"git",
			["worktree", "add", "--detach", workspacePath, "HEAD"],
			vcsRoot.repoRoot,
		);
		const baseRes = await runVcsCommand(
			"git",
			["-C", workspacePath, "rev-parse", "HEAD"],
			workspacePath,
		).catch(() => ({ stdout: "", stderr: "" }));
		baseRevision = baseRes.stdout.trim();
	}

	return {
		vcs: vcsRoot.vcs,
		repoRoot: vcsRoot.repoRoot,
		workspacePath,
		workspaceName,
		baseRevision,
	};
}

export async function inspectWorkspaceChanges(workspace: WorkspaceInfo): Promise<WorkspaceChangeSummary> {
	if (!existsSync(workspace.workspacePath)) {
		return { hasChanges: false, changedFiles: [], diffStat: "", revision: "" };
	}

	if (workspace.vcs === "jj") {
		const diffRangeArgs = workspace.baseRevision
			? ["--from", workspace.baseRevision, "--to", "@"]
			: [];
		const revExpr = workspace.baseRevision
			? `latest((${workspace.baseRevision}::@) & ~empty())`
			: "@";
		const [namesRes, statRes, nonEmptyRevRes, curRevRes] = await Promise.all([
			runVcsCommand("jj", ["-R", workspace.workspacePath, "diff", ...diffRangeArgs, "--name-only"], workspace.workspacePath),
			runVcsCommand("jj", ["-R", workspace.workspacePath, "diff", ...diffRangeArgs, "--stat"], workspace.workspacePath),
			runVcsCommand(
				"jj",
				["-R", workspace.workspacePath, "log", "-r", revExpr, "--no-graph", "-T", "change_id.short()"],
				workspace.workspacePath,
			).catch(() => ({ stdout: "", stderr: "" })),
			runVcsCommand(
				"jj",
				["-R", workspace.workspacePath, "log", "-r", "@", "--no-graph", "-T", "change_id.short()"],
				workspace.workspacePath,
			).catch(() => ({ stdout: "", stderr: "" })),
		]);
		const changedFiles = namesRes.stdout
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean);
		const diffStat = statRes.stdout.trim();
		const revision = nonEmptyRevRes.stdout.trim() || curRevRes.stdout.trim();
		return {
			hasChanges: changedFiles.length > 0,
			changedFiles,
			diffStat,
			revision,
		};
	}

	const baseRef = workspace.baseRevision || "HEAD";
	const [statusRes, diffNamesRes, statRes, headFullRes, revRes] = await Promise.all([
		runVcsCommand("git", ["-C", workspace.workspacePath, "status", "--porcelain"], workspace.workspacePath),
		runVcsCommand("git", ["-C", workspace.workspacePath, "diff", "--name-only", baseRef], workspace.workspacePath)
			.catch(() => ({ stdout: "", stderr: "" })),
		runVcsCommand("git", ["-C", workspace.workspacePath, "diff", "--stat", baseRef], workspace.workspacePath)
			.catch(() => ({ stdout: "", stderr: "" })),
		runVcsCommand("git", ["-C", workspace.workspacePath, "rev-parse", "HEAD"], workspace.workspacePath)
			.catch(() => ({ stdout: "", stderr: "" })),
		runVcsCommand("git", ["-C", workspace.workspacePath, "rev-parse", "--short", "HEAD"], workspace.workspacePath)
			.catch(() => ({ stdout: "", stderr: "" })),
	]);
	const fileSet = new Set<string>();
	for (const line of statusRes.stdout.split("\n")) {
		const trimmed = line.trimEnd();
		if (trimmed.length > 3) fileSet.add(trimmed.slice(3).trim());
	}
	for (const line of diffNamesRes.stdout.split("\n")) {
		const trimmed = line.trim();
		if (trimmed) fileSet.add(trimmed);
	}
	const changedFiles = [...fileSet];
	const diffStat = statRes.stdout.trim();
	const currentHead = headFullRes.stdout.trim();
	const revision = revRes.stdout.trim();
	const hasCommits = Boolean(workspace.baseRevision && currentHead && currentHead !== workspace.baseRevision);
	return {
		hasChanges: changedFiles.length > 0 || hasCommits,
		changedFiles,
		diffStat,
		revision,
	};
}

export async function cleanupWorkspace(workspace: WorkspaceInfo): Promise<void> {
	if (workspace.vcs === "jj") {
		try {
			await runVcsCommand("jj", ["workspace", "forget", workspace.workspaceName], workspace.repoRoot);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			if (!message.includes("No such workspace")) {
				// Best-effort forget; still remove directory below
			}
		}
		rmSync(workspace.workspacePath, { recursive: true, force: true });
		return;
	}

	try {
		await runVcsCommand(
			"git",
			["worktree", "remove", "--force", workspace.workspacePath],
			workspace.repoRoot,
		);
	} catch {
		rmSync(workspace.workspacePath, { recursive: true, force: true });
		await runVcsCommand("git", ["worktree", "prune"], workspace.repoRoot).catch(() => undefined);
	}
}

export async function finalizeWorkspace(workspace: WorkspaceInfo): Promise<WorkspaceFinalizeResult> {
	const summary = await inspectWorkspaceChanges(workspace);
	if (!summary.hasChanges) {
		await cleanupWorkspace(workspace);
		return { cleaned: true };
	}

	return {
		cleaned: false,
		handoff: {
			workspacePath: workspace.workspacePath,
			repoRoot: workspace.repoRoot,
			vcs: workspace.vcs,
			baseRevision: workspace.baseRevision,
			revision: summary.revision,
			diffStat: summary.diffStat,
			changedFiles: summary.changedFiles,
		},
	};
}
