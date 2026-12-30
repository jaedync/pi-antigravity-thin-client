import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { answered, type ConfinedProgress, firstMessages, progressAfterwards, progressWhileOurs, withPrompt } from "../src/session/confined-progress.ts";

const has = (count: number) => ({ count, digest: String(count) });
/** What went out: a prompt with each text, and one more of Pi's messages with each. */
const sentOut = (...texts: string[]): ConfinedProgress =>
	texts.reduce<ConfinedProgress>((progress, text, at) => withPrompt(progress, [{ type: "text", text }], has(at + 2)), { had: has(1), sent: [] });
const recorded = (...texts: string[]) => texts.map((text, step) => ({ step, texts: [text] }));

describe("which messages the agy of a subagent has", () => {
	it("has those of the newest prompt that it recorded, and the later ones are open", () => {
		for (const progress of [progressAfterwards, progressWhileOurs]) {
			const after = (...texts: string[]) => progress(sentOut("a", "b", "c"), recorded(...texts));
			assert.deepEqual([after()?.had.count, after()?.sent.length], [1, 3]);
			assert.deepEqual([after("a")?.had.count, after("a")?.sent.length], [2, 2]);
			// It refused "a".
			assert.deepEqual([after("b")?.had.count, after("b")?.sent.length], [3, 1]);
			assert.deepEqual([after("a", "b", "c")?.had.count, after("a", "b", "c")?.sent.length], [4, 0]);
		}
	});

	it("goes on only when each prompt is one that went out, in their order", () => {
		for (const texts of [["other"], ["other", "a"], ["a", "other"], ["a", "a"], ["b", "a"]]) assert.equal(progressAfterwards(sentOut("a", "b"), recorded(...texts)), undefined, texts.join());
	});

	it("takes the number of prompts while no other client can write, when agy has another text", () => {
		assert.equal(progressWhileOurs(sentOut("a", "b"), recorded("A", "B")).had.count, 3);
		assert.equal(progressWhileOurs(sentOut("a", "b"), recorded("A")).had.count, 2);
		assert.equal(progressWhileOurs(sentOut(), recorded("A")).had.count, 1);
	});

	it("has all messages when it answered the newest prompt, also when it recorded none or only a part", () => {
		const progress = answered(sentOut("a", "b"));
		for (const texts of [[], ["a"], ["a", "b"]]) assert.equal(progressAfterwards(progress, recorded(...texts))?.had.count, 3, texts.join());
	});

	it("tells the first messages by their number and their text", () => {
		const user = (content: string) => ({ role: "user" as const, content, timestamp: 1 });
		assert.deepEqual(firstMessages([user("a"), user("b")], 1), firstMessages([user("a")]));
		assert.notDeepEqual(firstMessages([user("a")]), firstMessages([user("b")]));
	});
});
