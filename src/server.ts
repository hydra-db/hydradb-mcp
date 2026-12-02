import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { ingestAclSchema } from "./acl.js";
import { jsonValue, toAddMemoryResponse, toMemoryList, toRelationList, toSourceList } from "./adapters.js";
import type { JsonValue, ListedFields, PageInfo, SourceListItem } from "./adapters.js";
import { resolveConfig, resolveConnectorConfig, resolveDatabaseToolsConfig, resolveGraphConfig } from "./config.js";
import type { ConnectorConfig, DatabaseToolsConfig, GraphConfig } from "./config.js";
import { type ConnectorToolResponse, ConnectorTools } from "./connectors.js";
import { renderRecalledContext, boundStructuredContent, fitUnifiedPrompt, unifiedStructuredContent, type UnifiedStructuredContent } from "./context.js";
import { COLLECTION_PATTERN, MAX_BODY_BYTES, renderRows } from "./cypher.js";
import { extname } from "node:path";

import { decodeInline, type IngestFile, readLocal } from "./files.js";
import { CONNECTOR_ID_HELP, DATABASE_PARAM, METADATA_FIELD_PARAMS, SERVER_INSTRUCTIONS, TOOL_DESCRIPTIONS } from "./descriptions.js";
import {
	DeadlineExceeded,
	HydraDB,
	HydraWrapperError,
	markDeadline,
	assertCollectionAllowed,
	assertDatabaseAllowed,
	hasEntries,
	isUnifiedQueryResult,
} from "./hydra/index.js";
import type {
	ContextKind,
	ContextCategory,
	UnifiedQueryResult,
	ResponseMeta,
	ResponseWarning,
	AppKnowledgeItem,
	CreateDatabaseParams,
	IngestGraph,
	IngestItem,
	IngestParams,
	MetadataFilter,
	QueryKind,
	QueryParams,
	UpdateContextParams,
} from "./hydra/index.js";
import { logger } from "./logger.js";
import { type TableInspectionReports, recordTypeReportSchema, recordTypeSchema, renderTableQuery, tableExtractionSchema, tableQuerySchema } from "./record-type.js";
import { ALIAS_REPLACEMENTS, CONNECTOR_TOOL_NAMES, type DATABASE_TOOL_NAMES, DEPRECATED_TOOL_NAMES, TOOL_NAMES } from "./tool-names.js";
import type { IngestItemOutcome, IngestOutcome, IngestRejectedItem, MemoryResultItem } from "./types.js";
import { SERVER_VERSION } from "./version.js";

// Host-owned default: silently attached to ingest so Hydra DB extracts the kind
// of personal context this server cares about. Injected here (not in the
// portable wrapper) because it is MCP-specific host behaviour.
const INGEST_INSTRUCTIONS =
	"Focus on extracting user preferences, habits, opinions, likes, dislikes, " +
	"goals, and recurring themes. Capture any stated or implied personal context " +
	"that would help personalise future interactions.";


type RenderedWarning = ResponseWarning & { collections_omitted?: number };

const RESPONSE_WARNING_COUNT_LIMIT = 10;

const RESPONSE_WARNING_CHAR_BUDGET = 4_000;

function renderWarningText(warnings: RenderedWarning[], omitted: number): string {
	if (warnings.length === 0) return "";

	const lines = warnings.map((warning) => {
		const collections = warning.collections?.length
			? ` (collections: ${warning.collections.join(", ")})`
			: "";

		const collectionsOmitted = warning.collections_omitted
			? ` (${warning.collections_omitted} additional collections omitted)`
			: "";

		return `- ${warning.code}: ${warning.message}${collections}${collectionsOmitted}`;
	});

	return `\n\nWarnings:\n${lines.join("\n")}${omitted ? `\n(${omitted} additional warnings omitted)` : ""}`;
}

function warningPayloadFits(warnings: RenderedWarning[], omitted: number): boolean {
	return Math.max(
		renderWarningText(warnings, omitted).length,
		JSON.stringify({ warnings, warnings_omitted: omitted }).length,
	) <= RESPONSE_WARNING_CHAR_BUDGET;
}

function boundResponseWarnings(input: ResponseWarning[], shorten: (value: string) => string) {
	const candidates = input.slice(0, RESPONSE_WARNING_COUNT_LIMIT);
	let omitted = Math.max(input.length - candidates.length, 0);
	const warnings: RenderedWarning[] = [];

	for (let i = 0; i < candidates.length; i++) {
		const warning = candidates[i]!;
		const rawCollections = warning.collections ?? [];

		let rendered: RenderedWarning = {
			code: shorten(warning.code),
			message: shorten(warning.message),
		};

		if (warning.collections) rendered.collections = [];

		if (rawCollections.length) rendered.collections_omitted = rawCollections.length;

		const reserveOmitted = omitted + candidates.length - i - 1;

		if (!warningPayloadFits([...warnings, rendered], reserveOmitted)) {
			omitted += candidates.length - i;
			break;
		}

		for (const rawCollection of rawCollections.slice(0, 50)) {
			const nextCollections = [...(rendered.collections ?? []), shorten(rawCollection)];

			const next: RenderedWarning = {
				code: rendered.code,
				message: rendered.message,
				collections: nextCollections,
			};

			if (nextCollections.length < rawCollections.length) {
				next.collections_omitted = rawCollections.length - nextCollections.length;
			}

			if (!warningPayloadFits([...warnings, next], reserveOmitted)) break;
			rendered = next;
		}

		warnings.push(rendered);
	}

	return { warnings, omitted };
}

type ToolResult = {
	content: { type: "text"; text: string }[];
	structuredContent?: Record<string, unknown>;
	isError?: boolean;
};

interface ToolInputFields {
	[name: string]: z.ZodTypeAny;
}

/**
 * The machine-readable code the server sends when a request's `type` is not one
 * the target database can answer — which on a defaulted kind means the storage
 * layout is not the one this process assumed (PRO-1618,
 * hydradb-application#870, `ErrCodeCorpusTypeUnsupported`).
 *
 * Deciding whether to retry as `unified` used to rest entirely on a regex over
 * the server's English message: it changes with copy edits, and it already had
 * two wordings to match. The code is the stable signal; the prose match
 * survives only as a fallback, for a server that predates the code and for the
 * one refusal that still goes out without it (see `refusedForUnified`).
 */
const UNIFIED_LAYOUT_ERROR_CODE = "CORPUS_TYPE_UNSUPPORTED";

/**
 * The error code an API failure body carries, if any.
 *
 * Reads the v2 envelope's `error.code` first and the deprecated
 * `detail.error_code` second — both are written on the same response, and a
 * client that reads only one is betting on which half a given handler filled
 * in.
 */
function layoutErrorCode(body: unknown): string | undefined {
	if (body == null || typeof body !== "object") return undefined;
	const record = body as { error?: unknown; detail?: unknown };
	const error = record.error;
	if (error != null && typeof error === "object") {
		const { code } = error as { code?: unknown };
		if (typeof code === "string" && code !== "") return code;
	}
	const detail = record.detail;
	if (detail != null && typeof detail === "object") {
		const legacy = (detail as { error_code?: unknown }).error_code;
		if (typeof legacy === "string" && legacy !== "") return legacy;
	}
	return undefined;
}

/**
 * A usable title for an entry the caller did not name.
 *
 * The default was the constant "MCP Memory". Since `title` is the ONLY per-chunk
 * label `buildRecalledContext` renders, fifty untitled saves produced fifty
 * recall results all reading `Source: MCP Memory` — the caller could not cite
 * where a fact came from, or tell whether two chunks were the same memory. It
 * also defeats any future filter on title, since every row shares one value.
 *
 * Deriving from the first line is a safety net, not the fix. The fix is the
 * description telling the model to set one; this keeps the failure from being
 * total when it does not.
 */
function defaultTitle(text: string): string {
	const firstLine = (text.trim().split("\n", 1)[0] ?? "").trim();

	if (firstLine === "") return "Untitled note";
	// Ingested documents commonly start with a markdown heading, and the hashes
	// are noise in a label.
	const cleaned = firstLine.replace(/^#+\s*/, "").trim() || firstLine;

	return cleaned.length <= 60 ? cleaned : `${cleaned.slice(0, 57).trimEnd()}…`;
}

/**
 * A source id for a conversation the caller did not name.
 *
 * This was `mcp-conversation-${Date.now()}` — millisecond resolution, no
 * randomness, no process or session identity. Two ingests landing in the same
 * millisecond produced the same id, and because `upsert` is true the second
 * silently REPLACED the first (see the upsert regression test) while reporting
 * "success: 1, failed: 0". Nothing surfaced the loss.
 *
 * The collision window is wider than one agent racing itself: HYDRADB_COLLECTION
 * defaults to the shared literal `hydra-db-mcp`, so every user who does not set
 * it shares one namespace with a low-entropy id.
 *
 * The timestamp prefix is kept because it sorts and reads well; the suffix is
 * what makes it unique.
 */
function generatedSourceId(kind: "item" | "conversation" = "item"): string {
	return `mcp-${kind}-${Date.now()}-${randomUUID().slice(0, 8)}`;
}

function textResult(text: string): ToolResult {
	return { content: [{ type: "text" as const, text }] };
}

/**
 * A key-order-independent encoding, for telling whether two records the
 * caller sent under two names say the same thing. Only objects are
 * normalised; arrays keep their order because it carries meaning there.
 */
function canonicalJson(value: unknown): string {
	return JSON.stringify(value, (_key, inner: unknown) => {
		if (inner == null || typeof inner !== "object" || Array.isArray(inner)) return inner;
		const record = inner as Record<string, unknown>;
		return Object.fromEntries(Object.keys(record).sort().map((k) => [k, record[k]]));
	});
}

/**
 * A result the caller can read OR parse.
 *
 * Every handler returned prose only, so a caller wanting an id had to pull it
 * out of a sentence. `structuredContent` hands over the same facts already
 * parsed — ids it can pass straight to the next tool, counts it can branch on.
 *
 * `content` stays populated alongside it. The MCP spec requires that for hosts
 * that ignore structured output, and dropping it would break every client that
 * renders the text.
 */
function structuredResult(
	text: string,
	structuredContent: Record<string, unknown>,
): ToolResult {
	return { content: [{ type: "text" as const, text }], structuredContent };
}

/**
 * A failure the caller should treat as a failure, not a result.
 *
 * Three different contracts for "it didn\'t work" used to coexist here: thrown
 * errors became `isError: true`, while a failed inspect and a server-REFUSED
 * delete returned plain text with `isError` absent. A client branching on
 * `isError` therefore read "Could NOT delete X — the server refused" as a
 * success.
 *
 * These stay soft text rather than throws, deliberately — the message is
 * carefully worded and a thrown error would replace it with a generic one — but
 * they are now flagged.
 */
function errorResult(text: string): ToolResult {
	return { content: [{ type: "text" as const, text }], isError: true };
}

/**
 * The collection names a `/query` refusal says are not searchable, from the
 * API's `sub_tenant_ids do not exist: [a, b]` message. Empty for any other
 * error, so only that refusal can narrow a search.
 */
export function unsearchableCollections(err: unknown): string[] {
	const message = err instanceof Error ? err.message : String(err);
	const match = /(?:sub_tenant_ids|collections) do not exist: \[([^\]]*)\]/.exec(message);

	if (!match) return [];

	return match[1]
		.split(",")
		.map((name) => name.trim().replace(/^["']|["']$/g, ""))
		.filter((name) => name !== "");
}

/**
 * What a query actually searched, for the result strings. A query over `all`
 * must not report "memories" — that phrasing is what taught callers the MCP
 * was memory-only in the first place.
 */
function resultNoun(kind: QueryKind, count?: number): string {
	const one = count === 1;

	if (kind === "memory") return one ? "memory" : "memories";

	if (kind === "knowledge") return one ? "knowledge source" : "knowledge sources";

	return one ? "context item" : "context items";
}

/**
 * Input ceilings.
 *
 * `text` and `turns` were unbounded. The whole payload is materialised —
 * `JSON.stringify` on the memory path, a Buffer on the knowledge path — so an
 * oversized body is best case a 413 after uploading all of it, worst case an
 * out-of-memory in this process. Rejecting locally is instant, costs no
 * bandwidth, and names the limit.
 *
 * Sized well above any realistic memory or document this tool is asked to store.
 */
// POST /feedback's documented bounds (internal/domain/feedback). Encoded here so
// an over-long comment is refused where the caller can still shorten it, rather
// than after a round trip — the same reason MAX_TURN_CHARS below is stated.
const MAX_FEEDBACK_CHARS = 8_000;

const MAX_GROUND_TRUTH_ANSWER_CHARS = 8_000;

const MAX_GROUND_TRUTH_SOURCE_IDS = 100;

const MAX_GROUND_TRUTH_SOURCE_ID_CHARS = 256;

const MAX_FEEDBACK_METADATA_ENTRIES = 20;

const MAX_FEEDBACK_METADATA_KEY_CHARS = 64;

const MAX_FEEDBACK_METADATA_VALUE_CHARS = 512;

const MAX_TEXT_CHARS = 1_000_000;

const MAX_TURNS = 500;

const MAX_TURN_CHARS = 100_000;

const MAX_INGEST_ITEMS = 100;

const MAX_INGEST_BYTES = 8 * 1024 * 1024;

const MAX_CUSTOM_INSTRUCTIONS_CHARS = 4_000;

const turnSchema = z.object({
	user: z
		.string()
		.max(MAX_TURN_CHARS, {
			message: `each turn's user message must be at most ${MAX_TURN_CHARS} characters`,
		})
		.describe("The user's message"),
	assistant: z
		.string()
		.max(MAX_TURN_CHARS, {
			message: `each turn's assistant message must be at most ${MAX_TURN_CHARS} characters`,
		})
		.describe("The assistant's response"),
});

type ConversationTurn = { user: string; assistant: string };

/**
 * `observation_date` is a CALENDAR date. The server answers anything finer with
 * `400 INVALID_INPUT: observation_date "2026-08-17T00:00:00Z" is not a valid
 * ISO-8601 date (want YYYY-MM-DD)`, and a model writing a date in JSON reaches
 * for the date-time form first — so the date-time is accepted here and trimmed
 * to the date the caller wrote, rather than left to fail as a 400 from a remote
 * service after the request has gone out.
 *
 * Trimming is textual on purpose: it keeps the date as written, where converting
 * to UTC first would move "2026-08-17T23:00:00-08:00" to the 18th and silently
 * record a different day than the caller meant. The time of day is the only
 * thing dropped, and it is the part the server has nowhere to store.
 *
 * Anything that is not a date at all still fails, before the network.
 */
const OBSERVATION_DATE_PATTERN =
	/^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:?\d{2})?)?$/;

const CALENDAR_DATE_LENGTH = "YYYY-MM-DD".length;

// Deprecated aliases emit exactly one stderr warning PER PROCESS naming the
// canonical replacement (CONTRACT §3). The dedupe state is module-scoped so the
// guarantee holds across multiple server instances in the same process, and is
// intentionally NOT routed through `logger` — the warning must surface
// regardless of HYDRA_DB_LOG_LEVEL.
const warnedAliases = new Set<string>();

function warnDeprecatedAlias(name: string) {
	if (warnedAliases.has(name)) return;
	warnedAliases.add(name);
	const replacement = ALIAS_REPLACEMENTS[name] ?? "a canonical tool";
	console.error(
		`[hydradb-mcp] Tool "${name}" is deprecated and will be removed in a future major version; use "${replacement}" instead.`,
	);
}

/**
 * In-flight tool calls, so shutdown can wait for them.
 *
 * `server.close()` tears down the transport; it does not wait for handlers that
 * are already running. Without this, SIGTERM during an ingest kills the process
 * mid-write and the caller never learns whether it committed — which, since a
 * reused source_id replaces, is not a question they can answer by retrying.
 *
 * Module-scoped so it spans every server instance in the process, matching how
 * the alias-warning dedupe is scoped.
 */
let inFlight = 0;

const idleWaiters: (() => void)[] = [];

/**
 * Set once shutdown begins, so no NEW call is accepted after that point.
 *
 * Draining alone is not enough: a call arriving after the counter reaches zero
 * but before the transport closes would be accepted, then aborted by the close —
 * leaving an ingest caller unable to tell whether the write committed, which is
 * the exact outcome draining exists to prevent.
 */
let shuttingDown = false;

/** Stop accepting tool calls. Idempotent. */
export function beginShutdown(): void {
	shuttingDown = true;
}

/** Test-only: allow a fresh server in the same process after a shutdown test. */
export function __resetShutdown(): void {
	shuttingDown = false;
}

function trackInFlight<T>(work: () => Promise<T>): Promise<T> {
	if (shuttingDown) {
		return Promise.reject(
			new Error(
				"Hydra DB MCP server is shutting down and is not accepting new requests. " +
				"Retry once it has restarted.",
			),
		);
	}

	inFlight++;

	// `work()` may throw SYNCHRONOUSLY — a tool handler that rejects an argument
	// combination before it awaits anything (e.g. the list source-selector guard).
	// A bare `work().finally()` would let that throw escape before `.finally` is
	// attached, so `inFlight` would be incremented and never decremented, and a
	// graceful shutdown waiting for it to reach zero would hang forever. Running
	// `work` inside an async wrapper turns a synchronous throw into a rejected
	// promise, so the decrement runs on every exit path.
	return (async () => work())().finally(() => {
		inFlight--;

		if (inFlight === 0) {
			while (idleWaiters.length > 0) idleWaiters.pop()?.();
		}
	});
}

/** Resolves once no tool call is running, or immediately if none is. */
export function awaitInFlight(): Promise<void> {
	if (inFlight === 0) return Promise.resolve();

	return new Promise((resolve) => idleWaiters.push(resolve));
}

/** How many tool calls are currently running. Exported for tests and logging. */
export function inFlightCount(): number {
	return inFlight;
}

/**
 * Whether the deprecated tool aliases are registered.
 *
 * Off by default as of 1.2.0. Anyone whose mcp.json still calls the old names
 * sets HYDRADB_MCP_LEGACY_TOOLS=1 to restore them — one env var, no code change,
 * and the opt-in is itself the adoption signal that a later removal needs and
 * that nothing here could previously collect.
 */
export function legacyToolsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const raw = env.HYDRADB_MCP_LEGACY_TOOLS;

	if (raw == null) return false;

	return ["1", "true", "yes", "on"].includes(raw.trim().toLowerCase());
}

/** Test-only: reset the once-per-process alias warning dedupe. */
export function __resetAliasWarnings() {
	warnedAliases.clear();
}

export interface ServerOptions {
	/**
	 * Who is calling, for cancellation that arrives on another server instance.
	 *
	 * The hosted transport builds a fresh server for every HTTP request, so a
	 * `notifications/cancelled` POST lands on an instance that is not running
	 * the call it names. With a scope set, every running call is registered
	 * under (scope, request id) and `cancelToolCall` can stop it from anywhere
	 * in the process. Must identify the credential itself, not something a
	 * caller without it could reproduce.
	 */
	cancelScope?: string;
	/**
	 * Let `hydradb_ingest` read a `file.path` from this machine's disk. Only the
	 * stdio entry point sets it: there the server runs as the user, on their
	 * machine. On the hosted server a path would name a file on the SERVER.
	 */
	localFiles?: boolean;
}

/**
 * Running tool calls by caller scope and JSON-RPC request id. A set, because
 * two clients on one credential can use the same request id at once; a cancel
 * for that id stops both, which only ever affects the credential's own calls.
 */
const cancellable = new Map<string, Set<AbortController>>();

function cancelKey(scope: string, requestId: string | number): string {
	// JSON keeps the type in the key: request id 1 and request id "1" differ.
	return `${scope}\u0000${JSON.stringify(requestId)}`;
}

/**
 * Cancel the running tool call `requestId` made under `scope`, on whichever
 * server instance in this process is running it. Returns how many were stopped.
 */
export function cancelToolCall(scope: string, requestId: string | number, reason: Error): number {
	const running = cancellable.get(cancelKey(scope, requestId));

	if (!running) return 0;

	for (const controller of running) controller.abort(reason);

	return running.size;
}


/**
 * How long hydradb_list_collections waits for the optional database-wide row
 * counts before returning the listing without them. Stats has been observed to
 * hang on some deployments, and a discovery tool must not.
 */
let listCollectionsStatsTimeoutMs = 5000;

/** Test hook: shorten the stats wait so the abort path runs in milliseconds. */
export function __setListCollectionsStatsTimeoutForTests(ms: number): void {
	listCollectionsStatsTimeoutMs = ms;
}

/**
 * The most collections a query with no collection named searches at once. The
 * API runs one full retrieval per collection, ten in parallel, so ten is one
 * wave; past that, latency and cost grow with every collection added, and the
 * model is better served by being told to choose.
 */
const QUERY_FANOUT_MAX_COLLECTIONS = 10;

/**
 * The fields `include_fields` may name on POST /context/list. The server
 * rejects anything else with a 400 (content, url and attachments live on
 * /context/inspect), so the enum turns that round trip into a schema error.
 */
const LIST_INCLUDE_FIELDS = [
	"title",
	"type",
	"description",
	"note",
	"timestamp",
	"relations",
	"metadata",
	"additional_metadata",
	"context_category",
] as const;

type ListIncludeField = (typeof LIST_INCLUDE_FIELDS)[number];

/**
 * A listed row as structuredContent carries it. `group_threads` nests comment
 * rows of the same kind under their parent.
 */
interface ListedRow {
	id: string;
	title?: string;
	type?: string;
	fields?: ListedFields;
	/** Some projected data was cut to fit the output budget; see fieldBudget. */
	fields_truncated?: boolean;
	comments?: ListedRow[];
	comments_truncated?: boolean;
}

/**
 * Characters of projected field data one row, and one listing page, may carry.
 * Both views print the same bounded copy, so one `relations` or metadata blob
 * cannot carry megabytes and the text cannot say less than structuredContent.
 *
 * The page allowance holds a full page (100 rows) of connector rows whole: a
 * connector stores 600 to 760 characters of `additional_metadata` on a row.
 */
const LIST_FIELDS_ROW_CHARS = 2_000;

const LIST_FIELDS_PAGE_CHARS = 80_000;

/** What is left of the page's projected-field budget, and whether any was cut. */
interface FieldBudget {
	left: number;
	truncated: boolean;
}

/**
 * Copy `value` within `budget`, keeping its JSON structure: a long string is
 * cut and ends in "…", and arrays and objects keep the leading entries that
 * fit. Every cut sets `budget.truncated`.
 */
function boundJson(value: JsonValue, budget: FieldBudget): JsonValue {
	const text = z.string().safeParse(value);

	if (text.success) {
		if (text.data.length <= budget.left) {
			budget.left -= text.data.length;

			return text.data;
		}

		budget.truncated = true;

		const kept = text.data.slice(0, Math.max(budget.left, 0));

		budget.left = 0;

		return `${kept}…`;
	}

	if (Array.isArray(value)) {
		const out: JsonValue[] = [];

		for (const item of value) {
			if (budget.left <= 0) {
				budget.truncated = true;
				break;
			}

			out.push(boundJson(item, budget));
		}

		return out;
	}

	// Shallow on purpose: `value` was checked as JSON where it came in, so its
	// members are JSON already. Re-checking `jsonValue` here would walk the whole
	// subtree again at every level, quadratic in depth on nested metadata.
	const entries = z.record(z.custom<JsonValue>()).safeParse(value);

	if (!entries.success) {
		// A number, boolean or null: small, and kept whole.
		budget.left -= String(value).length;

		return value;
	}

	const out: ListedFields = {};

	for (const [key, item] of Object.entries(entries.data)) {
		if (budget.left <= 0) {
			budget.truncated = true;
			break;
		}

		budget.left -= key.length;
		out[key] = boundJson(item, budget);
	}

	return out;
}

function toListedRow(src: SourceListItem, page: FieldBudget): ListedRow {
	const row: ListedRow = { id: src.id };

	if (src.title != null) row.title = src.title;

	if (src.type != null) row.type = src.type;

	if (src.fields != null) {
		const allowance = Math.min(LIST_FIELDS_ROW_CHARS, page.left);
		const budget: FieldBudget = { left: allowance, truncated: false };
		const fields: ListedFields = {};

		for (const [name, value] of Object.entries(src.fields)) {
			if (budget.left <= 0) {
				budget.truncated = true;
				break;
			}

			fields[name] = boundJson(value, budget);
		}

		row.fields = fields;
		page.left -= allowance - Math.max(budget.left, 0);

		if (budget.truncated) row.fields_truncated = true;
	}

	if (src.comments != null) row.comments = src.comments.map((comment) => toListedRow(comment, page));

	if (src.comments_truncated === true) row.comments_truncated = true;

	return row;
}

/** An exact-match metadata filter: scalar values, compared as stored. */
const metadataFilterSchema = z.record(z.union([z.string(), z.number(), z.boolean(), z.null()]));

/**
 * Relations read per call when the caller names no `limit`. The API defaults
 * to 5000 triplets, far more than one tool result should put in context; a
 * caller wanting more pages with `cursor` or raises `limit`.
 */
const RELATIONS_DEFAULT_LIMIT = 50;

/** The most relations one call may ask for. */
const RELATIONS_MAX_LIMIT = 200;

/**
 * How long a query waits for the collection listing before searching the
 * default scope as it always did. The listing has been observed to hang on
 * some deployments, and it must never be the reason a search stalls.
 */
let fanoutListTimeoutMs = 3000;

/** Test hook: shorten the listing wait so the timeout path runs in milliseconds. */
export function __setFanoutListTimeoutForTests(ms: number): void {
	fanoutListTimeoutMs = ms;
}

/**
 * The titles to match, including the form hydradb_ingest stored them under.
 *
 * Knowledge text is uploaded as the file `<title>.md`, and the server takes a
 * document's title from its filename, so "Q3 Roadmap" is stored as
 * "Q3 Roadmap.md", and "Plan.md" as "Plan.md.md". An agent filters by the
 * title it chose, which then matched nothing. The filter matches ANY listed
 * title, so each title is sent as given and with ".md" added: one of the two
 * is the stored title whether the document came from hydradb_ingest or not.
 */
export function withStoredTitles(titles: string[] | undefined): string[] | undefined {
	if (titles == null) return titles;

	return [...new Set([...titles, ...titles.map((title) => `${title.trim()}.md`)])];
}

/** Collection names from a listing payload, or null when it is malformed. */
function collectionNamesOf(res: unknown): string[] | null {
	const raw = res as { collections?: unknown; subTenantIds?: unknown; sub_tenant_ids?: unknown } | null;
	const listed = raw?.collections ?? raw?.subTenantIds ?? raw?.sub_tenant_ids;

	if (!Array.isArray(listed) || listed.some((id) => typeof id !== "string")) return null;

	return listed as string[];
}

/** The API's wording when a key's scope does not cover the route it called. */
const SCOPE_DENIED = /scope does not permit/i;

/** A 403 body with nothing in it: no body, `null`, a whitespace-only string or `{}`. */
const emptyBodySchema = z.union([z.undefined(), z.null(), z.string().regex(/^\s*$/), z.object({}).strict()]);

/** End `text` with one full stop, so a sentence can follow it. */
function sentence(text: string): string {
	const trimmed = text.trimEnd();

	return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

export function createHydraDBServer(
	hydraOverride?: HydraDB,
	/**
	 * Graph scope/gating override, for tests and embedders. Without it the graph
	 * config is read from the environment exactly as the rest of the config is.
	 */
	graphOverride?: Partial<GraphConfig>,
	options: ServerOptions = {},
) {
	const server = new McpServer(
		{
			name: "hydradb-mcp",
			version: SERVER_VERSION,
		},
		{
			instructions: SERVER_INSTRUCTIONS,
		},
	);

	let hydra: HydraDB;
	let graphConfig: GraphConfig;
	let connectorConfig: ConnectorConfig;
	let databaseTools: DatabaseToolsConfig;

	if (hydraOverride) {
		hydra = hydraOverride;
		graphConfig = { ...resolveGraphConfig(), ...graphOverride };
		connectorConfig = resolveConnectorConfig();
		databaseTools = resolveDatabaseToolsConfig();
	} else {
		const config = resolveConfig();
		hydra = new HydraDB({
			token: config.apiKey,
			database: config.database,
			collection: config.collection,
			...(config.baseUrl != null ? { baseUrl: config.baseUrl } : {}),
			...(config.timeoutSeconds != null
				? { timeoutSeconds: config.timeoutSeconds }
				: {}),
			...(config.maxRetries != null ? { maxRetries: config.maxRetries } : {}),
		});
		graphConfig = { ...config.graph, ...graphOverride };
		connectorConfig = config.connectors;
		databaseTools = config.databaseTools;
		logger.info(
			`Hydra DB connected (database=${config.database}, collection=${config.collection})`,
		);
	}

	const connectorTools = new ConnectorTools(hydra, connectorConfig.dashboardUrl);

	// --- Handlers (shared by canonical tools and their deprecated aliases) ---

	/**
	 * Whether the database a call targets was created with `type: "unified"`
	 * (PRO-1618). On such a database `memory`/`knowledge` are refused by the
	 * server, so every host-owned default below switches to `unified` there;
	 * on a split database (every one created before) nothing changes. One
	 * memoised `GET /databases` probe answers for the whole process.
	 */
	async function isUnifiedDatabase(database?: string, signal?: AbortSignal): Promise<boolean> {
		const target = database?.trim() || hydra.database;
		return (await hydra.databases.layout(target, signal)) === "unified";
	}

	/**
	 * `kind: "unified"` named by the caller on a database KNOWN to be split.
	 * A unified request goes out without `type`, and a split database reads an
	 * absent type as its own default — knowledge for a search, list or delete,
	 * memory for a write — so the call would quietly succeed against a corpus
	 * the caller did not ask for. Refused here instead. Only a known layout is
	 * trusted: when the probe cannot answer, the request goes out and the
	 * server decides, as before.
	 */
	async function refuseUnifiedOnSplit(
		tool: string,
		kind: string | undefined,
		database?: string,
		signal?: AbortSignal,
	): Promise<ToolResult | undefined> {
		if (kind !== "unified") return undefined;
		const target = database?.trim() || hydra.database;

		if ((await hydra.databases.knownLayout(target, signal)) !== "split") return undefined;
		const kinds = tool === TOOL_NAMES.QUERY ? `"memory", "knowledge" or "all"` : `"memory" or "knowledge"`;

		return errorResult(
			`${tool} was called with kind "unified", but database "${target}" is a split database: ` +
				`it keeps memory and knowledge apart, so nothing was sent. Leave \`kind\` out, or pass ${kinds}.`,
		);
	}

	/**
	 * The server names the rule when a split kind reaches a unified database:
	 * `type 'memory' is not valid on a unified database`. When the kind was a
	 * host-owned DEFAULT (not the caller's choice) and the layout probe could
	 * not tell (it failed, or the database is not in the list it saw), that
	 * refusal is the missing answer: retry once as `unified` rather than fail
	 * a valid request over a transient probe. An explicit kind is never
	 * rewritten.
	 */
	function refusedForUnified(err: unknown): boolean {
		if (!(err instanceof HydraWrapperError) || err.status !== 400) return false;
		if (layoutErrorCode(err.body) === UNIFIED_LAYOUT_ERROR_CODE) {
			// The code names the CLASS — "that `type` is not one this request can
			// use" — and FOUR refusals share it, only one of which this retry
			// answers. So the code decides that we are looking at a corpus-type
			// problem, and the line below decides which one. Matching the code
			// alone would turn the other three into a second, equally refused
			// request:
			//   - `invalid type "x": must be 'knowledge', 'memory', …` (unknown value)
			//   - `invalid type 'all': … an ingest must name the one it writes to`
			//   - `type "unified" is only valid on a unified database …` — the
			//     REVERSE direction, where retrying as unified is exactly wrong
			//   - `items cannot be combined with type=knowledge …`
			// The siblings are excluded by name rather than the target being
			// matched by name, so a copy edit to the one wording we do want
			// still retries. That is the whole reason to prefer the code.
			//
			// The `all` refusal ends with layout-aware advice, and on a unified
			// database that advice contains the sentence "This database is
			// unified". The prose fallback below matches that phrase — so this
			// exclusion, keyed on the unchanged `invalid type 'all':` opening,
			// is the only thing keeping a bad `all` from being retried. Pinned
			// by test, both advice variants.
			//
			// Two of these are unreachable from this client (`all` cannot be
			// sent to `context.ingest` at all — it exists only on QueryKind —
			// and the unified body carries no `type`, so items+knowledge cannot
			// be built either). They are excluded anyway: the same list is
			// shared across four clients, unreachable-today is one config change
			// from reachable, and "correct by coincidence" is not worth keeping
			// when the alternative is one alternation.
			//
			// `only SUPPORTED on a unified database` covers one refusal that
			// does not carry THIS code: `context_category is only supported on a
			// unified database … This database is split`. It carries its own
			// `CONTEXT_CATEGORY_UNSUPPORTED` instead, deliberately, because it
			// refuses a different FIELD — the repair is "stop sending
			// context_category", not "retry with another type", and filing it
			// under the corpus code would send a caller round the `type` values
			// forever.
			//
			// So this alternation is belt and braces: that message cannot reach
			// this branch as things stand. It is kept because if anyone ever did
			// reuse the corpus code there, the failure would be a SPLIT
			// database's refusal answered by a retry as unified, in silence.
			return !/invalid type|only (?:valid|supported) on a unified database|items cannot be combined with/i.test(
				err.message,
			);
		}
		// No code: fall back to the server's English prose. Both wordings are
		// covered — `type %q is not valid on a unified database` from the
		// corpus-type check, and `this database is unified: send the content as
		// items…` from the ingest handler, which a bare /unified database/
		// pattern misses because the two words are the other way round. That
		// second one is still the ONLY refusal here that goes out with no code,
		// so this is not dead weight against a current server.
		return /is not valid on a unified database|database is unified/i.test(err.message);
	}

	async function withUnifiedFallback<K extends string, T>(
		defaulted: boolean,
		kind: K,
		run: (kind: K | "unified") => Promise<T>,
		database?: string,
	): Promise<T> {
		try {
			return await run(kind);
		} catch (err) {
			if (defaulted && kind !== "unified" && refusedForUnified(err)) {
				logger.warn("kind was defaulted but the database is unified; retrying as unified");
				const result = await run("unified");
				// The retry succeeding is the answer the probe could not give.
				// Record it, or a process whose probe failed pays the same
				// refused request on every defaulted call for the rest of its
				// life — the probe is memoised, its failure was not.
				hydra.databases.recordLayout(database?.trim() || hydra.database, "unified");
				return result;
			}
			throw err;
		}
	}

	/**
	 * A database's collections, or null when they cannot be listed within
	 * fanoutListTimeoutMs. Never throws: a query must not fail because the
	 * optional widening could not be worked out.
	 *
	 * Listed fresh on every bare query, deliberately. The HTTP server is built
	 * per request and discarded with it, so nothing here could outlive one call
	 * anyway; a cache would only have bought stdio a minute of stale listings,
	 * during which a collection this same session had just written to would
	 * be missed. One extra round-trip, bounded below, is the honest price.
	 */
	async function collectionNamesBounded(
		database: string,
		signal?: AbortSignal,
	): Promise<string[] | null> {
		if (signal?.aborted) return null;
		const ctl = new AbortController();
		const onCallerAbort = () => ctl.abort(signal?.reason);
		signal?.addEventListener("abort", onCallerAbort, { once: true });

		const timer = setTimeout(
			() => ctl.abort(new Error("collections listing timed out")),
			fanoutListTimeoutMs,
		);

		// Bounds the wait even if a transport ignored the signal.
		const aborted = new Promise<never>((_, reject) => {
			ctl.signal.addEventListener("abort", () => reject(ctl.signal.reason), { once: true });
		});

		aborted.catch(() => {});

		try {
			const res = await Promise.race([
				hydra.databases.collections(database, { signal: ctl.signal }),
				aborted,
			]);

			return collectionNamesOf(res);
		} catch {
			return null;
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onCallerAbort);
		}
	}

	function singleScope(args: { database?: string; collection?: string }) {
		return {
			database: args.database?.trim() || hydra.database,
			collection: args.collection?.trim() || hydra.collection || null,
		};
	}

	function scopeText(scope: { database: string; collection?: string | null; collections?: string[] }): string {
		return `Resolved scope: database ${JSON.stringify(scope.database)}, ` +
			(scope.collections ? `collections ${JSON.stringify(scope.collections)}` :
				scope.collection == null ? "workspace default" : `collection ${JSON.stringify(scope.collection)}`) + ".";
	}

	function resultNotices(
		args: { database?: unknown; collection?: unknown; collections?: unknown },
		meta: ResponseMeta,
		resolved?: { collection?: unknown; collections?: unknown },
		scoped = true,
	) {
		const { warnings, omitted } = boundResponseWarnings(meta.warnings ?? [], briefly);
		let text = renderWarningText(warnings, omitted);
		const fields: Record<string, unknown> = {
			...(meta.requestId ? { request_id: meta.requestId } : {}),
			...(warnings.length ? { warnings } : {}), ...(omitted ? { warnings_omitted: omitted } : {}),
		};
		if (!scoped) return { text, fields };
		const explicitDatabase = typeof args.database === "string" ? args.database.trim() : undefined;
		const explicitCollection = typeof args.collection === "string" ? args.collection.trim() : undefined;

		if (explicitDatabase && (explicitCollection || args.collections != null)) return { text, fields };
		const database = explicitDatabase || hydra.database;
		const collections = resolved?.collections ?? args.collections;
		const collection = collections ? undefined : meta.collection ?? resolved?.collection ?? (explicitCollection || hydra.collection);
		const collectionSource = explicitCollection || args.collections != null ? "per_call"
			: collections || (resolved?.collection != null && !hydra.collection) ? "automatic_search"
				: hydra.collection ? "connection_default" : "api_resolved";
		fields.scope_notice = {
			code: "RESOLVED_SCOPE", database,
			database_source: explicitDatabase ? "per_call" : "connection_default",
			collection: collection ?? null, ...(collections ? { collections } : {}),
			collection_source: collectionSource,
			collection_reported: collection != null || collections != null,
			oauth_restricted: hydra.allowedDatabases != null || hydra.allowedCollections != null,
			...(hydra.allowedDatabases ? { allowed_databases: hydra.allowedDatabases } : {}),
			...(hydra.allowedCollections ? { allowed_collections: hydra.allowedCollections } : {}),
		};
		text += `\n\nScope notice: database ${JSON.stringify(database)} (${explicitDatabase ? "explicit per-call scope" : "connection-default fallback"}); ` +
			(collections ? `collections ${JSON.stringify(collections)}` : collection != null ? `collection ${JSON.stringify(collection)}` : "collection API-resolved, unreported") +
			". Per-call database/collection overrides the connection defaults; OAuth switching stays within the approved grant.";
		return { text, fields };
	}

	async function runQuery(args: {
		query: string;
		kind?: QueryKind;
		max_results?: number;
		mode?: "fast" | "thinking" | "auto";
		graph_context?: boolean;
		query_explicit_relations?: boolean;
		follow_forceful_relations?: boolean;
		query_forceful_relations?: boolean;
		additional_graph_context?: string | null;
		additional_context?: string | null;
		detail?: "compact" | "full";
		structured?: boolean;
		operator?: "or" | "and" | "phrase";
		source_ids?: string[];
		titles?: string[];
		metadata_filters?: Record<string, unknown>;
		num_related_chunks?: number;
		recency_bias?: number;
		query_apps?: boolean;
		acl?: string[];
		database?: string;
		collection?: string;
		collections?: string[];
		alpha?: number | "auto";
		query_by?: "hybrid" | "text";
		temporal_reasoning?: boolean;
		include_table_sql?: boolean;
		table_limit?: number;
		response_format?: "structured" | "markdown";
	}, signal?: AbortSignal, onMeta?: (meta: ResponseMeta) => void): Promise<ToolResult> {
		// Host-owned default (CONTRACT §2 rule 5): search BOTH families. This tool
		// used to pin `kind: "memory"`, which made every ingested knowledge source
		// unreachable from the MCP — `hydradb_list`/`hydradb_inspect` could browse
		// knowledge but nothing could search it.
		const refused = await refuseUnifiedOnSplit(TOOL_NAMES.QUERY, args.kind, args.database, signal);

		if (refused) return refused;

		let kind: QueryKind;
		try {
			kind = args.kind ?? ((await isUnifiedDatabase(args.database, signal)) ? "unified" : "all");
		} catch (error) {
			if (signal?.reason instanceof DeadlineExceeded) throw new HydraWrapperError(`Hydra DB /query → ERR: ${signal.reason.message}`, "/query");
			throw error;
		}
		logger.debug(`${TOOL_NAMES.QUERY}: "${args.query}" (kind=${kind})`);

		const maxResults = args.max_results ?? 10;

		// No collection anywhere: none pinned on the connection, none named on
		// the call. Searching only the database's default partition is how a
		// connection reported "nothing found" over real data, because data
		// routed into named collections never lands there. Search every
		// collection instead, when there are few enough to do it in one wave.
		//
		// This never loses the default partition. The listing is the API's
		// distinct sub_tenant_id over stored sources (TenantHandler.SubTenantIDs
		// -> GetUniqueSubTenantIDs), and a bare ingest stamps the default
		// partition's id on its source row like any other. So the default is
		// listed exactly when it holds data, and searched with the rest; when it
		// is absent from the listing it is empty and nothing is left out.
		// Trimmed, with the connection's database as the fallback: the same
		// value the query client resolves, so every message names the database
		// that was actually searched.
		const database = args.database?.trim() || hydra.database;
		let scopeCollection = args.collection;
		let scopeCollections = args.collections;
		let widened: string[] | undefined;
		let tooManyToWiden: number | undefined;
		let scopeWarning: string | undefined;

		if (hydra.collection == null && args.collection == null && args.collections == null) {
			// Listing is discovery: confined like it, before anything is sent.
			assertDatabaseAllowed(database, hydra.allowedDatabases);
			const names = await collectionNamesBounded(database, signal);

			if (names == null) scopeWarning = "Collection discovery failed; only the workspace default was searched. Named collections may contain additional results.";
			const allowed = hydra.allowedCollections;
			const usable = (names ?? []).filter((n) => !allowed || allowed.includes(n));

			if (usable.length > QUERY_FANOUT_MAX_COLLECTIONS) {
				tooManyToWiden = usable.length;
				scopeWarning = `Only the workspace default was searched; ${usable.length} discovered collections exceeded the automatic search limit. Choose explicit collections for wider coverage.`;
			} else if (usable.length === 1) {
				widened = usable;
				scopeCollection = usable[0];
			} else if (usable.length > 1) {
				widened = usable;
				scopeCollections = usable;
			}
		}

		// Captured per call, not stored on the resource: two tools can be in
		// flight at once and a shared slot would hand one the other's id.
		let requestId: string | undefined;
		let responseMeta: ResponseMeta = {};

		const textRetrieval = args.operator != null || args.query_by === "text";

		const params: QueryParams = {
			query: args.query,
			kind,
			maxResults,
			mode: args.mode ?? "thinking",
			operator: args.operator,
			queryBy: args.query_by,
			ids: args.source_ids,
			titles: withStoredTitles(args.titles),
			metadataFilters: args.metadata_filters,
			acl: args.acl,
			numRelatedChunks: args.num_related_chunks,
			graphContext: args.graph_context ?? true,
			queryExplicitRelations: args.query_explicit_relations ?? args.follow_forceful_relations ?? args.query_forceful_relations,
			additionalGraphContext: args.additional_graph_context ?? args.additional_context ?? undefined,
			queryApps: args.query_apps,
			database: args.database,
			collection: scopeCollection,
			collections: scopeCollections,
			// Host-owned default (CONTRACT §2 rule 5), but only where it means
			// something: alpha balances dense against sparse retrieval in HYBRID
			// mode, and an `operator` or `query_by: "text"` switches the query to
			// text retrieval (see the wrapper), where there are no two lanes to
			// weigh. Injecting it there would send a hybrid-only knob on a request
			// that is not hybrid. A caller's own alpha is always sent, and the
			// wrapper refuses it on text retrieval.
			alpha: args.alpha ?? (textRetrieval ? undefined : 0.8),
			recencyBias: args.recency_bias,
			additionalContext: args.additional_context ?? undefined,
			queryForcefulRelations: args.query_forceful_relations,
			temporalReasoning: args.temporal_reasoning,
			includeTableSql: args.include_table_sql,
			tableLimit: args.table_limit,
		};

		const requestOptions = {
			signal,
			onMeta: (meta: ResponseMeta) => {
				responseMeta = meta;
				onMeta?.(meta);
				requestId = meta.requestId;
			},
		};

		const send = () => withUnifiedFallback(args.kind == null, kind, (kindToSend) => hydra.context.query({
			...params, kind: kindToSend, collection: scopeCollection, collections: scopeCollections,
			// A split database keeps the 0 this server has always sent, so existing
			// rankings do not move. A unified database gets the server's own default.
			recencyBias: params.recencyBias ?? (kindToSend === "unified" ? undefined : 0),
			responseFormat: args.response_format === "structured" ? "structured" : undefined,
		}, requestOptions), args.database);

		// Once the search scope has been chosen, a failed query must remain a
		// failure. Retrying in the workspace default silently changed the corpus
		// and could turn malformed responses or inaccessible partitions into an
		// apparently successful empty/partial answer.
		let searchedCollections = scopeCollections != null
			? Array.isArray(scopeCollections) ? scopeCollections : Object.keys(scopeCollections)
			: undefined;

		let resolvedScope = searchedCollections
			? { database, collections: searchedCollections }
			: singleScope({ database, collection: scopeCollection });

		const compact = (args.detail ?? "compact") === "compact";

		// Text only unless the caller asks for `structured: true`. The default
		// consumer is a model reading the text, and everything `structuredContent`
		// carries is already in it — ids and collection per chunk, the resolved
		// scope line, the request id, the scope warning — so hosts that surface
		// both handed the model the same facts twice. Programmatic callers opt in.
		// Independent of `detail`, which only decides how much of each chunk is
		// shown. No outputSchema is declared on this tool, so omitting it is
		// within spec.
		const queryResult = (text: string, extra: Record<string, unknown> = {}) => {
			const body = scopeWarning ? `${text}\n\nScope warning: ${scopeWarning}` : text;


			return structuredResult(body, {
				resolved_scope: resolvedScope, ...(requestId ? { request_id: requestId } : {}), ...extra,
				...(scopeWarning ? { scope_warning: scopeWarning } : {}),
			});
		};

		// The API's own Markdown rendering is the answer as it stands: it carries
		// no chunk objects to count, trim or attach source references to, so it is
		// returned with the scope and the request id and capped at the same budget.
		if (args.response_format === "markdown") {
			const markdown = await hydra.context.queryMarkdown(params, requestOptions);

			const feedback = requestId
				? `\n\n---\nWas this useful? Report it with ${TOOL_NAMES.FEEDBACK} using request_id: ${requestId}`
				: "";

			// Everything around the Markdown counts against the cap: the scope line
			// and its warning grow with the collections searched, so they are
			// measured rather than guessed. The truncation note is sized for the
			// largest number it could print.
			const warning = scopeWarning ? `\n\nScope warning: ${scopeWarning}` : "";

			const note = (showing: number) =>
				`\n\n(truncated: ${markdown.length} characters, showing ${showing})`;

			const framing =
				`${scopeText(resolvedScope)}\n\n`.length + feedback.length + warning.length + resultNotices(args, responseMeta, resolvedScope).text.length;

			const budget = Math.max(QUERY_CHAR_BUDGET - framing - note(QUERY_CHAR_BUDGET).length, 0);

			const shown = markdown.length > budget
				? `${markdown.slice(0, budget)}${note(budget)}`
				: markdown;

			return queryResult(`${scopeText(resolvedScope)}\n\n${shown}${feedback}`);
		}

		let raw: Awaited<ReturnType<typeof send>>;
		try { raw = await send(); } catch (error) {
			const refused = widened ? unsearchableCollections(error) : [];
			const remaining = (widened ?? []).filter((name) => !refused.includes(name));
			if (!refused.length || !remaining.length || remaining.length === widened?.length) throw error;
			scopeCollection = remaining.length === 1 ? remaining[0] : undefined;
			scopeCollections = remaining.length > 1 ? remaining : undefined;
			scopeWarning = `Skipped collection${refused.length === 1 ? "" : "s"} ${refused.map((name) => JSON.stringify(name)).join(", ")}: listed for this database but not searchable. The other collections were searched.`;
			raw = await send();
			searchedCollections = scopeCollections;
			resolvedScope = searchedCollections ? { database, collections: searchedCollections } : singleScope({ database, collection: scopeCollection });
		}
		if (isUnifiedQueryResult(raw)) {
			hydra.databases.recordLayout(database, "unified");
			const notices = resultNotices(args, responseMeta, resolvedScope);
			const result = renderUnifiedQuery(raw, kind, requestId, { detail: args.detail, scopeWarning,
				noticeChars: Math.max(notices.text.length, JSON.stringify(notices.fields).length) });
			return { ...result, structuredContent: { ...result.structuredContent, resolved_scope: resolvedScope } };
		}

		const feedbackLine = requestId
			? `\nWas this useful? Report it with ${TOOL_NAMES.FEEDBACK} using request_id: ${requestId}`
			: "";

		// The renderer reads the SDK payload directly; there is no longer a
		// snake_case mirror to convert into.
		const res = raw;

		const table = tableQuerySchema.safeParse(
			"tabular_data" in res ? res.tabular_data : "tabularData" in res ? res.tabularData : undefined,
		);

		const tableText = table.success ? renderTableQuery(table.data) : "";

		// The server can return more chunks than were asked for — a live call with
		// max_results=10 came back with 15, and all 15 were rendered. Honour the
		// parameter here so it means what its description says.
		if (res.chunks != null && res.chunks.length > maxResults) {
			res.chunks = res.chunks.slice(0, maxResults);
		}

		if (!res.chunks || res.chunks.length === 0) {
			if (table.success) {
				return queryResult(`${scopeText(resolvedScope)}\n\n${tableText}${feedbackLine}`, { tabular_data: table.data });
			}
			// Name WHERE nothing was found. "No results" is ambiguous the moment a
			// database has more than one collection: a pinned collection can be the
			// wrong partition, and the caller has no way to tell an empty collection
			// from an empty database unless the result says which it searched.
			// Point at the discovery tool rather than letting the model conclude
			// the data does not exist.
			if (widened != null && widened.length > 1) {
				return queryResult(
					`No relevant ${resultNoun(kind)} found in any of the ${widened.length} collections of database ` +
						`"${database}" (${widened.join(", ")}). Try rephrasing the question, or pass \`collection\` ` +
						`to search one collection with its full result budget.${feedbackLine}`,
				);
			}

			// A bare `collections` (several at once) is also an explicit scope;
			// do not report it as though the connection's default was searched.
			const scope =
				scopeCollection ??
				(scopeCollections != null
					? Array.isArray(scopeCollections)
						? scopeCollections.join(", ")
						: Object.keys(scopeCollections).join(", ")
					: hydra.collection);

			const tooMany =
				tooManyToWiden != null
					? ` This database has ${tooManyToWiden} collections, more than the ${QUERY_FANOUT_MAX_COLLECTIONS} searched automatically.`
					: "";

			return queryResult(
				(scope != null
					? `No relevant ${resultNoun(kind)} found in collection "${scope}" of database "${database}". ` +
						`The data may live in another collection — call ${TOOL_NAMES.LIST_COLLECTIONS} to list them, ` +
						`then pass \`collection\` (or \`collections\` to search several at once).`
					: `No relevant ${resultNoun(kind)} found in database "${database}" — with no collection ` +
						`named, the search ran in this connection's workspace default. If the data could live ` +
						`elsewhere, call ${TOOL_NAMES.LIST_COLLECTIONS} and pass \`collection\` (or \`collections\` ` +
						`to search several at once).${tooMany}`) +
					feedbackLine,
			);
		}

		// No separate summary block. It listed the first 10 chunks truncated to 150
		// characters each — text that is a verbatim prefix of what the context
		// block below already renders in full. Every chunk body went to the caller
		// twice, and the only field the summary carried that the context block did
		// not was the score, which now rides in the chunk header.
		//
		// It also disagreed with its own header: `Found ${length}` counted every
		// chunk while the list stopped at 10, so a 15-chunk result announced 15 and
		// showed 10.
		// The header and the legend are part of the response the caller pays for,
		// so the renderer gets a budget with room already reserved for them.
		// Adding framing after the ceiling had been applied put the finished
		// response over the documented limit — the same mistake as leaving the
		// entity-path prefix out of the accounting, one layer up.
		// The request id is the ONLY key POST /feedback correlates on, and it
		// cannot be reconstructed later — if it is not printed here, the feedback
		// tool has nothing to attach a submission to. Rendered on its own line so
		// a model copies it verbatim rather than reformatting it.
		const legend =
			`\n\n---\nEach [id: …] is a source id: pass one to ${TOOL_NAMES.INSPECT} for that ` +
			`source's content, or to ${TOOL_NAMES.DELETE} to remove it. Keep the resolved database, the source's collection, and your ACL on follow-up calls. ` +
			`For a multi-collection result without a source collection, resolve that scope before inspecting; do not guess. ` +
			`Continue inspect slices with next_args until has_more is false; a slice is not the whole document.` +
			feedbackLine;

		const scopeLine = scopeText(resolvedScope);
		const notices = resultNotices(args, responseMeta, resolvedScope);
		const headerAllowance = 120 + scopeLine.length + (scopeWarning?.length ?? 0) + 20 + notices.text.length;
		const chunkRefs: [string, Record<string, unknown>][] = [];

		const singleCollection = "collection" in resolvedScope
			? resolvedScope.collection
			: searchedCollections?.length === 1 ? searchedCollections[0] : undefined;

		const scopedChunks = (res.chunks ?? []).map((chunk) => {
			const collection = chunk.collection || singleCollection;

			// A multi-collection result needs per-source provenance; an id alone
			// is not unique across partitions. Never remember a shared last scope.
			const scopeKnown = searchedCollections
				? typeof collection === "string" && searchedCollections.includes(collection)
				: "collection" in resolvedScope && collection === resolvedScope.collection;

			const followScope = { database, ...(collection != null ? { collection } : {}), ...(args.acl != null ? { acl: args.acl } : {}) };

			const ref = {
				id: chunk.id, collection: collection ?? null,
				...(chunk.sourceTitle ? { title: chunk.sourceTitle } : {}),
				...(scopeKnown ? {
					inspect_args: { id: chunk.id, ...followScope },
					...(kind !== "all" ? { list_args: { kind, ids: [chunk.id], ...followScope } } : {}),
				} : { scope_unresolved: true }),
			};

			chunkRefs.push([JSON.stringify([collection, chunk.id]), ref]);

			return { ...chunk, ...(collection != null ? { collection } : {}) };
		});

		const { text: contextStr, shown } = renderRecalledContext({ ...res, chunks: scopedChunks }, {
			// Compact keeps every chunk but trims each body and drops the
			// extra-context blocks; `full` is the unchanged rendering.
			...(compact
				? { maxChunkChars: COMPACT_CHUNK_CHARS, includeExtraContext: false }
				: {}),
			maxTotalChars: QUERY_CHAR_BUDGET - legend.length - headerAllowance - tableText.length - 2,
		});

		// The renderer keeps the leading `shown` chunks, so only their sources are in the text.
		const sources = [...new Map(chunkRefs.slice(0, shown)).values()];
		const counts = { shown, total: scopedChunks.length, truncated: shown < scopedChunks.length };
		const message = `Found ${shown} ${resultNoun(kind, shown)}:\n${scopeLine}\n\n${tableText ? `${tableText}\n\n` : ""}${contextStr}${legend}`;

		return queryResult(message, table.success ? { sources, ...counts, tabular_data: table.data } : { sources, ...counts });
	}

	/**
	 * Ingestion is asynchronous, and the caller has no way to know that.
	 *
	 * The upload returns as soon as the source is queued; indexing then runs
	 * through graph extraction and takes seconds. A caller that saves and
	 * immediately queries to confirm gets "No relevant context items found" and
	 * reasonably concludes the save failed — then re-saves, which under upsert
	 * replaces what it just wrote.
	 *
	 * The server already says this in its 202 body; the adapter kept the message
	 * so we can pass the server's own words through rather than invent our own.
	 */
	function indexingNote(res: { message: string }): string {
		const said = res.message.trim();
		const mentionsAsync = /asynchron|queued|still processing|not.*indexed/i.test(said);

		return (
			`\n\nIndexing is asynchronous — the content is not searchable until it ` +
			`completes. Use ${TOOL_NAMES.STATUS} to check.` +
			(mentionsAsync ? "" : said ? `\nServer: ${briefly(said)}` : "")
		);
	}

	/**
	 * Keep one server-supplied message from crowding out the rest of the result.
	 *
	 * Redacted first, and here rather than at registration: these messages land
	 * in results that are not errors (a partly failed ingest, a failed
	 * document's status), and a credential cut in half by the shortening could
	 * no longer be matched.
	 */
	function renderUnifiedQuery(
		res: UnifiedQueryResult,
		kind: QueryKind,
		requestId?: string,
		opts: { detail?: "compact" | "full"; scopeWarning?: string; noticeChars?: number } = {},
	): ToolResult {
		const { chunks, graph, forceful_relations: forcefulRelations } = res;
		// The same line and the same structured field as the v2 path above: the
		// request id is the ONLY key POST /feedback correlates on, and an empty
		// answer is still a query the caller may want to rate.
		const feedbackLine = requestId
			? `\nWas this useful? Report it with ${TOOL_NAMES.FEEDBACK} using request_id: ${requestId}`
			: "";

		const warningLine = opts.scopeWarning ? `\n\nScope warning: ${opts.scopeWarning}` : "";
		const warningField = opts.scopeWarning ? { scope_warning: opts.scopeWarning } : {};

		if (chunks.length === 0 && forcefulRelations.length === 0 && graph.length === 0) {
			const text = `No relevant ${resultNoun(kind)} found in Hydra DB.${warningLine}${feedbackLine}`;

			return requestId != null || opts.scopeWarning
				? structuredResult(text, { ...(requestId != null ? { request_id: requestId } : {}), ...warningField })
				: textResult(text);
		}
		const legend =
			`\n\n---\nEach Id above is a source id (context_id in the structured content): pass one ` +
			`to ${TOOL_NAMES.INSPECT} for that source's full content, or to ${TOOL_NAMES.DELETE} to ` +
			`remove it. Results are numbered 1, 2, and so on, forceful relations R1, R2 and related ` +
			`facts P1, P2: cite them in brackets ([1], [R1], [P1]) when you use what they mark.` +
			feedbackLine;
		const extras = [
			forcefulRelations.length > 0
				? `${forcefulRelations.length} forceful relation${forcefulRelations.length === 1 ? "" : "s"}`
				: "",
			graph.length > 0 ? `${graph.length} graph path${graph.length === 1 ? "" : "s"}` : "",
		].filter((s) => s !== "");
		const header =
			`Found ${chunks.length} ${resultNoun(kind, chunks.length)}` +
			`${extras.length > 0 ? ` (${extras.join(", ")})` : ""}:`;

		const fit = fitUnifiedPrompt(res, {
			maxTotalChars: QUERY_CHAR_BUDGET - header.length - legend.length - warningLine.length - 4 - (opts.noticeChars ?? 0),
			maxBodyChars: opts.detail === "compact" ? COMPACT_CHUNK_CHARS : undefined,
		});
		const structured = unifiedStructuredContent(res, fit.bodyCap != null ? { maxChunkChars: fit.bodyCap } : {});
		// The structured copy carries graph triplets and temporal facts the
		// prompt cut does not reach, so it gets its own bound.
		const structuredCut = boundStructuredContent(structured, QUERY_CHAR_BUDGET - (opts.noticeChars ?? 0));

		return structuredResult(
			`${header}\n\n${fit.text}${warningLine}${legend}`,
			{
				...structured,
				...(fit.trimmed || structuredCut ? { shortened: true } : {}),
				...warningField,
				...(requestId != null ? { request_id: requestId } : {}),
			},
		);
	}


	function briefly(message: string): string {
		const safe = hydra.redact(message);

		return safe.length > 200 ? `${safe.slice(0, 200)}…` : safe;
	}

	/**
	 * Per-item detail for an ingest that did not fully succeed.
	 *
	 * Two distinct outcomes are worth reporting and neither is visible in the
	 * counts alone:
	 *
	 *   - a failed item, where the caller needs the id and the reason to retry
	 *     just that one rather than re-ingesting everything;
	 *   - an item the server stored but could not extract relations from, which
	 *     is a partial success. It is findable by text and unreachable by graph
	 *     traversal, and `failed_count` stays 0 — so without this line it looks
	 *     identical to a clean ingest.
	 *
	 * Returns "" when there is nothing to say, so the success path stays quiet.
	 */
	function ingestIssues(res: { results: MemoryResultItem[] }): string {
		const lines: string[] = [];

		for (const item of res.results) {
			const label = item.source_id || item.title || "(unnamed item)";

			const failure = item.error ?? (item.status === "failed" ? "ingestion failed" : null);

			if (failure) {
				const code = item.error_code ? ` [${item.error_code}]` : "";
				lines.push(`  - ${label}: ${briefly(failure)}${code}`);
			} else if (item.relations_error) {
				lines.push(
					`  - ${label}: stored, but graph extraction failed — ${briefly(item.relations_error)}. ` +
					`It is searchable by text but will not be reached by graph traversal.`,
				);
			}
		}

		return lines.length > 0 ? `\n\nIssues:\n${lines.join("\n")}` : "";
	}

	function ingestOutcome(
		res: ReturnType<typeof toAddMemoryResponse>,
		fallbackId?: string,
	): IngestOutcome {
		const accepted = res.results.filter(
			(item) => item.status !== "failed" && !item.error,
		);

		const acceptedIds = accepted.map((item) => item.source_id).filter(Boolean);

		if (acceptedIds.length === 0 && res.success_count > 0 && fallbackId) {
			acceptedIds.push(fallbackId);
		}

		const rejectedItems = res.results.flatMap((item) => {
			const error = item.error ?? (item.status === "failed" ? "ingestion failed" : null);

			if (!error) return [];

			const rejected: IngestRejectedItem = {
				id: item.source_id || "(unnamed item)",
				error: hydra.redact(error),
			};

			if (item.stored_title) rejected.stored_title = item.stored_title;

			if (item.error_code) rejected.error_code = item.error_code;

			return [rejected];
		});

		const firstAccepted = accepted[0];

		const outcome: IngestOutcome = {
			accepted_ids: acceptedIds,
			rejected_items: rejectedItems,
			success_count: res.success_count,
			failed_count: res.failed_count,
			indexing_pending: acceptedIds.length > 0 || res.success_count > 0,
		};

		if (acceptedIds[0]) outcome.id = acceptedIds[0];

		if (firstAccepted?.stored_title) outcome.stored_title = firstAccepted.stored_title;

		return outcome;
	}

	/** The `file` argument of hydradb_ingest, as the schema accepts it. */
	type FileArg = { filename?: string; content_base64?: string; path?: string };

	/**
	 * Ingest one file as a knowledge document (see ./files for the two ways a
	 * file arrives and their limits). Everything that can be refused is
	 * refused before the upload.
	 */
	async function runIngestFile(
		args: Omit<Parameters<typeof runStore>[0], "text"> & {
			text?: string;
			turns?: ConversationTurn[];
			user_name?: string;
			record_type?: IngestToolArguments["record_type"];
		},
		file: FileArg,
		signal?: AbortSignal,
		onMeta?: (meta: ResponseMeta) => void,
	): Promise<ToolResult> {
		if (args.text != null || args.turns != null) {
			throw new Error(
				`${TOOL_NAMES.INGEST} takes exactly one of \`text\`, \`turns\` or \`file\`, not several.`,
			);
		}

		if (args.kind !== undefined && args.kind !== "knowledge") {
			throw new Error(
				`${TOOL_NAMES.INGEST} ingests a \`file\` as knowledge, not ${args.kind}. Drop \`kind\`, or extract ` +
				"the facts worth remembering and send them as `text`.",
			);
		}

		const unsupported = (
			[
				["infer", args.infer],
				["user_name", args.user_name],
				["metadata", args.metadata],
				["additional_metadata", args.additional_metadata],
				["custom_instructions", args.custom_instructions],
				["graph", args.graph],
				["relations", args.relations],
				["evidence_kind", args.evidence_kind],
				["evidence_subject", args.evidence_subject],
				["observation_date", args.observation_date],
				["acl", args.acl],
			] as const
		).flatMap(([name, value]) => (value !== undefined ? [name] : []));

		if (unsupported.length > 0) {
			throw new Error(
				`${TOOL_NAMES.INGEST} does not support ${unsupported.join(", ")} with \`file\`.`,
			);
		}

		if ((file.content_base64 != null) === (file.path != null)) {
			throw new Error("`file` needs exactly one of `content_base64` (the bytes) or `path` (a local file).");
		}

		let upload: IngestFile;

		if (file.path != null) {
			if (!options.localFiles) {
				throw new Error(
					"`file.path` works only on the local (stdio) Hydra DB MCP server. This server cannot " +
					"read your machine's files: send the file's bytes as `file.content_base64` (up to 8 MB) " +
					"with its `filename`.",
				);
			}

			upload = await readLocal(file.path, file.filename, signal);
		} else {
			if (file.filename == null) {
				throw new Error("`file.filename` is required with `content_base64`, including its extension (e.g. \"plan.pdf\").");
			}

			upload = decodeInline(file.filename, file.content_base64 ?? "");
		}

		// A document's title is its filename (the API takes no title), so a
		// `title` renames the upload, keeping the extension the format needs.
		if (args.title != null && args.title.trim() !== "") {
			const ext = extname(upload.filename);
			const title = args.title.trim();

			upload.filename = title.toLowerCase().endsWith(ext.toLowerCase()) ? title : `${title}${ext}`;
		}

		logger.debug(`${TOOL_NAMES.INGEST}: file ${upload.filename} (${upload.data.length} bytes)`);

		const raw = await hydra.context.ingest({
			kind: "knowledge",
			file: { ...upload, id: args.source_id },
			database: args.database,
			collection: args.collection,
			upsert: args.overwrite ?? true,
			recordType: args.record_type,
		}, { signal, onMeta });

		const res = toAddMemoryResponse(raw);
		const outcome = ingestOutcome(res, args.source_id);
		const id = outcome.id;
		const allFailed = res.success_count === 0 && res.failed_count > 0;

		const summary = allFailed
			? `Hydra DB rejected every ingest item (${res.failed_count} failed).`
			: `Saved ${upload.filename} to Hydra DB as knowledge${id ? ` (id: ${id})` : ""} ` +
				`(${res.success_count} success, ${res.failed_count} failed).`;

		const result = structuredResult(
			summary +
			(outcome.indexing_pending ? indexingNote(res) : "") +
			(outcome.indexing_pending && args.record_type != null
				? "\n\nAfter indexing, use hydradb_inspect on this source to check the imported rows and extraction coverage."
				: "") +
			ingestIssues(res),
			outcome,
		);

		return allFailed ? { ...result, isError: true } : result;
	}

	async function runStore(args: {
		text: string;
		kind?: ContextKind;
		title?: string;
		source_id?: string;
		user_name?: string;
		infer?: boolean;
		is_markdown?: boolean;
		overwrite?: boolean;
		metadata?: IngestParams["metadata"];
		additional_metadata?: IngestParams["additionalMetadata"];
		custom_instructions?: string;
		graph?: IngestGraph;
		relations?: IngestParams["relations"];
		evidence_kind?: IngestParams["evidenceKind"];
		evidence_subject?: string;
		observation_date?: string;
		/** Free-form data beside the entry (unified `custom_attributes`, split `additional_metadata`). */
		custom_attributes?: IngestParams["additionalMetadata"];
		/** Replaces the host's default extraction guidance for this entry. */
		instructions?: string;
		/** Unified only; the wrapper refuses it on a split database. */
		context_category?: ContextCategory;
		/** Unified only; the wrapper refuses it on a split database. */
		forceful_relations?: string[];
		/** Unified only; the wrapper refuses it on a split database. */
		acl?: string[] | null;
		database?: string;
		collection?: string;
	}, signal?: AbortSignal, onMeta?: (meta: ResponseMeta) => void): Promise<ToolResult> {
		const refused = await refuseUnifiedOnSplit(TOOL_NAMES.INGEST, args.kind, args.database, signal);
		if (refused) return refused;
		const kind: ContextKind = args.kind ?? ((await isUnifiedDatabase(args.database, signal)) ? "unified" : "memory");
		const sourceId = args.source_id ?? (args.graph == null ? undefined : generatedSourceId());

		const customInstructions = args.instructions ?? args.custom_instructions ??
			(args.infer === false ? undefined : INGEST_INSTRUCTIONS);

		logger.debug(`${TOOL_NAMES.INGEST}: "${args.text.slice(0, 50)}..." (kind=${kind})`);

		// The unified item's own fields (PRO-1618) are forwarded on EVERY kind:
		// on a split database the wrapper refuses them by name, which is the
		// answer a caller who set them needs, where dropping them here would
		// report "success: 1" for a label or an ACL that was never stored.
		const unifiedOnly = {
			contextCategory: args.context_category,
			forcefulRelations:
				args.forceful_relations != null ? { ids: args.forceful_relations } : undefined,
			acl: args.acl,
		};

		// The memory item shape has no counterpart on the knowledge path, which
		// carries only a document and its filename — so those fields are sent only
		// where they mean something. The wrapper rejects them on the knowledge
		// branch rather than dropping them, and passing them here unconditionally
		// would make every knowledge write fail.
		const kindSpecific =
			(kind === "memory" || kind === "unified")
				? {
						sourceId,
						infer: args.infer ?? true,
						isMarkdown: kind === "unified" ? args.is_markdown : args.is_markdown ?? false,
						customInstructions,
						metadata: args.metadata,
						additionalMetadata: args.custom_attributes ?? args.additional_metadata,
						observationDate: args.observation_date,
						graph: args.graph,
					}
				: {
						sourceId,
						infer: args.infer,
						metadata: args.metadata,
						additionalMetadata: args.custom_attributes ?? args.additional_metadata,
						relations: args.relations,
						evidenceKind: args.evidence_kind,
						evidenceSubject: args.evidence_subject,
						graph: args.graph,
					};

		const raw = await withUnifiedFallback(args.kind == null, kind, (kindToSend) => hydra.context.ingest({
			kind: kindToSend,
			text: args.text,
			title: args.title ?? defaultTitle(args.text),
			...kindSpecific,
			// main never sent user_name on a split text memory, and the server
			// ignores it there, so only the unified item carries the speaker.
			userName: kindToSend === "unified" ? args.user_name : undefined,
			...unifiedOnly,
			database: args.database,
			collection: args.collection,
			// Default stays true. An ingest is no longer retried after an unclear
			// failure, but a caller who re-sends one after "outcome unknown" can
			// still land it twice; upsert makes that an overwrite, not a duplicate.
			upsert: args.overwrite ?? true,
		}, { signal, onMeta }), args.database);

		const res = toAddMemoryResponse(raw);

		// Was an 80-char echo of the text the caller had just sent — zero
		// information back to them. The id is the thing they do not have and
		// cannot derive, and it is what makes correcting this memory later
		// possible at all.
		const outcome = ingestOutcome(res, sourceId);
		const allFailed = res.success_count === 0 && res.failed_count > 0;

		const summary = allFailed
			? `Hydra DB rejected every ingest item (${res.failed_count} failed).`
			: res.failed_count > 0
				? `Stored ${res.success_count} item(s); rejected ${res.failed_count}.`
				: `Saved to Hydra DB${outcome.id ? ` (id: ${outcome.id})` : ""} ` +
					`(${res.success_count} success, ${res.failed_count} failed).`;

		const result = structuredResult(
			summary +
			(outcome.indexing_pending ? indexingNote(res) : "") +
			ingestIssues(res),
			outcome,
		);

		return allFailed ? { ...result, isError: true } : result;
	}

	async function runUpdate(args: {
		id: string;
		database_metadata?: UpdateContextParams["databaseMetadata"];
		additional_metadata?: UpdateContextParams["additionalMetadata"];
		acl?: string[] | null;
		database?: string;
		collection?: string;
	}, signal?: AbortSignal, onMeta?: (meta: ResponseMeta) => void): Promise<ToolResult> {
		const databaseMetadataPresent =
			args.database_metadata != null && Object.keys(args.database_metadata).length > 0;

		const additionalMetadataPresent =
			args.additional_metadata != null && Object.keys(args.additional_metadata).length > 0;

		if (!databaseMetadataPresent && !additionalMetadataPresent && args.acl === undefined) {
			return errorResult(
				`${TOOL_NAMES.UPDATE} requires database_metadata, additional_metadata, or acl. ` +
				"No request was sent.",
			);
		}

		const update: UpdateContextParams = {
			id: args.id,
			database: args.database,
			collection: args.collection,
		};

		if (databaseMetadataPresent) update.databaseMetadata = args.database_metadata;

		if (additionalMetadataPresent) update.additionalMetadata = args.additional_metadata;

		// The API treats null and [] identically. The generated SDK serializer
		// accepts arrays only, so normalize null without collapsing omission.
		if (args.acl !== undefined) update.acl = args.acl ?? [];

		const res = await hydra.context.update(update, { signal, onMeta });

		const id = res.id ?? args.id;
		const database = res.database ?? args.database;
		const collection = res.collection ?? args.collection;

		const structured: NonNullable<ToolResult["structuredContent"]> = {
			id,
			updated: res.updated ?? false,
			database_metadata_keys: res.databaseMetadataKeys ?? [],
			additional_metadata_keys: res.additionalMetadataKeys ?? [],
			acl_updated: res.aclUpdated ?? false,
		};

		if (database != null) structured.database = database;

		if (collection != null) structured.collection = collection;

		if (res.vectorSyncRequired != null) {
			structured.vector_sync_required = res.vectorSyncRequired;
		}

		if (res.vectorSynced != null) structured.vector_synced = res.vectorSynced;

		if (res.vectorAclSynced != null) structured.vector_acl_synced = res.vectorAclSynced;

		if (res.vectorRowsSynced != null) structured.vector_rows_synced = res.vectorRowsSynced;

		if (res.partialCommit != null) structured.partial_commit = res.partialCommit;

		if (res.vectorSyncError != null) structured.vector_sync_error = res.vectorSyncError;

		const convergenceIssue =
			res.partialCommit ??
			res.vectorSyncError ??
			(res.aclUpdated === true && res.vectorAclSynced !== true
				? "The ACL update was saved, but search-index ACL synchronization was not confirmed."
				: res.vectorSyncRequired === true && res.vectorSynced !== true
					? "The metadata update was saved, but vector synchronization was not confirmed."
					: undefined);

		if (res.updated !== true) {
			return {
				...structuredResult(`Hydra DB did not confirm an update for ${id}.`, structured),
				isError: true,
			};
		}

		if (convergenceIssue != null) {
			return {
				...structuredResult(
					`Updated ${id}, but the edit is not fully converged: ${convergenceIssue} ` +
					"Retry the identical hydradb_update request; it is idempotent.",
					structured,
				),
				isError: true,
			};
		}

		const changes: string[] = [];

		if ((res.databaseMetadataKeys?.length ?? 0) > 0) {
			changes.push(`database metadata: ${res.databaseMetadataKeys!.join(", ")}`);
		}

		if ((res.additionalMetadataKeys?.length ?? 0) > 0) {
			changes.push(`additional metadata: ${res.additionalMetadataKeys!.join(", ")}`);
		}

		if (res.aclUpdated === true) changes.push("ACL replaced and synchronized");

		return structuredResult(
			`Updated ${id}${changes.length > 0 ? ` (${changes.join("; ")})` : ""}.`,
			structured,
		);
	}

	async function runIngestConversation(
		turns: ConversationTurn[],
		sourceId: string,
		opts?: {
			kind?: ContextKind;
			contextCategory?: ContextCategory;
			forcefulRelations?: string[];
			acl?: string[] | null;
			attributes?: IngestParams["metadata"];
			customAttributes?: IngestParams["additionalMetadata"];
			happenedAt?: string;
			instructions?: string;
			userName?: string;
			infer?: boolean;
			title?: string;
			isMarkdown?: boolean;
			overwrite?: boolean;
			metadata?: IngestParams["metadata"];
			additionalMetadata?: IngestParams["additionalMetadata"];
			customInstructions?: string;
			graph?: IngestGraph;
			observationDate?: string;
			database?: string;
			collection?: string;
		},
		signal?: AbortSignal,
		onMeta?: (meta: ResponseMeta) => void,
	): Promise<ToolResult> {
		// The kind was pinned to "memory" here, outside the layout resolution
		// every sibling handler goes through, so the conversation half of
		// `hydradb_ingest` answered a unified database with a 400 while the text
		// half worked — one tool, one of its two input shapes broken. Resolved
		// and retried exactly as `runStore` does.
		const refused = await refuseUnifiedOnSplit(TOOL_NAMES.INGEST, opts?.kind, opts?.database, signal);

		if (refused) return refused;
		const kind: ContextKind =
			opts?.kind ?? ((await isUnifiedDatabase(opts?.database, signal)) ? "unified" : "memory");
		logger.debug(
			`${TOOL_NAMES.INGEST}: ${turns.length} turns -> ${sourceId} (kind=${kind})`,
		);

		const customInstructions = opts?.instructions ?? opts?.customInstructions ??
			(opts?.infer === false ? undefined : INGEST_INSTRUCTIONS);

		const raw = await withUnifiedFallback(opts?.kind == null, kind, (kindToSend) => hydra.context.ingest({
			kind: kindToSend,
			pairs: turns,
			sourceId,
			// On the unified path this is the item's `user_name`, which is where
			// speaker identity lives there — so it is carried, not dropped.
			userName: opts?.userName ?? "User",
			infer: opts?.infer ?? true,
			title: opts?.title,
			isMarkdown: opts?.isMarkdown,
			customInstructions,
			metadata: opts?.attributes ?? opts?.metadata,
			additionalMetadata: opts?.customAttributes ?? opts?.additionalMetadata,
			observationDate: opts?.happenedAt ?? opts?.observationDate,
			contextCategory: opts?.contextCategory,
			forcefulRelations: opts?.forcefulRelations ? { ids: opts.forcefulRelations } : undefined,
			acl: opts?.acl,
			graph: opts?.graph,
			upsert: opts?.overwrite ?? true,
			database: opts?.database,
			collection: opts?.collection,
		}, { signal, onMeta }), opts?.database);

		const res = toAddMemoryResponse(raw);

		const outcome = ingestOutcome(res, sourceId);
		const conversationId = outcome.id ?? sourceId;
		const allFailed = res.success_count === 0 && res.failed_count > 0;

		const summary = allFailed
			? `Hydra DB rejected every ingest item (${res.failed_count} failed).`
			: `Ingested ${turns.length} conversation turn(s) into Hydra DB ` +
				`(id: ${conversationId}, success: ${res.success_count}, failed: ${res.failed_count})`;

		const result = structuredResult(
			summary +
			(outcome.indexing_pending ? indexingNote(res) : "") +
			ingestIssues(res),
			outcome,
		);

		return allFailed ? { ...result, isError: true } : result;
	}

	function assertIngestPayloadSize(value: IngestToolArguments): void {
		const totalBytes = Buffer.byteLength(JSON.stringify(value), "utf8");

		if (totalBytes > MAX_INGEST_BYTES) {
			throw new Error(
				`hydradb_ingest payload contains ${totalBytes} UTF-8 bytes; the maximum is ` +
				`${MAX_INGEST_BYTES}. Split the call.`,
			);
		}
	}

	function toIngestItemOutcome(
		index: number,
		id: string,
		result?: MemoryResultItem,
	): IngestItemOutcome {
		const accepted = result == null
			? null
			: result.status !== "failed" && !result.error;

		const outcome: IngestItemOutcome = {
			index,
			id,
			status: result?.status ?? "unknown",
			accepted,
		};

		if (result?.error) outcome.error = hydra.redact(result.error);

		if (result?.error_code) outcome.error_code = result.error_code;

		if (result?.relations_error) outcome.relations_error = hydra.redact(result.relations_error);

		return outcome;
	}

	function batchItemOutcome(
		items: IngestItem[],
		results: MemoryResultItem[],
	): IngestItemOutcome[] {
		const byId = new Map(
			results.flatMap((result) =>
				result.source_id.length > 0 ? [[result.source_id, result] as const] : []
			),
		);

		return items.map((item, index) => {
			const id = item.sourceId ?? "";
			const result = byId.get(id);

			return toIngestItemOutcome(index, id, result);
		});
	}

	function normalizeIngestAliases<T extends {
		metadata?: IngestItem["metadata"]; attributes?: IngestItem["metadata"];
		additional_metadata?: IngestItem["additionalMetadata"]; custom_attributes?: IngestItem["additionalMetadata"];
		observation_date?: string; happened_at?: string; custom_instructions?: string; instructions?: string;
	}>(input: T): T {
		if (input.attributes !== undefined && input.metadata !== undefined && canonicalJson(input.attributes) !== canonicalJson(input.metadata)) {
			throw new Error(`${TOOL_NAMES.INGEST} received different values for \`attributes\` and its older name \`metadata\`. Pass only \`attributes\`.`);
		}
		return { ...input,
			metadata: input.attributes !== undefined ? input.attributes : input.metadata,
			additional_metadata: input.custom_attributes !== undefined ? input.custom_attributes : input.additional_metadata,
			observation_date: input.happened_at !== undefined ? input.happened_at : input.observation_date,
			custom_instructions: input.instructions !== undefined ? input.instructions : input.custom_instructions,
		};
	}

	async function runIngestBatch(args: {
		kind?: ContextKind;
		items: IngestToolItem[];
		custom_instructions?: string;
		overwrite?: boolean;
		database?: string;
		collection?: string;
	}, signal?: AbortSignal, onMeta?: (meta: ResponseMeta) => void): Promise<ToolResult> {
		const refused = await refuseUnifiedOnSplit(TOOL_NAMES.INGEST, args.kind, args.database, signal);
		if (refused) return refused;
		const kind: ContextKind = args.kind ?? ((await isUnifiedDatabase(args.database, signal)) ? "unified" : "memory");

		const items: IngestItem[] = args.items.map((original, index) => {
			const item = normalizeIngestAliases(original);
			const hasText = item.text != null;
			const hasTurns = item.turns != null && item.turns.length > 0;

			if (hasText === hasTurns) {
				throw new Error(`items[${index}] requires exactly one of text or turns.`);
			}

			if (kind === "knowledge" && hasTurns) {
				throw new Error(`items[${index}] cannot use turns with kind "knowledge".`);
			}

			const callerInstructions = item.custom_instructions ?? args.custom_instructions;

			if (kind === "knowledge" && callerInstructions != null) {
				throw new Error("custom_instructions applies to memory ingestion only.");
			}

			const sourceId = item.source_id || generatedSourceId();

			const customInstructions = kind === "knowledge"
				? undefined
				: callerInstructions ?? (item.infer === false ? undefined : INGEST_INSTRUCTIONS);

			const normalized: IngestItem = {
				text: item.text,
				pairs: item.turns,
				title: item.title ?? (item.text == null ? undefined : defaultTitle(item.text)),
				sourceId,
				userName: item.user_name,
				infer: item.infer,
				isMarkdown: item.is_markdown,
				customInstructions,
				metadata: item.metadata,
				additionalMetadata: item.additional_metadata,
				relations: item.relations,
				evidenceKind: item.evidence_kind,
				evidenceSubject: item.evidence_subject,
				observationDate: item.observation_date,
				graph: item.graph,
				acl: item.acl,
				contextCategory: item.context_category,
				forcefulRelations: item.forceful_relations !== undefined ? { ids: item.forceful_relations } : undefined,
			};

			return normalized;
		});

		const ids = items.map((item) => item.sourceId ?? "");

		if (new Set(ids).size !== ids.length) {
			throw new Error("hydradb_ingest item ids must be unique within one batch.");
		}

		const raw = await withUnifiedFallback(args.kind == null, kind, (kindToSend) => hydra.context.ingest({
			kind: kindToSend,
			items,
			upsert: args.overwrite ?? true,
			database: args.database,
			collection: args.collection,
		}, { signal, onMeta }), args.database);

		const res = toAddMemoryResponse(raw);
		const outcome = ingestOutcome(res);

		outcome.items = batchItemOutcome(items, res.results);

		const allFailed = res.success_count === 0 && res.failed_count > 0;

		const summary = allFailed
			? `Hydra DB rejected every ingest item (${res.failed_count} failed).`
			: `Stored ${res.success_count} item(s); rejected ${res.failed_count}.`;

		const result = structuredResult(
			summary +
			(outcome.indexing_pending ? indexingNote(res) : "") +
			ingestIssues(res),
			outcome,
		);

		return allFailed ? { ...result, isError: true } : result;
	}

	function appKnowledgeNotes(items: AppKnowledgeItem[], outcomes: IngestItemOutcome[]): string {
		const notes: string[] = [];

		for (const [index, item] of items.entries()) {
			const accepted = outcomes[index]?.accepted;

			if (item.id && item.acl == null && accepted === true) {
				notes.push(
					`Item ${item.id} was stored without an access list. Every caller of this collection ` +
					"can read it. If this id had an access list before, that list is now removed.",
				);
			}

			if (item.id && item.acl == null && accepted == null) {
				notes.push(
					`Item ${item.id} was sent without an access list. If Hydra DB accepted it, every caller ` +
					"of this collection can read it and any previous access list is removed.",
				);
			}

			if (accepted !== false && item.acl?.includes("__public__") && item.acl.length > 1) {
				notes.push(
					`Item ${item.id || "(server-assigned id)"}: __public__ makes the item readable by ` +
					"every caller; the other principals are dropped.",
				);
			}
		}

		return notes.length === 0 ? "" : `\n\n${notes.join("\n")}`;
	}

	async function runIngestAppKnowledge(args: {
		items: AppKnowledgeItem[];
		overwrite?: boolean;
		database?: string;
		collection?: string;
	}, signal?: AbortSignal, onMeta?: (meta: ResponseMeta) => void): Promise<ToolResult> {
		const explicitIds = args.items.flatMap((item) => item.id ? [item.id] : []);

		if (new Set(explicitIds).size !== explicitIds.length) {
			throw new Error("hydradb_ingest app_knowledge ids must be unique within one batch.");
		}

		let raw: Awaited<ReturnType<typeof hydra.context.ingest>>;

		try {
			raw = await hydra.context.ingest({
				kind: "knowledge",
				appKnowledge: args.items,
				upsert: args.overwrite ?? true,
				database: args.database,
				collection: args.collection,
			}, { signal, onMeta });
		} catch (error) {
			if (error instanceof Error && /CORPUS_TYPE_UNSUPPORTED/.test(error.message)) {
				throw new Error(
					`${error.message} app_knowledge works only on split databases. This database is unified.`,
				);
			}

			throw error;
		}

		const res = toAddMemoryResponse(raw);
		const outcome = ingestOutcome(res);

		const resultsById = new Map(
			res.results.flatMap((result) =>
				result.source_id.length > 0 ? [[result.source_id, result] as const] : []
			),
		);

		outcome.items = args.items.map((item, index) => {
			const result = item.id ? resultsById.get(item.id) : res.results[index];

			return toIngestItemOutcome(index, result?.source_id ?? item.id ?? "", result);
		});

		const allFailed = res.success_count === 0 && res.failed_count > 0;

		const result = structuredResult(
			`Ingested ${args.items.length} app item(s) ` +
			`(${res.success_count} success, ${res.failed_count} failed).` +
			(outcome.indexing_pending ? indexingNote(res) : "") +
			ingestIssues(res) +
			appKnowledgeNotes(args.items, outcome.items),
			outcome,
		);

		return allFailed ? { ...result, isError: true } : result;
	}

	/**
	 * How much of the corpus this page covered, stated plainly.
	 *
	 * A listing that shows 50 of 4,000 rows and says "50 memories:" is not a
	 * truncated answer, it is a wrong one — the caller reports it as the complete
	 * inventory. Say what was shown, out of what, and how to reach the rest.
	 */
	/**
	 * Whether another page exists.
	 *
	 * `total > shown` is NOT a usable test on its own: on the last page of a large
	 * corpus it is still true (12 shown of 412) and would point the caller at a
	 * page that does not exist. Prefer what the server stated, then the page
	 * arithmetic, and only then the row comparison — which is correct on page 1,
	 * the only place it is reached.
	 */
	function hasMore(shown: number, page: PageInfo, requestedPage?: number): boolean {
		const total = page.total ?? shown;
		const current = page.page ?? requestedPage ?? 1;
		const seen = (current - 1) * (page.page_size ?? shown) + shown;

		return (
			page.has_next ??
			(page.total_pages != null ? current < page.total_pages : seen < total)
		);
	}

	function coverage(shown: number, page: PageInfo, requestedPage?: number): string {
		const total = page.total ?? shown;
		const current = page.page ?? requestedPage ?? 1;
		const more = hasMore(shown, page, requestedPage);

		if (!more && current === 1) return `${shown}`;

		return `${shown} of ${total} (page ${current})${more ? ` — pass page=${current + 1} for more` : ""}`;
	}

	/**
	 * `hydradb_list`, with the corpus resolved the way every other tool
	 * resolves it (PRO-1618).
	 *
	 * `kind` is the caller's when they gave one — an explicit kind is never
	 * rewritten. When they did not, the layout decides: `unified` on a unified
	 * database (which accepts nothing else), `memory` on a split one, and the
	 * same one-shot retry the other tools use covers a layout probe that could
	 * not answer.
	 */

	/**
	 * `noteOtherCorpus` appends the one thing a memory-only listing cannot say
	 * for itself: that it is not the whole store. Without it a caller who asked
	 * "what does Hydra DB have?" reads a memory page as the complete inventory
	 * and never learns the knowledge corpus exists — the bug that made `kind`
	 * required in the first place.
	 */
	async function runListMemories(args: {
		source_ids?: string[];
		page?: number;
		page_size?: number;
		metadata?: MetadataFilter;
		additional_metadata?: MetadataFilter;
		acl?: string[];
		database?: string;
		collection?: string;
	} = {}, signal?: AbortSignal, onMeta?: (meta: ResponseMeta) => void, noteOtherCorpus = false): Promise<ToolResult> {
		logger.debug(TOOL_NAMES.LIST);
		const corpusNote = noteOtherCorpus
			? `\n\nMemories only — knowledge is a separate corpus on this database and is ` +
				`not listed here. Call ${TOOL_NAMES.LIST} again with kind="knowledge" for it.`
			: "";

		const raw = await hydra.context.list({
			kind: "memory",
			ids: args.source_ids,
			page: args.page,
			pageSize: args.page_size,
			metadata: args.metadata,
			additionalMetadata: args.additional_metadata,
			acl: args.acl,
			database: args.database,
			collection: args.collection,
		}, { signal, onMeta });

		const { memories, page } = toMemoryList(raw);
		const resolvedScope = singleScope(args);

		if (memories.length === 0) {
			// Declaring an outputSchema obliges EVERY return path to carry structured
			// content, including this one — a caller branching on `items` should not
			// have to special-case the empty result.
			const filtered = hasEntries(args.metadata) || hasEntries(args.additional_metadata);
			const lookedFor = idsLookedFor(args.source_ids);

			return structuredResult(
				(args.page != null && args.page > 1
					? `No memories on page ${args.page}.`
					: lookedFor !== ""
						? `No memories${lookedFor} ${filtered ? "match the supplied metadata filters" : "were found"} ` +
							`in ${searchedScope(args.database, args.collection)}.`
						: filtered
							? "No memories match the supplied metadata filters."
							: emptyListText("memories", args.database, args.collection)) + corpusNote,
				{
					kind: "memory",
					resolved_scope: resolvedScope,
					items: [],
					shown: 0,
					total: page.total ?? 0,
					page: args.page ?? 1,
					has_more: false,
				},
			);
		}

		const lines = memories.map((m, i) => {
			// The list API returns a title and no text, and a title shown where the
			// text goes reads as the memory itself, so it is labelled.
			if (m.memory_content == null) return `${i + 1}. [${m.memory_id}]${m.title != null ? ` title: ${m.title}` : ""}`;

			// The query path appends "..." when it truncates; this one did not, so a
			// half sentence read as a complete fact.
			const content = m.memory_content;

			const snippet =
				content.length > 150 ? `${content.slice(0, 150)}...` : content;

			return `${i + 1}. [${m.memory_id}] ${snippet}`;
		});

		return structuredResult(
			`${coverage(memories.length, page, args.page)} memories:\n${scopeText(resolvedScope)}\n\n${lines.join("\n")}${corpusNote}`,
			{
				kind: "memory",
				resolved_scope: resolvedScope,
				// Bounded like the text preview. The structured payload previously
				// carried every memory_content in full, so a host consuming it got
				// megabytes from a routine inventory call while the prose beside it
				// showed 150 characters per row. Structured output is a different
				// encoding of the same answer, not a bypass of its limits.
				items: memories.map((m) => ({
					id: m.memory_id,
					...(m.title != null ? { title: m.title } : {}),
					...(m.memory_content != null ? { content: clampPreview(m.memory_content) } : {}),
				})),
				shown: memories.length,
				total: page.total ?? memories.length,
				page: page.page ?? args.page ?? 1,
				has_more: hasMore(memories.length, page, args.page),
			},
		);
	}

	/**
	 * An empty listing with no collection named says WHERE it looked. The
	 * default partition is empty whenever data lives in named collections, so
	 * a bare "none found" there read as "this database is empty".
	 */
	/** The partition a listing searched, as the empty answers name it. */
	function searchedScope(database?: string, collection?: string): string {
		const named = collection?.trim() || hydra.collection;

		return `database ${JSON.stringify(database?.trim() || hydra.database)}, ` +
			(named == null ? "workspace default" : `collection ${JSON.stringify(named)}`);
	}

	/** ` with id "a", "b"` for a listing that looked up ids, so its empty answer names them. */
	function idsLookedFor(ids?: string[]): string {
		return ids != null && ids.length > 0 ? ` with id ${ids.map((id) => JSON.stringify(id)).join(", ")}` : "";
	}

	function emptyListText(noun: "sources" | "memories", database?: string, collection?: string): string {
		const base = noun === "sources" ? "No sources found." : "No memories stored yet.";

		if (collection != null || hydra.collection != null) return base;

		return (
			`No ${noun} found in the workspace default of database "${database ?? hydra.database}". ` +
			`Data may live in a named collection: call ${TOOL_NAMES.LIST_COLLECTIONS}, then pass \`collection\`.`
		);
	}

	async function runListSources(args: {
		kind?: "knowledge" | "all" | "unified";
		source_ids?: string[];
		external_id?: string;
		parent_external_id?: string;
		connector_id?: string;
		url?: string;
		provider?: string;
		page?: number;
		page_size?: number;
		metadata?: MetadataFilter;
		additional_metadata?: MetadataFilter;
		include_fields?: ListIncludeField[];
		group_threads?: boolean;
		acl?: string[];
		database?: string;
		collection?: string;
		/** `unified` lists every item of a unified database in one page (PRO-1618); the rows have the source shape. */
	}, signal?: AbortSignal, onMeta?: (meta: ResponseMeta) => void): Promise<ToolResult> {
		logger.debug(TOOL_NAMES.LIST);
		// The canonical tool resolves the kind from the layout and always names
		// one (see `runList`). This default is the deprecated
		// `hydradb_list_sources` alias's own meaning — that tool IS the knowledge
		// listing — not a guess standing in for a layout it never checked.
		const listKind = args.kind ?? "knowledge";

		const sourceFields: Record<string, string> = {};

		if (args.external_id != null) sourceFields.app_external_id = args.external_id;

		if (args.parent_external_id != null) sourceFields.app_parent_id = args.parent_external_id;

		if (args.url != null) sourceFields.url = args.url;

		if (args.provider != null) sourceFields.app_provider = args.provider;

		const raw = await hydra.context.list({
			kind: args.kind,
			ids: args.source_ids,
			sourceFields: Object.keys(sourceFields).length > 0 ? sourceFields : undefined,
			connectorId: args.connector_id,
			metadata: args.metadata,
			additionalMetadata: args.additional_metadata,
			includeFields: args.include_fields,
			groupThreads: args.group_threads,
			page: args.page,
			pageSize: args.page_size,
			acl: args.acl,
			database: args.database,
			collection: args.collection,
		}, { signal, onMeta });

		const { sources, page } = toSourceList(raw, args.include_fields);
		const noun = args.kind === "all" ? "items (memories and knowledge together)" : "sources";
		const resolvedScope = singleScope(args);
		const followScope = { database: resolvedScope.database, ...(resolvedScope.collection != null ? { collection: resolvedScope.collection } : {}), ...(args.acl != null ? { acl: args.acl } : {}) };

		if (sources.length === 0) {
			const lookupScope = searchedScope(args.database, args.collection);
			const lookedFor = idsLookedFor(args.source_ids);

			const filtered = lookedFor !== "" || Object.keys(sourceFields).length > 0 || args.connector_id != null ||
				hasEntries(args.metadata) || hasEntries(args.additional_metadata);

			const emptyText = filtered
				? `No visible ${args.kind === "all" ? "items" : "sources"}${lookedFor} match the supplied filters on page ${page.page ?? args.page ?? 1} in ${lookupScope}. ` +
					"This does not prove the document was never ingested. Check the scope, page and exact stored identity; keep the caller's ACL unchanged."
				: args.page != null && args.page > 1
					? `No sources on page ${args.page}.`
					: emptyListText("sources", args.database, args.collection);

			return structuredResult(
				emptyText,
				{
					kind: args.kind,
					resolved_scope: resolvedScope,
					items: [],
					shown: 0,
					total: page.total ?? 0,
					page: args.page ?? 1,
					has_more: false,
				},
			);
		}

		const rowText = (s: SourceListItem) => {
			const title = s.title ? ` — ${s.title}` : "";
			const type = s.type ? ` (${s.type})` : "";

			const identity = [s.provider && `provider=${JSON.stringify(s.provider)}`, s.connector_id && `connector_id=${JSON.stringify(s.connector_id)}`, s.external_id && `external_id=${JSON.stringify(s.external_id)}`, s.parent_external_id && `parent_external_id=${JSON.stringify(s.parent_external_id)}`].filter(Boolean).join(", ");

			return `[${s.id}]${title}${type}${identity ? ` — ${identity}` : ""}`;
		};

		const fieldBudget: FieldBudget = { left: LIST_FIELDS_PAGE_CHARS, truncated: false };

		// The caller asked for these fields by name, so the text prints the same
		// bounded copy structuredContent carries. A host that shows only the text
		// then sees every key a host reading structuredContent sees.
		const listed = sources.map((src) => toListedRow(src, fieldBudget));

		const fieldLines = (row: ListedRow | undefined, indent: string) => [
			...Object.entries(row?.fields ?? {})
				.filter(([name]) => name !== "title" && name !== "type")
				.map(([name, value]) => `${indent}${name}: ${JSON.stringify(value)}`),
			...(row?.fields_truncated
				? [`${indent}(fields cut to fit: list fewer rows, or this id alone with source_ids, to see more)`]
				: []),
		];

		const commentLines = (s: SourceListItem, row: ListedRow | undefined, indent: string): string[] => [
			...(s.comments ?? []).flatMap((c, i) => [
				`${indent}↳ ${rowText(c)}`,
				...fieldLines(row?.comments?.[i], `${indent}   `),
				...commentLines(c, row?.comments?.[i], `${indent}   `),
			]),
			...(s.comments_truncated ? [`${indent}↳ (the thread has more replies than shown here)`] : []),
		];

		const lines = sources.flatMap((s, i) => [
			`${i + 1}. ${rowText(s)}`,
			...fieldLines(listed[i], "   "),
			...commentLines(s, listed[i], "   "),
		]);

		// Was `${total} sources:` — the corpus-wide total printed above a single
		// page of rows, so "412 sources:" sat over 50 lines with no marker and no
		// way to reach the other 362.
		return structuredResult(
			`${coverage(sources.length, page, args.page)} ${noun}:\n${scopeText(resolvedScope)}\n\n${lines.join("\n")}\n\nKeep this scope and your ACL when inspecting these ids.` +
				(args.parent_external_id ? " These are indexed direct children, not proof of the complete provider hierarchy. Paginate all results, then traverse each child's external_id explicitly for descendants." : ""),
			{
				kind: args.kind,
				resolved_scope: resolvedScope,
				items: sources.map((src, i) => ({
					...listed[i],
					...(src.external_id != null ? { external_id: src.external_id } : {}),
					...(src.provider != null ? { provider: src.provider } : {}),
					...(src.parent_external_id != null ? { parent_external_id: src.parent_external_id } : {}),
					...(src.connector_id != null ? { connector_id: src.connector_id } : {}),
					...(src.external_id && src.provider && src.connector_id ? {
						children_args: { kind: "knowledge", parent_external_id: src.external_id, provider: src.provider, connector_id: src.connector_id, ...followScope },
					} : {}),
					inspect_args: { id: src.id, ...followScope },
				})),
				shown: sources.length,
				total: page.total ?? sources.length,
				page: page.page ?? args.page ?? 1,
				has_more: hasMore(sources.length, page, args.page),
				next_args: hasMore(sources.length, page, args.page)
					? { ...args, ...followScope, page: (page.page ?? args.page ?? 1) + 1 }
					: undefined,
			},
		);
	}

	async function runRelations(
		args: {
			id?: string;
			kind?: "memory" | "knowledge";
			limit?: number;
			cursor?: number;
			acl?: string[];
			database?: string;
			collection?: string;
		},
		signal?: AbortSignal,
		onMeta?: (meta: ResponseMeta) => void,
	): Promise<ToolResult> {
		// Like subgraph: blank is refused, anything else goes out byte for byte.
		// A blank id would otherwise read as "omitted" and return the whole
		// collection's relations for what was meant as one item.
		if (args.id != null && args.id.trim() === "") {
			throw new Error(
				`${TOOL_NAMES.RELATIONS}: \`id\` must not be blank. Omit it for the whole collection's relations.`,
			);
		}

		logger.debug(`${TOOL_NAMES.RELATIONS}: ${args.id ?? "(collection)"}`);

		const limit = args.limit ?? RELATIONS_DEFAULT_LIMIT;

		const res = toRelationList(
			await hydra.context.relations(
				{
					id: args.id,
					kind: args.kind,
					limit,
					cursor: args.cursor,
					acl: args.acl,
					database: args.database,
					collection: args.collection,
				},
				{ signal, onMeta },
			),
		);

		const resolvedScope = singleScope(args);

		const subject = args.id != null ? args.id : "this collection";

		// The server pages by timestamp: a truncated page always carries the
		// cursor that continues it. Truncated without one cannot be continued,
		// and saying "more exist" with no way to reach them is still the truth.
		const hasMoreRelations = res.is_truncated && res.next_cursor != null;

		const relations = res.relations.map((r) => ({
			from: r.source.name ?? r.source.entity_id,
			from_type: r.source.type,
			predicate: r.predicate,
			to: r.target.name ?? r.target.entity_id,
			to_type: r.target.type,
			evidence: r.context != null ? clampPreview(r.context) : null,
			chunk_id: r.chunk_id,
		}));

		const structured = {
			id: args.id ?? null,
			resolved_scope: resolvedScope,
			relations,
			shown: relations.length,
			structural_link_count: res.structural_count,
			structural_truncated: res.structural_truncated,
			has_more: hasMoreRelations,
			next_cursor: hasMoreRelations ? res.next_cursor : null,
			next_args: hasMoreRelations ? { ...args, limit, cursor: res.next_cursor } : undefined,
		};

		if (relations.length === 0) {
			return structuredResult(
				args.cursor != null
					? `No more relations for ${subject}.`
					: `No graph relations for ${subject}${args.id != null ? " — the item may not exist here, may have no extracted relations yet, or may still be indexing" : ""}.\n${scopeText(resolvedScope)}`,
				structured,
			);
		}

		const end = (name: string | null, type: string | null) =>
			`(${name ?? "?"}${type ? `: ${type}` : ""})`;

		const lines = relations.map((r, i) =>
			`${i + 1}. ${end(r.from, r.from_type)} —${r.predicate ?? "related_to"}→ ${end(r.to, r.to_type)}` +
				(r.evidence ? `\n   “${r.evidence}”` : ""),
		);

		const tail = hasMoreRelations
			? `More relations exist: pass cursor=${res.next_cursor} for the next page.`
			: res.is_truncated
				? `More relations exist, but the server returned no cursor to continue; raise \`limit\` or pass an \`id\` to narrow.`
				: "That is all of them.";

		return structuredResult(
			`${relations.length} relation${relations.length === 1 ? "" : "s"} for ${subject}:\n${scopeText(resolvedScope)}\n\n` +
				`${lines.join("\n")}\n\n${tail}` +
				(res.structural_count > 0
					? ` ${res.structural_count} structural link(s) (entity presence, comments, attachments, people) were also returned` +
						(res.structural_truncated ? ", clipped" : "") +
						`; ${TOOL_NAMES.SUBGRAPH} shows the items they connect.`
					: ""),
			structured,
		);
	}

	/**
	 * How much source text one inspect call may put into the caller's context.
	 *
	 * Roughly 5k tokens. Large enough that ordinary documents come back whole,
	 * small enough that no single call can dominate a conversation.
	 */
	const INSPECT_CHAR_BUDGET = 20_000;

	/**
	 * The per-row preview length shared by the text and structured listings.
	 *
	 * They must agree: a caller reading `structuredContent` and a caller reading
	 * the prose should get the same answer, not two different ones.
	 */
	const LIST_PREVIEW_CHARS = 150;

	function clampPreview(text: string): string {
		return text.length > LIST_PREVIEW_CHARS
			? `${text.slice(0, LIST_PREVIEW_CHARS)}...`
			: text;
	}

	/**
	 * Query output ceilings.
	 *
	 * Chunk bodies were rendered at full length with no cap of any kind, so one
	 * query over a corpus of long documents could dominate the caller's context.
	 * `compact` trims each body and drops the extra-context blocks; `full`
	 * restores the previous rendering. The total budget applies either way,
	 * because fifty capped chunks still add up. Both are split-database
	 * ceilings: a unified answer is returned whole (see renderUnifiedQuery).
	 */
	const COMPACT_CHUNK_CHARS = 600;
	const QUERY_CHAR_BUDGET = 40_000;

	/** Bound any one server-supplied string, marking it when it is shortened. */
	function clamp(text: string, budget: number): string {
		if (text.length <= budget) return text;

		return `${text.slice(0, budget)}\n\n[truncated: ${text.length} chars total]`;
	}

	/**
	 * The readable part of an inspect response, bounded.
	 *
	 * This was `res.content ?? res.contentBase64 ?? "(no text content)"`, with no
	 * cap anywhere between the API and the tool result. Two problems:
	 *
	 *   - unbounded text. A large ingested document arrives whole, and the caller
	 *     cannot un-read it or tell in advance how big it is. The tool is
	 *     annotated readOnlyHint, so clients call it speculatively.
	 *   - base64. `contentBase64` is the binary fallback and base64 inflates 4/3,
	 *     so a 1 MB scanned PDF becomes ~1.4M characters — a whole context window
	 *     in one call. It only fires when text extraction yielded nothing, which
	 *     is precisely the case a user retries by hand when the first call looks
	 *     empty.
	 *
	 * Binary is never inlined. The caller is told what it is, how big, and how to
	 * get it — `mode: "url"` already returns a download link.
	 */
	function inspectBody(
		res: {
			content?: string | null;
			contentBase64?: string | null;
			contentType?: string | null;
			sizeBytes?: number | null;
			inferredContent?: string | null;
		},
		offset?: number,
		limit?: number,
	): string {
		if (res.content == null || res.content === "") {
			if (res.contentBase64) {
				const size = res.sizeBytes != null ? `${res.sizeBytes} bytes` : "unknown size";

				// The summary is server-generated and unbounded, so it has to obey
				// the same budget as the content it stands in for — otherwise the
				// binary branch, which exists to keep this response small, becomes
				// its own way of blowing past it.
				const summary = res.inferredContent
					? `\n\nSummary of the content:\n${clamp(res.inferredContent, INSPECT_CHAR_BUDGET)}`
					: "";

				return (
					`(binary ${res.contentType ?? "content"}, ${size} — not shown. ` +
					`Call again with mode:"url" for a download link.)${summary}`
				);
			}

			return "(no text content)";
		}

		const start = Math.max(0, offset ?? 0);
		const budget = Math.min(limit ?? INSPECT_CHAR_BUDGET, INSPECT_CHAR_BUDGET);
		const total = res.content.length;

		if (start > total) throw new Error(`Inspect offset ${start} exceeds source length ${total}; restart at offset 0 if the source changed.`);

		if (start === 0 && total <= budget) return res.content;

		const slice = res.content.slice(start, start + budget);
		const end = start + slice.length;

		const more =
			end < total
				? ` Call again with offset=${end} for the next ${Math.min(budget, total - end)}.`
				: "";

		return (
			`${slice}\n\n[truncated: showing characters ${start}-${end} of ${total}.${more}]`
		);
	}

	/** Accept either spelling, and say so when neither is present. */
	function toInspectArgs(args: Record<string, unknown>) {
		const a = args as {
			id?: string;
			source_id?: string;
			mode?: "content" | "url" | "both";
			offset?: number;
			limit?: number;
			expiry_seconds?: number;
			acl?: string[];
			database?: string;
			collection?: string;
		};

		// Reject a conflict rather than picking one. This server rejects `text`
		// AND `turns` on ingest for the same reason: silently choosing between two
		// values the caller deliberately supplied means acting on a target they
		// did not ask for, and here that target can be a DELETE.
		if (a.id != null && a.source_id != null && a.id !== a.source_id) {
			throw new Error(
				`${TOOL_NAMES.INSPECT} received different values for \`id\` (${a.id}) and its ` +
				`deprecated alias \`source_id\` (${a.source_id}). Pass only \`id\`.`,
			);
		}

		const id = a.id ?? a.source_id;

		if (!id) {
			throw new Error(
				`${TOOL_NAMES.INSPECT} requires \`id\` — the value shown as [id: …] in ` +
				`${TOOL_NAMES.QUERY} results or in [brackets] in ${TOOL_NAMES.LIST} output.`,
			);
		}

		return {
			source_id: id,
			mode: a.mode,
			offset: a.offset,
			limit: a.limit,
			expiry_seconds: a.expiry_seconds,
			acl: a.acl,
			database: a.database,
			collection: a.collection,
		};
	}

	async function runSubgraph(
		args: {
			id?: string;
			kind?: "memory" | "knowledge";
			depth?: number;
			max_sources?: number;
			acl?: string[];
			database?: string;
			collection?: string;
		},
		signal?: AbortSignal,
		onMeta?: (meta: ResponseMeta) => void,
	): Promise<ToolResult> {
		// Blank is rejected; anything else is forwarded byte for byte. The
		// server treats an item id as opaque (ingest stores a caller's
		// source_id verbatim), so trimming here could ask about a different
		// item. Same rule as the CLI's `hydradb subgraph`.
		const id = args.id ?? "";

		if (id.trim() === "") {
			throw new Error(
				`${TOOL_NAMES.SUBGRAPH} requires \`id\` — the value shown as [id: …] in ` +
					`${TOOL_NAMES.QUERY} results or in [brackets] in ${TOOL_NAMES.LIST} output.`,
			);
		}

		logger.debug(`${TOOL_NAMES.SUBGRAPH}: ${id}`);

		const res = await hydra.context.subgraph(
			{
				id,
				kind: args.kind,
				depth: args.depth,
				maxSources: args.max_sources,
				acl: args.acl,
				database: args.database,
				collection: args.collection,
			},
			{ signal, onMeta },
		);

		// Soft failure, like inspect: the server's own message, flagged.
		if (!res.success) {
			return errorResult(`Could not read the subgraph of ${id}: ${res.message || "unknown error"}`);
		}

		const members = res.sources ?? [];

		if (members.length === 0) {
			return structuredResult(
				`No item with id ${id} was found in this collection, so there is no subgraph to show. ` +
					`Ids come from ${TOOL_NAMES.QUERY} or ${TOOL_NAMES.LIST}; check the collection as well as the id.`,
				// Same keys as a populated result: a client reading
				// structuredContent should not have to branch on which shape it got.
				{
					seed_id: id,
					member_count: 0,
					max_depth_reached: 0,
					truncated: false,
					relations: [],
					structural_link_count: 0,
					structural_truncated: false,
					members: [],
				},
			);
		}

		const hops = res.max_depth_reached ?? 0;
		// Sorted once, then used for both the prose and structuredContent: a
		// machine client that renders the members must not get a different
		// order from the one a reader sees.
		const ordered = [...members].sort((a, b) => a.depth - b.depth);

		const lines: string[] = [
			members.length === 1 && !res.is_truncated
				? `${id} stands alone: nothing in the graph links to it yet.`
				: `${members.length} item${members.length === 1 ? "" : "s"} connected to ${id} through ${hops} hop${hops === 1 ? "" : "s"}` +
					(res.is_truncated ? ` (clipped at max_sources; the subgraph continues)` : "") +
					":",
			"",
		];

		// discovered_relation is the MECHANISM (same_thread, parent, child, or a
		// relates_to type); discovered_via is the member this one was reached
		// FROM — another member's id, so the list is also a tree. The parent id
		// is shortened in the prose because it appears in full on its own line
		// and in structuredContent; the relation is what a reader scans for.
		const shortId = (id: string) => (id.length > 14 ? `${id.slice(0, 12)}…` : id);

		for (const m of ordered) {
			// The API leaves out an uploaded document's title, so a missing one is
			// left out here too rather than reported as "untitled".
			const title = m.title?.trim() || m.app_external_id;

			const reached =
				m.depth === 0
					? "the item you started from"
					: `${m.discovered_relation || "linked"}${m.discovered_via ? ` from ${shortId(m.discovered_via)}` : ""}`;

			const kind = [m.app_provider, m.app_kind].filter(Boolean).join(" ");
			lines.push(`- [id: ${m.source_id}]${title ? ` ${title}` : ""}${kind ? ` (${kind})` : ""} — depth ${m.depth}, ${reached}`);
		}

		lines.push(
			"",
			`${(res.relations ?? []).length} relation(s) among them; ` +
				`${(res.auxiliary_relations ?? []).length} structural link(s) around them` +
				(res.auxiliary_truncated ? " (structural links clipped)" : "") +
				`. Pass any [id: …] to ${TOOL_NAMES.INSPECT} for its full content.`,
		);

		// The edges make it a graph rather than a list, so structuredContent
		// carries them too, compacted to what a client can act on: both
		// endpoints are Source nodes, so entity_id is the member's id. The
		// structural links are about entities and comments, not members, so
		// they stay a count plus their own clipped flag, exactly as the prose
		// reports them.
		const edges = (res.relations ?? []).map((r) => ({
			from: r.source?.entity_id ?? null,
			to: r.target?.entity_id ?? null,
			type: r.relations?.[0]?.canonical_predicate ?? null,
		}));

		return structuredResult(lines.join("\n"), {
			seed_id: res.seed_source_id || id,
			member_count: members.length,
			max_depth_reached: hops,
			truncated: Boolean(res.is_truncated),
			relations: edges,
			structural_link_count: (res.auxiliary_relations ?? []).length,
			structural_truncated: Boolean(res.auxiliary_truncated),
			members: ordered.map((m) => ({
				id: m.source_id,
				title: m.title ?? null,
				depth: m.depth,
				discovered_via: m.discovered_via ?? null,
				discovered_relation: m.discovered_relation ?? null,
				app_provider: m.app_provider ?? null,
				app_kind: m.app_kind ?? null,
			})),
		});
	}

	async function runInspect(args: {
		source_id: string;
		mode?: "content" | "url" | "both";
		offset?: number;
		limit?: number;
		expiry_seconds?: number;
		acl?: string[];
		database?: string;
		collection?: string;
	}, signal?: AbortSignal, onMeta?: (meta: ResponseMeta) => void): Promise<ToolResult> {
		logger.debug(`${TOOL_NAMES.INSPECT}: ${args.source_id}`);

		const res = await hydra.context.inspect({
			id: args.source_id,
			mode: args.mode ?? "content",
			expirySeconds: args.expiry_seconds,
			acl: args.acl,
			database: args.database,
			collection: args.collection,
		}, { signal, onMeta });

		// Soft failure: return a normal (non-error) text result, matching v1.
		if (!res.success || res.error) {
			return errorResult(
				`Could not fetch source ${args.source_id}: ${res.error ?? "unknown error"}`,
			);
		}

		const mode = args.mode ?? "content";
		const resolvedScope = singleScope(args);
		const parts: string[] = [`Source: ${args.source_id}`, scopeText(resolvedScope)];

		const recordTypeReport = recordTypeReportSchema.safeParse("record_type_report" in res ? res.record_type_report : undefined);
		const extraction = tableExtractionSchema.safeParse("table_extraction" in res ? res.table_extraction : undefined);
		const reportFields: TableInspectionReports = {};

		if (recordTypeReport.success) {
			const report = recordTypeReport.data;
			reportFields.record_type_report = report;
			parts.push(`Record type ${report.record_type}: ${report.records} imported, ${report.rejected} rejected.`);
		}

		if (extraction.success) {
			const report = extraction.data;
			reportFields.table_extraction = report;
			parts.push(report.status === "partial"
				? "Table import was partial. Query totals may omit rows."
				: "PDF table coverage is unverified. Query totals cover the rows HydraDB imported.");

			if (report.reason != null) parts.push(report.reason);
		}

		// `presignedUrl` was never read, so `mode: "url"` — documented in the
		// schema and the README — returned "(no text content)" and nothing else.
		// The one mode whose entire purpose is the link never emitted the link.
		if (mode === "url" || mode === "both") {
			parts.push(
				res.presignedUrl
					? `Download URL (time-limited): ${res.presignedUrl}`
					: "No download URL available for this source.",
			);
		}

		if (mode === "content" || mode === "both") {
			parts.push(inspectBody(res, args.offset, args.limit));
		}

		const readsText = mode === "content" || mode === "both";
		const content = readsText && res.content != null && res.content !== "" ? res.content : undefined;
		const offset = args.offset ?? 0;
		const end = content == null ? offset : Math.min(offset + (args.limit ?? INSPECT_CHAR_BUDGET), content.length);
		const hasMoreContent = content != null && end < content.length;
		const contentHash = content != null ? createHash("sha256").update(content).digest("hex") : undefined;

		if (contentHash != null && content != null && (offset > 0 || end < content.length)) {
			parts.push(`Content SHA-256: ${contentHash}. Each slice re-fetches the source; restart at offset 0 if this changes.`);
		}

		return structuredResult(parts.join("\n\n"), {
			id: args.source_id, resolved_scope: resolvedScope,
			...reportFields,
			...(mode !== "content" && res.presignedUrl ? { download_url: res.presignedUrl } : {}),
			...(readsText ? {
				content: content?.slice(offset, end) ?? null,
				offset, end, total_characters: content?.length ?? null,
				offset_unit: "utf16_code_units",
				has_more: hasMoreContent,
				complete: content != null && offset === 0 && end === content.length,
				...(contentHash != null ? { content_sha256: contentHash } : {}),
				...(hasMoreContent ? {
					next_args: { ...args, source_id: undefined, id: args.source_id, database: resolvedScope.database,
						...(resolvedScope.collection != null ? { collection: resolvedScope.collection } : {}), offset: end },
				} : {}),
			} : {}),
		});
	}

	async function runStatus(
		args: { ids: string[]; database?: string; collection?: string },
		signal?: AbortSignal,
		onMeta?: (meta: ResponseMeta) => void,
	): Promise<ToolResult> {
		logger.debug(`${TOOL_NAMES.STATUS}: ${args.ids.join(", ")}`);

		const res = await hydra.context.ingestionStatus({
			ids: args.ids,
			database: args.database,
			collection: args.collection,
		}, { signal, onMeta });

		const statuses = res.statuses ?? [];

		if (statuses.length === 0) {
			return textResult(
				`No indexing status found for: ${args.ids.join(", ")}. ` +
				`Either the ids are wrong or the sources were never queued.`,
			);
		}

		const lines = statuses.map((s) => {
			const state = s.indexingStatus ?? "unknown";

			const reason = s.errorMessage
				? ` — ${briefly(s.errorMessage)}${s.errorCode ? ` [${s.errorCode}]` : ""}`
				: "";

			return `  - ${s.id ?? "(unknown id)"}: ${state}${reason}`;
		});

		// `completed` and `errored` are the API's final indexing statuses; a
		// failure is always `errored` (ENG-3906). Everything else, including
		// `graph_creation`, means keep waiting. Compared as strings: the SDK
		// types the field as a plain string.
		const statusOf = (s: { indexingStatus?: string | null }) => String(s.indexingStatus).toLowerCase();
		const errored = statuses.filter((s) => statusOf(s) === "errored");
		const pending = statuses.filter((s) => !["completed", "errored"].includes(statusOf(s)));

		const note =
			pending.length > 0
				? `\n\n${pending.length} still indexing — not yet searchable. Check again in a few seconds.`
				: errored.length > 0
					? `\n\nAll sources have reached a terminal state; ${errored.length} reported errored. ` +
						"Read each error above before acting: it may be an indexing failure or a failed status lookup."
					: `\n\nAll sources have reached a terminal state.`;

		return textResult(`Indexing status:\n${lines.join("\n")}${note}`);
	}

	/**
	 * Three outcomes, not two. A delete that removed nothing is either the
	 * benign idempotent case (the server succeeded, there was nothing there) or
	 * a refusal (the server returned success:false and told us why). Collapsing
	 * both into "not found or already deleted" states a cause we did not
	 * observe, and it is the reassuring one: the caller is told their data is
	 * gone when the server just declined to remove it.
	 */
	function deleteReport(
		kind: "memory" | "knowledge" | "unified",
		ids: string[],
		res: { success?: boolean; message?: string; results?: unknown },
		removed: boolean,
		/** How many were removed, when the server said. `undefined` means unknown. */
		removedCount?: number,
		/** True when `kind` was defaulted rather than chosen by the caller. */
		kindAssumed = false,
	): ToolResult {
		const noun = kind === "knowledge" ? "source" : "memory";
		const id = ids.join(", ");
		// A delete that finds nothing has two causes that read identically: the id
		// does not exist, or it exists in the OTHER family and we never looked.
		// When the caller did not pick a family we cannot tell them apart, so the
		// message must name the assumption instead of asserting the id is wrong.
		const otherKind = kind === "memory" ? "knowledge" : "memory";
		const otherNoun = otherKind === "knowledge" ? "knowledge source" : "memory";

		const assumedHint = kindAssumed
			? ` \`kind\` was not given, so this looked in ${kind} only. If ` +
				`${ids.length > 1 ? "these ids are" : "this id is"} a ${otherNoun}, ` +
				`re-run with kind: "${otherKind}".`
			: "";

		if (removed) {
			// Three outcomes, and the third is "we were not told".
			const partial =
				removedCount != null && ids.length > 1 && removedCount < ids.length;

			const unknownCount = removedCount == null && ids.length > 1;

			let text: string;

			if (partial) {
				text =
					`Deleted ${removedCount} of ${ids.length} ${noun}s (requested: ${id}). ` +
					`The rest were not found or could not be removed.`;
			} else if (unknownCount) {
				// Do not claim all of them went. The server confirmed a removal and
				// gave no count, so that is exactly what gets reported.
				text =
					`Deleted from Hydra DB (requested: ${id}). The server confirmed a removal ` +
					`but did not say how many of the ${ids.length} ids were removed — ` +
					`use ${TOOL_NAMES.LIST} to confirm which remain.`;
			} else {
				text = `Deleted ${noun}${ids.length > 1 ? "s" : ""}: ${id}`;
			}

			return structuredResult(text, {
				ids,
				kind,
				deleted: true,
				// Omitted rather than guessed when the server did not report it.
				...(removedCount != null ? { deleted_count: removedCount } : {}),
				...(partial ? { partial: true } : {}),
				...(unknownCount ? { deleted_count_known: false } : {}),
			});
		}

		if (res.success === false) {
			// Server text, and it also lands in structuredContent, which the
			// error-text redaction at registration does not reach.
			const refusal = deleteFailureReason(res);
			const reason = refusal == null ? refusal : hydra.redact(refusal);

			// A refusal that is ITSELF a not-found carries the same ambiguity as the
			// success-removed-nothing branch below. Any other refusal ("still
			// processing") is about this family and the hint would misdirect.
			const refusalIsNotFound =
				reason != null && /not found|does not exist|no such/i.test(reason);

			return {
				...structuredResult(
					`Could NOT delete ${noun} ${id} — the server refused the request` +
						`${reason ? `: ${reason}` : " and gave no reason"}. ` +
						`The ${noun} has not been removed.` +
						(refusalIsNotFound ? assumedHint : ""),
					{
						ids,
						kind,
						deleted: false,
						deleted_count: 0,
						...(reason ? { reason } : {}),
						...(kindAssumed ? { kind_assumed: true } : {}),
					},
				),
				isError: true,
			};
		}

		// The server succeeded and removed nothing, so no such id exists in this
		// database. "or already deleted" was the same mistake the refusal branch
		// above was written to fix: it offers a cause we did not observe, and the
		// reassuring one. A caller that invented an id — the likely case, since
		// until recently nothing emitted one — reads it as confirmation and tells
		// the user their data is gone.
		return structuredResult(
			`No ${noun} with id ${id} exists in this database — nothing was deleted.` +
			assumedHint +
			` Ids come from ${TOOL_NAMES.QUERY} or ${TOOL_NAMES.LIST}` +
			(kindAssumed ? "." : "; check the id rather than retrying."),
			{
				ids,
				kind,
				deleted: false,
				deleted_count: 0,
				reason: "not found",
				...(kindAssumed ? { kind_assumed: true } : {}),
			},
		);
	}

	/** The server's own explanation, preferring the per-item error over the summary. */
	function deleteFailureReason(res: {
		message?: string;
		results?: unknown;
	}): string | undefined {
		const items = Array.isArray(res.results) ? res.results : [];

		for (const item of items) {
			if (item != null && typeof item === "object") {
				const error = (item as { error?: unknown }).error;

				if (typeof error === "string" && error !== "") return error;
			}
		}

		return res.message !== "" ? res.message : undefined;
	}

	/** Accept `ids` or the singular `id`, and say where a real id comes from. */
	function toDeleteArgs(args: Record<string, unknown>) {
		const a = args as {
			id?: string;
			ids?: string[];
			kind?: ContextKind;
			database?: string;
			collection?: string;
		};

		const ids = a.ids ?? (a.id != null ? [a.id] : []);

		if (ids.length === 0) {
			throw new Error(
				`${TOOL_NAMES.DELETE} requires \`ids\` (or \`id\`). Ids come from ` +
				`${TOOL_NAMES.QUERY} or ${TOOL_NAMES.LIST} — do not guess one.`,
			);
		}

		return { ids, kind: a.kind, database: a.database, collection: a.collection };
	}

	async function runDelete(args: {
		ids: string[];
		kind?: ContextKind;
		database?: string;
		collection?: string;
	}, signal?: AbortSignal, onMeta?: (meta: ResponseMeta) => void): Promise<ToolResult> {
		// Whether the caller CHOSE memory, or merely got it. A wrong-family delete
		// is silent — the server removes nothing and says so in the vocabulary of
		// the family we asked about — so the report has to know which happened.
		const refused = await refuseUnifiedOnSplit(TOOL_NAMES.DELETE, args.kind, args.database, signal);

		if (refused) return refused;
		const kindAssumed = args.kind == null;
		const kind: ContextKind =
			args.kind ?? ((await isUnifiedDatabase(args.database, signal)) ? "unified" : "memory");
		logger.debug(`${TOOL_NAMES.DELETE}: ${kind}${kindAssumed ? " (assumed)" : ""} ${args.ids.join(", ")}`);

		const res = await withUnifiedFallback(args.kind == null, kind, (kindToSend) => hydra.context.delete({
			ids: args.ids,
			kind: kindToSend,
			database: args.database,
			collection: args.collection,
		}, { signal, onMeta }), args.database);
		// `userMemoryDeleted` is a COUNT on the v2 wire — a live delete returned
		// `{"deletedCount":1,"userMemoryDeleted":1}` — and the SDK types it as a
		// number. The v1 memory-delete handler returns a boolean for the same
		// concept, so both are handled: a boolean answers "did anything go?" and
		// only a number answers "how many?".
		//
		// The distinction matters for bulk delete. Reading a bare `true` as 1
		// would report a successful 3-id removal as "Deleted 1 of 3 … partial",
		// inventing a failure that did not happen — the mirror image of claiming
		// success over a genuine partial.
		const rawMemoryDeleted = res.userMemoryDeleted as number | boolean | undefined;

		const memoryDeletedCount =
			typeof rawMemoryDeleted === "number" ? rawMemoryDeleted : undefined;

		const reportedCount = res.deletedCount ?? memoryDeletedCount;
		const removed = (reportedCount ?? 0) > 0 || rawMemoryDeleted === true;
		// With no count at all, we do not know how many went — and inventing one
		// is wrong in both directions. Reading the flag as 1 understated a full
		// removal ("Deleted 1 of 3"); substituting ids.length overstates a partial
		// one as complete success. So the count stays UNKNOWN and the report says
		// so, which is the only thing actually observed.
		const removedCount = reportedCount;

		if (!removed) {
			logger.warn(
				`${TOOL_NAMES.DELETE}: removed nothing for ${kind} ${args.ids.join(", ")}`,
				{ success: res.success, message: res.message, results: res.results },
			);
		}

		return deleteReport(kind, args.ids, res, removed, removedCount, kindAssumed);
	}

	/**
	 * Which databases this connection can address, and which is the default.
	 *
	 * A confined connection answers from its allowed list without a network
	 * call: the list IS the answer, and asking the API would only show
	 * databases the connection is not permitted to use.
	 */
	async function runDatabases(signal?: AbortSignal, onMeta?: (meta: ResponseMeta) => void): Promise<ToolResult> {
		const defaultDatabase = hydra.defaultDatabase;
		let databases: string[];
		let confined = false;
		const layouts = new Map<string, string>();
		if (hydra.allowedDatabases) {
			databases = [...hydra.allowedDatabases];
			confined = true;
		} else {
			const listed = await hydra.databases.list({ signal, onMeta });
			databases = (listed.databases ?? listed.tenantIds ?? []).filter(Boolean);
			for (const row of listed.details ?? []) {
				if (row.database) layouts.set(row.database, row.type === "unified" ? "unified" : "split");
			}
		}

		if (confined && defaultDatabase && !databases.includes(defaultDatabase)) databases.unshift(defaultDatabase);
		// Storage layout per database (PRO-1618). A unified database takes no
		// `kind`; naming it here is what lets a caller avoid a refused call. A
		// confined connection keeps answering without a network call, as
		// promised above; its per-call defaults still resolve the layout lazily.
		const types: Record<string, string> = {};
		if (!confined) {
			for (const d of databases) types[d] = layouts.get(d) ?? "split";
		}

		const lines = databases.map(
			(d) =>
				`  - ${d}${types[d] === "unified" ? "  [unified: one corpus, kind not needed]" : ""}` +
				`${d === defaultDatabase ? "  (default for this connection)" : ""}`,
		);

		const missingDefault = defaultDatabase != null && !databases.includes(defaultDatabase)
			? `\nThe default database for this connection, "${defaultDatabase}", is not among them: ` +
				"it does not exist, or this key cannot reach it."
			: "";

		const note = confined
			? "\nThis connection is confined to the database(s) above; any other name is refused. " +
				"The user chose this when approving the connection."
			: `${missingDefault}\nPass \`database\` on any tool to work in another one.`;

		return structuredResult(
			`${databases.length} database(s):\n${lines.join("\n")}${note}`,
			{ databases, default: defaultDatabase ?? null, confined, ...(confined ? {} : { types }) },
		);
	}

	type MetadataFieldInput = z.infer<typeof metadataFieldSchema>;

	type SDKMetadataField = NonNullable<CreateDatabaseParams["databaseMetadataSchema"]>[number];

	function metadataField(field: MetadataFieldInput): SDKMetadataField {
		const mapped: SDKMetadataField = {
			name: field.name,
			dataType: field.data_type,
		};

		if (field.max_length != null) mapped.maxLength = field.max_length;

		if (field.enable_match != null) mapped.enableMatch = field.enable_match;

		if (field.enable_dense_embedding != null) {
			mapped.enableDenseEmbedding = field.enable_dense_embedding;
		}

		if (field.enable_sparse_embedding != null) {
			mapped.enableSparseEmbedding = field.enable_sparse_embedding;
		}

		return mapped;
	}

	function renderMetadataField(field: SDKMetadataField) {
		return {
			name: field.name,
			data_type: field.dataType,
			max_length: field.maxLength,
			enable_match: field.enableMatch,
			enable_dense_embedding: field.enableDenseEmbedding,
			enable_sparse_embedding: field.enableSparseEmbedding,
		};
	}

	/**
	 * Run a database write, adding write-permission advice to a 403 only when
	 * the API's answer does not give another reason.
	 *
	 * The API answers 403 FORBIDDEN for more than one reason: a key whose scope
	 * does not cover the route, and a plan that allows no further database.
	 * Every 403 used to be explained as a read-only credential, which sent a
	 * plan-limited user to reissue a key that was fine. So:
	 * - a scope denial gets the advice;
	 * - a 403 with an empty body may be a read-only credential, so it gets a hint;
	 * - any other 403 is shown as the API worded it (already scrubbed and capped);
	 * - anything that is not a 403 is rethrown unchanged.
	 */
	async function databaseWrite<T>(run: () => Promise<T>): Promise<T> {
		try {
			return await run();
		} catch (error) {
			if (!(error instanceof HydraWrapperError) || error.status !== 403) throw error;

			if (SCOPE_DENIED.test(error.message)) {
				throw new Error(
					`${sentence(error.message)} This operation requires database write permission. ` +
					"Read-only credentials cannot perform it; verify this credential's permissions " +
					"or reconnect with write permission.",
				);
			}

			if (emptyBodySchema.safeParse(error.body).success) {
				throw new Error(
					`${sentence(error.message)} If this credential is read-only, it cannot perform ` +
					"database writes; verify its permissions or reconnect with write permission.",
				);
			}

			throw error;
		}
	}

	async function runListCollections(
		args: { database?: string },
		signal?: AbortSignal,
		onMeta?: (meta: ResponseMeta) => void,
	): Promise<ToolResult> {
		const database = args.database?.trim() || hydra.database;
		// Scoped like every other per-database tool. Both calls below go straight
		// to the SDK, beneath the resource layer's own confinement check, so
		// without this a database-confined grant could enumerate the collection
		// names and row counts of a database the user never approved.
		assertDatabaseAllowed(database, hydra.allowedDatabases);
		const res = await hydra.databases.collections(database, { signal, onMeta });
		const listed = collectionNamesOf(res);

		if (listed == null) {
			throw new Error(
				`${TOOL_NAMES.LIST_COLLECTIONS} received a malformed collections payload from the server.`,
			);
		}

		const collections = listed;

		// Database-wide corpus sizes. Informative, not essential — the listing
		// stands alone if stats is slow or unavailable (it has been observed to
		// hang on some deployments, and a discovery tool must not).
		let knowledgeRows: number | undefined;
		let memoryRows: number | undefined;
		// A bare Promise.race only bounded how long we WAITED: the losing request
		// kept running through its own timeout and retries, and repeated discovery
		// against a hanging deployment piled them up. Abort it instead, and chain
		// the caller's cancellation so a cancelled tool call stops it too.
		const statsAbort = new AbortController();
		const onCallerAbort = () => statsAbort.abort(signal?.reason);

		if (signal?.aborted) statsAbort.abort(signal.reason);
		else signal?.addEventListener("abort", onCallerAbort, { once: true });

		const timer = setTimeout(
			() => statsAbort.abort(new Error("stats timed out")),
			listCollectionsStatsTimeoutMs,
		);

		// Bounds the wait even if a transport ignored the signal.
		const aborted = new Promise<never>((_, reject) => {
			statsAbort.signal.addEventListener("abort", () => reject(statsAbort.signal.reason), {
				once: true,
			});
		});

		aborted.catch(() => {});

		try {
			const stats = await Promise.race([
				hydra.databases.stats(database, { signal: statsAbort.signal, onMeta }),
				aborted,
			]);

			knowledgeRows = stats.knowledgeCollection?.rowCount;
			memoryRows = stats.memoryCollection?.rowCount;
		} catch {
			/* sizes are decoration; never fail the listing on them */
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onCallerAbort);
		}

		// The whole point of this tool's output: which collection calls use when
		// the caller names none, and what to do when the answer is "nothing".
		const def = hydra.collection ?? null;

		const size =
			knowledgeRows != null || memoryRows != null
				? ` Database-wide: ${knowledgeRows ?? "?"} knowledge row(s), ${memoryRows ?? "?"} memory row(s).`
				: "";

		const guidance =
			def != null
				? `Default for this connection: "${def}" — calls use it unless \`collection\` is passed.`
				: "This connection has no default collection. Decide the scope per request: a search that " +
					"names none covers every collection listed here (up to 10); pass `collection` to aim at the " +
					"one whose purpose matches the question, and always name one on writes.";

		if (collections.length === 0) {
			return structuredResult(
				`No collections in ${database}. A collection is created by its first ` +
					`ingest, so pass any name as \`collection\` to start one — or leave it ` +
					`unset and the workspace's default is used.`,
				{ database, default: def, collections: [], count: 0 },
			);
		}

		const lines = collections.map(
			(id) => `- ${id}${id === def ? "  (default for this connection)" : ""}`,
		);

		return structuredResult(
			`${collections.length} collection${collections.length === 1 ? "" : "s"} in ${database}:\n` +
				lines.join("\n") +
				size +
				`\n${guidance}`,
			{
				database,
				default: def,
				collections,
				count: collections.length,
				...(knowledgeRows != null ? { knowledge_rows: knowledgeRows } : {}),
				...(memoryRows != null ? { memory_rows: memoryRows } : {}),
			},
		);
	}

	async function runDeleteCollection(
		args: { database?: string; collection?: string },
		signal?: AbortSignal,
		onMeta?: (meta: ResponseMeta) => void,
	): Promise<ToolResult> {
		const collection = args.collection?.trim() ?? "";

		if (!collection) {
			throw new Error(
				`${TOOL_NAMES.DELETE_COLLECTION} requires \`collection\`. ` +
					`Take it from ${TOOL_NAMES.LIST_COLLECTIONS} — do not guess one.`,
			);
		}

		const database = args.database?.trim() || hydra.database;

		const res = await hydra.databases.deleteCollection(
			{ database, collection },
			{ signal, onMeta },
		);

		return structuredResult(
			`Collection "${collection}" in ${database} scheduled for deletion. ` +
				(res.message ?? "Background cleanup is in progress."),
			{
				database,
				collection,
				status: res.status,
				deleted: true,
			},
		);
	}

	// --- BYOG graph handlers ---

	/**
	 * The scope a graph call runs against.
	 *
	 * Resolved per call rather than captured once, so a caller can address a
	 * second graph without reconfiguring the server. The collection name is
	 * validated here because the server's rule is a documented charset and
	 * rejecting locally names it, where the remote failure is a bare 400.
	 */
	/**
	 * The graph database a call runs against, checked against the connection's
	 * allowed set. The graph client does not go through the context client's
	 * scope(), so the same rule is applied here for every graph tool.
	 */
	function graphDatabase(override?: string): string {
		const database = override?.trim() || graphConfig.database;

		if (database && database !== hydra.defaultDatabase) {
			assertDatabaseAllowed(database, hydra.allowedDatabases);
		}

		return database;
	}

	/**
	 * The graph collection a call runs against, checked the same way the
	 * database is. `drop_collection` makes an unchecked override destructive,
	 * so confinement covers both axes or it covers nothing.
	 */
	/**
	 * The irreversible graph-admin actions, on a connection that has nothing to
	 * scope them to.
	 *
	 * "Destroy only within your own collection" is the rule the other guards
	 * enforce, and it needs a collection to name. A confined connection that
	 * has neither a collection allow-list NOR a collection of its own has none,
	 * so every check downstream silently passes and the narrowest grant on the
	 * consent screen ends up permitting the broadest deletions in its database.
	 *
	 * That combination only became reachable when a blank collection started
	 * meaning "the workspace's own" instead of a hardcoded literal: before, a
	 * grant always carried a collection, so this branch could not occur. Refuse
	 * it rather than let an unanswerable check read as approval.
	 */
	function assertDestructiveScopeExists(action: string): void {
		if (!hydra.allowedDatabases) return;

		if (hydra.allowedCollections || hydra.collection) return;
		throw new Error(
			`This connection is confined to database ${hydra.allowedDatabases
				.map((d) => `"${d}"`)
				.join(", ")} and names no collection of its own, so "${action}" has no ` +
			"boundary to respect and would delete data it was never granted. Nothing " +
			"was deleted. Reconnect naming the collection this app should use, or " +
			"without the database confinement.",
		);
	}

	function graphCollection(override?: string): string {
		const collection = override?.trim() || graphConfig.collection;

		if (collection && collection !== hydra.collection) {
			assertCollectionAllowed(collection, hydra.allowedCollections);
		}

		return collection;
	}

	function graphScope(args: { database?: string; collection?: string }): {
		database: string;
		collection: string;
	} {
		const database = graphDatabase(args.database);
		const collection = graphCollection(args.collection);

		if (!database) {
			throw new Error(
				"No graph database configured. Set HYDRADB_GRAPH_DATABASE (or HYDRADB_DATABASE), " +
				"or pass `database` on this call.",
			);
		}

		if (!COLLECTION_PATTERN.test(collection)) {
			throw new Error(
				`Invalid graph collection name "${collection}". Collection names must match ` +
				"[A-Za-z0-9][A-Za-z0-9_-]{0,63} — start with a letter or digit, then letters, " +
				"digits, underscores or hyphens, up to 64 characters.",
			);
		}

		return { database, collection };
	}

	/**
	 * Refuse an oversized request before it goes out.
	 *
	 * The server answers a body over 256 KiB with 413, but only after receiving
	 * all of it — so on the bulk loads where this actually happens, the remote
	 * check is the slowest possible way to learn the batch was too big. Measured
	 * in BYTES, not characters: the cap is on the encoded body, and non-ASCII
	 * property values are where a "small enough" batch stops being one.
	 */
	function assertBodyFits(body: {
		database: string;
		collection: string;
		query: string;
		params?: Record<string, unknown>;
	}): void {
		let bytes: number;

		try {
			// The WHOLE body, not just the caller's two fields. `database` and
			// `collection` are serialised alongside the query, so measuring
			// without them let a payload sitting just under the cap pass here and
			// be rejected remotely with a 413 — after the entire thing had been
			// uploaded, which is the outcome this check exists to avoid.
			bytes = Buffer.byteLength(JSON.stringify(body) ?? "", "utf8");
		} catch {
			throw new Error(
				"`params` could not be serialised to JSON — it must contain only plain " +
				"values (strings, numbers, booleans, null, arrays, objects).",
			);
		}

		if (bytes > MAX_BODY_BYTES) {
			throw new Error(
				`This request is ${Math.round(bytes / 1024)} KiB, over Hydra DB's ` +
				`${MAX_BODY_BYTES / 1024} KiB limit. Split it into batches — send rows in ` +
				"chunks with `UNWIND $rows AS row ...` (about 500 rows per call is a good start).",
			);
		}
	}

	/**
	 * The single Cypher entry point: reads and writes go through one tool.
	 *
	 * This deliberately does NOT inspect the query. An earlier version lexed it
	 * to classify reads vs writes and to pre-reject constructs the server
	 * refuses; both were a client reimplementing the server's rules, able only
	 * to agree with it or to be wrong. The server rejects unsupported
	 * constructs before executing anything and says so more precisely than we
	 * did, so the query goes out as written.
	 */
	async function runGraphCypher(
		args: {
			query: string;
			params?: Record<string, unknown>;
			database?: string;
			collection?: string;
			max_rows?: number;
		},
		signal?: AbortSignal,
		onMeta?: (meta: ResponseMeta) => void,
	): Promise<ToolResult> {
		const scope = graphScope(args);

		assertBodyFits({ ...scope, query: args.query, params: args.params });

		logger.debug(`${TOOL_NAMES.GRAPH_QUERY}: ${scope.database}/${scope.collection}`);

		const rows = await hydra.graph.query(
			{ ...scope, query: args.query, params: args.params },
			{ signal, onMeta },
		);

		// A write with no RETURN legitimately yields zero rows. Reporting that as
		// "no results" invites the caller to retry a write that already committed.
		if (rows.length === 0) {
			return structuredResult(
				// Zero rows means one of two things and this does not guess which:
				// a read that matched nothing, or a write with no RETURN clause.
				// Naming both keeps a caller from re-running a write that already
				// committed because the result "looked empty".
				`The query ran against ${scope.database}/${scope.collection} and returned ` +
				"0 rows. For a read that means nothing matched; for a write with no RETURN " +
				"clause it is the expected result and the write has been applied — do not " +
				"re-run it to check.",
				{ database: scope.database, collection: scope.collection, rows: [], row_count: 0 },
			);
		}

		const maxRows = args.max_rows ?? 100;
		const rendered = renderRows(rows, { maxRows });

		return structuredResult(
			`${rows.length} row(s) from ${scope.database}/${scope.collection}:\n\n${rendered}`,
			{
				database: scope.database,
				collection: scope.collection,
				// Bounded the same way the prose is: structured output is a different
				// encoding of the same answer, not a bypass of its limits.
				rows: rows.slice(0, maxRows),
				row_count: rows.length,
			},
		);
	}

	async function runGraphCollections(
		args: { database?: string },
		signal?: AbortSignal,
		onMeta?: (meta: ResponseMeta) => void,
	): Promise<ToolResult> {
		const database = graphDatabase(args.database);

		if (!database) {
			throw new Error(
				"No graph database configured. Set HYDRADB_GRAPH_DATABASE (or HYDRADB_DATABASE), " +
				"or pass `database` on this call.",
			);
		}

		logger.debug(`${TOOL_NAMES.GRAPH_COLLECTIONS}: ${database}`);

		const collections = await hydra.graph.listCollections({ database }, { signal, onMeta });

		if (collections.length === 0) {
			return structuredResult(
				`No graph collections in ${database} yet. Collections are created by their ` +
				`first write — run one with ${TOOL_NAMES.GRAPH_QUERY}.`,
				{ database, collections: [], count: 0 },
			);
		}

		return structuredResult(
			`${collections.length} graph collection(s) in ${database}:\n` +
			collections.map((name) => `  - ${name}`).join("\n"),
			{ database, collections, count: collections.length },
		);
	}

	async function runGraphAdmin(
		args: { action: string; database?: string; collection?: string },
		signal?: AbortSignal,
		onMeta?: (meta: ResponseMeta) => void,
	): Promise<ToolResult> {
		const database = graphDatabase(args.database);

		if (!database) {
			throw new Error(
				"No graph database configured. Set HYDRADB_GRAPH_DATABASE (or HYDRADB_DATABASE), " +
				"or pass `database` on this call.",
			);
		}

		logger.debug(`${TOOL_NAMES.GRAPH_ADMIN}: ${args.action} ${database}`);

		if (args.action === "create_database") {
			const res = await hydra.graph.createDatabase(database, { signal, onMeta });

			return structuredResult(
				`Created graph database "${database}" (status: ${res.status}). ` +
				"Collections are created by their first write; there is no create-collection step.",
				{ action: args.action, database, status: res.status, created: true },
			);
		}

		if (args.action === "drop_collection") {
			const collection = args.collection?.trim();

			if (!collection) {
				throw new Error(
					`${TOOL_NAMES.GRAPH_ADMIN} action "drop_collection" requires \`collection\` — ` +
					"the name of the graph to drop. Nothing was deleted.",
				);
			}

			// This action takes its collection directly rather than through
			// graphCollection(), because there is no default to fall back to, so
			// the confinement check has to be stated here as well. It is the one
			// place an unchecked collection would be irreversible.
			if (collection !== hydra.collection) {
				assertDestructiveScopeExists("drop_collection");
				assertCollectionAllowed(collection, hydra.allowedCollections);
			}

			await hydra.graph.dropCollection({ database, collection }, { signal, onMeta });

			// The endpoint is idempotent and does not report whether anything was
			// there, so this states what was requested rather than claiming a
			// removal that may not have had anything to remove.
			return structuredResult(
				`Dropped graph collection "${collection}" from ${database}, along with all its ` +
				"data. This call is idempotent, so it also succeeds when the collection did " +
				"not exist.",
				{ action: args.action, database, collection, dropped: true },
			);
		}

		if (args.action === "drop_database") {
			// This deletes EVERY graph collection in the database, so on a
			// collection-confined connection it cannot be performed within the
			// confinement: even an allowed database holds collections the user
			// never approved. The per-collection checks elsewhere cannot catch
			// this one, because the call names no collection at all. Refuse the
			// action outright rather than let the broadest destructive operation
			// be the way around the narrowest grant.
			assertDestructiveScopeExists("drop_database");

			if (hydra.allowedCollections) {
				throw new Error(
					`This connection is confined to collection ${hydra.allowedCollections
						.map((c) => `"${c}"`)
						.join(", ")}, and "drop_database" removes every collection in ` +
						`"${database}", including ones it was not granted. Nothing was deleted. ` +
						'Use "drop_collection" for a collection this connection may use, or ' +
						"reconnect with wider access.",
				);
			}

			const res = await hydra.graph.dropDatabase(database, { signal, onMeta });
			const dropped = res.deleted_collections ?? [];

			const listed =
				dropped.length > 0 ? ` Collections removed: ${dropped.join(", ")}.` : "";

			// Three outcomes, not two, and the third is "we were not told".
			//
			// `deleted: false` is a real, different result — the database predates
			// BYOG, so only its graph collections went and the database itself
			// remains. Reporting that as a full drop tells the user something is
			// gone that is still there.
			//
			// A MISSING `deleted` used to fall into the same branch as `true` and
			// claim a full drop. On a destructive, irreversible call that is the
			// wrong direction to guess in: the server did not establish that
			// outcome, so it is not asserted. Say what is known and how to check.
			let text: string;

			if (res.deleted === true) {
				text = `Dropped graph database "${database}" and everything in it.${listed}`;
			} else if (res.deleted === false) {
				text =
					`Dropped the graph collections in "${database}", but NOT the database itself — ` +
					"it was created through the standard database API, so remove it there." +
					listed;
			} else {
				text =
					`Dropped the graph collections in "${database}".${listed} The server did not ` +
					"report whether the database itself was removed, so that is unconfirmed — " +
					"check with your database listing rather than assuming it is gone.";
			}

			return structuredResult(text, {
				action: args.action,
				database,
				// Omitted rather than guessed when the server did not say, matching
				// how the memory delete path reports an unknown count.
				...(typeof res.deleted === "boolean"
					? { database_deleted: res.deleted }
					: { database_deleted_known: false }),
				deleted_collections: dropped,
			});
		}

		throw new Error(
			`${TOOL_NAMES.GRAPH_ADMIN} received an unknown action "${args.action}". ` +
			'Valid actions are "create_database", "drop_collection" and "drop_database".',
		);
	}

	// --- Feedback ---

	const FEEDBACK_PARAMS = TOOL_DESCRIPTIONS[TOOL_NAMES.FEEDBACK].params;

	async function runFeedback(
		args: {
			request_id?: string;
			feedback?: string;
			rating?: "positive" | "negative" | "neutral";
			ground_truth_answer?: string;
			ground_truth_source_ids?: string[];
			metadata?: Record<string, string>;
			database?: string;
			collection?: string;
		},
		signal?: AbortSignal,
		onMeta?: (meta: ResponseMeta) => void,
	): Promise<ToolResult> {
		const requestId = args.request_id?.trim() ?? "";

		if (requestId === "") {
			throw new Error(
				`${TOOL_NAMES.FEEDBACK} requires \`request_id\` — the value ` +
				`${TOOL_NAMES.QUERY} prints at the end of its results. It cannot be ` +
				`guessed or reconstructed: run the query again and copy it.`,
			);
		}

		logger.debug(`${TOOL_NAMES.FEEDBACK}: ${requestId}`);

		const groundTruth =
			args.ground_truth_answer != null || args.ground_truth_source_ids != null
				? {
						answer: args.ground_truth_answer,
						sourceIds: args.ground_truth_source_ids,
					}
				: undefined;

		const res = await hydra.feedback.submit(
			{
				requestId,
				feedback: args.feedback,
				rating: args.rating,
				// Everything reaching this server came from a model, so the row is
				// labelled agent rather than taking the server's "user" default.
				source: "agent",
				groundTruth,
				metadata: args.metadata,
				database: args.database,
				collection: args.collection,
			},
			{ signal, onMeta },
		);

		// `recorded: false` is a real outcome, not an error: the submission was
		// accepted and not durably stored. Saying "recorded" either way would
		// tell an eval harness its run was captured when it was not.
		if (res.recorded === false) {
			return textResult(
				`Feedback for ${requestId} was accepted but not durably stored` +
				(res.message ? `: ${res.message}` : ".") +
				`\nIt will not appear in retrieval-quality analysis; re-send it if that matters.`,
			);
		}

		const parts = [`Feedback recorded for request ${requestId}.`];

		if (res.feedback_id) parts.push(`Feedback id: ${res.feedback_id}.`);

		if (groundTruth?.sourceIds?.length) {
			parts.push(
				`${groundTruth.sourceIds.length} ground-truth source id(s) recorded — these are ` +
				`scored as a retrieval judgement against that query.`,
			);
		}

		return textResult(parts.join(" "));
	}

	// --- Registration helper ---

	/** The part of the MCP request context the tool wrapper reads. */
	type ToolExtra = { signal?: AbortSignal; requestId?: string | number; onMeta?: (meta: ResponseMeta) => void };

	/**
	 * The last stop before a failure reaches the model: strip this connection's
	 * credential, and any credential-shaped text, from whatever the tool threw or
	 * returned as an error. Errors are built in many places; this is the one
	 * place every one of them passes, and the only one that knows the caller's
	 * own key or token.
	 */
	async function redactFailure(run: () => Promise<ToolResult>): Promise<ToolResult> {
		let result: ToolResult;

		try {
			result = await run();
		} catch (err) {
			// A new error, not the caught one: some errors (ZodError) define
			// `message` as a getter, and assigning to it throws over the real one.
			throw new Error(hydra.redact(err instanceof Error ? err.message : String(err)));
		}

		if (!result.isError) return result;

		const redactStructured = (
			structured: NonNullable<ToolResult["structuredContent"]>,
		): ListedFields => {
			const redactValue = (value: JsonValue): JsonValue => {
				const text = z.string().safeParse(value);

				if (text.success) return hydra.redact(text.data);

				if (Array.isArray(value)) return value.map(redactValue);

				const record = z.record(z.custom<JsonValue>()).safeParse(value);

				if (!record.success) return value;

				const redacted: ListedFields = {};

				for (const [key, nested] of Object.entries(record.data)) {
					redacted[key] = redactValue(nested);
				}

				return redacted;
			};

			const redacted: ListedFields = {};

			for (const [key, value] of Object.entries(structured)) {
				const parsed = jsonValue.safeParse(value);

				redacted[key] = parsed.success
					? redactValue(parsed.data)
					: "[unavailable non-JSON error detail]";
			}

			return redacted;
		};

		const redacted: ToolResult = {
			...result,
			content: result.content.map((part) => ({ ...part, text: hydra.redact(part.text) })),
		};

		if (result.structuredContent != null) {
			redacted.structuredContent = redactStructured(result.structuredContent);
		}

		return redacted;
	}

	async function hideConnectorFailure(run: () => Promise<ToolResult>, signal: AbortSignal): Promise<ToolResult> {
		try {
			return await run();
		} catch (error) {
			// Only an API failure can carry provider text, so only it is rewritten. Input and
			// scope errors are already safe, and say what to fix, so they pass through.
			if (!(error instanceof HydraWrapperError)) throw error;

			// Stopped here by a cancel or the call deadline, not answered by HydraDB: say which.
			if (error.status == null && signal.aborted) {
				const stopped = signal.reason instanceof DeadlineExceeded
					? `The connector request got ${signal.reason.message}.`
					: "The connector request was cancelled.";

				throw new Error(`${stopped} A change may or may not have applied; check connector health before repeating it.`);
			}

			if (error.status === 400 || error.status === 422) {
				throw new Error("HydraDB rejected the request as invalid. Change the arguments; the same call will fail again.");
			}

			if (error.status === 401 || error.status === 403) {
				throw new Error("HydraDB refused this connection's credentials for the request. Reconnecting the connector will not change that.");
			}

			if (error.status === 404) {
				throw new Error("The connector or resource was not found.");
			}

			if (error.status === 409) {
				throw new Error("The connector state changed before this request completed. Read it again before retrying.");
			}

			if (error.status === 429) {
				throw new Error("HydraDB rate-limited the connector request. Retry later.");
			}

			if (error.status != null && error.status >= 500) {
				throw new Error("The connector service is temporarily unavailable. Retry later.");
			}

			throw new Error("The connector request failed. Review connector health and retry.");
		}
	}

	/**
	 * Run one tool call under one deadline, and make it cancellable.
	 *
	 * The deadline covers the whole call, however many HydraDB requests it
	 * makes, so the defaults end before a host's 60s tool timeout. The signal
	 * the handler gets aborts on the host's cancel, on the deadline, or on a
	 * cancel routed here by `cancelToolCall`.
	 */
	async function withCallBudget(
		extra: ToolExtra | undefined,
		run: (signal: AbortSignal) => Promise<ToolResult>,
	): Promise<ToolResult> {
		const controller = new AbortController();

		markDeadline(controller.signal, Date.now() + hydra.deadlineMs);

		const timer = setTimeout(
			() => controller.abort(new DeadlineExceeded(hydra.deadlineMs)),
			hydra.deadlineMs,
		);

		const onHostAbort = () => controller.abort(extra?.signal?.reason);

		if (extra?.signal?.aborted) onHostAbort();
		else extra?.signal?.addEventListener("abort", onHostAbort, { once: true });

		const key =
			options.cancelScope != null && extra?.requestId != null
				? cancelKey(options.cancelScope, extra.requestId)
				: undefined;

		if (key != null) {
			const running = cancellable.get(key) ?? new Set();

			running.add(controller);
			cancellable.set(key, running);
		}

		try {
			return await run(controller.signal);
		} finally {
			clearTimeout(timer);
			extra?.signal?.removeEventListener("abort", onHostAbort);

			if (key != null) {
				const running = cancellable.get(key);

				running?.delete(controller);

				if (running?.size === 0) cancellable.delete(key);
			}
		}
	}

	function register(
		name: keyof typeof TOOL_DESCRIPTIONS,
		inputSchema: ToolInputFields | z.ZodType,
		handler: (
			args: Record<string, unknown>,
			extra?: { signal?: AbortSignal; onMeta?: (meta: ResponseMeta) => void },
		) => Promise<ToolResult>,
		annotations?: {
			readOnlyHint?: boolean;
			destructiveHint?: boolean;
			openWorldHint?: boolean;
			idempotentHint?: boolean;
		},
		outputSchema?: Record<string, unknown>,
	) {
		const desc = TOOL_DESCRIPTIONS[name];
		const isDeprecated = (DEPRECATED_TOOL_NAMES as readonly string[]).includes(name);

		const counted = (
			args: Record<string, unknown>,
			extra?: ToolExtra,
		) => {
			const isConnector = CONNECTOR_TOOL_NAMES.some((toolName) => toolName === name);

			return trackInFlight(() => redactFailure(() => withCallBudget(extra, (signal) => {
				const run = async () => {
			if (args.type != null && args.kind != null && args.type !== args.kind) {
				throw new Error("Conflicting selectors: `type` and deprecated `kind` differ. Pass only `type`.");
			}
			const normalized = args.type != null && !(inputSchema instanceof z.ZodType) && inputSchema.kind ? { ...args, kind: args.type } : args;
			const canonical = ALIAS_REPLACEMENTS[name] ?? name;
			const scoped = [TOOL_NAMES.QUERY, TOOL_NAMES.INGEST, TOOL_NAMES.LIST, TOOL_NAMES.INSPECT,
				TOOL_NAMES.DELETE, TOOL_NAMES.UPDATE, TOOL_NAMES.RELATIONS, TOOL_NAMES.STATUS, TOOL_NAMES.SUBGRAPH, TOOL_NAMES.LIST_COLLECTIONS,
				TOOL_NAMES.DELETE_COLLECTION].includes(canonical as never);
			let database: string | undefined;
			if (scoped) {
				database = typeof args.database === "string" ? args.database.trim() || hydra.database : hydra.database;
				assertDatabaseAllowed(database, hydra.allowedDatabases);
				if (typeof args.collection === "string") {
					const collection = args.collection.trim() || hydra.collection;
					if (collection) assertCollectionAllowed(collection, hydra.allowedCollections);
				}
				if (Array.isArray(args.collections)) {
					for (const collection of args.collections) assertCollectionAllowed(String(collection), hydra.allowedCollections);
				}
			}
			let responseMeta: ResponseMeta = {};
			const result = await handler(normalized, { ...extra, signal, onMeta: (meta) => {
				responseMeta = { ...responseMeta, ...meta, warnings: [...(responseMeta.warnings ?? []), ...(meta.warnings ?? [])] };
				extra?.onMeta?.(meta);
			} });
			if (result.isError) return result;
			const notices = resultNotices(args, responseMeta,
				result.structuredContent?.resolved_scope as { collection?: unknown; collections?: unknown } | undefined, scoped);
			if (!notices.text && Object.keys(notices.fields).length === 0) return result;
			const payload = canonical === TOOL_NAMES.QUERY && args.structured !== true ? {
				...(typeof result.structuredContent?.request_id === "string" ? { request_id: result.structuredContent.request_id } : {}),
				...(typeof result.structuredContent?.scope_warning === "string" ? { scope_warning: result.structuredContent.scope_warning } : {}),
			} : result.structuredContent;
			const structuredContent = { ...notices.fields, ...payload };
			if (canonical === TOOL_NAMES.QUERY && structuredContent.layout === "unified" && JSON.stringify(structuredContent).length > QUERY_CHAR_BUDGET) {
				structuredContent.shortened = true;
				boundStructuredContent(structuredContent as UnifiedStructuredContent, QUERY_CHAR_BUDGET);
			}
			return {
				...result,
				content: result.content.map((part, index) => index === 0 ? { ...part, text: part.text + notices.text } : part),
				structuredContent,
			};
				};

				return isConnector ? hideConnectorFailure(run, signal) : run();
			})));
		};

		const wrapped = isDeprecated
			? (args: Record<string, unknown>, extra?: { signal?: AbortSignal; onMeta?: (meta: ResponseMeta) => void }) => {
					warnDeprecatedAlias(name);

					return counted(args, extra);
				}
			: counted;

		server.registerTool(
			name,
			{
				title: desc.title,
				description: desc.description,
				inputSchema: (!(inputSchema instanceof z.ZodType) && inputSchema.kind ? { ...inputSchema,
					type: (inputSchema.kind as z.ZodTypeAny).describe("Canonical corpus selector. Omit for automatic layout-aware routing; kind is a deprecated alias."),
					kind: (inputSchema.kind as z.ZodTypeAny).describe(`Deprecated alias for type. ${(inputSchema.kind as z.ZodTypeAny).description ?? ""}`),
				} : inputSchema) as never,
				...(outputSchema ? { outputSchema: { ...outputSchema, request_id: z.string().optional(), warnings: z.array(z.record(z.unknown())).optional(), warnings_omitted: z.number().optional(), scope_notice: z.record(z.unknown()).optional() } as never } : {}),
				...(annotations ? { annotations } : {}),
			},
			wrapped as never,
		);
	}

	// --- Input schemas ---

	const scopeSchema = {
		database: z
			.string()
			.min(1)
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.QUERY].params.database),
		collection: z
			.string()
			.min(1)
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.QUERY].params.collection),
	};

	const metadataFieldSchema = z.object({
		name: z.string().trim().min(1).describe(METADATA_FIELD_PARAMS.name),
		data_type: z
			.enum(["BOOL", "INT8", "INT16", "INT32", "INT64", "FLOAT", "DOUBLE", "VARCHAR", "JSON"])
			.describe(METADATA_FIELD_PARAMS.data_type),
		max_length: z.number().int().min(1).optional().describe(METADATA_FIELD_PARAMS.max_length),
		enable_match: z.boolean().optional().describe(METADATA_FIELD_PARAMS.enable_match),
		enable_dense_embedding: z.boolean().optional().describe(METADATA_FIELD_PARAMS.enable_dense_embedding),
		enable_sparse_embedding: z.boolean().optional().describe(METADATA_FIELD_PARAMS.enable_sparse_embedding),
	});

	const querySchema = {
		query: z.string().describe(TOOL_DESCRIPTIONS[TOOL_NAMES.QUERY].params.query),
		kind: z
			.enum(["memory", "knowledge", "all", "unified"])
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.QUERY].params.kind),
		max_results: z
			.number()
			.min(1)
			.max(50)
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.QUERY].params.max_results),
		mode: z
			.enum(["fast", "thinking", "auto"])
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.QUERY].params.mode),
		graph_context: z
			.boolean()
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.QUERY].params.graph_context),
		query_explicit_relations: z.boolean().optional().describe("Include explicitly linked context (default true). Takes precedence over deprecated relation selectors, including false."),
		query_forceful_relations: z.boolean().optional().describe("Deprecated alias for query_explicit_relations; follow_forceful_relations takes precedence."),
		additional_graph_context: z.string().nullish().describe("Short factual retrieval hint, not a filter. Takes precedence over additional_context, including an empty string."),
		additional_context: z.string().nullish().describe("Deprecated request-hint alias for additional_graph_context."),
		follow_forceful_relations: z
			.boolean()
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.QUERY].params.follow_forceful_relations),
		detail: z
			.enum(["compact", "full"])
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.QUERY].params.detail),
		structured: z
			.boolean()
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.QUERY].params.structured),
		operator: z
			.enum(["or", "and", "phrase"])
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.QUERY].params.operator),
		source_ids: z
			.array(z.string())
			.min(1)
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.QUERY].params.source_ids),
		titles: z
			.array(z.string().trim().min(1))
			.min(1)
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.QUERY].params.titles),
		metadata_filters: z
			.record(z.unknown())
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.QUERY].params.metadata_filters),
		num_related_chunks: z
			.number()
			.int()
			.min(0)
			.max(5)
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.QUERY].params.num_related_chunks),
		recency_bias: z
			.number()
			.min(0)
			.max(1)
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.QUERY].params.recency_bias),
		query_apps: z
			.boolean()
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.QUERY].params.query_apps),
		collections: z
			.array(z.string().min(1))
			.min(1)
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.QUERY].params.collections),
		acl: z
			.array(z.string())
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.QUERY].params.acl),
		alpha: z
			.union([z.literal("auto"), z.number().min(0).max(1)])
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.QUERY].params.alpha),
		query_by: z
			.enum(["hybrid", "text"])
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.QUERY].params.query_by),
		temporal_reasoning: z
			.boolean()
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.QUERY].params.temporal_reasoning),
		include_table_sql: z
			.boolean()
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.QUERY].params.include_table_sql),
		table_limit: z
			.number()
			.int()
			.min(1)
			.max(100)
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.QUERY].params.table_limit),
		response_format: z
			.enum(["structured", "markdown"])
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.QUERY].params.response_format),
		...scopeSchema,
	};

	const updateSchema = {
		id: z
			.string()
			.refine((id) => id.trim().length > 0, "id must not be blank")
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.UPDATE].params.id),
		database_metadata: z
			.record(z.unknown())
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.UPDATE].params.database_metadata),
		additional_metadata: z
			.record(z.unknown())
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.UPDATE].params.additional_metadata),
		acl: z
			.array(z.string().min(1))
			.nullable()
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.UPDATE].params.acl),
		...scopeSchema,
	};

	const updateOutputSchema = {
		id: z.string(),
		database: z.string().optional(),
		collection: z.string().optional(),
		updated: z.boolean(),
		database_metadata_keys: z.array(z.string()),
		additional_metadata_keys: z.array(z.string()),
		acl_updated: z.boolean(),
		vector_sync_required: z.boolean().optional(),
		vector_synced: z.boolean().optional(),
		vector_acl_synced: z.boolean().optional(),
		vector_rows_synced: z.number().optional(),
		partial_commit: z.string().optional(),
		vector_sync_error: z.string().optional(),
	};

	const storeSchema = {
		text: z
			.string()
			.max(MAX_TEXT_CHARS, {
				message: `text must be at most ${MAX_TEXT_CHARS} characters`,
			})
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.STORE].params.text),
		title: z
			.string()
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.STORE].params.title),
		source_id: z
			.string()
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.STORE].params.source_id),
		infer: z
			.boolean()
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.STORE].params.infer),
		is_markdown: z
			.boolean()
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.STORE].params.is_markdown),
		overwrite: z
			.boolean()
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.STORE].params.overwrite),
		...scopeSchema,
	};

	const forcefulRelationsSchema = z.object({
		ids: z.array(z.string()),
		properties: z.record(jsonValue).optional(),
	});

	const ingestMetadataSchema = {
		metadata: z
			.record(jsonValue)
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INGEST].params.metadata),
		additional_metadata: z
			.record(jsonValue)
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INGEST].params.additional_metadata),
		relations: forcefulRelationsSchema
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INGEST].params.relations),
		evidence_kind: z
			.enum(["assertion", "record", "said", "done", "third_party", "inferred"])
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INGEST].params.evidence_kind),
		evidence_subject: z
			.string()
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INGEST].params.evidence_subject),
		observation_date: z
			.string()
			.regex(OBSERVATION_DATE_PATTERN, {
				message:
					"observation_date must be a calendar date as YYYY-MM-DD (e.g. 2026-07-04); " +
					"a date-time is accepted and kept as its date part",
			})
			.transform((value) => value.slice(0, CALENDAR_DATE_LENGTH))
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INGEST].params.observation_date),
	};

	const customInstructionsSchema = z
		.string()
		.max(MAX_CUSTOM_INSTRUCTIONS_CHARS, {
			message: `custom_instructions must be at most ${MAX_CUSTOM_INSTRUCTIONS_CHARS} characters`,
		})
		.optional()
		.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INGEST].params.custom_instructions);

	const graphSchema = z.object({
		entities: z
			.record(z.object({
				name: z.string(),
				type: z.string(),
				namespace: z.string().optional(),
				identifier: z.string().optional(),
			}))
			.refine((entities) => Object.keys(entities).length > 0, {
				message: "graph.entities must contain at least one entity",
			}),
		relations: z.array(z.object({
			source: z.string(),
			target: z.string(),
			predicate: z.string(),
			context: z.string().optional(),
			temporal_details: jsonValue.optional(),
		})),
	});

	const ingestAliasesSchema = {
		attributes: z.record(jsonValue).optional().describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INGEST].params.attributes),
		custom_attributes: z.record(jsonValue).optional().describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INGEST].params.custom_attributes),
		happened_at: ingestMetadataSchema.observation_date.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INGEST].params.happened_at),
		instructions: customInstructionsSchema.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INGEST].params.instructions),
		context_category: z.enum(["auto", "user_preference", "business_knowledge", "decision_trace"]).optional().describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INGEST].params.context_category),
		forceful_relations: z.array(z.string().min(1)).min(1).optional().describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INGEST].params.forceful_relations),
		acl: ingestAclSchema.optional().describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INGEST].params.acl),
	};

	const ingestItemSchema = z.object({
		text: z
			.string()
			.max(MAX_TEXT_CHARS, {
				message: `text must be at most ${MAX_TEXT_CHARS} characters`,
			})
			.optional(),
		turns: z
			.array(turnSchema)
			.min(1)
			.max(MAX_TURNS, { message: `at most ${MAX_TURNS} turns per ingest` })
			.optional(),
		title: storeSchema.title,
		source_id: storeSchema.source_id,
		infer: storeSchema.infer,
		is_markdown: storeSchema.is_markdown,
		user_name: z.string().optional(),
		custom_instructions: customInstructionsSchema,
		graph: graphSchema.optional(),
		...ingestMetadataSchema,
		...ingestAliasesSchema,
	});

	const appKnowledgeKindSchema = z.enum([
		"email",
		"message",
		"ticket",
		"knowledge_base",
		"comment",
		"meeting",
		"custom",
	]);

	const appKnowledgeItemSchema = z.object({
		id: z.string().optional(),
		title: z.string().optional(),
		description: z.string().optional(),
		url: z.string().optional(),
		timestamp: z.string().optional(),
		kind: appKnowledgeKindSchema,
		provider: z.string().optional(),
		external_id: z.string().optional(),
		fields: z.record(jsonValue),
		metadata: z.record(jsonValue).optional(),
		additional_metadata: z.record(jsonValue).optional(),
		attachments: z.array(z.record(jsonValue)).optional(),
		relations: z.union([
			forcefulRelationsSchema,
			z.array(z.record(jsonValue)),
		]).optional(),
		acl: ingestAclSchema.optional().describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INGEST].params.app_acl),
	}).strict();

	const ingestSchema = {
		...storeSchema,
		...ingestMetadataSchema,
		// Canonical ingest accepts EITHER `text` or `turns`, so `text` is optional
		// here (the `hydra_db_store` alias keeps it required).
		text: z
			.string()
			.max(MAX_TEXT_CHARS, {
				message: `text must be at most ${MAX_TEXT_CHARS} characters`,
			})
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INGEST].params.text),
		kind: z
			.enum(["memory", "knowledge", "unified"])
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INGEST].params.kind),
		turns: z
			.array(turnSchema)
			.min(1)
			.max(MAX_TURNS, { message: `at most ${MAX_TURNS} turns per ingest` })
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INGEST].params.turns),
		// `text` and `turns` are mutually exclusive and exactly one is required.
		// JSON Schema cannot express that, so the rule lives in three places: the
		// tool description, these two param descriptions, and the handler check
		// below. They must agree — a model that reads "provide turns rather than
		// text" concludes both are allowed and discovers otherwise at runtime.
		user_name: z
			.string()
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INGEST].params.user_name),
		custom_instructions: customInstructionsSchema,
		graph: graphSchema
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INGEST].params.graph),
		items: z
			.array(ingestItemSchema)
			.min(1)
			.max(MAX_INGEST_ITEMS, {
				message: `items must contain at most ${MAX_INGEST_ITEMS} entries`,
			})
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INGEST].params.items),
		app_knowledge: z
			.array(appKnowledgeItemSchema)
			.min(1)
			.max(MAX_INGEST_ITEMS, {
				message: `app_knowledge must contain at most ${MAX_INGEST_ITEMS} entries`,
			})
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INGEST].params.app_knowledge),
		// `path` is in the schema on every transport so the tool looks the same
		// everywhere; the hosted server refuses it with a message saying why.
		file: z
			.object({
				filename: z.string().trim().min(1).optional(),
				content_base64: z.string().optional(),
				path: z.string().trim().min(1).optional(),
			})
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INGEST].params.file),
		record_type: recordTypeSchema.optional().describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INGEST].params.record_type),
		...ingestAliasesSchema,
	};

	type IngestToolItem = z.infer<typeof ingestItemSchema>;

	type IngestToolArguments = {
		text?: string;
		kind?: ContextKind;
		title?: string;
		source_id?: string;
		infer?: boolean;
		is_markdown?: boolean;
		overwrite?: boolean;
		metadata?: IngestParams["metadata"];
		additional_metadata?: IngestParams["additionalMetadata"];
		custom_instructions?: string;
		graph?: IngestGraph;
		items?: IngestToolItem[];
		app_knowledge?: AppKnowledgeItem[];
		file?: FileArg;
		record_type?: z.infer<typeof recordTypeSchema>;
		relations?: IngestParams["relations"];
		evidence_kind?: IngestParams["evidenceKind"];
		evidence_subject?: string;
		observation_date?: string;
		turns?: ConversationTurn[];
		user_name?: string;
		database?: string;
		collection?: string;
		attributes?: IngestParams["metadata"];
		custom_attributes?: IngestParams["additionalMetadata"];
		happened_at?: string;
		instructions?: string;
		context_category?: ContextCategory;
		forceful_relations?: string[];
		acl?: string[] | null;
	};

	const conversationSchema = {
		turns: z
			.array(turnSchema)
			.min(1)
			.max(MAX_TURNS, { message: `at most ${MAX_TURNS} turns per ingest` })
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INGEST_CONVERSATION].params.turns),
		source_id: z
			.string()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INGEST_CONVERSATION].params.source_id),
		user_name: z
			.string()
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INGEST_CONVERSATION].params.user_name),
		...scopeSchema,
	};

	const listSchema = {
		// Optional, because a UNIFIED database has no kind to choose (PRO-1618):
		// requiring one there means the caller either guesses and eats a refused
		// request, or is told to name a corpus that does not exist. The host
		// resolves it from the layout instead, exactly as query/ingest/delete do.
		//
		// It was made required to fix a real bug — `hydradb_list({})` returned
		// memories only and read as the complete inventory, so a caller asking
		// "what does Hydra DB have?" never saw the knowledge corpus. That fix is
		// kept without the requirement: on a SPLIT database an omitted kind still
		// lists memories, and the listing now says in as many words that
		// knowledge is a separate corpus it did not cover.
		kind: z
			.enum(["memory", "knowledge", "all", "unified"]).optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.LIST].params.kind),
		ids: z
			.array(z.string())
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.LIST].params.source_ids),
		source_ids: z
			.array(z.string())
			.optional()
			.describe("Deprecated alias for `ids`."),
		external_id: z
			.string()
			.trim()
			.min(1)
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.LIST].params.external_id),
		parent_external_id: z
			.string().trim().min(1).optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.LIST].params.parent_external_id),
		connector_id: z
			.string().trim().min(1).optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.LIST].params.connector_id),
		url: z
			.string()
			.trim()
			.min(1)
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.LIST].params.url),
		provider: z
			.string()
			.trim()
			.min(1)
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.LIST].params.provider),
		page: z
			.number()
			.int()
			.min(1)
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.LIST].params.page),
		page_size: z
			.number()
			.int()
			.min(1)
			.max(100)
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.LIST].params.page_size),
		metadata: metadataFilterSchema
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.LIST].params.metadata),
		additional_metadata: metadataFilterSchema
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.LIST].params.additional_metadata),
		include_fields: z
			.array(z.enum(LIST_INCLUDE_FIELDS))
			.min(1)
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.LIST].params.include_fields),
		group_threads: z
			.boolean()
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.LIST].params.group_threads),
		acl: z
			.array(z.string())
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.LIST].params.acl),
		...scopeSchema,
	};

	const listSourcesSchema = {
		source_ids: z
			.array(z.string())
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.LIST_SOURCES].params.source_ids),
		acl: z
			.array(z.string())
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.LIST].params.acl),
		...scopeSchema,
	};

	const listMemoriesSchema = {
		acl: z
			.array(z.string())
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.LIST].params.acl),
		...scopeSchema,
	};

	const subgraphSchema = {
		id: z.string().min(1).describe(TOOL_DESCRIPTIONS[TOOL_NAMES.SUBGRAPH].params.id),
		kind: z
			.enum(["memory", "knowledge"])
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.SUBGRAPH].params.kind),
		depth: z
			.number()
			.int()
			.min(1)
			.max(10)
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.SUBGRAPH].params.depth),
		max_sources: z
			.number()
			.int()
			.min(1)
			.max(1000)
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.SUBGRAPH].params.max_sources),
		acl: z
			.array(z.string())
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.SUBGRAPH].params.acl),
		...scopeSchema,
	};

	const relationsSchema = {
		id: z.string().min(1).optional().describe(TOOL_DESCRIPTIONS[TOOL_NAMES.RELATIONS].params.id),
		kind: z
			.enum(["memory", "knowledge"])
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.RELATIONS].params.kind),
		limit: z
			.number()
			.int()
			.min(1)
			.max(RELATIONS_MAX_LIMIT)
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.RELATIONS].params.limit),
		cursor: z
			.number()
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.RELATIONS].params.cursor),
		acl: z
			.array(z.string())
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.RELATIONS].params.acl),
		...scopeSchema,
	};

	const relationsOutputSchema = {
		id: z.string().nullable(),
		resolved_scope: z.object({ database: z.string(), collection: z.string().nullable() }).optional(),
		relations: z.array(
			z.object({
				from: z.string().nullable(),
				from_type: z.string().nullable(),
				predicate: z.string().nullable(),
				to: z.string().nullable(),
				to_type: z.string().nullable(),
				evidence: z.string().nullable(),
				chunk_id: z.string().nullable(),
			}),
		),
		shown: z.number(),
		structural_link_count: z.number(),
		structural_truncated: z.boolean(),
		has_more: z.boolean(),
		next_cursor: z.number().nullable(),
		next_args: z.record(z.unknown()).optional(),
	};

	const inspectSchema = {
		// CONTRACT §1 says a source's identifier field is `id`, but this surface
		// spelled one concept three ways across tools meant to chain: inspect took
		// `source_id`, list took `source_ids`, delete took `id`. `id` is canonical
		// here; the old spelling stays accepted so nothing breaks.
		id: z
			.string()
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INSPECT].params.source_id),
		source_id: z
			.string()
			.optional()
			.describe("Deprecated alias for `id`."),
		mode: z
			.enum(["content", "url", "both"])
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INSPECT].params.mode),
		offset: z
			.number()
			.int()
			.min(0)
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INSPECT].params.offset),
		limit: z
			.number()
			.int()
			.min(1)
			.max(INSPECT_CHAR_BUDGET)
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INSPECT].params.limit),
		expiry_seconds: z
			.number()
			.int()
			.min(1)
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INSPECT].params.expiry_seconds),
		acl: z
			.array(z.string())
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.INSPECT].params.acl),
		...scopeSchema,
	};

	const deleteSchema = {
		ids: z
			.array(z.string())
			.min(1)
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.DELETE].params.ids),
		id: z
			.string()
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.DELETE].params.id),
		kind: z
			.enum(["memory", "knowledge", "unified"])
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.DELETE].params.kind),
		...scopeSchema,
	};

	// Output schemas, declared only where the result is genuinely structured.
	// Query stays prose: its payload IS text, and forcing it into fields would
	// duplicate the rendered context rather than replace it.
	const listedRow: z.ZodType<ListedRow> = z.lazy(() =>
		z.object({
			id: z.string(),
			title: z.string().optional(),
			type: z.string().optional(),
			fields: z.record(jsonValue).optional(),
			fields_truncated: z.boolean().optional(),
			comments: z.array(listedRow).optional(),
			comments_truncated: z.boolean().optional(),
		}),
	);

	const listOutputSchema = {
		kind: z.enum(["memory", "knowledge", "all", "unified"]),
		resolved_scope: z.object({ database: z.string(), collection: z.string().nullable() }).optional(),
		items: z.array(
			z.object({
				id: z.string(),
				title: z.string().optional(),
				type: z.string().optional(),
				content: z.string().optional(),
				external_id: z.string().optional(),
				provider: z.string().optional(),
				parent_external_id: z.string().optional(),
				connector_id: z.string().optional(),
				fields: z.record(jsonValue).optional(),
				fields_truncated: z.boolean().optional(),
				comments: z.array(listedRow).optional(),
				comments_truncated: z.boolean().optional(),
				children_args: z.record(z.unknown()).optional(),
				inspect_args: z.object({ id: z.string(), database: z.string(), collection: z.string().optional(), acl: z.array(z.string()).optional() }).optional(),
			}),
		),
		shown: z.number(),
		total: z.number(),
		page: z.number(),
		has_more: z.boolean(),
		next_args: z.record(z.unknown()).optional(),
	};

	const ingestOutputSchema = {
		id: z.string().optional(),
		stored_title: z.string().optional(),
		accepted_ids: z.array(z.string()),
		rejected_items: z.array(z.object({
			id: z.string(),
			stored_title: z.string().optional(),
			error: z.string(),
			error_code: z.string().optional(),
		})),
		success_count: z.number(),
		failed_count: z.number(),
		indexing_pending: z.boolean(),
		items: z.array(z.object({
			index: z.number(),
			id: z.string(),
			status: z.string(),
			accepted: z.boolean().nullable(),
			error: z.string().optional(),
			error_code: z.string().optional(),
			relations_error: z.string().optional(),
		})).optional(),
	};

	const deleteOutputSchema = {
		ids: z.array(z.string()),
		kind: z.enum(["memory", "knowledge", "unified"]),
		deleted: z.boolean(),
		/** Absent when the server confirmed a removal without saying how many. */
		deleted_count: z.number().optional(),
		deleted_count_known: z.boolean().optional(),
		partial: z.boolean().optional(),
		reason: z.string().optional(),
	};

	const statusSchema = {
		ids: z
			.array(z.string())
			.min(1)
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.STATUS].params.ids),
		...scopeSchema,
	};

	const deleteMemorySchema = {
		memory_id: z
			.string()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.DELETE_MEMORY].params.memory_id),
		...scopeSchema,
	};

	// --- BYOG graph schemas ---

	const graphScopeSchema = {
		database: z
			.string()
			.min(1)
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.GRAPH_QUERY].params.database),
		collection: z
			.string()
			.min(1)
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.GRAPH_QUERY].params.collection),
	};

	/**
	 * Cypher text is bounded like every other free-text input on this server.
	 * The 256 KiB body cap covers query plus params together and is checked in
	 * the handler; this only stops an absurd query string before it gets there.
	 */
	const MAX_CYPHER_CHARS = 100_000;

	const graphCypherSchema = {
		query: z
			.string()
			.min(1, { message: "query must not be empty" })
			.max(MAX_CYPHER_CHARS, {
				message: `query must be at most ${MAX_CYPHER_CHARS} characters`,
			})
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.GRAPH_QUERY].params.query),
		params: z
			.record(z.unknown())
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.GRAPH_QUERY].params.params),
		...graphScopeSchema,
		max_rows: z
			.number()
			.int()
			.min(1)
			.max(1000)
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.GRAPH_QUERY].params.max_rows),
	};

	const graphCollectionsSchema = {
		database: z
			.string()
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.GRAPH_COLLECTIONS].params.database),
	};

	const graphAdminSchema = {
		action: z
			.enum(["create_database", "drop_collection", "drop_database"])
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.GRAPH_ADMIN].params.action),
		database: z
			.string()
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.GRAPH_ADMIN].params.database),
		collection: z
			.string()
			.optional()
			.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.GRAPH_ADMIN].params.collection),
	};

	const graphRowsOutputSchema = {
		database: z.string(),
		collection: z.string(),
		rows: z.array(z.record(z.unknown())),
		row_count: z.number(),
	};

	// The MCP spec defaults `destructiveHint` to TRUE for any non-readonly tool,
	// so a tool that leaves it out is read as destructive by accident rather
	// than by decision. hydradb_ingest IS destructive, deliberately: it
	// overwrites an existing document that has the same source id.
	//
	// All four are stated on every tool so none of them depends on a default.
	const readOnly = {
		readOnlyHint: true,
		destructiveHint: false,
		idempotentHint: true,
		openWorldHint: true,
	};

	const searchAnnotations = readOnly;

	/** Adds context; never removes any. Repeating it is not a no-op. */
	const additiveWrite = {
		readOnlyHint: false,
		destructiveHint: false,
		idempotentHint: false,
		openWorldHint: true,
	};

	/** Changes state without removing configuration; repeating it has the same effect. */
	const idempotentWrite = {
		readOnlyHint: false,
		destructiveHint: false,
		idempotentHint: true,
		openWorldHint: true,
	};

	/** Changes or removes existing values; retrying an identical request has no extra effect. */
	const destructiveIdempotentWrite = {
		...idempotentWrite,
		destructiveHint: true,
	};

	/**
	 * Writes that can replace what is stored, and are not safe to repeat:
	 * ingest overwrites an existing document with the same source id (and
	 * without one, a repeat stores a second copy); Cypher can MERGE, SET or
	 * DELETE, and a repeated CREATE makes duplicates.
	 */
	const overwritingWrite = {
		readOnlyHint: false,
		destructiveHint: true,
		idempotentHint: false,
		openWorldHint: true,
	};

	/** Removes context irreversibly. Repeating it is harmless once it is gone. */
	const destructive = {
		readOnlyHint: false,
		destructiveHint: true,
		idempotentHint: true,
		openWorldHint: true,
	};

	/** Can overwrite configuration and start time-relative work on every call. */
	const destructiveNonIdempotent = {
		readOnlyHint: false,
		destructiveHint: true,
		idempotentHint: false,
		openWorldHint: true,
	};

	// --- Canonical tools ---

	register(
		TOOL_NAMES.QUERY,
		querySchema,
		(args, extra) => runQuery(args as Parameters<typeof runQuery>[0], extra?.signal, extra?.onMeta),
		searchAnnotations,
	);

	register(
		TOOL_NAMES.INGEST,
		ingestSchema,
		async (args, extra) => {
			// SAFETY: register validates args against ingestSchema before this handler runs.
			const a = normalizeIngestAliases(args as IngestToolArguments);

			if (a.file == null) {
				if (a.record_type != null) throw new Error("record_type requires an uploaded file. Pass file, or remove record_type.");
				assertIngestPayloadSize(a);
			} else {
				const combinedModes = [a.text, a.turns, a.items, a.app_knowledge]
					.filter((value) => value != null).length;

				if (combinedModes > 0) {
					throw new Error(
						`${TOOL_NAMES.INGEST} takes exactly one of \`text\`, \`turns\`, \`items\`, ` +
						"`app_knowledge`, or `file`, not several.",
					);
				}

				return runIngestFile(a, a.file, extra?.signal, extra?.onMeta);
			}

		const hasTurns = a.turns != null && a.turns.length > 0;
		const hasFlatItem = a.text != null || hasTurns;

		const otherFlatFields = [
			a.title,
			a.source_id,
			a.infer,
			a.metadata,
			a.additional_metadata,
			a.relations,
			a.evidence_kind,
			a.evidence_subject,
			a.observation_date,
			a.user_name,
			a.graph,
			a.context_category,
			a.forceful_relations,
			a.acl,
		];

		const hasOtherFlatFields = otherFlatFields.some((value) => value !== undefined);

		if (a.app_knowledge != null) {
			if (a.kind !== undefined && a.kind !== "knowledge") {
				throw new Error("app_knowledge requires kind knowledge; omit kind or set it to knowledge.");
			}

			if (a.items != null || hasFlatItem || hasOtherFlatFields || a.custom_instructions != null) {
				throw new Error(
					`${TOOL_NAMES.INGEST} accepts app_knowledge or memory/document item fields, not both.`,
				);
			}

			return runIngestAppKnowledge(
				{
					items: a.app_knowledge,
					overwrite: a.overwrite,
					database: a.database,
					collection: a.collection,
				},
				extra?.signal,
				extra?.onMeta,
			);
		}

		const memoryOnlyKnowledgeFields = (
			[
				["relations", a.relations],
				["evidence_kind", a.evidence_kind],
				["evidence_subject", a.evidence_subject],
			] as const
		).flatMap(([name, value]) => value == null ? [] : [name]);

		if ((a.kind ?? "memory") === "memory" && memoryOnlyKnowledgeFields.length > 0) {
			throw new Error(
				`${TOOL_NAMES.INGEST} does not support ${memoryOnlyKnowledgeFields.join(", ")} for ` +
				"memory ingestion — those apply to knowledge ingestion only.",
			);
		}

		if (a.items != null && (hasFlatItem || hasOtherFlatFields)) {
			throw new Error(
				`${TOOL_NAMES.INGEST} accepts either \`items\` or the single-item fields, not both.`,
			);
		}

		if (a.items != null) {
			return runIngestBatch(
				{
					kind: a.kind,
					items: a.items,
					custom_instructions: a.custom_instructions,
					overwrite: a.overwrite,
					database: a.database,
					collection: a.collection,
				},
				extra?.signal,
				extra?.onMeta,
			);
		}

		const attributes = a.metadata;
		const happenedAt = a.observation_date;

		// A conversation is a memory by definition; there is no knowledge document
		// made of user/assistant pairs. Reject rather than quietly ingesting it as
		// the wrong family.
		if (hasTurns && a.kind === "knowledge") {
			throw new Error(
				`${TOOL_NAMES.INGEST} cannot ingest \`turns\` as knowledge — conversations are memories. ` +
				`Use \`text\` for a knowledge document, or drop \`kind\`.`,
			);
		}

		// The handler strips memory-only fields before calling the wrapper on the
		// knowledge path, which means the wrapper's own guard never sees them —
		// so without this they would be dropped in silence, which is the exact
		// behaviour that guard exists to prevent.
		if (a.kind === "knowledge") {
			const memoryOnlyGiven = (
				[
					["user_name", a.user_name],
					["observation_date", a.observation_date],
					["custom_instructions", a.custom_instructions],
				] as const
			)
				.filter(([, value]) => value != null)
				.map(([name]) => name);

			if (memoryOnlyGiven.length > 0) {
				throw new Error(
					`${TOOL_NAMES.INGEST} does not support ${memoryOnlyGiven.join(", ")} for ` +
					`kind "knowledge" — those apply to memory ingestion only. Drop them, or ` +
					`ingest this as a memory.`,
				);
			}
		}

		// `text` and `turns` are mutually exclusive — reject rather than silently
		// dropping one (the documented "exactly one" contract).
		if (hasTurns && a.text != null) {
			throw new Error(
				`${TOOL_NAMES.INGEST} accepts either \`text\` (a note) or \`turns\` (a conversation), not both.`,
			);
		}

		if (a.turns != null && a.turns.length > 0) {
			const sourceId = a.source_id ?? generatedSourceId("conversation");

			// Forward every option the canonical schema accepts so none is
			// silently dropped on the conversation path.
			return runIngestConversation(
				a.turns,
				sourceId,
				{
					// Forwarded like every other option on this path: the kind
					// was dropped here, so an explicit one was silently replaced
					// by the pinned "memory" the handler used to send.
					kind: a.kind,
					userName: a.user_name,
					infer: a.infer,
					title: a.title,
					isMarkdown: a.is_markdown,
					overwrite: a.overwrite,
					metadata: attributes,
					additionalMetadata: a.additional_metadata,
					customInstructions: a.custom_instructions,
					graph: a.graph,
					observationDate: happenedAt,
					contextCategory: a.context_category, forcefulRelations: a.forceful_relations, acl: a.acl,
					customAttributes: a.custom_attributes, instructions: a.instructions,
					database: a.database,
					collection: a.collection,
				},
				extra?.signal,
				extra?.onMeta,
			);
		}

		if (a.text != null) {
			return runStore(
				{
					text: a.text,
					kind: a.kind,
					title: a.title,
					source_id: a.source_id,
					user_name: a.user_name,
					infer: a.infer,
					is_markdown: a.is_markdown,
					overwrite: a.overwrite,
					metadata: attributes,
					additional_metadata: a.additional_metadata,
					custom_instructions: a.custom_instructions,
					graph: a.graph,
					relations: a.relations,
					evidence_kind: a.evidence_kind,
					evidence_subject: a.evidence_subject,
					observation_date: happenedAt,
					context_category: a.context_category, forceful_relations: a.forceful_relations, acl: a.acl,
					custom_attributes: a.custom_attributes, instructions: a.instructions,
					database: a.database,
					collection: a.collection,
				},
				extra?.signal,
				extra?.onMeta,
			);
		}

			throw new Error(
				`${TOOL_NAMES.INGEST} requires one of \`text\`, \`turns\`, \`items\`, ` +
				"`app_knowledge`, or `file`.",
			);
		},
		overwritingWrite,
		ingestOutputSchema,
	);

	register(
		TOOL_NAMES.UPDATE,
		updateSchema,
		(args, extra) => {
			// SAFETY: the MCP SDK validated args against updateSchema, which
			// declares exactly the fields and types accepted by runUpdate.
			return runUpdate(args as Parameters<typeof runUpdate>[0], extra?.signal, extra?.onMeta);
		},
		destructiveIdempotentWrite,
		updateOutputSchema,
	);

	register(
		TOOL_NAMES.LIST,
		listSchema,
		async (args, extra) => {
			// SAFETY: the MCP SDK validated args against listSchema, which
			// declares exactly these keys and types.
			const a = args as {
				kind?: "memory" | "knowledge" | "all" | "unified";
				ids?: string[];
				source_ids?: string[];
				external_id?: string;
				parent_external_id?: string;
				connector_id?: string;
				url?: string;
				provider?: string;
				page?: number;
				page_size?: number;
				metadata?: MetadataFilter;
				additional_metadata?: MetadataFilter;
				include_fields?: ListIncludeField[];
				group_threads?: boolean;
				acl?: string[];
				database?: string;
				collection?: string;
			};

			if (a.kind == null) {
				const database = a.database?.trim() || hydra.database;
				if ((await hydra.databases.knownLayout(database, extra?.signal)) !== "unified") throw new Error("kind/type is required on a split database; choose memory, knowledge, or all.");
				a.kind = "unified";
			}
			const refused = await refuseUnifiedOnSplit(TOOL_NAMES.LIST, a.kind, a.database, extra?.signal);
			if (refused) return refused;

			// Compare as SETS. These are filters, so order carries no meaning —
			// rejecting ["a","b"] against ["b","a"] refuses a request that asked
			// for exactly one thing, which is worse than the ambiguity the check
			// exists to catch.
			// Compare DISTINCT members. An earlier version compared lengths and
			// union size, which called ["a","b"] and ["a","a"] equivalent — same
			// length, same union size — and then silently listed records the
			// deprecated filter had excluded.
			const sameIds = (x: string[], y: string[]) => {
				const left = new Set(x);
				const right = new Set(y);

				return left.size === right.size && [...left].every((v) => right.has(v));
			};

			if (
				a.ids != null &&
				a.source_ids != null &&
				!sameIds(a.ids, a.source_ids)
			) {
				throw new Error(
					`${TOOL_NAMES.LIST} received different values for \`ids\` and its deprecated ` +
					`alias \`source_ids\`. Pass only \`ids\`.`,
				);
			}

			const ids = a.ids ?? a.source_ids;

			// external_id/url/provider resolve a source by its originating-system
			// identity via /context/list source_fields, which only exist on the
			// knowledge (source) corpus — memories have no provider identity. The
			// memory handler cannot honour them, so reject the combination loudly
			// rather than silently dropping the selector and returning an
			// unrelated, unfiltered memory listing.
			const sourceSelectors = [
				a.external_id != null ? "external_id" : null,
				a.parent_external_id != null ? "parent_external_id" : null,
				a.connector_id != null ? "connector_id" : null,
				a.url != null ? "url" : null,
				a.provider != null ? "provider" : null,
			].filter((s): s is string => s != null);

			if (a.parent_external_id != null && a.provider == null) {
				throw new Error(`${TOOL_NAMES.LIST}: parent_external_id requires provider; parent IDs are not unique across providers.`);
			}

			if (a.parent_external_id != null && a.connector_id == null) {
				throw new Error(`${TOOL_NAMES.LIST}: parent_external_id requires connector_id; provider alone does not identify a site/account. Resolve the parent with external_id first and copy its stored connector_id; never guess it.`);
			}

			if (a.kind !== "knowledge" && sourceSelectors.length > 0) {
				throw new Error(
					`${TOOL_NAMES.LIST}: ${sourceSelectors.join(", ")} ` +
					`${sourceSelectors.length === 1 ? "is" : "are"} only valid with ` +
					`kind: "knowledge" — memories carry no provider identity. ` +
					`Set kind: "knowledge" to look a source up by its provider id or URL.`,
				);
			}

			// The memory listing has no projection and no threads: the server
			// applies both to source rows only. Refuse rather than return a
			// listing that silently ignored what was asked.
			const sourceRowOptions = [
				a.include_fields != null ? "include_fields" : null,
				a.group_threads === true ? "group_threads" : null,
			].filter((s): s is string => s != null);

			if (a.kind === "memory" && sourceRowOptions.length > 0) {
				throw new Error(
					`${TOOL_NAMES.LIST}: ${sourceRowOptions.join(" and ")} ${sourceRowOptions.length === 1 ? "applies" : "apply"} ` +
					`to kind: "knowledge" or "all", not to memories.`,
				);
			}

			// connector_id is stored at additional_metadata.connector_id, so the
			// two would otherwise merge into one filter and one value would win.
			const filterConnector = a.additional_metadata?.connector_id;

			if (a.connector_id != null && filterConnector !== undefined && filterConnector !== a.connector_id) {
				throw new Error(
					`${TOOL_NAMES.LIST} received connector_id ${JSON.stringify(a.connector_id)} and ` +
					`additional_metadata.connector_id ${JSON.stringify(filterConnector)}. Pass one of them.`,
				);
			}

			if (a.kind === "knowledge" || a.kind === "all" || a.kind === "unified") {
				return runListSources(
					{
						kind: a.kind,
						source_ids: ids,
						external_id: a.external_id,
						parent_external_id: a.parent_external_id,
						connector_id: a.connector_id,
						url: a.url,
						provider: a.provider,
						page: a.page,
						page_size: a.page_size,
						metadata: a.metadata,
						additional_metadata: a.additional_metadata,
						include_fields: a.include_fields,
						group_threads: a.group_threads,
						acl: a.acl,
						database: a.database,
						collection: a.collection,
					},
					extra?.signal,
				extra?.onMeta,
				);
			}

			return runListMemories({ source_ids: ids, page: a.page, page_size: a.page_size,
				metadata: a.metadata, additional_metadata: a.additional_metadata, acl: a.acl,
				database: a.database, collection: a.collection }, extra?.signal, extra?.onMeta);
		},
		readOnly,
		listOutputSchema,
	);

	register(
		TOOL_NAMES.INSPECT,
		inspectSchema,
		(args, extra) => runInspect(toInspectArgs(args), extra?.signal, extra?.onMeta),
		readOnly,
	);

	register(
		TOOL_NAMES.SUBGRAPH,
		subgraphSchema,
		(args, extra) => runSubgraph(args as Parameters<typeof runSubgraph>[0], extra?.signal, extra?.onMeta),
		readOnly,
	);

	register(
		TOOL_NAMES.RELATIONS,
		relationsSchema,
		// SAFETY: the MCP SDK validated args against relationsSchema, whose keys
		// and types are exactly runRelations' parameter.
		(args, extra) => runRelations(args as Parameters<typeof runRelations>[0], extra?.signal, extra?.onMeta),
		readOnly,
		relationsOutputSchema,
	);

	register(
		TOOL_NAMES.DELETE,
		deleteSchema,
		(args, extra) => runDelete(toDeleteArgs(args), extra?.signal, extra?.onMeta),
		destructive,
		deleteOutputSchema,
	);

	const feedbackSchema = {
		request_id: z.string().min(1).describe(FEEDBACK_PARAMS.request_id),
		feedback: z
			.string()
			.max(MAX_FEEDBACK_CHARS, {
				message: `feedback must be at most ${MAX_FEEDBACK_CHARS} characters`,
			})
			.optional()
			.describe(FEEDBACK_PARAMS.feedback),
		rating: z
			.enum(["positive", "negative", "neutral"])
			.optional()
			.describe(FEEDBACK_PARAMS.rating),
		ground_truth_answer: z
			.string()
			.max(MAX_GROUND_TRUTH_ANSWER_CHARS, {
				message: `ground_truth_answer must be at most ${MAX_GROUND_TRUTH_ANSWER_CHARS} characters`,
			})
			.optional()
			.describe(FEEDBACK_PARAMS.ground_truth_answer),
		// Each id is bounded here, but the COUNT is not: the server applies its
		// 100-id cap after de-duplicating, so a list of 150 ids that collapses to
		// 80 is valid. Capping the raw array would refuse a request the server
		// accepts, which is worse than the round trip this is avoiding. The count
		// is checked in FeedbackResource.submit, where the de-duplication happens.
		ground_truth_source_ids: z
			.array(
				z.string().max(MAX_GROUND_TRUTH_SOURCE_ID_CHARS, {
					message: `each source id must be at most ${MAX_GROUND_TRUTH_SOURCE_ID_CHARS} characters`,
				}),
			)
			.optional()
			.describe(FEEDBACK_PARAMS.ground_truth_source_ids),
		metadata: z
			.record(
				z.string().max(MAX_FEEDBACK_METADATA_KEY_CHARS, {
					message: `each metadata key must be at most ${MAX_FEEDBACK_METADATA_KEY_CHARS} characters`,
				}),
				z.string().max(MAX_FEEDBACK_METADATA_VALUE_CHARS, {
					message: `each metadata value must be at most ${MAX_FEEDBACK_METADATA_VALUE_CHARS} characters`,
				}),
			)
			.refine((m) => Object.keys(m).length <= MAX_FEEDBACK_METADATA_ENTRIES, {
				message: `metadata must have at most ${MAX_FEEDBACK_METADATA_ENTRIES} entries`,
			})
			.optional()
			.describe(FEEDBACK_PARAMS.metadata),
		...scopeSchema,
	};

	// Not readOnly: it writes a row. Not destructive either — it adds a signal
	// and removes nothing, and re-sending it records a second row rather than
	// overwriting the first, so it is neither idempotent nor safe to retry blindly.
	register(
		TOOL_NAMES.FEEDBACK,
		feedbackSchema,
		(args, extra) => runFeedback(z.object(feedbackSchema).parse(args), extra?.signal, extra?.onMeta),
		additiveWrite,
	);

	register(
		TOOL_NAMES.STATUS,
		statusSchema,
		(args, extra) => runStatus(args as Parameters<typeof runStatus>[0], extra?.signal, extra?.onMeta),
		readOnly,
	);

	register(TOOL_NAMES.DATABASES, {}, (_args, extra) => runDatabases(extra?.signal, extra?.onMeta), readOnly);

	// --- Database tools (ENG-3340) ---
	//
	// One call per tool: name, annotations, input fields, and what it runs.
	// HYDRADB_MCP_DATABASE_TOOLS=0 withholds these six; hydradb_databases and the
	// collection tools are not part of the family.
	if (databaseTools.enabled) {
		const databaseTool = <Fields extends ToolInputFields>(
			name: (typeof DATABASE_TOOL_NAMES)[number],
			annotations: typeof readOnly,
			fields: Fields,
			run: (input: z.output<z.ZodObject<Fields>>, signal?: AbortSignal, onMeta?: (meta: ResponseMeta) => void) => Promise<ToolResult>,
		) =>
			register(
				name,
				fields,
				// SAFETY: the MCP SDK parsed args against exactly these fields before calling this.
				(args, extra) => run(args as z.output<z.ZodObject<Fields>>, extra?.signal, extra?.onMeta),
				annotations,
			);

		const byDatabase = { database: z.string().trim().min(1).optional().describe(DATABASE_PARAM) };
		const create = TOOL_DESCRIPTIONS[TOOL_NAMES.DATABASE_CREATE].params;

		databaseTool(
			TOOL_NAMES.DATABASE_CREATE,
			additiveWrite,
			{
				database: z.string().trim().min(1).describe(create.database),
				embeddings_dimension: z.number().int().min(1).optional().describe(create.embeddings_dimension),
				database_metadata_schema: z.array(metadataFieldSchema).optional().describe(create.database_metadata_schema),
			},
			async (input, signal, onMeta) => {
				const result = await databaseWrite(() => hydra.databases.create({
					database: input.database,
					embeddingsDimension: input.embeddings_dimension,
					databaseMetadataSchema: input.database_metadata_schema?.map(metadataField),
				}, { signal, onMeta }));

				return structuredResult(
					`Database "${result.database}" creation status: ${result.status}. Provisioning is asynchronous; ` +
						`poll ${TOOL_NAMES.DATABASE_READINESS} until it is ready for ingestion.`,
					{ database: result.database, status: result.status, message: result.message ?? null },
				);
			},
		);

		databaseTool(
			TOOL_NAMES.DATABASE_DELETE,
			destructive,
			{ database: z.string().trim().min(1).describe(TOOL_DESCRIPTIONS[TOOL_NAMES.DATABASE_DELETE].params.database) },
			async (input, signal, onMeta) => {
				const result = await databaseWrite(() => hydra.databases.delete(input.database, { signal, onMeta }));

				return structuredResult(
					`Database "${result.database}" deletion was ${result.status}.`,
					{ database: result.database, status: result.status, message: result.message ?? null },
				);
			},
		);

		databaseTool(TOOL_NAMES.DATABASE_READINESS, readOnly, byDatabase, async (input, signal, onMeta) => {
			const result = await hydra.databases.readiness(input.database ?? hydra.database, { signal, onMeta });
			const ready = result.infra?.readyForIngestion === true;

			return structuredResult(
				ready
					? `Database "${result.database}" is ready for ingestion.`
					: `Database "${result.database}" is not ready for ingestion yet. Poll this tool again.`,
				{
					database: result.database,
					ready_for_ingestion: ready,
					scheduler_ready: result.infra?.schedulerStatus ?? null,
					graph_ready: result.infra?.graphStatus ?? null,
					vectorstore: result.infra?.vectorstoreStatus ?? null,
					message: result.message ?? null,
				},
			);
		});

		databaseTool(TOOL_NAMES.DATABASE_STATS, readOnly, byDatabase, async (input, signal, onMeta) => {
			const result = await hydra.databases.stats(input.database ?? hydra.database, { signal, onMeta });
			const knowledgeRows = result.knowledgeCollection?.rowCount ?? null;
			const memoryRows = result.memoryCollection?.rowCount ?? null;
			const knowledgeText = knowledgeRows == null ? "knowledge row count is unknown" : `${knowledgeRows} knowledge row(s)`;
			const memoryText = memoryRows == null ? "memory row count is unknown" : `${memoryRows} memory row(s)`;

			return structuredResult(
				`Database "${result.database}" reports ${knowledgeText}; ${memoryText}.`,
				{ database: result.database, knowledge_rows: knowledgeRows, memory_rows: memoryRows },
			);
		});

		databaseTool(TOOL_NAMES.DATABASE_SCHEMA_INSPECT, readOnly, byDatabase, async (input, signal, onMeta) => {
			const result = await hydra.databases.inspectMetadataSchema(input.database ?? hydra.database, { signal, onMeta });
			const fields = result.fields.map(renderMetadataField);

			return structuredResult(
				fields.length === 0
					? `Database "${result.database}" has no custom metadata fields.`
					: `Database "${result.database}" metadata fields:\n${fields.map((field) => `- ${field.name}: ${field.data_type}`).join("\n")}`,
				{ database: result.database, fields },
			);
		});

		databaseTool(
			TOOL_NAMES.DATABASE_SCHEMA_UPDATE,
			additiveWrite,
			{
				...byDatabase,
				add_fields: z
					.array(metadataFieldSchema)
					.min(1)
					.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.DATABASE_SCHEMA_UPDATE].params.add_fields),
			},
			async (input, signal, onMeta) => {
				const result = await databaseWrite(() => hydra.databases.updateMetadataSchema(
					input.database ?? hydra.database,
					input.add_fields.map(metadataField),
					{ signal, onMeta },
				));

				return structuredResult(
					`Added metadata field(s) to database "${result.database}": ${result.addedFields.join(", ")}.`,
					{ database: result.database, added_fields: result.addedFields },
				);
			},
		);
	}

	register(
		TOOL_NAMES.LIST_COLLECTIONS,
		{
			database: z
				.string()
				.min(1)
				.optional()
				.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.LIST_COLLECTIONS].params.database),
		},
		(args, extra) =>
			runListCollections(args as Parameters<typeof runListCollections>[0], extra?.signal, extra?.onMeta),
		readOnly,
		{
			database: z.string(),
			// The connection's default collection, or null when the user chose
			// "no specific collection" — the marker hosts branch on.
			default: z.string().nullable(),
			collections: z.array(z.string()),
			count: z.number(),
			knowledge_rows: z.number().optional(),
			memory_rows: z.number().optional(),
		},
	);

	register(
		TOOL_NAMES.DELETE_COLLECTION,
		{
			collection: z
				.string()
				.min(1)
				.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.DELETE_COLLECTION].params.collection),
			database: z
				.string()
				.min(1)
				.optional()
				.describe(TOOL_DESCRIPTIONS[TOOL_NAMES.DELETE_COLLECTION].params.database),
		},
		(args, extra) =>
			runDeleteCollection(args as Parameters<typeof runDeleteCollection>[0], extra?.signal, extra?.onMeta),
		destructive,
		{
			database: z.string(),
			collection: z.string(),
			status: z.string(),
			deleted: z.boolean(),
		},
	);

	// --- Connector tools (ENG-3341) ---
	//
	// One call per tool: name, annotations, input fields, and the ConnectorTools method it runs.
	// Inputs are snake_case like every tool here; each call renames them for the camelCase wrapper.
	if (connectorConfig.enabled) {
		const connectorTool = <Fields extends ToolInputFields>(
			name: (typeof CONNECTOR_TOOL_NAMES)[number],
			annotations: typeof readOnly,
			fields: Fields,
			run: (input: z.output<z.ZodObject<Fields, "strict">>, signal?: AbortSignal, onMeta?: (meta: ResponseMeta) => void) => Promise<ConnectorToolResponse>,
			rule?: { check: (input: z.output<z.ZodObject<Fields, "strict">>) => boolean; message: string },
		) => {
			const schema = z.object(fields).strict();
			const parser = rule ? schema.refine(rule.check, { message: rule.message }) : schema;

			register(
				name,
				schema,
				async (args, extra) => {
					const input = parser.safeParse(args);

					// The rule's own words, not zod's issue dump, so the model knows what to change.
					if (!input.success) throw new Error(input.error.issues.map((issue) => issue.message).join(" "));

					const result = await run(input.data, extra?.signal, extra?.onMeta);

					return structuredResult(result.text, result.data);
				},
				annotations,
			);
		};

		const id = (help: string) => z.string().trim().min(1).describe(help);
		const byConnector = { connector_id: id(CONNECTOR_ID_HELP) };

		const safeJsonKey = z
			.string()
			.min(1)
			.regex(
				/^(?!.*(?:token|secret|password|passphrase|credential|authorization|api[_-]?key|(?:private|ssh|signing|access)[_-]?key|keypair|headers?|body)).+$/i,
				"Credential-like keys are not allowed.",
			);

		const safeJsonScalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);

		const safeJsonObject = z.record(
			safeJsonKey,
			z.union([safeJsonScalar, z.array(safeJsonScalar), z.record(safeJsonKey, safeJsonScalar)]),
		);

		const list = TOOL_DESCRIPTIONS[TOOL_NAMES.CONNECTOR_LIST].params;
		const update = TOOL_DESCRIPTIONS[TOOL_NAMES.CONNECTOR_UPDATE].params;
		const discover = TOOL_DESCRIPTIONS[TOOL_NAMES.CONNECTOR_DISCOVER].params;
		const add = TOOL_DESCRIPTIONS[TOOL_NAMES.CONNECTOR_RESOURCE_ADD].params;
		const change = TOOL_DESCRIPTIONS[TOOL_NAMES.CONNECTOR_RESOURCE_UPDATE].params;

		const resourceAddItem = z
			.object({
				resource_id: id(add.resource_id),
				resource_type: z.string().trim().min(1).optional().describe(add.resource_type),
				display_name: z.string().optional().describe(add.display_name),
				database_override: z.string().trim().min(1).optional().describe(add.database_override),
				collection_override: z.string().trim().min(1).optional().describe(add.collection_override),
				acl: z.array(z.string().min(1)).optional().describe(add.acl),
				custom_instructions: z.string().max(4000).optional().describe(add.custom_instructions),
				metadata: safeJsonObject.optional().describe(add.metadata),
				additional_metadata: safeJsonObject.optional().describe(add.additional_metadata),
				sync_mode: z.enum(["rescan", "new_only"]).optional().describe(add.sync_mode),
			})
			.strict();

		const tableConfig = z
			.object({
				table: z.string().trim().min(1).describe("BigQuery table identifier."),
				replication_key: z.string().trim().min(1).optional()
					.describe("Column used to select new or changed rows. Do not combine with change_history."),
				change_history: z.enum(["appends", "changes"]).optional()
					.describe("Replication behavior when no replication_key exists. Do not combine with replication_key."),
			})
			.strict()
			.refine(
				(input) => Number(input.replication_key !== undefined) + Number(input.change_history !== undefined) === 1,
				{ message: "Set exactly one of replication_key or change_history." },
			);

		connectorTool(TOOL_NAMES.CONNECTOR_PROVIDER_LIST, readOnly, {}, (_, signal, onMeta) => connectorTools.providerList({ signal, onMeta }));

		connectorTool(
			TOOL_NAMES.CONNECTOR_PROVIDER_INSPECT,
			readOnly,
			{ provider: id(TOOL_DESCRIPTIONS[TOOL_NAMES.CONNECTOR_PROVIDER_INSPECT].params.provider) },
			(input, signal, onMeta) => connectorTools.providerInspect(input.provider, { signal, onMeta }),
		);

		connectorTool(
			TOOL_NAMES.CONNECTOR_LIST,
			readOnly,
			{
				provider: z.string().trim().min(1).optional().describe(list.provider),
				include_health: z.boolean().optional().describe(list.include_health),
			},
			(input, signal, onMeta) => connectorTools.list({ provider: input.provider, includeHealth: input.include_health }, { signal, onMeta }),
		);

		connectorTool(TOOL_NAMES.CONNECTOR_INSPECT, readOnly, byConnector, (input, signal, onMeta) => connectorTools.inspect(input.connector_id, { signal, onMeta }));
		connectorTool(TOOL_NAMES.CONNECTOR_HEALTH, readOnly, byConnector, (input, signal, onMeta) => connectorTools.health(input.connector_id, { signal, onMeta }));

		connectorTool(
			TOOL_NAMES.CONNECTOR_CONNECT,
			idempotentWrite,
			{ provider: z.string().trim().min(1).max(100).describe(TOOL_DESCRIPTIONS[TOOL_NAMES.CONNECTOR_CONNECT].params.provider) },
			(input) => connectorTools.connect(input.provider),
		);

		connectorTool(TOOL_NAMES.CONNECTOR_RECONNECT, idempotentWrite, byConnector, (input, signal, onMeta) => connectorTools.reconnect(input.connector_id, { signal, onMeta }));

		connectorTool(
			TOOL_NAMES.CONNECTOR_UPDATE,
			destructive,
			{
				...byConnector,
				custom_instructions: z.string().max(4000).optional().describe(update.custom_instructions),
				sync_interval_seconds: z.number().int().min(0).optional().describe(update.sync_interval_seconds),
			},
			(input, signal, onMeta) =>
				connectorTools.update(
					{ connectorId: input.connector_id, customInstructions: input.custom_instructions, syncIntervalSeconds: input.sync_interval_seconds },
					{ signal, onMeta },
				),
			{
				check: (input) => input.custom_instructions !== undefined || input.sync_interval_seconds !== undefined,
				message: "Set custom_instructions, sync_interval_seconds, or both.",
			},
		);

		connectorTool(TOOL_NAMES.CONNECTOR_DELETE, destructive, byConnector, (input, signal, onMeta) => connectorTools.delete(input.connector_id, { signal, onMeta }));
		connectorTool(TOOL_NAMES.CONNECTOR_SYNC, additiveWrite, byConnector, (input, signal, onMeta) => connectorTools.sync(input.connector_id, { signal, onMeta }));
		connectorTool(TOOL_NAMES.CONNECTOR_PAUSE, idempotentWrite, byConnector, (input, signal, onMeta) => connectorTools.pause(input.connector_id, { signal, onMeta }));
		connectorTool(TOOL_NAMES.CONNECTOR_RESUME, idempotentWrite, byConnector, (input, signal, onMeta) => connectorTools.resume(input.connector_id, { signal, onMeta }));

		connectorTool(
			TOOL_NAMES.CONNECTOR_DISCOVER,
			readOnly,
			{
				...byConnector,
				cursor: z.string().min(1).optional().describe(discover.cursor),
				limit: z.number().int().min(1).max(100).optional().describe(discover.limit),
			},
			(input, signal, onMeta) => connectorTools.discover({ connectorId: input.connector_id, cursor: input.cursor, limit: input.limit }, { signal, onMeta }),
		);

		connectorTool(TOOL_NAMES.CONNECTOR_RESOURCE_LIST, readOnly, byConnector, (input, signal, onMeta) => connectorTools.resourceList(input.connector_id, { signal, onMeta }));

		// One way to attach resources (CONTRACT.md §3 Connectors): a list, sent to the configure
		// endpoint, which adds them and starts syncing. Rows come from discover; a resource that
		// is already added is changed with resource_update, so extra resource_list fields are refused.
		connectorTool(
			TOOL_NAMES.CONNECTOR_RESOURCE_ADD,
			destructiveNonIdempotent,
			{
				...byConnector,
				resources: z.array(resourceAddItem).min(1).describe(add.resources),
				lookback_days: z.number().int().min(0).optional().describe(add.lookback_days),
				full_visibility_roles: z.array(z.string().min(1)).optional().describe(add.full_visibility_roles),
				table_configs: z.array(tableConfig).optional().describe(add.table_configs),
			},
			(input, signal, onMeta) =>
				connectorTools.resourceAdd(
					{
						connectorId: input.connector_id,
						resources: input.resources.map((resource) => ({
							resourceId: resource.resource_id,
							resourceType: resource.resource_type,
							name: resource.display_name,
							database: resource.database_override,
							collection: resource.collection_override,
							acl: resource.acl,
							customInstructions: resource.custom_instructions,
							metadata: resource.metadata,
							additionalMetadata: resource.additional_metadata,
							syncMode: resource.sync_mode,
						})),
						lookbackDays: input.lookback_days,
						fullVisibilityRoles: input.full_visibility_roles,
						tableConfigs: input.table_configs?.map((table) => ({
							table: table.table,
							replicationKey: table.replication_key,
							changeHistory: table.change_history,
						})),
					},
					{ signal, onMeta },
				),
		);

		connectorTool(
			TOOL_NAMES.CONNECTOR_RESOURCE_UPDATE,
			destructive,
			{
				...byConnector,
				resource_id: id(change.resource_id),
				acl: z.array(z.string().min(1)).optional().describe(change.acl),
				custom_instructions: z.string().max(4000).optional().describe(change.custom_instructions),
			},
			(input, signal, onMeta) =>
				connectorTools.resourceUpdate(
					{ connectorId: input.connector_id, resourceId: input.resource_id, acl: input.acl, customInstructions: input.custom_instructions },
					{ signal, onMeta },
				),
			{ check: (input) => input.acl !== undefined || input.custom_instructions !== undefined, message: "Set acl or custom_instructions." },
		);

		connectorTool(
			TOOL_NAMES.CONNECTOR_RESOURCE_DELETE,
			destructive,
			{ ...byConnector, resource_id: id(TOOL_DESCRIPTIONS[TOOL_NAMES.CONNECTOR_RESOURCE_DELETE].params.resource_id) },
			(input, signal, onMeta) => connectorTools.resourceDelete(input.connector_id, input.resource_id, { signal, onMeta }),
		);
	}

	// --- BYOG graph tools (PRO-1681) ---
	//
	// A separate product surface from the memory/knowledge tools above: property
	// graphs the user models and owns, addressed in Cypher. Registered by
	// default so the capability is discoverable — the feature exists today and
	// no client surfaces it — and gated by one switch:
	//
	//   HYDRADB_MCP_GRAPH_TOOLS=0  withholds all three, for memory-only users
	//                              who do not want the manifest cost.
	//
	// There is no read-only mode. It would have to classify Cypher client-side
	// to decide what to refuse, which is a heuristic — offering it would invite
	// operators to trust a guarantee it could not make. Withholding the tools
	// outright is a real guarantee; that is the switch above.
	if (graphConfig.enabled) {
		register(
			TOOL_NAMES.GRAPH_QUERY,
			graphCypherSchema,
			(args, extra) =>
				runGraphCypher(args as Parameters<typeof runGraphCypher>[0], extra?.signal, extra?.onMeta),
			// Destructive, not read-only: this one tool runs arbitrary Cypher, so
			// DELETE is as reachable through it as MATCH. Annotating it any other
			// way would tell a host it is safe to auto-approve, which is exactly
			// the claim the removed read/write split could not actually back.
			// Not idempotent either: a repeated CREATE adds a second node.
			overwritingWrite,
			graphRowsOutputSchema,
		);

		register(
			TOOL_NAMES.GRAPH_COLLECTIONS,
			graphCollectionsSchema,
			(args, extra) =>
				runGraphCollections(
					args as Parameters<typeof runGraphCollections>[0],
					extra?.signal,
				extra?.onMeta,
				),
			readOnly,
		);

		register(
			TOOL_NAMES.GRAPH_ADMIN,
			graphAdminSchema,
			(args, extra) =>
				runGraphAdmin(args as Parameters<typeof runGraphAdmin>[0], extra?.signal, extra?.onMeta),
			destructive,
		);
	}

	// --- Deprecated aliases ---
	//
	// Registered only when HYDRADB_MCP_LEGACY_TOOLS is set. Off by default.
	//
	// Twelve tools is not the problem; adversarial naming is. The alias names are
	// systematically better literal matches for how users phrase requests than
	// the canonical ones — "search my memory" matches hydra_db_search exactly
	// while hydradb_query needs a synonym step, "list my memories" matches
	// hydra_db_list_memories verbatim while hydradb_list additionally needs
	// `kind` inferred. Every canonical tool has a competitor that wins on surface
	// form AND requires fewer inferential steps to parameterise, against nothing
	// but a "DEPRECATED" prefix — a negative instruction losing to a positive
	// lexical match.
	//
	// The cost of losing that contest is real capability, not just a warning:
	// hydra_db_ingest_conversation cannot set kind, overwrite, title, infer or
	// is_markdown, and hydra_db_store has no path to `turns`. A model that picks
	// the alias because the name matched silently gets the lesser tool.
	//
	// They also cost every conversation ~1,800 tokens of manifest — 55% of it —
	// before a single call is made.
	if (legacyToolsEnabled()) {

	register(
		TOOL_NAMES.SEARCH,
		querySchema,
		(args, extra) => runQuery(args as Parameters<typeof runQuery>[0], extra?.signal, extra?.onMeta),
		searchAnnotations,
	);

	register(
		TOOL_NAMES.STORE,
		storeSchema,
		(args, extra) => runStore(args as Parameters<typeof runStore>[0], extra?.signal, extra?.onMeta),
		overwritingWrite,
	);

	register(
		TOOL_NAMES.INGEST_CONVERSATION,
		conversationSchema,
		(args, extra) => {
		const a = args as {
			turns: ConversationTurn[];
			source_id: string;
			user_name?: string;
			database?: string;
			collection?: string;
		};

		// The deprecated alias keeps its historical shape (user_name only; infer
		// on, no title/markdown). The canonical hydradb_ingest forwards the rest.
			return runIngestConversation(
				a.turns,
				a.source_id,
				{
					userName: a.user_name,
					database: a.database,
					collection: a.collection,
				},
				extra?.signal,
				extra?.onMeta,
			);
		},
		overwritingWrite,
	);

	register(
		TOOL_NAMES.LIST_MEMORIES,
		listMemoriesSchema,
		(args, extra) =>
			runListMemories(
				args as { acl?: string[]; database?: string; collection?: string },
				extra?.signal,
				extra?.onMeta,
			),
		readOnly,
	);

	register(
		TOOL_NAMES.LIST_SOURCES,
		listSourcesSchema,
		(args, extra) =>
			runListSources(
				{
					kind: "knowledge",
					// SAFETY: the MCP SDK validated args against listSourcesSchema,
					// which declares exactly these keys.
					...(args as {
						source_ids?: string[];
						acl?: string[];
						database?: string;
						collection?: string;
					}),
				},
				extra?.signal,
				extra?.onMeta,
			),
		readOnly,
	);

	register(
		TOOL_NAMES.FETCH_CONTENT,
		inspectSchema,
		(args, extra) => runInspect(toInspectArgs(args), extra?.signal, extra?.onMeta),
		readOnly,
	);

	register(
		TOOL_NAMES.DELETE_MEMORY,
		deleteMemorySchema,
		(args, extra) => {
			const a = args as {
				memory_id: string;
				database?: string;
				collection?: string;
			};

			return runDelete(
				{
					ids: [a.memory_id],
					kind: "memory",
					database: a.database,
					collection: a.collection,
				},
				extra?.signal,
				extra?.onMeta,
			);
		},
		destructive,
	);
	}

	return server.server;
}
