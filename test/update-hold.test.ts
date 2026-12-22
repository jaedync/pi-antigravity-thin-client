import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { UPDATE_HOLD_EVENT, UPDATE_HOLD_REQUEST_EVENT, UpdateHold } from "../src/background/update-hold.ts";

/** A bus like `pi.events`. */
function bus() {
	const handlers = new Map<string, (data: unknown) => void>();
	const sent: unknown[] = [];
	return {
		sent,
		request: (data: unknown) => handlers.get(UPDATE_HOLD_REQUEST_EVENT)?.(data),
		events: {
			emit: (channel: string, data: unknown) => {
				if (channel === UPDATE_HOLD_EVENT) sent.push(data);
			},
			on: (channel: string, handler: (data: unknown) => void) => {
				handlers.set(channel, handler);
				return () => handlers.delete(channel);
			},
		},
	};
}
const held = { sessionId: "pi-1", source: "antigravity", waitsFor: "Antigravity's background work" };
const free = { sessionId: "pi-1", source: "antigravity", waitsFor: undefined };

describe("UpdateHold", () => {
	it("says each change once", () => {
		const { events, sent } = bus();
		const hold = new UpdateHold({ events });
		hold.set("pi-1", false);
		assert.deepEqual(sent, [], "nothing to end");
		hold.set("pi-1", true);
		hold.set("pi-1", true);
		hold.set("pi-1", false);
		hold.set("pi-1", false);
		assert.deepEqual(sent, [held, free]);
	});

	it("answers a request for its session", () => {
		const { events, sent, request } = bus();
		const hold = new UpdateHold({ events });
		request({ sessionId: "pi-1" });
		assert.deepEqual(sent, []);
		hold.set("pi-1", true);
		request({ sessionId: "pi-1" });
		request({ sessionId: "pi-2" });
		request("nonsense");
		assert.deepEqual(sent, [held, held]);
	});

	it("lets the old session go when another one holds", () => {
		const { events, sent } = bus();
		const hold = new UpdateHold({ events });
		hold.set("pi-1", true);
		hold.set("pi-2", true);
		hold.release();
		assert.deepEqual(sent, [held, free, { ...held, sessionId: "pi-2" }, { ...free, sessionId: "pi-2" }]);
	});

	it("works in a Pi without an event bus", () => {
		new UpdateHold({}).set("pi-1", true);
	});
});
