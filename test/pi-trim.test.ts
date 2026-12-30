import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AssistantMessage, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { convertToLlm, SessionManager } from "@earendil-works/pi-coding-agent";
import { ANTIGRAVITY_PROVIDER_ID } from "../src/catalog/model-discovery.ts";
import { branchAnchor } from "../src/session/branch-anchor.ts";
import { AGY_SESSION_ANCHOR_CUSTOM_TYPE, type AgySessionAnchor } from "../src/session/checkpoint-sync.ts";
import { KEEP_MESSAGES, TRIM_ABOVE_MESSAGES, trimNow, trimWhenLong } from "../src/session/pi-trim.ts";
import { computeTranscriptDigest, extractVisibleMessages } from "../src/session/reconcile.ts";

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
let clock = 1;
const user = (text: string): UserMessage => ({ role: "user", content: text, timestamp: clock++ });
const answer = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage => ({
	role: "assistant", content, stopReason, usage, api: "antigravity-acp", provider: ANTIGRAVITY_PROVIDER_ID, model: "gemini-4-neon", timestamp: clock++,
});
const result = (id: string): ToolResultMessage => ({
	role: "toolResult", toolCallId: id, toolName: "agy_tool", content: [{ type: "text", text: "output" }], isError: false, timestamp: clock++,
});

const visible = (session: SessionManager) => extractVisibleMessages(convertToLlm(session.buildSessionProjection().messages));
const anchorOf = (session: SessionManager, change: Partial<AgySessionAnchor> = {}): AgySessionAnchor => ({
	version: 1, agySessionId: "agy-1", toolMode: "agy-tools", transcriptDigest: computeTranscriptDigest(visible(session)), messageCount: visible(session).length,
	mountDigest: "mount", toolsDigest: "tools", dbCheckpoint: { steps: 7, generations: 3, executions: 1, fingerprint: "f" }, ...change,
});

/** One prompt, `steps` tool steps of agy, the answer and the anchor that the client writes at its end. */
function turn(session: SessionManager, name: string, steps: number): void {
	session.appendMessage(user(`prompt ${name}`));
	for (let i = 0; i < steps; i++) {
		session.appendMessage(answer([{ type: "toolCall", id: `${name}-${i}`, name: "agy_tool", arguments: {} }], "toolUse"));
		session.appendMessage(result(`${name}-${i}`));
	}
	session.appendMessage(answer([{ type: "text", text: `answer ${name}` }], "stop"));
	session.appendCustomEntry(AGY_SESSION_ANCHOR_CUSTOM_TYPE, anchorOf(session));
}

function sessionWith(turns: number, steps: number): SessionManager {
	const session = SessionManager.inMemory();
	for (let i = 0; i < turns; i++) turn(session, String(i), steps);
	return session;
}

const now = (session: SessionManager) => trimNow(session.getBranch(), session.buildSessionProjection().entries);
const whenLong = (session: SessionManager) => trimWhenLong(session.getBranch(), session.buildSessionProjection().entries);

/** Trims, and gives what a request then shows up to agy's last reply and after it. */
function trim(session: SessionManager) {
	const before = branchAnchor(session.getBranch())?.anchor;
	const plan = now(session);
	assert.ok(plan);
	session.appendCompaction(plan.summary, plan.firstKeptEntryId, 1, plan.details, true);
	assert.ok(before);
	assert.equal(branchAnchor(session.getBranch())?.anchor, before, "agy's conversation is still the one of this branch");
	return shown(session);
}

function shown(session: SessionManager) {
	const messages = visible(session);
	const end = messages.findLastIndex((message) => message.role === "assistant") + 1;
	return { kept: messages.slice(0, end), waiting: messages.slice(end) };
}

const lastAnswer = [{ type: "text", text: "answer 99" }];

describe("trimming Pi's copy of an Antigravity conversation", () => {
	it("keeps the newest messages from a prompt on", () => {
		const session = sessionWith(100, 4);
		const { kept, waiting } = trim(session);
		assert.ok(kept.length > KEEP_MESSAGES && kept.length < KEEP_MESSAGES + 12, String(kept.length));
		assert.equal(kept[1]?.role, "user", "after the note, the first kept message is a prompt");
		assert.deepEqual(kept.at(-1)?.content, lastAnswer);
		assert.deepEqual(waiting, []);
		assert.equal(session.getBranch().filter((entry) => entry.type === "message").length, 1_000, "the session file keeps everything");
	});

	it("cuts inside a very long turn, but never between a tool call and its result", () => {
		const { kept } = trim(sessionWith(1, 2_000));
		assert.ok(kept.length <= 2 * KEEP_MESSAGES + 2, String(kept.length));
		const calls = new Set(kept.flatMap((message) => (message.role === "assistant" ? message.content.flatMap((part) => (part.type === "toolCall" ? [part.id] : [])) : [])));
		for (const message of kept) if (message.role === "toolResult") assert.ok(calls.has(message.toolCallId), message.toolCallId);
	});

	it("keeps a prompt that waits for its answer", () => {
		const session = sessionWith(100, 4);
		session.appendMessage(user("not answered yet"));
		assert.deepEqual(trim(session).waiting.map((message) => message.content), ["not answered yet"]);
	});

	it("trims again later, from the messages that the last trim kept", () => {
		const session = sessionWith(100, 4);
		trim(session);
		for (let i = 0; i < 100; i++) turn(session, `more ${i}`, 4);
		assert.ok(trim(session).kept.length < KEEP_MESSAGES + 12);
	});

	it("leaves a conversation alone when agy's conversation could not be found again", () => {
		const none = SessionManager.inMemory();
		for (let i = 0; i < 500; i++) { none.appendMessage(user("a")); none.appendMessage(answer([{ type: "text", text: "b" }], "stop")); }
		assert.equal(now(none), undefined, "no anchor");
		const other = sessionWith(100, 4);
		other.appendMessage(user("to another model"));
		other.appendMessage({ ...answer([{ type: "text", text: "its answer" }], "stop"), provider: "anthropic" });
		assert.equal(now(other), undefined, "another model answered since");
		assert.equal(now(sessionWith(3, 4)), undefined, "a short conversation has nothing to cut");
	});

	it("cuts between two steps of a turn that runs for days, again and again", () => {
		const session = sessionWith(1, 4);
		session.appendMessage(user("a goal for the next days"));
		let trims = 0;
		for (let i = 0; i < 3_000; i++) {
			session.appendMessage(answer([{ type: "toolCall", id: `step ${i}`, name: "agy_tool", arguments: {} }], "toolUse"));
			session.appendMessage(result(`step ${i}`));
			if (!whenLong(session)) continue;
			trims++;
			const { kept, waiting } = trim(session);
			assert.ok(kept.length <= 2 * KEEP_MESSAGES + 2, String(kept.length));
			assert.equal(waiting.length, 1, "the result of the last step");
			assert.equal(whenLong(session), undefined, "not again at once");
		}
		assert.ok(trims >= 8 && trims < 16, String(trims));
	});

	it("trims a conversation whose anchor counted a message that an extension left out", () => {
		const session = sessionWith(100, 4);
		const request = [user("an old warning"), ...visible(session)];
		session.appendCustomEntry(AGY_SESSION_ANCHOR_CUSTOM_TYPE, anchorOf(session, { transcriptDigest: computeTranscriptDigest(request), messageCount: request.length }));
		assert.ok(trim(session).kept.length < KEEP_MESSAGES + 12);
	});

	it("keeps a message that an extension adds around the compaction, for the next prompt", () => {
		const session = sessionWith(100, 4);
		const plan = now(session);
		assert.ok(plan);
		session.appendCustomMessageEntry("chat", "arrived while Pi compacts", true);
		session.appendCompaction(plan.summary, plan.firstKeptEntryId, 1, plan.details, true);
		session.appendCustomMessageEntry("chat", "arrived right after", true);
		const { kept, waiting } = shown(session);
		assert.equal(waiting.length, 2);
		assert.deepEqual(kept.at(-1)?.content, lastAnswer);
	});

	it("does not count the hidden output of `!!` commands as messages to keep", () => {
		const session = sessionWith(100, 4);
		for (let i = 0; i < 400; i++) session.appendMessage({ role: "bashExecution", command: "ls", output: "", exitCode: 0, cancelled: false, truncated: false, timestamp: clock++, excludeFromContext: true });
		assert.ok(trim(session).kept.length > KEEP_MESSAGES - 2);
	});

	for (const [why, add] of [
		["many messages of extensions wait after agy's last reply", (session: SessionManager, i: number) => void session.appendCustomMessageEntry("chat", `notice ${i}`, true)],
		["the output of many `!` commands waits", (session: SessionManager, i: number) => void session.appendMessage({ role: "bashExecution", command: "ls", output: String(i), exitCode: 0, cancelled: false, truncated: false, timestamp: clock++ })],
		["many were taken out again", (session: SessionManager, i: number) => void session.appendContextEdit(session.appendCustomMessageEntry("chat", `notice ${i}`, true), null)],
	] as const) {
		it(`keeps agy's newest replies and all that comes after them when ${why}`, () => {
			const session = sessionWith(100, 4);
			for (let i = 0; i < 2 * KEEP_MESSAGES + 1; i++) add(session, i);
			const before = shown(session).waiting;
			const { kept, waiting } = trim(session);
			assert.ok(kept.length > KEEP_MESSAGES && kept.length < KEEP_MESSAGES + 12, String(kept.length));
			assert.deepEqual(kept.at(-1)?.content, lastAnswer);
			assert.deepEqual(waiting, before, "all of them go out with the next prompt");
		});
	}
});

describe("after a step", () => {
	it("trims only above the limit", () => {
		const session = sessionWith(TRIM_ABOVE_MESSAGES / 10, 4);
		assert.equal(whenLong(session), undefined, "at the limit");
		turn(session, "one more", 4);
		assert.ok(whenLong(session));
		trim(session);
		assert.equal(whenLong(session), undefined, "not again at once");
	});
});
