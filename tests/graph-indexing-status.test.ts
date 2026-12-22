import assert from "node:assert/strict";
import { test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";

import { HydraDB } from "../src/hydra/index.js";
import { createHydraDBServer } from "../src/server.js";
import { TOOL_NAMES } from "../src/tool-names.js";

const states = ["pending", "committed", "empty", "failed", "superseded", "unverified"];
const toolResult = z.object({
	isError: z.boolean().optional(),
	content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
	structuredContent: z.object({ statuses: z.array(z.record(z.unknown())) }),
});

const cases = ["graph_indexing_status", "graphIndexingStatus"].flatMap((key) =>
	[...states, undefined, "future_state", "COMMITTED", true, 1, null].map((graph) => ({ key, graph, document: "completed" })),
).concat(["processing", "graph_creation", "errored"].map((document) => ({ key: "graph_indexing_status", graph: "committed", document })));

for (const { key, graph, document } of cases) {
	test(`${document} separates graph result ${key}=${JSON.stringify(graph)}`, async (t) => {
		const requests: string[] = [];
		t.mock.method(globalThis, "fetch", async (input: Request | string | URL) => {
			requests.push(String(input));
			return new Response(JSON.stringify({
				success: true,
				data: { statuses: [{ id: "source-1", indexing_status: document, [key]: graph, success: true }] },
				meta: {},
			}), { status: 200, headers: { "content-type": "application/json" } });
		});
		const hydra = new HydraDB({ token: "offline-key", database: "db", collection: "collection" });
		const server = createHydraDBServer(hydra);
		const client = new Client({ name: "graph-status-test", version: "1" });
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		try {
			await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
			const result = toolResult.parse(await client.callTool({ name: TOOL_NAMES.STATUS, arguments: { ids: ["source-1"] } }));
			assert.notEqual(result.isError, true);
			const structured = result.structuredContent;
			assert.deepEqual(structured.statuses, [{
				id: "source-1",
				status: document,
				searchable: document === "completed" || document === "graph_creation",
				graph_complete: document === "completed" && graph === "committed",
				...(typeof graph === "string" ? { graph_indexing_status: graph } : {}),
			}]);
			assert.equal(requests.length, 1);
			const url = new URL(requests[0]!);
			assert.equal(url.pathname, "/context/status");
			assert.equal(url.searchParams.get("database"), "db");
			assert.equal(url.searchParams.get("collection"), "collection");
			const text = result.content.map((part) => part.type === "text" ? part.text : "").join("\n");
			assert.match(text, /Only.*committed.*confirms.*graph/i);
			assert.ok(text.includes(typeof graph === "string" ? `graph: ${graph}` : "graph: unavailable"));
		} finally {
			await client.close();
			await server.close();
		}
	});
}

test("published SDK retains the new optional wire field without changing document outcome", async (t) => {
	t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({
		success: true,
		data: { statuses: states.map((state) => ({
			id: state, indexing_status: "completed", graph_indexing_status: state, success: true,
		})) },
		meta: {},
	}), { status: 200, headers: { "content-type": "application/json" } }));
	const result = await new HydraDB({ token: "offline-key", database: "db" }).context.ingestionStatus({ ids: states });
	assert.equal(result.statuses?.length, states.length);
	for (const [index, row] of (result.statuses ?? []).entries()) {
		assert.equal(row.indexingStatus, "completed");
		assert.equal(Reflect.get(row, "graph_indexing_status"), states[index]);
	}
});
