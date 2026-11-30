/**
 * Server configuration from the environment.
 *
 * Adopts the canonical `HYDRADB_*` names (CONTRACT §1) as PRIMARY, while still
 * honouring the legacy `HYDRA_DB_*` names as deprecated aliases so existing
 * setups keep working. The canonical name wins when both are set; using a
 * deprecated alias emits exactly one stderr warning per process naming the
 * canonical replacement.
 */

import type { GraphDirectConfig } from "./hydra/graph-direct.js";

export interface HydraDBConfig {
	apiKey: string;
	database: string;
	/**
	 * Collection (sub-tenant) scope. ABSENT means "let the workspace decide":
	 * the request omits it and the API resolves the caller's own default
	 * collection from their API key. Only set when HYDRADB_COLLECTION was
	 * given explicitly.
	 */
	collection?: string;
	baseUrl?: string;
	timeoutSeconds?: number;
	maxRetries?: number;
	graph: GraphConfig;
	connectors: ConnectorConfig;
	databaseTools: DatabaseToolsConfig;
}

export interface DatabaseToolsConfig {
	/** Whether the database management tools are registered at all. */
	enabled: boolean;
}

export interface ConnectorConfig {
	/** Whether the connector tools are registered at all. */
	enabled: boolean;
	/** Browser dashboard origin used for credential completion links. */
	dashboardUrl: string;
}

/**
 * Scope and gating for the BYOG graph tools.
 *
 * A graph database is a DIFFERENT namespace from the memory database: the same
 * name can exist as both, and a Cypher query aimed at the wrong one silently
 * reads an empty graph rather than failing. So the graph scope is configured
 * separately, and every graph tool also takes a per-call override.
 */
export interface GraphConfig {
	/** Whether the graph tools are registered at all. */
	enabled: boolean;
	/**
	 * Default graph database. Falls back to HYDRADB_DATABASE — convenient when
	 * one name is used for both, and harmless otherwise because the tools accept
	 * `database` per call.
	 */
	database: string;
	/** Default graph collection. */
	collection: string;
	/**
	 * A direct connection to the graph engine with a database token. When set,
	 * `hydradb_graph_query` sends Cypher to the engine instead of `/byog/query`;
	 * the other graph tools are unaffected. Absent means the `/byog` path, as
	 * before.
	 */
	direct?: GraphDirectConfig;
}

const DEFAULT_GRAPH_COLLECTION = "default";

const DEFAULT_DASHBOARD_URL = "https://app.hydradb.com";

/**
 * Env flags accept the usual spellings, not just `1`.
 *
 * Someone writing `HYDRADB_MCP_GRAPH_TOOLS=false` means it, and silently
 * ignoring that would register tools an operator believed they had withheld.
 * An unrecognised value falls back rather than throwing, so a typo cannot stop
 * the server starting.
 */
function flag(raw: string | undefined, fallback: boolean): boolean {
	if (raw == null || raw.trim() === "") return fallback;
	const value = raw.trim().toLowerCase();

	if (["1", "true", "yes", "on"].includes(value)) return true;

	if (["0", "false", "no", "off"].includes(value)) return false;

	return fallback;
}

export type EnvSource = Record<string, string | undefined>;

export type WarnFn = (message: string) => void;

/**
 * The collection this server used to fall back to when none was configured.
 *
 * It is no longer a default, because it is a SHARED literal: every user who
 * did not set HYDRADB_COLLECTION landed in one namespace together. Worse, a
 * user added to a workspace read that empty shared collection instead of
 * their workspace's own data, saw nothing, and concluded the product was
 * empty. Absent now means "ask the workspace", which is what the API already
 * does from the caller's API key.
 *
 * Still exported so an operator who wants the old behaviour has a name to
 * put in HYDRADB_COLLECTION.
 */
export const LEGACY_SHARED_COLLECTION = "hydra-db-mcp";

// Process-lifetime dedupe so each deprecated alias warns at most once.
const warnedOnce = new Set<string>();

function defaultWarn(message: string): void {
	console.error(message);
}

function warnOnce(message: string, warn: WarnFn): void {
	if (warnedOnce.has(message)) return;
	warnedOnce.add(message);
	warn(message);
}

/**
 * Read a canonical `HYDRADB_*` variable, falling back to the legacy `HYDRA_DB_*`
 * spelling with a once-per-process warning. Exported so every variable this
 * server reads goes through the same rule - `HYDRADB_LOG_LEVEL` is resolved by
 * the logger, which owns its own module state but must not invent a second
 * deprecation policy.
 */
export function readEnv(
	env: EnvSource,
	canonical: string,
	deprecated: string,
	warn: WarnFn = defaultWarn,
): string | undefined {
	const canonicalValue = env[canonical];

	if (canonicalValue != null && canonicalValue !== "") {
		return canonicalValue;
	}

	const deprecatedValue = env[deprecated];

	if (deprecatedValue != null && deprecatedValue !== "") {
		warnOnce(
			`[hydradb-mcp] Environment variable ${deprecated} is deprecated; use ${canonical} instead.`,
			warn,
		);

		return deprecatedValue;
	}

	return undefined;
}

export function resolveConfig(
	env: EnvSource = process.env,
	warn: WarnFn = defaultWarn,
): HydraDBConfig {
	const apiKey = readEnv(env, "HYDRADB_API_KEY", "HYDRA_DB_API_KEY", warn);

	if (!apiKey) {
		throw new Error(
			"HYDRADB_API_KEY (or its deprecated alias HYDRA_DB_API_KEY) environment variable is required",
		);
	}

	const database = readEnv(env, "HYDRADB_DATABASE", "HYDRA_DB_TENANT_ID", warn);

	if (!database) {
		throw new Error(
			"HYDRADB_DATABASE (or its deprecated alias HYDRA_DB_TENANT_ID) environment variable is required",
		);
	}

	// No fallback. Unset stays undefined so the request omits collection and
	// the workspace decides.
	const collection = readEnv(
		env,
		"HYDRADB_COLLECTION",
		"HYDRA_DB_SUB_TENANT_ID",
		warn,
	);

	const baseUrl = readEnv(env, "HYDRADB_BASE_URL", "HYDRA_DB_BASE_URL", warn);

	// Included only when actually set, so the resolved config says what the
	// environment said rather than carrying a row of undefined knobs.
	const timeoutSeconds = positiveInt(env.HYDRADB_TIMEOUT_SECONDS);
	const maxRetries = nonNegativeInt(env.HYDRADB_MAX_RETRIES);

	return {
		apiKey,
		database,
		...(collection ? { collection } : {}),
		baseUrl,
		...(timeoutSeconds != null ? { timeoutSeconds } : {}),
		...(maxRetries != null ? { maxRetries } : {}),
		graph: resolveGraphConfig(env, database),
		connectors: resolveConnectorConfig(env, warn),
		databaseTools: resolveDatabaseToolsConfig(env),
	};
}

/** Resolve the database-management gate without requiring an API key. */
export function resolveDatabaseToolsConfig(
	env: EnvSource = process.env,
): DatabaseToolsConfig {
	return { enabled: flag(env.HYDRADB_MCP_DATABASE_TOOLS, true) };
}

/**
 * An absolute http(s) URL, or undefined. The one rule for URL settings: OAuth applies it to the
 * issuer and public URL, and connector links accept exactly the issuers OAuth accepts.
 */
export function httpUrl(value: string | undefined): URL | undefined {
	try {
		const url = new URL(value?.trim() ?? "");

		return url.protocol === "http:" || url.protocol === "https:" ? url : undefined;
	} catch {
		return undefined;
	}
}

/** Resolve the connector-family gate without requiring an API key. */
export function resolveConnectorConfig(
	env: EnvSource = process.env,
	warn: WarnFn = defaultWarn,
): ConnectorConfig {
	return {
		enabled: flag(env.HYDRADB_MCP_CONNECTOR_TOOLS, true),
		dashboardUrl: dashboardOrigin(env.HYDRADB_OAUTH_ISSUER, warn),
	};
}

/**
 * The dashboard origin for connector completion links. The OAuth issuer IS the dashboard, so
 * hosted and BYOC deployments already name it, and an unset one means the hosted dashboard. An
 * issuer OAuth would reject also falls back, with a warning, so a BYOC typo is never silent.
 */
function dashboardOrigin(issuer: string | undefined, warn: WarnFn): string {
	if (!issuer?.trim()) return DEFAULT_DASHBOARD_URL;

	const url = httpUrl(issuer);

	if (url) return url.origin;

	warnOnce(
		`HYDRADB_OAUTH_ISSUER "${issuer.trim()}" is not an absolute http(s) URL; connector links use ${DEFAULT_DASHBOARD_URL}.`,
		warn,
	);

	return DEFAULT_DASHBOARD_URL;
}

/**
 * Graph scope and gating, resolved on its own.
 *
 * Separate from `resolveConfig` because it must be resolvable WITHOUT an API key
 * or a memory database: tests construct a server around an injected client and
 * never set those, and making the graph tools depend on them would mean the
 * graph surface could not be exercised without a full credential set.
 */
export function resolveGraphConfig(
	env: EnvSource = process.env,
	fallbackDatabase = "",
): GraphConfig {
	const direct = resolveGraphDirectConfig(env, env.HYDRADB_GRAPH_TOKEN);

	const graph: GraphConfig = {
		enabled: flag(env.HYDRADB_MCP_GRAPH_TOOLS, true),
		// Not `readEnv` — these are new names with no legacy spelling to alias,
		// and inventing a deprecated one would be noise.
		database: env.HYDRADB_GRAPH_DATABASE?.trim() || fallbackDatabase,
		collection: env.HYDRADB_GRAPH_COLLECTION?.trim() || DEFAULT_GRAPH_COLLECTION,
	};

	if (direct) graph.direct = direct;

	return graph;
}

/** Hosts a token may be sent to over plain HTTP: this machine only. */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The direct graph connection, or undefined when no token is given.
 *
 * `token` is passed separately because it has two sources: the stdio server
 * reads HYDRADB_GRAPH_TOKEN, and the hosted server takes it from the caller's
 * request header and never from its own environment. Everything else here is
 * deployment topology (where the engine is, which graph and cell) and belongs
 * to whoever runs this process.
 *
 * A token with no endpoint, or an endpoint that is not https, is a
 * configuration error, not a reason to fall back to `/byog`: the caller asked
 * for the token's database, and quietly answering from another store would
 * look like that database's data.
 */
export function resolveGraphDirectConfig(
	env: EnvSource,
	token: string | undefined,
	/**
	 * Scope from somewhere other than this process's environment (a hosted
	 * request's headers). When given it REPLACES the environment's values, even
	 * where it leaves one undefined: falling back would mix the operator's scope
	 * into a caller's connection.
	 */
	scope?: { namespace?: string; database?: string; collection?: string },
): GraphDirectConfig | undefined {
	const secret = token?.trim();

	if (!secret) return undefined;

	const rawUrl = env.HYDRADB_GRAPH_URL?.trim();

	if (!rawUrl) {
		throw new Error(
			"A graph database token was given but HYDRADB_GRAPH_URL is not set. Set it to the " +
				"graph engine's HTTPS endpoint, or remove the token to use the API-key graph path.",
		);
	}

	const url = httpUrl(rawUrl);

	if (!url || (url.protocol === "http:" && !LOOPBACK_HOSTS.has(url.hostname))) {
		throw new Error(
			`HYDRADB_GRAPH_URL "${rawUrl}" must be an absolute https:// URL (plain http:// is ` +
				"accepted only for localhost), so the token is never sent unencrypted.",
		);
	}

	const fromEnv = (value: string | undefined) => value?.trim() || undefined;
	const namespace = scope ? scope.namespace : fromEnv(env.HYDRADB_GRAPH_NAMESPACE);
	const database = scope ? scope.database : fromEnv(env.HYDRADB_GRAPH_DATABASE);
	const collection = scope ? scope.collection : fromEnv(env.HYDRADB_GRAPH_COLLECTION);
	const graphId = env.HYDRADB_GRAPH_ID?.trim();
	const cellId = env.HYDRADB_GRAPH_CELL?.trim();
	const timeoutSeconds = positiveInt(env.HYDRADB_TIMEOUT_SECONDS);

	// A database token reaches one database, and the engine's query path names
	// it. Without the id the request would go to another path and be refused
	// with a 403 that reads like a bad token.
	if (/^hdbg_/.test(secret) && !database && !graphId) {
		throw new Error(
			"A graph database token was given without its database id. Set HYDRADB_GRAPH_DATABASE " +
				"(or the X-HydraDB-Graph-Database header) to the id shown with the token, which " +
				"starts with gdb_.",
		);
	}

	const direct: GraphDirectConfig = { url: url.toString().replace(/\/+$/, ""), token: secret };

	if (namespace) direct.namespace = namespace;

	if (database) direct.database = database;

	if (collection) direct.collection = collection;

	if (graphId) direct.graphId = graphId;

	if (cellId) direct.cellId = cellId;

	if (timeoutSeconds != null) direct.timeoutSeconds = timeoutSeconds;

	return direct;
}

/**
 * Numeric overrides are ignored rather than fatal when malformed.
 *
 * A typo'd timeout should not stop the server from starting — falling back to
 * the built-in default keeps it running, and the alternative (exit 1 on a
 * cosmetic env var) is worse than the misconfiguration.
 */
export function positiveInt(raw: string | undefined): number | undefined {
	const value = Number(raw);

	return raw != null && Number.isInteger(value) && value > 0 ? value : undefined;
}

export function nonNegativeInt(raw: string | undefined): number | undefined {
	const value = Number(raw);

	return raw != null && Number.isInteger(value) && value >= 0 ? value : undefined;
}
