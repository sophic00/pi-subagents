import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
	cleanupWorkspace,
	createIsolatedWorkspace,
	detectVcsRoot,
	finalizeWorkspace,
} from "../src/workspace.ts";
import { cleanupTempDir, makeTempDir } from "./helpers.ts";

const tempDirs: string[] = [];
afterEach(() => {
	while (tempDirs.length > 0) cleanupTempDir(tempDirs.pop()!);
});

function initGitRepo(dir: string): void {
	execFileSync("git", ["init", "-q"], { cwd: dir });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
	execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
	writeFileSync(join(dir, "README.md"), "hello\n");
	execFileSync("git", ["add", "README.md"], { cwd: dir });
	execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], { cwd: dir });
}

describe("VCS workspace isolation", () => {
	it("uses jj workspace in colocated .jj repo (never mutating git), auto-cleans clean, hands off dirty", async () => {
		const repoDir = makeTempDir("pi-jj-repo-");
		const wsRoot = makeTempDir("pi-jj-ws-");
		tempDirs.push(repoDir, wsRoot);

		initGitRepo(repoDir);
		execFileSync("jj", ["git", "init", "--colocate", "--config", "signing.behavior=drop"], { cwd: repoDir });
		execFileSync("jj", ["config", "set", "--repo", "signing.behavior", "drop"], { cwd: repoDir });

		const detected = detectVcsRoot(repoDir);
		assert.equal(detected?.vcs, "jj");
		assert.equal(detected?.repoRoot, repoDir);

		// Clean workspace -> auto-cleanup
		const cleanWs = await createIsolatedWorkspace({
			cwd: repoDir,
			runId: "sa-clean",
			baseDir: wsRoot,
		});
		assert.equal(cleanWs.vcs, "jj");
		assert.ok(existsSync(cleanWs.workspacePath));
		assert.ok(existsSync(join(cleanWs.workspacePath, "README.md")), "jj workspace should contain repo files from @");
		const jjListBefore = execFileSync("jj", ["workspace", "list"], { cwd: repoDir, encoding: "utf8" });
		assert.match(jjListBefore, /pi-sa-clean:/);

		const cleanFinalized = await finalizeWorkspace(cleanWs);
		assert.equal(cleanFinalized.cleaned, true);
		assert.equal(existsSync(cleanWs.workspacePath), false);
		const jjListAfterClean = execFileSync("jj", ["workspace", "list"], { cwd: repoDir, encoding: "utf8" });
		assert.doesNotMatch(jjListAfterClean, /pi-sa-clean:/);

		// Dirty workspace -> kept with handoff + manual cleanup
		const dirtyWs = await createIsolatedWorkspace({
			cwd: repoDir,
			runId: "sa-dirty",
			baseDir: wsRoot,
		});
		writeFileSync(join(dirtyWs.workspacePath, "feature.txt"), "new change\n");

		const dirtyFinalized = await finalizeWorkspace(dirtyWs);
		assert.equal(dirtyFinalized.cleaned, false);
		assert.ok(dirtyFinalized.handoff);
		assert.equal(dirtyFinalized.handoff.vcs, "jj");
		assert.ok(dirtyFinalized.handoff.changedFiles.includes("feature.txt"));
		assert.ok(existsSync(dirtyWs.workspacePath));

		await cleanupWorkspace(dirtyWs);
		assert.equal(existsSync(dirtyWs.workspacePath), false);
		const jjListAfterDirty = execFileSync("jj", ["workspace", "list"], { cwd: repoDir, encoding: "utf8" });
		assert.doesNotMatch(jjListAfterDirty, /pi-sa-dirty:/);
	});

	it("falls back to git worktree when .jj is absent and errors outside VCS", async () => {
		const repoDir = makeTempDir("pi-git-repo-");
		const wsRoot = makeTempDir("pi-git-ws-");
		const nonRepo = makeTempDir("pi-non-vcs-");
		tempDirs.push(repoDir, wsRoot, nonRepo);

		initGitRepo(repoDir);
		assert.equal(detectVcsRoot(repoDir)?.vcs, "git");

		const ws = await createIsolatedWorkspace({
			cwd: repoDir,
			runId: "sa-git",
			baseDir: wsRoot,
		});
		assert.equal(ws.vcs, "git");
		writeFileSync(join(ws.workspacePath, "edit.txt"), "dirty\n");
		const res = await finalizeWorkspace(ws);
		assert.equal(res.cleaned, false);
		assert.ok(res.handoff?.changedFiles.includes("edit.txt"));

		await cleanupWorkspace(ws);
		assert.equal(existsSync(ws.workspacePath), false);

		const subNonRepo = join(nonRepo, "nested");
		mkdirSync(subNonRepo, { recursive: true });
		await assert.rejects(
			() => createIsolatedWorkspace({ cwd: subNonRepo, runId: "sa-fail" }),
			/requires a jj or git repository/,
		);
	});

	it("preserves committed changes in both jj workspaces and detached git worktrees", async () => {
		// 1. jj commit inside isolated jj workspace
		const jjRepo = makeTempDir("pi-jj-commit-");
		const jjWsRoot = makeTempDir("pi-jj-commit-ws-");
		tempDirs.push(jjRepo, jjWsRoot);

		initGitRepo(jjRepo);
		execFileSync("jj", ["git", "init", "--colocate", "--config", "signing.behavior=drop"], { cwd: jjRepo });
		execFileSync("jj", ["config", "set", "--repo", "signing.behavior", "drop"], { cwd: jjRepo });

		const jjWs = await createIsolatedWorkspace({ cwd: jjRepo, runId: "sa-jj-commit", baseDir: jjWsRoot });
		writeFileSync(join(jjWs.workspacePath, "committed.txt"), "jj committed work\n");
		execFileSync("jj", ["-R", jjWs.workspacePath, "commit", "-m", "child commit"], { cwd: jjWs.workspacePath });

		const jjRes = await finalizeWorkspace(jjWs);
		assert.equal(jjRes.cleaned, false, "Committed jj work must NOT be treated as 0 changes");
		assert.ok(jjRes.handoff, "Expected handoff for committed jj workspace");
		assert.ok(
			jjRes.handoff.changedFiles.includes("committed.txt"),
			`Expected committed.txt in changedFiles, got: ${JSON.stringify(jjRes.handoff.changedFiles)}`,
		);
		assert.ok(existsSync(jjWs.workspacePath));
		await cleanupWorkspace(jjWs);

		// 2. git commit inside detached git worktree
		const gitRepo = makeTempDir("pi-git-commit-");
		const gitWsRoot = makeTempDir("pi-git-commit-ws-");
		tempDirs.push(gitRepo, gitWsRoot);

		initGitRepo(gitRepo);
		const gitWs = await createIsolatedWorkspace({ cwd: gitRepo, runId: "sa-git-commit", baseDir: gitWsRoot });
		writeFileSync(join(gitWs.workspacePath, "committed-git.txt"), "git committed work\n");
		execFileSync("git", ["add", "committed-git.txt"], { cwd: gitWs.workspacePath });
		execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "child git commit"], {
			cwd: gitWs.workspacePath,
		});

		const gitRes = await finalizeWorkspace(gitWs);
		assert.equal(gitRes.cleaned, false, "Committed git worktree work must NOT be deleted as 0 changes");
		assert.ok(gitRes.handoff, "Expected handoff for committed git worktree");
		assert.ok(
			gitRes.handoff.changedFiles.includes("committed-git.txt"),
			`Expected committed-git.txt in changedFiles, got: ${JSON.stringify(gitRes.handoff.changedFiles)}`,
		);
		assert.ok(existsSync(gitWs.workspacePath));
		await cleanupWorkspace(gitWs);
	});
});
