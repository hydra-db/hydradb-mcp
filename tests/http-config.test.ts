import assert from "node:assert/strict";
import { test } from "node:test";

import {
	buildAllowedHosts,
	checkUnauthenticatedAccess,
	DEFAULT_BIND_ADDRESS,
	DEFAULT_PORT,
	parseList,
	parsePort,
	parseTrustProxy,
	resolveHttpServerConfig,
	resolveRequestCredentials,
} from "../src/http-config.js";

// --- Operator config ---

test("resolveHttpServerConfig defaults to loopback with no cross-origin", () => {
	const config = resolveHttpServerConfig({});
	assert.equal(config.port, DEFAULT_PORT);
	assert.equal(config.bindAddress, DEFAULT_BIND_ADDRESS);
	assert.deepEqual(config.allowedOrigins, []);
	// Loopback names on the default port are always answerable.
	assert.ok(config.allowedHosts.has(`localhost:${DEFAULT_PORT}`));
	assert.ok(config.allowedHosts.has("127.0.0.1"));
});

test("resolveHttpServerConfig reads PORT, BIND_ADDRESS and the allowlists", () => {
	const config = resolveHttpServerConfig({
		PORT: "9000",
		BIND_ADDRESS: "0.0.0.0",
		ALLOWED_ORIGINS: "https://a.com, https://b.com",
		ALLOWED_HOSTS: "mcp.hydradb.com",
	});
	assert.equal(config.port, 9000);
	assert.equal(config.bindAddress, "0.0.0.0");
	assert.deepEqual(config.allowedOrigins, ["https://a.com", "https://b.com"]);
	assert.ok(config.allowedHosts.has("mcp.hydradb.com"));
	// The configured port replaces the default one in the loopback entries.
	assert.ok(config.allowedHosts.has("localhost:9000"));
});

test("complete OAuth config rejects unsupported HYDRADB_MCP_PUBLIC_URL layouts", () => {
	for (const [url, reason] of [
		["https://mcp.test/path?tenant=a", /query string/],
		["https://mcp.test/path?", /query string/],
		["https://mcp.test/path#fragment", /fragment/],
		["https://mcp.test/path#", /fragment/],
		["https://user@mcp.test/path", /credentials/],
		["https://mcp.test/path%2Fmcp", /percent-encoded path characters/],
		["https://mcp.test/a/../mcp", /dot path segments/],
		["https://mcp.test/hydra/health", /reserved \/health/],
	] as const) {
		assert.throws(
			() =>
				resolveHttpServerConfig({
					HYDRADB_OAUTH_ISSUER: "https://app.test",
					HYDRADB_MCP_PUBLIC_URL: url,
					HYDRADB_OAUTH_INTROSPECTION_SECRET: "secret",
				}),
			new RegExp(`HYDRADB_MCP_PUBLIC_URL.*${reason.source}`),
			url,
		);
	}
});

test("an API key with a bind address that is not loopback needs an explicit opt-in", () => {
	const key = { HYDRADB_API_KEY: "k" };
	const optIn = "HYDRADB_MCP_ALLOW_UNAUTHENTICATED";

	for (const address of ["127.0.0.1", "127.0.0.2", "localhost", "::1"]) {
		assert.equal(checkUnauthenticatedAccess(address, key), false, address);
	}

	for (const address of ["0.0.0.0", "::", "192.168.1.5", "fd00::1", "myhost", "127.0.0.1.example.com"]) {
		assert.throws(() => checkUnauthenticatedAccess(address, key), /Refusing to start/, address);
		assert.throws(() => checkUnauthenticatedAccess(address, { HYDRA_DB_API_KEY: "k" }), /Refusing to start/, address);
		assert.throws(() => checkUnauthenticatedAccess(address, { ...key, [optIn]: "0" }), /Refusing to start/, address);
		assert.throws(() => checkUnauthenticatedAccess(address, { ...key, [optIn]: "typo" }), /Refusing to start/, address);
		assert.equal(checkUnauthenticatedAccess(address, { ...key, [optIn]: "1" }), true, address);
		// The hosted server: a public bind, and no key of its own.
		assert.equal(checkUnauthenticatedAccess(address, {}), false, address);
	}
});

test("parsePort falls back on garbage rather than accepting a partial number", () => {
	assert.equal(parsePort(undefined), DEFAULT_PORT);
	assert.equal(parsePort("8080abc"), DEFAULT_PORT);
	assert.equal(parsePort("0"), DEFAULT_PORT);
	assert.equal(parsePort("70000"), DEFAULT_PORT);
	assert.equal(parsePort("3000"), 3000);
});

test("parseList trims and drops empties", () => {
	assert.deepEqual(parseList(" a , ,b ,"), ["a", "b"]);
	assert.deepEqual(parseList(undefined), []);
	assert.deepEqual(parseList(""), []);
});

test("buildAllowedHosts lowercases and always includes loopback", () => {
	const hosts = buildAllowedHosts(8080, ["MCP.Hydradb.COM"]);
	assert.ok(hosts.has("mcp.hydradb.com"));
	assert.ok(hosts.has("[::1]:8080"));
	assert.ok(hosts.has("localhost"));
});

// --- Per-request credentials ---

test("credentials come from Authorization + X-HydraDB-Database headers", () => {
	const result = resolveRequestCredentials(
		{
			authorization: "Bearer secret-key",
			"x-hydradb-database": "tenant-a",
		},
		{},
	);
	assert.ok(result.ok);
	assert.equal(result.credentials.apiKey, "secret-key");
	assert.equal(result.credentials.database, "tenant-a");
	// Collection is left UNSET so the request omits it and the API answers
	// from the caller's own workspace. It used to fall back to the shared
	// literal "hydra-db-mcp", which put every unconfigured user in one
	// namespace and showed a workspace member an empty collection instead of
	// their workspace's data.
	assert.equal(result.credentials.collection, undefined);
	assert.equal(result.credentials.graph.database, "tenant-a");
	assert.equal(result.credentials.graph.enabled, true);
});

test("the Bearer scheme is optional and case-insensitive", () => {
	for (const authorization of ["Bearer k", "bearer k", "BEARER k", "k"]) {
		const result = resolveRequestCredentials(
			{ authorization, "x-hydradb-database": "db" },
			{},
		);
		assert.ok(result.ok, `expected ok for "${authorization}"`);
		assert.equal(result.credentials.apiKey, "k");
	}
});

test("X-HydraDB-Api-Key is accepted when Authorization cannot be set", () => {
	const result = resolveRequestCredentials(
		{ "x-hydradb-api-key": "hdr-key", "x-hydradb-database": "db" },
		{},
	);
	assert.ok(result.ok);
	assert.equal(result.credentials.apiKey, "hdr-key");
});

test("headers override the environment fallback", () => {
	const result = resolveRequestCredentials(
		{
			authorization: "Bearer header-key",
			"x-hydradb-database": "header-db",
			"x-hydradb-collection": "header-col",
			"x-hydradb-graph-database": "graph-db",
			"x-hydradb-graph-collection": "graph-col",
		},
		{ HYDRADB_API_KEY: "env-key", HYDRADB_DATABASE: "env-db" },
	);
	assert.ok(result.ok);
	assert.equal(result.credentials.apiKey, "header-key");
	assert.equal(result.credentials.database, "header-db");
	assert.equal(result.credentials.collection, "header-col");
	assert.equal(result.credentials.graph.database, "graph-db");
	assert.equal(result.credentials.graph.collection, "graph-col");
});

test("a missing key is a 401 (single-tenant self-host is the env-fallback case)", () => {
	// Multi-tenant: no env, no header — nothing authenticated the request.
	const anon = resolveRequestCredentials({ "x-hydradb-database": "db" }, {});
	assert.ok(!anon.ok);
	assert.equal(anon.status, 401);

	// Self-host: the operator set the env, so no header is needed.
	const selfHost = resolveRequestCredentials(
		{},
		{ HYDRADB_API_KEY: "env-key", HYDRADB_DATABASE: "env-db" },
	);
	assert.ok(selfHost.ok);
	assert.equal(selfHost.credentials.apiKey, "env-key");
	assert.equal(selfHost.credentials.database, "env-db");
});

test("an authenticated request with no database gets a connection with no default (OSS-123)", () => {
	const result = resolveRequestCredentials({ authorization: "Bearer k" }, {});
	assert.ok(result.ok);
	assert.equal(result.credentials.apiKey, "k");
	assert.equal(result.credentials.database, "");
	assert.equal(result.credentials.graph.database, "");
});

test("baseUrl/timeout/retries are operator env only, never from headers", () => {
	const result = resolveRequestCredentials(
		{
			authorization: "Bearer k",
			"x-hydradb-database": "db",
			// A caller trying to redirect the server's outbound calls is ignored.
			"x-hydradb-base-url": "https://evil.example.com",
		},
		{
			HYDRADB_BASE_URL: "https://api.hydradb.com",
			HYDRADB_TIMEOUT_SECONDS: "45",
			HYDRADB_MAX_RETRIES: "0",
		},
	);
	assert.ok(result.ok);
	assert.equal(result.credentials.baseUrl, "https://api.hydradb.com");
	assert.equal(result.credentials.timeoutSeconds, 45);
	assert.equal(result.credentials.maxRetries, 0);
});

test("legacy HYDRA_DB_* env aliases still resolve on the header path, silently", () => {
	const result = resolveRequestCredentials(
		{},
		{ HYDRA_DB_API_KEY: "legacy-key", HYDRA_DB_TENANT_ID: "legacy-db" },
	);
	assert.ok(result.ok);
	assert.equal(result.credentials.apiKey, "legacy-key");
	assert.equal(result.credentials.database, "legacy-db");
});

test("repeated headers take the first value", () => {
	const result = resolveRequestCredentials(
		{
			authorization: ["Bearer first", "Bearer second"],
			"x-hydradb-database": ["db-1", "db-2"],
		},
		{},
	);
	assert.ok(result.ok);
	assert.equal(result.credentials.apiKey, "first");
	assert.equal(result.credentials.database, "db-1");
});

test("graph tools can be withheld by the operator regardless of caller", () => {
	const result = resolveRequestCredentials(
		{ authorization: "Bearer k", "x-hydradb-database": "db" },
		{ HYDRADB_MCP_GRAPH_TOOLS: "0" },
	);
	assert.ok(result.ok);
	assert.equal(result.credentials.graph.enabled, false);
});

// --- Credentials resolve as a coupled identity, not field-by-field ---

test("a caller's key never pairs with the operator's env database", () => {
	// The caller authenticated with their OWN key but named no database. The env
	// database is the operator's, so the caller gets NO default database, never
	// the operator's one; each of their calls must name a database.
	const result = resolveRequestCredentials(
		{ authorization: "Bearer caller-key" },
		{ HYDRADB_API_KEY: "operator-key", HYDRADB_DATABASE: "operator-db" },
	);

	assert.ok(result.ok);
	assert.equal(result.credentials.apiKey, "caller-key");
	assert.equal(result.credentials.database, "");
	assert.equal(result.credentials.graph.database, "");
});

test("a caller-authenticated request ignores the operator's graph env database", () => {
	// HYDRADB_GRAPH_DATABASE is the operator's; a caller who sends their own key
	// and database, but no graph header, gets THEIR database as the graph default.
	const result = resolveRequestCredentials(
		{ authorization: "Bearer caller-key", "x-hydradb-database": "caller-db" },
		{ HYDRADB_GRAPH_DATABASE: "operator-graph" },
	);
	assert.ok(result.ok);
	assert.equal(result.credentials.graph.database, "caller-db");
});

test("an unauthenticated (self-host) request does honour the graph env database", () => {
	const result = resolveRequestCredentials(
		{},
		{
			HYDRADB_API_KEY: "env-key",
			HYDRADB_DATABASE: "env-db",
			HYDRADB_GRAPH_DATABASE: "env-graph",
		},
	);
	assert.ok(result.ok);
	assert.equal(result.credentials.graph.database, "env-graph");
});

test("an unauthenticated request ignores client-supplied X-HydraDB-Collection and enforces env collection", () => {
	const result = resolveRequestCredentials(
		{ "x-hydradb-collection": "spoofed-col" },
		{
			HYDRADB_API_KEY: "operator-key",
			HYDRADB_DATABASE: "operator-db",
			HYDRADB_COLLECTION: "operator-col",
		},
	);
	assert.ok(result.ok);
	assert.equal(result.credentials.collection, "operator-col");
});

test("a caller-authenticated request takes its collection only from the header, never env", () => {
	const withHeader = resolveRequestCredentials(
		{
			authorization: "Bearer caller-key",
			"x-hydradb-database": "caller-db",
			"x-hydradb-collection": "caller-col",
		},
		{ HYDRADB_COLLECTION: "operator-col" },
	);
	assert.ok(withHeader.ok);
	assert.equal(withHeader.credentials.collection, "caller-col");

	// No collection header: the caller's connection omits collection rather than
	// inheriting the operator's, so the API answers from their own workspace.
	const withoutHeader = resolveRequestCredentials(
		{ authorization: "Bearer caller-key", "x-hydradb-database": "caller-db" },
		{ HYDRADB_COLLECTION: "operator-col" },
	);
	assert.ok(withoutHeader.ok);
	assert.equal(withoutHeader.credentials.collection, undefined);
});

test("an unauthenticated request ignores client-supplied X-HydraDB-Database and enforces env database", () => {
	const result = resolveRequestCredentials(
		{ "x-hydradb-database": "spoofed-db" },
		{
			HYDRADB_API_KEY: "operator-key",
			HYDRADB_DATABASE: "operator-db",
		},
	);
	assert.ok(result.ok);
	assert.equal(result.credentials.database, "operator-db");
});

test("an unauthenticated request ignores client-supplied X-HydraDB-Graph-Database and enforces env graph database", () => {
	const result = resolveRequestCredentials(
		{ "x-hydradb-graph-database": "spoofed-graph-db" },
		{
			HYDRADB_API_KEY: "operator-key",
			HYDRADB_DATABASE: "operator-db",
			HYDRADB_GRAPH_DATABASE: "operator-graph-db",
		},
	);
	assert.ok(result.ok);
	assert.equal(result.credentials.graph.database, "operator-graph-db");
});

test("an unauthenticated request ignores client-supplied X-HydraDB-Graph-Collection and enforces env graph collection", () => {
	const result = resolveRequestCredentials(
		{ "x-hydradb-graph-collection": "spoofed-graph-col" },
		{
			HYDRADB_API_KEY: "operator-key",
			HYDRADB_DATABASE: "operator-db",
			HYDRADB_GRAPH_COLLECTION: "operator-graph-col",
		},
	);
	assert.ok(result.ok);
	assert.equal(result.credentials.graph.collection, "operator-graph-col");
});

// --- trust proxy ---

test("parseTrustProxy maps env spellings to Express's setting", () => {
	assert.equal(parseTrustProxy(undefined), false);
	assert.equal(parseTrustProxy(""), false);
	assert.equal(parseTrustProxy("false"), false);
	assert.equal(parseTrustProxy("true"), true);
	assert.equal(parseTrustProxy("2"), 2);
	assert.equal(parseTrustProxy("loopback"), "loopback");
});

test("resolveHttpServerConfig defaults trustProxy off", () => {
	assert.equal(resolveHttpServerConfig({}).trustProxy, false);
	assert.equal(resolveHttpServerConfig({ TRUST_PROXY: "1" }).trustProxy, 1);
});
