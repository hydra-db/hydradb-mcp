import assert from "node:assert/strict";
import { test } from "node:test";

import { type HydraDB as Sdk, type HydraDBClient, HydraDBError } from "@hydradb/sdk";
import { z } from "zod";

import {
	DEFAULT_MAX_RETRIES,
	DEFAULT_TIMEOUT_SECONDS,
	HydraDB,
	HydraWrapperError,
	isUnifiedQueryResult,
	translateError,
	unwrap,
} from "../src/hydra/index.js";
import type { IngestGraph } from "../src/hydra/index.js";
import { mcpUser } from "../src/hydra/transport.js";
import { SERVER_VERSION } from "../src/version.js";
import { UNIFIED_INGEST_202, UNIFIED_QUERY_FIXTURE } from "./unified-fixture.js";

test("unwrap returns .data for an envelope and passes through bare payloads", () => {
	assert.deepEqual(unwrap({ data: { a: 1 }, success: true, meta: {} }), { a: 1 });
	// A bare payload that itself has `success` but no top-level `data`.
	assert.deepEqual(unwrap({ success: true, content: "x" }), {
		success: true,
		content: "x",
	});
	assert.equal(unwrap(null), null);
});

test("translateError reproduces the v1 error template for SDK errors", () => {
	const err = new HydraDBError({ statusCode: 404, body: { code: "NOT_FOUND" } });
	const translated = translateError("/query", err);
	assert.ok(translated instanceof HydraWrapperError);
	assert.equal(translated.message, `Hydra DB /query → 404: ${JSON.stringify({ code: "NOT_FOUND" })}`);
	assert.equal(translated.status, 404);
	assert.equal(translated.path, "/query");
});

test("translateError handles non-SDK failures without a status", () => {
	const translated = translateError("/context/ingest", new Error("socket hang up"));
	assert.equal(translated.message, "Hydra DB /context/ingest → ERR: socket hang up");
});

test("wrapper catches SDK errors and rethrows the byte-identical message", async () => {
	const failingSdk = {
		query() {
			return Promise.reject(
				new HydraDBError({ statusCode: 500, body: "boom" }),
			);
		},
	} as unknown as HydraDBClient;

	const hydra = new HydraDB(
		{ token: "t", database: "db_test", collection: "col_test", maxRetries: 0 },
		failingSdk,
	);

	await assert.rejects(
		() => hydra.context.query({ query: "hi", kind: "memory" }),
		(e: unknown) => {
			assert.ok(e instanceof HydraWrapperError);
			assert.equal(e.message, "Hydra DB /query → 500: boom");
			return true;
		},
	);
});

test("wrapper unwraps the envelope and returns .data", async () => {
	const okSdk = {
		context: {
			list() {
				return Promise.resolve({
					data: { inner: { sources: [{ id: "s1" }], total: 1 } },
					success: true,
					meta: {},
				});
			},
		},
	} as unknown as HydraDBClient;

	const hydra = new HydraDB(
		{ token: "t", database: "db_test", collection: "col_test" },
		okSdk,
	);
	const data = await hydra.context.list({ kind: "knowledge" });
	assert.deepEqual(data, { inner: { sources: [{ id: "s1" }], total: 1 } });
});

// The knowledge branch builds a multipart document and can carry only the body
// and its filename. Every memory-item field it was handed used to be discarded
// in silence — a caller setting infer:true on a knowledge write was answered
// "success: 1, failed: 0" as though the instruction had been honoured.
function ingestSdk(): { sdk: HydraDBClient; calls: unknown[] } {
	const calls: unknown[] = [];
	const sdk = {
		fetch: async (_path: string, init: RequestInit) => {
			assert.ok(init.body instanceof FormData);
			const request = Object.fromEntries(init.body.entries());
			calls.push({ ...request, appKnowledge: request.app_knowledge });
			return Response.json({ data: { success: true, success_count: 1, failed_count: 0 }, success: true });
		},
		context: {
			ingest(request: unknown) {
				calls.push(request);
				return Promise.resolve({ data: { success: true, successCount: 1, failedCount: 0 }, success: true });
			},
		},
	} as unknown as HydraDBClient;
	return { sdk, calls };
}

test("knowledge ingest rejects memory-only params instead of dropping them", async () => {
	for (const [name, extra] of [
		["pairs", { pairs: [{ user: "hi", assistant: "hello" }] }],
		["customInstructions", { customInstructions: "focus on X" }],
		["userName", { userName: "Ada" }],
	] as const) {
		const { sdk } = ingestSdk();
		const hydra = new HydraDB({ token: "t", database: "db_test" }, sdk);
		await assert.rejects(
			() => hydra.context.ingest({ kind: "knowledge", text: "body", ...extra }),
			(err: unknown) => {
				assert.ok(err instanceof Error);
				assert.match(err.message, new RegExp(name));
				assert.match(err.message, /memory ingestion only/);
				return true;
			},
			`knowledge ingest should reject ${name} rather than silently drop it`,
		);
	}
});

test("knowledge ingest still accepts the params it can carry", async () => {
	const { sdk, calls } = ingestSdk();
	const hydra = new HydraDB({ token: "t", database: "db_test" }, sdk);

	await hydra.context.ingest({
		kind: "knowledge",
		text: "quarterly report body",
		title: "Q3",
		filename: "q3.md",
	});

	assert.equal(calls.length, 1, "knowledge ingest should still reach the SDK");
});

// The upload's filename is what the API stores as the title.
test("a knowledge title ending in a full stop is uploaded as title.md, not title..md", async () => {
	const { sdk, calls } = ingestSdk();
	const hydra = new HydraDB({ token: "t", database: "db_test" }, sdk);

	for (const title of ["The ledger runbook covers regional failover.", "Ledger ownership", "Plan.md"]) {
		await hydra.context.ingest({ kind: "knowledge", text: "body", title });
	}

	const filenames = calls.map((call) => z.object({ documents: z.array(z.object({ filename: z.string() })) }).parse(call).documents[0]?.filename);

	assert.deepEqual(filenames, ["The ledger runbook covers regional failover.md", "Ledger ownership.md", "Plan.md"]);
});

test("knowledge ingest serializes every supported per-document field", async () => {
	const { sdk, calls } = ingestSdk();
	const hydra = new HydraDB({ token: "t", database: "db_test" }, sdk);

	await hydra.context.ingest({
		kind: "knowledge",
		text: "quarterly report body",
		title: "Q3",
		sourceId: "report-q3",
		metadata: { department: "finance" },
		additionalMetadata: { author: "Ada" },
		relations: { ids: ["budget-2026"], properties: { type: "supports" } },
		infer: false,
		evidenceKind: "record",
		evidenceSubject: "team:finance",
	});

	const request = z.object({ documentMetadata: z.string() }).parse(calls[0]);

	assert.deepEqual(JSON.parse(request.documentMetadata), [{
		id: "report-q3",
		metadata: { department: "finance" },
		additional_metadata: { author: "Ada" },
		relations: { ids: ["budget-2026"], properties: { type: "supports" } },
		infer: false,
		evidence_kind: "record",
		evidence_subject: "team:finance",
	}]);
});

test("memory ingest sends caller instructions, additional metadata, and graph", async () => {
	const { sdk, calls } = ingestSdk();
	const hydra = new HydraDB({ token: "t", database: "db_test" }, sdk);

	await hydra.context.ingest({
		kind: "memory",
		text: "Deploy on Friday",
		sourceId: "memory-1",
		customInstructions: "Extract only deadline dates",
		additionalMetadata: { team: "infra" },
		graph: {
			entities: { alice: { name: "Alice", type: "Person" } },
			relations: [],
		},
	});

	const request = z.object({ memories: z.string(), graphPayload: z.string() }).parse(calls[0]);
	const memories = JSON.parse(request.memories);

	assert.deepEqual(memories, [{
		text: "Deploy on Friday",
		source_id: "memory-1",
		infer: true,
		is_markdown: false,
		custom_instructions: "Extract only deadline dates",
		additional_metadata: { team: "infra" },
	}]);
	assert.deepEqual(JSON.parse(request.graphPayload), {
		"memory-1": {
			entities: { alice: { name: "Alice", type: "Person" } },
			relations: [],
		},
	});
});

test("memory ingest preserves a graph keyed by the __proto__ source id", async () => {
	const { sdk, calls } = ingestSdk();
	const hydra = new HydraDB({ token: "t", database: "db_test" }, sdk);

	await hydra.context.ingest({
		kind: "memory",
		text: "special id",
		sourceId: "__proto__",
		graph: {
			entities: { thing: { name: "Thing", type: "Object" } },
			relations: [],
		},
	});

	const request = z.object({ graphPayload: z.string() }).parse(calls[0]);
	// SAFETY: graphPayload is JSON encoded by ContextResource from IngestGraph values.
	const graphPayload = JSON.parse(request.graphPayload) as { "__proto__"?: IngestGraph };

	assert.deepEqual(Object.keys(graphPayload), ["__proto__"]);
});

test("memory ingest rejects knowledge-only provenance fields", async () => {
	for (const item of [
		{ text: "claim", relations: { ids: ["source-1"] } },
		{ pairs: [{ user: "claim", assistant: "noted" }], evidenceKind: "third_party" },
		{ text: "claim", evidenceSubject: "invoice-1" },
	] as const) {
		const { sdk, calls } = ingestSdk();
		const hydra = new HydraDB({ token: "t", database: "db_test" }, sdk);

		await assert.rejects(
			hydra.context.ingest({ kind: "memory", ...item }),
			/Memory ingestion does not support/,
		);
		assert.equal(calls.length, 0);
	}
});

test("memory ingest batches items into one SDK request", async () => {
	const { sdk, calls } = ingestSdk();
	const hydra = new HydraDB({ token: "t", database: "db_test" }, sdk);

	await hydra.context.ingest({
		kind: "memory",
		items: [
			{ text: "one", sourceId: "m1" },
			{ pairs: [{ user: "two", assistant: "reply" }], sourceId: "m2" },
			{ text: "three", sourceId: "m3" },
		],
	});

	assert.equal(calls.length, 1);
	const request = z.object({ memories: z.string() }).parse(calls[0]);
	const memories = z.array(z.object({ source_id: z.string() })).parse(JSON.parse(request.memories));

	assert.deepEqual(memories.map((item) => item.source_id), ["m1", "m2", "m3"]);
});

test("caller instructions with infer false are rejected", async () => {
	const { sdk, calls } = ingestSdk();
	const hydra = new HydraDB({ token: "t", database: "db_test" }, sdk);

	await assert.rejects(
		() => hydra.context.ingest({
			kind: "memory",
			text: "note",
			infer: false,
			customInstructions: "Extract dates",
		}),
		/customInstructions.*infer is false/i,
	);
	assert.equal(calls.length, 0);
});

test("app knowledge reaches the SDK with its ACL and normalized fields", async () => {
	const { sdk, calls } = ingestSdk();
	const hydra = new HydraDB({ token: "t", database: "db_test" }, sdk);

	await hydra.context.ingest({
		kind: "knowledge",
		appKnowledge: [{
			id: "slack-C1-1",
			title: "Comp bands",
			kind: "message",
			provider: "slack",
			external_id: "1.1",
			fields: { body: "Q3 bands" },
			acl: ["grace@acme.com", "group:slack:C1"],
		}],
	});

	const request = z.object({
		type: z.literal("knowledge"),
		appKnowledge: z.string(),
		documents: z.undefined().optional(),
	}).parse(calls[0]);

	const items = z.array(z.object({
		id: z.string(),
		kind: z.literal("message"),
		fields: z.object({ kind: z.literal("message"), body: z.string() }),
		acl: z.array(z.string()),
	})).parse(JSON.parse(request.appKnowledge));

	assert.deepEqual(items[0]?.acl, ["grace@acme.com", "group:slack:C1"]);
	assert.equal(items[0]?.fields.kind, "message");
});

test("app knowledge rejects a fields.kind mismatch before the SDK call", async () => {
	const { sdk, calls } = ingestSdk();
	const hydra = new HydraDB({ token: "t", database: "db_test" }, sdk);

	await assert.rejects(
		() => hydra.context.ingest({
			kind: "knowledge",
			appKnowledge: [{ kind: "ticket", fields: { kind: "message", title: "AUTH-1" } }],
		}),
		/fields\.kind.*ticket/i,
	);
	assert.equal(calls.length, 0);
});

test("app knowledge sends an empty id when the caller omits it", async () => {
	const { sdk, calls } = ingestSdk();
	const hydra = new HydraDB({ token: "t", database: "db_test" }, sdk);

	await hydra.context.ingest({
		kind: "knowledge",
		appKnowledge: [{ kind: "ticket", fields: { title: "AUTH-1" } }],
	});

	const request = z.object({ appKnowledge: z.string() }).parse(calls[0]);
	const items = z.array(z.object({ id: z.string() })).parse(JSON.parse(request.appKnowledge));

	assert.equal(items[0]?.id, "");
});

test("memory ingest is unaffected by the knowledge guard", async () => {
	const { sdk, calls } = ingestSdk();
	const hydra = new HydraDB({ token: "t", database: "db_test" }, sdk);

	await hydra.context.ingest({
		kind: "memory",
		text: "a note",
		sourceId: "s1",
		infer: true,
		userName: "Ada",
		customInstructions: "focus on X",
	});

	assert.equal(calls.length, 1);
});

// The error body is model-visible by design and was stringified whole with no
// limit. HydraDB's own error path is clean, but this string also carries
// whatever a CDN, WAF or corporate proxy returns.
test("error bodies are capped so a gateway page cannot flood the context", () => {
	const html = `<html><head><title>502 Bad Gateway</title></head><body>${"padding ".repeat(5000)}</body></html>`;
	const translated = translateError("/query", new HydraDBError({ statusCode: 502, body: html }));

	assert.ok(
		translated.message.length < 700,
		`expected a bounded message, got ${translated.message.length} chars`,
	);
	assert.match(translated.message, /truncated, \d+ chars/);
	// Markup is stripped first so the budget is spent on readable text.
	assert.match(translated.message, /502 Bad Gateway/);
	assert.doesNotMatch(translated.message, /<html>/);
});

test("credential-shaped substrings are scrubbed from error bodies", () => {
	for (const [body, forbidden] of [
		["upstream rejected: Authorization: Bearer sk-live-abcdef1234567890", "sk-live"],
		['{"api_key":"hdb_abcdefghijklmnopqrstuvwx"}', "hdb_abcdefghijklmnopqrstuvwx"],
		['{"token":"eyJhbGciOiJIUzI1NiJ9"}', "eyJhbGciOiJIUzI1NiJ9"],
	] as const) {
		const translated = translateError(
			"/query",
			new HydraDBError({ statusCode: 500, body }),
		);
		assert.doesNotMatch(
			translated.message,
			new RegExp(forbidden.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
			`credential material must not survive: ${body}`,
		);
		assert.match(translated.message, /redacted/);
	}
});

// The common case: the v2 envelope. Rendering only code/message/request_id is
// both shorter and more useful than the stringified object it replaces — the
// request id is what a user needs to file a ticket, and it was buried before.
test("v2 envelope errors render code, message and request id", () => {
	const translated = translateError(
		"/context/ingest",
		new HydraDBError({
			statusCode: 400,
			body: {
				success: false,
				data: null,
				error: { code: "INVALID_ARGUMENT", message: "text must not be empty" },
				meta: { request_id: "req_abc123", api_version: "2", latency_ms: 12 },
			},
		}),
	);

	assert.equal(
		translated.message,
		"Hydra DB /context/ingest → 400: INVALID_ARGUMENT: text must not be empty (request_id: req_abc123)",
	);
	assert.doesNotMatch(translated.message, /latency_ms/, "envelope noise should be dropped");
});

test("non-envelope bodies still round-trip readably", () => {
	const translated = translateError(
		"/query",
		new HydraDBError({ statusCode: 404, body: { code: "NOT_FOUND" } }),
	);
	assert.equal(translated.message, `Hydra DB /query → 404: ${JSON.stringify({ code: "NOT_FOUND" })}`);
});

// The timeout used to apply to each attempt, so 30s x 3 attempts ran past the
// 60s an MCP host waits: the host gave up with no HydraDB diagnostic while this
// process kept working. It is now one deadline for the whole call.
test("the default whole-call deadline ends before a 60s host timeout", () => {
	assert.ok(
		Number.isInteger(DEFAULT_TIMEOUT_SECONDS) && DEFAULT_TIMEOUT_SECONDS > 0,
		"a timeout must actually be set; undefined means no deadline at all",
	);
	assert.ok(DEFAULT_TIMEOUT_SECONDS < 60, "retries included, the call must end inside 60s");
	assert.ok(DEFAULT_MAX_RETRIES >= 1, "transient failures still get a retry");
	assert.equal(new HydraDB({ token: "t", database: "db" }).deadlineMs, DEFAULT_TIMEOUT_SECONDS * 1000);
});

// A cancelled tool call must cancel the HTTP request. Without this the caller
// has given up and the process keeps working — and keeps retrying — for it.
test("an abort signal reaches the SDK as abortSignal", async () => {
	let seen: AbortSignal | undefined;
	const sdk = {
		query(_request: Sdk.SearchQueryRequest, requestOptions: { abortSignal: AbortSignal }) {
			seen = requestOptions.abortSignal;

			return new Promise((_resolve, reject) => {
				seen?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			});
		},
	} as unknown as HydraDBClient;

	const hydra = new HydraDB({ token: "t", database: "db_test" }, sdk);
	const controller = new AbortController();
	const call = hydra.context.query({ query: "hi" }, { signal: controller.signal });

	// Each attempt gets the call's own signal, which also carries the deadline.
	controller.abort();
	await assert.rejects(call, /cancelled by the caller/);
	assert.equal(seen?.aborted, true);
});

// The SDK retried on its own: 5xx on a write, past the deadline, and not
// interruptible between attempts. The wrapper's loop now owns every retry.
test("every SDK call turns the SDK's own retries off", async () => {
	const seen: { abortSignal?: AbortSignal; maxRetries?: number }[] = [];

	const sdk = {
		query(_request: Sdk.SearchQueryRequest, requestOptions: { abortSignal?: AbortSignal; maxRetries?: number }) {
			seen.push(requestOptions);

			return Promise.resolve({ data: { chunks: [] }, success: true });
		},
	} as unknown as HydraDBClient;

	const hydra = new HydraDB({ token: "t", database: "db_test" }, sdk);

	await hydra.context.query({ query: "hi" });

	assert.equal(seen[0]?.maxRetries, 0);
	assert.ok(seen[0]?.abortSignal instanceof AbortSignal);
});

// `operator` is keyword syntax and the API takes it only alongside
// `query_by=text`. The wrapper forwarded the operator and never the retrieval
// method, so every call that set it came back
//   Hydra DB /query → 400: INVALID_INPUT: operator is only valid with query_by=text
function querySdk(): { sdk: HydraDBClient; calls: Record<string, unknown>[] } {
	const calls: Record<string, unknown>[] = [];
	const sdk = {
		query(request: Record<string, unknown>) {
			calls.push(request);
			return Promise.resolve({ data: { chunks: [] }, success: true });
		},
	} as unknown as HydraDBClient;
	return { sdk, calls };
}

test("an operator carries the text retrieval method the API requires", async () => {
	for (const operator of ["or", "and", "phrase"] as const) {
		const { sdk, calls } = querySdk();
		const hydra = new HydraDB({ token: "t", database: "db_test" }, sdk);

		await hydra.context.query({ query: "invoice OR receipt", operator });

		assert.equal(calls[0]?.operator, operator);
		assert.equal(calls[0]?.queryBy, "text", `operator ${operator} needs query_by=text`);
	}
});

test("a query without an operator leaves the retrieval method to the API", async () => {
	const { sdk, calls } = querySdk();
	const hydra = new HydraDB({ token: "t", database: "db_test" }, sdk);

	await hydra.context.query({ query: "how does auth work" });

	assert.equal(
		calls[0]?.queryBy,
		undefined,
		"hybrid is the API's default; stating it would claim a default this wrapper never chose",
	);
});

test("an explicit queryBy is forwarded and never overridden", async () => {
	const { sdk, calls } = querySdk();
	const hydra = new HydraDB({ token: "t", database: "db_test" }, sdk);

	await hydra.context.query({ query: "ECONNRESET", queryBy: "text", operator: "phrase" });
	await hydra.context.query({ query: "how does auth work", queryBy: "hybrid" });

	assert.equal(calls[0]?.queryBy, "text");
	assert.equal(calls[0]?.operator, "phrase");
	assert.equal(calls[1]?.queryBy, "hybrid");
	assert.equal(calls[1]?.operator, undefined);
});

test("operator with an explicit hybrid retrieval is rejected, not sent", async () => {
	const { sdk, calls } = querySdk();
	const hydra = new HydraDB({ token: "t", database: "db_test" }, sdk);

	await assert.rejects(
		() => hydra.context.query({ query: "invoice", operator: "and", queryBy: "hybrid" }),
		(err: unknown) => {
			assert.ok(err instanceof Error);
			assert.match(err.message, /operator "and"/);
			assert.match(err.message, /queryBy "text"/);
			return true;
		},
	);
	assert.equal(calls.length, 0, "a request that cannot succeed must not reach the wire");
});

test("title-filtered queries go through sdk.query and keep their request id", async () => {
	const calls: Record<string, unknown>[] = [];
	const sdk = {
		query(request: Record<string, unknown>) {
			calls.push(request);

			return Promise.resolve({ data: { chunks: [] }, success: true, meta: { requestId: "req-titles" } });
		},
	} as unknown as HydraDBClient;
	const hydra = new HydraDB({
		token: "t",
		database: "db_test",
		collection: "docs",
	}, sdk);

	let requestId: string | undefined;

	await hydra.context.query({
		query: "who owns this?",
		titles: ["Smith, John", "Q3 Roadmap.md"],
		ids: ["source-1"],
	}, { onMeta: (meta) => { requestId = meta.requestId; } });

	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0]?.titles, ["Smith, John", "Q3 Roadmap.md"]);
	assert.deepEqual(calls[0]?.ids, ["source-1"]);
	assert.equal(calls[0]?.database, "db_test");
	assert.equal(calls[0]?.collection, "docs");
	assert.equal(requestId, "req-titles");
});

test("an empty titles list is no filter, not a filter that matches nothing", async () => {
	const { sdk, calls } = querySdk();
	const hydra = new HydraDB({ token: "t", database: "db_test" }, sdk);

	await hydra.context.query({ query: "owner", titles: [] });

	assert.equal(calls[0]?.titles, undefined);
});

test("source-field list filters go through sdk.context.list", async () => {
	const listCalls: Record<string, unknown>[] = [];
	const sdk = {
		context: {
			list(request: Record<string, unknown>) {
				listCalls.push(request);

				return Promise.resolve({ data: { sources: [{ id: "s1" }], total: 1 }, success: true });
			},
		},
	} as unknown as HydraDBClient;
	const hydra = new HydraDB({
		token: "t",
		database: "db_test",
		collection: "docs",
	}, sdk);

	const data = await hydra.context.list({
		kind: "knowledge",
		sourceFields: { app_external_id: "123456", app_provider: "confluence" },
		connectorId: "connector-1",
	});

	assert.equal(listCalls.length, 1);
	assert.deepEqual(listCalls[0]?.filters, {
		sourceFields: { appExternalId: "123456", appProvider: "confluence" },
		additionalMetadata: { connector_id: "connector-1" },
	});
	assert.equal(listCalls[0]?.groupThreads, false);
	assert.equal(listCalls[0]?.type, "knowledge");
	assert.equal(listCalls[0]?.database, "db_test");
	assert.equal(listCalls[0]?.collection, "docs");
	assert.deepEqual(data, { sources: [{ id: "s1" }], total: 1 });
});

test("a source field the API does not define is rejected before any request", async (t) => {
	const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
	const hydra = new HydraDB({ token: "t", database: "db_test", maxRetries: 0 });

	await assert.rejects(
		() => hydra.context.list({ kind: "knowledge", sourceFields: { not_a_field: "x" } }),
		/\/context\/list → ERR/,
	);

	assert.equal(fetchMock.mock.callCount(), 0);
});

test("real SDK delete collection sends DELETE with the scope as query parameters", async (t) => {
	const calls: { method?: string; url: URL; headers: Headers }[] = [];
	t.mock.method(globalThis, "fetch", async (input: Request | string | URL, init?: RequestInit) => {
		calls.push({ method: init?.method, url: new URL(String(input)), headers: new Headers(init?.headers) });

		return new Response(JSON.stringify({
			success: true,
			data: { database: "db_test", collection: "old", status: "deletion_scheduled" },
		}), { status: 200 });
	});
	const hydra = new HydraDB({ token: "test-token", database: "db_test" });

	const res = await hydra.databases.deleteCollection({ collection: " old " });

	assert.equal(calls.length, 1);
	assert.equal(calls[0]?.method, "DELETE");
	assert.equal(calls[0]?.url.pathname, "/databases/collections");
	assert.equal(calls[0]?.url.searchParams.get("database"), "db_test");
	assert.equal(calls[0]?.url.searchParams.get("collection"), "old");
	assert.equal(calls[0]?.headers.get("authorization"), "Bearer test-token");
	assert.equal(res.status, "deletion_scheduled");
});

test("real SDK title and source lookups resolve default and custom endpoints with authentication", async (t) => {
	const calls: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
	t.mock.method(globalThis, "fetch", async (input: Request | string | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		calls.push({
			url: url.href,
			headers: new Headers(init?.headers),
			body: JSON.parse(String(init?.body)),
		});
		const data = url.pathname.endsWith("/query") ? { chunks: [] } : { sources: [], total: 0 };
		return new Response(JSON.stringify({ success: true, data }), { status: 200 });
	});

	for (const baseUrl of [undefined, "https://customer.example/api/"]) {
		// Do not inject a fake SDK: the real one resolves the base URL.
		const hydra = new HydraDB({ token: "test-token", database: "db_test", baseUrl });
		await hydra.context.list({
			kind: "knowledge",
			sourceFields: { app_external_id: "123456" },
		});
		await hydra.context.query({ query: "owner", titles: ["Roadmap"] });
	}

	assert.deepEqual(calls.map((call) => call.url), [
		"https://api.hydradb.com/context/list",
		"https://api.hydradb.com/query",
		"https://customer.example/api/context/list",
		"https://customer.example/api/query",
	]);
	for (const call of calls) {
		assert.equal(call.headers.get("authorization"), "Bearer test-token");
		assert.equal(call.headers.get("api-version"), "2");
		assert.equal(call.headers.get("content-type"), "application/json");
		assert.equal(call.body.database, "db_test");
	}
	assert.deepEqual(calls[0]?.body.filters, { source_fields: { app_external_id: "123456" } });
	assert.deepEqual(calls[1]?.body.titles, ["Roadmap"]);
});

test("real SDK source lookup forwards caller cancellation to fetch", async (t) => {
	let signal: AbortSignal | null | undefined;
	let started!: () => void;
	const didStart = new Promise<void>((resolve) => { started = resolve; });
	t.mock.method(globalThis, "fetch", async (_input: Request | string | URL, init?: RequestInit) => {
		signal = init?.signal;
		assert.ok(signal);
		return new Promise<Response>((_resolve, reject) => {
			signal?.addEventListener("abort", () => reject(new Error("lookup cancelled")), { once: true });
			started();
		});
	});
	const hydra = new HydraDB({
		token: "test-token", database: "db_test", maxRetries: 0, timeoutSeconds: 0.05,
	});
	const controller = new AbortController();
	const result = hydra.context.list({
		kind: "knowledge", sourceFields: { app_external_id: "123456" },
	}, { signal: controller.signal });
	await didStart;
	controller.abort();
	await assert.rejects(result, /cancelled by the caller/);
	assert.equal(signal?.aborted, true);
});

test("source lookup rejects invalid successful bodies instead of reporting an empty list", async (t) => {
	for (const body of [
		"<html><title>Login required</title></html>", "", "null", "[]", "{}",
		JSON.stringify({ success: true, data: {} }),
		JSON.stringify({ sources: null }),
		JSON.stringify({ sources: [null] }),
		JSON.stringify({ sources: [{}] }),
		JSON.stringify({ sources: [{ id: "" }] }),
		JSON.stringify({ sources: [{ source_id: " " }] }),
		JSON.stringify({ sources: [{ id: "", source_id: "s1" }] }),
		JSON.stringify({ success: false, sources: [] }),
		JSON.stringify({ success: false, data: { sources: [] } }),
		JSON.stringify({ success: true, data: { success: false, inner: { sources: [] } } }),
		JSON.stringify({ success: true, data: { inner: { success: false, sources: [] } } }),
	]) {
		const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response(body, { status: 200 }));
		const hydra = new HydraDB({ token: "t", database: "db_test", maxRetries: 0 });
		await assert.rejects(
			() => hydra.context.list({ kind: "knowledge", sourceFields: { app_external_id: "1" } }),
			// The SDK refuses a body that is not an object ("", null, []); the
			// wrapper refuses an object that is not a real list.
			/\/context\/list → (200: INVALID_LIST_RESPONSE: Invalid successful list response: expected a sources array|ERR: response: Expected object)/,
			body,
		);
		fetchMock.mock.restore();
	}
});

test("source lookup accepts bare, enveloped and historical inner list payloads", async (t) => {
	for (const payload of [
		{ sources: [], total: 0 },
		{ sources: [{ id: "s1", title: "Page" }], total: 1 },
		{ sources: [{ source_id: "s1", source_type: "app" }], total: 1 },
		{ inner: { sources: [], total: 0 } },
		{ inner: { sources: [{ source_id: "s1" }], total: 1 } },
	]) {
		for (const body of [payload, { success: true, data: payload }]) {
			const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify(body), { status: 200 }));
			const hydra = new HydraDB({ token: "t", database: "db_test", maxRetries: 0 });
			// Rows and their ids come back as sent: the SDK's parse must not drop or rename them.
			assert.deepEqual(
				await hydra.context.list({ kind: "knowledge", sourceFields: { app_external_id: "1" } }),
				payload,
			);
			fetchMock.mock.restore();
		}
	}
});

test("source lookup preserves HTTP errors before validating the list payload", async (t) => {
	for (const { body, status, message } of [
		{
			body: JSON.stringify({ error: { code: "FORBIDDEN", message: "Denied" }, meta: { request_id: "req-1" } }),
			status: 403, message: /403: FORBIDDEN: Denied \(request_id: req-1\)/,
		},
		{ body: "<html><title>Gateway unavailable</title></html>", status: 502, message: /502: Gateway unavailable/ },
	]) {
		const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response(body, {
			status,
			headers: body.startsWith("{") ? { "content-type": "application/json" } : {},
		}));

		const hydra = new HydraDB({ token: "t", database: "db_test", maxRetries: 0 });

		await assert.rejects(
			() => hydra.context.list({ kind: "knowledge", sourceFields: { app_external_id: "1" } }),
			message,
		);
		fetchMock.mock.restore();
	}
});

test("a list with no source fields stays on the SDK list path", async () => {
	let fetched = false;
	const sdk = {
		context: {
			list() {
				return Promise.resolve({ data: { sources: [], total: 0 }, success: true });
			},
		},
		fetch() {
			fetched = true;
			return Promise.resolve(new Response("{}", { status: 200 }));
		},
	} as unknown as HydraDBClient;
	const hydra = new HydraDB(
		{ token: "t", database: "db_test", collection: "docs" },
		sdk,
	);

	await hydra.context.list({ kind: "knowledge" });
	assert.equal(fetched, false, "a list goes through the generated method, not a raw fetch");
});

test("plain lists reject a successful HTML body instead of reporting no rows", async (t) => {
	const fetchMock = t.mock.method(globalThis, "fetch", async () =>
		new Response("<html><title>Login required</title></html>", { status: 200 }),
	);

	const hydra = new HydraDB({ token: "t", database: "db_test", maxRetries: 0 });

	for (const kind of ["knowledge", "memory"] as const) {
		await assert.rejects(
			() => hydra.context.list({ kind }),
			/Invalid successful list response/,
		);
	}

	assert.equal(fetchMock.mock.callCount(), 2);
});

test("plain lists still accept real empty responses", async (t) => {
	let kind: "knowledge" | "memory" = "knowledge";

	const fetchMock = t.mock.method(globalThis, "fetch", async () => {
		const data = kind === "memory" ? { user_memories: [], total: 0 } : { sources: [], total: 0 };

		return new Response(JSON.stringify({ success: true, data }), { status: 200 });
	});

	const hydra = new HydraDB({ token: "t", database: "db_test", maxRetries: 0 });

	assert.deepEqual(await hydra.context.list({ kind }), { sources: [], total: 0 });
	kind = "memory";

	assert.deepEqual(await hydra.context.list({ kind }), { userMemories: [], total: 0 });
	assert.equal(fetchMock.mock.callCount(), 2);
});

test("status and database listing reject successful non-JSON bodies", async (t) => {
	const fetchMock = t.mock.method(globalThis, "fetch", async () =>
		new Response("<html><title>Login required</title></html>", { status: 200 }),
	);

	const hydra = new HydraDB({ token: "t", database: "db_test", maxRetries: 0 });

	await assert.rejects(
		() => hydra.context.ingestionStatus({ ids: ["source-1"] }),
		/INVALID_STATUS_RESPONSE/,
	);

	await assert.rejects(
		() => hydra.databases.list(),
		/INVALID_DATABASES_RESPONSE/,
	);
	assert.equal(fetchMock.mock.callCount(), 2);
});

test("status rejects rows that are not objects with an id", async (t) => {
	const bodies = [
		{ statuses: [null] },
		{ statuses: ["source-1"] },
		{ statuses: [{ indexing_status: "completed" }] },
		{ statuses: [{ id: "", indexing_status: "completed" }] },
	];

	const fetchMock = t.mock.method(globalThis, "fetch", async () =>
		new Response(JSON.stringify({ success: true, data: bodies.shift() }), { status: 200 }),
	);

	const hydra = new HydraDB({ token: "t", database: "db_test", maxRetries: 0 });

	for (let i = 0; i < 4; i++) {
		await assert.rejects(
			() => hydra.context.ingestionStatus({ ids: ["source-1"] }),
			/INVALID_STATUS_RESPONSE/,
		);
	}

	assert.equal(fetchMock.mock.callCount(), 4);
});

test("status and database listing accept valid SDK-decoded arrays", async (t) => {
	const bodies = [
		{ statuses: [] },
		{ statuses: [{ id: "source-1", indexing_status: "completed", success: true }] },
		{ tenant_ids: [] },
		{ tenant_ids: ["db_one", "db_two"] },
	];

	const fetchMock = t.mock.method(globalThis, "fetch", async () =>
		new Response(JSON.stringify({ success: true, data: bodies.shift() }), { status: 200 }),
	);

	const hydra = new HydraDB({ token: "t", database: "db_test", maxRetries: 0 });

	assert.deepEqual(await hydra.context.ingestionStatus({ ids: ["source-1"] }), { statuses: [] });
	assert.deepEqual(await hydra.context.ingestionStatus({ ids: ["source-1"] }), {
		statuses: [{ id: "source-1", indexingStatus: "completed", success: true }],
	});
	assert.deepEqual(await hydra.databases.list(), { tenantIds: [] });
	assert.deepEqual(await hydra.databases.list(), { tenantIds: ["db_one", "db_two"] });
	assert.equal(fetchMock.mock.callCount(), 4);
});

test("synthetic validation errors preserve the SDK-decoded request id", async (t) => {
	const fetchMock = t.mock.method(globalThis, "fetch", async () =>
		new Response(
			JSON.stringify({
				success: true,
				data: {},
				meta: { request_id: "req-invalid-shape" },
			}),
			{ status: 200 },
		),
	);

	const hydra = new HydraDB({ token: "t", database: "db_test", maxRetries: 0 });

	for (const invoke of [
		() => hydra.context.ingestionStatus({ ids: ["source-1"] }),
		() => hydra.databases.list(),
	]) {
		await assert.rejects(invoke, /request_id: req-invalid-shape/);
	}

	assert.equal(fetchMock.mock.callCount(), 2);
});

// --- Database confinement ---

import { assertDatabaseAllowed, ScopeNotAllowedError } from "../src/hydra/index.js";

test("assertDatabaseAllowed: undefined allows anything, a list allows only its members", () => {
	assert.doesNotThrow(() => assertDatabaseAllowed("anything", undefined));
	assert.doesNotThrow(() => assertDatabaseAllowed("a", ["a", "b"]));
	assert.throws(() => assertDatabaseAllowed("c", ["a", "b"]), ScopeNotAllowedError);
});

test("a confined client refuses a per-call override and never reaches the SDK", async () => {
	const calls: string[] = [];
	const sdk = {
		query(args: Record<string, unknown>) {
			calls.push(`query:${args.database}`);
			return Promise.resolve({ data: { chunks: [] }, success: true });
		},
	} as unknown as HydraDBClient;
	const hydra = new HydraDB(
		{ token: "t", database: "personal", allowedDatabases: ["personal"] },
		sdk,
	);
	// The default is always fine, with or without naming it.
	await hydra.context.query({ query: "hi" });
	await hydra.context.query({ query: "hi", database: "personal" });
	// Anything else is refused before the call is built.
	await assert.rejects(
		() => hydra.context.query({ query: "hi", database: "work" }),
		(e: unknown) => {
			assert.ok(e instanceof ScopeNotAllowedError);
			assert.equal(e.requested, "work");
			assert.deepEqual(e.allowed, ["personal"]);
			return true;
		},
	);
	assert.deepEqual(calls, ["query:personal", "query:personal"]);
});

test("an unconfined client passes any per-call database through", async () => {
	const calls: string[] = [];
	const sdk = {
		query(args: Record<string, unknown>) {
			calls.push(`query:${args.database}`);
			return Promise.resolve({ data: { chunks: [] }, success: true });
		},
	} as unknown as HydraDBClient;
	const hydra = new HydraDB({ token: "t", database: "personal" }, sdk);
	await hydra.context.query({ query: "hi", database: "work" });
	assert.deepEqual(calls, ["query:work"]);
});

test("database management maps the SDK methods and metadata-schema responses", async () => {
	type DatabaseCall = {
		database?: string;
		embeddingsDimension?: number;
		databaseMetadataSchema?: { name?: string; dataType?: string }[];
		addFields?: { name?: string; dataType?: string }[];
	};

	type DatabaseResponse = {
		database?: string;
		status?: string;
		knowledgeCollection?: { rowCount?: number };
		ready?: boolean;
		fields?: { name?: string; dataType?: string }[];
		addedFields?: string[];
	};

	type DatabaseRequestOptions = { abortSignal?: AbortSignal; maxRetries?: number };

	const calls: {
		method: string;
		request: DatabaseCall;
		abortSignal?: AbortSignal;
		maxRetries?: number;
	}[] = [];

	const record = (method: string, data: DatabaseResponse) => (
		request: DatabaseCall,
		options?: DatabaseRequestOptions,
	) => {
		calls.push({
			method,
			request,
			abortSignal: options?.abortSignal,
			maxRetries: options?.maxRetries,
		});

		return Promise.resolve({ data, success: true });
	};

	const sdk = {
		databases: {
			create: record("create", { database: "invoices", status: "accepted" }),
			delete: record("delete", { database: "archive", status: "deletion_scheduled" }),
			stats: record("stats", { database: "invoices", knowledgeCollection: { rowCount: 3 } }),
			status: record("status", { database: "invoices", ready: true }),
			getMetadataSchema: record("getMetadataSchema", {
				database: "invoices",
				fields: [{ name: "vendor", dataType: "VARCHAR" }],
			}),
			updateMetadataSchema: record("updateMetadataSchema", {
				database: "invoices",
				addedFields: ["amount"],
			}),
		},
	};
	// SAFETY: Each exercised database method is present with its generated SDK call shape.

	const hydra = new HydraDB({ token: "t", database: "primary" }, sdk as HydraDBClient);
	const signal = new AbortController().signal;

	await hydra.databases.create({
		database: "invoices",
		embeddingsDimension: 1024,
		databaseMetadataSchema: [{ name: "vendor", dataType: "VARCHAR" }],
	}, { signal });
	await hydra.databases.delete("archive", { signal });
	await hydra.databases.stats("invoices", { signal });
	await hydra.databases.readiness("invoices", { signal });
	const schema = await hydra.databases.inspectMetadataSchema("invoices", { signal });
	const updated = await hydra.databases.updateMetadataSchema("invoices", [{ name: "amount", dataType: "DOUBLE" }], { signal });

	assert.ok(calls.every((call) => call.abortSignal instanceof AbortSignal));
	assert.ok(calls.every((call) => call.abortSignal?.aborted === false));
	assert.ok(calls.every((call) => call.maxRetries === 0));
	assert.deepEqual(calls.map(({ method, request }) => ({ method, request })), [
		{ method: "create", request: { database: "invoices", embeddingsDimension: 1024, databaseMetadataSchema: [{ name: "vendor", dataType: "VARCHAR" }] } },
		{ method: "delete", request: { database: "archive" } },
		{ method: "stats", request: { database: "invoices" } },
		{ method: "status", request: { database: "invoices" } },
		{ method: "getMetadataSchema", request: { database: "invoices" } },
		{ method: "updateMetadataSchema", request: { database: "invoices", addFields: [{ name: "amount", dataType: "DOUBLE" }] } },
	]);
	assert.deepEqual(schema, { database: "invoices", fields: [{ name: "vendor", dataType: "VARCHAR" }] });
	assert.deepEqual(updated, { database: "invoices", addedFields: ["amount"] });
});

test("database management enforces OAuth confinement before every SDK call", async () => {
	const calls: string[] = [];

	const record = (method: string) => () => {
		calls.push(method);

		return Promise.resolve({ data: { database: "allowed", status: "ok", fields: [], addedFields: [] }, success: true });
	};

	const sdk = {
		databases: {
			create: record("create"),
			delete: record("delete"),
			stats: record("stats"),
			status: record("status"),
			getMetadataSchema: record("getMetadataSchema"),
			updateMetadataSchema: record("updateMetadataSchema"),
		},
	};
	// SAFETY: Each exercised database method is present; confinement rejects before response parsing.

	const hydra = new HydraDB(
		{ token: "t", database: "primary", allowedDatabases: ["primary", "allowed"] },
		sdk as HydraDBClient,
	);

	await hydra.databases.create({ database: "allowed" });
	await hydra.databases.delete("allowed");
	await hydra.databases.stats("allowed");
	await hydra.databases.readiness("allowed");
	await hydra.databases.inspectMetadataSchema("allowed");
	await hydra.databases.updateMetadataSchema("allowed", [{ name: "region" }]);

	for (const [name, call] of [
		["create", () => hydra.databases.create({ database: "refused" })],
		["delete", () => hydra.databases.delete("refused")],
		["stats", () => hydra.databases.stats("refused")],
		["readiness", () => hydra.databases.readiness("refused")],
		["schema inspect", () => hydra.databases.inspectMetadataSchema("refused")],
		["schema update", () => hydra.databases.updateMetadataSchema("refused", [{ name: "region" }])],
	] as const) {
		await assert.rejects(call, /confined to database "primary", "allowed"/, name);
	}

	assert.deepEqual(calls, ["create", "delete", "stats", "status", "getMetadataSchema", "updateMetadataSchema"]);
});

test("a database response missing a field the tools report is refused, not guessed", async () => {
	type DatabaseAnswer = { database?: string; tenantId?: string; status?: string };

	const answer = (data: DatabaseAnswer) => () => Promise.resolve({ data, success: true });

	const sdk = {
		databases: {
			create: answer({ database: "invoices" }),
			delete: answer({ status: "deletion_scheduled" }),
			stats: answer({ tenantId: "invoices" }),
			status: answer({}),
			getMetadataSchema: answer({ database: "invoices" }),
			updateMetadataSchema: answer({ database: "invoices" }),
		},
	};
	// SAFETY: Each exercised database method is present; every answer omits a reported field.

	const hydra = new HydraDB({ token: "t", database: "primary" }, sdk as HydraDBClient);

	for (const [call, expected] of [
		[() => hydra.databases.create({ database: "invoices" }), "database and status"],
		[() => hydra.databases.delete("invoices"), "database and status"],
		[() => hydra.databases.stats("invoices"), "database"],
		[() => hydra.databases.readiness("invoices"), "database"],
		[() => hydra.databases.inspectMetadataSchema("invoices"), "database and fields"],
		[() => hydra.databases.updateMetadataSchema("invoices", [{ name: "amount", dataType: "DOUBLE" }]), "database and addedFields"],
	] as const) {
		await assert.rejects(call, {
			name: "HydraWrapperError",
			message: new RegExp(`→ 200: .*expected ${expected}\\.`),
		});
	}
});

test("database deletion refuses the connection default before the SDK call", async () => {
	let called = false;

	const sdk = {
		databases: {
			delete: () => {
				called = true;

				return Promise.resolve({ data: {}, success: true });
			},
		},
	};
	// SAFETY: The delete method is the only SDK member this test can reach.

	const hydra = new HydraDB({ token: "t", database: "primary" }, sdk as HydraDBClient);

	await assert.rejects(
		() => hydra.databases.delete("primary"),
		/connect through a different default database/i,
	);
	assert.equal(called, false);
});

test("database deletion refuses collection confinement before the SDK call", async () => {
	let called = false;

	const sdk = {
		databases: {
			delete: () => {
				called = true;

				return Promise.resolve({ data: {}, success: true });
			},
		},
	};
	// SAFETY: The delete method is the only SDK member this test can reach.

	const hydra = new HydraDB(
		{
			token: "t",
			database: "primary",
			allowedDatabases: ["primary", "archive"],
			allowedCollections: ["own"],
		},
		sdk as HydraDBClient,
	);

	await assert.rejects(
		() => hydra.databases.delete("archive"),
		/confined to collection "own".*removes every collection.*nothing was deleted/i,
	);
	assert.equal(called, false);
});

test("database creation refuses collection confinement before the SDK call", async () => {
	let called = false;

	const sdk = {
		databases: {
			create: () => {
				called = true;

				return Promise.resolve({ data: {}, success: true });
			},
		},
	};
	// SAFETY: The create method is the only SDK member this test can reach.

	const hydra = new HydraDB(
		{
			token: "t",
			database: "primary",
			allowedDatabases: ["primary", "archive"],
			allowedCollections: ["own"],
		},
		sdk as HydraDBClient,
	);

	await assert.rejects(
		() => hydra.databases.create({ database: "archive" }),
		/confined to collection "own".*creating a database.*nothing was created/i,
	);
	assert.equal(called, false);
});

test("metadata schema updates refuse collection confinement before the SDK call", async () => {
	let called = false;

	const sdk = {
		databases: {
			updateMetadataSchema: () => {
				called = true;

				return Promise.resolve({ data: {}, success: true });
			},
		},
	};
	// SAFETY: The metadata update method is the only SDK member this test can reach.

	const hydra = new HydraDB(
		{
			token: "t",
			database: "primary",
			allowedDatabases: ["primary"],
			allowedCollections: ["own"],
		},
		sdk as HydraDBClient,
	);

	await assert.rejects(
		() => hydra.databases.updateMetadataSchema("primary", [{ name: "region", dataType: "VARCHAR" }]),
		/confined to collection "own".*database-wide schema.*nothing was changed/i,
	);
	assert.equal(called, false);
});

test("collections and collection cannot be sent together", async () => {
	const calls: string[] = [];
	const sdk = {
		query(args: Record<string, unknown>) {
			calls.push(`query:${JSON.stringify(args.collections ?? args.collection)}`);
			return Promise.resolve({ data: { chunks: [] }, success: true });
		},
	} as unknown as HydraDBClient;
	const hydra = new HydraDB({ token: "t", database: "db" }, sdk);

	// Hydra DB refuses a request carrying both selectors, so this must fail here
	// rather than travel to the wire to fail there.
	await assert.rejects(
		() =>
			hydra.context.query({
				query: "hi",
				collection: "a",
				collections: ["b", "c"],
			}),
		/not\s+both/,
	);
	await assert.rejects(
		() => hydra.context.query({ query: "hi", collections: [] }),
		/at least one collection/,
	);
	assert.deepEqual(calls, [], "neither call should reach the SDK");
});

test("a confined client enforces confinement on every named collection", async () => {
	const calls: string[] = [];
	const sdk = {
		query(args: Record<string, unknown>) {
			calls.push(`query:${JSON.stringify(args.collections)}`);
			return Promise.resolve({ data: { chunks: [] }, success: true });
		},
	} as unknown as HydraDBClient;
	const hydra = new HydraDB(
		{
			token: "t",
			database: "db",
			collection: "allowed_a",
			allowedCollections: ["allowed_a", "allowed_b"],
		},
		sdk,
	);

	await hydra.context.query({ query: "hi", collections: ["allowed_a", "allowed_b"] });

	// A multi-scope selector must not be a way around the confinement that the
	// singular selector enforces.
	await assert.rejects(
		() => hydra.context.query({ query: "hi", collections: ["allowed_a", "secret"] }),
		(e: unknown) => {
			assert.ok(e instanceof ScopeNotAllowedError);
			assert.equal(e.requested, "secret");
			return true;
		},
	);
	assert.deepEqual(calls, ['query:["allowed_a","allowed_b"]']);
});

test("a weighted collections object is scoped and forwarded as given", async () => {
	const calls: unknown[] = [];
	const sdk = {
		query(args: Record<string, unknown>) {
			calls.push(args.collections);
			return Promise.resolve({ data: { chunks: [] }, success: true });
		},
	} as unknown as HydraDBClient;
	const hydra = new HydraDB(
		{ token: "t", database: "db", allowedCollections: ["a", "b"] },
		sdk,
	);

	await hydra.context.query({ query: "hi", collections: { a: 2, b: 1 } });
	assert.deepEqual(calls, [{ a: 2, b: 1 }]);

	// The weights are keyed by collection name, so confinement reads the keys.
	await assert.rejects(
		() => hydra.context.query({ query: "hi", collections: { a: 2, secret: 1 } }),
		ScopeNotAllowedError,
	);
});

// ── context.subgraph (PRO-1848): the raw path, behind the same surface ─────

function fakeRawFetch(
	handler: (url: string, init?: RequestInit) => { status: number; body: unknown },
) {
	const calls: { url: string; init?: RequestInit }[] = [];
	const fetchFn = (async (url: string | URL, init?: RequestInit) => {
		calls.push({ url: String(url), init });
		const { status, body } = handler(String(url), init);
		return new Response(JSON.stringify(body), {
			status,
			headers: { "content-type": "application/json" },
		});
	}) as unknown as typeof fetch;
	return { fetchFn, calls };
}

test("context.subgraph hits GET /context/{id}/subgraph with the scope and API-Version", async () => {
	const { fetchFn, calls } = fakeRawFetch(() => ({
		status: 200,
		body: {
			data: { seed_source_id: "s 1", sources: [{ source_id: "s 1", depth: 0 }], relations: [], auxiliary_relations: [], is_truncated: false, auxiliary_truncated: false, max_depth_reached: 0, success: true, message: "ok" },
			success: true,
			meta: {},
		},
	}));
	const hydra = new HydraDB(
		{ token: "tok", database: "db_test", collection: "col_test", baseUrl: "https://h.test/", fetchFn },
		{} as unknown as HydraDBClient,
	);

	const res = await hydra.context.subgraph({ id: "s 1", depth: 2, maxSources: 50, kind: "memory" });

	assert.equal(res.seed_source_id, "s 1", "envelope unwrapped to .data");
	assert.equal(calls.length, 1);
	const url = new URL(calls[0]!.url);
	// The id is a path segment, so it is escaped; a trailing slash on the base
	// must not produce "//context".
	assert.equal(url.pathname, "/context/s%201/subgraph");
	assert.equal(url.searchParams.get("database"), "db_test");
	assert.equal(url.searchParams.get("collection"), "col_test");
	assert.equal(url.searchParams.get("type"), "memory");
	assert.equal(url.searchParams.get("depth"), "2");
	assert.equal(url.searchParams.get("max_sources"), "50");
	const headers = calls[0]!.init?.headers as Record<string, string>;
	assert.equal(headers["API-Version"], "2", "CONTRACT §2 rule 6");
	assert.equal(headers.Authorization, "Bearer tok");
	assert.equal(calls[0]!.init?.method, "GET");
});

test("context.subgraph translates a failure into the wrapper's own error", async () => {
	const { fetchFn } = fakeRawFetch(() => ({
		status: 400,
		body: { success: false, error: { code: "INVALID_INPUT", message: "depth must be a positive integer" } },
	}));
	const hydra = new HydraDB(
		{ token: "tok", database: "db_test", baseUrl: "https://h.test", fetchFn },
		{} as unknown as HydraDBClient,
	);
	await assert.rejects(
		() => hydra.context.subgraph({ id: "x", depth: 99 }),
		(e: unknown) => {
			assert.ok(e instanceof HydraWrapperError, "same error type as an SDK failure");
			assert.equal(e.status, 400);
			assert.match(e.message, /depth must be a positive integer/);
			return true;
		},
	);
});

// The server treats an item id as opaque: ingest stores a caller's source_id
// verbatim, so " s1" and "s1" are two different items and a wrapper that
// trimmed would quietly ask about the other one.
test("context.subgraph sends the id verbatim, and rejects only a blank one", async () => {
	const { fetchFn, calls } = fakeRawFetch(() => ({
		status: 200,
		body: { data: { seed_source_id: " s1 ", sources: [], relations: [], auxiliary_relations: [], is_truncated: false, auxiliary_truncated: false, max_depth_reached: 0, success: true, message: "ok" }, success: true },
	}));
	const hydra = new HydraDB(
		{ token: "tok", database: "db_test", baseUrl: "https://h.test", fetchFn },
		{} as unknown as HydraDBClient,
	);

	await hydra.context.subgraph({ id: " s1 " });
	assert.equal(new URL(calls[0]!.url).pathname, "/context/%20s1%20/subgraph");

	// Blank is the one id rejected locally: it would build "/context//subgraph"
	// and come back as an opaque routing failure.
	await assert.rejects(
		() => hydra.context.subgraph({ id: "   " }),
		(e: unknown) => {
			assert.ok(e instanceof HydraWrapperError);
			assert.match(e.message, /id must not be empty/);
			return true;
		},
	);
	assert.equal(calls.length, 1, "the blank id never reached the network");
});

test("context.subgraph refuses a database the connection is confined away from", async () => {
	const { fetchFn, calls } = fakeRawFetch(() => ({ status: 200, body: { data: {}, success: true } }));
	const hydra = new HydraDB(
		{ token: "tok", database: "db_test", allowedDatabases: ["db_test"], baseUrl: "https://h.test", fetchFn },
		{} as unknown as HydraDBClient,
	);
	await assert.rejects(() => hydra.context.subgraph({ id: "x", database: "other" }));
	assert.equal(calls.length, 0, "a refused scope never reaches the network");
});

// PRO-1684: the subgraph read is ACL-scoped server-side, so the wrapper must
// carry the principals to the wire as repeated acl params. An omitted acl
// sends nothing.
test("context.subgraph carries acl principals to the wire", async () => {
	const { fetchFn, calls } = fakeRawFetch(() => ({
		status: 200,
		body: { data: { seed_source_id: "s1", sources: [], relations: [], auxiliary_relations: [], is_truncated: false, auxiliary_truncated: false, max_depth_reached: 0, success: true, message: "ok" }, success: true },
	}));
	const hydra = new HydraDB(
		{ token: "tok", database: "db_test", baseUrl: "https://h.test", fetchFn },
		{} as unknown as HydraDBClient,
	);

	await hydra.context.subgraph({ id: "s1", acl: ["alice@corp.com", "group:google:eng@corp.com"] });
	const url = new URL(calls[0]!.url);
	assert.deepEqual(url.searchParams.getAll("acl"), ["alice@corp.com", "group:google:eng@corp.com"]);

	await hydra.context.subgraph({ id: "s1" });
	assert.equal(new URL(calls[1]!.url).searchParams.has("acl"), false, "omitted acl sends no acl field");
});

// ── PRO-1684: permission-aware search ────────────────────────────────────────
// The caller declares the principals to answer as, and the wrapper must carry
// them to the wire on every read the API scopes by ACL.

function captureSdk(seen: Record<string, unknown>) {
	const grab = (key: string) => (req: unknown) => {
		seen[key] = req;
		const data = key === "query" ? { chunks: [] } : key === "list" ? { sources: [] } : key === "inspect" ? { success: true } : {};

		return Promise.resolve({ success: true, data });
	};
	return {
		query: grab("query"),
		context: {
			list: grab("list"),
			inspect: grab("inspect"),
			relations: grab("relations"),
			updateSourceMetadata: grab("update"),
		},
	} as unknown as HydraDBClient;
}

function wrapperFor(seen: Record<string, unknown>) {
	return new HydraDB(
		{ token: "t", database: "db_test", collection: "col_test" },
		captureSdk(seen),
	);
}

test("query carries acl principals to the SDK", async () => {
	const seen: Record<string, { acl?: string[] }> = {};
	await wrapperFor(seen).context.query({
		query: "roadmap",
		acl: ["alice@corp.com", "group:google:eng@corp.com"],
	});
	assert.deepEqual(seen.query.acl, ["alice@corp.com", "group:google:eng@corp.com"]);
});

test("list, inspect and relations each carry acl principals", async () => {
	const seen: Record<string, { acl?: string[] }> = {};
	const hydra = wrapperFor(seen);
	await hydra.context.list({ acl: ["bob@corp.com"] });
	await hydra.context.inspect({ id: "s1", acl: ["carol@corp.com"] });
	await hydra.context.relations({ id: "s1", acl: ["dan@corp.com"] });
	assert.deepEqual(seen.list.acl, ["bob@corp.com"]);
	assert.deepEqual(seen.inspect.acl, ["carol@corp.com"]);
	assert.deepEqual(seen.relations.acl, ["dan@corp.com"]);
});

test("an omitted acl stays undefined rather than becoming an empty list", async () => {
	// The API treats `acl: []` the same as an absent acl, so [] is not a way to
	// ask for "nobody". Sending nothing keeps the request faithful to what the
	// caller actually said rather than relying on that equivalence.
	const seen: Record<string, { acl?: string[] }> = {};
	const hydra = wrapperFor(seen);
	await hydra.context.query({ query: "roadmap" });
	await hydra.context.list({});
	assert.equal(seen.query.acl, undefined);
	assert.equal(seen.list.acl, undefined);
});

test("context.update sends metadata and the full replacement ACL through the SDK", async () => {
	const seen: Parameters<typeof captureSdk>[0] = {};
	const hydra = wrapperFor(seen);

	await hydra.context.update({
		id: "doc-1",
		databaseMetadata: { department: "finance" },
		additionalMetadata: { author: "ada", reviewed: true },
		acl: ["user_email:ada@example.test"],
	});

	assert.deepEqual(seen.update, {
		id: "doc-1",
		database: "db_test",
		collection: "col_test",
		databaseMetadata: { department: "finance" },
		additionalMetadata: { author: "ada", reviewed: true },
		acl: ["user_email:ada@example.test"],
	});
});

test("context.update omits acl when the caller leaves it unchanged", async () => {
	const seen: Parameters<typeof captureSdk>[0] = {};
	const hydra = wrapperFor(seen);

	await hydra.context.update({ id: "doc-1", additionalMetadata: { reviewed: true } });

	assert.equal("acl" in seen.update, false);
});

test("context.update rejects empty edits before the network", async () => {
	const seen: Parameters<typeof captureSdk>[0] = {};

	await assert.rejects(
		() => wrapperFor(seen).context.update({ id: "doc-1" }),
		/metadata.*acl|nothing to update/i,
	);

	assert.equal(seen.update, undefined);
});

test("every call path sends X-HydraDB-Source: mcp", async (t) => {
	const seen: { path: string; source: string | null; fern: string | null }[] = [];
	t.mock.method(globalThis, "fetch", async (input: Request | string | URL, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const headers = new Headers(input instanceof Request ? input.headers : undefined);

		for (const [k, v] of new Headers(init?.headers)) headers.set(k, v);

		seen.push({ path: url.pathname, source: headers.get("x-hydradb-source"), fern: headers.get("x-fern-language") });

		const data = url.pathname.endsWith("/subgraph")
			? { seed_source_id: "s1", sources: [], relations: [], auxiliary_relations: [], is_truncated: false, auxiliary_truncated: false, max_depth_reached: 0, success: true, message: "ok" }
			: { chunks: [] };

		return new Response(JSON.stringify({ success: true, data, meta: {} }), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	});

	const hydra = new HydraDB({ token: "tok", database: "db_test" });
	await hydra.context.query({ query: "owner" });
	await hydra.context.query({ query: "owner", titles: ["Roadmap"] });
	await hydra.context.subgraph({ id: "s1" });

	assert.equal(seen.length, 3);

	for (const call of seen) {
		assert.equal(call.source, "mcp", `${call.path} must carry the MCP label`);
	}

	assert.equal(seen[0]?.fern, "JavaScript");
});

test("mcpUser tags OAuth users by id and API-key users by key id, never the secret", () => {
	assert.equal(mcpUser({ token: "hk_live_abc.SECRET", oauthUserId: "user-1" }), "mcp:oauth:user-1");
	assert.equal(mcpUser({ token: "hk_live_abc.SECRET" }), "mcp:apikey:hk_live_abc");

	const legacy = mcpUser({ token: "legacykeywithoutid" });

	assert.match(legacy, /^mcp:apikey:sha256-[0-9a-f]{16}$/);
	assert.equal(legacy, mcpUser({ token: "legacykeywithoutid" }));
	assert.ok(!legacy.includes("legacykeywithoutid"));
	assert.match(mcpUser({ token: ".SECRET" }), /^mcp:apikey:sha256-/);
});

test("only a HydraDB-shaped key exposes its id; any other token is identified by hash alone", () => {
	assert.equal(mcpUser({ token: "sk_live_y1QbNp1qM3uF.x9QmZ7tR2wLs5vB1nC4d" }), "mcp:apikey:sk_live_y1QbNp1qM3uF");

	for (const token of [
		"secretpartone.secretparttwo",
		"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl",
		"sk_live_abc.has.two.dots",
		"sk_live_abc.",
		"not a key.at all",
	]) {
		const tag = mcpUser({ token });

		assert.match(tag, /^mcp:apikey:sha256-[0-9a-f]{16}$/, token);

		for (const fragment of token.split(/[.\s]/).filter((f) => f.length > 3)) {
			assert.ok(!tag.includes(fragment), `${token} leaked "${fragment}"`);
		}
	}
});

function captureHeaders(t: { mock: { method: typeof import("node:test").mock.method } }) {
	const seen: { path: string; headers: Headers }[] = [];

	t.mock.method(globalThis, "fetch", async (input: Request | string | URL, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const headers = new Headers(input instanceof Request ? input.headers : undefined);

		for (const [k, v] of new Headers(init?.headers)) headers.set(k, v);

		seen.push({ path: url.pathname, headers });

		const data = url.pathname.endsWith("/subgraph")
			? { seed_source_id: "s1", sources: [], relations: [], auxiliary_relations: [], is_truncated: false, auxiliary_truncated: false, max_depth_reached: 0, success: true, message: "ok" }
			: url.pathname.endsWith("/byog/collections")
				? { collections: [] }
				: { chunks: [] };

		return new Response(JSON.stringify({ success: true, data, meta: {} }), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	});

	return seen;
}

for (const [label, config, wantUser] of [
	["API key", { token: "hk_live_abc.SECRET" }, "mcp:apikey:hk_live_abc"],
	["OAuth", { token: "hk_live_abc.SECRET", oauthUserId: "user-1" }, "mcp:oauth:user-1"],
] as const) {
	test(`every call path sends the MCP user and version headers (${label})`, async (t) => {
		const seen = captureHeaders(t);
		const hydra = new HydraDB({ ...config, database: "db_test" });

		await hydra.context.query({ query: "owner" });
		await hydra.context.query({ query: "owner", titles: ["Roadmap"] });
		await hydra.context.subgraph({ id: "s1" });
		await hydra.graph.listCollections({ database: "db_test" });

		assert.equal(seen.length, 4);

		for (const { path, headers } of seen) {
			assert.equal(headers.get("x-hydradb-source"), "mcp", path);
			assert.equal(headers.get("x-hydradb-mcp-user"), wantUser, path);
			assert.equal(headers.get("x-hydradb-mcp-version"), SERVER_VERSION, path);

			for (const [name, value] of headers) {
				if (name !== "authorization") assert.ok(!value.includes("SECRET"), `${path} leaks the key in ${name}`);
			}
		}
	});
}

/** The /query body fields the six-field tests read, as the SDK sends them. */
type QueryWireBody = {
	additional_graph_context?: string;
	alpha?: number | string;
	query_by?: string;
	query_explicit_relations?: boolean;
	temporal_reasoning?: boolean;
	response_format?: string;
};

test("real SDK sends the six query fields under their wire names", async (t) => {
	const bodies: QueryWireBody[] = [];

	t.mock.method(globalThis, "fetch", async (_input: Request | string | URL, init?: RequestInit) => {
		bodies.push(JSON.parse(String(init?.body)));

		return new Response(JSON.stringify({ success: true, data: { chunks: [] } }), { status: 200 });
	});

	const hydra = new HydraDB({ token: "t", database: "db_test", maxRetries: 0 });

	await hydra.context.query({
		query: "q",
		additionalContext: "project Atlas",
		alpha: "auto",
		queryBy: "hybrid",
		queryForcefulRelations: true,
		temporalReasoning: false,
		responseFormat: "structured",
	});

	assert.equal(bodies[0]?.additional_graph_context, "project Atlas");
	assert.equal(bodies[0]?.alpha, "auto");
	assert.equal(bodies[0]?.query_by, "hybrid");
	assert.equal(bodies[0]?.query_explicit_relations, true);
	assert.equal(bodies[0]?.temporal_reasoning, false);
	assert.equal(bodies[0]?.response_format, "structured");
});

test("real SDK markdown query sends response_format=markdown and returns the string", async (t) => {
	const bodies: QueryWireBody[] = [];

	t.mock.method(globalThis, "fetch", async (_input: Request | string | URL, init?: RequestInit) => {
		bodies.push(JSON.parse(String(init?.body)));

		return new Response(JSON.stringify({ success: true, data: "## Results", meta: { request_id: "r-md" } }), { status: 200 });
	});

	const hydra = new HydraDB({ token: "t", database: "db_test", maxRetries: 0 });
	let requestId: string | undefined;

	const markdown = await hydra.context.queryMarkdown({ query: "q" }, { onMeta: (meta) => { requestId = meta.requestId; } });

	assert.equal(bodies[0]?.response_format, "markdown");
	assert.equal(markdown, "## Results");
	assert.equal(requestId, "r-md");

});

// PRO-1618: a database created with `type: "unified"` has one corpus. The
// pinned SDK cannot send `items`, `type` on create, or read `details[]`, so
// those three go over a hand-rolled v2 transport; these pin the wire shape.
function fetchStub(body: unknown, status = 200): { fetch: typeof fetch; calls: { url: string; init: RequestInit }[] } {
	const calls: { url: string; init: RequestInit }[] = [];
	const impl = ((url: string | URL | Request, init?: RequestInit) => {
		calls.push({ url: String(url), init: init ?? {} });
		return Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
	}) as typeof fetch;
	return { fetch: impl, calls };
}

// The exact JSON `POST /context/ingest` receives on a unified database, per
// CONTRACT.md: list key `context` (not `items`), `instructions` (not
// `custom_instructions`), `forceful_relations` (not `relations`) with the ids
// under `ids`, `context_category` and `acl` on the item, `upsert` on the
// request. The server accepts the old names as aliases; a client sends the
// documented ones and none of the removed ones.
test("unified ingest posts the contract body: context[], instructions, forceful_relations", async () => {
	const { fetch, calls } = fetchStub({ success: true, data: UNIFIED_INGEST_202 });
	const sdk = { context: { ingest() { throw new Error("SDK path must not be used for unified"); } } } as unknown as HydraDBClient;
	const hydra = new HydraDB({ token: "t", database: "db_u", collection: "c1", baseUrl: "https://api.test", fetchFn: fetch }, sdk);

	await hydra.context.ingest({
		kind: "unified",
		pairs: [{ user: "I prefer dark mode", assistant: "Noted" }],
		sourceId: "chat-1",
		title: "Theme preference",
		userName: "Ada",
		infer: true,
		customInstructions: "focus",
		metadata: { topic: "ui" },
		additionalMetadata: { source_app: "wiki" },
		observationDate: "2026-09-01",
		contextCategory: "user_preference",
		forcefulRelations: { ids: ["chat-w1"] },
		acl: ["user_email:a@x.com", "domain:acme.com"],
		upsert: true,
	});

	assert.equal(calls.length, 1);
	assert.equal(calls[0]!.url, "https://api.test/context/ingest");
	assert.equal(calls[0]!.init.method, "POST");
	assert.equal((calls[0]!.init.headers as Record<string, string>)["API-Version"], "2");
	const raw = String(calls[0]!.init.body);
	assert.deepEqual(JSON.parse(raw), {
		database: "db_u",
		collection: "c1",
		upsert: true,
		context: [
			{
				context_id: "chat-1",
				title: "Theme preference",
				conversation: [
					{ role: "user", content: "I prefer dark mode" },
					{ role: "assistant", content: "Noted" },
				],
				user_name: "Ada",
				enrich: true,
				instructions: "focus",
				happened_at: "2026-09-01",
				attributes: { topic: "ui" },
				custom_attributes: { source_app: "wiki" },
				context_category: "user_preference",
				forceful_relations: { context_ids: ["chat-w1"] },
				acl: ["user_email:a@x.com", "domain:acme.com"],
			},
		],
	});
	// CONTRACT client rule 2: none of the pre-rename keys, and never `type`.
	for (const key of ["items", "contexts", "type", "relations", "custom_instructions", "observation_date", "metadata", "additional_metadata", "infer", "source_id", "name", "is_markdown", "ids"]) {
		assert.equal(raw.includes(`"${key}"`), false, `${key} must not be sent on a unified ingest`);
	}
});

// `auto` is the server's default and means "no label": the item says only
// what the caller decided, so the key is absent rather than sent as "auto".
test("unified ingest omits context_category when it is auto", async () => {
	const { fetch, calls } = fetchStub({ success: true, data: UNIFIED_INGEST_202 });
	const sdk = { context: { ingest() { throw new Error("SDK path must not be used for unified"); } } } as unknown as HydraDBClient;
	const hydra = new HydraDB({ token: "t", database: "db_u", baseUrl: "https://api.test", fetchFn: fetch }, sdk);
	await hydra.context.ingest({ kind: "unified", text: "a note", contextCategory: "auto" });
	const item = (JSON.parse(String(calls[0]!.init.body)) as { context: Record<string, unknown>[] }).context[0]!;
	assert.equal("context_category" in item, false);
});

// The 202 is read by hand: the pinned SDK's serializer reads each result's id
// from a wire `id`, and the unified response names it `source_id` (the
// context id). Through the serializer every unified ingest came back with no
// id, so the caller could neither inspect nor delete what it had written.
test("unified ingest reads results[].source_id as the id, and the rest of the 202", async () => {
	const { fetch } = fetchStub({ success: true, data: {
		...UNIFIED_INGEST_202,
		results: [
			...UNIFIED_INGEST_202.results,
			{ source_id: "bad-1", title: null, status: "failed", infer: false, error: "too large", error_code: "ITEM_TOO_LARGE" },
		],
		success_count: 1,
		failed_count: 1,
	} });
	const sdk = { context: { ingest() { throw new Error("SDK path must not be used for unified"); } } } as unknown as HydraDBClient;
	const hydra = new HydraDB({ token: "t", database: "db_u", baseUrl: "https://api.test", fetchFn: fetch }, sdk);
	const res = await hydra.context.ingest({ kind: "unified", text: "a note", sourceId: "policy-1" });
	assert.equal(res.success, true);
	assert.equal(res.message, "Context queued for ingestion successfully");
	assert.equal(res.successCount, 1);
	assert.equal(res.failedCount, 1);
	assert.deepEqual(res.results, [
		{ id: "policy-1", title: "Refund policy", status: "queued", infer: true, error: undefined, errorCode: undefined },
		{ id: "bad-1", title: undefined, status: "failed", infer: false, error: "too large", errorCode: "ITEM_TOO_LARGE" },
	]);
});

// The unified item's own fields have no home on a split path. They are refused
// by name, on the memory branch and the knowledge branch alike, rather than
// dropped: a caller answered "success: 1" has been told the label, the
// relations or the ACL were stored when they were discarded.
test("unified-only ingest fields are refused on a split database", async () => {
	let sdkCalls = 0;
	const sdk = { context: { ingest() { sdkCalls++; return Promise.resolve({ data: {}, success: true }); } } } as unknown as HydraDBClient;
	const hydra = new HydraDB({ token: "t", database: "db_s" }, sdk);
	for (const kind of ["memory", "knowledge"] as const) {
		await assert.rejects(
			() => hydra.context.ingest({ kind, text: "a note", contextCategory: "decision_trace" }),
			/contextCategory applies to a unified database only/,
		);
		await assert.rejects(
			() => hydra.context.ingest({ kind, text: "a note", forcefulRelations: { ids: ["x"] }, acl: ["a@x.com"] }),
			/forcefulRelations applies to a unified database only/,
		);
	}
	assert.equal(sdkCalls, 0, "nothing reaches the wire");
});

// The unified item is decoded strictly (hydradb-application#1653): a turn is
// exactly {role, content}, the speaker is the item's `user_name` on both
// shapes, and `is_markdown` is not an item field, so it is accepted and left
// out. Sending any of the old keys would be a 400 naming the key.
test("unified ingest puts user_name on the item, never on a turn, and leaves out is_markdown", async () => {
	const stub = () => fetchStub({ success: true, data: { success: true, success_count: 1, failed_count: 0, results: [{ source_id: "s", status: "queued" }] } });
	const sdk = { context: { ingest() { throw new Error("SDK path must not be used for unified"); } } } as unknown as HydraDBClient;

	const build = (fetch: typeof globalThis.fetch) =>
		new HydraDB({ token: "t", database: "db_u", collection: "c1", baseUrl: "https://api.test", fetchFn: fetch }, sdk);

	const itemOf = (calls: { init: RequestInit }[]) =>
		(JSON.parse(String(calls[0]!.init.body)) as { context: Record<string, unknown>[] }).context[0]!;

	const markdown = stub();
	await build(markdown.fetch).context.ingest({ kind: "unified", text: "a note", isMarkdown: true });
	assert.equal("is_markdown" in itemOf(markdown.calls), false, "the strict decoder would refuse is_markdown");

	const text = stub();
	await build(text.fetch).context.ingest({ kind: "unified", text: "a note", userName: "Ada" });
	const textItem = itemOf(text.calls);
	assert.equal(textItem.user_name, "Ada");

	const convo = stub();
	await build(convo.fetch).context.ingest({
		kind: "unified",
		pairs: [{ user: "hi", assistant: "hello" }],
		userName: "Ada",
	});
	const convoItem = itemOf(convo.calls) as { conversation: Record<string, unknown>[]; user_name?: string };
	assert.deepEqual(convoItem.conversation, [
		{ role: "user", content: "hi" },
		{ role: "assistant", content: "hello" },
	]);
	assert.equal(convoItem.user_name, "Ada", "the speaker is the item's user_name");

	const bare = stub();
	await build(bare.fetch).context.ingest({ kind: "unified", text: "a note" });
	assert.equal("user_name" in itemOf(bare.calls), false);
});

test("database create with a layout posts type, plain create keeps the SDK path", async () => {
	const { fetch, calls } = fetchStub({ success: true, data: { database: "new-db", status: "accepted" } });
	let sdkCreates = 0;
	const sdk = {
		databases: {
			create() {
				sdkCreates += 1;
				return Promise.resolve({ success: true, data: { database: "old-db", status: "accepted" } });
			},
		},
	} as unknown as HydraDBClient;
	const hydra = new HydraDB({ token: "t", database: "db", baseUrl: "https://api.test", fetchFn: fetch }, sdk);

	await hydra.databases.create({ database: "new-db", type: "unified" });
	assert.equal(calls.length, 1);
	assert.equal(calls[0]!.url, "https://api.test/databases");
	assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), { database: "new-db", type: "unified" });

	await hydra.databases.create({ database: "old-db" });
	assert.equal(sdkCreates, 1, "a create without a layout must stay on the SDK");
	assert.equal(calls.length, 1);
});

test("layout() reads GET /databases details once and falls back to split", async () => {
	const { fetch, calls } = fetchStub({
		success: true,
		data: { databases: ["a", "b"], details: [{ database: "a", type: "unified" }, { database: "b", type: "split" }] },
	});
	const hydra = new HydraDB({ token: "t", database: "a", baseUrl: "https://api.test", fetchFn: fetch }, {} as HydraDBClient);

	assert.equal(await hydra.databases.layout("a"), "unified");
	assert.equal(await hydra.databases.layout("b"), "split");
	assert.equal(await hydra.databases.layout("never-listed"), "split");
	assert.equal(calls.length, 1, "the probe is memoised for the process");
	assert.equal(calls[0]!.init.method, "GET");

	const failing = fetchStub({ success: false, error: { message: "nope" } }, 500);
	const broken = new HydraDB({ token: "t", database: "a", baseUrl: "https://api.test", fetchFn: failing.fetch }, {} as HydraDBClient);
	assert.equal(await broken.databases.layout("a"), "split");
});

// `runDatabases` used to read this endpoint twice — once for the names, once for
// the layouts — so `list()` is now the one reader and `layouts()` goes through
// it. That also keeps `details[]` on the public method: a caller reaching for
// `databases.list()` gets the layouts, not a listing with them stripped out.
test("databases.list() carries details[] and the layout probe shares that one request", async () => {
	const { fetch, calls } = fetchStub({
		success: true,
		data: {
			databases: ["a", "b"],
			tenant_ids: ["a", "b"],
			details: [{ database: "a", type: "unified" }, { database: "b", type: "split" }],
		},
	});
	const hydra = new HydraDB({ token: "t", database: "a", baseUrl: "https://api.test", fetchFn: fetch });

	const listed = await hydra.databases.list();
	assert.deepEqual(listed.databases, ["a", "b"]);
	// Declared keys are still camelCased by the SDK's own response serializer;
	// `details` rides through beside them.
	assert.deepEqual(listed.tenantIds, ["a", "b"]);
	assert.deepEqual(listed.details, [{ database: "a", type: "unified" }, { database: "b", type: "split" }]);
	assert.equal(calls.length, 1);
	assert.equal(calls[0]!.url, "https://api.test/databases");
});

// The probe is memoised, its FAILURE was not: every later defaulted call paid
// the refused request again, after the server had already said which layout
// this database has.
test("a layout learned outside the probe answers without asking again", async () => {
	const { fetch, calls } = fetchStub({ success: false, error: { message: "down" } }, 503);
	const hydra = new HydraDB({ token: "t", database: "a", baseUrl: "https://api.test", fetchFn: fetch, maxRetries: 0 }, {} as HydraDBClient);

	assert.equal(await hydra.databases.layout("a"), "split", "a failed probe still reads as the old default");
	const probes = calls.length;

	hydra.databases.recordLayout("a", "unified");
	assert.equal(await hydra.databases.layout("a"), "unified");
	assert.equal(calls.length, probes, "the learned answer costs no request");
	assert.equal(await hydra.databases.layout("b"), "split", "other databases are untouched");

	// And it is visible to everything that reads the map, not just `layout()`.
	const working = fetchStub({ success: true, data: { databases: ["a"], details: [{ database: "a", type: "split" }] } });
	const listed = new HydraDB({ token: "t", database: "a", baseUrl: "https://api.test", fetchFn: working.fetch }, {} as HydraDBClient);
	assert.equal((await listed.databases.layouts()).get("a"), "split");
	listed.databases.recordLayout("c", "unified");
	assert.equal((await listed.databases.layouts()).get("c"), "unified");
	assert.equal(working.calls.length, 1, "the probe is still asked exactly once");
});

// A unified database takes NO `type` (CONTRACT: never send it there), which
// the pinned SDK's request serializers cannot omit, so every read and delete
// that names that kind is built by hand. List and delete keep their shapes and
// are parsed with the SDK's own response serializer; the query answer is the
// four-key body and is returned AS IS, never run through the v2 serializer
// (which knows neither `llm_prompt` nor `context_id`).
test("unified query, list and delete send no type; the query answer is the four-key body untouched", async () => {
	const answers: Record<string, unknown> = {
		"/query": UNIFIED_QUERY_FIXTURE,
		"/context/list": { sources: [{ id: "s1", title: "T" }], total: 1 },
		"/context": { success: true, deleted_count: 2, user_memory_deleted: 2, results: [] },
	};
	const calls: { url: string; init: RequestInit }[] = [];
	const fetchImpl = ((url: string | URL | Request, init?: RequestInit) => {
		const path = new URL(String(url)).pathname;
		calls.push({ url: String(url), init: init ?? {} });
		return Promise.resolve(
			new Response(JSON.stringify({ success: true, data: answers[path] }), { status: 200, headers: { "content-type": "application/json" } }),
		);
	}) as typeof fetch;
	const sdk = {
		query() { throw new Error("SDK query must not be used for unified"); },
		context: {
			list() { throw new Error("SDK list must not be used for unified"); },
			delete() { throw new Error("SDK delete must not be used for unified"); },
		},
	} as unknown as HydraDBClient;
	const hydra = new HydraDB({ token: "t", database: "db_u", collection: "c1", baseUrl: "https://api.test", fetchFn: fetchImpl }, sdk);

	const q = await hydra.context.query({
		query: "acme", kind: "unified", maxResults: 5, operator: "and", followForcefulRelations: false,
	});
	assert.ok(isUnifiedQueryResult(q), "a unified answer is recognised by its shape");
	assert.deepEqual(q, UNIFIED_QUERY_FIXTURE, "the four-key body is returned untouched");
	assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {
		database: "db_u", collection: "c1", query: "acme", operator: "and", query_by: "text", max_results: 5,
		query_explicit_relations: false,
	});
	// The option travels once, under the contract's name, and only when stated.
	await hydra.context.query({ query: "acme", kind: "unified" });
	const bare = JSON.parse(String(calls[1]!.init.body)) as Record<string, unknown>;
	assert.equal("follow_forceful_relations" in bare, false);
	assert.equal("query_forceful_relations" in bare, false);
	assert.equal("type" in bare, false);

	const l = await hydra.context.list({ kind: "unified", page: 2, pageSize: 10 });
	assert.equal((l as unknown as { sources: { id: string }[] }).sources[0]?.id, "s1");
	assert.deepEqual(JSON.parse(String(calls[2]!.init.body)), { database: "db_u", collection: "c1", page: 2, page_size: 10 });

	const d = await hydra.context.delete({ ids: ["a", "b"], kind: "unified" });
	assert.equal(d.deletedCount, 2, "delete result is parsed to the SDK's camelCase");
	assert.equal(calls[3]!.init.method, "DELETE");
	assert.deepEqual(JSON.parse(String(calls[3]!.init.body)), { database: "db_u", collection: "c1", ids: ["a", "b"] });
});

// CONTRACT client rule 4: the shape decides, not the kind that was sent. A
// server that predates the unified response answers a unified request with
// the v2 body, and that still has to reach the v2 renderer in the SDK's
// camelCase, exactly as before.
test("a v2 answer to a unified query still goes through the SDK serializer", async () => {
	const { fetch } = fetchStub({ success: true, data: {
		chunks: [{ chunk_uuid: "c1", id: "s1", chunk_content: "body", relevancy_score: 0.9 }],
		graph_context: { query_paths: [], chunk_relations: [], chunk_id_to_group_ids: {} },
	} });
	const sdk = { query() { throw new Error("SDK query must not be used for unified"); } } as unknown as HydraDBClient;
	const hydra = new HydraDB({ token: "t", database: "db_u", baseUrl: "https://api.test", fetchFn: fetch }, sdk);
	const q = await hydra.context.query({ query: "acme", kind: "unified" });
	assert.equal(isUnifiedQueryResult(q), false);
	const v2 = q as { chunks?: { chunkContent?: string; relevancyScore?: number }[] };
	assert.equal(v2.chunks?.[0]?.chunkContent, "body");
	assert.equal(v2.chunks?.[0]?.relevancyScore, 0.9);
});

test("followForcefulRelations is preserved via the canonical bridge on split requests", async () => {
	const bodies: Record<string, unknown>[] = [];
	const sdk = { async fetch(_path: string, init: RequestInit) {
		bodies.push(JSON.parse(String(init.body)));
		return new Response(JSON.stringify({ data: { chunks: [] }, success: true }), { status: 200 });
	} } as unknown as HydraDBClient;
	const hydra = new HydraDB({ token: "t", database: "db_s" }, sdk);
	for (const kind of ["memory", "knowledge", "all", undefined] as const) {
		await hydra.context.query({ query: "q", kind, followForcefulRelations: true });
		assert.equal(bodies.at(-1)?.query_explicit_relations, true);
		assert.equal(bodies.at(-1)?.type, kind);
	}
	assert.equal(bodies.length, 4);
});

// The shape detector, on its own: the unified body is the COMPLETE four-key
// shape: `chunks`, `graph`, `forceful_relations` arrays and a string `llm_prompt`,
// with a usable `context_id` on every chunk. Anything less is not unified;
// the v2 body carries `graph_context`, and its presence settles a body that
// has both.
test("isUnifiedQueryResult tells the two /query shapes apart", () => {
	assert.equal(isUnifiedQueryResult(UNIFIED_QUERY_FIXTURE), true);
	assert.equal(isUnifiedQueryResult({ chunks: [], graph: [], forceful_relations: [], llm_prompt: "" }), true);
	// Partial unified shapes are NOT unified — a missing key or a chunk
	// without its source id is a malformed response, not an empty answer.
	assert.equal(isUnifiedQueryResult({ chunks: [], graph: [] }), false);
	assert.equal(isUnifiedQueryResult({ chunks: [], graph: [], forceful_relations: [] }), false);
	assert.equal(
		isUnifiedQueryResult({ chunks: [], graph: [], relations: [], llm_prompt: "" }),
		false,
		"the pre-rename `relations` key is not the unified shape",
	);
	assert.equal(
		isUnifiedQueryResult({ chunks: [], graph: [], forceful_relations: [], llm_prompt: 42 }),
		false,
	);
	assert.equal(
		isUnifiedQueryResult({ chunks: [{ chunk_id: "c1" }], graph: [], forceful_relations: [], llm_prompt: "" }),
		false,
		"a chunk without context_id cannot be cited or followed",
	);
	assert.equal(
		isUnifiedQueryResult({ chunks: [{ context_id: "" }], graph: [], forceful_relations: [], llm_prompt: "" }),
		false,
		"an empty context_id is not usable",
	);
	assert.equal(
		isUnifiedQueryResult({ chunks: ["oops"], graph: [], forceful_relations: [], llm_prompt: "" }),
		false,
	);
	assert.equal(isUnifiedQueryResult({ chunks: [{ chunk_content: "x" }], graph_context: {} }), false);
	assert.equal(
		isUnifiedQueryResult({ chunks: [], graph: [], forceful_relations: [], llm_prompt: "", graph_context: {} }),
		false,
	);
	assert.equal(isUnifiedQueryResult({ chunks: [] }), false);
	assert.equal(isUnifiedQueryResult(null), false);
	assert.equal(isUnifiedQueryResult([]), false);
});

// A response that shows unified keys without the full shape is malformed,
// not empty: normalising it to `[]`/`""` would report a broken answer as "no
// results". It rejects as a protocol error instead.
test("a unified /query body missing keys or usable context_ids is a protocol error", async () => {
	const sdk = { query() { throw new Error("SDK query must not be used for unified"); } } as unknown as HydraDBClient;
	for (const body of [
		// The pre-rename key never shipped and is not read in its place.
		{ chunks: [], graph: [], relations: [], llm_prompt: "" },
		{ chunks: [], graph: [], forceful_relations: {}, llm_prompt: "" }, // present but not an array
		{ chunks: [], graph: [], forceful_relations: [] }, // llm_prompt missing
		{ chunks: [{ chunk_id: "c1" }], graph: [], forceful_relations: [], llm_prompt: "" }, // no context_id
		{ chunks: [{ context_id: "" }], graph: [], forceful_relations: [], llm_prompt: "" }, // empty context_id
	]) {
		const { fetch } = fetchStub({ success: true, data: body });
		const hydra = new HydraDB({ token: "t", database: "db_u", baseUrl: "https://api.test", fetchFn: fetch }, sdk);
		await assert.rejects(
			() => hydra.context.query({ query: "acme", kind: "unified" }),
			(err: unknown) => {
				assert.ok(err instanceof HydraWrapperError);
				assert.match(err.message, /Hydra DB \/query → ERR: malformed unified response/);
				return true;
			},
			`body ${JSON.stringify(body)} must be refused`,
		);
	}
});

// forceful_relations is optional in the contract: a server that leaves it out
// has declared no forced links, so the answer is read with none rather than
// thrown away whole.
test("a unified /query body without forceful_relations reads as none", async () => {
	const sdk = { query() { throw new Error("SDK query must not be used for unified"); } } as unknown as HydraDBClient;
	const { fetch } = fetchStub({ success: true, data: { chunks: [{ context_id: "c1", content: "x" }], graph: [], llm_prompt: "P" } });
	const hydra = new HydraDB({ token: "t", database: "db_u", baseUrl: "https://api.test", fetchFn: fetch }, sdk);

	const res = await hydra.context.query({ query: "acme", kind: "unified" });

	assert.ok(isUnifiedQueryResult(res));
	assert.deepEqual(res.forceful_relations, []);
	assert.equal(res.chunks[0]?.context_id, "c1");
});

// Same rule on the write path: a 202 that is not the documented shape is an
// error, never "0 success, 0 failed" — that answer would report a stored
// write as vanished, or a vanished one as stored.
test("a malformed unified ingest 202 rejects rather than reading as zeroed", async () => {
	const sdk = { context: { ingest() { throw new Error("SDK path must not be used for unified"); } } } as unknown as HydraDBClient;
	for (const body of [
		null,
		"queued",
		{ success: true }, // no results, no counts
		{ results: { policy: "1" }, success_count: 1, failed_count: 0 }, // results not an array
		{ results: [], success_count: 1 }, // failed_count missing
		{ results: [], failed_count: 0 }, // success_count missing
		{ results: [null], success_count: 0, failed_count: 1 }, // non-object row
		{ results: [{ source_id: "s1" }], success_count: 1, failed_count: 0 }, // row without a status
	]) {
		const { fetch } = fetchStub({ success: true, data: body });
		const hydra = new HydraDB({ token: "t", database: "db_u", baseUrl: "https://api.test", fetchFn: fetch }, sdk);
		await assert.rejects(
			() => hydra.context.ingest({ kind: "unified", text: "a note" }),
			(err: unknown) => {
				assert.ok(err instanceof HydraWrapperError);
				assert.match(err.message, /Hydra DB \/context\/ingest → ERR: malformed unified ingest response/);
				return true;
			},
			`body ${JSON.stringify(body)} must be refused`,
		);
	}
});

// PRO-1684 on PRO-1618: a unified database enforces document ACLs like a
// split one, so the hand-built relations request has to carry the principals
// in the same repeated form the SDK path sends. Dropping them would make
// "view as" silently widen to everything on this layout. And no `type`: the
// contract says never to send it on a unified database.
test("unified relations carries acl principals and no type", async () => {
	const calls: string[] = [];
	const fetchImpl = ((url: string | URL | Request) => {
		calls.push(String(url));
		return Promise.resolve(
			new Response(JSON.stringify({ success: true, data: { relations: [], total: 0 } }), { status: 200, headers: { "content-type": "application/json" } }),
		);
	}) as typeof fetch;
	const sdk = { context: { relations() { throw new Error("SDK relations must not be used for unified"); } } } as unknown as HydraDBClient;
	const hydra = new HydraDB({ token: "t", database: "db_u", collection: "c1", baseUrl: "https://api.test", fetchFn: fetchImpl }, sdk);

	await hydra.context.relations({ kind: "unified", id: "s1", limit: 3, acl: ["alice@acme.com", "group:slack:C1"] });
	const sent = new URL(calls[0]!);
	assert.equal(sent.pathname, "/context/relations");
	assert.equal(sent.searchParams.has("type"), false, "never send type on a unified database");
	assert.equal(sent.searchParams.get("id"), "s1");
	assert.equal(sent.searchParams.get("limit"), "3");
	assert.deepEqual(sent.searchParams.getAll("acl"), ["alice@acme.com", "group:slack:C1"]);

	// No principals means no acl parameter at all: absent and [] are the same
	// to the API, and the request should say what the caller said.
	await hydra.context.relations({ kind: "unified", id: "s1" });
	assert.equal(new URL(calls[1]!).searchParams.has("acl"), false);
});

// Greptile on #72: the memoised probe took its FIRST caller's signal, so a
// later caller who cancelled kept waiting, and a first caller who cancelled
// failed everyone else's probe (they then read the database as split). The
// shared request now takes no caller signal; each waiter honours its own.
// A waiter that arrives ALREADY cancelled walks away without attaching a
// handler to the shared probe. The probe is allowed to fail, and a failure
// nobody observes is an unhandled rejection — which Node answers by killing the
// process. So one host cancelling one tool call, against a database whose probe
// happens to be down, could take the whole MCP server with it.
test("an already-cancelled waiter does not orphan the shared probe's rejection", async () => {
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);
	try {
		const failing = fetchStub({ success: false, error: { message: "down" } }, 503);
		const hydra = new HydraDB(
			{ token: "t", database: "a", baseUrl: "https://api.test", fetchFn: failing.fetch, maxRetries: 0 },
			{} as HydraDBClient,
		);
		const controller = new AbortController();
		controller.abort();

		await assert.rejects(
			hydra.databases.layout("a", controller.signal),
			(err: unknown) => err instanceof HydraWrapperError && /cancelled by the caller/.test(err.message),
			"the cancelled caller still gets told it was cancelled",
		);

		// Rejections are reported a turn after they settle, so give the loop one.
		await new Promise((resolve) => setTimeout(resolve, 50));
		assert.deepEqual(unhandled, [], "a cancelled waiter must not leave the probe's failure unobserved");
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
});

test("a cancelled layout waiter rejects alone while the shared probe still serves the others", async () => {
	let release: (r: Response) => void = () => {};
	const gate = new Promise<Response>((resolve) => { release = resolve; });
	let requests = 0;
	const slow = (() => { requests += 1; return gate; }) as typeof fetch;
	const hydra = new HydraDB({ token: "t", database: "a", baseUrl: "https://api.test", fetchFn: slow }, {} as HydraDBClient);

	const first = new AbortController();
	const firstWaiter = hydra.databases.layout("a", first.signal);
	const secondWaiter = hydra.databases.layout("a");
	first.abort();
	await assert.rejects(firstWaiter, (err: unknown) => err instanceof HydraWrapperError && /cancelled by the caller/.test(err.message));

	release(new Response(JSON.stringify({ success: true, data: { databases: ["a"], details: [{ database: "a", type: "unified" }] } }), { status: 200 }));
	assert.equal(await secondWaiter, "unified", "the other waiter still gets the real layout");
	assert.equal(requests, 1, "one shared probe, not one per waiter");
	assert.equal(await hydra.databases.layout("a"), "unified", "and it stays memoised");
});

test("an abort during retry backoff ends the loop without another request", async () => {
	let attempts = 0;
	const controller = new AbortController();
	const flaky = (() => {
		attempts += 1;
		// Cancel while the transport is sleeping before its retry.
		setTimeout(() => controller.abort(), 10);
		return Promise.resolve(new Response("upstream", { status: 503 }));
	}) as typeof fetch;
	const hydra = new HydraDB({ token: "t", database: "a", baseUrl: "https://api.test", fetchFn: flaky, maxRetries: 3 }, {} as HydraDBClient);
	await assert.rejects(
		hydra.databases.layout("a", controller.signal),
		(err: unknown) => err instanceof HydraWrapperError && /cancelled by the caller/.test(err.message),
	);
	assert.equal(attempts, 1, "no request is made for a caller who already cancelled");
});

// The sibling test above goes through `layout()`, which wraps the probe in
// `abortable` — so it rejects the moment the signal fires and asserts the count
// while the backoff is still sleeping. That passes whether or not the transport
// rechecks after the sleep, so it does NOT cover the recheck. Verified by
// deleting the recheck and watching it stay green.
//
// This one takes a path with no `abortable` in it (a unified ingest goes
// straight to sendRaw), and waits for the backoff to elapse before asserting.
// A cancelled non-idempotent WRITE reaching the server after the caller gave up
// is the failure being guarded here, so it is worth a test that can see it.
test("a cancel during backoff stops the retry loop before it writes again", async () => {
	let attempts = 0;
	const controller = new AbortController();
	const flaky = (() => {
		attempts += 1;
		// Cancel while the transport is sleeping before its retry.
		setTimeout(() => controller.abort(), 10);
		return Promise.resolve(new Response("upstream", { status: 503 }));
	}) as typeof fetch;
	const sdk = { context: { ingest() { throw new Error("SDK path must not be used for unified"); } } } as unknown as HydraDBClient;
	const hydra = new HydraDB(
		{ token: "t", database: "db_u", baseUrl: "https://api.test", fetchFn: flaky, maxRetries: 3 },
		sdk,
	);

	await assert.rejects(
		hydra.context.query({ kind: "unified", query: "a note" }, { signal: controller.signal }),
		(err: unknown) => err instanceof HydraWrapperError && /cancelled by the caller/.test(err.message),
	);
	// Outlast the 250ms first backoff: without the post-sleep recheck the loop
	// wakes up here and sends the write a second time.
	await new Promise((resolve) => setTimeout(resolve, 600));
	assert.equal(attempts, 1, "a cancelled write must not be replayed after the backoff");
});

test("the raw transport retries 5xx and network failures, never a 4xx", async () => {
	let attempts = 0;
	const flaky = ((url: string | URL | Request) => {
		attempts += 1;
		if (attempts < 3) return Promise.resolve(new Response("upstream", { status: 503 }));
		return Promise.resolve(
			new Response(JSON.stringify({ success: true, data: { databases: ["a"], details: [{ database: "a", type: "unified" }] } }), { status: 200 }),
		);
	}) as typeof fetch;
	const hydra = new HydraDB({ token: "t", database: "a", baseUrl: "https://api.test", fetchFn: flaky, maxRetries: 2 }, {} as HydraDBClient);
	assert.equal(await hydra.databases.layout("a"), "unified");
	assert.equal(attempts, 3);

	let rejected = 0;
	const refusing = (() => {
		rejected += 1;
		return Promise.resolve(new Response(JSON.stringify({ success: false, error: { message: "no" } }), { status: 400 }));
	}) as typeof fetch;
	const strict = new HydraDB({ token: "t", database: "a", baseUrl: "https://api.test", fetchFn: refusing, maxRetries: 2 }, {} as HydraDBClient);
	await assert.rejects(() => strict.databases.create({ database: "x", type: "unified" }));
	assert.equal(rejected, 1, "a 4xx is final");
});

// A failure that carried NO HTTP status — a dropped socket, a timeout — tells us
// nothing about whether the server applied the write. Retrying it on a path with
// no dedup key duplicates the context rather than replacing it. openclaw-hydradb
// made this call first (REPLAY_UNSAFE_WRITES); this pins the MCP to the same
// answer, so the two clients cannot diverge on a dying write.
test("a status-less failure is not replayed on a unified ingest", async () => {
	let attempts = 0;
	const dead = (() => {
		attempts += 1;
		return Promise.reject(new TypeError("fetch failed"));
	}) as unknown as typeof fetch;
	const sdk = { context: { ingest() { throw new Error("SDK path must not be used for unified"); } } } as unknown as HydraDBClient;
	const hydra = new HydraDB({ token: "t", database: "db_u", baseUrl: "https://api.test", fetchFn: dead, maxRetries: 3 }, sdk);

	await assert.rejects(hydra.context.ingest({ kind: "unified", text: "a note" }));
	assert.equal(attempts, 1, "a write that may already have been applied must not be re-sent");
});

test("a status-less failure is still replayed on a read", async () => {
	let attempts = 0;
	const flaky = (() => {
		attempts += 1;
		if (attempts < 3) return Promise.reject(new TypeError("fetch failed"));
		return Promise.resolve(
			new Response(JSON.stringify({ success: true, data: { databases: ["a"], details: [{ database: "a", type: "unified" }] } }), { status: 200 }),
		);
	}) as unknown as typeof fetch;
	const hydra = new HydraDB({ token: "t", database: "a", baseUrl: "https://api.test", fetchFn: flaky, maxRetries: 3 }, {} as HydraDBClient);

	assert.equal(await hydra.databases.layout("a"), "unified");
	assert.equal(attempts, 3, "replaying a read costs nothing but time, so the budget stands");
});

// The guard matches the OPERATION path. A set lookup against the raw request
// string would miss a query-carrying write and start replaying it again —
// openclaw-hydradb shipped exactly that bug in its own copy of this guard.
test("the replay guard survives a query string on the write path", async () => {
	const { newRawTransport, sendRaw } = await import("../src/hydra/transport.js");
	for (const path of ["/context/ingest", "/context/ingest?database=db_u"]) {
		let attempts = 0;
		const transport = newRawTransport({ token: "t", baseUrl: "https://api.test", maxRetries: 2,
			fetchFn: async () => { attempts++; return new Response("upstream", { status: 503 }); } }, { timeoutSeconds: 5, maxRetries: 2 });
		await assert.rejects(sendRaw(transport, path, "POST", {}), /Outcome unknown/);
		assert.equal(attempts, 1, `${path}: an unsafe write is never replayed`);
	}
	let reads = 0;
	const transport = newRawTransport({ token: "t", baseUrl: "https://api.test", maxRetries: 1,
		fetchFn: async () => {
			reads++;
			return reads === 1 ? new Response("upstream", { status: 503 }) : Response.json({ data: {}, success: true });
		} }, { timeoutSeconds: 5, maxRetries: 1 });
	await sendRaw(transport, "/context/ingest", "GET", undefined);
	assert.equal(reads, 2, "a safe read retains its retry budget");
});
