# Search

`seshi search` and `GET /v1/search` find sessions by what was said and done in them, and
`seshi sql` answers questions across them ([below](#sql)). The first half of this page is for
people searching; the second is for whoever runs the server.

## Searching

```sh
seshi search flaky checkout test
seshi search '"git push --force"' --repo widget --since 7d
seshi search deploy NOT staging --owner alice@acme.com --sort recent --json
```

`seshi search` finds sessions by what was said and done in them: prompts, assistant text and
reasoning, tool calls (tool names and inputs, so file paths and commands), and what the tools
gave back, each record cut to its role's [cap](#how-much-of-each-record-is-indexed) (the first
8 KiB of tool output). A record matches when all the words appear in it, in any order (a prompt,
an answer, one tool call, one tool's output: words spread over two records of a session do not
match); `"a phrase"` must appear as written; `word*` matches words
starting with it; `a OR b` matches either; `-word` (or `NOT word`) leaves out records with it
(on the command line, write `NOT word`, or put `-word` after `--`: `seshi search deploy --
-staging`, since a leading `-` reads as an option). Case and accents are ignored, and
punctuation separates words, so `src/app.ts` finds those words in that order.

Each result is a session (format and session id, owner, repository and branch, when it was last
active, how many records matched) followed by its best matching records with a short excerpt,
each led by `#<seq>`: the record's place in the session, counting its events from 0 across its
traces, which is where to read around it.
On a terminal the session and the matched words are in the search colour (lilac; magenta on a
light background), plain with `NO_COLOR`, `--no-color` or `--json`. `seshi sessions show
<format>/<session-id> --owner <owner>` opens one.

| Flag | |
|---|---|
| `--owner <id>` | Only this owner's sessions |
| `--agent <name>` | Only sessions of this format or agent (`claude-code`, `codex`, …) |
| `--repo <name>` | Only this repository (the session's `repo`, its normalized remote): exactly, or its last path segments (`widget`, `acme/widget`) |
| `--branch <name>`, `--source <id>` | Only this branch; only sessions written through this source (`upload`, `datadog-prod`) |
| `--harness <name>`, `--harness-version <v>` | Only sessions run by this harness (the meta record's `source`: `claude-code`, `codex`, `cursor`); only those whose `agent_version` is this: the version the session started on (Grok Build: at its latest upload) |
| `--model <name>` | Only sessions that used this model, among every model they used |
| `--role <role,…>` | Only records of these roles: `user`, `assistant`, `reasoning`, `tool_call`, `tool_result`, `system`, `observation` (`--role tool_result` searches tool output alone) |
| `--label <key>=<value>` | Only sessions carrying this [label](config.md#labels), key and value exactly (`--label dosu.project=github.com/acme/app`); repeat it for more, and a session must carry every one |
| `--since`, `--until` | Only records in this time range: a date (`2026-11-01`), an RFC 3339 time, or an age (`7d`, `12h`) |
| `--sort relevance\|recent` | Best match first (the default), or most recently active first |
| `--limit <n>`, `--matches <n>`, `--cursor <c>` | Sessions per page (20, at most 100), records shown per session (3, at most 20), the next page |

Where it searches:

- **A server** (`server` in the CLI config, or `--server <url>`): through `GET /v1/search`, as
  the signed-in caller, so you find your own sessions and those visible to the org (admins and
  services find everything), with the credential `seshi login` stored. `--token` (and `--user`
  with the org key) uses that token for this one search instead.
- **In-process** (`[serverless]` in the CLI config, which reads as its owner with the
  visibility rule described in [serverless.md](serverless.md)); or with a
  server config (`--config <seshi.toml>`, or where the
  server's own config is, as for `workers status`: `SESHI_CONFIG` or `/etc/seshi/seshi.toml`,
  never a `./seshi.toml` it is not told about): the bucket's keys read everything, so
  nothing is filtered by owner. The local index is brought up to date with the change feed
  before each search, and built from scratch the first time (which reads every change entry
  once). In serverless mode the index holds what `[search] scope` lets in, the daemon keeps it
  caught up, and a search reuses it when it caught up within twice `search.interval`; a change
  of scope empties it and builds it again, and so does a change of owner at `"mine"` or
  `"visible"`. To search other owners' private sessions,
  set `scope = "all"` under `[search]` in the CLI config and pass `--include-private`. At
  `"visible"`, a flagged query exits 3 and names the setting. At `"mine"`, only your sessions
  are in the index, so the flag has nothing more to show. `seshi search --status` says where the index file is and what it holds;
  `seshi search --rebuild` drops it and builds it again. With a server whose index is shared
  (`search.backend = "lance"`, [below](#a-shared-index-lancedb)), the CLI only reads it, as an
  API instance does: the worker keeps it current.

The output is plain text; `--json` prints the API's `SearchResults`. When the index stopped
counting at its cap (LanceDB's `search.lance.max_scored_rows`), the total is a lower bound:
`"capped": true` in the response, "at least N" in the text. When a page left out the
records the index has not indexed yet (LanceDB past `search.lance.scan_rows`), that page is
partial: `"partial": true` in the response, and a line in the text saying that some recent
records are not indexed yet. A `--cursor` is an offset into the matches as they are when its
page is read. A page can repeat or skip a session when the matches change between two pages:
new uploads, a compaction, or one page partial and the next not
([below](#a-shared-index-lancedb)). Exit 0 also when nothing
matches; 2 for a query with nothing to look for; 3 when nothing is configured or search is
turned off; 5 when not signed in or not allowed (`--owner` naming someone else, with a credential that
lacks the `search` scope); 7
when the server or bucket cannot answer, or the server's index is still being built.

## Listing and reading sessions

Search needs words. Two more reads answer "what did I work on yesterday in this repo" and
"what happened around that failure" (the session tools, [agents.md](agents.md), which
`seshi mcp` gives coding agents):

```sh
seshi sessions recent --repo widget --since 24h
seshi sessions recent --owner alice@acme.com --label team=core --json
seshi sessions read claude-code/4b1a… --around 212 --context 3
seshi sessions read alice@acme.com/9f3c…e1 --from 200 --full
```

A search match (`seshi search`, the `search` tool) names its event's `seq`: pass it as
`--around` (`around` in the API and the tool) to read the events around it.

`seshi sessions recent` (`GET /v1/search/sessions`) lists the sessions you may read that
overlap a window, newest first by when they were last written, from the index's sessions:
the last 7 days unless `--since` and `--until` say otherwise (a date, an RFC 3339 time or an
age). A session overlaps the window when it started before its end and ended after its start
(its first and last events, or its last update when its events carry no time). It takes
`--owner`, `--agent`, `--repo`, `--branch`, `--harness`, `--model`, `--label` and `--source` as
`seshi search` does, `--limit` (20, at most 100) and `--after <cursor>` for the next page. Who
sees what is as for search, and each session is checked against its current metadata before it
is listed.

`seshi sessions read <session>` (`GET …/events`) reads a session's events from its stored
traces, not the index, so tool output comes as stored: for an agent's log or ATIF, whole up to `limits.max_tool_chars`
(1 MiB of characters by default), past which a result keeps its start and end with
`… [truncated, N more chars]` between them; the result's size before any cut is `size` beside it ([How much of each
record is indexed](#how-much-of-each-record-is-indexed)). The session is `<format> <session-id>`,
`format/session-id`, or `owner/archive-id` as listings and search results name it. Events are
numbered by `seq`, their place in the session counting from 0 across its traces (a session
uploaded in chunks has a trace per chunk); a replace numbers them again, which `--head <h>`
(the `head` an earlier read gave) refuses with exit 6.

| Flag | |
|---|---|
| `--from N`, `--to N` | The range `[from, to)` (the whole session by default) |
| `--around N [--context N]` | `context` events (5, at most 50) either side of one |
| `--full` | Tool results as stored; without it each is cut to its first 200 characters, with how much was left out |
| `--roles user,assistant,…` | Only events of these roles |
| `--max-chars N` | Characters of text to give at most (1,000 to 30,000, the default). The read stops at an event boundary and says `next: <seq>`, or cuts an event that does not fit |
| `--event N [--offset N]` | One event's text in pieces, from `offset` |

`--json` prints the API's `SessionList` and `SessionEvents`. In serverless mode both read the
bucket and this machine's index, as `seshi search` does.

## SQL

```sh
seshi sql "SELECT owner, count(*) AS sessions FROM sessions GROUP BY 1 ORDER BY 2 DESC"
seshi sql --schema
seshi sql "SELECT tool_name, count(*) FROM events WHERE role = 'tool_result' AND NOT ok GROUP BY 1" --since 7d --json
```

`seshi sql` and `POST /v1/sql` answer questions across sessions with one read-only `SELECT`
over three views of the search index: `sessions` (one row per session), `events` (its indexed
records, with `seq`, `role`, `tool_name`, `tool_call_id`, `ok`, `chars` and `text`) and
`llm_calls` (every model request, with its tokens). `seshi sql --schema` and `GET
/v1/sql/schema` give their columns, with types and comments, the dialect and three examples.
Use `search` to find words and `seshi sessions read` to read a session; `sql` is for counting,
grouping and joining. `seshi mcp` gives coding agents the same as its `sql` tool, described from
`GET /v1/sql/schema` so the agent writes the right dialect over the right columns, and listed
only to a caller who may use it ([agents.md](agents.md#sql)). The `events` view's `seq` is
`seshi sessions read`'s, so a row leads to the events around it (`--around <seq>`).

On a SQLite index the statement runs in SQLite itself, so it is written in SQLite's dialect:

- times are UTC text, `YYYY-MM-DD HH:MM:SS.SSS`, so `ts > datetime('now', '-30 days')` and
  `strftime('%Y-%m', started_at)` work, and text order is time order;
- `models` is a JSON array and `labels` a JSON object: `EXISTS (SELECT 1 FROM json_each(models)
  WHERE value = 'claude-opus-5-5')`, `labels ->> '$.team'`;
- `ok` is `0` or `1` (`NULL` for a record that does not say), and there is no `GROUP BY ALL`:
  `GROUP BY 1, 2`;
- `text` is the indexed text, cut to its role's [cap](#how-much-of-each-record-is-indexed);
  `chars` is the record's full length.

```sql
-- Tokens per person and model, last 30 days
SELECT s.owner, c.model, sum(c.input_tokens + c.output_tokens) AS tokens
FROM llm_calls c JOIN sessions s USING (owner, archive_id)
WHERE c.started_at > datetime('now', '-30 days') GROUP BY 1, 2 ORDER BY tokens DESC;
```

On a LanceDB index it runs in DuckDB, reading the index's Lance tables in the bucket through
DuckDB's `lance` extension, so it is written in DuckDB's dialect. It needs the
`seshi-server-sql` build of the server, which carries DuckDB ([below](#sql-on-a-lancedb-index)).
The columns are the same; their types are DuckDB's:

- times are `TIMESTAMPTZ` in UTC: `started_at > now() - INTERVAL 30 DAY`,
  `date_trunc('day', ts)`; answers write them as `2026-11-25 10:02:03+00`;
- `models` is a `VARCHAR[]` and `labels` is `JSON`: `list_contains(models, 'claude-opus-5-5')`,
  `labels ->> '$.team'`;
- `ok` is a `BOOLEAN`, and `GROUP BY ALL`, `QUALIFY`, `FILTER`, `ASOF` and `LATERAL` joins,
  `SELECT * EXCLUDE (…)` and `FROM sessions` without a `SELECT` all work.

```sql
-- Tokens per person and model, last 30 days
SELECT s.owner, c.model, sum(c.input_tokens + c.output_tokens) AS tokens
FROM llm_calls c JOIN sessions s USING (owner, archive_id)
WHERE c.started_at > now() - INTERVAL 30 DAY GROUP BY ALL ORDER BY tokens DESC;
```

**The window.** The views hold the sessions that overlap `--since` and `--until` (`since` and
`until` in the request): a date, an RFC 3339 time or an age (`7d`), the last 30 days by default,
at most 400 days. A statement cannot widen it: the views are built for each statement, with the
window and who is asking written in.

**What a statement may be.** One `SELECT`: set operations, CTEs and `WITH RECURSIVE`,
subqueries, `VALUES`, every kind of join, window functions and `FILTER`. It reads only the
three views and its own CTEs, by their plain names (`main.events` is refused), calls only the
[functions SQLite's list allows](../packages/ts/search/src/sql/functions.ts) (aggregates,
window functions, text, time, JSON and numbers; not `load_extension`, `randomblob`, FTS5's
`snippet` or anything that reads files or settings), and is at most 16 KiB. Anything else is
refused before it runs, saying what and where: `seshi sql` prints the line with a caret under
it, and the API gives `at`, the character's offset. On DuckDB the same rules hold over
[its own list](../packages/ts/search/sql/src/functions.ts): no table functions at all
(`read_csv`, `glob`, `range`, `__lance_scan`, `duckdb_settings()`…), no quoted paths as tables
(`FROM 'x.lance'`), no `AT (VERSION => …)`, no `PIVOT`, `DESCRIBE` or `SHOW`, no function
named with a schema, and a CTE may read only the CTEs written before it, as DuckDB binds them.

| Limit | Default | Setting |
|---|---|---|
| Time | 15 s. SQLite: the worker running it is killed and replaced. DuckDB: the statement is interrupted, and the worker killed 5 s later if it has not stopped | `search.sql.timeout` |
| Memory | 1 GiB inside the engine (SQLite's `hard_heap_limit`, held on Linux, where Bun carries its own SQLite, ignored by macOS's system SQLite; DuckDB's `memory_limit`, with nothing spilled to disk), and the worker is killed above 2 GiB resident | `search.sql.memory`, `search.sql.worker_memory` |
| Threads | DuckDB: 2 per worker. SQLite: 1 | `search.sql.threads` |
| Rows | 1,000 and 1 MB of them, then `truncated`, with which cut it in `truncated_by` (`rows` or `bytes`) and the values in `limits` (`--max-rows` asks for fewer) | `search.sql.max_rows` |
| Concurrency | 2 workers; 2 statements running or waiting per caller (a service's `as` owner counts as their own caller), and 8 waiting in all (more when a caller may have more than 4); then `429 sql_busy` | `search.sql.workers`, `search.sql.per_caller`, `search.sql.callers` |

A statement a limit stopped, or one refused for busy workers, says which limit and its value:
`the query was stopped after 15 s (search.sql.timeout)`, `the statement needed more than 1 GiB
of memory (search.sql.memory)`, `svc:adx as alice has 2 sql statements running or waiting, the
most at once (search.sql.per_caller = 2)`.

**Who may.** `sql` needs the `sql` scope. Admins have it; a service token can be given it
(`seshi tokens create service --service reports --scope search --scope sql`); members signed in
through the IdP have it on a LanceDB server with `[search.sql] members = true`
([below](#members-sql-on-lancedb)), and never on SQLite or through the org key.
On a serverless laptop `seshi sql` reads the laptop's own index as its user, with the
same visibility rule as `seshi search`. SQL queries need both `scope = "all"` and
`--include-private` to include other owners' private sessions. `seshi sql --schema` skips index
catch-up. The time window still applies to queries and the answer says `as <you> (local index)`. Other places are as for `seshi search`
([above](#searching)): a server (`--server`, `--token`), or in-process with its config
(`--config`).

**SQLite `sql` is not for production use with members.** `bun:sqlite` has no authorizer, no
interrupt and no limit on attached databases, so what keeps a statement to the views is the
statement check alone: SQLite's own tokens (a port of its tokenizer), a parser's tree
(sqlparser-rs, in its SQLite dialect) and then SQLite's `EXPLAIN` of the statement (every table
it opens must be one the views read, nothing written, every function on the list). That is
enough for admins and service tokens, who can read every session anyway; it is not a wall to
put between members and each other's owner-only sessions. A SQLite server refuses to start with
`[search.sql] members = true`, naming the LanceDB backend, where members' `sql` runs on DuckDB
behind a read-only credential ([below](#members-sql-on-lancedb)).

**How it runs.** Each statement runs in a worker process, `seshi sql-worker`, which every seshi
binary has: the server keeps `search.sql.workers` of them (2; 1 on a laptop), started with the
first statement (on a LanceDB index, when the server starts: [below](#sql-on-a-lancedb-index)),
each running one at a time (on a LanceDB index, `search.sql.queries_per_worker` at a time:
[below](#several-statements-per-worker)). A statement sent while the workers are still starting waits for
one, and its timeout counts from when a worker takes it. A worker that has not started within
20 s (60 s on DuckDB) is killed and replaced; when it, or one that exits before it is ready or
cannot be started at all, leaves no worker up or starting, the statements waiting are answered
`500` at once, and another is started after a backoff (100 ms, doubling to 5 s).

A SQLite worker opens the index file read-only, creates the three views as `TEMP` views with
the caller's scope, turns on `query_only`, checks the statement, and reads at most `max_rows`
rows. A query in SQLite cannot be stopped from inside, so the server kills a worker that runs past the timeout or whose memory passes
`search.sql.worker_memory`, answers `sql_timeout` or `sql_memory`, and starts another. Workers
get an environment of their own (a private `HOME` and `TMPDIR`, `PATH`): no seshi settings,
tokens or keys. A worker that dies mid-statement answers `500`, and the next statement runs on a
new one. An index kept in memory (`search.path = ":memory:"`) has no file for a worker to read:
`501 sql_unavailable`.

### sql on a LanceDB index

On a LanceDB index the workers run DuckDB, which reads the live generation's `sessions`,
`events` and `llm_calls` tables straight from the bucket. DuckDB and its `lance` extension
(about 400 MB more on linux-x64) ship only in the `seshi-server-sql` build of the server: the
`-sql` image, `ghcr.io/dosu-ai/seshi:<version>-sql` (and `latest-sql`), and the
`seshi-server-sql-linux-x64` and `-arm64` release archives. The plain server build answers
search but `sql` with `501 sql_unavailable`, naming that build, and so does a `-sql` build whose
workers cannot load the extension.

The `-sql` archive holds the binary and, beside it, `duckdb/lib/libduckdb.so` (DuckDB's own
library, which the binary loads from there) and `duckdb/<version>/<platform>/lance.duckdb_extension`;
the image unpacks it to `/opt/seshi/`. Keep them together. `search.sql.extensions` names another
folder for the extension, laid out the same way (`<folder>/v2.0.1/linux_amd64/…`). The release
takes the extension from extensions.duckdb.org and checks it against the SHA-256 that
`scripts/duckdb-extensions.json` pins; DuckDB checks its signature when it loads it, and loads
nothing else: autoloading, community and unsigned extensions are off.

A DuckDB worker keeps one in-memory DuckDB database for all its statements, opened while idle
(`lance` loaded from the extension folder; autoloading, community and unsigned extensions off)
and locked down before its first statement: DuckDB's external access off with no folder allowed,
and the configuration locked. Each statement gets its own connection to it, creates there the
views it reads over the Lance tables, with the caller's scope and the window written in, as
temporary views no other connection sees, is checked with DuckDB's own parser
(`json_serialize_sql`), prepared (which refuses a second statement) and run, and its connection
closed, its views with it.

The `lance` extension keeps what it reads of a table's metadata and indexes on the database, so
a statement after the first finds the tables it reads already open. Measured on the test index
in a local S3 server, a statement over `events` that checks `sessions` made 17 requests with a
fresh database and 6 on a warm one (mostly a listing per table, for its latest version), and
took about 50 ms instead of 90. The cache has no size limit of its own, so a worker replaces
its database, and the cache with it, and says so in the server's log: when, with no statement
running, its resident memory has grown by a quarter of `search.sql.worker_memory` since the
database opened; when the watchdog stops one of its statements for memory; and after 30
minutes, below the hour a delegated storage credential lasts. The next statement opens tables
cold again. Isolation rests on the statement check, the read-only credential, and each
statement's views being its own connection's: a statement never reads another's views. The
storage credential is the database's, and each statement replaces it with the one minted for
it, which names the same account. A catalog check after each statement replaces the database
if anything else the database keeps changed, for the statements that start after it.

A DuckDB worker takes a few seconds to start, since it loads DuckDB's library and the `lance`
extension (about 350 MB on arm64) before it says it is ready, and longer on a machine busy with
other work: 20 s was measured on a 4-CPU container whose indexer ran every second. So each api
process starts its workers when the server starts, in the background (`/healthz` does not wait
for them), and starts them one at a time: the first is up as soon as it can be, and the next
finds the files already read. A statement sent before then waits for the first.

**How long a statement can take.** With the default settings, a statement that has to wait for a
cold DuckDB worker can take about 80 s before it is answered: up to 60 s for the worker to start
(past that it is killed, and the statement answered `500`), then up to `search.sql.timeout` (15
s) to run, and 5 s more before a worker that has not stopped is killed (`sql_timeout`). Before
any of that come reading the index's status, which answers `503 index_unavailable` at once while
the index is still being built, and, with a delegated `[search.sql.storage]`, minting the
workers' credential (up to `search.sql.timeout`). A statement queued behind busy workers waits
for each ahead of it in turn, up to 20 s each, so 80 s is no end-to-end bound either. A proxy or
load balancer in front with a 60 s timeout can answer `504` for the first statements after a
start; give `/v1/sql` a longer one, or retry after a `504`. A client that disconnects while its
statement waits for a worker takes it off the queue; one a worker has taken runs to its end or
its timeout.

**What warm workers cost.** Every api process on a LanceDB index with the `-sql` build starts
its workers, whether or not anyone sends `sql`. Measured on arm64 (OrbStack, 4 CPUs, 3.9 GiB),
with one small index: an idle warmed DuckDB worker holds 33 to 55 MiB of its own memory
(`RssAnon`), plus 15 to 120 MiB of shared, reclaimable pages of the binary and the extension,
and the api process 33 to 50 MiB of its own. One api replica with its two idle workers came to
120 to 133 MiB (`docker stats`). Starting reads the library and the extension from disk: 0.75 to
1.3 GB of block reads per replica from a cold page cache. Three replicas started at once on one
bucket (one `api,worker`, two `api`) each answered their first statement 5 to 6 s after
`/healthz`, without contending enough to matter. A replica that should not pay for them can run
without the `-sql` build (it answers `sql` `501`), or with `search.sql.workers = 1`; a running
statement's memory comes on top, up to `search.sql.worker_memory` each.

#### Several statements per worker

A DuckDB worker can run `search.sql.queries_per_worker` statements at once (1 by default), each
on its own connection with its own views. `memory_limit` and `threads` are the database's, so
they bound the worker's statements together: `queries_per_worker × memory` and
`queries_per_worker × threads`. The extra statements share the worker's DuckDB library and `lance`
extension instead of each needing a process of its own, so `workers = 2, queries_per_worker = 4`
runs eight statements for about the memory of two idle workers and their statements. Raise it
with `search.sql.per_caller` or `search.sql.callers` for a caller that sends several statements
at once, such as a dashboard: otherwise that caller still has only two running.

- **Memory.** A worker's worst case is `queries_per_worker × memory` and DuckDB itself, so
  `workers × queries_per_worker × memory` must fit the pod. `worker_memory` defaults to 2 GiB or
  `queries_per_worker × memory + 512 MiB`, whichever is more. Past it, the worker is first
  told to stop its oldest statement, which is answered `sql_memory`, and is killed (its other
  statements answered `sql_memory` too) only if it is still past it 2 s later.
- **Time.** Each statement is interrupted at its own timeout and answered `sql_timeout`; the
  others go on. A statement still running 5 s past its timeout means the worker is stuck: it is
  killed, and its other statements are answered `500` (try again).
- **Crashes.** A crash in DuckDB or the `lance` extension fails every statement the worker was
  running, not one.

**The read-only credential.** DuckDB's `lance` extension reads the bucket through Lance's own
object store, which DuckDB's lock-down does not bind: a statement that named a path, or called
the extension's table functions, could read any Lance table the worker's credential reaches,
and its maintenance functions write. The statement check refuses both; the credential is the
wall behind it. Give the workers one that can only read the index's prefix, in
`[search.sql.storage]`—either keyless delegation (`impersonate_service_account` on `gs://` or
`role` on `s3://`, minted and cached by the parent server process and passed per query so the
workers only ever receive short-lived read-only tokens), or static keys (the same fields as
`[store] credentials`):

```toml
[search.sql.storage]
impersonate_service_account = "seshi-sql-ro@my-project.iam.gserviceaccount.com" # gs:// (keyless)
# role = { arn = "arn:aws:iam::123456789012:role/seshi-sql-ro" }                # s3:// (keyless)
# service_account_key = { file = "/secrets/seshi-sql-ro.json" }                 # gs:// (static)
# access_key_id = "…"                                                           # s3://, r2://
# secret_access_key = { env = "SESHI_SQL_RO_SECRET" }
# sas_token = { env = "SESHI_SQL_RO_SAS" }                                      # az://
```

- **Google Cloud Storage:** a read-only service account with `roles/storage.objectViewer` on the
  search bucket (or under an IAM condition on the index's prefix when sharing a bucket). Prefer
  `impersonate_service_account = "<email>"`, granting the API's service account
  `roles/iam.serviceAccountTokenCreator` on that read-only service account only—no JSON key file
  is needed. On raw GCE VMs (outside Cloud Run / GKE Workload Identity), the VM's OAuth access
  scope must include `cloud-platform` so the caller can reach the IAM Credentials API. Because
  seshi requests the `devstorage.read_only` OAuth scope for the minted token, `seshi doctor`
  verifies that the minted token cannot write, not that the target service account's own IAM
  bindings are read-only—still keep the target service account on `roles/storage.objectViewer`
  for defense in depth. When sharing a bucket, Lance lists the prefix, and a list request is
  checked against the bucket, not an object, so the condition needs both halves:

  ```
  resource.name.startsWith("projects/_/buckets/<bucket>/objects/search/<deployment>/")
    || api.getAttribute("storage.googleapis.com/objectListPrefix", "").startsWith("search/<deployment>/")
  ```

  (`gcloud storage buckets add-iam-policy-binding … --condition-from-file`: the expression's
  commas break `--condition`). Static `service_account_key` remains supported where impersonation
  is not used.
- **S3 and R2:** on AWS S3, prefer `role = { arn = "…" }` (with optional `external_id` and
  `session_name`), trusting only the API's task or instance role and allowing `s3:GetObject` on
  the index prefix and `s3:ListBucket` (with `s3:prefix` when sharing a bucket). When
  `[search.lance] uri` points at a separate S3 bucket from `[store]`, set `[search.lance] region`
  explicitly (or `AWS_REGION` in the environment) so both LanceDB and regional STS target the
  right region. Ambient role resolution uses ECS container credentials, EKS Pod Identity, EC2
  IMDSv2, or static `AWS_*`/`S3_*` base credentials (not EKS IRSA web-identity files). Static
  `access_key_id` + `secret_access_key` remain supported for S3 and R2.
- **Azure:** a SAS token for the container with read and list only, ideally a user-delegation
  SAS scoped to the index's directory.

Only the workers receive this credential, and only as the index's storage options: the server's
own keys and workload-identity environment never reach them. Without `[search.sql.storage]` the
workers read with the index's own credential, which can write, and the server warns at start-up
(and refuses `members = true`); where that credential is the machine's (Application Default
Credentials, an instance role), the workers' secret is `PROVIDER credential_chain`, which leaves
it to Lance's own object-store client.

**Checking it.** `seshi doctor --config <seshi.toml>` runs `SELECT count(*) FROM sessions` in a
worker of its own, which loads DuckDB and its `lance` extension and reads the index with the
workers' credential, then tries to write a small file where the index lives with
`[search.sql.storage]` alone. It fails when the extension does not load, the workers cannot
read, or that credential can write; it warns when there is none, or when it cannot tell, and
fails both with `members = true`. `seshi search --status`
says which engine answers `sql` and which credential its workers hold. Each api process starts
its own workers (with its first statement on SQLite, as it starts on LanceDB), so these
commands, run beside it, have none: add
`--server <url>` (an admin's login) to either, or run `seshi workers status --server <url>`,
for the running server's (`GET /v1/admin/jobs`'s `sql`: started, busy, queued and restarted).

**Scope on LanceDB.** `events` and `llm_calls` hold the rows of the sessions `sessions` admits,
and `events` also checks each row's own visibility, so a session turned owner-only leaves a
member's view at the commit that carries it, whichever table the indexer wrote first. `sql`
cannot re-check live metadata as search does, so a change the indexer has not committed yet is
not seen.

#### Members' sql on LanceDB

`[search.sql] members = true` gives members' sign-in sessions the `sql` scope, over their own
sessions and the org's, as search shows them. It is off by default. Admins and service tokens
are the same either way; the org key's members (who state their username) never get it. The
server decides on each request, not the session token: turning it off takes `sql` from tokens
already signed, and turning it on needs no new sign-in. `seshi mcp` then lists its `sql` tool to
a member, saying `own + org`.

```toml
[search]
backend = "lance"

[search.sql]
members = true

[search.sql.storage]               # required with members: read and list on the index's prefix
sas_token = { env = "SESHI_SQL_RO_SAS" }
```

It needs the read-only credential, because DuckDB's `lance` extension ignores DuckDB's own
lock-down and the credential is all that stands behind the statement check:

- the config is refused when `[search.sql.storage]` is not set, or when the index is a folder
  (a local path or `file://`), which has no credential to narrow: the workers would read and
  write it with the server's own file access. Keep members' `sql` to an index in a bucket;
- an api instance of the `-sql` build tries a write where the index lives with that credential
  alone, as `seshi doctor` does: one at the index's root and one shaped like a table's data
  (`….lance/data/…`). It refuses to start, naming `search.sql.members`, unless both are refused
  and the credential can still list the index (a wrong or expired key is refused writes too).
  The check tries two paths, not every one: scope the credential to read and list only. A build
  without DuckDB gives members no `sql`, and warns that `members = true` has no effect;
- `seshi doctor --config` fails its SQL credential check rather than warning.

#### A service asking as a member (`as`)

A service token with `sql` (an application that signs its own users in, such as Dosu's ADX) can
run a statement as one of its users without a token for each: `as` names the owner (an id,
resolved through `auth.owner_aliases`), and the views then hold what that owner may read, their
own sessions and the org's, never another owner's owner-only ones. `own_only: true` narrows it
to their own. `GET /v1/sql/schema?as=alice&own_only=true` takes the same. The answer's `scope`
says `{as: "alice", role: "member", by: "svc:adx", own_only: true}`. A service token already
reads every session, so `as` only narrows what it gets; `[search.sql] members` stays off, since
the service is the gate.

- Only a service token may send `as`: an admin's, a member's or the org key's is refused (`403
  forbidden`), and `own_only` without `as` is `400`.
- It needs a LanceDB index whose sql workers hold a read-only credential (`[search.sql.storage]`),
  as members' sql does, or a folder index (on a laptop, with its warning). A bucket without one
  answers `501 sql_unavailable`, naming the setting; so does a SQLite index, where the statement
  check is the only wall.
- Each owner the service asks as has their own `per_caller` allowance (the service's own in
  `[search.sql.callers]`, when it has one), so one busy user does not hold the others' places.
  The workers and the queue are shared as before, and nothing caps the service's statements
  across all its owners but the queue: a service asking as many owners at once can keep every
  worker busy and fill the queue, so size `search.sql.workers` to its users.
- An error is worded for a member, as below.

A member's `runtime`, `memory` and `internal` errors carry seshi's words, not the engine's,
which can quote a value; the server's log gets the engine's for `internal`. Two queries per
caller run at once and there are two workers by default, so one member can keep both busy for
up to the timeout: raise `search.sql.workers` when members use it. The views and the check were
reviewed before members got `sql` ([design](seshi/session-tools.md#the-review-gate-3)).

| `POST /v1/sql` answers | |
|---|---|
| `200` | `{now, scope: {as, role, by?, own_only?, since, until}, index: {backend, dialect, updated_at}, columns: [{name, type}], rows: [[…]], truncated, truncated_by, limits: {max_rows, max_bytes, timeout_ms}, elapsed_ms, timings}`. `truncated_by` is `rows` (cut at `limits.max_rows`), `bytes` (at `limits.max_bytes`) or null. `elapsed_ms` is the worker's own time, from taking the statement to answering it. `timings` says where the rest went too, in ms: `server_ms` (the server's work before a worker has the statement), `queue_ms` (the wait until a worker takes it, a worker that died taking it included), and on a LanceDB index the worker's `setup_ms` (warm database, credential, views, lock-down), `check_ms`, `prepare_ms` (binding, which opens the Lance tables) and `execute_ms`. Only an answer carries them, not an error |
| `400 sql_refused` | The statement check refused it: `message` says what, `at` where |
| `400 sql_error` | The engine could not compile it: an unknown column, a syntax it does not take |
| `400 sql_timeout`, `sql_memory` | A limit stopped it; the message names it and its value |
| `400 sql_runtime` | It failed while running (malformed JSON, an integer overflow). A member gets no message from the engine, which could quote a row; nor for `sql_memory` |
| `400 bad_field` | The body: an unknown field, a window that is not one or longer than 400 days, an `as` that is not an owner id, `own_only` without `as` |
| `403 forbidden` | No `sql` scope (a member, unless the server sets `[search.sql] members = true`), or `as` from anything but a service token |
| `429 sql_busy` | The caller (or a service's `as` owner) has `search.sql.per_caller` statements (2, or its own number in `search.sql.callers`) running or waiting, or the queue is full; the message names which, and its value |
| `501 sql_unavailable` | A LanceDB index on a server without DuckDB (not the `seshi-server-sql` build or the `-sql` image, or its `lance` extension missing), or a SQLite index in memory; for `as`, a SQLite index or a bucket without `[search.sql.storage]` |
| `503 index_unavailable` | The index has not caught up with the change feed yet |

`seshi sql` exits 0 with an answer, 1 when the worker running it failed, 2 for a statement
refused or that SQLite cannot run, 3 when nothing is configured, 5 without the scope or a
sign-in, 7 when the server, the index or the workers cannot answer, and 9 where `sql` is not
available.

## How the index works

`GET /v1/search` and `seshi search` find sessions by what was said and done in them:
every event of every role by default (`search.events`), each cut to its role's cap
(`search.max_chars`, [below](#how-much-of-each-record-is-indexed)). Results are sessions, best
match first (bm25), each with its best matching records: the trace and event each is in, its
`seq` (its place in the session, from 0 across its traces), and a short excerpt with the
matched words marked by offsets. Filters: owner, agent, repository, branch, labels, source,
role and time. `GET /v1/search` takes each label as `label=key=value`, repeated for more, and
roles comma-separated (`role=tool_result,observation`); results carry the session's `labels`.

### How much of each record is indexed

Tool output is most of a session's text, and its first few KiB hold what a search needs: the
command's error, the file's head. So each role's text is cut before it is indexed:
`tool_result` and `observation` to 8 KiB, every other role to 32 KiB (`search.max_chars`).
Words past the cut are not found. The session keeps more than the index: tool output whole, up
to a safety cap for the log formats read through `@letta-ai/trajectory` (`limits.max_tool_chars`,
1 MiB of characters by default, for a tool result and for a tool call's arguments; OTLP spans
are kept as sent), past which a result keeps its start and end with
`… [truncated, N more chars]` between them (Grok Build's hooks cut a result at 32,000
characters before that, [capture.md](capture.md)). So the index's cap above decides what of a long
result is found, and raising it needs no new upload, only a rebuild of the index. Sessions stored
before seshi kept tool output whole hold 2,500 characters of each result until their uploaders
resend them. Its size before the cut is
kept as its record's and event's `size`: `chars`, its length in code points, and `bytes`, the
decoded size of its images and documents when it had any (Claude Code). For Grok Build, `chars`
also counts what the hooks cut. A withheld result has no `size`, and where redaction replaced
text in a result, its size counts the replacement, so it tells nothing of what was hidden.
Traces normalized before seshi recorded `size` have none; their original length is what was
kept plus the `N` the marker names. Beside its text, the index keeps each event's stored length, its tool call id and
whether a tool reported success, and every model call the session's traces record (model,
times, token counts, stop reason, error), for questions across sessions.

8 KiB is measured: on Dosu's own sessions (5,036 of them, aggregates only), an index of every
role at these caps is about 2.4 times one of prompts, answers and tool calls alone, the earlier
default, against 2.1 times at 4 KiB and 1.8 times at 2 KiB. A quarter of tool results run past
2,500 characters; 8 KiB keeps about three quarters of their text. (Normalization then cut
results at 2,500 characters, so until it kept them whole the 8 KiB cap read no more than that.)

Every instance that serves the API keeps its own index, an SQLite file on local disk
(`search.path`, by default in the user cache folder; FTS5 through Bun's built-in SQLite, so
there is no service to run), and its own cursors in each owner's change feed. The
`search-index` job reads the feeds: a published entry indexes the session's new traces (only
the new ones for a continuation), a replacing one (`replace: true`, including `seshi redact
backfill`'s `reason: "redacted"`) drops everything indexed for the session and reads it again
from the trace it names, a tombstone removes the session, a visibility change updates it. It indexes each session as its metadata says it is now, so entries read twice, out
of order or lost leave nothing behind. Writers append an entry before they move the session's
pointer, so an entry whose change the metadata does not show yet is read again on the next
run, until it is the lag window (5 minutes) old. OTLP and poller sessions (`otlp-genai`,
`datadog-llmobs`, owned by `svc:<source-id>`) are indexed once the assembler publishes them;
span records under `spans/` are never read. The indexer reads the feeds again `search.interval`
after it has caught up, so with an indexer that is caught up a new session is searchable about
that long after it is stored, and a new owner's first session within a minute (the list of
owners is read again every minute). The setting schedules the indexer. It promises no time: a
pass behind a large upload takes longer. Sessions model review dropped never reach the feed, so
they are never indexed.

`seshi search` says how fresh its answer is: `Index caught up <time>` follows every answer, an
empty one included, once the index has caught up at least once. When this machine stored
something new in the same server or bucket after that time, in the last 10 minutes (its capture
state's newest upload there), it adds that the session may not be searchable yet (a LanceDB
index can still find a few unindexed records). The upload's time is this machine's clock and
the index's is the server's, so a clock that is minutes off can show or hide the note wrongly.  A
query that is plainly a secret (an AWS access key, a provider or seshi token, a JWT, a private
key) finds nothing, and the empty answer says why: the built-in redaction removes those before a
session is written, unless the redaction rules turn that kind off.

A pass reads 32 change entries at once and works on 32 sessions at once. Each session reads its
metadata, then up to 4 of its traces at once. All of those GETs share 32 places, so a pass never
has more than 32 requests to the bucket in flight. That is the most a pass could have when it
worked on 8 sessions at once, each reading 4 traces. The bound is on requests, not bytes: on a
page of one large trace per session, 32 traces can be held at once where 8 were before. The
places belong to one indexer, so two indexers in one process can have 64 in flight between
them. Bun sends 256 fetch requests at once per process
by default, shared with everything else that process fetches. Listings take no place, since a
pass makes one at a time. Against a local S3-compatible store (RustFS) with 25 ms added
to each request, a pass over 500 new sessions of one owner took, as the median of 5 runs (3 for
the 4 MB set):

| Each session | Traces stored | GETs | 8 sessions at once (before) | 32 sessions, 32 reads at once |
| --- | --- | --- | --- | --- |
| 1 trace, an 8 KB transcript | 500, 5.2 KB each | 1,500 | 5.9 s | 1.7 s |
| 4 traces, 8 KB of transcript in all | 2,000, 1.7 KB each | 4,500 | 12.2 s | 5.1 s |
| 1 trace, a 4 MB transcript | 500, 5.0 MB each | 1,500 | 21.2 s | 17.2 s |

The 4 MB set is bound by decoding the traces on one core. With no added latency it took 17.1 s
before and 16.3 s after, and its heap peaked at about 2.3 GB either way, because a pass holds
every event of a page's sessions until it commits them. When a read fails, the pass starts no
other read. Reads waiting for a place give up, the reads already sent finish, and the pass
fails with the first read's error. A read already sent cannot be cancelled, so one whose answer
stops arriving holds the failed pass until Bun gives it up (about 5 minutes without a byte).
The next pass reads the page again from the cursor.

The index also keeps a copy of every change entry it reads, which is what `GET
/v1/changes/all` serves: every owner's feed as one, to service tokens and admins
([server.md](server.md#every-owners-change-feed)). The feed serves entries up to
how far every owner's feed has been read, and no further than when the list of owners was
taken, so an owner it has not read yet, or one that is new, has no entries behind a reader's
cursor (up to the skew of writers' clocks, which readers' lag window covers). The copy is kept
only on a server; a laptop's index keeps none.

A new or wiped instance builds its index from the feeds before it answers. A search, a session
listing or `GET /v1/changes/all` sent meanwhile waits for the build, up to `search.ready_wait`
(30 s by default, at most 1 minute), and is answered once it is done; one still waiting then,
or one past the 16 already waiting, is answered `503 index_building` with `Retry-After`. The
feed route needs only every owner's feed read once, which can come before search is ready.
Once the build is done, the requests that waited run one at a time, and each yields to the
event loop before the next starts. Probes and new connections can then make progress between
them, though no single gap guarantees that one finishes. `/readyz` answers `503` until the
build is done, so a load balancer that probes it sends such an instance nothing
([server.md](server.md#deploying)). A build of 5,600 sessions (about 37 indexed records each)
from a local folder takes about 6 seconds; from a bucket, reading the traces adds the requests'
round trips. The file survives restarts, and deleting it
only costs a rebuild; so does `seshi search --rebuild` where the config is. Changing
`search.events` or `search.max_chars`, a seshi upgrade that changes the index's layout, or
pointing the instance at another deployment's bucket, rebuilds it too. The
index holds session text (redacted, but the org's): the file is created readable by its owner
only.

Who finds what follows the read rules: a member finds their own sessions and those
visible to the org; admins and services find everything. The server builds that filter from
the credential, the index applies it, and each result is checked against the session's live
metadata before it is returned, so a session made private or deleted after it was indexed is
never shown. Anyone else's sessions need the `search` scope: the org key, member session
tokens, static tokens, admins and service readers have it. Device tokens and writing services
do not, so they search only their own owner's sessions: the server sets the owner
filter to theirs, and refuses (`403`) an `owner` naming anyone else.

## A shared index (LanceDB)

With `search.backend = "lance"`, a server keeps **one index for every instance**, in object
storage, instead of an SQLite file on each. The worker runs the `search-index`
job and is the only writer; every API instance only reads, and looks for the worker's newest
commit every `search.lance.read_consistency` (5 s). Nothing else changes for people searching: the
same queries, filters, read rules and `GET /v1/changes/all`, which every instance can
serve because the feed's copy is in the shared index too. It is for teams that run more than one
API instance, or do not want each one to read every feed and hold a full copy.

```toml
[search]
backend = "lance"

[search.lance]                      # all optional
# uri = "s3://other-bucket/seshi-search"
read_consistency = "5s"
optimize = "1h"
optimize_commits = 64
optimize_rows = 10000
batch_bytes = "32MiB"
# scan_rows = 9999                  # unset: one fewer than optimize_rows
scrub = "24h"
```

- **Where it lives.** Under `search/<deployment>/` in the store's bucket, reached with
  `[store]`'s keys, which LanceDB is given as options and never in the URL
  ([spec/layout.md](../spec/layout.md)). `search.lance.uri` puts it in another bucket (with
  keys of its own in `[search.lance]`) or a folder on a single host. It is derived data: it can
  be deleted at any time and is rebuilt from the change feeds. It holds session text, so the
  same people may read it as may read traces. On `gs://` it must be Google's own Cloud
  Storage: LanceDB cannot reach a GCS emulator or another endpoint, so a `gs://` store with
  one (or `STORAGE_EMULATOR_HOST`) needs `search.lance.uri` set to a folder or another
  bucket.
- **Which binary.** LanceDB's native library is about 180 MB (280 MB on Linux arm64), so it is
  only in the **server build**: the container image (`ghcr.io/dosu-ai/seshi`) and the
  `seshi-server-linux-x64` and `-arm64` release archives. The binaries laptops install (the
  install scripts, npm) do not carry it, and a server started from one with `backend = "lance"`
  refuses to start, saying so. The server build strips LanceDB's symbol table to save that
  much, so a crash or panic inside LanceDB shows its frames without function names; the
  unstripped library on npm, at the pinned version, names them
  ([how](seshi/lancedb-search.md#the-binary-the-server-build)).
- **Who writes.** Only an instance with the worker role indexes; give exactly one instance that
  role. API-only instances open the index read-only and never write it, not even its
  bookkeeping. A deployment without a worker runs `seshi sync search` from cron instead, which
  refuses while a worker is running. A second worker by mistake is
  harmless (writes are idempotent), only wasteful.
- **How soon a session is found.** Two settings schedule the steps, and neither promises a
  time. `search.interval` (15 s) is how long the worker waits after it has caught up before it
  reads the change feed again. A pass commits pages of up to 500 entries, and a pass behind a
  large upload takes longer than the interval. `search.lance.read_consistency` (5 s) is how
  long an API instance keeps the version of a table it last read before it looks for a newer
  one. A session is found once its rows are committed, an API instance has read that version,
  and the rows are either scanned or in the full-text index.
  A committed row is not in the full-text index
  until the worker next compacts, and LanceDB finds such rows by scanning them. Every search
  reads their text from the bucket and tokenizes it again, and keeps nothing for the next
  search. That costs about 35 µs of CPU and 1 KB read for each 4,000-character row, on a
  laptop core. So a search scans them only while there are too few to start a compaction:
  at most `search.lance.scan_rows`, which is one fewer than `search.lance.optimize_rows` when
  unset (9,999). Below that, a search finds a session as soon as an instance has read its
  commit. From `optimize_rows` on, the worker is compacting `events` or about to (see Upkeep),
  and on a bucket that takes a minute or more. The search reads the index alone meanwhile. It
  then takes as long as on an idle index, says `partial: true`, and leaves out the sessions
  committed since the last compaction until that compaction finishes: how soon such a session
  is found depends on when a compaction indexes its rows, not on the two settings above.
  Scanning those rows instead slows every search for as long as the compaction runs: one
  500-session page is about 13,000 rows, and on S3, searches that scanned one took 2.6 to
  12.5 s at the median. The cost is freshness under heavy ingest. With `optimize_rows` or more
  rows committed for each compaction, most searches during a compaction are partial: in a local
  run of 10 passes whose compactions each started at 10,400 or 15,600 rows, two thirds of the
  searches were. A light trickle that stays below `optimize_rows` between compactions is
  scanned and found as before. In a local run
  that indexed 10,000 sessions back to back into an index that grew to 350,000 records, behind
  30 ms of added latency a request, the oldest session a search left out had been committed
  27 s earlier at the median and 108 s at most. That time grows with the index, as a
  compaction does (see Upkeep). The instance logs
  `search.lance scan skipped generation=<g> unindexed_rows=<n> scan_rows=<s>` while it does, at
  most once a minute. A deleted or retracted session leaves the results at its commit either
  way, and so does the old text of a replaced one. A replaced session's new text is in the
  unindexed rows, so such a search finds neither text until a compaction indexes the new one.
  `scan_rows = 0` scans only in the two cases below that ignore the count, so a session
  is found only after a compaction. A `scan_rows` that is set is compared with the tail
  itself, whatever `optimize_rows` is. At or above `optimize_rows`, a search scans a tail of up
  to `scan_rows` rows while a compaction indexes it, and is slow while the compaction runs. A
  bigger tail is still read from the index alone: with both at 10,000, a 13,000-row page is.
  Below `optimize_rows - 1`, a small upload can leave more rows unindexed than a search scans
  and fewer than the `rows` trigger needs. Searches then miss those sessions until the hourly
  compaction (`search.lance.optimize`), or until more uploads reach `optimize_rows`.
  Before `scan_rows` followed `optimize_rows`, it defaulted to 20,000. Unset now, it scans up
  to 9,999 rows with the default `optimize_rows`, so a tail of 10,000 to 20,000 rows is read
  from the index alone while it is compacted. With `optimize_rows = 50000`, it scans up to
  49,999 rows, which 20,000 left to the index. `scan_rows = 20000` restores the old cutoff and
  the old bound for a missing full-text index (below).
  - **A partial page says so.** A page read from the index alone, with rows left out, has
    `"partial": true`. `total` counts only what the index holds. The CLI and the MCP tool add a
    line to their text. Each page says it for itself.
  - **Every page is decided alone.** A cursor is an offset, as with SQLite, and each page is
    read as a first page would be on the instance that answers it. Two pages of one search can
    be read in different ways: an upload takes the unindexed rows past `scan_rows` between
    them, a compaction brings them back under it, or the two instances have loaded different
    versions of the table or have a different `scan_rows`. A partial page and a whole one
    hold different sessions, so the offset can then repeat a session or skip one. An offset
    already shifts that way when an upload or a compaction changes the matches between two
    pages. `"partial"` on one page and not on the next says the two were read differently. A
    client that must see every match exactly once starts again from the first page when it
    sees that.
  - **Only the indexes a query reads count.** `events` has two full-text indexes: one of whole
    words, and one of word prefixes for `word*`. A query made of prefixes alone reads only
    the second, and a query with no prefix, or only a negated one, reads only the first. The
    unindexed rows of an index the query does not read are not counted, and a query still
    answers while LanceDB cannot read that index. The worker counts only the whole-word index
    when it decides to compact. A compaction adds the new rows to both indexes, so their counts
    stay equal, unless LanceDB skips the prefix index (one of a format it cannot update). No
    compaction then indexes the rows outside it. With `scan_rows` unset, a `word*` search
    scans up to 20,000 of them while the whole-word index has few enough rows outside it to
    scan, and logs
    `search.lance scan kept generation=<g> reason=index_lagging unindexed_rows=<n> scan_rows=<s>`
    at most once a minute. If the whole-word index's count cannot be read, it does not scan
    on that account, and logs `scan stats_failed`. Past that, or with `scan_rows` set and
    exceeded, it is partial until `seshi search --rebuild`. The worker does not count the prefix index: an optimize
    cannot update an index LanceDB skips, so compacting for it would repeat without headway.
  - **One version per search.** A search counts the unindexed rows and runs its queries on the
    same version of `events`, so a page committed meanwhile changes neither.
  - **When the index alone would hide indexed rows.** LanceDB's index-only search also skips
    every row outside the scalar indexes a filter uses (`owner`, `visibility` and the others).
    After a first build those can hold fewer rows than the full-text index, until the upkeep
    that follows it has run. While any scalar index is behind, a search with a filter scans
    every unindexed row whatever `scan_rows` says, `0` included, and the instance logs
    `search.lance scan kept generation=<g> reason=index_behind unindexed_rows=<n> scan_rows=<s>`
    at most once a minute. So `scan_rows` does not cap that scan. Every search by a viewer who
    can't see every session has a filter (`owner` or `visibility`). A search by relevance with
    no filter at all, by an admin or on a local index, has nothing for a scalar index to skip,
    so it reads the index alone past `scan_rows` either way. A search by `recent` counts as
    filtered, since it filters by `session_updated` once it reaches its cap.
    The check compares how many rows are outside each index, not which fragments. LanceDB
    0.41.0's Node API counts an index's rows (`indexStats()`, `listIndices()`) and does not
    name its fragments. The counts are enough for a table only seshi writes. `optimize()` gives
    each index it updates every fragment the table has then. An index it skips gains none, and
    loses each fragment the compaction rewrites. So an index holds what is left of the table
    as it was at its last update, and of two indexes the one updated later holds every
    fragment of the other. Two indexes with as many rows outside them in different fragments take
    another tool, one that builds an index over chosen fragments (pylance's
    `create_index_uncommitted`). seshi does not detect a table changed that way, and a
    filtered search of it that reads the index alone can leave out indexed sessions. Rebuild
    such an index (`seshi search --rebuild`).
  - **When the count cannot be read.** A failed read of the row counts of an index the query
    reads does not fail the search. The search scans every unindexed row, however many there are, so `scan_rows`
    does not cap that scan either, and the instance logs
    `search.lance scan stats_failed generation=<g> error=<e>` at most once a minute. If LanceDB
    no longer lists a full-text index the query reads (it drops one of a format version it
    does not support), every row would be scanned. A search does that for a table of up to
    `scan_rows` rows, or 20,000 while `scan_rows` is unset: the whole table is not a tail a
    compaction is about to index, and a rolling deploy or a rollback can leave an index of a
    format this seshi cannot read for a while. Past that it answers `503 index_unavailable` and
    the instance logs
    `search.lance scan index_unavailable generation=<g> rows=<n> scan_rows=<s>`. A missing
    index decides this even when another index's count could not be read.
    `seshi search --rebuild` makes a new index.
- **Serverless laptops** ignore `search.backend` and `[search.lance]` in the shared config:
  each keeps its own SQLite index, limited to its scope.
- **The first build** answers `503 index_building` until the worker has read every feed once,
  after a request has waited up to `search.ready_wait`, as with SQLite. Later rebuilds do not: `seshi search --rebuild` (with the server's config)
  asks the worker to build a new generation **beside** the live one, which keeps answering
  until the new one has caught up and takes its place. It only records the request,
  and returns at once: the worker starts the rebuild after its next pass, so it stays the one
  writer. `--wait` follows the request and the build until the switch, and gives up, pointing
  to `seshi workers status`, when nothing has moved for 15 minutes and no worker is running. Changing `search.events` to index more roles,
  or `search.max_chars`, rebuilds the same way; indexing fewer roles stops the old generation
  answering at once, since it holds records the new config leaves out. A seshi upgrade that
  changes the index's layout (`seshi search --status` names the old one as `stale schema`)
  also builds beside it, but the new code cannot read the old generation, so searches answer
  `503 index_building` until the new one has caught up, as on a first build.
- **Deleted text.** A retracted, deleted or redacted session leaves search results at the next
  commit. Its text leaves the index's files when the worker next scrubs: at most once every
  `search.lance.scrub` (a day), plus 15 minutes for readers still on the old files.
  That is weaker than SQLite, which removes it from its file at once. `seshi search --scrub`
  asks the worker to scrub on its next pass. A scrub that fails, or stops part-way (the worker
  killed out of memory, say), drops the copy it was making and is tried again an hour later,
  then two, four and so on, at most a day apart; meanwhile the worker indexes and optimizes as
  usual. The failure is in the worker's log and the search-index job's last error. Until a
  scrub finishes, `seshi search --status` and `seshi doctor --config` say that deleted text is
  still in the index's files, and the job's backlog counts the failures (`scrub_failures`).
  `seshi search --scrub` after a failure tries again on the next pass. A graceful shutdown
  part-way is not a failure.
- **Upkeep.** After a pass that committed something, at most every `search.lance.optimize` (an
  hour), the worker compacts every table and `meta`, adds new rows to their indexes and removes
  old versions. It keeps each version that was current in the last 15 minutes, so an API
  instance still reading one can finish. Every write to `meta` is a version of it too, so the
  worker also compacts `meta` on its own once it has been written 100 times since its last
  compaction, under the same 15-minute rule. `meta` records its version after each compaction,
  so the count goes on across restarts: a worker that runs one pass and exits (`seshi sync
  search` under cron) adds its writes to those of the workers before it. A pass that commits
  something records that the index caught up at once. A pass that commits nothing records it
  only when 5 minutes have passed since the last time, or when the session or event tables have
  changed since it last counted them (another worker committed to them in a rolling restart,
  or a compaction rewrote them). A worker keeps the time of its last write in memory, so its
  first pass after it starts always writes, and so does its first move of `through` below: a
  worker started by cron every minute writes `meta` about once a minute.
  The `through` of `GET /v1/changes/all` moves at once after a pass that commits a change entry
  stamped past it, and otherwise once every 5 minutes. Whenever the index's copy of the feed has
  changed since the worker last looked, it looks for an entry stamped past `through` that
  another worker committed (the outgoing one in a rolling restart), so that entry does not wait
  the 5 minutes. A worker that finds `meta` due for compaction checks first that another worker
  has not just compacted it. So on an
  idle index whose worker runs continuously, `caught_up_at` (in `seshi search --status` and in
  search answers) and the search-index job's `caught_up_age_ms` can be about 5 minutes old, plus
  up to one `search.interval` until the next pass writes it, and
  `seshi doctor` warns only past 15. A worker runs this check only during a pass, so under
  `seshi sync search` from cron they can be as old as the time between runs, and `seshi doctor`
  warns when that is longer than 15 minutes (or 20 × `search.interval`, if that is longer).
  Two triggers act sooner, and neither moves that hourly compaction. Once a table's version has advanced `search.lance.optimize_commits` (64) times
  since its last compaction, the worker compacts the tables that changed. Committing a page of
  new or replaced sessions adds 2 versions to `events` (1 for continuations), so one busy pass
  of 10 pages does not reach it. Once the full-text index on `events` has
  `search.lance.optimize_rows` (10,000) unindexed rows, the worker optimizes `events` alone and
  removes no versions, so new sessions reach the index sooner during large uploads. The worker
  checks at the end of each pass, when a pass stops at its budget of 5,000 entries, and after
  each page that more of the pass follows. The check after a page reads the count from the
  table's manifest, in one request. It runs only this `rows` compaction of `events`. The hourly
  compaction, the one by `optimize_commits` and the one of `meta` wait for the end of the pass
  or its budget, and the page just before those gets no check of its own. After a compaction,
  the check between pages waits three times as long as that compaction took before it starts
  another. A pass that is still reading is behind its feed, and a compaction on a bucket costs
  as much as indexing a page or two. The wait spaces these compactions out. It does not cap
  their share of a pass: the first one of a pass does not wait, and neither does the upkeep at
  the pass's end, so a short pass can spend most of its time compacting. One that fails
  between pages logs
  `search.lance compact deferred generation=<g> error=<e>` and does not fail the pass. If the
  optimize itself threw, the next try waits for its retry (below), at the pass's end too. A
  worker told to stop starts no compaction between pages, and it
  checks again after the reads that precede each table's optimize. One already
  running runs to its end, since LanceDB cannot cancel it.
  Each compaction logs one `search.lance compact` line: `generation=<g> trigger=<t>` for a
  generation's tables (`time`, `commits`, `rows` with `unindexed_rows`, or `build` with
  `build_rows`), `table=meta` for `meta`, and `trigger=scrub table=<name>` when a scrub
  optimizes its copy. The line is at info level, warn when the compaction was aborted, and
  error (`compact failed`) when it failed. A compaction skipped while a scrub runs logs a
  warning at most every 5 minutes. A failed read of the full-text index's row counts logs
  `compact stats_failed` and does not fail the pass. The worker reads them again on the next
  pass.
  The worker reads the full-text index of `events` just before and just after each optimize of
  `events`. When the read before fails, the worker treats the count as unknown and logs nothing.
  If rows are still outside the index after the optimize, the worker logs a warning,
  `search.lance compact left_unindexed generation=<g> table=<name> unindexed_rows=<n> version_before=<a> version_after=<b>`.
  The line records what the worker saw, not why. Two causes can leave those rows, and the log
  cannot tell them apart. A second worker, while a rolling deploy runs two, can commit while
  this one optimizes, and LanceDB leaves those rows out of the index. Or LanceDB skips an index
  it cannot update, for example one a newer seshi wrote, and logs only a warning of its own.
  The version can move in both cases.
  If that optimize indexed rows, had none to index, or started from an unknown count, the
  worker reads the index again on its next pass. If any row is still outside it, however few,
  the worker optimizes `events` alone and removes no versions. If the optimize had rows to
  index and left at least as many, the worker sets no such recheck. The counts
  are totals, so a race can look the same: an optimize that indexed every row it started with,
  while a second writer committed as many new ones, shows no headway.
  What happens to those rows depends on whether a search still scans them. With at most
  `search.lance.scan_rows` of them, searches find them by scanning, and the worker leaves them
  to the hourly compaction. With more, searches read the index alone and miss them: a session
  the second writer replaced is then not found by its old text or its new one. So the worker
  optimizes `events` alone again a minute later, or three times as long as its last compaction
  took when that is longer. If that one makes no headway either it waits twice as long, then
  four times, and never longer than `search.lance.optimize`, where the retry and the hourly
  compaction become one. A race is over by the first retry. An index LanceDB keeps skipping
  costs five more compactions in its first hour (after 1, 2, 4, 8 and 16 minutes) and one an
  hour after that. Until `events` changes again, the rows such an optimize left are due only
  by that wait, not by `optimize_rows`: the upkeep at a pass's end does not repeat a
  compaction that made no headway between its pages. An optimize of `events` alone that
  throws waits for the same retry, the first one too, whatever is committed meanwhile: a
  bucket that keeps failing gets a try after 1, 2, 4 minutes and so on, not one on every page
  and pass. The hourly and `optimize_commits` compactions honor that wait too. One that comes
  due meanwhile compacts the other tables without `events`, and its line ends in
  `deferred=events`. `events` keeps its place in the baseline, and its retry runs the
  compaction it was left out of. The hourly removal of its old versions waits for the next
  hourly compaction. A retry that comes due with no compaction owed and no more rows than a
  search scans ends the wait without an optimize. A restart forgets the retry, and the hourly
  read finds the rows.
  A pass's pages run a retry that is due as well, even with fewer rows than `optimize_rows`.
  If the read after an optimize fails, the worker logs `compact stats_failed` and reads the
  index again on its next pass. When that optimize was a retry, the worker optimizes again
  only at the next retry, unless `events` has a new commit. If the read after that next
  optimize also fails, the worker leaves the rows to the hourly compaction, and sets no
  recheck after a failed read until a read after an optimize succeeds.
  Once every `search.lance.optimize` (an hour by default), the worker also reads the index of a
  generation with nothing committed since its
  last compaction, before it reads any table version. If any row is outside the index, or the
  read fails, it runs the hourly compaction, and it reads again on each pass until that
  compaction completes. Rows a second writer left are usually indexed on the next pass. They
  wait up to one `search.lance.optimize` interval when the worker restarted, another worker's optimize left them, or the
  optimize showed no headway and left no more rows than a search scans. An index LanceDB keeps
  skipping, or a read that keeps failing,
  costs one compaction per `search.lance.optimize` interval, even with nothing committed, plus
  the retries above while more than `scan_rows` rows are outside it. If
  that compaction throws, the worker tries again on the next pass; if it throws again, the
  worker waits a full interval before the next try, so an optimize that keeps failing runs once
  per interval, not on every pass. The `commits` and `rows` triggers
  still act as usual, so past `optimize_rows` unindexed rows, the `rows` trigger optimizes
  `events` after each pass that commits.
  If the full-text index is missing from LanceDB's index list after an optimize, the worker
  logs `compact index_unavailable generation=<g> table=<name> index=text_idx` with the same
  versions, once per table while it runs. It does not optimize again for it, since another
  optimize would not bring it back. LanceDB drops an index of a format version it does not
  support from that list and from searches. A rebuild (`seshi search --rebuild`) makes a new
  one.
  Only `events` is checked. The scalar indexes of the other tables can miss a second writer's
  rows the same way, and lookups scan those rows until the next compaction of their table.
  Compacting rewrites the indexes, so it takes longer as the index grows: about 2
  minutes at 1M records and 17 at 10M.
  The scrub rewrites the tables the same way: about 7 minutes at 10M records, with up to 15 GB
  of memory (most of it building the full-text indexes), so size the worker's host for it. The
  design fits up to about 10M records (about four months of a 50-person team);
  `seshi doctor --config` warns past 10M
  ([design](seshi/lancedb-search.md#risks)).
  A compaction's time follows the size of the index far more than the number of new rows.
  Behind 30 ms of added latency, 13,600 new rows took 26 s at 225,000 records, and 145,000 new
  rows took 34 s at 347,000 when every compaction rewrote whole data fragments. On LanceDB 0.42.1,
  incremental compactions (`rows` and `commits` triggers) cap `maxSourceRows` at 50,000 and full
  (`time`) compactions target 250,000-row fragments, so incremental upkeep indexes new rows
  without rewriting large existing fragments.
- **Caches.** Each `LanceIndex` shares one bounded LanceDB `Session` (`search.lance.index_cache`,
  default `512MiB`, and `search.lance.metadata_cache`, default `128MiB`) instead of LanceDB's
  unbounded 6 GiB / 1 GiB defaults.
- **Counts.** A relevance search scores at most `search.lance.max_scored_rows` records (10,000);
  past it the total is a lower bound (`capped`, "at least N"). Results are the best-scored ones
  either way.
- **Prefixes** (`word*`) need at least 2 letters with LanceDB; SQLite takes one. They are slow
  on a large index: about 1 s at 1M records and 6 s at 10M, longer beside other words or
  sorted by recent. Teams that do not need `word*` wildcards can set `search.lance.prefix = false`.
  The `text_prefix` column then stays empty and has no full-text index, which cuts compaction
  time, scrub memory and bucket storage. `word*` answers `400 bad_query`; a negated prefix
  (`deploy -pipe*`) still works, since it is checked against `text`. Changing the setting
  rebuilds the index beside the live one. Change it only once every API server and the worker
  run a release that has the setting: an older API server answers `word*` with `503` on an
  index built without prefixes, and an older worker still running during a rollout writes them
  in.

`seshi search --status --config <seshi.toml>` shows the backend, the location (never its
keys), the live generation, when it was ready and last caught up, a rebuild in progress, and
a scrub that failed; `seshi workers status` and `GET /v1/admin/jobs` show the job's `building`
flag and `scrub_failures`. `seshi doctor --config <seshi.toml>` checks that the index can be
read, that the worker's keys can write its location, that it caught up recently, that the last
scrub did not fail, and its size; and `sql` ([below](#sql-on-a-lancedb-index)).
