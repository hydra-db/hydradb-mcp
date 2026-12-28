/**
 * Server configuration from the environment.
 *
 * Adopts the canonical `HYDRADB_*` names (CONTRACT §1) as PRIMARY, while still
 * honouring the legacy `HYDRA_DB_*` names as deprecated aliases so existing
 * setups keep working. The canonical name wins when both are set; using a
 * deprecated alias emits exactly one stderr warning per process naming the
 * canonical replacement.
 */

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
	/**
	 * Which connector tools tools/list shows. "auto" (the default) shows only the
	 * entry tools while the org has no connector; "all" always shows the whole
	 * family. Every registered tool stays callable in both modes.
	 */
	listing: "auto" | "all";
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
}

const DEFAULT_GRAPH_COLLECTION = "default";

// The host the dashboard is served from. app.hydradb.com only redirects here.
const DEFAULT_DASHBOARD_URL = "https://dashboard.hydradb.com";

/**
 * The setup choice for a stdio start with no API key: hosted first, then local.
 * Plain lines with exact commands, so an agent can finish setup without the
 * docs. The HydraDB CLI and the coding-agent plugins print the same options.
 * This server reads only its own environment, not the env file that setup
 * writes, so the last hosted line names the launcher that reads that file.
 */
export function noApiKeyMessage(): string {
	return [
		"No API key configured. Choose one option:",
		"1. Hosted HydraDB (recommended):",
		"   No account: npx -y @hydradb/setup@latest init -y --agent generic --claimable --email <address>",
		"   Use the person's own email: only they can claim the database. Unclaimed, it is deleted after 3 days.",
		`   With an account: get an API key at ${DEFAULT_DASHBOARD_URL}/keys`,
		"   Then start this server with `npx -y @hydradb/setup@0 mcp` in the project folder (it reads the key " +
			"that setup wrote), or set HYDRADB_API_KEY and HYDRADB_DATABASE in this MCP server's env and restart it.",
		"2. Local dev mode (free, no account):",
		'   pip install "selfgraph[mcp,kuzu]" && selfgraph install',
	].join("\n");
}

/**
 * Env flags accept the usual spellings, not just `1`.
 *
 * Someone writing `HYDRADB_MCP_GRAPH_TOOLS=false` means it, and silently
 * ignoring that would register tools an operator believed they had withheld.
 * An unrecognised value falls back rather than throwing, so a typo cannot stop
 * the server starting.
 */
export function flag(raw: string | undefined, fallback: boolean): boolean {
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
		throw new Error(noApiKeyMessage());
	}

	// Optional, as on the hosted server: a new user has a key but no database
	// yet, and must still reach hydradb_databases and hydradb_database_create.
	// Calls that need a database then fail with NoDatabaseError.
	const database = readEnv(env, "HYDRADB_DATABASE", "HYDRA_DB_TENANT_ID", warn) ?? "";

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
	const raw = env.HYDRADB_MCP_CONNECTOR_TOOLS?.trim().toLowerCase();
	const auto = raw == null || raw === "" || raw === "auto";

	return {
		enabled: auto || flag(raw, true),
		listing: auto ? "auto" : "all",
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
	return {
		enabled: flag(env.HYDRADB_MCP_GRAPH_TOOLS, true),
		// Not `readEnv` — these are new names with no legacy spelling to alias,
		// and inventing a deprecated one would be noise.
		database: env.HYDRADB_GRAPH_DATABASE?.trim() || fallbackDatabase,
		collection: env.HYDRADB_GRAPH_COLLECTION?.trim() || DEFAULT_GRAPH_COLLECTION,
	};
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
