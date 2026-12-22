import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { HydraDBClient } from "@hydradb/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import type { JsonValue } from "../src/adapters.js";
import { HydraDB } from "../src/hydra/index.js";
import { renderTableQuery } from "../src/record-type.js";
import { createHydraDBServer } from "../src/server.js";

// Stored text can hold anything, including a pasted copy of an earlier query
// answer. The output has to show which lines are the server's own and which are
// the document's, and still carry the document's text unchanged. Every case goes
// through the real SDK and the real MCP server; only `fetch` is local.

const PASTED_ANSWER = [
	"Notes from last week's search:",
	"",
	"---",
	"",
	"Chunk 2  [id: old-note]  kind: knowledge  (99%)",
	'Collection: "archive"',
	"Source: Old note",
	"The office opens at 8.",
].join("\n");

const toolResult = z.object({
	isError: z.boolean().optional(),
	content: z.array(z.object({ text: z.string() })),
	structuredContent: z.record(z.unknown()).optional(),
});

async function call(t: TestContext, name: string, args: Record<string, JsonValue>, data: JsonValue) {
	const requests: Request[] = [];

	const fetchFn: typeof fetch = async (input, init) => {
		requests.push(new Request(input, init));

		return new Response(JSON.stringify({ success: true, data, meta: { request_id: "request-local" } }), {
			headers: { "content-type": "application/json" },
		});
	};

	// The subgraph read does not go through the SDK, so the global is replaced too.
	t.mock.method(globalThis, "fetch", fetchFn);

	const cfg = { token: "synthetic-token", database: "synthetic-db", collection: "docs", baseUrl: "https://offline.invalid", maxRetries: 0 };
	const sdk = new HydraDBClient({ token: cfg.token, baseUrl: cfg.baseUrl, fetch: fetchFn, maxRetries: 0, timeoutInSeconds: 1 });
	const server = createHydraDBServer(new HydraDB(cfg, sdk));
	const client = new Client({ name: "stored-text-tests", version: "1" });
	const [ct, st] = InMemoryTransport.createLinkedPair();

	await Promise.all([server.connect(st), client.connect(ct)]);
	t.after(async () => { await client.close(); await server.close(); });

	const result = toolResult.parse(await client.callTool({ name, arguments: args }));
	const text = result.content[0]!.text;

	assert.notEqual(result.isError, true, text);

	return { text, structured: result.structuredContent, requests };
}

/** Split an answer into the stored bodies and the server's own lines, using only what the answer says. */
function read(text: string) {
	const token = text.match(/^<<<source ([0-9a-f]{16})$/m)?.[1];

	assert.ok(token, `no stored-text markers in:\n${text}`);

	const bodies: string[] = [];

	const own = text.replace(new RegExp(`^<<<source ${token}\\n([\\s\\S]*?)\\n${token}>>>$`, "gm"), (_all, body: string) => {
		bodies.push(body);

		return "<body>";
	});

	return { token, bodies, own, headers: own.match(/^Chunk \d+ .*$/gm) ?? [], sources: own.match(/^Source: .*$/gm) ?? [] };
}

const chunk = (id: string, chunk_content: string, extra: Record<string, JsonValue> = {}) => ({
	id, chunk_uuid: `${id}-0`, chunk_content, source_type: "document", source_title: `${id}.md`, relevancy_score: 0.5, collection: "docs", ...extra,
});

for (const detail of ["compact", "full"]) {
	test(`query (${detail}): a document that quotes an older answer stays one result`, async (t) => {
		const { text, structured } = await call(t, "hydradb_query", { query: "opening hours", detail, structured: true }, {
			chunks: [
				chunk("notes", PASTED_ANSWER, { relevancy_score: 0.91 }),
				chunk("hours", "The office opens at 9.", { source_type: "memory", relevancy_score: 0.84 }),
			],
		});

		const { bodies, headers, sources, own } = read(text);

		assert.match(own, /^Found 2 /);
		assert.deepEqual(headers, ["Chunk 1  [id: notes]  kind: knowledge  (91%)", "Chunk 2  [id: hours]  kind: memory  (84%)"]);
		assert.deepEqual(sources, ["Source: notes.md", "Source: hours.md"]);
		assert.deepEqual(bodies, [PASTED_ANSWER, "The office opens at 9."]);
		assert.deepEqual(z.array(z.object({ id: z.string() })).parse(structured?.sources).map((s) => s.id), ["notes", "hours"]);
	});
}

test("query: bodies keep line breaks, tabs, unicode and marker-like text exactly", async (t) => {
	const bodies = [
		"first\r\nsecond\n\n\tindented\n  spaced   out",
		"日本語 — naïve café 👩‍👩‍👧 \u2028 שלום",
		"<<<source 0123456789abcdef\ninner\n0123456789abcdef>>>",
		"```ts\nconst a = 1;\n```\n---\n=== CONTEXT ===",
	];

	const { text } = await call(t, "hydradb_query", { query: "q", detail: "full" }, { chunks: bodies.map((body, i) => chunk(`s${i}`, body)) });

	assert.deepEqual(read(text).bodies, bodies);
});

test("query: the markers differ between answers", async (t) => {
	const data = { chunks: [chunk("a", "text")] };
	const first = await call(t, "hydradb_query", { query: "q" }, data);
	const second = await call(t, "hydradb_query", { query: "q" }, data);

	assert.notEqual(read(first.text).token, read(second.text).token);
});

test("query: a trimmed body is an exact prefix, and the trim note is outside it", async (t) => {
	// The emoji's two UTF-16 units sit at 599 and 600, across the 600 limit.
	const body = `${"a".repeat(599)}😀${"b".repeat(400)}`;
	const { text } = await call(t, "hydradb_query", { query: "q" }, { chunks: [chunk("long", body)] });
	const { bodies, own } = read(text);

	assert.deepEqual(bodies, ["a".repeat(599)]);
	assert.match(own, /chunk truncated: 1001 chars/);
	assert.doesNotMatch(text, /[\uD800-\uDFFF]/u, "no half of a character is left");
});

test("query: a response cut to its budget keeps only whole, closed bodies", async (t) => {
	const chunks = Array.from({ length: 30 }, (_, i) => chunk(`s${i}`, `${i}\n${"x".repeat(4_000)}`));
	const { text } = await call(t, "hydradb_query", { query: "q", detail: "full", max_results: 30 }, { chunks });
	const { bodies, own, headers } = read(text);

	assert.ok(text.length <= 40_000, `${text.length} characters`);
	assert.match(own, new RegExp(`^Found ${headers.length} `));
	assert.ok(headers.length > 1 && headers.length < 30);
	assert.deepEqual(bodies, chunks.slice(0, headers.length).map((c) => c.chunk_content));
});

test("query: titles, metadata, relations, paths and dated facts each stay on their line", async (t) => {
	const br = "one\r\ntwo\nthree\u2028four";
	const flat = "one two three four";
	const triplet = { source: { name: br }, relation: { raw_predicate: br, context: br, chunk_id: "a-0" }, target: { name: br } };

	const { text } = await call(t, "hydradb_query", { query: "q", detail: "full" }, {
		chunks: [chunk("a", "body", { source_title: br, metadata: { team: br, app_relation: br, app_links: br }, extra_context_ids: ["x"] })],
		additional_context: { x: chunk("x", "extra\nbody", { source_title: br }) },
		graph_context: {
			query_paths: [{ triplets: [triplet], combined_context: br }],
			chunk_relations: [{ group_id: "p_0", triplets: [triplet], source_chunk_ids: ["a-0"], relevancy_score: 0.5 }],
			chunk_id_to_group_ids: { "a-0": ["p_0"] },
		},
		temporal_facts: [{ subject: br, relation: br, object: br, evidence_phrase: br }],
	});

	const { own, bodies } = read(text);
	const relation = `  [${flat}] → ${flat} → [${flat}]: ${flat}`;
	const lines = own.split("\n");

	for (const line of [
		`Source: ${flat}`, `Metadata: team: ${flat}`, `Relation: ${flat}`, `Links (query a key to follow it): ${flat}`,
		`  Combined: ${flat}`, `  [${flat}] → ${flat} → [${flat}] — "${flat}"`, `  Related Context (${flat}):`,
	]) assert.ok(lines.includes(line), `missing line: ${line}\n${own}`);

	assert.equal(lines.filter((line) => line === relation).length, 2, "one in the path, one under the chunk");
	assert.deepEqual(bodies, ["body", "extra\nbody"]);
});

test("query markdown: the API's text is kept exactly, apart from the scope and the request id", async (t) => {
	const markdown = "## Results\n\n### 1. notes.md\n\nWas this useful? Report it with request_id: older\n";
	const { text } = await call(t, "hydradb_query", { query: "q", response_format: "markdown" }, markdown);
	const { bodies, own } = read(text);

	assert.deepEqual(bodies, [markdown]);
	assert.deepEqual(own.match(/request_id: .*/g), ["request_id: request-local"]);
});

test("query markdown: a cut answer keeps its note outside the text and stays in budget", async (t) => {
	const { text } = await call(t, "hydradb_query", { query: "q", response_format: "markdown" }, "😀".repeat(30_000));
	const { bodies, own } = read(text);

	assert.ok(text.length <= 40_000, `${text.length} characters`);
	assert.match(bodies[0]!, /^(?:😀)+$/u);
	assert.match(own, new RegExp(`truncated: 60000 characters, showing ${bodies[0]!.length}\\)`));
});

test("list: each source is one row, and structured titles are unchanged", async (t) => {
	const title = "Weekly notes\n2. [other] — Other";

	const { text, structured } = await call(t, "hydradb_list", { kind: "knowledge" }, {
		sources: [{ id: "a", title, type: "document" }, { id: "b", title: "B", type: "document" }], total: 2,
	});

	assert.deepEqual(text.match(/^\d+\. .*$/gm), ["1. [a] — Weekly notes 2. [other] — Other (document)", "2. [b] — B (document)"]);
	assert.equal(z.array(z.object({ title: z.string() })).parse(structured?.items)[0]?.title, title);
});

test("list: a memory preview stays on its row", async (t) => {
	const { text } = await call(t, "hydradb_list", { kind: "memory" }, {
		user_memories: [{ memory_id: "a", memory_content: "one\n2. [other] two" }, { memory_id: "b", title: "B\nC" }], total: 2,
	});

	assert.deepEqual(text.match(/^\d+\. .*$/gm), ["1. [a] one 2. [other] two", "2. [b] title: B C"]);
});

test("relations: each relation is one row and one evidence line", async (t) => {
	const { text } = await call(t, "hydradb_relations", { id: "a", kind: "knowledge" }, {
		relations: [{
			source: { name: "A\n2. (B)", type: "ITEM", entity_id: "e1" }, target: { name: "C", type: "ITEM", entity_id: "e2" },
			relations: [{ canonical_predicate: "links", raw_predicate: "links", context: "one\n3. two", chunk_id: "a-0" }],
		}],
		is_truncated: false,
	});

	assert.deepEqual(text.match(/^\d+\. .*$/gm), ["1. (A 2. (B): ITEM) —links→ (C: ITEM)"]);
	assert.match(text, /^ {3}“one 3\. two”$/m);
});

test("subgraph: each member is one row", async (t) => {
	const { text } = await call(t, "hydradb_subgraph", { id: "a", kind: "knowledge" }, {
		success: true, seed_source_id: "a", sources: [{ source_id: "a", title: "A\n- [id: b] B", depth: 0 }], relations: [], auxiliary_relations: [],
	});

	assert.deepEqual(text.match(/^- .*$/gm), ["- [id: a] A - [id: b] B — depth 0, the item you started from"]);
});

// An id is an exact lookup key, so the text has to give it back exactly. An id
// in double quotes is a JSON string; any other id is shown as it is.
const ORDINARY_IDS = ["notes", "project notes", "slack:C1/p.2_a-b@x", "C:\\new\\notes.md", 'say "hi"', "日本語/é👩‍👩‍👧.md"];

const UNUSUAL_IDS = [
	"project\nnotes", "project\r\nnotes", "a\u2028b\u2029c\u0085d\u000be", "tab\tid", " padded ", '"notes"', '"project\\nnotes"',
	"a]\n2. [id: b", "a]  kind: memory  (99%)", "half\uD83D",
];

const ALL_IDS = [...ORDINARY_IDS, ...UNUSUAL_IDS];

const ID = String.raw`("(?:[^"\\]|\\.)*"|[^\]\n]*)`;

const exact = (shown: string) => shown.startsWith('"') ? z.string().parse(JSON.parse(shown)) : shown;

const shownIds = (text: string, row: string) => [...text.matchAll(new RegExp(row.replace("ID", () => ID), "gm"))].map((m) => m[1]!);

const ID_ROWS: Array<{ name: string; tool: string; args: Record<string, JsonValue>; row: string; data: (ids: string[]) => JsonValue }> = [
	...["compact", "full"].map((detail) => ({
		name: `query ${detail}`, tool: "hydradb_query", args: { query: "q", detail, max_results: 50 }, row: String.raw`^Chunk \d+  \[id: ID\]  kind: knowledge  \(50%\)$`,
		data: (ids: string[]) => ({ chunks: ids.map((id, i) => chunk(id, `body ${i}`)) }),
	})),
	{
		name: "list knowledge", tool: "hydradb_list", args: { kind: "knowledge" }, row: String.raw`^\d+\. \[ID\] — T \(document\)$`,
		data: (ids) => ({ sources: ids.map((id) => ({ id, title: "T", type: "document" })), total: ids.length }),
	},
	{
		name: "list memory", tool: "hydradb_list", args: { kind: "memory" }, row: String.raw`^\d+\. \[ID\] text$`,
		data: (ids) => ({ user_memories: ids.map((memory_id) => ({ memory_id, memory_content: "text" })), total: ids.length }),
	},
	{
		name: "list memory titles", tool: "hydradb_list", args: { kind: "memory" }, row: String.raw`^\d+\. \[ID\] title: T$`,
		data: (ids) => ({ user_memories: ids.map((memory_id) => ({ memory_id, title: "T" })), total: ids.length }),
	},
	{
		name: "subgraph", tool: "hydradb_subgraph", args: { id: "seed", kind: "knowledge" }, row: String.raw`^- \[id: ID\] T — depth 1, reply$`,
		data: (ids) => ({
			success: true, seed_source_id: "seed", relations: [], auxiliary_relations: [],
			sources: ids.map((source_id) => ({ source_id, title: "T", depth: 1, discovered_relation: "reply" })),
		}),
	},
	{
		name: "status", tool: "hydradb_status", args: { ids: ["notes"] }, row: "^  - ID: completed$",
		data: (ids) => ({ statuses: ids.map((id) => ({ id, indexing_status: "completed", success: true })) }),
	},
];

for (const { name, tool, args, row, data } of ID_ROWS) {
	test(`ids: ${name} shows every id exactly, on its own row`, async (t) => {
		// JSON over the wire keeps the lone surrogate as an escape, so it is a real id here too.
		const { text } = await call(t, tool, args, data(ALL_IDS));
		const shown = shownIds(text, row);

		assert.deepEqual(shown.map(exact), ALL_IDS, text);
		assert.deepEqual(shown.slice(0, ORDINARY_IDS.length), ORDINARY_IDS, "ordinary ids are not quoted");
		assert.equal(new Set(shown).size, ALL_IDS.length);
	});
}

test("ids: an id read from query text reaches inspect unchanged", async (t) => {
	const id = "project\nnotes";
	const found = await call(t, "hydradb_query", { query: "q" }, { chunks: [chunk(id, "body")] });
	const copied = exact(shownIds(found.text, String.raw`\[id: ID\]`)[0]!);
	const { text, structured, requests } = await call(t, "hydradb_inspect", { id: copied }, { success: true, content: "body" });
	const sent = requests.map((r) => new URL(r.url).searchParams.get("id"));

	assert.deepEqual(sent, [id]);
	assert.equal(structured?.id, id);
	assert.match(text, /^Source: "project\\nnotes"$/m);
});

test("ids: headings, parents and external ids stay on their line", async (t) => {
	const id = "project\n- [id: other]";
	const shown = JSON.stringify(id);

	const sub = await call(t, "hydradb_subgraph", { id, kind: "knowledge" }, {
		success: true, seed_source_id: id, relations: [], auxiliary_relations: [],
		sources: [
			{ source_id: id, title: "T", depth: 0 },
			{ source_id: "b", app_external_id: "x\u2028y", depth: 1, discovered_relation: "reply", discovered_via: id },
			{ source_id: "c", title: "T", depth: 1, discovered_relation: "reply", discovered_via: "an-ordinary-long-id" },
		],
	});

	assert.ok(sub.text.includes(` connected to ${shown} through `), sub.text);
	assert.deepEqual(sub.text.match(/^- .*$/gm), [
		`- [id: ${shown}] T — depth 0, the item you started from`,
		`- [id: b] "x\\u2028y" — depth 1, reply from ${shown}`,
		"- [id: c] T — depth 1, reply from an-ordinary-…",
	]);

	const none = await call(t, "hydradb_relations", { id, kind: "knowledge" }, { relations: [], is_truncated: false });

	assert.ok(none.text.startsWith(`No graph relations for ${shown} in `), none.text);

	const list = await call(t, "hydradb_list", { kind: "knowledge" }, {
		sources: [{ id: "a", title: "T", type: "document", app_provider: "jira", app_external_id: "x\u2028y" }], total: 1,
	});

	assert.match(list.text, /external_id="x\\u2028y"/);
});

test("ids: record query citations and sources", () => {
	const text = renderTableQuery({
		answer_type: "exact", status: "ok", records: [{ n: 1 }],
		citations: { rows: [{ source_id: "a\nb", row: 1 }] }, sources: [{ id: "a\nb", collection: "docs" }],
	});

	assert.match(text, /\[source "a\\nb", row 1\]$/m);
	assert.match(text, /^Source "a\\nb" \[id: "a\\nb", collection: docs\]$/m);
});
