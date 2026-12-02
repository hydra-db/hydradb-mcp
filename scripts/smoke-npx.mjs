#!/usr/bin/env node
/**
 * Prove that the packed package starts through npx, the way users run it.
 *
 * Every client config in the docs is `npx -y @hydradb/mcp` with no command
 * name. npm picks the command from the `bin` map: it runs the only command,
 * or the command named after the package without its scope (`mcp`). Any other
 * map fails with "could not determine executable to run" before the server
 * starts. `smoke-dist.mjs` runs `node dist/index.js` directly, so it does not
 * go through this step and cannot see that failure. A bin link also gives
 * the server a different `process.argv[1]`, which a direct `node` run does
 * not show.
 *
 * This script packs the package into a temporary directory and runs npx on
 * the tarball from that directory, with an empty npm cache. It checks three
 * command lines:
 *   - `npx -y <tarball>`: the stdio server answers initialize and tools/list;
 *   - `npx -y -p <tarball> hydradb-mcp`: the same, by command name;
 *   - `npx -y <tarball> http`: the HTTP server answers GET /health with 200;
 *   - `npx -y <tarball> --version` and `--help`: print and exit 0.
 *
 * npm needs the registry to install the dependencies. No API key is needed:
 * the handshake, tools/list and /health do not call Hydra DB.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

// No step may wait forever: a hung `npm pack` or a server that accepts a
// connection and never answers would otherwise block CI and the publish job.
// The worst case is the pack plus 5 steps (the HTTP step adds one last fetch):
// 60 + 5 x 90 + 5 s = 515 s, under 9 minutes. The CI and publish jobs allow
// 15 minutes, which leaves time for `npm ci` and the build, so a slow registry
// fails here with this script's own message and not with the job timeout.
// A normal run takes 10 to 40 s.
const TIMEOUT_MS = 90_000;

const PACK_TIMEOUT_MS = 60_000;

const FETCH_TIMEOUT_MS = 5_000;

const pkg = JSON.parse(readFileSync("package.json", "utf8"));

function fail(message) {
	console.error(`[smoke-npx] FAIL: ${message}`);
	process.exit(1);
}

// The command npx runs is the bin target, not `main`. The bin map has one
// entry (assert-pack-contents.mjs checks that).
const [binTarget] = Object.values(pkg.bin ?? {});

if (!binTarget || !existsSync(binTarget)) fail(`${binTarget} (the bin target) does not exist. Run the build first.`);

const work = mkdtempSync(join(tmpdir(), "hydradb-mcp-npx-"));

const cache = join(work, "npm-cache");

mkdirSync(cache);

// Each npx runs in its own process group (see stop()). This removes the work
// directory and stops any group that is still alive when the script exits.
const running = new Set();

process.on("exit", () => {
	for (const child of running) stop(child, "SIGKILL");
	rmSync(work, { recursive: true, force: true });
});

const [packed] = JSON.parse(
	execFileSync("npm", ["pack", "--json", "--pack-destination", work], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "inherit"],
		timeout: PACK_TIMEOUT_MS,
	}),
);

// npx reads `./name.tgz` as a package to install. It reads an absolute path
// as a program to run, so the path is relative to `work`.
const tarball = `./${packed.filename}`;

const childEnv = {
	...process.env,
	npm_config_cache: cache,
	npm_config_update_notifier: "false",
	npm_config_fund: "false",
	npm_config_audit: "false",
	HYDRADB_API_KEY: "smoke-test-key",
	HYDRADB_DATABASE: "smoke-test-db",
};

/**
 * Stop npx and the server it started.
 *
 * npx starts the server as a child of its own. A signal to npx alone can leave
 * the server alive with this script's pipes open. Each npx is the leader of
 * its own process group, so the signal goes to the whole group.
 */
function stop(child, signal) {
	try {
		process.kill(-child.pid, signal);
	} catch {
		child.kill(signal);
	}
}

function startNpx(args, extraEnv = {}) {
	const child = spawn("npx", args, {
		cwd: work,
		detached: true,
		stdio: ["pipe", "pipe", "pipe"],
		env: { ...childEnv, ...extraEnv },
		timeout: TIMEOUT_MS,
	});

	running.add(child);
	child.output = { stdout: "", stderr: "" };
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stdout.on("data", (c) => {
		child.output.stdout += c;
	});
	child.stderr.on("data", (c) => {
		child.output.stderr += c;
	});

	return child;
}

function label(args) {
	return `npx ${args.join(" ").replace(tarball, "<tarball>")}`;
}

/**
 * Run one npx command line and resolve when the stdio server answers
 * initialize as this version and lists its tools. Any other result (npm
 * cannot pick a command, the server crashes, no answer) fails the run.
 */
function checkStdio(args) {
	const name = label(args);

	return new Promise((resolve) => {
		const child = startNpx(args);
		let done = false;

		const timer = setTimeout(() => {
			fail(`${name}: no answer in ${TIMEOUT_MS}ms.\nstderr:\n${child.output.stderr}`);
		}, TIMEOUT_MS);

		child.on("error", (error) => fail(`${name}: could not start npx: ${error.message}`));
		child.on("exit", (code) => {
			if (done) return;
			fail(
				`${name}: exited with code ${code} before it answered.\n` +
					`stderr:\n${child.output.stderr.trim() || "(empty)"}`,
			);
		});

		const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);

		child.stdout.on("data", () => {
			const complete = child.output.stdout.slice(0, child.output.stdout.lastIndexOf("\n") + 1);
			const replies = new Map();

			for (const line of complete.split("\n")) {
				if (line.trim() === "") continue;
				let parsed;

				try {
					parsed = JSON.parse(line);
				} catch {
					fail(`${name}: stdout has a line that is not JSON: ${line.slice(0, 200)}`);
				}

				if (parsed.id !== undefined) replies.set(parsed.id, parsed);
			}

			const init = replies.get(1);

			if (init && !replies.has(2) && !child.listRequested) {
				if (init.error) fail(`${name}: initialize failed: ${JSON.stringify(init.error)}`);
				const version = init.result?.serverInfo?.version;

				if (version !== pkg.version) {
					fail(`${name}: server reports version ${version}, package.json has ${pkg.version}`);
				}

				child.listRequested = true;
				send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
				send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
			}

			const list = replies.get(2);

			if (list && !done) {
				if (list.error) fail(`${name}: tools/list failed: ${JSON.stringify(list.error)}`);
				const tools = list.result?.tools ?? [];

				if (!tools.some((t) => t.name === "hydradb_query")) {
					fail(`${name}: tools/list has no hydradb_query (${tools.length} tools)`);
				}

				done = true;
				clearTimeout(timer);
				stop(child, "SIGTERM");
				running.delete(child);
				console.error(`[smoke-npx] OK: ${name} answers as v${pkg.version} with ${tools.length} tools`);
				resolve();
			}
		});

		send({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: {
				protocolVersion: "2024-11-05",
				capabilities: {},
				clientInfo: { name: "smoke-npx", version: "0.0.0" },
			},
		});
	});
}

function freePort() {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.on("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			server.close(() => resolve(port));
		});
	});
}

/** Run one npx command line for the HTTP server and wait for GET /health to answer 200. */
async function checkHttp(args) {
	const name = label(args);
	const port = await freePort();
	const child = startNpx(args, { PORT: String(port), BIND_ADDRESS: "127.0.0.1" });
	let exited = false;
	child.on("error", (error) => fail(`${name}: could not start npx: ${error.message}`));
	child.on("exit", (code) => {
		exited = true;
		fail(
			`${name}: exited with code ${code} before /health answered.\n` +
				`stderr:\n${child.output.stderr.trim() || "(empty)"}`,
		);
	});

	const deadline = Date.now() + TIMEOUT_MS;

	while (!exited && Date.now() < deadline) {
		try {
			const res = await fetch(`http://127.0.0.1:${port}/health`, {
				signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
			});

			if (res.ok) {
				child.removeAllListeners("exit");
				stop(child, "SIGTERM");
				running.delete(child);
				console.error(`[smoke-npx] OK: ${name} answers GET /health with ${res.status}`);

				return;
			}
		} catch {
			// The server is not listening yet, or this attempt timed out.
		}

		await new Promise((r) => setTimeout(r, 250));
	}

	fail(`${name}: GET /health did not answer in ${TIMEOUT_MS}ms.\nstderr:\n${child.output.stderr}`);
}

// The form in every client config comes first: it is the one that broke.
await checkStdio(["-y", tarball]);

await checkStdio(["-y", "-p", tarball, "hydradb-mcp"]);

await checkHttp(["-y", tarball, "http"]);

/** Run `npx -y <tarball> <flag>` and return its stdout; it must exit 0 by itself. */
function runFlag(flag) {
	const args = ["-y", tarball, flag];

	try {
		return execFileSync("npx", args, {
			cwd: work,
			encoding: "utf8",
			env: childEnv,
			stdio: ["ignore", "pipe", "pipe"],
			timeout: TIMEOUT_MS,
		});
	} catch (error) {
		fail(`${label(args)}: did not exit 0: ${error.message}\nstderr:\n${error.stderr ?? ""}`);
	}
}

const version = runFlag("--version").trim();

if (version !== pkg.version) fail(`${label(["-y", tarball, "--version"])} printed "${version}", not ${pkg.version}`);

console.error(`[smoke-npx] OK: ${label(["-y", tarball, "--version"])} prints ${version}`);

if (!runFlag("--help").startsWith("Usage: hydradb-mcp")) fail(`${label(["-y", tarball, "--help"])} printed no usage`);

console.error(`[smoke-npx] OK: ${label(["-y", tarball, "--help"])} prints usage`);

console.error("[smoke-npx] OK: all npx forms start the server");

process.exit(0);
