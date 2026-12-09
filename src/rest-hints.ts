/**
 * Turn the REST next steps in HydraDB's messages into the MCP tools that do them.
 *
 * The API writes its hints for REST callers: "Use GET /databases to list
 * active databases", "query BYOG graph collections with POST /byog/query". An
 * agent on this server cannot send an HTTP request, so it either gives up or
 * tells the user to call an endpoint (OSS-125). The API text stays the same for
 * REST callers; only what this server shows is changed.
 *
 * Longer paths come first, so `GET /databases/status` is not read as
 * `GET /databases` followed by "/status".
 */

import { TOOL_NAMES } from "./tool-names.js";

const REST_TO_TOOL: [RegExp, string][] = [
	[/\bGET \/databases\/status(?:\?database=(?:\.\.\.|<database>))?/g, TOOL_NAMES.DATABASE_READINESS],
	[/\bGET \/databases\/collections\b/g, TOOL_NAMES.LIST_COLLECTIONS],
	[/\bDELETE \/databases\b(?!\/)/g, TOOL_NAMES.DATABASE_DELETE],
	[/\bGET \/databases\b(?!\/)/g, TOOL_NAMES.DATABASES],
	[/\bPOST \/byog\/query\b/g, TOOL_NAMES.GRAPH_QUERY],
	[/\bPOST \/query\b/g, TOOL_NAMES.QUERY],
	// The request field behind this server's `collections` argument.
	[/\bsub_tenant_ids\b/g, "`collections`"],
	// The request field behind this server's `overwrite` argument (OSS-205):
	// E9003 says "Set upsert=true to replace it".
	[/\bupsert=true\b/g, "`overwrite: true`"],
];

export function restHintsToTools(text: string): string {
	let out = text;

	for (const [pattern, tool] of REST_TO_TOOL) out = out.replace(pattern, tool);

	return out;
}
