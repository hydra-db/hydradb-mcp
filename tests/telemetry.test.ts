/**
 * PostHog tool-call analytics (src/telemetry.ts).
 *
 * (a) nothing is sent unless it is configured, and on stdio unless the user opts in;
 * (b) an event carries only the allowed properties, never an argument value,
 *     a result, an error message, the key, the database or the client address;
 *     hosted calls from one client share a session and its client name;
 * (c) a PostHog outage or a hanging send never slows or fails a tool call;
 * (d) on stdio, stdout stays pure JSON-RPC with telemetry on.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { HydraDBClient } from "@hydradb/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { createHttpApp } from "../src/http.js";
import { buildAllowedHosts } from "../src/http-config.js";
import { HydraDB, apiKeyId } from "../src/hydra/index.js";
import { __resetShutdown, awaitInFlight, beginShutdown, createHydraDBServer } from "../src/server.js";
import {
	type CaptureEvent,
	TELEMETRY_PROPERTIES,
	Telemetry,
	type TelemetryConfig,
	resolveTelemetryConfig,
} from "../src/telemetry.js";
import { SERVER_VERSION } from "../src/version.js";

// Values that must never reach PostHog. Each one is put where a leak could carry it.
const CANARY_QUERY = "canary-query-7f3a who owns the payroll migration";

const CANARY_DB = "canary-db-91c2";

const CANARY_KEY = "sk_live_canarykey.canarysecret55";

const CANARY_UPSTREAM = "canary-upstream-error-text-44d1";

const ALLOWED = new Set<string>(TELEMETRY_PROPERTIES);

type Sent = { url: string; headers: Headers; body: { batch: CaptureEvent[] } };

/** A fetch stand-in that records each capture request and answers 200. */
function recordingFetch(sent: Sent[]): typeof fetch {
	return async (input, init) => {
		sent.push({ url: String(input), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });

		return new Response("{}", { status: 200 });
	};
}

const config = (transport: TelemetryConfig["transport"] = "stdio"): TelemetryConfig => ({
	token: "phc_test_token",
	host: "https://ph.example.invalid",
	transport,
	appEnv: transport === "http" ? "staging" : "customer_hosted",
});

/** A server on the real SDK whose HydraDB API answers every request with `respond`. */
async function serverWith(t: TestContext, telemetry: Telemetry, respond: () => Response | Promise<Response>) {
	const fetchFn: typeof fetch = async () => respond();
	const sdk = new HydraDBClient({ token: CANARY_KEY, baseUrl: "https://offline.invalid", fetch: fetchFn, maxRetries: 0, timeoutInSeconds: 1 });
	const hydra = new HydraDB({ token: CANARY_KEY, database: CANARY_DB, collection: "docs", baseUrl: "https://offline.invalid", maxRetries: 0 }, sdk);
	const server = createHydraDBServer(hydra, undefined, { onToolCall: (call) => telemetry.captureToolCall(call) });
	const client = new Client({ name: "cursor", version: "9.9.9" });
	const [ct, st] = InMemoryTransport.createLinkedPair();

	await Promise.all([server.connect(st), client.connect(ct)]);
	t.after(async () => {
		await client.close();
		await server.close();
	});

	return client;
}

const ok = () => new Response(JSON.stringify({ success: true, data: { chunks: [] } }), { headers: { "content-type": "application/json" } });

const fails = (status: number) => () => new Response(JSON.stringify({ detail: CANARY_UPSTREAM }), { status, headers: { "content-type": "application/json" } });

/** `publicKeyId`: the hosted server may send the key id HydraDB named, never one it derived itself. */
function assertNoLeak(serialized: string, publicKeyId = false): void {
	const canaries = [CANARY_QUERY, "canary-query", CANARY_DB, CANARY_KEY, "canarysecret", CANARY_UPSTREAM];

	for (const canary of publicKeyId ? canaries : [...canaries, apiKeyId(CANARY_KEY)]) {
		assert.ok(!serialized.includes(canary), `PostHog payload leaks ${canary}`);
	}

	assert.doesNotMatch(serialized, /"key_[0-9a-f]+"/, "a key hash is never an id");
}

function assertAllowed(event: CaptureEvent, person = false): void {
	assert.deepEqual(Object.keys(event).sort(), ["distinct_id", "event", "options", "properties", "session_id", "timestamp", "uuid"]);

	for (const key of Object.keys(event.properties)) assert.ok(ALLOWED.has(key), `unexpected property ${key}`);

	assert.deepEqual(event.options, { process_person_profile: person });
}

// --- (a) configuration ---

test("telemetry is off unless configured, and stdio needs an explicit opt-in", () => {
	const key = { POSTHOG_KEY: "phc_x" };
	const oldNames = { POSTHOG_PROJECT_TOKEN: "phc_x", POSTHOG_KEY_PROD: "phc_x", POSTHOG_KEY_STAGING: "phc_x" };

	assert.equal(resolveTelemetryConfig({}, "stdio"), undefined);
	assert.equal(resolveTelemetryConfig({}, "http"), undefined);
	assert.equal(resolveTelemetryConfig(key, "stdio"), undefined, "a user's own POSTHOG_KEY never turns stdio on");
	assert.equal(resolveTelemetryConfig({ HYDRADB_TELEMETRY: "1" }, "stdio"), undefined, "no key, nothing to send to");
	assert.deepEqual(resolveTelemetryConfig({ ...key, HYDRADB_TELEMETRY: "1" }, "stdio"), { token: "phc_x", host: "https://us.i.posthog.com", transport: "stdio", appEnv: "customer_hosted" });
	assert.deepEqual(resolveTelemetryConfig(key, "http"), { token: "phc_x", host: "https://us.i.posthog.com", transport: "http", appEnv: "development" });
	assert.equal(resolveTelemetryConfig(oldNames, "http"), undefined, "the hosted server reads only POSTHOG_KEY");
	assert.equal(resolveTelemetryConfig({ ...oldNames, HYDRADB_TELEMETRY: "1" }, "stdio"), undefined, "stdio reads only POSTHOG_KEY");
	assert.equal(resolveTelemetryConfig({ POSTHOG_KEY: "phx_personal" }, "http"), undefined, "a key that is not a project key sends nothing");
	assert.equal(resolveTelemetryConfig({ ...key, HYDRADB_TELEMETRY: "0" }, "http"), undefined, "0 turns the hosted server off");
	assert.equal(resolveTelemetryConfig({ ...key, HYDRADB_TELEMETRY: "1", DO_NOT_TRACK: "1" }, "stdio"), undefined);
	assert.equal(resolveTelemetryConfig({ ...key, POSTHOG_HOST: "http://ph.example.com" }, "http"), undefined, "the key never goes over plain http");
	assert.equal(resolveTelemetryConfig({ ...key, POSTHOG_HOST: "not a url" }, "http"), undefined);
	assert.equal(resolveTelemetryConfig({ ...key, POSTHOG_HOST: "https://eu.i.posthog.com/" }, "http")?.host, "https://eu.i.posthog.com");
});

test("a server without onToolCall reports nothing and calls behave as before", async (t) => {
	let posts = 0;
	const sdk = new HydraDBClient({ token: CANARY_KEY, baseUrl: "https://offline.invalid", fetch: async () => ok(), maxRetries: 0 });
	const hydra = new HydraDB({ token: CANARY_KEY, database: CANARY_DB, collection: "docs", baseUrl: "https://offline.invalid", maxRetries: 0 }, sdk);
	const server = createHydraDBServer(hydra);
	const client = new Client({ name: "c", version: "1" });
	const [ct, st] = InMemoryTransport.createLinkedPair();
	const realFetch = globalThis.fetch;

	globalThis.fetch = async (...args) => {
		posts++;

		return realFetch(...args);
	};

	t.after(() => {
		globalThis.fetch = realFetch;
	});

	await Promise.all([server.connect(st), client.connect(ct)]);

	const result = await client.callTool({ name: "hydradb_query", arguments: { query: CANARY_QUERY } });

	assert.equal(result.isError, undefined);
	assert.equal(posts, 0);
	await client.close();
	await server.close();
});

test("APP_ENV only labels the hosted server's events; POSTHOG_KEY alone decides where they go", () => {
	const key = { POSTHOG_KEY: "phc_key" };
	const build = { NODE_ENV: "production" };
	const mcp = { ...build, HYDRADB_MCP_PUBLIC_URL: "https://mcp.hydradb.com/" };

	const cases: [string, Record<string, string>, string][] = [
		["APP_ENV production", { ...key, APP_ENV: "production" }, "production"],
		["APP_ENV is read without case or spaces", { ...key, APP_ENV: " Production " }, "production"],
		["APP_ENV staging", { ...key, ...mcp, APP_ENV: "staging" }, "staging"],
		["APP_ENV preview", { ...key, APP_ENV: "preview" }, "preview"],
		["APP_ENV development", { ...key, APP_ENV: "development" }, "development"],
		["APP_ENV customer_hosted", { ...key, ...mcp, APP_ENV: "customer_hosted" }, "customer_hosted"],
		["a production build on mcp.hydradb.com", { ...key, ...mcp }, "production"],
		["a production build on another origin is a customer's", { ...key, ...build, HYDRADB_MCP_PUBLIC_URL: "https://mcp.acme.example" }, "customer_hosted"],
		["a production build with no public URL is a customer's", { ...key, ...build }, "customer_hosted"],
		["a dev server", { ...key, HYDRADB_MCP_PUBLIC_URL: "https://mcp.hydradb.com" }, "development"],
		["an unknown APP_ENV falls back to the deployment", { ...key, ...mcp, APP_ENV: "prod" }, "production"],
	];

	for (const [label, env, appEnv] of cases) {
		const resolved = resolveTelemetryConfig(env, "http");

		assert.equal(resolved?.token, "phc_key", label);
		assert.equal(resolved?.appEnv, appEnv, label);
	}

	for (const appEnv of ["production", "staging", "customer_hosted"]) {
		assert.equal(resolveTelemetryConfig({ ...mcp, APP_ENV: appEnv }, "http"), undefined, `no POSTHOG_KEY sends nothing in ${appEnv}`);
	}
});

// --- (b) only the allowed properties ---

test("a successful call sends one $mcp_tool_call with only the allowed properties", async (t) => {
	const sent: Sent[] = [];
	const telemetry = new Telemetry(config(), recordingFetch(sent));
	const client = await serverWith(t, telemetry, ok);

	await client.callTool({ name: "hydradb_query", arguments: { query: CANARY_QUERY, database: CANARY_DB } });
	await telemetry.shutdown();

	assert.equal(sent.length, 1);
	assert.equal(sent[0].url, "https://ph.example.invalid/i/v1/analytics/events");
	assert.equal(sent[0].headers.get("authorization"), "Bearer phc_test_token");

	const [event] = sent[0].body.batch;

	assertAllowed(event);
	assert.equal(event.event, "$mcp_tool_call");
	assert.equal(event.properties.$mcp_source, "posthog_mcp_analytics");
	assert.equal(event.properties.$mcp_tool_name, "hydradb_query");
	assert.equal(event.properties.$mcp_is_error, false);
	assert.equal(event.properties.$mcp_error_type, undefined);
	assert.equal(event.properties.$mcp_client_name, "cursor");
	assert.equal(event.properties.$mcp_client_version, "9.9.9");
	assert.equal(event.properties.hydradb_transport, "stdio");
	assert.ok(Number.isInteger(event.properties.$mcp_duration_ms));
	assert.equal(event.distinct_id, event.session_id, "stdio is anonymous: the session is the id");
	assert.match(event.session_id, /^ses_[0-9a-f-]{36}$/);
	assertNoLeak(JSON.stringify(sent));
});

test("failed calls send a bounded error class, never the error text or the arguments", async (t) => {
	for (const [status, type] of [[500, "api_5xx"], [404, "api_4xx"], [403, "permission"], [429, "rate_limited"]] as const) {
		const sent: Sent[] = [];
		const telemetry = new Telemetry(config(), recordingFetch(sent));
		const client = await serverWith(t, telemetry, fails(status));

		const result = await client.callTool({ name: "hydradb_query", arguments: { query: CANARY_QUERY, database: CANARY_DB } });

		assert.equal(result.isError, true);
		await telemetry.shutdown();

		const [event] = sent[0].body.batch;

		assertAllowed(event);
		assert.equal(event.properties.$mcp_is_error, true);
		assert.equal(event.properties.$mcp_error_type, type, `status ${status}`);
		assert.equal(event.properties.$mcp_error_status, status);
		assertNoLeak(JSON.stringify(sent));
	}
});

test("an argument error thrown by a tool is classed by its error name, not its message", async (t) => {
	const sent: Sent[] = [];
	const telemetry = new Telemetry(config(), recordingFetch(sent));
	const client = await serverWith(t, telemetry, ok);

	// Different ids and source_ids is refused by the tool itself, with the values in the message.
	const result = await client.callTool({ name: "hydradb_list", arguments: { kind: "knowledge", ids: [CANARY_QUERY], source_ids: [CANARY_DB] } });

	assert.equal(result.isError, true);
	await telemetry.shutdown();

	const [event] = sent[0].body.batch;

	assertAllowed(event);
	assert.equal(event.properties.$mcp_error_type, "Error");
	assertNoLeak(JSON.stringify(sent));
});

const OTHER_KEY = "sk_live_otherkey.othersecret77";

const REQUEST_ID = "5b2f1c3e-8d4a-4f6b-9a1e-2c7d8e9f0a1b";

/** What the HydraDB stand-in answers: a success, a v2 error envelope, or a bare error body. */
type ApiBody =
	| { success: true; data: { chunks: [] } }
	| { error: { code: string; message: string }; meta?: { request_id: string } }
	| { detail: string }
	| { providers: { provider: string; category: string; supported: boolean }[] };

/** A JSON-RPC request as a client sends it. */
type RpcRequest = { jsonrpc: "2.0"; id: number; method: string; params: Record<string, string | Record<string, string | string[]>> };

/**
 * The hosted entry point on a free port, in front of a HydraDB stand-in that
 * answers like the real API: `answer`'s status and body, a request id, and on
 * MCP requests it does not refuse with 401, the caller's account. CANARY_KEY
 * has a user; OTHER_KEY has none. `post` sends one JSON-RPC body with the
 * given extra headers and key.
 */
async function hostedWith(
	t: TestContext,
	telemetry: Telemetry,
	answer: () => { status: number; body: ApiBody } = () => ({ status: 200, body: { success: true, data: { chunks: [] } } }),
) {
	const apiRequests: http.IncomingHttpHeaders[] = [];
	const api = http.createServer((req, res) => {
		req.resume();
		apiRequests.push(req.headers);

		const canary = req.headers.authorization === `Bearer ${CANARY_KEY}`;
		const headers: http.OutgoingHttpHeaders = { "content-type": "application/json", "X-Request-ID": REQUEST_ID };
		const { status, body } = answer();

		// A rejected key has no account to name.
		if (req.headers["x-hydradb-source"] === "mcp" && status !== 401) {
			headers["X-HydraDB-Workspace-Id"] = canary ? "ws_canary1" : "ws_other22";
			headers["X-HydraDB-Api-Key-Id"] = apiKeyId(canary ? CANARY_KEY : OTHER_KEY);
			headers["X-HydraDB-Internal"] = canary ? "false" : "true";

			if (canary) headers["X-HydraDB-User-Id"] = "user-7a1";
		}

		res.writeHead(status, headers).end(JSON.stringify(body));
	});

	await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));

	const saved = { ...process.env };

	// SAFETY: the stand-in listens on a TCP port, so address() is an AddressInfo.
	process.env.HYDRADB_BASE_URL = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
	process.env.HYDRADB_MAX_RETRIES = "0";
	delete process.env.HYDRADB_API_KEY;
	delete process.env.HYDRADB_DATABASE;

	const hosts = buildAllowedHosts(0, []);
	const app = createHttpApp({ port: 0, bindAddress: "127.0.0.1", allowedOrigins: [], allowedHosts: hosts, trustProxy: false }, telemetry);

	const mcp = await new Promise<http.Server>((resolve) => {
		const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
	});

	// SAFETY: the server listens on a TCP port, so address() is an AddressInfo.
	const port = (mcp.address() as AddressInfo).port;

	hosts.add(`127.0.0.1:${port}`);
	t.after(() => {
		process.env = saved;
		mcp.close();
		api.closeAllConnections();
		api.close();
	});

	const post = async (body: RpcRequest, headers: Record<string, string> = {}, key = CANARY_KEY) => {
		const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${key}`,
				"X-HydraDB-Database": CANARY_DB,
				"X-HydraDB-Collection": "docs",
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				...headers,
			},
			body: JSON.stringify(body),
		});

		await response.text();

		return response.status;
	};

	return { post, apiRequests };
}

const queryCall = (id: number): RpcRequest => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "hydradb_query", arguments: { query: CANARY_QUERY } } });

const initialize = (id: number, name: string, version: string): RpcRequest => ({
	jsonrpc: "2.0",
	id,
	method: "initialize",
	params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name, version } },
});

/** Claude Code's request headers, with the key in every header a client controls. */
const claudeCode = (key: string) => ({ "User-Agent": `claude-code/2.1.0 ${key}`, "X-Anthropic-Client": key, "MCP-Protocol-Version": "2025-06-18" });

test("a hosted tool call is attributed to the key's account and the PostHog request carries no credential", async (t) => {
	const sent: Sent[] = [];
	const telemetry = new Telemetry(config("http"), recordingFetch(sent));
	const { post, apiRequests } = await hostedWith(t, telemetry);

	const listBoth: RpcRequest = {
		jsonrpc: "2.0",
		id: 2,
		method: "tools/call",
		params: { name: "hydradb_list", arguments: { kind: "knowledge", ids: [CANARY_QUERY], source_ids: [CANARY_DB] } },
	};

	assert.equal(await post(queryCall(1), claudeCode(CANARY_KEY)), 200);
	// Refused by the tool before any API request: only the cached account can attribute it.
	assert.equal(await post(listBoth, claudeCode(CANARY_KEY)), 200);
	assert.equal(await post(queryCall(3), claudeCode(OTHER_KEY), OTHER_KEY), 200);
	await telemetry.shutdown();

	assert.ok(apiRequests.length > 0);

	for (const headers of apiRequests) assert.equal(headers["x-hydradb-client"], `hydradb-mcp/${SERVER_VERSION}`);

	const serialized = JSON.stringify(sent.map(({ url, headers, body }) => ({ url, headers: Object.fromEntries(headers), body })));
	const [answered, refused, other] = sent.flatMap((request) => request.body.batch);

	assert.equal(sent[0].headers.get("authorization"), "Bearer phc_test_token", "PostHog sees only its project key");

	assertAllowed(answered, true);
	assert.equal(answered.distinct_id, "user-7a1");
	assert.deepEqual(
		{ ...answered.properties, $mcp_duration_ms: 0 },
		{
			$mcp_source: "posthog_mcp_analytics",
			$session_id: answered.session_id,
			$mcp_server_name: "hydradb-mcp",
			$mcp_server_version: SERVER_VERSION,
			$mcp_tool_name: "hydradb_query",
			$mcp_resource_name: "hydradb_query",
			$mcp_is_error: false,
			$mcp_duration_ms: 0,
			$mcp_client_name: "claude-code",
			$mcp_protocol_version: "2025-06-18",
			$lib: "hydradb-mcp",
			$lib_version: SERVER_VERSION,
			$geoip_disable: true,
			hydradb_transport: "http",
			app_env: "staging",
			mcp_session_id: answered.session_id,
			request_id: REQUEST_ID,
			workspace_id: "ws_canary1",
			user_id: "user-7a1",
			api_key_id: apiKeyId(CANARY_KEY),
			is_internal: false,
			$groups: { workspace: "ws_canary1" },
		},
	);

	assertAllowed(refused, true);
	assert.equal(refused.properties.$mcp_error_type, "Error");
	assert.equal(refused.distinct_id, "user-7a1");
	assert.equal(refused.properties.workspace_id, "ws_canary1");
	assert.equal(refused.properties.workspace_unknown_reason, undefined, "the remembered account names it");
	assert.equal(refused.properties.request_id, undefined, "no API request, no request id");
	assert.equal(refused.properties.mcp_session_id, answered.properties.mcp_session_id, "one client connection's calls share a session");

	assertAllowed(other);
	assert.equal(other.distinct_id, "ws_other22", "a key with no user counts for its workspace");
	assert.equal(other.properties.user_id, undefined);
	assert.equal(other.properties.is_internal, true);
	assert.deepEqual(other.properties.$groups, { workspace: "ws_other22" });
	assert.notEqual(other.properties.mcp_session_id, answered.properties.mcp_session_id);

	assertNoLeak(serialized, true);
	assert.ok(!serialized.includes("othersecret"), "PostHog payload leaks the second key");

	for (const credential of [CANARY_KEY, OTHER_KEY]) {
		const hash = createHash("sha256").update(`hydradb-mcp:${credential}`).digest("hex");

		assert.ok(!serialized.includes(hash.slice(0, 16)), "the caller hash stays in the process");
	}
});

test("a hosted hydradb_connector_connect call is attributed to the key's account", async (t) => {
	const sent: Sent[] = [];
	const telemetry = new Telemetry(config("http"), recordingFetch(sent));
	const catalog = { providers: [{ provider: "slack", category: "Communication", supported: true }] };
	const { post, apiRequests } = await hostedWith(t, telemetry, () => ({ status: 200, body: catalog }));

	const connectCall: RpcRequest = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hydradb_connector_connect", arguments: { provider: "slack" } } };

	// The key's first call: no earlier answer has named its account, so connect's own request must.
	assert.equal(await post(connectCall, claudeCode(CANARY_KEY)), 200);
	await telemetry.shutdown();

	assert.equal(apiRequests.length, 1, "connect reads the provider catalog once");

	const [event] = sent.flatMap((request) => request.body.batch);

	assertAllowed(event, true);
	assert.equal(event.properties.$mcp_tool_name, "hydradb_connector_connect");
	assert.equal(event.properties.$mcp_is_error, false);
	assert.equal(event.distinct_id, "user-7a1");
	assert.equal(event.properties.workspace_id, "ws_canary1");
	assert.equal(event.properties.user_id, "user-7a1");
	assert.equal(event.properties.api_key_id, apiKeyId(CANARY_KEY));
	assert.equal(event.properties.request_id, REQUEST_ID);
	assert.deepEqual(event.properties.$groups, { workspace: "ws_canary1" });
	assertNoLeak(JSON.stringify(sent), true);
});

test("a hosted call with no account says why: a rejected key, or no answer and nothing remembered", async (t) => {
	const sent: Sent[] = [];
	const telemetry = new Telemetry(config("http"), recordingFetch(sent));
	let rejected = false;

	const { post } = await hostedWith(t, telemetry, () =>
		rejected
			? { status: 401, body: { error: { code: "UNAUTHORIZED", message: CANARY_UPSTREAM } } }
			: { status: 200, body: { success: true, data: { chunks: [] } } },
	);

	// OTHER_KEY's first call is refused before any API request, so nothing names its account.
	const listBoth: RpcRequest = {
		jsonrpc: "2.0",
		id: 1,
		method: "tools/call",
		params: { name: "hydradb_list", arguments: { kind: "knowledge", ids: [CANARY_QUERY], source_ids: [CANARY_DB] } },
	};

	assert.equal(await post(listBoth, claudeCode(OTHER_KEY), OTHER_KEY), 200);
	rejected = true;
	assert.equal(await post(queryCall(2), claudeCode(CANARY_KEY)), 200);
	await telemetry.shutdown();

	const [refused, unauthorized] = sent.flatMap((request) => request.body.batch);

	for (const event of [refused, unauthorized]) {
		assertAllowed(event);
		assert.equal(event.properties.workspace_id, undefined);
		assert.equal(event.properties.is_internal, undefined);
		assert.equal(event.distinct_id, event.session_id, "an unattributed call counts for its session");
	}

	assert.equal(refused.properties.workspace_unknown_reason, "no_answer");
	assert.equal(refused.properties.request_id, undefined);
	assert.equal(unauthorized.properties.workspace_unknown_reason, "key_rejected");
	assert.equal(unauthorized.properties.$mcp_error_status, 401);
	assert.equal(unauthorized.properties.hydradb_error_code, "UNAUTHORIZED");
	assertNoLeak(JSON.stringify(sent), true);
});

test("an answer that names no account is told apart from no answer", () => {
	const telemetry = new Telemetry(config(), () => new Promise<Response>(() => {}));
	const call = { tool: "hydradb_query", startedAt: Date.now(), durationMs: 1 };

	telemetry.captureToolCall({ ...call, answered: true, requestId: REQUEST_ID });
	telemetry.captureToolCall({ ...call, answered: true, errorType: "api_4xx", errorStatus: 404 });
	telemetry.captureToolCall({ ...call, answered: true, account: { workspaceId: "ws_canary1", isInternal: false } });

	const [unnamed, unnamedFailure, named] = telemetry.pending();

	assert.equal(unnamed.properties.workspace_unknown_reason, "no_account_headers");
	assert.equal(unnamedFailure.properties.workspace_unknown_reason, "no_account_headers");
	assert.equal(named.properties.workspace_unknown_reason, undefined);
	assert.equal(named.properties.workspace_id, "ws_canary1");
});

test("event properties pass the shared sanitizer", () => {
	const telemetry = new Telemetry(config("http"), () => new Promise<Response>(() => {}));

	telemetry.captureToolCall({ tool: "hydradb_query", startedAt: Date.now(), durationMs: 1, requestId: "https://api.example/x?token=secret#frag" }, CANARY_KEY);

	const [event] = telemetry.pending();

	assert.equal(event.properties.request_id, "https://api.example/x");
	void telemetry.shutdown(1);
});

test("hosted calls from one client share a session and carry the client name its initialize sent (OSS-126)", async (t) => {
	const sent: Sent[] = [];
	const telemetry = new Telemetry(config("http"), recordingFetch(sent));
	const { post } = await hostedWith(t, telemetry);
	const cursor = { "User-Agent": "cursor/1.0" };
	const code = { "User-Agent": "claude-code/2.1.0" };

	assert.equal(await post(initialize(1, "Cursor", "1.0.3"), cursor), 200);
	assert.equal(await post(initialize(1, "claude-code", "2.1.0"), code), 200);

	for (let id = 2; id <= 4; id++) assert.equal(await post(queryCall(id), cursor), 200);

	assert.equal(await post(queryCall(5), code), 200);
	// The same client, but its own MCP session: a separate analytics session.
	assert.equal(await post(queryCall(6), { ...cursor, "Mcp-Session-Id": "client-chosen-session" }), 200);
	await telemetry.shutdown();

	const events = sent.flatMap((s) => s.body.batch);

	assert.equal(events.length, 5, "initialize is not a tool call");

	for (const event of events) assertAllowed(event, true);

	const [a, b, c, other, separate] = events;

	assert.equal(a.session_id, b.session_id);
	assert.equal(b.session_id, c.session_id);
	assert.equal(a.properties.$session_id, a.session_id);
	assert.notEqual(other.session_id, a.session_id, "another client on the same key is another session");
	assert.notEqual(separate.session_id, a.session_id);

	// A known client is reported by its family name, in lower case.
	for (const event of [a, b, c]) {
		assert.equal(event.properties.$mcp_client_name, "cursor");
		assert.equal(event.properties.$mcp_client_version, "1.0.3");
	}

	assert.equal(other.properties.$mcp_client_name, "claude-code");
	// Only `initialize` gives a version: a connection that never sent one has none, whatever its User-Agent names.
	assert.equal(separate.properties.$mcp_client_version, undefined, "a connection that never initialized has no version to report");

	const serialized = JSON.stringify(sent);

	assertNoLeak(serialized, true);
	assert.ok(!serialized.includes("127.0.0.1"), "the client address never leaves the process");
	assert.ok(!serialized.includes("client-chosen-session"), "the client's own session id never leaves the process");
});

test("a failed hosted call carries HydraDB's error code, never its message (OSS-126)", async (t) => {
	const sent: Sent[] = [];
	const telemetry = new Telemetry(config("http"), recordingFetch(sent));
	let body: ApiBody = { error: { code: "DATABASE_NOT_FOUND", message: CANARY_UPSTREAM }, meta: { request_id: "req_canary" } };
	const { post } = await hostedWith(t, telemetry, () => ({ status: 404, body }));

	assert.equal(await post(queryCall(1)), 200);

	// Not a code: free text in the code slot, and a body with no envelope.
	body = { error: { code: CANARY_UPSTREAM, message: "x" } };
	assert.equal(await post(queryCall(2)), 200);
	body = { detail: CANARY_UPSTREAM };
	assert.equal(await post(queryCall(3)), 200);
	await telemetry.shutdown();

	const [coded, freeText, bare] = sent.flatMap((s) => s.body.batch);

	for (const event of [coded, freeText, bare]) {
		assertAllowed(event, true);
		assert.equal(event.properties.$mcp_error_type, "api_4xx");
		assert.equal(event.properties.$mcp_error_status, 404);
	}

	assert.equal(coded.properties.hydradb_error_code, "DATABASE_NOT_FOUND");
	assert.equal(freeText.properties.hydradb_error_code, undefined);
	assert.equal(bare.properties.hydradb_error_code, undefined);

	const serialized = JSON.stringify(sent);

	assertNoLeak(serialized, true);
	assert.ok(!serialized.includes("req_canary"));
});

test("two hosted replicas pick the same session id for one client, and it rotates after 30 idle minutes", () => {
	const t0 = Date.UTC(2026, 0, 1, 10, 5);
	const replicaA = new Telemetry(config("http"), () => new Promise<Response>(() => {}));
	const replicaB = new Telemetry(config("http"), () => new Promise<Response>(() => {}));

	replicaA.captureToolCall({ tool: "a", startedAt: t0, durationMs: 1_000 }, CANARY_KEY, "conn-1");
	replicaB.captureToolCall({ tool: "b", startedAt: t0 + 60_000, durationMs: 10 }, CANARY_KEY, "conn-1");
	// Past the 30-minute window it started in, but not idle: the session goes on.
	replicaA.captureToolCall({ tool: "c", startedAt: t0 + 29 * 60_000, durationMs: 10 }, CANARY_KEY, "conn-1");
	replicaA.captureToolCall({ tool: "d", startedAt: t0 + 50 * 60_000, durationMs: 10 }, CANARY_KEY, "conn-1");
	// 30 idle minutes: a new session.
	replicaA.captureToolCall({ tool: "e", startedAt: t0 + 81 * 60_000, durationMs: 10 }, CANARY_KEY, "conn-1");
	replicaA.captureToolCall({ tool: "f", startedAt: t0, durationMs: 10 }, CANARY_KEY, "conn-2");

	const [a, c, d, e, f] = replicaA.pending();
	const [b] = replicaB.pending();

	assert.equal(a.session_id, b.session_id, "replicas agree without shared state");
	assert.equal(a.session_id, c.session_id);
	assert.equal(a.session_id, d.session_id);
	assert.notEqual(d.session_id, e.session_id);
	assert.notEqual(a.session_id, f.session_id);
	assert.match(a.session_id, /^ses_[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

	// A call with no connection is still its own session, as before.
	replicaA.captureToolCall({ tool: "g", startedAt: t0, durationMs: 10 }, CANARY_KEY);
	replicaA.captureToolCall({ tool: "h", startedAt: t0, durationMs: 10 }, CANARY_KEY);

	const [, , , , , g, h] = replicaA.pending();

	assert.notEqual(g.session_id, h.session_id);
	void replicaA.shutdown(1);
	void replicaB.shutdown(1);
});

test("the hosted server remembers a bounded number of client connections", () => {
	const telemetry = new Telemetry(config("http"), () => new Promise<Response>(() => {}));
	const t0 = Date.UTC(2026, 0, 1);

	telemetry.rememberClient("first", { name: "cursor", version: "1.0.0" }, t0);

	for (let i = 0; i < 10_050; i++) telemetry.rememberClient(`conn-${i}`, { name: "windsurf" }, t0 + 1);

	telemetry.captureToolCall({ tool: "a", startedAt: t0 + 2, durationMs: 1 }, CANARY_KEY, "first");
	assert.equal(telemetry.pending()[0].properties.$mcp_client_name, undefined, "the least recent connection was dropped");

	telemetry.rememberClient("stale", { name: "cursor" }, t0);
	telemetry.captureToolCall({ tool: "b", startedAt: t0 + 25 * 60 * 60_000, durationMs: 1 }, CANARY_KEY, "stale");
	assert.equal(telemetry.pending()[1].properties.$mcp_client_name, undefined, "a connection unseen for a day is forgotten");
	void telemetry.shutdown(1);
});

// --- (c) an outage never touches a tool call ---

test("a PostHog that never answers, or throws, does not delay or fail tool calls", async (t) => {
	for (const broken of [
		(() => new Promise<Response>(() => {})) satisfies typeof fetch,
		(async () => {
			throw new TypeError("fetch failed");
		}) satisfies typeof fetch,
		(() => {
			throw new Error("synchronous throw");
		}) satisfies typeof fetch,
	]) {
		let attempts = 0;

		const telemetry = new Telemetry(config(), (...args) => {
			attempts++;

			return broken(...args);
		});

		const client = await serverWith(t, telemetry, ok);
		const started = performance.now();

		// More than one batch's worth, so sends start while calls are still running.
		for (let i = 0; i < 45; i++) {
			const result = await client.callTool({ name: "hydradb_query", arguments: { query: "q" } });

			assert.equal(result.isError, undefined);
		}

		assert.ok(performance.now() - started < 5_000, "45 calls must not wait on PostHog");
		assert.ok(attempts > 0, "a send was attempted");

		const stopping = performance.now();

		await telemetry.shutdown(200);
		assert.ok(performance.now() - stopping < 1_000, "shutdown gives up on a hanging PostHog");
	}
});

test("the queue is bounded: a dead PostHog cannot grow memory without limit", () => {
	const telemetry = new Telemetry(config(), () => new Promise<Response>(() => {}));

	for (let i = 0; i < 5_000; i++) telemetry.captureToolCall({ tool: "hydradb_query", startedAt: Date.now(), durationMs: 1 });

	assert.ok(telemetry.pending().length <= 1_000);
	void telemetry.shutdown(1);
});

test("stdio sessions rotate after 30 idle minutes", () => {
	const telemetry = new Telemetry(config(), () => new Promise<Response>(() => {}));
	const t0 = Date.UTC(2026, 0, 1);

	telemetry.captureToolCall({ tool: "a", startedAt: t0, durationMs: 1_000 });
	telemetry.captureToolCall({ tool: "b", startedAt: t0 + 29 * 60_000, durationMs: 10 });
	telemetry.captureToolCall({ tool: "c", startedAt: t0 + 60 * 60_000, durationMs: 10 });

	const [a, b, c] = telemetry.pending();

	assert.equal(a.session_id, b.session_id);
	assert.notEqual(b.session_id, c.session_id);
	void telemetry.shutdown(1);
});

// --- (a) and (d) through the real stdio entry point ---

const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));

let posthog: http.Server;

let hydraApi: http.Server;

let captured: string[] = [];

before(async () => {
	posthog = http.createServer((req, res) => {
		let body = "";

		req.setEncoding("utf8").on("data", (chunk: string) => {
			body += chunk;
		});
		req.on("end", () => {
			captured.push(body);
			res.writeHead(200, { "content-type": "application/json" }).end("{}");
		});
	});
	hydraApi = http.createServer((req, res) => {
		req.resume();
		res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ detail: CANARY_UPSTREAM }));
	});
	await new Promise<void>((resolve) => posthog.listen(0, "127.0.0.1", resolve));
	await new Promise<void>((resolve) => hydraApi.listen(0, "127.0.0.1", resolve));
});

after(() => {
	posthog?.close();
	hydraApi?.close();
});

type JsonRpcMessage = {
	jsonrpc: "2.0";
	id?: number;
	method: string;
	params?: {
		protocolVersion?: string;
		capabilities?: Record<string, never>;
		clientInfo?: { name: string; version: string };
		name?: string;
		arguments?: { query: string };
	};
};

/** Run the stdio server, make one tool call, close stdin, and return its stdout. */
async function stdioSession(env: Record<string, string>): Promise<string> {
	// SAFETY: both stand-ins listen on TCP ports, so address() is an AddressInfo.
	const port = (server: http.Server) => (server.address() as AddressInfo).port;

	const child = spawn(process.execPath, ["--no-deprecation", "--import", "tsx", entry], {
		stdio: ["pipe", "pipe", "pipe"],
		env: {
			PATH: process.env.PATH ?? "",
			HYDRADB_API_KEY: CANARY_KEY,
			HYDRADB_DATABASE: CANARY_DB,
			HYDRADB_COLLECTION: "docs",
			HYDRADB_MAX_RETRIES: "0",
			HYDRADB_LOG_LEVEL: "DEBUG",
			HYDRADB_BASE_URL: `http://127.0.0.1:${port(hydraApi)}`,
			POSTHOG_KEY: "phc_test_token",
			POSTHOG_HOST: `http://127.0.0.1:${port(posthog)}`,
			...env,
		},
	});

	let stdout = "";

	child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
		stdout += chunk;
	});
	child.stderr.resume();

	const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));
	const send = (message: JsonRpcMessage) => child.stdin.write(`${JSON.stringify(message)}\n`);

	send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "codex", version: "1.2.3" } } });
	send({ jsonrpc: "2.0", method: "notifications/initialized" });
	send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "hydradb_query", arguments: { query: CANARY_QUERY } } });

	const deadline = Date.now() + 20_000;

	while (!stdout.includes('"id":2')) {
		if (Date.now() > deadline) throw new Error("no tools/call answer");
		await new Promise((resolve) => setTimeout(resolve, 50));
	}

	// The host closing the pipe ends the session; queued events go out before exit.
	child.stdin.end();
	assert.equal(await exited, 0);

	return stdout;
}

function assertPureJsonRpc(stdout: string): void {
	for (const line of stdout.split("\n").filter((l) => l.length > 0)) {
		const message = JSON.parse(line);

		assert.equal(message.jsonrpc, "2.0", `stdout line is not JSON-RPC: ${line}`);
	}
}

test("stdio with POSTHOG_KEY but no opt-in sends nothing", async () => {
	captured = [];

	const stdout = await stdioSession({});

	assertPureJsonRpc(stdout);
	assert.equal(captured.length, 0);
});

test("stdio with HYDRADB_TELEMETRY=1 sends the event on exit and stdout stays pure JSON-RPC", async () => {
	captured = [];

	const stdout = await stdioSession({ HYDRADB_TELEMETRY: "1" });

	assertPureJsonRpc(stdout);
	assert.equal(captured.length, 1);

	// SAFETY: the stand-in PostHog stored the body our capture client wrote, a { batch } object.
	const [event] = (JSON.parse(captured[0]) as { batch: CaptureEvent[] }).batch;

	assertAllowed(event);
	assert.equal(event.properties.$mcp_tool_name, "hydradb_query");
	assert.equal(event.properties.$mcp_error_type, "api_5xx");
	assert.equal(event.properties.$mcp_client_name, "codex");
	assertNoLeak(captured[0]);
});

test("shutdown sends a full queue, not only the first batches", async () => {
	const sent: Sent[] = [];
	const telemetry = new Telemetry(config(), recordingFetch(sent));

	for (let i = 0; i < 1_000; i++) telemetry.captureToolCall({ tool: "hydradb_query", startedAt: Date.now(), durationMs: 1 });

	await telemetry.shutdown();

	assert.equal(sent.reduce((total, request) => total + request.body.batch.length, 0), 1_000);
	assert.equal(telemetry.pending().length, 0);
});

test("a shutdown that waits for in-flight calls also waits for their events", async (t) => {
	const telemetry = new Telemetry(config(), () => new Promise<Response>(() => {}));
	let answer: (response: Response) => void = () => {};

	const upstream = new Promise<Response>((resolve) => {
		answer = resolve;
	});

	const client = await serverWith(t, telemetry, () => upstream);
	const call = client.callTool({ name: "hydradb_query", arguments: { query: "q" } });

	// Let the call start, then wait for it the way the HTTP and stdio shutdowns do.
	await new Promise((resolve) => setTimeout(resolve, 50));

	const drained = awaitInFlight().then(() => telemetry.pending().length);

	answer(ok());
	assert.equal(await drained, 1, "the event is queued before in-flight work counts as done");
	await call;
	void telemetry.shutdown(1);
});

test("a call refused during shutdown is still reported, once", async (t) => {
	const telemetry = new Telemetry(config(), () => new Promise<Response>(() => {}));
	const client = await serverWith(t, telemetry, ok);

	beginShutdown();
	t.after(__resetShutdown);

	const result = await client.callTool({ name: "hydradb_query", arguments: { query: "q" } });

	assert.equal(result.isError, true);
	assert.equal(telemetry.pending().length, 1);
	assert.equal(telemetry.pending()[0].properties.$mcp_error_type, "shutting_down");
	void telemetry.shutdown(1);
});
