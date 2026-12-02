#!/usr/bin/env node

// The only command in the package `bin` map. npx runs a package with no
// command name only when the package has one command (or one named `mcp`),
// so `npx -y @hydradb/mcp` needs this to stay the only entry.
//
//   hydradb-mcp            starts the stdio server (src/index.ts)
//   hydradb-mcp http       starts the HTTP server (src/http.ts)
//   hydradb-mcp --help     prints usage and exits
//   hydradb-mcp --version  prints the version and exits
//
// Any other argument prints one line to stderr and starts the stdio server, as
// before (see src/cli-args.ts). Nothing here writes to stdout unless the
// process exits before a server starts: in stdio mode stdout is JSON-RPC.

import { parseCliArgs, USAGE } from "./cli-args.js";
import { SERVER_VERSION } from "./version.js";

const action = parseCliArgs(process.argv.slice(2));

if (action.kind === "help") {
	process.stdout.write(USAGE);
} else if (action.kind === "version") {
	process.stdout.write(`${SERVER_VERSION}\n`);
} else {
	if (action.warning) process.stderr.write(`${action.warning}\n`);

	if (action.kind === "http") {
		const { startHttpServer } = await import("./http.js");
		startHttpServer();
	} else {
		await import("./index.js");
	}
}
