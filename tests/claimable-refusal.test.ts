import assert from "node:assert/strict";
import { test } from "node:test";

import { billingRefusal, GraphResource, HydraDB, RefusalEnvelope } from "../src/hydra/index.js";

const message = "This call is not part of a claimable database. Ask the owner to claim it using the original claim link.";
const codes = ["PLAN_LIMITED", "DAILY_READ_LIMIT", "DAILY_LIMIT"];

function body(code: string, claimable: unknown = true) {
	return {
		success: false,
		data: null,
		error: { code, message },
		detail: { error_code: code, message, claimable, counter: "thinking_queries", used: 0, limit: 0, resets_at: "2027-01-01T00:00:00Z" },
		meta: { request_id: "claimable-request" },
	};
}

for (const code of codes) {
	for (const path of ["sdk", "raw"]) {
		test(`${path} ${code} preserves claim recovery, request ID and one dispatch`, async (t) => {
			let calls = 0;
			t.mock.method(globalThis, "fetch", async () => {
				calls++;
				return new Response(JSON.stringify(body(code)), { status: 402, headers: { "content-type": "application/json", "retry-after": "0" } });
			});
			const invoke = path === "sdk"
				? () => new HydraDB({ token: "offline-key", database: "db" }).context.ingest({ kind: "memory", text: "note" })
				: () => new GraphResource({ token: "offline-key" }).query({ database: "db", collection: "graph", query: "MATCH (n) RETURN n" });
			await assert.rejects(invoke, (error: Error) => {
				assert.ok(error.message.includes(message));
				assert.match(error.message, /request_id: claimable-request/);
				assert.doesNotMatch(error.message, /app\.hydradb\.com\/upgrade|Daily thinking_queries limit reached/);
				return true;
			});
			assert.equal(calls, 1);
		});
	}

	test(`${code} recognizes the canonical error details location`, () => {
		assert.equal(billingRefusal(402, RefusalEnvelope.parse({ error: { code, message, details: { claimable: true } } })), undefined);
	});

	for (const claimable of [undefined, false, "true", 1, null, {}, []]) {
		test(`${code} retains ordinary billing rendering for ${JSON.stringify(claimable)}`, () => {
			const value = body(code, claimable);
			if (claimable === undefined) delete value.detail.claimable;
			const text = billingRefusal(402, RefusalEnvelope.parse(value));
			assert.equal(text, code === "PLAN_LIMITED"
				? "Your HydraDB workspace is read-only until you add a plan: https://app.hydradb.com/upgrade"
				: "Daily thinking_queries limit reached (0/0); resets at 2027-01-01T00:00:00Z");
		});
	}
}
