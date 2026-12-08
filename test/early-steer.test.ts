import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { UserMessage } from "@earendil-works/pi-ai";
import {
	isEarlySteerCandidate,
	makeQueuedSteer,
	partitionDeliveredSteers,
	readPiSteeringMode,
	readPiSteeringModeFor,
	steerMatches,
	withoutDelivered,
} from "../src/session/early-steer.ts";

const user = (content: UserMessage["content"]): UserMessage => ({ role: "user", content, timestamp: 1 });
const image = { type: "image" as const, data: "AAAA", mimeType: "image/png" };

describe("early steer matching", () => {
	it("sends only plain text early", () => {
		assert.equal(isEarlySteerCandidate("/skill:review now", 0), false);
		assert.equal(isEarlySteerCandidate("  /plan", 0), false);
		assert.equal(isEarlySteerCandidate("!git status", 0), false);
		assert.equal(isEarlySteerCandidate("   ", 0), false);
		assert.equal(isEarlySteerCandidate("look at this screenshot", 1), false);
		assert.equal(isEarlySteerCandidate("stop, wrong branch", 0), true);
	});

	it("builds one text block", () => {
		assert.deepEqual(makeQueuedSteer("use staging").blocks, [{ type: "text", text: "use staging" }]);
	});

	it("matches the same text, and text that a later transform wrapped at the start or end", () => {
		const steer = makeQueuedSteer("use the staging database instead");
		assert.equal(steerMatches(user("use the staging database instead"), steer), true);
		assert.equal(steerMatches(user([{ type: "text", text: "  use the staging database instead\n" }]), steer), true);
		assert.equal(steerMatches(user("[voice] use the staging database instead"), steer), true);
		assert.equal(steerMatches(user("use the staging database instead (sent 20:01)"), steer), true);
		assert.equal(steerMatches(user("something else"), steer), false);
		assert.equal(steerMatches(user([{ type: "text", text: "use the staging database instead" }, image]), steer), false);
	});

	it("does not match a different message that contains the sent text in the middle, or short text by affix", () => {
		assert.equal(steerMatches(user("no, run the tests in watch mode"), makeQueuedSteer("run the tests")), false);
		assert.equal(steerMatches(user("stop the build now"), makeQueuedSteer("stop")), false);
		assert.equal(steerMatches(user("stop"), makeQueuedSteer("stop")), true);
	});

	it("uses each sent steer once and keeps Pi's order for the rest", () => {
		const sent = [makeQueuedSteer("first steer here")];
		const delivered = [user("first steer here"), user("intercom: a peer message"), user("first steer here")];
		const { unsent, unmatchedSent } = partitionDeliveredSteers(delivered, sent);
		assert.deepEqual(
			unsent.map((m) => m.content),
			["intercom: a peer message", "first steer here"],
		);
		assert.deepEqual(unmatchedSent, []);
		assert.equal(sent.length, 1, "the input list is not changed");
	});

	it("drops queued steers that Pi delivers itself", () => {
		const queued = [makeQueuedSteer("alpha message one"), makeQueuedSteer("beta message two")];
		const left = withoutDelivered(queued, [user("beta message two")]);
		assert.deepEqual(left.map((s) => s.text), ["alpha message one"]);
	});
});

describe("Pi steering mode", () => {
	it("reads the project setting over the global one, and defaults to one-at-a-time", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "early-steer-mode-"));
		try {
			const agentDir = path.join(root, "agent");
			const cwd = path.join(root, "project");
			fs.mkdirSync(agentDir, { recursive: true });
			fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
			assert.equal(readPiSteeringMode(agentDir, cwd, true), "one-at-a-time");
			fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ steeringMode: "all" }));
			assert.equal(readPiSteeringMode(agentDir, cwd, true), "all");
			fs.writeFileSync(path.join(cwd, ".pi", "settings.json"), JSON.stringify({ steeringMode: "one-at-a-time" }));
			assert.equal(readPiSteeringMode(agentDir, cwd, true), "one-at-a-time");
			fs.writeFileSync(path.join(cwd, ".pi", "settings.json"), "{ not json");
			assert.equal(readPiSteeringMode(agentDir, cwd, true), "all", "a broken project file falls back to the global one");
			fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ queueMode: "all" }));
			assert.equal(readPiSteeringMode(agentDir, undefined, true), "all", "the old queueMode name still counts");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("treats a context with no trust check as trusted, as Pi's runner does (review round 3, finding 2)", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "early-steer-context-"));
		try {
			const agentDir = path.join(root, "agent");
			const cwd = path.join(root, "project");
			fs.mkdirSync(agentDir, { recursive: true });
			fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
			fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ steeringMode: "all" }));
			fs.writeFileSync(path.join(cwd, ".pi", "settings.json"), JSON.stringify({ steeringMode: "one-at-a-time" }));
			assert.equal(readPiSteeringModeFor(agentDir, { cwd }), "one-at-a-time", "an older Pi reads the project file with no trust check");
			assert.equal(readPiSteeringModeFor(agentDir, { cwd, isProjectTrusted: () => false }), "all");
			assert.equal(readPiSteeringModeFor(agentDir, { cwd, isProjectTrusted: () => true }), "one-at-a-time");
			assert.equal(readPiSteeringModeFor(agentDir, undefined), "all");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("ignores the project file of an untrusted project, as Pi does (review round 2, finding 1)", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "early-steer-trust-"));
		try {
			const agentDir = path.join(root, "agent");
			const cwd = path.join(root, "project");
			fs.mkdirSync(agentDir, { recursive: true });
			fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
			fs.writeFileSync(path.join(cwd, ".pi", "settings.json"), JSON.stringify({ steeringMode: "all" }));
			assert.equal(readPiSteeringMode(agentDir, cwd, false), "one-at-a-time");
			assert.equal(readPiSteeringMode(agentDir, cwd, true), "all");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
