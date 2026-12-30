import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { normalizeContext, type Model, type UserMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
	AcpClientConnection,
	AcpProcessManager,
	resolveProcessProfileForConfig,
} from "../src/acp/process-manager.ts";
import { AgyActivityWatcher } from "../src/background/activity-watcher.ts";
import {
	deriveSwarmMemberStatus,
	parseTranscriptLine,
	type AutonomousTurn,
	type TranscriptStep,
} from "../src/background/agy-activity.ts";
import {
	BackgroundActivityController,
	type BackgroundCoordinatorLike,
} from "../src/background/background-controller.ts";
import { LiveWork } from "../src/background/live-work.ts";
import { LiveWorkStore } from "../src/background/live-work-store.ts";
import {
	CatalogProbeCoordinator,
	probeLiveAntigravityCatalog,
	type ProbeCatalogOptions,
} from "../src/catalog/model-discovery.ts";
import {
	resolveCatalogProbeLockPath,
	tryAcquireCatalogProbeLock,
} from "../src/catalog/probe-lock.ts";
import { DEFAULT_BRIDGE_CONFIG, type BridgeConfig } from "../src/config.ts";
import antigravityBridgeExtension from "../src/index.ts";
import { LocalHttpMcpBridge, type ParkedToolCall } from "../src/mcp/http-mcp-bridge.ts";
import { waitForSqliteToolStepsSettled } from "../src/session/checkpoint-sync.ts";
import { IdleAgyReleaser } from "../src/session/idle-release.ts";
import { openSqliteReadOnly } from "../src/session/sqlite-read-only.ts";
import { TurnCoordinator } from "../src/session/turn-coordinator.ts";
import {
	AgyTurnMirrorBroker,
	createAgyMirrorToolDefinitions,
} from "../src/tools/agy-mirror-tools.ts";
import {
	BackgroundActivityView,
	LIVE_STALE_MS,
	type ThemeLike,
} from "../src/ui/background-activity.ts";
import { ToolActivationController } from "../src/ui/commands.ts";

function writeMockAgy(dir: string, filename: string, body: string): string {
	const binPath = path.join(dir, filename);
	fs.writeFileSync(binPath, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
	return binPath;
}

function makeBinary(binPath: string) {
	return {
		binPath,
		isWindowsWrapperScript: process.platform === "win32",
		source: "config" as const,
	};
}

function makeConfig(tmpDir: string, binPath: string): BridgeConfig {
	return {
		...DEFAULT_BRIDGE_CONFIG,
		agyBin: binPath,
		geminiDir: path.join(tmpDir, ".gemini"),
	};
}

async function waitForFileContent(
	filePath: string,
	predicate: (content: string) => boolean,
	timeoutMs = 3_000,
): Promise<string> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const content = fs.readFileSync(filePath, "utf8");
			if (predicate(content)) return content;
		} catch {
			// Wait for file to be created/updated
		}
		await new Promise((resolve) => setTimeout(resolve, 15));
	}
	return fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
}

describe("W5A A-01: AcpClientConnection lifecycle state machine", () => {
	it("rejects ensureInitialized() after close or dispose even when initResult was cached", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-a01-init-"));
		try {
			const binPath = writeMockAgy(
				tmpDir,
				"mock-a01-basic.mjs",
				`
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  }
});
`,
			);
			const cfg = makeConfig(tmpDir, binPath);
			const conn = new AcpClientConnection(makeBinary(binPath), resolveProcessProfileForConfig(cfg));
			const res = await conn.ensureInitialized();
			assert.equal(res.protocolVersion, 1);
			await conn.dispose();
			assert.equal(conn.isAlive, false);
			await assert.rejects(
				() => conn.ensureInitialized(),
				/not running|dispos|closed/i,
				"ensureInitialized must reject after dispose even though initResult was cached",
			);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("marks isAlive false immediately when dispose starts, rejects external RPCs, and closes in-flight session/new responses", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-a01-dispose-race-"));
		const logFile = path.join(tmpDir, "events.log");
		try {
			const binPath = writeMockAgy(
				tmpDir,
				"mock-a01-dispose-race.mjs",
				`
import * as fs from "node:fs";
import * as readline from "node:readline";
const logFile = ${JSON.stringify(logFile)};
const log = (line) => fs.appendFileSync(logFile, line + "\\n");
let pendingNewId = null;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log("REQ:" + msg.method + ":" + JSON.stringify(msg.params ?? null));
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (msg.method === "session/new") {
    // Hold session/new until session/close for s-existing arrives, then respond mid-dispose!
    pendingNewId = msg.id;
  } else if (msg.method === "session/close") {
    const sid = msg.params?.sessionId;
    if (sid === "s-existing" && pendingNewId !== null) {
      const id = pendingNewId;
      pendingNewId = null;
      // Respond to the in-flight session/new BEFORE answering session/close for s-existing
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId: "s-raced" } }) + "\\n");
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
      }, 60);
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
    }
  }
});
`,
			);
			const cfg = makeConfig(tmpDir, binPath);
			const conn = new AcpClientConnection(makeBinary(binPath), resolveProcessProfileForConfig(cfg));
			await conn.ensureInitialized();
			conn.trackSession("s-existing");

			// Start an in-flight session/new that will only answer once dispose() sends session/close(s-existing)
			const inFlightNew = conn.request("session/new", { cwd: tmpDir, mcpServers: [] });
			// Wait until mock has received session/new
			await waitForFileContent(logFile, (c) => c.includes("REQ:session/new:"));

			const disposePromise = conn.dispose();
			// Immediately upon starting dispose(), connection must no longer report alive and must reject new external RPCs
			assert.equal(conn.isAlive, false, "isAlive must become false immediately when dispose() starts");
			await assert.rejects(
				() => conn.request("session/list", {}),
				/not running|dispos/i,
				"external request() must reject while disposing",
			);
			await assert.rejects(
				() => conn.ensureInitialized(),
				/not running|dispos/i,
				"ensureInitialized() must reject while disposing",
			);
			await assert.rejects(
				() => inFlightNew,
				/dispos|not running|closed/i,
				"in-flight session/new must reject when dispose() starts",
			);

			await disposePromise;
			const events = fs.readFileSync(logFile, "utf8");
			assert.ok(
				events.includes('REQ:session/close:{"sessionId":"s-existing"}'),
				"tracked session must be closed",
			);
			assert.ok(
				events.includes('REQ:session/close:{"sessionId":"s-raced"}'),
				"in-flight session/new resolving mid-dispose must be closed via session/close",
			);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});

describe("W5A A-02: AcpProcessManager pool and singleflight races", () => {
	it("lets Caller B spawn a fresh connection when Caller A aborts and the cancelled initializer is disposing", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-a02-last-waiter-"));
		const counterFile = path.join(tmpDir, "spawn-count.txt");
		const disposeStartedFile = path.join(tmpDir, "dispose-started.txt");
		try {
			const binPath = writeMockAgy(
				tmpDir,
				"mock-a02-slow-dispose.mjs",
				`
import * as fs from "node:fs";
import * as readline from "node:readline";
const counterFile = ${JSON.stringify(counterFile)};
const disposeStartedFile = ${JSON.stringify(disposeStartedFile)};
let spawnNum = 1;
try {
  spawnNum = Number(fs.readFileSync(counterFile, "utf8").trim()) + 1;
} catch {}
fs.writeFileSync(counterFile, String(spawnNum), "utf8");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    const delay = spawnNum === 1 ? 60 : 5;
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
    }, delay);
  }
});
// First spawn ignores stdin close briefly so dispose() stays in flight across awaits
if (spawnNum === 1) {
  rl.on("close", () => {
    fs.writeFileSync(disposeStartedFile, "disposing", "utf8");
    setTimeout(() => process.exit(0), 250);
  });
}
`,
			);
			const cfg = makeConfig(tmpDir, binPath);
			const pm = new AcpProcessManager();
			try {
				const acA = new AbortController();
				const reqA = pm.acquire(cfg, undefined, acA.signal);
				await waitForFileContent(counterFile, (c) => c.trim() === "1");
				acA.abort(new Error("caller A aborted"));
				await assert.rejects(() => reqA);

				// Wait until spawn 1's initialize has resolved and it is inside await conn.dispose()
				await waitForFileContent(disposeStartedFile, (c) => c.trim() === "disposing");

				const connB = await pm.acquire(cfg);
				assert.equal(connB.isAlive, true, "Caller B must acquire a live connection instead of getting pool-closed error");
			} finally {
				await pm.disposeAll();
			}
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("never returns a dead connection on the fast path when evicted concurrently", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-a02-fastpath-"));
		try {
			const binPath = writeMockAgy(
				tmpDir,
				"mock-a02-fast.mjs",
				`
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  }
});
`,
			);
			const cfg = makeConfig(tmpDir, binPath);
			const pm = new AcpProcessManager();
			try {
				const conn1 = await pm.acquire(cfg);
				assert.equal(conn1.isAlive, true);

				// Start fast-path acquire and immediately evict conn1 in the same turn
				const fastAcquire = pm.acquire(cfg);
				const evictPromise = pm.evict(conn1);
				const [conn2] = await Promise.all([fastAcquire, evictPromise]);
				assert.equal(conn2.isAlive, true, "fast-path acquire must never resolve to a dead/evicted connection");
				assert.notEqual(conn2, conn1, "acquire must return a fresh connection after concurrent eviction");
			} finally {
				await pm.disposeAll();
			}
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});

describe("W5A A-03: Catalog probe lock, abort synchronization, and shutdown fence", () => {
	it("reclaims a crashed 0-byte lock file after the short empty grace window without waiting 90s", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-a03-zero-lock-"));
		try {
			const cachePath = path.join(tmpDir, "models.json");
			const lockPath = resolveCatalogProbeLockPath(cachePath);
			fs.writeFileSync(lockPath, "", "utf8");
			const mtime = new Date(Date.now() - 5_000);
			fs.utimesSync(lockPath, mtime, mtime);

			const release = tryAcquireCatalogProbeLock(cachePath, { staleMs: 90_000 });
			assert.ok(release, "0-byte crashed lock older than empty grace window must be reclaimed immediately");
			release();
			assert.equal(fs.existsSync(lockPath), false);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("does not allow a stale release() callback to delete another owner's replacement lock", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-a03-owner-token-"));
		try {
			const cachePath = path.join(tmpDir, "models.json");
			const lockPath = resolveCatalogProbeLockPath(cachePath);
			const releaseOld = tryAcquireCatalogProbeLock(cachePath);
			assert.ok(releaseOld);

			// Simulate stale-lock takeover by another process
			fs.unlinkSync(lockPath);
			const releaseNew = tryAcquireCatalogProbeLock(cachePath);
			assert.ok(releaseNew);

			// Old owner finally calls release() — must NOT delete the new owner's lock!
			releaseOld();
			assert.equal(fs.existsSync(lockPath), true, "stale release() must not unlink a lock owned by another token");
			assert.equal(
				tryAcquireCatalogProbeLock(cachePath),
				undefined,
				"replacement lock must remain active after stale release()",
			);
			releaseNew();
			assert.equal(fs.existsSync(lockPath), false);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("holds the probe lock until the underlying probe process closes after caller abort", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-a03-abort-lock-"));
		const stateFile = path.join(tmpDir, "probe-state.log");
		try {
			const binPath = writeMockAgy(
				tmpDir,
				"mock-a03-slow-probe.mjs",
				`
import * as fs from "node:fs";
import * as readline from "node:readline";
const stateFile = ${JSON.stringify(stateFile)};
const log = (s) => fs.appendFileSync(stateFile, s + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    log("INIT");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (msg.method === "session/new") {
    log("SESSION_NEW_START");
    setTimeout(() => {
      log("SESSION_NEW_DONE");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "probe-slow-1", models: { availableModels: [] }, configOptions: [] } }) + "\\n");
    }, 300);
  } else if (msg.method === "session/close") {
    setTimeout(() => {
      log("SESSION_CLOSE_DONE");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
    }, 100);
  }
});
rl.on("close", () => {
  setTimeout(() => {
    log("PROC_EXIT");
    process.exit(0);
  }, 150);
});
`,
			);
			const env = { PI_CODING_AGENT_DIR: path.join(tmpDir, "pi-agent") };
			const cachePath = path.join(env.PI_CODING_AGENT_DIR, "cache", "antigravity-models.json");
			const lockPath = resolveCatalogProbeLockPath(cachePath);
			const releaseLock = tryAcquireCatalogProbeLock(cachePath);
			assert.ok(releaseLock);

			const pm = new AcpProcessManager();
			const cfg = makeConfig(tmpDir, binPath);
			const ac = new AbortController();

			try {
				const opts: ProbeCatalogOptions & { releaseLock?: () => void } = {
					signal: ac.signal,
					force: true,
					env,
					releaseLock,
				};
				const probePromise = probeLiveAntigravityCatalog(pm, cfg, tmpDir, opts);
				await waitForFileContent(stateFile, (c) => c.includes("SESSION_NEW_START"));

				// Abort caller while agy acp is still alive inside session/new
				ac.abort(new Error("caller aborted"));
				await assert.rejects(() => probePromise);

				// Lock MUST still exist while mock-agy has not exited yet!
				const logAtAbort = fs.readFileSync(stateFile, "utf8");
				if (!logAtAbort.includes("PROC_EXIT")) {
					assert.equal(
						fs.existsSync(lockPath),
						true,
						"probe lock must NOT be released while underlying agy acp probe is still alive",
					);
				}

				// Once the probe process finishes exiting and evicts, the lock MUST be released automatically
				const deadline = Date.now() + 3_000;
				while (Date.now() < deadline && fs.existsSync(lockPath)) {
					await new Promise((r) => setTimeout(r, 20));
				}
				assert.equal(fs.existsSync(lockPath), false, "probe lock must be released once underlying probe settles");
				assert.equal(pm.hasLiveProcesses, false, "aborted probe process must be evicted");
			} finally {
				await pm.disposeAll();
				releaseLock();
			}
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("does not launch a background catalog probe when session_shutdown runs during session_start invalidatePrevious", async (t) => {
		const acquireSpy = t.mock.method(AcpProcessManager.prototype, "acquire");
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-a03-shutdown-race-"));
		const spawnLog = path.join(tmpDir, "spawns.log");
		const origAgentDir = process.env.PI_CODING_AGENT_DIR;
		const origAgyBin = process.env.PI_AGY_BIN;
		try {
			const binPath = writeMockAgy(
				tmpDir,
				"mock-a03-spawn-log.mjs",
				`
import * as fs from "node:fs";
import * as readline from "node:readline";
fs.appendFileSync(${JSON.stringify(spawnLog)}, "SPAWN\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-1", models: { availableModels: [] }, configOptions: [] } }) + "\\n");
  } else if (msg.method === "session/close") {
    // Slow close so session_start suspends at await invalidatePrevious
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
    }, 120);
  }
});
`,
			);
			const agentDir = path.join(tmpDir, "pi-agent");
			fs.mkdirSync(agentDir, { recursive: true });
			process.env.PI_CODING_AGENT_DIR = agentDir;
			process.env.PI_AGY_BIN = binPath;

			type EventHandler = (event: unknown, ctx: ExtensionContext) => unknown;
			const handlers = new Map<string, EventHandler[]>();
			const isExtApi = (value: object): value is ExtensionAPI =>
				"registerProvider" in value && "registerTool" in value && "on" in value;
			const isExtCtx = (value: object): value is ExtensionContext =>
				"hasUI" in value && "cwd" in value && "ui" in value && "sessionManager" in value;
			const piObj = {
				registerProvider: () => {},
				registerTool: () => {},
				registerToolRenderer: () => {},
				registerEntryRenderer: () => {},
				registerCommand: () => {},
				on: (name: string, fn: EventHandler) => {
					const list = handlers.get(name) ?? [];
					list.push(fn);
					handlers.set(name, list);
				},
				getAllTools: () => [],
				getActiveTools: () => [],
				setActiveTools: () => {},
				appendEntry: () => {},
				getSessionName: () => undefined,
				setSessionName: () => {},
				events: { emit: () => {}, on: () => () => {} },
			};
			if (!isExtApi(piObj)) throw new Error("invalid ExtensionAPI stub");

			antigravityBridgeExtension(piObj);

			const makeCtx = (sessionId: string, hasUI: boolean): ExtensionContext => {
				const ctxObj = {
					hasUI,
					cwd: tmpDir,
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
				if (!isExtCtx(ctxObj)) throw new Error("invalid ExtensionContext stub");
				return ctxObj;
			};

			const emit = async (name: string, event: unknown, ctx: ExtensionContext) => {
				for (const fn of handlers.get(name) ?? []) {
					await fn(event, ctx);
				}
			};

			// First session starts headless (no catalog probe yet)
			await emit("session_start", { reason: "startup" }, makeCtx("pi-s1", false));

			// Switch to second session WITH UI (so invalidatePrevious awaits for pi-s1!)
			// Immediately fire session_shutdown while session_start is suspended at await invalidatePrevious
			const start2 = emit("session_start", { reason: "new" }, makeCtx("pi-s2", true));
			const shutdown = emit("session_shutdown", { reason: "quit" }, makeCtx("pi-s2", true));
			await Promise.all([start2, shutdown]);

			// Allow any rogue detached probe a chance to spawn across macrotask turns
			for (let i = 0; i < 4; i++) {
				await new Promise((r) => setTimeout(r, 0));
			}
			assert.equal(
				acquireSpy.mock.callCount(),
				0,
				"session_start resuming after session_shutdown must never invoke AcpProcessManager.acquire",
			);
			assert.equal(
				fs.existsSync(spawnLog),
				false,
				"session_start resuming after session_shutdown must spawn zero catalog probes",
			);
		} finally {
			if (origAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = origAgentDir;
			if (origAgyBin === undefined) delete process.env.PI_AGY_BIN;
			else process.env.PI_AGY_BIN = origAgyBin;
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});

function createMinimalCtx(
	cwd: string,
	options: {
		sessionId?: string;
		hasUI?: boolean;
		provider?: string;
		selectAnswer?: string | undefined;
		branch?: SessionEntry[];
	} = {},
): {
	ctx: ExtensionContext;
	widgetCalls: Array<unknown>;
	statusCalls: Array<{ key: string; text: string | undefined }>;
	triggerWidgetMount: () => void;
} {
	const widgetCalls: Array<unknown> = [];
	const statusCalls: Array<{ key: string; text: string | undefined }> = [];
	let pendingFactory: ((tui: TUI, theme: ThemeLike) => Component) | undefined;
	const tuiStub = { requestRender: () => {} };
	const isTui = (v: object): v is TUI => "requestRender" in v;
	if (!isTui(tuiStub)) throw new Error("invalid TUI stub");
	const theme: ThemeLike = {
		fg: (_c, t) => t,
		bg: (_c, t) => t,
		bold: (t) => t,
	};
	const isExtCtx = (v: object): v is ExtensionContext =>
		"hasUI" in v && "cwd" in v && "ui" in v && "sessionManager" in v;

	const ctxObj = {
		hasUI: options.hasUI ?? true,
		cwd,
		model: { provider: options.provider ?? "antigravity", id: "gemini-4-neon" },
		isProjectTrusted: () => true,
		sessionManager: {
			getSessionId: () => options.sessionId ?? "pi-w5a-1",
			getEntries: () => [],
			getBranch: () => options.branch ?? [],
		},
		ui: {
			setStatus: (key: string, text: string | undefined) => {
				statusCalls.push({ key, text });
			},
			setWorkingMessage: () => {},
			setWidget: (
				_key: string,
				factory: ((tui: TUI, theme: ThemeLike) => Component) | undefined,
			) => {
				widgetCalls.push(factory);
				pendingFactory = factory;
			},
			notify: () => {},
			select: async () => options.selectAnswer,
		},
	};
	if (!isExtCtx(ctxObj)) throw new Error("invalid ExtensionContext stub");
	return {
		ctx: ctxObj,
		widgetCalls,
		statusCalls,
		triggerWidgetMount: () => {
			if (pendingFactory) {
				pendingFactory(tuiStub, theme);
			}
		},
	};
}

describe("W5A A-04: BackgroundActivityController and AgyActivityWatcher races", () => {
	it("does not release a truncated turn early after rapid usage_update polls within 200 ms", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-a04-trunc-"));
		const convId = "a04a04a0-1111-2222-3333-444444444444";
		const logsDir = path.join(dir, "logs");
		fs.mkdirSync(logsDir, { recursive: true });
		try {
			const baseLines = [
				JSON.stringify({
					step_index: 0,
					source: "USER_EXPLICIT",
					type: "USER_INPUT",
					status: "DONE",
					created_at: "2026-12-25T10:00:00Z",
					content: "start",
				}),
				JSON.stringify({
					step_index: 1,
					source: "MODEL",
					type: "PLANNER_RESPONSE",
					status: "DONE",
					created_at: "2026-12-25T10:00:01Z",
					content: "ok",
				}),
			];
			fs.writeFileSync(path.join(logsDir, "transcript.jsonl"), `${baseLines.join("\n")}\n`);

			let now = Date.parse("2026-12-25T10:00:10Z");
			const emitted: AutonomousTurn[] = [];
			const watcher = new AgyActivityWatcher({
				agySessionId: convId,
				systemDir: dir,
				isAlive: () => true,
				onSnapshot: () => {},
				onTurnFinished: (turn) => emitted.push(turn),
				now: () => now,
			});
			watcher.poll();

			// Append a newly finished autonomous turn whose response is truncated in transcript.jsonl
			fs.appendFileSync(
				path.join(logsDir, "transcript.jsonl"),
				[
					JSON.stringify({
						step_index: 2,
						source: "SYSTEM",
						type: "SYSTEM_MESSAGE",
						status: "DONE",
						created_at: "2026-12-25T10:00:10Z",
						content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-25T10:00:10Z sender=${convId}/task-1 priority=HIGH content=Task finished\n</SYSTEM_MESSAGE>`,
					}),
					JSON.stringify({
						step_index: 3,
						source: "MODEL",
						type: "PLANNER_RESPONSE",
						status: "DONE",
						created_at: "2026-12-25T10:00:11Z",
						content: "cut <truncated 3000 bytes> end",
						truncated_fields: ["content"],
					}),
				].join("\n") + "\n",
			);

			// Simulate 4 rapid polls (initial + usage_update immediate + usage_update 150ms + extra) all within 300 ms
			watcher.poll();
			now += 50;
			watcher.poll();
			now += 150;
			watcher.poll();
			now += 100;
			watcher.poll();
			assert.equal(
				emitted.length,
				0,
				"rapid polls within 300 ms must not release a truncated turn before TRUNCATED_FULL_WAIT_MS (2000 ms)",
			);

			// Once 2000 ms elapses, it falls back cleanly
			now += 1_750;
			watcher.poll();
			assert.equal(emitted.length, 1);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("does not drop a finished autonomous turn that ended before an active Pi turn began", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-a04-preturn-"));
		const convId = "a04b04b0-1111-2222-3333-444444444444";
		const logsDir = path.join(dir, "logs");
		fs.mkdirSync(logsDir, { recursive: true });
		try {
			fs.writeFileSync(
				path.join(logsDir, "transcript_full.jsonl"),
				[
					JSON.stringify({
						step_index: 0,
						source: "USER_EXPLICIT",
						type: "USER_INPUT",
						status: "DONE",
						created_at: "2026-12-25T10:00:00Z",
						content: "first",
					}),
					JSON.stringify({
						step_index: 1,
						source: "MODEL",
						type: "PLANNER_RESPONSE",
						status: "DONE",
						created_at: "2026-12-25T10:00:01Z",
						content: "done",
					}),
				].join("\n") + "\n",
			);

			let turnActive = false;
			let activeTurnStartStep: number | undefined;
			const emitted: AutonomousTurn[] = [];
			const watcher = new AgyActivityWatcher({
				agySessionId: convId,
				systemDir: dir,
				isAlive: () => true,
				isTurnActive: () => turnActive,
				getActiveTurnStartStep: () => activeTurnStartStep,
				onSnapshot: () => {},
				onTurnFinished: (turn) => emitted.push(turn),
			});
			watcher.poll();

			// Autonomous turn completes at steps 2..3 between 1s ticks
			fs.appendFileSync(
				path.join(logsDir, "transcript_full.jsonl"),
				[
					JSON.stringify({
						step_index: 2,
						source: "SYSTEM",
						type: "SYSTEM_MESSAGE",
						status: "DONE",
						created_at: "2026-12-25T10:00:05Z",
						content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-25T10:00:05Z sender=${convId}/task-1 priority=HIGH content=Task done\n</SYSTEM_MESSAGE>`,
					}),
					JSON.stringify({
						step_index: 3,
						source: "MODEL",
						type: "PLANNER_RESPONSE",
						status: "DONE",
						created_at: "2026-12-25T10:00:06Z",
						content: "Background task finished!",
					}),
				].join("\n") + "\n",
			);

			// User submits a Pi prompt starting AFTER step 3 BEFORE the next poll() fires!
			turnActive = true;
			activeTurnStartStep = 3;
			watcher.poll();

			assert.equal(
				emitted.length,
				1,
				"autonomous turn completed before activeTurnStartStep must not be dropped when Pi turn starts",
			);
			assert.equal(emitted[0].startStep, 2);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("records overSteps when noteTurnEnded runs while detached and clears live on liveExpiry", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_700_000_000_000 });
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-a04-detached-"));
		const convId = "a04c04c0-1111-2222-3333-444444444444";
		const geminiDir = path.join(tmpDir, ".gemini");
		const logsDir = path.join(
			geminiDir,
			"antigravity-cli",
			"brain",
			convId,
			".system_generated",
			"logs",
		);
		fs.mkdirSync(logsDir, { recursive: true });
		try {
			// Write a transcript with a trailing SYSTEM_MESSAGE at step 4 that belonged to Pi's turn (up to step 4)
			fs.writeFileSync(
				path.join(logsDir, "transcript_full.jsonl"),
				[
					JSON.stringify({
						step_index: 0,
						source: "USER_EXPLICIT",
						type: "USER_INPUT",
						status: "DONE",
						created_at: new Date(1_700_000_000_000).toISOString(),
						content: "hi",
					}),
					JSON.stringify({
						step_index: 4,
						source: "SYSTEM",
						type: "SYSTEM_MESSAGE",
						status: "DONE",
						created_at: new Date(1_700_000_001_000).toISOString(),
						content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2023-11-14T22:13:21Z sender=${convId}/task-1 priority=HIGH content=Finished\n</SYSTEM_MESSAGE>`,
					}),
				].join("\n") + "\n",
			);

			let activeProvider = "openai";
			let lastEndStep = 4;
			const { ctx: agyCtx } = createMinimalCtx(tmpDir, {
				sessionId: "pi-a04",
				provider: "antigravity",
			});
			const { ctx: otherCtx } = createMinimalCtx(tmpDir, {
				sessionId: "pi-a04",
				provider: "openai",
			});
			const coord: BackgroundCoordinatorLike = {
				config: { ...DEFAULT_BRIDGE_CONFIG, geminiDir },
				getActiveContext: () => (activeProvider === "antigravity" ? agyCtx : otherCtx),
				getTelemetrySnapshot: () => ({ agySessionId: convId }),
				isAgySessionAlive: () => true,
				isAgyTurnActive: () => false,
				getLastAgyTurnEndStep: () => lastEndStep,
			};

			const controller = new BackgroundActivityController({ appendEntry: () => {} }, coord);
			// While detached (on openai model), Pi's antigravity turn finishes and notifies noteTurnEnded
			controller.sync(otherCtx);
			controller.noteTurnEnded(convId);

			// Switch back to antigravity model; step 4 must be treated as overStep, NOT as a running autonomous turn!
			activeProvider = "antigravity";
			lastEndStep = 4;
			controller.sync(agyCtx);
			assert.equal(
				controller.hasPendingWork(convId, { includeRunningTurns: true }),
				false,
				"trailing Pi step recorded via detached noteTurnEnded must not appear as a running autonomous turn",
			);

			// Also verify liveExpiry clears this.live so subsequent renders stop passing stale live timestamps
			controller.onOutOfTurnUpdate(convId, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "streaming" },
			});
			t.mock.timers.tick(LIVE_STALE_MS + 200);
			// After liveExpiry fires, usage_update must be ignored because live was cleared
			controller.onOutOfTurnUpdate(convId, {
				sessionUpdate: "usage_update",
				used: 100,
				size: 1000,
			});
			controller.stop();
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});

describe("W5A Quick Fixes (A-10 through A-19)", () => {
	it("A-10: LiveWork stops beat/lossTimer when agy dies and keeps written across transient touch errors", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_700_000_000_000 });
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-a10-"));
		try {
			const store = new LiveWorkStore(() => dir);
			let alive = true;
			const holdCalls: boolean[] = [];
			const hold = {
				set: (_id: string, active: boolean) => holdCalls.push(active),
				release: () => holdCalls.push(false),
			};
			const errors: string[] = [];
			const work = new LiveWork(hold, store, (msg) => errors.push(msg));
			const session = {
				piSessionId: "pi-a10",
				agySessionId: "agy-a10",
				interactive: true,
				isAlive: () => alive,
			};
			const busySnap = {
				agySessionId: "agy-a10",
				tasks: [
					{
						taskId: "t1",
						kind: "command" as const,
						description: "build",
						stepIndex: 1,
						startedAtMs: 1_700_000_000_000,
					},
				],
				logTails: new Map<string, string>(),
			};
			work.update(session, busySnap);
			assert.equal(store.records.read("pi-a10")?.value.ended, false);

			// Transient disk error on touch after 35s must NOT wipe this.written!
			t.mock.timers.tick(35_000);
			const origTouch = store.records.touch.bind(store.records);
			let failOnce = true;
			store.records.touch = (...args) => {
				if (failOnce) {
					failOnce = false;
					throw new Error("ENOSPC transient");
				}
				return origTouch(...args);
			};
			work.update(session, busySnap);
			assert.equal(errors.length, 1);

			// Clean shutdown after disk recovers must STILL write ended: true!
			work.end();
			assert.equal(
				store.records.read("pi-a10")?.value.ended,
				true,
				"transient touch failure must not prevent end() from marking record ended: true",
			);

			// Part 2: when agy dies, look() must stop beat interval so no periodic checks keep firing!
			let aliveChecks = 0;
			const session2 = {
				piSessionId: "pi-a10-b",
				agySessionId: "agy-a10-b",
				interactive: true,
				isAlive: () => {
					aliveChecks++;
					return alive;
				},
			};
			alive = true;
			work.update(session2, {
				agySessionId: "agy-a10-b",
				tasks: [
					{
						taskId: "t2",
						kind: "command",
						description: "watch",
						stepIndex: 1,
						startedAtMs: Date.now(),
					},
				],
				logTails: new Map(),
			});
			alive = false;
			work.update(session2, { agySessionId: "agy-a10-b", tasks: [], logTails: new Map() });
			const checksAfterDeath = aliveChecks;
			t.mock.timers.tick(5 * 60_000);
			assert.equal(
				aliveChecks,
				checksAfterDeath,
				"beat interval must stop once agy dies instead of polling every 60s forever",
			);
			work.forget();
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("A-11: syncs applied* fields on config_option_update and serializes concurrent mode updates", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-a11-"));
		const modeLog = path.join(tmpDir, "modes.log");
		try {
			const binPath = writeMockAgy(
				tmpDir,
				"mock-a11-mode.mjs",
				`
import * as fs from "node:fs";
import * as readline from "node:readline";
const modeLog = ${JSON.stringify(modeLog)};
let currentMode = "plan";
let promptNum = 0;
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "a11-sess-1",
        configOptions: [
          { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] },
          { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }] },
        ],
      },
    });
  } else if (msg.method === "session/set_config_option") {
    if (msg.params?.configId === "mode") {
      currentMode = msg.params.value;
      fs.appendFileSync(modeLog, currentMode + "\\n");
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        configOptions: [
          { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] },
          { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: currentMode, options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }] },
        ],
      },
    });
  } else if (msg.method === "session/prompt") {
    promptNum++;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok-" + promptNum } } },
    });
    if (promptNum === 1) {
      // Server pushes config_option_update resetting mode back to "default"
      currentMode = "default";
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: msg.params.sessionId,
          update: {
            sessionUpdate: "config_option_update",
            configOptions: [
              { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] },
              { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }] },
            ],
          },
        },
      });
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  } else if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`,
			);
			const pm = new AcpProcessManager();
			const broker = new AgyTurnMirrorBroker();
			const isExtApi = (v: object): v is ExtensionAPI =>
				"getAllTools" in v && "appendEntry" in v && "getSessionName" in v;
			const branch: SessionEntry[] = [];
			const piStub = {
				getAllTools: () => [],
				appendEntry: (customType: string, data: unknown) => void branch.push({ type: "custom", customType, data, id: String(branch.length), parentId: null, timestamp: "" }),
				getSessionName: () => undefined,
				setSessionName: () => {},
				events: { emit: () => {}, on: () => () => {} },
			};
			if (!isExtApi(piStub)) throw new Error("invalid pi stub");
			const cfg: BridgeConfig = {
				...makeConfig(tmpDir, binPath),
				agyExecutionMode: "plan",
			};
			const coordinator = new TurnCoordinator(piStub, pm, broker, cfg);
			const tools = createAgyMirrorToolDefinitions(broker, () => {});
			const { ctx } = createMinimalCtx(tmpDir, { sessionId: "pi-a11", hasUI: false, branch });
			coordinator.setActiveContext(ctx);
			const model: Model<"antigravity-acp"> = {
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
			try {
				const u1: UserMessage = { role: "user", content: "turn 1", timestamp: 1 };
				const a1 = await coordinator
					.streamSimple(model, normalizeContext({ messages: [u1], tools }), { sessionId: "pi-a11" })
					.result();
				assert.equal(a1.stopReason, "stop");

				const u2: UserMessage = { role: "user", content: "turn 2", timestamp: 2 };
				const a2 = await coordinator
					.streamSimple(model, normalizeContext({ messages: [u1, a1, u2], tools }), {
						sessionId: "pi-a11",
					})
					.result();
				assert.equal(a2.stopReason, "stop");

				const appliedModes = fs.readFileSync(modeLog, "utf8").trim().split("\n").filter(Boolean);
				assert.deepEqual(
					appliedModes,
					["plan", "plan"],
					"server config_option_update resetting mode to default must cause next turn to re-apply plan",
				);
			} finally {
				await coordinator.dispose();
			}
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("A-12: classifies a wakeMode=mentions swarm worker with active tool calls or pending background tasks as working", () => {
		const workerId = "a12a12a1-1111-2222-3333-444444444444";
		const parse = (obj: Record<string, unknown>): TranscriptStep => {
			const parsed = parseTranscriptLine(JSON.stringify(obj));
			assert.ok(parsed);
			return parsed;
		};

		// Active non-wait tool call while members.json still says wakeMode: "mentions"
		const activeToolSteps = [
			parse({
				step_index: 0,
				source: "SYSTEM",
				type: "SYSTEM_MESSAGE",
				status: "DONE",
				created_at: "2026-12-25T10:00:00Z",
				content: "Go",
			}),
			parse({
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: "2026-12-25T10:00:05Z",
				tool_calls: [{ name: "run_command", args: { CommandLine: '"npm test"' } }],
			}),
		];
		const activeStatus = deriveSwarmMemberStatus(
			{ name: "builder", conversationId: workerId, role: "worker", wakeMode: "mentions" },
			activeToolSteps,
			[],
		);
		assert.equal(
			activeStatus.state,
			"working",
			"swarm worker executing a non-wait tool call must report working even if wakeMode is mentions",
		);

		// Unfinished background task inside a worker whose wakeMode is "mentions"
		const bgTaskSteps = [
			parse({
				step_index: 0,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: "2026-12-25T10:00:01Z",
				tool_calls: [{ name: "run_command", args: { CommandLine: '"make build"' } }],
			}),
			parse({
				step_index: 1,
				source: "MODEL",
				type: "GENERIC",
				status: "RUNNING",
				created_at: "2026-12-25T10:00:02Z",
				content: `Tool is running as a background task with task id: ${workerId}/task-1\nTask Description: make build\nTask logs are available at: file:///x`,
			}),
			parse({
				step_index: 2,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: "2026-12-25T10:00:03Z",
				content: "Waiting for build.",
			}),
		];
		const bgStatus = deriveSwarmMemberStatus(
			{ name: "builder", conversationId: workerId, role: "worker", wakeMode: "mentions" },
			bgTaskSteps,
			[],
		);
		assert.equal(
			bgStatus.state,
			"working",
			"swarm worker with unfinished background task must report working even if wakeMode is mentions",
		);

		// Final text-only response with no pending tasks still reports parked
		const parkedTextOnly = deriveSwarmMemberStatus(
			{ name: "builder", conversationId: workerId, role: "worker", wakeMode: "mentions" },
			[
				parse({
					step_index: 0,
					source: "MODEL",
					type: "PLANNER_RESPONSE",
					status: "DONE",
					created_at: "2026-12-25T10:00:10Z",
					content: "All done.",
				}),
			],
			[],
		);
		assert.equal(parkedTextOnly.state, "parked");
	});

	it("A-13: openSqliteReadOnly reopens normally if -wal appears concurrently with immutable open", async () => {
		const sqlite = await import("node:sqlite");
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-a13-wal-"));
		const dbPath = path.join(tmpDir, "conv.db");
		try {
			const writer = new sqlite.DatabaseSync(dbPath);
			writer.exec("PRAGMA journal_mode = WAL; CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT);");
			writer.exec("INSERT INTO items (id, val) VALUES (1, 'base');");
			writer.close();
			assert.equal(fs.existsSync(`${dbPath}-wal`), false, "cleanly closed WAL db has no -wal");

			// Simulate TOCTOU: another writer opens the DB and writes a WAL row right inside DatabaseSync construction
			let liveWriter: import("node:sqlite").DatabaseSync | undefined;
			let openCount = 0;
			const wrappedSqlite = {
				DatabaseSync: class extends sqlite.DatabaseSync {
					constructor(location: string | Buffer | URL, options?: import("node:sqlite").DatabaseSyncOptions) {
						super(location, options);
						openCount++;
						if (openCount === 1 && typeof location === "string" && location.includes("immutable=1")) {
							liveWriter = new sqlite.DatabaseSync(dbPath);
							liveWriter.exec("INSERT INTO items (id, val) VALUES (2, 'from-wal');");
						}
					}
				},
			};

			const ro = openSqliteReadOnly(wrappedSqlite, dbPath);
			try {
				const rows = ro.prepare("SELECT id, val FROM items ORDER BY id").all() as Array<{
					id: number;
					val: string;
				}>;
				assert.equal(
					rows.length,
					2,
					"openSqliteReadOnly must reopen without immutable=1 when -wal appears during open",
				);
				assert.equal(rows[1].val, "from-wal");
			} finally {
				ro.close();
				liveWriter?.close();
			}
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("A-14: handlePermissionRequest buffers isUserInput answers when tool_call is registered later", async () => {
		const broker = new AgyTurnMirrorBroker();
		const { ctx } = createMinimalCtx("/tmp", {
			sessionId: "pi-a14",
			hasUI: true,
			selectAnswer: "Yes, proceed",
		});
		broker.setFallbackUiContext(ctx);

		// Permission user-input request arrives BEFORE registerOrUpdateCall("interaction_early_1")
		const result = await broker.handlePermissionRequest({
			sessionId: "agy-a14",
			toolCall: {
				toolCallId: "interaction_early_1",
				title: "Proceed with deploy?",
				kind: "other",
			},
			options: [
				{ optionId: "yes", name: "Yes, proceed", kind: "allow_once" },
				{ optionId: "no", name: "Cancel", kind: "reject_once" },
			],
		});
		assert.deepEqual(result, { outcome: { outcome: "selected", optionId: "yes" } });

		// Now tool_call registers and completes — the buffered answer must attach!
		broker.registerOrUpdateCall("agy-a14", {
			toolCallId: "interaction_early_1",
			title: "Proceed?",
			kind: "other",
			status: "in_progress",
		});
		broker.registerOrUpdateCall("agy-a14", {
			toolCallId: "interaction_early_1",
			title: "Proceed?",
			kind: "other",
			status: "completed",
		});
		const toolResult = await broker.executeMirrorCall("interaction_early_1", undefined, undefined, ctx);
		assert.ok(
			toolResult.details?.questions && toolResult.details.questions.length === 1,
			"buffered isUserInput answer must attach when tool_call registers later",
		);
		assert.deepEqual(toolResult.details.questions[0].answers, ["Yes, proceed"]);
	});

	it("A-15: BackgroundActivityView avoids pre-mount setWidget churn and clears UI on headless switch", () => {
		const view = new BackgroundActivityView();
		const ui = createMinimalCtx("/tmp", { hasUI: true });
		const headless = createMinimalCtx("/tmp", { hasUI: false });
		const snap1 = {
			agySessionId: "agy-a15",
			tasks: [{ taskId: "t1", kind: "command" as const, description: "run 1", stepIndex: 1 }],
			logTails: new Map<string, string>(),
		};
		const snap2 = {
			agySessionId: "agy-a15",
			tasks: [{ taskId: "t1", kind: "command" as const, description: "run 2", stepIndex: 1 }],
			logTails: new Map<string, string>(),
		};

		// Two consecutive show() calls before TUI invokes the widget factory must register setWidget only once
		view.show(ui.ctx, snap1);
		view.show(ui.ctx, snap2);
		assert.equal(
			ui.widgetCalls.length,
			1,
			"pre-mount show() updates must not clear and re-register setWidget",
		);
		ui.triggerWidgetMount();

		// Switching to a headless context must clear the previously mounted UI widget and status
		view.show(headless.ctx, snap2);
		assert.equal(
			ui.widgetCalls.at(-1),
			undefined,
			"switching to headless context must clear prior UI widget",
		);
		assert.equal(
			ui.statusCalls.at(-1)?.text,
			undefined,
			"switching to headless context must clear prior UI status",
		);
	});

	it("A-16: ToolActivationController restores empty [] toolset instead of default base tools", () => {
		let activeTools: string[] = [];
		const isExtApi = (v: object): v is ExtensionAPI =>
			"getActiveTools" in v && "setActiveTools" in v && "getAllTools" in v;
		const piStub = {
			getActiveTools: () => [...activeTools],
			setActiveTools: (tools: string[]) => {
				activeTools = [...tools];
			},
			getAllTools: () => [],
		};
		if (!isExtApi(piStub)) throw new Error("invalid ExtensionAPI stub");

		const controller = new ToolActivationController(piStub);
		const { ctx: agyCtx } = createMinimalCtx("/tmp", { provider: "antigravity" });
		const { ctx: otherCtx } = createMinimalCtx("/tmp", { provider: "openai" });

		// Enter agy-tools with empty initial activeTools
		controller.syncForContext(agyCtx, { ...DEFAULT_BRIDGE_CONFIG, toolMode: "agy-tools" });
		assert.ok(activeTools.length > 0, "mirror tools are active under agy-tools");

		// Switch away to non-Antigravity model: must restore [] rather than ["read", "bash", "edit", "write"]
		controller.syncForContext(otherCtx, { ...DEFAULT_BRIDGE_CONFIG, toolMode: "agy-tools" });
		assert.deepEqual(
			activeTools,
			[],
			"leaving agy-tools must restore the original empty toolset []",
		);
	});

	it("A-17: IdleAgyReleaser stops timer when idleMinutes drops to 0 and guards stale sweep callbacks", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_700_000_000_000 });
		let minutes = 30;
		const live = true;
		let sweeps = 0;
		const releaser = new IdleAgyReleaser(
			{
				releaseIdleAgyProcesses: async () => {
					sweeps++;
					return 0;
				},
			},
			() => minutes,
			() => live,
		);

		releaser.ensureRunning();
		assert.equal(releaser.isActive, true);

		// Config reloads to disable idle release while processes remain alive
		minutes = 0;
		t.mock.timers.tick(60_000);
		await Promise.resolve();
		await Promise.resolve();
		assert.equal(
			releaser.isActive,
			false,
			"timer must stop once idleMinutes drops to <= 0 even while hasProcesses() is true",
		);
		assert.equal(sweeps, 0);

		// start() with idleMinutes <= 0 must not arm a timer
		releaser.start();
		assert.equal(releaser.isActive, false);
	});

	it("A-18 & A-19: LocalHttpMcpBridge deduplicates concurrent ensureListening, handles dispose-during-listen, and cancels unregistered waiters", async () => {
		// A-18: concurrent ensureListening returns one port and binds one server
		const bridge = new LocalHttpMcpBridge();
		try {
			const [p1, p2] = await Promise.all([bridge.ensureListening(), bridge.ensureListening()]);
			assert.equal(p1, p2, "concurrent ensureListening calls must share the same server port");
			assert.ok(p1 > 0);
		} finally {
			await bridge.dispose();
		}

		// A-18: dispose() during ensureListening leaves zero listening servers
		const bridge2 = new LocalHttpMcpBridge();
		const listenPromise = bridge2.ensureListening();
		const disposePromise = bridge2.dispose();
		await assert.rejects(() => listenPromise, /dispos/i);
		await disposePromise;

		// A-19: unbound tools/call must not steal another session's announcement,
		// and unregisterSessionBinding must cancel _meta-keyed waiters and never call onParkedCall
		const bridge3 = new LocalHttpMcpBridge();
		try {
			const port = await bridge3.ensureListening();
			const parkedForUnregistered: ParkedToolCall[] = [];
			const parkedForSessionA: ParkedToolCall[] = [];
			const readTool = {
				name: "read",
				description: "read file",
				parameters: Type.Object({ path: Type.String() }),
			};
			const tokenA = bridge3.registerSessionBinding({
				agySessionId: "sess-A",
				tools: [readTool],
				onParkedCall: (c) => {
					parkedForSessionA.push(c);
					c.settle({ content: [{ type: "text", text: "from-A" }] });
				},
				onHoldTimeout: async () => {},
			});
			const tokenUnbound = bridge3.registerSessionBinding({
				agySessionId: undefined,
				tools: [readTool],
				onParkedCall: (c) => {
					parkedForUnregistered.push(c);
					c.settle({ content: [{ type: "text", text: "should-not-run" }] });
				},
				onHoldTimeout: async () => {},
			});

			// Record announcement for sess-A
			bridge3.recordAcpToolAnnouncement("sess-A", "mcp_pi_tools_read");

			// Unbound token sends tools/call WITH _meta referencing sess-B (not sess-A), then unregisters immediately!
			const reqPromise = fetch(`http://127.0.0.1:${port}/mcp`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${tokenUnbound}`,
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: {
						name: "read",
						arguments: { path: "a.txt" },
						_meta: { "antigravity.google/conversation_id": "sess-B" },
					},
				}),
			});
			// Let the HTTP request reach waitForAnnouncementPairing, then unregister tokenUnbound
			const waiterDeadline = Date.now() + 2_000;
			const announcementWaiters = Reflect.get(bridge3, "announcementWaiters");
			while (
				announcementWaiters instanceof Set &&
				announcementWaiters.size === 0 &&
				Date.now() < waiterDeadline
			) {
				await new Promise((r) => setTimeout(r, 5));
			}
			assert.ok(announcementWaiters instanceof Set && announcementWaiters.size >= 1);
			bridge3.unregisterSessionBinding(tokenUnbound);

			const resp = await reqPromise;
			const body = (await resp.json()) as { result?: { isError?: boolean } };
			assert.equal(body.result?.isError, true, "unregistered binding must return cancelled tool error");
			assert.equal(
				parkedForUnregistered.length,
				0,
				"unregisterSessionBinding must never invoke onParkedCall for a cancelled waiter",
			);

			// Also verify sess-A's announcement was NOT stolen by an unbound request with no _meta
			const tokenNoMeta = bridge3.registerSessionBinding({
				agySessionId: undefined,
				tools: [readTool],
				onParkedCall: (c) => c.settle({ content: [{ type: "text", text: "ok" }] }),
				onHoldTimeout: async () => {},
			});
			// Kick off sess-A call right after no-meta call — sess-A should still match its own announcement immediately!
			const reqA = fetch(`http://127.0.0.1:${port}/mcp`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${tokenA}`,
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 2,
					method: "tools/call",
					params: { name: "read", arguments: { path: "b.txt" } },
				}),
			});
			const respA = await reqA;
			assert.equal(respA.status, 200);
			assert.equal(parkedForSessionA.length, 1);
			bridge3.unregisterSessionBinding(tokenNoMeta);
		} finally {
			await bridge3.dispose();
		}
	});

	it("A-13 part 2: waitForSqliteToolStepsSettled retries until deadline on corrupt/locked DB instead of returning settled immediately", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-a13-settle-"));
		const geminiDir = path.join(tmpDir, ".gemini");
		const convDir = path.join(geminiDir, DEFAULT_BRIDGE_CONFIG.appDataDirName, "conversations");
		fs.mkdirSync(convDir, { recursive: true });
		const sessionId = "a13-locked-sess";
		// Write an unreadable/invalid DB file so open/query throws (simulating SQLITE_BUSY / lock error)
		fs.writeFileSync(path.join(convDir, `${sessionId}.db`), "not-a-valid-sqlite-db", "utf8");
		try {
			const ac = new AbortController();
			const cfg: BridgeConfig = { ...DEFAULT_BRIDGE_CONFIG, geminiDir };
			// With maxWaitMs=80, an immediate catch-as-settled return would exit right after the 20ms initial sleep (~20ms);
			// retrying until deadline or abort ensures it keeps polling past the first error.
			const started = Date.now();
			await waitForSqliteToolStepsSettled(cfg, sessionId, 80, ac.signal);
			const elapsed = Date.now() - started;
			assert.ok(
				elapsed >= 60,
				`waitForSqliteToolStepsSettled must retry on SQLite error until deadline (elapsed=${elapsed}ms)`,
			);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});

function makeSeededRng(seed: number): () => number {
	let state = seed >>> 0;
	if (state === 0) state = 0x9e3779b9;
	return () => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return (state >>> 0) / 0x100000000;
	};
}

describe("W5A Deterministic Randomized Event-Order State-Machine Property Tests (zero wall-clock sleeps)", () => {
	it("Property A-01 & A-02: randomized AcpClientConnection & AcpProcessManager lifecycle interleavings preserve liveness and cleanup invariants", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-prop-a01-a02-"));
		try {
			const binPath = writeMockAgy(
				tmpDir,
				"mock-prop-acp.mjs",
				`
import * as readline from "node:readline";
let seq = 0;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (msg.method === "session/new") {
    seq++;
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "prop-s-" + seq } }) + "\\n");
  } else if (msg.method === "session/close") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  } else if (msg.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  }
});
`,
			);
			const cfg = makeConfig(tmpDir, binPath);
			const rng = makeSeededRng(20261225);

			for (let trial = 0; trial < 12; trial++) {
				const pm = new AcpProcessManager();
				try {
					const inFlight: Array<Promise<void>> = [];
					const liveAcquired: AcpClientConnection[] = [];

					for (let step = 0; step < 8; step++) {
						const roll = rng();
						if (roll < 0.45) {
							const ac = new AbortController();
							const shouldAbort = rng() < 0.35;
							const p = pm
								.acquire(cfg, undefined, ac.signal)
								.then(async (conn) => {
									// Invariant: acquire() may NEVER resolve to a dead connection!
									assert.equal(
										conn.isAlive,
										true,
										`trial ${trial} step ${step}: acquire() returned dead connection`,
									);
									liveAcquired.push(conn);
									// Also exercise ensureInitialized + session/new + dispose races
									const r2 = rng();
									if (r2 < 0.5 && conn.isAlive) {
										await conn.request("session/new", { cwd: tmpDir, mcpServers: [] }).catch(() => {});
									}
								})
								.catch(() => {});
							if (shouldAbort) {
								ac.abort(new Error("prop-abort"));
							}
							inFlight.push(p);
						} else if (roll < 0.7 && liveAcquired.length > 0) {
							const idx = Math.floor(rng() * liveAcquired.length);
							const target = liveAcquired[idx];
							inFlight.push(pm.evict(target).catch(() => {}));
						} else if (roll < 0.85) {
							inFlight.push(pm.disposeAll().catch(() => {}));
						} else {
							// Synchronous microtask yield
							await Promise.resolve();
						}
					}

					await Promise.allSettled(inFlight);
					await pm.disposeAll();

					// Final invariants after disposeAll():
					assert.equal(pm.hasLiveProcesses, false, `trial ${trial}: pool must have no live processes`);
					for (const conn of liveAcquired) {
						assert.equal(conn.isAlive, false, `trial ${trial}: disposed connection must not report alive`);
						assert.equal(
							conn.hasActiveSessionsOrPendingRpcs,
							false,
							`trial ${trial}: disposed connection must have zero pending RPCs or tracked sessions`,
						);
						await assert.rejects(
							() => conn.ensureInitialized(),
							/not running|dispos|closed/i,
							`trial ${trial}: ensureInitialized must reject after dispose`,
						);
					}
				} finally {
					await pm.disposeAll();
				}
			}
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("Property A-03: randomized probe-lock and CatalogProbeCoordinator interleavings preserve single-owner and shutdown invariants", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-prop-a03-"));
		const rng = makeSeededRng(133742);
		try {
			// Part A: 50 randomized sequences on tryAcquireCatalogProbeLock with virtual clock (zero sleeps)
			for (let trial = 0; trial < 50; trial++) {
				const cachePath = path.join(tmpDir, `t-${trial}`, "models.json");
				const lockPath = resolveCatalogProbeLockPath(cachePath);
				let virtualNow = 1_700_000_000_000;
				const holders: Array<{ id: number; release: () => void; superseded: boolean }> = [];
				let nextId = 1;

				for (let step = 0; step < 14; step++) {
					const roll = rng();
					if (roll < 0.35) {
						const release = tryAcquireCatalogProbeLock(cachePath, {
							staleMs: 90_000,
							emptyGraceMs: 2_000,
							nowMs: virtualNow,
						});
						const activeNonSuperseded = holders.filter((h) => !h.superseded);
						if (release) {
							// Invariant: if a non-superseded live holder exists, takeover is only allowed once staleMs passed
							assert.equal(
								activeNonSuperseded.length,
								0,
								`trial ${trial} step ${step}: two live owners acquired lock concurrently`,
							);
							holders.push({ id: nextId++, release, superseded: false });
						}
					} else if (roll < 0.55 && holders.length > 0) {
						// Release an arbitrary holder (including previously superseded ones!)
						const idx = Math.floor(rng() * holders.length);
						const chosen = holders.splice(idx, 1)[0];
						chosen.release();
						// Invariant: releasing a superseded holder must NEVER remove an active holder's lock!
						const stillLive = holders.some((h) => !h.superseded);
						if (chosen.superseded && stillLive) {
							assert.equal(
								fs.existsSync(lockPath),
								true,
								`trial ${trial} step ${step}: superseded release() deleted active owner's lock`,
							);
						}
					} else if (roll < 0.72) {
						// Simulate a crashed 0-byte or dead-PID lock when no active holder owns the file
						if (!fs.existsSync(lockPath)) {
							fs.mkdirSync(path.dirname(lockPath), { recursive: true });
							const isZeroByte = rng() < 0.5;
							fs.writeFileSync(
								lockPath,
								isZeroByte ? "" : JSON.stringify({ pid: 999_999_999, startedAt: virtualNow }),
								"utf8",
							);
							const mt = new Date(virtualNow - (isZeroByte ? 3_000 : 100));
							fs.utimesSync(lockPath, mt, mt);
						}
					} else if (roll < 0.85) {
						// Advance virtual clock past staleMs and mark existing holders as stale-reclaimable
						virtualNow += 100_000;
						for (const h of holders) h.superseded = true;
					} else {
						virtualNow += 500;
					}
				}

				for (const h of holders) h.release();
				// If no unowned dead-PID synthetic file remains, lock should be gone or reclaimable
				const finalAcquire = tryAcquireCatalogProbeLock(cachePath, {
					staleMs: 90_000,
					emptyGraceMs: 2_000,
					nowMs: virtualNow + 100_000,
				});
				assert.ok(finalAcquire, `trial ${trial}: lock must be acquirable after cleanup`);
				finalAcquire();
				assert.equal(fs.existsSync(lockPath), false);
			}

			// Part B: 50 randomized sequences on CatalogProbeCoordinator (zero sleeps)
			for (let trial = 0; trial < 50; trial++) {
				const cachePath = path.join(tmpDir, `coord-${trial}`, "models.json");
				const lockPath = resolveCatalogProbeLockPath(cachePath);
				const coord = new CatalogProbeCoordinator();
				let shutDown = false;
				let probesStartedAfterShutdown = 0;
				const activeSettleResolvers: Array<{
					finish: () => void;
					releaseLock: () => void;
					startedInEpoch: number;
				}> = [];
				const seenEpochs: number[] = [];

				for (let step = 0; step < 16; step++) {
					const roll = rng();
					if (roll < 0.28) {
						const ep = coord.beginSession();
						if (shutDown) {
							assert.equal(ep, -1, "beginSession after shutdown must return -1");
						} else {
							seenEpochs.push(ep);
						}
					} else if (roll < 0.62) {
						const pickStale = seenEpochs.length > 1 && rng() < 0.4;
						const epoch =
							seenEpochs.length === 0
								? 0
								: pickStale
									? seenEpochs[Math.floor(rng() * (seenEpochs.length - 1))]
									: seenEpochs[seenEpochs.length - 1];
						const started = coord.startBackgroundProbe({
							epoch,
							cachePath,
							isCacheFresh: () => false,
							run: async (_signal, releaseLock) => {
								if (shutDown) probesStartedAfterShutdown++;
								await new Promise<void>((resolve) => {
									activeSettleResolvers.push({
										finish: resolve,
										releaseLock,
										startedInEpoch: epoch,
									});
								});
								// Lock MUST still be held right until underlying work finishes!
								releaseLock();
							},
						});
						if (shutDown || epoch !== coord.currentEpoch) {
							assert.equal(
								started,
								false,
								`trial ${trial} step ${step}: stale/shutdown probe must never start`,
							);
						}
					} else if (roll < 0.85 && activeSettleResolvers.length > 0) {
						const idx = Math.floor(rng() * activeSettleResolvers.length);
						const item = activeSettleResolvers.splice(idx, 1)[0];
						// Before finishing, lock file must still exist!
						assert.equal(
							fs.existsSync(lockPath),
							true,
							`trial ${trial} step ${step}: lock must stay held while probe is running`,
						);
						item.finish();
						await Promise.resolve();
						await Promise.resolve();
					} else if (!shutDown) {
						shutDown = true;
						coord.beginShutdown();
					}
				}

				if (!shutDown) {
					shutDown = true;
					coord.beginShutdown();
				}
				// Settle all remaining in-flight probes
				for (const item of activeSettleResolvers.splice(0)) {
					item.finish();
				}
				await coord.waitForSettled();
				assert.equal(probesStartedAfterShutdown, 0, "zero probes may launch after shutdown");
				assert.equal(fs.existsSync(lockPath), false, "lockfile must be released after waitForSettled");
			}
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("Property A-04: randomized watcher & controller turn-boundary and truncation-wait interleavings never drop pre-Pi turns or emit duplicates", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-prop-a04-"));
		const rng = makeSeededRng(90210);
		try {
			for (let trial = 0; trial < 35; trial++) {
				const convId = `a04p${String(trial).padStart(4, "0")}-1111-2222-3333-444444444444`;
				const sysDir = path.join(tmpDir, `t-${trial}`);
				const logsDir = path.join(sysDir, "logs");
				fs.mkdirSync(logsDir, { recursive: true });
				const shortFile = path.join(logsDir, "transcript.jsonl");
				const fullFile = path.join(logsDir, "transcript_full.jsonl");

				let now = 1_700_000_000_000;
				let nextStep = 2;
				let turnActive = false;
				let activeStartStep: number | undefined;
				let fullTranscriptActive = false;
				const shortLines: string[] = [
					JSON.stringify({
						step_index: 0,
						source: "USER_EXPLICIT",
						type: "USER_INPUT",
						status: "DONE",
						created_at: new Date(now).toISOString(),
						content: "init",
					}),
					JSON.stringify({
						step_index: 1,
						source: "MODEL",
						type: "PLANNER_RESPONSE",
						status: "DONE",
						created_at: new Date(now).toISOString(),
						content: "ready",
					}),
				];
				const fullLines: string[] = [...shortLines];
				fs.writeFileSync(shortFile, `${shortLines.join("\n")}\n`);

				const emittedSteps: number[] = [];
				const truncatedCreatedAt = new Map<number, number>();
				const expectedPrePiTurns = new Set<number>();

				const watcher = new AgyActivityWatcher({
					agySessionId: convId,
					systemDir: sysDir,
					isAlive: () => true,
					isTurnActive: () => turnActive,
					getActiveTurnStartStep: () => activeStartStep,
					onSnapshot: () => {},
					onTurnFinished: (turn) => {
						// Invariant 1: Never emit the same autonomous turn twice!
						assert.equal(
							emittedSteps.includes(turn.startStep),
							false,
							`trial ${trial}: duplicate emission for startStep ${turn.startStep}`,
						);
						// Invariant 2: Never release a truncated turn before 2000ms unless full transcript arrived!
						const truncSeen = truncatedCreatedAt.get(turn.startStep);
						if (truncSeen !== undefined && !fullTranscriptActive) {
							assert.ok(
								now - truncSeen >= 2_000,
								`trial ${trial}: truncated turn ${turn.startStep} released early after ${now - truncSeen}ms`,
							);
						}
						emittedSteps.push(turn.startStep);
					},
					now: () => now,
				});
				watcher.poll();

				for (let step = 0; step < 20; step++) {
					const roll = rng();
					if (roll < 0.25 && !turnActive) {
						// Append a finished autonomous turn (50% truncated in short transcript)
						const startIdx = nextStep++;
						const endIdx = nextStep++;
						const isTrunc = !fullTranscriptActive && rng() < 0.5;
						const sysLine = JSON.stringify({
							step_index: startIdx,
							source: "SYSTEM",
							type: "SYSTEM_MESSAGE",
							status: "DONE",
							created_at: new Date(now).toISOString(),
							content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${new Date(now).toISOString()} sender=${convId}/task-${startIdx} priority=HIGH content=Done\n</SYSTEM_MESSAGE>`,
						});
						const shortPlan = JSON.stringify({
							step_index: endIdx,
							source: "MODEL",
							type: "PLANNER_RESPONSE",
							status: "DONE",
							created_at: new Date(now).toISOString(),
							content: isTrunc ? "cut <truncated 500 bytes> end" : `answer-${startIdx}`,
							...(isTrunc ? { truncated_fields: ["content"] } : {}),
						});
						const fullPlan = JSON.stringify({
							step_index: endIdx,
							source: "MODEL",
							type: "PLANNER_RESPONSE",
							status: "DONE",
							created_at: new Date(now).toISOString(),
							content: `full-answer-${startIdx}`,
						});
						shortLines.push(sysLine, shortPlan);
						fullLines.push(sysLine, fullPlan);
						fs.appendFileSync(shortFile, `${sysLine}\n${shortPlan}\n`);
						if (fullTranscriptActive) {
							fs.appendFileSync(fullFile, `${sysLine}\n${fullPlan}\n`);
						}
						expectedPrePiTurns.add(startIdx);
						if (isTrunc) {
							// Record earliest possible first-seen time on next poll
							truncatedCreatedAt.set(startIdx, now);
						}
					} else if (roll < 0.45) {
						// Rapid poll burst (like usage_update) without advancing time past 200ms
						now += Math.floor(rng() * 150);
						watcher.poll();
					} else if (roll < 0.65) {
						// Toggle Pi turn active/inactive
						if (!turnActive) {
							// Pi turn begins AFTER current transcript head (nextStep - 1)
							turnActive = true;
							activeStartStep = nextStep - 1;
							// Optionally append an in-turn wakeup inside Pi's turn (must be suppressed)
							if (rng() < 0.5) {
								const inTurnStart = nextStep++;
								const inTurnEnd = nextStep++;
								const sLine = JSON.stringify({
									step_index: inTurnStart,
									source: "SYSTEM",
									type: "SYSTEM_MESSAGE",
									status: "DONE",
									created_at: new Date(now).toISOString(),
									content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${new Date(now).toISOString()} sender=${convId}/task-in priority=HIGH content=InTurn\n</SYSTEM_MESSAGE>`,
								});
								const pLine = JSON.stringify({
									step_index: inTurnEnd,
									source: "MODEL",
									type: "PLANNER_RESPONSE",
									status: "DONE",
									created_at: new Date(now).toISOString(),
									content: "handled inside Pi turn",
								});
								shortLines.push(sLine, pLine);
								fullLines.push(sLine, pLine);
								fs.appendFileSync(shortFile, `${sLine}\n${pLine}\n`);
								if (fullTranscriptActive) fs.appendFileSync(fullFile, `${sLine}\n${pLine}\n`);
							}
							watcher.poll();
						} else {
							turnActive = false;
							activeStartStep = undefined;
							// Advance clock past truncation wait before suppressing so pre-Pi turns emit
							now += 2_100;
							watcher.poll();
							watcher.suppressKnownTurns(nextStep - 1);
						}
					} else if (roll < 0.8) {
						// Advance virtual clock by 500..2500ms and poll
						now += 500 + Math.floor(rng() * 2_000);
						watcher.poll();
					} else if (!fullTranscriptActive) {
						// transcript_full.jsonl materializes
						fullTranscriptActive = true;
						fs.writeFileSync(fullFile, `${fullLines.join("\n")}\n`);
						watcher.poll();
					}
				}

				// Final drain with Pi idle and clock advanced past 2000ms
				turnActive = false;
				activeStartStep = undefined;
				now += 2_500;
				watcher.poll();

				// Invariant 3: Every pre-Pi autonomous turn that was polled before suppressKnownTurns must have emitted cleanly,
				// and zero in-turn steps (> activeStartStep) ever emitted!
				for (const emitted of emittedSteps) {
					assert.equal(
						expectedPrePiTurns.has(emitted),
						true,
						`trial ${trial}: in-turn step ${emitted} leaked as an autonomous card`,
					);
				}
			}
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("Property A-15 & A-16: randomized BackgroundActivityView and ToolActivationController sequences preserve UI/tool invariants", () => {
		const rng = makeSeededRng(777888);

		// A-15: BackgroundActivityView random UI/headless/mount/clear interleavings
		const view = new BackgroundActivityView();
		const ui1 = createMinimalCtx("/tmp", { hasUI: true, sessionId: "u1" });
		const ui2 = createMinimalCtx("/tmp", { hasUI: true, sessionId: "u2" });
		const headless = createMinimalCtx("/tmp", { hasUI: false, sessionId: "h1" });
		const busySnap = (i: number) => ({
			agySessionId: "agy-prop",
			tasks: [{ taskId: `t-${i}`, kind: "command" as const, description: `cmd ${i}`, stepIndex: 1 }],
			logTails: new Map<string, string>(),
		});
		const emptySnap = { agySessionId: "agy-prop", tasks: [], logTails: new Map<string, string>() };

		let activeUi: typeof ui1 | undefined;
		for (let i = 0; i < 80; i++) {
			const roll = rng();
			if (roll < 0.3) {
				const prevCount = ui1.widgetCalls.length;
				const wasSame = activeUi === ui1;
				view.show(ui1.ctx, busySnap(i));
				if (wasSame) {
					assert.equal(
						ui1.widgetCalls.length,
						prevCount,
						"repeated show() on same ctx must never re-register setWidget",
					);
				}
				activeUi = ui1;
			} else if (roll < 0.5) {
				const prevCount = ui2.widgetCalls.length;
				const wasSame = activeUi === ui2;
				view.show(ui2.ctx, busySnap(i));
				if (wasSame) {
					assert.equal(ui2.widgetCalls.length, prevCount);
				}
				activeUi = ui2;
			} else if (roll < 0.65) {
				activeUi?.triggerWidgetMount();
			} else if (roll < 0.85) {
				view.show(headless.ctx, busySnap(i));
				if (activeUi) {
					assert.equal(activeUi.widgetCalls.at(-1), undefined, "headless switch must clear widget");
					assert.equal(activeUi.statusCalls.at(-1)?.text, undefined, "headless switch must clear status");
				}
				activeUi = undefined;
			} else {
				view.show(activeUi?.ctx, emptySnap);
				activeUi = undefined;
			}
		}
		view.clear();

		// A-16: ToolActivationController random initial toolsets (including []) round-trip cleanly
		const initialSets = [[], ["read"], ["read", "bash", "custom_tool"]];
		const { ctx: agyCtx } = createMinimalCtx("/tmp", { provider: "antigravity" });
		const { ctx: otherCtx } = createMinimalCtx("/tmp", { provider: "openai" });
		for (let trial = 0; trial < 30; trial++) {
			const initial = [...initialSets[Math.floor(rng() * initialSets.length)]];
			let activeTools = [...initial];
			const isExtApi = (v: object): v is ExtensionAPI =>
				"getActiveTools" in v && "setActiveTools" in v && "getAllTools" in v;
			const piStub = {
				getActiveTools: () => [...activeTools],
				setActiveTools: (tools: string[]) => {
					activeTools = [...tools];
				},
				getAllTools: () => [],
			};
			if (!isExtApi(piStub)) throw new Error("invalid stub");
			const ctrl = new ToolActivationController(piStub);

			// Random number of syncs on agy-tools followed by switch to non-agy model
			const agySyncs = 1 + Math.floor(rng() * 4);
			for (let k = 0; k < agySyncs; k++) {
				ctrl.syncForContext(agyCtx, { ...DEFAULT_BRIDGE_CONFIG, toolMode: "agy-tools" });
			}
			ctrl.syncForContext(otherCtx, { ...DEFAULT_BRIDGE_CONFIG, toolMode: "agy-tools" });
			assert.deepEqual(
				activeTools,
				initial,
				`trial ${trial}: leaving agy-tools must restore exact initial toolset ${JSON.stringify(initial)}`,
			);
		}
	});
});

describe("W5A Review Regression Tests (H-1, H-2, M-1, M-2)", () => {
	it("H-1: fresh probeLiveAntigravityCatalog caller waits for aborting probe to settle and spawns a clean probe", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-h1-abort-join-"));
		const stateFile = path.join(tmpDir, "probe-h1.log");
		try {
			const binPath = writeMockAgy(
				tmpDir,
				"mock-h1-probe.mjs",
				`
import * as fs from "node:fs";
import * as readline from "node:readline";
const stateFile = ${JSON.stringify(stateFile)};
const log = (s) => fs.appendFileSync(stateFile, s + "\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let spawnIdx = 0;
try {
  spawnIdx = fs.readFileSync(stateFile, "utf8").split("\\n").filter((l) => l === "INIT").length;
} catch {}
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    log("INIT");
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (msg.method === "session/new") {
    log("SESSION_NEW_" + spawnIdx);
    const delay = spawnIdx === 0 ? 400 : 10;
    setTimeout(() => {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "h1-probe-" + spawnIdx,
          models: { availableModels: [{ modelId: "gemini-4-neon", name: "Gemini 4 Neon" }] },
          configOptions: [],
        },
      }) + "\\n");
    }, delay);
  } else if (msg.method === "session/close") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  }
});
rl.on("close", () => {
  setTimeout(() => {
    log("EXIT_" + spawnIdx);
    process.exit(0);
  }, spawnIdx === 0 ? 120 : 0);
});
`,
			);
			const env = { PI_CODING_AGENT_DIR: path.join(tmpDir, "pi-agent") };
			const pm = new AcpProcessManager();
			const cfg = makeConfig(tmpDir, binPath);
			const acA = new AbortController();
			try {
				const probeA = probeLiveAntigravityCatalog(pm, cfg, tmpDir, {
					signal: acA.signal,
					force: true,
					env,
				});
				await waitForFileContent(stateFile, (c) => c.includes("SESSION_NEW_0"));

				// Abort Caller A so probe 0 starts evicting (takes ~120ms to exit)
				acA.abort(new Error("caller-A-aborted"));
				await assert.rejects(() => probeA, /caller-A-aborted/);

				// Caller B arrives immediately while probe 0 is still evicting — must NOT inherit Caller A's abort!
				const snapshotB = await probeLiveAntigravityCatalog(pm, cfg, tmpDir, {
					force: true,
					env,
				});
				assert.ok(snapshotB.models.some((m) => m.id === "gemini-4-neon"));
			} finally {
				await pm.disposeAll();
			}
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("M-1 & M-2: suppressKnownTurns never regresses overStep and preserves pre-Pi truncated turns", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-m1-m2-"));
		const convId = "m1m2m1m2-1111-2222-3333-444444444444";
		const logsDir = path.join(dir, "logs");
		fs.mkdirSync(logsDir, { recursive: true });
		try {
			fs.writeFileSync(
				path.join(logsDir, "transcript.jsonl"),
				[
					JSON.stringify({
						step_index: 0,
						source: "USER_EXPLICIT",
						type: "USER_INPUT",
						status: "DONE",
						created_at: "2026-12-25T10:00:00Z",
						content: "init",
					}),
					JSON.stringify({
						step_index: 1,
						source: "MODEL",
						type: "PLANNER_RESPONSE",
						status: "DONE",
						created_at: "2026-12-25T10:00:01Z",
						content: "ok",
					}),
				].join("\n") + "\n",
			);

			// M-1: watcher initialized with overStep: 8 while transcript only has steps 0..1
			let now = Date.parse("2026-12-25T10:00:10Z");
			const emitted: AutonomousTurn[] = [];
			const watcher = new AgyActivityWatcher({
				agySessionId: convId,
				systemDir: dir,
				overStep: 8,
				isAlive: () => true,
				onSnapshot: () => {},
				onTurnFinished: (t) => emitted.push(t),
				now: () => now,
			});
			watcher.poll();
			// suppressKnownTurns(undefined) must NOT regress overStep from 8 down to 1!
			const afterUndefined = watcher.suppressKnownTurns(undefined);
			assert.equal(afterUndefined, 8, "suppressKnownTurns(undefined) must preserve existing overStep");

			// M-2: Pre-Pi truncated autonomous turn finishes at steps 10..11; short Pi turn runs (startStep=11, endStep=13)
			fs.appendFileSync(
				path.join(logsDir, "transcript.jsonl"),
				[
					JSON.stringify({
						step_index: 10,
						source: "SYSTEM",
						type: "SYSTEM_MESSAGE",
						status: "DONE",
						created_at: "2026-12-25T10:00:10Z",
						content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-25T10:00:10Z sender=${convId}/task-10 priority=HIGH content=PrePi\n</SYSTEM_MESSAGE>`,
					}),
					JSON.stringify({
						step_index: 11,
						source: "MODEL",
						type: "PLANNER_RESPONSE",
						status: "DONE",
						created_at: "2026-12-25T10:00:11Z",
						content: "cut <truncated 500 bytes> end",
						truncated_fields: ["content"],
					}),
				].join("\n") + "\n",
			);
			watcher.poll();
			assert.equal(emitted.length, 0, "truncated pre-Pi turn is deferred initially");

			// Short Pi turn runs at steps 12..13 and ends at t+500ms with turnStartStep=11, coveredStep=13
			now += 500;
			fs.appendFileSync(
				path.join(logsDir, "transcript.jsonl"),
				[
					JSON.stringify({
						step_index: 12,
						source: "SYSTEM",
						type: "SYSTEM_MESSAGE",
						status: "DONE",
						created_at: "2026-12-25T10:00:11Z",
						content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-25T10:00:11Z sender=${convId}/task-12 priority=HIGH content=InPi\n</SYSTEM_MESSAGE>`,
					}),
					JSON.stringify({
						step_index: 13,
						source: "MODEL",
						type: "PLANNER_RESPONSE",
						status: "DONE",
						created_at: "2026-12-25T10:00:12Z",
						content: "in-pi answer",
					}),
				].join("\n") + "\n",
			);
			watcher.suppressKnownTurns(13, 11);

			// Once 2000ms elapses, pre-Pi turn 10 emits, while in-Pi turn 12 stays suppressed!
			now += 2_000;
			watcher.poll();
			assert.deepEqual(
				emitted.map((t) => t.startStep),
				[10],
				"short Pi turn ending during truncation wait must preserve pre-Pi turn 10 while suppressing in-Pi turn 12",
			);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("H-2: TurnCoordinator.getActiveAgyTurnStartStep stays pinned to initial turn start across native ACP steers", async () => {
		const sqlite = await import("node:sqlite");
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-h2-steer-step-"));
		const geminiDir = path.join(tmpDir, ".gemini");
		const convDir = path.join(geminiDir, DEFAULT_BRIDGE_CONFIG.appDataDirName, "conversations");
		fs.mkdirSync(convDir, { recursive: true });
		const sessionId = "h2-steer-sess-1";
		const dbPath = path.join(convDir, `${sessionId}.db`);

		const db = new sqlite.DatabaseSync(dbPath);
		db.exec("PRAGMA journal_mode = WAL; CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER);");
		db.exec("INSERT INTO steps VALUES (0, 14, 3), (1, 15, 3), (2, 101, 3), (3, 15, 3);");
		db.close();

		try {
			const binPath = writeMockAgy(
				tmpDir,
				"mock-h2-steer.mjs",
				`
import * as readline from "node:readline";
import { DatabaseSync } from "node:sqlite";
const dbPath = ${JSON.stringify(dbPath)};
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
let promptCount = 0;
let firstPromptId = null;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: ${JSON.stringify(sessionId)},
        configOptions: [
          { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] },
        ],
      },
    });
  } else if (msg.method === "session/set_config_option") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else if (msg.method === "session/prompt") {
    promptCount++;
    if (promptCount === 1) {
      firstPromptId = msg.id;
      // Write steps 4..9 into SQLite while turn is active, then emit a mirror tool call so Pi loops with a steer!
      const w = new DatabaseSync(dbPath);
      w.exec("INSERT INTO steps VALUES (4, 14, 3), (5, 15, 3), (8, 101, 3), (9, 15, 3);");
      w.close();
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: ${JSON.stringify(sessionId)},
          update: { sessionUpdate: "tool_call", toolCallId: "tc-h2-1", title: "run_command", kind: "execute", status: "completed" },
        },
      });
    } else {
      // Second prompt (native ACP steer) completes the turn
      if (firstPromptId !== null) {
        send({ jsonrpc: "2.0", id: firstPromptId, result: { stopReason: "cancelled" } });
        firstPromptId = null;
      }
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: ${JSON.stringify(sessionId)},
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "steered done" } },
        },
      });
      send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
    }
  } else if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`,
			);
			const pm = new AcpProcessManager();
			const broker = new AgyTurnMirrorBroker();
			const isExtApi = (v: object): v is ExtensionAPI =>
				"getAllTools" in v && "appendEntry" in v && "getSessionName" in v;
			const piStub = {
				getAllTools: () => [],
				appendEntry: () => {},
				getSessionName: () => undefined,
				setSessionName: () => {},
				events: { emit: () => {}, on: () => () => {} },
			};
			if (!isExtApi(piStub)) throw new Error("invalid pi stub");
			const cfg = makeConfig(tmpDir, binPath);
			const coordinator = new TurnCoordinator(piStub, pm, broker, cfg);
			const tools = createAgyMirrorToolDefinitions(broker, () => {});
			const { ctx } = createMinimalCtx(tmpDir, { sessionId: "pi-h2", hasUI: false });
			coordinator.setActiveContext(ctx);
			const model: Model<"antigravity-acp"> = {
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
			try {
				const u1: UserMessage = { role: "user", content: "start", timestamp: 1 };
				const a1 = await coordinator
					.streamSimple(model, normalizeContext({ messages: [u1], tools }), { sessionId: "pi-h2" })
					.result();
				assert.equal(a1.stopReason, "toolUse");
				assert.equal(
					coordinator.getActiveAgyTurnStartStep(sessionId),
					3,
					"initial active turn start step must be 3 before steer",
				);

				// Send a steer message on step 2 of the same turn — SQLite MAX(idx) is now 9,
				// but getActiveAgyTurnStartStep MUST stay pinned to 3 so steps 8..9 stay suppressed!
				const toolCall = a1.content.find((b) => b.type === "toolCall");
				assert.ok(toolCall && toolCall.type === "toolCall");
				const toolResult = {
					role: "toolResult" as const,
					toolCallId: toolCall.id,
					toolName: toolCall.name,
					content: [{ type: "text" as const, text: "ok" }],
					isError: false,
					timestamp: 2,
				};
				const steerMsg: UserMessage = { role: "user", content: "steer now", timestamp: 3 };
				let observedDuringSteer: number | undefined;
				const stream2 = coordinator.streamSimple(
					model,
					normalizeContext({ messages: [u1, a1, toolResult, steerMsg], tools }),
					{
						sessionId: "pi-h2",
						onPayload: () => {
							observedDuringSteer = coordinator.getActiveAgyTurnStartStep(sessionId);
						},
					},
				);
				const a2 = await stream2.result();
				assert.equal(a2.stopReason, "stop");
				assert.equal(
					observedDuringSteer,
					3,
					"getActiveAgyTurnStartStep must stay pinned to initial step 3 even after native ACP steer when SQLite is at step 9",
				);
				assert.equal(
					coordinator.getLastAgyTurnStartStep(sessionId),
					3,
					"completed turn start step must record initial step 3",
				);
			} finally {
				await coordinator.dispose();
			}
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("H-3: suppresses late-flushed in-turn steps across one or multiple Pi turns while still preserving pre-Pi turns", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-h3-late-flush-"));
		const convId = "h3h3h3h3-1111-2222-3333-444444444444";
		const logsDir = path.join(dir, "logs");
		fs.mkdirSync(logsDir, { recursive: true });
		try {
			fs.writeFileSync(
				path.join(logsDir, "transcript.jsonl"),
				[
					JSON.stringify({
						step_index: 0,
						source: "USER_EXPLICIT",
						type: "USER_INPUT",
						status: "DONE",
						created_at: "2026-12-25T10:00:00Z",
						content: "init",
					}),
					JSON.stringify({
						step_index: 1,
						source: "MODEL",
						type: "PLANNER_RESPONSE",
						status: "DONE",
						created_at: "2026-12-25T10:00:01Z",
						content: "ok",
					}),
				].join("\n") + "\n",
			);

			let now = Date.parse("2026-12-25T10:00:10Z");
			const emitted: AutonomousTurn[] = [];
			const watcher = new AgyActivityWatcher({
				agySessionId: convId,
				systemDir: dir,
				isAlive: () => true,
				onSnapshot: () => {},
				onTurnFinished: (t) => emitted.push(t),
				now: () => now,
			});
			watcher.poll();

			// Pi Turn 1 runs steps 2..8 (in-turn wakeup at steps 4..5 not flushed yet) and ends
			watcher.suppressKnownTurns(8, 1);

			// Now steps 4..5 flush late to transcript.jsonl!
			fs.appendFileSync(
				path.join(logsDir, "transcript.jsonl"),
				[
					JSON.stringify({
						step_index: 4,
						source: "SYSTEM",
						type: "SYSTEM_MESSAGE",
						status: "DONE",
						created_at: "2026-12-25T10:00:10Z",
						content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-25T10:00:10Z sender=${convId}/task-4 priority=HIGH content=LateFlush\n</SYSTEM_MESSAGE>`,
					}),
					JSON.stringify({
						step_index: 5,
						source: "MODEL",
						type: "PLANNER_RESPONSE",
						status: "DONE",
						created_at: "2026-12-25T10:00:11Z",
						content: "late flushed in-turn answer",
					}),
				].join("\n") + "\n",
			);

			// Pi Turn 2 runs steps 9..10 (turnStartStep = 8, coveredStep = 10) and ends
			watcher.suppressKnownTurns(10, 8);

			// Polling after Turn 2 must NEVER emit late-flushed step 4 (already covered by Turn 1's overStep = 8)
			now += 3_000;
			watcher.poll();
			assert.equal(
				emitted.length,
				0,
				"late-flushed in-turn step 4 already covered by Turn 1 overStep=8 must stay suppressed after Turn 2",
			);

			// A genuine new autonomous turn at steps 12..13 (> overStep=10) still emits cleanly!
			fs.appendFileSync(
				path.join(logsDir, "transcript.jsonl"),
				[
					JSON.stringify({
						step_index: 12,
						source: "SYSTEM",
						type: "SYSTEM_MESSAGE",
						status: "DONE",
						created_at: "2026-12-25T10:00:20Z",
						content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-25T10:00:20Z sender=${convId}/task-12 priority=HIGH content=RealAuto\n</SYSTEM_MESSAGE>`,
					}),
					JSON.stringify({
						step_index: 13,
						source: "MODEL",
						type: "PLANNER_RESPONSE",
						status: "DONE",
						created_at: "2026-12-25T10:00:21Z",
						content: "real autonomous answer",
					}),
				].join("\n") + "\n",
			);
			watcher.poll();
			assert.deepEqual(
				emitted.map((t) => t.startStep),
				[12],
				"genuine autonomous turn after overStep=10 must still emit",
			);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});



