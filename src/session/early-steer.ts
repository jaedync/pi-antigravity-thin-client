import * as fs from "node:fs";
import * as path from "node:path";
import type { UserMessage } from "@earendil-works/pi-ai";
import type { AcpPromptBlock } from "../acp/protocol.ts";

/**
 * A steering message typed while Antigravity works. Pi delivers it to the provider only at
 * its next step boundary, which can be later than needed while agy runs a tool. agy acp
 * accepts a second `session/prompt` on a running turn and acts on it at its next model call,
 * so the coordinator sends the text early and later skips Pi's copy of the same message.
 */
export interface QueuedSteer {
	/** Trimmed text as the `input` event saw it. */
	readonly text: string;
	readonly blocks: readonly AcpPromptBlock[];
}

/** Shortest text that may match a longer Pi message by prefix or suffix (after transforms). */
const MIN_AFFIX_MATCH_LENGTH = 12;

/**
 * Only plain text goes early:
 * - Pi expands `/skill:…` and prompt templates after the `input` event, and `!` runs a shell command.
 * - Pi resizes or drops queued images at delivery, so its copy would not match what agy got.
 * Such messages go out at the step boundary instead.
 */
export function isEarlySteerCandidate(text: string, imageCount: number): boolean {
	const trimmed = text.trim();
	return imageCount === 0 && trimmed.length > 0 && !trimmed.startsWith("/") && !trimmed.startsWith("!");
}

export function makeQueuedSteer(text: string): QueuedSteer {
	return { text: text.trim(), blocks: [{ type: "text", text }] };
}

function userText(message: UserMessage): string {
	if (typeof message.content === "string") return message.content.trim();
	return message.content
		.filter((part): part is { type: "text"; text: string } => part.type === "text")
		.map((part) => part.text)
		.join("\n")
		.trim();
}

function hasImages(message: UserMessage): boolean {
	return typeof message.content !== "string" && message.content.some((part) => part.type === "image");
}

/** Equal text, or a longer text that a later input transform wrapped (prefix or suffix). */
export function steerMatches(message: UserMessage, steer: QueuedSteer): boolean {
	if (hasImages(message)) return false;
	const text = userText(message);
	if (text === steer.text) return true;
	if (steer.text.length < MIN_AFFIX_MATCH_LENGTH) return false;
	return text.startsWith(steer.text) || text.endsWith(steer.text);
}

/**
 * Splits the user messages Pi delivers at a step boundary into the ones agy already got
 * (`sent` matches, each used once) and the ones still to send.
 */
export function partitionDeliveredSteers(
	trailingUsers: readonly UserMessage[],
	sent: readonly QueuedSteer[],
): { unsent: UserMessage[]; unmatchedSent: QueuedSteer[] } {
	const remaining = [...sent];
	const unsent: UserMessage[] = [];
	for (const message of trailingUsers) {
		const index = remaining.findIndex((steer) => steerMatches(message, steer));
		if (index >= 0) {
			remaining.splice(index, 1);
		} else {
			unsent.push(message);
		}
	}
	return { unsent, unmatchedSent: remaining };
}

/** Drops queued steers that Pi now delivers itself (they go out the normal way). */
export function withoutDelivered(
	queued: readonly QueuedSteer[],
	delivered: readonly UserMessage[],
): QueuedSteer[] {
	const remaining = [...queued];
	for (const message of delivered) {
		const index = remaining.findIndex((steer) => steerMatches(message, steer));
		if (index >= 0) remaining.splice(index, 1);
	}
	return remaining;
}

export type PiSteeringMode = "all" | "one-at-a-time";

const steeringModeFileCache = new Map<
	string,
	{ ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint; mode: PiSteeringMode | undefined }
>();

function readSteeringModeFrom(file: string): PiSteeringMode | undefined {
	let stat: fs.BigIntStats;
	try {
		stat = fs.statSync(file, { bigint: true });
	} catch {
		steeringModeFileCache.delete(file);
		return undefined; // No settings file at this level.
	}
	const cached = steeringModeFileCache.get(file);
	if (
		cached &&
		cached.ino === stat.ino &&
		cached.size === stat.size &&
		cached.mtimeNs === stat.mtimeNs &&
		cached.ctimeNs === stat.ctimeNs
	) {
		return cached.mode;
	}
	let raw: string;
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch {
		return undefined; // No settings file at this level.
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		steeringModeFileCache.set(file, {
			ino: stat.ino,
			size: stat.size,
			mtimeNs: stat.mtimeNs,
			ctimeNs: stat.ctimeNs,
			mode: undefined,
		});
		return undefined; // Pi itself ignores a settings file it cannot parse.
	}
	let resolved: PiSteeringMode | undefined;
	if (parsed && typeof parsed === "object") {
		const settings = parsed as { steeringMode?: unknown; queueMode?: unknown };
		const mode = settings.steeringMode ?? settings.queueMode;
		resolved = mode === "all" || mode === "one-at-a-time" ? mode : undefined;
	}
	steeringModeFileCache.set(file, {
		ino: stat.ino,
		size: stat.size,
		mtimeNs: stat.mtimeNs,
		ctimeNs: stat.ctimeNs,
		mode: resolved,
	});
	return resolved;
}

/**
 * Pi's `steeringMode` (project `.pi/settings.json` over the global one, default
 * `one-at-a-time`). Early steers are safe only with `all`: then the next step boundary
 * delivers every queued message, so Pi's copy of an early steer always meets the record of it.
 * Pi ignores the project file of a project it does not trust, so this does too.
 */
export function readPiSteeringMode(agentDir: string, cwd: string | undefined, projectTrusted: boolean): PiSteeringMode {
	const project = cwd && projectTrusted ? readSteeringModeFrom(path.join(cwd, ".pi", "settings.json")) : undefined;
	return project ?? readSteeringModeFrom(path.join(agentDir, "settings.json")) ?? "one-at-a-time";
}

/** The parts of Pi's extension context that decide which settings files Pi reads. */
export interface SteeringModeContext {
	readonly cwd?: string;
	isProjectTrusted?(): boolean;
}

/**
 * `readPiSteeringMode` for Pi's current context. A runtime with no trust check loads the
 * project file, as Pi's own runner does by default (`isProjectTrustedFn = () => true`).
 */
export function readPiSteeringModeFor(agentDir: string, context: SteeringModeContext | undefined): PiSteeringMode {
	return readPiSteeringMode(agentDir, context?.cwd, context?.isProjectTrusted?.() ?? true);
}
