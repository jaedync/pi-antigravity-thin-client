import { type CompactionEntryDraft, convertToLlm, type ProjectedSessionEntry, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { branchAnchor, type TrimDetails } from "./branch-anchor.ts";
import { isFailedReply } from "../thin-client-policy.ts";
import { extractVisibleMessages } from "./reconcile.ts";

/**
 * Antigravity keeps and shortens its own memory of a conversation, so Pi never
 * reaches the size at which it compacts. But Pi copies all messages of the
 * conversation several times for each step, so a session that runs for days gets
 * slow. This cuts Pi's copy to the newest messages with a compaction entry that no
 * model writes, also between two steps of a turn: a turn can run for days too.
 * Antigravity's conversation is not touched, and nothing of the note goes to it.
 * The session file keeps every message, and the anchor by which the client finds
 * agy's conversation again (branch-anchor.ts).
 */
export const TRIM_ABOVE_MESSAGES = 800;
export const KEEP_MESSAGES = 200;

const SUMMARY = "Pi shows only the newest messages of this conversation, to stay fast. Antigravity remembers the conversation itself, and the session file has every message.";

export interface Trim extends CompactionEntryDraft {
	readonly firstKeptEntryId: string;
	readonly details: TrimDetails;
}

type VisibleMessage = ReturnType<typeof extractVisibleMessages>[number];

interface Shown {
	readonly entry: SessionEntry;
	readonly message: VisibleMessage;
}

/** What a request shows up to agy's last reply that did not fail, with the entry that each message is from. What comes after it can wait for the next prompt, so it is not cut. */
function shownToAgy(entries: readonly ProjectedSessionEntry[]): Shown[] {
	const shown = entries.flatMap(({ sourceEntry, messages }) => extractVisibleMessages(convertToLlm(messages)).map((message) => ({ entry: sourceEntry, message })));
	return shown.slice(0, shown.findLastIndex(({ message }) => message.role === "assistant" && !isFailedReply(message)) + 1);
}

/** The entry to keep from: a prompt, or in a very long turn any message but a tool result, whose call would be gone. */
function firstKept(shown: readonly Shown[]): string | undefined {
	for (let i = shown.length - KEEP_MESSAGES; i > 0; i--) {
		const { entry, message } = shown[i];
		if (entry.type === "compaction") return undefined;
		const long = shown.length - i >= 2 * KEEP_MESSAGES;
		if ((entry.type === "message" && message.role === "user") || (long && message.role !== "toolResult")) return entry.id;
	}
	return undefined;
}

/** The cut for `/compact`; undefined when there is nothing to cut, or when the branch has no anchor: agy's conversation could not be found again. */
export function trimNow(branch: readonly SessionEntry[], entries: readonly ProjectedSessionEntry[]): Trim | undefined {
	const anchor = branchAnchor(branch)?.anchor;
	const firstKeptEntryId = anchor && firstKept(shownToAgy(entries));
	return firstKeptEntryId === undefined ? undefined : { type: "compaction", summary: SUMMARY, firstKeptEntryId, details: { antigravityTrim: 1, agySessionId: anchor!.agySessionId } };
}

/** The cut after a step, when Pi's copy got long. */
export function trimWhenLong(branch: readonly SessionEntry[], entries: readonly ProjectedSessionEntry[]): Trim | undefined {
	return shownToAgy(entries).length > TRIM_ABOVE_MESSAGES ? trimNow(branch, entries) : undefined;
}
