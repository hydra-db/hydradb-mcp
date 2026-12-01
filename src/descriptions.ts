/**
 * Tool descriptions for the Hydra DB MCP server.
 * Kept in a separate file for easy editing and localisation.
 *
 * Every canonical tool (CONTRACT §3) and every deprecated alias has an entry.
 * Alias descriptions are prefixed with a DEPRECATED notice naming the canonical
 * replacement so the model prefers the new name.
 */

import { ALIAS_REPLACEMENTS, TOOL_NAMES } from "./tool-names.js";

// Shared parameter blurbs, reused across canonical tools and their aliases.
const PARAM = {
	acl: "Principals to answer as, for permission-aware search (RBAC). Each entry is an email, a `domain:<host>`, or a `group:<provider>:<id>`; results are limited to documents whose access list admits at least one of them. Omit it to search everything this API key can reach. An EMPTY list is treated exactly like omitting it, so it is not a way to ask for \"nobody\" — to restrict, name real principals. Pass the principals of the end user you are answering for; a principal the deployment does not recognise fails closed, matching only documents that carry no access list of their own. This scopes results, it does not authenticate anyone: whoever holds the key can name any principal.",
	query:
		"What you want to know, as a natural-language question or topic — this is semantic " +
		"search, so a full question beats keywords. Search for the CONCEPT, not the words " +
		"the user used: 'database migration decisions' will find a memory written as 'we " +
		"settled on Atlas for schema changes'.",
	query_kind:
		"Which context family to search: 'memory' for stored user memories, " +
		"'knowledge' for ingested documents and sources, or 'all' for both " +
		"(default: 'all'). On a UNIFIED database (see hydradb_databases) there is one " +
		"family only: leave unset or pass 'unified'; 'memory'/'knowledge' are refused there.",
	max_results:
		"Maximum CHUNKS to return (1-50, default: 10). Chunks, not whole memories or " +
		"documents — several chunks often come from one source. Raise to 20-30 for broad " +
		"coverage of a topic; drop to 3-5 when you want one specific fact and a small " +
		"response.",
	mode:
		"'thinking' (default) runs graph traversal and personalised reranking: a few " +
		"seconds, best recall — use it when the answer matters or the question is about " +
		"the user. 'fast' is plain semantic search and is markedly quicker — use it for a " +
		"lookup you expect to hit, or when issuing several queries in a row. 'auto' lets " +
		"Hydra DB pick based on the query.",
	query_source_ids:
		"Restrict the search to these source IDs, taken from hydradb_query or " +
		"hydradb_list. Turns a search into 'search inside these documents'. This is a " +
		"hard filter: if none of them match, the result is empty rather than widened.",
	query_titles:
		"Restrict the search to documents whose COMPLETE title exactly matches any value, " +
		"ignoring case. Use this when you know document names but not their source IDs. " +
		"The titles are resolved to source IDs first, then the normal semantic or keyword " +
		"query runs inside those sources. Repeat values in the array for several titles; " +
		"punctuation such as commas is part of the title. With source_ids, both filters " +
		"must match. No title match returns an empty result rather than widening. " +
		"hydradb_ingest stores text under its title plus \".md\" (\"Plan\" becomes " +
		"\"Plan.md\"), so each title is searched as given and with \".md\" added. " +
		"Pass the title used when saving, or the exact title a listing shows.",
	metadata_filters:
		"Exact-match filters over stored metadata, as {key: value}. Exact match only — " +
		"no ranges, no partial matches, no dates-since. Only useful for keys you know " +
		"exist, typically because you set them when ingesting.",
	num_related_chunks:
		"Adjacent chunks to attach to each match for surrounding context (default: 0). " +
		"Each one multiplies the response size, so use 1-2 only when snippets are " +
		"arriving mid-sentence; prefer hydradb_inspect when you want a whole source.",
	recency_bias:
		"How much to favour recently-updated sources when ranking, 0 to 1 " +
		"(default: 0, no recency preference, on a split database; a unified database " +
		"uses the server's default). Raise it for 'where does this stand " +
		"now' questions, where an older source can answer the words of the query " +
		"perfectly and still be superseded — 0.8-0.9 puts the current version on " +
		"top. Set it to 0 when the age of a source says nothing about whether it " +
		"is the right one. This re-RANKS; it never excludes older sources, so " +
		"check the dates in the results rather than assuming the top hit is current.",
	query_apps:
		"Search connector-ingested sources with app awareness. ON unless you pass " +
		"false: Hydra DB applies it whenever this is omitted. It matches exact IDs " +
		"(a ticket key such as REV-2933) and actors, reconstructs threads, and pulls " +
		"in linked, parent and child items that plain text matching misses — a Jira " +
		"comment is unhelpful without its issue, and a Slack reply without its " +
		"thread. Pass false only for corpora you uploaded directly, to save a little " +
		"latency.",
	collections:
		"Search SEVERAL collections at once, as a list of names. Use it when the " +
		"answer could live in more than one and you do not know which — otherwise " +
		"prefer a single `collection`, which is both faster and more precise. " +
		"Pass either this or `collection`, never both.",
	additional_context:
		"Deprecated alias for additional_graph_context; canonical wins, including an empty string.",
	alpha:
		"Hybrid balance between keyword and vector search: 0 is keyword only, 1 is " +
		"vector only, 'auto' lets Hydra DB choose (default: 0.8). Hybrid retrieval " +
		"only; an error with operator or query_by 'text'.",
	query_by:
		"Retrieval method: 'hybrid' (default) searches keyword and vector together; " +
		"'text' is keyword matching only. Setting operator implies 'text'.",
	query_forceful_relations:
		"Deprecated alias for query_explicit_relations. The canonical field wins, then follow_forceful_relations, including false.",
	temporal_reasoning:
		"Resolve time-based questions ('when', 'how long', 'as of') using dated facts " +
		"(default: true). Set false to skip it.",
	include_table_sql:
		"When a structured table answers the question, also return the SQL statement " +
		"that produced the rows. It is shown under 'SQL executed' and in " +
		"tabular_data.sql. Default: false.",
	table_limit:
		"Maximum rows in a table answer, 1 to 100 (default: 100). Applied after " +
		"aggregation and ordering.",
	response_format:
		"'structured' (default rendering) shows each chunk with its source id for " +
		"follow-up calls; 'markdown' returns Hydra DB's own Markdown rendering of the " +
		"results as-is, without per-chunk ids.",
	operator:
		"Switches this query to KEYWORD retrieval (query_by=text) and says how to " +
		"combine the terms: 'or' matches any, 'and' requires all, 'phrase' matches the " +
		"words together in order. Hydra DB accepts an operator only on keyword " +
		"retrieval, so setting it turns OFF the hybrid semantic search this tool " +
		"otherwise runs — the query stops matching paraphrases and matches the literal " +
		"words. Leave it unset for normal searches; set it only when the exact string " +
		"is the point, such as an error message, a config key, or an identifier. " +
		"Unset is not 'or': unset is semantic search.",
	expiry_seconds:
		"How long the download link stays valid, in seconds. Only meaningful with " +
		"mode 'url' or 'both'; ignored otherwise.",
	graph_context:
		"Include knowledge-graph relations (default: true). These are the entity paths — " +
		"(Alice)-[prefers]->(Tea) — that connect facts across separate memories, and they " +
		"often carry the answer the matching text alone does not. Set false only when you " +
		"want the raw matching text and nothing else.",
	follow_forceful_relations:
		"Deprecated alias for query_explicit_relations. Also return chunks whose sources were declared related at ingest (see " +
		"hydradb_ingest's forceful_relations), listed under FORCEFUL RELATIONS with " +
		"[R1]-style labels (default: true). Set false to get only what matched the query. " +
		"query_explicit_relations takes precedence, including explicit false.",
	text:
		"The information to store. Provide EXACTLY ONE of `text` or `turns` — passing " +
		"both is an error, and so is passing neither. Write it standalone: it must still " +
		"make sense months from now with no surrounding conversation, so resolve pronouns " +
		"and relative dates ('in March 2026', not 'last week').",
	ingest_kind:
		"What to write: 'memory' for a personal fact, preference or conversation " +
		"(default), or 'knowledge' to store a document as a searchable source. A `file` " +
		"is always knowledge. Memory-only options (turns, infer, user_name, " +
		"and source_id except with `file`) do not apply to knowledge and are rejected " +
		"rather than ignored.",
	title:
		"A short, specific label — always set it. This is the ONLY label shown next to " +
		"this entry in later hydradb_query results, so 'Deployment rollback policy' is " +
		"useful where a generic one tells you nothing. If omitted, a title is derived " +
		"from the first line of the text, which is rarely as good as one you choose.",
	source_id:
		"Optional identifier for this entry. Ingesting again with an existing source_id " +
		"REPLACES everything previously stored under it — it does not add to it. Use a fresh " +
		"id (or leave it unset) for each new fact, and reuse an id only when you deliberately " +
		"mean to overwrite, such as correcting a memory you saved earlier. Leave unset if unsure.",
	file:
		"A file to ingest as a knowledge document: PDF, Word (.doc/.docx), PowerPoint " +
		"(.ppt/.pptx), Excel/CSV, OpenDocument, Pages/Numbers/Keynote, images (OCR) or " +
		"text. Give `filename` with its real extension; the document's title is `title` if " +
		"you set it, else the filename. Pass EITHER `content_base64`, the file's bytes as base64, AT MOST 8 MB per file, " +
		"OR `path`, an absolute path to the file on this machine, AT MOST 50 MB, which " +
		"works on the local (stdio) server only; the hosted server cannot read your disk. " +
		"For a file above the inline limit, use the REST upload API or the local path option. Use instead of `text` and " +
		"`turns`; `source_id` sets the document's id and `overwrite` applies as usual.",
	overwrite:
		"Whether ingesting with an existing source_id may replace what is stored there " +
		"(default: true). Set false to have the server reject the write instead of " +
		"overwriting, when you expect to be creating something new.",
	metadata:
		"Key/value metadata to store with this entry, as {key: value}. These are the " +
		"keys hydradb_query's metadata_filters can match on later, so set them when you " +
		"expect to narrow by them — e.g. {\"project\": \"hydradb\", \"kind\": \"decision\"}.",
	additional_metadata:
		"Document metadata for knowledge ingestion, as {key: value}. Use it for descriptive " +
		"fields that should travel with the document but are not scalar query filters.",
	relations:
		"Explicit forceful relationships for a knowledge document, as {ids: [source_id], " +
		"properties?: {...}} in the Hydra DB ingest API format.",
	evidence_kind:
		"Provenance class for a knowledge document: assertion, record, said, done, " +
		"third_party, or inferred.",
	evidence_subject:
		"Stable handle for the entity that a knowledge document describes, such as " +
		"user:kiran@acme.com or team:finance.",
	custom_instructions:
		"Legacy memory extraction guidance, retained for existing callers. Maximum 4000 characters.",
	graph:
		"Caller-supplied graph for this item, as {entities, relations}. MCP keys the API " +
		"graph payload by the item's source_id and generates an id when needed.",
	items:
		"Batch of 1 to 100 same-kind items. Each item requires exactly one of text or " +
		"turns. Do not combine items with top-level text or turns.",
	app_knowledge:
		"Structured app items such as email, messages, tickets, pages, comments, or meetings. " +
		"Use text with kind knowledge for a plain document. App knowledge works only in split " +
		"databases. Each item can include its app fields and an access list.",
	app_acl:
		"Principals that can read this item. Omit acl for unrestricted access. Send " +
		'["__private__"] or [] for private storage; null is unrestricted. Re-ingest replaces the ' +
		"old access list. A normal API-key read with no acl filter still sees the item.",
	// The format is stated as the server's own, YYYY-MM-DD. This said "RFC3339",
	// which is a date-TIME format: a caller that followed it sent
	// "2026-08-17T00:00:00Z" and got 400 INVALID_INPUT back from /context/ingest.
	observation_date:
		'When the fact was true, as a calendar date YYYY-MM-DD (e.g. "2026-07-04") — ' +
		"distinct from when you stored it. Use it when saving something historical, so " +
		"recency reflects the fact rather than the write. The server stores a date and no " +
		"time of day: a date-time is truncated to its date part, and anything that is not " +
		"a date is rejected.",
	context_category:
		"A label YOU put on this entry: 'user_preference', 'business_knowledge', " +
		"'decision_trace', or 'auto' (the default, meaning no label). Nothing infers it, " +
		"so send a preference or a decision as text with the matching label; it comes " +
		"back as the enrichment kind in later hydradb_query results. UNIFIED databases " +
		"only; refused on a split database.",
	instructions:
		"Existing per-entry extraction-guidance carrier, retained for compatibility with callers using this field or its older bindings.",
	happened_at:
		'When the fact was true, as a calendar date YYYY-MM-DD (e.g. "2026-07-04"), ' +
		"distinct from when you stored it. The preferred name for `observation_date`; " +
		"pass one or the other, they mean the same thing. A date-time is kept as its " +
		"date part; anything that is not a date is rejected.",
	attributes:
		"Declared, filterable key/value attributes stored with this entry, as {key: " +
		"value}: the keys hydradb_query's filters can match on later, so set them when " +
		'you expect to narrow by them, e.g. {"project": "hydradb", "kind": "decision"}. ' +
		"The preferred name for `metadata`; pass one or the other, they mean the same thing.",
	custom_attributes:
		"Free-form key/value data stored with this entry and returned alongside it, " +
		"not filterable. Use `attributes` for anything you will filter on.",
	forceful_relations:
		"Source ids (context ids) this entry is explicitly related to, such as the " +
		"thread, ticket or document it belongs to. A later hydradb_query that returns " +
		"this entry can pull those in as FORCEFUL RELATIONS. Take the ids from hydradb_query, " +
		"hydradb_list or an earlier hydradb_ingest result; never invent one. UNIFIED " +
		"databases only; refused on a split database.",
	ingest_acl:
		"Principals that may read this entry: each an email, a `domain:<host>`, or a " +
		"`group:<provider>:<id>`. Omit it for an entry anyone holding the key may read. " +
		"Supported on unified context and split app_knowledge items. Legacy split memories, bare knowledge and files reject explicit ACLs rather than dropping them.",
	infer:
		"Enable additional memory enrichment (default: true). Set false only to skip " +
		"that additional enrichment; entity and graph extraction still run. This setting " +
		"does not disable the normal ingestion pipeline.",
	is_markdown:
		"Set true when `text` contains markdown (headings, lists, code fences) so Hydra DB " +
		"chunks on structure instead of splitting mid-section. Default false.",
	turns: "Array of conversation turns, each with a 'user' and 'assistant' field",
	user_name:
		"What to call the user in the stored conversation (default: 'User'). Set it when " +
		"you know their actual name, so extracted facts read as being about a person " +
		"rather than about an anonymous participant. Applies to `turns`; on a unified " +
		"database it also names the speaker of a `text` note.",
	kind:
		"Which family to list: 'memory' (stored memories), 'knowledge' (ingested " +
		"sources), or 'all' (both in one page, rendered as source rows). REQUIRED. " +
		"Use 'all' for a complete inventory in one pass; use 'memory' for memory ids and " +
		"titles (hydradb_inspect reads a memory's text).",
	source_ids:
		"Optional array of specific source IDs to filter by. If omitted, lists all sources.",
	list_external_id:
		"Look up a source by the id it has in its ORIGINATING system — a Confluence page id, " +
		"a Jira issue key, a Google Drive file id, or a GitHub owner/repo:path — rather than Hydra DB's own " +
		"source id. Use this when a user gives you a link or a provider id (e.g. a Confluence " +
		"URL ending in /pages/123456/...) and you need the one exact source it maps to. " +
		"Only valid with kind: knowledge. Exact match, case-sensitive. Pair with `provider` " +
		"when known; multiple sites or copies may still match, so inspect the returned candidates. " +
		"This resolves the Hydra DB source ids you then " +
		"pass to hydradb_inspect (to read it) or to hydradb_query `source_ids` (to search inside it).",
	list_parent_external_id:
		"List indexed DIRECT children of this originating-system parent id (not a Hydra DB source id). " +
		"Requires kind: knowledge, provider and connector_id to identify the originating site/account. Exact stored app_parent_id match; no live provider fetch. " +
		"Follow every page, then use each child's external_id as parent_external_id to enumerate descendants. " +
		"Missing or stale parent metadata means this is not proof of the complete provider hierarchy.",
	list_connector_id:
		"Exact connector instance ID stored in additional_metadata.connector_id; knowledge only. " +
		"Required for parent_external_id because provider IDs can repeat across sites/accounts. " +
		"Resolve the parent using external_id or url and copy its returned connector_id; never guess it. " +
		"For existing identity lookups this is optional: omitting it can return candidates from multiple connections.",
	list_url:
		"Look up a source by its exact original URL (the `url` stored at ingestion). Exact match " +
		"only — no prefix or partial. Use it when you have the full canonical link to a document. " +
		"Only valid with kind: knowledge. Prefer `external_id` when you have a provider id, " +
		"since URLs vary in trailing form. This does not open or fetch an arbitrary web URL.",
	list_provider:
		"Restrict the listing to one connector provider (e.g. \"confluence\", \"jira\", " +
		"\"google_drive\", \"github\"). Only valid with kind: knowledge. Most useful paired " +
		"with `external_id`; provider alone does not identify a unique source or site.",
	list_metadata:
		"Exact-match filter on each item's `metadata`, as {key: value} — the keys set at " +
		"ingest (e.g. {\"project\": \"hydradb\"}). Several keys must all match.",
	list_additional_metadata:
		"Exact-match filter on each item's `additional_metadata`, as {key: value} — the " +
		"per-document metadata connectors and ingest callers attach. Several keys must all match.",
	list_include_fields:
		"Return only these fields for each row, plus its id: title, type, description, note, " +
		"timestamp, relations, metadata, additional_metadata, context_category. Use it to see " +
		"metadata in the listing, or to keep rows small. Knowledge and 'all' listings only; " +
		"content is never listed, use hydradb_inspect for it.",
	list_group_threads:
		"Fold comment and reply rows under the item they belong to (a Jira issue's comments, " +
		"a Slack thread's replies), newest first, instead of listing each as its own row " +
		"(default false). Knowledge and 'all' listings only.",
	relations_id:
		"The item whose graph relations to read — the value shown as [id: …] in hydradb_query " +
		"or in [brackets] in hydradb_list output. Omit it to read the relations of the whole collection.",
	relations_kind:
		"Which graph to read: 'knowledge' (default) or 'memory'. The two graphs are separate.",
	relations_limit:
		"How many relations to return (1-200, default 50). The result says when more exist " +
		"and which `cursor` reads the next page.",
	relations_cursor:
		"Where to continue from: the `next_cursor` the previous call returned. Omit it for the first page.",
	page:
		"Which page of results to return, 1-indexed (default: 1). The response reports how " +
		"many of the total it showed; pass the next page to continue rather than assuming " +
		"the first page is everything.",
	page_size:
		"How many items to return per page (1-100). Defaults to the server's page size. " +
		"Raise it to see more at once; lower it to keep the response small.",
	detail:
		"How much of each matching chunk to return. 'compact' (default) trims each " +
		"chunk to its first ~600 characters and omits the surrounding-context blocks — " +
		"enough to judge relevance and pick a source to inspect. 'full' returns every " +
		"chunk whole; use it when the snippets are being cut off mid-answer. Either way " +
		"the response is capped; hydradb_inspect reads a source in slices of at most 20000 characters.",
	structured:
		"Also return full structured results alongside the text: resolved_scope and " +
		"sources with ready-made inspect_args/list_args. Required scope, warning and request-id metadata is always machine readable. Default false — the text already " +
		"carries every source id, collection and the scope, so leave this off when reading " +
		"the result; set it only when code consumes the fields.",
	fetch_source_id: "The source ID to fetch content for",
	subgraph_id:
		"The id of the item to start from — the value shown as [id: …] in hydradb_query results " +
		"or in [brackets] in hydradb_list output.",
	subgraph_kind:
		"Which family the id belongs to: 'knowledge' (default) or 'memory'. The two graphs are separate.",
	subgraph_depth:
		"How many hops to traverse from the item (default 5, max 10). 1 is its direct " +
		"links only; larger values reach further along threads and hierarchies.",
	subgraph_max_sources:
		"Cap on members returned (default 200). The result says when this clipped the traversal.",
	fetch_mode:
		"'content' (default) returns the text — normally what you want. 'url' returns a " +
		"short-lived presigned download link INSTEAD of the text, for binary sources or " +
		"when handing the user a download. 'both' returns text and link.",
	fetch_offset:
		"Character offset to start reading from (default: 0). Long sources are returned " +
		"in slices; the response says where it stopped and what offset to pass next.",
	fetch_limit:
		"Maximum characters of text to return (default and maximum: 20000). Lower it when " +
		"you only need the beginning of a long document.",
	delete_id: "A single ID to delete. Prefer `ids` when removing more than one.",
	delete_ids:
		"The IDs to delete. Accepts several at once — cleaning up N stale entries is " +
		"one call, not N. Each is reported separately, and the response says how many " +
		"were actually removed. This is irreversible.",
	delete_kind:
		"Which context family the ID belongs to: 'memory' or 'knowledge' (default: 'memory'). " +
		"On a UNIFIED database leave unset or pass 'unified'.",
	memory_id: "The ID of the memory to delete",
	database:
		"Database (tenant) to target for this request. Defaults to the database this " +
		"connection was set up with. Pass explicitly to work in another of the user's " +
		"databases; hydradb_databases lists them. A connection the user confined to one " +
		"database refuses any other name.",
	collection:
		"Collection (sub-tenant) to target. Defaults to the collection chosen for " +
		"this connection, if any. When the connection has NO default collection, " +
		"the workspace's own is used unless you name one — call " +
		"hydradb_list_collections to see the options and pass `collection` " +
		"(or `collections` on hydradb_query to search several at once) to be explicit.",
} as const;

/** Parameter blurbs for the BYOG graph tools. */
const GRAPH_PARAM = {
	query:
		"The Cypher to run: a read (MATCH/RETURN, traversal, aggregation) or a write in " +
		"the shapes this tool's description lists. Nodes carry an INTEGER `id` and go in " +
		"through `UNWIND $rows AS row MERGE (n {id: row.id}) SET n:Label, ...`; edges carry " +
		"an INTEGER `id` and go in through `UNWIND $edges AS e MATCH (a:Label {id: e.src}) " +
		"MATCH (b:Label {id: e.dst}) MERGE (a)-[:TYPE {id: e.id}]->(b)`; both are safe to " +
		"re-run. Then SET, REMOVE, DETACH DELETE and DELETE of a typed edge on matched " +
		"items. Write data as $parameters, not as string-concatenated literals, and alias " +
		"every returned expression (`RETURN n.name AS name`). Deletes are irreversible.",
	params:
		"Values referenced by $name in the query, as {name: value}. Always pass user data " +
		"this way rather than building it into the query text: parameters are bound safely " +
		"and keep query plans cacheable. Lists work too: `UNWIND $rows AS row` with " +
		'{"rows": [...]} is the supported way to write many nodes or edges in one call. ' +
		"Every `id` must be an integer.",
	database:
		"Graph database to run against. Defaults to the server's configured graph " +
		"database. This is a DIFFERENT namespace from the memory/knowledge database — a " +
		"query aimed at the wrong one reads an empty graph rather than failing.",
	collection:
		"Graph collection to run against. Defaults to the server's configured graph " +
		"collection. Each collection is an independent graph; a query sees exactly one " +
		"and never another's data.",
	max_rows:
		"Maximum rows to render in the response (default: 100). Caps what reaches the " +
		"conversation, not what the query computes — to actually limit the work, put " +
		"`LIMIT` in the Cypher.",
	action:
		'Which operation to perform: "create_database", "drop_collection", or ' +
		'"drop_database". The two drops are irreversible.',
	admin_database:
		"The graph database to create or drop, or the one containing the collection " +
		"being dropped. Defaults to the server's configured graph database — pass it " +
		"explicitly for any drop, so the target is stated rather than inherited.",
	admin_collection:
		'The collection to drop. Required for "drop_collection" and ignored otherwise.',
} as const;

function deprecated(alias: string, body: string): string {
	return `DEPRECATED — use \`${ALIAS_REPLACEMENTS[alias]}\` instead. ${body}`;
}

const SEARCH_BODY = `Search Hydra DB for anything the user has stored: memories (facts, preferences, decisions, past conversations) and ingested knowledge sources (documents, files, playbooks). Returns matching chunks with their source id, a relevance score, and knowledge-graph context — the entity paths and relations that connect facts across separate sources.

CALL THIS BEFORE ANSWERING whenever the answer could depend on the user's history, preferences, prior decisions, project details, or a document they have ingested — including when you are merely unsure. A query that returns nothing costs one call; answering from a blank slate costs the user a correction.

Searches both families by default. Every result carries \`[id: …]\` — pass it to hydradb_inspect for the full source, or to hydradb_delete to remove it.

Tickets and other work items (Jira, Linear, GitHub): put the key in the query ("what happened with REV-2933"). The named item comes first; the items linked to it follow, each with a \`Relation:\` line saying how (e.g. "REV-3158 linked_to REV-2933"), and the named item's \`Links:\` line lists its links, parent and children. To trace a chain — an epic to its child, the child to a linked epic, that epic to the ticket that records the outcome — query each linked key in turn instead of stopping at the first document that summarises the plan. When the Metadata line carries an item's url, status or dates, cite the url and prefer the latest resolved item for "what was decided"; when it does not, open the item with hydradb_inspect before relying on them.

Collections partition the database by use case. This connection's default (if it has one) is shown by hydradb_list_collections; when there is none, a search without \`collection\` covers every collection in the database (up to 10). Pass \`collection\`, or \`collections\` for several, to aim it where the answer should live.

On a UNIFIED database (see hydradb_databases) the result is the server-built context block, whole when it fits the response budget. Long bodies are shortened while ids, headings and citations remain. Compact detail limits body length. Results are numbered 1, 2, and so on; forceful relations (linked by the author at ingest, not matched by the query) are R1, R2; related facts (graph paths) are P1, P2. Each entry shows its Id, which is its source id. Cite them in brackets ([1], [R1], [P1]) when you use what they mark.

Examples:
  {"query": "how does the user prefer code review feedback"}
  {"query": "postgres connection pooling decision", "kind": "knowledge"}
  {"query": "deploy checklist", "mode": "fast", "max_results": 5}`;

const STORE_BODY = `Save information to Hydra DB so it outlives this session. Hydra DB extracts insights, preferences and knowledge-graph entities from what you store.

Provide EXACTLY ONE of:
  \`text\`  — a note, fact, decision, or document body
  \`turns\` — user/assistant pairs from a conversation
  \`items\` — 1 to 100 same-kind memory or document items in one API request
  \`app_knowledge\` — 1 to 100 structured app items with optional access lists
  \`file\`  — a PDF, Word, PowerPoint, spreadsheet or image file, ingested as knowledge (base64 up to 8 MB, or a local path up to 50 MB on the stdio server)
Combining these choices is an error. Each \`items\` entry requires exactly one of \`text\` or \`turns\`.

Save proactively: when the user states a preference, makes a decision, corrects you, or reveals a durable fact about themselves or their work, store it without being asked. Store the distilled fact rather than the raw exchange, and always set \`title\` — it is the only label shown next to this entry in later search results. Before saving something you suspect is already stored, query for it first rather than adding a near-duplicate.

Use \`app_knowledge\` for structured email, message, ticket, knowledge-base, comment, meeting, or custom records. This mode works only on split databases. Use plain \`text\` with \`kind: "knowledge"\` for unstructured documents.
Omit an app item's \`acl\` for unrestricted access. Use \`["__private__"]\` for private ingest or \`["__public__"]\` for public ingest. Re-ingesting an existing id without \`acl\` removes its previous access list; \`acl: []\` is refused.

Never store secrets, credentials, or anything the user asked you not to keep.

Examples:
  {"text": "Prefers tabs over spaces in every language; rejected two prettier configs that used spaces.", "title": "Indentation preference"}
  {"turns": [{"user": "let's go with Postgres", "assistant": "Agreed, I'll set up the schema."}], "title": "Datastore decision"}
  {"items": [{"text": "Deploy on Friday", "title": "Deadline"}, {"text": "Infra owns deploys", "additional_metadata": {"team": "infra"}}]}
  {"text": "# Runbook\\n\\nRestart order: api, worker, scheduler.", "kind": "knowledge", "title": "Restart runbook"}
  {"app_knowledge": [{"id": "slack-C1-1", "kind": "message", "fields": {"body": "Deploy is Friday"}, "acl": ["eng@acme.com"]}]}
  {"file": {"filename": "q3-plan.pdf", "content_base64": "JVBERi0xLjQK..."}}`;

const UPDATE_BODY = `Edit one existing context item without re-ingesting it. Take the item id from hydradb_query, hydradb_list, or hydradb_inspect; never guess an id.

\`database_metadata\` and \`additional_metadata\` MERGE the supplied keys into their existing maps. Database metadata keys must satisfy the collection's schema when it has one. Additional metadata is free-form.

\`acl\` REPLACES the complete access list rather than merging it. Send every principal that should retain access. Pass \`[]\` or \`null\` to make the item private. Pass [\"__public__\"] to make it available to every identified caller. Omit \`acl\` to leave access unchanged.

This write is idempotent. If the response reports a partial commit or search-index synchronization failure, retry the identical request to converge it.`;

const CONVERSATION_BODY =
	"Ingest one or more user-assistant conversation turns into Hydra DB memory. " +
	"Hydra DB will extract insights, preferences, and knowledge graph entities from the " +
	"conversation. Use this to store conversation history so it can be recalled later. " +
	"Each turn is a pair of user message and assistant response.";

const LIST_MEMORIES_BODY =
	"List all stored user memories in Hydra DB. Returns memory IDs and their content. " +
	"Use this to browse what has been stored, verify memories exist, or find memory IDs " +
	"for deletion.";

const LIST_SOURCES_BODY =
	"List all ingested sources in Hydra DB memory. Returns source IDs, titles, types, " +
	"and metadata. Use this to see what data sources have been ingested and to find " +
	"source IDs for fetching content.";

const SUBGRAPH_BODY = `Return the connected subgraph of ONE stored item: every item reachable from it through item-level links — explicit relations declared at ingest, the thread it belongs to, and parent/child hierarchy — traversed breadth-first up to \`depth\` hops. Use it after hydradb_query or hydradb_list when a single result is not enough and you need what surrounds it: the rest of a Slack thread, the replies under a ticket, the documents a page links to.

Each member carries its id, title, depth from the start item (0 is the item itself) and how it was reached: the mechanism (\`same_thread\`, \`parent\`, \`child\`, or a \`relates_to\` type such as \`reply_to\`) and the id of the member it was reached from, so the list is also a tree. Pass any member's id to hydradb_inspect for its full content. The response also lists the relations among the members and the structural graph around them — the entities, comments, attachments and people attached to each — but NOT the chunk-level entity relations hydradb_query returns; those are a different read.

An id nothing links to returns just that item. An unknown id returns an empty result, not an error. \`is_truncated\` means \`max_sources\` clipped the traversal; \`max_depth_reached\` says how far it got.

Read-only; never changes anything.`;

const RELATIONS_BODY = `Read the knowledge-graph relations Hydra DB extracted from stored content: (entity) —predicate→ (entity) triplets such as (Alice) —works_at→ (Acme), each with the passage that evidences it. Pass \`id\` for the relations of one item, or omit it for the whole collection.

Use it to see what the graph knows about a document or a collection as a whole. For "what do you know about X", use hydradb_query instead — it already attaches the relevant graph paths to its results. For the items connected to one item (its thread, replies, links), use hydradb_subgraph.

Results are paged, newest first. When \`has_more\` is true, pass \`next_cursor\` back as \`cursor\` for the next page. An item with no extracted relations returns an empty list, not an error.

Read-only; never changes anything.`;

const INSPECT_BODY = `Fetch the full original content of ONE stored item by its id. Use it after hydradb_query or hydradb_list when a truncated chunk or listing row is not enough and you need the whole document.

The id is the value shown as \`[id: …]\` in hydradb_query results and in [brackets] in hydradb_list output. Ids are not guessable — take one from those tools rather than constructing it.

Keep the returned database, collection and caller ACL on every follow-up; scope is never inherited from an earlier tool call. Long sources come back in slices of at most 20000 UTF-16 code units. Follow structured \`next_args\` (or the text offset) until \`has_more\` is false; \`complete\` means THIS response contains the whole text, not that earlier slices were read. A 125000-character source needs seven default-size calls. Each call re-fetches current content; compare \`content_sha256\` across slices and restart if it changes. Reading an index does not read the documents it links to. Binary sources are never inlined — you get their type and size, and \`mode: "url"\` returns a download link.`;

/**
 * The dialect notes every graph tool needs to state.
 *
 * Graph collections run on one of two engines while HydraDB moves them to the
 * newer one (ENG-3448). The newer engine refuses most general Cypher with a 400;
 * the older one runs it, with Neo4j semantics where the newer one keys nodes by
 * their `id`. Every shape listed here was probed on both and answers the same.
 */
const CYPHER_DIALECT = `HydraDB runs your Cypher verbatim and never rewrites it. Graph collections run on one of two engines, and HydraDB is moving them to the newer one. The shapes below give the same result on both. Outside them, a query can fail with a 400 on one engine (that changes nothing) and run with different results on the other.

WRITES:
  - Every node has a non-negative INTEGER \`id\`.
  - Nodes, created or updated: \`UNWIND $rows AS row MERGE (n {id: row.id}) SET n:Person, n.name = row.name\` with \`{"rows": [{"id": 1, "name": "Ada"}]}\`. Set exactly one label, in SET, not in the MERGE pattern. Safe to re-run. Running it for an existing \`id\` with another label adds that label.
  - One new node: \`CREATE (:Person {id: 1, name: 'Ada'})\`, only for an \`id\` that does not exist yet. An existing \`id\` fails on one engine and becomes a second node on the other.
  - Edges, one or many: \`UNWIND $edges AS e MATCH (a:Person {id: e.src}) MATCH (b:Person {id: e.dst}) MERGE (a)-[r:KNOWS {id: e.id}]->(b) SET r.since = e.since\` with \`{"edges": [{"id": 1, "src": 1, "dst": 2, "since": 2020}]}\`. Give every edge a non-negative INTEGER \`id\`: a re-run then adds nothing. Write the nodes first: when an endpoint is missing, one engine fails the whole batch and the other skips that row.
  - Updates on matched items: \`MATCH (n:Person {id: 1}) SET n.age = 31\`, \`REMOVE n.age\`, \`SET n:Engineer\`, or on an edge \`MATCH (:Person {id: 1})-[r:KNOWS]->(:Person {id: 2}) SET r.since = 2021\`.
  - Deletes: \`MATCH (n:Person {id: 3}) DETACH DELETE n\`, many nodes with \`UNWIND $rows AS row MATCH (n {id: row.id}) DETACH DELETE n\`, one edge with \`MATCH (:Person {id: 1})-[r:KNOWS]->(:Person {id: 2}) DELETE r\`, many with \`UNWIND $edges AS e MATCH (a {id: e.src})-[r:KNOWS]->(b {id: e.dst}) DELETE r\`. Always DETACH DELETE a node.
  Never write an edge together with its nodes, as in \`CREATE (:Person {id: 1})-[:KNOWS]->(:Person {id: 2})\`, \`MERGE (a:Person {id: 1})-[:KNOWS]->(b:Person {id: 2})\` or \`UNWIND $edges AS e CREATE (a {id: e.src})-[:KNOWS]->(b {id: e.dst})\`: one engine links the existing nodes, the other creates new nodes with the same \`id\`.
  Fail with a 400 on the newer engine: a node without an INTEGER \`id\`, a label in a batch MERGE pattern, \`MERGE\` of a lone node, \`CREATE ... RETURN ...\`, several patterns in one CREATE, a MATCH then CREATE or MERGE outside an UNWIND, \`SET n = $map\`, \`SET n += ...\`, \`FOREACH\`, writes inside \`CALL { ... }\`, and UNWIND of plain values in a write (send row maps). Do not send index or constraint statements: HydraDB does not need them.

READS that work on both: MATCH with labels and properties, typed traversal in either direction, variable-length paths (\`-[:KNOWS*1..3]->\`), several types (\`-[:KNOWS|MENTORS]->\`), WHERE (also \`IN\`, \`STARTS WITH\`, \`CONTAINS\`, \`IS NOT NULL\`), OPTIONAL MATCH, WITH, DISTINCT, ORDER BY/SKIP/LIMIT, UNION, count/sum/avg/min/max/collect, CASE, coalesce, \`type()\`, \`labels()\`, \`keys()\`, \`properties()\`, toUpper, toLower, parameters, map and list literals, \`CALL { WITH p ... }\` subqueries, and UNWIND of plain values (\`UNWIND $ids AS i MATCH (p:Person {id: i}) RETURN p.name AS name\` with \`{"ids": [1, 2]}\`).
  Has a relationship: \`MATCH (p:Person)-[:KNOWS]->() RETURN DISTINCT p.name AS name\`. Has none: \`MATCH (p:Person) OPTIONAL MATCH (p)-[r:KNOWS]->() WITH p, count(r) AS k WHERE k = 0 RETURN p.name AS name\`.
  Return properties, not whole nodes or edges (\`RETURN n.id AS id, n.name AS name\`). On the older engine a returned node's \`id\`, an edge's endpoints and \`id(n)\` are internal numbers, not your \`id\`. \`labels()\` lists a node's labels in a different order on each engine.
  Fail with a 400 on one engine: \`EXISTS { ... }\`, bare pattern predicates (\`WHERE (p)-[:KNOWS]->()\`), pattern comprehensions, \`exists()\`, \`shortestPath\`, \`length()\`, \`nodes()\`, \`relationships()\`, \`startNode()\`, \`endNode()\`, untyped relationships (\`(a)--(b)\`, \`()-[r]->()\`), UNWIND of maps in a read, and sum, avg or toString of \`id\`.

Rejected on both: procedure calls (\`CALL db.*\`, \`CALL apoc.*\`) and \`LOAD CSV\`. Pass data through \`params\`.
Do NOT use \`EXPLAIN\` or \`PROFILE\`: the newer engine refuses them, and the older one RUNS the query, writes included.`;

const GRAPH_SCOPE = `Queries run against exactly ONE collection — collections never see each other's data, so \`MATCH (n) RETURN count(n) AS c\` counts that collection's nodes and nothing else. \`database\` and \`collection\` default to the server's configured graph scope; pass them to target another.`;

const GRAPH_QUERY_BODY = `Run Cypher against a HydraDB graph collection — reads and writes alike. This is the graph database product: property graphs you model and own end to end, entirely separate from the memory/knowledge corpora that ${TOOL_NAMES.QUERY} searches.

Reads are what a graph is for — multi-hop traversal, variable-length paths, neighbourhood expansion, aggregation over relationships:
  MATCH (a:Person {name:$n})-[:KNOWS*1..4]->(reach) RETURN DISTINCT reach.name AS name
  MATCH (p:Person {name:$n})-[:KNOWS]->(nbr) RETURN nbr.name AS neighbor, count(*) AS c

Writes go through this same tool, in the shapes listed below:
  UNWIND $rows AS row MERGE (n {id: row.id}) SET n:Person, n.name = row.name
  UNWIND $edges AS e MATCH (a:Person {id: e.src}) MATCH (b:Person {id: e.dst}) MERGE (a)-[:KNOWS {id: e.id}]->(b)

THIS TOOL CAN DESTROY DATA. \`MATCH (n:Person) DETACH DELETE n\` empties a label and removes its relationships; it cannot be undone and there is no trash. Confirm with the user before running anything destructive they did not explicitly ask for, and write through the two batches above: a retried batch changes nothing, while a retried CREATE can duplicate.

Always pass user data through \`params\` rather than building it into the query string: parameters are bound safely and keep query plans cacheable.

ALIAS EVERYTHING you intend to read — \`RETURN n.name AS name\`. Unaliased expressions are keyed by their raw expression text.

Large results are silently truncated server-side, so paginate anything that could be big: \`ORDER BY ... SKIP $offset LIMIT $limit\`. Without ORDER BY, the rows you lose are arbitrary.

Collections auto-create on first write, so there is no create-collection call. A write with no RETURN succeeds with zero rows — that is success, not failure. Requests are capped at 256 KiB, so batch bulk loads (~500 rows per call is a good start).

${GRAPH_SCOPE}

${CYPHER_DIALECT}`;

const GRAPH_COLLECTIONS_BODY = `List the graph collections in a graph database. Each collection is an independent graph with its own nodes, relationships and schema.

Use it to discover what exists before querying, or to confirm a write created the collection you expected. Collections auto-create on first write, so a name missing here has simply never been written to.`;

const GRAPH_ADMIN_BODY = `Manage graph databases and collections. Pick one \`action\`:

  "create_database"  — create a graph database. Ready immediately, no provisioning wait. Fails if the name already exists.
  "drop_collection"  — drop ONE collection and all its data. Idempotent: dropping a collection that does not exist succeeds. The collection leaves the listing when the drop succeeds. A very large collection can need a retry: the call returns an error, and the next call resumes the drop. The storage is retained. Do not write to a collection while it is being dropped: a write that lands during the drop can survive it.
  "drop_database"    — drop EVERY collection in the database, and the database itself if it was created as a graph database.

The two drops are IRREVERSIBLE and there is no trash. Confirm with the user before either, and never infer one from a vague instruction — "clean up my graph" authorises nothing until the user has seen ${TOOL_NAMES.GRAPH_COLLECTIONS} output and named what should go.

There is no create-collection action: collections come into existence on their first write via ${TOOL_NAMES.GRAPH_QUERY}.`;

const DATABASES_BODY = `List the databases this connection can address, with the default marked. Use it before passing \`database\` to another tool, when the user asks which databases exist, or when a call was refused for naming a database this connection is confined to. If the list has one entry, that is the only database this connection may use.`;

/** The optional `database` of the database tools that default to the connection's own. */
export const DATABASE_PARAM = `Database name. Omit it to use this connection's default database. Use ${TOOL_NAMES.DATABASES} to discover valid names.`;

/** One metadata field, as both database_metadata_schema and add_fields take it. */
export const METADATA_FIELD_PARAMS = {
	name: "New metadata key. Required and immutable after creation. Use a stable snake_case name that callers can later use in exact-match metadata filters.",
	data_type: "Stored field type: BOOL, INT8, INT16, INT32, INT64, FLOAT, DOUBLE, VARCHAR, or JSON. Choose VARCHAR for text and set max_length when a smaller limit is useful.",
	max_length: "Maximum VARCHAR length in bytes. Use it only with data_type VARCHAR.",
	enable_match: "Enable exact-match filtering on this field. Set true for keys an agent will use in metadata_filters.",
	enable_dense_embedding: "Enable dense semantic search over this field. Use it only for natural-language text that should affect semantic retrieval.",
	enable_sparse_embedding: "Enable BM25 sparse search over this field. Use it for text where exact terms should affect ranking.",
};

/** Every connector tool names its connector the same way. */
export const CONNECTOR_ID_HELP = "Connector identifier from hydradb_connector_list.";

export const TOOL_DESCRIPTIONS = {
	// --- Canonical tools (CONTRACT §3) ---

	[TOOL_NAMES.DATABASES]: {
		title: "List Hydra DB Databases",
		description: DATABASES_BODY,
		params: {},
	},
	[TOOL_NAMES.DATABASE_CREATE]: {
		title: "Create a Hydra DB Database",
		description: `Create a database. Creation is asynchronous: after this accepts the request, poll ${TOOL_NAMES.DATABASE_READINESS} until ready_for_ingestion is true. An OAuth connection confined to named databases may create only a name already approved for that connection.`,
		params: {
			database: "New database name. Required. On a confined OAuth connection, this name must already be in hydradb_databases.",
			embeddings_dimension: "Embedding vector dimension. Omit it to use Hydra DB's default. Set it only when the embedding model requires a specific dimension.",
			database_metadata_schema: "Metadata fields to create with the database. Field names and types cannot later be removed, renamed, or changed.",
		},
	},

	[TOOL_NAMES.DATABASE_DELETE]: {
		title: "Delete a Hydra DB Database",
		description: `Permanently delete a database and all data inside it. This cannot be undone. Confirm the exact name with ${TOOL_NAMES.DATABASES}. The connection's own default database is refused because deleting it would break the active connection.`,
		params: { database: "Database to delete. Required. It cannot be this connection's default database." },
	},

	[TOOL_NAMES.DATABASE_READINESS]: {
		title: "Check Database Readiness",
		description: "Check database provisioning. Poll this after creating a database and wait for ready_for_ingestion before ingesting or querying.",
		params: { database: DATABASE_PARAM },
	},

	[TOOL_NAMES.DATABASE_SCHEMA_INSPECT]: {
		title: "Inspect Database Metadata Schema",
		description: "Read the metadata keys declared for a database. Use this before building metadata filters or adding fields, so you know the valid key names and stored types.",
		params: { database: DATABASE_PARAM },
	},

	[TOOL_NAMES.DATABASE_SCHEMA_UPDATE]: {
		title: "Update Database Metadata Schema",
		description: `Update a database metadata schema by adding fields. The update is additive only: existing fields cannot be deleted, renamed, or retyped. Read the current schema with ${TOOL_NAMES.DATABASE_SCHEMA_INSPECT} first and add only missing fields.`,
		params: {
			database: DATABASE_PARAM,
			add_fields: "One or more new metadata fields. Required. Repeating an existing field can fail with a conflict.",
		},
	},

	[TOOL_NAMES.DATABASE_STATS]: {
		title: "Get Database Statistics",
		description: "Get database-wide knowledge and memory row counts. Use it when the user asks how much data a database contains; unlike collection discovery, this tool fails if stats are unavailable.",
		params: { database: DATABASE_PARAM },
	},

	[TOOL_NAMES.QUERY]: {
		title: "Query Hydra DB",
		description: SEARCH_BODY,
		params: {
			acl: PARAM.acl,
			query: PARAM.query,
			kind: PARAM.query_kind,
			max_results: PARAM.max_results,
			mode: PARAM.mode,
			graph_context: PARAM.graph_context,
			follow_forceful_relations: PARAM.follow_forceful_relations,
			detail: PARAM.detail,
			structured: PARAM.structured,
			operator: PARAM.operator,
			source_ids: PARAM.query_source_ids,
			titles: PARAM.query_titles,
			metadata_filters: PARAM.metadata_filters,
			num_related_chunks: PARAM.num_related_chunks,
			recency_bias: PARAM.recency_bias,
			query_apps: PARAM.query_apps,
			additional_context: PARAM.additional_context,
			alpha: PARAM.alpha,
			query_by: PARAM.query_by,
			query_forceful_relations: PARAM.query_forceful_relations,
			temporal_reasoning: PARAM.temporal_reasoning,
			include_table_sql: PARAM.include_table_sql,
			table_limit: PARAM.table_limit,
			response_format: PARAM.response_format,
			database: PARAM.database,
			collection: PARAM.collection,
			collections: PARAM.collections,
		},
	},

	[TOOL_NAMES.INGEST]: {
		title: "Ingest into Hydra DB",
		// STORE_BODY already states the text/turns rule as "exactly one of". The
		// sentence that used to be appended here said "provide `turns` … rather
		// than `text`", which reads as a preference between two allowed options
		// and contradicts it.
		description: STORE_BODY,
		params: {
			text: PARAM.text.replace("`text` or `turns` — passing both", "`text`, `turns` or `file` — passing more than one"),
			kind: PARAM.ingest_kind,
			title: PARAM.title,
			source_id: PARAM.source_id,
			infer: PARAM.infer,
			is_markdown: PARAM.is_markdown,
			overwrite: PARAM.overwrite,
			metadata: PARAM.metadata,
			additional_metadata: PARAM.additional_metadata,
			relations: PARAM.relations,
			evidence_kind: PARAM.evidence_kind,
			evidence_subject: PARAM.evidence_subject,
			custom_instructions: PARAM.custom_instructions,
			graph: PARAM.graph,
			items: PARAM.items,
			app_knowledge: PARAM.app_knowledge,
			app_acl: PARAM.app_acl,
			observation_date: PARAM.observation_date,
			// The unified item's names (PRO-1618). `attributes` and `happened_at`
			// are the preferred names for `metadata` and `observation_date` and
			// work on every layout; the last three exist on a unified item only.
			attributes: PARAM.attributes,
			custom_attributes: PARAM.custom_attributes,
			happened_at: PARAM.happened_at,
			instructions: PARAM.instructions,
			context_category: PARAM.context_category,
			forceful_relations: PARAM.forceful_relations,
			acl: PARAM.ingest_acl,
			turns:
				"The conversation to ingest, oldest first, as [{user, assistant}, ...]. Provide " +
				"EXACTLY ONE of `text`, `turns` or `file` — passing more than one is an error, and so " +
				"is passing none. Use this when the exchange itself is worth preserving; when only the " +
				"conclusion matters, prefer `text` with the distilled fact.",
			user_name: PARAM.user_name,
			file: PARAM.file,
			record_type:
				"Optional schema for tables in an uploaded file (preview). Specify a name and fields " +
				"(e.g. {name: 'transaction', fields: {date: 'date', amount: 'number'}}), or reuse " +
				"a name already defined in this database. After indexing, call hydradb_inspect to " +
				"check validation results and PDF extraction coverage.",
			database: PARAM.database,
			collection: PARAM.collection,
		},
	},

	[TOOL_NAMES.UPDATE]: {
		title: "Update Hydra DB Context",
		description: UPDATE_BODY,
		params: {
			id:
				"The existing context id to edit. Copy it from hydradb_query, hydradb_list, or hydradb_inspect; never construct one.",
			database_metadata:
				"Keys to merge into database_metadata. Existing keys not named here stay unchanged. Keys must satisfy the collection schema when one exists.",
			additional_metadata:
				"Free-form keys to merge into additional_metadata. Existing keys not named here stay unchanged.",
			acl:
				"The complete replacement ACL. Pass all principals that should retain access. [] or null makes the item private; [\"__public__\"] makes it public to identified callers; omit acl to leave access unchanged.",
			database: PARAM.database,
			collection: PARAM.collection,
		},
	},

	[TOOL_NAMES.LIST]: {
		title: "List Hydra DB Context",
		description: `Enumerate what is stored in Hydra DB — every memory (type: "memory"), every knowledge source (type: "knowledge"), or both in one page (type: "all"). A split database requires an explicit selector because its corpora are separate. Omit the selector only for a verified unified database, which has one corpus. Deprecated kind remains accepted.

Use it for inventory questions ("what do you remember about me?", "which documents are indexed?") and to obtain ids. For "what do you know about X", use hydradb_query instead — listing everything and reading it is far more expensive and loses relevance ranking.

DIRECT LOOKUP BY PROVIDER ID OR EXACT URL: when the user gives a document's originating-system id or its full link (a Confluence page id such as the 123456 in .../pages/123456/..., a Jira key, a Drive file id, or the complete canonical URL), first use kind: "knowledge" with \`external_id\` (or \`url\`) to resolve matching sources, then hydradb_inspect the selected source or pass its id to hydradb_query \`source_ids\` to search within it. Both match EXACTLY: \`external_id\` is the stored provider id, \`url\` is the whole stored URL (no prefix, no partial, no URL normalization or live web fetch). Multiple selectors are combined with AND, not alternatives. Multiple sources may match: inspect the candidates rather than assuming uniqueness. These are identity lookups, not name search — there is no title/name selector here, so a document known only by its human title is still found with hydradb_query (semantic) or its \`titles\` filter, not with this tool.

Results are paginated. The response says how many of the total it showed and how to reach the rest; do not treat the first page as the whole store. An empty result for an \`external_id\`/\`url\` lookup means no visible matching source on this page in the resolved database/collection. Check the scope, page and exact stored identity; it does not by itself prove the document was never ingested. Keep the caller's ACL unchanged. A legacy provider-metadata mismatch may need a separate external-id-only diagnostic, but never silently discard a requested filter.

INDEXED DIRECT CHILDREN: pass \`parent_external_id\` (the provider parent ID, NOT its Hydra DB source ID), \`provider\` and \`connector_id\`, with kind: "knowledge". Resolve the parent first and copy its stored connector ID; provider alone does not namespace sites/accounts, and missing connector metadata cannot be guessed. Follow \`next_args\` while \`has_more\` is true, then use each returned child's \`children_args\` to enumerate descendants, tracking visited identities. This reads indexed parent metadata, not a live provider tree; missing/stale metadata or permissions can omit children. Existing external-ID/URL lookups without connector_id may return multiple candidates; never assume uniqueness. Preserve \`resolved_scope\` and caller ACL on every list/query/inspect call; there is no inherited last scope.

FILTERS AND SHAPE: \`metadata\` and \`additional_metadata\` narrow the listing to items whose stored metadata matches exactly ({key: value}, all keys must match). \`include_fields\` returns only the named fields for each row (use it to SEE metadata in the listing). \`group_threads\` folds comments and replies under the item they belong to instead of listing them as separate rows.

Memory rows come back as [id] content. Knowledge and "all" rows as [id] — title (type), with no content — pass an id to hydradb_inspect for the text.`,
		params: {
			acl: PARAM.acl,
			kind: PARAM.kind,
			source_ids: PARAM.source_ids,
			external_id: PARAM.list_external_id,
			parent_external_id: PARAM.list_parent_external_id,
			connector_id: PARAM.list_connector_id,
			url: PARAM.list_url,
			provider: PARAM.list_provider,
			page: PARAM.page,
			page_size: PARAM.page_size,
			metadata: PARAM.list_metadata,
			additional_metadata: PARAM.list_additional_metadata,
			include_fields: PARAM.list_include_fields,
			group_threads: PARAM.list_group_threads,
			database: PARAM.database,
			collection: PARAM.collection,
		},
	},

	[TOOL_NAMES.RELATIONS]: {
		title: "Hydra DB Graph Relations",
		description: RELATIONS_BODY,
		params: {
			id: PARAM.relations_id,
			kind: PARAM.relations_kind,
			limit: PARAM.relations_limit,
			cursor: PARAM.relations_cursor,
			acl: PARAM.acl,
			database: PARAM.database,
			collection: PARAM.collection,
		},
	},

	[TOOL_NAMES.SUBGRAPH]: {
		title: "Hydra DB Connected Subgraph",
		description: SUBGRAPH_BODY,
		params: {
			id: PARAM.subgraph_id,
			kind: PARAM.subgraph_kind,
			depth: PARAM.subgraph_depth,
			max_sources: PARAM.subgraph_max_sources,
			acl: PARAM.acl,
			database: PARAM.database,
			collection: PARAM.collection,
		},
	},

	[TOOL_NAMES.INSPECT]: {
		title: "Inspect Hydra DB Source",
		description: INSPECT_BODY,
		params: {
			acl: PARAM.acl,
			source_id: PARAM.fetch_source_id,
			mode: PARAM.fetch_mode,
			offset: PARAM.fetch_offset,
			limit: PARAM.fetch_limit,
			expiry_seconds: PARAM.expiry_seconds,
			database: PARAM.database,
			collection: PARAM.collection,
		},
	},

	[TOOL_NAMES.DELETE]: {
		title: "Delete from Hydra DB",
		description: `Permanently remove one memory or one knowledge source from Hydra DB by id. This cannot be undone; there is no trash.

Take the id from hydradb_query or hydradb_list — never guess one. Confirm with the user before deleting anything they did not name: "forget that I use vim" authorises deleting that memory; "clean up my memories" authorises nothing until they have seen the list.

\`kind\` must match the family the id belongs to. A knowledge source id passed with kind "memory" reports that nothing was deleted while the source is still there.`,
		params: {
			ids: PARAM.delete_ids,
			id: PARAM.delete_id,
			kind: PARAM.delete_kind,
			database: PARAM.database,
			collection: PARAM.collection,
		},
	},

	[TOOL_NAMES.LIST_COLLECTIONS]: {
		title: "List collections",
		description:
			"List the collections (sub-tenants) inside a database, with this connection's default marked and the database's corpus sizes. Collections partition a database by use case and are created implicitly when data is first ingested under a new name — so this is how you find out where to look or where to write.\n\n" +
			"When the connection has a default, calls use it unless you pass `collection`; an empty search result can still mean the data lives in another collection. When it has NO default, YOU decide the scope per request: pick the collection whose purpose matches the question, and on " +
			`${TOOL_NAMES.QUERY} pass \`collections\` to search several at once when the answer could ` +
			"live in more than one. Call it once when you need it; there is no need to call it before every request. Also use it before " +
			`${TOOL_NAMES.DELETE_COLLECTION} so you delete a name that actually exists.`,
		params: {
			database: PARAM.database,
		},
	},

	[TOOL_NAMES.DELETE_COLLECTION]: {
		title: "Delete a collection",
		description: `Permanently remove one collection and every memory, knowledge source, and graph node inside it. The parent database is left intact. This cannot be undone; there is no trash.

Confirm with the user before deleting a collection they did not name. Take the collection name from ${TOOL_NAMES.LIST_COLLECTIONS} — do not guess one.`,
		params: {
			collection:
				"The collection (sub-tenant) to delete. Required. Take it from " +
				`${TOOL_NAMES.LIST_COLLECTIONS}.`,
			database: PARAM.database,
		},
	},

	[TOOL_NAMES.FEEDBACK]: {
		title: "Send feedback about a query",
		description:
			"Record whether a hydradb_query result was actually useful. Correlated to that " +
			"query by its `request_id`, which hydradb_query prints at the end of its output — " +
			"copy it verbatim; it cannot be guessed or reconstructed.\n\n" +
			"Send this when a result was wrong, incomplete, or notably good, and when you know " +
			"what the right answer was: `ground_truth.answer` is the response a correct system " +
			"would have given, and `ground_truth.source_ids` are the sources that actually " +
			"contain it. Those are machine-checkable, so they are worth far more than prose — " +
			"they turn one submission into a retrieval judgement (did the query surface these, " +
			"at what rank, at all?).\n\n" +
			"Feedback never changes the result of the query it describes, and never alters " +
			"stored data. Send text, ground truth, or both — a submission with neither records " +
			"nothing and is refused.",
		params: {
			request_id: "The `request_id` of the query being rated, exactly as hydradb_query " +
				"printed it. A UUID. Required — feedback with no request to attach to is refused.",
			feedback: "What was wrong, missing, or good, in plain words. Be specific: \"the " +
				"top three chunks were about onboarding, not billing\" is actionable, \"bad " +
				"results\" is not. Up to 8000 characters.",
			rating: "Coarse signal alongside the text: positive, negative, or neutral. Optional " +
				"— leaving it off is its own state (prose with no rating) and is not the same as " +
				"rating it neutral.",
			ground_truth_answer: "The answer a correct system would have produced from the " +
				"retrieved context. Up to 8000 characters.",
			ground_truth_source_ids: "Ids of the sources that actually contain the answer — the " +
				"[id: …] values from query results. Up to 100; duplicates are dropped.",
			metadata: "Small string map of your own labels for later filtering, e.g. an eval run " +
				"name. Up to 20 entries.",
			database: PARAM.database,
			collection: PARAM.collection,
		},
	},

	[TOOL_NAMES.STATUS]: {
		title: "Check Hydra DB Indexing Status",
		description:
			"Check whether ingested sources have finished indexing. Ingestion is " +
			"asynchronous: hydradb_ingest returns as soon as the source is queued, and " +
			"the content is not searchable until indexing reaches a terminal state. " +
			"Use this after ingesting when you need to confirm the write landed — " +
			"an empty hydradb_query result shortly after an ingest usually means " +
			"'still indexing', not 'the save failed'.",
		params: {
			ids: "The source IDs to check, as returned by hydradb_ingest.",
			database: PARAM.database,
			collection: PARAM.collection,
		},
	},

	// --- BYOG graph tools (PRO-1681) ---

	[TOOL_NAMES.GRAPH_QUERY]: {
		title: "Query Graph (Cypher)",
		description: GRAPH_QUERY_BODY,
		params: {
			query: GRAPH_PARAM.query,
			params: GRAPH_PARAM.params,
			database: GRAPH_PARAM.database,
			collection: GRAPH_PARAM.collection,
			max_rows: GRAPH_PARAM.max_rows,
		},
	},

	[TOOL_NAMES.GRAPH_COLLECTIONS]: {
		title: "List Graph Collections",
		description: GRAPH_COLLECTIONS_BODY,
		params: {
			database: GRAPH_PARAM.database,
		},
	},

	[TOOL_NAMES.GRAPH_ADMIN]: {
		title: "Manage Graph Databases",
		description: GRAPH_ADMIN_BODY,
		params: {
			action: GRAPH_PARAM.action,
			database: GRAPH_PARAM.admin_database,
			collection: GRAPH_PARAM.admin_collection,
		},
	},

	// --- Connector lifecycle and resources (ENG-3341) ---

	[TOOL_NAMES.CONNECTOR_PROVIDER_LIST]: {
		title: "List Connector Providers",
		description:
			"List the connector providers HydraDB supports, such as slack, github, linear, notion, or gmail. Use hydradb_connector_provider_inspect for one provider's setup details.",
		params: {},
	},

	[TOOL_NAMES.CONNECTOR_PROVIDER_INSPECT]: {
		title: "Inspect Connector Provider",
		description:
			"Read one provider's setup guide and credential field schema. The schema describes fields only. Never put credential values in MCP tool arguments or chat.",
		params: {
			provider: "Provider identifier from hydradb_connector_provider_list, such as slack or gmail.",
		},
	},

	[TOOL_NAMES.CONNECTOR_LIST]: {
		title: "List Connectors",
		description:
			"List connected data sources visible to this connection. Database-confined OAuth connections only see connectors assigned to an allowed database; org-wide connectors with no database stay hidden.",
		params: {
			provider: "Optional provider identifier used to narrow the list.",
			include_health: "Set true to include current connector health and plan-limit information.",
		},
	},

	[TOOL_NAMES.CONNECTOR_INSPECT]: {
		title: "Inspect Connector",
		description:
			"Read one connector's configuration and lifecycle. Take connector_id from hydradb_connector_list; never invent it.",
		params: {
			connector_id: CONNECTOR_ID_HELP,
		},
	},

	[TOOL_NAMES.CONNECTOR_HEALTH]: {
		title: "Check Connector Health",
		description:
			"Explain connector and resource sync health in plain words. This separates current sync activity, the latest attempt, the last successful sync, retryability, required action, and permission warnings.",
		params: {
			connector_id: CONNECTOR_ID_HELP,
		},
	},

	[TOOL_NAMES.CONNECTOR_CONNECT]: {
		title: "Connect Provider",
		description:
			"Return the HydraDB dashboard link that securely connects one provider. This tool never accepts provider credentials and does not create the connector itself.",
		params: {
			provider: "Provider identifier from hydradb_connector_provider_list. The dashboard collects credentials outside model context.",
		},
	},

	[TOOL_NAMES.CONNECTOR_RECONNECT]: {
		title: "Reconnect Connector",
		description:
			"Return the HydraDB dashboard link for replacing one connector's provider credentials. Open it, then select Reconnect in the connector drawer. This tool never accepts or changes credentials.",
		params: {
			connector_id: CONNECTOR_ID_HELP,
		},
	},

	[TOOL_NAMES.CONNECTOR_UPDATE]: {
		title: "Update Connector Settings",
		description:
			"Update noncredential connector settings. To replace credentials, use hydradb_connector_reconnect.",
		params: {
			connector_id: CONNECTOR_ID_HELP,
			custom_instructions: "Connector-level ingestion instructions. Send an empty string to clear them.",
			sync_interval_seconds: "Scheduled sync interval in seconds. Send 0 to use the provider default.",
		},
	},

	[TOOL_NAMES.CONNECTOR_DELETE]: {
		title: "Delete Connector",
		description: "Permanently delete one connector and its configured resources. This action is irreversible.",
		params: { connector_id: CONNECTOR_ID_HELP },
	},

	[TOOL_NAMES.CONNECTOR_SYNC]: {
		title: "Start Connector Sync",
		description: "Start a connector sync. Use hydradb_connector_health to monitor the accepted run.",
		params: { connector_id: CONNECTOR_ID_HELP },
	},

	[TOOL_NAMES.CONNECTOR_PAUSE]: {
		title: "Pause Connector",
		description: "Pause scheduled and manual syncing for one connector.",
		params: { connector_id: CONNECTOR_ID_HELP },
	},

	[TOOL_NAMES.CONNECTOR_RESUME]: {
		title: "Resume Connector",
		description: "Resume syncing for one paused connector.",
		params: { connector_id: CONNECTOR_ID_HELP },
	},

	[TOOL_NAMES.CONNECTOR_DISCOVER]: {
		title: "Discover Connector Resources",
		description:
			"List resources available upstream in the connected provider account, whether or not they are added to HydraDB. Continue with next_cursor while has_more is true. Use hydradb_connector_resource_list for the resources already added.",
		params: {
			connector_id: CONNECTOR_ID_HELP,
			cursor: "Opaque next_cursor returned by the previous discovery page.",
			limit: "Maximum resources to request on this page, from 1 through 100.",
		},
	},

	[TOOL_NAMES.CONNECTOR_RESOURCE_LIST]: {
		title: "List Connector Resources",
		description:
			"List the resources already added to one connector. A database-confined OAuth connection only receives resources whose effective destination database is allowed. Use hydradb_connector_discover for what is available upstream.",
		params: {
			connector_id: CONNECTOR_ID_HELP,
		},
	},

	[TOOL_NAMES.CONNECTOR_RESOURCE_ADD]: {
		title: "Add Connector Resources",
		description:
			"Add one or more discovered resources to a connector and start syncing them. Resources not in the list stay unchanged. Sending a resource that is already added replaces its routing, access, metadata, and instructions with the values sent.",
		params: {
			connector_id: CONNECTOR_ID_HELP,
			resources: "Resources from hydradb_connector_discover to add. Each destination must be allowed by this connection.",
			resource_id: "Resource identifier from hydradb_connector_discover.",
			resource_type: "Provider resource type from discovery.",
			display_name: "Human-readable resource name.",
			database_override: "Optional destination database override.",
			collection_override: "Optional destination collection override.",
			acl: "Principals allowed to read synced objects. An empty list allows nobody.",
			custom_instructions: "Resource-specific ingestion instructions.",
			metadata: "Safe metadata merged into every synced object.",
			additional_metadata: "Safe additional metadata merged into every synced object.",
			sync_mode: "Use rescan to read the resource again, or new_only to continue from new records.",
			lookback_days: "Days of history for the first sync.",
			full_visibility_roles: "HubSpot roles whose members can see all records.",
			table_configs: "BigQuery table replication settings.",
		},
	},

	[TOOL_NAMES.CONNECTOR_RESOURCE_UPDATE]: {
		title: "Update Connector Resource",
		description:
			"Replace one resource's access rule or ingestion instructions. Access changes can change who reads indexed data.",
		params: {
			connector_id: CONNECTOR_ID_HELP,
			resource_id: "Resource identifier from hydradb_connector_resource_list.",
			acl: "Replacement access rule. An empty list allows nobody.",
			custom_instructions: "Replacement resource instructions. An empty string inherits connector instructions.",
		},
	},

	[TOOL_NAMES.CONNECTOR_RESOURCE_DELETE]: {
		title: "Delete Connector Resource",
		description: "Permanently remove one resource from a connector. This action is irreversible.",
		params: {
			connector_id: CONNECTOR_ID_HELP,
			resource_id: "Resource identifier from hydradb_connector_resource_list.",
		},
	},

	// --- Deprecated aliases ---

	[TOOL_NAMES.SEARCH]: {
		title: "Search Hydra DB Memory (deprecated)",
		description: deprecated(TOOL_NAMES.SEARCH, SEARCH_BODY),
		params: {
			query: PARAM.query,
			kind: PARAM.query_kind,
			max_results: PARAM.max_results,
			mode: PARAM.mode,
			graph_context: PARAM.graph_context,
			database: PARAM.database,
			collection: PARAM.collection,
		},
	},

	[TOOL_NAMES.STORE]: {
		title: "Store to Hydra DB Memory (deprecated)",
		description: deprecated(TOOL_NAMES.STORE, STORE_BODY),
		params: {
			text: PARAM.text,
			title: PARAM.title,
			source_id: PARAM.source_id,
			// These two were verbatim copies of the PARAM blurbs. A copy is how the
			// RFC3339 defect would survive being fixed in one place.
			metadata: PARAM.metadata,
			observation_date: PARAM.observation_date,
			infer: PARAM.infer,
			is_markdown: PARAM.is_markdown,
			overwrite: PARAM.overwrite,
			database: PARAM.database,
			collection: PARAM.collection,
		},
	},

	[TOOL_NAMES.INGEST_CONVERSATION]: {
		title: "Ingest Conversation (deprecated)",
		description: deprecated(TOOL_NAMES.INGEST_CONVERSATION, CONVERSATION_BODY),
		params: {
			turns: PARAM.turns,
			source_id:
				"Source identifier to group all turns from the same session together",
			user_name: PARAM.user_name,
			database: PARAM.database,
			collection: PARAM.collection,
		},
	},

	[TOOL_NAMES.LIST_MEMORIES]: {
		title: "List Memories (deprecated)",
		description: deprecated(TOOL_NAMES.LIST_MEMORIES, LIST_MEMORIES_BODY),
		params: {
			database: PARAM.database,
			collection: PARAM.collection,
		},
	},

	[TOOL_NAMES.LIST_SOURCES]: {
		title: "List Sources (deprecated)",
		description: deprecated(TOOL_NAMES.LIST_SOURCES, LIST_SOURCES_BODY),
		params: {
			source_ids: PARAM.source_ids,
			database: PARAM.database,
			collection: PARAM.collection,
		},
	},

	[TOOL_NAMES.FETCH_CONTENT]: {
		title: "Fetch Source Content (deprecated)",
		description: deprecated(TOOL_NAMES.FETCH_CONTENT, INSPECT_BODY),
		params: {
			source_id: PARAM.fetch_source_id,
			mode: PARAM.fetch_mode,
			offset: PARAM.fetch_offset,
			limit: PARAM.fetch_limit,
			database: PARAM.database,
			collection: PARAM.collection,
		},
	},

	[TOOL_NAMES.DELETE_MEMORY]: {
		title: "Delete Memory (deprecated)",
		description: deprecated(
			TOOL_NAMES.DELETE_MEMORY,
			"Delete a specific user memory from Hydra DB by its memory ID. This action is irreversible.",
		),
		params: {
			memory_id: PARAM.memory_id,
			database: PARAM.database,
			collection: PARAM.collection,
		},
	},
} as const;

export const SERVER_INSTRUCTIONS = `Hydra DB is the user's persistent memory across sessions. It holds two separate families: memory (facts, preferences, decisions, past conversations) and knowledge (ingested documents and sources). ${TOOL_NAMES.QUERY} searches both together.

WHEN TO USE IT

- Before answering anything that could depend on the user's history, preferences, prior decisions, project details, or a document they have ingested, call ${TOOL_NAMES.QUERY} FIRST — including when you are merely unsure. One query at the start of a task is cheap; answering from a blank slate costs the user a correction. Never ask the user to repeat something Hydra DB may already hold.
- After the user states a preference, makes a decision, corrects you, or reveals a durable fact about themselves or their work, call ${TOOL_NAMES.INGEST} to save it without being asked. Save the distilled fact, not the transcript: "prefers pnpm over npm in every repo", not "user said maybe we should try pnpm".
- Never store secrets, credentials, one-off task chatter, or anything the user asked you not to keep.
- When a query's results were wrong or missed something you later found — and when the user tells you the answer was wrong — call ${TOOL_NAMES.FEEDBACK} with that query's request_id. This is how retrieval gets measured against real traffic rather than a benchmark; a wrong answer nobody reports is a wrong answer that stays.
- "Remember this" maps to ${TOOL_NAMES.INGEST}, "forget that" to ${TOOL_NAMES.DELETE}, and "what do you know about me" to ${TOOL_NAMES.QUERY} — do not answer that last one from the current conversation alone.

THE TOOLS

- ${TOOL_NAMES.QUERY} — semantic search across memory and knowledge, with knowledge-graph context. Your default read. Every result carries an id.
- ${TOOL_NAMES.INGEST} — write. Send one note, document, conversation, file, structured app batch, or up to 100 same-kind entries through 'items'.
- ${TOOL_NAMES.UPDATE} — idempotent write. Merge metadata or replace the complete ACL of one existing item by id.
- ${TOOL_NAMES.LIST} — the full inventory of ONE family. Use it for "what do you have?"; for "what do you know about X" use ${TOOL_NAMES.QUERY} instead.
- ${TOOL_NAMES.INSPECT} — the complete original content of one source you already have an id for.
- ${TOOL_NAMES.DELETE} — irreversible removal of one item by id.
- ${TOOL_NAMES.STATUS} — whether an ingested source has finished indexing. Ingestion is asynchronous, so a query issued straight after a save can legitimately return nothing.
- ${TOOL_NAMES.RELATIONS} — the knowledge-graph relations extracted from one item, or from a whole collection, page by page.
- ${TOOL_NAMES.SUBGRAPH} — everything connected to one item you already have an id for: the rest of its thread, its replies, its parents and children, the items it links to. Reach for it when one result is not enough and you need what surrounds it.
- ${TOOL_NAMES.DATABASES} — which databases this connection can address, with the default marked. Every tool takes an optional \`database\`; call this before naming one, or when a call was refused because the user confined this connection to a single database.
- ${TOOL_NAMES.DATABASE_CREATE} — create a database with an optional metadata schema and embedding dimension, then poll ${TOOL_NAMES.DATABASE_READINESS}.
- ${TOOL_NAMES.DATABASE_DELETE} — irreversibly delete a database. It refuses this connection's default database.
- ${TOOL_NAMES.DATABASE_READINESS} — check whether database provisioning finished and ingestion can start.
- ${TOOL_NAMES.DATABASE_SCHEMA_INSPECT} — read the metadata keys and types a database accepts.
- ${TOOL_NAMES.DATABASE_SCHEMA_UPDATE} — add fields to a database's metadata schema. Fields cannot be removed or retyped.
- ${TOOL_NAMES.DATABASE_STATS} — read database-wide knowledge and memory row counts.
- ${TOOL_NAMES.LIST_COLLECTIONS} — the collections inside a database, with this connection's default marked. Call it before choosing a collection when the connection has no default.
- ${TOOL_NAMES.FEEDBACK} — report whether a query's results were actually useful, using the request_id that query printed. Say what the right answer was (\`ground_truth_answer\`) or which sources held it (\`ground_truth_source_ids\`) when you know — that is machine-checkable and worth far more than prose. It records a signal; it never changes the query's result or the stored data.
- ${TOOL_NAMES.DELETE_COLLECTION} — irreversible removal of one collection and everything in it. Confirm first. Take the name from ${TOOL_NAMES.LIST_COLLECTIONS}.

CONNECTORS

- ${TOOL_NAMES.CONNECTOR_PROVIDER_LIST} — the connector providers HydraDB supports.
- ${TOOL_NAMES.CONNECTOR_PROVIDER_INSPECT} — one provider's setup guide and credential field schema. Never send credential values through MCP.
- ${TOOL_NAMES.CONNECTOR_LIST} — connected data sources visible to this connection.
- ${TOOL_NAMES.CONNECTOR_INSPECT} — one connector's configuration and lifecycle.
- ${TOOL_NAMES.CONNECTOR_HEALTH} — plain-language connector and resource sync health.
- ${TOOL_NAMES.CONNECTOR_CONNECT} — secure dashboard link for connecting a provider. Never paste credentials into a tool.
- ${TOOL_NAMES.CONNECTOR_RECONNECT} — secure dashboard link for replacing a connector's credentials.
- ${TOOL_NAMES.CONNECTOR_UPDATE} — noncredential connector settings. This tool never accepts provider credentials.
- ${TOOL_NAMES.CONNECTOR_DELETE} — irreversible connector deletion. Confirm first.
- ${TOOL_NAMES.CONNECTOR_SYNC} — start a connector sync, then monitor it with ${TOOL_NAMES.CONNECTOR_HEALTH}.
- ${TOOL_NAMES.CONNECTOR_PAUSE} — pause connector syncing.
- ${TOOL_NAMES.CONNECTOR_RESUME} — resume connector syncing.
- ${TOOL_NAMES.CONNECTOR_DISCOVER} — resources available upstream in a connector's provider account.
- ${TOOL_NAMES.CONNECTOR_RESOURCE_LIST} — resources already added to a connector.
- ${TOOL_NAMES.CONNECTOR_RESOURCE_ADD} — add discovered resources with allowed destinations and start syncing them. Unlisted resources remain unchanged.
- ${TOOL_NAMES.CONNECTOR_RESOURCE_UPDATE} — replace one resource's access rule or ingestion instructions.
- ${TOOL_NAMES.CONNECTOR_RESOURCE_DELETE} — irreversible resource removal. Confirm first.

Ids flow between these: ${TOOL_NAMES.QUERY}, ${TOOL_NAMES.LIST} and ${TOOL_NAMES.SUBGRAPH} emit them; ${TOOL_NAMES.INSPECT}, ${TOOL_NAMES.UPDATE}, ${TOOL_NAMES.DELETE}, ${TOOL_NAMES.RELATIONS}, ${TOOL_NAMES.STATUS} and ${TOOL_NAMES.SUBGRAPH} accept them. Never invent one.

COLLECTIONS — WHO DECIDES THE SCOPE

Collections partition each database by use case, and a call sees only the collection it names. This connection either has a default collection or it does not, and the two behave differently:

- With a default: every call uses it unless you pass \`collection\`. An empty result can still mean the data lives in ANOTHER collection — ${TOOL_NAMES.LIST_COLLECTIONS} lists them.
- Without a default (the user chose "All collections"): a search that names no collection covers every collection in the database, up to 10; past that it runs in the workspace default and says so. Narrow it when the question clearly belongs to one: call ${TOOL_NAMES.LIST_COLLECTIONS} once, choose the collection whose purpose matches, and pass \`collection\`, or \`collections\` on ${TOOL_NAMES.QUERY} for several. For WRITES always pass \`collection\` explicitly, so data lands where you intend.

Never guess a collection name you have not seen — list first, then name one.

THE GRAPH TOOLS (a separate product surface)

Hydra DB also runs property graphs the user models and owns end to end, queried in Cypher. These are NOT the same store as the memory and knowledge above, and nothing crosses between them: ${TOOL_NAMES.QUERY} cannot see graph data, and ${TOOL_NAMES.GRAPH_QUERY} cannot see memories.

- ${TOOL_NAMES.GRAPH_QUERY} — Cypher, reads and writes alike: traversal, paths, neighbourhoods, aggregation, CREATE/MERGE/SET/DELETE. It can destroy data, so confirm before running anything destructive the user did not ask for.
- ${TOOL_NAMES.GRAPH_COLLECTIONS} — which graphs exist in a graph database.
- ${TOOL_NAMES.GRAPH_ADMIN} — create a graph database, drop a collection, drop a database. Irreversible; confirm first.

Choose by the question, not the vocabulary: "what has the user told me about X" is ${TOOL_NAMES.QUERY}; "how is X connected to Y in my graph" is ${TOOL_NAMES.GRAPH_QUERY}. If the user has written Cypher, or speaks of nodes, labels, relationships and traversals they themselves created, they mean the graph tools.

Working against an unfamiliar collection, discover its structure by querying it (\`MATCH (n) UNWIND labels(n) AS l RETURN l, count(*) AS c ORDER BY l\`) rather than guessing labels, which yields empty results that look like missing data.

HYDRADB_API_KEY is required; HYDRADB_DATABASE is an optional default. Database discovery and creation work without it; scoped tools require a per-call database when no default exists. The graph tools additionally read HYDRADB_GRAPH_DATABASE and HYDRADB_GRAPH_COLLECTION for their default scope, and can be disabled with HYDRADB_MCP_GRAPH_TOOLS=0. The database management tools (create, delete, readiness, stats and the two metadata schema tools) can be disabled with HYDRADB_MCP_DATABASE_TOOLS=0; ${TOOL_NAMES.DATABASES} stays.`;
