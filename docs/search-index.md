# How the search index works

Seshi answers searches and SQL from an index that it builds out of your stored sessions. This page covers what goes into the index, how soon a new session shows up, and what to expect when the index is rebuilt.

The index is a copy. Your sessions stay in the bucket, and Seshi can build the index again from them at any time, so losing it never loses a session.

## Where the index lives

| You run | The index is |
| --- | --- |
| A server with the default `backend = "sqlite"` | One SQLite file for each API instance, on that instance's disk. |
| A server with `backend = "lance"` | One index in object storage that all API instances share. See [Share an index with LanceDB](search-lancedb.md). |
| [Serverless mode](serverless-laptops.md#search) | One SQLite file on each person's machine. |

The SQLite file is named after your deployment, `<deployment>.sqlite`. Set `search.path` to put it somewhere else. The Helm chart does, and uses `/data/search/index.sqlite`.

| System | Default folder |
| --- | --- |
| Linux | `~/.cache/seshi/search/`, or under `$XDG_CACHE_HOME` if you set it |
| macOS | `~/Library/Caches/seshi/search/`, or under `$XDG_CACHE_HOME` if you set it |
| Windows | `%LOCALAPPDATA%\seshi\cache\search\` |
| The container image | `/data/.cache/seshi/search/` |

The file holds the redacted text of every session on the server, so only the user that runs Seshi can open it. Protect copies of it as you protect the bucket. Keep it on a disk that survives a restart if you can, because an instance with an empty disk has to build its index before it takes traffic.

`search.path = ":memory:"` keeps the index in memory. It is then built again at every start, and SQL isn't available.

## How soon a new session shows up

A server reads the change feeds in the bucket, indexes what is new, waits 15 seconds, and looks again. You can change the wait with `search.interval`.

- **Most uploads** are searchable within a minute.
- **A person's first session** can take up to a minute longer, because Seshi looks for new owners once a minute.
- **A burst of large sessions** takes as long as it takes to read them. The [table below](#how-long-indexing-takes) gives an idea.
- **A failed read** stops that round. The next one starts again from the same place, so nothing is skipped.
- **A first build that stops part way**, for example because the disk is full, goes on from the sessions it has already indexed. In serverless mode, the daemon [waits longer after each failure](serverless-laptops.md#what-runs-in-the-background). A search doesn't wait and tries at once.

In serverless mode, your machine catches up before it answers, unless it did so in the last 30 seconds and you have uploaded nothing since. The daemon also keeps the index current in the background.

`seshi search` prints when the index last caught up. If you uploaded something from the same machine in the last 10 minutes and the index hasn't caught up since, it says so.

Sessions that [model review](model-review.md) drops are never stored, so they are never indexed. If review drops a session that you [sent again](backfill.md#send-a-session-again), the earlier copy stays in the store and the index until you delete it.

## How much of each record is indexed

Tool output makes up most of a session, and its first few kilobytes usually hold what people search for, such as the error or the start of a file. Seshi indexes the start of each record:

| Record | Characters indexed |
| --- | --- |
| Tool results and observations | 8,192 |
| Prompts, answers, reasoning, tool calls, and system messages | 32,768 |

You can't find text past that point with search or SQL, but [`seshi sessions read --full`](search.md#read-part-of-a-session) still shows it. Change the limits with `search.max_chars`, from 256 to 32,768 characters for each kind of record. Leave whole kinds out with `search.events`. Both rebuild the index, and nobody has to upload anything again.

Tool results are what make an index big. Across 5,036 of Dosu's own sessions, indexing everything at the default limits took about 2.4 times the space of prompts, answers, and tool calls alone. The 8,192-character limit covered about 75% of all tool output.

Sessions stored by an old Seshi server may hold only the first 2,500 characters of each tool result. They stay that way until the machine that made them uploads them again.

For SQL, the index also keeps each record's full length, whether a tool call worked, and every request to a model with its tokens, times, and cost. The cost is worked out when the session is indexed, so [rebuild the index](#when-the-index-rebuilds) after an upgrade if you want old sessions at new prices.

## When the index rebuilds

Seshi builds the index from the start when:

- The file is missing, for example on a new instance.
- You run `seshi search --rebuild`.
- You change `search.events` or `search.max_chars`.
- You upgrade to a release that stores the index differently.
- You point the server at another bucket.
- In serverless mode, you change `scope`, or the owner that the scope depends on.

During a first build or a SQLite rebuild:

- `/readyz` answers 503, so a load balancer sends traffic to other instances. If there is only one, uploads wait on people's machines until it is ready.
- Searches and session lists wait up to 30 seconds (`search.ready_wait`) and then get a 503 with the code `index_building`. At most 16 requests wait. The rest get the 503 right away.

A LanceDB index is usually rebuilt beside the live one, so search keeps working. [Rebuild the index](search-lancedb.md#rebuild-the-index) has the exceptions.

## How long indexing takes

Building an index of 5,600 sessions from local disk takes about 6 seconds. With object storage, the time depends on how far away the bucket is. These are times for 500 new sessions from a store that takes 25 ms to answer each request:

| Sessions | Time for 500 |
| --- | --- |
| One 8 KB transcript each | 4.1 s |
| 8 KB each, uploaded in 4 parts | 6.0 s |
| One 4 MB transcript each, all of it searchable | 103 s |

Seshi reads large sessions a few at a time and writes about 32 MB to the index at once, so its memory use depends on your largest sessions, not on how many there are. It peaked at about 270 MB in the last case. A session with a 150 MB transcript takes about 1.4 GB while it is being indexed.

## Check the index

On the server's host, as the user that runs the server:

```sh
seshi search --status --config /etc/seshi/seshi.toml
```

```text
index /data/.cache/seshi/search/e59e3c1b-….sqlite
ready since 2026-12-21 21:32; last caught up 2026-12-21 21:41
6 sessions, 80 records indexed
sql: SQLite, in worker processes
…
```

Another user has another home folder, so Seshi would look for the SQLite file in the wrong place and build a second one.

`seshi doctor --config /etc/seshi/seshi.toml` also checks that the index can be read, that it isn't falling behind, and that SQL works. In serverless mode, run both commands without `--config`.

To start over, run `seshi search --rebuild --config /etc/seshi/seshi.toml`. [`[search]`](config-search.md) lists every setting.

> [!NOTE]
> A server's index also answers `GET /v1/changes/all`, the [change feed for every owner](http-api.md#follow-new-sessions). If you turn search off with `enabled = false`, that route stops working too.
