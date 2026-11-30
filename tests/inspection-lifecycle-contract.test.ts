import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { HydraDBClient } from "@hydradb/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { HydraDB } from "../src/hydra/index.js";
import { createHydraDBServer } from "../src/server.js";

async function fixture(t: TestContext, status = 200) {
	const calls: URL[] = [];
	const forms: FormData[] = [];
	const fetchFn: typeof fetch = async (input, init) => {
		const url = new URL(String(input));
		calls.push(url);
		if (init?.body instanceof FormData) forms.push(init.body);
		const data = url.pathname === "/context/inspect"
			? { success: true, content: "Contract fixture" }
			: url.pathname === "/context/ingest"
				? { success: true, success_count: 1, failed_count: 0, results: [] }
				: { database: "archive", status: "deletion_scheduled" };
		const body = status === 409
			? { success: false, error: { code: "DATABASE_MAPPING_CONFLICT", message: "Check the current database mapping before retrying deletion." } }
			: { success: true, data };
		return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	};
	const config = { token: "synthetic-token", database: "work", baseUrl: "https://offline.invalid", maxRetries: 2 };
	const sdk = new HydraDBClient({ token: config.token, baseUrl: config.baseUrl, fetch: fetchFn, maxRetries: 0 });
	const hydra = new HydraDB(config, sdk);
	const server = createHydraDBServer(hydra);
	const client = new Client({ name: "inspection-lifecycle-contract", version: "1" });
	const [ct, st] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(st), client.connect(ct)]);
	t.after(async () => { await client.close(); await server.close(); });
	return { calls, forms, client, hydra };
}

test("inspection expiry rejects values outside the published bounds before transport", async (t) => {
	const { client, calls } = await fixture(t);
	for (const expiry of [1, 59, 604801, 60.5]) {
		const result = await client.callTool({ name: "hydradb_inspect", arguments: { id: "source", mode: "url", expiry_seconds: expiry } });
		assert.equal(result.isError, true, String(expiry));
	}
	assert.equal(calls.length, 0);
});

test("inspection expiry preserves both inclusive wire boundaries", async (t) => {
	const { client, calls } = await fixture(t);
	for (const expiry of [60, 604800]) {
		const result = await client.callTool({ name: "hydradb_inspect", arguments: { id: "source", mode: "content", expiry_seconds: expiry } });
		assert.equal(result.isError, undefined, JSON.stringify(result));
		assert.equal(calls.at(-1)?.searchParams.get("expiry_seconds"), String(expiry));
	}
});

test("database mapping conflicts are never automatically retried", async (t) => {
	const { hydra, calls } = await fixture(t, 409);
	await assert.rejects(() => hydra.databases.delete("archive"), /Check the current database mapping/);
	assert.equal(calls.length, 1);
});

test("database cleanup acceptance preserves its asynchronous status", async (t) => {
	const { client, calls } = await fixture(t, 202);
	const result = await client.callTool({ name: "hydradb_database_delete", arguments: { database: "archive" } });
	assert.equal(result.isError, undefined, JSON.stringify(result));
	assert.deepEqual(result.structuredContent, { database: "archive", status: "deletion_scheduled", message: null });
	const text = result.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
	assert.match(text, /asynchronous|background cleanup/i);
	assert.doesNotMatch(text, /database .* (?:has been |was )?deleted/i);
	assert.equal(calls.length, 1);
});

test("explicit graph entity IDs survive MCP and SDK multipart serialization", async (t) => {
	const { client, forms } = await fixture(t);
	for (const kind of ["memory", "knowledge"]) {
		for (const id of ["tenant:用户", "é".repeat(128)]) {
			const graph = { entities: { explicit: { id, name: "Ada", type: "person" }, inferred: { name: "Grace", type: "person" } }, relations: [] };
			const result = await client.callTool({ name: "hydradb_ingest", arguments: { kind, text: "Context", source_id: "source", graph } });
			assert.equal(result.isError, undefined, JSON.stringify(result));
			assert.deepEqual(JSON.parse(String(forms.at(-1)?.get("graph_payload"))), { source: graph });
		}
	}
});

test("invalid explicit graph entity IDs are rejected without ingestion", async (t) => {
	const { client, calls } = await fixture(t);
	for (const id of ["", " id", "id ", "bad\nid", "é".repeat(129)]) {
		const result = await client.callTool({ name: "hydradb_ingest", arguments: { text: "Context", source_id: "source", graph: { entities: { node: { id, name: "Ada", type: "person" } }, relations: [] } } });
		assert.equal(result.isError, true, JSON.stringify(id));
	}
	assert.equal(calls.length, 0);
});
