import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import type http from "node:http";
import type { AddressInfo } from "node:net";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";

import type { ListedFields } from "../src/adapters.js";
import { createHttpApp } from "../src/http.js";
import { buildAllowedHosts } from "../src/http-config.js";

/**
 * A single-tenant HTTP server holds an API key, and a request that sends no key
 * runs under it. These tests drive the real app over HTTP and record every
 * request it sends to the API, so they check what a caller can reach and not
 * only what the resolver returns.
 */

const SERVER_ENV = {
	HYDRADB_API_KEY: "server-key",
	HYDRADB_DATABASE: "own-db",
	HYDRADB_BASE_URL: "http://api.invalid",
	HYDRADB_MAX_RETRIES: "0",
	HYDRADB_MCP_CONNECTOR_TOOLS: "1",
	HYDRADB_MCP_LEGACY_TOOLS: "1",
};

const OWN_KEY = { authorization: "Bearer caller-key", "x-hydradb-database": "caller-db" };

interface ApiCall {
	authorization: string | null;
	/** The method, the URL and the body, to search for a scope name. */
	text: string;
}

interface Tool {
	name: string;
	inputSchema: { properties?: { database?: { type: string } } };
}

interface ToolAnswer {
	isError?: boolean;
	content: { text: string }[];
	structuredContent?: { databases?: string[]; confined?: boolean };
}

/** Start the app with `env`, and answer every API request from a stub. */
async function start(t: TestContext, env: Record<string, string>) {
	const realFetch = globalThis.fetch;
	const before = { ...process.env };

	for (const name of Object.keys(process.env)) {
		if (/^(HYDRA|HYDRADB)_/.test(name)) delete process.env[name];
	}

	Object.assign(process.env, env);

	const hosts = buildAllowedHosts(0, []);

	const app = createHttpApp({
		port: 0,
		bindAddress: "127.0.0.1",
		allowedOrigins: [],
		allowedHosts: hosts,
		trustProxy: false,
	});

	const server = await new Promise<http.Server>((resolve) => {
		const s = app.listen(0, "127.0.0.1", () => resolve(s));
	});

	// SAFETY: the server listens on a TCP port, so address() is an AddressInfo.
	const { port } = server.address() as AddressInfo;

	hosts.add(`127.0.0.1:${port}`);

	const calls: ApiCall[] = [];

	t.mock.method(globalThis, "fetch", async (input: Request | string | URL, init?: RequestInit) => {
		const request = new Request(input, init);

		calls.push({
			authorization: request.headers.get("authorization"),
			text: `${request.method} ${request.url} ${await request.text()}`,
		});

		return Response.json({ success: true, data: { databases: ["own-db", "other-db"], collections: [] }, meta: {} });
	});

	t.after(() => {
		server.close();

		for (const name of Object.keys(process.env)) if (!(name in before)) delete process.env[name];

		Object.assign(process.env, before);
	});

	async function rpc(method: string, params: ListedFields, headers: Record<string, string> = {}) {
		const res = await realFetch(`http://127.0.0.1:${port}/mcp`, {
			method: "POST",
			headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
		});

		return { status: res.status, body: await res.json() };
	}

	/** One tool call: its answer, and the API requests that it caused. */
	async function callTool(name: string, args: ListedFields, headers?: Record<string, string>) {
		const from = calls.length;
		const { body } = await rpc("tools/call", { name, arguments: args }, headers);
		const result: ToolAnswer = body.result;

		return { result, text: result.content[0].text, calls: calls.slice(from) };
	}

	return { rpc, callTool };
}

/** Valid arguments for each tool that takes `database`, without the database. */
const ARGUMENTS = {
	hydradb_query: { query: "q" },
	hydradb_ingest: { text: "hello" },
	hydradb_update: { id: "x", additional_metadata: { a: "b" } },
	hydradb_list: { kind: "memory" },
	hydradb_inspect: { id: "x" },
	hydradb_subgraph: { id: "x" },
	hydradb_relations: { id: "x" },
	hydradb_delete: { ids: ["x"], kind: "memory" },
	hydradb_feedback: { request_id: "r", feedback: "wrong", rating: "negative" },
	hydradb_status: { ids: ["x"] },
	hydradb_database_create: {},
	hydradb_database_delete: {},
	hydradb_database_readiness: {},
	hydradb_database_stats: {},
	hydradb_database_schema_inspect: {},
	hydradb_database_schema_update: { add_fields: [{ name: "team", data_type: "VARCHAR" }] },
	hydradb_list_collections: {},
	hydradb_delete_collection: { collection: "notes" },
	hydradb_graph_query: { query: "RETURN 1" },
	hydradb_graph_collections: {},
	hydradb_graph_admin: { action: "drop_database" },
	hydra_db_search: { query: "q" },
	hydra_db_store: { text: "hello" },
	hydra_db_ingest_conversation: { turns: [{ user: "u", assistant: "a" }], source_id: "s" },
	hydra_db_list_memories: {},
	hydra_db_list_sources: {},
	hydra_db_fetch_content: { source_id: "x" },
	hydra_db_delete_memory: { memory_id: "x" },
} satisfies { [tool: string]: ListedFields };

test("every tool that takes `database` stays in the configured database with no key, and is free with a key", async (t) => {
	const { rpc, callTool } = await start(t, SERVER_ENV);
	const tools: Tool[] = (await rpc("tools/list", {})).body.result.tools;
	const scoped = tools.flatMap((tool) => (tool.inputSchema.properties?.database ? [tool.name] : []));

	// From tools/list, so a new tool with a `database` argument must be added here.
	assert.deepEqual(scoped.sort(), Object.keys(ARGUMENTS).sort());

	for (const [name, own] of Object.entries(ARGUMENTS)) {
		const args = { ...own, database: "other-db" };

		const withKey = await callTool(name, args, OWN_KEY);
		assert.ok(withKey.calls.some((call) => call.text.includes("other-db")), `${name}: a caller with a key reaches it: ${withKey.text}`);
		assert.ok(withKey.calls.every((call) => call.authorization === "Bearer caller-key"), name);

		const noKey = await callTool(name, args);
		assert.deepEqual(noKey.calls, [], `${name}: no API request without a key`);
		assert.equal(noKey.result.isError, true, name);
		assert.match(noKey.text, /cannot use database "other-db"\. The request has no API key/, name);
		assert.match(noKey.text, /HYDRADB_MCP_ALLOW_ALL_DATABASES=1/, name);
	}
});

test("a caller with no key still uses the configured database, named or not", async (t) => {
	const { callTool } = await start(t, SERVER_ENV);

	for (const [name, args] of Object.entries(ARGUMENTS)) {
		// Refused on every connection: the default database cannot be deleted.
		if (name === "hydradb_database_delete") continue;

		const { calls, text } = await callTool(name, { ...args, database: "own-db" });
		assert.ok(calls.some((call) => call.text.includes("own-db")), `${name}: ${text}`);
		assert.ok(calls.every((call) => call.authorization === "Bearer server-key"), name);
	}

	const { calls } = await callTool("hydradb_list", { kind: "memory" });
	assert.ok(calls.length > 0 && calls.every((call) => call.text.includes("own-db")));

	const dropped = await callTool("hydradb_graph_admin", { action: "drop_collection", collection: "notes" });
	assert.ok(dropped.calls.some((call) => call.text.includes("notes")), dropped.text);
});

test("hydradb_databases names only the configured database to a caller with no key", async (t) => {
	const { callTool } = await start(t, SERVER_ENV);
	const noKey = await callTool("hydradb_databases", {});

	assert.deepEqual(noKey.result.structuredContent?.databases, ["own-db"]);
	assert.equal(noKey.result.structuredContent?.confined, true);
	assert.doesNotMatch(noKey.text, /approving the connection/);

	const withKey = await callTool("hydradb_databases", {}, OWN_KEY);
	assert.deepEqual(withKey.result.structuredContent?.databases, ["own-db", "other-db"]);
});

test("a caller with no key cannot change connectors, which belong to the whole organization", async (t) => {
	const { callTool } = await start(t, SERVER_ENV);
	const { result, text, calls } = await callTool("hydradb_connector_delete", { connector_id: "c" });

	assert.equal(result.isError, true);
	assert.match(text, /no API key cannot modify connectors/);
	assert.deepEqual(calls, []);
});

test("HYDRADB_COLLECTION limits a caller with no key to that collection", async (t) => {
	const { callTool } = await start(t, { ...SERVER_ENV, HYDRADB_COLLECTION: "own-col" });
	const own = await callTool("hydradb_list", { kind: "memory" });
	assert.ok(own.calls.length > 0 && own.calls.every((call) => call.text.includes("own-col")));

	for (const args of [{ collection: "other-col" }, { collections: ["other-col"] }]) {
		const other = await callTool("hydradb_query", { query: "q", ...args });
		assert.match(other.text, /cannot use collection "other-col"\. The request has no API key/);
		assert.deepEqual(other.calls, []);
	}

	const withKey = await callTool("hydradb_list", { kind: "memory", collection: "other-col" }, OWN_KEY);
	assert.ok(withKey.calls.some((call) => call.text.includes("other-col")));
});

test("the configured graph scope works with no key, for the graph tools only", async (t) => {
	const { callTool } = await start(t, {
		...SERVER_ENV,
		HYDRADB_COLLECTION: "own-col",
		HYDRADB_GRAPH_DATABASE: "own-graph",
		HYDRADB_GRAPH_COLLECTION: "graph-col",
	});

	const query = { query: "RETURN 1" };
	const graph = await callTool("hydradb_graph_query", query);
	assert.ok(graph.calls.some((call) => call.text.includes("own-graph") && call.text.includes("graph-col")), graph.text);

	for (const args of [{ database: "other-db" }, { collection: "other-col" }]) {
		assert.deepEqual((await callTool("hydradb_graph_query", { ...query, ...args })).calls, []);
	}

	for (const args of [{ database: "own-graph" }, { collection: "graph-col" }]) {
		assert.deepEqual((await callTool("hydradb_list", { kind: "memory", ...args })).calls, []);
	}
});

test("with a collection and no graph collection, graph tools stay in that collection", async (t) => {
	const { callTool } = await start(t, { ...SERVER_ENV, HYDRADB_COLLECTION: "own-col" });
	const { calls, text } = await callTool("hydradb_graph_query", { query: "RETURN 1" });
	assert.ok(calls.some((call) => call.text.includes("own-col")), text);

	for (const [name, args] of [
		["hydradb_graph_query", { query: "RETURN 1", collection: "default" }],
		["hydradb_graph_admin", { action: "drop_collection", collection: "default" }],
		["hydradb_graph_admin", { action: "create_database" }],
	] as const) {
		const refused = await callTool(name, args);
		assert.match(refused.text, /cannot use collection "default"|cannot create a database/);
		assert.deepEqual(refused.calls, []);
	}
});

test("the configured collection is the graph default with only a graph database set", async (t) => {
	const { HYDRADB_DATABASE: _, ...env } = SERVER_ENV;
	const scope = { HYDRADB_GRAPH_DATABASE: "own-graph", HYDRADB_COLLECTION: "own-col" };
	const { callTool } = await start(t, { ...env, ...scope });
	const { calls, text } = await callTool("hydradb_graph_query", { query: "RETURN 1" });
	assert.ok(calls.length > 0 && calls.every((call) => call.text.includes("own-col")), text);
});

test("a configured database that does not exist is reported, and no other name is shown", async (t) => {
	const { callTool } = await start(t, { ...SERVER_ENV, HYDRADB_DATABASE: "own-dbb" });
	const { result, text } = await callTool("hydradb_databases", {});

	assert.deepEqual(result.structuredContent?.databases, []);
	assert.match(text, /"own-dbb", is not among them/);
	assert.doesNotMatch(text, /other-db/);
});

test("HYDRADB_MCP_ALLOW_ALL_DATABASES=1 lets a caller with no key name any database", async (t) => {
	const { callTool } = await start(t, { ...SERVER_ENV, HYDRADB_MCP_ALLOW_ALL_DATABASES: "1" });
	const { calls } = await callTool("hydradb_list", { kind: "memory", database: "other-db" });

	assert.ok(calls.some((call) => call.text.includes("other-db")));
});

test("with no HYDRADB_DATABASE there is no configured limit", async (t) => {
	const { HYDRADB_DATABASE: _, ...env } = SERVER_ENV;
	const { callTool } = await start(t, env);
	const { calls } = await callTool("hydradb_list", { kind: "memory", database: "other-db" });

	assert.ok(calls.some((call) => call.text.includes("other-db")));
});

test("a hosted server, with no key of its own, refuses a caller with no key and does not limit one with a key", async (t) => {
	const { HYDRADB_API_KEY: _key, HYDRADB_DATABASE: _db, ...env } = SERVER_ENV;
	const { rpc, callTool } = await start(t, env);

	assert.equal((await rpc("tools/list", {})).status, 401);

	const { calls } = await callTool("hydradb_list", { kind: "memory", database: "other-db" }, OWN_KEY);
	assert.ok(calls.some((call) => call.text.includes("other-db")));
	assert.ok(calls.every((call) => call.authorization === "Bearer caller-key"));
});

/**
 * Start `hydradb-mcp http` for real on an address that no machine has
 * (192.0.2.1, reserved for documentation). A server that gets past the startup
 * check then fails to bind, so no version of the code can open a port here.
 */
function startOnUnboundAddress(env: Record<string, string>) {
	const { PATH = "", HOME = "" } = process.env;

	const { status, stderr } = spawnSync(
		process.execPath,
		["--import", "tsx", fileURLToPath(new URL("../src/cli.ts", import.meta.url)), "http"],
		{ env: { PATH, HOME, BIND_ADDRESS: "192.0.2.1", ...env }, encoding: "utf8", timeout: 30_000 },
	);

	return { status, stderr };
}

test("the server refuses to start on a public address with an API key, and says what to do", () => {
	const { status, stderr } = startOnUnboundAddress({ HYDRADB_API_KEY: "server-key" });

	assert.equal(status, 1);
	assert.match(stderr, /Refusing to start: HYDRADB_API_KEY is set and BIND_ADDRESS=192\.0\.2\.1/);
	assert.match(stderr, /docker run -p 127\.0\.0\.1:8080:8080/);
	assert.doesNotMatch(stderr, /EADDRNOTAVAIL|server-key/, "it never tried to listen");
});

test("the opt-in and a server with no key get past the startup check", () => {
	const optedIn = startOnUnboundAddress({ HYDRADB_API_KEY: "server-key", HYDRADB_MCP_ALLOW_UNAUTHENTICATED: "1" });
	assert.match(optedIn.stderr, /WARNING: HYDRADB_API_KEY is set while binding publicly/);
	assert.match(optedIn.stderr, /EADDRNOTAVAIL/);

	const hosted = startOnUnboundAddress({});
	assert.doesNotMatch(hosted.stderr, /Refusing to start|HYDRADB_API_KEY is set/);
	assert.match(hosted.stderr, /EADDRNOTAVAIL/);
});
