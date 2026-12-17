import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { singleLine } from "./agy-activity.ts";

/**
 * Quiet duration after the last content chunk before switching Pi's working status
 * from "Writing reply..." to a background-wait message when agy holds `session/prompt`
 * open waiting on non-daemon background tasks, subagents, or swarm workers.
 */
export const DEFAULT_BACKGROUND_WAIT_STATUS_DELAY_MS = 2_500;

/**
 * Cross-extension event emitted on `pi.events` when the bridge sets or clears a
 * working-status override (for example while agy waits on background work).
 * Standalone Pi receives `ctx.ui.setWorkingMessage(...)`; `pi-extras` `phase-spinner`
 * can listen to this channel to display the label in the editor top border.
 */
export const WORKING_STATUS_EVENT = "pi-extras:working-status";

export interface WorkingStatusEventPayload {
	readonly sessionId: string | undefined;
	/** Clean status label without trailing ellipsis, or `undefined` to restore phase display. */
	readonly message: string | undefined;
	readonly kind?: "background-wait";
}

export interface TurnBlockingWorkSummary {
	readonly tasks: number;
	readonly subagents: number;
	readonly swarmWorkers: number;
	/** Optional short description when exactly one item is blocking the turn. */
	readonly singleLabel?: string;
	/** True when a boolean-only checker reported blocking work without item counts. */
	readonly unknownCount?: boolean;
}

const MAX_SINGLE_LABEL_CHARS = 36;

function truncateLabel(text: string | undefined): string | undefined {
	if (!text) return undefined;
	const clean = singleLine(text).trim();
	if (!clean) return undefined;
	if (clean.length <= MAX_SINGLE_LABEL_CHARS) return clean;
	return `${clean.slice(0, MAX_SINGLE_LABEL_CHARS - 1)}…`;
}

/**
 * Formats a concise English working status label (without trailing ellipsis) for
 * turn-blocking background work, or `undefined` when nothing is blocking the turn.
 */
export function formatBackgroundWaitLabel(
	summary: TurnBlockingWorkSummary | undefined,
): string | undefined {
	if (!summary) return undefined;
	const total = summary.tasks + summary.subagents + summary.swarmWorkers;
	if (total <= 0) {
		return summary.unknownCount ? "Waiting for background tasks" : undefined;
	}
	const parts: string[] = [];
	if (summary.tasks > 0) {
		parts.push(summary.tasks === 1 ? "1 background task" : `${summary.tasks} background tasks`);
	}
	if (summary.subagents > 0) {
		parts.push(summary.subagents === 1 ? "1 subagent" : `${summary.subagents} subagents`);
	}
	if (summary.swarmWorkers > 0) {
		parts.push(
			summary.swarmWorkers === 1 ? "1 swarm worker" : `${summary.swarmWorkers} swarm workers`,
		);
	}
	const label = total === 1 ? truncateLabel(summary.singleLabel) : undefined;
	return label ? `Waiting for ${parts[0]} (${label})` : `Waiting for ${parts.join(", ")}`;
}

function safeSessionId(ctx: ExtensionContext | undefined): string | undefined {
	try {
		return ctx?.sessionManager?.getSessionId?.();
	} catch {
		return undefined;
	}
}

/**
 * Tracks a single working-status override applied to Pi's UI (`ctx.ui.setWorkingMessage`)
 * and `pi.events` (`WORKING_STATUS_EVENT`). Deduplicates identical updates and only
 * clears when this presenter previously set a status.
 */
export class TurnWaitStatusPresenter {
	private readonly pi: Partial<Pick<ExtensionAPI, "events">>;
	private activeLabel: string | undefined;
	private activeCtx: ExtensionContext | undefined;
	private activeSessionId: string | undefined;

	constructor(pi: Partial<Pick<ExtensionAPI, "events">>) {
		this.pi = pi;
	}

	get currentLabel(): string | undefined {
		return this.activeLabel;
	}

	set(ctx: ExtensionContext | undefined, label: string | undefined): void {
		const normalized = label?.trim() || undefined;
		if (!normalized) {
			this.clear();
			return;
		}
		const sessionId = safeSessionId(ctx);
		if (
			this.activeLabel === normalized &&
			this.activeCtx === ctx &&
			this.activeSessionId === sessionId
		) {
			return;
		}
		if (this.activeCtx && this.activeCtx !== ctx && this.activeLabel !== undefined) {
			this.applyUiMessage(this.activeCtx, undefined);
		}
		this.activeLabel = normalized;
		this.activeCtx = ctx;
		this.activeSessionId = sessionId;
		this.applyUiMessage(ctx, `${normalized}...`);
		this.emitEvent(sessionId, normalized);
	}

	clear(sessionId?: string): void {
		if (this.activeLabel === undefined) return;
		if (sessionId !== undefined && this.activeSessionId !== undefined && this.activeSessionId !== sessionId) {
			return;
		}
		const prevCtx = this.activeCtx;
		const prevSessionId = this.activeSessionId;
		this.activeLabel = undefined;
		this.activeCtx = undefined;
		this.activeSessionId = undefined;
		this.applyUiMessage(prevCtx, undefined);
		this.emitEvent(prevSessionId, undefined);
	}

	private applyUiMessage(ctx: ExtensionContext | undefined, message: string | undefined): void {
		if (!ctx?.hasUI) return;
		if (typeof ctx.ui?.setWorkingMessage !== "function") return;
		try {
			ctx.ui.setWorkingMessage(message);
		} catch {
			// UI state changes must never interrupt streaming.
		}
	}

	private emitEvent(sessionId: string | undefined, message: string | undefined): void {
		try {
			const payload: WorkingStatusEventPayload = {
				sessionId,
				message,
				...(message !== undefined ? { kind: "background-wait" } : {}),
			};
			this.pi.events?.emit(WORKING_STATUS_EVENT, payload);
		} catch {
			// Event bus errors must never interrupt streaming.
		}
	}
}
