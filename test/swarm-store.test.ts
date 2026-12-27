import assert from "node:assert/strict";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
	getUnreadPostsForMember,
	hasUnreadWakingPostForMember,
	loadSwarmEventsFromFile,
	reduceSwarmEvents,
	resolvePostRouting,
	SwarmEventLog,
	validateMemberName,
} from "../src/swarm-store.ts";
import { cleanupTempDir, makeTempDir } from "./helpers.ts";

const tempDirs: string[] = [];
afterEach(() => {
	while (tempDirs.length > 0) cleanupTempDir(tempDirs.pop()!);
});

describe("event-sourced swarm store & structured routing", () => {
	it("validates member names and rejects reserved identifiers", () => {
		assert.deepEqual(validateMemberName("Backend-1"), { ok: true, name: "backend-1" });
		assert.equal(validateMemberName("all").ok, false);
		assert.equal(validateMemberName("coordinator").ok, false);
		assert.equal(validateMemberName("coordinator-2").ok, false);
		assert.equal(validateMemberName("user").ok, false);
		assert.equal(validateMemberName("bad name!").ok, false);
	});

	it("enforces structured `to` routing without regex @mention parsing and keeps worker `to: all` non-waking", () => {
		const log = new SwarmEventLog({
			swarmId: "sw-1",
			title: "Auth refactor",
			maxPosts: 50,
			maxTurns: 40,
		});
		log.append({
			type: "member_added",
			name: "backend",
			runId: "sa-1",
			agent: "general",
			workspaceMode: "isolated",
			cwd: "/repo",
			brief: "Build API",
		});
		log.append({
			type: "member_added",
			name: "frontend",
			runId: "sa-2",
			agent: "general",
			workspaceMode: "isolated",
			cwd: "/repo",
			brief: "Build UI",
		});
		log.append({
			type: "member_added",
			name: "reviewer",
			runId: "sa-3",
			agent: "reviewer",
			workspaceMode: "inherit",
			cwd: "/repo",
			brief: "Review PR",
		});

		const state = log.getState();

		// Worker posting to "all" is ALWAYS non-waking even if wake: true is passed
		const workerBroadcast = resolvePostRouting(state, "backend", "all", true);
		assert.equal(workerBroadcast.ok, true);
		if (workerBroadcast.ok) {
			assert.equal(workerBroadcast.wake, false);
			assert.deepEqual(workerBroadcast.wakeMembers, []);
			assert.equal(workerBroadcast.wakeCoordinator, false);
			assert.ok(workerBroadcast.note);
		}

		// Coordinator posting to "all" wakes all live members by default
		const coordBroadcast = resolvePostRouting(state, "coordinator", "all");
		assert.equal(coordBroadcast.ok, true);
		if (coordBroadcast.ok) {
			assert.equal(coordBroadcast.wake, true);
			assert.deepEqual(coordBroadcast.wakeMembers.sort(), ["backend", "frontend", "reviewer"]);
		}

		// Worker posting to specific peer wakes ONLY that peer — prose mentioning @frontend does NOT wake frontend
		const peerPost = resolvePostRouting(state, "backend", ["reviewer"]);
		assert.equal(peerPost.ok, true);
		if (peerPost.ok) {
			assert.deepEqual(peerPost.wakeMembers, ["reviewer"]);
			assert.equal(peerPost.wakeCoordinator, false);
		}

		// Unknown member & self-only post rejected cleanly
		assert.equal(resolvePostRouting(state, "backend", ["ghost"]).ok, false);
		assert.equal(resolvePostRouting(state, "backend", ["backend"]).ok, false);
		assert.equal(resolvePostRouting(state, "coordinator", "coordinator").ok, false);

		// Killed member cannot be targeted
		log.append({ type: "member_killed", name: "frontend", reason: "done" });
		assert.equal(resolvePostRouting(log.getState(), "backend", ["frontend"]).ok, false);
	});

	it("reconstructs exact state + cursors idempotently from events.jsonl and tolerates a torn crash line", () => {
		const root = makeTempDir("pi-swarm-store-");
		tempDirs.push(root);
		const eventsFile = join(root, "swarms", "sw-1", "events.jsonl");

		const log = new SwarmEventLog({
			swarmId: "sw-1",
			title: "Crash test",
			goal: "Verify event sourcing",
			maxPosts: 20,
			maxTurns: 30,
			eventsFile,
		});
		log.append({
			type: "member_added",
			name: "impl",
			runId: "sa-1",
			agent: "general",
			workspaceMode: "isolated",
			cwd: "/repo",
			brief: "Implement feature",
		});
		log.append({
			type: "member_added",
			name: "reviewer",
			runId: "sa-2",
			agent: "reviewer",
			workspaceMode: "inherit",
			cwd: "/repo",
			brief: "Review feature",
		});

		// Non-waking broadcast from impl
		const p1 = log.append({
			type: "post",
			postId: log.nextPostId(),
			from: "impl",
			to: "all",
			wake: false,
			message: "Checkpoint: schema drafted (note: @reviewer @param not parsed)",
		});
		assert.equal(getUnreadPostsForMember(log.getState(), "reviewer").length, 1);
		assert.equal(hasUnreadWakingPostForMember(log.getState(), "reviewer"), false);

		// Waking direct post from impl -> reviewer
		const p2 = log.append({
			type: "post",
			postId: log.nextPostId(),
			from: "impl",
			to: ["reviewer"],
			wake: true,
			message: "Ready for review",
		});
		assert.equal(getUnreadPostsForMember(log.getState(), "reviewer").length, 2);
		assert.equal(hasUnreadWakingPostForMember(log.getState(), "reviewer"), true);

		// Advance cursor only up to p1 (simulating post p2 arriving mid-turn!)
		log.append({ type: "cursor_advanced", member: "reviewer", lastReadSeq: p1.seq });
		const remaining = getUnreadPostsForMember(log.getState(), "reviewer");
		assert.equal(remaining.length, 1);
		assert.equal(remaining[0].seq, p2.seq);

		// Simulate partial torn JSON line at EOF from a hard process crash
		appendFileSync(eventsFile, '{"seq":99,"type":"post","truncated', "utf8");

		const replayed = reduceSwarmEvents(loadSwarmEventsFromFile(eventsFile));
		assert.ok(replayed);
		assert.equal(replayed.swarmId, "sw-1");
		assert.equal(replayed.title, "Crash test");
		assert.equal(replayed.posts.length, 2);
		assert.equal(replayed.members.get("reviewer")?.lastReadSeq, p1.seq);
		assert.equal(getUnreadPostsForMember(replayed, "reviewer").length, 1);
		assert.equal(getUnreadPostsForMember(replayed, "reviewer")[0].seq, p2.seq);
	});
});
