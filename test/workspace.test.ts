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
	execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

describe("VCS workspace isolation", () => {
	it("uses jj workspace in colocated .jj repo (never mutating git), auto-cleans clean, hands off dirty", async () => {
		const repoDir = makeTempDir("pi-jj-repo-");
		const wsRoot = makeTempDir("pi-jj-ws-");
		tempDirs.push(repoDir, wsRoot);

		initGitRepo(repoDir);
		execFileSync("jj", ["git", "init", "--colocate"], { cwd: repoDir });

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
});
