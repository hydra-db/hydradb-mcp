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

test("--help and -h print usage as the first argument, or the first after http", () => {
	for (const args of [["--help"], ["-h"], ["http", "--help"], ["http", "-h"], ["--", "--help"], ["--help", "x"]]) {
		assert.deepEqual(parseCliArgs(args), { kind: "help" }, args.join(" "));
	}
});

test("--version, -v and -V print the version as the first argument, or the first after http", () => {
	for (const args of [["--version"], ["-v"], ["-V"], ["http", "--version"], ["http", "-V"], ["--", "-v"]]) {
		assert.deepEqual(parseCliArgs(args), { kind: "version" }, args.join(" "));
	}
});

test("--help and --version later in the list are unknown arguments, not exits", () => {
	for (const args of [["htpp", "-h"], ["x", "--version"], ["stdio", "-v"]]) {
		const action = parseCliArgs(args);

		assert.equal(action.kind, "stdio", args.join(" "));
		assert.match(action.kind === "stdio" ? (action.warning ?? "") : "", /^hydradb-mcp: unknown arguments /, args.join(" "));
	}

	for (const args of [["http", "--port", "9000", "-v"], ["http", "x", "--help"]]) {
		const action = parseCliArgs(args);

		assert.equal(action.kind, "http", args.join(" "));
		assert.match(action.kind === "http" ? (action.warning ?? "") : "", /^hydradb-mcp: ignoring /, args.join(" "));
	}
});

test("a leading -- is dropped, so npx ... -- http starts the HTTP server", () => {
	assert.deepEqual(parseCliArgs(["--", "http"]), { kind: "http" });
	assert.deepEqual(parseCliArgs(["--"]), { kind: "stdio" });
});

test("the usage names both the command and the npx form", () => {
	assert.match(USAGE, /hydradb-mcp http/);
	assert.match(USAGE, /npx -y @hydradb\/mcp http/);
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

test("C1, DEL and bidi characters in an unknown argument are escaped in the warning", () => {
	const action = parseCliArgs(["a\u009b31m\u007f\u202eb"]);
	const warning = action.kind === "stdio" ? (action.warning ?? "") : "";

	// biome-ignore lint/suspicious/noControlCharactersInRegex: the test looks for control characters.
	assert.doesNotMatch(warning, /[\u0000-\u001f\u007f-\u009f\u202a-\u202e]/);
	assert.ok(warning.includes('"a\\u009b31m\\u007f\\u202eb"'), warning);
});

test("an env hint value stays on one line and is cut when long", () => {
	const action = parseCliArgs(["http", "--port", `9000\n\u001b[31mRED\r\u2028${"x".repeat(100)}`]);
	const warning = action.kind === "http" ? (action.warning ?? "") : "";

	// biome-ignore lint/suspicious/noControlCharactersInRegex: the test looks for control characters.
	assert.doesNotMatch(warning, /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/);
	// The cleaned value is cut at 64 characters: "9000[31mRED" and 53 x.
	assert.match(warning, /\(use PORT=9000\[31mREDx{53}…\)/);
});

test("http with extra arguments starts HTTP and names the env var to use", () => {
	const cases: [string[], RegExp][] = [
		[["--port", "9000"], /use PORT=9000/],
		[["--port=9000"], /use PORT=9000/],
		[["-p", "9000"], /use PORT=9000/],
		[["--host", "0.0.0.0"], /use BIND_ADDRESS=0\.0\.0\.0/],
		[["--allowed-hosts", "mcp.example.com"], /use ALLOWED_HOSTS=mcp\.example\.com/],
		[["--port"], /set PORT/],
		[["--port="], /set PORT/],
		[["--port", "\u001b\n"], /set PORT/],
		[["extra"], /reads its options from environment variables\. Run/],
		[["--port", "--host", "0.0.0.0"], /set PORT.*use BIND_ADDRESS=0\.0\.0\.0/],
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

test("stdio with no API key prints the hosted-first setup choice and exits 1", async () => {
	const r = run([]);

	assert.equal(await r.exited, 1);
	assert.equal(r.stdout(), "", "stdout is JSON-RPC only");

	const lines = r.stderr().split("\n").map((line) => line.trim());

	const order = [
		"Error: No API key configured. Choose one option:",
		"1. Hosted HydraDB (recommended):",
		"No account: npx -y @hydradb/setup@latest init -y --agent generic --claimable --email <address>",
		"Use the person's own email: only they can claim the database. Unclaimed, it is deleted after 3 days.",
		"With an account: get an API key at https://dashboard.hydradb.com/keys",
		"Then start this server with `npx -y @hydradb/setup@0 mcp` in the project folder (it reads the key " +
			"that setup wrote), or set HYDRADB_API_KEY and HYDRADB_DATABASE in this MCP server's env and restart it.",
		"2. Local dev mode (free, no account):",
		'pip install "selfgraph[mcp,kuzu]" && selfgraph install',
	];

	const at = order.map((want) => lines.indexOf(want));

	assert.ok(!at.includes(-1), `missing a line in:\n${r.stderr()}`);
	assert.deepEqual(at, [...at].sort((a, b) => a - b), "hosted comes before local");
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

test("an env hint does not repeat bidi controls", () => {
	const action = parseCliArgs(["http", "--port", "90\u202e00\u2066"]);
	const warning = action.kind === "http" ? (action.warning ?? "") : "";

	assert.doesNotMatch(warning, /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
	assert.match(warning, /use PORT=9000/);
});
