# MCP server

`seshi mcp` exposes a read-only Model Context Protocol (MCP) server over stdin and stdout so coding agents (Claude Code, Codex, Grok Build, and any other MCP client) can query your team's captured sessions.

| Tool | Description |
|---|---|
| `list_sessions` | List sessions filtered by owner, repository, branch, or time window (defaults to the last 7 days), ordered newest first. |
| `search` | Run full-text search across accessible sessions, ranked by relevance with top matching excerpts. |
| `read_session` | Read events from a single session by sequence range, around a target sequence number, or paginated for long events. |
| `sql` | Run a single read-only `SELECT` query against the `sessions`, `events`, and `llm_calls` views. Exposed only when the caller has SQL access ([SQL tool](#sql)). |

Permissions match your active Seshi credential: members see their own sessions plus `org`-visibility sessions, and never another user's private (`owner`-only) sessions. See [seshi/session-tools.md](seshi/session-tools.md) for the underlying design.

## Setup

First authenticate with your team's server (`seshi login`, see [Signing in](cli.md#signing-in)) or configure serverless mode (`seshi init --serverless`).

### Register with Claude Code or Codex

```sh
# Claude Code (user scope across all projects)
claude mcp add --scope user seshi -- seshi mcp

# Codex
codex mcp add seshi -- seshi mcp
```

### Register in `mcp.json` (Grok Build and other clients)

Configure the server with command `seshi` and argument `["mcp"]`:

```json
{
  "mcpServers": {
    "seshi": {
      "command": "seshi",
      "args": ["mcp"]
    }
  }
}
```

### Authentication and flags

| Flag / Environment | Description |
|---|---|
| `--token <token>` / `SESHI_TOKEN` | Authenticate without an interactive login (for example, in CI or Cursor Cloud). Pair with `--server <url>` if no server is set in CLI config. |
| `--server <url>` | Override the configured Seshi server URL. |
| `--tools <list>` | Restrict exposed tools to a comma-separated subset (for example, `--tools list_sessions,search`). |
| `--include-private` | Serverless mode only. Allows `read_session` to read other owners' private sessions; `search` and `sql` also require `scope = "all"` under `[search]` in CLI config ([Serverless mode](serverless.md)), otherwise they return an error. |

For CI jobs that need SQL access, mint a scoped service token:

```sh
seshi tokens create service --service reports --scope search --scope sql
```

Session tokens renew automatically through your stored login during long agent sessions. In serverless mode, `seshi mcp` reads directly from your configured bucket and local search index.

> [!NOTE]
> `seshi mcp` starts even if you are signed out or the server is unreachable. Tool calls return structured error messages so the coding agent can instruct you how to fix the connection. Only MCP protocol frames are written to stdout; warnings go to stderr.

## Tool response format

Every tool response begins with a metadata header showing the current UTC timestamp, caller identity and visibility scope, active time window, and search index freshness:

```text
now 2026-11-25T12:00:00Z · as alice (member: own + org) · window 2026-11-18T12:00:00Z → now · index updated 40 s ago
```

### `list_sessions`

Returns one summary line per session followed by `after: <cursor>` (pass as `after` for pagination) or `end`:

```text
alice/9f3c…e1 · claude-code/4b1a… · github.com/acme/app@main · 2026-11-25T09:00:00Z → 10:02:41Z · claude-opus-5-5 · team=core
```

Pass the first field (`owner/archive_id`) or `format/session_id` as the `session` parameter to `read_session`.

### `search`

Returns matching sessions with relevance scores and top excerpts formatted as `#seq role tool: excerpt`:

```text
  #213 tool_result Bash: FAIL src/lance.test.ts > scrub …
```

### `read_session`

Pass `around: 213` to inspect events surrounding a search match. Responses include a session header (agent, repository, branch, timestamps, event count, models, and token totals) followed by 0-indexed events ordered by `seq`:

```text
#212 tool_call   Bash 2026-11-25T10:02:03Z  Bash {"command":"bun test packages/ts/search"}
#213 tool_result Bash ok=0 2026-11-25T10:02:41Z  FAIL src/lance.test.ts > scrub … [+18,422 chars]
next: 214
```

- **Condensed mode (default):** Truncates each tool result to 200 characters and reports the omitted character count. Set `mode: "full"` to return complete tool outputs.
- **Size limits and pagination:** Reads stop at `max_chars` (capped at 30,000 characters on a line boundary) and return `next: <seq>`. Use `event` and `offset` to paginate through a single oversized event.
- **Sequence stability:** `seq` numbers remain stable while the session head is unchanged. If a full session replacement renumbers events, passing a previously observed `head` causes `read_session` to return a conflict error instead of returning mismatched events.
- **Errors:** Invalid arguments, missing or deleted sessions, and server errors return MCP error results containing the API error code and message.

## sql

The `sql` tool runs a single read-only SQL query against the session index. See [SQL](search.md#sql) for view definitions, row/memory limits, and permission rules.

### Availability

- **Server mode:** Listed when `GET /v1/sql/schema` succeeds, meaning your credential has the `sql` scope (admins, service tokens created with `--scope sql`, or members on a LanceDB server with `[search.sql] members = true`) and the server supports SQL (all SQLite servers, or the `seshi-server-sql` build for LanceDB). On the first `tools/list` call, `seshi mcp` waits up to 5 seconds for schema discovery; if it completes later, `seshi mcp` sends a `tools/list_changed` notification. If the server denies SQL access, the tool remains hidden and direct calls explain why.
- **Serverless mode:** Always available against the local machine's search index under the local user's scope.

### Dynamic schema description

At startup, `seshi mcp` builds the `sql` tool description (~4,500 characters) dynamically from the active server's DDL. It specifies the SQL dialect (SQLite or DuckDB and key syntax differences), when to prefer `sql` over `search` or `read_session`, all three views with column types and comments, visibility scope, time window rules, execution limits, and three dialect-specific examples.

### Parameters

| Parameter | Description |
|---|---|
| `sql` | Read-only `SELECT` statement (maximum 16 KiB). |
| `since`, `until` | A date, an RFC 3339 timestamp with its offset, or a relative duration (for example, `2026-11-01`, `2026-11-01T10:00:00Z`, `30d`, `12h`). Views include sessions overlapping this window (default: last 30 days; maximum: 400 days). |
| `max_rows` | Maximum rows returned (default: `200`; maximum: `1000`). |

### Output and truncation

Results render as a Markdown pipe table (`NULL` for nulls, single-line cells truncated at 300 characters with `…[+n]`), followed by row count, execution time, and truncation guidance when a limit is hit (up to `max_rows` or 1 MB of row bytes): `200 rows, cut at max_rows = 200: add LIMIT or aggregate`, or `cut at 1 MB of rows: select fewer columns, or aggregate`:

```text
now 2026-11-25T12:00:00Z · as ops (admin: every session) · sqlite index, sqlite · window 2026-10-26T12:00:00Z → 2026-11-25T12:00:00Z · index updated 40 s ago
| owner | model | tokens |
| --- | --- | --- |
| alice | claude-opus-5-5 | 1840211 |
| bob | claude-haiku-5-5 | 220144 |
2 rows · 231 ms
```

The same data is included in `structuredContent` (`columns`, `rows`, `truncated`, and `truncated_by`: `rows`, `bytes`, or `characters` when the 30,000-character MCP cap triggers). Because `events.seq` matches `read_session`, you can pass `owner || '/' || archive_id` and `seq` from a SQL row directly into `read_session`.

### SQL error codes

Rejected statements include a caret pointing to the offending position so the agent can self-correct:

```text
now 2026-11-25T12:00:00Z · as ops (admin: every session)
error sql_refused (HTTP 400): table function read_csv is not allowed
at character 14 (from 0) of the statement:
  SELECT * FROM read_csv('/etc/passwd')
                ^
```

Other error codes match the HTTP API: `sql_error` (invalid syntax or unknown column), `sql_timeout`, `sql_memory`, `sql_runtime`, `sql_busy` (concurrency limit reached; retry), and `sql_unavailable`.

## CLI and HTTP equivalents

Every MCP tool maps directly to a CLI command and HTTP endpoint:

| MCP tool | CLI command | HTTP endpoint |
|---|---|---|
| `list_sessions` | `seshi sessions recent [filters] [--since 7d]` | `GET /v1/search/sessions` |
| `search` | `seshi search <words…>` | `GET /v1/search` |
| `read_session` | `seshi sessions read <session> [--around N] [--full]…` | `GET /v1/sessions/{format}/{id}/events`, `GET /v1/owners/{owner}/sessions/{archive_id}/events` |
| `sql` | `seshi sql "<statement>"`, `seshi sql --schema` | `POST /v1/sql`, `GET /v1/sql/schema` |

See [CLI reference](cli.md#commands) for flags, [Listing and reading sessions](search.md#listing-and-reading-sessions) for endpoint behavior, and [`spec/openapi.yaml`](../spec/openapi.yaml) for full parameter schemas.

## End-to-end verification

Run `bun run test:agent` (executed nightly in CI and manually before releases) to test `seshi mcp` against a live agent. The suite starts a local Seshi server seeded with four fixture sessions, runs Claude Code in headless mode (`claude -p`) with `seshi mcp` as its only tool provider, and verifies both tool selection and answer accuracy across four benchmark tasks (recent work summary, failing command lookup, top failing tool, and tokens per model). Because it requires `claude` on `PATH` and an API key, it is excluded from pull request checks.
