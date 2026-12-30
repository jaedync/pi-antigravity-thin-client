/**
 * Fork: stops the agy process of a Pi session that has been quiet for a while, or recycles an
 * anchored idle worker process between turns when its RSS or uptime exceeds configured bounds.
 *
 * Every `agy acp` process keeps the sign-ins of Antigravity's MCP servers in memory. Servers
 * that rotate refresh tokens revoke the whole sign-in when an outdated refresh token comes
 * back, and agy processes that slept for hours hold exactly such tokens. A process started for
 * the next prompt reads the current sign-in instead. The conversation continues through its turn
 * anchor (`session/resume`), as after a Pi restart.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { AgyActivityWatcher, type PendingWorkOptions } from "../background/activity-watcher.ts";
import { type BridgeConfig, resolveAgyAppDataDir } from "../config.ts";

/** How often the idle check runs. */
export const IDLE_RELEASE_SWEEP_MS = 60_000;

/** A process that needs too much memory soon after its start needs it for its conversation, and so does the next one. */
export const RECYCLE_RSS_MIN_AGE_MS = 30 * 60_000;

/** Default staleness TTL (2 hours) for silent running turns and silent working subagents. */
export const DEFAULT_STALE_SILENT_WORK_MS = 2 * 60 * 60 * 1000;

const PENDING_WORK_CACHE_MAX = 64;

interface PendingWorkCacheEntry {
	signature: string;
	result: boolean;
	validUntilMs: number;
	childIds: string[];
	subagentFiles: string[];
}

const pendingWorkCache = new Map<string, PendingWorkCacheEntry>();

/** Clears the mtime-keyed cache used by `agyHasPendingWork` (mainly for tests). */
export function clearAgyPendingWorkCache(): void {
	pendingWorkCache.clear();
}

function statToken(targetPath: string): string {
	try {
		const st = fs.statSync(targetPath, { bigint: true });
		return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
	} catch {
		return "-";
	}
}

function computeSystemDirSignature(
	systemDir: string,
	childIds: readonly string[],
	subagentFiles: readonly string[],
): string {
	const subagentsDir = path.join(systemDir, "subagents");
	const parts = [
		statToken(path.join(systemDir, "logs")),
		statToken(path.join(systemDir, "logs", "transcript.jsonl")),
		statToken(path.join(systemDir, "logs", "transcript_full.jsonl")),
		statToken(path.join(systemDir, "messages")),
		statToken(subagentsDir),
		statToken(path.join(systemDir, "swarm", "members.json")),
	];
	for (const name of subagentFiles) {
		parts.push(name, statToken(path.join(subagentsDir, name)));
	}
	const brainDir = path.dirname(path.dirname(systemDir));
	for (const childId of childIds) {
		const childSys = path.join(brainDir, childId, ".system_generated");
		parts.push(
			childId,
			statToken(path.join(childSys, "logs")),
			statToken(path.join(childSys, "logs", "transcript.jsonl")),
			statToken(path.join(childSys, "logs", "transcript_full.jsonl")),
			statToken(path.join(childSys, "messages")),
		);
	}
	return parts.join("|");
}

/** Fork: agy's launcher and its worker share the pages of the program, so `VmRSS` counts about 300 MB twice. */
function readSingleProcessRssBytes(pid: number): number | undefined {
	try {
		const kb = /^Pss:\s+(\d+)\s+kB$/m.exec(fs.readFileSync(`/proc/${pid}/smaps_rollup`, "utf8"))?.[1];
		return kb === undefined ? undefined : Number(kb) * 1024;
	} catch {
		return undefined;
	}
}

/**
 * Reads the resident memory in bytes, with shared pages counted once, for `rootPid` and any non-zombie processes in its
 * process group (`pgrp === rootPid`) or direct children (`ppid === rootPid`).
 * Returns `undefined` on non-Linux platforms or when `/proc/<rootPid>/smaps_rollup` is unavailable.
 */
export function readProcessGroupRssBytes(rootPid: number): number | undefined {
	if (process.platform !== "linux" || !Number.isInteger(rootPid) || rootPid <= 0) {
		return undefined;
	}
	const rootRss = readSingleProcessRssBytes(rootPid);
	if (rootRss === undefined) {
		return undefined;
	}
	let totalBytes = rootRss;
	let procEntries: string[];
	try {
		procEntries = fs.readdirSync("/proc");
	} catch {
		return totalBytes;
	}
	for (const name of procEntries) {
		if (!/^\d+$/.test(name)) continue;
		const pid = Number(name);
		if (pid === rootPid) continue;
		try {
			const statLine = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
			const rparen = statLine.lastIndexOf(")");
			if (rparen === -1) continue;
			const fields = statLine.slice(rparen + 2).split(" ");
			const state = fields[0];
			if (state === "Z") continue;
			const ppid = Number(fields[1]);
			const pgrp = Number(fields[2]);
			if (pgrp === rootPid || ppid === rootPid) {
				const childRss = readSingleProcessRssBytes(pid);
				if (childRss !== undefined) {
					totalBytes += childRss;
				}
			}
		} catch {
			// Process exited between readdirSync and readFileSync; ignore.
		}
	}
	return totalBytes;
}

export interface AgyPendingWorkCheckOptions extends PendingWorkOptions {
	/** Fallback value when reading `.system_generated/` throws (default `true`, safe for idle release). */
	onReadError?: boolean;
}

/**
 * True while agy still works in this conversation without a prompt from Pi: an unfinished
 * background command, timer or cron task, a turn it takes on its own, or a working subagent or
 * swarm member. Stopping the process would end that work. Read errors default to `true`.
 *
 * Results are cached by `.system_generated/logs` (and sibling activity directory) mtime/size
 * so idle sweeps do not repeatedly re-read multi-megabyte transcripts when nothing changed.
 */
export function agyHasPendingWork(
	config: BridgeConfig,
	agySessionId: string,
	options: AgyPendingWorkCheckOptions = {},
): boolean {
	try {
		const systemDir = path.join(
			resolveAgyAppDataDir(config),
			"brain",
			agySessionId,
			".system_generated",
		);
		const includeDaemons = options.includeDaemons ?? true;
		const includeParkedSwarm = options.includeParkedSwarm ?? true;
		const includeRunningTurns = options.includeRunningTurns ?? true;
		const staleSilentMs =
			typeof options.staleSilentMs === "number" && options.staleSilentMs > 0
				? options.staleSilentMs
				: 0;
		const nowMs = options.nowMs ?? Date.now();
		const cacheKey = `${systemDir}|${includeDaemons ? 1 : 0}|${includeParkedSwarm ? 1 : 0}|${includeRunningTurns ? 1 : 0}|${staleSilentMs}`;

		const cached = pendingWorkCache.get(cacheKey);
		if (cached && nowMs < cached.validUntilMs) {
			const currentSig = computeSystemDirSignature(
				systemDir,
				cached.childIds,
				cached.subagentFiles,
			);
			if (currentSig === cached.signature) {
				// Refresh LRU order.
				pendingWorkCache.delete(cacheKey);
				pendingWorkCache.set(cacheKey, cached);
				return cached.result;
			}
		}

		const watcher = new AgyActivityWatcher({
			agySessionId,
			systemDir,
			isAlive: () => true,
			onSnapshot: () => {},
			onTurnFinished: () => {},
			preferShortTranscript: true,
		});
		const inspected = watcher.inspectPendingWork({
			includeDaemons,
			includeParkedSwarm,
			includeRunningTurns,
			staleSilentMs,
			nowMs,
		});
		const signature = computeSystemDirSignature(
			systemDir,
			inspected.childIds,
			inspected.subagentFiles,
		);
		if (pendingWorkCache.size >= PENDING_WORK_CACHE_MAX) {
			const oldestKey = pendingWorkCache.keys().next().value;
			if (oldestKey !== undefined) {
				pendingWorkCache.delete(oldestKey);
			}
		}
		pendingWorkCache.set(cacheKey, {
			signature,
			result: inspected.pending,
			validUntilMs: inspected.validUntilMs,
			childIds: inspected.childIds,
			subagentFiles: inspected.subagentFiles,
		});
		return inspected.pending;
	} catch {
		return options.onReadError ?? true;
	}
}

export interface IdleReleaseTarget {
	releaseIdleAgyProcesses(options: { idleMs: number }): Promise<number>;
}

/** Runs the idle check every `IDLE_RELEASE_SWEEP_MS` while `idleMinutes()` is above 0 and live processes exist. */
export class IdleAgyReleaser {
	private timer: NodeJS.Timeout | undefined;
	private running = false;
	private readonly target: IdleReleaseTarget;
	private readonly idleMinutes: () => number;
	private readonly hasProcesses?: () => boolean;

	constructor(
		target: IdleReleaseTarget,
		idleMinutes: () => number,
		hasProcesses?: () => boolean,
	) {
		this.target = target;
		this.idleMinutes = idleMinutes;
		this.hasProcesses = hasProcesses;
	}

	get isActive(): boolean {
		return this.timer !== undefined;
	}

	start(): void {
		if (this.timer) return;
		if (this.idleMinutes() <= 0) return;
		if (this.hasProcesses && !this.hasProcesses()) return;
		const handle = setInterval(() => {
			this.sweep()
				.then(() => {
					if (
						this.timer === handle &&
						(this.idleMinutes() <= 0 || (this.hasProcesses && !this.hasProcesses()))
					) {
						this.stop();
					}
				})
				.catch(() => {});
		}, IDLE_RELEASE_SWEEP_MS);
		handle.unref?.();
		this.timer = handle;
	}

	ensureRunning(): void {
		if (this.idleMinutes() <= 0) return;
		this.start();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}

	/** One idle check; overlapping calls are skipped. */
	async sweep(): Promise<number> {
		const minutes = this.idleMinutes();
		if (this.running || minutes <= 0) return 0;
		this.running = true;
		try {
			return await this.target.releaseIdleAgyProcesses({ idleMs: minutes * 60_000 });
		} finally {
			this.running = false;
		}
	}
}
