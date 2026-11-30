/**
 * `hydradb_graph_query` against a real graph engine with database tokens (ENG-5204).
 *
 * Opt-in: needs a running engine with database credentials enabled, and its
 * operator token to create the databases and tokens this run uses.
 *
 *   GRAPH_E2E_QUERY_URL   the engine's query endpoint (proxy or node), e.g. http://127.0.0.1:37443
 *   GRAPH_E2E_ADMIN_URL   the engine's admin listener, e.g. http://127.0.0.1:39091
 *   GRAPH_E2E_OPERATOR    the operator token
 *
 * Each case starts the real stdio server (`src/index.ts`) with the token under
 * test and calls the tool through an MCP client, so nothing is stubbed between
 * the tool call and the engine.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { TOOL_NAMES } from "../src/tool-names.js";

const QUERY_URL = process.env.GRAPH_E2E_QUERY_URL;

const ADMIN_URL = process.env.GRAPH_E2E_ADMIN_URL;

const OPERATOR = process.env.GRAPH_E2E_OPERATOR;

const enabled = Boolean(QUERY_URL && ADMIN_URL && OPERATOR);

type Result = { content: { text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };

const textOf = (result: Result) => result.content.map((part) => part.text).join("\n");

async function admin<T>(method: string, path: string, body?: unknown): Promise<T> {
	const response = await fetch(`${ADMIN_URL}${path}`, {
		method,
		headers: { Authorization: `Bearer ${OPERATOR}`, "Content-Type": "application/json" },
		body: body == null ? undefined : JSON.stringify(body),
	});

	const text = await response.text();

	assert.ok(response.ok, `${method} ${path} → ${response.status}: ${text}`);

	return (text ? JSON.parse(text) : undefined) as T;
}

/** What ingestion does: a write with the operator token into one tenant scope. */
async function ingest(tenant: string, collection: string | undefined, query: string): Promise<void> {
	const segment = (value: string) => Buffer.from(value, "utf8").toString("base64url");
	const namespace = ["default", segment(tenant), ...(collection ? [segment(collection)] : [])].join("/");

	const response = await fetch(`${QUERY_URL}/v1/graphs/default/query`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${OPERATOR}`,
			"Content-Type": "application/json",
			"x-graph-namespace": namespace,
		},
		body: JSON.stringify({ cell_id: "cell-0", query }),
	});

	assert.ok(response.ok, `ingest into ${namespace} → ${response.status}: ${await response.text()}`);
}

/** Clients opened by the running test, closed when it ends so a failure cannot leave a server behind. */
let opened: Client[] = [];

async function closeAll(): Promise<void> {
	await Promise.allSettled(opened.map((client) => client.close()));
	opened = [];
}

/** The stdio server with one graph token, and a client connected to it. */
async function connect(database: string, token: string): Promise<Client> {
	const transport = new StdioClientTransport({
		command: process.execPath,
		args: ["--import", "tsx", fileURLToPath(new URL("../src/index.ts", import.meta.url))],
		env: {
			PATH: process.env.PATH ?? "",
			// The graph tool never uses the API key on a direct connection; the
			// server still requires one to start.
			HYDRADB_API_KEY: "sk_live_e2e.unused",
			HYDRADB_DATABASE: "unused",
			HYDRADB_GRAPH_URL: QUERY_URL ?? "",
			HYDRADB_GRAPH_TOKEN: token,
			HYDRADB_GRAPH_DATABASE: database,
		},
		stderr: "pipe",
	});

	const client = new Client({ name: "graph-direct-e2e", version: "0.0.0" });

	await client.connect(transport);
	opened.push(client);

	return client;
}

async function cypher(client: Client, args: Record<string, unknown>): Promise<Result> {
	return (await client.callTool({ name: TOOL_NAMES.GRAPH_QUERY, arguments: args })) as Result;
}

const suffix = Date.now().toString(36);

test("a graph database: write, read, page, and the limits of each token", { skip: !enabled }, async (t) => {
	t.after(closeAll);

	const database = await admin<{ id: string }>("POST", "/admin/v1/databases", {
		name: `mcp e2e ${suffix}`,
		access_mode: "read_write",
	});

	const issue = (access: string) =>
		admin<{ token: string; credential_id: string }>("POST", `/admin/v1/databases/${database.id}/credentials`, {
			access,
		});

	const writer = await issue("read_write");
	const reader = await issue("read_only");

	const rw = await connect(database.id, writer.token);

	// One parameterised write per row: the plainest Cypher, so the run tests the
	// connection and not how much of the language the engine covers.
	for (const row of [
		{ id: 1, name: "Ada" },
		{ id: 2, name: "Grace" },
		{ id: 3, name: "Linus" },
	]) {
		const written = await cypher(rw, { query: "CREATE (:Person {id: $id, name: $name})", params: row });

		assert.equal(written.isError, undefined, textOf(written));
	}

	const read = await cypher(rw, { query: "MATCH (p:Person) RETURN p.id AS id, p.name AS name ORDER BY id" });

	assert.equal(read.isError, undefined, textOf(read));
	assert.deepEqual(read.structuredContent?.rows, [
		{ id: 1, name: "Ada" },
		{ id: 2, name: "Grace" },
		{ id: 3, name: "Linus" },
	]);
	assert.equal(read.structuredContent?.database, database.id);

	// Paging: two rows, then the rest with the cursor the first page gave.
	const query = "MATCH (p:Person) RETURN p.id AS id ORDER BY id";
	const first = await cypher(rw, { query, max_rows: 2 });

	assert.deepEqual(first.structuredContent?.rows, [{ id: 1 }, { id: 2 }]);
	assert.notEqual(first.structuredContent?.next_cursor, null, textOf(first));

	const second = await cypher(rw, {
		query,
		max_rows: 2,
		cursor: first.structuredContent?.next_cursor,
		query_id: first.structuredContent?.query_id,
	});

	assert.deepEqual(second.structuredContent?.rows, [{ id: 3 }]);
	assert.equal(second.structuredContent?.next_cursor, null);

	// A syntax error says to fix the query.
	const bad = await cypher(rw, { query: "MATCH (p:Person RETURN p" });

	assert.equal(bad.isError, true);
	assert.doesNotMatch(textOf(bad), new RegExp(writer.token));

	await rw.close();

	// The read-only token reads the same data and cannot change it.
	const ro = await connect(database.id, reader.token);
	const count = await cypher(ro, { query: "MATCH (p:Person) RETURN count(p) AS people" });

	assert.deepEqual(count.structuredContent?.rows, [{ people: 3 }]);

	const refused = await cypher(ro, { query: "CREATE (:Person {id: 99, name: 'Mallory'})" });

	assert.equal(refused.isError, true);
	assert.match(textOf(refused), /403/);
	assert.match(textOf(refused), /read-only/);
	assert.doesNotMatch(textOf(refused), /hdbg_[a-z2-7]{16}_/, "the token is never echoed");

	const after = await cypher(ro, { query: "MATCH (p:Person) RETURN count(p) AS people" });

	assert.deepEqual(after.structuredContent?.rows, [{ people: 3 }]);
	await ro.close();

	// A token for another database is refused, and says so.
	const other = await admin<{ id: string }>("POST", "/admin/v1/databases", {
		name: `mcp e2e other ${suffix}`,
		access_mode: "read_write",
	});

	const foreign = await connect(other.id, writer.token);
	const denied = await cypher(foreign, { query: "MATCH (p:Person) RETURN count(p) AS people" });

	assert.equal(denied.isError, true);
	assert.match(textOf(denied), /403/);
	await foreign.close();

	// A revoked token stops working.
	await admin("DELETE", `/admin/v1/databases/${database.id}/credentials/${reader.credential_id}`);

	const revoked = await connect(database.id, reader.token);
	const gone = await cypher(revoked, { query: "MATCH (p:Person) RETURN count(p) AS people" });

	assert.equal(gone.isError, true);
	assert.match(textOf(gone), /401/);
	await revoked.close();
});

test("a context database: what ingestion wrote is readable per collection, and only readable", { skip: !enabled }, async (t) => {
	t.after(closeAll);

	const tenant = `acme-${suffix}`;

	await ingest(tenant, "support", "CREATE (:Entity {id: 1, name: 'Refund policy'})-[:MENTIONS]->(:Entity {id: 2, name: 'Stripe'})");
	await ingest(tenant, "sales", "CREATE (:Entity {id: 1, name: 'Q4 pipeline'})");
	await ingest(`globex-${suffix}`, "support", "CREATE (:Entity {id: 1, name: 'Not yours'})");

	const database = await admin<{ id: string }>("POST", "/admin/v1/databases", {
		name: `context ${tenant}`,
		access_mode: "read_only",
		context: { tenant_id: tenant },
	});

	const { token } = await admin<{ token: string }>("POST", `/admin/v1/databases/${database.id}/credentials`, {
		access: "read_only",
	});

	const client = await connect(database.id, token);

	const support = await cypher(client, {
		query: "MATCH (a:Entity)-[:MENTIONS]->(b:Entity) RETURN a.name AS source, b.name AS target",
		collection: "support",
	});

	assert.equal(support.isError, undefined, textOf(support));
	assert.deepEqual(support.structuredContent?.rows, [{ source: "Refund policy", target: "Stripe" }]);
	assert.equal(support.structuredContent?.collection, "support");

	const sales = await cypher(client, { query: "MATCH (e:Entity) RETURN e.name AS name", collection: "sales" });

	assert.deepEqual(sales.structuredContent?.rows, [{ name: "Q4 pipeline" }]);

	const write = await cypher(client, { query: "CREATE (:Entity {id: 9, name: 'Injected'})", collection: "support" });

	assert.equal(write.isError, true);
	assert.match(textOf(write), /read-only/);

	const unchanged = await cypher(client, { query: "MATCH (e:Entity) RETURN count(e) AS entities", collection: "support" });

	assert.deepEqual(unchanged.structuredContent?.rows, [{ entities: 2 }]);

	await client.close();
});

test("a workspace token: one token for every graph database the workspace owns", { skip: !enabled }, async (t) => {
	t.after(closeAll);

	const workspace = `ws ${suffix}`;
	const tokens = `/admin/v1/workspaces/${encodeURIComponent(workspace)}/credentials`;

	const create = (name: string, access_mode: string, workspace_id: string, extra: Record<string, unknown> = {}) =>
		admin<{ id: string }>("POST", "/admin/v1/databases", { name, access_mode, workspace_id, ...extra });

	const movies = await create(`movies ${suffix}`, "read_write", workspace);
	const frozen = await create(`frozen ${suffix}`, "read_only", workspace);
	const theirs = await create(`theirs ${suffix}`, "read_write", `other ${suffix}`);

	const tenant = `ws-tenant-${suffix}`;
	await ingest(tenant, "support", "CREATE (:Entity {id: 1, name: 'Onboarding guide'})");
	const kb = await create(`kb ${suffix}`, "read_only", workspace, { context: { tenant_id: tenant } });

	const { token, credential_id } = await admin<{ token: string; credential_id: string }>("POST", tokens, {
		access: "read_write",
		home_database: movies.id,
	});

	// One server, configured with the workspace token and its home database.
	const client = await connect(movies.id, token);

	const written = await cypher(client, { query: "CREATE (:Movie {id: 1, title: 'Arrival'})" });
	assert.equal(written.isError, undefined, textOf(written));

	const home = await cypher(client, { query: "MATCH (m:Movie) RETURN m.title AS title" });
	assert.deepEqual(home.structuredContent?.rows, [{ title: "Arrival" }]);
	assert.equal(home.structuredContent?.database, movies.id);

	// The same token on another database of the workspace, named per call.
	const empty = await cypher(client, { query: "MATCH (m:Movie) RETURN count(m) AS movies", database: frozen.id });
	assert.deepEqual(empty.structuredContent?.rows, [{ movies: 0 }]);
	assert.equal(empty.structuredContent?.database, frozen.id);

	const refused = await cypher(client, { query: "CREATE (:Movie {id: 2, title: 'No'})", database: frozen.id });
	assert.equal(refused.isError, true);
	assert.match(textOf(refused), /read-only/);

	// And on the workspace's context database, per collection, read-only.
	const context = await cypher(client, { query: "MATCH (e:Entity) RETURN e.name AS name", database: kb.id, collection: "support" });
	assert.deepEqual(context.structuredContent?.rows, [{ name: "Onboarding guide" }]);

	const contextWrite = await cypher(client, { query: "CREATE (:Entity {id: 9})", database: kb.id, collection: "support" });
	assert.equal(contextWrite.isError, true);

	// Another workspace's database is refused by the engine.
	const foreign = await cypher(client, { query: "MATCH (n) RETURN count(n) AS c", database: theirs.id });
	assert.equal(foreign.isError, true);
	assert.match(textOf(foreign), /403/);
	assert.doesNotMatch(textOf(foreign), /hdbg_[a-z2-7]{16}_/, "the token is never echoed");

	await admin("DELETE", `${tokens}/${credential_id}`);

	const revoked = await cypher(client, { query: "MATCH (m:Movie) RETURN count(m) AS movies" });
	assert.equal(revoked.isError, true);
	assert.match(textOf(revoked), /401/);
});
