/**
 * Read-only sessions (src/acp/confinement.ts): another extension confines the agy
 * process of one Pi session. The mock agy tells which confinement started it
 * (the variable CONFINED, set by the command that the test puts before it).
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { normalizeContext, type Message, type Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	agyNeeds,
	CONFINEMENT_KEY,
	confinementRegistry,
	joinConfinement,
	type AgyNeeds,
	type Confinement,
} from "../src/acp/confinement.ts";
import { AcpProcessManager } from "../src/acp/process-manager.ts";
import { DEFAULT_BRIDGE_CONFIG, type BridgeConfig } from "../src/config.ts";
import { TurnCoordinator } from "../src/session/turn-coordinator.ts";
import { AgyTurnMirrorBroker, createAgyMirrorToolDefinitions } from "../src/tools/agy-mirror-tools.ts";

const posix = { skip: process.platform === "win32" && "confinement needs Linux" };

const MODEL: Model<"antigravity-acp"> = {
	id: "gemini-4-neon",
	name: "Gemini 4 Neon",
	api: "antigravity-acp",
	provider: "antigravity",
	baseUrl: "acp://antigravity-cli",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 512_000,
	maxTokens: 65_536,
};

/** Answers each prompt with the confinement, the process and the folder that served it. */
const MOCK_AGY = `#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import { DatabaseSync } from "node:sqlite";
const conversations = path.join(process.argv[process.argv.indexOf("--gemini-dir") + 1], "antigravity-cli", "conversations");
const cwds = new Map();
function saveConversation(sessionId) {
  fs.mkdirSync(conversations, { recursive: true });
  const db = new DatabaseSync(path.join(conversations, sessionId + ".db"));
  db.exec(\`
    CREATE TABLE trajectory_meta (trajectory_id text PRIMARY KEY, cascade_id text, trajectory_type integer, source integer);
    CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, step_payload blob);
    CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob, size integer NOT NULL DEFAULT 0);
    CREATE TABLE executor_metadata (idx integer PRIMARY KEY, data blob);
    CREATE TABLE parent_references (idx integer PRIMARY KEY, data blob);
    CREATE TABLE trajectory_metadata_blob (id text PRIMARY KEY DEFAULT "main", data blob);
    INSERT INTO steps VALUES (0, 14, 3, NULL);
  \`);
  db.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(Buffer.from("mock:" + sessionId));
  db.close();
}
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    setTimeout(() => send({ id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, close: {} } } } }), Number(process.env.MOCK_INIT_MS ?? 0));
  } else if (method === "session/new") {
    const sessionId = "mock-" + process.pid + "-" + (cwds.size + 1);
    cwds.set(sessionId, params.cwd);
    saveConversation(sessionId);
    send({ id, result: { sessionId, models: { availableModels: [] }, configOptions: [] } });
  } else if (method === "session/resume") {
    cwds.set(params.sessionId, params.cwd);
    send({ id, result: { sessionId: params.sessionId, models: { availableModels: [] }, configOptions: [] } });
  } else if (method === "session/prompt") {
    const text = JSON.stringify({ confined: process.env.CONFINED ?? "", pid: process.pid, agySession: params.sessionId, cwd: cwds.get(params.sessionId), args: process.argv.slice(2), token: process.env.SOME_TOKEN ?? "" });
    send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
    send({ id, result: { stopReason: "end_turn" } });
  } else send({ id, result: {} });
});
rl.on("close", () => process.exit(0));
`;

interface Served {
	confined: string;
	pid: number;
	agySession: string;
	cwd: string;
	args: string[];
	token: string;
}

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return !/^State:\s+Z\b/m.test(fs.readFileSync(`/proc/${pid}/status`, "utf8"));
	} catch {
		return false;
	}
}

let made = 0;
/** What pi-extras registers for a session, without a sandbox: the variable shows that it was used. */
function confinementOf(cwd: string, wrap?: Confinement["wrap"]): Confinement {
	const id = `confinement-${++made}`;
	return { id, cwd, wrap: wrap ?? ((_needs, env) => ({ prefix: ["/usr/bin/env", `CONFINED=${id}`], env })) };
}

async function withCoordinator(
	run: (h: {
		dir: string;
		processes: AcpProcessManager;
		coordinator: TurnCoordinator;
		config: BridgeConfig;
		prompt(sessionId: string, text?: string): Promise<Served>;
		forget(sessionId: string): void;
	}) => Promise<void>,
): Promise<void> {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-confined-")));
	const agyBin = path.join(dir, "mock-agy.mjs");
	fs.writeFileSync(agyBin, MOCK_AGY, { mode: 0o755 });
	const config: BridgeConfig = { ...DEFAULT_BRIDGE_CONFIG, agyBin, geminiDir: path.join(dir, ".gemini") };
	const processes = new AcpProcessManager();
	const broker = new AgyTurnMirrorBroker();
	const pi = { appendEntry() {}, getSessionName: () => undefined, setSessionName() {} } as unknown as ExtensionAPI;
	const coordinator = new TurnCoordinator(pi, processes, broker, config);
	coordinator.setActiveContext({
		hasUI: false,
		cwd: dir,
		isProjectTrusted: () => true,
		ui: { setStatus() {}, notify() {} },
	} as unknown as ExtensionContext);
	const tools = createAgyMirrorToolDefinitions(broker).map(({ name, description, parameters }) => ({ name, description, parameters }));
	const histories = new Map<string, Message[]>();
	const registry = confinementRegistry();
	const before = new Set(registry.sessions.keys());
	try {
		await run({
			dir,
			processes,
			coordinator,
			config,
			async prompt(sessionId, text = "Go") {
				const messages: Message[] = [
					...(histories.get(sessionId) ?? []),
					{ role: "user", content: text, timestamp: Date.now() },
				];
				const stream = coordinator.streamSimple(MODEL, normalizeContext({ messages, tools }), { sessionId });
				const answer = await stream.result();
				if (answer.stopReason === "error") throw new Error(answer.errorMessage);
				histories.set(sessionId, [...messages, answer]);
				const reply = answer.content.find((part) => part.type === "text");
				assert.ok(reply?.type === "text", JSON.stringify(answer));
				return JSON.parse(reply.text) as Served;
			},
			forget: (sessionId) => void histories.delete(sessionId),
		});
	} finally {
		await coordinator.dispose();
		for (const key of registry.sessions.keys()) if (!before.has(key)) registry.sessions.delete(key);
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

describe("sessions that another extension confines", posix, () => {
	it("keeps the registry under the name that pi-extras reads", () => {
		assert.equal(CONFINEMENT_KEY, Symbol.for("pi-antigravity-thin-client.confinement.v1"));
		const registry = confinementRegistry();
		assert.equal(Reflect.get(globalThis, CONFINEMENT_KEY), registry);
	});

	it("runs a confined session in its own process, in its folder, without agy's MCP servers", async () => {
		await withCoordinator(async ({ dir, prompt }) => {
			const work = path.join(dir, "work");
			fs.mkdirSync(work);
			const child = confinementOf(work);
			confinementRegistry().sessions.set("child", child);
			const main = await prompt("main");
			const confined = await prompt("child");
			const again = await prompt("child", "Go on");
			assert.equal(main.confined, "");
			assert.equal(main.cwd, dir);
			assert.equal(confined.confined, child.id);
			assert.equal(confined.cwd, work);
			assert.notEqual(confined.pid, main.pid);
			assert.equal(again.pid, confined.pid, "its next prompt uses the same process");
			assert.equal(again.agySession, confined.agySession);
			const agent = confined.args[confined.args.indexOf("--agent") + 1];
			assert.match(
				fs.readFileSync(path.join(dir, ".gemini", "config", "agents", agent, "agent.md"), "utf8"),
				/^inheritMcp: false$/m,
			);
			assert.ok(!main.args.includes("--agent"), "main keeps its MCP servers");
		});
	});

	it("starts agy with the environment that the confinement gives", async () => {
		await withCoordinator(async ({ dir, prompt }) => {
			process.env.SOME_TOKEN = "canary";
			try {
				confinementRegistry().sessions.set(
					"child",
					confinementOf(dir, (_needs, env) => ({ prefix: ["/usr/bin/env", "CONFINED=yes"], env: { ...env, SOME_TOKEN: undefined } })),
				);
				assert.equal((await prompt("main")).token, "canary");
				assert.deepEqual(await prompt("child").then(({ confined, token }) => [confined, token]), ["yes", ""]);
			} finally {
				delete process.env.SOME_TOKEN;
			}
		});
	});

	it("starts no process when the confinement refuses", async () => {
		await withCoordinator(async ({ dir, processes, prompt }) => {
			confinementRegistry().sessions.set(
				"child",
				confinementOf(dir, () => {
					throw new Error("No sandbox runs here.");
				}),
			);
			await assert.rejects(prompt("child"), /No sandbox runs here\./);
			assert.equal(processes.hasLiveProcesses, false);
		});
	});

	it("moves a session that was open before it was confined to a confined process", async () => {
		await withCoordinator(async ({ dir, prompt, forget }) => {
			const main = await prompt("main");
			const open = await prompt("child");
			assert.equal(open.pid, main.pid, "sessions without a confinement share a process");
			const child = confinementOf(dir);
			confinementRegistry().sessions.set("child", child);
			await assert.rejects(prompt("child", "Go on"), /refusing to replay/, "its open conversation does not go on unconfined");
			forget("child");
			const confined = await prompt("child");
			assert.equal(confined.confined, child.id);
			assert.equal((await prompt("main", "Go on")).pid, main.pid, "main's process stays");
		});
	});

	it("ends the process when the confinement ends, also one that still starts", async () => {
		await withCoordinator(async ({ dir, processes, coordinator, prompt }) => {
			const release = (id: string) => coordinator.releaseConfinement(id);
			const child = confinementOf(dir);
			confinementRegistry().sessions.set("child", child);
			const { pid, agySession } = await prompt("child");
			const main = await prompt("main");
			await release(child.id);
			assert.equal(isPidAlive(pid), false);
			assert.equal(isPidAlive(main.pid), true);

			const relaunched = confinementOf(dir);
			confinementRegistry().sessions.set("child", relaunched);
			const resumed = await prompt("child", "One more question");
			assert.equal(resumed.agySession, agySession, "its next launch goes on in the same conversation");
			assert.equal(resumed.confined, relaunched.id);

			process.env.MOCK_INIT_MS = "2000";
			try {
				let starts = 0;
				const ended = new Error("This subagent has ended.");
				const late = confinementOf(dir, (_needs, env) => {
					if (starts++ > 0) throw ended;
					return { prefix: ["/usr/bin/env", "CONFINED=late"], env };
				});
				confinementRegistry().sessions.set("late", late);
				const asked = assert.rejects(prompt("late"));
				while (starts === 0) await new Promise((resolve) => setTimeout(resolve, 5));
				await release(late.id);
				await asked;
				assert.ok(processes.hasLiveProcesses, "main's process stays");
				assert.ok(starts <= 2);
			} finally {
				delete process.env.MOCK_INIT_MS;
			}
		});
	});

	it("tells what agy needs: its own folders, its history, its sign-in and its program", () => {
		const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-needs-")));
		try {
			const gemini = path.join(home, "real-gemini");
			fs.mkdirSync(path.join(home, ".config", "antigravity"), { recursive: true });
			fs.mkdirSync(gemini);
			fs.symlinkSync(gemini, path.join(home, ".gemini"));
			fs.mkdirSync(path.join(home, "bin"));
			fs.writeFileSync(path.join(home, "agy-1.5"), "");
			fs.symlinkSync(path.join(home, "agy-1.5"), path.join(home, "bin", "agy"));
			const needs: AgyNeeds = agyNeeds(
				{ geminiDir: path.join(home, ".gemini"), appDataDirName: "antigravity-cli", mountedPluginPaths: [] },
				path.join(home, "bin", "agy"),
				{ HOME: home },
			);
			const app = path.join(gemini, "antigravity-cli");
			assert.deepEqual(needs.scratch, [gemini, path.join(home, ".config", "antigravity")], "real paths, and only folders that exist");
			assert.deepEqual(needs.kept, ["conversations", "brain", "annotations"].map((name) => path.join(app, name)));
			for (const folder of needs.kept) assert.ok(fs.statSync(folder).isDirectory(), "made, since a folder must exist to be kept");
			assert.deepEqual(needs.logins, [path.join(app, "antigravity-oauth-token"), path.join(home, ".config", "antigravity")]);
			assert.ok(needs.read.includes(path.join(home, "agy-1.5")) && needs.read.includes(path.join(home, "bin", "agy")));
		} finally {
			fs.rmSync(home, { recursive: true, force: true });
		}
	});

	it("is known to other extensions from its start to its shutdown", async () => {
		const { clients } = confinementRegistry();
		const before = clients.size;
		const released: string[] = [];
		const leave = joinConfinement(async (id) => void released.push(id));
		assert.equal(clients.size, before + 1);
		await Promise.all([...clients].map((client) => client.release("one")));
		assert.deepEqual(released, ["one"]);
		leave();
		assert.equal(clients.size, before);
	});
});

/** A repeatable random source, so that a failure names the seed that makes it again. */
function randomFrom(seed: number): (below: number) => number {
	let state = seed;
	return (below) => {
		state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
		return (state >>> 8) % below;
	};
}

describe("any order of starts, prompts, confinements and ends", posix, () => {
	for (const seed of [1, 2, 5]) {
		it(`never lets a confined session share a process with another one (seed ${seed})`, async () => {
			await withCoordinator(async ({ dir, coordinator, prompt, forget }) => {
				const next = randomFrom(seed);
				const { sessions } = confinementRegistry();
				const names = ["a", "b", "c"].map((name) => `${name}-${seed}`);
				const usersOf = new Map<number, Set<string>>();
				const steps: string[] = [];
				const check = (name: string, served: Served) => {
					const now = sessions.get(name)?.id ?? "";
					assert.equal(served.confined, now, steps.join(", "));
					const users = usersOf.get(served.pid) ?? new Set();
					usersOf.set(served.pid, users.add(`${name}/${now}`));
					if (now) assert.equal(users.size, 1, `a shared process: ${[...users]}; ${steps.join(", ")}`);
				};
				for (let step = 0; step < 14; step++) {
					const name = names[next(names.length)];
					const action = ["prompt", "prompt", "together", "confine", "end", "close"][next(6)];
					steps.push(`${action} ${name}`);
					if (action === "prompt") check(name, await prompt(name));
					else if (action === "together") {
						const served = await Promise.all(names.map((each) => prompt(each)));
						served.forEach((each, index) => check(names[index], each));
					} else if (action === "confine") {
						// As pi-extras does when it launches a subagent again: a new confinement for the same session.
						const { id } = sessions.get(name) ?? {};
						if (id === undefined) forget(name);
						else await coordinator.releaseConfinement(id);
						sessions.set(name, confinementOf(dir));
					} else if (action === "end") {
						const { id } = sessions.get(name) ?? {};
						if (id === undefined) continue;
						await coordinator.releaseConfinement(id);
						for (const [pid, users] of usersOf) if (users.has(`${name}/${id}`)) assert.equal(isPidAlive(pid), false, steps.join(", "));
					} else {
						await coordinator.invalidatePiSession(name);
						forget(name);
					}
				}
			});
		});
	}
});
