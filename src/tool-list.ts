/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-reflect-get, anti-slop/no-reflect-apply -- sdkListHandler reads the MCP SDK's private handler map; its result is parsed with ListToolsResultSchema before use. */
/**
 * The tools/list answer, made smaller (OSS-122).
 *
 * Every MCP session pays for tools/list in context before its first call, so
 * this wraps the SDK's own listing and changes only what the model reads:
 *   - it drops the `$schema` dialect line the SDK writes on every input and
 *     output schema (MCP defines the dialect; the line tells the model nothing);
 *   - it leaves out the tools that `hidden` names for this listing.
 *
 * A hidden tool stays registered, so a client that already knows its name can
 * still call it. Only the listing changes.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ListToolsRequestSchema, ListToolsResultSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";

export interface ToolListFilter {
	/** The tool names to leave out of this listing. A throw shows every tool. */
	hidden?: (signal: AbortSignal) => Promise<ReadonlySet<string>>;
}

/** One listed tool without the `$schema` line on its input and output schemas. */
function withoutDialect(tool: Tool): Tool {
	const { $schema: _inputDialect, ...inputSchema } = tool.inputSchema;
	const compact: Tool = { ...tool, inputSchema };

	if (tool.outputSchema) {
		const { $schema: _outputDialect, ...outputSchema } = tool.outputSchema;
		compact.outputSchema = outputSchema;
	}

	return compact;
}

/**
 * The SDK's own tools/list handler. McpServer sets it when the first tool is
 * registered and offers no public way to wrap it, so it is read from the
 * Protocol's handler map. Undefined when that map or handler is not there.
 */
function sdkListHandler(server: McpServer): ((request: unknown, extra: unknown) => unknown) | undefined {
	const handlers: unknown = Reflect.get(server.server, "_requestHandlers");

	if (!(handlers instanceof Map)) return undefined;

	const handler: unknown = handlers.get("tools/list");

	return handler instanceof Function ? (request, extra) => Reflect.apply(handler, undefined, [request, extra]) : undefined;
}

/**
 * Install the filter. Call it after the first tool is registered. Returns false
 * when the SDK handler cannot be found (an SDK change); the SDK listing then
 * stays as it is. tests/tool-list.test.ts fails if that happens.
 */
export function installToolListFilter(server: McpServer, filter: ToolListFilter = {}): boolean {
	const sdkList = sdkListHandler(server);

	if (!sdkList) return false;

	server.server.setRequestHandler(ListToolsRequestSchema, async (request, extra) => {
		const listed = ListToolsResultSchema.parse(await sdkList(request, extra));
		let hidden: ReadonlySet<string> = new Set();

		try {
			if (filter.hidden) hidden = await filter.hidden(extra.signal);
		} catch {
			// Showing too much costs context; hiding a tool by mistake costs a capability.
		}

		return { ...listed, tools: listed.tools.filter((tool) => !hidden.has(tool.name)).map(withoutDialect) };
	});

	return true;
}
