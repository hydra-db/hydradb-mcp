import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { HydraDBClient } from "@hydradb/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { HydraDB } from "../src/hydra/index.js";
import { createHydraDBServer } from "../src/server.js";

async function fixture(t: TestContext, providers: unknown[], collections: Record<string, unknown>, collection?: string) {
	const calls: string[] = [];
	const fetchFn: typeof fetch = async (input) => {
		const path = new URL(String(input)).pathname;
		calls.push(path);
		if (path === "/connectors/providers") return Response.json({ providers });
		if (path === "/databases/collections") return Response.json({ success: true, data: { database: "db", collections: ["docs", "byog"], ...collections } });
		if (path === "/databases/stats") return Response.json({ success: true, data: { database: "db" } });
		throw new Error(`Unexpected offline route ${path}`);
	};
	const config = { token: "synthetic-token", database: "db", collection, baseUrl: "https://offline.invalid", maxRetries: 0 };
	const sdk = new HydraDBClient({ token: config.token, baseUrl: config.baseUrl, fetch: fetchFn, maxRetries: 0 });
	const hydra = new HydraDB(config, sdk);
	const server = createHydraDBServer(hydra);
	const client = new Client({ name: "discovery-contract", version: "1" });
	const [ct, st] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(st), client.connect(ct)]);
	t.after(async () => { await client.close(); await server.close(); });
	return { client, hydra, calls };
}

for (const key of ["open_for_use", "openForUse"]) {
	test(`provider discovery preserves ${key} true, false and absence without exposing extras`, async (t) => {
		const { client, hydra, calls } = await fixture(t, [
			{ provider: "open", supported: true, [key]: true, provider_secret: "must-not-leak" },
			{ provider: "request", supported: true, [key]: false },
			{ provider: "legacy", supported: true },
		], {});
		const catalog = await hydra.connectors.listProviders();
		assert.equal(catalog.providers[0]?.openForUse, true);
		assert.equal(catalog.providers[1]?.openForUse, false);
		assert.equal(Object.hasOwn(catalog.providers[2]!, "openForUse"), false);
		const result = await client.callTool({ name: "hydradb_connector_provider_list", arguments: {} });
		assert.equal(result.isError, undefined, JSON.stringify(result));
		assert.deepEqual(result.structuredContent?.providers, [
			{ provider: "open", supported: true, open_for_use: true },
			{ provider: "request", supported: true, open_for_use: false },
			{ provider: "legacy", supported: true },
		]);
		assert.match(JSON.stringify(result.content), /request-only/);
		assert.doesNotMatch(JSON.stringify(result), /must-not-leak/);
		assert.deepEqual(calls, ["/connectors/providers", "/connectors/providers"]);
	});
}

test("provider availability is validated, not guessed from truthiness", async (t) => {
	const { hydra } = await fixture(t, [{ provider: "bad", open_for_use: "false" }], {});
	await assert.rejects(() => hydra.connectors.listProviders(), /Invalid successful connector provider list response:[\s\S]*Expected boolean/);
});

for (const key of ["graph_collections", "graphCollections"]) {
	test(`collection discovery retains ${key} and does not promise graph search`, async (t) => {
		const { client } = await fixture(t, [], { [key]: ["byog", "not-listed"] });
		const result = await client.callTool({ name: "hydradb_list_collections", arguments: {} });
		assert.equal(result.isError, undefined, JSON.stringify(result));
		assert.deepEqual(result.structuredContent?.collections, ["docs", "byog"]);
		assert.deepEqual(result.structuredContent?.graph_collections, ["byog"]);
		const text = JSON.stringify(result.content);
		assert.match(text, /hydradb_graph_query/);
		assert.doesNotMatch(text, /names none covers every collection listed here/);
		assert.doesNotMatch(JSON.stringify(result), /not-listed/);
	});
}

test("collection discovery preserves omitted and explicitly empty graph metadata", async (t) => {
	const { client } = await fixture(t, [], {});
	const omitted = await client.callTool({ name: "hydradb_list_collections", arguments: {} });
	assert.equal(omitted.isError, undefined);
	assert.equal(Object.hasOwn(omitted.structuredContent!, "graph_collections"), false);
	const emptyFixture = await fixture(t, [], { graph_collections: [] });
	const empty = await emptyFixture.client.callTool({ name: "hydradb_list_collections", arguments: {} });
	assert.equal(empty.isError, undefined);
	assert.deepEqual(empty.structuredContent?.graph_collections, []);
});

test("malformed graph collection metadata is not silently treated as managed", async (t) => {
	const { client } = await fixture(t, [], { graph_collections: [17] });
	const result = await client.callTool({ name: "hydradb_list_collections", arguments: {} });
	assert.equal(result.isError, true);
});

test("a graph default is identified without silently changing the configured scope", async (t) => {
	const { client } = await fixture(t, [], { graph_collections: ["byog"] }, "byog");
	const result = await client.callTool({ name: "hydradb_list_collections", arguments: {} });
	assert.equal(result.isError, undefined, JSON.stringify(result));
	assert.equal(result.structuredContent?.default, "byog");
	const text = JSON.stringify(result.content);
	assert.match(text, /is a BYOG graph collection/);
	assert.match(text, /Pass a managed collection explicitly/);
});
