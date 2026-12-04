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
import { ListToolsRequestSchema, type ListToolsResult } from "@modelcontextprotocol/sdk/types.js";

type Handler = (request: unknown, extra: unknown) => Promise<unknown>;

export interface ToolListFilter {
	/** The tool names to leave out of this listing. A throw shows every tool. */
	hidden?: (signal: AbortSignal) => Promise<ReadonlySet<string>>;
}

function withoutDialect(schema: unknown): unknown {
	if (schema == null || typeof schema !== "object") return schema;

	const { $schema: _dialect, ...rest } = schema as Record<string, unknown>;

	return rest;
}

/**
 * Install the filter. Call it after the first tool is registered: the SDK sets
 * its tools/list handler then, and this wraps that handler. Returns false when
 * the handler cannot be found (an SDK change), and the SDK listing stays as is.
 */
export function installToolListFilter(server: McpServer, filter: ToolListFilter = {}): boolean {
	// SAFETY: `_requestHandlers` is the Protocol's handler map (SDK 1.x). It is read once, and a
	// missing map or handler only turns the filter off. tests/tool-list.test.ts fails if that happens.
	const handlers = (server.server as unknown as { _requestHandlers?: Map<string, Handler> })._requestHandlers;
	const sdkList = handlers?.get("tools/list");

	if (!sdkList) return false;

	server.server.setRequestHandler(ListToolsRequestSchema, async (request, extra) => {
		const listed = (await sdkList(request, extra)) as ListToolsResult;
		let hidden: ReadonlySet<string> = new Set();

		try {
			if (filter.hidden) hidden = await filter.hidden(extra.signal);
		} catch {
			// Showing too much costs context; hiding a tool by mistake costs a capability.
		}

		return {
			...listed,
			tools: listed.tools
				.filter((tool) => !hidden.has(tool.name))
				.map((tool) => ({
					...tool,
					inputSchema: withoutDialect(tool.inputSchema) as typeof tool.inputSchema,
					...(tool.outputSchema
						? { outputSchema: withoutDialect(tool.outputSchema) as typeof tool.outputSchema }
						: {}),
				})),
		};
	});

	return true;
}
