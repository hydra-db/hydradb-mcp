// Argument handling for the `hydradb-mcp` command (src/cli.ts).
//
// Every client config runs `npx -y @hydradb/mcp` with no arguments, and some
// configs in the wild may pass arguments that older versions ignored. So an
// argument this command does not know never stops the server: it prints one
// line to stderr and starts the stdio server, as before. stdout stays free for
// JSON-RPC in stdio mode. Only `--help` and `--version` exit, and they exit
// before any server starts.

/** What the command does for one argument list. `warning` goes to stderr. */
export type CliAction =
	| { kind: "help" }
	| { kind: "version" }
	| { kind: "stdio"; warning?: string }
	| { kind: "http"; warning?: string };

export const USAGE = `Usage: hydradb-mcp [http]

  hydradb-mcp            Start the stdio MCP server (what MCP clients run).
  hydradb-mcp http       Start the HTTP MCP server.
  hydradb-mcp --help     Show this help (also -h).
  hydradb-mcp --version  Show the version (also -v).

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

function quoted(args: readonly string[]): string {
	return args.map((arg) => JSON.stringify(arg)).join(" ");
}

/** "use PORT=9000" for each `--port 9000` / `--port=9000` in `args`. */
function envHints(args: readonly string[]): string[] {
	const hints: string[] = [];

	for (let i = 0; i < args.length; i++) {
		const [flag, inline] = args[i].split(/=(.*)/s, 2);
		const env = HTTP_FLAG_ENV.get(flag);

		if (!env) continue;

		const value = inline ?? args[i + 1];

		if (inline === undefined && value !== undefined) i++;
		hints.push(value === undefined || value.startsWith("-") ? `set ${env}` : `use ${env}=${value}`);
	}

	return hints;
}

/** Decide what to run for the arguments after the command name. */
export function parseCliArgs(args: readonly string[]): CliAction {
	if (args.some((arg) => arg === "--help" || arg === "-h")) return { kind: "help" };

	if (args.some((arg) => arg === "--version" || arg === "-v")) return { kind: "version" };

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
