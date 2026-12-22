/**
 * What the tools tell an agent, where it was wrong (OSS-121, OSS-124, OSS-125,
 * OSS-133, ENG-5596). Agents act on this text, so each test pins one claim to
 * the behaviour it describes.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { HydraDBError } from "@hydradb/sdk";
import type { HydraDBClient } from "@hydradb/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";

import { type JsonValue, jsonValue } from "../src/adapters.js";
import { SERVER_INSTRUCTIONS, TOOL_DESCRIPTIONS } from "../src/descriptions.js";
import { MAX_QUERY_RESPONSE_BYTES } from "../src/hydra/graph.js";
import { GraphResource, HydraDB, HydraWrapperError } from "../src/hydra/index.js";
import type { GraphRow } from "../src/hydra/index.js";
import { restHintsToTools } from "../src/rest-hints.js";
import { createHydraDBServer } from "../src/server.js";
import { TOOL_NAMES } from "../src/tool-names.js";

/** Request fields as the wrapper hands them to the SDK; it leaves unset ones `undefined`. */
type Fields = { [key: string]: JsonValue | undefined };

type Call = { method: string; args: Fields };

/** What a faked SDK method answers: a payload, or an error to throw. */
type Answer = JsonValue | Error;

/** Each SDK method answers with `respond(method, args)`; every call is recorded. */
function mockHydra(respond: (method: string, args: Fields) => Answer) {
	const calls: Call[] = [];

	const method = (name: string) => async (args: Fields = {}) => {
		calls.push({ method: name, args });

		const data = respond(name, args);

		if (data instanceof Error) throw data;

		return { data, success: true, meta: { requestId: "req-1" } };
	};

	const sdk = {
		query: method("query"),
		context: {
			ingest: method("ingest"),
			relations: method("relations"),
			status: method("status"),
			list: method("list"),
			delete: method("delete"),
		},
		databases: {
			create: method("databaseCreate"),
			delete: method("databaseDelete"),
			stats: method("stats"),
			collections: method("collections"),
		},
	};

	// SAFETY: every SDK method these tests reach is present, and each answers with the SDK's `{ data, success }` envelope.
	const hydra = new HydraDB({ token: "t", database: "db_test", collection: "col_test" }, sdk as HydraDBClient);

	// The subgraph read takes the raw HTTP path, so it is stubbed on the resource.
	Object.assign(hydra.context, {
		subgraph: async (args: Fields) => {
			calls.push({ method: "subgraph", args });

			return respond("subgraph", args);
		},
	});

	return { hydra, calls };
}

const toolResult = z.object({
	content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
	structuredContent: z.record(jsonValue).optional(),
	isError: z.boolean().optional(),
});

async function call(hydra: HydraDB, name: string, args: Fields, graph?: boolean) {
	const server = createHydraDBServer(
		hydra,
		graph ? { database: "graph_db", collection: "graph_col", enabled: true } : undefined,
	);

	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: "test", version: "0.0.0" });

	await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

	try {
		// Discover first, as real clients do: the client then validates every
		// result against the tool's declared outputSchema.
		await client.listTools();

		// Through JSON, as on a real transport: the in-memory one keeps a key whose value is undefined.
		const wire: string = JSON.stringify(await client.callTool({ name, arguments: args }));
		const result = toolResult.parse(JSON.parse(wire));

		return {
			text: result.content[0]?.text ?? "",
			structured: result.structuredContent ?? {},
			isError: result.isError === true,
		};
	} finally {
		await client.close();
	}
}

const kindOf = (c: Call) => c.args.kind ?? c.args.type;

// --- OSS-121: kind defaults ---

const subgraphResult = (sources: JsonValue[]) => ({
	seed_source_id: "m1",
	sources,
	relations: [],
	auxiliary_relations: [],
	is_truncated: false,
	auxiliary_truncated: false,
	max_depth_reached: 0,
	success: true,
	message: "ok",
});

test("hydradb_subgraph finds a memory id when kind is not given", async () => {
	const { hydra, calls } = mockHydra((_m, args) =>
		subgraphResult(args.kind === "memory" ? [{ source_id: "m1", depth: 0, title: "Note" }] : []),
	);

	const { text, structured, isError } = await call(hydra, TOOL_NAMES.SUBGRAPH, { id: "m1" });

	assert.equal(isError, false);
	assert.deepEqual(calls.map(kindOf), [undefined, "memory"]);
	assert.match(text, /m1 is a memory, so this is the memory graph/);
	assert.doesNotMatch(text, /No item with id/);
	assert.equal(structured.kind, "memory");
	assert.equal(structured.member_count, 1);
});

test("hydradb_subgraph with an explicit kind reads only that family and names the other", async () => {
	const { hydra, calls } = mockHydra(() => subgraphResult([]));

	const { text } = await call(hydra, TOOL_NAMES.SUBGRAPH, { id: "m1", kind: "knowledge" });

	assert.deepEqual(calls.map(kindOf), ["knowledge"]);
	assert.match(text, /was found as knowledge/);
	assert.match(text, /If the id is a memory, leave `kind` unset or pass kind: "memory"/);
});

test("hydradb_subgraph with no kind says it looked in both families when neither has the id", async () => {
	const { hydra, calls } = mockHydra(() => subgraphResult([]));

	const { text } = await call(hydra, TOOL_NAMES.SUBGRAPH, { id: "nope" });

	assert.deepEqual(calls.map(kindOf), [undefined, "memory"]);
	assert.match(text, /No item with id nope was found in knowledge or in memory/);
});

const triplet = (from: string, predicate: string, to: string) => ({
	source: { name: from, type: "person", entityId: `e-${from}` },
	target: { name: to, type: "organization", entityId: `e-${to}` },
	chunkId: `chunk-${from}`,
	relations: [{ canonicalPredicate: predicate, timestamp: "2026-10-01T00:00:00Z", context: "" }],
});

test("hydradb_relations falls back to the memory graph for an id and pages it there", async () => {
	const { hydra, calls } = mockHydra((_m, args) =>
		args.type === "memory"
			? { relations: [triplet("Priya", "leads", "Atlas")], isTruncated: true, nextCursor: 42 }
			: { relations: [], isTruncated: false },
	);

	const { text, structured } = await call(hydra, TOOL_NAMES.RELATIONS, { id: "m1" });

	assert.deepEqual(calls.map(kindOf), [undefined, "memory"]);
	assert.match(text, /1 relation for m1/);
	assert.match(text, /These are memory-graph relations/);
	assert.match(text, /pass cursor=42 with kind: "memory"/);
	assert.equal(structured.kind, "memory");
	assert.equal(z.object({ kind: z.string() }).parse(structured.next_args).kind, "memory");
});

test("hydradb_relations does not fall back on a later page or with an explicit kind", async () => {
	const { hydra, calls } = mockHydra(() => ({ relations: [], isTruncated: false }));

	await call(hydra, TOOL_NAMES.RELATIONS, { id: "m1", cursor: 5 });
	await call(hydra, TOOL_NAMES.RELATIONS, { id: "m1", kind: "knowledge" });

	assert.deepEqual(calls.map(kindOf), [undefined, "knowledge"]);
});

test("hydradb_relations for a collection says it read the knowledge graph only", async () => {
	const { hydra } = mockHydra(() => ({ relations: [triplet("Lena", "owns", "Orion")], isTruncated: false }));

	const { text } = await call(hydra, TOOL_NAMES.RELATIONS, {});

	assert.match(text, /This is the knowledge graph only\. Memories have their own graph: pass kind: "memory"/);
});

test("hydradb_relations for a collection with kind unset stays on the knowledge graph", async () => {
	// Memory has relations, knowledge has none: the documented answer is still the knowledge graph.
	const { hydra, calls } = mockHydra((_m, args) =>
		args.type === "memory"
			? { relations: [triplet("Priya", "leads", "Atlas")], isTruncated: false }
			: { relations: [], isTruncated: false },
	);

	const { text, structured } = await call(hydra, TOOL_NAMES.RELATIONS, {});

	assert.deepEqual(calls.map(kindOf), [undefined]);
	assert.match(text, /No graph relations for this collection in the knowledge graph \(memories have their own graph: pass kind: "memory"\)/);
	assert.equal(structured.kind, null);
});

test("hydradb_relations with an explicit kind names the graph it did not read", async () => {
	const { hydra } = mockHydra(() => ({ relations: [], isTruncated: false }));

	const { text } = await call(hydra, TOOL_NAMES.RELATIONS, { id: "m1", kind: "memory" });

	assert.match(text, /in the memory graph \(the knowledge graph was not read: pass kind: "knowledge" for it\)/);
});

test("hydradb_subgraph reports a failed memory read as a failure, not as 'not found'", async () => {
	const { hydra } = mockHydra((_m, args) =>
		args.kind === "memory" ? { ...subgraphResult([]), success: false, message: "graph unavailable" } : subgraphResult([]),
	);

	const { text, isError } = await call(hydra, TOOL_NAMES.SUBGRAPH, { id: "m1" });

	assert.equal(isError, true);
	assert.match(text, /knowledge has no item with this id, and the memory read failed: graph unavailable/);
	assert.doesNotMatch(text, /No item with id/);
});

test("hydradb_graph_query passes the declared output schema with zero rows too", async () => {
	const hydra = mockGraph(async () => []);

	const { structured, isError } = await call(hydra, TOOL_NAMES.GRAPH_QUERY, { query: "MATCH (n:None) RETURN n.id AS id" }, true);

	assert.equal(isError, false);
	assert.equal(structured.rows_shown, 0);
	assert.equal(structured.truncated, false);
});

test("hydradb_query shows each chunk's kind, so the id can go to a tool that takes one", async () => {
	const { hydra } = mockHydra(() => ({
		chunks: [
			{ id: "m1", sourceType: "memory", chunkContent: "Priya leads Atlas.", relevancyScore: 0.9 },
			{ id: "d1", sourceType: "document", chunkContent: "Orion runbook.", relevancyScore: 0.5 },
			{ id: "x1", chunkContent: "No type sent.", relevancyScore: 0.4 },
		],
	}));

	const { text } = await call(hydra, TOOL_NAMES.QUERY, { query: "who leads atlas" });

	assert.match(text, /\[id: m1\] {2}kind: memory/);
	assert.match(text, /\[id: d1\] {2}kind: knowledge/);
	assert.match(text, /\[id: x1\] {2}\(40%\)/, "no kind is claimed when the API sent none");
	assert.match(text, /Pass the `kind` shown next to the id to hydradb_delete, hydradb_subgraph and hydradb_relations/);
});

// --- OSS-124: graph_creation is searchable ---

test("hydradb_status says graph_creation is searchable and only processing is not", async () => {
	const { hydra } = mockHydra(() => ({
		statuses: [
			{ id: "a", indexingStatus: "processing" },
			{ id: "b", indexingStatus: "graph_creation" },
			{ id: "c", indexingStatus: "completed" },
		],
	}));

	const { text, structured } = await call(hydra, TOOL_NAMES.STATUS, { ids: ["a", "b", "c"] });

	assert.match(text, /1 still indexing — not yet searchable/);
	assert.match(text, /1 in graph_creation — already searchable with hydradb_query/);
	assert.deepEqual(structured.statuses, [
		{ id: "a", status: "processing", searchable: false, graph_complete: false },
		{ id: "b", status: "graph_creation", searchable: true, graph_complete: false },
		{ id: "c", status: "completed", searchable: true, graph_complete: false },
	]);
});

test("hydradb_status with everything in graph_creation does not say 'not yet searchable'", async () => {
	const { hydra } = mockHydra(() => ({ statuses: [{ id: "b", indexingStatus: "graph_creation" }] }));

	const { text } = await call(hydra, TOOL_NAMES.STATUS, { ids: ["b"] });

	assert.doesNotMatch(text, /not yet searchable/);
	assert.match(text, /Do not wait for these before you query/);
});

// --- OSS-125: descriptions and error texts ---

test("a batch ingest puts every item id in the text, not only in structuredContent", async () => {
	const { hydra } = mockHydra(() => ({
		success: true,
		successCount: 2,
		failedCount: 0,
		results: [
			{ id: "k1", status: "queued" },
			{ id: "k2", status: "queued" },
		],
	}));

	const { text } = await call(hydra, TOOL_NAMES.INGEST, {
		items: [{ text: "one", source_id: "k1" }, { text: "two", source_id: "k2" }],
	});

	assert.match(text, /Stored 2 item\(s\); rejected 0\.\nIds by item:\n {2}items\[0\]: k1 \(queued\)\n {2}items\[1\]: k2 \(queued\)/);
});

test("hydradb_database_stats says a row is a chunk, not a document", async () => {
	const { hydra } = mockHydra(() => ({
		database: "db_test",
		knowledgeCollection: { rowCount: 23 },
		memoryCollection: { rowCount: 1 },
	}));

	const { text, structured } = await call(hydra, TOOL_NAMES.DATABASE_STATS, {});

	assert.match(text, /23 knowledge row\(s\); 1 memory row\(s\), across all its collections/);
	assert.match(text, /A row is one stored chunk, not one document or memory/);
	assert.match(text, /use the `total` of hydradb_list/);
	assert.equal(structured.knowledge_rows, 23, "the structured keys are unchanged");
});

test("hydradb_list_collections puts the database-wide counts on their own line", async () => {
	const { hydra } = mockHydra((m) =>
		m === "stats"
			? { database: "db_test", knowledgeCollection: { rowCount: 23 }, memoryCollection: { rowCount: 1 } }
			: { collections: ["a", "b"] },
	);

	const { text } = await call(hydra, TOOL_NAMES.LIST_COLLECTIONS, {});

	assert.match(text, /- b\n(?:.*\n)*?Whole database "db_test" \(all collections together\): 23 knowledge row\(s\), 1 memory row\(s\)\. A row is one stored chunk/);
	assert.doesNotMatch(text, /- b {2}Database-wide/);
});

test("hydradb_database_create refuses a name the API refuses, and names the rule", async () => {
	const { hydra, calls } = mockHydra(() => ({ database: "x", status: "accepted" }));

	const { text, isError } = await call(hydra, TOOL_NAMES.DATABASE_CREATE, { database: "Bad Name!" });

	assert.equal(isError, true);
	assert.match(text, /lowercase letters, digits, '-' and '_'/);
	assert.equal(calls.length, 0, "nothing was sent");
});

test("hydradb_database_create points to the readiness tool, not the REST endpoint", async () => {
	const { hydra } = mockHydra(() => ({
		database: "invoices",
		status: "accepted",
		message: "Database creation started in the background. Use GET /databases/status?database=... to check progress.",
	}));

	const { structured } = await call(hydra, TOOL_NAMES.DATABASE_CREATE, { database: "invoices" });

	assert.equal(
		structured.message,
		"Database creation started in the background. Use hydradb_database_readiness to check progress.",
	);
});

test("an API error that names a REST endpoint reaches the agent naming the tool", async () => {
	const { hydra } = mockHydra(() =>
		new HydraDBError({
			statusCode: 404,
			body: {
				success: false,
				error: {
					code: "DATABASE_NOT_FOUND",
					message: "Database 'nope' not found. Use GET /databases to list active databases.",
				},
				meta: { request_id: "r-404" },
			},
		}),
	);

	const { text, isError } = await call(hydra, TOOL_NAMES.QUERY, { query: "q", database: "nope", collection: "c" });

	assert.equal(isError, true);
	assert.match(text, /Use hydradb_databases to list active databases\./);
	assert.doesNotMatch(text, /GET \/databases/);
});

test("restHintsToTools maps each REST next step to its tool", () => {
	const cases: [string, string][] = [
		["Use GET /databases to list active databases.", "Use hydradb_databases to list active databases."],
		["Use GET /databases/status?database=... to check progress.", "Use hydradb_database_readiness to check progress."],
		["Poll GET /databases/status?database=<database> until ready_for_ingestion is true.", "Poll hydradb_database_readiness until ready_for_ingestion is true."],
		["Wait until GET /databases/status reports ready_for_ingestion", "Wait until hydradb_database_readiness reports ready_for_ingestion"],
		["Retry DELETE /databases with the same database name.", "Retry hydradb_database_delete with the same database name."],
		[
			"fix: drop them from sub_tenant_ids, or query BYOG graph collections with POST /byog/query",
			"fix: drop them from `collections`, or query BYOG graph collections with hydradb_graph_query",
		],
		["Use POST /query for managed graph retrieval.", "Use hydradb_query for managed graph retrieval."],
		["Hydra DB /databases → 400: INVALID_INPUT", "Hydra DB /databases → 400: INVALID_INPUT"],
		[
			"A source with this file already exists. Set upsert=true to replace it.",
			"A source with this file already exists. Set `overwrite: true` to replace it.",
		],
	];

	for (const [api, shown] of cases) assert.equal(restHintsToTools(api), shown);
});

test("the ingest description no longer contradicts the ingest behaviour", () => {
	const ingest = z.record(z.string()).parse(TOOL_DESCRIPTIONS[TOOL_NAMES.INGEST].params);

	// is_markdown is refused with knowledge, so it must say so.
	assert.match(ingest.is_markdown!, /Memory only/);
	assert.match(ingest.is_markdown!, /rejected with kind "knowledge"/);
	// source_id works with knowledge, so it is not listed as memory-only.
	assert.doesNotMatch(ingest.kind!, /source_id except/);
	assert.match(ingest.kind!, /`source_id`, `title` and `metadata` work with both kinds/);
	// The collection default must agree with hydradb_list_collections: name one on writes.
	// The full collection text is on the tool or, with short tool schemas, in the server instructions.
	assert.match(`${ingest.collection!}\n${SERVER_INSTRUCTIONS}`, /always name\s+one on writes/);
});

test("the database_create description states the name rule", () => {
	const create = z.record(z.string()).parse(TOOL_DESCRIPTIONS[TOOL_NAMES.DATABASE_CREATE].params);

	assert.match(create.database!, /lowercase letters, digits, '-' and '_', at most 255 characters/);
});

// --- OSS-133 and ENG-5596: graph text and limits ---

function mockGraph(query: (q: string) => Promise<GraphRow[]>) {
	const { hydra } = mockHydra(() => ({ chunks: [] }));

	// Only `query` is reached by hydradb_graph_query.
	Object.assign(hydra, { graph: { query: (args: { query: string }) => query(args.query) } });

	return hydra;
}

test("the graph query description tells the truth about result size and indexes", () => {
	const body = TOOL_DESCRIPTIONS[TOOL_NAMES.GRAPH_QUERY].description;

	assert.doesNotMatch(body, /silently truncated server-side/);
	assert.match(body, /HydraDB does NOT cap results/);
	assert.match(body, /refuses to read a response larger than 16 MB/);
	assert.doesNotMatch(body, /Do not send index or constraint statements/);
	assert.match(body, /INDEX THE KEY BEFORE A BULK LOAD: send `CREATE INDEX FOR \(n:Person\) ON \(n\.id\)`/);
	assert.match(body, /CREATE INDEX FOR \(n:Person\) ON \(n\.id\) {3}\(once per label, before a bulk load\)/);
});

test("hydradb_graph_query bounds structured rows by size, and says so", async () => {
	const big = "x".repeat(30_000);
	const hydra = mockGraph(async () => Array.from({ length: 10 }, (_, i) => ({ id: i, blob: big })));

	const { structured } = await call(hydra, TOOL_NAMES.GRAPH_QUERY, { query: "MATCH (n) RETURN n.id AS id, n.blob AS blob" }, true);

	const rows = z.array(jsonValue).parse(structured.rows);

	assert.equal(structured.row_count, 10);
	assert.equal(rows.length, 3, "100,000 characters hold three 30,000-character rows");
	assert.equal(structured.rows_shown, 3);
	assert.equal(structured.truncated, true);
});

test("hydradb_graph_query adds the index advice to a write that ran out of time", async () => {
	const hydra = mockGraph(async () => {
		throw new HydraWrapperError(
			"Hydra DB /byog/query → 400: INVALID_INPUT: query exceeded the execution time budget; simplify it or add LIMIT",
			"/byog/query",
			{ status: 400 },
		);
	});

	const { text, isError } = await call(hydra, TOOL_NAMES.GRAPH_QUERY, { query: "UNWIND $e AS e MATCH (a:N {id: e.src}) RETURN 1" }, true);

	assert.equal(isError, true);
	assert.match(text, /server-side timeout/);
	assert.match(text, /LIMIT does not help: create the index once with `CREATE INDEX FOR \(n:Label\) ON \(n\.id\)`/);
});

test("the graph client stops reading a response past 16 MB instead of holding all of it", async () => {
	const original = globalThis.fetch;
	const chunk = new Uint8Array(1024 * 1024).fill(0x20);
	let pulled = 0;

	globalThis.fetch = async () =>
		new Response(
			new ReadableStream<Uint8Array>({
				pull(controller) {
					pulled++;

					// Far more than the cap: a reader that reads it all fails this test by its count.
					if (pulled > 200) controller.close();
					else controller.enqueue(chunk);
				},
			}),
			{ status: 200 },
		);

	try {
		const graph = new GraphResource({ token: "t", maxRetries: 0 });

		const failure = await graph
			.query({ database: "d", collection: "c", query: "UNWIND range(1, 50000000) AS x RETURN x" })
			.then(() => undefined, (error: Error) => error);

		assert.ok(failure instanceof HydraWrapperError);
		assert.match(failure.message, /the response is larger than 16 MB, so it was not read/);
		assert.match(failure.message, /HydraDB does not cap results/);

		assert.ok(pulled <= MAX_QUERY_RESPONSE_BYTES / chunk.byteLength + 3, `read ${pulled} MB`);
	} finally {
		globalThis.fetch = original;
	}
});

test("an oversized error response is a failure with its status, and claims nothing was applied", async () => {
	const original = globalThis.fetch;
	const chunk = new Uint8Array(1024 * 1024).fill(0x20);

	globalThis.fetch = async () =>
		new Response(
			new ReadableStream<Uint8Array>({
				pull(controller) {
					controller.enqueue(chunk);
				},
			}),
			{ status: 400 },
		);

	try {
		const graph = new GraphResource({ token: "t", maxRetries: 0 });

		const failure = await graph
			.query({ database: "d", collection: "c", query: "RETURN 1 AS x" })
			.then(() => undefined, (error: Error) => error);

		assert.ok(failure instanceof HydraWrapperError);
		assert.equal(failure.status, 400);
		assert.match(failure.message, /→ 400: the response is larger than 16 MB, so it was not read\. The request failed/);
		assert.doesNotMatch(failure.message, /has been applied/);
	} finally {
		globalThis.fetch = original;
	}
});

test("a graph response under the cap is read whole", async () => {
	const original = globalThis.fetch;

	globalThis.fetch = async () =>
		new Response(JSON.stringify({ success: true, data: [{ x: 1 }, { x: 2 }] }), { status: 200 });

	try {
		const graph = new GraphResource({ token: "t", maxRetries: 0 });

		assert.deepEqual(await graph.query({ database: "d", collection: "c", query: "RETURN 1 AS x" }), [{ x: 1 }, { x: 2 }]);
	} finally {
		globalThis.fetch = original;
	}
});

// --- OSS-205: database delete, E9003 and delete texts ---

test("hydradb_database_delete says the deletion is scheduled, not 'was deletion_scheduled'", async () => {
	const { hydra } = mockHydra(() => ({
		database: "old",
		status: "deletion_scheduled",
		message: "Database deletion scheduled.",
	}));

	const { text, structured } = await call(hydra, TOOL_NAMES.DATABASE_DELETE, { database: "old" });

	assert.match(text, /^Deletion of database "old" is scheduled\. Database deletion scheduled\.$/);
	assert.doesNotMatch(text, /was deletion_scheduled/);
	assert.equal(structured.status, "deletion_scheduled", "the structured status is unchanged");
});

test("an E9003 ingest refusal names the `overwrite` argument, not the API's upsert field", async () => {
	const { hydra } = mockHydra(() => ({
		success: true,
		successCount: 1,
		failedCount: 1,
		results: [
			{ id: "k2", source_id: "k2", status: "queued" },
			{
				id: "k1",
				source_id: "k1",
				status: "failed",
				error: "A source with this file already exists. Set upsert=true to replace it.",
			},
		],
	}));

	const { text, structured, isError } = await call(hydra, TOOL_NAMES.INGEST, {
		items: [{ text: "two", source_id: "k2" }, { text: "one", source_id: "k1" }],
		overwrite: false,
	});

	assert.equal(isError, false, "a partly failed batch is not an error result");
	assert.match(text, /k1: A source with this file already exists\. Set `overwrite: true` to replace it\./);
	assert.doesNotMatch(text, /upsert/);
	assert.doesNotMatch(JSON.stringify(structured), /upsert/, "the structured errors are rewritten too");
	assert.match(JSON.stringify(structured), /Set `overwrite: true` to replace it/);
});

test("a partial hydradb_delete names the ids it did not delete, with the right plural and a collection hint", async () => {
	const { hydra } = mockHydra(() => ({
		success: true,
		deletedCount: 1,
		results: [
			{ id: "m1", deleted: true },
			{ id: "ghost", deleted: false, error: "Memory not found or deletion failed" },
		],
	}));

	const { text, structured } = await call(hydra, TOOL_NAMES.DELETE, { ids: ["m1", "ghost"], kind: "memory", collection: "pages" });

	assert.match(text, /^Deleted 1 of 2 memories \(requested: m1, ghost\)\. Not deleted: ghost \(Memory not found or deletion failed\)\./);
	assert.doesNotMatch(text, /memorys/);
	assert.match(text, /looked only in collection "pages" of database "db_test"\. If an id is in another collection, call hydradb_list_collections with database: "db_test", then pass that `collection` and the same `database`\./);
	assert.equal(structured.partial, true);
});

test("a not-found hydradb_delete refusal says which collection it looked in", async () => {
	const { hydra } = mockHydra(() => ({
		success: false,
		deletedCount: 0,
		message: "No sources were deleted",
		results: [{ id: "k1", deleted: false, error: "Source not found or deletion failed" }],
	}));

	const { text, isError } = await call(hydra, TOOL_NAMES.DELETE, { id: "k1", kind: "knowledge" });

	assert.equal(isError, true);
	assert.match(text, /Could NOT delete source k1 — the server refused the request: Source not found or deletion failed\./);
	assert.match(text, /looked only in collection "col_test" of database "db_test"\. If the id is in another collection, call hydradb_list_collections with database: "db_test"/);
});

test("a partial hydradb_delete names a failed id whose result has only `error`", async () => {
	const { hydra } = mockHydra(() => ({
		success: true,
		deletedCount: 1,
		results: [{ id: "a", deleted: true }, { id: "b", error: "Source is still processing" }],
	}));

	const { text } = await call(hydra, TOOL_NAMES.DELETE, { ids: ["a", "b"], kind: "knowledge" });

	assert.match(text, /^Deleted 1 of 2 sources \(requested: a, b\)\. Not deleted: b \(Source is still processing\)\./);
});

test("the delete collection hint names a database that is not the connection default", async () => {
	const { hydra } = mockHydra(() => ({
		success: true,
		deletedCount: 0,
		results: [{ id: "k1", deleted: false, error: "Source not found or deletion failed" }],
	}));

	const { text } = await call(hydra, TOOL_NAMES.DELETE, { id: "k1", kind: "knowledge", database: "team", collection: "inbox" });

	assert.match(text, /looked only in collection "inbox" of database "team"\. If the id is in another collection, call hydradb_list_collections with database: "team", then pass that `collection` and the same `database`\./);
});
