// Argument handling for the `hydradb-mcp` command (src/cli.ts).
//
// Every client config runs `npx -y @hydradb/mcp` with no arguments, and some
// configs in the wild may pass arguments that older versions ignored. So an
// argument this command does not know never stops the server: it prints one
// line to stderr and starts the stdio server, as before. stdout stays free for
// JSON-RPC in stdio mode. Only `--help` and `--version` exit, and they exit
// before any server starts. They count only as the first argument (or the
// first after `http`), so a client config that passes `-v` for "verbose" or
// `http -h 0.0.0.0` does not stop the server. A leading `--`, which
// `npx ... -- http` passes through, is dropped.

import { quote } from "./quote.js";

/** What the command does for one argument list. `warning` goes to stderr. */
export type CliAction =
	| { kind: "help" }
	| { kind: "version" }
	| { kind: "stdio"; warning?: string }
	| { kind: "http"; warning?: string };

export const USAGE = `Usage: hydradb-mcp [http]
       npx -y @hydradb/mcp [http]

  hydradb-mcp            Start the stdio MCP server (what MCP clients run).
  hydradb-mcp http       Start the HTTP MCP server.
                         With npx: npx -y @hydradb/mcp http
  hydradb-mcp --help     Show this help (also -h).
  hydradb-mcp --version  Show the version (also -v or -V).

--help and --version count only as the first argument, or the first after "http".

Settings come from environment variables, not from arguments:
  stdio: HYDRADB_API_KEY, HYDRADB_DATABASE, HYDRADB_COLLECTION, ...
  http:  PORT, BIND_ADDRESS, ALLOWED_HOSTS, ...

The stdio server prints nothing and waits for an MCP client on stdin.
Docs: https://github.com/hydra-db/hydradb-mcp#readme
`;

/** HTTP options people try to pass as flags, and the env var that sets each. */
const HTTP_FLAG_ENV = new Map([
	["--port", "PORT"],
	["-p", "PORT"],
	["--host", "BIND_ADDRESS"],
	["--bind", "BIND_ADDRESS"],
	["--bind-address", "BIND_ADDRESS"],
	["--allowed-hosts", "ALLOWED_HOSTS"],
	["--allowed-origins", "ALLOWED_ORIGINS"],
]);

const HELP = new Set(["--help", "-h"]);

const VERSION = new Set(["--version", "-v", "-V"]);

/** Longest env value a hint repeats. */
const MAX_HINT_VALUE = 64;

function quoted(args: readonly string[]): string {
	return args.map((arg) => quote(arg)).join(" ");
}

/**
 * "use PORT=9000", with the value on one line: control, line-separator and bidi
 * characters are dropped and a long value is cut, so the warning stays one line
 * and cannot change the terminal's text direction.
 */
function hint(env: string, value: string): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this removes.
	const clean = value.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, "");

	if (clean === "") return `set ${env}`;

	return `use ${env}=${clean.length > MAX_HINT_VALUE ? `${clean.slice(0, MAX_HINT_VALUE)}…` : clean}`;
}

/** "use PORT=9000" for each `--port 9000` / `--port=9000` in `args`. */
function envHints(args: readonly string[]): string[] {
	const hints: string[] = [];

	for (let i = 0; i < args.length; i++) {
		const [flag, inline] = args[i].split(/=(.*)/s, 2);
		const env = HTTP_FLAG_ENV.get(flag);

		if (!env) continue;

		const next = args[i + 1];
		// A following flag is the next option, not this one's value.
		const value = inline ?? (next?.startsWith("-") ? undefined : next);

		if (inline === undefined && value !== undefined) i++;
		hints.push(value === undefined ? `set ${env}` : hint(env, value));
	}

	return hints;
}

/** Decide what to run for the arguments after the command name. */
export function parseCliArgs(argv: readonly string[]): CliAction {
	const args = argv[0] === "--" ? argv.slice(1) : argv;
	const first = args[0] === "http" ? args[1] : args[0];

	if (first !== undefined && HELP.has(first)) return { kind: "help" };

	if (first !== undefined && VERSION.has(first)) return { kind: "version" };

	if (args[0] === "http") {
		const extra = args.slice(1);

		if (extra.length === 0) return { kind: "http" };

		const hints = envHints(extra);

		return {
			kind: "http",
			warning:
				`hydradb-mcp: ignoring ${quoted(extra)} after "http"; the HTTP server reads its options ` +
				`from environment variables${hints.length > 0 ? ` (${hints.join(", ")})` : ""}. ` +
				'Run "hydradb-mcp --help" for usage.',
		};
	}

	if (args.length === 0) return { kind: "stdio" };

	return {
		kind: "stdio",
		warning:
			`hydradb-mcp: unknown argument${args.length > 1 ? "s" : ""} ${quoted(args)}; ` +
			'starting the stdio server. Run "hydradb-mcp --help" for usage.',
	};
}
