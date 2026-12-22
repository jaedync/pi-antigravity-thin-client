import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * pi-extras moves an idle session to a new version with a reload or a restart,
 * and both end the agy process. Pi looks idle while agy takes a turn of its own
 * (a watcher fired) or its finite tasks run, so this asks the update to wait
 * (live-work.ts decides when). Without pi-extras nobody listens.
 */
export const UPDATE_HOLD_EVENT = "pi-extras:update-hold";
export const UPDATE_HOLD_REQUEST_EVENT = "pi-extras:update-hold-request";

const SOURCE = "antigravity";
/** Shown in pi-extras' status line: "update ready: waits for …". */
const WAITS_FOR = "Antigravity's background work";

export class UpdateHold {
	private readonly events: ExtensionAPI["events"] | undefined;
	/** The Pi session that waits; undefined when none does. */
	private held: string | undefined;

	constructor(pi: Partial<Pick<ExtensionAPI, "events">>) {
		this.events = pi.events;
		this.events?.on(UPDATE_HOLD_REQUEST_EVENT, (data) => {
			if (this.held === undefined || typeof data !== "object" || data === null) return;
			if ("sessionId" in data && data.sessionId === this.held) this.emit(this.held, WAITS_FOR);
		});
	}

	set(sessionId: string, busy: boolean): void {
		if (busy && this.held === sessionId) return;
		this.release();
		if (!busy) return;
		this.held = sessionId;
		this.emit(sessionId, WAITS_FOR);
	}

	release(): void {
		const { held } = this;
		this.held = undefined;
		if (held !== undefined) this.emit(held, undefined);
	}

	private emit(sessionId: string, waitsFor: string | undefined): void {
		this.events?.emit(UPDATE_HOLD_EVENT, { sessionId, source: SOURCE, waitsFor });
	}
}
