import * as fs from "node:fs";
import * as path from "node:path";
import { resolvePiAgentDir } from "../config.ts";

/** A background task or subagent of agy, as the agent needs it to start it again. */
export interface LiveTask {
	readonly taskId: string;
	/** agy's short label for the command, or what a subagent is. */
	readonly label?: string;
	/** The command, or a subagent's task; empty when agy names none. */
	readonly command: string;
}

/** What agy runs for one Pi session, on disk while it runs: a restart ends it, and the next Pi reads it here. */
export interface LiveWorkRecord {
	readonly version: 1;
	readonly piSessionId: string;
	readonly agySessionId: string;
	/** The Pi process that wrote it. */
	readonly pid: number;
	/** That Pi ended the session in order; false while it runs, and after a kill. */
	readonly ended: boolean;
	readonly tasks: readonly LiveTask[];
	/** agy was in a turn of its own. */
	readonly ownTurn: boolean;
}

/** What ended with an earlier Pi, on disk until the agent has read it. */
export interface EndedWorkReport {
	readonly version: 1;
	readonly tasks: readonly LiveTask[];
	readonly ownTurn: boolean;
	/** The last sign of life of that work. */
	readonly endedAtMs: number;
	/** How often a turn was started to tell the agent. */
	readonly attempts: number;
	/** The Pi process that tells it. */
	readonly pid: number;
	/** It goes along with that process's next message. */
	readonly queued: boolean;
}

export interface Found<T> {
	readonly value: T;
	/** For a record, the last sign of life of the work. */
	readonly writtenAtMs: number;
}

/** A session that nobody opened again for this long. */
const FORGOTTEN_MS = 30 * 24 * 60 * 60_000;

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTask(value: unknown): value is LiveTask {
	return (
		isObject(value) &&
		typeof value.taskId === "string" &&
		typeof value.command === "string" &&
		(value.label === undefined || typeof value.label === "string")
	);
}

const holdsWork = (value: unknown): value is Record<string, unknown> =>
	isObject(value) &&
	value.version === 1 &&
	typeof value.pid === "number" &&
	typeof value.ownTurn === "boolean" &&
	Array.isArray(value.tasks) &&
	value.tasks.every(isTask);

const isRecord = (value: unknown): value is LiveWorkRecord =>
	holdsWork(value) &&
	typeof value.piSessionId === "string" &&
	typeof value.agySessionId === "string" &&
	typeof value.ended === "boolean";

const isReport = (value: unknown): value is EndedWorkReport =>
	holdsWork(value) &&
	typeof value.endedAtMs === "number" &&
	typeof value.attempts === "number" &&
	typeof value.queued === "boolean";

const isMissing = (error: unknown): boolean => error instanceof Error && "code" in error && error.code === "ENOENT";

/** One small file per Pi session. */
export class SessionFile<T> {
	private readonly dir: () => string;
	private readonly suffix: string;
	private readonly isValue: (value: unknown) => value is T;

	constructor(dir: () => string, suffix: string, isValue: (value: unknown) => value is T) {
		this.dir = dir;
		this.suffix = suffix;
		this.isValue = isValue;
	}

	private file(piSessionId: string): string {
		return path.join(this.dir(), `${encodeURIComponent(piSessionId)}${this.suffix}`);
	}

	/** The commands can hold what only this user may read. */
	write(piSessionId: string, value: T, atMs: number = Date.now()): void {
		const file = this.file(piSessionId);
		fs.mkdirSync(this.dir(), { recursive: true, mode: 0o700 });
		const temp = `${file}.${process.pid}.tmp`;
		try {
			fs.writeFileSync(temp, JSON.stringify(value), { encoding: "utf8", mode: 0o600 });
			fs.utimesSync(temp, atMs / 1_000, atMs / 1_000);
			fs.renameSync(temp, file);
		} catch (error) {
			fs.rmSync(temp, { force: true });
			throw error;
		}
	}

	/** A sign of life; false when the file is gone or holds something else. */
	touch(piSessionId: string, value: T, atMs: number): boolean {
		const file = this.file(piSessionId);
		try {
			if (fs.readFileSync(file, "utf8") !== JSON.stringify(value)) return false;
			fs.utimesSync(file, atMs / 1_000, atMs / 1_000);
			return true;
		} catch (error) {
			if (isMissing(error)) return false;
			throw error;
		}
	}

	read(piSessionId: string): Found<T> | undefined {
		const file = this.file(piSessionId);
		try {
			const value: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
			return this.isValue(value) ? { value, writtenAtMs: Math.round(fs.statSync(file).mtimeMs) } : undefined;
		} catch (error) {
			if (isMissing(error) || error instanceof SyntaxError) return undefined;
			throw error;
		}
	}

	remove(piSessionId: string): void {
		fs.rmSync(this.file(piSessionId), { force: true });
	}
}

export const liveWorkDir = (): string => path.join(resolvePiAgentDir(), "cache", "antigravity-live-work");

/** The two files of a session. Each has one writer: live-work.ts the record, restart-wake.ts the report. */
export class LiveWorkStore {
	readonly records: SessionFile<LiveWorkRecord>;
	readonly reports: SessionFile<EndedWorkReport>;
	private readonly dir: () => string;

	constructor(dir: () => string) {
		this.dir = dir;
		this.records = new SessionFile(dir, ".json", isRecord);
		this.reports = new SessionFile(dir, ".ended.json", isReport);
	}

	/** Drops the files of sessions that nobody opened again. */
	prune(now: number): void {
		if (!fs.existsSync(this.dir())) return;
		for (const name of fs.readdirSync(this.dir())) {
			const file = path.join(this.dir(), name);
			const stat = fs.statSync(file, { throwIfNoEntry: false });
			if (stat?.isFile() && now - stat.mtimeMs > FORGOTTEN_MS) fs.rmSync(file, { force: true });
		}
	}
}
