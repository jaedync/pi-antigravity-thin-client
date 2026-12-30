import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
import { convertToLlm, SessionManager } from "@earendil-works/pi-coding-agent";
import { ANTIGRAVITY_PROVIDER_ID } from "../src/catalog/model-discovery.ts";
import { branchAnchor } from "../src/session/branch-anchor.ts";
import { AGY_SESSION_ANCHOR_CUSTOM_TYPE, type AgySessionAnchor } from "../src/session/checkpoint-sync.ts";
import { AGY_PROMPT_CUSTOM_TYPE, type AgyPrompt, promptMark, unsentMessages } from "../src/session/prompt-mark.ts";
import { convertUserMessagesToPromptBlocks, extractVisibleMessages } from "../src/session/reconcile.ts";

const text = (value: string) => ({ type: "text" as const, text: value });
const user = (value: string): UserMessage => ({ role: "user", content: value, timestamp: 1 });
const image = (data: string, ...texts: string[]): UserMessage => ({ role: "user", content: [...texts.map(text), { type: "image", data, mimeType: "image/png" }], timestamp: 1 });
const digestOf = ({ content }: UserMessage) => JSON.stringify(typeof content === "string" ? [text(content)] : content);
const message = (value: string | UserMessage) => (typeof value === "string" ? user(value) : value);

/** A Pi session and agy's database, without the client between them. */
function conversation(agySessionId = "agy") {
	const session = SessionManager.inMemory("/tmp");
	const agy: AgyPrompt[] = [];
	let steps = 0;
	const sent: { after: number; texts: readonly string[] }[] = [];
	/** Prompts that agy has, but did not write to its database yet. It writes in their order. */
	const waiting: string[][] = [];
	const agyWrites = () => { for (const texts of waiting.splice(0)) { agy.push({ step: steps++, texts }); steps++; } };
	const agyGets = (texts: string[]) => { agyWrites(); agy.push({ step: steps++, texts }); };
	const reply = (stopReason: AssistantMessage["stopReason"] = "stop") => (steps++, session.appendMessage({
		role: "assistant", content: [text("reply")], api: "antigravity-acp", provider: ANTIGRAVITY_PROVIDER_ID, model: "m", stopReason, timestamp: 1,
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	}));
	const anchor = () => {
		session.appendCustomEntry(AGY_SESSION_ANCHOR_CUSTOM_TYPE, { version: 1, agySessionId, toolMode: "agy-tools", transcriptDigest: "", messageCount: 0, mountDigest: "", toolsDigest: "", dbCheckpoint: { steps, generations: 0, executions: 0, fingerprint: "" } } satisfies AgySessionAnchor);
	};
	anchor();
	return {
		session, agyGets, agyWrites, reply, anchor,
		/** A step that agy takes on its own. */
		background: () => void steps++,
		/** No order of losses explains what agy's database has with what went out from here. */
		hasAnothers: () => {
			let from = 0;
			return !agy.every(({ step, texts }) => {
				const at = sent.findIndex((one, index) => index >= from && one.after < step && one.texts.join("\n") === texts.join("\n"));
				from = at + 1;
				return at !== -1;
			});
		},
		types: (value: string | UserMessage) => session.appendMessage(message(value)),
		/** Pi tries again after this. */
		fails: (anchored = false) => {
			const failed = reply("error");
			if (anchored) anchor();
			session.appendContextEdit(failed, null);
		},
		/** `early`: a steering message, which Pi puts in its session after this. */
		sends: (messages: (string | UserMessage)[], { arrives = true, late = false, to = agySessionId, early = false } = {}) => {
			const blocks = convertUserMessagesToPromptBlocks(messages.map(message));
			session.appendCustomEntry(AGY_PROMPT_CUSTOM_TYPE, promptMark(to, blocks, steps - 1, early));
			const texts = blocks.flatMap((block) => (block.type === "text" ? [block.text] : []));
			if (to === agySessionId) sent.push({ after: steps - 1, texts });
			if (arrives && late) waiting.push(texts);
			else if (arrives) agyGets(texts);
		},
		/** What goes out next of the request that Pi makes from its session. `lives`: the agy that got the last prompt. */
		next: async (lives = false) => {
			const branch = session.getBranch();
			const at = branchAnchor(branch);
			assert.ok(at);
			const request = extractVisibleMessages(convertToLlm(session.buildSessionProjection().messages));
			return unsentMessages(request, branch, at, async (from) => agy.filter(({ step }) => step >= from), lives);
		},
		/** The texts of `pending` that go out next. */
		unsent: async (...pending: (string | UserMessage)[]) => {
			const branch = session.getBranch();
			const at = branchAnchor(branch);
			assert.ok(at);
			const messages = pending.map(message);
			return (await unsentMessages(messages, branch, at, async (from) => agy.filter(({ step }) => step >= from)))?.map((left) => pending[messages.indexOf(left)]);
		},
	};
}

describe("the messages that agy does not have yet", async () => {
	it("are all of them after a turn that ended", async () => {
		const c = conversation();
		c.types("go on"); c.sends(["go on"]); c.reply(); c.anchor();
		c.types("go on");
		assert.deepEqual(await c.unsent("go on"), ["go on"]);
	});

	it("are the new ones when Pi was killed before the reply, however often", async () => {
		const c = conversation();
		c.types("a"); c.sends(["a"], { arrives: false });
		assert.deepEqual(await c.unsent("a", "b"), ["a", "b"], "the kill came before the prompt went out");
		c.types("b"); c.sends(["a", "b"]);
		assert.deepEqual(await c.unsent("a", "b", "c"), ["c"]);
		c.types("c"); c.sends(["c"]);
		assert.deepEqual(await c.unsent("a", "b", "c", "d"), ["d"]);
	});

	it("are the new ones when Pi was killed between two steps, also with the same text as an earlier one", async () => {
		const c = conversation();
		c.types("go on"); c.sends(["go on"]); c.reply("toolUse");
		c.types("go on");
		assert.deepEqual(await c.unsent("go on"), ["go on"]);
	});

	it("have one with the same text as the prompt before it, when only that one arrived", async () => {
		const c = conversation();
		c.types("go on"); c.sends(["go on"]); c.reply("toolUse");
		c.types("go on"); c.sends(["go on"], { arrives: false });
		assert.deepEqual(await c.unsent("go on", "b"), ["go on", "b"]);
	});

	it("are without a steering message that went out early", async () => {
		const c = conversation();
		c.types("a"); c.sends(["a"]); c.reply("toolUse");
		c.sends(["steer"], { early: true });
		c.types("steer");
		assert.deepEqual(await c.unsent("steer", "b"), ["b"]);
		c.sends(["steer"], { early: true });
		c.types("steer");
		assert.deepEqual(await c.unsent("steer", "steer", "b"), ["b"], "typed twice");
	});

	it("are without the prompt of a failed reply that Pi left out; alone it goes out again", async () => {
		for (const anchored of [false, true]) {
			const c = conversation();
			c.types("a"); c.sends(["a"]); c.fails(anchored);
			assert.deepEqual(await c.unsent("a"), ["a"], "Pi tries again");
			assert.deepEqual(await c.unsent("a", "b"), ["b"], "the user goes on");
		}
	});

	it("have one that no request showed before", async () => {
		const c = conversation();
		c.session.appendCustomMessageEntry("chat", "hidden", true);
		c.types("a"); c.sends(["a"]);
		assert.deepEqual(await c.unsent("hidden", "a", "b"), ["hidden", "b"]);
	});

	it("have one with the same text as a prompt that went out twice, but came once", async () => {
		const c = conversation();
		c.types("a"); c.sends(["a"], { arrives: false }); c.sends(["a"]); c.fails(true);
		c.types("a");
		assert.deepEqual(await c.unsent("a", "a", "b"), ["a", "b"]);
	});

	it("are without one that an extension shows in other words than the session has", async () => {
		const c = conversation();
		c.types("a"); c.sends(["a, in other words"]);
		assert.deepEqual(await c.unsent("a, in other words", "b"), ["b"]);
	});

	it("have a new one with the same text as one that went out twice, and came twice", async () => {
		const c = conversation();
		c.session.appendCustomMessageEntry("chat", "note", true);
		c.types("go on");
		for (let attempt = 0; attempt < 2; attempt++) { c.sends(["note", "go on"]); c.fails(); }
		c.types("go on");
		assert.deepEqual(await c.unsent("note", "go on", "go on"), ["go on"]);
	});

	it("have an image with a text that agy got with another image", async () => {
		const c = conversation();
		const [first, second] = [image("1", "look"), image("2", "look")];
		c.types(first); c.sends([first]);
		assert.deepEqual(await c.unsent(first, second), [second]);
	});

	it("have an image with a text that agy got without it, but not an image alone that agy got", async () => {
		const c = conversation();
		c.session.appendCustomMessageEntry("chat", "look", true);
		const [alone, both] = [image("1"), image("2", "look")];
		c.types(alone); c.sends(["look", alone]);
		c.types(both);
		assert.deepEqual(await c.unsent(alone, both, "b"), [both, "b"]);
	});

	it("cannot be told when another branch, another Pi session or another client prompted agy", async () => {
		const c = conversation();
		c.types("a"); c.sends(["a"], { arrives: false });
		c.agyGets(["of another one"]);
		assert.equal(await c.unsent("a", "b"), undefined, "a mark for a prompt that did not arrive is no excuse");
		const other = conversation();
		other.sends(["a"], { arrives: false, to: "another agy session" });
		other.agyGets(["a"]);
		assert.equal(await other.unsent("a"), undefined);
	});

	it("are without one from before the first mark, whose turn failed: an older version sent it", async () => {
		const c = conversation();
		c.types("a"); c.agyGets(["a"]); c.reply("aborted"); c.anchor();
		c.types("b");
		assert.deepEqual((await c.next())?.map(({ content }) => content), ["b"]);
		c.sends(["b"]); c.reply("aborted"); c.anchor();
		c.types("c");
		assert.deepEqual((await c.next())?.map(({ content }) => content), ["c"]);
	});

	it("are known when agy wrote earlier prompts late, also after a step of its own", async () => {
		const c = conversation();
		for (const value of ["late", "later"]) {
			c.types(value); c.sends([value], { late: true }); c.reply(); c.background();
			if (value === "later") c.agyWrites();
			c.anchor();
		}
		c.types("last"); c.sends(["last"], { late: true }); c.background(); c.reply(); c.anchor();
		c.agyWrites();
		c.types("next");
		assert.deepEqual(await c.unsent("next"), ["next"]);
		c.agyGets(["last"]);
		assert.equal(await c.unsent("next"), undefined, "another client sent the same text");
	});

	it("cannot be told when another client sent the text of an earlier prompt that never arrived", async () => {
		const c = conversation();
		c.types("continue"); c.sends(["continue"], { arrives: false }); c.reply("error"); c.anchor();
		c.types("more"); c.sends(["continue", "more"]); c.reply(); c.anchor();
		c.agyGets(["continue"]);
		assert.equal(await c.unsent("next"), undefined);
	});

	it("are without those of a prompt that went out, while the agy that got it lives", async () => {
		const c = conversation();
		c.types("late"); c.sends(["late"], { late: true }); c.reply("aborted"); c.anchor();
		c.types("next");
		assert.deepEqual((await c.next(true))?.map(({ content }) => content), ["next"]);
		assert.deepEqual((await c.next(false))?.map(({ content }) => content), ["late", "next"], "it ended, and never wrote it");
	});

	it("are right after any order of events", async () => {
		let seed = 7;
		const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
		const values = ["a", "b", image("1"), image("1", "a"), image("2", "a")];
		type Shown = { value: string | UserMessage; has: boolean; note?: string };
		for (let run = 0; run < 1_000; run++) {
			const c = conversation();
			/** The messages after the last reply that did not fail, and whether agy has each. */
			let shown: Shown[] = [];
			/** How many of them are before a failed reply that Pi left in: it gave up. */
			let before = 0;
			const left = () => shown.filter(({ has }) => !has);
			const content = (messages: readonly (string | UserMessage)[]) => messages.map((value) => digestOf(message(value))).sort();
			for (let event = 0; event < 14; event++) {
				const value = values[random(values.length)]!;
				if (typeof value === "string" && random(3) === 0) shown.push({ value, has: false, note: c.session.appendCustomMessageEntry("chat", value, true) });
				else { c.types(value); shown.push({ value, has: false }); }
				const note = shown.find((one) => one.note);
				if (note && random(4) === 0) {
					c.session.appendContextEdit(note.note!, null);
					if (shown.indexOf(note) < before) before--;
					shown = shown.filter((one) => one !== note);
					if (shown.length === before) continue;
				}
				const next = left().length > 0 ? left() : shown.slice(before);
				assert.deepEqual(content(await c.next() ?? ["refused"]), content(next.map((one) => one.value)), `run ${run}, event ${event}`);
				const arrives = random(4) > 0;
				const late = arrives && random(4) === 0;
				c.sends(next.map((one) => one.value), { arrives, late });
				for (const one of next) one.has ||= arrives;
				if (random(3) === 0) c.background();
				if (late) {
					// Agy answered, so Pi has the reply before agy's database has the prompt.
					c.reply("stop");
					shown = [];
					before = 0;
					c.anchor();
					if (random(2)) c.background();
					if (random(2)) c.agyWrites();
					continue;
				}
				const kind = random(6);
				if (kind === 0) continue; // killed
				if (kind === 1) { c.fails(random(2) === 0); continue; }
				if (kind === 2 || !arrives) { c.reply(random(2) ? "error" : "aborted"); before = shown.length; continue; }
				c.reply(kind === 3 ? "toolUse" : "stop");
				shown = [];
				before = 0;
				if (kind > 3) c.anchor();
				else for (let steers = random(3); steers > 0; steers--) {
					c.sends(["a"], { early: true });
					c.types("a");
					shown.push({ value: "a", has: true });
				}
			}
			c.agyWrites();
			const other = ["of another one", "a", "b"][random(3)]!;
			c.agyGets([other]);
			// A prompt with the text of one that never arrived can be that one.
			if (c.hasAnothers()) assert.equal(await c.unsent("a"), undefined, `run ${run}, ${other}`);
		}
	});
});
