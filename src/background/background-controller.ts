import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AcpSessionUpdatePayload } from "../acp/protocol.ts";
import { ANTIGRAVITY_PROVIDER_ID } from "../catalog/model-discovery.ts";
import { type BridgeConfig, resolveAgyAppDataDir } from "../config.ts";
import type { EmptyResultContext } from "../tools/agy-mirror-tools.ts";
import {
	AUTONOMOUS_ENTRY_TYPE,
	BackgroundActivityView,
	isAutonomousEntryData,
	isLiveFresh,
	LIVE_STALE_MS,
	type LiveActivity,
	subagentStartNote,
	toAutonomousEntryData,
} from "../ui/background-activity.ts";
import {
	type ActivitySnapshot,
	AgyActivityWatcher,
	type PendingWorkOptions,
} from "./activity-watcher.ts";
import { type AutonomousTurn, formatDuration, singleLine } from "./agy-activity.ts";
import type { TurnBlockingWorkSummary } from "./turn-wait-status.ts";
import { LiveWork, type WorkSession } from "./live-work.ts";
import type { LiveWorkStore } from "./live-work-store.ts";
import { UpdateHold } from "./update-hold.ts";

const USAGE_FOLLOWUP_POLL_MS = 150;

export interface BackgroundCoordinatorLike {
	readonly config: BridgeConfig;
	getActiveContext(): ExtensionContext | undefined;
	getTelemetrySnapshot(piSessionId: string): { agySessionId?: string };
	isAgySessionAlive(agySessionId: string): boolean;
	isAgyTurnActive?(agySessionId: string): boolean;
	getActiveAgyTurnStartStep?(agySessionId: string): number | undefined;
	getLastAgyTurnStartStep?(agySessionId: string): number | undefined;
	getLastAgyTurnEndStep?(agySessionId: string): number | undefined;
}

interface RecordedStepsCacheEntry {
	readonly steps: Set<number>;
	scannedCount: number;
	lastEntryRef: unknown;
}

/**
 * Returns recorded autonomous start steps for `agySessionId`, scanning only entries
 * appended since the last scan of this `sessionManager` instance (O(1) amortized).
 */
function loadRecordedStartSteps(
	cache: WeakMap<object, Map<string, RecordedStepsCacheEntry>>,
	ctx: ExtensionContext | undefined,
	agySessionId: string,
): Set<number> {
	if (!ctx) return new Set<number>();
	const sm = ctx.sessionManager;
	let byAgy = cache.get(sm);
	if (!byAgy) {
		byAgy = new Map();
		cache.set(sm, byAgy);
	}
	let entry = byAgy.get(agySessionId);
	try {
		const entries = sm.getEntries();
		const canIncrement =
			entry !== undefined &&
			entries.length >= entry.scannedCount &&
			(entry.scannedCount === 0 || entries[entry.scannedCount - 1] === entry.lastEntryRef);
		if (!entry || !canIncrement) {
			entry = { steps: new Set<number>(), scannedCount: 0, lastEntryRef: undefined };
			byAgy.set(agySessionId, entry);
		}
		for (let i = entry.scannedCount; i < entries.length; i++) {
			const item = entries[i];
			if (item.type !== "custom" || item.customType !== AUTONOMOUS_ENTRY_TYPE) continue;
			if (isAutonomousEntryData(item.data) && item.data.agySessionId === agySessionId) {
				entry.steps.add(item.data.startStep);
			}
		}
		entry.scannedCount = entries.length;
		entry.lastEntryRef = entries.length > 0 ? entries[entries.length - 1] : undefined;
		return entry.steps;
	} catch {
		// A replaced session context cannot be read any more; nothing to skip then.
		return entry?.steps ?? new Set<number>();
	}
}

/**
 * Shows what Antigravity does between Pi turns: a live widget for its background
 * tasks and a card in the session for every turn it took on its own. Everything
 * here is local display; nothing is sent to agy or the model.
 */
export class BackgroundActivityController {
	private readonly pi: Pick<ExtensionAPI, "appendEntry">;
	private readonly work: LiveWork;
	private readonly coordinator: BackgroundCoordinatorLike;
	private readonly view = new BackgroundActivityView();
	private readonly recordedStepsCache = new WeakMap<object, Map<string, RecordedStepsCacheEntry>>();
	/** Per agy conversation, the step up to which every turn is over. */
	private readonly overSteps = new Map<string, number>();
	private watcher: AgyActivityWatcher | undefined;
	/** The Pi session of the watched conversation. */
	private session: WorkSession | undefined;
	private snapshot: ActivitySnapshot | undefined;
	private live: LiveActivity | undefined;
	private liveExpiry: NodeJS.Timeout | undefined;
	private usagePollTimer: NodeJS.Timeout | undefined;

	constructor(
		pi: Pick<ExtensionAPI, "appendEntry"> & Partial<Pick<ExtensionAPI, "events">>,
		coordinator: BackgroundCoordinatorLike,
		liveWork?: LiveWorkStore,
	) {
		this.pi = pi;
		this.work = new LiveWork(new UpdateHold(pi), liveWork, (text) => {
			try {
				this.coordinator.getActiveContext()?.ui.notify(text, "warning");
			} catch {
				// The session was replaced, and its screen with it.
			}
		});
		this.coordinator = coordinator;
	}

	private clearUsagePollTimer(): void {
		if (this.usagePollTimer) clearTimeout(this.usagePollTimer);
		this.usagePollTimer = undefined;
	}

	/**
	 * agy's updates while no Pi turn runs (agy >= 1.5.10 sends them right away when
	 * a task, timer or subagent wakes it up): shown live in the widget. The card
	 * with the finished turn still comes from agy's transcript, which marks exactly
	 * where the turn ends.
	 */
	onOutOfTurnUpdate(agySessionId: string, update: AcpSessionUpdatePayload): void {
		this.sync();
		const watcher = this.watcher;
		if (!watcher || watcher.agySessionId !== agySessionId) return;
		const now = Date.now();
		if (update.sessionUpdate === "usage_update") {
			if (!isLiveFresh(this.live, now)) return;
			watcher.poll();
			if (!this.live || this.watcher !== watcher) return;
			this.clearUsagePollTimer();
			this.usagePollTimer = setTimeout(() => {
				this.usagePollTimer = undefined;
				if (this.watcher !== watcher || !this.live) return;
				watcher.poll();
			}, USAGE_FOLLOWUP_POLL_MS);
			this.usagePollTimer.unref?.();
			return;
		}
		const live: LiveActivity = isLiveFresh(this.live, now)
			? this.live
			: { startedAtMs: now, lastAtMs: now, text: "", toolCalls: 0, thinking: false };
		live.lastAtMs = now;
		switch (update.sessionUpdate) {
			case "agent_message_chunk":
				if (update.content.type === "text") {
					live.text = (live.text + update.content.text).slice(-600);
					live.tool = undefined;
					live.thinking = false;
				}
				break;
			case "agent_thought_chunk":
				live.thinking = true;
				break;
			case "tool_call":
				live.toolCalls++;
				live.tool = singleLine(update.title ?? "").trim() || update.kind || "Tool";
				break;
			case "tool_call_update":
				if (update.status === "completed" || update.status === "failed") live.tool = undefined;
				break;
			default:
				break;
		}
		this.live = live;
		if (this.liveExpiry) clearTimeout(this.liveExpiry);
		this.liveExpiry = setTimeout(() => {
			this.liveExpiry = undefined;
			this.live = undefined;
			this.clearUsagePollTimer();
			this.render();
		}, LIVE_STALE_MS + 100);
		this.liveExpiry.unref?.();
		this.render();
	}

	/** Clears live out-of-turn activity (for example when the user starts a new turn). */
	clearLive(): void {
		const hadLive =
			this.live !== undefined ||
			this.liveExpiry !== undefined ||
			this.usagePollTimer !== undefined;
		this.live = undefined;
		if (this.liveExpiry) clearTimeout(this.liveExpiry);
		this.liveExpiry = undefined;
		this.clearUsagePollTimer();
		if (hadLive) {
			this.render();
		}
	}

	/** Follows the agy conversation behind the current Pi session. */
	sync(ctx: ExtensionContext | undefined = this.coordinator.getActiveContext()): void {
		if (!ctx || ctx.model?.provider !== ANTIGRAVITY_PROVIDER_ID) {
			this.stop();
			return;
		}
		let piSessionId: string | undefined;
		try {
			piSessionId = ctx.sessionManager.getSessionId();
		} catch {
			this.stop();
			return;
		}
		const agySessionId = this.coordinator.getTelemetrySnapshot(piSessionId).agySessionId;
		if (!agySessionId) {
			this.stop();
			return;
		}
		if (this.watcher?.agySessionId === agySessionId) return;
		this.stop();
		const recorded = loadRecordedStartSteps(this.recordedStepsCache, ctx, agySessionId);
		const knownOverStep = Math.max(
			this.overSteps.get(agySessionId) ?? -1,
			this.coordinator.getLastAgyTurnEndStep?.(agySessionId) ?? -1,
		);
		if (knownOverStep >= 0) {
			this.overSteps.set(agySessionId, knownOverStep);
		}
		const watcher = new AgyActivityWatcher({
			agySessionId,
			systemDir: path.join(
				resolveAgyAppDataDir(this.coordinator.config),
				"brain",
				agySessionId,
				".system_generated",
			),
			isAlive: () => this.coordinator.isAgySessionAlive(agySessionId),
			isTurnActive: () => Boolean(this.coordinator.isAgyTurnActive?.(agySessionId)),
			getActiveTurnStartStep: () => this.coordinator.getActiveAgyTurnStartStep?.(agySessionId),
			onSnapshot: (snapshot) => {
				if (this.watcher !== watcher) return;
				this.snapshot = snapshot;
				this.render();
			},
			onTurnFinished: (turn) => this.record(agySessionId, turn),
			overStep: knownOverStep >= 0 ? knownOverStep : undefined,
			alreadyRecorded: (startStep) => recorded.has(startStep),
		});
		this.watcher = watcher;
		this.session = {
			piSessionId,
			agySessionId,
			interactive: ctx.hasUI,
			isAlive: () => this.coordinator.isAgySessionAlive(agySessionId),
		};
		watcher.start();
	}

	/** Text for a mirror tool card that agy finished without output. */
	emptyResultNote(context: EmptyResultContext): string | undefined {
		this.sync();
		const watcher = this.watcher;
		if (!watcher || watcher.agySessionId !== context.agySessionId) return undefined;
		if (context.kind === "execute" && context.command) {
			const task = watcher.findCommandTask(context.command);
			if (task) {
				return `⏳ Running in the background as ${task.taskId}. The Antigravity panel above the editor shows its progress and result.`;
			}
		}
		if (context.toolName === "invoke_subagent") {
			return this.subagentNote(context);
		}
		if (context.toolName === "schedule") {
			const timer = watcher.latestTimer();
			if (timer) {
				const duration = timer.timerSeconds !== undefined ? formatDuration(timer.timerSeconds) : "?";
				return `⏰ Timer set for ${duration} (${timer.taskId}). When it expires, Antigravity continues on its own.`;
			}
		}
		return undefined;
	}

	/** Card text for `invoke_subagent`: who runs, on which model, with which task. */
	private subagentNote(context: EmptyResultContext): string {
		const args = context.args;
		const role = typeof args.agentRole === "string" ? args.agentRole : undefined;
		const single = typeof args.agentCount !== "number" || args.agentCount <= 1;
		return subagentStartNote(args, single ? this.watcher?.findSubagent(role) : undefined);
	}

	/**
	 * Reuses the active incremental watcher to report whether agy has turn-blocking
	 * background work (non-daemon tasks/timers, working subagents, working swarm workers).
	 * Returns `undefined` when this controller is not currently watching `agySessionId`.
	 */
	hasTurnBlockingWork(agySessionId: string): boolean | undefined {
		const watcher = this.watcher;
		if (!watcher || watcher.agySessionId !== agySessionId) return undefined;
		try {
			return watcher.hasPendingWork({
				includeDaemons: false,
				includeParkedSwarm: false,
				includeRunningTurns: false,
			});
		} catch {
			return false;
		}
	}

	/**
	 * Reuses the active incremental watcher to report counts and an optional label for
	 * turn-blocking background work. Returns `undefined` when not watching `agySessionId`.
	 */
	turnBlockingWorkSummary(agySessionId: string): TurnBlockingWorkSummary | undefined {
		const watcher = this.watcher;
		if (!watcher || watcher.agySessionId !== agySessionId) return undefined;
		try {
			return watcher.turnBlockingWorkSummary();
		} catch {
			return { tasks: 0, subagents: 0, swarmWorkers: 0 };
		}
	}

	/**
	 * Reuses the active incremental watcher to report whether agy has ANY pending background
	 * work (including daemons, parked swarm workers, and autonomous turns) for idle release.
	 * Returns `undefined` when not watching `agySessionId`.
	 */
	hasPendingWork(agySessionId: string, options?: PendingWorkOptions): boolean | undefined {
		const watcher = this.watcher;
		if (!watcher || watcher.agySessionId !== agySessionId) return undefined;
		try {
			return watcher.hasPendingWork(options);
		} catch {
			return true;
		}
	}

	/**
	 * Marks turns already present in the transcript when a Pi-owned ACP turn ends so
	 * work that streamed live inside `session/prompt` (agy >= 1.5.20) is never duplicated
	 * as an out-of-turn autonomous card.
	 */
	noteTurnEnded(agySessionId: string): void {
		const coveredStep = this.coordinator.getLastAgyTurnEndStep?.(agySessionId);
		const turnStartStep = this.coordinator.getLastAgyTurnStartStep?.(agySessionId);
		const prev = this.overSteps.get(agySessionId) ?? -1;
		const watcher = this.watcher;
		if (watcher && watcher.agySessionId === agySessionId) {
			const suppressed = watcher.suppressKnownTurns(coveredStep, turnStartStep);
			this.overSteps.set(agySessionId, Math.max(prev, suppressed));
			return;
		}
		if (coveredStep !== undefined) {
			this.overSteps.set(agySessionId, Math.max(prev, coveredStep));
		}
	}

	/** Pi ends the session, and agy's process with it: what runs now is on record for the next Pi. */
	end(): void {
		try {
			this.watcher?.poll();
		} finally {
			this.work.end();
			this.stop();
		}
	}

	stop(): void {
		this.watcher?.stop();
		this.watcher = undefined;
		this.snapshot = undefined;
		this.live = undefined;
		if (this.liveExpiry) clearTimeout(this.liveExpiry);
		this.liveExpiry = undefined;
		this.clearUsagePollTimer();
		this.work.forget();
		this.view.clear();
	}

	private render(): void {
		const watcher = this.watcher;
		if (!watcher) return;
		if (this.session) this.work.update(this.session, this.snapshot, this.live?.lastAtMs);
		const ctx = this.coordinator.getActiveContext();
		if (!ctx || ctx.model?.provider !== ANTIGRAVITY_PROVIDER_ID) {
			this.view.clear();
			return;
		}
		const base: ActivitySnapshot = this.snapshot ?? {
			agySessionId: watcher.agySessionId,
			tasks: [],
			logTails: new Map(),
		};
		this.view.show(ctx, { ...base, live: this.live });
	}

	private record(agySessionId: string, turn: AutonomousTurn): void {
		if (this.watcher?.agySessionId !== agySessionId) return;
		if (this.coordinator.isAgyTurnActive?.(agySessionId)) {
			const activeStart = this.coordinator.getActiveAgyTurnStartStep?.(agySessionId);
			if (activeStart === undefined || turn.startStep > activeStart) return;
		}
		const coveredStep = this.coordinator.getLastAgyTurnEndStep?.(agySessionId);
		const lastTurnStart = this.coordinator.getLastAgyTurnStartStep?.(agySessionId);
		if (
			coveredStep !== undefined &&
			turn.startStep <= coveredStep &&
			(lastTurnStart === undefined || turn.startStep > lastTurnStart)
		) {
			return;
		}
		const ctx = this.coordinator.getActiveContext();
		if (!ctx || ctx.model?.provider !== ANTIGRAVITY_PROVIDER_ID) return;
		let piSessionId: string | undefined;
		try {
			piSessionId = ctx.sessionManager.getSessionId();
		} catch {
			return;
		}
		if (this.coordinator.getTelemetrySnapshot(piSessionId).agySessionId !== agySessionId) {
			return;
		}
		// The finished turn replaces the live line.
		if (this.live && (turn.endedAtMs ?? Date.now()) >= this.live.startedAtMs - 5_000) {
			this.live = undefined;
			if (this.liveExpiry) clearTimeout(this.liveExpiry);
			this.liveExpiry = undefined;
			this.clearUsagePollTimer();
			this.render();
		}
		this.pi.appendEntry(AUTONOMOUS_ENTRY_TYPE, toAutonomousEntryData(agySessionId, turn));
		this.recordedStepsCache.get(ctx.sessionManager)?.get(agySessionId)?.steps.add(turn.startStep);
		if (ctx.hasUI) {
			ctx.ui.notify("Antigravity continued on its own", "info");
		}
	}
}
