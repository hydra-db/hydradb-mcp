import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { type AddressInfo, createServer } from "node:net";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { parseCliArgs, USAGE } from "../src/cli-args.js";
import { SERVER_VERSION } from "../src/version.js";

// --- parseCliArgs: the decision for each argument list ---

test("no arguments start the stdio server with no warning", () => {
	assert.deepEqual(parseCliArgs([]), { kind: "stdio" });
});

test("http alone starts the HTTP server with no warning", () => {
	assert.deepEqual(parseCliArgs(["http"]), { kind: "http" });
});

test("--help and -h print usage, wherever they appear", () => {
	for (const args of [["--help"], ["-h"], ["http", "--help"], ["htpp", "-h"]]) {
		assert.deepEqual(parseCliArgs(args), { kind: "help" }, args.join(" "));
	}
});

test("--version and -v print the version, wherever they appear", () => {
	for (const args of [["--version"], ["-v"], ["http", "--version"]]) {
		assert.deepEqual(parseCliArgs(args), { kind: "version" }, args.join(" "));
	}
});

test("an unknown argument starts the stdio server with one warning line", () => {
	const action = parseCliArgs(["htpp"]);

	assert.equal(action.kind, "stdio");
	assert.equal(
		action.kind === "stdio" && action.warning,
		'hydradb-mcp: unknown argument "htpp"; starting the stdio server. Run "hydradb-mcp --help" for usage.',
	);

	for (const args of [["--http"], ["HTTP"], ["hydradb-mcp-http"], ["stdio", "x"]]) {
		const other = parseCliArgs(args);

		assert.equal(other.kind, "stdio", args.join(" "));
		assert.ok(other.kind === "stdio" && other.warning, args.join(" "));
		assert.doesNotMatch(other.warning ?? "", /\n/, "one line");
	}
});

test("http with extra arguments starts HTTP and names the env var to use", () => {
	const cases: [string[], RegExp][] = [
		[["--port", "9000"], /use PORT=9000/],
		[["--port=9000"], /use PORT=9000/],
		[["-p", "9000"], /use PORT=9000/],
		[["--host", "0.0.0.0"], /use BIND_ADDRESS=0\.0\.0\.0/],
		[["--allowed-hosts", "mcp.example.com"], /use ALLOWED_HOSTS=mcp\.example\.com/],
		[["--port"], /set PORT/],
		[["extra"], /reads its options from environment variables\. Run/],
	];

	for (const [extra, hint] of cases) {
		const action = parseCliArgs(["http", ...extra]);

		assert.equal(action.kind, "http", extra.join(" "));
		assert.match(action.kind === "http" ? (action.warning ?? "") : "", hint, extra.join(" "));
		assert.match(action.kind === "http" ? (action.warning ?? "") : "", /^hydradb-mcp: ignoring /);
	}
});

// --- the real command, run as a process ---

const cliEntry = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

type Run = { child: ChildProcess; stdout: () => string; stderr: () => string; exited: Promise<number | null> };

function run(args: string[], env: Record<string, string> = {}): Run {
	// `--import tsx` runs the server in this one process, so a kill stops it.
	// (The tsx CLI runs it in a child process that a kill would leave behind.)
	// A clean env: no HYDRADB_* from the developer's shell leaks in.
	const child = spawn(process.execPath, ["--no-deprecation", "--import", "tsx", cliEntry, ...args], {
		stdio: ["pipe", "pipe", "pipe"],
		env: { PATH: process.env.PATH ?? "", ...env },
	});

	let stdout = "";
	let stderr = "";

	child.stdout?.setEncoding("utf8").on("data", (c: string) => {
		stdout += c;
	});
	child.stderr?.setEncoding("utf8").on("data", (c: string) => {
		stderr += c;
	});

	const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));

	return { child, stdout: () => stdout, stderr: () => stderr, exited };
}

async function waitFor(check: () => boolean, what: string, ms = 20_000): Promise<void> {
	const deadline = Date.now() + ms;

	while (!check()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 50));
	}
}

test("hydradb-mcp --help prints usage on stdout and exits 0 without a server", async () => {
	const r = run(["--help"]);

	assert.equal(await r.exited, 0);
	assert.equal(r.stdout(), USAGE);
	assert.equal(r.stderr(), "", "no config error: no server started");
});

test("hydradb-mcp --version prints the version and exits 0 without a server", async () => {
	const r = run(["-v"]);

	assert.equal(await r.exited, 0);
	assert.equal(r.stdout(), `${SERVER_VERSION}\n`);
	assert.equal(r.stderr(), "");
});

test("an unknown argument warns on stderr and stdout stays pure JSON-RPC", async () => {
	const r = run(["htpp"], { HYDRADB_API_KEY: "test-key", HYDRADB_DATABASE: "test-db" });

	try {
		r.child.stdin?.write(
			`${JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } },
			})}\n`,
		);
		await waitFor(() => r.stdout().includes("\n"), "the initialize answer");

		const lines = r.stdout().split("\n").filter((line) => line !== "");

		for (const line of lines) assert.equal(JSON.parse(line).jsonrpc, "2.0", line);
		assert.equal(JSON.parse(lines[0]!).result.serverInfo.version, SERVER_VERSION);
		assert.match(r.stderr(), /^hydradb-mcp: unknown argument "htpp"; starting the stdio server\./m);
	} finally {
		r.child.kill("SIGKILL");
	}
});

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const server = createServer();

		server.on("error", reject);
		server.listen(0, "127.0.0.1", () => {
			// SAFETY: a TCP server that is listening has an AddressInfo address.
			const { port } = server.address() as AddressInfo;

			server.close(() => resolve(port));
		});
	});
}

test("http --port warns, names PORT, and binds PORT from the environment", async () => {
	const port = await freePort();
	const r = run(["http", "--port", "9000"], { PORT: String(port) });

	try {
		await waitFor(() => r.stderr().includes("listening on"), "the listening line");
		assert.match(r.stderr(), /^hydradb-mcp: ignoring "--port" "9000" after "http".*use PORT=9000/m);
		assert.match(r.stderr(), new RegExp(`listening on http://127\\.0\\.0\\.1:${port}`));
		assert.equal(r.stdout(), "");

		const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(5_000) });

		assert.equal(res.status, 200);
	} finally {
		r.child.kill("SIGKILL");
	}
});
