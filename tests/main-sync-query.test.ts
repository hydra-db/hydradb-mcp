import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { HydraDB } from "../src/hydra/index.js";
import { createHydraDBServer } from "../src/server.js";

for (const layout of ["split", "unified"] as const) {
	for (const format of ["structured", "markdown"] as const) {
		for (const includeSql of [false, true]) {
			test(`${layout} ${format} queries keep table SQL ${includeSql}, canonical overrides and metadata together`, async () => {
				const requests: Record<string, unknown>[] = [];
				const warning = { code: "table-warning", message: "Synthetic table warning" };
				const fetchFn: typeof fetch = async (input, init) => {
					assert.equal(new URL(String(input)).pathname, "/query");
					requests.push(JSON.parse(String(init?.body)));
					const data = format === "markdown" ? "Synthetic table answer" : {
						chunks: [], tabular_data: { status: "ok", records: [{ amount: 7 }], ...(includeSql ? { sql: "SELECT 7 AS amount" } : {}) },
					};
					return Response.json({ success: true, data, meta: { request_id: "table-query-request", warnings: [warning] } });
				};
				const hydra = new HydraDB({ token: "synthetic-key", database: "db", collection: "notes", baseUrl: "https://api.test", maxRetries: 0, fetchFn });
				hydra.databases.recordLayout("db", layout);
				const server = createHydraDBServer(hydra);
				const [ct, st] = InMemoryTransport.createLinkedPair();
				const client = new Client({ name: "main-sync-query", version: "0" });
				await Promise.all([server.connect(st), client.connect(ct)]);
				try {
					const result = await client.callTool({ name: "hydradb_query", arguments: {
						query: "amount", database: "db", collection: "notes", structured: true,
						response_format: format, query_explicit_relations: false, additional_graph_context: "",
						include_table_sql: includeSql, table_limit: 5,
					} });
					assert.equal(result.isError, undefined, JSON.stringify(result.content));
					assert.equal(requests.length, 1);
					assert.equal(requests[0]?.include_table_sql, includeSql);
					assert.equal(requests[0]?.table_limit, 5);
					assert.equal(requests[0]?.query_explicit_relations, false);
					assert.equal(requests[0]?.additional_graph_context, "");
					assert.equal("query_forceful_relations" in requests[0]!, false);
					assert.equal("additional_context" in requests[0]!, false);
					assert.equal(requests[0]?.type, layout === "split" ? "all" : undefined);
					assert.equal(result.structuredContent?.request_id, "table-query-request");
					assert.deepEqual(result.structuredContent?.warnings, [warning]);
					if (format === "structured") {
						assert.deepEqual((result.structuredContent?.tabular_data as { records: unknown[] }).records, [{ amount: 7 }]);
						if (includeSql) assert.match(JSON.stringify(result.content), /SELECT 7 AS amount/);
					} else assert.match(JSON.stringify(result.content), /Synthetic table answer/);
				} finally {
					await client.close();
					await server.close();
				}
			});
		}
	}
}

test("unified deletes require a confirmed count and are not retried after an ambiguous failure", async () => {
	for (const status of [200, 500]) {
		let calls = 0;
		const fetchFn: typeof fetch = async () => {
			calls++;
			return Response.json({ success: true, data: {} }, { status });
		};
		const hydra = new HydraDB({ token: "synthetic-key", database: "db", collection: "notes", baseUrl: "https://api.test", maxRetries: 3, fetchFn });
		await assert.rejects(() => hydra.context.delete({ kind: "unified", ids: ["item"] }));
		assert.equal(calls, 1);
	}
});

test("app knowledge still refuses an unconfirmed write with an explicit empty ACL", async () => {
	let calls = 0;
	const fetchFn: typeof fetch = async () => {
		calls++;
		return Response.json({ success: true, data: { success: true } });
	};
	const hydra = new HydraDB({ token: "synthetic-key", database: "db", collection: "notes", baseUrl: "https://api.test", maxRetries: 3, fetchFn });
	await assert.rejects(() => hydra.context.ingest({ kind: "knowledge", appKnowledge: [{ kind: "message", fields: { body: "text" }, acl: [] }] }), /does not confirm the write/);
	assert.equal(calls, 1);
});
