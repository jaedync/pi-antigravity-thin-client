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

/**
 * The progress at a later checkpoint. `recorded`: the prompts that agy's database got between the two, oldest first.
 * Undefined when the newest one is not one that went out. `isOurs`: only this Pi can have sent it, so without the same
 * text their number tells which one it is.
 */
export function progressAfter({ had, sent }: ConfinedProgress, recorded: readonly AgyPrompt[], isOurs = false): ConfinedProgress | undefined {
	if (recorded.length === 0) return { had, sent };
	const places = recorded.map((prompt) => sent.findLastIndex(({ text }) => text === recordedText(prompt)));
	const at = places.at(-1) !== -1 ? Math.max(...places) : isOurs ? recorded.length - 1 : -1;
	const last = sent[at];
	return last && { had: last.has, sent: sent.slice(at + 1) };
}
