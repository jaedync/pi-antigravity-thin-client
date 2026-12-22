import * as os from "node:os";
import type { ExtensionAPI, ExtensionContext, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import { ANTIGRAVITY_PROVIDER_ID } from "../catalog/model-discovery.ts";
import { ThinClientPolicyError } from "../thin-client-policy.ts";
import type { EndedWorkReport, Found, LiveTask, LiveWorkRecord, LiveWorkStore } from "./live-work-store.ts";

/**
 * agy's background work ends with its process, and that ends with Pi: at a restart
 * for an update, a `/reload` or a crash. Then nothing would ever wake the session up
 * again. When the Pi before this one left a record of such work (live-work.ts), this
 * makes a report of it and starts a turn that tells the agent what ended, so it can
 * go on. The report stays on disk until a turn that had it worked.
 */
export const RESTART_WAKE_TYPE = "antigravity-restart";

/** A session opened again later than this waits for its user instead of starting a turn. */
const RECENT_MS = 60 * 60_000;
/** Pi and its other extensions finish their start first. */
const SETTLE_MS = 3_000;
/** A Pi that runs shows a sign of life each minute. */
const ALIVE_MS = 3 * 60_000;
/** Before each further try when the turn failed, for example with no network after a reboot. */
const QUICK_RETRY_MS = [60_000, 10 * 60_000];
/** Then as often as this for a day: a spent quota takes hours to come back. */
const SLOW_RETRY_MS = 60 * 60_000;
const QUICK_ATTEMPTS = QUICK_RETRY_MS.length + 1;
const MAX_ATTEMPTS = QUICK_ATTEMPTS + 24;
/** A Pi that tells of a report is done with it, or writes it again, within this time. */
const TELLING_MS = 15 * 60_000;
/** Pi's end aborts a turn just as Esc does; the session's shutdown comes right after it. */
const ABORT_MS = 2_000;
const MAX_COMMAND_CHARS = 400;
const REFUSED = new ThinClientPolicyError("").message;

const counted = (count: number): string => `${count} background task${count === 1 ? "" : "s"}`;

function taskLines({ taskId, label, command }: LiveTask): string {
	const cut = command.length > MAX_COMMAND_CHARS ? `${command.slice(0, MAX_COMMAND_CHARS - 1)}…` : command;
	return `- ${taskId}: ${[label, cut].filter(Boolean).join("\n  ")}`;
}

/** What the agent reads. */
export function wakeText({ tasks, ownTurn }: Pick<EndedWorkReport, "tasks" | "ownTurn">): string {
	const cutOff = "Pi restarted while you worked on your own, and that cut your work off. Go on from there.";
	if (tasks.length === 0) return cutOff;
	return [
		`${ownTurn ? `${cutOff} The restart also` : "Pi restarted, and that"} ended ${tasks.length} of your background tasks. Nothing wakes you up for them any more.`,
		tasks.map(taskLines).join("\n"),
		"Start again the ones you still need, and look at what came in since they ended. An address or name that this session had for other agents can have changed with the restart: check it first, and tell those who write to you.",
	].join("\n\n");
}

/** Another Pi process that was alive `withinMs` ago. The id can be another program's by now, above all after a reboot. */
function runsElsewhere(pid: number, aliveAtMs: number, withinMs: number, now: number): boolean {
	if (pid === process.pid || now - aliveAtMs > withinMs || aliveAtMs < now - os.uptime() * 1_000) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "EPERM";
	}
}

/** What the agent has to hear: what this Pi's predecessor ran, and what it could not tell the agent itself. */
function merged(untold: EndedWorkReport | undefined, record: Found<LiveWorkRecord> | undefined): EndedWorkReport | undefined {
	if (!record) return untold;
	const { tasks, ownTurn } = record.value;
	const key = (task: LiveTask) => task.command || task.taskId;
	const known = new Set(tasks.map(key));
	return {
		version: 1,
		tasks: [...tasks, ...(untold?.tasks ?? []).filter((task) => !known.has(key(task)))],
		ownTurn: ownTurn || (untold?.ownTurn ?? false),
		endedAtMs: record.writtenAtMs,
		attempts: untold?.attempts ?? 0,
		pid: process.pid,
		queued: false,
	};
}

interface Outcome {
	readonly stopReason: string;
	readonly error: string;
}

/** How the last answer of a run ended. */
function outcomeOf(messages: readonly object[]): Outcome | undefined {
	for (const message of [...messages].reverse()) {
		if (!("role" in message) || message.role !== "assistant" || !("stopReason" in message)) continue;
		const error = "errorMessage" in message && typeof message.errorMessage === "string" ? message.errorMessage : "";
		return { stopReason: String(message.stopReason), error };
	}
	return undefined;
}

const isReport = (message: object): boolean => "customType" in message && message.customType === RESTART_WAKE_TYPE;

interface Open {
	readonly piSessionId: string;
	readonly report: EndedWorkReport;
	/** Pi has the message for a run of its own; Esc can drop it from Pi's queue. */
	readonly sent: boolean;
	/** The run that goes on now has the message. */
	readonly heard: boolean;
	readonly outcome: Outcome | undefined;
}

export class RestartWake {
	private readonly pi: Pick<ExtensionAPI, "sendMessage">;
	private readonly store: LiveWorkStore;
	private readonly now: () => number;
	private timer: NodeJS.Timeout | undefined;
	/** What the agent has yet to hear or to answer. */
	private open: Open | undefined;

	constructor(pi: Pick<ExtensionAPI, "sendMessage">, store: LiveWorkStore, now: () => number = Date.now) {
		this.pi = pi;
		this.store = store;
		this.now = now;
	}

	/** At a session's start: tells the agent what the end of the Pi before this one ended. */
	check(ctx: ExtensionContext, reason: SessionStartEvent["reason"] = "startup"): void {
		this.stop();
		if (!ctx.hasUI || ctx.model?.provider !== ANTIGRAVITY_PROVIDER_ID) return;
		this.guard(ctx, () => {
			const now = this.now();
			this.store.prune(now);
			const piSessionId = ctx.sessionManager.getSessionId();
			const record = this.store.records.read(piSessionId);
			const untold = this.store.reports.read(piSessionId);
			if (record && !record.value.ended && runsElsewhere(record.value.pid, record.writtenAtMs, ALIVE_MS, now)) return;
			if (untold && runsElsewhere(untold.value.pid, untold.writtenAtMs, TELLING_MS, now)) return;
			const report = merged(untold?.value, record);
			if (!report) return;
			this.open = { piSessionId, report, sent: false, heard: false, outcome: undefined };
			if (record && this.keep(report, ctx)) this.store.records.remove(piSessionId);
			// The last try counts too: that turn can have worked for hours before it was cut off.
			const lastAtMs = Math.max(report.endedAtMs, untold?.writtenAtMs ?? 0);
			if (report.queued || now - lastAtMs >= RECENT_MS) this.tellLater(ctx, reason);
			else this.wakeIn(report.attempts < QUICK_ATTEMPTS ? SETTLE_MS : SLOW_RETRY_MS, ctx);
		});
	}

	/** After each try of a run; Pi can start the next one by itself. */
	agentEnded(messages: readonly object[]): void {
		if (!this.open) return;
		this.open = { ...this.open, heard: this.open.heard || messages.some(isReport), outcome: outcomeOf(messages) ?? this.open.outcome };
	}

	/** After a run and all its tries: the agent knows once a run that had the message worked, and a failed one is tried again. */
	agentSettled(ctx: ExtensionContext): void {
		const { open } = this;
		if (!open) return;
		const { sent, heard, outcome, report } = open;
		this.open = { ...open, sent: false, heard: false, outcome: undefined };
		this.guard(ctx, () => {
			const retryMs = QUICK_RETRY_MS[report.attempts - 1] ?? SLOW_RETRY_MS;
			if (!heard || !outcome) {
				if (sent) this.wakeIn(retryMs, ctx);
			} else if (outcome.stopReason === "aborted") this.after(ABORT_MS, ctx, () => this.done());
			else if (outcome.stopReason !== "error" || outcome.error.startsWith(REFUSED)) this.done();
			else if (report.queued) this.queue(report);
			else this.wakeIn(retryMs, ctx);
		});
	}

	stop(): void {
		clearTimeout(this.timer);
		this.timer = undefined;
		this.open = undefined;
	}

	private done(): void {
		const { open } = this;
		this.stop();
		if (open) this.store.reports.remove(open.piSessionId);
	}

	private after(delayMs: number, ctx: ExtensionContext, action: () => void): void {
		clearTimeout(this.timer);
		this.timer = setTimeout(() => this.guard(ctx, action), delayMs);
		this.timer.unref?.();
	}

	private wakeIn(delayMs: number, ctx: ExtensionContext): void {
		if (!this.open) return;
		if (this.open.report.attempts >= MAX_ATTEMPTS) {
			this.tellLater(ctx);
			return;
		}
		this.after(delayMs, ctx, () => {
			if (!this.open) return;
			const report = { ...this.open.report, attempts: this.open.report.attempts + 1, pid: process.pid, queued: false };
			this.open = { ...this.open, report, sent: true };
			this.keep(report, ctx);
			this.pi.sendMessage(this.message(report), { triggerTurn: true, deliverAs: "followUp" });
		});
	}

	/** Pi keeps a queued message over a reload, and drops it with the session. */
	private tellLater(ctx: ExtensionContext, reason?: SessionStartEvent["reason"]): void {
		if (!this.open) return;
		const { report: before } = this.open;
		const report = { ...before, pid: process.pid, queued: true };
		this.open = { ...this.open, report };
		if (reason === "reload" && before.queued && before.pid === process.pid) return;
		this.keep(report, ctx);
		this.queue(report);
		const what = report.tasks.length > 0 ? `${counted(report.tasks.length)} ended with Pi` : "Pi ended while Antigravity worked on its own";
		ctx.ui.notify(`${what}. Antigravity hears of it with your next message.`, "info");
	}

	private queue(report: EndedWorkReport): void {
		this.pi.sendMessage(this.message(report), { deliverAs: "nextTurn" });
	}

	private message(report: EndedWorkReport) {
		return { customType: RESTART_WAKE_TYPE, content: wakeText(report), display: true };
	}

	/** Without room on the disk the agent hears of it all the same, only not after a further restart. */
	private keep(report: EndedWorkReport, ctx: ExtensionContext): boolean {
		return this.guard(ctx, () => {
			if (this.open) this.store.reports.write(this.open.piSessionId, report, this.now());
		});
	}

	/** Says what went wrong; false when something did. Most of this runs in timers, where an error would end Pi. */
	private guard(ctx: ExtensionContext, action: () => void): boolean {
		try {
			action();
			return true;
		} catch (error) {
			const why = error instanceof Error ? error.message : String(error);
			try {
				ctx.ui.notify(`Antigravity could not check for background tasks that ended with Pi: ${why}`, "warning");
			} catch {
				// The session was replaced, and its screen with it.
			}
			return false;
		}
	}
}
