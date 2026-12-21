# Query sessions with SQL

Ask counting and comparing questions across your sessions, such as who used which model or which tools fail most. Each query is one read-only `SELECT` over three tables that Seshi builds from the search index.

## Run a query

```sh
seshi sql "SELECT owner, count(*) AS sessions FROM sessions GROUP BY 1 ORDER BY 2 DESC"
```

```text
owner          │ sessions
───────────────┼─────────
alice@acme.com │ 2
bob@acme.com   │ 1
2 rows · 5 ms · as admin (admin) · sessions 2026-11-21 → 2026-12-21
```

The last line says whose sessions you were allowed to see and which days the query covered. That is the last 30 days unless you say otherwise:

```sh
seshi sql "SELECT …" --since 7d
seshi sql "SELECT …" --since 2026-10-01 --until 2026-11-01
```

The period picks sessions, not single requests. A session that was active at any time in it counts in full, including what happened before and after. For exact dates, also filter on the time of each request, `coalesce(c.started_at, c.ended_at)`.

- `--json` prints the whole answer, with uncut values. The table view cuts each value at 60 characters.
- `--schema` prints every column, the dialect, and three example queries.
- `-` in place of the query reads it from standard input: `seshi sql - < report.sql`.

On a server you need the `sql` scope. [Who can run SQL](#who-can-run-sql) explains who has it.

## The three tables

| Table | One row for each | Useful columns |
| --- | --- | --- |
| `sessions` | Session | `owner`, `archive_id`, `agent`, `session_id`, `repo`, `branch`, `harness`, `visibility`, `models`, `labels`, `started_at`, `ended_at`, `updated_at` |
| `events` | Message, tool call, or tool result | `owner`, `archive_id`, `seq`, `role`, `tool_name`, `tool_call_id`, `ok`, `ts`, `chars`, `text` |
| `llm_calls` | Request to a model | `owner`, `archive_id`, `model`, `provider`, `started_at`, `ended_at`, `duration_ms`, the token columns, `cost_usd`, `stop_reason`, `error` |

Join them with `USING (owner, archive_id)`.

- **`text` can be cut short.** It holds what the [index keeps of each record](search-index.md#how-much-of-each-record-is-indexed). `chars` is the length of the whole record.
- **`ok` is empty for most rows.** Only tool results that say whether they worked have a value.
- **`input_tokens` means two things.** For Claude Code, pi, Oh My Pi, and Cursor Cloud it leaves out cached tokens. For other formats it includes them. Compare `cost_usd` instead when you mix agents.
- **`llm_calls.started_at` can be empty.** Claude Code and Grok Build transcripts record only when a call ended. Use `coalesce(c.started_at, c.ended_at)` for the time of a call. A filter such as `c.started_at > …` drops every Claude Code call without an error.

## Examples

These work on both [dialects](#sqlite-or-duckdb).

Tokens and cost for each person and model:

```sql
SELECT s.owner, c.model,
       sum(c.input_tokens + c.output_tokens) AS tokens,
       round(sum(c.cost_usd), 2) AS usd,
       sum(CASE WHEN c.cost_usd IS NULL THEN 1 ELSE 0 END) AS unpriced
FROM llm_calls c JOIN sessions s USING (owner, archive_id)
GROUP BY 1, 2
ORDER BY tokens DESC
```

```text
owner          │ model               │ tokens │ usd  │ unpriced
───────────────┼─────────────────────┼────────┼──────┼─────────
alice@acme.com │ claude-opus-5-5     │ 18580  │ 0.75 │ 0
bob@acme.com   │ claude-haiku-5-5    │ 13640  │ 0.01 │ 0
alice@acme.com │ acme-internal-model │ 6720   │ NULL │ 2
```

Cost for each day:

```sql
SELECT date(coalesce(c.started_at, c.ended_at)) AS day, round(sum(c.cost_usd), 2) AS usd
FROM llm_calls c
GROUP BY 1
ORDER BY 1
```

Tools that fail most, by repository:

```sql
SELECT s.repo, e.tool_name, count(*) AS failures
FROM events e JOIN sessions s USING (owner, archive_id)
WHERE e.role = 'tool_result' AND NOT e.ok
GROUP BY 1, 2
ORDER BY failures DESC
LIMIT 20
```

Sessions for each value of a [label](config-cli.md#label-your-sessions):

```sql
SELECT labels ->> '$.team' AS team, count(*) AS sessions
FROM sessions
GROUP BY 1
ORDER BY 2 DESC
```

Prompts that mention a word, with what you need to open them:

```sql
SELECT s.owner || '/' || s.archive_id AS session, e.seq, substr(e.text, 1, 80) AS start
FROM events e JOIN sessions s USING (owner, archive_id)
WHERE e.role = 'user' AND e.text LIKE '%flaky%'
ORDER BY e.ts DESC
LIMIT 10
```

Pass those two values to `seshi sessions read <session> --around <seq>`. Add `--json` to the query to get the whole session name. For finding text, [`seshi search`](search.md) is faster and ranks what it finds.

## SQLite or DuckDB

The server's search index decides which SQL you write. SQLite is the default, and serverless mode always uses it. A [LanceDB index](search-lancedb.md) uses DuckDB. `seshi sql --schema` starts with the one you have.

| | SQLite | DuckDB |
| --- | --- | --- |
| Time columns | UTC text, `2026-12-21 16:37:18.935` | `TIMESTAMPTZ` in UTC |
| Last 7 days | `ts > datetime('now', '-7 days')` | `ts > now() - INTERVAL 7 DAY` |
| Month of a time | `strftime('%Y-%m', ts)` | `date_trunc('month', ts)` |
| `models` contains | `EXISTS (SELECT 1 FROM json_each(models) WHERE value = 'claude-opus-5-5')` | `list_contains(models, 'claude-opus-5-5')` |
| `ok` | `1`, `0`, or `NULL` | `true`, `false`, or `NULL` |
| Grouping | `GROUP BY 1, 2` | `GROUP BY 1, 2` or `GROUP BY ALL` |

DuckDB also takes `QUALIFY`, `SELECT * EXCLUDE (…)`, and queries that start with `FROM`.

## What a query can do

A query is a single `SELECT`. Subqueries, `WITH`, unions, every kind of join, and window functions work. It can read the three tables and the names it defines itself, and nothing else. Seshi refuses files, other tables, functions that aren't on its list ([SQLite](../packages/ts/search/src/sql/functions.ts), [DuckDB](../packages/ts/search/sql/src/functions.ts)), and statements that write or change settings. On DuckDB that includes `range`, `PIVOT`, `DESCRIBE`, and `SHOW`.

A refusal comes before anything runs, and points at the problem:

```text
seshi: function date_trunc is not allowed
  SELECT date_trunc('day', coalesce(c.started_at, c.ended_at)) AS day, …
         ^
```

### Limits

| Limit | Default | Setting |
| --- | --- | --- |
| Time period | 30 days, up to 400 | `--since`, `--until` |
| Query length | 16 KiB | none |
| Rows | 1,000 | `search.sql.max_rows`, or fewer with `--max-rows` |
| Size of the answer | 1 MiB | none |
| Running time | 15 seconds | `search.sql.timeout` |
| Memory for a query | 1 GiB | `search.sql.memory` |
| Queries one caller can have running or waiting | 2 | `search.sql.per_caller`, or `search.sql.callers` for one caller |

If the answer is cut, the count line says so and the API sets `truncated`. When a query hits another limit, the error names the setting. Admins can change them under [`[search.sql]`](config-search.md#sql-queries-searchsql).

The sessions from your time period, and the ones you may read, are all that the tables hold, so no query can reach past them.

## Who can run SQL

| You are | You can query |
| --- | --- |
| An admin | Every session |
| A service token with the `sql` scope | Every session, or one person's view with [`as`](#ask-on-behalf-of-a-member) |
| A member who signed in | Your sessions and `org` ones, if the server [lets members run SQL](sql-lancedb.md#let-members-run-sql) |
| Using the org key | Nothing. The org key never gets SQL. |
| In serverless mode | What [your own index](serverless-laptops.md#search) holds. Other people's private sessions need `scope = "all"` and `--include-private`. |

To create a token for a dashboard or a report, call the API with an admin token:

```sh
curl -X POST https://seshi.acme.com/v1/tokens \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"kind":"service","service":"reports","scopes":["search","sql"]}'
```

The answer shows the token once. In Seshi 0.63.0, `seshi tokens create` doesn't accept `--scope sql`.

SQL follows the index's latest update. Search also checks each result against the bucket, and SQL can't. After you make a session private or delete it, SQL can return it until the index catches up, which usually takes under a minute.

### Ask on behalf of a member

If you build an app on Seshi, its service token can ask as one of your users. Send `as` with the user's owner id, and `own_only` to leave out sessions shared by others:

```json
{ "sql": "SELECT count(*) FROM sessions", "as": "alice@acme.com", "own_only": true }
```

- Only a service token with the `sql` scope can send `as`. Anyone else gets a 403.
- The server needs a LanceDB index and a [read-only credential for SQL](sql-lancedb.md#give-sql-a-read-only-credential). Otherwise it answers 501. You don't have to let members run SQL themselves.
- Each user you ask for has their own allowance of two queries, or what `search.sql.callers` gives your service. All of them share the server's workers.

## Call it from code

Send `POST /v1/sql` with `sql` and, if you need them, `since`, `until`, and `max_rows`. `GET /v1/sql/schema` returns the tables and the dialect. The [client libraries](client.md) and the [MCP server](agents.md#sql) have both.

The answer holds `columns`, `rows`, `truncated`, `truncated_by` (`rows` or `bytes`), the `scope` it ran under, and the index it read.

| Status and code | What happened | `seshi sql` exits with |
| --- | --- | --- |
| 400 `sql_refused` | The query isn't allowed. `at` is the character where the problem starts, when Seshi knows it. | `2` |
| 400 `sql_error` | An unknown column or a syntax error. | `2` |
| 400 `sql_timeout`, `sql_memory` | It hit a limit. The message names the setting. | `2` |
| 400 `sql_runtime` | It failed while running, for example on bad JSON. | `2` |
| 400 `bad_field` | Another field in the request is wrong, or the period is over 400 days. | `2` |
| 401, 403 `forbidden` | You aren't signed in, or lack the `sql` scope. | `5` |
| 429 `sql_busy` | You or the server have too many queries running. Try again. | `7` |
| 501 `sql_unavailable` | The server can't answer SQL, for example a LanceDB server without DuckDB. | `9` |
| 503 `index_unavailable` | The index is still being built. | `7` |
| 500 `internal` | A worker failed. Try again. | `7`, or `1` when the query ran on your machine |

`seshi sql` exits with `3` when no server or bucket is set up, or the server's search is off. With `--config`, it exits with `9` if that config turns search off. Members, and services that send `as`, get a general message for `sql_runtime`, `sql_memory`, and `internal`, because a database's own error text can quote rows. The server's log has the detail for `internal`.
