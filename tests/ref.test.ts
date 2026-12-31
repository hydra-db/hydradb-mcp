import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";

import { createHttpApp } from "../src/http.js";
import { buildAllowedHosts } from "../src/http-config.js";
import { parseRef, refFromQuery } from "../src/ref.js";

test("parseRef keeps a short URL-safe id and ignores anything else", () => {
	assert.equal(parseRef("partner_1"), "partner_1");
	assert.equal(parseRef("  abc.DEF:9  "), "abc.DEF:9");
	assert.equal(parseRef("anon:0194a1b2-c3d4-7e8f-9012-3456789abcde"), "anon:0194a1b2-c3d4-7e8f-9012-3456789abcde");
	assert.equal(parseRef("a".repeat(100)), "a".repeat(100));
	assert.equal(parseRef("a".repeat(101)), undefined);
	assert.equal(parseRef(""), undefined);
	assert.equal(parseRef("has space"), undefined);
	assert.equal(parseRef("bad/id"), undefined);
	assert.equal(parseRef("id?x=1"), undefined);
	assert.equal(parseRef(true), undefined);
	assert.equal(parseRef(undefined), undefined);
});

test("refFromQuery reads the first usable query value", () => {
	assert.equal(refFromQuery("visitor_1"), "visitor_1");
	assert.equal(refFromQuery(["visitor_1", "other"]), "visitor_1");
	assert.equal(refFromQuery("not valid"), undefined);
	assert.equal(refFromQuery(undefined), undefined);
});

interface Captured {
	method: string;
	path: string;
	body: unknown;
}

let mockApi: http.Server;
let mockPort: number;
let captured: Captured[] = [];

let mcp: http.Server;
let mcpPort: number;
const allowedHosts = buildAllowedHosts(0, []);
const savedBaseUrl = process.env.HYDRADB_BASE_URL;
const savedConnectorTools = process.env.HYDRADB_MCP_CONNECTOR_TOOLS;

before(async () => {
	process.env.HYDRADB_MCP_CONNECTOR_TOOLS = "1";

	mockApi = http.createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk) => {
			chunks.push(chunk as Buffer);
		});
		req.on("end", () => {
			const raw = Buffer.concat(chunks).toString("utf8");
			const body = raw ? JSON.parse(raw) as unknown : null;
			captured.push({ method: req.method ?? "", path: req.url ?? "", body });

			if (req.method === "POST" && (req.url === "/databases" || req.url?.startsWith("/databases?"))) {
				const database = body && typeof body === "object" && "database" in body
					? String((body as { database: unknown }).database)
					: "invoices";
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({
					success: true,
					data: { database, status: "accepted" },
				}));
				return;
			}

			res.writeHead(404, { "content-type": "application/json" });
			res.end(JSON.stringify({ error: { code: "NOT_FOUND" } }));
		});
	});

	await new Promise<void>((resolve) => {
		mockApi.listen(0, "127.0.0.1", resolve);
	});
	mockPort = (mockApi.address() as AddressInfo).port;
	process.env.HYDRADB_BASE_URL = `http://127.0.0.1:${mockPort}`;

	const app = createHttpApp({
		port: 0,
		bindAddress: "127.0.0.1",
		allowedOrigins: [],
		allowedHosts,
		trustProxy: false,
	});
	await new Promise<void>((resolve) => {
		mcp = app.listen(0, "127.0.0.1", resolve);
	});
	mcpPort = (mcp.address() as AddressInfo).port;
	allowedHosts.add(`127.0.0.1:${mcpPort}`);
});

after(() => {
	mcp?.close();
	mockApi?.close();
	if (savedBaseUrl == null) delete process.env.HYDRADB_BASE_URL;
	else process.env.HYDRADB_BASE_URL = savedBaseUrl;
	if (savedConnectorTools == null) delete process.env.HYDRADB_MCP_CONNECTOR_TOOLS;
	else process.env.HYDRADB_MCP_CONNECTOR_TOOLS = savedConnectorTools;
});

function mcpRequest(path: string, body: unknown, apiKey = "test-key"): Promise<{ status: number; body: string }> {
	return new Promise((resolve, reject) => {
		const payload = JSON.stringify(body);
		const req = http.request(
			{
				host: "127.0.0.1",
				port: mcpPort,
				method: "POST",
				path,
				headers: {
					host: `127.0.0.1:${mcpPort}`,
					"content-type": "application/json",
					accept: "application/json, text/event-stream",
					authorization: `Bearer ${apiKey}`,
					"content-length": Buffer.byteLength(payload),
				},
			},
			(res) => {
				let data = "";
				res.on("data", (chunk) => {
					data += chunk;
				});
				res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
			},
		);
		req.on("error", reject);
		req.write(payload);
		req.end();
	});
}

function createDatabaseCall() {
	return {
		jsonrpc: "2.0",
		id: 1,
		method: "tools/call",
		params: { name: "hydradb_database_create", arguments: { database: "invoices" } },
	};
}

function lastCreate(): Captured | undefined {
	return [...captured].reverse().find((call) => call.method === "POST" && call.path.startsWith("/databases"));
}

test("a usable ref on the connection URL is forwarded on database creation", async () => {
	captured = [];
	const res = await mcpRequest("/mcp?ref=visitor_1", createDatabaseCall(), "key-with-ref");
	assert.equal(res.status, 200, res.body);
	assert.equal(JSON.parse(res.body).result.isError, undefined);
	assert.deepEqual(lastCreate()?.body, { database: "invoices", ref: "visitor_1" });
});

test("without a ref the create body stays the same", async () => {
	captured = [];
	const res = await mcpRequest("/mcp", createDatabaseCall(), "key-without-ref");
	assert.equal(res.status, 200, res.body);
	assert.equal(JSON.parse(res.body).result.isError, undefined);
	assert.deepEqual(lastCreate()?.body, { database: "invoices" });
});

test("an unusable ref is ignored and the create body stays the same", async () => {
	captured = [];
	const res = await mcpRequest("/mcp?ref=not%20valid", createDatabaseCall(), "key-bad-ref");
	assert.equal(res.status, 200, res.body);
	assert.deepEqual(lastCreate()?.body, { database: "invoices" });
});

test("a later call on the same connection still forwards a ref kept from the URL", async () => {
	captured = [];
	const first = await mcpRequest("/mcp?ref=visitor_keep", {
		jsonrpc: "2.0",
		id: 1,
		method: "tools/list",
	}, "key-keep-ref");
	assert.equal(first.status, 200, first.body);

	const second = await mcpRequest("/mcp", createDatabaseCall(), "key-keep-ref");
	assert.equal(second.status, 200, second.body);
	assert.deepEqual(lastCreate()?.body, { database: "invoices", ref: "visitor_keep" });
});
