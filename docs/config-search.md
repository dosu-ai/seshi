# Search settings

Search works without any settings. Each server builds its own SQLite index from the bucket and keeps it on local disk. Change these settings to share one index between servers, index less text, or let your team run SQL.

```toml
[search]
backend = "lance"     # One index in the bucket, for all your servers
```

A change to any setting here needs a restart. [Search](search.md) explains how the index works. Check the result with:

```sh
seshi search --status --config seshi.toml
```

## The index (`[search]`)

| Key | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | `false` turns search off. Requests get `404 search_disabled`, and nothing is indexed |
| `backend` | `"sqlite"` | `"sqlite"` for an index on each server, or `"lance"` for [one shared index](#a-shared-index-searchlance) |
| `path` | Your cache folder | The SQLite file. `":memory:"` keeps the index in memory. Not used with `"lance"` |
| `interval` | `"15s"` | How long the indexer waits, once it has caught up, before it looks for new sessions |
| `ready_wait` | `"30s"` | How long a request waits while the first index is built, up to `1m`. Then it gets `503 index_building`. `0` answers at once |
| `events` | All | Which parts of a session to index: `user`, `assistant`, `tool_call`, `tool_result`, `system`, `observation`, `reasoning` |
| `max_chars` | See below | How much of each part to index |

By default, the SQLite file is `seshi/search/<deployment>.sqlite` in `$XDG_CACHE_HOME` or `~/.cache`. On macOS it's in `~/Library/Caches`, and on Windows in `%LOCALAPPDATA%\seshi\cache\search`. You can delete it, and Seshi builds it again.

### Index less text

| Key | Default |
| --- | --- |
| `max_chars.tool_result`, `max_chars.observation` | `8192` characters |
| `max_chars.user`, `max_chars.assistant`, `max_chars.tool_call`, `max_chars.system`, `max_chars.reasoning` | `32768` characters |

Each one takes 256 to 32,768 characters. Search doesn't find text past the limit, but the stored session still has all of it. To make the index smaller, leave `tool_result` and `observation` out of `events`, or lower their limits.

A change to `events` or `max_chars` makes Seshi build the index again.

## A shared index (`[search.lance]`)

With `backend = "lance"`, the worker writes one LanceDB index to your bucket, and every server reads it. This needs the server build of Seshi, which is the `ghcr.io/dosu-ai/seshi` image or a `seshi-server-linux-…` archive. [A shared index](search.md#a-shared-index-lancedb) covers the setup.

These defaults suit most deployments:

| Key | Default | Description |
| --- | --- | --- |
| `uri` | `search/<deployment>/` in the store's bucket | Another place for the index, as a `s3://`, `r2://`, `az://`, `gs://` or `file:///` URL |
| `credentials`, `region`, `endpoint`, `account_id`, `account_name` | The store's | How to reach `uri`, as in [`[store]`](config-store.md#every-store-key). An error without `uri` |
| `read_consistency` | `"5s"` | How long a server reuses the index it last read. `0` checks the bucket on every search |
| `prefix` | `true` | Index the beginnings of words, for `word*` searches. `false` makes the index smaller, and `word*` then gets `400` |
| `scrub` | `"24h"` | How often to rewrite the index files, so that deleted and redacted text leaves the bucket |
| `max_scored_rows` | `10000` | The most records a search ranks. Past it, the total is "at least" that number |
| `max_recent_rows` | `100000` | The most records a search sorted by date reads |
| `index_cache` | `"512MiB"` | Memory for the index, on each server. At least `16MiB` |
| `metadata_cache` | `"128MiB"` | Memory for table metadata, on each server. At least `4MiB` |

To remove deleted text from the bucket sooner, run `seshi search --scrub`.

> [!IMPORTANT]
> Change `prefix` only after every server and worker runs a release that has the setting. An older server answers `word*` searches with `503`, and an older worker fills the prefixes in again.

### Balance new sessions against speed

New rows are searchable before they are fully indexed, but searching them is slower. The worker merges them into the index in the background. These settings decide when:

| Key | Default | Description |
| --- | --- | --- |
| `optimize` | `"1h"` | How often to merge every table and remove old versions |
| `optimize_rows` | `10000` | Merge sooner, once this many rows of session text wait |
| `optimize_commits` | `64` | Merge a table sooner, after this many changes to it |
| `scan_rows` | One less than `optimize_rows` | A search also reads the waiting rows, up to this many. Past it, the search uses the index alone and says `partial: true` |
| `batch_bytes` | `"32MiB"` | About how much the worker writes at once, which limits its memory. `0` for no limit |

With the defaults, a small upload is found at once. During a large one, searches stay fast and leave out the newest sessions until the merge finishes.

<details>
<summary>What to know before you set scan_rows</summary>

- **Above `optimize_rows`,** searches find new sessions during a merge, but are slower until it ends.
- **Below the default,** a small upload can stay out of search until the next hourly merge.
- **`0`** never reads waiting rows because of their number.
- **It isn't a hard limit.** Seshi reads every waiting row while another part of the index is behind, or if it can't count them.
- **If the text index is missing,** Seshi reads up to `scan_rows` rows, or `20000` if it isn't set. Past that, searches get `503`.
- **Pages are decided one by one,** so results can shift if a merge starts while you page through them.

</details>

## SQL queries (`[search.sql]`)

`seshi sql` and `POST /v1/sql` run one read-only query at a time over your sessions. Admins can use it, and so can service tokens with the `sql` scope. [SQL](search.md#sql) explains the views and the setup.

| Key | Default | Description |
| --- | --- | --- |
| `max_rows` | `1000` | The most rows in an answer, up to `1000`. An answer is also cut at 1 MB |
| `timeout` | `"15s"` | How long a query may run, at least `1s` |
| `per_caller` | `2` | Queries one caller may have running or waiting, up to `64`. Past it, `429 sql_busy` |
| `callers` | `{}` | Another `per_caller` for some owner IDs, such as `"svc:dashboards" = 8` for a service token |
| `members` | `false` | Let people who sign in run SQL too. See below |
| `storage` | None | Read-only credentials for the shared index. See below |
| `extensions` | `duckdb/` beside the binary | The full path of DuckDB's extensions, for a shared index |

### Let members run SQL

With a shared index, `members = true` lets everyone who signs in through your identity provider query their own sessions and the ones shared with the organization. It needs `backend = "lance"`, an index in a bucket, and read-only credentials in `storage`. The server checks at startup that those credentials can't write to the index.

> [!WARNING]
> On a shared index, set `storage` even if only admins use SQL. Without it, the query workers hold the index's own credentials, which can write. If the server uses an AWS role, they get everything that role can reach.

Give `storage` one of these, limited to reading and listing the index's folder:

| Bucket | Without a key | With a key |
| --- | --- | --- |
| `s3://` | `role.arn`, with `role.external_id` if the role needs one. `role.session_name` is `"seshi-sql"` unless you change it | `access_key_id`, `secret_access_key`, `session_token` |
| `gs://` | `impersonate_service_account`, a service account's email | `service_account_key` |
| `r2://` | Not available | `access_key_id`, `secret_access_key`, `session_token` |
| `az://` | Not available | `sas_token` or `account_key` |

```toml
[search]
backend = "lance"

[search.sql]
members = true

[search.sql.storage]
role = { arn = "arn:aws:iam::123456789012:role/seshi-search-read" }
```

### Workers and memory

Queries run in separate processes. Seshi stops one that takes too long or uses too much memory.

| Key | Default | Description |
| --- | --- | --- |
| `workers` | `2`, or `1` on a serverless laptop | Processes that run queries, up to `16` |
| `queries_per_worker` | `1` | Queries each process runs at once, up to `16`. Always `1` with SQLite |
| `memory` | `"1GiB"` | Memory for one query, at least `16MiB`. Past it, `sql_memory` |
| `worker_memory` | `"2GiB"` | Memory for one process, at least `64MiB`. Past it, Seshi restarts the process and its query fails with `sql_memory` |
| `threads` | `2` | Threads for each query, up to `64`. For a shared index only |

- **Plan for the worst case.** The machine needs room for `workers` × `queries_per_worker` × `memory`.
- **With a shared index,** `worker_memory` is `queries_per_worker` × `memory` plus 512 MiB if that is more than 2 GiB.
- **If a process crashes,** every query it was running fails.
- **On macOS,** SQLite ignores `memory`. `worker_memory` still applies.
- **The queue** holds 8 queries, or twice the largest `per_caller` or `callers` value if that is more.
