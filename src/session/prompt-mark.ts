import { createHash } from "node:crypto";
import type { Message, UserMessage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { AcpPromptBlock } from "../acp/protocol.ts";
import { isFailedReply, trailingUserMessages } from "../thin-client-policy.ts";
import type { BranchAnchor } from "./branch-anchor.ts";
import { convertUserMessagesToPromptBlocks } from "./reconcile.ts";

/**
 * A mark goes into the branch before each prompt that goes to agy, with a digest of
 * each block. Agy's database has the text blocks as they were sent. Together they
 * tell which messages of the branch agy has, after Pi was killed in the middle of a
 * turn, and whether another branch, another Pi session or another client prompted
 * agy: its prompt has no mark here.
 */
export const AGY_PROMPT_CUSTOM_TYPE = "antigravity-acp-prompt";
export interface AgyPromptMark {
	readonly version: 1;
	readonly agySessionId: string;
	readonly blocks: readonly string[];
	/** agy's last step before the prompt; -1 when it has none, or it could not be read. */
	readonly afterStep: number;
	/** A steering message that went out before Pi put it in its session (early-steer.ts). */
	readonly early?: true;
}

/** A prompt in agy's database: its step and its text blocks. */
export interface AgyPrompt {
	readonly step: number;
	readonly texts: readonly string[];
}

type VisibleMessage = Exclude<Message, { role: "system" }>;

const IMAGE = "image:";
const hash = (value: string): string => createHash("sha256").update(value).digest("hex").slice(0, 16);
const digests = (blocks: readonly AcpPromptBlock[]): string[] => blocks.map((block) => (block.type === "text" ? hash(block.text) : IMAGE + hash(JSON.stringify(block))));
const digestsOf = (content: UserMessage["content"]): string => digests(convertUserMessagesToPromptBlocks([{ role: "user", content, timestamp: 0 }])).join();

const textsIn = (blocks: readonly string[]): string => blocks.filter((block) => !block.startsWith(IMAGE)).join();
/** The text of a prompt as Pi sends it, and as agy's database has it: equal for the same prompt. */
export const sentText = (prompt: readonly AcpPromptBlock[]): string => textsIn(digests(prompt));
export const recordedText = ({ texts }: Pick<AgyPrompt, "texts">): string => texts.map(hash).join();

export const promptMark = (agySessionId: string, prompt: readonly AcpPromptBlock[], afterStep: number, early: boolean): AgyPromptMark =>
	({ version: 1, agySessionId, blocks: digests(prompt), afterStep, ...(early ? { early } : {}) });

function markOf(entry: SessionEntry, agySessionId: string): AgyPromptMark | undefined {
	if (entry.type !== "custom" || entry.customType !== AGY_PROMPT_CUSTOM_TYPE) return undefined;
	const mark = entry.data as AgyPromptMark | undefined;
	return mark?.version === 1 && mark.agySessionId === agySessionId ? mark : undefined;
}

/** Whether a prompt went out to this agy conversation. */
export const hasMark = (branch: readonly SessionEntry[], agySessionId: string): boolean => branch.some((entry) => markOf(entry, agySessionId) !== undefined);

function userContentOf(entry: SessionEntry): UserMessage["content"] | undefined {
	if (entry.type === "custom_message") return entry.content;
	return entry.type === "message" && entry.message.role === "user" ? entry.message.content : undefined;
}

/**
 * What the branch tells about the prompts to agy, with places in the branch: the
 * marks, which of them are open (no reply answers them), and the user messages
 * after the last answer.
 */
function readBranch(branch: readonly SessionEntry[], { anchor, since }: BranchAnchor) {
	// Pi leaves out a failed reply before it tries again, and an extension a message of its own.
	const leftOut = new Set(branch.flatMap((entry) => (entry.type === "context_edit" && entry.replacement === null ? [entry.targetId] : [])));
	const sinceAt = branch.length - since.length;
	const checkpoint = anchor.dbCheckpoint?.steps;
	const reply = branch.findLastIndex((entry) => entry.type === "message" && entry.message.role === "assistant" && !isFailedReply(entry.message) && !leftOut.has(entry.id));
	const marks = branch.flatMap((entry, place) => {
		const mark = markOf(entry, anchor.agySessionId);
		if (!mark) return [];
		return [{ ...mark, texts: textsIn(mark.blocks), place, open: place > reply, isBeforeAnchor: place < sinceAt }];
	});
	const messages = branch.flatMap((entry, place) => {
		const content = place > reply && !leftOut.has(entry.id) ? userContentOf(entry) : undefined;
		if (content === undefined) return [];
		// An extension can edit a message of its own; agy may have the text from before an edit.
		const texts = [content, ...branch.flatMap((edit) => (edit.type === "context_edit" && edit.targetId === entry.id && edit.replacement ? [edit.replacement.content as UserMessage["content"]] : []))].map(digestsOf);
		return [{ place, blocks: texts.at(-1)!, texts }];
	});
	// Agy's database tells what it got after the anchor. Nothing tells it of a message from before both the
	// anchor and the first mark: an older version, which wrote none, sent it.
	const firstAt = branch.findIndex((entry) => markOf(entry, anchor.agySessionId));
	const first = firstAt === -1 ? undefined : markOf(branch[firstAt]!, anchor.agySessionId);
	const isRecorded = (message: (typeof messages)[number] | undefined): boolean =>
		message !== undefined && ((checkpoint !== undefined && message.place >= sinceAt) || (first !== undefined && (message.place > firstAt || message.texts.some((text) => first.blocks.join().includes(text)))));
	return { marks, messages, isRecorded };
}

type PlacedMark = ReturnType<typeof readBranch>["marks"][number];

/** Finds the mark of each prompt, newest first. Both have the order in which the prompts went out, but agy may not have each one. */
function pairUp(prompts: readonly AgyPrompt[], marks: readonly PlacedMark[]) {
	let left = marks.length;
	return prompts.toReversed().map(({ step, texts }) => {
		const sent = recordedText({ texts });
		const found = marks.slice(0, left).findLastIndex((mark) => mark.afterStep < step && mark.texts === sent);
		if (found !== -1) left = found;
		return { step, sent, mark: found === -1 ? undefined : marks[found] };
	});
}

/**
 * The user messages of a request that agy does not have yet: of those after the last
 * reply that did not fail. When agy has all of them, Pi tries the newest prompt again.
 * `mayStillWrite`: the agy that got the last prompt lives. Then a prompt that went out counts
 * as arrived, because its database can be behind. Only when agy has ended is the database complete.
 * `readPrompts` gives what agy's database has from a step on, oldest first. Undefined
 * when agy got a prompt after the anchor that is not of this branch, or it cannot be read.
 */
export async function unsentMessages(
	request: readonly VisibleMessage[],
	branch: readonly SessionEntry[],
	at: BranchAnchor,
	readPrompts: (fromStep: number) => Promise<readonly AgyPrompt[] | undefined>,
	mayStillWrite = false,
): Promise<readonly UserMessage[] | undefined> {
	const { marks, messages, isRecorded } = readBranch(branch, at);
	const anchored = at.anchor.dbCheckpoint?.steps ?? Number.MAX_SAFE_INTEGER;
	const readPairs = async (fromStep: number) => {
		const prompts = await readPrompts(fromStep);
		return prompts && pairUp(prompts, marks);
	};
	const pairs = await readPairs(Math.min(anchored, ...marks.flatMap(({ open, afterStep }) => (open ? [afterStep + 1] : []))));
	if (!pairs) return undefined;
	const sinceAnchor = pairs.flatMap(({ step, mark }) => (step >= anchored ? [mark] : []));
	if (sinceAnchor.includes(undefined)) return undefined;
	// Agy can write a prompt to its database only after the turn's anchor. But when another prompt of this
	// branch then has no mark left, the new one took the mark of a prompt that never arrived.
	if (sinceAnchor.some((mark) => mark?.isBeforeAnchor && mark.afterStep + 1 < anchored)) {
		const all = await readPairs(marks[0]!.afterStep + 1);
		if (!all || all.some(({ sent, mark }) => !mark && marks.some(({ texts }) => texts === sent))) return undefined;
	}
	const arrived = mayStillWrite ? marks.filter(({ open }) => open) : pairs.flatMap(({ mark }) => (mark?.open ? [mark] : []));
	const steers = arrived.flatMap((mark) => (mark.early ? [messages.find(({ place, blocks }) => place > mark.place && blocks === mark.blocks.join())] : []));
	const answered = request.findLastIndex((message) => message.role !== "user" && !isFailedReply(message));
	const pending = request.slice(answered + 1).filter((message) => message.role === "user");
	const trailing = trailingUserMessages(request);
	const unsent = pending.toReversed().filter((message) => {
		const blocks = digestsOf(message.content);
		// None when an extension shows a message in other words than the session has.
		const same = messages.findLastIndex((one) => one.blocks === blocks);
		const one = same === -1 ? undefined : messages.splice(same, 1)[0];
		const cameEarly = one !== undefined && steers.includes(one);
		if (!trailing.includes(message) && !isRecorded(one)) return false;
		return !cameEarly && !arrived.some((mark) => (one?.texts ?? [blocks]).some((text) => mark.blocks.join().includes(text)) && (!one || mark.place > one.place));
	});
	return unsent.length > 0 ? unsent.toReversed() : trailing;
}
