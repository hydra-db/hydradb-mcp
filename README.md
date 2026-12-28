# Hydra DB — MCP Server

MCP (Model Context Protocol) server for [Hydra DB](https://hydradb.com?utm_source=github&utm_medium=readme&utm_campaign=hydradb-mcp), the state-of-the-art agentic memory. Provides tools for storing, recalling, and managing memories with knowledge-graph enriched context.

Run it two ways, same tools either way:

- **Local (stdio)** — each client starts the server with `npx -y @hydradb/mcp@latest`. No server to operate; credentials live in the client's config. This is the default and everything below the [Configuration](#configuration) section documents it.
- **Remote (HTTP)** — one hosted process behind a URL like `https://mcp.hydradb.com` that many clients point at, with nothing to install. See [**Remote / hosted server**](#remote--hosted-server).

Upgrading from 1.9.x or older? See [Upgrading from 1.9.x or older](#upgrading-from-19x-or-older).

## Set up with a coding agent

The fastest way to set up HydraDB, with no account or API key first. Tell Claude Code, Codex, Cursor or another coding agent:

```text
Set up HydraDB in this project by following https://docs.hydradb.com/get-started/prompt.md
```

Or run the setup tool yourself with `npx -y @hydradb/setup@latest init --agent claude-code` (or `codex`, `cursor`, `vscode`, `gemini`, `generic`). It creates a database and a key for the project, and connects your agent. Sign in to your HydraDB account, or start without one on a claimable database and claim it later to keep it. It also adds this MCP server, so there is nothing else to install.

## Available Tools

| Tool | What it does |
|---|---|
| `hydradb_query` | Search memories and knowledge together, with knowledge-graph context |
| `hydradb_ingest` | Save a note, a document, or a conversation |
| `hydradb_update` | Merge metadata or replace the access list of one existing item |
| `hydradb_list` | Enumerate what is stored — memories, knowledge sources, or both in one page |
| `hydradb_inspect` | Fetch one source's full content by id |
| `hydradb_delete` | Remove one or more items by id, irreversibly |
| `hydradb_status` | Check whether an ingested source has finished indexing |
| `hydradb_subgraph` | Everything connected to one item — its thread, replies, parents, children, links |
| `hydradb_relations` | The knowledge-graph relations of one item or a whole collection, page by page |
| `hydradb_feedback` | Report whether a query's results were useful, by its `request_id` |
| `hydradb_databases` | List databases this connection can address |
| `hydradb_database_create` | Create a database with an optional metadata schema and embedding dimension |
| `hydradb_database_delete` | Delete a database irreversibly |
| `hydradb_database_readiness` | Check whether database provisioning finished |
| `hydradb_database_stats` | Read database-wide knowledge and memory row counts (a row is a chunk, not a document) |
| `hydradb_database_schema_inspect` | Read the metadata fields declared for a database |
| `hydradb_database_schema_update` | Add fields to a database metadata schema (additive only) |
| `hydradb_list_collections` | List collections inside a database |
| `hydradb_delete_collection` | Delete one collection irreversibly |

Ids flow between these: `hydradb_query`, `hydradb_list` and `hydradb_subgraph` emit them;
`hydradb_inspect`, `hydradb_update`, `hydradb_delete`, `hydradb_status`, `hydradb_subgraph` and `hydradb_relations` accept them.

### Connector tools

| Tool | What it does |
|---|---|
| `hydradb_connector_provider_list` | List the connector providers HydraDB supports |
| `hydradb_connector_provider_inspect` | Read one provider's setup guide and credential field schema |
| `hydradb_connector_list` | List connected sources, optionally with health |
| `hydradb_connector_inspect` | Read one connector's configuration and lifecycle |
| `hydradb_connector_health` | Explain connector and resource sync health in plain words |
| `hydradb_connector_connect` | Return a secure dashboard link for connecting a provider |
| `hydradb_connector_reconnect` | Return a secure dashboard link for replacing a connector's credentials |
| `hydradb_connector_update` | Update noncredential connector settings |
| `hydradb_connector_delete` | Permanently delete a connector |
| `hydradb_connector_sync` | Start a connector sync |
| `hydradb_connector_pause` | Pause connector syncing |
| `hydradb_connector_resume` | Resume connector syncing |
| `hydradb_connector_discover` | Discover resources available upstream in a connected provider account |
| `hydradb_connector_resource_list` | List resources already added to a connector |
| `hydradb_connector_resource_add` | Add one or more discovered resources and start syncing them |
| `hydradb_connector_resource_update` | Replace one resource's ACL or instructions |
| `hydradb_connector_resource_delete` | Permanently remove one resource from a connector |

The names follow the connector section of `CONTRACT.md`: noun first, verb last, the same
words the CLI (`hydradb connector resource add`) and the plugin
(`/hydradb:connector-resource-add`) use.

Connector tools are on by default. While the org has no connector, `tools/list`
shows only the four that start one (`hydradb_connector_provider_list`,
`hydradb_connector_provider_inspect`, `hydradb_connector_list` and
`hydradb_connector_connect`); the other 13 act on an existing connector, so they
are left out to keep the tool list small. They stay callable, and a stdio client
is told to list the tools again when `hydradb_connector_list` finds a new
connector. Set `HYDRADB_MCP_CONNECTOR_TOOLS=1` to always list all 17, or `0` to
withhold the whole family. A confined OAuth connection sees only connectors
assigned to an allowed database and collection. Connectors with no destination stay
hidden, and every by-ID read checks the connector before reading status,
discovery, or resources. Resource listings also check each resource's
`database_override` and `collection_override`, then inherit the connector destination.

Connector endpoints cannot enforce database or collection grants atomically with a
mutation. Write tools therefore fail closed for every database- or collection-confined
OAuth connection and send no connector API request. Use an organization-wide
connection for connector mutations. Connector deletion, connector settings, resource
add, resource updates, and resource deletion are marked destructive; resource add is
also non-idempotent because it can start time-relative work. Sync, pause, and resume
are non-destructive writes. Resource add updates the submitted resources; unlisted
resources remain unchanged.

The provider-detail tool returns credential **schema metadata**, not credential
values. Do not paste provider credentials into chat or any MCP tool argument.
Defaults, examples, constants, and unknown schema extensions are removed before
the schema reaches model context. `hydradb_connector_connect` accepts only a
provider and returns `/connectors?connect=<provider>`. `hydradb_connector_reconnect`
authorizes the connector and returns `/connectors?open=<connector_id>`; open the
drawer and select **Reconnect**.
Both flows set `completed: false` because the dashboard, not MCP, performs the
credential-bearing request. `HYDRADB_OAUTH_ISSUER` selects the dashboard origin
for both completion links and defaults to `https://dashboard.hydradb.com`.

### Graph tools (Cypher)

Hydra DB also runs **property graphs you model and own end to end**, queried in [Cypher](https://docs.hydradb.com/essentials/v2/bring-your-own-graph?utm_source=github&utm_medium=readme&utm_campaign=hydradb-mcp). This is a different product surface from the memory and knowledge above, and nothing crosses between them: `hydradb_query` cannot see graph data, and `hydradb_graph_query` cannot see memories.

| Tool | What it does |
|---|---|
| `hydradb_graph_query` | Run Cypher — reads **and** writes |
| `hydradb_graph_collections` | List the graphs in a graph database |
| `hydradb_graph_admin` | Create a graph database; drop a collection or a database |

`hydradb_graph_query` is annotated `destructiveHint`, because it runs arbitrary Cypher and `DELETE` is as reachable through it as `MATCH`. There is deliberately **no** separate read-only Cypher tool and **no read-only mode**: both would mean classifying Cypher text client-side to decide what to refuse, which is a heuristic — a promise the server can keep and a client cannot. This server does not inspect your query at all; it sends it and reports what HydraDB says. To lock the graph surface down, withhold the tools (below) — that is a real guarantee.

```jsonc
// Everyone Alice knows within four hops
{"query": "MATCH (a:Person {name:$n})-[:KNOWS*1..4]->(r) RETURN DISTINCT r.name AS name",
 "params": {"n": "Alice"}}

// Bulk node upsert, re-runnable after a failure (integer ids, one label set with SET)
{"query": "UNWIND $rows AS row MERGE (n {id: row.id}) SET n:Person, n.name = row.name",
 "params": {"rows": [{"id": 1, "name": "Alice"}, {"id": 2, "name": "Bob"}]}}

// Edges between those nodes (integer edge ids, re-runnable after a failure)
{"query": "UNWIND $edges AS e MATCH (a:Person {id: e.src}) MATCH (b:Person {id: e.dst}) MERGE (a)-[r:KNOWS {id: e.id}]->(b) SET r.since = e.since",
 "params": {"edges": [{"id": 1, "src": 1, "dst": 2, "since": 2020}]}}
```

**Supported Cypher.** Graph collections run on one of two engines, and HydraDB is moving them to the newer one. The shapes below give the same result on both. Outside them, a query can fail with a 400 on one engine, which changes nothing and fails identically on retry, and run with different results on the other.

Writes:

- Every node has a non-negative **integer** `id`.
- Nodes, created or updated: `UNWIND $rows AS row MERGE (n {id: row.id}) SET n:Person, n.name = row.name`. Set exactly one label, in `SET`, not in the `MERGE` pattern. Safe to re-run. Running it for an existing `id` with another label adds that label.
- One new node: `CREATE (:Person {id: 1, name: 'Ada'})`, only for an `id` that does not exist yet. An existing `id` fails on one engine and becomes a second node on the other.
- Edges, one or many: `UNWIND $edges AS e MATCH (a:Person {id: e.src}) MATCH (b:Person {id: e.dst}) MERGE (a)-[r:KNOWS {id: e.id}]->(b) SET r.since = e.since`. Give every edge a non-negative **integer** `id`: a re-run then adds nothing. Write the nodes first: when an endpoint is missing, one engine fails the whole batch and the other skips that row.
- Updates on matched items: `MATCH (n:Person {id: 1}) SET n.age = 31`, `REMOVE n.age`, `SET n:Engineer`, or on an edge `MATCH (:Person {id: 1})-[r:KNOWS]->(:Person {id: 2}) SET r.since = 2021`.
- Deletes: `MATCH (n:Person {id: 3}) DETACH DELETE n`, many nodes with `UNWIND $rows AS row MATCH (n {id: row.id}) DETACH DELETE n`, one edge with `MATCH (:Person {id: 1})-[r:KNOWS]->(:Person {id: 2}) DELETE r`, many with `UNWIND $edges AS e MATCH (a {id: e.src})-[r:KNOWS]->(b {id: e.dst}) DELETE r`. Always `DETACH DELETE` a node.
- Never write an edge together with its nodes, as in `CREATE (:Person {id: 1})-[:KNOWS]->(:Person {id: 2})`, `MERGE (a:Person {id: 1})-[:KNOWS]->(b:Person {id: 2})` or `UNWIND $edges AS e CREATE (a {id: e.src})-[:KNOWS]->(b {id: e.dst})`: one engine links the existing nodes, the other creates new nodes with the same `id`.
- Fail with a 400 on the newer engine: a node without an integer `id`, a label in a batch `MERGE` pattern, `MERGE` of a lone node, `CREATE ... RETURN ...`, several patterns in one `CREATE`, a `MATCH` then `CREATE` or `MERGE` outside an `UNWIND`, `SET n = $map`, `SET n += ...`, `FOREACH`, writes inside `CALL { ... }`, and `UNWIND` of plain values in a write (send row maps). Constraints and `FULLTEXT` or `VECTOR` indexes are refused on the newer engine.
- **Index the key before a bulk load:** send `CREATE INDEX FOR (n:Person) ON (n.id)` once per label. Both engines accept it (the newer one indexes every property itself and treats it as a no-op); a second run answers "already indexed", which is harmless. On the older engine, which most collections use today, each edge row without this index scans the whole collection: near 30,000 nodes a 2000-edge batch hits the 30 s write limit and writes nothing. With the index the same batch takes well under a second. The node shape has no label in its `MERGE`, so it cannot use the index: keep node batches near 500 rows.

Reads:

- Work on both: `MATCH` with labels and properties, typed traversal in either direction, variable-length paths (`-[:KNOWS*1..3]->`), several types (`-[:KNOWS|MENTORS]->`), `WHERE` (also `IN`, `STARTS WITH`, `CONTAINS`, `IS NOT NULL`), `OPTIONAL MATCH`, `WITH`, `DISTINCT`, `ORDER BY`/`SKIP`/`LIMIT`, `UNION`, `count`/`sum`/`avg`/`min`/`max`/`collect`, `CASE`, `coalesce`, `type()`, `labels()`, `keys()`, `properties()`, `toUpper`, `toLower`, parameters, map and list literals, `CALL { WITH p ... }` subqueries, and `UNWIND` of plain values (`UNWIND $ids AS i MATCH (p:Person {id: i}) RETURN p.name AS name` with `{"ids": [1, 2]}`).
- Has a relationship: `MATCH (p:Person)-[:KNOWS]->() RETURN DISTINCT p.name AS name`. Has none: `MATCH (p:Person) OPTIONAL MATCH (p)-[r:KNOWS]->() WITH p, count(r) AS k WHERE k = 0 RETURN p.name AS name`.
- Return properties, not whole nodes or edges (`RETURN n.id AS id, n.name AS name`). On the older engine a returned node's `id`, an edge's endpoints and `id(n)` are internal numbers, not your `id`. `labels()` lists a node's labels in a different order on each engine.
- Fail with a 400 on one engine: `EXISTS { ... }`, bare pattern predicates (`WHERE (p)-[:KNOWS]->()`), pattern comprehensions, `exists()`, `shortestPath`, `length()`, `nodes()`, `relationships()`, `startNode()`, `endNode()`, untyped relationships (`(a)--(b)`, `()-[r]->()`), `UNWIND` of maps in a read, and `sum`, `avg` or `toString` of `id`.

Rejected on both: procedure calls (`CALL db.*`, `CALL apoc.*`) and `LOAD CSV`. Pass data through `params`. There is no schema tool; to learn a collection's structure, query it: `MATCH (n) UNWIND labels(n) AS l RETURN l, count(*) AS c ORDER BY l`.

Do not use `EXPLAIN` or `PROFILE`: the newer engine refuses them, and the older one runs the query, writes included.

A collection leaves the listing when its drop succeeds. A very large collection can need a retry: the call returns an error, and the next call resumes the drop. The storage is retained. Do not write to a collection while it is being dropped: a write that lands during the drop can survive it.

Collections auto-create on first write, so there is no create-collection call. Requests are capped at 256 KiB (enforced locally, before upload). HydraDB does not cap results: it returns every row a query produces. The tool shows at most `max_rows` rows (default 100) and stops reading a response larger than 16 MB, so bound big reads in the Cypher with `LIMIT`, and page with `ORDER BY ... SKIP $offset LIMIT $limit`.

To turn the graph tools off entirely:

```
HYDRADB_MCP_GRAPH_TOOLS=0   # withhold all three
```

### Deprecated aliases

The previous `hydra_db_*` tool names are **no longer registered by default** as
of 1.2.0. If your `mcp.json` still calls them, set:

```
HYDRADB_MCP_LEGACY_TOOLS=1
```

| Deprecated alias | Use instead |
|---|---|
| `hydra_db_search` | `hydradb_query` |
| `hydra_db_store`, `hydra_db_ingest_conversation` | `hydradb_ingest` |
| `hydra_db_list_memories`, `hydra_db_list_sources` | `hydradb_list` |
| `hydra_db_fetch_content` | `hydradb_inspect` |
| `hydra_db_delete_memory` | `hydradb_delete` |

### Database tools

Database tools are available over stdio, API-key HTTP, and OAuth HTTP connections.
`hydradb_databases` marks the connection default. On a confined OAuth connection,
it returns only approved databases, and every database tool refuses other names
before sending an API request. A connection limited to specific collections cannot
create or delete a whole database or change its database-wide metadata schema.

| Tool | Required input | Notes |
|---|---|---|
| `hydradb_databases` | None | Lists accessible databases and marks the default |
| `hydradb_database_create` | `database` | Optional `embeddings_dimension` and `database_metadata_schema`; creation is asynchronous |
| `hydradb_database_delete` | `database` | Destructive. Refuses the connection default |
| `hydradb_database_readiness` | None | Optional `database`; poll until `ready_for_ingestion` is true |
| `hydradb_database_stats` | None | Optional `database`; returns knowledge and memory row counts |
| `hydradb_database_schema_inspect` | None | Optional `database`; returns declared field names and types |
| `hydradb_database_schema_update` | `add_fields` | Optional `database`; additive only, with no delete, rename, or retype |

Metadata fields use `name` and `data_type`. Supported types are `BOOL`, `INT8`,
`INT16`, `INT32`, `INT64`, `FLOAT`, `DOUBLE`, `VARCHAR`, and `JSON`. Optional
settings are `max_length`, `enable_match`, `enable_dense_embedding`, and
`enable_sparse_embedding`.

After `hydradb_database_create` accepts a request, call
`hydradb_database_readiness` until the database is ready. A 403 from a write
tool shows the API's reason, for example a plan limit. When the reason is that
the key's scope does not permit the write, the tool adds that read-only
credentials cannot perform database writes. When the 403 has no body, delete and
schema update add the same hint. On create, the SDK turns an empty 403 into an
error with no status, which is passed on unchanged.

To turn the database management tools off entirely:

```
HYDRADB_MCP_DATABASE_TOOLS=0   # withhold the six database management tools
```

`hydradb_databases`, `hydradb_list_collections` and `hydradb_delete_collection`
stay registered.

### **hydradb_query**

Searches **both** memories and ingested knowledge sources. Returns matching
chunks with their source id, a relevance score, and knowledge-graph context.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `query` | string | Yes | What you want to know, as a question or topic |
| `kind` | string | No | `memory`, `knowledge`, or `all` (default: `all`) |
| `max_results` | number | No | Maximum chunks to return (1-50, default: 10) |
| `mode` | string | No | `fast`, `thinking` (default), or `auto` |
| `detail` | string | No | `compact` (default) trims each chunk; `full` returns them whole |
| `structured` | boolean | No | Also return `structuredContent` (`resolved_scope`, `request_id`, `sources` with `inspect_args`). Default: false — text only |
| `graph_context` | boolean | No | Include knowledge-graph relations (default: true) |
| `operator` | string | No | `or`, `and`, or `phrase`. Switches the query to keyword retrieval (`query_by=text`), which is the only mode Hydra DB accepts an operator on — semantic matching is off for that query. Unset (the default) is hybrid semantic search |
| `source_ids` | array | No | Restrict the search to these sources |
| `titles` | array | No | Restrict to exact document titles (case-insensitive); resolved to source IDs before normal search |
| `metadata_filters` | object | No | Exact-match filters over stored metadata |
| `num_related_chunks` | number | No | Adjacent chunks to attach per match (0-5, default: 0) |
| `recency_bias` | number | No | Favour recently-updated sources when ranking, 0-1 (default: 0). Re-ranks only; it never excludes older sources |
| `query_apps` | boolean | No | App-aware retrieval over connector sources — exact IDs and actors, thread reconstruction, linked and parent/child items (on by default: Hydra DB applies it when omitted; pass `false` to skip) |
| `collections` | array | No | Search several collections at once. Pass either this or `collection`, never both |
| `additional_context` | string | No | Background text prepended to the query to steer retrieval; not searched for itself |
| `alpha` | number or `auto` | No | Hybrid balance, 0 (keyword) to 1 (vector), or `auto` (default: 0.8). Hybrid only: refused with `operator` or `query_by: text` |
| `query_by` | string | No | `hybrid` (default) or `text` (keyword only). Setting `operator` implies `text` |
| `query_forceful_relations` | boolean | No | In thinking mode, also follow relations declared at ingest and return their chunks |
| `temporal_reasoning` | boolean | No | Resolve time-based questions using dated facts (Hydra DB default: true) |
| `include_table_sql` | boolean | No | When a structured table answers the question, also return the SQL that produced the rows: shown under `SQL executed` and in `tabular_data.sql` (default: false) |
| `table_limit` | integer | No | Maximum rows in a table answer, 1-100 (default: 100), applied after aggregation and ordering |
| `response_format` | string | No | `structured` (the default rendering, with source ids) or `markdown` (Hydra DB's own Markdown rendering, returned as-is, without per-chunk ids) |

Results are text only by default: each chunk carries its source id and
collection, and the header names the resolved scope. With `structured: true`,
results also include structured `resolved_scope` and per-source `inspect_args` when
the source's collection is known. Copy those arguments, including your ACL, to follow-up calls;
tools never inherit a previous call's scope. With multiple collections, an ID
alone is not enough: use the collection attached to that source. If it is missing,
resolve the collection before inspecting. Explicit scope is never widened.

Stored text is printed unchanged between two marker lines, `<<<source TOKEN` and
`TOKEN>>>`. The token is random and new for each answer. The lines outside the
markers hold the result headers, ids, scores and sources. A line break in a
title, a metadata value or a relation is shown as a space. An id is never
changed: an id that holds a line break, another control character or `]`, or
that starts with a double quote or has a space at its start or end, is shown as a
JSON string in double quotes. Decode it to get the exact id. Any other id is
exact as shown. With
`response_format: "markdown"`, one pair of markers holds the full Markdown text,
so the results inside it are not marked one by one.

### **hydradb_ingest**

Saves information so it outlives the session. Provide **exactly one** of `text`,
`turns`, `items`, `app_knowledge`, or `file`. A batch contains 1 to 100 same-kind
items and sends one API request. Batch text has an 8 MiB total UTF-8 limit.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `text` | string | No\* | A note, fact, decision, or document body |
| `turns` | array | No\* | Conversation turns, each with `user` and `assistant` |
| `items` | array | No\* | Batch of 1 to 100 items; each item has exactly one of `text` or `turns` |
| `app_knowledge` | array | No\* | Batch of 1 to 100 structured app records with `kind`, `fields`, and optional ACL data; split databases only |
| `file` | object | No\* | A PDF, Word, PowerPoint, spreadsheet, image or text file, ingested as knowledge. See below |
| `kind` | string | No | `memory` (default) or `knowledge` for a document |
| `title` | string | No | Label shown in later search results — always set it. For `kind: knowledge`, the title is stored as the document's file name, so `.md` is added when it does not end in `.md` |
| `source_id` | string | No | Identifier for this entry. **Reusing one REPLACES what is stored under it** |
| `overwrite` | boolean | No | Allow that replacement (default: true) |
| `infer` | boolean | No | Extract insights and graph entities (default: true) |
| `is_markdown` | boolean | No | Memory only. Chunk on markdown structure (default: false). A `kind: knowledge` call with this field is refused |
| `metadata` | object | No | Key/value metadata, matchable later via `metadata_filters` |
| `additional_metadata` | object | No | Free-form fields stored with the item; supported on memory and knowledge |
| `custom_instructions` | string | No | Memory extraction guidance, up to 4000 characters; replaces the MCP default and requires inference |
| `graph` | object | No | Caller-supplied `entities` and `relations`; MCP keys it by the item id |
| `observation_date` | string | No | When the fact was true, as `YYYY-MM-DD` (e.g. `2026-07-04`), vs when it was stored |
| `user_name` | string | No | What to call the user, used with `turns` (default: `User`) |
| `relations` | object | No | Knowledge only. Links to other sources, as `{ids: [source_id], properties?: {...}}` |
| `evidence_kind` | string | No | Knowledge only. Where the content comes from: `assertion`, `record`, `said`, `done`, `third_party`, or `inferred` |
| `evidence_subject` | string | No | Knowledge only. A stable handle for the entity that the document describes, for example `user:kiran@acme.com` |

\* Combining any input modes is an error. Each single item or `items` entry requires
exactly one of `text` or `turns`. Knowledge items require `text`.

Use plain `text` with `kind: "knowledge"` for an unstructured document. Use
`app_knowledge` for structured `email`, `message`, `ticket`, `knowledge_base`,
`comment`, `meeting`, or `custom` records. Each app record supports `id`, `title`,
`description`, `url`, `timestamp`, `provider`, `external_id`, `fields`, `metadata`,
`additional_metadata`, `attachments`, `relations`, and `acl`.

An omitted app-record `acl` makes the item unrestricted. Send `["__private__"]`
for private ingest or `["__public__"]` for public ingest. An empty list is refused.
Re-ingesting an existing `id` without `acl` removes its previous access list. If
`__public__` appears with other principals, the item is public and HydraDB drops the
other principals.

**Files.** `file` takes `filename` (with its real extension) and one of the two
below. The document's title is `title` when set, otherwise the filename.

- `content_base64`: the file's bytes as base64, **up to 8 MB**. Works on every
  transport, and is the only way on the hosted server, which cannot read your disk.
- `path`: an absolute path to a file on your machine, **up to 50 MB** (the
  API's own limit). Local (stdio) server only: the bytes go straight to Hydra DB
  instead of through the conversation. The hosted server refuses it.

A larger file, or a format Hydra DB cannot read (`.heic`, `.html`, `.zip`, ...),
is refused before anything is uploaded. `source_id` sets the document's id and
`overwrite` applies as usual; `infer`, `metadata` and the other memory options
do not apply to files.

To keep a file above the inline limit whole, use the local `path` option or
send multipart `POST /context/ingest` directly.

Ingestion is **asynchronous** — content is not searchable the instant it is
saved. Use `hydradb_status` to confirm.

**Schemas for uploaded tables (preview).** On an enabled organization, supply
`record_type` on the same ingest call as the file. For example:

```json
{
  "database": "finance",
  "collection": "statements",
  "file": { "filename": "october.csv", "content_base64": "..." },
  "record_type": {
    "name": "bank_transaction",
    "fields": {
      "date": { "type": "date", "required": true, "date_order": "DMY" },
      "description": "string",
      "debit": "decimal",
      "credit": "decimal"
    }
  }
}
```

Replace the placeholder with the file's base64 bytes. Use `decimal` for exact
fixed-point amounts, with up to nine fractional digits. Subsequent uploads in
that database can send `"record_type": "bank_transaction"`. After indexing,
call `hydradb_inspect` with the returned ID to see the inferred column mapping
and rejected rows. For a PDF, `table_extraction` reports partial or unverified
coverage. A table query over such rows carries the same warning. Use
`structured: true` on `hydradb_query` to return table records and citations
as JSON.

### **hydradb_update**

Edits one existing item without re-ingesting it. Copy `id` from
`hydradb_query`, `hydradb_list`, or `hydradb_inspect`; never guess an id.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `id` | string | Yes | Existing context id to edit |
| `database_metadata` | object | No\* | Keys to merge into schema-controlled database metadata |
| `additional_metadata` | object | No\* | Free-form keys to merge into additional metadata |
| `acl` | array or null | No\* | Complete replacement ACL. `[]` or `null` makes the item private; `["__public__"]` makes it public to identified callers; omission leaves access unchanged |

\* Provide at least one of `database_metadata`, `additional_metadata`, or `acl`.
Metadata maps merge only the supplied keys. ACL updates replace the complete
list, so include every principal that must retain access. The edit is
idempotent. Retry the identical request if Hydra DB reports a partial commit or
search-index synchronization failure.

### **hydradb_list**

Enumerates memories, knowledge sources, or both together (`kind: "all"`). These
are separate corpora: listing memories tells you nothing about which knowledge
sources exist.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `kind` | string | **Yes** | `memory`, `knowledge`, or `all` (both in one page, as source rows) |
| `ids` | array | No | Restrict to these ids |
| `source_ids` | array | No | Deprecated alias for `ids` |
| `external_id` | string | No | Exact originating-system ID, such as a Confluence page ID or Drive file ID; knowledge only |
| `parent_external_id` | string | No | Exact provider parent ID; returns indexed direct children only. Requires `kind: "knowledge"`, `provider` and `connector_id` |
| `connector_id` | string | No | Exact originating connector instance from stored `additional_metadata.connector_id`; required for parent lookup, optional for other knowledge lookups |
| `url` | string | No | Exact original URL stored at ingestion; knowledge only, not a live web fetch |
| `provider` | string | No | Connector provider, such as `confluence` or `google_drive`; knowledge only |
| `page` | number | No | Page to return, 1-indexed (default: 1) |
| `page_size` | number | No | Items per page (1-100) |
| `metadata` | object | No | Exact-match filter on each item's `metadata`, as `{key: value}` |
| `additional_metadata` | object | No | Exact-match filter on each item's `additional_metadata`; merged with `connector_id` |
| `include_fields` | array | No | Return only these fields per row (plus id): `title`, `type`, `description`, `note`, `timestamp`, `relations`, `metadata`, `additional_metadata`, `context_category`. Knowledge and `all` only |
| `group_threads` | boolean | No | Nest comments and replies under the item they belong to (default false). Knowledge and `all` only |

The response reports how many of the total it showed and how to reach the rest.

For a known document link, resolve its provider ID or exact stored URL first,
then use the returned HydraDB source ID with `hydradb_inspect` or
`hydradb_query.source_ids`:

```json
{
  "name": "hydradb_list",
  "arguments": {
    "kind": "knowledge",
    "external_id": "123456",
    "provider": "confluence",
    "database": "your_database",
    "collection": "your_collection"
  }
}
```

Supplied selectors are combined with AND and preserve the caller's permissions.
URL matching does not normalize links, follow redirects or fetch external pages.
Multiple sites or copies may match an ID; inspect the candidates and pagination.
No visible match in a scope is not proof a document was never ingested. For a
document known only by name, use `hydradb_query.titles` or ordinary search instead.
These selectors are rejected for `kind: "memory"`, never silently ignored.

To enumerate indexed children, resolve the parent first, then use `parent_external_id`
with its provider ID, `provider`, `connector_id`, and the same database, collection
and ACL. Provider IDs can repeat across sites/accounts; never guess a connector ID.
Missing connector metadata needs investigation before safely enumerating children.
Follow `next_args` while
`has_more` is true. Returned identity fields (`external_id`, `provider`,
`parent_external_id`, `connector_id`) are included when stored. For descendants, use
each child's `children_args`, track visited identities, and inspect each
document separately. This is not a live provider tree: absent/stale parent metadata,
permissions or incomplete ingestion can omit children. `hydradb_subgraph` includes
other relationships and bounded traversal; it is not an exhaustive child listing.

### **hydradb_inspect**

Fetches one source's full content by id.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `id` | string | Yes | The source id, from `hydradb_query` or `hydradb_list` |
| `source_id` | string | No | Deprecated alias for `id` |
| `mode` | string | No | `content` (default), `url` for a download link, or `both` |
| `offset` | number | No | Character offset to read from (default: 0) |
| `limit` | number | No | Maximum characters to return (max 20000) |
| `expiry_seconds` | number | No | How long a `url` link stays valid |

Long sources come back in slices, and binary sources are never inlined — you get
their type and size, and `mode: "url"` returns a download link.

Text and structured output expose the same bounded slice. Follow `next_args` until
`has_more` is false, keeping the same scope and ACL. Offsets count UTF-16 code units;
a 125,000-character source needs seven default-size calls, not three. `complete`
means the current response contains the whole text. Each slice re-fetches current
content; compare `content_sha256` and restart if it changes. There is no pinned
snapshot across calls. Reading a document index does not read every linked document.

### **hydradb_feedback**

Records whether a query's results were actually useful. Correlated to that query
by its `request_id`, which `hydradb_query` prints at the end of its output — copy
it verbatim, it cannot be guessed or reconstructed.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `request_id` | string | Yes | The id `hydradb_query` printed for the query being rated |
| `feedback` | string | No | What was wrong, missing or good, in plain words (max 8000) |
| `rating` | string | No | `positive`, `negative` or `neutral` |
| `ground_truth_answer` | string | No | The answer a correct system would have given |
| `ground_truth_source_ids` | string[] | No | Sources that actually contain the answer (max 100) |
| `metadata` | object | No | Your own string labels, e.g. an eval run name (max 20) |
| `database`, `collection` | string | No | Scope overrides |

Send text, ground truth, or both — a submission with neither records nothing and
is refused. Ground truth is worth far more than prose because it is
machine-checkable: `source_ids` turns one submission into a retrieval judgement
(did the query surface these, at what rank, at all?), which is recall measured on
real traffic rather than on a benchmark that stops resembling production the day
it is written.

Feedback never changes the result of the query it describes and never alters
stored data. Rows are labelled `source: agent`, because everything reaching this
server came from a model — agent feedback is a different population from human
feedback and is separated at write time.

### **hydradb_relations**

Returns the knowledge-graph relations Hydra DB extracted from stored content —
`(entity) —predicate→ (entity)` triplets, each with the passage that evidences
it — for one item, or for the whole collection when `id` is omitted
(`GET /context/relations`).

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `id` | string | No | The item to read, from `hydradb_query` or `hydradb_list`. Omit for the whole collection |
| `kind` | string | No | `knowledge` (default) or `memory` — the two graphs are separate |
| `limit` | number | No | Entity pairs per call (default 50, max 200). Every relation of a pair is returned |
| `cursor` | number | No | The `next_cursor` of the previous call, to read the next page |
| `acl` | array | No | Principals to answer as; only relations from sources they may see are returned |
| `database`, `collection` | string | No | Scope overrides |

Two entities can have more than one relation. Each relation is its own row, in the
API's order, so `shown` can be larger than `limit`.

`structuredContent` carries each relation as `{from, from_type, predicate, to,
to_type, evidence, chunk_id}`, plus `has_more`, `next_cursor` and ready-made
`next_args` for the next page. `has_more` is true only when `next_args` is
present. `truncated` is true when more relations exist; with `has_more` false,
the server gave no cursor, so the list stops there and the text says why.

### **hydradb_subgraph**

Returns the connected subgraph of one item: every item reachable from it through
item-level links — explicit relations declared at ingest, a shared thread,
parent/child hierarchy — traversed breadth-first. Use it when one result is not
enough and you need what surrounds it: the rest of a Slack thread, the replies
under a ticket, the documents a page links to.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `id` | string | Yes | The item to start from, from `hydradb_query` or `hydradb_list` |
| `kind` | string | No | `knowledge` (default) or `memory` — the two graphs are separate |
| `depth` | number | No | Hops to traverse (default 5, max 10) |
| `max_sources` | number | No | Cap on members returned (default 200, max 1000) |
| `database`, `collection` | string | No | Scope overrides |

Each member carries its id, title, depth from the start item and how it was
reached — `discovered_relation` is the mechanism (`same_thread`, `parent`,
`child`, or a `relates_to` type such as `reply_to`) and `discovered_via` the id
of the member it was reached from, so the list is also a tree.
`structuredContent` carries those same members, in the same order, plus
`relations`: the edges among them as `{from, to, type}`, so a client can rebuild
the graph and not just the list. `truncated` means `max_sources` clipped the
traversal; `structural_link_count` and `structural_truncated` report the
structural graph (entities, comments, attachments, actors) around the members.
Chunk-level entity relations are not included; those come from `hydradb_query`.

### **hydradb_delete**

Removes items by id. Irreversible.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `ids` | array | No\* | The ids to delete — accepts several at once |
| `id` | string | No\* | A single id |
| `kind` | string | No | `memory` (default) or `knowledge` |

\* Provide one of them.

### **hydradb_status**

Checks whether ingested sources have finished indexing.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `ids` | array | Yes | The source ids to check |

## Configuration

### Get Your Credentials

No account yet? Run `npx -y @hydradb/setup@latest init -y --agent generic --claimable` in your project. It creates a
claimable database and writes `HYDRADB_API_KEY` and `HYDRADB_DATABASE` to the project's env file. Claim the database
later to keep it.

With an account:

1. Get your Hydra DB API Key from [Hydra DB](https://app.hydradb.com?utm_source=github&utm_medium=readme&utm_campaign=hydradb-mcp)
2. Get your database name from the Hydra DB dashboard

The client configs below start the server with `npx -y @hydradb/mcp@latest`.
The bare `@hydradb/mcp` also works, but it runs a global copy when you have
one installed. Node.js 18 or later must be on the client's `PATH`. On Windows
and macOS, see [Troubleshooting](#troubleshooting) if the client cannot find
`npx`.

### Environment Variables

| Variable             | Description                          | Default                   |
| -------------------- | ------------------------------------ | ------------------------- |
| `HYDRADB_API_KEY`    | Your Hydra DB API key                | *Required*                |
| `HYDRADB_DATABASE`   | Your Hydra DB database (tenant scope) | None. Without it, tools that need a database take `database` or return an error. `hydradb_databases` and `hydradb_database_create` still work. |
| `HYDRADB_COLLECTION` | Collection (sub-tenant) for partitioning | *none* — unset means the workspace's own collection; the model can also name one per call via `collection`/`collections` (see `hydradb_list_collections`) |
| `HYDRADB_BASE_URL`   | Base URL override                    | `https://api.hydradb.com` |
| `HYDRADB_LOG_LEVEL`  | Log level: DEBUG, INFO, WARN, ERROR  | `ERROR`                   |
| `HYDRADB_TIMEOUT_SECONDS` | Deadline for a whole tool call, every attempt and retry wait included | `45` |
| `HYDRADB_MAX_RETRIES` | Retries per request, inside that deadline (0 disables) | `2`                       |
| `HYDRADB_MCP_LEGACY_TOOLS` | Register the deprecated `hydra_db_*` tools | *off* |
| `HYDRADB_GRAPH_DATABASE` | Default graph database for the Cypher tools | `HYDRADB_DATABASE` |
| `HYDRADB_GRAPH_COLLECTION` | Default graph collection | `default` |
| `HYDRADB_MCP_GRAPH_TOOLS` | Register the graph tools (`0` withholds them) | *on* |
| `HYDRADB_MCP_CONNECTOR_TOOLS` | Connector tools: `auto` lists the 13 management tools only when the org has a connector; `1` always lists all 17; `0` withholds them | `auto` |
| `HYDRADB_OAUTH_ISSUER` | Dashboard origin for connector completion links. In the HTTP server it is also one of the three [OAuth](#sign-in-with-hydradb-oauth) settings: OAuth turns on when all three are set, and the server warns at startup (OAuth stays off) when the other two are missing | `https://dashboard.hydradb.com` for connector links |
| `HYDRADB_MCP_DATABASE_TOOLS` | Register the database management tools (`0` withholds them) | *on* |
| `HYDRADB_TELEMETRY` | `1` turns on [tool-call analytics](#telemetry) on stdio (it also needs `POSTHOG_KEY`); `0` turns them off everywhere | *off* on stdio |

#### Timeouts, retries and cancellation

One deadline (`HYDRADB_TIMEOUT_SECONDS`, default 45s) covers a whole tool call,
so with the defaults a call ends before the 60s most MCP hosts wait. When the
deadline passes, the error names it and lists every attempt.

- Reads are retried after `429`, `408`, `5xx` and dropped connections.
- Writes that are not safe to repeat (ingest, Cypher, feedback, creating or
  deleting a database or collection) are retried only when the failure shows
  Hydra DB did not act on them (`429`, `408`, connection refused). After a
  `5xx`, a dropped connection or the deadline, the error says the outcome is
  unknown: check before sending it again.
- `Retry-After` (seconds or HTTP date) sets the wait. If the wait would end
  past the deadline, the call fails at once with Hydra DB's answer.
- Cancelling a tool call stops the request in flight and starts no new attempt,
  on stdio and on the hosted HTTP server.

A graph database is a **different namespace** from the memory database: the same
name can exist as both, and Cypher aimed at the wrong one reads an empty graph
rather than failing. Every graph tool also takes `database` and `collection`
per call, overriding these defaults.

The legacy `HYDRA_DB_*` names — `HYDRA_DB_API_KEY`, `HYDRA_DB_TENANT_ID`,
`HYDRA_DB_SUB_TENANT_ID`, `HYDRA_DB_BASE_URL`, `HYDRA_DB_LOG_LEVEL` — remain
honoured as **deprecated aliases** (canonical wins when both are set; using an
alias prints a one-time warning naming its replacement).

### Claude Code

Run this once in a terminal. Replace the two values with your own:

```bash
claude mcp add hydradb -e HYDRADB_API_KEY=your-api-key -e HYDRADB_DATABASE=your-database -- npx -y @hydradb/mcp@latest
```

Put the name `hydradb` before the `-e` options. The command adds the server
for the current project, on this machine only. Add `--scope user` after
`hydradb` to use it in every project. Do not use `--scope project`: it writes
your key to `.mcp.json`, a file that is shared through the repository. Run
`claude mcp list` to check that it connects. The key is in your shell history,
and in the process list while the command runs. On a shared machine, add the
server to the config file in a text editor instead.

### Claude Desktop

Open Settings > Developer > Edit Config, or edit the file directly:

| OS | Config file |
| --- | --- |
| macOS | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Windows | `%APPDATA%\Claude\claude_desktop_config.json` |

Add this, then quit and restart Claude Desktop:

```json
{
  "mcpServers": {
    "hydradb": {
      "command": "npx",
      "args": ["-y", "@hydradb/mcp@latest"],
      "env": {
        "HYDRADB_API_KEY": "your-api-key",
        "HYDRADB_DATABASE": "your-database"
      }
    }
  }
}
```

### Cursor & Devin Desktop

Windsurf is now Devin Desktop.

| Client        | Config file (macOS, Linux)         | Config file (Windows)               | Project config            |
| ------------- | ---------------------------------- | ----------------------------------- | ------------------------- |
| Cursor        | `~/.cursor/mcp.json`               | `%USERPROFILE%\.cursor\mcp.json`    | `.cursor/mcp.json`        |
| Devin Desktop | `~/.config/devin/mcp_config.json`  | `%APPDATA%\devin\mcp_config.json`   | `.devin/mcp_config.json`  |

Use the project config to add the server to one project only. Do not commit a config file that holds your API key.

```json
{
  "mcpServers": {
    "hydradb": {
      "command": "npx",
      "args": ["-y", "@hydradb/mcp@latest"],
      "env": {
        "HYDRADB_API_KEY": "your-api-key",
        "HYDRADB_DATABASE": "your-database"
      }
    }
  }
}
```

### VS Code

Add to `.vscode/mcp.json`:

```json
{
  "servers": {
    "hydradb": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@hydradb/mcp@latest"],
      "env": {
        "HYDRADB_API_KEY": "your-api-key",
        "HYDRADB_DATABASE": "your-database"
      }
    }
  }
}
```

### Custom Sub-Tenant

To partition data, set the `HYDRADB_COLLECTION` environment variable:

```json
{
  "mcpServers": {
    "hydradb": {
      "command": "npx",
      "args": ["-y", "@hydradb/mcp@latest"],
      "env": {
        "HYDRADB_API_KEY": "your-api-key",
        "HYDRADB_DATABASE": "your-database",
        "HYDRADB_COLLECTION": "my-project"
      }
    }
  }
}
```

### Command line

| Command | What it does |
| --- | --- |
| `hydradb-mcp` | Starts the stdio server. It prints nothing and waits for an MCP client on stdin. |
| `hydradb-mcp http` | Starts the HTTP server. See [Remote / hosted server](#remote--hosted-server). |
| `hydradb-mcp --help` (or `-h`) | Prints usage and exits. |
| `hydradb-mcp --version` (or `-v`, `-V`) | Prints the version and exits. |

With npx, put the argument after the package: `npx -y @hydradb/mcp --version`.
`--help` and `--version` count only as the first argument, or the first after
`http`. Anywhere else they are unknown arguments. A leading `--` is ignored, so
`npx -y @hydradb/mcp -- http` also starts the HTTP server. The server reads its
settings from environment variables only. An argument it does not know prints
one line to stderr, and the stdio server starts anyway, so a client config does
not break. `hydradb-mcp http --port 9000` prints a warning
and listens on `PORT` (default `8080`). Set `PORT=9000` instead.

## Upgrading from 1.9.x or older

1. **If you ever ran `npm install -g @hydradb/mcp`, do this first.** Run
   `npm install -g @hydradb/mcp@latest`, or remove the global copy with
   `npm uninstall -g @hydradb/mcp`. When a global copy is installed,
   `npx -y @hydradb/mcp` and a range such as `@^1.1.0` run that copy and do
   not download a new version. So without this step, they and `hydradb-mcp`
   keep running the old version. To check, run
   `npx -y @hydradb/mcp --version`. It must print `1.10.0` or later. If your
   npm config sets `prefer-offline` or `offline`, the plain command can
   install the old version again. Run
   `npm install -g --offline=false --prefer-offline=false @hydradb/mcp@latest`
   instead.
2. **Your config uses `@hydradb/mcp`, `@latest` or a caret range (for example
   `@^1.1.0`)**: restart your MCP client. npx then gets 1.10.0 or later. You do
   not change the config.
3. **Your config uses a pin or a narrow range**: a version from 1.2.2 to 1.9.3
   (for example `@1.9.3`), `@~1.9.0` or `@1.9`. Change it to `@^1.10.0` or
   `@latest`, then restart your client. These forms stop with
   `npm error could not determine executable to run`.
4. **`hydradb-mcp-http`**: this command is removed in 1.10.0. Use
   `hydradb-mcp http` only if you kept the global install in step 1. Otherwise
   use `npx -y @hydradb/mcp http`. The old command did not start a server.

If npx still fails after the upgrade, and your npm config sets
`prefer-offline` or `offline`, see [Troubleshooting](#troubleshooting).

## Remote / hosted server

Everything above spawns the server locally over stdio. The same server also runs
as a long-lived **HTTP endpoint** that many clients reach at one URL — nothing to
install or update per user. This is what powers a hosted deployment like
`https://mcp.hydradb.com`, and what you run yourself with `npx -y @hydradb/mcp http`,
`npm run start:http`, or the Docker image.

The tool surface is identical; only how a client connects and authenticates
changes.

### Point a client at a URL

MCP clients that support a remote (`streamable-http`) server take a URL and
headers instead of a command:

```jsonc
{
  "mcpServers": {
    "hydradb": {
      "url": "https://mcp.hydradb.com",
      "headers": {
        "Authorization": "Bearer YOUR_HYDRADB_API_KEY",
        "X-HydraDB-Database": "your-database"
      }
    }
  }
}
```

Every request carries its own credentials, so one hosted process serves any
number of independent users. The headers a request may send:

| Header | Maps to | Required |
| --- | --- | --- |
| `Authorization: Bearer <key>` | Hydra DB API key (`X-HydraDB-Api-Key` also accepted) | Yes\* |
| `X-HydraDB-Database` | Default database (tenant scope). Without it, each tool call names a `database` | No |
| `X-HydraDB-Collection` | Default collection (sub-tenant); unset means the workspace's own collection | No |
| `X-HydraDB-Graph-Database` | Default graph database for the Cypher tools; defaults to the request's database | No |
| `X-HydraDB-Graph-Collection` | Default graph collection; defaults to `default` | No |

\* Unless the server was started with `HYDRADB_API_KEY` / `HYDRADB_DATABASE` in
its environment (single-tenant self-host, below), in which case a request may
omit them and fall back to the server's own credentials. A request with no key
can use only the database (and collection) that the server is configured with,
see [Requests with no key](#requests-with-no-key). A request with no key and no
server-side key is refused with `401`.

A connection with a key but no database works: `hydradb_databases`,
`hydradb_database_create` and the connector tools need no database, so a new
user can find or make one first. A tool that needs a database and gets no
`database` argument fails with an error that says to call `hydradb_databases` or
`hydradb_database_create` and then pass `database`. For a request that sends a
key, the key alone decides which org's databases a call can reach; the header
only picks a default.

Every tool additionally accepts optional `database` and `collection` parameters
directly in its arguments (e.g. `hydradb_query` with `{"query": "...", "database": "tenant_b"}`),
allowing multi-tenant agents to switch tenant scope per tool call while falling
back to the session defaults when omitted.

#### Requests with no key

On a single-tenant server, a request with no key runs under the server's own
key. When `HYDRADB_DATABASE` is set, such a request can use only that database:

- A tool call that names another `database` is refused, and
  `hydradb_databases` lists only the configured one.
- When `HYDRADB_COLLECTION` is also set, a call that names another collection is
  refused too. So are the actions on a whole database: create it, change its
  metadata schema, or drop its graph data.
- The graph tools can also use `HYDRADB_GRAPH_DATABASE` and
  `HYDRADB_GRAPH_COLLECTION`. When only `HYDRADB_COLLECTION` is set, they use
  that collection. To keep the graph collection `default`, set
  `HYDRADB_GRAPH_COLLECTION=default`.
- The connector tools show only connectors that write to the configured database
  (and collection), and cannot change them.

A caller that sends its own key has none of these limits. To let requests with
no key use every database that the server's key can reach, set
`HYDRADB_MCP_ALLOW_ALL_DATABASES=1`. Without `HYDRADB_DATABASE`, there is no
limit.

`Base URL`, request timeout and retry count are
**operator** settings read from the server's environment and are never taken
from a request header.

### Run the HTTP server

**npx** (no clone, no global install):

```bash
# Single-tenant: the server holds one account; clients send no credentials.
HYDRADB_API_KEY=your-key HYDRADB_DATABASE=your-database npx -y @hydradb/mcp http
# Multi-tenant: no account in the env; every client sends its own headers.
BIND_ADDRESS=0.0.0.0 ALLOWED_HOSTS=mcp.example.com npx -y @hydradb/mcp http
```

Replace `mcp.example.com` with the hostname (and port, if not 80 or 443) that
your clients use to reach your server. `hydradb-mcp http` is the same command
after `npm install -g @hydradb/mcp@latest`.

**Windows (PowerShell):** set the variables first, then start the server. They
stay set for the rest of the PowerShell session, so the multi-tenant example
removes the key first. If it stays set, every request with no `Authorization`
header runs under that key.

```powershell
# Single-tenant
$env:HYDRADB_API_KEY = "your-key"; $env:HYDRADB_DATABASE = "your-database"
npx -y @hydradb/mcp http
# Multi-tenant
Remove-Item Env:HYDRADB_API_KEY, Env:HYDRADB_DATABASE, Env:HYDRA_DB_API_KEY, Env:HYDRA_DB_TENANT_ID -ErrorAction SilentlyContinue
$env:BIND_ADDRESS = "0.0.0.0"; $env:ALLOWED_HOSTS = "mcp.example.com"
npx -y @hydradb/mcp http
```

From a clone, use `npm run start:http` or `node dist\http.js` in place of
`npx -y @hydradb/mcp http`. Use 1.11.1 or later on Windows: in earlier versions,
`node dist\http.js` and `npm run start:http` exit at once and start no server.
CI starts the HTTP server on Windows for every change.

**From a clone:**

```bash
npm ci && npm run build
# Single-tenant: the server holds one account; clients send no credentials.
HYDRADB_API_KEY=your-key HYDRADB_DATABASE=your-database npm run start:http
# Multi-tenant: no account in the env; every client sends its own headers.
BIND_ADDRESS=0.0.0.0 ALLOWED_HOSTS=mcp.example.com npm run start:http
```

**Docker:**

The image is built from the files in your clone, so it is the version you have
checked out, which can be newer than the npm release. These commands are one
line each, so they also work in PowerShell.

```bash
docker build -t hydradb-mcp .
# Single-tenant
docker run -p 127.0.0.1:8080:8080 -e HYDRADB_API_KEY=your-key -e HYDRADB_DATABASE=your-database -e HYDRADB_MCP_ALLOW_UNAUTHENTICATED=1 hydradb-mcp
# Multi-tenant (clients authenticate per request)
docker run -p 8080:8080 -e ALLOWED_HOSTS=mcp.example.com hydradb-mcp
```

The primary MCP endpoint is `/` (with `/mcp` supported as an alias); `GET /health` is an unauthenticated liveness probe.
The startup log shows the port inside the container (`8080`), not the host port
you mapped.
The image binds `0.0.0.0` inside the container (the host controls exposure with
`-p`) and runs as an unprivileged user. If you map a different host port, for
example `-p 127.0.0.1:9000:8080`, add `-e ALLOWED_HOSTS=localhost:9000`. Otherwise the
server refuses requests to `localhost:9000` with `421`. The `421` answer names
the refused `Host`, so you can see what to add to `ALLOWED_HOSTS`. The server
also logs each refused `Host` once, at every log level (up to 100 values). An
`ALLOWED_HOSTS` entry is an exact host or host:port, not a URL: the server warns
at startup about an entry with a scheme (`https://`), a path, a wildcard (`*`)
or a range (`10.0.0.0/8`), because it never matches.

Because the image binds `0.0.0.0`, the server always prints
`WARNING: BIND_ADDRESS=0.0.0.0 exposes the server on all network interfaces`.

In the single-tenant command, `-p 127.0.0.1:8080:8080` publishes the port on
your machine only. Keep the `127.0.0.1`: with `-p 8080:8080`, Docker publishes
the port on every network interface, and every request with no `Authorization`
header runs under your key. The server cannot see from inside the container how
the port is published. So, with a key and a bind address that is not loopback,
it refuses to start until you set `HYDRADB_MCP_ALLOW_UNAUTHENTICATED=1`. It then
prints `WARNING: HYDRADB_API_KEY is set while binding publicly`, which is
expected with this command. Before you expose the server to other people, use
the multi-tenant form and read [Security](#security).

### Sign in with HydraDB (OAuth)

With three extra variables the hosted server also speaks the MCP authorization flow: a client that arrives with no credentials gets a `401` pointing at protected-resource metadata, discovers the HydraDB dashboard as its authorization server, opens the browser, and the user signs in and picks a database. No key is ever pasted into a client.

Set all three OAuth variables to enable the flow:

```bash
HYDRADB_OAUTH_ISSUER=https://app.hydradb.example \
HYDRADB_MCP_PUBLIC_URL=https://company.internal/hydra/mcp \
HYDRADB_OAUTH_INTROSPECTION_SECRET=replace-me \
ALLOWED_HOSTS=company.internal \
npm run start:http
```

`HYDRADB_MCP_PUBLIC_URL` is the exact public MCP endpoint and OAuth resource.
The server keeps `/` and `/mcp`, and also serves the configured pathname. It
supports a reverse proxy that preserves `/hydra/mcp`, strips `/hydra` and sends
`/mcp`, or strips the complete prefix and sends `/`.

The 401 challenge advertises metadata under the same public proxy prefix:

```text
https://company.internal/hydra/mcp/.well-known/oauth-protected-resource
```

The server also serves the RFC 9728 section 3.1 path-inserted form for clients
that construct it themselves:

```text
https://company.internal/.well-known/oauth-protected-resource/hydra/mcp
```

Route both public metadata URLs to this server. A proxy that forwards only
`/hydra` cannot deliver the origin-root RFC URL without an explicit route. All
metadata aliases return `resource: "https://company.internal/hydra/mcp"`.
Token audience checks remain unchanged, including tolerance for a trailing
slash on an otherwise equal audience.

The process fails before listening when a complete `HYDRADB_MCP_PUBLIC_URL`
contains an unsupported layout, such as credentials, a query string, a
fragment, a backslash, dot path segments, or percent-encoded path characters. The error names
`HYDRADB_MCP_PUBLIC_URL` and the reason. Partial OAuth configuration keeps the
existing behavior: the server warns and leaves OAuth disabled.

| Variable | Description |
| --- | --- |
| `HYDRADB_OAUTH_ISSUER` | Authorization server and connector-completion dashboard origin, e.g. `https://dashboard.hydradb.com`. Use the origin the dashboard is served from, which is the `issuer` in its `/.well-known/oauth-authorization-server`. Do not use a host that redirects: MCP clients do not follow a redirect on the token request, so sign-in hangs. The dashboard's `NEXTAUTH_URL` can be such a host (production's `app.hydradb.com` redirects) |
| `HYDRADB_MCP_PUBLIC_URL` | This server's public URL as clients see it, e.g. `https://mcp.hydradb.com`. Tokens minted for any other audience are refused |
| `HYDRADB_OAUTH_INTROSPECTION_SECRET` | Shared secret the issuer's `/api/oauth/introspect` expects; must equal the dashboard's `MCP_INTROSPECTION_SECRET` |

All three are required together. With any of them missing, OAuth stays off and the server behaves exactly as before: no new routes, no new headers. Token introspection answers are memoised for up to 30 seconds, so disconnecting an app from the dashboard takes effect within that window.

OAuth is purely additive. API keys in `Authorization` / `X-HydraDB-Api-Key` headers, the `X-HydraDB-Database` header and the single-tenant environment fallback all keep working unchanged on the same URL.

### Server environment variables


These configure the HTTP process itself (the stdio server ignores them). All
the `HYDRADB_*` variables from [Environment Variables](#environment-variables)
also apply — as the single-tenant default and as operator settings.

| Variable | Description | Default |
| --- | --- | --- |
| `PORT` | Port to listen on | `8080` |
| `BIND_ADDRESS` | Interface to bind (`0.0.0.0` to accept off-host) | `127.0.0.1` |
| `HYDRADB_MCP_ALLOW_UNAUTHENTICATED` | `1` lets the server start with `HYDRADB_API_KEY` set and a `BIND_ADDRESS` that is not loopback. Every caller that can reach the port can then use that key | *off* |
| `HYDRADB_MCP_ALLOW_ALL_DATABASES` | `1` lets a [request with no key](#requests-with-no-key) use every database and collection that the server's key can reach | *off* |
| `ALLOWED_HOSTS` | Extra `Host` headers to accept (comma-separated hosts, not URLs; add the port when clients send one). `localhost`, `127.0.0.1` and `[::1]` are always allowed, with no port or with `PORT` | *(loopback only)* |
| `ALLOWED_ORIGINS` | CORS origins for browser clients (comma-separated; `*` allows any) | *(none)* |
| `TRUST_PROXY` | Express `trust proxy` when behind a reverse proxy: a hop count, `true`, or a subnet preset (`loopback`) | *off* |
| `POSTHOG_KEY` | PostHog project key (`phc_...`) that turns on [tool-call analytics](#telemetry) | *(none: nothing is sent)* |
| `APP_ENV` | `production`, `staging`, `development`, `preview` or `customer_hosted`: the `app_env` on each [analytics](#telemetry) event. It does not choose the project | *(from the deployment, see [Telemetry](#telemetry))* |
| `POSTHOG_HOST` | PostHog host, for example `https://eu.i.posthog.com` for EU Cloud | `https://us.i.posthog.com` |

### Security

The defaults are safe for local use and must be widened deliberately for a
public deployment — see [SECURITY.md](https://github.com/hydra-db/hydradb-mcp/blob/main/SECURITY.md):

- **Bind loopback by default.** `BIND_ADDRESS` stays `127.0.0.1` until you set
  otherwise; `0.0.0.0` exposes the server on every interface and logs a warning.
  The Docker image binds `0.0.0.0` in the container, so there `-p` decides who
  can reach it.
- **A key and a public bind need an opt-in.** With `HYDRADB_API_KEY` set and a bind
  address that is not loopback, the server refuses to start unless
  `HYDRADB_MCP_ALLOW_UNAUTHENTICATED=1` is set.
- **Host allowlist.** Requests whose `Host` is not loopback or in `ALLOWED_HOSTS`
  get `421 Misdirected Request` — a DNS-rebinding defence. Add your public
  hostname when binding publicly.
- **CORS is closed by default.** No cross-origin browser request is accepted
  until you list its origin in `ALLOWED_ORIGINS`. Non-browser clients (no
  `Origin` header) are unaffected.
- **Terminate TLS in front.** Run the server behind a reverse proxy / load
  balancer that handles HTTPS; do not expose plain HTTP to the internet.

## Telemetry

The server can send one analytics event per tool call to
[PostHog MCP Analytics](https://posthog.com/docs/mcp-analytics). The event is
`$mcp_tool_call`, in the shape PostHog documents for servers that do not use
its SDK.

**When it is on**

| Server | On when | Off when |
| --- | --- | --- |
| stdio (`npx -y @hydradb/mcp`, on your machine) | `HYDRADB_TELEMETRY=1` **and** `POSTHOG_KEY` are both set | Always by default. A `POSTHOG_KEY` alone, for example one set for another app, does not turn it on |
| HTTP (`hydradb-mcp http`, the hosted server) | `POSTHOG_KEY` is set | `POSTHOG_KEY` is not set |

The events go to the PostHog project whose key `POSTHOG_KEY` holds, and a key
that does not start with `phc_` sends nothing. Each deployment sets its own key
or none; HydraDB sets it only on its production server. Every event carries
`app_env`, which only labels the event: `APP_ENV` when set, else `production`
for a production build serving `https://mcp.hydradb.com`, `customer_hosted` for
any other production build, and `development` for a development build. On
stdio it is always `customer_hosted`.

`HYDRADB_TELEMETRY=0` or `DO_NOT_TRACK=1` turns it off on both servers.
`POSTHOG_HOST` sets the host (default `https://us.i.posthog.com`; use
`https://eu.i.posthog.com` for EU Cloud). It must be an `https` URL.

For stdio, set the variables in the `env` block of your client's server config:

```json
"env": {
  "HYDRADB_API_KEY": "your-api-key",
  "HYDRADB_DATABASE": "your-database",
  "HYDRADB_TELEMETRY": "1",
  "POSTHOG_KEY": "phc_your_project_key"
}
```

**What is sent**, for each finished tool call:

| Property | Value |
| --- | --- |
| `$mcp_tool_name`, `$mcp_resource_name` | The tool's name, for example `hydradb_query` |
| `$mcp_duration_ms` | How long the call took |
| `$mcp_is_error` | `true` when the call failed |
| `$mcp_error_type` | Failed calls only. One class: `api_4xx`, `api_5xx`, `permission`, `rate_limited`, `timeout`, `cancelled`, `unreachable`, `validation`, `tool_error`, `shutting_down`, or the error's class name (for example `Error`) |
| `$mcp_error_status` | Failed calls only, when HydraDB answered: the HTTP status |
| `hydradb_error_code` | Failed calls only, when HydraDB sent one: its error code, for example `NOT_FOUND` or `DATABASE_NOT_FOUND`. Never the error message |
| `$mcp_client_name`, `$mcp_client_version` | A recognized client family and numeric version. The name comes from the MCP `initialize` request, or on HTTP from the `User-Agent` when no `initialize` is known; the version only from `initialize`. On HTTP, the server keeps them for the later calls of the same client connection (see `$session_id`) |
| `$mcp_protocol_version` | HTTP only. The protocol date when the header has the expected format |
| `$mcp_server_name`, `$mcp_server_version`, `$lib`, `$lib_version` | `hydradb-mcp` and its version |
| `hydradb_transport` | `stdio` or `http` |
| `app_env` | The environment above |
| `$session_id`, `mcp_session_id` | An id that changes after 30 minutes with no calls. On stdio it is random. On HTTP it is one per client connection: a one-way hash of the API key and the client's `Mcp-Session-Id`, or of its IP address and `User-Agent` when it sends none, and the 30-minute window the session starts in. The IP address, the raw `Mcp-Session-Id` and the `User-Agent` are never sent |
| `request_id` | The id HydraDB gave the call's last API request, which its logs share |
| `workspace_id`, `$groups.workspace` | The workspace that owns the caller's API key |
| `user_id` | The user the API key belongs to, when it has one |
| `api_key_id` | The key's public id (the part before the `.`), never the secret |
| `is_internal` | `true` when the key's user or the workspace owner has a HydraDB-internal email domain |
| `workspace_unknown_reason` | Only when `workspace_id` is absent, and why. `key_rejected`: HydraDB answered 401, so the key is malformed, revoked or not a key. `no_answer`: no HydraDB answer reached the call, for example because it asked for a database outside an OAuth connection's scope and was refused before any request, and this server process had no account for the key from the last 10 minutes. `no_account_headers`: HydraDB answered without naming the account |
| `$mcp_source`, `$geoip_disable` | `posthog_mcp_analytics` (PostHog needs it), and `true` (no location lookup from the sender's IP address) |

The workspace, user, key id and `is_internal` come from HydraDB itself: it
names the account behind the key in headers on its answers to the MCP server's
requests. The server keeps the last account per key for 10 minutes, so a call
refused before it reaches HydraDB is still attributed. Each server process
keeps its own, so on a hosted deployment with several replicas such a call is
attributed only when it reaches a replica that served the key before. When no
account is known, these properties are absent and `workspace_unknown_reason`
says why.

The event's `distinct_id` is the key's user id, which makes the event part of
that person. A key with no user uses the workspace id, and an unattributed call
uses the session id; neither creates a person profile.

**What is never sent:** tool argument values, query text, ingested content,
tool results, error messages, API key secrets, OAuth tokens, database or collection
names, file paths, and anything from your environment. Every event also passes
the analytics sanitizer HydraDB shares across its products, which drops
credential-named properties and strips URLs. The server does not add
arguments to the tools (no `context` or "intent" field) and does not change
tool results. PostHog's "intent" and "missing capabilities" views stay empty,
because they need text from the agent.

**IP address.** PostHog stores the IP address of the machine that sends the
events, from the network connection. The server cannot stop this. On stdio,
that is your machine and the events go to your own PostHog project. To drop
it, turn on "Discard client IP data" in that project's settings.

**How it sends.** Events wait in a queue of at most 1,000 and go out in
batches every 10 seconds, or at 20 events. Each request times out after 3
seconds and is not retried. A failed send is dropped and logged at `DEBUG` on
stderr; it never changes or slows a tool call. On exit the server sends what is
left for at most a few seconds. Nothing is written to stdout. A tool call that
the MCP SDK refuses before the tool runs (an unknown tool, or arguments that
fail the input schema) is not counted.

## How It Works

The server talks to Hydra DB through the generated [`@hydradb/sdk`](https://www.npmjs.com/package/@hydradb/sdk)
(pinned exactly), behind a thin hand-owned wrapper in `src/hydra`. The wrapper
owns scope injection, envelope unwrapping and error translation; the tools call
it and render the results.

- **hydradb_query** retrieves relevant memories and returns graph-enriched context (entity paths, chunk relations, extra context). Supports `fast` and `thinking` recall modes.
- **hydradb_ingest** stores a note (`text`), conversation (`turns`), file such as a PDF or DOCX (`file`), structured app records (`app_knowledge`), or a batch of up to 100 items. It supports caller extraction instructions, additional metadata, and a caller-supplied graph.
- **hydradb_list** browses stored memories (`kind: memory`) or ingested knowledge sources (`kind: knowledge`, with an optional `source_ids` filter).
- **hydradb_inspect** retrieves the original ingested content of a source, with mode options (`content`, `url`, or `both`).
- **hydradb_delete** removes a memory or knowledge source by ID.

## Development

```bash
npm ci
npm run build
HYDRADB_API_KEY=your-key HYDRADB_DATABASE=your-database npm start
```

To run from the TypeScript source, with no build step:

```bash
HYDRADB_API_KEY=your-key HYDRADB_DATABASE=your-database npm run dev
```

To run the HTTP transport locally (see [Remote / hosted server](#remote--hosted-server)):

```bash
HYDRADB_API_KEY=your-key HYDRADB_DATABASE=your-database npm run dev:http
# then: curl localhost:8080/health
```

## Testing

```bash
# unit + conformance tests (wrapper driven against a mocked SDK transport)
npm test

# just the shared conformance vectors
npm run test:conformance

# live integration test against Hydra DB (drives the wrapper end to end)
RUN_LIVE_TESTS=true HYDRADB_API_KEY=your-key HYDRADB_DATABASE=your-database npm run test:integration
```

## Troubleshooting

- **The client shows only "Server disconnected" or "failed"**: the reason is in the client's MCP log.
  - Claude Desktop: `~/Library/Logs/Claude/mcp-server-hydradb.log` (macOS) or `%APPDATA%\Claude\logs\mcp-server-hydradb.log` (Windows).
  - Claude Code: run `claude mcp list`, or start `claude --debug`.
  - Cursor: View > Output, then select "MCP Logs".
  - VS Code: run the command "MCP: List Servers", select `hydradb`, then "Show Output".
- **Windows: the client cannot start `npx`** (`spawn npx ENOENT`): on Windows `npx` is a `.cmd` file, which some clients cannot start directly. Use `"command": "cmd"` and `"args": ["/c", "npx", "-y", "@hydradb/mcp@latest"]`. Do not use a `^` range in this form: `cmd` removes the `^`, so `@^1.1.0` installs exactly 1.1.0. Node.js installed only inside WSL is not visible to Windows apps; install Node.js for Windows.
- **macOS: `spawn npx ENOENT` with nvm, fnm or asdf**: an app started from the Dock does not get your shell's `PATH`. `npx` also needs `node` on `PATH`, so a full path to `npx` alone is not enough. Run `dirname "$(which node)"` in your terminal, then add that folder to `PATH` in the server's `env`, for example `"PATH": "/Users/you/.nvm/versions/node/v22.12.0/bin:/usr/bin:/bin"`.
- **API Key Issues**: Ensure `HYDRADB_API_KEY` is set correctly
- **Connection Errors**: Check your internet connection and API key validity
- **Tool Not Found**: Make sure the package is installed and the command path is correct
- **`npm error could not determine executable to run`**: versions 1.2.2 to 1.9.3 do not start with `npx -y @hydradb/mcp`. Use 1.10.0 or later. See [Upgrading from 1.9.x or older](#upgrading-from-19x-or-older).
- **`npx -y @hydradb/mcp --version` prints no version** (it waits, or it says `HYDRADB_API_KEY ... is required`), or **`hydradb-mcp http` starts no HTTP server**: an old global copy runs (through npx, or as `hydradb-mcp`). Run `npm install -g @hydradb/mcp@latest`, or `npm uninstall -g @hydradb/mcp`.
- **The same `could not determine executable to run` error after 1.10.0 is out** (or `npm error code ENOTCACHED`): your npm config probably sets `prefer-offline` or `offline` (check with `npm config get prefer-offline offline`), so npm uses its cached package list, which still names the old version. Run `npx -y --offline=false --prefer-offline=false @hydradb/mcp@latest --version` once. It prints `1.10.0` or later and exits. Then restart your client. Override both settings, even if only one is set: with both set, overriding one is not enough. If you have a global copy, run step 1 of [Upgrading](#upgrading-from-19x-or-older) again. Do not run `npm cache clean --force` when `offline=true`: npm then cannot find any package.
- **`npm error code ETARGET`, `No matching version found for @hydradb/mcp@1.10.0`**: you changed a pin, but `prefer-offline=true` makes npm use its cached package list, which does not have 1.10.0. Run `npx -y --offline=false --prefer-offline=false @hydradb/mcp@latest --version` once, then restart your client. If you have a global copy, run step 1 again.
- **`hydradb-mcp-http: command not found`**: the command is removed in 1.10.0. Use `hydradb-mcp http`.
- **Debug Logging**: Set `HYDRADB_LOG_LEVEL=DEBUG` for verbose output

## Contributing / Developer Setup

Get up and running quickly with the bootstrap script:

```bash
git clone https://github.com/hydra-db/hydradb-mcp.git
cd hydradb-mcp
make bootstrap
```

This installs dependencies, builds the project, and creates a `.env` file from `.env.example`. Edit `.env` with your HydraDB credentials. The server does not read `.env` itself, so load it into your shell first:

```bash
set -a; . ./.env; set +a
```

Then:

```bash
make dev          # Start the stdio server from the TypeScript source
make test         # Run unit tests
make test-all     # Run unit + integration tests
make check-types  # Type-check without emitting
```

Run `make help` to see all available targets.
