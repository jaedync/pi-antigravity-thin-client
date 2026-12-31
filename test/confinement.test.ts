/**
 * Subagent sessions (src/acp/confinement.ts): another extension gives the agy process
 * of one Pi session its folder, and its sandbox when it has one. The mock agy tells which confinement started it
 * (the variable CONFINED, set by the command that the test puts before it).
 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { normalizeContext, type AssistantMessage, type Message, type Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	agyNeeds,
	CONFINEMENT_KEY,
	confinementRegistry,
	CUT_OFF_ERROR,
	joinConfinement,
	type AgyNeeds,
	type Confinement,
} from "../src/acp/confinement.ts";
import { promptStep } from "./agy-prompt-step.ts";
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

/**
 * Answers each prompt with the confinement, the process and the folder that served it. "HOLD" is a turn that
 * does not end, "TOOL" one that runs a tool first, and "UNREAD" a message that agy has but did not record, "REJECT" one that it refuses, "LATE" one that it records after its error, "LAG" one after its reply; the file
 * `held` tells that agy has it. The model "slow" is never set. `recorded` has a line for each message that agy recorded.
 */
const MOCK_AGY = `#!/usr/bin/env node
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { promptStep } from ${JSON.stringify(new URL("./agy-prompt-step.ts", import.meta.url).href)};
const conversations = path.join(process.argv[process.argv.indexOf("--gemini-dir") + 1], "antigravity-cli", "conversations");
const cwds = new Map();
let toolCalls = 0;
const open = [];
const holdOn = (id) => {
  open.push(id);
  fs.writeFileSync(path.join(conversations, "held"), "");
};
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
  const cancelHeld = () => { for (const held of open.splice(0)) send({ id: held, result: { stopReason: "cancelled" } }); };
  if (method === "session/cancel") cancelHeld();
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
  } else if (method === "session/set_config_option" && /slow/.test(params.value)) {
    holdOn(id);
  } else if (method === "session/close") {
    cancelHeld();
    send({ id, result: {} });
  } else if (method === "session/prompt") {
    const asked = params.prompt.map((block) => block.text).join("|");
    const newest = params.prompt.at(-1).text;
    if (newest.includes("UNREAD")) return holdOn(id);
    const quota = () => send({ id, error: { code: -32603, message: "429 quota exhausted" } });
    if (newest.includes("REJECT")) return quota();
    const record = () => {
      const db = new DatabaseSync(path.join(conversations, params.sessionId + ".db"));
      // The client can read at this moment.
      db.exec("PRAGMA busy_timeout = 2000");
      db.prepare("INSERT INTO steps SELECT MAX(idx) + 1, 14, 3, ? FROM steps").run(promptStep(...params.prompt.map((block) => block.text)));
      db.close();
      fs.appendFileSync(path.join(conversations, "recorded"), asked + "\\n");
    };
    if (/LATE|LAG/.test(newest)) setTimeout(record, 100);
    else record();
    if (newest.includes("LATE")) return quota();
    if (newest.includes("DIE")) process.exit(1);
    if (newest.includes("QUOTA")) return quota();
    const hold = /HOLD|TOOL/.test(newest);
    if (newest.includes("TOOL")) {
      const tool = { toolCallId: "tool-" + process.pid + "-" + ++toolCalls, name: "run_command", title: "true", kind: "execute", rawInput: { CommandLine: "true" } };
      send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "tool_call", status: "in_progress", ...tool } } });
      setTimeout(() => send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "tool_call_update", status: "completed", ...tool } } }), 20);
    }
    if (hold) return holdOn(id);
    const text = JSON.stringify({ asked, confined: process.env.CONFINED ?? "", pid: process.pid, agySession: params.sessionId, cwd: cwds.get(params.sessionId), startedIn: process.cwd(), args: process.argv.slice(2), token: process.env.SOME_TOKEN ?? "" });
    send({ method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
    send({ id, result: { stopReason: "end_turn" } });
  } else send({ id, result: {} });
});
rl.on("close", () => process.exit(0));
`;

interface Served {
	/** All that agy got for this prompt. */
	asked: string;
	confined: string;
	pid: number;
	agySession: string;
	/** The folder of the session, then that of the process. */
	cwd: string;
	startedIn: string;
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
function confinementOf(cwd: string, wrap?: Confinement["wrap"], readOnly = true): Confinement {
	const id = `confinement-${++made}`;
	return { id, cwd, readOnly, wrap: wrap ?? ((_needs, env) => ({ prefix: ["/usr/bin/env", `CONFINED=${id}`], env })) };
}

async function withCoordinator(
	run: (h: {
		dir: string;
		processes: AcpProcessManager;
		coordinator: TurnCoordinator;
		config: BridgeConfig;
		prompt(sessionId: string, text?: string): Promise<Served>;
		/** The same, as Pi's message: also for a turn that fails or stops for a tool. */
		ask(sessionId: string, text: string, model?: string, signal?: AbortSignal): Promise<AssistantMessage>;
		/** A turn that stops for a tool, and the tool's result. */
		runTool(sessionId: string, text?: string): Promise<AssistantMessage>;
		/** Waits until agy has a message that it does not answer. */
		held(): Promise<void>;
		/** The messages that agy recorded. */
		recorded(): string[];
		/** As Pi's /reload: this copy of the extension ends and the next one takes its place. */
		reload(): Promise<void>;
		/** Pi is killed, and the next one starts: nothing in memory is left. */
		kill(): void;
		/** The copy that runs now. */
		now(): TurnCoordinator;
		forget(sessionId: string): void;
		/** An extension changes what the requests show from now on. */
		edit(sessionId: string, change: (messages: Message[]) => Message[]): void;
		/** What went into main's Pi session, and how often its branch was read. */
		main: { entries: { type: "custom"; customType: string; data: { agySessionId: string } }[]; reads: number };
	}) => Promise<void>,
	toolMode: BridgeConfig["toolMode"] = DEFAULT_BRIDGE_CONFIG.toolMode,
): Promise<void> {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-confined-")));
	const agyBin = path.join(dir, "mock-agy.mjs");
	const { PI_CODING_AGENT_DIR: agentDir } = process.env;
	process.env.PI_CODING_AGENT_DIR = path.join(dir, "agent");
	fs.writeFileSync(agyBin, MOCK_AGY, { mode: 0o755 });
	const config: BridgeConfig = { ...DEFAULT_BRIDGE_CONFIG, toolMode, agyBin, geminiDir: path.join(dir, ".gemini") };
	const processes = new AcpProcessManager();
	const broker = new AgyTurnMirrorBroker();
	const main = { entries: [] as { type: "custom"; customType: string; data: { agySessionId: string } }[], reads: 0 };
	const pi = { appendEntry: (customType: string, data: { agySessionId: string }) => void main.entries.push({ type: "custom", customType, data }), getSessionName: () => undefined, setSessionName() {} } as unknown as ExtensionAPI;
	const context = {
		hasUI: false,
		cwd: dir,
		isProjectTrusted: () => true,
		sessionManager: {
			getSessionId: () => "main",
			getBranch: () => {
				main.reads++;
				return main.entries;
			},
		},
		ui: { setStatus() {}, notify() {} },
	} as unknown as ExtensionContext;
	const start = (manager: AcpProcessManager) => {
		const made = new TurnCoordinator(pi, manager, broker, config);
		made.setActiveContext(context);
		return made;
	};
	const coordinator = start(processes);
	let current = coordinator;
	const killed: TurnCoordinator[] = [];
	const tools = createAgyMirrorToolDefinitions(broker).map(({ name, description, parameters }) => ({ name, description, parameters }));
	const histories = new Map<string, Message[]>();
	const before = new Set(confinementRegistry().sessions.keys());
	const conversations = path.join(config.geminiDir, "antigravity-cli", "conversations");
	const ask = async (sessionId: string, text: string, model = MODEL.id, signal?: AbortSignal): Promise<AssistantMessage> => {
		const messages: Message[] = [
			...(histories.get(sessionId) ?? []),
			{ role: "user", content: text, timestamp: Date.now() },
		];
		const answer = await current.streamSimple({ ...MODEL, id: model }, normalizeContext({ messages, tools }), { sessionId, ...(signal ? { signal } : {}) }).result();
		histories.set(sessionId, [...messages, answer]);
		return answer;
	};
	const held = async (): Promise<void> => {
		const file = path.join(conversations, "held");
		while (!fs.existsSync(file)) await new Promise((resolve) => setTimeout(resolve, 10));
		fs.rmSync(file);
	};
	try {
		await run({
			dir,
			processes,
			coordinator,
			config,
			async prompt(sessionId, text = "Go") {
				const answer = await ask(sessionId, text);
				if (answer.stopReason === "error") throw new Error(answer.errorMessage);
				const reply = answer.content.find((part) => part.type === "text");
				assert.ok(reply?.type === "text", JSON.stringify(answer));
				return JSON.parse(reply.text) as Served;
			},
			ask,
			async runTool(sessionId, text = "Run a TOOL") {
				const answer = await ask(sessionId, text);
				const call = answer.content.find((part) => part.type === "toolCall");
				assert.ok(answer.stopReason === "toolUse" && call?.type === "toolCall", JSON.stringify(answer));
				await held();
				const result: Message = { role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: "done" }], isError: false, timestamp: Date.now() };
				histories.set(sessionId, [...(histories.get(sessionId) ?? []), result]);
				return answer;
			},
			held,
			recorded: () => (fs.existsSync(path.join(conversations, "recorded")) ? fs.readFileSync(path.join(conversations, "recorded"), "utf8") : "").split("\n"),
			now: () => current,
			kill() {
				killed.push(current);
				Reflect.deleteProperty(globalThis, CONFINEMENT_KEY);
				current = start(new AcpProcessManager());
			},
			async reload() {
				await current.dispose();
				current = start(new AcpProcessManager());
			},
			forget: (sessionId) => void histories.delete(sessionId),
			edit: (sessionId, change) => void histories.set(sessionId, change(histories.get(sessionId) ?? [])),
			main,
		});
	} finally {
		for (const each of [...killed, current]) await each.dispose();
		const { sessions } = confinementRegistry();
		for (const key of sessions.keys()) if (!before.has(key)) sessions.delete(key);
		if (agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = agentDir;
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

/** The anchor goes into its file right after the turn, and a kill can come only later. */
async function anchored(dir: string, sessionId: string, steps: number): Promise<void> {
	const file = path.join(dir, "agent", "cache", "antigravity-live-work", `${sessionId}.anchor.json`);
	while (!fs.existsSync(file) || JSON.parse(fs.readFileSync(file, "utf8")).dbCheckpoint?.steps !== steps) await new Promise((resolve) => setTimeout(resolve, 10));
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
			const agentFile = fs.readFileSync(path.join(dir, ".gemini", "config", "agents", agent, "agent.md"), "utf8");
			assert.match(agentFile, /^inheritMcp: false$/m);
			assert.match(agentFile, /^tools:\n(?: {2}- \w+\n)* {2}- run_command\n/m, "without a list it has no shell");
			assert.doesNotMatch(agentFile, /write_file|edit_file/);
			assert.ok(!main.args.includes("--agent"), "main keeps its MCP servers");
		});
	});

	it("gives a read-only session the user's own agent, with a shell only when that agent names no tools", async () => {
		await withCoordinator(async ({ dir, config, coordinator, prompt }) => {
			const agents = path.join(dir, ".gemini", "config", "agents");
			fs.mkdirSync(agents, { recursive: true });
			coordinator.setConfig({ ...config, agyCustomAgent: "mine" });
			for (const [id, line, shell] of [["plain", "model: x", true], ["list", "tools: [read_file]", false], ["quoted", '"tools" : [read_file]', false]] as const) {
				fs.writeFileSync(path.join(agents, "mine.md"), `---\nname: mine\n${line}\n---\nBe brief.\n`);
				confinementRegistry().sessions.set(id, confinementOf(dir));
				const { args } = await prompt(id);
				const agentFile = fs.readFileSync(path.join(agents, args[args.indexOf("--agent") + 1], "agent.md"), "utf8");
				assert.ok(agentFile.includes(`\n${line}\n`) && agentFile.endsWith("Be brief.\n"), agentFile);
				assert.equal(agentFile.includes("run_command"), shell, agentFile);
			}
		});
	});

	it("runs a session that may write in its own folder and process, with agy's MCP servers", async () => {
		await withCoordinator(async ({ dir, coordinator, prompt, main }) => {
			const work = path.join(dir, "worktree");
			fs.mkdirSync(work);
			const { sessions } = confinementRegistry();
			const writer = confinementOf(work, (_needs, env) => ({ prefix: [], env }), false);
			sessions.set("writer", writer);
			const [own, served] = [await prompt("main"), await prompt("writer")];
			assert.deepEqual([own.cwd, served.cwd, served.startedIn], [dir, work, work]);
			assert.notEqual(served.pid, own.pid);
			assert.ok(!served.args.includes("--agent"), "its MCP servers stay on");

			const { reads } = main;
			await coordinator.releaseConfinement(writer.id);
			sessions.set("writer", confinementOf(work, (_needs, env) => ({ prefix: [], env }), false));
			const resumed = await prompt("writer", "Go on");
			assert.equal(resumed.agySession, served.agySession);
			assert.equal(resumed.cwd, work);
			assert.deepEqual([...new Set(main.entries.map(({ data }) => data.agySessionId))], [own.agySession], "nothing of the writer goes into main's session");
			assert.equal(main.reads, reads, "main's branch does not restore it");
		});
	});

	it("goes on with a conversation after a reload of Pi", async () => {
		await withCoordinator(async ({ dir, prompt, reload }) => {
			const { sessions } = confinementRegistry();
			sessions.set("child", confinementOf(dir));
			const before = await prompt("child");
			await reload();
			sessions.set("child", confinementOf(dir));
			const after = await prompt("child", "Go on");
			assert.equal(after.agySession, before.agySession);
			assert.notEqual(after.pid, before.pid);
			assert.equal(after.asked, "Go on", "agy gets the new message alone");
		});
	});

	it("goes on with a conversation after Pi started again, also when it was killed", async () => {
		await withCoordinator(async ({ dir, prompt, reload, kill }) => {
			const confine = () => confinementRegistry().sessions.set("child", confinementOf(dir));
			confine();
			const first = await prompt("child");
			const goesOn = async (text: string) => {
				confine();
				const next = await prompt("child", text);
				assert.equal(next.agySession, first.agySession);
				assert.equal(next.asked, text, "agy gets the new message alone");
			};
			await reload();
			Reflect.deleteProperty(globalThis, CONFINEMENT_KEY);
			await goesOn("Go on");
			await anchored(dir, "child", 3);
			kill();
			await goesOn("And on");
		});
	});

	it("goes on with a conversation that the version before kept in memory", async () => {
		await withCoordinator(async ({ dir, prompt, ask, held, reload }) => {
			const file = path.join(dir, "agent", "cache", "antigravity-live-work", "child.anchor.json");
			const confine = () => confinementRegistry().sessions.set("child", confinementOf(dir));
			confine();
			const first = await prompt("child");
			for (const cut of [false, true]) {
				const turn = cut ? ask("child", "HOLD this") : undefined;
				if (turn) await held();
				await reload();
				await turn;
				const data: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
				fs.rmSync(file);
				const registry = confinementRegistry();
				registry.anchors = new Map([["child", { data }]]);
				try {
					confine();
					const after = await prompt("child", "Go on");
					assert.equal(after.agySession, first.agySession);
					assert.equal(after.asked, "Go on");
				} finally {
					delete registry.anchors;
				}
			}
		});
	});

	it("sends no message again that agy has, when its database was locked or the message was changed", async () => {
		for (const [what, change] of [
			["the database was locked", undefined],
			["a message was edited", ([, ...rest]: Message[]): Message[] => [{ role: "user", content: "edited", timestamp: 1 }, ...rest]],
			["a message was left out", ([, ...rest]: Message[]): Message[] => rest],
		] as const) {
			await withCoordinator(async ({ dir, config, ask, held, recorded, reload, edit }) => {
				confinementRegistry().sessions.set("child", confinementOf(dir));
				edit("child", () => [{ role: "user", content: "a notice", timestamp: 1 }]);
				const turn = ask("child", "HOLD request");
				await held();
				const conversations = path.join(config.geminiDir, "antigravity-cli", "conversations");
				const db = new DatabaseSync(path.join(conversations, fs.readdirSync(conversations).find((name) => name.endsWith(".db"))!));
				if (!change) db.exec("BEGIN EXCLUSIVE");
				try { await reload(); } finally { db.close(); }
				await turn;
				if (change) edit("child", change);
				const next = await ask("child", "Go on");
				assert.match(next.errorMessage ?? "", change ? /refusing to replay earlier conversation/ : /got further prompts after it/, what);
				assert.equal(recorded().filter((text) => text.includes("request")).length, 1, what);
			});
		}
	});

	it("opens no new conversation for a message of an unconfined session that is not main's", async () => {
		await withCoordinator(async ({ ask, recorded }) => {
			assert.equal((await ask("another", "DIE")).stopReason, "error");
			assert.match((await ask("another", "Go on")).errorMessage ?? "", /refusing to replay earlier conversation/);
			assert.deepEqual(recorded(), ["DIE", ""]);
		});
	});

	it("opens no new conversation for a message that agy got, when its conversation is gone", async () => {
		await withCoordinator(async ({ dir, config, ask, held, reload, recorded }) => {
			confinementRegistry().sessions.set("child", confinementOf(dir));
			const turn = ask("child", "HOLD first request");
			await held();
			await reload();
			const { errorMessage, responseId } = await turn;
			assert.equal(errorMessage, CUT_OFF_ERROR);
			fs.rmSync(path.join(config.geminiDir, "antigravity-cli", "conversations", `${responseId}.db`));
			const next = await ask("child", "Go on");
			assert.match(next.errorMessage ?? "", /refusing to replay earlier conversation/);
			assert.equal(recorded().filter((text) => text.includes("first request")).length, 1);
		});
	});

	it("tells that a reload cut a turn off, and the next message goes on with it", async () => {
		await withCoordinator(async ({ dir, ask, held, prompt, reload }) => {
			const { sessions } = confinementRegistry();
			const child = confinementOf(dir);
			sessions.set("child", child);
			for (const task of ["HOLD the first turn", "HOLD a later turn"]) {
				const turn = ask("child", task);
				await held();
				await reload();
				assert.equal(child.cutOff, true, "pi-extras reads this, and clears it");
				child.cutOff = false;
				const cut = await turn;
				assert.equal(cut.stopReason, "error");
				assert.equal(cut.errorMessage, CUT_OFF_ERROR);
				const after = await prompt("child", "Go on");
				assert.equal(after.agySession, cut.responseId);
				assert.equal(after.asked, "Go on");
			}
		});
	});

	it("goes on with a turn that its confinement ended after a tool", async () => {
		await withCoordinator(async ({ dir, coordinator, runTool, prompt }) => {
			const { sessions } = confinementRegistry();
			const child = confinementOf(dir);
			sessions.set("child", child);
			const cut = await runTool("child");
			// pi-extras moves a child to a new session between two steps, for example after a settings change.
			await coordinator.releaseConfinement(child.id);
			sessions.set("child", confinementOf(dir));
			const after = await prompt("child", "Go on");
			assert.equal(after.agySession, cut.responseId);
			assert.equal(after.asked, "Go on");
		});
	});

	// pi-extras goes on by itself after CUT_OFF_ERROR, and it takes any end but an error as the end of the work.
	for (const [tools, steps, toolMode] of [
		[0, "as the first message", "agy-tools"],
		[1, "after a tool", "agy-tools"],
		[2, "after two tools", "agy-tools"],
		[1, "after a tool", "pi-tools"],
	] as const) {
		for (const end of ["reload", "release"] as const) {
			it(`never loses a new instruction ${steps} to a ${end} (${toolMode})`, async () => {
				for (const [at, instruction, model, goesOn] of [
					["before it", "", undefined, true],
					["while the client sends it", "Change direction", "slow", false],
					["before agy recorded it", "UNREAD Change direction", undefined, false],
					["after agy recorded it", "HOLD Change direction", undefined, true],
				] as const) {
					if (tools === 0 && instruction === "") continue;
					await withCoordinator(async ({ dir, now, ask, held, runTool, recorded, reload }) => {
						const { sessions } = confinementRegistry();
						const child = confinementOf(dir);
						sessions.set("child", child);
						for (let step = 0; step < tools; step++) await runTool("child");
						const turn = instruction === "" ? undefined : ask("child", instruction, model);
						if (turn) await held();
						if (end === "reload") await reload();
						else await now().releaseConfinement(child.id);
						sessions.set("child", confinementOf(dir));
						const cut = await turn;
						if (cut) assert.deepEqual([at, cut.stopReason, cut.errorMessage === CUT_OFF_ERROR], [at, "error", goesOn], cut.errorMessage);
						if (!goesOn) return;
						const after = await ask("child", turn ? "Continue" : "Change direction");
						assert.equal(after.stopReason, "stop", `${at}: ${after.errorMessage}`);
						assert.ok(recorded().some((message) => message.includes("Change direction")), at);
					}, toolMode);
				}
			});
		}
	}

	it("sends nothing again that agy recorded before its turn failed or was stopped", async () => {
		for (const how of ["DIE", "QUOTA", "stopped", "stopped twice"] as const) {
			for (const end of ["reload", "release", "kill"] as const) {
				await withCoordinator(async ({ dir, prompt, ask, held, now, reload, kill, recorded }) => {
					const child = confinementOf(dir);
					const confine = (made: Confinement) => confinementRegistry().sessions.set("child", made);
					confine(child);
					const first = await prompt("child");
					const sent = how === "stopped twice" ? ["HOLD one", "HOLD two"] : [how === "stopped" ? "HOLD one" : how];
					for (const text of sent) {
						const stop = new AbortController();
						const turn = ask("child", text, undefined, stop.signal);
						if (text.startsWith("HOLD")) { await held(); stop.abort(); }
						assert.notEqual((await turn).stopReason, "stop");
					}
					if (end === "reload") await reload();
					else if (end === "release") await now().releaseConfinement(child.id);
					else kill();
					confine(confinementOf(dir));
					const next = await ask("child", "Go on");
					const what = `${how}, ${end}: ${next.errorMessage}`;
					assert.equal(next.responseId, first.agySession, what);
					assert.deepEqual(recorded(), ["Go", ...sent, "Go on", ""], what);
				});
			}
		}
	});

	it("does not go on after another client prompted the conversation, also with the text of a message that agy refused", async () => {
		const other = "Other client: start a job";
		for (const [message, foreign, when] of [
			["REJECT Continue", [other, "REJECT Continue"], "after"],
			["REJECT Continue", ["REJECT Continue"], "after"],
			["REJECT Continue", ["REJECT Continue"], "after, locked"],
			["DIE", [other], "before"],
			["DIE", [other], "after"],
		] as const) {
			await withCoordinator(async ({ dir, config, now, ask, recorded }) => {
				const child = confinementOf(dir);
				confinementRegistry().sessions.set("child", child);
				const { responseId } = await ask("child", "Go");
				await ask("child", message);
				const db = new DatabaseSync(path.join(config.geminiDir, "antigravity-cli", "conversations", `${responseId}.db`));
				const prompt = () => {
					for (const text of foreign) db.prepare("INSERT INTO steps SELECT MAX(idx) + 1, 14, 3, ? FROM steps").run(promptStep(text));
				};
				if (when === "before") prompt();
				if (when === "after, locked") db.exec("BEGIN EXCLUSIVE");
				await now().releaseConfinement(child.id);
				if (when === "after, locked") db.exec("COMMIT");
				if (when !== "before") prompt();
				db.close();
				confinementRegistry().sessions.set("child", confinementOf(dir));
				const what = `${message}, ${foreign.join()}, ${when}`;
				assert.match((await ask("child", "Go on")).errorMessage ?? "", /got further prompts after it/, what);
				assert.equal(recorded().includes("Go on"), false, what);
			});
		}
	});

	it("sends an answered message only once, when the database was behind and locked", async () => {
		await withCoordinator(async ({ dir, config, now, ask, recorded }) => {
			const child = confinementOf(dir);
			confinementRegistry().sessions.set("child", child);
			const { responseId } = await ask("child", "Go");
			const turn = ask("child", "LAG job");
			assert.equal((await turn).stopReason, "stop");
			const db = new DatabaseSync(path.join(config.geminiDir, "antigravity-cli", "conversations", `${responseId}.db`));
			db.exec("BEGIN EXCLUSIVE");
			await now().releaseConfinement(child.id);
			db.close();
			confinementRegistry().sessions.set("child", confinementOf(dir));
			await ask("child", "Go on");
			assert.equal(recorded().some((line) => line.includes("LAG job|")), false, recorded().join());
		});
	});

	it("tries a failed message again in the same conversation, also when Pi leaves the failed reply out", async () => {
		for (const [how, turns] of [["DIE", 0], ["DIE", 1], ["QUOTA", 1]] as const) {
			for (const end of ["", "reload", "kill"] as const) {
				await withCoordinator(async ({ dir, ask, reload, kill, edit, recorded }) => {
					const confine = () => confinementRegistry().sessions.set("child", confinementOf(dir));
					confine();
					if (turns > 0) await ask("child", "Go");
					const { responseId } = await ask("child", how);
					edit("child", (messages) => messages.slice(0, -2));
					if (end === "reload") await reload();
					else if (end === "kill") kill();
					if (end !== "") confine();
					const again = await ask("child", how);
					const next = await ask("child", "Go on");
					const what = `${how}, ${turns}, ${end}: ${next.errorMessage}`;
					assert.equal(next.stopReason, "stop", what);
					// With nothing before the failed message there is no conversation to go on with.
					if (turns > 0) assert.equal(again.responseId, responseId, what);
					assert.equal(next.responseId, again.responseId, what);
					assert.deepEqual(recorded(), [...(turns > 0 ? ["Go"] : []), how, how, "Go on", ""], what);
				});
			}
		}
	});

	it("gives a message whose turn was stopped before it went out to agy with the next message", async () => {
		for (const before of [[], ["Go 1"]]) {
			for (const end of ["", "reload", "kill"] as const) {
				await withCoordinator(async ({ dir, ask, reload, kill, recorded }) => {
					const confine = () => confinementRegistry().sessions.set("child", confinementOf(dir));
					confine();
					for (const message of before) await ask("child", message);
					if (before.length > 0) await anchored(dir, "child", 2);
					for (const message of ["Go early", "Go early too"]) {
						const { stopReason } = await ask("child", message, undefined, AbortSignal.abort());
						assert.equal(stopReason, "aborted");
					}
					assert.deepEqual(recorded(), [...before, ""]);
					if (end === "reload") await reload();
					else if (end === "kill") kill();
					if (end !== "") confine();
					const { stopReason, errorMessage } = await ask("child", "Go 2");
					assert.equal(stopReason, "stop", `${before.length} ${end}: ${errorMessage}`);
					assert.deepEqual(recorded(), [...before, "Go early|Go early too|Go 2", ""], `${before.length} ${end}`);
				});
			}
		}
	});

	it("gives a message that a killed process left unread to agy, also when the next turn stops too early", async () => {
		await withCoordinator(async ({ dir, ask, held, kill, recorded }) => {
			const confine = () => confinementRegistry().sessions.set("child", confinementOf(dir));
			confine();
			await ask("child", "Go 1");
			await anchored(dir, "child", 2);
			const stop = new AbortController();
			const turn = ask("child", "UNREAD 2", undefined, stop.signal);
			await held();
			kill();
			stop.abort();
			await turn;
			confine();
			const early = new AbortController();
			const third = ask("child", "slow 3", "slow", early.signal);
			await held(); // The process runs again, and the prompt has not gone out.
			early.abort();
			assert.equal((await third).stopReason, "aborted");
			const { stopReason, errorMessage } = await ask("child", "Go 4");
			assert.equal(stopReason, "stop", errorMessage);
			assert.deepEqual(recorded(), ["Go 1", "UNREAD 2|slow 3|Go 4", ""]);
		});
	});

	it("gives an instruction that agy did not read to it with the next message", async () => {
		await withCoordinator(async ({ dir, prompt, ask, held, reload, recorded }) => {
			const confine = () => confinementRegistry().sessions.set("child", confinementOf(dir));
			confine();
			const first = await prompt("child");
			const turn = ask("child", "UNREAD Change direction");
			await held();
			await reload();
			assert.match((await turn).errorMessage ?? "", /before it read the last message/);
			confine();
			const next = await ask("child", "Go on");
			assert.equal(next.responseId, first.agySession, next.errorMessage);
			assert.deepEqual(recorded(), ["Go", "UNREAD Change direction|Go on", ""]);
		});
	});

	it("keeps no messages of a session whose agy does not start", async () => {
		await withCoordinator(async ({ dir, ask, forget }) => {
			setFlagsFromString("--expose-gc");
			const heap = (): number => {
				runInNewContext("gc")();
				return process.memoryUsage().heapUsed;
			};
			const refuse = async (count: number): Promise<void> => {
				for (let made = 0; made < count; made++) {
					const name = `child-${count}-${made}`;
					confinementRegistry().sessions.set(name, confinementOf(dir, () => {
						throw new Error("No sandbox runs here.");
					}));
					assert.equal((await ask(name, Buffer.alloc(1_000_000, "x").toString())).stopReason, "error");
					forget(name);
				}
			};
			await refuse(2);
			const before = heap();
			await refuse(20);
			assert.ok(heap() - before < 5_000_000, `${heap() - before} bytes stay`);
		});
	});

	it("starts no process for a read-only session without a command to run agy under", async () => {
		await withCoordinator(async ({ dir, processes, prompt }) => {
			confinementRegistry().sessions.set("child", confinementOf(dir, (_needs, env) => ({ prefix: [], env })));
			await assert.rejects(prompt("child"), /no command to run agy under/);
			assert.equal(processes.hasLiveProcesses, false);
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
	for (const [seed, toolMode] of [[1, "pi-tools"], [2, "agy-tools"], [5, "agy-tools"]] as const) {
		it(`never lets a subagent share a process or a folder with main or another one, or lose its conversation (seed ${seed})`, async () => {
			await withCoordinator(async ({ dir, now: coordinator, ask, held, runTool, recorded, prompt, forget: forgetHistory, reload }) => {
				const next = randomFrom(seed);
				const { sessions } = confinementRegistry();
				const names = ["a", "b", "c"].map((name) => `${name}-${seed}`);
				const usersOf = new Map<number, Set<string>>();
				const steps: string[] = [];
				const conversationOf = new Map<string, string>();
				const forget = (name: string) => {
					forgetHistory(name);
					conversationOf.delete(name);
				};
				// Each subagent has its folder; the first two write, each in a worktree of its own.
				const folderOf = (name: string) => path.join(dir, name);
				for (const name of names) fs.mkdirSync(folderOf(name));
				const confine = (name: string) => sessions.set(name, confinementOf(folderOf(name), undefined, name === names[2]));
				for (const name of names.slice(0, 2)) confine(name);
				const check = (name: string, served: Served) => {
					const now = sessions.get(name)?.id ?? "";
					assert.equal(served.confined, now, steps.join(", "));
					assert.equal(served.cwd, now ? folderOf(name) : dir, steps.join(", "));
					if (now) assert.equal(served.startedIn, folderOf(name), steps.join(", "));
					const users = usersOf.get(served.pid) ?? new Set();
					usersOf.set(served.pid, users.add(`${name}/${now}`));
					if (now) assert.equal(users.size, 1, `a shared process: ${[...users]}; ${steps.join(", ")}`);
					assert.equal(served.agySession, conversationOf.get(name) ?? served.agySession, steps.join(", "));
					conversationOf.set(name, served.agySession);
				};
				const reloadAll = async () => {
					await reload();
					// Main goes on from its own session file, which this test does not have.
					for (const name of ["main", ...names]) if (!sessions.has(name)) forget(name);
				};
				for (let step = 0; step < 18; step++) {
					const name = names[next(names.length)];
					const action = ["prompt", "prompt", "together", "confine", "end", "close", "reload", "cut off"][next(8)];
					steps.push(`${action} ${name}`);
					if (action === "prompt") check(name, await prompt(name));
					else if (action === "together") {
						const all = ["main", ...names];
						const served = await Promise.all(all.map((each) => prompt(each)));
						served.forEach((each, index) => check(all[index], each));
					} else if (action === "reload") await reloadAll();
					else if (action === "cut off") {
						const { id } = sessions.get(name) ?? {};
						if (id === undefined) continue;
						for (let tools = next(3); tools > 0; tools--) conversationOf.set(name, (await runTool(name)).responseId ?? "");
						const [instruction, model] = [["HOLD"], ["UNREAD"], ["Go", "slow"]][next(3)];
						steps.push(instruction);
						const turn = ask(name, `${instruction} ${step}`, model);
						await held();
						if (next(2) === 0) await reloadAll();
						else await coordinator().releaseConfinement(id);
						const { stopReason, errorMessage, responseId = "" } = await turn;
						assert.equal(stopReason, "error", steps.join(", "));
						assert.equal(errorMessage === CUT_OFF_ERROR, instruction === "HOLD", steps.join(", "));
						if (instruction !== "HOLD") {
							forget(name);
							continue;
						}
						assert.ok(recorded().includes(`HOLD ${step}`), steps.join(", "));
						assert.equal(responseId, conversationOf.get(name) ?? responseId, steps.join(", "));
						conversationOf.set(name, responseId);
						check(name, await prompt(name, "Go on"));
					} else if (action === "confine") {
						// As pi-extras does when it launches a subagent again: a new confinement for the same session.
						const { id } = sessions.get(name) ?? {};
						if (id === undefined) forget(name);
						else await coordinator().releaseConfinement(id);
						confine(name);
					} else if (action === "end") {
						const { id } = sessions.get(name) ?? {};
						if (id === undefined) continue;
						await coordinator().releaseConfinement(id);
						for (const [pid, users] of usersOf) if (users.has(`${name}/${id}`)) assert.equal(isPidAlive(pid), false, steps.join(", "));
					} else {
						await coordinator().invalidatePiSession(name);
						forget(name);
					}
				}
			}, toolMode);
		});
	}
});

describe("any order of failures and ends of a subagent", posix, () => {
	for (const seed of [1, 2, 3]) {
		it(`gives agy each message once, in one conversation (seed ${seed})`, async () => {
			await withCoordinator(async ({ dir, now, ask, held, runTool, recorded, reload, kill }) => {
				const next = randomFrom(seed);
				const { id } = confinementOf(dir);
				const confine = () => confinementRegistry().sessions.set("child", { ...confinementOf(dir), id });
				confine();
				const steps: string[] = [];
				const what = () => steps.join(", ");
				let arrives: string[] = [];
				const all = () => recorded().flatMap((line) => line.split("|"));
				const hasRecorded = (message: string) => all().includes(message);
				let conversation: string | undefined;
				for (let step = 0; step < 16; step++) {
					const kind = ["Go", "Go", "DIE", "QUOTA", "REJECT", "LATE", "LAG", "HOLD", "UNREAD", "TOOL", "EARLY", "SLOW"][next(12)]!;
					const end = ["", "", "reload", "release", "kill"][next(5)]!;
					const message = `${kind} ${step}`;
					steps.push(`${message} ${end}`);
					const waits = kind === "HOLD" || kind === "UNREAD" || kind === "SLOW";
					const stop = new AbortController();
					// The user stops the turn before its prompt goes out: before its process runs, or after.
					if (kind === "EARLY") stop.abort();
					const turn = kind === "TOOL" ? runTool("child", message) : ask("child", message, kind === "SLOW" ? "slow" : undefined, stop.signal);
					if (waits) await held();
					else {
						const { stopReason, errorMessage } = await turn;
						if (kind === "Go") assert.equal(stopReason, "stop", `${errorMessage}; ${what()}`);
					}
					// Without an end of the process the user stops the turn.
					if (waits && (end === "" || end === "kill")) stop.abort();
					// agy records a message before the next one, and a killed Pi of this test leaves its agy, which must not write later.
					while (kind.startsWith("LA") && (end === "" || end === "kill") && !hasRecorded(message)) await new Promise((resolve) => setTimeout(resolve, 10));
					if (end === "reload") await reload();
					else if (end === "release") await now().releaseConfinement(id);
					else if (end === "kill") kill();
					if (end !== "") confine();
					const answer = await turn;
					conversation ??= answer.responseId;
					if (kind !== "EARLY" && kind !== "SLOW") assert.equal(answer.responseId, conversation, what());
					arrives.push(message);
					// A living agy that refused a message, or did not read one before the user stopped it, does not get it again.
					// Neither does one that answered it, also when it ended before it recorded the message.
					if (kind === "LAG" || (["REJECT", "LATE", "UNREAD"].includes(kind) && end === "")) arrives = arrives.filter(hasRecorded);
				}
				const last = await ask("child", "Go last");
				assert.equal(last.stopReason, "stop", `${last.errorMessage}; ${what()}`);
				const got = all();
				for (const message of [...arrives, "Go last"]) assert.equal(got.filter((each) => each === message).length, 1, `${message}: ${got}; ${what()}`);
				assert.equal(new Set(got).size, got.length, `${got}; ${what()}`);
			});
		});
	}
});
