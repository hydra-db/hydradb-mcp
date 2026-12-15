/**
 * Starter-credit refusals (HTTP 402 PLAN_LIMITED / DAILY_READ_LIMIT /
 * DAILY_LIMIT): sent once, never retried, and shown as one plain line.
 * `fetch` is the only fake, so both the SDK and the hand-rolled path run.
 */
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-chained-type-assertions, anti-slop/no-unknown-parameters -- Test doubles model the SDK client and raw response bodies. */
import assert from "node:assert/strict";
import { test } from "node:test";

import { type HydraDBClient, HydraDBError } from "@hydradb/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { billingRefusal as refusalOf, GraphResource, HydraDB, RefusalEnvelope } from "../src/hydra/index.js";
import { createHydraDBServer } from "../src/server.js";
import { TOOL_NAMES } from "../src/tool-names.js";

const UPGRADE = "https://app.hydradb.com/upgrade?ws=1";

const PLAN_LIMITED = {
	success: false,
	data: null,
	error: { code: "PLAN_LIMITED", message: "This workspace's starter credit has ended, so it is read-only. Upgrade to add or change content: x" },
	meta: { request_id: "req-1", api_version: "v2" },
	detail: { success: false, message: "…", error_code: "PLAN_LIMITED", upgrade_url: UPGRADE, state: "limited", reason: "credit_expired" },
};

const DAILY_READ_LIMIT = {
	success: false,
	data: null,
	error: { code: "DAILY_READ_LIMIT", message: "This read-only workspace has used today's reads." },
	meta: { request_id: "req-2", api_version: "v2" },
	detail: {
		success: false,
		message: "…",
		error_code: "DAILY_READ_LIMIT",
		upgrade_url: UPGRADE,
		state: "limited",
		counter: "reads",
		limit: 100,
		used: 100,
		resets_at: "2026-12-16T00:00:00Z",
	},
};

const billingRefusal = (status: number, body: unknown) => refusalOf(status, RefusalEnvelope.parse(body));

const PLAN_TEXT = `Your HydraDB workspace is read-only until you add a plan: ${UPGRADE}`;

const DAILY_TEXT = "Daily reads limit reached (100/100); resets at 2026-12-16T00:00:00Z";

function scriptFetch(t: { mock: { method: typeof import("node:test").mock.method } }, status: number, body: unknown) {
	const calls: string[] = [];
	t.mock.method(globalThis, "fetch", async (input: Request | string | URL) => {
		calls.push(String(input));

		return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	});

	return calls;
}

test("billingRefusal reads the envelope, the SDK's camelCase detail, and nothing else", () => {
	assert.equal(billingRefusal(402, PLAN_LIMITED), PLAN_TEXT);
	assert.equal(billingRefusal(402, DAILY_READ_LIMIT), DAILY_TEXT);
	// The SDK parses some 402 bodies through its types, renaming two detail keys.
	assert.equal(
		billingRefusal(402, { detail: { errorCode: "DAILY_LIMIT", upgradeUrl: UPGRADE, counter: "queries", limit: 50, used: 50, resets_at: "2026-12-16T00:00:00Z" } }),
		"Daily queries limit reached (50/50); resets at 2026-12-16T00:00:00Z",
	);
	assert.equal(billingRefusal(402, { error: { code: "PLAN_LIMITED" } }), "Your HydraDB workspace is read-only until you add a plan: https://app.hydradb.com/upgrade");
	assert.equal(billingRefusal(402, { error: { code: "FREE_PLAN_DEPRECATED" } }), undefined);
	assert.equal(billingRefusal(429, PLAN_LIMITED), undefined);
});

test("a read refused with PLAN_LIMITED or DAILY_READ_LIMIT is sent once and says why in one line", async (t) => {
	for (const [body, expected] of [[PLAN_LIMITED, PLAN_TEXT], [DAILY_READ_LIMIT, DAILY_TEXT]] as const) {
		const calls = scriptFetch(t, 402, body);
		const hydra = new HydraDB({ token: "t", database: "db" });

		await assert.rejects(hydra.context.query({ query: "hi", kind: "memory" }), (error: Error) => {
			assert.equal(error.message, `${expected} (request_id: ${body.meta.request_id})`);

			return true;
		});
		assert.equal(calls.length, 1, "a 402 is never retried");
		t.mock.restoreAll();
	}
});

test("an ingest refused with PLAN_LIMITED is sent once", async (t) => {
	const calls = scriptFetch(t, 402, PLAN_LIMITED);
	const hydra = new HydraDB({ token: "t", database: "db" });

	await assert.rejects(hydra.context.ingest({ kind: "memory", text: "note" }), (error: Error) => error.message.startsWith(PLAN_TEXT));
	assert.equal(calls.length, 1);
});

test("the hand-rolled path (graph) shows the same line for a 402", async (t) => {
	const calls = scriptFetch(t, 402, PLAN_LIMITED);
	const graph = new GraphResource({ token: "t" });

	await assert.rejects(graph.query({ database: "g", collection: "c", query: "MATCH (n) RETURN n" }), (error: Error) => error.message.startsWith(PLAN_TEXT));
	assert.equal(calls.length, 1);
});

test("a connector tool refused with a 402 shows the refusal, not 'review connector health and retry'", async () => {
	const sdk = {
		connectors: {
			sync: () => Promise.reject(new HydraDBError({ statusCode: 402, body: PLAN_LIMITED })),
		},
	};

	const hydra = new HydraDB({ token: "t", database: "db" }, sdk as unknown as HydraDBClient);
	const server = createHydraDBServer(hydra);
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: "billing-tests", version: "1" });
	await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

	const result = await client.callTool({ name: TOOL_NAMES.CONNECTOR_SYNC, arguments: { connector_id: "c1" } });
	const text = (result.content as { text: string }[]).map((part) => part.text).join("\n");

	assert.equal(result.isError, true);
	assert.match(text, /Your HydraDB workspace is read-only until you add a plan: https:\/\/app\.hydradb\.com\/upgrade\?ws=1/);
	assert.doesNotMatch(text, /retry/i);

	await client.close();
});
