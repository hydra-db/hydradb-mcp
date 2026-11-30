/**
 * `hydradb_graph_query` over a direct connection to the graph engine (ENG-5204).
 *
 * The engine is played by a real HTTP server on loopback, so these tests cover
 * what actually goes on the wire — path, headers, body, paging fields — and
 * what the tool makes of each answer, including the refusals.
 */

import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { HydraDBClient } from "@hydradb/sdk";

// Debug logging on before the server module loads, so the token check below
// covers every log line the tool writes, not just the default level's.
process.env.HYDRADB_LOG_LEVEL = "DEBUG";

const { HydraDB, decodeCell, namespaceSegment } = await import("../src/hydra/index.js");

const { createHydraDBServer } = await import("../src/server.js");

const { resolveGraphDirectConfig } = await import("../src/config.js");

const { resolveRequestCredentials } = await import("../src/http-config.js");

const { TOOL_NAMES } = await import("../src/tool-names.js");

const TOKEN = "hdbg_cred01_s3cr3tS3cr3tS3cr3tS3cr3t";

const SECRET = "s3cr3tS3cr3tS3cr3tS3cr3t";

// --- A stand-in engine ---

interface Seen {
	method: string;
	url: string;
	headers: IncomingMessage["headers"];
	body: Record<string, unknown>;
}

type Reply = { status: number; body: unknown; headers?: Record<string, string> };

let seen: Seen[] = [];

let reply: (req: Seen) => Reply = () => ({ status: 200, body: page([], []) });

let engineUrl = "";

const engine = createServer((req: IncomingMessage, res: ServerResponse) => {
	let raw = "";
	req.on("data", (chunk) => {
		raw += chunk;
	});
	req.on("end", () => {
		const entry: Seen = {
			method: req.method ?? "",
			url: req.url ?? "",
			headers: req.headers,
			body: raw ? JSON.parse(raw) : {},
		};

		seen.push(entry);
		const { status, body, headers } = reply(entry);
		res.writeHead(status, {
			"content-type": typeof body === "string" ? "text/plain" : "application/json",
			...headers,
		});
		res.end(typeof body === "string" ? body : JSON.stringify(body));
	});
});

before(async () => {
	await new Promise<void>((resolve) => engine.listen(0, "127.0.0.1", resolve));
	engineUrl = `http://127.0.0.1:${(engine.address() as AddressInfo).port}`;
});

after(() => {
	engine.close();
});

beforeEach(() => {
	seen = [];
	reply = () => ({ status: 200, body: page([], []) });
});

function page(columns: string[], rows: unknown[][], extra: Record<string, unknown> = {}) {
	return {
		query_id: "http-query-01TEST",
		columns,
		rows,
		read_epoch: 7,
		next_cursor: null,
		bookmark: "sgk:1:aa",
		...extra,
	};
}

const str = (value: string) => ({ type: "string", value });

const int = (value: number) => ({ type: "integer", value });

// --- The server under test ---

/** A HydraDB whose `/byog` graph resource records calls, so a test can prove it was not used. */
function hydraWithByog() {
	const byogCalls: string[] = [];

	const sdk = {
		query: () => Promise.resolve({ data: { chunks: [] }, success: true }),
		context: {},
	} as unknown as HydraDBClient;

	const hydra = new HydraDB({ token: "sk_test_key01.apisecretapisecret", database: "mem_db" }, sdk);
	(hydra as { graph: unknown }).graph = {
		query: () => {
			byogCalls.push("query");

			return Promise.resolve([]);
		},
		createDatabase: (database: string) => {
			byogCalls.push(`createDatabase:${database}`);

			return Promise.resolve({ database, status: "ready" });
		},
		listCollections: () => {
			byogCalls.push("listCollections");

			return Promise.resolve(["people"]);
		},
		dropCollection: () => Promise.resolve({}),
		dropDatabase: () => Promise.resolve({ deleted: true }),
	};

	return { hydra, byogCalls };
}

/** `null` connects without a direct connection, so the `/byog` path serves the graph tools. */
async function connect(direct: Record<string, unknown> | null = {}) {
	const { hydra, byogCalls } = hydraWithByog();

	const server = createHydraDBServer(hydra, {
		enabled: true,
		database: "graph_db",
		collection: "graph_col",
		direct: direct ? { url: engineUrl, token: TOKEN, ...direct } : undefined,
	} as never);

	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: "test", version: "0.0.0" });
	await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

	return { client, byogCalls };
}

type Result = { content: { text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };

async function cypher(client: Client, args: Record<string, unknown>): Promise<Result> {
	return (await client.callTool({ name: TOOL_NAMES.GRAPH_QUERY, arguments: args })) as Result;
}

const textOf = (result: Result) => result.content.map((part) => part.text).join("\n");

/** Everything written to stderr (where the logger writes) while `run` runs. */
async function captureLogs<T>(run: () => Promise<T>): Promise<{ result: T; logs: string }> {
	const original = console.error;
	const lines: string[] = [];
	console.error = (...args: unknown[]) => {
		lines.push(args.map(String).join(" "));
	};

	try {
		const result = await run();

		return { result, logs: lines.join("\n") };
	} finally {
		console.error = original;
	}
}

// --- Success ---

test("a read goes to the engine's query endpoint with the token, and rows keep the /byog shape", async () => {
	reply = () => ({
		status: 200,
		body: page(["name", "age"], [[str("Ada"), int(36)], [str("Linus"), { type: "null" }]]),
	});
	const { client, byogCalls } = await connect();

	const result = await cypher(client, { query: "MATCH (p:Person) RETURN p.name AS name, p.age AS age" });

	assert.equal(result.isError, undefined);
	assert.equal(seen.length, 1);
	const [req] = seen;
	assert.equal(req!.method, "POST");
	assert.equal(req!.url, "/v1/graphs/default/query");
	assert.equal(req!.headers.authorization, `Bearer ${TOKEN}`);
	assert.equal(req!.headers["x-graph-namespace"], undefined, "a database token implies the namespace");
	assert.deepEqual(req!.body, {
		cell_id: "cell-0",
		query: "MATCH (p:Person) RETURN p.name AS name, p.age AS age",
		parameters: {},
		page_size: 100,
	});

	assert.deepEqual(result.structuredContent?.rows, [
		{ name: "Ada", age: 36 },
		{ name: "Linus", age: null },
	]);
	assert.equal(result.structuredContent?.row_count, 2);
	assert.deepEqual(result.structuredContent?.columns, ["name", "age"]);
	assert.equal(result.structuredContent?.next_cursor, null);
	assert.match(textOf(result), /2 row\(s\) from the token's graph database:/);
	assert.match(textOf(result), /1\. name: Ada \| age: 36/);
	assert.equal(byogCalls.length, 0, "the /byog path is not used");

	await client.close();
});

test("parameters, graph id and cell go out as configured", async () => {
	const { client } = await connect({ graphId: "social", cellId: "cell-3", database: "acme-graph" });

	await cypher(client, {
		query: "UNWIND $rows AS row MERGE (n {id: row.id}) SET n:Person, n.name = row.name",
		params: { rows: [{ id: 1, name: "Ada" }] },
		max_rows: 25,
	});

	assert.equal(seen[0]!.url, "/v1/graphs/social/query");
	assert.equal(seen[0]!.body.cell_id, "cell-3");
	assert.equal(seen[0]!.body.page_size, 25);
	assert.deepEqual(seen[0]!.body.parameters, { rows: [{ id: 1, name: "Ada" }] });

	await client.close();
});

test("a write with no RETURN reads as success, not as an empty graph", async () => {
	reply = () => ({ status: 200, body: page([], [], { read_epoch: null }) });
	const { client } = await connect({ database: "acme-graph" });

	const result = await cypher(client, { query: "MATCH (n:Person {id: 3}) DETACH DELETE n" });

	assert.match(textOf(result), /ran against acme-graph and returned 0 rows/);
	assert.match(textOf(result), /do not re-run it/);

	await client.close();
});

test("a collection becomes a child of the configured namespace, encoded as the engine encodes it", async () => {
	const { client } = await connect({ namespace: "default/YWNtZQ" });

	await cypher(client, { query: "MATCH (n) RETURN count(n) AS c", collection: "support tickets" });

	assert.equal(
		seen[0]!.headers["x-graph-namespace"],
		`default/YWNtZQ/${Buffer.from("support tickets").toString("base64url")}`,
	);
	assert.equal(namespaceSegment("acme"), "YWNtZQ");

	await client.close();
});

test("with a database token the database id is the path and a collection is a header", async () => {
	const { client } = await connect({ database: "gdb_aaaaaaaaaaaaaaaaaaaa" });

	await cypher(client, { query: "MATCH (n) RETURN n.id AS id", collection: "people" });

	assert.equal(seen[0]!.url, "/v1/graphs/gdb_aaaaaaaaaaaaaaaaaaaa/query");
	assert.equal(seen[0]!.headers["x-graph-collection"], "people");
	assert.equal(seen[0]!.headers["x-graph-namespace"], undefined, "the token implies the namespace");

	await cypher(client, { query: "MATCH (n) RETURN n.id AS id" });

	assert.equal(seen[1]!.headers["x-graph-collection"], undefined);

	await client.close();
});

test("a collection name a header cannot carry is refused before the network", async () => {
	const { client } = await connect({ database: "gdb_aaaaaaaaaaaaaaaaaaaa" });

	const result = await cypher(client, { query: "MATCH (n) RETURN n.id AS id", collection: "café" });

	assert.equal(result.isError, true);
	assert.match(textOf(result), /printable ASCII/);
	assert.equal(seen.length, 0);

	await client.close();
});

test("a call may name another graph database of the workspace by id, and nothing else", async () => {
	const { client } = await connect({ database: "gdb_aaaaaaaaaaaaaaaaaaaa" });

	await cypher(client, { query: "MATCH (n) RETURN n.id AS id" });
	assert.equal(seen[0]!.url, "/v1/graphs/gdb_aaaaaaaaaaaaaaaaaaaa/query", "no name is the connection's database");

	const other = await cypher(client, { query: "MATCH (n) RETURN n.id AS id", database: "gdb_bbbbbbbbbbbbbbbbbbbb" });
	assert.equal(other.isError, undefined);
	assert.equal(seen[1]!.url, "/v1/graphs/gdb_bbbbbbbbbbbbbbbbbbbb/query", "a workspace token reaches a database named by id");
	assert.equal(other.structuredContent?.database, "gdb_bbbbbbbbbbbbbbbbbbbb");

	// A name that is not an id could only address something other than a database.
	const named = await cypher(client, { query: "MATCH (n) RETURN n.id AS id", database: "../admin" });
	assert.equal(named.isError, true);
	assert.match(textOf(named), /is a graph database id \(it starts with gdb_\)/);
	assert.equal(seen.length, 2, "the refused call never reached the engine");

	// The engine, not this server, decides whether the token reaches the database.
	reply = () => ({
		status: 403,
		body: { error: { code: "permission_denied", message: "database credential cannot access the requested scope" } },
	});
	const denied = await cypher(client, { query: "MATCH (n) RETURN n.id AS id", database: "gdb_cccccccccccccccccccc" });
	assert.equal(denied.isError, true);
	assert.match(textOf(denied), /403/);

	await client.close();
});

// --- Paging ---

test("a result larger than max_rows pages with next_cursor and query_id", async () => {
	reply = (req) =>
		req.body.cursor == null
			? { status: 200, body: page(["id"], [[int(1)], [int(2)]], { query_id: "q-77", next_cursor: 8 }) }
			: { status: 200, body: page(["id"], [[int(3)]], { query_id: "q-77", next_cursor: null }) };
	const { client } = await connect();
	const query = "MATCH (n:Person) RETURN n.id AS id ORDER BY id";

	const first = await cypher(client, { query, max_rows: 2 });

	assert.equal(first.structuredContent?.next_cursor, 8);
	assert.equal(first.structuredContent?.query_id, "q-77");
	assert.match(textOf(first), /More rows remain/);
	assert.match(textOf(first), /cursor: 8 and query_id: "q-77"/);
	assert.match(textOf(first), /Request each page once/);

	const second = await cypher(client, { query, max_rows: 2, cursor: 8, query_id: "q-77" });

	assert.equal(seen.length, 2);
	assert.equal(seen[1]!.body.cursor, 8);
	assert.equal(seen[1]!.body.query_id, "q-77");
	assert.equal(seen[1]!.body.page_size, 2, "the page size is resent unchanged");
	assert.deepEqual(second.structuredContent?.rows, [{ id: 3 }]);
	assert.equal(second.structuredContent?.next_cursor, null);
	assert.doesNotMatch(textOf(second), /More rows remain/);
	assert.match(textOf(second), /\(continued\)/);

	await client.close();
});

test("a cursor without its query_id is refused before the network", async () => {
	const { client } = await connect();

	const result = await cypher(client, { query: "MATCH (n) RETURN n.id AS id", cursor: 8 });

	assert.equal(result.isError, true);
	assert.match(textOf(result), /Pass `cursor` and `query_id` together/);
	assert.equal(seen.length, 0);

	await client.close();
});

test("without a direct connection, cursor paging is refused and the /byog path is untouched", async () => {
	const { client, byogCalls } = await connect(null);

	const refused = await cypher(client, { query: "MATCH (n) RETURN n.id AS id", cursor: 1, query_id: "q" });
	assert.equal(refused.isError, true);
	assert.match(textOf(refused), /SKIP \$offset LIMIT \$limit/);

	await cypher(client, { query: "MATCH (n) RETURN n.id AS id" });
	assert.deepEqual(byogCalls, ["query"]);
	assert.equal(seen.length, 0, "nothing reached the engine");

	await client.close();
});

// --- Refusals ---

test("401: the token was not accepted, with what to do, and no retry", async () => {
	reply = () => ({
		status: 401,
		body: { error: { code: "unauthenticated", message: "valid bearer authentication is required" } },
		headers: { "www-authenticate": 'Bearer realm="slatedb-graph"' },
	});
	const { client } = await connect();

	const result = await cypher(client, { query: "MATCH (n) RETURN n.id AS id" });

	assert.equal(result.isError, true);
	assert.match(textOf(result), /→ 401: unauthenticated: /);
	assert.match(textOf(result), /missing, invalid, revoked or expired/);
	assert.match(textOf(result), /HYDRADB_GRAPH_TOKEN/);
	assert.equal(seen.length, 1);

	await client.close();
});

test("403: a request for another database names the cause and is not retried", async () => {
	reply = () => ({
		status: 403,
		body: { error: { code: "permission_denied", message: "graph scope acme/other is not granted" } },
	});
	const { client } = await connect();

	const result = await cypher(client, { query: "MATCH (n) RETURN n.id AS id" });

	assert.equal(result.isError, true);
	assert.match(textOf(result), /→ 403: permission_denied/);
	assert.match(textOf(result), /other than the one the token is bound to/);
	assert.match(textOf(result), /Do not send the same request again/);
	assert.equal(seen.length, 1);

	await client.close();
});

test("a write on a read-only token is refused clearly, once", async () => {
	reply = () => ({
		status: 403,
		body: { error: { code: "permission_denied", message: "token is read-only: writes are not permitted" } },
	});
	const { client } = await connect();

	const result = await cypher(client, {
		query: "UNWIND $rows AS row MERGE (n {id: row.id}) SET n:Person",
		params: { rows: [{ id: 1 }] },
	});

	assert.equal(result.isError, true);
	assert.match(textOf(result), /This token is read-only/);
	assert.match(textOf(result), /nothing was written/);
	assert.match(textOf(result), /Context graphs are read-only/);
	assert.equal(seen.length, 1, "a refused write is not sent twice");

	await client.close();
});

test("a syntax error says nothing changed", async () => {
	reply = () => ({
		status: 400,
		body: { error: { code: "invalid_request", message: "OpenCypher parse error: Invalid input 'R'" } },
	});
	const { client } = await connect();

	const result = await cypher(client, { query: "MATCH (n RETURN n" });

	assert.match(textOf(result), /parse error/);
	assert.match(textOf(result), /refused the query before running it, so nothing changed/);

	await client.close();
});

test("timeouts and exhausted budgets are reported, not retried", async () => {
	for (const [status, code] of [
		[408, "query_timeout"],
		[429, "resource_exhausted"],
	] as const) {
		seen = [];
		reply = () => ({ status, body: { error: { code, message: `${code} happened` } } });
		const { client } = await connect();

		const result = await cypher(client, { query: "MATCH (a)-[:KNOWS*1..9]->(b) RETURN b.id AS id" });

		assert.equal(result.isError, true);
		assert.match(textOf(result), new RegExp(`→ ${status}: ${code}`));
		assert.equal(seen.length, 1, `${status} is sent once: the engine may already have run it`);

		await client.close();
	}
});

test("the engine's bare 422 string is shown as text", async () => {
	reply = () => ({ status: 422, body: "Failed to deserialize the JSON body into the target type: missing field `cell_id`" });
	const { client } = await connect();

	const result = await cypher(client, { query: "MATCH (n) RETURN n.id AS id" });

	assert.match(textOf(result), /→ 422: Failed to deserialize/);

	await client.close();
});

test("a 200 that is not a page throws rather than reading as zero rows", async () => {
	reply = () => ({ status: 200, body: { data: [] } });
	const { client } = await connect();

	const result = await cypher(client, { query: "MATCH (n) RETURN n.id AS id" });

	assert.equal(result.isError, true);
	assert.match(textOf(result), /expected an object with `columns` and `rows` arrays/);

	await client.close();
});

test("an oversized request is refused before the network", async () => {
	const { client } = await connect();

	const result = await cypher(client, {
		query: "UNWIND $rows AS row MERGE (n {id: row.id}) SET n.blob = row.blob",
		params: { rows: Array.from({ length: 300 }, (_, id) => ({ id, blob: "x".repeat(1024) })) },
	});

	assert.equal(result.isError, true);
	assert.match(textOf(result), /over Hydra DB's 256 KiB limit/);
	assert.equal(seen.length, 0);

	await client.close();
});

test("the token never reaches the output or the logs, even when the engine echoes it", async () => {
	reply = (req) => ({
		status: 401,
		body: {
			error: {
				code: "unauthenticated",
				message: `rejected ${req.headers.authorization} (secret ${SECRET})`,
			},
		},
	});
	const { client } = await connect({ database: "acme-graph" });

	const { result, logs } = await captureLogs(() => cypher(client, { query: "MATCH (n) RETURN n.id AS id" }));

	const text = textOf(result);
	assert.ok(!text.includes(TOKEN), "the whole token is scrubbed");
	assert.ok(!text.includes(SECRET), "the secret half alone is scrubbed too");
	assert.match(text, /\[redacted\]/);
	assert.match(logs, /hydradb_graph_query: direct acme-graph/, "the debug log line was captured");
	assert.ok(!logs.includes(SECRET), "no log line carries the token");

	await client.close();
});

// --- hydradb_graph_admin and collections are unaffected ---

test("the admin and collection tools keep using the /byog path on a direct connection", async () => {
	const { client, byogCalls } = await connect();

	const created = (await client.callTool({
		name: TOOL_NAMES.GRAPH_ADMIN,
		arguments: { action: "create_database", database: "g2" },
	})) as Result;

	assert.equal(created.isError, undefined);

	const listed = (await client.callTool({ name: TOOL_NAMES.GRAPH_COLLECTIONS, arguments: {} })) as Result;
	assert.match(textOf(listed), /people/);

	assert.deepEqual(byogCalls, ["createDatabase:g2", "listCollections"]);
	assert.equal(seen.length, 0);

	await client.close();
});

// --- Cell decoding ---

test("typed cells decode into the values and entity shapes the renderer draws", () => {
	assert.equal(decodeCell({ type: "null" }), null);
	assert.equal(decodeCell({ type: "vertex_id", value: 2 }), 2);
	assert.equal(decodeCell({ type: "date", value: "2024-01-01" }), "2024-01-01");
	assert.deepEqual(decodeCell({ type: "list", value: [int(1), { type: "null" }] }), [1, null]);
	assert.deepEqual(decodeCell({ type: "map", value: { a: str("x") } }), { a: "x" });

	assert.deepEqual(
		decodeCell({ type: "node", value: { id: 1, labels: ["Person"], properties: { name: str("Ada") } } }),
		{ name: "Ada", id: 1, labels: ["Person"] },
	);
	assert.deepEqual(
		decodeCell({
			type: "relationship",
			value: {
				id: 9,
				start_node_id: 1,
				end_node_id: 2,
				relationship_type: "KNOWS",
				properties: { since: int(2020) },
			},
		}),
		{ since: 2020, id: 9, relation: "KNOWS", source_node_id: 1, target_node_id: 2 },
	);
	assert.deepEqual(
		decodeCell({
			type: "path",
			value: {
				nodes: [
					{ id: 1, labels: ["Person"], properties: { name: { String: "Ada" } } },
					{ id: 2, labels: ["Person"], properties: { born: { Date: 0 } } },
				],
				relationships: [{ id: null, edge_type: "KNOWS", src: 1, dst: 2, properties: {} }],
			},
		}),
		{
			nodes: [
				{ name: "Ada", id: 1, labels: ["Person"] },
				{ born: "1970-01-01", id: 2, labels: ["Person"] },
			],
			edges: [{ id: null, relation: "KNOWS", source_node_id: 1, target_node_id: 2 }],
		},
	);

	const unknown = { type: "graph_value", value: [1, 2, 3] };
	assert.deepEqual(decodeCell(unknown), unknown, "an unknown tag passes through as itself");
});

// --- Configuration ---

test("stdio: a token needs an endpoint, and the endpoint must be https off this machine", () => {
	assert.equal(resolveGraphDirectConfig({}, undefined), undefined);
	assert.throws(() => resolveGraphDirectConfig({}, TOKEN), /HYDRADB_GRAPH_URL is not set/);
	assert.throws(
		() => resolveGraphDirectConfig({ HYDRADB_GRAPH_URL: "http://graph.example.com" }, TOKEN),
		/must be an absolute https:\/\/ URL/,
	);

	assert.throws(
		() => resolveGraphDirectConfig({ HYDRADB_GRAPH_URL: "http://127.0.0.1:8443/" }, TOKEN),
		/without its database id/,
	);

	const local = resolveGraphDirectConfig(
		{ HYDRADB_GRAPH_URL: "http://127.0.0.1:8443/", HYDRADB_GRAPH_DATABASE: "gdb_aaaaaaaaaaaaaaaaaaaa" },
		TOKEN,
	);
	assert.equal(local?.url, "http://127.0.0.1:8443");
	assert.equal(local?.database, "gdb_aaaaaaaaaaaaaaaaaaaa");

	// A token that is not a database token (a self-hosted engine's own) names no database.
	const selfHosted = resolveGraphDirectConfig({ HYDRADB_GRAPH_URL: "http://127.0.0.1:8443/" }, "operator-token");
	assert.equal(selfHosted?.database, undefined);

	const full = resolveGraphDirectConfig(
		{
			HYDRADB_GRAPH_URL: "https://graph.example.com",
			HYDRADB_GRAPH_NAMESPACE: "default/YWNtZQ",
			HYDRADB_GRAPH_ID: "social",
			HYDRADB_GRAPH_CELL: "cell-2",
			HYDRADB_GRAPH_DATABASE: "acme-graph",
		},
		TOKEN,
	);

	assert.deepEqual(full, {
		url: "https://graph.example.com",
		token: TOKEN,
		namespace: "default/YWNtZQ",
		database: "acme-graph",
		graphId: "social",
		cellId: "cell-2",
	});
});

test("hosted: a caller's graph token comes from their header, never the operator's environment", () => {
	const env = {
		HYDRADB_GRAPH_URL: "https://graph.example.com",
		HYDRADB_GRAPH_TOKEN: "hdbg_operator_operatorsecretoperatorsecret",
		HYDRADB_GRAPH_NAMESPACE: "default/b3BlcmF0b3I",
		HYDRADB_GRAPH_DATABASE: "gdb_operatoroperatorxxxx",
		HYDRADB_API_KEY: "sk_live_op.opsecret",
		HYDRADB_DATABASE: "operator-db",
	};

	const withoutToken = resolveRequestCredentials(
		{ authorization: "Bearer sk_live_caller.callersecret", "x-hydradb-database": "caller-db" },
		env,
	);

	assert.ok(withoutToken.ok);
	assert.equal(withoutToken.credentials.graph.direct, undefined, "the operator's token is not inherited");
	assert.ok("direct" in withoutToken.credentials.graph, "the key is present, so it overrides the server's env read");

	const withToken = resolveRequestCredentials(
		{
			authorization: "Bearer sk_live_caller.callersecret",
			"x-hydradb-database": "caller-db",
			"x-hydradb-graph-token": TOKEN,
			"x-hydradb-graph-database": "gdb_aaaaaaaaaaaaaaaaaaaa",
		},
		env,
	);

	assert.ok(withToken.ok);
	assert.equal(withToken.credentials.graph.direct?.database, "gdb_aaaaaaaaaaaaaaaaaaaa");
	assert.equal(withToken.credentials.graph.direct?.token, TOKEN);
	assert.equal(withToken.credentials.graph.direct?.url, "https://graph.example.com");
	assert.equal(
		withToken.credentials.graph.direct?.namespace,
		undefined,
		"the operator's namespace is not mixed into a caller's connection",
	);

	const selfHost = resolveRequestCredentials({}, env);
	assert.ok(selfHost.ok);
	assert.equal(selfHost.credentials.graph.direct?.token, env.HYDRADB_GRAPH_TOKEN);
	assert.equal(selfHost.credentials.graph.direct?.namespace, "default/b3BlcmF0b3I");
});

test("hosted: a graph token without an operator endpoint, or on OAuth, is refused with a reason", () => {
	const noEndpoint = resolveRequestCredentials(
		{ authorization: "Bearer sk_live_caller.callersecret", "x-hydradb-database": "db", "x-hydradb-graph-token": TOKEN },
		{},
	);

	assert.equal(noEndpoint.ok, false);
	assert.equal(!noEndpoint.ok && noEndpoint.status, 400);
	assert.match(!noEndpoint.ok ? noEndpoint.message : "", /HYDRADB_GRAPH_URL/);

	const oauth = resolveRequestCredentials(
		{ "x-hydradb-graph-token": TOKEN },
		{ HYDRADB_GRAPH_URL: "https://graph.example.com" },
		{ apiKey: "sk_live_oauth.oauthsecret", database: "db" },
	);

	assert.equal(oauth.ok, false);
	assert.match(!oauth.ok ? oauth.message : "", /not accepted on an OAuth connection/);
});
