import assert from "node:assert/strict";
import { test } from "node:test";

import {
	noApiKeyMessage,
	resolveConfig,
	resolveConnectorConfig,
	resolveDatabaseToolsConfig,
} from "../src/config.js";
import { LogLevel, resolveLogLevel } from "../src/logger.js";

// A fresh warning sink per call keeps assertions isolated from the module-level
// once-per-process dedupe used in production.
function collect() {
	const messages: string[] = [];
	return { warn: (m: string) => messages.push(m), messages };
}

test("canonical HYDRADB_* names are read as primary with no warning", () => {
	const { warn, messages } = collect();
	const config = resolveConfig(
		{
			HYDRADB_API_KEY: "key",
			HYDRADB_DATABASE: "db",
			HYDRADB_COLLECTION: "col",
			HYDRADB_BASE_URL: "https://custom.example.com",
		},
		warn,
	);
	assert.deepEqual(config, {
		apiKey: "key",
		database: "db",
		collection: "col",
		baseUrl: "https://custom.example.com",
		// The graph scope defaults off the memory database, so one HYDRADB_DATABASE
		// is enough to address a same-named graph without extra configuration.
		graph: {
			enabled: true,
			database: "db",
			collection: "default",
		},
		connectors: { enabled: true, listing: "auto", dashboardUrl: "https://dashboard.hydradb.com" },
		databaseTools: { enabled: true },
	});
	assert.deepEqual(messages, []);
});

test("deprecated HYDRA_DB_* names are honoured as a fallback and warn once", () => {
	const { warn, messages } = collect();
	const config = resolveConfig(
		{
			HYDRA_DB_API_KEY: "key",
			HYDRA_DB_TENANT_ID: "db",
			HYDRA_DB_SUB_TENANT_ID: "col",
		},
		warn,
	);
	assert.equal(config.apiKey, "key");
	assert.equal(config.database, "db");
	assert.equal(config.collection, "col");

	// Each deprecated var warns, naming its canonical replacement.
	assert.ok(messages.some((m) => m.includes("HYDRA_DB_API_KEY") && m.includes("HYDRADB_API_KEY")));
	assert.ok(messages.some((m) => m.includes("HYDRA_DB_TENANT_ID") && m.includes("HYDRADB_DATABASE")));
	assert.ok(
		messages.some((m) => m.includes("HYDRA_DB_SUB_TENANT_ID") && m.includes("HYDRADB_COLLECTION")),
	);
});

test("canonical wins when both canonical and deprecated are set (no warning)", () => {
	const { warn, messages } = collect();
	const config = resolveConfig(
		{
			HYDRADB_API_KEY: "canonical",
			HYDRA_DB_API_KEY: "legacy",
			HYDRADB_DATABASE: "db",
		},
		warn,
	);
	assert.equal(config.apiKey, "canonical");
	assert.deepEqual(messages, []);
});

test("collection is left to the workspace when unset; baseUrl is optional", () => {
	const { warn } = collect();
	const config = resolveConfig(
		{ HYDRADB_API_KEY: "key", HYDRADB_DATABASE: "db" },
		warn,
	);
	// Undefined, not a literal: the request omits collection and the API
	// resolves the caller's own workspace default from their API key.
	assert.equal(config.collection, undefined);
	assert.equal(config.baseUrl, undefined);
});

test("an explicit HYDRADB_COLLECTION is still honoured", () => {
	const { warn } = collect();
	const config = resolveConfig(
		{ HYDRADB_API_KEY: "key", HYDRADB_DATABASE: "db", HYDRADB_COLLECTION: "team-notes" },
		warn,
	);
	assert.equal(config.collection, "team-notes");
});

test("HYDRADB_LOG_LEVEL is canonical; the HYDRA_DB_ spelling warns but still works", () => {
	const canonical = collect();
	assert.equal(
		resolveLogLevel({ HYDRADB_LOG_LEVEL: "debug" }, canonical.warn),
		LogLevel.DEBUG,
	);
	assert.deepEqual(canonical.messages, []);

	const legacy = collect();
	assert.equal(
		resolveLogLevel({ HYDRA_DB_LOG_LEVEL: "warn" }, legacy.warn),
		LogLevel.WARN,
	);
	assert.ok(
		legacy.messages.some(
			(m) => m.includes("HYDRA_DB_LOG_LEVEL") && m.includes("HYDRADB_LOG_LEVEL"),
		),
	);

	const both = collect();
	assert.equal(
		resolveLogLevel(
			{ HYDRADB_LOG_LEVEL: "info", HYDRA_DB_LOG_LEVEL: "debug" },
			both.warn,
		),
		LogLevel.INFO,
	);
	assert.deepEqual(both.messages, []);

	// Unset and unrecognised both fall back to ERROR.
	assert.equal(resolveLogLevel({}, collect().warn), LogLevel.ERROR);
	assert.equal(
		resolveLogLevel({ HYDRADB_LOG_LEVEL: "chatty" }, collect().warn),
		LogLevel.ERROR,
	);
});

test("missing required config throws naming the canonical variable", () => {
	const { warn } = collect();
	assert.throws(
		() => resolveConfig({ HYDRADB_DATABASE: "db" }, warn),
		/HYDRADB_API_KEY/,
	);
});

test("a key with no database starts with no default database, as on the hosted server", () => {
	const { warn, messages } = collect();
	const config = resolveConfig({ HYDRADB_API_KEY: "key" }, warn);
	assert.equal(config.database, "");
	assert.equal(config.graph.database, "");
	assert.deepEqual(messages, []);
});

test("no API key throws the setup choice: hosted first, then local dev mode", () => {
	const { warn } = collect();
	assert.throws(
		() => resolveConfig({}, warn),
		(error: Error) => error.message === noApiKeyMessage() && error.message.startsWith("No API key configured."),
	);
	const lines = noApiKeyMessage().split("\n");
	assert.ok(lines.indexOf("1. Hosted HydraDB (recommended):") < lines.indexOf("2. Local dev mode (free, no account):"));
	assert.ok(lines.includes("   No account: npx -y @hydradb/setup@latest init -y --agent generic --claimable --email <address>"));
	assert.ok(lines.includes("   Use the person's own email: only they can claim the database. Unclaimed, it is deleted after 3 days."));
	assert.ok(lines.includes('   pip install "selfgraph[mcp,kuzu]" && selfgraph install'));
	assert.ok(!noApiKeyMessage().includes("A later release"), "no promise of a command that is on hold");
});

test("timeout and retry overrides are read when set", () => {
	const { warn, messages } = collect();
	const config = resolveConfig(
		{
			HYDRADB_API_KEY: "key",
			HYDRADB_DATABASE: "db",
			HYDRADB_TIMEOUT_SECONDS: "45",
			HYDRADB_MAX_RETRIES: "0",
		},
		warn,
	);

	assert.equal(config.timeoutSeconds, 45);
	// Zero is a legitimate choice — "do not retry" — and must survive.
	assert.equal(config.maxRetries, 0);
	assert.deepEqual(messages, []);
});

// A typo'd number should not stop the server from starting. Falling back to the
// built-in default keeps it running; exiting 1 over a cosmetic env var is worse
// than the misconfiguration itself.
test("malformed timeout and retry values fall back rather than throwing", () => {
	const { warn } = collect();
	for (const bad of ["abc", "-5", "1.5", ""]) {
		const config = resolveConfig(
			{
				HYDRADB_API_KEY: "key",
				HYDRADB_DATABASE: "db",
				HYDRADB_TIMEOUT_SECONDS: bad,
			},
			warn,
		);
		assert.equal(
			config.timeoutSeconds,
			undefined,
			`"${bad}" should be ignored, not adopted`,
		);
	}
});

test("connector tools are enabled by default and accept normal false spellings", () => {
	assert.equal(resolveConnectorConfig({}).enabled, true);
	assert.equal(resolveConnectorConfig({}).dashboardUrl, "https://dashboard.hydradb.com");

	for (const value of ["0", "false", "FALSE", "no", "off", " off "]) {
		assert.equal(
			resolveConnectorConfig({ HYDRADB_MCP_CONNECTOR_TOOLS: value }).enabled,
			false,
			`"${value}" should disable connector tools`,
		);
	}
});

test("connector dashboard links use the OAuth issuer origin", () => {
	assert.equal(
		resolveConnectorConfig({ HYDRADB_OAUTH_ISSUER: " http://127.0.0.1:3000/ " }).dashboardUrl,
		"http://127.0.0.1:3000",
	);
	assert.equal(
		resolveConnectorConfig({ HYDRADB_OAUTH_ISSUER: "https://dashboard.hydradb.acme.com" }).dashboardUrl,
		"https://dashboard.hydradb.acme.com",
	);
	assert.equal(
		resolveConnectorConfig({ HYDRADB_OAUTH_ISSUER: "https://user:pass@dashboard.example.com/app?x=1#y" }).dashboardUrl,
		"https://dashboard.example.com",
	);
});

test("connector dashboard links fall back to the hosted dashboard without a usable issuer", () => {
	for (const value of [undefined, "", "   ", "javascript:alert(1)", "not-a-url", "ftp://dashboard.example.com"]) {
		assert.equal(
			resolveConnectorConfig({ HYDRADB_OAUTH_ISSUER: value }, () => {}).dashboardUrl,
			"https://dashboard.hydradb.com",
			`issuer ${JSON.stringify(value)} should fall back`,
		);
	}
});

test("an issuer that is set but unusable warns once, naming it; an unset one is silent", () => {
	const warnings: string[] = [];
	const warn = (message: string) => warnings.push(message);

	resolveConnectorConfig({}, warn);
	resolveConnectorConfig({ HYDRADB_OAUTH_ISSUER: "   " }, warn);
	assert.deepEqual(warnings, []);

	resolveConnectorConfig({ HYDRADB_OAUTH_ISSUER: "dashboard.hydradb.byoc.test" }, warn);
	resolveConnectorConfig({ HYDRADB_OAUTH_ISSUER: "dashboard.hydradb.byoc.test" }, warn);
	assert.equal(warnings.length, 1, "once per process, not once per request");
	assert.match(warnings[0] ?? "", /"dashboard\.hydradb\.byoc\.test" is not an absolute http\(s\) URL; connector links use https:\/\/dashboard\.hydradb\.com/);
});

test("the retired HYDRADB_DASHBOARD_URL no longer changes connector links", () => {
	assert.equal(
		resolveConnectorConfig({ HYDRADB_DASHBOARD_URL: "https://elsewhere.example.com" }).dashboardUrl,
		"https://dashboard.hydradb.com",
	);
	assert.equal(
		resolveConnectorConfig({
			HYDRADB_DASHBOARD_URL: "https://elsewhere.example.com",
			HYDRADB_OAUTH_ISSUER: "https://dashboard.hydradb.com",
		}).dashboardUrl,
		"https://dashboard.hydradb.com",
	);
});

test("database tools are enabled by default and accept normal false spellings", () => {
	assert.equal(resolveDatabaseToolsConfig({}).enabled, true);

	for (const value of ["0", "false", "FALSE", "no", "off", " off "]) {
		assert.equal(
			resolveDatabaseToolsConfig({ HYDRADB_MCP_DATABASE_TOOLS: value }).enabled,
			false,
			`"${value}" should disable the database tools`,
		);
	}
});
