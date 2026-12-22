import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { HydraDBClient } from "@hydradb/sdk";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { HydraDB } from "../src/hydra/index.js";
import { createHydraDBServer } from "../src/server.js";

// OSS-206: prod `POST /query` with type "all" numbers the knowledge and the
// memory relation groups separately, so both families send `p_0`, `p_1`, ...
// Keyed by group id alone, the later relation replaced the earlier one, and a
// knowledge chunk showed a memory's facts. The fixture is the raw prod `data`
// object, sent through the real SDK and the real MCP server.
type WireData = {
	chunks: { chunk_uuid: string }[];
	graph_context: {
		chunk_relations: { group_id?: string; source_chunk_ids?: string[] }[];
		chunk_id_to_group_ids: Record<string, string[]>;
	};
};

const prodData = (): WireData =>
	JSON.parse(
		readFileSync(
			new URL("./fixtures/oss-206-query-all-duplicate-group-ids.json", import.meta.url),
			"utf8",
		),
	).data;

async function queryText(t: TestContext, data: WireData): Promise<string> {
	const fetchFn: typeof fetch = async (input) => {
		const url = new URL(String(input));

		if (url.pathname !== "/query") throw new Error(`Unexpected route ${url.pathname}`);

		return new Response(
			JSON.stringify({ success: true, data, meta: { request_id: "request-oss-206" } }),
			{ headers: { "content-type": "application/json" } },
		);
	};

	const cfg = { token: "synthetic-token", database: "synthetic-db", collection: "docs", baseUrl: "https://offline.invalid", maxRetries: 0 };
	const sdk = new HydraDBClient({ token: cfg.token, baseUrl: cfg.baseUrl, fetch: fetchFn, maxRetries: 0, timeoutInSeconds: 1 });
	const server = createHydraDBServer(new HydraDB(cfg, sdk));
	const client = new Client({ name: "oss-206-tests", version: "1" });
	const [ct, st] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(st), client.connect(ct)]);
	t.after(async () => { await client.close(); await server.close(); });

	const result = await client.callTool({ name: "hydradb_query", arguments: { query: "Which region is Zebra-8 in?", kind: "all", detail: "full" } });

	assert.equal(result.isError, undefined);

	return z
		.array(z.object({ type: z.string(), text: z.string().optional() }))
		.parse(result.content)
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

/** The "Graph Relations" lines rendered under the chunk with this source id. */
function relationsOf(text: string, sourceId: string): string[] {
	const section = text.split("\n---\n").find((s) => s.includes(`[id: ${sourceId}]`));

	assert.ok(section, `no chunk section for ${sourceId}`);
	const at = section.indexOf("Graph Relations:\n");

	if (at === -1) return [];

	return section
		.slice(at + "Graph Relations:\n".length)
		.split("\n")
		.filter((line) => line.startsWith("  ["))
		.map((line) => line.replace(/ \(as of .*$/, "").trim());
}

const EXPECTED = {
	"hunt-i2": ["[zebra-8 cluster] → located in → [ap-south-1]"],
	"hunt-i1": ["[zebra-7 cluster] → located in → [eu-west-2]"],
	"hunt-m1": ["[user] → prefers → [dark roast coffee]", "[user] → writes → [rust]"],
	"hunt-k1": [
		"[priya raman] → leads → [falcon payments project]",
		"[falcon payments project] → ships on → [2026-12-20]",
		"[falcon payments project] → uses → [postgres 16]",
	],
} satisfies Record<string, string[]>;

test("repeated group ids across knowledge and memory: each chunk shows only its own facts (prod shape)", async (t) => {
	const data = prodData();
	const ids = data.graph_context.chunk_relations.map((r) => r.group_id);

	assert.notEqual(new Set(ids).size, ids.length, "the fixture must repeat group ids");

	const text = await queryText(t, data);

	for (const [sourceId, facts] of Object.entries(EXPECTED)) {
		assert.deepEqual(relationsOf(text, sourceId), facts, `relations under ${sourceId}`);
	}
});

test("repeated group ids without source_chunk_ids: the indirect route picks the relation whose triplets name the chunk", async (t) => {
	// Older servers send no source_chunk_ids, so only chunk_id_to_group_ids and
	// the triplets' own chunk_id say where a relation belongs.
	const data = prodData();

	for (const relation of data.graph_context.chunk_relations) delete relation.source_chunk_ids;

	const text = await queryText(t, data);

	for (const [sourceId, facts] of Object.entries(EXPECTED)) {
		assert.deepEqual(relationsOf(text, sourceId), facts, `relations under ${sourceId}`);
	}
});

test("unique group ids: the rendered output is unchanged", async (t) => {
	// The same response with the memory groups renumbered p_5, p_6, which is
	// what the server sends once group ids are unique. The expected text is the
	// output of main @ 65cf1e4 for this input, byte for byte, plus the markers
	// around stored text. Their token is new for each answer, so it is masked.
	const data = prodData();
	const relations = data.graph_context.chunk_relations;

	relations[5]!.group_id = "p_5";
	relations[6]!.group_id = "p_6";
	data.graph_context.chunk_id_to_group_ids["hunt-m1_chunk_0000"] = ["p_5", "p_6"];

	const text = await queryText(t, data);
	const context = text.slice(text.indexOf("=== CONTEXT ==="), text.indexOf("\n---\nEach [id: …]"));

	const expected = readFileSync(new URL("./fixtures/oss-206-unique-group-ids.expected.txt", import.meta.url), "utf8");
	assert.equal(context.replace(/\r\n/g, "\n").replace(/\b[0-9a-f]{16}\b/g, "TOKEN"), expected.replace(/\r\n/g, "\n"));
});
