import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
	normalizeContext,
	type Model,
	type UserMessage,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { AcpProcessManager } from "../src/acp/process-manager.ts";
import { AgyActivityWatcher } from "../src/background/activity-watcher.ts";
import {
	BackgroundActivityController,
	type BackgroundCoordinatorLike,
} from "../src/background/background-controller.ts";
import {
	formatBackgroundWaitLabel,
	TurnWaitStatusPresenter,
	WORKING_STATUS_EVENT,
	type WorkingStatusEventPayload,
} from "../src/background/turn-wait-status.ts";
import { DEFAULT_BRIDGE_CONFIG, type BridgeConfig } from "../src/config.ts";
import { TurnCoordinator } from "../src/session/turn-coordinator.ts";
import {
	AgyTurnMirrorBroker,
	createAgyMirrorToolDefinitions,
} from "../src/tools/agy-mirror-tools.ts";
import {
	AUTONOMOUS_ENTRY_TYPE,
	BackgroundActivityView,
	IDLE_SPINNER_INTERVAL_MS,
	LIVE_SPINNER_INTERVAL_MS,
	LIVE_STALE_MS,
	type ActivityDisplay,
	type ThemeLike,
	widgetTickIntervalMs,
} from "../src/ui/background-activity.ts";

const CONV = "1a1a1a1a-2222-3333-4444-555555555555";

const TEST_MODEL: Model<"antigravity-acp"> = {
	id: "gemini-4-neon",
	name: "Gemini 4 Neon",
	api: "antigravity-acp",
	provider: "antigravity",
	baseUrl: "local://antigravity-acp",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_048_576,
	maxTokens: 65_536,
};

const plainTheme: ThemeLike = {
	fg: (_color, text) => text,
	bg: (_color, text) => text,
	bold: (text) => text,
};

function isExtensionContext(value: object): value is ExtensionContext {
	return "hasUI" in value && "cwd" in value && "ui" in value;
}

function isTui(value: object): value is TUI {
	return "requestRender" in value;
}

function isExtensionApi(value: object): value is ExtensionAPI {
	return (
		"getAllTools" in value &&
		"appendEntry" in value &&
		"getSessionName" in value &&
		"setSessionName" in value
	);
}

interface RecordedUiCalls {
	setWidgetCount: number;
	setStatusCalls: Array<{ key: string; text: string | undefined }>;
	setWorkingMessageCalls: Array<string | undefined>;
	renderRequests: number;
	mountedWidget: Component | undefined;
}

function createRecordingContext(
	cwd: string,
	options: {
		sessionId?: string;
		provider?: string;
		entries?: Array<Record<string, unknown>>;
		onGetEntries?: () => void;
	} = {},
): { ctx: ExtensionContext; calls: RecordedUiCalls } {
	const calls: RecordedUiCalls = {
		setWidgetCount: 0,
		setStatusCalls: [],
		setWorkingMessageCalls: [],
		renderRequests: 0,
		mountedWidget: undefined,
	};
	const tuiStub = {
		requestRender: () => {
			calls.renderRequests++;
		},
	};
	if (!isTui(tuiStub)) {
		throw new Error("TUI stub missing requestRender");
	}
	const entries = options.entries ?? [];
	const sessionManager = {
		getSessionId: () => options.sessionId ?? "pi-session-1",
		getEntries: () => {
			options.onGetEntries?.();
			return entries;
		},
	};
	const ctxObj = {
		hasUI: true,
		cwd,
		model: { provider: options.provider ?? "antigravity", id: "gemini-4-neon" },
		sessionManager,
		ui: {
			setStatus: (key: string, text: string | undefined) => {
				calls.setStatusCalls.push({ key, text });
			},
			setWorkingMessage: (message: string | undefined) => {
				calls.setWorkingMessageCalls.push(message);
			},
			setWidget: (
				_key: string,
				factory: ((tui: TUI, theme: ThemeLike) => Component) | undefined,
			) => {
				calls.setWidgetCount++;
				if (typeof factory === "function") {
					calls.mountedWidget = factory(tuiStub, plainTheme);
				} else {
					calls.mountedWidget = undefined;
				}
			},
			notify: () => {},
		},
	};
	if (!isExtensionContext(ctxObj)) {
		throw new Error("Context stub missing required ExtensionContext fields");
	}
	return { ctx: ctxObj, calls };
}

function createEventRecordingPi(): {
	pi: ExtensionAPI;
	emitted: Array<{ channel: string; data: unknown }>;
} {
	const emitted: Array<{ channel: string; data: unknown }> = [];
	const stub = {
		getAllTools: () => [],
		appendEntry: () => {},
		getSessionName: () => undefined,
		setSessionName: () => {},
		events: {
			emit: (channel: string, data: unknown) => {
				emitted.push({ channel, data });
			},
			on: () => () => {},
		},
	};
	if (!isExtensionApi(stub)) {
		throw new Error("Stub ExtensionAPI missing required methods");
	}
	return { pi: stub, emitted };
}

function writeWaitStatusMockAgy(dir: string): string {
	const binPath = path.join(dir, "mock-agy-wait-status.mjs");
	const source = `#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";

const mockRoot = ${JSON.stringify(dir)};
const sessions = new Map();

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

function appendTranscriptSteps(sessionId, entries) {
  const logsDir = path.join(mockRoot, ".gemini", "antigravity-cli", "brain", sessionId, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const file = path.join(logsDir, "transcript.jsonl");
  fs.appendFileSync(file, entries.map((e) => JSON.stringify(e) + "\\n").join(""));
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "mock-agy", version: "1.5.20" },
        agentCapabilities: { sessionCapabilities: { resume: {} } },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    const sessionId = "wait-sess-" + (sessions.size + 1);
    sessions.set(sessionId, { inFlightPromptId: undefined, timers: [] });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId,
        configOptions: [
          { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] },
          { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] },
        ],
      },
    });
    return;
  }

  if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/cancel") {
    const sess = sessions.get(msg.params?.sessionId);
    if (sess) {
      for (const timer of sess.timers) clearTimeout(timer);
      sess.timers = [];
      if (sess.inFlightPromptId !== undefined) {
        const id = sess.inFlightPromptId;
        sess.inFlightPromptId = undefined;
        send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
      }
    }
    return;
  }

  if (msg.method === "session/prompt") {
    const sessionId = msg.params.sessionId;
    const sess = sessions.get(sessionId);
    const text = (msg.params.prompt || []).map((b) => b.text || "").join("\\n");

    if (text === "TEXT_THEN_BG_WAIT_THEN_RESUME") {
      if (sess) sess.inFlightPromptId = msg.id;
      appendTranscriptSteps(sessionId, [
        { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: text },
        { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run_command", args: { CommandLine: '"postbox watch"', toolSummary: '"Postbox watch"' } }] },
        { step_index: 2, source: "MODEL", type: "GENERIC", status: "RUNNING", content: "Tool is running as a background task with task id: " + sessionId + "/task-2\\nTask Description: postbox watch\\nTask logs are available at: file:///x" },
        { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "Started postbox watch." },
      ]);
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Started postbox watch." } } },
      });
      const resumeTimer = setTimeout(() => {
        if (sess?.inFlightPromptId !== msg.id) return;
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: " New message arrived." } } },
        });
      }, 220);
      const finishTimer = setTimeout(() => {
        if (sess?.inFlightPromptId !== msg.id) return;
        appendTranscriptSteps(sessionId, [
          { step_index: 4, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", content: '<SYSTEM_MESSAGE>\\n[Message] timestamp=2026-12-17T18:00:00Z sender=' + sessionId + '/task-2 priority=HIGH content=Task id "' + sessionId + '/task-2" finished with result:\\nCommand exited with code 0.\\n</SYSTEM_MESSAGE>' },
        ]);
        sess.inFlightPromptId = undefined;
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }, 360);
      sess?.timers.push(resumeTimer, finishTimer);
      return;
    }

    if (text === "QUIET_PRE_TOKEN_WITH_BG") {
      if (sess) sess.inFlightPromptId = msg.id;
      appendTranscriptSteps(sessionId, [
        { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: "prev" },
        { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run_command", args: { CommandLine: '"postbox watch"', toolSummary: '"Postbox watch"' } }] },
        { step_index: 2, source: "MODEL", type: "GENERIC", status: "RUNNING", content: "Tool is running as a background task with task id: " + sessionId + "/task-bg\\nTask Description: postbox watch\\nTask logs are available at: file:///x" },
      ]);
      // Reply after 120ms (longer than 60ms post-text delay, shorter than 4x=240ms pre-token delay).
      const replyTimer = setTimeout(() => {
        if (sess?.inFlightPromptId !== msg.id) return;
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Quick reply." } } },
        });
        sess.inFlightPromptId = undefined;
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }, 120);
      sess?.timers.push(replyTimer);
      return;
    }

    if (text === "TEXT_THEN_QUIET_NO_BG") {
      if (sess) sess.inFlightPromptId = msg.id;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Thinking..." } } },
      });
      const finishTimer = setTimeout(() => {
        if (sess?.inFlightPromptId !== msg.id) return;
        sess.inFlightPromptId = undefined;
        send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }, 180);
      sess?.timers.push(finishTimer);
      return;
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" } } },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`;
	fs.writeFileSync(binPath, source, { mode: 0o755 });
	return binPath;
}

describe("Bug 1: BackgroundActivityWidget timer cadence and UI deduplication", () => {
	it("computes 120ms only when live streaming, 1000ms for waiting background items, and undefined when idle", () => {
		const now = 100_000;
		const empty: ActivityDisplay = { agySessionId: CONV, tasks: [], logTails: new Map() };
		assert.equal(widgetTickIntervalMs(empty, now), undefined);

		const lingeringFinished: ActivityDisplay = {
			agySessionId: CONV,
			tasks: [
				{
					taskId: "task-1",
					stepIndex: 1,
					kind: "command",
					description: "done cmd",
					startedAtMs: now - 5_000,
					finished: { outcome: "ok", exitCode: 0, atMs: now - 1_000 },
				},
			],
			subagents: [{ conversationId: "sub-1", state: "idle", toolCalls: 1, lastAtMs: now - 1_000 }],
			swarmMembers: [{ conversationId: "sw-1", name: "w1", role: "worker", state: "idle", lastAtMs: now - 1_000 }],
			logTails: new Map(),
		};
		assert.equal(widgetTickIntervalMs(lingeringFinished, now), undefined);

		const waitingTask: ActivityDisplay = {
			agySessionId: CONV,
			tasks: [
				{
					taskId: "task-2",
					stepIndex: 2,
					kind: "command",
					description: "postbox watch",
					startedAtMs: now - 5_000,
				},
			],
			logTails: new Map(),
		};
		assert.equal(widgetTickIntervalMs(waitingTask, now), IDLE_SPINNER_INTERVAL_MS);
		assert.equal(IDLE_SPINNER_INTERVAL_MS, 1_000);

		const liveStreaming: ActivityDisplay = {
			...waitingTask,
			live: {
				startedAtMs: now - 500,
				lastAtMs: now - 100,
				text: "Checking inbox",
				toolCalls: 0,
				thinking: false,
			},
		};
		assert.equal(widgetTickIntervalMs(liveStreaming, now), LIVE_SPINNER_INTERVAL_MS);
		assert.equal(LIVE_SPINNER_INTERVAL_MS, 120);

		// Once live goes stale, cadence slows back to 1000ms while background task remains.
		assert.equal(widgetTickIntervalMs(liveStreaming, now + LIVE_STALE_MS), IDLE_SPINNER_INTERVAL_MS);
	});

	it("ticks at 1Hz when waiting on background tasks, 120ms when live streaming, and stops when all items finish", (t) => {
		t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000_000 });
		const view = new BackgroundActivityView();
		const { ctx, calls } = createRecordingContext(os.tmpdir());
		try {
			const waiting: ActivityDisplay = {
				agySessionId: CONV,
				tasks: [
					{
						taskId: "task-2",
						stepIndex: 2,
						kind: "command",
						description: "postbox watch",
						startedAtMs: 995_000,
					},
				],
				logTails: new Map(),
			};
			view.show(ctx, waiting);
			calls.renderRequests = 0;

			// Over 2,500ms at 1Hz, expect 2 renders (at 1000ms and 2000ms), NOT ~20 renders at 120ms.
			t.mock.timers.tick(2_500);
			assert.equal(calls.renderRequests, 2, "idle background task widget must tick at 1Hz");

			// Switching to live streaming speeds up to 120ms.
			const nowAfterWait = Date.now();
			const streaming: ActivityDisplay = {
				...waiting,
				live: {
					startedAtMs: nowAfterWait,
					lastAtMs: nowAfterWait,
					text: "Streaming tokens",
					toolCalls: 0,
					thinking: false,
				},
			};
			view.show(ctx, streaming);
			calls.renderRequests = 0;
			t.mock.timers.tick(600);
			assert.equal(calls.renderRequests, 5, "live autonomous stream must tick at 120ms");

			// After LIVE_STALE_MS elapses without new chunks, timer downshifts automatically to 1Hz.
			t.mock.timers.tick(LIVE_STALE_MS);
			calls.renderRequests = 0;
			t.mock.timers.tick(2_100);
			assert.equal(calls.renderRequests, 2, "stale live stream must downshift back to 1Hz");

			// Once all tasks finish (only lingering), timer stops completely (0 renders).
			const lingering: ActivityDisplay = {
				agySessionId: CONV,
				tasks: [
					{
						taskId: "task-2",
						stepIndex: 2,
						kind: "command",
						description: "postbox watch",
						startedAtMs: 995_000,
						finished: { outcome: "ok", exitCode: 0, atMs: Date.now() },
					},
				],
				logTails: new Map(),
			};
			view.show(ctx, lingering);
			calls.renderRequests = 0;
			t.mock.timers.tick(5_000);
			assert.equal(calls.renderRequests, 0, "finished lingering tasks must not keep a timer running");
		} finally {
			view.clear();
		}
	});

	it("skips redundant setWidget, setStatus, and requestRender calls when snapshot is unchanged", () => {
		const view = new BackgroundActivityView();
		const { ctx, calls } = createRecordingContext(os.tmpdir());
		try {
			const snapshot: ActivityDisplay = {
				agySessionId: CONV,
				tasks: [
					{
						taskId: "task-2",
						stepIndex: 2,
						kind: "command",
						description: "postbox watch",
						startedAtMs: 1_000,
					},
				],
				logTails: new Map([["task-2", "waiting"]]),
			};
			view.show(ctx, snapshot);
			assert.equal(calls.setWidgetCount, 1);
			assert.equal(calls.setStatusCalls.length, 1);
			calls.renderRequests = 0;

			// Repeated identical snapshots trigger zero redundant UI calls.
			view.show(ctx, { ...snapshot, logTails: new Map([["task-2", "waiting"]]) });
			view.show(ctx, { ...snapshot, logTails: new Map([["task-2", "waiting"]]) });
			assert.equal(calls.setWidgetCount, 1, "must not remount widget on unchanged snapshot");
			assert.equal(calls.setStatusCalls.length, 1, "must not spam setStatus on unchanged badge");
			assert.equal(calls.renderRequests, 0, "must not requestRender when snapshot is unchanged");

			// Empty view clear when already cleared is also a no-op.
			view.clear();
			const widgetCallsAfterClear = calls.setWidgetCount;
			const statusCallsAfterClear = calls.setStatusCalls.length;
			view.show(ctx, { agySessionId: CONV, tasks: [], logTails: new Map() });
			assert.equal(calls.setWidgetCount, widgetCallsAfterClear);
			assert.equal(calls.setStatusCalls.length, statusCallsAfterClear);
		} finally {
			view.clear();
		}
	});

	it("keeps immutable live.lastAtMs keepalive updates fresh without triggering extra renders", (t) => {
		t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000_000 });
		const view = new BackgroundActivityView();
		const { ctx, calls } = createRecordingContext(os.tmpdir());
		try {
			const base: ActivityDisplay = {
				agySessionId: CONV,
				tasks: [],
				logTails: new Map(),
				live: {
					startedAtMs: 1_000_000,
					lastAtMs: 1_000_000,
					text: "Working",
					toolCalls: 0,
					thinking: false,
				},
			};
			view.show(ctx, base);
			t.mock.timers.tick(Math.floor(LIVE_STALE_MS * 0.75));
			const rendersBefore = calls.renderRequests;
			const refreshedNow = Date.now();
			// Immutable refresh changing only lastAtMs: must not trigger an immediate render, yet must stay fresh past initial LIVE_STALE_MS.
			view.show(ctx, {
				...base,
				live: { ...base.live!, lastAtMs: refreshedNow },
			});
			assert.equal(calls.renderRequests, rendersBefore, "lastAtMs-only refresh must not trigger immediate requestRender");
			t.mock.timers.tick(Math.floor(LIVE_STALE_MS * 0.5));
			assert.ok(calls.mountedWidget, "widget should remain mounted");
			const lines = calls.mountedWidget.render(100);
			assert.ok(lines.length > 0, "live widget must stay fresh after immutable lastAtMs refresh");
		} finally {
			view.clear();
		}
	});
});

describe("Bug 1: O(1) amortized polling in AgyActivityWatcher and BackgroundActivityController", () => {
	it("avoids re-scanning getEntries() on unchanged syncs and scans incrementally on re-attach", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-cpu-ctrl-"));
		try {
			const entries: Array<Record<string, unknown>> = [];
			for (let i = 0; i < 500; i++) {
				entries.push({ type: "message", id: `m-${i}` });
			}
			entries.push({
				type: "custom",
				customType: AUTONOMOUS_ENTRY_TYPE,
				data: {
					version: 1,
					agySessionId: CONV,
					startStep: 4,
					state: "done",
					triggers: [],
					actions: [],
					text: "done",
				},
			});
			let getEntriesCount = 0;
			const { ctx } = createRecordingContext(tmpDir, {
				sessionId: "pi-long",
				entries,
				onGetEntries: () => {
					getEntriesCount++;
				},
			});
			const config: BridgeConfig = { ...DEFAULT_BRIDGE_CONFIG, geminiDir: tmpDir };
			const coord: BackgroundCoordinatorLike = {
				config,
				getActiveContext: () => ctx,
				getTelemetrySnapshot: () => ({ agySessionId: CONV }),
				isAgySessionAlive: () => true,
			};
			const controller = new BackgroundActivityController(
				{ appendEntry: () => {} },
				coord,
			);
			try {
				controller.sync(ctx);
				assert.equal(getEntriesCount, 1);

				// Repeated syncs on the same session must never re-scan getEntries().
				controller.sync(ctx);
				controller.sync(ctx);
				controller.sync(ctx);
				assert.equal(getEntriesCount, 1);

				// clearLive() when no live stream was active must not cause extra renders.
				controller.clearLive();
				assert.equal(getEntriesCount, 1);
			} finally {
				controller.stop();
			}
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("returns stable cached activity without recomputing when transcript and messages are unchanged", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-watcher-cache-"));
		try {
			fs.mkdirSync(path.join(dir, "logs"), { recursive: true });
			fs.mkdirSync(path.join(dir, "messages"), { recursive: true });
			fs.writeFileSync(
				path.join(dir, "logs", "transcript_full.jsonl"),
				[
					JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: "watch" }),
					JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run_command", args: { CommandLine: '"postbox watch"', toolSummary: '"Postbox watch"' } }] }),
					JSON.stringify({ step_index: 2, source: "MODEL", type: "GENERIC", status: "RUNNING", content: `Tool is running as a background task with task id: ${CONV}/task-2\nTask Description: postbox watch` }),
				].join("\n") + "\n",
			);
			const snapshots: number[] = [];
			const watcher = new AgyActivityWatcher({
				agySessionId: CONV,
				systemDir: dir,
				isAlive: () => true,
				onSnapshot: () => snapshots.push(1),
				onTurnFinished: () => {},
			});

			const first = watcher.refresh();
			const second = watcher.refresh();
			// Exact same cached AgyActivity object reference when no file changed!
			assert.strictEqual(second, first, "refresh() must return cached activity when transcript and messages did not change");

			watcher.poll();
			assert.equal(snapshots.length, 1);
			watcher.poll();
			watcher.poll();
			assert.equal(snapshots.length, 1, "poll() must not emit duplicate snapshots when unchanged");

			// Appending a new line invalidates the cache and returns updated activity.
			fs.appendFileSync(
				path.join(dir, "logs", "transcript_full.jsonl"),
				`${JSON.stringify({ step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", content: "Watching." })}\n`,
			);
			const third = watcher.refresh();
			assert.notStrictEqual(third, first, "refresh() must recompute when new steps arrive");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("Bug 2: Background wait working-status summary and prompt transition", () => {
	it("formats concise working-status labels and ignores daemons and parked swarm workers", () => {
		assert.equal(formatBackgroundWaitLabel(undefined), undefined);
		assert.equal(
			formatBackgroundWaitLabel({ tasks: 0, subagents: 0, swarmWorkers: 0 }),
			undefined,
		);
		assert.equal(
			formatBackgroundWaitLabel({ tasks: 1, subagents: 0, swarmWorkers: 0, singleLabel: "Postbox watch" }),
			"Waiting for 1 background task (Postbox watch)",
		);
		assert.equal(
			formatBackgroundWaitLabel({ tasks: 2, subagents: 0, swarmWorkers: 0 }),
			"Waiting for 2 background tasks",
		);
		assert.equal(
			formatBackgroundWaitLabel({ tasks: 1, subagents: 1, swarmWorkers: 0 }),
			"Waiting for 1 background task, 1 subagent",
		);
		assert.equal(
			formatBackgroundWaitLabel({ tasks: 0, subagents: 0, swarmWorkers: 1, singleLabel: "@worker-1" }),
			"Waiting for 1 swarm worker (@worker-1)",
		);

		// Verify presenter deduplicates and emits clean pi.events + ctx.ui.setWorkingMessage.
		const { pi, emitted } = createEventRecordingPi();
		const { ctx, calls } = createRecordingContext(os.tmpdir(), { sessionId: "pi-s-9" });
		const presenter = new TurnWaitStatusPresenter(pi);
		presenter.clear();
		assert.equal(calls.setWorkingMessageCalls.length, 0, "clear() when inactive must be a no-op");
		assert.equal(emitted.length, 0);

		presenter.set(ctx, "Waiting for 1 background task");
		presenter.set(ctx, "Waiting for 1 background task");
		assert.deepEqual(calls.setWorkingMessageCalls, ["Waiting for 1 background task..."]);
		assert.deepEqual(emitted, [
			{
				channel: WORKING_STATUS_EVENT,
				data: {
					sessionId: "pi-s-9",
					message: "Waiting for 1 background task",
					kind: "background-wait",
				} satisfies WorkingStatusEventPayload,
			},
		]);

		presenter.clear();
		presenter.clear();
		assert.deepEqual(calls.setWorkingMessageCalls, ["Waiting for 1 background task...", undefined]);
		assert.equal(emitted.length, 2);
		assert.deepEqual(emitted[1], {
			channel: WORKING_STATUS_EVENT,
			data: {
				sessionId: "pi-s-9",
				message: undefined,
			} satisfies WorkingStatusEventPayload,
		});
	});

	it("transitions working status promptly after agy stops printing tokens while waiting on background tasks, and clears on new chunks and turn end", async () => {
		const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-wait-status-"));
		const binPath = writeWaitStatusMockAgy(tmpRoot);
		const pm = new AcpProcessManager();
		const broker = new AgyTurnMirrorBroker();
		const config: BridgeConfig = {
			...DEFAULT_BRIDGE_CONFIG,
			agyBin: binPath,
			geminiDir: path.join(tmpRoot, ".gemini"),
			toolMode: "agy-tools",
		};
		const { pi, emitted } = createEventRecordingPi();
		const coord = new TurnCoordinator(pi, pm, broker, config);
		const tools = createAgyMirrorToolDefinitions(broker, () => {});
		const { ctx, calls } = createRecordingContext(tmpRoot, { sessionId: "pi-wait-1" });
		coord.setActiveContext(ctx);
		// Keep inactivity watchdog long (10s), but set background wait status delay short (60ms)
		// to prove status transitions promptly instead of waiting for the inactivity watchdog!
		coord.setPromptInactivityTimeoutMs(10_000);
		coord.setBackgroundWaitStatusDelayMs(60);

		try {
			const msg1: UserMessage = {
				role: "user",
				content: "TEXT_THEN_BG_WAIT_THEN_RESUME",
				timestamp: 1,
			};
			const res1 = await coord
				.streamSimple(TEST_MODEL, normalizeContext({ messages: [msg1], tools }), {
					sessionId: "pi-wait-1",
				})
				.result();
			assert.equal(res1.stopReason, "stop", res1.errorMessage);

			// Must have transitioned to a background-wait working message, then cleared on new chunk / turn end.
			const setMessages = calls.setWorkingMessageCalls.filter(
				(m): m is string => typeof m === "string",
			);
			assert.ok(
				setMessages.some((m) => /Waiting for 1 background task \(Postbox watch\)\.\.\./.test(m)),
				`expected background wait working message, got: ${JSON.stringify(calls.setWorkingMessageCalls)}`,
			);
			assert.equal(
				calls.setWorkingMessageCalls.at(-1),
				undefined,
				"working message must clear cleanly when tokens resume or turn ends",
			);
			const statusEvents = emitted.filter((e) => e.channel === WORKING_STATUS_EVENT);
			assert.ok(statusEvents.length >= 2, "expected set and clear WORKING_STATUS_EVENT emissions");
			assert.equal(
				(statusEvents.at(-1)?.data as WorkingStatusEventPayload).message,
				undefined,
				"final WORKING_STATUS_EVENT must clear override",
			);

			// Verify NO background-wait status fires when no background task exists.
			calls.setWorkingMessageCalls.length = 0;
			emitted.length = 0;
			const { ctx: ctx2, calls: calls2 } = createRecordingContext(tmpRoot, { sessionId: "pi-wait-2" });
			coord.setActiveContext(ctx2);
			const msg2: UserMessage = {
				role: "user",
				content: "TEXT_THEN_QUIET_NO_BG",
				timestamp: 2,
			};
			const res2 = await coord
				.streamSimple(TEST_MODEL, normalizeContext({ messages: [msg2], tools }), {
					sessionId: "pi-wait-2",
				})
				.result();
			assert.equal(res2.stopReason, "stop", res2.errorMessage);
			assert.deepEqual(
				calls2.setWorkingMessageCalls,
				[],
				"must not set background-wait working message when no background task runs",
			);
			assert.equal(
				emitted.filter((e) => e.channel === WORKING_STATUS_EVENT).length,
				0,
			);

			// Verify pre-token wait uses waitEnteredAtMs (4x delay = 240ms) instead of firing immediately at 1ms when lastContentChunkAtMs === 0.
			const { ctx: ctx3, calls: calls3 } = createRecordingContext(tmpRoot, { sessionId: "pi-wait-3" });
			coord.setActiveContext(ctx3);
			emitted.length = 0;
			const msg3: UserMessage = {
				role: "user",
				content: "QUIET_PRE_TOKEN_WITH_BG",
				timestamp: 3,
			};
			const res3 = await coord
				.streamSimple(TEST_MODEL, normalizeContext({ messages: [msg3], tools }), {
					sessionId: "pi-wait-3",
				})
				.result();
			assert.equal(res3.stopReason, "stop", res3.errorMessage);
			assert.deepEqual(
				calls3.setWorkingMessageCalls,
				[],
				"pre-token turn must wait 4x backgroundWaitStatusDelayMs before switching to background-wait status",
			);
			assert.equal(
				emitted.filter((e) => e.channel === WORKING_STATUS_EVENT).length,
				0,
			);

			// Concurrent non-active session must never clear active session's background-wait status.
			const { ctx: ctxA, calls: callsA } = createRecordingContext(tmpRoot, { sessionId: "pi-active-A" });
			coord.setActiveContext(ctxA);
			emitted.length = 0;
			const msgA: UserMessage = {
				role: "user",
				content: "TEXT_THEN_BG_WAIT_THEN_RESUME",
				timestamp: 4,
			};
			const msgB: UserMessage = {
				role: "user",
				content: "TEXT_THEN_QUIET_NO_BG",
				timestamp: 5,
			};
			const streamA = coord.streamSimple(TEST_MODEL, normalizeContext({ messages: [msgA], tools }), {
				sessionId: "pi-active-A",
			});
			const streamB = coord.streamSimple(TEST_MODEL, normalizeContext({ messages: [msgB], tools }), {
				sessionId: "pi-other-B",
			});
			const [resA, resB] = await Promise.all([streamA.result(), streamB.result()]);
			assert.equal(resA.stopReason, "stop", resA.errorMessage);
			assert.equal(resB.stopReason, "stop", resB.errorMessage);
			// Presenter clear("pi-other-B") must ignore active "pi-active-A" session.
			const presenter = new TurnWaitStatusPresenter(pi);
			presenter.set(ctxA, "Waiting for 1 background task (Watch A)");
			presenter.clear("pi-other-B");
			assert.equal(presenter.currentLabel, "Waiting for 1 background task (Watch A)");
			presenter.clear("pi-active-A");
			assert.equal(presenter.currentLabel, undefined);
			// During concurrent run, session B must never emit more than one clear per set on session A.
			const aSetCount = callsA.setWorkingMessageCalls.filter((m) => typeof m === "string").length;
			const aClearCount = callsA.setWorkingMessageCalls.filter((m) => m === undefined).length;
			assert.ok(aSetCount >= 1, "session A must set background-wait status");
			assert.equal(aClearCount, aSetCount, "concurrent session B must not cause extra clears on session A");
		} finally {
			await coord.dispose();
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		}
	});
});
