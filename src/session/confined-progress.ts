import type { ToolResultMessage, AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import type { AcpPromptBlock } from "../acp/protocol.ts";
import { type AgyPrompt, recordedText, sentText } from "./prompt-mark.ts";
import { computeTranscriptDigest } from "./reconcile.ts";

/**
 * Which of Pi's user messages the agy of a confined session has. Pi's session of a subagent gets no
 * marks (prompt-mark.ts), so its anchor tells it: what agy had at the anchor's checkpoint, and what
 * it has when it records one of the prompts that went out after that. The anchor goes to its file
 * before each prompt, so this is known also after Pi was killed in the middle of a turn.
 */
export interface ConfinedProgress {
	readonly had: FirstMessages;
	readonly sent: readonly SentPrompt[];
}

/** The first `count` user messages of a session. */
export interface FirstMessages {
	readonly count: number;
	readonly digest: string;
}

interface SentPrompt {
	readonly text: string;
	/** What agy has with this prompt. */
	readonly has: FirstMessages;
}

export const usersOf = (messages: readonly (UserMessage | AssistantMessage | ToolResultMessage)[]): UserMessage[] => messages.filter((message) => message.role === "user");

export function firstMessages(users: readonly UserMessage[], count = users.length): FirstMessages {
	return { count, digest: computeTranscriptDigest(users.slice(0, count)) };
}

export const startsWith = (users: readonly UserMessage[], { count, digest }: FirstMessages): boolean => firstMessages(users, count).digest === digest;

export const withPrompt = ({ had, sent }: ConfinedProgress, prompt: readonly AcpPromptBlock[], has: FirstMessages): ConfinedProgress =>
	({ had, sent: [...sent, { text: sentText(prompt), has }] });

/** The user messages that no prompt has taken to agy yet, such as one whose turn was stopped too early. Undefined when an earlier message changed. */
export function notPrompted(users: readonly UserMessage[], { had, sent }: ConfinedProgress): UserMessage[] | undefined {
	const has = sent.at(-1)?.has ?? had;
	return startsWith(users, has) ? users.slice(has.count) : undefined;
}

/** agy answered the newest prompt, so it has all messages, also when its database is behind. */
export function answered({ had, sent }: ConfinedProgress): ConfinedProgress {
	const has = sent.at(-1)?.has ?? had;
	return { had: has, sent: sent.map(({ text }) => ({ text, has })) };
}

const placeOf = (sent: readonly SentPrompt[], prompt: AgyPrompt): number => sent.findLastIndex(({ text }) => text === recordedText(prompt));

/**
 * The progress at a later checkpoint. `recorded`: the prompts that agy's database got between the two, oldest first.
 * While the process of this session writes there, they are ours. Undefined when none went out, so another client prompted agy.
 */
export function progressWhileOurs({ had, sent }: ConfinedProgress, recorded: readonly AgyPrompt[]): ConfinedProgress | undefined {
	if (recorded.length === 0) return { had, sent };
	const known = Math.max(...recorded.map((prompt) => placeOf(sent, prompt)));
	// Without the same text their number tells which one is the newest.
	const at = known === -1 ? Math.min(recorded.length, sent.length) - 1 : known;
	const newest = sent[at];
	return newest && { had: newest.has, sent: sent.slice(at + 1) };
}

/** The same after the process ended. Undefined when another client prompted agy: one of the prompts is not the next one that went out. */
export function progressAfterwards({ had, sent }: ConfinedProgress, recorded: readonly AgyPrompt[]): ConfinedProgress | undefined {
	let left = sent;
	for (const prompt of recorded.toReversed()) {
		const at = placeOf(left, prompt);
		if (at === -1) return undefined;
		left = left.slice(0, at);
	}
	return progressWhileOurs({ had, sent }, recorded);
}
