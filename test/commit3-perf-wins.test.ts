import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
	normalizeContext,
	type AssistantMessage,
	type Model,
	type ToolResultMessage,
	type UserMessage,
} from "@earendil-works/pi-ai";
import type {
	ExtensionAPI,
	ExtensionContext,
	ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { AcpProcessManager } from "../src/acp/process-manager.ts";
import { type JsonRpcMessage, NdjsonLineParser } from "../src/acp/protocol.ts";
import { AgyActivityWatcher } from "../src/background/activity-watcher.ts";
import { DEFAULT_BRIDGE_CONFIG, type BridgeConfig } from "../src/config.ts";
import {
	readCurrentSqliteWatermarks,
	readSqliteStepTelemetry,
} from "../src/session/checkpoint-sync.ts";
import { computeTranscriptDigest } from "../src/session/reconcile.ts";
import { TurnCoordinator } from "../src/session/turn-coordinator.ts";
import {
	AgyTurnMirrorBroker,
	createAgyMirrorToolDefinitions,
} from "../src/tools/agy-mirror-tools.ts";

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

function isExtensionToolContext(value: object): value is ExtensionToolContext {
	return isExtensionContext(value) && "tools" in value && "executeTool" in value;
}

function createStubToolCtx(cwd: string, sessionId: string): ExtensionToolContext {
	const stub = {
		...createStubCtx(cwd, sessionId),
		tools: [],
		executeTool: async () => ({ content: [], details: undefined }),
	};
	if (!isExtensionToolContext(stub)) throw new Error("invalid ExtensionToolContext stub");
	return stub;
}

function encodeVarint(n: number): number[] {
	const out: number[] = [];
	let v = n;
	while (v >= 0x80) {
		out.push((v & 0x7f) | 0x80);
		v = Math.floor(v / 128);
	}
	out.push(v);
	return out;
}

function encodeLenField(fieldNo: number, payload: Uint8Array): Uint8Array {
	const tag = encodeVarint(fieldNo * 8 + 2);
	const len = encodeVarint(payload.length);
	const buf = new Uint8Array(tag.length + len.length + payload.length);
	buf.set(tag, 0);
	buf.set(len, tag.length);
	buf.set(payload, tag.length + len.length);
	return buf;
}

function encodeVarintField(fieldNo: number, val: number): Uint8Array {
	const tag = encodeVarint(fieldNo * 8);
	const v = encodeVarint(val);
	return Uint8Array.from([...tag, ...v]);
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
	const total = parts.reduce((acc, p) => acc + p.length, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const p of parts) {
		out.set(p, offset);
		offset += p.length;
	}
	return out;
}

describe("Commit 3: SQLite coalescing, configOptions init, watcher backoff, NDJSON framing, early-steer stop", () => {
	it("reads combined startup watermarks and coalesced per-step usage + upstream snapshots from one handle", async () => {
		const { DatabaseSync } = await import("node:sqlite");
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-sql-coalesce-"));
		try {
			const geminiDir = path.join(root, ".gemini");
			const convDir = path.join(geminiDir, "antigravity-cli", "conversations");
			fs.mkdirSync(convDir, { recursive: true });
			const sessionId = "sess-sql-1";
			const dbPath = path.join(convDir, `${sessionId}.db`);
			const db = new DatabaseSync(dbPath);
			db.exec(`
				CREATE TABLE trajectory_meta (id TEXT PRIMARY KEY);
				CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB, step_payload BLOB);
				CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
				CREATE TABLE executor_metadata (idx INTEGER PRIMARY KEY);
				CREATE TABLE parent_references (id TEXT PRIMARY KEY);
			`);

			const usageInner = concatBytes(
				encodeVarintField(2, 1200),
				encodeVarintField(3, 300),
				encodeVarintField(5, 8000),
				encodeVarintField(9, 100),
				encodeVarintField(10, 200),
			);
			const metadataBlob = encodeLenField(9, usageInner);
			const toolCallInner = concatBytes(
				encodeLenField(7, Uint8Array.from([1, 2])),
				encodeLenField(7, Uint8Array.from([3, 4])),
			);
			const stepPayloadBlob = encodeLenField(20, toolCallInner);
			const userMsgProto = concatBytes(
				encodeVarintField(1, 1),
				encodeLenField(2, Buffer.from("hello", "utf8")),
			);
			const chatReqProto = concatBytes(
				encodeLenField(1, Buffer.from("system prompt", "utf8")),
				encodeLenField(2, userMsgProto),
			);
			const genBlob = encodeLenField(1, chatReqProto);

			db.prepare("INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)").run(
				4,
				15,
				3,
				metadataBlob,
				stepPayloadBlob,
			);
			db.prepare("INSERT INTO gen_metadata (idx, data) VALUES (?, ?)").run(2, genBlob);
			db.close();

			const cfg: BridgeConfig = { ...DEFAULT_BRIDGE_CONFIG, geminiDir };

			const watermarks = await readCurrentSqliteWatermarks(cfg, sessionId);
			assert.deepEqual(watermarks, { maxStepIdx: 4, maxGenIdx: 2 });

			const combinedWithTools = await readSqliteStepTelemetry(cfg, sessionId, {
				afterStepIdx: -1,
				afterGenIdx: -1,
				includePlannedToolCount: true,
				includeUpstream: true,
				retryDelaysMs: [],
			});
			assert.equal(combinedWithTools.latestGen?.stepIdx, 4);
			assert.equal(combinedWithTools.latestGen?.inputTokens, 1200);
			assert.equal(combinedWithTools.latestGen?.cacheReadTokens, 8000);
			assert.equal(combinedWithTools.latestGen?.plannedToolCalls, 2);
			assert.equal(combinedWithTools.upstream?.maxGenIdx, 2);
			assert.equal(combinedWithTools.upstream?.snapshots.length, 1);

			const combinedNoTools = await readSqliteStepTelemetry(cfg, sessionId, {
				afterStepIdx: -1,
				afterGenIdx: 2,
				includePlannedToolCount: false,
				includeUpstream: true,
				retryDelaysMs: [],
			});
			assert.equal(combinedNoTools.latestGen?.stepIdx, 4);
			assert.equal(combinedNoTools.latestGen?.plannedToolCalls, undefined);
			assert.equal(combinedNoTools.upstream?.snapshots.length, 0);

			// M1 regression: a newer step_type=15 row whose metadata lacks field 9 must fall back to step 4.
			const db2 = new DatabaseSync(dbPath);
			db2.prepare("INSERT INTO steps (idx, step_type, status, metadata, step_payload) VALUES (?, ?, ?, ?, ?)").run(
				5,
				15,
				3,
				encodeVarintField(1, 99),
				null,
			);
			db2.close();
			const fallbackGen = await readSqliteStepTelemetry(cfg, sessionId, {
				afterStepIdx: -1,
				afterGenIdx: 2,
				includePlannedToolCount: false,
				includeUpstream: false,
				retryDelaysMs: [],
			});
			assert.equal(fallbackGen.latestGen?.stepIdx, 4, "must skip newer row lacking field 9 usage");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("initializes appliedModelValue, appliedThoughtLevel, and appliedExecMode from sessionInfo.configOptions to skip redundant RPCs", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-skip-config-rpc-"));
		const logPath = path.join(root, "calls.jsonl");
		const binPath = path.join(root, "mock-agy-cfg.mjs");
		fs.writeFileSync(
			binPath,
			`#!/usr/bin/env node
import * as fs from "node:fs";
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "cfg-sess-1",
        configOptions: [
          { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] },
          { id: "thought_level", name: "Thought", category: "thought_level", type: "select", currentValue: "high", options: [{ value: "high", name: "High" }, { value: "low", name: "Low" }] },
          { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "plan", options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }] },
        ],
      },
    }) + "\\n");
  } else if (msg.method === "session/set_config_option" || msg.method === "session/close") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  } else if (msg.method === "session/prompt") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } } },
    }) + "\\n");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
  }
});
`,
			{ mode: 0o755 },
		);

		const pm = new AcpProcessManager();
		const broker = new AgyTurnMirrorBroker();
		const cfg: BridgeConfig = {
			...DEFAULT_BRIDGE_CONFIG,
			agyBin: binPath,
			geminiDir: path.join(root, ".gemini"),
			toolMode: "agy-tools",
			agyExecutionMode: "plan",
		};
		const coord = new TurnCoordinator(createStubPi(), pm, broker, cfg);
		const tools = createAgyMirrorToolDefinitions(broker, () => {});
		coord.setActiveContext(createStubCtx(root, "pi-cfg-1"));

		try {
			const u1: UserMessage = { role: "user", content: "hello", timestamp: 1 };
			const r1 = await coord
				.streamSimple(TEST_MODEL, normalizeContext({ messages: [u1], tools }), {
					sessionId: "pi-cfg-1",
					reasoning: "high",
				})
				.result();
			assert.equal(r1.stopReason, "stop");

			const calls = fs
				.readFileSync(logPath, "utf8")
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l) as { method: string; params?: Record<string, unknown> });
			const setConfigCalls = calls.filter((c) => c.method === "session/set_config_option");
			assert.equal(
				setConfigCalls.length,
				0,
				`expected 0 redundant set_config_option RPCs when configOptions already match, got: ${JSON.stringify(setConfigCalls)}`,
			);
		} finally {
			await coord.dispose();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("skips re-scanning killed subagents and deduplicates swarm workers in AgyActivityWatcher", () => {
		const brain = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-watcher-killed-"));
		const conv = "3c3c3c3c-1111-2222-3333-777777777777";
		const killedSub = "4d4d4d4d-1111-2222-3333-888888888888";
		const killedSwarm = "5e5e5e5e-1111-2222-3333-999999999999";
		const parentDir = path.join(brain, conv, ".system_generated");
		fs.mkdirSync(path.join(parentDir, "logs"), { recursive: true });
		fs.mkdirSync(path.join(parentDir, "subagents"), { recursive: true });
		fs.mkdirSync(path.join(parentDir, "swarm"), { recursive: true });
		fs.mkdirSync(path.join(brain, killedSub, ".system_generated", "logs"), { recursive: true });
		fs.mkdirSync(path.join(brain, killedSwarm, ".system_generated", "logs"), { recursive: true });

		try {
			fs.writeFileSync(
				path.join(parentDir, "subagents", `${killedSub}.json`),
				JSON.stringify({
					conversationId: killedSub,
					subagentDescriptor: { role: "DeadSub" },
					state: "SUBAGENT_STATE_KILLED",
					spawnStepIndex: 1,
				}),
			);
			fs.writeFileSync(
				path.join(parentDir, "subagents", `${killedSwarm}.json`),
				JSON.stringify({
					conversationId: killedSwarm,
					subagentDescriptor: { typeName: "swarm_worker", role: "worker" },
					state: "SUBAGENT_STATE_KILLED",
					spawnStepIndex: 1,
				}),
			);
			fs.writeFileSync(
				path.join(parentDir, "swarm", "members.json"),
				JSON.stringify({
					members: {
						w1: { conversation_id: killedSwarm, role: "worker", desired_state: "KILLED", phase: "KILLED" },
					},
				}),
			);
			fs.writeFileSync(
				path.join(brain, killedSub, ".system_generated", "logs", "transcript.jsonl"),
				`${JSON.stringify({ step_index: 0, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-01T00:00:00Z", content: "hi" })}\n`,
			);

			let now = Date.parse("2026-12-01T00:05:00Z");
			const watcher = new AgyActivityWatcher({
				agySessionId: conv,
				systemDir: parentDir,
				isAlive: () => true,
				onSnapshot: () => {},
				onTurnFinished: () => {},
				now: () => now,
			});

			watcher.poll();
			// After poll past linger window, killed child readers should be evicted / not held indefinitely.
			assert.equal(watcher["childReaders"].has(killedSub), false, "stale killed subagent reader should be evicted");
			assert.equal(watcher["childReaders"].has(killedSwarm), false, "stale killed swarm worker reader should be evicted");
			// Excluding swarm IDs from subagents() returns only the standalone subagent.
			const filtered = watcher.subagents(true, new Set([killedSwarm]));
			assert.deepEqual(
				filtered.map((s) => s.conversationId),
				[killedSub],
			);
		} finally {
			fs.rmSync(brain, { recursive: true, force: true });
		}
	});

	it("parses chunked multi-MB NDJSON lines, CRLF, and bursts accurately in NdjsonLineParser", () => {
		const messages: JsonRpcMessage[] = [];
		const parser = new NdjsonLineParser((m) => messages.push(m));
		const largeText = "x".repeat(256 * 1024);
		const bigLine = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { text: largeText } });
		const secondLine = JSON.stringify({ jsonrpc: "2.0", id: 2, result: { ok: true } });
		const thirdLine = JSON.stringify({ jsonrpc: "2.0", id: 3, result: { tail: true } });
		const payload = `${bigLine}\r\n${secondLine}\n${thirdLine}`;

		// Feed in 16 KB slices to stress multi-chunk framing
		const step = 16 * 1024;
		for (let i = 0; i < payload.length; i += step) {
			parser.push(payload.slice(i, i + step));
		}
		parser.flush();

		assert.equal(messages.length, 3);
		assert.equal((messages[0] as { id: number }).id, 1);
		assert.equal((messages[1] as { id: number }).id, 2);
		assert.equal((messages[2] as { id: number }).id, 3);
	});

	it("stops early-steer retries immediately under default one-at-a-time steeringMode", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-early-steer-stop-"));
		const binPath = path.join(root, "mock-agy-steer.mjs");
		fs.writeFileSync(
			binPath,
			`#!/usr/bin/env node
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "steer-s1" } }) + "\\n");
  } else if (msg.method === "session/close" || msg.method === "session/set_config_option") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  } else if (msg.method === "session/prompt") {
    // Emit a tool_call so mirror tool enters execution, keep prompt open until cancelled
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "tc-1", kind: "execute", title: "run", rawInput: { CommandLine: "sleep 1" } } },
    }) + "\\n");
  } else if (msg.method === "session/cancel") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 3, result: { stopReason: "cancelled" } }) + "\\n");
  }
});
`,
			{ mode: 0o755 },
		);

		const pm = new AcpProcessManager();
		const broker = new AgyTurnMirrorBroker();
		const cfg: BridgeConfig = {
			...DEFAULT_BRIDGE_CONFIG,
			agyBin: binPath,
			geminiDir: path.join(root, ".gemini"),
			toolMode: "agy-tools",
		};
		const coord = new TurnCoordinator(createStubPi(), pm, broker, cfg);
		let readerCalls = 0;
		coord.setSteeringModeReader(() => {
			readerCalls++;
			return "one-at-a-time";
		});
		const tools = createAgyMirrorToolDefinitions(broker, () => {});
		coord.setActiveContext(createStubCtx(root, "pi-steer-stop"));

		try {
			const u1: UserMessage = { role: "user", content: "run tool", timestamp: 1 };
			const r1 = await coord
				.streamSimple(TEST_MODEL, normalizeContext({ messages: [u1], tools }), {
					sessionId: "pi-steer-stop",
				})
				.result();
			assert.equal(r1.stopReason, "toolUse");
			const toolCall = r1.content.find((b) => b.type === "toolCall");
			assert.ok(toolCall);
			const mirrorTool = tools.find((t) => t.name === toolCall.name);
			assert.ok(mirrorTool);

			// Start executing mirror tool (it stays pending until turn is cancelled)
			const ac = new AbortController();
			const execPromise = mirrorTool.execute(
				toolCall.id,
				toolCall.arguments,
				ac.signal,
				undefined,
				createStubToolCtx(root, "pi-steer-stop"),
			);

			// Queue a steer while steeringMode === "one-at-a-time"
			coord.notifySteerInputQueued("pi-steer-stop", () => true, { text: "please stop" });
			await new Promise((r) => setTimeout(r, 180));
			assert.ok(
				readerCalls <= 2,
				`expected <=2 steeringModeReader calls under one-at-a-time (no 40x retry storm), got ${readerCalls}`,
			);

			ac.abort();
			coord.cancelActiveTurnForPiSession("pi-steer-stop");
			await execPromise.catch(() => {});
		} finally {
			await coord.dispose();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("produces bit-for-bit identical digests with incremental computeTranscriptDigest", () => {
		const messages: Array<UserMessage | AssistantMessage | ToolResultMessage> = [];
		for (let i = 0; i < 40; i++) {
			messages.push({ role: "user", content: `prompt ${i}`, timestamp: i * 10 });
			messages.push({
				role: "assistant",
				content: [{ type: "text", text: `reply ${i}` }],
				api: "antigravity-acp",
				provider: "antigravity",
				model: "gemini-4-neon",
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "stop",
				timestamp: i * 10 + 1,
			});
		}
		const incremental = computeTranscriptDigest(messages);
		// Deep clone so WeakMap has zero prior entries for cloned message objects
		const freshCloned = JSON.parse(JSON.stringify(messages)) as typeof messages;
		const baseline = computeTranscriptDigest(freshCloned);
		assert.equal(incremental, baseline);

		// Appending a new message must still match fresh computation
		const extended = [...messages, { role: "user" as const, content: "final", timestamp: 999 }];
		const extendedCloned = JSON.parse(JSON.stringify(extended)) as typeof extended;
		assert.equal(computeTranscriptDigest(extended), computeTranscriptDigest(extendedCloned));

		// H3 regression: in-place mutation of msg.content block text or toolCall arguments must NOT return stale digest
		const mutableUser: UserMessage = {
			role: "user",
			content: [{ type: "text", text: "alpha" }],
			timestamp: 1,
		};
		const d1 = computeTranscriptDigest([mutableUser]);
		if (Array.isArray(mutableUser.content) && mutableUser.content[0]?.type === "text") {
			mutableUser.content[0].text = "beta";
		}
		const d2 = computeTranscriptDigest([mutableUser]);
		const dFresh = computeTranscriptDigest(
			JSON.parse(JSON.stringify([mutableUser])) as UserMessage[],
		);
		assert.notEqual(d2, d1, "in-place text mutation must change digest");
		assert.equal(d2, dFresh, "in-place text mutation must match fresh digest");
	});
});
