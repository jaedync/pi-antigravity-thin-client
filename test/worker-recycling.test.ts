import * as assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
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
import { AcpProcessManager } from "../src/acp/process-manager.ts";
import { AgyActivityWatcher } from "../src/background/activity-watcher.ts";
import { DEFAULT_BRIDGE_CONFIG, loadBridgeConfig, type BridgeConfig } from "../src/config.ts";
import {
	agyHasPendingWork,
	clearAgyPendingWorkCache,
	DEFAULT_STALE_SILENT_WORK_MS,
	readProcessGroupRssBytes,
} from "../src/session/idle-release.ts";
import { TurnCoordinator } from "../src/session/turn-coordinator.ts";
import {
	AgyTurnMirrorBroker,
	createAgyMirrorToolDefinitions,
} from "../src/tools/agy-mirror-tools.ts";

const CONV = "2b2b2b2b-1111-2222-3333-666666666666";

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

function isExtensionApi(value: object): value is ExtensionAPI {
	return (
		"getAllTools" in value &&
		"appendEntry" in value &&
		"getSessionName" in value &&
		"setSessionName" in value
	);
}

function isExtensionContext(value: object): value is ExtensionContext {
	return "hasUI" in value && "cwd" in value && "ui" in value && "sessionManager" in value;
}

function createStubPi(): ExtensionAPI {
	const stub = {
		getAllTools: () => [],
		appendEntry: () => {},
		getSessionName: () => undefined,
		setSessionName: () => {},
		events: { emit: () => {}, on: () => () => {} },
	};
	if (!isExtensionApi(stub)) throw new Error("invalid ExtensionAPI stub");
	return stub;
}

function createStubCtx(cwd: string, sessionId: string): ExtensionContext {
	const stub = {
		hasUI: false,
		cwd,
		model: { provider: "antigravity", id: "gemini-4-neon" },
		isProjectTrusted: () => true,
		sessionManager: {
			getSessionId: () => sessionId,
			getEntries: () => [],
			getBranch: () => [],
		},
		ui: {
			setStatus: () => {},
			setWorkingMessage: () => {},
			setWidget: () => {},
			notify: () => {},
		},
	};
	if (!isExtensionContext(stub)) throw new Error("invalid ExtensionContext stub");
	return stub;
}

function writeRecycleMockAgy(dir: string): string {
	const binPath = path.join(dir, "mock-agy-recycle.mjs");
	const source = `#!/usr/bin/env node
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let count = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } },
    }) + "\\n");
  } else if (msg.method === "session/new") {
    count++;
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "recycle-sess-" + count,
        configOptions: [
          { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] },
        ],
      },
    }) + "\\n");
  } else if (msg.method === "session/close" || msg.method === "session/set_config_option") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  } else if (msg.method === "session/prompt") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } },
    }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
  }
});
`;
	fs.writeFileSync(binPath, source, { mode: 0o755 });
	return binPath;
}

describe("Commit 2: Worker RSS/age recycling, silent staleness TTL, and pending-work mtime cache", () => {
	it("loads recycleWorkerRssMb and recycleWorkerMaxAgeHours from config and env with safe defaults", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-recycle-cfg-"));
		try {
			const defaults = loadBridgeConfig({ env: { PI_CODING_AGENT_DIR: root } });
			assert.equal(defaults.recycleWorkerRssMb, 768);
			assert.equal(defaults.recycleWorkerMaxAgeHours, 6);

			fs.writeFileSync(
				path.join(root, "antigravity.json"),
				JSON.stringify({ recycleWorkerRssMb: 1024, recycleWorkerMaxAgeHours: 8 }),
			);
			const fromFile = loadBridgeConfig({ env: { PI_CODING_AGENT_DIR: root } });
			assert.equal(fromFile.recycleWorkerRssMb, 1024);
			assert.equal(fromFile.recycleWorkerMaxAgeHours, 8);

			const fromEnv = loadBridgeConfig({
				env: {
					PI_CODING_AGENT_DIR: root,
					PI_AGY_RECYCLE_WORKER_RSS_MB: "0",
					PI_AGY_RECYCLE_WORKER_MAX_AGE_HOURS: "12",
				},
			});
			assert.equal(fromEnv.recycleWorkerRssMb, 0);
			assert.equal(fromEnv.recycleWorkerMaxAgeHours, 12);
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("reads positive VmRSS bytes for the current Linux process group", {
		skip: process.platform !== "linux",
	}, () => {
		const rss = readProcessGroupRssBytes(process.pid);
		assert.ok(typeof rss === "number" && rss > 1024 * 1024, `expected >1 MiB RSS, got ${rss}`);
	});

	it("counts memory that the processes of a group share once", { skip: process.platform !== "linux" }, async () => {
		// Two Node processes share the pages of the program itself, about 50 MB.
		const child = spawn(process.execPath, ["-e", "require('node:child_process').spawn(process.execPath, ['-e', 'console.log(1); setInterval(() => {}, 1000)'], { stdio: 'inherit' }); setInterval(() => {}, 1000)"], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
		try {
			await once(child.stdout, "data");
			const group = child.pid ?? 0;
			const pids = fs.readdirSync("/proc").filter((name) => /^\d+$/.test(name)).filter((name) => {
				try { return Number(fs.readFileSync(`/proc/${name}/stat`, "utf8").split(") ").at(-1)?.split(" ")[2]) === group; } catch { return false; }
			});
			assert.equal(pids.length, 2);
			const resident = pids.reduce((sum, pid) => sum + 1024 * Number(/^VmRSS:\s+(\d+)/m.exec(fs.readFileSync(`/proc/${pid}/status`, "utf8"))?.[1]), 0);
			const counted = readProcessGroupRssBytes(group) ?? 0;
			assert.ok(counted > 0 && counted < resident * 0.9, `${counted} of ${resident}`);
		} finally { process.kill(-(child.pid ?? 0), "SIGKILL"); }
	});

	it("recycles anchored idle workers over RSS or age threshold between turns, while refusing unanchored ledgers", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-recycle-coord-"));
		const binPath = writeRecycleMockAgy(root);
		const pm = new AcpProcessManager();
		const broker = new AgyTurnMirrorBroker();
		const config: BridgeConfig = {
			...DEFAULT_BRIDGE_CONFIG,
			agyBin: binPath,
			geminiDir: path.join(root, ".gemini"),
			toolMode: "agy-tools",
			recycleWorkerRssMb: 768,
			recycleWorkerMaxAgeHours: 6,
		};
		const coordinator = new TurnCoordinator(createStubPi(), pm, broker, config);
		const tools = createAgyMirrorToolDefinitions(broker, () => {});
		const piSessionId = "pi-recycle-1";
		coordinator.setActiveContext(createStubCtx(root, piSessionId));

		try {
			const u1: UserMessage = { role: "user", content: "hello", timestamp: 1 };
			const a1 = await coordinator
				.streamSimple(TEST_MODEL, normalizeContext({ messages: [u1], tools }), { sessionId: piSessionId })
				.result();
			assert.equal(a1.stopReason, "stop");
			const agySessionId = a1.responseId ?? "";
			assert.ok(agySessionId);

			// Unanchored ledger MUST NOT be recycled even when RSS is huge (2 GiB) or age > 6h!
			const unanchoredReleased = await coordinator.releaseIdleAgyProcesses({
				idleMs: 30 * 60_000,
				nowMs: Date.now() + 7 * 60 * 60_000,
				hasPendingWork: () => false,
				readProcessRssBytes: () => 2 * 1024 * 1024 * 1024,
			});
			assert.equal(unanchoredReleased, 0, "unanchored ledger must never be torn down");
			assert.equal(coordinator.isAgySessionAlive(agySessionId), true);

			// Persist anchor so ledger is safely resumable.
			await coordinator.persistTurnAnchor([u1, a1], piSessionId);

			// Below both RSS (200 MiB < 768 MiB) and age (< 6h) and idle (< 30m) -> stays alive.
			const belowReleased = await coordinator.releaseIdleAgyProcesses({
				idleMs: 30 * 60_000,
				nowMs: Date.now() + 5_000,
				hasPendingWork: () => false,
				readProcessRssBytes: () => 200 * 1024 * 1024,
			});
			assert.equal(belowReleased, 0);
			assert.equal(coordinator.isAgySessionAlive(agySessionId), true);

			// A new process would need as much as this young one: no recycling after each turn.
			const overRss = (minutes: number) => coordinator.releaseIdleAgyProcesses({
				idleMs: 999 * 60 * 60_000,
				nowMs: Date.now() + minutes * 60_000,
				hasPendingWork: () => false,
				readProcessRssBytes: () => 900 * 1024 * 1024,
			});
			assert.equal(await overRss(29), 0, "a process younger than 30 minutes stays");
			assert.equal(coordinator.isAgySessionAlive(agySessionId), true);

			// Over RSS threshold (900 MiB > 768 MiB) -> recycles between turns.
			const overRssReleased = await overRss(31);
			assert.equal(overRssReleased, 1, "anchored worker over RSS limit must recycle between turns");
			assert.equal(coordinator.isAgySessionAlive(agySessionId), false);
			assert.equal(pm.hasLiveProcesses, false);
		} finally {
			await coordinator.dispose();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("recycles anchored worker over age threshold (> 6h) even with low RSS", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-recycle-age-"));
		const binPath = writeRecycleMockAgy(root);
		const pm = new AcpProcessManager();
		const broker = new AgyTurnMirrorBroker();
		const config: BridgeConfig = {
			...DEFAULT_BRIDGE_CONFIG,
			agyBin: binPath,
			geminiDir: path.join(root, ".gemini"),
			toolMode: "agy-tools",
			recycleWorkerRssMb: 768,
			recycleWorkerMaxAgeHours: 6,
		};
		const coordinator = new TurnCoordinator(createStubPi(), pm, broker, config);
		const tools = createAgyMirrorToolDefinitions(broker, () => {});
		const piSessionId = "pi-recycle-age";
		coordinator.setActiveContext(createStubCtx(root, piSessionId));

		try {
			const u1: UserMessage = { role: "user", content: "hello", timestamp: 1 };
			const a1 = await coordinator
				.streamSimple(TEST_MODEL, normalizeContext({ messages: [u1], tools }), { sessionId: piSessionId })
				.result();
			assert.equal(a1.stopReason, "stop");
			await coordinator.persistTurnAnchor([u1, a1], piSessionId);

			// Even if idleMs is huge (999h), uptime > 6h recycles the anchored worker.
			const released = await coordinator.releaseIdleAgyProcesses({
				idleMs: 999 * 60 * 60_000,
				nowMs: Date.now() + 6 * 60 * 60_000 + 1_000,
				hasPendingWork: () => false,
				readProcessRssBytes: () => 100 * 1024 * 1024,
			});
			assert.equal(released, 1, "anchored worker older than 6h must recycle");
			assert.equal(pm.hasLiveProcesses, false);
		} finally {
			await coordinator.dispose();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("expires silent running turns and silent working subagents after staleSilentMs while preserving daemons", () => {
		const brain = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-stale-silent-"));
		const parentDir = path.join(brain, CONV, ".system_generated");
		const subId = "cccc4444-1111-2222-3333-777777777777";
		fs.mkdirSync(path.join(parentDir, "logs"), { recursive: true });
		fs.mkdirSync(path.join(parentDir, "subagents"), { recursive: true });
		fs.mkdirSync(path.join(brain, subId, ".system_generated", "logs"), { recursive: true });
		try {
			const t0 = Date.parse("2026-12-24T10:00:00Z");
			// 1. Stuck silent running autonomous turn (SYSTEM_MESSAGE started it, never finished).
			fs.writeFileSync(
				path.join(parentDir, "logs", "transcript.jsonl"),
				[
					JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-24T09:59:00Z", content: "hi" }),
					JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-24T09:59:10Z", content: "done" }),
					JSON.stringify({ step_index: 2, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: "2026-12-24T10:00:00Z", content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-24T10:00:00Z sender=${CONV}/task-9 priority=HIGH content=Task finished\n</SYSTEM_MESSAGE>` }),
				].join("\n") + "\n",
			);

			const watcher = new AgyActivityWatcher({
				agySessionId: CONV,
				systemDir: parentDir,
				isAlive: () => true,
				onSnapshot: () => {},
				onTurnFinished: () => {},
			});

			// Fresh at +10 min -> still pending
			assert.equal(
				watcher.hasPendingWork({ staleSilentMs: DEFAULT_STALE_SILENT_WORK_MS, nowMs: t0 + 10 * 60_000 }),
				true,
			);
			// Silent for > 2h -> stale, no longer blocks idle release
			assert.equal(
				watcher.hasPendingWork({ staleSilentMs: DEFAULT_STALE_SILENT_WORK_MS, nowMs: t0 + DEFAULT_STALE_SILENT_WORK_MS + 1_000 }),
				false,
			);

			// 2. Finish parent turn, add silent working subagent
			fs.appendFileSync(
				path.join(parentDir, "logs", "transcript.jsonl"),
				`${JSON.stringify({ step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-24T10:00:05Z", content: "ok" })}\n`,
			);
			fs.writeFileSync(
				path.join(parentDir, "subagents", `${subId}.json`),
				JSON.stringify({ conversationId: subId, subagentDescriptor: { role: "Scout" }, state: "SUBAGENT_STATE_ALIVE", spawnStepIndex: 1 }),
			);
			fs.writeFileSync(
				path.join(brain, subId, ".system_generated", "logs", "transcript.jsonl"),
				`${JSON.stringify({ step_index: 0, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-24T10:00:00Z", tool_calls: [{ name: "read_file", args: { Path: '"a.ts"' } }] })}\n`,
			);

			assert.equal(
				watcher.hasPendingWork({ staleSilentMs: DEFAULT_STALE_SILENT_WORK_MS, nowMs: t0 + 10 * 60_000 }),
				true,
				"fresh working subagent blocks idle release",
			);
			assert.equal(
				watcher.hasPendingWork({ staleSilentMs: DEFAULT_STALE_SILENT_WORK_MS, nowMs: t0 + DEFAULT_STALE_SILENT_WORK_MS + 1_000 }),
				false,
				"silent subagent past staleSilentMs no longer blocks idle release",
			);

			// 3. Daemon task stays pending even after 10 hours!
			fs.appendFileSync(
				path.join(parentDir, "logs", "transcript.jsonl"),
				[
					JSON.stringify({ step_index: 4, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-24T10:01:00Z", tool_calls: [{ name: "run_command", args: { CommandLine: '"npm run dev"', IsDaemon: "true" } }] }),
					JSON.stringify({ step_index: 5, source: "MODEL", type: "GENERIC", status: "RUNNING", created_at: "2026-12-24T10:01:01Z", content: `Tool is running as a background task with task id: ${CONV}/task-5\nTask Description: npm run dev` }),
					JSON.stringify({ step_index: 6, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-24T10:01:02Z", content: "started" }),
				].join("\n") + "\n",
			);
			assert.equal(
				watcher.hasPendingWork({ staleSilentMs: DEFAULT_STALE_SILENT_WORK_MS, nowMs: t0 + 10 * 60 * 60_000 }),
				true,
				"daemon task must never expire under staleSilentMs",
			);
		} finally {
			fs.rmSync(brain, { recursive: true, force: true });
		}
	});

	it("caches agyHasPendingWork by logs mtime and invalidates on transcript change or stale expiry", (t) => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-pending-cache-"));
		clearAgyPendingWorkCache();
		try {
			const config: BridgeConfig = { ...DEFAULT_BRIDGE_CONFIG, geminiDir: path.join(root, ".gemini") };
			const logsDir = path.join(config.geminiDir, config.appDataDirName, "brain", CONV, ".system_generated", "logs");
			fs.mkdirSync(logsDir, { recursive: true });
			const transcriptFile = path.join(logsDir, "transcript.jsonl");
			const t0 = Date.parse("2026-12-24T10:00:00Z");
			fs.writeFileSync(
				transcriptFile,
				[
					JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-24T09:59:00Z", content: "hi" }),
					JSON.stringify({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-24T09:59:05Z", content: "done" }),
				].join("\n") + "\n",
			);

			let inspectCalls = 0;
			const origInspect = AgyActivityWatcher.prototype.inspectPendingWork;
			t.mock.method(
				AgyActivityWatcher.prototype,
				"inspectPendingWork",
				function (this: AgyActivityWatcher, ...args: Parameters<AgyActivityWatcher["inspectPendingWork"]>) {
					inspectCalls++;
					return origInspect.apply(this, args);
				},
			);

			assert.equal(agyHasPendingWork(config, CONV, { nowMs: t0 }), false);
			assert.equal(inspectCalls, 1, "first call reads transcript once");

			// Second and third calls with unchanged disk mtime/size must hit cache (0 transcript reads).
			assert.equal(agyHasPendingWork(config, CONV, { nowMs: t0 + 60_000 }), false);
			assert.equal(agyHasPendingWork(config, CONV, { nowMs: t0 + 120_000 }), false);
			assert.equal(inspectCalls, 1, "cached calls must not re-read transcript");

			// Appending a running autonomous turn invalidates the cache immediately.
			fs.appendFileSync(
				transcriptFile,
				`${JSON.stringify({ step_index: 2, source: "SYSTEM", type: "SYSTEM_MESSAGE", status: "DONE", created_at: "2026-12-24T10:00:00Z", content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-24T10:00:00Z sender=${CONV}/task-9 priority=HIGH content=Task finished\n</SYSTEM_MESSAGE>` })}\n`,
			);
			assert.equal(
				agyHasPendingWork(config, CONV, { staleSilentMs: DEFAULT_STALE_SILENT_WORK_MS, nowMs: t0 + 10_000 }),
				true,
			);
			assert.equal(inspectCalls, 2, "changed transcript must invalidate cache");

			// Repeated call while still before stale expiry hits cache.
			assert.equal(
				agyHasPendingWork(config, CONV, { staleSilentMs: DEFAULT_STALE_SILENT_WORK_MS, nowMs: t0 + 60_000 }),
				true,
			);
			assert.equal(inspectCalls, 2);

			// Once nowMs crosses staleSilentMs, cache must expire and return false!
			assert.equal(
				agyHasPendingWork(config, CONV, { staleSilentMs: DEFAULT_STALE_SILENT_WORK_MS, nowMs: t0 + DEFAULT_STALE_SILENT_WORK_MS + 1_000 }),
				false,
			);
			assert.equal(inspectCalls, 3, "stale expiry must trigger fresh inspection");
		} finally {
			clearAgyPendingWorkCache();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("invalidates agyHasPendingWork cache on in-place subagents/*.json state changes (H2 regression)", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-subagent-inplace-"));
		clearAgyPendingWorkCache();
		try {
			const config: BridgeConfig = { ...DEFAULT_BRIDGE_CONFIG, geminiDir: path.join(root, ".gemini") };
			const brain = path.join(config.geminiDir, config.appDataDirName, "brain");
			const sysDir = path.join(brain, CONV, ".system_generated");
			const subId = "dddd5555-1111-2222-3333-888888888888";
			fs.mkdirSync(path.join(sysDir, "logs"), { recursive: true });
			fs.mkdirSync(path.join(sysDir, "subagents"), { recursive: true });
			fs.mkdirSync(path.join(brain, subId, ".system_generated", "logs"), { recursive: true });

			const subFile = path.join(sysDir, "subagents", `${subId}.json`);
			fs.writeFileSync(
				subFile,
				JSON.stringify({
					conversationId: subId,
					subagentDescriptor: { role: "Worker" },
					state: "SUBAGENT_STATE_KILLED",
					spawnStepIndex: 1,
				}),
			);
			const t0 = Date.parse("2026-12-24T12:00:00Z");
			assert.equal(agyHasPendingWork(config, CONV, { nowMs: t0 }), false);

			// Overwrite subagents/<id>.json in place (parent dir mtime unchanged on POSIX).
			fs.writeFileSync(
				subFile,
				JSON.stringify({
					conversationId: subId,
					subagentDescriptor: { role: "Worker" },
					state: "SUBAGENT_STATE_ALIVE",
					spawnStepIndex: 1,
				}),
			);
			assert.equal(
				agyHasPendingWork(config, CONV, { nowMs: t0 + 1_000 }),
				true,
				"in-place revival of subagent record must invalidate pending-work cache",
			);

			// Overwrite back to KILLED in place.
			fs.writeFileSync(
				subFile,
				JSON.stringify({
					conversationId: subId,
					subagentDescriptor: { role: "Worker" },
					state: "SUBAGENT_STATE_KILLED",
					spawnStepIndex: 1,
				}),
			);
			assert.equal(
				agyHasPendingWork(config, CONV, { nowMs: t0 + 2_000 }),
				false,
				"in-place kill of subagent record must invalidate pending-work cache",
			);
		} finally {
			clearAgyPendingWorkCache();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
