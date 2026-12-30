# Share an index with LanceDB

Keep one search index in object storage and let every instance of your server read it. This page covers setup, what happens under heavy load, and how to look after the index.

## When you need it

With the default SQLite index, each API instance builds and stores its own copy. That is the simplest choice for one server. Move to [LanceDB](https://lancedb.com), a search library that keeps its files in object storage, when:

- You run several API instances, or add and remove them often. A new one can answer searches at once.
- You want [members to run SQL](sql-lancedb.md#let-members-run-sql).

You take on two things in return. A search can [leave out the newest sessions](#partial-results-under-heavy-ingest) while the server is taking in a lot of them, and text from [deleted sessions](#remove-deleted-text) stays in the bucket for up to a day.

Serverless mode always uses SQLite and ignores these settings.

## Set it up

1. Use a server build that has LanceDB in it. The normal `seshi` binary refuses to start with this setting.

   | You want | Container image | Archive |
   | --- | --- | --- |
   | Search | `ghcr.io/dosu-ai/seshi:<version>` | `seshi-server-linux-x64`, `seshi-server-linux-arm64` |
   | Search and SQL | `ghcr.io/dosu-ai/seshi:<version>-sql` | `seshi-server-sql-linux-x64`, `seshi-server-sql-linux-arm64` |

2. Turn it on in `seshi.toml`, or with `SESHI_SEARCH__BACKEND=lance`:

   ```toml
   [search]
   backend = "lance"
   ```

3. Run one instance with the [`worker` role](server.md#roles-and-background-work). Only the worker writes the index. If you have no worker that stays up, [run the jobs from cron](server-jobs.md#run-the-jobs-from-cron), `seshi sync search` among them. It does one round of indexing and refuses to run beside a live worker.

4. Restart the server, then check the index:

   ```sh
   seshi search --status --config /etc/seshi/seshi.toml
   ```

   ```text
   index …/search/dc5330f3-… (LanceDB, kept by the worker)
   ready since 2026-12-21 21:32; last caught up 2026-12-21 21:37
   3 sessions, 35 records indexed (generation gmxxsj3si3f74ae4d)
   sql: DuckDB over the Lance tables, in worker processes
   …
   ```

Searches answer 503 until the worker has built the index for the first time. With the `-sql` build, [set up SQL](sql-lancedb.md) next, because its workers need a credential of their own.

Give each API instance 3 GiB of memory and the worker 4 GiB to start with. The worker needs the most while it [compacts the index](#keep-a-large-index-fast), and gives most of that memory back when it is done. The library unpacks about 270 MB into `/tmp` the first time it runs.

### Where the index goes

The index is stored in your bucket under `search/<deployment>/`, and Seshi uses the same keys as for your sessions. It holds redacted session text, so give nobody access to it who may not read every session.

To keep it elsewhere, set `uri`:

```toml
[search.lance]
uri = "s3://acme-search/seshi"
region = "us-east-1"
```

A second bucket can have its own `credentials` there. A folder works too, if the whole server runs on one machine. On Google Cloud Storage, the index needs the real service. Emulators and custom endpoints don't work, so set `uri` to a folder when you test.

## Partial results under heavy ingest

Seshi favors a fast answer over a complete one. When sessions arrive faster than the worker can index them, a search can return without the newest ones. It says so, and nothing is lost.

New records are written to the index right away, but the word lookup that makes search fast only covers them after the worker *compacts* the index. In between:

- **Fewer than 10,000 records waiting.** Each search also reads the waiting records one by one, so the answer is complete.
- **10,000 or more waiting.** Reading them would take seconds, so search uses only the word lookup and leaves them out. By then the worker is compacting, or about to.

| Where you are | How you can tell |
| --- | --- |
| `seshi search` | A note says that some recent records are not indexed yet. |
| `--json` and the API | `"partial": true` |
| The MCP server | The summary line ends with `partial: sessions uploaded in the last minutes may be missing`. |
| The server's log | `search.lance scan skipped`, at most once a minute |

In one load test, 24 clients uploaded about 23,000 sessions in 7 minutes. During the upload, about 80% of searches were partial, and half of all searches took under 0.2 seconds. Ten minutes after it ended, every session in a random sample could be found.

A partial answer never brings back old text. Once the worker commits a deletion or a rewrite, the old text is gone from every search.

`search.lance.scan_rows` sets how many waiting records a search will read. Leave it unset unless you have a reason:

| Value | Effect |
| --- | --- |
| Unset | One fewer than `optimize_rows`, so 9,999. |
| Larger | More complete and slower. On S3, reading 13,000 waiting records took between 2.6 and 12.5 seconds for half of the searches. |
| Smaller | Small uploads can stay hidden for up to an hour, until the next scheduled compaction. |
| `0` | New records show up only after a compaction. |

<details>
<summary>When Seshi reads the waiting records anyway, or refuses to search</summary>

- **A filter's own lookup is behind.** Searches with a filter read every waiting record until it catches up, whatever `scan_rows` says. The log says `scan kept … reason=index_behind`.
- **Only the `word*` lookup is behind.** With `scan_rows` unset, prefix searches read up to 20,000 waiting records. The log says `reason=index_lagging`.
- **Seshi can't tell how many are waiting.** It reads them all and logs `scan stats_failed`.
- **The word lookup is missing**, for example after you went back to an older release. Search reads up to `scan_rows` records (20,000 if unset). On a bigger index it answers 503 `index_unavailable` until you run `seshi search --rebuild`.

Each page of results decides for itself. If one page is partial and the next is not, sessions can repeat or go missing between them, so start again from the first page when that matters.

</details>

Two more limits keep big searches fast. A search ranks at most 10,000 matching records (`max_scored_rows`), and one sorted by date reads at most 100,000 (`max_recent_rows`). When it reaches one, the count is a minimum, the API sets `"capped": true`, and `seshi search` prints "at least".

## Remove deleted text

When a session is deleted, taken back, or redacted, search and SQL stop returning its old text at the worker's next commit. The text itself stays in the index's files until the worker rewrites them, which Seshi calls a *scrub*. The worker does one at most every 24 hours (`search.lance.scrub`), and only when something was deleted. The old files go 15 minutes later, so that running searches can finish.

A session that was sent again doesn't start a scrub. If you sent it again to remove something, or don't want to wait, ask for a scrub now:

```sh
seshi search --scrub --config /etc/seshi/seshi.toml
```

> [!CAUTION]
> If your bucket keeps old object versions, as it does with Seshi's AWS modules, the text also stays in those versions until your lifecycle rule removes them.

A scrub copies the whole index, and new sessions wait while it runs. It took about a minute and a half for 1 million records and 7 to 11 minutes for 10 million, with up to 15 GB of memory. If it fails, `seshi search --status` and `seshi doctor --config` say so. The worker tries again after 1 hour, then 2, then 4, up to once a day.

## Rebuild the index

```sh
seshi search --rebuild --wait --config /etc/seshi/seshi.toml
```

The worker builds a new index beside the live one and switches when it is ready, so search keeps working. `--wait` follows the progress. It gives up with exit code `7` if nothing moves for 15 minutes and no worker is running.

Changing `search.max_chars` or `prefix`, or adding a kind of record to `search.events`, rebuilds the same way. Search stops until the new index is ready in two cases:

- You remove a kind of record from `search.events`. The old index still holds what you asked to leave out.
- You upgrade to a release that stores the index differently.

## Keep a large index fast

The worker compacts the index on its own. It does so every hour after new sessions arrive (`optimize`), after 64 writes (`optimize_commits`), and when 10,000 records are waiting (`optimize_rows`). A compaction takes longer as the index grows, from about 2 minutes at 1 million records to 17 minutes at 10 million.

Seshi is designed for up to about 10 million records, which is roughly four months of sessions for a team of 50. `seshi doctor --config` warns you above that.

- **Turn off `word*` searches if you don't need them.** `search.lance.prefix = false` made compactions 44% shorter at 1 million records and cut the worker's peak memory by 22%. These searches are also slow on a large index, about 1 second at 1 million records and 6 at 10 million. Once it is off, they get a 400. Change it only when every instance runs 0.44.0 or later.
- **Lower `batch_bytes`** (`32MiB`) if the worker runs short of memory while it indexes large sessions.
- **Raise `index_cache`** (`512MiB`) or `metadata_cache` (`128MiB`) if your instances have memory to spare.
- **Raise `read_consistency`** (`5s`) to make instances check for new data less often. New sessions then show up later.

[`[search.lance]`](config-search.md#a-shared-index-searchlance) lists every setting.

## Watch the index

| Command | What it tells you |
| --- | --- |
| `seshi search --status --config <file>` | Where the index is, when it last caught up, and whether a rebuild or a scrub is pending or failed. |
| `seshi workers status --config <file>` | Whether the worker is running and its jobs succeed. Exits with `8` when something needs you. |
| `seshi workers status --server <url>` | The same, with the SQL workers of the instance that answers. Needs an admin's sign-in. |
| `seshi doctor --config <file>` | Whether the index can be read and written, how far behind it is, its size, and whether SQL works. |

On a quiet server, the "last caught up" time can be 5 minutes old, because the worker saves it less often when nothing changes. `seshi doctor` warns after 15 minutes.

These log lines need you:

| Line | What to do |
| --- | --- |
| `search.lance compact failed` | Read the error on the line. The worker tries again by itself, so act if it repeats. For session text (`events`) it waits a minute or more, then twice as long after each failure, up to `optimize`. Until then it compacts the other tables, and those lines end in `deferred=events`. |
| `search.lance compact index_unavailable` or `scan index_unavailable` | Run `seshi search --rebuild`. |
| `search.lance compact left_unindexed` | Nothing, if it shows up once during a deploy. If it repeats, check that only one worker runs, then rebuild. |

A second worker by accident does no harm to the index, but it does the work twice. Don't let other tools write to the index's files.
