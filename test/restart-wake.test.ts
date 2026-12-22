import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type EndedWorkReport, type LiveWorkRecord, LiveWorkStore } from "../src/background/live-work-store.ts";
import { RESTART_WAKE_TYPE, RestartWake, wakeText } from "../src/background/restart-wake.ts";
import { ANTIGRAVITY_PROVIDER_ID } from "../src/catalog/model-discovery.ts";
import { REPLAY_REFUSED, ThinClientPolicyError } from "../src/thin-client-policy.ts";

const MINUTE = 60_000;
/** After this machine started, so a record from then can belong to a live process. */
const NOW = Date.now();
/** No process has this id. */
const GONE = 2 ** 30;

const task = (id: number) => ({ taskId: `task-${id}`, label: `Watch inbox ${id}`, command: `inbox watch --since ${id}` });
const record = (change: Partial<LiveWorkRecord> = {}): LiveWorkRecord => ({
	version: 1, piSessionId: "pi-1", agySessionId: "agy-1", pid: GONE, ended: true, tasks: [task(3)], ownTurn: false, ...change,
});

const report = (change: Partial<EndedWorkReport> = {}): EndedWorkReport => ({ version: 1, tasks: [task(3)], ownTurn: false, endedAtMs: NOW - 5_000, attempts: 1, pid: GONE, queued: false, ...change });

function isContext(value: object): value is ExtensionContext {
	return "hasUI" in value && "sessionManager" in value && "ui" in value;
}

interface Sent { readonly message: { customType: string; content: unknown }; readonly options: unknown }

/** A Pi that starts with session pi-1, `agoMs` after the last sign of life in `left`. */
function starts(t: TestContext, left: LiveWorkRecord | undefined, options: { agoMs?: number; provider?: string; hasUI?: boolean; sessionId?: string; untold?: EndedWorkReport } = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-wake-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const store = new LiveWorkStore(() => dir);
	if (left) store.records.write("pi-1", left, NOW - (options.agoMs ?? 5_000));
	if (options.untold) store.reports.write("pi-1", options.untold, NOW - 5_000);
	const sent: Sent[] = [];
	const notes: string[] = [];
	const ctx = {
		hasUI: options.hasUI ?? true,
		model: { provider: options.provider ?? ANTIGRAVITY_PROVIDER_ID },
		sessionManager: { getSessionId: () => options.sessionId ?? "pi-1" },
		ui: { notify: (text: string) => notes.push(text) },
	};
	assert.ok(isContext(ctx));
	const start = (reason: "startup" | "reload" | "resume" = "startup") => {
		const wake = new RestartWake({ sendMessage: (message, sendOptions) => { sent.push({ message, options: sendOptions }); } }, store, () => NOW);
		wake.check(ctx, reason);
		/** A run of Pi with one try for each answer; `heard` is how many of the messages before it reached the agent. */
		const run = (answers: ReadonlyArray<readonly [stopReason: string, errorMessage?: string]>, heard = true) => {
			answers.forEach(([stopReason, errorMessage], index) => {
				const told = heard && index === 0 ? [{ role: "custom", ...sent.at(-1)?.message }] : [{ role: "user" }];
				wake.agentEnded([...told, { role: "assistant", stopReason, errorMessage }]);
			});
			wake.agentSettled(ctx);
		};
		return { wake, run };
	};
	return { store, sent, notes, start, left: () => store.reports.read("pi-1")?.value, tick: (ms: number) => t.mock.timers.tick(ms) };
}
const settles = 10_000;

describe("what the agent reads after a restart", () => {
	it("names each task with the command to start it again", () => {
		const text = wakeText(record({ tasks: [task(3), { taskId: "task-4", command: `run ${"x".repeat(900)}` }, { taskId: "ada-1", label: "swarm member @ada (tests)", command: "" }] }));
		assert.match(text, /^Pi restarted, and that ended 3 of your background tasks\./);
		assert.match(text, /- ada-1: swarm member @ada \(tests\)\n\n/);
		assert.match(text, /- task-3: Watch inbox 3\n {2}inbox watch --since 3/);
		assert.ok(text.length < 1_800, "a long command is cut");
	});

	it("says that its own turn was cut off, with or without tasks", () => {
		assert.match(wakeText(record({ tasks: [], ownTurn: true })), /^Pi restarted while you worked on your own, and that cut your work off\. Go on from there\.$/);
		const both = wakeText(record({ ownTurn: true }));
		assert.match(both, /cut your work off/);
		assert.match(both, /ended 1 of your background tasks/);
	});
});

describe("RestartWake", () => {
	it("starts a turn that names the ended watcher, once Pi has started", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const { sent, start, tick } = starts(t, record());
		start();
		assert.equal(sent.length, 0, "Pi and its other extensions start first");
		tick(settles);
		assert.equal(sent.length, 1);
		assert.equal(sent[0].message.customType, RESTART_WAKE_TYPE);
		assert.match(String(sent[0].message.content), /task-3: Watch inbox 3/);
		assert.deepEqual(sent[0].options, { triggerTurn: true, deliverAs: "followUp" });
	});

	it("also after a kill, however long the session was quiet before it", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const { sent, start, tick } = starts(t, record({ ended: false }), { agoMs: 40 * MINUTE });
		start();
		tick(settles);
		assert.deepEqual(sent.map(({ options }) => options), [{ triggerTurn: true, deliverAs: "followUp" }]);
	});

	it("after a reload in the same process", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const { sent, start, tick } = starts(t, record({ pid: process.pid }));
		start();
		tick(settles);
		assert.equal(sent.length, 1);
	});

	it("says nothing while another Pi still runs the session", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const live = record({ ended: false, pid: process.ppid });
		const { sent, start, tick, store } = starts(t, live);
		start();
		tick(settles);
		assert.equal(sent.length, 0);
		assert.ok(store.records.read("pi-1"), "the record is the other Pi's");
		const stale = starts(t, live, { agoMs: 10 * MINUTE });
		stale.start();
		tick(settles);
		assert.equal(stale.sent.length, 1, "another program got the id of a Pi that was killed");
	});

	it("says nothing with no record, for another session, another model or a headless run", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const all = [starts(t, undefined), starts(t, record(), { sessionId: "pi-2" }), starts(t, record(), { provider: "anthropic" }), starts(t, record(), { hasUI: false })];
		for (const one of all) one.start();
		tick(all[0]);
		assert.deepEqual(all.map(({ sent }) => sent.length), [0, 0, 0, 0]);
		function tick(one: { tick: (ms: number) => void }) { one.tick(settles); }
	});

	it("says nothing while another Pi tells the agent already", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const { sent, start, tick } = starts(t, undefined, { untold: report({ pid: process.ppid }) });
		start();
		tick(settles);
		assert.equal(sent.length, 0);
	});

	it("spends no turn on a session opened again hours later: the next message carries it, once", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const { sent, notes, start, tick, left } = starts(t, record(), { agoMs: 180 * MINUTE });
		const queued = { deliverAs: "nextTurn" };
		start().wake.stop();
		tick(settles);
		assert.deepEqual(sent.map(({ options }) => options), [queued]);
		assert.match(notes[0], /1 background task ended/);
		start("reload").wake.stop();
		assert.equal(sent.length, 1, "Pi keeps a queued message over a reload");
		const { run } = start("resume");
		assert.deepEqual(sent.map(({ options }) => options), [queued, queued], "and not over a change to another session and back");
		run([["error", "fetch failed"]]);
		tick(60 * MINUTE);
		assert.equal(sent.length, 3, "it goes with the message after a failed one");
		assert.ok(left());
		run([["stop"]]);
		assert.equal(left(), undefined);
	});

	it("is done when the agent answered, or the user stopped the turn", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		for (const reason of ["stop", "aborted"]) {
			const { sent, start, tick, left, store } = starts(t, record());
			const { run } = start();
			assert.equal(store.records.read("pi-1"), undefined, "the report has it now");
			tick(settles);
			run([[reason]]);
			tick(settles);
			assert.equal(left(), undefined);
			start();
			tick(60 * MINUTE);
			assert.equal(sent.length, 1);
		}
	});

	it("tells it again when Pi ended in the middle of the turn, which aborts it too", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const { sent, start, tick } = starts(t, record());
		const { run, wake } = start();
		tick(settles);
		run([["aborted"]]);
		wake.stop();
		tick(settles);
		start();
		tick(settles);
		assert.equal(sent.length, 2);
	});

	it("tries again when the turn fails, also over another restart", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const { sent, start, tick, left } = starts(t, record());
		const first = start();
		tick(settles);
		first.run([["error", "fetch failed"]]);
		assert.equal(sent.length, 1, "not at once");
		tick(MINUTE);
		assert.equal(sent.length, 2);
		first.wake.stop();
		assert.equal(left()?.attempts, 2);
		const next = start();
		tick(settles);
		assert.equal(sent.length, 3);
		next.run([["stop"]]);
		assert.equal(left(), undefined);
	});

	it("goes on each hour for a day, as a spent quota needs, and then waits for the next message", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const { sent, notes, start, tick, left } = starts(t, record());
		const { run } = start();
		tick(settles);
		const fails = () => run([["error", "quota exceeded, resets in 9 h"]]);
		fails();
		tick(MINUTE);
		fails();
		tick(10 * MINUTE);
		for (let hour = 0; hour < 24; hour++) {
			assert.equal(sent.length, 3 + hour);
			fails();
			tick(59 * MINUTE);
			assert.equal(sent.length, 3 + hour);
			tick(MINUTE);
		}
		assert.equal(sent.length, 27);
		fails();
		assert.deepEqual([sent.length, sent.at(-1)?.options, notes.length], [28, { deliverAs: "nextTurn" }, 1]);
		tick(24 * 60 * MINUTE);
		assert.equal(sent.length, 28);
		run([["stop"]]);
		assert.equal(left(), undefined);
	});

	it("after three tries a restart does not start the next one at once, and loses nothing", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const { sent, start, tick } = starts(t, record(), { untold: report({ attempts: 3 }) });
		start();
		tick(settles);
		assert.equal(sent.length, 0, "a Pi that ends in each such turn");
		tick(60 * MINUTE);
		assert.equal(sent.length, 1);
	});

	it("starts a turn also when a long wake turn was cut off, and not when it was waiting for a message", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const long = starts(t, undefined, { untold: report({ endedAtMs: NOW - 100 * MINUTE }) });
		const queued = starts(t, undefined, { untold: report({ endedAtMs: NOW - 100 * MINUTE, queued: true }) });
		for (const { start } of [long, queued]) start();
		long.tick(settles);
		assert.deepEqual([long, queued].map(({ sent }) => sent.map(({ options }) => options)), [[{ triggerTurn: true, deliverAs: "followUp" }], [{ deliverAs: "nextTurn" }]]);
	});

	it("sends it again when Esc in the turn before it dropped it from Pi's queue", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const { sent, start, tick, left } = starts(t, record());
		const { run } = start();
		tick(settles);
		run([["aborted"]], false);
		tick(MINUTE);
		assert.equal(sent.length, 2);
		run([["stop"]]);
		assert.equal(left(), undefined);
	});

	it("leaves the first tries after an error to Pi, however long they take", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const { sent, start, tick, left } = starts(t, record());
		const { wake, run } = start();
		tick(settles);
		wake.agentEnded([{ role: "custom", ...sent[0].message }, { role: "assistant", stopReason: "error", errorMessage: "connection lost" }]);
		tick(5 * MINUTE);
		assert.equal(sent.length, 1, "Pi's own second try still runs");
		run([["stop"]], false);
		assert.equal(left(), undefined, "the message was in the run's first try");
		tick(60 * MINUTE);
		assert.equal(sent.length, 1);
	});

	it("a run without the message does not count as told", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const { sent, start, tick, left } = starts(t, record());
		const { run } = start();
		run([["stop"]], false);
		tick(settles);
		run([["error", "fetch failed"]]);
		run([["stop"]], false);
		assert.ok(left());
		tick(MINUTE);
		assert.equal(sent.length, 2);
		run([["stop"]]);
		assert.equal(left(), undefined);
	});

	it("does not repeat a turn that the thin-client policy refused", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const { sent, start, tick, left } = starts(t, record());
		const { run } = start();
		tick(settles);
		run([["error", new ThinClientPolicyError(REPLAY_REFUSED).message]]);
		tick(60 * MINUTE);
		assert.equal(sent.length, 1);
		assert.equal(left(), undefined);
	});

	it("new work has its own file: a further Pi hears of both, each command once", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const old = report({ tasks: [task(3), task(5)] });
		const again = { ...task(3), taskId: "task-9" };
		const { sent, start, tick, store, left } = starts(t, record({ tasks: [again] }), { untold: old });
		const { run } = start();
		tick(settles);
		assert.deepEqual(left()?.tasks.map(({ taskId }) => taskId), ["task-9", "task-5"]);
		assert.equal(left()?.attempts, 2, "a Pi that ends each time does not start turns for ever");
		store.records.write("pi-1", record({ pid: process.pid, ended: false }), NOW);
		run([["stop"]]);
		assert.deepEqual([sent.length, left(), store.records.read("pi-1")?.value.pid], [1, undefined, process.pid]);
	});

	it("tells the agent also when the disk takes nothing", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const { sent, notes, start, tick, store } = starts(t, record());
		t.mock.method(store.reports, "write", () => { throw new Error("no space left"); });
		start();
		tick(settles);
		assert.equal(sent.length, 1);
		assert.match(notes[0], /no space left/);
		assert.ok(store.records.read("pi-1"), "the record stays for the next Pi");
	});

	it("a session that ends first sends nothing; one that cannot be read says so", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const gone = starts(t, record());
		gone.start().wake.stop();
		gone.tick(settles);
		assert.equal(gone.sent.length, 0);
		const notes: string[] = [];
		const broken = { hasUI: true, model: { provider: ANTIGRAVITY_PROVIDER_ID }, sessionManager: { getSessionId: () => { throw new Error("replaced"); } }, ui: { notify: (text: string) => notes.push(text) } };
		assert.ok(isContext(broken));
		new RestartWake({ sendMessage: () => assert.fail("sent") }, gone.store, () => NOW).check(broken);
		assert.match(notes[0], /could not check .*: replaced/);
		const closed = { ...broken, ui: { notify: () => { throw new Error("stale"); } } };
		assert.ok(isContext(closed));
		assert.doesNotThrow(() => new RestartWake({ sendMessage: () => assert.fail("sent") }, gone.store, () => NOW).check(closed));
	});
});
