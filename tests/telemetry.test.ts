/**
 * PostHog tool-call analytics (src/telemetry.ts).
 *
 * (a) nothing is sent unless it is configured, and on stdio unless the user opts in;
 * (b) an event carries only the allowed properties, never an argument value,
 *     a result, an error message, the key or the database;
 * (c) a PostHog outage or a hanging send never slows or fails a tool call;
 * (d) on stdio, stdout stays pure JSON-RPC with telemetry on.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
	keyHash,
	resolveTelemetryConfig,
} from "../src/telemetry.js";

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

function assertNoLeak(serialized: string): void {
	for (const canary of [CANARY_QUERY, "canary-query", CANARY_DB, CANARY_KEY, apiKeyId(CANARY_KEY), "canarysecret", CANARY_UPSTREAM]) {
		assert.ok(!serialized.includes(canary), `PostHog payload leaks ${canary}`);
	}
}

function assertAllowed(event: CaptureEvent): void {
	assert.deepEqual(Object.keys(event).sort(), ["distinct_id", "event", "options", "properties", "session_id", "timestamp", "uuid"]);

	for (const key of Object.keys(event.properties)) assert.ok(ALLOWED.has(key), `unexpected property ${key}`);

	assert.deepEqual(event.options, { process_person_profile: false });
}

// --- (a) configuration ---

test("telemetry is off unless configured, and stdio needs an explicit opt-in", () => {
	const token = { POSTHOG_PROJECT_TOKEN: "phc_x", POSTHOG_KEY_STAGING: "phc_stage" };

	assert.equal(resolveTelemetryConfig({}, "stdio"), undefined);
	assert.equal(resolveTelemetryConfig({}, "http"), undefined);
	assert.equal(resolveTelemetryConfig(token, "stdio"), undefined, "a token alone never turns stdio on");
	assert.equal(resolveTelemetryConfig({ HYDRADB_TELEMETRY: "1" }, "stdio"), undefined, "no token, nothing to send to");
	assert.deepEqual(resolveTelemetryConfig({ ...token, HYDRADB_TELEMETRY: "1" }, "stdio"), { token: "phc_x", host: "https://us.i.posthog.com", transport: "stdio", appEnv: "customer_hosted" });
	assert.deepEqual(resolveTelemetryConfig(token, "http"), { token: "phc_stage", host: "https://us.i.posthog.com", transport: "http", appEnv: "staging" });
	assert.equal(resolveTelemetryConfig({ ...token, HYDRADB_TELEMETRY: "0" }, "http"), undefined, "0 turns the hosted server off");
	assert.equal(resolveTelemetryConfig({ ...token, HYDRADB_TELEMETRY: "1", DO_NOT_TRACK: "1" }, "stdio"), undefined);
	assert.equal(resolveTelemetryConfig({ ...token, POSTHOG_HOST: "http://ph.example.com" }, "http"), undefined, "the token never goes over plain http");
	assert.equal(resolveTelemetryConfig({ ...token, POSTHOG_HOST: "not a url" }, "http"), undefined);
	assert.equal(resolveTelemetryConfig({ ...token, POSTHOG_HOST: "https://eu.i.posthog.com/" }, "http")?.host, "https://eu.i.posthog.com");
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

test("hosted analytics require the production deployment and production issuer to use the production key", () => {
	const env = {
		APP_ENV: "production", NODE_ENV: "production",
		POSTHOG_KEY_PROD: "phc_prod", POSTHOG_KEY_STAGING: "phc_stage",
		HYDRADB_OAUTH_ISSUER: "https://dashboard.hydradb.com",
	};

	assert.equal(resolveTelemetryConfig(env, "http")?.token, "phc_prod");
	assert.equal(resolveTelemetryConfig({ ...env, APP_ENV: "preview" }, "http")?.token, "phc_stage");
	assert.equal(resolveTelemetryConfig({ ...env, HYDRADB_OAUTH_ISSUER: "https://preview.example.test" }, "http")?.token, "phc_stage");
	assert.equal(resolveTelemetryConfig({ ...env, POSTHOG_KEY_STAGING: "phc_prod", APP_ENV: "staging" }, "http"), undefined);
	assert.equal(resolveTelemetryConfig({ POSTHOG_PROJECT_TOKEN: "phc_prod" }, "http"), undefined);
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

test("the hosted server sends the key hash and recognized client family without raw headers", async (t) => {
	const sent: Sent[] = [];
	const telemetry = new Telemetry(config("http"), recordingFetch(sent));

	const api = http.createServer((req, res) => {
		req.resume();
		res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ success: true, data: { chunks: [] } }));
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

	const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${CANARY_KEY}`,
			"X-HydraDB-Database": CANARY_DB,
			"X-HydraDB-Collection": "docs",
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			"User-Agent": `claude-code/2.1.0 ${CANARY_KEY}`,
			"X-Anthropic-Client": CANARY_KEY,
			"MCP-Protocol-Version": "2025-06-18",
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hydradb_query", arguments: { query: CANARY_QUERY } } }),
	});

	assert.equal(response.status, 200);
	await response.text();
	await telemetry.shutdown();

	const [event] = sent[0].body.batch;

	assertAllowed(event);
	assert.equal(event.distinct_id, keyHash(CANARY_KEY));
	assert.notEqual(event.distinct_id, keyHash(apiKeyId(CANARY_KEY)), "a public id alone must not identify the caller");
	assert.match(event.distinct_id, /^key_[0-9a-f]{32}$/);
	assert.equal(event.properties.$mcp_client_name, "claude-code");
	assert.equal(event.properties.$mcp_client_user_agent, undefined);
	assert.equal(event.properties.$mcp_protocol_version, "2025-06-18");
	assert.equal(event.properties.hydradb_transport, "http");
	assert.equal(event.properties.app_env, "staging");
	assertNoLeak(JSON.stringify(sent));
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
			POSTHOG_PROJECT_TOKEN: "phc_test_token",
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

test("stdio with a token but no opt-in sends nothing", async () => {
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
