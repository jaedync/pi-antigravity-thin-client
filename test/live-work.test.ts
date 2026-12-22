import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it, type TestContext } from "node:test";
import type { ActivitySnapshot } from "../src/background/activity-watcher.ts";
import type { AutonomousTurn, BackgroundTask, SubagentStatus } from "../src/background/agy-activity.ts";
import { LiveWork } from "../src/background/live-work.ts";
import { LiveWorkStore } from "../src/background/live-work-store.ts";

const MINUTE = 60_000;
const START = Date.now();
const agy = { alive: true };
const session = { piSessionId: "pi-1", agySessionId: "agy-1", interactive: true, isAlive: () => agy.alive };
const task = (id: number, change: Partial<BackgroundTask> = {}): BackgroundTask => ({ taskId: `task-${id}`, stepIndex: id, kind: "command", description: `run ${id}`, startedAtMs: START + 1_000, ...change });
const watcher = (id: number, change: Partial<BackgroundTask> = {}) => task(id, { daemon: true, summary: `Watch ${id}`, ...change });
const turn = (change: Partial<AutonomousTurn> = {}): AutonomousTurn => ({ startStep: 1, state: "running", triggers: [], actions: [], texts: [], startedAtMs: START + 1_000, ...change });
const subagent = (change: Partial<SubagentStatus> = {}): SubagentStatus => ({ conversationId: "sub-1", role: "Reviewer", prompt: "Read the\ndiff", state: "working", toolCalls: 1, startedAtMs: START + 1_000, lastAtMs: START + 1_000, ...change });
const snapshot = (change: Partial<ActivitySnapshot> = {}): ActivitySnapshot => ({ agySessionId: "agy-1", tasks: [], logTails: new Map(), ...change });

function working(t: TestContext) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-live-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: START });
	agy.alive = true;
	const store = new LiveWorkStore(() => dir);
	const holds: boolean[] = [];
	const errors: string[] = [];
	const work = new LiveWork({ set: (_id, busy) => holds.push(busy), release: () => holds.push(false) }, store, (text) => errors.push(text));
	return { dir, store, work, errors, held: () => holds.at(-1) ?? false, left: () => store.records.read("pi-1") };
}

describe("LiveWork: what an update must wait for", () => {
	it("is a turn of agy's own, finite commands and timers, and working agents", (t) => {
		const { work, held } = working(t);
		const cases: Array<[Partial<ActivitySnapshot>, boolean]> = [
			[{}, false],
			[{ runningTurn: turn() }, true],
			[{ tasks: [task(1)] }, true],
			[{ tasks: [task(1, { kind: "timer" })] }, true],
			[{ tasks: [watcher(1)] }, false],
			[{ tasks: [task(1, { kind: "cron" })] }, false],
			[{ tasks: [task(1, { finished: { outcome: "ok" } })] }, false],
			[{ tasks: [task(1, { startedAtMs: START - 5_000 })] }, false],
		];
		for (const [change, expected] of cases) {
			work.update(session, snapshot(change));
			assert.equal(held(), expected, JSON.stringify(change));
		}
		work.update(session, undefined, Date.now());
		assert.equal(held(), false, "a late update without a turn is no work");
	});

	it("a working subagent holds, and one that agy never closed does not", (t) => {
		const { work, held } = working(t);
		const cases: Array<[Partial<SubagentStatus>, boolean]> = [
			[{}, true],
			[{ state: "idle" }, false],
			[{ state: "killed" }, false],
			[{ startedAtMs: START - 5_000, lastAtMs: START - 4_000 }, false],
			[{ startedAtMs: START - 5_000 }, true],
		];
		for (const [change, expected] of cases) {
			work.update(session, snapshot({ subagents: [subagent(change)] }));
			assert.equal(held(), expected, JSON.stringify(change));
		}
		t.mock.timers.tick(61 * MINUTE);
		assert.equal(held(), false, "it shows nothing new for an hour");
	});

	it("ends for a turn that shows nothing new for an hour, and for a task after 12 hours", (t) => {
		const { work, held } = working(t);
		work.update(session, snapshot({ runningTurn: turn() }));
		t.mock.timers.tick(50 * MINUTE);
		work.update(session, snapshot({ runningTurn: turn({ texts: ["Next I read the log."] }) }));
		t.mock.timers.tick(50 * MINUTE);
		assert.equal(held(), true, "it went on");
		work.update(session, snapshot({ runningTurn: turn({ texts: ["Next I read the log."] }) }), Date.now());
		t.mock.timers.tick(50 * MINUTE);
		assert.equal(held(), true, "agy streams it");
		t.mock.timers.tick(11 * MINUTE);
		assert.equal(held(), false);
		work.update(session, snapshot({ tasks: [task(1, { startedAtMs: Date.now() })] }));
		t.mock.timers.tick(11 * 60 * MINUTE);
		assert.equal(held(), true);
		t.mock.timers.tick(61 * MINUTE);
		assert.equal(held(), false);
	});

	it("ends after a day of one task after another, until a moment without any", (t) => {
		const { work, held } = working(t);
		const next = (id: number) => work.update(session, snapshot({ tasks: [task(id, { startedAtMs: Date.now() })] }));
		for (let id = 1; id <= 4; id++) { next(id); t.mock.timers.tick(5 * 60 * MINUTE); assert.equal(held(), true); }
		next(5);
		t.mock.timers.tick(5 * 60 * MINUTE);
		assert.equal(held(), false);
		work.update(session, snapshot());
		next(6);
		assert.equal(held(), true);
	});
});

describe("LiveWork: what a restart ends", () => {
	it("is on disk while it runs, and gone when nothing runs", (t) => {
		const { work, left } = working(t);
		work.update(session, snapshot({ tasks: [watcher(1), task(2)] }));
		const { value } = left() ?? assert.fail("no record");
		assert.deepEqual(value, { version: 1, piSessionId: "pi-1", agySessionId: "agy-1", pid: process.pid, ended: false, ownTurn: false, tasks: [{ taskId: "task-1", label: "Watch 1", command: "run 1" }, { taskId: "task-2", command: "run 2" }] });
		work.update(session, snapshot({ tasks: [watcher(1, { finished: { outcome: "canceled" } })], runningTurn: turn() }));
		t.mock.timers.tick(7_000);
		assert.deepEqual([left()?.value.tasks, left()?.value.ownTurn], [[], true], "stopped by Esc or by the agent; its own turn goes on");
		work.update(session, snapshot());
		assert.equal(left(), undefined);
	});

	it("names a subagent with its task, so work that only subagents do is on it too", (t) => {
		const { work, left } = working(t);
		work.update(session, snapshot({ subagents: [subagent()], swarmMembers: [{ name: "@ada", conversationId: "ada-1", role: "tests", state: "working" }, { name: "@bob", conversationId: "bob-1", role: "docs", state: "parked" }] }));
		assert.deepEqual(left()?.value.tasks, [{ taskId: "sub-1", label: "subagent Reviewer", command: "Read the diff" }, { taskId: "ada-1", label: "swarm member @ada (tests)", command: "" }]);
	});

	it("keeps what ended badly right before Pi does: a host that shuts down ends the commands and agy first", (t) => {
		const watch = [watcher(1)];
		const endings: Array<[string, () => Partial<ActivitySnapshot>, boolean]> = [
			["the command got the signal", () => ({ tasks: [watcher(1, { finished: { outcome: "failed", exitCode: 143 } })] }), true],
			["Pi's end aborted a turn", () => ({ tasks: [watcher(1, { finished: { outcome: "canceled" } })] }), true],
			["agy is gone", () => { agy.alive = false; return {}; }, true],
			["it ended well", () => ({ tasks: [watcher(1, { finished: { outcome: "ok" } })] }), false],
		];
		for (const [name, ends, stays] of endings) {
			const { work, left } = working(t);
			work.update(session, snapshot({ tasks: watch }));
			work.update(session, snapshot(ends()));
			t.mock.timers.tick(4_000);
			work.end();
			assert.deepEqual([left()?.value.tasks.length, left()?.value.ended], stays ? [1, true] : [undefined, undefined], name);
			t.mock.timers.reset();
		}
	});

	it("stays after agy's process ends alone, with its last sign of life, until a new one runs", (t) => {
		const { work, left, held } = working(t);
		work.update(session, snapshot({ tasks: [watcher(1), task(2)] }));
		t.mock.timers.tick(MINUTE);
		agy.alive = false;
		work.update(session, snapshot());
		assert.equal(held(), false);
		t.mock.timers.tick(30 * MINUTE);
		assert.deepEqual([left()?.value.tasks.length, left()?.writtenAtMs], [2, START + MINUTE]);
		agy.alive = true;
		work.update(session, snapshot({ tasks: [watcher(1), task(2)] }));
		assert.equal(held(), false, "agy never wrote their end");
		t.mock.timers.tick(7_000);
		assert.equal(left(), undefined);
		work.update(session, snapshot({ tasks: [watcher(3, { startedAtMs: Date.now() })] }));
		work.end();
		assert.deepEqual(left()?.value.tasks.map(({ taskId }) => taskId), ["task-3"]);
	});

	it("does not remove the record of another Pi on the same session, and writes its own again", (t) => {
		const { work, store, left } = working(t);
		work.update(session, snapshot({ tasks: [watcher(1)] }));
		const other = { version: 1 as const, piSessionId: "pi-1", agySessionId: "agy-1", pid: 1, ended: true, ownTurn: false, tasks: [] };
		store.records.write("pi-1", other);
		t.mock.timers.tick(MINUTE);
		assert.deepEqual([left()?.value.pid, left()?.value.ended], [process.pid, false]);
		store.records.write("pi-1", other);
		work.forget();
		assert.equal(left()?.value.pid, 1);
	});

	it("touches the disk twice a minute at most, however much agy streams", (t) => {
		const { work, store } = working(t);
		const now = snapshot({ tasks: [watcher(1)], runningTurn: turn() });
		work.update(session, now);
		const touch = t.mock.method(store.records, "touch");
		const write = t.mock.method(store.records, "write");
		for (let chunk = 0; chunk < 600; chunk++) { t.mock.timers.tick(100); work.update(session, now, Date.now()); }
		assert.deepEqual([touch.mock.callCount(), write.mock.callCount()], [2, 0]);
	});

	it("shows a sign of life each minute", (t) => {
		const { work, left } = working(t);
		work.update(session, snapshot({ tasks: [watcher(1)] }));
		t.mock.timers.tick(45 * MINUTE);
		assert.equal(left()?.writtenAtMs, START + 45 * MINUTE);
	});

	it("comes back when something removed it", (t) => {
		const { work, left, store, errors } = working(t);
		work.update(session, snapshot({ tasks: [watcher(1)] }));
		store.records.remove("pi-1");
		t.mock.timers.tick(MINUTE);
		assert.equal(left()?.value.tasks.length, 1);
		assert.deepEqual(errors, []);
	});

	it("stays after Pi ends in order, and goes with a conversation that Pi leaves", (t) => {
		const { work, left } = working(t);
		work.update(session, snapshot({ tasks: [watcher(1)] }));
		work.end();
		assert.equal(left()?.value.ended, true);
		t.mock.timers.tick(5 * MINUTE);
		assert.equal(left()?.writtenAtMs, START, "nothing runs any more");
		work.update(session, snapshot({ tasks: [watcher(1)] }));
		work.forget();
		assert.equal(left(), undefined);
	});

	it("does not touch the record of the process before it until it has work of its own", (t) => {
		const { work, store, left } = working(t);
		store.records.write("pi-1", { version: 1, piSessionId: "pi-1", agySessionId: "agy-1", pid: 1, ended: true, ownTurn: false, tasks: [{ taskId: "task-1", command: "x" }] }, START);
		work.update(session, snapshot({ tasks: [watcher(1, { startedAtMs: START - 60_000 })] }));
		work.forget();
		assert.equal(left()?.value.pid, 1);
	});

	it("is not kept for a headless run", (t) => {
		const { work, left } = working(t);
		work.update({ ...session, interactive: false }, snapshot({ tasks: [watcher(1)] }));
		assert.equal(left(), undefined);
	});

	it("a disk that takes nothing is said once and stops nothing", (t) => {
		const { work, errors, dir, held } = working(t);
		fs.rmSync(dir, { recursive: true });
		fs.writeFileSync(dir, "a file in the way");
		work.update(session, snapshot({ tasks: [task(1)] }));
		work.update(session, snapshot({ tasks: [task(1), task(2)] }));
		assert.equal(held(), true);
		assert.equal(errors.length, 1);
	});
});

describe("LiveWorkStore", () => {
	it("reads only its own files, and drops those of a month ago", (t) => {
		const { store, dir } = working(t);
		const { records, reports } = store;
		assert.equal(records.read("nobody"), undefined);
		fs.writeFileSync(path.join(dir, "bad.json"), "{");
		fs.writeFileSync(path.join(dir, "other.json"), JSON.stringify({ version: 2 }));
		assert.equal(records.read("bad"), undefined);
		assert.equal(records.read("other"), undefined);
		const record = { version: 1 as const, piSessionId: "../old", agySessionId: "a", pid: 1, ended: true, ownTurn: false, tasks: [] };
		const report = { version: 1 as const, tasks: [], ownTurn: true, endedAtMs: START, attempts: 1, pid: 1, queued: false };
		records.write("../old", record, START - 40 * 24 * 60 * MINUTE);
		reports.write("../old", report, START);
		assert.equal(fs.readdirSync(dir).length, 4, "a name from outside stays in the folder");
		assert.deepEqual([records.read("../old")?.value, reports.read("../old")?.value], [record, report]);
		assert.equal(fs.statSync(path.join(dir, `${encodeURIComponent("../old")}.json`)).mode & 0o777, 0o600);
		store.prune(START);
		assert.deepEqual([records.read("../old"), reports.read("../old")?.value], [undefined, report]);
	});
});
