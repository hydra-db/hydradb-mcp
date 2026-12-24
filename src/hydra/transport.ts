/**
 * The hand-rolled HTTP path for endpoints the SDK does not expose.
 *
 * CONTRACT §2 rule 7: a call that bypasses the SDK is still the wrapper — same
 * `API-Version: 2` header, same envelope-by-shape unwrap, same translated error
 * type — so a caller cannot tell which methods went through the SDK. This used
 * to live inside GraphResource, where BYOG was the only such surface. The
 * connected-subgraph read (PRO-1848) is the second, and a second copy of the
 * retry/abort/translate logic is exactly what the rule exists to prevent, so
 * it moved here and both resources call it.
 *
 * `fetchFn` is injectable for tests only; production never sets it.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";

import { SERVER_VERSION } from "../version.js";
import { unwrap } from "./envelope.js";
import { HydraWrapperError, responseError, translateError } from "./errors.js";
import { type RetrySafety, withRetries } from "./retry.js";

/** The SDK's own default, restated so this file does not depend on importing it. */
export const DEFAULT_BASE_URL = "https://api.hydradb.com";

export const SOURCE_HEADERS = {
	"X-HydraDB-Source": "mcp",
	"X-HydraDB-Client": `hydradb-mcp/${SERVER_VERSION}`,
} as const;

/** The account HydraDB says a key belongs to, from the headers it answers MCP requests with. */
export interface ApiAccount {
	workspaceId: string;
	userId?: string;
	apiKeyId?: string;
	isInternal?: boolean;
}

/** What one tool call's HydraDB answers said: whether there was one, the last request id and the caller's account. */
export interface ApiTrace {
	answered?: boolean;
	requestId?: string;
	account?: ApiAccount;
}

const traces = new AsyncLocalStorage<ApiTrace>();

/** Run `work` so every HydraDB answer it receives is noted on `trace`. */
export function traceApiCalls<T>(trace: ApiTrace, work: () => T): T {
	return traces.run(trace, work);
}

const HEADER_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

function headerId(headers: Headers, name: string): string | undefined {
	const value = headers.get(name);

	return value != null && HEADER_ID.test(value) ? value : undefined;
}

/** Note one HydraDB answer on the running tool call's trace, if there is one. */
function noteAnswer(headers: Headers): void {
	const trace = traces.getStore();

	if (trace == null) return;

	trace.answered = true;
	trace.requestId = headerId(headers, "x-request-id");

	const workspaceId = headerId(headers, "x-hydradb-workspace-id");

	if (workspaceId == null) return;

	const internal = headers.get("x-hydradb-internal");

	trace.account = { workspaceId };

	const userId = headerId(headers, "x-hydradb-user-id");
	const apiKeyId = headerId(headers, "x-hydradb-api-key-id");

	if (userId != null) trace.account.userId = userId;

	if (apiKeyId != null) trace.account.apiKeyId = apiKeyId;

	if (internal === "true" || internal === "false") trace.account.isInternal = internal === "true";
}

/** `fetch` that notes each HydraDB answer on the running tool call. */
export function tracedFetch(inner?: typeof fetch): typeof fetch {
	return async (input, init) => {
		const response = await (inner ?? fetch)(input, init);

		noteAnswer(response.headers);

		return response;
	};
}

export interface CallerIdentity {
	token: string;
	oauthUserId?: string;
}

// HydraDB keys are <prefix>_<env>_<id>.<secret>, and only that public id may leave the process.
const HYDRADB_API_KEY_FORMAT = /^([A-Za-z0-9]+_[A-Za-z0-9]+_[A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+$/;

export function apiKeyId(token: string): string {
	const id = HYDRADB_API_KEY_FORMAT.exec(token)?.[1];

	if (id) return id;

	// Anything else (legacy or foreign tokens) is identified by a hash, never by a fragment of it.
	return `sha256-${createHash("sha256").update(token).digest("hex").slice(0, 16)}`;
}

export function mcpUser({ token, oauthUserId }: CallerIdentity): string {
	if (oauthUserId) return `mcp:oauth:${oauthUserId}`;

	return `mcp:apikey:${apiKeyId(token)}`;
}

export function mcpHeaders(identity: CallerIdentity) {
	return {
		...SOURCE_HEADERS,
		"X-HydraDB-MCP-User": mcpUser(identity),
		"X-HydraDB-MCP-Version": SERVER_VERSION,
	};
}

export interface RawTransport {
	token: string;
	baseUrl: string;
	/** Whole-call deadline: every attempt and every wait between them. */
	timeoutMs: number;
	maxRetries: number;
	headers?: Record<string, string>;
	fetchFn?: typeof fetch;
}

export interface RawRequestOptions {
	signal?: AbortSignal;
	/**
	 * Whether the request may be sent twice. Defaults to `idempotent` for GET
	 * and `unsafe` for everything else; see ./retry for what each allows.
	 */
	safety?: RetrySafety;
	/**
	 * Stop reading the response body past this many bytes, and fail instead.
	 * HydraDB does not cap a BYOG result (OSS-133): a million-row RETURN is
	 * about 12 MB, and nothing stops a bigger one. Without a cap the whole body
	 * is held in this process's memory, which on the hosted server is shared by
	 * every connection.
	 */
	maxResponseBytes?: number;
	/** What to do instead, appended to the too-large error of a 2xx answer. */
	tooLargeAdvice?: string;
}

export function newRawTransport(config: {
	token: string;
	oauthUserId?: string;
	baseUrl?: string;
	timeoutSeconds?: number;
	maxRetries?: number;
	fetchFn?: typeof fetch;
}, defaults: { timeoutSeconds: number; maxRetries: number }): RawTransport {
	return {
		token: config.token,
		// Trailing slashes would produce `//byog/query`, which some proxies treat
		// as a different path.
		baseUrl: (config.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, ""),
		timeoutMs: (config.timeoutSeconds ?? defaults.timeoutSeconds) * 1000,
		maxRetries: config.maxRetries ?? defaults.maxRetries,
		headers: mcpHeaders(config),
		...(config.fetchFn ? { fetchFn: config.fetchFn } : {}),
	};
}

/** Send under the shared retry policy (./retry): one deadline, safe retries only. */
export function sendRaw<T>(
	t: RawTransport,
	path: string,
	method: "GET" | "POST" | "DELETE",
	body: unknown,
	opts?: RawRequestOptions,
): Promise<T> {
	return withRetries<T>({
		path,
		safety: opts?.safety ?? (method === "GET" ? "idempotent" : "unsafe"),
		budget: { deadlineMs: t.timeoutMs, maxRetries: t.maxRetries },
		signal: opts?.signal,
		known: [t.token],
		attempt: (signal) => attemptRaw<T>(t, path, method, body, signal, opts),
	});
}

async function attemptRaw<T>(
	t: RawTransport,
	path: string,
	method: "GET" | "POST" | "DELETE",
	body: unknown,
	signal: AbortSignal,
	opts?: RawRequestOptions,
): Promise<T> {
	const doFetch = t.fetchFn ?? fetch;
	const multipart = body instanceof FormData;

	const headers = {
		Authorization: `Bearer ${t.token}`,
		// Match the SDK's v2 wire contract for requests that use this path.
		"API-Version": "2",
		...(t.headers ?? SOURCE_HEADERS),
	};

	if (!multipart) Object.assign(headers, { "Content-Type": "application/json" });

	try {
		const init: RequestInit = { method, headers, signal };

		if (body !== undefined) init.body = multipart ? body : JSON.stringify(body);

		const response = await doFetch(`${t.baseUrl}${path}`, init);

		noteAnswer(response.headers);

		const text = await readBody(response, path, opts);
		let parsed: unknown;
		try {
			parsed = text === "" ? null : JSON.parse(text);
		} catch {
			parsed = text;
		}

		if (!response.ok) {
			// Hand the parsed envelope to the shared formatter so a raw-path
			// failure reads exactly like an SDK one, error code and request id
			// and all. The headers ride along for `Retry-After`.
			throw responseError(path, response.status, parsed, [t.token], response.headers);
		}

		return unwrap<T>(parsed);
	} catch (err) {
		if (err instanceof HydraWrapperError) throw err;

		// Cancellation and the deadline are reported by the retry loop, which
		// knows which of the two it was.
		throw translateError(path, err, [t.token]);
	}
}

/**
 * The response body as text, read no further than `maxResponseBytes`.
 *
 * Past the cap the stream is cancelled, so the rest is never downloaded or
 * held. On a 2xx the error has no status and no cause, so it is not retried:
 * the same request would return the same body.
 */
async function readBody(response: Response, path: string, opts?: RawRequestOptions): Promise<string> {
	const limit = opts?.maxResponseBytes;

	if (limit == null || response.body == null) return response.text();

	const reader = response.body.getReader();
	const parts: Uint8Array[] = [];
	let total = 0;

	for (;;) {
		const { done, value } = await reader.read();

		if (done) break;

		total += value.byteLength;

		if (total > limit) {
			await reader.cancel().catch(() => {});

			// The advice describes a successful answer. A failure this large
			// is reported as a failure, and its outcome is not guessed.
			const advice = response.ok ? opts?.tooLargeAdvice : "The request failed; its error body was not read.";

			throw new HydraWrapperError(
				`Hydra DB ${path} → ${response.status}: the response is larger than ${formatBytes(limit)}, ` +
					`so it was not read.${advice ? ` ${advice}` : ""}`,
				path,
				// A failure keeps its status, so the retry policy treats it as that
				// status. A 2xx gets none: reading the same body again cannot help.
				response.ok ? undefined : { status: response.status, headers: response.headers },
			);
		}

		parts.push(value);
	}

	return Buffer.concat(parts).toString("utf8");
}

function formatBytes(bytes: number): string {
	return bytes % (1024 * 1024) === 0 ? `${bytes / (1024 * 1024)} MB` : `${bytes} bytes`;
}
