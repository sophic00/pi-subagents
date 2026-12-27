import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";

export type SwarmWorkspaceMode = "inherit" | "isolated";
export type SwarmPostTarget = "all" | "coordinator" | string[];

const MEMBER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const RESERVED_MEMBER_NAMES = new Set(["all", "coordinator", "user", "system"]);

export type SwarmEvent =
	| {
			seq: number;
			ts: number;
			type: "swarm_created";
			swarmId: string;
			title: string;
			goal?: string;
			defaultModel?: string;
			maxPosts: number;
			maxTurns: number;
	  }
	| {
			seq: number;
			ts: number;
			type: "member_added";
			name: string;
			runId: string;
			agent: string;
			model?: string;
			thinking?: ThinkingLevel;
			workspaceMode: SwarmWorkspaceMode;
			cwd: string;
			brief: string;
	  }
	| {
			seq: number;
			ts: number;
			type: "member_model_changed";
			name: string;
			model?: string;
			thinking?: ThinkingLevel;
	  }
	| {
			seq: number;
			ts: number;
			type: "member_killed";
			name: string;
			reason?: string;
	  }
	| {
			seq: number;
			ts: number;
			type: "post";
			postId: string;
			from: string;
			to: SwarmPostTarget;
			wake: boolean;
			message: string;
	  }
	| {
			seq: number;
			ts: number;
			type: "cursor_advanced";
			member: string;
			lastReadSeq: number;
	  }
	| {
			seq: number;
			ts: number;
			type: "swarm_closed";
			reason: string;
	  };

export type SwarmEventInput =
	| Omit<Extract<SwarmEvent, { type: "swarm_created" }>, "seq" | "ts">
	| Omit<Extract<SwarmEvent, { type: "member_added" }>, "seq" | "ts">
	| Omit<Extract<SwarmEvent, { type: "member_model_changed" }>, "seq" | "ts">
	| Omit<Extract<SwarmEvent, { type: "member_killed" }>, "seq" | "ts">
	| Omit<Extract<SwarmEvent, { type: "post" }>, "seq" | "ts">
	| Omit<Extract<SwarmEvent, { type: "cursor_advanced" }>, "seq" | "ts">
	| Omit<Extract<SwarmEvent, { type: "swarm_closed" }>, "seq" | "ts">;

export interface SwarmPost {
	seq: number;
	ts: number;
	postId: string;
	from: string;
	to: SwarmPostTarget;
	wake: boolean;
	message: string;
}

export interface SwarmMemberRecord {
	name: string;
	runId: string;
	agent: string;
	model?: string;
	thinking?: ThinkingLevel;
	workspaceMode: SwarmWorkspaceMode;
	cwd: string;
	brief: string;
	lastReadSeq: number;
	killed: boolean;
	killReason?: string;
	addedAt: number;
	killedAt?: number;
}

export interface SwarmProjection {
	swarmId: string;
	title: string;
	goal?: string;
	defaultModel?: string;
	createdAt: number;
	closedAt?: number;
	closeReason?: string;
	maxPosts: number;
	maxTurns: number;
	lastSeq: number;
	postCount: number;
	posts: SwarmPost[];
	members: Map<string, SwarmMemberRecord>;
}

export function resolveSwarmEventsPath(
	parentSessionFile: string | undefined,
	swarmId: string,
): string | undefined {
	if (!parentSessionFile) return undefined;
	const parentDir = dirname(parentSessionFile);
	const parentBase = basename(parentSessionFile, ".jsonl");
	return join(parentDir, parentBase, "swarms", swarmId, "events.jsonl");
}

export function validateMemberName(raw: string): { ok: true; name: string } | { ok: false; error: string } {
	const name = raw.trim().toLowerCase();
	if (!MEMBER_NAME_RE.test(name)) {
		return {
			ok: false,
			error: `Invalid member name "${raw}". Use 1-24 chars matching ^[a-z0-9][a-z0-9_-]*$.`,
		};
	}
	if (RESERVED_MEMBER_NAMES.has(name) || name.startsWith("coordinator-")) {
		return {
			ok: false,
			error: `Member name "${name}" is reserved.`,
		};
	}
	return { ok: true, name };
}

export function applySwarmEvent(
	state: SwarmProjection | undefined,
	event: SwarmEvent,
): SwarmProjection | undefined {
	if (event.type === "swarm_created") {
		return {
			swarmId: event.swarmId,
			title: event.title,
			goal: event.goal,
			defaultModel: event.defaultModel,
			createdAt: event.ts,
			maxPosts: event.maxPosts,
			maxTurns: event.maxTurns,
			lastSeq: event.seq,
			postCount: 0,
			posts: [],
			members: new Map(),
		};
	}
	if (!state) return undefined;

	state.lastSeq = Math.max(state.lastSeq, event.seq);

	switch (event.type) {
		case "member_added": {
			state.members.set(event.name, {
				name: event.name,
				runId: event.runId,
				agent: event.agent,
				model: event.model,
				thinking: event.thinking,
				workspaceMode: event.workspaceMode,
				cwd: event.cwd,
				brief: event.brief,
				// New member starts reading from its addition event forward (brief is passed directly)
				lastReadSeq: event.seq,
				killed: false,
				addedAt: event.ts,
			});
			return state;
		}
		case "member_model_changed": {
			const member = state.members.get(event.name);
			if (member) {
				if (event.model !== undefined) member.model = event.model;
				if (event.thinking !== undefined) member.thinking = event.thinking;
			}
			return state;
		}
		case "member_killed": {
			const member = state.members.get(event.name);
			if (member) {
				member.killed = true;
				member.killReason = event.reason;
				member.killedAt = event.ts;
			}
			return state;
		}
		case "post": {
			state.postCount += 1;
			state.posts.push({
				seq: event.seq,
				ts: event.ts,
				postId: event.postId,
				from: event.from,
				to: Array.isArray(event.to) ? [...event.to] : event.to,
				wake: event.wake,
				message: event.message,
			});
			return state;
		}
		case "cursor_advanced": {
			const member = state.members.get(event.member);
			if (member && event.lastReadSeq > member.lastReadSeq) {
				member.lastReadSeq = event.lastReadSeq;
			}
			return state;
		}
		case "swarm_closed": {
			state.closedAt = event.ts;
			state.closeReason = event.reason;
			return state;
		}
	}
}

export function reduceSwarmEvents(events: readonly SwarmEvent[]): SwarmProjection | undefined {
	let state: SwarmProjection | undefined;
	for (const event of events) {
		state = applySwarmEvent(state, event);
	}
	return state;
}

export function loadSwarmEventsFromFile(filePath: string): SwarmEvent[] {
	if (!existsSync(filePath)) return [];
	const raw = readFileSync(filePath, "utf8");
	const lines = raw.split("\n");
	const events: SwarmEvent[] = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i].trim();
		if (!line) continue;
		try {
			const parsed = JSON.parse(line) as SwarmEvent;
			if (typeof parsed === "object" && parsed !== null && typeof parsed.type === "string" && typeof parsed.seq === "number") {
				events.push(parsed);
			}
		} catch {
			// Tolerate a single torn trailing line after a hard crash
			if (i < lines.length - 1) {
				// Skip corrupt interior line rather than crashing recovery
			}
		}
	}
	return events;
}

export type ResolvedPostRouting =
	| {
			ok: true;
			to: SwarmPostTarget;
			wake: boolean;
			wakeMembers: string[];
			wakeCoordinator: boolean;
			note?: string;
	  }
	| {
			ok: false;
			error: string;
	  };

/**
 * Validate and resolve structured `to` + `wake` routing.
 * Never parses `@mentions` out of message prose; enforces worker `to: "all"` as non-waking.
 */
export function resolvePostRouting(
	state: SwarmProjection,
	from: string,
	rawTo: SwarmPostTarget,
	rawWake?: boolean,
): ResolvedPostRouting {
	const isPrivilegedSender = from === "coordinator" || from === "user";
	const liveMembers = [...state.members.values()].filter((m) => !m.killed).map((m) => m.name);
	const liveSet = new Set(liveMembers);

	if (rawTo === "all") {
		if (!isPrivilegedSender) {
			return {
				ok: true,
				to: "all",
				wake: false,
				wakeMembers: [],
				wakeCoordinator: false,
				note:
					rawWake === true
						? 'Worker broadcasts (to: "all") are non-waking; peers will see this on their next wake. Pass explicit member names in `to: [...]` to wake specific peers.'
						: undefined,
			};
		}
		const wake = rawWake ?? true;
		return {
			ok: true,
			to: "all",
			wake,
			wakeMembers: wake ? liveMembers : [],
			wakeCoordinator: false,
		};
	}

	if (rawTo === "coordinator") {
		if (from === "coordinator") {
			return {
				ok: false,
				error: 'Coordinator cannot post to "coordinator"; target specific member names or "all".',
			};
		}
		const wake = rawWake ?? true;
		return {
			ok: true,
			to: "coordinator",
			wake,
			wakeMembers: [],
			wakeCoordinator: wake,
		};
	}

	if (!Array.isArray(rawTo) || rawTo.length === 0) {
		return {
			ok: false,
			error: '`to` must be "coordinator", "all", or a non-empty array of member names.',
		};
	}

	const normalized: string[] = [];
	const seen = new Set<string>();
	for (const entry of rawTo) {
		if (typeof entry !== "string") {
			return { ok: false, error: "All entries in `to` must be strings." };
		}
		const target = entry.trim().toLowerCase();
		if (!target) continue;
		if (target === "all") {
			return { ok: false, error: 'Pass `to: "all"` directly instead of including "all" inside an array.' };
		}
		if (seen.has(target)) continue;
		seen.add(target);

		if (target === "coordinator") {
			if (from === "coordinator") {
				return { ok: false, error: 'Coordinator cannot include "coordinator" in `to`.' };
			}
			normalized.push("coordinator");
			continue;
		}

		const member = state.members.get(target);
		if (!member) {
			return {
				ok: false,
				error: `Unknown swarm member "${entry}". Live members: ${liveMembers.join(", ") || "(none)"}.`,
			};
		}
		if (member.killed) {
			return {
				ok: false,
				error: `Swarm member "${target}" has been killed and cannot receive posts.`,
			};
		}
		normalized.push(target);
	}

	if (normalized.length === 0) {
		return { ok: false, error: "`to` must contain at least one valid target." };
	}

	const nonSelf = normalized.filter((t) => t !== from);
	if (nonSelf.length === 0) {
		return { ok: false, error: `Cannot post solely to yourself ("${from}").` };
	}

	const wake = rawWake ?? true;
	const wakeCoordinator = wake && from !== "coordinator" && nonSelf.includes("coordinator");
	const wakeMembers = wake ? nonSelf.filter((t) => t !== "coordinator" && liveSet.has(t)) : [];

	return {
		ok: true,
		to: normalized,
		wake,
		wakeMembers,
		wakeCoordinator,
	};
}

export function isPostAddressedToMember(post: SwarmPost, memberName: string): boolean {
	if (post.from === memberName) return false;
	if (post.to === "all") return true;
	if (Array.isArray(post.to)) return post.to.includes(memberName);
	return false;
}

export function getUnreadPostsForMember(state: SwarmProjection, memberName: string): SwarmPost[] {
	const member = state.members.get(memberName);
	if (!member || member.killed) return [];
	return state.posts.filter((post) => post.seq > member.lastReadSeq && isPostAddressedToMember(post, memberName));
}

export function hasUnreadWakingPostForMember(state: SwarmProjection, memberName: string): boolean {
	return getUnreadPostsForMember(state, memberName).some((post) => post.wake);
}

export function formatPostTargetLabel(to: SwarmPostTarget): string {
	return Array.isArray(to) ? to.join(",") : to;
}

export function formatUnreadPostsForMember(memberName: string, posts: readonly SwarmPost[]): string {
	const blocks = posts.map((p) => {
		const target = formatPostTargetLabel(p.to);
		return `[seq=${p.seq} | from=${p.from} | to=${target} | wake=${p.wake}]\n${p.message}`;
	});
	return `<swarm_messages member="${memberName}" count="${posts.length}">\n${blocks.join("\n\n")}\n</swarm_messages>\n\nRespond to relevant peers or coordinator via \`swarm_post\`, then end your turn to return to \`waiting\`.`;
}

export class SwarmEventLog {
	readonly eventsFile?: string;
	private state: SwarmProjection;
	private postSeq = 0;

	constructor(options: {
		swarmId: string;
		title: string;
		goal?: string;
		defaultModel?: string;
		maxPosts: number;
		maxTurns: number;
		eventsFile?: string;
	}) {
		this.eventsFile = options.eventsFile;
		const initialEvent: SwarmEvent = {
			seq: 1,
			ts: Date.now(),
			type: "swarm_created",
			swarmId: options.swarmId,
			title: options.title,
			goal: options.goal,
			defaultModel: options.defaultModel,
			maxPosts: options.maxPosts,
			maxTurns: options.maxTurns,
		};
		this.persistEvent(initialEvent);
		this.state = applySwarmEvent(undefined, initialEvent)!;
	}

	private persistEvent(event: SwarmEvent): void {
		if (!this.eventsFile) return;
		mkdirSync(dirname(this.eventsFile), { recursive: true });
		appendFileSync(this.eventsFile, `${JSON.stringify(event)}\n`, "utf8");
	}

	append(input: SwarmEventInput): SwarmEvent {
		const event = {
			...input,
			seq: this.state.lastSeq + 1,
			ts: Date.now(),
		} as SwarmEvent;
		this.persistEvent(event);
		this.state = applySwarmEvent(this.state, event)!;
		return event;
	}

	nextPostId(): string {
		this.postSeq += 1;
		return `p-${this.postSeq}`;
	}

	getState(): SwarmProjection {
		return this.state;
	}
}
