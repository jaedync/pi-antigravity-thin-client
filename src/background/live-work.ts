import type { ActivitySnapshot } from "./activity-watcher.ts";
import { type BackgroundTask, singleLine, type SubagentStatus, type SwarmMemberStatus } from "./agy-activity.ts";
import type { LiveTask, LiveWorkRecord, LiveWorkStore } from "./live-work-store.ts";
import type { UpdateHold } from "./update-hold.ts";

/** How often work that stands still is looked at again. */
const BEAT_MS = 60_000;
/** The record shows a sign of life at most this often. */
const TOUCH_MS = 30_000;
/** A turn or a subagent that shows nothing new for this long is over: agy does not always write its end. */
const STILL_MS = 60 * 60_000;
/** A command without `IsDaemon` that runs this long is a watcher all the same. */
const FINITE_MS = 12 * 60 * 60_000;
/** One task after another does not keep an update away for longer. */
const HOLD_MAX_MS = 24 * 60 * 60_000;
/** What ends Pi often ends agy's work first: a host that shuts down, or a turn that Pi's end aborts (up to 4 s seen). */
const LOSS_MS = 6_000;

export interface WorkSession {
	readonly piSessionId: string;
	readonly agySessionId: string;
	/** A user or an agent stays with it; a headless run ends with its answer. */
	readonly interactive: boolean;
	/** agy's process runs. */
	readonly isAlive: () => boolean;
}

interface Seen {
	readonly session: WorkSession;
	readonly snapshot: ActivitySnapshot | undefined;
	/** agy's last update between Pi turns. */
	readonly streamedAtMs: number;
}

interface Work {
	readonly tasks: readonly LiveTask[];
	readonly ownTurn: boolean;
	/** An update would end what a new process could not go on with. */
	readonly finite: boolean;
}

const liveTask = (task: BackgroundTask): LiveTask => ({
	taskId: task.taskId,
	...(task.summary ? { label: singleLine(task.summary).trim() } : {}),
	command: singleLine(task.description).trim(),
});

const liveSubagent = ({ conversationId, role, typeName, prompt }: SubagentStatus): LiveTask => ({
	taskId: conversationId,
	label: `subagent ${singleLine(role ?? typeName ?? "").trim()}`.trim(),
	command: singleLine(prompt ?? "").trim(),
});

const liveMember = ({ conversationId, name, role }: SwarmMemberStatus): LiveTask => ({
	taskId: conversationId,
	label: `swarm member ${singleLine(name).trim()} (${singleLine(role).trim()})`,
	command: "",
});

/**
 * agy's work that Pi's end would end too. It keeps a record of it on disk, so that a
 * session can go on after a restart (restart-wake.ts), and it holds an update back
 * while agy does what a new process could not go on with. Standing watchers
 * (`IsDaemon: true`, recurring timers) do not hold: they never end.
 */
export class LiveWork {
	private readonly hold: Pick<UpdateHold, "set" | "release">;
	private readonly records: LiveWorkStore["records"] | undefined;
	private readonly onError: (text: string) => void;
	/** Work from before belongs to an agy process that is gone, also when agy wrote no end for it. */
	private sinceMs = Math.floor(Date.now() / 1_000) * 1_000;
	private seen: Seen | undefined;
	private turn: { readonly key: string; readonly atMs: number } | undefined;
	private heldSinceMs: number | undefined;
	private lost: readonly { readonly task: LiveTask; readonly atMs: number }[] = [];
	private running: readonly LiveTask[] = [];
	private written:
		| { readonly record: LiveWorkRecord; readonly json: string; readonly atMs: number }
		| undefined;
	private failed = false;
	private beat: NodeJS.Timeout | undefined;
	private lossTimer: NodeJS.Timeout | undefined;

	constructor(hold: Pick<UpdateHold, "set" | "release">, store: LiveWorkStore | undefined, onError: (text: string) => void) {
		this.hold = hold;
		this.records = store?.records;
		this.onError = onError;
	}

	update(session: WorkSession, snapshot: ActivitySnapshot | undefined, streamedAtMs = 0): void {
		this.seen = { session, snapshot, streamedAtMs };
		this.look();
	}

	/** Pi ends the session: what runs now ends with it, and the next Pi reads the record. */
	end(): void {
		const { records, written } = this;
		if (records && written) {
			// After agy's own end the last sign of life stays the one from before it.
			const atMs = this.seen?.session.isAlive() ? Date.now() : written.atMs;
			this.disk(() => records.write(written.record.piSessionId, { ...written.record, ended: true }, atMs));
		}
		this.written = undefined;
		this.leave();
	}

	/** The conversation itself is over or left: nothing of it goes on. */
	forget(): void {
		this.drop();
		this.leave();
	}

	private leave(): void {
		clearInterval(this.beat);
		clearTimeout(this.lossTimer);
		this.beat = undefined;
		this.lossTimer = undefined;
		this.seen = undefined;
		this.turn = undefined;
		this.heldSinceMs = undefined;
		this.lost = [];
		this.running = [];
		this.hold.release();
	}

	private look(): void {
		const { seen } = this;
		if (!seen) return;
		const now = Date.now();
		if (!seen.session.isAlive()) {
			// Its work ended with it. The record stays, for a Pi that ends together with it.
			this.sinceMs = now;
			this.holdFor(seen, false, now);
			this.keepLooking(false);
			clearTimeout(this.lossTimer);
			this.lossTimer = undefined;
			this.running = [];
			this.lost = [];
			return;
		}
		const work = this.workOf(seen, now);
		this.holdFor(seen, work.ownTurn || work.finite, now);
		this.noteLosses(work.tasks, seen.snapshot, now);
		const tasks = [...work.tasks, ...this.lost.map(({ task }) => task)];
		if (tasks.length > 0 || work.ownTurn) this.save(seen.session, tasks, work.ownTurn, now);
		else this.drop();
		this.keepLooking(work.tasks.length > 0 || work.ownTurn);
	}

	private keepLooking(busy: boolean): void {
		if (busy === (this.beat !== undefined)) return;
		clearInterval(this.beat);
		this.beat = busy ? setInterval(() => this.look(), BEAT_MS) : undefined;
		this.beat?.unref?.();
	}

	private holdFor({ session }: Seen, busy: boolean, now: number): void {
		this.heldSinceMs = busy ? (this.heldSinceMs ?? now) : undefined;
		this.hold.set(session.piSessionId, this.heldSinceMs !== undefined && now - this.heldSinceMs < HOLD_MAX_MS);
	}

	private workOf({ snapshot, streamedAtMs }: Seen, now: number): Work {
		const tasks = (snapshot?.tasks ?? []).filter((task) => !task.finished && this.isOurs(task.startedAtMs));
		const works = (agent: SubagentStatus | SwarmMemberStatus) =>
			agent.state === "working" && this.isOurs(agent.lastAtMs ?? agent.startedAtMs) && now - (agent.lastAtMs ?? now) < STILL_MS;
		const agents = [
			...(snapshot?.subagents ?? []).filter(works).map(liveSubagent),
			...(snapshot?.swarmMembers ?? []).filter(works).map(liveMember),
		];
		return {
			tasks: [...tasks.map(liveTask), ...agents],
			ownTurn: this.ownTurn(snapshot, streamedAtMs, now),
			finite: agents.length > 0 || tasks.some((task) => !task.daemon && task.kind !== "cron" && now - (task.startedAtMs ?? now) < FINITE_MS),
		};
	}

	private isOurs(startedAtMs: number | undefined): boolean {
		return startedAtMs === undefined || startedAtMs >= this.sinceMs;
	}

	private ownTurn(snapshot: ActivitySnapshot | undefined, streamedAtMs: number, now: number): boolean {
		const turn = snapshot?.runningTurn;
		if (!turn || !this.isOurs(turn.startedAtMs)) return false;
		const key = [turn.startStep, turn.actions.length, turn.texts.length].join(":");
		if (this.turn?.key !== key) this.turn = { key, atMs: now };
		return now - Math.max(this.turn.atMs, streamedAtMs) < STILL_MS;
	}

	/** A task that did not end well can be the start of Pi's own end, so it stays on record for a moment. */
	private noteLosses(running: readonly LiveTask[], snapshot: ActivitySnapshot | undefined, now: number): void {
		const isOver = ({ taskId }: LiveTask) => !running.some((task) => task.taskId === taskId);
		const endedWell = ({ taskId }: LiveTask) => {
			const outcome = snapshot?.tasks.find((task) => task.taskId === taskId)?.finished?.outcome;
			return outcome === "ok" || outcome === "expired";
		};
		const ended = this.running.filter((task) => isOver(task) && !endedWell(task)).map((task) => ({ task, atMs: now }));
		this.running = running;
		this.lost = [...this.lost.filter(({ task, atMs }) => isOver(task) && now - atMs < LOSS_MS), ...ended];
		clearTimeout(this.lossTimer);
		this.lossTimer = this.lost.length > 0 ? setTimeout(() => this.look(), LOSS_MS) : undefined;
		this.lossTimer?.unref?.();
	}

	/** Writes the record when it changed, and otherwise shows a sign of life. */
	private save(session: WorkSession, tasks: readonly LiveTask[], ownTurn: boolean, now: number): void {
		const { records } = this;
		if (!records || !session.interactive) return;
		const { piSessionId, agySessionId } = session;
		const record: LiveWorkRecord = { version: 1, piSessionId, agySessionId, pid: process.pid, ended: false, tasks, ownTurn };
		const recordJson = JSON.stringify(record);
		const isSame = this.written?.json === recordJson;
		if (isSame && now - (this.written?.atMs ?? 0) < TOUCH_MS) return;
		this.disk(() => {
			if (!isSame || !records.touch(piSessionId, record, now)) records.write(piSessionId, record, now);
			this.written = { record, json: recordJson, atMs: now };
		});
	}

	private drop(): void {
		const { records, written } = this;
		if (!records || !written) {
			this.written = undefined;
			return;
		}
		const { piSessionId } = written.record;
		// Another Pi on the same session can have written its own.
		this.disk(() => {
			if (records.read(piSessionId)?.value.pid === process.pid) records.remove(piSessionId);
			this.written = undefined;
		});
	}

	/** A full or read-only disk costs the record, not the session. */
	private disk(action: () => void): void {
		try {
			action();
		} catch (error) {
			if (this.failed) return;
			this.failed = true;
			this.onError(`Antigravity's running tasks could not be noted for a restart: ${error instanceof Error ? error.message : String(error)}`);
		}
	}
}
