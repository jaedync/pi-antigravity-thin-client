import * as fs from "node:fs";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
	type AgyActivity,
	type AutonomousTurn,
	type BackgroundTask,
	deriveAgyActivity,
	deriveSubagentStatus,
	deriveSwarmMemberStatus,
	forActivity,
	lastLogLine,
	parseSubagentRecord,
	parseSwarmMembersFile,
	parseTaskMessage,
	parseTranscriptLine,
	type SubagentRecord,
	type SubagentStatus,
	type SwarmMemberRecord,
	type SwarmMemberStatus,
	type TaskMessage,
	type TranscriptStep,
	formatDuration,
} from "./agy-activity.ts";
import type { TurnBlockingWorkSummary } from "./turn-wait-status.ts";

/** How long a finished task stays in the snapshot so the widget can show its result. */
const FINISHED_TASK_LINGER_MS = 8_000;
const LOG_TAIL_BYTES = 4_096;
/** A transcript can have 50 MB: it is read in blocks, so that its text is never in memory as a whole. */
const TRANSCRIPT_BLOCK_BYTES = 1024 * 1024;
const MAX_SWARM_MEMBERS_BYTES = 1024 * 1024;
const DEFAULT_POLL_MS = 1_000;
/** How long to wait for `transcript_full.jsonl` when a newly finished turn was truncated in `transcript.jsonl`. */
const TRUNCATED_FULL_WAIT_MS = 2_000;

/**
 * Reads a conversation's growing transcript incrementally; tolerates a partial last
 * line. agy writes each step twice: `transcript.jsonl` shortens long fields in the
 * middle (`<truncated N bytes>`, listed in `truncated_fields`), and
 * `transcript_full.jsonl` keeps them whole. The reader prefers the full file when
 * non-empty and falls back to the short one while the full file does not exist or is empty.
 */
class TranscriptReader {
	readonly steps = new Map<number, TranscriptStep>();
	private offset = 0;
	private partialLine = "";
	private decoder = new StringDecoder("utf8");
	private readonly logsDir: string;
	private readonly preferShort: boolean;
	private file: string | undefined;
	private _version = 0;

	/** `logsDir`: `<conversation>/.system_generated/logs` */
	constructor(logsDir: string, options: { preferShort?: boolean } = {}) {
		this.logsDir = logsDir;
		this.preferShort = options.preferShort ?? false;
	}

	get usingFullTranscript(): boolean {
		return this.file !== undefined && path.basename(this.file) === "transcript_full.jsonl";
	}

	get version(): number {
		return this._version;
	}

	private statSizeIfPresent(filePath: string): number | undefined {
		try {
			return fs.statSync(filePath).size;
		} catch {
			return undefined;
		}
	}

	private selectFile(): { file: string; size: number } | undefined {
		const fullFile = path.join(this.logsDir, "transcript_full.jsonl");
		const shortFile = path.join(this.logsDir, "transcript.jsonl");
		if (this.preferShort) {
			const shortSize = this.statSizeIfPresent(shortFile);
			if (shortSize !== undefined && shortSize > 0) {
				return { file: shortFile, size: shortSize };
			}
		}
		const fullSize = this.statSizeIfPresent(fullFile);
		if (fullSize !== undefined && fullSize > 0) {
			return { file: fullFile, size: fullSize };
		}
		const shortSize = this.statSizeIfPresent(shortFile);
		if (shortSize !== undefined) {
			return { file: shortFile, size: shortSize };
		}
		if (fullSize !== undefined) {
			return { file: fullFile, size: fullSize };
		}
		return undefined;
	}

	private resetState(): void {
		this.offset = 0;
		this.partialLine = "";
		this.decoder = new StringDecoder("utf8");
		this.steps.clear();
	}

	/** Reads newly appended bytes; returns true only when parsed steps changed. */
	read(): boolean {
		const selected = this.selectFile();
		if (!selected) return false;
		const { file, size } = selected;
		let changed = false;
		if (file !== this.file) {
			// First read, or the full transcript appeared: read it from the start.
			this.file = file;
			this.resetState();
			changed = true;
		}
		if (size < this.offset) {
			// agy rewrote the file: start over.
			this.resetState();
			changed = true;
		}
		if (size === this.offset) {
			if (changed) this._version++;
			return changed;
		}
		const buffer = Buffer.alloc(Math.min(size - this.offset, TRANSCRIPT_BLOCK_BYTES));
		const fd = fs.openSync(file, "r");
		try {
			while (this.offset < size) {
				const bytesRead = fs.readSync(fd, buffer, 0, Math.min(size - this.offset, buffer.length), this.offset);
				if (bytesRead <= 0) break;
				this.offset += bytesRead;
				if (this.addSteps(this.decoder.write(buffer.subarray(0, bytesRead)))) changed = true;
			}
		} finally {
			fs.closeSync(fd);
		}
		if (changed) this._version++;
		return changed;
	}

	/** Adds the steps of the lines that `text` ends; returns true when there was one. */
	private addSteps(text: string): boolean {
		const lines = (this.partialLine + text).split("\n");
		this.partialLine = lines.pop() ?? "";
		let added = false;
		for (const line of lines) {
			const step = parseTranscriptLine(line);
			if (!step) continue;
			this.steps.set(step.index, forActivity(step));
			added = true;
		}
		return added;
	}
}

interface StatFingerprint {
	ino: bigint;
	size: bigint;
	mtimeNs: bigint;
	ctimeNs: bigint;
}

function sameStat(a: StatFingerprint | undefined, b: fs.BigIntStats): boolean {
	return (
		a !== undefined &&
		a.ino === b.ino &&
		a.size === b.size &&
		a.mtimeNs === b.mtimeNs &&
		a.ctimeNs === b.ctimeNs
	);
}

/** Adds new `messages/*.json` notes of a conversation to `cache` (keyed by file name). Returns true when any new message was cached. */
function readTaskMessages(
	dir: string,
	cache: Map<string, TaskMessage>,
	dirStatCache?: Map<string, StatFingerprint>,
): boolean {
	if (dirStatCache) {
		try {
			const st = fs.statSync(dir, { bigint: true });
			if (sameStat(dirStatCache.get(dir), st)) {
				return false;
			}
			dirStatCache.set(dir, {
				ino: st.ino,
				size: st.size,
				mtimeNs: st.mtimeNs,
				ctimeNs: st.ctimeNs,
			});
		} catch {
			dirStatCache.delete(dir);
			return false;
		}
	}
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return false;
	}
	let added = false;
	for (const name of names) {
		if (!name.endsWith(".json") || name === "read.json" || cache.has(name)) continue;
		try {
			const message = parseTaskMessage(fs.readFileSync(path.join(dir, name), "utf8"));
			if (message) {
				cache.set(name, message);
				added = true;
			}
		} catch {
			// A file still being written is read again on the next poll.
			continue;
		}
	}
	return added;
}

export interface ActivitySnapshot {
	agySessionId: string;
	/** Running tasks and tasks that finished during the last few seconds. */
	tasks: BackgroundTask[];
	/** Working subagents and subagents that went idle or were stopped a few seconds ago. */
	subagents?: SubagentStatus[];
	/** Active swarm workers and workers that finished or were stopped a few seconds ago. */
	swarmMembers?: SwarmMemberStatus[];
	/** Last output line per running command task. */
	logTails: Map<string, string>;
	/** A turn agy is taking on its own right now. */
	runningTurn?: AutonomousTurn;
}

export interface PendingWorkOptions {
	/** Include `IsDaemon: true` background tasks/crons (default `true`, safe for idle release). */
	includeDaemons?: boolean;
	/** Include parked swarm workers sleeping on the board (default `true`, safe for idle release). */
	includeParkedSwarm?: boolean;
	/** Include autonomous turns still in progress (default `true`, safe for idle release). */
	includeRunningTurns?: boolean;
	/**
	 * Optional staleness TTL (ms) for silent running autonomous turns and silent working
	 * subagents or swarm workers. Never applied to daemon tasks or parked swarm workers.
	 */
	staleSilentMs?: number;
	/** Optional clock override (ms) used when evaluating `staleSilentMs`. */
	nowMs?: number;
}

export interface ActivityWatcherOptions {
	agySessionId: string;
	/** `<app data>/brain/<conversation>/.system_generated` */
	systemDir: string;
	/** False once agy's process is gone: its tasks cannot run any more. */
	isAlive: () => boolean;
	/** True while a Pi turn owns an active ACP `session/prompt` for this conversation. */
	isTurnActive?: () => boolean;
	/** Step index immediately before the currently active Pi turn began, when known. */
	getActiveTurnStartStep?: () => number | undefined;
	onSnapshot: (snapshot: ActivitySnapshot) => void;
	/** Called once per finished or interrupted autonomous turn. */
	onTurnFinished: (turn: AutonomousTurn) => void;
	/** Turns up to this step are over: an earlier watcher saw a Pi turn end then. */
	overStep?: number;
	/** Turns already recorded in the Pi session (by start step). */
	alreadyRecorded?: (startStep: number) => boolean;
	/** Prefer compact `transcript.jsonl` when non-empty (used by pending-work probes). */
	preferShortTranscript?: boolean;
	pollMs?: number;
	now?: () => number;
}

/**
 * Polls one agy conversation's local files and reports background tasks and
 * autonomous turns. Read-only: it never writes to agy's files or talks to agy.
 */
export class AgyActivityWatcher {
	readonly agySessionId: string;
	private readonly options: ActivityWatcherOptions;
	private readonly transcript: TranscriptReader;
	private readonly messages = new Map<string, TaskMessage>();
	private readonly subagentRecords = new Map<string, SubagentRecord>();
	private readonly subagentRawByFile = new Map<string, string>();
	private readonly subagentFileStatByName = new Map<string, StatFingerprint>();
	private subagentDirStat: StatFingerprint | undefined;
	private subagentDirFiles: string[] = [];
	private readonly subagentRecordVersion = new Map<string, number>();
	private readonly subagentStatusCache = new Map<
		string,
		{
			recordVersion: number;
			childTranscriptVersion: number;
			childMessageCount: number;
			parentVersion: number;
			usedFullParent: boolean;
			status: SubagentStatus;
		}
	>();
	private swarmRecords: SwarmMemberRecord[] = [];
	private lastSwarmRaw: string | undefined;
	private lastSwarmStat: StatFingerprint | undefined;
	private readonly messageDirStatCache = new Map<string, StatFingerprint>();
	private readonly swarmStatusCache = new Map<
		string,
		{
			recordKey: string;
			childTranscriptVersion: number;
			childMessageCount: number;
			status: SwarmMemberStatus;
		}
	>();
	private readonly logTailCache = new Map<
		string,
		{ size: bigint; mtimeNs: bigint; ctimeNs: bigint; tail: string | undefined }
	>();
	private readonly childReaders = new Map<string, TranscriptReader>();
	private readonly childMessages = new Map<string, Map<string, TaskMessage>>();
	private readonly emittedTurns = new Set<number>();
	private readonly truncatedTurnWait = new Map<number, number>();
	private readonly preservedPreTurnSteps = new Set<number>();
	private baselineStep: number | undefined;
	/** The newest step from when Pi's last turn ended. */
	private overStep: number;
	private timer: NodeJS.Timeout | undefined;
	private lastSnapshotKey = "";
	private activityDirty = true;
	private activity: AgyActivity = { tasks: [], turns: [], lastUserInputStep: -1 };

	constructor(options: ActivityWatcherOptions) {
		this.options = options;
		this.agySessionId = options.agySessionId;
		this.overStep = options.overStep ?? -1;
		this.transcript = new TranscriptReader(path.join(options.systemDir, "logs"), {
			preferShort: options.preferShortTranscript,
		});
	}

	start(): void {
		if (this.timer) return;
		this.poll();
		this.timer = setInterval(() => this.poll(), this.options.pollMs ?? DEFAULT_POLL_MS);
		this.timer.unref?.();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}

	/** Reads new data now and returns the current activity (also used for tool cards). */
	refresh(): AgyActivity {
		const transcriptChanged = this.transcript.read();
		const messagesChanged = this.readMessages();
		if (transcriptChanged || messagesChanged || this.activityDirty) {
			this.activity = deriveAgyActivity(
				[...this.transcript.steps.values()],
				[...this.messages.values()],
				this.overStep,
			);
			this.activityDirty = false;
		}
		if (this.baselineStep === undefined) {
			// Already-finished turns from before this watcher started must not be replayed as new cards.
			let baseline = this.activity.lastUserInputStep;
			for (const turn of this.activity.turns) {
				if (turn.state !== "running" && turn.startStep > baseline) {
					baseline = turn.startStep;
				}
			}
			this.baselineStep = baseline;
		}
		return this.activity;
	}

	private isRecent(atMs: number | undefined): boolean {
		if (atMs === undefined) return true;
		const now = this.options.now?.() ?? Date.now();
		return now - atMs < FINISHED_TASK_LINGER_MS;
	}

	private pickRecentTask(candidates: readonly BackgroundTask[]): BackgroundTask | undefined {
		const active = candidates.filter((task) => !task.finished);
		if (active.length > 0) return active.at(-1);
		for (let i = candidates.length - 1; i >= 0; i--) {
			const task = candidates[i];
			if (task.finished && this.isRecent(task.finished.atMs)) return task;
		}
		return undefined;
	}

	/** The background task agy started for this command line, if any. */
	findCommandTask(command: string): BackgroundTask | undefined {
		const wanted = command.trim();
		const tasks = this.refresh().tasks.filter(
			(task) => task.kind === "command" && task.description === wanted,
		);
		return this.pickRecentTask(tasks);
	}

	private readChildData(conversationId: string): {
		reader: TranscriptReader;
		messages: Map<string, TaskMessage>;
		transcriptVersion: number;
		messageCount: number;
	} {
		const brainDir = path.dirname(path.dirname(this.options.systemDir));
		let reader = this.childReaders.get(conversationId);
		if (!reader) {
			reader = new TranscriptReader(
				path.join(brainDir, conversationId, ".system_generated", "logs"),
				{ preferShort: true },
			);
			this.childReaders.set(conversationId, reader);
		}
		let messages = this.childMessages.get(conversationId);
		if (!messages) {
			messages = new Map();
			this.childMessages.set(conversationId, messages);
		}
		try {
			reader.read();
			readTaskMessages(
				path.join(brainDir, conversationId, ".system_generated", "messages"),
				messages,
				this.messageDirStatCache,
			);
		} catch {
			// Read again on the next poll; return the last cached snapshot.
			return {
				reader,
				messages,
				transcriptVersion: reader.version,
				messageCount: messages.size,
			};
		}
		return {
			reader,
			messages,
			transcriptVersion: reader.version,
			messageCount: messages.size,
		};
	}

	private evictKilledChildData(conversationId: string, lastAtMs: number | undefined): void {
		if (lastAtMs !== undefined && this.isRecent(lastAtMs)) return;
		this.childReaders.delete(conversationId);
		this.childMessages.delete(conversationId);
	}

	/** Subagents agy started in this conversation, newest last. */
	subagents(
		skipParentTranscriptRead = false,
		excludeIds?: ReadonlySet<string>,
	): SubagentStatus[] {
		if (!skipParentTranscriptRead) {
			if (this.transcript.read()) {
				this.activityDirty = true;
			}
		}
		this.readSubagentRecords();
		const parentVersion = this.transcript.version;
		const usedFullParent = this.transcript.usingFullTranscript;
		let parentSteps: TranscriptStep[] | undefined;
		const result: SubagentStatus[] = [];
		for (const record of this.subagentRecords.values()) {
			if (excludeIds?.has(record.conversationId)) continue;
			const recordVersion = this.subagentRecordVersion.get(record.conversationId) ?? 0;
			const cached = this.subagentStatusCache.get(record.conversationId);
			const isKilled = record.state === "SUBAGENT_STATE_KILLED";
			if (isKilled && cached && cached.recordVersion === recordVersion) {
				this.evictKilledChildData(record.conversationId, cached.status.lastAtMs);
				result.push(cached.status);
				continue;
			}
			const child = this.readChildData(record.conversationId);
			const parentCompatible =
				cached !== undefined &&
				cached.usedFullParent === usedFullParent &&
				(cached.parentVersion === parentVersion ||
					(cached.status.state !== "working" &&
						cached.status.model !== undefined &&
						!cached.status.modelFromParent &&
						cached.status.prompt !== undefined));
			if (
				cached &&
				cached.recordVersion === recordVersion &&
				cached.childTranscriptVersion === child.transcriptVersion &&
				cached.childMessageCount === child.messageCount &&
				parentCompatible
			) {
				if (isKilled) {
					this.evictKilledChildData(record.conversationId, cached.status.lastAtMs);
				}
				result.push(cached.status);
				continue;
			}
			if (!parentSteps) {
				parentSteps = [...this.transcript.steps.values()];
			}
			const status = deriveSubagentStatus(
				record,
				[...child.reader.steps.values()],
				parentSteps,
				[...child.messages.values()],
			);
			this.subagentStatusCache.set(record.conversationId, {
				recordVersion,
				childTranscriptVersion: child.transcriptVersion,
				childMessageCount: child.messageCount,
				parentVersion,
				usedFullParent,
				status,
			});
			if (isKilled) {
				this.evictKilledChildData(record.conversationId, status.lastAtMs);
			}
			result.push(status);
		}
		return result.sort((a, b) => (a.startedAtMs ?? 0) - (b.startedAtMs ?? 0));
	}

	private deriveSwarmMembers(records: readonly SwarmMemberRecord[]): SwarmMemberStatus[] {
		const result: SwarmMemberStatus[] = [];
		for (const record of records) {
			const recordKey = JSON.stringify(record);
			const cached = this.swarmStatusCache.get(record.conversationId);
			const isKilled = record.desiredState === "KILLED" || record.phase === "KILLED";
			if (isKilled && cached && cached.recordKey === recordKey) {
				this.evictKilledChildData(record.conversationId, cached.status.lastAtMs);
				result.push(cached.status);
				continue;
			}
			const child = this.readChildData(record.conversationId);
			if (
				cached &&
				cached.recordKey === recordKey &&
				cached.childTranscriptVersion === child.transcriptVersion &&
				cached.childMessageCount === child.messageCount
			) {
				if (isKilled) {
					this.evictKilledChildData(record.conversationId, cached.status.lastAtMs);
				}
				result.push(cached.status);
				continue;
			}
			const status = deriveSwarmMemberStatus(
				record,
				[...child.reader.steps.values()],
				[...child.messages.values()],
			);
			this.swarmStatusCache.set(record.conversationId, {
				recordKey,
				childTranscriptVersion: child.transcriptVersion,
				childMessageCount: child.messageCount,
				status,
			});
			if (isKilled) {
				this.evictKilledChildData(record.conversationId, status.lastAtMs);
			}
			result.push(status);
		}
		return result.sort((a, b) => {
			const rank = (state: SwarmMemberStatus["state"]): number =>
				state === "working" ? 0 : state === "parked" ? 1 : 2;
			const byRank = rank(a.state) - rank(b.state);
			if (byRank !== 0) return byRank;
			const byStart = (a.startedAtMs ?? 0) - (b.startedAtMs ?? 0);
			if (byStart !== 0) return byStart;
			return a.name.localeCompare(b.name);
		});
	}

	/** Swarm workers agy started in this conversation (excluding the coordinator). */
	swarmMembers(): SwarmMemberStatus[] {
		return this.deriveSwarmMembers(this.readSwarmMemberRecords());
	}

	/** The subagent started for this role, newest first. */
	findSubagent(role: string | undefined): SubagentStatus | undefined {
		const all = this.subagents();
		const matching = role ? all.filter((status) => status.role === role) : all;
		const working = matching.filter((status) => status.state === "working");
		if (working.length > 0) return working.at(-1);
		for (let i = matching.length - 1; i >= 0; i--) {
			const status = matching[i];
			if (this.isRecent(status.lastAtMs)) return status;
		}
		return undefined;
	}

	/** The most recent timer agy set. */
	latestTimer(): BackgroundTask | undefined {
		const timers = this.refresh().tasks.filter((task) => task.kind === "timer");
		return this.pickRecentTask(timers);
	}

	private hasTruncatedPlannerStep(turn: AutonomousTurn): boolean {
		const endStep = turn.endStep ?? Number.POSITIVE_INFINITY;
		for (const step of this.transcript.steps.values()) {
			if (
				step.type === "PLANNER_RESPONSE" &&
				step.index > turn.startStep &&
				step.index <= endStep &&
				step.truncated
			) {
				return true;
			}
		}
		return false;
	}

	private shouldDeferTruncatedTurn(turn: AutonomousTurn, now: number): boolean {
		if (this.transcript.usingFullTranscript || !this.hasTruncatedPlannerStep(turn)) {
			this.truncatedTurnWait.delete(turn.startStep);
			return false;
		}
		const firstSeenAtMs = this.truncatedTurnWait.get(turn.startStep);
		if (firstSeenAtMs === undefined) {
			this.truncatedTurnWait.set(turn.startStep, now);
			return true;
		}
		const waitedMs = Math.max(0, now - firstSeenAtMs);
		if (waitedMs >= TRUNCATED_FULL_WAIT_MS) {
			this.truncatedTurnWait.delete(turn.startStep);
			return false;
		}
		return true;
	}

	private latestActivityAtMsForTurn(turn: AutonomousTurn): number | undefined {
		let latest = turn.endedAtMs ?? turn.startedAtMs;
		for (const step of this.transcript.steps.values()) {
			if (step.index < turn.startStep) continue;
			if (turn.endStep !== undefined && step.index > turn.endStep) continue;
			if (step.createdAtMs !== undefined && (latest === undefined || step.createdAtMs > latest)) {
				latest = step.createdAtMs;
			}
		}
		return latest;
	}

	/**
	 * Evaluates whether agy has unfinished background work and returns the timestamp until which
	 * the result remains valid (for `staleSilentMs` expiry) along with observed child session IDs.
	 */
	inspectPendingWork(options: PendingWorkOptions = {}): {
		pending: boolean;
		validUntilMs: number;
		childIds: string[];
		subagentFiles: string[];
	} {
		const includeDaemons = options.includeDaemons ?? true;
		const includeParkedSwarm = options.includeParkedSwarm ?? true;
		const includeRunningTurns = options.includeRunningTurns ?? true;
		const staleSilentMs =
			typeof options.staleSilentMs === "number" && options.staleSilentMs > 0
				? options.staleSilentMs
				: 0;
		const nowMs = options.nowMs ?? this.options.now?.() ?? Date.now();
		const observedChildIds = new Set<string>();

		const activity = this.refresh();
		if (activity.tasks.some((task) => !task.finished && (includeDaemons || !task.daemon))) {
			return {
				pending: true,
				validUntilMs: Number.POSITIVE_INFINITY,
				childIds: [],
				subagentFiles: [...this.subagentDirFiles],
			};
		}

		let silentPending = false;
		let silentValidUntilMs = 0;
		const recordSilentActivity = (lastAtMs: number | undefined): boolean => {
			if (staleSilentMs <= 0 || lastAtMs === undefined) {
				silentPending = true;
				silentValidUntilMs = Number.POSITIVE_INFINITY;
				return true;
			}
			const expiresAtMs = lastAtMs + staleSilentMs;
			if (nowMs < expiresAtMs) {
				silentPending = true;
				if (expiresAtMs > silentValidUntilMs) {
					silentValidUntilMs = expiresAtMs;
				}
				return true;
			}
			return false;
		};

		if (includeRunningTurns) {
			for (const turn of activity.turns) {
				if (turn.state !== "running") continue;
				recordSilentActivity(this.latestActivityAtMsForTurn(turn));
			}
		}

		const swarmRecords = this.readSwarmMemberRecords();
		for (const record of swarmRecords) observedChildIds.add(record.conversationId);
		const swarmMembers = this.deriveSwarmMembers(swarmRecords);
		for (const member of swarmMembers) {
			if (includeParkedSwarm && member.state === "parked") {
				return {
					pending: true,
					validUntilMs: Number.POSITIVE_INFINITY,
					childIds: Array.from(observedChildIds),
					subagentFiles: [...this.subagentDirFiles],
				};
			}
			if (member.state === "working") {
				recordSilentActivity(member.lastAtMs ?? member.startedAtMs);
			}
		}

		const swarmConversationIds = new Set(swarmRecords.map((record) => record.conversationId));
		for (const status of this.subagents(true, swarmConversationIds)) {
			observedChildIds.add(status.conversationId);
			if (status.state === "working") {
				recordSilentActivity(status.lastAtMs ?? status.startedAtMs);
			}
		}

		if (silentPending) {
			return {
				pending: true,
				validUntilMs: silentValidUntilMs,
				childIds: Array.from(observedChildIds),
				subagentFiles: [...this.subagentDirFiles],
			};
		}
		return {
			pending: false,
			validUntilMs: Number.POSITIVE_INFINITY,
			childIds: Array.from(observedChildIds),
			subagentFiles: [...this.subagentDirFiles],
		};
	}

	/**
	 * True while agy has unfinished background work in this conversation: an unfinished
	 * background command, timer or cron task, a running autonomous turn, or a working
	 * subagent or active swarm member.
	 */
	hasPendingWork(options: PendingWorkOptions = {}): boolean {
		return this.inspectPendingWork(options).pending;
	}

	/**
	 * Counts turn-blocking background work (non-daemon tasks/timers, working standalone
	 * subagents, and working swarm workers) using the cached incremental transcript state.
	 */
	turnBlockingWorkSummary(): TurnBlockingWorkSummary {
		const activity = this.refresh();
		const blockingTasks = activity.tasks.filter((task) => !task.finished && !task.daemon);
		const swarmRecords = this.readSwarmMemberRecords();
		const workingSwarm = this.deriveSwarmMembers(swarmRecords).filter(
			(member) => member.state === "working",
		);
		const swarmConversationIds = new Set(swarmRecords.map((record) => record.conversationId));
		const workingSubagents = this.subagents(true, swarmConversationIds).filter(
			(status) => status.state === "working",
		);
		const total = blockingTasks.length + workingSubagents.length + workingSwarm.length;
		let singleLabel: string | undefined;
		if (total === 1) {
			if (blockingTasks.length === 1) {
				const task = blockingTasks[0];
				singleLabel =
					task.kind === "timer"
						? task.timerSeconds !== undefined
							? `Timer ${formatDuration(task.timerSeconds)}`
							: "Timer"
						: (task.summary ?? task.description);
			} else if (workingSubagents.length === 1) {
				const sub = workingSubagents[0];
				singleLabel = sub.role ?? sub.conversationId.slice(0, 8);
			} else if (workingSwarm.length === 1) {
				const worker = workingSwarm[0];
				singleLabel = worker.name.startsWith("@") ? worker.name : `@${worker.name}`;
			}
		}
		return {
			tasks: blockingTasks.length,
			subagents: workingSubagents.length,
			swarmWorkers: workingSwarm.length,
			...(singleLabel ? { singleLabel } : {}),
		};
	}

	/**
	 * Marks every currently visible autonomous turn (running or finished) as already
	 * covered by the Pi turn that just ended, so a late transcript flush does not emit
	 * a duplicate out-of-turn card for work that streamed live inside `session/prompt`.
	 * A turn that is still open ended with it. `coveredStep` is agy's newest step, which
	 * the transcript can still lack. Returns the step up to which all turns are over.
	 */
	suppressKnownTurns(coveredStep = -1, turnStartStep?: number): number {
		const prevOverStep = this.overStep;
		let activity: AgyActivity;
		try {
			this.transcript.read();
			this.overStep = Math.max(this.overStep, coveredStep);
			for (const step of this.transcript.steps.keys()) this.overStep = Math.max(this.overStep, step);
			this.activityDirty = true;
			activity = this.refresh();
		} catch {
			return this.overStep;
		}
		for (const turn of activity.turns) {
			// Preserve already-finished pre-Pi autonomous turns (for example, truncated turns still
			// waiting for transcript_full.jsonl) only when they were not already covered by an earlier
			// Pi turn's overStep (or were already preserved from before this Pi turn).
			if (
				turnStartStep !== undefined &&
				turnStartStep >= 0 &&
				turn.state !== "running" &&
				turn.startStep <= turnStartStep &&
				(turn.startStep > prevOverStep || this.preservedPreTurnSteps.has(turn.startStep))
			) {
				this.preservedPreTurnSteps.add(turn.startStep);
				continue;
			}
			this.preservedPreTurnSteps.delete(turn.startStep);
			this.emittedTurns.add(turn.startStep);
			this.truncatedTurnWait.delete(turn.startStep);
		}
		this.publishSnapshot(activity);
		return this.overStep;
	}

	poll(): void {
		let activity: AgyActivity;
		try {
			activity = this.refresh();
		} catch {
			return;
		}
		const now = this.options.now?.() ?? Date.now();
		const baseline = this.baselineStep ?? -1;
		const turnActive = this.options.isTurnActive?.() ?? false;
		const activeTurnStartStep = turnActive ? this.options.getActiveTurnStartStep?.() : undefined;
		for (const turn of activity.turns) {
			if (turn.state === "running" || turn.startStep <= baseline) continue;
			if (this.emittedTurns.has(turn.startStep)) continue;
			if (
				(turn.startStep <= this.overStep && !this.preservedPreTurnSteps.has(turn.startStep)) ||
				this.options.alreadyRecorded?.(turn.startStep)
			) {
				this.preservedPreTurnSteps.delete(turn.startStep);
				this.emittedTurns.add(turn.startStep);
				this.truncatedTurnWait.delete(turn.startStep);
				continue;
			}
			if (turnActive && (activeTurnStartStep === undefined || turn.startStep > activeTurnStartStep)) {
				this.preservedPreTurnSteps.delete(turn.startStep);
				this.emittedTurns.add(turn.startStep);
				this.truncatedTurnWait.delete(turn.startStep);
				continue;
			}
			if (this.shouldDeferTruncatedTurn(turn, now)) continue;
			this.preservedPreTurnSteps.delete(turn.startStep);
			this.emittedTurns.add(turn.startStep);
			this.options.onTurnFinished(turn);
		}
		this.publishSnapshot(activity);
	}

	private publishSnapshot(activity: AgyActivity): void {
		const now = this.options.now?.() ?? Date.now();
		const alive = this.options.isAlive();
		const tasks = activity.tasks.filter((task) => {
			if (!task.finished) return alive;
			return now - (task.finished.atMs ?? 0) < FINISHED_TASK_LINGER_MS;
		});
		let swarmRecords: SwarmMemberRecord[] = [];
		let swarmMembers: SwarmMemberStatus[] = [];
		try {
			swarmRecords = this.readSwarmMemberRecords();
			for (const status of this.deriveSwarmMembers(swarmRecords)) {
				const recent = status.lastAtMs !== undefined && now - status.lastAtMs < FINISHED_TASK_LINGER_MS;
				if (status.state === "working" || status.state === "parked") {
					if (alive) {
						swarmMembers.push(status);
					} else if (recent) {
						swarmMembers.push({
							name: status.name,
							conversationId: status.conversationId,
							role: status.role,
							state: "idle",
							...(status.model ? { model: status.model } : {}),
							...(status.requestedModel ? { requestedModel: status.requestedModel } : {}),
							...(status.startedAtMs !== undefined ? { startedAtMs: status.startedAtMs } : {}),
							...(status.lastAtMs !== undefined ? { lastAtMs: status.lastAtMs } : {}),
						});
					}
				} else if (recent) {
					swarmMembers.push(status);
				}
			}
		} catch {
			swarmRecords = [];
			swarmMembers = [];
		}
		const swarmConversationIds = new Set(swarmRecords.map((record) => record.conversationId));
		let subagents: SubagentStatus[] = [];
		try {
			subagents = this.subagents(true, swarmConversationIds).filter((status) => {
				if (status.state === "working") return alive;
				return now - (status.lastAtMs ?? 0) < FINISHED_TASK_LINGER_MS;
			});
		} catch {
			subagents = [];
		}
		const logTails = new Map<string, string>();
		for (const task of tasks) {
			if (task.kind !== "command" || task.finished) continue;
			const tail = this.readLogTail(task.taskId);
			if (tail) logTails.set(task.taskId, tail);
		}
		const turnActive = this.options.isTurnActive?.() ?? false;
		const runningTurn =
			alive && !turnActive
				? activity.turns.find(
						(turn) => turn.state === "running" && turn.startStep > (this.baselineStep ?? -1),
					)
				: undefined;
		const snapshot: ActivitySnapshot = {
			agySessionId: this.agySessionId,
			tasks,
			subagents,
			swarmMembers,
			logTails,
			runningTurn,
		};
		const key = JSON.stringify({
			tasks: tasks.map((task) => [
				task.taskId,
				task.kind,
				task.timerSeconds,
				task.summary,
				task.description,
				task.finished?.outcome,
				task.finished?.exitCode,
			]),
			subagents: subagents.map((status) => [status.conversationId, status.state, status.activity, status.model]),
			swarmMembers: swarmMembers.map((status) => [
				status.conversationId,
				status.name,
				status.role,
				status.state,
				status.activity,
				status.model,
				status.requestedModel,
			]),
			tails: [...logTails.entries()],
			turn: runningTurn ? [runningTurn.startStep, runningTurn.actions.length] : undefined,
		});
		// The widget animates elapsed times itself; only report changed content.
		if (key === this.lastSnapshotKey) return;
		this.lastSnapshotKey = key;
		this.options.onSnapshot(snapshot);
	}

	private readSwarmMemberRecords(): SwarmMemberRecord[] {
		const file = path.join(this.options.systemDir, "swarm", "members.json");
		let stat: fs.BigIntStats;
		try {
			stat = fs.statSync(file, { bigint: true });
		} catch {
			this.swarmRecords = [];
			this.lastSwarmRaw = undefined;
			this.lastSwarmStat = undefined;
			return this.swarmRecords;
		}
		if (!stat.isFile() || stat.size > BigInt(MAX_SWARM_MEMBERS_BYTES)) {
			this.swarmRecords = [];
			this.lastSwarmRaw = undefined;
			this.lastSwarmStat = undefined;
			return this.swarmRecords;
		}
		if (sameStat(this.lastSwarmStat, stat)) {
			return this.swarmRecords;
		}
		let raw: string;
		try {
			raw = fs.readFileSync(file, "utf8");
		} catch {
			return this.swarmRecords;
		}
		if (raw === this.lastSwarmRaw) {
			this.lastSwarmStat = {
				ino: stat.ino,
				size: stat.size,
				mtimeNs: stat.mtimeNs,
				ctimeNs: stat.ctimeNs,
			};
			return this.swarmRecords;
		}
		try {
			JSON.parse(raw);
		} catch {
			// Tolerate transient partial or corrupt writes without dropping the last good roster.
			return this.swarmRecords;
		}
		this.lastSwarmRaw = raw;
		this.lastSwarmStat = {
			ino: stat.ino,
			size: stat.size,
			mtimeNs: stat.mtimeNs,
			ctimeNs: stat.ctimeNs,
		};
		this.swarmRecords = parseSwarmMembersFile(raw);
		return this.swarmRecords;
	}

	private readSubagentRecords(): void {
		const dir = path.join(this.options.systemDir, "subagents");
		let dirStat: fs.BigIntStats;
		try {
			dirStat = fs.statSync(dir, { bigint: true });
		} catch {
			this.subagentDirStat = undefined;
			this.subagentDirFiles = [];
			return;
		}
		if (!sameStat(this.subagentDirStat, dirStat)) {
			try {
				this.subagentDirFiles = fs.readdirSync(dir).filter((name) => name.endsWith(".json"));
				this.subagentDirStat = {
					ino: dirStat.ino,
					size: dirStat.size,
					mtimeNs: dirStat.mtimeNs,
					ctimeNs: dirStat.ctimeNs,
				};
			} catch {
				return;
			}
		}
		for (const name of this.subagentDirFiles) {
			const filePath = path.join(dir, name);
			let fileStat: fs.BigIntStats;
			try {
				fileStat = fs.statSync(filePath, { bigint: true });
			} catch {
				continue;
			}
			if (sameStat(this.subagentFileStatByName.get(name), fileStat)) {
				continue;
			}
			let raw: string;
			try {
				raw = fs.readFileSync(filePath, "utf8");
			} catch {
				// A file still being written is read again on the next poll.
				continue;
			}
			const nextStat: StatFingerprint = {
				ino: fileStat.ino,
				size: fileStat.size,
				mtimeNs: fileStat.mtimeNs,
				ctimeNs: fileStat.ctimeNs,
			};
			if (raw === this.subagentRawByFile.get(name)) {
				this.subagentFileStatByName.set(name, nextStat);
				continue;
			}
			const record = parseSubagentRecord(raw);
			if (record) {
				this.subagentFileStatByName.set(name, nextStat);
				this.subagentRawByFile.set(name, raw);
				this.subagentRecords.set(record.conversationId, record);
				this.subagentRecordVersion.set(
					record.conversationId,
					(this.subagentRecordVersion.get(record.conversationId) ?? 0) + 1,
				);
			}
		}
	}

	private readMessages(): boolean {
		return readTaskMessages(
			path.join(this.options.systemDir, "messages"),
			this.messages,
			this.messageDirStatCache,
		);
	}

	private readLogTail(taskId: string): string | undefined {
		const file = path.join(this.options.systemDir, "tasks", `${taskId}.log`);
		try {
			const stat = fs.statSync(file, { bigint: true });
			const cached = this.logTailCache.get(taskId);
			if (
				cached &&
				cached.size === stat.size &&
				cached.mtimeNs === stat.mtimeNs &&
				cached.ctimeNs === stat.ctimeNs
			) {
				return cached.tail;
			}
			const size = Number(stat.size);
			if (size === 0) {
				this.logTailCache.set(taskId, {
					size: stat.size,
					mtimeNs: stat.mtimeNs,
					ctimeNs: stat.ctimeNs,
					tail: undefined,
				});
				return undefined;
			}
			const length = Math.min(size, LOG_TAIL_BYTES);
			const buffer = Buffer.alloc(length);
			const fd = fs.openSync(file, "r");
			let bytesRead = 0;
			try {
				bytesRead = fs.readSync(fd, buffer, 0, length, size - length);
			} finally {
				fs.closeSync(fd);
			}
			const tail = bytesRead > 0 ? lastLogLine(buffer.subarray(0, bytesRead).toString("utf8")) : undefined;
			this.logTailCache.set(taskId, {
				size: stat.size,
				mtimeNs: stat.mtimeNs,
				ctimeNs: stat.ctimeNs,
				tail,
			});
			return tail;
		} catch {
			this.logTailCache.delete(taskId);
			return undefined;
		}
	}
}
