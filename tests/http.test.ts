import assert from "node:assert/strict";
import http from "node:http";
import { type AddressInfo, connect } from "node:net";
import { after, before, test } from "node:test";

import { createHttpApp } from "../src/http.js";
import { buildAllowedHosts } from "../src/http-config.js";

/**
 * The app under test binds an ephemeral port. Every case here exercises a path
 * that returns BEFORE a HydraDB client is built — Host/Origin/auth gating and
 * the health probe — so nothing reaches the network. The one thing a valid
 * `/mcp` call would do next (construct a HydraDB and talk to it) is covered by
 * the unit tests around credential resolution instead.
 */
let server: http.Server;
let port: number;

// The ephemeral port is not known until the socket binds, so the Host allowlist
// is built empty-of-port and the real loopback authority is added afterwards.
// The middleware holds the same Set by reference, so the late add takes effect.
const allowedHosts = buildAllowedHosts(0, ["mcp.hydradb.com"]);

before(async () => {
	// The default tools/list counts the org's connectors through the real API; a unit test must not.
	process.env.HYDRADB_MCP_CONNECTOR_TOOLS = "1";
	const app = createHttpApp({
		port: 0,
		bindAddress: "127.0.0.1",
		allowedOrigins: ["https://app.hydradb.com"],
		allowedHosts,
		trustProxy: false,
	});
	await new Promise<void>((resolve) => {
		server = app.listen(0, "127.0.0.1", resolve);
	});
	port = (server.address() as AddressInfo).port;
	allowedHosts.add(`127.0.0.1:${port}`);
});

after(() => {
	server?.close();
});

interface Res {
	status: number;
	headers: http.IncomingHttpHeaders;
	body: string;
}

/** A raw request, so `Host` and `Origin` can be set (fetch forbids `Host`). */
function request(
	method: string,
	path: string,
	headers: Record<string, string> = {},
	body?: string,
): Promise<Res> {
	return new Promise((resolve, reject) => {
		const req = http.request(
			{ host: "127.0.0.1", port, method, path, headers },
			(res) => {
				let data = "";
				res.on("data", (chunk) => {
					data += chunk;
				});
				res.on("end", () =>
					resolve({ status: res.statusCode ?? 0, headers: res.headers, body: data }),
				);
			},
		);
		req.on("error", reject);
		if (body) req.write(body);
		req.end();
	});
}

test("GET /health returns ok on an allowed host", async () => {
	const res = await request("GET", "/health", { host: `127.0.0.1:${port}` });
	assert.equal(res.status, 200);
	assert.deepEqual(JSON.parse(res.body), { status: "ok", service: "hydradb-mcp" });
});

test("a disallowed Host header is refused with 421", async () => {
	const res = await request("GET", "/health", { host: "evil.example.com:8443" });
	assert.equal(res.status, 421);
	assert.equal(
		JSON.parse(res.body).error.message,
		'Misdirected request: Host "evil.example.com:8443" is not in this server\'s ALLOWED_HOSTS. ' +
			"If you run this server, add this host and port to ALLOWED_HOSTS.",
	);
	assert.doesNotMatch(res.body, /mcp\.hydradb\.com|127\.0\.0\.1/, "the allowlist is not listed");
});

test("a refused Host with no port is to be added as sent, not with a port", async () => {
	const res = await request("GET", "/health", { host: "evil.example.com" });
	assert.equal(res.status, 421);
	assert.equal(
		JSON.parse(res.body).error.message,
		'Misdirected request: Host "evil.example.com" is not in this server\'s ALLOWED_HOSTS. ' +
			"If you run this server, add this host to ALLOWED_HOSTS as sent, with no port.",
	);
});

test("a refused Host with an empty port is to be added with host and port", async () => {
	const res = await request("GET", "/health", { host: "evil.example.com:" });
	assert.equal(res.status, 421);
	assert.equal(
		JSON.parse(res.body).error.message,
		'Misdirected request: Host "evil.example.com:" is not in this server\'s ALLOWED_HOSTS. ' +
			"If you run this server, add this host and port to ALLOWED_HOSTS.",
	);
});

test("a long refused Host is cut at 200 characters with an ellipsis", async () => {
	const host = `${"a".repeat(250)}.example.com`;
	const res = await request("GET", "/health", { host });
	assert.equal(res.status, 421);
	const message: string = JSON.parse(res.body).error.message;
	assert.ok(message.includes(`Host "${"a".repeat(200)}…" is not`), message);
	assert.ok(!message.includes("a".repeat(201)), "cut at 200");
});

test("a request with no Host header gets a 421 with no ALLOWED_HOSTS advice", async () => {
	// HTTP/1.0 allows a request with no Host; Node's client always sends one.
	const raw = await new Promise<string>((resolve, reject) => {
		let data = "";
		const socket = connect(port, "127.0.0.1", () => socket.end("GET /health HTTP/1.0\r\n\r\n"));
		socket.setEncoding("utf8").on("data", (chunk: string) => {
			data += chunk;
		});
		socket.on("end", () => resolve(data)).on("error", reject);
	});

	assert.match(raw, /^HTTP\/1\.1 421 /);
	const body = JSON.parse(raw.slice(raw.indexOf("\r\n\r\n") + 4));
	assert.equal(body.error.message, "Misdirected request: the request has no Host header.");
});

test("a C1 control byte in a refused Host is escaped in the log line and the 421", async (t) => {
	const lines: string[] = [];
	t.mock.method(console, "error", (line: string) => {
		lines.push(line);
	});

	// Byte 0x9B decodes (latin1) to U+009B, the 8-bit CSI. Node's client will
	// not send it, so the request goes over a raw socket.
	const raw = await new Promise<string>((resolve, reject) => {
		let data = "";

		const socket = connect(port, "127.0.0.1", () => {
			socket.end(Buffer.concat([
				Buffer.from("GET /health HTTP/1.1\r\nHost: c1"),
				Buffer.from([0x9b]),
				Buffer.from("31mx.example\r\nConnection: close\r\n\r\n"),
			]));
		});

		socket.setEncoding("utf8").on("data", (chunk: string) => {
			data += chunk;
		});
		socket.on("end", () => resolve(data)).on("error", reject);
	});

	assert.match(raw, /^HTTP\/1\.1 421 /);
	assert.deepEqual(lines, [
		'[hydradb-mcp] Refused a request with Host "c1\\u009b31mx.example": it is not in ALLOWED_HOSTS. Each refused Host is logged once.',
	]);
	assert.ok(raw.includes('Host \\"c1\\\\u009b31mx.example\\"'), raw);
});

test("each distinct refused Host is logged once at every log level, naming ALLOWED_HOSTS only", async (t) => {
	const lines: string[] = [];
	t.mock.method(console, "error", (line: string) => {
		lines.push(line);
	});

	await request("GET", "/health", { host: "logged-once.example" });
	await request("GET", "/health", { host: "logged-once.example" });
	await request("GET", "/health", { host: "LOGGED-ONCE.example" });
	await request("GET", "/health", { host: "other.example:9000" });

	assert.deepEqual(lines, [
		'[hydradb-mcp] Refused a request with Host "logged-once.example": it is not in ALLOWED_HOSTS. Each refused Host is logged once.',
		'[hydradb-mcp] Refused a request with Host "other.example:9000": it is not in ALLOWED_HOSTS. Each refused Host is logged once.',
	]);
	assert.doesNotMatch(lines.join("\n"), /mcp\.hydradb\.com|127\.0\.0\.1/, "the allowlist is not logged");
});

test("the refused-Host log stops after 100 distinct values", async (t) => {
	const lines: string[] = [];
	t.mock.method(console, "error", (line: string) => {
		lines.push(line);
	});

	const app = createHttpApp({
		port: 0,
		bindAddress: "127.0.0.1",
		allowedOrigins: [],
		allowedHosts: buildAllowedHosts(0, []),
		trustProxy: false,
	});

	const own = await new Promise<http.Server>((resolve) => {
		const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
	});

	// SAFETY: a server that is listening on TCP has an AddressInfo address.
	const ownPort = (own.address() as AddressInfo).port;

	try {
		for (let i = 0; i < 150; i++) {
			await new Promise<void>((resolve, reject) => {
				http.get({ host: "127.0.0.1", port: ownPort, path: "/health", headers: { host: `scan${i}.example` } }, (res) => {
					res.resume().on("end", resolve);
				}).on("error", reject);
			});
		}
	} finally {
		own.close();
	}

	assert.equal(lines.filter((line) => line.includes("Refused a request")).length, 100);
	assert.equal(
		lines.at(-1),
		"[hydradb-mcp] Logged 100 refused Hosts; further refused Hosts are not logged (set HYDRADB_LOG_LEVEL=WARN to log each one).",
	);
	assert.equal(lines.length, 101, "the cap line is written once");
});

test("an ALLOWED_HOSTS entry with a scheme, path, wildcard or range is warned about at startup", (t) => {
	const lines: string[] = [];
	t.mock.method(console, "error", (line: string) => {
		lines.push(line);
	});
	createHttpApp({
		port: 0,
		bindAddress: "127.0.0.1",
		allowedOrigins: [],
		allowedHosts: buildAllowedHosts(8080, [
			"https://mcp.example.com",
			"mcp.example.com/mcp",
			"*.example.com",
			"10.0.0.0/8",
			"ok.example.com",
			"mcp.example.com:443",
			"[::1]:9000",
		]),
		trustProxy: false,
	});

	const warning = (entry: string) =>
		`[hydradb-mcp] WARNING: ALLOWED_HOSTS entry "${entry}" contains a scheme, path, wildcard or range, so it never ` +
		'matches a Host header. Entries must be exact host[:port], for example "mcp.example.com".';

	assert.deepEqual(lines, [
		warning("https://mcp.example.com"),
		warning("mcp.example.com/mcp"),
		warning("*.example.com"),
		warning("10.0.0.0/8"),
	]);
});

test("the configured public host is accepted", async () => {
	const res = await request("GET", "/health", { host: "mcp.hydradb.com" });
	assert.equal(res.status, 200);
});

test("POST / without credentials is 401 with a WWW-Authenticate header", async () => {
	const res = await request(
		"POST",
		"/",
		{ host: `127.0.0.1:${port}`, "content-type": "application/json" },
		JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: 1 }),
	);
	assert.equal(res.status, 401);
	assert.match(String(res.headers["www-authenticate"]), /Bearer/);
	const message: string = JSON.parse(res.body).error.message;
	assert.match(message, /Authorization/);
	// A caller without an account gets a command it can run, not only a sign-up page.
	assert.ok(message.includes("npx -y @hydradb/setup@latest init -y --agent generic --claimable --email <address>"), message);
});

test("POST /mcp without credentials is 401 with a WWW-Authenticate header", async () => {
	const res = await request(
		"POST",
		"/mcp",
		{ host: `127.0.0.1:${port}`, "content-type": "application/json" },
		JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: 1 }),
	);
	assert.equal(res.status, 401);
	assert.match(String(res.headers["www-authenticate"]), /Bearer/);
	assert.match(JSON.parse(res.body).error.message, /Authorization/);
});

test("POST / authenticated but with no database still serves the tools (OSS-123)", async () => {
	const res = await request(
		"POST",
		"/",
		{
			host: `127.0.0.1:${port}`,
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			authorization: "Bearer some-key",
		},
		JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: 1 }),
	);

	assert.equal(res.status, 200, res.body);
	const names = JSON.parse(res.body).result.tools.map((tool: { name: string }) => tool.name);
	assert.ok(names.includes("hydradb_databases"));
	assert.ok(names.includes("hydradb_database_create"));
});

test("POST /mcp authenticated but with no database still serves the tools (OSS-123)", async () => {
	const res = await request(
		"POST",
		"/mcp",
		{
			host: `127.0.0.1:${port}`,
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			authorization: "Bearer some-key",
		},
		JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: 1 }),
	);

	assert.equal(res.status, 200, res.body);
	const names = JSON.parse(res.body).result.tools.map((tool: { name: string }) => tool.name);
	assert.ok(names.includes("hydradb_databases"));
	assert.ok(names.includes("hydradb_database_create"));
});

test("a malformed JSON body is refused with a JSON-RPC 400, not HTML", async () => {
	const res = await request(
		"POST",
		"/mcp",
		{
			host: `127.0.0.1:${port}`,
			"content-type": "application/json",
			authorization: "Bearer k",
			"x-hydradb-database": "db",
		},
		"{not valid json",
	);
	assert.equal(res.status, 400);
	const body = JSON.parse(res.body);
	assert.equal(body.jsonrpc, "2.0");
	assert.match(body.error.message, /not valid JSON/);
});

test("a disallowed CORS origin is refused with 403", async () => {
	const res = await request("GET", "/health", {
		host: `127.0.0.1:${port}`,
		origin: "https://evil.example.com",
	});
	assert.equal(res.status, 403);
	assert.equal(JSON.parse(res.body).error.message, "Origin not allowed");
});

test("an allowed CORS origin passes and is echoed back", async () => {
	const res = await request("GET", "/health", {
		host: `127.0.0.1:${port}`,
		origin: "https://app.hydradb.com",
	});
	assert.equal(res.status, 200);
	assert.equal(res.headers["access-control-allow-origin"], "https://app.hydradb.com");
});

test("a CORS preflight (OPTIONS) for an allowed origin succeeds", async () => {
	const res = await request("OPTIONS", "/mcp", {
		host: `127.0.0.1:${port}`,
		origin: "https://app.hydradb.com",
		"access-control-request-method": "POST",
		"access-control-request-headers": "authorization,x-hydradb-database",
	});
	// cors answers a preflight with 204 and the allow headers.
	assert.ok(res.status === 204 || res.status === 200);
	assert.equal(res.headers["access-control-allow-origin"], "https://app.hydradb.com");
	assert.match(
		String(res.headers["access-control-allow-headers"]).toLowerCase(),
		/x-hydradb-database/,
	);
});

async function hostedToolCall(
	t: { mock: { method: typeof import("node:test").mock.method }; after: (fn: () => void) => void },
	bearer: string,
	token: { sub?: string },
): Promise<Headers[]> {
	const now = 1_800_000_000_000;

	const introspection: typeof fetch = async () =>
		new Response(
			JSON.stringify({
				active: true,
				client_id: "hmc_claude",
				aud: "https://mcp.test",
				exp: Math.floor(now / 1000) + 3600,
				database: "personal",
				api_key: "hk_live_abc.SECRET",
				...token,
			}),
			{ status: 200, headers: { "Content-Type": "application/json" } },
		);

	const upstream: Headers[] = [];

	t.mock.method(globalThis, "fetch", async (input: Request | string | URL, init?: RequestInit) => {
		const headers = new Headers(input instanceof Request ? input.headers : undefined);

		for (const [k, v] of new Headers(init?.headers)) headers.set(k, v);

		upstream.push(headers);

		return new Response(JSON.stringify({ success: true, data: { chunks: [] }, meta: {} }), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	});

	const hosts = buildAllowedHosts(0, ["mcp.test"]);

	const app = createHttpApp({
		port: 0,
		bindAddress: "127.0.0.1",
		allowedOrigins: [],
		allowedHosts: hosts,
		trustProxy: false,
		oauth: {
			issuer: "https://app.test",
			resource: "https://mcp.test",
			introspectionSecret: "s3cret",
			fetchFn: introspection,
			now: () => now,
		},
	});

	const srv = await new Promise<http.Server>((resolve) => {
		const s = app.listen(0, "127.0.0.1", () => resolve(s));
	});

	t.after(() => srv.close());

	// SAFETY: the server listens on a TCP port, so address() is an AddressInfo.
	const oauthPort = (srv.address() as AddressInfo).port;

	hosts.add(`127.0.0.1:${oauthPort}`);

	const res = await new Promise<Res>((resolve, reject) => {
		const body = JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "hydradb_query", arguments: { query: "owner" } },
		});

		const req = http.request(
			{
				host: "127.0.0.1",
				port: oauthPort,
				method: "POST",
				path: "/mcp",
				headers: {
					Authorization: `Bearer ${bearer}`,
					"Content-Type": "application/json",
					Accept: "application/json, text/event-stream",
				},
			},
			(r) => {
				let data = "";
				r.on("data", (c) => {
					data += c;
				});
				r.on("end", () => resolve({ status: r.statusCode ?? 0, headers: r.headers, body: data }));
			},
		);

		req.on("error", reject);
		req.end(body);
	});

	assert.equal(res.status, 200, res.body);
	assert.ok(upstream.length > 0, "the tool call never reached the API");

	return upstream;
}

test("hosted OAuth calls reach the API tagged with the signed-in user, never the key secret", async (t) => {
	for (const h of await hostedToolCall(t, "hmat_with_sub", { sub: "user-1" })) {
		assert.equal(h.get("x-hydradb-mcp-user"), "mcp:oauth:user-1");
		assert.equal(h.get("x-hydradb-source"), "mcp");
		assert.ok(!h.get("x-hydradb-mcp-user")?.includes("SECRET"));
	}
});

test("hosted OAuth calls without a subject stay tagged as OAuth, by key id", async (t) => {
	for (const h of await hostedToolCall(t, "hmat_without_sub", {})) {
		assert.equal(h.get("x-hydradb-mcp-user"), "mcp:oauth:key-hk_live_abc");
		assert.ok(!h.get("x-hydradb-mcp-user")?.includes("SECRET"));
	}
});
