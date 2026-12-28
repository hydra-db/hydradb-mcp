# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.12.1] - 2026-12-28

### Fixed

- The no-account setup command in the no-key messages and the README has
  `--email <address>`. The setup tool makes no database without it since 0.3.7.
- The no-key message says that an unclaimed database is deleted after 3 days. It
  said 30 days, which is no longer true for a new database.

## [1.12.0] - 2026-12-28

### Changed

- The README calls the client Devin Desktop, its new name (it was Windsurf), and
  lists its config paths: `~/.config/devin/mcp_config.json` on macOS and Linux,
  `%APPDATA%\devin\mcp_config.json` on Windows, and `.devin/mcp_config.json` in
  a project.

- With no API key, the stdio server's setup choice installs SelfGraph with
  `pip install "selfgraph[mcp,kuzu]"`. Before, it said `selfgraph[mcp]`, and
  that install fails. The hosted no-account line now also says: "The database
  is free for 30 days. Claim it to keep it."

- The HTTP server's `401` without credentials also names the command that creates
  a claimable database and a key with no account:
  `npx -y @hydradb/setup@latest init -y --agent generic --claimable`.

- `hydradb_query` prints stored text between two marker lines,
  `<<<source TOKEN` and `TOKEN>>>`, with a new random token for each answer. The
  text itself does not change. A client that parses the text output must read
  the result headers outside the markers. `structuredContent` is the same.

### Fixed

- `hydradb_relations` returns every relation between two entities. Before, it
  showed only the first one of each entity pair and still said "That is all of
  them." `shown` now counts relations. `limit` counts entity pairs, as in the
  API, so a page can hold more relations than `limit`.
- A line break in a title, a metadata value or a relation no longer starts a new
  line in the text of `hydradb_query`, `hydradb_list`, `hydradb_relations` and
  `hydradb_subgraph`. It is shown as a space.
- An id with a line break or `]` stays on one line and can be read back exactly.
  The text shows it as a JSON string in double quotes. Ordinary ids and
  `structuredContent` are the same.
- A trimmed `hydradb_query` body no longer ends with half of an emoji.

### Security

- **Breaking for single-tenant Docker:** the HTTP server refuses to start when it
  holds an API key and `BIND_ADDRESS` is not a loopback address. The Docker image
  always binds `0.0.0.0`. To start it, publish the port on your machine only
  (`-p 127.0.0.1:8080:8080`) and set `HYDRADB_MCP_ALLOW_UNAUTHENTICATED=1`. Before,
  the server printed a warning, and the documented command published the port on
  every network interface. A server with no key in its environment does not change.
- On an HTTP server that holds an API key (single-tenant), a request with no key
  can now use only `HYDRADB_DATABASE`, and only `HYDRADB_COLLECTION` when that is
  set. Before, the `database` and `collection` arguments of a tool could name any
  other one. Such a request also can no longer change connectors. When only
  `HYDRADB_COLLECTION` is set, the graph tools use that collection and not
  `default` (to keep `default`, set `HYDRADB_GRAPH_COLLECTION=default`). A connection that is
  limited to a collection, OAuth included, can no longer create a graph database
  with `hydradb_graph_admin`. A caller that
  sends its own key, the hosted server and stdio do not change. To restore the
  old behavior, set `HYDRADB_MCP_ALLOW_ALL_DATABASES=1`.
- `cross-spawn` in the lockfile moves from 7.0.6 to 7.1.2, past
  GHSA-ghv9-86vm-4v8m. It comes in through `@modelcontextprotocol/sdk`.

## [1.11.4] - 2026-12-14

### Added

- `mcpName: "com.hydradb/mcp"` in `package.json`, so the Official MCP Registry
  can confirm that this package belongs to the `com.hydradb/mcp` listing.

### Fixed

- The stdio server starts with only `HYDRADB_API_KEY`. Before, it exited when
  `HYDRADB_DATABASE` was not set, so a new user could not call
  `hydradb_databases` or `hydradb_database_create`. Tools that need a database
  now take `database` or return a clear error, as on the hosted server.
- A starter-credit refusal (HTTP 402 `PLAN_LIMITED`, `DAILY_READ_LIMIT` or
  `DAILY_LIMIT`) now reads as one line: "Your HydraDB workspace is read-only
  until you add a plan: <upgrade_url>" or "Daily <counter> limit reached
  (<used>/<limit>); resets at <resets_at>". Connector tools no longer answer
  a 402 with "review connector health and retry". A 402 was already never
  retried.

## [1.11.3] - 2026-12-11

### Changed

- With no API key, the stdio server prints a setup choice, hosted first.
  Before, it printed "HYDRADB_API_KEY ... environment variable is required".
  Option 1 is hosted HydraDB. With no account,
  `npx -y @hydradb/setup@latest init -y --agent generic --claimable` makes a
  claimable database. With an account, get a key at
  https://dashboard.hydradb.com/keys. Then start the server with
  `npx -y @hydradb/setup@0 mcp`, which reads the key that setup wrote, or set
  `HYDRADB_API_KEY` and `HYDRADB_DATABASE`. Option 2 is local dev mode with
  SelfGraph (`pip install "selfgraph[mcp]" && selfgraph install`). The server
  still exits 1 and writes nothing to stdout. Nothing changes when a key is
  set.
- Hosted tool-call analytics name the caller. Each `$mcp_tool_call` carries
  `workspace_id`, `user_id`, the public `api_key_id`, `$groups.workspace`,
  `is_internal`, `mcp_session_id` and HydraDB's `request_id`, read from the
  headers HydraDB answers the server's own requests with. `distinct_id` is the
  key's user id, or its workspace id with no person profile; it is no longer a
  hash of the key.
- **Breaking for analytics:** the PostHog project key is now `POSTHOG_KEY`,
  the name HydraDB's dashboard and API use. `POSTHOG_PROJECT_TOKEN` is no
  longer read: if you set it, rename it to `POSTHOG_KEY`. On stdio keep
  `HYDRADB_TELEMETRY=1` as well; both are still required, so a `POSTHOG_KEY`
  set for another app sends nothing. The HTTP server sends when `POSTHOG_KEY`
  is set. A key that does not start with `phc_` sends nothing.
- Every event carries `app_env` (`production`, `staging`, `development`,
  `preview` or `customer_hosted`), from `APP_ENV` or else the deployment. It
  only labels the event and never picks the project.
- Every HydraDB request sends `X-HydraDB-Client: hydradb-mcp/<version>`, and
  analytics events pass the sanitizer HydraDB shares across its products.

### Fixed

- `hydradb_connector_connect` analytics now name the caller. The tool used to
  build its dashboard link without calling HydraDB, so its `$mcp_tool_call`
  had no `workspace_id`, `user_id` or `api_key_id`. It now reads the provider
  catalog (`GET /connectors/providers`) first, which also rejects a provider the
  catalog does not list with an error naming the available ones.

- `hydradb_relations` with a small `limit` no longer stops early (OSS-120). When
  many relations share one timestamp, the API can return a page with no cursor.
  The tool now asks again with a larger limit (up to 200) to get a cursor.
  A new `truncated` field is true when more relations exist. `has_more` stays
  true only when `next_args` continues the list, as in the other tools. When the
  server gives no cursor, even at limit 200, `truncated` is true, `has_more` is
  false, and the text says what can still help. An empty page that is truncated
  is not the end, so the memory-graph fallback does not replace it.
- `hydradb_query` with `kind: "all"` could show the graph facts of one source
  under a chunk from another source. The server can send the same relation
  group id twice in one response (knowledge and memory both number from `p_0`),
  and the renderer kept only the last relation for each id. The renderer now
  keeps every relation and matches each chunk to its own relations. Output for
  responses with unique group ids does not change.
- Tool-call analytics on the HTTP server (OSS-126). Calls from one client
  connection now share one `$session_id`, which changes after 30 minutes with
  no calls. Before, each call was its own session. The connection is a
  one-way hash of the API key and the client's `Mcp-Session-Id`, or of its IP
  address and `User-Agent`. Replicas pick the same id for a client without
  shared state. Each call now has the client name and version from that
  connection's `initialize` request. A failed call now has HydraDB's error
  code in `hydradb_error_code` (for example `DATABASE_NOT_FOUND`), never the
  message.
- `hydradb_query` accepts `collections` as an object of weights, for example
  `{ "policies": 2, "handbook": 1 }`, as well as a list of names. Before, the
  tool schema refused the object form. An empty list or object, and a negative
  or non-finite weight, are refused. Each named collection is still checked.
- On the HTTP server, a request with no API key can no longer choose the
  database or the graph database. It runs with the operator's key, so it now
  uses only `HYDRADB_DATABASE` and the operator's graph database settings, and
  ignores `X-HydraDB-Database` and `X-HydraDB-Graph-Database`.
- On the HTTP server, the collection now follows the same rule as the
  database. A request with no API key uses only the operator's
  `HYDRADB_COLLECTION` and ignores `X-HydraDB-Collection`. A request with its
  own API key uses only the `X-HydraDB-Collection` header, and never the
  operator's collection. OAuth sign-ins do not change.

## [1.11.2] - 2026-12-09

### Fixed

- `hydradb_database_delete` said "deletion was deletion_scheduled". It now says
  "Deletion of database X is scheduled", followed by the API message.
- An E9003 ingest refusal said "Set upsert=true". The tool argument is
  `overwrite`, so the text now says "Set `overwrite: true`".
- `hydradb_delete` said "memorys", and a partial delete did not name the ids
  that stayed. It now says "memories", names each id it did not delete with the
  reason, and says which collection it looked in, so an id in another collection
  is easy to find.
- Connector completion links now default to `https://dashboard.hydradb.com`, the
  host the dashboard is served from. `https://app.hydradb.com` only redirects
  there. The README no longer tells operators to set `HYDRADB_OAUTH_ISSUER` to
  the dashboard's `NEXTAUTH_URL`: on production that host redirects, and MCP
  clients do not follow a redirect on the token request, so sign-in hung
  (ENG-5783).
- `hydradb_subgraph` and `hydradb_relations` found nothing for a memory id from
  `hydradb_query` or `hydradb_list` unless the caller passed `kind: "memory"`.
  With `kind` unset they now look in memory when knowledge has nothing, and say
  so. `hydradb_query` shows `kind: memory` or `kind: knowledge` next to each id
  (OSS-121).
- `hydradb_status` called `graph_creation` "not yet searchable". It is
  searchable; only the graph is still being built. The result now also gives
  `searchable` and `graph_complete` for each id (OSS-124).
- Error and status texts named REST endpoints (`GET /databases`,
  `POST /byog/query`). They now name the tool to call. A batch ingest lists the
  item ids in its text. Stats say that a row is a chunk, not a document.
  `hydradb_database_create` states and checks the name rule. The ingest
  descriptions of `is_markdown`, `kind` and `collection` now match what the
  server does (OSS-125).
- The `hydradb_graph_query` description said large results are truncated on the
  server. HydraDB returns every row. The tool now says so, bounds its
  structured rows by size as well as by count, and stops reading a response
  larger than 16 MB (OSS-133).
- The graph dialect text said not to send index statements. On the engine most
  collections use, an edge batch without an index on `id` scans the collection
  per row and times out near 30,000 nodes. The text now says to create the index
  first, and a write timeout says the same (ENG-5596).
- Tools now refuse arguments they do not take. Before, the server dropped an
  unknown argument and ran the call without it, although `tools/list` says
  `additionalProperties: false`. For example, `acl` on a text ingest was dropped,
  so a note the caller meant to keep private was readable by every principal.
  The error names the unknown key and lists the accepted ones. For `acl` on an
  ingest, it points to `app_knowledge` items, and warns that `hydradb_update`
  with `acl` after an ingest leaves the item readable until the update completes.
- The `hydradb_feedback` description named `ground_truth.answer` and
  `ground_truth.source_ids`. The real arguments are `ground_truth_answer` and
  `ground_truth_source_ids`.

### Changed

- `tools/list` is smaller (OSS-122). With an org that has no connector it went
  from 39 tools and 102,809 bytes to 26 tools and about 78.6 KB. The 13
  connector tools that act on an existing connector are listed only when the org
  has one (`HYDRADB_MCP_CONNECTOR_TOOLS=1` lists them always); they stay
  callable. The long `database`, `collection` and `acl` texts are in the server
  instructions once, under SHARED PARAMETERS, instead of on every tool. The
  `$schema` line is gone from each listed schema, and some `hydradb_query` and
  `hydradb_list` texts are shorter.
- The hosted server accepts a connection without `X-HydraDB-Database` (OSS-123).
  `hydradb_databases`, `hydradb_database_create` and the connector tools work
  without a database. A tool that needs one fails with an error that says to
  pass `database`. The API key still decides which databases a call can reach.
- The `401` text names `https://dashboard.hydradb.com`, and the OAuth
  `resource_documentation` link is `https://docs.hydradb.com/plugins/mcp`.

## [1.11.1] - 2026-12-03

### Fixed

- The HTTP server starts on Windows. `node dist\http.js` and
  `npm run start:http` exited at once with no output and no listener, because
  the run-as-script check compared a file URL with a Windows path as strings.
  The check now compares file paths. A `windows-latest` CI job starts
  `node dist\http.js` and `node dist/cli.js http` and calls `GET /health`.
  The same fix starts the server when `dist/http.js` is run through a
  symbolic link.
- A tool error from a 400 or 403 answer keeps the API request id, for
  example `(request_id: req_…)`. The SDK renames `meta.request_id` to
  `meta.requestId` on these answers, and the error text read only the first
  name. Support needs this id to find the request.

### Changed

- README: Claude Code setup with an API key, config file paths for macOS and
  Windows, PowerShell commands for the HTTP server, where each client writes
  its MCP log, Windows and macOS `npx` notes, and what the two Docker startup
  warnings mean. `is_markdown` is marked memory only, and the `.md` added to a
  knowledge title is documented.
- `package.json` has `repository`, `homepage` and `bugs`, so the npm page
  links to GitHub.

## [1.11.0] - 2026-12-03

### Added

- Tool-call analytics for [PostHog MCP Analytics](https://posthog.com/docs/mcp-analytics).
  The server sends one `$mcp_tool_call` event per finished tool call: the tool
  name, the duration, whether it failed and a bounded error class (such as
  `api_5xx` or `timeout`), the server version, the transport, and the client's
  name and version. The hosted (HTTP) server also sends the client's
  `User-Agent` and a one-way hash of the API key. It never sends argument values,
  query text, content, results, error messages, API keys or database names.
  See [Telemetry](README.md#telemetry).
- The stdio server sends nothing unless you set both `HYDRADB_TELEMETRY=1` and
  `POSTHOG_PROJECT_TOKEN`. The HTTP server sends when `POSTHOG_PROJECT_TOKEN`
  is set. `HYDRADB_TELEMETRY=0` or `DO_NOT_TRACK=1` turns it off on both.
  `POSTHOG_HOST` sets the PostHog host (default `https://us.i.posthog.com`).
- Sending never slows or fails a tool call. Events wait in a bounded queue
  (1,000 events) and go out in the background. Each send times out after 3
  seconds. On exit the server sends what is left for at most a few seconds.
  A failed send is dropped and logged at DEBUG on stderr. No new dependency.

## [1.10.0] - 2026-12-02

### Added

- `hydradb-mcp --help` (or `-h`) prints usage, and `hydradb-mcp --version`
  (or `-v`, `-V`) prints the version. Both exit 0 before a server starts.
  They count only as the first argument, or the first after `http`. Anywhere
  else they are unknown arguments. A leading `--` (as in
  `npx -y @hydradb/mcp -- http`) is ignored. The usage shows both
  `hydradb-mcp http` and `npx -y @hydradb/mcp http`.

### Fixed

- `npx -y @hydradb/mcp` starts the server again. From 1.2.2 to 1.9.3 the
  package had two commands, `hydradb-mcp` and `hydradb-mcp-http`, and npx
  stopped with "could not determine executable to run". Every documented
  client config used this form, including `@latest` and `@^1.1.0`.
- `hydradb_database_create`, `hydradb_database_delete` and
  `hydradb_database_schema_update` no longer blame every 403 on a read-only
  key. A 403 whose message says the key's scope does not permit the operation
  gets the write-permission advice. On delete and schema update, a 403 with
  an empty body (no body, `null`, a whitespace-only string or `{}`) gets the
  403 text and then the hint "If this credential is read-only, it cannot
  perform database writes; verify its permissions or reconnect with write
  permission." On create, the SDK turns an empty 403 into an error with no
  status, which is passed on unchanged. Any other 403, such as a plan limit,
  a firewall's plain text or a proxy's HTML page, is shown as the API or
  proxy answered it, with no advice. An error with another status, or with no
  status, is passed on unchanged.
- A request with a Host that is not allowed gets a 421 that names the refused
  Host (cut at 200 characters, with `…`) and the `ALLOWED_HOSTS` setting, not
  only "Misdirected request". For a Host with a port it says to add the host
  and port; for a Host with no port it says to add the host as sent. A request
  with no Host header gets "the request has no Host header". The allowed
  values are never listed.
- The HTTP server logs one line for each distinct refused Host (and one for
  a request with no Host), at every log level, for the first 100 values.
  One more line then says that further refused Hosts are not logged. After
  that, a refused Host is logged only at `HYDRADB_LOG_LEVEL=WARN` or lower,
  as before. The line names the Host and `ALLOWED_HOSTS`, never the allowed
  values.
- The HTTP server warns at startup about an `ALLOWED_HOSTS` entry with a
  scheme, a path, a wildcard or a range (for example `https://mcp.example.com`,
  `*.example.com` or `10.0.0.0/8`), because such an entry never matches a
  Host header. Entries must be an exact host or host:port.

### Changed

- `hydradb-mcp` is now the only command. `hydradb-mcp http` (or
  `npx -y @hydradb/mcp http`) starts the HTTP server.
- Removed the `hydradb-mcp-http` command. It never started a server: it
  exited 0 with no output and no listener. `node dist/http.js`, the Docker
  image and `npm run start:http` do not change.
- An argument that `hydradb-mcp` does not know (for example `htpp`) prints
  one line to stderr and starts the stdio server, as before. Before, it
  printed nothing. stdout stays JSON-RPC only.
- `hydradb-mcp http` with more arguments prints one line to stderr that
  names the env var to use (`--port 9000`: use `PORT=9000`), then starts the
  HTTP server. Options still come only from env vars. The value in that hint
  has control characters removed and is cut at 64 characters, so the warning
  stays one line. A flag with no value, or with an empty one, gives
  `set PORT` (or the matching env var).

## [1.9.3] - 2026-11-28

### Changed

- The `hydradb_graph_query` description and the README "Supported Cypher"
  section say that graph collections run on one of two engines while HydraDB
  moves them to the newer one, and list the Cypher both answer alike, as probed
  on production and staging. Nodes carry an integer `id` and go in through
  `UNWIND $rows AS row MERGE (n {id: row.id}) SET n:Label, ...`. Edges carry an
  integer `id` and go in through
  `UNWIND $edges AS e MATCH (a:Label {id: e.src}) MATCH (b:Label {id: e.dst}) MERGE (a)-[r:TYPE {id: e.id}]->(b)`;
  both batches are safe to re-run. `SET`, `REMOVE`, `DETACH DELETE` and typed
  edge `DELETE` work on matched items. The text warns against writing an edge
  together with its nodes (one engine links the existing nodes, the other
  creates new ones), names what the newer engine refuses, names the reads that
  fail on one engine (`EXISTS { ... }`, bare pattern predicates, `shortestPath`,
  `length()`, `nodes()`, untyped relationships and others), gives portable
  forms for "has a relationship" and "has none", says to return properties
  rather than whole nodes because the older engine reports its own internal
  ids, and says `EXPLAIN`/`PROFILE` are refused on one engine and run the query
  on the other. It no longer suggests `SET n += row`, a labelled `MERGE` in a
  batch, `CREATE (a {id: e.src})-[:KNOWS]->(b {id: e.dst})` edge batches,
  one-hop edge writes with inline nodes, or index management (ENG-3448).
- `drop_collection` notes that a collection leaves the listing when the drop
  succeeds, that a very large collection can need a retry, that storage is
  retained, and that a write during a drop can survive it (ENG-3448).

## [1.9.2] - 2026-11-28

### Fixed

- `hydradb_update` and `hydradb_delete` are sent once after a 5xx or a dropped
  connection, as `hydradb_ingest` already was, and the error says the outcome is
  unknown. A repeated delete used to report a source it had just removed as
  still there (ENG-5285).
- A write counts as done only when its answer confirms it. A 200 with an HTML
  page or with `{}` made `hydradb_ingest`, `hydradb_delete`, `hydradb_feedback`,
  `hydradb_delete_collection`, `hydradb_connector_sync` and `hydradb_graph_admin`
  `create_database` report success; they now fail, show what came back, and say
  the write may or may not have applied (ENG-5286).
- `hydradb_inspect` reports a 200 it cannot read as such, instead of
  `Could not fetch source ...: [object Object]` (ENG-5286).
- A rating-only `hydradb_feedback` call returns the validator's reason instead
  of `Cannot set property message of [object Object] which has only a getter`.
  No tool error is replaced by that TypeError any more (ENG-5287).
- `hydradb_databases` lists only the databases the API returned, and says when
  the connection's default database is not among them (ENG-5287).
- A knowledge item whose title ends in a full stop is stored as `title.md`, not
  `title..md` (ENG-5287).
- `hydradb_list` by ids that match nothing names those ids and the scope it
  searched, instead of reading as an empty workspace default (ENG-5287).
- `hydradb_update` on a connection with no default collection edits an item in
  the workspace default collection: it looks up the collection the item is
  stored in, since the API needs one named on an edit (ENG-5287).
- With `structured: true`, a `hydradb_query` whose text was cut lists in
  `sources` only what the text shows, and carries `shown`, `total` and
  `truncated` (ENG-5287).
- `hydradb_list` with `kind: "memory"` shows a memory's title labelled as a
  title instead of as the memory's text. The list API returns no memory text;
  `hydradb_inspect` reads it (ENG-5287).
- `hydradb_subgraph` no longer prints `(untitled)` for members the API sends
  without a title (ENG-5287).

## [1.9.1] - 2026-11-28

### Fixed — `hydradb_list` shows the fields a caller asked for

`hydradb_list` with `include_fields` printed each field as JSON cut at 150
characters. A connector row carries 600 to 760 characters of
`additional_metadata`, so every connector row lost its later keys in the text
(`slack_ts`, `github_issue_number`) while `structuredContent` kept them, and a
host that shows only the text saw less than a host that reads the structured
output. The text now prints the same bounded copy the structured output
carries, and a row whose fields were cut says so. The page allowance for
projected fields is 80,000 characters instead of 20,000, which holds a full
page of 100 connector rows whole; before, the last rows of a 50-row page lost
their fields (ENG-5283).

### Fixed — saving text as knowledge

`hydradb_ingest` with `kind: "knowledge"` and `text` failed every time with
`400 INVALID_INPUT` "unsupported key(s) [title]". The server sent the title
inside `document_metadata`, where the API accepts no such key. The API takes a
document's title from its filename, which the server already sets to
`<title>.md`, so the extra key is gone and the save goes through. Files and
memories were not affected.

## [1.9.0] - 2026-11-26

### Added — `include_table_sql` and `table_limit` on `hydradb_query`

`hydradb_query` refused both table options because its input schema did not
list them. An agent that queries structured tables (CSV, Excel, PDF tables)
can now pass `include_table_sql: true` to get the SQL statement behind a table
answer, shown verbatim under `SQL executed` and returned in
`tabular_data.sql` with `structured: true`, and `table_limit` (1-100) to cap
the rows returned. Both also apply with `response_format: "markdown"`, where
Hydra DB's own rendering prints the SQL. The pinned SDK (2.1.8) has no field
for either, so the server adds them to the `/query` body itself (ENG-4641).

### Fixed — `hydradb_status` stops waiting on errored sources

`hydradb_status` treated only `completed` and `failed` as final, but the API
reports a failure as `errored` and never returns `failed`. A source that
errored was reported as "still indexing", so an agent kept polling it. It now
counts `errored` as final and says how many reported errored, without
assuming why: `errored` can also mean the status lookup itself failed
(ENG-3906).

### Fixed — OAuth discovery behind an MCP path prefix

Path-prefixed MCP deployments now serve protected-resource metadata through
both prefix-preserving and prefix-stripping proxies, including the RFC 9728
path-inserted alias. Unsupported `HYDRADB_MCP_PUBLIC_URL` layouts now fail at
startup with a clear error instead of silently disabling OAuth.

## [1.8.0] - 2026-11-11

### Added — `hydradb_update`

`hydradb_update` edits one existing context item without re-ingesting it. It
merges `database_metadata` and `additional_metadata`, or replaces the complete
ACL. An omitted ACL stays unchanged; `[]` or `null` makes the item private;
`["__public__"]` makes it public to identified callers. The tool reports
partial commits and search-index ACL synchronization failures as retryable,
idempotent errors instead of claiming complete success.

### Fixed — list failures stay failures and empty queries keep their request id

- `hydradb_list` now reports the documented degraded memory-store response as
  an error instead of saying that no memories exist. Every list path also
  rejects malformed successful responses, including proxy login pages.
- `hydradb_status` and `hydradb_databases` reject malformed successful
  responses instead of presenting missing arrays as valid empty results.
- Memory lists now read the camelCase fields returned by SDK 2.1.8, so valid
  rows do not disappear.
- Empty `hydradb_query` results now print their request id in text and
  structured modes, so callers can submit retrieval feedback.

## [1.7.0] - 2026-11-03

### Added — dashboard connector completion

`hydradb_connector_connect` accepts only a provider and returns a safe dashboard
completion link. `hydradb_connector_reconnect` authorizes the connector and returns
its dashboard drawer link. Neither flow
accepts or returns provider credentials, and both report `completed: false` until the
dashboard finishes the credential-bearing request. `HYDRADB_OAUTH_ISSUER` selects the
dashboard origin and defaults to `https://app.hydradb.com`.

### Added — credential-free connector write tools

Eight tools now update noncredential connector settings, start syncs, pause and
resume connectors, add and manage resources, and delete connectors.
Database- and collection-confined connections fail closed before any mutation and
send no connector API request because connector endpoints cannot enforce those grants
atomically. Destructive annotations cover connector settings, resource add, resource
ACL/instruction changes, and deletions; resource add is non-idempotent. No write schema
accepts provider credentials, including credential-like metadata and private-key fields.

### Added — connector read tools

Seven read-only tools now cover the provider list, one provider's metadata,
connector lists, connector details, plain-language sync health, resource discovery,
and added resources. The 17 connector tool names follow the connector section of
`CONTRACT.md`. `HYDRADB_MCP_CONNECTOR_TOOLS=0` withholds the family; it
is enabled by default.

Database-confined OAuth connections filter connector lists, hide org-wide
connectors with no database, authorize every by-ID read, and filter resources
by their effective destination database. Provider credential schemas are
metadata only. Defaults, examples, constants, and unknown schema extensions
are removed before the schema enters model context.

### Added — structured app knowledge with access lists

`hydradb_ingest` now accepts structured email, message, ticket, knowledge-base,
comment, meeting, and custom records through `app_knowledge` on split databases.
Each record preserves its provider fields, attachments, relations, metadata, and
access list. The tool documents private, public, unrestricted, and re-ingest ACL
semantics and reports ambiguous public access.

### Added — batch ingest and caller-controlled extraction

`hydradb_ingest` now accepts up to 100 same-kind items in one API request.
Memory items accept caller extraction instructions and additional metadata.
Memory and knowledge items accept a caller-supplied graph keyed by the item id.
The tool generates missing batch ids and reports each item's status.

### Added — complete knowledge document metadata

`hydradb_ingest` knowledge writes now preserve caller ids, metadata, additional
metadata, explicit relations, inference control, evidence kind, and evidence
subject in the API's per-document metadata.

### Fixed — ingest outcomes and supported fields are preserved

`hydradb_ingest` now reports accepted ids, rejected items, and stored titles.
An all-failed ingest is an MCP error, while partial success keeps the stored
items available to the caller. Conversation ingest now forwards `metadata` and
`observation_date`. Knowledge titles that already end in `.md` no longer get a
second extension; queries still search the historical doubled form.

### Added — `hydradb_ingest` takes files

`hydradb_ingest` has a new `file` argument for PDF, Word, PowerPoint,
spreadsheets, OpenDocument, iWork, images and text files. They are uploaded as
`documents` on POST /context/ingest and indexed as knowledge. The title is
`title` when given (the upload is renamed to it), otherwise the filename.

- `file.content_base64` carries the bytes in the tool call, up to 8 MB. This is
  how files reach the hosted server, which cannot read the caller's disk.
- `file.path` reads a local file, up to the API's 50 MB, on the stdio server
  only; the hosted server refuses it.
- Oversized files and unreadable formats are refused before upload, with the
  limit or the accepted formats in the message. The limits are in the tool
  description.
- The hosted server's request body limit is now 16 MB (was 8 MB), so an 8 MB
  file fits in one call.

### Changed — retries, timeouts and cancellation

- **One deadline per tool call.** `HYDRADB_TIMEOUT_SECONDS` now bounds the
  whole call, every attempt and wait included, instead of each attempt. The
  default is 45s (was 30s per attempt, up to ~90s with retries), so a call ends
  before a 60s host timeout. The error names the deadline and lists every
  attempt, not just the last one.
- **No blind retry of writes.** Ingest, Cypher, feedback and database or
  collection creation and deletion are retried only after a failure that shows
  Hydra DB did not act on them (429, 408, connection refused). After a 5xx, a
  dropped connection or the deadline they are not retried, and the error says
  the outcome is unknown. Reads retry as before.
- **`Retry-After` is honoured** in both forms (seconds and HTTP date) on every
  call, within the deadline. A wait that would end past the deadline fails at
  once with the server's answer.
- **Cancellation stops retrying.** A cancel during the wait between attempts
  ends the call with no new attempt.
- **Cancel works on the hosted server.** Each HTTP request gets its own MCP
  server instance, so a `notifications/cancelled` POST never reached the call
  it named. Running calls are now registered by caller and request id, and a
  cancel from the same credential stops the call and its upstream request.
- **Tool annotations.** `hydradb_ingest` (and its legacy aliases) is marked
  destructive, since it overwrites a document with the same source id, and
  not idempotent. `hydradb_graph_query` is marked not idempotent.
- The SDK's own retry loop is turned off (`maxRetries: 0`); one policy in
  `src/hydra/retry.ts` now covers SDK and hand-rolled calls alike.


### Added — MCP database management tools

Added `hydradb_database_create`, `hydradb_database_delete`,
`hydradb_database_readiness`, `hydradb_database_stats`,
`hydradb_database_schema_inspect` and `hydradb_database_schema_update` (additive
only). `hydradb_databases` and the new tools are available to API-key, stdio, and
OAuth connections. OAuth database confinement now applies before create, delete,
readiness, stats, and metadata-schema requests. Deleting the connection's own
default database is refused, and write-permission failures explain how to use a
writable credential. `HYDRADB_MCP_DATABASE_TOOLS=0` withholds the six new tools.

## [1.6.0] - 2026-10-28

### Fixed — `hydradb_query` title filter missed documents saved through `hydradb_ingest`

Knowledge text is uploaded as `<title>.md` and the server takes the title from
the filename, so "Q3 Roadmap" is stored as "Q3 Roadmap.md" and a title filter
of "Q3 Roadmap" matched nothing (and "Plan.md" was stored as "Plan.md.md").
Each title is now searched as given and with `.md` added.

### Added — `hydradb_list` filters, field selection, threads and `kind: "all"`

`hydradb_list` now takes the `/context/list` options it was missing:

- `metadata` and `additional_metadata`: exact-match filters on stored metadata,
  for memories and knowledge. `connector_id` is merged into
  `additional_metadata`; two different connector ids are refused.
- `include_fields`: return only the named fields per row, shown under each row
  and in `structuredContent` as `fields`, bounded to 2,000 characters per
  row and 20,000 per page with the JSON structure kept; a cut row carries
  `fields_truncated: true`. Names the API does not project (such as
  `content`) are refused before the call.
- `group_threads`: comments and replies come back nested under their parent
  row, in the text and in `structuredContent` as `comments`.
- `kind: "all"`: memories and knowledge in one page, instead of two calls.

`include_fields` and `group_threads` apply to source rows, so they are refused
with `kind: "memory"` rather than ignored.

A listing that uses any of these options still makes its own HTTP call rather
than going through the SDK: SDK 2.1.8 renames row fields
(`additional_metadata` comes back as `additionalMetadata`), while a projection
is looked up by the names the caller asked for. Plain and source-field lists go
through the SDK.

### Added — `hydradb_relations`

A new read-only tool over `GET /context/relations`: the knowledge-graph
relations of one item, or of the whole collection when `id` is omitted, with
the evidence passage for each. Pages with `cursor` (`next_cursor` from the
previous call), takes `acl`, and asks for 50 relations by default (max 200)
rather than the API's 5000.

### Added — `hydradb_query` takes every documented query field

`hydradb_query` now accepts the six `POST /query` fields it did not:
`additional_context`, `alpha` (0 to 1, or `auto`), `query_by` (`hybrid` or
`text`), `query_forceful_relations`, `temporal_reasoning` and `response_format`.

- `alpha` is hybrid only. It is refused with `operator` or `query_by: "text"`,
  and the 0.8 default is no longer sent on a `query_by: "text"` query.
- `response_format: "markdown"` returns Hydra DB's own Markdown rendering as-is,
  with the searched scope and the request id, under the same size cap. It has
  no per-chunk source ids; use the default rendering when you need them.

### Changed — `@hydradb/sdk` 2.1.8; no more hand-written API calls

MCP now depends on `@hydradb/sdk` 2.1.8, which matches the public API spec.
Title-filtered queries, filtered lists (`external_id`, `parent_external_id`,
`url`, `provider`, `connector_id`) and deleting a collection used to bypass the
SDK with their own HTTP calls, because 2.1.4 could not send those fields. They
now go through the SDK like every other call. A title-filtered query still
returns its request id.

Along the way:

- Graph relations render the same from 2.1.8's camelCase relation fields
  (predicate, date and chunk matching), which 2.1.4 left as snake_case.
- Dated facts render unless the response says the temporal filter was not
  applied. 2.1.8 no longer carries that diagnostic, so requiring it would have
  hidden every dated fact.
- An error with no response (a cancelled or timed-out call) shows the SDK's
  message instead of an empty one.

### Security — tool errors no longer leak API key secrets or OAuth tokens

Error text is scrubbed of credentials before the model sees it, but the scrub
stopped at the `.` in a HydraDB key (`sk_<env>_<id>.<secret>`), so the secret
half survived, and it did not know OAuth tokens (`hmat_` / `hmrt_`) at all. Now:

- Full keys are removed, secret half included, however short the id.
- OAuth access and refresh tokens, and credentials in a quoted query string, are removed.
- The current connection's own key or token is removed from every tool error,
  whatever its format, including the reason in a refused delete.
- Network failures that quote the request are scrubbed too.
- Server messages inside results that are not errors (a partly failed ingest,
  a failed document's status) are scrubbed the same way.
- The connection's credential is removed before an error body is cut to length,
  so a credential crossing the cut leaves no fragment behind.

## [1.5.1] - 2026-09-25

### Added — `hydradb_query` shows a named ticket's links

When a query names a ticket key, results now say how each linked item relates to
it (`Relation:`) and list the named ticket's links (`Links (query a key to follow
it):`), so an agent can follow a Jira trail (parent, linked issues, links of links)
one query at a time. The tool description and README also state that
`query_apps` is on by default: Hydra DB applies it when the argument is omitted.
(#96)

## [1.5.0] - 2026-09-23

### Fixed — `hydradb_query` dropped the graph it was sent

Measured against the SDK's `buildString` on the same live response, the query
text announced "80 of 80 ranked facts" and showed none of them, and showed no
per-chunk graph relations at all. The renderer now follows `buildString`'s graph
layout while keeping its own ids, dedupe, budget and follow-up hints:

- **Query paths render their triplets**, then the combined context as a
  `Combined:` line. Previously a present `combined_context` replaced the
  triplets, and the server now puts a summary label there.
- **Per-chunk relations are no longer filtered at relevancy 0.4 by default.**
  Live `chunk_relations` score 0.05–0.13, so the floor removed every one.
- **Relations carry their date** — `[source] → predicate → [target] (as of
  date): context` — so a superseded fact is distinguishable from a current one.
- **Each chunk shows a `Metadata:` line** merging `additional_metadata` and
  `metadata`, which were previously discarded.
- **Dated facts** from a temporal query render when the server reports the
  temporal filter applied.

### Added — `structured` on `hydradb_query` (default `false`)

`hydradb_query` returns text only unless called with `structured: true`, in
either `detail` mode. The text already carries every fact `structuredContent`
held — source id and collection per chunk, the resolved scope line, the
request id, any scope warning — and hosts that surface both handed the model
the same facts twice. `structured: true` adds `resolved_scope`, `request_id`
and `sources[]` with ready-made `inspect_args` for programmatic callers. The
tool declares no `outputSchema`, so this is within the MCP spec.

### Changed — the model resolves collection scope (PRO-1942)

Wrong-partition retrieval fails silently: `POST /query` against an empty or
foreign collection returns `200` with zero chunks, indistinguishable from "the
data does not exist". Two changes make that failure visible and recoverable,
and teach the model to avoid it:

- **Empty query results now name the partition that was searched.** "No
  relevant … found in collection 'X' of database 'Y'" — plus, when nothing was
  pinned, that the workspace default ran — with a pointer to
  `hydradb_list_collections` so the model widens instead of concluding the
  corpus is empty.
- **`hydradb_list_collections` became a decision tool, not a bare listing.** It
  marks this connection's default collection, shows the database's knowledge
  and memory row counts (best-effort with a 5s timeout — stats has been
  observed to hang, and a discovery tool must not), and, when the connection
  has no default, states the contract in plain words: pick the collection whose
  purpose matches the question, pass `collection` — or `collections` on
  `hydradb_query` to search several at once — and name one explicitly on
  writes. `PARAM.collection` no longer advertises the deleted `hydra-db-mcp`
  default; the server instructions gained a "COLLECTIONS — who decides the
  scope" section covering both connection shapes.

Also hardened: an OAuth grant confined to a database but with no chosen
collection previously could serialise its collection allowlist as an empty
list, which refused every per-call `collection` override. Empty allowlists
from the issuer are now treated as absent.

## [1.4.0] - 2026-09-01

### Added — `recency_bias`, `query_apps` and multi-collection scope on `hydradb_query`

Three retrieval controls the API accepts were unreachable through the MCP.

- `recency_bias` (0-1) was hardcoded to `0` with no override. That is still the
  default, and the API's own, so ranking is unchanged for callers that do not
  set it — but "where does this stand now" is a different question from "what
  matches this", and it could not be asked. It re-ranks and never excludes, so
  read the dates rather than trusting the top hit. Note that on
  connector-ingested corpora it currently ranks by the date the API reports,
  which is the ingest time rather than the content's own date (HydraDB
  PRO-1832) — the knob is correct, the data behind it is not yet.
- `query_apps` enables app-aware retrieval over connector-ingested sources:
  exact IDs and actors, thread reconstruction, and parent/child expansion. A
  Jira comment without its issue, or a Slack reply without its thread, is
  usually not an answer.
- `collections` scopes one query across several collections, as a list or a
  `{collection: weight}` object. It replaces the singular `collection` for that
  request rather than joining it: Hydra DB refuses a request carrying both
  selectors, so passing both is rejected here instead of failing on the wire,
  and the configured default collection is not injected alongside it. OAuth
  confinement is enforced on every named collection, so a multi-scope selector
  cannot reach past what a connection was confined to.

Temporal retrieval (`temporal_now` / `temporal_facts`) remains unreachable: the
fields are live in the API but absent from the OpenAPI spec, so `@hydradb/sdk`
does not generate them. Blocked on the spec, not on this server.

## [1.3.0] - 2026-08-28

### Added — OAuth resource server ("Sign in with HydraDB")

The hosted server can now take part in the MCP authorization flow (PRO-1790).
Given `HYDRADB_OAUTH_ISSUER`, `HYDRADB_MCP_PUBLIC_URL` and
`HYDRADB_OAUTH_INTROSPECTION_SECRET`, it serves an RFC 9728 Protected Resource
Metadata document at `/.well-known/oauth-protected-resource`, points every
`401` at it through `WWW-Authenticate`, and accepts `hmat_` access tokens
issued by the HydraDB dashboard, exchanging each (memoised, bounded by the
token's own expiry) for the API key and database the user approved on the
consent screen. Tokens minted for another audience are refused; an unreachable
issuer answers `503` rather than a `401` blaming the caller.

Entirely additive. With the three variables unset the server registers no new
routes and sends no new headers, and every existing path — API keys in
`Authorization` or `X-HydraDB-Api-Key`, the `X-HydraDB-Database` and collection
and graph headers, and the single-tenant environment fallback — behaves exactly
as before whether OAuth is configured or not.

## [1.2.2] - 2026-08-19

### Added — per-call database and collection scope overrides

Every context tool (`hydradb_query`, `hydradb_ingest`, `hydradb_list`,
`hydradb_inspect`, `hydradb_delete`, `hydradb_status`, and deprecated aliases)
now accepts optional `database` and `collection` arguments directly in its payload.
This allows multi-tenant SaaS agents to dynamically switch tenant/collection scopes
per request within a single persistent MCP session, while falling back to the session
defaults when omitted.

### Added — remote HTTP transport (hosted server)

The server can now run as a long-lived **HTTP endpoint** that many clients reach
at one URL (`https://mcp.hydradb.com`), alongside the existing stdio (`npx`) binary.
This is what a hosted deployment runs, and what `npm run start:http` or the new
Docker image runs locally — nothing to install per user.

The tool surface is unchanged: the HTTP server builds the exact same server as
stdio via `createHydraDBServer`. Only connection and auth are new.

- **Root endpoint and backward-compatible alias.** The server serves the MCP
  Streamable HTTP transport directly on `/` and `/mcp`.
- **Per-request, multi-tenant credentials.** A hosted process has no single
  ambient account, so each request selects its tenant with headers —
  `Authorization: Bearer <api-key>` (or `X-HydraDB-Api-Key`) and
  `X-HydraDB-Database`, with optional `X-HydraDB-Collection` and
  `X-HydraDB-Graph-*`. A request that authenticates nobody is refused (`401`);
  one that names no database is `400`. A single-tenant self-host may instead set
  `HYDRADB_API_KEY`/`HYDRADB_DATABASE` in the environment and clients send no
  credentials — the header path falls back to it.
- **Safe-by-default network posture.** Binds loopback unless `BIND_ADDRESS` is
  set; a `Host` allowlist (`ALLOWED_HOSTS`, loopback always) answers stray
  authorities with `421`; CORS is closed until `ALLOWED_ORIGINS` lists an
  origin. `Base URL`/timeout/retries stay operator-only env settings and are
  never read from a request header.
- New: `src/http.ts` (Express app + lifecycle), `src/http-config.ts`
  (operator + per-request config resolution), `Dockerfile`, `.dockerignore`,
  `npm run start:http` / `dev:http`, and a `hydradb-mcp-http` bin. Runtime deps
  `express` and `cors` were added.

### Added — graph (BYOG) tools

Hydra DB's **graph database** offering is now reachable from the MCP. Previously
this server exposed only the application offering (memory and knowledge); the
property graphs users model and own end to end, queried in Cypher, had no client
surface at all despite being [documented](https://docs.hydradb.com/essentials/v2/graph-collections-byog)
and live.

Three new tools, all additive — nothing about the existing six changed:

| Tool | Annotation | What it does |
|---|---|---|
| `hydradb_graph_query` | `destructiveHint` | Cypher, reads and writes alike |
| `hydradb_graph_collections` | `readOnlyHint` | List the graphs in a graph database |
| `hydradb_graph_admin` | `destructiveHint` | Create a graph database; drop a collection or database |

This covers [Neo4j's MCP server](https://github.com/neo4j-contrib/mcp-neo4j)
`read_neo4j_cypher` and `write_neo4j_cypher`, plus the graph database lifecycle
its Aura server covers. Two of its capabilities are deliberately **not**
reproduced:

**One Cypher tool, not a read/write pair.** Neo4j splits `read_neo4j_cypher`
from `write_neo4j_cypher` so a host can auto-approve one and gate the other.
That split is only sound if the read/write classifier is right on every query,
and any classifier over Cypher text is a heuristic — Neo4j's own is a substring
scan that refuses `MATCH (p:Person) WHERE p.name = "CREATE something" RETURN
p.name`, a query HydraDB accepts and that mutates nothing. Rather than ship a
tool whose contract ("this one never writes") rests on a heuristic, there is one
tool, annotated destructive, and the host gates the whole graph surface. No
classifier ships at all.

**No schema tool.** Neo4j's `get_neo4j_schema` runs `CALL apoc.meta.schema()`,
which HydraDB rejects outright. A derived equivalent is not part of the product,
so none ships. Callers discover a collection's structure the same way they query
it — `MATCH (n) UNWIND labels(n) AS l RETURN l, count(*) AS c ORDER BY l` — and
the tool description says so.

Also worth recording: **`EXPLAIN` is not a preview.** `EXPLAIN MATCH (p:Person)
RETURN p` returns live rows rather than a plan, so it is documented as something
not to reach for.

The 256 KiB body cap IS enforced before upload, since the remote `413` arrives
only after the whole oversized batch has been sent — that is a transport fact
the client owns, not a rule about what Cypher means.

Registered by default, with one switch: `HYDRADB_MCP_GRAPH_TOOLS=0` withholds
all three, for memory-only users who do not want the extra tool definitions in
every conversation.

**The client does not inspect your Cypher.** No read/write classification, no
read-only mode, no local pre-rejection of unsupported constructs. All of those
would put a second, worse implementation of the server's rules inside a client,
able only to agree with the server or to be wrong — and being wrong means
refusing a query HydraDB would have run. The server rejects unsupported
constructs before executing anything (verified: a query mixing `CREATE` with a
procedure call leaves the node count unchanged) and its messages are more
specific than the ones this server used to produce. Queries are sent verbatim.

Withholding the tools is the only lockdown offered, because it is the only one
that is actually a guarantee.

New configuration: `HYDRADB_GRAPH_DATABASE` (falls back to `HYDRADB_DATABASE`)
and `HYDRADB_GRAPH_COLLECTION` (defaults to `default`). A graph database is a
different namespace from the memory database, so every graph tool also accepts
`database` and `collection` per call.

### Internal

- `HydraDB.graph` is a hand-rolled HTTP path, not an SDK call: `@hydradb/sdk`
  at the pinned 2.1.2 has no `byog` resource, so the endpoints are unreachable
  through it. It sits behind the same wrapper surface, unwraps the same envelope
  by shape and raises the same `HydraWrapperError`, so callers cannot tell which
  methods go through the SDK. When the SDK grows a `byog` resource, that one file
  is replaced and nothing above it changes. The exact SDK pin is unaffected —
  there is no generated name to be insulated from yet.
- `responseError()` added to the wrapper's error module so failures from the
  non-SDK path are formatted through the same code as SDK failures, keeping the
  error code, the server's message and the request id.
## [1.2.1] - 2026-08-17

### Fixed

Two parameters added in 1.2.0 could not succeed under any input. Both failed as a
remote 400 on a call the caller had already committed to, so the whole tool call
was lost to a value that had a working form.

- **`operator` on `hydradb_query` failed on every call that set it.** Hydra DB
  honours an operator only when the request also asks for keyword retrieval, and
  this server never sent `query_by` — so the parameter answered
  `400 INVALID_INPUT: operator is only valid with query_by=text` whatever it was
  set to. An operator now carries the retrieval method it requires, and the one
  self-contradicting combination (an operator with explicitly hybrid retrieval)
  is refused here rather than sent out to fail. The cost of that pairing is now
  in the parameter description instead of being discoverable by 400: setting an
  operator turns off the hybrid semantic search this tool otherwise runs, so the
  query matches literal words rather than the concept. The description also stops
  calling `or` the default, which invited callers to pass it redundantly and lose
  semantic matching for nothing. The hybrid-only `alpha` weighting is no longer
  sent on those queries, where there are no two retrieval lanes to weigh.
- **`observation_date` on `hydradb_ingest` documented a format the API
  rejects.** The description asked for an RFC3339 date, which is a date-*time*: a
  model that followed it sent `2026-08-17T00:00:00Z` and lost the entire ingest to
  `400 INVALID_INPUT: … is not a valid ISO-8601 date (want YYYY-MM-DD)`, on a
  value that would have worked as `2026-08-17`. The description and the README now
  state `YYYY-MM-DD` with a worked example, and the schema carries the pattern so
  the constraint reaches the model choosing the value. A date-time is the form a
  model reaches for when writing a date in JSON, so it is accepted and kept as its
  date part — trimmed textually, which keeps the day the caller wrote where
  converting to UTC would move `2026-08-17T23:00:00-08:00` to the 18th and record
  a date nobody named. Anything that is not a date is rejected before the request
  goes out. The deprecated `hydra_db_store` alias held verbatim copies of this
  blurb and the `metadata` one; both now reference the shared text, which is how
  the fix stays fixed.

## [1.2.0] - 2026-08-14

### ⚠️ Migration required if you call the old tool names

The seven deprecated `hydra_db_*` tool aliases are **no longer registered by
default**. If your `mcp.json` still calls them, add one environment variable:

```json
"env": { "HYDRADB_MCP_LEGACY_TOOLS": "1" }
```

Everything else in this release is backward compatible. This is called out first
because a minor version bump under-signals it: the change is breaking for anyone
who has not migrated to the canonical names.

The reason is not only the ~3,500 tokens per conversation the alias manifest
costs (44% of it). The alias names are systematically better literal matches for
how users phrase requests than the canonical names — "search my memory" matches
`hydra_db_search` exactly while `hydradb_query` needs a synonym step — and
picking one costs real capability, since `hydra_db_ingest_conversation` cannot
set `kind`, `overwrite`, `title`, `infer` or `is_markdown`.

Migration table:

| Deprecated | Use instead |
|---|---|
| `hydra_db_search` | `hydradb_query` |
| `hydra_db_store`, `hydra_db_ingest_conversation` | `hydradb_ingest` |
| `hydra_db_list_memories`, `hydra_db_list_sources` | `hydradb_list` |
| `hydra_db_fetch_content` | `hydradb_inspect` |
| `hydra_db_delete_memory` | `hydradb_delete` |

### Other breaking changes

- `kind` is now **required** on `hydradb_list`. It previously defaulted to
  `memory`, so `hydradb_list({})` returned memories only and read as the complete
  inventory — a caller asking "what does Hydra DB have?" never saw the knowledge
  corpus that `hydradb_query` searches by default.
- `hydradb_query` now returns a single context block instead of a summary
  followed by full context. Every chunk body was previously sent twice.
- `hydradb_query` defaults to `detail: "compact"`, which trims each chunk body to
  ~600 characters and omits surrounding-context blocks. Pass `detail: "full"` for
  the previous rendering.

### Added

- **`hydradb_status`** — check whether ingested sources have finished indexing.
  Ingestion is asynchronous, so a query issued immediately after a save can
  legitimately return nothing; this distinguishes "still indexing" from "the save
  failed".
- **Pagination** on `hydradb_list` (`page`, `page_size`), with the response
  stating how much of the corpus it covered.
- **`kind` on `hydradb_ingest`** — knowledge can now be created, not just
  searched, listed, inspected and deleted.
- **Bulk delete** — `hydradb_delete` accepts `ids`, reporting partial removals
  as partial.
- **New query parameters**: `source_ids` (search inside specific documents),
  `metadata_filters`, `num_related_chunks`, `operator`, `mode: "auto"`,
  `detail`.
- **New ingest parameters**: `metadata`, `observation_date`, `overwrite`.
- **`offset`/`limit`/`expiry_seconds`** on `hydradb_inspect`.
- **`structuredContent`** on `hydradb_list`, `hydradb_ingest` and
  `hydradb_delete`, alongside the existing text.
- **Lifecycle handling** — SIGINT/SIGTERM drain in-flight tool calls before
  closing; unhandled rejections and uncaught exceptions are logged and exit
  non-zero.
- **New environment variables**: `HYDRADB_TIMEOUT_SECONDS` (default 30),
  `HYDRADB_MAX_RETRIES` (default 2), `HYDRADB_MCP_LEGACY_TOOLS` (default off).

### Fixed

Most of these returned a success-shaped result while losing or inventing data,
so neither the caller nor the user learned anything had gone wrong.

- **Nothing ever emitted an ID.** Query results carried no value that
  `hydradb_inspect` or `hydradb_delete` would accept, and ingest returned a
  preview of the caller's own text instead of the id the server assigned. Recall
  and follow-up could not compose, and correcting a stored memory was
  unreachable in both directions.
- **A delete that removed nothing reported "not found or already deleted"** — a
  cause never observed, and the reassuring one. A caller that guessed an id read
  it as confirmation that the user's data was gone.
- **The memory listing presented page one as the entire store.** With 4,000
  memories stored, it answered "50 memories:" and page 2 was unreachable through
  the MCP entirely. The source listing printed the corpus-wide total above a
  single page.
- **Per-item ingest failures were discarded.** The server reports which item
  failed and why; the tool reported bare counts, so the only recovery was to
  re-ingest everything — which, since a reused `source_id` replaces, could
  destroy the item that had succeeded.
- **Generated conversation ids collided.** `mcp-conversation-${Date.now()}` has
  millisecond resolution, and with `upsert` hardcoded on, a collision silently
  replaced the earlier conversation and reported success.
- **`hydradb_list` ignored `source_ids` for memories** — accepted, validated, and
  dropped in silence.
- **Raw JSON envelopes reached the prompt.** When ingest stored the serialised
  source record, the renderer emitted ids and tenant identifiers where the
  content should have been.
- **Graph relations went missing.** `source_chunk_ids` — the primary
  chunk-to-relation mapping — was dropped by the response adapter, so relations
  linked only that way were never rendered.
- **`mode: "url"` could not work.** `presignedUrl` was never read, so the one
  mode whose purpose is a download link returned "(no text content)".
- **`hydradb_inspect` could end a session.** Binary content was inlined as
  base64, so a 1 MB scanned PDF became roughly 350k tokens in one call. Binary is
  now never inlined, and text output is bounded.
- **Error bodies were unbounded and unfiltered.** A CDN or proxy error page
  reached the caller whole. Now structured-first, capped, and scrubbed of
  credential-shaped material.
- **No timeout was configured**, so a failing endpoint could occupy a caller for
  ~3 minutes; and `extra.signal` was never forwarded, so a cancelled tool call
  left the request in flight.
- **Failures were inconsistently flagged.** A server-*refused* delete and a
  failed inspect returned success-shaped results, so a client branching on
  `isError` misread them.
- **Every untitled note was titled "MCP Memory"**, and title is the only
  per-chunk label rendered in search results.
- **`npm test` could pass having run zero tests** on Node 18 and 20 — `/bin/sh`
  does not expand `**`, and CI was running a different command.

### Changed

- Tool descriptions now say **when** to call each tool — recall before
  answering, save what the user reveals — with worked examples. Nothing
  previously did, which is the difference between a memory product and a
  note-taking tool.
- Parameter descriptions explain the decision each informs rather than restating
  the type.
- All four MCP behaviour hints (`readOnlyHint`, `destructiveHint`,
  `idempotentHint`, `openWorldHint`) are declared on every tool. `destructiveHint`
  could not previously be set at all, and the spec defaults it to *true* for
  non-readonly tools — so `hydradb_ingest` read as destructive.
- Overlapping chunks whose content is wholly contained in another are suppressed,
  and extra context is deduplicated by content rather than id.
- `max_results` now bounds what is rendered, not just what is requested.
- The recall renderer reads SDK types directly; the snake_case mirror and its
  adapters are gone (−112 lines).
- Ingest input is bounded (1M characters, 500 turns).
- `moduleResolution` is `NodeNext`, so the SDK's `exports` subpaths resolve.
- The `lint` CI job runs an actual linter; the publish workflow smoke-tests the
  built package and asserts the tarball contents.

## [1.1.1] - 2026-07

### Fixed

- `hydradb_query` no longer pins `kind: "memory"`, which had made every ingested
  knowledge source unreachable from the MCP.
- The server reports its real version instead of a hardcoded `1.0.0`.

## [1.1.0] - 2026-07

### Added

- Canonical HydraDB tool vocabulary (`hydradb_*`), with the previous `hydra_db_*`
  names kept as deprecated aliases.

[1.2.1]: https://github.com/hydra-db/hydradb-mcp/releases/tag/v1.2.1
[1.2.0]: https://github.com/hydra-db/hydradb-mcp/releases/tag/v1.2.0
[1.1.1]: https://github.com/hydra-db/hydradb-mcp/releases/tag/v1.1.1
[1.1.0]: https://github.com/hydra-db/hydradb-mcp/releases/tag/v1.1.0
