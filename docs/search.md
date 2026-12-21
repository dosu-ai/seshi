# Search and SQL

`seshi search` and `GET /v1/search` perform full-text search across session conversations and tool activity, while `seshi sql` and `POST /v1/sql` run read-only analytical SQL queries across sessions ([SQL](#sql)). The first half of this guide covers querying; the second half covers index architecture and server operations.

## Searching

```sh
seshi search flaky checkout test
seshi search '"git push --force"' --repo widget --since 7d
seshi search deploy NOT staging --owner alice@acme.com --sort recent --json
```

### Query syntax

`seshi search` searches user prompts, assistant text and reasoning, tool calls (tool names and inputs, including file paths and commands), and tool results (each truncated to its role's [index cap](#how-much-of-each-record-is-indexed), defaulting to 8 KiB for tool output).

- **All terms in one record:** Plain words match when every word appears in the **same record** in any order (words split across separate records do not match).
- **Phrases:** `"a phrase"` matches words in exact order.
- **Prefixes:** `word*` matches words starting with `word`.
- **Boolean operators:** `a OR b` matches either term. `-word` or `NOT word` excludes records containing `word` (on the CLI, use `NOT word` or place `-word` after `--`, e.g., `seshi search deploy -- -staging`, so a leading `-` is not parsed as a flag).
- **Tokenization:** Matching is case- and accent-insensitive. Punctuation splits tokens, so `src/app.ts` searches for `src`, `app`, and `ts` in order.

Each result lists the session (format, session ID, owner, repository, branch, last active time, and matching record count) followed by top matching excerpts prefixed with `#<seq>` (the 0-based event index across the session's traces, used to inspect surrounding context with `seshi sessions read`). On a terminal, matches highlight in lilac (magenta on light backgrounds); disable colors with `NO_COLOR`, `--no-color`, or `--json`. Open a session with `seshi sessions show <format>/<session-id> --owner <owner>`.

### Search flags

| Flag | Description |
|---|---|
| `--owner <id>` | Restrict results to one owner's sessions. |
| `--agent <name>` | Restrict to one agent or format (`claude-code`, `codex`, …). |
| `--repo <name>` | Restrict to a normalized repository remote, matching either the full string or trailing path segments (`widget`, `acme/widget`). |
| `--branch <name>`, `--source <id>` | Restrict to a git branch or ingestion source (`upload`, `datadog-prod`). |
| `--harness <name>`, `--harness-version <v>` | Restrict to a harness (`claude-code`, `codex`, `cursor`) or `agent_version` (the version the session started on; for Grok Build, the version at its latest upload). |
| `--model <name>` | Restrict to sessions that called this model at any point. |
| `--role <role,…>` | Restrict to specific event roles: `user`, `assistant`, `reasoning`, `tool_call`, `tool_result`, `system`, `observation` (for example, `--role tool_result` searches tool output only). |
| `--label <key>=<value>` | Restrict to sessions with an exact [label](config.md#labels) match (`--label dosu.project=github.com/acme/app`). Repeat to require multiple labels (AND). |
| `--since`, `--until` | Restrict to records within a time range: date (`2026-11-01`), RFC 3339 timestamp with its offset (`2026-11-01T10:00:00Z`), or relative age (`7d`, `12h`). |
| `--sort relevance\|recent` | Sort by BM25 relevance (default) or most recently active session first. |
| `--limit <n>`, `--matches <n>`, `--cursor <c>` | Sessions per page (`20`, max `100`), matching records per session (`3`, max `20`), and pagination cursor. |

### Target environments

- **Remote server (`server` in CLI config or `--server <url>`):** Calls `GET /v1/search` using your `seshi login` credentials, returning your own sessions plus `org`-visible sessions (admins and service tokens see all sessions). Pass `--token` (and `--user` with the org key) to override credentials for a single command.
- **In-process (serverless or server config):** Runs directly against a bucket when configured via `[serverless]` in the CLI config (applying serverless visibility rules; see [serverless.md](serverless.md)) or via a server config (`--config <seshi.toml>`, `SESHI_CONFIG`, or `/etc/seshi/seshi.toml`; never auto-reading `./seshi.toml`, where bucket keys read all owners).
  - The local SQLite index catches up from the change feed before each query (building from scratch on first use).
  - In serverless mode, the index respects `[search] scope`, is updated in the background by the daemon, and is reused if caught up within `2 × search.interval`. Changing `scope` (or changing `owner` at `"mine"` or `"visible"`) rebuilds the index.
  - To search other owners' private sessions in serverless mode, set `scope = "all"` under `[search]` in CLI config and pass `--include-private` (at `"visible"`, the flag exits `3` naming the setting; at `"mine"`, only your sessions are indexed).
  - Inspect or reset the local index with `seshi search --status` and `seshi search --rebuild`.
  - When pointing a server config at a shared LanceDB index (`search.backend = "lance"`), the CLI opens the index read-only; the worker maintains it.

### Output, pagination, and exit codes

Output is plain text by default; `--json` prints the API's `SearchResults` payload.

- **`"capped": true` (`"at least N"`):** Returned when LanceDB reaches `search.lance.max_scored_rows`; `total` is a lower bound.
- **`"partial": true`:** Returned when LanceDB skips unindexed rows beyond `search.lance.scan_rows`; the CLI prints a note that some recent records are not yet indexed.
- **Cursor stability:** `--cursor` is an offset into the current result set. Pages may repeat or skip a session if matches change between pages due to new uploads, compactions, or a switch between partial and full reads ([A shared index (LanceDB)](#a-shared-index-lancedb)).

| Exit code | Meaning |
|---|---|
| `0` | Query succeeded (including zero matches). |
| `2` | Query is empty or invalid. |
| `3` | No server or bucket configured, or search is disabled. |
| `5` | Not signed in, or unauthorized (for example, specifying another `--owner` without the `search` scope). |
| `7` | Server or bucket error, or the server's index is still building. |

## Listing and reading sessions

Two companion commands handle time-based discovery ("what did I work on yesterday in this repo?") and context inspection ("what happened around that failure?"). Both are also exposed to coding agents through `seshi mcp` ([agents.md](agents.md)).

```sh
seshi sessions recent --repo widget --since 24h
seshi sessions recent --owner alice@acme.com --label team=core --json
seshi sessions read claude-code/4b1a… --around 212 --context 3
seshi sessions read alice@acme.com/9f3c…e1 --from 200 --full
```

Pass the `seq` number returned by `seshi search` (or the MCP `search` tool) to `--around` to inspect surrounding events.

### Recent sessions (`seshi sessions recent`)

`seshi sessions recent` (`GET /v1/search/sessions`) lists readable sessions from the search index that overlap a time window, ordered newest-first by last write time.

- **Window:** Defaults to the last 7 days; override with `--since` and `--until` (date, RFC 3339 timestamp with its offset, or relative age). A session overlaps the window if it started before the window's end and ended after its start (using its first/last event timestamps, or last update time if events carry no timestamps).
- **Filtering and pagination:** Accepts `--owner`, `--agent`, `--repo`, `--branch`, `--harness`, `--model`, `--label`, `--source`, `--limit` (`20`, max `100`), and `--after <cursor>`. Every session is verified against live bucket metadata before being returned.

### Reading events (`seshi sessions read`)

`seshi sessions read <session>` (`GET …/events`) reads directly from stored traces rather than the search index, returning tool output exactly as stored. For agent logs and ATIF, tool results are stored whole up to `limits.max_tool_chars` (1 MiB of characters by default); beyond that cap, results retain their head and tail separated by `… [truncated, N more chars]` while recording their pre-truncation `size` alongside them ([How much of each record is indexed](#how-much-of-each-record-is-indexed)).

Specify `<session>` as `<format> <session-id>`, `format/session-id`, or `owner/archive-id` (as shown in listings and search results). Events are numbered sequentially from `0` across all traces of the session. Passing `--head <h>` (from a prior read) guards against sequence renumbering after a `replace` (exiting `6` if the head changed).

| Flag | Description |
|---|---|
| `--from N`, `--to N` | Return events in the half-open range `[from, to)` (defaults to the entire session). |
| `--around N [--context N]` | Return `context` events (`5`, max `50`) before and after event `N`. |
| `--full` | Show full stored tool results (by default, tool results are truncated to 200 characters with the omitted count). |
| `--roles user,assistant,…` | Include only events with these roles. |
| `--max-chars N` | Maximum characters to return (`1000` to `30000`, default `30000`). Stops cleanly on an event boundary and returns `next: <seq>`, or truncates a single oversized event. |
| `--event N [--offset N]` | Stream a single event's text starting at character `offset`. |

Pass `--json` to print the API's `SessionList` or `SessionEvents` payload. Both commands work identically in serverless mode against the local index and bucket.

## SQL

```sh
seshi sql "SELECT owner, count(*) AS sessions FROM sessions GROUP BY 1 ORDER BY 2 DESC"
seshi sql --schema
seshi sql "SELECT tool_name, count(*) FROM events WHERE role = 'tool_result' AND NOT ok GROUP BY 1" --since 7d --json
```

`seshi sql` and `POST /v1/sql` run one read-only `SELECT` statement across three scoped views of the search index:

- **`sessions`**: One row per session.
- **`events`**: Indexed session records (`seq`, `role`, `tool_name`, `tool_call_id`, `ok`, `chars`, `text`). `seq` matches `seshi sessions read --around <seq>`.
- **`llm_calls`**: Model requests recorded in traces, including token counts.

Run `seshi sql --schema` (or `GET /v1/sql/schema`) to inspect exact column names, types, comments, active dialect, and three example queries. `seshi mcp` exposes the same capability as the `sql` tool (populated from `GET /v1/sql/schema`) only to callers with the `sql` scope ([agents.md](agents.md#sql)).

### SQL dialects

The dialect depends on the server's search backend:

#### SQLite dialect (local SQLite index)

- **Timestamps:** UTC strings (`YYYY-MM-DD HH:MM:SS.SSS`), sortable lexicographically (`ts > datetime('now', '-30 days')`, `strftime('%Y-%m', started_at)`).
- **JSON fields:** `models` is a JSON array and `labels` is a JSON object (`EXISTS (SELECT 1 FROM json_each(models) WHERE value = 'claude-opus-5-5')`, `labels ->> '$.team'`).
- **Booleans and grouping:** `ok` is `0`, `1`, or `NULL`. Use positional grouping (`GROUP BY 1, 2`) because SQLite does not support `GROUP BY ALL`.
- **Text caps:** `text` is truncated to each role's [index cap](#how-much-of-each-record-is-indexed); `chars` stores the full record length.

```sql
-- Tokens per person and model over the last 30 days (SQLite)
SELECT s.owner, c.model, sum(c.input_tokens + c.output_tokens) AS tokens
FROM llm_calls c JOIN sessions s USING (owner, archive_id)
WHERE c.started_at > datetime('now', '-30 days')
GROUP BY 1, 2
ORDER BY tokens DESC;
```

#### DuckDB dialect (shared LanceDB index)

Runs inside DuckDB reading Lance tables directly from object storage via the `lance` extension. Requires the `seshi-server-sql` build ([sql on a LanceDB index](#sql-on-a-lancedb-index)).

- **Timestamps:** `TIMESTAMPTZ` in UTC (`started_at > now() - INTERVAL 30 DAY`, `date_trunc('day', ts)`), serialized as `2026-11-25 10:02:03+00`.
- **Structured types:** `models` is `VARCHAR[]` (`list_contains(models, 'claude-opus-5-5')`) and `labels` is `JSON` (`labels ->> '$.team'`).
- **Booleans and syntax:** `ok` is `BOOLEAN`. Supports `GROUP BY ALL`, `QUALIFY`, `FILTER`, `ASOF` and `LATERAL` joins, `SELECT * EXCLUDE (…)`, and shorthand `FROM sessions`.

```sql
-- Tokens per person and model over the last 30 days (DuckDB)
SELECT s.owner, c.model, sum(c.input_tokens + c.output_tokens) AS tokens
FROM llm_calls c JOIN sessions s USING (owner, archive_id)
WHERE c.started_at > now() - INTERVAL 30 DAY
GROUP BY ALL
ORDER BY tokens DESC;
```

### Time window, statement rules, and limits

- **Time window:** Views include only sessions overlapping `--since` and `--until` (`since`/`until` in the API): date, RFC 3339 timestamp with its offset, or age (`7d`). Defaults to the last 30 days (maximum 400 days). Because the window and caller scope are fixed in each statement's views, a query cannot widen them.
- **Allowed statements:** A single `SELECT` (max 16 KiB) supporting set operations, CTEs, `WITH RECURSIVE`, subqueries, `VALUES`, all join types, window functions, and `FILTER`. Queries may reference only the three views and their own CTEs by unqualified name (`main.events` is rejected) and call only allowlisted functions:
  - **SQLite ([allowlist](../packages/ts/search/src/sql/functions.ts)):** Aggregates, window, string, date/time, JSON, and math functions. Rejects `load_extension`, `randomblob`, FTS5 `snippet`, and file or pragma functions.
  - **DuckDB ([allowlist](../packages/ts/search/src/sql/functions.ts)):** Rejects all table functions (`read_csv`, `glob`, `range`, `__lance_scan`, `duckdb_settings()`, etc.), quoted file paths as tables (`FROM 'x.lance'`), `AT (VERSION => …)`, `PIVOT`, `DESCRIBE`, `SHOW`, and schema-qualified functions. CTEs may reference only previously defined CTEs.
  - Refused statements are rejected before execution with exact locations (a caret indicator in `seshi sql` and character offset `at` in the API).

| Limit | Default | Setting |
|---|---|---|
| Time | `15s`. SQLite kills and replaces the worker at timeout; DuckDB interrupts the query and kills the worker 5 seconds later if still running. | `search.sql.timeout` |
| Memory | `1 GiB` inside the engine (SQLite `hard_heap_limit` on Linux, ignored by macOS system SQLite; DuckDB `memory_limit` with no disk spill), plus a `2 GiB` worker process RSS watchdog. | `search.sql.memory`, `search.sql.worker_memory` |
| Threads | DuckDB: `2` per worker. SQLite: `1`. | `search.sql.threads` |
| Rows and bytes | `1,000` rows and `1 MB` payload (sets `truncated: true`, `truncated_by: "rows" \| "bytes"`, and `limits`; request fewer with `--max-rows`). | `search.sql.max_rows` |
| Concurrency | `2` workers; `2` running or queued statements per caller (each `as` owner of a service token counts separately); `8` queued globally (more when a caller override exceeds `4`), then `429 sql_busy`. | `search.sql.workers`, `search.sql.per_caller`, `search.sql.callers` |

Limit errors always report the specific setting and value. For example: `the query was stopped after 15 s (search.sql.timeout)`, `the statement needed more than 1 GiB of memory (search.sql.memory)`, or `svc:adx as alice has 2 sql statements running or waiting, the most at once (search.sql.per_caller = 2)`.

### Authorization and worker isolation

- **Who can run SQL:** Requires the `sql` scope. Admins always have it; service tokens receive it via `seshi tokens create service --service reports --scope search --scope sql`; IdP-authenticated members receive it only on LanceDB servers with `[search.sql] members = true` ([Members' sql on LanceDB](#members-sql-on-lancedb)), never on SQLite or with the org key.
- **Serverless laptops:** `seshi sql` queries the local SQLite index as its configured user using the same visibility rules as `seshi search` (requiring `scope = "all"` and `--include-private` to see other owners' private sessions). `seshi sql --schema` skips index catch-up. The time window still applies, and responses report `as <you> (local index)`. Remote (`--server`, `--token`) and local server config (`--config`) modes behave like `seshi search`.

> [!WARNING]
> **SQLite `sql` is not safe for multi-user member access.** `bun:sqlite` provides no SQLite authorizer, interrupt handler, or attached-database cap, so isolation on SQLite relies solely on static checks (SQLite tokenizer + `sqlparser-rs` AST + `EXPLAIN` verification). That is appropriate for admins and service tokens who already have full read access, but insufficient to isolate members from each other's `owner`-only sessions. A SQLite server refuses to start with `[search.sql] members = true`; use LanceDB with a read-only storage credential instead.

**Worker process model:**

Every query runs in a separate `seshi sql-worker` child process with a sanitized environment (`HOME`, `TMPDIR`, `PATH`; no Seshi config, tokens, or secrets). The server maintains `search.sql.workers` processes (`2` default; `1` on a laptop), spawned lazily on the first query for SQLite or sequentially at startup for LanceDB.

- Queries arriving while workers are starting wait for a worker; the query's `timeout` begins once assigned.
- A worker that fails to start within 20 seconds (60 seconds on DuckDB) is killed and replaced. If no worker is alive or starting, queued queries immediately receive `500` and worker restarts back off from 100 ms up to 5 seconds.
- SQLite workers open the index read-only, create scoped `TEMP` views, enable `query_only`, validate the statement, and stream at most `max_rows`. Because SQLite queries cannot be interrupted, timed-out or over-memory workers are killed and replaced (`sql_timeout` / `sql_memory`). A worker crash mid-query returns `500`. In-memory indexes (`search.path = ":memory:"`) cannot be opened by worker processes and return `501 sql_unavailable`.

### sql on a LanceDB index

On a LanceDB index, SQL workers run DuckDB and read the active generation's `sessions`, `events`, and `llm_calls` tables directly from object storage.

#### Packaging and extension security

DuckDB and its `lance` extension (~400 MB on `linux-x64`) ship exclusively in the `seshi-server-sql` build:

- Container images: `ghcr.io/dosu-ai/seshi:<version>-sql` and `latest-sql`
- Release archives: `seshi-server-sql-linux-x64` and `seshi-server-sql-linux-arm64`

The standard server build (and any `-sql` build unable to load the extension) serves full-text search normally but returns `501 sql_unavailable` for SQL endpoints.

The `-sql` archive places `duckdb/lib/libduckdb.so` and `duckdb/<version>/<platform>/lance.duckdb_extension` alongside the binary (unpacked to `/opt/seshi/` in the container image); keep them together, or point `search.sql.extensions` to another directory with the same layout (`<folder>/v2.0.1/linux_amd64/…`). Release builds download the extension from `extensions.duckdb.org` and verify its SHA-256 against `scripts/duckdb-extensions.json`. At runtime, DuckDB verifies the extension signature and disables autoloading, community extensions, and unsigned extensions.

#### Database lifecycle, caching, and latency

Each DuckDB worker maintains a single locked-down in-memory DuckDB database (external file access disabled with no allowed directories; configuration locked). Every query executes on a fresh connection with connection-scoped temporary views, validated via DuckDB's `json_serialize_sql` parser and prepared (preventing multi-statement SQL) before execution, then closed along with its views.

- **Metadata caching:** The `lance` extension caches table metadata and index structures on the database. On a local S3 test index, an `events` query joining `sessions` dropped from 17 S3 requests (~90 ms) cold to 6 requests (~50 ms) warm.
- **Database recycling:** Because the extension cache has no internal size limit, workers recycle their database (logging the reason) whenever:
  - Idle resident memory has grown by 25% of `search.sql.worker_memory` since opening.
  - The memory watchdog terminates one of its queries.
  - 30 minutes have elapsed (below the 1-hour lifetime of delegated credentials).
  - A post-statement catalog check detects any unexpected database state mutation.
  Each query replaces the database's storage credential with its freshly minted credential for the same account.
- **Background startup:** Loading DuckDB and the `lance` extension (~350 MB on arm64) takes several seconds (up to ~20 seconds on a busy 4-CPU container). API processes start workers sequentially in the background at boot without delaying `/healthz` so the first worker comes online as fast as possible while the second benefits from the OS page cache.
- **End-to-end latency budget:** Under default settings, a query hitting a cold DuckDB worker can take ~80 seconds: up to 60 seconds for worker startup (returning `500` if exceeded), 15 seconds for `search.sql.timeout`, and 5 seconds kill grace (`sql_timeout`), plus initial index status checks (`503 index_unavailable` while building), delegated credential minting (up to `timeout`), and up to 20 seconds per queued statement ahead of it. Configure reverse proxies and load balancers with a timeout longer than 60 seconds on `/v1/sql`, or retry `504` responses. Client disconnects cancel queued queries, while already-running queries run to completion or timeout.
- **Warm worker footprint:** Every API replica running the `-sql` build on LanceDB starts its workers regardless of SQL traffic. Benchmarked on arm64 (OrbStack, 4 CPUs, 3.9 GiB RAM) with a small index: each idle worker uses 33–55 MiB private memory (`RssAnon`) plus 15–120 MiB reclaimable shared library pages, and the API process uses 33–50 MiB, totaling 120–133 MiB per replica (`docker stats`) with 0.75–1.3 GB cold disk reads at startup. Three concurrent replicas answered their first query 5–6 seconds after `/healthz`. To avoid this footprint on non-SQL replicas, run the standard server image or set `search.sql.workers = 1`. Active query memory adds up to `search.sql.worker_memory` per worker.

#### Several statements per worker

Set `search.sql.queries_per_worker` (`1` default, up to `16`) to execute multiple statements concurrently per DuckDB worker, each on its own connection and views. Database `memory_limit` (`queries_per_worker × memory`) and `threads` (`queries_per_worker × threads`) bound the worker's concurrent statements together while sharing one loaded copy of DuckDB and `lance`. For example, `workers = 2, queries_per_worker = 4` runs 8 concurrent queries with the idle overhead of only 2 workers. Raise `search.sql.per_caller` or `search.sql.callers` alongside it for multi-query clients such as dashboards.

- **Memory:** Size the host for `workers × queries_per_worker × memory`. `worker_memory` defaults to `max(2 GiB, queries_per_worker × memory + 512 MiB)`. If exceeded, the worker first interrupts its oldest running query (`sql_memory`) and is killed (failing all remaining queries with `sql_memory`) only if RSS remains over the cap 2 seconds later.
- **Timeouts:** Each query is interrupted independently at its own timeout (`sql_timeout`). If a query fails to stop within 5 seconds after timeout, the worker is killed and sibling queries receive `500` (retryable).
- **Crashes:** A native crash in DuckDB or `lance` fails every statement currently executing on that worker.

#### Read-only storage credential (`[search.sql.storage]`)

Because DuckDB's `lance` extension accesses object storage via Lance's own store client (bypassing DuckDB's external-access lockdown), a read-only credential in `[search.sql.storage]` acts as the defense-in-depth boundary behind the SQL statement validator. Prefer keyless short-lived delegation (minted and cached by the parent API process per query) or read-only static keys:

```toml
[search.sql.storage]
impersonate_service_account = "seshi-sql-ro@my-project.iam.gserviceaccount.com" # gs:// (keyless)
# role = { arn = "arn:aws:iam::123456789012:role/seshi-sql-ro" }                # s3:// (keyless)
# service_account_key = { file = "/secrets/seshi-sql-ro.json" }                 # gs:// (static)
# access_key_id = "…"                                                           # s3://, r2://
# secret_access_key = { env = "SESHI_SQL_RO_SECRET" }
# sas_token = { env = "SESHI_SQL_RO_SAS" }                                      # az://
```

- **Google Cloud Storage:**
  - Create a read-only service account with `roles/storage.objectViewer` on the search bucket (or scoped by IAM condition to the index prefix when sharing a bucket). Static `service_account_key` is also supported.
  - Prefer `impersonate_service_account = "<email>"` and grant the API's service account `roles/iam.serviceAccountTokenCreator` on that target account only (no JSON key file). On raw GCE VMs (outside Cloud Run or GKE Workload Identity), include the `cloud-platform` OAuth access scope on the VM so it can call the IAM Credentials API.
  - Because Seshi requests the `devstorage.read_only` OAuth scope when minting tokens, `seshi doctor` verifies that the minted token cannot write, not that the target account's IAM bindings are read-only. Keep `roles/storage.objectViewer` on the target account for defense in depth.
  - When sharing a bucket, include both object and list-prefix clauses in the IAM condition (apply via `gcloud storage buckets add-iam-policy-binding … --condition-from-file` because commas break `--condition`):

    ```
    resource.name.startsWith("projects/_/buckets/<bucket>/objects/search/<deployment>/")
      || api.getAttribute("storage.googleapis.com/objectListPrefix", "").startsWith("search/<deployment>/")
    ```
- **AWS S3 and Cloudflare R2:** On S3, prefer `role = { arn = "…" }` (with optional `external_id` and `session_name`) trusting only the API's task or instance role and allowing `s3:GetObject` on the index prefix plus `s3:ListBucket` (with `s3:prefix` if sharing a bucket). If `[search.lance] uri` targets a different S3 bucket than `[store]`, set `[search.lance] region` (or `AWS_REGION`) explicitly so both LanceDB and regional STS target the right region. Ambient role resolution supports ECS container credentials, EKS Pod Identity, EC2 IMDSv2, and static `AWS_*`/`S3_*` credentials (not EKS IRSA web-identity files). Static `access_key_id` + `secret_access_key` are supported for S3 and R2.
- **Azure Blob Storage:** Supply a container SAS token with read and list permissions only, ideally a user-delegation SAS scoped to the index directory.

Only SQL workers receive this credential, passed strictly as index storage options; server secrets and workload-identity environment variables never enter worker processes. Without `[search.sql.storage]`, workers fall back to the writable index credential (or `PROVIDER credential_chain` for ambient credentials), the server logs a startup warning, and `members = true` is rejected.

**Verifying setup and scoping:**

- Run `seshi doctor --config <seshi.toml>` to execute `SELECT count(*) FROM sessions` in a worker and verify that `[search.sql.storage]` can read and list the index while being denied writes. Fails on load errors, read errors, or writable credentials; warns if no separate credential is set (or fails when `members = true`).
- Run `seshi search --status` to inspect the active SQL engine and worker credential mode, or `seshi workers status --server <url>` (backed by `GET /v1/admin/jobs`'s `sql` object: `started`, `busy`, `queued`, `restarted`) to inspect a running API process's worker pool.
- **Visibility on LanceDB:** `events` and `llm_calls` filter to rows belonging to sessions admitted by `sessions`, and `events` additionally checks each row's visibility so sessions switched to `owner`-only disappear immediately on commit regardless of table write order. Unlike full-text search, SQL cannot re-check live bucket metadata; visibility reflects the latest committed index state.

#### Members' sql on LanceDB

Set `[search.sql] members = true` to grant IdP-authenticated members the `sql` scope over their own and `org` sessions (off by default). Admins and service tokens are unaffected; org-key callers never receive `sql`. The server evaluates this setting per request, so toggling it takes effect immediately without requiring users to re-authenticate. When enabled, `seshi mcp` exposes the `sql` tool to members with scope `own + org`.

```toml
[search]
backend = "lance"

[search.sql]
members = true

[search.sql.storage]               # Required for members = true: read and list only on the index prefix
sas_token = { env = "SESHI_SQL_RO_SAS" }
```

**Enforced safeguards:**

- Configuration is rejected if `[search.sql.storage]` is omitted or if the index is a local directory (`file://` or path), which cannot enforce read-only credentials.
- At startup, an API instance running the `-sql` build verifies `[search.sql.storage]` by attempting two probe writes (at the index root and a table-like path `….lance/data/…`) and a list operation. Startup fails (naming `search.sql.members`) unless both writes are refused and listing succeeds. (Because only two paths are probed, ensure your IAM policy restricts the entire prefix to read and list.) A build without DuckDB warns that `members = true` has no effect.
- `seshi doctor --config` treats SQL credential issues as failures rather than warnings.

#### A service asking as a member (`as`)

A service token with the `sql` scope (for example, an application managing its own user sessions such as Dosu's ADX) can run queries scoped to a specific user by passing `as` (an owner ID, resolved via `auth.owner_aliases`) and optional `own_only: true` (also supported on `GET /v1/sql/schema?as=alice&own_only=true`).

- The views include only sessions that user can read (own + `org`, or own-only when `own_only: true`), and the response `scope` reports `{as: "alice", role: "member", by: "svc:adx", own_only: true}`.
- `[search.sql] members` can remain `false` because the service token acts as the gatekeeper.
- **Rules:**
  - Only service tokens may send `as` (admins, members, and org-key callers receive `403 forbidden`; `own_only` without `as` returns `400`).
  - Requires a LanceDB index with `[search.sql.storage]` (or a local directory index on a laptop, with a warning). SQLite indexes and buckets without `[search.sql.storage]` return `501 sql_unavailable`.
  - Each `as` owner gets an independent `per_caller` concurrency allowance (using the service's `[search.sql.callers]` override if configured), preventing one active user from starving others. Workers and the global queue remain shared, so size `search.sql.workers` for peak multi-user concurrency.
  - Member-mode error sanitization applies (see below).

#### Error sanitization and API responses

For members (and `as` queries), `sql_runtime`, `sql_memory`, and `internal` responses return generic Seshi messages rather than raw engine errors that could leak row values (engine details for `internal` are written to server logs). Because each caller can occupy up to 2 workers concurrently (`search.sql.per_caller = 2`, `search.sql.workers = 2`), increase `search.sql.workers` when enabling SQL for members. See the security review in [session-tools.md](seshi/session-tools.md#the-review-gate-3).

| `POST /v1/sql` status / code | Description |
|---|---|
| `200` | `{now, scope: {as, role, by?, own_only?, since, until}, index: {backend, dialect, updated_at}, columns: [{name, type}], rows: [[…]], truncated, truncated_by, limits: {max_rows, max_bytes, timeout_ms}, elapsed_ms, timings}`. `truncated_by` is `"rows"`, `"bytes"`, or `null`. `elapsed_ms` measures worker execution time; `timings` breaks down `server_ms`, `queue_ms`, and (on LanceDB) `setup_ms`, `check_ms`, `prepare_ms`, and `execute_ms`. |
| `400 sql_refused` | Rejected by statement validation (`message` explains why; `at` gives the character offset). |
| `400 sql_error` | Engine compilation error (unknown column, invalid syntax). |
| `400 sql_timeout`, `sql_memory` | Terminated by timeout or memory limit (names the setting and value). |
| `400 sql_runtime` | Runtime execution error (malformed JSON, integer overflow). Engine details are omitted for member and `as` callers (also omitted for `sql_memory`). |
| `400 bad_field` | Malformed request body (unknown field, invalid window or window > 400 days, invalid `as` owner ID, or `own_only` without `as`). |
| `403 forbidden` | Missing `sql` scope, or `as` sent by a non-service credential. |
| `429 sql_busy` | Caller (or `as` owner) reached `search.sql.per_caller` (or `[search.sql.callers]` override), or the global queue is full. |
| `501 sql_unavailable` | LanceDB index on a server without DuckDB (not `-sql` build or missing `lance` extension), in-memory SQLite index, or `as` on SQLite / bucket without `[search.sql.storage]`. |
| `503 index_unavailable` | Search index has not completed initial catch-up yet. |

**`seshi sql` exit codes:** `0` success, `1` worker failure, `2` statement refused or SQL error, `3` unconfigured, `5` missing scope or sign-in, `7` server/index/worker unavailable, `9` SQL unavailable on target backend.

## How the index works

`GET /v1/search` and `seshi search` index every event role listed in `search.events` (all roles by default), truncated to `search.max_chars`. Results rank sessions by BM25 relevance and return each session's top matching records with trace hash, event index, session-wide `seq`, excerpt, and highlight offsets.

Supported API filters: `owner`, `agent`, `repo`, `branch`, `source`, `role` (comma-separated, e.g., `role=tool_result,observation`), `label` (repeatable `label=key=value`), and time (`since`/`until`). Search results include each session's `labels`.

### How much of each record is indexed

Tool output accounts for most transcript volume, while the first few kilobytes contain the key signals (error messages, file headers). Each role's text is capped before indexing (`search.max_chars`): **8 KiB** for `tool_result` and `observation`, and **32 KiB** for all other roles. Terms beyond the cap are not searchable.

- **Stored truncation vs. index cap:** Traces keep full tool output up to the safety cap for formats read through `@letta-ai/trajectory` (`limits.max_tool_chars`, 1 MiB of characters by default for both tool results and tool call arguments; OTLP spans are stored as sent). Results exceeding `limits.max_tool_chars` keep their head and tail separated by `… [truncated, N more chars]` (Grok Build hooks truncate at 32,000 characters prior to normalization, [capture.md](capture.md)). Because the index cap determines what is searchable, raising `search.max_chars` requires only an index rebuild rather than re-uploading. Sessions stored before full tool-output storage retain 2,500 characters per result until their uploaders resend them.
- **Pre-truncation `size`:** Normalization records each tool result's original size as `size.chars` (code points, including characters cut by Grok Build hooks) and `size.bytes` (decoded size of attached images/documents for Claude Code). Withheld results omit `size`, and redacted results measure post-redaction length so hidden text lengths cannot leak. For older traces lacking `size`, approximate original length by adding kept length plus `N` from the truncation marker.
- **Structured metadata indexed:** Alongside text, the index stores each event's stored length, `tool_call_id`, tool success (`ok`), and every recorded LLM call (`model`, timestamps, token counts, stop reason, and errors) to power SQL analytics.
- **Measured index sizing:** Across 5,036 internal Dosu sessions, indexing all roles at 8 KiB produces an index ~2.4x the size of indexing only prompts, answers, and tool calls (compared to 2.1x at 4 KiB and 1.8x at 2 KiB). Roughly 25% of tool results exceed 2,500 characters, and an 8 KiB cap covers ~75% of tool-result text (earlier versions truncated results at 2,500 characters during normalization, so the 8 KiB cap previously indexed at most 2,500 characters).

### Indexing pipeline (SQLite default)

With the default SQLite backend, each API instance maintains its own local SQLite FTS5 file (`search.path`, defaulting to the user cache directory) using Bun's built-in SQLite (no external service required) with per-owner change-feed cursors.

- **Change-feed processing (`search-index`):**
  - `published`: Indexes only new traces for continuations.
  - `replace: true` (including `seshi redact backfill`'s `reason: "redacted"`): Drops existing indexed rows for the session and re-indexes from the named trace.
  - `tombstone`: Removes the session from the index, and its text from the index's files ([Deleted text](#deleted-text-sqlite)).
  - `visibility_changed`: Updates stored visibility.
  - Indexing is idempotent against current session metadata, safely tolerating duplicate, out-of-order, or missing entries. Entries written before their metadata pointer updates are retried on subsequent passes for up to the 5-minute lag window.
  - OTLP and polled span sessions (`otlp-genai`, `datadog-llmobs` under `svc:<source-id>`) are indexed after the assembler publishes them; raw `spans/` objects are never read. Sessions dropped by model review never enter the change feed.
  - After catching up, the indexer sleeps for `search.interval` before polling again; the owner list refreshes every minute. Large uploads can extend pass duration beyond `search.interval`.
- **Freshness and secret-query hints:** `seshi search` prints `Index caught up <time>` below results once caught up. If the local machine uploaded a session to the same target after that timestamp within the last 10 minutes, the CLI notes that the new session may not be searchable yet (subject to clock skew between client and server). Queries that look like secrets (AWS access keys, tokens, JWTs, private keys) return zero results with a hint explaining that built-in redaction strips secrets before storage.

### Deleted text (SQLite)

Search stops returning a deleted, retracted, or redacted session's text as soon as the index applies the change. The pass that applies it also clears that text from the index file and its write-ahead log (`-wal`) before it ends. Clearing rewrites the full-text index in short steps, and searches keep running in between. It takes about 0.25 s for a 50 MB index and grows with the index.

- **Another process is using the file:** The log is cleared on the first pass that finds the file free.
- **Text replaced for another reason,** such as an agent rewriting its own transcript, leaves search results and the stored rows right away. Its words can stay in the full-text index until the next deletion or rebuild.
- **Files written by Seshi 0.63 or earlier** can still hold text deleted before the upgrade. Seshi empties and rebuilds them the first time it opens them. It can't reach copies made earlier, such as disk snapshots or backups, so delete those yourself if they matter.

### Concurrency and throughput

Each indexing pass fetches up to 32 change entries and processes up to 32 sessions concurrently (reading metadata and up to 4 traces per session), sharing a pool of 32 concurrent bucket `GET` slots per indexer (so two indexers in one process can hold up to 64 slots; Bun allows 256 fetches per process globally; bucket listings run sequentially and do not consume slots).

Benchmarked against a local S3-compatible store (RustFS) with 25 ms simulated latency per request across 500 new sessions (median of 5 runs; 3 runs for 4 MB):

| Session profile | Stored traces | Total GETs | 8 concurrent sessions (previous) | 32 sessions, 32 GET slots |
|---|---|---|---|---|
| 1 trace, 8 KB transcript | 500 (5.2 KB each) | 1,500 | 5.9 s | 1.7 s |
| 4 traces, 8 KB total | 2,000 (1.7 KB each) | 4,500 | 12.2 s | 5.1 s |
| 1 trace, 4 MB transcript | 500 (5.0 MB each) | 1,500 | 21.2 s | 17.2 s |

The 4 MB workload is CPU-bound on single-core trace decoding (17.1 s vs. 16.3 s with zero added latency; ~2.3 GB peak heap because each pass buffers a page's events before committing). If any read fails, no further reads start, queued reads abort, in-flight reads finish (up to Bun's ~5-minute stall timeout if a response hangs), the pass fails with the first error, and the next pass retries from the cursor.

### Startup builds, change-feed mirror, and visibility

- **Change-feed mirror:** On servers (never on laptops), the index stores a copy of every ingested change entry to power `GET /v1/changes/all` ([server.md](server.md#every-owners-change-feed)) up to the minimum progress across all known owners.
- **Initial build and readiness:** A new or wiped instance builds its index before becoming ready (`/readyz` returns `503` until caught up; see [server.md](server.md#deploying)). Search, session listing, and `GET /v1/changes/all` requests arriving during a build wait up to `search.ready_wait` (`30s` default, max `1m`). After that timeout, or once 16 requests are already waiting, they receive `503 index_building` with `Retry-After`. (`/v1/changes/all` becomes ready as soon as every owner's feed has been read once.) Once ready, waiting requests drain sequentially, yielding to the event loop between requests so probes and new connections can make progress.
- **Build speed and triggers:** Building 5,600 sessions (~37 indexed records each) from local storage takes ~6 seconds; object-storage round trips add latency. The SQLite file persists across restarts with owner-only permissions (containing redacted org text). Deleting the file, running `seshi search --rebuild`, changing `search.events` or `search.max_chars`, upgrading across an index schema change, or switching buckets triggers a rebuild.
- **Access enforcement:** Every search applies caller visibility filters inside the index and re-checks each candidate against live bucket metadata before returning, ensuring newly private or deleted sessions never appear. Searching other owners' sessions requires the `search` scope (held by org key, session tokens, static tokens, admins, and service readers); device tokens and write-only service tokens are restricted to their own owner and receive `403` for any other `owner=` parameter.

## A shared index (LanceDB)

Setting `search.backend = "lance"` maintains **one shared index in object storage** for all API instances instead of per-instance SQLite files. The `worker` runs `search-index` as the sole writer; all `api` instances open the index read-only and refresh commits every `search.lance.read_consistency` (`5s`). Queries, filters, visibility rules, and `GET /v1/changes/all` work identically.

```toml
[search]
backend = "lance"

[search.lance]                      # All fields optional
# uri = "s3://other-bucket/seshi-search"
read_consistency = "5s"
optimize = "1h"
optimize_commits = 64
optimize_rows = 10000
batch_bytes = "32MiB"
# scan_rows = 9999                  # Default when unset: optimize_rows - 1
scrub = "24h"
```

### Architecture and prerequisites

- **Storage location:** Defaults to `search/<deployment>/` inside `[store]`'s bucket, using `[store]` credentials passed as LanceDB options (never embedded in the URI; [layout.md](../spec/layout.md)). Override with `search.lance.uri` to use a separate bucket (with its own `[search.lance]` credentials) or a local directory on a single host. The index is derived data containing redacted session text and requires the same access controls as traces. On `gs://`, LanceDB must connect to Google Cloud Storage directly. Emulators (`STORAGE_EMULATOR_HOST`) and custom GCS endpoints are unsupported, so set `search.lance.uri` to a local directory or another bucket when testing locally.
- **Server build required:** LanceDB's native library (~180 MB on x64; ~280 MB on Linux arm64) is included only in the **server build** (`ghcr.io/dosu-ai/seshi` and `seshi-server-linux-x64`/`-arm64` archives). Standard CLI binaries omit it and refuse to start with `backend = "lance"`. Server builds strip LanceDB's symbol table; to symbolize native crashes, install the unstripped npm package at the pinned version ([lancedb-search.md](seshi/lancedb-search.md#the-binary-the-server-build)).
- **Single writer:** Only a `worker` instance writes to the index; `api`-only instances never write even bookkeeping metadata. Deployments without a persistent worker should run `seshi sync search` via cron (which refuses to run if a live worker is detected). An accidental second worker is safe (writes are idempotent) but wastes resources.
- **Serverless laptops:** Laptops always use local SQLite and ignore `search.backend` and `[search.lance]` in shared bucket config.

### Freshness, unindexed tails, and `scan_rows`

Search latency and freshness depend on `search.interval` (`15s`, committing pages up to 500 entries), `search.lance.read_consistency` (`5s`), and whether newly committed rows are already inside the full-text index or still in the unindexed tail.

Until the worker runs a compaction, LanceDB locates matches in newly committed rows by scanning and re-tokenizing their text from object storage on every query (~35 µs CPU and ~1 KB read per 4,000-character row on a laptop core). Scanning a large tail degrades search latency: a single 500-session page (~13,000 rows) caused 2.6–12.5 s median search times on S3.

To keep searches fast under heavy ingest, `search.lance.scan_rows` caps when queries scan unindexed rows:

- **Default (`scan_rows` unset = `optimize_rows - 1`, or `9,999`):**
  - **Small tail (`< optimize_rows`):** Queries scan the unindexed rows and return newly committed sessions immediately once read.
  - **Large tail (`>= optimize_rows`):** Compaction is due or running (often 1+ minutes on object storage). Queries read the full-text index alone, stay fast, mark the page `"partial": true`, and log `search.lance scan skipped generation=<g> unindexed_rows=<n> scan_rows=<s>` (at most once per minute). Newly committed sessions become searchable once compaction finishes.
  - **Heavy ingest measurements:** In a 10-pass run where compactions triggered at 10,400–15,600 rows, two-thirds of searches during compaction were partial. Indexing 10,000 sessions back-to-back into a 350,000-record index behind 30 ms added latency, the oldest omitted session was committed 27 s earlier at the median and 108 s at maximum (growing with index size).
- **Deletes and replacements:** Deleted or retracted sessions, as well as the old text of replaced sessions, disappear from search results immediately upon commit. A replaced session's new text resides in the unindexed tail and becomes searchable once scanned or compacted.
- **Tuning `scan_rows`:**
  - `0`: Disables count-based scanning (searches see new rows only after compaction, except in the fallback cases below).
  - `>= optimize_rows`: Scans tails up to `scan_rows` even during compaction (slower searches while compacting; tails above `scan_rows` still fall back to index-only, e.g., a 13,000-row page when both are `10000`).
  - `< optimize_rows - 1`: Risks leaving small uploads above `scan_rows` but below `optimize_rows`, delaying visibility until the hourly `optimize` or more uploads.
  - `20000`: Restores the legacy pre-coupled default cutoff and missing-index bound. (When unset, `optimize_rows = 50000` scans up to `49999` rows.)
- **Pagination and consistency:** Each query pins a single `events` table version when counting unindexed rows and executing. Each page decides full vs. partial independently, so offsets may shift if ingest, compaction, or different replica versions/settings change scan mode between pages (`"partial"` flips between pages; clients needing exact deduplication should restart from page 1).
- **Per-index checks and safety fallbacks:**
  - **Whole-word vs. prefix indexes:** `events` has a whole-word FTS index and a prefix FTS index (`word*`). Queries check only the index they actually read. If LanceDB skips updating an incompatible prefix index while the whole-word index stays current and `scan_rows` is unset, `word*` queries scan up to `20000` unindexed prefix rows (`search.lance scan kept generation=<g> reason=index_lagging unindexed_rows=<n> scan_rows=<s>`, <= 1/min; if whole-word stats fail, logs `scan stats_failed` and does not scan for lag). Beyond that (or when `scan_rows` is set and exceeded), prefix queries return partial results until `seshi search --rebuild`.
  - **Scalar filter index lag:** LanceDB index-only search skips rows missing from scalar filter indexes (`owner`, `visibility`, and `session_updated` for `sort=recent`). While any scalar index lags behind the FTS index (such as right after an initial build), filtered searches ignore `scan_rows` (including `0`) and scan all unindexed rows (`search.lance scan kept … reason=index_behind`). Unfiltered admin/local relevance searches still read the index alone. Because LanceDB 0.41.0's Node API exposes row counts (`indexStats()`, `listIndices()`) rather than fragment IDs, Seshi assumes tables are modified only by Seshi's `optimize()`; external tools creating partial fragment indexes (such as pylance's `create_index_uncommitted`) require `seshi search --rebuild`.
  - **Unreadable stats or missing FTS index:** If index stats fail to load, the query scans all unindexed rows regardless of `scan_rows` and logs `search.lance scan stats_failed generation=<g> error=<e>`. If a required FTS index is missing from LanceDB's index list (for example, dropped due to an unsupported format version during a rollback), queries scan tables up to `scan_rows` rows (`20000` when unset) and return `503 index_unavailable` above that (`search.lance scan index_unavailable generation=<g> rows=<n> scan_rows=<s>`); run `seshi search --rebuild`.

### Initial builds, zero-downtime rebuilds, and scrubbing

- **Initial build and rebuilds:** Initial builds return `503 index_building` (after `search.ready_wait`), matching SQLite. Subsequent rebuilds via `seshi search --rebuild` (with server config) record a request and return immediately; the worker builds a new generation **alongside the live generation**, keeping searches online until cutover. Pass `--wait` to follow progress until switchover (times out if idle for 15 minutes with no running worker). Adding roles to `search.events` or changing `search.max_chars` rebuilds online; removing roles disables the old generation immediately so excluded roles are not served. Schema upgrades (`stale schema` in `seshi search --status`) build alongside, but return `503 index_building` until ready because the new binary cannot read the old schema.
- **Scrubbing deleted text:**
  - Deleted, retracted, and redacted sessions vanish from search results at the next commit, but their raw text remains in Lance data files until the worker rewrites the tables. Rewrites run at most every `search.lance.scrub` (`24h`), plus 15 minutes for in-flight readers (later than SQLite, which clears it [in the same pass](#deleted-text-sqlite)).
  - Run `seshi search --scrub` to trigger an immediate scrub on the next pass.
  - Failed or interrupted scrubs discard their partial copy and retry with exponential backoff (1 h, 2 h, 4 h, … up to 24 h) while indexing and optimization continue normally.
  - Until a scrub succeeds, `seshi search --status` and `seshi doctor --config` warn that deleted text remains on disk, and job status tracks `scrub_failures` (graceful shutdown is not counted as a failure).

### Upkeep, compaction, and retries

#### Triggers and `meta` maintenance

- **Scheduled full compaction (`search.lance.optimize`, default `1h`):** After any pass that committed data, compacts all tables and `meta`, updates indexes, and removes versions older than 15 minutes.
- **`meta` self-compaction:** `meta` also compacts after every 100 writes (tracking versions persistently across restarts and cron `seshi sync search` runs) and checks that another worker did not just compact it.
- **Idle `meta` write throttling:** A pass that commits nothing writes `caught_up_at` to `meta` only every 5 minutes (or immediately if another worker modified session/event tables during a rolling restart, or on a newly started worker's first pass). Similarly, `GET /v1/changes/all`'s `through` advances immediately when a pass commits (or detects from a rolling restart) an entry past `through`, and every 5 minutes otherwise. Consequently, on an idle continuous worker, `caught_up_at` and `caught_up_age_ms` can trail by ~5 minutes plus `search.interval`; `seshi doctor` warns only past 15 minutes (or `20 × search.interval`, whichever is longer).
- **Commit-count trigger (`search.lance.optimize_commits`, default `64`):** Compacts changed tables once a table's version increments 64 times since its last compaction (a page of new/replaced sessions adds 2 versions to `events`, continuations add 1). Does not reset the `optimize` timer.
- **Row-count trigger (`search.lance.optimize_rows`, default `10000`):** Optimizes `events` alone (without pruning versions or resetting `optimize`) once its FTS index has `10000` unindexed rows. Checked at pass end, at the 5,000-entry pass budget, and between pages (1 manifest read per page). Between pages, the worker waits `3 × last_compaction_duration` before triggering another compaction (the first compaction of a pass and end-of-pass upkeep do not wait). Between-page errors log `search.lance compact deferred generation=<g> error=<e>` without failing the pass. Shutdown signals skip starting new compactions between pages, though an already-running LanceDB optimize runs to completion.
- **Logging:** Compactions log `search.lance compact` with `generation=<g> trigger=<t>` (`time`, `commits`, `rows` with `unindexed_rows`, `build` with `build_rows`, `scrub` with `table=<name>`, or `table=meta`), at `info` normally, `warn` if aborted, and `error` (`compact failed`) on failure. Compactions skipped during a scrub warn at most every 5 minutes; failed FTS stat reads log `compact stats_failed` and retry on the next pass.

#### Post-optimize verification and backoff

The worker checks `events`'s FTS unindexed count before and after every `events` optimize (unknown pre-counts are ignored silently). If rows remain unindexed afterward, it logs:

```
search.lance compact left_unindexed generation=<g> table=<name> unindexed_rows=<n> version_before=<a> version_after=<b>
```

Remaining rows indicate either a concurrent commit from a second worker during a rolling deploy or an index format that LanceDB skipped updating.

- **Progress made:** If the optimize indexed rows (or started with 0 or unknown), the worker re-checks on the next pass and optimizes `events` alone if any rows remain unindexed.
- **No progress (or optimize threw):**
  - If `<= scan_rows` remain unindexed, searches still scan them and the worker defers to the next hourly compaction.
  - If `> scan_rows` remain (or an `events`-only optimize threw), the worker schedules an `events` retry after `max(1m, 3 × last_compaction_duration)`, doubling on repeated no-progress/failures (1, 2, 4, 8, 16 minutes) up to `search.lance.optimize`. During backoff, `events` is skipped by `optimize_rows` and deferred from hourly/`optimize_commits` compactions (`deferred=events`) until the retry is due (version cleanup waits for the next hourly compaction). Retries also fire between pages when due; restarts clear the backoff timer.
- **Failed post-optimize stat reads:** Log `compact stats_failed` and re-check on the next pass (or next retry if the optimize was a retry); two consecutive failed post-reads defer to the hourly check.
- **Idle hourly check:** Once per `search.lance.optimize`, even with no new commits, the worker inspects the FTS index and runs hourly compaction if any rows remain unindexed or if reading stats fails (backing off to once per interval after consecutive failures).
- **Missing FTS index:** If `text_idx` disappears from LanceDB's index list after an optimize, the worker logs `compact index_unavailable generation=<g> table=<name> index=text_idx` once and stops retrying; run `seshi search --rebuild`. Only `events` undergoes post-optimize verification.

### Scaling, caches, counts, and prefixes

- **Scale and compaction cost:** Compaction duration scales primarily with total index size (~2 minutes at 1M records, ~17 minutes at 10M). Scrubbing rewrites all tables (~7 minutes at 10M records using up to 15 GB RAM for FTS index construction; size the worker host accordingly). The architecture targets up to **~10M records** (~4 months for a 50-person team); `seshi doctor --config` warns past 10M ([lancedb-search.md](seshi/lancedb-search.md#risks)).
  - On LanceDB 0.42.1, incremental compactions (`rows` and `commits` triggers) cap `maxSourceRows` at 50,000 while full `time` compactions target 250,000-row fragments, avoiding full-fragment rewrites during incremental upkeep (previously, full-fragment rewrites behind 30 ms latency took 26 s for 13,600 new rows at 225k records and 34 s for 145,000 new rows at 347k records).
- **Bounded caches:** Each `LanceIndex` uses a shared bounded LanceDB `Session` (`search.lance.index_cache = "512MiB"`, `search.lance.metadata_cache = "128MiB"`) rather than LanceDB's 6 GiB / 1 GiB defaults.
- **Relevance count cap:** Relevance queries score at most `search.lance.max_scored_rows` (`10000`) records; past that cap, `total` is a lower bound (`capped: true`, `"at least N"`).
- **Prefix wildcards (`word*`):**
  - Require at least 2 characters on LanceDB (1 on SQLite) and are expensive on large indexes (~1 s at 1M records, ~6 s at 10M, slower with extra terms or `sort=recent`).
  - Set `search.lance.prefix = false` if you do not need `word*`. This leaves `text_prefix` empty and unindexed, cutting compaction time, scrub memory, and storage. With `prefix = false`, `word*` returns `400 bad_query`, while negated prefixes (`deploy -pipe*`) still work against `text`.
  - Changing `prefix` rebuilds the index alongside the live generation. Toggle it only after every API instance and worker runs a release supporting the setting (older API servers return `503` for `word*` on prefix-less indexes, and older workers re-populate prefixes).

### Monitoring and health checks

- **`seshi search --status --config <seshi.toml>`**: Displays backend, URI (credentials redacted), live generation, ready and last catch-up timestamps, active rebuilds, and failed scrubs.
- **`seshi workers status` / `GET /v1/admin/jobs`**: Reports the `search-index` job's `building` flag and `scrub_failures` count.
- **`seshi doctor --config <seshi.toml>`**: Verifies index readability, worker write permissions, catch-up freshness, scrub health, total record count, and SQL readiness ([sql on a LanceDB index](#sql-on-a-lancedb-index)).
