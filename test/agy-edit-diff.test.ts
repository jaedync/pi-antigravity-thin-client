import * as assert from "node:assert/strict";
import * as os from "node:os";
import { before, describe, it } from "node:test";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { AgyTurnMirrorBroker } from "../src/tools/agy-mirror-tools.ts";
import { type AgyMirrorToolDetails, getMirrorToolRenderers } from "../src/tools/agy-renderers.ts";
import { interactiveContext } from "./human-input.ts";

type RenderResultFn = NonNullable<ReturnType<typeof getMirrorToolRenderers>["renderResult"]>;
type RenderResultContext = Parameters<RenderResultFn>[3];

interface FullTextEdit {
	path: string;
	oldText?: string;
	newText: string;
}

function taggedTheme(): Theme {
	const stub = {
		fg: (color: string, text: string) => `<${color}>${text}</${color}>`,
		bg: (_color: string, text: string) => text,
		bold: (text: string) => text,
	};
	const isTheme = (value: object): value is Theme => "fg" in value && "bold" in value;
	if (!isTheme(stub)) throw new Error("invalid theme stub");
	return stub;
}

function renderContext(): RenderResultContext {
	const stub = {
		args: {},
		toolCallId: "tc-diff",
		invalidate() {},
		lastComponent: undefined,
		state: {},
		cwd: os.tmpdir(),
		executionStarted: true,
		argsComplete: true,
		isPartial: false,
		expanded: false,
		showImages: false,
		isError: false,
		keyHint: (_key: string, description: string) => `<key:${description}>`,
	};
	const isContext = (value: object): value is RenderResultContext => "keyHint" in value && "isError" in value;
	if (!isContext(stub)) throw new Error("invalid render context stub");
	return stub;
}

/** The lines that the card of an edit shows, folded and expanded. */
function shown(details: AgyMirrorToolDetails, text: string): { folded: readonly string[]; expanded: readonly string[] } {
	const renderResult = getMirrorToolRenderers("agy_edit").renderResult;
	assert.ok(renderResult);
	const lines = (expanded: boolean): readonly string[] =>
		renderResult(
			{ content: [{ type: "text", text }], details },
			{ expanded, isPartial: false },
			taggedTheme(),
			renderContext(),
		).render(160);
	return { folded: lines(false), expanded: lines(true) };
}

/** Runs one completed edit through the broker, as an agy turn does, and gives what Pi stores. */
async function storedDetails(edits: readonly FullTextEdit[]): Promise<AgyMirrorToolDetails> {
	const broker = new AgyTurnMirrorBroker();
	broker.registerOrUpdateCall("sess-diff", {
		toolCallId: "tc-diff",
		kind: "edit",
		title: "Edit file",
		status: "completed",
		content: edits.map((edit) => ({ type: "diff" as const, ...edit })),
	});
	const result = await broker.executeMirrorCall("tc-diff", undefined, undefined, interactiveContext(os.tmpdir()));
	return result.details;
}

const file = (lines: number, line = (n: number): string => `\tconst value${n} = compute(${n});`): string[] =>
	Array.from({ length: lines }, (_, index) => line(index + 1));

function changed(lines: readonly string[], changes: Readonly<Record<number, string | null>>): string {
	return `${lines.flatMap((line, index) => {
		const change = changes[index + 1];
		if (change === null) return [];
		return change === undefined ? [line] : change.split("\n");
	}).join("\n")}\n`;
}

const long = file(1200);
const longText = `${long.join("\n")}\n`;
const SHAPES: Readonly<Record<string, readonly FullTextEdit[]>> = {
	"one changed line in a long file": [{ path: "a.ts", oldText: longText, newText: changed(long, { 640: "\tconst value640 = other(640);" }) }],
	"changes far apart and close together": [
		{ path: "a.ts", oldText: longText, newText: changed(long, { 1: "first", 9: "a\nb\nc", 14: null, 700: null, 701: null, 1200: "last" }) },
	],
	"a new file": [{ path: "new.ts", newText: `${file(60).join("\n")}\n` }],
	"an emptied file": [{ path: "gone.ts", oldText: `${file(12).join("\n")}\n`, newText: "" }],
	"a full rewrite": [{ path: "a.ts", oldText: file(40).join("\n"), newText: file(55, (n) => `other ${n}`).join("\n") }],
	"no newline at the end": [{ path: "a.txt", oldText: "one\ntwo", newText: "one\ntwo\n" }],
	"Windows line ends": [{ path: "a.txt", oldText: "one\r\ntwo\r\nthree\r\n", newText: "one\r\n2\r\nthree\r\n" }],
	"wide characters": [{ path: "a.md", oldText: "# 标题\n🚀 go\n", newText: "# 标题\n🚀 stop\n" }],
	"lines that look like diff lines": [{ path: "a.diff", oldText: "+1 x\n-2 y\n 3 z\n...\n", newText: "+1 x\n-2 q\n 3 z\n...\n" }],
	"no change at all": [{ path: "a.ts", oldText: "same\n", newText: "same\n" }],
	"several files, one without a change": [
		{ path: "a.ts", oldText: longText, newText: changed(long, { 30: "x" }) },
		{ path: "b.ts", oldText: "same\n", newText: "same\n" },
		{ path: "c.ts", newText: "new\n" },
	],
};

describe("what an edit keeps of its files", () => {
	before(() => initTheme("dark"));

	for (const [name, edits] of Object.entries(SHAPES)) {
		it(`shows the same diff as with both full texts: ${name}`, async () => {
			const before = shown(
				{ diffs: edits.map(({ path, oldText, newText }) => ({ path, oldText: oldText ?? "", newText })) },
				"Updated file",
			);
			const after = shown(await storedDetails(edits), "Updated file");
			assert.deepEqual(after, before);
			assert.ok(after.expanded.length > 0);
		});
	}

	it("keeps the changed lines with four lines around them, not the file", async () => {
		const [edit] = SHAPES["one changed line in a long file"];
		const details = await storedDetails([edit]);
		assert.deepEqual(details.diffs?.map((diff) => Object.keys(diff)), [["path", "diff"]]);
		const stored = JSON.stringify(details.diffs);
		assert.match(stored, /const value636 = .*const value640 = other\(640\).*const value644 = /);
		assert.doesNotMatch(stored, /const value635 |const value645 /);
		assert.ok(stored.length < 600, `${stored.length} characters stored`);
	});

	it("keeps both texts, and does not compute a slow diff, when thousands of lines changed", async () => {
		const oldText = `${file(9000).join("\n")}\n`;
		const newText = `${file(9000, (n) => `other ${n}`).join("\n")}\n`;
		const details = await storedDetails([{ path: "a.ts", oldText, newText }]);
		assert.deepEqual(details.diffs, [{ path: "a.ts", oldText, newText }]);
	});

	it("shows the diff of a session that still has both full texts", () => {
		const { folded } = shown({ diffs: [{ path: "a.ts", oldText: "const a = 1;\n", newText: "const a = 2;\n" }] }, "Updated a.ts");
		assert.equal(folded.length, 2);
		assert.match(folded[0], /-1 const a = /);
		assert.match(folded[1], /\+1 const a = /);
	});
});
