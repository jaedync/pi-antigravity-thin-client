import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { ANTIGRAVITY_PROVIDER_ID } from "../src/catalog/model-discovery.ts";
import { branchAnchor } from "../src/session/branch-anchor.ts";
import { AGY_SESSION_ANCHOR_CUSTOM_TYPE, type AgySessionAnchor } from "../src/session/checkpoint-sync.ts";

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const user = (session: SessionManager, content: string) => session.appendMessage({ role: "user", content, timestamp: 1 });
const reply = (session: SessionManager, change: Partial<AssistantMessage> = {}) =>
	session.appendMessage({ role: "assistant", content: [{ type: "text", text: "reply" }], stopReason: "stop", usage, api: "antigravity-acp", provider: ANTIGRAVITY_PROVIDER_ID, model: "gemini-4-neon", timestamp: 1, ...change });
const anchor = (session: SessionManager, id: string, change: Partial<AgySessionAnchor> = {}) =>
	session.appendCustomEntry(AGY_SESSION_ANCHOR_CUSTOM_TYPE, {
		version: 1, agySessionId: "agy-1", toolMode: "agy-tools", transcriptDigest: "d", messageCount: 2, mountDigest: "m", toolsDigest: "t", id, ...change,
	} satisfies AgySessionAnchor);

/** One finished turn with its anchor. */
function answered(): SessionManager {
	const session = SessionManager.inMemory();
	user(session, "first");
	reply(session);
	anchor(session, "a");
	return session;
}
const found = (session: SessionManager) => branchAnchor(session.getBranch())?.anchor.id;

describe("the anchor of a branch", () => {
	const keeps: [string, (session: SessionManager) => void][] = [
		["nothing", () => {}],
		["a prompt", (s) => { user(s, "next"); }],
		["a turn of agy", (s) => { user(s, "next"); reply(s, { stopReason: "toolUse" }); reply(s); }],
		["a turn of another model that failed", (s) => { user(s, "next"); reply(s, { provider: "anthropic", stopReason: "error", errorMessage: "overloaded" }); }],
		["a failed attempt that Pi left out before it tried again", (s) => {
			user(s, "next");
			const failed = reply(s, { stopReason: "error", content: [{ type: "toolCall", id: "call", name: "tool", arguments: {} }] });
			const output = s.appendMessage({ role: "toolResult", toolCallId: "call", toolName: "tool", content: [], isError: false, timestamp: 1 });
			s.appendContextEdit(failed, null);
			s.appendContextEdit(output, null);
			reply(s);
		}],
		["a message of an extension, also one that it took back", (s) => { s.appendContextEdit(s.appendCustomMessageEntry("chat", "hello", true), null); }],
		["a trim of Pi's copy", (s) => { s.appendCompaction("note", s.getEntries()[0]!.id, 1, { antigravityTrim: 1, agySessionId: "agy-1" }, true); }],
	];
	for (const [what, add] of keeps) {
		it(`stands for the branch when ${what} came after it`, () => {
			const session = answered();
			add(session);
			assert.equal(found(session), "a");
		});
	}

	const breaks: [string, (session: SessionManager) => void][] = [
		["a reply of another model", (s) => { user(s, "next"); reply(s, { provider: "anthropic" }); }],
		["tool steps of another model", (s) => { user(s, "next"); reply(s, { provider: "anthropic", stopReason: "toolUse" }); }],
		["an edit of an earlier prompt", (s) => { s.appendContextEdit(s.getEntries()[0]!.id, null); }],
		["an edit of an earlier reply", (s) => { s.appendContextEdit(s.getEntries()[1]!.id, null); }],
		["a summary by a model", (s) => { s.appendCompaction("summary", s.getEntries()[0]!.id, 1); }],
		["a trim of another conversation", (s) => { s.appendCompaction("note", s.getEntries()[0]!.id, 1, { antigravityTrim: 1, agySessionId: "agy-2" }, true); }],
		["the summary of a branch that was left", (s) => { s.branchWithSummary(s.getLeafId(), "what happened there"); }],
	];
	for (const [what, add] of breaks) {
		it(`does not stand for the branch when ${what} came after it`, () => {
			const session = answered();
			add(session);
			assert.equal(found(session), undefined);
		});
	}

	it("is the newest one, and only of this branch", () => {
		const session = answered();
		const first = session.getLeafId()!;
		user(session, "next");
		reply(session);
		anchor(session, "b");
		assert.equal(found(session), "b");
		session.branch(first);
		assert.equal(found(session), "a");
		session.resetLeaf();
		user(session, "first");
		reply(session);
		assert.equal(found(session), undefined, "the same text on another branch");
	});
});
