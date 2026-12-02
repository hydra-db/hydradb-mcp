import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";

import { HydraDBError } from "@hydradb/sdk";
import type { HydraDBClient } from "@hydradb/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";

import { jsonValue } from "../src/adapters.js";
import type { JsonValue, ListedFields } from "../src/adapters.js";
import { HydraDB, HydraWrapperError } from "../src/hydra/index.js";
import {
	__resetAliasWarnings,
	__resetShutdown,
	__setFanoutListTimeoutForTests,
	__setListCollectionsStatsTimeoutForTests,
	awaitInFlight,
	beginShutdown,
	createHydraDBServer,
	inFlightCount,
	legacyToolsEnabled,
	withStoredTitles,
} from "../src/server.js";
import {
	CANONICAL_TOOL_NAMES,
	CONNECTOR_TOOL_NAMES,
	DATABASE_TOOL_NAMES,
	DEPRECATED_TOOL_NAMES,
	GRAPH_TOOL_NAMES,
} from "../src/tool-names.js";
import { UNIFIED_INGEST_202, UNIFIED_QUERY_FIXTURE } from "./unified-fixture.js";

type RecordedCall = { method: string; args: Record<string, unknown> };

/** Per-method response overrides, for tests that care what the API returned. */
type Responses = Partial<
	Record<
		"query" | "ingest" | "list" | "inspect" | "update" | "delete" | "relations" | "status" | "databases" | "databaseCreate" | "databaseDelete" | "readiness" | "schemaInspect" | "schemaUpdate" | "collections" | "stats" | "feedback",
		unknown
	>
>;

function mockHydra(
	responses: Responses = {},
	opts: { collection?: string | null; allowedDatabases?: string[]; allowedCollections?: string[] } = {},
): {
	hydra: HydraDB;
	calls: RecordedCall[];
} {
	const calls: RecordedCall[] = [];

	const record =
		(method: string, fallback: unknown) =>
		(args?: Record<string, unknown>, requestOptions?: { abortSignal?: AbortSignal }) => {
			calls.push({ method, args: args ?? {} });

			const data = method in responses
				? responses[method as keyof Responses]
				: fallback;

			// A function response takes over the call, for tests that need the
			// request's abort signal or a response that never arrives.
			if (typeof data === "function") {
				return (data as (a: unknown, ro: unknown) => Promise<unknown>)(args, requestOptions);
			}

			// camelCase because that is what the SDK actually returns — verified
			// against prod, where an earlier snake_case mock here agreed with a
			// wrong assumption in the reader and hid the bug from this suite.
			return Promise.resolve({ data, success: true, meta: { requestId: "req-from-meta" } });
		};

	const sdk = {
		query: record("query", { chunks: [] }),
		context: {
			ingest: record("ingest", { success: true, successCount: 1, failedCount: 0 }),
			list: record("list", { inner: { sources: [], total: 0 } }),
			inspect: record("inspect", { success: true, content: "hi" }),
			updateSourceMetadata: record("update", {
				updated: true,
				id: "doc-1",
				database: "db_test",
				collection: "col_test",
			}),
			delete: record("delete", { success: true, userMemoryDeleted: 1 }),
			relations: record("relations", { relations: [], isTruncated: false }),
			status: record("status", {}),
		},
		databases: {
			list: record("databases", { databases: ["db_test", "analytics"] }),
			create: record("databaseCreate", { database: "invoices", status: "accepted" }),
			delete: record("databaseDelete", { database: "archive", status: "deletion_scheduled" }),
			status: record("readiness", { database: "db_test", infra: { readyForIngestion: true } }),
			getMetadataSchema: record("schemaInspect", { database: "db_test", fields: [{ name: "vendor", dataType: "VARCHAR" }] }),
			updateMetadataSchema: record("schemaUpdate", { database: "db_test", addedFields: ["amount"] }),
			collections: record("collections", { collections: ["engineering", "sales"] }),
			stats: record("stats", {
				database: "db_test",
				knowledgeCollection: { rowCount: 265 },
				memoryCollection: { rowCount: 1 },
			}),
		},
		// A listing with metadata filters, projected fields, nested threads or
		// `all` uses the SDK's authenticated raw fetch (see ContextResource.list).
		// Record the parsed body under the endpoint's last path segment so a
		// boundary test can assert what was actually sent.
		fetch: async (input: string | URL | Request, init?: RequestInit) => {
			const path = String(typeof input === "object" && "url" in input ? input.url : input);
			const method = path.split("/").filter(Boolean).pop() ?? "fetch";
			if (init?.body instanceof FormData) {
				const args = Object.fromEntries(init.body.entries());
				const data = await record("ingest", { success: true, successCount: 1, failedCount: 0 })({ ...args, appKnowledge: args.app_knowledge });
				return Response.json(data);
			}
			calls.push({ method: `${method}-fetch`, args: JSON.parse(String(init?.body ?? "{}")) });
			const data = method === "query" ? responses.query ?? { chunks: [] } : responses.list ?? { sources: [], total: 0 };

			return new Response(JSON.stringify({
				success: true,
				data,
				meta: { request_id: "req-from-meta" },
			}), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		},
	} as unknown as HydraDBClient;

	const feedbackResponseSchema = z.object({
		recorded: z.boolean().optional(),
		feedback_id: z.string().optional(),
		request_id: z.string().optional(),
		message: z.string().optional(),
		created_at: z.string().optional(),
	});

	const feedbackResponse = feedbackResponseSchema.optional().parse(responses.feedback) ?? {};

	const raw = {
		token: "t",
		baseUrl: "https://api.test",
		timeoutMs: 5000,
		maxRetries: 0,
		fetchFn: async (_url: string | URL | Request, init?: RequestInit) => {
			calls.push({ method: "feedback", args: JSON.parse(String(init?.body ?? "{}")) });

			const body = {
				data: {
					recorded: true,
					feedback_id: "fb_1",
					request_id: "r1",
					...feedbackResponse,
				},
				success: true,
			};

			return new Response(JSON.stringify(body), {
				status: 201,
				headers: { "content-type": "application/json" },
			});
		},
	};

	const hydra = new HydraDB(
		{
			token: "t",
			database: "db_test",
			// `null` deliberately omits the field: the consent screen's
			// "no specific collection" state, under which the model must
			// discover and choose collections itself.
			...(opts.collection === null
				? {}
				: { collection: opts.collection ?? "col_test" }),
			...(opts.allowedDatabases ? { allowedDatabases: opts.allowedDatabases } : {}),
			...(opts.allowedCollections ? { allowedCollections: opts.allowedCollections } : {}),
		},
		sdk,
		raw,
	);

	// Feedback POSTs over the hand-rolled HTTP path, not the SDK (its generated
	// model strips request_id — see FeedbackResource.submit). Only the wire is
	// faked, through the transport's injectable fetchFn, so the REAL submit runs:
	// stubbing the method instead would skip the validation and normalisation
	// that live inside it, and those are most of what is worth testing here.
	// The subgraph read takes the raw HTTP path, not the SDK, so it is stubbed
	// on the resource: without this it throws "no HTTP transport configured".
	// The stub records like every SDK method so dispatch-level tests cover it.
	(hydra.context as unknown as Record<string, unknown>).subgraph = record("subgraph", {
		seed_source_id: "s1",
		sources: [],
		relations: [],
		auxiliary_relations: [],
		is_truncated: false,
		auxiliary_truncated: false,
		max_depth_reached: 0,
		success: true,
		message: "ok",
	});

	return { hydra, calls };
}

async function connect(hydra: HydraDB) {
	const server = createHydraDBServer(hydra);
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: "test", version: "0.0.0" });
	await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

	return client;
}

function toolText(result: Awaited<ReturnType<Client["callTool"]>>): string {
	return z.object({
		content: z.array(z.object({ type: z.literal("text"), text: z.string() })).min(1),
	}).parse(result).content[0]!.text;
}

test("database tools expose the complete successful lifecycle", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	const invocations: [string, Record<string, JsonValue>, string][] = [
		["hydradb_databases", {}, "analytics"],
		["hydradb_database_create", { database: "invoices", embeddings_dimension: 1024, database_metadata_schema: [{ name: "vendor", data_type: "VARCHAR" }] }, "invoices"],
		["hydradb_database_readiness", { database: "db_test" }, "ready"],
		["hydradb_database_schema_inspect", { database: "db_test" }, "vendor"],
		["hydradb_database_schema_update", { database: "db_test", add_fields: [{ name: "amount", data_type: "DOUBLE" }] }, "amount"],
		["hydradb_database_stats", { database: "db_test" }, "row"],
		["hydradb_database_delete", { database: "archive" }, "archive"],
	];

	for (const [name, args, expected] of invocations) {
		const result = await client.callTool({ name, arguments: args });

		assert.notEqual(result.isError, true, name);
		assert.match(toolText(result), new RegExp(expected, "i"), name);
	}

	assert.ok(calls.some((call) => call.method === "databaseCreate"));
	assert.ok(calls.some((call) => call.method === "databaseDelete"));
	assert.ok(calls.some((call) => call.method === "readiness"));
	assert.ok(calls.some((call) => call.method === "schemaInspect"));
	assert.ok(calls.some((call) => call.method === "schemaUpdate"));
	assert.deepEqual(
		calls.find((call) => call.method === "databaseCreate")?.args.databaseMetadataSchema,
		[{ name: "vendor", dataType: "VARCHAR" }],
	);
	await client.close();
});

test("database stats preserve missing counts as unknown", async () => {
	const { hydra } = mockHydra({
		stats: { database: "db_test", knowledgeCollection: { rowCount: 265 } },
	});

	const client = await connect(hydra);
	const result = await client.callTool({ name: "hydradb_database_stats", arguments: {} });

	assert.notEqual(result.isError, true);
	assert.match(toolText(result), /265 knowledge row/);
	assert.match(toolText(result), /memory row count is unknown/);
	assert.deepEqual(result.structuredContent, {
		database: "db_test",
		knowledge_rows: 265,
		memory_rows: null,
		request_id: "req-from-meta",
	});
	await client.close();
});

test("database tools report an incomplete API response as an error instead of filling it in", async () => {
	const { hydra } = mockHydra({
		databaseCreate: { status: "accepted" },
		schemaUpdate: { database: "db_test" },
	});

	const client = await connect(hydra);

	for (const [name, args, expected] of [
		["hydradb_database_create", { database: "invoices" }, "database and status"],
		["hydradb_database_schema_update", { add_fields: [{ name: "amount", data_type: "DOUBLE" }] }, "database and addedFields"],
	] as const) {
		const result = await client.callTool({ name, arguments: args });

		assert.equal(result.isError, true, name);
		assert.match(toolText(result), new RegExp(`expected ${expected}`), name);
	}

	await client.close();
});

test("database write tools validate required inputs before an API call", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	for (const [name, args] of [
		["hydradb_database_create", {}],
		["hydradb_database_delete", {}],
		["hydradb_database_schema_update", { add_fields: [] }],
	] as const) {
		const result = await client.callTool({ name, arguments: args });

		assert.equal(result.isError, true, name);
	}

	assert.equal(calls.filter((call) => ["databaseCreate", "databaseDelete", "schemaUpdate"].includes(call.method)).length, 0);
	await client.close();
});

test("database read tools reject a blank database before an API call", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	for (const name of [
		"hydradb_database_readiness",
		"hydradb_database_schema_inspect",
		"hydradb_database_stats",
	]) {
		const result = await client.callTool({ name, arguments: { database: "   " } });

		assert.equal(result.isError, true, name);
	}

	assert.equal(calls.filter((call) => ["readiness", "schemaInspect", "stats"].includes(call.method)).length, 0);
	await client.close();
});

test("database tools preserve 403s and qualify write-permission guidance", async () => {
	const { hydra } = mockHydra();

	const deniedRead = () => Promise.reject(new HydraDBError({
		statusCode: 403,
		body: { error: { code: "FORBIDDEN", message: "policy denied this request" } },
	}));

	const deniedWrite = () => Promise.reject(new HydraWrapperError(
		"Hydra DB /databases → 403: policy denied this request",
		"/databases",
		{ status: 403 },
	));

	hydra.databases.create = deniedWrite;
	hydra.databases.delete = deniedWrite;
	hydra.databases.readiness = deniedRead;
	hydra.databases.inspectMetadataSchema = deniedRead;
	hydra.databases.updateMetadataSchema = deniedWrite;
	hydra.databases.stats = deniedRead;
	const client = await connect(hydra);
	const writeTools = new Set(["hydradb_database_create", "hydradb_database_delete", "hydradb_database_schema_update"]);

	for (const [name, args] of [
		["hydradb_database_create", { database: "new" }],
		["hydradb_database_delete", { database: "old" }],
		["hydradb_database_readiness", {}],
		["hydradb_database_schema_inspect", {}],
		["hydradb_database_schema_update", { add_fields: [{ name: "region", data_type: "VARCHAR" }] }],
		["hydradb_database_stats", {}],
	] as const) {
		const result = await client.callTool({ name, arguments: args });

		assert.equal(result.isError, true, name);
		const text = toolText(result);

		assert.match(text, /403/, name);

		// These 403s have no body, so a write tool may suggest the credential,
		// as a possibility and not as the diagnosis.
		if (writeTools.has(name)) {
			assert.match(text, /if this credential is read-only/i, name);
			assert.doesNotMatch(text, /gave no reason/i, name);
			assert.doesNotMatch(text, /this credential does not have write access/i, name);
		} else {
			assert.doesNotMatch(text, /read-only/i, name);
		}
	}

	await client.close();
});

const databaseWriteCalls = [
	["hydradb_database_create", { database: "second" }],
	["hydradb_database_delete", { database: "old" }],
	["hydradb_database_schema_update", { add_fields: [{ name: "region", data_type: "VARCHAR" }] }],
] as const;

/**
 * Call each database write tool through the real SDK against an API that
 * answers `status` with `body`, and return each tool's text.
 *
 * The SDK, not a test helper, parses the body and builds the error, so the
 * tools see what they see in production (the SDK renames some keys, for
 * example `meta.request_id` to `meta.requestId`).
 */
async function databaseWriteError(
	t: TestContext,
	status: number,
	body: string,
	contentType = "application/json",
): Promise<[string, string][]> {
	t.mock.method(globalThis, "fetch", async () => new Response(body === "" ? null : body, {
		status,
		headers: { "content-type": contentType },
	}));
	const client = await connect(new HydraDB({ token: "t", database: "db_test", maxRetries: 0 }));
	const texts: [string, string][] = [];

	try {
		for (const [name, args] of databaseWriteCalls) {
			const result = await client.callTool({ name, arguments: args });

			assert.equal(result.isError, true, name);
			texts.push([name, toolText(result)]);
		}
	} finally {
		await client.close();
	}

	return texts;
}

const NO_ADVICE = /gave no reason|read-only|write permission|credential/i;

test("a plan-limit 403 on a database write is shown as the API worded it", async (t) => {
	// Verbatim from POST /databases on a plan that allows one database.
	const planLimit = "Plan limit reached: your plan allows up to 1 isolated database(s). " +
		"Upgrade your plan to create more databases.";

	const texts = await databaseWriteError(t, 403, JSON.stringify({
		success: false,
		error: { code: "FORBIDDEN", message: planLimit },
		meta: { request_id: "req_1" },
	}));

	for (const [name, text] of texts) {
		assert.match(text, /403: FORBIDDEN: Plan limit reached: your plan allows up to 1 isolated database\(s\)/, name);
		assert.doesNotMatch(text, NO_ADVICE, name);
	}
});

test("a scope-denied 403 on a database write names the write permission it needs", async (t) => {
	const texts = await databaseWriteError(t, 403, JSON.stringify({
		success: false,
		error: { code: "FORBIDDEN", message: "API key scope does not permit this operation" },
	}));

	for (const [name, text] of texts) {
		assert.match(text, /403: FORBIDDEN: API key scope does not permit this operation\. This operation requires database write permission/, name);
		assert.match(text, /read-only credentials cannot perform it/i, name);
	}
});

test("a 403 with an empty body suggests a read-only credential as a possibility", async (t) => {
	for (const body of ["", "{}"]) {
		for (const [name, text] of await databaseWriteError(t, 403, body)) {
			// The SDK cannot parse an empty body on POST /databases, so create
			// has no status there and its error is passed on unchanged.
			if (body === "" && name === "hydradb_database_create") {
				assert.match(text, /^Hydra DB \/databases → ERR: /, name);
				assert.doesNotMatch(text, NO_ADVICE, name);
				continue;
			}

			assert.match(text, /→ 403: .*\. If this credential is read-only, it cannot perform database writes; verify its permissions or reconnect with write permission\.$/, `${name} ${JSON.stringify(body)}`);
			assert.doesNotMatch(text, /gave no reason/i, name);
		}
	}
});

test("a 403 with a whitespace-only text body on delete or schema update gets the read-only hint", async (t) => {
	for (const body of ["\n", " \n"]) {
		for (const [name, text] of await databaseWriteError(t, 403, body, "text/plain")) {
			// The SDK parses a 403 on POST /databases, so create has no status
			// there and its error is passed on unchanged.
			if (name === "hydradb_database_create") {
				assert.match(text, /^Hydra DB \/databases → ERR: /, name);
				assert.doesNotMatch(text, NO_ADVICE, name);
				continue;
			}

			assert.match(text, /→ 403:.*\. If this credential is read-only, it cannot perform database writes; verify its permissions or reconnect with write permission\.$/, `${name} ${JSON.stringify(body)}`);
		}
	}
});

test("any other 403 on a database write is shown as the API worded it, with no advice", async (t) => {
	for (const body of [
		{ error: { code: "FORBIDDEN" } },
		{ errors: [{ message: "Org policy denies writes" }] },
		{ detail: [{ msg: "plan limit reached" }] },
	]) {
		for (const [name, text] of await databaseWriteError(t, 403, JSON.stringify(body))) {
			assert.match(text, /→ 403: /, name);
			assert.doesNotMatch(text, NO_ADVICE, `${name} ${JSON.stringify(body)}`);
		}
	}
});

test("a plain-text firewall 403 on a database write is shown as it came", async (t) => {
	const reason = "error code: 1020 (Cloudflare firewall rule blocked)";

	for (const [name, text] of await databaseWriteError(t, 403, reason, "text/plain")) {
		assert.ok(text.includes(reason), name);
		assert.doesNotMatch(text, NO_ADVICE, name);
	}
});

test("an HTML 403 on a database write is shown as the error path shows it, with no advice", async (t) => {
	const page = "<html><head><title>403 Forbidden</title></head><body><center><h1>403 Forbidden</h1></center>" +
		"<hr><center>nginx</center></body></html>";

	const texts = new Map(await databaseWriteError(t, 403, page, "text/html"));

	// The SDK parses a 403 on POST /databases, so the page there is a parse error.
	assert.match(texts.get("hydradb_database_create")!, /^Hydra DB \/databases → ERR: response: Expected object\. Received "<html>/);
	assert.match(texts.get("hydradb_database_delete")!, /^Hydra DB \/databases → 403: 403 Forbidden — 403 Forbidden 403 Forbidden nginx$/);
	assert.match(texts.get("hydradb_database_schema_update")!, /^Hydra DB \/databases\/metadata-schema → 403: 403 Forbidden — /);

	for (const [name, text] of texts) assert.doesNotMatch(text, NO_ADVICE, name);
});

test("an HTML 400 on a database write is passed on unchanged, with no advice", async (t) => {
	const page = "<html><head><title>400 Bad Request</title></head><body><h1>400 Bad Request</h1>nginx</body></html>";

	for (const [name, text] of await databaseWriteError(t, 400, page, "text/html")) {
		assert.match(text, /^Hydra DB \/databases\S* → ERR: response: Expected object\. Received "<html>/, name);
		assert.doesNotMatch(text, NO_ADVICE, name);
	}
});

test("a 409 or a 500 on a database write is passed on unchanged", async (t) => {
	for (const [status, code, message] of [
		[409, "CONFLICT", "Database already exists"],
		[500, "INTERNAL", "Internal server error"],
	] as const) {
		for (const [name, text] of await databaseWriteError(t, status, JSON.stringify({ error: { code, message } }))) {
			assert.match(text, new RegExp(`^Hydra DB /databases\\S* → ${status}: ${code}: ${message}`), name);
			assert.doesNotMatch(text, NO_ADVICE, name);
		}
	}
});

test("hydradb_databases surfaces an API error on an unconfined connection", async () => {
	const { hydra } = mockHydra();

	hydra.databases.list = () => Promise.reject(new HydraDBError({
		statusCode: 500,
		body: { error: { code: "DATABASE_LIST_FAILED", message: "try again" } },
	}));
	const client = await connect(hydra);
	const result = await client.callTool({ name: "hydradb_databases", arguments: {} });

	assert.equal(result.isError, true);
	assert.match(toolText(result), /500/);
	await client.close();
});

test("hydradb_databases lists only what the API listed, and says when the default is missing", async () => {
	const { hydra } = mockHydra({ databases: { databases: ["analytics"] } });
	const client = await connect(hydra);
	const result = await client.callTool({ name: "hydradb_databases", arguments: {} });
	const text = toolText(result);

	assert.notEqual(result.isError, true);
	assert.deepEqual((result.structuredContent as { databases: string[] }).databases, ["analytics"]);
	assert.match(text, /^1 database\(s\):\n {2}- analytics\n/);
	assert.doesNotMatch(text, /db_test {2}\(default for this connection\)/);
	assert.match(text, /default database for this connection, "db_test", is not among them/);
	await client.close();
});

test("hydradb_ingest accepts turns-only input (no text)", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_ingest",
		arguments: {
			turns: [{ user: "hi", assistant: "hello" }],
			source_id: "s1",
		},
	});

	assert.notEqual(result.isError, true, "turns-only ingest should not be rejected");
	const text = (result.content as { type: string; text: string }[])[0]!.text;
	assert.match(text, /Ingested 1 conversation turn/);

	const ingest = calls.find((c) => c.method === "ingest");
	assert.ok(ingest, "wrapper should have called context.ingest");
	const memories = JSON.parse(String(ingest.args.memories)) as Record<string, unknown>[];
	assert.deepEqual(memories[0]!.user_assistant_pairs, [
		{ user: "hi", assistant: "hello" },
	]);

	await client.close();
});

test("hydradb_ingest turns path forwards infer/title/is_markdown (no silent drop)", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	await client.callTool({
		name: "hydradb_ingest",
		arguments: {
			turns: [{ user: "hi", assistant: "hello" }],
			source_id: "s1",
			infer: false,
			title: "My conversation",
			is_markdown: true,
		},
	});

	const ingest = calls.find((c) => c.method === "ingest");
	assert.ok(ingest, "wrapper should have called context.ingest");
	const item = (JSON.parse(String(ingest.args.memories)) as Record<string, unknown>[])[0]!;
	assert.equal(item.infer, false, "infer must reach the wrapper, not be hardcoded true");
	assert.equal(item.title, "My conversation", "title must be forwarded");
	assert.equal(item.is_markdown, true, "is_markdown must be forwarded");
	// custom_instructions is omitted when infer is false (preserved v1 behaviour).
	assert.equal(item.custom_instructions, undefined);

	await client.close();
});

test("hydradb_ingest turns path forwards metadata and observation_date", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	await client.callTool({
		name: "hydradb_ingest",
		arguments: {
			turns: [{ user: "hi", assistant: "hello" }],
			source_id: "s1",
			metadata: { team: "infra" },
			additional_metadata: { source: "support" },
			custom_instructions: "Extract only commitments",
			observation_date: "2026-03-14",
		},
	});

	const ingest = calls.find((call) => call.method === "ingest");
	assert.ok(ingest, "wrapper should have called context.ingest");

	const item = z.array(z.record(z.unknown())).parse(JSON.parse(String(ingest.args.memories)))[0]!;

	assert.deepEqual(item.metadata, { team: "infra" });
	assert.deepEqual(item.additional_metadata, { source: "support" });
	assert.equal(item.custom_instructions, "Extract only commitments");
	assert.equal(item.observation_date, "2026-03-14");

	await client.close();
});

test("hydradb_ingest rejects both text and turns rather than dropping one", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_ingest",
		arguments: {
			text: "a note",
			turns: [{ user: "hi", assistant: "hello" }],
		},
	});

	assert.equal(result.isError, true, "providing both text and turns should error");
	const text = (result.content as { type: string; text: string }[])[0]!.text;
	assert.match(text, /not both/);
	assert.equal(
		calls.filter((c) => c.method === "ingest").length,
		0,
		"no ingest should be issued when the input is ambiguous",
	);

	await client.close();
});

test("deprecated alias warns exactly once per process, across two server instances", async () => {
	__resetAliasWarnings();
	// Aliases are off by default as of 1.2.0; this test is about their behaviour
	// when a user has explicitly opted back in.
	process.env.HYDRADB_MCP_LEGACY_TOOLS = "1";

	const original = console.error;
	const messages: string[] = [];
	console.error = (...args: unknown[]) => {
		messages.push(args.map(String).join(" "));
	};

	// Two independent server instances in the same process.
	const clientA = await connect(mockHydra().hydra);
	const clientB = await connect(mockHydra().hydra);

	try {
		await clientA.callTool({ name: "hydra_db_search", arguments: { query: "x" } });
		await clientB.callTool({ name: "hydra_db_search", arguments: { query: "y" } });
	} finally {
		console.error = original;
	}

	delete process.env.HYDRADB_MCP_LEGACY_TOOLS;

	const warnings = messages.filter((m) => m.includes('"hydra_db_search"'));
	assert.equal(
		warnings.length,
		1,
		"alias warning must fire once per process even across server instances",
	);
	assert.match(warnings[0]!, /deprecated/);
	assert.match(warnings[0]!, /"hydradb_query"/);

	await clientA.close();
	await clientB.close();
});

test("empty query result names the collection that was searched and points at discovery", async () => {
	const { hydra } = mockHydra();
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_query",
		arguments: { query: "anything" },
	});

	const text = (result.content as { type: string; text: string }[])[0]!.text;
	// mockHydra pins collection "col_test": the message must say WHICH partition
	// came back empty and how to look elsewhere, not a bare "nothing found"
	// that reads as "the data does not exist".
	assert.match(text, /collection "col_test" of database "db_test"/);
	assert.match(text, /hydradb_list_collections/);

	await client.close();
});

test("empty query result with no default collection says the workspace default ran", async () => {
	// No collections exist, so there is nothing to widen to and the default ran.
	const { hydra } = mockHydra({ collections: { collections: [] } }, { collection: null });
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_query",
		arguments: { query: "anything" },
	});

	const text = (result.content as { type: string; text: string }[])[0]!.text;
	assert.match(text, /workspace default/);
	assert.match(text, /hydradb_list_collections/);

	await client.close();
});

// Regression (reported by a user): the MCP could ingest and list knowledge but
// never *search* it. runQuery pinned `kind: "memory"` and querySchema exposed no
// selector, so with additionalProperties:false a caller could not widen the
// corpus even by asking. Verified against the live API: for a query matching an
// indexed knowledge doc, type=memory returns 0 chunks and type=all returns it.
test("hydradb_query searches both families by default", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	await client.callTool({
		name: "hydradb_query",
		arguments: { query: "the zarnovix lease window" },
	});

	const call = calls.find((c) => c.method === "query");
	assert.ok(call, "query should reach the SDK");
	assert.equal(
		call.args.type,
		"all",
		"an unqualified query must not be pinned to memory",
	);

	await client.close();
});

test("hydradb_query forwards an explicit kind to the wire `type`", async () => {
	for (const kind of ["memory", "knowledge", "all"] as const) {
		const { hydra, calls } = mockHydra();
		const client = await connect(hydra);

		await client.callTool({
			name: "hydradb_query",
			arguments: { query: "q", kind },
		});

		assert.equal(calls.find((c) => c.method === "query")?.args.type, kind);
		await client.close();
	}
});

// The deprecated alias shares runQuery, so it must gain the same reach — a user
// who has not migrated off `hydra_db_search` is exactly who hit this bug.
test("the deprecated hydra_db_search alias also searches knowledge", async () => {
	__resetAliasWarnings();
	// Aliases are off by default as of 1.2.0; opt in to exercise this one.
	process.env.HYDRADB_MCP_LEGACY_TOOLS = "1";
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	await client.callTool({
		name: "hydra_db_search",
		arguments: { query: "q", kind: "knowledge" },
	});

	assert.equal(calls.find((c) => c.method === "query")?.args.type, "knowledge");

	delete process.env.HYDRADB_MCP_LEGACY_TOOLS;
	await client.close();
});

// Regression: a live knowledge delete came back success:false, and the tool
// answered "Source <id> was not found or already deleted." The caller is told
// the data is gone when the server has in fact declined to remove it.
function mockHydraWithDelete(deleteResponse: Record<string, unknown>): HydraDB {
	const sdk = {
		query: () => Promise.resolve({ data: { chunks: [] }, success: true }),
		context: {
			delete: () => Promise.resolve({ data: deleteResponse, success: true }),
		},
	} as unknown as HydraDBClient;

	return new HydraDB({ token: "t", database: "db_test" }, sdk);
}

async function deleteText(
	deleteResponse: Record<string, unknown>,
	args: Record<string, unknown>,
): Promise<string> {
	const client = await connect(mockHydraWithDelete(deleteResponse));
	const result = await client.callTool({ name: "hydradb_delete", arguments: args });
	const text = (result.content as { type: string; text: string }[])[0]!.text;
	await client.close();

	return text;
}

test("hydradb_delete does not claim 'not found' when the server refused", async () => {
	// Verbatim from a live run against api.hydradb.com.
	const text = await deleteText(
		{
			success: false,
			message: "Source is still processing; retry deletion after ingestion completes",
			results: [
				{
					id: "src-1",
					deleted: false,
					error:
						"Source is still processing; retry deletion after ingestion completes",
				},
			],
			deletedCount: 0,
		},
		{ id: "src-1", kind: "knowledge" },
	);

	assert.match(text, /could NOT delete/i);
	assert.match(text, /retry deletion after ingestion completes/);
	assert.match(text, /has not been removed/i);
	assert.doesNotMatch(
		text,
		/nothing was deleted/i,
		"a refusal must not be reported as a missing source",
	);
});

test("hydradb_delete surfaces the per-item error ahead of the summary message", async () => {
	const text = await deleteText(
		{
			success: false,
			message: "delete failed",
			deletedCount: 0,
			results: [{ id: "src-1", error: "source locked by an active ingestion" }],
		},
		{ id: "src-1", kind: "knowledge" },
	);

	assert.match(text, /source locked by an active ingestion/);
});

// The server succeeded and removed nothing: no such id exists. The old wording
// ("not found OR ALREADY DELETED") offered a cause never observed, and the
// reassuring one — a caller that guessed an id read it as confirmation and told
// the user their data was gone.
test("hydradb_delete states only what it observed when nothing was removed", async () => {
	const text = await deleteText(
		{ success: true, deletedCount: 0 },
		{ id: "mem-1" },
	);

	assert.match(text, /no memory with id mem-1 exists/i);
	assert.match(text, /nothing was deleted/i);
	assert.doesNotMatch(text, /refused/i, "the server did not refuse; it succeeded");
	assert.doesNotMatch(
		text,
		/already deleted/i,
		"never claim a prior deletion that was not observed",
	);
	// Point at where a real id comes from, so the caller corrects course instead
	// of retrying the same guess.
	assert.match(text, /hydradb_query|hydradb_list/);
});

test("hydradb_delete reports a successful removal unchanged", async () => {
	const text = await deleteText(
		{ success: true, userMemoryDeleted: 1 },
		{ id: "mem-1" },
	);

	assert.equal(text.split("\n\nScope notice:")[0], "Deleted memory: mem-1");
});

/** Call hydradb_ingest against a given API response and return the rendered text. */
async function ingestText(
	ingest: unknown,
	args: Record<string, unknown>,
): Promise<string> {
	const { hydra } = mockHydra({ ingest });
	const client = await connect(hydra);
	const result = await client.callTool({ name: "hydradb_ingest", arguments: args });

	return ((result.content as { text: string }[])[0]?.text ?? "");
}

test("hydradb_ingest names which item failed and why", async () => {
	const text = await ingestText(
		{
			success: false,
			successCount: 1,
			failedCount: 1,
			results: [
				{ id: "s-ok", status: "completed", error: "" },
				{
					id: "s-bad",
					status: "failed",
					error: "content exceeds maximum size",
					errorCode: "TOO_LARGE",
				},
			],
		},
		{ text: "some note" },
	);

	// Without the id and the reason the caller can only re-ingest everything —
	// which, since a reused source_id replaces, can destroy what did succeed.
	assert.match(text, /s-bad/, "the failed item's id must be reported");
	assert.match(text, /content exceeds maximum size/);
	assert.match(text, /TOO_LARGE/);

	// Scoped to the Issues block: the header legitimately names the created id
	// of the item that succeeded, so a whole-text check would forbid that too.
	const issues = text.slice(text.indexOf("Issues:"));
	assert.doesNotMatch(issues, /s-ok/, "successful items should not be listed as issues");
});

test("hydradb_ingest reports graph extraction failure on a stored item", async () => {
	const text = await ingestText(
		{
			success: true,
			successCount: 1,
			failedCount: 0,
			results: [
				{
					id: "s1",
					status: "completed",
					error: "",
					relationsError: "entity extraction timed out",
				},
			],
		},
		{ text: "some note" },
	);

	// failed_count is 0 here: the item is stored and text-searchable but will
	// never be reached by graph traversal. Silent before this.
	assert.match(text, /0 failed/);
	assert.match(text, /graph extraction failed/i);
	assert.match(text, /entity extraction timed out/);
});

test("hydradb_ingest stays quiet when everything succeeded", async () => {
	const text = await ingestText(
		{
			success: true,
			successCount: 1,
			failedCount: 0,
			results: [{ id: "s1", status: "completed", error: "", errorCode: "" }],
		},
		{ text: "some note" },
	);

	assert.doesNotMatch(text, /Issues:/);
});

test("hydradb_ingest marks an all-failed response as an MCP error", async () => {
	const { hydra } = mockHydra({
		ingest: {
			success: false,
			successCount: 0,
			failedCount: 1,
			results: [{
				id: "s-bad",
				filename: "Rejected.md",
				status: "failed",
				error: "content exceeds maximum size",
				errorCode: "TOO_LARGE",
			}],
		},
	});

	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_ingest",
		arguments: { text: "some note" },
	});

	const text = z.array(z.object({ text: z.string() })).parse(result.content)[0]!.text;

	assert.equal(result.isError, true);
	assert.doesNotMatch(text, /Saved to Hydra DB/);
	assert.match(text, /s-bad/);
	assert.match(text, /content exceeds maximum size/);

	await client.close();
});

test("hydradb_ingest does not claim an all-failed conversation was ingested", async () => {
	const { hydra } = mockHydra({
		ingest: {
			success: false,
			successCount: 0,
			failedCount: 1,
			results: [{ id: "conversation-1", status: "failed", error: "conversation rejected" }],
		},
	});

	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_ingest",
		arguments: {
			turns: [{ user: "hello", assistant: "hi" }],
			source_id: "conversation-1",
		},
	});

	const text = z.array(z.object({ text: z.string() })).parse(result.content)[0]!.text;

	assert.equal(result.isError, true);
	assert.doesNotMatch(text, /^Ingested /);
	assert.match(text, /rejected every ingest item/i);

	await client.close();
});

test("hydradb_ingest returns accepted ids, rejected items, and stored titles", async () => {
	const { hydra } = mockHydra({
		ingest: {
			success: false,
			successCount: 1,
			failedCount: 1,
			results: [
				{
					id: "s-ok",
					filename: "Accepted.md",
					status: "completed",
					error: "",
					relationsError: "graph unavailable",
				},
				{
					id: "s-bad",
					filename: "Rejected.md",
					status: "failed",
					error: "bad content",
					errorCode: "INVALID_CONTENT",
				},
			],
		},
	});

	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_ingest",
		arguments: { text: "some note" },
	});

	const output = z.object({
		id: z.string().optional(),
		stored_title: z.string().optional(),
		accepted_ids: z.array(z.string()),
		rejected_items: z.array(z.object({
			id: z.string(),
			stored_title: z.string().optional(),
			error: z.string(),
			error_code: z.string().optional(),
		})),
	}).parse(result.structuredContent);

	assert.notEqual(result.isError, true);
	assert.equal(output.id, "s-ok");
	assert.equal(output.stored_title, "Accepted.md");
	assert.deepEqual(output.accepted_ids, ["s-ok"]);
	assert.deepEqual(output.rejected_items, [{
		id: "s-bad",
		stored_title: "Rejected.md",
		error: "bad content",
		error_code: "INVALID_CONTENT",
	}]);

	await client.close();
});

test("hydradb_ingest does not append a second markdown extension", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	await client.callTool({
		name: "hydradb_ingest",
		arguments: { kind: "knowledge", title: "notes.md", text: "body" },
	});

	const ingest = calls.find((call) => call.method === "ingest");
	assert.ok(ingest, "wrapper should have called context.ingest");
	const documents = z.array(z.object({ filename: z.string() })).parse(ingest.args.documents);

	assert.equal(documents[0]!.filename, "notes.md");

	await client.close();
});

test("hydradb_ingest sends a knowledge title as the filename and never as a metadata key", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	await client.callTool({
		name: "hydradb_ingest",
		arguments: { kind: "knowledge", title: "Runbook", text: "body" },
	});

	const request = z.object({
		documents: z.array(z.object({ filename: z.string() })),
		documentMetadata: z.string(),
	}).parse(calls.find((call) => call.method === "ingest")?.args);

	assert.equal(request.documents[0]?.filename, "Runbook.md");
	assert.deepEqual(JSON.parse(request.documentMetadata), [{}]);

	await client.close();
});

test("hydradb_ingest forwards every knowledge document field", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	await client.callTool({
		name: "hydradb_ingest",
		arguments: {
			kind: "knowledge",
			text: "quarterly report",
			title: "Q3.md",
			source_id: "report-q3",
			metadata: { department: "finance" },
			additional_metadata: { author: "Ada" },
			relations: { ids: ["budget-2026"], properties: { type: "supports" } },
			infer: false,
			evidence_kind: "record",
			evidence_subject: "team:finance",
		},
	});

	const call = calls.find((entry) => entry.method === "ingest");

	const request = z.object({
		type: z.literal("knowledge"),
		upsert: z.literal("true"),
		documentMetadata: z.string(),
		documents: z.array(z.object({ filename: z.string() })),
	}).parse(call?.args);

	assert.equal(request.documents[0]?.filename, "Q3.md");
	assert.deepEqual(JSON.parse(request.documentMetadata), [{
		id: "report-q3",
		metadata: { department: "finance" },
		additional_metadata: { author: "Ada" },
		relations: { ids: ["budget-2026"], properties: { type: "supports" } },
		infer: false,
		evidence_kind: "record",
		evidence_subject: "team:finance",
	}]);

	await client.close();
});

test("hydradb_ingest batches memory items in one request", async () => {
	const { hydra, calls } = mockHydra({
		ingest: {
			success: true,
			successCount: 2,
			failedCount: 1,
			results: [
				{ id: "m1", status: "queued" },
				{ id: "m2", status: "failed", error: "bad item", errorCode: "INVALID" },
				{ id: "m3", status: "queued", relationsError: "graph extraction failed" },
			],
		},
	});

	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_ingest",
		arguments: {
			kind: "memory",
			custom_instructions: "Extract dates",
			items: [
				{ text: "one", source_id: "m1" },
				{ turns: [{ user: "two", assistant: "reply" }], source_id: "m2" },
				{
					text: "three",
					source_id: "m3",
					custom_instructions: "Extract teams",
					additional_metadata: { team: "infra" },
				},
			],
		},
	});

	assert.notEqual(result.isError, true, "a partial batch is not an MCP error");
	assert.equal(calls.filter((call) => call.method === "ingest").length, 1);

	const request = z.object({ memories: z.string() }).parse(
		calls.find((call) => call.method === "ingest")?.args,
	);

	const memories = z.array(z.object({
		source_id: z.string(),
		custom_instructions: z.string(),
		additional_metadata: z.record(jsonValue).optional(),
	})).parse(JSON.parse(request.memories));

	assert.deepEqual(memories.map((item) => item.source_id), ["m1", "m2", "m3"]);
	assert.deepEqual(
		memories.map((item) => item.custom_instructions),
		["Extract dates", "Extract dates", "Extract teams"],
	);
	assert.deepEqual(memories[2]?.additional_metadata, { team: "infra" });
	assert.deepEqual(result.structuredContent?.items, [
		{ index: 0, id: "m1", status: "queued", accepted: true },
		{ index: 1, id: "m2", status: "failed", accepted: false, error: "bad item", error_code: "INVALID" },
		{
			index: 2,
			id: "m3",
			status: "queued",
			accepted: true,
			relations_error: "graph extraction failed",
		},
	]);

	await client.close();
});

test("hydradb_ingest batches knowledge documents and keys their graphs by id", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	await client.callTool({
		name: "hydradb_ingest",
		arguments: {
			kind: "knowledge",
			items: [
				{ text: "first document", title: "First", source_id: "k1" },
				{
					text: "Alice uses Postgres",
					title: "Second.md",
					source_id: "k2",
					graph: {
						entities: {
							alice: { name: "Alice", type: "Person" },
							postgres: { name: "Postgres", type: "Database" },
						},
						relations: [{ source: "alice", target: "postgres", predicate: "uses" }],
					},
				},
			],
		},
	});

	const request = z.object({
		documents: z.array(z.object({ filename: z.string() })),
		documentMetadata: z.string(),
		graphPayload: z.string(),
	}).parse(calls.find((call) => call.method === "ingest")?.args);

	const metadata = z.array(z.object({ id: z.string() }).strict()).parse(
		JSON.parse(request.documentMetadata),
	);

	const graphPayload = z.record(jsonValue).parse(JSON.parse(request.graphPayload));

	assert.deepEqual(request.documents.map((document) => document.filename), ["First.md", "Second.md"]);
	assert.deepEqual(metadata.map((item) => item.id), ["k1", "k2"]);
	assert.deepEqual(Object.keys(graphPayload), ["k2"]);
	assert.equal(calls.filter((call) => call.method === "ingest").length, 1);

	await client.close();
});

test("hydradb_ingest generates distinct ids for batch items without usable ids", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	await client.callTool({
		name: "hydradb_ingest",
		arguments: { items: [{ text: "one" }, { text: "two" }, { text: "three" }, { text: "four", source_id: "" }] },
	});

	const request = z.object({ memories: z.string() }).parse(
		calls.find((call) => call.method === "ingest")?.args,
	);

	const ids = z.array(z.object({ source_id: z.string() }))
		.parse(JSON.parse(request.memories))
		.map((item) => item.source_id);

	assert.equal(new Set(ids).size, 4);
	assert.ok(ids.every((id) => id.startsWith("mcp-item-")));

	await client.close();
});

test("hydradb_ingest rejects invalid batch shapes and limits", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	const cases = [
		{ text: "single", items: [{ text: "batch" }] },
		{ items: Array.from({ length: 101 }, (_, index) => ({ text: String(index) })) },
		{ items: Array.from({ length: 5 }, () => ({ text: "é".repeat(900_000) })) },
		{ text: "note", custom_instructions: "Extract dates", infer: false },
		{ text: "note", custom_instructions: "x".repeat(4_001) },
		{ text: "note", relations: { ids: ["source-1"] } },
		{ turns: [{ user: "claim", assistant: "noted" }], evidence_kind: "record" },
		{ items: [{ text: "claim", evidence_subject: "invoice-1" }] },
		{ app_knowledge: [{ kind: "message", fields: { body: "x".repeat(8 * 1024 * 1024) } }] },
		{
			items: [{
				text: "small",
				graph: {
					entities: { oversized: { name: "name", type: "Thing", identifier: "x".repeat(8 * 1024 * 1024) } },
					relations: [],
				},
			}],
		},
	];

	for (const [index, args] of cases.entries()) {
		const result = await client.callTool({ name: "hydradb_ingest", arguments: args });

		assert.equal(result.isError, true, `case ${index} must fail`);
	}

	assert.equal(calls.filter((call) => call.method === "ingest").length, 0);

	await client.close();
});

test("hydradb_ingest marks an all-failed batch as an MCP error", async () => {
	const { hydra } = mockHydra({
		ingest: {
			success: false,
			successCount: 0,
			failedCount: 2,
			results: [
				{ id: "m1", status: "failed", error: "bad one" },
				{ id: "m2", status: "failed", error: "bad two" },
			],
		},
	});

	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_ingest",
		arguments: { items: [{ text: "one", source_id: "m1" }, { text: "two", source_id: "m2" }] },
	});

	assert.equal(result.isError, true);
	assert.deepEqual(
		z.array(z.object({ accepted: z.boolean() }))
			.parse(result.structuredContent?.items)
			.map((item) => item.accepted),
		[false, false],
	);

	await client.close();
});

test("hydradb_ingest reports count-only batch results as unknown, not rejected", async () => {
	const { hydra } = mockHydra({
		ingest: { success: true, successCount: 2, failedCount: 0 },
	});

	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_ingest",
		arguments: { items: [{ text: "one", source_id: "m1" }, { text: "two", source_id: "m2" }] },
	});

	assert.ok(result.structuredContent, JSON.stringify(result));
	assert.deepEqual(result.structuredContent.items, [
		{ index: 0, id: "m1", status: "unknown", accepted: null },
		{ index: 1, id: "m2", status: "unknown", accepted: null },
	]);

	await client.close();
});

test("hydradb_ingest redacts structured partial and all-failed diagnostics", async () => {
	const credential = "hmat_9fJ2kL5mN8pQ1rS4tU7vW0xY3zA6bC";

	for (const response of [
		{
			success: true,
			successCount: 2,
			failedCount: 1,
			results: [
				{ id: "m1", status: "queued" },
				{ id: "m2", status: "failed", error: `Bearer ${credential}` },
				{ id: "m3", status: "queued", relationsError: `graph echoed ${credential}` },
			],
		},
		{
			success: false,
			successCount: 0,
			failedCount: 1,
			results: [{ id: "m1", status: "failed", error: `Bearer ${credential}` }],
		},
	]) {
		const { hydra } = mockHydra({ ingest: response });
		const client = await connect(hydra);

		const result = await client.callTool({
			name: "hydradb_ingest",
			arguments: {
				items: response.results.map((_, index) => ({ text: `item ${index}`, source_id: `m${index + 1}` })),
			},
		});

		const output = JSON.stringify(result);

		assert.doesNotMatch(output, new RegExp(credential));
		assert.match(output, /\[redacted\]/);

		await client.close();
	}
});

test("hydradb_ingest sends all app knowledge kinds and ACL fields", async () => {
	const kinds = ["email", "message", "ticket", "knowledge_base", "comment", "meeting", "custom"];

	const { hydra, calls } = mockHydra({
		ingest: {
			success: true,
			successCount: kinds.length,
			failedCount: 0,
			results: kinds.map((kind, index) => ({ id: `${kind}-${index}`, status: "queued" })),
		},
	});

	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_ingest",
		arguments: {
			app_knowledge: kinds.map((kind, index) => ({
				id: `${kind}-${index}`,
				title: `Title ${index}`,
				description: "Description",
				url: `https://example.test/${index}`,
				timestamp: "2026-10-28T20:00:00Z",
				kind,
				provider: "test",
				external_id: String(index),
				fields: { body: `Body ${index}` },
				metadata: { index },
				additional_metadata: { team: "infra" },
				attachments: [{ url: "https://example.test/file" }],
				relations: [{ ids: ["parent-1"] }],
				acl: [" grace@acme.com "],
			})),
		},
	});

	assert.notEqual(result.isError, true);

	const request = z.object({ type: z.literal("knowledge"), appKnowledge: z.string() }).parse(
		calls.find((call) => call.method === "ingest")?.args,
	);

	const items = z.array(z.object({
		kind: z.string(),
		fields: z.object({ kind: z.string(), body: z.string() }),
		acl: z.array(z.string()),
	})).parse(JSON.parse(request.appKnowledge));

	assert.deepEqual(items.map((item) => item.kind), kinds);
	assert.ok(items.every((item) => item.fields.kind === item.kind));
	assert.deepEqual(items[0]?.acl, ["grace@acme.com"]);

	await client.close();
});

test("hydradb_ingest validates app knowledge ACLs and input exclusivity", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);
	const appItem = { kind: "message", fields: { body: "hello" } };

	const cases = [
		{ app_knowledge: [{ ...appItem, acl: [null] }] },
		{ app_knowledge: [{ ...appItem, acl: [""] }] },
		{ app_knowledge: [{ ...appItem, acl: ["x".repeat(257)] }] },
		{ app_knowledge: [{ ...appItem, acl: Array.from({ length: 1_001 }, (_, index) => `user-${index}`) }] },
		{ app_knowledge: [{ ...appItem, kind: "contact" }] },
		{ app_knowledge: [appItem], text: "also a document" },
		{ app_knowledge: [appItem], kind: "memory" },
		{ app_knowledge: [{ ...appItem, id: "duplicate" }, { ...appItem, id: "duplicate" }] },
		{ app_knowledge: [{ ...appItem, database: "other" }] },
	];

	for (const [index, args] of cases.entries()) {
		const result = await client.callTool({ name: "hydradb_ingest", arguments: args });

		assert.equal(result.isError, true, `case ${index} must fail`);
	}

	assert.equal(calls.filter((call) => call.method === "ingest").length, 0);

	await client.close();
});

test("hydradb_ingest warns when app knowledge is unrestricted or public", async () => {
	const { hydra } = mockHydra({
		ingest: {
			success: true,
			successCount: 2,
			failedCount: 0,
			results: [{ id: "open-1", status: "queued" }, { id: "public-1", status: "queued" }],
		},
	});

	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_ingest",
		arguments: {
			app_knowledge: [
				{ id: "open-1", kind: "ticket", fields: { title: "Open" } },
				{
					id: "public-1",
					kind: "message",
					fields: { body: "Public" },
					acl: ["__public__", "grace@acme.com"],
				},
			],
		},
	});

	const text = z.array(z.object({ text: z.string() })).parse(result.content)[0]!.text;

	assert.match(text, /without an access list.*every caller/is);
	assert.match(text, /__public__.*other principals are dropped/is);

	await client.close();
});

test("hydradb_ingest does not claim that rejected app knowledge was stored", async () => {
	const { hydra } = mockHydra({
		ingest: {
			success: false,
			successCount: 0,
			failedCount: 1,
			results: [{ id: "rejected-1", status: "failed", error: "invalid item" }],
		},
	});

	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_ingest",
		arguments: {
			app_knowledge: [{ id: "rejected-1", kind: "ticket", fields: { title: "Rejected" } }],
		},
	});

	const text = z.array(z.object({ text: z.string() })).parse(result.content)[0]!.text;

	assert.equal(result.isError, true);
	assert.doesNotMatch(text, /stored without an access list/);

	await client.close();
});

test("hydradb_ingest surfaces app knowledge ACL and unified-database errors", async () => {
	for (const testCase of [
		{
			code: "INVALID_ACL",
			message: "app_knowledge item acl: malformed principal bob",
			expected: /malformed principal bob/,
		},
		{
			code: "CORPUS_TYPE_UNSUPPORTED",
			message: "app_knowledge is not supported for this corpus",
			expected: /works only on split databases.*unified/is,
		},
	]) {
		const { hydra } = mockHydra({
			ingest: () => Promise.reject(new HydraDBError({
				statusCode: 400,
				body: { error: { code: testCase.code, message: testCase.message } },
			})),
		});

		const client = await connect(hydra);

		const result = await client.callTool({
			name: "hydradb_ingest",
			arguments: {
				app_knowledge: [{ kind: "message", fields: { body: "hello" }, acl: ["bob"] }],
			},
		});

		const text = z.array(z.object({ text: z.string() })).parse(result.content)[0]!.text;

		assert.equal(result.isError, true);
		assert.match(text, testCase.expected);

		await client.close();
	}
});

test("hydradb_ingest generates an id for a graph and uses it as the payload key", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	await client.callTool({
		name: "hydradb_ingest",
		arguments: {
			text: "Alice uses Postgres",
			graph: {
				entities: {
					alice: { name: "Alice", type: "Person" },
					postgres: { name: "Postgres", type: "Database" },
				},
				relations: [{ source: "alice", target: "postgres", predicate: "uses" }],
			},
		},
	});

	const request = z.object({ memories: z.string(), graphPayload: z.string() }).parse(
		calls.find((call) => call.method === "ingest")?.args,
	);

	const memory = z.array(z.object({ source_id: z.string() })).parse(JSON.parse(request.memories))[0]!;
	const graphPayload = z.record(jsonValue).parse(JSON.parse(request.graphPayload));

	assert.match(memory.source_id, /^mcp-/);
	assert.deepEqual(Object.keys(graphPayload), [memory.source_id]);

	await client.close();
});

// Every audit of this server reached the same finding independently: a recall
// result carried no value that hydradb_inspect or hydradb_delete would accept,
// so a follow-up meant guessing an id or listing everything and matching prose.
// A hallucinated id then hit "not found or already deleted", which reads as
// success. The composition chain has to be closed at the source.
test("hydradb_query emits source ids the other tools accept", async () => {
	const { hydra } = mockHydra({
		query: {
			chunks: [
				{
					chunkUuid: "c1",
					id: "src-alpha",
					chunkContent: "the user prefers tabs",
					sourceTitle: "Prefs",
					relevancyScore: 0.91,
				},
			],
		},
	});

	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_query",
		arguments: { query: "indentation" },
	});

	const text = (result.content as { text: string }[])[0]!.text;

	// One block now, not two. The id rides in the chunk header alongside the
	// score, which is the only thing the removed summary carried that this did
	// not.
	assert.match(text, /\[id: src-alpha\]/, "chunk header must carry the id");
	assert.match(text, /\(91%\)/, "the score must survive the summary's removal");
	assert.equal(
		text.match(/src-alpha/g)?.length,
		1,
		"the id should appear once, not once per rendering of the same chunk",
	);

	// An id with no stated purpose is noise; name what consumes it.
	assert.match(text, /hydradb_inspect/);
	assert.match(text, /hydradb_delete/);

	await client.close();
});

test("hydradb_ingest returns the id the server assigned", async () => {
	// The caller supplied no source_id, so this value exists nowhere else and
	// cannot be derived — without it the memory can never be corrected.
	const text = await ingestText(
		{
			success: true,
			successCount: 1,
			failedCount: 0,
			results: [{ id: "srv-assigned-9", status: "completed", error: "" }],
		},
		{ text: "a note" },
	);

	assert.match(text, /id: srv-assigned-9/);
	assert.doesNotMatch(text, /"a note"/, "should not echo back the caller's own text");
});

/** Call hydradb_list against a given API response and return the rendered text. */
async function listText(
	list: unknown,
	args: Record<string, unknown> = {},
): Promise<{ text: string; calls: RecordedCall[] }> {
	const { hydra, calls } = mockHydra({ list });
	const client = await connect(hydra);
	const result = await client.callTool({ name: "hydradb_list", arguments: args });
	await client.close();

	return { text: (result.content as { text: string }[])[0]?.text ?? "", calls };
}

// The listing took no paging arguments and rendered its own row count as the
// header, so a user with 4,000 memories asking "what do you know about me?" got
// "50 memories:" and an agent that answered as if that were everything. Page 2
// was unreachable through the MCP at all.
test("hydradb_list says how much of the corpus a memory page covered", async () => {
	const { text } = await listText(
		{
			user_memories: [
				{ memory_id: "m1", memory_content: "prefers tabs" },
				{ memory_id: "m2", memory_content: "deploys Tuesdays" },
			],
			total: 412,
			pagination: { page: 1, page_size: 2, total_pages: 206, has_next: true },
		},
		{ kind: "memory" },
	);

	assert.match(text, /2 of 412/, "must not present one page as the whole store");
	assert.match(text, /page 1/);
	assert.match(text, /page=2/, "must say how to reach the rest");
});

// A provider-id/URL selector only means anything on the knowledge corpus. An
// earlier version dropped it on the memory branch, so `kind:"memory"` with an
// external_id returned an unrelated, unfiltered memory instead of erroring.
test("hydradb_list rejects every source selector on the memory corpus before a request", async () => {
	for (const selector of [
		{ external_id: "123456" },
		{ url: "https://example.test/wiki/pages/123456" },
		{ provider: "confluence" },
		{ external_id: "123456", provider: "confluence" },
	]) {
		const { hydra, calls } = mockHydra({ list: { user_memories: [], total: 0 } });
		const client = await connect(hydra);
		try {
			const result = await client.callTool({
				name: "hydradb_list",
				arguments: { kind: "memory", ...selector },
			});
			assert.equal(result.isError, true, "must not silently ignore the selector");
			assert.match((result.content as { text: string }[])[0]!.text, /only valid with kind: "knowledge"/);
			assert.equal(calls.length, 0, "rejected selectors must not list unrelated memories");
		} finally {
			await client.close();
		}
	}
});

test("hydradb_list resolves a knowledge source by provider id through source_fields", async () => {
	const { hydra, calls } = mockHydra({
		list: { sources: [{ id: "src-confluence-1", title: "Example Architecture" }], total: 1 },
	});
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_list",
		arguments: { kind: "knowledge", external_id: "123456", provider: "confluence" },
	});

	assert.notEqual(result.isError, true);
	assert.match((result.content as { text: string }[])[0]!.text, /src-confluence-1/);
	const call = calls.find((c) => c.method === "list");
	assert.ok(call, "a source-field list must reach /context/list");
	assert.deepEqual(call.args.filters, {
		sourceFields: { appExternalId: "123456", appProvider: "confluence" },
	});
	assert.equal(call.args.type, "knowledge");
	assert.equal(call.args.database, "db_test");
	await client.close();
});

test("hydradb_list combines source selectors without losing scope, ACL, ids or pagination", async () => {
	const { hydra, calls } = mockHydra({ list: { sources: [], total: 0 } });
	const client = await connect(hydra);
	try {
		const result = await client.callTool({
			name: "hydradb_list",
			arguments: {
				kind: "knowledge", external_id: "page-1", provider: "confluence",
				url: "https://example.test/wiki/pages/page-1", ids: ["source-1"],
				database: " customer_db ", collection: " research ", acl: ["user-1"],
				page: 2, page_size: 10,
			},
		});
		assert.notEqual(result.isError, true);
		assert.deepEqual(calls.map((call) => call.method), ["list"], "no unfiltered retry");
		assert.deepEqual(calls[0]!.args, {
			database: "customer_db", collection: "research", type: "knowledge",
			ids: ["source-1"], page: 2, pageSize: 10, acl: ["user-1"],
			filters: { sourceFields: {
				appExternalId: "page-1", url: "https://example.test/wiki/pages/page-1", appProvider: "confluence",
			} },
			groupThreads: false,
		});
		const text = (result.content as { text: string }[])[0]!.text;
		assert.match(text, /No visible sources.*page 2.*customer_db.*research/);
		assert.match(text, /does not prove the document was never ingested/);
		assert.match(text, /ACL unchanged/);
	} finally {
		await client.close();
	}
});

test("hydradb_list URL-only lookup identifies the default workspace on an empty result", async () => {
	const { hydra, calls } = mockHydra({ list: { sources: [], total: 0 } }, { collection: null });
	const client = await connect(hydra);
	try {
		const result = await client.callTool({
			name: "hydradb_list",
			arguments: { kind: "knowledge", url: "https://example.test/wiki/pages/page-1" },
		});
		assert.notEqual(result.isError, true);
		assert.deepEqual(calls[0]!.args.filters, {
			sourceFields: { url: "https://example.test/wiki/pages/page-1" },
		});
		assert.equal(calls[0]!.args.collection, undefined);
		assert.match((result.content as { text: string }[])[0]!.text, /No visible sources.*db_test.*workspace default/);
	} finally {
		await client.close();
	}
});

test("hydradb_list source lookups respect database and collection confinement", async () => {
	for (const override of [{ database: "forbidden" }, { collection: "forbidden" }]) {
		const { hydra, calls } = mockHydra({}, {
			allowedDatabases: ["db_test"], allowedCollections: ["col_test"],
		});
		const client = await connect(hydra);
		try {
			const result = await client.callTool({
				name: "hydradb_list",
				arguments: { kind: "knowledge", external_id: "page-1", ...override },
			});
			assert.equal(result.isError, true);
			assert.equal(calls.length, 0, "forbidden scope must fail before any outbound request");
		} finally {
			await client.close();
		}
	}
});

test("hydradb_list forwards page and page_size for memories", async () => {
	const { calls } = await listText(
		{ user_memories: [{ memory_id: "m1", memory_content: "x" }], total: 1 },
		{ kind: "memory", page: 3, page_size: 25 },
	);

	const call = calls.find((c) => c.method === "list");
	assert.ok(call, "list should reach the SDK");
	assert.equal(call.args.page, 3);
	assert.equal(call.args.pageSize, 25);
});

test("hydradb_list stays terse when one page is the whole corpus", async () => {
	const { text } = await listText(
		{
			user_memories: [{ memory_id: "m1", memory_content: "prefers tabs" }],
			total: 1,
			pagination: { page: 1, page_size: 50, total_pages: 1, has_next: false },
		},
		{ kind: "memory" },
	);

	assert.match(text, /^1 memories:/);
	assert.doesNotMatch(text, /page=/, "no next-page hint when there is no next page");
});

test("hydradb_list distinguishes an empty page from an empty store", async () => {
	const { text } = await listText(
		{ user_memories: [], total: 400 },
		{ kind: "memory", page: 99 },
	);

	assert.match(text, /No memories on page 99/);
	assert.doesNotMatch(text, /No memories stored yet/);
});

test("hydradb_list reports direct and inner degraded memory stores as errors", async () => {
	for (const [container, list] of [
		["direct", {
			success: true,
			message: "Memories temporarily unavailable",
			user_memories: [],
			total: 0,
		}],
		["inner", {
			inner: {
				success: true,
				message: "Memories temporarily unavailable",
				user_memories: [],
				total: 0,
			},
		}],
		["outer over inner", {
			success: true,
			message: "Memories temporarily unavailable",
			inner: { success: true, user_memories: [], total: 0 },
		}],
	] as const) {
		for (const metadata of [undefined, { team: "infra" }]) {
			const { hydra } = mockHydra({
				list,
			});

			const arguments_ = metadata
				? { kind: "memory" as const, metadata }
				: { kind: "memory" as const };

			const client = await connect(hydra);

			try {
				const result = await client.callTool({
					name: "hydradb_list",
					arguments: arguments_,
				});

				const text = JSON.stringify(result);

				assert.equal(result.isError, true);
				assert.match(text, /MEMORY_LIST_UNAVAILABLE/);
				assert.match(text, /not an empty database/i);

				assert.match(text, /request_id: req-from-meta/, `${container} response should retain its envelope request ID`);

				assert.doesNotMatch(text, /No memories/);
			} finally {
				await client.close();
			}
		}
	}
});

test("hydradb_list validates memory list containers on plain and filtered paths", async () => {
	for (const [scenario, list, expectedError] of [
		["direct empty", { success: true, user_memories: [], total: 0 }, undefined],
		["inner empty", { inner: { success: true, user_memories: [], total: 0 } }, undefined],
		["direct failure", { success: false, user_memories: [], total: 0 }, "INVALID_LIST_RESPONSE"],
		[
			"outer container failure",
			{ success: false, inner: { success: true, user_memories: [], total: 0 } },
			"INVALID_LIST_RESPONSE",
		],
		[
			"inner failure",
			{ inner: { success: false, user_memories: [], total: 0 } },
			"INVALID_LIST_RESPONSE",
		],
		[
			"top-level precedence",
			{
				user_memories: [],
				total: 0,
				inner: {
					success: true,
					message: "Memories temporarily unavailable",
					user_memories: [],
					total: 0,
				},
			},
			undefined,
		],
	] as const) {
		for (const metadata of [undefined, { team: "infra" }]) {
			const { hydra } = mockHydra({ list });
			const client = await connect(hydra);
			const path = metadata ? "filtered" : "plain";

			try {
				const result = await client.callTool({
					name: "hydradb_list",
					arguments: metadata ? { kind: "memory", metadata } : { kind: "memory" },
				});

				const text = JSON.stringify(result);

				if (expectedError) {
					assert.equal(result.isError, true, `${scenario} should fail on the ${path} path`);
					assert.match(text, new RegExp(expectedError));
					assert.match(text, /request_id: req-from-meta/);
				} else {
					assert.notEqual(result.isError, true, `${scenario} should succeed on the ${path} path`);
					assert.doesNotMatch(text, /MEMORY_LIST_UNAVAILABLE/);
					assert.match(
						text,
						metadata ? /No memories match the supplied metadata filters/ : /No memories stored yet/,
					);
					assert.deepEqual(
						z.object({
							items: z.array(z.object({}).passthrough()),
							shown: z.literal(0),
							total: z.literal(0),
							page: z.literal(1),
							has_more: z.literal(false),
						}).parse(result.structuredContent),
						{ items: [], shown: 0, total: 0, page: 1, has_more: false },
					);
				}
			} finally {
				await client.close();
			}
		}
	}
});

test("hydradb_list renders nonempty memory rows decoded by SDK 2.1.8", async (t) => {
	const fetchMock = t.mock.method(globalThis, "fetch", async () =>
		new Response(
			JSON.stringify({
				success: true,
				data: {
					user_memories: [
						{ memory_id: "memory-1", memory_content: "prefers dark mode" },
					],
					total: 1,
				},
			}),
			{ status: 200 },
		),
	);

	const hydra = new HydraDB({
		token: "t",
		database: "db_test",
		collection: "col_test",
		maxRetries: 0,
	});

	const client = await connect(hydra);

	try {
		const result = await client.callTool({
			name: "hydradb_list",
			arguments: { kind: "memory" },
		});

		const text = z.array(z.object({ text: z.string() })).parse(result.content)[0]!.text;

		const items = z.object({
			items: z.array(z.object({ id: z.string(), content: z.string() })),
		}).parse(result.structuredContent).items;

		assert.notEqual(result.isError, true);
		assert.match(text, /\[memory-1\] prefers dark mode/);
		assert.deepEqual(items, [{ id: "memory-1", content: "prefers dark mode" }]);
		assert.equal(fetchMock.mock.callCount(), 1);
	} finally {
		await client.close();
	}
});

// The header printed the corpus-wide `total` above a single page of rows:
// "412 sources:" over 50 lines, no truncation marker, no way to reach the rest.
// The count was right about the corpus and wrong about what the caller saw.
test("hydradb_list does not print a corpus total above one page of sources", async () => {
	const { text } = await listText(
		{
			sources: [
				{ id: "s1", title: "Q3 report", type: "file" },
				{ id: "s2", title: "Runbook", type: "file" },
			],
			total: 412,
			pagination: { page: 1, page_size: 2, total_pages: 206, has_next: true },
		},
		{ kind: "knowledge" },
	);

	assert.match(text, /2 of 412/);
	assert.doesNotMatch(
		text,
		/^412 sources:/,
		"the corpus total must not be presented as the number shown",
	);
	assert.match(text, /page=2/);
});

test("hydradb_list forwards page and page_size for knowledge", async () => {
	const { calls } = await listText(
		{ sources: [{ id: "s1" }], total: 1 },
		{ kind: "knowledge", page: 2, page_size: 10 },
	);

	const call = calls.find((c) => c.method === "list");
	assert.ok(call);
	assert.equal(call.args.type, "knowledge");
	assert.equal(call.args.page, 2);
	assert.equal(call.args.pageSize, 10);
});

test("hydradb_list distinguishes an empty source page from an empty corpus", async () => {
	const { text } = await listText(
		{ sources: [], total: 400 },
		{ kind: "knowledge", page: 99 },
	);

	assert.match(text, /No sources on page 99/);
	assert.doesNotMatch(text, /No sources found/);
});

// hydradb_list declared `source_ids` for both families but the memory branch
// called runListMemories() with no arguments, so the filter was dropped in
// silence. Worse than an ordinary no-op: source-to-many-memories fan-out is real
// (that is what source_id does on ingest), so a caller handed 40 unfiltered rows
// has a coherent explanation ready — "those two sources expanded into 40" — and
// reports them as filtered. Nothing in the response contradicts it.
test("hydradb_list honours source_ids when listing memories", async () => {
	const { calls } = await listText(
		{ user_memories: [{ memory_id: "m1", memory_content: "x" }], total: 1 },
		{ kind: "memory", source_ids: ["s1", "s2"] },
	);

	const call = calls.find((c) => c.method === "list");
	assert.ok(call, "list should reach the SDK");
	assert.equal(call.args.type, "memory");
	assert.deepEqual(
		call.args.ids,
		["s1", "s2"],
		"source_ids must reach the wire, not be silently dropped",
	);
});

test("hydradb_list omits ids entirely when source_ids is not given", async () => {
	const { calls } = await listText(
		{ user_memories: [], total: 0 },
		{ kind: "memory" },
	);

	assert.equal(calls.find((c) => c.method === "list")?.args.ids, undefined);
});

// `mcp-conversation-${Date.now()}` collides for two ingests in the same
// millisecond, and because upsert is true the second REPLACES the first while
// reporting success. Nothing surfaces the loss.
test("generated conversation source ids do not collide within a millisecond", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	// Issued concurrently so they land in the same millisecond on any machine
	// fast enough to matter — which is the case the old id could not survive.
	await Promise.all(
		Array.from({ length: 20 }, () =>
			client.callTool({
				name: "hydradb_ingest",
				arguments: { turns: [{ user: "hi", assistant: "hello" }] },
			}),
		),
	);

	const ids = calls
		.filter((c) => c.method === "ingest")
		.map((c) => {
			const item = (JSON.parse(String(c.args.memories)) as Record<string, unknown>[])[0]!;

			return String(item.source_id);
		});

	assert.equal(ids.length, 20);
	assert.equal(new Set(ids).size, 20, "every generated source id must be distinct");

	for (const id of ids) {
		assert.match(id, /^mcp-conversation-\d+-[0-9a-f]{8}$/);
	}

	await client.close();
});

test("an explicit source_id is still used verbatim", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	await client.callTool({
		name: "hydradb_ingest",
		arguments: {
			turns: [{ user: "hi", assistant: "hello" }],
			source_id: "session-42",
		},
	});

	const item = (
		JSON.parse(String(calls.find((c) => c.method === "ingest")!.args.memories)) as Record<string, unknown>[]
	)[0]!;

	assert.equal(item.source_id, "session-42");

	await client.close();
});

// upsert was hardcoded true with no way to opt out, while PARAM.source_id told
// the caller to reuse a session id — a combination that silently destroys the
// earlier memory. The default stays true (the SDK retries POSTs, and upsert is
// what stops a retry duplicating), but it is now the caller's choice.
test("hydradb_ingest defaults to overwriting, preserving retry safety", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	await client.callTool({
		name: "hydradb_ingest",
		arguments: { text: "a note", source_id: "s1" },
	});

	assert.equal(calls.find((c) => c.method === "ingest")?.args.upsert, "true");
	await client.close();
});

test("hydradb_ingest forwards overwrite:false as an opt-out", async () => {
	for (const path of [
		{ text: "a note", source_id: "s1", overwrite: false },
		{
			turns: [{ user: "hi", assistant: "hello" }],
			source_id: "s1",
			overwrite: false,
		},
	]) {
		const { hydra, calls } = mockHydra();
		const client = await connect(hydra);

		await client.callTool({ name: "hydradb_ingest", arguments: path });

		assert.equal(
			calls.find((c) => c.method === "ingest")?.args.upsert,
			"false",
			`overwrite must reach the wire on both ingest paths (${Object.keys(path).join(",")})`,
		);
		await client.close();
	}
});

/** Call hydradb_inspect against a given API response and return the rendered text. */
async function inspectText(
	inspect: unknown,
	args: Record<string, unknown>,
): Promise<string> {
	const { hydra } = mockHydra({ inspect });
	const client = await connect(hydra);
	const result = await client.callTool({ name: "hydradb_inspect", arguments: args });
	await client.close();

	return (result.content as { text: string }[])[0]?.text ?? "";
}

// presignedUrl was never read, so the one mode whose entire purpose is the link
// returned "(no text content)". Documented in the schema and the README, and it
// could not work. There was also no test of runInspect at all.
test("hydradb_inspect returns the download link for mode url", async () => {
	const text = await inspectText(
		{
			success: true,
			presignedUrl: "https://example.invalid/signed",
			content: "the extracted text",
		},
		{ source_id: "s1", mode: "url" },
	);

	assert.match(text, /https:\/\/example\.invalid\/signed/);
	assert.doesNotMatch(
		text,
		/the extracted text/,
		"url mode asks for the link instead of the content",
	);
	assert.doesNotMatch(text, /no text content/);
});

test("hydradb_inspect returns both link and content for mode both", async () => {
	const text = await inspectText(
		{
			success: true,
			presignedUrl: "https://example.invalid/signed",
			content: "the extracted text",
		},
		{ source_id: "s1", mode: "both" },
	);

	assert.match(text, /https:\/\/example\.invalid\/signed/);
	assert.match(text, /the extracted text/);
});

test("hydradb_inspect defaults to content and does not mention a link", async () => {
	const text = await inspectText(
		{
			success: true,
			presignedUrl: "https://example.invalid/signed",
			content: "the extracted text",
		},
		{ source_id: "s1" },
	);

	assert.match(text, /the extracted text/);
	assert.doesNotMatch(text, /example\.invalid/);
});

test("hydradb_inspect says so when a link was asked for and none exists", async () => {
	const text = await inspectText(
		{ success: true, content: "the extracted text" },
		{ source_id: "s1", mode: "url" },
	);

	assert.match(text, /No download URL available/);
});

test("hydradb_inspect reports a soft failure without erroring", async () => {
	const text = await inspectText(
		{ success: false, error: "source not found" },
		{ source_id: "missing" },
	);

	assert.match(text, /Could not fetch source missing/);
	assert.match(text, /source not found/);
});

// hydradb_query searches knowledge, hydradb_list browses it, hydradb_inspect
// reads it and hydradb_delete removes it — and nothing could create it. `kind`
// was pinned to "memory" at both ingest call sites, so the wrapper's entire
// knowledge branch was unreachable. A caller told "index this design doc as
// knowledge" silently produced a memory instead.
test("hydradb_ingest can write knowledge", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_ingest",
		arguments: { text: "# Design doc\n\nbody", kind: "knowledge", title: "Design" },
	});

	assert.notEqual(result.isError, true);
	const call = calls.find((c) => c.method === "ingest");
	assert.ok(call, "ingest should reach the SDK");
	assert.equal(call.args.type, "knowledge");
	// Knowledge travels as a multipart document, never as a memory item.
	assert.equal(call.args.memories, undefined);
	assert.ok(call.args.documents, "knowledge must be sent as a document part");

	await client.close();
});

test("hydradb_ingest still defaults to memory", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	await client.callTool({
		name: "hydradb_ingest",
		arguments: { text: "a note" },
	});

	const call = calls.find((c) => c.method === "ingest");
	assert.equal(call?.args.type, "memory");
	assert.ok(call?.args.memories, "memory must still travel as a memory item");

	const item = z.array(z.object({ custom_instructions: z.string() }))
		.parse(JSON.parse(String(call?.args.memories)))[0]!;

	assert.match(item.custom_instructions, /user preferences/);

	await client.close();
});

// The wrapper rejects memory-only params on the knowledge branch; the server
// must not send them itself, or every knowledge write would fail.
test("hydradb_ingest omits memory-only fields when writing knowledge", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_ingest",
		arguments: { text: "body", kind: "knowledge" },
	});

	assert.notEqual(
		result.isError,
		true,
		"knowledge ingest must not trip the wrapper's memory-only guard",
	);
	await client.close();
});

test("hydradb_ingest refuses to file a conversation as knowledge", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_ingest",
		arguments: {
			turns: [{ user: "hi", assistant: "hello" }],
			kind: "knowledge",
		},
	});

	assert.equal(result.isError, true);
	assert.match(
		(result.content as { text: string }[])[0]!.text,
		/conversations are memories/,
	);
	assert.equal(calls.filter((c) => c.method === "ingest").length, 0);

	await client.close();
});

// Ingestion is asynchronous — the upload returns when the source is queued, and
// indexing runs through graph extraction for seconds afterwards. A caller that
// saves then immediately queries to confirm gets "No relevant context items
// found" and concludes the save failed, then re-saves — which under upsert
// replaces what it just wrote. The tool result never said any of this.
test("hydradb_ingest warns that indexing is asynchronous", async () => {
	const text = await ingestText(
		{ success: true, successCount: 1, failedCount: 0, message: "", results: [] },
		{ text: "a note" },
	);

	assert.match(text, /asynchronous/i);
	assert.match(text, /hydradb_status/);
});

test("hydradb_status reports per-source indexing state", async () => {
	const { hydra } = mockHydra();
	const client = await connect(hydra);
	// context.status is not part of the Responses override map, so drive it
	// through a purpose-built stub.
	await client.close();

	const sdk = {
		context: {
			status: () =>
				Promise.resolve({
					data: {
						statuses: [
							{ id: "s1", indexingStatus: "completed" },
							{ id: "s2", indexingStatus: "graph_creation" },
							{
								id: "s3",
								indexingStatus: "errored",
								errorMessage: "extraction timed out",
								errorCode: "TIMEOUT",
							},
						],
					},
					success: true,
				}),
		},
	} as unknown as HydraDBClient;

	const client2 = await connect(
		new HydraDB({ token: "t", database: "db_test" }, sdk),
	);

	const result = await client2.callTool({
		name: "hydradb_status",
		arguments: { ids: ["s1", "s2", "s3"] },
	});

	const out = (result.content as { text: string }[])[0]!.text;

	assert.match(out, /s1: completed/);
	assert.match(out, /s2: graph_creation/);
	assert.match(out, /s3: errored .* extraction timed out \[TIMEOUT\]/);
	// graph_creation is a real live value that is not final, so it counts as
	// still in progress; errored is final, so it does not (ENG-3906).
	assert.match(out, /1 still indexing/);

	await client2.close();
});

// ENG-3906: `errored` is the API's only failure status. A source that errored
// is final: it must not be reported as still indexing, or an agent polls it
// for ever.
test("hydradb_status treats errored as final and says so", async () => {
	const sdk = {
		context: {
			status: () =>
				Promise.resolve({
					data: {
						statuses: [
							{ id: "s1", indexingStatus: "completed" },
							{ id: "s2", indexingStatus: "errored", errorMessage: "graph write failed", errorCode: "E6003" },
						],
					},
					success: true,
				}),
		},
	} as unknown as HydraDBClient;

	const client = await connect(new HydraDB({ token: "t", database: "db_test" }, sdk));
	const result = await client.callTool({ name: "hydradb_status", arguments: { ids: ["s1", "s2"] } });
	const out = (result.content as { text: string }[])[0]!.text;

	assert.doesNotMatch(out, /still indexing/);
	assert.match(out, /s2: errored .* graph write failed \[E6003\]/);
	assert.match(out, /All sources have reached a terminal state; 1 reported errored/);
	assert.doesNotMatch(out, /will not become searchable|Re-ingest/i);

	await client.close();
});

// The API also answers `errored` with E9001 when its own status read fails,
// even for a source that indexed fine. The summary must report the error, not
// claim the source failed for good or tell the agent to re-ingest it.
test("hydradb_status does not call a failed status read a failed source", async () => {
	const sdk = {
		context: {
			status: () =>
				Promise.resolve({
					data: {
						statuses: [
							{
								id: "s1",
								indexingStatus: "errored",
								errorCode: "E9001",
								errorMessage:
									"An unexpected error occurred while processing your file. Please try again. If the issue persists, contact support@hydradb.com.",
							},
						],
					},
					success: true,
				}),
		},
	} as unknown as HydraDBClient;

	const client = await connect(new HydraDB({ token: "t", database: "db_test" }, sdk));
	const result = await client.callTool({ name: "hydradb_status", arguments: { ids: ["s1"] } });
	const out = (result.content as { text: string }[])[0]!.text;

	assert.doesNotMatch(out, /still indexing/);
	assert.match(out, /s1: errored .*\[E9001\]/);
	assert.match(out, /1 reported errored/);
	assert.doesNotMatch(out, /will not become searchable|Re-ingest/i);

	await client.close();
});

test("hydradb_status says when everything is settled", async () => {
	const sdk = {
		context: {
			status: () =>
				Promise.resolve({
					data: { statuses: [{ id: "s1", indexingStatus: "completed" }] },
					success: true,
				}),
		},
	} as unknown as HydraDBClient;

	const client = await connect(new HydraDB({ token: "t", database: "db_test" }, sdk));

	const result = await client.callTool({
		name: "hydradb_status",
		arguments: { ids: ["s1"] },
	});

	assert.match(
		(result.content as { text: string }[])[0]!.text,
		/All sources have reached a terminal state/,
	);
	await client.close();
});

// Greptile, PR #46: on a non-first FINAL page, `total > shown` is still true
// (12 shown of 412) and was advertising a page that does not exist.
test("hydradb_list does not advertise a next page on the last page", async () => {
	const { text } = await listText({
		user_memories: Array.from({ length: 12 }, (_, i) => ({
			memory_id: `m${i}`,
			memory_content: "x",
		})),
		total: 412,
		pagination: { page: 9, page_size: 50, total_pages: 9, has_next: false },
	}, { kind: "memory", page: 9 });

	assert.match(text, /12 of 412 \(page 9\)/);
	assert.doesNotMatch(text, /page=10/, "there is no page 10");
	assert.doesNotMatch(text, /for more/);
});

// Same shape, but the server sent no has_next — the page arithmetic has to
// reach the same conclusion.
test("hydradb_list infers the last page from total_pages when has_next is absent", async () => {
	const { text } = await listText({
		user_memories: [{ memory_id: "m1", memory_content: "x" }],
		total: 412,
		pagination: { page: 9, page_size: 50, total_pages: 9 },
	}, { kind: "memory", page: 9 });

	assert.doesNotMatch(text, /for more/);
});

test("hydradb_list still advertises a next page in the middle of a corpus", async () => {
	const { text } = await listText({
		user_memories: Array.from({ length: 50 }, (_, i) => ({
			memory_id: `m${i}`,
			memory_content: "x",
		})),
		total: 412,
		pagination: { page: 2, page_size: 50, total_pages: 9, has_next: true },
	}, { kind: "memory", page: 2 });

	assert.match(text, /page=3 for more/);
});

// `res.content ?? res.contentBase64` with no cap anywhere. contentBase64 is the
// binary fallback and base64 inflates 4/3, so a 1 MB scanned PDF became ~1.4M
// characters in a single call — a whole context window, unrecoverable, from a
// tool annotated readOnlyHint that clients call speculatively.
test("hydradb_inspect never inlines binary content", async () => {
	const text = await inspectText(
		{
			success: true,
			contentBase64: "A".repeat(200_000),
			contentType: "application/pdf",
			sizeBytes: 1_048_576,
			inferredContent: "A scanned quarterly report.",
		},
		{ source_id: "s1" },
	);

	assert.doesNotMatch(text, /A{100}/, "base64 payload must never reach the caller");
	assert.match(text, /binary application\/pdf/);
	assert.match(text, /1048576 bytes/);
	assert.match(text, /mode:"url"/, "must say how to actually get the file");
	// The LLM summary is what the caller usually wanted anyway.
	assert.match(text, /A scanned quarterly report/);
});

test("hydradb_inspect caps long text and says how to continue", async () => {
	const body = "x".repeat(50_000);

	const text = await inspectText(
		{ success: true, content: body },
		{ source_id: "s1" },
	);

	assert.ok(text.length < 25_000, `expected a bounded result, got ${text.length} chars`);
	assert.match(text, /truncated: showing characters 0-20000 of 50000/);
	assert.match(text, /offset=20000/);
});

test("hydradb_inspect honours offset and limit", async () => {
	const body = "abcdefghij".repeat(1000); // 10k chars

	const text = await inspectText(
		{ success: true, content: body },
		{ source_id: "s1", offset: 5000, limit: 100 },
	);

	assert.match(text, /showing characters 5000-5100 of 10000/);
	assert.match(text, /offset=5100/);
});

test("hydradb_inspect returns short content whole, with no truncation noise", async () => {
	const text = await inspectText(
		{ success: true, content: "a short document" },
		{ source_id: "s1" },
	);

	assert.match(text, /a short document/);
	assert.doesNotMatch(text, /truncated/);
});

// text and turns were unbounded. The whole payload is materialised before it is
// sent, so an oversized body is best case a 413 after uploading all of it,
// worst case an OOM in this process.
test("hydradb_ingest rejects oversized text locally", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_ingest",
		arguments: { text: "x".repeat(1_000_001) },
	});

	assert.equal(result.isError, true);
	assert.match((result.content as { text: string }[])[0]!.text, /at most 1000000 characters/);
	assert.equal(
		calls.filter((c) => c.method === "ingest").length,
		0,
		"an oversized body must not be uploaded before being rejected",
	);

	await client.close();
});

test("hydradb_ingest rejects too many turns locally", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_ingest",
		arguments: {
			turns: Array.from({ length: 501 }, () => ({ user: "hi", assistant: "hello" })),
		},
	});

	assert.equal(result.isError, true);
	assert.match((result.content as { text: string }[])[0]!.text, /at most 500 turns/);
	assert.equal(calls.filter((c) => c.method === "ingest").length, 0);

	await client.close();
});

test("hydradb_ingest accepts a realistically large document", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_ingest",
		arguments: { text: "x".repeat(500_000) },
	});

	assert.notEqual(result.isError, true, "the ceiling must not reject ordinary documents");
	assert.equal(calls.filter((c) => c.method === "ingest").length, 1);

	await client.close();
});


/** Call a tool and return both the rendered text and the isError flag. */
async function callRaw(
	responses: Responses,
	name: string,
	args: Record<string, unknown>,
): Promise<{ text: string; isError: unknown }> {
	const { hydra } = mockHydra(responses);
	const client = await connect(hydra);
	const result = await client.callTool({ name, arguments: args });
	await client.close();

	return {
		text: (result.content as { text: string }[])[0]?.text ?? "",
		isError: result.isError,
	};
}

// Three contracts for "it didn't work" used to coexist: thrown errors became
// isError:true, while a failed inspect and a server-REFUSED delete returned
// plain text with isError absent. A client branching on isError read
// "Could NOT delete X - the server refused" as a success.
test("a failed inspect is flagged as an error", async () => {
	const { text, isError } = await callRaw(
		{ inspect: { success: false, error: "source not found" } },
		"hydradb_inspect",
		{ source_id: "missing" },
	);

	assert.equal(isError, true);
	// The wording is deliberate and survives the flag — a thrown error would
	// replace it with something generic.
	assert.match(text, /Could not fetch source missing: source not found/);
});

test("a server-refused delete is flagged as an error", async () => {
	const { text, isError } = await callRaw(
		{
			delete: {
				success: false,
				message: "Source is still processing; retry deletion after ingestion completes",
				deletedCount: 0,
				results: [{ id: "s1", error: "Source is still processing" }],
			},
		},
		"hydradb_delete",
		{ id: "s1", kind: "knowledge" },
	);

	assert.equal(isError, true);
	assert.match(text, /Could NOT delete/);
});

// The benign case is NOT an error: the server succeeded, the id simply is not
// there. Flagging it would push callers to retry something that cannot succeed.
test("a delete that found nothing is not flagged as an error", async () => {
	const { text, isError } = await callRaw(
		{ delete: { success: true, deletedCount: 0 } },
		"hydradb_delete",
		{ id: "mem-1" },
	);

	assert.notEqual(isError, true);
	assert.match(text, /nothing was deleted/i);
});

test("a successful delete is not flagged as an error", async () => {
	const { isError } = await callRaw(
		{ delete: { success: true, userMemoryDeleted: 1 } },
		"hydradb_delete",
		{ id: "mem-1" },
	);

	assert.notEqual(isError, true);
});

// Greptile, PR #47: server.close() tears down the transport but does not wait
// for handlers already running, so SIGTERM during an ingest killed the process
// mid-write — and since a reused source_id replaces, "did it commit?" is not a
// question the caller can settle by retrying.
test("in-flight tool calls are tracked so shutdown can wait for them", async () => {
	let release!: () => void;

	const blocked = new Promise<void>((resolve) => {
		release = resolve;
	});

	const sdk = {
		query: async () => {
			await blocked;

			return { data: { chunks: [] }, success: true };
		},
	} as unknown as HydraDBClient;

	const client = await connect(new HydraDB({ token: "t", database: "db" }, sdk));

	assert.equal(inFlightCount(), 0, "nothing should be in flight before the call");

	const call = client.callTool({ name: "hydradb_query", arguments: { query: "q" } });
	// Let the handler start.
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(inFlightCount(), 1, "the running call must be visible to shutdown");

	// awaitInFlight must not resolve while the handler is still running.
	let drained = false;
	void awaitInFlight().then(() => {
		drained = true;
	});
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(drained, false, "drain resolved while a call was still running");

	release();
	await call;
	await new Promise((r) => setTimeout(r, 10));

	assert.equal(inFlightCount(), 0);
	assert.equal(drained, true, "drain must resolve once the last call finishes");

	await client.close();
});

test("a failing tool call still decrements the in-flight count", async () => {
	const sdk = {
		query: () => Promise.reject(new Error("boom")),
	} as unknown as HydraDBClient;

	const client = await connect(new HydraDB({ token: "t", database: "db" }, sdk));

	await client.callTool({ name: "hydradb_query", arguments: { query: "q" } });

	assert.equal(
		inFlightCount(),
		0,
		"a thrown handler must not leave the process permanently undrainable",
	);
	await client.close();
});

// A handler that rejects an argument combination BEFORE it awaits anything
// throws synchronously; trackInFlight must still decrement, or shutdown hangs.
// The list source-selector guard (kind:"memory" + external_id) is such a path.
test("a synchronously-rejected tool call still decrements the in-flight count", async () => {
	const { hydra } = mockHydra({ list: { user_memories: [], total: 0 } });
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_list",
		arguments: { kind: "memory", external_id: "123456" },
	});

	assert.equal(result.isError, true, "the guard should reject, not silently pass");
	assert.equal(
		inFlightCount(),
		0,
		"a synchronous throw must not leave the process permanently undrainable",
	);
	await client.close();
});

// Greptile, PR #47: the binary branch appended the server's summary without
// applying the budget, so the path that exists to keep this response small
// became its own way of blowing past it.
test("hydradb_inspect bounds the binary summary too", async () => {
	const text = await inspectText(
		{
			success: true,
			contentBase64: "AAAA",
			contentType: "application/pdf",
			sizeBytes: 1024,
			inferredContent: "y".repeat(60_000),
		},
		{ source_id: "s1" },
	);

	assert.ok(text.length < 25_000, `summary must obey the budget, got ${text.length} chars`);
	assert.match(text, /truncated: 60000 chars total/);
});

// Greptile, PR #47: draining alone leaves a window. A call arriving after the
// in-flight counter reaches zero but before the transport closes was accepted
// and then aborted by the close — the caller of an ingest cannot then tell
// whether the write committed, which is exactly what draining exists to prevent.
test("no new tool call is accepted once shutdown has begun", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	beginShutdown();

	try {
		const result = await client.callTool({
			name: "hydradb_query",
			arguments: { query: "q" },
		});

		assert.equal(result.isError, true, "a call after shutdown must be refused");
		assert.match(
			(result.content as { text: string }[])[0]!.text,
			/shutting down/i,
		);
		assert.equal(
			calls.length,
			0,
			"a refused call must not reach the API — that write must not happen",
		);
	} finally {
		__resetShutdown();
		await client.close();
	}
});

test("calls are accepted again once the shutdown flag is cleared", async () => {
	// mockHydraWithLayout so the layout probe lands in `raw`, not `calls` — the
	// assertion below counts the SDK calls a query makes.
	const { hydra, calls } = mockHydraWithLayout("split");
	const client = await connect(hydra);

	await client.callTool({ name: "hydradb_query", arguments: { query: "q" } });
	assert.equal(calls.length, 1);

	await client.close();
});

/** Tool names advertised by a server built under the given env. */
async function listedTools(legacy: string | undefined): Promise<string[]> {
	const previous = process.env.HYDRADB_MCP_LEGACY_TOOLS;

	if (legacy == null) delete process.env.HYDRADB_MCP_LEGACY_TOOLS;
	else process.env.HYDRADB_MCP_LEGACY_TOOLS = legacy;

	const client = await connect(mockHydra().hydra);
	const { tools } = await client.listTools();
	await client.close();

	if (previous == null) delete process.env.HYDRADB_MCP_LEGACY_TOOLS;
	else process.env.HYDRADB_MCP_LEGACY_TOOLS = previous;

	return tools.map((t) => t.name);
}

// The alias names are systematically better literal matches for how users
// phrase requests than the canonical ones ("search my memory" -> hydra_db_search
// exactly), and picking one costs real capability: hydra_db_ingest_conversation
// cannot set kind, overwrite, title, infer or is_markdown.
test("deprecated aliases are not registered by default", async () => {
	const names = await listedTools(undefined);

	for (const canonical of CANONICAL_TOOL_NAMES) {
		assert.ok(names.includes(canonical), `${canonical} must always be registered`);
	}

	for (const alias of DEPRECATED_TOOL_NAMES) {
		assert.ok(!names.includes(alias), `${alias} must be off by default`);
	}

	// The graph family IS on by default — it is a product surface with no other
	// client exposing it, not a legacy alias. So is database management.
	assert.equal(
		names.length,
		CANONICAL_TOOL_NAMES.length + GRAPH_TOOL_NAMES.length + CONNECTOR_TOOL_NAMES.length + DATABASE_TOOL_NAMES.length,
	);
});

test("HYDRADB_MCP_LEGACY_TOOLS restores every alias", async () => {
	const names = await listedTools("1");

	for (const alias of DEPRECATED_TOOL_NAMES) {
		assert.ok(names.includes(alias), `${alias} should return when opted in`);
	}

	assert.equal(
		names.length,
		CANONICAL_TOOL_NAMES.length +
			GRAPH_TOOL_NAMES.length +
			CONNECTOR_TOOL_NAMES.length +
			DATABASE_TOOL_NAMES.length +
			DEPRECATED_TOOL_NAMES.length,
	);
});

/** Tool names advertised under the given HYDRADB_MCP_DATABASE_TOOLS value. */
async function toolsWithDatabaseFlag(value: string | undefined): Promise<string[]> {
	const previous = process.env.HYDRADB_MCP_DATABASE_TOOLS;

	if (value == null) delete process.env.HYDRADB_MCP_DATABASE_TOOLS;
	else process.env.HYDRADB_MCP_DATABASE_TOOLS = value;

	try {
		const client = await connect(mockHydra().hydra);
		const { tools } = await client.listTools();
		await client.close();

		return tools.map((t) => t.name);
	} finally {
		if (previous == null) delete process.env.HYDRADB_MCP_DATABASE_TOOLS;
		else process.env.HYDRADB_MCP_DATABASE_TOOLS = previous;
	}
}

test("the database management tools are registered by default", async () => {
	const names = await toolsWithDatabaseFlag(undefined);

	for (const name of DATABASE_TOOL_NAMES) {
		assert.ok(names.includes(name), `${name} should be registered by default`);
	}
});

test("HYDRADB_MCP_DATABASE_TOOLS=0 withholds only the database management tools", async () => {
	const names = await toolsWithDatabaseFlag("0");

	for (const name of DATABASE_TOOL_NAMES) {
		assert.ok(!names.includes(name), `${name} should be withheld`);
	}

	// hydradb_databases and the collection tools are not part of the family.
	for (const name of CANONICAL_TOOL_NAMES) {
		assert.ok(names.includes(name), `${name} must stay registered`);
	}

	assert.equal(
		names.length,
		CANONICAL_TOOL_NAMES.length + GRAPH_TOOL_NAMES.length + CONNECTOR_TOOL_NAMES.length,
	);
});

test("the legacy opt-in accepts the usual truthy spellings and nothing else", async () => {
	for (const on of ["1", "true", "TRUE", "yes", "on", " 1 "]) {
		assert.ok(legacyToolsEnabled({ HYDRADB_MCP_LEGACY_TOOLS: on }), `"${on}" should enable`);
	}

	for (const off of ["0", "false", "no", "off", "", "maybe"]) {
		assert.ok(
			!legacyToolsEnabled({ HYDRADB_MCP_LEGACY_TOOLS: off }),
			`"${off}" should not enable`,
		);
	}

	assert.ok(!legacyToolsEnabled({}));
});

// The point of the gate is the manifest a client pays for on every conversation.
test("dropping the aliases materially shrinks the tool manifest", async () => {
	const measure = async (legacy: string | undefined) => {
		const previous = process.env.HYDRADB_MCP_LEGACY_TOOLS;

		if (legacy == null) delete process.env.HYDRADB_MCP_LEGACY_TOOLS;
		else process.env.HYDRADB_MCP_LEGACY_TOOLS = legacy;
		const client = await connect(mockHydra().hydra);
		const size = JSON.stringify((await client.listTools()).tools).length;
		await client.close();

		if (previous == null) delete process.env.HYDRADB_MCP_LEGACY_TOOLS;
		else process.env.HYDRADB_MCP_LEGACY_TOOLS = previous;

		return size;
	};

	const lean = await measure(undefined);
	const withAliases = await measure("1");
	const saved = withAliases - lean;

	assert.ok(
		saved >= DEPRECATED_TOOL_NAMES.length * 1_000,
		`expected at least 1,000 saved characters per alias, got ${saved} total`,
	);
});

// `hydradb_list({})` returned memories only and read as the complete inventory,
// so a caller asking "what does Hydra DB have?" never saw the knowledge corpus —
// which hydradb_query searches by default. `kind` also meant three different
// things across three tools (query defaults to `all`, list and delete to
// `memory`), so a model that learned "kind covers everything" from query read an
// empty-of-knowledge listing as proof no knowledge exists.
test("hydradb_list requires kind rather than silently picking one", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	const result = await client.callTool({ name: "hydradb_list", arguments: {} });

	assert.equal(result.isError, true);
	const listCalls = calls.filter((c) => c.method === "list");
	assert.equal(listCalls.length, 0);
	assert.match(
		(result.content as { text: string }[])[0]?.text ?? "",
		/explicit kind|type.*required|pass.*kind/i,
		"a memory-only listing must not read as the whole store",
	);

	await client.close();
});

// The note is for a kind the HOST chose. A caller who asked for memories knows
// what they asked for, and telling them again is noise on every page.
test("hydradb_list does not add the corpus note when the caller named the kind", async () => {
	const { text } = await listText(
		{ user_memories: [{ memory_id: "m1", memory_content: "prefers tabs" }], total: 1 },
		{ kind: "memory" },
	);
	assert.doesNotMatch(text, /separate corpus/i);
});

// The whole point of making it optional: a unified database resolves to its one
// corpus with no failed request and no kind for the model to invent.
test("hydradb_list without kind lists unified on a unified database", async () => {
	const { hydra, raw } = mockHydraWithLayout("unified");
	const client = await connect(hydra);
	const res = await client.callTool({ name: "hydradb_list", arguments: {} });
	assert.notEqual(res.isError, true);
	// The unified list goes over the raw path with NO `type` (CONTRACT: never
	// send it there); the resolved kind still shows in the structured result.
	const listBody = raw.find((c) => c.path === "/context/list")!.body as Record<string, unknown>;
	assert.equal("type" in listBody, false);
	assert.equal((res.structuredContent as { kind: string }).kind, "unified");
	await client.close();
});

test("hydradb_list still serves each family when kind is given", async () => {
	for (const kind of ["memory", "knowledge"] as const) {
		const { calls } = await listText(
			{ user_memories: [], sources: [], total: 0 },
			{ kind },
		);

		assert.equal(calls.find((c) => c.method === "list")?.args.type, kind);
	}
});

// `title` is the ONLY per-chunk label buildRecalledContext renders, so the old
// constant default meant fifty untitled saves produced fifty recall results all
// reading "Source: MCP Memory" — no way to cite a fact's origin, or to tell two
// chunks apart.
test("hydradb_ingest derives a title instead of stamping a constant", async () => {
	const cases: [string, string][] = [
		["Prefers tabs over spaces in every language.", "Prefers tabs over spaces in every language."],
		["# Restart runbook\n\nRestart order: api, worker.", "Restart runbook"],
		["   \n  \n", "Untitled note"],
	];

	for (const [text, expected] of cases) {
		const { hydra, calls } = mockHydra();
		const client = await connect(hydra);
		await client.callTool({ name: "hydradb_ingest", arguments: { text } });

		const item = (
			JSON.parse(String(calls.find((c) => c.method === "ingest")!.args.memories)) as Record<string, unknown>[]
		)[0]!;

		assert.equal(item.title, expected, `title derived from: ${JSON.stringify(text)}`);
		assert.notEqual(item.title, "MCP Memory");
		await client.close();
	}
});

test("a long first line is truncated rather than used whole as a title", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);
	await client.callTool({
		name: "hydradb_ingest",
		arguments: { text: `${"word ".repeat(40)}\nsecond line` },
	});

	const item = (
		JSON.parse(String(calls.find((c) => c.method === "ingest")!.args.memories)) as Record<string, unknown>[]
	)[0]!;

	assert.ok(String(item.title).length <= 61, `title too long: ${item.title}`);
	assert.match(String(item.title), /…$/);
	await client.close();
});

test("an explicit title always wins", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);
	await client.callTool({
		name: "hydradb_ingest",
		arguments: { text: "# Heading\n\nbody", title: "Deployment rollback policy" },
	});

	const item = (
		JSON.parse(String(calls.find((c) => c.method === "ingest")!.args.memories)) as Record<string, unknown>[]
	)[0]!;

	assert.equal(item.title, "Deployment rollback policy");
	await client.close();
});

// `destructiveHint` was absent from the register() annotations type, so no tool
// could declare it — and the MCP spec defaults it to TRUE for any non-readonly
// tool. A spec-following host therefore read hydradb_ingest as destructive and
// could prompt before every proactive save, killing the behaviour the
// instructions ask for. hydradb_delete meanwhile was destructive only by
// absence, one refactor away from flipping.
test("every tool declares all four behaviour hints explicitly", async () => {
	process.env.HYDRADB_MCP_LEGACY_TOOLS = "1";
	const client = await connect(mockHydra().hydra);
	const { tools } = await client.listTools();
	delete process.env.HYDRADB_MCP_LEGACY_TOOLS;

	for (const tool of tools) {
		const a = tool.annotations ?? {};

		for (const hint of [
			"readOnlyHint",
			"destructiveHint",
			"idempotentHint",
			"openWorldHint",
		] as const) {
			assert.equal(
				typeof a[hint],
				"boolean",
				`${tool.name} must state ${hint} rather than inherit a default`,
			);
		}
	}

	await client.close();
});

test("tool annotations distinguish reads, additive writes, idempotent updates, and destructive writes", async () => {
	process.env.HYDRADB_MCP_LEGACY_TOOLS = "1";
	const client = await connect(mockHydra().hydra);
	const { tools } = await client.listTools();
	delete process.env.HYDRADB_MCP_LEGACY_TOOLS;

	const hint = (name: string) =>
		tools.find((t) => t.name === name)!.annotations as Record<string, boolean>;

	for (const name of [
		"hydradb_query",
		"hydradb_list",
		"hydradb_inspect",
		"hydradb_status",
		"hydradb_databases",
		"hydradb_database_readiness",
		"hydradb_database_schema_inspect",
		"hydradb_database_stats",
	]) {
		assert.equal(hint(name).readOnlyHint, true, `${name} should be read-only`);
		assert.equal(hint(name).destructiveHint, false);
	}

	for (const name of ["hydradb_database_create", "hydradb_database_schema_update"]) {
		assert.equal(hint(name).readOnlyHint, false, `${name} writes`);
		assert.equal(hint(name).destructiveHint, false, `${name} is additive`);
		assert.equal(hint(name).idempotentHint, false, `${name} is not safe to repeat`);
	}

	// Ingest overwrites an existing document with the same source id, and
	// sending it twice is not a no-op.
	for (const name of ["hydradb_ingest", "hydra_db_store", "hydra_db_ingest_conversation"]) {
		assert.equal(hint(name).readOnlyHint, false, `${name} writes`);
		assert.equal(hint(name).destructiveHint, true, `${name} can overwrite stored context`);
		assert.equal(hint(name).idempotentHint, false, `${name} is not safe to repeat`);
	}

	// Update can replace ACL values, but repeating the same request has no extra effect.
	assert.equal(hint("hydradb_update").destructiveHint, true);
	assert.equal(hint("hydradb_update").idempotentHint, true, "update is safe to repeat");

	// Cypher can write, and a repeated CREATE duplicates nodes.
	assert.equal(hint("hydradb_graph_query").destructiveHint, true);
	assert.equal(hint("hydradb_graph_query").idempotentHint, false, "Cypher is not safe to repeat");

	for (const name of ["hydradb_delete", "hydra_db_delete_memory", "hydradb_database_delete"]) {
		assert.equal(hint(name).destructiveHint, true, `${name} removes data irreversibly`);
	}

	await client.close();
});

test("hydradb_update merges both metadata maps and replaces a named ACL", async () => {
	const { hydra, calls } = mockHydra({
		update: {
			updated: true,
			id: "doc-1",
			database: "db_test",
			collection: "col_test",
			databaseMetadataKeys: ["department"],
			additionalMetadataKeys: ["author", "reviewed"],
			aclUpdated: true,
			vectorAclSynced: true,
		},
	});

	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_update",
		arguments: {
			id: "doc-1",
			database_metadata: { department: "finance" },
			additional_metadata: { author: "ada", reviewed: true },
			acl: ["user_email:ada@example.test"],
		},
	});

	const call = calls.find((entry) => entry.method === "update");

	assert.deepEqual(call?.args, {
		id: "doc-1",
		database: "db_test",
		collection: "col_test",
		databaseMetadata: { department: "finance" },
		additionalMetadata: { author: "ada", reviewed: true },
		acl: ["user_email:ada@example.test"],
	});
	assert.notEqual(result.isError, true);

	const first = result.content[0];

	assert.equal(first?.type, "text");

	if (first?.type !== "text") assert.fail("Expected text tool content");
	assert.match(first.text, /Updated doc-1/);
	assert.equal(result.structuredContent?.acl_updated, true);
	await client.close();
});

for (const [label, acl, expected] of [
	["empty", [], []],
	["null", null, []],
	["public", ["__public__"], ["__public__"]],
] as const) {
	test(`hydradb_update maps ${label} ACL to the documented replacement`, async () => {
		const { hydra, calls } = mockHydra({
			update: {
				updated: true,
				aclUpdated: true,
				vectorAclSynced: true,
			},
		});

		const client = await connect(hydra);

		const result = await client.callTool({
			name: "hydradb_update",
			arguments: { id: "doc-1", acl },
		});

		assert.deepEqual(calls.find((entry) => entry.method === "update")?.args.acl, expected);
		assert.notEqual(result.isError, true);
		await client.close();
	});
}

test("hydradb_update with no collection edits the item in the collection it is stored in", async () => {
	const { hydra, calls } = mockHydra({ list: { sources: [{ id: "doc-1", collection: "ws-default" }], total: 1 } }, { collection: null });
	const client = await connect(hydra);
	const result = await client.callTool({ name: "hydradb_update", arguments: { id: "doc-1", additional_metadata: { stage: "approved" } } });

	assert.notEqual(result.isError, true, toolText(result));

	const lookup = calls.find((call) => call.method === "list-fetch");

	assert.deepEqual(lookup?.args.ids, ["doc-1"]);
	assert.equal(lookup?.args.collection, undefined, "the lookup runs in the workspace default");
	assert.equal(calls.find((call) => call.method === "update")?.args.collection, "ws-default");
	await client.close();
});

test("hydradb_update with no collection names the id when the workspace default does not hold it", async () => {
	const { hydra, calls } = mockHydra({ list: { sources: [], total: 0 } }, { collection: null });
	const client = await connect(hydra);
	const result = await client.callTool({ name: "hydradb_update", arguments: { id: "doc-9", additional_metadata: { stage: "approved" } } });

	assert.equal(result.isError, true);
	assert.match(toolText(result), /"doc-9" is not in the workspace default of database "db_test"/);
	assert.equal(calls.some((call) => call.method === "update"), false, "nothing was sent");
	await client.close();
});

test("hydradb_update omits ACL when it was not supplied", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	await client.callTool({
		name: "hydradb_update",
		arguments: { id: "doc-1", additional_metadata: { reviewed: true } },
	});

	const args = calls.find((entry) => entry.method === "update")?.args ?? {};
	assert.equal("acl" in args, false);
	await client.close();
});

test("hydradb_update preserves whitespace in a nonblank source ID", async () => {
	const { hydra, calls } = mockHydra({ update: { updated: true } });
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_update",
		arguments: { id: " doc-1 ", additional_metadata: { reviewed: true } },
	});

	assert.notEqual(result.isError, true);
	assert.equal(calls.find((entry) => entry.method === "update")?.args.id, " doc-1 ");
	await client.close();
});

test("hydradb_update rejects a whitespace-only source ID", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_update",
		arguments: { id: "   ", additional_metadata: { reviewed: true } },
	});

	assert.equal(result.isError, true);
	assert.equal(calls.some((entry) => entry.method === "update"), false);
	await client.close();
});

test("hydradb_update rejects an empty edit without calling HydraDB", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	const result = await client.callTool({ name: "hydradb_update", arguments: { id: "doc-1" } });

	assert.equal(result.isError, true);
	assert.equal(calls.some((entry) => entry.method === "update"), false);
	await client.close();
});

test("hydradb_update reports partial persistence and vector sync failures as errors", async () => {
	for (const update of [
		{ updated: true, partialCommit: "Mongo updated; chunk rows failed" },
		{ updated: true, aclUpdated: true, vectorSyncError: "Milvus unavailable" },
		{ updated: true, aclUpdated: true, vectorSyncRequired: false },
		{ updated: true, aclUpdated: true, vectorAclSynced: false },
		{ updated: true, vectorSyncRequired: true, vectorSynced: false },
	]) {
		const { hydra } = mockHydra({ update });
		const client = await connect(hydra);

		const result = await client.callTool({
			name: "hydradb_update",
			arguments: { id: "doc-1", acl: ["__public__"] },
		});

		assert.equal(result.isError, true);

		const first = result.content[0];

			assert.equal(first?.type, "text");

			if (first?.type !== "text") assert.fail("Expected text tool content");
		assert.match(first.text, /retry/i);
		await client.close();
	}
});

test("hydradb_update preserves successful metadata vector synchronization", async () => {
	const { hydra } = mockHydra({
		update: {
			updated: true,
			vectorSyncRequired: true,
			vectorSynced: true,
				vectorRowsSynced: 3,
			},
		});

		const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_update",
		arguments: { id: "doc-1", database_metadata: { department: "finance" } },
	});

	assert.notEqual(result.isError, true);
	assert.equal(result.structuredContent?.vector_sync_required, true);
	assert.equal(result.structuredContent?.vector_synced, true);
	assert.equal(result.structuredContent?.vector_rows_synced, 3);
	await client.close();
});

test("hydradb_update redacts structured partial-failure details", async () => {
	const credential = "sk-live-abcdef1234567890";

	const { hydra } = mockHydra({
		update: {
			updated: true,
			partialCommit: `Authorization: Bearer ${credential}`,
			vectorSyncError: `mongodb://admin:${credential}@localhost`,
		},
	});

	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_update",
		arguments: { id: "doc-1", additional_metadata: { reviewed: true } },
	});

	const serialized = JSON.stringify(result);

	assert.equal(result.isError, true);
	assert.equal(serialized.includes(credential), false);
	assert.equal(serialized.includes("sk-live"), false);
	await client.close();
});

// CONTRACT §1 says a source's identifier field is `id`, but one concept was
// spelled three ways across tools designed to chain: inspect took `source_id`,
// list took `source_ids`, delete took `id`.
test("hydradb_inspect accepts the canonical id and the old spelling", async () => {
	for (const args of [{ id: "s1" }, { source_id: "s1" }]) {
		const { hydra, calls } = mockHydra({ inspect: { success: true, content: "body" } });
		const client = await connect(hydra);
		const result = await client.callTool({ name: "hydradb_inspect", arguments: args });

		assert.notEqual(result.isError, true, `should accept ${JSON.stringify(args)}`);
		assert.equal(calls.find((c) => c.method === "inspect")?.args.id, "s1");
		await client.close();
	}
});

test("hydradb_inspect says where an id comes from when none is given", async () => {
	const { hydra } = mockHydra();
	const client = await connect(hydra);
	const result = await client.callTool({ name: "hydradb_inspect", arguments: {} });

	assert.equal(result.isError, true);
	const text = (result.content as { text: string }[])[0]!.text;
	assert.match(text, /requires `id`/);
	assert.match(text, /hydradb_query|hydradb_list/);
	await client.close();
});

test("hydradb_list accepts ids and the old source_ids spelling", async () => {
	for (const key of ["ids", "source_ids"] as const) {
		const { calls } = await listText(
			{ user_memories: [], total: 0 },
			{ kind: "memory", [key]: ["s1", "s2"] },
		);

		assert.deepEqual(calls.find((c) => c.method === "list")?.args.ids, ["s1", "s2"]);
	}
});

// The query path marks truncation with "..."; the listing did not, so a caller
// read a half sentence as a whole fact.
test("hydradb_list marks a truncated memory row", async () => {
	const { text } = await listText(
		{
			user_memories: [{ memory_id: "m1", memory_content: "x".repeat(300) }],
			total: 1,
		},
		{ kind: "memory" },
	);

	assert.match(text, /x{150}\.\.\./, "a truncated row must say it was truncated");
});

test("hydradb_list does not add an ellipsis to a short row", async () => {
	const { text } = await listText(
		{ user_memories: [{ memory_id: "m1", memory_content: "short fact" }], total: 1 },
		{ kind: "memory" },
	);

	assert.match(text, /\[m1\] short fact/);
	assert.doesNotMatch(text, /short fact\.\.\./);
});

// Every handler returned prose only, so a caller wanting an id had to pull it
// out of a sentence. structuredContent hands the same facts over already parsed.
test("hydradb_list returns structured items alongside the text", async () => {
	const { hydra } = mockHydra({
		list: {
			user_memories: [
				{ memory_id: "m1", memory_content: "prefers tabs" },
				{ memory_id: "m2", memory_content: "deploys Tuesdays" },
			],
			total: 412,
			pagination: { page: 1, page_size: 2, total_pages: 206, has_next: true },
		},
	});

	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_list",
		arguments: { kind: "memory" },
	});

	await client.close();

	const structured = result.structuredContent as Record<string, unknown>;
	assert.ok(structured, "list should return structuredContent");
	assert.equal(structured.kind, "memory");
	assert.equal(structured.shown, 2);
	assert.equal(structured.total, 412);
	assert.equal(structured.has_more, true);
	assert.deepEqual((structured.items as { id: string }[]).map((i) => i.id), ["m1", "m2"]);

	// The prose must survive for hosts that ignore structured output.
	assert.match((result.content as { text: string }[])[0]!.text, /2 of 412/);
});

test("hydradb_ingest returns the created id as structured data", async () => {
	const { hydra } = mockHydra({
		ingest: {
			success: true,
			successCount: 1,
			failedCount: 0,
			results: [{ id: "srv-9", status: "completed", error: "" }],
		},
	});

	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_ingest",
		arguments: { text: "a note" },
	});

	await client.close();

	const structured = result.structuredContent as Record<string, unknown>;
	assert.equal(structured.id, "srv-9");
	assert.equal(structured.success_count, 1);
	assert.equal(structured.failed_count, 0);
	// Indexing is asynchronous, so a caller that wants to confirm must poll.
	assert.equal(structured.indexing_pending, true);
});

test("hydradb_delete reports its outcome as structured data", async () => {
	const cases: [Record<string, unknown>, boolean][] = [
		[{ success: true, userMemoryDeleted: 1 }, true],
		[{ success: true, deletedCount: 0 }, false],
	];

	for (const [response, expected] of cases) {
		const { hydra } = mockHydra({ delete: response });
		const client = await connect(hydra);

		const result = await client.callTool({
			name: "hydradb_delete",
			arguments: { id: "m1", kind: "memory" },
		});

		await client.close();

		const structured = result.structuredContent as Record<string, unknown>;
		// `ids` is plural now — delete takes an array, as the SDK always did.
		assert.deepEqual(structured.ids, ["m1"]);
		assert.equal(structured.kind, "memory");
		assert.equal(
			structured.deleted,
			expected,
			`deleted flag for ${JSON.stringify(response)}`,
		);
	}
});

// An empty result is still a result; a caller branching on `items` should not
// have to special-case it.
test("an empty listing still carries structured content", async () => {
	const { hydra } = mockHydra({ list: { user_memories: [], total: 0 } });
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_list",
		arguments: { kind: "memory" },
	});

	await client.close();

	const structured = result.structuredContent as Record<string, unknown>;
	assert.deepEqual(structured.items, []);
	assert.equal(structured.has_more, false);
});

// Greptile, PR #48: the structured payload carried every memory_content in
// full while the prose beside it showed 150 characters per row — so a host
// consuming structured output got megabytes from a routine inventory call.
// Structured output is a different encoding of the same answer, not a bypass
// of its limits.
test("structured list items are bounded like the text preview", async () => {
	const { hydra } = mockHydra({
		list: {
			user_memories: Array.from({ length: 20 }, (_, i) => ({
				memory_id: `m${i}`,
				memory_content: "x".repeat(5000),
			})),
			total: 20,
		},
	});

	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_list",
		arguments: { kind: "memory" },
	});

	await client.close();

	const items = (result.structuredContent as { items: { content: string }[] }).items;

	for (const item of items) {
		assert.ok(
			item.content.length <= 153,
			`structured content must be previewed, got ${item.content.length} chars`,
		);
	}

	assert.ok(JSON.stringify(items).length < 5000, "the whole payload must stay small");
});

// Silently picking one of two conflicting values means acting on a target the
// caller did not ask for — and for delete, that target gets destroyed.
test("hydradb_inspect rejects conflicting id and source_id", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_inspect",
		arguments: { id: "wanted", source_id: "different" },
	});

	await client.close();

	assert.equal(result.isError, true);
	assert.match((result.content as { text: string }[])[0]!.text, /different values/);
	assert.equal(calls.filter((c) => c.method === "inspect").length, 0);
});

test("matching id and source_id are accepted", async () => {
	const { hydra, calls } = mockHydra({ inspect: { success: true, content: "body" } });
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_inspect",
		arguments: { id: "same", source_id: "same" },
	});

	await client.close();

	assert.notEqual(result.isError, true);
	assert.equal(calls.find((c) => c.method === "inspect")?.args.id, "same");
});

test("hydradb_list rejects conflicting ids and source_ids", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_list",
		arguments: { kind: "memory", ids: ["a"], source_ids: ["b"] },
	});

	await client.close();

	assert.equal(result.isError, true);
	assert.equal(calls.filter((c) => c.method === "list").length, 0);
});

// Greptile, PR #48: `ids` and `source_ids` are filters, so order carries no
// meaning. Comparing them as serialized arrays rejected a request that asked for
// exactly one thing.
test("hydradb_list accepts the same ids in a different order", async () => {
	const { calls } = await listText(
		{ user_memories: [], total: 0 },
		{ kind: "memory", ids: ["a", "b"], source_ids: ["b", "a"] },
	);

	const call = calls.find((c) => c.method === "list");
	assert.ok(call, "an equivalent filter must not be rejected");
	assert.deepEqual(call.args.ids, ["a", "b"]);
});

test("hydradb_list still rejects genuinely different id sets", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_list",
		arguments: { kind: "memory", ids: ["a", "b"], source_ids: ["a", "c"] },
	});

	await client.close();

	assert.equal(result.isError, true);
	assert.equal(calls.filter((c) => c.method === "list").length, 0);
});

// Greptile, PR #48: comparing lengths and union size called ["a","b"] and
// ["a","a"] equivalent, so the handler silently listed records the deprecated
// filter had excluded.
test("hydradb_list rejects id sets that differ only by repetition", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_list",
		arguments: { kind: "memory", ids: ["a", "b"], source_ids: ["a", "a"] },
	});

	await client.close();

	assert.equal(result.isError, true, "these filters ask for different things");
	assert.equal(calls.filter((c) => c.method === "list").length, 0);
});

test("a repeated id is still the same filter as the id alone", async () => {
	const { calls } = await listText(
		{ user_memories: [], total: 0 },
		{ kind: "memory", ids: ["a", "a"], source_ids: ["a"] },
	);

	assert.ok(
		calls.find((c) => c.method === "list"),
		"{a} and {a} are the same set and must not be rejected",
	);
});

/** Query against a synthetic result set of `n` long chunks. */
function longChunks(n: number, chars = 3000) {
	return {
		chunks: Array.from({ length: n }, (_, i) => ({
			chunkUuid: `c${i}`,
			id: `s${i}`,
			chunkContent: `body-${i} start. ` + "x".repeat(chars),
			sourceTitle: `Doc ${i}`,
			relevancyScore: 0.9,
			extraContextIds: [`e${i}`],
		})),
		additionalContext: Object.fromEntries(
			Array.from({ length: n }, (_, i) => [
				`e${i}`,
				{ chunkUuid: `e${i}`, id: `x${i}`, chunkContent: `extra ${i} ` + "y".repeat(700) },
			]),
		),
	};
}

async function queryText(args: Record<string, unknown>, chunks = longChunks(10)) {
	const { hydra } = mockHydra({ query: chunks });
	const client = await connect(hydra);
	const result = await client.callTool({ name: "hydradb_query", arguments: args });
	await client.close();

	return (result.content as { text: string }[])[0]!.text;
}

// Chunk bodies were rendered at full length with no cap of any kind.
test("hydradb_query defaults to compact and trims chunk bodies", async () => {
	const text = await queryText({ query: "q" });

	assert.match(text, /chunk truncated/);
	assert.doesNotMatch(text, /Extra Context/, "compact omits surrounding-context blocks");
	// Still shows every chunk — compact trims, it does not drop matches.
	assert.equal(text.match(/Chunk \d+/g)?.length, 10);
});

test("detail:full restores whole chunk bodies and extra context", async () => {
	const text = await queryText({ query: "q", detail: "full" });

	assert.doesNotMatch(text, /chunk truncated/);
	assert.match(text, /Extra Context/);
});

test("compact is materially smaller than full", async () => {
	const compact = await queryText({ query: "q" });
	const full = await queryText({ query: "q", detail: "full" });

	assert.ok(
		compact.length < full.length * 0.4,
		`expected a large reduction, got ${compact.length} vs ${full.length}`,
	);
});

// A per-chunk cap does not bound the whole: many capped chunks still add up.
test("hydradb_query caps the total response even in full detail", async () => {
	const text = await queryText(
		{ query: "q", detail: "full", max_results: 50 },
		longChunks(50, 5000),
	);

	assert.ok(text.length < 45_000, `expected a bounded response, got ${text.length}`);
	assert.match(text, /response truncated: showing \d+ of 50 chunks/);
	assert.match(text, /hydradb_inspect/, "must say how to get a source in full");

	// Greptile, PR #49: the header must count what survived truncation, not what
	// went in — otherwise it promises source ids the body does not contain.
	const announced = Number(text.match(/Found (\d+) /)?.[1]);
	const rendered = (text.match(/^Chunk \d+/gm) ?? []).length;
	assert.equal(announced, rendered, "header must match the chunks actually shown");
	assert.ok(rendered < 50, "the budget should have dropped some chunks");

	// And it must never cut a chunk header in half.
	assert.doesNotMatch(text, /\[id: [^\]]*$/, "a severed id must not be left danging");
});

test("a cut query lists only the sources its text shows, and says it was cut", async () => {
	const { hydra } = mockHydra({ query: longChunks(50, 5000) });
	const client = await connect(hydra);
	const result = await client.callTool({ name: "hydradb_query", arguments: { query: "q", detail: "full", max_results: 50, structured: true } });
	const structured = result.structuredContent as { sources: { id: string }[]; shown?: number; total?: number; truncated?: boolean };
	const inText = new Set([...toolText(result).matchAll(/\[id: (s\d+)\]/g)].map((match) => match[1]));

	assert.equal(structured.truncated, true);
	assert.equal(structured.total, 50);
	assert.equal(structured.shown, inText.size);
	assert.deepEqual(structured.sources.map((source) => source.id).filter((id) => !inText.has(id)), [], "sources the text left out");
	await client.close();
});

// A live call with max_results=10 returned 15 chunks, and all 15 were rendered.
test("max_results actually bounds what is rendered", async () => {
	const text = await queryText({ query: "q", max_results: 3 }, longChunks(15, 200));

	assert.equal(
		text.match(/Chunk \d+/g)?.length,
		3,
		"the server may return more than asked for; the tool must not render them",
	);
	assert.match(text, /Found 3 /);
});

// Greptile, PR #49: the header and legend were appended after the renderer had
// applied its ceiling, so the finished response exceeded the documented limit.
test("the whole query response stays within the documented ceiling", async () => {
	const text = await queryText(
		{ query: "q", detail: "full", max_results: 50 },
		longChunks(50, 5000),
	);

	// 40k is the documented ceiling for the response the caller receives, not
	// for one component of it.
	assert.ok(
		text.length <= 40_000,
		`the finished response must fit the ceiling, got ${text.length}`,
	);
	// The framing that has to fit is still present.
	assert.match(text, /^Found \d+ /);
	assert.match(text, /hydradb_inspect/);
});

// Three params the wrapper already forwarded and the tool layer never offered.
test("hydradb_query forwards operator to the wire", async () => {
	for (const operator of ["or", "and", "phrase"] as const) {
		const { hydra, calls } = mockHydra();
		const client = await connect(hydra);
		await client.callTool({
			name: "hydradb_query",
			arguments: { query: "invoice OR receipt", operator },
		});
		assert.equal(calls.find((c) => c.method === "query")?.args.operator, operator);
		await client.close();
	}
});

// Shipped in 1.2.0: `operator` reached the wire without `query_by`, and the API
// answers that combination with
//   400: INVALID_INPUT: operator is only valid with query_by=text
// so every call that set the parameter failed. The operator now carries the
// retrieval method it requires.
test("hydradb_query sends query_by=text whenever an operator is set", async () => {
	for (const operator of ["or", "and", "phrase"] as const) {
		const { hydra, calls } = mockHydra();
		const client = await connect(hydra);

		const result = await client.callTool({
			name: "hydradb_query",
			arguments: { query: "ECONNRESET on deploy", operator },
		});

		assert.notEqual(result.isError, true, `operator ${operator} must be usable`);
		const args = calls.find((c) => c.method === "query")?.args;
		assert.equal(args?.queryBy, "text", `operator ${operator} needs query_by=text`);
		// alpha weighs dense against sparse retrieval in hybrid mode; there is no
		// such balance to strike on a text query, so the host default is not
		// injected there.
		assert.equal(args?.alpha, undefined, "hybrid-only alpha must not ride along");
		await client.close();
	}
});

test("hydradb_query stays on hybrid retrieval when no operator is set", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);
	await client.callTool({ name: "hydradb_query", arguments: { query: "q" } });

	const args = calls.find((c) => c.method === "query")?.args;
	// Omitted, not "hybrid": the API's own default is hybrid, and stating it
	// would make this server the owner of a default it never chose.
	assert.equal(args?.queryBy, undefined, "a plain query must not force text retrieval");
	assert.equal(args?.alpha, 0.8, "the hybrid weighting default still applies");
	await client.close();
});

test("hydradb_query accepts mode auto", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_query",
		arguments: { query: "q", mode: "auto" },
	});

	assert.notEqual(result.isError, true, "auto is a real SDK mode and must be accepted");
	assert.equal(calls.find((c) => c.method === "query")?.args.mode, "auto");
	await client.close();
});

test("hydradb_inspect forwards expiry_seconds", async () => {
	const { hydra, calls } = mockHydra({
		inspect: { success: true, presignedUrl: "https://example.invalid/x" },
	});

	const client = await connect(hydra);
	await client.callTool({
		name: "hydradb_inspect",
		arguments: { id: "s1", mode: "url", expiry_seconds: 300 },
	});

	assert.equal(calls.find((c) => c.method === "inspect")?.args.expirySeconds, 300);
	await client.close();
});

// The SDK and the wrapper both took `ids: string[]`; only the tool layer
// singularised it, so cleaning up N stale entries cost N round trips.
test("hydradb_delete removes several ids in one call", async () => {
	const { hydra, calls } = mockHydra({
		delete: { success: true, deletedCount: 3 },
	});

	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_delete",
		arguments: { ids: ["a", "b", "c"], kind: "memory" },
	});

	await client.close();

	assert.deepEqual(calls.find((c) => c.method === "delete")?.args.ids, ["a", "b", "c"]);
	const structured = result.structuredContent as Record<string, unknown>;
	assert.equal(structured.deleted_count, 3);
	assert.notEqual(structured.partial, true);
});

// Saying "Deleted" over a partial result is the overstatement this whole branch
// of work exists to remove.
test("hydradb_delete reports a partial removal as partial", async () => {
	const { hydra } = mockHydra({ delete: { success: true, deletedCount: 1 } });
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_delete",
		arguments: { ids: ["a", "b", "c"], kind: "memory" },
	});

	await client.close();

	const text = (result.content as { text: string }[])[0]!.text;
	assert.match(text, /Deleted 1 of 3/);
	assert.match(text, /rest were not found/i);
	assert.equal((result.structuredContent as Record<string, unknown>).partial, true);
});

test("hydradb_delete still accepts a single id", async () => {
	const { hydra, calls } = mockHydra({ delete: { success: true, userMemoryDeleted: 1 } });
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_delete",
		arguments: { id: "solo", kind: "memory" },
	});

	await client.close();

	assert.deepEqual(calls.find((c) => c.method === "delete")?.args.ids, ["solo"]);
	assert.match((result.content as { text: string }[])[0]!.text, /Deleted memory: solo/);
});

test("hydradb_delete says where ids come from when given none", async () => {
	const { hydra } = mockHydra();
	const client = await connect(hydra);
	const result = await client.callTool({ name: "hydradb_delete", arguments: {} });
	await client.close();

	assert.equal(result.isError, true);
	const text = (result.content as { text: string }[])[0]!.text;
	assert.match(text, /do not guess one/);
});

// A hard pre-filter: the SDK returns nothing rather than widening when none of
// the ids match, which is what makes "search inside these documents" reliable.
test("hydradb_query forwards source_ids as a retrieval filter", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);
	await client.callTool({
		name: "hydradb_query",
		arguments: { query: "auth flow", source_ids: ["doc-1", "doc-2"] },
	});

	assert.deepEqual(calls.find((c) => c.method === "query")?.args.ids, ["doc-1", "doc-2"]);
	await client.close();
});

test("hydradb_query forwards titles plus the .md form hydradb_ingest stored them under", async () => {
	const { hydra, calls } = mockHydra();
	(hydra.context as unknown as { query: (args: Record<string, unknown>) => Promise<unknown> }).query =
		(args) => {
			calls.push({ method: "query", args });
			return Promise.resolve({ chunks: [] });
		};
	const client = await connect(hydra);
	await client.callTool({
		name: "hydradb_query",
		arguments: { query: "auth flow", titles: ["Smith, John", "Q3 Roadmap.md"] },
	});

	// Each title as given and with ".md" added: one of the two is the stored title.
	assert.deepEqual(calls.find((c) => c.method === "query")?.args.titles, [
		"Smith, John",
		"Q3 Roadmap.md",
		"Smith, John.md",
		"Q3 Roadmap.md.md",
	]);
	await client.close();
});

test("withStoredTitles sends each title as given and with .md added", () => {
	assert.equal(withStoredTitles(undefined), undefined);
	assert.deepEqual(withStoredTitles(["Atlas migration plan"]), [
		"Atlas migration plan",
		"Atlas migration plan.md",
	]);
	// A title and its stored form both given: no duplicate.
	assert.deepEqual(withStoredTitles(["Plan", "Plan.md"]), ["Plan", "Plan.md", "Plan.md.md"]);
	// A stray space in the filter should not hide the match.
	assert.deepEqual(withStoredTitles([" Plan "]), [" Plan ", "Plan.md"]);
});

test("a title saved with .md is found by that same title", async () => {
	// New ingests keep an existing extension, while the query still searches the
	// historical doubled form so documents stored before ENG-3327 remain findable.
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	await client.callTool({ name: "hydradb_ingest", arguments: { kind: "knowledge", title: "Plan.md", text: "body" } });
	await client.callTool({ name: "hydradb_query", arguments: { query: "q", titles: ["Plan.md"] } });

	// The server takes the title from the uploaded file's name.
	// SAFETY: a knowledge ingest always carries its text as one `documents` entry.
	const [upload] = calls.find((c) => c.method === "ingest")?.args.documents as { filename: string }[];
	const storedTitle = upload?.filename;

	// SAFETY: the query tool always sends titles as a string array.
	const searched = calls.find((c) => c.method === "query")?.args.titles as string[];

	assert.equal(storedTitle, "Plan.md");
	assert.ok(searched.includes(storedTitle), `searched ${JSON.stringify(searched)}`);
	assert.ok(searched.includes("Plan.md.md"), "historical doubled titles remain searchable");
	await client.close();
});

test("hydradb_query forwards metadata filters and related-chunk count", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);
	await client.callTool({
		name: "hydradb_query",
		arguments: {
			query: "q",
			metadata_filters: { team: "platform" },
			num_related_chunks: 2,
		},
	});

	const call = calls.find((c) => c.method === "query");
	assert.deepEqual(call?.args.metadataFilters, { team: "platform" });
	assert.equal(call?.args.numRelatedChunks, 2);
	await client.close();
});

test("hydradb_query sends every documented query field it is given", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	await client.callTool({
		name: "hydradb_query",
		arguments: {
			query: "q",
			additional_context: "project Atlas",
			alpha: 0.3,
			query_by: "hybrid",
			query_forceful_relations: true,
			temporal_reasoning: false,
			response_format: "structured",
		},
	});

	const call = calls.find((c) => c.method === "query-fetch");

	assert.equal(call?.args.additional_graph_context, "project Atlas");
	assert.equal(call?.args.alpha, 0.3);
	assert.equal(call?.args.query_by, "hybrid");
	assert.equal(call?.args.query_explicit_relations, true);
	assert.equal(call?.args.temporal_reasoning, false);
	assert.equal(call?.args.response_format, "structured");
	await client.close();
});

test("hydradb_query sends none of the new fields when they are unset", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	await client.callTool({ name: "hydradb_query", arguments: { query: "q" } });

	const call = calls.find((c) => c.method === "query");

	for (const field of ["additionalContext", "queryBy", "queryForcefulRelations", "temporalReasoning", "responseFormat"]) {
		assert.equal(call?.args[field], undefined, field);
	}

	assert.equal(call?.args.alpha, 0.8, "the host default alpha is unchanged");
	await client.close();
});

test("hydradb_query accepts alpha auto and refuses alpha outside 0 to 1", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	await client.callTool({ name: "hydradb_query", arguments: { query: "q", alpha: "auto" } });

	assert.equal(calls.find((c) => c.method === "query")?.args.alpha, "auto");

	const out = await client.callTool({ name: "hydradb_query", arguments: { query: "q", alpha: 1.5 } });

	assert.equal(out.isError, true);
	await client.close();
});

test("hydradb_query keyword retrieval gets no default alpha and refuses an explicit one", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	await client.callTool({ name: "hydradb_query", arguments: { query: "q", query_by: "text" } });

	const call = calls.find((c) => c.method === "query");

	assert.equal(call?.args.queryBy, "text");
	assert.equal(call?.args.alpha, undefined, "alpha is a hybrid-only knob");

	for (const extra of [{ query_by: "text" }, { operator: "and" }]) {
		calls.length = 0;
		const out = await client.callTool({ name: "hydradb_query", arguments: { query: "q", alpha: 0.5, ...extra } });

		assert.equal(out.isError, true);
		// SAFETY: every tool result here is text content.
		assert.match((out.content as { text: string }[])[0]!.text, /alpha balances hybrid retrieval/);
		assert.equal(calls.filter((c) => c.method === "query").length, 0, "refused before the wire");
	}

	await client.close();
});

test("hydradb_query response_format markdown returns Hydra DB's Markdown with scope and request id", async () => {
	const { hydra, calls } = mockHydra({ query: "## Results\n\n- Alice joined Acme in January" });
	const client = await connect(hydra);

	const out = await client.callTool({
		name: "hydradb_query",
		arguments: { query: "who joined", response_format: "markdown" },
	});

	// SAFETY: every tool result here is text content.
	const text = (out.content as { text: string }[])[0]!.text;

	assert.notEqual(out.isError, true);
	assert.equal(calls.find((c) => c.method === "query")?.args.responseFormat, "markdown");
	assert.match(text, /## Results\n\n- Alice joined Acme in January/);
	assert.match(text, /db_test/);
	assert.match(text, /request_id: req-from-meta/);
	await client.close();
});

test("hydradb_query markdown stays within the text cap when many collections are searched", async () => {
	const { hydra } = mockHydra({ query: "x".repeat(60_000) });
	const client = await connect(hydra);
	const collections = Array.from({ length: 10 }, (_, i) => `collection-with-a-long-name-${String(i).padStart(2, "0")}`);

	const out = await client.callTool({
		name: "hydradb_query",
		arguments: { query: "q", response_format: "markdown", collections },
	});

	// SAFETY: every tool result here is text content.
	const text = (out.content as { text: string }[])[0]!.text;

	assert.notEqual(out.isError, true, text);
	assert.match(text, /collection-with-a-long-name-09/);
	assert.match(text, /truncated: 60000 characters/);
	assert.ok(text.length <= 40_000, `text is ${text.length} characters`);
	await client.close();
});

test("hydradb_query response_format markdown refuses a response that is not Markdown", async () => {
	const { hydra } = mockHydra({ query: { chunks: [] } });
	const client = await connect(hydra);

	const out = await client.callTool({
		name: "hydradb_query",
		arguments: { query: "q", response_format: "markdown" },
	});

	assert.equal(out.isError, true);
	// SAFETY: every tool result here is text content.
	assert.match((out.content as { text: string }[])[0]!.text, /expected a Markdown string/);
	await client.close();
});

test("hydradb_query describes each new field in its schema", async () => {
	const client = await connect(mockHydra().hydra);
	const { tools } = await client.listTools();
	const query = tools.find((tool) => tool.name === "hydradb_query");
	// SAFETY: MCP tool input schemas are JSON Schema objects with `properties`.
	const properties = query?.inputSchema.properties as Record<string, { description?: string }>;

	for (const field of ["additional_context", "alpha", "query_by", "query_forceful_relations", "temporal_reasoning", "response_format"]) {
		assert.ok(properties[field]?.description, field);
	}

	await client.close();
});

// Each related chunk multiplies response size, so the ceiling is deliberate.
test("num_related_chunks is capped", async () => {
	const { hydra } = mockHydra();
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_query",
		arguments: { query: "q", num_related_chunks: 50 },
	});

	assert.equal(result.isError, true);
	await client.close();
});

test("none of the new query filters are sent when unset", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);
	await client.callTool({ name: "hydradb_query", arguments: { query: "q" } });

	const call = calls.find((c) => c.method === "query");
	assert.equal(call?.args.ids, undefined);
	assert.equal(call?.args.metadataFilters, undefined);
	assert.equal(call?.args.numRelatedChunks, undefined);
	await client.close();
});

// The backend accepts these on the memory item, and the generated SDK request
// type does not declare them — so they were invisible from the wrapper up.
// A metadata FILTER over keys the caller cannot create is close to useless, so
// this and query's metadata_filters only pay off together.
test("hydradb_ingest sends metadata and observation_date", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);
	await client.callTool({
		name: "hydradb_ingest",
		arguments: {
			text: "Chose Atlas for schema migrations.",
			metadata: { project: "hydradb", kind: "decision" },
			observation_date: "2026-03-14",
		},
	});

	const item = (
		JSON.parse(String(calls.find((c) => c.method === "ingest")!.args.memories)) as Record<string, unknown>[]
	)[0]!;

	assert.deepEqual(item.metadata, { project: "hydradb", kind: "decision" });
	assert.equal(item.observation_date, "2026-03-14");
	await client.close();
});

test("metadata keys are omitted entirely when not provided", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);
	await client.callTool({ name: "hydradb_ingest", arguments: { text: "a note" } });

	const item = (
		JSON.parse(String(calls.find((c) => c.method === "ingest")!.args.memories)) as Record<string, unknown>[]
	)[0]!;

	assert.ok(!("metadata" in item), "an absent field must not be sent as null");
	assert.ok(!("observation_date" in item));
	await client.close();
});

// The tool description used to say "RFC3339", and the API answers a date-time
// with `400 INVALID_INPUT: … is not a valid ISO-8601 date (want YYYY-MM-DD)`.
// A model writing a date in JSON reaches for the date-time form, so the date
// part is kept rather than the whole call being lost to a remote 400.
test("an ISO date-time observation_date is kept as its calendar date", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);
	await client.callTool({
		name: "hydradb_ingest",
		arguments: {
			text: "Shipped the v2 ingest path.",
			observation_date: "2026-08-17T00:00:00Z",
		},
	});

	const item = (
		JSON.parse(String(calls.find((c) => c.method === "ingest")!.args.memories)) as Record<string, unknown>[]
	)[0]!;

	assert.equal(item.observation_date, "2026-08-17");
	await client.close();
});

// Trimming is textual: converting to UTC first would move this to the 18th and
// record a day the caller never named.
test("a date-time with an offset keeps the date the caller wrote", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);
	await client.callTool({
		name: "hydradb_ingest",
		arguments: { text: "a note", observation_date: "2026-08-17T23:00:00-08:00" },
	});

	const item = (
		JSON.parse(String(calls.find((c) => c.method === "ingest")!.args.memories)) as Record<string, unknown>[]
	)[0]!;

	assert.equal(item.observation_date, "2026-08-17");
	await client.close();
});

// Rejected here, not by the API: the caller gets the format in the error and
// nothing leaves the process.
test("a non-date observation_date is rejected before the request goes out", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_ingest",
		arguments: { text: "a note", observation_date: "last Tuesday" },
	});

	assert.equal(result.isError, true);
	assert.match((result.content as { text: string }[])[0]!.text, /YYYY-MM-DD/);
	assert.equal(
		calls.find((c) => c.method === "ingest"),
		undefined,
		"an invalid date must not reach the API",
	);
	await client.close();
});

// The constraint has to reach the model that is choosing the value, not just
// the handler that receives it.
test("observation_date advertises its format in the input schema", async () => {
	const client = await connect(mockHydra().hydra);
	const { tools } = await client.listTools();
	await client.close();

	const properties = tools.find((t) => t.name === "hydradb_ingest")!.inputSchema
		.properties as Record<string, { pattern?: string; description?: string }>;

	const observationDate = properties.observation_date!;

	assert.ok(
		observationDate.pattern != null,
		"the schema should carry the accepted date pattern",
	);
	const pattern = new RegExp(observationDate.pattern);
	assert.ok(pattern.test("2026-07-04"), "a calendar date is the documented form");
	assert.ok(pattern.test("2026-07-04T00:00:00Z"), "a date-time is accepted too");
	assert.ok(!pattern.test("last Tuesday"));
	assert.match(String(observationDate.description), /YYYY-MM-DD/);
});

// Observation dates belong to the memory item shape, so the knowledge branch
// must reject one rather than drop it.
test("knowledge ingest rejects observation_date rather than dropping it", async () => {
	const { hydra } = mockHydra();
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_ingest",
		arguments: { text: "doc body", kind: "knowledge", observation_date: "2026-10-28" },
	});

	assert.equal(result.isError, true);
	const content = z.array(z.object({ text: z.string() })).parse(result.content);

	assert.match(content[0]!.text, /observation_date/);
	await client.close();
});

// Greptile, PR #50: `userMemoryDeleted` is a BOOLEAN, not a count. Treating it
// as 1 turned a successful 3-id delete that reported only that flag into
// "Deleted 1 of 3 … partial" — understating the result exactly as badly as
// claiming success over a partial removal would overstate it.
test("a boolean-only delete response is not reported as partial", async () => {
	const { hydra } = mockHydra({ delete: { success: true, userMemoryDeleted: true } });
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_delete",
		arguments: { ids: ["a", "b", "c"], kind: "memory" },
	});

	await client.close();

	const text = (result.content as { text: string }[])[0]!.text;
	const structured = result.structuredContent as Record<string, unknown>;

	assert.doesNotMatch(text, /1 of 3/, "a flag is not a count of one");
	assert.notEqual(structured.partial, true);
	assert.equal(structured.deleted, true);

	// Greptile, PR #50 (second pass): nor is it a count of three. Substituting
	// ids.length overstates a partial removal as complete success, which is the
	// same fabrication in the other direction. An unknown count is reported as
	// unknown.
	assert.equal(structured.deleted_count, undefined, "must not invent a count");
	assert.equal(structured.deleted_count_known, false);
	assert.match(text, /did not say how many/);
	assert.match(text, /hydradb_list/, "must say how to find out");
});

// A real count still drives the partial report.
test("an explicit count still distinguishes partial from complete", async () => {
	for (const [deletedCount, partial] of [
		[3, false],
		[1, true],
	] as const) {
		const { hydra } = mockHydra({ delete: { success: true, deletedCount } });
		const client = await connect(hydra);

		const result = await client.callTool({
			name: "hydradb_delete",
			arguments: { ids: ["a", "b", "c"], kind: "memory" },
		});

		await client.close();

		const structured = result.structuredContent as Record<string, unknown>;
		assert.equal(structured.deleted_count, deletedCount);
		assert.equal(structured.partial === true, partial, `count ${deletedCount}`);
	}
});

// ---------------------------------------------------------------------------
// API failure paths.
//
// No test anywhere exercised a failing API call. That is precisely why the
// unbounded-inspect problem and the broken mode:"url" both shipped — runInspect
// had no coverage at all — and why nobody noticed that a failing call reaches
// the caller as a raw wrapper message.
// ---------------------------------------------------------------------------

/** A client whose every SDK call rejects with the given error. */
async function failingClient(error: unknown) {
	const reject = () => Promise.reject(error);

	const sdk = {
		query: reject,
		context: { ingest: reject, list: reject, inspect: reject, delete: reject, status: reject },
	} as unknown as HydraDBClient;

	return connect(new HydraDB({ token: "t", database: "db" }, sdk));
}

const FAILING_CALLS: [string, Record<string, unknown>][] = [
	["hydradb_query", { query: "q" }],
	["hydradb_ingest", { text: "a note" }],
	["hydradb_list", { kind: "memory" }],
	["hydradb_inspect", { id: "s1" }],
	["hydradb_delete", { ids: ["s1"] }],
	["hydradb_status", { ids: ["s1"] }],
];

for (const status of [401, 403, 429, 500]) {
	test(`every tool reports a ${status} as an error rather than a result`, async () => {
		const client = await failingClient(
			new HydraDBError({ statusCode: status, body: { error: { code: "E", message: "nope" } } }),
		);

		for (const [name, args] of FAILING_CALLS) {
			const result = await client.callTool({ name, arguments: args });
			assert.equal(result.isError, true, `${name} must flag a ${status} as an error`);
			const text = (result.content as { text: string }[])[0]!.text;
			assert.match(text, /Hydra DB/, `${name} should name the upstream`);
			assert.match(text, new RegExp(String(status)), `${name} should carry the status`);
		}

	await client.close();
});

test("hydradb_list_collections lists collection ids", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_list_collections",
		arguments: {},
	});

	assert.notEqual(result.isError, true);
	const text = (result.content as { type: string; text: string }[])[0]!.text;
	assert.match(text, /engineering/);
	assert.match(text, /sales/);
	// The connection's default is named, and the sizes make the listing a
	// basis for choosing, not just a name list.
	assert.match(text, /Default for this connection: "col_test"/);
	assert.match(text, /265 knowledge row\(s\), 1 memory row\(s\)/);
	const listed = calls.find((c) => c.method === "collections");
	assert.ok(listed);
	assert.equal(listed.args.database, "db_test");

	await client.close();
});

test("hydradb_list_collections with no default tells the model it must choose the scope", async () => {
	const { hydra } = mockHydra({}, { collection: null });
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_list_collections",
		arguments: {},
	});

	const text = (result.content as { type: string; text: string }[])[0]!.text;
	assert.match(text, /no default collection/);
	assert.match(text, /pass `collection`/);

	// The structured shape carries the same facts for hosts that parse it:
	// the names as strings (unchanged contract) plus the default marker.
	const structured = (result as { structuredContent?: Record<string, unknown> })
		.structuredContent;

	assert.equal(structured?.default, null);
	assert.deepEqual(structured?.collections, ["engineering", "sales"]);

	await client.close();
});

test("hydradb_list_collections survives a failing stats call — the listing stands alone", async () => {
	const { hydra } = mockHydra({ stats: undefined });
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_list_collections",
		arguments: {},
	});

	assert.notEqual(result.isError, true);
	const text = (result.content as { type: string; text: string }[])[0]!.text;
	assert.match(text, /engineering/);
	assert.doesNotMatch(text, /knowledge row/);

	await client.close();
});

test("hydradb_list_collections on a database with no collections says how one starts", async () => {
	const { hydra } = mockHydra({ collections: { collections: [] } });
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_list_collections",
		arguments: {},
	});

	const text = (result.content as { type: string; text: string }[])[0]!.text;
	assert.match(text, /No collections in db_test/);
	assert.match(text, /first\s+ingest/);

	await client.close();
});

test("hydradb_delete_collection requires a collection name", async () => {
	const { hydra } = mockHydra();
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_delete_collection",
		arguments: {},
	});

	assert.equal(result.isError, true);
	const text = (result.content as { type: string; text: string }[])[0]!.text;
	assert.match(text, /collection/i);

	await client.close();
});

test("hydradb_delete_collection schedules deletion", async () => {
	const { hydra } = mockHydra();
	const calls: { database: string; collection: string }[] = [];
	hydra.databases.deleteCollection = async (params) => {
		calls.push(params);

		return { database: params.database, collection: params.collection, status: "deletion_scheduled" };
	};

	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_delete_collection",
		arguments: { collection: "engineering" },
	});

	assert.notEqual(result.isError, true);
	const text = (result.content as { type: string; text: string }[])[0]!.text;
	assert.match(text, /engineering/);
	assert.deepEqual(calls, [{ database: "db_test", collection: "engineering" }]);

	await client.close();
});

test("hydradb_list_collections errors on a malformed payload", async () => {
	const { hydra } = mockHydra();
	hydra.databases.collections = async () => ({ collections: [1, 2] }) as never;
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_list_collections",
		arguments: {},
	});

	assert.equal(result.isError, true);
	const text = (result.content as { type: string; text: string }[])[0]!.text;
	assert.match(text, /malformed/i);

	await client.close();
});

}

test("a transport failure with no status is still reported", async () => {
	const client = await failingClient(new Error("fetch failed"));

	const result = await client.callTool({ name: "hydradb_query", arguments: { query: "q" } });
	assert.equal(result.isError, true);
	assert.match((result.content as { text: string }[])[0]!.text, /fetch failed/);

	await client.close();
});

// The whole point of the error work: a failing call must not leak an unbounded
// upstream body into the caller's context.
test("a huge upstream error body does not reach the caller whole", async () => {
	const client = await failingClient(
		new HydraDBError({
			statusCode: 502,
			body: `<html><title>502 Bad Gateway</title><body>${"pad ".repeat(20000)}</body></html>`,
		}),
	);

	const result = await client.callTool({ name: "hydradb_query", arguments: { query: "q" } });
	const text = (result.content as { text: string }[])[0]!.text;

	assert.ok(text.length < 1000, `error body must be bounded, got ${text.length} chars`);
	assert.match(text, /502 Bad Gateway/, "the useful part should survive");

	await client.close();
});

test("malformed JSON from the API surfaces as an error, not a crash", async () => {
	const sdk = {
		query: () => Promise.resolve({ data: "this is not the expected shape", success: true }),
	} as unknown as HydraDBClient;

	const client = await connect(new HydraDB({ token: "t", database: "db" }, sdk));

	// Must not throw out of the handler; the tool answers one way or the other.
	const result = await client.callTool({ name: "hydradb_query", arguments: { query: "q" } });
	assert.ok(result.content, "a malformed payload must still produce a tool result");

	await client.close();
});

test("tools accept per-request database and collection overrides", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	// 1. hydradb_query override
	await client.callTool({
		name: "hydradb_query",
		arguments: { query: "search test", database: "custom_db", collection: "custom_col" },
	});
	const queryCall = calls.find((c) => c.method === "query");
	assert.ok(queryCall, "query should have been called");
	assert.equal(queryCall.args.database, "custom_db");
	assert.equal(queryCall.args.collection, "custom_col");

	// 2. hydradb_ingest (memory) override
	await client.callTool({
		name: "hydradb_ingest",
		arguments: { text: "fact", kind: "memory", database: "custom_db_ingest", collection: "custom_col_ingest" },
	});
	const ingestCall = calls.find((c) => c.method === "ingest");
	assert.ok(ingestCall, "ingest should have been called");
	assert.equal(ingestCall.args.database, "custom_db_ingest");
	assert.equal(ingestCall.args.collection, "custom_col_ingest");

	// 3. hydradb_list override
	await client.callTool({
		name: "hydradb_list",
		arguments: { kind: "memory", database: "custom_db_list", collection: "custom_col_list" },
	});
	const listCall = calls.find((c) => c.method === "list");
	assert.ok(listCall, "list should have been called");
	assert.equal(listCall.args.database, "custom_db_list");
	assert.equal(listCall.args.collection, "custom_col_list");

	// 4. hydradb_inspect override
	await client.callTool({
		name: "hydradb_inspect",
		arguments: { id: "doc_123", database: "custom_db_inspect", collection: "custom_col_inspect" },
	});
	const inspectCall = calls.find((c) => c.method === "inspect");
	assert.ok(inspectCall, "inspect should have been called");
	assert.equal(inspectCall.args.database, "custom_db_inspect");
	assert.equal(inspectCall.args.collection, "custom_col_inspect");

	// 5. hydradb_status override
	await client.callTool({
		name: "hydradb_status",
		arguments: { ids: ["doc_123"], database: "custom_db_status", collection: "custom_col_status" },
	});
	const statusCall = calls.find((c) => c.method === "status");
	assert.ok(statusCall, "status should have been called");
	assert.equal(statusCall.args.database, "custom_db_status");
	assert.equal(statusCall.args.collection, "custom_col_status");

	// 6. hydradb_delete override
	await client.callTool({
		name: "hydradb_delete",
		arguments: { ids: ["doc_123"], kind: "memory", database: "custom_db_delete", collection: "custom_col_delete" },
	});
	const deleteCall = calls.find((c) => c.method === "delete");
	assert.ok(deleteCall, "delete should have been called");
	assert.equal(deleteCall.args.database, "custom_db_delete");
	assert.equal(deleteCall.args.collection, "custom_col_delete");

	await client.close();
});

test("tools fall back to default database and collection when omitted", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	await client.callTool({
		name: "hydradb_query",
		arguments: { query: "search test" },
	});
	const queryCall = calls.find((c) => c.method === "query");
	assert.ok(queryCall, "query should have been called");
	assert.equal(queryCall.args.database, "db_test");
	assert.equal(queryCall.args.collection, "col_test");

	await client.close();
});

test("empty scope overrides are rejected or fall back to default", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	// Scope fallback in client directly
	const res = await hydra.context.query({
		query: "search test",
		database: "   ",
		collection: "",
	});

	assert.ok(res);
	const queryCall = calls.find((c) => c.method === "query");
	assert.ok(queryCall);
	assert.equal(queryCall.args.database, "db_test");
	assert.equal(queryCall.args.collection, "col_test");

	await client.close();
});

test("query forwards recency_bias, and defaults it to 0 on a split database", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	await client.callTool({ name: "hydradb_query", arguments: { query: "q" } });
	assert.equal(
		calls.find((c) => c.method === "query")?.args.recencyBias,
		0,
		"the host default applies when callers do not set it",
	);

	calls.length = 0;
	await client.callTool({
		name: "hydradb_query",
		arguments: { query: "q", recency_bias: 0.9 },
	});
	assert.equal(
		calls.find((c) => c.method === "query")?.args.recencyBias,
		0.9,
		"a caller asking for current state must be able to raise it",
	);

	await client.close();
});

test("query forwards query_apps for connector-aware retrieval", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	await client.callTool({
		name: "hydradb_query",
		arguments: { query: "q", query_apps: true },
	});

	assert.equal(calls.find((c) => c.method === "query")?.args.queryApps, true);
	await client.close();
});

test("query forwards a multi-collection scope instead of the singular one", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	await client.callTool({
		name: "hydradb_query",
		arguments: { query: "q", collections: ["policies", "handbook"] },
	});

	const args = calls.find((c) => c.method === "query")?.args;
	assert.deepEqual(args?.collections, ["policies", "handbook"]);
	// The server refuses both selectors at once, so the configured default
	// collection must not ride along beside the one the caller named.
	assert.equal(args?.collection, undefined);

	await client.close();
});

// ── hydradb_subgraph (PRO-1848) ─────────────────────────────────────────

async function subgraphText(
	result: unknown,
	args: Record<string, unknown>,
): Promise<{ text: string; structured: Record<string, unknown> | undefined; isError: boolean | undefined; calls: unknown[] }> {
	const { hydra } = mockHydra();
	const calls: unknown[] = [];
	// The wrapper method takes the raw HTTP path, not the SDK, so it is stubbed
	// on the resource rather than through the SDK mock.
	(hydra.context as unknown as { subgraph: unknown }).subgraph = async (p: unknown) => {
		calls.push(p);

		return result;
	};

	const client = await connect(hydra);
	const res = await client.callTool({ name: "hydradb_subgraph", arguments: args });
	await client.close();

	return {
		text: (res.content as { text: string }[])[0]?.text ?? "",
		structured: res.structuredContent as Record<string, unknown> | undefined,
		isError: res.isError as boolean | undefined,
		calls,
	};
}

const subgraphOf = (members: Record<string, unknown>[], over: Record<string, unknown> = {}) => ({
	seed_source_id: "thread-root",
	sources: members,
	relations: [
		{ source: { entity_id: "thread-root" }, target: { entity_id: "reply-2" }, relations: [{ canonical_predicate: "same_thread" }] },
		{ source: { entity_id: "reply-2" }, target: { entity_id: "doc-9" }, relations: [{ canonical_predicate: "relates_to" }] },
	],
	auxiliary_relations: [{}, {}, {}],
	auxiliary_truncated: false,
	is_truncated: false,
	max_depth_reached: 1,
	success: true,
	message: "ok",
	...over,
});

test("hydradb_subgraph lists members by depth with ids the other tools accept", async () => {
	const { text, structured, isError, calls } = await subgraphText(
		subgraphOf([
			// discovered_via is the member this one was reached FROM, not a mechanism.
			{ source_id: "reply-2", title: "re: budget", depth: 1, discovered_via: "thread-root", discovered_relation: "same_thread", app_provider: "slack" },
			{ source_id: "thread-root", title: "Q3 budget", depth: 0 },
		]),
		{ id: "thread-root", depth: 3, kind: "knowledge" },
	);

	assert.notEqual(isError, true);
	assert.match(text, /2 items connected to thread-root through 1 hop\b/);
	// Depth order, seed first, each with a composable id.
	const rootAt = text.indexOf("[id: thread-root]");
	const replyAt = text.indexOf("[id: reply-2]");
	assert.ok(rootAt >= 0 && replyAt > rootAt, "seed listed before its reply");
	assert.match(text, /reply-2\] re: budget \(slack\) — depth 1, same_thread from thread-root/);
	assert.match(text, /thread-root\] Q3 budget — depth 0, the item you started from/);
	assert.match(text, /hydradb_inspect/);
	assert.equal(structured?.member_count, 2);
	assert.equal(structured?.truncated, false);
	// structuredContent is ordered the same way the prose is: a client rendering
	// the members must not see a different order from the reader.
	assert.deepEqual((structured?.members as { id: string }[]).map((m) => m.id), ["thread-root", "reply-2"]);
	// The edges come through, so a client can rebuild the graph rather than
	// only the member list; the structural links stay a count plus their flag.
	assert.deepEqual(structured?.relations, [
		{ from: "thread-root", to: "reply-2", type: "same_thread" },
		{ from: "reply-2", to: "doc-9", type: "relates_to" },
	]);
	assert.equal(structured?.structural_link_count, 3);
	assert.equal(structured?.structural_truncated, false);
	// Args reach the wrapper under the wrapper's names.
	assert.deepEqual(calls[0], { id: "thread-root", kind: "knowledge", depth: 3, maxSources: undefined, acl: undefined, database: undefined, collection: undefined });
});

// The API sends no title for an uploaded document's member; it has one all the same.
test("hydradb_subgraph does not call a member without a title untitled", async () => {
	const { text } = await subgraphText(
		subgraphOf([{ source_id: "a", depth: 0 }, { source_id: "b", depth: 1, title: "Ledger ownership.md" }]),
		{ id: "a" },
	);

	assert.doesNotMatch(text, /\(untitled\)/);
	assert.match(text, /^- \[id: a\] \S depth 0/m);
	assert.match(text, /^- \[id: b\] Ledger ownership\.md \S depth 1/m);
});

test("hydradb_subgraph says when max_sources clipped the traversal", async () => {
	const { text, structured } = await subgraphText(
		subgraphOf([{ source_id: "a", depth: 0 }, { source_id: "b", depth: 1 }], { is_truncated: true, max_depth_reached: 3 }),
		{ id: "a" },
	);

	assert.match(text, /clipped at max_sources/);
	assert.match(text, /3 hops/);
	assert.equal(structured?.truncated, true);
});

test("hydradb_subgraph distinguishes 'stands alone' from 'not found'", async () => {
	const alone = await subgraphText(subgraphOf([{ source_id: "solo", depth: 0 }], { max_depth_reached: 0 }), { id: "solo" });
	assert.match(alone.text, /stands alone/);
	assert.notEqual(alone.isError, true);

	const missing = await subgraphText(subgraphOf([]), { id: "nope" });
	assert.match(missing.text, /No item with id nope/);
	assert.equal(missing.structured?.member_count, 0);
	assert.notEqual(missing.isError, true, "an unknown id is an answer, not a failure");
});

// One member plus is_truncated means the traversal was cut at max_sources, not
// that the item is isolated. Reporting it as isolated is a wrong answer, not a
// terse one.
test("hydradb_subgraph does not call a clipped result 'stands alone'", async () => {
	const { text, structured } = await subgraphText(
		subgraphOf([{ source_id: "solo", depth: 0 }], { is_truncated: true, max_depth_reached: 0 }),
		{ id: "solo", max_sources: 1 },
	);

	assert.doesNotMatch(text, /stands alone/);
	assert.match(text, /clipped at max_sources/);
	assert.equal(structured?.truncated, true);
});

test("hydradb_subgraph reports clipped structural links", async () => {
	const { text, structured } = await subgraphText(
		subgraphOf([{ source_id: "a", depth: 0 }, { source_id: "b", depth: 1 }], { auxiliary_truncated: true }),
		{ id: "a" },
	);

	assert.match(text, /structural links clipped/);
	assert.equal(structured?.structural_truncated, true);
});

// An empty result carries the same keys as a populated one, so a client never
// has to branch on which shape it got.
test("hydradb_subgraph returns one structured shape whether or not it found anything", async () => {
	const found = await subgraphText(subgraphOf([{ source_id: "a", depth: 0 }, { source_id: "b", depth: 1 }]), { id: "a" });
	const missing = await subgraphText(subgraphOf([]), { id: "nope" });
	assert.deepEqual(Object.keys(missing.structured ?? {}).sort(), Object.keys(found.structured ?? {}).sort());
});

test("hydradb_subgraph flags a server-reported failure", async () => {
	const { text, isError } = await subgraphText(subgraphOf([], { success: false, message: "graph unavailable" }), { id: "x" });
	assert.equal(isError, true);
	assert.match(text, /graph unavailable/);
});

test("hydradb_subgraph requires an id", async () => {
	const { hydra } = mockHydra();
	const client = await connect(hydra);
	const res = await client.callTool({ name: "hydradb_subgraph", arguments: {} });
	assert.equal(res.isError, true);
	await client.close();
});

// ── PRO-1684: acl must survive TOOL DISPATCH, not just the wrapper ───────────
// The first cut of this feature added `acl` to the schemas and to the wrapper,
// and passed its wrapper-level tests, while the list and inspect dispatch paths
// silently dropped the field: they rebuild an explicit argument object from a
// whitelist, so a parameter that is not named there is discarded. The tool then
// ADVERTISED acl and answered unscoped, which is the worst possible shape for a
// permission feature. These tests drive the real tool surface end to end so that
// gap cannot reopen.

test("hydradb_query forwards acl principals through dispatch", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	await client.callTool({
		name: "hydradb_query",
		arguments: { query: "roadmap", acl: ["alice@corp.com", "group:google:eng@corp.com"] },
	});

	const call = calls.find((c) => c.method === "query");
	assert.ok(call, "wrapper should have called query");
	assert.deepEqual(call.args.acl, ["alice@corp.com", "group:google:eng@corp.com"]);
	await client.close();
});

test("hydradb_list forwards acl principals through dispatch, both kinds", async () => {
	for (const kind of ["memory", "knowledge"] as const) {
		const { hydra, calls } = mockHydra();
		const client = await connect(hydra);

		await client.callTool({
			name: "hydradb_list",
			arguments: { kind, acl: ["bob@corp.com"] },
		});

		const call = calls.find((c) => c.method === "list");
		assert.ok(call, `wrapper should have called list for ${kind}`);
		assert.deepEqual(call.args.acl, ["bob@corp.com"], `acl dropped on kind=${kind}`);
		await client.close();
	}
});

test("hydradb_inspect forwards acl principals through dispatch", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	await client.callTool({
		name: "hydradb_inspect",
		arguments: { id: "s1", acl: ["carol@corp.com"] },
	});

	const call = calls.find((c) => c.method === "inspect");
	assert.ok(call, "wrapper should have called inspect");
	assert.deepEqual(call.args.acl, ["carol@corp.com"]);
	await client.close();
});

test("hydradb_subgraph forwards acl principals through dispatch", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	await client.callTool({
		name: "hydradb_subgraph",
		arguments: { id: "s1", acl: ["carol@corp.com"] },
	});

	const call = calls.find((c) => c.method === "subgraph");
	assert.ok(call, "wrapper should have called subgraph");
	assert.deepEqual(call.args.acl, ["carol@corp.com"]);
	await client.close();
});

test("omitting acl sends no acl field rather than an empty list", async () => {
	// Wire hygiene, not semantics: the API treats `acl: []` exactly like an
	// absent acl (verified against staging — both returned 134 sources where an
	// unknown principal returned 130), so [] is NOT a way to ask for "nobody".
	// We still send nothing rather than [] so the request says what the caller
	// said, instead of leaning on that equivalence holding forever.
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	await client.callTool({ name: "hydradb_query", arguments: { query: "roadmap" } });
	await client.callTool({ name: "hydradb_list", arguments: { kind: "knowledge" } });
	await client.callTool({ name: "hydradb_inspect", arguments: { id: "s1" } });
	await client.callTool({ name: "hydradb_subgraph", arguments: { id: "s1" } });

	for (const method of ["query", "list", "inspect", "subgraph"]) {
		const call = calls.find((c) => c.method === method);
		assert.ok(call, `wrapper should have called ${method}`);
		assert.equal(call.args.acl, undefined, `${method} must omit acl entirely`);
	}

	await client.close();
});

test("every tool that advertises acl actually forwards it", async () => {
	// Guards the general failure: a schema that accepts a permission parameter
	// the dispatch then ignores. Derived from the advertised schema, so a new
	// acl-bearing tool is covered without editing this test.
	const { hydra } = mockHydra();
	const client = await connect(hydra);
	const { tools } = await client.listTools();

	const advertising = tools
		.filter((t) => (t.inputSchema?.properties as Record<string, unknown> | undefined)?.acl != null)
		.map((t) => t.name);

	assert.ok(
		advertising.includes("hydradb_query")
			&& advertising.includes("hydradb_list")
			&& advertising.includes("hydradb_inspect")
			&& advertising.includes("hydradb_subgraph"),
		`expected the three canonical reads plus subgraph to advertise acl, got: ${advertising.join(", ")}`,
	);

	const args: Record<string, Record<string, unknown>> = {
		hydradb_query: { query: "q" },
		hydradb_list: { kind: "knowledge" },
		hydradb_inspect: { id: "s1" },
		hydradb_subgraph: { id: "s1" },
		hydradb_relations: { id: "s1" },
	};

	const method: Record<string, string> = {
		hydradb_query: "query",
		hydradb_list: "list",
		hydradb_inspect: "inspect",
		hydradb_subgraph: "subgraph",
		hydradb_relations: "relations",
	};

	for (const name of advertising) {
		if (args[name] == null) continue;
		const fresh = mockHydra();
		const c = await connect(fresh.hydra);
		await c.callTool({ name, arguments: { ...args[name], acl: ["dan@corp.com"] } });
		const call = fresh.calls.find((x) => x.method === method[name]);
		assert.ok(call, `${name} should have reached the wrapper`);
		assert.deepEqual(call.args.acl, ["dan@corp.com"], `${name} advertises acl but drops it`);
		await c.close();
	}

	await client.close();
});

// PRO-1618: on a unified database the host-owned defaults switch to `unified`,
// because `memory`/`knowledge`/`all` are refused there; on a split database
// (every database created before) the defaults are unchanged.
type RawCall = { path: string; method: string; body?: unknown };

/**
 * A fetch that answers the layout probe with the given type and records every
 * other raw v2 call (the ones a unified kind takes instead of the SDK).
 */
function layoutFetch(type: "split" | "unified", raw: RawCall[] = []): typeof fetch {
	return ((url: string | URL | Request, init?: RequestInit) => {
		const path = new URL(String(url)).pathname;
		const method = init?.method ?? "GET";
		if (path !== "/databases") {
			raw.push({ path, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
		}
		const data =
			path === "/databases"
				? { databases: ["db_test"], details: [{ database: "db_test", type }] }
				: path === "/context/list"
					? { sources: [], total: 0 }
					: path === "/context"
						? { success: true, deleted_count: 1, results: [] }
						: path === "/context/ingest"
							? { success: true, message: "queued", results: [], success_count: 1, failed_count: 0 }
							// The unified four-key answer (PRO-1618); only a unified
							// database reaches the raw path at all.
							: { chunks: [], graph: [], forceful_relations: [], llm_prompt: "" };
		return Promise.resolve(
			new Response(JSON.stringify({ success: true, data }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
	}) as typeof fetch;
}

function mockHydraWithLayout(type: "split" | "unified"): { hydra: HydraDB; calls: RecordedCall[]; raw: RawCall[] } {
	const calls: RecordedCall[] = [];
	const raw: RawCall[] = [];
	const record = (method: string, fallback: unknown) => (args?: Record<string, unknown>) => {
		calls.push({ method, args: args ?? {} });
		return Promise.resolve({ data: fallback, success: true });
	};
	const sdk = {
		query: record("query", { chunks: [] }),
		context: {
			ingest: record("ingest", { success: true, successCount: 1, failedCount: 0 }),
			list: record("list", { inner: { sources: [], total: 0 } }),
			delete: record("delete", { success: true, deletedCount: 1 }),
		},
		databases: {
			list: record("databases.list", { databases: ["db_test"], details: [{ database: "db_test", type }] }),
		},
	} as unknown as HydraDBClient;
	const hydra = new HydraDB(
		{ token: "t", database: "db_test", collection: "col_test", baseUrl: "https://api.test", fetchFn: layoutFetch(type, raw) },
		sdk,
	);
	return { hydra, calls, raw };
}

test("hydradb_query defaults kind to unified on a unified database (raw v2 call) and to all on a split one (SDK)", async () => {
	const unified = mockHydraWithLayout("unified");
	await (await connect(unified.hydra)).callTool({ name: "hydradb_query", arguments: { query: "q" } });
	assert.equal(unified.calls.find((c) => c.method === "query"), undefined, "unified must not use the SDK query serializer");
	const rawQuery = unified.raw.find((c) => c.path === "/query")!;
	assert.equal(rawQuery.method, "POST");
	// CONTRACT: never `type` on a unified database; the layout is the request.
	assert.equal("type" in (rawQuery.body as Record<string, unknown>), false);
	assert.equal((rawQuery.body as { query: string }).query, "q");

	const split = mockHydraWithLayout("split");
	await (await connect(split.hydra)).callTool({ name: "hydradb_query", arguments: { query: "q" } });
	assert.equal(split.calls.find((c) => c.method === "query")!.args.type, "all");
	assert.equal(split.raw.length, 0, "a split database keeps every call on the SDK");
});

test("hydradb_delete defaults kind to unified on a unified database", async () => {
	const { hydra, calls, raw } = mockHydraWithLayout("unified");
	const client = await connect(hydra);
	await client.callTool({ name: "hydradb_delete", arguments: { ids: ["x"] } });
	assert.equal(calls.find((c) => c.method === "delete"), undefined);
	const rawDelete = raw.find((c) => c.path === "/context")!;
	assert.equal(rawDelete.method, "DELETE");
	// CONTRACT: never `type` on a unified database.
	assert.deepEqual(rawDelete.body, { database: "db_test", collection: "col_test", ids: ["x"] });
});

test("hydradb_list kind=unified lists every item in the source shape", async () => {
	const { hydra, raw } = mockHydraWithLayout("unified");
	const client = await connect(hydra);
	const res = await client.callTool({ name: "hydradb_list", arguments: { kind: "unified" } });
	const listBody = raw.find((c) => c.path === "/context/list")!.body as Record<string, unknown>;
	// CONTRACT: never `type` on a unified database; the listing is the whole corpus.
	assert.equal("type" in listBody, false);
	assert.equal(listBody.database, "db_test");
	assert.equal((res.structuredContent as { kind: string }).kind, "unified");
});

// The text half of hydradb_ingest resolved the layout; the conversation half
// pinned kind:"memory" outside that resolution, so one tool had one of its two
// input shapes answering a unified database with a 400.
test("hydradb_ingest with turns defaults to unified on a unified database", async () => {
	const { hydra, calls, raw } = mockHydraWithLayout("unified");
	const client = await connect(hydra);

	const res = await client.callTool({
		name: "hydradb_ingest",
		arguments: { turns: [{ user: "i prefer dark mode", assistant: "noted" }], user_name: "Ada" },
	});

	assert.notEqual(res.isError, true, JSON.stringify(res.content));
	assert.equal(calls.find((c) => c.method === "ingest"), undefined, "unified must not use the SDK ingest serializer");
	// The contract's list key is `context` (never `items`).
	const body = raw.find((c) => c.path === "/context/ingest")!.body as {
		context: { conversation: Record<string, unknown>[]; user_name?: string }[];
	};
	// A turn is exactly {role, content}; the speaker is the item's user_name.
	assert.deepEqual(body.context[0]!.conversation, [
		{ role: "user", content: "i prefer dark mode" },
		{ role: "assistant", content: "noted" },
	]);
	assert.equal(body.context[0]!.user_name, "Ada");
	await client.close();
});

test("hydradb_ingest with turns keeps the memory path on a split database", async () => {
	const { hydra, calls, raw } = mockHydraWithLayout("split");
	const client = await connect(hydra);
	await client.callTool({
		name: "hydradb_ingest",
		arguments: { turns: [{ user: "hi", assistant: "hello" }] },
	});
	assert.equal(calls.find((c) => c.method === "ingest")?.args.type, "memory");
	assert.equal(raw.length, 0, "a split database keeps every call on the SDK");
	await client.close();
});

test("hydradb_databases names each database's layout", async () => {
	const { hydra } = mockHydraWithLayout("unified");
	// The databases tool is only registered for OAuth connections.
	const server = createHydraDBServer(hydra, undefined, { oauthTools: true });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: "test", version: "0.0.0" });
	await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
	const res = await client.callTool({ name: "hydradb_databases", arguments: {} });
	assert.deepEqual((res.structuredContent as { types: Record<string, string> }).types, { db_test: "unified" });
	assert.match(JSON.stringify(res.content), /unified/);
});

test("a defaulted kind refused by a unified database is retried once as unified; an explicit kind is not", async () => {
	// The probe says split (or fails), the server says unified.
	const calls: RecordedCall[] = [];
	const raw: RawCall[] = [];
	const sdk = {
		query: (args: Record<string, unknown>) => {
			calls.push({ method: "query", args });
			return Promise.reject(
				new HydraDBError({ statusCode: 400, body: { error: { message: "type 'all' is not valid on a unified database" } } }),
			);
		},
		context: {},
		databases: { list: () => Promise.resolve({ data: { databases: ["db_test"] }, success: true }) },
	} as unknown as HydraDBClient;
	const hydra = new HydraDB(
		{ token: "t", database: "db_test", collection: "col_test", baseUrl: "https://api.test", fetchFn: layoutFetch("split", raw) },
		sdk,
	);
	const client = await connect(hydra);

	const defaulted = await client.callTool({ name: "hydradb_query", arguments: { query: "q" } });
	assert.equal(calls.length, 1, "the SDK path was tried with the default first");
	assert.equal(raw.filter((c) => c.path === "/query").length, 1, "then retried once as unified over the raw path");
	assert.notEqual(defaulted.isError, true);

	const explicit = await client.callTool({ name: "hydradb_query", arguments: { query: "q", kind: "memory" } });
	assert.equal(explicit.isError, true, "an explicit kind is never rewritten");
	assert.equal(raw.filter((c) => c.path === "/query").length, 1);
});

// Greptile P1 on #77: discovery forwarded the caller's database straight to the
// SDK, beneath the resource layer's confinement check, so a database-confined
// grant could enumerate another database's collection names and row counts.
test("hydradb_list_collections refuses a database the connection is confined away from", async () => {
	const { hydra, calls } = mockHydra({}, { allowedDatabases: ["db_test"] });
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_list_collections",
		arguments: { database: "someone-else" },
	});

	assert.equal(result.isError, true);
	const text = (result.content as { type: string; text: string }[])[0]!.text;
	assert.match(text, /cannot use database "someone-else"/);
	assert.equal(
		calls.some((c) => c.method === "collections" || c.method === "stats"),
		false,
		"neither discovery nor stats may reach the API for an unapproved database",
	);

	await client.close();
});

test("hydradb_list_collections still lists the approved database on a confined connection", async () => {
	const { hydra, calls } = mockHydra({}, { allowedDatabases: ["db_test"] });
	const client = await connect(hydra);

	const result = await client.callTool({ name: "hydradb_list_collections", arguments: {} });
	assert.notEqual(result.isError, true);
	assert.ok(calls.some((c) => c.method === "collections"));

	await client.close();
});

// Greptile P2 on #77: the race bounded only the wait; the losing stats request
// kept running. It must now be aborted, and the listing still returned.
test("hydradb_list_collections aborts a stats call that outlives its wait", async () => {
	__setListCollectionsStatsTimeoutForTests(20);
	let seen: AbortSignal | undefined;

	const { hydra } = mockHydra({
		stats: (_args: unknown, ro: { abortSignal?: AbortSignal } | undefined) => {
			seen = ro?.abortSignal;

			return new Promise((_resolve, reject) => {
				ro?.abortSignal?.addEventListener("abort", () => reject(new Error("aborted")), {
					once: true,
				});
			});
		},
	});

	try {
		const client = await connect(hydra);
		const result = await client.callTool({ name: "hydradb_list_collections", arguments: {} });
		assert.notEqual(result.isError, true);
		const text = (result.content as { type: string; text: string }[])[0]!.text;
		assert.match(text, /engineering/);
		assert.doesNotMatch(text, /Database-wide/);
		assert.ok(seen, "stats must receive an abort signal");
		assert.equal(seen!.aborted, true, "the losing stats request must be aborted, not left running");
		await client.close();
	} finally {
		__setListCollectionsStatsTimeoutForTests(5000);
	}
});

// ---- PRO-1942: a query with no collection anywhere searches every collection ----
const queryCall = (calls: RecordedCall[]) => calls.filter((c) => c.method === "query");

const clientResultSchema = z.object({
	content: z.array(z.object({ text: z.string() })),
	isError: z.boolean().optional(),
});

const groundTruthSchema = z.object({
	answer: z.string().optional(),
	source_ids: z.array(z.string()).optional(),
});

const parsedClientResult = <Result>(result: Result) => clientResultSchema.parse(result);

const firstText = <Result>(result: Result) => parsedClientResult(result).content[0]!.text;

const isError = <Result>(result: Result) => parsedClientResult(result).isError === true;

test("every bare query lists collections afresh, so a collection written moments ago is searched", async () => {
	const { hydra, calls } = mockHydra({}, { collection: null });
	const client = await connect(hydra);
	await client.callTool({ name: "hydradb_query", arguments: { query: "one" } });
	await client.callTool({ name: "hydradb_query", arguments: { query: "two" } });
	assert.equal(calls.filter((c) => c.method === "collections").length, 2);
	await client.close();
});

test("a query with no collection anywhere searches every collection of the database", async () => {
	const { hydra, calls } = mockHydra({}, { collection: null });
	const client = await connect(hydra);
	const result = await client.callTool({ name: "hydradb_query", arguments: { query: "q" } });
	assert.deepEqual(queryCall(calls)[0]!.args.collections, ["engineering", "sales"]);
	assert.match(firstText(result), /any of the 2 collections of database "db_test" \(engineering, sales\)/);
	await client.close();
});

test("a connection with a default collection never widens", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);
	await client.callTool({ name: "hydradb_query", arguments: { query: "q" } });
	assert.equal(calls.some((c) => c.method === "collections"), false);
	assert.equal(queryCall(calls)[0]!.args.collections, undefined);
	await client.close();
});

test("an explicitly named collection is searched alone, not widened", async () => {
	const { hydra, calls } = mockHydra({}, { collection: null });
	const client = await connect(hydra);
	await client.callTool({ name: "hydradb_query", arguments: { query: "q", collection: "sales" } });
	assert.equal(calls.some((c) => c.method === "collections"), false);
	assert.equal(queryCall(calls)[0]!.args.collections, undefined);
	await client.close();
});

test("a database with one collection is searched as that collection", async () => {
	const { hydra, calls } = mockHydra({ collections: { collections: ["only"] } }, { collection: null });
	const client = await connect(hydra);
	await client.callTool({ name: "hydradb_query", arguments: { query: "q" } });
	assert.equal(queryCall(calls)[0]!.args.collection, "only");
	assert.equal(queryCall(calls)[0]!.args.collections, undefined);
	await client.close();
});

test("more collections than the cap keeps the default scope, and says how many there are", async () => {
	const many = Array.from({ length: 12 }, (_, i) => `c${i}`);
	const { hydra, calls } = mockHydra({ collections: { collections: many } }, { collection: null });
	const client = await connect(hydra);
	const result = await client.callTool({ name: "hydradb_query", arguments: { query: "q" } });
	assert.equal(queryCall(calls)[0]!.args.collections, undefined);
	assert.match(firstText(result), /12 collections, more than the 10 searched automatically/);
	await client.close();
});

test("a failed collection listing searches exactly as before", async () => {
	const { hydra, calls } = mockHydra(
		{ collections: () => Promise.reject(new Error("listing down")) },
		{ collection: null },
	);

	const client = await connect(hydra);
	const result = await client.callTool({ name: "hydradb_query", arguments: { query: "q" } });
	assert.notEqual(result.isError, true);
	assert.equal(queryCall(calls)[0]!.args.collections, undefined);
	await client.close();
});

test("a hanging collection listing does not stall the query", async () => {
	__setFanoutListTimeoutForTests(20);

	const { hydra, calls } = mockHydra(
		{
			collections: (_a: unknown, ro: { abortSignal?: AbortSignal } | undefined) =>
				new Promise((_resolve, reject) => {
					ro?.abortSignal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
				}),
		},
		{ collection: null },
	);

	try {
		const client = await connect(hydra);
		const result = await client.callTool({ name: "hydradb_query", arguments: { query: "q" } });
		assert.notEqual(result.isError, true);
		assert.equal(queryCall(calls)[0]!.args.collections, undefined);
		await client.close();
	} finally {
		__setFanoutListTimeoutForTests(3000);
	}
});

test("a failed multi-collection search stays an error rather than silently changing scope", async () => {
	const { hydra, calls } = mockHydra(
		{
			query: (args: { collections?: unknown }) =>
				args?.collections != null
					? Promise.reject(new Error('sub_tenant_id "sales" query failed'))
					: Promise.resolve({ data: { chunks: [] }, success: true }),
		},
		{ collection: null },
	);

	const client = await connect(hydra);
	const result = await client.callTool({ name: "hydradb_query", arguments: { query: "q" } });
	assert.equal(result.isError, true);
	const qs = queryCall(calls);
	assert.equal(qs.length, 1);
	assert.deepEqual(qs[0]!.args.collections, ["engineering", "sales"]);
	await client.close();
});


test("widening stays inside a collection confinement", async () => {
	const { hydra, calls } = mockHydra({}, { collection: null, allowedCollections: ["sales"] });
	const client = await connect(hydra);
	await client.callTool({ name: "hydradb_query", arguments: { query: "q" } });
	assert.equal(queryCall(calls)[0]!.args.collection, "sales");
	assert.equal(queryCall(calls)[0]!.args.collections, undefined);
	await client.close();
});

test("an unapproved database is refused before any collection listing", async () => {
	const { hydra, calls } = mockHydra({}, { collection: null, allowedDatabases: ["db_test"] });
	const client = await connect(hydra);
	const result = await client.callTool({ name: "hydradb_query", arguments: { query: "q", database: "other" } });
	assert.equal(result.isError, true);
	assert.match(firstText(result), /cannot use database "other"/);
	assert.equal(calls.some((c) => c.method === "collections"), false);
	await client.close();
});

test("an empty bare listing says where it looked and points at collections", async () => {
	const { hydra } = mockHydra({}, { collection: null });
	const client = await connect(hydra);
	const result = await client.callTool({ name: "hydradb_list", arguments: { kind: "knowledge" } });
	assert.match(firstText(result), /workspace default of database "db_test"/);
	assert.match(firstText(result), /hydradb_list_collections/);
	await client.close();
});

test("a memory listed with a title and no text shows the title labelled as one", async () => {
	const { hydra } = mockHydra({ list: { user_memories: [{ memory_id: "m1", title: "Weekend running" }], total: 1 } });
	const client = await connect(hydra);
	const result = await client.callTool({ name: "hydradb_list", arguments: { kind: "memory" } });

	assert.deepEqual((result.structuredContent as { items: unknown[] }).items, [{ id: "m1", title: "Weekend running" }]);
	assert.match(toolText(result), /^1\. \[m1\] title: Weekend running$/m);
	await client.close();
});

test("an empty listing by id names the id and the scope, not an empty database", async () => {
	const { hydra } = mockHydra({ list: { user_memories: [], sources: [], total: 0 } }, { collection: null });
	const client = await connect(hydra);

	for (const [kind, ids] of [["knowledge", ["k-missing"]], ["memory", ["m-missing"]]] as const) {
		const text = firstText(await client.callTool({ name: "hydradb_list", arguments: { kind, ids } }));

		assert.match(text, new RegExp(`with id "${ids[0]}"`), `${kind}: ${text}`);
		assert.match(text, /in database "db_test", workspace default/, `${kind}: ${text}`);
		assert.doesNotMatch(text, /found in the workspace default/, `${kind}: ${text}`);
	}

	await client.close();
});

test("widened empty-result message names the trimmed database, not the raw argument", async () => {
	const { hydra } = mockHydra({}, { collection: null });
	const client = await connect(hydra);
	const result = await client.callTool({ name: "hydradb_query", arguments: { query: "q", database: "  db_test  " } });
	assert.match(firstText(result), /database "db_test"/);
	await client.close();
});

// --- hydradb_feedback (POST /feedback) ---

test("feedback: sends the request id, and labels the row as agent-authored", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);
	await client.callTool({
		name: "hydradb_feedback",
		arguments: {
			request_id: "8f1c0e8a-0000-4000-8000-000000000001",
			feedback: "top chunks were about onboarding, not billing",
			rating: "negative",
		},
	});
	const call = calls.find((c) => c.method === "feedback");
	assert.ok(call, "feedback should reach the SDK");
	assert.equal(call.args.request_id, "8f1c0e8a-0000-4000-8000-000000000001");
	assert.equal(call.args.rating, "negative");
	// Everything reaching this server came from a model. Letting the server
	// default it to "user" would mix agent volume into the human population.
	assert.equal(call.args.source, "agent");
});

test("feedback: ground truth is normalised — trimmed, de-duplicated, snake_case", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);
	await client.callTool({
		name: "hydradb_feedback",
		arguments: {
			request_id: "8f1c0e8a-0000-4000-8000-000000000002",
			ground_truth_answer: "  the billing cycle is monthly  ",
			ground_truth_source_ids: ["s1", " s1 ", "s2", ""],
		},
	});
	const call = calls.find((c) => c.method === "feedback");
	assert.ok(call);
	const gt = groundTruthSchema.parse(call.args.ground_truth);
	assert.equal(gt.answer, "the billing cycle is monthly");
	// De-duplicated because these are SCORED: the same document twice would
	// weight one piece of evidence as two.
	assert.deepEqual(gt.source_ids, ["s1", "s2"]);
});

test("feedback: a submission carrying neither text nor ground truth is refused locally", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	const res = await client.callTool({
		name: "hydradb_feedback",
		arguments: { request_id: "8f1c0e8a-0000-4000-8000-000000000003", rating: "negative" },
	});

	assert.equal(isError(res), true);
	assert.match(toolText(res), /^send feedback text, ground_truth, or both\b/, "the validator's own refusal reaches the caller");
	// Refused before the wire: the server would 400 on this too, and saying so
	// without a round trip puts the message where the caller can still act.
	assert.equal(calls.filter((c) => c.method === "feedback").length, 0);
});

test("feedback: a blank request_id names the tool that prints it", async () => {
	const { hydra } = mockHydra();
	const client = await connect(hydra);

	const res = await client.callTool({
		name: "hydradb_feedback",
		arguments: { request_id: "  ", feedback: "wrong" },
	});

	assert.equal(isError(res), true);
	const text = JSON.stringify(res);
	assert.match(text, /hydradb_query/, "should point at where the id comes from");
});

test("feedback: recorded:false is reported as not stored, not as success", async () => {
	const { hydra } = mockHydra({
		feedback: { recorded: false, message: "storage unavailable" },
	});

	const client = await connect(hydra);

	const res = await client.callTool({
		name: "hydradb_feedback",
		arguments: { request_id: "8f1c0e8a-0000-4000-8000-000000000004", feedback: "x" },
	});

	const text = JSON.stringify(res);
	assert.match(text, /not durably stored/);
});

test("query: prints the request id so feedback has something to attach to", async () => {
	const { hydra } = mockHydra({
		query: { chunks: [{ chunkUuid: "c1", id: "s1", chunkContent: "hello" }] },
	});

	const client = await connect(hydra);

	const res = await client.callTool({
		name: "hydradb_query",
		arguments: { query: "anything" },
	});

	const text = JSON.stringify(res);
	// unwrap() keeps only `data`, so without the onMeta channel this id never
	// reaches the agent and the feedback tool is unusable.
	assert.match(text, /request_id: req-from-meta/);
	assert.match(text, /hydradb_feedback/);
	assert.equal((res.structuredContent as { request_id?: string }).request_id, "req-from-meta");
});

test("query: an empty result still prints its request id", async () => {
	for (const structured of [false, true]) {
		const { hydra } = mockHydra({ query: { chunks: [] } });
		const client = await connect(hydra);

		try {
			const result = await client.callTool({
					name: "hydradb_query",
					arguments: { query: "nothing matches", structured },
				});

				const text = JSON.stringify(result);

			assert.match(text, /request_id: req-from-meta/);

			if (structured) {
				const content = z.object({ request_id: z.string().optional() }).parse(result.structuredContent);

				assert.equal(
					content.request_id,
					"req-from-meta",
				);
			}
		} finally {
			await client.close();
		}
	}
});

test("status rejects an invalid successful body", async () => {
	const { hydra } = mockHydra({
		status: { ok: false, error: { reason: "non-json" } },
	});

	const client = await connect(hydra);

	try {
		const result = await client.callTool({
			name: "hydradb_status",
			arguments: { ids: ["source-1"] },
		});

		assert.equal(result.isError, true);
		assert.match(
			JSON.stringify(result),
			/INVALID_STATUS_RESPONSE/,
		);
	} finally {
		await client.close();
	}
});

test("feedback: over-long prose is refused locally, not after a round trip", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	const res = await client.callTool({
		name: "hydradb_feedback",
		arguments: {
			request_id: "8f1c0e8a-0000-4000-8000-000000000005",
			feedback: "x".repeat(8001),
		},
	});

	assert.equal(isError(res), true);
	assert.equal(calls.filter((c) => c.method === "feedback").length, 0, "never reached the wire");
});

test("feedback: more than 20 metadata entries is refused locally", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);
	const metadata: Record<string, string> = {};

	for (let i = 0; i < 21; i++) metadata[`k${i}`] = "v";

	const res = await client.callTool({
		name: "hydradb_feedback",
		arguments: { request_id: "8f1c0e8a-0000-4000-8000-000000000006", feedback: "x", metadata },
	});

	assert.equal(isError(res), true);
	assert.equal(calls.filter((c) => c.method === "feedback").length, 0);
});

// The server caps the DE-DUPLICATED list, so the raw array length is the wrong
// thing to refuse on: this request is valid and must reach the wire.
test("feedback: 150 source ids that collapse under 100 are accepted", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);
	const ids = Array.from({ length: 150 }, (_, i) => `s${i % 80}`); // 80 distinct

	const res = await client.callTool({
		name: "hydradb_feedback",
		arguments: { request_id: "8f1c0e8a-0000-4000-8000-000000000007", ground_truth_source_ids: ids },
	});

	assert.notEqual(isError(res), true);
	const call = calls.find((c) => c.method === "feedback");
	assert.ok(call);
	assert.equal(groundTruthSchema.parse(call.args.ground_truth).source_ids?.length, 80);
});

test("feedback: over 100 DISTINCT source ids is refused locally", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);
	const ids = Array.from({ length: 101 }, (_, i) => `s${i}`);

	const res = await client.callTool({
		name: "hydradb_feedback",
		arguments: { request_id: "8f1c0e8a-0000-4000-8000-000000000008", ground_truth_source_ids: ids },
	});

	assert.equal(isError(res), true);
	assert.equal(calls.filter((c) => c.method === "feedback").length, 0);
});

// The id is the caller's handle on the row they just wrote. It went missing in
// production for a while: FeedbackResult was written for the SDK path, which
// camel-cases, then the call moved to the raw path, which does not rename keys —
// so res.feedback_id read as undefined and this line silently vanished.
test("feedback: the recorded id is echoed back, read with the wire's spelling", async () => {
	const { hydra } = mockHydra({ feedback: { recorded: true, feedback_id: "fb_from_wire" } });
	const client = await connect(hydra);

	const res = await client.callTool({
		name: "hydradb_feedback",
		arguments: { request_id: "8f1c0e8a-0000-4000-8000-000000000009", feedback: "useful" },
	});

	assert.match(JSON.stringify(res), /fb_from_wire/, "the feedback id must reach the caller");
});

// `kind` defaults to "memory", so a knowledge-source id sent without one is
// looked up in the wrong family and comes back empty. Found driving the real
// MCP server against staging: deleting an ingested knowledge source without
// `kind` answered "Could NOT delete memory <id> … Memory not found", which
// reads as "your id is wrong" when the id was right and the family was not.
// The old not-found wording made it worse by advising "check the id rather
// than retrying" — steering away from the one thing that would have worked.
test("hydradb_delete names the assumed kind when nothing was found", async () => {
	const text = await deleteText({ success: true, deletedCount: 0 }, { id: "src-1" });

	assert.match(text, /`kind` was not given/);
	assert.match(text, /kind: "knowledge"/);
	assert.doesNotMatch(
		text,
		/check the id rather than retrying/,
		"must not steer away from the retry that would actually work",
	);
});

test("hydradb_delete does not second-guess a kind the caller chose", async () => {
	const text = await deleteText(
		{ success: true, deletedCount: 0 },
		{ id: "mem-1", kind: "memory" },
	);

	assert.doesNotMatch(text, /`kind` was not given/);
	assert.match(text, /check the id rather than retrying/);
});

// The refusal path carries the same ambiguity when the refusal IS a not-found.
// This body is what staging returned for a knowledge id sent as a memory.
test("hydradb_delete explains an assumed kind behind a not-found refusal", async () => {
	const text = await deleteText(
		{
			success: false,
			message: "Memory not found or already deleted",
			deletedCount: 0,
		},
		{ id: "src-1" },
	);

	assert.match(text, /could NOT delete/i);
	assert.match(text, /kind: "knowledge"/);
});

// ...but only then. "Still processing" is about the family we asked for, so
// pointing at the other one would be actively wrong advice.
test("hydradb_delete stays quiet about kind when the refusal is not a not-found", async () => {
	const text = await deleteText(
		{
			success: false,
			message: "Source is still processing; retry deletion after ingestion completes",
			deletedCount: 0,
		},
		{ id: "src-1" },
	);

	assert.match(text, /still processing/);
	assert.doesNotMatch(
		text,
		/kind: "knowledge"/,
		"a processing refusal is not a wrong-family miss",
	);
});

// ── hydradb_list filters, projection, threads and type=all (ENG-3338) ───────

const toolCallResult = z.object({
	content: z.array(z.object({ text: z.string().optional() })),
	isError: z.boolean().optional(),
	structuredContent: z.record(jsonValue).optional(),
});

interface ParsedCall {
	isError: boolean;
	text: string;
	structured: ListedFields;
	calls: RecordedCall[];
}

async function callTool(name: string, args: ListedFields, responses: Responses): Promise<ParsedCall> {
	const { hydra, calls } = mockHydra(responses);
	const client = await connect(hydra);

	try {
		// Through JSON, as on a real transport: the in-memory one hands objects
		// over as built, so a property set to undefined would arrive as undefined.
		const wire: string = JSON.stringify(await client.callTool({ name, arguments: args }));
		const result = toolCallResult.parse(JSON.parse(wire));

		return {
			isError: result.isError === true,
			text: result.content[0]?.text ?? "",
			structured: result.structuredContent ?? {},
			calls,
		};
	} finally {
		await client.close();
	}
}

const listCall = (args: ListedFields, list: ListedFields = { sources: [], total: 0 }) =>
	callTool("hydradb_list", args, { list });

const listedItems = z.array(
	z.object({
		fields: z.record(jsonValue).optional(),
		fields_truncated: z.boolean().optional(),
		comments: z.array(jsonValue).optional(),
	}).passthrough(),
);

test("hydradb_list sends metadata and additional_metadata filters to /context/list", async () => {
	const { isError, calls } = await listCall({
		kind: "knowledge",
		metadata: { project: "hydradb" },
		additional_metadata: { author: "ada", year: 2026 },
	});

	assert.equal(isError, false);

	const call = calls.find((c) => c.method === "list-fetch");

	assert.ok(call, "filters must reach /context/list");
	assert.deepEqual(call.args.filters, {
		metadata: { project: "hydradb" },
		additional_metadata: { author: "ada", year: 2026 },
	});
});

test("hydradb_list filters memories by metadata too", async () => {
	const { isError, text, calls } = await listCall(
		{ kind: "memory", metadata: { topic: "editor" } },
		{ user_memories: [{ memory_id: "m1", memory_content: "prefers tabs" }], total: 1 },
	);

	assert.equal(isError, false);

	const call = calls.find((c) => c.method === "list-fetch");

	assert.ok(call);
	assert.equal(call.args.type, "memory");
	assert.deepEqual(call.args.filters, { metadata: { topic: "editor" } });
	assert.match(text, /\[m1\] prefers tabs/);
});

test("hydradb_list says an empty filtered memory listing is about the filter", async () => {
	const { text } = await listCall(
		{ kind: "memory", additional_metadata: { topic: "none" } },
		{ user_memories: [], total: 0 },
	);

	assert.match(text, /No memories match the supplied metadata filters/);
});

test("hydradb_list refuses a nested metadata filter value before a request", async () => {
	const { isError, calls } = await listCall({ kind: "knowledge", metadata: { team: { name: "infra" } } });

	assert.equal(isError, true);
	assert.equal(calls.length, 0);
});

test("hydradb_list merges connector_id into an additional_metadata filter", async () => {
	const { calls } = await listCall({
		kind: "knowledge",
		connector_id: "conn-1",
		additional_metadata: { author: "ada" },
	});

	assert.deepEqual(calls.find((c) => c.method === "list-fetch")?.args.filters, {
		additional_metadata: { author: "ada", connector_id: "conn-1" },
	});
});

test("hydradb_list refuses two different connector ids before a request", async () => {
	const { isError, text, calls } = await listCall({
		kind: "knowledge",
		connector_id: "conn-1",
		additional_metadata: { connector_id: "conn-2" },
	});

	assert.equal(isError, true);
	assert.match(text, /Pass one of them/);
	assert.equal(calls.length, 0);
});

test("hydradb_list sends include_fields and shows the requested fields", async () => {
	const { isError, text, structured, calls } = await listCall(
		{ kind: "knowledge", include_fields: ["title", "metadata", "timestamp"] },
		{
			sources: [
				{ id: "s1", title: "Runbook", metadata: { team: "infra" }, timestamp: "2026-10-01T00:00:00Z" },
			],
			total: 1,
		},
	);

	assert.equal(isError, false);
	assert.deepEqual(calls.find((c) => c.method === "list-fetch")?.args.include_fields, ["title", "metadata", "timestamp"]);
	assert.match(text, /\[s1\] — Runbook/);
	assert.match(text, /metadata: \{"team":"infra"\}/);
	assert.match(text, /timestamp: "2026-10-01T00:00:00Z"/);
	assert.deepEqual(listedItems.parse(structured.items)[0]?.fields, {
		title: "Runbook",
		metadata: { team: "infra" },
		timestamp: "2026-10-01T00:00:00Z",
	});
});

test("hydradb_list projects every additional_metadata key, not only connector_id", async () => {
	const { text, structured } = await listCall(
		{ kind: "knowledge", include_fields: ["additional_metadata"] },
		{
			sources: [{ id: "s1", additional_metadata: { author: "ada", year: 2026, connector_id: "conn-1" } }],
			total: 1,
		},
	);

	assert.deepEqual(listedItems.parse(structured.items)[0]?.fields, {
		additional_metadata: { author: "ada", year: 2026, connector_id: "conn-1" },
	});
	assert.match(text, /additional_metadata: \{"author":"ada","year":2026,"connector_id":"conn-1"\}/);
	assert.match(text, /connector_id="conn-1"/, "connector_id is still read for the row's identity");
});

test("hydradb_list bounds projected fields in structured output and says so", async () => {
	const big = {
		note: "x".repeat(5_000),
		tags: Array.from({ length: 500 }, (_, i) => `tag-${i}`),
	};

	const rows = Array.from({ length: 30 }, (_, i) => ({ id: `s${i}`, additional_metadata: big }));

	const { structured } = await listCall(
		{ kind: "knowledge", include_fields: ["additional_metadata"] },
		{ sources: rows, total: rows.length },
	);

	const items = listedItems.parse(structured.items);
	const first = items[0];

	assert.equal(first?.fields_truncated, true, "a cut row must be marked");

	const projected = z.object({ note: z.string() }).passthrough().parse(first?.fields?.additional_metadata);

	assert.ok(projected.note.endsWith("…"), "a cut string ends in an ellipsis");
	assert.ok(projected.note.length <= 2_001, "one row stays within its allowance");

	const projectedBytes = JSON.stringify(items.map((item) => item.fields ?? {})).length;

	assert.ok(projectedBytes < 100_000, `the page's projected data stays bounded, got ${projectedBytes}`);
	assert.equal(items.length, 30, "rows past the budget are still listed, by id");
	assert.equal(items[29]?.fields_truncated, true);
});

// The additional_metadata a connector stores on one row: 600 to 760 characters
// of JSON on the staging Asana, Linear and Sentry connectors.
const connectorMetadata = (n: number) => ({
	app_provider: "slack",
	author_name: "Ada Lovelace",
	channel_id: "C0123456789",
	channel_name: "payments-oncall",
	connector_id: "conn_01HZXABCDEFGHJKMNPQRSTVWXY",
	github_issue_number: 4242 + n,
	github_repo: "hydra-db/hydradb-application",
	lance_id: `slack:T0123456789:C0123456789:1732780000.${String(n).padStart(6, "0")}`,
	permalink: `https://example.slack.com/archives/C0123456789/p1732780000${String(n).padStart(6, "0")}`,
	resource_id: "res_01HZXABCDEFGHJKMNPQRSTVWXY",
	slack_ts: `1732780000.${String(n).padStart(6, "0")}`,
	thread_ts: "1732779000.000050",
	workspace: "T0123456789",
});

test("hydradb_list text shows every projected key of a connector row", async () => {
	const metadata = connectorMetadata(1);

	const { text, structured } = await listCall(
		{ kind: "knowledge", include_fields: ["additional_metadata"] },
		{ sources: [{ id: "s1", additional_metadata: metadata }], total: 1 },
	);

	assert.ok(
		text.includes(`additional_metadata: ${JSON.stringify(metadata)}`),
		`the text view must carry the whole field, got:\n${text}`,
	);
	assert.deepEqual(listedItems.parse(structured.items)[0]?.fields, { additional_metadata: metadata });
});

test("hydradb_list keeps the projected fields of every row on a full page of connector rows", async () => {
	const rows = Array.from({ length: 100 }, (_, i) => ({ id: `s${i}`, additional_metadata: connectorMetadata(i) }));

	const { text, structured } = await listCall(
		{ kind: "knowledge", page_size: 100, include_fields: ["additional_metadata"] },
		{ sources: rows, total: rows.length },
	);

	const items = listedItems.parse(structured.items);

	assert.deepEqual(items.filter((item) => item.fields_truncated === true), [], "no row may lose fields");
	assert.deepEqual(items[99]?.fields, { additional_metadata: connectorMetadata(99) });
	assert.ok(text.includes(`"slack_ts":"1732780000.000099"`), "the last row is whole in the text view too");
});

test("hydradb_list says in the text which rows had fields cut", async () => {
	const { text, structured } = await listCall(
		{ kind: "knowledge", include_fields: ["additional_metadata"] },
		{
			sources: [
				{ id: "big", additional_metadata: { note: "x".repeat(5_000) } },
				{ id: "small", additional_metadata: { team: "infra" } },
			],
			total: 2,
		},
	);

	const items = listedItems.parse(structured.items);
	const lines = text.split("\n");
	const cutNotice = /fields cut/;

	assert.equal(items[0]?.fields_truncated, true);
	assert.match(lines[lines.findIndex((line) => line.includes("[big]")) + 2] ?? "", cutNotice);
	assert.equal(lines.filter((line) => cutNotice.test(line)).length, 1, "only the cut row carries the notice");
});

test("hydradb_list leaves small projected fields whole and unmarked", async () => {
	const { structured } = await listCall(
		{ kind: "knowledge", include_fields: ["metadata"] },
		{ sources: [{ id: "s1", metadata: { team: "infra", tags: ["a", "b"] } }], total: 1 },
	);

	const item = listedItems.parse(structured.items)[0];

	assert.deepEqual(item?.fields, { metadata: { team: "infra", tags: ["a", "b"] } });
	assert.equal(item?.fields_truncated, undefined);
});

test("hydradb_list rejects an include_fields name the API does not project", async () => {
	const { isError, calls } = await listCall({ kind: "knowledge", include_fields: ["content"] });

	assert.equal(isError, true);
	assert.equal(calls.length, 0);
});

test("hydradb_list group_threads nests comments under their parent", async () => {
	const { isError, text, structured, calls } = await listCall(
		{ kind: "knowledge", group_threads: true },
		{
			sources: [
				{
					id: "ticket-1",
					title: "ENG-1 Login broken",
					comments: [
						{ id: "c2", title: "Comment by Bo", comments: [{ id: "c3", title: "Reply by Ada" }] },
						{ id: "c1", title: "Comment by Ada", comments: [] },
					],
					comments_truncated: true,
				},
			],
			total: 1,
		},
	);

	assert.equal(isError, false);
	assert.equal(calls.find((c) => c.method === "list-fetch")?.args.group_threads, true);
	assert.match(text, /1\. \[ticket-1\] — ENG-1 Login broken\n {3}↳ \[c2\] — Comment by Bo\n {6}↳ \[c3\] — Reply by Ada\n {3}↳ \[c1\] — Comment by Ada/);
	assert.match(text, /more replies than shown/);

	const item = listedItems.parse(structured.items)[0];

	assert.equal(item?.comments_truncated, true);
	assert.deepEqual(item?.comments, [
		{ id: "c2", title: "Comment by Bo", comments: [{ id: "c3", title: "Reply by Ada" }] },
		{ id: "c1", title: "Comment by Ada", comments: [] },
	]);
});

test("hydradb_list refuses include_fields and group_threads on memories before a request", async () => {
	for (const extra of [{ include_fields: ["title"] }, { group_threads: true }]) {
		const { isError, text, calls } = await listCall({ kind: "memory", ...extra });

		assert.equal(isError, true);
		assert.match(text, /not to memories/);
		assert.equal(calls.length, 0);
	}
});

test("hydradb_list kind all lists memories and knowledge in one call", async () => {
	const { isError, text, structured, calls } = await listCall(
		{ kind: "all", page_size: 2 },
		{
			sources: [
				{ id: "doc-1", title: "Runbook", type: "markdown" },
				{ id: "mem-1", title: "Prefers tabs" },
			],
			total: 5,
			pagination: { page: 1, page_size: 2, total_pages: 3, has_next: true },
		},
	);

	assert.equal(isError, false);
	assert.deepEqual(calls.map((c) => c.method), ["list-fetch"], "one call, not one per corpus");
	assert.equal(calls[0]?.args.type, "all");
	assert.match(text, /2 of 5 \(page 1\).*items \(memories and knowledge together\)/);
	assert.match(text, /\[doc-1\] — Runbook \(markdown\)/);
	assert.match(text, /\[mem-1\] — Prefers tabs/);
	assert.equal(structured.kind, "all");

	const nextArgs = z.object({ kind: z.string(), page: z.number() }).passthrough().parse(structured.next_args);

	assert.equal(nextArgs.kind, "all", "the next page must list the same corpus");
	assert.equal(nextArgs.page, 2);
});

test("hydradb_list without the new options keeps the SDK path", async () => {
	const { calls } = await listCall({ kind: "knowledge" });

	assert.deepEqual(calls.map((c) => c.method), ["list"]);
});

// ── hydradb_relations (ENG-3338) ─────────────────────────────────────────

const relationsCall = (args: ListedFields, relations: ListedFields = {}) =>
	callTool("hydradb_relations", args, { relations });

// camelCase: what the SDK hands back.
const triplet = (from: string, predicate: string, to: string, context?: string) => ({
	source: { name: from, type: "person", entityId: `e-${from}` },
	target: { name: to, type: "organization", entityId: `e-${to}` },
	chunkId: `chunk-${from}`,
	relations: [{ canonicalPredicate: predicate, timestamp: "2026-10-01T00:00:00Z", context: context ?? "" }],
});

test("hydradb_relations forwards id, kind, limit, cursor, acl and scope", async () => {
	const { calls } = await relationsCall({
		id: "doc-1",
		kind: "memory",
		limit: 20,
		cursor: 1767225600.5,
		acl: ["ada@corp.com"],
		database: "db_other",
		collection: "research",
	});

	assert.deepEqual(calls.find((c) => c.method === "relations")?.args, {
		database: "db_other",
		collection: "research",
		id: "doc-1",
		type: "memory",
		limit: 20,
		cursor: 1767225600.5,
		acl: ["ada@corp.com"],
	});
});

test("hydradb_relations reads a page of triplets with their evidence", async () => {
	const { isError, text, structured } = await relationsCall(
		{ id: "doc-1" },
		{
			relations: [
				triplet("Ada", "works_at", "Acme", "Ada joined Acme in March."),
				triplet("Bo", "founded", "Initech"),
			],
			auxiliaryRelations: [{}, {}],
			isTruncated: false,
		},
	);

	assert.equal(isError, false);
	assert.match(text, /2 relations for doc-1/);
	assert.match(text, /1\. \(Ada: person\) —works_at→ \(Acme: organization\)\n {3}“Ada joined Acme in March\.”/);
	assert.match(text, /2\. \(Bo: person\) —founded→ \(Initech: organization\)/);
	assert.match(text, /That is all of them/);
	assert.match(text, /2 structural link\(s\)/);
	assert.equal(structured.has_more, false);
	assert.equal(structured.next_cursor, null);
	assert.deepEqual(z.array(jsonValue).parse(structured.relations)[0], {
		from: "Ada",
		from_type: "person",
		predicate: "works_at",
		to: "Acme",
		to_type: "organization",
		evidence: "Ada joined Acme in March.",
		chunk_id: "chunk-Ada",
	});
});

test("hydradb_relations pages with the server's cursor", async () => {
	const { text, structured, calls } = await relationsCall(
		{},
		{ relations: [triplet("Ada", "works_at", "Acme")], isTruncated: true, nextCursor: 1767225600.25 },
	);

	const call = calls.find((c) => c.method === "relations");

	assert.equal(call?.args.id, undefined, "no id reads the whole collection");
	assert.equal(call?.args.limit, 50, "a bounded default, not the API's 5000");
	assert.match(text, /relation for this collection/);
	assert.match(text, /pass cursor=1767225600.25/);
	assert.equal(structured.has_more, true);
	assert.equal(structured.next_cursor, 1767225600.25);
	assert.deepEqual(structured.next_args, { limit: 50, cursor: 1767225600.25 });
});

test("hydradb_relations does not offer a next page it cannot reach", async () => {
	const { text, structured } = await relationsCall(
		{ id: "doc-1" },
		{ relations: [triplet("Ada", "works_at", "Acme")], isTruncated: true },
	);

	assert.match(text, /server returned no cursor/);
	assert.equal(structured.has_more, false);
});

test("hydradb_relations says when an item has no relations", async () => {
	const { isError, text, structured } = await relationsCall({ id: "doc-1" }, { relations: [] });

	assert.equal(isError, false);
	assert.match(text, /No graph relations for doc-1/);
	assert.equal(structured.shown, 0);
});

test("hydradb_relations reports a body that is not a relations response", async () => {
	// None of these is an empty graph: a wrong type, no fields at all, and an
	// upstream error message with neither `relations` nor `is_truncated`.
	for (const body of [{ relations: "<html>login</html>" }, {}, { message: "upstream unavailable" }]) {
		const { isError, text } = await relationsCall({ id: "doc-1" }, body);

		assert.equal(isError, true, `${JSON.stringify(body)} must not read as no relations`);
		assert.match(text, /Invalid relations response/);
	}
});

test("hydradb_relations accepts a real empty page that sends only the truncation flag", async () => {
	const { isError, text } = await relationsCall({ id: "doc-1" }, { relations: null, isTruncated: false });

	assert.equal(isError, false);
	assert.match(text, /No graph relations for doc-1/);
});

test("hydradb_relations refuses a blank id instead of reading the whole collection", async () => {
	const { isError, calls } = await relationsCall({ id: "   " });

	assert.equal(isError, true);
	assert.equal(calls.length, 0);
});

test("hydradb_relations caps limit", async () => {
	const { isError, calls } = await relationsCall({ limit: 5000 });

	assert.equal(isError, true);
	assert.equal(calls.length, 0);
});

/**
 * A fetch whose layout probe FAILS, so nothing can be learned from it, and
 * whose SDK-path answers are the server's unified refusal. `message` is the
 * refusal text under test.
 */
function refusingLayout(message: string, code?: string): {
	hydra: HydraDB;
	raw: RawCall[];
	sdkQueries: () => number;
} {
	const raw: RawCall[] = [];
	let sdkQueries = 0;
	const sdk = {
		query: () => {
			sdkQueries += 1;
			return Promise.reject(
				new HydraDBError({
					statusCode: 400,
					body: { error: { message, ...(code != null ? { code } : {}) } },
				}),
			);
		},
		context: {},
	} as unknown as HydraDBClient;
	const fetchFn = ((url: string | URL | Request, init?: RequestInit) => {
		const path = new URL(String(url)).pathname;
		if (path === "/databases") {
			return Promise.resolve(new Response("down", { status: 503 }));
		}
		raw.push({ path, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
		return Promise.resolve(
			new Response(JSON.stringify({ success: true, data: { chunks: [], sources: [] } }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
	}) as typeof fetch;
	const hydra = new HydraDB(
		{ token: "t", database: "db_test", collection: "col_test", baseUrl: "https://api.test", fetchFn, maxRetries: 0 },
		sdk,
	);
	return { hydra, raw, sdkQueries: () => sdkQueries };
}

// The probe is memoised; its FAILURE was not. So a process whose probe went
// down paid the refused request on every defaulted call thereafter — it had
// already been told the database is unified and threw the answer away.
test("a layout recovered by the unified retry is remembered for the next call", async () => {
	const { hydra, raw, sdkQueries } = refusingLayout("type 'all' is not valid on a unified database");
	const client = await connect(hydra);

	await client.callTool({ name: "hydradb_query", arguments: { query: "one" } });
	assert.equal(sdkQueries(), 1, "the first call learns it the hard way");
	assert.equal(raw.filter((c) => c.path === "/query").length, 1);

	await client.callTool({ name: "hydradb_query", arguments: { query: "two" } });
	assert.equal(sdkQueries(), 1, "the second call must not repeat the refused request");
	assert.equal(raw.filter((c) => c.path === "/query").length, 2, "it goes straight to unified");

	await client.close();
});

// The stable half of the signal. The server gives this refusal a code
// (CORPUS_TYPE_UNSUPPORTED, hydradb-application#870); prose that no pattern here
// has ever seen must still retry when the code says what happened.
test("the structured error code triggers the retry on its own", async () => {
	const { hydra, raw } = refusingLayout("le type demandé n'est pas accepté", "CORPUS_TYPE_UNSUPPORTED");
	const client = await connect(hydra);
	const res = await client.callTool({ name: "hydradb_query", arguments: { query: "q" } });
	assert.notEqual(res.isError, true);
	assert.equal(raw.filter((c) => c.path === "/query").length, 1);
	await client.close();
});

// And it does not fire on a 400 that merely happens to be structured: a
// different code with prose that says nothing about a layout is a real failure.
test("an unrelated structured 400 is not retried as unified", async () => {
	const { hydra, raw } = refusingLayout("max_results must be between 1 and 50", "INVALID_INPUT");
	const client = await connect(hydra);
	const res = await client.callTool({ name: "hydradb_query", arguments: { query: "q" } });
	assert.equal(res.isError, true);
	assert.equal(raw.filter((c) => c.path === "/query").length, 0);
	await client.close();
});

// CORPUS_TYPE_UNSUPPORTED covers four refusals and only one of them is answered
// by retrying as unified. The third below is the dangerous one: it is the
// REVERSE direction, and a client that read the code alone would answer "unified
// is only valid on a unified database" by sending unified again.
test("the sibling refusals that share the code are not retried as unified", async () => {
	// Copied from the server verbatim (handler/corpus.go, handler/errors.go,
	// platform/storagelayout/corpus_type.go) rather than paraphrased — the whole
	// point is that these exact strings decide the direction, so a paraphrase
	// would pass while the real message failed.
	const allOnIngest = "invalid type 'all': it selects both corpora for reads and deletes, but an ingest must name the one it writes to. ";
	const siblings = [
		`invalid type "bogus": must be 'knowledge', 'memory', 'unified' or 'all'. `,
		`${allOnIngest}Use 'knowledge' or 'memory'. `,
		// The same refusal's unified-database advice. It contains the sentence
		// "This database is unified", which the PROSE fallback matches — so the
		// `invalid type 'all':` opening is the only thing keeping it out of the
		// retry. That opening survived the advice rewrite; this pins it.
		`${allOnIngest}This database is unified, so send 'unified' or omit \`type\` entirely. `,
		`type "unified" is only valid on a unified database; this database stores knowledge and memory separately, so use "knowledge", "memory" or "all", or create a new unified database. `,
		"items cannot be combined with type=knowledge: items are memory-shaped (text or a conversation); omit type or use the unified default. ",
		// Carries its OWN code (CONTEXT_CATEGORY_UNSUPPORTED), on purpose: it
		// refuses a different field, and its fix is "stop sending
		// context_category" rather than "retry with another type". So it cannot
		// reach the branch under test as things stand. Asserted anyway, against
		// the day someone reuses the corpus code here — it is a SPLIT database's
		// refusal, so retrying it as unified would be the reverse direction.
		'context_category is only supported on a unified database, where knowledge and memory are one corpus. This database is split, so `type` already selects the corpus; omit context_category (or send "auto"). ',
	];
	for (const message of siblings) {
		const { hydra, raw } = refusingLayout(message, "CORPUS_TYPE_UNSUPPORTED");
		const client = await connect(hydra);
		const res = await client.callTool({ name: "hydradb_query", arguments: { query: "q" } });
		assert.equal(res.isError, true, `should not have been retried: ${message}`);
		assert.equal(raw.filter((c) => c.path === "/query").length, 0, message);
		await client.close();
	}
});

// The server has two wordings for this refusal and they put the words the other
// way round: `type 'x' is not valid on a unified database` from the corpus-type
// check, and `this database is unified: send the content as items…` from the
// ingest handler.
//
// Each is checked BOTH ways on purpose. The ingest wording carries no code on
// the current server, so the prose match is the only thing that catches it
// today — but hydradb-application#870 is adding the same code to that site
// next, and the answer has to stay the same when it does. Getting that wrong
// is silent: the retry simply stops happening on a server upgrade.
test("both of the server's unified refusal wordings trigger the retry, coded or not", async () => {
	const wordings = [
		"type 'all' is not valid on a unified database: knowledge and memory are one corpus here",
		"this database is unified: send the content as `items` (a JSON array of text or conversation items)",
	];
	for (const message of wordings) {
		for (const code of [undefined, "CORPUS_TYPE_UNSUPPORTED"]) {
			const { hydra, raw } = refusingLayout(message, code);
			const client = await connect(hydra);
			const res = await client.callTool({ name: "hydradb_query", arguments: { query: "q" } });
			assert.notEqual(res.isError, true, `not retried (code=${code}) for: ${message}`);
			assert.equal(raw.filter((c) => c.path === "/query").length, 1, message);
			await client.close();
		}
	}
});

// runDatabases asked for the same listing twice — once through the SDK for the
// names, once through the layout probe for the types — when one response
// carries both.
test("hydradb_databases issues exactly one GET /databases", async () => {
	let listings = 0;
	const fetchFn = ((url: string | URL | Request) => {
		const path = new URL(String(url)).pathname;
		if (path === "/databases") listings += 1;
		return Promise.resolve(
			new Response(
				JSON.stringify({
					success: true,
					data: { databases: ["db_test", "other"], details: [{ database: "db_test", type: "unified" }] },
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			),
		);
	}) as typeof fetch;
	const hydra = new HydraDB(
		{ token: "t", database: "db_test", baseUrl: "https://api.test", fetchFn },
	);
	const server = createHydraDBServer(hydra, undefined, { oauthTools: true });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: "test", version: "0.0.0" });
	await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

	const res = await client.callTool({ name: "hydradb_databases", arguments: {} });
	assert.equal(listings, 1);
	assert.deepEqual(
		(res.structuredContent as { types: Record<string, string> }).types,
		{ db_test: "unified", other: "split" },
	);
	await client.close();
});

// --- PRO-1618: the unified contract, end to end through the MCP tools ---

/**
 * A HydraDB whose layout probe says `db_u` is unified and whose raw transport
 * is a fetch stub. The SDK is present but every method throws: on a unified
 * database nothing may take the SDK path, and a test that did would fail
 * loudly here rather than pass on a serializer that knows the wrong names.
 */
function unifiedHydra(answers: Record<string, unknown> = {}, requestId?: string): {
	hydra: HydraDB;
	calls: { path: string; method: string; body: unknown; url: URL }[];
} {
	const calls: { path: string; method: string; body: unknown; url: URL }[] = [];
	const fetchImpl = ((url: string | URL | Request, init?: RequestInit) => {
		const parsed = new URL(String(url));
		const body = init?.body != null ? JSON.parse(String(init.body)) : undefined;
		calls.push({ path: parsed.pathname, method: init?.method ?? "GET", body, url: parsed });
		const data =
			parsed.pathname === "/databases"
				? { databases: ["db_u"], details: [{ database: "db_u", type: "unified" }] }
				: (answers[parsed.pathname] ?? {});

		// The unified envelope's meta as the contract states it: request id,
		// version, latency and the scope, and NO tenant_id, sub_tenant_id or
		// source_type. Nothing on the unified path may need those. Without a
		// request id there is no meta at all (JSON.stringify drops undefined).
		const meta =
			requestId == null
				? undefined
				: { request_id: requestId, api_version: "2", latency_ms: 12, database: "db_u", collection: "c1" };

		return Promise.resolve(
			new Response(
				JSON.stringify({ success: true, data, meta }),
				{
					status: 200,
					headers: { "content-type": "application/json" },
				},
			),
		);
	}) as typeof fetch;
	const refuse = () => {
		throw new Error("the SDK path must not be used on a unified database");
	};
	const sdk = {
		query: refuse,
		context: { ingest: refuse, list: refuse, delete: refuse, relations: refuse, inspect: refuse, status: refuse },
	} as unknown as HydraDBClient;
	const hydra = new HydraDB(
		{ token: "t", database: "db_u", collection: "c1", baseUrl: "https://api.test", fetchFn: fetchImpl },
		sdk,
	);
	return { hydra, calls };
}

test("hydradb_query on a unified database sends no type, renders llm_prompt verbatim and exposes the structured fields", async () => {
	const { hydra, calls } = unifiedHydra({ "/query": UNIFIED_QUERY_FIXTURE });
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_query",
		arguments: { query: "refund policy", follow_forceful_relations: true, structured: true },
	});
	assert.notEqual(result.isError, true, (result.content as { text: string }[])[0]?.text);

	const sent = calls.find((c) => c.path === "/query");
	assert.ok(sent, "the query must go over the raw transport");
	const body = sent.body as Record<string, unknown>;
	assert.equal("type" in body, false, "never send type on a unified database");
	assert.equal(body.query_explicit_relations, true, "the legacy option travels under the canonical contract name");
	assert.equal("query_forceful_relations" in body, false, "and only under that name");
	assert.equal(body.query, "refund policy");

	const text = (result.content as { text: string }[])[0]!.text;
	assert.ok(text.includes(UNIFIED_QUERY_FIXTURE.llm_prompt), "llm_prompt must be surfaced verbatim");
	assert.match(text, /^Found 2 context items \(1 forceful relation, 2 graph paths\):\n\n# Query results\n/);
	assert.match(text, /## Forceful relations\n\nLinked to a result by the author at ingest time \(forceful_relations\), not by relevance to this query\./);
	assert.match(text, /\*\*Enrichment:\*\* Refund window is 30 days; Finance owns refund processing\./);
	assert.match(text, /Each Id above is a source id \(context_id in the structured content\): pass one to hydradb_inspect/);
	assert.match(text, /cite them in brackets \(\[1\], \[R1\], \[P1\]\) when you use what they mark/);
	// Nothing of the v2 rendering or the retired prompt layout: no per-chunk
	// headers, no invented titles, no `=== ... ===` sections.
	assert.doesNotMatch(text, /^Chunk \d+ {2}\[id:/m);
	assert.doesNotMatch(text, /^Source: /m);
	assert.doesNotMatch(text, /^=== /m);

	const structured = result.structuredContent as {
		layout: string;
		chunks: { context_id: string; chunk_id?: string; score?: number; content: string; enrichment?: string; enrichment_kind?: string }[];
		graph: { origin?: string; triplets?: unknown[]; path_summary: string }[];
		forceful_relations: { via: { from: string; to: string }; chunk: { context_id: string; score?: number; enrichment?: string; enrichment_kind?: string } }[];
		sources: Record<string, unknown>[];
	};
	assert.equal(structured.layout, "unified");
	assert.deepEqual(structured.chunks.map((c) => c.context_id), ["refund-policy", "chat-2026-07-29"]);
	assert.equal(structured.chunks[0]!.chunk_id, "ck_policy_3");
	assert.equal(structured.chunks[0]!.score, 0.91);
	assert.equal(structured.chunks[0]!.content, "Refunds are processed within 30 days of purchase by the Finance Department.");
	assert.equal(structured.chunks[0]!.enrichment, "Refund window is 30 days; Finance owns refund processing.");
	assert.equal(structured.chunks[0]!.enrichment_kind, "business_knowledge");
	assert.equal(structured.chunks[1]!.enrichment, "User prefers short answers about refunds.");
	assert.equal(structured.chunks[1]!.enrichment_kind, "user_preference");
	assert.deepEqual(structured.chunks[0]!.temporal, UNIFIED_QUERY_FIXTURE.chunks[0]!.temporal);
	assert.equal("temporal" in structured.chunks[1]!, false, "no temporal[] is invented");
	assert.deepEqual(structured.graph, UNIFIED_QUERY_FIXTURE.graph, "every graph path whole, triplets included");
	assert.deepEqual(structured.forceful_relations[0]!.via, { from: "refund-policy", to: "refund-faq" });
	assert.equal(structured.forceful_relations[0]!.chunk.context_id, "refund-faq");
	assert.equal(structured.forceful_relations[0]!.chunk.score, 0);
	assert.equal("enrichment" in structured.forceful_relations[0]!.chunk, false);
	assert.equal("enrichment_kind" in structured.forceful_relations[0]!.chunk, false);
	assert.equal("relations" in structured, false, "the pre-rename key is not emitted");
	// sources[] is built from context_id and carries no title: the body has
	// none, and none is invented.
	assert.deepEqual(structured.sources, [
		{ id: "refund-policy" },
		{ id: "chat-2026-07-29" },
		{ id: "refund-faq" },
	]);

	await client.close();
});

// A unified answer is held to the same 40,000-character budget as a split one
// (PRO-2187; it used to go out whole). This prompt has no body the MCP can find
// in it — every line is server structure — so only the last-resort cut applies:
// the text stops at the budget with a note, and the structured copy is bounded
// on its own (graph triplets dropped, long bodies shortened, each flagged). Ids,
// scores and temporal facts survive. A prompt that fits is covered by the
// "whole" tests: it is still returned byte for byte.
test("hydradb_query on a unified database holds an over-budget answer to the query budget, whatever detail says", async () => {
	const body = `${"Refunds are processed by Finance. ".repeat(1_500)}END-OF-BODY`;
	const enrichment = `${"Finance owns refund processing. ".repeat(500)}END-OF-ENRICHMENT`;
	const lines = Array.from({ length: 3_000 }, (_, i) => `- **Id:** ctx-${i} · a line of the server-built prompt`);
	const prompt = `# Query results\n\n${lines.join("\n")}\n\nEND-OF-PROMPT`;
	assert.ok(prompt.length > 100_000, "the prompt is well over the split query budget");

	const temporal = [{ content: "effective_from June 2026", start_date: "2026-06-01", end_date: null }];

	const answer = {
		chunks: [{ context_id: "long", chunk_id: "ck_1", score: 0.5, content: body, enrichment, enrichment_kind: "business_knowledge", temporal }],
		graph: UNIFIED_QUERY_FIXTURE.graph,
		forceful_relations: [{ via: { from: "long", to: "long-2" }, chunk: { context_id: "long-2", content: body, enrichment } }],
		llm_prompt: prompt,
	};

	for (const args of [{ query: "q" }, { query: "q", detail: "compact" }, { query: "q", detail: "full" }]) {
		const { hydra } = unifiedHydra({ "/query": answer });
		const client = await connect(hydra);
		const result = await client.callTool({ name: "hydradb_query", arguments: { ...args, structured: true } });

		// SAFETY: a tool result's content is the text-block array this server always returns.
		const blocks = result.content as { text: string }[];
		assert.notEqual(result.isError, true, blocks[0]?.text);

		const text = blocks[0]!.text;
		assert.ok(text.length <= 40_000, `text held to the budget (${JSON.stringify(args)}): ${text.length}`);
		assert.ok(text.startsWith("Found 1"), "the header is kept");
		assert.match(text, /Answer cut at \d+ characters to fit the response budget/);

		// SAFETY: the unified path returns unifiedStructuredContent, whose shape this narrows.
		const structured = result.structuredContent as {
			shortened?: boolean;
			chunks: { context_id: string; score?: number; content: string; content_truncated?: boolean; temporal?: unknown }[];
			forceful_relations: { chunk: { context_id: string; content: string } }[];
		};

		assert.equal(structured.shortened, true);
		assert.ok(JSON.stringify(structured).length <= 40_000, "the structured copy has its own bound");
		assert.equal(structured.chunks[0]!.context_id, "long");
		assert.equal(structured.chunks[0]!.score, 0.5);
		assert.deepEqual(structured.chunks[0]!.temporal, temporal);
		assert.equal(structured.chunks[0]!.content_truncated, true);
		assert.equal(structured.forceful_relations[0]!.chunk.context_id, "long-2");

		await client.close();
	}
});

test("hydradb_query on a unified database reports an empty four-key answer as no results", async () => {
	const { hydra } = unifiedHydra({ "/query": { chunks: [], graph: [], forceful_relations: [], llm_prompt: "" } });
	const client = await connect(hydra);
	const result = await client.callTool({ name: "hydradb_query", arguments: { query: "nothing" } });
	assert.equal((result.content as { text: string }[])[0]!.text.split("\n\nScope notice:")[0], "No relevant context items found in Hydra DB.");
	await client.close();
});

// The raw transport unwraps the envelope before `call` can read meta off it,
// so the request id has to be captured inside the transport and rendered by
// the unified path exactly like the v2 one — otherwise hydradb_feedback has
// nothing to attach to after a unified query.
test("hydradb_query on a unified database surfaces the request id for hydradb_feedback", async () => {
	const { hydra } = unifiedHydra({ "/query": UNIFIED_QUERY_FIXTURE }, "req_u_1");
	const client = await connect(hydra);

	const result = await client.callTool({ name: "hydradb_query", arguments: { query: "refund policy" } });
	assert.notEqual(result.isError, true, (result.content as { text: string }[])[0]?.text);

	const text = (result.content as { text: string }[])[0]!.text;
	assert.match(text, /Was this useful\? Report it with hydradb_feedback using request_id: req_u_1/);
	assert.equal((result.structuredContent as { request_id?: string }).request_id, "req_u_1");
	await client.close();
});

test("hydradb_query on a unified database surfaces the request id on an empty answer too", async () => {
	const { hydra } = unifiedHydra({ "/query": { chunks: [], graph: [], forceful_relations: [], llm_prompt: "" } }, "req_u_2");
	const client = await connect(hydra);

	const result = await client.callTool({ name: "hydradb_query", arguments: { query: "nothing" } });
	const text = (result.content as { text: string }[])[0]!.text;
	assert.match(text, /No relevant context items found in Hydra DB\./);
	assert.match(text, /request_id: req_u_2/);
	assert.equal((result.structuredContent as { request_id?: string }).request_id, "req_u_2");
	await client.close();
});

// The exact JSON `hydradb_ingest` sends to `/context/ingest` on a unified
// database: list key `context`, the contract's item names, `forceful_relations`
// with the ids under `ids`, `instructions` in place of the old
// `custom_instructions`, and none of the removed names. The 202's
// `results[].source_id` is the context id and comes back as the reported id.
test("hydradb_ingest on a unified database sends the contract body and reports the context id", async () => {
	const { hydra, calls } = unifiedHydra({ "/context/ingest": UNIFIED_INGEST_202 });
	const client = await connect(hydra);

	const result = await client.callTool({
		name: "hydradb_ingest",
		arguments: {
			text: "Refund policy: 30-day window.",
			title: "Refund policy",
			source_id: "policy-1",
			instructions: "steer it",
			happened_at: "2026-07-29",
			attributes: { team: "support" },
			custom_attributes: { source_app: "wiki" },
			context_category: "business_knowledge",
			forceful_relations: ["chat-w1"],
			acl: ["user_email:a@x.com", "domain:acme.com"],
		},
	});
	assert.notEqual(result.isError, true, (result.content as { text: string }[])[0]?.text);

	const sent = calls.find((c) => c.path === "/context/ingest");
	assert.ok(sent, "the ingest must go over the raw transport");
	assert.equal(sent.method, "POST");
	assert.deepEqual(sent.body, {
		database: "db_u",
		collection: "c1",
		upsert: true,
		context: [
			{
				context_id: "policy-1",
				title: "Refund policy",
				text: "Refund policy: 30-day window.",
				enrich: true,
				instructions: "steer it",
				happened_at: "2026-07-29",
				attributes: { team: "support" },
				custom_attributes: { source_app: "wiki" },
				context_category: "business_knowledge",
				forceful_relations: { context_ids: ["chat-w1"] },
				acl: ["user_email:a@x.com", "domain:acme.com"],
			},
		],
	});
	const raw = JSON.stringify(sent.body);
	for (const key of ["items", "contexts", "type", "relations", "custom_instructions", "observation_date", "metadata", "additional_metadata", "infer", "source_id", "name", "is_markdown", "ids"]) {
		assert.equal(raw.includes(`"${key}"`), false, `${key} must not be sent on a unified ingest`);
	}

	const text = (result.content as { text: string }[])[0]!.text;
	assert.match(text, /Saved to Hydra DB \(id: policy-1\) \(1 success, 0 failed\)/);
	assert.equal((result.structuredContent as { id?: string }).id, "policy-1");

	await client.close();
});

// The conversation shape takes the contract's names too, and the host's
// default extraction guidance rides as `instructions` when the caller gave
// none.
test("hydradb_ingest turns on a unified database send a conversation with the contract's names", async () => {
	const { hydra, calls } = unifiedHydra({ "/context/ingest": UNIFIED_INGEST_202 });
	const client = await connect(hydra);

	await client.callTool({
		name: "hydradb_ingest",
		arguments: {
			turns: [{ user: "let's go with Postgres", assistant: "Agreed." }],
			source_id: "chat-1",
			user_name: "Ada",
			attributes: { project: "hydradb" },
			happened_at: "2026-07-29",
			context_category: "decision_trace",
			forceful_relations: ["policy-1"],
		},
	});

	const item = (calls.find((c) => c.path === "/context/ingest")!.body as { context: Record<string, unknown>[] }).context[0]!;
	assert.deepEqual(item.conversation, [
		{ role: "user", content: "let's go with Postgres" },
		{ role: "assistant", content: "Agreed." },
	]);
	assert.equal(item.context_id, "chat-1");
	assert.equal(item.enrich, true);
	assert.equal(typeof item.instructions, "string", "the host default rides as instructions");
	assert.equal("custom_instructions" in item, false);
	assert.deepEqual(item.attributes, { project: "hydradb" });
	assert.equal(item.happened_at, "2026-07-29");
	assert.equal(item.context_category, "decision_trace");
	assert.deepEqual(item.forceful_relations, { context_ids: ["policy-1"] });
	assert.equal(item.user_name, "Ada", "the speaker is the item's user_name");

	await client.close();
});

// The older spellings fold onto the canonical ones before either ingest
// branch runs, so a conversation given `metadata`/`observation_date` must
// carry them exactly as `text` does — the turns path used to forward only
// `a.attributes`/`a.happened_at` verbatim and drop the aliases in silence.
test("hydradb_ingest turns folds metadata/observation_date onto the contract's names", async () => {
	const unified = unifiedHydra({ "/context/ingest": UNIFIED_INGEST_202 });
	const unifiedClient = await connect(unified.hydra);
	await unifiedClient.callTool({
		name: "hydradb_ingest",
		arguments: {
			turns: [{ user: "hi", assistant: "hello" }],
			source_id: "chat-1",
			metadata: { project: "hydradb" },
			observation_date: "2026-07-29",
		},
	});
	const unifiedItem = (
		unified.calls.find((c) => c.path === "/context/ingest")!.body as {
			context: Record<string, unknown>[];
		}
	).context[0]!;
	assert.deepEqual(unifiedItem.attributes, { project: "hydradb" });
	assert.equal(unifiedItem.happened_at, "2026-07-29");
	await unifiedClient.close();

	const split = mockHydra();
	const splitClient = await connect(split.hydra);
	await splitClient.callTool({
		name: "hydradb_ingest",
		arguments: {
			turns: [{ user: "hi", assistant: "hello" }],
			source_id: "chat-1",
			metadata: { project: "hydradb" },
			observation_date: "2026-07-29",
		},
	});
	const splitItem = (
		JSON.parse(
			String(split.calls.find((c) => c.method === "ingest")!.args.memories),
		) as Record<string, unknown>[]
	)[0]!;
	assert.deepEqual(splitItem.metadata, { project: "hydradb" });
	assert.equal(splitItem.observation_date, "2026-07-29");
	await splitClient.close();
});

// On a SPLIT database the preferred names fold onto the memory item's own
// fields, and the unified-only ones are refused by name rather than dropped.
test("hydradb_ingest on a split database folds attributes/happened_at and refuses the unified-only fields", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	const ok = await client.callTool({
		name: "hydradb_ingest",
		arguments: { text: "a note", attributes: { project: "hydradb" }, happened_at: "2026-07-29", custom_attributes: { source_app: "wiki" } },
	});
	assert.notEqual(ok.isError, true, (ok.content as { text: string }[])[0]?.text);
	const ingest = calls.find((c) => c.method === "ingest");
	assert.ok(ingest);
	assert.equal(ingest.args.type, "memory", "the split body is the split body");
	const item = (JSON.parse(String(ingest.args.memories)) as Record<string, unknown>[])[0]!;
	assert.deepEqual(item.metadata, { project: "hydradb" }, "attributes is metadata on a split memory item");
	assert.equal(item.observation_date, "2026-07-29", "happened_at is observation_date on a split memory item");
	assert.deepEqual(item.additional_metadata, { source_app: "wiki" });
	assert.equal("attributes" in item, false);
	assert.equal("happened_at" in item, false);

	for (const extra of [
		{ context_category: "user_preference" },
		{ forceful_relations: ["x"] },
	]) {
		const refused = await client.callTool({ name: "hydradb_ingest", arguments: { text: "a note", ...extra } });
		assert.equal(refused.isError, true, `${Object.keys(extra)[0]} must be refused on a split database`);
		assert.match((refused.content as { text: string }[])[0]!.text, /unified database only/);
	}
	assert.equal(calls.filter((c) => c.method === "ingest").length, 1, "a refused write never reaches the wire");

	await client.close();
});

test("hydradb_ingest refuses a contradiction between a field and its older name", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);

	const attrs = await client.callTool({
		name: "hydradb_ingest",
		arguments: { text: "a note", attributes: { a: 1 }, metadata: { a: 2 } },
	});
	assert.equal(attrs.isError, true);
	assert.match((attrs.content as { text: string }[])[0]!.text, /different values for `attributes` and its older name `metadata`/);

	const dates = await client.callTool({
		name: "hydradb_ingest",
		arguments: { text: "a note", happened_at: "2026-07-29", observation_date: "2026-07-30" },
	});
	assert.equal(dates.isError, undefined);
	const dated = calls.find((call) => call.method === "ingest");
	assert.equal(JSON.parse(String(dated?.args.memories))[0].observation_date, "2026-07-29");

	// The same value under both names, in either key order, is not a contradiction.
	const agree = await client.callTool({
		name: "hydradb_ingest",
		arguments: { text: "a note", attributes: { a: 1, b: 2 }, metadata: { b: 2, a: 1 } },
	});
	assert.notEqual(agree.isError, true);
	assert.equal(calls.filter((c) => c.method === "ingest").length, 2);

	await client.close();
});

test("hydradb_query carries follow_forceful_relations on a split database rather than dropping it", async () => {
	const { hydra, calls } = mockHydra();
	const client = await connect(hydra);
	const result = await client.callTool({
		name: "hydradb_query",
		arguments: { query: "q", follow_forceful_relations: false },
	});
	assert.equal(result.isError, undefined);
	assert.equal(calls.find((c) => c.method === "query-fetch")?.args.query_explicit_relations, false);
	assert.equal(calls.filter((c) => c.method === "query").length, 0);
	await client.close();
});
