import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	AcpClientConnection,
	AcpProcessManager,
	resolveProcessProfileForConfig,
} from "../src/acp/process-manager.ts";
import {
	probeLiveAntigravityCatalog,
	type ProbeCatalogOptions,
} from "../src/catalog/model-discovery.ts";
import {
	resolveCatalogProbeLockPath,
	tryAcquireCatalogProbeLock,
} from "../src/catalog/probe-lock.ts";
import { DEFAULT_BRIDGE_CONFIG, type BridgeConfig } from "../src/config.ts";
import antigravityBridgeExtension from "../src/index.ts";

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
		try {
			const binPath = writeMockAgy(
				tmpDir,
				"mock-a02-slow-dispose.mjs",
				`
import * as fs from "node:fs";
import * as readline from "node:readline";
const counterFile = ${JSON.stringify(counterFile)};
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
				await new Promise((r) => setTimeout(r, 80));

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

	it("does not launch a background catalog probe when session_shutdown runs during session_start invalidatePrevious", async () => {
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

			// Allow any rogue detached probe a brief chance to spawn
			await new Promise((r) => setTimeout(r, 80));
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
