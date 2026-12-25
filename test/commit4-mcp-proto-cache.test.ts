import * as assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
	getSeedModels,
	readCachedCatalog,
	writeCachedCatalog,
} from "../src/catalog/model-discovery.ts";
import { LocalHttpMcpBridge } from "../src/mcp/http-mcp-bridge.ts";
import { validateToolArguments } from "../src/mcp/schema-validator.ts";
import { buildInlineStdioShimCommand } from "../src/mcp/stdio-shim.ts";
import {
	parseStepMetadataGenerationUsage,
	parseStepPayloadPlannedToolCount,
} from "../src/session/checkpoint-sync.ts";

function encodeVarint64(val: bigint): number[] {
	const out: number[] = [];
	let v = BigInt.asUintN(64, val);
	while (v >= 0x80n) {
		out.push(Number((v & 0x7fn) | 0x80n));
		v >>= 7n;
	}
	out.push(Number(v));
	return out;
}

function encodeLenField(fieldNo: number, payload: Uint8Array): Uint8Array {
	const tag = encodeVarint64(BigInt(fieldNo * 8 + 2));
	const len = encodeVarint64(BigInt(payload.length));
	const buf = new Uint8Array(tag.length + len.length + payload.length);
	buf.set(tag, 0);
	buf.set(len, tag.length);
	buf.set(payload, tag.length + len.length);
	return buf;
}

function encodeVarintField(fieldNo: number, val: bigint): Uint8Array {
	return Uint8Array.from([...encodeVarint64(BigInt(fieldNo * 8)), ...encodeVarint64(val)]);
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

describe("Commit 4: MCP non-object guards, oneOf validation, protobuf dedup, atomic catalog cache", () => {
	it("returns JSON-RPC -32600 instead of crashing on non-object JSON bodies in LocalHttpMcpBridge", async () => {
		const bridge = new LocalHttpMcpBridge();
		try {
			const port = await bridge.ensureListening();
			const token = bridge.registerSessionBinding({
				agySessionId: "sess-mcp-guard",
				tools: [],
				onParkedCall: () => {},
				onHoldTimeout: async () => {},
			});

			for (const payload of ["null", "42", '"hello"', "[]"]) {
				const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						Authorization: `Bearer ${token}`,
					},
					body: payload,
				});
				assert.equal(res.status, 200, `status for ${payload}`);
				const body = (await res.json()) as {
					jsonrpc?: string;
					id?: unknown;
					error?: { code?: number };
				};
				assert.equal(body.jsonrpc, "2.0");
				assert.equal(body.id, null);
				assert.equal(body.error?.code, -32600, `expected -32600 for ${payload}`);
			}

			// Verify cancelledSessions cleanup on unregisterSessionBinding
			bridge.markSessionTurnCancelled("sess-mcp-guard");
			bridge.unregisterSessionBinding(token);
			assert.equal(bridge["cancelledSessions"].has("sess-mcp-guard"), false);
		} finally {
			await bridge.dispose();
		}
	});

	it("ignores non-object JSON lines in stdio-shim without throwing", async () => {
		const seenBodies: string[] = [];
		const server = http.createServer(async (req, res) => {
			if (req.method === "GET") {
				res.writeHead(200, { "Content-Type": "text/event-stream" });
				return;
			}
			let body = "";
			for await (const chunk of req) body += chunk.toString();
			seenBodies.push(body);
			const parsed = JSON.parse(body) as { id?: unknown };
			res.writeHead(200, { "Content-Type": "application/json" });
			res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: { ok: true } }));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
		const addr = server.address();
		assert.ok(addr && typeof addr === "object");
		const url = `http://127.0.0.1:${addr.port}/mcp`;

		try {
			const shimSpec = buildInlineStdioShimCommand(url, "tok");
			const envObj: Record<string, string> = {};
			for (const e of shimSpec.env) envObj[e.name] = e.value;
			const child = spawn(shimSpec.command, shimSpec.args, {
				env: { ...process.env, ...envObj },
				stdio: ["pipe", "pipe", "pipe"],
			});

			let stdout = "";
			let stderr = "";
			child.stdout.on("data", (d: Buffer) => {
				stdout += d.toString("utf8");
			});
			child.stderr.on("data", (d: Buffer) => {
				stderr += d.toString("utf8");
			});

			// Send non-object JSON lines followed by a valid JSON-RPC request
			child.stdin.write("null\n123\n[]\n\"str\"\n");
			child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" })}\n`);
			child.stdin.end();

			const code = await new Promise<number | null>((resolve) => {
				child.once("close", (c) => resolve(c));
			});
			assert.equal(code, 0, `inline stdio shim exited cleanly (stderr=${stderr})`);
			assert.equal(seenBodies.length, 1, "only the valid JSON-RPC object should be forwarded");
			assert.match(stdout, /"id":7/);
		} finally {
			server.closeAllConnections?.();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});

	it("rejects values matching multiple branches in oneOf schemas", () => {
		const schema = {
			oneOf: [
				{ type: "number", minimum: 0 },
				{ type: "integer", maximum: 10 },
			],
		};

		// Matches ONLY branch 1 (number >= 0, not integer) -> valid
		assert.equal(validateToolArguments("test", 5.5, schema).valid, true);
		// Matches ONLY branch 2 (integer <= 10, negative) -> valid
		assert.equal(validateToolArguments("test", -3, schema).valid, true);
		// Matches BOTH branches (integer in [0, 10]) -> INVALID for oneOf!
		const both = validateToolArguments("test", 5, schema);
		assert.equal(both.valid, false, "oneOf must reject value matching 2 branches");
		assert.ok(both.issues.some((i) => /oneOf/i.test(i.message)));
		// Matches NEITHER branch -> invalid
		assert.equal(validateToolArguments("test", "hello", schema).valid, false);

		// L2 regression: boolean false branch inside oneOf must not count as matching
		const withFalseBranch = { oneOf: [false, { type: "number" }] };
		assert.equal(validateToolArguments("test", 42, withFalseBranch).valid, true);
	});

	it("parses step metadata and planned tool counts even when preceding fields have 64-bit negative varints", () => {
		// Preceding field 1 has a 10-byte negative int64 (-1) varint which previously broke 53-bit readProtobufVarint!
		const usageInner = concatBytes(
			encodeVarintField(2, 500n),
			encodeVarintField(3, 120n),
			encodeVarintField(5, 4000n),
		);
		const metadata = concatBytes(encodeVarintField(1, -1n), encodeLenField(9, usageInner));
		const parsedUsage = parseStepMetadataGenerationUsage(metadata, 7);
		assert.deepEqual(parsedUsage, {
			stepIdx: 7,
			inputTokens: 500,
			outputTokens: 120,
			cacheWriteTokens: 0,
			cacheReadTokens: 4000,
			thoughtTokens: undefined,
		});

		const plannerResp = concatBytes(
			encodeVarintField(1, -1n),
			encodeLenField(7, Uint8Array.from([1])),
			encodeLenField(7, Uint8Array.from([2])),
			encodeLenField(7, Uint8Array.from([3])),
		);
		const stepPayload = concatBytes(encodeVarintField(2, -1n), encodeLenField(20, plannerResp));
		assert.equal(parseStepPayloadPlannedToolCount(stepPayload), 3);
	});

	it("writes catalog cache atomically via temp file and rename with no leftover temp files", () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-agy-atomic-cache-"));
		try {
			const env = { PI_CODING_AGENT_DIR: root };
			const snapshot = {
				version: 1 as const,
				updatedAt: Date.now(),
				models: getSeedModels(),
				modelEfforts: {},
			};
			writeCachedCatalog(snapshot, env);
			const readBack = readCachedCatalog(env);
			assert.ok(readBack);
			assert.equal(readBack.models.length, snapshot.models.length);

			const cacheDir = path.join(root, "cache");
			const files = fs.readdirSync(cacheDir);
			assert.deepEqual(files, ["antigravity-models.json"], "no leftover .tmp files in cache dir");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
