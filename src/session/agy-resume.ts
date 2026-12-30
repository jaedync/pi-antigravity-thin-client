import * as fs from "node:fs";
import * as path from "node:path";
import { type BridgeConfig, resolveAgyConversationsDir } from "../config.ts";
import { parseRawProtobufFields, type SqliteDbCheckpoint } from "./checkpoint-sync.ts";
import type { AgyPrompt } from "./prompt-mark.ts";
import { openSqliteReadOnly } from "./sqlite-read-only.ts";

/**
 * agy's `steps.step_type` for a prompt sent by a client (`USER_INPUT`). A turn agy
 * takes on its own starts with a `SYSTEM_MESSAGE` step (type 101) instead.
 */
const USER_INPUT_STEP_TYPE = 14;

/**
 * What happened to agy's conversation since Pi stored an anchor for it:
 * - `continued`: unchanged, or only agy itself went on (background tasks, timers,
 *   subagents and the turns they wake). Pi can reattach with `session/resume`.
 * - `prompted`: a client prompt reached the conversation after the anchor, from a later
 *   Pi message on another branch, a forked Pi session or another ACP client. Reattaching
 *   would continue after messages this Pi branch does not show.
 * - `lost`: the conversation is gone, unreadable or shorter than at the anchor.
 */
export type AgyConversationSinceAnchor = "continued" | "prompted" | "lost";

/**
 * Compares agy's conversation with the anchor's checkpoint. Reads agy's database
 * read-only and sends nothing to agy.
 */
export async function checkAgyConversationSinceAnchor(
	config: BridgeConfig,
	agySessionId: string,
	saved: SqliteDbCheckpoint,
	current: SqliteDbCheckpoint | undefined,
): Promise<AgyConversationSinceAnchor> {
	if (
		!current ||
		current.steps < saved.steps ||
		current.generations < saved.generations ||
		current.executions < saved.executions
	) {
		return "lost";
	}
	// Equal counts with another fingerprint are agy's own work too: a step that went to
	// the background changes its status and output when the task ends.
	if (current.steps === saved.steps) {
		return "continued";
	}
	const prompts = await countUserInputStepsSince(config, agySessionId, saved.steps);
	if (prompts === undefined) return "lost";
	return prompts > 0 ? "prompted" : "continued";
}

/** The text blocks of a prompt: `CortexStep` field 19 (user input), field 3 (items), field 1 (text). */
function textsOfPrompt(payload: Uint8Array | null): string[] {
	const inside = (messages: Uint8Array[], field: number) => messages.flatMap(parseRawProtobufFields).flatMap((part) => (part.field === field && part.sub ? [part.sub] : []));
	return inside(inside(inside(payload ? [payload] : [], 19), 3), 1).map((text) => new TextDecoder("utf-8", { ignoreBOM: true }).decode(text));
}

/** The text has "timeout", so Pi tries the request again. */
const DATABASE_LOCKED = "Nothing was sent: timeout, Antigravity's conversation database is locked.";

/** Whether agy's conversation has a step. Undefined when it is not there; throws while its database is locked. */
export async function hasSteps(config: BridgeConfig, agySessionId: string): Promise<boolean | undefined> {
	return readSteps(config, agySessionId, (db) => db.prepare("SELECT 1 FROM steps LIMIT 1").get() !== undefined, DATABASE_LOCKED);
}

/** The prompts that agy got from step `fromStep` on, oldest first. While its database is locked: throws, or undefined with `mayBeLocked`. */
export async function readPromptsSince(config: BridgeConfig, agySessionId: string, fromStep: number, mayBeLocked = false): Promise<AgyPrompt[] | undefined> {
	return readSteps(config, agySessionId, (db) =>
		db.prepare("SELECT idx, step_payload AS payload FROM steps WHERE idx >= ? AND step_type = ? ORDER BY idx").all(fromStep, USER_INPUT_STEP_TYPE)
			.map(({ idx, payload }) => ({ step: Number(idx), texts: textsOfPrompt(payload instanceof Uint8Array ? payload : null) })), mayBeLocked ? undefined : DATABASE_LOCKED);
}

export async function countUserInputStepsSince(
	config: BridgeConfig,
	agySessionId: string,
	fromStep: number,
): Promise<number | undefined> {
	return readSteps(config, agySessionId, (db) => {
		const prompts = db.prepare("SELECT COUNT(*) AS prompts FROM steps WHERE idx >= ? AND step_type = ?").get(fromStep, USER_INPUT_STEP_TYPE)?.prompts;
		return typeof prompts === "number" ? prompts : undefined;
	});
}

/** Undefined when agy's database is not there or cannot be read. `whenLocked` is the error to throw when only a lock is in the way. */
async function readSteps<T>(config: BridgeConfig, agySessionId: string, read: (db: import("node:sqlite").DatabaseSync) => T, whenLocked?: string): Promise<T | undefined> {
	const dbPath = path.join(resolveAgyConversationsDir(config), `${agySessionId}.db`);
	if (!fs.existsSync(dbPath)) return undefined;
	let sqlite: typeof import("node:sqlite");
	try {
		sqlite = await import("node:sqlite");
	} catch {
		return undefined;
	}
	let db: import("node:sqlite").DatabaseSync | undefined;
	try {
		db = openSqliteReadOnly(sqlite, dbPath, 1_500);
		return read(db);
	} catch (error) {
		if (whenLocked && /locked|busy/i.test(String(error))) throw new Error(whenLocked, { cause: error });
		return undefined;
	} finally {
		try {
			db?.close();
		} catch {
			// The read already finished; nothing to clean up.
		}
	}
}
