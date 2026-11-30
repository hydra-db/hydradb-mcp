/**
 * Cypher straight to the graph engine, with a database token (ENG-5204).
 *
 * The `/byog/*` path in ./graph.ts sends Cypher to the application API with
 * the org API key, and the application forwards it. This file talks to the
 * engine's own HTTP query endpoint instead, authenticated by a token that is
 * bound to exactly one graph database. It is the ONLY place that knows how the
 * engine addresses a request, so a change to that contract lands here:
 *
 *   POST {url}/v1/graphs/{database_id}/query
 *   Authorization: Bearer <database token>
 *   x-graph-collection: <collection>             (a context database's collection)
 *   {"cell_id": ..., "query": ..., "parameters": {...},
 *    "page_size": n, "cursor": c, "query_id": q}
 *
 * Success is `{query_id, columns, rows, read_epoch, next_cursor, bookmark}`,
 * where every cell is a typed value `{"type": ..., "value": ...}`. The cells
 * are decoded here into the row objects the `/byog` path returns, so the tool
 * above renders both the same way.
 *
 * The token belongs to a workspace: it reaches every graph database the
 * workspace owns, each with the lower of the token's access and the
 * database's own. The path names the database for each request.
 *
 * Two engine properties shape the transport:
 *
 *   - A page fetch consumes the server-held cursor: sending it twice skips a
 *     page rather than re-reading it. A query may also have written. So no
 *     request here is ever retried; a failure is reported once, as it is.
 *   - A 408 or 429 from the engine can arrive after the query ran, unlike the
 *     application API where both mean "not processed". The shared retry loop
 *     treats them as safe to resend, which is another reason it runs with zero
 *     retries here.
 */

import { z } from "zod";

import { HydraWrapperError, responseError, translateError, unexpectedShape } from "./errors.js";
import { DEFAULT_TIMEOUT_SECONDS, withRetries } from "./retry.js";
import type { GraphRow } from "./graph.js";

/** What a direct connection needs. Resolved from the environment or request headers. */
export interface GraphDirectConfig {
	/** Base URL of the engine's HTTP query endpoint, e.g. `https://graph.example.com`. */
	url: string;
	/** The database token, `hdbg_<credential_id>_<secret>`. Never logged or echoed. */
	token: string;
	/**
	 * Id of the database the token is bound to (`gdb_...`). It is the path
	 * segment of the query endpoint, the name results are reported under, and
	 * what a per-call `database` is checked against.
	 */
	database?: string;
	/** Collection within the database, when the database has them (context databases). */
	collection?: string;
	/**
	 * Namespace path sent as `x-graph-namespace`. A database token needs none:
	 * the engine derives the namespace from the token. It is for a self-hosted
	 * engine addressed with its operator token.
	 */
	namespace?: string;
	/** Path segment override. Default: `database`, else `default`. */
	graphId?: string;
	/** Body field `cell_id`, mandatory on every engine request. Default `cell-0`. */
	cellId?: string;
	timeoutSeconds?: number;
}

export const DEFAULT_GRAPH_ID = "default";

export const DEFAULT_CELL_ID = "cell-0";

/** The engine's own cap on a page. A larger `page_size` is refused with a 4xx. */
export const MAX_ENGINE_PAGE_SIZE = 4096;

/** Responses past this are refused rather than buffered (same cap as the engine's own MCP). */
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

const QUERY_PATH = "/v1/graphs/{graph_id}/query";

export interface DirectQueryParams {
	query: string;
	params?: Record<string, unknown>;
	/**
	 * Graph database id for this call, when it is not the connection's own. A
	 * workspace token reaches each database of its workspace; the engine
	 * refuses one the token does not reach.
	 */
	database?: string;
	/** Collection for this call. */
	collection?: string;
	/** Rows in this page. Must be sent identically on every page of one scan. */
	pageSize: number;
	/** `next_cursor` from the previous page, with its `query_id`. */
	cursor?: number;
	queryId?: string;
}

export interface DirectQueryPage {
	columns: string[];
	rows: GraphRow[];
	queryId: string;
	/** Non-null when more rows remain. An opaque handle, not an offset. */
	nextCursor: number | null;
	readEpoch: number | null;
	bookmark: string | null;
}

/** One request as it goes on the wire. Exposed so the size check measures what is sent. */
export interface DirectRequest {
	url: string;
	headers: Record<string, string>;
	body: Record<string, unknown>;
}

/**
 * The namespace segment for one collection, encoded the way the engine
 * encodes a tenant or subtenant name: unpadded base64url of the UTF-8 bytes
 * (`encode_scope_namespace_id` in turbolay `crates/scope/src/ids.rs`).
 */
export function namespaceSegment(name: string): string {
	return Buffer.from(name, "utf8").toString("base64url");
}

/**
 * Where and how one query is sent. The single place that encodes the engine's
 * addressing, so a change to it (a token that implies the namespace, a cell
 * the engine picks itself) is a change to this function alone.
 */
export function directRequest(config: GraphDirectConfig, params: DirectQueryParams): DirectRequest {
	const graphId = params.database ?? config.graphId ?? config.database ?? DEFAULT_GRAPH_ID;
	const base = config.url.replace(/\/+$/, "");
	const url = `${base}/v1/graphs/${encodeURIComponent(graphId)}/query`;

	const headers: Record<string, string> = {
		Authorization: `Bearer ${config.token}`,
		"Content-Type": "application/json",
		Accept: "application/json",
		"X-HydraDB-Caller-Step": "mcp.hydradb_graph_query",
	};

	const collection = params.collection ?? config.collection;

	if (collection != null) {
		if (config.namespace) {
			// Operator addressing: the collection is a child namespace segment.
			headers["x-graph-namespace"] = `${config.namespace.replace(/\/+$/, "")}/${namespaceSegment(collection)}`;
		} else {
			// A database token: the engine resolves the collection under the
			// token's database, and refuses one the token does not reach. A
			// header carries printable ASCII only, and sending other bytes would
			// name a different collection than the caller wrote.
			if (!/^[\x20-\x7e]+$/.test(collection)) {
				throw new Error(
					`Collection "${collection}" cannot be sent on this direct connection: collection names ` +
						"here are limited to printable ASCII. Nothing was sent.",
				);
			}

			headers["x-graph-collection"] = collection;
		}
	} else if (config.namespace) {
		headers["x-graph-namespace"] = config.namespace;
	}

	const body: Record<string, unknown> = {
		cell_id: config.cellId ?? DEFAULT_CELL_ID,
		query: params.query,
		parameters: params.params ?? {},
		page_size: params.pageSize,
	};

	if (params.cursor != null) body.cursor = params.cursor;

	if (params.queryId != null) body.query_id = params.queryId;

	return { url, headers, body };
}

/** The secret half of a database token, which a response could echo on its own. */
function tokenSecrets(token: string): string[] {
	const match = /^hdbg_[^_]+_(.+)$/.exec(token);

	return match ? [token, match[1]] : [token];
}

export class GraphDirectResource {
	private readonly known: string[];

	constructor(private readonly config: GraphDirectConfig) {
		this.known = tokenSecrets(config.token);
	}

	/** Exact credentials to scrub from any text bound for the model. */
	get secrets(): readonly string[] {
		return this.known;
	}

	/** The request this query would send, without sending it. */
	request(params: DirectQueryParams): DirectRequest {
		return directRequest(this.config, params);
	}

	/**
	 * Run one page of a query. Exactly one attempt: see the file comment for why
	 * nothing here is retried.
	 */
	query(params: DirectQueryParams, opts?: { signal?: AbortSignal }): Promise<DirectQueryPage> {
		const req = this.request(params);
		const deadlineMs = (this.config.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS) * 1000;

		return withRetries<DirectQueryPage>({
			path: QUERY_PATH,
			safety: "unsafe",
			budget: { deadlineMs, maxRetries: 0 },
			signal: opts?.signal,
			known: this.known,
			attempt: (signal) => this.attempt(req, signal),
		});
	}

	private async attempt(req: DirectRequest, signal: AbortSignal): Promise<DirectQueryPage> {
		try {
			const response = await fetch(req.url, {
				method: "POST",
				headers: req.headers,
				body: JSON.stringify(req.body),
				signal,
				// The engine never redirects. Following one would send the token to
				// wherever the redirect points.
				redirect: "error",
			});

			const text = await readCapped(response);
			let parsed: unknown;

			try {
				parsed = text === "" ? null : JSON.parse(text);
			} catch {
				// The engine answers an unreadable body with a bare 422 string, and a
				// proxy in front of it can answer with HTML. Both are shown as text.
				parsed = text;
			}

			if (!response.ok) {
				throw responseError(QUERY_PATH, response.status, parsed, this.known, response.headers, engineHint(response.status, parsed));
			}

			return decodePage(parsed, this.known);
		} catch (err) {
			if (err instanceof HydraWrapperError) throw err;

			throw translateError(QUERY_PATH, err, this.known);
		}
	}
}

/** The response body as text, refusing one past the cap instead of buffering it. */
async function readCapped(response: Response): Promise<string> {
	const declared = Number(response.headers.get("content-length"));

	if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
		await response.body?.cancel();
		throw responseTooLarge();
	}

	if (!response.body) return "";

	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;

	for (;;) {
		const { done, value } = await reader.read();

		if (done) break;
		total += value.byteLength;

		if (total > MAX_RESPONSE_BYTES) {
			await reader.cancel();
			throw responseTooLarge();
		}

		chunks.push(value);
	}

	return Buffer.concat(chunks).toString("utf8");
}

function responseTooLarge(): HydraWrapperError {
	return new HydraWrapperError(
		`Hydra DB ${QUERY_PATH} → ERR: the response is over ${MAX_RESPONSE_BYTES / (1024 * 1024)} MiB. ` +
			"Lower max_rows, or return fewer or smaller columns.",
		QUERY_PATH,
	);
}

// --- Error guidance ---

/** The engine's error envelope: `{"error": {"code": ..., "message": ...}}`. */
const engineError = z.object({
	error: z.object({ code: z.string().optional(), message: z.string().optional() }),
});

function errorCode(body: unknown): { code?: string; message?: string } {
	const parsed = engineError.safeParse(body);

	return parsed.success ? parsed.data.error : {};
}

/** Whether a refusal says the token may only read. */
function isReadOnlyRefusal(code: string | undefined, message: string | undefined, raw: unknown): boolean {
	const text = `${code ?? ""} ${message ?? ""} ${typeof raw === "string" ? raw : ""}`.toLowerCase();

	return /read[-_ ]?only|write[s]? (are |is )?not (permitted|allowed)|not permitted to write/.test(text);
}

/**
 * What to do about an engine refusal, appended to the formatted error.
 *
 * Every hint says whether sending the same request again can help, because a
 * model's default after an error is to retry, and for most of these it cannot.
 */
export function engineHint(status: number, body: unknown): string | undefined {
	const { code, message } = errorCode(body);

	if (status === 401) {
		return (
			"The graph database token was not accepted: it is missing, invalid, revoked or expired. " +
			"Issue a new token for this database and set it as HYDRADB_GRAPH_TOKEN (or the " +
			"X-HydraDB-Graph-Token header). Sending the query again with the same token fails the same way."
		);
	}

	if (status === 403 && isReadOnlyRefusal(code, message, body)) {
		return (
			"This token is read-only, so the engine refused a query that writes, and nothing was written. " +
			"Context graphs are read-only. Run reads only, or use a read_write token for a graph " +
			"database you own. Do not send this query again with the same token."
		);
	}

	if (status === 403) {
		return (
			"This token does not grant the request: it names a database or collection other than " +
			"the one the token is bound to, or the token is read-only and the query writes. Nothing " +
			"was changed. Check the graph namespace and collection settings, or use the token issued " +
			"for that database. Do not send the same request again."
		);
	}

	if (status === 400 && code === "invalid_request") {
		return "The engine refused the query before running it, so nothing changed. Fix the Cypher and send it again.";
	}

	if (status === 408 || code === "query_timeout") {
		return (
			"The query ran out of time on the engine. Narrow it: a tighter LIMIT, fewer hops in a " +
			"variable-length pattern, or a more selective MATCH. A write that timed out may have " +
			"been partly applied; check before running it again."
		);
	}

	if (status === 413) {
		return "The request body is over the engine's limit. Send the rows in smaller batches.";
	}

	if (status === 429 || code === "resource_exhausted") {
		return (
			"An engine limit was reached: the page size, the batch size, or a per-query budget " +
			"(the message names which). Lower max_rows, batch the write, or narrow the query."
		);
	}

	if (status === 422) {
		return "The engine could not read the request body. This is a client fault; report it rather than retrying.";
	}

	if (status === 500 && code === "internal") {
		return (
			"The engine failed internally. An unknown cell is one cause it reports this way: " +
			"check HYDRADB_GRAPH_CELL against the cell the database was issued with."
		);
	}

	return undefined;
}

// --- Response decoding ---

type Row = Record<string, unknown>;

function isRecord(value: unknown): value is Row {
	return value != null && typeof value === "object" && !Array.isArray(value);
}

/** A page of typed rows, as the row objects the `/byog` path returns. */
function decodePage(raw: unknown, known: readonly string[]): DirectQueryPage {
	if (!isRecord(raw) || !Array.isArray(raw.columns) || !Array.isArray(raw.rows)) {
		throw unexpectedShape(QUERY_PATH, "an object with `columns` and `rows` arrays", raw, known);
	}

	const columns = raw.columns;
	const badColumn = columns.findIndex((name) => typeof name !== "string");

	if (badColumn !== -1) {
		throw unexpectedShape(
			QUERY_PATH,
			`column names (column ${badColumn} is not a string)`,
			columns[badColumn],
			known,
		);
	}

	const rows: GraphRow[] = raw.rows.map((cells, index) => {
		if (!Array.isArray(cells) || cells.length !== columns.length) {
			throw unexpectedShape(
				QUERY_PATH,
				`row ${index} as an array of ${columns.length} cell(s)`,
				cells,
				known,
			);
		}

		const row: GraphRow = {};

		for (const [i, name] of (columns as string[]).entries()) row[name] = decodeCell(cells[i]);

		return row;
	});

	const nextCursor = typeof raw.next_cursor === "number" ? raw.next_cursor : null;
	const queryId = typeof raw.query_id === "string" ? raw.query_id : "";

	if (nextCursor != null && queryId === "") {
		// A cursor is unusable without the query id it belongs to, so a page
		// that offers one without the other cannot be continued.
		throw unexpectedShape(QUERY_PATH, "a `query_id` alongside `next_cursor`", raw.query_id, known);
	}

	return {
		columns: columns as string[],
		rows,
		queryId,
		nextCursor,
		readEpoch: typeof raw.read_epoch === "number" ? raw.read_epoch : null,
		bookmark: typeof raw.bookmark === "string" ? raw.bookmark : null,
	};
}

/** Tags whose `value` is already the plain JSON value. */
const SCALAR_TAGS = new Set([
	"vertex_id",
	"integer",
	"float",
	"boolean",
	"string",
	"big_integer",
	"date",
	"local_time",
	"zoned_time",
	"local_datetime",
	"zoned_datetime",
	"duration",
	"decimal",
	"bytes",
]);

/**
 * One typed cell as a plain value.
 *
 * Nodes and relationships become the flat objects the `/byog` path returns
 * (`{id, labels, ...properties}` and `{id, relation, source_node_id,
 * target_node_id, ...properties}`), which is what the renderer recognises.
 * A tag this file does not know is passed through as the typed cell itself,
 * so a new engine type reads as itself rather than as something else.
 */
export function decodeCell(cell: unknown): unknown {
	if (!isRecord(cell) || typeof cell.type !== "string") return cell;

	const { type, value } = cell;

	if (type === "null") return null;

	if (SCALAR_TAGS.has(type)) return value;

	if (type === "list") return Array.isArray(value) ? value.map(decodeCell) : value;

	if ((type === "map" || type === "record") && isRecord(value)) {
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, decodeCell(v)]));
	}

	if (type === "node" && isRecord(value)) {
		return {
			...decodeProperties(value.properties, decodeCell),
			id: value.id,
			labels: Array.isArray(value.labels) ? value.labels : [],
		};
	}

	if (type === "relationship" && isRecord(value)) {
		return {
			...decodeProperties(value.properties, decodeCell),
			id: value.id ?? null,
			relation: value.relationship_type,
			source_node_id: value.start_node_id,
			target_node_id: value.end_node_id,
		};
	}

	if (type === "path" && isRecord(value)) return decodePath(value);

	return cell;
}

function decodeProperties(properties: unknown, decode: (value: unknown) => unknown): Row {
	if (!isRecord(properties)) return {};

	return Object.fromEntries(Object.entries(properties).map(([k, v]) => [k, decode(v)]));
}

/**
 * A stored property inside a path, which the engine serialises as a tagged
 * enum (`{"String": "Ada"}`, `{"Integer": 3}`, `{"Date": 19000}`) rather than as
 * a typed cell. Dates are epoch days.
 */
function decodeStoredProperty(value: unknown): unknown {
	if (!isRecord(value)) return value;
	const entries = Object.entries(value);

	if (entries.length !== 1) return value;
	const [tag, inner] = entries[0]!;

	if (tag === "Date" && typeof inner === "number") {
		return new Date(inner * 86_400_000).toISOString().slice(0, 10);
	}

	if (tag === "List" && isRecord(inner)) {
		const list = Object.values(inner)[0];

		return Array.isArray(list) ? list.map(decodeStoredProperty) : [];
	}

	if (/^[A-Z]/.test(tag)) return Array.isArray(inner) ? inner.map(decodeStoredProperty) : decodeStoredProperty(inner);

	return value;
}

/** A path cell, as the `{nodes, edges}` shape the renderer draws as `(a)-[:R]->(b)`. */
function decodePath(value: Row): unknown {
	const nodes = Array.isArray(value.nodes) ? value.nodes : [];
	const relationships = Array.isArray(value.relationships) ? value.relationships : [];

	return {
		nodes: nodes.map((node) =>
			isRecord(node)
				? {
						...decodeProperties(node.properties, decodeStoredProperty),
						id: node.id,
						labels: Array.isArray(node.labels) ? node.labels : [],
					}
				: node,
		),
		edges: relationships.map((rel) =>
			isRecord(rel)
				? {
						...decodeProperties(rel.properties, decodeStoredProperty),
						id: rel.id ?? null,
						relation: rel.edge_type,
						source_node_id: rel.src,
						target_node_id: rel.dst,
					}
				: rel,
		),
	};
}
