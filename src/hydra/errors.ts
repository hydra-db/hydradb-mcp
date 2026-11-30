/**
 * Error translation for the HydraDB wrapper.
 *
 * The wrapper is the firewall between the generated `@hydradb/sdk` and the host
 * (this MCP server). SDK calls throw `HydraDBError` subclasses; we catch those
 * and re-throw a `HydraWrapperError` whose `message` reproduces the exact
 * template the hand-rolled v1 client used:
 *
 *     Hydra DB ${path} → ${status}: ${body}
 *
 * The MCP runtime surfaces only `error.message` to the model (see
 * `createToolError` in @modelcontextprotocol/sdk), so keeping this template
 * byte-identical keeps model-visible error behaviour unchanged across the
 * v1 → SDK migration. The `path`/`status`/`body` values naturally reflect the
 * v2 endpoint now being called; changing the template text itself is a
 * separate, later, deliberate step.
 */

import { HydraDBError } from "@hydradb/sdk";

export class HydraWrapperError extends Error {
	/** Logical endpoint path the failing call targeted (e.g. `/query`). */
	readonly path: string;
	/** HTTP status code, when the failure carried one. */
	readonly status?: number;
	/** Parsed error body from the SDK, preserved for programmatic handling. */
	readonly body?: unknown;
	/** The original SDK error, preserved as the cause. */
	readonly cause?: unknown;
	/** Response headers, when there was a response; the retry loop reads `Retry-After`. */
	readonly headers?: Headers;

	constructor(
		message: string,
		path: string,
		opts?: { status?: number; body?: unknown; cause?: unknown; headers?: Headers },
	) {
		super(message);
		this.name = "HydraWrapperError";
		this.path = path;
		this.status = opts?.status;
		this.body = opts?.body;
		this.cause = opts?.cause;
		this.headers = opts?.headers;
		Object.setPrototypeOf(this, HydraWrapperError.prototype);
	}
}

/** Anything past this is not diagnosis, it is payload. */
const MAX_BODY_CHARS = 512;

/**
 * Credential-shaped substrings, scrubbed before an error body is shown.
 *
 * Defence in depth for bodies we did not write. HydraDB's own error path is
 * clean — every 401 message is a static string literal and backend failures
 * collapse to "Internal server error" — but this string also carries whatever a
 * CDN, load balancer, WAF or corporate proxy returns, and those are not ours to
 * vouch for. The SDK already redacts sensitive headers and query params before
 * logging; response bodies are the one place it does not.
 */
const SECRET_PATTERNS: [RegExp, string][] = [
	[/\bBearer\s+\S+/gi, "Bearer [redacted]"],
	// HydraDB keys are `sk_<env>_<id>.<secret>`. The secret is the half after
	// the dot, so the match has to run through it, however short the id is.
	[/\bsk_[A-Za-z0-9]+_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[redacted]"],
	// OAuth access (`hmat_`) and refresh (`hmrt_`) tokens the dashboard issues.
	[/\bhm[ar]t_[A-Za-z0-9_.~+=-]+/g, "[redacted]"],
	// Graph database tokens, `hdbg_<credential_id>_<secret>`.
	[/\bhdbg_[A-Za-z0-9_.~+=-]+/g, "[redacted]"],
	[/\b(sk|hdb|key|tok)[-_][A-Za-z0-9_-]{16,}(?:\.[A-Za-z0-9_-]+)?/g, "[redacted]"],
	[
		/([?&](?:api[-_]?key|access[-_]?token|refresh[-_]?token|token|client[-_]?secret|secret)=)[^&\s"']+/gi,
		"$1[redacted]",
	],
	[
		/("(?:api[-_]?key|token|access[-_]?token|refresh[-_]?token|authorization|password|secret)"\s*:\s*)"[^"]*"/gi,
		'$1"[redacted]"',
	],
];

/**
 * Shorter than this, an exact-match credential would blank ordinary words in
 * the message, and no real key or token is this short.
 */
const MIN_KNOWN_SECRET_CHARS = 8;

/**
 * Remove credentials from text a model may see.
 *
 * `known` are the exact credentials of the current request. They are removed
 * whatever their format, which the patterns alone cannot promise: a legacy or
 * foreign key matches none of them. A key's secret half is removed on its own
 * too, since a body can echo it apart from the id.
 */
export function scrub(text: string, known: readonly string[] = []): string {
	let out = text;

	for (const secret of known) {
		const parts = [secret, secret.slice(secret.indexOf(".") + 1)];

		for (const part of parts) {
			if (part.length >= MIN_KNOWN_SECRET_CHARS) out = out.split(part).join("[redacted]");
		}
	}

	for (const [pattern, replacement] of SECRET_PATTERNS) {
		out = out.replace(pattern, replacement);
	}
	return out;
}

/** Reduce an HTML error page to its readable text, so the cap spends its budget well. */
function stripMarkup(text: string): string {
	if (!/^\s*</.test(text)) return text;
	const title = text.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim();
	const stripped = text
		.replace(/<script[\s\S]*?<\/script>/gi, " ")
		.replace(/<style[\s\S]*?<\/style>/gi, " ")
		.replace(/<[^>]+>/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return title ? `${title} — ${stripped}` : stripped;
}

/**
 * The v2 envelope, when the body is one.
 *
 * Rendering `error.code` / `error.message` / `meta.request_id` instead of the
 * whole JSON blob makes the common case both shorter AND more useful: the
 * request id is exactly what a user needs to file a support ticket, and it was
 * previously buried in a stringified object.
 */
function fromEnvelope(body: unknown): string | undefined {
	if (body == null || typeof body !== "object") return undefined;
	const record = body as Record<string, unknown>;
	const error = record.error;
	if (error == null || typeof error !== "object") return undefined;

	const { code, message } = error as { code?: unknown; message?: unknown };
	const parts: string[] = [];
	if (typeof code === "string" && code !== "") parts.push(code);
	if (typeof message === "string" && message !== "") parts.push(message);
	if (parts.length === 0) return undefined;

	const meta = record.meta;
	const requestId =
		meta != null && typeof meta === "object"
			? (meta as { request_id?: unknown }).request_id
			: undefined;
	const trailer =
		typeof requestId === "string" && requestId !== ""
			? ` (request_id: ${requestId})`
			: "";

	return `${parts.join(": ")}${trailer}`;
}

function bodyToString(body: unknown, known: readonly string[]): string {
	if (body == null) return "";

	const structured = fromEnvelope(body);

	if (structured != null) return truncate(scrub(structured, known));

	let raw: string;

	if (typeof body === "string") {
		raw = body;
	} else {
		try {
			raw = JSON.stringify(body);
		} catch {
			raw = String(body);
		}
	}

	return truncate(scrub(stripMarkup(raw), known));
}

function truncate(text: string): string {
	if (text.length <= MAX_BODY_CHARS) return text;
	return `${text.slice(0, MAX_BODY_CHARS)}… (truncated, ${text.length} chars)`;
}

/**
 * Build the same error from a raw HTTP response, for calls that do not go
 * through the SDK.
 *
 * The BYOG endpoints have no SDK resource to throw `HydraDBError`, so
 * `translateError` alone would send every one of their failures down its
 * generic branch and drop the response body — losing the error code, the
 * server's explanation and the request id, which on a rejected Cypher query is
 * the entire diagnosis.
 *
 * Routing them here instead keeps ONE formatting path, so a BYOG failure and an
 * SDK failure are indistinguishable to everything above the wrapper.
 *
 * `known` is the connection's own credential. It is scrubbed here, before the
 * body is cut to length: after the cut, a credential crossing the boundary
 * would survive as a prefix no exact match can find.
 *
 * `hint` is what the caller can do about this failure, written by the code that
 * knows the endpoint (see ./graph-direct for the graph engine's).
 */
export function responseError(
	path: string,
	status: number,
	body: unknown,
	known: readonly string[] = [],
	headers?: Headers,
	hint?: string,
): HydraWrapperError {
	// The hint follows the body, so the server's own words come first and the
	// advice on what to do about them second.
	const detail = bodyToString(body, known);
	const advice = hint ? `${/[.!?)]$/.test(detail) || detail === "" ? " " : ". "}${hint}` : "";

	return new HydraWrapperError(
		`Hydra DB ${path} → ${status}: ${detail}${advice}`,
		path,
		{ status, body, headers },
	);
}

/** What an unreadable answer to a write leaves the caller with. */
export const UNCONFIRMED_WRITE =
	"The answer does not confirm the write, so it may or may not have been applied. " +
	"Check whether it took effect before sending it again.";

/**
 * A 2xx whose body is not the shape this endpoint promises.
 *
 * Raised rather than coerced to an empty result. An empty array is a perfectly
 * ordinary answer here (a query that matched nothing, a database with no
 * graphs), so silently substituting one for a malformed response makes a broken
 * integration indistinguishable from a true negative, which is the one case a
 * caller cannot debug. The `path` and a bounded preview of what actually
 * arrived are carried through so the failure is actionable. A write passes
 * `UNCONFIRMED_WRITE` as `consequence`, since its outcome is then unknown.
 */
export function unexpectedShape(
	path: string,
	expected: string,
	got: unknown,
	known: readonly string[],
	consequence = "This is a response-shape mismatch, not an empty result.",
): HydraWrapperError {
	let preview: string;
	try {
		preview = JSON.stringify(got) ?? String(got);
	} catch {
		preview = String(got);
	}

	// Before the cut, so a credential crossing it is still whole when matched.
	preview = scrub(preview, known);

	if (preview.length > 200) preview = `${preview.slice(0, 200)}…`;
	return new HydraWrapperError(
		`Hydra DB ${path} → ERR: expected ${expected}, got ${preview}. ${consequence}`,
		path,
		{ body: got },
	);
}

/**
 * Translate any error thrown by an SDK call into a `HydraWrapperError` carrying
 * the byte-identical `Hydra DB ${path} → ${status}: ${body}` message.
 * `known` is scrubbed before any cut, as in `responseError`.
 */
export function translateError(
	path: string,
	err: unknown,
	known: readonly string[] = [],
): HydraWrapperError {
	if (err instanceof HydraDBError) {
		const status = err.statusCode;
		const statusText = status != null ? String(status) : "ERR";
		// A failure with no response (an abort, a timeout, a dropped connection)
		// has no body to show; the SDK's own message is then the diagnosis.
		const detail = bodyToString(err.body, known) || scrub(err.message, known);
		return new HydraWrapperError(
			`Hydra DB ${path} → ${statusText}: ${detail}`,
			path,
			{ status, body: err.body, cause: err },
		);
	}

	// Non-SDK failure (network error, aborted request, unexpected throw).
	// A network or proxy failure can quote the request it failed on.
	const message = scrub(err instanceof Error ? err.message : String(err), known);
	return new HydraWrapperError(`Hydra DB ${path} → ERR: ${message}`, path, {
		cause: err,
	});
}
