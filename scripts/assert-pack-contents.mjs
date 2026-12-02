#!/usr/bin/env node
/**
 * Assert the published tarball contains what it must.
 *
 * `files` in package.json decides what actually ships, and a missing entry is
 * invisible until someone installs the package and it does not run. The build
 * passing and the tarball being correct are different questions.
 */
import { execFileSync } from "node:child_process";

const REQUIRED = ["dist/index.js", "package.json", "README.md"];

const raw = execFileSync("npm", ["pack", "--dry-run", "--json"], {
	encoding: "utf8",
	stdio: ["ignore", "pipe", "inherit"],
});

const files = (JSON.parse(raw)[0]?.files ?? []).map((f) => f.path);
const missing = REQUIRED.filter((f) => !files.includes(f));

if (missing.length > 0) {
	console.error(`[assert-pack] tarball is missing: ${missing.join(", ")}`);
	console.error(`[assert-pack] it contains: ${files.join(", ")}`);
	process.exit(1);
}

// The bin entry has to be inside the tarball or `npx @hydradb/mcp` resolves to
// nothing after install.
const bin = JSON.parse(
	execFileSync("node", ["-p", "JSON.stringify(require('./package.json').bin)"], {
		encoding: "utf8",
	}),
);
for (const [name, path] of Object.entries(bin ?? {})) {
	const normalised = path.replace(/^\.\//, "");
	if (!files.includes(normalised)) {
		console.error(
			`[assert-pack] bin "${name}" points at ${path}, which is not in the tarball`,
		);
		process.exit(1);
	}
}

// `npx -y @hydradb/mcp` gives no command name. npm then runs the only target
// in `bin`, or the command named after the package without its scope, and
// fails with "could not determine executable to run" for any other map
// (libnpmexec get-bin-from-manifest.js). 1.2.2 to 1.9.3 shipped two commands
// and broke every documented client config. scripts/smoke-npx.mjs proves the
// same thing end to end; this check needs no network.
const name = JSON.parse(
	execFileSync("node", ["-p", "JSON.stringify(require('./package.json').name)"], {
		encoding: "utf8",
	}),
);

const unscoped = name.replace(/^@[^/]+\//, "");

if (new Set(Object.values(bin ?? {})).size !== 1 && !bin?.[unscoped]) {
	console.error(
		`[assert-pack] npx ${name} cannot pick a command from bin ${JSON.stringify(bin)}: ` +
			`keep one command, or add one named "${unscoped}"`,
	);
	process.exit(1);
}

console.error(`[assert-pack] OK: ${files.length} files, all required entries present`);
