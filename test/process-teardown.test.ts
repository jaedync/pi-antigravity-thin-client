import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { AcpProcessManager } from "../src/acp/process-manager.ts";
import { DEFAULT_BRIDGE_CONFIG, type BridgeConfig } from "../src/config.ts";

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch {
		return false;
	}
	if (process.platform === "linux") {
		try {
			const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
			if (/^State:\s+Z\b/m.test(status)) {
				return false;
			}
		} catch {
			return false;
		}
	}
	return true;
}

async function waitForCondition(check: () => boolean, timeoutMs = 4_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (check()) return true;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	return check();
}

function killIgnoringEsrch(pid: number): void {
	try {
		process.kill(pid, "SIGKILL");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
			throw error;
		}
	}
}

function writeMockAgy(dir: string, filename: string, body: string): string {
	const binPath = path.join(dir, filename);
	fs.writeFileSync(binPath, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
	return binPath;
}

describe("Commit 1: POSIX process-group teardown and pool hygiene", () => {
	it("keeps processPerSession enabled by default", () => {
		assert.equal(DEFAULT_BRIDGE_CONFIG.processPerSession, true);
	});

	it("sends SIGTERM to the POSIX process group in dispose() even after graceful launcher exit", {
		skip: process.platform === "win32",
	}, async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-pg-dispose-"));
		const workerPidFile = path.join(tmpDir, "worker.pid");
		try {
			const binPath = writeMockAgy(
				tmpDir,
				"mock-agy-fast-exit.mjs",
				`
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as readline from "node:readline";

// Spawn a child in the SAME process group (detached: false) that outlives the launcher unless signaled.
const worker = spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000);"], {
  stdio: "ignore",
});
fs.writeFileSync(${JSON.stringify(workerPidFile)}, String(worker.pid), "utf8");

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  }
});
rl.on("close", () => {
  // Front launcher exits immediately with code 0 without killing its worker child.
  process.exit(0);
});
`,
			);

			const config: BridgeConfig = {
				...DEFAULT_BRIDGE_CONFIG,
				agyBin: binPath,
				geminiDir: path.join(tmpDir, ".gemini"),
			};
			const pm = new AcpProcessManager();
			const conn = await pm.acquire(config);

			assert.equal(
				await waitForCondition(() => fs.existsSync(workerPidFile)),
				true,
				"mock worker pid file should exist",
			);
			const workerPid = Number(fs.readFileSync(workerPidFile, "utf8").trim());
			assert.ok(workerPid > 0 && isPidAlive(workerPid), "worker child should be alive before dispose");

			await conn.dispose();

			assert.equal(
				await waitForCondition(() => !isPidAlive(workerPid), 3_000),
				true,
				"worker child in the process group must exit after dispose() even on graceful launcher exit",
			);
		} finally {
			if (fs.existsSync(workerPidFile)) {
				const pid = Number(fs.readFileSync(workerPidFile, "utf8").trim());
				if (pid > 0) {
					killIgnoringEsrch(pid);
				}
			}
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("cleans up live POSIX process groups synchronously via process exit hook", {
		skip: process.platform === "win32",
	}, async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-exit-hook-"));
		const workerPidFile = path.join(tmpDir, "worker.pid");
		try {
			const binPath = writeMockAgy(
				tmpDir,
				"mock-agy-stay-alive.mjs",
				`
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as readline from "node:readline";

const worker = spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000);"], {
  stdio: "ignore",
});
fs.writeFileSync(${JSON.stringify(workerPidFile)}, String(worker.pid), "utf8");

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  }
});
`,
			);
			const runnerPath = path.join(tmpDir, "runner.mts");
			const pmModuleUrl = new URL("../src/acp/process-manager.ts", import.meta.url).href;
			const cfgModuleUrl = new URL("../src/config.ts", import.meta.url).href;
			fs.writeFileSync(
				runnerPath,
				`
import { AcpProcessManager } from ${JSON.stringify(pmModuleUrl)};
import { DEFAULT_BRIDGE_CONFIG } from ${JSON.stringify(cfgModuleUrl)};

const pm = new AcpProcessManager();
await pm.acquire({
  ...DEFAULT_BRIDGE_CONFIG,
  agyBin: ${JSON.stringify(binPath)},
  geminiDir: ${JSON.stringify(path.join(tmpDir, ".gemini"))},
});
// Exit abruptly without calling pm.disposeAll()
process.exit(0);
`,
				"utf8",
			);

			const res = spawnSync(process.execPath, ["--experimental-strip-types", runnerPath], {
				encoding: "utf8",
				timeout: 10_000,
			});
			assert.equal(res.status, 0, res.stderr);
			assert.equal(fs.existsSync(workerPidFile), true, "worker pid file must be written");
			const workerPid = Number(fs.readFileSync(workerPidFile, "utf8").trim());
			assert.ok(workerPid > 0);

			assert.equal(
				await waitForCondition(() => !isPidAlive(workerPid), 3_000),
				true,
				"synchronous exit hook must terminate detached agy process group on process.exit()",
			);
		} finally {
			if (fs.existsSync(workerPidFile)) {
				const pid = Number(fs.readFileSync(workerPidFile, "utf8").trim());
				if (pid > 0) {
					killIgnoringEsrch(pid);
				}
			}
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("evicts a wedged connection when session/close times out and skips redundant stdin grace wait", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-close-timeout-"));
		const eventLog = path.join(tmpDir, "events.log");
		try {
			const binPath = writeMockAgy(
				tmpDir,
				"mock-agy-wedged-close.mjs",
				`
import * as fs from "node:fs";
import * as readline from "node:readline";
const eventLog = ${JSON.stringify(eventLog)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
process.stdin.on("end", () => {
  fs.appendFileSync(eventLog, "stdin-end\\n");
});
process.on("SIGTERM", () => {
  fs.appendFileSync(eventLog, "SIGTERM\\n");
  process.exit(0);
});
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  } else if (msg.method === "session/new") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1" } }) + "\\n");
  }
  // Intentionally ignore session/close and stdin EOF to simulate a wedged launcher
});
setInterval(() => {}, 60_000);
`,
			);
			const config: BridgeConfig = {
				...DEFAULT_BRIDGE_CONFIG,
				agyBin: binPath,
				geminiDir: path.join(tmpDir, ".gemini"),
			};
			const pm = new AcpProcessManager({ sessionCloseTimeoutMs: 80 });
			const conn = await pm.acquire(config);
			conn.trackSession("sess-1");

			const closed = await conn.closeSessionSafe("sess-1");
			assert.equal(closed, false, "timed-out session/close should return false");

			// Connection should be evicted automatically from the pool on close timeout.
			assert.equal(
				await waitForCondition(() => !pm.hasLiveProcesses, 2_000),
				true,
				"wedged connection should be evicted from pool after session/close timeout",
			);
			if (process.platform !== "win32") {
				assert.equal(
					await waitForCondition(() => fs.existsSync(eventLog), 1_000),
					true,
					"wedged process should record force-kill signal",
				);
				const events = fs.readFileSync(eventLog, "utf8").trim().split("\n");
				assert.equal(
					events[0],
					"SIGTERM",
					`eviction should force-kill directly without stdin grace wait (events: ${events.join(",")})`,
				);
			}
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("expires orphaned session/new RPCs and auto-prunes dead connections from pool", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-orphan-prune-"));
		try {
			const binPath = writeMockAgy(
				tmpDir,
				"mock-agy-orphan.mjs",
				`
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
  }
  // Ignore session/new so it times out
});
`,
			);
			const config: BridgeConfig = {
				...DEFAULT_BRIDGE_CONFIG,
				agyBin: binPath,
				geminiDir: path.join(tmpDir, ".gemini"),
			};
			const pm = new AcpProcessManager({ orphanedRpcTtlMs: 80 });
			const conn = await pm.acquire(config);
			try {
				await assert.rejects(() => conn.request("session/new", {}, { timeoutMs: 30 }));
				assert.equal(conn.hasOpenWork, true, "orphaned session/new holds hasOpenWork briefly");

				assert.equal(
					await waitForCondition(() => !conn.hasOpenWork, 1_000),
					true,
					"orphaned session/new should expire after TTL so idle-release is not blocked forever",
				);

				const released = await pm.releaseIdle(() => false, 0, Date.now() + 1_000);
				assert.equal(released, 1, "idle release should now reclaim the connection");
				assert.equal(pm.hasLiveProcesses, false);
			} finally {
				await pm.disposeAll();
			}

			const shared = await pm.acquire(config);
			const others = assert.rejects(shared.request("session/new", {}, { timeoutMs: 100 }));
			await pm.retire(shared);
			assert.equal(shared.isAlive, true, "another session still opens on it");
			assert.equal(pm.hasPooledConnection(config), false, "no new session gets it");
			assert.equal(pm.hasLiveProcesses, true, "the idle check must go on");
			await others;
			assert.equal(await waitForCondition(() => !shared.hasOpenWork, 1_000), true);
			assert.equal(await pm.releaseIdle(() => false, 0, Date.now() + 1_000), 1);
			assert.deepEqual([shared.isAlive, pm.hasLiveProcesses], [false, false]);

			// Verify dead connection auto-prunes from pool when child dies abruptly
			const conn2 = await pm.acquire(config);
			assert.equal(pm.hasLiveProcesses, true);
			const pid = conn2.pid;
			assert.ok(pid && pid > 0);
			process.kill(pid, "SIGKILL");
			assert.equal(
				await waitForCondition(() => !pm.hasLiveProcesses, 2_000),
				true,
				"dead connection must auto-prune so hasLiveProcesses becomes false",
			);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("disposes an initializing connection when all waiters abort before initialize finishes", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-abort-init-"));
		try {
			const binPath = writeMockAgy(
				tmpDir,
				"mock-agy-slow-init.mjs",
				`
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
    }, 120);
  }
});
`,
			);
			const config: BridgeConfig = {
				...DEFAULT_BRIDGE_CONFIG,
				agyBin: binPath,
				geminiDir: path.join(tmpDir, ".gemini"),
			};
			const pm = new AcpProcessManager();
			const ac = new AbortController();
			const acquirePromise = pm.acquire(config, undefined, ac.signal);
			setTimeout(() => ac.abort(new Error("cancelled")), 20);
			await assert.rejects(() => acquirePromise);

			assert.equal(
				await waitForCondition(() => !pm.hasLiveProcesses, 2_000),
				true,
				"aborted cold-start connection must not be left in pool",
			);
			await pm.disposeAll();
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("does not let a pre-disposeAll() waiter abort a new acquire() in the next epoch (H1 regression)", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-epoch-waiters-"));
		const initMarker = path.join(tmpDir, "init-started");
		try {
			const binPath = writeMockAgy(
				tmpDir,
				"mock-agy-epoch.mjs",
				`
import * as fs from "node:fs";
import * as readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    fs.writeFileSync(${JSON.stringify(initMarker)}, "1", "utf8");
    setTimeout(() => {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
    }, 80);
  }
});
`,
			);
			const config: BridgeConfig = {
				...DEFAULT_BRIDGE_CONFIG,
				agyBin: binPath,
				geminiDir: path.join(tmpDir, ".gemini"),
			};
			const pm = new AcpProcessManager();
			const firstAcquire = pm.acquire(config);
			assert.equal(
				await waitForCondition(() => fs.existsSync(initMarker), 2_000),
				true,
				"first acquire should reach initialize before disposeAll",
			);
			const disposePromise = pm.disposeAll();
			const secondAcquire = pm.acquire(config);

			await assert.rejects(() => firstAcquire);
			await disposePromise;
			const secondConn = await secondAcquire;
			assert.equal(secondConn.isAlive, true, "second epoch acquire must succeed");
			await pm.disposeAll();
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});
