# MCP server

Let your coding agent look through your team's past sessions while it works. `seshi mcp` is a read-only server for the [Model Context Protocol](https://modelcontextprotocol.io) (MCP), so it works with Claude Code, Codex, Grok Build, and other MCP clients.

## Add it to your agent

1. Sign in with [`seshi login`](sign-in.md), or set up [serverless mode](serverless.md). The MCP server uses the same access.

2. Add the server.

   ```sh
   claude mcp add --scope user seshi -- seshi mcp   # Claude Code, in every project
   codex mcp add seshi -- seshi mcp                 # Codex
   ```

   For Grok Build and other clients, add it to the client's `mcp.json`:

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

3. Start a new session and ask about past work, for example "What did we change in the widget repo this week?"

Your agent sees what you can see: your own sessions, and the ones your teammates share with the organization. If you are signed in as an admin, that is every session on the server, private ones included. It can't change or delete anything. What the tools return goes to your agent's model, like any file it reads.

If you are signed out or the server can't be reached, `seshi mcp` still starts. Each tool call then returns an error that tells the agent how to fix the connection.

## What your agent can do

| Tool | What it does | Same as |
| --- | --- | --- |
| `list_sessions` | Lists recent sessions, by person, repository, branch, or time. | [`seshi sessions recent`](search.md#list-recent-sessions) |
| `search` | Finds sessions by what was said or done in them. | [`seshi search`](search.md) |
| `read_session` | Reads part of one session. | [`seshi sessions read`](search.md#read-part-of-a-session) |
| `sql` | Counts and compares across sessions. Your agent sees it only if you may [run SQL](sql.md#who-can-run-sql). | [`seshi sql`](sql.md) |

You don't have to name a tool. The tools are tested with questions like these:

- What did Alice work on in the app repo yesterday?
- Find the session where this test failed. Which command failed?
- Which tool failed most often in the last 7 days?
- How many tokens did Bob use for each model this month?

## Options

Put these after `seshi mcp` in your client's config.

| Option | What it does |
| --- | --- |
| `--tools <list>` | Offers only these tools, such as `--tools list_sessions,search`. |
| `--server <url>` | Uses another Seshi server. |
| `--token <token>` or `SESHI_TOKEN` | Signs in with a token where nobody can log in, such as in CI. |
| `--user <name>` | Names you when the token is the org key. |
| `--include-private` | In serverless mode, lets the tools read other people's private sessions. `search` and `sql` also need [`scope = "all"`](serverless-laptops.md#include-private-sessions). |

For a CI job that needs SQL, [create a service token](sql.md#who-can-run-sql). It can read every session on the server, so keep it as safe as an admin's.

## Tool reference

Each answer starts with the time and whose sessions you see. Every tool but `read_session` adds the period and the age of the index:

```text
now 2026-12-21T21:48:35Z · as … (member: own + org) · window 2026-12-14T21:48:35Z → now · index updated 9 s ago
```

An answer stops at 30,000 characters and tells the agent how to get the rest. Arguments outside a tool's limits are refused with `bad_arguments`. `since` and `until` take an age (`7d`), a date, or a timestamp with its offset.

### `list_sessions`

| Argument | Meaning |
| --- | --- |
| `owner`, `agent`, `repo`, `branch`, `model`, `labels` | Filters. |
| `since`, `until` | The period. The default is the last 7 days. |
| `limit` | 20, up to 100. |
| `after` | The cursor from the last answer. |

```text
alice@acme.com/bef3aea6… · claude-code/c93d51f0-… · github.com/acme/widget@main · 2026-12-19T17:37:18Z → 17:38:21Z · acme-internal-model,claude-opus-5-5 · team=core
```

The last line is `after: <cursor>` when there are more, and `end` when there aren't. Private sessions are marked `owner-only`.

### `search`

| Argument | Meaning |
| --- | --- |
| `query` | Required. The [query syntax](search.md#write-a-query) is the same as on the command line. |
| `owner`, `agent`, `repo`, `branch`, `model`, `labels`, `since`, `until` | Filters. The default period is all time. |
| `sort` | `relevance` or `recent`. |
| `limit` | Sessions on a page. 10, up to 20. |
| `matches` | Matches shown for each session. 3, up to 5. |
| `cursor` | Continues from the last answer. |

```text
1 session match
alice@acme.com/318418d6… · claude-code/4b1a7c1e-… · github.com/acme/checkout@main · 2026-12-21T16:37:18Z → 16:38:57Z · claude-opus-5-5 · team=core · score 2.36106 · 3 matches
  #1 assistant: I'll run the checkout test in a loop to reproduce the flaky failure.
  …
```

The line with the count also says when an answer is `capped` or [`partial`](search-lancedb.md#partial-results-under-heavy-ingest), which means that some results are missing.

### `read_session`

| Argument | Meaning |
| --- | --- |
| `session` | Required. `owner/archive_id` as the other tools print it, `format/session_id` for one of your own, or its Seshi URL. |
| `around`, `context` | The events around one from a search result. `context` is 5, up to 50. |
| `from`, `to` | A range of events, without the last one. |
| `mode` | `condensed` cuts each tool result to 200 characters. `full` doesn't. |
| `roles` | Only these kinds of record. |
| `event`, `offset` | Pages through one long event. |
| `max_chars` | 30,000, down to 1,000. |
| `head` | The version of the session read before. The call fails if the session was rewritten since, because its events may have new numbers. |

```text
#7 tool_call   Bash 2026-12-20T17:38:03Z  Bash {"command":"git push origin feat/search"}
#8 tool_result Bash ok=0 2026-12-20T17:38:12Z  error: failed to push some refs to 'github.com:acme/widget.git'
…
next: 9
```

### `sql`

| Argument | Meaning |
| --- | --- |
| `sql` | Required. One `SELECT`, up to 16,384 characters. |
| `since`, `until` | The period. The default is the last 30 days, and the most is 400. |
| `max_rows` | 200, up to 1,000. |

The tool's description gives your agent the tables, the dialect, the limits, and three examples from your server. The answer is a Markdown table, with each value cut at 300 characters:

```text
| owner | sessions |
| --- | --- |
| alice@acme.com | 2 |
| bob@acme.com | 1 |
2 rows · 4 ms
```

The uncut values are in the answer's `structuredContent`. When a query is refused, the answer points at the problem so that the agent can fix it:

```text
error sql_refused (HTTP 400): table function read_csv is not allowed
at character 14 (from 0) of the statement:
  SELECT * FROM read_csv('/etc/passwd')
                ^
```

If the tool is missing, your credential has no `sql` scope or the server can't run SQL. An agent that calls it anyway gets the reason. In serverless mode it is always there. [Call it from code](sql.md#call-it-from-code) lists the error codes.
