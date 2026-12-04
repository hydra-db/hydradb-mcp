/* oxlint-disable anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-chained-type-assertions -- Test doubles model dynamic MCP JSON and a partial SDK. */
// OSS-122: the tools/list answer is smaller. OSS-123: a connection with no default database works.
import assert from "node:assert/strict";
import { afterEach, test, type TestContext } from "node:test";

import { type HydraDBClient, HydraDBClient as SdkClient } from "@hydradb/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";

import { HydraDB, type HydraConfig } from "../src/hydra/index.js";
import { createHydraDBServer } from "../src/server.js";
import { CONNECTOR_ENTRY_TOOL_NAMES, CONNECTOR_TOOL_NAMES, TOOL_NAMES } from "../src/tool-names.js";

const MANAGEMENT = CONNECTOR_TOOL_NAMES.filter((name) => !(CONNECTOR_ENTRY_TOOL_NAMES as readonly string[]).includes(name));

afterEach(() => {
	delete process.env.HYDRADB_MCP_CONNECTOR_TOOLS;
});

/** A server over a partial SDK whose connector list returns `connectors` (or throws when it is an Error). */
async function connectorServer(t: TestContext, connectors: Record<string, unknown>[] | Error, options: { toolListUpdates?: boolean } = {}) {
	const calls: string[] = [];
	const state = { connectors };

	const sdk = {
		context: {},
		connectors: {
			list: async () => {
				calls.push("list");

				if (state.connectors instanceof Error) throw state.connectors;

				return { connectors: state.connectors };
			},
			get: async (args: { id: string }) => ({ connectorId: args.id, name: "Slack", provider: "slack" }),
			status: async (args: { id: string }) => {
				calls.push(`status:${args.id}`);

				return { connectorId: args.id, provider: "slack", status: "healthy", lifecycle: "active", syncStatus: "idle", resources: [] };
			},
		},
	};

	const hydra = new HydraDB({ token: "t", database: "db", maxRetries: 0 }, sdk as unknown as HydraDBClient);
	const server = createHydraDBServer(hydra, undefined, options);
	const client = new Client({ name: "tool-list-tests", version: "1" });
	const [ct, st] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(st), client.connect(ct)]);
	t.after(async () => {
		await client.close();
		await server.close();
	});

	return { client, calls, state };
}

async function names(client: Client): Promise<string[]> {
	return (await client.listTools()).tools.map((tool) => tool.name);
}

test("with no connector, the default listing shows only the connector entry tools", async (t) => {
	const { client } = await connectorServer(t, []);
	const listed = await names(client);

	for (const name of CONNECTOR_ENTRY_TOOL_NAMES) assert.ok(listed.includes(name), `${name} is listed`);

	for (const name of MANAGEMENT) assert.ok(!listed.includes(name), `${name} is hidden`);
	assert.ok(listed.includes(TOOL_NAMES.QUERY));
	assert.equal(MANAGEMENT.length, 13);
});

test("a hidden connector tool is still callable with the same arguments", async (t) => {
	const { client, calls } = await connectorServer(t, []);
	await names(client);

	const result = await client.callTool({ name: TOOL_NAMES.CONNECTOR_HEALTH, arguments: { connector_id: "c1" } });

	assert.notEqual(result.isError, true, JSON.stringify(result.content));
	assert.ok(calls.includes("status:c1"));
});

test("with a connector, the default listing shows all 17 connector tools", async (t) => {
	const { client } = await connectorServer(t, [{ connectorId: "c1", name: "Slack", provider: "slack" }]);
	const listed = await names(client);

	for (const name of CONNECTOR_TOOL_NAMES) assert.ok(listed.includes(name), `${name} is listed`);
});

test("when the connector count fails, every connector tool is listed", async (t) => {
	const { client } = await connectorServer(t, new Error("upstream down"));
	const listed = await names(client);

	for (const name of CONNECTOR_TOOL_NAMES) assert.ok(listed.includes(name), `${name} is listed`);
});

test("HYDRADB_MCP_CONNECTOR_TOOLS=1 always lists all 17 and does not count connectors", async (t) => {
	process.env.HYDRADB_MCP_CONNECTOR_TOOLS = "1";
	const { client, calls } = await connectorServer(t, []);
	const listed = await names(client);

	for (const name of CONNECTOR_TOOL_NAMES) assert.ok(listed.includes(name), `${name} is listed`);
	assert.deepEqual(calls, []);
});

test("HYDRADB_MCP_CONNECTOR_TOOLS=auto is the default listing", async (t) => {
	process.env.HYDRADB_MCP_CONNECTOR_TOOLS = "auto";
	const { client } = await connectorServer(t, []);
	const listed = await names(client);

	for (const name of MANAGEMENT) assert.ok(!listed.includes(name), `${name} is hidden`);
});

test("connector_list that finds a new connector tells the client the tool list changed", async (t) => {
	const { client, state } = await connectorServer(t, []);
	let changed = 0;
	client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
		changed += 1;
	});
	await names(client);

	state.connectors = [{ connectorId: "c1", name: "Slack", provider: "slack" }];
	await client.callTool({ name: TOOL_NAMES.CONNECTOR_LIST, arguments: {} });
	await new Promise((resolve) => setImmediate(resolve));

	assert.equal(changed, 1);

	for (const name of CONNECTOR_TOOL_NAMES) assert.ok((await names(client)).includes(name));
});

test("on the hosted transport, connector_list that finds a connector says to list the tools again", async (t) => {
	const { client } = await connectorServer(t, [{ connectorId: "c1", name: "Slack", provider: "slack" }], { toolListUpdates: false });
	const result = await client.callTool({ name: TOOL_NAMES.CONNECTOR_LIST, arguments: {} });

	assert.match(text(result), /list the tools again or reconnect/);
});

test("a client that gets list updates sees no re-list hint", async (t) => {
	const { client } = await connectorServer(t, [{ connectorId: "c1", name: "Slack", provider: "slack" }]);
	const result = await client.callTool({ name: TOOL_NAMES.CONNECTOR_LIST, arguments: {} });

	assert.doesNotMatch(text(result), /list the tools again/);
});

test("HYDRADB_MCP_CONNECTOR_TOOLS=1 on the hosted transport adds no re-list hint", async (t) => {
	process.env.HYDRADB_MCP_CONNECTOR_TOOLS = "1";
	const { client } = await connectorServer(t, [{ connectorId: "c1", name: "Slack", provider: "slack" }], { toolListUpdates: false });
	const result = await client.callTool({ name: TOOL_NAMES.CONNECTOR_LIST, arguments: {} });

	assert.doesNotMatch(text(result), /list the tools again/);
});

test("listed schemas carry no $schema dialect line", async (t) => {
	const { client } = await connectorServer(t, []);
	const { tools } = await client.listTools();

	assert.ok(tools.length > 0);
	assert.doesNotMatch(JSON.stringify(tools), /"\$schema"/);
	// The filter replaced the SDK handler: without it the dialect line would be there.
	assert.ok(tools.some((tool) => tool.outputSchema));
});

test("the shared database, collection and acl text is in the instructions once, not on every tool", async (t) => {
	const { client } = await connectorServer(t, []);
	const { tools } = await client.listTools();
	const instructions = client.getInstructions() ?? "";

	assert.match(instructions, /SHARED PARAMETERS/);
	assert.match(instructions, /fails closed/);
	assert.doesNotMatch(JSON.stringify(tools), /fails closed/);
});

// --- OSS-123: no default database ---

type Wire = { method: string; path: string; body: Record<string, unknown> };

async function noDefaultServer(t: TestContext, config: Partial<HydraConfig> = {}) {
	const calls: Wire[] = [];

	const fetchFn: typeof fetch = async (input, init) => {
		const url = new URL(String(input));
		const call = { method: init?.method ?? "GET", path: url.pathname, body: JSON.parse(String(init?.body ?? "{}")) };
		calls.push(call);

		const data =
			call.path === "/databases" && call.method === "GET"
				? { success: true, databases: ["alpha", "beta"] }
				: call.path === "/databases" && call.method === "POST"
					? { success: true, database: call.body.database, status: "accepted", message: "Database creation started" }
					: { success: true, chunks: [], sources: [] };

		return new Response(JSON.stringify(data), { headers: { "content-type": "application/json" } });
	};

	const cfg = { token: "t", database: "", baseUrl: "https://offline.invalid", maxRetries: 0, ...config };
	const sdk = new SdkClient({ token: cfg.token, baseUrl: cfg.baseUrl, fetch: fetchFn, maxRetries: 0, timeoutInSeconds: 1 });
	const hydra = new HydraDB(cfg, sdk);
	const server = createHydraDBServer(hydra, { database: "" });
	const client = new Client({ name: "no-default-tests", version: "1" });
	const [ct, st] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(st), client.connect(ct)]);
	t.after(async () => {
		await client.close();
		await server.close();
	});

	return { client, calls };
}

function text(result: Awaited<ReturnType<Client["callTool"]>>): string {
	return (result.content as { text: string }[]).map((part) => part.text).join("\n");
}

test("with no default database, hydradb_databases lists the databases and says to pass database", async (t) => {
	const { client } = await noDefaultServer(t);
	const result = await client.callTool({ name: TOOL_NAMES.DATABASES, arguments: {} });

	assert.notEqual(result.isError, true, text(result));
	assert.match(text(result), /alpha/);
	assert.match(text(result), /no default database/);
	assert.deepEqual(result.structuredContent, { databases: ["alpha", "beta"], default: null, confined: false });
});

test("with no default database, hydradb_database_create works", async (t) => {
	const { client, calls } = await noDefaultServer(t);
	const result = await client.callTool({ name: TOOL_NAMES.DATABASE_CREATE, arguments: { database: "fresh" } });

	assert.notEqual(result.isError, true, text(result));
	assert.ok(calls.some((call) => call.method === "POST" && call.path === "/databases" && call.body.database === "fresh"));
});

test("with no default database, data tools refuse with a clear error and send nothing", async (t) => {
	const { client, calls } = await noDefaultServer(t);

	const attempts: [string, Record<string, unknown>][] = [
		[TOOL_NAMES.QUERY, { query: "anything" }],
		[TOOL_NAMES.INGEST, { text: "a fact", title: "Fact" }],
		[TOOL_NAMES.LIST, { kind: "all" }],
		[TOOL_NAMES.INSPECT, { id: "src-1" }],
		[TOOL_NAMES.DELETE, { ids: ["src-1"], kind: "knowledge" }],
		[TOOL_NAMES.STATUS, { ids: ["src-1"] }],
		[TOOL_NAMES.LIST_COLLECTIONS, {}],
		[TOOL_NAMES.DATABASE_READINESS, {}],
		[TOOL_NAMES.DATABASE_STATS, {}],
		[TOOL_NAMES.GRAPH_COLLECTIONS, {}],
	];

	for (const [name, args] of attempts) {
		const result = await client.callTool({ name, arguments: args });

		assert.equal(result.isError, true, `${name}: ${text(result)}`);
		assert.match(text(result), /No database selected/, name);
		assert.match(text(result), /hydradb_databases/, name);
		assert.match(text(result), /pass `database`/, name);
	}

	assert.deepEqual(calls, []);
});

test("with no default database, a data tool that names one runs in it", async (t) => {
	const { client, calls } = await noDefaultServer(t);
	const result = await client.callTool({ name: TOOL_NAMES.QUERY, arguments: { query: "anything", database: "alpha", collection: "c" } });

	assert.notEqual(result.isError, true, text(result));
	assert.ok(calls.some((call) => call.path.startsWith("/query") && call.body.database === "alpha"));
});

test("with no default database, an OAuth grant's database confinement still holds", async (t) => {
	const { client, calls } = await noDefaultServer(t, { allowedDatabases: ["alpha"] });
	const refused = await client.callTool({ name: TOOL_NAMES.QUERY, arguments: { query: "x", database: "beta", collection: "c" } });

	assert.equal(refused.isError, true);
	assert.match(text(refused), /confined to database "alpha"/);
	assert.deepEqual(calls, []);

	const listed = await client.callTool({ name: TOOL_NAMES.DATABASES, arguments: {} });
	assert.deepEqual(listed.structuredContent, { databases: ["alpha"], default: null, confined: true });
});
