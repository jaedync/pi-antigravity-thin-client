import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { ANTIGRAVITY_PROVIDER_ID } from "../catalog/model-discovery.ts";
import { AGY_SESSION_ANCHOR_CUSTOM_TYPE, type AgySessionAnchor } from "./checkpoint-sync.ts";

/**
 * Finds agy's conversation by its place in the session, not by its text. An
 * anchor is an entry of the session, so when the newest anchor of the branch has
 * only messages to agy and agy's own turns after it, agy's conversation is the
 * one of this branch. That stays true when a request shows other text than the
 * session did at the anchor (extensions leave out messages of theirs that are
 * out of date or came twice), when Pi's copy was cut (pi-trim.ts), and when Pi
 * was killed in the middle of a turn.
 */
export interface BranchAnchor {
	readonly anchor: AgySessionAnchor;
	/** The entries after the anchor, oldest first. */
	readonly since: readonly SessionEntry[];
}

export function anchorIn(entry: SessionEntry | undefined): AgySessionAnchor | undefined {
	if (entry?.type !== "custom" || entry.customType !== AGY_SESSION_ANCHOR_CUSTOM_TYPE) return undefined;
	const anchor = entry.data as AgySessionAnchor | undefined;
	return anchor?.version === 1 && anchor.agySessionId ? anchor : undefined;
}

/** What a trim of Pi's copy (pi-trim.ts) writes into its compaction entry. */
export interface TrimDetails {
	readonly antigravityTrim: 1;
	readonly agySessionId: string;
}

export function trimDetails(entry: SessionEntry | undefined): TrimDetails | undefined {
	if (entry?.type !== "compaction") return undefined;
	const details = entry.details as Partial<TrimDetails> | undefined;
	return details?.antigravityTrim === 1 && typeof details.agySessionId === "string" ? (details as TrimDetails) : undefined;
}

type MessageEntry = Extract<SessionEntry, { type: "message" }>;

const hasFailed = ({ message }: MessageEntry): boolean => message.role === "assistant" && (message.stopReason === "error" || message.stopReason === "aborted");

/** A failed turn never reached agy, or agy keeps what it did in it. */
const isAgysOrFailed = (entry: MessageEntry): boolean => entry.message.role !== "assistant" || entry.message.provider === ANTIGRAVITY_PROVIDER_ID || hasFailed(entry);

/** Pi leaves out a failed attempt and its tool results before it tries again. */
function isOfFailedTurn(target: MessageEntry, branch: readonly SessionEntry[]): boolean {
	const { message } = target;
	if (message.role !== "toolResult") return hasFailed(target);
	return branch.some((entry) => entry.type === "message" && hasFailed(entry) && entry.message.role === "assistant" && entry.message.content.some((part) => part.type === "toolCall" && part.id === message.toolCallId));
}

/** An extension that changes a message of its own, or Pi's retry; an edited prompt or reply is another conversation. */
function isHarmlessEdit(edit: Extract<SessionEntry, { type: "context_edit" }>, branch: readonly SessionEntry[]): boolean {
	const target = branch.find((entry) => entry.id === edit.targetId);
	return target?.type === "custom_message" || (target?.type === "message" && edit.replacement === null && isOfFailedTurn(target, branch));
}

function keepsConversation(entry: SessionEntry, anchor: AgySessionAnchor, branch: readonly SessionEntry[]): boolean {
	switch (entry.type) {
		case "message": return isAgysOrFailed(entry);
		case "context_edit": return isHarmlessEdit(entry, branch);
		case "compaction": return trimDetails(entry)?.agySessionId === anchor.agySessionId;
		case "branch_summary": return false;
		default: return true;
	}
}

/** The newest anchor of the branch, when all that came after it belongs to agy's conversation. */
export function branchAnchor(branch: readonly SessionEntry[]): BranchAnchor | undefined {
	const at = branch.findLastIndex((entry) => anchorIn(entry) !== undefined);
	const anchor = anchorIn(branch[at]);
	const since = branch.slice(at + 1);
	return anchor && since.every((entry) => keepsConversation(entry, anchor, branch)) ? { anchor, since } : undefined;
}
