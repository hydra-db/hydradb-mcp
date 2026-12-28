/**
 * Configuration for the remotely hostable HTTP transport.
 *
 * There are two configurations here, and they belong to two different people.
 *
 *   - {@link resolveHttpServerConfig} is the OPERATOR's config: the port, the
 *     bind address, and the Host/Origin allowlists that decide who may reach the
 *     process at all. It is read once at startup from the environment.
 *
 *   - {@link resolveRequestCredentials} is the CALLER's config: which Hydra DB
 *     account, database and collection a single request runs against. On a
 *     multi-tenant deployment (one process serving `mcp.hydradb.com` for many
 *     users) this MUST come per request, from headers, because the process has
 *     no single tenant of its own. It is resolved fresh on every `/mcp` call.
 *
 * The stdio server ({@link file://./index.ts}) has only the second concern and
 * reads it from the environment via {@link file://./config.ts}; a hosted server
 * cannot, because one env-configured key would make every user share one
 * account. So the header path is the substantive new surface, and it falls back
 * to the environment only for a single-tenant self-host. A request that runs on
 * that fallback stays in the operator's configured database.
 */

import type { OAuthConfig } from "./oauth.js";
import { resolveOAuthConfig } from "./oauth.js";
import {
	type EnvSource,
	flag,
	type GraphConfig,
	nonNegativeInt,
	positiveInt,
	readEnv,
	resolveGraphConfig,
} from "./config.js";

// --- Operator config (read once at startup) ---

export interface HttpServerConfig {
	/** TCP port to listen on. */
	port: number;
	/**
	 * Interface to bind. Defaults to loopback so an unconfigured server is not
	 * reachable off-box; a hosted deployment sets `0.0.0.0` deliberately.
	 */
	bindAddress: string;
	/** CORS allowlist. Empty means no cross-origin browser request is accepted. */
	allowedOrigins: string[];
	/** Accepted `Host` headers, lowercased. Loopback + the configured port always. */
	allowedHosts: Set<string>;
	/**
	 * Express's `trust proxy` setting. `false` (the default) trusts no
	 * `X-Forwarded-*`, so a direct client cannot spoof its address in the logs;
	 * a deployment behind a known proxy sets `TRUST_PROXY` to a hop count or a
	 * subnet preset so the real client IP is recovered without trusting all hops.
	 */
	trustProxy: boolean | number | string;
	/**
	 * OAuth resource-server settings, or absent when OAuth is off. Resolved
	 * from the environment by {@link resolveHttpServerConfig}; tests pass it
	 * directly.
	 */
	oauth?: OAuthConfig | null;
}

export const DEFAULT_PORT = 8080;
export const DEFAULT_BIND_ADDRESS = "127.0.0.1";

/** Split a comma-separated env var into trimmed, non-empty entries. */
export function parseList(value: string | undefined): string[] {
	if (!value) return [];
	return value
		.split(",")
		.map((v) => v.trim())
		.filter((v) => v.length > 0);
}

/**
 * A port, or the default when the value is absent or not a usable port.
 *
 * A typo'd `PORT` should not crash startup with a stack trace; it should fall
 * back and let the startup banner show what it actually bound. Ports outside
 * 1-65535 fall back for the same reason `parseInt("8080abc")` must not become
 * `8080` silently — `Number` rejects the trailing garbage that `parseInt` keeps.
 */
export function parsePort(raw: string | undefined, fallback = DEFAULT_PORT): number {
	const value = Number(raw);
	return raw != null && Number.isInteger(value) && value >= 1 && value <= 65_535
		? value
		: fallback;
}

/**
 * The set of `Host` headers this server answers to.
 *
 * Loopback names on the bound port are always included so a local run works with
 * no configuration. A hosted deployment adds its public hostname(s) via
 * `ALLOWED_HOSTS`. The bare (portless) loopback names cover clients that omit
 * the port on the default HTTP/HTTPS port.
 */
export function buildAllowedHosts(port: number, extra: string[]): Set<string> {
	return new Set<string>(
		[
			`localhost:${port}`,
			`127.0.0.1:${port}`,
			`[::1]:${port}`,
			"localhost",
			"127.0.0.1",
			"[::1]",
			...extra,
		].map((h) => h.toLowerCase()),
	);
}

/**
 * Interpret `TRUST_PROXY` for Express's `trust proxy` setting.
 *
 * Absent → `false` (trust nothing, the safe default). `true`/`false` → boolean.
 * An integer → that many hops. Anything else is passed through as an Express
 * preset or subnet list (e.g. `loopback`, `10.0.0.0/8`), so an operator can name
 * exactly their proxy without this needing to know the syntax.
 */
export function parseTrustProxy(raw: string | undefined): boolean | number | string {
	const value = raw?.trim();
	if (!value) return false;
	if (value.toLowerCase() === "true") return true;
	if (value.toLowerCase() === "false") return false;
	if (/^\d+$/.test(value)) return Number(value);
	return value;
}

export function resolveHttpServerConfig(env: EnvSource = process.env): HttpServerConfig {
	const port = parsePort(env.PORT);
	return {
		port,
		bindAddress: env.BIND_ADDRESS?.trim() || DEFAULT_BIND_ADDRESS,
		allowedOrigins: parseList(env.ALLOWED_ORIGINS),
		allowedHosts: buildAllowedHosts(port, parseList(env.ALLOWED_HOSTS)),
		trustProxy: parseTrustProxy(env.TRUST_PROXY),
		oauth: resolveOAuthConfig(env),
	};
}

/** `localhost`, `127.0.0.0/8` or `::1`. Any other bind address can be reached from another machine. */
const LOOPBACK_ADDRESS = /^(localhost|127(\.\d{1,3}){3}|::1)$/i;

/**
 * Refuse to start when the server can be reached from another machine AND holds
 * an API key, unless the operator opts in.
 *
 * Every request with no key of its own runs under that key, and the Host
 * allowlist is not authentication. A warning is not enough: `docker run -d`
 * hides it. Inside a container this process cannot see how the port was
 * published, so a published-to-loopback container needs the opt-in too.
 *
 * Returns whether the operator opted in to that combination.
 */
export function checkUnauthenticatedAccess(bindAddress: string, env: EnvSource = process.env): boolean {
	const apiKey = readEnv(env, "HYDRADB_API_KEY", "HYDRA_DB_API_KEY", noopWarn);

	if (!apiKey || LOOPBACK_ADDRESS.test(bindAddress)) return false;

	if (flag(env.HYDRADB_MCP_ALLOW_UNAUTHENTICATED, false)) return true;

	throw new Error(
		`Refusing to start: HYDRADB_API_KEY is set and BIND_ADDRESS=${bindAddress} is not a loopback address, so ` +
			"anyone who can reach this port could use your account with no key. Choose one: " +
			"(1) unset HYDRADB_API_KEY, so each caller sends its own key; " +
			"(2) set BIND_ADDRESS=127.0.0.1 (not in Docker); " +
			"(3) if only people you trust can reach the port, for example with " +
			"`docker run -p 127.0.0.1:8080:8080`, set HYDRADB_MCP_ALLOW_UNAUTHENTICATED=1. See SECURITY.md.",
	);
}

// --- Per-request tenant credentials ---

/**
 * Header names a caller uses to select and authenticate against their tenant.
 *
 * Lowercased because Node lowercases incoming header names, and every lookup
 * here goes through {@link headerValue} which reads them off `req.headers`.
 *
 * The API key is read from the standard `Authorization: Bearer <key>` first;
 * `X-HydraDB-Api-Key` exists only for clients whose MCP config cannot set an
 * `Authorization` header. Everything else — which database, which collection —
 * has no standard header, so it takes an `X-HydraDB-*` one.
 */
export const HEADER_AUTHORIZATION = "authorization";
export const HEADER_API_KEY = "x-hydradb-api-key";
export const HEADER_DATABASE = "x-hydradb-database";
export const HEADER_COLLECTION = "x-hydradb-collection";
export const HEADER_GRAPH_DATABASE = "x-hydradb-graph-database";
export const HEADER_GRAPH_COLLECTION = "x-hydradb-graph-collection";

/** The request headers this resolver reads. Matches Node's `IncomingHttpHeaders`. */
export type RequestHeaders = Record<string, string | string[] | undefined>;

/**
 * Everything needed to construct a scoped {@link HydraDB} for one request.
 *
 * `baseUrl`, `timeoutSeconds` and `maxRetries` are deliberately absent from the
 * header surface: they are OPERATOR knobs read from the environment, not caller
 * ones. Letting a caller set `baseUrl` per request would point this server's
 * outbound calls at a host of the caller's choosing, which is a request-forgery
 * primitive the tenant selection has no reason to hand out.
 */
export interface RequestCredentials {
	apiKey: string;
	/** The default database. Empty when the request named none: then every call must pass `database`. */
	database: string;
	/**
	 * Collection scope. ABSENT means the request omits it and the API answers
	 * from the caller's own workspace default, which is what a user added to a
	 * workspace expects. Present only when a grant, header or env named one.
	 */
	collection?: string;
	/** Databases a per-call override may name; absent means any. */
	allowedDatabases?: string[];
	/** Collections a per-call override may name; absent means any. */
	allowedCollections?: string[];
	/** The allowed lists above come from this server's environment, not from an OAuth grant. */
	confinedByServer: boolean;
	baseUrl?: string;
	timeoutSeconds?: number;
	maxRetries?: number;
	graph: GraphConfig;
}

/**
 * Resolution is either credentials or the exact HTTP failure to return.
 *
 * The status and message are carried out rather than thrown so the caller can
 * answer with a JSON-RPC error body at the right code (401 when nothing
 * authenticated the request) instead of a generic 500 that tells the client
 * nothing about what to fix.
 */
export type CredentialResolution =
	| { ok: true; credentials: RequestCredentials }
	| { ok: false; status: number; message: string };

/** One header value, taking the first when a header arrives repeated. */
function headerValue(headers: RequestHeaders, name: string): string | undefined {
	const raw = headers[name];
	const value = Array.isArray(raw) ? raw[0] : raw;
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

/**
 * The token from an `Authorization` header, accepting `Bearer <token>` or a bare
 * token. The scheme is matched case-insensitively (RFC 7235 says it is
 * case-insensitive, and clients send `bearer`, `Bearer` and `BEARER` in the
 * wild); a bare value is accepted because some MCP hosts drop the scheme.
 */
function bearerToken(authorization: string | undefined): string | undefined {
	if (!authorization) return undefined;
	const match = /^\s*Bearer\s+(.+)$/i.exec(authorization);
	if (match) return match[1].trim() || undefined;
	return authorization.trim() || undefined;
}

/**
 * Turn one request's headers (falling back to the environment) into the tenant
 * credentials for that request.
 *
 * The API key and the database resolve TOGETHER, not field-by-field, which is
 * the security-relevant part:
 *   - When the key comes from a request header, the request is
 *     "caller-authenticated" and its database can come ONLY from a header. The
 *     env is NOT consulted for the database, so a caller who sends their own key
 *     but omits `X-HydraDB-Database` gets a connection with no default database
 *     (each call then names one) rather than one run against the operator's env
 *     database. Likewise the graph scope defaults to
 *     the request's own database, never the operator's `HYDRADB_GRAPH_DATABASE`.
 *   - When there is no key header, the request is unauthenticated and falls back
 *     entirely to the operator's env credentials — the single-tenant self-host
 *     case. Its tool calls may name only the operator's configured database (and
 *     collection), unless HYDRADB_MCP_ALLOW_ALL_DATABASES is on. A hosted,
 *     multi-tenant process sets no tenant env, so such a request is refused (401).
 *
 * Resolving field-by-field instead would let a caller's key pair with the
 * operator's database (or graph namespace), mixing two identities into one
 * request. `baseUrl`/`timeoutSeconds`/`maxRetries` are read from the environment
 * only — they are the operator's, not the caller's (see {@link RequestCredentials}).
 */
/**
 * An identity established BEFORE the headers are read: what an OAuth access
 * token was found to stand for.
 *
 * It is passed in rather than resolved here because obtaining it is an
 * asynchronous call to the authorization server, and this resolver is
 * deliberately synchronous and pure. When present it replaces the header
 * credentials entirely: the user approved this exact scope on the consent
 * screen, and nothing in the request may widen it.
 */
export interface ResolvedIdentity {
	apiKey: string;
	database?: string;
	collection?: string;
	/** See IntrospectedToken.allowedDatabases. */
	allowedDatabases?: string[];
	/** See IntrospectedToken.allowedCollections. */
	allowedCollections?: string[];
}

export function resolveRequestCredentials(
	headers: RequestHeaders,
	env: EnvSource = process.env,
	identity?: ResolvedIdentity,
): CredentialResolution {
	const headerKey =
		identity?.apiKey ??
		bearerToken(headerValue(headers, HEADER_AUTHORIZATION)) ??
		headerValue(headers, HEADER_API_KEY);
	// Whether the CALLER authenticated this request with their own key decides
	// whether the operator's env is allowed to supply the rest of the identity.
	const callerAuthenticated = headerKey != null;

	const apiKey =
		// The env fallback reuses the exact same canonical/legacy alias rules as
		// the stdio server, so a self-host configured for stdio needs no new vars.
		headerKey ?? readEnv(env, "HYDRADB_API_KEY", "HYDRA_DB_API_KEY", noopWarn);
	if (!apiKey) {
		return {
			ok: false,
			status: 401,
			message:
				"Missing Hydra DB credentials. Send `Authorization: Bearer <api-key>` " +
				"(or the `X-HydraDB-Api-Key` header). No key yet? Run `npx -y @hydradb/setup@latest init -y " +
				"--agent generic --claimable --email <address>` in your project, with the " +
				"person's own email: it creates a claimable database and a key, with no account needed first. Unclaimed, " +
				"the database is deleted after 3 days. With an account, get a key at https://dashboard.hydradb.com/keys.",
		};
	}

	// An OAuth identity is what the user approved on the consent screen. No
	// request header may alter it: the client holding the token could otherwise
	// re-scope the connection after consent by adding a header. Per-call tool
	// arguments remain the sanctioned way to name another database, and those
	// are checked against the grant's allowed list.
	const headerDatabase = identity ? identity.database : headerValue(headers, HEADER_DATABASE);

	// A caller-authenticated request takes its database ONLY from the header;
	// the env database belongs to the operator's identity, not the caller's.
	//
	// No database is allowed (OSS-123): the connection then has no default, so a
	// new user can still list and create databases. Every call that needs one
	// takes `database` or fails with NoDatabaseError. This widens nothing: the
	// API key alone decides which org's databases a call can reach, and the
	// header only chose a default inside that org.
	//
	// An unauthenticated request runs under the operator's identity and takes
	// its database ONLY from the environment.
	const database =
		(callerAuthenticated
			? headerDatabase
			: readEnv(env, "HYDRADB_DATABASE", "HYDRA_DB_TENANT_ID", noopWarn)) ?? "";

	// Collection is a partition WITHIN the resolved database, not a
	// cross-tenant boundary, and it follows the same coupled rule as the
	// database: an OAuth grant's collection wins, a caller-authenticated request
	// takes it ONLY from the header, and an unauthenticated request takes it
	// ONLY from the operator's env. There is deliberately NO final literal
	// fallback: leaving it undefined makes the request omit collection so the
	// API answers from the caller's own workspace, which is what a user added to
	// a workspace expects to see.
	const envCollection = readEnv(env, "HYDRADB_COLLECTION", "HYDRA_DB_SUB_TENANT_ID", noopWarn);
	const collection = identity
		? (identity.collection ?? envCollection)
		: callerAuthenticated
			? headerValue(headers, HEADER_COLLECTION)
			: envCollection;

	// Without a key of its own, a caller gets what the operator configured and no
	// more: a `database` or `collection` argument is held to the same rule as the
	// headers above. With no HYDRADB_DATABASE there is no configured limit to apply.
	const keylessLimits = !callerAuthenticated && !flag(env.HYDRADB_MCP_ALLOW_ALL_DATABASES, false);
	const confinedByServer = keylessLimits && database !== "";

	const limits = confinedByServer
		? { allowedDatabases: [database], allowedCollections: collection ? [collection] : undefined }
		: identity;

	// Operator-owned transport knobs. Same env vars, same parsing as resolveConfig.
	const baseUrl = readEnv(env, "HYDRADB_BASE_URL", "HYDRA_DB_BASE_URL", noopWarn);
	const timeoutSeconds = positiveInt(env.HYDRADB_TIMEOUT_SECONDS);
	const maxRetries = nonNegativeInt(env.HYDRADB_MAX_RETRIES);

	return {
		ok: true,
		credentials: {
			apiKey,
			database,
			...(collection ? { collection } : {}),
			...(limits?.allowedDatabases ? { allowedDatabases: limits.allowedDatabases } : {}),
			...(limits?.allowedCollections
				? { allowedCollections: limits.allowedCollections }
				: {}),
			confinedByServer,
			...(baseUrl != null ? { baseUrl } : {}),
			...(timeoutSeconds != null ? { timeoutSeconds } : {}),
			...(maxRetries != null ? { maxRetries } : {}),
			graph: resolveRequestGraphConfig(
				// Same rule for the graph namespace: an OAuth connection's graph scope
				// derives from the approved database, never from a header.
				identity ? {} : headers,
				env,
				database,
				callerAuthenticated,
				identity,
				keylessLimits ? collection : undefined,
			),
		},
	};
}

/**
 * Graph scope for one request: the operator's `enabled` flag, but the caller's
 * database and collection.
 *
 * The graph database defaults to the request's OWN database, so a caller that
 * names only `X-HydraDB-Database` gets a coherent graph scope without a second
 * header. The operator's `HYDRADB_GRAPH_DATABASE` is honoured as that default
 * ONLY for an unauthenticated (env-credential) request — for a caller-
 * authenticated one it would pin every tenant to the operator's single graph
 * namespace, the mixing this resolver exists to prevent. Header overrides always
 * win, letting a caller address a graph in a different namespace than their
 * memory database — which, because the two are genuinely separate stores, is a
 * real need.
 */
function resolveRequestGraphConfig(
	headers: RequestHeaders,
	env: EnvSource,
	database: string,
	callerAuthenticated: boolean,
	identity?: ResolvedIdentity,
	/** The one collection that a request with no key may use, when the operator set one. */
	onlyCollection?: string,
): GraphConfig {
	// For a caller-authenticated request the fallback database is the request's
	// own, so `resolveGraphConfig`'s env default is deliberately not consulted.
	const base = resolveGraphConfig(env, database);
	const defaultDatabase = callerAuthenticated ? database : base.database;
	return {
		enabled: base.enabled,
		database: callerAuthenticated
			? (headerValue(headers, HEADER_GRAPH_DATABASE) ?? defaultDatabase)
			: defaultDatabase,
		// For an OAuth connection the graph collection defaults to the one the
		// user approved, NOT the operator's `HYDRADB_GRAPH_COLLECTION`. On a
		// hosted process that environment value is one namespace shared by every
		// tenant, so inheriting it would run one user's graph calls somewhere
		// they never approved and everyone else can reach.
		// For an unauthenticated request, client headers are ignored and the
		// operator's graph collection is strictly enforced. When the operator set
		// a collection and no graph collection, graph calls stay in that one: the
		// built-in default is not a collection that the operator chose.
		collection:
			identity?.collection ??
			(callerAuthenticated
				? (headerValue(headers, HEADER_GRAPH_COLLECTION) ?? base.collection)
				: env.HYDRADB_GRAPH_COLLECTION?.trim() || onlyCollection || base.collection),
	};
}

/**
 * Credential resolution must not emit deprecation warnings.
 *
 * `readEnv` warns once per process when a legacy alias is used. On the header
 * path the env is only a fallback and is read on EVERY request; routing its
 * warning through the process-wide dedupe would still fire on the first request
 * and, worse, tie a per-request code path to shared mutable warning state. The
 * stdio/startup path already surfaces any legacy-alias warning, so silence here
 * drops nothing.
 */
function noopWarn(): void {}

/** A JSON-RPC error body, so every HTTP failure speaks the protocol's dialect. */
export function jsonRpcError(code: number, message: string): {
	jsonrpc: "2.0";
	error: { code: number; message: string };
	id: null;
} {
	return { jsonrpc: "2.0", error: { code, message }, id: null };
}
