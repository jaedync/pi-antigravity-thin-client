import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { AgyActivityWatcher } from "../src/background/activity-watcher.ts";
import {
	deriveAgyActivity,
	deriveSubagentStatus,
	deriveSwarmMemberStatus,
	forActivity,
	parseTranscriptLine,
	type TranscriptStep,
} from "../src/background/agy-activity.ts";

const CONV = "0f0f0f0f-1111-2222-3333-444444444444";
const OUTPUT = "tool output line\n".repeat(5_000);

let nextIndex = 0;
function step(type: string, fields: Record<string, unknown> = {}): string {
	const index = nextIndex++;
	return JSON.stringify({
		step_index: index,
		source: "MODEL",
		type,
		status: "DONE",
		created_at: new Date(Date.UTC(2026, 11, 1, 0, 0, index)).toISOString(),
		...fields,
	});
}
const call = (name: string, args: Record<string, string>) => ({ name, args });
const calls = (...toolCalls: ReturnType<typeof call>[]) => step("PLANNER_RESPONSE", { tool_calls: toolCalls });
const background = (description: string) => {
	const id = `${CONV}/task-${nextIndex}`;
	return {
		id,
		line: step("GENERIC", {
			status: "RUNNING",
			content: `Tool is running as a background task with task id: ${id}\nTask Description: ${description}\nTask logs are available at: file:///tmp/x.log`,
		}),
	};
};

/** A conversation with every kind of step that the activity is read from, between large tool outputs. */
function conversation(): string[] {
	nextIndex = 0;
	const lines = [step("USER_INPUT", { content: `<USER_REQUEST>\n${OUTPUT}\n</USER_REQUEST>` })];
	const start = (toolCall: ReturnType<typeof call>, description: string): string => {
		lines.push(calls(toolCall));
		const task = background(description);
		lines.push(task.line);
		return task.id;
	};
	const manage = (args: Record<string, string>, answer: string) => {
		lines.push(calls(call("manage_task", args)));
		lines.push(step("GENERIC", { content: `Created At: 2026-12-01T00:00:00Z\nCompleted At: 2026-12-01T00:00:01Z\n${answer}` }));
	};
	lines.push(calls(call("write_to_file", { TargetFile: '"/w/a.ts"', CodeContent: JSON.stringify(OUTPUT), toolSummary: '"Write a.ts"' })));
	lines.push(step("GENERIC", { content: OUTPUT }));
	const build = start(call("run_command", { CommandLine: '"make build"', toolSummary: '"Build"' }), "make build");
	const serve = start(call("run_command", { CommandLine: '"make serve"', IsDaemon: "true" }), "make serve");
	const wait = start(call("schedule", { DurationSeconds: "30", Prompt: '"look again"', TimerCondition: `"${build}"` }), "Timer: 30s, Prompt: look again");
	const cron = start(call("schedule", { CronExpression: '"*/5 * * * *"', Prompt: '"check"' }), "Cron: */5 * * * *, Prompt: check");
	const lost = start(call("run_command", { CommandLine: '"sleep 9"' }), "sleep 9");
	const gone = start(call("run_command", { CommandLine: '"sleep 8"' }), "sleep 8");
	manage({ Action: '"kill"', TaskId: `"${cron}"` }, `Task "${cron}" cancelled.`);
	manage({ Action: '"kill"', TaskId: `"${lost}"` }, `cannot kill task "${lost}": task is not running (status: FAILED)`);
	manage({ Action: '"status"', TaskId: `"${serve}"` }, `Task: ${serve}\nStatus: RUNNING\nLog: ready`);
	manage({ Action: '"list"' }, `You have 2 background task(s) currently running:\n${JSON.stringify([{ taskId: serve }, { taskId: build }])}`);
	assert.ok(wait && gone);
	lines.push(calls(call("view_file", { AbsolutePath: '"/w/big.ts"' })));
	lines.push(step("VIEW_FILE", { content: OUTPUT }));
	lines.push(step("CHECKPOINT", { content: OUTPUT }));
	lines.push(step("PLANNER_RESPONSE", { content: "Started.", model: "gemini-4-neon-high" }));
	lines.push(step("SYSTEM_MESSAGE", { content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-01T00:01:00Z sender=${build} content=Task id "${build}" finished with result:\nCommand exited with code 2.\n</SYSTEM_MESSAGE>` }));
	lines.push(calls(call("invoke_subagent", { Role: '"Reviewer"', TypeName: '"self"', Model: '"gemini-4-neon"', Prompt: '"Review it"' })));
	lines.push(step("GENERIC", { content: OUTPUT }));
	lines.push(step("PLANNER_RESPONSE", { content: "The build failed." }));
	lines.push(calls(call("manage_task", { Action: '"list"' })));
	lines.push(step("GENERIC", { content: "No background tasks are currently running." }));
	return lines;
}

const parse = (lines: readonly string[]): TranscriptStep[] =>
	lines.map(parseTranscriptLine).filter((parsed): parsed is TranscriptStep => parsed !== undefined);
const heldCharacters = (steps: Iterable<TranscriptStep>): number => JSON.stringify([...steps]).length;

describe("what the activity watcher keeps of a transcript", () => {
	it("reads the same activity from the kept steps as from the whole ones, at every step", () => {
		const whole = parse(conversation());
		const kept = whole.map(forActivity);
		const outcomes = new Set<string>();
		const record = { conversationId: CONV, role: "Reviewer", state: "SUBAGENT_STATE_ALIVE", spawnStepIndex: whole.length };
		const member = { name: "@a", conversationId: CONV, role: "worker" };
		for (let end = 1; end <= whole.length; end++) {
			const activity = deriveAgyActivity(whole.slice(0, end), []);
			assert.deepEqual(deriveAgyActivity(kept.slice(0, end), []), activity);
			assert.deepEqual(
				deriveSubagentStatus(record, kept.slice(0, end), kept),
				deriveSubagentStatus(record, whole.slice(0, end), whole),
			);
			assert.deepEqual(deriveSwarmMemberStatus(member, kept.slice(0, end)), deriveSwarmMemberStatus(member, whole.slice(0, end)));
			for (const task of activity.tasks) outcomes.add(`${task.kind} ${task.finished?.outcome ?? "running"}`);
			for (const turn of activity.turns) outcomes.add(`turn ${turn.state}`);
		}
		assert.deepEqual([...outcomes].sort(), [
			"command failed", "command ok", "command running", "cron canceled", "cron running",
			"timer canceled", "timer running", "turn done", "turn running",
		]);
	});

	it("keeps no tool output and no file text of its own conversation and of its subagents", (t) => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-activity-memory-"));
		t.after(() => fs.rmSync(root, { recursive: true, force: true }));
		const lines = conversation();
		const child = "0db6b1dc-5462-49b5-b08c-c41c13d5d95b";
		const systemDir = (id: string) => path.join(root, "brain", id, ".system_generated");
		for (const id of [CONV, child]) {
			fs.mkdirSync(path.join(systemDir(id), "logs"), { recursive: true });
			fs.writeFileSync(path.join(systemDir(id), "logs", "transcript_full.jsonl"), `${lines.join("\n")}\n`);
		}
		fs.mkdirSync(path.join(systemDir(CONV), "subagents"));
		fs.writeFileSync(
			path.join(systemDir(CONV), "subagents", "a.json"),
			JSON.stringify({ conversationId: child, subagentDescriptor: { role: "Reviewer" }, state: "SUBAGENT_STATE_ALIVE", spawnStepIndex: 30 }),
		);
		const watcher = new AgyActivityWatcher({
			agySessionId: CONV,
			systemDir: systemDir(CONV),
			isAlive: () => true,
			onSnapshot() {},
			onTurnFinished() {},
		});
		watcher.poll();
		assert.equal(watcher.refresh().turns.length, 1);
		const readers = [watcher["transcript"], ...watcher["childReaders"].values()];
		assert.equal(readers.length, 2);
		for (const reader of readers) {
			assert.equal(reader.steps.size, lines.length);
			const held = heldCharacters(reader.steps.values());
			assert.ok(held < 10_000, `${held} characters kept of ${lines.join("\n").length}`);
		}
	});
});
