#!/usr/bin/env node

// The only command in the package `bin` map. npx runs a package with no
// command name only when the package has one command (or one named `mcp`),
// so `npx -y @hydradb/mcp` needs this to stay the only entry.
//
//   hydradb-mcp        starts the stdio server (src/index.ts)
//   hydradb-mcp http   starts the HTTP server (src/http.ts)
//
// Any other argument starts the stdio server, as before.

if (process.argv[2] === "http") {
	const { startHttpServer } = await import("./http.js");
	startHttpServer();
} else {
	await import("./index.js");
}
